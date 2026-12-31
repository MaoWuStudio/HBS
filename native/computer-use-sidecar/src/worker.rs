// SPDX-License-Identifier: MPL-2.0

use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use rmcp::model::{CallToolResult, ContentBlock};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, MSG, PM_REMOVE, PeekMessageW, TranslateMessage,
};

use crate::actuator::clipboard::ClipboardHelper;
use crate::actuator::{ActiveTurnState, execute_act, execute_turn_ended};
use crate::observer::capture::{
    PERSISTENT_WGC_IDLE_TIMEOUT, PersistentWgcCapture, SharedD3dDevice, evict_idle_wgc_session,
};
use crate::observer::{
    SnapshotRingBuffer, capture_inline_semantic_observation, execute_inspect_visual,
    execute_observe,
};
use crate::protocol::{
    ActRequest, AutoObserveMode, ConfigureOverlayRequest, ConfigureOverlayResponse,
    InspectVisualRequest, ObserveRequest, TurnEndedRequest, WindowManageOp, WindowManageRequest,
};
use crate::win32::overlay::OverlayBorder;
use crate::win32::raw_input;
use crate::win32::uia_events::UiEventWatcher;
use crate::win32::{handle_window_manage, init_worker_thread_com, parse_hwnd_id};

const OVERLAY_TICK_INTERVAL_MS: u64 = 33;

pub enum WorkerCommand {
    WatchSample(crate::protocol::WatchSample),
    WindowManage(WindowManageRequest),
    Observe(ObserveRequest),
    InspectVisual(InspectVisualRequest),
    Act(ActRequest, tokio::sync::watch::Sender<bool>),
    ConfigureOverlay(ConfigureOverlayRequest),
    TurnEnded(TurnEndedRequest),
}

type WorkerEnvelope = (
    WorkerCommand,
    CancellationToken,
    oneshot::Sender<CallToolResult>,
);

#[derive(Clone)]
pub struct SidecarWorkerHandle {
    tx: Arc<Mutex<Option<mpsc::Sender<WorkerEnvelope>>>>,
    join_handle: Arc<Mutex<Option<JoinHandle<()>>>>,
}

impl SidecarWorkerHandle {
    pub fn spawn() -> Result<Self, String> {
        let (tx, rx) = mpsc::channel::<WorkerEnvelope>();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);

        let handle = std::thread::Builder::new()
            .name("hbs-cu-win32-worker".to_string())
            .spawn(move || {
                if let Err(e) = init_worker_thread_com() {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
                let _input = match raw_input::Listener::start() {
                    Ok(input)=>input,
                    Err(e)=>{let _=ready_tx.send(Err(e));return;}
                };
                let mut d3d_slot: Option<SharedD3dDevice> = None;
                let mut wgc_slot: Option<PersistentWgcCapture> = None;
                let mut ui_events = UiEventWatcher::spawn();
                let mut ring = SnapshotRingBuffer::new();
                let mut watch = crate::observer::watch::WatchSource::default();
                let mut recorder = crate::observer::recording::Recorder::default();
                let clipboard = ClipboardHelper::new();
                let mut overlay = OverlayBorder::new();
                let mut turn_state = ActiveTurnState::new();
                let _ = ready_tx.send(Ok(()));

                loop {
                    let poll_timeout = if overlay.needs_tick() {
                        Some(Duration::from_millis(OVERLAY_TICK_INTERVAL_MS))
                    } else if wgc_slot.is_some() {
                        Some(PERSISTENT_WGC_IDLE_TIMEOUT)
                    } else {
                        None
                    };
                    let next_item = if let Some(timeout) = poll_timeout {
                        match rx.recv_timeout(timeout) {
                            Ok(item) => item,
                            Err(RecvTimeoutError::Timeout) => {
                                drain_thread_messages();
                                evict_idle_wgc_session(&mut wgc_slot, PERSISTENT_WGC_IDLE_TIMEOUT);
                                if overlay.needs_tick() {
                                    overlay.tick();
                                }
                                continue;
                            }
                            Err(RecvTimeoutError::Disconnected) => break,
                        }
                    } else {
                        match rx.recv() {
                            Ok(item) => item,
                            Err(_) => break,
                        }
                    };

                    let (cmd, ct, reply_tx) = next_item;
                    if overlay.needs_tick() {
                        if matches!(cmd, WorkerCommand::Act(..)) {
                            overlay.poll_housekeeping();
                        } else {
                            overlay.tick();
                        }
                    }
                    drain_thread_messages();
                    evict_idle_wgc_session(&mut wgc_slot, PERSISTENT_WGC_IDLE_TIMEOUT);
                    let observed_epoch = match &cmd {
                        WorkerCommand::TurnEnded(_) => { raw_input::end_turn(); None }
                        WorkerCommand::Observe(req) => req.control_epoch,
                        WorkerCommand::WindowManage(req) => req.control_epoch,
                        _ => None,
                    };
                    if let Some(epoch) = observed_epoch { raw_input::track_turn(epoch); }
                    let result = match cmd {
                        WorkerCommand::WatchSample(req) => {
                            watch.sample(req, &mut d3d_slot, &mut wgc_slot, &ct)
                        }
                        WorkerCommand::WindowManage(req)
                            if matches!(
                                req.op,
                                WindowManageOp::ListMonitors
                                    | WindowManageOp::Share
                                    | WindowManageOp::Unshare
                            ) =>
                        {
                            if req.op == WindowManageOp::Share && d3d_slot.is_none() {
                                d3d_slot = SharedD3dDevice::create().ok();
                            }
                            if req.op == WindowManageOp::Unshare {
                                overlay.clear_annotations();
                            }
                            if req.op != WindowManageOp::ListMonitors {
                                overlay.hide();
                                wgc_slot = None;
                                ring.drop_desktop();
                            }
                            crate::win32::monitor::manage(req)
                        }
                        WorkerCommand::WindowManage(req) => {
                            if let Some(cfg) = req._overlay.clone() {
                                overlay.apply_config(cfg);
                            }
                            let auto_obs = req.auto_observe.unwrap_or(true);
                            let op = req.op;
                            let allow_host = req.allow_protected_host_window;
                            let mut resp = handle_window_manage(req);
                            if resp.status == "ok"
                                && matches!(
                                    op,
                                    WindowManageOp::Focus
                                        | WindowManageOp::Restore
                                        | WindowManageOp::WakeUwp
                                        | WindowManageOp::Launch
                                )
                            {
                                if let Some(ref tw) = resp.target_window {
                                    if !tw.minimized && (!tw.is_host_workbench || allow_host) {
                                        if let Some(hwnd) = parse_hwnd_id(&tw.window_id) {
                                            if let Some(ref mut w) = ui_events {
                                                w.watch_window(hwnd);
                                            }
                                            overlay.show_passive_for_window(hwnd);
                                            if auto_obs {
                                                resp.initial_observation =
                                                    capture_inline_semantic_observation(
                                                        hwnd,
                                                        allow_host,
                                                        AutoObserveMode::Skeleton,
                                                        None,
                                                        None,
                                                        None,
                                                        &mut ring,
                                                        &mut turn_state.observation_required,
                                                        &ct,
                                                    );
                                            }
                                        }
                                    }
                                }
                            }
                            let is_err = resp.status != "ok";
                            let text =
                                serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string());
                            if is_err {
                                CallToolResult::error(vec![ContentBlock::text(text)])
                            } else {
                                CallToolResult::success(vec![ContentBlock::text(text)])
                            }
                        }
                        WorkerCommand::Observe(req) => {
                            if let Some(hwnd) = parse_hwnd_id(&req.window_id) {
                                if let Some(ref mut w) = ui_events {
                                    w.watch_window(hwnd);
                                }
                            }
                            execute_observe(
                                req,
                                &mut d3d_slot,
                                &mut wgc_slot,
                                &mut ring,
                                &mut overlay,
                                &mut turn_state.observation_required,
                                &ct,
                            )
                        }
                        WorkerCommand::InspectVisual(req)
                            if req.action != crate::protocol::InspectAction::Crop =>
                        {
                            recorder.execute(req, &ring, &ct)
                        }
                        WorkerCommand::InspectVisual(req) => {
                            execute_inspect_visual(req,&overlay, &mut d3d_slot, &mut wgc_slot, &mut ring)
                        }
                        WorkerCommand::Act(req, progress) => {
                            let epoch = req.control_epoch;
                            crate::timing::reset();
                            let _action = raw_input::begin(epoch, progress);
                            let mut resp = execute_act(
                                &req,
                                &mut ring,
                                &clipboard,
                                &mut overlay,
                                &mut turn_state,
                                ui_events.as_mut(),
                                &ct,
                            );
                            raw_input::finish_delivery();
                            if resp.status == "ok" && raw_input::delivered() {
                                if let Some(ref obs) = resp.post_observation {
                                    if let Some(snap_mut) = ring.get_snapshot_mut(&obs.snapshot_id) {
                                        if snap_mut.post_input_qpc.is_none() {
                                            snap_mut.post_input_qpc = turn_state
                                                .last_post_input_qpc
                                                .or_else(crate::observer::post_frame::capture_clock);
                                        }
                                    }
                                }
                            }
                            let post = if resp.status == "ok" && raw_input::delivered()
                                && crate::observer::post_frame::eligible(&req, &ring)
                            {
                                resp.observation_required = true;
                                crate::observer::post_frame::capture(
                                    &req,
                                    &mut ring,
                                    &mut d3d_slot,
                                    &mut wgc_slot,
                                    &ct,
                                    &overlay,
                                    turn_state.last_post_input_qpc,
                                )
                            } else {
                                None
                            };
                            if raw_input::escape() {
                                turn_state.release_all_modifiers();
                                resp.status = "error";
                                resp.error_code = Some("USER_INTERRUPTED");
                                resp.message = Some("Double Escape stopped desktop control.".into());
                                resp.observation_required = true;
                                resp.retry = crate::protocol::RetrySafety::Unsafe;
                            } else if raw_input::injection_failed() {
                                turn_state.release_all_modifiers();
                                resp.status = "error";
                                resp.error_code = Some("ERR_INTERNAL");
                                resp.message = Some("Windows rejected physical input. Observe the target before continuing.".into());
                                resp.delivery = if raw_input::delivered() || resp.completed_steps > 1 {
                                    crate::protocol::DeliveryState::DeliveredUnverified
                                } else { crate::protocol::DeliveryState::NotDelivered };
                                resp.observation_required = true;
                                resp.retry = crate::protocol::RetrySafety::Unsafe;
                            } else if raw_input::collision() {
                                turn_state.release_all_modifiers();
                                resp.status = "error";
                                resp.error_code = Some("ERR_INPUT_COLLISION");
                                resp.message = Some("Physical input during delivery. Observe before continuing; do not repeat delivered steps.".into());
                                resp.observation_required = true;
                                resp.retry = crate::protocol::RetrySafety::Unsafe;
                            }
                            if resp.error_code == Some("USER_INTERRUPTED") {
                                overlay.clear_annotations();
                                raw_input::acknowledge_escape();
                                crate::actuator::advance_epoch(epoch.saturating_add(1));
                            }
                            let post = post.filter(|_| resp.status == "ok" && !ct.is_cancelled()
                                && crate::actuator::current_epoch(epoch));
                            if post.is_some() {
                                turn_state.observation_required = false;
                            }
                            let can_inline_crop = resp.status == "ok"
                                && !ct.is_cancelled()
                                && crate::actuator::current_epoch(epoch);
                            let expected_window_id = req.window_id.clone();
                            crate::observer::post_frame::result(resp, post, &mut ring, |snap_id, ring| {
                                if !can_inline_crop {
                                    return None;
                                }
                                let region = req.post_visual_region?;
                                if ring.get_snapshot(snap_id)?.window_id != expected_window_id {
                                    return None;
                                }
                                crate::observer::capture_inline_post_visual(
                                    snap_id,
                                    region,
                                    req.post_visual_sizing.as_ref(),
                                    req.allow_protected_host_window,
                                    &overlay,
                                    &mut d3d_slot,
                                    &mut wgc_slot,
                                    ring,
                                )
                            })
                        }
                        WorkerCommand::ConfigureOverlay(req) => {
                            if req.clear_annotations {
                                overlay.clear_annotations();
                            }
                            if let Some(cfg) = req.overlay {
                                overlay.apply_config(cfg);
                            }
                            if let Some(waiting) = req.user_wait {
                                if waiting {
                                    turn_state.relinquish_foreground();
                                } else {
                                    raw_input::end_user_wait();
                                }
                                overlay.set_user_wait(waiting);
                            }
                            if let Some(target)=req.guide_target {
                                let patch=overlay.guide_patch(&target,req.guide_revision);
                                CallToolResult::success(vec![ContentBlock::text(patch.to_string())])
                            }else{
                            let resp = ConfigureOverlayResponse {
                                status: "ok",
                                border_visible: overlay.is_active(),
                                shield_active: overlay.is_shield_active(),
                            };
                            let text =
                                serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string());
                            CallToolResult::success(vec![ContentBlock::text(text)])
                            }
                        }
                        WorkerCommand::TurnEnded(req) => {
                            watch = crate::observer::watch::WatchSource::default();
                            if !req.keep_recording || req.reason.as_deref() != Some("turn_ended") {
                                recorder.cancel();
                            }
                            crate::win32::monitor::release();
                            ring.drop_desktop();
                            wgc_slot = None;
                            if let Some(ref mut w) = ui_events {
                                w.clear_target();
                            }
                            overlay.set_user_wait(false);
                            let resp = execute_turn_ended(req, &mut turn_state, &mut overlay);
                            let text =
                                serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string());
                            CallToolResult::success(vec![ContentBlock::text(text)])
                        }
                    };
                    drain_thread_messages();
                    if let Some(epoch) = observed_epoch && raw_input::escape() {
                        overlay.clear_annotations();
                        raw_input::acknowledge_escape();
                        crate::actuator::advance_epoch(epoch.saturating_add(1));
                        overlay.hide();
                        turn_state.relinquish_foreground();
                        let error = serde_json::json!({
                            "status":"error", "error_code":"USER_INTERRUPTED",
                            "message":"Double Escape stopped desktop control.",
                            "retry":"unsafe", "observation_required":true
                        });
                        let _ = reply_tx.send(CallToolResult::error(vec![ContentBlock::text(error.to_string())]));
                    } else {
                        let _ = reply_tx.send(result);
                    }
                }

                // Reverse cleanup on worker shutdown
                drop(wgc_slot);
                drop(ui_events);
                turn_state.release_all_modifiers();
                overlay.hide();
            })
            .map_err(|e| format!("Failed to spawn Win32 worker thread: {e}"))?;

        ready_rx
            .recv()
            .map_err(|e| format!("Win32 worker initialization channel closed: {e}"))??;

        Ok(Self {
            tx: Arc::new(Mutex::new(Some(tx))),
            join_handle: Arc::new(Mutex::new(Some(handle))),
        })
    }

    pub fn shutdown_and_join(&self) {
        if let Ok(mut tx_guard) = self.tx.lock() {
            let _ = tx_guard.take();
        }
        let handle_opt = self.join_handle.lock().ok().and_then(|mut g| g.take());
        if let Some(handle) = handle_opt {
            let _ = handle.join();
        }
    }

    pub async fn dispatch(
        &self,
        cmd: WorkerCommand,
        ct: CancellationToken,
    ) -> Result<CallToolResult, rmcp::ErrorData> {
        match &cmd {
            WorkerCommand::ConfigureOverlay(req) => {
                if let Some(epoch) = req.yield_before_epoch {
                    raw_input::yield_before(epoch);
                }
                if let Some(epoch) = req.control_epoch {
                    crate::actuator::advance_epoch(epoch);
                }
            }
            WorkerCommand::Act(req, _) => crate::actuator::advance_epoch(req.control_epoch),
            _ => (),
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        let sender = self
            .tx
            .lock()
            .ok()
            .and_then(|g| g.as_ref().cloned())
            .ok_or_else(|| rmcp::ErrorData::internal_error("Win32 worker thread stopped", None))?;
        sender
            .send((cmd, ct.clone(), reply_tx))
            .map_err(|_| rmcp::ErrorData::internal_error("Win32 worker thread stopped", None))?;
        tokio::select! {
            res = reply_rx => res.map_err(|_| rmcp::ErrorData::internal_error("Win32 worker dropped response", None)),
            () = ct.cancelled() => Err(rmcp::ErrorData::internal_error("Request cancelled", None)),
        }
    }
}

pub(crate) fn drain_thread_messages() {
    unsafe {
        let mut msg = MSG::default();
        while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}
