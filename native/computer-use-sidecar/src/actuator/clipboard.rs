// SPDX-License-Identifier: MPL-2.0

use std::sync::OnceLock;

use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData, GetClipboardOwner,
    OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Memory::{
    GMEM_MOVEABLE, GMEM_ZEROINIT, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, HMENU, HWND_MESSAGE, RegisterClassW,
    SMTO_ABORTIFHUNG, SendMessageTimeoutW, WINDOW_EX_STYLE, WINDOW_STYLE, WM_NULL, WNDCLASSW,
};
use windows::core::PCWSTR;

use crate::win32::{hwnd_from_isize, hwnd_to_isize};

const CF_TEXT_ID: u32 = 1;
const CF_OEMTEXT_ID: u32 = 7;
const CF_DIB_ID: u32 = 8;
const CF_UNICODETEXT_ID: u32 = 13;
const CF_HDROP_ID: u32 = 15;
const CF_DIBV5_ID: u32 = 17;
const MAX_BACKUP_TOTAL_BYTES: usize = 8 * 1024 * 1024;
const MAX_BACKUP_FORMATS: usize = 16;

pub type ClipboardSnapshot = Vec<(u32, Vec<u8>)>;

const CLIP_CLASS_NAME: &[u16] = &[
    b'H' as u16,
    b'b' as u16,
    b's' as u16,
    b'C' as u16,
    b'u' as u16,
    b'C' as u16,
    b'l' as u16,
    b'i' as u16,
    b'p' as u16,
    b'M' as u16,
    b's' as u16,
    b'g' as u16,
    0,
];

unsafe extern "system" fn clip_wndproc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

struct PrivacyFormats {
    exclude_monitor: u32,
    can_include_history: u32,
    can_upload_cloud: u32,
}

fn privacy_formats() -> &'static PrivacyFormats {
    static FORMATS: OnceLock<PrivacyFormats> = OnceLock::new();
    FORMATS.get_or_init(|| unsafe {
        let reg = |name: &str| -> u32 {
            let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
            RegisterClipboardFormatW(PCWSTR(wide.as_ptr()))
        };
        PrivacyFormats {
            exclude_monitor: reg("ExcludeClipboardContentFromMonitorProcessing"),
            can_include_history: reg("CanIncludeInClipboardHistory"),
            can_upload_cloud: reg("CanUploadToCloudClipboard"),
        }
    })
}

/// Dedicated `HWND_MESSAGE` clipboard helper that writes `CF_UNICODETEXT` with history/cloud
/// exclusion markers and restores previous clipboard text only if `GetClipboardOwner() == msg_hwnd`.
pub struct ClipboardHelper {
    msg_hwnd: isize,
}

impl ClipboardHelper {
    pub fn new() -> Self {
        static CLASS_INIT: OnceLock<()> = OnceLock::new();
        CLASS_INIT.get_or_init(|| unsafe {
            let hinst = GetModuleHandleW(PCWSTR::null()).unwrap_or_default();
            let wc = WNDCLASSW {
                lpfnWndProc: Some(clip_wndproc),
                hInstance: hinst.into(),
                lpszClassName: PCWSTR(CLIP_CLASS_NAME.as_ptr()),
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
        });

        let msg_hwnd = unsafe {
            let hinst = GetModuleHandleW(PCWSTR::null()).unwrap_or_default();
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(CLIP_CLASS_NAME.as_ptr()),
                PCWSTR::null(),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                Some(HMENU::default()),
                Some(hinst.into()),
                None,
            )
            .map(hwnd_to_isize)
            .unwrap_or(0)
        };
        Self { msg_hwnd }
    }

    fn open_owned_clipboard(&self) -> Result<(), String> {
        if self.msg_hwnd == 0 {
            return Err("Clipboard message HWND is unavailable".to_string());
        }
        let h = hwnd_from_isize(self.msg_hwnd);
        for _ in 0..8 {
            if unsafe { OpenClipboard(Some(h)).is_ok() } {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
        Err("OpenClipboard timed out (clipboard locked by another process)".to_string())
    }

    pub fn stage_private_unicode_text(&self, text: &str) -> Result<ClipboardSnapshot, String> {
        let current_owner = unsafe { GetClipboardOwner().map(hwnd_to_isize).unwrap_or(0) };
        let owner_responsive = current_owner == 0
            || current_owner == self.msg_hwnd
            || unsafe {
                let mut _res = 0usize;
                SendMessageTimeoutW(
                    hwnd_from_isize(current_owner),
                    WM_NULL,
                    WPARAM(0),
                    LPARAM(0),
                    SMTO_ABORTIFHUNG,
                    80,
                    Some(&mut _res),
                )
                .0 != 0
            };

        self.open_owned_clipboard()?;
        let backup = if owner_responsive {
            unsafe { read_current_clipboard_snapshot() }
        } else {
            Vec::new()
        };
        let write_res = unsafe { write_unicode_with_privacy_flags(text) };
        unsafe {
            let _ = CloseClipboard();
        }
        write_res?;
        Ok(backup)
    }

    pub fn restore_if_still_owner(&self, backup: ClipboardSnapshot) {
        if self.msg_hwnd == 0 {
            return;
        }
        let current_owner = unsafe { GetClipboardOwner().map(hwnd_to_isize).unwrap_or(0) };
        if current_owner != self.msg_hwnd {
            // User or target application placed new data onto the clipboard; do not overwrite it.
            return;
        }
        if self.open_owned_clipboard().is_ok() {
            unsafe {
                let _ = EmptyClipboard();
                for (fmt, bytes) in backup {
                    let _ = set_raw_clipboard_bytes(fmt, &bytes);
                }
                let _ = CloseClipboard();
            }
        }
    }
}

impl Drop for ClipboardHelper {
    fn drop(&mut self) {
        if self.msg_hwnd != 0 {
            unsafe {
                let _ = DestroyWindow(hwnd_from_isize(self.msg_hwnd));
            }
            self.msg_hwnd = 0;
        }
    }
}

fn is_safe_hglobal_backup_format(fmt: u32, fmts: &PrivacyFormats) -> bool {
    if fmt == 0
        || fmt == fmts.exclude_monitor
        || fmt == fmts.can_include_history
        || fmt == fmts.can_upload_cloud
    {
        return false;
    }
    matches!(
        fmt,
        CF_TEXT_ID | CF_OEMTEXT_ID | CF_DIB_ID | CF_UNICODETEXT_ID | CF_HDROP_ID | CF_DIBV5_ID
    ) || fmt >= 0xC000
}

unsafe fn read_current_clipboard_snapshot() -> ClipboardSnapshot {
    let fmts = privacy_formats();
    let mut snapshot = Vec::new();
    let mut total_bytes = 0usize;
    let mut cur_fmt = 0u32;
    for _ in 0..64 {
        cur_fmt = unsafe { EnumClipboardFormats(cur_fmt) };
        if cur_fmt == 0 || snapshot.len() >= MAX_BACKUP_FORMATS {
            break;
        }
        if !is_safe_hglobal_backup_format(cur_fmt, fmts) {
            continue;
        }
        let Ok(handle) = (unsafe { GetClipboardData(cur_fmt) }) else {
            continue;
        };
        let hmem = HGLOBAL(handle.0);
        let byte_len = unsafe { GlobalSize(hmem) };
        if byte_len == 0 || total_bytes.saturating_add(byte_len) > MAX_BACKUP_TOTAL_BYTES {
            continue;
        }
        let ptr = unsafe { GlobalLock(hmem) as *const u8 };
        if ptr.is_null() {
            continue;
        }
        let slice = unsafe { core::slice::from_raw_parts(ptr, byte_len) };
        let copy = slice.to_vec();
        let _ = unsafe { GlobalUnlock(hmem) };
        total_bytes += byte_len;
        snapshot.push((cur_fmt, copy));
    }
    snapshot
}

unsafe fn write_unicode_with_privacy_flags(text: &str) -> Result<(), String> {
    unsafe {
        EmptyClipboard().map_err(|e| format!("EmptyClipboard: {e}"))?;
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        wide.push(0);
        let byte_slice = core::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2);
        set_raw_clipboard_bytes(CF_UNICODETEXT_ID, byte_slice)?;
        set_privacy_dword_flags();
        Ok(())
    }
}

unsafe fn set_raw_clipboard_bytes(fmt: u32, bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Ok(());
    }
    unsafe {
        let hmem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len())
            .map_err(|e| format!("GlobalAlloc: {e}"))?;
        let dst = GlobalLock(hmem) as *mut u8;
        if dst.is_null() {
            let _ = GlobalFree(Some(hmem));
            return Err("GlobalLock returned null".to_string());
        }
        core::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, bytes.len());
        let _ = GlobalUnlock(hmem);
        if let Err(e) = SetClipboardData(fmt, Some(HANDLE(hmem.0))) {
            let _ = GlobalFree(Some(hmem));
            return Err(format!("SetClipboardData({fmt}): {e}"));
        }
        Ok(())
    }
}

unsafe fn set_privacy_dword_flags() {
    let fmts = privacy_formats();
    let zero_dword = 0u32.to_ne_bytes();
    for &fmt in &[
        fmts.exclude_monitor,
        fmts.can_include_history,
        fmts.can_upload_cloud,
    ] {
        if fmt != 0 {
            unsafe {
                let _ = set_raw_clipboard_bytes(fmt, &zero_dword);
            }
        }
    }
}
