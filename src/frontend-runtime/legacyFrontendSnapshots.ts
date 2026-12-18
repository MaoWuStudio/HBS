// SPDX-License-Identifier: MPL-2.0
import type {
  HbsConnectionView,
  HbsConversationHistoryView,
  HbsHostBridgeStatus,
  HbsModelSourceKind,
  HbsModelsView,
  HbsModelView,
  HbsSessionsView,
  HbsSessionView,
  HbsWorkspacesView,
  HbsWorkspaceView,
} from '@hongbaoshu/frontend-api/experimental'
import type { LegacyModelState } from './legacyModelProjection'
import type {
  LegacySessionState,
  LegacyWorkspaceState,
} from './legacyFrontendRuntimeContract'

export function normalizeHostStatus(status: unknown): HbsHostBridgeStatus {
  if (status === 'starting' || status === 'ready' || status === 'error') return status
  if (status === 'not-found') return 'not_found'
  return 'unknown'
}

function normalizeWorkspaceKind(value: unknown): HbsWorkspaceView['kind'] {
  if (value === 'worktree') return 'worktree'
  if (value === undefined || value === 'main') return 'main'
  return 'other'
}

export function sameConnectionView(
  left: HbsConnectionView,
  right: HbsConnectionView,
): boolean {
  return left.status === right.status
    && left.reconnectAttempt === right.reconnectAttempt
    && left.hostStatus === right.hostStatus
    && left.canRestartHost === right.canRestartHost
}

export function toWorkspaceView(workspace: LegacyWorkspaceState): HbsWorkspaceView {
  return Object.freeze({
    id: workspace.id,
    name: workspace.name,
    path: workspace.path,
    kind: normalizeWorkspaceKind(workspace.kind),
    availability: workspace.workspaceAvailability === 'offline' ? 'unavailable' : 'available',
    ...(workspace.workspaceAvailability === 'offline'
      ? {
          unavailableReason: workspace.workspaceUnavailableReason === 'workspace_path_unavailable'
            ? 'path_unavailable' as const
            : 'unknown' as const,
        }
      : {}),
    ...(workspace.isGitRepo === true
      ? {
          git: Object.freeze({
            ...(workspace.branch ? { branch: workspace.branch } : {}),
            ...(typeof workspace.changedFiles === 'number'
              ? { changedFiles: workspace.changedFiles }
              : {}),
            ...(typeof workspace.stagedFiles === 'number'
              ? { stagedFiles: workspace.stagedFiles }
              : {}),
            ...(typeof workspace.ahead === 'number' ? { ahead: workspace.ahead } : {}),
            ...(typeof workspace.behind === 'number' ? { behind: workspace.behind } : {}),
          }),
        }
      : {}),
  })
}

function sameWorkspaceView(left: HbsWorkspaceView, right: HbsWorkspaceView): boolean {
  return left.id === right.id
    && left.name === right.name
    && left.path === right.path
    && left.kind === right.kind
    && left.availability === right.availability
    && left.unavailableReason === right.unavailableReason
    && left.git?.branch === right.git?.branch
    && left.git?.changedFiles === right.git?.changedFiles
    && left.git?.stagedFiles === right.git?.stagedFiles
    && left.git?.ahead === right.git?.ahead
    && left.git?.behind === right.git?.behind
}

export function sameWorkspacesView(left: HbsWorkspacesView, right: HbsWorkspacesView): boolean {
  return left.activeWorkspaceId === right.activeWorkspaceId
    && (
      left.items === right.items
      || (
        left.items.length === right.items.length
        && left.items.every((workspace, index) => sameWorkspaceView(workspace, right.items[index]!))
      )
    )
}

export function toSessionView(session: LegacySessionState): HbsSessionView {
  return Object.freeze({
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    messageCount: session.messageCount,
    archived: session.archived,
  })
}

function sameSessionView(left: HbsSessionView, right: HbsSessionView): boolean {
  return left.id === right.id
    && left.title === right.title
    && left.createdAt === right.createdAt
    && left.lastActivityAt === right.lastActivityAt
    && left.messageCount === right.messageCount
    && left.archived === right.archived
}

export function sameSessionsView(left: HbsSessionsView, right: HbsSessionsView): boolean {
  return left.activeSessionId === right.activeSessionId
    && (
      left.items === right.items
      || (
        left.items.length === right.items.length
        && left.items.every((session, index) => sameSessionView(session, right.items[index]!))
      )
    )
}

export function sameConversationHistoryView(
  left: HbsConversationHistoryView,
  right: HbsConversationHistoryView,
): boolean {
  return left.sessionId === right.sessionId
    && left.hasEarlier === right.hasEarlier
    && left.loadingEarlier === right.loadingEarlier
}

/** Kinds outside contract v1 stay unknown instead of reaching frontends compiled against v1. */
function normalizeModelSourceKind(value: unknown): HbsModelSourceKind | undefined {
  return value === 'api' || value === 'subscription' || value === 'local' ? value : undefined
}

export function toModelView(model: LegacyModelState): HbsModelView {
  const kind = normalizeModelSourceKind(model.source.kind)
  return Object.freeze({
    id: model.id,
    name: model.name,
    ...(model.favorite && { favorite: true }),
    ...(model.description ? { description: model.description } : {}),
    source: Object.freeze({
      id: model.source.id,
      name: model.source.name,
      ...(kind ? { kind } : {}),
    }),
  })
}

function sameModelView(left: HbsModelView, right: HbsModelView): boolean {
  return left.id === right.id
    && left.name === right.name
    && left.description === right.description
    && left.favorite === right.favorite
    && left.source.id === right.source.id
    && left.source.name === right.source.name
    && left.source.kind === right.source.kind
}

export function sameModelsView(left: HbsModelsView, right: HbsModelsView): boolean {
  return left.selectedModelId === right.selectedModelId
    && (
      left.items === right.items
      || (
        left.items.length === right.items.length
        && left.items.every((model, index) => sameModelView(model, right.items[index]!))
      )
    )
}
