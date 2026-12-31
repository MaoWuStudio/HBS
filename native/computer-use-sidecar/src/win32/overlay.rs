// SPDX-License-Identifier: MPL-2.0

use std::f32::consts::TAU;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Gdi::{
    AC_SRC_ALPHA, AC_SRC_OVER, ANTIALIASED_QUALITY, BI_RGB, BITMAPINFO, BITMAPINFOHEADER,
    BLENDFUNCTION, CreateCompatibleDC, CreateDIBSection, CreateFontIndirectW, DIB_RGB_COLORS,
    DeleteDC, DeleteObject, GetDC, GetMonitorInfoW, GetTextExtentPoint32W, HBITMAP, HDC, HGDIOBJ,
    LOGFONTW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow, ReleaseDC, SelectObject,
    SetBkMode, SetTextColor, TRANSPARENT, TextOutW,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GW_HWNDPREV, GWL_EXSTYLE,
    GetWindow, GetWindowLongW, HMENU, HTCLIENT, HWND_NOTOPMOST, HWND_TOP, HWND_TOPMOST, IDC_ARROW,
    IsWindowVisible, IsZoomed, LoadCursorW, MA_NOACTIVATEANDEAT, MSG, PM_REMOVE, PeekMessageW,
    RegisterClassW, SW_HIDE, SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetCursor,
    SetWindowDisplayAffinity, SetWindowLongW, SetWindowPos, ShowWindow, TranslateMessage,
    ULW_ALPHA, UPDATELAYEREDWINDOWINFO, UpdateLayeredWindowIndirect, WDA_EXCLUDEFROMCAPTURE,
    WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_MOUSEACTIVATE, WM_MOUSEHWHEEL,
    WM_MOUSEWHEEL, WM_NCHITTEST, WM_RBUTTONDBLCLK, WM_RBUTTONDOWN, WM_SETCURSOR, WM_XBUTTONDOWN,
    WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
    WS_POPUP,
};
use windows::core::PCWSTR;

use crate::protocol::OverlayConfigWire;

use super::{
    RectPx, get_extended_frame_bounds, get_window_dpi_and_scale, get_window_pid, hwnd_from_isize,
    hwnd_to_isize, is_window_cloaked, is_window_minimized, window_exists,
};

const OVERLAY_CLASS_NAME: &[u16] = &[
    b'H' as u16,
    b'b' as u16,
    b's' as u16,
    b'C' as u16,
    b'u' as u16,
    b'O' as u16,
    b'v' as u16,
    b'e' as u16,
    b'r' as u16,
    b'l' as u16,
    b'a' as u16,
    b'y' as u16,
    b'B' as u16,
    b'o' as u16,
    b'r' as u16,
    b'd' as u16,
    b'e' as u16,
    b'r' as u16,
    b'C' as u16,
    b'l' as u16,
    b'a' as u16,
    b's' as u16,
    b's' as u16,
    0,
];

const SHIELD_HINT_TEXT: &str = "智能体正在操控此窗口 · 按 Esc 或在工作台暂停接管";
const SHIELD_HINT_DURATION_MS: u64 = 2_400;

const MAX_TRAIL_LENGTH_PX: f32 = 360.0;
const CURSOR_PADDING_PX: i32 = 30;
const CURSOR_ARROW_EXTENT_PX: i32 = 34;

const POINTER_GLIDE_MIN_DIST_PX: f32 = 16.0;
const POINTER_GLIDE_COMPACT_MS: u64 = 3;
const POINTER_GLIDE_NORMAL_MS: u64 = 4;
const POINTER_GLIDE_TRAIL_OPACITY: f32 = 0.45;
const POINTER_RIPPLE_NORMAL_MS: u64 = 3;
const POINTER_RIPPLE_PROGRESS: f32 = 0.5;
const POINTER_RIPPLE_TILT_DEG: f32 = -6.0 + 8.5 * ((POINTER_RIPPLE_PROGRESS - 0.45) / 0.35);

static SHIELD_BORDER_HWND: AtomicIsize = AtomicIsize::new(0);
static SHIELD_INTERCEPT_ACTIVE: AtomicBool = AtomicBool::new(false);
static PASSTHROUGH_DEPTH: AtomicU32 = AtomicU32::new(0);
static LAST_SHIELD_HIT_MS: AtomicU64 = AtomicU64::new(0);

fn monotonic_ms() -> u64 {
    static BOOT: OnceLock<Instant> = OnceLock::new();
    let elapsed = BOOT.get_or_init(Instant::now).elapsed().as_millis() as u64;
    elapsed.max(1)
}

fn record_shield_hit() {
    LAST_SHIELD_HIT_MS.store(monotonic_ms(), Ordering::Relaxed);
}

pub(super) fn intercepts_pointer(hwnd: isize) -> bool {
    hwnd != 0
        && hwnd == SHIELD_BORDER_HWND.load(Ordering::Relaxed)
        && SHIELD_INTERCEPT_ACTIVE.load(Ordering::Relaxed)
        && PASSTHROUGH_DEPTH.load(Ordering::Relaxed) == 0
}

unsafe extern "system" fn overlay_wndproc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if intercepts_pointer(hwnd_to_isize(hwnd)) {
        match msg {
            WM_NCHITTEST => return LRESULT(HTCLIENT as isize),
            WM_MOUSEACTIVATE => {
                record_shield_hit();
                return LRESULT(MA_NOACTIVATEANDEAT as isize);
            }
            WM_SETCURSOR => unsafe {
                if let Ok(arrow) = LoadCursorW(None, IDC_ARROW) {
                    let _ = SetCursor(Some(arrow));
                }
                return LRESULT(1);
            },
            WM_LBUTTONDOWN | WM_LBUTTONDBLCLK | WM_RBUTTONDOWN | WM_RBUTTONDBLCLK
            | WM_MBUTTONDOWN | WM_XBUTTONDOWN | WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
                record_shield_hit();
                return LRESULT(0);
            }
            _ => {}
        }
    }

    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

fn ensure_overlay_class_registered() {
    static REGISTERED: OnceLock<()> = OnceLock::new();
    REGISTERED.get_or_init(|| unsafe {
        let hinstance = GetModuleHandleW(PCWSTR::null()).unwrap_or_default();
        let wc = WNDCLASSW {
            lpfnWndProc: Some(overlay_wndproc),
            hInstance: hinstance.into(),
            lpszClassName: PCWSTR(OVERLAY_CLASS_NAME.as_ptr()),
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);
    });
}

fn create_capture_excluded_layered_window() -> isize {
    ensure_overlay_class_registered();
    unsafe {
        let hinstance = GetModuleHandleW(PCWSTR::null()).unwrap_or_default();
        let ex_style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        match CreateWindowExW(
            ex_style,
            PCWSTR(OVERLAY_CLASS_NAME.as_ptr()),
            PCWSTR::null(),
            WS_POPUP,
            0,
            0,
            1,
            1,
            None,
            Some(HMENU::default()),
            Some(hinstance.into()),
            None,
        ) {
            Ok(h) => {
                let _ = SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE);
                hwnd_to_isize(h)
            }
            Err(_) => 0,
        }
    }
}

fn set_window_click_through_style(hwnd: isize, click_through: bool) {
    if hwnd == 0 {
        return;
    }
    unsafe {
        let h = hwnd_from_isize(hwnd);
        let cur = GetWindowLongW(h, GWL_EXSTYLE) as u32;
        let next = if click_through {
            cur | WS_EX_TRANSPARENT.0
        } else {
            cur & !WS_EX_TRANSPARENT.0
        };
        if next != cur {
            let _ = SetWindowLongW(h, GWL_EXSTYLE, next as i32);
        }
    }
}

fn pump_thread_messages_briefly() {
    unsafe {
        let mut msg = MSG::default();
        while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

struct PillGlyphMask {
    width: usize,
    height: usize,
    alpha: Vec<u8>,
}

fn cached_shield_hint_glyph_mask() -> &'static PillGlyphMask {
    static MASK: OnceLock<PillGlyphMask> = OnceLock::new();
    MASK.get_or_init(|| glyphs(SHIELD_HINT_TEXT))
}
fn glyphs(text: &str) -> PillGlyphMask {
    let utf16: Vec<u16> = text.encode_utf16().collect();
    unsafe {
        let screen_dc = GetDC(None);
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let mut lf = LOGFONTW {
            lfHeight: -13,
            lfWeight: 500,
            lfQuality: ANTIALIASED_QUALITY,
            ..Default::default()
        };
        for (dst, src) in lf
            .lfFaceName
            .iter_mut()
            .zip("Microsoft YaHei UI".encode_utf16())
        {
            *dst = src;
        }
        let hfont = CreateFontIndirectW(&lf);
        let old_font = SelectObject(mem_dc, hfont.into());

        let mut extent = SIZE::default();
        let _ = GetTextExtentPoint32W(mem_dc, &utf16, &mut extent);
        let w = (extent.cx.max(120) + 4).min(640);
        let h = (extent.cy.max(16) + 4).min(48);

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: core::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = core::ptr::null_mut();
        let mut alpha = vec![0u8; (w as usize) * (h as usize)];

        if let Ok(dib) = CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
            let old_bmp = SelectObject(mem_dc, dib.into());
            if !bits.is_null() {
                let bgra = core::slice::from_raw_parts_mut(
                    bits as *mut u8,
                    (w as usize) * (h as usize) * 4,
                );
                bgra.fill(0);
                let _ = SetBkMode(mem_dc, TRANSPARENT);
                let _ = SetTextColor(mem_dc, COLORREF(0x00FF_FFFF));
                let _ = TextOutW(mem_dc, 2, 2, &utf16);
                for (i, px) in bgra.chunks_exact(4).enumerate() {
                    // Max RGB channel of white-on-black GDI antialiased glyph
                    alpha[i] = px[0].max(px[1]).max(px[2]);
                }
            }
            let _ = SelectObject(mem_dc, old_bmp);
            let _ = DeleteObject(dib.into());
        }

        let _ = SelectObject(mem_dc, old_font);
        if !hfont.is_invalid() {
            let _ = DeleteObject(hfont.into());
        }
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);

        PillGlyphMask {
            width: w as usize,
            height: h as usize,
            alpha,
        }
    }
}

mod annotations;
pub(crate) use annotations::Drawing;
mod guide_edit;
mod guide_feedback;
mod guide_text;

struct CachedDibSurface {
    mem_dc: HDC,
    dib: HBITMAP,
    old_obj: HGDIOBJ,
    bits: *mut u8,
    width: i32,
    height: i32,
}

impl Default for CachedDibSurface {
    fn default() -> Self {
        Self {
            mem_dc: HDC::default(),
            dib: HBITMAP::default(),
            old_obj: HGDIOBJ::default(),
            bits: core::ptr::null_mut(),
            width: 0,
            height: 0,
        }
    }
}

impl CachedDibSurface {
    fn release(&mut self) {
        unsafe {
            if !self.mem_dc.is_invalid() && !self.mem_dc.0.is_null() {
                if !self.old_obj.is_invalid() && !self.old_obj.0.is_null() {
                    let _ = SelectObject(self.mem_dc, self.old_obj);
                }
                if !self.dib.is_invalid() && !self.dib.0.is_null() {
                    let _ = DeleteObject(self.dib.into());
                }
                let _ = DeleteDC(self.mem_dc);
            }
        }
        self.mem_dc = HDC::default();
        self.dib = HBITMAP::default();
        self.old_obj = HGDIOBJ::default();
        self.bits = core::ptr::null_mut();
        self.width = 0;
        self.height = 0;
    }

    fn blit(
        &mut self,
        hwnd: isize,
        screen_left: i32,
        screen_top: i32,
        width: i32,
        height: i32,
        paint: impl FnOnce(&mut [u8]),
    ) -> bool {
        if hwnd == 0 || width < 2 || height < 2 {
            return false;
        }
        let w = width.min(8192);
        let h = height.min(8192);

        unsafe {
            let screen_dc = GetDC(None);
            if self.bits.is_null() || self.width != w || self.height != h {
                self.release();
                let mem_dc = CreateCompatibleDC(Some(screen_dc));
                let bmi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: core::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: w,
                        biHeight: -h, // top-down
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let mut bits: *mut core::ffi::c_void = core::ptr::null_mut();
                let Ok(dib) =
                    CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
                else {
                    let _ = DeleteDC(mem_dc);
                    let _ = ReleaseDC(None, screen_dc);
                    return false;
                };
                if bits.is_null() {
                    let _ = DeleteObject(dib.into());
                    let _ = DeleteDC(mem_dc);
                    let _ = ReleaseDC(None, screen_dc);
                    return false;
                }
                let old_obj = SelectObject(mem_dc, dib.into());
                self.mem_dc = mem_dc;
                self.dib = dib;
                self.old_obj = old_obj;
                self.bits = bits as *mut u8;
                self.width = w;
                self.height = h;
            }

            let slice = core::slice::from_raw_parts_mut(self.bits, (w as usize) * (h as usize) * 4);
            paint(slice);
            let ok = self.upload(hwnd, screen_left, screen_top, screen_dc, 255);
            let _ = ReleaseDC(None, screen_dc);
            ok
        }
    }

    // Reuse the final premultiplied bitmap during an entrance. No glyph layout
    // or intermediate animation frame is written to the model's guide surface.
    fn upload(
        &self,
        hwnd: isize,
        screen_left: i32,
        screen_top: i32,
        screen_dc: HDC,
        alpha: u8,
    ) -> bool {
        let (w, h) = (self.width, self.height);
        unsafe {
            let dst_pt = POINT {
                x: screen_left,
                y: screen_top,
            };
            let src_pt = POINT { x: 0, y: 0 };
            let win_size = SIZE { cx: w, cy: h };
            let dirty = RECT {
                left: 0,
                top: 0,
                right: w,
                bottom: h,
            };
            let blend = BLENDFUNCTION {
                BlendOp: AC_SRC_OVER as u8,
                BlendFlags: 0,
                SourceConstantAlpha: alpha,
                AlphaFormat: AC_SRC_ALPHA as u8,
            };
            let info = UPDATELAYEREDWINDOWINFO {
                cbSize: core::mem::size_of::<UPDATELAYEREDWINDOWINFO>() as u32,
                hdcDst: screen_dc,
                pptDst: &dst_pt,
                psize: &win_size,
                hdcSrc: self.mem_dc,
                pptSrc: &src_pt,
                crKey: COLORREF(0),
                pblend: &blend,
                dwFlags: ULW_ALPHA,
                prcDirty: &dirty,
            };
            let h_win = hwnd_from_isize(hwnd);
            UpdateLayeredWindowIndirect(h_win, &info).as_bool()
        }
    }
}

impl Drop for CachedDibSurface {
    fn drop(&mut self) {
        self.release();
    }
}

#[inline]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    if (edge1 - edge0).abs() < 1e-6 {
        return if x >= edge1 { 1.0 } else { 0.0 };
    }
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
fn rgb_u8_to_f32(rgb: [u8; 3]) -> [f32; 3] {
    [
        rgb[0] as f32 / 255.0,
        rgb[1] as f32 / 255.0,
        rgb[2] as f32 / 255.0,
    ]
}

#[inline]
fn pack_premultiplied_bgra_u32(rgb: [f32; 3], alpha: f32) -> u32 {
    let a = alpha.clamp(0.0, 1.0);
    if a <= 1.0 / 512.0 {
        return 0;
    }
    let a_u8 = (a * 255.0).round() as u8 as u32;
    let r_pm = (rgb[0].clamp(0.0, 1.0) * a * 255.0).round() as u8 as u32;
    let g_pm = (rgb[1].clamp(0.0, 1.0) * a * 255.0).round() as u8 as u32;
    let b_pm = (rgb[2].clamp(0.0, 1.0) * a * 255.0).round() as u8 as u32;
    (a_u8 << 24) | (r_pm << 16) | (g_pm << 8) | b_pm
}

#[inline]
fn blend_over(dst: &mut [f32; 4], src_rgb: [f32; 3], src_a: f32) {
    let sa = src_a.clamp(0.0, 1.0);
    if sa <= 1e-4 {
        return;
    }
    let da = dst[3];
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 1e-5 {
        *dst = [0.0, 0.0, 0.0, 0.0];
        return;
    }
    for c in 0..3 {
        dst[c] = (src_rgb[c] * sa + dst[c] * da * (1.0 - sa)) / out_a;
    }
    dst[3] = out_a;
}

#[inline]
fn write_premultiplied_pixel(slice: &mut [u8], idx: usize, rgba: [f32; 4]) {
    let a = rgba[3].clamp(0.0, 1.0);
    if a <= 1.0 / 512.0 {
        slice[idx] = 0;
        slice[idx + 1] = 0;
        slice[idx + 2] = 0;
        slice[idx + 3] = 0;
        return;
    }
    slice[idx] = (rgba[2].clamp(0.0, 1.0) * a * 255.0).round() as u8;
    slice[idx + 1] = (rgba[1].clamp(0.0, 1.0) * a * 255.0).round() as u8;
    slice[idx + 2] = (rgba[0].clamp(0.0, 1.0) * a * 255.0).round() as u8;
    slice[idx + 3] = (a * 255.0).round() as u8;
}

const SCREEN_EDGE_PRESENCE_BOOST: f32 = 1.18;

/// Clamps maximized / Aero-snapped window frame overhang to the visible monitor work area
/// (so outer border rims are never clipped off-screen or hidden behind the Windows taskbar)
/// and returns `[top, right, bottom, left]` screen-boundary presence multipliers.
fn clamp_overlay_bounds_and_edge_boost(
    raw: RectPx,
    mon: RectPx,
    work: RectPx,
    is_zoomed: bool,
) -> (RectPx, [f32; 4]) {
    if raw.is_empty() || mon.is_empty() || work.is_empty() {
        return (raw, [1.0; 4]);
    }

    let is_true_fullscreen = raw.left <= mon.left + 2
        && raw.top <= mon.top + 2
        && raw.right >= mon.right - 2
        && raw.bottom >= mon.bottom - 2
        && (work != mon && raw.bottom >= work.bottom + 12);

    let clamped = if is_true_fullscreen {
        raw.intersect(mon)
    } else if is_zoomed {
        raw.intersect(work)
    } else {
        // For Aero-snapped / custom-frame windows with minor DWM frame padding overhanging
        // screen edges (`1..=16px`), pull that edge flush to the visible screen/work boundary
        // while preserving genuinely off-screen floating windows.
        let left = if raw.left < mon.left && raw.left >= mon.left - 16 {
            mon.left
        } else if raw.left < work.left && raw.left >= work.left - 16 {
            work.left
        } else {
            raw.left
        };
        let top = if raw.top < mon.top && raw.top >= mon.top - 16 {
            mon.top
        } else if raw.top < work.top && raw.top >= work.top - 16 {
            work.top
        } else {
            raw.top
        };
        let right = if raw.right > mon.right && raw.right <= mon.right + 16 {
            mon.right
        } else if raw.right > work.right && raw.right <= work.right + 16 {
            work.right
        } else {
            raw.right
        };
        let bottom = if raw.bottom > mon.bottom && raw.bottom <= mon.bottom + 16 {
            mon.bottom
        } else if raw.bottom > work.bottom && raw.bottom <= work.bottom + 16 {
            work.bottom
        } else {
            raw.bottom
        };
        RectPx {
            left,
            top,
            right,
            bottom,
        }
    };

    let visible = if clamped.width() >= 6 && clamped.height() >= 6 {
        clamped
    } else {
        raw
    };

    let edge_on_screen = |val: i32, a: i32, b: i32| (val - a).abs() <= 4 || (val - b).abs() <= 4;
    let edge_boost = [
        if edge_on_screen(visible.top, work.top, mon.top) {
            SCREEN_EDGE_PRESENCE_BOOST
        } else {
            1.0
        },
        if edge_on_screen(visible.right, work.right, mon.right) {
            SCREEN_EDGE_PRESENCE_BOOST
        } else {
            1.0
        },
        if edge_on_screen(visible.bottom, work.bottom, mon.bottom) {
            SCREEN_EDGE_PRESENCE_BOOST
        } else {
            1.0
        },
        if edge_on_screen(visible.left, work.left, mon.left) {
            SCREEN_EDGE_PRESENCE_BOOST
        } else {
            1.0
        },
    ];

    (visible, edge_boost)
}

fn resolve_overlay_surface_geometry(
    root_hwnd: isize,
    raw_bounds: RectPx,
) -> (RectPx, f32, [f32; 4]) {
    let (_, scale) = get_window_dpi_and_scale(root_hwnd);
    let dpi_scale = (scale as f32).clamp(1.0, 3.0);

    unsafe {
        let h = hwnd_from_isize(root_hwnd);
        let is_zoomed = IsZoomed(h).as_bool();
        let hmon = MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: core::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !hmon.is_invalid() && GetMonitorInfoW(hmon, &mut mi).as_bool() {
            let mon = RectPx::from_win32(mi.rcMonitor);
            let work = RectPx::from_win32(mi.rcWork);
            let (visible, edge_boost) =
                clamp_overlay_bounds_and_edge_boost(raw_bounds, mon, work, is_zoomed);
            return (visible, dpi_scale, edge_boost);
        }
    }

    (raw_bounds, dpi_scale, [1.0; 4])
}

/// Asymmetric clockwise comet-tail shimmer lobe along `[0, 1]` perimeter coordinate `u`.
/// `lead_width` shapes the crisp advancing wave front; `tail_width` trails smoothly behind `head`.
#[inline]
fn directional_shimmer_wave(u: f32, head: f32, lead_width: f32, tail_width: f32) -> f32 {
    let behind = (head - u).rem_euclid(1.0);
    let ahead = 1.0 - behind;
    if ahead < lead_width && lead_width > 1e-5 {
        let t = (1.0 - ahead / lead_width).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    } else if behind < tail_width && tail_width > 1e-5 {
        let t = (1.0 - behind / tail_width).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    } else {
        0.0
    }
}

#[derive(Debug, Clone, Copy)]
struct WindowFrameRasterSpec {
    width: i32,
    height: i32,
    base_rgb: [u8; 3],
    active_rgb: [u8; 3],
    dpi_scale: f32,
    edge_boost: [f32; 4],
    glow_radius_px: i32,
    rim_thickness_px: f32,
    active_l3: bool,
    breathing_period_ms: u32,
    shimmer_period_ms: u32,
    shimmer_intensity: f32,
    shield_locked: bool,
    warm_veil: bool,
    veil_rgb: [u8; 3],
    veil_opacity: f32,
    elapsed_ms: u64,
    hint_capsule_opacity: f32,
}

fn rasterize_window_frame_premultiplied_bgra(
    spec: WindowFrameRasterSpec,
    glyph_mask: Option<&PillGlyphMask>,
    out_bgra: &mut [u8],
) {
    let w = spec.width.max(2) as usize;
    let h = spec.height.max(2) as usize;
    debug_assert_eq!(out_bgra.len(), w * h * 4);

    // 1. Fast SIMD/memset fill for interior protection veil or transparency
    let base_veil_rgba: [f32; 4] = if spec.shield_locked {
        if spec.warm_veil {
            let v_rgb = rgb_u8_to_f32(spec.veil_rgb);
            let v_alpha = spec.veil_opacity.clamp(1.0 / 255.0, 0.14);
            [v_rgb[0], v_rgb[1], v_rgb[2], v_alpha]
        } else {
            // `alpha = 1/255` keeps `UpdateLayeredWindowIndirect` hit-testable across the interior
            [0.0, 0.0, 0.0, 1.0 / 255.0]
        }
    } else {
        [0.0, 0.0, 0.0, 0.0]
    };

    let packed_interior = if spec.shield_locked && !spec.warm_veil {
        1u32 << 24
    } else {
        pack_premultiplied_bgra_u32(
            [base_veil_rgba[0], base_veil_rgba[1], base_veil_rgba[2]],
            base_veil_rgba[3],
        )
    };

    // SAFETY: `out_bgra` comes from 32-bit aligned `CreateDIBSection` or `vec![0u8; w*h*4]`
    // (fallback chunk loop if unaligned in synthetic tests).
    let (prefix, words, suffix) = unsafe { out_bgra.align_to_mut::<u32>() };
    if prefix.is_empty() && suffix.is_empty() {
        words.fill(packed_interior);
    } else {
        let bytes = packed_interior.to_le_bytes();
        for px in out_bgra.chunks_exact_mut(4) {
            px.copy_from_slice(&bytes);
        }
    }

    // 2. DPI-scaled breathing + asymmetric comet shimmer perimeter aura
    let breath = if spec.breathing_period_ms > 0 {
        let phase = ((spec.elapsed_ms % (spec.breathing_period_ms as u64)) as f32)
            / (spec.breathing_period_ms as f32)
            * TAU;
        0.5 + 0.5 * phase.sin()
    } else {
        0.55
    };

    let shimmer_cap = spec.shimmer_intensity.clamp(0.0, 1.0);
    let shimmer_head = if spec.shimmer_period_ms > 0 && shimmer_cap > 0.001 {
        Some(
            ((spec.elapsed_ms % (spec.shimmer_period_ms as u64)) as f32)
                / (spec.shimmer_period_ms as f32),
        )
    } else {
        None
    };

    let dpi_scale = spec.dpi_scale.clamp(1.0, 3.0);
    let s_top = spec.edge_boost[0].max(1.0);
    let s_right = spec.edge_boost[1].max(1.0);
    let s_bottom = spec.edge_boost[2].max(1.0);
    let s_left = spec.edge_boost[3].max(1.0);
    let max_edge_boost = s_top.max(s_right).max(s_bottom).max(s_left);

    let base_glow_dip = if spec.glow_radius_px > 0 {
        (spec.glow_radius_px.clamp(2, 64) as f32) * (0.86 + 0.24 * breath)
    } else {
        0.0
    };
    let max_shimmer_swell = if shimmer_head.is_some() {
        1.0 + 0.42 * shimmer_cap
    } else {
        1.0
    };
    let max_rim_dip = if spec.rim_thickness_px > 0.0 {
        spec.rim_thickness_px
            + if shimmer_head.is_some() {
                1.7 * shimmer_cap
            } else {
                0.0
            }
    } else {
        0.0
    };
    let max_reach_px =
        (base_glow_dip * max_shimmer_swell).max(max_rim_dip + 1.5) * dpi_scale * max_edge_boost;
    let margin = if max_reach_px <= 0.01 {
        0
    } else {
        ((max_reach_px.ceil() as usize) + 3)
            .min(w / 2)
            .min(h / 2)
            .max(2)
    };

    let wf = w as f32;
    let hf = h as f32;
    let primary_rgb = rgb_u8_to_f32(spec.base_rgb);
    let raw_active = rgb_u8_to_f32(spec.active_rgb);
    let active_rgb = [
        raw_active[0].max((primary_rgb[0] * 0.62 + 0.38).min(1.0)),
        raw_active[1].max((primary_rgb[1] * 0.62 + 0.30).min(1.0)),
        raw_active[2].max((primary_rgb[2] * 0.62 + 0.16).min(1.0)),
    ];
    let deep_rgb = [
        (primary_rgb[0] * 0.72).clamp(0.0, 1.0),
        (primary_rgb[1] * 0.64).clamp(0.0, 1.0),
        (primary_rgb[2] * 0.62).clamp(0.0, 1.0),
    ];
    let specular_rgb = [
        active_rgb[0] + (1.0 - active_rgb[0]) * 0.74,
        active_rgb[1] + (1.0 - active_rgb[1]) * 0.74,
        active_rgb[2] + (1.0 - active_rgb[2]) * 0.68,
    ];
    let resting_rgb = if spec.active_l3 {
        [
            primary_rgb[0] + (active_rgb[0] - primary_rgb[0]) * 0.55,
            primary_rgb[1] + (active_rgb[1] - primary_rgb[1]) * 0.55,
            primary_rgb[2] + (active_rgb[2] - primary_rgb[2]) * 0.55,
        ]
    } else {
        primary_rgb
    };
    let warm_mid_rgb = [
        resting_rgb[0] + (active_rgb[0] - resting_rgb[0]) * 0.45,
        resting_rgb[1] + (active_rgb[1] - resting_rgb[1]) * 0.45,
        resting_rgb[2] + (active_rgb[2] - resting_rgb[2]) * 0.45,
    ];
    let has_line_gradient = spec.breathing_period_ms > 0 || shimmer_cap > 0.001;
    let rim_base_alpha = if spec.active_l3 {
        0.90 + 0.08 * breath
    } else {
        0.82 + 0.12 * breath
    };
    let glow_peak_alpha = if spec.active_l3 {
        0.38 + 0.12 * breath
    } else {
        0.26 + 0.11 * breath
    };
    let aa_feather = (0.75 / dpi_scale).clamp(0.35, 0.85);

    let paint_edge_pixel = |x: usize, y: usize, out: &mut [u8]| {
        let xf = x as f32 + 0.5;
        let yf = y as f32 + 0.5;
        let d_top = yf / s_top;
        let d_right = (wf - xf) / s_right;
        let d_bottom = (hf - yf) / s_bottom;
        let d_left = xf / s_left;
        let d_scaled = d_top.min(d_right).min(d_bottom).min(d_left);
        let d_dip = d_scaled / dpi_scale;
        if d_dip > base_glow_dip * max_shimmer_swell + 2.0 && d_dip > max_rim_dip + 1.5 {
            return;
        }

        // Exact C^0 corner-continuous inset-rectangle arc length `u` in `[0, 1]`
        let x0 = s_left * d_scaled;
        let x1 = wf - s_right * d_scaled;
        let y0 = s_top * d_scaled;
        let y1 = hf - s_bottom * d_scaled;
        let w_in = (x1 - x0).max(1.0);
        let h_in = (y1 - y0).max(1.0);
        let p_in = (2.0 * (w_in + h_in)).max(1.0);
        let cx = xf.clamp(x0, x1);
        let cy = yf.clamp(y0, y1);
        let s_in = if d_top <= d_bottom && d_top <= d_left && d_top <= d_right {
            cx - x0
        } else if d_right <= d_bottom && d_right <= d_left {
            w_in + (cy - y0)
        } else if d_bottom <= d_left {
            w_in + h_in + (x1 - cx)
        } else {
            2.0 * w_in + h_in + (y1 - cy)
        };
        let u = (s_in / p_in).clamp(0.0, 1.0);

        let (shimmer, crest) = shimmer_head
            .map(|head| {
                let head2 = (head + 0.5).fract();
                let w1 = directional_shimmer_wave(u, head, 0.055, 0.25);
                let w2 = directional_shimmer_wave(u, head2, 0.050, 0.21) * 0.86;
                let body = (w1.max(w2) * shimmer_cap).clamp(0.0, 1.0);

                let c1 = directional_shimmer_wave(u, head, 0.026, 0.082);
                let c2 = directional_shimmer_wave(u, head2, 0.024, 0.070) * 0.84;
                let hot = (c1.max(c2) * shimmer_cap).clamp(0.0, 1.0);
                (body, hot)
            })
            .unwrap_or((0.0, 0.0));

        let local_rim_dip = if spec.rim_thickness_px > 0.0 {
            spec.rim_thickness_px + 1.6 * shimmer
        } else {
            0.0
        };
        let local_glow_dip = base_glow_dip * (1.0 + 0.42 * shimmer);
        if d_dip > local_glow_dip + 1.2 && d_dip > local_rim_dip + 1.2 {
            return;
        }

        // 1) Longitudinal gradient along the full perimeter (`deep_rgb -> resting_rgb -> warm_mid_rgb`)
        let mut color = if has_line_gradient {
            let phase_anchor = shimmer_head.unwrap_or(0.12);
            let grad_wave = 0.5 + 0.5 * ((u - phase_anchor) * TAU * 2.0).cos();
            if grad_wave < 0.5 {
                let t = grad_wave * 2.0;
                [
                    deep_rgb[0] + (resting_rgb[0] - deep_rgb[0]) * t,
                    deep_rgb[1] + (resting_rgb[1] - deep_rgb[1]) * t,
                    deep_rgb[2] + (resting_rgb[2] - deep_rgb[2]) * t,
                ]
            } else {
                let t = (grad_wave - 0.5) * 2.0;
                [
                    resting_rgb[0] + (warm_mid_rgb[0] - resting_rgb[0]) * t,
                    resting_rgb[1] + (warm_mid_rgb[1] - resting_rgb[1]) * t,
                    resting_rgb[2] + (warm_mid_rgb[2] - resting_rgb[2]) * t,
                ]
            }
        } else {
            resting_rgb
        };

        // 2) Flowing shimmer ribbon + cross-sectional spine-to-halo color gradient
        let amber_t = (shimmer * 1.15).clamp(0.0, 1.0);
        color[0] += (active_rgb[0] - color[0]) * amber_t;
        color[1] += (active_rgb[1] - color[1]) * amber_t;
        color[2] += (active_rgb[2] - color[2]) * amber_t;

        let spine_prox = (1.0 - d_dip / (local_rim_dip * 1.35).max(0.9)).clamp(0.0, 1.0);
        let specular_t = if has_line_gradient {
            (0.16 * spine_prox * spine_prox + crest * (0.28 + 0.56 * spine_prox)).clamp(0.0, 0.86)
        } else {
            0.0
        };
        color[0] += (specular_rgb[0] - color[0]) * specular_t;
        color[1] += (specular_rgb[1] - color[1]) * specular_t;
        color[2] += (specular_rgb[2] - color[2]) * specular_t;

        // Cross-sectional tapered line coverage (crisp outer spine smoothly melting into inner glow)
        let rim_cov = if local_rim_dip > 0.01 {
            let spine_hold = if has_line_gradient {
                (local_rim_dip * 0.22).max(0.35)
            } else {
                (local_rim_dip - aa_feather).max(0.0)
            };
            smoothstep(local_rim_dip + aa_feather, spine_hold, d_dip)
        } else {
            0.0
        };
        let rim_alpha = rim_cov * (rim_base_alpha + 0.17 * shimmer).clamp(0.0, 0.99);

        let glow_alpha = if local_glow_dip > 0.5 {
            let glow_norm = (1.0 - (d_dip / local_glow_dip)).clamp(0.0, 1.0);
            let glow_curve = glow_norm * (0.36 + 0.64 * glow_norm);
            glow_curve * (glow_peak_alpha + 0.34 * shimmer + 0.10 * crest).clamp(0.0, 0.84)
        } else {
            0.0
        };

        let mut pixel = base_veil_rgba;
        blend_over(&mut pixel, color, glow_alpha.max(rim_alpha));
        let idx = (y * w + x) * 4;
        write_premultiplied_pixel(out, idx, pixel);
    };

    // Top and bottom horizontal strips (full width)
    for y in 0..margin {
        for x in 0..w {
            paint_edge_pixel(x, y, out_bgra);
        }
    }
    for y in (h - margin)..h {
        for x in 0..w {
            paint_edge_pixel(x, y, out_bgra);
        }
    }
    // Left and right vertical strips (excluding top/bottom corners already painted)
    for y in margin..(h - margin) {
        for x in 0..margin {
            paint_edge_pixel(x, y, out_bgra);
        }
        for x in (w - margin)..w {
            paint_edge_pixel(x, y, out_bgra);
        }
    }

    // 3. Optional lightweight floating hint capsule when human click is intercepted
    if spec.hint_capsule_opacity > 0.01 && w >= 180 && h >= 56 {
        if let Some(mask) = glyph_mask {
            let pad_left = 26usize;
            let pad_right = 14usize;
            let pad_y = 6usize;
            let pill_w = (mask.width + pad_left + pad_right).min(w.saturating_sub(16));
            let pill_h = (mask.height + pad_y * 2).max(28).min(h.saturating_sub(12));
            let pill_x0 = (w - pill_w) / 2;
            let pill_y0 = 14usize.min(h.saturating_sub(pill_h + 4));
            let radius = (pill_h as f32) * 0.5;
            let op = spec.hint_capsule_opacity.clamp(0.0, 1.0);
            let bg_rgb = [28.0 / 255.0, 25.0 / 255.0, 23.0 / 255.0];

            for py in 0..pill_h {
                let sy = pill_y0 + py;
                let ly = py as f32 + 0.5;
                for px in 0..pill_w {
                    let sx = pill_x0 + px;
                    let lx = px as f32 + 0.5;
                    // Capsule signed distance
                    let cx = lx.clamp(radius, (pill_w as f32) - radius);
                    let dist = (lx - cx).hypot(ly - radius) - radius;
                    if dist > 1.2 {
                        continue;
                    }

                    let idx = (sy * w + sx) * 4;
                    let mut pixel = base_veil_rgba;
                    let fill_cov = smoothstep(0.8, -0.6, dist);
                    blend_over(&mut pixel, bg_rgb, fill_cov * 0.88 * op);

                    // 1px warm accent capsule rim
                    let border_cov = smoothstep(0.8, -0.2, dist) * smoothstep(-1.5, -0.5, dist);
                    if border_cov > 0.01 {
                        blend_over(&mut pixel, resting_rgb, border_cov * 0.72 * op);
                    }

                    // Glowing status dot on left (`x ≈ 14`)
                    let dot_dist = (lx - 14.0).hypot(ly - radius);
                    if dot_dist < 4.2 {
                        let dot_cov = smoothstep(3.8, 2.2, dot_dist);
                        blend_over(&mut pixel, resting_rgb, dot_cov * op);
                    }

                    // Crisp cached glyph alpha
                    if px >= pad_left && py >= pad_y {
                        let gx = px - pad_left;
                        let gy = py - pad_y;
                        if gx < mask.width && gy < mask.height {
                            let ga = (mask.alpha[gy * mask.width + gx] as f32) / 255.0;
                            if ga > 0.01 {
                                blend_over(&mut pixel, [0.98, 0.97, 0.95], ga * 0.95 * op);
                            }
                        }
                    }

                    write_premultiplied_pixel(out_bgra, idx, pixel);
                }
            }
        }
    }
}

#[inline]
fn point_segment_distance_and_t(
    px: f32,
    py: f32,
    ax: f32,
    ay: f32,
    bx: f32,
    by: f32,
) -> (f32, f32) {
    let vx = bx - ax;
    let vy = by - ay;
    let len_sq = vx * vx + vy * vy;
    if len_sq <= 1e-6 {
        return (((px - ax).hypot(py - ay)), 0.0);
    }
    let t = (((px - ax) * vx + (py - ay) * vy) / len_sq).clamp(0.0, 1.0);
    let proj_x = ax + t * vx;
    let proj_y = ay + t * vy;
    ((px - proj_x).hypot(py - proj_y), t)
}

/// Signed distance to the 4-vertex HBS pointer dart (`M4 3 L19 10 L12.5 11.8 L10.7 18 Z` scaled 1.5x,
/// shifted so tip is at `(0, 0)`). Negative inside, positive outside.
fn cursor_dart_signed_distance(px: f32, py: f32, tilt_rad: f32) -> f32 {
    let (rx, ry) = if tilt_rad.abs() > 1e-4 {
        let (s, c) = (-tilt_rad).sin_cos();
        (px * c - py * s, px * s + py * c)
    } else {
        (px, py)
    };

    const VERTS: [(f32, f32); 4] = [(0.0, 0.0), (22.5, 10.5), (12.75, 13.2), (10.05, 22.5)];

    let mut min_dist = f32::MAX;
    let mut inside = false;
    let mut j = VERTS.len() - 1;
    for i in 0..VERTS.len() {
        let (xi, yi) = VERTS[i];
        let (xj, yj) = VERTS[j];
        let (d, _) = point_segment_distance_and_t(rx, ry, xj, yj, xi, yi);
        if d < min_dist {
            min_dist = d;
        }
        if ((yi > ry) != (yj > ry)) && (rx < (xj - xi) * (ry - yi) / (yj - yi) + xi) {
            inside = !inside;
        }
        j = i;
    }

    if inside { -min_dist } else { min_dist }
}

#[derive(Debug, Clone, Copy)]
struct CursorFrameSpec {
    width: i32,
    height: i32,
    tip_x: f32,
    tip_y: f32,
    cursor_rgb: [f32; 3],
    trail_tail_offset: Option<(f32, f32)>,
    trail_opacity: f32,
    ripple_progress: Option<f32>,
    tilt_rad: f32,
}

fn rasterize_cursor_premultiplied_bgra(spec: CursorFrameSpec, out_bgra: &mut [u8]) {
    let w = spec.width.max(1) as usize;
    let h = spec.height.max(1) as usize;
    debug_assert_eq!(out_bgra.len(), w * h * 4);
    out_bgra.fill(0);

    for y in 0..h {
        let ly = (y as f32 + 0.5) - spec.tip_y;
        for x in 0..w {
            let lx = (x as f32 + 0.5) - spec.tip_x;
            let mut pixel = [0.0f32; 4];

            // 1. Optional motion trail capsule behind arrow
            if let Some((tx, ty)) = spec.trail_tail_offset {
                if spec.trail_opacity > 0.01 {
                    let (d_seg, t_seg) = point_segment_distance_and_t(lx, ly, tx, ty, 0.0, 0.0);
                    let half_w = 1.0 + 2.2 * t_seg;
                    if d_seg <= half_w + 1.8 {
                        let cov = smoothstep(half_w + 1.5, (half_w - 0.5).max(0.0), d_seg);
                        let alpha = cov * t_seg * spec.trail_opacity * 0.50;
                        blend_over(&mut pixel, spec.cursor_rgb, alpha);
                    }
                }
            }

            // 2. Optional click / invoke expanding ripple ring around tip
            if let Some(rp) = spec.ripple_progress {
                let rp = rp.clamp(0.0, 1.0);
                let dist_tip = lx.hypot(ly);
                let radius = 4.5 + 19.5 * rp;
                let ring_dist = (dist_tip - radius).abs();
                if ring_dist <= 2.6 {
                    let cov = smoothstep(2.4, 0.35, ring_dist);
                    let fade = (1.0 - rp) * (1.0 - rp * 0.35);
                    blend_over(&mut pixel, [1.0, 1.0, 1.0], cov * fade * 0.45);
                    blend_over(&mut pixel, spec.cursor_rgb, cov * fade * 0.82);
                }
            }

            // 3. Cursor arrow bounding box fast-reject (`[-8..32, -8..32]`)
            if (-8.0..=32.0).contains(&lx) && (-8.0..=32.0).contains(&ly) {
                let sd_shadow = cursor_dart_signed_distance(lx - 0.6, ly - 1.8, spec.tilt_rad);
                if sd_shadow < 5.2 {
                    let sh_alpha = smoothstep(5.0, -0.8, sd_shadow) * 0.38;
                    blend_over(&mut pixel, spec.cursor_rgb, sh_alpha);
                }

                let sd = cursor_dart_signed_distance(lx, ly, spec.tilt_rad);
                if sd < 2.6 {
                    let stroke_cov = smoothstep(2.35, 1.15, sd);
                    blend_over(&mut pixel, [1.0, 1.0, 1.0], stroke_cov);
                    let fill_cov = smoothstep(0.55, -0.55, sd);
                    blend_over(&mut pixel, spec.cursor_rgb, fill_cov);
                }
            }

            if pixel[3] > 1.0 / 512.0 {
                let idx = (y * w + x) * 4;
                write_premultiplied_pixel(out_bgra, idx, pixel);
            }
        }
    }
}

/// Anchors `overlay_hwnd` directly above `target_hwnd` in Z-order.
fn sync_overlay_z_order(overlay_hwnd: isize, target_hwnd: isize, force_topmost: bool) {
    if overlay_hwnd == 0 || target_hwnd == 0 || !window_exists(target_hwnd) {
        return;
    }

    unsafe {
        let h_overlay = hwnd_from_isize(overlay_hwnd);
        let h_target = hwnd_from_isize(target_hwnd);
        let target_ex = GetWindowLongW(h_target, GWL_EXSTYLE) as u32;
        let target_is_topmost = (target_ex & WS_EX_TOPMOST.0) != 0;

        if force_topmost || target_is_topmost {
            let _ = SetWindowPos(
                h_overlay,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
            return;
        }

        let self_pid = std::process::id();
        let mut cursor = h_target;
        let mut nearest_occluder: Option<HWND> = None;
        for _ in 0..256 {
            let Ok(prev) = GetWindow(cursor, GW_HWNDPREV) else {
                break;
            };
            let prev_id = hwnd_to_isize(prev);
            if prev_id == 0 {
                break;
            }
            cursor = prev;
            if prev_id == overlay_hwnd {
                continue;
            }
            if get_window_pid(prev_id) == self_pid {
                continue;
            }
            if !IsWindowVisible(prev).as_bool() || is_window_cloaked(prev_id) {
                continue;
            }
            let prev_ex = GetWindowLongW(prev, GWL_EXSTYLE) as u32;
            if (prev_ex & WS_EX_TOPMOST.0) != 0 {
                break;
            }
            nearest_occluder = Some(prev);
            break;
        }

        let _ = SetWindowPos(
            h_overlay,
            Some(HWND_NOTOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
        let insert_after = nearest_occluder.unwrap_or(HWND_TOP);
        let _ = SetWindowPos(
            h_overlay,
            Some(insert_after),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PointerSpeedTier {
    Normal,
    Compact,
    RapidCombo,
}

/// RAII guard temporarily making `border_hwnd` click-through (`WS_EX_TRANSPARENT`) while the agent
/// dispatches physical L3 `SendInput` mouse/wheel events or checks `WindowFromPoint` occlusion.
pub struct ScopedPassThroughGuard {
    border_hwnd: isize,
}

impl Drop for ScopedPassThroughGuard {
    fn drop(&mut self) {
        let prev = PASSTHROUGH_DEPTH.fetch_sub(1, Ordering::SeqCst);
        if prev == 1 && SHIELD_INTERCEPT_ACTIVE.load(Ordering::Relaxed) {
            // Brief kernel hit-test drain window so queued async WM_CONTEXTMENU / WM_MOUSEWHEEL
            // messages reach the target HWND before the shield window removes WS_EX_TRANSPARENT.
            std::thread::sleep(Duration::from_millis(8));
            if PASSTHROUGH_DEPTH.load(Ordering::SeqCst) == 0
                && SHIELD_INTERCEPT_ACTIVE.load(Ordering::Relaxed)
            {
                set_window_click_through_style(self.border_hwnd, false);
            }
        }
    }
}

pub struct OverlayBorder {
    marks: Vec<annotations::Mark>,
    guides: Vec<guide_edit::Layer>,
    guide_revision: u64,
    hw_available: bool,
    config: OverlayConfigWire,
    user_wait: bool,
    esc_thawed_for_target: bool,
    was_esc_down: bool,
    active_l3: bool,
    border_hwnd: isize,
    border_visible: bool,
    border_dib: CachedDibSurface,
    cursor_hwnd: isize,
    cursor_visible: bool,
    cursor_dib: CachedDibSurface,
    target_hwnd: isize,
    last_painted_bounds: Option<RectPx>,
    last_painted_shield_locked: bool,
    last_painted_at: Option<Instant>,
    last_cursor_pos: Option<(i32, i32)>,
    started_at: Instant,
}

static BORDER_ENABLED_OVERRIDE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

pub fn set_border_enabled_override(enabled: bool) {
    let _ = BORDER_ENABLED_OVERRIDE.set(enabled);
}

impl OverlayBorder {
    pub fn new() -> Self {
        let hw_available = BORDER_ENABLED_OVERRIDE.get().copied().unwrap_or_else(|| {
            std::env::var("HBS_CU_BORDER_ENABLED")
                .map(|v| v.trim() != "0" && !v.trim().eq_ignore_ascii_case("false"))
                .unwrap_or(true)
        });

        let (border_hwnd, cursor_hwnd) = if hw_available {
            (
                create_capture_excluded_layered_window(),
                create_capture_excluded_layered_window(),
            )
        } else {
            (0, 0)
        };
        SHIELD_BORDER_HWND.store(border_hwnd, Ordering::Relaxed);
        SHIELD_INTERCEPT_ACTIVE.store(false, Ordering::Relaxed);

        Self {
            marks: Vec::new(),
            guides: Vec::new(),
            guide_revision: 0,
            hw_available,
            config: OverlayConfigWire::default(),
            user_wait: false,
            esc_thawed_for_target: false,
            was_esc_down: false,
            active_l3: false,
            border_hwnd,
            border_visible: false,
            border_dib: CachedDibSurface::default(),
            cursor_hwnd,
            cursor_visible: false,
            cursor_dib: CachedDibSurface::default(),
            target_hwnd: 0,
            last_painted_bounds: None,
            last_painted_shield_locked: false,
            last_painted_at: None,
            last_cursor_pos: None,
            started_at: Instant::now(),
        }
    }

    pub fn clear_annotations(&mut self) {
        self.marks.clear();
        self.guides.clear();
        self.guide_revision += 1;
    }
    pub fn needs_tick(&self) -> bool {
        self.is_active() || !self.marks.is_empty() || !self.guides.is_empty()
    }
    pub fn is_active(&self) -> bool {
        self.border_visible && self.target_hwnd != 0
    }

    pub fn is_shield_active(&self) -> bool {
        self.hw_available
            && self.border_visible
            && self.target_hwnd != 0
            && (self.config.enabled || self.config.lock_input)
            && self.config.lock_input
            && !self.user_wait
            && !self.esc_thawed_for_target
    }

    fn should_render_surface(&self) -> bool {
        !self.config.cursor_only
            && self.hw_available
            && self.border_hwnd != 0
            && (self.config.enabled || (self.config.lock_input && !self.user_wait))
    }

    pub fn apply_config(&mut self, cfg: OverlayConfigWire) {
        if self.config == cfg {
            return;
        }
        let prev_enabled = self.config.enabled;
        self.config = cfg;
        self.last_painted_bounds = None;
        if self.config.cursor_only || (!self.config.enabled && !self.config.lock_input) {
            self.hide();
            return;
        }
        if !self.config.enabled && prev_enabled {
            self.hide_cursor_only();
        }
        if self.target_hwnd != 0 && self.border_visible {
            self.sync_shield_interception();
            self.repaint_current_frame();
        }
    }

    pub fn set_user_wait(&mut self, waiting: bool) {
        if self.user_wait && !waiting {
            super::raw_input::end_user_wait();
        }
        self.user_wait = waiting;
        if !waiting {
            self.esc_thawed_for_target = false;
        } else {
            LAST_SHIELD_HIT_MS.store(0, Ordering::Relaxed);
        }
        if self.target_hwnd != 0 {
            if waiting && !self.config.enabled {
                // If visual border is disabled and only input lock was enabled, hide during user_wait
                if self.border_visible {
                    unsafe {
                        let _ = ShowWindow(hwnd_from_isize(self.border_hwnd), SW_HIDE);
                    }
                    self.border_visible = false;
                }
                self.sync_shield_interception();
            } else if self.border_visible {
                self.sync_shield_interception();
                self.repaint_current_frame();
            } else if !waiting && self.should_render_surface() {
                let hwnd = self.target_hwnd;
                self.show_passive_for_window(hwnd);
            }
        }
    }

    pub fn scoped_passthrough(&self) -> ScopedPassThroughGuard {
        let shield_now = self.is_shield_active();
        PASSTHROUGH_DEPTH.fetch_add(1, Ordering::SeqCst);
        if shield_now {
            set_window_click_through_style(self.border_hwnd, true);
        }
        ScopedPassThroughGuard {
            border_hwnd: self.border_hwnd,
        }
    }

    fn sync_shield_interception(&self) {
        let shield = self.is_shield_active();
        SHIELD_INTERCEPT_ACTIVE.store(shield, Ordering::Relaxed);
        let passthrough = !shield || PASSTHROUGH_DEPTH.load(Ordering::Relaxed) > 0;
        set_window_click_through_style(self.border_hwnd, passthrough);
    }

    fn hint_capsule_opacity(shield_active: bool) -> f32 {
        if !shield_active {
            return 0.0;
        }
        let hit_ms = LAST_SHIELD_HIT_MS.load(Ordering::Relaxed);
        if hit_ms == 0 {
            return 0.0;
        }
        let age = monotonic_ms().saturating_sub(hit_ms);
        if age >= SHIELD_HINT_DURATION_MS {
            return 0.0;
        }
        if age < 110 {
            (age as f32) / 110.0
        } else if age > SHIELD_HINT_DURATION_MS - 480 {
            ((SHIELD_HINT_DURATION_MS - age) as f32) / 480.0
        } else {
            1.0
        }
    }

    fn current_hint_capsule_opacity(&self) -> f32 {
        Self::hint_capsule_opacity(self.is_shield_active())
    }

    fn paint_window_frame(&mut self, root_hwnd: isize, raw_bounds: RectPx, active_l3: bool) {
        if !self.should_render_surface() || raw_bounds.width() < 6 || raw_bounds.height() < 6 {
            return;
        }
        if !window_exists(root_hwnd) || is_window_minimized(root_hwnd) {
            self.hide();
            return;
        }

        let (bounds, dpi_scale, raw_edge_boost) =
            resolve_overlay_surface_geometry(root_hwnd, raw_bounds);
        if bounds.width() < 6 || bounds.height() < 6 {
            return;
        }

        if self.target_hwnd != 0 && self.target_hwnd != root_hwnd {
            self.hide_cursor_only();
            self.esc_thawed_for_target = false;
            LAST_SHIELD_HIT_MS.store(0, Ordering::Relaxed);
        }
        self.target_hwnd = root_hwnd;
        self.active_l3 = active_l3;

        let w = bounds.width().min(8192);
        let h = bounds.height().min(8192);
        let shield_locked = self.hw_available
            && self.config.lock_input
            && !self.user_wait
            && !self.esc_thawed_for_target;
        let warm_veil = self.config.shield_style != "transparent";
        let hint_opacity = Self::hint_capsule_opacity(shield_locked);

        let glyph_mask = if hint_opacity > 0.01 {
            Some(cached_shield_hint_glyph_mask())
        } else {
            None
        };

        let border_enabled = self.config.enabled;
        let is_static_minimal =
            self.config.shimmer_intensity <= 0.001 && self.config.breathing_period_ms == 0;
        let spec = WindowFrameRasterSpec {
            width: w,
            height: h,
            base_rgb: self.config.primary_rgb,
            active_rgb: self.config.active_rgb,
            dpi_scale,
            edge_boost: if is_static_minimal {
                [1.0; 4]
            } else {
                raw_edge_boost
            },
            glow_radius_px: if border_enabled {
                if active_l3 {
                    (self.config.glow_radius_px + 4).clamp(2, 64)
                } else {
                    self.config.glow_radius_px.clamp(2, 64)
                }
            } else {
                0
            },
            rim_thickness_px: if !border_enabled {
                0.0
            } else if is_static_minimal {
                if active_l3 { 2.2 } else { 1.6 }
            } else if active_l3 {
                3.6
            } else {
                2.8
            },
            active_l3,
            breathing_period_ms: if border_enabled {
                self.config.breathing_period_ms
            } else {
                0
            },
            shimmer_period_ms: if border_enabled {
                if active_l3 && self.config.shimmer_period_ms > 0 {
                    (self.config.shimmer_period_ms * 2 / 3).max(600)
                } else {
                    self.config.shimmer_period_ms
                }
            } else {
                0
            },
            shimmer_intensity: if border_enabled {
                self.config.shimmer_intensity
            } else {
                0.0
            },
            shield_locked,
            warm_veil,
            veil_rgb: self.config.veil_rgb,
            veil_opacity: self.config.veil_opacity,
            elapsed_ms: self.started_at.elapsed().as_millis() as u64,
            hint_capsule_opacity: hint_opacity,
        };

        let ok = self
            .border_dib
            .blit(self.border_hwnd, bounds.left, bounds.top, w, h, |slice| {
                rasterize_window_frame_premultiplied_bgra(spec, glyph_mask, slice);
            });

        if ok {
            self.last_painted_bounds = Some(bounds);
            self.last_painted_shield_locked = shield_locked;
            self.last_painted_at = Some(Instant::now());
            sync_overlay_z_order(self.border_hwnd, root_hwnd, active_l3);
            if !self.border_visible {
                unsafe {
                    let _ = ShowWindow(hwnd_from_isize(self.border_hwnd), SW_SHOWNOACTIVATE);
                }
                self.border_visible = true;
            }
            self.sync_shield_interception();
            if self.cursor_visible {
                sync_overlay_z_order(self.cursor_hwnd, root_hwnd, active_l3);
            }
        }
    }

    fn repaint_current_frame(&mut self) {
        let hwnd = self.target_hwnd;
        if hwnd == 0 {
            return;
        }
        if !window_exists(hwnd) || is_window_minimized(hwnd) {
            self.hide();
            return;
        }
        if let Some(bounds) = get_extended_frame_bounds(hwnd) {
            self.paint_window_frame(hwnd, bounds, self.active_l3);
        }
    }

    /// Runs Escape detection, target-window liveness check, and guide expiration
    /// without synchronously re-rasterizing the full layered border surface.
    /// Returns `true` when the border remains active and eligible for repainting.
    pub fn poll_housekeeping(&mut self) -> bool {
        // A double Escape also dismisses passive guides after the input lease has ended.
        if (!self.marks.is_empty() || !self.guides.is_empty()) && crate::win32::raw_input::escape()
        {
            self.clear_annotations();
        } else {
            self.tick_guides();
        }
        if !self.is_active() {
            return false;
        }
        let hwnd = self.target_hwnd;
        if !window_exists(hwnd) || is_window_minimized(hwnd) {
            self.hide();
            return false;
        }

        let esc_down = unsafe { (GetAsyncKeyState(VK_ESCAPE.0 as i32) as u16 & 0x8000) != 0 };
        if esc_down && !self.was_esc_down && self.is_shield_active() {
            self.esc_thawed_for_target = true;
            LAST_SHIELD_HIT_MS.store(0, Ordering::Relaxed);
            self.sync_shield_interception();
        }
        self.was_esc_down = esc_down;
        true
    }

    /// Periodic `~30fps` tick while `is_active()` is true:
    /// - Immediately releases overlay/shield if target window closed or minimized.
    /// - Detects physical `Esc` press to unfreeze target window input immediately between tool calls.
    /// - Advances breathing micro-glow, circulating perimeter shimmer, Z-order, and hint capsule fade.
    pub fn tick(&mut self) {
        if !self.poll_housekeeping() {
            return;
        }
        self.repaint_current_frame();
    }

    /// Keeps the passive border & shield bound to `root_hwnd` without blocking an
    /// active `act` hot path on a full-window layered DIB blit when the border is
    /// already visible on the same unmoved window; the worker's 30fps idle `tick()`
    /// paints any active→passive glow transition right after the tool reply is sent.
    pub fn ensure_passive_for_window(&mut self, root_hwnd: isize) {
        if !self.should_render_surface() {
            return;
        }
        if let Some(raw_bounds) = get_extended_frame_bounds(root_hwnd) {
            let (visible_bounds, _, _) = resolve_overlay_surface_geometry(root_hwnd, raw_bounds);
            let shield_locked = self.hw_available
                && self.config.lock_input
                && !self.user_wait
                && !self.esc_thawed_for_target;
            if self.border_visible
                && self.target_hwnd == root_hwnd
                && self.last_painted_bounds == Some(visible_bounds)
                && self.last_painted_shield_locked == shield_locked
                && self.current_hint_capsule_opacity() <= 0.01
            {
                if self.active_l3 {
                    self.active_l3 = false;
                    sync_overlay_z_order(self.border_hwnd, root_hwnd, false);
                    if self.cursor_visible {
                        sync_overlay_z_order(self.cursor_hwnd, root_hwnd, false);
                    }
                }
                self.sync_shield_interception();
                return;
            }
            self.paint_window_frame(root_hwnd, raw_bounds, false);
        }
    }

    /// Breathing border + circulating shimmer for background UIA observation & actions.
    pub fn show_passive_for_window(&mut self, root_hwnd: isize) {
        if !self.should_render_surface() {
            return;
        }
        if let Some(raw_bounds) = get_extended_frame_bounds(root_hwnd) {
            let (visible_bounds, _, _) = resolve_overlay_surface_geometry(root_hwnd, raw_bounds);
            let shield_locked = self.hw_available
                && self.config.lock_input
                && !self.user_wait
                && !self.esc_thawed_for_target;
            let recently_painted = self
                .last_painted_at
                .is_some_and(|t| t.elapsed() < Duration::from_millis(28));
            // Fast path: when already passively tracking the same unmoved window within the current
            // 30fps frame window, avoid redundant full-window DIB blits on tight tool loops.
            if self.border_visible
                && self.target_hwnd == root_hwnd
                && !self.active_l3
                && recently_painted
                && self.last_painted_bounds == Some(visible_bounds)
                && self.last_painted_shield_locked == shield_locked
                && self.current_hint_capsule_opacity() <= 0.01
            {
                self.sync_shield_interception();
                return;
            }
            self.paint_window_frame(root_hwnd, raw_bounds, false);
        }
    }

    /// Stronger active target-window aura while L3 physical hardware input is active.
    pub fn show_active_l3_for_window(&mut self, root_hwnd: isize, bounds: RectPx) {
        if self.config.cursor_only {
            return;
        }
        if !self.should_render_surface() {
            return;
        }
        let (visible_bounds, _, _) = resolve_overlay_surface_geometry(root_hwnd, bounds);
        let shield_locked = self.hw_available
            && self.config.lock_input
            && !self.user_wait
            && !self.esc_thawed_for_target;
        let recently_painted = self
            .last_painted_at
            .is_some_and(|t| t.elapsed() < Duration::from_millis(28));
        if self.border_visible
            && self.target_hwnd == root_hwnd
            && self.active_l3
            && recently_painted
            && self.last_painted_bounds == Some(visible_bounds)
            && self.last_painted_shield_locked == shield_locked
            && self.current_hint_capsule_opacity() <= 0.01
        {
            self.sync_shield_interception();
            return;
        }
        self.paint_window_frame(root_hwnd, bounds, true);
    }

    #[allow(clippy::too_many_arguments)]
    fn render_cursor_at(
        &mut self,
        root_hwnd: isize,
        x: i32,
        y: i32,
        trail_from: Option<(i32, i32)>,
        trail_opacity: f32,
        ripple_progress: Option<f32>,
        tilt_rad: f32,
        force_topmost: bool,
    ) {
        if !self.hw_available
            || !self.config.enabled
            || self.cursor_hwnd == 0
            || is_window_minimized(root_hwnd)
        {
            return;
        }

        let clamped_tail = trail_from.and_then(|(fx, fy)| {
            let dx = (fx - x) as f32;
            let dy = (fy - y) as f32;
            let dist = dx.hypot(dy);
            if dist < 12.0 {
                None
            } else if dist > MAX_TRAIL_LENGTH_PX {
                let scale = MAX_TRAIL_LENGTH_PX / dist;
                Some((dx * scale, dy * scale))
            } else {
                Some((dx, dy))
            }
        });

        let (min_lx, max_lx, min_ly, max_ly) = if let Some((tx, ty)) = clamped_tail {
            (
                (-CURSOR_PADDING_PX as f32).min(tx - 8.0).floor() as i32,
                (CURSOR_ARROW_EXTENT_PX as f32).max(tx + 8.0).ceil() as i32,
                (-CURSOR_PADDING_PX as f32).min(ty - 8.0).floor() as i32,
                (CURSOR_ARROW_EXTENT_PX as f32).max(ty + 8.0).ceil() as i32,
            )
        } else {
            (
                -CURSOR_PADDING_PX,
                CURSOR_ARROW_EXTENT_PX,
                -CURSOR_PADDING_PX,
                CURSOR_ARROW_EXTENT_PX,
            )
        };

        let width = (max_lx - min_lx).max(64);
        let height = (max_ly - min_ly).max(64);
        let tip_x = (-min_lx) as f32;
        let tip_y = (-min_ly) as f32;
        let screen_left = x + min_lx;
        let screen_top = y + min_ly;

        let spec = CursorFrameSpec {
            width,
            height,
            tip_x,
            tip_y,
            cursor_rgb: rgb_u8_to_f32(self.config.cursor_rgb),
            trail_tail_offset: clamped_tail,
            trail_opacity,
            ripple_progress,
            tilt_rad,
        };

        let ok = self.cursor_dib.blit(
            self.cursor_hwnd,
            screen_left,
            screen_top,
            width,
            height,
            |slice| {
                rasterize_cursor_premultiplied_bgra(spec, slice);
            },
        );

        if ok {
            sync_overlay_z_order(self.cursor_hwnd, root_hwnd, force_topmost);
            if !self.cursor_visible {
                unsafe {
                    let _ = ShowWindow(hwnd_from_isize(self.cursor_hwnd), SW_SHOWNOACTIVATE);
                }
                self.cursor_visible = true;
            }
        }
    }

    /// Smoothly glides the HBS Ghost Agent Cursor to `(target_x, target_y)` with adaptive speed tiering.
    /// Returns elapsed animation milliseconds so post-delivery L1 UIA actions can overlap settle time.
    #[allow(clippy::too_many_arguments)]
    pub fn animate_agent_pointer(
        &mut self,
        root_hwnd: isize,
        target_x: i32,
        target_y: i32,
        pulse_click: bool,
        speed_tier: PointerSpeedTier,
        force_topmost: bool,
        ct: &CancellationToken,
    ) -> u64 {
        let _timer = crate::timing::measure(crate::timing::Phase::Pointer);
        if !self.hw_available || is_window_minimized(root_hwnd) {
            return 0;
        }
        let anim_started = Instant::now();

        if !self.border_visible || self.target_hwnd != root_hwnd {
            if force_topmost {
                if let Some(bounds) = get_extended_frame_bounds(root_hwnd) {
                    self.show_active_l3_for_window(root_hwnd, bounds);
                }
            } else {
                self.show_passive_for_window(root_hwnd);
            }
        }

        if !self.config.enabled || self.cursor_hwnd == 0 {
            return 0;
        }

        let start = self.last_cursor_pos.unwrap_or_else(|| {
            get_extended_frame_bounds(root_hwnd)
                .map(|b| {
                    (
                        b.left + 32.min(b.width() / 2),
                        b.top + 32.min(b.height() / 2),
                    )
                })
                .unwrap_or((target_x, target_y))
        });

        let dist = ((target_x - start.0) as f32).hypot((target_y - start.1) as f32);
        let (glide_ms, ripple_ms) = match speed_tier {
            PointerSpeedTier::RapidCombo | PointerSpeedTier::Compact => {
                (POINTER_GLIDE_COMPACT_MS, None)
            }
            PointerSpeedTier::Normal => (POINTER_GLIDE_NORMAL_MS, Some(POINTER_RIPPLE_NORMAL_MS)),
        };

        if dist >= POINTER_GLIDE_MIN_DIST_PX {
            if ct.is_cancelled() || crate::win32::raw_input::collision() {
                return anim_started.elapsed().as_millis() as u64;
            }
            self.render_cursor_at(
                root_hwnd,
                target_x,
                target_y,
                Some(start),
                POINTER_GLIDE_TRAIL_OPACITY,
                None,
                0.0,
                force_topmost,
            );
            pump_thread_messages_briefly();
            std::thread::sleep(Duration::from_millis(glide_ms));
        }

        if pulse_click
            && let Some(ripple_ms) = ripple_ms
            && !ct.is_cancelled()
            && !crate::win32::raw_input::collision()
        {
            self.render_cursor_at(
                root_hwnd,
                target_x,
                target_y,
                None,
                0.0,
                Some(POINTER_RIPPLE_PROGRESS),
                POINTER_RIPPLE_TILT_DEG.to_radians(),
                force_topmost,
            );
            pump_thread_messages_briefly();
            std::thread::sleep(Duration::from_millis(ripple_ms));
        }

        self.render_cursor_at(
            root_hwnd,
            target_x,
            target_y,
            None,
            0.0,
            None,
            0.0,
            force_topmost,
        );
        if self.config.cursor_only {
            self.hide_cursor_only();
        }
        self.last_cursor_pos = Some((target_x, target_y));
        pump_thread_messages_briefly();
        anim_started.elapsed().as_millis() as u64
    }

    pub fn move_agent_pointer_immediate(
        &mut self,
        root_hwnd: isize,
        x: i32,
        y: i32,
        force_topmost: bool,
    ) {
        if !self.hw_available || !self.config.enabled || self.cursor_hwnd == 0 {
            return;
        }
        let prev = self.last_cursor_pos;
        self.render_cursor_at(root_hwnd, x, y, prev, 0.65, None, 0.0, force_topmost);
        self.last_cursor_pos = Some((x, y));
        pump_thread_messages_briefly();
    }

    fn hide_cursor_only(&mut self) -> bool {
        self.last_cursor_pos = None;
        if self.cursor_hwnd != 0 && self.cursor_visible {
            unsafe {
                let _ = ShowWindow(hwnd_from_isize(self.cursor_hwnd), SW_HIDE);
            }
            self.cursor_visible = false;
            true
        } else {
            false
        }
    }

    pub fn hide(&mut self) -> bool {
        self.target_hwnd = 0;
        self.active_l3 = false;
        self.esc_thawed_for_target = false;
        self.last_painted_bounds = None;
        self.last_painted_shield_locked = false;
        self.last_painted_at = None;
        LAST_SHIELD_HIT_MS.store(0, Ordering::Relaxed);
        SHIELD_INTERCEPT_ACTIVE.store(false, Ordering::Relaxed);
        set_window_click_through_style(self.border_hwnd, true);

        let hid_cursor = self.hide_cursor_only();
        let hid_border = if self.border_hwnd != 0 && self.border_visible {
            unsafe {
                let _ = ShowWindow(hwnd_from_isize(self.border_hwnd), SW_HIDE);
            }
            self.border_visible = false;
            true
        } else {
            false
        };
        hid_cursor || hid_border
    }
}

impl Drop for OverlayBorder {
    fn drop(&mut self) {
        SHIELD_INTERCEPT_ACTIVE.store(false, Ordering::Relaxed);
        SHIELD_BORDER_HWND.store(0, Ordering::Relaxed);
        self.cursor_dib.release();
        self.border_dib.release();
        if self.cursor_hwnd != 0 {
            unsafe {
                let _ = DestroyWindow(hwnd_from_isize(self.cursor_hwnd));
            }
            self.cursor_hwnd = 0;
        }
        if self.border_hwnd != 0 {
            unsafe {
                let _ = DestroyWindow(hwnd_from_isize(self.border_hwnd));
            }
            self.border_hwnd = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rasterizes_terracotta_agent_cursor_with_white_border_and_transparent_corners() {
        let spec = CursorFrameSpec {
            width: 64,
            height: 64,
            tip_x: 28.0,
            tip_y: 28.0,
            cursor_rgb: [188.0 / 255.0, 86.0 / 255.0, 47.0 / 255.0],
            trail_tail_offset: None,
            trail_opacity: 0.0,
            ripple_progress: Some(0.35),
            tilt_rad: 0.0,
        };
        let mut buf = vec![0u8; 64 * 64 * 4];
        rasterize_cursor_premultiplied_bgra(spec, &mut buf);

        assert_eq!(&buf[0..4], &[0, 0, 0, 0]);

        let inside_idx = (36 * 64 + 38) * 4;
        let b = buf[inside_idx];
        let g = buf[inside_idx + 1];
        let r = buf[inside_idx + 2];
        let a = buf[inside_idx + 3];
        assert_eq!(a, 255);
        assert!(
            r > 170 && g > 70 && b < 65,
            "expected terracotta RGB, got ({r},{g},{b})"
        );

        let border_idx = (31 * 64 + 38) * 4;
        assert!(buf[border_idx + 3] > 120);
    }

    #[test]
    fn rasterizes_breathing_shimmer_frame_with_warm_veil_and_hint_capsule() {
        let mask = PillGlyphMask {
            width: 80,
            height: 16,
            alpha: vec![200u8; 80 * 16],
        };
        let spec = WindowFrameRasterSpec {
            width: 320,
            height: 200,
            base_rgb: [188, 86, 47],
            active_rgb: [245, 158, 11],
            dpi_scale: 1.0,
            edge_boost: [1.0; 4],
            glow_radius_px: 15,
            rim_thickness_px: 2.8,
            active_l3: false,
            breathing_period_ms: 2600,
            shimmer_period_ms: 3000,
            shimmer_intensity: 0.88,
            shield_locked: true,
            warm_veil: true,
            veil_rgb: [188, 86, 47],
            veil_opacity: 0.03,
            elapsed_ms: 700,
            hint_capsule_opacity: 1.0,
        };
        let mut buf = vec![0u8; 320 * 200 * 4];
        rasterize_window_frame_premultiplied_bgra(spec, Some(&mask), &mut buf);

        // Deep interior pixel `(160, 120)` has subtle warm-veil alpha (`~8/255`)
        let center_idx = (120 * 320 + 160) * 4;
        let center_alpha = buf[center_idx + 3];
        assert!(
            (4..=12).contains(&center_alpha),
            "expected subtle ~3% warm veil alpha, got {center_alpha}"
        );

        // Outer rim pixel `(160, 0)` has strong breathing border alpha
        let rim_idx = 160 * 4;
        assert!(buf[rim_idx + 3] > 200);

        // Top-center capsule region `(160, 24)` has frosted dark banner alpha
        let pill_idx = (24 * 320 + 160) * 4;
        assert!(buf[pill_idx + 3] > 200);
    }

    #[test]
    fn shimmer_crest_swells_glow_band_and_scales_with_hidpi_and_screen_edges() {
        // `elapsed_ms = 375` out of `3000ms` places primary shimmer head at `u = 0.125`
        // (midpoint of top edge `x = 200` on a `400x400` square window, perimeter = 1600).
        let base_spec = WindowFrameRasterSpec {
            width: 400,
            height: 400,
            base_rgb: [188, 86, 47],
            active_rgb: [245, 158, 11],
            dpi_scale: 1.0,
            edge_boost: [1.0; 4],
            glow_radius_px: 15,
            rim_thickness_px: 2.8,
            active_l3: false,
            breathing_period_ms: 2600,
            shimmer_period_ms: 3000,
            shimmer_intensity: 0.88,
            shield_locked: false,
            warm_veil: false,
            veil_rgb: [188, 86, 47],
            veil_opacity: 0.0,
            elapsed_ms: 375,
            hint_capsule_opacity: 0.0,
        };
        let mut buf_1x = vec![0u8; 400 * 400 * 4];
        rasterize_window_frame_premultiplied_bgra(base_spec, None, &mut buf_1x);

        // At `y = 10` inward: shimmer crest `(x = 200, u = 0.125)` is substantially brighter
        // than quiet baseline `(x = 400 - 11, y = 200)` at `u = 0.375` where shimmer == 0.
        let crest_alpha = buf_1x[(10 * 400 + 200) * 4 + 3];
        let quiet_alpha = buf_1x[(200 * 400 + (400 - 11)) * 4 + 3];
        assert!(
            crest_alpha > quiet_alpha + 35,
            "expected shimmer crest alpha ({crest_alpha}) >> quiet baseline alpha ({quiet_alpha})"
        );

        // Cross-sectional taper: outer spine (`y = 0`) smoothly fades through mid-rim (`y = 2`) into halo (`y = 5`)
        let spine_a = buf_1x[(0 * 400 + 200) * 4 + 3];
        let mid_rim_a = buf_1x[(2 * 400 + 200) * 4 + 3];
        let inner_halo_a = buf_1x[(5 * 400 + 200) * 4 + 3];
        assert!(
            spine_a > mid_rim_a && mid_rim_a > inner_halo_a,
            "expected smooth cross-sectional gradient {spine_a} > {mid_rim_a} > {inner_halo_a}"
        );

        // Longitudinal perimeter gradient: even outside the shimmer lobes (`right edge y=60 vs y=200`),
        // RGB channels vary smoothly along the border instead of remaining a flat constant color.
        let right_upper_r = buf_1x[(60 * 400 + 399) * 4 + 2];
        let right_mid_r = buf_1x[(200 * 400 + 399) * 4 + 2];
        assert_ne!(
            right_upper_r, right_mid_r,
            "expected longitudinal color gradient along quiet edge"
        );

        // HiDPI 2x + screen-edge boost widens physical pixel reach proportionally
        let mut hidpi_screen_spec = base_spec;
        hidpi_screen_spec.dpi_scale = 2.0;
        hidpi_screen_spec.edge_boost = [SCREEN_EDGE_PRESENCE_BOOST; 4];
        let mut buf_2x = vec![0u8; 400 * 400 * 4];
        rasterize_window_frame_premultiplied_bgra(hidpi_screen_spec, None, &mut buf_2x);

        // At `y = 28` physical px inward, 1x floating glow has faded out (`0`), while 2x screen-edge aura is clearly visible
        assert_eq!(buf_1x[(28 * 400 + 200) * 4 + 3], 0);
        assert!(
            buf_2x[(28 * 400 + 200) * 4 + 3] >= 35,
            "expected visible 2x HiDPI screen-edge glow at 28px physical depth, got {}",
            buf_2x[(28 * 400 + 200) * 4 + 3]
        );
    }

    #[test]
    fn clamps_maximized_and_snapped_overhang_to_visible_work_area() {
        let mon = RectPx {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1440,
        };
        let work = RectPx {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1392,
        };
        let raw_maximized = RectPx {
            left: -8,
            top: -8,
            right: 2568,
            bottom: 1400,
        };
        let (clamped, boost) = clamp_overlay_bounds_and_edge_boost(raw_maximized, mon, work, true);
        assert_eq!(clamped, work);
        assert_eq!(boost, [SCREEN_EDGE_PRESENCE_BOOST; 4]);

        // Left-snapped window gets screen boost on top/bottom/left, normal 1.0 on interior right edge
        let raw_left_snap = RectPx {
            left: -7,
            top: 0,
            right: 1280,
            bottom: 1392,
        };
        let (snap_clamped, snap_boost) =
            clamp_overlay_bounds_and_edge_boost(raw_left_snap, mon, work, false);
        assert_eq!(
            snap_clamped,
            RectPx {
                left: 0,
                top: 0,
                right: 1280,
                bottom: 1392
            }
        );
        assert_eq!(
            snap_boost,
            [
                SCREEN_EDGE_PRESENCE_BOOST,
                1.0,
                SCREEN_EDGE_PRESENCE_BOOST,
                SCREEN_EDGE_PRESENCE_BOOST
            ]
        );
    }
}
