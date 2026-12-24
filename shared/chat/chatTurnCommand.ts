// SPDX-License-Identifier: MPL-2.0
import type { ChatSessionHistoryCommitPage, ChatSessionHistoryCommitSession } from './chatSessionHistoryCommit'
import type { ChatUserTurnDraft } from './chatUserTurnDraft'
import type { ProviderTurnOutcome } from '../providers/providerActivity'
import type {
  RuntimeTaskNotificationClaim,
  ToolSurfaceEntryContext,
} from './workbenchMessageProtocol'
import type { ConversationContextMetadata } from './conversationContext'
import {
  normalizeProviderStructuredToolsCapabilityProjection,
} from '../providers/modelCapabilities'
import type { ProviderStructuredToolsCapabilityProjection } from '../providers/providerStructuredToolsCapability'
import type {
  DirectModelBackendType,
  ExecutionBackendType,
} from '../providers/executionRoute'
import type { ProviderTurnFinishReason } from '../providers/providerTurnSettlementContract'
import {
  parseRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '../runtime/recoveryPolicy'
import type { ReasoningTier } from '../runtime/reasoningRuntime'
import type { ModelSpeedTier } from '../providers/openaiServiceTier'

export const CHAT_SEND_CHANNEL = 'chat:send' as const
export const CHAT_CONTINUE_CHANNEL = 'chat:continue' as const
export const CHAT_STOP_CHANNEL = 'chat:stop' as const
export const CHAT_RESPONSE_CHANNEL = 'chat:response' as const

/** Renderer intent for one new or already-admitted user turn. */
export interface RendererChatSendRequest {
  readonly content: string
  readonly userTurn?: ChatUserTurnDraft
  readonly rawUserContent?: string
  readonly requestId: string
  readonly userMessageId?: string
  readonly runtimeTaskNotificationClaim?: RuntimeTaskNotificationClaim
  readonly sessionId: string
  readonly backendType: DirectModelBackendType
  readonly apiProvider?: string
  /** Requested tools are an intent hint; Main remains the permission and capability owner. */
  readonly allowedTools?: readonly string[]
  readonly toolSurfaceContext?: ToolSurfaceEntryContext
  readonly model?: string
  readonly modelLabel?: string
  readonly providerLabel?: string
  /** Omit to inherit this session's preference or use the model default. */
  readonly thinkingTier?: ReasoningTier
  readonly speedTier?: ModelSpeedTier
  readonly mcpRequest?: import('../extensions/composerMcp').ComposerMcpTurnRequest
  readonly astra?: import('../providers/openaiAstra').AstraTurnOptions
  readonly emitResponses?: boolean
  readonly capturedContext?: ConversationContextMetadata
}

export type RendererChatCommandResult = Readonly<{
  ok?: boolean
  assistantResponseText?: string
  completed?: boolean
  /** Terminal lifecycle can still carry an unfinished Provider sampling. */
  outcome?: ProviderTurnOutcome
  errorCode?: string
  errorMessage?: string
  recoveryPolicy?: RuntimeRecoveryPolicy
  modelCapability?: ProviderStructuredToolsCapabilityProjection
}>

/** Host-selected route labels attached to every streamed response projection. */
export interface RendererChatResponseRouting {
  readonly backendType?: ExecutionBackendType | null
  readonly model?: string
  readonly modelLabel?: string
  readonly providerLabel?: string
  readonly messageId?: string
  readonly continuationMessageId?: string
  readonly requestId?: string
  readonly userMessageId?: string
}

interface RendererChatResponseBase extends RendererChatResponseRouting {
  readonly sessionId: string
  readonly timestamp?: number
}

export interface RendererChatResponseChunkEvent extends RendererChatResponseBase {
  readonly type: 'response'
  readonly content: string
  readonly thinking?: string
  readonly isComplete: boolean
  readonly finishReason?: ProviderTurnFinishReason
  readonly agent?: string
}

export interface RendererChatErrorEvent extends RendererChatResponseBase {
  readonly type: 'error'
  readonly code: string
  readonly message: string
  readonly recoveryPolicy?: RuntimeRecoveryPolicy
  readonly modelCapability?: ProviderStructuredToolsCapabilityProjection
}

/** The only payload accepted by the Renderer chat-response IPC listener. */
export type RendererChatResponseEvent =
  | RendererChatResponseChunkEvent
  | RendererChatErrorEvent

const CHAT_RESPONSE_FINISH_REASONS = new Set<ProviderTurnFinishReason>([
  'stop',
  'tool_calls',
  'length',
  'end_turn_false',
  'cancelled',
  'error',
  'unknown',
])

const CHAT_RESPONSE_BACKENDS = new Set<ExecutionBackendType>([
  'native_agent',
  'claude_code',
  'codex',
  'grok_build',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function hasValidOptionalString(record: Record<string, unknown>, key: string): boolean {
  return !hasOwn(record, key) || record[key] === undefined || typeof record[key] === 'string'
}

function projectRendererChatResponseBase(
  record: Record<string, unknown>,
): RendererChatResponseBase | null {
  if (typeof record.sessionId !== 'string' || !record.sessionId.trim()) return null
  for (const key of [
    'requestId',
    'userMessageId',
    'model',
    'modelLabel',
    'providerLabel',
    'messageId',
    'continuationMessageId',
  ]) {
    if (!hasValidOptionalString(record, key)) return null
  }
  if (
    record.backendType !== undefined
    && record.backendType !== null
    && !CHAT_RESPONSE_BACKENDS.has(record.backendType as ExecutionBackendType)
  ) {
    return null
  }
  if (
    record.timestamp !== undefined
    && (typeof record.timestamp !== 'number' || !Number.isFinite(record.timestamp))
  ) {
    return null
  }
  return {
    sessionId: record.sessionId,
    ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
    ...(typeof record.userMessageId === 'string' ? { userMessageId: record.userMessageId } : {}),
    ...(record.backendType !== undefined
      ? { backendType: record.backendType as ExecutionBackendType | null }
      : {}),
    ...(typeof record.model === 'string' ? { model: record.model } : {}),
    ...(typeof record.modelLabel === 'string' ? { modelLabel: record.modelLabel } : {}),
    ...(typeof record.providerLabel === 'string' ? { providerLabel: record.providerLabel } : {}),
    ...(typeof record.messageId === 'string' ? { messageId: record.messageId } : {}),
    ...(typeof record.continuationMessageId === 'string'
      ? { continuationMessageId: record.continuationMessageId }
      : {}),
    ...(typeof record.timestamp === 'number' ? { timestamp: record.timestamp } : {}),
  }
}

/** Runtime admission and projection for the Main-to-Renderer chat stream. */
export function parseRendererChatResponseEvent(raw: unknown): RendererChatResponseEvent | null {
  if (!isRecord(raw)) return null
  const base = projectRendererChatResponseBase(raw)
  if (!base) return null

  if (raw.type === 'response') {
    if (
      typeof raw.content !== 'string'
      || typeof raw.isComplete !== 'boolean'
      || !hasValidOptionalString(raw, 'thinking')
      || !hasValidOptionalString(raw, 'agent')
      || (
        raw.finishReason !== undefined
        && !CHAT_RESPONSE_FINISH_REASONS.has(raw.finishReason as ProviderTurnFinishReason)
      )
    ) {
      return null
    }
    return {
      ...base,
      type: 'response',
      content: raw.content,
      ...(typeof raw.thinking === 'string' ? { thinking: raw.thinking } : {}),
      isComplete: raw.isComplete,
      ...(raw.finishReason !== undefined
        ? { finishReason: raw.finishReason as ProviderTurnFinishReason }
        : {}),
      ...(typeof raw.agent === 'string' ? { agent: raw.agent } : {}),
    }
  }

  if (raw.type !== 'error' || typeof raw.code !== 'string' || typeof raw.message !== 'string') {
    return null
  }
  const recoveryPolicy = raw.recoveryPolicy !== undefined
    ? parseRuntimeRecoveryPolicy(raw.recoveryPolicy)
    : undefined
  if (raw.recoveryPolicy !== undefined && !recoveryPolicy) return null
  const modelCapability = raw.modelCapability !== undefined
    ? normalizeProviderStructuredToolsCapabilityProjection(raw.modelCapability)
    : undefined
  if (raw.modelCapability !== undefined && !modelCapability) return null
  return {
    ...base,
    type: 'error',
    code: raw.code,
    message: raw.message,
    ...(recoveryPolicy ? { recoveryPolicy } : {}),
    ...(modelCapability ? { modelCapability } : {}),
  }
}

export interface RendererChatContinueRequest {
  readonly sessionId: string
  readonly continuationMessageId: string
  /** Apply the composer's choice only if Main resumes this exact route. */
  readonly speedSelection?: Readonly<{ provider: string; model: string; tier: ModelSpeedTier }>
  readonly waitFor?: 'admission'
  readonly continuationReason?: 'length' | 'user_stopped' | 'error_recover' | 'manual'
  readonly continuationMode?: 'append' | 'new_assistant_message'
}

/** The existing stop channel uses an optional session id; undefined means all sessions. */
export type RendererChatStopRequest = string | undefined

export interface RendererChatStopHistoryMutation {
  readonly sessionId: string
  readonly messageCount: number
  readonly historyRevision: number
  readonly messagePage: ChatSessionHistoryCommitPage
  readonly session: ChatSessionHistoryCommitSession
}

export interface RendererChatStopResult {
  readonly ok: true
  readonly historyMutations: readonly RendererChatStopHistoryMutation[]
}
