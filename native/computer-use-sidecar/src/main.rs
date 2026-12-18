// SPDX-License-Identifier: MPL-2.0

#[cfg(not(windows))]
compile_error!("hbs-cu-sidecar currently targets Windows (win32) only.");

mod actuator;
mod observer;
mod protocol;
mod win32;
mod worker;

use rmcp::{
    ErrorData, ServerHandler, ServiceExt,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{CallToolResult, Implementation, ProtocolVersion, ServerCapabilities, ServerConfig},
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
    ) -> Result<CallToolResult, ErrorData> {
        self.worker.dispatch(WorkerCommand::Act(req), ct).await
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

fn install_stderr_panic_and_tracing() {
    std::panic::set_hook(Box::new(|info| {
        eprintln!("[hbs-cu-sidecar panic] {info}");
    }));

    let filter = EnvFilter::try_from_env("HBS_CU_LOG")
        .or_else(|_| EnvFilter::try_from_default_env())
        .unwrap_or_else(|_| EnvFilter::new("warn"));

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

    // Line-1 process DPI awareness & MTA registration before spawning threads or Tokio runtime
    win32::bootstrap_process_dpi_and_mta();
    install_stderr_panic_and_tracing();

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;

    rt.block_on(async move {
        let worker = SidecarWorkerHandle::spawn()
            .map_err(|e| std::io::Error::other(format!("Sidecar worker init failed: {e}")))?;
        let shutdown_worker = worker.clone();
        let server = ComputerUseMcpServer::new(worker);
        let running = server.serve(rmcp::transport::io::stdio()).await?;
        let wait_res = running.waiting().await;
        shutdown_worker.shutdown_and_join();
        let _ = wait_res?;
        Ok::<(), Box<dyn std::error::Error>>(())
    })
}
