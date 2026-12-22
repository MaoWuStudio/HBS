// SPDX-License-Identifier: MPL-2.0
use super::{RectPx, is_secure_desktop_active};
use crate::protocol::{WindowManageOp, WindowManageRequest};
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::json;
use std::cell::RefCell;
use windows::Win32::Foundation::{LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO,
};
use windows::core::BOOL;

pub struct Display {
    pub handle: HMONITOR,
    pub rect: RectPx,
    pub id: String,
}

thread_local! { static SHARED: RefCell<Option<Display>> = const { RefCell::new(None) }; }

fn display_id(info: &MONITORINFO) -> String {
    if info.dwFlags & 1 != 0 {
        "monitor:primary".into()
    } else {
        format!("monitor:{},{}", info.rcMonitor.left, info.rcMonitor.top)
    }
}
pub fn at_center(bounds: RectPx) -> Option<String> {
    use windows::Win32::Graphics::Gdi::{MONITOR_DEFAULTTONULL, MonitorFromPoint};
    let point = windows::Win32::Foundation::POINT {
        x: bounds.left + bounds.width() / 2,
        y: bounds.top + bounds.height() / 2,
    };
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let monitor = unsafe { MonitorFromPoint(point, MONITOR_DEFAULTTONULL) };
    unsafe { GetMonitorInfoW(monitor, &mut info) }
        .as_bool()
        .then(|| display_id(&info))
}
pub fn displays() -> Vec<Display> {
    unsafe extern "system" fn collect(
        handle: HMONITOR,
        _: HDC,
        _: *mut RECT,
        param: LPARAM,
    ) -> BOOL {
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetMonitorInfoW(handle, &mut info) }.as_bool() {
            let rect = RectPx::from_win32(info.rcMonitor);
            let id = display_id(&info);
            unsafe { &mut *(param.0 as *mut Vec<Display>) }.push(Display { handle, rect, id });
        }
        BOOL(1)
    }
    let mut list = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(collect),
            LPARAM(&mut list as *mut _ as isize),
        );
    }
    list
}
pub fn release() {
    SHARED.set(None);
}
pub fn active(id: &str) -> Option<Display> {
    let found = displays().into_iter().find(|d| d.id == id)?;
    SHARED
        .with_borrow(|a| {
            a.as_ref().is_some_and(|d| {
                d.id == id && d.handle == found.handle && d.rect.to_xywh() == found.rect.to_xywh()
            })
        })
        .then_some(found)
}
pub fn expired() -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(json!({"status":"error","error_code":"ERR_SHARE_ENDED","message":"Share this monitor again before use."}).to_string())])
}
pub fn manage(req: WindowManageRequest) -> CallToolResult {
    if req.op != WindowManageOp::ListMonitors {
        release();
    }
    if is_secure_desktop_active() {
        return CallToolResult::error(vec![ContentBlock::text(
            r#"{"status":"error","error_code":"ERR_SECURE_DESKTOP_BLOCKED"}"#,
        )]);
    }
    let data = match req.op {
        WindowManageOp::ListMonitors => {
            json!({"status":"ok","monitors":displays().into_iter().map(|d|json!({"monitor_id":d.id,"bounds_px":d.rect.to_xywh()})).collect::<Vec<_>>()})
        }
        WindowManageOp::Share if req.source.as_deref() == Some("monitor") => {
            let id = req.monitor_id.as_deref().unwrap_or("monitor:primary");
            let Some(display) = displays().into_iter().find(|d| d.id == id) else {
                return expired();
            };
            let target = json!({"window_id":id,"title":id,"shared_desktop":true,"bounds_px":display.rect.to_xywh()});
            SHARED.set(Some(display));
            json!({"status":"ok","window_id":id,"shared_desktop":true,"target_window":target})
        }
        WindowManageOp::Unshare => json!({"status":"ok"}),
        _ => return expired(),
    };
    CallToolResult::success(vec![ContentBlock::text(data.to_string())])
}
