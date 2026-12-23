// SPDX-License-Identifier: MPL-2.0
use super::capture::CaptureTarget;
use super::*;
use crate::actuator::{current_epoch, wait_in_phase};
use crate::protocol::{ActKind, ActRequest, ActResponse};
use crate::timing::{Phase, measure};
use crate::win32::{monitor, raw_input};

pub fn eligible(req: &ActRequest, ring: &SnapshotRingBuffer) -> bool {
    // The foreground gesture controller verifies progress locally. An ordinary
    // visual act still returns its screenshot even if semantic feedback is off.
    if req.foreground_only {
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
            .is_some_and(|s| !s.scoped && s.perception_tier == PerceptionTier::EmptyBlackbox)
}

pub struct PostFrame {
    snapshot: CachedSnapshot,
    image: ContentBlock,
    size: [u32; 2],
}

pub fn capture(
    req: &ActRequest,
    ring: &mut SnapshotRingBuffer,
    d3d: &mut Option<SharedD3dDevice>,
    pool: &mut Option<PersistentWgcCapture>,
    ct: &CancellationToken,
    overlay: &OverlayBorder,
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
    let fresh = settle(warm, d3d.as_ref()?, baseline_pixels, ct)?;
    if !current_epoch(req.control_epoch) || is_secure_desktop_active() {
        return None;
    }
    let frame = if let Some(frame) = fresh {
        frame
    } else {
        // A static surface can stop delivering altogether. A fresh session proves
        // the capture is post-input instead of returning the old cached surface.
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
    };
    if root == 0 && monitor::active(&req.window_id).is_none() {
        *pool = None;
        return None;
    }
    let baseline = raw_input::Baseline::capture(root, Some(bounds));
    if root != 0 && get_extended_frame_bounds(root) != Some(bounds) || is_secure_desktop_active() {
        return None;
    }
    let _timer = measure(Phase::Encode);
    encode(
        req,
        ring.allocate_snapshot_id(),
        root,
        bounds,
        baseline,
        frame,
        overlay,
    )
}

const MIN_SETTLE_MS: u64 = 60;
const FULL_SETTLE_MS: u64 = 140;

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
fn capture_clock() -> Option<i64> {
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    let (mut ticks, mut freq) = (0, 0);
    unsafe {
        QueryPerformanceFrequency(&mut freq).ok()?;
        QueryPerformanceCounter(&mut ticks).ok()?;
    }
    (freq > 0).then(|| (i128::from(ticks) * 10_000_000 / i128::from(freq)) as i64)
}

// Outer None means interrupted. Inner None requests a cold post-settle capture.
fn settle(
    pool: Option<&mut PersistentWgcCapture>,
    device: &SharedD3dDevice,
    before: Option<&BgraFrame>,
    ct: &CancellationToken,
) -> Option<Option<BgraFrame>> {
    let start = std::time::Instant::now();
    let Some(pool) = pool else {
        wait_in_phase(FULL_SETTLE_MS, ct, Phase::Settle).ok()?;
        return Some(None);
    };
    wait_in_phase(MIN_SETTLE_MS, ct, Phase::Settle).ok()?;
    let earliest = capture_clock().unwrap_or(i64::MAX);
    pool.flush_pending();
    let mut latest = None;
    loop {
        let remain = FULL_SETTLE_MS.saturating_sub(start.elapsed().as_millis() as u64);
        wait_in_phase(remain.min(18), ct, Phase::Settle).ok()?;
        let polled = {
            let _timer = measure(Phase::Readback);
            pool.poll_post_frame(device, earliest)
        };
        match polled {
            Ok(Some(next)) => {
                let stable = before.is_some_and(|old| different(old, &next))
                    && latest.as_ref().is_some_and(|last| !different(last, &next));
                latest = Some(next);
                if stable {
                    break;
                }
            }
            Ok(None) => (),
            Err(_) => {
                latest = None;
                break;
            }
        }
        if start.elapsed().as_millis() >= u128::from(FULL_SETTLE_MS) {
            break;
        }
    }
    if latest.is_none() {
        wait_in_phase(
            FULL_SETTLE_MS.saturating_sub(start.elapsed().as_millis() as u64),
            ct,
            Phase::Settle,
        )
        .ok()?;
    }
    Some(latest)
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

fn encode(
    req: &ActRequest,
    id: String,
    root: isize,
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
            perception_tier: PerceptionTier::EmptyBlackbox,
            input_baseline: baseline,
            scoped: false,
            snapshot_id: id,
            window_id: req.window_id.clone(),
            root_hwnd: root,
            canvas_rect: bounds,
            master_bgra: Some(frame),
            elements: HashMap::new(),
        },
        image: ContentBlock::Image(ImageContent::new(data, "image/webp").with_meta(meta)),
        size: [w, h],
    })
}

pub fn result(
    resp: ActResponse,
    post: Option<PostFrame>,
    ring: &mut SnapshotRingBuffer,
) -> CallToolResult {
    let mut data = json!(resp);
    data["_timings"] = crate::timing::snapshot();
    if resp.status != "ok" {
        return CallToolResult::error(vec![ContentBlock::text(data.to_string())]);
    }
    let Some(post) = post else {
        return CallToolResult::success(vec![ContentBlock::text(data.to_string())]);
    };
    let snap = post.snapshot;
    data["observation_required"] = json!(false);
    data["has_post_image"] = json!(true);
    data["post_observation"] = json!({
        "snapshot_id":snap.snapshot_id, "window_id":snap.window_id,
        "has_image":true, "sent_image_size_px":post.size, "coordinate_space":"normalized_1000",
        "canvas_rect_px":snap.canvas_rect.to_xywh()
    });
    ring.insert_snapshot(snap);
    CallToolResult::success(vec![ContentBlock::text(data.to_string()), post.image])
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
        let out = result(response, Some(post), &mut ring);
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
