// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'crypto'

import {
  isStrictRuntimeCapabilityExecutionResult,
} from '../harness/runtime-control/runtime-capability-host-binding'
import {
  digestCanonicalRuntimeJson,
  snapshotCanonicalRuntimeJson,
  type CanonicalRuntimeJsonLimits,
} from '../harness/runtime-control/canonical-runtime-json'
import type { RuntimeCapabilityExecutionRequest, RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'

const DEFAULT_RECEIPT_TTL_MS = 30 * 60 * 1_000
const DEFAULT_MAX_PENDING_RECEIPTS = 512

interface PendingExecutionReceipt {
  expiresAt: number
  dispatchId: string
  sessionId: string
  capabilityIdentityDigest: string
  requestDigest?: string
  resultDigest?: string
  settledExecution?: Readonly<AuthenticatedRuntimeCapabilityExecution>
}

interface ReceiptExecutionInput {
  request: unknown
  result: unknown
}

interface ConsumeReceiptInput extends ReceiptExecutionInput {
  receipt: unknown
  dispatchId: unknown
  currentSessionId: unknown
}

interface ReserveReceiptInput {
  dispatchId: unknown
  sessionId: unknown
  capability: unknown
}

interface SettleReceiptInput extends ReceiptExecutionInput {
  receipt: unknown
  dispatchId: unknown
}

export interface AuthenticatedRuntimeCapabilityExecution {
  readonly request: RuntimeCapabilityExecutionRequest
  readonly result: RuntimeCapabilityExecutionResult
}

export class RuntimeCapabilityExecutionReceiptRegistry {
  private readonly ttlMs: number
  private readonly maxPending: number
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly fingerprintLimits: CanonicalRuntimeJsonLimits
  private readonly pending = new Map<string, PendingExecutionReceipt>()

  constructor(options: {
    ttlMs?: number
    maxPending?: number
    maxFingerprintDepth?: number
    maxFingerprintNodes?: number
    maxFingerprintBytes?: number
    now?: () => number
    randomId?: () => string
  } = {}) {
    this.ttlMs = positiveInteger(options.ttlMs, DEFAULT_RECEIPT_TTL_MS)
    this.maxPending = positiveInteger(options.maxPending, DEFAULT_MAX_PENDING_RECEIPTS)
    this.fingerprintLimits = {
      maxDepth: positiveInteger(options.maxFingerprintDepth),
      maxNodes: positiveInteger(options.maxFingerprintNodes),
      maxBytes: positiveInteger(options.maxFingerprintBytes),
    }
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? randomUUID
  }

  /**
   * Creates the inert, immutable JSON snapshot used to capture a dispatch
   * authority. This does not mint execution authority; only this registry's
   * private reserve/settle/consume relationship can do that.
   */
  snapshot<T>(value: T): Readonly<T> | null {
    return snapshotCanonicalRuntimeJson(value, this.fingerprintLimits)
  }

  reserve(input: ReserveReceiptInput): string | null {
    if (!isNonEmptyString(input.dispatchId) || !isNonEmptyString(input.sessionId)) {
      return null
    }
    const capability = snapshotCanonicalRuntimeJson(input.capability, this.fingerprintLimits)
    if (!isRecord(capability) || !hasRuntimeCapabilityIdentity(capability)) return null
    const capabilityIdentityDigest = fingerprintCapabilityIdentity(
      capability,
      this.fingerprintLimits,
    )
    if (!capabilityIdentityDigest) return null

    const now = this.now()
    this.pruneExpired(now)
    // Capacity is execution admission control. Never evict an outstanding
    // authority to make room for a new side effect.
    if (this.pending.size >= this.maxPending) return null

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const receipt = this.randomId()
      if (!isNonEmptyString(receipt) || this.pending.has(receipt)) {
        continue
      }
      this.pending.set(receipt, {
        expiresAt: now + this.ttlMs,
        dispatchId: input.dispatchId,
        sessionId: input.sessionId,
        capabilityIdentityDigest,
      })
      return receipt
    }
    return null
  }

  settle(input: SettleReceiptInput): boolean {
    if (!isNonEmptyString(input.receipt)) return false
    const now = this.now()
    this.pruneExpired(now)
    const pending = this.pending.get(input.receipt)
    if (!pending || pending.requestDigest || pending.resultDigest) return false

    // Settlement is one-shot. Burn the reservation before reading execution
    // payloads, then restore only a fully authenticated settled entry.
    this.pending.delete(input.receipt)
    if (!isNonEmptyString(input.dispatchId) || input.dispatchId !== pending.dispatchId) {
      return false
    }
    const execution = readReceiptExecution(input, this.fingerprintLimits)
    if (!execution || execution.request.sessionId !== pending.sessionId) return false
    const fingerprints = fingerprintExecution(execution, this.fingerprintLimits)
    if (!fingerprints || fingerprints.capabilityIdentityDigest !== pending.capabilityIdentityDigest) {
      return false
    }
    this.pending.set(input.receipt, {
      ...pending,
      requestDigest: fingerprints.requestDigest,
      resultDigest: fingerprints.resultDigest,
      settledExecution: execution,
    })
    return true
  }

  refreshReservation(receipt: unknown, dispatchId: unknown): boolean {
    if (!isNonEmptyString(receipt) || !isNonEmptyString(dispatchId)) return false
    const now = this.now()
    this.pruneExpired(now)
    const pending = this.pending.get(receipt)
    if (
      !pending
      || pending.dispatchId !== dispatchId
      || pending.requestDigest
      || pending.resultDigest
    ) return false
    pending.expiresAt = now + this.ttlMs
    return true
  }

  consume(input: ConsumeReceiptInput): AuthenticatedRuntimeCapabilityExecution | null {
    if (!isNonEmptyString(input.receipt)) {
      return null
    }
    const now = this.now()
    this.pruneExpired(now)
    const pending = this.pending.get(input.receipt)
    if (!pending || !pending.requestDigest || !pending.resultDigest || !pending.settledExecution) {
      return null
    }

    // A known receipt is a one-shot capability. Burn it before examining any
    // attacker-controlled execution fields so a failed/tampered attempt cannot
    // be retried with corrected data.
    this.pending.delete(input.receipt)

    if (
      !isNonEmptyString(input.dispatchId)
      || input.dispatchId !== pending.dispatchId
      || !isNonEmptyString(input.currentSessionId)
      || input.currentSessionId !== pending.sessionId
    ) {
      return null
    }
    if (
      input.request === pending.settledExecution.request
      && input.result === pending.settledExecution.result
    ) {
      return pending.settledExecution
    }
    const execution = readReceiptExecution(input, this.fingerprintLimits)
    if (!execution || execution.request.sessionId !== input.currentSessionId) {
      return null
    }
    const fingerprints = fingerprintExecution(execution, this.fingerprintLimits)
    const matches = Boolean(
      fingerprints
      && fingerprints.capabilityIdentityDigest === pending.capabilityIdentityDigest
      && fingerprints.requestDigest === pending.requestDigest
      && fingerprints.resultDigest === pending.resultDigest
    )
    return matches ? execution : null
  }

  discard(receipt: unknown): boolean {
    if (!isNonEmptyString(receipt)) {
      return false
    }
    this.pruneExpired(this.now())
    return this.pending.delete(receipt)
  }

  discardDispatch(dispatchId: unknown): number {
    if (!isNonEmptyString(dispatchId)) return 0
    this.pruneExpired(this.now())
    let discarded = 0
    for (const [key, receipt] of this.pending) {
      if (receipt.dispatchId !== dispatchId) continue
      this.pending.delete(key)
      discarded += 1
    }
    return discarded
  }

  private pruneExpired(now: number) {
    for (const [key, receipt] of this.pending) {
      if (receipt.expiresAt <= now) {
        this.pending.delete(key)
      }
    }
  }
}

function readReceiptExecution(
  input: ReceiptExecutionInput,
  limits: CanonicalRuntimeJsonLimits,
): Readonly<AuthenticatedRuntimeCapabilityExecution> | null {
  const request = snapshotCanonicalRuntimeJson(input.request, limits)
  const result = snapshotCanonicalRuntimeJson(input.result, limits)
  if (!isRecord(request) || !isRecord(request.capability)) {
    return null
  }
  if (!isNonEmptyString(request.sessionId)) {
    return null
  }
  if (!hasRuntimeCapabilityIdentity(request.capability)) {
    return null
  }
  if (!isStrictRuntimeCapabilityExecutionResult(result, request.capability)) {
    return null
  }
  return Object.freeze({
    request: request as unknown as RuntimeCapabilityExecutionRequest,
    result,
  })
}

function hasRuntimeCapabilityIdentity(value: Record<string, unknown>): value is Record<string, unknown> & RuntimeCapabilityEntry {
  return isNonEmptyString(value.id)
    && isNonEmptyString(value.name)
    && (value.kind === 'builtin.tool' || value.kind === 'mcp.tool' || value.kind === 'skill')
    && isRecord(value.sourceRef)
    && (value.sourceRef.kind === 'builtin' || value.sourceRef.kind === 'mcp' || value.sourceRef.kind === 'skill')
    && isNonEmptyString(value.sourceRef.id)
}

function fingerprintExecution(input: {
  request: RuntimeCapabilityExecutionRequest
  result: RuntimeCapabilityExecutionResult
}, limits: CanonicalRuntimeJsonLimits): {
  capabilityIdentityDigest: string
  requestDigest: string
  resultDigest: string
} | null {
  const capabilityIdentityDigest = fingerprintCapabilityIdentity(
    input.request.capability,
    limits,
  )
  const requestDigest = digestCanonicalRuntimeJson(input.request, limits)
  const resultDigest = digestCanonicalRuntimeJson(input.result, limits)
  return capabilityIdentityDigest && requestDigest && resultDigest
    ? { capabilityIdentityDigest, requestDigest, resultDigest }
    : null
}

function fingerprintCapabilityIdentity(
  capability: RuntimeCapabilityEntry,
  limits: CanonicalRuntimeJsonLimits,
): string | null {
  return digestCanonicalRuntimeJson({
    id: capability.id,
    name: capability.name,
    kind: capability.kind,
    sourceRef: {
      kind: capability.sourceRef.kind,
      id: capability.sourceRef.id,
    },
  }, limits)
}

function positiveInteger(value: number | undefined, fallback: number): number
function positiveInteger(value: number | undefined): number | undefined
function positiveInteger(value: number | undefined, fallback?: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim())
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
