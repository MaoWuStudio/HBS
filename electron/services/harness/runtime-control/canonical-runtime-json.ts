// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

/** Optional caller-owned resource policy; ordinary tool results have no implicit budget. */
export interface CanonicalRuntimeJsonLimits {
  readonly maxDepth?: number
  readonly maxNodes?: number
  readonly maxBytes?: number
}

export type CanonicalRuntimeJsonCloneResult =
  | { ok: true; value: unknown }
  | { ok: false }

const frozenCanonicalJsonValues = new WeakSet<object>()

function hasExplicitLimits(limits?: CanonicalRuntimeJsonLimits): boolean {
  return Boolean(
    limits
    && (
      limits.maxDepth !== undefined
      || limits.maxNodes !== undefined
      || limits.maxBytes !== undefined
    ),
  )
}

export function snapshotCanonicalRuntimeJson<T>(
  value: T,
  limits?: CanonicalRuntimeJsonLimits,
): Readonly<T> | null {
  if (!hasExplicitLimits(limits) && typeof value === 'object' && value !== null && frozenCanonicalJsonValues.has(value)) {
    return value as Readonly<T>
  }
  const result = walkRuntimeJson(value, { clone: true, freeze: true, limits })
  return result.ok ? result.value as Readonly<T> : null
}

export function cloneCanonicalRuntimeJson(
  value: unknown,
  limits?: CanonicalRuntimeJsonLimits,
): CanonicalRuntimeJsonCloneResult {
  return walkRuntimeJson(value, { clone: true, limits })
}

/** Strict data-only validation shared by snapshots and the Host envelope validator. */
export function isCanonicalRuntimeJson(value: unknown): boolean {
  if (typeof value === 'object' && value !== null && frozenCanonicalJsonValues.has(value)) {
    return true
  }
  return walkRuntimeJson(value, {}).ok
}

export function digestCanonicalRuntimeJson(
  value: unknown,
  limits?: CanonicalRuntimeJsonLimits,
): string | null {
  const hash = createHash('sha256')
  let bytes = 0
  const result = walkRuntimeJson(value, {
    limits,
    write(chunk) {
      bytes += Buffer.byteLength(chunk, 'utf8')
      if (limits?.maxBytes !== undefined && bytes > limits.maxBytes) throw new Error('canonical_json_budget_exceeded')
      hash.update(chunk)
    },
  })
  return result.ok ? hash.digest('hex') : null
}

/** Keep the existing type-tagged digest representation for durable replay identities. */
function walkRuntimeJson(value: unknown, options: {
  clone?: boolean
  freeze?: boolean
  limits?: CanonicalRuntimeJsonLimits
  write?: (chunk: string) => void
}): CanonicalRuntimeJsonCloneResult {
  type Frame = {
    source: object
    target: unknown[] | Record<string, unknown>
    array: boolean
    keys: string[] | null
    length: number
    index: number
    depth: number
    closeEntry: boolean
  }
  const frames: Frame[] = []
  const ancestors = new WeakSet<object>()
  const state = { nodes: 0, bytes: 0 }
  const write = options.write
  const account = (bytes: number) => {
    state.bytes += bytes
    if (options.limits?.maxBytes !== undefined && state.bytes > options.limits.maxBytes) throw new Error('canonical_json_budget_exceeded')
  }
  const enter = (current: unknown, depth: number): unknown => {
    state.nodes += 1
    account(8)
    if ((options.limits?.maxNodes !== undefined && state.nodes > options.limits.maxNodes)
        || (options.limits?.maxDepth !== undefined && depth > options.limits.maxDepth)) throw new Error('canonical_json_budget_exceeded')
    if (current === null || typeof current === 'boolean') {
      write?.(current === null ? '["null"]' : `["boolean",${current}]`)
      return current
    }
    if (typeof current === 'string') {
      if (options.limits) account(Buffer.byteLength(current, 'utf8'))
      if (write) write(`["string",${JSON.stringify(current)}]`)
      return current
    }
    if (typeof current === 'number' && Number.isFinite(current)) {
      if (write) write(`["number",${JSON.stringify(Object.is(current, -0) ? '-0' : String(current))}]`)
      return current
    }
    if (typeof current !== 'object' || ancestors.has(current)) throw new TypeError('Invalid cyclic or non-JSON value.')
    const array = Array.isArray(current)
    const prototype = Object.getPrototypeOf(current)
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new TypeError('Invalid JSON prototype.')
    if (Object.getOwnPropertySymbols(current).length > 0) throw new TypeError('Invalid JSON key.')
    let keys: string[] | null = null
    let length: number
    if (array) {
      if (Object.getOwnPropertyNames(current).length !== current.length + 1) throw new TypeError('Invalid JSON array.')
      length = current.length
    } else {
      const rawKeys = Object.keys(current)
      if (Object.getOwnPropertyNames(current).length !== rawKeys.length) throw new TypeError('Invalid JSON property.')
      keys = []
      for (const key of rawKeys) {
        const descriptor = Object.getOwnPropertyDescriptor(current, key)
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new TypeError('Invalid JSON property.')
        if (descriptor.value === undefined) continue
        keys.push(key)
      }
      keys.sort()
      length = keys.length
    }
    const target = options.clone ? array ? new Array(length) : Object.create(null) as Record<string, unknown> : current as Frame['target']
    ancestors.add(current)
    frames.push({ source: current, target, array, keys, length, index: 0, depth, closeEntry: false })
    write?.(array ? '["array",[' : '["object",[')
    return target
  }
  try {
    const result = enter(value, 0)
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!
      if (frame.closeEntry) { write?.(']'); frame.closeEntry = false }
      if (frame.index === frame.length) {
        write?.(']]')
        if (options.freeze) {
          Object.freeze(frame.target)
          if (options.clone) frozenCanonicalJsonValues.add(frame.target)
        }
        ancestors.delete(frame.source)
        frames.pop()
        continue
      }
      const currentIndex = frame.index++
      if (frame.array) {
        const descriptor = Object.getOwnPropertyDescriptor(frame.source, currentIndex)
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new TypeError('Invalid JSON property.')
        if (frame.index > 1) write?.(',')
        const child = enter(descriptor.value, frame.depth + 1)
        if (options.clone) (frame.target as unknown[])[currentIndex] = child
      } else {
        const key = frame.keys![currentIndex]!
        const descriptor = Object.getOwnPropertyDescriptor(frame.source, key)
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new TypeError('Invalid JSON property.')
        if (frame.index > 1) write?.(',')
        if (options.limits) account(Buffer.byteLength(key, 'utf8'))
        if (write) write(`[${JSON.stringify(key)},`)
        frame.closeEntry = true
        const child = enter(descriptor.value, frame.depth + 1)
        if (options.clone) (frame.target as Record<string, unknown>)[key] = child
      }
    }
    return { ok: true, value: result }
  } catch {
    return { ok: false }
  }
}

export function deepFreezeCanonicalRuntimeJson<T>(value: T): T {
  const pending: unknown[] = [value]
  const seen = new WeakSet<object>()
  while (pending.length > 0) {
    const current = pending.pop()
    if (!current || typeof current !== 'object' || seen.has(current) || frozenCanonicalJsonValues.has(current)) continue
    seen.add(current)
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        pending.push(current[index])
      }
    } else {
      for (const entry of Object.values(current as Record<string, unknown>)) {
        pending.push(entry)
      }
    }
    Object.freeze(current)
  }
  return value
}
