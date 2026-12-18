// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! Current-user Codex-style Windows sandbox backend.
//!
//! This backend deliberately implements the subset Windows can enforce with a
//! WRITE_RESTRICTED token under the signed-in user. Reads continue to use the
//! normal user token, while writes must also be granted to a per-root
//! capability SID. Policies that require direct read denial fail closed.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

use windows_sys::Win32::Foundation::HANDLE;

use super::acl_root_protection::{
    filter_effective_policy_grants, runtime_root_protection_for_control_roots,
};
use super::authorization::LaunchAuthorizationDeadline;
use super::capabilities::{
    deny_root_capabilities_for_path, load_or_create_readonly_capability,
    load_or_create_write_capabilities, CapabilityPlan,
};
use super::conpty::TerminalSize;
use super::null_device::allow_null_device_for_sid;
use super::policy::{NativeSandboxPlan, NetworkPolicy, ResolvedSandboxPolicy};
use super::policy_enforcement::expand_deny_globs;
use super::process::{
    current_process_user_sid, inspect_current_user_restricted_process_token,
    inspect_job_limit_flags, inspect_thread_desktop_name,
    spawn_current_user_restricted_conpty_process_suspended,
    spawn_current_user_restricted_process_suspended, verify_process_job_containment,
    FailedTargetSpawnState, NativeSandboxError, RestrictedTokenEvidence, SpawnedRestrictedProcess,
    SANDBOX_JOB_LIMIT_FLAGS,
};
use super::setup::{
    apply_explicit_sid_acl_requirements, normalize_runtime_acl_requirements,
    with_shared_acl_mutation_lock, AclAccess, AclPrincipal, AclRequirement,
};
use super::world_writable_audit::apply_world_writable_scan_and_denies_under_shared_acl_lock;

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
const DENYBIN_DIRECTORY_NAME: &str = "unelevated-network-denybin-v1";
const DENYBIN_STUB: &[u8] = b"@echo off\r\nexit /b 1\r\n";
const DENYBIN_TOOLS: &[&str] = &["ssh", "scp"];
const OBSOLETE_DENYBIN_TOOLS: &[&str] = &["curl", "wget"];

#[derive(Debug)]
pub struct UnelevatedSandboxPreparationRequest<'a> {
    pub state_root: &'a Path,
    pub command_cwd: &'a Path,
    pub policy: &'a NativeSandboxPlan,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedUnelevatedSandboxRuntime {
    pub policy_sha256: String,
    pub network_access: NetworkPolicy,
    pub capability_sids: Vec<String>,
    pub current_user_sid: String,
    pub runtime_acl_policy_applied: bool,
    pub null_device_acl_applied: bool,
    pub environment_offline_controls_applied: bool,
    pub resolved_policy: ResolvedSandboxPolicy,
    command_cwd: PathBuf,
    restricted_environment_binding: Option<BTreeMap<String, String>>,
    denybin_path: Option<PathBuf>,
}

pub struct UnelevatedSandboxSpawnRequest<'a> {
    pub prepared: &'a PreparedUnelevatedSandboxRuntime,
    pub executable_path: &'a str,
    pub argv: &'a [String],
    pub cwd: &'a str,
    pub env: &'a BTreeMap<String, String>,
    pub stdio: UnelevatedSandboxStdio,
    pub use_private_desktop: bool,
    pub authorization_deadline: Option<LaunchAuthorizationDeadline>,
}

#[derive(Clone, Copy)]
pub enum UnelevatedSandboxStdio {
    Pipes {
        stdin_handle: HANDLE,
        stdout_handle: HANDLE,
        stderr_handle: HANDLE,
    },
    Conpty(TerminalSize),
}

pub struct SpawnedUnelevatedSandboxProcess {
    pub process: SpawnedRestrictedProcess,
    pub target_token_evidence: RestrictedTokenEvidence,
    pub private_desktop_used: bool,
    pub private_desktop_name: Option<String>,
    pub job_limit_flags: u32,
    pub atomic_job_active_process_count: u32,
}

pub fn prepare_unelevated_sandbox_runtime(
    request: UnelevatedSandboxPreparationRequest<'_>,
    env: &mut BTreeMap<String, String>,
) -> Result<PreparedUnelevatedSandboxRuntime, NativeSandboxError> {
    validate_preparation_request(&request)?;
    let mut resolved_policy = request
        .policy
        .resolve_for_cwd(request.command_cwd)
        .map_err(|failure| error(failure.reason_code))?;
    validate_unelevated_policy(&resolved_policy)?;
    let root_protection =
        runtime_root_protection_for_control_roots(vec![request.state_root.to_path_buf()])?;
    filter_effective_policy_grants(&mut resolved_policy, &root_protection)?;

    // Unsupported or missing policy targets fail before the current-user
    // backend creates any durable state.
    materialize_deny_write_targets(request.state_root, &resolved_policy)?;
    ensure_state_root(request.state_root)?;

    let capability_plan = if resolved_policy.writable_roots.is_empty() {
        load_or_create_readonly_capability(request.state_root).map_err(|failure| {
            NativeSandboxError {
                reason_code: failure.reason_code,
                windows_error_code: failure.windows_error_code,
                runner_stage: None,
                target_process_spawn_state: FailedTargetSpawnState::NotStarted,
                setup_issue_codes: Vec::new(),
            }
        })?
    } else {
        load_or_create_write_capabilities(request.state_root, &resolved_policy.all_write_roots())
            .map_err(|failure| NativeSandboxError {
                reason_code: failure.reason_code,
                windows_error_code: failure.windows_error_code,
                runner_stage: None,
                target_process_spawn_state: FailedTargetSpawnState::NotStarted,
                setup_issue_codes: Vec::new(),
            })?
    };
    let capability_sids = capability_plan.token_sids();
    let acl_requirements =
        runtime_acl_requirements(request.state_root, &resolved_policy, &capability_plan)?;
    let current_user_sid = current_process_user_sid()?;
    // A separate broker process prepares every command. Keep the complete
    // capability/world-audit/NUL DACL sequence under the same owner mutex so
    // concurrent capability SIDs cannot overwrite one another's ACEs.
    let acl_preparation = with_shared_acl_mutation_lock(&current_user_sid, || {
        apply_explicit_sid_acl_requirements(&acl_requirements)
            .map_err(|_| error("runtime_sandbox_acl_apply_failed"))?;
        let world_writable_audit = apply_world_writable_scan_and_denies_under_shared_acl_lock(
            request.command_cwd,
            env,
            &capability_plan,
        );
        let null_device_acl_applied =
            allow_null_device_for_sid(capability_plan.null_device_compatibility_sid());
        Ok::<_, NativeSandboxError>((world_writable_audit, null_device_acl_applied))
    })
    .map_err(|_| error("runtime_sandbox_acl_mutation_lock_failed"))?;
    let (_world_writable_audit, null_device_acl_applied) = acl_preparation?;
    let (environment_offline_controls_applied, denybin_path) =
        prepare_network_environment(request.policy.network, request.state_root, env)?;
    let restricted_environment_binding = environment_offline_controls_applied.then(|| env.clone());
    Ok(PreparedUnelevatedSandboxRuntime {
        policy_sha256: request.policy.policy_sha256.clone(),
        network_access: request.policy.network,
        capability_sids,
        current_user_sid,
        runtime_acl_policy_applied: true,
        null_device_acl_applied,
        environment_offline_controls_applied,
        resolved_policy,
        command_cwd: request.command_cwd.to_path_buf(),
        restricted_environment_binding,
        denybin_path,
    })
}

pub fn spawn_prepared_unelevated_process_suspended(
    request: UnelevatedSandboxSpawnRequest<'_>,
) -> Result<SpawnedUnelevatedSandboxProcess, NativeSandboxError> {
    validate_spawn_binding(&request)?;
    let process = match request.stdio {
        UnelevatedSandboxStdio::Pipes {
            stdin_handle,
            stdout_handle,
            stderr_handle,
        } => spawn_current_user_restricted_process_suspended(
            &request.prepared.current_user_sid,
            &request.prepared.capability_sids,
            request.executable_path,
            request.argv,
            request.cwd,
            request.env,
            stdin_handle,
            stdout_handle,
            stderr_handle,
            request.use_private_desktop,
            request.authorization_deadline,
        )?,
        UnelevatedSandboxStdio::Conpty(size) => {
            spawn_current_user_restricted_conpty_process_suspended(
                &request.prepared.current_user_sid,
                &request.prepared.capability_sids,
                request.executable_path,
                request.argv,
                request.cwd,
                request.env,
                size,
                request.use_private_desktop,
                request.authorization_deadline,
            )?
        }
    };
    let target_token_evidence = inspect_current_user_restricted_process_token(
        process.process.raw(),
        &request.prepared.current_user_sid,
        &request.prepared.capability_sids,
    )?;
    if target_token_evidence != process.token_evidence {
        return Err(error("runtime_sandbox_target_token_evidence_mismatch"));
    }
    let private_desktop_used = process.desktop.private_desktop_used();
    let private_desktop_name = process.desktop.private_desktop_name().map(str::to_string);
    let observed_desktop_name = inspect_thread_desktop_name(process.thread.raw())?;
    if !desktop_observation_matches(
        private_desktop_used,
        private_desktop_name.as_deref(),
        &observed_desktop_name,
    ) {
        return Err(error("runtime_sandbox_target_desktop_mismatch"));
    }
    let atomic_job_active_process_count =
        verify_process_job_containment(process.process.raw(), process.job.raw())?;
    if atomic_job_active_process_count != 1 {
        return Err(error("runtime_sandbox_job_membership_unconfirmed"));
    }
    let job_limit_flags = inspect_job_limit_flags(process.job.raw())?;
    if job_limit_flags != SANDBOX_JOB_LIMIT_FLAGS {
        return Err(error("runtime_sandbox_job_limits_unconfirmed"));
    }
    Ok(SpawnedUnelevatedSandboxProcess {
        process,
        target_token_evidence,
        private_desktop_used,
        private_desktop_name,
        job_limit_flags,
        atomic_job_active_process_count,
    })
}

fn desktop_observation_matches(
    private_desktop_used: bool,
    private_desktop_name: Option<&str>,
    observed_desktop_name: &str,
) -> bool {
    if private_desktop_used {
        private_desktop_name.is_some_and(|name| observed_desktop_name == name)
    } else {
        private_desktop_name.is_none() && observed_desktop_name.eq_ignore_ascii_case("Default")
    }
}

fn validate_preparation_request(
    request: &UnelevatedSandboxPreparationRequest<'_>,
) -> Result<(), NativeSandboxError> {
    if !request.state_root.is_absolute()
        || !request.command_cwd.is_absolute()
        || request.state_root.as_os_str().is_empty()
        || request.command_cwd.as_os_str().is_empty()
    {
        return Err(error("runtime_sandbox_unelevated_request_invalid"));
    }
    let metadata = fs::metadata(request.command_cwd)
        .map_err(|_| error("runtime_sandbox_command_cwd_invalid"))?;
    if !metadata.is_dir() {
        return Err(error("runtime_sandbox_command_cwd_invalid"));
    }
    Ok(())
}

fn validate_unelevated_policy(policy: &ResolvedSandboxPolicy) -> Result<(), NativeSandboxError> {
    if !policy.has_root_read_access {
        return Err(error("runtime_sandbox_unelevated_split_read_unsupported"));
    }
    let glob_denies = expand_deny_globs(policy).map_err(|failure| error(failure.reason_code))?;
    if !policy.deny_read_paths.is_empty() || !glob_denies.is_empty() {
        return Err(error("runtime_sandbox_unelevated_deny_read_unsupported"));
    }
    Ok(())
}

fn ensure_state_root(state_root: &Path) -> Result<(), NativeSandboxError> {
    fs::create_dir_all(state_root)
        .map_err(|_| error("runtime_sandbox_capability_prepare_failed"))?;
    let metadata = fs::symlink_metadata(state_root)
        .map_err(|_| error("runtime_sandbox_capability_prepare_failed"))?;
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(error("runtime_sandbox_capability_prepare_failed"));
    }
    Ok(())
}

fn materialize_deny_write_targets(
    _state_root: &Path,
    policy: &ResolvedSandboxPolicy,
) -> Result<(), NativeSandboxError> {
    for path in &policy.deny_write_paths {
        let exists = path
            .try_exists()
            .map_err(|_| error("runtime_sandbox_acl_target_materialize_failed"))?;
        if !exists {
            if policy.deny_target_is_existing_only(path) {
                continue;
            }
            fs::create_dir_all(path)
                .map_err(|_| error("runtime_sandbox_acl_target_materialize_failed"))?;
        }
        let metadata =
            fs::metadata(path).map_err(|_| error("runtime_sandbox_acl_target_invalid"))?;
        if !metadata.is_dir() && !metadata.is_file() {
            return Err(error("runtime_sandbox_acl_target_invalid"));
        }
    }
    Ok(())
}

fn runtime_acl_requirements(
    state_root: &Path,
    policy: &ResolvedSandboxPolicy,
    capability_plan: &CapabilityPlan,
) -> Result<Vec<AclRequirement>, NativeSandboxError> {
    let mut requirements = capability_plan
        .token_sids()
        .into_iter()
        .map(|sid| requirement(state_root.to_path_buf(), &sid, AclAccess::DenyWrite))
        .collect::<Vec<_>>();
    match capability_plan {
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
                requirements.push(requirement(
                    root.root.clone(),
                    &root.sid,
                    AclAccess::AllowWrite,
                ));
            }
            for protected in &policy.deny_write_paths {
                if !deny_target_is_available_for_acl(policy, protected)? {
                    continue;
                }
                for root in deny_root_capabilities_for_path(protected, roots) {
                    requirements.push(requirement(
                        protected.clone(),
                        &root.sid,
                        AclAccess::DenyWrite,
                    ));
                }
            }
        }
    }
    normalize_runtime_acl_requirements(requirements)
        .map_err(|_| error("runtime_sandbox_acl_plan_invalid"))
}

fn deny_target_is_available_for_acl(
    policy: &ResolvedSandboxPolicy,
    path: &Path,
) -> Result<bool, NativeSandboxError> {
    if !policy.deny_target_is_existing_only(path) {
        return Ok(true);
    }
    path.try_exists()
        .map_err(|_| error("runtime_sandbox_acl_target_materialize_failed"))
}

fn requirement(path: PathBuf, sid: &str, access: AclAccess) -> AclRequirement {
    AclRequirement {
        path,
        principal: AclPrincipal::Sid(sid.to_string()),
        access,
    }
}

fn prepare_network_environment(
    network: NetworkPolicy,
    state_root: &Path,
    env: &mut BTreeMap<String, String>,
) -> Result<(bool, Option<PathBuf>), NativeSandboxError> {
    if network == NetworkPolicy::Enabled {
        return Ok((false, None));
    }
    let denybin = ensure_denybin(state_root)?;
    force_environment_value(env, "SBX_NONET_ACTIVE", "1")?;
    for (key, value) in [
        ("HTTP_PROXY", "http://127.0.0.1:9"),
        ("HTTPS_PROXY", "http://127.0.0.1:9"),
        ("ALL_PROXY", "http://127.0.0.1:9"),
        ("NO_PROXY", "localhost,127.0.0.1,::1"),
        ("PIP_NO_INDEX", "1"),
        ("PIP_DISABLE_PIP_VERSION_CHECK", "1"),
        ("NPM_CONFIG_OFFLINE", "true"),
        ("CARGO_NET_OFFLINE", "true"),
        ("GIT_HTTP_PROXY", "http://127.0.0.1:9"),
        ("GIT_HTTPS_PROXY", "http://127.0.0.1:9"),
        ("GIT_SSH_COMMAND", "cmd /c exit 1"),
        ("GIT_ALLOW_PROTOCOLS", ""),
    ] {
        insert_environment_value_if_absent(env, key, value)?;
    }
    prepend_environment_path(env, &denybin)?;
    reorder_environment_pathext(env)?;
    Ok((true, Some(denybin)))
}

fn ensure_denybin(state_root: &Path) -> Result<PathBuf, NativeSandboxError> {
    let denybin = state_root.join(DENYBIN_DIRECTORY_NAME);
    fs::create_dir_all(&denybin)
        .map_err(|_| error("runtime_sandbox_network_denybin_create_failed"))?;
    let metadata = fs::symlink_metadata(&denybin)
        .map_err(|_| error("runtime_sandbox_network_denybin_invalid"))?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(error("runtime_sandbox_network_denybin_invalid"));
    }
    for tool in DENYBIN_TOOLS {
        for extension in ["bat", "cmd"] {
            write_denybin_stub(&denybin.join(format!("{tool}.{extension}")))?;
        }
    }
    for tool in OBSOLETE_DENYBIN_TOOLS {
        for extension in ["bat", "cmd"] {
            let path = denybin.join(format!("{tool}.{extension}"));
            match fs::symlink_metadata(&path) {
                Ok(metadata)
                    if metadata.is_file()
                        && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 =>
                {
                    fs::remove_file(&path)
                        .map_err(|_| error("runtime_sandbox_network_denybin_cleanup_failed"))?;
                }
                Ok(_) => return Err(error("runtime_sandbox_network_denybin_invalid")),
                Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(error("runtime_sandbox_network_denybin_invalid")),
            }
        }
    }
    Ok(denybin)
}

fn write_denybin_stub(path: &Path) -> Result<(), NativeSandboxError> {
    if let Ok(metadata) = fs::symlink_metadata(path) {
        if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(error("runtime_sandbox_network_denybin_invalid"));
        }
    }
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(path)
        .map_err(|_| error("runtime_sandbox_network_denybin_write_failed"))?;
    file.write_all(DENYBIN_STUB)
        .and_then(|_| file.sync_all())
        .map_err(|_| error("runtime_sandbox_network_denybin_write_failed"))
}

fn validate_spawn_binding(
    request: &UnelevatedSandboxSpawnRequest<'_>,
) -> Result<(), NativeSandboxError> {
    if !Path::new(request.cwd).is_absolute()
        || !request
            .prepared
            .command_cwd
            .to_string_lossy()
            .eq_ignore_ascii_case(request.cwd)
    {
        return Err(error("runtime_sandbox_command_cwd_changed"));
    }
    match &request.prepared.restricted_environment_binding {
        Some(expected) if expected != request.env => {
            return Err(error("runtime_sandbox_network_environment_changed"));
        }
        None if request.prepared.network_access == NetworkPolicy::Restricted => {
            return Err(error("runtime_sandbox_network_environment_unconfirmed"));
        }
        _ => {}
    }
    if let Some(denybin) = &request.prepared.denybin_path {
        verify_denybin(denybin)?;
    }
    Ok(())
}

fn verify_denybin(denybin: &Path) -> Result<(), NativeSandboxError> {
    let metadata = fs::symlink_metadata(denybin)
        .map_err(|_| error("runtime_sandbox_network_denybin_invalid"))?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(error("runtime_sandbox_network_denybin_invalid"));
    }
    for tool in DENYBIN_TOOLS {
        for extension in ["bat", "cmd"] {
            let path = denybin.join(format!("{tool}.{extension}"));
            let metadata = fs::symlink_metadata(&path)
                .map_err(|_| error("runtime_sandbox_network_denybin_invalid"))?;
            if !metadata.is_file()
                || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || metadata.len() != DENYBIN_STUB.len() as u64
            {
                return Err(error("runtime_sandbox_network_denybin_invalid"));
            }
            let mut contents = Vec::with_capacity(DENYBIN_STUB.len());
            OpenOptions::new()
                .read(true)
                .open(&path)
                .and_then(|mut file| file.read_to_end(&mut contents))
                .map_err(|_| error("runtime_sandbox_network_denybin_invalid"))?;
            if contents != DENYBIN_STUB {
                return Err(error("runtime_sandbox_network_denybin_invalid"));
            }
        }
    }
    Ok(())
}

fn environment_key(
    env: &BTreeMap<String, String>,
    requested: &str,
) -> Result<Option<String>, NativeSandboxError> {
    let matches = env
        .keys()
        .filter(|key| key.eq_ignore_ascii_case(requested))
        .cloned()
        .collect::<Vec<_>>();
    if matches.len() > 1 {
        return Err(error("runtime_sandbox_environment_duplicate_key"));
    }
    Ok(matches.into_iter().next())
}

fn force_environment_value(
    env: &mut BTreeMap<String, String>,
    key: &str,
    value: &str,
) -> Result<(), NativeSandboxError> {
    let stored_key = environment_key(env, key)?.unwrap_or_else(|| key.to_string());
    env.insert(stored_key, value.to_string());
    Ok(())
}

fn insert_environment_value_if_absent(
    env: &mut BTreeMap<String, String>,
    key: &str,
    value: &str,
) -> Result<(), NativeSandboxError> {
    if environment_key(env, key)?.is_none() {
        env.insert(key.to_string(), value.to_string());
    }
    Ok(())
}

fn prepend_environment_path(
    env: &mut BTreeMap<String, String>,
    prefix: &Path,
) -> Result<(), NativeSandboxError> {
    let stored_key = environment_key(env, "PATH")?.unwrap_or_else(|| "PATH".to_string());
    let prefix = prefix.to_string_lossy();
    let existing = env.get(&stored_key).cloned().unwrap_or_default();
    if existing
        .split(';')
        .next()
        .is_some_and(|part| part.eq_ignore_ascii_case(&prefix))
    {
        return Ok(());
    }
    let value = if existing.is_empty() {
        prefix.into_owned()
    } else {
        format!("{prefix};{existing}")
    };
    env.insert(stored_key, value);
    Ok(())
}

fn reorder_environment_pathext(
    env: &mut BTreeMap<String, String>,
) -> Result<(), NativeSandboxError> {
    let stored_key = environment_key(env, "PATHEXT")?.unwrap_or_else(|| "PATHEXT".to_string());
    let existing = env
        .get(&stored_key)
        .cloned()
        .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string());
    let extensions = existing
        .split(';')
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    let mut reordered = extensions
        .iter()
        .filter(|value| value.eq_ignore_ascii_case(".BAT") || value.eq_ignore_ascii_case(".CMD"))
        .cloned()
        .collect::<Vec<_>>();
    reordered.extend(extensions.into_iter().filter(|value| {
        !value.eq_ignore_ascii_case(".BAT") && !value.eq_ignore_ascii_case(".CMD")
    }));
    env.insert(stored_key, reordered.join(";"));
    Ok(())
}

fn error(reason_code: &'static str) -> NativeSandboxError {
    NativeSandboxError::plain(reason_code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::windows_sandbox::policy::WritableRoot;

    fn resolved() -> ResolvedSandboxPolicy {
        ResolvedSandboxPolicy {
            has_root_read_access: true,
            has_declared_read_restrictions: false,
            minimal_read_requested: false,
            include_platform_read_roots: false,
            readable_roots: Vec::new(),
            writable_roots: vec![WritableRoot {
                root: PathBuf::from(r"C:\workspace"),
                read_only_subpaths: vec![PathBuf::from(r"C:\workspace\.git")],
            }],
            deny_read_paths: Vec::new(),
            deny_write_paths: vec![PathBuf::from(r"C:\workspace\.git")],
            existing_only_deny_paths: Vec::new(),
            deny_glob_patterns: Vec::new(),
            glob_scan_max_depth: None,
        }
    }

    #[test]
    fn unelevated_accepts_full_read_without_read_denials() {
        assert_eq!(validate_unelevated_policy(&resolved()), Ok(()));
    }

    #[test]
    fn unelevated_rejects_split_and_concrete_deny_read_targets() {
        let mut split = resolved();
        split.has_root_read_access = false;
        assert_eq!(
            validate_unelevated_policy(&split).unwrap_err().reason_code,
            "runtime_sandbox_unelevated_split_read_unsupported"
        );
        let mut minimal = resolved();
        minimal.minimal_read_requested = true;
        assert_eq!(validate_unelevated_policy(&minimal), Ok(()));

        let mut exact_missing = resolved();
        exact_missing.has_declared_read_restrictions = true;
        exact_missing
            .deny_read_paths
            .push(PathBuf::from(r"C:\missing-secret.env"));
        assert_eq!(
            validate_unelevated_policy(&exact_missing)
                .unwrap_err()
                .reason_code,
            "runtime_sandbox_unelevated_deny_read_unsupported"
        );

        let mut declaration_only = resolved();
        declaration_only.has_declared_read_restrictions = true;
        assert_eq!(validate_unelevated_policy(&declaration_only), Ok(()));
    }

    #[test]
    fn unelevated_glob_gate_uses_only_existing_matches() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "hbs-unelevated-deny-glob-{}-{unique}",
            std::process::id()
        ));
        let pattern = format!(r"{}\**\*.env", root.display());
        let mut policy = resolved();
        policy.has_declared_read_restrictions = true;
        policy.deny_glob_patterns.push(pattern);

        assert_eq!(
            validate_unelevated_policy(&policy),
            Ok(()),
            "a zero-match glob is not a concrete deny-read target"
        );

        let matched = root.join("nested").join("secret.env");
        fs::create_dir_all(matched.parent().expect("parent")).expect("create glob test root");
        fs::write(&matched, "secret").expect("create matching deny target");
        assert_eq!(
            validate_unelevated_policy(&policy).unwrap_err().reason_code,
            "runtime_sandbox_unelevated_deny_read_unsupported"
        );
        fs::remove_dir_all(&root).expect("clean glob test root");
    }

    #[test]
    fn missing_deny_target_is_materialized() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let temp = std::env::temp_dir();
        let state_root = temp.join(format!(
            "hbs-unelevated-state-missing-deny-{}-{unique}",
            std::process::id()
        ));
        let missing = temp.join(format!(
            "hbs-unelevated-policy-missing-deny-{}-{unique}",
            std::process::id()
        ));
        assert!(!state_root.exists());
        assert!(!missing.exists());
        let mut policy = resolved();
        policy.deny_write_paths = vec![missing.clone()];

        materialize_deny_write_targets(&state_root, &policy)
            .expect("missing deny target is materialized");
        assert!(missing.is_dir());
        assert!(
            !state_root.exists(),
            "deny target materialization must not create state"
        );
        fs::remove_dir_all(&missing).expect("clean materialized deny target");
    }

    #[test]
    fn missing_existing_only_deny_target_is_never_materialized() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let temp = std::env::temp_dir();
        let state_root = temp.join(format!(
            "hbs-unelevated-state-existing-only-deny-{}-{unique}",
            std::process::id()
        ));
        let missing = temp.join(format!(
            "hbs-unelevated-policy-existing-only-deny-{}-{unique}",
            std::process::id()
        ));
        assert!(!state_root.exists());
        assert!(!missing.exists());
        let mut policy = resolved();
        policy.deny_write_paths = vec![missing.clone()];
        policy.existing_only_deny_paths = vec![missing.clone()];

        materialize_deny_write_targets(&state_root, &policy)
            .expect("missing existing-only deny target is omitted");
        assert!(
            !missing.exists(),
            "existing-only deny target must never be materialized"
        );
        assert!(
            !state_root.exists(),
            "deny target omission must not create state"
        );
    }

    #[test]
    fn restricted_environment_matches_codex_offline_controls() {
        let mut env = BTreeMap::from([
            ("Path".to_string(), r"C:\Windows\System32".to_string()),
            ("PATHEXT".to_string(), ".COM;.EXE;.BAT;.CMD".to_string()),
            (
                "HTTP_PROXY".to_string(),
                "http://host-proxy:8080".to_string(),
            ),
        ]);
        force_environment_value(&mut env, "SBX_NONET_ACTIVE", "1").unwrap();
        insert_environment_value_if_absent(&mut env, "HTTP_PROXY", "http://127.0.0.1:9").unwrap();
        prepend_environment_path(&mut env, Path::new(r"C:\state\denybin")).unwrap();
        reorder_environment_pathext(&mut env).unwrap();

        assert_eq!(env.get("SBX_NONET_ACTIVE"), Some(&"1".to_string()));
        assert_eq!(
            env.get("HTTP_PROXY"),
            Some(&"http://host-proxy:8080".to_string())
        );
        assert_eq!(
            env.get("Path"),
            Some(&r"C:\state\denybin;C:\Windows\System32".to_string())
        );
        assert_eq!(env.get("PATHEXT"), Some(&".BAT;.CMD;.COM;.EXE".to_string()));
    }

    #[test]
    fn environment_keys_are_case_insensitive_and_ambiguous_duplicates_fail() {
        let mut env = BTreeMap::from([
            ("PATH".to_string(), "one".to_string()),
            ("Path".to_string(), "two".to_string()),
        ]);
        assert_eq!(
            force_environment_value(&mut env, "path", "three")
                .unwrap_err()
                .reason_code,
            "runtime_sandbox_environment_duplicate_key"
        );
    }

    #[test]
    fn acl_plan_denies_capability_write_to_the_unelevated_state_root() {
        let capability = CapabilityPlan::WorkspaceWrite {
            roots: vec![super::super::capabilities::RootCapability {
                root: PathBuf::from(r"C:\workspace"),
                sid: "S-1-5-21-1-2-3-4".to_string(),
            }],
        };
        let requirements =
            runtime_acl_requirements(Path::new(r"C:\state"), &resolved(), &capability)
                .expect("ACL plan");
        assert!(requirements.iter().any(|entry| {
            entry.path == PathBuf::from(r"C:\state")
                && entry.principal == AclPrincipal::Sid("S-1-5-21-1-2-3-4".to_string())
                && entry.access == AclAccess::DenyWrite
        }));
    }

    #[test]
    fn acl_plan_applies_write_grant_to_capability_root_and_matches_carveout() {
        let capability = CapabilityPlan::WorkspaceWrite {
            roots: vec![super::super::capabilities::RootCapability {
                root: PathBuf::from(r"C:\workspace-link"),
                sid: "S-1-5-21-1-2-3-4".to_string(),
            }],
        };
        let mut policy = resolved();
        policy.writable_roots[0].root = PathBuf::from(r"C:\workspace-link");
        policy.writable_roots[0].read_only_subpaths = vec![PathBuf::from(r"D:\workspace\.git")];
        policy.deny_write_paths = vec![PathBuf::from(r"D:\workspace\.git")];

        let requirements = runtime_acl_requirements(Path::new(r"C:\state"), &policy, &capability)
            .expect("canonical carveout ACL plan");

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
    fn desktop_observation_requires_default_without_a_private_name() {
        let private = format!("HBSSandboxDesktop-{}", "a".repeat(32));
        assert!(desktop_observation_matches(true, Some(&private), &private));
        assert!(desktop_observation_matches(false, None, "Default"));
        assert!(!desktop_observation_matches(
            false,
            Some("Default"),
            "Default",
        ));
        assert!(!desktop_observation_matches(false, None, &private));
    }
}
