// SPDX-License-Identifier: MPL-2.0
import type {
  SessionTrashPayload,
  TrashItemDto,
  TrashListPayload,
  TrashListResultPayload,
  TrashMutationResultPayload,
  TrashPermanentDeletePayload,
  TrashRestorePayload,
  TrashTemporarySessionsDeletePayload,
  TrashTemporarySessionsDeleteResultPayload,
} from '@shared/chat/workbenchProtocol'
import {
  findTrashedSessionId,
  getSessionUpdatedAt,
  listSessionTrashCandidates,
  patchMainSessionMetadataFields,
  isSessionTrashedMetadata,
  listTrashedSessions,
  restoreSessionFromTrashWithTranscriptOwner,
  trashSession,
  type DbSession,
  type DbSessionHistoryMutationWithSessionResult,
} from '../persistence/database/app-database'
import {
  recoverInterruptedHbsHarnessCoreSession,
} from '../persistence/database/hbs-harness-core-session-recovery'
import { revokeMainSessionRuntimeAuthority } from '../persistence/session-runtime-authority-lifecycle'
import {
  deleteSessionCompletely,
  deleteSessionsCompletely,
} from '../session-operations/session-deletion'
import { tryAcquireMainSessionOperation } from '../session-operations/main-session-operation-admission'
import {
  getPlanTrashPort,
  type PlanTrashPort,
} from './plan-trash-port'
import { getWorktreeTrashPort } from './worktree-trash-port'

function listPlanTrashItems(
  ...args: Parameters<PlanTrashPort['listPlanTrashItems']>
) {
  return getPlanTrashPort().listPlanTrashItems(...args)
}

function restorePlanTrashItem(
  ...args: Parameters<PlanTrashPort['restorePlanTrashItem']>
) {
  return getPlanTrashPort().restorePlanTrashItem(...args)
}

function deletePlanTrashItemPermanently(
  ...args: Parameters<PlanTrashPort['deletePlanTrashItemPermanently']>
) {
  return getPlanTrashPort().deletePlanTrashItemPermanently(...args)
}

type SupportedTrashKind = 'plan' | 'session' | 'worktree'

function isSupportedTrashKind(kind: unknown): kind is SupportedTrashKind {
  return kind === 'plan' || kind === 'session' || kind === 'worktree'
}

function assertTrashKind(kind: TrashListPayload['kind'] | TrashRestorePayload['kind'] | undefined | null) {
  if (!kind || kind === 'all' || isSupportedTrashKind(kind)) {
    return
  }
  throw new Error(`Unsupported trash item kind: ${kind}`)
}

function getMetadataString(metadata: Record<string, unknown> | null | undefined, key: string) {
  const value = metadata?.[key]
  return typeof value === 'string' && value.trim() ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function getNestedMetadataString(
  metadata: Record<string, unknown> | null | undefined,
  path: string[],
) {
  let cursor: unknown = metadata
  for (const segment of path) {
    if (!isRecord(cursor)) {
      return undefined
    }
    cursor = cursor[segment]
  }
  return typeof cursor === 'string' && cursor.trim() ? cursor.trim() : undefined
}

function getSessionParentSessionId(metadata: Record<string, unknown> | null | undefined) {
  return getMetadataString(metadata, 'parentSessionId')
    ?? getNestedMetadataString(metadata, ['workContext', 'parentSessionId'])
}

function classifySessionTrashVisibility(session: DbSession): 'user' | 'internal' {
  const metadata = session.metadata ?? {}
  const lifecycleKind = getMetadataString(metadata, 'conversationLifecycleKind')
    ?? getNestedMetadataString(metadata, ['conversationContext', 'lifecycle', 'kind'])
  const channel = getMetadataString(metadata, 'conversationChannel')
    ?? getNestedMetadataString(metadata, ['conversationContext', 'channel'])
  return metadata.localToolSession === true
    || isRecord(metadata.localToolRun)
    || isRecord(metadata.selectionAiRun)
    || lifecycleKind === 'ephemeral'
    || channel === 'document.selection'
    ? 'internal'
    : 'user'
}

function toIsoTimestamp(timestamp: number | undefined) {
  if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
    return new Date(timestamp).toISOString()
  }
  return undefined
}

function toSessionTrashItem(session: DbSession): TrashItemDto {
  const metadata = session.metadata ?? {}
  const deletedAt = getMetadataString(metadata, 'trashedAt') ?? toIsoTimestamp(session.updatedAt) ?? new Date().toISOString()
  const projectPath =
    getMetadataString(metadata, 'preferredProjectPath')
    ?? getMetadataString(metadata, 'preferredWorkspacePath')
    ?? getMetadataString(metadata, 'projectPath')
    ?? getMetadataString(metadata, 'workspacePath')
  const summary =
    getMetadataString(metadata, 'summary')
    ?? getMetadataString(metadata, 'taskDescription')
  const status = getMetadataString(metadata, 'status')
  const sessionVisibility = classifySessionTrashVisibility(session)
  const lifecycleKind = getMetadataString(metadata, 'conversationLifecycleKind')
    ?? getNestedMetadataString(metadata, ['conversationContext', 'lifecycle', 'kind'])
  const conversationChannel = getMetadataString(metadata, 'conversationChannel')
    ?? getNestedMetadataString(metadata, ['conversationContext', 'channel'])
  const conversationSurface = getMetadataString(metadata, 'conversationSurface')
    ?? getNestedMetadataString(metadata, ['conversationContext', 'surface'])
  const parentSessionId = getSessionParentSessionId(metadata)

  return {
    id: getMetadataString(metadata, 'trashItemId') ?? `session:${session.id}`,
    kind: 'session',
    entityId: session.id,
    title: session.title,
    deletedAt,
    updatedAt: toIsoTimestamp(session.updatedAt),
    ...(projectPath ? { projectPath } : {}),
    scope: 'session',
    ...(status ? { status } : {}),
    ...(summary ? { summary } : {}),
    recordAvailable: true,
    metadata: {
      messageCount: session.messageCount,
      createdAt: session.createdAt,
      sessionVisibility,
      ...(lifecycleKind ? { conversationLifecycleKind: lifecycleKind } : {}),
      ...(conversationChannel ? { conversationChannel } : {}),
      ...(conversationSurface ? { conversationSurface } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(metadata.localToolSession === true ? { localToolSession: true } : {}),
      ...(isRecord(metadata.localToolRun) ? { localToolRun: true } : {}),
      ...(isRecord(metadata.selectionAiRun) ? { selectionAiRun: true } : {}),
      ...(getMetadataString(metadata, 'preferredBackendType') ? { backendType: getMetadataString(metadata, 'preferredBackendType') } : {}),
      ...(getMetadataString(metadata, 'preferredModelId') ? { modelId: getMetadataString(metadata, 'preferredModelId') } : {}),
      ...(typeof metadata.archivedAt === 'number' ? { archivedAt: metadata.archivedAt } : {}),
      ...(getMetadataString(metadata, 'archiveReason') ? { archiveReason: getMetadataString(metadata, 'archiveReason') } : {}),
    },
  }
}

export function listSessionTrashItems(input?: TrashListPayload) {
  const projectPath = typeof input?.projectPath === 'string' ? input.projectPath.trim().toLowerCase() : ''
  const items = listTrashedSessions()
    .map(toSessionTrashItem)
    .filter((item) => !projectPath || item.projectPath?.toLowerCase() === projectPath)

  return {
    items,
  }
}

export function moveSessionToTrash(input: SessionTrashPayload): TrashMutationResultPayload {
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  if (!sessionId) {
    throw new Error('Session id is required')
  }
  // Revoke the live runtime before changing durable visibility. This stops
  // in-flight work without clearing the provider resume state or transcripts,
  // which remain part of the recoverable session until permanent deletion.
  revokeMainSessionRuntimeAuthority(sessionId, 'session_trashed')
  const session = trashSession(sessionId)
  return {
    item: toSessionTrashItem(session),
    items: listSessionTrashItems().items,
  }
}

export interface TrashRestoreWithCoreRecoveryResult {
  readonly result: TrashMutationResultPayload
  readonly coreHistory: DbSessionHistoryMutationWithSessionResult | null
}

export async function restoreTrashedSessionRecord<T>(
  itemId: string,
  restore: { sessionId: string; restoredAt: number } | undefined,
  project: (session: DbSession, history: DbSessionHistoryMutationWithSessionResult | null) => T,
): Promise<T> {
  const sessionId = findTrashedSessionId(itemId, restore?.sessionId)
  if (!sessionId) throw new Error('Trash item not found')
  const admission = tryAcquireMainSessionOperation({ sessionId, owner: 'history_mutation' })
  if (!admission.ok) throw new Error('session_operation_in_progress')
  try {
    const restored = restoreSessionFromTrashWithTranscriptOwner(itemId, { admittedSessionId: sessionId, ...(restore ? { restoredAt: restore.restoredAt } : {}) })
    try {
      const coreHistory = restored.transcriptOwner === 'core_v1'
        ? await recoverInterruptedHbsHarnessCoreSession(sessionId, { saveOperationOwner: 'history_mutation' }) : null
      const session = coreHistory ? {
        ...restored.session, messageCount: coreHistory.messageCount,
        lastMessageAt: coreHistory.session.lastMessageAt, updatedAt: coreHistory.session.updatedAt,
      } : restored.session
      return project(session, coreHistory)
    } catch (error) {
      // Restore the original identity, deletion date and archive reason. Other
      // metadata and any newly committed transcript remain with their owners.
      patchMainSessionMetadataFields(sessionId, {
        set: restored.previousVisibility,
        ...(restore && getSessionUpdatedAt(sessionId) === restored.session.updatedAt ? { updatedAt: restored.previousUpdatedAt } : {}),
      })
      throw error
    }
  } finally {
    admission.lease.release()
  }
}

async function restoreSessionTrashItemWithCoreRecovery(itemId: string): Promise<TrashRestoreWithCoreRecoveryResult> {
  const coreHistory = await restoreTrashedSessionRecord(itemId, undefined, (_session, history) => history)
  return { result: { item: null, items: listSessionTrashItems().items }, coreHistory }
}

export async function restoreSessionTrashItem(itemId: string): Promise<TrashMutationResultPayload> {
  return (await restoreSessionTrashItemWithCoreRecovery(itemId)).result
}

export async function deleteSessionTrashItemPermanently(
  itemId: string,
): Promise<TrashMutationResultPayload> {
  const sessionId = findTrashedSessionId(itemId)
  if (!sessionId) throw new Error('Trash item not found')
  await deleteSessionCompletely(sessionId)
  return {
    item: null,
    items: listSessionTrashItems().items,
  }
}

function normalizeSessionIdSet(ids: unknown): Set<string> | null {
  if (!Array.isArray(ids)) {
    return null
  }
  const normalized = ids
    .map((id) => typeof id === 'string' ? id.trim() : '')
    .filter(Boolean)
  return normalized.length > 0 ? new Set(normalized) : new Set()
}

function collectTemporarySessionsForDeletion(input?: TrashTemporarySessionsDeletePayload) {
  const includeActive = input?.includeActive !== false
  const includeTrashed = input?.includeTrashed !== false
  const explicitSessionIds = normalizeSessionIdSet(input?.sessionIds)
  const explicitCandidates = explicitSessionIds === null
    ? null
    : listSessionTrashCandidates([...explicitSessionIds])
      .filter((session) => classifySessionTrashVisibility(session) === 'internal')
  const active = includeActive
    ? explicitCandidates
      ? explicitCandidates.filter((session) => !isSessionTrashedMetadata(session.metadata))
      : listSessionTrashCandidates().filter((session) => classifySessionTrashVisibility(session) === 'internal')
    : []
  const trashed = includeTrashed
    ? explicitCandidates
      ? explicitCandidates.filter((session) => isSessionTrashedMetadata(session.metadata))
      : listTrashedSessions().filter((session) => classifySessionTrashVisibility(session) === 'internal')
    : []
  return {
    active,
    trashed,
  }
}

export async function deleteTemporarySessionsPermanently(
  input?: TrashTemporarySessionsDeletePayload,
): Promise<TrashTemporarySessionsDeleteResultPayload> {
  const { active, trashed } = collectTemporarySessionsForDeletion(input)
  const activeIds = new Set(active.map((session) => session.id))
  const trashedIds = new Set(trashed.map((session) => session.id))
  const sessionIds = [...new Set([...activeIds, ...trashedIds])]
  const deleted = await deleteSessionsCompletely(sessionIds)

  return {
    item: null,
    items: listSessionTrashItems().items,
    deleted,
    activeDeleted: [...activeIds].filter((id) => sessionIds.includes(id)).length,
    trashedDeleted: [...trashedIds].filter((id) => sessionIds.includes(id)).length,
    deletedSessionIds: sessionIds,
  }
}

function resolveTrashKind(kind: TrashRestorePayload['kind'] | undefined | null, itemId: string): SupportedTrashKind {
  assertTrashKind(kind)
  if (isSupportedTrashKind(kind)) {
    return kind
  }
  if (itemId.startsWith('session:')) {
    return 'session'
  }
  if (itemId.startsWith('plan:')) {
    return 'plan'
  }
  if (itemId.startsWith('worktree-snapshot:')) return 'worktree'
  const available = listTrashItems()
  const matches = new Set(available.items.filter(item => item.id === itemId || item.entityId === itemId)
    .flatMap(item => isSupportedTrashKind(item.kind) ? [item.kind] : []))
  if (matches.size > 1) throw new Error('Trash item identity is ambiguous. Specify its kind.')
  const [match] = matches
  if (match) return match
  if (available.sourceIssues?.length) throw new Error('Trash item not found in available sources')
  throw new Error('Trash item not found')
}

export function listTrashItems(input?: TrashListPayload): TrashListResultPayload {
  assertTrashKind(input?.kind)
  if (input?.kind === 'plan') {
    return listPlanTrashItems(input)
  }
  if (input?.kind === 'session') {
    return listSessionTrashItems(input)
  }
  if (input?.kind === 'worktree') return getWorktreeTrashPort()?.list(input) ?? { items: [] }

  const items: TrashItemDto[] = [], sourceIssues: NonNullable<TrashListResultPayload['sourceIssues']> = []
  const sources: Array<[SupportedTrashKind, () => TrashListResultPayload]> = [
    ['plan', () => listPlanTrashItems(input)],
    ['session', () => listSessionTrashItems(input)],
    ['worktree', () => getWorktreeTrashPort()?.list(input) ?? { items: [] }],
  ]
  for (const [kind, read] of sources) {
    try {
      const result = read()
      for (const item of result.items) items.push(item)
      for (const issue of result.sourceIssues ?? []) sourceIssues.push(issue)
    } catch (error) {
      sourceIssues.push({ kind, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { items: items.sort((left, right) => right.deletedAt.localeCompare(left.deletedAt)), ...(sourceIssues.length ? { sourceIssues } : {}) }
}

export async function restoreTrashItemWithCoreRecovery(
  input: TrashRestorePayload,
): Promise<TrashRestoreWithCoreRecoveryResult> {
  const kind = resolveTrashKind(input.kind, input.itemId)
  if (kind === 'session') return restoreSessionTrashItemWithCoreRecovery(input.itemId)
  if (kind === 'worktree') {
    const port = getWorktreeTrashPort()
    if (!port) throw new Error('worktree_service_unavailable')
    return { result: await port.restore(input.itemId), coreHistory: null }
  }
  return {
    result: restorePlanTrashItem(input.itemId),
    coreHistory: null,
  }
}

export async function restoreTrashItem(
  input: TrashRestorePayload,
): Promise<TrashMutationResultPayload> {
  return (await restoreTrashItemWithCoreRecovery(input)).result
}

export async function deleteTrashItemPermanently(
  input: TrashPermanentDeletePayload,
): Promise<TrashMutationResultPayload> {
  const kind = resolveTrashKind(input.kind, input.itemId)
  if (kind === 'worktree') {
    const port = getWorktreeTrashPort()
    if (!port) throw new Error('worktree_service_unavailable')
    return port.delete(input.itemId)
  }
  return kind === 'session'
    ? await deleteSessionTrashItemPermanently(input.itemId)
    : deletePlanTrashItemPermanently(input.itemId)
}
