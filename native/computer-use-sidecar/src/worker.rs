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
use crate::observer::ocr::OcrWindowCache;
use crate::observer::{
    SnapshotRingBuffer, capture_inline_semantic_observation, execute_inspect_visual,
    execute_observe,
};
use crate::protocol::{
    ActRequest, AutoObserveMode, ConfigureOverlayRequest, ConfigureOverlayResponse,
    InspectVisualRequest, ObserveRequest, TurnEndedRequest, WindowManageOp, WindowManageRequest,
};
use crate::win32::overlay::OverlayBorder;
use crate::win32::uia_events::UiEventWatcher;
use crate::win32::{handle_window_manage, init_worker_thread_com, parse_hwnd_id};

const OVERLAY_TICK_INTERVAL_MS: u64 = 33;

pub enum WorkerCommand {
    WindowManage(WindowManageRequest),
    Observe(ObserveRequest),
    InspectVisual(InspectVisualRequest),
    Act(ActRequest),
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
                let mut d3d_slot: Option<SharedD3dDevice> = None;
                let mut wgc_slot: Option<PersistentWgcCapture> = None;
                let mut ocr_cache = OcrWindowCache::new();
                let mut ui_events = UiEventWatcher::spawn();
                let mut ring = SnapshotRingBuffer::new();
                let clipboard = ClipboardHelper::new();
                let mut overlay = OverlayBorder::new();
                let mut turn_state = ActiveTurnState::new();
                let _ = ready_tx.send(Ok(()));

                loop {
                    let poll_timeout = if overlay.is_active() {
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
                                if overlay.is_active() {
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
                    drain_thread_messages();
                    evict_idle_wgc_session(&mut wgc_slot, PERSISTENT_WGC_IDLE_TIMEOUT);
                    let result = match cmd {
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
                                &mut ocr_cache,
                                &mut ring,
                                &mut overlay,
                                &mut turn_state.observation_required,
                                &ct,
                            )
                        }
                        WorkerCommand::InspectVisual(req) => {
                            execute_inspect_visual(req, &mut d3d_slot, &mut wgc_slot, &mut ring)
                        }
                        WorkerCommand::Act(req) => {
                            let resp = execute_act(
                                req,
                                &mut ring,
                                &clipboard,
                                &mut overlay,
                                &mut turn_state,
                                ui_events.as_mut(),
                                &ct,
                            );
                            let is_err = resp.status != "ok";
                            let text =
                                serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string());
                            if is_err {
                                CallToolResult::error(vec![ContentBlock::text(text)])
                            } else {
                                CallToolResult::success(vec![ContentBlock::text(text)])
                            }
                        }
                        WorkerCommand::ConfigureOverlay(req) => {
                            if let Some(cfg) = req.overlay {
                                overlay.apply_config(cfg);
                            }
                            if let Some(waiting) = req.user_wait {
                                overlay.set_user_wait(waiting);
                            }
                            let resp = ConfigureOverlayResponse {
                                status: "ok",
                                border_visible: overlay.is_active(),
                                shield_active: overlay.is_shield_active(),
                            };
                            let text =
                                serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string());
                            CallToolResult::success(vec![ContentBlock::text(text)])
                        }
                        WorkerCommand::TurnEnded(req) => {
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
                    let _ = reply_tx.send(result);
                }

                // Reverse cleanup on worker shutdown
                drop(wgc_slot);
                drop(ui_events);
                drop(ocr_cache);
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

fn drain_thread_messages() {
    unsafe {
        let mut msg = MSG::default();
        while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}
