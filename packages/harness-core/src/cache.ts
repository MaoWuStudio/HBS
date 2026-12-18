// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessModelCacheHint,
  HarnessModelMessage,
  HarnessToolDefinition,
  JsonValue,
} from './types.js'
import { writeJson } from './json.js'

export function serializeCanonicalJson(value: JsonValue): string {
  const chunks: string[] = []
  writeJson(value, (chunk) => chunks.push(chunk), true)
  return chunks.join('')
}

/** Validates a structural hint without changing or truncating prompt content. */
export function requireSystemPromptCachePrefixLength(
  value: unknown,
  systemPrompt: unknown,
  label: string,
): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0
      || typeof systemPrompt !== 'string' || value > systemPrompt.length) {
    throw new TypeError(`${label} must be an in-range non-negative UTF-16 offset in systemPrompt.`)
  }
  const before = systemPrompt.charCodeAt(value - 1)
  const after = systemPrompt.charCodeAt(value)
  if (before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF) {
    throw new TypeError(`${label} must not split a Unicode surrogate pair.`)
  }
  return value
}

function fnv1a64(value: string): string {
  let hash = 14_695_981_039_346_656_037n
  const prime = 1_099_511_628_211n
  const mask = 0xffff_ffff_ffff_ffffn
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index))
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

function stablePrefixMessageCount(messages: readonly HarnessModelMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return index
  }
  return 0
}

export function createModelCacheHint(input: Readonly<{
  /** Stable identity shared by every request in one conversation/session. */
  cacheIdentity?: string
  systemPrompt?: string
  messages: readonly HarnessModelMessage[]
  tools: readonly HarnessToolDefinition[]
}>): HarnessModelCacheHint {
  const prefixCount = stablePrefixMessageCount(input.messages)
  const payload = {
    schema: 'harness-prompt-prefix.v1',
    systemPrompt: input.systemPrompt ?? '',
    tools: input.tools,
    messages: input.messages.slice(0, prefixCount),
  } as unknown as JsonValue
  const keyPayload = input.cacheIdentity === undefined
    ? serializeCanonicalJson(payload)
    : serializeCanonicalJson({
        schema: 'harness-prompt-cache-identity.v1',
        identity: input.cacheIdentity,
      })
  return Object.freeze({
    key: `harness:v1:${fnv1a64(keyPayload)}`,
    stablePrefixMessageCount: prefixCount,
  })
}
