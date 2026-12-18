// SPDX-License-Identifier: MPL-2.0
import { isExecutionBackend } from '@shared/providers/executionRoute'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import type {
  PersistedBackendType,
  SessionInfo,
} from '@shared/chat/workbenchMessageProtocol'
import {
  compactRendererSessionIndexEntry,
  projectSessionIndexNavigationFields,
} from '@shared/chat/sessionIndexProjection'
import type { AgentConfigSummary } from '@shared/agents/agentProfileProtocol'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import type { SessionWorkContext } from '@shared/workspace/workContext'

import type { DbSession } from './database/app-database'
import { projectRendererReadableSessionMetadata } from './database/main-session-renderer-metadata'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function projectAgentConfigSummary(value: unknown): AgentConfigSummary | undefined {
  if (!isPlainRecord(value)) return undefined
  const projected: Record<string, unknown> = {}
  for (const key of [
    'id',
    'name',
    'role',
    'model',
    'backendType',
    'systemPrompt',
    'toolPreset',
  ]) {
    if (typeof value[key] === 'string') projected[key] = value[key]
  }
  if (typeof value.apiProvider === 'string' || value.apiProvider === null) {
    projected.apiProvider = value.apiProvider
  }
  if (isPlainRecord(value.tools)) {
    projected.tools = Object.fromEntries(
      Object.entries(value.tools).filter((entry): entry is [string, boolean] => (
        typeof entry[1] === 'boolean'
      )),
    )
  }
  for (const key of [
    'permittedTools',
    'toolPresetRefs',
    'promptModuleRefs',
    'skillRefs',
    'mcpRefs',
    'knowledgeRefs',
    'mcpServers',
  ]) {
    if (Array.isArray(value[key])) {
      projected[key] = value[key].filter((item): item is string => typeof item === 'string')
    }
  }
  if (isPlainRecord(value.assetAssembly)) {
    projected.assetAssembly = value.assetAssembly
  }
  return Object.keys(projected).length > 0
    ? projected as AgentConfigSummary
    : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function projectLocalSpaceRef(value: unknown): SessionWorkContext['localSpace'] {
  if (!isPlainRecord(value)) return undefined
  const kind = value.kind
  if (
    typeof value.id !== 'string'
    || typeof value.name !== 'string'
    || (kind !== 'default-local-space' && kind !== 'developer-profile' && kind !== 'bootstrap-space')
  ) return undefined
  return {
    id: value.id,
    name: value.name,
    kind,
    ...(optionalString(value.rootPath) ? { rootPath: optionalString(value.rootPath) } : {}),
  }
}

function projectWorkspaceBinding(value: unknown): SessionWorkContext['workspaceBinding'] {
  if (!isPlainRecord(value)) return undefined
  const kind = value.kind
  if (
    typeof value.workspaceId !== 'string'
    || (kind !== 'default-workspace' && kind !== 'external-folder' && kind !== 'bootstrap-source')
  ) return undefined
  return {
    workspaceId: value.workspaceId,
    kind,
    ...(optionalString(value.name) ? { name: optionalString(value.name) } : {}),
    ...(optionalString(value.rootPath) ? { rootPath: optionalString(value.rootPath) } : {}),
    ...(optionalString(value.localSpaceId) ? { localSpaceId: optionalString(value.localSpaceId) } : {}),
  }
}

function projectProjectRef(value: unknown): SessionWorkContext['projectRef'] {
  if (!isPlainRecord(value)) return undefined
  const kind = value.kind
  if (
    typeof value.projectId !== 'string'
    || typeof value.name !== 'string'
    || (kind !== 'user-project' && kind !== 'product-source' && kind !== 'asset-library')
  ) return undefined
  return {
    projectId: value.projectId,
    name: value.name,
    kind,
    ...(optionalString(value.rootPath) ? { rootPath: optionalString(value.rootPath) } : {}),
    ...(optionalString(value.workspaceId) ? { workspaceId: optionalString(value.workspaceId) } : {}),
    ...(optionalString(value.productObjectId) ? { productObjectId: optionalString(value.productObjectId) } : {}),
    ...(isPlainRecord(value.metadata) ? { metadata: value.metadata } : {}),
  }
}

function projectWorkSceneRef(value: unknown): SessionWorkContext['workScene'] {
  if (!isPlainRecord(value)) return undefined
  const kind = value.kind
  if (
    typeof value.sceneId !== 'string'
    || (
      kind !== 'chat'
      && kind !== 'workspace'
      && kind !== 'project-master'
      && kind !== 'plan'
      && kind !== 'files'
      && kind !== 'browser'
      && kind !== 'terminal'
    )
  ) return undefined
  return {
    sceneId: value.sceneId,
    kind,
    ...(optionalString(value.label) ? { label: optionalString(value.label) } : {}),
    ...(optionalString(value.sessionId) ? { sessionId: optionalString(value.sessionId) } : {}),
    ...(optionalString(value.planId) ? { planId: optionalString(value.planId) } : {}),
    ...(optionalString(value.workspaceId) ? { workspaceId: optionalString(value.workspaceId) } : {}),
    ...(isPlainRecord(value.metadata) ? { metadata: value.metadata } : {}),
  }
}

function projectSessionWorkContext(value: unknown): SessionWorkContext | undefined {
  if (!isPlainRecord(value)) return undefined
  const runPosture = value.runPosture
  if (
    runPosture !== 'normal-task'
    && runPosture !== 'external-project'
    && runPosture !== 'product-bootstrap'
    && runPosture !== 'debug'
  ) return undefined
  const localSpace = projectLocalSpaceRef(value.localSpace)
  const workspaceBinding = projectWorkspaceBinding(value.workspaceBinding)
  const projectRef = projectProjectRef(value.projectRef)
  const workScene = projectWorkSceneRef(value.workScene)
  return {
    runPosture,
    ...(localSpace ? { localSpace } : {}),
    ...(workspaceBinding ? { workspaceBinding } : {}),
    ...(projectRef ? { projectRef } : {}),
    ...(workScene ? { workScene } : {}),
  }
}

function normalizePersistedBackendType(value: unknown): PersistedBackendType | null {
  return isExecutionBackend(value) ? value : null
}

function normalizeSessionStatus(value: unknown): SessionInfo['status'] | undefined {
  return value === 'active'
    || value === 'paused'
    || value === 'completed'
    || value === 'standby'
    ? value
    : undefined
}

function normalizeArchiveReason(value: unknown): SessionInfo['archiveReason'] | undefined {
  return value === 'manual' || value === 'auto' ? value : undefined
}

function normalizePositiveTimestamp(value: unknown): number | undefined {
  const timestamp = typeof value === 'number'
    ? value
    : typeof value === 'string'
      ? Number(value)
      : Number.NaN
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined
}

/**
 * Builds the only session-index shape that may cross from Main into Renderer.
 * Database rows and Main-reserved metadata remain behind the Host boundary.
 */
export function projectRendererSessionInfo(session: DbSession & Pick<SessionInfo, 'sessionKind' | 'parentSessionId'>): SessionInfo {
  const metadata = projectRendererReadableSessionMetadata(session.metadata) ?? null
  const agentConfigRecord = isPlainRecord(metadata?.agentConfig) ? metadata.agentConfig : null
  const agentConfig = projectAgentConfigSummary(agentConfigRecord)
  const backendType = normalizePersistedBackendType(
    metadata?.preferredBackendType ?? metadata?.backendType ?? agentConfigRecord?.backendType,
  )
  const model = typeof metadata?.preferredModelId === 'string'
    ? metadata.preferredModelId
    : typeof metadata?.model === 'string'
      ? metadata.model
      : typeof agentConfigRecord?.model === 'string'
        ? agentConfigRecord.model
        : null
  const archivedAt = normalizePositiveTimestamp(metadata?.archivedAt)
  const archiveReason = normalizeArchiveReason(metadata?.archiveReason)
  const workContext = projectSessionWorkContext(metadata?.workContext)
  const { sessionKind, workspacePath, provisionalDraft } = projectSessionIndexNavigationFields(metadata, session.messageCount ?? 0)
  const status = normalizeSessionStatus(metadata?.status)
  const summary = optionalString(metadata?.summary)
  const taskDescription = optionalString(metadata?.taskDescription)
  const taskMarker = session.metadata?.[AGENT_TASK_METADATA_KEY]
  const delegated = Object.hasOwn(session.metadata ?? {}, AGENT_TASK_METADATA_KEY) || session.sessionKind === 'agent_task'
  const delegatedParent = isPlainRecord(taskMarker) && typeof taskMarker.parentSessionId === 'string' ? taskMarker.parentSessionId
    : delegated ? session.parentSessionId : undefined
  const parentSessionId = delegatedParent ?? (metadata && Object.prototype.hasOwnProperty.call(metadata, 'parentSessionId')
    ? typeof metadata.parentSessionId === 'string' || metadata.parentSessionId === null
      ? metadata.parentSessionId
      : null
    : undefined)
  const dependsOn = Array.isArray(metadata?.dependsOn)
    ? metadata.dependsOn.filter((item): item is string => typeof item === 'string')
    : null

  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(typeof session.lastMessageAt === 'number' && Number.isFinite(session.lastMessageAt)
      ? { lastMessageAt: session.lastMessageAt }
      : {}),
    messageCount: session.messageCount ?? 0,
    ...(typeof metadata?.sdkSessionId === 'string' ? { sdkSessionId: metadata.sdkSessionId } : {}),
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    ...(dependsOn ? { dependsOn } : {}),
    ...(status ? { status } : {}),
    ...(backendType ? { backendType } : {}),
    ...(model ? { model } : {}),
    ...(typeof taskDescription === 'string'
      ? { taskDescription: taskDescription }
      : {}),
    ...(typeof summary === 'string' ? { summary: summary } : {}),
    ...(agentConfig ? { agentConfig } : {}),
    ...(workContext ? { workContext } : {}),
    sessionKind: hasSecretaryProfile(session.metadata) || session.sessionKind === 'secretary' ? 'secretary' : delegated ? 'agent_task' : sessionKind,
    ...(workspacePath ? { workspacePath } : {}),
    ...(typeof archivedAt === 'number' ? { archivedAt } : {}),
    ...(typeof metadata?.pinned === 'boolean' ? { pinned: metadata.pinned } : {}),
    ...(archiveReason ? { archiveReason } : {}),
    ...(typeof metadata?.archiveExcluded === 'boolean'
      ? { archiveExcluded: metadata.archiveExcluded }
      : {}),
    ...(provisionalDraft ? { provisionalDraft } : {}),
    ...(metadata ? { metadata } : {}),
  }
}

export function projectRendererSessionIndexCandidates(candidates: DbSession[]): SessionInfo[] {
  return candidates.filter(session => !hasExtensionAgentProfile(session.metadata)
    && !Object.hasOwn(session.metadata ?? {}, AGENT_TASK_METADATA_KEY))
    .map(session => compactRendererSessionIndexEntry(projectRendererSessionInfo(session)))
}
