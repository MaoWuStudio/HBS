// SPDX-License-Identifier: MPL-2.0 AND Apache-2.0
// Modified by HBS. OpenAI Codex portions retain Apache-2.0, HBS changes use MPL-2.0.
// Upstream: codex-rs/windows-sandbox-rs/src/setup.rs.
// HBS integrated loopback proxy parsing into the broker launch and evidence contract.
// See third_party/openai-codex/ for the revision, LICENSE and NOTICE.

//! Strict broker-side launch and evidence contract for Codex-compatible Windows sandboxing.
//!
//! Keeping this wire contract beside the native sandbox avoids growing the
//! already-large broker lifecycle module with policy-specific parsing.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::conpty::TerminalSession;
use super::windows_path::is_safe_windows_absolute_path;

/// Explicit host/full-access evidence and restricted schema v1 retain the
/// original kill-on-close-only Job tuple for durable replay.
pub const SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS: u32 = 0x0000_2000;
/// Current explicit full-access evidence binds the Host-owned terminal mode.
pub const FULL_ACCESS_SANDBOX_EVIDENCE_SCHEMA_VERSION: u32 = 2;
/// Current restricted evidence reports the Codex-compatible initial Job tuple.
pub const RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION: u32 = 3;
pub const RESTRICTED_SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS: u32 = 0x0000_2800;
const PRE_TERMINAL_RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION: u32 = 2;
const MAX_SANDBOX_HELPER_IDENTITY_BYTES: u64 = 64 * 1024 * 1024;
const PROXY_ENVIRONMENT_KEYS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "WS_PROXY",
    "WSS_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "ws_proxy",
    "wss_proxy",
];
const ALLOW_LOCAL_BINDING_ENVIRONMENT_KEY: &str = "CODEX_NETWORK_ALLOW_LOCAL_BINDING";
const WINDOWS_SANDBOX_PROXY_PORTS_ENVIRONMENT_KEY: &str = "CODEX_WINDOWS_SANDBOX_PROXY_PORTS";
const PROTECTED_RUNNER_BIN_DIRECTORY_NAME: &str = "windows-sandbox-bin";
const PROTECTED_RUNNER_FILE_NAME: &str = "hbs-runtime-command-runner.exe";
const WINDOWS_SANDBOX_SETUP_FILE_NAME: &str = "hbs-windows-sandbox-setup.exe";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxContractError {
    pub reason_code: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedExecutableIdentity {
    pub volume_serial_number: String,
    pub file_id: String,
    pub link_count: u32,
    pub sha256: String,
    pub byte_length: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineProxySettings {
    pub proxy_ports: Vec<u16>,
    pub allow_local_binding: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManagedNetworkProxyExecutionEvidence {
    pub proxy_ports: Vec<u16>,
    pub restricting_sid_sha256: String,
    pub allow_local_binding: bool,
    pub config_sha256: String,
    pub restricting_sid_in_token: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxLaunch {
    HostProcessContainment,
    ExplicitHostFullAccess {
        policy_sha256: String,
    },
    HbsNativeWindowsElevated {
        policy_json: String,
        policy_sha256: String,
        state_root: String,
        owner_account: String,
        runner_path: String,
        expected_runner_identity: ExpectedExecutableIdentity,
        setup_path: String,
        expected_setup_identity: ExpectedExecutableIdentity,
        use_private_desktop: bool,
        offline_proxy_settings: OfflineProxySettings,
    },
    HbsNativeWindowsUnelevated {
        policy_json: String,
        policy_sha256: String,
        use_private_desktop: bool,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum SandboxLaunchWire {
    HostProcessContainment {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
    },
    ExplicitHostFullAccess {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "policySha256")]
        policy_sha256: String,
    },
    #[serde(rename = "codex_native_windows_elevated")]
    HbsNativeWindowsElevated {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "policyJson")]
        policy_json: String,
        #[serde(rename = "policySha256")]
        policy_sha256: String,
        #[serde(rename = "stateRoot")]
        state_root: String,
        #[serde(rename = "ownerAccount")]
        owner_account: String,
        #[serde(rename = "runnerPath")]
        runner_path: String,
        #[serde(rename = "expectedRunnerIdentity")]
        expected_runner_identity: ExpectedExecutableIdentity,
        #[serde(rename = "setupPath")]
        setup_path: String,
        #[serde(rename = "expectedSetupIdentity")]
        expected_setup_identity: ExpectedExecutableIdentity,
        #[serde(rename = "usePrivateDesktop")]
        use_private_desktop: bool,
        #[serde(rename = "offlineProxySettings")]
        offline_proxy_settings: OfflineProxySettings,
    },
    #[serde(rename = "codex_native_windows_unelevated")]
    HbsNativeWindowsUnelevated {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "policyJson")]
        policy_json: String,
        #[serde(rename = "policySha256")]
        policy_sha256: String,
        #[serde(rename = "usePrivateDesktop")]
        use_private_desktop: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SandboxExecutionEvidence {
    ExplicitHostFullAccess {
        schema_version: u32,
        policy_sha256: String,
        filesystem_enforcement: String,
        network_enforcement: String,
        process_tree_enforcement: String,
        job_limit_flags: u32,
        atomic_job_membership_reverified: bool,
        #[serde(
            default,
            deserialize_with = "deserialize_optional_non_null",
            skip_serializing_if = "Option::is_none"
        )]
        terminal_session: Option<TerminalSession>,
    },
    #[serde(rename = "codex_native_windows_elevated")]
    HbsNativeWindowsElevated {
        schema_version: u32,
        policy_sha256: String,
        network_access: String,
        filesystem_enforcement: String,
        network_enforcement: String,
        process_tree_enforcement: String,
        setup_deep_readiness_verified: bool,
        runtime_acl_policy_applied: bool,
        setup_was_launched: bool,
        runner_process_id: u32,
        target_process_id: u32,
        runner_account_sid: String,
        restricted_token_flags: u32,
        restricting_sids_sha256: String,
        private_desktop_used: bool,
        private_desktop_name: Option<String>,
        job_limit_flags: u32,
        pipe_client_pid_verified: bool,
        target_token_reverified: bool,
        atomic_job_membership_reverified: bool,
        job_allows_breakaway: bool,
        null_device_acl_applied: bool,
        #[serde(
            default,
            deserialize_with = "deserialize_optional_non_null",
            skip_serializing_if = "Option::is_none"
        )]
        terminal_session: Option<TerminalSession>,
        #[serde(
            default,
            deserialize_with = "deserialize_optional_non_null",
            skip_serializing_if = "Option::is_none"
        )]
        managed_network_proxy: Option<ManagedNetworkProxyExecutionEvidence>,
    },
    #[serde(rename = "codex_native_windows_unelevated")]
    HbsNativeWindowsUnelevated {
        schema_version: u32,
        policy_sha256: String,
        network_access: String,
        filesystem_enforcement: String,
        network_enforcement: String,
        process_tree_enforcement: String,
        runtime_acl_policy_applied: bool,
        null_device_acl_applied: bool,
        target_process_id: u32,
        current_user_sid: String,
        restricted_token_flags: u32,
        restricting_sids_sha256: String,
        private_desktop_used: bool,
        private_desktop_name: Option<String>,
        job_limit_flags: u32,
        target_token_reverified: bool,
        atomic_job_membership_reverified: bool,
        job_allows_breakaway: bool,
        environment_offline_controls_applied: bool,
        #[serde(
            default,
            deserialize_with = "deserialize_optional_non_null",
            skip_serializing_if = "Option::is_none"
        )]
        terminal_session: Option<TerminalSession>,
    },
}

pub fn normalize_sandbox_launch(
    wire: SandboxLaunchWire,
) -> Result<SandboxLaunch, SandboxContractError> {
    match wire {
        SandboxLaunchWire::HostProcessContainment { schema_version } => {
            ensure(schema_version == 1)?;
            Ok(SandboxLaunch::HostProcessContainment)
        }
        SandboxLaunchWire::ExplicitHostFullAccess {
            schema_version,
            policy_sha256,
        } => {
            ensure(schema_version == 1 && is_policy_sha256(&policy_sha256))?;
            Ok(SandboxLaunch::ExplicitHostFullAccess { policy_sha256 })
        }
        SandboxLaunchWire::HbsNativeWindowsElevated {
            schema_version,
            policy_json,
            policy_sha256,
            state_root,
            owner_account,
            runner_path,
            expected_runner_identity,
            setup_path,
            expected_setup_identity,
            use_private_desktop,
            offline_proxy_settings,
        } => {
            ensure(
                schema_version == 2
                    && valid_policy_json(&policy_json)
                    && is_policy_sha256(&policy_sha256)
                    && is_safe_windows_absolute_path(&state_root)
                    && !owner_account.trim().is_empty()
                    && owner_account.len() <= 256
                    && !contains_nul(&owner_account)
                    && !owner_account.contains('/')
                    && is_safe_windows_absolute_path(&runner_path)
                    && valid_expected_executable_identity(&expected_runner_identity)
                    && is_safe_windows_absolute_path(&setup_path)
                    && valid_expected_executable_identity(&expected_setup_identity)
                    && valid_protected_runner_path(
                        &state_root,
                        &runner_path,
                        &expected_runner_identity.sha256,
                    )
                    && valid_setup_path_for_current_broker(&setup_path)
                    && validate_offline_proxy_settings(&offline_proxy_settings),
            )?;
            Ok(SandboxLaunch::HbsNativeWindowsElevated {
                policy_json,
                policy_sha256,
                state_root,
                owner_account,
                runner_path,
                expected_runner_identity,
                setup_path,
                expected_setup_identity,
                use_private_desktop,
                offline_proxy_settings,
            })
        }
        SandboxLaunchWire::HbsNativeWindowsUnelevated {
            schema_version,
            policy_json,
            policy_sha256,
            use_private_desktop,
        } => {
            ensure(
                schema_version == 1
                    && valid_policy_json(&policy_json)
                    && is_policy_sha256(&policy_sha256),
            )?;
            Ok(SandboxLaunch::HbsNativeWindowsUnelevated {
                policy_json,
                policy_sha256,
                use_private_desktop,
            })
        }
    }
}

pub fn is_valid_sandbox_execution_evidence(evidence: &SandboxExecutionEvidence) -> bool {
    match evidence {
        SandboxExecutionEvidence::ExplicitHostFullAccess {
            schema_version,
            policy_sha256,
            filesystem_enforcement,
            network_enforcement,
            process_tree_enforcement,
            job_limit_flags,
            atomic_job_membership_reverified,
            terminal_session,
        } => {
            valid_full_access_terminal_evidence(*schema_version, terminal_session.as_ref())
                && is_policy_sha256(policy_sha256)
                && filesystem_enforcement == "not_enforced"
                && network_enforcement == "not_enforced"
                && process_tree_enforcement == "atomic_job_assignment"
                && *job_limit_flags == SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS
                && *atomic_job_membership_reverified
        }
        SandboxExecutionEvidence::HbsNativeWindowsElevated {
            schema_version,
            policy_sha256,
            network_access,
            filesystem_enforcement,
            network_enforcement,
            process_tree_enforcement,
            setup_deep_readiness_verified,
            runtime_acl_policy_applied,
            setup_was_launched: _,
            runner_process_id,
            target_process_id,
            runner_account_sid,
            restricted_token_flags,
            restricting_sids_sha256,
            private_desktop_used,
            private_desktop_name,
            job_limit_flags,
            pipe_client_pid_verified,
            target_token_reverified,
            atomic_job_membership_reverified,
            job_allows_breakaway,
            null_device_acl_applied: _,
            terminal_session,
            managed_network_proxy,
        } => {
            let network_matches = match (
                network_access.as_str(),
                network_enforcement.as_str(),
                managed_network_proxy.as_ref(),
            ) {
                ("restricted", "windows_firewall_offline_account", None)
                | ("enabled", "online_account", None) => true,
                ("enabled", "managed_proxy_offline_account", Some(managed_network_proxy)) => {
                    is_valid_managed_network_proxy_execution_evidence(managed_network_proxy)
                }
                _ => false,
            };
            valid_restricted_job_evidence(
                *schema_version,
                *job_limit_flags,
                *job_allows_breakaway,
                terminal_session.as_ref(),
            ) && is_policy_sha256(policy_sha256)
                && network_matches
                && filesystem_enforcement == "acl_and_write_restricted_token"
                && process_tree_enforcement == "atomic_job_assignment"
                && *setup_deep_readiness_verified
                && *runtime_acl_policy_applied
                && *runner_process_id != 0
                && *target_process_id != 0
                && runner_process_id != target_process_id
                && is_canonical_windows_sid(runner_account_sid)
                && *restricted_token_flags == 0x0000_000d
                && is_policy_sha256(restricting_sids_sha256)
                && is_valid_private_desktop_evidence(
                    *private_desktop_used,
                    private_desktop_name.as_deref(),
                )
                && *pipe_client_pid_verified
                && *target_token_reverified
                && *atomic_job_membership_reverified
        }
        SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            schema_version,
            policy_sha256,
            network_access,
            filesystem_enforcement,
            network_enforcement,
            process_tree_enforcement,
            runtime_acl_policy_applied,
            null_device_acl_applied: _,
            target_process_id,
            current_user_sid,
            restricted_token_flags,
            restricting_sids_sha256,
            private_desktop_used,
            private_desktop_name,
            job_limit_flags,
            target_token_reverified,
            atomic_job_membership_reverified,
            job_allows_breakaway,
            environment_offline_controls_applied,
            terminal_session,
        } => {
            let network_matches = matches!(
                (
                    network_access.as_str(),
                    network_enforcement.as_str(),
                    environment_offline_controls_applied,
                ),
                ("restricted", "environment_offline_controls", true)
                    | ("enabled", "enabled", false)
            );
            valid_restricted_job_evidence(
                *schema_version,
                *job_limit_flags,
                *job_allows_breakaway,
                terminal_session.as_ref(),
            ) && is_policy_sha256(policy_sha256)
                && network_matches
                && filesystem_enforcement == "capability_acl_and_write_restricted_token"
                && process_tree_enforcement == "atomic_job_assignment"
                && *runtime_acl_policy_applied
                && *target_process_id != 0
                && is_canonical_windows_sid(current_user_sid)
                && *restricted_token_flags == 0x0000_000d
                && is_policy_sha256(restricting_sids_sha256)
                && is_valid_private_desktop_evidence(
                    *private_desktop_used,
                    private_desktop_name.as_deref(),
                )
                && *target_token_reverified
                && *atomic_job_membership_reverified
        }
    }
}

fn valid_restricted_job_evidence(
    schema_version: u32,
    job_limit_flags: u32,
    job_allows_breakaway: bool,
    terminal_session: Option<&TerminalSession>,
) -> bool {
    match schema_version {
        1 => {
            job_limit_flags == SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS
                && !job_allows_breakaway
                && terminal_session.is_none()
        }
        PRE_TERMINAL_RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION => {
            job_limit_flags == RESTRICTED_SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS
                && job_allows_breakaway
                && terminal_session.is_none()
        }
        RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION => {
            job_limit_flags == RESTRICTED_SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS
                && job_allows_breakaway
                && valid_terminal_session(terminal_session)
        }
        _ => false,
    }
}

fn valid_full_access_terminal_evidence(
    schema_version: u32,
    terminal_session: Option<&TerminalSession>,
) -> bool {
    match schema_version {
        1 => terminal_session.is_none(),
        FULL_ACCESS_SANDBOX_EVIDENCE_SCHEMA_VERSION => valid_terminal_session(terminal_session),
        _ => false,
    }
}

fn valid_terminal_session(terminal_session: Option<&TerminalSession>) -> bool {
    terminal_session.is_some_and(|terminal_session| terminal_session.validate().is_ok())
}

pub fn sandbox_evidence_matches_launch(
    launch: &SandboxLaunch,
    target_process_spawn_state: &str,
    evidence: Option<&SandboxExecutionEvidence>,
) -> bool {
    if target_process_spawn_state == "not_started" {
        return evidence.is_none();
    }
    if !matches!(target_process_spawn_state, "started" | "unknown") {
        return false;
    }
    if target_process_spawn_state == "unknown"
        && evidence.is_none()
        && matches!(
            launch,
            SandboxLaunch::HbsNativeWindowsElevated { .. }
                | SandboxLaunch::HbsNativeWindowsUnelevated { .. }
        )
    {
        // An elevated/unelevated runner may have resumed the target after
        // Commit while its authenticated Started frame was lost. In that
        // startup window the broker must preserve unknown truth even though
        // it cannot yet bind the post-start sandbox evidence. A confirmed
        // started target still requires the exact evidence below.
        return true;
    }
    match (launch, evidence) {
        (SandboxLaunch::HostProcessContainment, None) => true,
        (
            SandboxLaunch::ExplicitHostFullAccess { policy_sha256 },
            Some(evidence @ SandboxExecutionEvidence::ExplicitHostFullAccess { .. }),
        ) => evidence_policy_matches(evidence, policy_sha256),
        (
            SandboxLaunch::HbsNativeWindowsElevated {
                policy_sha256,
                use_private_desktop,
                ..
            },
            Some(
                evidence @ SandboxExecutionEvidence::HbsNativeWindowsElevated {
                    private_desktop_used,
                    managed_network_proxy: evidence_managed_network_proxy,
                    ..
                },
            ),
        ) => {
            evidence_policy_matches(evidence, policy_sha256)
                && private_desktop_used == use_private_desktop
                && evidence_managed_network_proxy.is_none()
        }
        (
            SandboxLaunch::HbsNativeWindowsUnelevated {
                policy_sha256,
                use_private_desktop,
                ..
            },
            Some(
                evidence @ SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
                    private_desktop_used,
                    ..
                },
            ),
        ) => {
            evidence_policy_matches(evidence, policy_sha256)
                && private_desktop_used == use_private_desktop
        }
        _ => false,
    }
}

fn evidence_policy_matches(evidence: &SandboxExecutionEvidence, expected: &str) -> bool {
    if !is_valid_sandbox_execution_evidence(evidence) {
        return false;
    }
    match evidence {
        SandboxExecutionEvidence::ExplicitHostFullAccess { policy_sha256, .. }
        | SandboxExecutionEvidence::HbsNativeWindowsElevated { policy_sha256, .. }
        | SandboxExecutionEvidence::HbsNativeWindowsUnelevated { policy_sha256, .. } => {
            policy_sha256 == expected
        }
    }
}

fn valid_policy_json(value: &str) -> bool {
    !value.is_empty() && !contains_nul(value)
}

pub fn validate_offline_proxy_settings(settings: &OfflineProxySettings) -> bool {
    settings.proxy_ports.iter().all(|port| *port != 0)
        && settings
            .proxy_ports
            .windows(2)
            .all(|pair| pair[0] < pair[1])
}

pub fn offline_proxy_settings_from_environment(
    environment: &BTreeMap<String, String>,
    uses_offline_identity: bool,
) -> OfflineProxySettings {
    if !uses_offline_identity {
        return OfflineProxySettings {
            proxy_ports: Vec::new(),
            allow_local_binding: false,
        };
    }
    let mut ports = BTreeSet::new();
    for key in PROXY_ENVIRONMENT_KEYS {
        if let Some(value) = environment.get(*key) {
            if let Some(port) = loopback_proxy_port_from_url(value) {
                ports.insert(port);
            }
        }
    }
    if let Some(value) = environment.get(WINDOWS_SANDBOX_PROXY_PORTS_ENVIRONMENT_KEY) {
        ports.extend(
            value
                .split(',')
                .filter_map(|port| port.trim().parse::<u16>().ok())
                .filter(|port| *port != 0),
        );
    }
    OfflineProxySettings {
        proxy_ports: ports.into_iter().collect(),
        allow_local_binding: environment
            .get(ALLOW_LOCAL_BINDING_ENVIRONMENT_KEY)
            .is_some_and(|value| value == "1"),
    }
}

fn loopback_proxy_port_from_url(value: &str) -> Option<u16> {
    let authority = value.trim().split_once("://")?.1.split('/').next()?;
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    if let Some(host) = host_port.strip_prefix('[') {
        let (host, rest) = host.split_once(']')?;
        if host != "::1" {
            return None;
        }
        let port = rest.strip_prefix(':')?.parse::<u16>().ok()?;
        return (port != 0).then_some(port);
    }
    let (host, port) = host_port.rsplit_once(':')?;
    if !(host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1") {
        return None;
    }
    let port = port.parse::<u16>().ok()?;
    (port != 0).then_some(port)
}

fn is_valid_managed_network_proxy_execution_evidence(
    evidence: &ManagedNetworkProxyExecutionEvidence,
) -> bool {
    valid_proxy_ports(&evidence.proxy_ports)
        && is_policy_sha256(&evidence.restricting_sid_sha256)
        && is_policy_sha256(&evidence.config_sha256)
        && evidence.restricting_sid_in_token
}

fn valid_proxy_ports(ports: &[u16]) -> bool {
    (1..=2).contains(&ports.len())
        && ports.iter().all(|port| *port != 0)
        && ports.windows(2).all(|pair| pair[0] < pair[1])
}

fn deserialize_optional_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

fn valid_expected_executable_identity(identity: &ExpectedExecutableIdentity) -> bool {
    valid_hex(&identity.volume_serial_number, 16)
        && identity.volume_serial_number != "0000000000000000"
        && valid_hex(&identity.file_id, 32)
        && identity.file_id != "00000000000000000000000000000000"
        && identity.link_count == 1
        && valid_hex(&identity.sha256, 64)
        && (2..=MAX_SANDBOX_HELPER_IDENTITY_BYTES).contains(&identity.byte_length)
}

fn is_policy_sha256(value: &str) -> bool {
    value
        .strip_prefix("sha256:")
        .is_some_and(|digest| valid_hex(digest, 64))
}

fn valid_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn is_canonical_windows_sid(value: &str) -> bool {
    if value.len() < 7 || value.len() > 184 || !value.starts_with("S-1-") {
        return false;
    }
    let mut parts = value.split('-');
    if parts.next() != Some("S") || parts.next() != Some("1") {
        return false;
    }
    let numeric = parts.collect::<Vec<_>>();
    (2..=15).contains(&numeric.len())
        && numeric.iter().all(|part| {
            !part.is_empty() && part.len() <= 20 && part.as_bytes().iter().all(u8::is_ascii_digit)
        })
}

fn is_private_sandbox_desktop_name(value: &str) -> bool {
    value
        .strip_prefix("HBSSandboxDesktop-")
        .is_some_and(|nonce| valid_hex(nonce, 32))
}

fn is_valid_private_desktop_evidence(used: bool, name: Option<&str>) -> bool {
    match (used, name) {
        (true, Some(name)) => is_private_sandbox_desktop_name(name),
        (false, None) => true,
        _ => false,
    }
}

fn contains_nul(value: &str) -> bool {
    value.as_bytes().contains(&0)
}

fn valid_protected_runner_path(state_root: &str, runner_path: &str, runner_sha256: &str) -> bool {
    if !valid_hex(runner_sha256, 64)
        || !valid_state_root_for_current_owner(state_root)
        || !is_unambiguous_windows_authority_path(runner_path)
        || windows_file_name(runner_path) != Some(PROTECTED_RUNNER_FILE_NAME)
    {
        return false;
    }
    let Some(state_parent) = windows_parent(state_root) else {
        return false;
    };
    let Some(version_root) = windows_parent(runner_path) else {
        return false;
    };
    // The digest component is deliberately case-sensitive even though Windows
    // path lookup is not. HBS publishes only the canonical lowercase SHA-256
    // directory, so accepting a case alias would weaken the wire identity.
    if windows_file_name(version_root) != Some(runner_sha256) {
        return false;
    }
    let Some(bin_root) = windows_parent(version_root) else {
        return false;
    };
    if windows_file_name(bin_root) != Some(PROTECTED_RUNNER_BIN_DIRECTORY_NAME) {
        return false;
    }
    windows_parent(bin_root).is_some_and(|candidate| {
        windows_path_key_str(candidate) == windows_path_key_str(state_parent)
    })
}

fn valid_state_root_for_current_owner(state_root: &str) -> bool {
    if !is_unambiguous_windows_authority_path(state_root) {
        return false;
    }
    let Some(local_app_data) = current_owner_local_app_data() else {
        return false;
    };
    let expected = local_app_data.join("HongBaoShu").join("windows-sandbox");
    expected.to_str().is_some_and(|expected| {
        is_unambiguous_windows_authority_path(expected)
            && windows_path_key_str(state_root) == windows_path_key_str(expected)
    })
}

fn current_owner_local_app_data() -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{
        FOLDERID_LocalAppData, SHGetKnownFolderPath, KF_FLAG_DEFAULT,
    };

    let flags = u32::try_from(KF_FLAG_DEFAULT).ok()?;
    let mut path_ptr = null_mut::<u16>();
    // SHGetKnownFolderPath returns a CoTaskMem allocation owned by this call.
    let result =
        unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, flags, null_mut(), &mut path_ptr) };
    if result != 0 {
        if !path_ptr.is_null() {
            unsafe { CoTaskMemFree(path_ptr.cast()) };
        }
        return None;
    }
    if path_ptr.is_null() {
        return None;
    }
    let path = unsafe {
        let mut length = 0_usize;
        while *path_ptr.add(length) != 0 {
            length += 1;
        }
        let wide = std::slice::from_raw_parts(path_ptr, length);
        let path = PathBuf::from(OsString::from_wide(wide));
        CoTaskMemFree(path_ptr.cast());
        path
    };
    Some(path)
}

fn valid_setup_path_for_current_broker(setup_path: &str) -> bool {
    if !is_unambiguous_windows_authority_path(setup_path)
        || windows_file_name(setup_path) != Some(WINDOWS_SANDBOX_SETUP_FILE_NAME)
    {
        return false;
    }
    let Some(setup_parent) = windows_parent(setup_path) else {
        return false;
    };
    std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .is_some_and(|broker_parent| {
            windows_path_key(&broker_parent) == windows_path_key_str(setup_parent)
        })
}

/// Authority-bearing executable paths must have a single unambiguous Win32
/// spelling. Runtime handle pinning separately rejects reparse points and
/// identity changes; this lexical gate removes aliases before any open occurs.
fn is_unambiguous_windows_authority_path(value: &str) -> bool {
    if !is_safe_windows_absolute_path(value) || value.contains('/') || value.ends_with('\\') {
        return false;
    }
    let tail = if value.starts_with(r"\\") {
        &value[2..]
    } else {
        &value[3..]
    };
    if tail.is_empty() || tail.contains(r"\\") {
        return false;
    }
    let components = tail.split('\\').collect::<Vec<_>>();
    let minimum_components = if value.starts_with(r"\\") { 3 } else { 1 };
    components.len() >= minimum_components
        && components.iter().all(|component| {
            !component.is_empty()
                && !component.ends_with([' ', '.'])
                && !component.contains('~')
                && !is_reserved_dos_component(component)
        })
}

fn is_reserved_dos_component(component: &str) -> bool {
    let stem = component
        .split_once('.')
        .map_or(component, |(stem, _)| stem)
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|suffix| suffix.len() == 1 && matches!(suffix.as_bytes()[0], b'1'..=b'9'))
}

fn windows_parent(value: &str) -> Option<&str> {
    let separator = value.rfind('\\')?;
    if separator + 1 >= value.len() {
        return None;
    }
    if separator == 2 && value.as_bytes().get(1) == Some(&b':') {
        Some(&value[..=separator])
    } else {
        let parent = &value[..separator];
        (!parent.is_empty()).then_some(parent)
    }
}

fn windows_file_name(value: &str) -> Option<&str> {
    value
        .rsplit_once('\\')
        .map(|(_, name)| name)
        .filter(|name| !name.is_empty())
}

fn windows_path_key(path: &Path) -> String {
    windows_path_key_str(&path.to_string_lossy())
}

fn windows_path_key_str(value: &str) -> String {
    let normalized = value.replace('/', "\\");
    let normalized = if normalized
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
    {
        format!(r"\\{}", &normalized[8..])
    } else if normalized
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\"))
    {
        normalized[4..].to_string()
    } else {
        normalized
    };
    normalized.trim_end_matches('\\').to_ascii_lowercase()
}

fn ensure(condition: bool) -> Result<(), SandboxContractError> {
    condition.then_some(()).ok_or(SandboxContractError {
        reason_code: "runtime_command_broker_bootstrap_invalid",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hash() -> String {
        format!("sha256:{}", "a".repeat(64))
    }

    fn executable_identity() -> ExpectedExecutableIdentity {
        ExpectedExecutableIdentity {
            volume_serial_number: "1".repeat(16),
            file_id: "2".repeat(32),
            link_count: 1,
            sha256: "a".repeat(64),
            byte_length: 2,
        }
    }

    fn managed_network_proxy_evidence() -> ManagedNetworkProxyExecutionEvidence {
        ManagedNetworkProxyExecutionEvidence {
            proxy_ports: vec![3128, 8081],
            restricting_sid_sha256: format!("sha256:{}", "a".repeat(64)),
            allow_local_binding: false,
            config_sha256: format!("sha256:{}", "b".repeat(64)),
            restricting_sid_in_token: true,
        }
    }

    fn default_terminal_session() -> TerminalSession {
        TerminalSession::Pipes { stdin_open: false }
    }

    fn elevated_launch_wire(
        state_root: &str,
        runner_path: &str,
        setup_path: &str,
    ) -> SandboxLaunchWire {
        SandboxLaunchWire::HbsNativeWindowsElevated {
            schema_version: 2,
            policy_json: "{}".to_string(),
            policy_sha256: hash(),
            state_root: state_root.to_string(),
            owner_account: "owner".to_string(),
            runner_path: runner_path.to_string(),
            expected_runner_identity: executable_identity(),
            setup_path: setup_path.to_string(),
            expected_setup_identity: executable_identity(),
            use_private_desktop: true,
            offline_proxy_settings: OfflineProxySettings {
                proxy_ports: Vec::new(),
                allow_local_binding: false,
            },
        }
    }

    fn protected_runner_path(state_root: &str) -> String {
        Path::new(state_root)
            .parent()
            .expect("test state parent")
            .join("windows-sandbox-bin")
            .join("a".repeat(64))
            .join("hbs-runtime-command-runner.exe")
            .to_string_lossy()
            .into_owned()
    }

    fn trusted_state_root() -> String {
        current_owner_local_app_data()
            .expect("Windows local app data known folder")
            .join("HongBaoShu")
            .join("windows-sandbox")
            .to_string_lossy()
            .into_owned()
    }

    fn trusted_setup_path() -> String {
        std::env::current_exe()
            .expect("current test executable")
            .parent()
            .expect("current test executable parent")
            .join(WINDOWS_SANDBOX_SETUP_FILE_NAME)
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn offline_proxy_settings_match_codex_loopback_environment_rules() {
        let environment = BTreeMap::from([
            (
                "HTTP_PROXY".to_string(),
                "http://localhost:8080".to_string(),
            ),
            (
                "https_proxy".to_string(),
                "https://user:pass@127.0.0.1:8080/path".to_string(),
            ),
            ("ALL_PROXY".to_string(), "socks5h://[::1]:1081".to_string()),
            (
                "WS_PROXY".to_string(),
                "http://example.com:9000".to_string(),
            ),
            (
                WINDOWS_SANDBOX_PROXY_PORTS_ENVIRONMENT_KEY.to_string(),
                "43129,43128,0,bad,65536".to_string(),
            ),
            (
                ALLOW_LOCAL_BINDING_ENVIRONMENT_KEY.to_string(),
                "1".to_string(),
            ),
        ]);
        assert_eq!(
            offline_proxy_settings_from_environment(&environment, true),
            OfflineProxySettings {
                proxy_ports: vec![1081, 8080, 43128, 43129],
                allow_local_binding: true,
            }
        );
        assert_eq!(
            offline_proxy_settings_from_environment(&environment, false),
            OfflineProxySettings {
                proxy_ports: Vec::new(),
                allow_local_binding: false,
            }
        );
    }

    #[test]
    fn offline_proxy_settings_accept_arbitrary_sorted_ports_and_independent_local_binding() {
        assert!(validate_offline_proxy_settings(&OfflineProxySettings {
            proxy_ports: vec![1081, 8080, 43128, 43129],
            allow_local_binding: false,
        }));
        assert!(validate_offline_proxy_settings(&OfflineProxySettings {
            proxy_ports: Vec::new(),
            allow_local_binding: true,
        }));
        assert!(!validate_offline_proxy_settings(&OfflineProxySettings {
            proxy_ports: vec![8080, 8080],
            allow_local_binding: false,
        }));
        assert!(!validate_offline_proxy_settings(&OfflineProxySettings {
            proxy_ports: vec![8081, 8080],
            allow_local_binding: false,
        }));
    }

    #[test]
    fn elevated_launch_rejects_paired_arbitrary_and_noncanonical_state_roots() {
        let setup_path = trusted_setup_path();
        for arbitrary_state_root in [r"C:\state", r"\\server\share\state"] {
            assert!(
                normalize_sandbox_launch(elevated_launch_wire(
                    arbitrary_state_root,
                    &protected_runner_path(arbitrary_state_root),
                    &setup_path,
                ))
                .is_err(),
                "accepted paired arbitrary sandbox root {arbitrary_state_root:?}"
            );
        }
        let long_path_tail = ["nested"; 200].join(r"\");
        for long_state_root in [
            format!(r"C:\{long_path_tail}"),
            format!(r"\\server\share\{long_path_tail}"),
        ] {
            assert!(long_state_root.len() > 1024);
            assert!(normalize_sandbox_launch(elevated_launch_wire(
                &long_state_root,
                &protected_runner_path(&long_state_root),
                &setup_path,
            ))
            .is_err());
        }

        for invalid_state_root in [
            r"C:drive-relative",
            r"C:\state:stream",
            r"\\server\share\state:stream",
            r"\\?\C:\state",
            r"\\.\C:\state",
            r"\\?\UNC\server\share\state",
            r"\\.\pipe\sandbox",
            r"\??\C:\state",
        ] {
            assert!(
                normalize_sandbox_launch(elevated_launch_wire(
                    invalid_state_root,
                    r"C:\HBS\hbs-runtime-command-runner.exe",
                    &setup_path,
                ))
                .is_err(),
                "accepted invalid state root {invalid_state_root:?}"
            );
        }
    }

    #[test]
    fn elevated_launch_binds_the_canonical_protected_runner_and_bundle_setup() {
        let state_root_value = trusted_state_root();
        let state_root = state_root_value.as_str();
        let runner_path = protected_runner_path(state_root);
        let setup_path = trusted_setup_path();
        let normalized =
            normalize_sandbox_launch(elevated_launch_wire(state_root, &runner_path, &setup_path))
                .expect("canonical TypeScript launch shape");
        let SandboxLaunch::HbsNativeWindowsElevated {
            runner_path: observed_runner_path,
            expected_runner_identity,
            setup_path: observed_setup_path,
            ..
        } = normalized
        else {
            unreachable!()
        };
        assert_eq!(observed_runner_path, runner_path);
        assert_eq!(expected_runner_identity.sha256, "a".repeat(64));
        assert_eq!(observed_setup_path, setup_path);

        let digest = "a".repeat(64);
        let bin_root = Path::new(state_root)
            .parent()
            .expect("state parent")
            .join(PROTECTED_RUNNER_BIN_DIRECTORY_NAME);
        let invalid_runners = [
            Path::new(state_root)
                .parent()
                .expect("state parent")
                .join("build")
                .join(PROTECTED_RUNNER_FILE_NAME),
            bin_root
                .join(digest.to_ascii_uppercase())
                .join(PROTECTED_RUNNER_FILE_NAME),
            bin_root
                .join(&digest)
                .join("HBS-runtime-command-runner.exe"),
            bin_root
                .join(&digest)
                .join("not-hbs-runtime-command-runner.exe"),
            bin_root
                .join(format!("{digest}-suffix"))
                .join(PROTECTED_RUNNER_FILE_NAME),
        ];
        for invalid_runner in invalid_runners {
            assert!(
                normalize_sandbox_launch(elevated_launch_wire(
                    state_root,
                    &invalid_runner.to_string_lossy(),
                    &setup_path,
                ))
                .is_err(),
                "accepted arbitrary protected runner path {invalid_runner:?}"
            );
        }

        for invalid_runner in [
            format!("{} ", runner_path),
            runner_path.replace("HongBaoShu", "HONGBA~1"),
            runner_path.replace('\\', "/"),
        ] {
            assert!(
                normalize_sandbox_launch(elevated_launch_wire(
                    state_root,
                    &invalid_runner,
                    &setup_path,
                ))
                .is_err(),
                "accepted ambiguous protected runner path {invalid_runner:?}"
            );
        }

        let setup_parent = Path::new(&setup_path).parent().expect("setup parent");
        for invalid_setup in [
            setup_parent
                .join("untrusted")
                .join(WINDOWS_SANDBOX_SETUP_FILE_NAME),
            setup_parent.join("not-hbs-windows-sandbox-setup.exe"),
            Path::new(&runner_path)
                .parent()
                .expect("runner parent")
                .join(WINDOWS_SANDBOX_SETUP_FILE_NAME),
        ] {
            assert!(
                normalize_sandbox_launch(elevated_launch_wire(
                    state_root,
                    &runner_path,
                    &invalid_setup.to_string_lossy(),
                ))
                .is_err(),
                "accepted setup helper outside the current broker bundle {invalid_setup:?}"
            );
        }
        for ambiguous_setup in [
            format!("{setup_path} "),
            setup_path.replace(
                WINDOWS_SANDBOX_SETUP_FILE_NAME,
                "HBS-windows-sandbox-setup.exe",
            ),
            setup_parent
                .join(".")
                .join(WINDOWS_SANDBOX_SETUP_FILE_NAME)
                .to_string_lossy()
                .into_owned(),
        ] {
            assert!(
                normalize_sandbox_launch(elevated_launch_wire(
                    state_root,
                    &runner_path,
                    &ambiguous_setup,
                ))
                .is_err(),
                "accepted ambiguous setup helper path {ambiguous_setup:?}"
            );
        }

        let mut mismatched_digest = elevated_launch_wire(state_root, &runner_path, &setup_path);
        let SandboxLaunchWire::HbsNativeWindowsElevated {
            expected_runner_identity,
            ..
        } = &mut mismatched_digest
        else {
            unreachable!()
        };
        expected_runner_identity.sha256 = "b".repeat(64);
        assert!(normalize_sandbox_launch(mismatched_digest).is_err());

        for runner_links in [0, 2] {
            let mut ambiguous_identity =
                elevated_launch_wire(state_root, &runner_path, &setup_path);
            let SandboxLaunchWire::HbsNativeWindowsElevated {
                expected_runner_identity,
                ..
            } = &mut ambiguous_identity
            else {
                unreachable!()
            };
            expected_runner_identity.link_count = runner_links;
            assert!(normalize_sandbox_launch(ambiguous_identity).is_err());
        }

        for byte_length in [0, 1, MAX_SANDBOX_HELPER_IDENTITY_BYTES + 1] {
            let mut invalid_identity = elevated_launch_wire(state_root, &runner_path, &setup_path);
            let SandboxLaunchWire::HbsNativeWindowsElevated {
                expected_runner_identity,
                ..
            } = &mut invalid_identity
            else {
                unreachable!()
            };
            expected_runner_identity.byte_length = byte_length;
            assert!(normalize_sandbox_launch(invalid_identity).is_err());
        }

        let mut ambiguous_setup_identity =
            elevated_launch_wire(state_root, &runner_path, &setup_path);
        let SandboxLaunchWire::HbsNativeWindowsElevated {
            expected_setup_identity,
            ..
        } = &mut ambiguous_setup_identity
        else {
            unreachable!()
        };
        expected_setup_identity.link_count = 2;
        assert!(normalize_sandbox_launch(ambiguous_setup_identity).is_err());
    }

    fn unelevated_evidence(network: &str) -> SandboxExecutionEvidence {
        let restricted = network == "restricted";
        SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            schema_version: RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION,
            policy_sha256: hash(),
            network_access: network.to_string(),
            filesystem_enforcement: "capability_acl_and_write_restricted_token".to_string(),
            network_enforcement: if restricted {
                "environment_offline_controls"
            } else {
                "enabled"
            }
            .to_string(),
            process_tree_enforcement: "atomic_job_assignment".to_string(),
            runtime_acl_policy_applied: true,
            null_device_acl_applied: true,
            target_process_id: 42,
            current_user_sid: "S-1-5-21-1-2-3-1001".to_string(),
            restricted_token_flags: 0x0000_000d,
            restricting_sids_sha256: hash(),
            private_desktop_used: true,
            private_desktop_name: Some(format!("HBSSandboxDesktop-{}", "a".repeat(32))),
            job_limit_flags: RESTRICTED_SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS,
            target_token_reverified: true,
            atomic_job_membership_reverified: true,
            job_allows_breakaway: true,
            environment_offline_controls_applied: restricted,
            terminal_session: Some(default_terminal_session()),
        }
    }

    fn legacy_unelevated_evidence(network: &str) -> SandboxExecutionEvidence {
        let mut evidence = unelevated_evidence(network);
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            schema_version,
            job_limit_flags,
            job_allows_breakaway,
            terminal_session,
            ..
        } = &mut evidence
        else {
            unreachable!()
        };
        *schema_version = 1;
        *job_limit_flags = SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS;
        *job_allows_breakaway = false;
        *terminal_session = None;
        evidence
    }

    fn pre_terminal_unelevated_evidence(network: &str) -> SandboxExecutionEvidence {
        let mut evidence = unelevated_evidence(network);
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            schema_version,
            terminal_session,
            ..
        } = &mut evidence
        else {
            unreachable!()
        };
        *schema_version = PRE_TERMINAL_RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION;
        *terminal_session = None;
        evidence
    }

    fn elevated_evidence() -> SandboxExecutionEvidence {
        SandboxExecutionEvidence::HbsNativeWindowsElevated {
            schema_version: RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION,
            policy_sha256: hash(),
            network_access: "restricted".to_string(),
            filesystem_enforcement: "acl_and_write_restricted_token".to_string(),
            network_enforcement: "windows_firewall_offline_account".to_string(),
            process_tree_enforcement: "atomic_job_assignment".to_string(),
            setup_deep_readiness_verified: true,
            runtime_acl_policy_applied: true,
            setup_was_launched: false,
            runner_process_id: 41,
            target_process_id: 42,
            runner_account_sid: "S-1-5-21-1-2-3-1002".to_string(),
            restricted_token_flags: 0x0000_000d,
            restricting_sids_sha256: hash(),
            private_desktop_used: true,
            private_desktop_name: Some(format!("HBSSandboxDesktop-{}", "b".repeat(32))),
            job_limit_flags: RESTRICTED_SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS,
            pipe_client_pid_verified: true,
            target_token_reverified: true,
            atomic_job_membership_reverified: true,
            job_allows_breakaway: true,
            null_device_acl_applied: true,
            terminal_session: Some(default_terminal_session()),
            managed_network_proxy: None,
        }
    }

    fn managed_elevated_evidence() -> SandboxExecutionEvidence {
        let mut evidence = elevated_evidence();
        let SandboxExecutionEvidence::HbsNativeWindowsElevated {
            network_access,
            network_enforcement,
            managed_network_proxy,
            ..
        } = &mut evidence
        else {
            unreachable!()
        };
        *network_access = "enabled".to_string();
        *network_enforcement = "managed_proxy_offline_account".to_string();
        *managed_network_proxy = Some(managed_network_proxy_evidence());
        evidence
    }

    #[test]
    fn retired_proxy_launch_field_is_rejected() {
        let error = serde_json::from_str::<SandboxLaunchWire>(
            r#"{"type":"codex_native_windows_elevated","schemaVersion":2,"managedNetworkProxy":{}}"#,
        )
        .expect_err("retired launch authority must not be accepted");
        assert!(error
            .to_string()
            .contains("unknown field `managedNetworkProxy`"));
    }

    #[test]
    fn legacy_proxy_receipts_remain_readable_but_cannot_authorize_a_new_launch() {
        let evidence = managed_elevated_evidence();
        assert!(is_valid_sandbox_execution_evidence(&evidence));
        let bytes = serde_json::to_vec(&evidence).expect("serialize legacy receipt");
        let restored: SandboxExecutionEvidence =
            serde_json::from_slice(&bytes).expect("read receipt");
        assert_eq!(restored, evidence);
        let state_root = trusted_state_root();
        let launch = normalize_sandbox_launch(elevated_launch_wire(
            &state_root,
            &protected_runner_path(&state_root),
            &trusted_setup_path(),
        ))
        .expect("ordinary launch");
        assert!(!sandbox_evidence_matches_launch(
            &launch,
            "started",
            Some(&restored)
        ));
    }

    fn legacy_elevated_evidence() -> SandboxExecutionEvidence {
        let mut evidence = elevated_evidence();
        let SandboxExecutionEvidence::HbsNativeWindowsElevated {
            schema_version,
            job_limit_flags,
            job_allows_breakaway,
            terminal_session,
            ..
        } = &mut evidence
        else {
            unreachable!()
        };
        *schema_version = 1;
        *job_limit_flags = SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS;
        *job_allows_breakaway = false;
        *terminal_session = None;
        evidence
    }

    fn pre_terminal_elevated_evidence() -> SandboxExecutionEvidence {
        let mut evidence = elevated_evidence();
        let SandboxExecutionEvidence::HbsNativeWindowsElevated {
            schema_version,
            terminal_session,
            ..
        } = &mut evidence
        else {
            unreachable!()
        };
        *schema_version = PRE_TERMINAL_RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION;
        *terminal_session = None;
        evidence
    }

    fn full_access_evidence() -> SandboxExecutionEvidence {
        SandboxExecutionEvidence::ExplicitHostFullAccess {
            schema_version: FULL_ACCESS_SANDBOX_EVIDENCE_SCHEMA_VERSION,
            policy_sha256: hash(),
            filesystem_enforcement: "not_enforced".to_string(),
            network_enforcement: "not_enforced".to_string(),
            process_tree_enforcement: "atomic_job_assignment".to_string(),
            job_limit_flags: SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS,
            atomic_job_membership_reverified: true,
            terminal_session: Some(default_terminal_session()),
        }
    }

    fn legacy_full_access_evidence() -> SandboxExecutionEvidence {
        let mut evidence = full_access_evidence();
        let SandboxExecutionEvidence::ExplicitHostFullAccess {
            schema_version,
            terminal_session,
            ..
        } = &mut evidence
        else {
            unreachable!()
        };
        *schema_version = 1;
        *terminal_session = None;
        evidence
    }

    #[test]
    fn restricted_evidence_versions_require_the_exact_job_tuple() {
        assert!(is_valid_sandbox_execution_evidence(&unelevated_evidence(
            "restricted"
        )));
        assert!(is_valid_sandbox_execution_evidence(
            &legacy_unelevated_evidence("restricted")
        ));
        assert!(is_valid_sandbox_execution_evidence(
            &pre_terminal_unelevated_evidence("restricted")
        ));
        assert!(is_valid_sandbox_execution_evidence(&elevated_evidence()));
        assert!(is_valid_sandbox_execution_evidence(
            &legacy_elevated_evidence()
        ));
        assert!(is_valid_sandbox_execution_evidence(
            &pre_terminal_elevated_evidence()
        ));

        let mut current_without_breakaway = unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            job_allows_breakaway,
            ..
        } = &mut current_without_breakaway
        else {
            unreachable!()
        };
        *job_allows_breakaway = false;
        assert!(!is_valid_sandbox_execution_evidence(
            &current_without_breakaway
        ));

        let mut current_with_extra_flag = elevated_evidence();
        let SandboxExecutionEvidence::HbsNativeWindowsElevated {
            job_limit_flags, ..
        } = &mut current_with_extra_flag
        else {
            unreachable!()
        };
        *job_limit_flags |= 0x0000_0004;
        assert!(!is_valid_sandbox_execution_evidence(
            &current_with_extra_flag
        ));

        let mut legacy_with_current_tuple = legacy_unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            job_limit_flags,
            job_allows_breakaway,
            ..
        } = &mut legacy_with_current_tuple
        else {
            unreachable!()
        };
        *job_limit_flags = RESTRICTED_SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS;
        *job_allows_breakaway = true;
        assert!(!is_valid_sandbox_execution_evidence(
            &legacy_with_current_tuple
        ));

        let mut unknown_version = unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated { schema_version, .. } =
            &mut unknown_version
        else {
            unreachable!()
        };
        *schema_version = RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION + 1;
        assert!(!is_valid_sandbox_execution_evidence(&unknown_version));
    }

    #[test]
    fn explicit_full_access_versions_bind_terminal_session_exactly() {
        let mut evidence = full_access_evidence();
        assert!(is_valid_sandbox_execution_evidence(&evidence));
        assert!(is_valid_sandbox_execution_evidence(
            &legacy_full_access_evidence()
        ));

        let SandboxExecutionEvidence::ExplicitHostFullAccess {
            schema_version,
            terminal_session,
            ..
        } = &mut evidence
        else {
            unreachable!()
        };
        *schema_version = 1;
        *terminal_session = Some(default_terminal_session());
        assert!(!is_valid_sandbox_execution_evidence(&evidence));

        let mut missing_terminal = full_access_evidence();
        let SandboxExecutionEvidence::ExplicitHostFullAccess {
            terminal_session, ..
        } = &mut missing_terminal
        else {
            unreachable!()
        };
        *terminal_session = None;
        assert!(!is_valid_sandbox_execution_evidence(&missing_terminal));
    }

    #[test]
    fn restricted_terminal_evidence_is_required_only_for_live_v3() {
        let mut missing_terminal = unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            terminal_session, ..
        } = &mut missing_terminal
        else {
            unreachable!()
        };
        *terminal_session = None;
        assert!(!is_valid_sandbox_execution_evidence(&missing_terminal));

        let mut malformed_terminal = elevated_evidence();
        let SandboxExecutionEvidence::HbsNativeWindowsElevated {
            terminal_session, ..
        } = &mut malformed_terminal
        else {
            unreachable!()
        };
        *terminal_session = Some(TerminalSession::Conpty {
            columns: 0,
            rows: 24,
        });
        assert!(!is_valid_sandbox_execution_evidence(&malformed_terminal));

        let mut legacy_with_terminal = pre_terminal_unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            terminal_session, ..
        } = &mut legacy_with_terminal
        else {
            unreachable!()
        };
        *terminal_session = Some(default_terminal_session());
        assert!(!is_valid_sandbox_execution_evidence(&legacy_with_terminal));
    }

    #[test]
    fn terminal_evidence_serde_preserves_legacy_absence_and_rejects_null() {
        let current = serde_json::to_value(unelevated_evidence("restricted"))
            .expect("serialize current evidence");
        assert_eq!(
            current["terminalSession"],
            serde_json::json!({ "type": "pipes", "stdinOpen": false })
        );

        let legacy = serde_json::to_value(pre_terminal_unelevated_evidence("restricted"))
            .expect("serialize legacy evidence");
        assert!(legacy.get("terminalSession").is_none());
        let decoded_legacy: SandboxExecutionEvidence =
            serde_json::from_value(legacy).expect("decode legacy evidence");
        assert!(is_valid_sandbox_execution_evidence(&decoded_legacy));

        let legacy_full_access = serde_json::to_value(legacy_full_access_evidence())
            .expect("serialize legacy full-access evidence");
        assert!(legacy_full_access.get("terminalSession").is_none());
        let decoded_legacy_full_access: SandboxExecutionEvidence =
            serde_json::from_value(legacy_full_access).expect("decode legacy full-access evidence");
        assert!(is_valid_sandbox_execution_evidence(
            &decoded_legacy_full_access
        ));

        let mut present_null = current;
        present_null["terminalSession"] = serde_json::Value::Null;
        assert!(serde_json::from_value::<SandboxExecutionEvidence>(present_null).is_err());
    }

    #[test]
    fn unelevated_network_evidence_is_exact_and_consistent() {
        assert!(is_valid_sandbox_execution_evidence(&unelevated_evidence(
            "restricted"
        )));
        assert!(is_valid_sandbox_execution_evidence(&unelevated_evidence(
            "enabled"
        )));
        let mut invalid = unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            environment_offline_controls_applied,
            ..
        } = &mut invalid
        else {
            unreachable!()
        };
        *environment_offline_controls_applied = false;
        assert!(!is_valid_sandbox_execution_evidence(&invalid));
    }

    #[test]
    fn feature_off_evidence_omits_managed_proxy_field() {
        let serialized = serde_json::to_value(elevated_evidence()).expect("serialize evidence");
        assert!(serialized.get("managedNetworkProxy").is_none());

        let mut present_null = serialized;
        present_null
            .as_object_mut()
            .expect("object")
            .insert("managedNetworkProxy".to_string(), serde_json::Value::Null);
        assert!(serde_json::from_value::<SandboxExecutionEvidence>(present_null).is_err());
    }

    #[test]
    fn evidence_preserves_best_effort_null_acl_result_and_requires_matching_launch_hash() {
        let launch = SandboxLaunch::HbsNativeWindowsUnelevated {
            policy_json: "{}".to_string(),
            policy_sha256: hash(),
            use_private_desktop: true,
        };
        let evidence = unelevated_evidence("restricted");
        assert!(sandbox_evidence_matches_launch(
            &launch,
            "started",
            Some(&evidence)
        ));
        let mut invalid = evidence;
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            null_device_acl_applied,
            ..
        } = &mut invalid
        else {
            unreachable!()
        };
        *null_device_acl_applied = false;
        assert!(sandbox_evidence_matches_launch(
            &launch,
            "started",
            Some(&invalid)
        ));

        let mut elevated = elevated_evidence();
        assert!(is_valid_sandbox_execution_evidence(&elevated));
        let SandboxExecutionEvidence::HbsNativeWindowsElevated {
            null_device_acl_applied,
            ..
        } = &mut elevated
        else {
            unreachable!()
        };
        *null_device_acl_applied = false;
        assert!(is_valid_sandbox_execution_evidence(&elevated));
    }

    #[test]
    fn unelevated_evidence_rejects_bad_kernel_facts_and_cross_variant_binding() {
        let launch = SandboxLaunch::HbsNativeWindowsUnelevated {
            policy_json: "{}".to_string(),
            policy_sha256: hash(),
            use_private_desktop: true,
        };
        let mut invalid_job = unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            job_limit_flags, ..
        } = &mut invalid_job
        else {
            unreachable!()
        };
        *job_limit_flags = SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS;
        assert!(!is_valid_sandbox_execution_evidence(&invalid_job));

        let mut invalid_sid = unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            current_user_sid, ..
        } = &mut invalid_sid
        else {
            unreachable!()
        };
        *current_user_sid = "S-1-5".to_string();
        assert!(!is_valid_sandbox_execution_evidence(&invalid_sid));

        let mut invalid_hash = unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            restricting_sids_sha256,
            ..
        } = &mut invalid_hash
        else {
            unreachable!()
        };
        *restricting_sids_sha256 = "sha256:not-a-digest".to_string();
        assert!(!is_valid_sandbox_execution_evidence(&invalid_hash));

        let elevated = elevated_evidence();
        assert!(!sandbox_evidence_matches_launch(
            &launch,
            "started",
            Some(&elevated)
        ));
        let wrong_hash_launch = SandboxLaunch::HbsNativeWindowsUnelevated {
            policy_json: "{}".to_string(),
            policy_sha256: format!("sha256:{}", "c".repeat(64)),
            use_private_desktop: true,
        };
        assert!(!sandbox_evidence_matches_launch(
            &wrong_hash_launch,
            "started",
            Some(&unelevated_evidence("restricted"))
        ));
    }

    #[test]
    fn unelevated_wire_rejects_unknown_and_managed_proxy_fields() {
        let valid = serde_json::json!({
            "type": "codex_native_windows_unelevated",
            "schemaVersion": 1,
            "policyJson": "{}",
            "policySha256": hash(),
            "usePrivateDesktop": true,
        });
        let wire: SandboxLaunchWire = serde_json::from_value(valid.clone()).expect("strict wire");
        assert!(normalize_sandbox_launch(wire).is_ok());
        let mut invalid = valid.clone();
        invalid
            .as_object_mut()
            .expect("object")
            .insert("stateRoot".to_string(), serde_json::json!(r"C:\state"));
        assert!(serde_json::from_value::<SandboxLaunchWire>(invalid).is_err());

        let mut proxy_enforced = valid;
        proxy_enforced
            .as_object_mut()
            .expect("object")
            .insert("proxyEnforced".to_string(), serde_json::json!(true));
        assert!(serde_json::from_value::<SandboxLaunchWire>(proxy_enforced).is_err());

        let unsupported_proxy_variant = serde_json::json!({
            "type": "codex_native_windows_proxy_enforced",
            "schemaVersion": 1,
            "policyJson": "{}",
            "policySha256": hash(),
        });
        assert!(serde_json::from_value::<SandboxLaunchWire>(unsupported_proxy_variant).is_err());

        let mut evidence =
            serde_json::to_value(unelevated_evidence("restricted")).expect("serialize evidence");
        evidence
            .as_object_mut()
            .expect("object")
            .insert("runnerProcessId".to_string(), serde_json::json!(41));
        assert!(serde_json::from_value::<SandboxExecutionEvidence>(evidence).is_err());
    }

    #[test]
    fn sid_acceptance_matches_the_typescript_contract_bounds() {
        assert!(is_canonical_windows_sid("S-1-5-32"));
        assert!(is_canonical_windows_sid(&format!(
            "S-1-{}",
            (1..=15)
                .map(|value| value.to_string())
                .collect::<Vec<_>>()
                .join("-")
        )));
        assert!(!is_canonical_windows_sid("S-1-5"));
        assert!(!is_canonical_windows_sid(&format!(
            "S-1-{}",
            (1..=16)
                .map(|value| value.to_string())
                .collect::<Vec<_>>()
                .join("-")
        )));
    }

    #[test]
    fn desktop_evidence_is_truthful_and_bound_to_the_launch() {
        let mut evidence = unelevated_evidence("restricted");
        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            private_desktop_used,
            private_desktop_name,
            ..
        } = &mut evidence
        else {
            unreachable!()
        };
        *private_desktop_used = false;
        *private_desktop_name = None;
        assert!(is_valid_sandbox_execution_evidence(&evidence));

        let default_desktop_launch = SandboxLaunch::HbsNativeWindowsUnelevated {
            policy_json: "{}".to_string(),
            policy_sha256: hash(),
            use_private_desktop: false,
        };
        assert!(sandbox_evidence_matches_launch(
            &default_desktop_launch,
            "started",
            Some(&evidence),
        ));

        let private_desktop_launch = SandboxLaunch::HbsNativeWindowsUnelevated {
            policy_json: "{}".to_string(),
            policy_sha256: hash(),
            use_private_desktop: true,
        };
        assert!(!sandbox_evidence_matches_launch(
            &private_desktop_launch,
            "started",
            Some(&evidence),
        ));

        let SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            private_desktop_name,
            ..
        } = &mut evidence
        else {
            unreachable!()
        };
        *private_desktop_name = Some("Default".to_string());
        assert!(!is_valid_sandbox_execution_evidence(&evidence));
    }
}
