// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import { getDb } from '../../persistence/database/app-database'

const sessionSecurityInstanceBrand: unique symbol = Symbol('hbs-session-security-instance')
const issuedSessionSecurityInstanceSnapshots = new WeakSet<object>()
const SESSION_INSTANCE_ID_PATTERN = /^[0-9a-f]{32}$/u

export interface HbsSessionSecurityInstanceSnapshot {
  readonly [sessionSecurityInstanceBrand]: true
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly instanceId: string
  readonly instanceDigest: `sha256:${string}`
}

export type HbsSessionSecurityInstanceCaptureResult =
  | Readonly<{
      status: 'ready'
      snapshot: Readonly<HbsSessionSecurityInstanceSnapshot>
    }>
  | Readonly<{
      status: 'unavailable'
      reasonCode:
        | 'hbs_permission_session_id_invalid'
        | 'hbs_permission_session_instance_unavailable'
        | 'hbs_permission_session_instance_persistence_failed'
    }>

function normalizeSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized
    && normalized.length <= 512
    && !normalized.includes('\0')
    ? normalized
    : undefined
}

const READ_SESSION_INSTANCE_SQL = `
  SELECT session_security_instances.instance_id AS instanceId
  FROM session_security_instances
  INNER JOIN sessions
    ON sessions.id = session_security_instances.session_id
  WHERE session_security_instances.session_id = ?
`
const preparedInstanceStatements = new WeakMap<object, { get: (sessionId: string) => unknown }>()

function readCurrentSessionInstanceId(sessionId: string): string | undefined {
  const db = getDb()
  let statement = preparedInstanceStatements.get(db)
  if (!statement) {
    statement = db.prepare(READ_SESSION_INSTANCE_SQL)
    preparedInstanceStatements.set(db, statement)
  }
  const row = statement.get(sessionId) as { instanceId?: unknown } | undefined
  return typeof row?.instanceId === 'string'
    && SESSION_INSTANCE_ID_PATTERN.test(row.instanceId)
    ? row.instanceId
    : undefined
}

function digestSessionSecurityInstance(
  sessionId: string,
  instanceId: string,
): `sha256:${string}` {
  const canonical = JSON.stringify({
    schemaVersion: 1,
    sessionId,
    instanceId,
  })
  return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`
}

/** Captures the current persisted session incarnation as an exact Main-only object. */
export function captureHbsSessionSecurityInstanceSnapshot(
  sessionIdInput: unknown,
): HbsSessionSecurityInstanceCaptureResult {
  const sessionId = normalizeSessionId(sessionIdInput)
  if (!sessionId) {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_id_invalid',
    })
  }
  let instanceId: string | undefined
  try {
    instanceId = readCurrentSessionInstanceId(sessionId)
  } catch {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_instance_persistence_failed',
    })
  }
  if (!instanceId) {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_instance_unavailable',
    })
  }
  const snapshot: HbsSessionSecurityInstanceSnapshot = Object.freeze({
    [sessionSecurityInstanceBrand]: true as const,
    schemaVersion: 1 as const,
    sessionId,
    instanceId,
    instanceDigest: digestSessionSecurityInstance(sessionId, instanceId),
  })
  issuedSessionSecurityInstanceSnapshots.add(snapshot)
  return Object.freeze({ status: 'ready', snapshot })
}

export function isIssuedHbsSessionSecurityInstanceSnapshot(
  value: unknown,
): value is Readonly<HbsSessionSecurityInstanceSnapshot> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedSessionSecurityInstanceSnapshots.has(value as object)
}

/** Rechecks both the session id and its current persisted row incarnation. */
export function revalidateHbsSessionSecurityInstanceSnapshot(
  value: unknown,
  expectedSessionId?: unknown,
): value is Readonly<HbsSessionSecurityInstanceSnapshot> {
  if (!isIssuedHbsSessionSecurityInstanceSnapshot(value)) return false
  const sessionId = normalizeSessionId(expectedSessionId ?? value.sessionId)
  if (!sessionId || value.sessionId !== sessionId) return false
  try {
    return readCurrentSessionInstanceId(sessionId) === value.instanceId
  } catch {
    return false
  }
}
