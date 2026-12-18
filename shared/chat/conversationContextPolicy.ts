// SPDX-License-Identifier: MPL-2.0
import type { ContextWindowCapability } from '../providers/modelCapabilities'
import { AUTO_COMPACT_EFFECTIVE_WINDOW_RATIO } from '../providers/modelCapabilities'

export const CONVERSATION_CONTEXT_POLICY_KEY = 'conversationInputBudgetV1'
export const CONTEXT_POLICY_CHANNELS = {
  read: 'conversation-context-policy:read',
  bind: 'conversation-context-policy:bind',
  release: 'conversation-context-policy:release',
  update: 'conversation-context-policy:update',
  changed: 'conversation-context-policy:changed',
} as const

export interface ConversationInputBudgetPolicy extends Readonly<Record<string, unknown>> {
  readonly version: 1
  readonly revision: string
  /** null restores the existing model-derived budget. This never changes model capacity. */
  readonly inputBudgetTokens: number | null
}

export interface ContextPolicySelection {
  readonly backendType?: string
  readonly apiProvider?: string
  readonly model?: string
}

/** Trusted frontend selector. Plugin frames receive a document-bound projection instead. */
export interface ContextPolicyTargetInput {
  readonly sessionId: string | null
  readonly provisionalOwnerToken?: string
  readonly selection: ContextPolicySelection
  /** Main-only app binding policy; discarded at the ordinary Renderer IPC boundary. */
  readonly followSessionModel?: boolean
}

export interface ContextPolicySnapshot {
  /** Opaque Host binding, issued only for explicit editing/open-view intent. */
  readonly bindingId: string | null
  readonly sessionId: string | null
  readonly sessionTitle: string | null
  readonly scope: 'session' | 'draft'
  readonly revision: string
  readonly inputBudgetTokens: number | null
  readonly effectiveInputBudgetTokens: number | null
  readonly modelCapacityTokens: number | null
  readonly modelCapacitySource: string
  readonly autoCompactTriggerTokens?: number | null
  readonly automaticCompaction?: boolean
  readonly modelId: string | null
  readonly appliesFrom: 'next_turn'
}

export type ContextPolicyErrorCode = 'invalid_input' | 'not_found' | 'conflict' | 'unsupported' | 'unavailable'
export type ContextPolicyResult<T> = Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: { code: ContextPolicyErrorCode; message: string; retryable: boolean } }>

export interface ContextPolicyUpdateInput extends ContextPolicyTargetInput {
  readonly expectedRevision: string
  readonly inputBudgetTokens: number | null
}

export interface ConversationContextPolicyApi {
  readConversationContextPolicy(input: ContextPolicyTargetInput): Promise<ContextPolicyResult<ContextPolicySnapshot>>
  updateConversationContextPolicy(input: ContextPolicyUpdateInput): Promise<ContextPolicyResult<ContextPolicySnapshot>>
  bindConversationContextPolicy(input: ContextPolicyTargetInput): Promise<ContextPolicyResult<ContextPolicySnapshot>>
  releaseConversationContextPolicyBinding(input: Readonly<{ bindingId: string }>): Promise<void>
  onConversationContextPolicyChanged(listener: (event: Readonly<{ sessionId: string }>) => void): () => void
}

export function isConversationInputBudget(value: unknown): value is number | null {
  return value === null || typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** An unknown persisted version is retained and reported, never normalized into defaults. */
export function readConversationInputBudgetPolicy(metadata: Readonly<Record<string, unknown>> | null | undefined): ConversationInputBudgetPolicy {
  const value = metadata?.[CONVERSATION_CONTEXT_POLICY_KEY]
  if (value === undefined) return Object.freeze({ version: 1, revision: 'default', inputBudgetTokens: null })
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('conversation_context_policy_storage_invalid')
  const record = value as Record<string, unknown>
  if (record.version !== 1) throw new TypeError('conversation_context_policy_version_unsupported')
  if (typeof record.revision !== 'string' || !record.revision || !isConversationInputBudget(record.inputBudgetTokens)) {
    throw new TypeError('conversation_context_policy_storage_invalid')
  }
  return Object.freeze({ ...record, version: 1, revision: record.revision, inputBudgetTokens: record.inputBudgetTokens })
}

export function resolveConversationInputBudget(
  capability: Pick<ContextWindowCapability, 'status' | 'tokens'> | undefined,
  requested: number | null | undefined,
): number | undefined {
  const capacity = capability?.status === 'known' ? capability.tokens : undefined
  return requested == null ? capacity : capacity === undefined ? requested : Math.min(capacity, requested)
}

export function resolveConversationAutoCompactTrigger(
  capability: ContextWindowCapability | undefined,
  requested: number | null | undefined,
): number | undefined {
  const capacity = resolveConversationInputBudget(capability, requested)
  if (capacity === undefined) return undefined
  const trigger = capability?.status === 'known' && capability.tokens === capacity
    ? capability.autoCompactTriggerTokens ?? Math.floor(capacity * AUTO_COMPACT_EFFECTIVE_WINDOW_RATIO)
    : Math.floor(capacity * AUTO_COMPACT_EFFECTIVE_WINDOW_RATIO)
  if (!Number.isSafeInteger(trigger)) throw new TypeError('runtime_context_compaction_trigger_out_of_range')
  return Math.min(capacity, Math.max(1, trigger))
}
