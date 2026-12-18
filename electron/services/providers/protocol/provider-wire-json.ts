// SPDX-License-Identifier: MPL-2.0
import { iterateJson, type JsonValue } from '@hongbaoshu/harness-core'
import { estimateModelJsonSize, type TextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'

/** Adapters supply final JSON bodies. Keep the historical absent-value sentinel used by manifests. */
export function* providerWireJsonChunks(value: unknown): Generator<string> {
  if (value === undefined) yield 'undefined'
  else yield* iterateJson(value as JsonValue)
}

// JSON.stringify escapes lone surrogates, controls, quotes and backslashes.
// The common base64 path only scans the original string and creates no copy.
function quotedSize(text: string, unit: 'utf8' | 'utf16'): number {
  let size = (unit === 'utf8' ? Buffer.byteLength(text) : text.length) + 2
  for (const match of text.matchAll(/["\\\u0000-\u001f\ud800-\udfff]/gu)) {
    const code = match[0].charCodeAt(0)
    if (code >= 0xd800) size += unit === 'utf8' ? 3 : 5
    else if (code < 32 && ![8, 9, 10, 12, 13].includes(code)) size += 5
    else size++
  }
  return size
}

/** Exact serialized size of an adapter JSON value. An estimator can price individual
 * media blocks without allocating a projected copy of the rest of the body. */
export function providerWireJsonSize(value: unknown, unit: 'utf8' | 'utf16', project?: (entry: unknown) => number | undefined): number {
  const replacement = project?.(value)
  if (replacement !== undefined) return replacement
  if (typeof value === 'string') return quotedSize(value, unit)
  if (Array.isArray(value)) {
    let bytes = 2 + Math.max(0, value.length - 1)
    for (const entry of value) bytes += providerWireJsonSize(entry ?? null, unit, project)
    return bytes
  }
  if (value !== null && typeof value === 'object') {
    let bytes = 2
    let separator = 0
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      bytes += separator + quotedSize(key, unit) + 1 + providerWireJsonSize(entry, unit, project)
      separator = 1
    }
    return bytes
  }
  return (JSON.stringify(value) ?? 'undefined').length
}

export function estimateProviderJsonTokens(value: unknown, family: TextTokenFamily): number {
  return estimateModelJsonSize(providerWireJsonSize(value, family === 'codex' ? 'utf8' : 'utf16'), family)
}

export function estimateProviderToolDefinitionTokens(tools: unknown, family: TextTokenFamily): number {
  if (tools == null || (Array.isArray(tools) && !tools.length)) return 0
  return family === 'gemini' && Array.isArray(tools)
    ? tools.reduce<number>((sum, tool) => sum + estimateProviderJsonTokens(tool, family), 0)
    : estimateProviderJsonTokens(tools, family)
}
