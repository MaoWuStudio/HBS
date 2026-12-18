// SPDX-License-Identifier: MPL-2.0
import { estimateModelTextTokens, type TextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'

export interface RuntimeContextLedgerHistoryMessage {
  role?: unknown
  content?: unknown
}

export function estimateRuntimeContextLedgerHistoryTokens(
  messages: readonly RuntimeContextLedgerHistoryMessage[],
  family: TextTokenFamily = 'codex',
): number {
  return messages.reduce((sum, message) => {
    if (message.role !== 'user' && message.role !== 'assistant') return sum
    return sum + estimateModelTextTokens(typeof message.content === 'string' ? message.content : undefined, family)
  }, 0)
}
