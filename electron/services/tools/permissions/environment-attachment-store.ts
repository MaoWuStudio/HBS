// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

import { HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY } from '@shared/permissions/permissionProfiles'
import { getDb, getSessionMetadata } from '../../persistence/database/app-database'
import {
  prepareHarnessSessionMetadataWriteInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from '../../persistence/database/harness-session-transcript-owner'
import {
  HBS_LOCAL_ENVIRONMENT_ID,
  issueHbsEnvironmentPermissionSnapshot,
  type HbsEnvironmentPermissionSnapshotResolution,
  type HbsEnvironmentReadyConfigInput,
  type HbsThreadEnvironmentConfigInput,
  type HbsTurnEnvironmentSelectionInput,
} from './environment-permission-snapshot'

export type HbsStoredTurnEnvironmentSelectionInput = Readonly<
  Omit<HbsTurnEnvironmentSelectionInput, 'config'> & {
    readonly config: HbsTurnEnvironmentSelectionInput['config']
  }
>

interface StoredEnvironmentAttachments {
  readonly schemaVersion: 1
  readonly revision: number
  readonly selections: readonly HbsStoredTurnEnvironmentSelectionInput[]
}

interface PendingEnvironmentWaiter {
  readonly environmentId: string
  readonly resolve: (selection: HbsStoredTurnEnvironmentSelectionInput | undefined) => void
  readonly signal?: AbortSignal
  readonly abort?: () => void
}

const pendingEnvironmentWaiters = new Map<string, Set<PendingEnvironmentWaiter>>()

export type HbsEnvironmentAttachmentStoreResult = Readonly<
  | {
      status: 'ready'
      revision: number
      selections: readonly HbsStoredTurnEnvironmentSelectionInput[]
    }
  | {
      status: 'unavailable'
      reasonCode:
        | 'hbs_environment_session_invalid'
        | 'hbs_environment_session_not_found'
        | 'hbs_environment_attachments_invalid'
        | 'hbs_environment_attachment_not_found'
        | Extract<HbsEnvironmentPermissionSnapshotResolution, { status: 'unavailable' }>['reasonCode']
      details: readonly string[]
    }
>

function unavailable(
  reasonCode: Extract<HbsEnvironmentAttachmentStoreResult, { status: 'unavailable' }>['reasonCode'],
  details: readonly string[] = [],
): HbsEnvironmentAttachmentStoreResult {
  return Object.freeze({ status: 'unavailable', reasonCode, details: Object.freeze([...details]) })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && normalized.length <= 256 && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : undefined
}

function samePath(left: string, right: string): boolean {
  return path.win32.normalize(left).toLowerCase() === path.win32.normalize(right).toLowerCase()
}

function sameRoots(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => (
    typeof value === 'string'
    && typeof right[index] === 'string'
    && samePath(value, right[index] as string)
  ))
}

function cloneFrozen<T>(value: T): Readonly<T> {
  if (value === null || typeof value !== 'object') return value
  const clone = Array.isArray(value)
    ? value.map((entry) => cloneFrozen(entry))
    : Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => (
        [key, cloneFrozen(entry)]
      )))
  return Object.freeze(clone) as Readonly<T>
}

function storedValue(value: unknown): Readonly<StoredEnvironmentAttachments> | undefined {
  if (!isRecord(value)
    || value.schemaVersion !== 1
    || !Number.isSafeInteger(value.revision)
    || Number(value.revision) < 1
    || !Array.isArray(value.selections)) return undefined
  const selections: HbsStoredTurnEnvironmentSelectionInput[] = []
  const seen = new Set<string>()
  for (const entry of value.selections) {
    if (!isRecord(entry)
      || typeof entry.environmentId !== 'string'
      || typeof entry.cwd !== 'string'
      || !Array.isArray(entry.workspaceRoots)
      || !isRecord(entry.config)
      || seen.has(entry.environmentId)) return undefined
    if (entry.config.state !== 'from_thread'
      && entry.config.state !== 'ready'
      && entry.config.state !== 'pending'
      && entry.config.state !== 'failed') return undefined
    if (entry.config.state === 'failed'
      && (typeof entry.config.error !== 'string' || !entry.config.error.trim())) return undefined
    seen.add(entry.environmentId)
    selections.push(cloneFrozen(entry) as HbsStoredTurnEnvironmentSelectionInput)
  }
  return Object.freeze({
    schemaVersion: 1,
    revision: Number(value.revision),
    selections: Object.freeze(selections),
  })
}

function readStored(
  session: string,
): Readonly<StoredEnvironmentAttachments> | null | undefined | 'invalid' {
  const database = getDb()
  const row = database.prepare('SELECT metadata FROM sessions WHERE id = ?')
    .get(session) as { metadata: string | null } | undefined
  if (!row) return undefined
  try {
    resolveHarnessSessionTranscriptOwnerInDatabase(database, session)
  } catch {
    return 'invalid'
  }
  if (row.metadata === null) return null
  let metadata: unknown
  try {
    metadata = JSON.parse(row.metadata)
    if (!isRecord(metadata)) return 'invalid'
  } catch {
    return 'invalid'
  }
  const raw = metadata[HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY]
  if (raw === undefined) return null
  return storedValue(raw) ?? 'invalid'
}

function writeStored(
  session: string,
  value: Readonly<StoredEnvironmentAttachments> | null,
): boolean {
  const database = getDb()
  const metadata = getSessionMetadata(session)
  const row = database.prepare('SELECT 1 AS found FROM sessions WHERE id = ?').get(session)
  if (!row) return false
  const next = { ...(metadata ?? {}) }
  if (value) next[HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY] = value
  else delete next[HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY]
  const prepared = prepareHarnessSessionMetadataWriteInDatabase(
    database,
    session,
    Object.keys(next).length === 0 ? null : next,
  )
  const changed = database.prepare(`
    UPDATE sessions
    SET metadata = ?
    WHERE id = ? AND metadata IS ?
  `).run(
    prepared.metadataJson,
    session,
    prepared.expectedRawMetadata,
  ).changes === 1
  if (changed) queueMicrotask(() => notifyPendingEnvironmentWaiters(session))
  return changed
}

function notifyPendingEnvironmentWaiters(session: string): void {
  const waiters = pendingEnvironmentWaiters.get(session)
  if (!waiters?.size) return
  const current = readMainHbsSessionEnvironmentAttachments(session)
  if (current.status !== 'ready') return
  for (const waiter of [...waiters]) {
    const selection = current.selections.find((candidate) => (
      candidate.environmentId === waiter.environmentId
    ))
    if (selection?.config.state === 'pending') continue
    waiters.delete(waiter)
    settlePendingEnvironmentWaiter(waiter, selection)
  }
  if (waiters.size === 0) pendingEnvironmentWaiters.delete(session)
}

function settlePendingEnvironmentWaiter(
  waiter: PendingEnvironmentWaiter,
  selection: HbsStoredTurnEnvironmentSelectionInput | undefined,
): void {
  if (waiter.abort) waiter.signal?.removeEventListener('abort', waiter.abort)
  waiter.resolve(selection)
}

export function cancelPendingMainHbsSessionEnvironmentWaiters(
  sessionIdInput: unknown,
): number {
  const normalizedSessionId = sessionId(sessionIdInput)
  if (!normalizedSessionId) return 0
  const waiters = pendingEnvironmentWaiters.get(normalizedSessionId)
  if (!waiters) return 0
  pendingEnvironmentWaiters.delete(normalizedSessionId)
  for (const waiter of waiters) settlePendingEnvironmentWaiter(waiter, undefined)
  return waiters.size
}

export function cancelAllPendingMainHbsSessionEnvironmentWaiters(): number {
  let cancelled = 0
  for (const session of [...pendingEnvironmentWaiters.keys()]) {
    cancelled += cancelPendingMainHbsSessionEnvironmentWaiters(session)
  }
  return cancelled
}

function readySelectionFromSnapshot(
  snapshot: Extract<HbsEnvironmentPermissionSnapshotResolution, { status: 'ready' }>['snapshot'],
  ownerConfig?: Readonly<HbsEnvironmentReadyConfigInput>,
): HbsStoredTurnEnvironmentSelectionInput {
  const profile = snapshot.config.permissionProfile
  return Object.freeze({
    environmentId: snapshot.environmentId,
    cwd: snapshot.cwd,
    workspaceRoots: snapshot.workspaceRoots,
    config: snapshot.configOrigin === 'thread'
      ? Object.freeze({ state: 'from_thread' as const })
      : Object.freeze({
          state: 'ready' as const,
          allowLoginShell: ownerConfig?.allowLoginShell ?? snapshot.config.allowLoginShell,
          ...(snapshot.config.shell ? { shell: snapshot.config.shell } : {}),
          permissionProfile: profile.permissionProfile,
          ...(profile.activePermissionProfile
            ? { activePermissionProfile: profile.activePermissionProfile }
            : {}),
          profileWorkspaceRoots: profile.profileWorkspaceRoots,
          selectedCapabilityRoots: snapshot.config.selectedCapabilityRoots,
          configuredNetworkProxyConfig: cloneFrozen(
            ownerConfig?.configuredNetworkProxyConfig ?? {},
          ),
          ...(ownerConfig?.credentialBroker === undefined
            ? {}
            : { credentialBroker: cloneFrozen(ownerConfig.credentialBroker) }),
        }),
  })
}

function normalizeSelection(
  selection: HbsStoredTurnEnvironmentSelectionInput,
  threadConfig: Readonly<HbsThreadEnvironmentConfigInput>,
): HbsStoredTurnEnvironmentSelectionInput | HbsEnvironmentAttachmentStoreResult {
  if (selection.config.state === 'from_thread' || selection.config.state === 'ready') {
    const resolved = issueHbsEnvironmentPermissionSnapshot({ selection, threadConfig })
    return resolved.status === 'ready'
      ? readySelectionFromSnapshot(
          resolved.snapshot,
          selection.config.state === 'ready' ? selection.config : undefined,
        )
      : unavailable(resolved.reasonCode, resolved.details)
  }
  const base = issueHbsEnvironmentPermissionSnapshot({
    selection: {
      environmentId: selection.environmentId,
      cwd: selection.cwd,
      workspaceRoots: selection.workspaceRoots,
      config: { state: 'from_thread' },
    },
    threadConfig,
  })
  if (base.status !== 'ready') return unavailable(base.reasonCode, base.details)
  if (selection.config.state === 'failed'
    && (typeof selection.config.error !== 'string' || !selection.config.error.trim())) {
    return unavailable('hbs_environment_attachments_invalid', ['failed_environment_error_invalid'])
  }
  return Object.freeze({
    environmentId: base.snapshot.environmentId,
    cwd: base.snapshot.cwd,
    workspaceRoots: base.snapshot.workspaceRoots,
    config: selection.config.state === 'pending'
      ? Object.freeze({ state: 'pending' as const })
      : Object.freeze({ state: 'failed' as const, error: selection.config.error.trim() }),
  })
}

function isFailure(value: unknown): value is Extract<
HbsEnvironmentAttachmentStoreResult,
{ status: 'unavailable' }
> {
  return isRecord(value) && value.status === 'unavailable'
}

export function readMainHbsSessionEnvironmentAttachments(
  sessionIdInput: unknown,
): HbsEnvironmentAttachmentStoreResult {
  const normalized = sessionId(sessionIdInput)
  if (!normalized) return unavailable('hbs_environment_session_invalid')
  const stored = readStored(normalized)
  if (stored === undefined) return unavailable('hbs_environment_session_not_found')
  if (stored === null) {
    return Object.freeze({ status: 'ready', revision: 0, selections: Object.freeze([]) })
  }
  if (stored === 'invalid') return unavailable('hbs_environment_attachments_invalid')
  return Object.freeze({
    status: 'ready',
    revision: stored.revision,
    selections: stored.selections,
  })
}

export function replaceMainHbsSessionEnvironmentAttachments(input: Readonly<{
  sessionId: unknown
  selections: readonly HbsStoredTurnEnvironmentSelectionInput[]
  threadConfig: Readonly<HbsThreadEnvironmentConfigInput>
}>): HbsEnvironmentAttachmentStoreResult {
  const normalized = sessionId(input.sessionId)
  if (!normalized || !Array.isArray(input.selections)) {
    return unavailable('hbs_environment_session_invalid')
  }
  const current = readMainHbsSessionEnvironmentAttachments(normalized)
  if (current.status !== 'ready') return current
  const seen = new Set<string>()
  const selections: HbsStoredTurnEnvironmentSelectionInput[] = []
  for (const selection of input.selections) {
    if (!selection || typeof selection.environmentId !== 'string') {
      return unavailable('hbs_environment_attachments_invalid')
    }
    if (seen.has(selection.environmentId)) continue
    seen.add(selection.environmentId)
    const next = normalizeSelection(selection, input.threadConfig)
    if (isFailure(next)) return next
    selections.push(next as HbsStoredTurnEnvironmentSelectionInput)
  }
  const revision = current.revision + 1
  const stored = selections.length === 0
    ? null
    : Object.freeze({
        schemaVersion: 1 as const,
        revision,
        selections: Object.freeze(selections),
      })
  if (!writeStored(normalized, stored)) return unavailable('hbs_environment_session_not_found')
  return Object.freeze({ status: 'ready', revision, selections: Object.freeze(selections) })
}

function selectionMatches(
  selection: HbsStoredTurnEnvironmentSelectionInput,
  target: Pick<HbsStoredTurnEnvironmentSelectionInput, 'environmentId' | 'cwd' | 'workspaceRoots'>,
): boolean {
  return selection.environmentId === target.environmentId
    && typeof target.cwd === 'string'
    && samePath(selection.cwd as string, target.cwd)
    && sameRoots(selection.workspaceRoots, target.workspaceRoots)
}

export function markMainHbsSessionEnvironmentReady(input: Readonly<{
  sessionId: unknown
  selection: Pick<HbsStoredTurnEnvironmentSelectionInput, 'environmentId' | 'cwd' | 'workspaceRoots'>
  config: Omit<HbsEnvironmentReadyConfigInput, 'state'>
  threadConfig: Readonly<HbsThreadEnvironmentConfigInput>
}>): HbsEnvironmentAttachmentStoreResult {
  const current = readMainHbsSessionEnvironmentAttachments(input.sessionId)
  if (current.status !== 'ready') return current
  const index = current.selections.findIndex((selection) => selectionMatches(selection, input.selection))
  if (index < 0) return unavailable('hbs_environment_attachment_not_found')
  const selections = [...current.selections]
  selections[index] = Object.freeze({
    ...input.selection,
    config: Object.freeze({ state: 'ready' as const, ...input.config }),
  })
  return replaceMainHbsSessionEnvironmentAttachments({
    sessionId: input.sessionId,
    selections,
    threadConfig: input.threadConfig,
  })
}

export function markMainHbsSessionEnvironmentFailed(input: Readonly<{
  sessionId: unknown
  selection: Pick<HbsStoredTurnEnvironmentSelectionInput, 'environmentId' | 'cwd' | 'workspaceRoots'>
  error: string
  threadConfig: Readonly<HbsThreadEnvironmentConfigInput>
}>): HbsEnvironmentAttachmentStoreResult {
  const current = readMainHbsSessionEnvironmentAttachments(input.sessionId)
  if (current.status !== 'ready') return current
  const index = current.selections.findIndex((selection) => selectionMatches(selection, input.selection))
  if (index < 0) return unavailable('hbs_environment_attachment_not_found')
  const selections = [...current.selections]
  selections[index] = Object.freeze({
    ...input.selection,
    config: Object.freeze({ state: 'failed' as const, error: input.error }),
  })
  return replaceMainHbsSessionEnvironmentAttachments({
    sessionId: input.sessionId,
    selections,
    threadConfig: input.threadConfig,
  })
}

/** HBS currently executes the primary local attachment only. */
export function resolveMainHbsSessionEnvironmentSelection(
  sessionIdInput: unknown,
): HbsStoredTurnEnvironmentSelectionInput | undefined {
  const resolution = readMainHbsSessionEnvironmentAttachments(sessionIdInput)
  return resolution.status === 'ready' ? resolution.selections[0] : undefined
}

export async function waitForMainHbsSessionEnvironmentSelection(input: Readonly<{
  sessionId: unknown
  environmentId: unknown
  signal?: AbortSignal
}>): Promise<HbsStoredTurnEnvironmentSelectionInput | undefined> {
  const normalizedSessionId = sessionId(input.sessionId)
  const normalizedEnvironmentId = sessionId(input.environmentId)
  if (!normalizedSessionId || !normalizedEnvironmentId || input.signal?.aborted) return undefined
  const current = readMainHbsSessionEnvironmentAttachments(normalizedSessionId)
  if (current.status !== 'ready') return undefined
  const selection = current.selections.find((candidate) => (
    candidate.environmentId === normalizedEnvironmentId
  ))
  if (selection?.config.state !== 'pending') return selection
  return await new Promise((resolve) => {
    const waiters = pendingEnvironmentWaiters.get(normalizedSessionId) ?? new Set()
    const waiter: PendingEnvironmentWaiter = {
      environmentId: normalizedEnvironmentId,
      resolve,
      ...(input.signal ? { signal: input.signal } : {}),
    }
    const abort = () => {
      waiters.delete(waiter)
      if (waiters.size === 0) pendingEnvironmentWaiters.delete(normalizedSessionId)
      resolve(undefined)
    }
    if (input.signal) {
      ;(waiter as { abort?: () => void }).abort = abort
      input.signal.addEventListener('abort', abort, { once: true })
    }
    waiters.add(waiter)
    pendingEnvironmentWaiters.set(normalizedSessionId, waiters)
    notifyPendingEnvironmentWaiters(normalizedSessionId)
    if (input.signal?.aborted) abort()
  })
}

export function createDefaultMainHbsLocalEnvironmentSelection(input: Readonly<{
  cwd: string
  workspaceRoots: readonly string[]
}>): HbsStoredTurnEnvironmentSelectionInput {
  return Object.freeze({
    environmentId: HBS_LOCAL_ENVIRONMENT_ID,
    cwd: input.cwd,
    workspaceRoots: Object.freeze([...input.workspaceRoots]),
    config: Object.freeze({ state: 'from_thread' as const }),
  })
}
