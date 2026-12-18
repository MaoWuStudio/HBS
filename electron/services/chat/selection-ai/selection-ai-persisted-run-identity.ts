// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'

import {
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  type SelectionAiPersistedRunIdentityResponse,
} from '@shared/selection-ai/selectionAiPersistedRun'

const DEFAULT_IDENTITY_TTL_MS = 5 * 60_000
const DEFAULT_MAX_IDENTITIES = 256
const RANDOM_ID_ATTEMPTS = 4
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const identityClaimBrand: unique symbol = Symbol('selection-ai-persisted-run-identity-claim')
const unconsumedCreateAuthorities = new WeakMap<object, () => void>()

interface IssuedIdentityRecord {
  readonly requestId: string
  readonly newSessionId: string
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  consumedAtMs?: number
  claim?: Readonly<SelectionAiPersistedRunIdentityClaim>
}

export interface SelectionAiPersistedRunIdentityClaim {
  readonly [identityClaimBrand]: true
  readonly requestId: string
  readonly newSessionId: string
  readonly issuedAtMs: number
  readonly expiresAtMs: number
}

export type SelectionAiPersistedRunIdentityConsumeResult =
  | Readonly<{
      status: 'claimed'
      claim: Readonly<SelectionAiPersistedRunIdentityClaim>
    }>
  | Readonly<{
      status: 'consumed'
      requestId: string
      newSessionId: string
      consumedAtMs: number
      expiresAtMs: number
      claim: Readonly<SelectionAiPersistedRunIdentityClaim>
    }>
  | Readonly<{
      status: 'unavailable'
    }>

export interface SelectionAiPersistedRunIdentityRegistryOptions {
  readonly ttlMs?: number
  readonly maxIdentities?: number
  readonly now?: () => number
  readonly randomId?: () => string
}

/**
 * Main-owned, in-memory create authority for persisted Selection AI sessions.
 *
 * The outstanding reservation can retry admission until the database commits.
 * Once committed, durable exact replay owns the identity and the in-memory slot
 * is released immediately.
 */
export class SelectionAiPersistedRunIdentityRegistry {
  private readonly ttlMs: number
  private readonly maxIdentities: number
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly records = new Map<string, IssuedIdentityRecord>()
  private readonly issuedIds = new Set<string>()

  constructor(options: SelectionAiPersistedRunIdentityRegistryOptions = {}) {
    this.ttlMs = positiveSafeInteger(options.ttlMs, DEFAULT_IDENTITY_TTL_MS)
    this.maxIdentities = positiveSafeInteger(
      options.maxIdentities,
      DEFAULT_MAX_IDENTITIES,
    )
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? randomUUID
  }

  issue(): Readonly<SelectionAiPersistedRunIdentityResponse> | null {
    const issuedAtMs = readClock(this.now)
    if (!isSafeClock(issuedAtMs)) return null
    this.pruneExpired(issuedAtMs)
    if (this.records.size >= this.maxIdentities) return null

    const expiresAtMs = issuedAtMs + this.ttlMs
    if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= issuedAtMs) return null

    for (let attempt = 0; attempt < RANDOM_ID_ATTEMPTS; attempt += 1) {
      const requestId = this.issueUniqueId()
      if (!requestId) return null
      const newSessionId = this.issueUniqueId(requestId)
      if (!newSessionId) continue

      const record: IssuedIdentityRecord = {
        requestId,
        newSessionId,
        issuedAtMs,
        expiresAtMs,
      }
      this.records.set(requestId, record)
      this.issuedIds.add(requestId)
      this.issuedIds.add(newSessionId)
      return Object.freeze({
        schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
        requestId,
        newSessionId,
      })
    }
    return null
  }

  consume(value: unknown): SelectionAiPersistedRunIdentityConsumeResult {
    const now = readClock(this.now)
    if (!isSafeClock(now)) return UNAVAILABLE
    this.pruneExpired(now)

    const reference = readIdentityReference(value)
    if (!reference) return UNAVAILABLE
    const record = this.records.get(reference.requestId)
    if (!record || now < record.issuedAtMs || record.expiresAtMs <= now) return UNAVAILABLE
    if (
      record.requestId !== reference.requestId
      || record.newSessionId !== reference.newSessionId
    ) {
      return UNAVAILABLE
    }

    if (record.consumedAtMs !== undefined) {
      if (!record.claim) return UNAVAILABLE
      return Object.freeze({
        status: 'consumed',
        requestId: record.requestId,
        newSessionId: record.newSessionId,
        consumedAtMs: record.consumedAtMs,
        expiresAtMs: record.expiresAtMs,
        claim: record.claim,
      })
    }

    record.consumedAtMs = now
    const claim: SelectionAiPersistedRunIdentityClaim = Object.freeze({
      [identityClaimBrand]: true as const,
      requestId: record.requestId,
      newSessionId: record.newSessionId,
      issuedAtMs: record.issuedAtMs,
      expiresAtMs: record.expiresAtMs,
    })
    unconsumedCreateAuthorities.set(claim, () => this.release(record))
    record.claim = claim
    return Object.freeze({ status: 'claimed', claim })
  }

  private pruneExpired(now: number): void {
    for (const record of this.records.values()) if (record.expiresAtMs <= now) this.release(record)
  }

  private release(record: IssuedIdentityRecord): void {
    if (record.claim) unconsumedCreateAuthorities.delete(record.claim)
    if (this.records.get(record.requestId) !== record) return
    this.records.delete(record.requestId)
    this.issuedIds.delete(record.requestId)
    this.issuedIds.delete(record.newSessionId)
  }

  private issueUniqueId(excluded?: string): string | null {
    for (let attempt = 0; attempt < RANDOM_ID_ATTEMPTS; attempt += 1) {
      const candidate = normalizeUuid(readRandomId(this.randomId))
      if (
        candidate
        && candidate !== excluded
        && !this.issuedIds.has(candidate)
      ) {
        return candidate
      }
    }
    return null
  }
}

/**
 * One-shot Main-only handoff from the in-memory issuer into SQLite admission.
 * The private WeakMap makes a structurally similar object insufficient.
 */
export function validateSelectionAiPersistedRunCreateAuthority(
  value: unknown,
  expected: Readonly<{ requestId: string; newSessionId: string }>,
): value is Readonly<SelectionAiPersistedRunIdentityClaim> {
  if (!value || typeof value !== 'object' || !unconsumedCreateAuthorities.has(value)) {
    return false
  }
  const claim = value as Readonly<SelectionAiPersistedRunIdentityClaim>
  if (
    claim[identityClaimBrand] !== true
    || claim.requestId !== expected.requestId
    || claim.newSessionId !== expected.newSessionId
  ) {
    return false
  }
  return true
}

export function commitSelectionAiPersistedRunCreateAuthority(value: unknown): void {
  if (value && typeof value === 'object') {
    unconsumedCreateAuthorities.get(value)?.()
  }
}

const UNAVAILABLE: SelectionAiPersistedRunIdentityConsumeResult = Object.freeze({
  status: 'unavailable',
})

function readIdentityReference(value: unknown): {
  requestId: string
  newSessionId: string
} | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    if (
      Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== 2
    ) {
      return null
    }
    const requestIdDescriptor = Object.getOwnPropertyDescriptor(value, 'requestId')
    const newSessionIdDescriptor = Object.getOwnPropertyDescriptor(value, 'newSessionId')
    if (
      !requestIdDescriptor?.enumerable
      || !('value' in requestIdDescriptor)
      || !newSessionIdDescriptor?.enumerable
      || !('value' in newSessionIdDescriptor)
    ) {
      return null
    }
    const requestId = normalizeUuid(requestIdDescriptor.value)
    const newSessionId = normalizeUuid(newSessionIdDescriptor.value)
    if (!requestId || !newSessionId || requestId === newSessionId) return null
    return { requestId, newSessionId }
  } catch {
    return null
  }
}

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized === value && UUID_V4_PATTERN.test(normalized) ? normalized : null
}

function positiveSafeInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback
}

function isSafeClock(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function readClock(now: () => number): number {
  try {
    return now()
  } catch {
    return Number.NaN
  }
}

function readRandomId(randomId: () => string): unknown {
  try {
    return randomId()
  } catch {
    return null
  }
}
