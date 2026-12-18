// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessContentPart,
  HarnessInputTokenEstimation,
  HarnessInputTokenEstimator,
  HarnessModelMessage,
} from '../../src/index.js'

const CJK_TOKEN_CHAR_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/

function estimateText(
  value: string,
  accounting: HarnessInputTokenEstimation['accounting'],
): number {
  if (!value) return 0
  let cjkCharacters = 0
  let otherCodeUnits = 0
  for (const character of value) {
    if (CJK_TOKEN_CHAR_PATTERN.test(character)) {
      cjkCharacters += 1
    } else {
      otherCodeUnits += character.length
    }
  }
  return Math.max(
    1,
    cjkCharacters
      + Math.ceil(otherCodeUnits / accounting.approximateCharactersPerToken),
  )
}

function estimateContent(
  content: readonly HarnessContentPart[],
  accounting: HarnessInputTokenEstimation['accounting'],
): number {
  let text = ''
  let imageCount = 0
  for (const part of content) {
    if (part.type === 'text') text += part.text
    else imageCount += 1
  }
  return estimateText(text, accounting)
    + imageCount * accounting.imageTokenEstimate
}

function estimateMessage(
  message: HarnessModelMessage,
  accounting: HarnessInputTokenEstimation['accounting'],
): number {
  const structuredText = (message.toolCalls ?? []).map((call) => (
    call.id + call.name + call.argumentsJson
  )).join('') + (message.toolResult === undefined
    ? ''
    : message.toolResult.callId
      + message.toolResult.toolName
      + message.toolResult.status
      + String(message.toolResult.isError))
  return estimateContent(message.content, accounting)
    + estimateText(structuredText, accounting)
    + accounting.messageOverheadTokens
}

/** Preserves the pre-boundary heuristic in tests unrelated to tokenizer policy. */
export const APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR:
Readonly<HarnessInputTokenEstimator> = Object.freeze({
  estimateInputTokens(input: Readonly<HarnessInputTokenEstimation>) {
    return estimateText(input.systemPrompt ?? '', input.accounting)
      + input.messages.reduce(
        (total, message) => total + estimateMessage(message, input.accounting),
        0,
      )
      + input.context.reduce((total, entry) => (
        total
        + estimateContent(entry.content, input.accounting)
        + estimateText((entry.id ?? '') + (entry.label ?? ''), input.accounting)
      ), 0)
      + input.tools.reduce((total, tool) => (
        total + estimateText(
          tool.name + (tool.description ?? '') + JSON.stringify(tool.inputSchema),
          input.accounting,
        )
      ), 0)
  },
  estimateTextTokens: estimateText,
})
