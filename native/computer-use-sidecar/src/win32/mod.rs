// SPDX-License-Identifier: MPL-2.0

pub mod monitor;
pub mod overlay;
pub mod raw_input;
pub mod uia_events;

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::Path;
use std::sync::OnceLock;

use windows::Win32::Foundation::{
    CloseHandle, ERROR_SUCCESS, HANDLE, HWND, LPARAM, POINT, RECT, WAIT_OBJECT_0, WPARAM,
};
use windows::Win32::Graphics::Dwm::{
    DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute,
};
use windows::Win32::Security::{
    DuplicateTokenEx, GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation,
    SecurityImpersonation, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY,
    TOKEN_DUPLICATE, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TokenIntegrityLevel, TokenPrimary,
};
use windows::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
use windows::Win32::System::Com::{
    CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoIncrementMTAUsage, CoInitializeEx,
};
use windows::Win32::System::Registry::{
    HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE, RRF_RT_ANY,
    RegGetValueW,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_ACCESS_FLAGS, DESKTOP_CONTROL_FLAGS, GetUserObjectInformationW,
    OpenInputDesktop, UOI_NAME,
};
use windows::Win32::System::Threading::{
    CREATE_NEW_PROCESS_GROUP, CreateProcessW, CreateProcessWithTokenW, LOGON_WITH_PROFILE,
    OpenProcess, OpenProcessToken, PROCESS_INFORMATION, PROCESS_NAME_WIN32,
    PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    STARTUPINFOW, WaitForSingleObject,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForWindow, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::Shell::{
    AO_NONE, ApplicationActivationManager, IApplicationActivationManager,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumChildWindows, EnumWindows, FLASHW_TRAY, FLASHWINFO, FlashWindowEx,
    GW_OWNER, GWL_EXSTYLE, GWL_STYLE, GetClassNameW, GetForegroundWindow, GetShellWindow,
    GetSystemMetrics, GetWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsHungAppWindow, IsIconic, IsWindow, IsWindowVisible,
    SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SMTO_ABORTIFHUNG,
    SW_RESTORE, SW_SHOWNOACTIVATE, SendMessageTimeoutW, SetForegroundWindow, ShowWindow, WM_NULL,
    WS_CHILD, WS_DISABLED, WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TRANSPARENT, WS_POPUP, WindowFromPoint,
};
use windows::core::{BOOL, PCWSTR, PWSTR};

use crate::protocol::{
    PopupSurfaceSummary, SidecarErrorCode, WindowManageOp, WindowManageRequest,
    WindowManageResponse, WindowSummary, wrap_untrusted_ui_content,
};

const UWP_CLOAKED_FOCUS_WAKE_SETTLE_MS: u64 = 80;
const WINDOW_RESTORE_SETTLE_MS: u64 = 60;
const FOREGROUND_RETRY_SETTLE_MS: u64 = 25;
pub const UWP_WAKEUP_SETTLE_MS: u64 = 120;
const UWP_LAUNCH_SETTLE_MS: u64 = 180;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RectPx {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl RectPx {
    pub fn from_win32(r: RECT) -> Self {
        Self {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
        }
    }

    pub fn width(self) -> i32 {
        (self.right - self.left).max(0)
    }

    pub fn height(self) -> i32 {
        (self.bottom - self.top).max(0)
    }

    pub fn is_empty(self) -> bool {
        self.width() <= 0 || self.height() <= 0
    }

    pub fn union(self, other: Self) -> Self {
        if self.is_empty() {
            return other;
        }
        if other.is_empty() {
            return self;
        }
        Self {
            left: self.left.min(other.left),
            top: self.top.min(other.top),
            right: self.right.max(other.right),
            bottom: self.bottom.max(other.bottom),
        }
    }

    pub fn intersect(self, other: Self) -> Self {
        let left = self.left.max(other.left);
        let top = self.top.max(other.top);
        let right = self.right.min(other.right);
        let bottom = self.bottom.min(other.bottom);
        if right <= left || bottom <= top {
            Self {
                left,
                top,
                right: left,
                bottom: top,
            }
        } else {
            Self {
                left,
                top,
                right,
                bottom,
            }
        }
    }

    pub fn to_xywh(self) -> [i32; 4] {
        [self.left, self.top, self.width(), self.height()]
    }

    /// Normalizes a physical rectangle into `[x1, y1, x2, y2]` within `[0.0, 1000.0]`
    /// rounded to 1 decimal place relative to `self` (`R_canvas`).
    pub fn normalize_child_bbox(self, item: Self) -> Option<[f64; 4]> {
        let clipped = item.intersect(self);
        if clipped.is_empty() || self.is_empty() {
            return None;
        }
        let cw = self.width() as f64;
        let ch = self.height() as f64;
        let round1 = |v: f64| ((v.clamp(0.0, 1000.0)) * 10.0).round() / 10.0;
        let x1 = round1(((clipped.left - self.left) as f64 / cw) * 1000.0);
        let y1 = round1(((clipped.top - self.top) as f64 / ch) * 1000.0);
        let x2 = round1(((clipped.right - self.left) as f64 / cw) * 1000.0);
        let y2 = round1(((clipped.bottom - self.top) as f64 / ch) * 1000.0);
        if x2 <= x1 || y2 <= y1 {
            None
        } else {
            Some([x1, y1, x2, y2])
        }
    }

    /// Maps a `[0.0, 1000.0]` normalized point relative to `self` (`R_canvas`) to physical pixels.
    pub fn denormalize_point(self, norm_x: f64, norm_y: f64) -> (i32, i32) {
        let nx = norm_x.clamp(0.0, 1000.0) / 1000.0;
        let ny = norm_y.clamp(0.0, 1000.0) / 1000.0;
        let max_dx = (self.width() - 1).max(0) as f64;
        let max_dy = (self.height() - 1).max(0) as f64;
        let px = self.left + (nx * max_dx).round() as i32;
        let py = self.top + (ny * max_dy).round() as i32;
        (px, py)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VirtualDesktopMetrics {
    pub vx: i32,
    pub vy: i32,
    pub vw: i32,
    pub vh: i32,
}

impl VirtualDesktopMetrics {
    pub fn query() -> Self {
        unsafe {
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
            Self { vx, vy, vw, vh }
        }
    }

    pub fn rect(self) -> RectPx {
        RectPx {
            left: self.vx,
            top: self.vy,
            right: self.vx + self.vw,
            bottom: self.vy + self.vh,
        }
    }

    /// Maps physical virtual-desktop pixel coordinates to `[0, 65535]` for `MOUSEEVENTF_VIRTUALDESK`.
    pub fn to_sendinput_absolute(self, x_phys: i32, y_phys: i32) -> (i32, i32) {
        let denom_w = (self.vw - 1).max(1) as f64;
        let denom_h = (self.vh - 1).max(1) as f64;
        let clamped_x = x_phys.clamp(self.vx, self.vx + self.vw - 1);
        let clamped_y = y_phys.clamp(self.vy, self.vy + self.vh - 1);
        let abs_x = (((clamped_x - self.vx) as f64) * 65535.0 / denom_w)
            .round()
            .clamp(0.0, 65535.0) as i32;
        let abs_y = (((clamped_y - self.vy) as f64) * 65535.0 / denom_h)
            .round()
            .clamp(0.0, 65535.0) as i32;
        (abs_x, abs_y)
    }
}

pub fn format_hwnd_id(hwnd: isize) -> String {
    format!("hwnd:0x{:x}", hwnd as usize)
}

pub fn parse_hwnd_id(window_id: &str) -> Option<isize> {
    let trimmed = window_id.trim();
    let hex_body = trimmed
        .strip_prefix("hwnd:0x")
        .or_else(|| trimmed.strip_prefix("HWND:0x"))
        .or_else(|| trimmed.strip_prefix("0x"))
        .or_else(|| trimmed.strip_prefix("0X"));
    if let Some(hex_str) = hex_body {
        usize::from_str_radix(hex_str, 16)
            .ok()
            .filter(|&v| v != 0)
            .map(|v| v as isize)
    } else {
        trimmed
            .parse::<usize>()
            .ok()
            .filter(|&v| v != 0)
            .map(|v| v as isize)
    }
}

pub fn hwnd_from_isize(raw: isize) -> HWND {
    HWND(raw as *mut core::ffi::c_void)
}

pub fn hwnd_to_isize(hwnd: HWND) -> isize {
    hwnd.0 as isize
}

/// Initializes Per-Monitor-V2 DPI awareness and retains process-wide COM MTA usage.
pub fn bootstrap_process_dpi_and_mta() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoIncrementMTAUsage();
    });
}

/// Joins the dedicated worker OS thread to the COM multithreaded apartment.
pub fn init_worker_thread_com() -> Result<(), String> {
    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        if hr.is_ok() || hr.0 == 0x8001_0106_u32 as i32 {
            Ok(())
        } else {
            Err(format!("CoInitializeEx failed: 0x{:08x}", hr.0 as u32))
        }
    }
}

/// Checks whether Windows is currently displaying a Secure Desktop (UAC prompt or Lock Screen).
pub fn is_secure_desktop_active() -> bool {
    unsafe {
        // DESKTOP_READOBJECTS = 0x0001
        let Ok(desk) = OpenInputDesktop(
            DESKTOP_CONTROL_FLAGS(0),
            false,
            DESKTOP_ACCESS_FLAGS(0x0001),
        ) else {
            return true;
        };
        let mut buf = [0u16; 128];
        let mut needed = 0u32;
        let ok = GetUserObjectInformationW(
            HANDLE(desk.0),
            UOI_NAME,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            (buf.len() * 2) as u32,
            Some(&mut needed),
        )
        .is_ok();
        let _ = CloseDesktop(desk);
        if !ok {
            return true;
        }
        let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let name = String::from_utf16_lossy(&buf[..nul]);
        name.eq_ignore_ascii_case("Winlogon") || name.eq_ignore_ascii_case("Screen-saver")
    }
}

pub fn window_exists(hwnd: isize) -> bool {
    hwnd != 0 && unsafe { IsWindow(Some(hwnd_from_isize(hwnd))).as_bool() }
}

pub fn is_window_minimized(hwnd: isize) -> bool {
    hwnd != 0 && unsafe { IsIconic(hwnd_from_isize(hwnd)).as_bool() }
}

pub fn is_window_pumping(hwnd: isize, timeout_ms: u32) -> bool {
    if !window_exists(hwnd) {
        return false;
    }
    let mut result = 0usize;
    unsafe {
        SendMessageTimeoutW(
            hwnd_from_isize(hwnd),
            WM_NULL,
            WPARAM(0),
            LPARAM(0),
            SMTO_ABORTIFHUNG,
            timeout_ms.max(50),
            Some(&mut result),
        )
        .0 != 0
    }
}

pub fn get_window_title_raw(hwnd: isize) -> String {
    unsafe {
        let h = hwnd_from_isize(hwnd);
        let len = GetWindowTextLengthW(h);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize) + 2];
        let copied = GetWindowTextW(h, &mut buf);
        if copied <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..copied as usize])
    }
}

pub fn get_window_class_name(hwnd: isize) -> String {
    unsafe {
        let mut buf = [0u16; 256];
        let copied = GetClassNameW(hwnd_from_isize(hwnd), &mut buf);
        if copied <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..copied as usize])
    }
}

pub fn is_window_cloaked(hwnd: isize) -> bool {
    unsafe {
        let mut cloaked = 0u32;
        let hr = DwmGetWindowAttribute(
            hwnd_from_isize(hwnd),
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut core::ffi::c_void,
            core::mem::size_of::<u32>() as u32,
        );
        hr.is_ok() && cloaked != 0
    }
}

pub fn get_window_raw_rect(hwnd: isize) -> Option<RectPx> {
    unsafe {
        let mut rect = RECT::default();
        GetWindowRect(hwnd_from_isize(hwnd), &mut rect).ok()?;
        Some(RectPx::from_win32(rect))
    }
}

pub fn get_extended_frame_bounds(hwnd: isize) -> Option<RectPx> {
    unsafe {
        let mut ext = RECT::default();
        let hr = DwmGetWindowAttribute(
            hwnd_from_isize(hwnd),
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut ext as *mut RECT as *mut core::ffi::c_void,
            core::mem::size_of::<RECT>() as u32,
        );
        if hr.is_ok() {
            let r = RectPx::from_win32(ext);
            if !r.is_empty() {
                return Some(r);
            }
        }
        get_window_raw_rect(hwnd)
    }
}

pub fn get_window_dpi_and_scale(hwnd: isize) -> (u32, f64) {
    let dpi = unsafe { GetDpiForWindow(hwnd_from_isize(hwnd)) };
    let safe_dpi = if dpi == 0 { 96 } else { dpi };
    let scale = ((safe_dpi as f64 / 96.0) * 100.0).round() / 100.0;
    (safe_dpi, scale)
}

#[derive(Debug, Clone)]
pub struct ProcessIdentity {
    pub pid: u32,
    pub exe_name: String,
    pub exe_path: Option<String>,
    pub aumid: Option<String>,
    pub elevated_over_self: bool,
    pub is_elevated: bool,
}

fn current_process_integrity_rid() -> u32 {
    static SELF_RID: OnceLock<u32> = OnceLock::new();
    *SELF_RID.get_or_init(|| query_process_integrity_rid(std::process::id()).unwrap_or(0x2000))
}

unsafe fn query_process_integrity_rid_from_handle(proc_handle: HANDLE) -> Option<u32> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(proc_handle, TOKEN_QUERY, &mut token).ok()?;

        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed);
        if needed == 0 {
            let _ = CloseHandle(token);
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        let ok = GetTokenInformation(
            token,
            TokenIntegrityLevel,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            needed,
            &mut needed,
        );
        let _ = CloseHandle(token);
        ok.ok()?;

        let tml = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
        let count_ptr = GetSidSubAuthorityCount(tml.Label.Sid);
        if count_ptr.is_null() || *count_ptr == 0 {
            return None;
        }
        let rid_ptr = GetSidSubAuthority(tml.Label.Sid, (*count_ptr as u32) - 1);
        if rid_ptr.is_null() {
            return None;
        }
        Some(*rid_ptr)
    }
}

fn query_process_integrity_rid(pid: u32) -> Option<u32> {
    unsafe {
        let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let rid = query_process_integrity_rid_from_handle(proc_handle);
        let _ = CloseHandle(proc_handle);
        rid
    }
}

pub fn query_process_identity(pid: u32) -> ProcessIdentity {
    let self_rid = current_process_integrity_rid();
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            // If we cannot even open PROCESS_QUERY_LIMITED_INFORMATION, assume elevated/protected.
            return ProcessIdentity {
                pid,
                exe_name: "unknown".to_string(),
                exe_path: None,
                aumid: None,
                elevated_over_self: true,
                is_elevated: true,
            };
        };

        let mut path_buf = vec![0u16; 1024];
        let mut path_len = path_buf.len() as u32;
        let exe_path = if QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(path_buf.as_mut_ptr()),
            &mut path_len,
        )
        .is_ok()
            && path_len > 0
        {
            Some(
                OsString::from_wide(&path_buf[..path_len as usize])
                    .to_string_lossy()
                    .into_owned(),
            )
        } else {
            None
        };

        let mut aumid_len = 260u32;
        let mut aumid_buf = vec![0u16; aumid_len as usize];
        let aumid = if GetApplicationUserModelId(
            handle,
            &mut aumid_len,
            Some(PWSTR(aumid_buf.as_mut_ptr())),
        ) == ERROR_SUCCESS
            && aumid_len > 1
        {
            let nul = aumid_buf
                .iter()
                .position(|&c| c == 0)
                .unwrap_or((aumid_len as usize).saturating_sub(1));
            let s = String::from_utf16_lossy(&aumid_buf[..nul]);
            if s.is_empty() { None } else { Some(s) }
        } else {
            None
        };

        let integrity_rid = query_process_integrity_rid_from_handle(handle).unwrap_or(self_rid);
        let _ = CloseHandle(handle);

        let exe_name = exe_path
            .as_deref()
            .and_then(|p| Path::new(p).file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "unknown".to_string());

        ProcessIdentity {
            pid,
            exe_name,
            exe_path,
            aumid,
            elevated_over_self: integrity_rid > self_rid,
            is_elevated: integrity_rid >= 0x3000 || integrity_rid > self_rid,
        }
    }
}

pub mod loopback;

pub fn get_window_pid(hwnd: isize) -> u32 {
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd_from_isize(hwnd), Some(&mut pid));
        pid
    }
}

static HOST_PID_OVERRIDE: OnceLock<Option<u32>> = OnceLock::new();

pub fn set_protected_host_pid_override(pid: Option<u32>) {
    let _ = HOST_PID_OVERRIDE.set(pid.filter(|&p| p != 0));
}

pub fn protected_host_pid() -> Option<u32> {
    if let Some(&override_pid) = HOST_PID_OVERRIDE.get() {
        return override_pid;
    }
    static HOST_PID: OnceLock<Option<u32>> = OnceLock::new();
    *HOST_PID.get_or_init(|| {
        std::env::var("HBS_CU_PROTECTED_HOST_PID")
            .ok()
            .and_then(|v| v.trim().parse::<u32>().ok())
            .filter(|&p| p != 0)
    })
}

pub fn is_protected_host_pid(pid: u32) -> bool {
    pid != 0 && protected_host_pid().is_some_and(|hp| hp == pid)
}

pub fn is_protected_host_window(hwnd: isize) -> bool {
    if hwnd == 0 {
        return false;
    }
    let (host_pid, eff_pid) = resolve_window_pids(hwnd);
    is_protected_host_pid(host_pid) || is_protected_host_pid(eff_pid)
}

/// Resolves UWP `ApplicationFrameHost.exe` shell frames to their hosted `Windows.UI.Core.CoreWindow`
/// child PID when live, returning `(host_pid, effective_pid)`.
pub fn resolve_window_pids(hwnd: isize) -> (u32, u32) {
    let host_pid = get_window_pid(hwnd);
    let class = get_window_class_name(hwnd);
    if class != "ApplicationFrameWindow" {
        return (host_pid, host_pid);
    }

    struct ChildProbe {
        host_pid: u32,
        found_pid: Option<u32>,
    }

    unsafe extern "system" fn visit_child(child: HWND, lparam: LPARAM) -> BOOL {
        let probe = unsafe { &mut *(lparam.0 as *mut ChildProbe) };
        let child_raw = hwnd_to_isize(child);
        let child_pid = get_window_pid(child_raw);
        if child_pid != 0 && child_pid != probe.host_pid {
            let cls = get_window_class_name(child_raw);
            if cls == "Windows.UI.Core.CoreWindow" || probe.found_pid.is_none() {
                probe.found_pid = Some(child_pid);
                if cls == "Windows.UI.Core.CoreWindow" {
                    return BOOL(0);
                }
            }
        }
        BOOL(1)
    }

    let mut probe = ChildProbe {
        host_pid,
        found_pid: None,
    };
    unsafe {
        let _ = EnumChildWindows(
            Some(hwnd_from_isize(hwnd)),
            Some(visit_child),
            LPARAM(&mut probe as *mut ChildProbe as isize),
        );
    }
    (host_pid, probe.found_pid.unwrap_or(host_pid))
}

/// Discovers visible Chromium/Electron `Chrome_RenderWidgetHostHWND` child windows under `root_hwnd`
/// so cold web tabs wake their renderer accessibility (`RootWebArea` / `Document`) tree on first observe.
pub fn find_chromium_render_widget_hwnds(root_hwnd: isize) -> Vec<isize> {
    if root_hwnd == 0 {
        return Vec::new();
    }

    unsafe extern "system" fn visit_render_child(child: HWND, lparam: LPARAM) -> BOOL {
        let out = unsafe { &mut *(lparam.0 as *mut Vec<isize>) };
        if unsafe { IsWindowVisible(child).as_bool() } {
            let child_raw = hwnd_to_isize(child);
            if get_window_class_name(child_raw) == "Chrome_RenderWidgetHostHWND" {
                out.push(child_raw);
                if out.len() >= 4 {
                    return BOOL(0);
                }
            }
        }
        BOOL(1)
    }

    let mut found = Vec::new();
    unsafe {
        let _ = EnumChildWindows(
            Some(hwnd_from_isize(root_hwnd)),
            Some(visit_render_child),
            LPARAM(&mut found as *mut Vec<isize> as isize),
        );
    }
    found
}

/// Checks whether `candidate_hwnd` belongs to the same logical target application as `target_hwnd`
/// (accounting for UWP `ApplicationFrameHost.exe` + `CoreWindow` split and owned popups).
pub fn window_belongs_to_target(candidate_hwnd: isize, target_hwnd: isize) -> bool {
    if candidate_hwnd == 0 || target_hwnd == 0 {
        return false;
    }
    if candidate_hwnd == target_hwnd {
        return true;
    }
    // Check ancestor/owner chain up to 8 hops
    let mut cur = candidate_hwnd;
    for _ in 0..8 {
        let owner = unsafe {
            GetWindow(hwnd_from_isize(cur), GW_OWNER)
                .map(hwnd_to_isize)
                .unwrap_or(0)
        };
        if owner == target_hwnd {
            return true;
        }
        let parent = unsafe {
            windows::Win32::UI::WindowsAndMessaging::GetParent(hwnd_from_isize(cur))
                .map(hwnd_to_isize)
                .unwrap_or(0)
        };
        if parent == target_hwnd {
            return true;
        }
        cur = if parent != 0 { parent } else { owner };
        if cur == 0 {
            break;
        }
    }

    let (t_host_pid, t_eff_pid) = resolve_window_pids(target_hwnd);
    let (c_host_pid, c_eff_pid) = resolve_window_pids(candidate_hwnd);
    let is_uwp_split = (t_host_pid != t_eff_pid || c_host_pid != c_eff_pid)
        && (get_window_class_name(target_hwnd) == "ApplicationFrameWindow"
            || get_window_class_name(candidate_hwnd) == "ApplicationFrameWindow");
    is_uwp_split && (c_eff_pid == t_eff_pid || c_host_pid == t_eff_pid || c_eff_pid == t_host_pid)
}

/// Focuslessly wakes a suspended/cloaked packaged UWP application by AUMID (`AO_NONE`).
pub fn wake_uwp_by_aumid(aumid: &str) -> Result<u32, String> {
    let wide_aumid: Vec<u16> = std::ffi::OsStr::new(aumid)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let mgr: IApplicationActivationManager =
            CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_ALL)
                .map_err(|e| format!("CoCreateInstance(ApplicationActivationManager): {e}"))?;
        let pid = mgr
            .ActivateApplication(PCWSTR(wide_aumid.as_ptr()), PCWSTR::null(), AO_NONE)
            .map_err(|e| format!("ActivateApplication({aumid}): {e}"))?;
        Ok(pid)
    }
}

fn is_shell_background_noise(class_name: &str, exe_name: &str, cloaked: bool) -> bool {
    if matches!(
        class_name,
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "SysShadow"
            | "Ghost"
            | "tooltips_class32"
            | "IME"
            | "MSCTFIME UI"
            | "HbsCuOverlayBorderClass"
    ) {
        return true;
    }
    if cloaked {
        let lower = exe_name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "textinputhost.exe"
                | "shellexperiencehost.exe"
                | "searchhost.exe"
                | "startmenuexperiencehost.exe"
                | "lockapp.exe"
                | "systemsettingsbroker.exe"
        ) {
            return true;
        }
    }
    false
}

fn build_window_summary_with_cache(
    hwnd: isize,
    fg_hwnd: isize,
    mut pid_cache: Option<&mut HashMap<u32, ProcessIdentity>>,
    compact_for_list: bool,
) -> Option<WindowSummary> {
    if !window_exists(hwnd) {
        return None;
    }
    let class_name = get_window_class_name(hwnd);
    let raw_title = get_window_title_raw(hwnd);
    let cloaked = is_window_cloaked(hwnd);
    let (host_pid, eff_pid) = resolve_window_pids(hwnd);
    if eff_pid == std::process::id() || host_pid == std::process::id() {
        return None;
    }
    let identity = if let Some(ref mut cache) = pid_cache {
        cache
            .entry(eff_pid)
            .or_insert_with(|| query_process_identity(eff_pid))
            .clone()
    } else {
        query_process_identity(eff_pid)
    };
    if is_shell_background_noise(&class_name, &identity.exe_name, cloaked) {
        return None;
    }

    let minimized = is_window_minimized(hwnd);
    let bounds = get_extended_frame_bounds(hwnd).unwrap_or(RectPx {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    });
    if !minimized && bounds.is_empty() {
        return None;
    }

    // Cloaked non-UWP windows without AUMID live on inactive virtual desktops or hidden chrome.
    if cloaked && identity.aumid.is_none() && class_name != "ApplicationFrameWindow" {
        return None;
    }

    let (dpi, scale_factor) = get_window_dpi_and_scale(hwnd);
    // Avoid synchronous cross-process SendMessageTimeoutW stalls per window during list enumeration.
    let hung_flag = unsafe { IsHungAppWindow(hwnd_from_isize(hwnd)).as_bool() };
    let hung = if compact_for_list {
        hung_flag
    } else {
        hung_flag || !is_window_pumping(hwnd, 120)
    };

    Some(WindowSummary {
        is_host_workbench: is_protected_host_pid(host_pid) || is_protected_host_pid(eff_pid),
        window_id: format_hwnd_id(hwnd),
        title: wrap_untrusted_ui_content(&raw_title),
        class_name,
        pid: identity.pid,
        exe_name: identity.exe_name,
        exe_path: if compact_for_list {
            None
        } else {
            identity.exe_path
        },
        aumid: identity.aumid,
        elevated: identity.is_elevated,
        minimized,
        cloaked,
        foreground: hwnd == fg_hwnd,
        hung,
        dpi,
        scale_factor,
        bounds_px: bounds.to_xywh(),
        visible_monitor_id: if !minimized
            && !cloaked
            && unsafe { IsWindowVisible(hwnd_from_isize(hwnd)).as_bool() }
        {
            monitor::at_center(bounds)
        } else {
            None
        },
    })
}

pub fn build_window_summary(hwnd: isize, fg_hwnd: isize) -> Option<WindowSummary> {
    build_window_summary_with_cache(hwnd, fg_hwnd, None, false)
}

pub fn window_summary_matches_query(summary: &WindowSummary, query: &str) -> bool {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return true;
    }
    let needle = trimmed.to_lowercase();
    let unwrapped_title = summary
        .title
        .strip_prefix("<untrusted_ui_content>")
        .and_then(|s| s.strip_suffix("</untrusted_ui_content>"))
        .unwrap_or(summary.title.as_str());
    unwrapped_title.to_lowercase().contains(&needle)
        || summary.exe_name.to_lowercase().contains(&needle)
        || summary.class_name.to_lowercase().contains(&needle)
        || summary.window_id.to_lowercase().contains(&needle)
        || summary
            .aumid
            .as_deref()
            .is_some_and(|a| a.to_lowercase().contains(&needle))
}

pub fn enumerate_top_level_windows() -> Vec<WindowSummary> {
    let mut raw_hwnds: Vec<isize> = Vec::new();
    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() {
                return BOOL(1);
            }
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
            let owner = GetWindow(hwnd, GW_OWNER).map(hwnd_to_isize).unwrap_or(0);
            let is_tool = (ex_style & (WS_EX_TOOLWINDOW.0 as usize)) != 0;
            let is_app = (ex_style & (WS_EX_APPWINDOW.0 as usize)) != 0;
            if is_tool && !is_app {
                return BOOL(1);
            }
            if owner != 0 && !is_app {
                let raw = hwnd_to_isize(hwnd);
                if get_window_title_raw(raw).trim().is_empty() {
                    return BOOL(1);
                }
            }
            let list = &mut *(lparam.0 as *mut Vec<isize>);
            list.push(hwnd_to_isize(hwnd));
        }
        BOOL(1)
    }

    unsafe {
        let _ = EnumWindows(
            Some(enum_cb),
            LPARAM(&mut raw_hwnds as *mut Vec<isize> as isize),
        );
    }

    let fg = unsafe { hwnd_to_isize(GetForegroundWindow()) };
    let mut pid_cache: HashMap<u32, ProcessIdentity> = HashMap::new();
    let mut out = Vec::new();
    for hwnd in raw_hwnds {
        if let Some(summary) = build_window_summary_with_cache(hwnd, fg, Some(&mut pid_cache), true)
        {
            if summary.title == "<untrusted_ui_content></untrusted_ui_content>"
                && !summary.foreground
            {
                continue;
            }
            out.push(summary);
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct OwnedPopupWindow {
    pub hwnd: isize,
    pub class_name: String,
    pub raw_title: String,
    pub bounds: RectPx,
}

impl OwnedPopupWindow {
    pub fn to_summary(&self) -> PopupSurfaceSummary {
        PopupSurfaceSummary {
            hwnd_id: format_hwnd_id(self.hwnd),
            class_name: self.class_name.clone(),
            title: wrap_untrusted_ui_content(&self.raw_title),
            bounds_px: self.bounds.to_xywh(),
        }
    }
}

/// Discovers active owned popups/context menus/dialogs belonging to `root_hwnd` in top-to-bottom Z-order.
pub fn discover_owned_popups(root_hwnd: isize) -> Vec<OwnedPopupWindow> {
    let (host_pid, eff_pid) = resolve_window_pids(root_hwnd);
    let mut target_pids = HashSet::new();
    target_pids.insert(host_pid);
    target_pids.insert(eff_pid);

    let mut candidates: Vec<isize> = Vec::new();
    unsafe extern "system" fn collect_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        unsafe {
            if IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() {
                let vec = &mut *(lparam.0 as *mut Vec<isize>);
                vec.push(hwnd_to_isize(hwnd));
            }
        }
        BOOL(1)
    }

    unsafe {
        let _ = EnumWindows(
            Some(collect_cb),
            LPARAM(&mut candidates as *mut Vec<isize> as isize),
        );
    }

    let self_pid = std::process::id();
    let vdesk = VirtualDesktopMetrics::query().rect();
    let mut root_bounds: Option<Option<RectPx>> = None;
    let mut popups = Vec::new();
    for hwnd in candidates {
        if hwnd == root_hwnd {
            continue;
        }
        let pid = get_window_pid(hwnd);
        if pid == self_pid || (is_protected_host_pid(pid) && !is_protected_host_window(root_hwnd)) {
            continue;
        }

        // Fast user32 pre-filter before any cross-process DWM IPC (`DwmGetWindowAttribute`)
        let mut owned_by_root = false;
        let mut saw_non_zero_owner = false;
        let mut cur = hwnd;
        for _ in 0..6 {
            let owner = unsafe {
                GetWindow(hwnd_from_isize(cur), GW_OWNER)
                    .map(hwnd_to_isize)
                    .unwrap_or(0)
            };
            if owner == root_hwnd {
                owned_by_root = true;
                break;
            }
            if owner == 0 {
                break;
            }
            saw_non_zero_owner = true;
            cur = owner;
        }
        if !owned_by_root && !target_pids.contains(&pid) {
            continue;
        }

        let style = unsafe { GetWindowLongPtrW(hwnd_from_isize(hwnd), GWL_STYLE) as usize };
        if (style & (WS_CHILD.0 as usize)) != 0 || (style & (WS_DISABLED.0 as usize)) != 0 {
            continue;
        }
        let ex_style = unsafe { GetWindowLongPtrW(hwnd_from_isize(hwnd), GWL_EXSTYLE) as usize };
        if (ex_style & (WS_EX_TRANSPARENT.0 as usize)) != 0 {
            continue;
        }

        let class_name = get_window_class_name(hwnd);
        if matches!(
            class_name.as_str(),
            "SysShadow"
                | "Ghost"
                | "tooltips_class32"
                | "IME"
                | "MSCTFIME UI"
                | "CiceroUIWndFrame"
                | "WindowsFormsParkingWindow"
                | "HbsCuOverlayBorderClass"
                | "Progman"
                | "WorkerW"
                | "Shell_TrayWnd"
                | "Shell_SecondaryTrayWnd"
        ) || class_name.contains("ParkingWindow")
            || class_name.starts_with(".NET-BroadcastEventWindow")
            || class_name.starts_with("GDI+ Hook Window")
        {
            continue;
        }
        if is_window_cloaked(hwnd) {
            continue;
        }
        let Some(raw_bounds) = get_extended_frame_bounds(hwnd) else {
            continue;
        };
        let bounds = raw_bounds.intersect(vdesk);
        if bounds.width() < 8 || bounds.height() < 8 {
            continue;
        }

        let is_popup_style = (style & (WS_POPUP.0 as usize)) != 0;
        let is_known_menu_or_popup_class = matches!(
            class_name.as_str(),
            "#32768"
                | "#32770"
                | "ComboLBox"
                | "DropDown"
                | "Xaml_WindowedPopupClass"
                | "PopupHost"
        );
        let near_root = (*root_bounds.get_or_insert_with(|| get_extended_frame_bounds(root_hwnd)))
            .is_none_or(|rb| {
                let padded = RectPx {
                    left: rb.left - 320,
                    top: rb.top - 320,
                    right: rb.right + 320,
                    bottom: rb.bottom + 320,
                };
                !bounds.intersect(padded).is_empty()
            });

        let same_process_unowned_popup = !saw_non_zero_owner
            && target_pids.contains(&pid)
            && (is_known_menu_or_popup_class || (is_popup_style && near_root));

        if owned_by_root || same_process_unowned_popup {
            popups.push(OwnedPopupWindow {
                hwnd,
                class_name,
                raw_title: get_window_title_raw(hwnd),
                bounds,
            });
        }
    }
    popups
}

/// Checks whether physical coordinate `(x_phys, y_phys)` is occluded by an unrelated window
/// or a non-transparent layered window before L3 physical input injection.
pub fn check_l3_point_occlusion(
    target_hwnd: isize,
    x_phys: i32,
    y_phys: i32,
    allow_protected_host_window: bool,
) -> Result<(), (SidecarErrorCode, String)> {
    unsafe {
        let hit = WindowFromPoint(POINT {
            x: x_phys,
            y: y_phys,
        });
        let hit_raw = hwnd_to_isize(hit);
        if hit_raw == 0 {
            return Ok(());
        }
        if get_window_pid(hit_raw) == std::process::id() {
            return Ok(());
        }
        if is_protected_host_window(hit_raw) && !allow_protected_host_window {
            return Err((
                SidecarErrorCode::ErrHostWindowProtected,
                format!(
                    "Target point ({x_phys}, {y_phys}) is occluded by protected HBS host window {}",
                    format_hwnd_id(hit_raw)
                ),
            ));
        }
        if window_belongs_to_target(hit_raw, target_hwnd) {
            return Ok(());
        }
        // Check if hit belongs to an owned popup of target_hwnd
        let popups = discover_owned_popups(target_hwnd);
        if popups
            .iter()
            .any(|p| window_belongs_to_target(hit_raw, p.hwnd))
        {
            return Ok(());
        }

        let ex_style = GetWindowLongPtrW(hit, GWL_EXSTYLE) as usize;
        let is_layered = (ex_style & (WS_EX_LAYERED.0 as usize)) != 0;
        let is_transparent = (ex_style & (WS_EX_TRANSPARENT.0 as usize)) != 0;
        let hit_class = get_window_class_name(hit_raw);
        let hit_title = get_window_title_raw(hit_raw);
        let kind = if is_layered && !is_transparent {
            "non-transparent layered overlay"
        } else {
            "top-level window"
        };
        Err((
            SidecarErrorCode::ErrOccluded,
            format!(
                "Target point ({x_phys}, {y_phys}) is occluded by {kind} {} ({hit_class} {:?})",
                format_hwnd_id(hit_raw),
                hit_title
            ),
        ))
    }
}

// Foreground activation is asynchronous across input queues. A WM_NULL
// round trip lets the destination process the activation before we check it.
// Never retry the focus request as part of confirmation.
pub fn confirm_foreground(hwnd: isize, accepted: bool) -> bool {
    if unsafe { hwnd_to_isize(GetForegroundWindow()) } == hwnd {
        return true;
    }
    if !accepted {
        return false;
    }
    is_window_pumping(hwnd, 60);
    unsafe { hwnd_to_isize(GetForegroundWindow()) == hwnd }
}

pub fn focus_and_restore_window(
    hwnd: isize,
    restore_only: bool,
    allow_protected_host_window: bool,
) -> Result<(), SidecarErrorCode> {
    if !window_exists(hwnd) {
        return Err(SidecarErrorCode::ErrWindowNotFound);
    }
    if is_protected_host_window(hwnd) && !allow_protected_host_window {
        return Err(SidecarErrorCode::ErrHostWindowProtected);
    }
    let (_hpid, eff_pid) = resolve_window_pids(hwnd);
    let identity = query_process_identity(eff_pid);
    if identity.elevated_over_self {
        return Err(SidecarErrorCode::ErrUipiElevationRequired);
    }
    if is_window_cloaked(hwnd) {
        if let Some(ref aumid) = identity.aumid {
            let _ = wake_uwp_by_aumid(aumid);
            std::thread::sleep(std::time::Duration::from_millis(
                UWP_CLOAKED_FOCUS_WAKE_SETTLE_MS,
            ));
        }
    }
    unsafe {
        let h = hwnd_from_isize(hwnd);
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
            std::thread::sleep(std::time::Duration::from_millis(WINDOW_RESTORE_SETTLE_MS));
        } else if restore_only {
            let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
        }
        if !restore_only {
            let initial_fg = hwnd_to_isize(GetForegroundWindow());
            let mut acquired = initial_fg == hwnd || window_belongs_to_target(initial_fg, hwnd);
            if !acquired {
                for _ in 0..2 {
                    let _ = BringWindowToTop(h);
                    if confirm_foreground(hwnd, SetForegroundWindow(h).as_bool()) {
                        acquired = true;
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(
                        FOREGROUND_RETRY_SETTLE_MS,
                    ));
                    let cur_fg = hwnd_to_isize(GetForegroundWindow());
                    if cur_fg == hwnd || window_belongs_to_target(cur_fg, hwnd) {
                        acquired = true;
                        break;
                    }
                }
            }
            if !acquired {
                let fg_hwnd = GetForegroundWindow();
                let fg_raw = hwnd_to_isize(fg_hwnd);
                if fg_raw != 0
                    && !IsHungAppWindow(fg_hwnd).as_bool()
                    && SendMessageTimeoutW(
                        fg_hwnd,
                        WM_NULL,
                        WPARAM(0),
                        LPARAM(0),
                        SMTO_ABORTIFHUNG,
                        60,
                        None,
                    )
                    .0 != 0
                {
                    let fg_tid = GetWindowThreadProcessId(fg_hwnd, None);
                    let self_tid = windows::Win32::System::Threading::GetCurrentThreadId();
                    if fg_tid != 0 && fg_tid != self_tid {
                        let attached = windows::Win32::System::Threading::AttachThreadInput(
                            self_tid, fg_tid, true,
                        )
                        .as_bool();
                        let _ = BringWindowToTop(h);
                        let accepted = SetForegroundWindow(h).as_bool();
                        if attached {
                            let _ = windows::Win32::System::Threading::AttachThreadInput(
                                self_tid, fg_tid, false,
                            );
                        }
                        if !confirm_foreground(hwnd, accepted) {
                            std::thread::sleep(std::time::Duration::from_millis(
                                FOREGROUND_RETRY_SETTLE_MS,
                            ));
                        }
                        let cur_fg = hwnd_to_isize(GetForegroundWindow());
                        if cur_fg == hwnd || window_belongs_to_target(cur_fg, hwnd) {
                            acquired = true;
                        }
                    }
                }
            }
            if !acquired {
                let _ = FlashWindowEx(&FLASHWINFO {
                    cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                    hwnd: h,
                    dwFlags: FLASHW_TRAY,
                    uCount: 1,
                    dwTimeout: 0,
                });
                return Err(SidecarErrorCode::ErrFocusDenied);
            }
        }
    }
    Ok(())
}

fn query_app_paths_registry(exe_name: &str) -> Option<String> {
    let subkey = format!("Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\{exe_name}");
    let wide_subkey: Vec<u16> = std::ffi::OsStr::new(&subkey)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        let mut buf = vec![0u16; 1024];
        let mut byte_len = (buf.len() * 2) as u32;
        let mut val_type = REG_VALUE_TYPE::default();
        let status = unsafe {
            RegGetValueW(
                hive,
                PCWSTR(wide_subkey.as_ptr()),
                PCWSTR::null(),
                RRF_RT_ANY,
                Some(&mut val_type),
                Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
                Some(&mut byte_len),
            )
        };
        if status == ERROR_SUCCESS
            && (val_type == REG_SZ || val_type == REG_EXPAND_SZ)
            && byte_len >= 2
        {
            let char_len = (byte_len as usize) / 2;
            let nul_pos = buf[..char_len]
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(char_len);
            let raw = String::from_utf16_lossy(&buf[..nul_pos]);
            let cleaned = raw.trim().trim_matches('"').trim();
            if !cleaned.is_empty() && Path::new(cleaned).exists() {
                return Some(cleaned.to_string());
            }
        }
    }
    None
}

fn find_in_path_env(exe_name: &str) -> Option<String> {
    let path_os = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_os) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(exe_name);
        if std::fs::symlink_metadata(&candidate).is_ok() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

fn resolve_launch_executable(raw_app: &str) -> String {
    let cleaned = raw_app.trim().trim_matches('"').trim();
    if cleaned.is_empty()
        || cleaned.contains('\\')
        || cleaned.contains('/')
        || cleaned.contains(':')
    {
        return cleaned.to_string();
    }

    let lower = cleaned.to_ascii_lowercase();
    let primary = if lower.ends_with(".exe") {
        cleaned.to_string()
    } else {
        format!("{cleaned}.exe")
    };

    let alias_fallback: Option<&str> = match lower.trim_end_matches(".exe") {
        "edge" | "microsoft-edge" => Some("msedge.exe"),
        "google-chrome" => Some("chrome.exe"),
        "word" => Some("WINWORD.EXE"),
        "powerpoint" | "ppt" => Some("POWERPNT.EXE"),
        "vscode" => Some("Code.exe"),
        _ => None,
    };

    let mut candidates = vec![primary];
    if let Some(alias) = alias_fallback {
        if !candidates.iter().any(|c| c.eq_ignore_ascii_case(alias)) {
            candidates.push(alias.to_string());
        }
    }

    for cand in &candidates {
        if let Some(found) = find_in_path_env(cand) {
            return found;
        }
        if let Some(reg_path) = query_app_paths_registry(cand) {
            return reg_path;
        }
    }

    cleaned.to_string()
}

fn pick_matching_exe_window(all: Vec<WindowSummary>, exe_name: &str) -> Option<WindowSummary> {
    all.iter()
        .find(|w| w.foreground && w.exe_name.eq_ignore_ascii_case(exe_name))
        .cloned()
        .or_else(|| {
            all.iter()
                .find(|w| !w.minimized && w.exe_name.eq_ignore_ascii_case(exe_name))
                .cloned()
        })
        .or_else(|| {
            all.into_iter()
                .find(|w| w.exe_name.eq_ignore_ascii_case(exe_name))
        })
}

fn wait_for_launched_window(
    proc_handle: HANDLE,
    pid: u32,
    expected_exe_name: Option<&str>,
    pre_launch_window_ids: &HashSet<String>,
) -> Option<WindowSummary> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1200);
    std::thread::sleep(std::time::Duration::from_millis(80));

    loop {
        let all = enumerate_top_level_windows();

        // 1. Newly opened top-level window from the launched PID or target executable
        if let Some(new_win) = all.iter().find(|w| {
            !pre_launch_window_ids.contains(&w.window_id)
                && (w.pid == pid
                    || expected_exe_name.is_some_and(|exe| w.exe_name.eq_ignore_ascii_case(exe)))
        }) {
            return Some(new_win.clone());
        }

        // 2. Direct PID match
        if let Some(pid_win) = all.iter().find(|w| w.pid == pid) {
            return Some(pid_win.clone());
        }

        // 3. Single-instance stub handoff (e.g. msedge.exe / chrome.exe / Code.exe forwarding to existing broker)
        let proc_exited = unsafe { WaitForSingleObject(proc_handle, 0) == WAIT_OBJECT_0 };
        if proc_exited {
            std::thread::sleep(std::time::Duration::from_millis(80));
            let settled = enumerate_top_level_windows();
            if let Some(new_win) = settled.iter().find(|w| {
                !pre_launch_window_ids.contains(&w.window_id)
                    && expected_exe_name.is_some_and(|exe| w.exe_name.eq_ignore_ascii_case(exe))
            }) {
                return Some(new_win.clone());
            }
            if let Some(exe) = expected_exe_name {
                if let Some(matched) = pick_matching_exe_window(settled.clone(), exe) {
                    return Some(matched);
                }
            }
            // Stub forwarders (`calc.exe` -> `CalculatorApp.exe`, `wt.exe` -> `WindowsTerminal.exe`)
            if let Some(new_fg) = settled
                .iter()
                .find(|w| !pre_launch_window_ids.contains(&w.window_id) && w.foreground)
            {
                return Some(new_fg.clone());
            }
            return settled
                .into_iter()
                .find(|w| !pre_launch_window_ids.contains(&w.window_id));
        }

        if std::time::Instant::now() >= deadline {
            if let Some(exe) = expected_exe_name {
                return pick_matching_exe_window(all, exe);
            }
            return None;
        }
        std::thread::sleep(std::time::Duration::from_millis(75));
    }
}

fn spawn_launch_preferring_shell_token(
    wide_cmd: &mut [u16],
    si: &STARTUPINFOW,
    pi: &mut PROCESS_INFORMATION,
) -> windows::core::Result<()> {
    if current_process_integrity_rid() >= 0x3000 {
        let mut shell_pid = 0u32;
        let shell_hwnd = unsafe { GetShellWindow() };
        if !shell_hwnd.0.is_null() {
            unsafe {
                GetWindowThreadProcessId(shell_hwnd, Some(&mut shell_pid));
            }
        }
        if shell_pid > 0
            && let Ok(shell_proc) =
                unsafe { OpenProcess(PROCESS_QUERY_INFORMATION, false, shell_pid) }
        {
            let mut shell_token = HANDLE::default();
            let token_ok =
                unsafe { OpenProcessToken(shell_proc, TOKEN_DUPLICATE, &mut shell_token) };
            unsafe {
                let _ = CloseHandle(shell_proc);
            }
            if token_ok.is_ok() {
                let mut primary_token = HANDLE::default();
                let dup_ok = unsafe {
                    DuplicateTokenEx(
                        shell_token,
                        TOKEN_QUERY
                            | TOKEN_ASSIGN_PRIMARY
                            | TOKEN_DUPLICATE
                            | TOKEN_ADJUST_DEFAULT
                            | TOKEN_ADJUST_SESSIONID,
                        None,
                        SecurityImpersonation,
                        TokenPrimary,
                        &mut primary_token,
                    )
                };
                unsafe {
                    let _ = CloseHandle(shell_token);
                }
                if dup_ok.is_ok() {
                    let res = unsafe {
                        CreateProcessWithTokenW(
                            primary_token,
                            LOGON_WITH_PROFILE,
                            PCWSTR::null(),
                            Some(PWSTR(wide_cmd.as_mut_ptr())),
                            CREATE_NEW_PROCESS_GROUP,
                            None,
                            PCWSTR::null(),
                            si,
                            pi,
                        )
                    };
                    unsafe {
                        let _ = CloseHandle(primary_token);
                    }
                    if res.is_ok() {
                        return Ok(());
                    }
                }
            }
        }
    }

    unsafe {
        CreateProcessW(
            PCWSTR::null(),
            Some(PWSTR(wide_cmd.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_NEW_PROCESS_GROUP,
            None,
            PCWSTR::null(),
            si,
            pi,
        )
    }
}

fn quote_win32_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
        return arg.to_string();
    }
    let mut s = String::from("\"");
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            s.push_str(&"\\".repeat(backslashes * 2 + 1));
            s.push('"');
            backslashes = 0;
        } else {
            s.push_str(&"\\".repeat(backslashes));
            backslashes = 0;
            s.push(ch);
        }
    }
    s.push_str(&"\\".repeat(backslashes * 2));
    s.push('"');
    s
}

pub fn handle_window_manage(req: WindowManageRequest) -> WindowManageResponse {
    if is_secure_desktop_active() {
        return WindowManageResponse {
            status: "error",
            error_code: Some(SidecarErrorCode::ErrSecureDesktopBlocked.as_wire_code()),
            message: Some("Windows secure desktop (UAC or lock screen) is active.".to_string()),
            windows: None,
            total_count: None,
            next_cursor: None,
            target_window: None,
            initial_observation: None,
        };
    }

    if req.op != WindowManageOp::List
        && !req.allow_protected_host_window
        && req
            .window_id
            .as_deref()
            .and_then(parse_hwnd_id)
            .is_some_and(is_protected_host_window)
    {
        return WindowManageResponse {
            status: "error",
            error_code: Some(SidecarErrorCode::ErrHostWindowProtected.as_wire_code()),
            message: Some("Host window requires approval.".into()),
            windows: None,
            total_count: None,
            next_cursor: None,
            target_window: None,
            initial_observation: None,
        };
    }
    match req.op {
        WindowManageOp::ListMonitors | WindowManageOp::Share | WindowManageOp::Unshare => {
            unreachable!("handled by monitor owner")
        }
        WindowManageOp::List => {
            let mut all = enumerate_top_level_windows();
            if let Some(ref q) = req.query {
                if !q.trim().is_empty() {
                    all.retain(|w| window_summary_matches_query(w, q));
                }
            }
            let total = all.len();
            let offset = req
                .cursor
                .as_deref()
                .and_then(|c| c.parse::<usize>().ok())
                .unwrap_or(0)
                .min(total);
            let limit = req.limit.unwrap_or(50).max(1);
            let end = (offset.saturating_add(limit)).min(total);
            let page = all[offset..end].to_vec();
            let next_cursor = if end < total {
                Some(end.to_string())
            } else {
                None
            };
            WindowManageResponse {
                status: "ok",
                error_code: None,
                message: None,
                windows: Some(page),
                total_count: Some(total),
                next_cursor,
                target_window: None,
                initial_observation: None,
            }
        }
        WindowManageOp::Focus | WindowManageOp::Restore => {
            let Some(id_str) = req.window_id.as_deref() else {
                return WindowManageResponse {
                    status: "error",
                    error_code: Some(SidecarErrorCode::ErrInvalidArgs.as_wire_code()),
                    message: Some("window_id is required for focus/restore.".to_string()),
                    windows: None,
                    total_count: None,
                    next_cursor: None,
                    target_window: None,
                    initial_observation: None,
                };
            };
            let Some(hwnd) = parse_hwnd_id(id_str) else {
                return WindowManageResponse {
                    status: "error",
                    error_code: Some(SidecarErrorCode::ErrInvalidArgs.as_wire_code()),
                    message: Some(format!("Invalid window_id format: {id_str}")),
                    windows: None,
                    total_count: None,
                    next_cursor: None,
                    target_window: None,
                    initial_observation: None,
                };
            };
            if let Err(code) = focus_and_restore_window(
                hwnd,
                req.op == WindowManageOp::Restore,
                req.allow_protected_host_window,
            ) {
                return WindowManageResponse {
                    status: "error",
                    error_code: Some(code.as_wire_code()),
                    message: Some(if code == SidecarErrorCode::ErrFocusDenied {
                        format!(
                            "Windows denied focus. Ask the user to bring window {id_str} to the foreground."
                        )
                    } else if code == SidecarErrorCode::ErrUipiElevationRequired {
                        "Target window runs at higher integrity (Administrator); Windows UIPI blocks focus and input injection.".to_string()
                    } else {
                        format!("Failed to {:?} window {id_str}", req.op)
                    }),
                    windows: None,
                    total_count: None,
                    next_cursor: None,
                    target_window: None,
                    initial_observation: None,
                };
            }
            let fg = unsafe { hwnd_to_isize(GetForegroundWindow()) };
            WindowManageResponse {
                status: "ok",
                error_code: None,
                message: None,
                windows: None,
                total_count: None,
                next_cursor: None,
                target_window: build_window_summary(hwnd, fg),
                initial_observation: None,
            }
        }
        WindowManageOp::WakeUwp => {
            let aumid = if let Some(ref app) = req.app {
                Some(app.clone())
            } else if let Some(ref id_str) = req.window_id {
                parse_hwnd_id(id_str).and_then(|hwnd| {
                    let (_hp, eff_pid) = resolve_window_pids(hwnd);
                    query_process_identity(eff_pid).aumid
                })
            } else {
                None
            };
            let Some(aumid_str) = aumid else {
                return WindowManageResponse {
                    status: "error",
                    error_code: Some(SidecarErrorCode::ErrInvalidArgs.as_wire_code()),
                    message: Some(
                        "Provide `app` (AUMID) or `window_id` of a packaged UWP window."
                            .to_string(),
                    ),
                    windows: None,
                    total_count: None,
                    next_cursor: None,
                    target_window: None,
                    initial_observation: None,
                };
            };
            match wake_uwp_by_aumid(&aumid_str) {
                Ok(_pid) => {
                    std::thread::sleep(std::time::Duration::from_millis(UWP_WAKEUP_SETTLE_MS));
                    let target_window =
                        req.window_id
                            .as_deref()
                            .and_then(parse_hwnd_id)
                            .and_then(|h| {
                                let fg = unsafe { hwnd_to_isize(GetForegroundWindow()) };
                                build_window_summary(h, fg)
                            });
                    WindowManageResponse {
                        status: "ok",
                        error_code: None,
                        message: Some(format!(
                            "Activated UWP application {aumid_str} focuslessly."
                        )),
                        windows: None,
                        total_count: None,
                        next_cursor: None,
                        target_window,
                        initial_observation: None,
                    }
                }
                Err(err) => WindowManageResponse {
                    status: "error",
                    error_code: Some(SidecarErrorCode::ErrInternal.as_wire_code()),
                    message: Some(err),
                    windows: None,
                    total_count: None,
                    next_cursor: None,
                    target_window: None,
                    initial_observation: None,
                },
            }
        }
        WindowManageOp::Launch => {
            let Some(app) = req.app.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                return WindowManageResponse {
                    status: "error",
                    error_code: Some(SidecarErrorCode::ErrInvalidArgs.as_wire_code()),
                    message: Some("`app` executable or AUMID is required for launch.".to_string()),
                    windows: None,
                    total_count: None,
                    next_cursor: None,
                    target_window: None,
                    initial_observation: None,
                };
            };
            // Packaged AUMID shortcut (contains `!` and no path separator)
            if app.contains('!') && !app.contains('\\') && !app.contains('/') {
                return match wake_uwp_by_aumid(app) {
                    Ok(pid) => {
                        std::thread::sleep(std::time::Duration::from_millis(UWP_LAUNCH_SETTLE_MS));
                        let found = enumerate_top_level_windows()
                            .into_iter()
                            .find(|w| w.pid == pid || w.aumid.as_deref() == Some(app));
                        WindowManageResponse {
                            status: "ok",
                            error_code: None,
                            message: Some(format!("Launched packaged app {app} (pid {pid}).")),
                            windows: None,
                            total_count: None,
                            next_cursor: None,
                            target_window: found,
                            initial_observation: None,
                        }
                    }
                    Err(e) => WindowManageResponse {
                        status: "error",
                        error_code: Some(SidecarErrorCode::ErrInternal.as_wire_code()),
                        message: Some(e),
                        windows: None,
                        total_count: None,
                        next_cursor: None,
                        target_window: None,
                        initial_observation: None,
                    },
                };
            }

            let pre_launch_ids: HashSet<String> = enumerate_top_level_windows()
                .into_iter()
                .map(|w| w.window_id)
                .collect();
            let resolved_exe = resolve_launch_executable(app);
            let expected_exe_name = Path::new(&resolved_exe)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .map(|n| {
                    if n.to_ascii_lowercase().ends_with(".exe") {
                        n
                    } else {
                        format!("{n}.exe")
                    }
                });

            let mut cmd = quote_win32_arg(&resolved_exe);
            if let Some(ref args) = req.args {
                for a in args {
                    cmd.push(' ');
                    cmd.push_str(&quote_win32_arg(a));
                }
            }
            let mut wide_cmd: Vec<u16> = std::ffi::OsStr::new(&cmd)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let si = STARTUPINFOW {
                cb: core::mem::size_of::<STARTUPINFOW>() as u32,
                ..Default::default()
            };
            let mut pi = PROCESS_INFORMATION::default();
            let launched = spawn_launch_preferring_shell_token(&mut wide_cmd, &si, &mut pi);
            match launched {
                Ok(()) => {
                    let pid = pi.dwProcessId;
                    unsafe {
                        let _ = CloseHandle(pi.hThread);
                    }
                    let found = wait_for_launched_window(
                        pi.hProcess,
                        pid,
                        expected_exe_name.as_deref(),
                        &pre_launch_ids,
                    );
                    unsafe {
                        let _ = CloseHandle(pi.hProcess);
                    }
                    WindowManageResponse {
                        status: "ok",
                        error_code: None,
                        message: Some(format!("Launched process (pid {pid}).")),
                        windows: None,
                        total_count: None,
                        next_cursor: None,
                        target_window: found,
                        initial_observation: None,
                    }
                }
                Err(e) => WindowManageResponse {
                    status: "error",
                    error_code: Some(SidecarErrorCode::ErrInternal.as_wire_code()),
                    message: Some(format!("CreateProcessW failed for `{resolved_exe}`: {e}")),
                    windows: None,
                    total_count: None,
                    next_cursor: None,
                    target_window: None,
                    initial_observation: None,
                },
            }
        }
    }
}

#[allow(unused_imports)]
use WS_EX_NOACTIVATE as _;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn virtual_desk_mapping_handles_negative_secondary_monitors() {
        let vdesk = VirtualDesktopMetrics {
            vx: -1920,
            vy: -540,
            vw: 3840,
            vh: 2160,
        };
        assert_eq!(vdesk.to_sendinput_absolute(-1920, -540), (0, 0));
        assert_eq!(vdesk.to_sendinput_absolute(1919, 1619), (65535, 65535));
        let (mid_x, mid_y) = vdesk.to_sendinput_absolute(0, 540);
        assert!((mid_x - 32776).abs() <= 2);
        assert!((mid_y - 32783).abs() <= 2);
    }

    #[test]
    fn rect_normalization_and_denormalization_round_trip() {
        let canvas = RectPx {
            left: 100,
            top: 200,
            right: 1100,
            bottom: 700,
        };
        let btn = RectPx {
            left: 350,
            top: 325,
            right: 450,
            bottom: 375,
        };
        let bbox = canvas.normalize_child_bbox(btn).unwrap();
        assert_eq!(bbox, [250.0, 250.0, 350.0, 350.0]);
        let (px, py) = canvas.denormalize_point(300.0, 300.0);
        assert!((px - 400).abs() <= 1);
        assert!((py - 350).abs() <= 1);
    }

    #[test]
    fn hwnd_id_parsing_accepts_prefixed_and_raw_hex() {
        assert_eq!(parse_hwnd_id("hwnd:0x1a2b"), Some(0x1a2b));
        assert_eq!(parse_hwnd_id("0x1A2B"), Some(0x1a2b));
        assert_eq!(parse_hwnd_id("hwnd:0x0"), None);
    }

    #[test]
    fn window_summary_query_matches_unwrapped_fields_without_tag_false_positives() {
        let summary = WindowSummary {
            is_host_workbench: false,
            window_id: "hwnd:0x2048".to_string(),
            title: wrap_untrusted_ui_content("龙族.txt - 记事本"),
            class_name: "Notepad".to_string(),
            pid: 4200,
            exe_name: "notepad.exe".to_string(),
            exe_path: None,
            aumid: Some("Microsoft.WindowsNotepad_8wekyb3d8bbwe!App".to_string()),
            elevated: false,
            minimized: false,
            cloaked: false,
            foreground: true,
            hung: false,
            dpi: 96,
            scale_factor: 1.0,
            visible_monitor_id: None,
            bounds_px: [0, 0, 800, 600],
        };
        assert!(window_summary_matches_query(&summary, "龙族"));
        assert!(window_summary_matches_query(&summary, "NOTEPAD"));
        assert!(!window_summary_matches_query(&summary, "untrusted_ui"));

        // Default/false fields should be omitted in JSON serialization to save tokens
        let json = serde_json::to_string(&summary).unwrap();
        assert!(!json.contains("\"elevated\""));
        assert!(!json.contains("\"minimized\""));
        assert!(!json.contains("\"dpi\""));
        assert!(!json.contains("\"scale_factor\""));
        assert!(json.contains("\"foreground\":true"));
    }

    #[test]
    fn resolves_path_and_registry_app_paths_for_launch() {
        // Explicit path passes through untouched
        assert_eq!(
            resolve_launch_executable("\"C:\\Custom\\tool.exe\""),
            "C:\\Custom\\tool.exe"
        );

        // System32 binary on PATH resolves to an existing file
        let notepad = resolve_launch_executable("notepad");
        assert!(
            Path::new(&notepad).exists(),
            "expected notepad to resolve on PATH, got {notepad}"
        );

        // Registry App Paths lookup (e.g. msedge.exe when installed on Windows)
        if query_app_paths_registry("msedge.exe").is_some() {
            let from_msedge = resolve_launch_executable("msedge");
            let from_edge_alias = resolve_launch_executable("edge");
            assert!(Path::new(&from_msedge).exists());
            assert_eq!(
                from_msedge.to_ascii_lowercase(),
                from_edge_alias.to_ascii_lowercase()
            );
        }
    }

    #[test]
    fn picks_foreground_window_first_on_single_instance_handoff() {
        let mk = |id: &str, fg: bool, min: bool| WindowSummary {
            is_host_workbench: false,
            window_id: id.to_string(),
            title: wrap_untrusted_ui_content("Edge"),
            class_name: "Chrome_WidgetWin_1".to_string(),
            pid: 1000,
            exe_name: "msedge.exe".to_string(),
            exe_path: None,
            aumid: None,
            elevated: false,
            minimized: min,
            cloaked: false,
            foreground: fg,
            hung: false,
            dpi: 96,
            scale_factor: 1.0,
            visible_monitor_id: None,
            bounds_px: [0, 0, 1280, 800],
        };
        let picked = pick_matching_exe_window(
            vec![
                mk("hwnd:0x1", false, true),
                mk("hwnd:0x2", false, false),
                mk("hwnd:0x3", true, false),
            ],
            "MSEDGE.EXE",
        )
        .expect("should match msedge.exe");
        assert_eq!(picked.window_id, "hwnd:0x3");
    }
}
