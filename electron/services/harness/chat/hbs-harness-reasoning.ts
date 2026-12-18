// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessReasoningEffort,
  HarnessReasoningOptions,
} from '@hongbaoshu/harness-core'
import type { ReasoningRuntimeConfigPayload } from '@shared/runtime/reasoningRuntime'

/**
 * Projects HBS's product/runtime reasoning settings onto the provider-neutral
 * Harness Core contract. Provider-specific fields stop at this Host boundary.
 */
export function projectHbsHarnessReasoningOptions(
  config: Readonly<ReasoningRuntimeConfigPayload> | undefined,
): Readonly<HarnessReasoningOptions> | undefined {
  if (config === undefined) return undefined
  const requestedEffort = config.codexReasoningLevel
    ?? config.claudeEffort
    ?? config.deepseekReasoningEffort
    ?? 'medium'
  const effort: HarnessReasoningEffort = config.enabled === false
    || requestedEffort === 'none'
    ? 'none'
    : requestedEffort
  const budgetTokens = config.capability.supportsBudgetTokens
    && Number.isSafeInteger(config.budgetTokens)
    && Number(config.budgetTokens) > 0
    ? Number(config.budgetTokens)
    : undefined
  return Object.freeze({
    enabled: config.enabled !== false && effort !== 'none',
    effort,
    ...(budgetTokens === undefined ? {} : { budgetTokens }),
    summary: config.summary.requested && config.summary.supported ? 'auto' : 'none',
  })
}
