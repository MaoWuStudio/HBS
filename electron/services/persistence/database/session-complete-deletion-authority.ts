// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import { getActiveMainSessionOperationOwner } from '../../session-operations/main-session-operation-admission'
import {
  getMainSessionRuntimeAuthorityGeneration,
  type MainSessionRuntimeAuthorityRevocation,
} from '../session-runtime-authority-lifecycle'

type IssuedSessionCompleteDeletionAuthority = Readonly<{
  database: Database.Database
  sessionIds: readonly string[]
  runtimeAuthorityGenerations: readonly number[]
}>

const issuedSessionCompleteDeletionAuthorities = new WeakSet<object>()

function canonicalSessionIds(sessionIds: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(sessionIds)].sort())
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function decodeIssuedAuthority(
  authority: unknown,
): IssuedSessionCompleteDeletionAuthority | null {
  if (
    !authority
    || typeof authority !== 'object'
    || !issuedSessionCompleteDeletionAuthorities.has(authority)
  ) return null
  return authority as IssuedSessionCompleteDeletionAuthority
}

function isAuthorityValid(
  database: Database.Database,
  sessionIdsInput: readonly string[],
  authority: unknown,
): boolean {
  const issued = decodeIssuedAuthority(authority)
  const sessionIds = canonicalSessionIds(sessionIdsInput)
  if (
    !issued
    || issued.database !== database
    || !sameStrings(issued.sessionIds, sessionIds)
    || issued.runtimeAuthorityGenerations.length !== sessionIds.length
  ) return false
  return sessionIds.every((sessionId, index) => (
    getActiveMainSessionOperationOwner(sessionId) === 'history_mutation'
    && getMainSessionRuntimeAuthorityGeneration(sessionId)
      === issued.runtimeAuthorityGenerations[index]
  ))
}

/**
 * Issues an unforgeable, database- and generation-bound capability for one
 * exact complete-deletion target set. This is intentionally not an IPC shape.
 * A durable running Core turn is allowed only behind this authority: every
 * target is exclusively leased and its exact runtime generation has already
 * been revoked, so deleting the whole ownership graph cannot race a current
 * writer.
 */
export function issueSessionCompleteDeletionAuthority(
  database: Database.Database,
  input: Readonly<{
    sessionIds: readonly string[]
    runtimeAuthorityRevocations: readonly Readonly<MainSessionRuntimeAuthorityRevocation>[]
  }>,
): unknown {
  const sessionIds = canonicalSessionIds(input.sessionIds)
  const revocationsBySession = new Map(input.runtimeAuthorityRevocations.map((revocation) => [
    revocation.sessionId,
    revocation,
  ]))
  if (
    sessionIds.length === 0
    || input.runtimeAuthorityRevocations.length !== sessionIds.length
    || revocationsBySession.size !== sessionIds.length
    || sessionIds.some((sessionId) => (
      getActiveMainSessionOperationOwner(sessionId) !== 'history_mutation'
      || revocationsBySession.get(sessionId)?.generation
        !== getMainSessionRuntimeAuthorityGeneration(sessionId)
      || revocationsBySession.get(sessionId)?.reason
        !== (sessionIds.length === 1 ? 'session_deleted' : 'sessions_deleted')
    ))
  ) {
    throw new Error('session_complete_deletion_prerequisite_invalid')
  }
  const authority: IssuedSessionCompleteDeletionAuthority = Object.freeze({
    database,
    sessionIds,
    runtimeAuthorityGenerations: Object.freeze(sessionIds.map((sessionId) => (
      getMainSessionRuntimeAuthorityGeneration(sessionId)
    ))),
  })
  issuedSessionCompleteDeletionAuthorities.add(authority)
  return authority
}

/**
 * Revokes an unconsumed capability when preflight or cleanup fails.
 */
export function revokeSessionCompleteDeletionAuthority(authority: unknown): void {
  if (authority && typeof authority === 'object') {
    issuedSessionCompleteDeletionAuthorities.delete(authority)
  }
}

export function assertSessionCompleteDeletionAuthority(
  database: Database.Database,
  sessionIds: readonly string[],
  authority: unknown,
): void {
  if (!isAuthorityValid(database, sessionIds, authority)) {
    throw new Error('session_complete_deletion_authority_invalid')
  }
}

export function consumeSessionCompleteDeletionAuthority(
  database: Database.Database,
  sessionIds: readonly string[],
  authority: unknown,
): void {
  assertSessionCompleteDeletionAuthority(database, sessionIds, authority)
  issuedSessionCompleteDeletionAuthorities.delete(authority as object)
}
