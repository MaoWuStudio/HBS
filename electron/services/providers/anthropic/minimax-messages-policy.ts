// SPDX-License-Identifier: MPL-2.0
import type Anthropic from '@anthropic-ai/sdk'
import type { HarnessReasoningOptions } from '@hongbaoshu/harness-core'

export function isMiniMaxMessagesProvider(provider: string): boolean {
  return ['minimax', 'minimax_m_plan'].includes(provider.trim().toLowerCase())
}

export function miniMaxMessagesDefaultMaxOutputTokens(model: string): number | undefined {
  // Official Messages maximum, not the smaller recommended request default.
  // https://platform.minimax.cn/docs/api-reference/text-chat-anthropic
  const normalized = model.trim()
  if (/^minimax-m4(?:-highspeed)?$/iu.test(normalized)) return 262_144
  return /^minimax-m3(?:\.1-flash)?$/iu.test(normalized) ? 524_288 : undefined
}

export function miniMaxMessagesReasoningOptions(
  model: string,
  reasoning: Readonly<HarnessReasoningOptions> | undefined,
): Pick<Anthropic.Messages.MessageStreamParams, 'thinking' | 'output_config'> {
  if (!reasoning) return {}
  if (!reasoning.enabled || reasoning.effort === 'none') {
    // Preserve the caller's choice. Always-thinking models return their real
    // configuration error rather than silently enabling thinking instead.
    return { thinking: { type: 'disabled' } }
  }
  const normalized = model.trim()
  if (reasoning.budgetTokens !== undefined) {
    if (miniMaxMessagesDefaultMaxOutputTokens(normalized) !== undefined) {
      throw new TypeError('MiniMax M3/M4 Messages controls thinking with effort, not a thinking token budget.')
    }
    if (reasoning.budgetTokens < 1024) {
      throw new TypeError(`MiniMax Messages thinking budget (${reasoning.budgetTokens}) must be at least 1024 tokens.`)
    }
  }
  const effort = reasoning.effort === 'minimal' ? 'low' : reasoning.effort
  return {
    thinking: { type: 'adaptive' },
    // M3 supports enabling thinking, but not the M3.1 Flash / M4 depth control.
    ...(/^minimax-m3$/iu.test(normalized) ? {} : { output_config: { effort } }),
  }
}
