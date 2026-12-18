// SPDX-License-Identifier: MPL-2.0
export const OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_SCHEMA =
  'hbs.openai-responses.provider-transcript' as const
export const OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_VERSION = 1 as const

export interface OpenAIResponsesProviderTranscriptIdentity {
  readonly sessionId: string
  readonly provider: string
  readonly endpointFingerprint: string
  /** Stable, non-secret binding. Rotating OAuth tokens must never appear here. */
  readonly credentialKeyId: string
  readonly model: string
  readonly profile: string
}

export interface CreateOpenAIResponsesProviderTranscriptIdentityInput {
  readonly sessionId: string
  readonly provider: string
  readonly endpoint: string
  readonly credentialKeyId: string
  readonly model: string
  readonly profile: string
}

/** Exact bounded Responses output item replayed as a later Responses input item. */
export type OpenAIResponsesProviderOutputItem = Readonly<Record<string, unknown>>

export interface OpenAIResponsesProviderTranscriptToolCall {
  readonly callId: string
  readonly name: string
  readonly argumentsJson: string
}

export type OpenAIResponsesProviderToolResultProvenance =
  | 'host_execution'
  | 'host_protocol'
  | 'provider_observed'

export interface OpenAIResponsesProviderTranscriptToolResult {
  readonly callId: string
  readonly output: string
  readonly images?: readonly RuntimePromptImage[]
  readonly isError: boolean
  readonly provenance: OpenAIResponsesProviderToolResultProvenance
}

export interface OpenAIResponsesProviderTranscriptTurn {
  readonly sequence: number
  readonly assistantItems: readonly OpenAIResponsesProviderOutputItem[]
  readonly toolCalls: readonly OpenAIResponsesProviderTranscriptToolCall[]
  /** Missing results are a durable in-flight state until Host settlement. */
  readonly toolResults: readonly OpenAIResponsesProviderTranscriptToolResult[]
}

export interface OpenAIResponsesProviderTranscript {
  readonly schema: typeof OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_SCHEMA
  readonly version: typeof OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_VERSION
  readonly identity: OpenAIResponsesProviderTranscriptIdentity
  readonly nextSequence: number
  readonly turns: readonly OpenAIResponsesProviderTranscriptTurn[]
}

export interface OpenAIResponsesProviderTranscriptHostBinding {
  readonly identity: OpenAIResponsesProviderTranscriptIdentity
  load(): OpenAIResponsesProviderTranscript | null
  commit(transcript: OpenAIResponsesProviderTranscript): void | Promise<void>
}

export interface OpenAIResponsesProviderTranscriptLimits {
  readonly maxSerializedChars: number | null
  readonly maxTurns: number | null
  readonly maxIdentityFieldChars: number | null
  readonly maxAssistantItemsPerTurn: number | null
  readonly maxAssistantItemsSerializedChars: number | null
  readonly maxJsonDepth: number | null
  readonly maxAssistantJsonNodes: number | null
  readonly maxDocumentJsonNodes: number | null
  readonly maxToolCallsPerTurn: number | null
  readonly maxToolCallIdChars: number | null
  readonly maxToolNameChars: number
  readonly maxToolArgumentsChars: number | null
  readonly maxToolResultChars: number | null
  readonly maxToolResultBytes: number | null
  readonly maxToolResultsPerTurnBytes: number | null
}

export const DEFAULT_OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_LIMITS = Object.freeze({
  maxSerializedChars: null,
  maxTurns: null,
  maxIdentityFieldChars: null,
  maxAssistantItemsPerTurn: null,
  maxAssistantItemsSerializedChars: null,
  maxJsonDepth: null,
  maxAssistantJsonNodes: null,
  maxDocumentJsonNodes: null,
  maxToolCallsPerTurn: null,
  maxToolCallIdChars: null,
  maxToolNameChars: PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH,
  maxToolArgumentsChars: null,
  maxToolResultChars: null,
  maxToolResultBytes: null,
  maxToolResultsPerTurnBytes: null,
}) satisfies Readonly<OpenAIResponsesProviderTranscriptLimits>

export type OpenAIResponsesProviderTranscriptErrorCode =
  | 'invalid_json'
  | 'invalid_schema'
  | 'unsupported_version'
  | 'invalid_document'
  | 'invalid_identity'
  | 'identity_mismatch'
  | 'invalid_turn'
  | 'invalid_output_item'
  | 'invalid_tool_call'
  | 'invalid_tool_result'
  | 'duplicate_tool_call_id'
  | 'unknown_tool_call_id'
  | 'conflicting_tool_result'
  | 'unsettled_turn'
  | 'limit_exceeded'

export class OpenAIResponsesProviderTranscriptError extends Error {
  constructor(
    readonly code: OpenAIResponsesProviderTranscriptErrorCode,
    message: string,
    readonly path?: string,
  ) {
    super(path ? `${message} (${path})` : message)
    this.name = 'OpenAIResponsesProviderTranscriptError'
  }
}
import {
  PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH,
} from '@shared/providers/providerToolProtocol'
import type { RuntimePromptImage } from '@shared/runtime/context/runtimePromptImage'
