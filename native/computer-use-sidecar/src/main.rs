// SPDX-License-Identifier: MPL-2.0

#![cfg_attr(not(test), windows_subsystem = "windows")]

#[cfg(not(windows))]
compile_error!("hbs-cu-sidecar currently targets Windows (win32) only.");

mod actuator;
mod elevate;
mod observer;
mod protocol;
mod timing;
mod win32;
mod worker;

use rmcp::{
    ErrorData, RoleServer, ServerHandler, ServiceExt,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{CallToolResult, Implementation, ProtocolVersion, ServerCapabilities, ServerConfig},
    service::RequestContext,
    tool, tool_handler, tool_router,
};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

use protocol::{
    ActRequest, ConfigureOverlayRequest, InspectVisualRequest, ObserveRequest, RuntimeContract,
    TurnEndedRequest, WindowManageRequest,
};
use worker::{SidecarWorkerHandle, WorkerCommand};

#[derive(Clone)]
pub struct ComputerUseMcpServer {
    worker: SidecarWorkerHandle,
    tool_router: ToolRouter<Self>,
}

#[tool_router]
impl ComputerUseMcpServer {
    pub fn new(worker: SidecarWorkerHandle) -> Self {
        Self {
            worker,
            tool_router: Self::tool_router(),
        }
    }

    #[tool(
        name = "watch_sample",
        description = "Host-only silent observation sample."
    )]
    pub async fn watch_sample(
        &self,
        Parameters(req): Parameters<protocol::WatchSample>,
        ct: CancellationToken,
    ) -> Result<CallToolResult, ErrorData> {
        self.worker
            .dispatch(WorkerCommand::WatchSample(req), ct)
            .await
    }

    #[tool(
        name = "window_manage",
        description = "List visible Windows desktop applications with pagination, focus/restore a window, launch an application, or focuslessly wake a suspended UWP window."
    )]
    pub async fn window_manage(
        &self,
        Parameters(req): Parameters<WindowManageRequest>,
        ct: CancellationToken,
    ) -> Result<CallToolResult, ErrorData> {
        self.worker
            .dispatch(WorkerCommand::WindowManage(req), ct)
            .await
    }

    #[tool(
        name = "observe",
        description = "Observe a target desktop window using UI Automation semantics, on-demand native Windows OCR, and bounded union popup canvas WebP capture."
    )]
    pub async fn observe(
        &self,
        Parameters(req): Parameters<ObserveRequest>,
        ct: CancellationToken,
    ) -> Result<CallToolResult, ErrorData> {
        self.worker.dispatch(WorkerCommand::Observe(req), ct).await
    }

    #[tool(
        name = "inspect_visual",
        description = "Crop and zoom into an element ref or normalized [x1, y1, x2, y2] region from the cached 1:1 snapshot canvas in memory."
    )]
    pub async fn inspect_visual(
        &self,
        Parameters(req): Parameters<InspectVisualRequest>,
        ct: CancellationToken,
    ) -> Result<CallToolResult, ErrorData> {
        self.worker
            .dispatch(WorkerCommand::InspectVisual(req), ct)
            .await
    }

    #[tool(
        name = "act",
        description = "Execute desktop actions (click, double_click, right_click, set_value, type_text, check, uncheck, scroll, hover, drag, hotkey, or single-window batch) with UIA-first delivery and human preemption guardrails."
    )]
    pub async fn act(
        &self,
        Parameters(req): Parameters<ActRequest>,
        ct: CancellationToken,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let (tx, mut rx) = tokio::sync::watch::channel(false);
        let action = self.worker.dispatch(WorkerCommand::Act(req, tx), ct);
        tokio::pin!(action);
        let Some(token) = context.meta.get_progress_token() else {
            return action.await;
        };
        let mut progress = 0.0;
        loop {
            tokio::select! {
                result = &mut action => return result,
                changed = rx.changed() => {
                    if changed.is_err() { return action.await; }
                    progress += 1.0;
                    let state = if *rx.borrow_and_update() { "input_busy" } else { "input_ready" };
                    let notification = rmcp::model::ProgressNotificationParam::new(token.clone(), progress)
                        .with_message(state);
                    let _ = context.peer.notify_progress(notification).await;
                }
            }
        }
    }

    #[tool(
        name = "configure_overlay",
        description = "Internal lifecycle hook updating target-window breathing/shimmer overlay theme and input-shield user-wait state."
    )]
    pub async fn configure_overlay(
        &self,
        Parameters(req): Parameters<ConfigureOverlayRequest>,
        ct: CancellationToken,
    ) -> Result<CallToolResult, ErrorData> {
        self.worker
            .dispatch(WorkerCommand::ConfigureOverlay(req), ct)
            .await
    }

    #[tool(
        name = "turn_ended",
        description = "Internal lifecycle cleanup hook releasing held modifiers, hiding L3 border overlays, and optionally restoring the prior foreground window."
    )]
    pub async fn turn_ended(
        &self,
        Parameters(req): Parameters<TurnEndedRequest>,
        ct: CancellationToken,
    ) -> Result<CallToolResult, ErrorData> {
        self.worker
            .dispatch(WorkerCommand::TurnEnded(req), ct)
            .await
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for ComputerUseMcpServer {
    fn get_info(&self) -> ServerConfig {
        let mut cfg = ServerConfig::new(ServerCapabilities::builder().enable_tools().build());
        cfg.protocol_version = ProtocolVersion::V_2026_07_28;
        cfg.server_info = Implementation::new("hbs-cu-sidecar", env!("CARGO_PKG_VERSION"));
        cfg
    }
}

fn install_stderr_panic_and_tracing(log_override: Option<&str>) {
    std::panic::set_hook(Box::new(|info| {
        eprintln!("[hbs-cu-sidecar panic] {info}");
    }));

    let filter = log_override
        .and_then(|v| EnvFilter::try_new(v).ok())
        .or_else(|| EnvFilter::try_from_env("HBS_CU_LOG").ok())
        .or_else(|| EnvFilter::try_from_default_env().ok())
        .unwrap_or_else(|| EnvFilter::new("warn"));

    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .without_time()
        .try_init();
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() == 1 && args[0] == "--runtime-contract" {
        let json = serde_json::to_string(&RuntimeContract::default())?;
        println!("{json}");
        return Ok(());
    }
    if args.len() == 1 && args[0] == "--daemon-status" {
        elevate::run_daemon_status();
    }
    if args.len() == 1 && args[0] == "--provision-daemon" {
        elevate::run_provision_daemon();
    }
    if args.len() == 1 && args[0] == "--uninstall-daemon" {
        elevate::run_uninstall_daemon();
    }
    if args.first().map(String::as_str) == Some("--elevate-bridge") {
        let persistent = args.iter().any(|a| a == "--persistent");
        elevate::run_elevate_bridge(persistent);
    }
    if args.first().map(String::as_str) == Some("--elevated-daemon") {
        elevate::run_elevated_daemon(&args);
    }
    if args.first().map(String::as_str) == Some("--elevated-provision") {
        elevate::run_elevated_provision_only(&args);
    }
    if args.first().map(String::as_str) == Some("--elevated-uninstall") {
        elevate::run_elevated_uninstall_only(&args);
    }

    if args.iter().any(|a| a == "--elevated-provision-and-connect") {
        elevate::provision_persistent_daemon_from_worker(&args)?;
    }

    let elevated_args = if args.iter().any(|a| a.starts_with("--elevated-pipe=")) {
        Some(elevate::parse_elevated_pipe_args(&args)?)
    } else {
        None
    };

    // Line-1 process DPI awareness & MTA registration before spawning threads or Tokio runtime
    win32::bootstrap_process_dpi_and_mta();
    install_stderr_panic_and_tracing(elevated_args.as_ref().and_then(|a| a.log_level.as_deref()));

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;

    rt.block_on(async move {
        let elevated_pipes = match elevated_args.as_ref() {
            Some(ep_args) => Some(elevate::connect_elevated_pipes(ep_args)?),
            None => None,
        };
        let worker = SidecarWorkerHandle::spawn()
            .map_err(|e| std::io::Error::other(format!("Sidecar worker init failed: {e}")))?;
        let shutdown_worker = worker.clone();
        let server = ComputerUseMcpServer::new(worker);
        if let Some((pipe_reader, pipe_writer, host_exit_token)) = elevated_pipes {
            let running = server.serve((pipe_reader, pipe_writer)).await?;
            tokio::select! {
                res = running.waiting() => {
                    shutdown_worker.shutdown_and_join();
                    let _ = res?;
                }
                _ = host_exit_token.cancelled() => {
                    shutdown_worker.shutdown_and_join();
                }
            }
        } else {
            let running = server.serve(rmcp::transport::io::stdio()).await?;
            let wait_res = running.waiting().await;
            shutdown_worker.shutdown_and_join();
            let _ = wait_res?;
        }
        Ok::<(), Box<dyn std::error::Error>>(())
    })
}
