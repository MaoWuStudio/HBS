// SPDX-License-Identifier: MPL-2.0
/** Wire projection of the model's reasoning contract, shared by Chat and Responses. */
type Tier = 'low' | 'mid' | 'high' | 'xhigh' | 'max'
type Effort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
type Mode =
  | 'meta-effort'
  | 'hunyuan-effort'
  | 'thinking-toggle'
  | 'thinking-effort'
  | 'qwen-effort'
  | 'qwen4-effort'
  | 'qwen-toggle'
  | 'kimi-effort'
  | 'kimi-toggle'
  | 'kimi-always'
  | 'glm-effort'
  | 'glm-toggle'
  | 'minimax-effort'
  | 'minimax-toggle'
  | 'minimax-always'
  | 'volcengine-effort'
  | 'volcengine-effort-max'
  | 'volcengine-toggle'

export interface OfficialCompatibleReasoning {
  readonly mode: Mode
  readonly offMode: 'disabled' | 'unsupported'
  readonly supportedTiers: readonly Tier[]
  readonly supportsEffort: boolean
  /** Product tiers use native efforts; an explicit Harness budget is separate. */
  readonly supportsBudgetTokens: false
  readonly codexReasoningLevelByTier?: Partial<Record<Tier, Effort>>
  readonly omitTemperature?: true
}

/** Map the same provider effort ladder for Chat and Responses. Each wire
 * adapter decides how to represent it and whether to request a summary. */
export function projectCompatibleEffort(contract: OfficialCompatibleReasoning, effort: Effort | 'none'): Effort | 'none' {
  if (contract.mode === 'meta-effort') {
    if (effort === 'none') return 'minimal'
    return effort === 'max' && !contract.supportedTiers.includes('max') ? 'xhigh' : effort
  }
  if (effort === 'none') return contract.offMode === 'unsupported' && contract.supportsEffort ? 'low' : 'none'
  if (contract.mode === 'hunyuan-effort') {
    return (effort === 'minimal' || effort === 'low') && contract.supportedTiers.includes('low') ? 'low' : 'high'
  }
  if (contract.mode === 'thinking-toggle') return 'high'
  if (contract.mode === 'glm-effort' && contract.offMode === 'disabled') {
    // GLM-5.2 treats minimal as off and accepts only high/max when enabled.
    if (effort === 'minimal') return 'none'
    if (effort === 'low') return 'high'
  }
  if (effort === 'minimal') return 'low'
  switch (contract.mode) {
    case 'thinking-effort': return contract.codexReasoningLevelByTier?.[effort === 'medium' ? 'mid' : effort] ?? effort
    case 'qwen4-effort': return effort === 'medium' ? 'high' : effort === 'max' ? 'xhigh' : effort
    case 'qwen-effort': return effort === 'high' || effort === 'max' ? 'xhigh' : effort
    case 'kimi-effort':
    case 'glm-effort': return effort === 'medium' ? 'high' : effort === 'xhigh' ? 'max' : effort
    // Ark accepts extra values but maps them to the native levels for these generations.
    case 'volcengine-effort': return effort === 'xhigh' || effort === 'max' ? 'high' : effort
    case 'volcengine-effort-max': return effort === 'xhigh' ? 'high' : effort
    default: return effort
  }
}

export function projectOfficialCompatibleReasoning(
  contract: OfficialCompatibleReasoning,
  reasoning: Readonly<{ enabled: boolean; effort: Effort | 'none'; budgetTokens?: number; summary?: string }> | undefined,
  encryptedSummary: boolean,
): Record<string, unknown> {
  if (!reasoning) return {}
  const effort = projectCompatibleEffort(contract, reasoning.enabled ? reasoning.effort : 'none')
  const enabled = effort !== 'none'
  if (!enabled && contract.offMode === 'unsupported') return {}
  switch (contract.mode) {
    case 'qwen-effort':
    case 'qwen4-effort':
      if (!enabled) return { enable_thinking: false }
      return {
        enable_thinking: true,
        ...(encryptedSummary && reasoning.summary === 'auto' ? { thinking_display: 'summarized' } : {}),
        ...(reasoning.budgetTokens === undefined ? { reasoning_effort: effort } : { thinking_budget: reasoning.budgetTokens }),
      }
    case 'qwen-toggle':
      return { enable_thinking: enabled, ...(enabled && reasoning.budgetTokens !== undefined ? { thinking_budget: reasoning.budgetTokens } : {}) }
    case 'kimi-effort':
    case 'minimax-effort':
    case 'meta-effort':
      return { reasoning_effort: effort }
    case 'kimi-always':
      // K2.7 Code already requires preserved thinking; omit redundant controls.
      return {}
    case 'thinking-effort':
    case 'glm-effort':
    case 'volcengine-effort':
    case 'volcengine-effort-max':
      return { thinking: { type: enabled ? 'enabled' : 'disabled' }, ...(enabled ? { reasoning_effort: effort } : {}) }
    case 'hunyuan-effort':
      return { reasoning_effort: enabled ? effort : 'no_think' }
    case 'thinking-toggle':
    case 'kimi-toggle':
    case 'volcengine-toggle':
    case 'glm-toggle':
      return { thinking: { type: enabled ? 'enabled' : 'disabled' } }
    case 'minimax-toggle':
    case 'minimax-always':
      return enabled ? {} : { reasoning_effort: 'none' }
  }
}
