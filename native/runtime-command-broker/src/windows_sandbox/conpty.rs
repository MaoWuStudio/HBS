// SPDX-License-Identifier: MPL-2.0 AND Apache-2.0
// Modified by HBS. OpenAI Codex portions retain Apache-2.0, HBS changes use MPL-2.0.
// Upstream: codex-rs/utils/pty/src/windows_input.rs.
// HBS integrated the input normalizer into its ConPTY session handling.
// See third_party/openai-codex/ for the revision, LICENSE and NOTICE.

#![cfg(windows)]

use std::ptr::null_mut;
use std::{fs::File, io::Read, os::windows::fs::OpenOptionsExt, sync::OnceLock};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, HANDLE, HMODULE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
use windows_sys::Win32::System::Console::{COORD, HPCON};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleW, GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
    LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows_sys::Win32::System::Pipes::CreatePipe;

use super::hex_encode;
use super::process::{NativeSandboxError, OwnedHandle};

pub const DEFAULT_TERMINAL_COLUMNS: u16 = 80;
pub const DEFAULT_TERMINAL_ROWS: u16 = 24;
pub const MAX_TERMINAL_DIMENSION: u16 = i16::MAX as u16;
const PSEUDOCONSOLE_RESIZE_QUIRK: u32 = 0x2;

type CreatePseudoConsoleFn =
    unsafe extern "system" fn(COORD, HANDLE, HANDLE, u32, *mut HPCON) -> i32;
type ResizePseudoConsoleFn = unsafe extern "system" fn(HPCON, COORD) -> i32;
type ClosePseudoConsoleFn = unsafe extern "system" fn(HPCON);

struct ConptyApi {
    _module: HMODULE,
    create: CreatePseudoConsoleFn,
    resize: ResizePseudoConsoleFn,
    close: ClosePseudoConsoleFn,
}

impl ConptyApi {
    fn load_user_terminal() -> Result<Self, NativeSandboxError> {
        // Keep the library and deny-write/delete handles alive through asynchronous
        // ClosePseudoConsole, until this dedicated broker exits. Never search PATH
        // or the target's working directory, and never silently use system ConPTY.
        struct Bundle {
            module: usize,
            _files: Vec<File>,
        }
        static BUNDLE: OnceLock<Result<Bundle, &'static str>> = OnceLock::new();
        let bundle = BUNDLE
            .get_or_init(|| {
                let invalid = "runtime_command_user_conpty_integrity_failed";
                let executable = std::env::current_exe().map_err(|_| invalid)?;
                let root = executable.parent().ok_or(invalid)?;
                let manifest: serde_json::Value = serde_json::from_str(include_str!(
                    "../../../../third_party/microsoft-conpty/manifest.json"
                ))
                .map_err(|_| invalid)?;
                let arch = if cfg!(target_arch = "x86_64") {
                    "x64"
                } else if cfg!(target_arch = "aarch64") {
                    "arm64"
                } else {
                    return Err(invalid);
                };
                let mut files = Vec::new();
                for name in ["conpty.dll", "OpenConsole.exe"] {
                    let candidate = root.join(name);
                    let canonical = candidate.canonicalize().map_err(|_| invalid)?;
                    let normalize = |path: &std::path::Path| {
                        path.to_string_lossy()
                            .trim_start_matches(r"\\?\")
                            .to_lowercase()
                    };
                    if normalize(&canonical) != normalize(&candidate) {
                        return Err(invalid);
                    }
                    let mut file = File::options()
                        .read(true)
                        .share_mode(FILE_SHARE_READ)
                        .open(&candidate)
                        .map_err(|_| invalid)?;
                    let mut bytes = Vec::new();
                    file.read_to_end(&mut bytes).map_err(|_| invalid)?;
                    let expected = manifest["artifacts"][arch][name]["sha256"]
                        .as_str()
                        .ok_or(invalid)?;
                    if hex_encode(&Sha256::digest(&bytes)) != expected {
                        return Err(invalid);
                    }
                    files.push(file);
                }
                use std::os::windows::ffi::OsStrExt;
                let dll = root
                    .join("conpty.dll")
                    .as_os_str()
                    .encode_wide()
                    .chain(Some(0))
                    .collect::<Vec<_>>();
                let module = unsafe {
                    LoadLibraryExW(
                        dll.as_ptr(),
                        null_mut(),
                        LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
                    )
                };
                if module.is_null() {
                    return Err("runtime_command_user_conpty_load_failed");
                }
                Ok(Bundle {
                    module: module as usize,
                    _files: files,
                })
            })
            .as_ref()
            .map_err(|reason| NativeSandboxError::plain(reason))?;
        let module = bundle.module as HMODULE;
        let create =
            unsafe { GetProcAddress(module, c"ConptyCreatePseudoConsole".as_ptr().cast()) }
                .ok_or_else(|| {
                    NativeSandboxError::plain("runtime_command_user_conpty_exports_invalid")
                })?;
        let resize =
            unsafe { GetProcAddress(module, c"ConptyResizePseudoConsole".as_ptr().cast()) }
                .ok_or_else(|| {
                    NativeSandboxError::plain("runtime_command_user_conpty_exports_invalid")
                })?;
        let close = unsafe { GetProcAddress(module, c"ConptyClosePseudoConsole".as_ptr().cast()) }
            .ok_or_else(|| {
                NativeSandboxError::plain("runtime_command_user_conpty_exports_invalid")
            })?;
        Ok(Self {
            _module: module,
            create: unsafe { std::mem::transmute(create) },
            resize: unsafe { std::mem::transmute(resize) },
            close: unsafe { std::mem::transmute(close) },
        })
    }

    fn load() -> Result<Self, NativeSandboxError> {
        let kernel32 = "kernel32.dll\0".encode_utf16().collect::<Vec<_>>();
        let module = unsafe { GetModuleHandleW(kernel32.as_ptr()) };
        if module.is_null() {
            return Err(NativeSandboxError::last(
                "runtime_command_conpty_unsupported",
            ));
        }
        let create = unsafe { GetProcAddress(module, c"CreatePseudoConsole".as_ptr().cast()) }
            .ok_or_else(|| NativeSandboxError::plain("runtime_command_conpty_unsupported"))?;
        let resize = unsafe { GetProcAddress(module, c"ResizePseudoConsole".as_ptr().cast()) }
            .ok_or_else(|| NativeSandboxError::plain("runtime_command_conpty_unsupported"))?;
        let close = unsafe { GetProcAddress(module, c"ClosePseudoConsole".as_ptr().cast()) }
            .ok_or_else(|| NativeSandboxError::plain("runtime_command_conpty_unsupported"))?;
        Ok(Self {
            _module: module,
            create: unsafe { std::mem::transmute(create) },
            resize: unsafe { std::mem::transmute(resize) },
            close: unsafe { std::mem::transmute(close) },
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TerminalSession {
    Pipes { stdin_open: bool },
    Conpty { columns: u16, rows: u16 },
}

impl TerminalSession {
    pub fn validate(self) -> Result<Self, NativeSandboxError> {
        if let Self::Conpty { columns, rows } = self {
            TerminalSize::new(columns, rows)?;
        }
        Ok(self)
    }

    pub fn is_tty(self) -> bool {
        matches!(self, Self::Conpty { .. })
    }

    pub fn stdin_open(self) -> bool {
        match self {
            Self::Pipes { stdin_open } => stdin_open,
            Self::Conpty { .. } => true,
        }
    }

    pub fn terminal_size(self) -> Option<TerminalSize> {
        match self {
            Self::Pipes { .. } => None,
            Self::Conpty { columns, rows } => Some(TerminalSize { columns, rows }),
        }
    }
}

impl Default for TerminalSession {
    fn default() -> Self {
        Self::Pipes { stdin_open: false }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminalSize {
    pub columns: u16,
    pub rows: u16,
}

impl TerminalSize {
    pub fn new(columns: u16, rows: u16) -> Result<Self, NativeSandboxError> {
        if columns == 0
            || rows == 0
            || columns > MAX_TERMINAL_DIMENSION
            || rows > MAX_TERMINAL_DIMENSION
        {
            return Err(NativeSandboxError::plain(
                "runtime_command_terminal_size_invalid",
            ));
        }
        Ok(Self { columns, rows })
    }

    fn coord(self) -> COORD {
        COORD {
            X: self.columns as i16,
            Y: self.rows as i16,
        }
    }
}

impl Default for TerminalSize {
    fn default() -> Self {
        Self {
            columns: DEFAULT_TERMINAL_COLUMNS,
            rows: DEFAULT_TERMINAL_ROWS,
        }
    }
}

/// Owns the Windows pseudoconsole plus the Host-facing pipe ends. The child
/// receives the HPCON through the same CreateProcess attribute list as its Job,
/// so neither terminal attachment nor process-tree containment has a post-spawn
/// assignment window.
pub struct ConptyInstance {
    api: ConptyApi,
    pseudoconsole: HPCON,
    // CreatePseudoConsole borrows these ends for the entire HPCON lifetime.
    // Closing them immediately after creation causes unstable resize/output
    // behavior on real terminals.
    input_read: Option<OwnedHandle>,
    output_write: Option<OwnedHandle>,
    input_write: Option<OwnedHandle>,
    output_read: Option<OwnedHandle>,
}

impl ConptyInstance {
    pub fn create(size: TerminalSize) -> Result<Self, NativeSandboxError> {
        Self::create_with_api(size, ConptyApi::load()?)
    }

    pub fn create_user_terminal(size: TerminalSize) -> Result<Self, NativeSandboxError> {
        Self::create_with_api(size, ConptyApi::load_user_terminal()?)
    }

    fn create_with_api(size: TerminalSize, api: ConptyApi) -> Result<Self, NativeSandboxError> {
        let size = TerminalSize::new(size.columns, size.rows)?;
        let (input_read, input_write) = create_pipe()?;
        let (output_read, output_write) = create_pipe()?;
        let mut pseudoconsole: HPCON = 0;
        let result = unsafe {
            (api.create)(
                size.coord(),
                input_read.raw(),
                output_write.raw(),
                PSEUDOCONSOLE_RESIZE_QUIRK,
                &mut pseudoconsole,
            )
        };
        if result != 0 || pseudoconsole == 0 {
            return Err(NativeSandboxError::code(
                "runtime_command_conpty_create_failed",
                result as u32,
            ));
        }
        Ok(Self {
            api,
            pseudoconsole,
            input_read: Some(input_read),
            output_write: Some(output_write),
            input_write: Some(input_write),
            output_read: Some(output_read),
        })
    }

    pub fn raw_handle(&self) -> HPCON {
        self.pseudoconsole
    }

    pub fn resize(&self, size: TerminalSize) -> Result<(), NativeSandboxError> {
        let size = TerminalSize::new(size.columns, size.rows)?;
        let result = unsafe { (self.api.resize)(self.pseudoconsole, size.coord()) };
        if result != 0 {
            return Err(NativeSandboxError::code(
                "runtime_command_conpty_resize_failed",
                result as u32,
            ));
        }
        Ok(())
    }

    pub fn take_input_write(&mut self) -> Result<OwnedHandle, NativeSandboxError> {
        self.input_write
            .take()
            .ok_or_else(|| NativeSandboxError::plain("runtime_command_conpty_input_unavailable"))
    }

    pub fn take_output_read(&mut self) -> Result<OwnedHandle, NativeSandboxError> {
        self.output_read
            .take()
            .ok_or_else(|| NativeSandboxError::plain("runtime_command_conpty_output_unavailable"))
    }

    /// Starts pseudoconsole teardown away from the broker/runner control thread.
    /// ClosePseudoConsole may wait for its output pipe to drain, so performing it
    /// inline would bypass the Host's bounded final-drain and receipt deadlines
    /// when the downstream consumer is backpressured.
    pub fn close_in_background(mut self) -> bool {
        // These Host ends are normally already owned by their bridge threads.
        // Close any leftovers before asking ConPTY to finish its output stream.
        self.input_write.take();
        self.output_read.take();
        let pseudoconsole = std::mem::replace(&mut self.pseudoconsole, 0);
        let input_read = self.input_read.take().map(OwnedHandle::into_raw);
        let output_write = self.output_write.take().map(OwnedHandle::into_raw);
        spawn_background_close(self.api.close, pseudoconsole, input_read, output_write)
    }
}

impl Drop for ConptyInstance {
    fn drop(&mut self) {
        // Closing the Host pipe ends first lets pending readers/writers observe
        // EOF before the pseudoconsole is torn down.
        self.input_write.take();
        self.output_read.take();
        if self.pseudoconsole != 0 {
            unsafe {
                (self.api.close)(self.pseudoconsole);
            }
            self.pseudoconsole = 0;
        }
        self.input_read.take();
        self.output_write.take();
    }
}

fn spawn_background_close(
    close: ClosePseudoConsoleFn,
    pseudoconsole: HPCON,
    input_read: Option<HANDLE>,
    output_write: Option<HANDLE>,
) -> bool {
    let pseudoconsole = pseudoconsole as usize;
    let input_read = input_read.map(|handle| handle as usize);
    let output_write = output_write.map(|handle| handle as usize);
    let spawned = std::thread::Builder::new()
        .name("hbs-conpty-close".to_string())
        .spawn(move || {
            if pseudoconsole != 0 {
                unsafe {
                    close(pseudoconsole as HPCON);
                }
            }
            close_raw_handle(input_read);
            close_raw_handle(output_write);
        });
    if spawned.is_err() {
        // Never fall back to a potentially blocking inline ClosePseudoConsole.
        // Closing the borrowed pipes is safe; the short-lived broker/runner
        // process owns the remaining HPCON and Windows reclaims it on exit.
        close_raw_handle(input_read);
        close_raw_handle(output_write);
        return false;
    }
    true
}

fn close_raw_handle(raw: Option<usize>) {
    let Some(raw) = raw else { return };
    let handle = raw as HANDLE;
    if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
        unsafe {
            CloseHandle(handle);
        }
    }
}

/// Codex-compatible normalization for bytes written to ConPTY. Enter is a
/// carriage return on Windows; existing CRLF pairs collapse across write
/// boundaries, and backspace is represented as DEL.
#[derive(Default)]
pub struct WindowsTtyInputNormalizer {
    previous_was_cr: bool,
}

impl WindowsTtyInputNormalizer {
    pub fn normalize(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut normalized = Vec::with_capacity(bytes.len());
        for &byte in bytes {
            match byte {
                b'\x08' => normalized.push(b'\x7f'),
                b'\n' if !self.previous_was_cr => normalized.push(b'\r'),
                b'\n' => {}
                _ => normalized.push(byte),
            }
            self.previous_was_cr = byte == b'\r';
        }
        normalized
    }
}

fn create_pipe() -> Result<(OwnedHandle, OwnedHandle), NativeSandboxError> {
    let mut read: HANDLE = null_mut();
    let mut write: HANDLE = null_mut();
    if unsafe { CreatePipe(&mut read, &mut write, null_mut(), 0) } == 0 {
        return Err(NativeSandboxError::code(
            "runtime_command_conpty_pipe_create_failed",
            unsafe { GetLastError() },
        ));
    }
    let read = OwnedHandle::new(read, "runtime_command_conpty_pipe_create_failed")?;
    let write = OwnedHandle::new(write, "runtime_command_conpty_pipe_create_failed")?;
    Ok((read, write))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    static SLOW_CLOSE_RELEASED: AtomicBool = AtomicBool::new(false);
    static SLOW_CLOSE_DONE: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn slow_close_for_test(_pseudoconsole: HPCON) {
        while !SLOW_CLOSE_RELEASED.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(1));
        }
        SLOW_CLOSE_DONE.store(true, Ordering::Release);
    }

    #[test]
    fn terminal_size_is_bounded_by_windows_coord() {
        assert_eq!(TerminalSize::new(80, 24).unwrap(), TerminalSize::default());
        for invalid in [
            TerminalSize {
                columns: 0,
                rows: 24,
            },
            TerminalSize {
                columns: 80,
                rows: 0,
            },
            TerminalSize {
                columns: MAX_TERMINAL_DIMENSION + 1,
                rows: 24,
            },
        ] {
            assert_eq!(
                TerminalSize::new(invalid.columns, invalid.rows)
                    .unwrap_err()
                    .reason_code,
                "runtime_command_terminal_size_invalid"
            );
        }
    }

    #[test]
    fn tty_input_normalization_is_stateful_across_writes() {
        let mut normalizer = WindowsTtyInputNormalizer::default();
        assert_eq!(normalizer.normalize(b"first\nsecond\r"), b"first\rsecond\r");
        assert_eq!(normalizer.normalize(b"\nback\x08"), b"back\x7f");
        assert_eq!(normalizer.normalize("中".as_bytes()), "中".as_bytes());
    }

    #[test]
    fn conpty_can_be_created_and_resized_on_supported_windows() {
        let conpty = ConptyInstance::create(TerminalSize::default()).expect("create ConPTY");
        conpty
            .resize(TerminalSize::new(100, 30).expect("terminal size"))
            .expect("resize ConPTY");
    }

    #[test]
    fn bundled_conpty_requires_verified_components_beside_the_broker() {
        // Test executables live in target/*/deps, without the distributed bundle.
        // System ConPTY is available, but must not mask missing vendor components.
        let result = ConptyApi::load_user_terminal();
        assert!(
            matches!(result, Err(error) if error.reason_code == "runtime_command_user_conpty_integrity_failed")
        );
    }

    #[test]
    fn pseudoconsole_close_never_blocks_the_control_thread() {
        SLOW_CLOSE_RELEASED.store(false, Ordering::Release);
        SLOW_CLOSE_DONE.store(false, Ordering::Release);
        let watchdog = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(500));
            SLOW_CLOSE_RELEASED.store(true, Ordering::Release);
        });
        let started = Instant::now();
        assert!(spawn_background_close(
            slow_close_for_test,
            1 as HPCON,
            None,
            None,
        ));
        assert!(started.elapsed() < Duration::from_millis(250));
        watchdog.join().expect("watchdog");
        let deadline = Instant::now() + Duration::from_secs(1);
        while !SLOW_CLOSE_DONE.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(SLOW_CLOSE_DONE.load(Ordering::Acquire));
    }
}
