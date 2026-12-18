// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isWellFormedUtf16 } from '../../chat/composer/chat-admission-data'

export type ChatDispatchFingerprintFailureReason =
  | 'chat_dispatch_fingerprint_depth_exceeded'
  | 'chat_dispatch_fingerprint_size_exceeded'
  | 'chat_dispatch_fingerprint_unsupported_value'

export type ChatDispatchFingerprintResult =
  | { ok: true; fingerprint: string }
  | { ok: false; reasonCode: ChatDispatchFingerprintFailureReason }

type FingerprintFrame =
  | { kind: 'value'; value: unknown }
  | { kind: 'token'; value: string }
  | { kind: 'complete'; value: object }

class FingerprintBoundaryError extends Error {
  constructor(readonly reasonCode: ChatDispatchFingerprintFailureReason) {
    super(reasonCode)
  }
}

/**
 * Canonicalizes the complete renderer dispatch envelope without recursion.
 *
 * The encoding is intentionally stricter than JSON: it preserves explicit
 * `undefined`, sparse array holes, and negative zero, while rejecting values
 * that the provider request schema cannot safely or deterministically consume.
 */
export function fingerprintChatDispatchAdmission(value: unknown): ChatDispatchFingerprintResult {
  const hash = createHash('sha256')
  const seen = new WeakMap<object, { id: number; state: 'visiting' | 'complete' }>()
  const stack: FingerprintFrame[] = [{ kind: 'value', value }]
  let nextObjectId = 1

  const append = (token: string) => {
    hash.update(token, 'utf8')
  }

  const appendString = (tag: 's' | 'k', input: string) => {
    if (!isWellFormedUtf16(input)) {
      throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
    }
    const inputBytes = Buffer.byteLength(input, 'utf8')
    append(`${tag}${inputBytes}:`)
    append(input)
    append(';')
  }

  try {
    while (stack.length > 0) {
      const frame = stack.pop()!
      if (frame.kind === 'token') {
        append(frame.value)
        continue
      }
      if (frame.kind === 'complete') {
        const entry = seen.get(frame.value)
        if (!entry || entry.state !== 'visiting') {
          throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
        }
        entry.state = 'complete'
        continue
      }

      const candidate = frame.value
      if (candidate === null) {
        append('n;')
        continue
      }
      switch (typeof candidate) {
        case 'undefined':
          append('u;')
          continue
        case 'boolean':
          append(candidate ? 'b1;' : 'b0;')
          continue
        case 'string':
          appendString('s', candidate)
          continue
        case 'number':
          if (!Number.isFinite(candidate)) {
            throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
          }
          append(Object.is(candidate, -0) ? 'd-0;' : `d${candidate.toString()};`)
          continue
        case 'bigint':
        case 'function':
        case 'symbol':
          throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
        case 'object':
          break
        default:
          throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
      }

      const previous = seen.get(candidate)
      if (previous) {
        if (previous.state === 'visiting') {
          throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
        }
        append(`r${previous.id};`)
        continue
      }
      const objectId = nextObjectId
      nextObjectId += 1
      seen.set(candidate, { id: objectId, state: 'visiting' })

      if (Array.isArray(candidate)) {
        if (Object.getOwnPropertySymbols(candidate).length > 0) {
          throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
        }
        const enumerableKeys = Object.keys(candidate)
        if (Object.getOwnPropertyNames(candidate).length !== enumerableKeys.length + 1) {
          throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
        }
        for (const key of enumerableKeys) {
          if (!/^(0|[1-9]\d*)$/.test(key)) {
            throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
          }
          const index = Number(key)
          if (!Number.isSafeInteger(index) || index < 0 || index >= candidate.length) {
            throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
          }
        }
        append(`a${objectId}:${candidate.length}[`)
        stack.push({ kind: 'complete', value: candidate })
        stack.push({ kind: 'token', value: ']' })
        for (let index = candidate.length - 1; index >= 0; index -= 1) {
          const descriptor = Object.getOwnPropertyDescriptor(candidate, index)
          if (!descriptor) {
            stack.push({ kind: 'token', value: 'h;' })
            continue
          }
          if (!descriptor.enumerable || !('value' in descriptor)) {
            throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
          }
          stack.push({
            kind: 'value',
            value: descriptor.value,
          })
        }
        continue
      }

      const prototype = Object.getPrototypeOf(candidate)
      if (prototype !== Object.prototype && prototype !== null) {
        throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
      }
      if (Object.getOwnPropertySymbols(candidate).length > 0) {
        throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
      }
      const keys = Object.keys(candidate)
      if (Object.getOwnPropertyNames(candidate).length !== keys.length) {
        throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
      }
      keys.sort()
      append(`o${objectId}:${keys.length}{`)
      stack.push({ kind: 'complete', value: candidate })
      stack.push({ kind: 'token', value: '}' })
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index]!
        const descriptor = Object.getOwnPropertyDescriptor(candidate, key)
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
          throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
        }
        if (!isWellFormedUtf16(key)) {
          throw new FingerprintBoundaryError('chat_dispatch_fingerprint_unsupported_value')
        }
        stack.push({ kind: 'value', value: descriptor.value })
        const keyBytes = Buffer.byteLength(key, 'utf8')
        stack.push({ kind: 'token', value: `k${keyBytes}:${key};` })
      }
    }
    return { ok: true, fingerprint: hash.digest('hex') }
  } catch (error) {
    return {
      ok: false,
      reasonCode: error instanceof FingerprintBoundaryError
        ? error.reasonCode
        : 'chat_dispatch_fingerprint_unsupported_value',
    }
  }
}
