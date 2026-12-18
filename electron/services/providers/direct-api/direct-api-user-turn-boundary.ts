// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import {
  issueMainAdmittedUserTurnBoundary,
  type MainAdmittedUserTurnBoundaryToken,
} from '@shared/runtime/context/mainAdmittedUserTurnBoundary'

import {
  getLatestUserMessage,
  getSessionSecurityInstanceId,
  type DbMessage,
} from '../../persistence/database/app-database'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'

// Stable compatibility identity: this literal participates in durable boundary
// fingerprints and therefore intentionally retains its historical value.
const DIRECT_API_USER_TURN_BOUNDARY_SCHEMA = 'hbs.openai-compatible.direct-api-user-turn-boundary'
const DIRECT_API_USER_TURN_BOUNDARY_VERSION = 1
const MAX_SESSION_ID_CHARS = 512
const MAX_MESSAGE_ID_CHARS = 512

declare const directApiMutationPolicyBrand: unique symbol

/**
 * Opaque Main-process proof that a Direct API dispatch is rooted in a
 * persisted chat message. Runtime authenticity is held in a private WeakMap;
 * a renderer-cloned or structurally similar object is never accepted.
 */
export type DirectApiUserTurnBoundaryToken = MainAdmittedUserTurnBoundaryToken

/** Manager-authored, opaque policy consumed by the shared Host dispatcher. */
export interface DirectApiMutationPolicyToken {
  readonly [directApiMutationPolicyBrand]: true
}

export type DirectApiUserTurnBoundarySource = {
  readonly kind: 'persisted_user_message'
  readonly messageId: string
  /** Exact renderer-visible content persisted for this user turn. */
  readonly expectedContent: string
}

export interface DirectApiUserTurnBoundaryClaims {
  readonly requestBoundaryId: string
  readonly sessionId: string
  readonly sourceMessageId: string
  readonly sourceKind: DirectApiUserTurnBoundarySource['kind']
  readonly sourceTimestamp: number
  readonly authorizationAnchorUserMessageId: string
  readonly authorizationAnchorUserTimestamp: number
  readonly userContentFingerprint: string
  readonly sessionSecurityInstanceDigest: `sha256:${string}`
}

export type DirectApiMutationPolicyDecision =
  | 'unmanaged'
  | 'allow'
  | 'deny'

interface MutationPolicyClaims {
  readonly allowMutations: boolean
  readonly requestBoundaryId?: string
  readonly boundaryToken?: DirectApiUserTurnBoundaryToken
}

interface DirectApiUserTurnBoundaryRecord {
  readonly claims: Readonly<DirectApiUserTurnBoundaryClaims>
  readonly source: Readonly<DirectApiUserTurnBoundarySource>
  readonly sessionSecurityInstanceId: string
  readonly lifecycleGeneration: number
}

const boundaryClaimsByToken = new WeakMap<object, DirectApiUserTurnBoundaryRecord>()
const mutationPolicyClaimsByToken = new WeakMap<object, MutationPolicyClaims>()

function boundedId(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized && normalized.length <= maxChars ? normalized : null
}

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

function persistedTimestamp(row: Readonly<DbMessage>): number | null {
  return Number.isSafeInteger(row.timestamp) && row.timestamp >= 0 ? row.timestamp : null
}

interface PersistedBoundaryEvidence {
  readonly sourceRow: Readonly<DbMessage>
  readonly authorizationAnchorUserRow: Readonly<DbMessage>
  readonly userContentFingerprint: string
}

function findExactPersistedLatestUser(
  row: Readonly<DbMessage> | null,
  sessionId: string,
  source: Readonly<DirectApiUserTurnBoundarySource>,
): Readonly<PersistedBoundaryEvidence> | null {
  const messageId = boundedId(source.messageId, MAX_MESSAGE_ID_CHARS)
  if (
    !messageId
    || !row
    || row.sessionId !== sessionId
    || row.id !== messageId
    || row.role !== 'user'
    || row.content !== source.expectedContent
    || persistedTimestamp(row) === null
  ) return null
  return Object.freeze({
    sourceRow: row,
    authorizationAnchorUserRow: row,
    userContentFingerprint: sha256(row.content),
  })
}

function findExactPersistedSource(
  rows: readonly Readonly<DbMessage>[],
  sessionId: string,
  source: Readonly<DirectApiUserTurnBoundarySource>,
): Readonly<PersistedBoundaryEvidence> | null {
  const messageId = boundedId(source.messageId, MAX_MESSAGE_ID_CHARS)
  if (!messageId) return null
  let matchingRows = 0
  let latestUser: Readonly<DbMessage> | null = null
  for (const row of rows) {
    if (row.sessionId !== sessionId) return null
    if (row.id === messageId) matchingRows += 1
    if (row.role === 'user') latestUser = row
  }
  if (matchingRows !== 1) return null
  return findExactPersistedLatestUser(latestUser, sessionId, source)
}

function createBoundaryClaims(
  sessionId: string,
  evidence: Readonly<PersistedBoundaryEvidence>,
  source: Readonly<DirectApiUserTurnBoundarySource>,
  sessionSecurityInstanceId: string,
): DirectApiUserTurnBoundaryClaims {
  const sourceTimestamp = persistedTimestamp(evidence.sourceRow)!
  const authorizationAnchorUserTimestamp = persistedTimestamp(
    evidence.authorizationAnchorUserRow,
  )!
  const requestBoundaryId = sha256(JSON.stringify({
    schema: DIRECT_API_USER_TURN_BOUNDARY_SCHEMA,
    version: DIRECT_API_USER_TURN_BOUNDARY_VERSION,
    sessionId,
    sourceMessageId: evidence.sourceRow.id,
    sourceKind: source.kind,
    sourceTimestamp,
    userContentFingerprint: evidence.userContentFingerprint,
    sessionSecurityInstanceDigest: sha256(sessionSecurityInstanceId),
  }))
  return Object.freeze({
    requestBoundaryId,
    sessionId,
    sourceMessageId: evidence.sourceRow.id,
    sourceKind: source.kind,
    sourceTimestamp,
    authorizationAnchorUserMessageId: evidence.authorizationAnchorUserRow.id,
    authorizationAnchorUserTimestamp,
    userContentFingerprint: evidence.userContentFingerprint,
    sessionSecurityInstanceDigest: sha256(sessionSecurityInstanceId),
  })
}

function issueDirectApiUserTurnBoundaryFromEvidence(input: Readonly<{
  sessionId: string
  evidence: Readonly<PersistedBoundaryEvidence>
  source: Readonly<DirectApiUserTurnBoundarySource>
  sessionSecurityInstanceId: string
  lifecycleGeneration: number
}>): DirectApiUserTurnBoundaryToken | null {
  if (
    getSessionSecurityInstanceId(input.sessionId) !== input.sessionSecurityInstanceId
    || getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.lifecycleGeneration
  ) return null
  const token = issueMainAdmittedUserTurnBoundary({
    sessionId: input.sessionId,
    userMessageId: input.evidence.authorizationAnchorUserRow.id,
    userTimestamp: input.evidence.authorizationAnchorUserRow.timestamp,
    userContentFingerprint: input.evidence.userContentFingerprint,
  })
  if (!token) return null
  boundaryClaimsByToken.set(token, Object.freeze({
    claims: createBoundaryClaims(
      input.sessionId,
      input.evidence,
      input.source,
      input.sessionSecurityInstanceId,
    ),
    source: Object.freeze({ ...input.source }),
    sessionSecurityInstanceId: input.sessionSecurityInstanceId,
    lifecycleGeneration: input.lifecycleGeneration,
  }))
  return token
}

function issueDirectApiUserTurnBoundaryFromRows(input: Readonly<{
  sessionId: string
  messages: readonly Readonly<DbMessage>[]
  source: Readonly<DirectApiUserTurnBoundarySource>
  sessionSecurityInstanceId: string
  lifecycleGeneration: number
}>): DirectApiUserTurnBoundaryToken | null {
  const sessionId = boundedId(input.sessionId, MAX_SESSION_ID_CHARS)
  if (!sessionId) return null
  if (typeof input.source.expectedContent !== 'string') return null
  const evidence = findExactPersistedSource(input.messages, sessionId, input.source)
  if (!evidence) return null
  return issueDirectApiUserTurnBoundaryFromEvidence({
    sessionId,
    evidence,
    source: input.source,
    sessionSecurityInstanceId: input.sessionSecurityInstanceId,
    lifecycleGeneration: input.lifecycleGeneration,
  })
}

function revalidateDirectApiUserTurnBoundaryRecord(
  record: Readonly<DirectApiUserTurnBoundaryRecord>,
): boolean {
  const claims = record.claims
  let currentSessionSecurityInstanceId: string | null
  try {
    currentSessionSecurityInstanceId = getSessionSecurityInstanceId(claims.sessionId)
  } catch {
    return false
  }
  if (
    getMainSessionRuntimeAuthorityGeneration(claims.sessionId) !== record.lifecycleGeneration
    || currentSessionSecurityInstanceId !== record.sessionSecurityInstanceId
  ) return false
  let latestUser: Readonly<DbMessage> | null
  try {
    latestUser = getLatestUserMessage(claims.sessionId)
  } catch {
    return false
  }
  const evidence = findExactPersistedLatestUser(latestUser, claims.sessionId, record.source)
  if (!evidence) return false
  return evidence.sourceRow.id === claims.sourceMessageId
    && persistedTimestamp(evidence.sourceRow) === claims.sourceTimestamp
    && evidence.authorizationAnchorUserRow.id === claims.authorizationAnchorUserMessageId
    && persistedTimestamp(evidence.authorizationAnchorUserRow) === claims.authorizationAnchorUserTimestamp
    && evidence.userContentFingerprint === claims.userContentFingerprint
}

/**
 * Issues a fresh opaque token after re-reading the persisted Main database.
 * Re-issuing after restart produces a new token but the same stable boundary
 * id for the same immutable user-message identity.
 */
export function issueDirectApiUserTurnBoundary(input: Readonly<{
  sessionId: string
  source: Readonly<DirectApiUserTurnBoundarySource>
}>): DirectApiUserTurnBoundaryToken | null {
  const sessionId = boundedId(input.sessionId, MAX_SESSION_ID_CHARS)
  if (!sessionId) return null
  const lifecycleGeneration = getMainSessionRuntimeAuthorityGeneration(sessionId)
  let sessionSecurityInstanceId: string | null
  try {
    sessionSecurityInstanceId = getSessionSecurityInstanceId(sessionId)
  } catch {
    return null
  }
  if (lifecycleGeneration < 0 || !sessionSecurityInstanceId) return null
  let latestUser: Readonly<DbMessage> | null
  try {
    latestUser = getLatestUserMessage(sessionId)
  } catch {
    // Storage absence or corruption cannot be downgraded into mutation
    // authority. The Manager will install a deny policy for this dispatch.
    return null
  }
  if (typeof input.source.expectedContent !== 'string') return null
  const evidence = findExactPersistedLatestUser(latestUser, sessionId, input.source)
  if (!evidence) return null
  return issueDirectApiUserTurnBoundaryFromEvidence({
    sessionId,
    evidence,
    source: input.source,
    sessionSecurityInstanceId,
    lifecycleGeneration,
  })
}

/** Main-process/test seam for deterministic persistence snapshots. */
export function issueDirectApiUserTurnBoundaryFromMainSnapshot(input: Readonly<{
  sessionId: string
  messages: readonly Readonly<DbMessage>[]
  source: Readonly<DirectApiUserTurnBoundarySource>
  sessionSecurityInstanceId: string
  lifecycleGeneration?: number
}>): DirectApiUserTurnBoundaryToken | null {
  return issueDirectApiUserTurnBoundaryFromRows({
    ...input,
    lifecycleGeneration: input.lifecycleGeneration
      ?? getMainSessionRuntimeAuthorityGeneration(input.sessionId),
  })
}

export function resolveDirectApiUserTurnBoundary(
  rawToken: unknown,
  expected: Readonly<{
    sessionId: string
    currentUserContent?: string
  }>,
): Readonly<DirectApiUserTurnBoundaryClaims> | null {
  if (!rawToken || typeof rawToken !== 'object') return null
  const record = boundaryClaimsByToken.get(rawToken)
  const claims = record?.claims
  if (!record || !claims || claims.sessionId !== expected.sessionId) return null
  if (
    typeof expected.currentUserContent !== 'string'
    || sha256(expected.currentUserContent) !== claims.userContentFingerprint
    || !revalidateDirectApiUserTurnBoundaryRecord(record)
  ) return null
  return claims
}

/**
 * Converts an ingress boundary proof into a narrower execution policy. A deny
 * token is still branded so the dispatcher can distinguish a managed denial
 * from legacy/internal callers that do not participate in this boundary yet.
 */
export function authorizeDirectApiMutationPolicy(
  rawBoundaryToken: unknown,
  expected: Readonly<{
    sessionId: string
    currentUserContent?: string
  }>,
): Readonly<{
  boundary: Readonly<DirectApiUserTurnBoundaryClaims> | null
  mutationPolicy: DirectApiMutationPolicyToken
}> {
  const boundary = resolveDirectApiUserTurnBoundary(rawBoundaryToken, expected)
  const mutationPolicy = Object.freeze(Object.create(null)) as DirectApiMutationPolicyToken
  mutationPolicyClaimsByToken.set(mutationPolicy, Object.freeze(boundary
    ? {
        allowMutations: true,
        requestBoundaryId: boundary.requestBoundaryId,
        boundaryToken: rawBoundaryToken as DirectApiUserTurnBoundaryToken,
      }
    : { allowMutations: false }))
  return Object.freeze({ boundary, mutationPolicy })
}

/**
 * Resolves the Manager policy at the shared Dispatcher boundary. Undefined is
 * an explicitly unmanaged internal embedding; any present but invalid token
 * is a fail-closed denial.
 */
export function resolveDirectApiMutationPolicy(
  rawPolicy: unknown,
  requestBoundaryId: unknown,
): DirectApiMutationPolicyDecision {
  if (rawPolicy === undefined) return 'unmanaged'
  if (!rawPolicy || typeof rawPolicy !== 'object') return 'deny'
  const claims = mutationPolicyClaimsByToken.get(rawPolicy)
  if (!claims?.allowMutations) return 'deny'
  const boundaryRecord = claims.boundaryToken && boundaryClaimsByToken.get(claims.boundaryToken)
  return typeof requestBoundaryId === 'string'
    && requestBoundaryId === claims.requestBoundaryId
    && Boolean(boundaryRecord && revalidateDirectApiUserTurnBoundaryRecord(boundaryRecord))
    ? 'allow'
    : 'deny'
}
