// SPDX-License-Identifier: MPL-2.0
use super::*;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::Input::Ime::{IMC_SETOPENSTATUS, ImmGetDefaultIMEWnd};
use windows::Win32::UI::WindowsAndMessaging::{
    GUITHREADINFO, GetGUIThreadInfo, GetWindowThreadProcessId, SMTO_ABORTIFHUNG,
    SendMessageTimeoutW, WM_IME_CONTROL,
};

const DEFAULT_PRESS_HOLD_MS: u64 = 40;
pub(super) fn valid_press(step: &ActStep) -> bool {
    if step.hold_ms.is_some_and(|ms| {
        ms > 5000
            || !matches!(
                step.action,
                ActKind::Click | ActKind::DoubleClick | ActKind::RightClick | ActKind::Hotkey
            )
    }) {
        return false;
    }
    match (step.action, step.relative_delta) {
        (ActKind::MoveRelative, Some(delta)) => {
            delta != [0, 0] && delta.iter().all(|v| v.unsigned_abs() <= 32767)
        }
        (ActKind::MoveRelative, None) => false,
        (_, value) => value.is_none(),
    }
}
pub(super) fn relative_input([dx, dy]: [i32; 2]) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                dwFlags: MOUSEEVENTF_MOVE,
                dwExtraInfo: raw_input::AGENT_INPUT_EXTRA_INFO,
                ..Default::default()
            },
        },
    }
}
pub(super) fn press_error(
    code: SidecarErrorCode,
) -> (SidecarErrorCode, DeliveryState, RetrySafety, String) {
    (
        code,
        DeliveryState::DeliveredUnverified,
        RetrySafety::Unsafe,
        "Press interrupted; input released.".into(),
    )
}
struct KeyGuard(u16);
impl Drop for KeyGuard {
    fn drop(&mut self) {
        send_vk_event(self.0, true);
    }
}
pub(super) fn press_key(
    vk: u16,
    hold: Option<u64>,
    ct: &CancellationToken,
) -> Result<(), SidecarErrorCode> {
    send_vk_event(vk, false);
    let _held = KeyGuard(vk);
    wait_with_human_guard(hold.unwrap_or(DEFAULT_PRESS_HOLD_MS), ct)
}
struct ButtonGuard(i32, i32, MOUSE_EVENT_FLAGS);
impl Drop for ButtonGuard {
    fn drop(&mut self) {
        send_mouse_virtualdesk(self.0, self.1, self.2, 0);
    }
}
pub(super) fn press_button(
    x: i32,
    y: i32,
    kind: ActKind,
    hold: Option<u64>,
    ct: &CancellationToken,
) -> Result<(), SidecarErrorCode> {
    let (down, up) = if kind == ActKind::RightClick {
        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
    } else {
        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
    };
    send_mouse_virtualdesk(x, y, down, 0);
    let _held = ButtonGuard(x, y, up);
    wait_with_human_guard(hold.unwrap_or(DEFAULT_PRESS_HOLD_MS), ct)
}

pub(super) struct ImeGuard(HWND);
fn control(hwnd: HWND, op: u32, value: isize) -> Option<usize> {
    let mut result = 0;
    let sent = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_IME_CONTROL,
            WPARAM(op as usize),
            LPARAM(value),
            SMTO_ABORTIFHUNG,
            30,
            Some(&mut result),
        )
    };
    (sent.0 != 0).then_some(result)
}
impl ImeGuard {
    pub(super) fn suspend(root: isize, ring: &SnapshotRingBuffer) -> Option<Self> {
        const IMC_GETOPENSTATUS: u32 = 5;
        let target = hwnd_from_isize(root);
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let tid = unsafe { GetWindowThreadProcessId(target, None) };
        if tid == 0
            || unsafe { GetGUIThreadInfo(tid, &mut info) }.is_err()
            || !info.hwndCaret.is_invalid()
            || info.hwndFocus.is_invalid()
        {
            return None;
        }
        let class =
            crate::win32::get_window_class_name(hwnd_to_isize(info.hwndFocus)).to_lowercase();
        if class.contains("edit")
            || class.contains("renderwidget")
            || class.contains("textbox")
            || ring.latest_for_hwnd(root).is_some_and(|s| {
                s.elements
                    .values()
                    .any(|e| e.focused && matches!(e.role, "edit" | "document" | "textbox"))
            })
        {
            return None;
        }
        let ime = unsafe { ImmGetDefaultIMEWnd(info.hwndFocus) };
        if ime.is_invalid() || control(ime, IMC_GETOPENSTATUS, 0)? == 0 {
            return None;
        }
        control(ime, IMC_SETOPENSTATUS, 0)?;
        Some(Self(ime))
    }
}
impl Drop for ImeGuard {
    fn drop(&mut self) {
        let _ = control(self.0, IMC_SETOPENSTATUS, 1);
    }
}
#[test]
fn physical_key_motion_and_dwell_contract() {
    for up in [false, true] {
        let key = unsafe { vk_input(VK_LEFT.0, up).Anonymous.ki };
        assert_ne!(key.wScan, 0);
        assert_eq!(key.wVk, VK_LEFT);
        assert!(key.dwFlags.contains(KEYEVENTF_EXTENDEDKEY));
        assert_eq!(key.dwFlags.contains(KEYEVENTF_KEYUP), up);
    }
    assert_eq!((CLICK_SETTLE_MS, DEFAULT_PRESS_HOLD_MS), (24, 40));
    let m = unsafe { relative_input([-10, 40]).Anonymous.mi };
    assert_eq!(
        (m.dx, m.dy, m.dwFlags, m.dwExtraInfo),
        (-10, 40, MOUSEEVENTF_MOVE, raw_input::AGENT_INPUT_EXTRA_INFO)
    );
    for (json, expected) in [
        (
            r#"{"action":"move_relative","relative_delta":[0,0]}"#,
            false,
        ),
        (
            r#"{"action":"move_relative","relative_delta":[-1,45]}"#,
            true,
        ),
        (r#"{"action":"hotkey","hold_ms":5001}"#, false),
        (r#"{"action":"click","hold_ms":0}"#, true),
    ] {
        assert_eq!(valid_press(&serde_json::from_str(json).unwrap()), expected);
    }
}
