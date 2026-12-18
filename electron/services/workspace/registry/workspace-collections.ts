// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { parseWorkspaceCollection, parseWorkspaceCollectionsSnapshot, type WorkspaceCollectionsSnapshot } from '@shared/workspace/workspaceCollections'
import { loadConfig, updateConfig } from '../../config/config-store'
import type { WorkspaceEntry } from './workspace-registry-service'

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('workspace_collections_invalid')
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error('workspace_collection_value_invalid')
  return value.trim()
}

/** Keeps future fields when editing the version we understand; never overwrites a newer version. */
export function readWorkspaceCollections(value: unknown = loadConfig().workspaceCollections): WorkspaceCollectionsSnapshot {
  return parseWorkspaceCollectionsSnapshot(value)
}

export function prepareWorkspaceCollectionUpdate(input: unknown, registeredWorkspaces: readonly WorkspaceEntry[], current: WorkspaceCollectionsSnapshot): WorkspaceCollectionsSnapshot {
  const request = object(input)
  if (Object.keys(request).some((key) => !['id', 'name', 'workspaceIds', 'pinned', 'slots'].includes(key))) throw new Error('workspace_collection_field_unknown')
  const id = request.id === undefined ? `collection-${randomUUID()}` : text(request.id)
  const next = parseWorkspaceCollection({ ...current.collections.find((entry) => entry.id === id), ...request, id })
  if (new Set(next.workspaceIds).size !== next.workspaceIds.length) throw new Error('workspace_collection_roots_duplicate')
  for (const workspaceId of next.workspaceIds) {
    const matches = registeredWorkspaces.filter((workspace) => workspace.id === workspaceId)
    if (matches.length !== 1) throw new Error('workspace_collection_root_not_registered')
    if (matches[0]!.sessionId) throw new Error('workspace_collection_root_session_owned')
  }
  return { ...current, collections: [...current.collections.filter((entry) => entry.id !== id), next] }
}

export function saveWorkspaceCollection(input: unknown, registeredWorkspaces: readonly WorkspaceEntry[]): WorkspaceCollectionsSnapshot {
  const snapshot = prepareWorkspaceCollectionUpdate(input, registeredWorkspaces, readWorkspaceCollections())
  updateConfig({ workspaceCollections: snapshot })
  return snapshot
}

export function pruneWorkspaceIdsFromCollections(
  removedWorkspaceIds: readonly string[],
  current: WorkspaceCollectionsSnapshot = readWorkspaceCollections(),
): WorkspaceCollectionsSnapshot {
  const removed = new Set(removedWorkspaceIds)
  if (removed.size === 0) return current
  const collections = current.collections.flatMap((entry) => {
    if (entry.workspaceIds.length === 0) return [entry]
    const nextWorkspaceIds = entry.workspaceIds.filter((id) => !removed.has(id))
    return nextWorkspaceIds.length > 0 ? [{ ...entry, workspaceIds: nextWorkspaceIds }] : []
  })
  const snapshot: WorkspaceCollectionsSnapshot = { ...current, collections }
  updateConfig({ workspaceCollections: snapshot })
  return snapshot
}

export function prepareWorkspaceCollectionDeletion(
  input: unknown,
  current: WorkspaceCollectionsSnapshot = readWorkspaceCollections(),
): {
  readonly id: string
  readonly nextCollectionsSnapshot: WorkspaceCollectionsSnapshot
  readonly candidateWorkspaceIdsToRemove: readonly string[]
} {
  const request = object(input)
  if (Object.keys(request).some((key) => key !== 'id')) {
    throw new Error('workspace_collection_field_unknown')
  }
  const id = text(request.id)
  const target = current.collections.find((entry) => entry.id === id)
  const remainingCollections = current.collections
    .filter((entry) => entry.id !== id)
    .flatMap((entry) => {
      if (entry.workspaceIds.length === 0) return [entry]
      const nextWorkspaceIds = entry.workspaceIds.filter((workspaceId) => workspaceId !== id)
      return nextWorkspaceIds.length > 0 ? [{ ...entry, workspaceIds: nextWorkspaceIds }] : []
    })
  const retainedWorkspaceIds = new Set(remainingCollections.flatMap((entry) => entry.workspaceIds))
  const candidates = target ? [...target.workspaceIds] : [id]
  const candidateWorkspaceIdsToRemove = [...new Set(candidates)].filter(
    (workspaceId) => !retainedWorkspaceIds.has(workspaceId),
  )
  return {
    id,
    nextCollectionsSnapshot: { ...current, collections: remainingCollections },
    candidateWorkspaceIdsToRemove,
  }
}
