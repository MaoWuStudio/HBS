// SPDX-License-Identifier: MPL-2.0
import type { SessionObject, SessionObjectAction } from '@/features/sessions/sessionObjects'

export interface SessionObjectStateSummary {
  totalObjects: number
  failedResults: number
  runtimeErrors: number
  writeResults: number
  activePaths: number
}

export interface SessionObjectGroup {
  key: string
  label: string
  path?: string
  txnRef?: string
  latestTimestamp: number
  latestKind: SessionObject['kind']
  latestTitle: string
  latestSummary: string
  latestAction?: SessionObjectAction
  counts: {
    result: number
    runtime: number
  }
  status: {
    hasFailure: boolean
    hasRuntimeError: boolean
    hasWriteActivity: boolean
  }
  objects: SessionObject[]
}

export interface SessionObjectState {
  summary: SessionObjectStateSummary
  groups: SessionObjectGroup[]
}

export interface SessionObjectStateSnapshot {
  version: 1
  recordedAt: number
  summary: SessionObjectStateSummary
  groups: Array<{
    key: string
    label: string
    path?: string
    txnRef?: string
    latestTimestamp: number
    latestKind: SessionObject['kind']
    latestTitle: string
    latestSummary: string
    startLine?: number
    endLine?: number
    counts: SessionObjectGroup['counts']
    status: SessionObjectGroup['status']
  }>
}

export const SESSION_OBJECT_STATE_KEY = 'sessionObjectStateV1'

export interface SessionObjectFocusSnapshot {
  path: string | null
  txnRef?: string
  startLine?: number
  endLine?: number
}

export interface SessionMessageAnchorSnapshot {
  messageId: string | null
  toolCallId?: string
  label?: string
}

export type PreferredWorkbenchView = 'chat' | 'files' | 'diff' | 'runtime'

function isWriteLikeObject(object: SessionObject) {
  return object.kind === 'result' && object.tags.includes('write')
}

export function hasActionableSessionObjectState(state: SessionObjectState) {
  if (
    state.summary.failedResults > 0
    || state.summary.runtimeErrors > 0
    || state.summary.writeResults > 0
    || state.summary.activePaths > 0
  ) {
    return true
  }

  return state.groups.some((group) =>
    Boolean(
      group.path
      || group.txnRef
      || group.status.hasFailure
      || group.status.hasRuntimeError
      || group.status.hasWriteActivity,
    ),
  )
}

function hasFailure(object: SessionObject) {
  if (object.kind === 'result') {
    return object.status === 'failed'
  }
  if (object.kind === 'runtime') {
    return !object.ok
  }
  return false
}

function buildGroupKey(object: SessionObject) {
  if (object.path) {
    return `path:${object.path}`
  }
  if (object.kind === 'runtime' && object.txnRef) {
    return `txn:${object.txnRef}`
  }
  return `${object.kind}:${object.id}`
}

function buildGroupLabel(object: SessionObject) {
  if (object.path) {
    return object.path
  }
  if (object.kind === 'runtime' && object.txnRef) {
    return object.txnRef
  }
  return object.title
}

export function deriveSessionObjectState(objects: SessionObject[]): SessionObjectState {
  const groups = new Map<string, SessionObjectGroup>()
  const pathSet = new Set<string>()
  let failedResults = 0
  let runtimeErrors = 0
  let writeResults = 0

  for (const object of objects) {
    if (object.path) {
      pathSet.add(object.path)
    }

    if (object.kind === 'result' && object.status === 'failed') {
      failedResults += 1
    }
    if (object.kind === 'runtime' && !object.ok) {
      runtimeErrors += 1
    }
    if (isWriteLikeObject(object)) {
      writeResults += 1
    }

    const key = buildGroupKey(object)
    const existing = groups.get(key)
    const nextObjects = existing ? [...existing.objects, object] : [object]
    nextObjects.sort((left, right) => right.timestamp - left.timestamp)
    const latest = nextObjects[0]

    groups.set(key, {
      key,
      label: buildGroupLabel(latest),
      path: latest.path,
      txnRef: latest.kind === 'runtime' ? latest.txnRef : existing?.txnRef,
      latestTimestamp: latest.timestamp,
      latestKind: latest.kind,
      latestTitle: latest.title,
      latestSummary: latest.summary,
      latestAction: latest.primaryAction,
      counts: {
        result: nextObjects.filter((item) => item.kind === 'result').length,
        runtime: nextObjects.filter((item) => item.kind === 'runtime').length,
      },
      status: {
        hasFailure: nextObjects.some((item) => item.kind === 'result' && item.status === 'failed'),
        hasRuntimeError: nextObjects.some((item) => item.kind === 'runtime' && !item.ok),
        hasWriteActivity: nextObjects.some(isWriteLikeObject),
      },
      objects: nextObjects,
    })
  }

  return {
    summary: {
      totalObjects: objects.length,
      failedResults,
      runtimeErrors,
      writeResults,
      activePaths: pathSet.size,
    },
    groups: [...groups.values()].sort((left, right) => right.latestTimestamp - left.latestTimestamp),
  }
}

export function findSessionObjectGroupForPath(state: SessionObjectState, path: string) {
  return state.groups.find((group) => group.path === path) ?? null
}

export function toSessionObjectStateSnapshot(
  state: SessionObjectState,
  limit = 6,
): SessionObjectStateSnapshot {
  return {
    version: 1,
    recordedAt: Date.now(),
    summary: state.summary,
    groups: state.groups.slice(0, limit).map((group) => ({
      key: group.key,
      label: group.label,
      ...(group.path ? { path: group.path } : {}),
      ...(group.txnRef ? { txnRef: group.txnRef } : {}),
      latestTimestamp: group.latestTimestamp,
      latestKind: group.latestKind,
      latestTitle: group.latestTitle,
      latestSummary: group.latestSummary,
      ...(typeof group.latestAction?.startLine === 'number' ? { startLine: group.latestAction.startLine } : {}),
      ...(typeof group.latestAction?.endLine === 'number' ? { endLine: group.latestAction.endLine } : {}),
      counts: group.counts,
      status: group.status,
    })),
  }
}

export function parseSessionObjectStateSnapshot(raw: unknown): SessionObjectStateSnapshot | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const candidate = raw as Partial<SessionObjectStateSnapshot>
  if (candidate.version !== 1 || !candidate.summary || !Array.isArray(candidate.groups)) {
    return null
  }

  return {
    version: 1,
    recordedAt: typeof candidate.recordedAt === 'number' ? candidate.recordedAt : 0,
    summary: candidate.summary,
    groups: candidate.groups,
  }
}

export function deriveSessionFocusFromSnapshot(snapshot: SessionObjectStateSnapshot | null): SessionObjectFocusSnapshot | null {
  if (!snapshot || snapshot.groups.length === 0) {
    return null
  }

  const preferred = snapshot.groups.find((group) => group.path || group.txnRef) ?? snapshot.groups[0]
  if (!preferred.path && !preferred.txnRef) {
    return null
  }

  return {
    path: preferred.path ?? null,
    ...(preferred.txnRef ? { txnRef: preferred.txnRef } : {}),
    ...(typeof preferred.startLine === 'number' ? { startLine: preferred.startLine } : {}),
    ...(typeof preferred.endLine === 'number' ? { endLine: preferred.endLine } : {}),
  }
}

export function derivePreferredWorkbenchViewFromSnapshot(
  snapshot: SessionObjectStateSnapshot | null,
): PreferredWorkbenchView {
  if (!snapshot || snapshot.groups.length === 0) {
    return 'chat'
  }

  const preferred = snapshot.groups.find((group) => group.path || group.txnRef) ?? snapshot.groups[0]
  if (!preferred.path && preferred.txnRef) {
    return 'runtime'
  }
  if (preferred.path && preferred.status.hasWriteActivity) {
    return 'diff'
  }
  if (preferred.path && preferred.latestKind === 'runtime' && preferred.status.hasRuntimeError) {
    return 'runtime'
  }
  if (preferred.path) {
    return 'files'
  }

  return 'chat'
}
