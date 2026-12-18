// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! Runtime preparation for the HBS-owned elevated Windows sandbox.
//!
//! Provisioning is the only elevated step. Every command still runs through
//! the dedicated standard-user runner and a further restricted primary token.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Security::TOKEN_QUERY;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use super::acl_root_protection::{
    filter_effective_policy_grants, read_acl_roots, runtime_root_protection,
    validate_dynamic_deny_root, validate_dynamic_write_root, validate_write_roots,
    RuntimeRootProtection,
};
use super::authorization::LaunchAuthorizationDeadline;
use super::broker_contract::{validate_offline_proxy_settings, OfflineProxySettings};
use super::capabilities::{
    deny_root_capabilities_for_path, load_or_create_readonly_capability,
    load_or_create_write_capabilities, CapabilityPlan,
};
use super::null_device::allow_null_device_for_sid;
use super::policy::{NativeSandboxPlan, NetworkPolicy, ResolvedSandboxPolicy, SandboxMode};
use super::policy_enforcement::{expand_deny_globs, path_is_same_or_inside};
use super::process::{
    current_process_user_sid, token_user_sid_string, FailedTargetSpawnState, NativeSandboxError,
    OwnedHandle,
};
use super::setup::{
    inspect_readiness, load_ready_credentials, normalize_runtime_acl_requirements,
    refresh_runtime_acl_requirements, validate_protected_runner_contract,
    with_shared_acl_mutation_lock, AclAccess, AclPrincipal, AclRequirement, OfflineFirewallConfig,
    RuntimeAclFailurePhase, SandboxCredential, SetupError, SetupRequest,
};
use super::setup_helper::{run_elevated_setup_helper, SetupHelperOperation};
use super::world_writable_audit::apply_world_writable_scan_and_denies_under_shared_acl_lock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxRuntimePreparationRequest {
    pub state_root: PathBuf,
    pub owner_account: String,
    pub setup_executable: PathBuf,
    pub runner_executable: PathBuf,
    pub command_cwd: PathBuf,
    pub command_executables: Vec<PathBuf>,
    pub command_environment: BTreeMap<String, String>,
    pub policy: NativeSandboxPlan,
    pub offline_proxy_settings: OfflineProxySettings,
    pub authorization_deadline: Option<LaunchAuthorizationDeadline>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedSandboxRuntime {
    pub credential: SandboxCredential,
    pub credential_network: NetworkPolicy,
    pub filesystem_capability_sids: Vec<String>,
    pub additional_restricting_sids: Vec<String>,
    pub base_setup_request: SetupRequest,
    pub setup_was_launched: bool,
    pub runtime_acl_policy_applied: bool,
    pub null_device_acl_applied: bool,
    pub resolved_policy: ResolvedSandboxPolicy,
}

pub fn prepare_sandbox_runtime(
    request: &SandboxRuntimePreparationRequest,
) -> Result<PreparedSandboxRuntime, NativeSandboxError> {
    validate_request(request)?;
    verify_owner_is_current_process_user(&request.owner_account)?;
    let owner_sid = current_process_user_sid()?;
    let mut resolved_policy = request
        .policy
        .resolve_for_cwd(&request.command_cwd)
        .map_err(|failure| error(failure.reason_code))?;
    let glob_denies =
        expand_deny_globs(&resolved_policy).map_err(|failure| error(failure.reason_code))?;
    resolved_policy.deny_write_paths.extend(
        glob_denies
            .iter()
            .filter(|path| {
                resolved_policy
                    .writable_roots
                    .iter()
                    .any(|root| path_is_same_or_inside(&root.root, path))
            })
            .cloned(),
    );
    resolved_policy.deny_read_paths.extend(glob_denies);
    normalize_paths(&mut resolved_policy.deny_read_paths);
    normalize_paths(&mut resolved_policy.deny_write_paths);
    let root_protection = runtime_root_protection(request)?;
    validate_deny_acl_roots(&resolved_policy, &root_protection)?;
    filter_effective_policy_grants(&mut resolved_policy, &root_protection)?;
    validate_write_roots(&resolved_policy, &root_protection)?;
    let read_acl_roots = read_acl_roots(request, &resolved_policy, &root_protection)?;
    materialize_deny_acl_targets(request, &resolved_policy, &root_protection)?;
    let base_setup_request = build_base_setup_request(request)?;
    let mut setup_was_launched = false;
    let readiness = inspect_readiness(&base_setup_request)
        .map_err(|_| error("runtime_sandbox_readiness_failed"))?;
    if !readiness.ready {
        run_elevated_setup_helper(
            &request.setup_executable,
            &base_setup_request,
            SetupHelperOperation::EnsureReady,
            request.authorization_deadline,
        )?;
        setup_was_launched = true;
    }
    let credentials = load_ready_credentials(&base_setup_request)
        .map_err(|_| error("runtime_sandbox_readiness_failed"))?;

    let capability_plan = if resolved_policy.writable_roots.is_empty() {
        load_or_create_readonly_capability(&request.state_root)
    } else {
        load_or_create_write_capabilities(&request.state_root, &resolved_policy.all_write_roots())
    }
    .map_err(|_| error("runtime_sandbox_capability_prepare_failed"))?;
    let runtime_acl = runtime_acl_requirements(
        &resolved_policy,
        &capability_plan,
        &read_acl_roots,
        &root_protection,
    )?;
    // Every runtime DACL read-modify-write for this launch shares one cross-process
    // critical section, including the best-effort NUL compatibility grant.
    let acl_preparation = with_shared_acl_mutation_lock(&owner_sid, || {
        if !runtime_acl.is_empty() {
            refresh_runtime_acl_requirements(&base_setup_request, &runtime_acl)
                .map_err(runtime_acl_refresh_error)?;
        }
        let world_writable_audit = apply_world_writable_scan_and_denies_under_shared_acl_lock(
            &request.command_cwd,
            &request.command_environment,
            &capability_plan,
        );
        let null_device_acl_applied =
            allow_null_device_for_sid(capability_plan.null_device_compatibility_sid());
        Ok::<_, NativeSandboxError>((world_writable_audit, null_device_acl_applied))
    })
    .map_err(|error| {
        runtime_acl_setup_error(
            "runtime_sandbox_acl_mutation_lock_failed",
            error.with_runtime_acl_phase(RuntimeAclFailurePhase::Lock),
        )
    })?;
    let (_world_writable_audit, null_device_acl_applied) = acl_preparation?;
    let credential_network = request.policy.network;
    let credential = match credential_network {
        NetworkPolicy::Restricted => credentials.offline,
        NetworkPolicy::Enabled => credentials.online,
    };
    let token_sids = token_sid_sets(&capability_plan)?;
    Ok(PreparedSandboxRuntime {
        credential,
        credential_network,
        filesystem_capability_sids: token_sids.filesystem_capability_sids,
        additional_restricting_sids: token_sids.additional_restricting_sids,
        base_setup_request,
        setup_was_launched,
        runtime_acl_policy_applied: true,
        null_device_acl_applied,
        resolved_policy,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TokenSidSets {
    filesystem_capability_sids: Vec<String>,
    additional_restricting_sids: Vec<String>,
}

fn token_sid_sets(capability_plan: &CapabilityPlan) -> Result<TokenSidSets, NativeSandboxError> {
    let filesystem_capability_sids = capability_plan.token_sids();
    if filesystem_capability_sids.is_empty() {
        return Err(error("runtime_sandbox_capability_sids_invalid"));
    }
    let additional_restricting_sids = Vec::new();
    Ok(TokenSidSets {
        filesystem_capability_sids,
        additional_restricting_sids,
    })
}

fn build_base_setup_request(
    request: &SandboxRuntimePreparationRequest,
) -> Result<SetupRequest, NativeSandboxError> {
    let version_root = request
        .runner_executable
        .parent()
        .ok_or_else(|| error("runtime_sandbox_runner_path_invalid"))?
        .to_path_buf();
    let protected_bin_root = version_root
        .parent()
        .ok_or_else(|| error("runtime_sandbox_runner_path_invalid"))?
        .to_path_buf();
    let mut acl_requirements = vec![
        requirement(
            protected_bin_root,
            AclPrincipal::SandboxGroup,
            AclAccess::AllowRead,
        ),
        requirement(
            request.runner_executable.clone(),
            AclPrincipal::SandboxGroup,
            AclAccess::AllowRead,
        ),
    ];
    sort_requirements(&mut acl_requirements);
    let setup_request = SetupRequest {
        state_root: request.state_root.clone(),
        owner_account: request.owner_account.clone(),
        firewall: OfflineFirewallConfig {
            proxy_ports: request.offline_proxy_settings.proxy_ports.clone(),
            allow_local_binding: request.offline_proxy_settings.allow_local_binding,
        },
        acl_requirements,
        initial_runtime_acl_requirements: Vec::new(),
    };
    validate_protected_runner_contract(&setup_request)
        .map_err(|_| error("runtime_sandbox_runner_path_invalid"))?;
    Ok(setup_request)
}

fn validate_deny_acl_roots(
    policy: &ResolvedSandboxPolicy,
    protection: &RuntimeRootProtection,
) -> Result<(), NativeSandboxError> {
    for denied in policy
        .deny_read_paths
        .iter()
        .chain(policy.deny_write_paths.iter())
    {
        validate_dynamic_deny_root(denied, protection)?;
    }
    Ok(())
}

fn runtime_acl_requirements(
    policy: &ResolvedSandboxPolicy,
    capabilities: &CapabilityPlan,
    read_roots: &[PathBuf],
    protection: &RuntimeRootProtection,
) -> Result<Vec<AclRequirement>, NativeSandboxError> {
    validate_deny_acl_roots(policy, protection)?;
    let mut requirements = read_roots
        .iter()
        .cloned()
        .map(|root| requirement(root, AclPrincipal::SandboxGroup, AclAccess::AllowRead))
        .collect::<Vec<_>>();
    match capabilities {
        CapabilityPlan::ReadOnly { .. } => {
            if !policy.writable_roots.is_empty() {
                return Err(error("runtime_sandbox_capability_plan_invalid"));
            }
        }
        CapabilityPlan::WorkspaceWrite { roots } => {
            if roots.is_empty() || policy.writable_roots.is_empty() {
                return Err(error("runtime_sandbox_capability_plan_invalid"));
            }
            for root in roots {
                validate_dynamic_write_root(&root.root, protection)?;
                requirements.push(requirement(
                    root.root.clone(),
                    AclPrincipal::SandboxGroup,
                    AclAccess::AllowWrite,
                ));
                requirements.push(requirement(
                    root.root.clone(),
                    AclPrincipal::Sid(root.sid.clone()),
                    AclAccess::AllowWrite,
                ));
            }
            for protected in &policy.deny_write_paths {
                validate_dynamic_deny_root(protected, protection)?;
                if !deny_target_is_available_for_acl(policy, protected)? {
                    continue;
                }
                for capability in deny_root_capabilities_for_path(protected, roots) {
                    requirements.push(requirement(
                        protected.clone(),
                        AclPrincipal::Sid(capability.sid.clone()),
                        AclAccess::DenyWrite,
                    ));
                }
            }
        }
    }
    for denied in &policy.deny_read_paths {
        validate_dynamic_deny_root(denied, protection)?;
        if !deny_target_is_available_for_acl(policy, denied)? {
            continue;
        }
        requirements.push(requirement(
            denied.clone(),
            AclPrincipal::SandboxGroup,
            AclAccess::DenyRead,
        ));
    }
    normalize_runtime_acl_requirements(requirements)
        .map_err(|_| error("runtime_sandbox_acl_plan_invalid"))
}

fn materialize_deny_acl_targets(
    _request: &SandboxRuntimePreparationRequest,
    policy: &ResolvedSandboxPolicy,
    protection: &RuntimeRootProtection,
) -> Result<(), NativeSandboxError> {
    let mut paths = policy.deny_read_paths.clone();
    paths.extend(policy.deny_write_paths.iter().cloned());
    normalize_paths(&mut paths);
    for path in paths {
        validate_dynamic_deny_root(&path, protection)?;
        let exists = path
            .try_exists()
            .map_err(|_| error("runtime_sandbox_acl_target_materialize_failed"))?;
        if !exists {
            if policy.deny_target_is_existing_only(&path) {
                continue;
            }
            std::fs::create_dir_all(&path)
                .map_err(|_| error("runtime_sandbox_acl_target_materialize_failed"))?;
        }
    }
    Ok(())
}

fn deny_target_is_available_for_acl(
    policy: &ResolvedSandboxPolicy,
    path: &std::path::Path,
) -> Result<bool, NativeSandboxError> {
    if !policy.deny_target_is_existing_only(path) {
        return Ok(true);
    }
    path.try_exists()
        .map_err(|_| error("runtime_sandbox_acl_target_materialize_failed"))
}

fn normalize_paths(paths: &mut Vec<PathBuf>) {
    paths.sort_by(|left, right| {
        left.to_string_lossy()
            .to_ascii_lowercase()
            .cmp(&right.to_string_lossy().to_ascii_lowercase())
    });
    paths.dedup_by(|left, right| {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    });
}

fn requirement(path: PathBuf, principal: AclPrincipal, access: AclAccess) -> AclRequirement {
    AclRequirement {
        path,
        principal,
        access,
    }
}

fn sort_requirements(requirements: &mut [AclRequirement]) {
    requirements.sort_by(|left, right| {
        left.path
            .to_string_lossy()
            .to_ascii_lowercase()
            .cmp(&right.path.to_string_lossy().to_ascii_lowercase())
            .then_with(|| left.principal.cmp(&right.principal))
            .then_with(|| left.access.cmp(&right.access))
    });
}

fn verify_owner_is_current_process_user(owner_account: &str) -> Result<(), NativeSandboxError> {
    let mut token: HANDLE = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(last_error("runtime_sandbox_owner_identity_failed"));
    }
    let token = OwnedHandle::new(token, "runtime_sandbox_owner_identity_failed")?;
    let current_sid = token_user_sid_string(token.raw())?;
    let owner_sid = resolve_account_sid(owner_account)?;
    if !current_sid.eq_ignore_ascii_case(&owner_sid) {
        return Err(error("runtime_sandbox_owner_identity_mismatch"));
    }
    Ok(())
}

fn resolve_account_sid(account: &str) -> Result<String, NativeSandboxError> {
    use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::LookupAccountNameW;

    let account = to_wide(account);
    let mut sid_bytes = 0_u32;
    let mut domain_chars = 0_u32;
    let mut sid_type = 0_i32;
    unsafe {
        LookupAccountNameW(
            null(),
            account.as_ptr(),
            null_mut(),
            &mut sid_bytes,
            null_mut(),
            &mut domain_chars,
            &mut sid_type,
        );
    }
    if sid_bytes == 0 || domain_chars == 0 {
        return Err(last_error("runtime_sandbox_owner_identity_failed"));
    }
    let mut sid = vec![0_u8; sid_bytes as usize];
    let mut domain = vec![0_u16; domain_chars as usize];
    if unsafe {
        LookupAccountNameW(
            null(),
            account.as_ptr(),
            sid.as_mut_ptr().cast(),
            &mut sid_bytes,
            domain.as_mut_ptr(),
            &mut domain_chars,
            &mut sid_type,
        )
    } == 0
    {
        return Err(last_error("runtime_sandbox_owner_identity_failed"));
    }
    let mut sid_string = null_mut();
    if unsafe { ConvertSidToStringSidW(sid.as_mut_ptr().cast(), &mut sid_string) } == 0
        || sid_string.is_null()
    {
        return Err(last_error("runtime_sandbox_owner_identity_failed"));
    }
    let mut length = 0_usize;
    while unsafe { *sid_string.add(length) } != 0 {
        length += 1;
    }
    let value = String::from_utf16(unsafe { std::slice::from_raw_parts(sid_string, length) })
        .map_err(|_| error("runtime_sandbox_owner_identity_failed"));
    unsafe {
        LocalFree(sid_string as HLOCAL);
    }
    value
}

fn validate_request(request: &SandboxRuntimePreparationRequest) -> Result<(), NativeSandboxError> {
    if !request.state_root.is_absolute()
        || !request.setup_executable.is_absolute()
        || !request.runner_executable.is_absolute()
        || !request.command_cwd.is_absolute()
        || request.command_executables.is_empty()
        || request
            .command_executables
            .iter()
            .any(|path| !path.is_absolute())
        || request.owner_account.trim().is_empty()
        || request.owner_account.contains('\0')
        || request.owner_account.len() > 256
        || request.policy.mode == SandboxMode::DangerFullAccess
        || request.policy.policy_sha256.is_empty()
        || !validate_offline_proxy_settings(&request.offline_proxy_settings)
    {
        return Err(error("runtime_sandbox_preparation_invalid"));
    }
    Ok(())
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn error(reason_code: &'static str) -> NativeSandboxError {
    NativeSandboxError::plain(reason_code)
}

fn runtime_acl_refresh_error(error: SetupError) -> NativeSandboxError {
    runtime_acl_setup_error("runtime_sandbox_acl_refresh_failed", error)
}

fn runtime_acl_setup_error(reason_code: &'static str, error: SetupError) -> NativeSandboxError {
    let diagnostic = error.runtime_acl_diagnostic();
    let mut setup_issue_codes = vec![error.code.diagnostic_code()];
    if let Some(phase) = diagnostic.map(|value| value.phase.diagnostic_code()) {
        if !setup_issue_codes.contains(&phase) {
            setup_issue_codes.push(phase);
        }
    }
    NativeSandboxError {
        reason_code,
        windows_error_code: diagnostic.and_then(|value| value.windows_error_code),
        runner_stage: None,
        target_process_spawn_state: FailedTargetSpawnState::NotStarted,
        setup_issue_codes,
    }
}

fn last_error(reason_code: &'static str) -> NativeSandboxError {
    NativeSandboxError::last(reason_code)
}

#[cfg(test)]
mod tests {

    use super::super::capabilities::RootCapability;
    use super::super::policy::{NativeFileSystemPolicy, ProfileKind, WritableRoot};
    use super::*;

    fn plan() -> NativeSandboxPlan {
        NativeSandboxPlan {
            mode: SandboxMode::WorkspaceWrite,
            network: NetworkPolicy::Restricted,
            policy_sha256: format!("sha256:{}", "a".repeat(64)),
            profile_kind: ProfileKind::BuiltIn,
            workspace_roots: vec![PathBuf::from(r"C:\workspace")],
            temporary_write_roots: Vec::new(),
            file_system: NativeFileSystemPolicy {
                entries: Vec::new(),
                glob_scan_max_depth: None,
            },
        }
    }

    fn resolved_workspace() -> ResolvedSandboxPolicy {
        ResolvedSandboxPolicy {
            has_root_read_access: true,
            has_declared_read_restrictions: true,
            minimal_read_requested: false,
            include_platform_read_roots: false,
            readable_roots: vec![PathBuf::from(r"C:\workspace")],
            writable_roots: vec![WritableRoot {
                root: PathBuf::from(r"C:\workspace"),
                read_only_subpaths: vec![PathBuf::from(r"C:\workspace\.git")],
            }],
            deny_read_paths: vec![PathBuf::from(r"C:\workspace\secret")],
            deny_write_paths: vec![PathBuf::from(r"C:\workspace\.git")],
            existing_only_deny_paths: Vec::new(),
            deny_glob_patterns: Vec::new(),
            glob_scan_max_depth: None,
        }
    }

    fn request(policy: NativeSandboxPlan) -> SandboxRuntimePreparationRequest {
        SandboxRuntimePreparationRequest {
            state_root: PathBuf::from(r"C:\hbs-runtime\windows-sandbox"),
            owner_account: r"MACHINE\owner".to_string(),
            setup_executable: PathBuf::from(r"C:\hbs-runtime\hbs-windows-sandbox-setup.exe"),
            runner_executable: PathBuf::from(format!(
                r"C:\hbs-runtime\windows-sandbox-bin\{}\hbs-runtime-command-runner.exe",
                "a".repeat(64)
            )),
            command_cwd: PathBuf::from(r"C:\workspace"),
            command_executables: vec![PathBuf::from(r"C:\Windows\System32\cmd.exe")],
            command_environment: BTreeMap::new(),
            policy,
            offline_proxy_settings: OfflineProxySettings {
                proxy_ports: Vec::new(),
                allow_local_binding: false,
            },
            authorization_deadline: None,
        }
    }

    #[test]
    fn runtime_acl_refresh_error_preserves_only_allowlisted_phase_and_win32_code() {
        let source = SetupError::new(
            super::super::setup::SetupErrorCode::AclProvisionFailed,
            r"SetNamedSecurityInfoW(C:\private\operator-secret, AllowWrite) failed: 5",
        )
        .with_runtime_acl_diagnostic(RuntimeAclFailurePhase::Application, 5);

        let projected = runtime_acl_refresh_error(source);

        assert_eq!(projected.reason_code, "runtime_sandbox_acl_refresh_failed");
        assert_eq!(projected.windows_error_code, Some(5));
        assert_eq!(
            projected.setup_issue_codes,
            vec!["acl_provision_failed", "runtime_acl_application_failed"]
        );
        assert!(projected
            .setup_issue_codes
            .iter()
            .all(|value| !value.contains("operator-secret")));
    }

    #[test]
    fn runtime_acl_refresh_error_keeps_a_bounded_phase_without_free_text() {
        let source = SetupError::new(
            super::super::setup::SetupErrorCode::AclValidationFailed,
            r"ACL read-back failed for C:\private\operator-secret",
        )
        .with_runtime_acl_phase(RuntimeAclFailurePhase::Verification);

        let projected = runtime_acl_refresh_error(source);

        assert_eq!(projected.windows_error_code, None);
        assert_eq!(
            projected.setup_issue_codes,
            vec!["acl_validation_failed", "runtime_acl_verification_failed"]
        );
    }

    fn protection(request: &SandboxRuntimePreparationRequest) -> RuntimeRootProtection {
        let setup_root = request
            .setup_executable
            .parent()
            .expect("setup root")
            .to_path_buf();
        let protected_bin_root = request
            .runner_executable
            .parent()
            .and_then(|version_root| version_root.parent())
            .expect("protected bin root")
            .to_path_buf();
        RuntimeRootProtection {
            user_profile: PathBuf::from(r"C:\Users\owner"),
            ssh_dependency_paths: vec![
                PathBuf::from(r"C:\Users\owner\.ssh\config"),
                PathBuf::from(r"C:\Users\owner\.keys\id_ed25519"),
            ],
            control_roots: vec![request.state_root.clone(), setup_root, protected_bin_root],
        }
    }

    #[test]
    fn read_acl_plan_has_no_codex_incompatible_semantic_root_count_limit() {
        let request = request(plan());
        let protection = protection(&request);
        let policy = ResolvedSandboxPolicy {
            has_root_read_access: false,
            has_declared_read_restrictions: false,
            minimal_read_requested: false,
            include_platform_read_roots: false,
            readable_roots: (0..513)
                .map(|index| PathBuf::from(format!(r"C:\read-root-{index}")))
                .collect(),
            writable_roots: Vec::new(),
            deny_read_paths: Vec::new(),
            deny_write_paths: Vec::new(),
            existing_only_deny_paths: Vec::new(),
            deny_glob_patterns: Vec::new(),
            glob_scan_max_depth: None,
        };

        let roots = read_acl_roots(&request, &policy, &protection).expect("read ACL roots");
        assert_eq!(roots.len(), 513);
    }

    // Existing Windows paths gain a verbatim prefix during ACL normalization.
    // Match the same target whether these fixture paths exist on the test host or not.
    fn expected_acl_path(path: &str) -> PathBuf {
        std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path))
    }

    #[test]
    fn workspace_acl_uses_group_and_capability_grants_with_capability_only_write_denies() {
        let capability = CapabilityPlan::WorkspaceWrite {
            roots: vec![RootCapability {
                root: PathBuf::from(r"C:\workspace"),
                sid: "S-1-5-21-1-2-3-4".to_string(),
            }],
        };
        let request = request(plan());
        let protection = protection(&request);
        let requirements = runtime_acl_requirements(
            &resolved_workspace(),
            &capability,
            &[PathBuf::from(r"C:\workspace")],
            &protection,
        )
        .expect("requirements");
        assert!(requirements.iter().any(|entry| {
            entry.path == expected_acl_path(r"C:\workspace")
                && entry.principal == AclPrincipal::SandboxGroup
                && entry.access == AclAccess::AllowWrite
        }));
        assert!(requirements.iter().any(|entry| {
            entry.path == expected_acl_path(r"C:\workspace")
                && entry.principal == AclPrincipal::Sid("S-1-5-21-1-2-3-4".to_string())
                && entry.access == AclAccess::AllowWrite
        }));
        assert_eq!(
            requirements
                .iter()
                .filter(
                    |entry| entry.path == expected_acl_path(r"C:\workspace\.git")
                        && entry.access == AclAccess::DenyWrite
                )
                .count(),
            1,
        );
        assert!(requirements.iter().any(|entry| {
            entry.path == expected_acl_path(r"C:\workspace\.git")
                && entry.principal == AclPrincipal::Sid("S-1-5-21-1-2-3-4".to_string())
                && entry.access == AclAccess::DenyWrite
        }));
        assert!(!requirements.iter().any(|entry| {
            entry.path == expected_acl_path(r"C:\workspace\.git")
                && entry.principal == AclPrincipal::SandboxGroup
                && entry.access == AclAccess::DenyWrite
        }));
        assert_eq!(
            requirements
                .iter()
                .filter(
                    |entry| entry.path == expected_acl_path(r"C:\workspace\secret")
                        && entry.principal == AclPrincipal::SandboxGroup
                        && entry.access == AclAccess::DenyRead
                )
                .count(),
            1,
        );
    }

    #[test]
    fn control_roots_have_no_hbs_only_dynamic_deny_blocker() {
        let request = request(plan());
        let protection = protection(&request);
        let digest_root = request
            .runner_executable
            .parent()
            .expect("digest root")
            .to_path_buf();
        let bin_root = digest_root.parent().expect("bin root").to_path_buf();
        let setup_root = request
            .setup_executable
            .parent()
            .expect("setup root")
            .to_path_buf();
        let capability = CapabilityPlan::WorkspaceWrite {
            roots: vec![RootCapability {
                root: PathBuf::from(r"C:\workspace"),
                sid: "S-1-5-21-1-2-3-4".to_string(),
            }],
        };

        for target in [
            setup_root,
            request.state_root.clone(),
            bin_root,
            digest_root,
            request.runner_executable.clone(),
        ] {
            for deny_read in [false, true] {
                let mut policy = resolved_workspace();
                if deny_read {
                    policy.deny_read_paths = vec![target.clone()];
                    policy.deny_write_paths.clear();
                } else {
                    policy.deny_read_paths.clear();
                    policy.deny_write_paths = vec![target.clone()];
                }
                validate_deny_acl_roots(&policy, &protection)
                    .expect("stable does not reject a deny because it targets control state");
                runtime_acl_requirements(&policy, &capability, &[], &protection)
                    .expect("control-root deny requirements remain representable");
            }
        }
    }

    #[test]
    fn ready_runtime_acl_materializes_a_missing_deny_target() {
        let request = request(plan());
        let protection = runtime_root_protection(&request).expect("runtime protection");
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let missing = std::env::temp_dir().join(format!(
            "hbs-ready-runtime-acl-missing-{}-{unique}",
            std::process::id()
        ));
        assert!(!missing.exists(), "test target must start absent");
        let mut policy = resolved_workspace();
        policy.deny_read_paths.clear();
        policy.deny_write_paths = vec![missing.clone()];

        materialize_deny_acl_targets(&request, &policy, &protection)
            .expect("broker materializes the missing deny target");
        assert!(missing.is_dir());
        std::fs::remove_dir_all(&missing).expect("clean materialized deny target");
    }

    #[test]
    fn ready_runtime_acl_never_materializes_a_missing_existing_only_deny_target() {
        let request = request(plan());
        let protection = runtime_root_protection(&request).expect("runtime protection");
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let writable_root = std::env::temp_dir().join(format!(
            "hbs-ready-runtime-acl-existing-only-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir(&writable_root).expect("create writable test root");
        let missing = writable_root.join(".agents");
        assert!(!missing.exists(), "test target must start absent");
        let mut policy = resolved_workspace();
        policy.writable_roots = vec![WritableRoot {
            root: writable_root.clone(),
            read_only_subpaths: vec![missing.clone()],
        }];
        policy.deny_read_paths.clear();
        policy.deny_write_paths = vec![missing.clone()];
        policy.existing_only_deny_paths = vec![missing.clone()];

        materialize_deny_acl_targets(&request, &policy, &protection)
            .expect("existing-only deny target is omitted when missing");
        assert!(
            !missing.exists(),
            "existing-only deny target must never be materialized"
        );

        let capability = CapabilityPlan::WorkspaceWrite {
            roots: vec![RootCapability {
                root: writable_root.clone(),
                sid: "S-1-5-21-1-2-3-4".to_string(),
            }],
        };
        let requirements = runtime_acl_requirements(&policy, &capability, &[], &protection)
            .expect("missing existing-only deny is omitted from the ACL plan");
        assert!(requirements
            .iter()
            .all(|requirement| requirement.path != missing));
        std::fs::remove_dir(&writable_root).expect("clean writable test root");
    }

    #[test]
    fn runtime_root_protection_owns_the_fixed_bin_not_only_one_digest() {
        let request = request(plan());
        let protection = runtime_root_protection(&request).expect("runtime protection");
        let digest_root = request
            .runner_executable
            .parent()
            .expect("digest root")
            .to_path_buf();
        let bin_root = digest_root.parent().expect("bin root").to_path_buf();
        assert!(protection.control_roots.contains(&bin_root));
        assert!(!protection.control_roots.contains(&digest_root));
    }

    #[test]
    fn workspace_acl_applies_write_grants_to_the_capability_root() {
        let capability = CapabilityPlan::WorkspaceWrite {
            roots: vec![RootCapability {
                root: PathBuf::from(r"C:\workspace-link"),
                sid: "S-1-5-21-1-2-3-4".to_string(),
            }],
        };
        let request = request(plan());
        let protection = protection(&request);
        let mut policy = resolved_workspace();
        policy.writable_roots[0].root = PathBuf::from(r"C:\workspace-link");
        policy.writable_roots[0].read_only_subpaths = vec![PathBuf::from(r"D:\workspace\.git")];
        policy.deny_write_paths = vec![PathBuf::from(r"D:\workspace\.git")];

        let requirements = runtime_acl_requirements(&policy, &capability, &[], &protection)
            .expect("canonical carveout requirements");

        assert!(requirements.iter().any(|entry| {
            entry.path == PathBuf::from(r"C:\workspace-link")
                && entry.principal == AclPrincipal::Sid("S-1-5-21-1-2-3-4".to_string())
                && entry.access == AclAccess::AllowWrite
        }));
        assert!(requirements.iter().all(|entry| {
            entry.access != AclAccess::AllowWrite
                || entry.path == PathBuf::from(r"C:\workspace-link")
        }));
        assert!(requirements.iter().any(|entry| {
            entry.path == PathBuf::from(r"D:\workspace\.git")
                && entry.principal == AclPrincipal::Sid("S-1-5-21-1-2-3-4".to_string())
                && entry.access == AclAccess::DenyWrite
        }));
    }

    #[test]
    fn readonly_plan_never_grants_a_write_acl() {
        let mut readonly_plan = plan();
        readonly_plan.mode = SandboxMode::ReadOnly;
        let request = request(readonly_plan);
        let protection = protection(&request);
        let requirements = runtime_acl_requirements(
            &ResolvedSandboxPolicy {
                has_root_read_access: true,
                has_declared_read_restrictions: false,
                minimal_read_requested: false,
                include_platform_read_roots: false,
                readable_roots: Vec::new(),
                writable_roots: Vec::new(),
                deny_read_paths: Vec::new(),
                deny_write_paths: Vec::new(),
                existing_only_deny_paths: Vec::new(),
                deny_glob_patterns: Vec::new(),
                glob_scan_max_depth: None,
            },
            &CapabilityPlan::ReadOnly {
                sid: "S-1-5-21-1-2-3-4".to_string(),
            },
            &[PathBuf::from(r"C:\workspace")],
            &protection,
        )
        .expect("requirements");
        assert!(requirements.iter().all(|entry| {
            entry.access != AclAccess::AllowWrite && entry.access != AclAccess::DenyWrite
        }));
        assert!(requirements.iter().any(|entry| {
            entry.path == expected_acl_path(r"C:\workspace")
                && entry.principal == AclPrincipal::SandboxGroup
                && entry.access == AclAccess::AllowRead
        }));
    }

    #[test]
    fn restricted_offline_firewall_accepts_all_canonical_loopback_ports() {
        let mut offline_request = request(plan());
        offline_request.offline_proxy_settings = OfflineProxySettings {
            proxy_ports: vec![1080, 3128, 8081, 43_129],
            allow_local_binding: true,
        };

        validate_request(&offline_request).expect("restricted offline proxy settings");
        let setup = build_base_setup_request(&offline_request).expect("base setup request");
        assert_eq!(setup.firewall.proxy_ports, vec![1080, 3128, 8081, 43_129]);
        assert!(setup.firewall.allow_local_binding);
    }

    #[test]
    fn online_identity_preserves_the_ambient_offline_firewall_baseline() {
        let mut enabled_plan = plan();
        enabled_plan.network = NetworkPolicy::Enabled;
        let mut online_request = request(enabled_plan);
        online_request.offline_proxy_settings = OfflineProxySettings {
            proxy_ports: vec![8080],
            allow_local_binding: true,
        };

        validate_request(&online_request).expect("online identity with offline-account baseline");
        let setup = build_base_setup_request(&online_request).expect("base setup request");
        assert_eq!(setup.firewall.proxy_ports, vec![8080]);
        assert!(setup.firewall.allow_local_binding);
    }

    #[test]
    fn capability_sid_collection_has_no_codex_incompatible_entry_count_rule() {
        let capabilities = CapabilityPlan::WorkspaceWrite {
            roots: (0..65)
                .map(|index| RootCapability {
                    root: PathBuf::from(format!(r"C:\workspace-{index}")),
                    sid: format!("S-1-5-21-1-2-3-{}", 1_000 + index),
                })
                .collect(),
        };

        let observed = token_sid_sets(&capabilities).expect("capability SIDs");
        assert_eq!(observed.filesystem_capability_sids.len(), 65);
        assert!(observed.additional_restricting_sids.is_empty());
    }
}
