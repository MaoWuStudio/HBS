// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'

const evidenceLedgerBoundaryBrand: unique symbol = Symbol('hbs-approval-review-evidence-ledger-boundary')
const evidenceLedgerSnapshotBrand: unique symbol = Symbol('hbs-approval-review-evidence-ledger-snapshot')

const MAX_ID_CHARS = 512
const DEFAULT_LEDGER_LIFETIME_MS = 2 * 60 * 60 * 1_000

export type HbsApprovalReviewMainEvidenceEntry = Readonly<{
  sequence: number
  kind: 'message' | 'reasoning' | 'tool_call' | 'tool_result'
  role: 'context_assistant' | 'context_tool'
  callId?: string
  toolName?: string
  content: string
  contentDigest: `sha256:${string}`
  previousDigest: `sha256:${string}`
  digest: `sha256:${string}`
}>

export interface HbsApprovalReviewEvidenceLedgerBoundary {
  readonly [evidenceLedgerBoundaryBrand]: true
}

interface EvidenceLedgerBoundaryClaims {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly turnId: string
  readonly sourceMessageId: string
  readonly sourceContentDigest: `sha256:${string}`
  readonly sessionGeneration: number
  readonly issuedAtMs: number
  readonly deadlineMs: number
  readonly identityDigest: `sha256:${string}`
  sequence: number
  headDigest: `sha256:${string}`
  entries: HbsApprovalReviewMainEvidenceEntry[]
  truncated: boolean
  state: 'active' | 'sealed' | 'revoked'
  readonly toolCalls: Map<string, string>
  readonly settledToolCalls: Set<string>
  snapshot?: Readonly<HbsApprovalReviewEvidenceLedgerSnapshot>
}

export interface HbsApprovalReviewEvidenceLedgerSnapshot {
  readonly [evidenceLedgerSnapshotBrand]: true
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly turnId: string
  readonly sourceMessageId: string
  readonly sourceContentDigest: `sha256:${string}`
  readonly sessionGeneration: number
  readonly identityDigest: `sha256:${string}`
  readonly sequence: number
  readonly headDigest: `sha256:${string}`
  readonly entries: readonly HbsApprovalReviewMainEvidenceEntry[]
  readonly truncated: boolean
  readonly digest: `sha256:${string}`
}

const issuedBoundaries = new WeakMap<object, EvidenceLedgerBoundaryClaims>()
const issuedSnapshots = new WeakSet<object>()
const activeBySession = new Map<string, Set<EvidenceLedgerBoundaryClaims>>()

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
}

function boundedId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized
    && normalized.length <= MAX_ID_CHARS
    && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : null
}

function boundedContent(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function resolveActiveClaims(
  boundary: unknown,
  nowMs = Date.now(),
): EvidenceLedgerBoundaryClaims | null {
  if (!boundary || typeof boundary !== 'object') return null
  const claims = issuedBoundaries.get(boundary)
  if (!claims || claims.state !== 'active') return null
  if (
    !Number.isSafeInteger(nowMs)
    || nowMs < claims.issuedAtMs
    || nowMs >= claims.deadlineMs
    || getMainSessionRuntimeAuthorityGeneration(claims.sessionId) !== claims.sessionGeneration
  ) {
    revokeClaims(claims)
    return null
  }
  return claims
}

function revokeClaims(claims: EvidenceLedgerBoundaryClaims): void {
  claims.state = 'revoked'
  claims.snapshot = undefined
  claims.entries = []
  claims.toolCalls.clear()
  claims.settledToolCalls.clear()
  const sessionLedgers = activeBySession.get(claims.sessionId)
  sessionLedgers?.delete(claims)
  if (sessionLedgers?.size === 0) activeBySession.delete(claims.sessionId)
}

function appendEntry(
  claims: EvidenceLedgerBoundaryClaims,
  input: Readonly<{
    kind: HbsApprovalReviewMainEvidenceEntry['kind']
    role: HbsApprovalReviewMainEvidenceEntry['role']
    callId?: string
    toolName?: string
    content: string
  }>,
): boolean {
  const sequence = claims.sequence + 1
  const semantic = {
    sequence,
    kind: input.kind,
    role: input.role,
    ...(input.callId ? { callId: input.callId } : {}),
    ...(input.toolName ? { toolName: input.toolName } : {}),
    content: input.content,
    contentDigest: sha256(input.content),
    previousDigest: claims.headDigest,
  } as const
  const entry = Object.freeze({
    ...semantic,
    digest: sha256(JSON.stringify(semantic)),
  })
  claims.sequence = sequence
  claims.headDigest = entry.digest
  claims.entries.push(entry)
  claims.snapshot = undefined
  return true
}

export function issueHbsApprovalReviewEvidenceLedgerBoundary(input: Readonly<{
  sessionId: unknown
  turnId: unknown
  sourceMessageId: unknown
  sourceContent: unknown
  nowMs?: number
  lifetimeMs?: number
}>): Readonly<HbsApprovalReviewEvidenceLedgerBoundary> | null {
  const sessionId = boundedId(input.sessionId)
  const turnId = boundedId(input.turnId)
  const sourceMessageId = boundedId(input.sourceMessageId)
  if (!sessionId || !turnId || !sourceMessageId || typeof input.sourceContent !== 'string') return null
  const nowMs = input.nowMs ?? Date.now()
  const lifetimeMs = input.lifetimeMs ?? DEFAULT_LEDGER_LIFETIME_MS
  const sessionGeneration = getMainSessionRuntimeAuthorityGeneration(sessionId)
  if (
    !Number.isSafeInteger(nowMs)
    || nowMs < 0
    || !Number.isSafeInteger(lifetimeMs)
    || lifetimeMs <= 0
    || sessionGeneration < 0
  ) return null
  const deadlineMs = nowMs + lifetimeMs
  if (!Number.isSafeInteger(deadlineMs)) return null
  const sourceContentDigest = sha256(input.sourceContent)
  const identity = {
    schemaVersion: 1 as const,
    sessionId,
    turnId,
    sourceMessageId,
    sourceContentDigest,
    sessionGeneration,
    issuedAtMs: nowMs,
    deadlineMs,
  }
  const identityDigest = sha256(JSON.stringify(identity))
  const claims: EvidenceLedgerBoundaryClaims = {
    ...identity,
    identityDigest,
    sequence: 0,
    headDigest: identityDigest,
    entries: [],
    truncated: false,
    state: 'active',
    toolCalls: new Map(),
    settledToolCalls: new Set(),
  }
  const boundary = Object.freeze(Object.create(null)) as HbsApprovalReviewEvidenceLedgerBoundary
  issuedBoundaries.set(boundary, claims)
  const sessionLedgers = activeBySession.get(sessionId) ?? new Set()
  sessionLedgers.add(claims)
  activeBySession.set(sessionId, sessionLedgers)
  return boundary
}

export function appendHbsApprovalReviewAssistantEvidence(
  boundary: unknown,
  contentInput: unknown,
): boolean {
  const claims = resolveActiveClaims(boundary)
  const content = boundedContent(contentInput)
  return Boolean(claims && content && appendEntry(claims, {
    kind: 'message',
    role: 'context_assistant',
    content,
  }))
}

export function appendHbsApprovalReviewReasoningEvidence(
  boundary: unknown,
  contentInput: unknown,
): boolean {
  const claims = resolveActiveClaims(boundary)
  const content = boundedContent(contentInput)
  return Boolean(claims && content && appendEntry(claims, {
    kind: 'reasoning',
    role: 'context_assistant',
    content,
  }))
}

export function appendHbsApprovalReviewToolCallEvidence(
  boundary: unknown,
  input: Readonly<{ callId: unknown; toolName: unknown; argumentsJson: unknown }>,
): boolean {
  const claims = resolveActiveClaims(boundary)
  const callId = boundedId(input.callId)
  const toolName = boundedId(input.toolName)
  const content = boundedContent(input.argumentsJson)
  if (!claims || !callId || !toolName || !content || claims.toolCalls.has(callId)) return false
  claims.toolCalls.set(callId, toolName)
  return appendEntry(claims, {
    kind: 'tool_call',
    role: 'context_tool',
    callId,
    toolName,
    content,
  })
}

export function appendHbsApprovalReviewToolResultEvidence(
  boundary: unknown,
  input: Readonly<{ callId: unknown; toolName: unknown; resultJson: unknown }>,
): boolean {
  const claims = resolveActiveClaims(boundary)
  const callId = boundedId(input.callId)
  const toolName = boundedId(input.toolName)
  const content = boundedContent(input.resultJson)
  if (
    !claims
    || !callId
    || !toolName
    || !content
    || claims.toolCalls.get(callId) !== toolName
    || claims.settledToolCalls.has(callId)
  ) return false
  claims.settledToolCalls.add(callId)
  return appendEntry(claims, {
    kind: 'tool_result',
    role: 'context_tool',
    callId,
    toolName,
    content,
  })
}

/** Reading the identity does not require materializing entries. The same
 * active-boundary, deadline and session generation checks apply on every read. */
export function readActiveApprovalReviewLedgerIdentity(boundary: unknown): EvidenceLedgerBoundaryClaims['identityDigest'] | null {
  return resolveActiveClaims(boundary)?.identityDigest ?? null
}

export function captureHbsApprovalReviewEvidenceLedgerSnapshot(
  boundary: unknown,
): Readonly<HbsApprovalReviewEvidenceLedgerSnapshot> | null {
  const claims = resolveActiveClaims(boundary)
  if (!claims) return null
  // Recheck lifetime and revocation above on every read. Only the immutable
  // evidence projection is reused until another entry is committed.
  if (claims.snapshot) return claims.snapshot
  const semantic = {
    schemaVersion: 1 as const,
    sessionId: claims.sessionId,
    turnId: claims.turnId,
    sourceMessageId: claims.sourceMessageId,
    sourceContentDigest: claims.sourceContentDigest,
    sessionGeneration: claims.sessionGeneration,
    identityDigest: claims.identityDigest,
    sequence: claims.sequence,
    headDigest: claims.headDigest,
    entries: Object.freeze([...claims.entries]),
    truncated: claims.truncated,
  }
  const snapshot = Object.freeze({
    [evidenceLedgerSnapshotBrand]: true as const,
    ...semantic,
    digest: sha256(JSON.stringify(semantic)),
  })
  issuedSnapshots.add(snapshot)
  claims.snapshot = snapshot
  return snapshot
}

export function revalidateHbsApprovalReviewEvidenceLedgerSnapshot(
  boundary: unknown,
  snapshot: unknown,
): snapshot is Readonly<HbsApprovalReviewEvidenceLedgerSnapshot> {
  if (!snapshot || typeof snapshot !== 'object' || !issuedSnapshots.has(snapshot)) return false
  const refreshed = captureHbsApprovalReviewEvidenceLedgerSnapshot(boundary)
  return refreshed?.digest === (snapshot as HbsApprovalReviewEvidenceLedgerSnapshot).digest
}

export function sealHbsApprovalReviewEvidenceLedgerBoundary(boundary: unknown): boolean {
  if (!boundary || typeof boundary !== 'object') return false
  const claims = issuedBoundaries.get(boundary)
  if (!claims || claims.state !== 'active') return false
  claims.state = 'sealed'
  const sessionLedgers = activeBySession.get(claims.sessionId)
  sessionLedgers?.delete(claims)
  if (sessionLedgers?.size === 0) activeBySession.delete(claims.sessionId)
  return true
}

export function revokeHbsApprovalReviewEvidenceLedgerBoundary(boundary: unknown): boolean {
  if (!boundary || typeof boundary !== 'object') return false
  const claims = issuedBoundaries.get(boundary)
  if (!claims || claims.state === 'revoked') return false
  revokeClaims(claims)
  return true
}

export function revokeHbsApprovalReviewEvidenceLedgersForSession(sessionIdInput: unknown): void {
  const sessionId = boundedId(sessionIdInput)
  if (!sessionId) return
  for (const claims of [...(activeBySession.get(sessionId) ?? [])]) revokeClaims(claims)
}

export function revokeAllHbsApprovalReviewEvidenceLedgers(): void {
  for (const sessionId of [...activeBySession.keys()]) {
    revokeHbsApprovalReviewEvidenceLedgersForSession(sessionId)
  }
}
