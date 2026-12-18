// SPDX-License-Identifier: MPL-2.0

pub mod clipboard;

use std::collections::HashSet;
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;
use uiautomation::UIElement;
use windows::Win32::Foundation::POINT;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput, VIRTUAL_KEY, VK_APPS, VK_BACK, VK_CONTROL, VK_DELETE,
    VK_DOWN, VK_END, VK_ESCAPE, VK_F1, VK_HOME, VK_INSERT, VK_LEFT, VK_LMENU, VK_LSHIFT, VK_LWIN,
    VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_RMENU, VK_RWIN, VK_SHIFT, VK_SNAPSHOT,
    VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetForegroundWindow, SetForegroundWindow,
};

use crate::observer::uia::{
    find_live_element_by_selector, try_l1_click, try_l1_scroll, try_l1_set_value, try_l1_toggle,
    verify_live_element_freshness,
};
use crate::observer::{SnapshotRingBuffer, capture_inline_semantic_observation};
use crate::protocol::{
    ActKind, ActRequest, ActResponse, ActStep, ActionPostFeedback, AutoObserveMode,
    DeliveryChannel, DeliveryState, RetrySafety, SidecarErrorCode, StepExecutionDetail,
    TurnEndedRequest, TurnEndedResponse, wrap_untrusted_ui_content,
};
use crate::win32::overlay::{OverlayBorder, PointerSpeedTier};
use crate::win32::uia_events::{UiEventSnapshot, UiEventWatcher};
use crate::win32::{
    OwnedPopupWindow, RectPx, VirtualDesktopMetrics, check_l3_point_occlusion,
    discover_owned_popups, focus_and_restore_window, get_extended_frame_bounds,
    get_window_title_raw, hwnd_from_isize, hwnd_to_isize, is_protected_host_window,
    is_secure_desktop_active, is_window_minimized, parse_hwnd_id, query_process_identity,
    resolve_window_pids, window_exists,
};
use clipboard::ClipboardHelper;

const CLICK_SETTLE_MS: u64 = 22;
const POST_ACTION_SETTLE_L1_MS: u64 = 18;
const POST_ACTION_SETTLE_L3_MS: u64 = 28;
const GUARD_SLICE_MS: u64 = 10;
const CURSOR_PREEMPT_THRESHOLD_PX: i32 = 25;

pub struct ActiveTurnState {
    pub prev_fg_hwnd: Option<isize>,
    pub last_target_hwnd: Option<isize>,
    pub held_modifiers: Vec<u16>,
    pub observation_required: bool,
}

impl ActiveTurnState {
    pub fn new() -> Self {
        Self {
            prev_fg_hwnd: None,
            last_target_hwnd: None,
            held_modifiers: Vec::new(),
            observation_required: false,
        }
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
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        let _ = SendInput(&[input], core::mem::size_of::<INPUT>() as i32);
    }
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
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        let _ = SendInput(&[input], core::mem::size_of::<INPUT>() as i32);
    }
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
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        let _ = SendInput(&[input], core::mem::size_of::<INPUT>() as i32);
    }
}

fn read_cursor_pos() -> Option<(i32, i32)> {
    let mut pt = POINT::default();
    unsafe { GetCursorPos(&mut pt).ok().map(|()| (pt.x, pt.y)) }
}

fn is_escape_physically_down() -> bool {
    let state = unsafe { GetAsyncKeyState(VK_ESCAPE.0 as i32) };
    (state as u16 & 0x8000) != 0
}

/// Polls physical cursor displacement and `VK_ESCAPE` in `10ms` slices during L3 execution
/// without installing global hooks or `RegisterHotKey(VK_ESCAPE)`.
fn wait_with_human_guard(
    duration_ms: u64,
    expected_cursor: Option<(i32, i32)>,
    esc_initially_down: bool,
    ct: &CancellationToken,
) -> Result<(), SidecarErrorCode> {
    let deadline = Instant::now() + Duration::from_millis(duration_ms);
    let mut saw_esc_released = !esc_initially_down;

    while Instant::now() < deadline {
        if ct.is_cancelled() {
            return Err(SidecarErrorCode::ErrCancelled);
        }
        let esc_down = is_escape_physically_down();
        if !esc_down {
            saw_esc_released = true;
        } else if saw_esc_released {
            return Err(SidecarErrorCode::UserInterrupted);
        }

        if let Some((exp_x, exp_y)) = expected_cursor {
            if let Some((cur_x, cur_y)) = read_cursor_pos() {
                if (cur_x - exp_x).abs() > CURSOR_PREEMPT_THRESHOLD_PX
                    || (cur_y - exp_y).abs() > CURSOR_PREEMPT_THRESHOLD_PX
                {
                    return Err(SidecarErrorCode::UserInterrupted);
                }
            }
        }

        let rem = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(rem.min(Duration::from_millis(GUARD_SLICE_MS)));
    }
    Ok(())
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
    let overlay_hidden = overlay.hide();
    let mut foreground_restored = false;

    if req.restore_foreground.unwrap_or(false) {
        if let (Some(prev_fg), Some(last_target)) =
            (turn_state.prev_fg_hwnd.take(), turn_state.last_target_hwnd)
        {
            let cur_fg = unsafe { hwnd_to_isize(GetForegroundWindow()) };
            if cur_fg == last_target && prev_fg != last_target && window_exists(prev_fg) {
                unsafe {
                    let _ = SetForegroundWindow(hwnd_from_isize(prev_fg));
                }
                foreground_restored = true;
            }
        }
    } else {
        turn_state.prev_fg_hwnd = None;
    }
    turn_state.last_target_hwnd = None;

    TurnEndedResponse {
        status: "ok",
        modifiers_released,
        overlay_hidden,
        foreground_restored,
    }
}

pub fn execute_act(
    req: ActRequest,
    ring: &mut SnapshotRingBuffer,
    clipboard: &ClipboardHelper,
    overlay: &mut OverlayBorder,
    turn_state: &mut ActiveTurnState,
    mut ui_events: Option<&mut UiEventWatcher>,
    ct: &CancellationToken,
) -> ActResponse {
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

    let Some(root_hwnd) = parse_hwnd_id(&req.window_id) else {
        return single_error_response(
            SidecarErrorCode::ErrInvalidArgs,
            format!("Invalid window_id: {}", req.window_id),
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            turn_state.observation_required,
        );
    };
    if !window_exists(root_hwnd) {
        return single_error_response(
            SidecarErrorCode::ErrWindowNotFound,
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
            RetrySafety::Unsafe,
            turn_state.observation_required,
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

    if let Some(w) = ui_events.as_deref_mut() {
        w.watch_window(root_hwnd);
    }

    let baseline_title = get_window_title_raw(root_hwnd);
    let baseline_popups: HashSet<isize> = discover_owned_popups(root_hwnd)
        .into_iter()
        .map(|p| p.hwnd)
        .collect();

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
    let mut used_typing_or_hotkey = false;
    let mut last_channel = None;
    let mut last_delivery = DeliveryState::NotDelivered;
    let mut last_post_delivery_anim_ms = 0u64;
    let mut last_step_event_baseline: Option<UiEventSnapshot> =
        ui_events.as_deref().map(UiEventWatcher::snapshot);

    for (idx, step) in steps.iter().enumerate() {
        if ct.is_cancelled() {
            overlay.hide();
            return finalize_batch_stop(
                req.allow_protected_host_window,
                SidecarErrorCode::ErrCancelled,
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

        if matches!(
            step.action,
            ActKind::SetValue | ActKind::TypeText | ActKind::Hotkey
        ) || step.submit.unwrap_or(false)
        {
            used_typing_or_hotkey = true;
        }

        last_step_event_baseline = ui_events.as_deref().map(UiEventWatcher::snapshot);

        let exec_res = execute_single_step(
            idx,
            root_hwnd,
            req.allow_protected_host_window,
            req.snapshot_id.as_deref(),
            step,
            speed_tier,
            ring,
            clipboard,
            overlay,
            turn_state,
            ui_events.as_deref(),
            &mut used_l3,
            ct,
        );

        match exec_res {
            Ok((delivery, channel, detail, anim_ms)) => {
                completed_steps += 1;
                last_delivery = delivery;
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
                overlay.hide();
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
                    observation_required: turn_state.observation_required,
                    steps: step_details,
                    feedback: Some(feedback),
                    post_observation,
                };
            }
        }
    }

    let base_settle_ms = if used_l3 {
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
        ui_events.as_deref().zip(last_step_event_baseline),
        ct,
    );

    // Conditional foreground restoration after transient L3 pointer action when no menu opened
    let keep_fg = req.keep_foreground.unwrap_or(false);
    if used_l3 && !keep_fg && !used_typing_or_hotkey && feedback.new_popups.is_empty() {
        if let Some(prev_fg) = turn_state.prev_fg_hwnd {
            let cur_fg = unsafe { hwnd_to_isize(GetForegroundWindow()) };
            if cur_fg == root_hwnd && prev_fg != root_hwnd && window_exists(prev_fg) {
                unsafe {
                    let _ = SetForegroundWindow(hwnd_from_isize(prev_fg));
                }
            }
        }
    }

    // Keep resting Ghost Agent Cursor + breathing target border visible across the turn until `turn_ended`
    let post_observation = if feedback.window_alive && !is_window_minimized(root_hwnd) {
        overlay.show_passive_for_window(root_hwnd);
        capture_inline_semantic_observation(
            root_hwnd,
            req.allow_protected_host_window,
            auto_mode,
            req.snapshot_id.as_deref(),
            Some(popups),
            ring,
            &mut turn_state.observation_required,
            ct,
        )
    } else {
        overlay.hide();
        None
    };

    if post_observation.is_some() && !feedback.title_changed {
        feedback.window_title = None;
    }
    let response_steps = if total_steps == 1 {
        Vec::new()
    } else {
        step_details
    };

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
    ring: &SnapshotRingBuffer,
    clipboard: &ClipboardHelper,
    overlay: &mut OverlayBorder,
    turn_state: &mut ActiveTurnState,
    ui_events: Option<&UiEventWatcher>,
    used_l3: &mut bool,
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
            let esc_down = is_escape_physically_down();
            wait_with_human_guard(wait_ms.min(5_000), None, esc_down, ct).map_err(|code| {
                (
                    code,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    "Interrupted during pre-step wait.".to_string(),
                )
            })?;
        }
    }

    let resolved_target: Option<ResolvedSemanticTarget> = if let Some(ref target_ref) =
        step.target_ref
    {
        let Some((_snap, anchor)) =
            ring.resolve_element_ref(target_ref, default_snapshot_id, root_hwnd)
        else {
            return Err((
                SidecarErrorCode::ErrStaleRef,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                format!("Element ref {target_ref} is expired or unknown; run observe first."),
            ));
        };
        if let Some(ref live_el) = anchor.live_uia {
            if let Err(stale) =
                verify_live_element_freshness(live_el, anchor.bounds_abs, anchor.role, minimized)
            {
                return Err((
                    stale,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    format!("Element {target_ref} moved or became disabled; re-run observe."),
                ));
            }
        }
        Some(ResolvedSemanticTarget {
            role: anchor.role,
            checked_state: anchor.checked_state,
            bounds_abs: anchor.bounds_abs,
            secure: anchor.secure,
            live_uia: anchor.live_uia.clone(),
        })
    } else if let Some(ref selector) = step.target {
        let poll_ms = step
            .wait_ms
            .unwrap_or(if step_index > 0 { 650 } else { 0 })
            .min(5_000);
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

    // 1. Try L1 UIA silent semantic channel first when addressing a semantic target without modifiers
    if let Some(ref rt) = resolved_target {
        if let Some(ref live_el) = rt.live_uia {
            if !has_modifiers {
                let l1_attempt = match step.action {
                    ActKind::Click => Some(try_l1_click(live_el)),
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
                                ensure_l3_foreground(root_hwnd, allow_host, overlay, turn_state)?;
                                *used_l3 = true;
                                let _ = live_el.try_focus();
                                std::thread::sleep(Duration::from_millis(12));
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
                            std::thread::sleep(Duration::from_millis(16));
                            *used_l3 = true;
                            post_anim_ms = 0;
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

    ensure_l3_foreground(root_hwnd, allow_host, overlay, turn_state)?;
    *used_l3 = true;

    let esc_initially_down = is_escape_physically_down();
    let modifier_vks = parse_modifier_list(step.modifiers.as_deref())?;

    match step.action {
        ActKind::Hotkey => {
            let keys = step
                .keys
                .as_ref()
                .filter(|k| !k.is_empty())
                .ok_or_else(|| {
                    (
                        SidecarErrorCode::ErrInvalidArgs,
                        DeliveryState::NotDelivered,
                        RetrySafety::Safe,
                        "`keys` array is required for hotkey (e.g. [\"Ctrl\", \"S\"]).".to_string(),
                    )
                })?;
            let mut mods = modifier_vks;
            let mut primary_vks = Vec::new();
            for key_str in keys {
                let Some((vk, is_mod)) = parse_key_token(key_str) else {
                    return Err((
                        SidecarErrorCode::ErrInvalidArgs,
                        DeliveryState::NotDelivered,
                        RetrySafety::Safe,
                        format!("Unsupported key name in hotkey: {key_str}"),
                    ));
                };
                if is_mod && keys.len() > 1 {
                    mods.push(vk);
                } else {
                    primary_vks.push(vk);
                }
            }
            let _guard = PressedModifiersGuard::press(turn_state, &mods);
            for &vk in &primary_vks {
                send_vk_event(vk, false);
                send_vk_event(vk, true);
            }
            Ok((
                DeliveryState::DeliveredUnverified,
                DeliveryChannel::SendInput,
                format!("Sent hotkey {:?}.", keys),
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
                perform_l3_click(px, py, ActKind::Click, esc_initially_down, ct)?;
                wait_with_human_guard(18, Some((px, py)), esc_initially_down, ct).map_err(
                    |code| {
                        (
                            code,
                            DeliveryState::DeliveredUnverified,
                            RetrySafety::Unsafe,
                            "Interrupted after focusing input field.".to_string(),
                        )
                    },
                )?;
            }

            if step.action == ActKind::SetValue {
                // Select existing field contents via Ctrl+A before replacing
                let _ctrl = PressedModifiersGuard::press(turn_state, &[VK_CONTROL.0]);
                send_vk_event(b'A' as u16, false);
                send_vk_event(b'A' as u16, true);
                drop(_ctrl);
                std::thread::sleep(Duration::from_millis(12));
                if text.is_empty() {
                    send_vk_event(VK_BACK.0, false);
                    send_vk_event(VK_BACK.0, true);
                }
            }

            let channel = if !text.is_empty() {
                deliver_text_l3(text, clipboard, turn_state, esc_initially_down, ct)?
            } else {
                DeliveryChannel::SendInput
            };

            if step.submit.unwrap_or(false) {
                std::thread::sleep(Duration::from_millis(16));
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
            perform_l3_click(px, py, effective_kind, esc_initially_down, ct)?;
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
            wait_with_human_guard(20, Some((px, py)), esc_initially_down, ct).map_err(|code| {
                (
                    code,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    "Interrupted before wheel scroll.".to_string(),
                )
            })?;
            if dy != 0 {
                send_mouse_virtualdesk(px, py, MOUSEEVENTF_WHEEL, dy * 120);
            }
            if dx != 0 {
                send_mouse_virtualdesk(px, py, MOUSEEVENTF_HWHEEL, dx * 120);
            }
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
            wait_with_human_guard(CLICK_SETTLE_MS, Some((sx, sy)), esc_initially_down, ct)
                .map_err(|code| {
                    (
                        code,
                        DeliveryState::NotDelivered,
                        RetrySafety::Safe,
                        "Interrupted before drag start.".to_string(),
                    )
                })?;

            send_mouse_virtualdesk(sx, sy, MOUSEEVENTF_LEFTDOWN, 0);
            let segments = 14i32;
            for i in 1..=segments {
                let t = (i as f64) / (segments as f64);
                let ix = sx + (((ex - sx) as f64) * t).round() as i32;
                let iy = sy + (((ey - sy) as f64) * t).round() as i32;
                send_mouse_virtualdesk(ix, iy, MOUSE_EVENT_FLAGS(0), 0);
                overlay.move_agent_pointer_immediate(root_hwnd, ix, iy, true);
                if let Err(code) = wait_with_human_guard(10, Some((ix, iy)), esc_initially_down, ct)
                {
                    send_vk_event(VK_ESCAPE.0, false);
                    send_vk_event(VK_ESCAPE.0, true);
                    send_mouse_virtualdesk(ix, iy, MOUSEEVENTF_LEFTUP, 0);
                    return Err((
                        code,
                        DeliveryState::DeliveredUnverified,
                        RetrySafety::Unsafe,
                        "User preempted physical drag mid-flight; sent Escape and released mouse button."
                            .to_string(),
                    ));
                }
            }
            send_mouse_virtualdesk(ex, ey, MOUSEEVENTF_LEFTUP, 0);
            Ok((
                DeliveryState::DeliveredUnverified,
                DeliveryChannel::SendInput,
                format!("Dragged from ({sx}, {sy}) to ({ex}, {ey})."),
                0,
            ))
        }
    }
}

fn ensure_l3_foreground(
    root_hwnd: isize,
    allow_host: bool,
    overlay: &mut OverlayBorder,
    turn_state: &mut ActiveTurnState,
) -> Result<(), (SidecarErrorCode, DeliveryState, RetrySafety, String)> {
    let cur_fg = unsafe { hwnd_to_isize(GetForegroundWindow()) };
    if cur_fg != root_hwnd {
        let popups = discover_owned_popups(root_hwnd);
        let fg_is_owned_popup = popups.iter().any(|p| p.hwnd == cur_fg);
        if !fg_is_owned_popup {
            focus_and_restore_window(root_hwnd, false, allow_host).map_err(|code| {
                (
                    code,
                    DeliveryState::NotDelivered,
                    RetrySafety::Safe,
                    "Unable to bring the target window to the foreground for input.".to_string(),
                )
            })?;
            // Only restore a window we actually displaced. A denied focus request
            // must not undo the user's subsequent manual activation.
            if cur_fg != 0 {
                turn_state.prev_fg_hwnd.get_or_insert(cur_fg);
            }
        }
    }
    turn_state.last_target_hwnd = Some(root_hwnd);

    if let Some(bounds) = get_extended_frame_bounds(root_hwnd) {
        overlay.show_active_l3_for_window(root_hwnd, bounds);
    }
    Ok(())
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

fn perform_l3_click(
    px: i32,
    py: i32,
    kind: ActKind,
    esc_initially_down: bool,
    ct: &CancellationToken,
) -> Result<(), (SidecarErrorCode, DeliveryState, RetrySafety, String)> {
    // Instant jump to destination + brief settle avoids sweeping unrelated hover menus along a path
    move_cursor_verified_or_occluded(px, py)?;
    wait_with_human_guard(CLICK_SETTLE_MS, Some((px, py)), esc_initially_down, ct).map_err(
        |code| {
            (
                code,
                DeliveryState::NotDelivered,
                RetrySafety::Safe,
                "User preempted cursor before click.".to_string(),
            )
        },
    )?;

    match kind {
        ActKind::Hover => Ok(()),
        ActKind::RightClick => {
            send_mouse_virtualdesk(px, py, MOUSEEVENTF_RIGHTDOWN, 0);
            send_mouse_virtualdesk(px, py, MOUSEEVENTF_RIGHTUP, 0);
            Ok(())
        }
        ActKind::DoubleClick => {
            send_mouse_virtualdesk(px, py, MOUSEEVENTF_LEFTDOWN, 0);
            send_mouse_virtualdesk(px, py, MOUSEEVENTF_LEFTUP, 0);
            std::thread::sleep(Duration::from_millis(35));
            send_mouse_virtualdesk(px, py, MOUSEEVENTF_LEFTDOWN, 0);
            send_mouse_virtualdesk(px, py, MOUSEEVENTF_LEFTUP, 0);
            Ok(())
        }
        _ => {
            send_mouse_virtualdesk(px, py, MOUSEEVENTF_LEFTDOWN, 0);
            send_mouse_virtualdesk(px, py, MOUSEEVENTF_LEFTUP, 0);
            Ok(())
        }
    }
}

fn deliver_text_l3(
    text: &str,
    clipboard: &ClipboardHelper,
    turn_state: &mut ActiveTurnState,
    esc_initially_down: bool,
    ct: &CancellationToken,
) -> Result<DeliveryChannel, (SidecarErrorCode, DeliveryState, RetrySafety, String)> {
    let is_single_line_unicode = !text.is_empty()
        && text.chars().count() <= 120
        && !text.chars().any(|c| matches!(c, '\n' | '\r' | '\t'));

    if is_single_line_unicode {
        for unit in text.encode_utf16() {
            if ct.is_cancelled() {
                return Err((
                    SidecarErrorCode::ErrCancelled,
                    DeliveryState::DeliveredUnverified,
                    RetrySafety::Unsafe,
                    "Cancelled during text typing.".to_string(),
                ));
            }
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

    {
        let _ctrl = PressedModifiersGuard::press(turn_state, &[VK_CONTROL.0]);
        send_vk_event(b'V' as u16, false);
        send_vk_event(b'V' as u16, true);
    }

    let guard_res = wait_with_human_guard(90, None, esc_initially_down, ct);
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
        if let Some(ref live) = anchor.live_uia {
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
            (anchor.bounds_abs.left + anchor.bounds_abs.right) / 2,
            (anchor.bounds_abs.top + anchor.bounds_abs.bottom) / 2,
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
