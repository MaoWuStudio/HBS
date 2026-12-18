// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{self, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};
use std::ptr::{null, null_mut};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use windows_sys::Win32::Foundation::{
    GetLastError, ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED, HANDLE, INVALID_HANDLE_VALUE,
    WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::TOKEN_QUERY;
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_READ, FILE_GENERIC_WRITE, OPEN_EXISTING,
};
use windows_sys::Win32::System::JobObjects::TerminateJobObject;
use windows_sys::Win32::System::Pipes::PeekNamedPipe;
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, OpenProcessToken, ResumeThread, WaitForSingleObject,
};

use super::authorization::LaunchAuthorizationDeadline;
use super::conpty::{ConptyInstance, TerminalSession, TerminalSize};
use super::contract::{
    read_frame, write_frame, RunnerChildMessage, RunnerErrorEvidence, RunnerFailureStage,
    RunnerParentMessage, RunnerReadyEvidence, RunnerSpawnRequest, RunnerStartedEvidence,
    RUNNER_PROTOCOL_VERSION,
};
use super::hide_users::hide_current_sandbox_profile;
use super::process::{
    ensure_launch_authorization_current, inspect_job_limit_flags,
    spawn_restricted_conpty_process_suspended, spawn_restricted_process_suspended,
    token_user_sid_string, FailedTargetSpawnState, NativeSandboxError, OwnedHandle,
    SANDBOX_JOB_LIMIT_FLAGS,
};
use super::sandbox_policy_root_authority::{
    validate_sandbox_policy_root_authorities, PinnedSandboxPolicyRootAuthorities,
};
use super::windows_path::is_safe_windows_absolute_path;

const PIPE_PREFIX: &str = r"\\.\pipe\hbs-sandbox-runner-";
const RUNNER_COMMIT_TIMEOUT_MS: u32 = 10_000;
const CONPTY_OUTPUT_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

struct ConptyBridges {
    output_done: Receiver<()>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerArguments {
    pub control_pipe: String,
    pub stdin_pipe: String,
    pub stdout_pipe: String,
    pub stderr_pipe: String,
    pub nonce: String,
}

pub fn parse_runner_arguments<I>(arguments: I) -> Result<RunnerArguments, &'static str>
where
    I: IntoIterator<Item = String>,
{
    let mut values = BTreeMap::new();
    for argument in arguments {
        let Some((key, value)) = argument.split_once('=') else {
            return Err("runtime_sandbox_runner_arguments_invalid");
        };
        if !matches!(
            key,
            "--control-pipe" | "--stdin-pipe" | "--stdout-pipe" | "--stderr-pipe" | "--nonce"
        ) || value.is_empty()
            || values.insert(key.to_string(), value.to_string()).is_some()
        {
            return Err("runtime_sandbox_runner_arguments_invalid");
        }
    }
    if values.len() != 5 {
        return Err("runtime_sandbox_runner_arguments_invalid");
    }
    let control_pipe = values.remove("--control-pipe").unwrap_or_default();
    let stdin_pipe = values.remove("--stdin-pipe").unwrap_or_default();
    let stdout_pipe = values.remove("--stdout-pipe").unwrap_or_default();
    let stderr_pipe = values.remove("--stderr-pipe").unwrap_or_default();
    let nonce = values.remove("--nonce").unwrap_or_default();
    if ![&control_pipe, &stdin_pipe, &stdout_pipe, &stderr_pipe]
        .into_iter()
        .all(|value| is_safe_runner_pipe_name(value))
        || !is_nonce(&nonce)
    {
        return Err("runtime_sandbox_runner_arguments_invalid");
    }
    Ok(RunnerArguments {
        control_pipe,
        stdin_pipe,
        stdout_pipe,
        stderr_pipe,
        nonce,
    })
}

pub fn run_from_process_arguments() -> Result<(), &'static str> {
    let arguments = parse_runner_arguments(std::env::args().skip(1))?;
    run(arguments)
}

pub fn run(arguments: RunnerArguments) -> Result<(), &'static str> {
    hide_current_sandbox_profile();
    let mut control = open_pipe(
        &arguments.control_pipe,
        FILE_GENERIC_READ | FILE_GENERIC_WRITE,
    )
    .map_err(|_| "runtime_sandbox_runner_control_pipe_failed")?;
    let stdin = open_pipe(&arguments.stdin_pipe, FILE_GENERIC_READ)
        .map_err(|_| "runtime_sandbox_runner_stdio_pipe_failed")?;
    let stdout = open_pipe(&arguments.stdout_pipe, FILE_GENERIC_WRITE)
        .map_err(|_| "runtime_sandbox_runner_stdio_pipe_failed")?;
    let stderr = open_pipe(&arguments.stderr_pipe, FILE_GENERIC_WRITE)
        .map_err(|_| "runtime_sandbox_runner_stdio_pipe_failed")?;

    let message = match read_frame::<_, RunnerParentMessage>(&mut control) {
        Ok(message) => message,
        Err(_) => {
            send_error(
                &mut control,
                &arguments.nonce,
                RunnerFailureStage::SpawnRequestValidation,
                "runtime_sandbox_runner_spawn_frame_invalid",
                None,
            );
            return Err("runtime_sandbox_runner_spawn_frame_invalid");
        }
    };
    let RunnerParentMessage::Spawn { payload } = message else {
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::SpawnRequestValidation,
            "runtime_sandbox_runner_spawn_frame_invalid",
            None,
        );
        return Err("runtime_sandbox_runner_spawn_frame_invalid");
    };
    if let Err(reason_code) = validate_spawn_request(&payload, &arguments.nonce) {
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::SpawnRequestValidation,
            reason_code,
            None,
        );
        return Err(reason_code);
    }

    let observed_runner_sid = current_process_user_sid().map_err(|error| {
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::RunnerIdentityValidation,
            error.reason_code,
            error.windows_error_code,
        );
        error.reason_code
    })?;
    if !observed_runner_sid.eq_ignore_ascii_case(&payload.expected_runner_sid) {
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::RunnerIdentityValidation,
            "runtime_sandbox_runner_identity_mismatch",
            None,
        );
        return Err("runtime_sandbox_runner_identity_mismatch");
    }

    let authorization_deadline = LaunchAuthorizationDeadline::from_wire(
        payload.authorization_expires_at_ms,
        payload.authorization_expires_at_uptime_ms,
    )
    .map_err(|reason_code| {
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::AuthorizationValidation,
            reason_code,
            None,
        );
        reason_code
    })?;

    let sandbox_policy_root_authorities = match payload.sandbox_policy_root_authorities.as_deref() {
        Some(authorities) => Some(
            PinnedSandboxPolicyRootAuthorities::capture_for_runner(authorities).map_err(
                |reason_code| {
                    send_error(
                        &mut control,
                        &arguments.nonce,
                        RunnerFailureStage::PolicyRootCapture,
                        reason_code,
                        None,
                    );
                    reason_code
                },
            )?,
        ),
        None => None,
    };

    let environment = payload
        .env
        .iter()
        .map(|entry| (entry.key.clone(), entry.value.clone()))
        .collect::<BTreeMap<_, _>>();
    if let Some(authorities) = sandbox_policy_root_authorities.as_ref() {
        authorities.verify_unchanged().map_err(|reason_code| {
            send_error(
                &mut control,
                &arguments.nonce,
                RunnerFailureStage::PolicyRootPreSpawnRevalidation,
                reason_code,
                None,
            );
            reason_code
        })?;
    }
    let mut spawned = match payload.terminal_session {
        TerminalSession::Pipes { .. } => spawn_restricted_process_suspended(
            &payload.expected_runner_sid,
            &payload.filesystem_capability_sids,
            &payload.additional_restricting_sids,
            &payload.executable_path,
            &payload.argv,
            &payload.cwd,
            &environment,
            stdin.as_raw_handle() as HANDLE,
            stdout.as_raw_handle() as HANDLE,
            stderr.as_raw_handle() as HANDLE,
            payload.use_private_desktop,
            authorization_deadline,
        ),
        TerminalSession::Conpty { columns, rows } => spawn_restricted_conpty_process_suspended(
            &payload.expected_runner_sid,
            &payload.filesystem_capability_sids,
            &payload.additional_restricting_sids,
            &payload.executable_path,
            &payload.argv,
            &payload.cwd,
            &environment,
            TerminalSize::new(columns, rows).map_err(|error| {
                send_error(
                    &mut control,
                    &arguments.nonce,
                    RunnerFailureStage::TargetPreparation,
                    error.reason_code,
                    error.windows_error_code,
                );
                error.reason_code
            })?,
            payload.use_private_desktop,
            authorization_deadline,
        ),
    }
    .map_err(|error| {
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::TargetPreparation,
            error.reason_code,
            error.windows_error_code,
        );
        error.reason_code
    })?;
    let (mut conpty, conpty_bridges) = if let Some(mut conpty) = spawned.conpty.take() {
        let bridges = start_conpty_bridges(stdin, stdout, &mut conpty).map_err(|error| {
            send_error(
                &mut control,
                &arguments.nonce,
                RunnerFailureStage::TargetPreparation,
                error.reason_code,
                error.windows_error_code,
            );
            error.reason_code
        })?;
        (Some(conpty), Some(bridges))
    } else {
        (None, None)
    };
    let job_limit_flags = inspect_job_limit_flags(spawned.job.raw()).map_err(|error| {
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::TargetPreparation,
            error.reason_code,
            error.windows_error_code,
        );
        error.reason_code
    })?;
    if job_limit_flags != SANDBOX_JOB_LIMIT_FLAGS {
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::TargetPreparation,
            "runtime_sandbox_job_limits_unconfirmed",
            None,
        );
        return Err("runtime_sandbox_job_limits_unconfirmed");
    }

    let ready = RunnerChildMessage::Ready {
        payload: RunnerReadyEvidence {
            schema_version: RUNNER_PROTOCOL_VERSION,
            nonce: arguments.nonce.clone(),
            policy_sha256: payload.policy_sha256.clone(),
            runner_process_id: std::process::id(),
            target_process_id: spawned.process_id,
            runner_account_sid: spawned.token_evidence.user_sid.clone(),
            restricted_token_flags: spawned.token_evidence.flags,
            restricting_sids_sha256: spawned.token_evidence.restricting_sids_sha256.clone(),
            private_desktop_used: spawned.desktop.private_desktop_used(),
            private_desktop_name: spawned.desktop.private_desktop_name().map(str::to_string),
            job_limit_flags,
            job_handle: spawned.job.raw() as usize as u64,
            process_handle: spawned.process.raw() as usize as u64,
            thread_handle: spawned.thread.raw() as usize as u64,
        },
    };
    if write_frame(&mut control, &ready).is_err() {
        unsafe {
            TerminateJobObject(spawned.job.raw(), 1);
        }
        return Err("runtime_sandbox_runner_ready_write_failed");
    }

    let control_handle = control.as_raw_handle() as HANDLE;
    let commit_deadline = std::time::Instant::now()
        .checked_add(Duration::from_millis(RUNNER_COMMIT_TIMEOUT_MS as u64))
        .ok_or("runtime_sandbox_runner_commit_timeout")?;
    let committed = loop {
        if !control_pipe_connected(control_handle) {
            break false;
        }
        let mut available = 0_u32;
        if unsafe {
            PeekNamedPipe(
                control_handle,
                null_mut(),
                0,
                null_mut(),
                &mut available,
                null_mut(),
            )
        } == 0
        {
            break false;
        }
        if available >= 4 {
            match read_frame::<_, RunnerParentMessage>(&mut control) {
                Ok(RunnerParentMessage::Commit) => break true,
                Ok(RunnerParentMessage::Abort) | Err(_) => break false,
                Ok(
                    RunnerParentMessage::Spawn { .. } | RunnerParentMessage::ResizeTerminal { .. },
                ) => break false,
            }
        }
        if std::time::Instant::now() >= commit_deadline {
            break false;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    if !committed {
        unsafe {
            TerminateJobObject(spawned.job.raw(), 1);
        }
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::CommitValidation,
            "runtime_sandbox_runner_commit_missing",
            None,
        );
        return Err("runtime_sandbox_runner_commit_missing");
    }
    if let Some(authorities) = sandbox_policy_root_authorities.as_ref() {
        if let Err(reason_code) = authorities.verify_unchanged() {
            unsafe {
                TerminateJobObject(spawned.job.raw(), 1);
            }
            send_error(
                &mut control,
                &arguments.nonce,
                RunnerFailureStage::PolicyRootCommitRevalidation,
                reason_code,
                None,
            );
            return Err(reason_code);
        }
    }
    if let Err(error) = ensure_launch_authorization_current(authorization_deadline) {
        unsafe {
            TerminateJobObject(spawned.job.raw(), 1);
        }
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::AuthorizationCommitValidation,
            error.reason_code,
            error.windows_error_code,
        );
        return Err(error.reason_code);
    }
    if unsafe { ResumeThread(spawned.thread.raw()) } == u32::MAX {
        let windows_error_code = unsafe { GetLastError() };
        unsafe {
            TerminateJobObject(spawned.job.raw(), 1);
        }
        send_error(
            &mut control,
            &arguments.nonce,
            RunnerFailureStage::TargetResume,
            "runtime_sandbox_runner_resume_failed",
            Some(windows_error_code),
        );
        return Err("runtime_sandbox_runner_resume_failed");
    }
    if write_frame(
        &mut control,
        &RunnerChildMessage::Started {
            payload: RunnerStartedEvidence {
                schema_version: RUNNER_PROTOCOL_VERSION,
                nonce: arguments.nonce.clone(),
                target_process_id: spawned.process_id,
            },
        },
    )
    .is_err()
    {
        unsafe {
            TerminateJobObject(spawned.job.raw(), 1);
        }
        return Err("runtime_sandbox_runner_started_write_failed");
    }

    loop {
        let wait = unsafe { WaitForSingleObject(spawned.process.raw(), 25) };
        if wait == WAIT_OBJECT_0 {
            break;
        }
        if wait != WAIT_TIMEOUT || !control_pipe_connected(control_handle) {
            unsafe {
                TerminateJobObject(spawned.job.raw(), 1);
            }
            if wait != WAIT_TIMEOUT {
                return Err("runtime_sandbox_runner_wait_failed");
            }
            return Err("runtime_sandbox_runner_parent_lost");
        }
        if let Err(reason_code) =
            process_post_start_control(&mut control, &arguments.nonce, conpty.as_ref())
        {
            unsafe {
                TerminateJobObject(spawned.job.raw(), 1);
            }
            return Err(reason_code);
        }
    }
    if let Some(conpty) = conpty.take() {
        conpty.close_in_background();
    }
    if let Some(bridges) = conpty_bridges {
        let _ = bridges
            .output_done
            .recv_timeout(CONPTY_OUTPUT_DRAIN_TIMEOUT);
    }
    Ok(())
}

fn start_conpty_bridges(
    mut parent_stdin: File,
    mut parent_stdout: File,
    conpty: &mut ConptyInstance,
) -> Result<ConptyBridges, NativeSandboxError> {
    let input_handle = conpty.take_input_write()?.into_raw();
    let output_handle = conpty.take_output_read()?.into_raw();
    let mut conpty_input = unsafe { File::from_raw_handle(input_handle as RawHandle) };
    let mut conpty_output = unsafe { File::from_raw_handle(output_handle as RawHandle) };
    std::thread::spawn(move || {
        let _ = io::copy(&mut parent_stdin, &mut conpty_input);
        let _ = conpty_input.flush();
    });
    let (output_done_tx, output_done) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let _ = io::copy(&mut conpty_output, &mut parent_stdout);
        let _ = parent_stdout.flush();
        let _ = output_done_tx.send(());
    });
    Ok(ConptyBridges { output_done })
}

fn process_post_start_control(
    control: &mut File,
    nonce: &str,
    conpty: Option<&ConptyInstance>,
) -> Result<(), &'static str> {
    let handle = control.as_raw_handle() as HANDLE;
    loop {
        let mut available = 0_u32;
        if unsafe {
            PeekNamedPipe(
                handle,
                null_mut(),
                0,
                null_mut(),
                &mut available,
                null_mut(),
            )
        } == 0
        {
            return Err("runtime_sandbox_runner_parent_lost");
        }
        if available < 4 {
            return Ok(());
        }
        let message = read_frame::<_, RunnerParentMessage>(&mut *control)
            .map_err(|_| "runtime_sandbox_runner_control_frame_invalid")?;
        let RunnerParentMessage::ResizeTerminal { columns, rows } = message else {
            send_error(
                control,
                nonce,
                RunnerFailureStage::PostStartControl,
                "runtime_sandbox_runner_control_frame_invalid",
                None,
            );
            return Err("runtime_sandbox_runner_control_frame_invalid");
        };
        let result = conpty
            .ok_or_else(|| NativeSandboxError::plain("runtime_command_conpty_resize_unavailable"))
            .and_then(|conpty| conpty.resize(TerminalSize { columns, rows }));
        if let Err(error) = result {
            send_error(
                control,
                nonce,
                RunnerFailureStage::PostStartControl,
                error.reason_code,
                error.windows_error_code,
            );
            return Err(error.reason_code);
        }
        write_frame(
            &mut *control,
            &RunnerChildMessage::Resized { columns, rows },
        )
        .map_err(|_| "runtime_sandbox_runner_control_write_failed")?;
    }
}

fn validate_spawn_request(
    request: &RunnerSpawnRequest,
    expected_nonce: &str,
) -> Result<(), &'static str> {
    if request.schema_version != RUNNER_PROTOCOL_VERSION
        || request.nonce != expected_nonce
        || !is_nonce(&request.nonce)
        || !is_policy_hash(&request.policy_sha256)
        || !is_safe_sid(&request.expected_runner_sid)
        || !is_safe_windows_absolute_path(&request.executable_path)
        || !is_safe_windows_absolute_path(&request.cwd)
        || request.filesystem_capability_sids.is_empty()
        || request.terminal_session.validate().is_err()
        || request
            .sandbox_policy_root_authorities
            .as_deref()
            .is_some_and(|authorities| {
                validate_sandbox_policy_root_authorities(authorities).is_err()
            })
    {
        return Err("runtime_sandbox_runner_spawn_request_invalid");
    }
    if request
        .argv
        .iter()
        .any(|value| value.encode_utf16().count() > 32_767 || value.contains('\0'))
        || request
            .filesystem_capability_sids
            .iter()
            .chain(request.additional_restricting_sids.iter())
            .any(|value| !is_safe_sid(value))
    {
        return Err("runtime_sandbox_runner_spawn_request_invalid");
    }
    let restricting_set = request
        .filesystem_capability_sids
        .iter()
        .chain(request.additional_restricting_sids.iter())
        .map(|value| value.to_ascii_uppercase())
        .collect::<BTreeSet<_>>();
    if restricting_set.len()
        != request.filesystem_capability_sids.len() + request.additional_restricting_sids.len()
    {
        return Err("runtime_sandbox_runner_spawn_request_invalid");
    }
    let mut environment_keys = BTreeSet::new();
    for entry in &request.env {
        if !is_safe_environment_key(&entry.key)
            || entry.value.encode_utf16().count() > 32_767
            || entry.value.contains('\0')
            || !environment_keys.insert(entry.key.to_ascii_uppercase())
        {
            return Err("runtime_sandbox_runner_spawn_request_invalid");
        }
    }
    Ok(())
}

fn current_process_user_sid() -> Result<String, NativeSandboxError> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(NativeSandboxError {
            reason_code: "runtime_sandbox_runner_token_open_failed",
            windows_error_code: Some(unsafe { GetLastError() }),
            runner_stage: None,
            target_process_spawn_state: FailedTargetSpawnState::NotStarted,
            setup_issue_codes: Vec::new(),
        });
    }
    let token = OwnedHandle::new(token, "runtime_sandbox_runner_token_open_failed")?;
    token_user_sid_string(token.raw())
}

fn open_pipe(name: &str, access: u32) -> io::Result<File> {
    let name = to_wide(name);
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            access,
            0,
            null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        )
    };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::from_raw_os_error(unsafe {
            GetLastError() as i32
        }));
    }
    Ok(unsafe { File::from_raw_handle(handle as RawHandle) })
}

fn send_error(
    control: &mut File,
    nonce: &str,
    stage: RunnerFailureStage,
    reason_code: &'static str,
    windows_error_code: Option<u32>,
) {
    let _ = write_frame(
        control,
        &RunnerChildMessage::Error {
            payload: RunnerErrorEvidence {
                schema_version: RUNNER_PROTOCOL_VERSION,
                nonce: nonce.to_string(),
                stage,
                reason_code: reason_code.to_string(),
                windows_error_code,
            },
        },
    );
}

fn control_pipe_connected(handle: HANDLE) -> bool {
    let mut available = 0_u32;
    if unsafe {
        PeekNamedPipe(
            handle,
            null_mut(),
            0,
            null_mut(),
            &mut available,
            null_mut(),
        )
    } != 0
    {
        return true;
    }
    !matches!(
        unsafe { GetLastError() },
        ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED
    )
}

fn is_safe_runner_pipe_name(value: &str) -> bool {
    value.starts_with(PIPE_PREFIX)
        && value.len() > PIPE_PREFIX.len()
        && value.len() <= PIPE_PREFIX.len() + 96
        && value[PIPE_PREFIX.len()..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn is_nonce(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_policy_hash(value: &str) -> bool {
    value.len() == 71
        && value.starts_with("sha256:")
        && value[7..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn is_safe_sid(value: &str) -> bool {
    value.len() >= 7
        && value.len() <= 184
        && value.starts_with("S-1-")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'-' || byte == b'S')
}

fn is_safe_environment_key(value: &str) -> bool {
    !value.is_empty() && value.len() <= 32_767 && !value.contains(['=', '\0', '\r', '\n'])
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_args() -> Vec<String> {
        vec![
            format!("--control-pipe={PIPE_PREFIX}a-control"),
            format!("--stdin-pipe={PIPE_PREFIX}a-stdin"),
            format!("--stdout-pipe={PIPE_PREFIX}a-stdout"),
            format!("--stderr-pipe={PIPE_PREFIX}a-stderr"),
            "--nonce=0123456789abcdef0123456789abcdef".to_string(),
        ]
    }

    #[test]
    fn runner_arguments_are_exact_and_order_independent() {
        let mut arguments = valid_args();
        arguments.reverse();
        let parsed = parse_runner_arguments(arguments).expect("valid");
        assert_eq!(parsed.nonce, "0123456789abcdef0123456789abcdef");
    }

    #[test]
    fn runner_arguments_reject_unknown_duplicate_and_remote_pipe_names() {
        let mut unknown = valid_args();
        unknown.push("--unknown=value".to_string());
        assert!(parse_runner_arguments(unknown).is_err());

        let mut duplicate = valid_args();
        duplicate.push(format!("--nonce={}", "a".repeat(32)));
        assert!(parse_runner_arguments(duplicate).is_err());

        let mut remote = valid_args();
        remote[0] = r"--control-pipe=\\remote\pipe\hbs-sandbox-runner-a".to_string();
        assert!(parse_runner_arguments(remote).is_err());
    }

    #[test]
    fn path_validation_rejects_devices_ads_and_relative_paths() {
        assert!(is_safe_windows_absolute_path(r"C:\workspace"));
        assert!(is_safe_windows_absolute_path(r"\\server\share\workspace"));
        assert!(!is_safe_windows_absolute_path(r"C:relative"));
        assert!(!is_safe_windows_absolute_path(r"C:\workspace\file:stream"));
        assert!(!is_safe_windows_absolute_path(r"\\?\C:\workspace"));
        assert!(!is_safe_windows_absolute_path(r"\\.\pipe\anything"));
    }

    #[test]
    fn spawn_validation_has_no_codex_incompatible_capability_count_rule() {
        let nonce = "0123456789abcdef0123456789abcdef";
        let request = RunnerSpawnRequest {
            schema_version: RUNNER_PROTOCOL_VERSION,
            nonce: nonce.to_string(),
            expected_runner_sid: "S-1-5-21-1-2-3-1001".to_string(),
            policy_sha256: format!("sha256:{}", "a".repeat(64)),
            executable_path: r"C:\Windows\System32\cmd.exe".to_string(),
            argv: vec!["/d".to_string(), "/c".to_string(), "echo ok".to_string()],
            cwd: r"C:\workspace".to_string(),
            env: Vec::new(),
            filesystem_capability_sids: (0..65)
                .map(|index| format!("S-1-5-21-1-2-3-{}", 1_000 + index))
                .collect(),
            additional_restricting_sids: vec!["S-1-5-21-1-2-3-9000".to_string()],
            terminal_session: TerminalSession::default(),
            use_private_desktop: true,
            sandbox_policy_root_authorities: None,
            authorization_expires_at_ms: None,
            authorization_expires_at_uptime_ms: None,
        };

        validate_spawn_request(&request, nonce).expect("65 capability SIDs remain valid");

        let mut many_arguments_and_environment_entries = request.clone();
        many_arguments_and_environment_entries.argv =
            (0..300).map(|index| format!("argument-{index}")).collect();
        many_arguments_and_environment_entries.env = (0..1_100)
            .map(|index| super::super::contract::RunnerEnvironmentEntry {
                key: format!("ENVIRONMENT_KEY_{index}"),
                value: "value".to_string(),
            })
            .collect();
        validate_spawn_request(&many_arguments_and_environment_entries, nonce)
            .expect("argv and environment counts are bounded by the outer frame");

        for value in ["文".repeat(20_000), "😀".repeat(16_000)] {
            let mut unicode = request.clone();
            unicode.argv = vec![value.clone()];
            unicode.env = vec![super::super::contract::RunnerEnvironmentEntry {
                key: "UNICODE_VALUE".to_string(),
                value,
            }];
            validate_spawn_request(&unicode, nonce).expect("valid Windows UTF-16 value");
            unicode.env[0].value = "😀".repeat(16_384);
            assert!(validate_spawn_request(&unicode, nonce).is_err());
        }

        let overlay_authority = super::super::contract::SandboxPolicyRootAuthority {
            canonical_path: r"D:\outside".to_string(),
            access: super::super::contract::SandboxPolicyRootAccess::Write,
            authority_scope:
                super::super::contract::SandboxPolicyRootAuthorityScope::AdditionalPermissions,
            expected_kind: super::super::contract::SandboxPolicyRootKind::Directory,
            expected_identity: super::super::contract::SandboxPolicyRootFilesystemIdentity {
                volume_serial_number: "0000000000000001".to_string(),
                file_id: "00000000000000000000000000000001".to_string(),
                link_count: 1,
                sha256: None,
                byte_length: None,
            },
        };
        let mut overlay = request.clone();
        overlay.sandbox_policy_root_authorities = Some(vec![overlay_authority]);
        overlay.authorization_expires_at_ms = Some(9_007_199_254_740_991);
        overlay.authorization_expires_at_uptime_ms = Some(9_007_199_254_740_991);
        validate_spawn_request(&overlay, nonce).expect("paired live overlay authority");

        let mut overlay_without_deadline = overlay;
        overlay_without_deadline.authorization_expires_at_ms = None;
        overlay_without_deadline.authorization_expires_at_uptime_ms = None;
        validate_spawn_request(&overlay_without_deadline, nonce)
            .expect("Additional authority does not require a TTL");

        let mut turn_snapshot = request.clone();
        let mut turn_authority = turn_snapshot
            .sandbox_policy_root_authorities
            .clone()
            .unwrap_or_else(|| {
                vec![super::super::contract::SandboxPolicyRootAuthority {
                    canonical_path: r"D:\workspace\.git".to_string(),
                    access: super::super::contract::SandboxPolicyRootAccess::ReadOnlyCarveout,
                    authority_scope:
                        super::super::contract::SandboxPolicyRootAuthorityScope::TurnSnapshot,
                    expected_kind: super::super::contract::SandboxPolicyRootKind::Directory,
                    expected_identity:
                        super::super::contract::SandboxPolicyRootFilesystemIdentity {
                            volume_serial_number: "0000000000000001".to_string(),
                            file_id: "00000000000000000000000000000002".to_string(),
                            link_count: 1,
                            sha256: None,
                            byte_length: None,
                        },
                }]
            });
        turn_authority[0].authority_scope =
            super::super::contract::SandboxPolicyRootAuthorityScope::TurnSnapshot;
        turn_authority[0].access =
            super::super::contract::SandboxPolicyRootAccess::ReadOnlyCarveout;
        turn_snapshot.sandbox_policy_root_authorities = Some(turn_authority);
        validate_spawn_request(&turn_snapshot, nonce)
            .expect("Turn snapshot carveout needs no approval deadline");

        let mut aliased = request.clone();
        aliased.additional_restricting_sids = vec![aliased.filesystem_capability_sids[0].clone()];
        assert_eq!(
            validate_spawn_request(&aliased, nonce),
            Err("runtime_sandbox_runner_spawn_request_invalid")
        );

        let mut unpaired_deadline = request.clone();
        unpaired_deadline.authorization_expires_at_ms = Some(1_900_000_000_000);
        validate_spawn_request(&unpaired_deadline, nonce)
            .expect("deadline semantics belong to authorization validation");
        assert_eq!(
            LaunchAuthorizationDeadline::from_wire(
                unpaired_deadline.authorization_expires_at_ms,
                unpaired_deadline.authorization_expires_at_uptime_ms,
            ),
            Err("hbs_command_launch_authorization_invalid")
        );

        let mut expired_deadline = request.clone();
        expired_deadline.authorization_expires_at_ms = Some(1);
        expired_deadline.authorization_expires_at_uptime_ms = Some(1);
        validate_spawn_request(&expired_deadline, nonce)
            .expect("deadline freshness belongs to authorization validation");
        assert_eq!(
            LaunchAuthorizationDeadline::from_wire(
                expired_deadline.authorization_expires_at_ms,
                expired_deadline.authorization_expires_at_uptime_ms,
            ),
            Err("hbs_command_authorization_expired")
        );

        let mut old_schema = request;
        old_schema.schema_version = 3;
        assert_eq!(
            validate_spawn_request(&old_schema, nonce),
            Err("runtime_sandbox_runner_spawn_request_invalid")
        );
    }
}
