// SPDX-License-Identifier: MPL-2.0
use super::*;
use crate::protocol::{Annotation, AnnotationStyle};
use crate::win32::{get_window_class_name, monitor};
use windows::Win32::UI::WindowsAndMessaging::{GA_ROOT, GetAncestor, WindowFromPoint};

fn error(code: SidecarErrorCode) -> ActResponse {
    single_error_response(
        code,
        code.as_wire_code(),
        DeliveryState::NotDelivered,
        RetrySafety::Safe,
        true,
    )
}
pub(super) fn success(count: usize, physical: bool) -> ActResponse {
    ActResponse {
        status: "ok",
        error_code: None,
        message: None,
        delivery: if physical {
            DeliveryState::DeliveredUnverified
        } else {
            DeliveryState::DeliveredVerified
        },
        retry: if physical {
            RetrySafety::Unsafe
        } else {
            RetrySafety::Safe
        },
        channel_used: physical.then_some(DeliveryChannel::SendInput),
        completed_steps: count,
        total_steps: count,
        observation_required: physical,
        steps: vec![],
        feedback: None,
        post_observation: None,
    }
}

fn point(
    req: &ActRequest,
    ring: &SnapshotRingBuffer,
    root: isize,
    origin: RectPx,
    crop: Option<&str>,
    p: Option<[f64; 2]>,
) -> Result<(i32, i32), SidecarErrorCode> {
    let [x, y] = p.ok_or(SidecarErrorCode::ErrInvalidArgs)?;
    if ![x, y].into_iter().all(|n| (0.0..=1000.0).contains(&n)) {
        return Err(SidecarErrorCode::ErrInvalidArgs);
    }
    let base = if let Some(id) = crop.or(req.crop_id.as_deref()) {
        ring.get_crop(id)
            .filter(|c| c.root_hwnd == root)
            .ok_or(SidecarErrorCode::ErrStaleRef)?
            .crop_rect_abs
    } else if let Some(id) = &req.snapshot_id {
        ring.get_snapshot(id)
            .filter(|s| s.root_hwnd == root && s.window_id == req.window_id)
            .ok_or(SidecarErrorCode::ErrStaleRef)?
            .canvas_rect
    } else {
        origin
    };
    Ok(base.denormalize_point(x, y))
}

pub(super) fn annotate(
    req: &ActRequest,
    root: isize,
    origin: RectPx,
    ring: &SnapshotRingBuffer,
    overlay: &mut OverlayBorder,
) -> ActResponse {
    let single = Annotation {
        point: req.point,
        region: req.region,
        target_ref: req.target_ref.clone(),
        crop_id: req.crop_id.clone(),
        label: req.label.clone(),
        style: req.style,
    };
    let marks = req
        .annotations
        .as_deref()
        .unwrap_or(std::slice::from_ref(&single));
    if marks.is_empty() || req.batch.is_some() {
        return error(SidecarErrorCode::ErrInvalidArgs);
    }
    let mut entries = vec![];
    for item in marks {
        let resolve = |p| point(req, ring, root, origin, item.crop_id.as_deref(), Some(p));
        let rect = if let Some(reference) = &item.target_ref {
            let Some((_, anchor)) =
                ring.resolve_element_ref(reference, req.snapshot_id.as_deref(), root)
            else {
                return error(SidecarErrorCode::ErrStaleRef);
            };
            if anchor.live_uia.is_some() {
                match refresh_anchor(anchor, false) {
                    Ok((_, rect)) => rect,
                    Err(code) => return error(code),
                }
            } else {
                anchor.bounds_abs
            }
        } else if let Some([x1, y1, x2, y2]) = item.region {
            let (left, top) = match resolve([x1, y1]) {
                Ok(v) => v,
                Err(code) => return error(code),
            };
            let (right, bottom) = match resolve([x2, y2]) {
                Ok(v) => v,
                Err(code) => return error(code),
            };
            RectPx {
                left,
                top,
                right,
                bottom,
            }
        } else if let Some(p) = item.point {
            let (x, y) = match resolve(p) {
                Ok(v) => v,
                Err(code) => return error(code),
            };
            RectPx {
                left: x - 10,
                top: y - 10,
                right: x + 10,
                bottom: y + 10,
            }
        } else {
            return error(SidecarErrorCode::ErrInvalidArgs);
        };
        if rect.is_empty() {
            return error(SidecarErrorCode::ErrInvalidArgs);
        }
        entries.push((
            rect,
            item.style.or(req.style).unwrap_or(AnnotationStyle::Arrow),
            item.label.clone(),
        ));
    }
    if !overlay.annotate(root, origin, entries, req.ttl_ms.unwrap_or(8000)) {
        return error(SidecarErrorCode::ErrInternal);
    }
    success(marks.len(), false)
}

fn protected(host: bool, secure: bool, elevated: bool) -> Result<(), SidecarErrorCode> {
    if secure {
        Err(SidecarErrorCode::ErrSecureDesktopBlocked)
    } else if host {
        Err(SidecarErrorCode::ErrHostWindowProtected)
    } else if elevated {
        Err(SidecarErrorCode::ErrUipiElevationRequired)
    } else {
        Ok(())
    }
}

fn guard(
    req: &ActRequest,
    ct: &CancellationToken,
    p: Option<(i32, i32)>,
) -> Result<isize, SidecarErrorCode> {
    if let Some(code) = guard_error(ct) {
        return Err(code);
    }
    if !current_epoch(req.control_epoch) {
        return Err(SidecarErrorCode::UserInterrupted);
    }
    if is_secure_desktop_active() {
        return Err(SidecarErrorCode::ErrSecureDesktopBlocked);
    }
    let hit = unsafe {
        match p {
            Some((x, y)) => WindowFromPoint(POINT { x, y }),
            None => GetForegroundWindow(),
        }
    };
    let root = hwnd_to_isize(unsafe { GetAncestor(hit, GA_ROOT) });
    if root == 0 {
        return Err(SidecarErrorCode::ErrSecureDesktopBlocked);
    }
    let display = monitor::active(&req.window_id).ok_or(SidecarErrorCode::ErrStaleRef)?;
    if p.is_none()
        && get_extended_frame_bounds(root).is_none_or(|r| r.intersect(display.rect).is_empty())
    {
        return Err(SidecarErrorCode::ErrFocusDenied);
    }
    let (pid, effective_pid) = resolve_window_pids(root);
    let approved = req
        .approved_host_window_id
        .as_deref()
        .and_then(parse_hwnd_id);
    let host = (is_protected_host_window(root) || is_protected_host_window(hwnd_to_isize(hit)))
        && approved != Some(root);
    let identity = query_process_identity(effective_pid);
    let exe = identity.exe_name.to_lowercase();
    let class = get_window_class_name(root).to_lowercase();
    protected(
        host,
        pid == 0
            || crate::win32::protected_host_pid().is_none()
            || matches!(
                exe.as_str(),
                "credentialuibroker.exe" | "consent.exe" | "logonui.exe" | "winlogon.exe"
            )
            || class.contains("credential")
            || class.contains("credui"),
        identity.elevated_over_self,
    )?;
    Ok(root)
}

#[derive(Default)]
struct ButtonGuard(Option<(i32, i32)>);
impl Drop for ButtonGuard {
    fn drop(&mut self) {
        if let Some((x, y)) = self.0.take() {
            send_mouse_virtualdesk(x, y, MOUSEEVENTF_LEFTUP, 0);
        }
    }
}

fn perform(
    req: &ActRequest,
    step: &ActStep,
    ring: &SnapshotRingBuffer,
    overlay: &mut OverlayBorder,
    state: &mut ActiveTurnState,
    button: &mut ButtonGuard,
    ct: &CancellationToken,
) -> Result<(), SidecarErrorCode> {
    use SidecarErrorCode::*;
    let display = monitor::active(&req.window_id).ok_or(ErrStaleRef)?;
    if let Some(ms) = step.wait_ms {
        wait_in_phase(ms, ct, crate::timing::Phase::Declared)?;
    }
    if let Some(code) = before_step_error(ct) {
        return Err(code);
    }
    if step.action == ActKind::MoveRelative {
        let root = guard(req, ct, None)?;
        let mods = parse_modifier_list(step.modifiers.as_deref()).map_err(|e| e.0)?;
        let _held = PressedModifiersGuard::press(state, &mods);
        if guard(req, ct, None)? != root {
            return Err(ErrStaleRef);
        }
        raw_input::inject(relative_input(step.relative_delta.unwrap()), None);
        return Ok(());
    }
    if step.action == ActKind::Hotkey {
        let keys = step
            .keys
            .as_ref()
            .filter(|k| !k.is_empty())
            .ok_or(ErrInvalidArgs)?;
        let keys = keys
            .iter()
            .map(|s| parse_key_token(s).map(|v| v.0).ok_or(ErrInvalidArgs))
            .collect::<Result<Vec<_>, _>>()?;
        let root = guard(req, ct, None)?;
        let _ime = ImeGuard::suspend(root, ring);
        let _mods = PressedModifiersGuard::press(state, &keys[..keys.len() - 1]);
        if guard(req, ct, None)? != root {
            return Err(ErrStaleRef);
        }
        let key = keys[keys.len() - 1];
        return press_key(key, step.hold_ms, ct);
    }
    if step.action == ActKind::TypeText {
        let root = guard(req, ct, None)?;
        for ch in step.text.as_ref().ok_or(ErrInvalidArgs)?.encode_utf16() {
            if guard(req, ct, None)? != root {
                return Err(ErrStaleRef);
            }
            send_unicode_unit(ch, false);
            send_unicode_unit(ch, true);
        }
        return Ok(());
    }
    let resolve = |p| point(req, ring, 0, display.rect, step.crop_id.as_deref(), p);
    if !matches!(
        step.action,
        ActKind::MouseDown
            | ActKind::MouseUp
            | ActKind::Click
            | ActKind::RightClick
            | ActKind::DoubleClick
            | ActKind::Drag
            | ActKind::Scroll
            | ActKind::Hover
    ) {
        return Err(ErrInvalidArgs);
    }
    let start = resolve(step.point)?;
    let root = guard(req, ct, Some(start))?;
    let (x, y) = start;
    overlay.animate_agent_pointer(
        root,
        x,
        y,
        matches!(
            step.action,
            ActKind::Click | ActKind::DoubleClick | ActKind::RightClick
        ),
        if req.batch.as_ref().is_some_and(|steps| steps.len() > 1)
            || ring
                .latest_for_hwnd(0)
                .is_some_and(|snap| snap.window_id == req.window_id)
        {
            PointerSpeedTier::Compact
        } else {
            PointerSpeedTier::Normal
        },
        true,
        ct,
    );
    if guard(req, ct, Some(start))? != root {
        return Err(ErrStaleRef);
    }
    let mods = parse_modifier_list(step.modifiers.as_deref()).map_err(|e| e.0)?;
    let _mods = PressedModifiersGuard::press(state, &mods);
    move_cursor_verified_or_occluded(x, y).map_err(|e| e.0)?;
    wait_with_human_guard(CLICK_SETTLE_MS, ct)?;
    let check = || {
        if guard(req, ct, Some(start))? != root
            || read_cursor_pos().is_none_or(|(cx, cy)| {
                ((i64::from(cx) - i64::from(x)).pow(2) + (i64::from(cy) - i64::from(y)).pow(2))
                    >= 36 * 36
            })
        {
            return Err(ErrStaleRef);
        }
        Ok(())
    };
    match step.action {
        ActKind::MouseDown => {
            check()?;
            send_mouse_virtualdesk(x, y, MOUSEEVENTF_LEFTDOWN, 0);
            button.0 = Some(start);
        }
        ActKind::MouseUp => {
            check()?;
            send_mouse_virtualdesk(x, y, MOUSEEVENTF_LEFTUP, 0);
            button.0 = None;
        }
        ActKind::Hover => check()?,
        ActKind::Scroll => {
            let [dx, dy] = step.scroll_delta.ok_or(ErrInvalidArgs)?;
            for (n, flag) in [(dx, MOUSEEVENTF_HWHEEL), (dy, MOUSEEVENTF_WHEEL)] {
                if n != 0 {
                    check()?;
                    send_mouse_virtualdesk(x, y, flag, n.saturating_mul(120));
                }
            }
        }
        ActKind::Click | ActKind::DoubleClick | ActKind::RightClick => {
            for i in 0..if step.action == ActKind::DoubleClick {
                2
            } else {
                1
            } {
                if i == 1 {
                    wait_with_human_guard(35, ct)?;
                }
                check()?;
                press_button(x, y, step.action, step.hold_ms, ct)?;
            }
        }
        ActKind::Drag => {
            let end = resolve(step.to_point)?;
            guard(req, ct, Some(end))?;
            check()?;
            send_mouse_virtualdesk(x, y, MOUSEEVENTF_LEFTDOWN, 0);
            button.0 = Some(start);
            let mut last = start;
            let drag = (|| {
                for i in 1..=24 {
                    let next = (x + (end.0 - x) * i / 24, y + (end.1 - y) * i / 24);
                    wait_with_human_guard(8, ct)?;
                    guard(req, ct, Some(next))?;
                    send_mouse_virtualdesk(next.0, next.1, MOUSE_EVENT_FLAGS(0), 0);
                    last = next;
                    button.0 = Some(last);
                }
                guard(req, ct, Some(last))?;
                Ok(())
            })();
            drag?;
            send_mouse_virtualdesk(last.0, last.1, MOUSEEVENTF_LEFTUP, 0);
            button.0 = None;
        }
        _ => return Err(ErrInvalidArgs),
    }
    Ok(())
}
fn check_monitor_snapshot(
    requested_id: Option<&str>,
    window_id: &str,
    snap: Option<(&str, &raw_input::Baseline)>,
    bounds: Option<RectPx>,
) -> Result<(), SidecarErrorCode> {
    if requested_id.is_none() {
        return Ok(());
    }
    let Some((snap_window_id, baseline)) = snap else {
        return Err(SidecarErrorCode::ErrStaleRef);
    };
    if snap_window_id != window_id || baseline.validate(0, bounds).is_err() {
        return Err(SidecarErrorCode::ErrStaleRef);
    }
    Ok(())
}

fn validate_monitor_snapshot(
    req: &ActRequest,
    ring: &SnapshotRingBuffer,
    bounds: Option<RectPx>,
) -> Result<(), SidecarErrorCode> {
    let snap = req
        .snapshot_id
        .as_deref()
        .and_then(|id| ring.get_snapshot(id))
        .map(|s| (s.window_id.as_str(), &s.input_baseline));
    check_monitor_snapshot(req.snapshot_id.as_deref(), &req.window_id, snap, bounds)
}

pub(super) fn execute(
    req: &ActRequest,
    steps: &[ActStep],
    ring: &SnapshotRingBuffer,
    overlay: &mut OverlayBorder,
    state: &mut ActiveTurnState,
    ct: &CancellationToken,
) -> ActResponse {
    overlay.hide();
    let mut held = false;
    for step in steps {
        match (held, step.action) {
            (false, ActKind::MouseDown) => held = true,
            (true, ActKind::MouseUp) => held = false,
            (true, ActKind::Hover) => (),
            (true, _) | (false, ActKind::MouseUp) => {
                return error(SidecarErrorCode::ErrInvalidArgs);
            }
            _ => (),
        }
    }
    if held {
        return error(SidecarErrorCode::ErrInvalidArgs);
    }
    if let Err(code) = raw_input::before_physical(ct, overlay) {
        return single_error_response(
            code,
            "Desktop input was blocked before delivery. Check the error code and observe before continuing.",
            DeliveryState::NotDelivered,
            RetrySafety::Safe,
            true,
        );
    }
    if let Err(code) =
        validate_monitor_snapshot(req, ring, monitor::active(&req.window_id).map(|m| m.rect))
    {
        return error(code);
    }
    let mut button = ButtonGuard::default();
    for (i, step) in steps.iter().enumerate() {
        if let Err(code) = perform(req, step, ring, overlay, state, &mut button, ct) {
            overlay.hide();
            return ActResponse {
                completed_steps: i,
                total_steps: steps.len(),
                delivery: if i != 0 || raw_input::delivered() {
                    DeliveryState::DeliveredUnverified
                } else {
                    DeliveryState::NotDelivered
                },
                retry: if i == 0
                    && !raw_input::delivered()
                    && matches!(
                        code,
                        SidecarErrorCode::ErrStaleRef | SidecarErrorCode::ErrUipiElevationRequired
                    ) {
                    RetrySafety::Safe
                } else {
                    RetrySafety::Unsafe
                },
                ..error(code)
            };
        }
    }
    overlay.hide();
    success(steps.len(), true)
}

#[test]
fn desktop_guard_never_grants_host_from_monitor_approval() {
    assert_eq!(
        protected(true, false, true).unwrap_err().as_wire_code(),
        "ERR_HOST_WINDOW_PROTECTED"
    );
    assert_eq!(
        protected(false, true, true).unwrap_err().as_wire_code(),
        "ERR_SECURE_DESKTOP_BLOCKED"
    );
    assert!(protected(false, false, false).is_ok());
    assert_eq!(
        protected(false, false, true),
        Err(SidecarErrorCode::ErrUipiElevationRequired)
    );
}

#[test]
fn monitor_snapshot_validation_only_checks_explicit_snapshot_ids() {
    let bounds = RectPx {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1080,
    };
    let shifted = RectPx {
        left: 10,
        top: 0,
        right: 1930,
        bottom: 1080,
    };
    let stale_baseline = raw_input::Baseline::capture(0, Some(shifted));
    let ring = SnapshotRingBuffer::new();
    let unanchored: ActRequest = serde_json::from_value(serde_json::json!({
        "window_id": "monitor:primary",
        "action": "hotkey",
        "keys": ["Escape"]
    }))
    .unwrap();
    assert!(validate_monitor_snapshot(&unanchored, &ring, Some(bounds)).is_ok());
    assert!(
        check_monitor_snapshot(
            None,
            "monitor:primary",
            Some(("monitor:1920,0", &stale_baseline)),
            Some(bounds),
        )
        .is_ok()
    );

    let missing_snap: ActRequest = serde_json::from_value(serde_json::json!({
        "window_id": "monitor:primary",
        "snapshot_id": "snap_missing",
        "action": "click",
        "point": [500, 500]
    }))
    .unwrap();
    assert_eq!(
        validate_monitor_snapshot(&missing_snap, &ring, Some(bounds)),
        Err(SidecarErrorCode::ErrStaleRef)
    );
    assert_eq!(
        check_monitor_snapshot(
            Some("snap_1"),
            "monitor:primary",
            Some(("monitor:1920,0", &stale_baseline)),
            Some(bounds),
        ),
        Err(SidecarErrorCode::ErrStaleRef)
    );
    assert_eq!(
        check_monitor_snapshot(
            Some("snap_1"),
            "monitor:primary",
            Some(("monitor:primary", &stale_baseline)),
            Some(bounds),
        ),
        Err(SidecarErrorCode::ErrStaleRef)
    );
}
