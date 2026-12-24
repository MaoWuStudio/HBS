// SPDX-License-Identifier: MPL-2.0
import type { OfficialCompatibleReasoning } from '../openai-compatible/official-compatible-reasoning'

export interface CompatibleRoute {
  readonly provider: string
  readonly baseUrl?: string | undefined
  readonly protocolAdapterId?: string | null | undefined
}

export interface CompatibleModelPolicy {
  readonly reasoning?: OfficialCompatibleReasoning
  /** Responses only shares Chat's effort ladder and sampling rules on selected routes. */
  readonly responsesReasoning?: OfficialCompatibleReasoning
  /** Completed Responses may carry visible reasoning_text without a preceding delta. */
  readonly responsesReasoningText?: true
  /** Kimi Chat and Responses accept the same implicit cache options. */
  readonly kimiImplicitCache?: true
  readonly responsesSearch?: string
  readonly responsesPdf?: true
  /** Documented defaults when the official account list returns only a model ID. */
  readonly limits?: Readonly<{ context: number; input?: number; output?: number }>
  readonly vision?: true
  readonly encryptedSummary?: true
  readonly toolStream?: true
}

export interface PolicyInput {
  readonly provider: string
  readonly raw: string
  readonly id: string
  readonly direct: boolean
  readonly exact: boolean
  readonly baseUrl: string | undefined
}

type Tier = OfficialCompatibleReasoning['supportedTiers'][number]
export const THREE_TIERS: readonly Tier[] = ['low', 'high', 'max']
export const TOGGLE_TIERS: readonly Tier[] = ['high']

export function reasoning(
  mode: OfficialCompatibleReasoning['mode'], offMode: OfficialCompatibleReasoning['offMode'],
  supportedTiers: readonly Tier[], supportsEffort: boolean,
): OfficialCompatibleReasoning {
  return { mode, offMode, supportedTiers, supportsEffort, supportsBudgetTokens: false }
}
