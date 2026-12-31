// SPDX-License-Identifier: MPL-2.0

mod desktop;
use std::sync::{
    Mutex,
    atomic::{AtomicU64, Ordering},
};
static CONTROL_EPOCH: AtomicU64 = AtomicU64::new(0);
static ACTIVE: Mutex<Option<(u64, CancellationToken)>> = Mutex::new(None);
pub fn advance_epoch(epoch: u64) {
    CONTROL_EPOCH.fetch_max(epoch, Ordering::SeqCst);
    raw_input::invalidate(epoch);
    if let Ok(active) = ACTIVE.lock() {
        if let Some((old, token)) = active.as_ref() {
            if *old < epoch {
                token.cancel();
            }
        }
    }
}
pub(crate) fn current_epoch(epoch: u64) -> bool {
    epoch == CONTROL_EPOCH.load(Ordering::SeqCst)
}

pub mod clipboard;

use std::collections::HashSet;
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;
use uiautomation::UIElement;
use windows::Win32::Foundation::POINT;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_APPS, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN,
    VK_END, VK_ESCAPE, VK_F1, VK_HOME, VK_INSERT, VK_LEFT, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU,
    VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_RMENU, VK_RWIN, VK_SHIFT, VK_SNAPSHOT, VK_SPACE,
    VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetForegroundWindow, SetForegroundWindow,
};

use crate::observer::uia::{
    find_live_element_by_selector, refresh_anchor, try_l1_click, try_l1_scroll, try_l1_set_value,
    try_l1_toggle,
};
use crate::observer::{
    SnapshotRingBuffer, capture_inline_semantic_observation, insert_lightweight_anchor,
};
use crate::protocol::{
    ActKind, ActRequest, ActResponse, ActStep, ActionPostFeedback, AutoObserveMode,
    DeliveryChannel, DeliveryState, RetrySafety, SidecarErrorCode, StepExecutionDetail,
    TurnEndedRequest, TurnEndedResponse, wrap_untrusted_ui_content,
};
use crate::win32::overlay::{OverlayBorder, PointerSpeedTier};
use crate::win32::raw_input;
use crate::win32::uia_events::{UiEventSnapshot, UiEventWatcher};
use crate::win32::{
    OwnedPopupWindow, RectPx, VirtualDesktopMetrics, build_window_summary,
    check_l3_point_occlusion, confirm_foreground, discover_owned_popups, get_extended_frame_bounds,
    get_window_pid, get_window_title_raw, hwnd_from_isize, hwnd_to_isize, is_protected_host_window,
    is_secure_desktop_active, is_window_minimized, parse_hwnd_id, query_process_identity,
    resolve_window_pids, window_exists,
};
use clipboard::ClipboardHelper;

mod press;
use press::*;
const CLICK_SETTLE_MS: u64 = 24;
const DOUBLE_CLICK_GAP_MS: u64 = 35;
const SCROLL_SETTLE_MS: u64 = 20;
const DRAG_INTERPOLATION_STEPS: i32 = 16;
const DRAG_STEP_DELAY_MS: u64 = 8;
const FIELD_FOCUS_SETTLE_MS: u64 = 12;
const CLICK_FOCUS_SETTLE_MS: u64 = 18;
const SUBMIT_ENTER_SETTLE_MS: u64 = 16;
const CLIPBOARD_PASTE_SETTLE_MS: u64 = 90;
const POST_ACTION_SETTLE_L1_MS: u64 = 10;
const POST_ACTION_SETTLE_L3_MS: u64 = 16;
const GUARD_SLICE_MS: u64 = 8;
const CURSOR_PREEMPT_THRESHOLD_PX: i32 = 25;
const CURSOR_SETTLE_DRIFT_RADIUS_PX: i64 = 36;
const WHEEL_DELTA: i32 = 120;
const UNICODE_TYPING_MAX_CHARS: usize = 120;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WindowIdentity(isize, u32);

impl WindowIdentity {
    fn foreground() -> Option<Self> {
        Self::read(unsafe { hwnd_to_isize(GetForegroundWindow()) })
    }

    fn read(hwnd: isize) -> Option<Self> {
        if hwnd == 0 {
            return None;
        }
        let pid = get_window_pid(hwnd);
        (pid != 0).then_some(Self(hwnd, pid))
    }
}

struct ForegroundChange {
    previous: WindowIdentity,
    target: WindowIdentity,
    last_input: u64,
}

fn last_input() -> Option<u64> {
    Some(raw_input::sequence())
}
fn before_step_error(ct: &CancellationToken) -> Option<SidecarErrorCode> {
    guard_error(ct).or_else(|| raw_input::superseded().then_some(SidecarErrorCode::ErrCancelled))
}

fn guard_error(ct: &CancellationToken) -> Option<SidecarErrorCode> {
    if raw_input::escape() {
        Some(SidecarErrorCode::UserInterrupted)
    } else if ct.is_cancelled() {
        Some(SidecarErrorCode::ErrCancelled)
    } else if raw_input::injection_failed() {
        Some(SidecarErrorCode::ErrInternal)
    } else if raw_input::collision() {
        Some(SidecarErrorCode::ErrInputCollision)
    } else {
        None
    }
}

impl ForegroundChange {
    fn before_uia(target: isize, popups: &HashSet<isize>) -> Option<Self> {
        let previous = WindowIdentity::foreground()?;
        if previous.0 == target || popups.contains(&previous.0) {
            return None;
        }
        Some(Self {
            previous,
            target: WindowIdentity::read(target)?,
            last_input: last_input()?,
        })
    }

    fn still_owned(&self, current: Option<WindowIdentity>, input: Option<u64>) -> bool {
        current == Some(self.target) && input == Some(self.last_input)
    }
}

fn implicit_feedback_ref(
    steps: &[ActStep],
    mode: Option<AutoObserveMode>,
    stable_structure: bool,
    used_l3: bool,
    delivery: DeliveryState,
) -> Option<&str> {
    // Explicit diff/skeleton, navigation and uncertain delivery stay window-wide.
    let [step] = steps else { return None };
    if mode.is_none()
        && stable_structure
        && !used_l3
        && delivery == DeliveryState::DeliveredVerified
        && matches!(
            step.action,
            ActKind::Check | ActKind::Uncheck | ActKind::SetValue
        )
    {
        step.target_ref.as_deref()
    } else {
        None
    }
}

pub struct ActiveTurnState {
    foreground: Option<ForegroundChange>,
    pub held_modifiers: Vec<u16>,
    pub observation_required: bool,
    pub last_post_input_qpc: Option<i64>,
}

impl ActiveTurnState {
    pub fn new() -> Self {
        Self {
            foreground: None,
            held_modifiers: Vec::new(),
            observation_required: false,
            last_post_input_qpc: None,
        }
    }

    pub fn relinquish_foreground(&mut self) {
        self.foreground = None;
    }

    fn remember_foreground(&mut self, mut change: ForegroundChange) {
        // Carry the original window through a chain of agent-owned activations.
        if let Some(old) = &self.foreground
            && old.still_owned(Some(change.previous), Some(change.last_input))
        {
            change.previous = old.previous;
        }
        self.foreground = Some(change);
    }

    fn restore_foreground(&mut self) -> bool {
        let Some(change) = self.foreground.take() else {
            return false;
        };
        let previous = change.previous;
        if is_secure_desktop_active()
            || change.target == previous
            || WindowIdentity::read(previous.0) != Some(previous)
            || is_window_minimized(previous.0)
            || !discover_owned_popups(change.target.0).is_empty()
            || !change.still_owned(WindowIdentity::foreground(), last_input())
        {
            return false;
        }
        let accepted = unsafe { SetForegroundWindow(hwnd_from_isize(previous.0)).as_bool() };
        confirm_foreground(previous.0, accepted)
            && WindowIdentity::read(previous.0) == Some(previous)
    }

    pub fn release_all_modifiers(&mut self) -> usize {
        let count = self.held_modifiers.len();
        for vk in self.held_modifiers.drain(..).rev() {
            send_vk_event(vk, true);
        }
        count
    }
}

/// RAII stack guard guaranteeing every depressed modifier key (`Ctrl`, `Shift`, `Alt`, `Win`)
/// emits `KEYEVENTF_KEYUP` even on early `USER_INTERRUPTED`, cancellation, or error return.
struct PressedModifiersGuard<'a> {
    turn_state: &'a mut ActiveTurnState,
    local_vks: Vec<u16>,
}

impl<'a> PressedModifiersGuard<'a> {
    fn press(turn_state: &'a mut ActiveTurnState, vks: &[u16]) -> Self {
        let mut local_vks = Vec::with_capacity(vks.len());
        for &vk in vks {
            send_vk_event(vk, false);
            turn_state.held_modifiers.push(vk);
            local_vks.push(vk);
        }
        Self {
            turn_state,
            local_vks,
        }
    }
}

impl Drop for PressedModifiersGuard<'_> {
    fn drop(&mut self) {
        for vk in self.local_vks.drain(..).rev() {
            send_vk_event(vk, true);
            if let Some(pos) = self
                .turn_state
                .held_modifiers
                .iter()
                .rposition(|&k| k == vk)
            {
                self.turn_state.held_modifiers.remove(pos);
            }
        }
    }
}

fn is_extended_vk(vk: u16) -> bool {
    matches!(
        VIRTUAL_KEY(vk),
        VK_UP
            | VK_DOWN
            | VK_LEFT
            | VK_RIGHT
            | VK_HOME
            | VK_END
            | VK_PRIOR
            | VK_NEXT
            | VK_INSERT
            | VK_DELETE
            | VK_APPS
            | VK_SNAPSHOT
            | VK_LWIN
            | VK_RWIN
            | VK_RMENU
    )
}

fn send_vk_event(vk: u16, key_up: bool) {
    raw_input::inject(vk_input(vk, key_up), None);
}

fn vk_input(vk: u16, key_up: bool) -> INPUT {
    use windows::Win32::UI::Input::KeyboardAndMouse::{MAPVK_VK_TO_VSC, MapVirtualKeyW};
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if key_up {
        flags |= KEYEVENTF_KEYUP;
    }
    if is_extended_vk(vk) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: unsafe { MapVirtualKeyW(u32::from(vk), MAPVK_VK_TO_VSC) as u16 },
                dwFlags: flags,
                time: 0,
                dwExtraInfo: raw_input::AGENT_INPUT_EXTRA_INFO,
            },
        },
    };
    input
}

fn send_unicode_unit(unit: u16, key_up: bool) {
    let mut flags = KEYEVENTF_UNICODE;
    if key_up {
        flags |= KEYEVENTF_KEYUP;
    }
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: unit,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: raw_input::AGENT_INPUT_EXTRA_INFO,
            },
        },
    };
    raw_input::inject(input, None);
}

fn send_mouse_virtualdesk(
    x_phys: i32,
    y_phys: i32,
    extra_flags: MOUSE_EVENT_FLAGS,
    mouse_data: i32,
) {
    let vdesk = VirtualDesktopMetrics::query();
    let (abs_x, abs_y) = vdesk.to_sendinput_absolute(x_phys, y_phys);
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: abs_x,
                dy: abs_y,
                mouseData: mouse_data as u32,
                dwFlags: MOUSEEVENTF_MOVE
                    | MOUSEEVENTF_ABSOLUTE
                    | MOUSEEVENTF_VIRTUALDESK
                    | extra_flags,
                time: 0,
                dwExtraInfo: raw_input::AGENT_INPUT_EXTRA_INFO,
            },
        },
    };
    raw_input::inject(input, Some((x_phys, y_phys)));
}

fn read_cursor_pos() -> Option<(i32, i32)> {
    let mut pt = POINT::default();
    unsafe { GetCursorPos(&mut pt).ok().map(|()| (pt.x, pt.y)) }
}

pub(crate) fn wait_with_human_guard(
    duration_ms: u64,
    ct: &CancellationToken,
) -> Result<(), SidecarErrorCode> {
    wait_in_phase(duration_ms, ct, crate::timing::Phase::Input)
}

pub(crate) fn wait_in_phase(
    duration_ms: u64,
    ct: &CancellationToken,
    phase: crate::timing::Phase,
) -> Result<(), SidecarErrorCode> {
    let _timer = crate::timing::measure(phase);
    let deadline = Instant::now() + Duration::from_millis(duration_ms);
    loop {
        if let Some(code) = guard_error(ct) {
            return Err(code);
        }
        if matches!(phase, crate::timing::Phase::Declared) && raw_input::superseded() {
            return Err(SidecarErrorCode::ErrCancelled);
        }
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return Ok(());
        }
        std::thread::sleep(rem.min(Duration::from_millis(GUARD_SLICE_MS)));
    }
}

fn parse_key_token(token: &str) -> Option<(u16, bool)> {
    let norm = token.trim().to_ascii_lowercase();
    match norm.as_str() {
        "ctrl" | "control" | "lctrl" | "rctrl" => Some((VK_CONTROL.0, true)),
        "shift" | "lshift" | "rshift" => Some((VK_LSHIFT.0, true)),
        "alt" | "menu" | "option" | "lalt" => Some((VK_LMENU.0, true)),
        "ralt" => Some((VK_RMENU.0, true)),
        "win" | "meta" | "super" | "cmd" | "lwin" => Some((VK_LWIN.0, true)),
        "rwin" => Some((VK_RWIN.0, true)),
        "enter" | "return" => Some((VK_RETURN.0, false)),
        "esc" | "escape" => Some((VK_ESCAPE.0, false)),
        "tab" => Some((VK_TAB.0, false)),
        "space" => Some((VK_SPACE.0, false)),
        "backspace" | "bksp" => Some((VK_BACK.0, false)),
        "insert" | "ins" => Some((VK_INSERT.0, false)),
        "delete" | "del" => Some((VK_DELETE.0, false)),
        "apps" | "contextmenu" => Some((VK_APPS.0, false)),
        "printscreen" | "prtsc" => Some((VK_SNAPSHOT.0, false)),
        "up" | "arrowup" => Some((VK_UP.0, false)),
        "down" | "arrowdown" => Some((VK_DOWN.0, false)),
        "left" | "arrowleft" => Some((VK_LEFT.0, false)),
        "right" | "arrowright" => Some((VK_RIGHT.0, false)),
        "home" => Some((VK_HOME.0, false)),
        "end" => Some((VK_END.0, false)),
        "pageup" | "pgup" => Some((VK_PRIOR.0, false)),
        "pagedown" | "pgdn" => Some((VK_NEXT.0, false)),
        ";" | "semicolon" => Some((0xBA, false)),
        "=" | "+" | "plus" | "equal" => Some((0xBB, false)),
        "," | "comma" => Some((0xBC, false)),
        "-" | "minus" => Some((0xBD, false)),
        "." | "period" => Some((0xBE, false)),
        "/" | "slash" => Some((0xBF, false)),
        "`" | "backquote" => Some((0xC0, false)),
        "[" | "bracketleft" => Some((0xDB, false)),
        "\\" | "backslash" => Some((0xDC, false)),
        "]" | "bracketright" => Some((0xDD, false)),
        "'" | "quote" => Some((0xDE, false)),
        s if s.starts_with('f') && s.len() <= 3 => {
            let num: u16 = s[1..].parse().ok()?;
            if (1..=24).contains(&num) {
                Some((VK_F1.0 + (num - 1), false))
            } else {
                None
            }
        }
        s if s.len() == 1 => {
            let b = s.as_bytes()[0];
            if b.is_ascii_lowercase() {
                Some(((b - b'a' + b'A') as u16, false))
            } else if b.is_ascii_digit() {
                Some((b as u16, false))
            } else {
                None
            }
        }
        _ => {
            let _ = (VK_SHIFT, VK_MENU);
            None
        }
    }
}

pub fn execute_turn_ended(
    req: TurnEndedRequest,
    turn_state: &mut ActiveTurnState,
    overlay: &mut OverlayBorder,
) -> TurnEndedResponse {
    let modifiers_released = turn_state.release_all_modifiers();
    // Yielding input or finishing a reply releases the shield, not the user's guides.
    if !matches!(req.reason.as_deref(), Some("turn_ended" | "pause")) {
        overlay.clear_annotations();
    }
    let overlay_hidden = overlay.hide();
    let foreground_restored =
        req.restore_foreground.unwrap_or(false) && turn_state.restore_foreground();
    turn_state.relinquish_foreground();

    TurnEndedResponse {
        status: "ok",
        modifiers_released,
        overlay_hidden,
        foreground_restored,
    }
}

pub fn execute_act(
    req: &ActRequest,
    ring: &mut SnapshotRingBuffer,
    clipboard: &ClipboardHelper,
    overlay: &mut OverlayBorder,
    turn_state: &mut ActiveTurnState,
    mut ui_events: Option<&mut UiEventWatcher>,
    ct: &CancellationToken,
) -> ActResponse {
    let token = ct.child_token();
    let ct = &token;
    turn_state.last_post_input_qpc = None;
    if let Ok(mut active) = ACTIVE.lock() {
        *active = Some((req.control_epoch, token.clone()));
    }
    if !current_epoch(req.control_epoch) || ct.is_cancelled() {
        return single_error_response(
            SidecarErrorCode::ErrCancelled,
            "Stale control epoch",
            DeliveryState::NotDelivered,
            RetrySafety::Unsafe,
            true,
        );
    }
    let started = Instant::now();
    if let Some(cfg) = req._overlay.clone() {
        overlay.apply_config(cfg);
    }
    if is_secure_desktop_active() {
        return single_error_response(
            SidecarErrorCode::ErrSecureDesktopBlocked,
            "Windows secure desktop (UAC or lock screen) is active.",
            DeliveryState::NotDelivered,
            RetrySafety::Unsafe,
            turn_state.observation_required,
        );
    }

    let monitor = req.window_id.starts_with("monitor:");
    let Some(root_hwnd) = (if monitor {
        Some(0)
    } else {
        parse_hwnd_id(&req.window_id)
    }) else {
        return single_error_response(
            SidecarErrorCode::ErrInvalidArgs,
            format!("Invalid window_id: {}", req.window_id),
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            turn_state.observation_required,
        );
    };
    if !monitor && !window_exists(root_hwnd) {
        return single_error_response(
            if ring.latest_for_hwnd(root_hwnd).is_some() {
                SidecarErrorCode::ErrStaleRef
            } else {
                SidecarErrorCode::ErrWindowNotFound
            },
            format!("Window {} no longer exists.", req.window_id),
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            true,
        );
    }
    if is_protected_host_window(root_hwnd) && !req.allow_protected_host_window {
        return single_error_response(
            SidecarErrorCode::ErrHostWindowProtected,
            "Target window belongs to the HBS host workbench and cannot be inspected or controlled.",
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            turn_state.observation_required,
        );
    }

    if matches!(
        req.action,
        Some(ActKind::Annotate | ActKind::ClearAnnotations)
    ) && req.batch.is_none()
    {
        if req.action == Some(ActKind::ClearAnnotations) {
            overlay.clear_annotations();
            return desktop::success(0, false);
        }
        let origin = if monitor {
            crate::win32::monitor::active(&req.window_id).map(|d| d.rect)
        } else {
            get_extended_frame_bounds(root_hwnd)
        };
        let Some(origin) = origin else {
            return single_error_response(
                SidecarErrorCode::ErrStaleRef,
                "Invalid target",
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                true,
            );
        };
        return desktop::annotate(req, root_hwnd, origin, ring, overlay, ct);
    }
    if !monitor {
        let (_host_pid, eff_pid) = resolve_window_pids(root_hwnd);
        let identity = query_process_identity(eff_pid);
        if identity.elevated_over_self {
            return single_error_response(
                SidecarErrorCode::ErrUipiElevationRequired,
                format!(
                    "Target window ({}) runs at higher integrity (Administrator); UIPI blocks input injection.",
                    identity.exe_name
                ),
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                turn_state.observation_required,
            );
        }
    }
    if raw_input::escape() {
        return single_error_response(
            SidecarErrorCode::UserInterrupted,
            "Double Escape stopped desktop control.",
            DeliveryState::NotDelivered,
            RetrySafety::Unsafe,
            true,
        );
    }

    // Assemble execution step list (either explicit `batch` or single-step fields)
    let steps: Vec<ActStep> = if let Some(ref batch) = req.batch {
        if batch.is_empty() {
            return single_error_response(
                SidecarErrorCode::ErrInvalidArgs,
                "`batch` array must not be empty.",
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                turn_state.observation_required,
            );
        }
        batch.clone()
    } else if let Some(action) = req.action {
        vec![ActStep {
            action,
            target_ref: req.target_ref.clone(),
            target: req.target.clone(),
            point: req.point,
            to_point: req.to_point,
            to_ref: req.to_ref.clone(),
            text: req.text.clone(),
            keys: req.keys.clone(),
            modifiers: req.modifiers.clone(),
            scroll_delta: req.scroll_delta,
            crop_id: req.crop_id.clone(),
            submit: req.submit,
            wait_ms: req.wait_ms,
            hold_ms: req.hold_ms,
            relative_delta: req.relative_delta,
        }]
    } else {
        return single_error_response(
            SidecarErrorCode::ErrInvalidArgs,
            "Provide either `action` or `batch`.",
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            turn_state.observation_required,
        );
    };

    if !steps.iter().all(valid_press) {
        return single_error_response(
            SidecarErrorCode::ErrInvalidArgs,
            "Invalid hold_ms or relative_delta.",
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            false,
        );
    }
    if steps.iter().any(|s| {
        matches!(s.action, ActKind::Annotate | ActKind::ClearAnnotations)
            || !monitor && matches!(s.action, ActKind::MouseDown | ActKind::MouseUp)
    }) {
        return single_error_response(
            SidecarErrorCode::ErrInvalidArgs,
            "Pass annotations separately. Button pairs require a shared monitor.",
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            false,
        );
    }
    if monitor {
        return desktop::execute(req, &steps, ring, clipboard, overlay, turn_state, ct);
    }
    if let Some(w) = ui_events.as_deref_mut() {
        w.watch_window(root_hwnd);
    }
    // Protect the already active target during the initial quiet wait too.
    // Never cover an unrelated foreground window to acquire control.
    if unsafe { hwnd_to_isize(GetForegroundWindow()) } == root_hwnd
        && !is_window_minimized(root_hwnd)
    {
        overlay.ensure_passive_for_window(root_hwnd);
    }

    let baseline_title = get_window_title_raw(root_hwnd);
    let baseline_popups: HashSet<isize> = discover_owned_popups(root_hwnd)
        .into_iter()
        .map(|p| p.hwnd)
        .collect();

    if req.foreground_only
        && (unsafe { hwnd_to_isize(GetForegroundWindow()) } != root_hwnd
            || !baseline_popups.is_empty())
    {
        return single_error_response(
            SidecarErrorCode::ErrStaleRef,
            "The active window changed. Do not resume without a new observation.",
            DeliveryState::NotDelivered,
            RetrySafety::Unsafe,
            true,
        );
    }
    if let Some(ref expected) = req.expected_window {
        let fg = unsafe { hwnd_to_isize(GetForegroundWindow()) };
        let matches = build_window_summary(root_hwnd, fg).is_some_and(|win| {
            win.foreground
                && !win.minimized
                && !win.hung
                && !win.cloaked
                && win.pid == expected.pid
                && win.exe_name == expected.exe_name
                && win.class_name == expected.class_name
                && win.title == expected.title
                && win.elevated == expected.elevated
                && win.bounds_px == expected.bounds_px
                && win.dpi == expected.dpi
        });
        if !matches {
            return single_error_response(
                SidecarErrorCode::ErrStaleRef,
                "Window focus, bounds, or DPI changed; re-observe before continuing.",
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                true,
            );
        }
    }
    let total_steps = steps.len();
    let speed_tier = if total_steps >= 3 {
        PointerSpeedTier::RapidCombo
    } else if total_steps == 2 {
        PointerSpeedTier::Compact
    } else {
        PointerSpeedTier::Normal
    };
    let auto_mode = req.auto_observe.unwrap_or(AutoObserveMode::Diff);
    let mut step_details = Vec::with_capacity(total_steps);
    let mut completed_steps = 0usize;
    let mut used_l3 = false;
    let mut last_channel = None;
    let mut last_delivery = DeliveryState::NotDelivered;
    let mut last_post_delivery_anim_ms = 0u64;
    let mut last_step_event_baseline: Option<UiEventSnapshot> =
        ui_events.as_deref().map(UiEventWatcher::snapshot);
    let before_steps = last_step_event_baseline;
    let delivery_start = Instant::now();
    // Hold one outer pass-through guard across contiguous point-only L3 batches
    // so shield restore drains once at batch end without disabling the shield across waits/selectors.
    let contiguous_l3_batch = total_steps > 1
        && steps
            .iter()
            .all(|s| s.target.is_none() && s.target_ref.is_none() && s.wait_ms.unwrap_or(0) == 0);
    let mut batch_passthrough = contiguous_l3_batch.then(|| overlay.scoped_passthrough());

    for (idx, step) in steps.iter().enumerate() {
        if let Some(code) = before_step_error(ct) {
            drop(batch_passthrough.take());
            turn_state.release_all_modifiers();
            turn_state.relinquish_foreground();
            overlay.hide();
            return finalize_batch_stop(
                req.allow_protected_host_window,
                code,
                "Action cancelled.",
                DeliveryState::NotDelivered,
                completed_steps,
                total_steps,
                step_details,
                root_hwnd,
                &baseline_title,
                &baseline_popups,
                auto_mode,
                ring,
                turn_state,
                ui_events.as_deref().zip(last_step_event_baseline),
                ct,
            );
        }

        // Between batch steps, verify window still exists and no unexpected modal dialog interrupted
        if idx > 0 {
            if !window_exists(root_hwnd) {
                drop(batch_passthrough.take());
                overlay.hide();
                turn_state.observation_required = true;
                return finalize_batch_stop(
                    req.allow_protected_host_window,
                    SidecarErrorCode::ErrStaleRef,
                    "Target window closed mid-batch; re-observe before continuing.",
                    DeliveryState::NotDelivered,
                    completed_steps,
                    total_steps,
                    step_details,
                    root_hwnd,
                    &baseline_title,
                    &baseline_popups,
                    auto_mode,
                    ring,
                    turn_state,
                    ui_events.as_deref().zip(last_step_event_baseline),
                    ct,
                );
            }
            // Allow live `target` selectors and `hotkey` steps to interact directly with newly opened `#32770` dialogs
            if step.target.is_none() && step.action != ActKind::Hotkey {
                let current_popups = discover_owned_popups(root_hwnd);
                let unexpected_modal = current_popups
                    .iter()
                    .any(|p| !baseline_popups.contains(&p.hwnd) && p.class_name == "#32770");
                if unexpected_modal {
                    drop(batch_passthrough.take());
                    overlay.hide();
                    turn_state.observation_required = true;
                    return finalize_batch_stop(
                        req.allow_protected_host_window,
                        SidecarErrorCode::ErrStaleRef,
                        "A new modal dialog opened during batch execution; use `post_observation` refs or `target` selector.",
                        DeliveryState::NotDelivered,
                        completed_steps,
                        total_steps,
                        step_details,
                        root_hwnd,
                        &baseline_title,
                        &baseline_popups,
                        auto_mode,
                        ring,
                        turn_state,
                        ui_events.as_deref().zip(last_step_event_baseline),
                        ct,
                    );
                }
            }
        }

        last_step_event_baseline = ui_events.as_deref().map(UiEventWatcher::snapshot);

        let mut step_l3 = false;
        let mut step_qpc = None;
        let exec_res = execute_single_step(
            idx,
            root_hwnd,
            req.allow_protected_host_window,
            req.snapshot_id.as_deref(),
            step,
            speed_tier,
            &baseline_popups,
            ring,
            clipboard,
            overlay,
            turn_state,
            ui_events.as_deref(),
            &mut step_l3,
            &mut step_qpc,
            ct,
        );
        if let Some(qpc) = step_qpc {
            turn_state.last_post_input_qpc = Some(qpc);
        }
        used_l3 |= step_l3;
        if step_l3 {
            if exec_res.is_err() {
                turn_state.relinquish_foreground();
            } else if let Some(change) = turn_state.foreground.as_mut() {
                if let Some(tick) = last_input() {
                    change.last_input = tick;
                } else {
                    turn_state.relinquish_foreground();
                }
            }
        }

        match exec_res {
            Ok((delivery, channel, detail, anim_ms)) => {
                completed_steps += 1;
                // A verified final step cannot verify earlier unconfirmed inputs.
                if last_delivery != DeliveryState::DeliveredUnverified {
                    last_delivery = delivery;
                }
                last_channel = Some(channel);
                last_post_delivery_anim_ms = anim_ms;
                step_details.push(StepExecutionDetail {
                    index: idx,
                    action: step.action,
                    status: "ok",
                    delivery,
                    retry: RetrySafety::Unsafe,
                    channel_used: Some(channel),
                    error_code: None,
                    detail: Some(detail),
                });
            }
            Err((code, delivery, retry, msg)) => {
                drop(batch_passthrough.take());
                overlay.hide();
                if matches!(
                    code,
                    SidecarErrorCode::UserInterrupted
                        | SidecarErrorCode::ErrCancelled
                        | SidecarErrorCode::ErrInputCollision
                ) {
                    turn_state.release_all_modifiers();
                    turn_state.relinquish_foreground();
                }
                if code == SidecarErrorCode::UserInterrupted {
                    turn_state.observation_required = true;
                }
                step_details.push(StepExecutionDetail {
                    index: idx,
                    action: step.action,
                    status: "error",
                    delivery,
                    retry,
                    channel_used: None,
                    error_code: Some(code.as_wire_code()),
                    detail: Some(msg.clone()),
                });
                let top_retry = if completed_steps > 0 || delivery != DeliveryState::NotDelivered {
                    RetrySafety::Unsafe
                } else {
                    retry
                };
                let top_delivery = if completed_steps > 0 && delivery == DeliveryState::NotDelivered
                {
                    DeliveryState::DeliveredUnverified
                } else {
                    delivery
                };
                let settle_ms = if used_l3 {
                    POST_ACTION_SETTLE_L3_MS
                } else {
                    POST_ACTION_SETTLE_L1_MS
                };
                let (mut feedback, popups) = settle_and_collect_feedback(
                    root_hwnd,
                    &baseline_title,
                    &baseline_popups,
                    used_l3,
                    0,
                    settle_ms,
                    ui_events.as_deref().zip(last_step_event_baseline),
                    ct,
                );
                let post_observation = if code == SidecarErrorCode::ErrStaleRef
                    && auto_mode != AutoObserveMode::None
                    && feedback.window_alive
                    && !is_window_minimized(root_hwnd)
                {
                    capture_inline_semantic_observation(
                        root_hwnd,
                        req.allow_protected_host_window,
                        AutoObserveMode::Skeleton,
                        None,
                        None,
                        Some(popups),
                        ring,
                        &mut turn_state.observation_required,
                        ct,
                    )
                } else {
                    None
                };
                if post_observation.is_some() && !feedback.title_changed {
                    feedback.window_title = None;
                }
                return ActResponse {
                    status: "error",
                    error_code: Some(code.as_wire_code()),
                    message: Some(msg),
                    delivery: top_delivery,
                    retry: top_retry,
                    channel_used: last_channel,
                    completed_steps,
                    total_steps,
                    observation_required: code == SidecarErrorCode::ErrStaleRef
                        || turn_state.observation_required,
                    steps: step_details,
                    feedback: Some(feedback),
                    post_observation,
                };
            }
        }
    }

    drop(batch_passthrough);
    let post_input_qpc = turn_state
        .last_post_input_qpc
        .or_else(crate::observer::post_frame::capture_clock);
    turn_state.last_post_input_qpc = post_input_qpc;
    raw_input::finish_delivery();
    let settle_start = Instant::now();
    let visual = used_l3 && crate::observer::post_frame::eligible(req, ring);
    let lightweight_skip = req.skip_post_frame
        || (req.post_visual_region.is_some() && auto_mode == AutoObserveMode::None);
    let base_settle_ms = if visual || lightweight_skip {
        0
    } else if used_l3 {
        POST_ACTION_SETTLE_L3_MS
    } else {
        POST_ACTION_SETTLE_L1_MS
    };
    let effective_settle_ms = base_settle_ms.saturating_sub(last_post_delivery_anim_ms);
    let (mut feedback, popups) = settle_and_collect_feedback(
        root_hwnd,
        &baseline_title,
        &baseline_popups,
        used_l3,
        last_post_delivery_anim_ms,
        effective_settle_ms,
        ui_events
            .as_deref()
            .zip(last_step_event_baseline)
            .filter(|_| !visual && !lightweight_skip),
        ct,
    );

    if req.foreground_only
        && req.action == Some(ActKind::Scroll)
        && feedback.window_alive
        && !feedback.title_changed
        && popups.is_empty()
        && unsafe { hwnd_to_isize(GetForegroundWindow()) } == root_hwnd
    {
        if let Ok((x, y)) = resolve_target_physical_point(
            root_hwnd,
            req.snapshot_id.as_deref(),
            None,
            None,
            None,
            req.point.or(Some([500.0, 500.0])),
            ring,
        ) {
            if check_l3_point_occlusion(root_hwnd, x, y, false).is_ok() {
                feedback.vertical_scroll_percent =
                    crate::observer::uia::vertical_scroll_percent(x, y);
            }
        }
    }
    let observe_start = Instant::now();
    let stable_structure = ui_events
        .as_deref()
        .zip(before_steps)
        .is_some_and(|(watcher, before)| watcher.snapshot().structure_seq == before.structure_seq);
    let scope = if feedback.title_changed || !baseline_popups.is_empty() || !popups.is_empty() {
        None
    } else {
        req.post_observe_ref.as_deref().or_else(|| {
            implicit_feedback_ref(
                &steps,
                req.auto_observe,
                stable_structure,
                used_l3,
                last_delivery,
            )
        })
    };
    // Keep resting Ghost Agent Cursor + breathing target border visible across the turn until `turn_ended`
    let post_observation = if visual {
        turn_state.observation_required = true;
        None
    } else if lightweight_skip
        && feedback.window_alive
        && !is_window_minimized(root_hwnd)
        && !feedback.title_changed
        && popups.is_empty()
    {
        overlay.ensure_passive_for_window(root_hwnd);
        insert_lightweight_anchor(root_hwnd, ring, &mut turn_state.observation_required)
    } else if feedback.window_alive && !is_window_minimized(root_hwnd) {
        overlay.ensure_passive_for_window(root_hwnd);
        let fallback_mode = if lightweight_skip {
            AutoObserveMode::Skeleton
        } else {
            auto_mode
        };
        let obs = capture_inline_semantic_observation(
            root_hwnd,
            req.allow_protected_host_window,
            fallback_mode,
            req.snapshot_id.as_deref(),
            scope,
            Some(popups),
            ring,
            &mut turn_state.observation_required,
            ct,
        );
        if lightweight_skip && obs.is_none() {
            turn_state.observation_required = true;
        }
        obs
    } else {
        overlay.hide();
        None
    };

    if let Some(ref obs) = post_observation {
        if let Some(snap_mut) = ring.get_snapshot_mut(&obs.snapshot_id) {
            snap_mut.post_input_qpc = post_input_qpc;
        }
    }

    if post_observation.is_some() && !feedback.title_changed {
        feedback.window_title = None;
    }
    // Keep in-page menus alive through observation. Omitted = hold until turn end.
    if ct.is_cancelled() || req.keep_foreground == Some(true) {
        turn_state.relinquish_foreground();
    } else if req.keep_foreground == Some(false)
        && turn_state
            .foreground
            .as_ref()
            .is_some_and(|change| change.target.0 == root_hwnd)
    {
        turn_state.restore_foreground();
    }
    feedback.foreground_pending = turn_state.foreground.is_some();
    let response_steps = if total_steps == 1 {
        Vec::new()
    } else {
        step_details
    };
    tracing::debug!(
        steps = total_steps,
        l3 = used_l3,
        prepare_us = (delivery_start - started).as_micros() as u64,
        steps_us = (settle_start - delivery_start).as_micros() as u64,
        settle_us = (observe_start - settle_start).as_micros() as u64,
        post_us = observe_start.elapsed().as_micros() as u64,
        scoped = post_observation
            .as_ref()
            .is_some_and(|obs| obs.scope_ref.is_some()),
        total_us = started.elapsed().as_micros() as u64,
        "desktop.act"
    );

    ActResponse {
        status: "ok",
        error_code: None,
        message: None,
        delivery: last_delivery,
        retry: RetrySafety::Unsafe,
        channel_used: last_channel,
        completed_steps,
        total_steps,
        observation_required: turn_state.observation_required,
        steps: response_steps,
        feedback: Some(feedback),
        post_observation,
    }
}

struct ResolvedSemanticTarget {
    role: &'static str,
    checked_state: Option<&'static str>,
    bounds_abs: RectPx,
    secure: bool,
    live_uia: Option<UIElement>,
}

#[allow(clippy::too_many_arguments)]
fn execute_single_step(
    step_index: usize,
    root_hwnd: isize,
    allow_host: bool,
    default_snapshot_id: Option<&str>,
    step: &ActStep,
    speed_tier: PointerSpeedTier,
    known_owned_popups: &HashSet<isize>,
    ring: &SnapshotRingBuffer,
    clipboard: &ClipboardHelper,
    overlay: &mut OverlayBorder,
    turn_state: &mut ActiveTurnState,
    ui_events: Option<&UiEventWatcher>,
    used_l3: &mut bool,
    post_input_qpc: &mut Option<i64>,
    ct: &CancellationToken,
) -> Result<
    (DeliveryState, DeliveryChannel, String, u64),
    (SidecarErrorCode, DeliveryState, RetrySafety, String),
> {
    let has_modifiers = step.modifiers.as_ref().is_some_and(|m| !m.is_empty());
    let minimized = is_window_minimized(root_hwnd);

    // Optional explicit wait before non-selector step execution
    if step.target.is_none() {
        if let Some(wait_ms) = step.wait_ms.filter(|&ms| ms > 0) {
            wait_in_phase(wait_ms.min(5_000), ct, crate::timing::Phase::Declared).map_err(
                |code| {
                    (
                        code,
                        DeliveryState::NotDelivered,
                        RetrySafety::Safe,
                        "Interrupted during pre-step wait.".to_string(),
                    )
                },
            )?;
        }
    }

    let resolve_start = Instant::now();
    let resolved_target: Option<ResolvedSemanticTarget> = if let Some(ref target_ref) =
        step.target_ref
    {
        let Some((snap, anchor)) =
            ring.resolve_element_ref(target_ref, default_snapshot_id, root_hwnd)
        else {
            return Err((
                SidecarErrorCode::ErrStaleRef,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                format!("Element ref {target_ref} is expired or unknown; run observe first."),
            ));
        };
        if step_index == 0 && snap.input_baseline.stale_target(root_hwnd) {
            return Err((
                SidecarErrorCode::ErrStaleRef,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                "Target changed since observation. Verify the active page before acting.".into(),
            ));
        }
        let (live_uia, bounds_abs) = if anchor.live_uia.is_some() {
            let (fresh, bounds) = refresh_anchor(anchor, minimized).map_err(|code| {
                (
                    code,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    format!("Element {target_ref} changed or became unavailable; re-observe."),
                )
            })?;
            (Some(fresh), bounds)
        } else {
            (None, anchor.bounds_abs)
        };
        Some(ResolvedSemanticTarget {
            role: anchor.role,
            checked_state: anchor.checked_state,
            bounds_abs,
            secure: anchor.secure,
            live_uia,
        })
    } else if let Some(ref selector) = step.target {
        let poll_ms = step
            .wait_ms
            .unwrap_or(if step_index > 0 { 650 } else { 0 })
            .min(5_000);
        let _timer = step
            .wait_ms
            .map(|_| crate::timing::measure(crate::timing::Phase::Declared));
        let matched = find_live_element_by_selector(root_hwnd, selector, poll_ms, ui_events, ct)
            .map_err(|code| {
                (
                    code,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    format!(
                        "Live target selector {:?} did not match any control within {poll_ms}ms.",
                        selector
                    ),
                )
            })?;
        Some(ResolvedSemanticTarget {
            role: matched.role,
            checked_state: matched.checked_state,
            bounds_abs: matched.bounds_abs,
            secure: matched.secure,
            live_uia: Some(matched.live_element),
        })
    } else {
        None
    };

    tracing::debug!(
        step = step_index,
        resolve_us = resolve_start.elapsed().as_micros() as u64,
        "desktop.resolve"
    );
    if ct.is_cancelled() {
        return Err((
            SidecarErrorCode::ErrCancelled,
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            "Action cancelled before input.".into(),
        ));
    }
    if let Some(code) = before_step_error(ct) {
        return Err((
            code,
            DeliveryState::NotDelivered,
            RetrySafety::Unsafe,
            "Action interrupted before delivery".into(),
        ));
    }
    let prepare_physical = |overlay: &mut OverlayBorder| {
        // Even a first hotkey without a snapshot must not follow the user
        // across a change of foreground, tab or geometry while yielding.
        let before = raw_input::Baseline::capture(root_hwnd, get_extended_frame_bounds(root_hwnd));
        let ready = raw_input::before_physical(ct, overlay).and_then(|()| {
            if is_secure_desktop_active() {
                return Err(SidecarErrorCode::ErrSecureDesktopBlocked);
            }
            before.validate(root_hwnd, get_extended_frame_bounds(root_hwnd))?;
            if step_index != 0 {
                return Ok(());
            }
            let reference = step
                .target_ref
                .as_deref()
                .and_then(|id| ring.resolve_element_ref(id, default_snapshot_id, root_hwnd))
                .map(|(snap, _)| snap);
            if let Some(snap) = reference
                .or_else(|| default_snapshot_id.and_then(|sid| ring.get_snapshot(sid)))
                .or_else(|| ring.latest_for_hwnd(root_hwnd))
            {
                if snap.root_hwnd != root_hwnd {
                    return Err(SidecarErrorCode::ErrStaleRef);
                }
                snap.input_baseline
                    .validate(root_hwnd, get_extended_frame_bounds(root_hwnd))?;
            }
            Ok(())
        });
        ready.map_err(|code| {
            (
                code,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                if code == SidecarErrorCode::UserInterrupted {
                    "Double Escape stopped desktop control.".to_string()
                } else {
                    "Target or foreground changed. Observe the latest window before continuing."
                        .to_string()
                },
            )
        })
    };
    // 1. Try L1 UIA silent semantic channel first when addressing a semantic target without modifiers
    if let Some(ref rt) = resolved_target {
        if let Some(ref live_el) = rt.live_uia {
            if !has_modifiers {
                // Some providers (including Electron) activate their window in
                // Invoke. Attribute only an observed switch during this call,
                // with no intervening mouse/keyboard input, to the agent.
                let before_uia = ForegroundChange::before_uia(root_hwnd, known_owned_popups);
                let l1_attempt = match step.action {
                    ActKind::Click if step.hold_ms.is_none() => Some(try_l1_click(live_el)),
                    ActKind::SetValue => {
                        let text = step.text.as_deref().ok_or_else(|| {
                            (
                                SidecarErrorCode::ErrInvalidArgs,
                                DeliveryState::NotDelivered,
                                RetrySafety::Safe,
                                "`text` is required for set_value.".to_string(),
                            )
                        })?;
                        if step.submit.unwrap_or(false) {
                            if minimized {
                                return Err((
                                    SidecarErrorCode::ErrWindowMinimized,
                                    DeliveryState::NotDelivered,
                                    RetrySafety::Safe,
                                    "Window is minimized; call window_manage(op=\"restore\") before set_value with submit=true."
                                        .to_string(),
                                ));
                            }
                            if !rt.bounds_abs.is_empty() {
                                // When `submit=true` already requires foreground + hardware Enter,
                                // prefer L3 click-focus + Ctrl+A + text input + Enter so reactive
                                // web controls (Vue/React inputs, lazy-hydrated search boxes, Omnibox)
                                // receive genuine DOM focus and `InputEvent` updates before `VK_RETURN`.
                                None
                            } else {
                                prepare_physical(overlay)?;
                                ensure_l3_foreground(root_hwnd, overlay, turn_state)?;
                                *used_l3 = true;
                                let _ = live_el.try_focus();
                                wait_with_human_guard(FIELD_FOCUS_SETTLE_MS, ct).map_err(
                                    |code| {
                                        (
                                            code,
                                            DeliveryState::DeliveredUnverified,
                                            RetrySafety::Unsafe,
                                            "Interrupted during field focus".to_string(),
                                        )
                                    },
                                )?;
                                Some(try_l1_set_value(live_el, text, rt.secure))
                            }
                        } else {
                            Some(try_l1_set_value(live_el, text, rt.secure))
                        }
                    }
                    ActKind::Check => Some(try_l1_toggle(live_el, true)),
                    ActKind::Uncheck => Some(try_l1_toggle(live_el, false)),
                    ActKind::Scroll => {
                        let [dx, dy] = step.scroll_delta.unwrap_or([0, -3]);
                        Some(try_l1_scroll(live_el, dx, dy))
                    }
                    _ => None,
                };

                if let Some(outcome) = l1_attempt {
                    if let Some(err_code) = outcome.error_code {
                        return Err((err_code, outcome.delivery, outcome.retry, outcome.detail));
                    }
                    if outcome.delivered {
                        if !*used_l3
                            && let Some(change) = before_uia
                            && change.still_owned(WindowIdentity::foreground(), last_input())
                        {
                            turn_state.remember_foreground(change);
                        }
                        let mut post_anim_ms = 0u64;
                        if !minimized && !rt.bounds_abs.is_empty() {
                            let cx = (rt.bounds_abs.left + rt.bounds_abs.right) / 2;
                            let cy = (rt.bounds_abs.top + rt.bounds_abs.bottom) / 2;
                            let pulse = matches!(
                                step.action,
                                ActKind::Click
                                    | ActKind::Check
                                    | ActKind::Uncheck
                                    | ActKind::SetValue
                            );
                            post_anim_ms = overlay.animate_agent_pointer(
                                root_hwnd, cx, cy, pulse, speed_tier, false, ct,
                            );
                        }
                        // Optional submit Enter after L1 set_value (bounds-empty fallback)
                        if step.action == ActKind::SetValue && step.submit.unwrap_or(false) {
                            prepare_physical(overlay).map_err(|(code, _, _, msg)| {
                                (
                                    code,
                                    DeliveryState::DeliveredUnverified,
                                    RetrySafety::Unsafe,
                                    msg,
                                )
                            })?;
                            ensure_l3_foreground(root_hwnd, overlay, turn_state).map_err(
                                |(code, _, _, msg)| {
                                    (
                                        code,
                                        DeliveryState::DeliveredUnverified,
                                        RetrySafety::Unsafe,
                                        msg,
                                    )
                                },
                            )?;
                            wait_with_human_guard(SUBMIT_ENTER_SETTLE_MS, ct).map_err(|code| {
                                (
                                    code,
                                    DeliveryState::DeliveredUnverified,
                                    RetrySafety::Unsafe,
                                    "Interrupted before submit".into(),
                                )
                            })?;
                            *used_l3 = true;
                            post_anim_ms = 0;
                            *post_input_qpc = crate::observer::post_frame::capture_clock();
                            send_vk_event(VK_RETURN.0, false);
                            send_vk_event(VK_RETURN.0, true);
                        }
                        return Ok((
                            outcome.delivery,
                            outcome.channel.unwrap_or(DeliveryChannel::Uia),
                            outcome.detail,
                            post_anim_ms,
                        ));
                    }
                }
            }
        }

        // Semantic Check/Uncheck guards before falling back to L3 physical clicks
        if step.action == ActKind::Uncheck && rt.role == "radio" {
            return Err((
                SidecarErrorCode::ErrInvalidArgs,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                "Radio buttons cannot be unchecked directly; click or check another radio option instead."
                    .to_string(),
            ));
        }
        if !has_modifiers {
            if step.action == ActKind::Check
                && matches!(rt.checked_state, Some("checked" | "selected"))
            {
                return Ok((
                    DeliveryState::DeliveredVerified,
                    DeliveryChannel::Uia,
                    "Control is already checked/selected (idempotent no-op).".to_string(),
                    0,
                ));
            }
            if step.action == ActKind::Uncheck && rt.checked_state == Some("unchecked") {
                return Ok((
                    DeliveryState::DeliveredVerified,
                    DeliveryChannel::Uia,
                    "Control is already unchecked (idempotent no-op).".to_string(),
                    0,
                ));
            }
        }
    }

    prepare_physical(overlay)?;
    // 2. Entering L3 physical hardware channel: window must not be minimized
    if minimized {
        return Err((
            SidecarErrorCode::ErrWindowMinimized,
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            "Window is minimized; call window_manage(op=\"restore\") before L3 physical actions."
                .to_string(),
        ));
    }

    ensure_l3_foreground(root_hwnd, overlay, turn_state)?;
    *used_l3 = true;

    let modifier_vks = parse_modifier_list(step.modifiers.as_deref())?;

    match step.action {
        ActKind::MouseDown | ActKind::MouseUp | ActKind::Annotate | ActKind::ClearAnnotations => {
            unreachable!()
        }
        ActKind::MoveRelative => {
            deliver_l3_move_relative(
                step.relative_delta.unwrap(),
                &modifier_vks,
                turn_state,
                post_input_qpc,
                || Ok(()),
            )
            .map_err(|code| {
                (
                    code,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    "Interrupted before relative pointer motion.".to_string(),
                )
            })?;
            Ok((
                DeliveryState::DeliveredUnverified,
                DeliveryChannel::SendInput,
                "Sent relative pointer motion.".into(),
                0,
            ))
        }
        ActKind::Hotkey => {
            let (mods, primary_vks) = parse_hotkey_vks(step.keys.as_deref(), &modifier_vks)
                .map_err(|msg| {
                    (
                        SidecarErrorCode::ErrInvalidArgs,
                        DeliveryState::NotDelivered,
                        RetrySafety::Safe,
                        msg,
                    )
                })?;
            deliver_l3_hotkey(
                root_hwnd,
                &mods,
                &primary_vks,
                step.hold_ms,
                ring,
                turn_state,
                post_input_qpc,
                ct,
                || Ok(()),
            )
            .map_err(press_error)?;
            Ok((
                DeliveryState::DeliveredUnverified,
                DeliveryChannel::SendInput,
                format!("Sent hotkey {:?}.", step.keys.as_deref().unwrap_or(&[])),
                0,
            ))
        }
        ActKind::TypeText | ActKind::SetValue => {
            let text = step.text.as_deref().ok_or_else(|| {
                (
                    SidecarErrorCode::ErrInvalidArgs,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    "`text` is required for type_text / set_value.".to_string(),
                )
            })?;

            // If target_ref, target selector, or point is supplied, click to focus the input control first
            if resolved_target.is_some() || step.point.is_some() {
                let (px, py) = resolve_target_physical_point(
                    root_hwnd,
                    default_snapshot_id,
                    step.crop_id.as_deref(),
                    resolved_target.as_ref(),
                    step.target_ref.as_deref(),
                    step.point,
                    ring,
                )?;
                let _pass = overlay.scoped_passthrough();
                check_l3_point_occlusion(root_hwnd, px, py, allow_host).map_err(
                    |(code, msg)| (code, DeliveryState::NotDelivered, RetrySafety::Safe, msg),
                )?;
                let _ =
                    overlay.animate_agent_pointer(root_hwnd, px, py, true, speed_tier, true, ct);
                perform_l3_click(px, py, ActKind::Click, None, post_input_qpc, ct)?;
                wait_with_human_guard(CLICK_FOCUS_SETTLE_MS, ct).map_err(|code| {
                    (
                        code,
                        DeliveryState::DeliveredUnverified,
                        RetrySafety::Unsafe,
                        "Interrupted after focusing input field.".to_string(),
                    )
                })?;
            }

            if step.action == ActKind::SetValue {
                // Select existing field contents via Ctrl+A before replacing
                let _ctrl = PressedModifiersGuard::press(turn_state, &[VK_CONTROL.0]);
                send_vk_event(b'A' as u16, false);
                send_vk_event(b'A' as u16, true);
                drop(_ctrl);
                wait_with_human_guard(FIELD_FOCUS_SETTLE_MS, ct).map_err(|code| {
                    (
                        code,
                        DeliveryState::DeliveredUnverified,
                        RetrySafety::Unsafe,
                        "Interrupted during field focus".to_string(),
                    )
                })?;
                if text.is_empty() {
                    *post_input_qpc = crate::observer::post_frame::capture_clock();
                    send_vk_event(VK_BACK.0, false);
                    send_vk_event(VK_BACK.0, true);
                }
            }

            let channel = if !text.is_empty() {
                *post_input_qpc = crate::observer::post_frame::capture_clock();
                deliver_l3_text(text, clipboard, turn_state, ct, || Ok(()))?
            } else {
                DeliveryChannel::SendInput
            };

            if step.submit.unwrap_or(false) {
                wait_with_human_guard(SUBMIT_ENTER_SETTLE_MS, ct).map_err(|code| {
                    (
                        code,
                        DeliveryState::DeliveredUnverified,
                        RetrySafety::Unsafe,
                        "Interrupted before submit".to_string(),
                    )
                })?;
                *post_input_qpc = crate::observer::post_frame::capture_clock();
                send_vk_event(VK_RETURN.0, false);
                send_vk_event(VK_RETURN.0, true);
            }

            Ok((
                DeliveryState::DeliveredUnverified,
                channel,
                format!("Typed text ({} chars).", text.chars().count()),
                0,
            ))
        }
        ActKind::Click
        | ActKind::DoubleClick
        | ActKind::RightClick
        | ActKind::Hover
        | ActKind::Check
        | ActKind::Uncheck => {
            let (px, py) = resolve_target_physical_point(
                root_hwnd,
                default_snapshot_id,
                step.crop_id.as_deref(),
                resolved_target.as_ref(),
                step.target_ref.as_deref(),
                step.point,
                ring,
            )?;
            let _pass = overlay.scoped_passthrough();
            check_l3_point_occlusion(root_hwnd, px, py, allow_host).map_err(|(code, msg)| {
                (code, DeliveryState::NotDelivered, RetrySafety::Safe, msg)
            })?;
            let _guard = PressedModifiersGuard::press(turn_state, &modifier_vks);
            let effective_kind = match step.action {
                ActKind::Check | ActKind::Uncheck => ActKind::Click,
                other => other,
            };
            let pulse = !matches!(effective_kind, ActKind::Hover);
            let _ = overlay.animate_agent_pointer(root_hwnd, px, py, pulse, speed_tier, true, ct);
            perform_l3_click(px, py, effective_kind, step.hold_ms, post_input_qpc, ct)?;
            Ok((
                DeliveryState::DeliveredUnverified,
                DeliveryChannel::SendInput,
                format!("Executed {:?} at physical ({px}, {py}).", step.action),
                0,
            ))
        }
        ActKind::Scroll => {
            let (px, py) = resolve_target_physical_point(
                root_hwnd,
                default_snapshot_id,
                step.crop_id.as_deref(),
                resolved_target.as_ref(),
                step.target_ref.as_deref(),
                step.point.or(Some([500.0, 500.0])),
                ring,
            )?;
            let _pass = overlay.scoped_passthrough();
            check_l3_point_occlusion(root_hwnd, px, py, allow_host).map_err(|(code, msg)| {
                (code, DeliveryState::NotDelivered, RetrySafety::Safe, msg)
            })?;
            let [dx, dy] = step.scroll_delta.unwrap_or([0, -3]);
            let _guard = PressedModifiersGuard::press(turn_state, &modifier_vks);
            let _ = overlay.animate_agent_pointer(root_hwnd, px, py, false, speed_tier, true, ct);
            move_cursor_verified_or_occluded(px, py)?;
            wait_with_human_guard(SCROLL_SETTLE_MS, ct).map_err(|code| {
                (
                    code,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    "Interrupted before wheel scroll.".to_string(),
                )
            })?;
            deliver_l3_scroll(px, py, [dx, dy], post_input_qpc, || Ok(())).map_err(|code| {
                (
                    code,
                    DeliveryState::DeliveredUnverified,
                    RetrySafety::Unsafe,
                    "Interrupted during wheel scroll.".to_string(),
                )
            })?;
            Ok((
                DeliveryState::DeliveredUnverified,
                DeliveryChannel::SendInput,
                format!("Scrolled wheel delta=[{dx}, {dy}] at ({px}, {py})."),
                0,
            ))
        }
        ActKind::Drag => {
            let (sx, sy) = resolve_target_physical_point(
                root_hwnd,
                default_snapshot_id,
                step.crop_id.as_deref(),
                resolved_target.as_ref(),
                step.target_ref.as_deref(),
                step.point,
                ring,
            )?;
            let (ex, ey) = resolve_target_physical_point(
                root_hwnd,
                default_snapshot_id,
                step.crop_id.as_deref(),
                None,
                step.to_ref.as_deref(),
                step.to_point,
                ring,
            )?;
            let _pass = overlay.scoped_passthrough();
            check_l3_point_occlusion(root_hwnd, sx, sy, allow_host).map_err(|(code, msg)| {
                (code, DeliveryState::NotDelivered, RetrySafety::Safe, msg)
            })?;
            check_l3_point_occlusion(root_hwnd, ex, ey, allow_host).map_err(|(code, msg)| {
                (
                    code,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    format!("Drag destination occluded: {msg}"),
                )
            })?;
            let _guard = PressedModifiersGuard::press(turn_state, &modifier_vks);
            let _ = overlay.animate_agent_pointer(
                root_hwnd,
                sx,
                sy,
                true,
                PointerSpeedTier::Compact,
                true,
                ct,
            );
            move_cursor_verified_or_occluded(sx, sy)?;
            wait_with_human_guard(CLICK_SETTLE_MS, ct).map_err(|code| {
                (
                    code,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    "Interrupted before drag start.".to_string(),
                )
            })?;

            deliver_l3_drag((sx, sy), (ex, ey), post_input_qpc, ct, |(ix, iy)| {
                overlay.move_agent_pointer_immediate(root_hwnd, ix, iy, true);
                Ok(())
            })
            .map_err(|code| {
                (
                    code,
                    DeliveryState::DeliveredUnverified,
                    RetrySafety::Unsafe,
                    "User preempted physical drag mid-flight; released mouse button.".to_string(),
                )
            })?;
            Ok((
                DeliveryState::DeliveredUnverified,
                DeliveryChannel::SendInput,
                format!("Dragged from ({sx}, {sy}) to ({ex}, {ey})."),
                0,
            ))
        }
    }
}

fn may_deliver_to_foreground(target: isize, foreground: isize, owned_popup: bool) -> bool {
    foreground != 0 && (foreground == target || owned_popup)
}

fn ensure_l3_foreground(
    root_hwnd: isize,
    overlay: &mut OverlayBorder,
    turn_state: &mut ActiveTurnState,
) -> Result<(), (SidecarErrorCode, DeliveryState, RetrySafety, String)> {
    // The isolated UIA benchmark must fail closed if the provider declines an action.
    if std::env::args_os().any(|arg| arg == "--benchmark-uia-only") {
        return Err((
            SidecarErrorCode::ErrFocusDenied,
            DeliveryState::NotDelivered,
            RetrySafety::Unsafe,
            "Physical input disabled in the UIA benchmark.".into(),
        ));
    }
    let cur_fg = unsafe { hwnd_to_isize(GetForegroundWindow()) };
    let current = WindowIdentity::read(cur_fg);
    let input = last_input();
    if turn_state
        .foreground
        .as_ref()
        .is_some_and(|change| !change.still_owned(current, input))
    {
        turn_state.relinquish_foreground();
    }
    // Quiet input is not a request to activate a background window. Focus
    // changes belong to window_manage, never an implicit physical fallback.
    let owned_popup = cur_fg != root_hwnd
        && discover_owned_popups(root_hwnd)
            .iter()
            .any(|p| p.hwnd == cur_fg);
    if !may_deliver_to_foreground(root_hwnd, cur_fg, owned_popup) {
        return Err((
            SidecarErrorCode::ErrFocusDenied,
            DeliveryState::NotDelivered,
            RetrySafety::Unsafe,
            "Another window owns the foreground. Leave it active and re-observe when the target is active.".into(),
        ));
    }

    if let Some(bounds) = get_extended_frame_bounds(root_hwnd) {
        overlay.show_active_l3_for_window(root_hwnd, bounds);
    }
    Ok(())
}

/// RAII guard guaranteeing `MOUSEEVENTF_LEFTUP` is emitted at the last held coordinate
/// even on early interruption, cancellation, or safety-guard failure.
#[derive(Default)]
struct LeftButtonGuard(Option<(i32, i32)>);

impl LeftButtonGuard {
    fn press(&mut self, pos: (i32, i32)) {
        send_mouse_virtualdesk(pos.0, pos.1, MOUSEEVENTF_LEFTDOWN, 0);
        self.0 = Some(pos);
    }

    fn track(&mut self, pos: (i32, i32)) {
        self.0 = Some(pos);
    }

    fn release(&mut self, pos: (i32, i32)) {
        send_mouse_virtualdesk(pos.0, pos.1, MOUSEEVENTF_LEFTUP, 0);
        self.0 = None;
    }
}

impl Drop for LeftButtonGuard {
    fn drop(&mut self) {
        if let Some((x, y)) = self.0.take() {
            send_mouse_virtualdesk(x, y, MOUSEEVENTF_LEFTUP, 0);
        }
    }
}

fn move_cursor_verified_or_occluded(
    px: i32,
    py: i32,
) -> Result<(), (SidecarErrorCode, DeliveryState, RetrySafety, String)> {
    send_mouse_virtualdesk(px, py, MOUSE_EVENT_FLAGS(0), 0);
    if let Some((cx, cy)) = read_cursor_pos() {
        if (cx - px).abs() > CURSOR_PREEMPT_THRESHOLD_PX
            || (cy - py).abs() > CURSOR_PREEMPT_THRESHOLD_PX
        {
            return Err((
                SidecarErrorCode::ErrOccluded,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                "OS blocked physical cursor positioning (foreground lock or UIPI elevation boundary)."
                    .to_string(),
            ));
        }
    }
    Ok(())
}

fn cursor_drifted_beyond(target_x: i32, target_y: i32, radius_px: i64) -> bool {
    read_cursor_pos().is_none_or(|(cx, cy)| {
        let dx = i64::from(cx) - i64::from(target_x);
        let dy = i64::from(cy) - i64::from(target_y);
        dx * dx + dy * dy >= radius_px * radius_px
    })
}

fn drag_step_point(start: (i32, i32), end: (i32, i32), step: i32, total_steps: i32) -> (i32, i32) {
    if step >= total_steps {
        return end;
    }
    let t = f64::from(step) / f64::from(total_steps);
    (
        start.0 + (f64::from(end.0 - start.0) * t).round() as i32,
        start.1 + (f64::from(end.1 - start.1) * t).round() as i32,
    )
}

fn deliver_l3_move_relative<F>(
    delta: [i32; 2],
    mods: &[u16],
    turn_state: &mut ActiveTurnState,
    post_input_qpc: &mut Option<i64>,
    mut before_inject: F,
) -> Result<(), SidecarErrorCode>
where
    F: FnMut() -> Result<(), SidecarErrorCode>,
{
    let _held = PressedModifiersGuard::press(turn_state, mods);
    before_inject()?;
    *post_input_qpc = crate::observer::post_frame::capture_clock();
    raw_input::inject(relative_input(delta), None);
    Ok(())
}

fn parse_hotkey_vks(
    keys: Option<&[String]>,
    extra_modifiers: &[u16],
) -> Result<(Vec<u16>, Vec<u16>), String> {
    let Some(keys) = keys.filter(|k| !k.is_empty()) else {
        return Err("`keys` array is required for hotkey (e.g. [\"Ctrl\", \"S\"]).".to_string());
    };
    let mut mods = extra_modifiers.to_vec();
    let mut primary_vks = Vec::new();
    for key_str in keys {
        let Some((vk, is_mod)) = parse_key_token(key_str) else {
            return Err(format!("Unsupported key name in hotkey: {key_str}"));
        };
        if is_mod && keys.len() > 1 {
            mods.push(vk);
        } else {
            primary_vks.push(vk);
        }
    }
    // If every token in a multi-key chord is a modifier (e.g. ["Ctrl", "Shift"]),
    // press the last modifier as the primary key so hold_ms and QPC capture still apply.
    if primary_vks.is_empty()
        && let Some(last_mod) = mods.pop()
    {
        primary_vks.push(last_mod);
    }
    Ok((mods, primary_vks))
}

#[allow(clippy::too_many_arguments)]
fn deliver_l3_hotkey<F>(
    root_hwnd: isize,
    mods: &[u16],
    primary_vks: &[u16],
    hold_ms: Option<u64>,
    ring: &SnapshotRingBuffer,
    turn_state: &mut ActiveTurnState,
    post_input_qpc: &mut Option<i64>,
    ct: &CancellationToken,
    mut before_each_key: F,
) -> Result<(), SidecarErrorCode>
where
    F: FnMut() -> Result<(), SidecarErrorCode>,
{
    let _ime = ImeGuard::suspend(root_hwnd, ring);
    let _guard = PressedModifiersGuard::press(turn_state, mods);
    for &vk in primary_vks {
        before_each_key()?;
        *post_input_qpc = crate::observer::post_frame::capture_clock();
        press_key(vk, hold_ms, ct)?;
    }
    Ok(())
}

fn deliver_l3_button_clicks<F>(
    px: i32,
    py: i32,
    kind: ActKind,
    hold_ms: Option<u64>,
    post_input_qpc: &mut Option<i64>,
    ct: &CancellationToken,
    mut before_each_press: F,
) -> Result<(), SidecarErrorCode>
where
    F: FnMut() -> Result<(), SidecarErrorCode>,
{
    let clicks = if kind == ActKind::DoubleClick { 2 } else { 1 };
    for i in 0..clicks {
        if i > 0 {
            wait_with_human_guard(DOUBLE_CLICK_GAP_MS, ct)?;
        }
        before_each_press()?;
        *post_input_qpc = crate::observer::post_frame::capture_clock();
        press_button(px, py, kind, hold_ms, ct)?;
    }
    Ok(())
}

fn deliver_l3_scroll<F>(
    px: i32,
    py: i32,
    delta: [i32; 2],
    post_input_qpc: &mut Option<i64>,
    mut before_axis: F,
) -> Result<(), SidecarErrorCode>
where
    F: FnMut() -> Result<(), SidecarErrorCode>,
{
    let [dx, dy] = delta;
    for (notches, flag) in [(dx, MOUSEEVENTF_HWHEEL), (dy, MOUSEEVENTF_WHEEL)] {
        if notches != 0 {
            before_axis()?;
            *post_input_qpc = crate::observer::post_frame::capture_clock();
            send_mouse_virtualdesk(px, py, flag, notches.saturating_mul(WHEEL_DELTA));
        }
    }
    Ok(())
}

fn deliver_l3_drag<F>(
    start: (i32, i32),
    end: (i32, i32),
    post_input_qpc: &mut Option<i64>,
    ct: &CancellationToken,
    mut on_step: F,
) -> Result<(), SidecarErrorCode>
where
    F: FnMut((i32, i32)) -> Result<(), SidecarErrorCode>,
{
    let mut button = LeftButtonGuard::default();
    *post_input_qpc = crate::observer::post_frame::capture_clock();
    button.press(start);
    let mut last = start;
    for i in 1..=DRAG_INTERPOLATION_STEPS {
        wait_with_human_guard(DRAG_STEP_DELAY_MS, ct)?;
        let next = drag_step_point(start, end, i, DRAG_INTERPOLATION_STEPS);
        on_step(next)?;
        send_mouse_virtualdesk(next.0, next.1, MOUSE_EVENT_FLAGS(0), 0);
        last = next;
        button.track(last);
    }
    on_step(last)?;
    button.release(last);
    Ok(())
}

fn perform_l3_click(
    px: i32,
    py: i32,
    kind: ActKind,
    hold_ms: Option<u64>,
    post_input_qpc: &mut Option<i64>,
    ct: &CancellationToken,
) -> Result<(), (SidecarErrorCode, DeliveryState, RetrySafety, String)> {
    if let Some(code) = guard_error(ct) {
        return Err((
            code,
            DeliveryState::NotDelivered,
            RetrySafety::Unsafe,
            "User interrupted pointer move".into(),
        ));
    }
    // Instant jump to destination + brief settle avoids sweeping unrelated hover menus along a path
    move_cursor_verified_or_occluded(px, py)?;
    if kind == ActKind::Hover {
        *post_input_qpc = crate::observer::post_frame::capture_clock();
    }
    wait_with_human_guard(CLICK_SETTLE_MS, ct).map_err(|code| {
        (
            code,
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            "User preempted cursor before click.".to_string(),
        )
    })?;

    if kind != ActKind::Hover {
        deliver_l3_button_clicks(px, py, kind, hold_ms, post_input_qpc, ct, || Ok(()))
            .map_err(press_error)?;
    }
    Ok(())
}

fn deliver_l3_text<F>(
    text: &str,
    clipboard: &ClipboardHelper,
    turn_state: &mut ActiveTurnState,
    ct: &CancellationToken,
    mut before_input: F,
) -> Result<DeliveryChannel, (SidecarErrorCode, DeliveryState, RetrySafety, String)>
where
    F: FnMut() -> Result<(), SidecarErrorCode>,
{
    if text.is_empty() {
        return Ok(DeliveryChannel::SendInput);
    }
    let is_single_line_unicode = text.chars().count() <= UNICODE_TYPING_MAX_CHARS
        && !text.chars().any(|c| matches!(c, '\n' | '\r' | '\t'));

    if is_single_line_unicode {
        for unit in text.encode_utf16() {
            if let Some(code) = guard_error(ct) {
                return Err((
                    code,
                    DeliveryState::DeliveredUnverified,
                    RetrySafety::Unsafe,
                    "Cancelled during text typing.".to_string(),
                ));
            }
            before_input().map_err(|code| {
                (
                    code,
                    DeliveryState::DeliveredUnverified,
                    RetrySafety::Unsafe,
                    "Target changed during text typing.".to_string(),
                )
            })?;
            send_unicode_unit(unit, false);
            send_unicode_unit(unit, true);
        }
        return Ok(DeliveryChannel::SendInput);
    }

    // Use private HWND_MESSAGE clipboard paste for multiline or large strings
    let backup = clipboard.stage_private_unicode_text(text).map_err(|e| {
        (
            SidecarErrorCode::ErrInternal,
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            e,
        )
    })?;

    if let Err(code) = before_input() {
        clipboard.restore_if_still_owner(backup);
        return Err((
            code,
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            "Target changed before clipboard paste.".to_string(),
        ));
    }

    {
        let _ctrl = PressedModifiersGuard::press(turn_state, &[VK_CONTROL.0]);
        send_vk_event(b'V' as u16, false);
        send_vk_event(b'V' as u16, true);
    }

    let guard_res = wait_with_human_guard(CLIPBOARD_PASTE_SETTLE_MS, ct);
    clipboard.restore_if_still_owner(backup);
    if let Err(code) = guard_res {
        return Err((
            code,
            DeliveryState::DeliveredUnverified,
            RetrySafety::Unsafe,
            "Interrupted right after clipboard paste.".to_string(),
        ));
    }
    Ok(DeliveryChannel::Clipboard)
}

fn resolve_target_physical_point(
    root_hwnd: isize,
    default_snapshot_id: Option<&str>,
    crop_id: Option<&str>,
    resolved_target: Option<&ResolvedSemanticTarget>,
    target_ref: Option<&str>,
    point: Option<[f64; 2]>,
    ring: &SnapshotRingBuffer,
) -> Result<(i32, i32), (SidecarErrorCode, DeliveryState, RetrySafety, String)> {
    if let Some(rt) = resolved_target {
        if let Some(ref live) = rt.live_uia {
            if let Ok(r) = live.get_bounding_rectangle() {
                let live_rect = RectPx {
                    left: r.get_left(),
                    top: r.get_top(),
                    right: r.get_right(),
                    bottom: r.get_bottom(),
                };
                if !live_rect.is_empty() {
                    return Ok((
                        (live_rect.left + live_rect.right) / 2,
                        (live_rect.top + live_rect.bottom) / 2,
                    ));
                }
            }
        }
        return Ok((
            (rt.bounds_abs.left + rt.bounds_abs.right) / 2,
            (rt.bounds_abs.top + rt.bounds_abs.bottom) / 2,
        ));
    }

    if let Some(ref_str) = target_ref {
        let Some((_snap, anchor)) =
            ring.resolve_element_ref(ref_str, default_snapshot_id, root_hwnd)
        else {
            return Err((
                SidecarErrorCode::ErrStaleRef,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                format!("Element ref {ref_str} not found in ring buffer; re-run observe."),
            ));
        };
        let bounds = if anchor.live_uia.is_some() {
            refresh_anchor(anchor, false)
                .map_err(|code| {
                    (
                        code,
                        DeliveryState::NotDelivered,
                        RetrySafety::Safe,
                        format!("Destination ref {ref_str} changed; re-observe before dragging."),
                    )
                })?
                .1
        } else {
            anchor.bounds_abs
        };
        return Ok((
            (bounds.left + bounds.right) / 2,
            (bounds.top + bounds.bottom) / 2,
        ));
    }

    let Some([nx, ny]) = point else {
        return Err((
            SidecarErrorCode::ErrInvalidArgs,
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            "Provide `target_ref`, `target` selector, or `point` ([x, y] in [0.0, 1000.0])."
                .to_string(),
        ));
    };
    if !nx.is_finite()
        || !ny.is_finite()
        || !(0.0..=1000.0).contains(&nx)
        || !(0.0..=1000.0).contains(&ny)
    {
        return Err((
            SidecarErrorCode::ErrInvalidArgs,
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            format!("Normalized coordinates [{nx}, {ny}] must be finite within [0.0, 1000.0]."),
        ));
    }

    if let Some(cid) = crop_id {
        let Some(crop) = ring.get_crop(cid) else {
            return Err((
                SidecarErrorCode::ErrStaleRef,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                format!("Crop anchor {cid} expired; re-run inspect_visual or observe."),
            ));
        };
        if crop.root_hwnd != root_hwnd {
            return Err((
                SidecarErrorCode::ErrInvalidArgs,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                format!("Crop anchor {cid} belongs to a different window."),
            ));
        }
        return Ok(crop.crop_rect_abs.denormalize_point(nx, ny));
    }

    let base_rect = if let Some(sid) = default_snapshot_id {
        let Some(snap) = ring.get_snapshot(sid) else {
            return Err((
                SidecarErrorCode::ErrStaleRef,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                format!("Snapshot {sid} expired from ring buffer; re-run observe."),
            ));
        };
        if snap.root_hwnd != root_hwnd {
            return Err((
                SidecarErrorCode::ErrInvalidArgs,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                format!("Snapshot {sid} belongs to a different window."),
            ));
        }
        snap.canvas_rect
    } else if let Some(snap) = ring.latest_for_hwnd(root_hwnd) {
        snap.canvas_rect
    } else {
        get_extended_frame_bounds(root_hwnd).ok_or_else(|| {
            (
                SidecarErrorCode::ErrWindowNotFound,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                "Unable to resolve target window bounds.".to_string(),
            )
        })?
    };

    Ok(base_rect.denormalize_point(nx, ny))
}

fn parse_modifier_list(
    mods: Option<&[String]>,
) -> Result<Vec<u16>, (SidecarErrorCode, DeliveryState, RetrySafety, String)> {
    let Some(list) = mods else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        match parse_key_token(item) {
            Some((vk, true)) => out.push(vk),
            _ => {
                return Err((
                    SidecarErrorCode::ErrInvalidArgs,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    format!("Unsupported modifier key: {item}"),
                ));
            }
        }
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn settle_and_collect_feedback(
    root_hwnd: isize,
    baseline_title: &str,
    baseline_popups: &HashSet<isize>,
    used_l3: bool,
    already_waited_ms: u64,
    fallback_settle_ms: u64,
    ui_events: Option<(&UiEventWatcher, UiEventSnapshot)>,
    ct: &CancellationToken,
) -> (ActionPostFeedback, Vec<OwnedPopupWindow>) {
    if let Some((watcher, event_baseline)) = ui_events {
        watcher.wait_for_post_action_quiescence(event_baseline, used_l3, already_waited_ms, ct);
    } else if fallback_settle_ms > 0 {
        std::thread::sleep(Duration::from_millis(fallback_settle_ms));
    }
    if !window_exists(root_hwnd) {
        return (
            ActionPostFeedback {
                vertical_scroll_percent: None,
                foreground_pending: false,
                window_alive: false,
                window_title: None,
                title_changed: true,
                active_popup_count: 0,
                new_popups: Vec::new(),
            },
            Vec::new(),
        );
    }
    let cur_title = get_window_title_raw(root_hwnd);
    let popups = discover_owned_popups(root_hwnd);
    let new_popups = popups
        .iter()
        .filter(|p| !baseline_popups.contains(&p.hwnd))
        .map(|p| p.to_summary())
        .collect();
    (
        ActionPostFeedback {
            vertical_scroll_percent: None,
            foreground_pending: false,
            window_alive: true,
            window_title: Some(wrap_untrusted_ui_content(&cur_title)),
            title_changed: cur_title != baseline_title,
            active_popup_count: popups.len(),
            new_popups,
        },
        popups,
    )
}

fn single_error_response(
    code: SidecarErrorCode,
    msg: impl Into<String>,
    delivery: DeliveryState,
    retry: RetrySafety,
    observation_required: bool,
) -> ActResponse {
    ActResponse {
        status: "error",
        error_code: Some(code.as_wire_code()),
        message: Some(msg.into()),
        delivery,
        retry,
        channel_used: None,
        completed_steps: 0,
        total_steps: 1,
        observation_required,
        steps: Vec::new(),
        feedback: None,
        post_observation: None,
    }
}

#[allow(clippy::too_many_arguments)]
fn finalize_batch_stop(
    allow_host: bool,
    code: SidecarErrorCode,
    msg: impl Into<String>,
    step_delivery: DeliveryState,
    completed_steps: usize,
    total_steps: usize,
    steps: Vec<StepExecutionDetail>,
    root_hwnd: isize,
    baseline_title: &str,
    baseline_popups: &HashSet<isize>,
    auto_mode: AutoObserveMode,
    ring: &mut SnapshotRingBuffer,
    turn_state: &mut ActiveTurnState,
    ui_events: Option<(&UiEventWatcher, UiEventSnapshot)>,
    ct: &CancellationToken,
) -> ActResponse {
    let delivery = if completed_steps > 0 {
        DeliveryState::DeliveredUnverified
    } else {
        step_delivery
    };
    let retry = if completed_steps > 0 {
        RetrySafety::Unsafe
    } else {
        RetrySafety::Safe
    };
    let (mut feedback, popups) = settle_and_collect_feedback(
        root_hwnd,
        baseline_title,
        baseline_popups,
        false,
        0,
        POST_ACTION_SETTLE_L1_MS,
        ui_events,
        ct,
    );
    let post_observation = if code == SidecarErrorCode::ErrStaleRef
        && auto_mode != AutoObserveMode::None
        && feedback.window_alive
        && !is_window_minimized(root_hwnd)
    {
        capture_inline_semantic_observation(
            root_hwnd,
            allow_host,
            AutoObserveMode::Skeleton,
            None,
            None,
            Some(popups),
            ring,
            &mut turn_state.observation_required,
            ct,
        )
    } else {
        None
    };
    if post_observation.is_some() && !feedback.title_changed {
        feedback.window_title = None;
    }
    ActResponse {
        status: "error",
        error_code: Some(code.as_wire_code()),
        message: Some(msg.into()),
        delivery,
        retry,
        channel_used: None,
        completed_steps,
        total_steps,
        observation_required: turn_state.observation_required,
        steps,
        feedback: Some(feedback),
        post_observation,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_input_never_transfers_another_windows_focus() {
        assert!(!may_deliver_to_foreground(11, 22, false));
        assert!(!may_deliver_to_foreground(11, 0, false));
        assert!(may_deliver_to_foreground(11, 22, true));
        assert!(may_deliver_to_foreground(11, 11, false));
    }

    #[test]
    fn mixed_activations_restore_only_an_uninterrupted_chain() {
        let mut state = ActiveTurnState::new();
        let origin = WindowIdentity(1, 10);
        let second = WindowIdentity(2, 20);
        let third = WindowIdentity(3, 30);
        state.remember_foreground(ForegroundChange {
            previous: origin,
            target: second,
            last_input: 44,
        });
        state.remember_foreground(ForegroundChange {
            previous: second,
            target: third,
            last_input: 44,
        });
        assert_eq!(state.foreground.as_ref().unwrap().previous, origin);
        state.remember_foreground(ForegroundChange {
            previous: third,
            target: second,
            last_input: 45,
        });
        assert_eq!(state.foreground.as_ref().unwrap().previous, third);
        state.relinquish_foreground();
        assert!(state.foreground.is_none());
    }

    #[test]
    fn focus_is_lost_on_manual_input_reused_handle_or_other_window() {
        let change = ForegroundChange {
            previous: WindowIdentity(1, 10),
            target: WindowIdentity(2, 20),
            last_input: 44,
        };
        assert!(change.still_owned(Some(change.target), Some(44)));
        assert!(!change.still_owned(Some(change.target), Some(45)));
        assert!(!change.still_owned(Some(WindowIdentity(2, 21)), Some(44)));
        assert!(!change.still_owned(Some(WindowIdentity(3, 20)), Some(44)));
        assert!(!change.still_owned(Some(change.target), None));
        assert!(!change.still_owned(None, Some(44)));
    }

    #[test]
    fn only_verified_isolated_field_changes_default_to_local_feedback() {
        let mut steps: Vec<ActStep> = serde_json::from_value(serde_json::json!([
            {"action":"check","target_ref":"@4"}
        ]))
        .unwrap();
        let verified = DeliveryState::DeliveredVerified;
        assert_eq!(
            implicit_feedback_ref(&steps, None, true, false, verified),
            Some("@4")
        );
        assert_eq!(
            implicit_feedback_ref(&steps, Some(AutoObserveMode::Diff), true, false, verified),
            None
        );
        assert_eq!(
            implicit_feedback_ref(&steps, None, false, false, verified),
            None
        );
        assert_eq!(
            implicit_feedback_ref(&steps, None, true, true, verified),
            None
        );
        assert_eq!(
            implicit_feedback_ref(
                &steps,
                None,
                true,
                false,
                DeliveryState::DeliveredUnverified
            ),
            None
        );
        steps[0].action = ActKind::Click;
        assert_eq!(
            implicit_feedback_ref(&steps, None, true, false, verified),
            None
        );
        steps[0].action = ActKind::SetValue;
        steps.push(steps[0].clone());
        assert_eq!(
            implicit_feedback_ref(&steps, None, true, false, verified),
            None
        );
    }

    #[test]
    fn shared_l3_drag_interpolation_and_hotkey_parsing_contracts() {
        let start = (-1920, 100);
        let end = (-920, 600);
        assert_eq!(
            drag_step_point(
                start,
                end,
                DRAG_INTERPOLATION_STEPS / 2,
                DRAG_INTERPOLATION_STEPS
            ),
            (-1420, 350)
        );
        assert_eq!(
            drag_step_point(
                start,
                end,
                DRAG_INTERPOLATION_STEPS,
                DRAG_INTERPOLATION_STEPS
            ),
            end
        );

        let chord = vec!["Ctrl".to_string(), "S".to_string()];
        assert_eq!(
            parse_hotkey_vks(Some(chord.as_slice()), &[]).unwrap(),
            (vec![VK_CONTROL.0], vec![b'S' as u16])
        );
        let modifier_only = vec!["Ctrl".to_string(), "Shift".to_string()];
        assert_eq!(
            parse_hotkey_vks(Some(modifier_only.as_slice()), &[]).unwrap(),
            (vec![VK_CONTROL.0], vec![VK_LSHIFT.0])
        );
        let with_extra_mod = vec!["Escape".to_string()];
        assert_eq!(
            parse_hotkey_vks(Some(with_extra_mod.as_slice()), &[VK_LMENU.0]).unwrap(),
            (vec![VK_LMENU.0], vec![VK_ESCAPE.0])
        );
        let empty: &[String] = &[];
        assert!(parse_hotkey_vks(Some(empty), &[]).is_err());
        assert!(parse_hotkey_vks(None, &[]).is_err());
    }
}
