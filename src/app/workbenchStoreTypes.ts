// SPDX-License-Identifier: MPL-2.0
import type { ClarificationRecord, ClarificationRequest } from '@shared/tools/clarification'
import type { BuiltinModulesSnapshot } from '@shared/extensions/builtinModules'
import type { ProviderStructuredToolsCapabilityProjection } from '@shared/providers/providerStructuredToolsCapability'
import type { ModelReasoningCapability } from '@shared/runtime/reasoningRuntime'
import type { ProviderSourceKind } from '@shared/providers/providerSourceKind'
import type { ModelContextWindowOptions } from '@shared/providers/contextWindowOverrides'
import type {
  ContextWindowCapabilityIdentity,
  ContextWindowSource,
  ContextWindowStatus,
} from '@shared/providers/modelCapabilities'
import type { CliRuntimeHealth } from '@shared/providers/cliRuntimeHealth'
import type { AbortProvisionalSessionResult } from '@shared/chat/provisionalSessionLifecycle'
import type {
  ActiveView,
  ChatAttachment,
  ChatMessage,
  ConnectionStatus,
  ContextFileDto,
  DiffStatsDto,
  SessionInfo,
} from '@shared/chat/workbenchMessageProtocol'
import type {
  PlanAnnotation,
  PlanStep,
} from '@shared/plans/planProtocol'
import type {
  Plan,
  PlanApprovalPayload,
  PlanOperationOwner,
  PlanSummaryDto,
  PlanUpdatePayload,
  SessionArchiveBatchRequest,
  SessionArchiveBatchResult,
} from '@shared/chat/workbenchProtocol'
import type { PendingClarificationQueue } from '@/features/chat/turn-control/pendingClarificationQueue'
import type {
  RendererSessionHistoryBranchResult,
  RendererSessionHistoryMutationResult,
  RendererSessionHistoryTruncateResult,
} from '@shared/chat/rendererMessagePage'
import type {
  SessionHistoryRewindMutationResult,
  SessionHistoryRewindReadResult,
  SessionHistoryRewindResult,
  SessionHistoryRewindStatus,
} from '@shared/chat/chatHistoryRewind'

// ---------------------------------------------------------------------------
// 扩展类型
// ---------------------------------------------------------------------------

/** 渠道后端类型 — 对应桥接层 chat 消息中的 backendType */
export type BackendType = 'claude_code' | 'codex' | 'grok_build' | 'native_agent';

/** 可选模型 — 含渠道信息 */
export interface ModelOption {
  favorite?: boolean
  id: string;          // 唯一键: 'cc::claude-sonnet-4-20250514' 或 'api::gpt-4o'
  modelId: string;     // 实际模型 ID: 'claude-sonnet-4-20250514'
  name: string;        // 显示名: 'Claude Sonnet'
  provider: string;    // 供应商显示名: 'Anthropic'
  providerId?: string; // 供应商键: 'anthropic' | 'openai' | 'google' | 'deepseek'
  channelName: string; // 渠道名: 'Claude Code (Max)' 或 'Anthropic API'
  channelType: 'cli' | 'api';
  sourceKind?: ProviderSourceKind; // API 渠道的来源：密钥直连 / 订阅登录 / 本机服务
  backendType: BackendType;
  available: boolean;  // 该渠道是否可用（已登录/已配置 Key）
  catalogSource?: 'official_reference';
  supportsThinking?: boolean; // 是否支持 Extended Thinking
  contextWindow?: number;
  advertisedContextWindow?: number;
  autoCompactTriggerTokens?: number;
  contextWindowOptions?: ModelContextWindowOptions;
  contextWindowSource?: ContextWindowSource;
  contextWindowStatus?: ContextWindowStatus;
  contextWindowIdentity?: ContextWindowCapabilityIdentity;
  productRoute?: string;
  serviceTierRoute?: import('@shared/providers/modelServiceTier').ModelServiceTierRoute;
  modelVersion?: string;
  releaseDate?: string;
  reasoningCapability?: ModelReasoningCapability;
  arkWebSearch?: boolean;
  /** API transport availability is kept in `available`; this is a separate tool-encoding capability. */
  endpointFingerprint?: string;
  structuredToolsCapability?: ProviderStructuredToolsCapabilityProjection;
}

/** 待发送附件 */
export interface PendingAttachment {
  id: string;
  name: string;
  type: 'image' | 'file';
  size: number;
  preview?: string;   // base64 data URL (图片预览)
  content?: string;   // base64 内容 (发送用)
  storedFile?: ChatAttachment['storedFile'];
  mimeType: string;
  source?: ChatAttachment['source'];
  annotationIds?: readonly string[];
}

/** Toast 通知 */
export interface Toast {
  id: string;
  message: string;
  type: 'info' | 'warning' | 'error' | 'success';
  duration?: number;
  undoArchive?: { sessionId: string; archivedAt: number };
  action?: {
    label: string;
    onClick: () => void | Promise<void>;
  };
}

/** 执行环境 */
export type ExecEnvironment = 'local' | 'remote';

/** 思维链显示模式 */
export type ThinkingDisplayMode = 'hidden' | 'collapsed' | 'expanded';

/**
 * 统一推理档位 — 跨后端的推理深度抽象
 *
 * 各后端映射关系：
 * | 档位 | Claude API        | Codex CLI          | Gemini API          |
 * |------|-------------------|--------------------|---------------------|
 * | off  | thinking=false    | reasoning="none"   | budget=0            |
 * | low  | budget=4096       | reasoning="low"    | budget=4096         |
 * | mid  | budget=10000      | reasoning="medium"  | null(API自决)        |
 * | high | budget=32000      | reasoning="high"   | budget=32000        |
 * | max  | adaptive/100000   | reasoning="high"   | budget=-1(dynamic)  |
 */
export type ThinkingTier = 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max';

/** Backend 状态信息（来自桥接层 welcome 消息） */
export interface BackendInfo {
  id: string;
  name: string;
  installed: boolean;
  available: boolean;
  version?: string;
  authType?: string;
  authStatus?: string;
  subscriptionType?: string;
  runtimeHealth?: CliRuntimeHealth;
  healthMessage?: string;
  credentialPresent?: boolean;
  modelAllowlist?: string[];
}

/** 全部 Backend 状态 */
export interface BackendStatusSnapshot {
  backends: BackendInfo[];
  defaultBackend: string | null;
}

export interface RuntimeMetricSnapshot {
  indexBuilds: number;
  navOps: number;
  replaceOps: number;
  appendOps: number;
  txnBegins: number;
  txnCommits: number;
  txnAborts: number;
  conflicts: number;
  staleHandleUses: number;
}

export interface RuntimeTxnSnapshot {
  txnRef: string;
  path: string;
  patchCount: number;
  source?: string;
  sessionId?: string;
}

export interface RuntimeCommandEventSnapshot {
  id: string;
  recordedAt: number;
  command: string;
  ok: boolean;
  transportScope: 'main_process_shared' | 'cli_stdio_isolated';
  backendType?: string;
  provider?: string;
  workspaceRoot?: string;
  path?: string;
  txnRef?: string;
  targetHandle?: string;
  errorCode?: string;
  patchCount?: number;
  invalidatesCount?: number;
  startLine?: number;
  endLine?: number;
}

/** 工作区 */
export interface WorkspaceGitStatus {
  workspaceAvailability?: 'available' | 'offline';
  workspaceUnavailableReason?: 'workspace_path_unavailable';
  gitStatusError?: string;
  isGitRepo?: boolean;
  hasChanges?: boolean;
  changedFiles?: number;
  stagedFiles?: number;
  ahead?: number;
  behind?: number;
}

export interface Workspace {
  id: string;
  name: string;        // 显示名: "example/project"
  path: string;        // 本地路径
  branch: string;      // 当前分支
  kind?: 'main' | 'worktree';
  basePath?: string;
  baseWorkspaceId?: string | null;
  sessionId?: string | null;
  workspaceAvailability?: 'available' | 'offline';
  workspaceUnavailableReason?: 'workspace_path_unavailable';
  gitStatusError?: string;
  isGitRepo?: boolean;
  hasChanges?: boolean;
  changedFiles?: number;
  stagedFiles?: number;
  ahead?: number;
  behind?: number;
}

export type SessionSwitchOutcome = 'activated' | 'superseded' | 'unavailable'

export type BuiltinWorkbenchSurface = 'files' | 'diff' | 'session' | 'browser' | 'terminal' | 'ledger' | 'tasks' | 'images' | 'help';
export type ExtensionWorkbenchSurface = `extension:${string}`;
export type BrowserPageSurface = `browser-page:${string}`;
export type TerminalSessionSurface = `terminal-session:${string}`;
export type NewTabWorkbenchSurface = `new-tab:${string}`;
export type GenUiWorkbenchSurface = `gen-ui:${string}`;
export type WorkbenchSurface = BuiltinWorkbenchSurface | ExtensionWorkbenchSurface | BrowserPageSurface | TerminalSessionSurface | NewTabWorkbenchSurface | GenUiWorkbenchSurface;
export interface ExtensionWorkbenchViewState {
  readonly workspaceId?: string;
  readonly instanceId: string;
  readonly extensionId: string;
  readonly appId: string;
  readonly title: string;
  readonly sessionId: string | null;
  readonly modelId?: string;
}
export interface GenUiWorkbenchViewState {
  readonly instanceKey: string;
  readonly sessionId: string | null;
  readonly messageId?: string;
  readonly artifact: import('@shared/chat/chatUiArtifactDelivery').ChatDeliveredUiArtifact;
}
export type WorkbenchPanelPlacement = 'docked' | 'floating' | 'expanded';
export interface WorkbenchPanelBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export type LedgerDialogScope = 'chat' | 'studio';
export interface LedgerDialogState {
  predictionRequestId?: string;
  open: boolean;
  scope: LedgerDialogScope;
  collectionId: string | null;
  sessionId: string | null;
  primarySessionId: string | null;
  sideSessionId: string | null;
  primaryKindLabel: string | null;
}

export interface WorkbenchPanelState {
  /** Transient explicit user intent; never generated by mounting a surface. */
  terminalOpenRequest?: { id: string; sessionId: string | null; workspacePath: string | null };
  open: boolean;
  sessionId: string | null;
  helpDocument?: { path: string; anchor?: string };
  ledgerSessionId: string | null;
  tabs: WorkbenchSurface[];
  activeSurface: WorkbenchSurface | null;
  expandedSurface: WorkbenchSurface | null;
  placement: WorkbenchPanelPlacement;
  dockWidth: number;
  floatingBounds: WorkbenchPanelBounds;
  extensionViews?: Record<string, ExtensionWorkbenchViewState>;
  genUiViews?: Record<string, GenUiWorkbenchViewState>;
}
export interface ChatWorkspaceActiveAssetState {
  path: string | null;
  title?: string;
  kind?: 'document' | 'file';
  status?: 'clean' | 'modified' | 'created' | 'deleted' | 'unknown';
  source?: 'session-assets';
  updatedAt?: number;
}

export interface FilesWorksurfaceState {
  selectedPath: string | null;
  /** Explicit user editor navigation can browse a registered project independently of the chat. */
  editor?: boolean;
  /** Explicit OS/user file navigation can preview a registered workspace independently of the chat. */
  independentWorkspace?: boolean;
  /** Direct file open reads the target file immediately without waiting for directory tree visibility. */
  directPath?: boolean;
  fallbackWorkspace?: Workspace;
  workspacePath?: string;
  annotationId?: string;
  source?: 'runtime' | 'files' | 'documents' | 'diff' | 'chat';
  openedAt?: number;
  startLine?: number;
  endLine?: number;
}

export interface DiffWorksurfaceState {
  selectedPath: string | null;
  workspacePath?: string;
  source?: 'files' | 'chat' | 'runtime';
  openedAt?: number;
  startLine?: number;
  endLine?: number;
}

export interface SessionFocusState {
  path: string | null;
  startLine?: number;
  endLine?: number;
  txnRef?: string;
  source?: 'chat' | 'files' | 'documents' | 'diff' | 'runtime';
  updatedAt?: number;
}

export interface ChatMessageFocusState {
  messageId: string | null;
  toolCallId?: string;
  runtimeTraceId?: string;
  label?: string;
  source?: 'timeline' | 'chat' | 'files' | 'diff' | 'runtime';
  updatedAt?: number;
}

export interface PlanDocumentFocusState {
  planId: string | null;
  blockId?: string;
  source?: 'chat' | 'files' | 'plan' | 'runtime';
  updatedAt?: number;
}

export interface MessageHistoryPageState {
  hasMore: boolean;
  loading: boolean;
  oldestMessageId?: string | null;
  /** First row of a paginated Host tail receipt, before merging already displayed rows. */
  latestPageStartId?: string;
  /** Main-owned durable history generation represented by the loaded page. */
  historyRevision?: number;
  /** Inclusive durable sequence range represented by the loaded page. */
  firstHistorySequence?: number | null;
  lastHistorySequence?: number | null;
  /** Optional only for pages loaded before the Host rewind contract was available. */
  rewindStatus?: SessionHistoryRewindStatus;
}

export type LoadEarlierMessagesOutcome =
  | 'loaded'
  | 'exhausted'
  | 'already_loading'
  | 'busy'
  | 'superseded'
  | 'unavailable';

export interface SessionHistoryMutationResult extends RendererSessionHistoryMutationResult {
  /** False means Main committed, but Renderer could not hydrate the new page. */
  rendererHydrated?: boolean;
}

export interface SessionHistoryTruncateResult extends RendererSessionHistoryTruncateResult {
  rendererHydrated?: boolean;
}

export interface SessionHistoryBranchResult extends RendererSessionHistoryBranchResult {
  rendererHydrated?: boolean;
}

export type SessionHistoryRewindActionResult = SessionHistoryRewindResult<
  SessionHistoryRewindMutationResult & { rendererHydrated: boolean }
>;

// ---------------------------------------------------------------------------
// State 类型
// ---------------------------------------------------------------------------

export interface WorkbenchState {
  // 连接
  connectionStatus: ConnectionStatus;
  reconnectAttempt: number;

  // 会话
  currentSessionId: string | null;
  sessions: SessionInfo[];

  // 消息
  messages: ChatMessage[];
  /** 按会话缓存的消息记录 — 切换时保存/恢复 */
  messagesBySession: Record<string, ChatMessage[]>;
  messageHistoryBySession: Record<string, MessageHistoryPageState>;

  // 视图
  activeView: ActiveView;
  chatPlanPanelOpen: boolean;
  chatContextDrawerOpen: boolean;
  workbenchPanel: WorkbenchPanelState;
  ledgerDialog: LedgerDialogState;
  chatWorkspaceActiveAsset: ChatWorkspaceActiveAssetState;

  // Plan
  currentPlan: Plan | null;
  planWorksurfacePlan: Plan | null;
  planDocumentFocus: PlanDocumentFocusState;
  planList: PlanSummaryDto[];
  pendingPlanApproval: PlanApprovalPayload | null;

  // 互动澄清卡片（clarification / choice card）
  // 按 session/request 保留所有待回答请求，order 决定唯一的当前展示项。
  pendingUserQuestionQueue: PendingClarificationQueue;
  // 当前展示项的兼容投影；新逻辑以 pendingUserQuestionQueue 为权威来源。
  pendingUserQuestion: ClarificationRequest | null;
  // 已定型的澄清结果，按 session/request 复合键索引。用于防重复提交与 replay 去重。
  clarificationResults: Record<string, ClarificationRecord>;

  // Context & Diff
  contextFiles: ContextFileDto[];
  contextStats: DiffStatsDto | null;


  // 模型选择
  selectedModel: string;          // 复合 ID: 'cc::claude-sonnet-4-20250514'
  selectedBackendType: BackendType;
  availableModels: ModelOption[];
  modelCatalog: ModelOption[];

  // 思维链
  thinkingDisplayMode: ThinkingDisplayMode;
  thinkingTier: ThinkingTier;

  // 附件
  pendingAttachments: PendingAttachment[];

  // Toast
  toasts: Toast[];

  // 侧栏折叠
  sidebarCollapsed: boolean;
  /** null keeps the source layout's responsive automatic collapse. */
  sidebarCollapsePreference: boolean | null;
  /** Host projection; never persisted as a session preference. */
  builtinModules: BuiltinModulesSnapshot;

  // 工作区
  currentWorkspace: Workspace | null;
  /** Explicit named collection for the conversation, independent of the browsing directory. */
  preferredWorkspaceCollectionId: string | null;
  sessionWorktrees: Record<string, Workspace>;
  workspaces: Workspace[];
  availableBranches: string[];
  filesWorksurface: FilesWorksurfaceState;
  diffWorksurface: DiffWorksurfaceState;
  sessionFocus: SessionFocusState;
  chatMessageFocus: ChatMessageFocusState;
  useWorktree: boolean;
  execEnvironment: ExecEnvironment;

  // Backend 状态（来自桥接层 welcome）
  backendStatus: BackendStatusSnapshot | null;

}

export type MessageProjectionUpdateOptions = {
  deferProjection?: boolean
  scheduleProjection?: boolean
  /** Skip HBS session metadata projections for live Main-owned message overlays. */
  ephemeral?: boolean
}

export type SessionMessageUpdate = Readonly<{
  sessionId: string
  id: string
  partial: Partial<ChatMessage>
}>

type ActiveViewUpdateOptions = {
  deferSessionMetadata?: boolean
}

export type NewSessionDraft = Omit<
  SessionInfo,
  'id' | 'createdAt' | 'updatedAt' | 'lastMessageAt' | 'messageCount'
> & {
  title: string
}

export type NewSessionResult = Readonly<{
  session: SessionInfo
  provisionalOwnerToken?: string
}>

export interface WorkbenchActions {
  // 连接
  updateConnectionStatus: (status: ConnectionStatus) => void;
  updateReconnectAttempt: (attempt: number) => void;

  // 会话
  beginDraftSession: (options?: { preserveActiveView?: boolean }) => Promise<boolean>;
  setSession: (sessionId: string, options?: { preserveActiveView?: boolean }) => void;
  setSessions: (sessions: SessionInfo[]) => void;
  mergeSessionIndex: (sessions: SessionInfo[]) => void;
  addSession: (
    draft: NewSessionDraft,
    options?: { provisional?: boolean },
  ) => Promise<NewSessionResult>;
  abortProvisionalSession: (
    sessionId: string,
    ownerToken: string,
  ) => Promise<AbortProvisionalSessionResult>;
  removeSession: (sessionId: string) => Promise<void>;
  changeSessionArchives: (request: SessionArchiveBatchRequest) => Promise<SessionArchiveBatchResult>;
  archiveSession: (sessionId: string) => Promise<void>;
  setSessionPinned: (sessionId: string, pinned: boolean) => Promise<void>;
  unarchiveSession: (sessionId: string, expectedArchivedAt?: number) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  finalizeDraftSession: (sessionId: string, input: {
    provisionalOwnerToken: string;
    title: string;
    taskDescription: string;
  }) => Promise<void>;
  applyCurrentExecutionProfileToSession: (sessionId: string) => void;
  updateSessionExecutionProfile: (sessionId: string, profile: {
    modelId?: string | null;
    backendType?: BackendType | null;
    thinkingTier?: ThinkingTier;
    thinkingDisplayMode?: ThinkingDisplayMode;
    workspaceId?: string | null;
    workspaceCollectionId?: string | null;
    useWorktree?: boolean;
    execEnvironment?: ExecEnvironment;
  }) => void;

  // 消息
  addMessageToSession: (sessionId: string, message: ChatMessage, options?: MessageProjectionUpdateOptions) => Promise<void>;
  updateMessageInSession: (
    sessionId: string,
    id: string,
    partial: Partial<ChatMessage>,
    options?: MessageProjectionUpdateOptions,
  ) => void;
  updateMessagesInSessions: (
    updates: readonly SessionMessageUpdate[],
    options?: MessageProjectionUpdateOptions,
  ) => void;
  setMessages: (messages: ChatMessage[]) => void;
  setMessagesForSession: (sessionId: string, messages: ChatMessage[], history?: MessageHistoryPageState, options?: { deferProjectionSync?: boolean }) => void;
  editMessageAndTruncateSession: (
    sessionId: string,
    messageId: string,
    content: string,
  ) => Promise<SessionHistoryMutationResult>;
  beginSessionHistoryRewind: (sessionId: string, userMessageId: string) => Promise<SessionHistoryRewindActionResult>;
  undoSessionHistoryRewind: (sessionId: string, rewindId: string) => Promise<SessionHistoryRewindActionResult>;
  /** W19：删掉一个编辑前的版本；当前对话不动，只更新回退状态（入口数字）。 */
  deleteSessionHistoryRewindArchive: (sessionId: string, rewindId: string) => Promise<SessionHistoryRewindResult<SessionHistoryRewindReadResult>>;
  truncateMessagesFromSession: (
    sessionId: string,
    messageId: string,
    options?: { prepareReplayUser?: boolean },
  ) => Promise<SessionHistoryTruncateResult>;
  cloneMessagesToBranch: (
    sourceSessionId: string,
    targetSession: NewSessionDraft,
    throughMessageId?: string,
    predictionCandidateId?: string,
  ) => Promise<SessionHistoryBranchResult>;
  loadOlderMessagesForSession: (sessionId: string) => Promise<LoadEarlierMessagesOutcome>;
  loadMessagesThroughTargetForSession: (
    sessionId: string,
    targetMessageId: string,
  ) => Promise<LoadEarlierMessagesOutcome>;
  /** 客户端结束指定或最近的生成投影；Host 仍拥有真正的停止生命周期。 */
  forceStopGeneration: (expected?: Readonly<{
    sessionId: string;
    messageId: string;
  }>) => void;

  // 视图
  setActiveView: (view: ActiveView, options?: ActiveViewUpdateOptions) => void;
  openChatPlanPanel: () => void;
  closeChatPlanPanel: () => void;
  toggleChatPlanPanel: () => void;
  setChatContextDrawerOpen: (open: boolean) => void;
  toggleChatContextDrawer: () => void;
  openWorkbenchSurface: (surface: WorkbenchSurface, options?: {
    anchor?: string;
    initializeTerminal?: boolean;
    replaceSurface?: WorkbenchSurface;
    editor?: boolean;
    independentWorkspace?: boolean;
    directPath?: boolean;
    fallbackWorkspace?: Workspace;
    extensionView?: ExtensionWorkbenchViewState;
    genUiView?: GenUiWorkbenchViewState;
    sessionId?: string | null;
    path?: string;
    workspacePath?: string;
    annotationId?: string;
    startLine?: number;
    endLine?: number;
    placement?: WorkbenchPanelPlacement;
  }) => void;
  closeWorkbenchSurface: (surface: WorkbenchSurface) => void;
  setWorkbenchPanelPlacement: (placement: WorkbenchPanelPlacement) => void;
  setWorkbenchPanelOpen: (open: boolean) => void;
  setWorkbenchPanelSession: (sessionId: string | null) => void;
  setWorkbenchPanelLedgerSession: (sessionId: string | null) => void;
  openLedgerDialog: (options?: {
    predictionRequestId?: string;
    scope?: LedgerDialogScope;
    collectionId?: string | null;
    sessionId?: string | null;
    primarySessionId?: string | null;
    sideSessionId?: string | null;
    primaryKindLabel?: string | null;
  }) => void;
  closeLedgerDialog: () => void;
  setLedgerDialogSession: (sessionId: string | null) => void;
  setWorkbenchPanelDockWidth: (width: number) => void;
  setWorkbenchPanelFloatingBounds: (bounds: WorkbenchPanelBounds) => void;
  setChatWorkspaceActiveAsset: (asset: Omit<ChatWorkspaceActiveAssetState, 'updatedAt'> | null) => void;

  // Plan
  setCurrentPlan: (plan: Plan | null) => void;
  setPlanWorksurfacePlan: (plan: Plan | null) => void;
  setPlanDocumentFocus: (focus: Omit<PlanDocumentFocusState, 'updatedAt'>) => void;
  clearPlanDocumentFocus: () => void;
  updatePlanFromServer: (payload: PlanUpdatePayload, owner?: PlanOperationOwner) => void;
  updatePlanWorksurfaceFromServer: (payload: PlanUpdatePayload) => void;
  updatePlanStepStatus: (
    stepId: string,
    status: PlanStep['status'],
  ) => void;
  /** 乐观添加步骤（本地立即生效），支持 parentStepId 创建子步骤 */
  addPlanStep: (title: string, parentStepId?: string) => void;
  /** 乐观删除步骤（级联删除子孙步骤） */
  removePlanStep: (stepId: string) => void;
  /** 乐观移动步骤（改变父级关系和/或排序） */
  movePlanStep: (stepId: string, newParentStepId: string | null, newIndex?: number) => void;
  /** 乐观编辑批注 */
  editAnnotation: (stepId: string, annotationId: string, content: string, priority: PlanAnnotation['priority']) => void;
  /** 乐观删除批注（级联删除回复） */
  deleteAnnotation: (stepId: string, annotationId: string) => void;
  setPlanList: (plans: PlanSummaryDto[]) => void;
  setPendingPlanApproval: (approval: PlanApprovalPayload | null) => void;

  // 互动澄清卡片
  setPendingUserQuestion: (q: WorkbenchState['pendingUserQuestion']) => void;
  enqueuePendingUserQuestion: (sessionId: string, q: ClarificationRequest) => void;
  removePendingUserQuestion: (sessionId: string, requestId: string) => void;
  // 记录一次定型的澄清结果（提交 / 跳过 / 关闭 / 不可用都走这里）。
  recordClarificationResult: (sessionId: string, record: ClarificationRecord) => void;

  // Context
  setContextFiles: (files: ContextFileDto[]) => void;
  setContextStats: (stats: DiffStatsDto) => void;


  // 模型
  setSelectedModel: (modelId: string) => void;
  setSelectedBackendType: (type: BackendType) => void;
  /** 选择一个模型（同时设置 backendType） */
  selectModel: (compositeId: string) => void;
  acceptHostModelSelection: (selection: import('@shared/contracts/providerManagement').ProviderModelSelection) => void;
  /** Main 接受当前会话偏好后再发布所选模型，并在失败后完成。 */
  selectModelAndWait: (
    compositeId: string,
  ) => Promise<'selected' | 'superseded' | 'unavailable'>;
  setAvailableModels: (models: ModelOption[]) => void;
  setModelCatalog: (models: ModelOption[]) => void;

  // 思维链
  setThinkingDisplayMode: (mode: ThinkingDisplayMode) => void;
  setThinkingTier: (tier: ThinkingTier) => void;

  // 附件
  addAttachment: (attachment: PendingAttachment) => void;
  removeAttachment: (id: string) => void;
  clearAttachments: () => void;

  // Toast
  addToast: (toast: Omit<Toast, 'id'>) => void;
  removeToast: (id: string) => void;

  // 侧栏
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;

  // 工作区
  setPreferredWorkspaceCollectionId: (id: string | null) => void;
  setCurrentWorkspace: (
    workspace: Workspace | null,
    options?: {
      /**
       * true persists the session workspace preference and work context;
       * false changes only the browsing surface; omitted preserves the legacy
       * work-context-only behavior.
       */
      persistSessionPreference?: boolean
    },
  ) => void;
  setSessionWorktree: (sessionId: string, workspace: Workspace | null) => void;
  setWorkspaces: (workspaces: Workspace[]) => void;
  addWorkspace: (workspace: Workspace) => void;
  setAvailableBranches: (branches: string[]) => void;
  updateCurrentBranch: (branch: string) => void;
  mergeCurrentWorkspaceGitStatus: (status: WorkspaceGitStatus) => void;
  mergeWorkspaceGitStatus: (workspaceId: string, status: WorkspaceGitStatus) => void;
  openFileInWorksurface: (
    path: string,
    source?: FilesWorksurfaceState['source'],
    focus?: Pick<FilesWorksurfaceState, 'startLine' | 'endLine'>,
  ) => void;
  openDiffInWorksurface: (
    path: string,
    source?: DiffWorksurfaceState['source'],
    focus?: Pick<SessionFocusState, 'startLine' | 'endLine'>,
  ) => void;
  setSessionFocus: (focus: Omit<SessionFocusState, 'updatedAt'>) => void;
  clearSessionFocus: () => void;
  setChatMessageFocus: (focus: Omit<ChatMessageFocusState, 'updatedAt'>) => void;
  clearChatMessageFocus: () => void;
  setUseWorktree: (use: boolean) => void;
  setExecEnvironment: (env: ExecEnvironment) => void;

  // Backend 状态
  setBackendStatus: (status: BackendStatusSnapshot) => void;

  // SQLite 持久化
  /** 启动时从 DB 加载会话列表 */
  hydrateSessionIndex: (options?: { preserveActiveView?: boolean; preservePlanState?: boolean }) => Promise<void>;
  /** 切换会话（保存当前 → 从 DB 加载目标） */
  switchSession: (
    sessionId: string,
    options?: { preserveActiveView?: boolean },
  ) => Promise<SessionSwitchOutcome>;

  // 全局
  reset: () => void;
}
