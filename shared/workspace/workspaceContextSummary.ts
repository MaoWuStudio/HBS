// SPDX-License-Identifier: MPL-2.0
export const WORKSPACE_CONTEXT_SUMMARY_CHANNEL = 'workspace:context-summary:read' as const
export const WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS = 10_000

export interface WorkspaceContextSummaryTarget {
  readonly workspaceId: string
  readonly sessionId?: string
}

export interface WorkspaceContextSummaryRequest {
  readonly targets: readonly WorkspaceContextSummaryTarget[]
}

export interface WorkspaceInstructionsSummary {
  readonly present: boolean
  readonly fileName?: 'AGENTS.md' | 'CLAUDE.md'
  readonly compatibilityFallback?: boolean
  readonly mode?: 'inline' | 'index'
  readonly totalLines?: number
  readonly estimatedTokens: number
  readonly budgetTokens: number
  readonly excerpt?: string
  readonly content?: string
  readonly rawBody?: string
}

export interface WorkspaceMemorySummary {
  readonly enabled: boolean
  readonly status: 'ready' | 'missing' | 'disabled' | 'unavailable'
  readonly estimatedTokens: number
  readonly storedTokens: number
  readonly content?: string
  readonly rawBody?: string
  readonly reason?: string
}

export interface WorkspacePinnedDocumentsSummary {
  readonly estimatedTokens: number
  readonly excludedCount: number
  readonly entries: readonly {
    readonly path: string
    readonly title: string
    readonly source: 'file' | 'folder-home' | 'folder-list'
    readonly estimatedTokens: number
    readonly missing?: boolean
  }[]
  readonly content?: string
}

export interface WorkspaceAssetsSummary {
  readonly skillTokens: number
  readonly skills: readonly {
    readonly id: string
    readonly name: string
    readonly enabled: boolean
    readonly description: string
    readonly estimatedTokens: number
    readonly pluginName?: string
    readonly relativePath?: string
    readonly body?: string
  }[]
  readonly mcpServers: readonly {
    readonly id: string
    readonly name: string
    readonly enabled: boolean
    readonly transport: string
  }[]
}

export interface WorkspaceFolderContextSummary {
  readonly key: string
  readonly workspaceId: string
  readonly sessionId?: string
  readonly workspacePath: string
  readonly folderName: string
  readonly instructions: WorkspaceInstructionsSummary
  readonly memory: WorkspaceMemorySummary
  readonly pinnedDocuments: WorkspacePinnedDocumentsSummary
  readonly assets: WorkspaceAssetsSummary
  readonly error?: string
}

export interface WorkspaceContextSummarySnapshot {
  readonly folders: readonly WorkspaceFolderContextSummary[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isSafeId = (value: unknown): value is string =>
  typeof value === 'string' && Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/u.test(value)

export function workspaceContextTargetKey(target: WorkspaceContextSummaryTarget): string {
  return target.sessionId ? `${target.workspaceId}::${target.sessionId}` : target.workspaceId
}

export function parseWorkspaceContextSummaryRequest(value: unknown): WorkspaceContextSummaryRequest {
  if (
    !isRecord(value)
    || Object.keys(value).some(key => key !== 'targets')
    || !Array.isArray(value.targets)
    || !value.targets.every(target =>
      isRecord(target)
      && Object.keys(target).every(key => key === 'workspaceId' || key === 'sessionId')
      && isSafeId(target.workspaceId)
      && (target.sessionId === undefined || isSafeId(target.sessionId)))
  ) {
    throw new Error('workspace_context_summary_invalid_request')
  }
  return {
    targets: value.targets.map(target => ({
      workspaceId: target.workspaceId.trim(),
      ...(typeof target.sessionId === 'string' ? { sessionId: target.sessionId.trim() } : {}),
    })),
  }
}

export function parseWorkspaceContextSummarySnapshot(value: unknown): WorkspaceContextSummarySnapshot {
  if (
    !isRecord(value)
    || !Array.isArray(value.folders)
    || !value.folders.every(folder =>
      isRecord(folder)
      && typeof folder.key === 'string'
      && typeof folder.workspaceId === 'string'
      && (folder.sessionId === undefined || typeof folder.sessionId === 'string')
      && typeof folder.workspacePath === 'string'
      && typeof folder.folderName === 'string'
      && (folder.error === undefined || typeof folder.error === 'string')
      && isRecord(folder.instructions)
      && typeof folder.instructions.present === 'boolean'
      && isCount(folder.instructions.estimatedTokens)
      && isCount(folder.instructions.budgetTokens)
      && (folder.instructions.fileName === undefined || folder.instructions.fileName === 'AGENTS.md' || folder.instructions.fileName === 'CLAUDE.md')
      && (folder.instructions.compatibilityFallback === undefined || typeof folder.instructions.compatibilityFallback === 'boolean')
      && (folder.instructions.mode === undefined || folder.instructions.mode === 'inline' || folder.instructions.mode === 'index')
      && (folder.instructions.totalLines === undefined || isCount(folder.instructions.totalLines))
      && (folder.instructions.excerpt === undefined || typeof folder.instructions.excerpt === 'string')
      && (folder.instructions.content === undefined || typeof folder.instructions.content === 'string')
      && (folder.instructions.rawBody === undefined || typeof folder.instructions.rawBody === 'string')
      && isRecord(folder.memory)
      && typeof folder.memory.enabled === 'boolean'
      && typeof folder.memory.status === 'string'
      && ['ready', 'missing', 'disabled', 'unavailable'].includes(folder.memory.status)
      && isCount(folder.memory.estimatedTokens)
      && isCount(folder.memory.storedTokens)
      && (folder.memory.content === undefined || typeof folder.memory.content === 'string')
      && (folder.memory.rawBody === undefined || typeof folder.memory.rawBody === 'string')
      && (folder.memory.reason === undefined || typeof folder.memory.reason === 'string')
      && isRecord(folder.pinnedDocuments)
      && isCount(folder.pinnedDocuments.estimatedTokens)
      && isCount(folder.pinnedDocuments.excludedCount)
      && (folder.pinnedDocuments.content === undefined || typeof folder.pinnedDocuments.content === 'string')
      && Array.isArray(folder.pinnedDocuments.entries)
      && folder.pinnedDocuments.entries.every(entry =>
        isRecord(entry)
        && typeof entry.path === 'string'
        && typeof entry.title === 'string'
        && typeof entry.source === 'string'
        && ['file', 'folder-home', 'folder-list'].includes(entry.source)
        && isCount(entry.estimatedTokens)
        && (entry.missing === undefined || typeof entry.missing === 'boolean'))
      && isRecord(folder.assets)
      && isCount(folder.assets.skillTokens)
      && Array.isArray(folder.assets.skills)
      && folder.assets.skills.every(skill =>
        isRecord(skill)
        && typeof skill.id === 'string'
        && typeof skill.name === 'string'
        && typeof skill.enabled === 'boolean'
        && typeof skill.description === 'string'
        && isCount(skill.estimatedTokens)
        && (skill.pluginName === undefined || typeof skill.pluginName === 'string')
        && (skill.relativePath === undefined || typeof skill.relativePath === 'string')
        && (skill.body === undefined || typeof skill.body === 'string'))
      && Array.isArray(folder.assets.mcpServers)
      && folder.assets.mcpServers.every(server =>
        isRecord(server)
        && typeof server.id === 'string'
        && typeof server.name === 'string'
        && typeof server.enabled === 'boolean'
        && typeof server.transport === 'string'))
  ) {
    throw new Error('workspace_context_summary_invalid_response')
  }
  return value as unknown as WorkspaceContextSummarySnapshot
}
