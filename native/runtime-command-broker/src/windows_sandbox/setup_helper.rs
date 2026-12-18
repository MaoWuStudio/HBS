// SPDX-License-Identifier: MPL-2.0

#![cfg(windows)]

//! Per-invocation transport for the elevated setup helper.
//!
//! `ShellExecuteExW` cannot attach caller-selected standard handles to a UAC
//! child.  The broker therefore creates a nonce-bound local named pipe and the
//! helper installs that pipe as its stdout before emitting its one JSON line.
//! The server authenticates the exact process returned by `ShellExecuteExW`,
//! bounds the line, and never consults a durable report from an older run.

use std::mem::{size_of, zeroed};
use std::path::Path;
use std::ptr::null_mut;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde::Deserialize;
use windows_sys::Win32::Foundation::{
    DuplicateHandle, GetLastError, LocalFree, DUPLICATE_SAME_ACCESS, ERROR_BROKEN_PIPE,
    ERROR_CANCELLED, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows_sys::Win32::Storage::FileSystem::{ReadFile, FILE_FLAG_FIRST_PIPE_INSTANCE};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PIPE_READMODE_BYTE,
    PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentThread, GetExitCodeProcess, GetProcessId, WaitForSingleObject,
    INFINITE,
};
use windows_sys::Win32::System::IO::CancelSynchronousIo;
use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};

use super::authorization::LaunchAuthorizationDeadline;
use super::process::{
    current_process_user_sid, ensure_launch_authorization_current, NativeSandboxError, OwnedHandle,
};
use super::setup::SetupRequest;

const SETUP_OUTPUT_PIPE_PREFIX: &str = r"\\.\pipe\hbs-windows-sandbox-setup-stdout-";
const SETUP_OUTPUT_THREAD_START_TIMEOUT: Duration = Duration::from_secs(15);
const SETUP_OUTPUT_FINISH_TIMEOUT: Duration = Duration::from_secs(2);
const SETUP_OUTPUT_CANCEL_GRACE_TIMEOUT: Duration = Duration::from_secs(2);
const PIPE_ACCESS_INBOUND: u32 = 0x0000_0001;
const BUILTIN_ADMINISTRATORS_SID: &str = "S-1-5-32-544";
const LOCAL_SYSTEM_SID: &str = "S-1-5-18";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupHelperOperation {
    EnsureReady,
    RefreshCredentials,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetupHelperOutput {
    schema_version: u32,
    ok: bool,
    ready: bool,
    error_code: Option<String>,
    issue_codes: Vec<String>,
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

struct OutputCapture {
    pipe: OwnedHandle,
    nonce: String,
}

/// Windows kernel handles are process-wide. This wrapper transfers the sole
/// owning reference to the reader thread so a timed-out caller can detach the
/// worker without closing or reusing a handle that the worker may still touch.
struct WorkerPipe(OwnedHandle);

impl WorkerPipe {
    fn raw(&self) -> HANDLE {
        self.0.raw()
    }
}

// SAFETY: `WorkerPipe` is moved exactly once into the worker and is never
// accessed again by the spawning thread. Windows HANDLE values are valid from
// every thread in the owning process, and `OwnedHandle` closes it only on drop.
unsafe impl Send for WorkerPipe {}

/// Runs exactly one elevated helper and accepts only that process's bounded,
/// single-line stdout result.
pub fn run_elevated_setup_helper(
    setup_executable: &Path,
    request: &SetupRequest,
    operation: SetupHelperOperation,
    authorization_deadline: Option<LaunchAuthorizationDeadline>,
) -> Result<(), NativeSandboxError> {
    let payload = serde_json::to_vec(request).map_err(|_| operation.payload_error())?;
    if payload.is_empty() {
        return Err(operation.payload_error());
    }

    let output_capture = OutputCapture::create()?;
    let parameters = build_parameters(operation, &output_capture.nonce, &payload);
    let executable = to_wide_path(setup_executable)?;
    let parameters = to_wide(&parameters);
    let verb = to_wide("runas");
    let mut execution: SHELLEXECUTEINFOW = unsafe { zeroed() };
    execution.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
    execution.fMask = SEE_MASK_NOCLOSEPROCESS;
    execution.lpVerb = verb.as_ptr();
    execution.lpFile = executable.as_ptr();
    execution.lpParameters = parameters.as_ptr();
    execution.nShow = 0;
    ensure_launch_authorization_current(authorization_deadline)?;
    if unsafe { ShellExecuteExW(&mut execution) } == 0 || execution.hProcess.is_null() {
        let code = unsafe { GetLastError() };
        return Err(NativeSandboxError::code(
            if code == ERROR_CANCELLED {
                operation.elevation_cancelled_reason()
            } else {
                operation.launch_failed_reason()
            },
            code,
        ));
    }
    let process = OwnedHandle::new(execution.hProcess, operation.launch_failed_reason())?;
    let process_id = unsafe { GetProcessId(process.raw()) };
    if process_id == 0 {
        return Err(NativeSandboxError::last(operation.launch_failed_reason()));
    }
    let output_reader = output_capture.start_reader(process_id)?;

    if unsafe { WaitForSingleObject(process.raw(), INFINITE) } != WAIT_OBJECT_0 {
        return Err(NativeSandboxError::last(operation.wait_failed_reason()));
    }
    let mut exit_code = 1_u32;
    if unsafe { GetExitCodeProcess(process.raw(), &mut exit_code) } == 0 {
        return Err(NativeSandboxError::last(operation.wait_failed_reason()));
    }
    let output = output_reader.finish()?;
    interpret_output(operation, exit_code, &output)
}

impl SetupHelperOperation {
    fn operation_argument(self) -> Option<&'static str> {
        match self {
            Self::EnsureReady => None,
            Self::RefreshCredentials => Some("--refresh-credentials"),
        }
    }

    fn payload_error(self) -> NativeSandboxError {
        NativeSandboxError::plain(match self {
            Self::EnsureReady => "runtime_sandbox_setup_payload_invalid",
            Self::RefreshCredentials => "runtime_sandbox_credential_refresh_payload_invalid",
        })
    }

    fn elevation_cancelled_reason(self) -> &'static str {
        match self {
            Self::EnsureReady => "runtime_sandbox_setup_elevation_cancelled",
            Self::RefreshCredentials => "runtime_sandbox_credential_refresh_elevation_cancelled",
        }
    }

    fn launch_failed_reason(self) -> &'static str {
        match self {
            Self::EnsureReady => "runtime_sandbox_setup_launch_failed",
            Self::RefreshCredentials => "runtime_sandbox_credential_refresh_launch_failed",
        }
    }

    fn wait_failed_reason(self) -> &'static str {
        match self {
            Self::EnsureReady => "runtime_sandbox_setup_wait_failed",
            Self::RefreshCredentials => "runtime_sandbox_credential_refresh_wait_failed",
        }
    }

    fn helper_failed_reason(self) -> &'static str {
        match self {
            Self::EnsureReady => "runtime_sandbox_setup_failed",
            Self::RefreshCredentials => "runtime_sandbox_credential_refresh_failed",
        }
    }

    fn not_ready_reason(self) -> &'static str {
        match self {
            Self::EnsureReady => "runtime_sandbox_setup_not_ready",
            Self::RefreshCredentials => "runtime_sandbox_credential_refresh_not_ready",
        }
    }
}

fn build_parameters(operation: SetupHelperOperation, nonce: &str, payload: &[u8]) -> String {
    let mut arguments = vec![format!("--stdout-pipe={nonce}")];
    if let Some(argument) = operation.operation_argument() {
        arguments.push(argument.to_string());
    }
    arguments.push(format!(
        "--payload-base64={}",
        BASE64_STANDARD.encode(payload)
    ));
    arguments.join(" ")
}

fn interpret_output(
    operation: SetupHelperOperation,
    exit_code: u32,
    output: &[u8],
) -> Result<(), NativeSandboxError> {
    let parsed = parse_output(output)?;
    let mut issue_codes = Vec::with_capacity(parsed.issue_codes.len() + usize::from(!parsed.ok));
    for value in parsed.issue_codes {
        let code = safe_setup_issue_code(&value)
            .ok_or_else(|| NativeSandboxError::plain("runtime_sandbox_setup_output_invalid"))?;
        if issue_codes.contains(&code) {
            return Err(NativeSandboxError::plain(
                "runtime_sandbox_setup_output_invalid",
            ));
        }
        issue_codes.push(code);
    }
    if let Some(value) = parsed.error_code.as_deref() {
        let code = safe_setup_error_code(value)
            .ok_or_else(|| NativeSandboxError::plain("runtime_sandbox_setup_output_invalid"))?;
        if issue_codes.contains(&code) {
            return Err(NativeSandboxError::plain(
                "runtime_sandbox_setup_output_invalid",
            ));
        }
        issue_codes.insert(0, code);
    }
    if parsed.schema_version != 1
        || parsed.ok != (parsed.error_code.is_none())
        || parsed.ready && !parsed.ok
        || parsed.ready != (exit_code == 0)
        || (parsed.ok && !parsed.ready && issue_codes.is_empty())
    {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_setup_output_invalid",
        ));
    }
    if !parsed.ok {
        return Err(NativeSandboxError::setup(
            operation.helper_failed_reason(),
            issue_codes,
        ));
    }
    if !parsed.ready {
        return Err(NativeSandboxError::setup(
            operation.not_ready_reason(),
            issue_codes,
        ));
    }
    if !issue_codes.is_empty() {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_setup_output_invalid",
        ));
    }
    Ok(())
}

fn parse_output(output: &[u8]) -> Result<SetupHelperOutput, NativeSandboxError> {
    if output.is_empty()
        || !output.ends_with(b"\n")
        || output[..output.len() - 1].contains(&b'\n')
        || output.contains(&b'\r')
    {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_setup_output_invalid",
        ));
    }
    serde_json::from_slice(&output[..output.len() - 1])
        .map_err(|_| NativeSandboxError::plain("runtime_sandbox_setup_output_invalid"))
}

impl OutputCapture {
    fn create() -> Result<Self, NativeSandboxError> {
        let nonce = random_hex_128()?;
        let name = format!("{SETUP_OUTPUT_PIPE_PREFIX}{nonce}");
        let current_user_sid = current_process_user_sid()?;
        // `runas` may use over-the-shoulder administrator credentials, so the
        // elevated helper does not necessarily retain the caller's user SID.
        // Administrators and SYSTEM may connect, but the random first-instance
        // pipe and exact ShellExecuteEx process-id check below remain mandatory.
        let sddl = to_wide(&setup_output_pipe_sddl(&current_user_sid));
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
            return Err(NativeSandboxError::last(
                "runtime_sandbox_setup_output_pipe_acl_failed",
            ));
        }
        let descriptor = SecurityDescriptor(descriptor);
        let mut security = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: 0,
        };
        let name = to_wide(&name);
        let pipe = OwnedHandle::new(
            unsafe {
                CreateNamedPipeW(
                    name.as_ptr(),
                    PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                    1,
                    0,
                    0,
                    0,
                    &mut security,
                )
            },
            "runtime_sandbox_setup_output_pipe_create_failed",
        )?;
        Ok(Self { pipe, nonce })
    }

    fn start_reader(self, expected_process_id: u32) -> Result<OutputReader, NativeSandboxError> {
        let pipe = WorkerPipe(self.pipe);
        let (thread_handle_tx, thread_handle_rx) = mpsc::sync_channel(1);
        let (result_tx, result_rx) = mpsc::sync_channel(1);
        let thread = thread::Builder::new()
            .name("hbs-sandbox-setup-output".to_string())
            .spawn(move || {
                let mut thread_handle: HANDLE = null_mut();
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
                let _ = thread_handle_tx.send(Ok(thread_handle as usize));
                let result = read_process_stdout(pipe.raw(), expected_process_id);
                let _ = result_tx.send(result);
            })
            .map_err(|_| NativeSandboxError::plain("runtime_sandbox_setup_output_thread_failed"))?;
        let thread_handle = thread_handle_rx
            .recv_timeout(SETUP_OUTPUT_THREAD_START_TIMEOUT)
            .map_err(|_| NativeSandboxError::plain("runtime_sandbox_setup_output_thread_failed"))?
            .map_err(|code| {
                NativeSandboxError::code("runtime_sandbox_setup_output_thread_failed", code)
            })? as HANDLE;
        let thread_handle =
            OwnedHandle::new(thread_handle, "runtime_sandbox_setup_output_thread_failed")?;
        Ok(OutputReader {
            thread,
            thread_handle,
            result_rx,
        })
    }
}

struct OutputReader {
    thread: thread::JoinHandle<()>,
    thread_handle: OwnedHandle,
    result_rx: mpsc::Receiver<Result<Vec<u8>, NativeSandboxError>>,
}

impl OutputReader {
    fn finish(self) -> Result<Vec<u8>, NativeSandboxError> {
        self.finish_with_timeouts(
            SETUP_OUTPUT_FINISH_TIMEOUT,
            SETUP_OUTPUT_CANCEL_GRACE_TIMEOUT,
        )
    }

    fn finish_with_timeouts(
        self,
        finish_timeout: Duration,
        cancel_grace_timeout: Duration,
    ) -> Result<Vec<u8>, NativeSandboxError> {
        let Self {
            thread,
            thread_handle,
            result_rx,
        } = self;
        match result_rx.recv_timeout(finish_timeout) {
            Ok(result) => {
                thread.join().map_err(|_| {
                    NativeSandboxError::plain("runtime_sandbox_setup_output_thread_failed")
                })?;
                result
            }
            Err(RecvTimeoutError::Disconnected) => {
                let _ = thread.join();
                Err(NativeSandboxError::plain(
                    "runtime_sandbox_setup_output_unavailable",
                ))
            }
            Err(RecvTimeoutError::Timeout) => {
                unsafe {
                    CancelSynchronousIo(thread_handle.raw());
                }
                match result_rx.recv_timeout(cancel_grace_timeout) {
                    Ok(_) | Err(RecvTimeoutError::Disconnected) => {
                        let _ = thread.join();
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        // `CancelSynchronousIo` does not wait for cancellation and
                        // can race a worker between synchronous I/O calls. The
                        // detached worker owns `WorkerPipe`, so its raw HANDLE
                        // remains valid until that worker actually exits.
                        drop(thread);
                    }
                }
                Err(NativeSandboxError::plain(
                    "runtime_sandbox_setup_output_unavailable",
                ))
            }
        }
    }
}

fn read_process_stdout(
    pipe: HANDLE,
    expected_process_id: u32,
) -> Result<Vec<u8>, NativeSandboxError> {
    if unsafe { ConnectNamedPipe(pipe, null_mut()) } == 0 {
        let code = unsafe { GetLastError() };
        if code != ERROR_PIPE_CONNECTED {
            return Err(NativeSandboxError::code(
                "runtime_sandbox_setup_output_connect_failed",
                code,
            ));
        }
    }
    let mut client_process_id = 0_u32;
    if unsafe { GetNamedPipeClientProcessId(pipe, &mut client_process_id) } == 0 {
        return Err(NativeSandboxError::last(
            "runtime_sandbox_setup_output_identity_failed",
        ));
    }
    validate_output_client_process_id(expected_process_id, client_process_id)?;
    let mut output = Vec::new();
    let mut chunk = [0_u8; 512];
    loop {
        let mut read = 0_u32;
        if unsafe {
            ReadFile(
                pipe,
                chunk.as_mut_ptr(),
                chunk.len() as u32,
                &mut read,
                null_mut(),
            )
        } == 0
        {
            let code = unsafe { GetLastError() };
            if code == ERROR_BROKEN_PIPE {
                break;
            }
            return Err(NativeSandboxError::code(
                "runtime_sandbox_setup_output_read_failed",
                code,
            ));
        }
        if read == 0 {
            break;
        }
        output.extend_from_slice(&chunk[..read as usize]);
    }
    Ok(output)
}

fn setup_output_pipe_sddl(current_user_sid: &str) -> String {
    format!(
        "D:P(A;;GA;;;{current_user_sid})(A;;GA;;;{BUILTIN_ADMINISTRATORS_SID})(A;;GA;;;{LOCAL_SYSTEM_SID})"
    )
}

fn validate_output_client_process_id(
    expected_process_id: u32,
    client_process_id: u32,
) -> Result<(), NativeSandboxError> {
    if expected_process_id == 0 || client_process_id != expected_process_id {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_setup_output_identity_mismatch",
        ));
    }
    Ok(())
}

fn safe_setup_error_code(value: &str) -> Option<&'static str> {
    Some(match value {
        "invalid_request" => "invalid_request",
        "elevation_required" => "elevation_required",
        "setup_busy" => "setup_busy",
        "control_directory_unsafe" => "control_directory_unsafe",
        "ownership_marker_invalid" => "ownership_marker_invalid",
        "unowned_object_collision" => "unowned_object_collision",
        "account_provision_failed" => "account_provision_failed",
        "account_validation_failed" => "account_validation_failed",
        "secret_protection_failed" => "secret_protection_failed",
        "secret_state_invalid" => "secret_state_invalid",
        "firewall_policy_ineffective" => "firewall_policy_ineffective",
        "firewall_provision_failed" => "firewall_provision_failed",
        "firewall_validation_failed" => "firewall_validation_failed",
        "acl_provision_failed" => "acl_provision_failed",
        "acl_validation_failed" => "acl_validation_failed",
        "io_failed" => "io_failed",
        "win32_failed" => "win32_failed",
        _ => return None,
    })
}

fn safe_setup_issue_code(value: &str) -> Option<&'static str> {
    Some(match value {
        "owner_sid_unavailable" => "owner_sid_unavailable",
        "marker_missing" => "marker_missing",
        "marker_invalid" => "marker_invalid",
        "marker_ownership_mismatch" => "marker_ownership_mismatch",
        "unowned_object_collision" => "unowned_object_collision",
        "control_directory_unsafe" => "control_directory_unsafe",
        "setup_incomplete" => "setup_incomplete",
        "setup_request_changed" => "setup_request_changed",
        "control_acl_invalid" => "control_acl_invalid",
        "secrets_acl_invalid" => "secrets_acl_invalid",
        "accounts_invalid" => "accounts_invalid",
        "account_sid_changed" => "account_sid_changed",
        "secrets_invalid" => "secrets_invalid",
        "firewall_invalid" => "firewall_invalid",
        "root_acl_invalid" => "root_acl_invalid",
        "root_acl_principal_invalid" => "root_acl_principal_invalid",
        _ => return None,
    })
}

fn to_wide_path(path: &Path) -> Result<Vec<u16>, NativeSandboxError> {
    use std::os::windows::ffi::OsStrExt;

    if !path.is_absolute() || !path.is_file() {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_setup_path_invalid",
        ));
    }
    let mut wide = path.as_os_str().encode_wide().collect::<Vec<_>>();
    if wide.is_empty() || wide.len() >= 32_767 || wide.contains(&0) {
        return Err(NativeSandboxError::plain(
            "runtime_sandbox_setup_path_invalid",
        ));
    }
    wide.push(0);
    Ok(wide)
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn random_hex_128() -> Result<String, NativeSandboxError> {
    use std::ffi::c_void;

    #[link(name = "advapi32")]
    unsafe extern "system" {
        #[link_name = "SystemFunction036"]
        fn rtl_gen_random(buffer: *mut c_void, length: u32) -> u8;
    }
    let mut bytes = [0_u8; 16];
    if unsafe { rtl_gen_random(bytes.as_mut_ptr().cast(), bytes.len() as u32) } == 0 {
        return Err(NativeSandboxError::last("runtime_sandbox_random_failed"));
    }
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open_output_pipe_client(nonce: &str) -> OwnedHandle {
        use std::os::windows::ffi::OsStrExt;

        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, FILE_ATTRIBUTE_NORMAL, OPEN_EXISTING, SECURITY_IDENTIFICATION,
            SECURITY_SQOS_PRESENT,
        };

        let path = format!("{SETUP_OUTPUT_PIPE_PREFIX}{nonce}");
        let mut wide = Path::new(&path)
            .as_os_str()
            .encode_wide()
            .collect::<Vec<_>>();
        wide.push(0);
        OwnedHandle::new(
            unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    0x4000_0000,
                    0,
                    null_mut(),
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                    null_mut(),
                )
            },
            "open setup output test client",
        )
        .expect("open setup output test client")
    }

    fn line(json: &str) -> Vec<u8> {
        format!("{json}\n").into_bytes()
    }

    #[test]
    fn strict_output_accepts_only_safe_codes_and_consistent_exit_status() {
        let ready =
            line(r#"{"schemaVersion":1,"ok":true,"ready":true,"errorCode":null,"issueCodes":[]}"#);
        assert_eq!(
            interpret_output(SetupHelperOperation::EnsureReady, 0, &ready),
            Ok(())
        );

        let not_ready = line(
            r#"{"schemaVersion":1,"ok":true,"ready":false,"errorCode":null,"issueCodes":["marker_missing"]}"#,
        );
        let error = interpret_output(SetupHelperOperation::EnsureReady, 1, &not_ready)
            .expect_err("not ready");
        assert_eq!(error.reason_code, "runtime_sandbox_setup_not_ready");
        assert_eq!(error.windows_error_code, None);
        assert_eq!(error.setup_issue_codes, vec!["marker_missing"]);

        let unsafe_unowned_state = line(
            r#"{"schemaVersion":1,"ok":true,"ready":false,"errorCode":null,"issueCodes":["control_directory_unsafe","unowned_object_collision"]}"#,
        );
        let error = interpret_output(SetupHelperOperation::EnsureReady, 1, &unsafe_unowned_state)
            .expect_err("unsafe unowned state");
        assert_eq!(
            error.setup_issue_codes,
            vec!["control_directory_unsafe", "unowned_object_collision"]
        );

        let failed = line(
            r#"{"schemaVersion":1,"ok":false,"ready":false,"errorCode":"account_validation_failed","issueCodes":[]}"#,
        );
        let error = interpret_output(SetupHelperOperation::RefreshCredentials, 1, &failed)
            .expect_err("refresh failed");
        assert_eq!(
            error.reason_code,
            "runtime_sandbox_credential_refresh_failed"
        );
        assert_eq!(error.setup_issue_codes, vec!["account_validation_failed"]);
    }

    #[test]
    fn strict_output_accepts_valid_frames_above_the_removed_hbs_size_limit() {
        let mut ready =
            br#"{"schemaVersion":1,"ok":true,"ready":true,"errorCode":null,"issueCodes":[]}"#
                .to_vec();
        ready.extend(std::iter::repeat_n(b' ', 8 * 1024 + 1));
        ready.push(b'\n');
        assert_eq!(
            interpret_output(SetupHelperOperation::EnsureReady, 0, &ready),
            Ok(())
        );
    }

    #[test]
    fn strict_output_rejects_unknown_duplicate_multiline_and_inconsistent_shapes() {
        for output in [
            line(
                r#"{"schemaVersion":1,"ok":false,"ready":false,"errorCode":"secret_value","issueCodes":[]}"#,
            ),
            line(
                r#"{"schemaVersion":1,"ok":true,"ready":false,"errorCode":null,"issueCodes":["marker_missing","marker_missing"]}"#,
            ),
            line(
                r#"{"schemaVersion":1,"ok":true,"ready":true,"errorCode":null,"issueCodes":[]}
{}"#,
            ),
            line(
                r#"{"schemaVersion":1,"ok":true,"ready":true,"errorCode":null,"issueCodes":[],"detail":"secret"}"#,
            ),
        ] {
            assert_eq!(
                interpret_output(SetupHelperOperation::EnsureReady, 0, &output)
                    .expect_err("invalid output")
                    .reason_code,
                "runtime_sandbox_setup_output_invalid"
            );
        }
        let inconsistent =
            line(r#"{"schemaVersion":1,"ok":true,"ready":true,"errorCode":null,"issueCodes":[]}"#);
        assert_eq!(
            interpret_output(SetupHelperOperation::EnsureReady, 1, &inconsistent)
                .expect_err("exit mismatch")
                .reason_code,
            "runtime_sandbox_setup_output_invalid"
        );
    }

    #[test]
    fn helper_parameters_bind_current_stdout_pipe_and_operation() {
        let nonce = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            build_parameters(SetupHelperOperation::EnsureReady, nonce, b"{}"),
            format!("--stdout-pipe={nonce} --payload-base64=e30=")
        );
        assert_eq!(
            build_parameters(SetupHelperOperation::RefreshCredentials, nonce, b"{}"),
            format!("--stdout-pipe={nonce} --refresh-credentials --payload-base64=e30=")
        );
    }

    #[test]
    fn output_pipe_acl_supports_over_the_shoulder_admin_without_broad_principals() {
        let caller = "S-1-5-21-111-222-333-1001";
        let sddl = setup_output_pipe_sddl(caller);
        assert_eq!(
            sddl,
            concat!(
                "D:P(A;;GA;;;S-1-5-21-111-222-333-1001)",
                "(A;;GA;;;S-1-5-32-544)",
                "(A;;GA;;;S-1-5-18)"
            )
        );
        assert!(!sddl.contains("S-1-1-0"));
        assert!(!sddl.contains("S-1-5-11"));
    }

    #[test]
    fn output_pipe_still_accepts_only_the_launched_helper_process() {
        assert_eq!(validate_output_client_process_id(4242, 4242), Ok(()));
        for (expected, actual) in [(4242, 4243), (0, 0)] {
            let error = validate_output_client_process_id(expected, actual)
                .expect_err("a different or invalid process identity must fail closed");
            assert_eq!(
                error.reason_code,
                "runtime_sandbox_setup_output_identity_mismatch"
            );
            assert_eq!(error.windows_error_code, None);
        }
    }

    #[test]
    fn output_reader_cancellation_joins_the_blocked_pipe_worker() {
        use windows_sys::Win32::System::Threading::GetCurrentProcessId;

        let capture = OutputCapture::create().expect("create setup output capture");
        let nonce = capture.nonce.clone();
        let _client = open_output_pipe_client(&nonce);
        let reader = capture
            .start_reader(unsafe { GetCurrentProcessId() })
            .expect("start setup output reader");

        let error = reader
            .finish_with_timeouts(Duration::from_millis(20), Duration::from_secs(2))
            .expect_err("an open client with no output must time out");
        assert_eq!(
            error.reason_code,
            "runtime_sandbox_setup_output_unavailable"
        );
    }
}
