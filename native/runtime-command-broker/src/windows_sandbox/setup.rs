// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! Provisioning and durable security state for the HBS-owned elevated Windows sandbox.
//!
//! A setup marker is deliberately not treated as evidence that the sandbox is ready.  Setup
//! writes a `provisioning` marker before it creates or changes any operating-system object and
//! writes `ready` only after every mandatory control has been applied and read back.  Runtime
//! callers must still use [`inspect_readiness`] (or [`load_ready_credentials`]), which validates
//! the accounts, group membership, DPAPI payload, firewall rules, control-directory DACL and root
//! ACL plan again.  This makes every setup crash window fail closed without claiming exactly-once
//! recovery.

#[path = "setup_state.rs"]
mod state;
#[path = "setup_win32.rs"]
mod win32;

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs::{self, File};
use std::io::Read;
use std::mem::zeroed;
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
};

use super::hex_encode;
use super::hide_users::hide_sandbox_accounts;
use state::{
    format_issues, load_runtime_deny_read_acl_state, now_unix_ms, protect_credentials, read_marker,
    resolve_acl_principal, verify_secrets, write_marker, write_runtime_deny_read_acl_state,
    write_secrets, MarkerPhase, SetupMarker,
};
pub use state::{
    ReadinessIssue, ReadinessReport, SandboxCredential, SandboxCredentials, SetupPaths,
};

pub const SETUP_SCHEMA_VERSION: u32 = 1;
/// Durable setup semantics generation. Generation 1 is the pre-generation
/// marker shape and remains an explicitly supported upgrade source.
pub const SETUP_GENERATION: u32 = 2;
pub const SETUP_PROTOCOL_VERSION: u32 = 1;
pub const SETUP_COMPONENT_VERSION: &str = "hbs-windows-sandbox-setup 0.1.0-s3";
pub const OWNERSHIP_NAMESPACE: &str = "com.hongbaoshu.windows-sandbox";
pub const OFFLINE_ACCOUNT_NAME: &str = "HBSSandboxOffline";
pub const ONLINE_ACCOUNT_NAME: &str = "HBSSandboxOnline";
pub const SANDBOX_GROUP_NAME: &str = "HBSCommandSandboxUsers";

const MARKER_FILE_NAME: &str = "setup-state.json";
const RUNTIME_DENY_READ_STATE_FILE_NAME: &str = "deny-read-acl-state.json";
const SECRETS_DIRECTORY_NAME: &str = "secrets";
const SECRETS_FILE_NAME: &str = "sandbox-users.json";
const PROTECTED_BIN_DIRECTORY_NAME: &str = "windows-sandbox-bin";
const RUNNER_FILE_NAME: &str = "hbs-runtime-command-runner.exe";
const SETUP_HELPER_FILE_NAME: &str = "hbs-windows-sandbox-setup.exe";
const MAX_PROTECTED_RUNNER_BYTES: u64 = 64 * 1024 * 1024;

pub type SetupResult<T> = Result<T, SetupError>;

pub(super) fn with_shared_acl_mutation_lock<T>(
    owner_sid: &str,
    action: impl FnOnce() -> T,
) -> SetupResult<T> {
    let _lock = win32::SetupMutex::acquire_shared_acl_mutation(owner_sid)?;
    Ok(action())
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SetupErrorCode {
    InvalidRequest,
    ElevationRequired,
    SetupBusy,
    ControlDirectoryUnsafe,
    OwnershipMarkerInvalid,
    UnownedObjectCollision,
    AccountProvisionFailed,
    AccountValidationFailed,
    SecretProtectionFailed,
    SecretStateInvalid,
    FirewallPolicyIneffective,
    FirewallProvisionFailed,
    FirewallValidationFailed,
    AclProvisionFailed,
    AclValidationFailed,
    IoFailed,
    Win32Failed,
}

impl SetupErrorCode {
    /// Stable, allowlisted code suitable for the authenticated native receipt.
    /// `SetupError::message` may contain filesystem paths and must never cross
    /// that boundary.
    pub(crate) fn diagnostic_code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid_request",
            Self::ElevationRequired => "elevation_required",
            Self::SetupBusy => "setup_busy",
            Self::ControlDirectoryUnsafe => "control_directory_unsafe",
            Self::OwnershipMarkerInvalid => "ownership_marker_invalid",
            Self::UnownedObjectCollision => "unowned_object_collision",
            Self::AccountProvisionFailed => "account_provision_failed",
            Self::AccountValidationFailed => "account_validation_failed",
            Self::SecretProtectionFailed => "secret_protection_failed",
            Self::SecretStateInvalid => "secret_state_invalid",
            Self::FirewallPolicyIneffective => "firewall_policy_ineffective",
            Self::FirewallProvisionFailed => "firewall_provision_failed",
            Self::FirewallValidationFailed => "firewall_validation_failed",
            Self::AclProvisionFailed => "acl_provision_failed",
            Self::AclValidationFailed => "acl_validation_failed",
            Self::IoFailed => "io_failed",
            Self::Win32Failed => "win32_failed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RuntimeAclFailurePhase {
    Validation,
    Lock,
    Readiness,
    PrincipalResolution,
    Inspection,
    Composition,
    Application,
    Verification,
    Reconciliation,
}

impl RuntimeAclFailurePhase {
    /// These values are mirrored by the shared TypeScript diagnostic allowlist.
    pub(crate) fn diagnostic_code(self) -> &'static str {
        match self {
            Self::Validation => "runtime_acl_validation_failed",
            Self::Lock => "runtime_acl_lock_failed",
            Self::Readiness => "runtime_acl_readiness_failed",
            Self::PrincipalResolution => "runtime_acl_principal_resolution_failed",
            Self::Inspection => "runtime_acl_inspection_failed",
            Self::Composition => "runtime_acl_composition_failed",
            Self::Application => "runtime_acl_application_failed",
            Self::Verification => "runtime_acl_verification_failed",
            Self::Reconciliation => "runtime_acl_reconciliation_failed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RuntimeAclFailureDiagnostic {
    pub(crate) phase: RuntimeAclFailurePhase,
    pub(crate) windows_error_code: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupError {
    pub code: SetupErrorCode,
    pub message: String,
    runtime_acl_diagnostic: Option<RuntimeAclFailureDiagnostic>,
}

impl SetupError {
    pub(super) fn new(code: SetupErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            runtime_acl_diagnostic: None,
        }
    }

    pub(crate) fn with_runtime_acl_phase(mut self, phase: RuntimeAclFailurePhase) -> Self {
        if self.runtime_acl_diagnostic.is_none() {
            self.runtime_acl_diagnostic = Some(RuntimeAclFailureDiagnostic {
                phase,
                windows_error_code: None,
            });
        }
        self
    }

    pub(crate) fn with_runtime_acl_diagnostic(
        mut self,
        phase: RuntimeAclFailurePhase,
        windows_error_code: u32,
    ) -> Self {
        match self.runtime_acl_diagnostic.as_mut() {
            Some(diagnostic) => {
                if diagnostic.windows_error_code.is_none() && windows_error_code != 0 {
                    diagnostic.windows_error_code = Some(windows_error_code);
                }
            }
            None => {
                self.runtime_acl_diagnostic = Some(RuntimeAclFailureDiagnostic {
                    phase,
                    windows_error_code: (windows_error_code != 0).then_some(windows_error_code),
                });
            }
        }
        self
    }

    pub(crate) fn runtime_acl_diagnostic(&self) -> Option<RuntimeAclFailureDiagnostic> {
        self.runtime_acl_diagnostic
    }
}

impl fmt::Display for SetupError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}", self.message)
    }
}

impl std::error::Error for SetupError {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineFirewallConfig {
    /// Loopback TCP ports that the offline identity may use for a Host-owned proxy.
    pub proxy_ports: Vec<u16>,
    /// Matches Codex's explicit local-binding mode.  Non-loopback traffic remains blocked.
    pub allow_local_binding: bool,
}

impl Default for OfflineFirewallConfig {
    fn default() -> Self {
        Self {
            proxy_ports: Vec::new(),
            // Current Codex only opens loopback binding after an explicit
            // Host-managed proxy/local-binding opt-in.
            allow_local_binding: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(
    rename_all = "snake_case",
    tag = "kind",
    content = "value",
    deny_unknown_fields
)]
pub enum AclPrincipal {
    SandboxGroup,
    OfflineAccount,
    OnlineAccount,
    Sid(String),
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum AclAccess {
    AllowRead,
    AllowWrite,
    DenyRead,
    DenyWrite,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AclRequirement {
    pub path: PathBuf,
    pub principal: AclPrincipal,
    pub access: AclAccess,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AclRequirementRecord {
    path: String,
    principal: AclPrincipal,
    access: AclAccess,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetupRequest {
    pub state_root: PathBuf,
    pub owner_account: String,
    pub firewall: OfflineFirewallConfig,
    pub acl_requirements: Vec<AclRequirement>,
    /// Per-run ACL roots applied by first-use elevated setup. They are validated
    /// against the fixed setup controls but are not persisted in the ownership marker.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub initial_runtime_acl_requirements: Vec<AclRequirement>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ProtectedRunnerContract {
    pub(super) bin_root: PathBuf,
    pub(super) runner_path: PathBuf,
    pub(super) runner_sha256: String,
}

impl SetupRequest {
    pub fn paths(&self) -> SetupPaths {
        SetupPaths::new(self.state_root.clone())
    }

    fn validate(&self) -> SetupResult<Vec<AclRequirementRecord>> {
        if !self.state_root.is_absolute() {
            return Err(SetupError::new(
                SetupErrorCode::InvalidRequest,
                "Windows sandbox state root must be absolute",
            ));
        }
        if self.owner_account.trim().is_empty() || self.owner_account.contains('\0') {
            return Err(SetupError::new(
                SetupErrorCode::InvalidRequest,
                "Windows sandbox owner account is invalid",
            ));
        }
        if self.firewall.proxy_ports.iter().any(|port| *port == 0)
            || self
                .firewall
                .proxy_ports
                .windows(2)
                .any(|pair| pair[0] >= pair[1])
        {
            return Err(SetupError::new(
                SetupErrorCode::InvalidRequest,
                "Windows offline proxy ports must be non-zero and strictly increasing",
            ));
        }

        let records = validate_acl_requirements(&self.acl_requirements)?;
        validate_dynamic_acl_records(self, &records, &self.initial_runtime_acl_requirements)?;
        Ok(records)
    }
}

/// Recognizes the one durable runner boundary owned by HBS. Marker/secrets
/// remain under `state_root`; executable bytes live in a fixed sibling bin,
/// exactly like Codex keeps `.sandbox-bin` separate from sandbox state.
pub(super) fn validate_protected_runner_contract(
    request: &SetupRequest,
) -> SetupResult<ProtectedRunnerContract> {
    if request.acl_requirements.len() != 2
        || request.acl_requirements.iter().any(|requirement| {
            requirement.principal != AclPrincipal::SandboxGroup
                || requirement.access != AclAccess::AllowRead
                || has_ambiguous_components(&requirement.path)
        })
    {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "sandbox base ACL contract must contain exactly the protected bin and runner read/execute grants",
        ));
    }
    if has_ambiguous_components(&request.state_root) {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "Windows sandbox state root contains an ambiguous path component",
        ));
    }
    let state_parent = request.state_root.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::InvalidRequest,
            "Windows sandbox state root has no parent for the protected runner bin",
        )
    })?;
    let bin_root = state_parent.join(PROTECTED_BIN_DIRECTORY_NAME);
    let bin_key = normalize_plan_path(&bin_root)?;
    let bin_requirement = request
        .acl_requirements
        .iter()
        .find(|requirement| {
            normalize_plan_path(&requirement.path).ok().as_deref() == Some(&bin_key)
        })
        .ok_or_else(|| {
            SetupError::new(
                SetupErrorCode::InvalidRequest,
                "sandbox base ACL contract does not name the fixed HBS protected bin",
            )
        })?;
    let runner_requirement = request
        .acl_requirements
        .iter()
        .find(|requirement| !std::ptr::eq(*requirement, bin_requirement))
        .ok_or_else(|| {
            SetupError::new(
                SetupErrorCode::InvalidRequest,
                "sandbox base ACL contract has no protected runner",
            )
        })?;
    let version_root = runner_requirement.path.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::InvalidRequest,
            "protected sandbox runner has no parent directory",
        )
    })?;
    let runner_bin = version_root.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::InvalidRequest,
            "protected sandbox runner version has no parent directory",
        )
    })?;
    if normalize_plan_path(runner_bin)? != bin_key {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "protected sandbox runner is outside the fixed HBS bin",
        ));
    }
    let runner_name = runner_requirement
        .path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| {
            SetupError::new(
                SetupErrorCode::InvalidRequest,
                "protected sandbox runner filename is invalid",
            )
        })?;
    if !runner_name.eq_ignore_ascii_case(RUNNER_FILE_NAME) {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "protected sandbox runner has the wrong executable name",
        ));
    }
    let digest = version_root
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or_else(|| {
            SetupError::new(
                SetupErrorCode::InvalidRequest,
                "protected sandbox runner version is not digest-addressed",
            )
        })?;
    debug_assert_eq!(digest.len(), 64);
    Ok(ProtectedRunnerContract {
        // Preserve the runner tuple's spelling so subsequent lexical parent
        // checks remain stable even though durable marker paths are normalized
        // to lowercase on case-insensitive Windows filesystems.
        bin_root: runner_bin.to_path_buf(),
        runner_path: runner_requirement.path.clone(),
        runner_sha256: digest.to_string(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProtectedFileIdentity {
    volume_serial_number: u32,
    file_index: u64,
    file_size: u64,
    number_of_links: u32,
}

fn protected_file_identity(file: &File, path: &Path) -> SetupResult<ProtectedFileIdentity> {
    let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as *mut _, &mut information) } == 0
    {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "GetFileInformationByHandle({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ),
        ));
    }
    Ok(ProtectedFileIdentity {
        volume_serial_number: information.dwVolumeSerialNumber,
        file_index: (u64::from(information.nFileIndexHigh) << 32)
            | u64::from(information.nFileIndexLow),
        file_size: (u64::from(information.nFileSizeHigh) << 32)
            | u64::from(information.nFileSizeLow),
        number_of_links: information.nNumberOfLinks,
    })
}

/// Deeply validates the digest-addressed runner bytes and their path identity.
/// This check deliberately precedes every ACL mutation: setup never blesses a
/// reparse-backed, hard-linked, replaced, empty, oversized, or digest-mismatched
/// materialization merely because its lexical path has the expected shape.
fn verify_protected_runner_materialization(contract: &ProtectedRunnerContract) -> SetupResult<()> {
    let version_root = contract.runner_path.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::AclValidationFailed,
            "protected sandbox runner has no digest directory",
        )
    })?;
    verify_canonical_path_identity(&contract.bin_root, true)?;
    verify_canonical_path_identity(version_root, true)?;
    verify_canonical_path_identity(&contract.runner_path, false)?;
    verify_stable_runner_digest(&contract.runner_path, &contract.runner_sha256, true)
}

fn verify_canonical_path_identity(path: &Path, require_directory: bool) -> SetupResult<()> {
    let canonical = fs::canonicalize(path).map_err(|error| {
        SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "canonicalize protected sandbox path {} failed: {error}",
                path.display()
            ),
        )
    })?;
    if runtime_path_key(&canonical) != runtime_path_key(path) {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "protected sandbox path {} resolves outside its exact lexical identity",
                path.display()
            ),
        ));
    }
    let metadata = fs::metadata(path).map_err(|error| {
        SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "inspect protected sandbox path {} failed: {error}",
                path.display()
            ),
        )
    })?;
    if (require_directory && !metadata.is_dir()) || (!require_directory && !metadata.is_file()) {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "protected sandbox path {} has the wrong file type",
                path.display()
            ),
        ));
    }
    Ok(())
}

fn canonicalize_existing(path: &Path) -> SetupResult<PathBuf> {
    fs::canonicalize(path)
        .map(strip_verbatim_prefix)
        .map_err(|error| {
            SetupError::new(
                SetupErrorCode::AclValidationFailed,
                format!(
                    "canonicalize Windows sandbox path {} failed: {error}",
                    path.display()
                ),
            )
        })
}

fn verify_stable_runner_digest(
    path: &Path,
    expected_sha256: &str,
    require_single_link: bool,
) -> SetupResult<()> {
    let mut file = File::open(path).map_err(|error| {
        SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "open protected sandbox runner {} failed: {error}",
                path.display()
            ),
        )
    })?;
    let opened_metadata = file.metadata().map_err(|error| {
        SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "inspect opened sandbox runner {} failed: {error}",
                path.display()
            ),
        )
    })?;
    let opened_identity = protected_file_identity(&file, path)?;
    if !opened_metadata.is_file()
        || opened_identity.file_size < 2
        || opened_identity.file_size > MAX_PROTECTED_RUNNER_BYTES
        || opened_identity.volume_serial_number == 0
        || opened_identity.file_index == 0
        || (require_single_link && opened_identity.number_of_links != 1)
    {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "protected sandbox runner {} has an unsafe file identity",
                path.display()
            ),
        ));
    }

    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| {
            SetupError::new(
                SetupErrorCode::AclValidationFailed,
                format!(
                    "hash protected sandbox runner {} failed: {error}",
                    path.display()
                ),
            )
        })?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let opened_after_read = protected_file_identity(&file, path)?;
    let reopened = File::open(path).map_err(|error| {
        SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "reopen sandbox runner path {} failed: {error}",
                path.display()
            ),
        )
    })?;
    let path_after_read = protected_file_identity(&reopened, path)?;
    if opened_after_read != opened_identity || path_after_read != opened_identity {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "protected sandbox runner {} changed during validation",
                path.display()
            ),
        ));
    }
    let actual_sha256 = hex_encode(&hasher.finalize());
    if actual_sha256 != expected_sha256 {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "protected sandbox runner {} digest does not match its directory",
                path.display()
            ),
        ));
    }
    Ok(())
}

fn verify_protected_runner_readiness(request: &SetupRequest) -> SetupResult<()> {
    let contract = validate_protected_runner_contract(request)?;
    verify_protected_runner_materialization(&contract)?;
    let owner_sid = win32::resolve_account_sid(&request.owner_account)?;
    let sandbox_group_sid = win32::resolve_account_sid(SANDBOX_GROUP_NAME)?;
    win32::verify_protected_runner_boundary(
        &contract.bin_root,
        &contract.runner_path,
        &owner_sid,
        &sandbox_group_sid,
    )
}

fn verify_previous_protected_runner_generation(
    contract: &ProtectedRunnerContract,
    owner_sid: &[u8],
    sandbox_group_sid: &[u8],
) -> SetupResult<()> {
    verify_protected_runner_materialization(contract)?;
    win32::verify_protected_runner_boundary(
        &contract.bin_root,
        &contract.runner_path,
        owner_sid,
        sandbox_group_sid,
    )
}

/// Performs the complete runtime readiness check, including the protected
/// digest-addressed executable boundary that is intentionally not represented
/// as an ordinary dynamic ACL grant.
pub fn inspect_readiness(request: &SetupRequest) -> SetupResult<ReadinessReport> {
    let mut report = state::inspect_readiness(request)?;
    if let Err(error) = verify_protected_runner_readiness(request) {
        report.issues.push(ReadinessIssue {
            // Reuse the existing bounded diagnostic code consumed by the TS
            // setup service; raw helper paths/details never cross that boundary.
            code: "root_acl_invalid",
            detail: error.message,
        });
        report.ready = false;
    }
    Ok(report)
}

/// Loads credentials only after both durable setup state and the protected
/// runner materialization pass deep readback.
pub fn load_ready_credentials(request: &SetupRequest) -> SetupResult<SandboxCredentials> {
    let report = inspect_readiness(request)?;
    if !report.ready {
        return Err(SetupError::new(
            SetupErrorCode::SecretStateInvalid,
            format!(
                "Windows sandbox is not ready: {}",
                format_issues(&report.issues)
            ),
        ));
    }
    state::load_ready_credentials(request)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LegacyBaseAclMigration {
    bundle_root: PathBuf,
    runner_path: PathBuf,
}

fn legacy_base_acl_records(
    bundle_root: &Path,
    runner_path: &Path,
) -> SetupResult<Vec<AclRequirementRecord>> {
    let mut records = Vec::with_capacity(4);
    for path in [bundle_root, runner_path] {
        for access in [AclAccess::AllowRead, AclAccess::DenyWrite] {
            records.push(AclRequirementRecord {
                path: normalize_plan_path(path)?,
                principal: AclPrincipal::SandboxGroup,
                access,
            });
        }
    }
    records.sort();
    Ok(records)
}

fn validate_legacy_marker_acl_records(
    marker: &SetupMarker,
    current_records: &[AclRequirementRecord],
    bundle_root: &Path,
    runner_path: &Path,
) -> SetupResult<bool> {
    if marker.acl_requirements == current_records {
        return Ok(false);
    }
    if marker.acl_requirements != legacy_base_acl_records(bundle_root, runner_path)? {
        return Err(SetupError::new(
            SetupErrorCode::OwnershipMarkerInvalid,
            "owned sandbox marker has an ACL contract that is neither current nor the exact supported legacy runner tuple",
        ));
    }
    Ok(true)
}

fn protected_runner_contract_from_records(
    request: &SetupRequest,
    records: &[AclRequirementRecord],
) -> Option<ProtectedRunnerContract> {
    if records.len() != 2 {
        return None;
    }
    let mut historical_request = request.clone();
    historical_request.acl_requirements = records
        .iter()
        .map(|record| AclRequirement {
            path: PathBuf::from(&record.path),
            principal: record.principal.clone(),
            access: record.access,
        })
        .collect();
    historical_request.initial_runtime_acl_requirements.clear();
    validate_protected_runner_contract(&historical_request).ok()
}

/// Recognizes only the historical HBS base ACL tuple tied to the exact verified
/// helper bundle currently executing. The old source runner must still be the
/// setup helper's sibling and byte-identical to the digest-addressed protected
/// copy. Unknown marker paths or arbitrary old binaries are never mutated.
fn pending_legacy_base_acl_migration(
    request: &SetupRequest,
    marker: &SetupMarker,
    current_records: &[AclRequirementRecord],
    protected_runner: &ProtectedRunnerContract,
) -> SetupResult<Option<LegacyBaseAclMigration>> {
    if marker.acl_requirements == current_records {
        return Ok(None);
    }
    if let Some(previous_protected_runner) =
        protected_runner_contract_from_records(request, &marker.acl_requirements)
    {
        // Digest-addressed generations are expected to change across native
        // bundle upgrades. Accept only a previous contract under the same fixed
        // HBS bin after deep byte, path, owner and exact protected-DACL readback.
        // The old immutable generation remains in place and is never revoked,
        // rewritten or deleted by setup.
        let owner_sid = win32::resolve_account_sid(&request.owner_account)?;
        let sandbox_group_sid = win32::resolve_account_sid(SANDBOX_GROUP_NAME)?;
        verify_previous_protected_runner_generation(
            &previous_protected_runner,
            &owner_sid,
            &sandbox_group_sid,
        )?;
        return Ok(None);
    }
    let setup_executable = std::env::current_exe().map_err(|error| {
        SetupError::new(
            SetupErrorCode::OwnershipMarkerInvalid,
            format!("resolve verified setup helper path for ACL migration failed: {error}"),
        )
    })?;
    let setup_name = setup_executable
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| value.eq_ignore_ascii_case(SETUP_HELPER_FILE_NAME))
        .ok_or_else(|| {
            SetupError::new(
                SetupErrorCode::OwnershipMarkerInvalid,
                "legacy ACL migration is available only to the fixed HBS setup helper",
            )
        })?;
    debug_assert!(setup_name.eq_ignore_ascii_case(SETUP_HELPER_FILE_NAME));
    let canonical_setup = canonicalize_existing(&setup_executable)?;
    let bundle_root = canonical_setup.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::OwnershipMarkerInvalid,
            "verified setup helper has no bundle root",
        )
    })?;
    let runner_path = bundle_root.join(RUNNER_FILE_NAME);
    let canonical_runner = canonicalize_existing(&runner_path)?;
    if canonical_runner.parent() != Some(bundle_root)
        || canonical_runner
            .file_name()
            .and_then(|value| value.to_str())
            .is_none_or(|value| !value.eq_ignore_ascii_case(RUNNER_FILE_NAME))
    {
        return Err(SetupError::new(
            SetupErrorCode::OwnershipMarkerInvalid,
            "legacy sandbox runner is not the exact verified setup-helper sibling",
        ));
    }
    if !validate_legacy_marker_acl_records(marker, current_records, bundle_root, &canonical_runner)?
    {
        return Ok(None);
    }
    verify_canonical_path_identity(bundle_root, true)?;
    verify_canonical_path_identity(&canonical_runner, false)?;
    verify_stable_runner_digest(&canonical_runner, &protected_runner.runner_sha256, true)?;
    Ok(Some(LegacyBaseAclMigration {
        bundle_root: bundle_root.to_path_buf(),
        runner_path: canonical_runner,
    }))
}

fn has_ambiguous_components(path: &Path) -> bool {
    path.components()
        .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
}

fn validate_acl_requirements(
    requirements: &[AclRequirement],
) -> SetupResult<Vec<AclRequirementRecord>> {
    let mut records = Vec::with_capacity(requirements.len());
    for requirement in requirements {
        if !requirement.path.is_absolute() {
            return Err(SetupError::new(
                SetupErrorCode::InvalidRequest,
                format!(
                    "Windows sandbox ACL path must be absolute: {}",
                    requirement.path.display()
                ),
            ));
        }
        let principal = match &requirement.principal {
            AclPrincipal::Sid(value) => {
                let normalized = value.trim().to_ascii_uppercase();
                if !normalized.starts_with("S-") || normalized.contains('\0') {
                    return Err(SetupError::new(
                        SetupErrorCode::InvalidRequest,
                        format!("invalid explicit ACL SID: {value}"),
                    ));
                }
                AclPrincipal::Sid(normalized)
            }
            value => value.clone(),
        };
        records.push(AclRequirementRecord {
            path: normalize_plan_path(&requirement.path)?,
            principal,
            access: requirement.access,
        });
    }
    records.sort();
    if records.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "Windows sandbox ACL plan contains duplicate entries",
        ));
    }
    reject_conflicting_acl_records(&records)?;
    Ok(records)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WfpStatus {
    NotAttempted,
    Active,
    Unavailable,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WfpEvidence {
    pub status: WfpStatus,
    pub detail: String,
}

impl WfpEvidence {
    fn not_attempted() -> Self {
        Self {
            status: WfpStatus::NotAttempted,
            detail: "not_attempted".to_string(),
        }
    }
}

/// WFP is defense in depth.  The Windows Firewall user-scoped rule is mandatory and setup fails
/// if local policy is ineffective; failure of this hook is recorded but cannot weaken that rule.
pub trait WfpHardener {
    fn apply_best_effort(&self, offline_sid: &str, installation_id: &str) -> WfpEvidence;
}

#[derive(Debug, Default)]
pub struct NoopWfpHardener;

impl WfpHardener for NoopWfpHardener {
    fn apply_best_effort(&self, _offline_sid: &str, _installation_id: &str) -> WfpEvidence {
        WfpEvidence {
            status: WfpStatus::Unavailable,
            detail: "no_wfp_backend_registered".to_string(),
        }
    }
}

/// Current-Codex-style WFP defense in depth for the HBS offline identity.
///
/// This backend never replaces or weakens the mandatory Windows Firewall rules. All WFP
/// failures, including an FFI panic, are reduced to durable best-effort evidence so setup can
/// complete only on the strength of the independently verified Firewall boundary.
#[derive(Debug, Default)]
pub struct WindowsWfpHardener;

impl WfpHardener for WindowsWfpHardener {
    fn apply_best_effort(&self, offline_sid: &str, _installation_id: &str) -> WfpEvidence {
        match std::panic::catch_unwind(|| win32::install_wfp_filters(offline_sid)) {
            Ok(Ok(installed)) => WfpEvidence {
                status: WfpStatus::Active,
                detail: format!("persistent_filters_installed_and_verified={installed}"),
            },
            Ok(Err(error)) => WfpEvidence {
                status: WfpStatus::Failed,
                detail: format!("wfp_install_or_readback_failed:{error}"),
            },
            Err(_) => WfpEvidence {
                status: WfpStatus::Failed,
                detail: "wfp_backend_panicked".to_string(),
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ElevatedSetupMode {
    EnsureReady,
    RefreshCredentials,
}

pub fn run_elevated_setup(
    request: &SetupRequest,
    wfp: &dyn WfpHardener,
) -> SetupResult<ReadinessReport> {
    run_elevated_setup_mode(request, wfp, ElevatedSetupMode::EnsureReady)
}

/// Rotates the two HBS-owned sandbox-account passwords and commits a matching
/// DPAPI-protected credential file through the elevated setup authority.
///
/// Unlike ordinary setup, this operation refuses to initialize missing state or
/// recreate missing accounts. It is only valid for an already-ready setup whose
/// ownership marker, protected control directory, accounts, Firewall, ACLs, and
/// existing secrets all pass deep readiness.
pub fn run_elevated_credential_refresh(
    request: &SetupRequest,
    wfp: &dyn WfpHardener,
) -> SetupResult<ReadinessReport> {
    run_elevated_setup_mode(request, wfp, ElevatedSetupMode::RefreshCredentials)
}

fn run_elevated_setup_mode(
    request: &SetupRequest,
    wfp: &dyn WfpHardener,
    mode: ElevatedSetupMode,
) -> SetupResult<ReadinessReport> {
    let acl_records = request.validate()?;
    if mode == ElevatedSetupMode::RefreshCredentials
        && !request.initial_runtime_acl_requirements.is_empty()
    {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "sandbox credential refresh cannot carry runtime ACL side effects",
        ));
    }
    let protected_runner = validate_protected_runner_contract(request)?;
    verify_protected_runner_materialization(&protected_runner)?;
    if !win32::process_is_elevated()? {
        return Err(SetupError::new(
            SetupErrorCode::ElevationRequired,
            "elevated Windows sandbox setup requires a fully elevated token",
        ));
    }

    let owner_sid_bytes = win32::resolve_account_sid(&request.owner_account)?;
    let owner_sid = win32::sid_to_string(&owner_sid_bytes)?;
    // Fixed accounts/Firewall, shared-path ACL mutations, then the owner's
    // private marker/DPAPI state: every mutating entry point uses this order.
    let _machine_setup_lock = win32::SetupMutex::acquire_machine_elevated()?;
    let _acl_mutation_lock = win32::SetupMutex::acquire_shared_acl_mutation(&owner_sid)?;
    let _setup_lock = win32::SetupMutex::acquire(&owner_sid)?;
    let paths = request.paths();

    let state_root_exists = paths.state_root.try_exists().map_err(|error| {
        SetupError::new(
            SetupErrorCode::IoFailed,
            format!("inspect Windows sandbox state root failed: {error}"),
        )
    })?;
    if state_root_exists {
        // Do not change the DACL of an existing directory until its marker proves HBS ownership.
        win32::verify_safe_directory_shape(&paths.state_root)?;
    }
    let existing_marker = if state_root_exists {
        read_marker(&paths)?
    } else {
        None
    };
    let (mut marker, adopted_existing_accounts) = match existing_marker {
        Some(marker) => {
            marker.validate_ownership(&owner_sid)?;
            // A marker inside a directory whose DACL is not already protected is forgeable and
            // cannot authorize setup to take that directory over.  Recovery requires an explicit
            // reprovisioning decision instead of silently repairing ambiguous ownership.
            win32::verify_private_directory(&paths.state_root, &owner_sid_bytes)?;
            marker.validate_supported_generation()?;
            (marker, false)
        }
        None if mode == ElevatedSetupMode::RefreshCredentials => {
            return Err(SetupError::new(
                SetupErrorCode::OwnershipMarkerInvalid,
                "sandbox credential refresh requires an existing HBS ownership marker",
            ));
        }
        None => {
            let (installation_id, adopted_existing_accounts) =
                match win32::inspect_adoptable_installation_id()? {
                    Some(installation_id) => (installation_id, true),
                    None => (win32::random_hex(16)?, false),
                };
            // A complete marker-less principal set may be adopted by another Windows owner, but
            // dynamic Firewall names are machine-wide. Prove their ownership before the first
            // directory, marker, password, ACL, or Firewall mutation in this setup attempt.
            win32::verify_owned_firewall_rules_or_absent(&installation_id)?;
            if state_root_exists && !win32::directory_is_empty(&paths.state_root)? {
                let recoverable = win32::private_directory_contains_only_atomic_write_temps(
                    &paths.state_root,
                    &owner_sid_bytes,
                )
                .map_err(|error| {
                    SetupError::new(
                        SetupErrorCode::ControlDirectoryUnsafe,
                        format!(
                            "unowned Windows sandbox state directory is not a protected interrupted-write residue: {}",
                            error.message
                        ),
                    )
                })?;
                if !recoverable {
                    return Err(SetupError::new(
                        SetupErrorCode::ControlDirectoryUnsafe,
                        "unowned Windows sandbox state directory contains an unexpected entry",
                    ));
                }
                win32::remove_private_atomic_write_temps(&paths.state_root, &owner_sid_bytes)?;
            }
            win32::ensure_private_directory(&paths.state_root, &owner_sid_bytes)?;
            let marker = SetupMarker::new_provisioning(
                installation_id,
                owner_sid.clone(),
                request.firewall.clone(),
                acl_records.clone(),
            );
            write_marker(&paths, &marker)?;
            (marker, adopted_existing_accounts)
        }
    };

    // The marker proves this private directory belongs to this installation.
    // Under the setup locks, remove only exact temp names left by a process hard
    // crash; canonical state and unknown entries are never treated as residue.
    win32::remove_owned_private_atomic_write_residue(&paths.state_root, &owner_sid_bytes)?;

    if mode == ElevatedSetupMode::RefreshCredentials {
        if !marker.is_current_generation()
            || !matches!(marker.phase, MarkerPhase::Ready)
            || !marker.matches_request(&request.firewall, &acl_records)
        {
            return Err(SetupError::new(
                SetupErrorCode::AccountValidationFailed,
                "sandbox credential refresh requires the current ready setup contract",
            ));
        }
        let report = inspect_readiness(request)?;
        if !report.ready {
            return Err(SetupError::new(
                SetupErrorCode::AccountValidationFailed,
                format!(
                    "refusing sandbox credential refresh while setup is not deeply ready: {}",
                    format_issues(&report.issues)
                ),
            ));
        }
        // `inspect_owned_accounts` requires all reserved principals to exist and
        // carry this marker's installation identity. Credential recovery never
        // creates a missing account or takes ownership of an unknown object.
        win32::inspect_owned_accounts(&marker.installation_id)?;
    }

    if mode == ElevatedSetupMode::EnsureReady
        && marker.is_current_generation()
        && matches!(marker.phase, MarkerPhase::Ready)
        && marker.matches_request(&request.firewall, &acl_records)
    {
        let report = inspect_readiness(request)?;
        if report.ready {
            let accounts = win32::inspect_owned_accounts(&marker.installation_id)?;
            apply_initial_runtime_acl_requirements(request, &paths, &accounts)?;
            // WFP is deliberately not a readiness prerequisite, but an explicit elevated setup
            // run should retry and read back this defense-in-depth layer instead of preserving a
            // historical failure forever. Mandatory controls have already passed deep readiness.
            let offline_sid = marker.offline.sid.as_deref().ok_or_else(|| {
                SetupError::new(
                    SetupErrorCode::AccountValidationFailed,
                    "ready sandbox marker has no offline account SID",
                )
            })?;
            marker.wfp = wfp.apply_best_effort(offline_sid, &marker.installation_id);
            marker.updated_at_unix_ms = now_unix_ms();
            write_marker(&paths, &marker)?;
            return Ok(report);
        }
    }

    win32::verify_owned_objects_or_absent(&marker.installation_id)?;
    let legacy_base_acl = if mode == ElevatedSetupMode::EnsureReady {
        pending_legacy_base_acl_migration(request, &marker, &acl_records, &protected_runner)?
    } else {
        None
    };
    if let Some(legacy) = &legacy_base_acl {
        // This is the only mutation authorized by an old base ACL tuple. It is
        // intentionally completed while the authenticated old marker is still
        // intact; `begin_refresh` must never erase the evidence first.
        let existing_accounts = win32::inspect_owned_accounts(&marker.installation_id)?;
        let sandbox_group_sid = win32::sid_from_string(&existing_accounts.group_sid)?;
        win32::migrate_legacy_base_acl_entries(
            &legacy.bundle_root,
            &legacy.runner_path,
            &sandbox_group_sid,
        )?;
    }
    marker.begin_refresh(request.firewall.clone(), acl_records.clone());
    write_marker(&paths, &marker)?;

    // The secrets directory is created with the protected DACL before any DPAPI blob exists.
    win32::ensure_private_directory(&paths.secrets_root, &owner_sid_bytes)?;
    win32::remove_owned_private_atomic_write_residue(&paths.secrets_root, &owner_sid_bytes)?;

    let offline_password = win32::random_password()?;
    let online_password = win32::random_password()?;
    let account_evidence =
        if mode == ElevatedSetupMode::RefreshCredentials || adopted_existing_accounts {
            win32::rotate_owned_account_passwords(
                &marker.installation_id,
                &offline_password,
                &online_password,
            )?
        } else {
            win32::provision_accounts(&marker.installation_id, &offline_password, &online_password)?
        };
    hide_sandbox_accounts(&[OFFLINE_ACCOUNT_NAME, ONLINE_ACCOUNT_NAME]);

    let sandbox_group_sid = win32::sid_from_string(&account_evidence.group_sid)?;
    win32::ensure_protected_runner_boundary(
        &protected_runner.bin_root,
        &protected_runner.runner_path,
        &owner_sid_bytes,
        &sandbox_group_sid,
    )?;

    if mode == ElevatedSetupMode::EnsureReady {
        apply_initial_runtime_acl_requirements(request, &paths, &account_evidence)?;
    }

    win32::ensure_offline_firewall(
        &request.firewall,
        &account_evidence.offline_sid,
        &marker.installation_id,
    )?;

    let secrets = protect_credentials(
        &marker,
        &account_evidence,
        &offline_password,
        &online_password,
    )?;
    write_secrets(&paths, &secrets)?;
    verify_secrets(&paths, &marker, &account_evidence)?;

    marker.group.sid = Some(account_evidence.group_sid.clone());
    marker.offline.sid = Some(account_evidence.offline_sid.clone());
    marker.online.sid = Some(account_evidence.online_sid.clone());
    marker.wfp = wfp.apply_best_effort(&account_evidence.offline_sid, &marker.installation_id);
    marker.phase = MarkerPhase::Ready;
    marker.updated_at_unix_ms = now_unix_ms();
    write_marker(&paths, &marker)?;

    let report = inspect_readiness(request)?;
    if !report.ready {
        marker.phase = MarkerPhase::Provisioning;
        marker.updated_at_unix_ms = now_unix_ms();
        write_marker(&paths, &marker)?;
        return Err(SetupError::new(
            SetupErrorCode::AccountValidationFailed,
            format!(
                "Windows sandbox failed post-commit deep readiness: {}",
                format_issues(&report.issues)
            ),
        ));
    }
    Ok(report)
}

fn apply_initial_runtime_acl_requirements(
    request: &SetupRequest,
    paths: &SetupPaths,
    accounts: &win32::AccountEvidence,
) -> SetupResult<()> {
    if request.initial_runtime_acl_requirements.is_empty() {
        return Ok(());
    }
    validate_runtime_acl_contract(request, &request.initial_runtime_acl_requirements)?;
    let mut applicable = Vec::with_capacity(request.initial_runtime_acl_requirements.len());
    for requirement in &request.initial_runtime_acl_requirements {
        let exists = requirement.path.try_exists().map_err(|error| {
            SetupError::new(
                SetupErrorCode::AclProvisionFailed,
                format!(
                    "inspect initial runtime ACL target {} failed: {error}",
                    requirement.path.display()
                ),
            )
        })?;
        if !exists {
            if matches!(
                requirement.access,
                AclAccess::DenyRead | AclAccess::DenyWrite
            ) {
                fs::create_dir_all(&requirement.path).map_err(|error| {
                    SetupError::new(
                        SetupErrorCode::AclProvisionFailed,
                        format!(
                            "materialize initial runtime deny target {} failed: {error}",
                            requirement.path.display()
                        ),
                    )
                })?;
            } else {
                continue;
            }
        }
        applicable.push(requirement.clone());
    }
    let requirements = normalize_runtime_acl_requirements(applicable)?;
    let resolved = requirements
        .into_iter()
        .map(|requirement| {
            let sid = resolve_acl_principal(&requirement, accounts)?;
            let sid_string = win32::sid_to_string(&sid)?;
            Ok(ResolvedRuntimeAclRequirement {
                requirement,
                sid,
                sid_string,
            })
        })
        .collect::<SetupResult<Vec<_>>>()?;
    reconcile_runtime_acl_requirements(request, paths, &resolved)
}

/// Refreshes Codex-style per-run ACL roots without changing the durable setup identity.
///
/// `base_request` contains only the stable elevated-setup controls (control/runtime files and the
/// offline Firewall mode).  Dynamic workspace roots are validated and applied only after the
/// complete base readiness check succeeds.  They are intentionally not written to the marker,
/// because changing command roots must not masquerade as setup ownership drift.
pub fn normalize_runtime_acl_requirements(
    requirements: Vec<AclRequirement>,
) -> SetupResult<Vec<AclRequirement>> {
    validate_acl_requirements(&requirements)?;
    let mut seen = BTreeSet::new();
    let mut normalized = Vec::with_capacity(requirements.len());
    for mut requirement in requirements {
        requirement.path = fs::canonicalize(&requirement.path).unwrap_or(requirement.path);
        let path_key = runtime_path_key(&requirement.path);
        let key = (path_key, requirement.principal.clone(), requirement.access);
        if seen.insert(key) {
            normalized.push(requirement);
        }
    }
    normalized.sort_by(|left, right| {
        runtime_path_key(&left.path)
            .cmp(&runtime_path_key(&right.path))
            .then_with(|| left.principal.cmp(&right.principal))
            .then_with(|| left.access.cmp(&right.access))
    });
    validate_acl_requirements(&normalized)?;
    Ok(normalized)
}

pub fn refresh_runtime_acl_requirements(
    base_request: &SetupRequest,
    requirements: &[AclRequirement],
) -> SetupResult<()> {
    let requirements = normalize_runtime_acl_requirements(requirements.to_vec())
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Validation))?;
    validate_runtime_acl_contract(base_request, &requirements)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Validation))?;

    let owner_sid = win32::resolve_account_sid(&base_request.owner_account)
        .and_then(|sid| win32::sid_to_string(&sid))
        .map_err(|error| {
            error.with_runtime_acl_phase(RuntimeAclFailurePhase::PrincipalResolution)
        })?;
    let _acl_mutation_lock = win32::SetupMutex::acquire_shared_acl_mutation(&owner_sid)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Lock))?;
    let _setup_lock = win32::SetupMutex::acquire(&owner_sid)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Lock))?;
    let report = inspect_readiness(base_request)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Readiness))?;
    if !report.ready {
        return Err(SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!(
                "refusing runtime ACL refresh while the base Windows sandbox is not ready: {}",
                format_issues(&report.issues)
            ),
        )
        .with_runtime_acl_phase(RuntimeAclFailurePhase::Readiness));
    }

    let paths = base_request.paths();
    let marker = read_marker(&paths)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Readiness))?
        .ok_or_else(|| {
            SetupError::new(
                SetupErrorCode::OwnershipMarkerInvalid,
                "Windows sandbox marker disappeared before runtime ACL refresh",
            )
            .with_runtime_acl_phase(RuntimeAclFailurePhase::Readiness)
        })?;
    let accounts = win32::inspect_owned_accounts(&marker.installation_id).map_err(|error| {
        error.with_runtime_acl_phase(RuntimeAclFailurePhase::PrincipalResolution)
    })?;
    let resolved = requirements
        .into_iter()
        .map(|requirement| {
            let sid = resolve_acl_principal(&requirement, &accounts)?;
            let sid_string = win32::sid_to_string(&sid)?;
            Ok(ResolvedRuntimeAclRequirement {
                requirement,
                sid,
                sid_string,
            })
        })
        .collect::<SetupResult<Vec<_>>>()
        .map_err(|error| {
            error.with_runtime_acl_phase(RuntimeAclFailurePhase::PrincipalResolution)
        })?;
    reconcile_runtime_acl_requirements(base_request, &paths, &resolved)
        .map_err(|error| error.with_runtime_acl_phase(RuntimeAclFailurePhase::Reconciliation))
}

#[derive(Debug)]
struct ResolvedRuntimeAclRequirement {
    requirement: AclRequirement,
    sid: Vec<u8>,
    sid_string: String,
}

fn reconcile_runtime_acl_requirements(
    base_request: &SetupRequest,
    paths: &SetupPaths,
    requirements: &[ResolvedRuntimeAclRequirement],
) -> SetupResult<()> {
    let previous_deny_read = load_runtime_deny_read_acl_state(paths)?;
    let owner_sid = win32::resolve_account_sid(&base_request.owner_account)?;
    reconcile_runtime_acl_requirements_with_protection(
        base_request,
        &previous_deny_read,
        requirements,
        |requirements| apply_runtime_acl_requirements(requirements, &owner_sid),
        |sid_string, path| {
            let sid = win32::sid_from_string(sid_string)?;
            win32::revoke_runtime_acl_entries_for_sid(path, &sid)
        },
        |desired| write_runtime_deny_read_acl_state(paths, desired),
    )
}

fn reconcile_runtime_acl_requirements_with_protection(
    base_request: &SetupRequest,
    previous_deny_read: &BTreeMap<String, Vec<PathBuf>>,
    requirements: &[ResolvedRuntimeAclRequirement],
    apply: impl FnMut(&[ResolvedRuntimeAclRequirement]) -> SetupResult<()>,
    revoke: impl FnMut(&str, &Path) -> SetupResult<()>,
    persist: impl FnMut(&BTreeMap<String, Vec<PathBuf>>) -> SetupResult<()>,
) -> SetupResult<()> {
    reconcile_runtime_acl_requirements_with_protection_and_canonicalizer(
        base_request,
        previous_deny_read,
        requirements,
        apply,
        revoke,
        persist,
        canonicalize_runtime_acl_path_if_existing,
    )
}

fn reconcile_runtime_acl_requirements_with_protection_and_canonicalizer(
    _base_request: &SetupRequest,
    previous_deny_read: &BTreeMap<String, Vec<PathBuf>>,
    requirements: &[ResolvedRuntimeAclRequirement],
    apply: impl FnMut(&[ResolvedRuntimeAclRequirement]) -> SetupResult<()>,
    revoke: impl FnMut(&str, &Path) -> SetupResult<()>,
    mut persist: impl FnMut(&BTreeMap<String, Vec<PathBuf>>) -> SetupResult<()>,
    canonicalize_existing: impl Fn(&Path) -> SetupResult<Option<PathBuf>>,
) -> SetupResult<()> {
    let (canonical_previous, dropped_missing) =
        discard_protected_runtime_deny_read_state_with(previous_deny_read, canonicalize_existing)?;
    let desired = desired_runtime_deny_read_state(requirements);
    let persist_missing_cleanup = dropped_missing && canonical_previous == desired;
    reconcile_runtime_acl_requirements_with(
        &canonical_previous,
        requirements,
        apply,
        revoke,
        &mut persist,
    )?;
    if persist_missing_cleanup {
        // No filesystem object exists to clean, so only the stale metadata
        // needs to be removed.
        persist(&desired)?;
    }
    Ok(())
}

fn reconcile_runtime_acl_requirements_with(
    previous_deny_read: &BTreeMap<String, Vec<PathBuf>>,
    requirements: &[ResolvedRuntimeAclRequirement],
    mut apply: impl FnMut(&[ResolvedRuntimeAclRequirement]) -> SetupResult<()>,
    mut revoke: impl FnMut(&str, &Path) -> SetupResult<()>,
    mut persist: impl FnMut(&BTreeMap<String, Vec<PathBuf>>) -> SetupResult<()>,
) -> SetupResult<()> {
    let desired_deny_read = desired_runtime_deny_read_state(requirements);

    // Match current Codex ordering: establish the complete new deny set before
    // removing stale entries from an earlier, narrower profile.
    apply(requirements)?;
    let stale = stale_runtime_deny_read_entries(previous_deny_read, &desired_deny_read);
    for (sid_string, path) in &stale {
        revoke(sid_string, path)?;
    }
    if !stale.is_empty() {
        // Stale cleanup is principal-scoped. Restore every entry in the current
        // plan afterward so an allow/deny-write ACE for the same HBS SID and path
        // cannot be lost while removing its old deny-read ACE.
        apply(requirements)?;
    }
    if previous_deny_read != &desired_deny_read {
        persist(&desired_deny_read)?;
    }
    Ok(())
}

fn apply_runtime_acl_requirements(
    requirements: &[ResolvedRuntimeAclRequirement],
    owner_sid: &[u8],
) -> SetupResult<()> {
    // A dedicated account owns files it creates. Preserve the real user's
    // ordinary file access and ability to apply the next command's deny ACLs
    // before allowing creation. Administrator membership alone does not grant
    // that access to a medium-integrity user process.
    for resolved in requirements {
        if resolved.requirement.principal == AclPrincipal::SandboxGroup
            && resolved.requirement.access == AclAccess::AllowWrite
        {
            win32::ensure_runtime_owner_workspace_access(&resolved.requirement.path, owner_sid)?;
        }
    }
    for resolved in requirements {
        win32::ensure_runtime_acl_requirement(
            &resolved.requirement,
            &resolved.sid,
            runtime_allow_read_accepts_well_known_acl(&resolved.requirement),
        )?;
    }
    Ok(())
}

fn desired_runtime_deny_read_state(
    requirements: &[ResolvedRuntimeAclRequirement],
) -> BTreeMap<String, Vec<PathBuf>> {
    let mut state = BTreeMap::<String, Vec<PathBuf>>::new();
    for resolved in requirements {
        if resolved.requirement.access == AclAccess::DenyRead {
            state
                .entry(resolved.sid_string.clone())
                .or_default()
                .push(resolved.requirement.path.clone());
        }
    }
    for paths in state.values_mut() {
        paths.sort_by_key(|path| runtime_path_key(path));
        paths.dedup_by(|left, right| runtime_path_key(left) == runtime_path_key(right));
    }
    state
}

fn discard_protected_runtime_deny_read_state_with(
    previous: &BTreeMap<String, Vec<PathBuf>>,
    canonicalize_existing: impl Fn(&Path) -> SetupResult<Option<PathBuf>>,
) -> SetupResult<(BTreeMap<String, Vec<PathBuf>>, bool)> {
    let mut dropped = false;
    let mut canonical_previous = BTreeMap::new();
    for (sid, paths) in previous {
        let mut retained = Vec::new();
        for path in paths {
            let Some(canonical) = canonicalize_existing(path)? else {
                // No filesystem object exists to clean. Dropping only the
                // stale metadata avoids a create/reparse race before revoke.
                dropped = true;
                continue;
            };
            // Revoke the resolved target rather than following the original
            // alias again after validation.
            retained.push(canonical);
        }
        retained.sort_by_key(|path| runtime_path_key(path));
        retained.dedup_by(|left, right| runtime_path_key(left) == runtime_path_key(right));
        if !retained.is_empty() {
            canonical_previous.insert(sid.clone(), retained);
        }
    }
    Ok((canonical_previous, dropped))
}

fn canonicalize_runtime_acl_path_if_existing(path: &Path) -> SetupResult<Option<PathBuf>> {
    let exists = path.try_exists().map_err(|error| {
        SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!(
                "inspect stale runtime ACL path {} failed: {error}",
                path.display()
            ),
        )
    })?;
    if !exists {
        return Ok(None);
    }
    canonicalize_existing(path).map(Some)
}

fn stale_runtime_deny_read_entries(
    previous: &BTreeMap<String, Vec<PathBuf>>,
    desired: &BTreeMap<String, Vec<PathBuf>>,
) -> Vec<(String, PathBuf)> {
    let desired_keys = desired
        .iter()
        .map(|(sid, paths)| {
            (
                sid,
                paths
                    .iter()
                    .map(|path| runtime_path_key(path))
                    .collect::<BTreeSet<_>>(),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let mut stale = Vec::new();
    for (sid, paths) in previous {
        let current = desired_keys.get(sid);
        for path in paths {
            if current.is_none_or(|keys| !keys.contains(&runtime_path_key(path))) {
                stale.push((sid.clone(), path.clone()));
            }
        }
    }
    stale.sort_by(|left, right| {
        left.0
            .cmp(&right.0)
            .then_with(|| runtime_path_key(&left.1).cmp(&runtime_path_key(&right.1)))
    });
    stale
}

fn runtime_allow_read_accepts_well_known_acl(requirement: &AclRequirement) -> bool {
    requirement.principal == AclPrincipal::SandboxGroup
        && requirement.access == AclAccess::AllowRead
}

/// Applies the capability-SID ACL plan used by the current-user restricted-token
/// backend. Unlike the dedicated-account path this does not depend on durable
/// account/firewall setup, and therefore accepts explicit SIDs only.
pub fn apply_explicit_sid_acl_requirements(requirements: &[AclRequirement]) -> SetupResult<()> {
    validate_explicit_sid_acl_requirements(requirements)?;
    let control_roots = explicit_sid_runtime_acl_control_roots()?;
    validate_requirements_against_control_roots(requirements, &control_roots)
        .map_err(|error| SetupError::new(SetupErrorCode::AclValidationFailed, error.message))?;
    for requirement in requirements {
        let AclPrincipal::Sid(value) = &requirement.principal else {
            unreachable!("validated explicit SID principal")
        };
        let sid = win32::sid_from_string(value)?;
        win32::ensure_acl_requirement(requirement, &sid)?;
    }
    Ok(())
}

fn validate_explicit_sid_acl_requirements(requirements: &[AclRequirement]) -> SetupResult<()> {
    let mut records = Vec::with_capacity(requirements.len());
    for requirement in requirements {
        if requirement.access == AclAccess::DenyRead {
            return Err(SetupError::new(
                SetupErrorCode::InvalidRequest,
                "WRITE_RESTRICTED current-user sandbox cannot enforce capability-SID deny-read",
            ));
        }
        let AclPrincipal::Sid(value) = &requirement.principal else {
            return Err(SetupError::new(
                SetupErrorCode::InvalidRequest,
                "unelevated ACL preparation accepts explicit capability SIDs only",
            ));
        };
        let normalized_sid = value.trim().to_ascii_uppercase();
        if !normalized_sid.starts_with("S-") || normalized_sid.contains('\0') {
            return Err(SetupError::new(
                SetupErrorCode::InvalidRequest,
                format!("invalid explicit ACL SID: {value}"),
            ));
        }
        records.push(AclRequirementRecord {
            path: normalize_plan_path(&requirement.path)?,
            principal: AclPrincipal::Sid(normalized_sid),
            access: requirement.access,
        });
    }
    records.sort();
    if records.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "Windows sandbox ACL plan contains duplicate entries",
        ));
    }
    reject_conflicting_acl_records(&records)?;
    Ok(())
}

fn explicit_sid_runtime_acl_control_roots() -> SetupResult<Vec<PathBuf>> {
    let hbs_root = win32::current_owner_local_app_data()?.join("HongBaoShu");
    let candidates = [
        hbs_root.join("windows-sandbox"),
        hbs_root.join(PROTECTED_BIN_DIRECTORY_NAME),
    ];
    Ok(candidates.into_iter().collect())
}

pub(super) fn path_has_everyone_write_allow(path: &Path) -> SetupResult<bool> {
    win32::path_has_everyone_write_allow(path)
}

fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let value = path.to_string_lossy();
    if let Some(rest) = value.strip_prefix("\\\\?\\UNC\\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = value.strip_prefix("\\\\?\\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

fn runtime_path_key(path: &Path) -> String {
    let key = path
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    if let Some(rest) = key.strip_prefix("//?/unc/") {
        format!("//{rest}")
    } else if let Some(rest) = key.strip_prefix("//?/") {
        rest.to_string()
    } else {
        key
    }
}

fn runtime_path_is_same_or_inside(root: &Path, candidate: &Path) -> bool {
    let root = runtime_path_key(root);
    let candidate = runtime_path_key(candidate);
    candidate == root || candidate.starts_with(&format!("{}/", root.trim_end_matches('/')))
}

fn validate_runtime_acl_contract(
    base_request: &SetupRequest,
    requirements: &[AclRequirement],
) -> SetupResult<()> {
    let base_records = base_request.validate()?;
    validate_dynamic_acl_records(base_request, &base_records, requirements)
}

fn validate_dynamic_acl_records(
    base_request: &SetupRequest,
    base_records: &[AclRequirementRecord],
    requirements: &[AclRequirement],
) -> SetupResult<()> {
    let dynamic_records = validate_acl_requirements(requirements)?;
    let control_roots = runtime_acl_control_roots(base_request)?;
    validate_requirements_against_control_roots(requirements, &control_roots)?;
    let mut combined_records = base_records.to_vec();
    combined_records.extend(dynamic_records);
    combined_records.sort();
    reject_conflicting_acl_records(&combined_records)
}

fn validate_requirements_against_control_roots(
    requirements: &[AclRequirement],
    control_roots: &[PathBuf],
) -> SetupResult<()> {
    if requirements.iter().any(|requirement| {
        requirement.access == AclAccess::AllowWrite
            && control_roots
                .iter()
                .any(|control| runtime_path_is_same_or_inside(control, &requirement.path))
    }) {
        return Err(SetupError::new(
            SetupErrorCode::InvalidRequest,
            "runtime ACL refresh cannot grant write access inside an HBS control root",
        ));
    }
    Ok(())
}

fn runtime_acl_control_roots(base_request: &SetupRequest) -> SetupResult<Vec<PathBuf>> {
    let state_home = base_request.state_root.parent().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::InvalidRequest,
            "Windows sandbox state root has no protected state home",
        )
    })?;
    let mut roots = vec![
        base_request.state_root.clone(),
        state_home.join(PROTECTED_BIN_DIRECTORY_NAME),
    ];
    roots.sort_by_key(|path| runtime_path_key(path));
    roots.dedup_by(|left, right| runtime_path_key(left) == runtime_path_key(right));
    Ok(roots)
}

fn normalize_plan_path(path: &Path) -> SetupResult<String> {
    let value = path.to_str().ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::InvalidRequest,
            format!("Windows sandbox path is not Unicode: {}", path.display()),
        )
    })?;
    let mut normalized = value.replace('/', "\\").to_lowercase();
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    Ok(normalized)
}

fn reject_conflicting_acl_records(records: &[AclRequirementRecord]) -> SetupResult<()> {
    for (index, left) in records.iter().enumerate() {
        for right in records.iter().skip(index + 1) {
            if left.path != right.path || left.principal != right.principal {
                continue;
            }
            let conflicts = matches!(
                (left.access, right.access),
                (AclAccess::AllowRead, AclAccess::DenyRead)
                    | (AclAccess::DenyRead, AclAccess::AllowRead)
                    | (AclAccess::AllowWrite, AclAccess::DenyWrite)
                    | (AclAccess::DenyWrite, AclAccess::AllowWrite)
                    | (AclAccess::AllowWrite, AclAccess::DenyRead)
                    | (AclAccess::DenyRead, AclAccess::AllowWrite)
            );
            if conflicts {
                return Err(SetupError::new(
                    SetupErrorCode::InvalidRequest,
                    format!("conflicting Windows sandbox ACL entries for {}", left.path),
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    use super::*;

    struct TestDirectory(PathBuf);

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn request() -> SetupRequest {
        SetupRequest {
            state_root: PathBuf::from(r"C:\Users\alice\AppData\Local\HBS\sandbox"),
            owner_account: r"MACHINE\alice".to_string(),
            firewall: OfflineFirewallConfig::default(),
            acl_requirements: vec![AclRequirement {
                path: PathBuf::from(r"C:\worktree"),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowWrite,
            }],
            initial_runtime_acl_requirements: Vec::new(),
        }
    }

    fn protected_request(root: &Path, digest: &str) -> SetupRequest {
        let state_root = root.join("windows-sandbox");
        let bin_root = root.join(PROTECTED_BIN_DIRECTORY_NAME);
        let runner_path = bin_root.join(digest).join(RUNNER_FILE_NAME);
        SetupRequest {
            state_root,
            owner_account: r"MACHINE\alice".to_string(),
            firewall: OfflineFirewallConfig::default(),
            acl_requirements: vec![
                AclRequirement {
                    path: bin_root,
                    principal: AclPrincipal::SandboxGroup,
                    access: AclAccess::AllowRead,
                },
                AclRequirement {
                    path: runner_path,
                    principal: AclPrincipal::SandboxGroup,
                    access: AclAccess::AllowRead,
                },
            ],
            initial_runtime_acl_requirements: Vec::new(),
        }
    }

    #[test]
    fn shared_acl_mutation_lock_serializes_concurrent_mutations() {
        let owner_sid =
            super::super::process::current_process_user_sid().expect("current process owner SID");
        let (first_entered_tx, first_entered_rx) = mpsc::channel();
        let (release_first_tx, release_first_rx) = mpsc::channel();
        let first_owner_sid = owner_sid.clone();
        let first = thread::spawn(move || {
            with_shared_acl_mutation_lock(&first_owner_sid, || {
                first_entered_tx.send(()).expect("publish first entry");
                release_first_rx.recv().expect("release first mutation");
            })
            .expect("first owner mutation lock");
        });
        first_entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("first mutation entered");

        let (second_attempted_tx, second_attempted_rx) = mpsc::channel();
        let (second_entered_tx, second_entered_rx) = mpsc::channel();
        let second = thread::spawn(move || {
            second_attempted_tx
                .send(())
                .expect("publish second attempt");
            with_shared_acl_mutation_lock(&owner_sid, || {
                second_entered_tx.send(()).expect("publish second entry");
            })
            .expect("second owner mutation lock");
        });
        second_attempted_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("second mutation attempted");
        assert!(second_entered_rx
            .recv_timeout(Duration::from_millis(200))
            .is_err());

        release_first_tx.send(()).expect("release first mutation");
        second_entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("second mutation entered after release");
        first.join().expect("first mutation thread");
        second.join().expect("second mutation thread");
    }

    #[test]
    fn hbs_names_never_alias_codex_or_legacy_names() {
        let reserved = [
            OFFLINE_ACCOUNT_NAME,
            ONLINE_ACCOUNT_NAME,
            SANDBOX_GROUP_NAME,
        ];
        let foreign_names = [
            "CodexSandboxOffline",
            "CodexSandboxOnline",
            "CodexSandboxUsers",
            "HbsSandboxUsers",
        ];
        assert!(reserved.iter().all(|name| foreign_names
            .iter()
            .all(|foreign| !name.eq_ignore_ascii_case(foreign))));
        assert_eq!(OFFLINE_ACCOUNT_NAME, "HBSSandboxOffline");
        assert_eq!(ONLINE_ACCOUNT_NAME, "HBSSandboxOnline");
        assert_eq!(SANDBOX_GROUP_NAME, "HBSCommandSandboxUsers");
    }

    #[test]
    fn offline_firewall_default_does_not_open_local_binding() {
        let firewall = OfflineFirewallConfig::default();
        assert!(firewall.proxy_ports.is_empty());
        assert!(!firewall.allow_local_binding);
    }

    #[test]
    fn setup_accepts_codex_offline_proxy_firewall_context() {
        for firewall in [
            OfflineFirewallConfig {
                proxy_ports: vec![3128],
                allow_local_binding: false,
            },
            OfflineFirewallConfig {
                proxy_ports: vec![3128, 8081],
                allow_local_binding: true,
            },
            OfflineFirewallConfig {
                proxy_ports: Vec::new(),
                allow_local_binding: true,
            },
            OfflineFirewallConfig {
                proxy_ports: vec![1081, 8080, 43128, 43129],
                allow_local_binding: false,
            },
        ] {
            let mut request = request();
            request.firewall = firewall;
            request.validate().expect("managed proxy firewall context");
        }

        for firewall in [
            OfflineFirewallConfig {
                proxy_ports: vec![0],
                allow_local_binding: false,
            },
            OfflineFirewallConfig {
                proxy_ports: vec![3128, 3128],
                allow_local_binding: false,
            },
            OfflineFirewallConfig {
                proxy_ports: vec![8081, 3128],
                allow_local_binding: false,
            },
        ] {
            let mut request = request();
            request.firewall = firewall;
            assert_eq!(
                request.validate().expect_err("must reject").code,
                SetupErrorCode::InvalidRequest,
            );
        }
    }

    #[test]
    fn explicit_sid_acl_path_rejects_account_principals_before_win32_mutation() {
        let failure = apply_explicit_sid_acl_requirements(&[AclRequirement {
            path: PathBuf::from(r"C:\worktree"),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::AllowWrite,
        }])
        .expect_err("unelevated ACL path requires an explicit SID");
        assert_eq!(failure.code, SetupErrorCode::InvalidRequest);
    }

    #[test]
    fn explicit_sid_acl_path_rejects_untracked_deny_read_before_win32_mutation() {
        let failure = apply_explicit_sid_acl_requirements(&[AclRequirement {
            path: PathBuf::from(r"C:\secret"),
            principal: AclPrincipal::Sid("S-1-5-21-1-2-3-4".to_string()),
            access: AclAccess::DenyRead,
        }])
        .expect_err("unelevated deny-read requires the stateful elevated refresh path");

        assert_eq!(failure.code, SetupErrorCode::InvalidRequest);
    }

    #[test]
    fn explicit_sid_control_roots_do_not_include_the_broker_bundle() {
        let current_executable = std::env::current_exe().expect("current test executable");
        let bundle_root = current_executable
            .parent()
            .expect("test executable bundle root")
            .to_path_buf();
        let control_roots = explicit_sid_runtime_acl_control_roots().expect("control roots");
        assert!(control_roots
            .iter()
            .all(|root| runtime_path_key(root) != runtime_path_key(&bundle_root)));
    }

    #[test]
    fn marker_alone_is_not_runtime_readiness_evidence() {
        let request = request();
        let records = request.validate().expect("valid request");
        let marker = SetupMarker::new_provisioning(
            "0123456789abcdef0123456789abcdef".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            request.firewall.clone(),
            records,
        );
        assert_eq!(marker.phase, MarkerPhase::Provisioning);
        assert!(!matches!(marker.phase, MarkerPhase::Ready));
    }

    #[test]
    fn ownership_validation_rejects_unrelated_marker() {
        let request = request();
        let mut marker = SetupMarker::new_provisioning(
            "0123456789abcdef0123456789abcdef".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            request.firewall.clone(),
            request.validate().expect("valid request"),
        );
        marker.ownership_namespace = "legacy.hbs.sandbox".to_string();
        assert_eq!(
            marker
                .validate_ownership("S-1-5-21-1-2-3-1001")
                .expect_err("must reject")
                .code,
            SetupErrorCode::OwnershipMarkerInvalid
        );
    }

    #[test]
    fn known_legacy_setup_generation_preserves_ownership_and_enters_refresh() {
        let request = request();
        let records = request.validate().expect("valid request");
        let marker = SetupMarker::new_provisioning(
            "0123456789abcdef0123456789abcdef".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            request.firewall.clone(),
            records.clone(),
        );
        let mut encoded = serde_json::to_value(marker).expect("serialize marker");
        assert_eq!(
            encoded.get("setupGeneration"),
            Some(&serde_json::json!(SETUP_GENERATION))
        );
        encoded
            .as_object_mut()
            .expect("marker object")
            .remove("setupGeneration");
        let mut legacy: SetupMarker = serde_json::from_value(encoded).expect("legacy marker");

        legacy
            .validate_ownership("S-1-5-21-1-2-3-1001")
            .expect("ownership remains valid");
        legacy
            .validate_supported_generation()
            .expect("generation one is an explicit upgrade source");
        assert!(!legacy.is_current_generation());

        legacy.begin_refresh(request.firewall.clone(), records);
        assert!(legacy.is_current_generation());
        assert_eq!(legacy.phase, MarkerPhase::Provisioning);
    }

    #[test]
    fn current_generation_exact_legacy_acl_tuple_is_an_explicit_migration_source() {
        let request = protected_request(
            Path::new(r"C:\Users\alice\AppData\Local\HongBaoShu"),
            &"a".repeat(64),
        );
        let current_records = request.validate().expect("current protected contract");
        let bundle_root = Path::new(r"D:\HBS files\build\runtime-command-broker\win32-x64");
        let legacy_runner = bundle_root.join(RUNNER_FILE_NAME);
        let mut marker = SetupMarker::new_provisioning(
            "0123456789abcdef0123456789abcdef".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            request.firewall.clone(),
            legacy_base_acl_records(bundle_root, &legacy_runner).expect("legacy records"),
        );
        marker.setup_generation = SETUP_GENERATION;

        assert!(validate_legacy_marker_acl_records(
            &marker,
            &current_records,
            bundle_root,
            &legacy_runner,
        )
        .expect("generation two exact legacy tuple remains migratable"));
    }

    #[test]
    fn prior_protected_digest_tuple_is_recognized_without_relaxing_the_fixed_bin() {
        let hbs_root = Path::new(r"C:\Users\alice\AppData\Local\HongBaoShu");
        let current = protected_request(hbs_root, &"b".repeat(64));
        let prior = protected_request(hbs_root, &"a".repeat(64));
        let prior_records = prior.validate().expect("prior protected records");

        let parsed = protected_runner_contract_from_records(&current, &prior_records)
            .expect("prior digest contract");
        assert_eq!(
            normalize_plan_path(&parsed.bin_root).expect("parsed bin spelling"),
            normalize_plan_path(&hbs_root.join(PROTECTED_BIN_DIRECTORY_NAME))
                .expect("expected bin spelling")
        );
        assert_eq!(parsed.runner_sha256, "a".repeat(64));
        assert_eq!(
            normalize_plan_path(&parsed.runner_path).expect("parsed runner spelling"),
            normalize_plan_path(
                &hbs_root
                    .join(PROTECTED_BIN_DIRECTORY_NAME)
                    .join("a".repeat(64))
                    .join(RUNNER_FILE_NAME)
            )
            .expect("expected runner spelling")
        );

        let mut foreign_records = prior_records;
        foreign_records
            .iter_mut()
            .find(|record| record.path.ends_with(RUNNER_FILE_NAME))
            .expect("runner record")
            .path = normalize_plan_path(Path::new(
            r"D:\foreign\windows-sandbox-bin\aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\hbs-runtime-command-runner.exe",
        ))
        .expect("foreign runner path");
        assert!(protected_runner_contract_from_records(&current, &foreign_records).is_none());
    }

    #[test]
    fn legacy_acl_migration_rejects_any_marker_path_or_tuple_drift() {
        let request = protected_request(
            Path::new(r"C:\Users\alice\AppData\Local\HongBaoShu"),
            &"a".repeat(64),
        );
        let current_records = request.validate().expect("current protected contract");
        let bundle_root = Path::new(r"D:\HBS files\build\runtime-command-broker\win32-x64");
        let legacy_runner = bundle_root.join(RUNNER_FILE_NAME);
        let mut marker = SetupMarker::new_provisioning(
            "0123456789abcdef0123456789abcdef".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            request.firewall.clone(),
            legacy_base_acl_records(bundle_root, &legacy_runner).expect("legacy records"),
        );
        marker.acl_requirements[0].path =
            normalize_plan_path(Path::new(r"D:\foreign\runtime")).expect("foreign path spelling");

        assert_eq!(
            validate_legacy_marker_acl_records(
                &marker,
                &current_records,
                bundle_root,
                &legacy_runner,
            )
            .expect_err("unknown marker ACL path must fail closed")
            .code,
            SetupErrorCode::OwnershipMarkerInvalid
        );
    }

    #[test]
    fn protected_runner_materialization_binds_path_digest_and_single_link_identity() {
        let root = canonicalize_existing(&std::env::temp_dir())
            .expect("canonical test temp directory")
            .join(format!(
                "hbs-protected-runner-materialization-{}",
                win32::random_hex(8).expect("random test directory")
            ));
        fs::create_dir(&root).expect("create test root");
        let _cleanup = TestDirectory(root.clone());
        let bytes = b"stable protected runner";
        let digest = hex_encode(&Sha256::digest(bytes));
        let request = protected_request(&root, &digest);
        let contract = validate_protected_runner_contract(&request).expect("protected contract");
        fs::create_dir_all(contract.runner_path.parent().expect("digest root"))
            .expect("create protected roots");
        fs::write(&contract.runner_path, bytes).expect("write protected runner");

        verify_protected_runner_materialization(&contract)
            .expect("exact digest-addressed single-link runner");

        let extra_link = contract
            .runner_path
            .parent()
            .expect("digest root")
            .join("unexpected-hard-link.exe");
        fs::hard_link(&contract.runner_path, &extra_link).expect("create competing hard link");
        assert_eq!(
            verify_protected_runner_materialization(&contract)
                .expect_err("multiple links must fail closed")
                .code,
            SetupErrorCode::AclValidationFailed
        );
        fs::remove_file(extra_link).expect("remove competing hard link");
        fs::write(&contract.runner_path, b"corrupted protected runner")
            .expect("corrupt protected runner");
        assert_eq!(
            verify_protected_runner_materialization(&contract)
                .expect_err("digest mismatch must fail closed")
                .code,
            SetupErrorCode::AclValidationFailed
        );

        let one_byte_digest = hex_encode(&Sha256::digest(b"x"));
        let one_byte_request = protected_request(&root, &one_byte_digest);
        let one_byte_contract = validate_protected_runner_contract(&one_byte_request)
            .expect("one-byte lexical contract");
        fs::create_dir_all(
            one_byte_contract
                .runner_path
                .parent()
                .expect("one-byte digest root"),
        )
        .expect("create one-byte digest root");
        fs::write(&one_byte_contract.runner_path, b"x").expect("write one-byte runner");
        assert_eq!(
            verify_protected_runner_materialization(&one_byte_contract)
                .expect_err("one-byte runner must fail the cross-language identity floor")
                .code,
            SetupErrorCode::AclValidationFailed
        );
    }

    #[test]
    fn prior_protected_generation_requires_deep_bytes_identity_and_dacl_readback() {
        let root = canonicalize_existing(&std::env::temp_dir())
            .expect("canonical test temp directory")
            .join(format!(
                "hbs-prior-protected-generation-{}",
                win32::random_hex(8).expect("random test directory")
            ));
        fs::create_dir(&root).expect("create test root");
        let _cleanup = TestDirectory(root.clone());
        let prior_bytes = b"prior protected runner generation";
        let prior_digest = hex_encode(&Sha256::digest(prior_bytes));
        let current_request = protected_request(&root, &"b".repeat(64));
        let prior_request = protected_request(&root, &prior_digest);
        let prior_records = prior_request.validate().expect("prior protected records");
        let prior_contract =
            protected_runner_contract_from_records(&current_request, &prior_records)
                .expect("prior fixed-bin generation contract");
        fs::create_dir_all(
            prior_contract
                .runner_path
                .parent()
                .expect("prior digest root"),
        )
        .expect("create prior protected roots");
        fs::write(&prior_contract.runner_path, prior_bytes).expect("write prior runner");
        let owner_sid =
            super::super::process::current_process_user_sid().expect("current owner SID string");
        let owner_sid = win32::sid_from_string(&owner_sid).expect("current owner SID bytes");
        let sandbox_sid =
            win32::sid_from_string("S-1-5-21-101-202-303-613").expect("sandbox group SID");
        win32::ensure_protected_runner_boundary(
            &prior_contract.bin_root,
            &prior_contract.runner_path,
            &owner_sid,
            &sandbox_sid,
        )
        .expect("protect prior generation");

        verify_previous_protected_runner_generation(&prior_contract, &owner_sid, &sandbox_sid)
            .expect("deeply authenticate prior generation before marker refresh");
        assert!(
            prior_contract.runner_path.exists(),
            "authenticating a prior generation never deletes or rewrites it"
        );

        let extra_link = prior_contract
            .runner_path
            .parent()
            .expect("prior digest root")
            .join("unexpected-hard-link.exe");
        fs::hard_link(&prior_contract.runner_path, &extra_link).expect("add competing hard link");
        assert_eq!(
            verify_previous_protected_runner_generation(&prior_contract, &owner_sid, &sandbox_sid,)
                .expect_err("prior generation with unstable identity must fail closed")
                .code,
            SetupErrorCode::AclValidationFailed
        );
    }

    #[test]
    fn unknown_setup_generation_does_not_invalidate_owned_identity_but_requires_manual_recovery() {
        let request = request();
        let mut marker = SetupMarker::new_provisioning(
            "0123456789abcdef0123456789abcdef".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            request.firewall.clone(),
            request.validate().expect("valid request"),
        );
        marker.setup_generation = SETUP_GENERATION + 1;

        marker
            .validate_ownership("S-1-5-21-1-2-3-1001")
            .expect("stable ownership is independent of setup generation");
        assert_eq!(
            marker
                .validate_supported_generation()
                .expect_err("unknown generation must not auto-migrate")
                .code,
            SetupErrorCode::OwnershipMarkerInvalid
        );
    }

    #[test]
    fn request_contract_accepts_independent_local_binding() {
        let mut request = request();
        request.firewall.proxy_ports = vec![31337];
        request.validate().expect("canonical Host proxy listener");

        request.firewall.proxy_ports.clear();
        request.firewall.allow_local_binding = true;
        request
            .validate()
            .expect("Codex local binding does not require a proxy listener");
    }

    #[test]
    fn request_contract_rejects_conflicting_acl_entries() {
        let mut request = request();
        request.acl_requirements.push(AclRequirement {
            path: PathBuf::from(r"C:\WORKTREE\"),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::DenyWrite,
        });
        assert_eq!(
            request.validate().expect_err("must reject").code,
            SetupErrorCode::InvalidRequest
        );
    }

    #[test]
    fn request_contract_has_no_codex_incompatible_acl_entry_count_rule() {
        let mut request = request();
        request.acl_requirements = (0..513)
            .map(|index| AclRequirement {
                path: PathBuf::from(format!(r"C:\roots\{index}")),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowRead,
            })
            .collect();

        assert_eq!(request.validate().expect("513-entry ACL plan").len(), 513);
    }

    #[test]
    fn readiness_requires_all_independent_evidence() {
        let issues = vec![ReadinessIssue {
            code: "firewall_invalid",
            detail: "rule missing".to_string(),
        }];
        let report = ReadinessReport::from_issues(issues);
        assert!(!report.ready);
        assert_eq!(report.issues[0].code, "firewall_invalid");
    }

    #[test]
    fn marker_request_comparison_is_structural_not_hash_only() {
        let request = request();
        let records = request.validate().expect("valid request");
        let marker = SetupMarker::new_provisioning(
            "0123456789abcdef0123456789abcdef".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            request.firewall.clone(),
            records.clone(),
        );
        assert!(marker.matches_request(&request.firewall, &records));

        let changed = OfflineFirewallConfig {
            proxy_ports: vec![31337],
            allow_local_binding: false,
        };
        assert!(!marker.matches_request(&changed, &records));
    }

    #[test]
    fn runtime_acl_refresh_is_not_part_of_the_marker_tuple() {
        let request = request();
        let base_records = request.validate().expect("valid base request");
        let marker = SetupMarker::new_provisioning(
            "0123456789abcdef0123456789abcdef".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            request.firewall.clone(),
            base_records.clone(),
        );
        let dynamic = vec![AclRequirement {
            path: PathBuf::from(r"C:\another-worktree"),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::AllowWrite,
        }];

        validate_runtime_acl_contract(&request, &dynamic).expect("valid runtime ACL");
        assert!(marker.matches_request(&request.firewall, &base_records));
        assert_eq!(marker.acl_requirements, base_records);
    }

    #[test]
    fn elevated_setup_accepts_initial_dynamic_acl_and_keeps_the_marker_base_only() {
        let mut request = protected_request(Path::new(r"C:\HongBaoShu"), &"a".repeat(64));
        let base_records = request.validate().expect("valid base request");
        let marker = SetupMarker::new_provisioning(
            "0123456789abcdef0123456789abcdef".to_string(),
            "S-1-5-21-1-2-3-1001".to_string(),
            request.firewall.clone(),
            base_records.clone(),
        );
        request.initial_runtime_acl_requirements = vec![AclRequirement {
            path: PathBuf::from(r"C:\worktree\.git"),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::DenyWrite,
        }];

        let validated_records = request
            .validate()
            .expect("elevated setup accepts validated initial runtime ACL input");
        assert_eq!(validated_records, base_records);
        assert!(marker.matches_request(&request.firewall, &base_records));
        assert_eq!(marker.acl_requirements, base_records);
    }

    #[test]
    fn initial_runtime_acl_contract_accepts_valid_dynamic_requirements() {
        for requirement in [
            AclRequirement {
                path: PathBuf::from(r"C:\worktree\.git"),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::DenyWrite,
            },
            AclRequirement {
                path: PathBuf::from(r"C:\worktree\.git"),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowRead,
            },
            AclRequirement {
                path: PathBuf::from(r"C:\worktree\.git"),
                principal: AclPrincipal::Sid("S-1-5-21-1-2-3-4".to_string()),
                access: AclAccess::DenyWrite,
            },
        ] {
            let mut request = protected_request(Path::new(r"C:\HongBaoShu"), &"a".repeat(64));
            request.initial_runtime_acl_requirements = vec![requirement];
            request.validate().expect("valid initial runtime ACL");
        }
    }

    #[test]
    fn initial_runtime_acl_validation_does_not_materialize_a_missing_target() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let missing = std::env::temp_dir().join(format!(
            "hbs-initial-runtime-acl-missing-{}-{unique}",
            std::process::id()
        ));
        assert!(!missing.exists(), "test target must start absent");
        let mut request = request();
        request.initial_runtime_acl_requirements = vec![AclRequirement {
            path: missing.clone(),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::DenyWrite,
        }];
        request
            .validate()
            .expect("missing deny target remains valid setup input");
        assert!(
            !missing.exists(),
            "validation must have no filesystem side effect"
        );
    }

    #[test]
    fn credential_refresh_rejects_initial_runtime_acl_side_effects_before_elevation() {
        let mut request = request();
        request.initial_runtime_acl_requirements = vec![AclRequirement {
            path: PathBuf::from(r"C:\worktree\.git"),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::DenyWrite,
        }];

        let error = run_elevated_credential_refresh(&request, &NoopWfpHardener)
            .expect_err("credential refresh is not an ACL materialization authority");
        assert_eq!(error.code, SetupErrorCode::InvalidRequest);
    }

    #[test]
    fn runtime_acl_refresh_allows_reading_the_secret_state_subtree() {
        let request = request();
        let dynamic = vec![AclRequirement {
            path: request.state_root.join("secrets"),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::AllowRead,
        }];
        validate_runtime_acl_contract(&request, &dynamic)
            .expect("stable does not add a control-root read blocker");
    }

    #[test]
    fn runtime_acl_refresh_only_blocks_write_grants_inside_control_roots() {
        let hbs_root = Path::new(r"C:\Users\alice\AppData\Local\HongBaoShu");
        let request = protected_request(hbs_root, &"a".repeat(64));
        let bin_root = hbs_root.join(PROTECTED_BIN_DIRECTORY_NAME);
        let digest_root = bin_root.join("a".repeat(64));
        let runner = digest_root.join(RUNNER_FILE_NAME);

        let control_roots = runtime_acl_control_roots(&request).expect("control roots");
        for target in [
            request.state_root.clone(),
            bin_root.clone(),
            digest_root,
            runner,
        ] {
            for access in [
                AclAccess::AllowRead,
                AclAccess::DenyRead,
                AclAccess::DenyWrite,
            ] {
                validate_requirements_against_control_roots(
                    &[AclRequirement {
                        path: target.clone(),
                        principal: AclPrincipal::SandboxGroup,
                        access,
                    }],
                    &control_roots,
                )
                .expect("read and deny operations have no HBS-only control-root blocker");
            }
            assert_eq!(
                validate_requirements_against_control_roots(
                    &[AclRequirement {
                        path: target,
                        principal: AclPrincipal::SandboxGroup,
                        access: AclAccess::AllowWrite,
                    }],
                    &control_roots,
                )
                .expect_err("stable filters write grants inside protected state")
                .code,
                SetupErrorCode::InvalidRequest
            );
        }

        let broad_ancestor = PathBuf::from(r"C:\");
        for access in [
            AclAccess::AllowRead,
            AclAccess::AllowWrite,
            AclAccess::DenyRead,
            AclAccess::DenyWrite,
        ] {
            validate_requirements_against_control_roots(
                &[AclRequirement {
                    path: broad_ancestor.clone(),
                    principal: AclPrincipal::SandboxGroup,
                    access,
                }],
                &control_roots,
            )
            .expect("stable permits broader ancestors and protects narrower state separately");
        }
    }

    #[test]
    fn runtime_acl_normalization_keeps_distinct_access_requirements() {
        let target = PathBuf::from(r"D:\workspace");
        let planned = normalize_runtime_acl_requirements(vec![
            AclRequirement {
                path: target.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowWrite,
            },
            AclRequirement {
                path: target.clone(),
                principal: AclPrincipal::SandboxGroup,
                access: AclAccess::AllowRead,
            },
        ])
        .expect("normalize runtime ACL plan");

        assert!(planned.iter().any(|entry| {
            entry.path == target
                && entry.principal == AclPrincipal::SandboxGroup
                && entry.access == AclAccess::AllowWrite
        }));
        assert!(planned.iter().all(|entry| entry.path == target));
    }

    #[test]
    fn stale_deny_read_reconciliation_is_scoped_by_sid_and_path() {
        let sid_a = "S-1-5-21-1-2-3-4".to_string();
        let sid_b = "S-1-5-21-5-6-7-8".to_string();
        let previous = BTreeMap::from([
            (
                sid_a.clone(),
                vec![PathBuf::from(r"C:\old"), PathBuf::from(r"C:\keep")],
            ),
            (sid_b.clone(), vec![PathBuf::from(r"D:\old")]),
        ]);
        let desired = BTreeMap::from([(sid_a.clone(), vec![PathBuf::from(r"c:\KEEP\")])]);

        assert_eq!(
            stale_runtime_deny_read_entries(&previous, &desired),
            vec![
                (sid_a, PathBuf::from(r"C:\old")),
                (sid_b, PathBuf::from(r"D:\old")),
            ]
        );
    }

    #[test]
    fn runtime_group_deny_read_uses_the_durable_reconciliation_state() {
        let sid = "S-1-5-21-1-2-3-4".to_string();
        let requirements = vec![
            ResolvedRuntimeAclRequirement {
                requirement: AclRequirement {
                    path: PathBuf::from(r"C:\workspace\secret"),
                    principal: AclPrincipal::SandboxGroup,
                    access: AclAccess::DenyRead,
                },
                sid: vec![1],
                sid_string: sid.clone(),
            },
            ResolvedRuntimeAclRequirement {
                requirement: AclRequirement {
                    path: PathBuf::from(r"C:\workspace\.git"),
                    principal: AclPrincipal::SandboxGroup,
                    access: AclAccess::DenyWrite,
                },
                sid: vec![1],
                sid_string: sid.clone(),
            },
        ];
        let events = RefCell::new(Vec::new());
        let persisted = RefCell::new(None);

        reconcile_runtime_acl_requirements_with(
            &BTreeMap::new(),
            &requirements,
            |_| {
                events.borrow_mut().push("apply");
                Ok(())
            },
            |_, _| panic!("there is no stale deny-read entry on first apply"),
            |desired| {
                events.borrow_mut().push("persist");
                *persisted.borrow_mut() = Some(desired.clone());
                Ok(())
            },
        )
        .expect("initial deny-read reconciliation");

        assert_eq!(*events.borrow(), vec!["apply", "persist"]);
        assert_eq!(
            persisted.borrow().as_ref(),
            Some(&BTreeMap::from([(
                sid,
                vec![PathBuf::from(r"C:\workspace\secret")],
            )])),
        );
    }

    #[test]
    fn stale_control_root_deny_read_state_is_physically_revoked() {
        let hbs_root = Path::new(r"C:\Users\alice\AppData\Local\HongBaoShu");
        let request = protected_request(hbs_root, &"a".repeat(64));
        let bin_root = hbs_root.join(PROTECTED_BIN_DIRECTORY_NAME);
        let digest_root = bin_root.join("a".repeat(64));
        let protected_alias = PathBuf::from(r"C:\junction-to-protected-bin");
        let ancestor_alias = PathBuf::from(r"D:\junction-to-volume-root");
        let setup_bundle = std::env::current_exe()
            .expect("current test executable")
            .parent()
            .expect("current native bundle")
            .to_path_buf();
        let previous = BTreeMap::from([(
            "S-1-5-21-1-2-3-4".to_string(),
            vec![
                ancestor_alias.clone(),
                protected_alias.clone(),
                request.state_root.clone(),
                bin_root.clone(),
                digest_root.clone(),
                request
                    .acl_requirements
                    .iter()
                    .find(|requirement| requirement.path.ends_with(RUNNER_FILE_NAME))
                    .expect("runner requirement")
                    .path
                    .clone(),
                setup_bundle.clone(),
            ],
        )]);
        let events = RefCell::new(Vec::new());
        let revoked = RefCell::new(Vec::new());
        let persisted = RefCell::new(None);

        reconcile_runtime_acl_requirements_with_protection_and_canonicalizer(
            &request,
            &previous,
            &[],
            |_| {
                events.borrow_mut().push("apply");
                Ok(())
            },
            |_, path| {
                events.borrow_mut().push("revoke");
                revoked.borrow_mut().push(path.to_path_buf());
                Ok(())
            },
            |desired| {
                events.borrow_mut().push("persist");
                *persisted.borrow_mut() = Some(desired.clone());
                Ok(())
            },
            |path| {
                Ok(Some(if path == protected_alias {
                    bin_root.clone()
                } else if path == ancestor_alias {
                    PathBuf::from(r"C:\")
                } else {
                    path.to_path_buf()
                }))
            },
        )
        .expect("revoke every stale concrete ACL target");

        let mut expected_revoked = vec![
            PathBuf::from(r"C:\"),
            request.state_root.clone(),
            bin_root,
            digest_root,
            request
                .acl_requirements
                .iter()
                .find(|requirement| requirement.path.ends_with(RUNNER_FILE_NAME))
                .expect("runner requirement")
                .path
                .clone(),
            setup_bundle,
        ];
        expected_revoked.sort_by_key(|path| runtime_path_key(path));
        assert_eq!(*revoked.borrow(), expected_revoked);
        let mut expected_events = vec!["apply"];
        expected_events.extend(std::iter::repeat("revoke").take(revoked.borrow().len()));
        expected_events.extend(["apply", "persist"]);
        assert_eq!(*events.borrow(), expected_events);
        assert_eq!(persisted.borrow().as_ref(), Some(&BTreeMap::new()));
    }

    #[test]
    fn stale_deny_read_alias_resolution_failure_precedes_every_mutation() {
        let hbs_root = Path::new(r"C:\Users\alice\AppData\Local\HongBaoShu");
        let request = protected_request(hbs_root, &"a".repeat(64));
        let stale = PathBuf::from(r"C:\unreadable-stale-alias");
        let previous = BTreeMap::from([("S-1-5-21-1-2-3-4".to_string(), vec![stale.clone()])]);
        let mutated = RefCell::new(false);

        let error = reconcile_runtime_acl_requirements_with_protection_and_canonicalizer(
            &request,
            &previous,
            &[],
            |_| {
                *mutated.borrow_mut() = true;
                Ok(())
            },
            |_, _| {
                *mutated.borrow_mut() = true;
                Ok(())
            },
            |_| {
                *mutated.borrow_mut() = true;
                Ok(())
            },
            |path| {
                if path == stale {
                    Err(SetupError::new(
                        SetupErrorCode::AclValidationFailed,
                        "synthetic alias readback failure",
                    ))
                } else {
                    Ok(Some(path.to_path_buf()))
                }
            },
        )
        .expect_err("unresolved stale alias must fail closed");

        assert_eq!(error.code, SetupErrorCode::AclValidationFailed);
        assert!(
            !*mutated.borrow(),
            "validation must precede every ACL write"
        );
    }

    #[test]
    fn runtime_well_known_read_reuse_never_applies_to_write_deny_or_capability_sid() {
        let mut requirement = AclRequirement {
            path: PathBuf::from(r"C:\Windows"),
            principal: AclPrincipal::SandboxGroup,
            access: AclAccess::AllowRead,
        };
        assert!(runtime_allow_read_accepts_well_known_acl(&requirement));

        for access in [
            AclAccess::AllowWrite,
            AclAccess::DenyRead,
            AclAccess::DenyWrite,
        ] {
            requirement.access = access;
            assert!(!runtime_allow_read_accepts_well_known_acl(&requirement));
        }

        requirement.access = AclAccess::AllowRead;
        requirement.principal = AclPrincipal::Sid("S-1-5-21-1-2-3-4".to_string());
        assert!(!runtime_allow_read_accepts_well_known_acl(&requirement));
    }

    #[test]
    fn setup_helper_dto_is_camel_case_and_rejects_unknown_fields() {
        let json = serde_json::json!({
            "stateRoot": r"C:\Users\alice\AppData\Local\HBS\sandbox",
            "ownerAccount": r"MACHINE\alice",
            "firewall": {
                "proxyPorts": [31337],
                "allowLocalBinding": false
            },
            "aclRequirements": [{
                "path": r"C:\worktree",
                "principal": { "kind": "sandbox_group" },
                "access": "allow_write"
            }]
        });
        let decoded: SetupRequest = serde_json::from_value(json.clone()).expect("decode");
        assert_eq!(decoded.firewall.proxy_ports, vec![31337]);
        assert!(decoded.initial_runtime_acl_requirements.is_empty());
        decoded.validate().expect("canonical managed proxy DTO");

        let mut invalid = json;
        invalid.as_object_mut().expect("object").insert(
            "legacyHash".to_string(),
            serde_json::json!("ignored-before"),
        );
        assert!(serde_json::from_value::<SetupRequest>(invalid).is_err());
    }
}
