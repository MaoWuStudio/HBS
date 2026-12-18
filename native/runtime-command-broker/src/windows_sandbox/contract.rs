// SPDX-License-Identifier: MPL-2.0

use std::io::{self, Read, Write};

use serde::{Deserialize, Serialize};

use super::conpty::TerminalSession;

pub const RUNNER_PROTOCOL_VERSION: u32 = 7;
pub const RUNNER_MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxPolicyRootFilesystemIdentity {
    pub volume_serial_number: String,
    pub file_id: String,
    pub link_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub byte_length: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxPolicyRootKind {
    Directory,
    File,
    FileIdentity,
    ReparsePoint,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxPolicyRootAccess {
    Read,
    Write,
    ReadOnlyCarveout,
    DenyCarveout,
    Namespace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxPolicyRootAuthorityScope {
    TurnSnapshot,
    AdditionalPermissions,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxPolicyRootAuthority {
    pub canonical_path: String,
    pub access: SandboxPolicyRootAccess,
    pub authority_scope: SandboxPolicyRootAuthorityScope,
    pub expected_kind: SandboxPolicyRootKind,
    pub expected_identity: SandboxPolicyRootFilesystemIdentity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunnerEnvironmentEntry {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunnerSpawnRequest {
    pub schema_version: u32,
    pub nonce: String,
    pub expected_runner_sid: String,
    pub policy_sha256: String,
    pub executable_path: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: Vec<RunnerEnvironmentEntry>,
    pub filesystem_capability_sids: Vec<String>,
    pub additional_restricting_sids: Vec<String>,
    pub terminal_session: TerminalSession,
    pub use_private_desktop: bool,
    #[serde(
        default,
        deserialize_with = "deserialize_present_sandbox_policy_root_authorities",
        skip_serializing_if = "Option::is_none"
    )]
    pub sandbox_policy_root_authorities: Option<Vec<SandboxPolicyRootAuthority>>,
    #[serde(
        default,
        deserialize_with = "deserialize_present_u64",
        skip_serializing_if = "Option::is_none"
    )]
    pub authorization_expires_at_ms: Option<u64>,
    #[serde(
        default,
        deserialize_with = "deserialize_present_u64",
        skip_serializing_if = "Option::is_none"
    )]
    pub authorization_expires_at_uptime_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunnerReadyEvidence {
    pub schema_version: u32,
    pub nonce: String,
    pub policy_sha256: String,
    pub runner_process_id: u32,
    pub target_process_id: u32,
    pub runner_account_sid: String,
    pub restricted_token_flags: u32,
    pub restricting_sids_sha256: String,
    pub private_desktop_used: bool,
    pub private_desktop_name: Option<String>,
    pub job_limit_flags: u32,
    pub job_handle: u64,
    pub process_handle: u64,
    pub thread_handle: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunnerFailureStage {
    SpawnRequestValidation,
    RunnerIdentityValidation,
    AuthorizationValidation,
    PolicyRootCapture,
    PolicyRootPreSpawnRevalidation,
    TargetPreparation,
    CommitValidation,
    PolicyRootCommitRevalidation,
    AuthorizationCommitValidation,
    TargetResume,
    PostStartControl,
}

impl RunnerFailureStage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SpawnRequestValidation => "spawn_request_validation",
            Self::RunnerIdentityValidation => "runner_identity_validation",
            Self::AuthorizationValidation => "authorization_validation",
            Self::PolicyRootCapture => "policy_root_capture",
            Self::PolicyRootPreSpawnRevalidation => "policy_root_pre_spawn_revalidation",
            Self::TargetPreparation => "target_preparation",
            Self::CommitValidation => "commit_validation",
            Self::PolicyRootCommitRevalidation => "policy_root_commit_revalidation",
            Self::AuthorizationCommitValidation => "authorization_commit_validation",
            Self::TargetResume => "target_resume",
            Self::PostStartControl => "post_start_control",
        }
    }

    pub fn proves_target_not_resumed_after_commit(self) -> bool {
        matches!(
            self,
            Self::CommitValidation
                | Self::PolicyRootCommitRevalidation
                | Self::AuthorizationCommitValidation
                | Self::TargetResume
        )
    }
}

pub fn is_runner_failure_stage(value: &str) -> bool {
    matches!(
        value,
        "spawn_request_validation"
            | "runner_identity_validation"
            | "authorization_validation"
            | "policy_root_capture"
            | "policy_root_pre_spawn_revalidation"
            | "target_preparation"
            | "commit_validation"
            | "policy_root_commit_revalidation"
            | "authorization_commit_validation"
            | "target_resume"
            | "post_start_control"
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunnerErrorEvidence {
    pub schema_version: u32,
    pub nonce: String,
    pub stage: RunnerFailureStage,
    pub reason_code: String,
    pub windows_error_code: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunnerStartedEvidence {
    pub schema_version: u32,
    pub nonce: String,
    pub target_process_id: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum RunnerParentMessage {
    Spawn { payload: RunnerSpawnRequest },
    Commit,
    Abort,
    ResizeTerminal { columns: u16, rows: u16 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum RunnerChildMessage {
    Ready { payload: RunnerReadyEvidence },
    Started { payload: RunnerStartedEvidence },
    Error { payload: RunnerErrorEvidence },
    Resized { columns: u16, rows: u16 },
}

pub fn write_frame<W: Write, T: Serialize>(mut writer: W, value: &T) -> io::Result<()> {
    let payload = serde_json::to_vec(value)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "runner frame encode failed"))?;
    if payload.is_empty() || payload.len() > RUNNER_MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "runner frame length invalid",
        ));
    }
    writer.write_all(&(payload.len() as u32).to_le_bytes())?;
    writer.write_all(&payload)?;
    writer.flush()
}

pub fn read_frame<R: Read, T: for<'de> Deserialize<'de>>(mut reader: R) -> io::Result<T> {
    let mut header = [0_u8; 4];
    reader.read_exact(&mut header)?;
    let length = u32::from_le_bytes(header) as usize;
    if length == 0 || length > RUNNER_MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "runner frame length invalid",
        ));
    }
    let mut payload = vec![0_u8; length];
    reader.read_exact(&mut payload)?;
    serde_json::from_slice(&payload)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "runner frame decode failed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> RunnerParentMessage {
        RunnerParentMessage::Spawn {
            payload: RunnerSpawnRequest {
                schema_version: RUNNER_PROTOCOL_VERSION,
                nonce: "0123456789abcdef0123456789abcdef".to_string(),
                expected_runner_sid: "S-1-5-21-1-2-3-1001".to_string(),
                policy_sha256: format!("sha256:{}", "a".repeat(64)),
                executable_path: r"C:\Windows\System32\cmd.exe".to_string(),
                argv: vec!["/d".to_string(), "/c".to_string(), "echo ok".to_string()],
                cwd: r"C:\workspace".to_string(),
                env: vec![RunnerEnvironmentEntry {
                    key: "SystemRoot".to_string(),
                    value: r"C:\Windows".to_string(),
                }],
                filesystem_capability_sids: vec!["S-1-15-3-1024-1".to_string()],
                additional_restricting_sids: vec!["S-1-5-21-1-2-3-2001".to_string()],
                terminal_session: TerminalSession::default(),
                use_private_desktop: true,
                sandbox_policy_root_authorities: None,
                authorization_expires_at_ms: None,
                authorization_expires_at_uptime_ms: None,
            },
        }
    }

    #[test]
    fn runner_error_evidence_round_trips_only_a_bounded_failure_stage() {
        let message = RunnerChildMessage::Error {
            payload: RunnerErrorEvidence {
                schema_version: RUNNER_PROTOCOL_VERSION,
                nonce: "0123456789abcdef0123456789abcdef".to_string(),
                stage: RunnerFailureStage::TargetPreparation,
                reason_code: "runtime_sandbox_target_spawn_failed".to_string(),
                windows_error_code: Some(5),
            },
        };
        let encoded = serde_json::to_value(&message).expect("runner error JSON");
        assert_eq!(encoded["payload"]["stage"], "target_preparation");
        assert_eq!(
            serde_json::from_value::<RunnerChildMessage>(encoded).expect("runner error frame"),
            message
        );

        let mut arbitrary = serde_json::to_value(&message).expect("runner error JSON");
        arbitrary["payload"]["stage"] = serde_json::Value::from("attacker_controlled_stage");
        assert!(serde_json::from_value::<RunnerChildMessage>(arbitrary).is_err());
    }

    #[test]
    fn strict_runner_frame_round_trip() {
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &request()).expect("encode");
        let decoded: RunnerParentMessage = read_frame(bytes.as_slice()).expect("decode");
        assert_eq!(decoded, request());
        let encoded = serde_json::to_value(request()).expect("runner JSON");
        let payload = &encoded["payload"];
        assert_eq!(payload["schemaVersion"], RUNNER_PROTOCOL_VERSION);
        assert!(payload.get("authorizationExpiresAtMs").is_none());
        assert!(payload.get("authorizationExpiresAtUptimeMs").is_none());
        assert!(payload.get("sandboxPolicyRootAuthorities").is_none());

        let mut authorized = request();
        let RunnerParentMessage::Spawn { payload } = &mut authorized else {
            unreachable!();
        };
        payload.authorization_expires_at_ms = Some(1_900_000_000_000);
        payload.authorization_expires_at_uptime_ms = Some(9_000_000);
        let mut authorized_bytes = Vec::new();
        write_frame(&mut authorized_bytes, &authorized).expect("encode authorized runner request");
        let decoded_authorized: RunnerParentMessage =
            read_frame(authorized_bytes.as_slice()).expect("decode authorized runner request");
        assert_eq!(decoded_authorized, authorized);

        let mut overlay = authorized.clone();
        let RunnerParentMessage::Spawn { payload } = &mut overlay else {
            unreachable!();
        };
        payload.sandbox_policy_root_authorities = Some(vec![SandboxPolicyRootAuthority {
            canonical_path: r"D:\outside".to_string(),
            access: SandboxPolicyRootAccess::Write,
            authority_scope: SandboxPolicyRootAuthorityScope::AdditionalPermissions,
            expected_kind: SandboxPolicyRootKind::Directory,
            expected_identity: SandboxPolicyRootFilesystemIdentity {
                volume_serial_number: "0000000000000001".to_string(),
                file_id: "00000000000000000000000000000002".to_string(),
                link_count: 1,
                sha256: None,
                byte_length: None,
            },
        }]);
        let mut overlay_bytes = Vec::new();
        write_frame(&mut overlay_bytes, &overlay).expect("encode overlay runner request");
        let decoded_overlay: RunnerParentMessage =
            read_frame(overlay_bytes.as_slice()).expect("decode overlay runner request");
        assert_eq!(decoded_overlay, overlay);

        let mut default_desktop = request();
        let RunnerParentMessage::Spawn { payload } = &mut default_desktop else {
            unreachable!();
        };
        payload.use_private_desktop = false;
        let mut default_bytes = Vec::new();
        write_frame(&mut default_bytes, &default_desktop).expect("encode default desktop");
        let decoded_default: RunnerParentMessage =
            read_frame(default_bytes.as_slice()).expect("decode default desktop");
        assert_eq!(decoded_default, default_desktop);
    }

    #[test]
    fn runner_frame_accepts_payloads_between_one_and_eight_mib() {
        let mut large = request();
        let RunnerParentMessage::Spawn { payload } = &mut large else {
            unreachable!();
        };
        payload.env = (0..300)
            .map(|index| RunnerEnvironmentEntry {
                key: format!("LARGE_ENVIRONMENT_ENTRY_{index}"),
                value: "x".repeat(4_096),
            })
            .collect();

        let mut bytes = Vec::new();
        write_frame(&mut bytes, &large).expect("encode frame larger than one MiB");
        assert!(bytes.len() > 1024 * 1024);
        assert!(bytes.len() <= RUNNER_MAX_FRAME_BYTES + 4);
        let decoded: RunnerParentMessage =
            read_frame(bytes.as_slice()).expect("decode large frame");
        assert_eq!(decoded, large);
    }

    #[test]
    fn rejects_unknown_fields_and_oversized_frames() {
        let mut value = serde_json::to_value(request()).expect("value");
        value["extra"] = serde_json::json!(true);
        let payload = serde_json::to_vec(&value).expect("payload");
        let mut frame = Vec::new();
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&payload);
        assert!(read_frame::<_, RunnerParentMessage>(frame.as_slice()).is_err());

        for null_field in ["authorizationExpiresAtMs", "authorizationExpiresAtUptimeMs"] {
            let mut value = serde_json::to_value(request()).expect("value");
            value["payload"][null_field] = serde_json::Value::Null;
            let payload = serde_json::to_vec(&value).expect("payload");
            let mut frame = Vec::new();
            frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            frame.extend_from_slice(&payload);
            assert!(read_frame::<_, RunnerParentMessage>(frame.as_slice()).is_err());
        }

        let mut null_roots = serde_json::to_value(request()).expect("value");
        null_roots["payload"]["sandboxPolicyRootAuthorities"] = serde_json::Value::Null;
        let payload = serde_json::to_vec(&null_roots).expect("payload");
        let mut frame = Vec::new();
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&payload);
        assert!(read_frame::<_, RunnerParentMessage>(frame.as_slice()).is_err());

        let oversized = (RUNNER_MAX_FRAME_BYTES as u32 + 1).to_le_bytes();
        assert!(read_frame::<_, RunnerParentMessage>(oversized.as_slice()).is_err());
    }
}
