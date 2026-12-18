// SPDX-License-Identifier: MPL-2.0
import { readProviderModelSelection } from '../contracts/providerManagement'
import { isProviderRequestProgress } from '../providers/providerRecovery'
/**
 * TypeScript 类型定义 — 对齐当前工作台桥接消息协议
 *
 * 所有 JSON 字段名与桥接协议保持一致 (camelCase)。
 */

import type {
  PlanStepDto,
  PlanAnnotation,
  PlanStep,
} from '../plans/planProtocol'
import type { AgentConfigSummary } from '../agents/agentProfileProtocol'

import type { ResolvedAgentAssetAssemblySnapshot } from '../assets/assetContracts'
import type {
  PlanApprovalResponsePayload,
  PlanCreatePayload,
  PlanListRequestPayload,
  PlanManagePayload,
  PlanStepEditPayload,
  PlanStepMovePayload,
  SessionArchiveReason,
} from './workbenchProtocol'
import type { ClarificationStatus } from '../tools/clarification'
import type { RuntimePromptImage } from '../runtime/context/runtimePromptImage'
import type {
  SessionWorkContext,
  VerificationRef,
  WorkArtifactRef,
  WriteBackCandidate,
} from '../workspace/workContext'
import type {
  ConversationContextMetadata,
  ConversationObjectRef,
} from './conversationContext'
import type { ProviderMessageMetadata } from '../providers/messageMetadata'
import type { ProviderTurnFinishReason } from '../providers/providerTurnSettlementContract'
import type { ExecutionBackendType } from '../providers/executionRoute'
import type { ProviderToolCallReference } from '../providers/providerToolCallReferenceContract'
import type { ToolExecutionProvenance } from '../tools/toolExecutionProvenance'
import type { ChatAttachmentSource } from './chatAttachmentSource'
import type { ChatStoredFile } from './chatStoredFile'
import type { ProviderActivity } from '../providers/providerActivity'
import type { RendererToolResultLocator } from './rendererToolResultReadback'

export type ActiveBackendType = ExecutionBackendType
export type PersistedBackendType = ActiveBackendType

// ---------------------------------------------------------------------------
// 基础协议
// ---------------------------------------------------------------------------

/** Legacy 双向协议的 type 超集，也是 Preload 运行时信封校验的唯一清单。 */
export const MESSAGE_TYPES = [
  'welcome',
  'register',
  'register_ack',
  'response',
  'error',
  'session_index_update',
  'tool_call',
  'tool_call_delta',
  'tool_progress',
  'provider_activity',
  'tool_result',
  'message_metadata',
  'manual_compaction_activity',
  'user_message_metadata',
  'clarification_request',
  'clarification_response',
  'clarification_request_resolved',
  'runtime_capability_execution',
  'runtime_task_notification',
  'runtime_command_task_update',
  'provider_neutral_command_task_update',
  'runtime_checkpoint_update',
  'stream_start',
  'attempt_started',
  'attempt_progress',
  'attempt_reset',
  'stream_chunk',
  'stream_end',
  'plan_update',
  'plan_approval',
  'plan_approval_response',
  'plan_manage',
  'plan_manage_result',
  'plan_step_edit',
  'plan_step_move',
  'plan_create',
  'plan_list_request',
  'plan_list',
  'trash_list_request',
  'trash_list',
  'trash_restore',
  'trash_delete_permanent',
  'trash_mutation_result',
  'context_update',
  'diff_request',
  'diff_response',
  'state_update',
  'ui_action',
  'config_ack',
  'execute_backend',
  'backend_result',
  'backend_status_request',
  'backend_status',
  'preset_list_request',
  'preset_list',
  'preset_switch',
  'preset_switch_ack',
  'claude_code_status',
  'codex_status',
  'grok_build_status',
  'claude_code_login_result',
  'codex_login_result',
  'grok_build_login_result',
  'search_engine_list_request',
  'search_engine_list',
  'switch_search_engine',
  'switch_search_engine_ack',
  'workspace_list',
  'models_update',
  'session_history_commit',
] as const

export type MessageType = (typeof MESSAGE_TYPES)[number]
const MESSAGE_TYPE_SET: ReadonlySet<string> = new Set(MESSAGE_TYPES)

/** 所有 WebSocket 消息的基类 */
export interface ProtocolMessage {
  type: MessageType;
  payload?: unknown;
  sessionId?: string;
  timestamp?: number;
}

export type SamplingAttemptSignal = Readonly<{ modelTurn: number; attempt: number; requestId?: string }> & (
  | { type: 'attempt_started' }
  | { type: 'attempt_reset'; reason: 'transient_retry' | 'context_overflow_compaction' }
)

/** Main-owned observation; never a client tool invocation. */
export interface ProviderActivityPayload extends ProtocolMessage {
  type: 'provider_activity'
  providerActivity: ProviderActivity
  messageId?: string
  continuationMessageId?: string
}

export function parseProtocolMessageEnvelope(value: unknown): ProtocolMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.type !== 'string' || !MESSAGE_TYPE_SET.has(record.type)) return null
  if (record.sessionId !== undefined && typeof record.sessionId !== 'string') return null
  if (
    record.timestamp !== undefined
    && (typeof record.timestamp !== 'number' || !Number.isFinite(record.timestamp))
  ) return null
  if (record.type === 'manual_compaction_activity' && (typeof record.sessionId !== 'string' || !record.sessionId.trim() || typeof record.payload !== 'boolean')) return null
  if (record.type === 'attempt_progress') {
    if (!isProviderRequestProgress(record.progress) || typeof record.sessionId !== 'string' || !record.sessionId.trim()
        || !(typeof record.messageId === 'string' && record.messageId.trim()
          || typeof record.continuationMessageId === 'string' && record.continuationMessageId.trim())) return null
  }
  if (record.type === 'attempt_reset' || record.type === 'attempt_started') {
    if (!Number.isSafeInteger(record.modelTurn) || Number(record.modelTurn) < 1
        || record.requestId !== undefined && (typeof record.requestId !== 'string' || !record.requestId.trim())
        || !Number.isSafeInteger(record.attempt) || Number(record.attempt) < 1
        || typeof record.sessionId !== 'string' || !record.sessionId.trim()
        || !(typeof record.messageId === 'string' && record.messageId.trim()
          || typeof record.continuationMessageId === 'string' && record.continuationMessageId.trim())
        || record.type === 'attempt_reset' && !['transient_retry', 'context_overflow_compaction'].includes(String(record.reason))) return null
  }
  return record as unknown as ProtocolMessage
}

type WorkbenchCommand<Type extends MessageType, Fields extends object> =
  & ProtocolMessage
  & Readonly<{ type: Type }>
  & Fields

/** Renderer-to-Main commands still routed through the legacy message dispatcher. */
export type WorkbenchCommandMessage =
  | WorkbenchCommand<'plan_create', PlanCreatePayload>
  | WorkbenchCommand<'plan_list_request', PlanListRequestPayload>
  | WorkbenchCommand<'plan_manage', PlanManagePayload>
  | WorkbenchCommand<'plan_step_edit', PlanStepEditPayload>
  | WorkbenchCommand<'plan_step_move', PlanStepMovePayload>
  | WorkbenchCommand<'plan_approval_response', PlanApprovalResponsePayload>
  | WorkbenchCommand<'clarification_response', Readonly<{
      request_id: string
      status: ClarificationStatus
      answers?: Record<string, { optionIds?: string[]; otherText?: string }>
    }>>

export interface UiActionPayload extends ProtocolMessage {
  type: 'ui_action';
  action: 'open_plan_panel' | 'close_plan_panel' | 'open_plan_view';
}

// ---------------------------------------------------------------------------
// 连接 & 注册
// ---------------------------------------------------------------------------

export interface WelcomePayload {
  version: string;
}

export interface RegisterPayload {
  clientId: string;
  availableTools: string[];
}

export interface RegisterAckPayload {
  success: boolean;
  message: string;
}

// ---------------------------------------------------------------------------
// Chat 消息
// ---------------------------------------------------------------------------

export type ProviderHistorySegment =
  | { type: 'text'; content: string }
  | { type: 'tool'; toolCallId: string; providerToolCallRef?: ProviderToolCallReference }
  | { type: 'provider_activity'; activityId: string }

export interface HistoryMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  /** Main-validated Provider-neutral image inputs, ordered after text content. */
  images?: RuntimePromptImage[];
  toolCalls?: ToolCall[];
  /** Bounded provider-visible ordering needed to replay aggregated tool loops. */
  segments?: ProviderHistorySegment[];
}

export interface ChatAttachment {
  type: 'image' | 'file';
  name: string;
  imageReadbackDigest?: string;
  content?: string; // base64
  storedFile?: ChatStoredFile;
  mimeType?: string;
  source?: ChatAttachmentSource;
  annotationIds?: readonly string[];
  /** data URL 预览（仅前端本地使用，不传给桥接层） */
  preview?: string;
}

/** Alias for public API compatibility */
export type Attachment = ChatAttachment;

export interface ToolSurfaceEntryContext {
  planMode?: boolean;
}

export interface RuntimeTaskNotificationClaim {
  notificationId: string;
  sessionId: string;
  workspacePath: string;
}

export interface ResponsePayload {
  content: string;
  thinking?: string;
  isComplete: boolean;
  finishReason?: ProviderTurnFinishReason;
  agent?: string;
  backendType?: ActiveBackendType | null;
  model?: string;
  modelLabel?: string;
  providerLabel?: string;
  continuationMessageId?: string;
}

export interface ErrorPayload {
  code: string;
  message: string;
  details?: string;
}

// ---------------------------------------------------------------------------
// UI 级别的 ChatMessage (前端展示用)
// ---------------------------------------------------------------------------

/**
 * 内容片段 — 记录文本和工具调用的时序顺序
 *
 * 流式过程中，文本 chunk 和工具调用交替到达。
 * segments 数组按到达顺序记录，渲染时按此顺序交错显示。
 */
export interface ReasoningSummaryFold {
  id?: string;
  title?: string;
  summary?: string;
  decisionBasis?: string[];
  assumptions?: string[];
  risks?: string[];
  nextSteps?: string[];
  evidence?: string[];
  refs?: string[];
  source?: string;
  createdAt?: string;
}

export interface ContextCompactionFold {
  id?: string;
  segmentId?: string;
  title?: string;
  summary?: string;
  retained?: string[];
  omitted?: string[];
  recoveryPoints?: string[];
  decisions?: string[];
  risks?: string[];
  nextSteps?: string[];
  files?: string[];
  refs?: string[];
  channel?: string;
  trigger?: string;
  createdAt?: string;
  sourceMessageCount?: number;
  sourceProjection?: 'tool_results';
  retainedMessageCount?: number;
  sourceTokens?: number;
  summaryTokens?: number;
  replacementTokens?: number;
  savedTokens?: number;
  durationMs?: number;
}

export type ContentSegment =
  | { type: 'provider_activity'; activityId: string }
  | { type: 'text'; content: string }
  | { type: 'tool'; toolCallId: string; providerToolCallRef?: ProviderToolCallReference }
  | { type: 'runtime-capability'; itemId: string }
  | { type: 'reasoning-summary'; fold: ReasoningSummaryFold }
  | { type: 'context-compaction'; fold: ContextCompactionFold }
  | { type: 'thinking'; content: string };

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  /** Main-owned immutable ordering position, present on SQLite-hydrated rows. */
  historySequence?: number;
  backendType?: PersistedBackendType | null;
  modelId?: string;
  modelLabel?: string;
  providerLabel?: string;
  toolCalls?: ToolCall[];
  agentId?: string;
  agentName?: string;
  isComplete?: boolean;
  /** Provider structured thinking content, when exposed by a typed bridge chunk. */
  thinking?: string;
  /** 扩展元数据 — 排队标记等 */
  meta?: Record<string, unknown>;
  /** 发送这条消息时由工作台捕获的结构化现场快照。 */
  capturedContext?: ConversationContextMetadata;
  /** 用户显式追加的对象引用，例如 @文档 / @章节；它们叠加在 capturedContext 上，不替换现场。 */
  explicitRefs?: ConversationObjectRef[];
  /** 附件（图片/文件） */
  attachments?: ChatAttachment[];
  /** Main-only validated Provider projection; renderer persistence keeps attachments instead. */
  images?: RuntimePromptImage[];
  /**
   * 时序内容片段 — 记录文本和工具调用的交错顺序
   * 存在时渲染器使用此字段按时序显示，不存在时回退到 content + toolCalls 分离显示
   */
  segments?: ContentSegment[];
}

// ---------------------------------------------------------------------------
// 工具调用
// ---------------------------------------------------------------------------

export interface ToolCall {
  id: string;
  /** Host-generated program child; never Provider replay authority. */
  parentCallId?: string;
  name: string;
  /** null marks invalid raw arguments retained in argumentsJson. */
  arguments: Record<string, unknown> | null;
  argumentsJson?: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  /** Core 路由的 Renderer 展示投影；权威模型历史由 Core transcript 持有。 */
  result?: string;
  /** History pages may preview a large saved result and defer its text. */
  resultReadback?: RendererToolResultLocator;
  /**
   * 只给界面看的附带数据（JSON 字符串），与 result 并排、绝不并进 result。
   * 图标等富展示数据独立于工具文本，不进入 Core 的模型 content。
   * 形状与读取见 shared/runtime/readback/toolCallDisplay。
   */
  displayJson?: string;
  providerToolCallRef?: ProviderToolCallReference;
  executionProvenance?: ToolExecutionProvenance;
  providerName?: string;
}

export interface ToolCallPayload {
  displayJson?: string;
  callId: string;
  parentCallId?: string;
  toolName: string;
  arguments: Record<string, unknown> | null;
  argumentsJson?: string;
  providerToolCallRef?: ProviderToolCallReference;
  executionProvenance?: ToolExecutionProvenance;
  providerName?: string;
}

/** Display-only argument fragments; this event never authorizes tool execution. */
export interface ToolCallDeltaPayload {
  displayJson?: string;
  callId: string;
  toolName?: string;
  argumentsDelta: string;
  providerToolCallRef?: ProviderToolCallReference;
}

export interface ToolProgressPayload {
  callId: string
  progress: import('../tools/toolCallProgress').ToolCallProgress
  providerToolCallRef?: ProviderToolCallReference
}

export interface ToolResultPayload {
  callId: string;
  parentCallId?: string;
  success: boolean;
  result?: unknown;
  resultJson?: string;
  resultReadback?: RendererToolResultLocator;
  /** 只给界面看的附带数据；不进模型载荷。 */
  displayJson?: string;
  error?: string;
  providerToolCallRef?: ProviderToolCallReference;
  executionProvenance?: ToolExecutionProvenance;
  providerName?: string;
}

export interface MessageMetadataPayload {
  meta: ProviderMessageMetadata;
  /** UI-only metadata projection; it must not rewrite canonical message history. */
  projectionOnly?: boolean;
  isComplete?: boolean;
  agent?: string;
  backendType?: ActiveBackendType | null;
  model?: string;
  modelLabel?: string;
  providerLabel?: string;
  messageId?: string;
  continuationMessageId?: string;
}

export interface UserMessageMetadataPayload {
  sessionId?: string;
  messageId: string;
  meta: {
    modelContent?: string;
  };
}

// ---------------------------------------------------------------------------
// Context & Diff
// ---------------------------------------------------------------------------

export interface ContextFileDto {
  filePath: string;
  state: 'read' | 'modified' | 'created' | 'deleted';
  linesAdded: number;
  linesDeleted: number;
  hasFullDiff: boolean;
}

export interface DiffStatsDto {
  linesAdded: number;
  linesDeleted: number;
  filesChanged: number;
}

export interface ContextUpdatePayload {
  files: ContextFileDto[];
  totalStats: DiffStatsDto;
}

export interface DiffRequestPayload {
  filePath: string;
}

export interface DiffResponsePayload {
  filePath: string;
  oldContent?: string;
  newContent?: string;
  language?: string;
}

// ---------------------------------------------------------------------------
// Config & Preset
// ---------------------------------------------------------------------------

export interface ConfigAckPayload {
  success: boolean;
  message: string;
  /** Main-owned signal that provider/CLI model discovery inputs changed. */
  modelCatalogInvalidated?: boolean;
  modelSelection?: import('../contracts/providerManagement').ProviderModelSelection;
}

export function parseConfigAckPayload(value: unknown): ConfigAckPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.success !== 'boolean' || typeof record.message !== 'string') return null
  if (
    record.modelCatalogInvalidated !== undefined
    && typeof record.modelCatalogInvalidated !== 'boolean'
  ) return null
  return {
    success: record.success,
    message: record.message,
    ...(readProviderModelSelection(record.modelSelection) ? { modelSelection: readProviderModelSelection(record.modelSelection) } : {}),
    ...(typeof record.modelCatalogInvalidated === 'boolean'
      ? { modelCatalogInvalidated: record.modelCatalogInvalidated }
      : {}),
  }
}

export interface PresetInfo {
  id: string;
  name: string;
  description: string;
  source: string;
  temperature?: number;
  maxTokens?: number;
  hasThinking: boolean;
  hasWebSearch: boolean;
}

export interface PresetListPayload {
  presets: PresetInfo[];
  activePresetId: string;
}

export interface PresetSwitchPayload {
  presetId: string;
}

export interface PresetSwitchAckPayload {
  success: boolean;
  presetId: string;
  message: string;
}


// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

export interface BackendInfo {
  name: string;
  isAvailable: boolean;
  supportsMultiFile: boolean;
  supportsVision: boolean;
  supportsTerminal: boolean;
  maxConcurrentTasks: number;
}

export interface BackendStatusPayload {
  totalCount: number;
  availableCount: number;
  defaultBackend: string;
  backends: BackendInfo[];
}

export interface ExecuteBackendPayload {
  requestId: string;
  backendType: string;
  task: string;
  workingDirectory?: string;
  systemPrompt?: string;
  config?: Record<string, unknown>;
}

export interface BackendResultPayload {
  requestId: string;
  success: boolean;
  result?: string;
  error?: string;
  durationMs: number;
  backendUsed?: string;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export interface SessionInfo {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  lastMessageAt?: number | null;
  messageCount: number;
  archivedAt?: number;
  pinned?: boolean;
  archiveReason?: SessionArchiveReason;
  archiveExcluded?: boolean;
  agentId?: string;
  sdkSessionId?: string;
  parentSessionId?: string | null;
  dependsOn?: string[];
  status?: 'active' | 'paused' | 'completed' | 'standby';
  backendType?: PersistedBackendType | null;
  model?: string;
  taskDescription?: string;
  summary?: string;
  agentConfig?: AgentConfigSummary;
  workContext?: SessionWorkContext;
  /** Compact index discriminator; full legacy metadata is loaded only for the selected session. */
  sessionKind?: 'conversation' | 'local_tool' | 'selection_ai' | 'ephemeral' | 'local_temporary' | 'agent_task' | 'secretary';
  /** Renderer-safe workspace grouping path projected without retaining the full metadata document. */
  workspacePath?: string;
  /** Main metadata projection used to group conversations by their selected collection. */
  workspaceCollectionId?: string;
  /** Main metadata projection used to route and isolate host-rendered plugin assistant conversations. */
  extensionAssistantApp?: import('../extensions/extensionAssistantApp').ExtensionAssistantAppSelection;
  /** First-class projection of an unfinalized empty draft token so metadata compaction never loses cleanup authority. */
  provisionalDraft?: import('./provisionalSessionLifecycle').ProvisionalSessionMetadata;
  metadata?: Record<string, unknown> | null;
}

export const SESSION_INDEX_LIST_CHANNEL = 'session:index:list' as const

export interface SessionIndexUpdatePayload extends ProtocolMessage {
  type: 'session_index_update';
  reason?: string;
  sessions: SessionInfo[];
  changedSessionIds?: string[];
  /** False when only session metadata changed and transcript paging must stay idle. */
  messagesChanged?: boolean;
}

// ---------------------------------------------------------------------------
// Connection Status
// ---------------------------------------------------------------------------

export type ConnectionStatus = 'connected' | 'disconnected' | 'connecting';

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export type ActiveView = 'chat' | 'plan' | 'documents' | 'diff' | 'files' | 'runtime' | 'agent' | 'settings' | 'plugins' | 'trash';
