// SPDX-License-Identifier: MPL-2.0
import { estimateUtf8Bytes, estimateUtf8Tokens } from '../tokenEstimate'

export type TextTokenFamily = 'codex' | 'gemini' | 'claude'

/** Model IDs can include an HBS channel, a publisher path or a Bedrock inference-profile prefix. */
export function resolveTextTokenFamily(model?: string | null): TextTokenFamily {
  const id = model?.trim().toLowerCase().split('::').pop()?.split('/').pop() ?? ''
  if (/^gemini(?:$|[-.:@])/.test(id)) return 'gemini'
  if (/(?:^|\.)claude(?:$|[-.:@])/.test(id) || /^(?:sonnet|opus|haiku)(?:$|[-.:@])/.test(id)) return 'claude'
  return 'codex'
}

/** Codex measures UTF-8 bytes. Claude Code's roughTokenCountEstimation measures JS string length. */
export function estimateModelTextTokens(value: string | undefined, family: TextTokenFamily, monotonicPlanning = false): number {
  if (!value) return 0
  if (family === 'codex') return estimateUtf8Tokens(value)
  if (family === 'claude') return Math.round(value.length / 4)
  // Gemini CLI uses length/4 for large text parts. The Core planning contract
  // requires monotonicity, so its compaction planner keeps the weights across lengths.
  if (!monotonicPlanning && value.length > 100_000) return Math.floor(value.length / 4)
  let quarters = value.length
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) > 127) quarters += 5
  }
  return Math.floor(quarters / 4)
}

/** Compact tool/config JSON uses UTF-8 bytes for Codex and UTF-16 units for Gemini and Claude. */
export function estimateModelJsonSize(size: number, family: TextTokenFamily): number {
  if (family === 'gemini') return Math.floor(size / 4)
  return family === 'claude' ? Math.round(size / 4) : Math.ceil(size / 4)
}

export function estimateModelJsonTokens(json: string, family: TextTokenFamily): number {
  return estimateModelJsonSize(family === 'codex' ? estimateUtf8Bytes(json) : json.length, family)
}

/** Gemini CLI estimateContextBreakdown counts systemInstruction as a config value. */
export function estimateModelSystemTokens(value: string | undefined, family: TextTokenFamily): number {
  if (!value) return 0
  return family === 'gemini' ? estimateModelJsonTokens(JSON.stringify(value), family) : estimateModelTextTokens(value, family)
}

/** The clients' offline PDF allowances when the page count is unavailable. */
export function estimateModelPdfTokens(mime: unknown, family: TextTokenFamily): number | undefined {
  if (mime !== 'application/pdf') return undefined
  if (family === 'gemini') return 25_800
  return family === 'claude' ? 2_000 : undefined
}
