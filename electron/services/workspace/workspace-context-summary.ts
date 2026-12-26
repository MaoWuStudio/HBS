// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import type { AgentContextPreviewWorkspace, AgentContextPreviewWorkspaceEntry } from '@shared/agents/agentContextPreview'
import type { AssetInventoryEntry, AssetInventoryResult, McpServerAsset, SkillAsset } from '@shared/assets/assetContracts'
import { estimateModelTextTokens, estimateModelJsonTokens, type TextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import {
  parseWorkspaceContextSummaryRequest,
  WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS,
  workspaceContextTargetKey,
  type WorkspaceContextSummarySnapshot,
  type WorkspaceContextSummaryTarget,
  type WorkspaceFolderContextSummary,
} from '@shared/workspace/workspaceContextSummary'
import { describeChatSkill } from '../assets/skill-discovery'
import { loadConfig } from '../config/config-store'
import { refreshSessionRuntimeAssetInventory } from '../harness/agents/agent-runtime-assembly'
import { projectProjectMemoryContext } from '../harness/memory/project-memory-context'
import { captureWorkspaceAgentsSnapshot, projectWorkspaceAgentsContext } from '../harness/context/workspace-agents-context'
import { normalizeFilesystemPathForComparison } from '../sandbox/filesystem/filesystem-path-normalization'
import { waitForScheduledDocumentContextProjectionRefreshForWorkspace } from './documents/document-context-policies'
import { readProjectMemoryDocument, readProjectMemoryStatus } from './project-memory'

function buildExcerpt(body: string): string {
  const cleaned = body.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim()
  return cleaned.length <= 180 ? cleaned : `${cleaned.slice(0, 180)}…`
}

function summarizeWorkspaceInventoryAssets(inventory: AssetInventoryResult, workspacePath: string, family: TextTokenFamily) {
  const skills = inventory.assets
    .filter((entry): entry is AssetInventoryEntry<SkillAsset> => entry.scope === 'workspace' && entry.kind === 'skill' && entry.asset.kind === 'skill')
    .map(entry => {
      const described = describeChatSkill(entry)
      const estimatedTokens = estimateModelJsonTokens(JSON.stringify(described), family)
      const pluginName = typeof entry.asset.metadata?.extensionName === 'string'
        ? entry.asset.metadata.extensionName
        : undefined
      const entryFile = path.isAbsolute(entry.manifestPath)
        ? (/\.md$/iu.test(entry.manifestPath) ? entry.manifestPath : path.resolve(path.dirname(entry.manifestPath), entry.asset.entry))
        : undefined
      const relRaw = entryFile ? path.relative(workspacePath, entryFile).replace(/\\/gu, '/') : ''
      const relativePath = relRaw && !relRaw.startsWith('..') && !path.isAbsolute(relRaw) ? relRaw : undefined
      const body = typeof entry.asset.metadata?.body === 'string' && entry.asset.metadata.body.trim()
        ? entry.asset.metadata.body
        : undefined
      return {
        id: entry.asset.id,
        name: entry.asset.name,
        enabled: Boolean(entry.asset.enabled && !entry.availabilityError),
        description: entry.asset.description ?? '',
        estimatedTokens,
        ...(pluginName ? { pluginName } : {}),
        ...(relativePath ? { relativePath } : {}),
        ...(body ? { body } : {}),
      }
    })
    .sort((left, right) => right.estimatedTokens - left.estimatedTokens || left.name.localeCompare(right.name))

  const mcpServers = inventory.assets
    .filter((entry): entry is AssetInventoryEntry<McpServerAsset> => entry.scope === 'workspace' && entry.kind === 'mcp-server' && entry.asset.kind === 'mcp-server')
    .map(entry => ({
      id: entry.asset.id,
      name: entry.asset.name,
      enabled: entry.asset.enabled !== false,
      transport: entry.asset.transport,
    }))

  const skillTokens = skills
    .filter(skill => skill.enabled)
    .reduce((sum, skill) => sum + skill.estimatedTokens, 0)

  return { skillTokens, skills, mcpServers }
}

async function inspectWorkspaceFolderByPath(input: {
  key: string
  workspaceId: string
  sessionId?: string
  workspacePath: string
  existingInventory?: AssetInventoryResult
  family?: TextTokenFamily
}): Promise<WorkspaceFolderContextSummary> {
  const family = input.family ?? 'codex'
  const estimateTextTokens = (text: string | undefined) => estimateModelTextTokens(text, family)
  const folderName = path.basename(input.workspacePath.replace(/[\\/]+$/u, '')) || input.workspacePath
  const [agentsResult, memoryResult, docsResult, inventoryResult] = await Promise.allSettled([
    captureWorkspaceAgentsSnapshot(input.workspacePath),
    (async () => {
      try {
        return await readProjectMemoryDocument(input.workspaceId, input.sessionId)
      } catch {
        const fallbackStatus = await readProjectMemoryStatus(input.workspaceId, input.sessionId)
        return { status: fallbackStatus, exists: false, content: '', absolutePath: '' }
      }
    })(),
    waitForScheduledDocumentContextProjectionRefreshForWorkspace(input.workspacePath),
    input.existingInventory ? Promise.resolve(input.existingInventory) : refreshSessionRuntimeAssetInventory(input.workspacePath),
  ])

  const agentsSnapshot = agentsResult.status === 'fulfilled' ? agentsResult.value : undefined
  const projectedAgents = projectWorkspaceAgentsContext(agentsSnapshot)
  const agentsText = projectedAgents[0]?.content.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? ''
  const instructions: WorkspaceFolderContextSummary['instructions'] = agentsSnapshot
    ? {
        present: true,
        fileName: agentsSnapshot.fileName,
        compatibilityFallback: agentsSnapshot.compatibilityFallback,
        mode: agentsSnapshot.mode,
        totalLines: agentsSnapshot.totalLines,
        estimatedTokens: estimateTextTokens(agentsText),
        budgetTokens: WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS,
        excerpt: buildExcerpt(agentsSnapshot.body),
        content: agentsText,
        rawBody: agentsSnapshot.body,
      }
    : {
        present: false,
        estimatedTokens: 0,
        budgetTokens: WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS,
      }

  const memoryDoc = memoryResult.status === 'fulfilled' ? memoryResult.value : null
  const memory: WorkspaceFolderContextSummary['memory'] = (() => {
    if (!memoryDoc) {
      return {
        enabled: false,
        status: 'unavailable',
        estimatedTokens: 0,
        storedTokens: 0,
        reason: memoryResult.status === 'rejected'
          ? (memoryResult.reason instanceof Error ? memoryResult.reason.message : String(memoryResult.reason))
          : undefined,
      }
    }
    const status = memoryDoc.status
    const activeSnapshot = {
      ...status,
      enabled: true,
      status: memoryDoc.exists ? ('ready' as const) : ('missing' as const),
      ...(memoryDoc.exists ? { content: memoryDoc.content } : {}),
    }
    const projectedWhenEnabled = projectProjectMemoryContext(activeSnapshot)
    const memoryText = projectedWhenEnabled[0]?.content.filter(part => part.type === 'text').map(part => part.text).join('\n\n') ?? ''
    const storedTokens = memoryDoc.exists && memoryDoc.content.trim()
      ? estimateTextTokens(memoryText)
      : status.enabled
        ? estimateTextTokens(memoryText)
        : 0
    const effectiveStatus = !status.enabled
      ? 'disabled'
      : status.status === 'unavailable'
        ? 'unavailable'
        : memoryDoc.exists
          ? 'ready'
          : 'missing'
    return {
      enabled: status.enabled,
      status: effectiveStatus,
      estimatedTokens: status.enabled && status.status !== 'unavailable' ? estimateTextTokens(memoryText) : 0,
      storedTokens,
      ...(memoryText ? { content: memoryText } : {}),
      ...(memoryDoc.exists && memoryDoc.content ? { rawBody: memoryDoc.content } : {}),
      ...(status.reason ? { reason: status.reason } : {}),
    }
  })()

  const docsProjection = docsResult.status === 'fulfilled' ? docsResult.value.projection : null
  const pinnedEntries = (docsProjection?.pinned ?? []).map(entry => {
    const raw = [entry.path, entry.title, entry.excerpt].filter(Boolean).join('\n')
    return {
      path: entry.path,
      title: entry.title,
      source: entry.source,
      estimatedTokens: entry.missing ? 0 : estimateTextTokens(raw),
      ...(entry.missing ? { missing: true } : {}),
    }
  })
  const pinnedContent = docsProjection?.pinned.length
    ? docsProjection.pinned
      .map(entry => `### ${entry.title} (${entry.path})\n${entry.missing ? '[文件缺失]' : entry.excerpt}`)
      .join('\n\n')
    : undefined
  const pinnedDocuments: WorkspaceFolderContextSummary['pinnedDocuments'] = {
    estimatedTokens: pinnedEntries.reduce((sum, item) => sum + item.estimatedTokens, 0),
    excludedCount: docsProjection?.excluded.length ?? 0,
    entries: pinnedEntries,
    ...(pinnedContent ? { content: pinnedContent } : {}),
  }

  const assets: WorkspaceFolderContextSummary['assets'] = inventoryResult.status === 'fulfilled'
    ? summarizeWorkspaceInventoryAssets(inventoryResult.value, input.workspacePath, family)
    : { skillTokens: 0, skills: [], mcpServers: [] }

  return {
    key: input.key,
    workspaceId: input.workspaceId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    workspacePath: input.workspacePath,
    folderName,
    instructions,
    memory,
    pinnedDocuments,
    assets,
  }
}

async function readTargetSummary(target: WorkspaceContextSummaryTarget): Promise<WorkspaceFolderContextSummary> {
  const key = workspaceContextTargetKey(target)
  try {
    const status = await readProjectMemoryStatus(target.workspaceId, target.sessionId)
    return await inspectWorkspaceFolderByPath({
      key,
      workspaceId: status.workspaceId,
      sessionId: status.sessionId,
      workspacePath: status.workspacePath,
    })
  } catch (error) {
    return {
      key,
      workspaceId: target.workspaceId,
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      workspacePath: '',
      folderName: target.workspaceId,
      instructions: { present: false, estimatedTokens: 0, budgetTokens: WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS },
      memory: { enabled: false, status: 'unavailable', estimatedTokens: 0, storedTokens: 0 },
      pinnedDocuments: { estimatedTokens: 0, excludedCount: 0, entries: [] },
      assets: { skillTokens: 0, skills: [], mcpServers: [] },
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function readWorkspaceContextSummary(raw: unknown): Promise<WorkspaceContextSummarySnapshot> {
  const request = parseWorkspaceContextSummaryRequest(raw)
  const seen = new Set<string>()
  const uniqueTargets = request.targets.filter(target => {
    const key = workspaceContextTargetKey(target)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const folders = await Promise.all(uniqueTargets.map(readTargetSummary))
  return { folders }
}

/** Projects workspace-bound auxiliary context for Agent Context Preview when a registered workspace is selected. */
export async function readWorkspaceContextPreviewForPath(
  workspacePath: string,
  inventory: AssetInventoryResult,
  family: TextTokenFamily = 'codex',
): Promise<AgentContextPreviewWorkspace | undefined> {
  const normalized = normalizeFilesystemPathForComparison(workspacePath)
  const registered = (loadConfig(['workspaces']).workspaces ?? []).find(
    entry => !entry.sessionId && normalizeFilesystemPathForComparison(entry.path) === normalized,
  )
  if (!registered) return undefined
  const summary = await inspectWorkspaceFolderByPath({
    key: registered.id,
    workspaceId: registered.id,
    workspacePath: registered.path,
    existingInventory: inventory, family,
  })
  const entries: AgentContextPreviewWorkspaceEntry[] = []
  const instructionsTitle = summary.instructions.present && summary.instructions.fileName
    ? `工程约定（${summary.instructions.fileName}）`
    : '工程约定（AGENTS.md）'
  const instructionsTag = !summary.instructions.present
    ? '未配置'
    : summary.instructions.mode === 'index'
      ? `超 10K 预算 · 标题索引（${summary.instructions.totalLines ?? 0} 行）`
      : summary.instructions.compatibilityFallback
        ? `全文内联 · 兼容回退（${summary.instructions.totalLines ?? 0} 行）`
        : `全文内联（${summary.instructions.totalLines ?? 0} 行）`
  entries.push({
    id: 'workspace-agents',
    title: instructionsTitle,
    tag: instructionsTag,
    status: !summary.instructions.present
      ? 'missing'
      : summary.instructions.mode === 'index'
        ? 'index'
        : 'ready',
    content: summary.instructions.content ?? '',
    estimatedTokens: summary.instructions.estimatedTokens,
  })

  const memoryTag = summary.memory.status === 'disabled'
    ? '已停用'
    : summary.memory.status === 'unavailable'
      ? '读取不可用'
      : summary.memory.status === 'missing'
        ? (summary.memory.enabled ? '已启用 · 尚未写入内容' : '未创建')
        : '已启用'
  entries.push({
    id: 'project-memory',
    title: '项目记忆',
    tag: memoryTag,
    status: summary.memory.status,
    content: summary.memory.content ?? '',
    estimatedTokens: summary.memory.estimatedTokens,
  })

  if (summary.pinnedDocuments.entries.length > 0) {
    entries.push({
      id: 'pinned-documents',
      title: '固定文档上下文',
      tag: `${summary.pinnedDocuments.entries.length} 项固定`,
      status: 'ready',
      content: summary.pinnedDocuments.content ?? '',
      estimatedTokens: summary.pinnedDocuments.estimatedTokens,
    })
  }

  const totalTokens = entries.reduce((sum, entry) => sum + entry.estimatedTokens, 0)
  return {
    workspacePath: summary.workspacePath,
    folderName: summary.folderName,
    totalTokens,
    entries,
  }
}
