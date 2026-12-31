// SPDX-License-Identifier: MPL-2.0
use super::capture::{CaptureTarget, PostFramePoll};
use super::*;
use crate::actuator::{current_epoch, wait_in_phase};
use crate::protocol::{ActKind, ActRequest, ActResponse};
use crate::timing::{Phase, measure};
use crate::win32::{monitor, raw_input};

fn point_hit_unlabeled_surface(req: &ActRequest, snap: &CachedSnapshot) -> bool {
    if req.batch.is_some()
        || req.target_ref.is_some()
        || req.target.is_some()
        || req.crop_id.is_some()
        || !matches!(
            req.action,
            Some(ActKind::Click | ActKind::DoubleClick | ActKind::RightClick)
        )
    {
        return false;
    }
    let Some([nx, ny]) = req.point else {
        return false;
    };
    !snap.elements.values().any(|el| {
        !el.clean_name.is_empty()
            && !matches!(
                el.role,
                "document" | "window" | "pane" | "group" | "custom" | "image"
            )
            && el.bbox_norm[0] <= nx
            && nx <= el.bbox_norm[2]
            && el.bbox_norm[1] <= ny
            && ny <= el.bbox_norm[3]
    })
}

pub fn eligible(req: &ActRequest, ring: &SnapshotRingBuffer) -> bool {
    // The foreground gesture controller verifies progress locally. An ordinary
    // visual act (including atomic expected_window point-only clicks) still returns
    // its screenshot even if semantic feedback is off.
    if req.skip_post_frame || (req.foreground_only && req.expected_window.is_none()) {
        return false;
    }
    if matches!(
        req.action,
        Some(ActKind::Annotate | ActKind::ClearAnnotations)
    ) {
        return false;
    }
    req.window_id.starts_with("monitor:")
        || parse_hwnd_id(&req.window_id)
            .and_then(|hwnd| ring.latest_for_hwnd(hwnd))
            .is_some_and(|s| {
                !s.scoped
                    && s.semantic_walked
                    && (s.perception_tier == PerceptionTier::EmptyBlackbox
                        || (req.post_visual_region.is_none()
                            && point_hit_unlabeled_surface(req, s)))
            })
}

pub struct PostFrame {
    snapshot: CachedSnapshot,
    image: Option<ContentBlock>,
    size: [u32; 2],
}

pub fn capture(
    req: &ActRequest,
    ring: &mut SnapshotRingBuffer,
    d3d: &mut Option<SharedD3dDevice>,
    pool: &mut Option<PersistentWgcCapture>,
    ct: &CancellationToken,
    overlay: &OverlayBorder,
    post_input_qpc: Option<i64>,
) -> Option<PostFrame> {
    if !current_epoch(req.control_epoch) || is_secure_desktop_active() {
        return None;
    }
    let (root, bounds, target) = if req.window_id.starts_with("monitor:") {
        let Some(display) = monitor::active(&req.window_id) else {
            *pool = None;
            return None;
        };
        (
            0,
            display.rect,
            CaptureTarget::Monitor(display.handle.0 as isize),
        )
    } else {
        let root = parse_hwnd_id(&req.window_id)?;
        if !window_exists(root)
            || is_window_minimized(root)
            || is_window_cloaked(root)
            || (is_protected_host_window(root) && !req.allow_protected_host_window)
        {
            return None;
        }
        (
            root,
            get_extended_frame_bounds(root)?,
            CaptureTarget::Window(root),
        )
    };
    if d3d.as_ref().is_none_or(|device| !device.is_healthy()) {
        *pool = None;
        *d3d = SharedD3dDevice::create().ok();
    }
    let baseline_pixels = ring
        .latest_for_hwnd(root)
        .filter(|s| s.window_id == req.window_id)
        .and_then(|s| s.master_bgra.as_ref());
    let warm = pool.as_mut().filter(|session| session.target == target);
    let settled = settle(warm, d3d.as_ref()?, baseline_pixels, post_input_qpc, ct)?;
    if !current_epoch(req.control_epoch) || is_secure_desktop_active() {
        return None;
    }
    let frame = match settled {
        SettleOutcome::Fresh(frame) => frame,
        SettleOutcome::UnchangedPool => {
            if let Some(refreshed) = pool
                .as_mut()
                .filter(|session| session.target == target)
                .and_then(|session| {
                    let _timer = measure(Phase::Readback);
                    session.capture_or_refresh(d3d.as_ref()?).ok()
                })
            {
                // Static surface emitted no frames during settle; warm last_frame is current.
                refreshed
            } else {
                *pool = None;
                let _timer = measure(Phase::Readback);
                match target {
                    CaptureTarget::Monitor(_) => capture::capture_monitor(
                        d3d.as_ref()?,
                        pool,
                        monitor::active(&req.window_id)?.handle,
                    )
                    .ok()?,
                    CaptureTarget::Window(hwnd) => {
                        capture::capture_single_window_bgra_with_pool(d3d, pool, hwnd, true).ok()?
                    }
                }
            }
        }
        SettleOutcome::ColdRefresh => {
            *pool = None;
            let _timer = measure(Phase::Readback);
            match target {
                CaptureTarget::Monitor(_) => capture::capture_monitor(
                    d3d.as_ref()?,
                    pool,
                    monitor::active(&req.window_id)?.handle,
                )
                .ok()?,
                CaptureTarget::Window(hwnd) => {
                    capture::capture_single_window_bgra_with_pool(d3d, pool, hwnd, true).ok()?
                }
            }
        }
    };
    if root == 0 && monitor::active(&req.window_id).is_none() {
        *pool = None;
        return None;
    }
    let baseline = raw_input::Baseline::capture(root, Some(bounds));
    if root != 0 && get_extended_frame_bounds(root) != Some(bounds) || is_secure_desktop_active() {
        return None;
    }
    let perception_tier = if root == 0 {
        PerceptionTier::EmptyBlackbox
    } else {
        ring.latest_for_hwnd(root)
            .map(|s| s.perception_tier)
            .unwrap_or(PerceptionTier::EmptyBlackbox)
    };
    if req.post_visual_region.is_some() {
        // Inline post_visual will crop & encode directly from master_bgra; avoid
        // paying a redundant full-frame WebP encode that would be discarded.
        return Some(PostFrame {
            snapshot: CachedSnapshot {
                perception_tier,
                semantic_walked: true,
                input_baseline: baseline,
                scoped: false,
                snapshot_id: ring.allocate_snapshot_id(),
                window_id: req.window_id.clone(),
                root_hwnd: root,
                canvas_rect: bounds,
                master_bgra: Some(frame),
                post_input_qpc: post_input_qpc.or_else(capture_clock),
                elements: HashMap::new(),
            },
            image: None,
            size: [0, 0],
        });
    }
    let _timer = measure(Phase::Encode);
    encode(
        req,
        ring.allocate_snapshot_id(),
        root,
        perception_tier,
        bounds,
        baseline,
        frame,
        overlay,
    )
}

const MIN_SETTLE_MS: u64 = 60;
const FULL_SETTLE_MS: u64 = 140;
const MAX_CHANGED_SETTLE_MS: u64 = 36;

fn different(a: &BgraFrame, b: &BgraFrame) -> bool {
    if (a.width, a.height) != (b.width, b.height) {
        return true;
    }
    a.pixels
        .chunks_exact(4)
        .zip(b.pixels.chunks_exact(4))
        .step_by(97)
        .filter(|(a, b)| (0..3).any(|i| a[i].abs_diff(b[i]) > 12))
        .take(12)
        .count()
        >= 12
}

// WGC SystemRelativeTime is the QPC clock in 100 ns intervals.
pub(crate) fn capture_clock() -> Option<i64> {
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    let (mut ticks, mut freq) = (0, 0);
    unsafe {
        QueryPerformanceFrequency(&mut freq).ok()?;
        QueryPerformanceCounter(&mut ticks).ok()?;
    }
    (freq > 0).then(|| (i128::from(ticks) * 10_000_000 / i128::from(freq)) as i64)
}

enum SettleOutcome {
    Fresh(BgraFrame),
    UnchangedPool,
    ColdRefresh,
}

// Outer None means interrupted.
fn settle(
    pool: Option<&mut PersistentWgcCapture>,
    device: &SharedD3dDevice,
    before: Option<&BgraFrame>,
    post_input_qpc: Option<i64>,
    ct: &CancellationToken,
) -> Option<SettleOutcome> {
    let start = std::time::Instant::now();
    let Some(pool) = pool else {
        wait_in_phase(MIN_SETTLE_MS, ct, Phase::Settle).ok()?;
        return Some(SettleOutcome::ColdRefresh);
    };
    // Anchor on the QPC recorded right at input delivery so instant canvas/UI
    // repaints that already landed during press hold are picked up on the
    // very first poll instead of discarded by a post-sleep flush.
    let mut pool_stale = post_input_qpc.is_none();
    let earliest = post_input_qpc.unwrap_or_else(|| {
        pool.flush_pending();
        capture_clock().unwrap_or(i64::MAX)
    });
    let mut latest: Option<BgraFrame> = None;
    let mut first_changed_at: Option<std::time::Instant> = None;
    let mut changed_at: Option<std::time::Instant> = None;
    loop {
        let polled = {
            let _timer = measure(Phase::Readback);
            pool.poll_post_frame(device, earliest)
        };
        match polled {
            Ok(PostFramePoll::Fresh(next)) => {
                let changed_from_before = before.is_none_or(|old| different(old, &next));
                let stable_from_last = latest.as_ref().is_some_and(|last| !different(last, &next));
                if changed_from_before {
                    if stable_from_last {
                        latest = Some(next);
                        break;
                    }
                    let now = std::time::Instant::now();
                    let first = *first_changed_at.get_or_insert(now);
                    changed_at = Some(now);
                    latest = Some(next);
                    if first.elapsed().as_millis() as u64 >= MAX_CHANGED_SETTLE_MS {
                        break;
                    }
                } else {
                    latest = Some(next);
                }
            }
            Ok(PostFramePoll::Discarded) => {
                pool_stale = true;
                let quiet_ms = if before.is_some() { 18 } else { 24 };
                if changed_at.is_some_and(|t| t.elapsed().as_millis() >= quiet_ms) {
                    break;
                }
            }
            Ok(PostFramePoll::Empty) => {
                // Once a genuine post-input frame with visible changes stayed
                // quiescent for one vblank (~18ms), redraw is settled.
                let quiet_ms = if before.is_some() { 18 } else { 24 };
                if changed_at.is_some_and(|t| t.elapsed().as_millis() >= quiet_ms) {
                    break;
                }
            }
            Err(_) => {
                latest = None;
                pool_stale = true;
                break;
            }
        }
        let elapsed = start.elapsed().as_millis() as u64;
        if elapsed >= FULL_SETTLE_MS {
            break;
        }
        let remain = FULL_SETTLE_MS - elapsed;
        let step = if let Some(first) = first_changed_at {
            let anim_remain =
                MAX_CHANGED_SETTLE_MS.saturating_sub(first.elapsed().as_millis() as u64);
            if anim_remain == 0 {
                break;
            }
            remain.min(anim_remain).min(18)
        } else {
            remain.min(8)
        };
        if wait_in_phase(step, ct, Phase::Settle).is_err() {
            if let Some(ref frame) = latest {
                pool.record_last_frame(frame);
            }
            return None;
        }
    }
    if let Some(frame) = latest {
        pool.record_last_frame(&frame);
        Some(SettleOutcome::Fresh(frame))
    } else if pool_stale {
        Some(SettleOutcome::ColdRefresh)
    } else {
        Some(SettleOutcome::UnchangedPool)
    }
}

#[test]
fn local_gestures_do_not_capture_intermediate_post_frames() {
    let req: ActRequest = serde_json::from_value(serde_json::json!({
        "window_id": "hwnd:0x17", "action": "scroll", "_foreground_only": true
    }))
    .unwrap();
    assert!(req.foreground_only);
    assert!(!eligible(&req, &SnapshotRingBuffer::new()));
}

#[test]
fn targets_are_typed_and_settle_is_independent_of_pre_wait() {
    assert_ne!(CaptureTarget::Monitor(1), CaptureTarget::Window(1));
    assert_ne!(CaptureTarget::Monitor(1), CaptureTarget::Monitor(2));
    assert_eq!(CaptureTarget::Monitor(1), CaptureTarget::Monitor(1));
    assert_eq!((MIN_SETTLE_MS, FULL_SETTLE_MS), (60, 140));
    let a = BgraFrame {
        width: 64,
        height: 64,
        pixels: vec![0; 64 * 64 * 4],
    };
    let mut b = a.clone();
    assert!(!different(&a, &b));
    b.pixels.fill(255);
    assert!(different(&a, &b));
}

#[test]
fn healthy_window_visual_point_click_returns_post_frame_only_on_unlabeled_surface() {
    let mut ring = SnapshotRingBuffer::new();
    let mut elements = HashMap::new();
    elements.insert(
        "@snap_1:1".to_string(),
        CachedElementAnchor {
            ref_id: "@snap_1:1".to_string(),
            source: ElementSource::Uia,
            role: "button",
            clean_name: "Start".to_string(),
            clean_automation_id: None,
            clean_value: None,
            bounds_abs: RectPx {
                left: 0,
                top: 0,
                right: 100,
                bottom: 50,
            },
            bbox_norm: [0.0, 0.0, 200.0, 100.0],
            enabled: true,
            focused: false,
            secure: false,
            checked_state: None,
            expanded_state: None,
            patterns: Vec::new(),
            som_badge: None,
            from_popup: false,
            folded_child_items: 0,
            live_uia: None,
        },
    );
    ring.insert_snapshot(CachedSnapshot {
        perception_tier: PerceptionTier::Healthy,
        semantic_walked: true,
        input_baseline: Default::default(),
        scoped: false,
        snapshot_id: "snap_1".to_string(),
        window_id: "hwnd:0x17".to_string(),
        root_hwnd: 0x17,
        canvas_rect: RectPx {
            left: 0,
            top: 0,
            right: 1000,
            bottom: 1000,
        },
        master_bgra: None,
        post_input_qpc: None,
        elements,
    });
    let on_button: ActRequest = serde_json::from_value(serde_json::json!({
        "window_id": "hwnd:0x17", "action": "click", "point": [100.0, 50.0]
    }))
    .unwrap();
    let on_canvas: ActRequest = serde_json::from_value(serde_json::json!({
        "window_id": "hwnd:0x17", "action": "click", "point": [500.0, 500.0]
    }))
    .unwrap();
    assert!(!eligible(&on_button, &ring));
    assert!(eligible(&on_canvas, &ring));
}

fn encode(
    req: &ActRequest,
    id: String,
    root: isize,
    perception_tier: PerceptionTier,
    bounds: RectPx,
    baseline: raw_input::Baseline,
    frame: BgraFrame,
    overlay: &OverlayBorder,
) -> Option<PostFrame> {
    let sizing = req._target_sizing.as_ref();
    let (data, w, h) = encode_bgra_to_webp_base64(
        overlay
            .composite(root, bounds, &frame)
            .as_ref()
            .unwrap_or(&frame),
        VisionTier::Medium.default_max_long_edge(),
        sizing,
        76.0,
    )
    .ok()?;
    let meta = build_image_meta(
        sizing
            .and_then(|s| s.detail_hint.as_deref())
            .unwrap_or("high"),
        w,
        h,
        &id,
        frame.width,
        frame.height,
    );
    Some(PostFrame {
        snapshot: CachedSnapshot {
            perception_tier,
            semantic_walked: true,
            input_baseline: baseline,
            scoped: false,
            snapshot_id: id,
            window_id: req.window_id.clone(),
            root_hwnd: root,
            canvas_rect: bounds,
            master_bgra: Some(frame),
            post_input_qpc: capture_clock(),
            elements: HashMap::new(),
        },
        image: Some(ContentBlock::Image(
            ImageContent::new(data, "image/webp").with_meta(meta),
        )),
        size: [w, h],
    })
}

pub fn result<F>(
    resp: ActResponse,
    post: Option<PostFrame>,
    ring: &mut SnapshotRingBuffer,
    crop_post_visual: F,
) -> CallToolResult
where
    F: FnOnce(
        &str,
        &mut SnapshotRingBuffer,
    ) -> Option<(crate::protocol::InspectVisualHeader, ContentBlock)>,
{
    let mut data = json!(resp);
    if resp.status != "ok" {
        data["_timings"] = crate::timing::snapshot();
        return CallToolResult::error(vec![ContentBlock::text(data.to_string())]);
    }
    let mut image = None;
    let mut crop_snap_id: Option<String> = None;
    if let Some(post) = post {
        let snap = post.snapshot;
        crop_snap_id = Some(snap.snapshot_id.clone());
        let has_post_image = post.image.is_some();
        data["observation_required"] = json!(false);
        data["has_post_image"] = json!(has_post_image);
        let mut post_obs = json!({
            "snapshot_id":snap.snapshot_id, "window_id":snap.window_id,
            "has_image":has_post_image,
            "coordinate_space":"normalized_1000",
            "canvas_rect_px":snap.canvas_rect.to_xywh()
        });
        if has_post_image {
            post_obs["sent_image_size_px"] = json!(post.size);
        }
        data["post_observation"] = post_obs;
        ring.insert_snapshot(snap);
        image = post.image;
    } else if !resp.observation_required {
        crop_snap_id = resp
            .post_observation
            .as_ref()
            .map(|obs| obs.snapshot_id.clone());
    }
    if let Some(ref snap_id) = crop_snap_id {
        if let Some((crop_header, crop_image)) = crop_post_visual(snap_id, ring) {
            data["post_visual"] = json!(crop_header);
            image = Some(crop_image);
        }
    }
    data["_timings"] = crate::timing::snapshot();
    if let Some(img) = image {
        CallToolResult::success(vec![ContentBlock::text(data.to_string()), img])
    } else {
        CallToolResult::success(vec![ContentBlock::text(data.to_string())])
    }
}

#[test]
fn monitor_and_blackbox_return_one_sized_frame_and_a_fresh_anchor() {
    let mut ring = SnapshotRingBuffer::new();
    for (id, root) in [("monitor:primary", 0), ("hwnd:0x12", 18)] {
        let mut req: ActRequest = serde_json::from_value(json!({
            "window_id":id,"action":"click","point":[500,500],"_target_sizing":{"max_long_edge":64}
        }))
        .unwrap();
        let bounds = RectPx {
            left: 0,
            top: 0,
            right: 128,
            bottom: 96,
        };
        let frame = BgraFrame {
            width: 128,
            height: 96,
            pixels: vec![255; 128 * 96 * 4],
        };
        let post = encode(
            &req,
            ring.allocate_snapshot_id(),
            root,
            PerceptionTier::EmptyBlackbox,
            bounds,
            Default::default(),
            frame,
            &OverlayBorder::new(),
        )
        .unwrap();
        assert_eq!(post.size, [64, 48]);
        let response = ActResponse {
            status: "ok",
            delivery: crate::protocol::DeliveryState::DeliveredUnverified,
            retry: crate::protocol::RetrySafety::Unsafe,
            completed_steps: 1,
            total_steps: 1,
            observation_required: true,
            steps: vec![],
            channel_used: None,
            error_code: None,
            message: None,
            feedback: None,
            post_observation: None,
        };
        let out = result(response, Some(post), &mut ring, |_, _| None);
        assert!(eligible(&req, &ring));
        assert_eq!(out.content.len(), 2);
        let ContentBlock::Text(header) = &out.content[0] else {
            panic!()
        };
        let data: serde_json::Value = serde_json::from_str(&header.text).unwrap();
        assert_eq!(data["observation_required"], false);
        assert_eq!(data["has_post_image"], true);
        assert_eq!(data["completed_steps"], 1);
        req.action = Some(ActKind::Annotate);
        assert!(!eligible(&req, &ring));
    }
}
