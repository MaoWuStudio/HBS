// SPDX-License-Identifier: MPL-2.0
const FILES_DRAFT_STORAGE_KEY = 'hongbaoshu.files.drafts.v1'
const FILES_DRAFT_STORAGE_VERSION = 1

export type FilesDraftRecords = Record<string, string>

export interface FilesDraftOwnerInput {
  workspaceId?: string | null
  workspacePath?: string | null
  sessionId?: string | null
}

export interface FilesAsyncOperationToken {
  kind: 'file-read' | 'tree-read' | 'folder-read' | 'file-write'
  ownerScope: string
  generation: number
  operationId: number
}

function canonicalWorkspacePath(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\\/g, '/').replace(/\/+$/g, '').toLowerCase()
}

export function buildFilesDraftOwnerScope(input: FilesDraftOwnerInput): string {
  return [
    'files-draft-v1',
    encodeURIComponent((input.workspaceId ?? '').trim() || 'workspace-unidentified'),
    encodeURIComponent(canonicalWorkspacePath(input.workspacePath) || 'workspace-unavailable'),
    encodeURIComponent((input.sessionId ?? '').trim() || 'session-unbound'),
  ].join(':')
}

export function buildOwnedWorkspaceDraftKey(ownerScope: string, relativePath: string): string {
  const normalizedPath = relativePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
  return `${ownerScope}::${normalizedPath}`
}

export function createFilesAsyncOperationCoordinator() {
  let ownerScope = ''
  let generation = 0
  let nextOperationId = 0
  const latestByKind = new Map<string, number>()
  const operationGroup = (kind: FilesAsyncOperationToken['kind']) => (
    kind === 'file-read' || kind === 'file-write' ? 'file-content' : kind
  )

  const activateOwner = (nextOwnerScope: string) => {
    if (ownerScope === nextOwnerScope) return generation
    ownerScope = nextOwnerScope
    generation += 1
    latestByKind.clear()
    return generation
  }

  const begin = (
    kind: FilesAsyncOperationToken['kind'],
    operationOwnerScope: string,
  ): FilesAsyncOperationToken => {
    nextOperationId += 1
    if (operationOwnerScope === ownerScope) latestByKind.set(operationGroup(kind), nextOperationId)
    return {
      kind,
      ownerScope: operationOwnerScope,
      generation: operationOwnerScope === ownerScope ? generation : -1,
      operationId: nextOperationId,
    }
  }

  const isCurrent = (token: FilesAsyncOperationToken) => (
    token.ownerScope === ownerScope
    && token.generation === generation
    && latestByKind.get(operationGroup(token.kind)) === token.operationId
  )

  return { activateOwner, begin, isCurrent }
}

export function commitSavedFilesDraft(input: {
  drafts: FilesDraftRecords
  baselines: FilesDraftRecords
  draftKey: string
  submittedContent: string
  savedContent: string
}): { drafts: FilesDraftRecords; baselines: FilesDraftRecords } {
  const baselines = {
    ...input.baselines,
    [input.draftKey]: input.savedContent,
  }
  if (input.drafts[input.draftKey] !== input.submittedContent) {
    return { drafts: input.drafts, baselines }
  }
  const drafts = { ...input.drafts }
  delete drafts[input.draftKey]
  return { drafts, baselines }
}

export function applyFilesSaveOutcome(input: {
  succeeded: boolean
  drafts: FilesDraftRecords
  baselines: FilesDraftRecords
  draftKey: string
  submittedContent: string
  savedContent: string
}): { drafts: FilesDraftRecords; baselines: FilesDraftRecords } {
  if (!input.succeeded) {
    return { drafts: input.drafts, baselines: input.baselines }
  }
  return commitSavedFilesDraft(input)
}

export function loadPersistedFilesDrafts(storage: Pick<Storage, 'getItem'>): FilesDraftRecords {
  const raw = storage.getItem(FILES_DRAFT_STORAGE_KEY)
  try {
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const record = parsed as { version?: unknown; drafts?: unknown }
    if (record.version !== FILES_DRAFT_STORAGE_VERSION || !record.drafts || typeof record.drafts !== 'object' || Array.isArray(record.drafts)) {
      return {}
    }
    const drafts: FilesDraftRecords = {}
    for (const [key, value] of Object.entries(record.drafts as Record<string, unknown>)) {
      if (key.startsWith('files-draft-v1:') && typeof value === 'string') drafts[key] = value
    }
    return drafts
  } catch {
    return {}
  }
}
