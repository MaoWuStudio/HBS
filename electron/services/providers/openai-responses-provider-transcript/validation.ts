// SPDX-License-Identifier: MPL-2.0
import {
  OpenAIResponsesProviderTranscriptError,
  type OpenAIResponsesProviderTranscriptErrorCode,
} from './model'

export function transcriptError(
  code: OpenAIResponsesProviderTranscriptErrorCode,
  message: string,
  path?: string,
): never {
  throw new OpenAIResponsesProviderTranscriptError(code, message, path)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function assertExactKeys(
  value: Record<string, unknown>,
  allowedKeys: readonly string[],
  code: OpenAIResponsesProviderTranscriptErrorCode,
  path: string,
) {
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined && !allowed.has(key)) {
      transcriptError(code, `Unexpected field "${key}".`, `${path}.${key}`)
    }
  }
}

interface JsonCloneBudget {
  readonly path: string
  readonly maxDepth: number | null
  readonly maxNodes: number | null
  readonly maxChars: number | null
  readonly code: OpenAIResponsesProviderTranscriptErrorCode
}

/**
 * Clone before semantic field access. Accessors, exotic prototypes, cycles,
 * sparse arrays, symbols, and non-JSON primitives are not durable authority.
 */
export function cloneBoundedJson(value: unknown, budget: JsonCloneBudget): unknown {
  let nodes = 0
  let chars = 0
  const ancestors = new WeakSet<object>()

  const consumeNode = (path: string) => {
    nodes += 1
    if (budget.maxNodes !== null && nodes > budget.maxNodes) {
      transcriptError('limit_exceeded', 'JSON value exceeds the node limit.', path)
    }
  }
  const consumeChars = (length: number, path: string) => {
    chars += length
    if (budget.maxChars !== null && chars > budget.maxChars) {
      transcriptError('limit_exceeded', 'JSON value exceeds the character limit.', path)
    }
  }
  function* clone(input: unknown, path: string, depth: number): Generator<{ input: unknown; path: string; depth: number }, unknown, unknown> {
    consumeNode(path)
    if (budget.maxDepth !== null && depth > budget.maxDepth) {
      transcriptError('limit_exceeded', 'JSON value exceeds the depth limit.', path)
    }
    if (input === null || typeof input === 'boolean') return input
    if (typeof input === 'string') {
      consumeChars(input.length, path)
      return input
    }
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) {
        transcriptError(budget.code, 'Expected a finite JSON number.', path)
      }
      return Object.is(input, -0) ? 0 : input
    }
    if (!input || typeof input !== 'object') {
      transcriptError(budget.code, 'Expected a JSON-safe value.', path)
    }
    if (ancestors.has(input)) {
      transcriptError(budget.code, 'Cyclic values are not valid JSON.', path)
    }
    ancestors.add(input)
    try {
      if (Array.isArray(input)) {
        if (Object.getPrototypeOf(input) !== Array.prototype) {
          transcriptError(budget.code, 'Expected a plain JSON array.', path)
        }
        const allowedKeys = new Set([
          'length',
          ...Array.from({ length: input.length }, (_, index) => String(index)),
        ])
        const ownKeys = Reflect.ownKeys(input)
        if (ownKeys.some((key) => typeof key !== 'string' || !allowedKeys.has(key))) {
          transcriptError(budget.code, 'JSON arrays must not contain custom properties.', path)
        }
        const output: unknown[] = []
        for (let index = 0; index < input.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(input, String(index))
          if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
            transcriptError(
              budget.code,
              'Sparse or accessor-backed arrays are not valid JSON.',
              `${path}[${index}]`,
            )
          }
          output.push(yield { input: descriptor.value, path: `${path}[${index}]`, depth: depth + 1 })
        }
        return Object.freeze(output)
      }

      const prototype = Object.getPrototypeOf(input)
      if (prototype !== Object.prototype && prototype !== null) {
        transcriptError(budget.code, 'Expected a plain JSON object.', path)
      }
      const output: Record<string, unknown> = {}
      for (const key of Reflect.ownKeys(input)) {
        if (typeof key !== 'string') {
          transcriptError(budget.code, 'Symbol keys are not valid JSON.', path)
        }
        const descriptor = Object.getOwnPropertyDescriptor(input, key)
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
          transcriptError(
            budget.code,
            'Accessors and hidden fields are not valid JSON.',
            `${path}.${key}`,
          )
        }
        if (descriptor.value === undefined) continue
        consumeChars(key.length, `${path}.${key}`)
        Object.defineProperty(output, key, {
          value: yield { input: descriptor.value, path: `${path}.${key}`, depth: depth + 1 },
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
      return Object.freeze(output)
    } finally {
      ancestors.delete(input)
    }
  }

  const pending = [clone(value, budget.path, 0)]
  let cloned: unknown
  while (pending.length) {
    const step = pending[pending.length - 1]!.next(cloned)
    cloned = undefined
    if (step.done) { pending.pop(); cloned = step.value }
    else pending.push(clone(step.value.input, step.value.path, step.value.depth))
  }
  return cloned
}

export function requireRecord(
  value: unknown,
  code: OpenAIResponsesProviderTranscriptErrorCode,
  path: string,
) {
  if (!isRecord(value)) transcriptError(code, 'Expected an object.', path)
  return value
}

export function requireNonNegativeSafeInteger(
  value: unknown,
  code: OpenAIResponsesProviderTranscriptErrorCode,
  path: string,
) {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    transcriptError(code, 'Expected a non-negative safe integer.', path)
  }
  return value as number
}

export function requireBoundedString(
  value: unknown,
  options: {
    readonly path: string
    readonly maxChars: number | null
    readonly code: OpenAIResponsesProviderTranscriptErrorCode
    readonly nonEmpty?: boolean
    readonly trimmed?: boolean
  },
) {
  if (typeof value !== 'string') transcriptError(options.code, 'Expected a string.', options.path)
  if (options.nonEmpty && value.length === 0) {
    transcriptError(options.code, 'Expected a non-empty string.', options.path)
  }
  if (options.trimmed && value !== value.trim()) {
    transcriptError(options.code, 'Expected surrounding whitespace to be removed.', options.path)
  }
  if (options.maxChars !== null && value.length > options.maxChars) {
    transcriptError('limit_exceeded', 'String exceeds its character limit.', options.path)
  }
  return value
}
