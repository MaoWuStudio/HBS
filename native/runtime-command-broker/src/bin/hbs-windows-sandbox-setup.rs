// SPDX-License-Identifier: MPL-2.0

const PAYLOAD_BASE64_PREFIX: &str = "--payload-base64=";
const REFRESH_CREDENTIALS_ARG: &str = "--refresh-credentials";
const INSPECT_ARG: &str = "--inspect";
const STDOUT_PIPE_PREFIX: &str = "--stdout-pipe=";
const SETUP_OUTPUT_PIPE_PREFIX: &str = r"\\.\pipe\hbs-windows-sandbox-setup-stdout-";

#[cfg(windows)]
enum SetupInputMode {
    Stdin,
    Inline(Vec<u8>),
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SetupOperation {
    EnsureReady,
    RefreshCredentials,
    Inspect,
}

#[cfg(windows)]
struct ParsedSetupInput {
    input_mode: SetupInputMode,
    operation: SetupOperation,
    stdout_pipe_nonce: Option<String>,
}

#[cfg(windows)]
fn main() {
    use std::io::{Read, Write};

    use hbs_runtime_command_broker::windows_sandbox::setup::{
        inspect_readiness, run_elevated_credential_refresh, run_elevated_setup, SetupRequest,
        WindowsWfpHardener, SETUP_COMPONENT_VERSION, SETUP_PROTOCOL_VERSION,
    };

    let arguments = std::env::args().skip(1).collect::<Vec<_>>();
    if arguments == ["--runtime-contract"] {
        emit_json(&serde_json::json!({
            "component": "windows-sandbox-setup",
            "componentVersion": SETUP_COMPONENT_VERSION,
            "protocolVersion": SETUP_PROTOCOL_VERSION,
        }));
        return;
    }
    let parsed_input = match parse_setup_input_mode(&arguments) {
        Ok(parsed) => parsed,
        Err(error) => {
            let _ = error;
            emit_result(false, false, Some("invalid_request"), &[]);
            std::process::exit(64);
        }
    };
    let _stdout_pipe = match parsed_input.stdout_pipe_nonce.as_deref() {
        Some(nonce) => match redirect_stdout_to_capture_pipe(nonce) {
            Ok(pipe) => Some(pipe),
            Err(()) => std::process::exit(74),
        },
        None => None,
    };
    let payload = match parsed_input.input_mode {
        SetupInputMode::Inline(payload) => payload,
        SetupInputMode::Stdin => {
            let mut payload = Vec::new();
            let read_result = std::io::stdin().lock().read_to_end(&mut payload);
            if let Err(error) = read_result {
                let _ = error;
                emit_result(false, false, Some("invalid_request"), &[]);
                std::process::exit(65);
            }
            payload
        }
    };
    if payload.is_empty() {
        emit_result(false, false, Some("invalid_request"), &[]);
        std::process::exit(65);
    }

    let request: SetupRequest = match serde_json::from_slice(&payload) {
        Ok(request) => request,
        Err(error) => {
            let _ = error;
            emit_result(false, false, Some("invalid_request"), &[]);
            std::process::exit(65);
        }
    };

    let setup_result = match parsed_input.operation {
        SetupOperation::EnsureReady => run_elevated_setup(&request, &WindowsWfpHardener),
        SetupOperation::RefreshCredentials => {
            run_elevated_credential_refresh(&request, &WindowsWfpHardener)
        }
        SetupOperation::Inspect => inspect_readiness(&request),
    };
    match setup_result {
        Ok(report) => {
            let mut issue_codes = report
                .issues
                .iter()
                .map(|issue| issue.code)
                .collect::<Vec<_>>();
            issue_codes.sort_unstable();
            issue_codes.dedup();
            emit_result(true, report.ready, None, &issue_codes);
            if !report.ready {
                std::process::exit(1);
            }
        }
        Err(error) => {
            emit_result(false, false, Some(&setup_error_code(error.code)), &[]);
            std::process::exit(1);
        }
    }

    fn emit_result(ok: bool, ready: bool, error_code: Option<&str>, issue_codes: &[&str]) {
        emit_json(&serde_json::json!({
            "schemaVersion": 1,
            "ok": ok,
            "ready": ready,
            "errorCode": error_code,
            "issueCodes": issue_codes,
        }));
    }

    fn emit_json(value: &serde_json::Value) {
        let mut stdout = std::io::stdout().lock();
        if serde_json::to_writer(&mut stdout, value).is_err()
            || stdout.write_all(b"\n").is_err()
            || stdout.flush().is_err()
        {
            std::process::exit(74);
        }
    }
}

#[cfg(windows)]
fn parse_setup_input_mode(arguments: &[String]) -> Result<ParsedSetupInput, String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;

    if arguments.is_empty() {
        return Ok(ParsedSetupInput {
            input_mode: SetupInputMode::Stdin,
            operation: SetupOperation::EnsureReady,
            stdout_pipe_nonce: None,
        });
    }
    let (stdout_pipe_nonce, remaining) = match arguments.first() {
        Some(argument) if argument.starts_with(STDOUT_PIPE_PREFIX) => {
            let nonce = argument
                .strip_prefix(STDOUT_PIPE_PREFIX)
                .ok_or_else(|| "invalid stdout capture pipe".to_string())?;
            if nonce.len() != 32
                || !nonce
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            {
                return Err("invalid stdout capture pipe".to_string());
            }
            (Some(nonce.to_string()), &arguments[1..])
        }
        _ => (None, arguments),
    };
    let (operation, payload_argument) = match remaining {
        [payload] => (SetupOperation::EnsureReady, payload),
        [refresh, payload] if refresh == REFRESH_CREDENTIALS_ARG => {
            (SetupOperation::RefreshCredentials, payload)
        }
        [inspect, payload] if inspect == INSPECT_ARG => (SetupOperation::Inspect, payload),
        _ => {
            return Err("setup helper accepts one payload and one strict operation at most".into())
        }
    };
    let encoded = payload_argument
        .strip_prefix(PAYLOAD_BASE64_PREFIX)
        .ok_or_else(|| "unexpected setup helper argument".to_string())?;
    if encoded.is_empty() || !encoded.is_ascii() {
        return Err("base64 setup payload has an invalid encoded length or alphabet".to_string());
    }
    let decoded = STANDARD
        .decode(encoded)
        .map_err(|_| "base64 setup payload is invalid".to_string())?;
    if decoded.is_empty() || STANDARD.encode(&decoded) != encoded {
        return Err("base64 setup payload is not canonical".to_string());
    }
    Ok(ParsedSetupInput {
        input_mode: SetupInputMode::Inline(decoded),
        operation,
        stdout_pipe_nonce,
    })
}

#[cfg(windows)]
fn setup_error_code(
    code: hbs_runtime_command_broker::windows_sandbox::setup::SetupErrorCode,
) -> &'static str {
    use hbs_runtime_command_broker::windows_sandbox::setup::SetupErrorCode;

    match code {
        SetupErrorCode::InvalidRequest => "invalid_request",
        SetupErrorCode::ElevationRequired => "elevation_required",
        SetupErrorCode::SetupBusy => "setup_busy",
        SetupErrorCode::ControlDirectoryUnsafe => "control_directory_unsafe",
        SetupErrorCode::OwnershipMarkerInvalid => "ownership_marker_invalid",
        SetupErrorCode::UnownedObjectCollision => "unowned_object_collision",
        SetupErrorCode::AccountProvisionFailed => "account_provision_failed",
        SetupErrorCode::AccountValidationFailed => "account_validation_failed",
        SetupErrorCode::SecretProtectionFailed => "secret_protection_failed",
        SetupErrorCode::SecretStateInvalid => "secret_state_invalid",
        SetupErrorCode::FirewallPolicyIneffective => "firewall_policy_ineffective",
        SetupErrorCode::FirewallProvisionFailed => "firewall_provision_failed",
        SetupErrorCode::FirewallValidationFailed => "firewall_validation_failed",
        SetupErrorCode::AclProvisionFailed => "acl_provision_failed",
        SetupErrorCode::AclValidationFailed => "acl_validation_failed",
        SetupErrorCode::IoFailed => "io_failed",
        SetupErrorCode::Win32Failed => "win32_failed",
    }
}

#[cfg(windows)]
fn redirect_stdout_to_capture_pipe(nonce: &str) -> Result<std::fs::File, ()> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::path::Path;
    use std::ptr::null_mut;

    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{CreateFileW, OPEN_EXISTING};
    use windows_sys::Win32::System::Console::{SetStdHandle, STD_OUTPUT_HANDLE};

    if nonce.len() != 32
        || !nonce
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(());
    }
    let path = format!("{SETUP_OUTPUT_PIPE_PREFIX}{nonce}");
    let mut wide = Path::new(&path)
        .as_os_str()
        .encode_wide()
        .collect::<Vec<_>>();
    wide.push(0);
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            0x4000_0000,
            0,
            null_mut(),
            OPEN_EXISTING,
            setup_output_pipe_client_flags(),
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return Err(());
    }
    if unsafe { SetStdHandle(STD_OUTPUT_HANDLE, handle) } == 0 {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(handle);
        }
        return Err(());
    }
    Ok(unsafe { std::fs::File::from_raw_handle(handle) })
}

#[cfg(windows)]
fn setup_output_pipe_client_flags() -> u32 {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_NORMAL, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
    };

    // This helper runs elevated and the pipe server does not need to act as the
    // helper. Without explicit SQOS, named pipes default to SecurityImpersonation
    // and an unelevated server could impersonate the UAC/OTS administrator.
    FILE_ATTRIBUTE_NORMAL | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION
}

#[cfg(not(windows))]
fn main() {
    eprintln!("windows_sandbox_setup_non_windows_unavailable");
    std::process::exit(78);
}

#[cfg(all(test, windows))]
mod tests {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;

    use super::*;

    #[test]
    fn setup_helper_accepts_only_stdin_or_one_canonical_base64_payload() {
        let stdin = parse_setup_input_mode(&[]).expect("stdin mode");
        assert!(matches!(stdin.input_mode, SetupInputMode::Stdin));
        assert_eq!(stdin.operation, SetupOperation::EnsureReady);
        assert_eq!(stdin.stdout_pipe_nonce, None);

        let json = br#"{"stateRoot":"C:\\HBS\\sandbox","ownerAccount":"MACHINE\\alice","firewall":{"proxyPorts":[],"allowLocalBinding":true},"aclRequirements":[]}"#;
        let encoded = STANDARD.encode(json);
        let arguments = vec![format!("{PAYLOAD_BASE64_PREFIX}{encoded}")];
        let inline = parse_setup_input_mode(&arguments).expect("inline mode");
        let SetupInputMode::Inline(decoded) = inline.input_mode else {
            panic!("expected inline mode");
        };
        assert_eq!(inline.operation, SetupOperation::EnsureReady);
        assert_eq!(inline.stdout_pipe_nonce, None);
        assert_eq!(decoded, json);
        serde_json::from_slice::<hbs_runtime_command_broker::windows_sandbox::setup::SetupRequest>(
            &decoded,
        )
        .expect("strict setup DTO");

        let refresh_arguments = vec![
            REFRESH_CREDENTIALS_ARG.to_string(),
            format!("{PAYLOAD_BASE64_PREFIX}{encoded}"),
        ];
        let refresh = parse_setup_input_mode(&refresh_arguments).expect("credential refresh mode");
        assert_eq!(refresh.operation, SetupOperation::RefreshCredentials);
        let SetupInputMode::Inline(refresh_payload) = refresh.input_mode else {
            panic!("credential refresh must use an inline payload");
        };
        assert_eq!(refresh_payload, json);

        let inspect_arguments = vec![
            INSPECT_ARG.to_string(),
            format!("{PAYLOAD_BASE64_PREFIX}{encoded}"),
        ];
        let inspect = parse_setup_input_mode(&inspect_arguments).expect("inspect mode");
        assert_eq!(inspect.operation, SetupOperation::Inspect);
        assert_eq!(inspect.stdout_pipe_nonce, None);

        let nonce = "0123456789abcdef0123456789abcdef";
        let piped_arguments = vec![
            format!("{STDOUT_PIPE_PREFIX}{nonce}"),
            REFRESH_CREDENTIALS_ARG.to_string(),
            format!("{PAYLOAD_BASE64_PREFIX}{encoded}"),
        ];
        let piped = parse_setup_input_mode(&piped_arguments).expect("piped refresh mode");
        assert_eq!(piped.operation, SetupOperation::RefreshCredentials);
        assert_eq!(piped.stdout_pipe_nonce.as_deref(), Some(nonce));

        assert!(parse_setup_input_mode(&["--payload-base64=e30".to_string()]).is_err());
        assert!(parse_setup_input_mode(&["--payload-base64=".to_string()]).is_err());
        assert!(parse_setup_input_mode(&["--other=value".to_string()]).is_err());
        assert!(parse_setup_input_mode(&[REFRESH_CREDENTIALS_ARG.to_string()]).is_err());
        assert!(parse_setup_input_mode(&[
            format!("{STDOUT_PIPE_PREFIX}ABCDEF0123456789abcdef0123456789"),
            format!("{PAYLOAD_BASE64_PREFIX}{encoded}"),
        ])
        .is_err());
        assert!(parse_setup_input_mode(&[
            format!("{PAYLOAD_BASE64_PREFIX}{encoded}"),
            REFRESH_CREDENTIALS_ARG.to_string(),
        ])
        .is_err());
        assert!(parse_setup_input_mode(&[
            "--payload-base64=e30=".to_string(),
            "extra".to_string(),
        ])
        .is_err());
    }

    #[test]
    fn setup_helper_accepts_payloads_above_the_removed_hbs_semantic_limit() {
        let payload = vec![b'x'; 1024 * 1024 + 1];
        let encoded = STANDARD.encode(&payload);
        let parsed = parse_setup_input_mode(&[format!("{PAYLOAD_BASE64_PREFIX}{encoded}")])
            .expect("the helper must rely on the Windows command-line boundary");
        let SetupInputMode::Inline(decoded) = parsed.input_mode else {
            panic!("expected inline mode");
        };
        assert_eq!(decoded, payload);
    }

    #[test]
    fn stdout_pipe_client_explicitly_limits_server_to_identification() {
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_NORMAL, SECURITY_IDENTIFICATION, SECURITY_IMPERSONATION,
            SECURITY_SQOS_PRESENT,
        };

        let flags = setup_output_pipe_client_flags();
        assert_ne!(flags & FILE_ATTRIBUTE_NORMAL, 0);
        assert_ne!(flags & SECURITY_SQOS_PRESENT, 0);
        assert_ne!(flags & SECURITY_IDENTIFICATION, 0);
        assert_eq!(flags & SECURITY_IMPERSONATION, 0);
    }

    #[test]
    fn stdout_pipe_server_observes_only_an_identification_token() {
        use std::ffi::c_void;
        use std::io::Write;
        use std::mem::size_of;
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::io::{AsRawHandle, FromRawHandle};
        use std::path::Path;
        use std::ptr::null_mut;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        use windows_sys::Win32::Foundation::{
            CloseHandle, GetLastError, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE,
        };
        use windows_sys::Win32::Security::{
            GetTokenInformation, RevertToSelf, SecurityIdentification, TokenImpersonationLevel,
            TOKEN_QUERY,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, ReadFile, FILE_FLAG_FIRST_PIPE_INSTANCE, OPEN_EXISTING,
        };
        use windows_sys::Win32::System::Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, ImpersonateNamedPipeClient, PIPE_READMODE_BYTE,
            PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
        };
        use windows_sys::Win32::System::Threading::{GetCurrentThread, OpenThreadToken};

        static NEXT_PIPE: AtomicU64 = AtomicU64::new(1);
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time after epoch")
            .as_nanos();
        let nonce = format!(
            "{:032x}",
            time ^ u128::from(NEXT_PIPE.fetch_add(1, Ordering::Relaxed))
        );
        let path = format!("{SETUP_OUTPUT_PIPE_PREFIX}{nonce}");
        let mut wide = Path::new(&path)
            .as_os_str()
            .encode_wide()
            .collect::<Vec<_>>();
        wide.push(0);

        let server_raw = unsafe {
            CreateNamedPipeW(
                wide.as_ptr(),
                0x0000_0001 | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                512,
                512,
                0,
                null_mut(),
            )
        };
        assert_ne!(server_raw, INVALID_HANDLE_VALUE, "create test pipe server");
        assert!(!server_raw.is_null(), "create test pipe server");
        let server = unsafe { std::fs::File::from_raw_handle(server_raw) };

        let client_raw = unsafe {
            CreateFileW(
                wide.as_ptr(),
                0x4000_0000,
                0,
                null_mut(),
                OPEN_EXISTING,
                setup_output_pipe_client_flags(),
                null_mut(),
            )
        };
        assert_ne!(client_raw, INVALID_HANDLE_VALUE, "open test pipe client");
        assert!(!client_raw.is_null(), "open test pipe client");
        let mut client = unsafe { std::fs::File::from_raw_handle(client_raw) };

        if unsafe { ConnectNamedPipe(server.as_raw_handle(), null_mut()) } == 0 {
            assert_eq!(unsafe { GetLastError() }, ERROR_PIPE_CONNECTED);
        }
        client.write_all(b"x").expect("write identity probe");
        client.flush().expect("flush identity probe");
        let mut byte = 0_u8;
        let mut read = 0_u32;
        assert_ne!(
            unsafe { ReadFile(server.as_raw_handle(), &mut byte, 1, &mut read, null_mut(),) },
            0,
            "read identity probe"
        );
        assert_eq!((byte, read), (b'x', 1));
        assert_ne!(
            unsafe { ImpersonateNamedPipeClient(server.as_raw_handle()) },
            0,
            "impersonate client at its requested SQOS level"
        );

        struct RevertGuard;
        impl Drop for RevertGuard {
            fn drop(&mut self) {
                unsafe {
                    RevertToSelf();
                }
            }
        }
        let _revert = RevertGuard;
        let mut token = null_mut();
        assert_ne!(
            unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut token) },
            0,
            "open impersonation token"
        );
        let mut level = 0_i32;
        let mut returned = 0_u32;
        let queried = unsafe {
            GetTokenInformation(
                token,
                TokenImpersonationLevel,
                (&mut level as *mut i32).cast::<c_void>(),
                size_of::<i32>() as u32,
                &mut returned,
            )
        };
        unsafe {
            CloseHandle(token);
        }
        assert_ne!(queried, 0, "query impersonation level");
        assert_eq!(returned, size_of::<i32>() as u32);
        assert_eq!(level, SecurityIdentification);
    }
}
