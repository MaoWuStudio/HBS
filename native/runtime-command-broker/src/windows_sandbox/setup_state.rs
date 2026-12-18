// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::super::hex_encode;

use super::{
    win32, AclPrincipal, AclRequirement, AclRequirementRecord, OfflineFirewallConfig, SetupError,
    SetupErrorCode, SetupRequest, SetupResult, WfpEvidence, MARKER_FILE_NAME, OFFLINE_ACCOUNT_NAME,
    ONLINE_ACCOUNT_NAME, OWNERSHIP_NAMESPACE, RUNTIME_DENY_READ_STATE_FILE_NAME,
    SANDBOX_GROUP_NAME, SECRETS_DIRECTORY_NAME, SECRETS_FILE_NAME, SETUP_GENERATION,
    SETUP_SCHEMA_VERSION,
};

const RUNTIME_DENY_READ_STATE_SCHEMA_VERSION: u32 = 1;
const LEGACY_SETUP_GENERATION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupPaths {
    pub state_root: PathBuf,
    pub marker_path: PathBuf,
    pub runtime_deny_read_state_path: PathBuf,
    pub secrets_root: PathBuf,
    pub secrets_path: PathBuf,
}

impl SetupPaths {
    pub fn new(state_root: impl Into<PathBuf>) -> Self {
        let state_root = state_root.into();
        let secrets_root = state_root.join(SECRETS_DIRECTORY_NAME);
        Self {
            marker_path: state_root.join(MARKER_FILE_NAME),
            runtime_deny_read_state_path: state_root.join(RUNTIME_DENY_READ_STATE_FILE_NAME),
            secrets_path: secrets_root.join(SECRETS_FILE_NAME),
            state_root,
            secrets_root,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum MarkerPhase {
    Provisioning,
    Ready,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrincipalMarker {
    pub(super) name: String,
    pub(super) sid: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SetupMarker {
    pub(super) schema_version: u32,
    #[serde(default = "legacy_setup_generation")]
    pub(super) setup_generation: u32,
    pub(super) ownership_namespace: String,
    pub(super) installation_id: String,
    pub(super) owner_sid: String,
    pub(super) phase: MarkerPhase,
    pub(super) generation: u64,
    pub(super) updated_at_unix_ms: u64,
    pub(super) group: PrincipalMarker,
    pub(super) offline: PrincipalMarker,
    pub(super) online: PrincipalMarker,
    pub(super) firewall: OfflineFirewallConfig,
    pub(super) acl_requirements: Vec<AclRequirementRecord>,
    pub(super) wfp: WfpEvidence,
}

impl SetupMarker {
    pub(super) fn new_provisioning(
        installation_id: String,
        owner_sid: String,
        firewall: OfflineFirewallConfig,
        acl_requirements: Vec<AclRequirementRecord>,
    ) -> Self {
        Self {
            schema_version: SETUP_SCHEMA_VERSION,
            setup_generation: SETUP_GENERATION,
            ownership_namespace: OWNERSHIP_NAMESPACE.to_string(),
            installation_id,
            owner_sid,
            phase: MarkerPhase::Provisioning,
            generation: 1,
            updated_at_unix_ms: now_unix_ms(),
            group: PrincipalMarker {
                name: SANDBOX_GROUP_NAME.to_string(),
                sid: None,
            },
            offline: PrincipalMarker {
                name: OFFLINE_ACCOUNT_NAME.to_string(),
                sid: None,
            },
            online: PrincipalMarker {
                name: ONLINE_ACCOUNT_NAME.to_string(),
                sid: None,
            },
            firewall,
            acl_requirements,
            wfp: WfpEvidence::not_attempted(),
        }
    }

    pub(super) fn validate_ownership(&self, owner_sid: &str) -> SetupResult<()> {
        if self.schema_version != SETUP_SCHEMA_VERSION
            || self.ownership_namespace != OWNERSHIP_NAMESPACE
            || self.owner_sid != owner_sid
            || self.installation_id.len() != 32
            || !self
                .installation_id
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
            || self.group.name != SANDBOX_GROUP_NAME
            || self.offline.name != OFFLINE_ACCOUNT_NAME
            || self.online.name != ONLINE_ACCOUNT_NAME
        {
            return Err(SetupError::new(
                SetupErrorCode::OwnershipMarkerInvalid,
                "sandbox setup marker does not prove ownership of the reserved HBS objects",
            ));
        }
        Ok(())
    }

    pub(super) fn validate_supported_generation(&self) -> SetupResult<()> {
        match self.setup_generation {
            SETUP_GENERATION | LEGACY_SETUP_GENERATION => Ok(()),
            generation => Err(SetupError::new(
                SetupErrorCode::OwnershipMarkerInvalid,
                format!(
                    "sandbox setup generation {generation} is not a supported automatic upgrade source"
                ),
            )),
        }
    }

    pub(super) fn is_current_generation(&self) -> bool {
        self.setup_generation == SETUP_GENERATION
    }

    pub(super) fn matches_request(
        &self,
        firewall: &OfflineFirewallConfig,
        acl_requirements: &[AclRequirementRecord],
    ) -> bool {
        &self.firewall == firewall && self.acl_requirements == acl_requirements
    }

    pub(super) fn begin_refresh(
        &mut self,
        firewall: OfflineFirewallConfig,
        acl_requirements: Vec<AclRequirementRecord>,
    ) {
        self.setup_generation = SETUP_GENERATION;
        self.phase = MarkerPhase::Provisioning;
        self.generation = self.generation.saturating_add(1);
        self.updated_at_unix_ms = now_unix_ms();
        self.firewall = firewall;
        self.acl_requirements = acl_requirements;
        self.wfp = WfpEvidence::not_attempted();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxCredential {
    pub username: String,
    pub sid: String,
    pub password: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxCredentials {
    pub offline: SandboxCredential,
    pub online: SandboxCredential,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProtectedCredential {
    username: String,
    sid: String,
    password_dpapi_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SecretsFile {
    schema_version: u32,
    #[serde(default = "legacy_setup_generation")]
    setup_generation: u32,
    ownership_namespace: String,
    installation_id: String,
    offline: ProtectedCredential,
    online: ProtectedCredential,
}

const fn legacy_setup_generation() -> u32 {
    LEGACY_SETUP_GENERATION
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeDenyReadAclState {
    schema_version: u32,
    ownership_namespace: String,
    principals: BTreeMap<String, Vec<PathBuf>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessIssue {
    pub code: &'static str,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessReport {
    pub ready: bool,
    pub issues: Vec<ReadinessIssue>,
}

impl ReadinessReport {
    pub(super) fn from_issues(issues: Vec<ReadinessIssue>) -> Self {
        Self {
            ready: issues.is_empty(),
            issues,
        }
    }
}

/// Performs the runtime readiness check. It never upgrades, repairs or replays setup.
pub fn inspect_readiness(request: &SetupRequest) -> SetupResult<ReadinessReport> {
    let acl_records = request.validate()?;
    let paths = request.paths();
    let mut issues = Vec::new();
    let owner_sid_bytes = match win32::resolve_account_sid(&request.owner_account) {
        Ok(value) => value,
        Err(error) => {
            issues.push(issue("owner_sid_unavailable", error));
            return Ok(ReadinessReport::from_issues(issues));
        }
    };
    let owner_sid = win32::sid_to_string(&owner_sid_bytes)?;

    let marker = match read_marker(&paths) {
        Ok(Some(marker)) => marker,
        Ok(None) => {
            issues.extend(inspect_markerless_owned_objects_with(
                win32::inspect_adoptable_installation_id,
                win32::verify_owned_firewall_rules_or_absent,
            )?);
            match paths.state_root.try_exists() {
                Ok(false) => {}
                Ok(true) => {
                    if let Err(error) = win32::verify_safe_directory_shape(&paths.state_root) {
                        issues.push(ReadinessIssue {
                            code: "control_directory_unsafe",
                            detail: error.message,
                        });
                    } else {
                        match win32::directory_is_empty(&paths.state_root) {
                            Ok(true) => {}
                            Ok(false) if issues.is_empty() => {
                                match win32::private_directory_contains_only_atomic_write_temps(
                                    &paths.state_root,
                                    &owner_sid_bytes,
                                ) {
                                    Ok(true) => {}
                                    Ok(false) => issues.push(ReadinessIssue {
                                        code: "control_directory_unsafe",
                                        detail: "unowned Windows sandbox state directory contains an unexpected entry"
                                            .to_string(),
                                    }),
                                    Err(error) => issues.push(ReadinessIssue {
                                        code: "control_directory_unsafe",
                                        detail: error.message,
                                    }),
                                }
                            }
                            Ok(false) => {}
                            Err(error) => return Err(error),
                        }
                    }
                }
                Err(error) => {
                    return Err(SetupError::new(
                        SetupErrorCode::IoFailed,
                        format!("inspect Windows sandbox state root failed: {error}"),
                    ));
                }
            }
            if issues.is_empty() {
                issues.push(ReadinessIssue {
                    code: "marker_missing",
                    detail: "Windows sandbox ownership marker is missing".to_string(),
                });
            }
            return Ok(ReadinessReport::from_issues(issues));
        }
        Err(error) => {
            issues.push(issue("marker_invalid", error));
            return Ok(ReadinessReport::from_issues(issues));
        }
    };
    if let Err(error) = marker.validate_ownership(&owner_sid) {
        issues.push(issue("marker_ownership_mismatch", error));
        return Ok(ReadinessReport::from_issues(issues));
    }
    if let Err(error) = marker.validate_supported_generation() {
        issues.push(issue("marker_invalid", error));
        return Ok(ReadinessReport::from_issues(issues));
    }
    if !matches!(marker.phase, MarkerPhase::Ready) {
        issues.push(ReadinessIssue {
            code: "setup_incomplete",
            detail: "Windows sandbox setup is provisioning or was interrupted".to_string(),
        });
    }
    if !marker.is_current_generation() || !marker.matches_request(&request.firewall, &acl_records) {
        issues.push(ReadinessIssue {
            code: "setup_request_changed",
            detail: if marker.is_current_generation() {
                "stored sandbox controls do not match the requested controls".to_string()
            } else {
                format!(
                    "stored sandbox setup generation {} requires reconciliation to generation {SETUP_GENERATION}",
                    marker.setup_generation
                )
            },
        });
    }
    if let Err(error) = win32::verify_private_directory(&paths.state_root, &owner_sid_bytes) {
        issues.push(issue("control_acl_invalid", error));
    }
    if let Err(error) = win32::verify_private_directory(&paths.secrets_root, &owner_sid_bytes) {
        issues.push(issue("secrets_acl_invalid", error));
    }

    let accounts = match win32::inspect_owned_accounts(&marker.installation_id) {
        Ok(value) => Some(value),
        Err(error) => {
            issues.push(issue("accounts_invalid", error));
            None
        }
    };
    if let Some(accounts) = &accounts {
        if marker.group.sid.as_deref() != Some(accounts.group_sid.as_str())
            || marker.offline.sid.as_deref() != Some(accounts.offline_sid.as_str())
            || marker.online.sid.as_deref() != Some(accounts.online_sid.as_str())
        {
            issues.push(ReadinessIssue {
                code: "account_sid_changed",
                detail: "sandbox account or group SID differs from the committed marker"
                    .to_string(),
            });
        }
        if let Err(error) = verify_secrets(&paths, &marker, accounts) {
            issues.push(issue("secrets_invalid", error));
        }
        if let Err(error) = win32::verify_offline_firewall(
            &request.firewall,
            &accounts.offline_sid,
            &marker.installation_id,
        ) {
            issues.push(issue("firewall_invalid", error));
        }
        for requirement in &request.acl_requirements {
            match resolve_acl_principal(requirement, accounts) {
                Ok(sid) => {
                    if let Err(error) = win32::verify_acl_requirement(requirement, &sid) {
                        issues.push(issue("root_acl_invalid", error));
                    }
                }
                Err(error) => issues.push(issue("root_acl_principal_invalid", error)),
            }
        }
    }
    Ok(ReadinessReport::from_issues(issues))
}

fn inspect_markerless_owned_objects_with(
    inspect_adoptable_installation_id: impl FnOnce() -> SetupResult<Option<String>>,
    verify_owned_firewall_rules_or_absent: impl FnOnce(&str) -> SetupResult<()>,
) -> SetupResult<Vec<ReadinessIssue>> {
    let mut issues = Vec::new();
    let installation_id = match inspect_adoptable_installation_id() {
        Ok(value) => value,
        Err(error) if error.code == SetupErrorCode::UnownedObjectCollision => {
            issues.push(issue("unowned_object_collision", error));
            None
        }
        Err(error) => return Err(error),
    };
    if let Some(installation_id) = installation_id {
        match verify_owned_firewall_rules_or_absent(&installation_id) {
            Ok(()) => {}
            Err(error) if error.code == SetupErrorCode::UnownedObjectCollision => {
                issues.push(issue("unowned_object_collision", error));
            }
            Err(error) => return Err(error),
        }
    }
    Ok(issues)
}

/// Loads credentials only after the complete runtime readiness check succeeds.
pub fn load_ready_credentials(request: &SetupRequest) -> SetupResult<SandboxCredentials> {
    request.validate()?;
    let owner_sid = win32::resolve_account_sid(&request.owner_account)
        .and_then(|sid| win32::sid_to_string(&sid))?;
    let _setup_lock = win32::SetupMutex::acquire(&owner_sid)?;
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
    let paths = request.paths();
    let marker = read_marker(&paths)?.ok_or_else(|| {
        SetupError::new(
            SetupErrorCode::OwnershipMarkerInvalid,
            "Windows sandbox marker disappeared after readiness",
        )
    })?;
    let accounts = win32::inspect_owned_accounts(&marker.installation_id)?;
    decrypt_credentials(&paths, &marker, &accounts)
}

pub(super) fn protect_credentials(
    marker: &SetupMarker,
    accounts: &win32::AccountEvidence,
    offline_password: &str,
    online_password: &str,
) -> SetupResult<SecretsFile> {
    let entropy = marker_entropy(marker);
    Ok(SecretsFile {
        schema_version: SETUP_SCHEMA_VERSION,
        setup_generation: marker.setup_generation,
        ownership_namespace: OWNERSHIP_NAMESPACE.to_string(),
        installation_id: marker.installation_id.clone(),
        offline: ProtectedCredential {
            username: OFFLINE_ACCOUNT_NAME.to_string(),
            sid: accounts.offline_sid.clone(),
            password_dpapi_hex: hex_encode(&win32::protect_machine(
                offline_password.as_bytes(),
                &entropy,
            )?),
        },
        online: ProtectedCredential {
            username: ONLINE_ACCOUNT_NAME.to_string(),
            sid: accounts.online_sid.clone(),
            password_dpapi_hex: hex_encode(&win32::protect_machine(
                online_password.as_bytes(),
                &entropy,
            )?),
        },
    })
}

fn decrypt_credentials(
    paths: &SetupPaths,
    marker: &SetupMarker,
    accounts: &win32::AccountEvidence,
) -> SetupResult<SandboxCredentials> {
    let bytes = win32::read_private_file(&paths.secrets_path, 128 * 1024)?;
    let secrets: SecretsFile = serde_json::from_slice(&bytes).map_err(|error| {
        SetupError::new(
            SetupErrorCode::SecretStateInvalid,
            format!("parse Windows sandbox secrets failed: {error}"),
        )
    })?;
    if secrets.schema_version != SETUP_SCHEMA_VERSION
        || secrets.setup_generation != marker.setup_generation
        || secrets.ownership_namespace != OWNERSHIP_NAMESPACE
        || secrets.installation_id != marker.installation_id
        || secrets.offline.username != OFFLINE_ACCOUNT_NAME
        || secrets.online.username != ONLINE_ACCOUNT_NAME
        || secrets.offline.sid != accounts.offline_sid
        || secrets.online.sid != accounts.online_sid
    {
        return Err(SetupError::new(
            SetupErrorCode::SecretStateInvalid,
            "Windows sandbox secret ownership or account identity mismatch",
        ));
    }
    let entropy = marker_entropy(marker);
    let offline = decrypt_password(&secrets.offline, &entropy)?;
    let online = decrypt_password(&secrets.online, &entropy)?;
    Ok(SandboxCredentials { offline, online })
}

fn decrypt_password(
    protected: &ProtectedCredential,
    entropy: &[u8],
) -> SetupResult<SandboxCredential> {
    let encrypted = win32::hex_decode(&protected.password_dpapi_hex)?;
    let plaintext = win32::unprotect_machine(&encrypted, entropy)?;
    let password = String::from_utf8(plaintext).map_err(|_| {
        SetupError::new(
            SetupErrorCode::SecretStateInvalid,
            "DPAPI sandbox password is not UTF-8",
        )
    })?;
    if password.len() < 24 || password.len() > 128 || password.contains('\0') {
        return Err(SetupError::new(
            SetupErrorCode::SecretStateInvalid,
            "DPAPI sandbox password failed structural validation",
        ));
    }
    Ok(SandboxCredential {
        username: protected.username.clone(),
        sid: protected.sid.clone(),
        password,
    })
}

pub(super) fn verify_secrets(
    paths: &SetupPaths,
    marker: &SetupMarker,
    accounts: &win32::AccountEvidence,
) -> SetupResult<()> {
    decrypt_credentials(paths, marker, accounts).map(|_| ())
}

pub(super) fn write_secrets(paths: &SetupPaths, secrets: &SecretsFile) -> SetupResult<()> {
    let bytes = serde_json::to_vec_pretty(secrets).map_err(|error| {
        SetupError::new(
            SetupErrorCode::SecretProtectionFailed,
            format!("serialize Windows sandbox secrets failed: {error}"),
        )
    })?;
    win32::atomic_write_private_file(&paths.secrets_path, &bytes)
}

pub(super) fn read_marker(paths: &SetupPaths) -> SetupResult<Option<SetupMarker>> {
    if !paths.marker_path.exists() {
        return Ok(None);
    }
    let bytes = win32::read_private_file(&paths.marker_path, 256 * 1024)?;
    serde_json::from_slice(&bytes).map(Some).map_err(|error| {
        SetupError::new(
            SetupErrorCode::OwnershipMarkerInvalid,
            format!("parse Windows sandbox ownership marker failed: {error}"),
        )
    })
}

pub(super) fn write_marker(paths: &SetupPaths, marker: &SetupMarker) -> SetupResult<()> {
    let bytes = serde_json::to_vec_pretty(marker).map_err(|error| {
        SetupError::new(
            SetupErrorCode::OwnershipMarkerInvalid,
            format!("serialize Windows sandbox ownership marker failed: {error}"),
        )
    })?;
    win32::atomic_write_private_file(&paths.marker_path, &bytes)
}

pub(super) fn load_runtime_deny_read_acl_state(
    paths: &SetupPaths,
) -> SetupResult<BTreeMap<String, Vec<PathBuf>>> {
    if !paths
        .runtime_deny_read_state_path
        .try_exists()
        .map_err(|error| {
            SetupError::new(
                SetupErrorCode::IoFailed,
                format!("inspect runtime deny-read ACL state failed: {error}"),
            )
        })?
    {
        return Ok(BTreeMap::new());
    }
    let bytes = win32::read_private_file(&paths.runtime_deny_read_state_path, u64::MAX)?;
    let state: RuntimeDenyReadAclState = serde_json::from_slice(&bytes).map_err(|error| {
        SetupError::new(
            SetupErrorCode::AclValidationFailed,
            format!("parse runtime deny-read ACL state failed: {error}"),
        )
    })?;
    validate_runtime_deny_read_acl_state(&state)?;
    Ok(state.principals)
}

pub(super) fn write_runtime_deny_read_acl_state(
    paths: &SetupPaths,
    principals: &BTreeMap<String, Vec<PathBuf>>,
) -> SetupResult<()> {
    let state = RuntimeDenyReadAclState {
        schema_version: RUNTIME_DENY_READ_STATE_SCHEMA_VERSION,
        ownership_namespace: OWNERSHIP_NAMESPACE.to_string(),
        principals: principals.clone(),
    };
    validate_runtime_deny_read_acl_state(&state)?;
    let bytes = serde_json::to_vec_pretty(&state).map_err(|error| {
        SetupError::new(
            SetupErrorCode::AclProvisionFailed,
            format!("serialize runtime deny-read ACL state failed: {error}"),
        )
    })?;
    win32::atomic_write_private_file(&paths.runtime_deny_read_state_path, &bytes)
}

fn validate_runtime_deny_read_acl_state(state: &RuntimeDenyReadAclState) -> SetupResult<()> {
    if state.schema_version != RUNTIME_DENY_READ_STATE_SCHEMA_VERSION
        || state.ownership_namespace != OWNERSHIP_NAMESPACE
    {
        return Err(SetupError::new(
            SetupErrorCode::AclValidationFailed,
            "runtime deny-read ACL state header is invalid",
        ));
    }
    for (principal, paths) in &state.principals {
        win32::sid_from_string(principal).map_err(|_| {
            SetupError::new(
                SetupErrorCode::AclValidationFailed,
                format!("runtime deny-read ACL state contains an invalid SID: {principal}"),
            )
        })?;
        if paths.iter().any(|path| {
            !path.is_absolute()
                || path.as_os_str().is_empty()
                || path.to_string_lossy().contains('\0')
        }) {
            return Err(SetupError::new(
                SetupErrorCode::AclValidationFailed,
                "runtime deny-read ACL state contains an invalid path",
            ));
        }
    }
    Ok(())
}

pub(super) fn resolve_acl_principal(
    requirement: &AclRequirement,
    accounts: &win32::AccountEvidence,
) -> SetupResult<Vec<u8>> {
    match &requirement.principal {
        AclPrincipal::SandboxGroup => win32::sid_from_string(&accounts.group_sid),
        AclPrincipal::OfflineAccount => win32::sid_from_string(&accounts.offline_sid),
        AclPrincipal::OnlineAccount => win32::sid_from_string(&accounts.online_sid),
        AclPrincipal::Sid(value) => win32::sid_from_string(value),
    }
}

fn marker_entropy(marker: &SetupMarker) -> Vec<u8> {
    format!(
        "{}:{}:{}",
        marker.ownership_namespace, marker.schema_version, marker.installation_id
    )
    .into_bytes()
}

pub(super) fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

fn issue(code: &'static str, error: SetupError) -> ReadinessIssue {
    ReadinessIssue {
        code,
        detail: error.message,
    }
}

pub(super) fn format_issues(issues: &[ReadinessIssue]) -> String {
    issues
        .iter()
        .map(|issue| format!("{}={}", issue.code, issue.detail))
        .collect::<Vec<_>>()
        .join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_deny_read_state_has_no_semantic_count_or_byte_limit() {
        let principals = (0..4_097)
            .map(|index| {
                (
                    format!("S-1-5-21-1-2-3-{}", index + 10),
                    (0..12)
                        .map(|path_index| {
                            PathBuf::from(format!(r"C:\workspace\{index}\{path_index}"))
                        })
                        .collect(),
                )
            })
            .collect();
        let state = RuntimeDenyReadAclState {
            schema_version: RUNTIME_DENY_READ_STATE_SCHEMA_VERSION,
            ownership_namespace: OWNERSHIP_NAMESPACE.to_string(),
            principals,
        };

        assert!(
            serde_json::to_vec(&state).expect("serialize state").len() > 1024 * 1024,
            "fixture must exceed the removed byte cap"
        );
        validate_runtime_deny_read_acl_state(&state)
            .expect("state is bounded by validity, not historical size/count caps");
    }

    #[test]
    fn markerless_readiness_checks_dynamic_firewall_ownership_for_adoptable_accounts() {
        let installation_id = "00112233445566778899aabbccddeeff";
        let issues = inspect_markerless_owned_objects_with(
            || Ok(Some(installation_id.to_string())),
            |observed| {
                assert_eq!(observed, installation_id);
                Err(SetupError::new(
                    SetupErrorCode::UnownedObjectCollision,
                    "foreign dynamic firewall rule",
                ))
            },
        )
        .expect("ownership collisions are readiness issues");

        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].code, "unowned_object_collision");
        assert_eq!(issues[0].detail, "foreign dynamic firewall rule");
    }

    #[test]
    fn markerless_readiness_propagates_non_collision_firewall_query_failures() {
        let error = inspect_markerless_owned_objects_with(
            || Ok(Some("00112233445566778899aabbccddeeff".to_string())),
            |_| {
                Err(SetupError::new(
                    SetupErrorCode::FirewallValidationFailed,
                    "synthetic firewall query failure",
                ))
            },
        )
        .expect_err("query failures are not absence evidence");

        assert_eq!(error.code, SetupErrorCode::FirewallValidationFailed);
        assert_eq!(error.message, "synthetic firewall query failure");
    }
}
