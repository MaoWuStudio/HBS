// SPDX-License-Identifier: MPL-2.0
interface BoundedJsonArrayOptions {
  readonly maxItems: number | null
  readonly maxDepth: number | null
  readonly maxNodes: number | null
  readonly maxBytes: number | null
}

export class OpenAIResponsesJsonValidationError extends Error {
  constructor(
    readonly code: 'invalid_json' | 'limit_exceeded',
    message: string,
    readonly path: string,
  ) {
    super(message)
    this.name = 'OpenAIResponsesJsonValidationError'
  }
}

function fail(
  code: OpenAIResponsesJsonValidationError['code'],
  message: string,
  path: string,
): never {
  throw new OpenAIResponsesJsonValidationError(code, message, path)
}

/**
 * Clone-before-use JSON boundary for terminal response.output. It rejects
 * accessors, exotic prototypes, sparse arrays, cycles, symbols and non-JSON
 * primitives, then verifies the exact serialized UTF-8 byte count.
 */
export function cloneBoundedJsonArray<T>(
  value: unknown,
  options: Readonly<BoundedJsonArrayOptions>,
): readonly Readonly<T>[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    fail('invalid_json', 'Responses output must be a plain JSON array.', '$.output')
  }
  if (options.maxItems !== null && value.length > options.maxItems) {
    fail('limit_exceeded', 'Responses output exceeds the item limit.', '$.output')
  }

  let nodes = 0
  const ancestors = new WeakSet<object>()
  const consumeNode = (path: string) => {
    nodes += 1
    if (options.maxNodes !== null && nodes > options.maxNodes) {
      fail('limit_exceeded', 'Responses output exceeds the JSON node limit.', path)
    }
  }
  function* clone(input: unknown, path: string, depth: number): Generator<{ input: unknown; path: string; depth: number }, unknown, unknown> {
    consumeNode(path)
    if (options.maxDepth !== null && depth > options.maxDepth) {
      fail('limit_exceeded', 'Responses output exceeds the JSON depth limit.', path)
    }
    if (input === null || typeof input === 'string' || typeof input === 'boolean') return input
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) fail('invalid_json', 'Expected a finite JSON number.', path)
      return Object.is(input, -0) ? 0 : input
    }
    if (!input || typeof input !== 'object') {
      fail('invalid_json', 'Expected a JSON-safe value.', path)
    }
    if (ancestors.has(input)) fail('invalid_json', 'Cyclic values are not valid JSON.', path)
    ancestors.add(input)
    try {
      if (Array.isArray(input)) {
        if (Object.getPrototypeOf(input) !== Array.prototype) {
          fail('invalid_json', 'Expected a plain JSON array.', path)
        }
        const output: unknown[] = new Array(input.length)
        for (let index = 0; index < input.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(input, index)
          if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
            fail('invalid_json', 'Sparse or accessor-backed arrays are not valid JSON.', `${path}[${index}]`)
          }
          output[index] = yield {
            input: descriptor.value === undefined ? null : descriptor.value,
            path: `${path}[${index}]`,
            depth: depth + 1,
          }
        }
        return Object.freeze(output)
      }

      const prototype = Object.getPrototypeOf(input)
      if (prototype !== Object.prototype && prototype !== null) {
        fail('invalid_json', 'Expected a plain JSON object.', path)
      }
      const keys = Object.keys(input)
      const output: Record<string, unknown> = {}
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(input, key)
        if (!descriptor || !('value' in descriptor)) {
          fail('invalid_json', 'Accessors and hidden fields are not valid JSON.', `${path}.${key}`)
        }
        if (descriptor.value === undefined) continue
        const childValue = yield { input: descriptor.value, path: `${path}.${key}`, depth: depth + 1 }
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          Object.defineProperty(output, key, {
            value: childValue,
            enumerable: true,
            writable: false,
            configurable: false,
          })
        } else {
          output[key] = childValue
        }
      }
      return Object.freeze(output)
    } finally {
      ancestors.delete(input)
    }
  }

  const pending = [clone(value, '$.output', 0)]
  let result: unknown
  while (pending.length) {
    const step = pending[pending.length - 1]!.next(result)
    result = undefined
    if (step.done) { pending.pop(); result = step.value }
    else pending.push(clone(step.value.input, step.value.path, step.value.depth))
  }
  const cloned = result as readonly Readonly<T>[]
  if (options.maxBytes !== null && Buffer.byteLength(JSON.stringify(cloned), 'utf8') > options.maxBytes) {
    fail('limit_exceeded', 'Responses output exceeds the serialized byte limit.', '$.output')
  }
  return cloned
}
