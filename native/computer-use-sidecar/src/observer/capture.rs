// SPDX-License-Identifier: MPL-2.0

use std::time::{Duration, Instant};

use base64::Engine as _;
use libwebp_sys as webp;
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS,
    DeleteDC, DeleteObject, GetDC, ReleaseDC, SelectObject,
};
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::core::Interface;

use crate::protocol::{ObserveSurface, TargetSizingSpec};
use crate::win32::{
    OwnedPopupWindow, RectPx, VirtualDesktopMetrics, get_extended_frame_bounds,
    get_window_raw_rect, hwnd_from_isize, window_exists,
};

const WGC_FRAME_BUDGET: Duration = Duration::from_millis(200);
const WGC_RESIZE_FRAME_BUDGET: Duration = Duration::from_millis(90);
const WGC_SATURATED_REFRESH_BUDGET: Duration = Duration::from_millis(40);
const WGC_FAST_POLL_SLICE: Duration = Duration::from_millis(1);
const WGC_SLOW_POLL_SLICE: Duration = Duration::from_millis(5);
const WGC_POOL_BUFFER_COUNT: u32 = 2;
const MAX_POPUP_CANVAS_SPAN_PX: i32 = 5120;
pub const PERSISTENT_WGC_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

fn pool_was_saturated(drained: usize, resized: bool) -> bool {
    !resized && drained >= WGC_POOL_BUFFER_COUNT as usize
}

pub struct SharedD3dDevice {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt_device: IDirect3DDevice,
}

impl SharedD3dDevice {
    pub fn create() -> Result<Self, String> {
        unsafe {
            let mut device = None;
            let mut context = None;
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .map_err(|e| format!("D3D11CreateDevice failed: {e}"))?;
            let device =
                device.ok_or_else(|| "D3D11CreateDevice returned null device".to_string())?;
            let context =
                context.ok_or_else(|| "D3D11CreateDevice returned null context".to_string())?;
            let dxgi: IDXGIDevice = device
                .cast()
                .map_err(|e| format!("ID3D11Device::cast<IDXGIDevice> failed: {e}"))?;
            let inspectable = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)
                .map_err(|e| format!("CreateDirect3D11DeviceFromDXGIDevice failed: {e}"))?;
            let winrt_device: IDirect3DDevice = inspectable
                .cast()
                .map_err(|e| format!("cast<IDirect3DDevice> failed: {e}"))?;
            Ok(Self {
                device,
                context,
                winrt_device,
            })
        }
    }

    pub fn is_healthy(&self) -> bool {
        unsafe { self.device.GetDeviceRemovedReason().is_ok() }
    }
}

#[derive(Debug, Clone)]
pub struct BgraFrame {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct CanvasCaptureResult {
    pub canvas_rect: RectPx,
    pub master_bgra: BgraFrame,
    pub included_popups: Vec<OwnedPopupWindow>,
}

fn capture_via_wgc(d3d: &SharedD3dDevice, hwnd: isize) -> Result<BgraFrame, String> {
    if !GraphicsCaptureSession::IsSupported().unwrap_or(false) {
        return Err("WGC not supported".to_string());
    }
    let interop: IGraphicsCaptureItemInterop =
        windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .map_err(|e| format!("IGraphicsCaptureItemInterop factory: {e}"))?;
    let item: GraphicsCaptureItem = unsafe {
        interop
            .CreateForWindow(hwnd_from_isize(hwnd))
            .map_err(|e| format!("CreateForWindow: {e}"))?
    };
    capture_item(d3d, item)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CaptureTarget {
    Window(isize),
    Monitor(isize),
}

impl CaptureTarget {
    fn alive(self) -> bool {
        match self {
            Self::Window(hwnd) => window_exists(hwnd),
            Self::Monitor(handle) => crate::win32::monitor::displays()
                .iter()
                .any(|m| m.handle.0 as isize == handle),
        }
    }
}

pub(super) fn capture_monitor(
    d3d: &SharedD3dDevice,
    pool: &mut Option<PersistentWgcCapture>,
    handle: windows::Win32::Graphics::Gdi::HMONITOR,
) -> Result<BgraFrame, String> {
    capture_pooled(d3d, pool, CaptureTarget::Monitor(handle.0 as isize))
}

fn capture_pooled(
    d3d: &SharedD3dDevice,
    pool: &mut Option<PersistentWgcCapture>,
    target: CaptureTarget,
) -> Result<BgraFrame, String> {
    reuse_or_start(
        pool,
        |s| s.target == target,
        |s| s.capture_or_refresh(d3d),
        || PersistentWgcCapture::start(d3d, target),
    )
}

fn reuse_or_start<T, F>(
    pool: &mut Option<T>,
    matches: impl FnOnce(&T) -> bool,
    refresh: impl FnOnce(&mut T) -> Result<F, String>,
    start: impl FnOnce() -> Result<(T, F), String>,
) -> Result<F, String> {
    if let Some(session) = pool.as_mut() {
        if matches(session) {
            if let Ok(frame) = refresh(session) {
                return Ok(frame);
            }
        }
    }
    // Drop the old session and staging texture before allocating replacements.
    *pool = None;
    let (session, frame) = start()?;
    *pool = Some(session);
    Ok(frame)
}

#[test]
fn monitor_sessions_reuse_switch_and_release_on_failure() {
    use std::rc::Rc;
    let first = Rc::new(CaptureTarget::Monitor(9));
    let mut slot = Some(first.clone());
    let read = |s: &mut Rc<CaptureTarget>| Ok(**s);
    let result = reuse_or_start(
        &mut slot,
        |s| **s == CaptureTarget::Monitor(9),
        read,
        || panic!("cold start"),
    );
    assert_eq!(result.unwrap(), *first);
    let next = CaptureTarget::Window(9);
    reuse_or_start(
        &mut slot,
        |s| **s == next,
        read,
        || {
            assert_eq!(Rc::strong_count(&first), 1);
            Ok((Rc::new(next), next))
        },
    )
    .unwrap();
    let failed: Result<(), String> = reuse_or_start(
        &mut slot,
        |_| true,
        |_| Err("closed".into()),
        || Err("offline".into()),
    );
    assert!(failed.is_err() && slot.is_none());
}

fn capture_item(d3d: &SharedD3dDevice, item: GraphicsCaptureItem) -> Result<BgraFrame, String> {
    let size: SizeInt32 = item.Size().map_err(|e| format!("item.Size: {e}"))?;
    if size.Width <= 0 || size.Height <= 0 {
        return Err("WGC item has zero size".to_string());
    }

    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &d3d.winrt_device,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        1,
        size,
    )
    .map_err(|e| format!("CreateFreeThreaded: {e}"))?;
    let session = pool
        .CreateCaptureSession(&item)
        .map_err(|e| format!("CreateCaptureSession: {e}"))?;

    // Gracefully ignored if running on an older Windows 10 build lacking IGraphicsCaptureSession2/3.
    let _ = session.SetIsCursorCaptureEnabled(false);
    let _ = session.SetIsBorderRequired(false);

    if let Err(e) = session.StartCapture() {
        let _ = session.Close();
        let _ = pool.Close();
        return Err(format!("StartCapture: {e}"));
    }

    let deadline = Instant::now() + WGC_FRAME_BUDGET;
    let mut captured_frame = None;
    let mut poll_attempt = 0u32;
    while Instant::now() < deadline {
        if let Ok(frame) = pool.TryGetNextFrame() {
            captured_frame = Some(frame);
            break;
        }
        poll_attempt += 1;
        std::thread::sleep(if poll_attempt <= 8 {
            WGC_FAST_POLL_SLICE
        } else {
            WGC_SLOW_POLL_SLICE
        });
    }

    let Some(frame) = captured_frame else {
        let _ = session.Close();
        let _ = pool.Close();
        return Err("WGC frame timed out".to_string());
    };

    let read_res = (|| -> Result<BgraFrame, String> {
        let content_size = frame
            .ContentSize()
            .map_err(|e| format!("ContentSize: {e}"))?;
        let surface = frame.Surface().map_err(|e| format!("Surface: {e}"))?;
        let access: IDirect3DDxgiInterfaceAccess = surface
            .cast()
            .map_err(|e| format!("IDirect3DDxgiInterfaceAccess: {e}"))?;
        let texture: ID3D11Texture2D = unsafe {
            access
                .GetInterface()
                .map_err(|e| format!("GetInterface<ID3D11Texture2D>: {e}"))?
        };
        readback_d3d_texture(
            d3d,
            &texture,
            content_size.Width.max(1) as u32,
            content_size.Height.max(1) as u32,
        )
    })();

    let _ = frame.Close();
    let _ = session.Close();
    let _ = pool.Close();
    read_res
}

fn readback_wgc_frame(
    d3d: &SharedD3dDevice,
    staging_cache: &mut Option<(u32, u32, u32, ID3D11Texture2D)>,
    frame: &windows::Graphics::Capture::Direct3D11CaptureFrame,
) -> Result<BgraFrame, String> {
    let content_size = frame
        .ContentSize()
        .map_err(|e| format!("ContentSize: {e}"))?;
    let surface = frame.Surface().map_err(|e| format!("Surface: {e}"))?;
    let access: IDirect3DDxgiInterfaceAccess = surface
        .cast()
        .map_err(|e| format!("IDirect3DDxgiInterfaceAccess: {e}"))?;
    let texture: ID3D11Texture2D = unsafe {
        access
            .GetInterface()
            .map_err(|e| format!("GetInterface<ID3D11Texture2D>: {e}"))?
    };
    readback_d3d_texture_cached(
        d3d,
        staging_cache,
        &texture,
        content_size.Width.max(1) as u32,
        content_size.Height.max(1) as u32,
    )
}

pub(super) enum PostFramePoll {
    Fresh(BgraFrame),
    Discarded,
    Empty,
}

/// Reusable live WGC session bound to the currently controlled target so consecutive
/// pixel observations read the latest DWM frame in ~1–3ms instead of paying 15–45ms
/// session startup overhead per call. Closed automatically on `turn_ended`, window switch,
/// idle timeout, or worker shutdown.
pub struct PersistentWgcCapture {
    pub(super) target: CaptureTarget,
    item: GraphicsCaptureItem,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    pool_size: SizeInt32,
    staging_cache: Option<(u32, u32, u32, ID3D11Texture2D)>,
    last_frame: BgraFrame,
    last_used: Instant,
}

impl PersistentWgcCapture {
    pub(super) fn start(
        d3d: &SharedD3dDevice,
        target: CaptureTarget,
    ) -> Result<(Self, BgraFrame), String> {
        if !GraphicsCaptureSession::IsSupported().unwrap_or(false) {
            return Err("WGC not supported".to_string());
        }
        let interop: IGraphicsCaptureItemInterop =
            windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                .map_err(|e| format!("IGraphicsCaptureItemInterop factory: {e}"))?;
        let item: GraphicsCaptureItem = unsafe {
            match target {
                CaptureTarget::Window(hwnd) => interop.CreateForWindow(hwnd_from_isize(hwnd)),
                CaptureTarget::Monitor(handle) => interop
                    .CreateForMonitor(windows::Win32::Graphics::Gdi::HMONITOR(handle as *mut _)),
            }
            .map_err(|e| format!("WGC capture item: {e}"))?
        };
        let size: SizeInt32 = item.Size().map_err(|e| format!("item.Size: {e}"))?;
        if size.Width <= 0 || size.Height <= 0 {
            return Err("WGC item has zero size".to_string());
        }

        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &d3d.winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            WGC_POOL_BUFFER_COUNT as i32,
            size,
        )
        .map_err(|e| format!("CreateFreeThreaded: {e}"))?;
        let session = match pool.CreateCaptureSession(&item) {
            Ok(s) => s,
            Err(e) => {
                let _ = pool.Close();
                return Err(format!("CreateCaptureSession: {e}"));
            }
        };

        let _ = session.SetIsCursorCaptureEnabled(false);
        let _ = session.SetIsBorderRequired(false);

        if let Err(e) = session.StartCapture() {
            let _ = session.Close();
            let _ = pool.Close();
            return Err(format!("StartCapture: {e}"));
        }

        let deadline = Instant::now() + WGC_FRAME_BUDGET;
        let mut captured_frame = None;
        let mut poll_attempt = 0u32;
        while Instant::now() < deadline {
            if let Ok(frame) = pool.TryGetNextFrame() {
                captured_frame = Some(frame);
                break;
            }
            poll_attempt += 1;
            std::thread::sleep(if poll_attempt <= 8 {
                WGC_FAST_POLL_SLICE
            } else {
                WGC_SLOW_POLL_SLICE
            });
        }

        let Some(frame) = captured_frame else {
            let _ = session.Close();
            let _ = pool.Close();
            return Err("WGC frame timed out".to_string());
        };

        let mut staging_cache = None;
        let read_res = readback_wgc_frame(d3d, &mut staging_cache, &frame);
        let _ = frame.Close();

        match read_res {
            Ok(initial) => {
                let sess = Self {
                    target,
                    item,
                    pool,
                    session,
                    pool_size: size,
                    staging_cache,
                    last_frame: initial.clone(),
                    last_used: Instant::now(),
                };
                Ok((sess, initial))
            }
            Err(e) => {
                let _ = session.Close();
                let _ = pool.Close();
                Err(e)
            }
        }
    }

    /// Release queued pre-settle surfaces, including a saturated two-buffer pool.
    pub(super) fn flush_pending(&self) {
        while let Ok(frame) = self.pool.TryGetNextFrame() {
            let _ = frame.Close();
        }
    }

    pub(super) fn poll_post_frame(
        &mut self,
        d3d: &SharedD3dDevice,
        earliest: i64,
    ) -> Result<PostFramePoll, String> {
        let mut newest = None;
        while let Ok(frame) = self.pool.TryGetNextFrame() {
            if let Some(old) = newest.replace(frame) {
                let _ = old.Close();
            }
        }
        let Some(frame) = newest else {
            return Ok(PostFramePoll::Empty);
        };
        if !frame
            .SystemRelativeTime()
            .is_ok_and(|t| t.Duration >= earliest)
        {
            let _ = frame.Close();
            return Ok(PostFramePoll::Discarded);
        }
        let res = readback_wgc_frame(d3d, &mut self.staging_cache, &frame);
        let _ = frame.Close();
        let image = res?;
        if (image.width, image.height)
            != (self.pool_size.Width as u32, self.pool_size.Height as u32)
        {
            return Err("Capture target resized".into());
        }
        self.last_used = Instant::now();
        Ok(PostFramePoll::Fresh(image))
    }

    pub(super) fn record_last_frame(&mut self, frame: &BgraFrame) {
        self.last_frame = frame.clone();
        self.last_used = Instant::now();
    }

    pub(super) fn capture_or_refresh(
        &mut self,
        d3d: &SharedD3dDevice,
    ) -> Result<BgraFrame, String> {
        if !self.target.alive() {
            return Err("Target window closed".to_string());
        }
        let cur_size = self
            .item
            .Size()
            .map_err(|e| format!("Persistent WGC item.Size: {e}"))?;
        if cur_size.Width <= 0 || cur_size.Height <= 0 {
            return Err("Persistent WGC item became zero-sized".to_string());
        }

        let resized =
            cur_size.Width != self.pool_size.Width || cur_size.Height != self.pool_size.Height;
        if resized {
            self.pool
                .Recreate(
                    &d3d.winrt_device,
                    DirectXPixelFormat::B8G8R8A8UIntNormalized,
                    WGC_POOL_BUFFER_COUNT as i32,
                    cur_size,
                )
                .map_err(|e| format!("Direct3D11CaptureFramePool::Recreate: {e}"))?;
            self.pool_size = cur_size;
            self.staging_cache = None;
        }

        // Drain all queued frames to always pick the freshest composited DWM surface
        let mut drained = 0usize;
        let mut newest = None;
        while let Ok(f) = self.pool.TryGetNextFrame() {
            drained += 1;
            if let Some(older) = newest.replace(f) {
                let _ = older.Close();
            }
        }

        if pool_was_saturated(drained, resized) {
            // A full 2-buffer WinRT pool stops accepting newer DWM frames until freed.
            // Release all buffers now and briefly poll for the live post-action frame.
            if let Some(stale) = newest.take() {
                let read_res = readback_wgc_frame(d3d, &mut self.staging_cache, &stale);
                let _ = stale.Close();
                let fallback = read_res?;
                let deadline = Instant::now() + WGC_SATURATED_REFRESH_BUDGET;
                while Instant::now() < deadline {
                    std::thread::sleep(WGC_FAST_POLL_SLICE);
                    while let Ok(f) = self.pool.TryGetNextFrame() {
                        if let Some(older) = newest.replace(f) {
                            let _ = older.Close();
                        }
                    }
                    if newest.is_some() {
                        break;
                    }
                }
                if let Some(fresh) = newest {
                    let res = readback_wgc_frame(d3d, &mut self.staging_cache, &fresh);
                    let _ = fresh.Close();
                    let bgra = res?;
                    self.last_frame = bgra.clone();
                    self.last_used = Instant::now();
                    return Ok(bgra);
                }
                self.last_frame = fallback.clone();
                self.last_used = Instant::now();
                return Ok(fallback);
            }
        }

        if newest.is_none() {
            let poll_budget = if resized {
                WGC_RESIZE_FRAME_BUDGET
            } else {
                Duration::from_millis(20)
            };
            let deadline = Instant::now() + poll_budget;
            while Instant::now() < deadline {
                std::thread::sleep(WGC_FAST_POLL_SLICE);
                while let Ok(f) = self.pool.TryGetNextFrame() {
                    if let Some(older) = newest.replace(f) {
                        let _ = older.Close();
                    }
                }
                if newest.is_some() {
                    break;
                }
            }
        }

        if let Some(frame) = newest {
            let res = readback_wgc_frame(d3d, &mut self.staging_cache, &frame);
            let _ = frame.Close();
            let bgra = res?;
            self.last_frame = bgra.clone();
            self.last_used = Instant::now();
            Ok(bgra)
        } else if resized {
            Err("WGC resize did not yield a fresh frame within budget".to_string())
        } else {
            // Static window: DWM only pushes frames on surface updates, so last_frame is pixel-exact
            self.last_used = Instant::now();
            Ok(self.last_frame.clone())
        }
    }

    pub fn is_idle(&self, max_idle: Duration) -> bool {
        self.last_used.elapsed() >= max_idle || !self.target.alive()
    }
}

impl Drop for PersistentWgcCapture {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

pub fn evict_idle_wgc_session(wgc_slot: &mut Option<PersistentWgcCapture>, max_idle: Duration) {
    if wgc_slot.as_ref().is_some_and(|s| s.is_idle(max_idle)) {
        *wgc_slot = None;
    }
}

fn readback_d3d_texture_cached(
    d3d: &SharedD3dDevice,
    staging_cache: &mut Option<(u32, u32, u32, ID3D11Texture2D)>,
    texture: &ID3D11Texture2D,
    req_w: u32,
    req_h: u32,
) -> Result<BgraFrame, String> {
    unsafe {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        texture.GetDesc(&mut desc);
        let w = req_w.min(desc.Width);
        let h = req_h.min(desc.Height);
        if w == 0 || h == 0 {
            return Err("Zero-sized D3D11 frame".to_string());
        }
        let fmt_key = desc.Format.0 as u32;
        let reuse = staging_cache.as_ref().is_some_and(|(cw, ch, cf, _)| {
            *cw == desc.Width && *ch == desc.Height && *cf == fmt_key
        });
        if !reuse {
            desc.Usage = D3D11_USAGE_STAGING;
            desc.BindFlags = 0;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            desc.MiscFlags = 0;
            let mut staging = None;
            d3d.device
                .CreateTexture2D(&desc, None, Some(&mut staging))
                .map_err(|e| format!("CreateTexture2D(staging): {e}"))?;
            let staging = staging.ok_or_else(|| "Null staging texture".to_string())?;
            *staging_cache = Some((desc.Width, desc.Height, fmt_key, staging));
        }
        let staging = &staging_cache.as_ref().expect("staging initialized").3;
        d3d.context.CopyResource(staging, texture);

        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        d3d.context
            .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
            .map_err(|e| format!("ID3D11DeviceContext::Map: {e}"))?;
        if mapped.pData.is_null() {
            d3d.context.Unmap(staging, 0);
            return Err("Null mapped subresource data".to_string());
        }
        let pitch = mapped.RowPitch as usize;
        let row_bytes = (w as usize) * 4;
        let mut out = vec![0u8; row_bytes * (h as usize)];
        let src = mapped.pData as *const u8;
        for y in 0..(h as usize) {
            core::ptr::copy_nonoverlapping(
                src.add(y * pitch),
                out.as_mut_ptr().add(y * row_bytes),
                row_bytes,
            );
        }
        d3d.context.Unmap(staging, 0);
        Ok(BgraFrame {
            width: w,
            height: h,
            pixels: out,
        })
    }
}

fn readback_d3d_texture(
    d3d: &SharedD3dDevice,
    texture: &ID3D11Texture2D,
    req_w: u32,
    req_h: u32,
) -> Result<BgraFrame, String> {
    let mut one_shot = None;
    readback_d3d_texture_cached(d3d, &mut one_shot, texture, req_w, req_h)
}

/// Captures a window via `PrintWindow(PW_RENDERFULLCONTENT)` (falling back to `0`),
/// cropping `GetWindowRect` to `DWMWA_EXTENDED_FRAME_BOUNDS` so invisible DWM shadow borders
/// (~7px@1x) are stripped and coordinates align 1:1 with WGC.
fn capture_via_print_window(hwnd: isize) -> Result<BgraFrame, String> {
    let raw_rect = get_window_raw_rect(hwnd).ok_or_else(|| "GetWindowRect failed".to_string())?;
    let ext_rect = get_extended_frame_bounds(hwnd).unwrap_or(raw_rect);
    let raw_w = raw_rect.width();
    let raw_h = raw_rect.height();
    if raw_w <= 0 || raw_h <= 0 {
        return Err("Window has empty raw rect".to_string());
    }

    unsafe {
        let screen_dc = GetDC(None);
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: core::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: raw_w,
                biHeight: -raw_h, // top-down BGRA
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = core::ptr::null_mut();
        let dib = CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
            .map_err(|e| {
                let _ = DeleteDC(mem_dc);
                let _ = ReleaseDC(None, screen_dc);
                format!("CreateDIBSection: {e}")
            })?;
        let old = SelectObject(mem_dc, dib.into());

        let total_bytes = (raw_w as usize) * (raw_h as usize) * 4;
        let buf_slice = core::slice::from_raw_parts_mut(bits as *mut u8, total_bytes);
        buf_slice.fill(0);

        const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);
        let h = hwnd_from_isize(hwnd);
        let mut ok = PrintWindow(h, mem_dc, PW_RENDERFULLCONTENT).as_bool();
        let mut has_nonzero = ok && buf_slice.iter().any(|&b| b != 0);
        if !has_nonzero {
            buf_slice.fill(0);
            ok = PrintWindow(h, mem_dc, PRINT_WINDOW_FLAGS(0)).as_bool();
            has_nonzero = ok && buf_slice.iter().any(|&b| b != 0);
        }

        let raw_copy = if has_nonzero {
            Some(buf_slice.to_vec())
        } else {
            None
        };

        let _ = SelectObject(mem_dc, old);
        let _ = DeleteObject(dib.into());
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);

        let Some(mut raw_pixels) = raw_copy else {
            return Err("PrintWindow returned empty frame".to_string());
        };

        // Classic GDI controls often write RGB with alpha=0. Ensure opaque alpha when needed.
        let any_alpha = raw_pixels.chunks_exact(4).any(|px| px[3] != 0);
        if !any_alpha {
            for px in raw_pixels.chunks_exact_mut(4) {
                px[3] = 255;
            }
        } else {
            for px in raw_pixels.chunks_exact_mut(4) {
                if px[3] == 0 && (px[0] != 0 || px[1] != 0 || px[2] != 0) {
                    px[3] = 255;
                }
            }
        }

        // Crop raw_rect to ext_rect
        let crop_rect = ext_rect.intersect(raw_rect);
        if crop_rect.is_empty() {
            return Ok(BgraFrame {
                width: raw_w as u32,
                height: raw_h as u32,
                pixels: raw_pixels,
            });
        }
        let off_x = (crop_rect.left - raw_rect.left) as usize;
        let off_y = (crop_rect.top - raw_rect.top) as usize;
        let out_w = crop_rect.width() as usize;
        let out_h = crop_rect.height() as usize;
        let mut cropped = vec![0u8; out_w * out_h * 4];
        let src_stride = (raw_w as usize) * 4;
        let dst_stride = out_w * 4;
        for row in 0..out_h {
            let src_start = (off_y + row) * src_stride + off_x * 4;
            let dst_start = row * dst_stride;
            cropped[dst_start..dst_start + dst_stride]
                .copy_from_slice(&raw_pixels[src_start..src_start + dst_stride]);
        }

        Ok(BgraFrame {
            width: out_w as u32,
            height: out_h as u32,
            pixels: cropped,
        })
    }
}

pub fn capture_single_window_bgra_with_pool(
    d3d_slot: &mut Option<SharedD3dDevice>,
    wgc_slot: &mut Option<PersistentWgcCapture>,
    hwnd: isize,
    use_persistent_pool: bool,
) -> Result<BgraFrame, String> {
    if d3d_slot.as_ref().is_none_or(|d| !d.is_healthy()) {
        *wgc_slot = None;
        *d3d_slot = SharedD3dDevice::create().ok();
    }
    if let Some(ref d3d) = *d3d_slot {
        if use_persistent_pool {
            if let Ok(frame) = capture_pooled(d3d, wgc_slot, CaptureTarget::Window(hwnd)) {
                return Ok(frame);
            }
        } else if let Ok(frame) = capture_via_wgc(d3d, hwnd) {
            return Ok(frame);
        }
    }
    capture_via_print_window(hwnd)
}

/// Blits `src` (representing physical `src_bounds`) onto `canvas` (representing `canvas_rect`)
/// using Premultiplied Alpha over neutral dark-gray canvas backing.
fn blit_premultiplied_bgra(
    canvas: &mut [u8],
    canvas_rect: RectPx,
    src: &BgraFrame,
    src_bounds: RectPx,
) {
    let clipped = src_bounds.intersect(canvas_rect);
    if clipped.is_empty() {
        return;
    }
    let canvas_w = canvas_rect.width() as usize;
    let src_w = src.width as usize;
    let src_h = src.height as usize;

    let dst_x0 = (clipped.left - canvas_rect.left) as usize;
    let dst_y0 = (clipped.top - canvas_rect.top) as usize;
    let src_x0 = (clipped.left - src_bounds.left).max(0) as usize;
    let src_y0 = (clipped.top - src_bounds.top).max(0) as usize;

    let copy_w = (clipped.width() as usize).min(src_w.saturating_sub(src_x0));
    let copy_h = (clipped.height() as usize).min(src_h.saturating_sub(src_y0));

    for row in 0..copy_h {
        let s_row = src_y0 + row;
        let d_row = dst_y0 + row;
        for col in 0..copy_w {
            let s_idx = (s_row * src_w + (src_x0 + col)) * 4;
            let d_idx = (d_row * canvas_w + (dst_x0 + col)) * 4;
            let sa = src.pixels[s_idx + 3] as u16;
            if sa == 255 {
                canvas[d_idx..d_idx + 4].copy_from_slice(&src.pixels[s_idx..s_idx + 4]);
            } else if sa > 0 {
                let inv = 255u16 - sa;
                // Handle both straight and premultiplied sources safely by clamping channel <= 255
                for ch in 0..3 {
                    let s_val = src.pixels[s_idx + ch] as u16;
                    let d_val = canvas[d_idx + ch] as u16;
                    let pm_s = if s_val > sa {
                        (s_val * sa) / 255
                    } else {
                        s_val
                    };
                    canvas[d_idx + ch] = (pm_s + (d_val * inv) / 255).min(255) as u8;
                }
                canvas[d_idx + 3] = 255;
            }
        }
    }
}

fn scale_bgra_if_dpi_virtualized(frame: BgraFrame, expected_bounds: RectPx) -> BgraFrame {
    let ew = expected_bounds.width().max(0) as u32;
    let eh = expected_bounds.height().max(0) as u32;
    if ew == 0 || eh == 0 || (frame.width == ew && frame.height == eh) {
        return frame;
    }
    if frame.width == 0 || frame.height == 0 {
        return frame;
    }
    let scale_x = (ew as f64) / (frame.width as f64);
    let scale_y = (eh as f64) / (frame.height as f64);
    // DPI-virtualized (System / Unaware) windows capture at logical size (< physical bounds)
    // with matching aspect ratio; stretch to physical bounds so 0..1000 coordinates stay exact.
    if scale_x > 1.04 && (scale_x - scale_y).abs() <= 0.06 {
        if let Ok(pixels) = resample_pixels::<false>(&frame, ew, eh) {
            return BgraFrame {
                width: ew,
                height: eh,
                pixels,
            };
        }
    }
    frame
}

/// Captures `root_hwnd` and active owned popups onto bounded union canvas `R_canvas`
/// filled with neutral dark-gray (`#2A2A2E`) without leaking surrounding desktop windows.
pub fn capture_composited_canvas_with_pool(
    d3d_slot: &mut Option<SharedD3dDevice>,
    wgc_slot: &mut Option<PersistentWgcCapture>,
    root_hwnd: isize,
    surface: ObserveSurface,
    popups: &[OwnedPopupWindow],
) -> Result<CanvasCaptureResult, String> {
    let vdesk = VirtualDesktopMetrics::query().rect();
    let root_bounds = get_extended_frame_bounds(root_hwnd)
        .ok_or_else(|| "Unable to read target window extended bounds".to_string())?
        .intersect(vdesk);
    if root_bounds.is_empty() && popups.is_empty() {
        return Err("Target window has empty visible bounds on virtual desktop".to_string());
    }

    let mut included_popups = Vec::new();
    let mut canvas_rect = if surface == ObserveSurface::Popup && !popups.is_empty() {
        RectPx {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        }
    } else {
        root_bounds
    };

    for p in popups {
        let pb = p.bounds.intersect(vdesk);
        if pb.is_empty() {
            continue;
        }
        let candidate = canvas_rect.union(pb);
        if candidate.width() <= MAX_POPUP_CANVAS_SPAN_PX
            && candidate.height() <= MAX_POPUP_CANVAS_SPAN_PX
        {
            canvas_rect = candidate;
            included_popups.push(p.clone());
        }
    }

    if canvas_rect.is_empty() {
        canvas_rect = root_bounds;
    }
    if canvas_rect.is_empty() {
        return Err("Computed canvas rect is empty".to_string());
    }

    let cw = canvas_rect.width() as u32;
    let ch = canvas_rect.height() as u32;

    // Zero-extra-allocation fast path when capturing the main window alone at 1:1 size
    if surface == ObserveSurface::Main && included_popups.is_empty() && canvas_rect == root_bounds {
        let mut root_frame = scale_bgra_if_dpi_virtualized(
            capture_single_window_bgra_with_pool(d3d_slot, wgc_slot, root_hwnd, true)?,
            root_bounds,
        );
        if root_frame.width == cw && root_frame.height == ch {
            const BACKING: [u16; 3] = [46, 42, 42]; // #2A2A2E in BGR
            for px in root_frame.pixels.chunks_exact_mut(4) {
                let sa = px[3] as u16;
                if sa == 255 {
                    continue;
                } else if sa == 0 {
                    px[0] = BACKING[0] as u8;
                    px[1] = BACKING[1] as u8;
                    px[2] = BACKING[2] as u8;
                    px[3] = 255;
                } else {
                    let inv = 255u16 - sa;
                    for ch_idx in 0..3 {
                        let s_val = px[ch_idx] as u16;
                        let pm_s = if s_val > sa {
                            (s_val * sa) / 255
                        } else {
                            s_val
                        };
                        px[ch_idx] = (pm_s + (BACKING[ch_idx] * inv) / 255).min(255) as u8;
                    }
                    px[3] = 255;
                }
            }
            return Ok(CanvasCaptureResult {
                canvas_rect,
                master_bgra: root_frame,
                included_popups,
            });
        }
        let mut canvas_pixels = vec![0u8; (cw as usize) * (ch as usize) * 4];
        for px in canvas_pixels.chunks_exact_mut(4) {
            px[0] = 46;
            px[1] = 42;
            px[2] = 42;
            px[3] = 255;
        }
        blit_premultiplied_bgra(&mut canvas_pixels, canvas_rect, &root_frame, root_bounds);
        return Ok(CanvasCaptureResult {
            canvas_rect,
            master_bgra: BgraFrame {
                width: cw,
                height: ch,
                pixels: canvas_pixels,
            },
            included_popups,
        });
    }

    let mut canvas_pixels = vec![0u8; (cw as usize) * (ch as usize) * 4];
    // Neutral dark-gray solid fill BGRA(46, 42, 42, 255) = #2A2A2E
    for px in canvas_pixels.chunks_exact_mut(4) {
        px[0] = 46;
        px[1] = 42;
        px[2] = 42;
        px[3] = 255;
    }

    let mut any_drawn = false;
    if surface == ObserveSurface::Main || included_popups.is_empty() {
        if let Ok(raw_root_frame) =
            capture_single_window_bgra_with_pool(d3d_slot, wgc_slot, root_hwnd, true)
        {
            let root_frame = scale_bgra_if_dpi_virtualized(raw_root_frame, root_bounds);
            blit_premultiplied_bgra(&mut canvas_pixels, canvas_rect, &root_frame, root_bounds);
            any_drawn = true;
        }
    }

    // EnumWindows returns top-to-bottom Z-order; composite bottom-to-top so top popups win.
    for popup in included_popups.iter().rev() {
        if let Ok(p_frame) =
            capture_single_window_bgra_with_pool(d3d_slot, wgc_slot, popup.hwnd, false)
        {
            blit_premultiplied_bgra(&mut canvas_pixels, canvas_rect, &p_frame, popup.bounds);
            any_drawn = true;
        }
    }

    if !any_drawn {
        return Err("Failed to capture pixels for target window or its popups".to_string());
    }

    Ok(CanvasCaptureResult {
        canvas_rect,
        master_bgra: BgraFrame {
            width: cw,
            height: ch,
            pixels: canvas_pixels,
        },
        included_popups,
    })
}

/// Crops `[x, y, w, h]` directly from a cached `1:1` BGRA8 master frame in `< 2ms`.
pub fn crop_bgra_subrect(
    src: &BgraFrame,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
) -> Result<BgraFrame, String> {
    if src.width == 0 || src.height == 0 || w == 0 || h == 0 {
        return Err("Cannot crop an empty frame or rectangle".to_string());
    }
    let x0 = x.min(src.width.saturating_sub(1));
    let y0 = y.min(src.height.saturating_sub(1));
    let cw = w.min(src.width - x0);
    let ch = h.min(src.height - y0);

    let src_stride = (src.width as usize) * 4;
    let dst_stride = (cw as usize) * 4;
    let mut out = vec![0u8; dst_stride * (ch as usize)];
    for row in 0..(ch as usize) {
        let s_off = ((y0 as usize) + row) * src_stride + (x0 as usize) * 4;
        let d_off = row * dst_stride;
        out[d_off..d_off + dst_stride].copy_from_slice(&src.pixels[s_off..s_off + dst_stride]);
    }
    Ok(BgraFrame {
        width: cw,
        height: ch,
        pixels: out,
    })
}

/// Encodes a `BgraFrame` into Base64 lossy `image/webp` in a single pass with proportional sizing.
pub fn encode_bgra_to_webp_base64(
    frame: &BgraFrame,
    default_edge: u32,
    sizing: Option<&TargetSizingSpec>,
    quality: f32,
) -> Result<(String, u32, u32), String> {
    if frame.width == 0 || frame.height == 0 {
        return Err("Cannot encode empty frame".to_string());
    }
    let (target_w, target_h) = compute_target_dimensions(
        frame.width,
        frame.height,
        sizing.map_or(default_edge, |s| s.max_long_edge).max(64),
        sizing.and_then(|s| s.grid_multiple),
        sizing.and_then(|s| s.max_patches),
    );

    // Reject dimensions outside the encoder ABI before allocating the output grid.
    if target_w.max(target_h) > webp::WEBP_MAX_DIMENSION as u32 {
        return Err("Invalid WebP dimensions".into());
    }
    let rgba = resample_pixels::<true>(frame, target_w, target_h)?;
    let encoded = encode_rgba_webp(&rgba, target_w, target_h, quality.clamp(50.0, 95.0))?;
    Ok((encoded, target_w, target_h))
}

// Q12 leaves room for the full two-axis weighted sum and rounding in u32.
const UNIT: u32 = 1 << 12;

fn sample_axis(src: u32, dst: u32) -> impl Iterator<Item = (usize, usize, u32)> {
    (0..dst).map(move |i| {
        // Map pixel centres and clamp both edges, including single-pixel axes.
        let centre = (2 * i as u128 + 1) * src as u128 * UNIT as u128;
        let pos = ((centre / dst as u128) as u64).saturating_sub(UNIT as u64) / 2;
        let lo = (pos / UNIT as u64) as usize;
        (lo, (lo + 1).min(src as usize - 1), pos as u32 % UNIT)
    })
}

fn resample_pixels<const SWAP_RB: bool>(
    frame: &BgraFrame,
    w: u32,
    h: u32,
) -> Result<Vec<u8>, String> {
    let invalid = "Invalid BGRA frame layout";
    let size = |w: u32, h: u32| {
        (w as usize)
            .checked_mul(h as usize)?
            .checked_mul(4)
            .filter(|&n| n > 0 && n <= isize::MAX as usize)
    };
    if size(frame.width, frame.height) != Some(frame.pixels.len()) {
        return Err(invalid.into());
    }
    let len = size(w, h).ok_or(invalid)?;
    let mut out = Vec::new();
    out.try_reserve_exact(len).map_err(|_| invalid)?;
    let channels = if SWAP_RB { [2, 1, 0, 3] } else { [0, 1, 2, 3] };
    if (w, h) == (frame.width, frame.height) {
        for p in frame.pixels.chunks_exact(4) {
            out.extend(channels.map(|c| p[c]));
        }
        return Ok(out);
    }

    // At exactly 2x the bilinear footprint already averages a 2x2 box.
    let half;
    let src = if frame.width / 2 >= w
        && frame.height / 2 >= h
        && (frame.width / 2 > w || frame.height / 2 > h)
    {
        let width = frame.width / 2;
        let height = frame.height / 2;
        let stride = frame.width as usize * 4;
        let mut pixels = Vec::new();
        pixels
            .try_reserve_exact(width as usize * height as usize * 4)
            .map_err(|_| invalid)?;
        for rows in frame.pixels.chunks_exact(stride * 2) {
            let (a, b) = rows.split_at(stride);
            for (a, b) in a.chunks_exact(8).zip(b.chunks_exact(8)) {
                for c in 0..4 {
                    let sum = a[c] as u16 + a[c + 4] as u16 + b[c] as u16 + b[c + 4] as u16;
                    pixels.push(((sum + 2) >> 2) as u8);
                }
            }
        }
        half = BgraFrame {
            width,
            height,
            pixels,
        };
        &half
    } else {
        frame
    };

    let mut cols = Vec::new();
    cols.try_reserve_exact(w as usize).map_err(|_| invalid)?;
    cols.extend(sample_axis(src.width, w));
    let stride = src.width as usize * 4;
    for (y0, y1, dy) in sample_axis(src.height, h) {
        let top = &src.pixels[y0 * stride..(y0 + 1) * stride];
        let bottom = &src.pixels[y1 * stride..(y1 + 1) * stride];
        for &(x0, x1, dx) in &cols {
            out.extend(channels.map(|c| {
                let blend =
                    |row: &[u8]| row[4 * x0 + c] as u32 * (UNIT - dx) + row[4 * x1 + c] as u32 * dx;
                let sum = blend(top) * (UNIT - dy) + blend(bottom) * dy;
                ((sum + UNIT * UNIT / 2) >> 24) as u8
            }));
        }
    }
    Ok(out)
}

fn encode_rgba_webp(rgba: &[u8], width: u32, height: u32, quality: f32) -> Result<String, String> {
    let invalid = "Invalid RGBA frame for WebP encoding";
    let width = i32::try_from(width).map_err(|_| invalid)?;
    let height = i32::try_from(height).map_err(|_| invalid)?;
    let stride = width.checked_mul(4).ok_or(invalid)?;
    if width == 0
        || height == 0
        || width.max(height) > webp::WEBP_MAX_DIMENSION
        || (stride as usize).checked_mul(height as usize) != Some(rgba.len())
    {
        return Err(invalid.into());
    }

    // SAFETY: The C initializers receive writable storage including zeroed padding.
    let mut config = std::mem::MaybeUninit::zeroed();
    if unsafe { webp::WebPConfigInit(config.as_mut_ptr()) } == 0 {
        return Err("WebP config initialization failed".into());
    }
    let mut config = unsafe { config.assume_init() };
    config.quality = quality;
    config.method = 1;
    // SAFETY: WebPConfigInit initialized the configuration.
    if !quality.is_finite() || unsafe { webp::WebPValidateConfig(&config) } == 0 {
        return Err("Invalid WebP configuration".into());
    }

    struct Encoder {
        picture: webp::WebPPicture,
        writer: webp::WebPMemoryWriter,
    }
    impl Drop for Encoder {
        fn drop(&mut self) {
            // SAFETY: Both initialized structures own their allocations even on failure.
            unsafe {
                webp::WebPPictureFree(&mut self.picture);
                webp::WebPMemoryWriterClear(&mut self.writer);
            }
        }
    }
    extern "C" fn write(data: *const u8, len: usize, picture: *const webp::WebPPicture) -> i32 {
        // SAFETY: Called only by WebPEncode with its encoded chunk and our live writer.
        unsafe { webp::WebPMemoryWrite(data, len, picture) }
    }
    let mut picture = std::mem::MaybeUninit::zeroed();
    // SAFETY: Only use the picture after successful initialization.
    if unsafe { webp::WebPPictureInit(picture.as_mut_ptr()) } == 0 {
        return Err("WebP picture initialization failed".into());
    }
    let picture = unsafe { picture.assume_init() };
    // SAFETY: Zero is valid for the writer's pointer, size and padding fields.
    let mut writer = unsafe { std::mem::zeroed() };
    unsafe { webp::WebPMemoryWriterInit(&mut writer) };
    let mut encoder = Encoder { picture, writer };
    let picture = &mut encoder.picture;
    picture.use_argb = 1;
    picture.width = width;
    picture.height = height;
    picture.writer = Some(write);
    picture.custom_ptr = std::ptr::addr_of_mut!(encoder.writer).cast();
    // SAFETY: All RGBA rows are checked above. The writer stays at a stable
    // address throughout the synchronous import and encoding calls.
    unsafe {
        if webp::WebPPictureImportRGBA(picture, rgba.as_ptr(), stride) == 0
            || webp::WebPEncode(&config, picture) == 0
        {
            return Err("WebP encoding failed".into());
        }
    }
    let webp::WebPMemoryWriter { mem, size, .. } = encoder.writer;
    if size == 0 || size > isize::MAX as usize || mem.is_null() {
        return Err("Invalid WebP output".into());
    }
    // SAFETY: The writer owns these initialized bytes until the guard drops.
    let bytes = unsafe { std::slice::from_raw_parts(mem, size) };
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

fn compute_target_dimensions(
    src_w: u32,
    src_h: u32,
    max_long_edge: u32,
    grid_multiple: Option<u32>,
    max_patches: Option<u32>,
) -> (u32, u32) {
    let long_edge = src_w.max(src_h);
    let scale = if long_edge > max_long_edge {
        (max_long_edge as f64) / (long_edge as f64)
    } else {
        1.0
    };
    let mut w = ((src_w as f64) * scale).round().max(1.0) as u32;
    let mut h = ((src_h as f64) * scale).round().max(1.0) as u32;

    if let Some(grid) = grid_multiple.filter(|&g| g == 28 || g == 32) {
        if w >= grid * 4 && h >= grid * 4 && scale < 1.0 {
            let snap = |v: u32| {
                let grid = grid as u64;
                (((v as u64 + grid / 2) / grid) * grid).min(max_long_edge as u64) as u32
            };
            let sw = snap(w);
            let sh = snap(h);
            // Keep aspect distortion strictly below 2.5% so normalized coordinates remain accurate
            let orig_ratio = (src_w as f64) / (src_h as f64);
            let new_ratio = (sw as f64) / (sh as f64);
            if ((new_ratio - orig_ratio) / orig_ratio).abs() <= 0.025 {
                w = sw;
                h = sh;
            }
        }
        if let Some(limit) = max_patches.filter(|&n| n > 0) {
            let fits = |a: u32, b: u32| {
                u64::from(a.div_ceil(grid)) * u64::from(b.div_ceil(grid)) <= u64::from(limit)
            };
            if !fits(w, h) {
                // Keep actual sent pixels aligned with the coordinate anchor. Account
                // for padding, but don't draw it or resample the screenshot twice.
                let ratio = long_edge as f64 / src_w.min(src_h) as f64;
                let short = |edge: u32| (edge as f64 / ratio).round_ties_even().max(1.0) as u32;
                let (mut lo, mut hi) = (1, long_edge.min(max_long_edge));
                while lo < hi {
                    let mid = lo + (hi - lo).div_ceil(2);
                    if fits(mid, short(mid)) {
                        lo = mid;
                    } else {
                        hi = mid - 1;
                    }
                }
                return if src_w >= src_h {
                    (lo, short(lo))
                } else {
                    (short(lo), lo)
                };
            }
        }
    }
    (w, h)
}

#[cfg(test)]
mod encoding_tests {
    use super::*;

    #[test]
    fn webp_encoder_rejects_bad_layouts_and_preserves_alpha() {
        for (w, h) in [(0, 0), (1, 1), (u32::MAX, 1), (1 << 30, 1), (1, u32::MAX)] {
            assert!(encode_rgba_webp(&[0; 3], w, h, 76.0).is_err());
        }
        let rgba = [255, 0, 0, 255, 0, 0, 255, 48];
        let encoded = encode_rgba_webp(&rgba, 2, 1, 76.0).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .unwrap();
        let image = image::load_from_memory_with_format(&bytes, image::ImageFormat::WebP)
            .unwrap()
            .into_rgba8();
        assert_eq!(image.dimensions(), (2, 1));
        assert_eq!((image[(0, 0)][3], image[(1, 0)][3]), (255, 48));
    }

    #[test]
    fn empty_frames_cannot_be_cropped_and_have_no_badges() {
        let rect = RectPx {
            left: 0,
            top: 0,
            right: 10,
            bottom: 10,
        };
        for (width, height) in [(0, 4), (4, 0)] {
            let frame = BgraFrame {
                width,
                height,
                pixels: vec![],
            };
            assert!(crop_bgra_subrect(&frame, 0, 0, 1, 1).is_err());
            let out = render_som_badged_copy(&frame, &[(1, rect)], (0, 0));
            assert_eq!((out.width, out.height, out.pixels), (width, height, vec![]));
        }
        let frame = BgraFrame {
            width: 1,
            height: 1,
            pixels: vec![0; 4],
        };
        assert!(crop_bgra_subrect(&frame, 0, 0, 1, 0).is_err());
        assert!(crop_bgra_subrect(&frame, 0, 0, 0, 1).is_err());
    }

    #[test]
    fn shrinking_at_least_twofold_averages_bgra_before_resampling() {
        let (width, height) = (256, 128);
        let mut pixels = Vec::new();
        for y in 0..height {
            for x in 0..width {
                let offset = ((x % 2) + 2 * (y % 2)) as u8;
                pixels.extend([
                    x as u8 / 2 + offset,
                    100 + offset,
                    y as u8 / 2 + offset,
                    255,
                ]);
            }
        }
        let frame = BgraFrame {
            width,
            height,
            pixels,
        };
        // Offsets [0, 1, 2, 3] in each 2x2 block have a rounded mean of 2.
        for (w, h) in [(128, 64), (64, 32)] {
            let scale = 128 / w;
            let rgba = resample_pixels::<true>(&frame, w, h).unwrap();
            for (i, px) in rgba.chunks_exact(4).enumerate() {
                let mean = |n: u32| (n * scale + scale / 2 + 2) as u8;
                assert_eq!(px, [mean(i as u32 / w), 102, mean(i as u32 % w), 255]);
            }
            let expected = encode_rgba_webp(&rgba, w, h, 76.0).unwrap();
            assert_eq!(
                encode_bgra_to_webp_base64(&frame, w, None, 76.0).unwrap(),
                (expected, w, h)
            );
        }
    }

    #[test]
    fn resampling_checks_layout_and_blends_all_channels() {
        let mut frame = BgraFrame {
            width: 3,
            height: 1,
            pixels: vec![0, 20, 40, 60, 100, 120, 140, 160, 200, 220, 240, 252],
        };
        assert_eq!(
            resample_pixels::<true>(&frame, 3, 1).unwrap(),
            [40, 20, 0, 60, 140, 120, 100, 160, 240, 220, 200, 252]
        );
        assert_eq!(
            resample_pixels::<true>(&frame, 2, 1).unwrap(),
            [65, 45, 25, 85, 215, 195, 175, 229]
        );
        assert!(resample_pixels::<true>(&frame, 1, 0).is_err());
        assert!(encode_rgba_webp(&frame.pixels, 3, 1, f32::NAN).is_err());
        frame.pixels.pop();
        assert!(encode_bgra_to_webp_base64(&frame, 64, None, 76.0).is_err());
    }

    #[test]
    fn invalid_dimensions_fail_before_grid_allocation_or_ffi_import() {
        let frame = BgraFrame {
            width: u32::MAX,
            height: u32::MAX,
            pixels: vec![],
        };
        let mut spec = desktop_sizing();
        spec.max_long_edge = u32::MAX - 1;
        assert!(encode_bgra_to_webp_base64(&frame, 1600, Some(&spec), 76.0).is_err());
        spec.max_long_edge = 1600;
        assert!(encode_bgra_to_webp_base64(&frame, 1600, Some(&spec), 76.0).is_err());
        let width = webp::WEBP_MAX_DIMENSION as u32 + 1;
        let pixels = vec![0; width as usize * 4];
        assert!(encode_rgba_webp(&pixels, width, 1, 76.0).is_err());
    }

    fn desktop_sizing() -> TargetSizingSpec {
        serde_json::from_str(r#"{"max_long_edge":1600,"grid_multiple":32}"#).unwrap()
    }

    #[test]
    fn padded_patch_budget_prevents_server_rescaling_in_either_orientation() {
        for (w, h, expected) in [
            (3840, 2160, (1456, 819)),
            (1075, 1520, (924, 1307)),
            (2048, 2048, (1092, 1092)),
            (640, 480, (640, 480)),
        ] {
            assert_eq!(
                compute_target_dimensions(w, h, 1568, Some(28), Some(1568)),
                expected
            );
        }
        assert_eq!(
            compute_target_dimensions(3840, 2160, 1568, Some(28), None),
            (1568, 896)
        );
    }

    #[test]
    fn desktop_frames_snap_to_grid_and_encode_valid_webp() {
        for (width, height) in [(2560, 1440), (1920, 1080)] {
            let frame = BgraFrame {
                width,
                height,
                pixels: [13, 57, 199, 127].repeat((width * height) as usize),
            };
            let (w, h) = compute_target_dimensions(width, height, 1600, Some(32), None);
            assert_eq!((w, h), (1600, 896));
            let rgba = resample_pixels::<true>(&frame, w, h).unwrap();
            assert_eq!(rgba, [199, 57, 13, 127].repeat((w * h) as usize));
            let (encoded, ow, oh) =
                encode_bgra_to_webp_base64(&frame, 1600, Some(&desktop_sizing()), 76.0).unwrap();
            assert_eq!((ow, oh), (w, h));
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .unwrap();
            let decoded = image::load_from_memory_with_format(&bytes, image::ImageFormat::WebP)
                .unwrap()
                .into_rgba8();
            assert_eq!(decoded.dimensions(), (w, h));
            assert_eq!(decoded[(w / 2, h / 2)][3], 127);
        }
    }
}

// ---------------------------------------------------------------------------
// Built-in deterministic Set-of-Mark (SoM) outside-bbox badge renderer
// ---------------------------------------------------------------------------

fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch {
        '#' => [
            0b01010, 0b11111, 0b01010, 0b01010, 0b11111, 0b01010, 0b00000,
        ],
        '0' => [
            0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110,
        ],
        '1' => [
            0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110,
        ],
        '2' => [
            0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111,
        ],
        '3' => [
            0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110,
        ],
        '4' => [
            0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010,
        ],
        '5' => [
            0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110,
        ],
        '6' => [
            0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110,
        ],
        '7' => [
            0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000,
        ],
        '8' => [
            0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110,
        ],
        '9' => [
            0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100,
        ],
        _ => [0; 7],
    }
}

/// Draws outside-avoiding `#N` Set-of-Mark badges + thin highlight outlines onto a cloned `BgraFrame`,
/// leaving the cached `1:1` master frame untouched for `inspect_visual`.
pub fn render_som_badged_copy(
    base: &BgraFrame,
    badges: &[(u32, RectPx)],
    canvas_origin: (i32, i32),
) -> BgraFrame {
    let mut out = base.clone();
    if out.width == 0 || out.height == 0 {
        return out;
    }
    let fw = out.width as i32;
    let fh = out.height as i32;
    let scale = 2;
    let mut occupied: Vec<RectPx> = Vec::with_capacity(badges.len());

    for &(badge_num, abs_box) in badges {
        let bx1 = (abs_box.left - canvas_origin.0).clamp(0, fw - 1);
        let by1 = (abs_box.top - canvas_origin.1).clamp(0, fh - 1);
        let bx2 = (abs_box.right - canvas_origin.0).clamp(0, fw);
        let by2 = (abs_box.bottom - canvas_origin.1).clamp(0, fh);
        if bx2 - bx1 < 2 || by2 - by1 < 2 {
            continue;
        }

        // Draw 1px high-contrast coral outline around target control
        draw_rect_border_bgra(&mut out, bx1, by1, bx2, by2, [50, 80, 245, 255]);

        let label = format!("#{badge_num}");
        let char_adv = 6 * scale;
        let pad_x = 3 * scale;
        let pad_y = 2 * scale;
        let pill_w = (label.len() as i32) * char_adv - scale + pad_x * 2;
        let pill_h = 7 * scale + pad_y * 2;

        // Candidate positions: outside-above, outside-left, outside-below, fallback top-left corner
        let candidates = [
            (bx1, by1 - pill_h - 1),
            (bx1 - pill_w - 1, by1),
            (bx1, by2 + 1),
            (bx1, by1),
        ];

        let mut chosen = (
            bx1.clamp(0, (fw - pill_w).max(0)),
            by1.clamp(0, (fh - pill_h).max(0)),
        );
        for &(cx, cy) in &candidates {
            if cx >= 0 && cy >= 0 && cx + pill_w <= fw && cy + pill_h <= fh {
                let rect = RectPx {
                    left: cx,
                    top: cy,
                    right: cx + pill_w,
                    bottom: cy + pill_h,
                };
                if occupied.iter().all(|prev| prev.intersect(rect).is_empty()) {
                    chosen = (cx, cy);
                    break;
                }
            }
        }

        let pill_rect = RectPx {
            left: chosen.0,
            top: chosen.1,
            right: (chosen.0 + pill_w).min(fw),
            bottom: (chosen.1 + pill_h).min(fh),
        };
        occupied.push(pill_rect);

        // Pill background: dark crimson/amber with bright yellow border, crisp white glyph
        fill_rect_bgra(&mut out, pill_rect, [24, 24, 185, 255]);
        draw_rect_border_bgra(
            &mut out,
            pill_rect.left,
            pill_rect.top,
            pill_rect.right,
            pill_rect.bottom,
            [120, 235, 255, 255],
        );

        for (i, ch) in label.chars().enumerate() {
            let rows = glyph_5x7(ch);
            let gx0 = pill_rect.left + pad_x + (i as i32) * char_adv;
            let gy0 = pill_rect.top + pad_y;
            for (ry, bits) in rows.iter().enumerate() {
                for rx in 0..5i32 {
                    if (bits & (1 << (4 - rx))) != 0 {
                        for sy in 0..scale {
                            for sx in 0..scale {
                                set_px_bgra(
                                    &mut out,
                                    gx0 + rx * scale + sx,
                                    gy0 + (ry as i32) * scale + sy,
                                    [255, 255, 255, 255],
                                );
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

fn set_px_bgra(frame: &mut BgraFrame, x: i32, y: i32, bgra: [u8; 4]) {
    if x >= 0 && y >= 0 && (x as u32) < frame.width && (y as u32) < frame.height {
        let idx = ((y as usize) * (frame.width as usize) + (x as usize)) * 4;
        frame.pixels[idx..idx + 4].copy_from_slice(&bgra);
    }
}

fn fill_rect_bgra(frame: &mut BgraFrame, r: RectPx, bgra: [u8; 4]) {
    for y in r.top..r.bottom {
        for x in r.left..r.right {
            set_px_bgra(frame, x, y, bgra);
        }
    }
}

fn draw_rect_border_bgra(frame: &mut BgraFrame, x1: i32, y1: i32, x2: i32, y2: i32, bgra: [u8; 4]) {
    for x in x1..x2 {
        set_px_bgra(frame, x, y1, bgra);
        set_px_bgra(frame, x, (y2 - 1).max(y1), bgra);
    }
    for y in y1..y2 {
        set_px_bgra(frame, x1, y, bgra);
        set_px_bgra(frame, (x2 - 1).max(x1), y, bgra);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saturated_wgc_pool_triggers_live_refresh_unless_resized() {
        assert!(!pool_was_saturated(0, false));
        assert!(!pool_was_saturated(1, false));
        assert!(pool_was_saturated(2, false));
        assert!(pool_was_saturated(3, false));
        assert!(!pool_was_saturated(2, true));
    }
}
