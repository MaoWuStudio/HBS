// SPDX-License-Identifier: MPL-2.0

use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::mem::size_of;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::mpsc as tokio_mpsc;
use tokio_util::sync::CancellationToken;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, ERROR_CANCELLED, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED,
    ERROR_SUCCESS, GetLastError, HANDLE, HLOCAL, LocalFree, WAIT_OBJECT_0,
};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows::Win32::Security::Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom};
use windows::Win32::Security::{
    ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, GetTokenInformation,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
    TOKEN_ELEVATION, TOKEN_QUERY, TOKEN_USER, TokenElevation, TokenUser,
};
use windows::Win32::Storage::FileSystem::{
    CreateDirectoryW, CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_FIRST_PIPE_INSTANCE,
    FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_NONE, FlushFileBuffers,
    MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW, OPEN_EXISTING,
    PIPE_ACCESS_DUPLEX, PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND, ReadFile, WriteFile,
};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
    GetNamedPipeServerProcessId, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
    PIPE_WAIT, WaitNamedPipeW,
};
use windows::Win32::System::Threading::{
    CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CreateMutexW, CreateProcessW, GetCurrentProcess,
    GetExitCodeProcess, GetProcessId, INFINITE, OpenProcess, OpenProcessToken, PROCESS_INFORMATION,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    QueryFullProcessImageNameW, STARTUPINFOW, TerminateProcess, WaitForSingleObject,
};
use windows::Win32::UI::Shell::{
    FOLDERID_ProgramData, FOLDERID_System, KF_FLAG_DEFAULT, SEE_MASK_NOCLOSEPROCESS,
    SHELLEXECUTEINFOW, SHGetKnownFolderPath, ShellExecuteExW,
};
use windows::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};
use windows::core::{BOOL, GUID, PCWSTR, PWSTR};

pub const UAC_CANCELLED_EXIT_CODE: i32 = 75;
pub const UAC_LAUNCH_FAILED_EXIT_CODE: i32 = 76;
pub const UAC_AUTH_FAILED_EXIT_CODE: i32 = 77;

const PIPE_IN_PREFIX: &str = r"\\.\pipe\hbs-cu-in-";
const PIPE_OUT_PREFIX: &str = r"\\.\pipe\hbs-cu-out-";
const DAEMON_PIPE_PREFIX: &str = r"\\.\pipe\hbs-cu-daemon-";
const DAEMON_MUTEX_PREFIX: &str = r"Local\hbs-cu-daemon-lock-";
const SIDECAR_FILE_NAME: &str = "hbs-cu-sidecar.exe";
const POLICY_FILE_NAME: &str = "daemon-policy.json";
const PIPE_BUFFER_BYTES: u32 = 65_536;
const MAX_DAEMON_LINE_BYTES: usize = 1024;

struct OwnedSecurityDescriptor(PSECURITY_DESCRIPTOR);

impl Drop for OwnedSecurityDescriptor {
    fn drop(&mut self) {
        if !self.0.0.is_null() {
            unsafe {
                let _ = LocalFree(Some(HLOCAL(self.0.0)));
            }
        }
    }
}

struct SendHandle(HANDLE);

// SAFETY: Windows kernel HANDLE values are process-global and valid across threads.
unsafe impl Send for SendHandle {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ElevatedPipeArgs {
    pub nonce: String,
    pub bridge_pid: u32,
    pub protected_host_pid: Option<u32>,
    pub border_enabled: bool,
    pub log_level: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatusPayload {
    pub installed: bool,
    pub running: bool,
    pub elevated: bool,
    pub hash_matches: bool,
}

#[derive(Debug, Clone, Serialize)]
struct DaemonPolicyRecord {
    schema_version: u32,
    user_sid: String,
    sidecar_sha256: String,
    task_name: String,
}

// Pure-Rust FIPS 180-4 SHA-256 to verify sidecar binary integrity with zero external crate changes.
struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buffer_len: usize,
    total_bits: u64,
}

impl Sha256 {
    const K: [u32; 64] = [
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

    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buffer: [0u8; 64],
            buffer_len: 0,
            total_bits: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (i, chunk) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_bits = self.total_bits.wrapping_add((data.len() as u64) * 8);
        if self.buffer_len > 0 {
            let needed = 64 - self.buffer_len;
            let take = needed.min(data.len());
            self.buffer[self.buffer_len..self.buffer_len + take].copy_from_slice(&data[..take]);
            self.buffer_len += take;
            data = &data[take..];
            if self.buffer_len == 64 {
                let block = self.buffer;
                Self::compress(&mut self.state, &block);
                self.buffer_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            Self::compress(&mut self.state, &block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buffer[..data.len()].copy_from_slice(data);
            self.buffer_len = data.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        self.buffer[self.buffer_len] = 0x80;
        self.buffer_len += 1;
        if self.buffer_len > 56 {
            for b in &mut self.buffer[self.buffer_len..] {
                *b = 0;
            }
            let block = self.buffer;
            Self::compress(&mut self.state, &block);
            self.buffer_len = 0;
        }
        for b in &mut self.buffer[self.buffer_len..56] {
            *b = 0;
        }
        self.buffer[56..64].copy_from_slice(&self.total_bits.to_be_bytes());
        let block = self.buffer;
        Self::compress(&mut self.state, &block);
        let mut out = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }
}

pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize()
}

pub fn sha256_hex(data: &[u8]) -> String {
    let digest = sha256_bytes(data);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

pub fn sha256_file_hex(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn to_wide_null(value: &str) -> Vec<u16> {
    OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn path_to_wide_null(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn is_valid_nonce(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_sid_string(sid: &str) -> bool {
    let bytes = sid.as_bytes();
    if bytes.len() < 6 || bytes.len() > 128 || !sid.starts_with("S-1-") || sid.ends_with('-') {
        return false;
    }
    if sid.contains("--") {
        return false;
    }
    sid[4..].bytes().all(|b| b.is_ascii_digit() || b == b'-')
}

fn is_valid_log_filter(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '=' || c == ',' || c == '-')
}

pub fn sid_tag(user_sid: &str) -> String {
    sha256_hex(user_sid.as_bytes())[..24].to_string()
}

pub fn scheduled_task_name(user_sid: &str) -> String {
    format!(r"\HongBaoShu\ComputerUseElevated_{}", sid_tag(user_sid))
}

pub fn daemon_pipe_name(user_sid: &str) -> String {
    format!("{DAEMON_PIPE_PREFIX}{}", sid_tag(user_sid))
}

pub fn daemon_mutex_name(user_sid: &str) -> String {
    format!("{DAEMON_MUTEX_PREFIX}{}", sid_tag(user_sid))
}

fn generate_nonce_hex_128() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    let status = unsafe { BCryptGenRandom(None, &mut bytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
    status
        .ok()
        .map_err(|e| io::Error::other(format!("BCryptGenRandom failed: {e}")))?;
    let mut hex = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn query_process_user_sid_string(proc_handle: HANDLE) -> io::Result<String> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(proc_handle, TOKEN_QUERY, &mut token)
            .map_err(|e| io::Error::other(format!("OpenProcessToken failed: {e}")))?;
        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
        if needed == 0 {
            let _ = CloseHandle(token);
            return Err(io::Error::other(
                "GetTokenInformation(TokenUser) returned 0",
            ));
        }
        let mut buf = vec![0u8; needed as usize];
        let info_res = GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            needed,
            &mut needed,
        );
        let _ = CloseHandle(token);
        info_res.map_err(|e| io::Error::other(format!("GetTokenInformation failed: {e}")))?;
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut sid_pwstr = PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut sid_pwstr)
            .map_err(|e| io::Error::other(format!("ConvertSidToStringSidW failed: {e}")))?;
        let sid = sid_pwstr
            .to_string()
            .map_err(|e| io::Error::other(format!("Invalid SID string: {e}")))?;
        let _ = LocalFree(Some(HLOCAL(sid_pwstr.0 as *mut core::ffi::c_void)));
        Ok(sid)
    }
}

fn current_user_sid_string() -> io::Result<String> {
    query_process_user_sid_string(unsafe { GetCurrentProcess() })
}

pub fn is_current_process_elevated() -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut returned = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut TOKEN_ELEVATION as *mut core::ffi::c_void),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        );
        let _ = CloseHandle(token);
        ok.is_ok() && elevation.TokenIsElevated != 0
    }
}

fn query_process_image_path(proc_handle: HANDLE) -> io::Result<PathBuf> {
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            proc_handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .map_err(|e| io::Error::other(format!("QueryFullProcessImageNameW failed: {e}")))?;
    }
    Ok(PathBuf::from(OsString::from_wide(&buf[..len as usize])))
}

fn known_folder_path(folder_id: &GUID) -> io::Result<PathBuf> {
    unsafe {
        let raw = SHGetKnownFolderPath(folder_id, KF_FLAG_DEFAULT, None)
            .map_err(|e| io::Error::other(format!("SHGetKnownFolderPath failed: {e}")))?;
        let text = raw
            .to_string()
            .map_err(|e| io::Error::other(format!("Invalid known folder UTF-16: {e}")));
        CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
        Ok(PathBuf::from(text?))
    }
}

fn program_data_cu_root() -> io::Result<PathBuf> {
    Ok(known_folder_path(&FOLDERID_ProgramData)?
        .join("HongBaoShu")
        .join("computer-use"))
}

fn user_daemon_dir(cu_root: &Path, user_sid: &str) -> PathBuf {
    cu_root.join(sid_tag(user_sid))
}

fn system32_exe(file_name: &str) -> io::Result<PathBuf> {
    Ok(known_folder_path(&FOLDERID_System)?.join(file_name))
}

fn parse_sddl(sddl: &str) -> io::Result<OwnedSecurityDescriptor> {
    let wide = to_wide_null(sddl);
    let mut raw_sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(wide.as_ptr()),
            SDDL_REVISION_1,
            &mut raw_sd,
            None,
        )
    }
    .map_err(|e| io::Error::other(format!("SDDL parse failed: {e}")))?;
    Ok(OwnedSecurityDescriptor(raw_sd))
}

pub fn apply_protected_dacl(path: &Path, sddl: &str) -> io::Result<()> {
    let sd = parse_sddl(sddl)?;
    let mut present = BOOL::default();
    let mut defaulted = BOOL::default();
    let mut dacl: *mut ACL = std::ptr::null_mut();
    unsafe {
        GetSecurityDescriptorDacl(sd.0, &mut present, &mut dacl, &mut defaulted)
            .map_err(|e| io::Error::other(format!("GetSecurityDescriptorDacl failed: {e}")))?;
    }
    if !present.as_bool() || dacl.is_null() {
        return Err(io::Error::other(
            "Security descriptor missing DACL after SDDL conversion",
        ));
    }
    let wide_path = path_to_wide_null(path);
    let status = unsafe {
        SetNamedSecurityInfoW(
            PCWSTR(wide_path.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(dacl),
            None,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::other(format!(
            "SetNamedSecurityInfoW({}) failed: {:?}",
            path.display(),
            status
        )));
    }
    Ok(())
}

fn create_dir_with_protected_dacl(path: &Path, sddl: &str) -> io::Result<()> {
    if !path.exists() {
        let sd = parse_sddl(sddl)?;
        let sa = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0.0,
            bInheritHandle: false.into(),
        };
        let wide = path_to_wide_null(path);
        unsafe {
            if let Err(err) = CreateDirectoryW(PCWSTR(wide.as_ptr()), Some(&sa)) {
                if !path.is_dir() {
                    return Err(io::Error::other(format!(
                        "CreateDirectoryW({}) failed: {err}",
                        path.display()
                    )));
                }
            }
        }
    }
    apply_protected_dacl(path, sddl)
}

fn xml_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn build_scheduled_task_xml(user_sid: &str, protected_exe: &Path) -> String {
    let escaped_sid = xml_escape(user_sid);
    let escaped_exe = xml_escape(&protected_exe.to_string_lossy());
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>HongBaoShu Desktop Control Elevated Helper</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{escaped_sid}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{escaped_sid}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>&quot;{escaped_exe}&quot;</Command>
      <Arguments>--elevated-daemon --user-sid={escaped_sid}</Arguments>
    </Exec>
  </Actions>
</Task>
"#
    )
}

pub fn encode_utf16le_with_bom(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(2 + text.len() * 2);
    bytes.push(0xFF);
    bytes.push(0xFE);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

fn build_pipe_sddl(user_sid: &str) -> String {
    format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{user_sid})")
}

fn build_daemon_pipe_sddl(user_sid: &str) -> String {
    format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;{user_sid})")
}

fn build_cu_root_dacl_sddl() -> &'static str {
    "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GRGX;;;AU)"
}

fn build_user_dir_dacl_sddl(user_sid: &str) -> String {
    format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GRGX;;;{user_sid})")
}

/// Reads a single newline-delimited UTF-8 line from a one-request-per-connection byte pipe.
/// Reads in 256-byte chunks instead of 1-byte `ReadFile` syscalls; any bytes after `\n` in the
/// same chunk are discarded because every caller immediately closes or disconnects the pipe.
fn read_pipe_line(pipe: HANDLE, max_bytes: usize) -> io::Result<String> {
    let mut buf = Vec::with_capacity(128);
    let mut chunk = [0u8; 256];
    let mut total_read = 0usize;
    let max_raw = max_bytes.saturating_add(16);
    while buf.len() < max_bytes && total_read < max_raw {
        let to_read = chunk.len().min(max_raw - total_read);
        let mut read = 0u32;
        let res = unsafe { ReadFile(pipe, Some(&mut chunk[..to_read]), Some(&mut read), None) };
        if let Err(err) = res {
            if !buf.is_empty() {
                break;
            }
            return Err(io::Error::other(format!("ReadFile failed: {err}")));
        }
        if read == 0 {
            break;
        }
        total_read += read as usize;
        let mut done = false;
        for &b in &chunk[..read as usize] {
            if b == b'\n' {
                done = true;
                break;
            }
            if b != b'\r' {
                buf.push(b);
                if buf.len() >= max_bytes {
                    done = true;
                    break;
                }
            }
        }
        if done {
            break;
        }
    }
    String::from_utf8(buf).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "non-UTF8 pipe"))
}

fn write_pipe_all(pipe: HANDLE, data: &[u8]) -> io::Result<()> {
    let mut offset = 0usize;
    while offset < data.len() {
        let mut written = 0u32;
        unsafe {
            WriteFile(pipe, Some(&data[offset..]), Some(&mut written), None)
                .map_err(|e| io::Error::other(format!("WriteFile failed: {e}")))?;
        }
        if written == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "WriteFile wrote 0 bytes",
            ));
        }
        offset += written as usize;
    }
    unsafe {
        let _ = FlushFileBuffers(pipe);
    }
    Ok(())
}

fn connect_daemon_pipe_and_exchange(pipe_name: &str, command_line: &str) -> io::Result<String> {
    let wide_name = to_wide_null(pipe_name);
    let handle = loop {
        let opened = unsafe {
            CreateFileW(
                PCWSTR(wide_name.as_ptr()),
                (FILE_GENERIC_READ | FILE_GENERIC_WRITE).0,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        };
        match opened {
            Ok(h) => break h,
            Err(err) => {
                let last_err = unsafe { GetLastError() };
                if last_err == ERROR_PIPE_BUSY {
                    let waited = unsafe { WaitNamedPipeW(PCWSTR(wide_name.as_ptr()), 500) };
                    if waited.as_bool() {
                        continue;
                    }
                }
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("CreateFileW({pipe_name}) failed: {err}"),
                ));
            }
        }
    };

    let exchange_res = (|| {
        write_pipe_all(handle, command_line.as_bytes())?;
        read_pipe_line(handle, MAX_DAEMON_LINE_BYTES)
    })();
    unsafe {
        let _ = CloseHandle(handle);
    }
    exchange_res
}

fn spawn_hidden_process(command_line: &str, detached: bool) -> io::Result<u32> {
    let mut wide_cmd = to_wide_null(command_line);
    let si = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut pi = PROCESS_INFORMATION::default();
    let flags = if detached {
        CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    } else {
        CREATE_NO_WINDOW
    };
    unsafe {
        CreateProcessW(
            PCWSTR::null(),
            Some(PWSTR(wide_cmd.as_mut_ptr())),
            None,
            None,
            false,
            flags,
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        )
        .map_err(|e| io::Error::other(format!("CreateProcessW failed: {e}")))?;
        let pid = pi.dwProcessId;
        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);
        Ok(pid)
    }
}

fn run_hidden_process_and_wait(command_line: &str, timeout_ms: u32) -> io::Result<u32> {
    let mut wide_cmd = to_wide_null(command_line);
    let si = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut pi = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessW(
            PCWSTR::null(),
            Some(PWSTR(wide_cmd.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_NO_WINDOW,
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        )
        .map_err(|e| io::Error::other(format!("CreateProcessW failed: {e}")))?;
        let _ = CloseHandle(pi.hThread);
        let wait_res = WaitForSingleObject(pi.hProcess, timeout_ms);
        if wait_res != WAIT_OBJECT_0 {
            let _ = TerminateProcess(pi.hProcess, 1);
            let _ = CloseHandle(pi.hProcess);
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Process timed out while waiting for completion",
            ));
        }
        let mut exit_code = 1u32;
        let _ = GetExitCodeProcess(pi.hProcess, &mut exit_code);
        let _ = CloseHandle(pi.hProcess);
        Ok(exit_code)
    }
}

fn run_uac_elevated_self_and_wait(params_str: &str) -> Result<u32, i32> {
    let exe_path = match std::env::current_exe() {
        Ok(path) => path,
        Err(err) => {
            eprintln!("[hbs-cu-elevate] current_exe_failed: {err}");
            return Err(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    };
    let verb_w = to_wide_null("runas");
    let file_w = path_to_wide_null(&exe_path);
    let params_w = to_wide_null(params_str);
    let mut sei = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: PCWSTR(verb_w.as_ptr()),
        lpFile: PCWSTR(file_w.as_ptr()),
        lpParameters: PCWSTR(params_w.as_ptr()),
        nShow: 0,
        ..Default::default()
    };
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        if ShellExecuteExW(&mut sei).is_err() || sei.hProcess.is_invalid() {
            let last_err = GetLastError();
            if last_err == ERROR_CANCELLED {
                eprintln!("[hbs-cu-elevate] uac_cancelled");
                return Err(UAC_CANCELLED_EXIT_CODE);
            }
            eprintln!("[hbs-cu-elevate] uac_launch_failed: {:?}", last_err);
            return Err(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
        let _ = WaitForSingleObject(sei.hProcess, INFINITE);
        let mut exit_code = 1u32;
        let _ = GetExitCodeProcess(sei.hProcess, &mut exit_code);
        let _ = CloseHandle(sei.hProcess);
        Ok(exit_code)
    }
}

fn verify_daemon_client(pipe: HANDLE, expected_user_sid: &str) -> io::Result<(u32, PathBuf)> {
    let mut client_pid = 0u32;
    unsafe {
        GetNamedPipeClientProcessId(pipe, &mut client_pid)
            .map_err(|e| io::Error::other(format!("GetNamedPipeClientProcessId failed: {e}")))?;
        let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, client_pid)
            .map_err(|e| io::Error::other(format!("OpenProcess({client_pid}) failed: {e}")))?;
        let sid_res = query_process_user_sid_string(proc_handle);
        let path_res = query_process_image_path(proc_handle);
        let _ = CloseHandle(proc_handle);

        let client_sid = sid_res?;
        if !client_sid.eq_ignore_ascii_case(expected_user_sid) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("Client SID mismatch: expected {expected_user_sid}, got {client_sid}"),
            ));
        }
        let client_path = path_res?;
        Ok((client_pid, client_path))
    }
}

fn run_elevated_daemon_on_pipe(
    pipe_name: &str,
    user_sid: &str,
    mutex_name: Option<&str>,
    allow_uninstall_side_effects: bool,
) -> io::Result<()> {
    if !is_valid_sid_string(user_sid) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid --user-sid value",
        ));
    }

    let _mutex_handle = if let Some(name) = mutex_name {
        let wide_mutex = to_wide_null(name);
        let h = unsafe { CreateMutexW(None, false, PCWSTR(wide_mutex.as_ptr())) }
            .map_err(|e| io::Error::other(format!("CreateMutexW failed: {e}")))?;
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            unsafe {
                let _ = CloseHandle(h);
            }
            return Ok(());
        }
        Some(h)
    } else {
        None
    };

    let self_exe = std::env::current_exe()?;
    let self_sha256 = sha256_file_hex(&self_exe)?;
    let daemon_elevated = is_current_process_elevated();
    let daemon_pid = std::process::id();

    let sddl = build_daemon_pipe_sddl(user_sid);
    let sd = parse_sddl(&sddl)?;
    let security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0.0,
        bInheritHandle: false.into(),
    };
    let wide_pipe = to_wide_null(pipe_name);
    let pipe = unsafe {
        CreateNamedPipeW(
            PCWSTR(wide_pipe.as_ptr()),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            PIPE_BUFFER_BYTES,
            PIPE_BUFFER_BYTES,
            0,
            Some(&security),
        )
    };
    if pipe.is_invalid() {
        let err = io::Error::last_os_error();
        if let Some(m) = _mutex_handle {
            unsafe {
                let _ = CloseHandle(m);
            }
        }
        return Err(err);
    }

    loop {
        let connect_res = unsafe { ConnectNamedPipe(pipe, None) };
        if let Err(err) = connect_res
            && err.code() != ERROR_PIPE_CONNECTED.to_hresult()
        {
            let _ = unsafe { DisconnectNamedPipe(pipe) };
            continue;
        }

        let mut should_exit = false;
        let reply = match verify_daemon_client(pipe, user_sid) {
            Err(err) => format!("err unauthorized {err}\n"),
            Ok((client_pid, client_exe_path)) => {
                match read_pipe_line(pipe, MAX_DAEMON_LINE_BYTES) {
                    Err(_) => "err invalid_request\n".to_string(),
                    Ok(line) => {
                        let parts: Vec<&str> = line.split_whitespace().collect();
                        match parts.as_slice() {
                            ["status"] => {
                                let elev_flag = if daemon_elevated { 1 } else { 0 };
                                format!("ok {daemon_pid} {elev_flag} {self_sha256}\n")
                            }
                            ["shutdown"] => {
                                should_exit = true;
                                "ok shutting_down\n".to_string()
                            }
                            ["uninstall"] => {
                                should_exit = true;
                                if allow_uninstall_side_effects {
                                    let _ = perform_daemon_self_uninstall(user_sid, &self_exe);
                                }
                                "ok uninstalled\n".to_string()
                            }
                            [
                                "spawn",
                                nonce,
                                bridge_pid_s,
                                host_pid_s,
                                border_s,
                                log_level,
                            ] => {
                                if !daemon_elevated {
                                    "err daemon_not_elevated\n".to_string()
                                } else if !is_valid_nonce(nonce) {
                                    "err invalid_nonce\n".to_string()
                                } else if !is_valid_log_filter(log_level) {
                                    "err invalid_log\n".to_string()
                                } else {
                                    let bridge_pid = bridge_pid_s.parse::<u32>().ok();
                                    let host_pid = host_pid_s.parse::<u32>().ok();
                                    let border = if *border_s == "0" { "0" } else { "1" };
                                    if bridge_pid != Some(client_pid) || host_pid.is_none() {
                                        "err pid_mismatch\n".to_string()
                                    } else {
                                        match sha256_file_hex(&client_exe_path) {
                                            Ok(client_hash) if client_hash == self_sha256 => {
                                                let cmd = format!(
                                                    "\"{}\" --elevated-pipe={} --bridge-pid={} --protected-host-pid={} --border={} --log={}",
                                                    self_exe.to_string_lossy(),
                                                    nonce,
                                                    client_pid,
                                                    host_pid.unwrap_or(0),
                                                    border,
                                                    log_level
                                                );
                                                match spawn_hidden_process(&cmd, false) {
                                                    Ok(child_pid) => format!("ok {child_pid}\n"),
                                                    Err(err) => format!("err spawn_failed {err}\n"),
                                                }
                                            }
                                            Ok(_) => "err hash_mismatch\n".to_string(),
                                            Err(_) => "err client_hash_unreadable\n".to_string(),
                                        }
                                    }
                                }
                            }
                            _ => "err unknown_command\n".to_string(),
                        }
                    }
                }
            }
        };

        let _ = write_pipe_all(pipe, reply.as_bytes());
        unsafe {
            let _ = DisconnectNamedPipe(pipe);
        }
        if should_exit {
            break;
        }
    }

    unsafe {
        let _ = CloseHandle(pipe);
        if let Some(m) = _mutex_handle {
            let _ = CloseHandle(m);
        }
    }
    Ok(())
}

fn perform_daemon_self_uninstall(user_sid: &str, self_exe: &Path) -> io::Result<()> {
    let schtasks = system32_exe("schtasks.exe")?;
    let task_name = scheduled_task_name(user_sid);
    let delete_cmd = format!(
        "\"{}\" /Delete /TN \"{}\" /F",
        schtasks.to_string_lossy(),
        task_name
    );
    let _ = run_hidden_process_and_wait(&delete_cmd, 5_000);

    if let Some(dir) = self_exe.parent() {
        let _ = fs::remove_file(dir.join(POLICY_FILE_NAME));
        let _ = fs::remove_file(dir.join("hbs-cu-sidecar.old.exe"));
        let _ = fs::remove_file(dir.join("hbs-cu-sidecar.exe.tmp"));
        if let Ok(cmd_exe) = system32_exe("cmd.exe") {
            let cleanup_cmd = format!(
                "\"{}\" /d /c ping -n 2 127.0.0.1 >nul 2>&1 & del /f /q \"{}\" >nul 2>&1 & rmdir \"{}\" >nul 2>&1",
                cmd_exe.to_string_lossy(),
                self_exe.to_string_lossy(),
                dir.to_string_lossy()
            );
            let _ = spawn_hidden_process(&cleanup_cmd, true);
        }
    }
    Ok(())
}

fn parse_single_flag(args: &[String], prefix: &str) -> Option<String> {
    args.iter()
        .find_map(|arg| arg.strip_prefix(prefix).map(|v| v.to_string()))
}

pub fn run_elevated_daemon(args: &[String]) -> ! {
    let user_sid = match parse_single_flag(args, "--user-sid=") {
        Some(sid) if is_valid_sid_string(&sid) => sid,
        _ => {
            eprintln!("[hbs-cu-elevate] invalid_or_missing_user_sid");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    };
    let pipe_name = daemon_pipe_name(&user_sid);
    let mutex_name = daemon_mutex_name(&user_sid);
    if let Err(err) = run_elevated_daemon_on_pipe(&pipe_name, &user_sid, Some(&mutex_name), true) {
        eprintln!("[hbs-cu-elevate] daemon_failed: {err}");
        std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
    }
    std::process::exit(0);
}

pub fn provision_persistent_daemon_as_admin(target_user_sid: &str) -> io::Result<()> {
    if !is_valid_sid_string(target_user_sid) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid target user SID",
        ));
    }
    if !is_current_process_elevated() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Provisioning persistent daemon requires Administrator elevation",
        ));
    }

    let source_exe = std::env::current_exe()?;
    let source_sha256 = sha256_file_hex(&source_exe)?;

    let pipe_name = daemon_pipe_name(target_user_sid);
    if connect_daemon_pipe_and_exchange(&pipe_name, "shutdown\n").is_ok() {
        let deadline = Instant::now() + Duration::from_millis(1_500);
        while Instant::now() < deadline {
            if connect_daemon_pipe_and_exchange(&pipe_name, "status\n").is_err() {
                break;
            }
            thread::sleep(Duration::from_millis(60));
        }
    }

    let program_data_hbs = known_folder_path(&FOLDERID_ProgramData)?.join("HongBaoShu");
    if !program_data_hbs.exists() {
        fs::create_dir_all(&program_data_hbs)?;
    }

    let cu_root = program_data_cu_root()?;
    create_dir_with_protected_dacl(&cu_root, build_cu_root_dacl_sddl())?;

    let user_dir = user_daemon_dir(&cu_root, target_user_sid);
    let user_dacl = build_user_dir_dacl_sddl(target_user_sid);
    create_dir_with_protected_dacl(&user_dir, &user_dacl)?;

    let target_exe = user_dir.join(SIDECAR_FILE_NAME);
    let tmp_exe = user_dir.join("hbs-cu-sidecar.exe.tmp");
    let old_exe = user_dir.join("hbs-cu-sidecar.old.exe");
    let _ = fs::remove_file(&old_exe);

    {
        let mut src = File::open(&source_exe)?;
        let mut dst = File::create(&tmp_exe)?;
        io::copy(&mut src, &mut dst)?;
        dst.sync_all()?;
    }
    apply_protected_dacl(&tmp_exe, &user_dacl)?;

    let replace_res = unsafe {
        MoveFileExW(
            PCWSTR(path_to_wide_null(&tmp_exe).as_ptr()),
            PCWSTR(path_to_wide_null(&target_exe).as_ptr()),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if replace_res.is_err() {
        if target_exe.exists() {
            let _ = unsafe {
                MoveFileExW(
                    PCWSTR(path_to_wide_null(&target_exe).as_ptr()),
                    PCWSTR(path_to_wide_null(&old_exe).as_ptr()),
                    MOVEFILE_REPLACE_EXISTING,
                )
            };
        }
        unsafe {
            MoveFileExW(
                PCWSTR(path_to_wide_null(&tmp_exe).as_ptr()),
                PCWSTR(path_to_wide_null(&target_exe).as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
            .map_err(|e| io::Error::other(format!("MoveFileExW target sidecar failed: {e}")))?;
        }
    }
    apply_protected_dacl(&target_exe, &user_dacl)?;
    let _ = fs::remove_file(&old_exe);

    let task_name = scheduled_task_name(target_user_sid);
    let policy_path = user_dir.join(POLICY_FILE_NAME);
    let policy = DaemonPolicyRecord {
        schema_version: 1,
        user_sid: target_user_sid.to_string(),
        sidecar_sha256: source_sha256,
        task_name: task_name.clone(),
    };
    let policy_json = serde_json::to_string_pretty(&policy)
        .map_err(|e| io::Error::other(format!("Policy JSON serialize failed: {e}")))?;
    fs::write(&policy_path, policy_json)?;
    apply_protected_dacl(&policy_path, &user_dacl)?;

    let task_xml_path = user_dir.join("task.xml");
    let xml_content = build_scheduled_task_xml(target_user_sid, &target_exe);
    fs::write(&task_xml_path, encode_utf16le_with_bom(&xml_content))?;
    apply_protected_dacl(&task_xml_path, &user_dacl)?;

    let schtasks = system32_exe("schtasks.exe")?;
    let create_cmd = format!(
        "\"{}\" /Create /TN \"{}\" /XML \"{}\" /F",
        schtasks.to_string_lossy(),
        task_name,
        task_xml_path.to_string_lossy()
    );
    let create_res = run_hidden_process_and_wait(&create_cmd, 10_000);
    let _ = fs::remove_file(&task_xml_path);
    let create_code = create_res?;
    if create_code != 0 {
        return Err(io::Error::other(format!(
            "schtasks /Create failed with exit code {create_code}"
        )));
    }

    let run_cmd = format!(
        "\"{}\" /Run /TN \"{}\"",
        schtasks.to_string_lossy(),
        task_name
    );
    let _ = run_hidden_process_and_wait(&run_cmd, 5_000);

    let mut ready = false;
    let first_deadline = Instant::now() + Duration::from_millis(1_500);
    while Instant::now() < first_deadline {
        if let Ok(resp) = connect_daemon_pipe_and_exchange(&pipe_name, "status\n")
            && resp.starts_with("ok ")
        {
            ready = true;
            break;
        }
        thread::sleep(Duration::from_millis(60));
    }

    if !ready {
        let direct_cmd = format!(
            "\"{}\" --elevated-daemon --user-sid={}",
            target_exe.to_string_lossy(),
            target_user_sid
        );
        let _ = spawn_hidden_process(&direct_cmd, true)?;
        let fallback_deadline = Instant::now() + Duration::from_millis(2_000);
        while Instant::now() < fallback_deadline {
            if let Ok(resp) = connect_daemon_pipe_and_exchange(&pipe_name, "status\n")
                && resp.starts_with("ok ")
            {
                ready = true;
                break;
            }
            thread::sleep(Duration::from_millis(60));
        }
    }

    if !ready {
        return Err(io::Error::other(
            "Elevated daemon did not respond on control pipe after provisioning",
        ));
    }

    Ok(())
}

pub fn uninstall_persistent_daemon_as_admin(target_user_sid: &str) -> io::Result<()> {
    if !is_valid_sid_string(target_user_sid) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid target user SID",
        ));
    }
    if !is_current_process_elevated() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Uninstalling persistent daemon requires Administrator elevation",
        ));
    }

    let pipe_name = daemon_pipe_name(target_user_sid);
    if connect_daemon_pipe_and_exchange(&pipe_name, "shutdown\n").is_ok() {
        let deadline = Instant::now() + Duration::from_millis(1_000);
        while Instant::now() < deadline {
            if connect_daemon_pipe_and_exchange(&pipe_name, "status\n").is_err() {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    let schtasks = system32_exe("schtasks.exe")?;
    let task_name = scheduled_task_name(target_user_sid);
    let delete_cmd = format!(
        "\"{}\" /Delete /TN \"{}\" /F",
        schtasks.to_string_lossy(),
        task_name
    );
    let _ = run_hidden_process_and_wait(&delete_cmd, 5_000);

    if let Ok(cu_root) = program_data_cu_root() {
        let user_dir = user_daemon_dir(&cu_root, target_user_sid);
        let _ = fs::remove_file(user_dir.join(POLICY_FILE_NAME));
        let _ = fs::remove_file(user_dir.join("hbs-cu-sidecar.old.exe"));
        let _ = fs::remove_file(user_dir.join("hbs-cu-sidecar.exe.tmp"));
        let _ = fs::remove_file(user_dir.join("task.xml"));
        let _ = fs::remove_file(user_dir.join(SIDECAR_FILE_NAME));
        let _ = fs::remove_dir(&user_dir);
    }

    Ok(())
}

pub fn run_elevated_provision_only(args: &[String]) -> ! {
    let target_sid = match parse_single_flag(args, "--target-user-sid=") {
        Some(sid) if is_valid_sid_string(&sid) => sid,
        _ => {
            eprintln!("[hbs-cu-elevate] invalid_target_user_sid");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    };
    if let Err(err) = provision_persistent_daemon_as_admin(&target_sid) {
        eprintln!("[hbs-cu-elevate] provision_failed: {err}");
        std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
    }
    std::process::exit(0);
}

pub fn run_elevated_uninstall_only(args: &[String]) -> ! {
    let target_sid = match parse_single_flag(args, "--target-user-sid=") {
        Some(sid) if is_valid_sid_string(&sid) => sid,
        _ => {
            eprintln!("[hbs-cu-elevate] invalid_target_user_sid");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    };
    if let Err(err) = uninstall_persistent_daemon_as_admin(&target_sid) {
        eprintln!("[hbs-cu-elevate] uninstall_failed: {err}");
        std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
    }
    std::process::exit(0);
}

pub fn provision_persistent_daemon_from_worker(args: &[String]) -> io::Result<()> {
    let target_sid = parse_single_flag(args, "--target-user-sid=")
        .filter(|sid| is_valid_sid_string(sid))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Missing or invalid --target-user-sid for --elevated-provision-and-connect",
            )
        })?;
    if !is_current_process_elevated() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Worker is not elevated for persistent daemon provisioning",
        ));
    }
    if let Err(err) = provision_persistent_daemon_as_admin(&target_sid) {
        eprintln!("[hbs-cu-elevate] provision_during_connect_warning: {err}");
    }
    Ok(())
}

pub fn query_daemon_status() -> io::Result<DaemonStatusPayload> {
    let user_sid = current_user_sid_string()?;
    let self_exe = std::env::current_exe()?;
    let self_sha256 = sha256_file_hex(&self_exe)?;
    let installed = program_data_cu_root()
        .map(|root| {
            let dir = user_daemon_dir(&root, &user_sid);
            dir.join(POLICY_FILE_NAME).is_file() || dir.join(SIDECAR_FILE_NAME).is_file()
        })
        .unwrap_or(false);

    let pipe_name = daemon_pipe_name(&user_sid);
    match connect_daemon_pipe_and_exchange(&pipe_name, "status\n") {
        Ok(line) => {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() == 4 && parts[0] == "ok" {
                let elevated = parts[2] == "1";
                let hash_matches = parts[3].eq_ignore_ascii_case(&self_sha256);
                return Ok(DaemonStatusPayload {
                    installed: true,
                    running: true,
                    elevated,
                    hash_matches,
                });
            }
            Ok(DaemonStatusPayload {
                installed,
                running: false,
                elevated: false,
                hash_matches: false,
            })
        }
        Err(_) => Ok(DaemonStatusPayload {
            installed,
            running: false,
            elevated: false,
            hash_matches: false,
        }),
    }
}

pub fn run_daemon_status() -> ! {
    let status = query_daemon_status().unwrap_or(DaemonStatusPayload {
        installed: false,
        running: false,
        elevated: false,
        hash_matches: false,
    });
    match serde_json::to_string(&status) {
        Ok(json) => {
            println!("{json}");
            std::process::exit(0);
        }
        Err(err) => {
            eprintln!("[hbs-cu-elevate] status_serialize_failed: {err}");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    }
}

pub fn run_provision_daemon() -> ! {
    if let Ok(status) = query_daemon_status()
        && status.running
        && status.elevated
        && status.hash_matches
    {
        println!(r#"{{"status":"ok","alreadyActive":true}}"#);
        std::process::exit(0);
    }

    let user_sid = match current_user_sid_string() {
        Ok(sid) if is_valid_sid_string(&sid) => sid,
        _ => {
            eprintln!("[hbs-cu-elevate] user_sid_unavailable");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    };

    let params = format!("--elevated-provision --target-user-sid={user_sid}");
    match run_uac_elevated_self_and_wait(&params) {
        Ok(0) => {
            let pipe_name = daemon_pipe_name(&user_sid);
            let deadline = Instant::now() + Duration::from_millis(3_000);
            while Instant::now() < deadline {
                if let Ok(resp) = connect_daemon_pipe_and_exchange(&pipe_name, "status\n")
                    && resp.starts_with("ok ")
                {
                    println!(r#"{{"status":"ok","alreadyActive":false}}"#);
                    std::process::exit(0);
                }
                thread::sleep(Duration::from_millis(60));
            }
            eprintln!("[hbs-cu-elevate] daemon_not_ready_after_provision");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
        Ok(code) => {
            eprintln!("[hbs-cu-elevate] provision_exited_with_code: {code}");
            std::process::exit(code as i32);
        }
        Err(exit_code) => std::process::exit(exit_code),
    }
}

pub fn run_uninstall_daemon() -> ! {
    let user_sid = match current_user_sid_string() {
        Ok(sid) if is_valid_sid_string(&sid) => sid,
        _ => {
            eprintln!("[hbs-cu-elevate] user_sid_unavailable");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    };

    let pipe_name = daemon_pipe_name(&user_sid);
    if let Ok(resp) = connect_daemon_pipe_and_exchange(&pipe_name, "uninstall\n")
        && resp.starts_with("ok ")
    {
        let deadline = Instant::now() + Duration::from_millis(1_500);
        while Instant::now() < deadline {
            if connect_daemon_pipe_and_exchange(&pipe_name, "status\n").is_err() {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        println!(r#"{{"status":"ok"}}"#);
        std::process::exit(0);
    }

    let has_files = program_data_cu_root()
        .map(|root| {
            let dir = user_daemon_dir(&root, &user_sid);
            dir.join(POLICY_FILE_NAME).exists() || dir.join(SIDECAR_FILE_NAME).exists()
        })
        .unwrap_or(false);

    if !has_files {
        println!(r#"{{"status":"ok","alreadyAbsent":true}}"#);
        std::process::exit(0);
    }

    let params = format!("--elevated-uninstall --target-user-sid={user_sid}");
    match run_uac_elevated_self_and_wait(&params) {
        Ok(0) => {
            println!(r#"{{"status":"ok"}}"#);
            std::process::exit(0);
        }
        Ok(code) => {
            eprintln!("[hbs-cu-elevate] uninstall_exited_with_code: {code}");
            std::process::exit(code as i32);
        }
        Err(exit_code) => std::process::exit(exit_code),
    }
}

fn create_authenticated_pipe_pair(nonce: &str) -> io::Result<(HANDLE, HANDLE)> {
    let user_sid = current_user_sid_string()?;
    let sd = parse_sddl(&build_pipe_sddl(&user_sid))?;
    let security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0.0,
        bInheritHandle: false.into(),
    };

    let in_name = to_wide_null(&format!("{PIPE_IN_PREFIX}{nonce}"));
    let out_name = to_wide_null(&format!("{PIPE_OUT_PREFIX}{nonce}"));
    let pipe_mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;

    let in_pipe = unsafe {
        CreateNamedPipeW(
            PCWSTR(in_name.as_ptr()),
            PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
            pipe_mode,
            1,
            PIPE_BUFFER_BYTES,
            PIPE_BUFFER_BYTES,
            0,
            Some(&security),
        )
    };
    if in_pipe.is_invalid() {
        return Err(io::Error::last_os_error());
    }

    let out_pipe = unsafe {
        CreateNamedPipeW(
            PCWSTR(out_name.as_ptr()),
            PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
            pipe_mode,
            1,
            PIPE_BUFFER_BYTES,
            PIPE_BUFFER_BYTES,
            0,
            Some(&security),
        )
    };
    if out_pipe.is_invalid() {
        let err = io::Error::last_os_error();
        unsafe {
            let _ = CloseHandle(in_pipe);
        }
        return Err(err);
    }

    Ok((in_pipe, out_pipe))
}

fn connect_pipe_and_verify_client(pipe: HANDLE, expected_pid: u32) -> io::Result<()> {
    unsafe {
        if let Err(err) = ConnectNamedPipe(pipe, None)
            && err.code() != ERROR_PIPE_CONNECTED.to_hresult()
        {
            return Err(io::Error::other(format!("ConnectNamedPipe failed: {err}")));
        }
        let mut client_pid = 0u32;
        GetNamedPipeClientProcessId(pipe, &mut client_pid)
            .map_err(|e| io::Error::other(format!("GetNamedPipeClientProcessId failed: {e}")))?;
        if client_pid != expected_pid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("Pipe client PID mismatch: expected {expected_pid}, got {client_pid}"),
            ));
        }
    }
    Ok(())
}

pub fn parse_elevated_pipe_args(args: &[String]) -> Result<ElevatedPipeArgs, String> {
    let mut nonce: Option<String> = None;
    let mut bridge_pid: Option<u32> = None;
    let mut protected_host_pid: Option<u32> = None;
    let mut border_enabled = true;
    let mut log_level: Option<String> = None;

    for arg in args {
        if let Some(value) = arg.strip_prefix("--elevated-pipe=") {
            if !is_valid_nonce(value) {
                return Err("Invalid --elevated-pipe nonce.".to_string());
            }
            nonce = Some(value.to_string());
        } else if let Some(value) = arg.strip_prefix("--bridge-pid=") {
            let parsed = value
                .parse::<u32>()
                .map_err(|_| "Invalid --bridge-pid value.".to_string())?;
            if parsed == 0 {
                return Err("--bridge-pid must be non-zero.".to_string());
            }
            bridge_pid = Some(parsed);
        } else if let Some(value) = arg.strip_prefix("--protected-host-pid=") {
            let parsed = value
                .parse::<u32>()
                .map_err(|_| "Invalid --protected-host-pid value.".to_string())?;
            protected_host_pid = if parsed > 0 { Some(parsed) } else { None };
        } else if let Some(value) = arg.strip_prefix("--border=") {
            border_enabled = value.trim() != "0" && !value.trim().eq_ignore_ascii_case("false");
        } else if let Some(value) = arg.strip_prefix("--log=") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                log_level = Some(trimmed.to_string());
            }
        }
    }

    let nonce = nonce.ok_or_else(|| "Missing --elevated-pipe argument.".to_string())?;
    let bridge_pid = bridge_pid.ok_or_else(|| "Missing --bridge-pid argument.".to_string())?;

    Ok(ElevatedPipeArgs {
        nonce,
        bridge_pid,
        protected_host_pid,
        border_enabled,
        log_level,
    })
}

fn try_spawn_via_persistent_daemon(
    user_sid: &str,
    nonce: &str,
    self_pid: u32,
    host_pid: u32,
    border: &str,
    log: &str,
) -> Option<u32> {
    let pipe_name = daemon_pipe_name(user_sid);
    let cmd = format!("spawn {nonce} {self_pid} {host_pid} {border} {log}\n");
    let resp = connect_daemon_pipe_and_exchange(&pipe_name, &cmd).ok()?;
    let mut parts = resp.split_whitespace();
    if parts.next() == Some("ok")
        && let Some(pid_s) = parts.next()
        && let Ok(pid) = pid_s.parse::<u32>()
        && pid > 0
    {
        return Some(pid);
    }
    None
}

pub fn run_elevate_bridge(persistent_flag: bool) -> ! {
    let nonce = match generate_nonce_hex_128() {
        Ok(value) => value,
        Err(err) => {
            eprintln!("[hbs-cu-elevate] nonce_failed: {err}");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    };

    let user_sid = match current_user_sid_string() {
        Ok(sid) if is_valid_sid_string(&sid) => sid,
        _ => {
            eprintln!("[hbs-cu-elevate] user_sid_unavailable");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    };

    let (in_pipe, out_pipe) = match create_authenticated_pipe_pair(&nonce) {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("[hbs-cu-elevate] pipe_create_failed: {err}");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
    };

    let self_pid = std::process::id();
    let host_pid = std::env::var("HBS_CU_PROTECTED_HOST_PID")
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .unwrap_or(0);
    let border = std::env::var("HBS_CU_BORDER_ENABLED")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(|v| {
            if v.trim() == "0" || v.trim().eq_ignore_ascii_case("false") {
                "0".to_string()
            } else {
                "1".to_string()
            }
        })
        .unwrap_or_else(|| "1".to_string());
    let log = std::env::var("HBS_CU_LOG")
        .ok()
        .filter(|v| is_valid_log_filter(v.trim()))
        .unwrap_or_else(|| "warn".to_string());

    let (expected_child_pid, child_proc_opt): (u32, Option<HANDLE>) = if let Some(
        daemon_child_pid,
    ) =
        try_spawn_via_persistent_daemon(&user_sid, &nonce, self_pid, host_pid, &border, &log)
    {
        let proc_handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, daemon_child_pid) }.ok();
        (daemon_child_pid, proc_handle)
    } else {
        let exe_path = match std::env::current_exe() {
            Ok(path) => path,
            Err(err) => {
                unsafe {
                    let _ = CloseHandle(in_pipe);
                    let _ = CloseHandle(out_pipe);
                }
                eprintln!("[hbs-cu-elevate] current_exe_failed: {err}");
                std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
            }
        };
        let want_persistent = persistent_flag
            || std::env::var("HBS_CU_PERSISTENT_ELEVATION").ok().as_deref() == Some("1");
        let params_str = if want_persistent {
            format!(
                "--elevated-provision-and-connect --target-user-sid={user_sid} --elevated-pipe={nonce} --bridge-pid={self_pid} --protected-host-pid={host_pid} --border={border} --log={log}"
            )
        } else {
            format!(
                "--elevated-pipe={nonce} --bridge-pid={self_pid} --protected-host-pid={host_pid} --border={border} --log={log}"
            )
        };
        let verb_w = to_wide_null("runas");
        let file_w = path_to_wide_null(&exe_path);
        let params_w = to_wide_null(&params_str);

        let mut sei = SHELLEXECUTEINFOW {
            cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS,
            lpVerb: PCWSTR(verb_w.as_ptr()),
            lpFile: PCWSTR(file_w.as_ptr()),
            lpParameters: PCWSTR(params_w.as_ptr()),
            nShow: 0,
            ..Default::default()
        };

        unsafe {
            let _ = AllowSetForegroundWindow(ASFW_ANY);
            if ShellExecuteExW(&mut sei).is_err() || sei.hProcess.is_invalid() {
                let last_err = GetLastError();
                let _ = CloseHandle(in_pipe);
                let _ = CloseHandle(out_pipe);
                if last_err == ERROR_CANCELLED {
                    eprintln!("[hbs-cu-elevate] uac_cancelled");
                    std::process::exit(UAC_CANCELLED_EXIT_CODE);
                }
                eprintln!("[hbs-cu-elevate] uac_launch_failed: {:?}", last_err);
                std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
            }
        }

        let child_proc = sei.hProcess;
        let pid = unsafe { GetProcessId(child_proc) };
        if pid == 0 {
            unsafe {
                let _ = TerminateProcess(child_proc, UAC_LAUNCH_FAILED_EXIT_CODE as u32);
                let _ = CloseHandle(child_proc);
                let _ = CloseHandle(in_pipe);
                let _ = CloseHandle(out_pipe);
            }
            eprintln!("[hbs-cu-elevate] child_pid_unavailable");
            std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
        }
        (pid, Some(child_proc))
    };

    let connected = Arc::new(AtomicBool::new(false));
    if let Some(child_proc) = child_proc_opt {
        let connected_watch = Arc::clone(&connected);
        let watch_proc = SendHandle(child_proc);
        let _ = thread::Builder::new()
            .name("hbs-cu-elevate-watch".to_string())
            .spawn(move || {
                let handle = watch_proc;
                unsafe {
                    let _ = WaitForSingleObject(handle.0, INFINITE);
                }
                if !connected_watch.load(Ordering::Acquire) {
                    eprintln!("[hbs-cu-elevate] child_exited_before_connect");
                    std::process::exit(UAC_LAUNCH_FAILED_EXIT_CODE);
                }
            });
    }

    if let Err(err) = connect_pipe_and_verify_client(in_pipe, expected_child_pid)
        .and_then(|()| connect_pipe_and_verify_client(out_pipe, expected_child_pid))
    {
        let code = if err.kind() == io::ErrorKind::PermissionDenied {
            UAC_AUTH_FAILED_EXIT_CODE
        } else {
            UAC_LAUNCH_FAILED_EXIT_CODE
        };
        eprintln!("[hbs-cu-elevate] pipe_auth_failed: {err}");
        unsafe {
            if let Some(child_proc) = child_proc_opt {
                let _ = TerminateProcess(child_proc, code as u32);
                let _ = CloseHandle(child_proc);
            }
            let _ = CloseHandle(in_pipe);
            let _ = CloseHandle(out_pipe);
        }
        std::process::exit(code);
    }
    connected.store(true, Ordering::Release);

    let mut in_file = unsafe { File::from_raw_handle(in_pipe.0) };
    let mut out_file = unsafe { File::from_raw_handle(out_pipe.0) };

    let stdin_child = child_proc_opt.map(SendHandle);
    let _ = thread::Builder::new()
        .name("hbs-cu-bridge-in".to_string())
        .spawn(move || {
            let proc_handle = stdin_child;
            let mut stdin = io::stdin().lock();
            let mut buf = [0u8; 16_384];
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if in_file.write_all(&buf[..n]).is_err() || in_file.flush().is_err() {
                            break;
                        }
                    }
                }
            }
            drop(in_file);
            if let Some(h) = proc_handle {
                unsafe {
                    if WaitForSingleObject(h.0, 1_500) != WAIT_OBJECT_0 {
                        let _ = TerminateProcess(h.0, 0);
                    }
                }
            }
            std::process::exit(0);
        });

    let mut stdout = io::stdout();
    let mut buf = [0u8; 16_384];
    loop {
        match out_file.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if stdout.write_all(&buf[..n]).is_err() || stdout.flush().is_err() {
                    break;
                }
            }
        }
    }
    drop(out_file);
    if let Some(child_proc) = child_proc_opt {
        unsafe {
            if WaitForSingleObject(child_proc, 500) != WAIT_OBJECT_0 {
                let _ = TerminateProcess(child_proc, 0);
            }
            let _ = CloseHandle(child_proc);
        }
    }
    std::process::exit(0);
}

pub struct PipeAsyncReader {
    rx: tokio_mpsc::Receiver<io::Result<Vec<u8>>>,
    buffered: Vec<u8>,
    offset: usize,
}

impl AsyncRead for PipeAsyncReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.offset < self.buffered.len() {
            let remaining = &self.buffered[self.offset..];
            let to_copy = remaining.len().min(buf.remaining());
            buf.put_slice(&remaining[..to_copy]);
            self.offset += to_copy;
            if self.offset >= self.buffered.len() {
                self.buffered.clear();
                self.offset = 0;
            }
            return Poll::Ready(Ok(()));
        }

        match self.rx.poll_recv(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(None) => Poll::Ready(Ok(())),
            Poll::Ready(Some(Err(err))) => Poll::Ready(Err(err)),
            Poll::Ready(Some(Ok(chunk))) => {
                if chunk.is_empty() {
                    return Poll::Ready(Ok(()));
                }
                let to_copy = chunk.len().min(buf.remaining());
                buf.put_slice(&chunk[..to_copy]);
                if to_copy < chunk.len() {
                    self.buffered = chunk;
                    self.offset = to_copy;
                }
                Poll::Ready(Ok(()))
            }
        }
    }
}

pub struct PipeAsyncWriter {
    tx: Option<tokio_mpsc::UnboundedSender<Vec<u8>>>,
}

impl AsyncWrite for PipeAsyncWriter {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let Some(tx) = self.tx.as_ref() else {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "elevated pipe writer closed",
            )));
        };
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        Poll::Ready(
            tx.send(buf.to_vec())
                .map(|()| buf.len())
                .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "elevated pipe closed")),
        )
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.tx.take();
        Poll::Ready(Ok(()))
    }
}

fn open_and_verify_client_pipe(
    pipe_name: &str,
    access: u32,
    expected_server_pid: u32,
) -> io::Result<HANDLE> {
    let wide_name = to_wide_null(pipe_name);
    let handle = unsafe {
        CreateFileW(
            PCWSTR(wide_name.as_ptr()),
            access,
            FILE_SHARE_NONE,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
    }
    .map_err(|e| io::Error::other(format!("CreateFileW({pipe_name}) failed: {e}")))?;

    let mut server_pid = 0u32;
    let pid_res = unsafe { GetNamedPipeServerProcessId(handle, &mut server_pid) };
    if let Err(err) = pid_res {
        unsafe {
            let _ = CloseHandle(handle);
        }
        return Err(io::Error::other(format!(
            "GetNamedPipeServerProcessId failed: {err}"
        )));
    }
    if server_pid != expected_server_pid {
        unsafe {
            let _ = CloseHandle(handle);
        }
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("Pipe server PID mismatch: expected {expected_server_pid}, got {server_pid}"),
        ));
    }
    Ok(handle)
}

fn spawn_pid_exit_watchdog(pid: u32, token: CancellationToken) {
    if pid == 0 || pid == std::process::id() {
        return;
    }
    let Ok(proc_handle) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }) else {
        return;
    };
    let wrapped = SendHandle(proc_handle);
    let _ = thread::Builder::new()
        .name(format!("hbs-cu-watch-{pid}"))
        .spawn(move || {
            let handle = wrapped;
            unsafe {
                let _ = WaitForSingleObject(handle.0, INFINITE);
                let _ = CloseHandle(handle.0);
            }
            token.cancel();
        });
}

pub fn connect_elevated_pipes(
    args: &ElevatedPipeArgs,
) -> io::Result<(PipeAsyncReader, PipeAsyncWriter, CancellationToken)> {
    crate::win32::set_protected_host_pid_override(args.protected_host_pid);
    crate::win32::overlay::set_border_enabled_override(args.border_enabled);

    let in_name = format!("{PIPE_IN_PREFIX}{}", args.nonce);
    let out_name = format!("{PIPE_OUT_PREFIX}{}", args.nonce);

    let in_handle = open_and_verify_client_pipe(&in_name, FILE_GENERIC_READ.0, args.bridge_pid)?;
    let out_handle =
        match open_and_verify_client_pipe(&out_name, FILE_GENERIC_WRITE.0, args.bridge_pid) {
            Ok(h) => h,
            Err(err) => {
                unsafe {
                    let _ = CloseHandle(in_handle);
                }
                return Err(err);
            }
        };

    let host_exit_token = CancellationToken::new();
    spawn_pid_exit_watchdog(args.bridge_pid, host_exit_token.clone());
    if let Some(host_pid) = args.protected_host_pid
        && host_pid != args.bridge_pid
    {
        spawn_pid_exit_watchdog(host_pid, host_exit_token.clone());
    }

    let mut in_file = unsafe { File::from_raw_handle(in_handle.0) };
    let mut out_file = unsafe { File::from_raw_handle(out_handle.0) };

    let (read_tx, read_rx) = tokio_mpsc::channel::<io::Result<Vec<u8>>>(64);
    let reader_cancel = host_exit_token.clone();
    let _ = thread::Builder::new()
        .name("hbs-cu-pipe-read".to_string())
        .spawn(move || {
            let mut buf = [0u8; 16_384];
            loop {
                match in_file.read(&mut buf) {
                    Ok(0) => {
                        reader_cancel.cancel();
                        break;
                    }
                    Ok(n) => {
                        if read_tx.blocking_send(Ok(buf[..n].to_vec())).is_err() {
                            break;
                        }
                    }
                    Err(err) => {
                        let _ = read_tx.blocking_send(Err(err));
                        reader_cancel.cancel();
                        break;
                    }
                }
            }
        });

    let (write_tx, mut write_rx) = tokio_mpsc::unbounded_channel::<Vec<u8>>();
    let writer_cancel = host_exit_token.clone();
    let _ = thread::Builder::new()
        .name("hbs-cu-pipe-write".to_string())
        .spawn(move || {
            while let Some(chunk) = write_rx.blocking_recv() {
                if out_file.write_all(&chunk).is_err() || out_file.flush().is_err() {
                    writer_cancel.cancel();
                    break;
                }
            }
        });

    Ok((
        PipeAsyncReader {
            rx: read_rx,
            buffered: Vec::new(),
            offset: 0,
        },
        PipeAsyncWriter { tx: Some(write_tx) },
        host_exit_token,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn computes_fips_180_4_sha256_and_validates_sids() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        assert!(is_valid_sid_string(
            "S-1-5-21-3623811015-3361044348-30300820-1013"
        ));
        assert!(!is_valid_sid_string("S-1-5-21--1001"));
        assert!(!is_valid_sid_string("S-1-5-21-1001;whoami"));
        assert!(!is_valid_sid_string("not-a-sid"));
        assert_eq!(sid_tag("S-1-5-21-1-2-3-1001").len(), 24);
    }

    #[test]
    fn renders_utf16le_scheduled_task_xml_with_battery_and_priority_overrides() {
        let sid = "S-1-5-21-100-200-300-1001";
        let exe = Path::new(r"C:\ProgramData\HongBaoShu\computer-use\abc\hbs-cu-sidecar.exe");
        let xml = build_scheduled_task_xml(sid, exe);
        assert!(xml.contains("<LogonTrigger>"));
        assert!(xml.contains("<LogonType>InteractiveToken</LogonType>"));
        assert!(xml.contains("<RunLevel>HighestAvailable</RunLevel>"));
        assert!(xml.contains("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>"));
        assert!(xml.contains("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>"));
        assert!(xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
        assert!(xml.contains("<Priority>4</Priority>"));
        assert!(xml.contains("--elevated-daemon --user-sid=S-1-5-21-100-200-300-1001"));
        assert!(xml.contains(
            r"&quot;C:\ProgramData\HongBaoShu\computer-use\abc\hbs-cu-sidecar.exe&quot;"
        ));

        let encoded = encode_utf16le_with_bom(&xml);
        assert_eq!(&encoded[..2], &[0xFF, 0xFE]);
        assert_eq!(encoded.len(), 2 + xml.encode_utf16().count() * 2);
    }

    #[test]
    fn applies_protected_readonly_dacl_to_temp_dir_and_blocks_writes() {
        let user_sid = current_user_sid_string().expect("current user SID");
        let nonce = generate_nonce_hex_128().expect("nonce");
        let temp_dir = std::env::temp_dir().join(format!("hbs-cu-dacl-test-{nonce}"));
        fs::create_dir_all(&temp_dir).expect("create temp dir");

        let readonly_sddl = build_user_dir_dacl_sddl(&user_sid);
        let apply_res = apply_protected_dacl(&temp_dir, &readonly_sddl);

        let write_attempt = if apply_res.is_ok() {
            Some(File::create(temp_dir.join("probe.txt")))
        } else {
            None
        };

        // Restore full access for current user SID before cleanup so the test leaves no residue.
        let restore_sddl = format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{user_sid})");
        let _ = apply_protected_dacl(&temp_dir, &restore_sddl);
        let _ = fs::remove_dir_all(&temp_dir);

        apply_res.expect("apply protected DACL");
        if !is_current_process_elevated() {
            let err = write_attempt
                .expect("write attempt recorded")
                .expect_err("non-elevated write into GRGX-locked dir must fail");
            assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        }
    }

    #[test]
    fn reuses_first_instance_daemon_pipe_across_multiple_status_and_shutdown_requests() {
        let user_sid = current_user_sid_string().expect("current user SID");
        let nonce = generate_nonce_hex_128().expect("nonce");
        let test_pipe = format!(r"\\.\pipe\hbs-cu-daemon-test-{nonce}");
        let server_pipe = test_pipe.clone();
        let server_sid = user_sid.clone();

        let server = thread::spawn(move || {
            run_elevated_daemon_on_pipe(&server_pipe, &server_sid, None, false)
        });

        let mut first_status = None;
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Ok(resp) = connect_daemon_pipe_and_exchange(&test_pipe, "status\n") {
                first_status = Some(resp);
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }

        let status1 = first_status.expect("first status reply");
        assert!(status1.starts_with("ok "));
        let status2 =
            connect_daemon_pipe_and_exchange(&test_pipe, "status\n").expect("second status reply");
        assert_eq!(status1, status2);

        let shutdown_reply =
            connect_daemon_pipe_and_exchange(&test_pipe, "shutdown\n").expect("shutdown reply");
        assert_eq!(shutdown_reply, "ok shutting_down");

        server
            .join()
            .expect("join daemon thread")
            .expect("daemon exited cleanly");
    }

    #[test]
    fn parses_valid_elevated_pipe_args_and_rejects_invalid_inputs() {
        let valid_nonce = "0123456789abcdef0123456789abcdef";
        let parsed = parse_elevated_pipe_args(&[
            format!("--elevated-pipe={valid_nonce}"),
            "--bridge-pid=4242".to_string(),
            "--protected-host-pid=9001".to_string(),
            "--border=0".to_string(),
            "--log=info".to_string(),
        ])
        .expect("valid elevated pipe args");
        assert_eq!(parsed.nonce, valid_nonce);
        assert_eq!(parsed.bridge_pid, 4242);
        assert_eq!(parsed.protected_host_pid, Some(9001));
        assert!(!parsed.border_enabled);
        assert_eq!(parsed.log_level.as_deref(), Some("info"));

        assert!(
            parse_elevated_pipe_args(&[
                "--elevated-pipe=short".to_string(),
                "--bridge-pid=4242".to_string(),
            ])
            .is_err()
        );
        assert!(
            parse_elevated_pipe_args(&[
                format!("--elevated-pipe={valid_nonce}"),
                "--bridge-pid=0".to_string(),
            ])
            .is_err()
        );
    }

    #[tokio::test]
    async fn authenticates_local_sddl_named_pipes_and_transfers_bidirectional_payloads() {
        let nonce = generate_nonce_hex_128().expect("generate nonce");
        let self_pid = std::process::id();
        let (in_pipe, out_pipe) = create_authenticated_pipe_pair(&nonce).expect("create pipes");
        let server_in = SendHandle(in_pipe);
        let server_out = SendHandle(out_pipe);

        let server_thread = thread::spawn(move || {
            let h_in = server_in;
            let h_out = server_out;
            connect_pipe_and_verify_client(h_in.0, self_pid).expect("verify client in pipe");
            connect_pipe_and_verify_client(h_out.0, self_pid).expect("verify client out pipe");

            let mut writer = unsafe { File::from_raw_handle(h_in.0.0) };
            let mut reader = unsafe { File::from_raw_handle(h_out.0.0) };
            writer.write_all(b"hello-from-bridge\n").expect("write");
            writer.flush().expect("flush");
            drop(writer);

            let mut received = String::new();
            reader.read_to_string(&mut received).expect("read reply");
            received
        });

        let args = ElevatedPipeArgs {
            nonce,
            bridge_pid: self_pid,
            protected_host_pid: None,
            border_enabled: false,
            log_level: None,
        };
        let (mut pipe_reader, mut pipe_writer, _token) =
            connect_elevated_pipes(&args).expect("connect elevated pipes");

        let mut incoming = Vec::new();
        pipe_reader
            .read_to_end(&mut incoming)
            .await
            .expect("read incoming");
        assert_eq!(incoming, b"hello-from-bridge\n");

        pipe_writer
            .write_all(b"reply-from-elevated\n")
            .await
            .expect("write reply");
        pipe_writer.shutdown().await.expect("shutdown writer");

        let reply = server_thread.join().expect("join server thread");
        assert_eq!(reply, "reply-from-elevated\n");
    }
}
