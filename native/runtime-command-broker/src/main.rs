// SPDX-License-Identifier: MPL-2.0

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use hbs_runtime_command_broker::windows_sandbox::broker_contract::{
    is_valid_sandbox_execution_evidence, normalize_sandbox_launch, sandbox_evidence_matches_launch,
    SandboxExecutionEvidence, SandboxLaunch, SandboxLaunchWire,
    RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION,
};
#[cfg(test)]
use hbs_runtime_command_broker::windows_sandbox::broker_contract::{
    FULL_ACCESS_SANDBOX_EVIDENCE_SCHEMA_VERSION, RESTRICTED_SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS,
    SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS,
};
use hbs_runtime_command_broker::windows_sandbox::conpty::{TerminalSession, TerminalSize};
use hbs_runtime_command_broker::windows_sandbox::contract::is_runner_failure_stage;
#[cfg(test)]
use hbs_runtime_command_broker::windows_sandbox::contract::SandboxPolicyRootAccess;
use hbs_runtime_command_broker::windows_sandbox::contract::SandboxPolicyRootAuthority;
use hbs_runtime_command_broker::windows_sandbox::sandbox_policy_root_authority::validate_sandbox_policy_root_authorities;
use hbs_runtime_command_broker::windows_sandbox::windows_path::is_safe_windows_absolute_path;
use serde::{Deserialize, Serialize};

const BROKER_SCHEMA_VERSION: u32 = 1;
const BROKER_BOOTSTRAP_SCHEMA_VERSION: u32 = 15;
const BROKER_BOOTSTRAP_MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
const BROKER_VERSION: &str = "hbs-runtime-command-broker 0.1.4-s22";
const RUNTIME_COMMAND_HARD_MAX_TIMEOUT_MS: u64 = 2_147_483_647;
#[cfg(windows)]
const WINDOWS_TIMEOUT_EXIT_CODE: u32 = 128 + 64;
const OUTPUT_READ_CHUNK_BYTES: usize = 4 * 1024;
const OUTPUT_DRAIN_CHUNK_QUANTUM: usize = 64;
const OUTPUT_DRAIN_TIME_QUANTUM: Duration = Duration::from_millis(5);
const OUTBOUND_OUTPUT_CAPACITY: usize = 256;
const OUTBOUND_CRITICAL_CAPACITY: usize = 64;
const OUTPUT_DELIVERY_CONFIRMATION_WINDOW: Duration = Duration::from_secs(30);
// Match Codex's application-facing exec drain window. The lower-level Windows
// stdio bridge has a longer emergency window, but normal command completion
// should not impose a stricter tail-output cutoff than Codex core.
const ROOT_EXIT_OUTPUT_GRACE_WINDOW: Duration = Duration::from_secs(2);
const STDIN_MAX_FRAME_BYTES: usize = 16 * 1024;
const STDIN_MAX_PENDING_BYTES: usize = 8 * STDIN_MAX_FRAME_BYTES;
const STDIN_QUEUE_CAPACITY: usize = 8;
const TERMINATION_CONFIRMATION_WINDOW: Duration = Duration::from_secs(1);

fn is_receipt_only_owner_loss(termination_reason: Option<&str>, lifeline_connected: bool) -> bool {
    !lifeline_connected && termination_reason == Some("runtime_command_foreground_owner_lost")
}
static RECEIPT_TEMP_NONCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct HostClockSnapshot {
    epoch_ms: u64,
    monotonic: Instant,
}

impl HostClockSnapshot {
    fn now() -> Self {
        // Capture monotonic time first so wall-clock sampling latency can only
        // shorten the mapped safety horizon, never extend execution authority.
        let monotonic = Instant::now();
        Self {
            epoch_ms: current_time_ms(),
            monotonic,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
enum CommandLifetime {
    #[default]
    Bounded,
    HostOwned,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BootstrapRequest {
    lifetime: CommandLifetime,
    schema_version: u32,
    execution_id: String,
    command_id: String,
    lease_token: [u8; 32],
    lease_epoch: u64,
    pipe_name: String,
    executable_path: String,
    target_executable_path: String,
    argv: Vec<String>,
    cwd: String,
    sandbox_launch: SandboxLaunch,
    terminal_session: TerminalSession,
    env: BTreeMap<String, String>,
    startup_deadline_at_ms: u64,
    authorization_expires_at_ms: Option<u64>,
    authorization_expires_at_uptime_ms: Option<u64>,
    sandbox_policy_root_authorities: Option<Vec<SandboxPolicyRootAuthority>>,
    foreground_timeout_ms: u64,
    background_lease_ms: u64,
    hard_safety_timeout_ms: u64,
    max_output_bytes: u64,
    receipt_path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OwnershipState {
    ForegroundOwned,
    BackgroundOwned,
    TerminationRequested,
    Settled,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HandoffCommit {
    journal_sequence: u64,
    aggregate_version: u64,
    journal_event_id: String,
    payload_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BrokerState {
    lifetime: CommandLifetime,
    execution_id: String,
    command_id: String,
    lease_token: [u8; 32],
    lease_token_hash: String,
    lease_epoch: u64,
    control_version: u64,
    startup_deadline: Instant,
    startup_deadline_at_ms: u64,
    foreground_timeout_ms: u64,
    background_lease_ms: u64,
    hard_safety_timeout_ms: u64,
    foreground_deadline: Option<Instant>,
    foreground_deadline_at_ms: Option<u64>,
    hard_safety_deadline: Option<Instant>,
    hard_safety_deadline_at_ms: Option<u64>,
    background_lease_deadline: Option<Instant>,
    background_lease_deadline_at_ms: Option<u64>,
    broker_event_sequence: u64,
    target_process_spawn_state: String,
    observation: String,
    ownership: OwnershipState,
    handoff: Option<HandoffCommit>,
    sandbox_evidence: Option<SandboxExecutionEvidence>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum BrokerError {
    InvalidFrame,
    InvalidBootstrap,
    InvalidLeaseToken,
    AuthenticationFailed,
    LeaseReplay,
    HandoffCommitInvalid,
    InvalidState,
    ReceiptInvalid,
    InvalidControlRequest,
    LeaseExtensionInvalid,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ControlAuthentication {
    execution_id: String,
    lease_token: [u8; 32],
    lease_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ControlRequest {
    Hello(ControlAuthentication),
    Status(ControlAuthentication),
    Stdin {
        authentication: ControlAuthentication,
        input: Vec<u8>,
    },
    CloseStdin(ControlAuthentication),
    ResizeTerminal {
        authentication: ControlAuthentication,
        columns: u16,
        rows: u16,
    },
    Terminate {
        authentication: ControlAuthentication,
        reason_code: String,
        force: bool,
    },
    ExtendLease {
        authentication: ControlAuthentication,
        background_lease_deadline_at_ms: u64,
    },
    HandoffCommit {
        authentication: ControlAuthentication,
        commit: HandoffCommit,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum ControlWire {
    Hello {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "leaseToken")]
        lease_token: String,
        #[serde(rename = "leaseEpoch")]
        lease_epoch: u64,
    },
    Status {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "leaseToken")]
        lease_token: String,
        #[serde(rename = "leaseEpoch")]
        lease_epoch: u64,
    },
    Stdin {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "leaseToken")]
        lease_token: String,
        #[serde(rename = "leaseEpoch")]
        lease_epoch: u64,
        #[serde(rename = "inputBase64")]
        input_base64: String,
    },
    CloseStdin {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "leaseToken")]
        lease_token: String,
        #[serde(rename = "leaseEpoch")]
        lease_epoch: u64,
    },
    ResizeTerminal {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "leaseToken")]
        lease_token: String,
        #[serde(rename = "leaseEpoch")]
        lease_epoch: u64,
        columns: u16,
        rows: u16,
    },
    Terminate {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "leaseToken")]
        lease_token: String,
        #[serde(rename = "leaseEpoch")]
        lease_epoch: u64,
        #[serde(rename = "reasonCode")]
        reason_code: String,
        force: bool,
    },
    ExtendLease {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "leaseToken")]
        lease_token: String,
        #[serde(rename = "leaseEpoch")]
        lease_epoch: u64,
        #[serde(rename = "deadlineAtMs")]
        background_lease_deadline_at_ms: u64,
    },
    HandoffCommit {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "leaseToken")]
        lease_token: String,
        #[serde(rename = "leaseEpoch")]
        lease_epoch: u64,
        #[serde(rename = "journalSequence")]
        journal_sequence: u64,
        #[serde(rename = "aggregateVersion")]
        aggregate_version: u64,
        #[serde(rename = "journalEventId")]
        journal_event_id: String,
        #[serde(rename = "payloadSha256")]
        payload_sha256: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalReceiptPayload {
    schema_version: u32,
    execution_id: String,
    command_id: String,
    lease_token_hash: String,
    control_version: u64,
    broker_event_sequence: u64,
    lease_epoch: u64,
    ownership_state: String,
    observation: String,
    target_process_spawn_state: String,
    final_state_known: bool,
    reason_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    windows_error_code: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runner_stage: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    setup_issue_codes: Vec<String>,
    exit_code: Option<u32>,
    signal: Option<String>,
    output_bytes: u64,
    output_truncated: bool,
    observed_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sandbox_evidence: Option<SandboxExecutionEvidence>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TerminationTrigger {
    ForegroundOwnerLost,
    HardSafetyDeadlineExceeded,
    BackgroundLeaseExpired,
    Requested,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalReceiptEnvelope {
    payload: TerminalReceiptPayload,
    hmac_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TerminalOutcome {
    broker_event_sequence: u64,
    target_process_spawn_state: String,
    final_state_known: bool,
    reason_code: String,
    windows_error_code: Option<u32>,
    runner_stage: Option<String>,
    setup_issue_codes: Vec<String>,
    exit_code: Option<u32>,
    signal: Option<String>,
    output_bytes: u64,
    output_truncated: bool,
    observed_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrokerEventEnvelope {
    #[serde(rename = "type")]
    event_type: String,
    schema_version: u32,
    execution_id: String,
    command_id: String,
    lease_token_hash: String,
    control_version: u64,
    broker_event_sequence: u64,
    ownership_state: String,
    state: String,
    observation: String,
    lease_epoch: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_process_spawn_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    final_state_known: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    windows_error_code: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    runner_stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    setup_issue_codes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "deadlineAtMs")]
    effective_safety_deadline_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    foreground_deadline_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hard_safety_deadline_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    background_lease_deadline_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<Option<u32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signal: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    observed_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chunk_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sandbox_evidence: Option<SandboxExecutionEvidence>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BootstrapWire {
    #[serde(default)]
    lifetime: CommandLifetime,
    schema_version: u32,
    execution_id: String,
    command_id: String,
    lease_token: String,
    lease_epoch: u64,
    pipe_name: String,
    executable_path: String,
    target_executable_path: String,
    argv: Vec<String>,
    cwd: String,
    sandbox_launch: SandboxLaunchWire,
    terminal_session: TerminalSession,
    env: Vec<EnvironmentEntryWire>,
    #[serde(rename = "deadlineAtMs")]
    startup_deadline_at_ms: u64,
    #[serde(default, deserialize_with = "deserialize_present_u64")]
    authorization_expires_at_ms: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_present_u64")]
    authorization_expires_at_uptime_ms: Option<u64>,
    #[serde(
        default,
        deserialize_with = "deserialize_present_sandbox_policy_root_authorities"
    )]
    sandbox_policy_root_authorities: Option<Vec<SandboxPolicyRootAuthority>>,
    foreground_timeout_ms: u64,
    background_lease_ms: u64,
    hard_safety_timeout_ms: u64,
    max_output_bytes: u64,
    receipt_path: String,
}

fn deserialize_present_u64<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    u64::deserialize(deserializer).map(Some)
}

fn deserialize_present_sandbox_policy_root_authorities<'de, D>(
    deserializer: D,
) -> Result<Option<Vec<SandboxPolicyRootAuthority>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Vec::<SandboxPolicyRootAuthority>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct EnvironmentEntryWire {
    key: String,
    value: String,
}

fn decode_bootstrap_frame(frame: &[u8]) -> Result<BootstrapRequest, BrokerError> {
    if frame.len() < 4 {
        return Err(BrokerError::InvalidFrame);
    }
    let declared = u32::from_be_bytes(
        frame[..4]
            .try_into()
            .map_err(|_| BrokerError::InvalidFrame)?,
    ) as usize;
    if declared == 0 || declared > BROKER_BOOTSTRAP_MAX_FRAME_BYTES || frame.len() != declared + 4 {
        return Err(BrokerError::InvalidFrame);
    }
    let wire: BootstrapWire =
        serde_json::from_slice(&frame[4..]).map_err(|_| BrokerError::InvalidBootstrap)?;
    normalize_bootstrap(wire)
}

fn decode_control_frame(frame: &[u8]) -> Result<ControlRequest, BrokerError> {
    const MAX_CONTROL_FRAME_BYTES: usize = 64 * 1024;
    if frame.len() < 4 {
        return Err(BrokerError::InvalidFrame);
    }
    let declared = u32::from_be_bytes(
        frame[..4]
            .try_into()
            .map_err(|_| BrokerError::InvalidFrame)?,
    ) as usize;
    if declared == 0 || declared > MAX_CONTROL_FRAME_BYTES || frame.len() != declared + 4 {
        return Err(BrokerError::InvalidFrame);
    }
    let wire: ControlWire =
        serde_json::from_slice(&frame[4..]).map_err(|_| BrokerError::InvalidControlRequest)?;
    normalize_control_request(wire)
}

fn normalize_control_request(wire: ControlWire) -> Result<ControlRequest, BrokerError> {
    match wire {
        ControlWire::Hello {
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
        } => Ok(ControlRequest::Hello(normalize_control_authentication(
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
        )?)),
        ControlWire::Status {
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
        } => Ok(ControlRequest::Status(normalize_control_authentication(
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
        )?)),
        ControlWire::Stdin {
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
            input_base64,
        } => {
            let authentication = normalize_control_authentication(
                schema_version,
                execution_id,
                lease_token,
                lease_epoch,
            )?;
            let input = decode_base64_standard(&input_base64)
                .map_err(|_| BrokerError::InvalidControlRequest)?;
            if input.is_empty() || input.len() > STDIN_MAX_FRAME_BYTES {
                return Err(BrokerError::InvalidControlRequest);
            }
            Ok(ControlRequest::Stdin {
                authentication,
                input,
            })
        }
        ControlWire::CloseStdin {
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
        } => Ok(ControlRequest::CloseStdin(
            normalize_control_authentication(
                schema_version,
                execution_id,
                lease_token,
                lease_epoch,
            )?,
        )),
        ControlWire::ResizeTerminal {
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
            columns,
            rows,
        } => {
            TerminalSize::new(columns, rows).map_err(|_| BrokerError::InvalidControlRequest)?;
            Ok(ControlRequest::ResizeTerminal {
                authentication: normalize_control_authentication(
                    schema_version,
                    execution_id,
                    lease_token,
                    lease_epoch,
                )?,
                columns,
                rows,
            })
        }
        ControlWire::Terminate {
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
            reason_code,
            force,
        } => {
            if !is_safe_reason_code(&reason_code) {
                return Err(BrokerError::InvalidControlRequest);
            }
            Ok(ControlRequest::Terminate {
                authentication: normalize_control_authentication(
                    schema_version,
                    execution_id,
                    lease_token,
                    lease_epoch,
                )?,
                reason_code,
                force,
            })
        }
        ControlWire::ExtendLease {
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
            background_lease_deadline_at_ms,
        } => {
            if background_lease_deadline_at_ms == 0 {
                return Err(BrokerError::InvalidControlRequest);
            }
            Ok(ControlRequest::ExtendLease {
                authentication: normalize_control_authentication(
                    schema_version,
                    execution_id,
                    lease_token,
                    lease_epoch,
                )?,
                background_lease_deadline_at_ms,
            })
        }
        ControlWire::HandoffCommit {
            schema_version,
            execution_id,
            lease_token,
            lease_epoch,
            journal_sequence,
            aggregate_version,
            journal_event_id,
            payload_sha256,
        } => Ok(ControlRequest::HandoffCommit {
            authentication: normalize_control_authentication(
                schema_version,
                execution_id,
                lease_token,
                lease_epoch,
            )?,
            commit: HandoffCommit {
                journal_sequence,
                aggregate_version,
                journal_event_id,
                payload_sha256,
            },
        }),
    }
}

fn normalize_control_authentication(
    schema_version: u32,
    execution_id: String,
    lease_token: String,
    lease_epoch: u64,
) -> Result<ControlAuthentication, BrokerError> {
    if schema_version != BROKER_SCHEMA_VERSION
        || !is_safe_id(&execution_id, "runtime-execution-")
        || lease_epoch == 0
    {
        return Err(BrokerError::InvalidControlRequest);
    }
    let decoded =
        decode_base64_standard(&lease_token).map_err(|_| BrokerError::InvalidControlRequest)?;
    let lease_token = decoded
        .try_into()
        .map_err(|_| BrokerError::InvalidControlRequest)?;
    Ok(ControlAuthentication {
        execution_id,
        lease_token,
        lease_epoch,
    })
}

fn normalize_bootstrap(wire: BootstrapWire) -> Result<BootstrapRequest, BrokerError> {
    if wire.schema_version != BROKER_BOOTSTRAP_SCHEMA_VERSION
        || !is_safe_id(&wire.execution_id, "runtime-execution-")
        || !is_safe_id(&wire.command_id, "runtime-command-")
        || wire.lease_epoch == 0
        || !is_safe_pipe_name(&wire.pipe_name)
        || !is_safe_windows_absolute_path(&wire.executable_path)
        || !is_safe_windows_absolute_path(&wire.target_executable_path)
        || !is_safe_windows_absolute_path(&wire.cwd)
        || !is_safe_windows_absolute_path(&wire.receipt_path)
        || wire.startup_deadline_at_ms == 0
        || wire
            .authorization_expires_at_ms
            .is_some_and(|deadline| deadline == 0 || deadline > 9_007_199_254_740_991)
        || wire
            .authorization_expires_at_uptime_ms
            .is_some_and(|deadline| deadline == 0 || deadline > 9_007_199_254_740_991)
        || wire.authorization_expires_at_ms.is_some()
            != wire.authorization_expires_at_uptime_ms.is_some()
        || wire
            .sandbox_policy_root_authorities
            .as_deref()
            .is_some_and(|authorities| !is_valid_sandbox_policy_root_authorities(authorities))
        || match wire.lifetime {
            CommandLifetime::Bounded => {
                wire.foreground_timeout_ms == 0
                    || wire.foreground_timeout_ms > RUNTIME_COMMAND_HARD_MAX_TIMEOUT_MS
                    || wire.background_lease_ms == 0
                    || wire.background_lease_ms > RUNTIME_COMMAND_HARD_MAX_TIMEOUT_MS
                    || wire.hard_safety_timeout_ms == 0
                    || wire.hard_safety_timeout_ms > RUNTIME_COMMAND_HARD_MAX_TIMEOUT_MS
                    || wire.hard_safety_timeout_ms < wire.background_lease_ms
            }
            CommandLifetime::HostOwned => {
                wire.foreground_timeout_ms != 0
                    || wire.background_lease_ms != 0
                    || wire.hard_safety_timeout_ms != 0
            }
        }
        || wire.max_output_bytes == 0
    {
        return Err(BrokerError::InvalidBootstrap);
    }
    if wire
        .argv
        .iter()
        .any(|value| value.encode_utf16().count() > 32_767 || contains_control_nul(value))
    {
        return Err(BrokerError::InvalidBootstrap);
    }

    let token =
        decode_base64_standard(&wire.lease_token).map_err(|_| BrokerError::InvalidLeaseToken)?;
    let lease_token: [u8; 32] = token
        .try_into()
        .map_err(|_| BrokerError::InvalidLeaseToken)?;

    let mut env = BTreeMap::new();
    let mut env_keys = BTreeSet::new();
    for entry in wire.env {
        if !is_safe_env_key(&entry.key)
            || entry.value.encode_utf16().count() > 32_767
            || contains_control_nul(&entry.value)
            || !env_keys.insert(entry.key.to_ascii_uppercase())
            || env.insert(entry.key, entry.value).is_some()
        {
            return Err(BrokerError::InvalidBootstrap);
        }
    }
    let terminal_session = wire
        .terminal_session
        .validate()
        .map_err(|_| BrokerError::InvalidBootstrap)?;
    let sandbox_launch =
        normalize_sandbox_launch(wire.sandbox_launch).map_err(|_| BrokerError::InvalidBootstrap)?;
    if wire.lifetime == CommandLifetime::HostOwned
        && (!matches!(sandbox_launch, SandboxLaunch::HostProcessContainment)
            || !terminal_session.stdin_open())
    {
        return Err(BrokerError::InvalidBootstrap);
    }
    if wire.sandbox_policy_root_authorities.is_some()
        && !matches!(
            &sandbox_launch,
            SandboxLaunch::HbsNativeWindowsElevated { .. }
                | SandboxLaunch::HbsNativeWindowsUnelevated { .. }
        )
    {
        return Err(BrokerError::InvalidBootstrap);
    }

    Ok(BootstrapRequest {
        lifetime: wire.lifetime,
        schema_version: wire.schema_version,
        execution_id: wire.execution_id,
        command_id: wire.command_id,
        lease_token,
        lease_epoch: wire.lease_epoch,
        pipe_name: wire.pipe_name,
        executable_path: wire.executable_path,
        target_executable_path: wire.target_executable_path,
        argv: wire.argv,
        cwd: wire.cwd,
        sandbox_launch,
        terminal_session,
        env,
        startup_deadline_at_ms: wire.startup_deadline_at_ms,
        authorization_expires_at_ms: wire.authorization_expires_at_ms,
        authorization_expires_at_uptime_ms: wire.authorization_expires_at_uptime_ms,
        sandbox_policy_root_authorities: wire.sandbox_policy_root_authorities,
        foreground_timeout_ms: wire.foreground_timeout_ms,
        background_lease_ms: wire.background_lease_ms,
        hard_safety_timeout_ms: wire.hard_safety_timeout_ms,
        max_output_bytes: wire.max_output_bytes,
        receipt_path: wire.receipt_path,
    })
}

fn is_valid_sandbox_policy_root_authorities(authorities: &[SandboxPolicyRootAuthority]) -> bool {
    validate_sandbox_policy_root_authorities(authorities).is_ok()
}

fn contains_control_nul(value: &str) -> bool {
    value.as_bytes().contains(&0)
}

fn is_safe_id(value: &str, prefix: &str) -> bool {
    value.len() > prefix.len()
        && value.len() <= 128
        && value.starts_with(prefix)
        && value[prefix.len()..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
}

fn is_safe_pipe_name(value: &str) -> bool {
    const PREFIX: &str = r"\\.\pipe\hbs-runtime-command-broker-";
    value.len() > PREFIX.len()
        && value.len() <= 240
        && value.starts_with(PREFIX)
        && value[PREFIX.len()..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn is_safe_env_key(value: &str) -> bool {
    !value.is_empty() && value.len() <= 32_767 && !value.contains(['=', '\0', '\r', '\n'])
}

fn decode_base64_standard(value: &str) -> Result<Vec<u8>, ()> {
    let input = value.as_bytes();
    if input.is_empty() || input.len() % 4 != 0 {
        return Err(());
    }
    let mut output = Vec::with_capacity(input.len() / 4 * 3);
    for (index, chunk) in input.chunks_exact(4).enumerate() {
        let is_last = index + 1 == input.len() / 4;
        let first = base64_value(chunk[0]).ok_or(())?;
        let second = base64_value(chunk[1]).ok_or(())?;
        let third_padding = chunk[2] == b'=';
        let fourth_padding = chunk[3] == b'=';
        if third_padding && !fourth_padding {
            return Err(());
        }
        if (third_padding || fourth_padding) && !is_last {
            return Err(());
        }
        let third = if third_padding {
            0
        } else {
            base64_value(chunk[2]).ok_or(())?
        };
        let fourth = if fourth_padding {
            0
        } else {
            base64_value(chunk[3]).ok_or(())?
        };
        if third_padding && second & 0x0f != 0 {
            return Err(());
        }
        if fourth_padding && !third_padding && third & 0x03 != 0 {
            return Err(());
        }
        output.push((first << 2) | (second >> 4));
        if !third_padding {
            output.push((second << 4) | (third >> 2));
        }
        if !fourth_padding {
            output.push((third << 6) | fourth);
        }
    }
    Ok(output)
}

fn base64_value(value: u8) -> Option<u8> {
    match value {
        b'A'..=b'Z' => Some(value - b'A'),
        b'a'..=b'z' => Some(value - b'a' + 26),
        b'0'..=b'9' => Some(value - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

impl BrokerState {
    #[cfg(test)]
    fn from_bootstrap(input: &BootstrapRequest) -> Self {
        Self::from_bootstrap_at(input, HostClockSnapshot::now())
    }

    fn from_bootstrap_at(input: &BootstrapRequest, observed: HostClockSnapshot) -> Self {
        let remaining_ms = input
            .startup_deadline_at_ms
            .saturating_sub(observed.epoch_ms);
        let startup_deadline = observed
            .monotonic
            .checked_add(Duration::from_millis(remaining_ms))
            .unwrap_or(observed.monotonic);
        Self {
            execution_id: input.execution_id.clone(),
            lifetime: input.lifetime,
            command_id: input.command_id.clone(),
            lease_token: input.lease_token,
            lease_token_hash: hex_lower(&sha256(&input.lease_token)),
            lease_epoch: input.lease_epoch,
            control_version: 1,
            startup_deadline,
            startup_deadline_at_ms: input.startup_deadline_at_ms,
            foreground_timeout_ms: input.foreground_timeout_ms,
            background_lease_ms: input.background_lease_ms,
            hard_safety_timeout_ms: input.hard_safety_timeout_ms,
            foreground_deadline: None,
            foreground_deadline_at_ms: None,
            hard_safety_deadline: None,
            hard_safety_deadline_at_ms: None,
            background_lease_deadline: None,
            background_lease_deadline_at_ms: None,
            broker_event_sequence: 0,
            target_process_spawn_state: "not_started".to_string(),
            observation: "not_started".to_string(),
            ownership: OwnershipState::ForegroundOwned,
            handoff: None,
            sandbox_evidence: None,
        }
    }

    fn effective_safety_deadline(&self) -> Option<Instant> {
        if self.lifetime == CommandLifetime::HostOwned
            && self.target_process_spawn_state == "started"
        {
            return None;
        }
        Some(
            match (self.hard_safety_deadline, self.background_lease_deadline) {
                (Some(hard_safety), Some(background_lease)) => {
                    std::cmp::min(hard_safety, background_lease)
                }
                (Some(hard_safety), None) => hard_safety,
                (None, _) => self.startup_deadline,
            },
        )
    }

    fn effective_safety_deadline_at_ms(&self) -> u64 {
        if self.lifetime == CommandLifetime::HostOwned
            && self.target_process_spawn_state == "started"
        {
            return 0;
        }
        match (
            self.hard_safety_deadline_at_ms,
            self.background_lease_deadline_at_ms,
        ) {
            (Some(hard_safety), Some(background_lease)) => {
                std::cmp::min(hard_safety, background_lease)
            }
            (Some(hard_safety), None) => hard_safety,
            (None, _) => self.startup_deadline_at_ms,
        }
    }

    // Zero deadlines are meaningful only for a Host-owned terminal/service lifetime.
    fn wire_execution_deadline(&self, deadline: Option<u64>) -> Option<u64> {
        if self.lifetime == CommandLifetime::HostOwned
            && self.target_process_spawn_state == "started"
        {
            Some(0)
        } else {
            deadline
        }
    }

    fn authenticate(
        &self,
        execution_id: &str,
        lease_token: &[u8; 32],
        lease_epoch: u64,
    ) -> Result<(), BrokerError> {
        if lease_epoch < self.lease_epoch {
            return Err(BrokerError::LeaseReplay);
        }
        if execution_id != self.execution_id
            || lease_epoch != self.lease_epoch
            || !constant_time_equal(lease_token, &self.lease_token)
        {
            return Err(BrokerError::AuthenticationFailed);
        }
        Ok(())
    }

    #[cfg(test)]
    fn commit_background_handoff(
        &mut self,
        execution_id: &str,
        lease_token: &[u8; 32],
        lease_epoch: u64,
        commit: HandoffCommit,
    ) -> Result<u64, BrokerError> {
        self.begin_background_handoff(execution_id, lease_token, lease_epoch, commit)?;
        self.finish_background_handoff_at(HostClockSnapshot::now())
    }

    fn begin_background_handoff(
        &mut self,
        execution_id: &str,
        lease_token: &[u8; 32],
        lease_epoch: u64,
        commit: HandoffCommit,
    ) -> Result<(), BrokerError> {
        self.authenticate(execution_id, lease_token, lease_epoch)?;
        if self.ownership != OwnershipState::ForegroundOwned
            || self.lifetime == CommandLifetime::HostOwned
            || self.control_version != 2
            || self.target_process_spawn_state != "started"
        {
            return Err(BrokerError::InvalidState);
        }
        if !is_valid_handoff_commit(&self.command_id, &commit) {
            return Err(BrokerError::HandoffCommitInvalid);
        }
        self.lease_epoch
            .checked_add(1)
            .ok_or(BrokerError::HandoffCommitInvalid)?;
        self.control_version = 3;
        self.observation = "handoff_pending".to_string();
        self.handoff = Some(commit);
        Ok(())
    }

    fn finish_background_handoff(&mut self) -> Result<u64, BrokerError> {
        self.finish_background_handoff_at(HostClockSnapshot::now())
    }

    fn finish_background_handoff_at(
        &mut self,
        observed: HostClockSnapshot,
    ) -> Result<u64, BrokerError> {
        if self.ownership != OwnershipState::ForegroundOwned
            || self.control_version != 3
            || self.observation != "handoff_pending"
            || self.handoff.is_none()
        {
            return Err(BrokerError::InvalidState);
        }
        let hard_safety_deadline = self.hard_safety_deadline.ok_or(BrokerError::InvalidState)?;
        let hard_safety_deadline_at_ms = self
            .hard_safety_deadline_at_ms
            .ok_or(BrokerError::InvalidState)?;
        if observed.monotonic >= hard_safety_deadline {
            return Err(BrokerError::InvalidState);
        }
        let requested_deadline = observed
            .monotonic
            .checked_add(Duration::from_millis(self.background_lease_ms))
            .ok_or(BrokerError::InvalidState)?;
        let requested_deadline_at_ms = observed
            .epoch_ms
            .checked_add(self.background_lease_ms)
            .ok_or(BrokerError::InvalidState)?;
        self.background_lease_deadline =
            Some(std::cmp::min(requested_deadline, hard_safety_deadline));
        self.background_lease_deadline_at_ms = Some(std::cmp::min(
            requested_deadline_at_ms,
            hard_safety_deadline_at_ms,
        ));
        self.lease_epoch = self
            .lease_epoch
            .checked_add(1)
            .ok_or(BrokerError::HandoffCommitInvalid)?;
        self.control_version = 4;
        self.ownership = OwnershipState::BackgroundOwned;
        self.observation = "handoff_committed".to_string();
        Ok(self.lease_epoch)
    }

    fn extend_lease(
        &mut self,
        authentication: &ControlAuthentication,
        next_background_lease_deadline_at_ms: u64,
    ) -> Result<(), BrokerError> {
        self.extend_lease_at(
            authentication,
            next_background_lease_deadline_at_ms,
            HostClockSnapshot::now(),
        )
    }

    fn extend_lease_at(
        &mut self,
        authentication: &ControlAuthentication,
        next_background_lease_deadline_at_ms: u64,
        observed: HostClockSnapshot,
    ) -> Result<(), BrokerError> {
        self.authenticate(
            &authentication.execution_id,
            &authentication.lease_token,
            authentication.lease_epoch,
        )?;
        if self.ownership != OwnershipState::BackgroundOwned
            || self.target_process_spawn_state != "started"
        {
            return Err(BrokerError::InvalidState);
        }
        let background_lease_deadline = self
            .background_lease_deadline
            .ok_or(BrokerError::InvalidState)?;
        let background_lease_deadline_at_ms = self
            .background_lease_deadline_at_ms
            .ok_or(BrokerError::InvalidState)?;
        let hard_safety_deadline = self.hard_safety_deadline.ok_or(BrokerError::InvalidState)?;
        let hard_safety_deadline_at_ms = self
            .hard_safety_deadline_at_ms
            .ok_or(BrokerError::InvalidState)?;
        if observed.monotonic >= background_lease_deadline
            || observed.monotonic >= hard_safety_deadline
            || next_background_lease_deadline_at_ms <= background_lease_deadline_at_ms
            || next_background_lease_deadline_at_ms <= observed.epoch_ms
            || next_background_lease_deadline_at_ms > hard_safety_deadline_at_ms
        {
            return Err(BrokerError::LeaseExtensionInvalid);
        }
        let extension_ms = next_background_lease_deadline_at_ms
            .checked_sub(background_lease_deadline_at_ms)
            .ok_or(BrokerError::LeaseExtensionInvalid)?;
        let next_background_lease_deadline = background_lease_deadline
            .checked_add(Duration::from_millis(extension_ms))
            .ok_or(BrokerError::LeaseExtensionInvalid)?;
        if next_background_lease_deadline > hard_safety_deadline {
            return Err(BrokerError::LeaseExtensionInvalid);
        }
        let next_control_version = self
            .control_version
            .checked_add(1)
            .ok_or(BrokerError::LeaseExtensionInvalid)?;

        // Only the renewable background lease moves. The foreground budget
        // and immutable hard-safety cap were armed together at target start.
        self.background_lease_deadline_at_ms = Some(next_background_lease_deadline_at_ms);
        self.background_lease_deadline = Some(next_background_lease_deadline);
        self.control_version = next_control_version;
        self.observation = "lease_extended".to_string();
        Ok(())
    }

    fn observe_target_started(&mut self) -> Result<(), BrokerError> {
        self.observe_target_started_at(HostClockSnapshot::now())
    }

    fn observe_target_started_at(
        &mut self,
        observed: HostClockSnapshot,
    ) -> Result<(), BrokerError> {
        if self.control_version != 1
            || self.ownership != OwnershipState::ForegroundOwned
            || self.target_process_spawn_state != "not_started"
        {
            return Err(BrokerError::InvalidState);
        }
        if self.lifetime == CommandLifetime::HostOwned {
            self.control_version = 2;
            self.target_process_spawn_state = "started".to_string();
            self.observation = "target_spawn_observed".to_string();
            return Ok(());
        }
        let foreground_deadline_at_ms = observed
            .epoch_ms
            .checked_add(self.foreground_timeout_ms)
            .ok_or(BrokerError::InvalidState)?;
        let foreground_deadline = observed
            .monotonic
            .checked_add(Duration::from_millis(self.foreground_timeout_ms))
            .ok_or(BrokerError::InvalidState)?;
        let hard_safety_deadline_at_ms = observed
            .epoch_ms
            .checked_add(self.hard_safety_timeout_ms)
            .ok_or(BrokerError::InvalidState)?;
        let hard_safety_deadline = observed
            .monotonic
            .checked_add(Duration::from_millis(self.hard_safety_timeout_ms))
            .ok_or(BrokerError::InvalidState)?;

        self.control_version = 2;
        self.foreground_deadline_at_ms = Some(foreground_deadline_at_ms);
        self.foreground_deadline = Some(foreground_deadline);
        self.hard_safety_deadline_at_ms = Some(hard_safety_deadline_at_ms);
        self.hard_safety_deadline = Some(hard_safety_deadline);
        self.target_process_spawn_state = "started".to_string();
        self.observation = "target_spawn_observed".to_string();
        Ok(())
    }

    fn bind_sandbox_evidence(
        &mut self,
        launch: &SandboxLaunch,
        terminal_session: TerminalSession,
        evidence: Option<SandboxExecutionEvidence>,
    ) -> Result<(), BrokerError> {
        if self.control_version != 2
            || self.ownership != OwnershipState::ForegroundOwned
            || self.target_process_spawn_state != "started"
            || self.observation != "target_spawn_observed"
            || self.sandbox_evidence.is_some()
            || !sandbox_evidence_matches_launch(launch, "started", evidence.as_ref())
            || !sandbox_evidence_matches_terminal_session(
                launch,
                terminal_session,
                evidence.as_ref(),
            )
        {
            return Err(BrokerError::InvalidState);
        }
        self.sandbox_evidence = evidence;
        Ok(())
    }

    fn request_termination(&mut self) -> Result<(), BrokerError> {
        if matches!(
            self.ownership,
            OwnershipState::Settled | OwnershipState::Unknown
        ) {
            return Err(BrokerError::InvalidState);
        }
        if self.ownership != OwnershipState::TerminationRequested {
            self.control_version = self
                .control_version
                .checked_add(1)
                .ok_or(BrokerError::InvalidState)?;
            self.ownership = OwnershipState::TerminationRequested;
            self.observation = "termination_requested".to_string();
        }
        Ok(())
    }

    fn mark_settled(&mut self) -> Result<(), BrokerError> {
        if matches!(
            self.ownership,
            OwnershipState::Settled | OwnershipState::Unknown
        ) {
            return Err(BrokerError::InvalidState);
        }
        self.control_version = self
            .control_version
            .checked_add(1)
            .ok_or(BrokerError::InvalidState)?;
        self.ownership = OwnershipState::Settled;
        self.observation = "terminal_observed".to_string();
        Ok(())
    }

    fn mark_unknown(&mut self) -> Result<(), BrokerError> {
        if matches!(
            self.ownership,
            OwnershipState::Settled | OwnershipState::Unknown
        ) {
            return Err(BrokerError::InvalidState);
        }
        self.control_version = self
            .control_version
            .checked_add(1)
            .ok_or(BrokerError::InvalidState)?;
        self.ownership = OwnershipState::Unknown;
        self.target_process_spawn_state = "unknown".to_string();
        self.observation = "outcome_unknown".to_string();
        Ok(())
    }
}

fn sandbox_evidence_matches_terminal_session(
    launch: &SandboxLaunch,
    terminal_session: TerminalSession,
    evidence: Option<&SandboxExecutionEvidence>,
) -> bool {
    match (launch, evidence) {
        (SandboxLaunch::HostProcessContainment, None) => true,
        (
            SandboxLaunch::ExplicitHostFullAccess { .. },
            Some(SandboxExecutionEvidence::ExplicitHostFullAccess {
                terminal_session: Some(observed),
                ..
            }),
        )
        | (
            SandboxLaunch::HbsNativeWindowsElevated { .. },
            Some(SandboxExecutionEvidence::HbsNativeWindowsElevated {
                terminal_session: Some(observed),
                ..
            }),
        )
        | (
            SandboxLaunch::HbsNativeWindowsUnelevated { .. },
            Some(SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
                terminal_session: Some(observed),
                ..
            }),
        ) => *observed == terminal_session,
        _ => false,
    }
}

fn constant_time_equal(left: &[u8; 32], right: &[u8; 32]) -> bool {
    left.iter()
        .zip(right.iter())
        .fold(0_u8, |difference, (left, right)| {
            difference | (left ^ right)
        })
        == 0
}

fn is_valid_handoff_commit(command_id: &str, commit: &HandoffCommit) -> bool {
    let expected_event_id = format!(
        "runtime-command:{command_id}:event:{}",
        commit.journal_sequence,
    );
    commit.journal_sequence > 0
        && commit.aggregate_version == commit.journal_sequence
        && commit.journal_event_id == expected_event_id
        && is_safe_journal_event_id(&commit.journal_event_id)
        && is_sha256_hex(&commit.payload_sha256)
}

fn is_safe_journal_event_id(value: &str) -> bool {
    value.len() >= 32
        && value.len() <= 160
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn sha256(message: &[u8]) -> [u8; 32] {
    const INITIAL: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    const ROUND: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let bit_length = (message.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(message.len() + 72);
    padded.extend_from_slice(message);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_length.to_be_bytes());

    let mut hash = INITIAL;
    for chunk in padded.chunks_exact(64) {
        let mut words = [0_u32; 64];
        for (index, bytes) in chunk.chunks_exact(4).enumerate() {
            words[index] = u32::from_be_bytes(bytes.try_into().expect("sha256 word"));
        }
        for index in 16..64 {
            let s0 = words[index - 15].rotate_right(7)
                ^ words[index - 15].rotate_right(18)
                ^ (words[index - 15] >> 3);
            let s1 = words[index - 2].rotate_right(17)
                ^ words[index - 2].rotate_right(19)
                ^ (words[index - 2] >> 10);
            words[index] = words[index - 16]
                .wrapping_add(s0)
                .wrapping_add(words[index - 7])
                .wrapping_add(s1);
        }

        let mut a = hash[0];
        let mut b = hash[1];
        let mut c = hash[2];
        let mut d = hash[3];
        let mut e = hash[4];
        let mut f = hash[5];
        let mut g = hash[6];
        let mut h = hash[7];
        for index in 0..64 {
            let sum1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choice = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(sum1)
                .wrapping_add(choice)
                .wrapping_add(ROUND[index])
                .wrapping_add(words[index]);
            let sum0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let majority = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = sum0.wrapping_add(majority);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        hash[0] = hash[0].wrapping_add(a);
        hash[1] = hash[1].wrapping_add(b);
        hash[2] = hash[2].wrapping_add(c);
        hash[3] = hash[3].wrapping_add(d);
        hash[4] = hash[4].wrapping_add(e);
        hash[5] = hash[5].wrapping_add(f);
        hash[6] = hash[6].wrapping_add(g);
        hash[7] = hash[7].wrapping_add(h);
    }

    let mut output = [0_u8; 32];
    for (index, word) in hash.iter().enumerate() {
        output[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    output
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0_u8; 64];
    if key.len() > key_block.len() {
        key_block[..32].copy_from_slice(&sha256(key));
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut inner_pad = [0x36_u8; 64];
    let mut outer_pad = [0x5c_u8; 64];
    for index in 0..64 {
        inner_pad[index] ^= key_block[index];
        outer_pad[index] ^= key_block[index];
    }
    let mut inner = Vec::with_capacity(64 + message.len());
    inner.extend_from_slice(&inner_pad);
    inner.extend_from_slice(message);
    let inner_hash = sha256(&inner);
    let mut outer = Vec::with_capacity(96);
    outer.extend_from_slice(&outer_pad);
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

fn terminal_outcome_matches_state(state: &BrokerState, outcome: &TerminalOutcome) -> bool {
    let terminal_state_matches = if outcome.final_state_known {
        state.ownership == OwnershipState::Settled && state.observation == "terminal_observed"
    } else {
        state.ownership == OwnershipState::Unknown && state.observation == "outcome_unknown"
    };
    let spawn_state_shape_is_valid = match outcome.target_process_spawn_state.as_str() {
        "not_started" => {
            outcome.final_state_known
                && outcome.exit_code.is_none()
                && outcome.signal.is_none()
                && outcome.output_bytes == 0
                && !outcome.output_truncated
                && state.sandbox_evidence.is_none()
        }
        "started" => outcome.final_state_known,
        "unknown" => {
            !outcome.final_state_known && outcome.exit_code.is_none() && outcome.signal.is_none()
        }
        _ => false,
    };
    outcome.broker_event_sequence > state.broker_event_sequence
        && is_safe_reason_code(&outcome.reason_code)
        && is_valid_sandbox_failure_diagnostics(
            &outcome.target_process_spawn_state,
            &outcome.reason_code,
            outcome.windows_error_code,
            outcome.runner_stage.as_deref(),
            &outcome.setup_issue_codes,
        )
        && outcome.signal.as_deref().is_none_or(is_safe_signal)
        && outcome.observed_at_ms != 0
        && outcome.target_process_spawn_state == state.target_process_spawn_state
        && terminal_state_matches
        && spawn_state_shape_is_valid
        && state
            .sandbox_evidence
            .as_ref()
            .is_none_or(is_valid_sandbox_execution_evidence)
}

fn is_valid_terminal_receipt_payload(payload: &TerminalReceiptPayload) -> bool {
    let terminal_state_matches = if payload.final_state_known {
        payload.ownership_state == "settled" && payload.observation == "terminal_observed"
    } else {
        payload.ownership_state == "unknown" && payload.observation == "outcome_unknown"
    };
    let spawn_state_shape_is_valid = match payload.target_process_spawn_state.as_str() {
        "not_started" => {
            payload.final_state_known
                && payload.exit_code.is_none()
                && payload.signal.is_none()
                && payload.output_bytes == 0
                && !payload.output_truncated
                && payload.sandbox_evidence.is_none()
        }
        "started" => payload.final_state_known,
        "unknown" => {
            !payload.final_state_known && payload.exit_code.is_none() && payload.signal.is_none()
        }
        _ => false,
    };
    payload.schema_version == BROKER_SCHEMA_VERSION
        && is_safe_id(&payload.execution_id, "runtime-execution-")
        && is_safe_id(&payload.command_id, "runtime-command-")
        && is_sha256_hex(&payload.lease_token_hash)
        && payload.control_version > 0
        && payload.broker_event_sequence > 0
        && payload.lease_epoch > 0
        && terminal_state_matches
        && spawn_state_shape_is_valid
        && is_safe_reason_code(&payload.reason_code)
        && is_valid_sandbox_failure_diagnostics(
            &payload.target_process_spawn_state,
            &payload.reason_code,
            payload.windows_error_code,
            payload.runner_stage.as_deref(),
            &payload.setup_issue_codes,
        )
        && payload.signal.as_deref().is_none_or(is_safe_signal)
        && payload.observed_at_ms != 0
        && payload
            .sandbox_evidence
            .as_ref()
            .is_none_or(is_valid_sandbox_execution_evidence)
}

fn build_terminal_receipt(
    bootstrap: &BootstrapRequest,
    state: &BrokerState,
    outcome: TerminalOutcome,
) -> Result<Vec<u8>, BrokerError> {
    if !terminal_outcome_matches_state(state, &outcome)
        || !sandbox_evidence_matches_launch(
            &bootstrap.sandbox_launch,
            &state.target_process_spawn_state,
            state.sandbox_evidence.as_ref(),
        )
    {
        return Err(BrokerError::ReceiptInvalid);
    }
    let payload = TerminalReceiptPayload {
        schema_version: BROKER_SCHEMA_VERSION,
        execution_id: bootstrap.execution_id.clone(),
        command_id: bootstrap.command_id.clone(),
        lease_token_hash: state.lease_token_hash.clone(),
        control_version: state.control_version,
        broker_event_sequence: outcome.broker_event_sequence,
        lease_epoch: state.lease_epoch,
        ownership_state: if outcome.final_state_known {
            "settled"
        } else {
            "unknown"
        }
        .to_string(),
        observation: if outcome.final_state_known {
            "terminal_observed"
        } else {
            "outcome_unknown"
        }
        .to_string(),
        target_process_spawn_state: outcome.target_process_spawn_state,
        final_state_known: outcome.final_state_known,
        reason_code: outcome.reason_code,
        windows_error_code: outcome.windows_error_code,
        runner_stage: outcome.runner_stage,
        setup_issue_codes: outcome.setup_issue_codes,
        exit_code: outcome.exit_code,
        signal: outcome.signal,
        output_bytes: outcome.output_bytes,
        output_truncated: outcome.output_truncated,
        observed_at_ms: outcome.observed_at_ms,
        sandbox_evidence: state.sandbox_evidence.clone(),
    };
    if !is_valid_terminal_receipt_payload(&payload) {
        return Err(BrokerError::ReceiptInvalid);
    }
    let payload_json = serde_json::to_vec(&payload).map_err(|_| BrokerError::ReceiptInvalid)?;
    let envelope = TerminalReceiptEnvelope {
        hmac_sha256: hex_lower(&hmac_sha256(&bootstrap.lease_token, &payload_json)),
        payload,
    };
    serde_json::to_vec(&envelope).map_err(|_| BrokerError::ReceiptInvalid)
}

fn verify_terminal_receipt(bytes: &[u8], lease_token: &[u8; 32]) -> bool {
    let envelope: TerminalReceiptEnvelope = match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(_) => return false,
    };
    if !is_valid_terminal_receipt_payload(&envelope.payload) {
        return false;
    }
    let supplied = match decode_hex_32(&envelope.hmac_sha256) {
        Some(value) => value,
        None => return false,
    };
    let payload_json = match serde_json::to_vec(&envelope.payload) {
        Ok(value) => value,
        Err(_) => return false,
    };
    let expected = hmac_sha256(lease_token, &payload_json);
    constant_time_equal(&supplied, &expected)
}

fn termination_trigger(
    state: &BrokerState,
    foreground_lifeline_connected: bool,
    observed_at: Instant,
) -> Option<TerminationTrigger> {
    if matches!(
        state.ownership,
        OwnershipState::Settled | OwnershipState::Unknown
    ) {
        return None;
    }
    if state.ownership == OwnershipState::TerminationRequested {
        return Some(TerminationTrigger::Requested);
    }
    if state
        .hard_safety_deadline
        .is_some_and(|deadline| observed_at >= deadline)
    {
        return Some(TerminationTrigger::HardSafetyDeadlineExceeded);
    }
    if state.ownership == OwnershipState::BackgroundOwned
        && state
            .background_lease_deadline
            .is_some_and(|deadline| observed_at >= deadline)
    {
        return Some(TerminationTrigger::BackgroundLeaseExpired);
    }
    // Background handoff changes only the current Host's UI/control state. It
    // never transfers local-process ownership beyond the Host lifetime. The
    // bootstrap stdin remains the owner lifeline for every live ownership
    // state, so EOF must settle the entire Job regardless of handoff state.
    if !foreground_lifeline_connected {
        return Some(TerminationTrigger::ForegroundOwnerLost);
    }
    None
}

fn termination_trigger_reason_code(trigger: TerminationTrigger) -> &'static str {
    match trigger {
        TerminationTrigger::ForegroundOwnerLost => "runtime_command_foreground_owner_lost",
        TerminationTrigger::HardSafetyDeadlineExceeded => "runtime_command_hard_safety_timeout",
        TerminationTrigger::BackgroundLeaseExpired => "runtime_command_background_lease_expired",
        TerminationTrigger::Requested => "runtime_command_termination_requested",
    }
}

fn termination_confirmation_boundary(requested_at: Instant) -> Instant {
    requested_at
        .checked_add(TERMINATION_CONFIRMATION_WINDOW)
        .unwrap_or(requested_at)
}

fn termination_confirmation_boundary_reached(
    boundary: Option<Instant>,
    observed_at: Instant,
) -> bool {
    boundary.is_some_and(|deadline| observed_at >= deadline)
}

fn write_atomic_receipt(
    path: &str,
    bytes: &[u8],
    lease_token: &[u8; 32],
) -> Result<(), BrokerError> {
    use std::io::Write as _;

    if !verify_terminal_receipt(bytes, lease_token) {
        return Err(BrokerError::ReceiptInvalid);
    }
    let destination = std::path::Path::new(path);
    if !destination.is_absolute() || destination.file_name().is_none() {
        return Err(BrokerError::ReceiptInvalid);
    }
    let nonce = RECEIPT_TEMP_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let temporary = atomic_receipt_temp_path(destination, current_time_ms(), nonce)?;
    let write_result = (|| -> Result<(), BrokerError> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|_| BrokerError::ReceiptInvalid)?;
        file.write_all(bytes)
            .map_err(|_| BrokerError::ReceiptInvalid)?;
        file.sync_all().map_err(|_| BrokerError::ReceiptInvalid)?;
        drop(file);
        std::fs::rename(&temporary, destination).map_err(|_| BrokerError::ReceiptInvalid)?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    write_result
}

fn atomic_receipt_temp_path(
    destination: &std::path::Path,
    observed_at_ms: u64,
    nonce: u64,
) -> Result<std::path::PathBuf, BrokerError> {
    let parent = destination.parent().ok_or(BrokerError::ReceiptInvalid)?;
    destination
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or(BrokerError::ReceiptInvalid)?;
    let mut entropy = destination.to_string_lossy().as_bytes().to_vec();
    entropy.extend_from_slice(&observed_at_ms.to_be_bytes());
    entropy.extend_from_slice(&nonce.to_be_bytes());
    let suffix = hex_lower(&sha256(&entropy));
    // Do not repeat the already-bounded destination file name in the
    // temporary name. Production command/execution UUIDs otherwise push a
    // valid receipt below MAX_PATH over the legacy Windows path boundary only
    // during the atomic-write step.
    Ok(parent.join(format!(".hbs-command-receipt-{suffix}.tmp")))
}

fn current_time_ms() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

#[cfg(windows)]
fn to_wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn quote_windows_arg(value: &str) -> String {
    let needs_quotes = value.is_empty()
        || value
            .chars()
            .any(|character| matches!(character, ' ' | '\t' | '\n' | '\r' | '"'));
    if !needs_quotes {
        return value.to_string();
    }
    let mut output = String::with_capacity(value.len() + 2);
    output.push('"');
    let mut backslashes = 0_usize;
    for character in value.chars() {
        match character {
            '\\' => backslashes += 1,
            '"' => {
                output.push_str(&"\\".repeat(backslashes * 2 + 1));
                output.push('"');
                backslashes = 0;
            }
            _ => {
                if backslashes > 0 {
                    output.push_str(&"\\".repeat(backslashes));
                    backslashes = 0;
                }
                output.push(character);
            }
        }
    }
    if backslashes > 0 {
        output.push_str(&"\\".repeat(backslashes * 2));
    }
    output.push('"');
    output
}

fn build_windows_command_line(executable_path: &str, argv: &[String]) -> String {
    std::iter::once(executable_path)
        .chain(argv.iter().map(String::as_str))
        .map(quote_windows_arg)
        .collect::<Vec<_>>()
        .join(" ")
}

fn build_windows_environment_block(env: &BTreeMap<String, String>) -> Vec<u16> {
    let mut entries = env
        .iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>();
    entries.sort_by_key(|entry| entry.to_ascii_uppercase());
    let mut output = Vec::new();
    for entry in entries {
        output.extend(entry.encode_utf16());
        output.push(0);
    }
    if output.is_empty() {
        output.push(0);
    }
    output.push(0);
    output
}

fn build_status_event(state: &mut BrokerState) -> Result<Vec<u8>, BrokerError> {
    state.broker_event_sequence = state
        .broker_event_sequence
        .checked_add(1)
        .ok_or(BrokerError::InvalidState)?;
    serialize_broker_event(BrokerEventEnvelope {
        event_type: "status".to_string(),
        schema_version: BROKER_SCHEMA_VERSION,
        execution_id: state.execution_id.clone(),
        command_id: state.command_id.clone(),
        lease_token_hash: state.lease_token_hash.clone(),
        control_version: state.control_version,
        broker_event_sequence: state.broker_event_sequence,
        ownership_state: ownership_state_label(state.ownership).to_string(),
        state: ownership_state_label(state.ownership).to_string(),
        observation: state.observation.clone(),
        lease_epoch: state.lease_epoch,
        target_process_spawn_state: Some(state.target_process_spawn_state.clone()),
        final_state_known: Some(false),
        reason_code: None,
        windows_error_code: None,
        runner_stage: None,
        setup_issue_codes: None,
        request_type: None,
        effective_safety_deadline_at_ms: Some(state.effective_safety_deadline_at_ms()),
        foreground_deadline_at_ms: state.wire_execution_deadline(state.foreground_deadline_at_ms),
        hard_safety_deadline_at_ms: state.wire_execution_deadline(state.hard_safety_deadline_at_ms),
        background_lease_deadline_at_ms: state.background_lease_deadline_at_ms,
        exit_code: None,
        signal: None,
        output_bytes: None,
        output_truncated: None,
        observed_at_ms: None,
        stream: None,
        chunk_base64: None,
        sandbox_evidence: state.sandbox_evidence.clone(),
    })
}

fn build_output_event(
    state: &mut BrokerState,
    stream: &str,
    chunk: &[u8],
) -> Result<Vec<u8>, BrokerError> {
    if !matches!(stream, "stdout" | "stderr") || chunk.is_empty() || chunk.len() > 64 * 1024 {
        return Err(BrokerError::InvalidControlRequest);
    }
    state.broker_event_sequence = state
        .broker_event_sequence
        .checked_add(1)
        .ok_or(BrokerError::InvalidState)?;
    serialize_broker_event(BrokerEventEnvelope {
        event_type: "output".to_string(),
        schema_version: BROKER_SCHEMA_VERSION,
        execution_id: state.execution_id.clone(),
        command_id: state.command_id.clone(),
        lease_token_hash: state.lease_token_hash.clone(),
        control_version: state.control_version,
        broker_event_sequence: state.broker_event_sequence,
        ownership_state: ownership_state_label(state.ownership).to_string(),
        state: ownership_state_label(state.ownership).to_string(),
        observation: state.observation.clone(),
        lease_epoch: state.lease_epoch,
        target_process_spawn_state: None,
        final_state_known: None,
        reason_code: None,
        windows_error_code: None,
        runner_stage: None,
        setup_issue_codes: None,
        request_type: None,
        effective_safety_deadline_at_ms: None,
        foreground_deadline_at_ms: None,
        hard_safety_deadline_at_ms: None,
        background_lease_deadline_at_ms: None,
        exit_code: None,
        signal: None,
        output_bytes: None,
        output_truncated: None,
        observed_at_ms: None,
        stream: Some(stream.to_string()),
        chunk_base64: Some(encode_base64_standard(chunk)),
        sandbox_evidence: None,
    })
}

fn serialize_broker_event(event: BrokerEventEnvelope) -> Result<Vec<u8>, BrokerError> {
    serde_json::to_vec(&event).map_err(|_| BrokerError::InvalidControlRequest)
}

fn ownership_state_label(state: OwnershipState) -> &'static str {
    match state {
        OwnershipState::ForegroundOwned => "foreground_owned",
        OwnershipState::BackgroundOwned => "background_owned",
        OwnershipState::TerminationRequested => "termination_requested",
        OwnershipState::Settled => "settled",
        OwnershipState::Unknown => "unknown",
    }
}

fn encode_base64_standard(input: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);
        output.push(ALPHABET[(first >> 2) as usize] as char);
        output.push(ALPHABET[(((first & 0x03) << 4) | (second >> 4)) as usize] as char);
        if chunk.len() > 1 {
            output.push(ALPHABET[(((second & 0x0f) << 2) | (third >> 6)) as usize] as char);
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(ALPHABET[(third & 0x3f) as usize] as char);
        } else {
            output.push('=');
        }
    }
    output
}

fn is_safe_reason_code(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-' | b'.')
        })
}

fn is_valid_sandbox_failure_diagnostics(
    target_process_spawn_state: &str,
    reason_code: &str,
    windows_error_code: Option<u32>,
    runner_stage: Option<&str>,
    setup_issue_codes: &[String],
) -> bool {
    if windows_error_code.is_none() && runner_stage.is_none() && setup_issue_codes.is_empty() {
        return true;
    }
    if target_process_spawn_state != "not_started"
        || windows_error_code == Some(0)
        || setup_issue_codes.len() > 32
    {
        return false;
    }
    if let Some(stage) = runner_stage {
        if !is_runner_failure_stage(stage)
            || !setup_issue_codes.is_empty()
            || !(reason_code.starts_with("runtime_sandbox_")
                || reason_code.starts_with("runtime_command_conpty_")
                || reason_code.starts_with("hbs_command_"))
        {
            return false;
        }
    } else if !reason_code.starts_with("runtime_sandbox_") {
        return false;
    }
    let mut seen = std::collections::BTreeSet::new();
    setup_issue_codes.iter().all(|code| {
        !code.is_empty()
            && code.len() <= 64
            && code
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
            && seen.insert(code.as_str())
    })
}

fn is_safe_signal(value: &str) -> bool {
    value.len() >= 4
        && value.len() <= 16
        && value.starts_with("SIG")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

fn decode_hex_32(value: &str) -> Option<[u8; 32]> {
    if value.len() != 64 {
        return None;
    }
    let mut output = [0_u8; 32];
    for (index, chunk) in value.as_bytes().chunks_exact(2).enumerate() {
        output[index] = (hex_nibble(chunk[0])? << 4) | hex_nibble(chunk[1])?;
    }
    Some(output)
}

fn hex_nibble(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        _ => None,
    }
}

#[cfg(windows)]
mod windows_broker;

#[cfg(windows)]
fn main() {
    if print_runtime_contract_if_requested() {
        return;
    }
    if let Err(reason_code) = windows_broker::run() {
        eprintln!("{reason_code}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    if print_runtime_contract_if_requested() {
        return;
    }
    eprintln!("runtime_command_broker_non_windows_unavailable");
    std::process::exit(78);
}

fn print_runtime_contract_if_requested() -> bool {
    if !std::env::args().any(|argument| argument == "--runtime-contract") {
        return false;
    }
    println!(
        "{}",
        serde_json::json!({
            "component": "runtime-command-broker",
            "componentVersion": BROKER_VERSION,
            "protocolVersion": BROKER_SCHEMA_VERSION,
            "bootstrapProtocolVersion": BROKER_BOOTSTRAP_SCHEMA_VERSION,
        })
    );
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    const LEASE_TOKEN_BASE64: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

    fn valid_bootstrap_json() -> serde_json::Value {
        serde_json::json!({
            "schemaVersion": BROKER_BOOTSTRAP_SCHEMA_VERSION,
            "executionId": "runtime-execution-018f4f5701c17d0281f26c71dc8cb179",
            "commandId": "runtime-command-018f4f5701c17d0281f26c71dc8cb179",
            "leaseToken": LEASE_TOKEN_BASE64,
            "leaseEpoch": 7,
            "pipeName": "\\\\.\\pipe\\hbs-runtime-command-broker-018f4f5701c17d0281f26c71dc8cb179",
            "executablePath": "C:\\Windows\\System32\\cmd.exe",
            "targetExecutablePath": "C:\\Windows\\System32\\cmd.exe",
            "argv": ["/d", "/s", "/c", "echo ok"],
            "cwd": "C:\\workspace",
            "sandboxLaunch": {
                "type": "host_process_containment",
                "schemaVersion": 1
            },
            "terminalSession": {
                "type": "pipes",
                "stdinOpen": false
            },
            "env": [
                { "key": "SystemRoot", "value": "C:\\Windows" },
                { "key": "Path", "value": "C:\\Windows\\System32" }
            ],
            "deadlineAtMs": 1_900_000_000_000_u64,
            "foregroundTimeoutMs": 15_000,
            "backgroundLeaseMs": 120_000,
            "hardSafetyTimeoutMs": 600_000,
            "maxOutputBytes": 1_048_576,
            "receiptPath": "C:\\workspace\\.hongbaoshu\\runtime-command-receipts\\receipt.json"
        })
    }

    fn protected_elevated_sandbox_launch_json() -> serde_json::Value {
        let state_root = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .expect("TypeScript Windows app data environment")
            .join("HongBaoShu")
            .join("windows-sandbox");
        let runner_path = state_root
            .parent()
            .expect("state parent")
            .join("windows-sandbox-bin")
            .join("a".repeat(64))
            .join("hbs-runtime-command-runner.exe");
        let setup_path = std::env::current_exe()
            .expect("current test executable")
            .parent()
            .expect("current test executable parent")
            .join("hbs-windows-sandbox-setup.exe");
        serde_json::json!({
            "type": "codex_native_windows_elevated",
            "schemaVersion": 2,
            "policyJson": "{}",
            "policySha256": format!("sha256:{}", "a".repeat(64)),
            "stateRoot": state_root.to_string_lossy(),
            "ownerAccount": "MACHINE\\owner",
            "runnerPath": runner_path.to_string_lossy(),
            "expectedRunnerIdentity": {
                "volumeSerialNumber": "0000000000000001",
                "fileId": "00000000000000000000000000000001",
                "linkCount": 1,
                "sha256": "a".repeat(64),
                "byteLength": 1024,
            },
            "setupPath": setup_path.to_string_lossy(),
            "expectedSetupIdentity": {
                "volumeSerialNumber": "0000000000000002",
                "fileId": "00000000000000000000000000000002",
                "linkCount": 1,
                "sha256": "b".repeat(64),
                "byteLength": 2048,
            },
            "usePrivateDesktop": true,
            "offlineProxySettings": {
                "proxyPorts": [7890],
                "allowLocalBinding": false,
            },
        })
    }

    fn frame(value: &serde_json::Value) -> Vec<u8> {
        let body = serde_json::to_vec(value).expect("serialize bootstrap fixture");
        let mut output = Vec::with_capacity(body.len() + 4);
        output.extend_from_slice(&(body.len() as u32).to_be_bytes());
        output.extend_from_slice(&body);
        output
    }

    fn valid_bootstrap() -> BootstrapRequest {
        decode_bootstrap_frame(&frame(&valid_bootstrap_json())).expect("valid bootstrap")
    }

    #[test]
    fn host_owned_lifetime_requires_host_open_stdin_and_has_only_a_startup_deadline() {
        let mut json = valid_bootstrap_json();
        json["lifetime"] = serde_json::json!("host_owned");
        json["foregroundTimeoutMs"] = serde_json::json!(0);
        json["backgroundLeaseMs"] = serde_json::json!(0);
        json["hardSafetyTimeoutMs"] = serde_json::json!(0);
        assert!(decode_bootstrap_frame(&frame(&json)).is_err());
        json["terminalSession"] = serde_json::json!({"type":"conpty","columns":80,"rows":24});
        let bootstrap = decode_bootstrap_frame(&frame(&json)).expect("Host user terminal");
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        assert!(state.effective_safety_deadline().is_some());
        state.observe_target_started().expect("target started");
        assert!(state.effective_safety_deadline().is_none());
        assert_eq!(state.effective_safety_deadline_at_ms(), 0);
        assert_eq!(
            state.wire_execution_deadline(state.foreground_deadline_at_ms),
            Some(0)
        );
        state
            .request_termination()
            .expect("user close remains available");
        state.mark_settled().expect("termination settlement");
        json["terminalSession"] = serde_json::json!({"type":"pipes","stdinOpen":true});
        let bootstrap = decode_bootstrap_frame(&frame(&json)).expect("Host MCP service");
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state.observe_target_started().expect("MCP started");
        assert!(state.effective_safety_deadline().is_none());
        state
            .request_termination()
            .expect("Host close terminates MCP");
        state.mark_settled().expect("MCP termination settlement");
        json["sandboxLaunch"] = serde_json::json!({"type":"explicit_host_full_access","schemaVersion":1,"policySha256":test_policy_sha256()});
        assert!(decode_bootstrap_frame(&frame(&json)).is_err());
        json.as_object_mut().expect("object").remove("lifetime");
        assert!(decode_bootstrap_frame(&frame(&json)).is_err());
    }

    fn test_policy_sha256() -> String {
        format!("sha256:{}", "a".repeat(64))
    }

    fn explicit_full_access_evidence() -> SandboxExecutionEvidence {
        SandboxExecutionEvidence::ExplicitHostFullAccess {
            schema_version: FULL_ACCESS_SANDBOX_EVIDENCE_SCHEMA_VERSION,
            policy_sha256: test_policy_sha256(),
            filesystem_enforcement: "not_enforced".to_string(),
            network_enforcement: "not_enforced".to_string(),
            process_tree_enforcement: "atomic_job_assignment".to_string(),
            job_limit_flags: SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS,
            atomic_job_membership_reverified: true,
            terminal_session: Some(TerminalSession::default()),
        }
    }

    fn explicit_full_access_bootstrap() -> BootstrapRequest {
        let mut bootstrap = valid_bootstrap();
        bootstrap.sandbox_launch = SandboxLaunch::ExplicitHostFullAccess {
            policy_sha256: test_policy_sha256(),
        };
        bootstrap
    }

    fn unelevated_sandbox_case() -> (BootstrapRequest, SandboxExecutionEvidence) {
        let mut bootstrap = valid_bootstrap();
        bootstrap.sandbox_launch = SandboxLaunch::HbsNativeWindowsUnelevated {
            policy_json: "{}".to_string(),
            policy_sha256: test_policy_sha256(),
            use_private_desktop: true,
        };
        let evidence = SandboxExecutionEvidence::HbsNativeWindowsUnelevated {
            schema_version: RESTRICTED_SANDBOX_EVIDENCE_SCHEMA_VERSION,
            policy_sha256: test_policy_sha256(),
            network_access: "restricted".to_string(),
            filesystem_enforcement: "capability_acl_and_write_restricted_token".to_string(),
            network_enforcement: "environment_offline_controls".to_string(),
            process_tree_enforcement: "atomic_job_assignment".to_string(),
            runtime_acl_policy_applied: true,
            null_device_acl_applied: true,
            target_process_id: 42,
            current_user_sid: "S-1-5-21-1-2-3-1001".to_string(),
            restricted_token_flags: 0x0000_000d,
            restricting_sids_sha256: test_policy_sha256(),
            private_desktop_used: true,
            private_desktop_name: Some(format!("HBSSandboxDesktop-{}", "a".repeat(32))),
            job_limit_flags: RESTRICTED_SANDBOX_EVIDENCE_JOB_LIMIT_FLAGS,
            target_token_reverified: true,
            atomic_job_membership_reverified: true,
            job_allows_breakaway: true,
            environment_offline_controls_applied: true,
            terminal_session: Some(bootstrap.terminal_session),
        };
        (bootstrap, evidence)
    }

    fn elevated_sandbox_bootstrap() -> BootstrapRequest {
        let mut bootstrap = valid_bootstrap_json();
        bootstrap["sandboxLaunch"] = protected_elevated_sandbox_launch_json();
        decode_bootstrap_frame(&frame(&bootstrap)).expect("protected elevated bootstrap")
    }

    fn resign_terminal_receipt(
        envelope: &mut TerminalReceiptEnvelope,
        lease_token: &[u8; 32],
    ) -> Vec<u8> {
        let payload_json = serde_json::to_vec(&envelope.payload).expect("serialize payload");
        envelope.hmac_sha256 = hex(&hmac_sha256(lease_token, &payload_json));
        serde_json::to_vec(envelope).expect("serialize receipt")
    }

    #[test]
    fn decodes_one_strict_bootstrap_frame() {
        let parsed = valid_bootstrap();

        assert_eq!(parsed.schema_version, BROKER_BOOTSTRAP_SCHEMA_VERSION);
        assert_eq!(parsed.lease_token, [0_u8; 32]);
        assert_eq!(parsed.lease_epoch, 7);
        assert_eq!(parsed.authorization_expires_at_ms, None);
        assert_eq!(parsed.authorization_expires_at_uptime_ms, None);
        assert_eq!(parsed.sandbox_policy_root_authorities, None);
        assert_eq!(parsed.foreground_timeout_ms, 15_000);
        assert_eq!(parsed.background_lease_ms, 120_000);
        assert_eq!(parsed.hard_safety_timeout_ms, 600_000);
        assert_eq!(parsed.terminal_session, TerminalSession::default());
        assert_eq!(
            parsed.env.get("SystemRoot"),
            Some(&"C:\\Windows".to_string())
        );
    }

    #[test]
    fn decodes_optional_authorization_deadline_and_rejects_unsafe_values() {
        let mut authorized = valid_bootstrap_json();
        authorized["authorizationExpiresAtMs"] = serde_json::Value::from(1_900_000_000_000_u64);
        authorized["authorizationExpiresAtUptimeMs"] = serde_json::Value::from(500_000_u64);
        let parsed = decode_bootstrap_frame(&frame(&authorized)).expect("authorized bootstrap");
        assert_eq!(parsed.authorization_expires_at_ms, Some(1_900_000_000_000));
        assert_eq!(parsed.authorization_expires_at_uptime_ms, Some(500_000));

        for invalid in [0_u64, 9_007_199_254_740_992] {
            let mut candidate = valid_bootstrap_json();
            candidate["authorizationExpiresAtMs"] = serde_json::Value::from(invalid);
            candidate["authorizationExpiresAtUptimeMs"] = serde_json::Value::from(500_000_u64);
            assert_eq!(
                decode_bootstrap_frame(&frame(&candidate)),
                Err(BrokerError::InvalidBootstrap),
            );
        }

        let mut wrong_type = valid_bootstrap_json();
        wrong_type["authorizationExpiresAtMs"] = serde_json::Value::String("1900000000000".into());
        wrong_type["authorizationExpiresAtUptimeMs"] = serde_json::Value::from(500_000_u64);
        assert_eq!(
            decode_bootstrap_frame(&frame(&wrong_type)),
            Err(BrokerError::InvalidBootstrap),
        );

        for missing_field in ["authorizationExpiresAtMs", "authorizationExpiresAtUptimeMs"] {
            let mut incomplete = authorized.clone();
            incomplete
                .as_object_mut()
                .expect("bootstrap object")
                .remove(missing_field);
            assert_eq!(
                decode_bootstrap_frame(&frame(&incomplete)),
                Err(BrokerError::InvalidBootstrap),
            );
        }

        for null_field in ["authorizationExpiresAtMs", "authorizationExpiresAtUptimeMs"] {
            let mut noncanonical = authorized.clone();
            noncanonical[null_field] = serde_json::Value::Null;
            assert_eq!(
                decode_bootstrap_frame(&frame(&noncanonical)),
                Err(BrokerError::InvalidBootstrap),
            );
        }

        for invalid in [0_u64, 9_007_199_254_740_992] {
            let mut candidate = authorized.clone();
            candidate["authorizationExpiresAtUptimeMs"] = serde_json::Value::from(invalid);
            assert_eq!(
                decode_bootstrap_frame(&frame(&candidate)),
                Err(BrokerError::InvalidBootstrap),
            );
        }

        let mut old_schema = valid_bootstrap_json();
        old_schema["schemaVersion"] = serde_json::Value::from(11);
        assert_eq!(
            decode_bootstrap_frame(&frame(&old_schema)),
            Err(BrokerError::InvalidBootstrap),
        );
    }

    #[test]
    fn strictly_decodes_bounded_overlay_root_authorities_only_for_managed_launches() {
        let mut overlay = valid_bootstrap_json();
        overlay["authorizationExpiresAtMs"] = serde_json::Value::from(1_900_000_000_000_u64);
        overlay["authorizationExpiresAtUptimeMs"] = serde_json::Value::from(500_000_u64);
        overlay["sandboxLaunch"] = serde_json::json!({
            "type": "codex_native_windows_unelevated",
            "schemaVersion": 1,
            "policyJson": "{}",
            "policySha256": format!("sha256:{}", hex(&sha256(b"{}"))),
            "usePrivateDesktop": true,
        });
        overlay["sandboxPolicyRootAuthorities"] = serde_json::json!([{
            "canonicalPath": r"D:\outside",
            "access": "write",
            "authorityScope": "additional_permissions",
            "expectedKind": "directory",
            "expectedIdentity": {
                "volumeSerialNumber": "0000000000000001",
                "fileId": "00000000000000000000000000000004",
                "linkCount": 1,
            },
        }, {
            "canonicalPath": r"D:\outside\.git",
            "access": "read_only_carveout",
            "authorityScope": "additional_permissions",
            "expectedKind": "directory",
            "expectedIdentity": {
                "volumeSerialNumber": "0000000000000001",
                "fileId": "00000000000000000000000000000005",
                "linkCount": 1,
            },
        }]);
        let parsed = decode_bootstrap_frame(&frame(&overlay)).expect("overlay bootstrap");
        let authorities = parsed
            .sandbox_policy_root_authorities
            .expect("overlay root authorities");
        assert_eq!(authorities.len(), 2);
        assert_eq!(authorities[0].access, SandboxPolicyRootAccess::Write);
        assert_eq!(
            authorities[1].access,
            SandboxPolicyRootAccess::ReadOnlyCarveout
        );

        for invalid in [
            serde_json::Value::Null,
            serde_json::json!([]),
            serde_json::json!([
                overlay["sandboxPolicyRootAuthorities"][0].clone(),
                overlay["sandboxPolicyRootAuthorities"][0].clone(),
            ]),
        ] {
            let mut candidate = overlay.clone();
            candidate["sandboxPolicyRootAuthorities"] = invalid;
            assert_eq!(
                decode_bootstrap_frame(&frame(&candidate)),
                Err(BrokerError::InvalidBootstrap),
            );
        }

        let mut duplicate_identity = overlay.clone();
        duplicate_identity["sandboxPolicyRootAuthorities"][1]["expectedIdentity"] =
            duplicate_identity["sandboxPolicyRootAuthorities"][0]["expectedIdentity"].clone();
        assert_eq!(
            decode_bootstrap_frame(&frame(&duplicate_identity)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut missing_deadline = overlay.clone();
        missing_deadline
            .as_object_mut()
            .expect("bootstrap")
            .remove("authorizationExpiresAtMs");
        assert_eq!(
            decode_bootstrap_frame(&frame(&missing_deadline)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut additional_without_deadline = overlay.clone();
        additional_without_deadline
            .as_object_mut()
            .expect("bootstrap")
            .remove("authorizationExpiresAtMs");
        additional_without_deadline
            .as_object_mut()
            .expect("bootstrap")
            .remove("authorizationExpiresAtUptimeMs");
        decode_bootstrap_frame(&frame(&additional_without_deadline))
            .expect("Additional authorities do not require a TTL");

        let mut turn_snapshot = overlay.clone();
        turn_snapshot
            .as_object_mut()
            .expect("bootstrap")
            .remove("authorizationExpiresAtMs");
        turn_snapshot
            .as_object_mut()
            .expect("bootstrap")
            .remove("authorizationExpiresAtUptimeMs");
        turn_snapshot["sandboxPolicyRootAuthorities"] = serde_json::json!([{
            "canonicalPath": r"D:\workspace",
            "access": "read",
            "authorityScope": "turn_snapshot",
            "expectedKind": "directory",
            "expectedIdentity": {
                "volumeSerialNumber": "0000000000000001",
                "fileId": "00000000000000000000000000000006",
                "linkCount": 1,
            },
        }, {
            "canonicalPath": r"D:\turn-temp",
            "access": "write",
            "authorityScope": "turn_snapshot",
            "expectedKind": "directory",
            "expectedIdentity": {
                "volumeSerialNumber": "0000000000000001",
                "fileId": "00000000000000000000000000000007",
                "linkCount": 1,
            },
        }, {
            "canonicalPath": r"D:\workspace\README.md",
            "access": "read",
            "authorityScope": "turn_snapshot",
            "expectedKind": "file",
            "expectedIdentity": {
                "volumeSerialNumber": "0000000000000001",
                "fileId": "00000000000000000000000000000008",
                "linkCount": 1,
                "sha256": "c".repeat(64),
                "byteLength": 128,
            },
        }]);
        let parsed_turn_snapshot = decode_bootstrap_frame(&frame(&turn_snapshot))
            .expect("Turn snapshot identity evidence needs no approval deadline");
        assert_eq!(
            parsed_turn_snapshot
                .sandbox_policy_root_authorities
                .expect("Turn root authorities")
                .len(),
            3
        );

        let mut turn_file_write = turn_snapshot.clone();
        turn_file_write["sandboxPolicyRootAuthorities"][2]["access"] =
            serde_json::Value::from("write");
        assert_eq!(
            decode_bootstrap_frame(&frame(&turn_file_write)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut additional_deny = turn_snapshot.clone();
        additional_deny["authorizationExpiresAtMs"] =
            serde_json::Value::from(1_900_000_000_000_u64);
        additional_deny["authorizationExpiresAtUptimeMs"] = serde_json::Value::from(500_000_u64);
        additional_deny["sandboxPolicyRootAuthorities"] = serde_json::json!([{
            "canonicalPath": r"D:\outside",
            "access": "deny_carveout",
            "authorityScope": "additional_permissions",
            "expectedKind": "directory",
            "expectedIdentity": {
                "volumeSerialNumber": "0000000000000001",
                "fileId": "00000000000000000000000000000009",
                "linkCount": 1,
            },
        }]);
        assert_eq!(
            decode_bootstrap_frame(&frame(&additional_deny)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut full_access = overlay;
        full_access["sandboxLaunch"] = serde_json::json!({
            "type": "explicit_host_full_access",
            "schemaVersion": 1,
            "policySha256": format!("sha256:{}", "a".repeat(64)),
        });
        assert_eq!(
            decode_bootstrap_frame(&frame(&full_access)),
            Err(BrokerError::InvalidBootstrap),
        );
    }

    #[test]
    fn bootstrap_has_no_semantic_turn_authority_count_limit() {
        let mut bootstrap = valid_bootstrap_json();
        bootstrap["sandboxLaunch"] = serde_json::json!({
            "type": "codex_native_windows_unelevated",
            "schemaVersion": 1,
            "policyJson": "{}",
            "policySha256": format!("sha256:{}", hex(&sha256(b"{}"))),
            "usePrivateDesktop": true,
        });
        let authorities = (1..=300)
            .map(|index| {
                serde_json::json!({
                    "canonicalPath": format!(r"D:\turn-roots\root-{index:03}"),
                    "access": "read",
                    "authorityScope": "turn_snapshot",
                    "expectedKind": "directory",
                    "expectedIdentity": {
                        "volumeSerialNumber": "0000000000000001",
                        "fileId": format!("{index:032x}"),
                        "linkCount": 1,
                    },
                })
            })
            .collect::<Vec<_>>();
        bootstrap["sandboxPolicyRootAuthorities"] = serde_json::Value::Array(authorities.clone());
        let parsed = decode_bootstrap_frame(&frame(&bootstrap))
            .expect("authority count is bounded only by the outer frame");
        assert_eq!(
            parsed
                .sandbox_policy_root_authorities
                .expect("Turn authorities")
                .len(),
            300
        );
    }

    #[test]
    fn elevated_typescript_wire_shape_crosses_complete_bootstrap_normalization() {
        let mut bootstrap = valid_bootstrap_json();
        bootstrap["env"]
            .as_array_mut()
            .expect("bootstrap environment")
            .push(serde_json::json!({
                "key": "HTTP_PROXY",
                "value": "http://127.0.0.1:7890",
            }));
        bootstrap["sandboxLaunch"] = protected_elevated_sandbox_launch_json();
        let parsed = decode_bootstrap_frame(&frame(&bootstrap))
            .expect("protected elevated bootstrap should normalize");
        let SandboxLaunch::HbsNativeWindowsElevated {
            state_root,
            runner_path,
            expected_runner_identity,
            setup_path,
            expected_setup_identity,
            offline_proxy_settings,
            ..
        } = parsed.sandbox_launch
        else {
            unreachable!()
        };
        let expected_state_root = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .expect("TypeScript Windows LocalAppData environment")
            .join("HongBaoShu")
            .join("windows-sandbox");
        assert_eq!(state_root, expected_state_root.to_string_lossy());
        assert!(runner_path.contains(r"\windows-sandbox-bin\"));
        assert!(runner_path.ends_with(r"\hbs-runtime-command-runner.exe"));
        assert_eq!(expected_runner_identity.sha256, "a".repeat(64));
        assert!(setup_path.ends_with(r"\hbs-windows-sandbox-setup.exe"));
        assert_eq!(expected_setup_identity.sha256, "b".repeat(64));
        assert_eq!(offline_proxy_settings.proxy_ports, vec![7890]);

        let mut arbitrary_runner = bootstrap.clone();
        arbitrary_runner["sandboxLaunch"]["runnerPath"] =
            serde_json::Value::String(r"C:\untrusted\hbs-runtime-command-runner.exe".to_string());
        assert_eq!(
            decode_bootstrap_frame(&frame(&arbitrary_runner)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut arbitrary_setup = bootstrap;
        let untrusted_setup_path = std::path::Path::new(
            arbitrary_setup["sandboxLaunch"]["setupPath"]
                .as_str()
                .expect("setup path"),
        )
        .parent()
        .expect("setup parent")
        .join("untrusted")
        .join("hbs-windows-sandbox-setup.exe");
        arbitrary_setup["sandboxLaunch"]["setupPath"] =
            serde_json::Value::String(untrusted_setup_path.to_string_lossy().into_owned());
        assert_eq!(
            decode_bootstrap_frame(&frame(&arbitrary_setup)),
            Err(BrokerError::InvalidBootstrap),
        );
    }

    #[test]
    fn rejects_unknown_bootstrap_fields_and_non_32_byte_tokens() {
        let mut unknown = valid_bootstrap_json();
        unknown["rendererControlled"] = serde_json::Value::Bool(true);
        assert_eq!(
            decode_bootstrap_frame(&frame(&unknown)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut short_token = valid_bootstrap_json();
        short_token["leaseToken"] = serde_json::Value::String("c2hvcnQ=".to_string());
        assert_eq!(
            decode_bootstrap_frame(&frame(&short_token)),
            Err(BrokerError::InvalidLeaseToken),
        );

        let mut old_schema = valid_bootstrap_json();
        old_schema["schemaVersion"] = serde_json::Value::from(7);
        let old_schema_object = old_schema.as_object_mut().expect("bootstrap object");
        old_schema_object.remove("foregroundTimeoutMs");
        old_schema_object.remove("backgroundLeaseMs");
        old_schema_object.remove("hardSafetyTimeoutMs");
        old_schema_object.insert(
            "executionTimeoutMs".to_string(),
            serde_json::Value::from(120_000),
        );
        assert_eq!(
            decode_bootstrap_frame(&frame(&old_schema)),
            Err(BrokerError::InvalidBootstrap),
        );

        for field in [
            "foregroundTimeoutMs",
            "backgroundLeaseMs",
            "hardSafetyTimeoutMs",
        ] {
            let mut missing_duration = valid_bootstrap_json();
            missing_duration
                .as_object_mut()
                .expect("bootstrap object")
                .remove(field);
            assert_eq!(
                decode_bootstrap_frame(&frame(&missing_duration)),
                Err(BrokerError::InvalidBootstrap),
            );

            for invalid_duration in [0, RUNTIME_COMMAND_HARD_MAX_TIMEOUT_MS + 1] {
                let mut invalid = valid_bootstrap_json();
                invalid[field] = serde_json::Value::from(invalid_duration);
                assert_eq!(
                    decode_bootstrap_frame(&frame(&invalid)),
                    Err(BrokerError::InvalidBootstrap),
                );
            }
        }

        let mut legacy_execution_timeout = valid_bootstrap_json();
        legacy_execution_timeout["executionTimeoutMs"] = serde_json::Value::from(120_000);
        assert_eq!(
            decode_bootstrap_frame(&frame(&legacy_execution_timeout)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut maximum_durations = valid_bootstrap_json();
        for field in [
            "foregroundTimeoutMs",
            "backgroundLeaseMs",
            "hardSafetyTimeoutMs",
        ] {
            maximum_durations[field] = serde_json::Value::from(RUNTIME_COMMAND_HARD_MAX_TIMEOUT_MS);
        }
        let maximum = decode_bootstrap_frame(&frame(&maximum_durations))
            .expect("maximum lifecycle durations");
        assert_eq!(
            maximum.foreground_timeout_ms,
            RUNTIME_COMMAND_HARD_MAX_TIMEOUT_MS,
        );
        assert_eq!(
            maximum.background_lease_ms,
            RUNTIME_COMMAND_HARD_MAX_TIMEOUT_MS,
        );
        assert_eq!(
            maximum.hard_safety_timeout_ms,
            RUNTIME_COMMAND_HARD_MAX_TIMEOUT_MS,
        );

        let mut lease_exceeds_hard_safety = valid_bootstrap_json();
        lease_exceeds_hard_safety["backgroundLeaseMs"] = serde_json::Value::from(600_001);
        assert_eq!(
            decode_bootstrap_frame(&frame(&lease_exceeds_hard_safety)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut missing_terminal = valid_bootstrap_json();
        missing_terminal
            .as_object_mut()
            .expect("bootstrap object")
            .remove("terminalSession");
        assert_eq!(
            decode_bootstrap_frame(&frame(&missing_terminal)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut invalid_terminal = valid_bootstrap_json();
        invalid_terminal["terminalSession"] = serde_json::json!({
            "type": "conpty",
            "columns": 0,
            "rows": 24,
        });
        assert_eq!(
            decode_bootstrap_frame(&frame(&invalid_terminal)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut traversal = valid_bootstrap_json();
        traversal["executablePath"] =
            serde_json::Value::String("C:\\workspace\\..\\secret.exe".to_string());
        assert_eq!(
            decode_bootstrap_frame(&frame(&traversal)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut duplicate_env = valid_bootstrap_json();
        duplicate_env["env"] = serde_json::json!([
            { "key": "PATH", "value": "C:\\trusted" },
            { "key": "Path", "value": "C:\\other" }
        ]);
        assert_eq!(
            decode_bootstrap_frame(&frame(&duplicate_env)),
            Err(BrokerError::InvalidBootstrap),
        );

        let mut mismatched_path = valid_bootstrap_json();
        mismatched_path["env"][1]["value"] = serde_json::Value::String("C:\\Windows".to_string());
        assert!(decode_bootstrap_frame(&frame(&mismatched_path)).is_ok());
    }

    #[test]
    fn shell_environment_accepts_windows_names_without_a_semantic_entry_count_limit() {
        let mut windows_names = valid_bootstrap_json();
        windows_names["env"] = serde_json::json!([
            { "key": "Path", "value": "C:\\SDK\\bin;C:\\Windows\\System32" },
            { "key": "ProgramFiles(x86)", "value": "C:\\Program Files (x86)" }
        ]);
        assert!(decode_bootstrap_frame(&frame(&windows_names)).is_ok());

        let mut many_entries = valid_bootstrap_json();
        many_entries["env"] = serde_json::Value::Array(
            (0..2_048)
                .map(|index| serde_json::json!({ "key": format!("ENV_{index}"), "value": "x" }))
                .collect(),
        );
        assert!(decode_bootstrap_frame(&frame(&many_entries)).is_ok());

        let mut many_arguments = valid_bootstrap_json();
        many_arguments["argv"] = serde_json::Value::Array(
            (0..300)
                .map(|index| serde_json::Value::from(format!("argument-{index}")))
                .collect(),
        );
        assert!(decode_bootstrap_frame(&frame(&many_arguments)).is_ok());
    }

    #[test]
    fn unicode_argv_and_environment_use_windows_utf16_character_limits() {
        for value in ["文".repeat(20_000), "😀".repeat(16_000)] {
            let mut json = valid_bootstrap_json();
            json["argv"] = serde_json::json!([value]);
            json["env"] = serde_json::json!([{ "key": "UNICODE_VALUE", "value": value }]);
            assert!(decode_bootstrap_frame(&frame(&json)).is_ok());
        }
        let mut json = valid_bootstrap_json();
        json["env"] = serde_json::json!([{ "key": "UNICODE_VALUE", "value": "😀".repeat(16_384) }]);
        assert!(decode_bootstrap_frame(&frame(&json)).is_err());
    }

    #[test]
    fn bootstrap_paths_accept_unc_and_reject_noncanonical_windows_authority() {
        let mut unc = valid_bootstrap_json();
        unc["cwd"] = serde_json::Value::String(r"\\server\share\workspace".to_string());
        assert!(decode_bootstrap_frame(&frame(&unc)).is_ok());

        let long_path_tail = ["nested"; 200].join(r"\");
        for long_cwd in [
            format!(r"C:\{long_path_tail}"),
            format!(r"\\server\share\{long_path_tail}"),
        ] {
            assert!(long_cwd.len() > 1024);
            let mut long_path = valid_bootstrap_json();
            long_path["cwd"] = serde_json::Value::String(long_cwd);
            assert!(decode_bootstrap_frame(&frame(&long_path)).is_ok());
        }

        for invalid in [
            r"C:drive-relative",
            r"C:\workspace\file:stream",
            r"\\server\share\file:stream",
            r"\\?\C:\workspace",
            r"\\.\C:\workspace",
            r"\\?\UNC\server\share\workspace",
            r"\\.\pipe\sandbox",
            r"\??\C:\workspace",
        ] {
            let mut bootstrap = valid_bootstrap_json();
            bootstrap["cwd"] = serde_json::Value::String(invalid.to_string());
            assert_eq!(
                decode_bootstrap_frame(&frame(&bootstrap)),
                Err(BrokerError::InvalidBootstrap),
                "accepted invalid bootstrap cwd {invalid:?}"
            );
        }
    }

    #[test]
    fn accepts_legacy_output_accounting_above_the_historical_64_mib_cap() {
        let mut bootstrap = valid_bootstrap_json();
        bootstrap["maxOutputBytes"] = serde_json::Value::from(64 * 1024 * 1024 + 1_u64);
        assert!(decode_bootstrap_frame(&frame(&bootstrap)).is_ok());
    }

    #[test]
    fn rejects_wrong_credentials_and_stale_lease_epochs() {
        let bootstrap = valid_bootstrap();
        let state = BrokerState::from_bootstrap(&bootstrap);
        let mut wrong_token = bootstrap.lease_token;
        wrong_token[0] = 1;

        assert_eq!(
            state.authenticate(&bootstrap.execution_id, &wrong_token, bootstrap.lease_epoch),
            Err(BrokerError::AuthenticationFailed),
        );
        assert_eq!(
            state.authenticate(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch - 1,
            ),
            Err(BrokerError::LeaseReplay),
        );
        assert_eq!(
            state.authenticate(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch,
            ),
            Ok(()),
        );
    }

    #[test]
    fn enters_background_only_with_a_committed_journal_receipt() {
        let bootstrap = valid_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state
            .observe_target_started()
            .expect("target spawn observation");

        let invalid = HandoffCommit {
            journal_sequence: 0,
            aggregate_version: 0,
            journal_event_id: String::new(),
            payload_sha256: "not-a-sha256".to_string(),
        };
        assert_eq!(
            state.commit_background_handoff(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch,
                invalid,
            ),
            Err(BrokerError::HandoffCommitInvalid),
        );
        assert_eq!(state.ownership, OwnershipState::ForegroundOwned);

        let commit = HandoffCommit {
            journal_sequence: 3,
            aggregate_version: 3,
            journal_event_id: format!("runtime-command:{}:event:3", bootstrap.command_id),
            payload_sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                .to_string(),
        };
        assert_eq!(
            state.commit_background_handoff(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch,
                commit.clone(),
            ),
            Ok(bootstrap.lease_epoch + 1),
        );
        assert_eq!(state.ownership, OwnershipState::BackgroundOwned);
        assert_eq!(state.handoff, Some(commit));
        assert_eq!(state.lease_epoch, bootstrap.lease_epoch + 1);
        assert_eq!(state.control_version, 4);
    }

    #[test]
    fn rejects_handoff_receipts_for_a_different_command_or_sequence() {
        let bootstrap = valid_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state
            .observe_target_started()
            .expect("target spawn observation");
        let mismatch = HandoffCommit {
            journal_sequence: 3,
            aggregate_version: 3,
            journal_event_id: "runtime-command:runtime-command-other:event:4".to_string(),
            payload_sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                .to_string(),
        };

        assert_eq!(
            state.commit_background_handoff(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch,
                mismatch,
            ),
            Err(BrokerError::HandoffCommitInvalid),
        );
        assert_eq!(state.ownership, OwnershipState::ForegroundOwned);
    }

    #[test]
    fn advances_the_control_version_through_spawn_handoff_and_settlement() {
        let bootstrap = valid_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        assert_eq!(state.control_version, 1);
        assert_eq!(state.observation, "not_started");

        state.observe_target_started().expect("spawn observation");
        assert_eq!(state.control_version, 2);
        assert_eq!(state.observation, "target_spawn_observed");

        state
            .begin_background_handoff(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch,
                HandoffCommit {
                    journal_sequence: 3,
                    aggregate_version: 3,
                    journal_event_id: format!("runtime-command:{}:event:3", bootstrap.command_id,),
                    payload_sha256:
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                            .to_string(),
                },
            )
            .expect("handoff pending");
        assert_eq!(state.control_version, 3);
        assert_eq!(state.observation, "handoff_pending");
        assert_eq!(state.ownership, OwnershipState::ForegroundOwned);

        state
            .finish_background_handoff()
            .expect("handoff committed");
        assert_eq!(state.control_version, 4);
        assert_eq!(state.observation, "handoff_committed");

        state.request_termination().expect("termination request");
        assert_eq!(state.control_version, 5);
        state.mark_settled().expect("settlement");
        assert_eq!(state.control_version, 6);
        assert_eq!(state.observation, "terminal_observed");
    }

    #[cfg(windows)]
    #[test]
    fn arms_independent_foreground_and_hard_safety_deadlines_only_after_target_start() {
        let mut bootstrap = valid_bootstrap();
        bootstrap.foreground_timeout_ms = 5_000;
        bootstrap.background_lease_ms = 20_000;
        bootstrap.hard_safety_timeout_ms = 60_000;
        let monotonic_started_at = Instant::now();
        let startup_clock = HostClockSnapshot {
            epoch_ms: 1_800_000_000_000,
            monotonic: monotonic_started_at,
        };
        bootstrap.startup_deadline_at_ms = startup_clock.epoch_ms + 30_000;
        let mut state = BrokerState::from_bootstrap_at(&bootstrap, startup_clock);
        assert_eq!(
            state.startup_deadline_at_ms,
            bootstrap.startup_deadline_at_ms,
        );
        assert_eq!(
            state.startup_deadline,
            monotonic_started_at + Duration::from_secs(30),
        );
        assert_eq!(state.foreground_deadline, None);
        assert_eq!(state.hard_safety_deadline, None);

        let target_started_clock = HostClockSnapshot {
            epoch_ms: startup_clock.epoch_ms + 20_000,
            monotonic: monotonic_started_at + Duration::from_secs(20),
        };
        state
            .observe_target_started_at(target_started_clock)
            .expect("target spawn observation");
        let expected_foreground_deadline = target_started_clock.epoch_ms + 5_000;
        let expected_hard_safety_deadline = target_started_clock.epoch_ms + 60_000;
        assert_eq!(
            state.foreground_deadline_at_ms,
            Some(expected_foreground_deadline),
        );
        assert_eq!(
            state.foreground_deadline,
            Some(target_started_clock.monotonic + Duration::from_secs(5)),
        );
        assert_eq!(
            state.hard_safety_deadline_at_ms,
            Some(expected_hard_safety_deadline),
        );
        assert_eq!(
            state.hard_safety_deadline,
            Some(target_started_clock.monotonic + Duration::from_secs(60)),
        );
        assert_eq!(state.background_lease_deadline, None);
        assert_eq!(
            state.effective_safety_deadline_at_ms(),
            expected_hard_safety_deadline,
        );

        let started = super::windows_broker::build_target_started_event(&mut state)
            .expect("target started event");
        let started: serde_json::Value =
            serde_json::from_slice(&started).expect("target started JSON");
        assert_eq!(started["deadlineAtMs"], expected_hard_safety_deadline);
        assert_eq!(
            started["foregroundDeadlineAtMs"],
            expected_foreground_deadline,
        );
        assert_eq!(
            started["hardSafetyDeadlineAtMs"],
            expected_hard_safety_deadline,
        );
        assert!(started.get("backgroundLeaseDeadlineAtMs").is_none());

        let status = build_status_event(&mut state).expect("status event");
        let status: serde_json::Value = serde_json::from_slice(&status).expect("status JSON");
        assert_eq!(status["deadlineAtMs"], expected_hard_safety_deadline);
        assert_eq!(
            status["foregroundDeadlineAtMs"],
            expected_foreground_deadline,
        );
        assert_eq!(
            status["hardSafetyDeadlineAtMs"],
            expected_hard_safety_deadline,
        );
        assert!(status.get("backgroundLeaseDeadlineAtMs").is_none());

        state
            .begin_background_handoff(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch,
                HandoffCommit {
                    journal_sequence: 3,
                    aggregate_version: 3,
                    journal_event_id: format!("runtime-command:{}:event:3", bootstrap.command_id,),
                    payload_sha256:
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                            .to_string(),
                },
            )
            .expect("handoff pending");
        let pending =
            super::windows_broker::build_control_accepted_event(&mut state, "handoff_pending")
                .expect("handoff pending event");
        let pending: serde_json::Value =
            serde_json::from_slice(&pending).expect("handoff pending JSON");
        assert_eq!(pending["deadlineAtMs"], expected_hard_safety_deadline);
        assert_eq!(
            pending["foregroundDeadlineAtMs"],
            expected_foreground_deadline,
        );
        assert_eq!(
            pending["hardSafetyDeadlineAtMs"],
            expected_hard_safety_deadline,
        );
        assert!(pending.get("backgroundLeaseDeadlineAtMs").is_none());

        let handoff_clock = HostClockSnapshot {
            epoch_ms: target_started_clock.epoch_ms + 30_000,
            monotonic: target_started_clock.monotonic + Duration::from_secs(30),
        };
        state
            .finish_background_handoff_at(handoff_clock)
            .expect("handoff commit");
        let expected_background_lease_deadline = target_started_clock.epoch_ms + 50_000;
        let committed =
            super::windows_broker::build_control_accepted_event(&mut state, "handoff_commit")
                .expect("handoff commit event");
        let committed: serde_json::Value =
            serde_json::from_slice(&committed).expect("handoff commit JSON");
        assert_eq!(
            committed["deadlineAtMs"],
            expected_background_lease_deadline,
        );
        assert_eq!(
            committed["foregroundDeadlineAtMs"],
            expected_foreground_deadline,
        );
        assert_eq!(
            committed["hardSafetyDeadlineAtMs"],
            expected_hard_safety_deadline,
        );
        assert_eq!(
            committed["backgroundLeaseDeadlineAtMs"],
            expected_background_lease_deadline,
        );

        let extended_background_lease_deadline = target_started_clock.epoch_ms + 55_000;
        state
            .extend_lease_at(
                &ControlAuthentication {
                    execution_id: bootstrap.execution_id.clone(),
                    lease_token: bootstrap.lease_token,
                    lease_epoch: bootstrap.lease_epoch + 1,
                },
                extended_background_lease_deadline,
                HostClockSnapshot {
                    epoch_ms: target_started_clock.epoch_ms + 31_000,
                    monotonic: target_started_clock.monotonic + Duration::from_secs(31),
                },
            )
            .expect("background lease extension");
        let extended =
            super::windows_broker::build_control_accepted_event(&mut state, "extend_lease")
                .expect("lease extension event");
        let extended: serde_json::Value =
            serde_json::from_slice(&extended).expect("lease extension JSON");
        assert_eq!(extended["deadlineAtMs"], extended_background_lease_deadline,);
        assert_eq!(
            extended["foregroundDeadlineAtMs"],
            expected_foreground_deadline,
        );
        assert_eq!(
            extended["hardSafetyDeadlineAtMs"],
            expected_hard_safety_deadline,
        );
        assert_eq!(
            extended["backgroundLeaseDeadlineAtMs"],
            extended_background_lease_deadline,
        );
    }

    #[test]
    fn implements_sha256_and_hmac_sha256_known_vectors() {
        assert_eq!(
            hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        );
        assert_eq!(
            hex(&hmac_sha256(
                b"key",
                b"The quick brown fox jumps over the lazy dog",
            )),
            "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
        );
    }

    #[test]
    fn handoff_clamps_the_new_background_lease_to_the_immutable_hard_cap() {
        let mut bootstrap = valid_bootstrap();
        bootstrap.foreground_timeout_ms = 10_000;
        bootstrap.background_lease_ms = 120_000;
        bootstrap.hard_safety_timeout_ms = 200_000;
        let target_started_clock = HostClockSnapshot {
            epoch_ms: 1_800_000_000_000,
            monotonic: Instant::now(),
        };
        let mut state = BrokerState::from_bootstrap_at(&bootstrap, target_started_clock);
        state
            .observe_target_started_at(target_started_clock)
            .expect("target spawn observation");
        state
            .begin_background_handoff(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch,
                HandoffCommit {
                    journal_sequence: 3,
                    aggregate_version: 3,
                    journal_event_id: format!("runtime-command:{}:event:3", bootstrap.command_id,),
                    payload_sha256:
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                            .to_string(),
                },
            )
            .expect("handoff pending");
        state
            .finish_background_handoff_at(HostClockSnapshot {
                epoch_ms: target_started_clock.epoch_ms + 150_000,
                monotonic: target_started_clock.monotonic + Duration::from_secs(150),
            })
            .expect("handoff commit");

        assert_eq!(
            state.background_lease_deadline_at_ms,
            state.hard_safety_deadline_at_ms,
        );
        assert_eq!(state.background_lease_deadline, state.hard_safety_deadline,);
        assert_eq!(
            state.effective_safety_deadline_at_ms(),
            target_started_clock.epoch_ms + 200_000,
        );
    }

    #[test]
    fn signs_a_safe_terminal_receipt_and_rejects_tampering() {
        let bootstrap = valid_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state
            .observe_target_started()
            .expect("target spawn observation");
        state.mark_settled().expect("terminal observation");
        let receipt = build_terminal_receipt(
            &bootstrap,
            &state,
            TerminalOutcome {
                broker_event_sequence: 4,
                target_process_spawn_state: "started".to_string(),
                final_state_known: true,
                reason_code: "runtime_command_completed".to_string(),
                windows_error_code: None,
                runner_stage: None,
                setup_issue_codes: Vec::new(),
                exit_code: Some(0),
                signal: None,
                output_bytes: 128,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_000,
            },
        )
        .expect("build signed receipt");
        let serialized = String::from_utf8(receipt.clone()).expect("receipt utf8");

        assert!(verify_terminal_receipt(&receipt, &bootstrap.lease_token));
        assert!(serialized.contains("\"targetProcessSpawnState\":\"started\""));
        assert!(!serialized.contains("echo ok"));
        assert!(!serialized.contains("cmd.exe"));
        assert!(!serialized.contains("C:\\\\workspace"));
        assert!(!serialized.contains(LEASE_TOKEN_BASE64));
        assert!(!serialized.contains("receiptPath"));

        let mut tampered: serde_json::Value =
            serde_json::from_slice(&receipt).expect("parse receipt");
        tampered["payload"]["exitCode"] = serde_json::Value::from(1);
        assert!(!verify_terminal_receipt(
            &serde_json::to_vec(&tampered).expect("serialize tampered receipt"),
            &bootstrap.lease_token,
        ));
    }

    #[cfg(windows)]
    #[test]
    fn preserves_bound_sandbox_evidence_in_reconnect_terminal_unknown_and_receipts() {
        let cases = [
            (
                explicit_full_access_bootstrap(),
                explicit_full_access_evidence(),
            ),
            unelevated_sandbox_case(),
        ];
        for (bootstrap, evidence) in cases {
            let expected_evidence = serde_json::to_value(&evidence).expect("evidence json");
            let mut running = BrokerState::from_bootstrap(&bootstrap);
            running
                .observe_target_started()
                .expect("target spawn observation");
            running
                .bind_sandbox_evidence(
                    &bootstrap.sandbox_launch,
                    bootstrap.terminal_session,
                    Some(evidence.clone()),
                )
                .expect("bind sandbox evidence");

            let started = super::windows_broker::build_target_started_event(&mut running)
                .expect("target started event");
            let started: serde_json::Value =
                serde_json::from_slice(&started).expect("started json");
            assert_eq!(started["sandboxEvidence"], expected_evidence);
            assert_eq!(
                started["deadlineAtMs"],
                running.effective_safety_deadline_at_ms(),
            );
            assert_eq!(
                started["foregroundDeadlineAtMs"],
                running
                    .foreground_deadline_at_ms
                    .expect("foreground deadline"),
            );
            assert_eq!(
                started["hardSafetyDeadlineAtMs"],
                running
                    .hard_safety_deadline_at_ms
                    .expect("hard-safety deadline"),
            );

            let status = build_status_event(&mut running).expect("reconnect status event");
            let status: serde_json::Value = serde_json::from_slice(&status).expect("status json");
            assert_eq!(status["sandboxEvidence"], expected_evidence);
            assert_eq!(
                status["deadlineAtMs"],
                running.effective_safety_deadline_at_ms(),
            );
            assert_eq!(
                status["foregroundDeadlineAtMs"],
                running
                    .foreground_deadline_at_ms
                    .expect("foreground deadline"),
            );
            assert_eq!(
                status["hardSafetyDeadlineAtMs"],
                running
                    .hard_safety_deadline_at_ms
                    .expect("hard-safety deadline"),
            );

            let mut settled = running.clone();
            settled.mark_settled().expect("terminal observation");
            let settled_outcome = TerminalOutcome {
                broker_event_sequence: settled.broker_event_sequence + 1,
                target_process_spawn_state: "started".to_string(),
                final_state_known: true,
                reason_code: "runtime_command_completed".to_string(),
                windows_error_code: None,
                runner_stage: None,
                setup_issue_codes: Vec::new(),
                exit_code: Some(0),
                signal: None,
                output_bytes: 0,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_000,
            };
            let settled_receipt =
                build_terminal_receipt(&bootstrap, &settled, settled_outcome.clone())
                    .expect("settled receipt");
            assert!(verify_terminal_receipt(
                &settled_receipt,
                &bootstrap.lease_token,
            ));
            let settled_receipt: serde_json::Value =
                serde_json::from_slice(&settled_receipt).expect("settled receipt json");
            assert_eq!(
                settled_receipt["payload"]["sandboxEvidence"],
                expected_evidence
            );
            let terminal =
                super::windows_broker::build_terminal_event(&mut settled, &settled_outcome)
                    .expect("terminal event");
            let terminal: serde_json::Value =
                serde_json::from_slice(&terminal).expect("terminal json");
            assert_eq!(terminal["sandboxEvidence"], expected_evidence);
            assert!(terminal.get("deadlineAtMs").is_none());
            assert!(terminal.get("foregroundDeadlineAtMs").is_none());
            assert!(terminal.get("hardSafetyDeadlineAtMs").is_none());
            assert!(terminal.get("backgroundLeaseDeadlineAtMs").is_none());

            let mut unknown = running;
            unknown.mark_unknown().expect("unknown observation");
            let unknown_outcome = TerminalOutcome {
                broker_event_sequence: unknown.broker_event_sequence + 1,
                target_process_spawn_state: "unknown".to_string(),
                final_state_known: false,
                reason_code: "runtime_command_termination_unconfirmed".to_string(),
                windows_error_code: None,
                runner_stage: None,
                setup_issue_codes: Vec::new(),
                exit_code: None,
                signal: None,
                output_bytes: 0,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_001,
            };
            let unknown_receipt =
                build_terminal_receipt(&bootstrap, &unknown, unknown_outcome.clone())
                    .expect("unknown receipt");
            assert!(verify_terminal_receipt(
                &unknown_receipt,
                &bootstrap.lease_token,
            ));
            let unknown_receipt: serde_json::Value =
                serde_json::from_slice(&unknown_receipt).expect("unknown receipt json");
            assert_eq!(
                unknown_receipt["payload"]["sandboxEvidence"],
                expected_evidence
            );
            let unknown_event =
                super::windows_broker::build_terminal_event(&mut unknown, &unknown_outcome)
                    .expect("unknown event");
            let unknown_event: serde_json::Value =
                serde_json::from_slice(&unknown_event).expect("unknown event json");
            assert_eq!(unknown_event["type"], "unknown");
            assert_eq!(unknown_event["sandboxEvidence"], expected_evidence);
            assert!(unknown_event.get("deadlineAtMs").is_none());
            assert!(unknown_event.get("foregroundDeadlineAtMs").is_none());
            assert!(unknown_event.get("hardSafetyDeadlineAtMs").is_none());
            assert!(unknown_event.get("backgroundLeaseDeadlineAtMs").is_none());
        }
    }

    #[test]
    fn enforces_launch_specific_sandbox_evidence_binding_and_not_started_absence() {
        let explicit = explicit_full_access_bootstrap();
        let mut not_started = BrokerState::from_bootstrap(&explicit);
        not_started.mark_settled().expect("not-started settlement");
        let not_started_receipt = build_terminal_receipt(
            &explicit,
            &not_started,
            TerminalOutcome {
                broker_event_sequence: 1,
                target_process_spawn_state: "not_started".to_string(),
                final_state_known: true,
                reason_code: "runtime_command_broker_spawn_failed".to_string(),
                windows_error_code: None,
                runner_stage: None,
                setup_issue_codes: Vec::new(),
                exit_code: None,
                signal: None,
                output_bytes: 0,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_000,
            },
        )
        .expect("not-started receipt");
        let not_started_json: serde_json::Value =
            serde_json::from_slice(&not_started_receipt).expect("not-started json");
        assert!(not_started_json["payload"].get("sandboxEvidence").is_none());

        let mut missing = BrokerState::from_bootstrap(&explicit);
        missing
            .observe_target_started()
            .expect("target spawn observation");
        missing.mark_settled().expect("terminal observation");
        assert_eq!(
            build_terminal_receipt(
                &explicit,
                &missing,
                TerminalOutcome {
                    broker_event_sequence: 1,
                    target_process_spawn_state: "started".to_string(),
                    final_state_known: true,
                    reason_code: "runtime_command_completed".to_string(),
                    windows_error_code: None,
                    runner_stage: None,
                    setup_issue_codes: Vec::new(),
                    exit_code: Some(0),
                    signal: None,
                    output_bytes: 0,
                    output_truncated: false,
                    observed_at_ms: 1_800_000_000_000,
                },
            ),
            Err(BrokerError::ReceiptInvalid),
        );

        let host = valid_bootstrap();
        let mut host_state = BrokerState::from_bootstrap(&host);
        host_state
            .observe_target_started()
            .expect("host target spawn observation");
        assert_eq!(
            host_state.bind_sandbox_evidence(
                &host.sandbox_launch,
                host.terminal_session,
                Some(explicit_full_access_evidence()),
            ),
            Err(BrokerError::InvalidState),
        );

        let mut mismatched = BrokerState::from_bootstrap(&explicit);
        mismatched
            .observe_target_started()
            .expect("explicit target spawn observation");
        let mut wrong_evidence = explicit_full_access_evidence();
        let SandboxExecutionEvidence::ExplicitHostFullAccess { policy_sha256, .. } =
            &mut wrong_evidence
        else {
            unreachable!();
        };
        *policy_sha256 = format!("sha256:{}", "b".repeat(64));
        assert_eq!(
            mismatched.bind_sandbox_evidence(
                &explicit.sandbox_launch,
                explicit.terminal_session,
                Some(wrong_evidence),
            ),
            Err(BrokerError::InvalidState),
        );

        let mut terminal_mismatched = BrokerState::from_bootstrap(&explicit);
        terminal_mismatched
            .observe_target_started()
            .expect("explicit target spawn observation");
        let mut wrong_terminal = explicit_full_access_evidence();
        let SandboxExecutionEvidence::ExplicitHostFullAccess {
            terminal_session, ..
        } = &mut wrong_terminal
        else {
            unreachable!();
        };
        *terminal_session = Some(TerminalSession::Conpty {
            columns: 80,
            rows: 24,
        });
        assert_eq!(
            terminal_mismatched.bind_sandbox_evidence(
                &explicit.sandbox_launch,
                explicit.terminal_session,
                Some(wrong_terminal),
            ),
            Err(BrokerError::InvalidState),
        );
    }

    #[test]
    fn strictly_decodes_and_semantically_verifies_signed_sandbox_evidence() {
        let bootstrap = explicit_full_access_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state
            .observe_target_started()
            .expect("target spawn observation");
        state
            .bind_sandbox_evidence(
                &bootstrap.sandbox_launch,
                bootstrap.terminal_session,
                Some(explicit_full_access_evidence()),
            )
            .expect("bind sandbox evidence");
        state.mark_settled().expect("terminal observation");
        let receipt = build_terminal_receipt(
            &bootstrap,
            &state,
            TerminalOutcome {
                broker_event_sequence: 1,
                target_process_spawn_state: "started".to_string(),
                final_state_known: true,
                reason_code: "runtime_command_completed".to_string(),
                windows_error_code: None,
                runner_stage: None,
                setup_issue_codes: Vec::new(),
                exit_code: Some(0),
                signal: None,
                output_bytes: 0,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_000,
            },
        )
        .expect("sandbox receipt");

        let mut unknown_field: serde_json::Value =
            serde_json::from_slice(&receipt).expect("receipt json");
        unknown_field["payload"]["sandboxEvidence"]["unexpected"] = serde_json::Value::Bool(true);
        assert!(serde_json::from_value::<TerminalReceiptEnvelope>(unknown_field).is_err());

        let mut tampered: TerminalReceiptEnvelope =
            serde_json::from_slice(&receipt).expect("typed receipt");
        let Some(SandboxExecutionEvidence::ExplicitHostFullAccess {
            atomic_job_membership_reverified,
            ..
        }) = tampered.payload.sandbox_evidence.as_mut()
        else {
            panic!("explicit evidence expected");
        };
        *atomic_job_membership_reverified = false;
        let tampered_without_key = serde_json::to_vec(&tampered).expect("tampered receipt");
        assert!(!verify_terminal_receipt(
            &tampered_without_key,
            &bootstrap.lease_token,
        ));
        let semantically_invalid = resign_terminal_receipt(&mut tampered, &bootstrap.lease_token);
        assert!(!verify_terminal_receipt(
            &semantically_invalid,
            &bootstrap.lease_token,
        ));
    }

    #[test]
    fn rejects_receipt_state_contradictions_and_versions_not_started_settlement() {
        let bootstrap = valid_bootstrap();
        let initial = BrokerState::from_bootstrap(&bootstrap);
        let contradictory = TerminalOutcome {
            broker_event_sequence: 1,
            target_process_spawn_state: "not_started".to_string(),
            final_state_known: true,
            reason_code: "runtime_command_broker_spawn_failed".to_string(),
            windows_error_code: None,
            runner_stage: None,
            setup_issue_codes: Vec::new(),
            exit_code: None,
            signal: None,
            output_bytes: 0,
            output_truncated: false,
            observed_at_ms: 1_800_000_000_000,
        };
        assert_eq!(
            build_terminal_receipt(&bootstrap, &initial, contradictory.clone()),
            Err(BrokerError::ReceiptInvalid),
        );

        let mut settled = initial;
        settled.mark_settled().expect("not-started settlement");
        let receipt = build_terminal_receipt(&bootstrap, &settled, contradictory)
            .expect("typed not-started receipt");
        let json: serde_json::Value = serde_json::from_slice(&receipt).expect("receipt json");
        assert_eq!(json["payload"]["controlVersion"], 2);
        assert_eq!(json["payload"]["targetProcessSpawnState"], "not_started");
        assert_eq!(json["payload"]["ownershipState"], "settled");
    }

    #[test]
    fn signs_only_bounded_native_sandbox_failure_diagnostics_for_not_started_receipts() {
        let bootstrap = valid_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state.mark_settled().expect("not-started settlement");
        let receipt = build_terminal_receipt(
            &bootstrap,
            &state,
            TerminalOutcome {
                broker_event_sequence: 1,
                target_process_spawn_state: "not_started".to_string(),
                final_state_known: true,
                reason_code: "runtime_sandbox_acl_refresh_failed".to_string(),
                windows_error_code: Some(5),
                runner_stage: None,
                setup_issue_codes: vec![
                    "acl_provision_failed".to_string(),
                    "runtime_acl_application_failed".to_string(),
                ],
                exit_code: None,
                signal: None,
                output_bytes: 0,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_000,
            },
        )
        .expect("typed sandbox failure receipt");
        let json: serde_json::Value = serde_json::from_slice(&receipt).expect("receipt json");
        assert_eq!(json["payload"]["windowsErrorCode"], 5);
        assert_eq!(
            json["payload"]["setupIssueCodes"],
            serde_json::json!(["acl_provision_failed", "runtime_acl_application_failed"])
        );
        assert!(verify_terminal_receipt(&receipt, &bootstrap.lease_token));

        let runner_receipt = build_terminal_receipt(
            &bootstrap,
            &state,
            TerminalOutcome {
                broker_event_sequence: 1,
                target_process_spawn_state: "not_started".to_string(),
                final_state_known: true,
                reason_code: "runtime_sandbox_policy_root_authority_changed".to_string(),
                windows_error_code: None,
                runner_stage: Some("policy_root_commit_revalidation".to_string()),
                setup_issue_codes: Vec::new(),
                exit_code: None,
                signal: None,
                output_bytes: 0,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_001,
            },
        )
        .expect("bounded runner failure receipt");
        let runner_json: serde_json::Value =
            serde_json::from_slice(&runner_receipt).expect("runner receipt json");
        assert_eq!(
            runner_json["payload"]["runnerStage"],
            "policy_root_commit_revalidation"
        );
        assert!(verify_terminal_receipt(
            &runner_receipt,
            &bootstrap.lease_token
        ));

        let invalid_runner = TerminalOutcome {
            broker_event_sequence: 1,
            target_process_spawn_state: "not_started".to_string(),
            final_state_known: true,
            reason_code: "runtime_sandbox_runner_rejected".to_string(),
            windows_error_code: None,
            runner_stage: Some("attacker_controlled_stage".to_string()),
            setup_issue_codes: Vec::new(),
            exit_code: None,
            signal: None,
            output_bytes: 0,
            output_truncated: false,
            observed_at_ms: 1_800_000_000_002,
        };
        assert_eq!(
            build_terminal_receipt(&bootstrap, &state, invalid_runner),
            Err(BrokerError::ReceiptInvalid)
        );

        let invalid = TerminalOutcome {
            broker_event_sequence: 1,
            target_process_spawn_state: "not_started".to_string(),
            final_state_known: true,
            reason_code: "runtime_command_broker_spawn_failed".to_string(),
            windows_error_code: Some(1385),
            runner_stage: None,
            setup_issue_codes: Vec::new(),
            exit_code: None,
            signal: None,
            output_bytes: 0,
            output_truncated: false,
            observed_at_ms: 1_800_000_000_000,
        };
        assert_eq!(
            build_terminal_receipt(&bootstrap, &state, invalid),
            Err(BrokerError::ReceiptInvalid)
        );
    }

    #[test]
    fn preserves_unconfirmed_unknown_truth_in_a_signed_receipt() {
        let bootstrap = valid_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state.mark_unknown().expect("unknown observation");
        let receipt = build_terminal_receipt(
            &bootstrap,
            &state,
            TerminalOutcome {
                broker_event_sequence: 9,
                target_process_spawn_state: "unknown".to_string(),
                final_state_known: false,
                reason_code: "runtime_command_termination_unconfirmed".to_string(),
                windows_error_code: None,
                runner_stage: None,
                setup_issue_codes: Vec::new(),
                exit_code: None,
                signal: None,
                output_bytes: 0,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_000,
            },
        )
        .expect("unknown receipt");
        let json: serde_json::Value = serde_json::from_slice(&receipt).expect("receipt json");

        assert_eq!(json["payload"]["ownershipState"], "unknown");
        assert_eq!(json["payload"]["targetProcessSpawnState"], "unknown");
        assert_eq!(json["payload"]["finalStateKnown"], false);
        assert!(verify_terminal_receipt(&receipt, &bootstrap.lease_token));
    }

    #[test]
    fn signs_restricted_startup_unknown_without_unavailable_sandbox_evidence() {
        let elevated = elevated_sandbox_bootstrap();
        let unelevated = unelevated_sandbox_case().0;
        for bootstrap in [elevated, unelevated] {
            assert!(!sandbox_evidence_matches_launch(
                &bootstrap.sandbox_launch,
                "started",
                None,
            ));
            let mut state = BrokerState::from_bootstrap(&bootstrap);
            build_status_event(&mut state).expect("authenticated startup status");
            state.mark_unknown().expect("startup outcome unknown");
            let receipt = build_terminal_receipt(
                &bootstrap,
                &state,
                TerminalOutcome {
                    broker_event_sequence: 2,
                    target_process_spawn_state: "unknown".to_string(),
                    final_state_known: false,
                    reason_code: "runtime_sandbox_runner_response_timeout".to_string(),
                    windows_error_code: None,
                    runner_stage: None,
                    setup_issue_codes: Vec::new(),
                    exit_code: None,
                    signal: None,
                    output_bytes: 0,
                    output_truncated: false,
                    observed_at_ms: 1_800_000_000_000,
                },
            )
            .expect("restricted startup unknown receipt");
            let parsed: serde_json::Value =
                serde_json::from_slice(&receipt).expect("unknown receipt json");
            assert_eq!(parsed["payload"]["targetProcessSpawnState"], "unknown");
            assert_eq!(parsed["payload"]["finalStateKnown"], false);
            assert!(parsed["payload"].get("sandboxEvidence").is_none());
            assert!(verify_terminal_receipt(&receipt, &bootstrap.lease_token));
        }
    }

    #[cfg(windows)]
    #[test]
    fn spawn_failure_truth_projects_to_receipt_and_event_without_overclaiming() {
        let bootstrap = elevated_sandbox_bootstrap();
        assert!(super::windows_broker::probe_spawn_failure_truth_projection(
            &bootstrap
        ));
    }

    #[test]
    fn decodes_strict_control_frames_and_rejects_unknown_fields() {
        let bootstrap = valid_bootstrap();
        let hello = serde_json::json!({
            "type": "hello",
            "schemaVersion": 1,
            "executionId": bootstrap.execution_id.clone(),
            "leaseToken": LEASE_TOKEN_BASE64,
            "leaseEpoch": bootstrap.lease_epoch
        });
        assert!(matches!(
            decode_control_frame(&frame(&hello)),
            Ok(ControlRequest::Hello(_)),
        ));

        let close_stdin = serde_json::json!({
            "type": "close_stdin",
            "schemaVersion": BROKER_SCHEMA_VERSION,
            "executionId": bootstrap.execution_id.clone(),
            "leaseToken": LEASE_TOKEN_BASE64,
            "leaseEpoch": bootstrap.lease_epoch,
        });
        assert!(matches!(
            decode_control_frame(&frame(&close_stdin)),
            Ok(ControlRequest::CloseStdin(_)),
        ));

        let resize_terminal = serde_json::json!({
            "type": "resize_terminal",
            "schemaVersion": BROKER_SCHEMA_VERSION,
            "executionId": bootstrap.execution_id,
            "leaseToken": LEASE_TOKEN_BASE64,
            "leaseEpoch": bootstrap.lease_epoch,
            "columns": 120,
            "rows": 40,
        });
        assert!(matches!(
            decode_control_frame(&frame(&resize_terminal)),
            Ok(ControlRequest::ResizeTerminal {
                columns: 120,
                rows: 40,
                ..
            }),
        ));

        let mut invalid_resize = resize_terminal;
        invalid_resize["columns"] = serde_json::Value::from(0);
        assert_eq!(
            decode_control_frame(&frame(&invalid_resize)),
            Err(BrokerError::InvalidControlRequest),
        );

        let mut unknown = hello;
        unknown["pid"] = serde_json::Value::from(4242);
        assert_eq!(
            decode_control_frame(&frame(&unknown)),
            Err(BrokerError::InvalidControlRequest),
        );
    }

    #[cfg(windows)]
    #[test]
    fn pre_spawn_authentication_accepts_only_a_valid_hello() {
        let bootstrap = valid_bootstrap();
        let hello = frame(&serde_json::json!({
            "type": "hello",
            "schemaVersion": BROKER_SCHEMA_VERSION,
            "executionId": bootstrap.execution_id,
            "leaseToken": LEASE_TOKEN_BASE64,
            "leaseEpoch": bootstrap.lease_epoch,
        }));
        let (result, authenticated, spawn_state, outbound) =
            windows_broker::probe_pre_spawn_authentication(&bootstrap, hello);
        assert_eq!(result, Ok(()));
        assert!(authenticated);
        assert_eq!(spawn_state, "not_started");
        let status: serde_json::Value =
            serde_json::from_slice(&outbound.expect("pre-spawn status acknowledgement"))
                .expect("status JSON");
        assert_eq!(status["type"], "status");
        assert_eq!(status["targetProcessSpawnState"], "not_started");
        assert_eq!(status["deadlineAtMs"], bootstrap.startup_deadline_at_ms);
        assert!(status.get("foregroundDeadlineAtMs").is_none());
        assert!(status.get("hardSafetyDeadlineAtMs").is_none());
        assert!(status.get("backgroundLeaseDeadlineAtMs").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn pre_spawn_authentication_rejects_non_hello_without_execution_facts() {
        let bootstrap = valid_bootstrap();
        let status = frame(&serde_json::json!({
            "type": "status",
            "schemaVersion": BROKER_SCHEMA_VERSION,
            "executionId": bootstrap.execution_id,
            "leaseToken": LEASE_TOKEN_BASE64,
            "leaseEpoch": bootstrap.lease_epoch,
        }));
        let (result, authenticated, spawn_state, outbound) =
            windows_broker::probe_pre_spawn_authentication(&bootstrap, status);
        assert_eq!(result, Err("runtime_command_broker_authentication_failed"));
        assert!(!authenticated);
        assert_eq!(spawn_state, "not_started");
        assert!(outbound.is_none());
    }

    #[test]
    fn handoff_arms_and_extends_only_the_background_lease_below_the_hard_cap() {
        let bootstrap = valid_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state
            .observe_target_started()
            .expect("target spawn observation");
        let foreground_deadline = state.foreground_deadline;
        let foreground_deadline_at_ms = state.foreground_deadline_at_ms;
        let hard_safety_deadline = state.hard_safety_deadline;
        let hard_safety_deadline_at_ms = state.hard_safety_deadline_at_ms;
        let authentication = ControlAuthentication {
            execution_id: bootstrap.execution_id.clone(),
            lease_token: bootstrap.lease_token,
            lease_epoch: bootstrap.lease_epoch,
        };

        assert_eq!(
            state.extend_lease(
                &authentication,
                hard_safety_deadline_at_ms.expect("hard-safety deadline") - 1,
            ),
            Err(BrokerError::InvalidState),
        );
        state
            .commit_background_handoff(
                &bootstrap.execution_id,
                &authentication.lease_token,
                authentication.lease_epoch,
                HandoffCommit {
                    journal_sequence: 3,
                    aggregate_version: 3,
                    journal_event_id: format!("runtime-command:{}:event:3", bootstrap.command_id),
                    payload_sha256:
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                            .to_string(),
                },
            )
            .expect("background handoff");
        let armed_background_lease_at_ms = state
            .background_lease_deadline_at_ms
            .expect("background lease deadline");
        let armed_background_lease = state
            .background_lease_deadline
            .expect("background lease deadline");
        assert!(armed_background_lease_at_ms <= hard_safety_deadline_at_ms.unwrap());
        assert!(armed_background_lease <= hard_safety_deadline.unwrap());
        assert_eq!(
            state.effective_safety_deadline_at_ms(),
            armed_background_lease_at_ms,
        );
        let background_authentication = ControlAuthentication {
            lease_epoch: authentication.lease_epoch + 1,
            ..authentication
        };
        assert_eq!(
            state.extend_lease(&background_authentication, armed_background_lease_at_ms - 1,),
            Err(BrokerError::LeaseExtensionInvalid),
        );
        let before_invalid_horizon = state.clone();
        assert_eq!(
            state.extend_lease_at(
                &background_authentication,
                armed_background_lease_at_ms + 60_000,
                HostClockSnapshot {
                    epoch_ms: armed_background_lease_at_ms - 1,
                    monotonic: armed_background_lease,
                },
            ),
            Err(BrokerError::LeaseExtensionInvalid),
        );
        assert_eq!(state, before_invalid_horizon);
        assert_eq!(
            state.extend_lease(
                &background_authentication,
                armed_background_lease_at_ms + 60_000,
            ),
            Ok(()),
        );
        assert_eq!(
            state.background_lease_deadline_at_ms,
            Some(armed_background_lease_at_ms + 60_000),
        );
        assert_eq!(
            state.background_lease_deadline,
            Some(armed_background_lease + Duration::from_secs(60)),
        );
        assert_eq!(state.foreground_deadline, foreground_deadline);
        assert_eq!(state.foreground_deadline_at_ms, foreground_deadline_at_ms);
        assert_eq!(state.hard_safety_deadline, hard_safety_deadline);
        assert_eq!(state.hard_safety_deadline_at_ms, hard_safety_deadline_at_ms,);

        let before_hard_cap_violation = state.clone();
        assert_eq!(
            state.extend_lease(
                &background_authentication,
                hard_safety_deadline_at_ms.unwrap() + 1,
            ),
            Err(BrokerError::LeaseExtensionInvalid),
        );
        assert_eq!(state, before_hard_cap_violation);

        let stale = ControlAuthentication {
            lease_epoch: bootstrap.lease_epoch,
            ..background_authentication
        };
        assert_eq!(
            state.extend_lease(&stale, armed_background_lease_at_ms + 120_000),
            Err(BrokerError::LeaseReplay),
        );
    }

    #[test]
    fn rejects_an_expired_lease_extension_even_after_wall_clock_rollback() {
        let bootstrap = valid_bootstrap();
        let monotonic_started_at = Instant::now();
        let initial_clock = HostClockSnapshot {
            epoch_ms: bootstrap.startup_deadline_at_ms - 10_000,
            monotonic: monotonic_started_at,
        };
        let mut state = BrokerState::from_bootstrap_at(&bootstrap, initial_clock);
        let target_started_clock = HostClockSnapshot {
            epoch_ms: initial_clock.epoch_ms + 1_000,
            monotonic: monotonic_started_at + Duration::from_secs(1),
        };
        state
            .observe_target_started_at(target_started_clock)
            .expect("target spawn observation");
        state
            .begin_background_handoff(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch,
                HandoffCommit {
                    journal_sequence: 3,
                    aggregate_version: 3,
                    journal_event_id: format!("runtime-command:{}:event:3", bootstrap.command_id),
                    payload_sha256:
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                            .to_string(),
                },
            )
            .expect("background handoff pending");
        let handoff_clock = HostClockSnapshot {
            epoch_ms: target_started_clock.epoch_ms + 10_000,
            monotonic: target_started_clock.monotonic + Duration::from_secs(10),
        };
        state
            .finish_background_handoff_at(handoff_clock)
            .expect("background handoff");
        let armed_background_lease_at_ms = state
            .background_lease_deadline_at_ms
            .expect("background lease deadline");
        let armed_background_lease = state
            .background_lease_deadline
            .expect("background lease deadline");
        let authentication = ControlAuthentication {
            execution_id: bootstrap.execution_id.clone(),
            lease_token: bootstrap.lease_token,
            lease_epoch: bootstrap.lease_epoch + 1,
        };
        let before = state.clone();

        assert_eq!(
            state.extend_lease_at(
                &authentication,
                armed_background_lease_at_ms + 60_000,
                HostClockSnapshot {
                    epoch_ms: initial_clock.epoch_ms - 60_000,
                    monotonic: armed_background_lease,
                },
            ),
            Err(BrokerError::LeaseExtensionInvalid),
        );
        assert_eq!(state, before);
    }

    #[test]
    fn termination_confirmation_boundary_is_monotonic_and_absolute() {
        let requested_at = Instant::now();
        let boundary = termination_confirmation_boundary(requested_at);

        assert!(!termination_confirmation_boundary_reached(
            Some(boundary),
            requested_at + Duration::from_millis(999),
        ));
        assert!(termination_confirmation_boundary_reached(
            Some(boundary),
            requested_at + Duration::from_secs(1),
        ));
        assert!(termination_confirmation_boundary_reached(
            Some(boundary),
            requested_at + Duration::from_secs(2),
        ));
    }

    #[cfg(windows)]
    #[test]
    fn projects_both_lifecycle_timeouts_to_the_codex_windows_exit_status() {
        let timeout_facts = [
            (
                TerminationTrigger::HardSafetyDeadlineExceeded,
                "runtime_command_hard_safety_timeout",
            ),
            (
                TerminationTrigger::BackgroundLeaseExpired,
                "runtime_command_background_lease_expired",
            ),
        ];
        for (trigger, reason_code) in timeout_facts {
            assert_eq!(termination_trigger_reason_code(trigger), reason_code);
            assert_eq!(
                super::windows_broker::project_terminal_exit_code(reason_code, true, 1),
                Some(WINDOWS_TIMEOUT_EXIT_CODE),
            );
        }
        assert_eq!(WINDOWS_TIMEOUT_EXIT_CODE, 192);
        assert_eq!(
            super::windows_broker::project_terminal_exit_code("runtime_command_failed", true, 7,),
            Some(7),
        );
        assert_eq!(
            super::windows_broker::project_terminal_exit_code("runtime_command_failed", false, 7,),
            None,
        );
    }

    #[test]
    fn receipt_only_owner_loss_requires_the_exact_reason_and_a_closed_lifeline() {
        assert!(is_receipt_only_owner_loss(
            Some("runtime_command_foreground_owner_lost"),
            false,
        ));
        assert!(!is_receipt_only_owner_loss(
            Some("runtime_command_foreground_owner_lost"),
            true,
        ));
        assert!(!is_receipt_only_owner_loss(
            Some("runtime_command_hard_safety_timeout"),
            false,
        ));
        assert!(!is_receipt_only_owner_loss(None, false));
    }

    #[test]
    fn lifecycle_triggers_keep_foreground_budget_nonfatal_and_preserve_owner_loss() {
        let bootstrap = valid_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        let before_startup_deadline = state
            .startup_deadline
            .checked_sub(Duration::from_millis(1))
            .expect("startup deadline has a prior instant");

        assert_eq!(
            termination_trigger(&state, false, before_startup_deadline),
            Some(TerminationTrigger::ForegroundOwnerLost),
        );
        assert_eq!(
            termination_trigger(&state, true, state.startup_deadline),
            None,
        );

        state
            .observe_target_started()
            .expect("target spawn observation");
        let foreground_deadline = state.foreground_deadline.expect("foreground deadline");
        let hard_safety_deadline = state.hard_safety_deadline.expect("hard-safety deadline");
        assert_eq!(termination_trigger(&state, true, foreground_deadline), None,);
        assert_eq!(
            termination_trigger(&state, true, hard_safety_deadline),
            Some(TerminationTrigger::HardSafetyDeadlineExceeded),
        );
        state
            .commit_background_handoff(
                &bootstrap.execution_id,
                &bootstrap.lease_token,
                bootstrap.lease_epoch,
                HandoffCommit {
                    journal_sequence: 3,
                    aggregate_version: 3,
                    journal_event_id: format!("runtime-command:{}:event:3", bootstrap.command_id),
                    payload_sha256:
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                            .to_string(),
                },
            )
            .expect("background handoff");
        let background_lease_deadline = state
            .background_lease_deadline
            .expect("background lease deadline");
        let before_background_lease_deadline = background_lease_deadline
            .checked_sub(Duration::from_millis(1))
            .expect("background lease deadline has a prior instant");
        assert_eq!(
            termination_trigger(&state, false, before_background_lease_deadline),
            Some(TerminationTrigger::ForegroundOwnerLost),
        );
        assert_eq!(
            termination_trigger(&state, true, background_lease_deadline),
            Some(TerminationTrigger::BackgroundLeaseExpired),
        );
        assert_eq!(
            termination_trigger(&state, true, hard_safety_deadline),
            Some(TerminationTrigger::HardSafetyDeadlineExceeded),
        );
    }

    #[test]
    fn atomically_persists_only_a_verified_safe_receipt() {
        let mut bootstrap = valid_bootstrap();
        let receipt_path = std::env::temp_dir().join(format!(
            "hbs-runtime-command-broker-receipt-{}.json",
            std::process::id(),
        ));
        let _ = std::fs::remove_file(&receipt_path);
        bootstrap.receipt_path = receipt_path.to_string_lossy().to_string();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state
            .observe_target_started()
            .expect("target spawn observation");
        state.mark_settled().expect("terminal observation");
        let receipt = build_terminal_receipt(
            &bootstrap,
            &state,
            TerminalOutcome {
                broker_event_sequence: 5,
                target_process_spawn_state: "started".to_string(),
                final_state_known: true,
                reason_code: "runtime_command_completed".to_string(),
                windows_error_code: None,
                runner_stage: None,
                setup_issue_codes: Vec::new(),
                exit_code: Some(0),
                signal: None,
                output_bytes: 0,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_000,
            },
        )
        .expect("receipt");

        write_atomic_receipt(&bootstrap.receipt_path, &receipt, &bootstrap.lease_token)
            .expect("atomic receipt write");
        let persisted = std::fs::read(&receipt_path).expect("read persisted receipt");
        assert_eq!(persisted, receipt);
        assert!(verify_terminal_receipt(&persisted, &bootstrap.lease_token));
        let leftovers = std::fs::read_dir(receipt_path.parent().expect("receipt parent"))
            .expect("list temp")
            .filter_map(Result::ok)
            .filter(|entry| {
                entry.file_name().to_string_lossy().starts_with(&format!(
                    ".hbs-runtime-command-broker-receipt-{}.",
                    std::process::id(),
                ))
            })
            .count();
        assert_eq!(leftovers, 0);
        std::fs::remove_file(receipt_path).expect("remove receipt");
    }

    #[cfg(windows)]
    #[test]
    fn persisted_terminal_receipt_remains_authoritative_after_delivery_failure_and_owner_loss() {
        let mut bootstrap = valid_bootstrap();
        let receipt_path = std::env::temp_dir().join(format!(
            "hbs-runtime-command-broker-authoritative-receipt-{}-{}.json",
            std::process::id(),
            RECEIPT_TEMP_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        ));
        let _ = std::fs::remove_file(&receipt_path);
        bootstrap.receipt_path = receipt_path.to_string_lossy().to_string();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        state
            .observe_target_started()
            .expect("target spawn observation");
        state.mark_settled().expect("terminal observation");
        let terminal_receipt = build_terminal_receipt(
            &bootstrap,
            &state,
            TerminalOutcome {
                broker_event_sequence: 5,
                target_process_spawn_state: "started".to_string(),
                final_state_known: true,
                reason_code: "runtime_command_completed".to_string(),
                windows_error_code: None,
                runner_stage: None,
                setup_issue_codes: Vec::new(),
                exit_code: Some(0),
                signal: None,
                output_bytes: 64,
                output_truncated: false,
                observed_at_ms: 1_800_000_000_000,
            },
        )
        .expect("terminal receipt");
        write_atomic_receipt(
            &bootstrap.receipt_path,
            &terminal_receipt,
            &bootstrap.lease_token,
        )
        .expect("persist terminal receipt");

        assert_eq!(
            super::windows_broker::settle_persisted_terminal_delivery_failure(false, true),
            Err("runtime_command_output_delivery_unconfirmed"),
        );
        assert_eq!(
            super::windows_broker::settle_persisted_terminal_delivery_failure(true, false),
            Ok(()),
        );

        let persisted = std::fs::read(&receipt_path).expect("read authoritative receipt");
        assert_eq!(persisted, terminal_receipt);
        assert!(verify_terminal_receipt(&persisted, &bootstrap.lease_token));
        let envelope: TerminalReceiptEnvelope =
            serde_json::from_slice(&persisted).expect("decode authoritative receipt");
        assert_eq!(envelope.payload.reason_code, "runtime_command_completed");
        std::fs::remove_file(receipt_path).expect("remove receipt");
    }

    #[test]
    fn atomic_receipt_temp_names_do_not_disclose_a_process_id() {
        let destination = std::path::Path::new(r"C:\safe\receipt.json");
        let temporary = atomic_receipt_temp_path(destination, 1_800_000_000_000, 7)
            .expect("temporary receipt path");
        let name = temporary
            .file_name()
            .and_then(|value| value.to_str())
            .expect("temporary receipt file name");
        assert!(name.starts_with(".hbs-command-receipt-"));
        assert!(name.ends_with(".tmp"));
        assert!(!name.contains("receipt.json"));
        assert!(!name.contains(&format!(".{}.", std::process::id())));
    }

    #[test]
    fn builds_msvcrt_safe_command_lines_and_double_null_environment_blocks() {
        assert_eq!(quote_windows_arg("plain"), "plain");
        assert_eq!(quote_windows_arg("two words"), "\"two words\"");
        assert_eq!(
            quote_windows_arg(r#"quote " inside"#),
            r#""quote \" inside""#,
        );
        assert_eq!(
            build_windows_command_line(
                r"C:\Program Files\tool.exe",
                &["plain".to_string(), "two words".to_string()],
            ),
            r#""C:\Program Files\tool.exe" plain "two words""#,
        );

        let env = BTreeMap::from([
            ("SystemRoot".to_string(), r"C:\Windows".to_string()),
            ("CI".to_string(), "1".to_string()),
        ]);
        let block = build_windows_environment_block(&env);
        assert!(block.ends_with(&[0, 0]));
        let decoded = String::from_utf16_lossy(&block);
        assert!(decoded.starts_with("CI=1\0SystemRoot=C:\\Windows\0"));
    }

    #[test]
    fn emits_pid_free_safe_events_and_base64_only_realtime_output() {
        let bootstrap = valid_bootstrap();
        let mut state = BrokerState::from_bootstrap(&bootstrap);
        let status = build_status_event(&mut state).expect("status event");
        let status_json = String::from_utf8(status).expect("status utf8");
        assert!(status_json.contains("\"type\":\"status\""));
        assert!(status_json.contains(&format!("\"commandId\":\"{}\"", bootstrap.command_id)));
        assert!(status_json.contains(&format!(
            "\"leaseTokenHash\":\"{}\"",
            hex(&sha256(&bootstrap.lease_token)),
        )));
        assert!(status_json.contains("\"controlVersion\":1"));
        assert!(status_json.contains("\"state\":\"foreground_owned\""));
        assert!(status_json.contains("\"observation\":\"not_started\""));
        assert!(status_json.contains("\"targetProcessSpawnState\":\"not_started\""));
        assert!(!status_json.to_ascii_lowercase().contains("pid"));
        assert!(!status_json.contains("cmd.exe"));
        assert!(!status_json.contains("C:\\\\workspace"));

        let output =
            build_output_event(&mut state, "stdout", b"hello\0world").expect("output event");
        let output_json: serde_json::Value = serde_json::from_slice(&output).expect("output json");
        assert_eq!(output_json["type"], "output");
        assert_eq!(output_json["stream"], "stdout");
        assert_eq!(output_json["chunkBase64"], "aGVsbG8Ad29ybGQ=");
        assert_eq!(output_json["brokerEventSequence"], 2);
    }

    #[cfg(windows)]
    #[test]
    fn creates_windows_job_authority_and_current_user_remote_rejecting_pipe() {
        assert!(super::windows_broker::probe_job_authority());
        assert!(super::windows_broker::probe_current_user_named_pipe());
        assert!(super::windows_broker::probe_target_stdio_under_job());
        assert!(super::windows_broker::probe_named_pipe_duplex());
    }

    #[cfg(windows)]
    #[test]
    fn serializes_root_preservation_against_termination_commit() {
        assert!(super::windows_broker::probe_serialized_job_lifecycle());
    }

    #[cfg(windows)]
    #[test]
    fn freezes_preserved_root_output_at_the_bounded_cutoff() {
        assert!(super::windows_broker::probe_root_output_capture_cutoff(
            &valid_bootstrap()
        ));
    }

    #[cfg(windows)]
    #[test]
    fn atomically_assigns_the_suspended_target_to_the_broker_job_before_resume() {
        assert!(super::windows_broker::probe_atomic_suspended_target_job_assignment());
    }

    #[cfg(windows)]
    #[test]
    fn waits_for_every_process_in_the_job_after_the_root_exits() {
        assert!(super::windows_broker::probe_entire_job_tree_settlement());
    }

    #[cfg(windows)]
    #[test]
    fn command_approval_file_id_projection_is_lossless_or_fails_closed() {
        assert!(super::windows_broker::probe_command_approval_file_id_projection());
    }

    #[cfg(windows)]
    #[test]
    fn withholds_all_outbound_facts_until_the_pipe_client_authenticates() {
        assert!(super::windows_broker::probe_named_pipe_authentication_gate());
    }

    #[cfg(windows)]
    #[test]
    fn preserves_critical_capacity_without_reordering_earlier_output() {
        assert!(super::windows_broker::probe_critical_outbound_reservation_preserves_order());
    }

    #[cfg(windows)]
    #[test]
    fn backpressures_a_paused_consumer_without_losing_output_or_reordering_terminal() {
        assert!(super::windows_broker::probe_paused_consumer_preserves_output_and_terminal_order());
    }

    #[cfg(windows)]
    #[test]
    fn preserves_first_byte_latency_and_drains_past_legacy_limits_under_backpressure() {
        assert!(super::windows_broker::probe_output_low_latency_drain_and_timeout());
    }

    #[cfg(windows)]
    #[test]
    fn drains_a_real_sustained_output_target_past_the_legacy_limit_without_starvation() {
        super::windows_broker::probe_sustained_output_target_drains_past_legacy_limit().expect(
            "sustained output probe must drain and finish without output-limit termination",
        );
    }

    #[cfg(windows)]
    #[test]
    fn accepts_cancel_control_while_the_client_has_paused_output_reads() {
        assert!(super::windows_broker::probe_pipe_control_during_blocked_output());
    }

    #[cfg(windows)]
    #[test]
    fn closes_stdin_after_earlier_writes_and_rejects_late_input() {
        assert!(super::windows_broker::probe_stdin_close_is_ordered());
    }

    #[cfg(windows)]
    #[test]
    fn conpty_preserves_stdio_resize_and_exit_code_through_the_broker_chain() {
        assert!(super::windows_broker::probe_conpty_command_stdio_and_resize());
    }

    #[cfg(windows)]
    #[test]
    fn bounds_stdin_and_keeps_cancel_and_timeout_live_when_the_target_does_not_read() {
        assert!(super::windows_broker::probe_bounded_stdin_writer_ack_cancel_and_timeout());
    }

    fn hex(bytes: &[u8]) -> String {
        let mut output = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            use std::fmt::Write as _;
            write!(&mut output, "{byte:02x}").expect("write hex");
        }
        output
    }
}
