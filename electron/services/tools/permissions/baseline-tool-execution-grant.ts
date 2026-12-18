// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { types } from 'node:util'

import type { HbsTurnPermissionState } from './turn-permission-state'
import { isIssuedHbsTurnPermissionState } from './turn-permission-state'

const baselineGrantBrand: unique symbol = Symbol('hbs-baseline-tool-execution-grant')
const issuedBaselineGrants = new WeakSet<object>()
const consumedBaselineGrants = new WeakSet<object>()
const frozenArgsDigestCache = new WeakMap<object, Map<string, `sha256:${string}`>>()

export interface HbsBaselineToolExecutionGrant {
  readonly [baselineGrantBrand]: true
  readonly schemaVersion: 1
  readonly kind: 'baseline_profile'
  readonly sessionId: string
  readonly turnId: string
  readonly principalId: string
  readonly providerToolCallIdentity: string
  readonly capabilityId: string
  readonly invocationDigest: `sha256:${string}`
  readonly permissionStateDigest: `sha256:${string}`
  readonly environmentId: string
  readonly environmentProfileDigest: `sha256:${string}`
  readonly issuedAt: string
}

function normalizeIdentity(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : undefined
}

function preserveProviderToolCallIdentity(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function issueHbsBaselineToolExecutionGrant(input: Readonly<{
  permissionState: Readonly<HbsTurnPermissionState>
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
  now?: Date
}>): Readonly<HbsBaselineToolExecutionGrant> | null {
  if (!isIssuedHbsTurnPermissionState(input.permissionState)) return null
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  if (providerToolCallIdentity === undefined || !capabilityId) return null
  const invocationDigest = createHbsToolInvocationDigest(capabilityId, input.args)
  if (!invocationDigest) return null
  const grant: HbsBaselineToolExecutionGrant = Object.freeze({
    [baselineGrantBrand]: true as const,
    schemaVersion: 1,
    kind: 'baseline_profile',
    sessionId: input.permissionState.sessionId,
    turnId: input.permissionState.turnId,
    principalId: input.permissionState.principalId,
    providerToolCallIdentity,
    capabilityId,
    invocationDigest,
    permissionStateDigest: input.permissionState.stateDigest,
    environmentId: input.permissionState.environmentId,
    environmentProfileDigest: input.permissionState.environmentProfileDigest,
    issuedAt: (input.now ?? new Date()).toISOString(),
  })
  issuedBaselineGrants.add(grant)
  return grant
}

export function consumeHbsBaselineToolExecutionGrant(input: Readonly<{
  grant: unknown
  permissionState: Readonly<HbsTurnPermissionState>
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
}>): boolean {
  const grant = input.grant
  if (
    !grant
    || typeof grant !== 'object'
    || !issuedBaselineGrants.has(grant)
    || consumedBaselineGrants.has(grant)
    || !isIssuedHbsTurnPermissionState(input.permissionState)
  ) return false
  const candidate = grant as HbsBaselineToolExecutionGrant
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  const invocationDigest = capabilityId
    ? createHbsToolInvocationDigest(capabilityId, input.args)
    : null
  if (
    providerToolCallIdentity === undefined
    || !capabilityId
    || !invocationDigest
    || candidate.kind !== 'baseline_profile'
    || candidate.sessionId !== input.permissionState.sessionId
    || candidate.turnId !== input.permissionState.turnId
    || candidate.principalId !== input.permissionState.principalId
    || candidate.permissionStateDigest !== input.permissionState.stateDigest
    || candidate.environmentId !== input.permissionState.environmentId
    || candidate.environmentProfileDigest !== input.permissionState.environmentProfileDigest
    || candidate.providerToolCallIdentity !== providerToolCallIdentity
    || candidate.capabilityId !== capabilityId
    || candidate.invocationDigest !== invocationDigest
  ) return false
  consumedBaselineGrants.add(grant)
  return true
}

export function isIssuedHbsBaselineToolExecutionGrant(
  value: unknown,
): value is Readonly<HbsBaselineToolExecutionGrant> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedBaselineGrants.has(value as object)
}

export function createHbsToolInvocationDigest(
  capabilityId: unknown,
  args: unknown,
): `sha256:${string}` | null {
  const normalizedCapabilityId = normalizeIdentity(capabilityId)
  if (!normalizedCapabilityId) return null
  const objectArgs = args !== null && typeof args === 'object' ? args : null
  if (objectArgs) {
    const cached = frozenArgsDigestCache.get(objectArgs)?.get(normalizedCapabilityId)
    if (cached) return cached
  }
  const root = Object.freeze({ capabilityId: normalizedCapabilityId, args })
  const traversalState = {
    cacheable: Boolean(objectArgs && Object.isFrozen(objectArgs) && !types.isProxy(objectArgs)),
  }
  const hash = createHash('sha256')
  if (!updateCanonicalInvocationHash(hash, root, traversalState)) return null
  const digest: `sha256:${string}` = `sha256:${hash.digest('hex')}`
  if (objectArgs && traversalState.cacheable) {
    let byCapability = frozenArgsDigestCache.get(objectArgs)
    if (!byCapability) {
      byCapability = new Map()
      frozenArgsDigestCache.set(objectArgs, byCapability)
    }
    byCapability.set(normalizedCapabilityId, digest)
  }
  return digest
}

type CanonicalHashFrame =
  | Readonly<{ kind: 'value'; value: unknown }>
  | Readonly<{ kind: 'token'; value: string }>
  | Readonly<{ kind: 'leave'; value: object }>

function updateCanonicalInvocationHash(
  hash: ReturnType<typeof createHash>,
  root: object,
  traversalState: { cacheable: boolean },
): boolean {
  const active = new WeakSet<object>()
  const stack: CanonicalHashFrame[] = [{ kind: 'value', value: root }]
  while (stack.length > 0) {
    const frame = stack.pop()!
    if (frame.kind === 'token') {
      hash.update(frame.value, 'utf8')
      continue
    }
    if (frame.kind === 'leave') {
      active.delete(frame.value)
      continue
    }
    const value = frame.value
    if (value === null) {
      hash.update('null;', 'utf8')
      continue
    }
    if (typeof value === 'string') {
      hash.update(`string:${Buffer.byteLength(value, 'utf8')}:`, 'utf8')
      hash.update(value, 'utf8')
      hash.update(';', 'utf8')
      continue
    }
    if (typeof value === 'boolean') {
      hash.update(value ? 'boolean:1;' : 'boolean:0;', 'utf8')
      continue
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return false
      hash.update(`number:${Object.is(value, -0) ? '-0' : String(value)};`, 'utf8')
      continue
    }
    if (typeof value !== 'object' || active.has(value)) return false
    if (traversalState.cacheable && value !== root && (!Object.isFrozen(value) || types.isProxy(value))) {
      traversalState.cacheable = false
    }
    const prototype = Object.getPrototypeOf(value)
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype) return false
      const keys = Object.keys(value)
      if (keys.length !== value.length) return false
      const items: unknown[] = []
      for (let index = 0; index < value.length; index += 1) {
        if (traversalState.cacheable && value !== root) {
          const descriptor = Object.getOwnPropertyDescriptor(value, index)
          if (!descriptor || !('value' in descriptor)) traversalState.cacheable = false
        }
        if (!(index in value) || value[index] === undefined) return false
        items.push(value[index])
      }
      active.add(value)
      stack.push({ kind: 'leave', value }, { kind: 'token', value: '];' })
      for (let index = items.length - 1; index >= 0; index -= 1) {
        stack.push({ kind: 'value', value: items[index] })
      }
      stack.push({ kind: 'token', value: `array:${items.length}:[` })
      continue
    }
    if (prototype !== Object.prototype && prototype !== null) return false
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    const entries: Array<{ key: string; value: unknown }> = []
    for (const key of keys) {
      if (traversalState.cacheable && value !== root) {
        const descriptor = Object.getOwnPropertyDescriptor(record, key)
        if (!descriptor || !('value' in descriptor)) traversalState.cacheable = false
      }
      const entryValue = record[key]
      if (entryValue === undefined) return false
      entries.push({ key, value: entryValue })
    }
    active.add(value)
    stack.push({ kind: 'leave', value }, { kind: 'token', value: '};' })
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!
      stack.push(
        { kind: 'value', value: entry.value },
        { kind: 'token', value: `key:${Buffer.byteLength(entry.key, 'utf8')}:${entry.key};` },
      )
    }
    stack.push({ kind: 'token', value: `object:${entries.length}:{` })
  }
  return true
}
