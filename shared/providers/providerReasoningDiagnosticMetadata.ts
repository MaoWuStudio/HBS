// SPDX-License-Identifier: MPL-2.0
import type { ProviderTurnFinishReason } from './providerTurnSettlementContract'

export interface ProviderReasoningDiagnosticMetadata {
  source?: 'deepseek' | 'chat_handler'
  stage?: 'request' | 'response' | 'projection'
  requestShape?:
    | 'none'
    | 'claude-effort'
    | 'codex-reasoning-level'
    | 'codex-responses-reasoning'
    | 'openai-responses-reasoning'
    | 'openai-chat-reasoning'
    | 'gemini-thinking-budget'
    | 'deepseek-reasoning-content'
    | 'provider-managed-hidden'
  requestEnabled?: boolean
  thinkingRequestType?: 'enabled' | 'disabled' | 'not_sent'
  reasoningEffort?: 'low' | 'high' | 'max'
  reasoningTier?: 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  nativeToolLoop?: boolean
  nativeToolCount?: number
  runtimeCapabilityToolCount?: number
  allowedToolCount?: number
  capabilityEntryCount?: number
  hostRuntimeCapabilityExecutorReady?: boolean
  stream?: boolean
  turnIndex?: number
  responseHasReasoning?: boolean
  reasoningChunkCount?: number
  reasoningCharCount?: number
  thinkingChunkEmitted?: boolean
  thinkingChunkCount?: number
  finishReason?: ProviderTurnFinishReason
  truncated?: boolean
  streamEndedWithoutFinishReason?: boolean
  maxTokens?: number
  projectionReceived?: boolean
  projectionForwarded?: boolean
  projectionPolicy?: 'raw_provider_thinking_not_forwarded_to_chat'
}
