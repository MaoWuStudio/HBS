// SPDX-License-Identifier: MPL-2.0
import { writeJson, type JsonValue } from './json.js'
import type {
  HarnessContentPart,
  HarnessInputTokenEstimation,
  HarnessInputTokenEstimator,
} from './types.js'

const MAX_TOKEN_ESTIMATE = Number.MAX_SAFE_INTEGER
const APPROXIMATE_UTF8_BYTES_PER_TOKEN = 4

function addTokenEstimate(total: number, next: number): number {
  return total >= MAX_TOKEN_ESTIMATE - next
    ? MAX_TOKEN_ESTIMATE
    : total + next
}

/**
 * Counts the UTF-8 bytes produced for a JavaScript string without relying on
 * Node or browser encoding APIs. Lone UTF-16 surrogates use the three-byte
 * replacement-character cost required by UTF-8 encoders.
 */
export function estimateUtf8Bytes(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const first = text.charCodeAt(index)
    let next = 0
    if (first <= 0x7f) {
      next = 1
    } else if (first <= 0x7ff) {
      next = 2
    } else if (first >= 0xd800 && first <= 0xdbff
        && index + 1 < text.length) {
      const second = text.charCodeAt(index + 1)
      if (second >= 0xdc00 && second <= 0xdfff) {
        next = 4
        index += 1
      } else {
        next = 3
      }
    } else {
      next = 3
    }
    bytes = addTokenEstimate(bytes, next)
  }
  return bytes
}

function countImages(content: readonly HarnessContentPart[]): number {
  return content.reduce(
    (total, part) => total + (part.type === 'image' || part.type === 'file' ? 1 : 0),
    0,
  )
}

function countInputImages(input: HarnessInputTokenEstimation): number {
  return input.messages.reduce(
    (total, message) => total + countImages(message.content),
    0,
  ) + input.context.reduce(
    (total, entry) => total + countImages(entry.content),
    0,
  )
}

function structuredItemCount(input: HarnessInputTokenEstimation): number {
  return input.messages.length
    + input.context.length
    + input.tools.length
    + (input.systemPrompt === undefined ? 0 : 1)
    + (input.finalOutput === undefined ? 0 : 1)
}

function boundedContentProjection(content: readonly HarnessContentPart[]) {
  return content.map((part) => part.type === 'text'
    ? part
    : part.type === 'image'
      ? { type: 'image' as const }
      : { type: 'file' as const })
}

function coreJsonBytes(input: HarnessInputTokenEstimation, includeNativeState = true): number {
  let bytes = 0
  writeJson({
    ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
    messages: input.messages.map((message) => ({
      role: message.role,
      content: boundedContentProjection(message.content),
      ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls }),
      ...(message.toolResult === undefined ? {} : { toolResult: message.toolResult }),
      ...(includeNativeState && message.providerContinuation !== undefined
        ? { providerContinuation: message.providerContinuation } : {}),
    })),
    context: input.context.map((entry) => ({
      ...entry,
      content: boundedContentProjection(entry.content),
    })),
    tools: input.tools,
    ...(input.finalOutput === undefined ? {} : { finalOutput: input.finalOutput }),
  } as unknown as JsonValue, (chunk) => { bytes = addTokenEstimate(bytes, estimateUtf8Bytes(chunk)) })
  return bytes
}

function estimateJsonTextPartIncrementBytes(text: string): number {
  const projectedContent = JSON.stringify([{ type: 'text', text }])
  return estimateUtf8Bytes(projectedContent) - estimateUtf8Bytes('[]')
}

function approximateTokensFromUtf8Bytes(bytes: number): number {
  return Math.ceil(bytes / APPROXIMATE_UTF8_BYTES_PER_TOKEN)
}

/**
 * Provider-neutral planning heuristic matching Codex's four UTF-8 bytes per
 * token fallback. The public Core JSON projection is counted, so
 * instructions, messages, tools, and their structural syntax are included.
 * Image payloads remain bounded by the explicit per-image allowance instead of
 * charging their base64 transport bytes as language tokens.
 * Opaque native state has protocol-specific accounting and is excluded from
 * this heuristic; injected Provider estimators receive the complete message.
 *
 * This is intentionally not admission evidence. A Provider tokenizer can
 * disagree with it, so callers must not reject an otherwise valid model
 * request solely because this estimate crosses a context limit.
 */
export const UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR:
Readonly<HarnessInputTokenEstimator> = Object.freeze({
  estimateInputTokens(input: Readonly<HarnessInputTokenEstimation>): number {
    let estimate = approximateTokensFromUtf8Bytes(
      coreJsonBytes(input, false),
    )
    estimate = addTokenEstimate(
      estimate,
      countInputImages(input) * input.accounting.imageTokenEstimate,
    )
    return estimate
  },
  estimateTextTokens(text: string): number {
    return approximateTokensFromUtf8Bytes(
      estimateJsonTextPartIncrementBytes(text),
    )
  },
})

/** @deprecated Use UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR. */
export const CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR
  = UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR

/**
 * Provider-neutral fallback used when a host does not inject its own estimator.
 *
 * This is deliberately named an upper-bound *policy*, not an exact tokenizer.
 * It charges one token per UTF-8 byte of Core's textual/structured JSON
 * projection, replaces each image payload with a fixed marker, then adds the
 * configured per-image allowance. The result is conservative only for
 * providers whose visible-input token count does not exceed that policy.
 * Providers with different tokenization, image accounting, or hidden wrappers
 * must inject their own `HarnessInputTokenEstimator` before treating an
 * `inputCapacityTokens` value as a hard provider limit.
 */
export const UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR:
Readonly<HarnessInputTokenEstimator> = Object.freeze({
  estimateInputTokens(input: Readonly<HarnessInputTokenEstimation>): number {
    let estimate = coreJsonBytes(input)
    estimate = addTokenEstimate(
      estimate,
      structuredItemCount(input) * input.accounting.messageOverheadTokens,
    )
    estimate = addTokenEstimate(
      estimate,
      countInputImages(input) * input.accounting.imageTokenEstimate,
    )
    return estimate
  },
  estimateTextTokens: estimateJsonTextPartIncrementBytes,
})

function requireTokenEstimate(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must return a non-negative safe integer.`)
  }
  return value
}

export function snapshotHarnessInputTokenEstimator(
  estimator: HarnessInputTokenEstimator
    = UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
): Readonly<HarnessInputTokenEstimator> {
  if (!estimator || typeof estimator !== 'object') {
    throw new TypeError('inputTokenEstimator must be an object.')
  }
  const estimateInputTokens = estimator.estimateInputTokens
  const estimateTextTokens = estimator.estimateTextTokens
  if (typeof estimateInputTokens !== 'function'
      || typeof estimateTextTokens !== 'function') {
    throw new TypeError(
      'inputTokenEstimator must provide synchronous estimateInputTokens and estimateTextTokens functions.',
    )
  }
  return Object.freeze({
    estimateInputTokens: (input: Readonly<HarnessInputTokenEstimation>) => (
      requireTokenEstimate(
        estimateInputTokens.call(estimator, input),
        'inputTokenEstimator.estimateInputTokens',
      )
    ),
    estimateTextTokens: (
      text: string,
      accounting: HarnessInputTokenEstimation['accounting'],
    ) => requireTokenEstimate(
      estimateTextTokens.call(estimator, text, accounting),
      'inputTokenEstimator.estimateTextTokens',
    ),
  })
}

export function estimateHarnessInputTokens(
  estimator: HarnessInputTokenEstimator,
  input: Readonly<HarnessInputTokenEstimation>,
): number {
  return requireTokenEstimate(
    estimator.estimateInputTokens(input),
    'inputTokenEstimator.estimateInputTokens',
  )
}

export function estimateHarnessTextTokens(
  estimator: HarnessInputTokenEstimator,
  text: string,
  accounting: HarnessInputTokenEstimation['accounting'],
): number {
  return requireTokenEstimate(
    estimator.estimateTextTokens(text, accounting),
    'inputTokenEstimator.estimateTextTokens',
  )
}
