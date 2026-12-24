// SPDX-License-Identifier: MPL-2.0
import type { OpenAIResponsesUsage } from '@hongbaoshu/ai'
import type {
  CustomTool,
  ResponseCreateParamsStreaming,
  ResponseInputItem,
  ResponseOutputItem,
  ResponseStreamEvent,
  WebSearchTool,
} from 'openai/resources/responses/responses'
import type {
  ProviderToolDefinition,
  ProviderToolTranscriptEntry,
  ProviderToolTurn,
} from '@shared/providers/providerToolProtocol'
import type { RuntimePromptImage } from '@shared/runtime/context/runtimePromptImage'
import type { WebSource } from '@shared/runtime/readback/webSources'
import type { HarnessModelEvent } from '@hongbaoshu/harness-core'

export type OpenAIResponsesRequestBody = {
  [Key in keyof ResponseCreateParamsStreaming]: ResponseCreateParamsStreaming[Key]
}

export type OpenAIResponsesInputItem = ResponseInputItem
export type ResponsesSteeringObservation = Extract<HarnessModelEvent, { type: 'steering' }>
export type OpenAIResponsesStreamEvent = ResponseStreamEvent
  | (Omit<ResponsesSteeringObservation, 'type'> & { readonly type: 'hbs.steering' })
  | { readonly type: 'hbs.continuation' }
  | { readonly type: 'safety_buffering' }
  | { readonly type: 'response.metadata'; readonly metadata?: unknown; readonly headers?: unknown }

export interface OpenAIResponsesMessageHistoryEntry {
  readonly kind: 'message'
  readonly role: 'system' | 'user' | 'assistant'
  readonly content: string
  readonly images?: readonly RuntimePromptImage[]
}

export interface OpenAIResponsesTranscriptHistoryEntry {
  readonly kind: 'provider_transcript'
  readonly entry: Readonly<ProviderToolTranscriptEntry>
}

/** Main-owned, already JSON-validated native Responses item for exact replay. */
export interface OpenAIResponsesInputHistoryEntry {
  readonly kind: 'responses_input'
  readonly item: Readonly<ResponseInputItem>
}

/**
 * Ordered, stateless conversation input for one Responses request. Tool calls
 * and their outputs must retain their original position in this sequence.
 */
export type OpenAIResponsesHistoryEntry =
  | OpenAIResponsesMessageHistoryEntry
  | OpenAIResponsesTranscriptHistoryEntry
  | OpenAIResponsesInputHistoryEntry

/**
 * Provider-executed tool entries lowered beside function tools into the same
 * wire `tools` array. Their `type` occupies the tool namespace, so a function
 * tool with that name cannot be declared in the same request.
 */
export type OpenAIResponsesHostedTool = WebSearchTool | { readonly type: 'deepseek_web_search' }

export type OpenAIResponsesToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { readonly type: 'function'; readonly name: string }
  | { readonly type: 'custom'; readonly name: string }

export type OpenAIResponsesReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

export type OpenAIResponsesReasoningSummary =
  | 'auto'
  | 'concise'
  | 'detailed'

/** Provider-wire JSON Schema format, independent of any HBS product owner. */
export interface OpenAIResponsesFinalOutputJsonSchema {
  readonly name: string
  readonly strict: true
  readonly schema: Readonly<Record<string, unknown>>
}

export interface BuildOpenAIResponsesRequestOptions {
  readonly model: string
  /** Stable per HBS session, not per request or per model turn. */
  readonly promptCacheKey: string
  readonly history: readonly Readonly<OpenAIResponsesHistoryEntry>[]
  readonly tools?: readonly Readonly<ProviderToolDefinition>[]
  /** Optional wire overrides that lower selected tools as Responses `custom` freeform tools in place. */
  readonly customTools?: Readonly<Record<string, Readonly<CustomTool>>>
  readonly hostedTools?: readonly Readonly<OpenAIResponsesHostedTool>[]
  readonly instructions?: string
  readonly finalOutputJsonSchema?: Readonly<OpenAIResponsesFinalOutputJsonSchema>
  readonly toolChoice?: OpenAIResponsesToolChoice
  readonly parallelToolCalls?: boolean
  readonly maxOutputTokens?: number
  readonly temperature?: number
  readonly topP?: number
  readonly includeEncryptedReasoning?: boolean
  /** Asks for `web_search_call.action.sources`; only endpoints that document it should set this. */
  readonly includeHostedToolSources?: boolean
  readonly reasoning?: {
    readonly effort?: OpenAIResponsesReasoningEffort
    readonly summary?: OpenAIResponsesReasoningSummary
  }
}

export type { OpenAIResponsesUsage } from '@hongbaoshu/ai'

export interface OpenAIResponsesHostedActivity {
  readonly statusEvidence?: Readonly<{ lifecycle?: string; item?: string; terminal?: string }>
  readonly id: string
  readonly nativeId?: string
  readonly outputIndex: number
  readonly status: 'running' | 'completed' | 'failed'
  readonly rawStatus?: string
  readonly action?: string
  readonly query?: string
  readonly sources?: readonly { readonly url: string; readonly title?: string }[]
  readonly error?: { readonly code?: string; readonly message?: string }
}

export interface OpenAIResponsesProtocolError {
  readonly code?: string
  readonly message: string
  readonly param?: string
}

export type OpenAIResponsesProjectionEvent =
  | ResponsesSteeringObservation
  | { readonly type: 'safety_buffering' }
  | { readonly type: 'continuation_pending' }
  | {
      readonly type: 'hosted_activity'
      readonly activity: Readonly<OpenAIResponsesHostedActivity>
    }
  | {
      readonly type: 'response_started'
      readonly responseId: string
    }
  | {
      readonly type: 'text_delta'
      readonly delta: string
    }
  | {
      readonly type: 'reasoning_delta'
      readonly delta: string
    }
  | {
      readonly type: 'function_call_start'
      readonly itemId: string
      readonly callId: string
      readonly name: string
    }
  | {
      readonly type: 'function_call_arguments_delta'
      readonly itemId: string
      readonly callId?: string
      readonly name?: string
      readonly delta: string
    }
  | {
      readonly type: 'function_call_done'
      readonly itemId: string
      readonly callId: string
      readonly name: string
      readonly argumentsJson: string
    }
  | {
      readonly type: 'usage'
      readonly usage: Readonly<OpenAIResponsesUsage>
    }
  | {
      readonly type: 'error'
      readonly error: Readonly<OpenAIResponsesProtocolError>
    }
  | {
      readonly type: 'response_terminal'
      readonly status: 'completed' | 'incomplete' | 'failed'
      readonly responseId?: string
    }

export interface OpenAIResponsesProviderTurn extends ProviderToolTurn {
  readonly steered?: boolean
  readonly endTurn?: boolean
  readonly responseId?: string
  readonly usage?: Readonly<OpenAIResponsesUsage>
  readonly error?: Readonly<OpenAIResponsesProtocolError>
  /** Exact, bounded JSON clone of the terminal response.output array. */
  readonly outputItems: readonly Readonly<ResponseOutputItem>[]
  readonly hostedActivities: readonly Readonly<OpenAIResponsesHostedActivity>[]
  /** Native top-level completed can still leave a server operation unfinished. */
  readonly hostedActivitiesIncomplete: boolean
  readonly visitedSources: readonly WebSource[]
  /** True only when a done or terminal payload independently matched retained content. */
  readonly terminalContentVerified: boolean
  /** Provider refusal content is valid display output but never a structured final value. */
  readonly refusalObserved: boolean
  readonly terminalStatus: 'completed' | 'incomplete' | 'failed' | 'cancelled' | 'early_eof'
  readonly incompleteReason?: string
  readonly protocolValid: boolean
}

export interface OpenAIResponsesTurnAssemblerOptions {
  /** An interrupted subscription snapshot can include unconfirmed, statusless tool drafts. */
  readonly requireInterruptedToolCompletion?: boolean
  /** Some subscription models leave final argument fields empty after streaming their value. */
  readonly legacyCodexResponse?: Readonly<{ exposeReasoning: boolean }>
  /** Only models with explicitly visible reasoning may expose terminal-only reasoning_text. */
  readonly terminalReasoning?: 'content' | 'ark'
  readonly maxContentChars?: number | null
  readonly maxReasoningChars?: number | null
  readonly maxToolCallIdChars?: number | null
  readonly maxToolArgumentsChars?: number | null
  readonly maxOutputItems?: number | null
  readonly maxOutputItemsJsonDepth?: number | null
  readonly maxOutputItemsJsonNodes?: number | null
  readonly maxOutputItemsJsonBytes?: number | null
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isTopLevelSafetyBufferingPayload(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const payload = value as Record<string, unknown>
  if (!isStringArray(payload.use_cases) || !isStringArray(payload.reasons)) return false
  if (payload.retry_model !== undefined && payload.retry_model !== null && typeof payload.retry_model !== 'string') {
    return false
  }
  return true
}

export function isResponsesBufferingFrame(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('type' in value)) return false
  const frame = value as Record<string, unknown>
  if (frame.type === 'safety_buffering') return true
  if (Object.hasOwn(frame, 'safety_buffering') && frame.safety_buffering !== undefined) {
    return isTopLevelSafetyBufferingPayload(frame.safety_buffering)
  }
  return (frame.type === 'response.metadata' || frame.type === 'codex.response.metadata')
    && !!frame.metadata && typeof frame.metadata === 'object' && !Array.isArray(frame.metadata)
    && (frame.metadata as Record<string, unknown>).type === 'safety_buffering'
}

/** Client function and apply_patch custom calls are drafts. Other native tool items may already have executed remotely. */
export function isResponsesRemoteExecutionFrame(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('type' in value) || typeof value.type !== 'string') return false
  if (/^response\.(?:web_search|file_search|computer|code_interpreter|image_generation|mcp|shell)_call[.]/u.test(value.type)) return true
  if (!('item' in value) || !value.item || typeof value.item !== 'object' || !('type' in value.item) || typeof value.item.type !== 'string') return false
  if (!/_call(?:_output)?$/u.test(value.item.type)) return false
  if (value.item.type === 'function_call') return false
  if (value.item.type === 'custom_tool_call' && 'name' in value.item && value.item.name === 'apply_patch') return false
  return true
}
