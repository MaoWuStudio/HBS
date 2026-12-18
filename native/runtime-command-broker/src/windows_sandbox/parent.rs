// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! Outer-broker side of the elevated Windows sandbox runner protocol.
//!
//! The real-user broker owns these pipes and authenticates the exact low-account
//! runner PID before it accepts any security evidence.  The target remains
//! suspended until the broker has duplicated and independently inspected its
//! process, token, and Job handles.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::c_void;
use std::fs::File;
use std::mem::{size_of, zeroed};
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    CloseHandle, DuplicateHandle, GetLastError, LocalFree, DUPLICATE_SAME_ACCESS,
    ERROR_LOGON_FAILURE, ERROR_NO_SUCH_LOGON_SESSION, ERROR_PASSWORD_EXPIRED,
    ERROR_PASSWORD_MUST_CHANGE, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_FIRST_PIPE_INSTANCE;
use windows_sys::Win32::System::Diagnostics::Debug::SetErrorMode;
use windows_sys::Win32::System::JobObjects::TerminateJobObject;
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PeekNamedPipe,
    PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessWithLogonW, GetCurrentProcess, GetCurrentThread, GetProcessId, TerminateProcess,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION,
    STARTUPINFOW,
};
use windows_sys::Win32::System::IO::CancelSynchronousIo;

use super::authorization::{LaunchAuthorizationDeadline, AUTHORIZATION_EXPIRED_REASON};
use super::conpty::{TerminalSession, TerminalSize};
use super::contract::{
    read_frame, write_frame, RunnerChildMessage, RunnerEnvironmentEntry, RunnerErrorEvidence,
    RunnerFailureStage, RunnerParentMessage, RunnerReadyEvidence, RunnerSpawnRequest,
    SandboxPolicyRootAuthority, RUNNER_MAX_FRAME_BYTES, RUNNER_PROTOCOL_VERSION,
};
use super::process::{
    ensure_launch_authorization_current, inspect_job_limit_flags, inspect_restricted_process_token,
    verify_process_job_containment, FailedTargetSpawnState, NativeSandboxError, OwnedHandle,
    RESTRICTED_TOKEN_FLAGS, SANDBOX_JOB_LIMIT_FLAGS,
};
use super::sandbox_policy_root_authority::validate_sandbox_policy_root_authorities;
use super::setup::SandboxCredential;
use super::windows_path::is_safe_windows_absolute_path;

const PIPE_PREFIX: &str = r"\\.\pipe\hbs-sandbox-runner-";
const PIPE_ACCESS_INBOUND: u32 = 0x0000_0001;
const PIPE_ACCESS_OUTBOUND: u32 = 0x0000_0002;
const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const RUNNER_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const RUNNER_READY_TIMEOUT: Duration = Duration::from_secs(15);
const RUNNER_STARTED_TIMEOUT: Duration = Duration::from_secs(10);
const RUNNER_CONTROL_TIMEOUT: Duration = Duration::from_secs(2);
const RUNNER_ERROR_MODE_FLAGS: u32 = 0x0001 | 0x0002;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ElevatedSandboxLaunchRequest {
    pub runner_path: String,
    pub runner_working_directory: String,
    pub credential: SandboxCredential,
    pub policy_sha256: String,
    pub executable_path: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub filesystem_capability_sids: Vec<String>,
    pub additional_restricting_sids: Vec<String>,
    pub sandbox_policy_root_authorities: Option<Vec<SandboxPolicyRootAuthority>>,
    pub terminal_session: TerminalSession,
    pub use_private_desktop: bool,
    pub authorization_deadline: Option<LaunchAuthorizationDeadline>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ElevatedSandboxLaunchEvidence {
    pub policy_sha256: String,
    pub runner_process_id: u32,
    pub target_process_id: u32,
    pub runner_account_sid: String,
    pub restricted_token_flags: u32,
    pub restricting_sids_sha256: String,
    pub private_desktop_used: bool,
    pub private_desktop_name: Option<String>,
    pub job_limit_flags: u32,
    pub pipe_client_pid_verified: bool,
    pub target_token_reverified: bool,
    pub atomic_job_membership_reverified: bool,
}

/// Handles retained by the outer broker after the low-account runner has
/// acknowledged that the target left its suspended state.
pub struct ElevatedSandboxProcess {
    pub job: OwnedHandle,
    pub process: OwnedHandle,
    pub stdin_write: Option<OwnedHandle>,
    pub stdout_read: OwnedHandle,
    pub stderr_read: OwnedHandle,
    pub lifetime: SandboxRunnerLifetime,
    pub evidence: ElevatedSandboxLaunchEvidence,
}

pub struct SandboxRunnerLifetime {
    runner_process: OwnedHandle,
    control_pipe: File,
}

impl Drop for SandboxRunnerLifetime {
    fn drop(&mut self) {
        unsafe {
            TerminateProcess(self.runner_process.raw(), 1);
        }
        let _ = &self.control_pipe;
    }
}

impl SandboxRunnerLifetime {
    pub fn resize_terminal(&mut self, size: TerminalSize) -> Result<(), NativeSandboxError> {
        let size = TerminalSize::new(size.columns, size.rows)?;
        write_frame(
            &mut self.control_pipe,
            &RunnerParentMessage::ResizeTerminal {
                columns: size.columns,
                rows: size.rows,
            },
        )
        .map_err(|_| error("runtime_command_conpty_resize_failed"))?;
        match wait_for_child_message(
            &mut self.control_pipe,
            self.runner_process.raw(),
            RUNNER_CONTROL_TIMEOUT,
        )? {
            RunnerChildMessage::Resized { columns, rows }
                if columns == size.columns && rows == size.rows =>
            {
                Ok(())
            }
            RunnerChildMessage::Error { .. }
            | RunnerChildMessage::Ready { .. }
            | RunnerChildMessage::Started { .. }
            | RunnerChildMessage::Resized { .. } => {
                Err(error("runtime_command_conpty_resize_failed"))
            }
        }
    }
}

struct RunnerPipes {
    control: OwnedHandle,
    stdin: OwnedHandle,
    stdout: OwnedHandle,
    stderr: OwnedHandle,
}

struct SecurityDescriptor(PSECURITY_DESCRIPTOR);

impl Drop for SecurityDescriptor {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0 as HLOCAL);
            }
        }
    }
}

/// Starts the elevated-account runner and, only for the two Windows credential
/// failures recognized by Codex, obtains a newly provisioned credential and
/// tries the same sandboxed launch one more time.
///
/// The refresh callback remains owned by the outer broker so that account and
/// DPAPI mutation can only pass through the existing elevated setup authority.
/// This helper never retries a second failure and has no unsandboxed fallback.
pub fn spawn_elevated_sandbox_target_with_credential_refresh(
    request: ElevatedSandboxLaunchRequest,
    mut verify_host_authority_before_commit: impl FnMut() -> Result<(), NativeSandboxError>,
    refresh: impl FnOnce() -> Result<SandboxCredential, NativeSandboxError>,
) -> Result<ElevatedSandboxProcess, NativeSandboxError> {
    retry_elevated_spawn_once(
        request,
        |request| {
            spawn_elevated_sandbox_target_once(request, &mut verify_host_authority_before_commit)
        },
        refresh,
    )
}

fn retry_elevated_spawn_once<T>(
    mut request: ElevatedSandboxLaunchRequest,
    mut spawn: impl FnMut(&ElevatedSandboxLaunchRequest) -> Result<T, NativeSandboxError>,
    refresh: impl FnOnce() -> Result<SandboxCredential, NativeSandboxError>,
) -> Result<T, NativeSandboxError> {
    match spawn(&request) {
        Ok(result) => Ok(result),
        Err(error) if is_refreshable_sandbox_credential_error(&error, &request.executable_path) => {
            request.credential = refresh()?;
            spawn(&request)
        }
        Err(error) => Err(error),
    }
}

fn is_refreshable_sandbox_credential_error(
    error: &NativeSandboxError,
    executable_path: &str,
) -> bool {
    if error.target_process_spawn_state != FailedTargetSpawnState::NotStarted {
        return false;
    }
    let Some(code) = error.windows_error_code else {
        return false;
    };
    // Password expiry requires the same owned-account password rotation as a
    // stale secret. Retrying is still limited to a proven not-started target.
    if !matches!(
        code,
        ERROR_LOGON_FAILURE
            | ERROR_NO_SUCH_LOGON_SESSION
            | ERROR_PASSWORD_EXPIRED
            | ERROR_PASSWORD_MUST_CHANGE
    ) {
        return false;
    }
    match error.reason_code {
        "runtime_sandbox_runner_logon_failed" => true,
        "runtime_sandbox_target_spawn_failed" => {
            code != ERROR_NO_SUCH_LOGON_SESSION || !command_targets_windows_apps(executable_path)
        }
        _ => false,
    }
}

fn command_targets_windows_apps(executable_path: &str) -> bool {
    Path::new(executable_path).components().any(|component| {
        component
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case("WindowsApps")
    })
}

fn spawn_elevated_sandbox_target_once(
    request: &ElevatedSandboxLaunchRequest,
    verify_host_authority_before_commit: &mut impl FnMut() -> Result<(), NativeSandboxError>,
) -> Result<ElevatedSandboxProcess, NativeSandboxError> {
    validate_request(&request)?;
    ensure_launch_authorization_current(request.authorization_deadline)?;
    let nonce = random_hex_128()?;
    let names = pipe_names(&nonce);
    let pipes = RunnerPipes::create(&names, &request.credential.sid)?;
    let (runner_process, runner_process_id) = spawn_runner(&request, &names, &nonce)?;

    if let Err(error) = connect_runner_pipes(&pipes, runner_process_id) {
        unsafe {
            TerminateProcess(runner_process.raw(), 1);
        }
        return Err(error);
    }

    let RunnerPipes {
        control,
        stdin,
        stdout,
        stderr,
    } = pipes;
    let mut control = unsafe { File::from_raw_handle(control.into_raw().cast()) };
    if let Err(error) = ensure_launch_authorization_current(request.authorization_deadline) {
        unsafe {
            TerminateProcess(runner_process.raw(), 1);
        }
        return Err(error);
    }
    let spawn_request = RunnerParentMessage::Spawn {
        payload: RunnerSpawnRequest {
            schema_version: RUNNER_PROTOCOL_VERSION,
            nonce: nonce.clone(),
            expected_runner_sid: request.credential.sid.clone(),
            policy_sha256: request.policy_sha256.clone(),
            executable_path: request.executable_path.clone(),
            argv: request.argv.clone(),
            cwd: request.cwd.clone(),
            env: request
                .env
                .iter()
                .map(|(key, value)| RunnerEnvironmentEntry {
                    key: key.clone(),
                    value: value.clone(),
                })
                .collect(),
            filesystem_capability_sids: request.filesystem_capability_sids.clone(),
            additional_restricting_sids: request.additional_restricting_sids.clone(),
            terminal_session: request.terminal_session,
            use_private_desktop: request.use_private_desktop,
            sandbox_policy_root_authorities: request.sandbox_policy_root_authorities.clone(),
            authorization_expires_at_ms: request
                .authorization_deadline
                .map(LaunchAuthorizationDeadline::expires_at_ms),
            authorization_expires_at_uptime_ms: request
                .authorization_deadline
                .map(LaunchAuthorizationDeadline::expires_at_uptime_ms),
        },
    };
    write_frame(&mut control, &spawn_request)
        .map_err(|_| error("runtime_sandbox_runner_spawn_write_failed"))?;
    let ready =
        match wait_for_child_message(&mut control, runner_process.raw(), RUNNER_READY_TIMEOUT)? {
            RunnerChildMessage::Ready { payload } => payload,
            RunnerChildMessage::Error { payload } => {
                return Err(runner_error(payload, &nonce));
            }
            RunnerChildMessage::Started { .. } => {
                return Err(error("runtime_sandbox_runner_ready_invalid"));
            }
            RunnerChildMessage::Resized { .. } => {
                return Err(error("runtime_sandbox_runner_ready_invalid"));
            }
        };
    validate_ready(&ready, &request, &nonce, runner_process_id)?;

    let job = duplicate_remote_handle(runner_process.raw(), ready.job_handle)?;
    let process = duplicate_remote_handle(runner_process.raw(), ready.process_handle)?;
    let thread_handle = duplicate_remote_handle(runner_process.raw(), ready.thread_handle)?;
    if unsafe { GetProcessId(process.raw()) } != ready.target_process_id {
        unsafe {
            TerminateJobObject(job.raw(), 1);
        }
        return Err(error("runtime_sandbox_target_identity_mismatch"));
    }
    let active_processes = verify_process_job_containment(process.raw(), job.raw())?;
    if active_processes != 1 {
        unsafe {
            TerminateJobObject(job.raw(), 1);
        }
        return Err(error("runtime_sandbox_job_membership_unconfirmed"));
    }
    let job_limit_flags = inspect_job_limit_flags(job.raw())?;
    if job_limit_flags != SANDBOX_JOB_LIMIT_FLAGS || ready.job_limit_flags != job_limit_flags {
        unsafe {
            TerminateJobObject(job.raw(), 1);
        }
        return Err(error("runtime_sandbox_job_limits_unconfirmed"));
    }
    let token_evidence = inspect_restricted_process_token(
        process.raw(),
        &request.credential.sid,
        &request.filesystem_capability_sids,
        &request.additional_restricting_sids,
    )?;
    if token_evidence.flags != ready.restricted_token_flags
        || !token_evidence
            .user_sid
            .eq_ignore_ascii_case(&ready.runner_account_sid)
        || token_evidence.restricting_sids_sha256 != ready.restricting_sids_sha256
    {
        unsafe {
            TerminateJobObject(job.raw(), 1);
        }
        return Err(error("runtime_sandbox_target_token_evidence_mismatch"));
    }
    // The target must remain suspended until every pre-dispatch check succeeds.
    // Windows does not expose a desktop through GetThreadDesktop for that still-
    // suspended primary thread (the API returns NULL without a useful last error).
    // Match current Codex here: LaunchDesktop owns the CreateDesktopW handle and
    // binds its exact name through STARTUPINFO.lpDesktop; validate_ready above
    // already binds that private/default selection to this launch request.

    if let Err(error) = ensure_launch_authorization_current(request.authorization_deadline) {
        unsafe {
            TerminateJobObject(job.raw(), 1);
            TerminateProcess(runner_process.raw(), 1);
        }
        return Err(error);
    }
    if let Err(error) = cross_host_commit_barrier(verify_host_authority_before_commit, || {
        write_frame(&mut control, &RunnerParentMessage::Commit).map_err(|_| {
            post_commit_unconfirmed(error("runtime_sandbox_runner_commit_write_failed"))
        })
    }) {
        unsafe {
            TerminateJobObject(job.raw(), 1);
            TerminateProcess(runner_process.raw(), 1);
        }
        return Err(error);
    }
    let started =
        match wait_for_child_message(&mut control, runner_process.raw(), RUNNER_STARTED_TIMEOUT) {
            Ok(message) => message,
            Err(error) => {
                unsafe {
                    TerminateJobObject(job.raw(), 1);
                }
                return Err(post_commit_unconfirmed(error));
            }
        };
    match started {
        RunnerChildMessage::Started { payload }
            if payload.schema_version == RUNNER_PROTOCOL_VERSION
                && payload.nonce == nonce
                && payload.target_process_id == ready.target_process_id => {}
        RunnerChildMessage::Error { payload } => {
            unsafe {
                TerminateJobObject(job.raw(), 1);
            }
            return Err(post_commit_runner_error(payload, &nonce));
        }
        RunnerChildMessage::Resized { .. } => {
            unsafe {
                TerminateJobObject(job.raw(), 1);
            }
            return Err(post_commit_unconfirmed(error(
                "runtime_sandbox_runner_started_invalid",
            )));
        }
        _ => {
            unsafe {
                TerminateJobObject(job.raw(), 1);
            }
            return Err(post_commit_unconfirmed(error(
                "runtime_sandbox_runner_started_invalid",
            )));
        }
    }
    drop(thread_handle);

    Ok(ElevatedSandboxProcess {
        job,
        process,
        stdin_write: request.terminal_session.stdin_open().then_some(stdin),
        stdout_read: stdout,
        stderr_read: stderr,
        lifetime: SandboxRunnerLifetime {
            runner_process,
            control_pipe: control,
        },
        evidence: ElevatedSandboxLaunchEvidence {
            policy_sha256: ready.policy_sha256,
            runner_process_id,
            target_process_id: ready.target_process_id,
            runner_account_sid: token_evidence.user_sid,
            restricted_token_flags: token_evidence.flags,
            restricting_sids_sha256: token_evidence.restricting_sids_sha256,
            private_desktop_used: ready.private_desktop_used,
            private_desktop_name: ready.private_desktop_name,
            job_limit_flags,
            pipe_client_pid_verified: true,
            target_token_reverified: true,
            atomic_job_membership_reverified: true,
        },
    })
}

fn cross_host_commit_barrier(
    verify_host_authority: &mut impl FnMut() -> Result<(), NativeSandboxError>,
    transmit_commit: impl FnOnce() -> Result<(), NativeSandboxError>,
) -> Result<(), NativeSandboxError> {
    // Ready authenticates a suspended target, but does not authorize the final
    // transition. The real-user outer Broker must re-open its complete policy-
    // root namespace chains here. Only then may the low-account Runner receive
    // Commit and independently revalidate each final component before resume.
    verify_host_authority()?;
    transmit_commit()
}

impl RunnerPipes {
    fn create(names: &[String; 4], runner_sid: &str) -> Result<Self, NativeSandboxError> {
        Ok(Self {
            control: create_named_pipe(&names[0], PIPE_ACCESS_DUPLEX, runner_sid)?,
            stdin: create_named_pipe(&names[1], PIPE_ACCESS_OUTBOUND, runner_sid)?,
            stdout: create_named_pipe(&names[2], PIPE_ACCESS_INBOUND, runner_sid)?,
            stderr: create_named_pipe(&names[3], PIPE_ACCESS_INBOUND, runner_sid)?,
        })
    }

    fn raw_handles(&self) -> [HANDLE; 4] {
        [
            self.control.raw(),
            self.stdin.raw(),
            self.stdout.raw(),
            self.stderr.raw(),
        ]
    }
}

fn create_named_pipe(
    name: &str,
    access: u32,
    runner_sid: &str,
) -> Result<OwnedHandle, NativeSandboxError> {
    if !is_safe_sid(runner_sid) || !is_safe_pipe_name(name) {
        return Err(error("runtime_sandbox_runner_pipe_contract_invalid"));
    }
    let sddl = to_wide(&format!("D:P(A;;GA;;;{runner_sid})"));
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        )
    } == 0
        || descriptor.is_null()
    {
        return Err(last_error("runtime_sandbox_runner_pipe_acl_failed"));
    }
    let descriptor = SecurityDescriptor(descriptor);
    let mut security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    };
    let name = to_wide(name);
    OwnedHandle::new(
        unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                access | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                64 * 1024,
                64 * 1024,
                0,
                &mut security,
            )
        },
        "runtime_sandbox_runner_pipe_create_failed",
    )
}

fn spawn_runner(
    request: &ElevatedSandboxLaunchRequest,
    names: &[String; 4],
    nonce: &str,
) -> Result<(OwnedHandle, u32), NativeSandboxError> {
    let command_line = [
        quote_windows_arg(&request.runner_path),
        quote_windows_arg(&format!("--control-pipe={}", names[0])),
        quote_windows_arg(&format!("--stdin-pipe={}", names[1])),
        quote_windows_arg(&format!("--stdout-pipe={}", names[2])),
        quote_windows_arg(&format!("--stderr-pipe={}", names[3])),
        quote_windows_arg(&format!("--nonce={nonce}")),
    ]
    .join(" ");
    let mut command_line = to_wide(&command_line);
    if command_line.len() > 32_767 {
        return Err(error("runtime_sandbox_runner_command_line_too_long"));
    }
    let username = to_wide(&request.credential.username);
    let domain = to_wide(".");
    let password = to_wide(&request.credential.password);
    let executable = to_wide(&request.runner_path);
    let cwd = to_wide(&request.runner_working_directory);
    let mut startup: STARTUPINFOW = unsafe { zeroed() };
    startup.cb = size_of::<STARTUPINFOW>() as u32;
    let mut process_info: PROCESS_INFORMATION = unsafe { zeroed() };
    ensure_launch_authorization_current(request.authorization_deadline)?;
    let previous_error_mode = unsafe { SetErrorMode(RUNNER_ERROR_MODE_FLAGS) };
    let spawn_result = unsafe {
        CreateProcessWithLogonW(
            username.as_ptr(),
            domain.as_ptr(),
            password.as_ptr(),
            0,
            executable.as_ptr(),
            command_line.as_mut_ptr(),
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
            null(),
            cwd.as_ptr(),
            &startup,
            &mut process_info,
        )
    };
    unsafe {
        SetErrorMode(previous_error_mode);
    }
    if spawn_result == 0 {
        return Err(last_error("runtime_sandbox_runner_logon_failed"));
    }
    if !process_info.hThread.is_null() {
        unsafe {
            CloseHandle(process_info.hThread);
        }
    }
    let process = OwnedHandle::new(process_info.hProcess, "runtime_sandbox_runner_logon_failed")?;
    Ok((process, process_info.dwProcessId))
}

fn connect_runner_pipes(
    pipes: &RunnerPipes,
    expected_runner_pid: u32,
) -> Result<(), NativeSandboxError> {
    connect_runner_pipes_with_timeout(pipes, expected_runner_pid, RUNNER_CONNECT_TIMEOUT)
}

fn connect_runner_pipes_with_timeout(
    pipes: &RunnerPipes,
    expected_runner_pid: u32,
    timeout: Duration,
) -> Result<(), NativeSandboxError> {
    let handles = pipes.raw_handles().map(|handle| handle as usize);
    let cancelled = Arc::new(AtomicBool::new(false));
    let connect_cancelled = Arc::clone(&cancelled);
    let (thread_handle_tx, thread_handle_rx) = mpsc::sync_channel(1);
    let (result_tx, result_rx) = mpsc::sync_channel(1);
    let connect_thread = thread::Builder::new()
        .name("hbs-sandbox-runner-connect".to_string())
        .spawn(move || {
            let mut thread_handle = null_mut();
            let duplicated = unsafe {
                DuplicateHandle(
                    GetCurrentProcess(),
                    GetCurrentThread(),
                    GetCurrentProcess(),
                    &mut thread_handle,
                    0,
                    0,
                    DUPLICATE_SAME_ACCESS,
                )
            };
            if duplicated == 0 {
                let _ = thread_handle_tx.send(Err(unsafe { GetLastError() }));
                return;
            }
            if thread_handle_tx.send(Ok(thread_handle as usize)).is_err() {
                unsafe {
                    CloseHandle(thread_handle);
                }
                return;
            }
            let result = handles
                .iter()
                .map(|handle| *handle as HANDLE)
                .try_for_each(|handle| {
                    if connect_cancelled.load(Ordering::Acquire) {
                        return Err(error("runtime_sandbox_runner_connect_timeout"));
                    }
                    connect_pipe(handle, expected_runner_pid)
                });
            let _ = result_tx.send(result);
        })
        .map_err(|_| error("runtime_sandbox_runner_connect_thread_failed"))?;
    let thread_handle = match thread_handle_rx.recv_timeout(Duration::from_secs(2)) {
        Ok(Ok(thread_handle)) => thread_handle as HANDLE,
        Ok(Err(code)) => {
            let _ = connect_thread.join();
            return Err(NativeSandboxError {
                reason_code: "runtime_sandbox_runner_connect_thread_failed",
                windows_error_code: Some(code),
                runner_stage: None,
                target_process_spawn_state: FailedTargetSpawnState::NotStarted,
                setup_issue_codes: Vec::new(),
            });
        }
        Err(_) => {
            // The worker cannot begin connecting until after publishing this
            // handle. Mark it cancelled before joining so a late-scheduled
            // worker cannot outlive the borrowed RunnerPipes handles.
            cancelled.store(true, Ordering::Release);
            let _ = connect_thread.join();
            return Err(error("runtime_sandbox_runner_connect_thread_failed"));
        }
    };
    let result = match result_rx.recv_timeout(timeout) {
        Ok(result) => {
            let _ = connect_thread.join();
            result
        }
        Err(_) => {
            // CancelSynchronousIo only cancels an operation that is pending at
            // the instant it is called. The worker can otherwise race between
            // two sequential ConnectNamedPipe calls and enter the next call
            // after a one-shot cancellation. Publish cancellation first, then
            // repeat cancellation until the worker exits before any borrowed
            // raw pipe handle is allowed to drop or be reused.
            cancelled.store(true, Ordering::Release);
            while !connect_thread.is_finished() {
                unsafe {
                    CancelSynchronousIo(thread_handle);
                }
                thread::sleep(Duration::from_millis(1));
            }
            let _ = connect_thread.join();
            Err(error("runtime_sandbox_runner_connect_timeout"))
        }
    };
    unsafe {
        CloseHandle(thread_handle);
    }
    result
}

fn connect_pipe(handle: HANDLE, expected_runner_pid: u32) -> Result<(), NativeSandboxError> {
    if unsafe { ConnectNamedPipe(handle, null_mut()) } == 0 {
        let code = unsafe { GetLastError() };
        if code != ERROR_PIPE_CONNECTED {
            return Err(NativeSandboxError {
                reason_code: "runtime_sandbox_runner_pipe_connect_failed",
                windows_error_code: Some(code),
                runner_stage: None,
                target_process_spawn_state: FailedTargetSpawnState::NotStarted,
                setup_issue_codes: Vec::new(),
            });
        }
    }
    let mut client_pid = 0_u32;
    if unsafe { GetNamedPipeClientProcessId(handle, &mut client_pid) } == 0 {
        return Err(last_error("runtime_sandbox_runner_pipe_peer_unconfirmed"));
    }
    if client_pid != expected_runner_pid {
        return Err(error("runtime_sandbox_runner_pipe_peer_mismatch"));
    }
    Ok(())
}

fn wait_for_child_message(
    control: &mut File,
    runner_process: HANDLE,
    timeout: Duration,
) -> Result<RunnerChildMessage, NativeSandboxError> {
    let control_handle = std::os::windows::io::AsRawHandle::as_raw_handle(control) as HANDLE;
    let deadline = Instant::now()
        .checked_add(timeout)
        .ok_or_else(|| error("runtime_sandbox_runner_response_timeout"))?;
    loop {
        let mut header = [0_u8; 4];
        let mut header_bytes = 0_u32;
        let mut total_available = 0_u32;
        if unsafe {
            PeekNamedPipe(
                control_handle,
                header.as_mut_ptr().cast(),
                header.len() as u32,
                &mut header_bytes,
                &mut total_available,
                null_mut(),
            )
        } == 0
        {
            return Err(last_error("runtime_sandbox_runner_response_failed"));
        }
        if header_bytes == 4 {
            let frame_bytes = u32::from_le_bytes(header) as usize;
            if frame_bytes == 0 || frame_bytes > RUNNER_MAX_FRAME_BYTES {
                return Err(error("runtime_sandbox_runner_response_invalid"));
            }
            if total_available as usize >= frame_bytes.saturating_add(4) {
                return read_frame(control)
                    .map_err(|_| error("runtime_sandbox_runner_response_invalid"));
            }
        }
        if unsafe { WaitForSingleObject(runner_process, 0) } == WAIT_OBJECT_0 {
            return Err(error("runtime_sandbox_runner_exited_early"));
        }
        if Instant::now() >= deadline {
            return Err(error("runtime_sandbox_runner_response_timeout"));
        }
        thread::sleep(Duration::from_millis(5));
    }
}

fn validate_ready(
    ready: &RunnerReadyEvidence,
    request: &ElevatedSandboxLaunchRequest,
    nonce: &str,
    runner_process_id: u32,
) -> Result<(), NativeSandboxError> {
    if ready.schema_version != RUNNER_PROTOCOL_VERSION
        || ready.nonce != nonce
        || ready.policy_sha256 != request.policy_sha256
        || ready.runner_process_id != runner_process_id
        || ready.target_process_id == 0
        || !ready
            .runner_account_sid
            .eq_ignore_ascii_case(&request.credential.sid)
        || ready.restricted_token_flags != RESTRICTED_TOKEN_FLAGS
        || ready.job_limit_flags != SANDBOX_JOB_LIMIT_FLAGS
        || !is_policy_hash(&ready.restricting_sids_sha256)
        || ready.private_desktop_used != request.use_private_desktop
        || !valid_runner_desktop_evidence(
            ready.private_desktop_used,
            ready.private_desktop_name.as_deref(),
        )
        || [ready.job_handle, ready.process_handle, ready.thread_handle]
            .iter()
            .any(|value| *value == 0 || usize::try_from(*value).is_err())
    {
        return Err(error("runtime_sandbox_runner_ready_invalid"));
    }
    Ok(())
}

fn valid_runner_desktop_evidence(used: bool, name: Option<&str>) -> bool {
    match (used, name) {
        (true, Some(name)) => name
            .strip_prefix("HBSSandboxDesktop-")
            .is_some_and(|nonce| {
                nonce.len() == 32
                    && nonce
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
            }),
        (false, None) => true,
        _ => false,
    }
}

fn duplicate_remote_handle(
    runner_process: HANDLE,
    remote_value: u64,
) -> Result<OwnedHandle, NativeSandboxError> {
    let remote_value = usize::try_from(remote_value)
        .map_err(|_| error("runtime_sandbox_runner_handle_invalid"))?;
    if remote_value == 0 {
        return Err(error("runtime_sandbox_runner_handle_invalid"));
    }
    let mut local = null_mut();
    if unsafe {
        DuplicateHandle(
            runner_process,
            remote_value as HANDLE,
            GetCurrentProcess(),
            &mut local,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    } == 0
    {
        return Err(last_error("runtime_sandbox_runner_handle_duplicate_failed"));
    }
    OwnedHandle::new(local, "runtime_sandbox_runner_handle_duplicate_failed")
}

fn validate_request(request: &ElevatedSandboxLaunchRequest) -> Result<(), NativeSandboxError> {
    if !is_safe_windows_absolute_path(&request.runner_path)
        || !is_safe_windows_absolute_path(&request.runner_working_directory)
        || !is_safe_windows_absolute_path(&request.executable_path)
        || !is_safe_windows_absolute_path(&request.cwd)
        || !is_safe_sid(&request.credential.sid)
        || request.credential.username.is_empty()
        || request.credential.username.len() > 64
        || request.credential.username.contains(['\0', '\\', '/'])
        || request.credential.password.is_empty()
        || request.credential.password.len() > 256
        || request.credential.password.contains('\0')
        || !is_policy_hash(&request.policy_sha256)
        || request.filesystem_capability_sids.is_empty()
        || request.terminal_session.validate().is_err()
        || request
            .sandbox_policy_root_authorities
            .as_deref()
            .is_some_and(|authorities| {
                validate_sandbox_policy_root_authorities(authorities).is_err()
            })
    {
        return Err(error("runtime_sandbox_launch_request_invalid"));
    }
    if !Path::new(&request.runner_path).is_file()
        || !Path::new(&request.runner_working_directory).is_dir()
    {
        return Err(error("runtime_sandbox_runner_path_invalid"));
    }
    let restricting_sids = request
        .filesystem_capability_sids
        .iter()
        .chain(request.additional_restricting_sids.iter())
        .map(|value| value.to_ascii_uppercase())
        .collect::<BTreeSet<_>>();
    if restricting_sids.len()
        != request.filesystem_capability_sids.len() + request.additional_restricting_sids.len()
        || request
            .filesystem_capability_sids
            .iter()
            .chain(request.additional_restricting_sids.iter())
            .any(|value| !is_safe_sid(value))
        || request
            .argv
            .iter()
            .any(|value| value.encode_utf16().count() > 32_767 || value.contains('\0'))
        || request.env.iter().any(|(key, value)| {
            !is_safe_environment_key(key)
                || value.encode_utf16().count() > 32_767
                || value.contains('\0')
        })
    {
        return Err(error("runtime_sandbox_launch_request_invalid"));
    }
    Ok(())
}

fn pipe_names(nonce: &str) -> [String; 4] {
    [
        format!("{PIPE_PREFIX}{nonce}-control"),
        format!("{PIPE_PREFIX}{nonce}-stdin"),
        format!("{PIPE_PREFIX}{nonce}-stdout"),
        format!("{PIPE_PREFIX}{nonce}-stderr"),
    ]
}

fn random_hex_128() -> Result<String, NativeSandboxError> {
    #[link(name = "advapi32")]
    unsafe extern "system" {
        #[link_name = "SystemFunction036"]
        fn rtl_gen_random(buffer: *mut c_void, length: u32) -> u8;
    }
    let mut bytes = [0_u8; 16];
    if unsafe { rtl_gen_random(bytes.as_mut_ptr().cast(), bytes.len() as u32) } == 0 {
        return Err(last_error("runtime_sandbox_random_failed"));
    }
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn quote_windows_arg(value: &str) -> String {
    if !value.is_empty()
        && !value
            .chars()
            .any(|character| character.is_whitespace() || character == '"')
    {
        return value.to_string();
    }
    let mut output = String::from("\"");
    let mut backslashes = 0_usize;
    for character in value.chars() {
        match character {
            '\\' => backslashes = backslashes.saturating_add(1),
            '"' => {
                output.push_str(&"\\".repeat(backslashes.saturating_mul(2).saturating_add(1)));
                output.push('"');
                backslashes = 0;
            }
            _ => {
                output.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
                output.push(character);
            }
        }
    }
    output.push_str(&"\\".repeat(backslashes.saturating_mul(2)));
    output.push('"');
    output
}

fn is_safe_pipe_name(value: &str) -> bool {
    value.starts_with(PIPE_PREFIX)
        && value.len() > PIPE_PREFIX.len()
        && value.len() <= PIPE_PREFIX.len() + 96
        && value[PIPE_PREFIX.len()..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn is_safe_sid(value: &str) -> bool {
    value.len() >= 7
        && value.len() <= 184
        && value.starts_with("S-1-")
        && value
            .bytes()
            .all(|byte| byte == b'S' || byte == b'-' || byte.is_ascii_digit())
}

fn is_policy_hash(value: &str) -> bool {
    value.len() == 71
        && value.starts_with("sha256:")
        && value[7..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn is_safe_environment_key(value: &str) -> bool {
    !value.is_empty() && value.len() <= 32_767 && !value.contains(['=', '\0', '\r', '\n'])
}

fn runner_error(payload: RunnerErrorEvidence, expected_nonce: &str) -> NativeSandboxError {
    if payload.schema_version != RUNNER_PROTOCOL_VERSION
        || payload.nonce != expected_nonce
        || payload.windows_error_code == Some(0)
    {
        return error("runtime_sandbox_runner_error_evidence_invalid");
    }
    let Some(reason_code) = runner_reason_code(payload.stage, &payload.reason_code) else {
        return error("runtime_sandbox_runner_rejected");
    };
    NativeSandboxError::runner(reason_code, payload.windows_error_code, payload.stage)
}

fn post_commit_runner_error(
    payload: RunnerErrorEvidence,
    expected_nonce: &str,
) -> NativeSandboxError {
    let error = runner_error(payload, expected_nonce);
    if error
        .runner_stage
        .is_some_and(RunnerFailureStage::proves_target_not_resumed_after_commit)
    {
        error
    } else {
        error.with_unknown_target_spawn_state()
    }
}

fn post_commit_unconfirmed(error: NativeSandboxError) -> NativeSandboxError {
    error.with_unknown_target_spawn_state()
}

fn runner_reason_code(stage: RunnerFailureStage, value: &str) -> Option<&'static str> {
    use RunnerFailureStage::*;

    let reason = match (stage, value) {
        (SpawnRequestValidation, "runtime_sandbox_runner_spawn_frame_invalid") => {
            "runtime_sandbox_runner_spawn_frame_invalid"
        }
        (SpawnRequestValidation, "runtime_sandbox_runner_spawn_request_invalid") => {
            "runtime_sandbox_runner_spawn_request_invalid"
        }
        (RunnerIdentityValidation, "runtime_sandbox_runner_identity_mismatch") => {
            "runtime_sandbox_runner_identity_mismatch"
        }
        (RunnerIdentityValidation, "runtime_sandbox_runner_token_open_failed") => {
            "runtime_sandbox_runner_token_open_failed"
        }
        (RunnerIdentityValidation, "runtime_sandbox_token_query_failed") => {
            "runtime_sandbox_token_query_failed"
        }
        (RunnerIdentityValidation, "runtime_sandbox_token_user_invalid") => {
            "runtime_sandbox_token_user_invalid"
        }
        (RunnerIdentityValidation, "runtime_sandbox_sid_string_failed") => {
            "runtime_sandbox_sid_string_failed"
        }
        (RunnerIdentityValidation, "runtime_sandbox_sid_copy_failed") => {
            "runtime_sandbox_sid_copy_failed"
        }
        (AuthorizationValidation, AUTHORIZATION_EXPIRED_REASON)
        | (AuthorizationCommitValidation, AUTHORIZATION_EXPIRED_REASON) => {
            AUTHORIZATION_EXPIRED_REASON
        }
        (AuthorizationValidation, "hbs_command_launch_authorization_invalid")
        | (AuthorizationCommitValidation, "hbs_command_launch_authorization_invalid") => {
            "hbs_command_launch_authorization_invalid"
        }
        (PolicyRootCapture, "runtime_sandbox_policy_root_authority_invalid") => {
            "runtime_sandbox_policy_root_authority_invalid"
        }
        (PolicyRootCapture, "runtime_sandbox_policy_root_authority_changed") => {
            "runtime_sandbox_policy_root_authority_changed"
        }
        (
            PolicyRootPreSpawnRevalidation | PolicyRootCommitRevalidation,
            "runtime_sandbox_policy_root_authority_changed",
        ) => "runtime_sandbox_policy_root_authority_changed",
        (TargetResume, "runtime_sandbox_runner_resume_failed") => {
            "runtime_sandbox_runner_resume_failed"
        }
        (CommitValidation, "runtime_sandbox_runner_commit_missing") => {
            "runtime_sandbox_runner_commit_missing"
        }
        (PostStartControl, "runtime_sandbox_runner_control_frame_invalid") => {
            "runtime_sandbox_runner_control_frame_invalid"
        }
        (PostStartControl, "runtime_command_conpty_resize_unavailable") => {
            "runtime_command_conpty_resize_unavailable"
        }
        (PostStartControl, "runtime_command_conpty_resize_failed") => {
            "runtime_command_conpty_resize_failed"
        }
        (PostStartControl, "runtime_command_terminal_size_invalid") => {
            "runtime_command_terminal_size_invalid"
        }
        (TargetPreparation, value) => target_preparation_reason_code(value)?,
        _ => return None,
    };
    Some(reason)
}

fn target_preparation_reason_code(value: &str) -> Option<&'static str> {
    Some(match value {
        "runtime_command_terminal_size_invalid" => "runtime_command_terminal_size_invalid",
        "runtime_command_conpty_unavailable" => "runtime_command_conpty_unavailable",
        "runtime_command_conpty_unsupported" => "runtime_command_conpty_unsupported",
        "runtime_command_conpty_pipe_create_failed" => "runtime_command_conpty_pipe_create_failed",
        "runtime_command_conpty_create_failed" => "runtime_command_conpty_create_failed",
        "runtime_command_conpty_attribute_failed" => "runtime_command_conpty_attribute_failed",
        "runtime_command_conpty_input_unavailable" => "runtime_command_conpty_input_unavailable",
        "runtime_command_conpty_output_unavailable" => "runtime_command_conpty_output_unavailable",
        "runtime_sandbox_base_token_open_failed" => "runtime_sandbox_base_token_open_failed",
        "runtime_sandbox_capability_sids_invalid" => "runtime_sandbox_capability_sids_invalid",
        "runtime_sandbox_default_dacl_failed" => "runtime_sandbox_default_dacl_failed",
        "runtime_sandbox_logon_sid_missing" => "runtime_sandbox_logon_sid_missing",
        "runtime_sandbox_privilege_adjust_failed" => "runtime_sandbox_privilege_adjust_failed",
        "runtime_sandbox_privilege_lookup_failed" => "runtime_sandbox_privilege_lookup_failed",
        "runtime_sandbox_privilege_verification_failed" => {
            "runtime_sandbox_privilege_verification_failed"
        }
        "runtime_sandbox_restricted_token_create_failed" => {
            "runtime_sandbox_restricted_token_create_failed"
        }
        "runtime_sandbox_restricted_token_unconfirmed" => {
            "runtime_sandbox_restricted_token_unconfirmed"
        }
        "runtime_sandbox_runner_identity_mismatch" => "runtime_sandbox_runner_identity_mismatch",
        "runtime_sandbox_sid_copy_failed" => "runtime_sandbox_sid_copy_failed",
        "runtime_sandbox_sid_invalid" => "runtime_sandbox_sid_invalid",
        "runtime_sandbox_sid_string_failed" => "runtime_sandbox_sid_string_failed",
        "runtime_sandbox_target_token_unconfirmed" => "runtime_sandbox_target_token_unconfirmed",
        "runtime_sandbox_token_query_failed" => "runtime_sandbox_token_query_failed",
        "runtime_sandbox_token_user_invalid" => "runtime_sandbox_token_user_invalid",
        "runtime_sandbox_world_sid_failed" => "runtime_sandbox_world_sid_failed",
        "runtime_sandbox_attribute_list_failed" => "runtime_sandbox_attribute_list_failed",
        "runtime_sandbox_command_line_too_long" => "runtime_sandbox_command_line_too_long",
        "runtime_sandbox_environment_invalid" => "runtime_sandbox_environment_invalid",
        "runtime_sandbox_handle_list_failed" => "runtime_sandbox_handle_list_failed",
        "runtime_sandbox_job_config_failed" => "runtime_sandbox_job_config_failed",
        "runtime_sandbox_job_create_failed" => "runtime_sandbox_job_create_failed",
        "runtime_sandbox_job_limits_query_failed" => "runtime_sandbox_job_limits_query_failed",
        "runtime_sandbox_job_limits_unconfirmed" => "runtime_sandbox_job_limits_unconfirmed",
        "runtime_sandbox_job_list_failed" => "runtime_sandbox_job_list_failed",
        "runtime_sandbox_job_membership_unconfirmed" => {
            "runtime_sandbox_job_membership_unconfirmed"
        }
        "runtime_sandbox_job_query_failed" => "runtime_sandbox_job_query_failed",
        "runtime_sandbox_private_desktop_acl_failed" => {
            "runtime_sandbox_private_desktop_acl_failed"
        }
        "runtime_sandbox_private_desktop_create_failed" => {
            "runtime_sandbox_private_desktop_create_failed"
        }
        "runtime_sandbox_random_failed" => "runtime_sandbox_random_failed",
        "runtime_sandbox_stdio_inheritance_failed" => "runtime_sandbox_stdio_inheritance_failed",
        "runtime_sandbox_target_spawn_failed" => "runtime_sandbox_target_spawn_failed",
        AUTHORIZATION_EXPIRED_REASON => AUTHORIZATION_EXPIRED_REASON,
        "hbs_command_launch_authorization_invalid" => "hbs_command_launch_authorization_invalid",
        _ => return None,
    })
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn error(reason_code: &'static str) -> NativeSandboxError {
    NativeSandboxError::plain(reason_code)
}

fn last_error(reason_code: &'static str) -> NativeSandboxError {
    NativeSandboxError::last(reason_code)
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    fn test_launch_request(executable_path: &str) -> ElevatedSandboxLaunchRequest {
        ElevatedSandboxLaunchRequest {
            runner_path: r"C:\HBS\hbs-runtime-command-runner.exe".to_string(),
            runner_working_directory: r"C:\HBS".to_string(),
            credential: SandboxCredential {
                username: "HBSSandboxOffline".to_string(),
                sid: "S-1-5-21-1-2-3-1001".to_string(),
                password: "old-password".to_string(),
            },
            policy_sha256: format!("sha256:{}", "a".repeat(64)),
            executable_path: executable_path.to_string(),
            argv: Vec::new(),
            cwd: r"C:\workspace".to_string(),
            env: BTreeMap::new(),
            filesystem_capability_sids: vec!["S-1-5-21-1-2-3-2001".to_string()],
            additional_restricting_sids: Vec::new(),
            sandbox_policy_root_authorities: None,
            terminal_session: TerminalSession::default(),
            use_private_desktop: true,
            authorization_deadline: None,
        }
    }

    #[test]
    fn unicode_launch_values_use_utf16_limits() {
        let mut request = test_launch_request(r"C:\Windows\System32\cmd.exe");
        let runner = std::env::current_exe().expect("test executable");
        request.runner_path = runner.to_string_lossy().into_owned();
        request.runner_working_directory = runner
            .parent()
            .expect("test directory")
            .to_string_lossy()
            .into_owned();
        for value in ["文".repeat(20_000), "😀".repeat(16_000)] {
            request.argv = vec![value.clone()];
            request.env.insert("UNICODE_VALUE".to_string(), value);
            validate_request(&request).expect("valid Windows UTF-16 value");
        }
        request
            .env
            .insert("UNICODE_VALUE".to_string(), "😀".repeat(16_384));
        assert!(validate_request(&request).is_err());
    }

    #[test]
    fn ready_target_is_not_committed_after_outer_ancestor_drift() {
        let commit_transmitted = Cell::new(false);
        let mut verify_outer_full_chain =
            || Err(error("runtime_sandbox_policy_root_authority_changed"));

        let failure = cross_host_commit_barrier(&mut verify_outer_full_chain, || {
            commit_transmitted.set(true);
            Ok(())
        })
        .expect_err("outer namespace drift must stop the Ready-to-Commit transition");

        assert!(!commit_transmitted.get());
        assert_eq!(
            failure.reason_code,
            "runtime_sandbox_policy_root_authority_changed"
        );
        assert_eq!(
            failure.target_process_spawn_state,
            FailedTargetSpawnState::NotStarted
        );
        assert_eq!(failure.runner_stage, None);
    }

    fn credential_error(reason_code: &'static str, code: u32) -> NativeSandboxError {
        NativeSandboxError::code(reason_code, code)
    }

    #[test]
    fn runner_pipe_names_are_hbs_owned_and_local() {
        let names = pipe_names("0123456789abcdef0123456789abcdef");
        assert!(names.iter().all(|name| is_safe_pipe_name(name)));
        assert!(names.iter().all(|name| !name.contains("codex-runner")));
    }

    #[test]
    fn runner_pipe_connect_timeout_joins_the_cancelled_worker() {
        let nonce = random_hex_128().expect("nonce");
        let names = pipe_names(&nonce);
        let pipes = RunnerPipes::create(&names, "S-1-5-18").expect("runner pipes");
        let started = Instant::now();

        let error = connect_runner_pipes_with_timeout(&pipes, u32::MAX, Duration::from_millis(25))
            .expect_err("unconnected pipes must time out");

        assert_eq!(error.reason_code, "runtime_sandbox_runner_connect_timeout");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn runner_reason_allowlist_preserves_bounded_conpty_failures() {
        for reason_code in [
            "runtime_command_conpty_unsupported",
            "runtime_command_conpty_pipe_create_failed",
            "runtime_command_conpty_create_failed",
            "runtime_command_conpty_attribute_failed",
            "runtime_command_conpty_input_unavailable",
            "runtime_command_conpty_output_unavailable",
        ] {
            assert_eq!(
                runner_reason_code(RunnerFailureStage::TargetPreparation, reason_code),
                Some(reason_code)
            );
        }
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::TargetPreparation,
                "attacker_controlled_reason"
            ),
            None
        );
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::SpawnRequestValidation,
                "runtime_sandbox_target_spawn_failed"
            ),
            None
        );
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::TargetPreparation,
                "runtime_sandbox_job_query_failed"
            ),
            Some("runtime_sandbox_job_query_failed")
        );
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::RunnerIdentityValidation,
                "runtime_sandbox_job_query_failed"
            ),
            None
        );
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::RunnerIdentityValidation,
                "runtime_sandbox_sid_copy_failed"
            ),
            Some("runtime_sandbox_sid_copy_failed")
        );
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::TargetPreparation,
                "runtime_sandbox_sid_copy_failed"
            ),
            Some("runtime_sandbox_sid_copy_failed")
        );
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::SpawnRequestValidation,
                "runtime_sandbox_sid_copy_failed"
            ),
            None
        );
    }

    #[test]
    fn target_preparation_allowlist_covers_every_reachable_static_failure() {
        let reachable = [
            "runtime_command_terminal_size_invalid",
            "runtime_command_conpty_unavailable",
            "runtime_command_conpty_unsupported",
            "runtime_command_conpty_pipe_create_failed",
            "runtime_command_conpty_create_failed",
            "runtime_command_conpty_attribute_failed",
            "runtime_command_conpty_input_unavailable",
            "runtime_command_conpty_output_unavailable",
            "runtime_sandbox_base_token_open_failed",
            "runtime_sandbox_capability_sids_invalid",
            "runtime_sandbox_default_dacl_failed",
            "runtime_sandbox_logon_sid_missing",
            "runtime_sandbox_privilege_adjust_failed",
            "runtime_sandbox_privilege_lookup_failed",
            "runtime_sandbox_privilege_verification_failed",
            "runtime_sandbox_restricted_token_create_failed",
            "runtime_sandbox_restricted_token_unconfirmed",
            "runtime_sandbox_runner_identity_mismatch",
            "runtime_sandbox_sid_copy_failed",
            "runtime_sandbox_sid_invalid",
            "runtime_sandbox_sid_string_failed",
            "runtime_sandbox_target_token_unconfirmed",
            "runtime_sandbox_token_query_failed",
            "runtime_sandbox_token_user_invalid",
            "runtime_sandbox_world_sid_failed",
            "runtime_sandbox_attribute_list_failed",
            "runtime_sandbox_command_line_too_long",
            "runtime_sandbox_environment_invalid",
            "runtime_sandbox_handle_list_failed",
            "runtime_sandbox_job_config_failed",
            "runtime_sandbox_job_create_failed",
            "runtime_sandbox_job_limits_query_failed",
            "runtime_sandbox_job_limits_unconfirmed",
            "runtime_sandbox_job_list_failed",
            "runtime_sandbox_job_membership_unconfirmed",
            "runtime_sandbox_job_query_failed",
            "runtime_sandbox_private_desktop_acl_failed",
            "runtime_sandbox_private_desktop_create_failed",
            "runtime_sandbox_random_failed",
            "runtime_sandbox_stdio_inheritance_failed",
            "runtime_sandbox_target_spawn_failed",
            AUTHORIZATION_EXPIRED_REASON,
            "hbs_command_launch_authorization_invalid",
        ];
        for reason_code in reachable {
            assert_eq!(
                runner_reason_code(RunnerFailureStage::TargetPreparation, reason_code),
                Some(reason_code),
                "missing TargetPreparation reason: {reason_code}"
            );
        }
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::TargetPreparation,
                "runtime_sandbox_job_preserve_failed"
            ),
            None
        );
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::TargetPreparation,
                "runtime_sandbox_target_desktop_unconfirmed"
            ),
            None
        );
    }

    #[test]
    fn runner_error_evidence_requires_exact_version_nonce_and_stage_reason_pair() {
        let nonce = "0123456789abcdef0123456789abcdef";
        let evidence = RunnerErrorEvidence {
            schema_version: RUNNER_PROTOCOL_VERSION,
            nonce: nonce.to_string(),
            stage: RunnerFailureStage::PolicyRootCommitRevalidation,
            reason_code: "runtime_sandbox_policy_root_authority_changed".to_string(),
            windows_error_code: None,
        };
        let error = runner_error(evidence.clone(), nonce);
        assert_eq!(
            error.reason_code,
            "runtime_sandbox_policy_root_authority_changed"
        );
        assert_eq!(
            error.runner_stage,
            Some(RunnerFailureStage::PolicyRootCommitRevalidation)
        );

        let mut wrong_nonce = evidence.clone();
        wrong_nonce.nonce = "fedcba9876543210fedcba9876543210".to_string();
        assert_eq!(
            runner_error(wrong_nonce, nonce).reason_code,
            "runtime_sandbox_runner_error_evidence_invalid"
        );

        let mut wrong_pair = evidence;
        wrong_pair.stage = RunnerFailureStage::TargetPreparation;
        assert_eq!(
            runner_error(wrong_pair, nonce).reason_code,
            "runtime_sandbox_runner_rejected"
        );

        for reason_code in [
            AUTHORIZATION_EXPIRED_REASON,
            "hbs_command_launch_authorization_invalid",
        ] {
            let authorization = RunnerErrorEvidence {
                schema_version: RUNNER_PROTOCOL_VERSION,
                nonce: nonce.to_string(),
                stage: RunnerFailureStage::AuthorizationValidation,
                reason_code: reason_code.to_string(),
                windows_error_code: None,
            };
            let error = runner_error(authorization, nonce);
            assert_eq!(error.reason_code, reason_code);
            assert_eq!(
                error.runner_stage,
                Some(RunnerFailureStage::AuthorizationValidation)
            );
            assert_eq!(
                runner_reason_code(RunnerFailureStage::SpawnRequestValidation, reason_code),
                None
            );
        }

        let capture_changed = RunnerErrorEvidence {
            schema_version: RUNNER_PROTOCOL_VERSION,
            nonce: nonce.to_string(),
            stage: RunnerFailureStage::PolicyRootCapture,
            reason_code: "runtime_sandbox_policy_root_authority_changed".to_string(),
            windows_error_code: None,
        };
        let error = runner_error(capture_changed, nonce);
        assert_eq!(
            error.reason_code,
            "runtime_sandbox_policy_root_authority_changed"
        );
        assert_eq!(
            error.runner_stage,
            Some(RunnerFailureStage::PolicyRootCapture)
        );
        assert_eq!(
            runner_reason_code(
                RunnerFailureStage::RunnerIdentityValidation,
                "runtime_sandbox_policy_root_authority_changed"
            ),
            None
        );
    }

    #[test]
    fn post_commit_error_proves_not_started_only_for_authenticated_pre_resume_stages() {
        let nonce = "0123456789abcdef0123456789abcdef";
        for (stage, reason_code) in [
            (
                RunnerFailureStage::CommitValidation,
                "runtime_sandbox_runner_commit_missing",
            ),
            (
                RunnerFailureStage::PolicyRootCommitRevalidation,
                "runtime_sandbox_policy_root_authority_changed",
            ),
            (
                RunnerFailureStage::AuthorizationCommitValidation,
                AUTHORIZATION_EXPIRED_REASON,
            ),
            (
                RunnerFailureStage::TargetResume,
                "runtime_sandbox_runner_resume_failed",
            ),
        ] {
            let error = post_commit_runner_error(
                RunnerErrorEvidence {
                    schema_version: RUNNER_PROTOCOL_VERSION,
                    nonce: nonce.to_string(),
                    stage,
                    reason_code: reason_code.to_string(),
                    windows_error_code: None,
                },
                nonce,
            );
            assert_eq!(error.reason_code, reason_code);
            assert_eq!(error.runner_stage, Some(stage));
            assert_eq!(
                error.target_process_spawn_state,
                FailedTargetSpawnState::NotStarted
            );
        }

        let invalid_nonce = post_commit_runner_error(
            RunnerErrorEvidence {
                schema_version: RUNNER_PROTOCOL_VERSION,
                nonce: "fedcba9876543210fedcba9876543210".to_string(),
                stage: RunnerFailureStage::TargetResume,
                reason_code: "runtime_sandbox_runner_resume_failed".to_string(),
                windows_error_code: None,
            },
            nonce,
        );
        assert_eq!(
            invalid_nonce.target_process_spawn_state,
            FailedTargetSpawnState::Unknown
        );
        assert_eq!(invalid_nonce.runner_stage, None);

        for (stage, reason_code) in [
            (
                RunnerFailureStage::TargetPreparation,
                "runtime_sandbox_target_spawn_failed",
            ),
            (
                RunnerFailureStage::PostStartControl,
                "runtime_sandbox_runner_control_frame_invalid",
            ),
        ] {
            let error = post_commit_runner_error(
                RunnerErrorEvidence {
                    schema_version: RUNNER_PROTOCOL_VERSION,
                    nonce: nonce.to_string(),
                    stage,
                    reason_code: reason_code.to_string(),
                    windows_error_code: None,
                },
                nonce,
            );
            assert_eq!(error.runner_stage, Some(stage));
            assert_eq!(
                error.target_process_spawn_state,
                FailedTargetSpawnState::Unknown
            );
        }
    }

    #[test]
    fn post_commit_transport_or_started_evidence_failure_is_unknown() {
        for reason_code in [
            "runtime_sandbox_runner_commit_write_failed",
            "runtime_sandbox_runner_response_failed",
            "runtime_sandbox_runner_exited_early",
            "runtime_sandbox_runner_response_timeout",
            "runtime_sandbox_runner_started_invalid",
        ] {
            let error = post_commit_unconfirmed(error(reason_code));
            assert_eq!(error.reason_code, reason_code);
            assert_eq!(
                error.target_process_spawn_state,
                FailedTargetSpawnState::Unknown
            );
        }
    }

    #[test]
    fn launch_path_validator_rejects_device_and_ads_paths() {
        assert!(is_safe_windows_absolute_path(r"C:\workspace\tool.exe"));
        assert!(is_safe_windows_absolute_path(r"\\server\share\tool.exe"));
        assert!(!is_safe_windows_absolute_path(r"\\?\C:\workspace\tool.exe"));
        assert!(!is_safe_windows_absolute_path(
            r"C:\workspace\tool.exe:stream"
        ));
    }

    #[test]
    fn windows_argument_quoting_preserves_spaces_and_quotes() {
        assert_eq!(quote_windows_arg("plain"), "plain");
        assert_eq!(quote_windows_arg("two words"), "\"two words\"");
        assert_eq!(quote_windows_arg("a\"b"), "\"a\\\"b\"");
    }

    #[test]
    fn desktop_evidence_matches_the_codex_launch_contract() {
        let private = format!("HBSSandboxDesktop-{}", "a".repeat(32));
        assert!(valid_runner_desktop_evidence(true, Some(&private)));
        assert!(valid_runner_desktop_evidence(false, None));
        assert!(!valid_runner_desktop_evidence(false, Some("Default")));
        assert!(!valid_runner_desktop_evidence(true, Some("Default")));
    }

    #[test]
    fn credential_refresh_classification_matches_codex_windows_errors() {
        for code in [
            ERROR_LOGON_FAILURE,
            ERROR_NO_SUCH_LOGON_SESSION,
            ERROR_PASSWORD_EXPIRED,
            ERROR_PASSWORD_MUST_CHANGE,
        ] {
            assert!(is_refreshable_sandbox_credential_error(
                &credential_error("runtime_sandbox_runner_logon_failed", code),
                r"C:\Windows\System32\cmd.exe",
            ));
            assert!(is_refreshable_sandbox_credential_error(
                &credential_error("runtime_sandbox_target_spawn_failed", code),
                r"C:\Windows\System32\cmd.exe",
            ));
            assert!(!is_refreshable_sandbox_credential_error(
                &credential_error("runtime_sandbox_runner_logon_failed", code)
                    .with_unknown_target_spawn_state(),
                r"C:\Windows\System32\cmd.exe",
            ));
        }
        assert!(!is_refreshable_sandbox_credential_error(
            &credential_error(
                "runtime_sandbox_runner_pipe_connect_failed",
                ERROR_LOGON_FAILURE
            ),
            r"C:\Windows\System32\cmd.exe",
        ));
        assert!(!is_refreshable_sandbox_credential_error(
            &credential_error("runtime_sandbox_runner_logon_failed", 5),
            r"C:\Windows\System32\cmd.exe",
        ));
        // ERROR_LOGON_TYPE_NOT_GRANTED is a policy/setup failure, not a stale
        // password or logon-session signal. Preserve 1385 for diagnostics and
        // never rotate credentials or retry the command for it.
        assert!(!is_refreshable_sandbox_credential_error(
            &credential_error("runtime_sandbox_runner_logon_failed", 1385),
            r"C:\Windows\System32\cmd.exe",
        ));
        assert!(!is_refreshable_sandbox_credential_error(
            &NativeSandboxError {
                reason_code: "runtime_sandbox_runner_logon_failed",
                windows_error_code: None,
                runner_stage: None,
                target_process_spawn_state: FailedTargetSpawnState::NotStarted,
                setup_issue_codes: Vec::new(),
            },
            r"C:\Windows\System32\cmd.exe",
        ));
        assert!(!is_refreshable_sandbox_credential_error(
            &credential_error("runtime_sandbox_runner_logon_failed", ERROR_LOGON_FAILURE)
                .with_unknown_target_spawn_state(),
            r"C:\Windows\System32\cmd.exe",
        ));
    }

    #[test]
    fn target_spawn_1312_does_not_rotate_credentials_for_windows_apps() {
        let error = credential_error(
            "runtime_sandbox_target_spawn_failed",
            ERROR_NO_SUCH_LOGON_SESSION,
        );
        assert!(!is_refreshable_sandbox_credential_error(
            &error,
            r"C:\Program Files\WindowsApps\Contoso.App\tool.exe",
        ));
        assert!(!is_refreshable_sandbox_credential_error(
            &error,
            r"C:\Program Files\windowsapps\Contoso.App\tool.exe",
        ));
        assert!(is_refreshable_sandbox_credential_error(
            &credential_error("runtime_sandbox_target_spawn_failed", ERROR_LOGON_FAILURE,),
            r"C:\Program Files\WindowsApps\Contoso.App\tool.exe",
        ));
        assert!(is_refreshable_sandbox_credential_error(
            &credential_error(
                "runtime_sandbox_runner_logon_failed",
                ERROR_NO_SUCH_LOGON_SESSION,
            ),
            r"C:\Program Files\WindowsApps\Contoso.App\tool.exe",
        ));
    }

    #[test]
    fn refreshable_failure_rotates_then_retries_exactly_once() {
        for code in [
            ERROR_LOGON_FAILURE,
            ERROR_PASSWORD_EXPIRED,
            ERROR_PASSWORD_MUST_CHANGE,
        ] {
            let spawn_calls = Cell::new(0_u32);
            let refresh_calls = Cell::new(0_u32);
            let result = retry_elevated_spawn_once(
                test_launch_request(r"C:\Windows\System32\cmd.exe"),
                |request| {
                    spawn_calls.set(spawn_calls.get() + 1);
                    if spawn_calls.get() == 1 {
                        assert_eq!(request.credential.password, "old-password");
                        Err(credential_error(
                            "runtime_sandbox_runner_logon_failed",
                            code,
                        ))
                    } else {
                        assert_eq!(request.credential.password, "new-password");
                        Ok("sandboxed")
                    }
                },
                || {
                    refresh_calls.set(refresh_calls.get() + 1);
                    Ok(SandboxCredential {
                        username: "HBSSandboxOffline".to_string(),
                        sid: "S-1-5-21-1-2-3-1001".to_string(),
                        password: "new-password".to_string(),
                    })
                },
            );
            assert_eq!(result.expect("second sandboxed launch"), "sandboxed");
            assert_eq!(spawn_calls.get(), 2);
            assert_eq!(refresh_calls.get(), 1);
        }
    }

    #[test]
    fn second_credential_failure_is_returned_without_a_loop() {
        for code in [
            ERROR_LOGON_FAILURE,
            ERROR_PASSWORD_EXPIRED,
            ERROR_PASSWORD_MUST_CHANGE,
        ] {
            let spawn_calls = Cell::new(0_u32);
            let refresh_calls = Cell::new(0_u32);
            let error = retry_elevated_spawn_once(
                test_launch_request(r"C:\Windows\System32\cmd.exe"),
                |_| {
                    spawn_calls.set(spawn_calls.get() + 1);
                    Err::<(), _>(credential_error(
                        "runtime_sandbox_runner_logon_failed",
                        code,
                    ))
                },
                || {
                    refresh_calls.set(refresh_calls.get() + 1);
                    Ok(SandboxCredential {
                        username: "HBSSandboxOffline".to_string(),
                        sid: "S-1-5-21-1-2-3-1001".to_string(),
                        password: "new-password".to_string(),
                    })
                },
            )
            .expect_err("second failure must be final");
            assert_eq!(error.reason_code, "runtime_sandbox_runner_logon_failed");
            assert_eq!(spawn_calls.get(), 2);
            assert_eq!(refresh_calls.get(), 1);
        }
    }

    #[test]
    fn unrelated_failure_does_not_refresh_or_retry() {
        let spawn_calls = Cell::new(0_u32);
        let refresh_calls = Cell::new(0_u32);
        let error = retry_elevated_spawn_once(
            test_launch_request(r"C:\Windows\System32\cmd.exe"),
            |_| {
                spawn_calls.set(spawn_calls.get() + 1);
                Err::<(), _>(credential_error(
                    "runtime_sandbox_runner_pipe_connect_failed",
                    ERROR_LOGON_FAILURE,
                ))
            },
            || {
                refresh_calls.set(refresh_calls.get() + 1);
                unreachable!("unrelated errors must not request credentials")
            },
        )
        .expect_err("unrelated failure remains final");
        assert_eq!(
            error.reason_code,
            "runtime_sandbox_runner_pipe_connect_failed"
        );
        assert_eq!(spawn_calls.get(), 1);
        assert_eq!(refresh_calls.get(), 0);
    }

    #[test]
    fn outer_authority_drift_never_triggers_credential_refresh() {
        let spawn_calls = Cell::new(0_u32);
        let refresh_calls = Cell::new(0_u32);
        let failure = retry_elevated_spawn_once(
            test_launch_request(r"C:\Windows\System32\cmd.exe"),
            |_| {
                spawn_calls.set(spawn_calls.get() + 1);
                Err::<(), _>(error("runtime_sandbox_policy_root_authority_changed"))
            },
            || {
                refresh_calls.set(refresh_calls.get() + 1);
                unreachable!("authority drift is not a credential failure")
            },
        )
        .expect_err("outer authority drift remains final");

        assert_eq!(
            failure.reason_code,
            "runtime_sandbox_policy_root_authority_changed"
        );
        assert_eq!(
            failure.target_process_spawn_state,
            FailedTargetSpawnState::NotStarted
        );
        assert_eq!(spawn_calls.get(), 1);
        assert_eq!(refresh_calls.get(), 0);
    }

    #[test]
    fn unknown_spawn_truth_never_refreshes_credentials_or_retries() {
        let spawn_calls = Cell::new(0_u32);
        let refresh_calls = Cell::new(0_u32);
        let error = retry_elevated_spawn_once(
            test_launch_request(r"C:\Windows\System32\cmd.exe"),
            |_| {
                spawn_calls.set(spawn_calls.get() + 1);
                Err::<(), _>(
                    credential_error("runtime_sandbox_runner_logon_failed", ERROR_LOGON_FAILURE)
                        .with_unknown_target_spawn_state(),
                )
            },
            || {
                refresh_calls.set(refresh_calls.get() + 1);
                unreachable!("unknown spawn truth must not request credentials")
            },
        )
        .expect_err("unknown failure remains final");
        assert_eq!(
            error.target_process_spawn_state,
            FailedTargetSpawnState::Unknown
        );
        assert_eq!(spawn_calls.get(), 1);
        assert_eq!(refresh_calls.get(), 0);
    }
}
