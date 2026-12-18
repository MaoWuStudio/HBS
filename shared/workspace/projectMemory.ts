// SPDX-License-Identifier: MPL-2.0
export const PROJECT_MEMORY_RELATIVE_PATH = '.hongbaoshu/memory/MEMORY.md'

export const PROJECT_MEMORY_CHANNELS = Object.freeze({
  read: 'workspace:project-memory:read',
  setEnabled: 'workspace:project-memory:set-enabled',
  create: 'workspace:project-memory:create',
  readDocument: 'workspace:project-memory:read-document',
  writeDocument: 'workspace:project-memory:write-document',
  fileAction: 'workspace:project-memory:file-action',
})

/** Current Host file state; no retained memory body is projected as message metadata. */
export interface ProjectMemoryState {
  workspaceId: string
  workspacePath: string
  /** Present for a Main-bound worktree; needed by the existing file editor authority. */
  sessionId?: string
  relativePath: typeof PROJECT_MEMORY_RELATIVE_PATH
  /** Optional Host-owned persistence location for an isolated runtime. */
  storagePath?: string
  /** Whether the private target existed when the Host read this snapshot. */
  storageExists?: boolean
  enabled: boolean
  status: 'ready' | 'missing' | 'unavailable' | 'disabled'
  sourceVersion?: string
  reason?: string
}

export type ProjectMemoryStatus = ProjectMemoryState
export interface ProjectMemorySnapshot extends ProjectMemoryState { content?: string }
export type ProjectMemoryPreferences = Record<string, { enabled: boolean }>
export interface ProjectMemorySelector {
  workspaceId: string
  /** Explicit private worktree selection. Omitted means the registered project directory. */
  sessionId?: string
}
export interface ProjectMemoryEnabledRequest extends ProjectMemorySelector { enabled: boolean }
export interface ProjectMemoryDocumentSnapshot {
  status: ProjectMemoryStatus
  exists: boolean
  content: string
  absolutePath: string
  sourceVersion?: string
}
export interface ProjectMemoryDocumentWriteRequest extends ProjectMemorySelector {
  content: string
  expectedSourceVersion: string | null
}
export type ProjectMemoryFileActionKind = 'open-default' | 'reveal' | 'open-folder' | 'open-editor' | 'open-with'
export interface ProjectMemoryFileActionRequest extends ProjectMemorySelector {
  action: ProjectMemoryFileActionKind
}

export function normalizeProjectMemoryState(value: unknown): ProjectMemoryState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (typeof row.workspaceId !== 'string' || !row.workspaceId.trim()
      || typeof row.workspacePath !== 'string' || !row.workspacePath.trim()
      || row.relativePath !== PROJECT_MEMORY_RELATIVE_PATH || typeof row.enabled !== 'boolean' || typeof row.status !== 'string'
      || !['ready', 'missing', 'unavailable', 'disabled'].includes(row.status)
      || row.sessionId !== undefined && (typeof row.sessionId !== 'string' || !row.sessionId.trim())
      || row.storagePath !== undefined && (typeof row.storagePath !== 'string' || !row.storagePath.trim() || row.storagePath.includes('\0'))) return undefined
  return {
    workspaceId: row.workspaceId, workspacePath: row.workspacePath, relativePath: PROJECT_MEMORY_RELATIVE_PATH,
    enabled: row.enabled, status: row.status as ProjectMemoryState['status'],
    ...(typeof row.sessionId === 'string' ? { sessionId: row.sessionId } : {}),
    ...(typeof row.storagePath === 'string' ? { storagePath: row.storagePath } : {}),
    ...(typeof row.storageExists === 'boolean' ? { storageExists: row.storageExists } : {}),
    ...(typeof row.sourceVersion === 'string' ? { sourceVersion: row.sourceVersion } : {}),
    ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
  }
}
