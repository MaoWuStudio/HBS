// SPDX-License-Identifier: Apache-2.0
/** Experimental semantic API; IDs are opaque and never authorize another plugin. */
export type HbsContextPolicyTarget = Readonly<{ kind: 'session'; sessionId: string }> | Readonly<{ kind: 'draft' }>
export interface HbsContextPolicySnapshot {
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
export type HbsContextPolicyResult<T> = Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: { code: 'invalid_input' | 'not_found' | 'conflict' | 'unsupported' | 'unavailable'; message: string; retryable: boolean } }>

export interface HbsContextPolicyCapabilityV1 {
  /** Reads without creating a conversation. modelId is a handle from models.items. */
  read(input: Readonly<{ target: HbsContextPolicyTarget; modelId?: string }>): Promise<HbsContextPolicyResult<HbsContextPolicySnapshot>>
  /** Explicit editing intent. A new draft uses the Host's owned provisional-session lifecycle. */
  prepare(input: Readonly<{ target: HbsContextPolicyTarget; modelId?: string }>): Promise<HbsContextPolicyResult<HbsContextPolicySnapshot>>
  update(input: Readonly<{ sessionId: string; modelId?: string; expectedRevision: string; inputBudgetTokens: number | null }>): Promise<HbsContextPolicyResult<HbsContextPolicySnapshot>>
  release(input: Readonly<{ bindingId: string }>): Promise<void>
  subscribe(listener: (event: Readonly<{ sessionId: string }>) => void): () => void
}
