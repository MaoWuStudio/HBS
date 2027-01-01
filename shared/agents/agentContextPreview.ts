// SPDX-License-Identifier: MPL-2.0
import { isSessionCompactionMode, type RuntimeCompactionPrompt, type SessionCompactionMode } from '../runtime/runtimeContextPolicy'
import type { ModelTuningOverlay } from '../prompts/modelTuning'
import { PROMPT_SCOPES } from '../prompts/officialModelPrompts'
import { createSessionExecutionRoute } from '../runtime/sessionExecutionRoute'

export const AGENT_CONTEXT_PREVIEW_CHANNEL = 'config:agent-context-preview:get' as const

export interface AgentContextPreviewRequest {
  profileId: string
  /** Main chat selection only. Null means no selection. Omission preserves profile previews. */
  mainModelId?: string | null
  workspacePath?: string | null
  extensionId?: string
  slotId?: string
  sessionProfileId?: string
  envelopeMode?: 'collab' | 'autonomous' | 'bare'
}
export interface AgentContextPreviewSection { id: string; title: string; content: string; estimatedTokens: number; blockId?: string; toggleable?: boolean; enabled?: boolean }
export interface AgentContextPreviewSkillEntry {
  id: string
  name: string
  scope: string
  description: string
  content: string
  estimatedTokens: number
  sourceName?: string
}
export interface AgentContextPreviewSubagentEntry {
  id: string
  name: string
  role: string
  modelLabel: string
  content: string
  estimatedTokens: number
}
/** Attribution only: these sources overlap the skill catalog and tool definitions, never another token charge. */
export interface AgentContextPreviewSources {
  mcp: Array<{
    id: string
    name: string
    status: 'ready' | 'unavailable' | 'disabled' | 'external'
    estimatedTokens?: number
    tools: Array<{ name: string; exposure: 'direct' | 'deferred'; estimatedTokens?: number }>
  }>
  plugins: Array<{
    id: string
    name: string
    skills: string[]
    mcpServerIds: string[]
    estimatedTokens?: number
    skillItems?: Array<{ id: string; name: string; estimatedTokens: number }>
    mcpItems?: Array<{
      id: string
      name: string
      status: 'ready' | 'unavailable' | 'disabled' | 'external'
      directCount: number
      deferredCount: number
      estimatedTokens: number
    }>
  }>
  subagents?: {
    status: 'ready' | 'unavailable' | 'disabled' | 'external'
    estimatedTokens: number
    entries: AgentContextPreviewSubagentEntry[]
  }
}
export interface AgentContextPreviewWorkspaceEntry {
  id: string
  title: string
  tag: string
  status: 'ready' | 'index' | 'missing' | 'disabled' | 'unavailable'
  content: string
  estimatedTokens: number
}
export interface AgentContextPreviewWorkspace {
  workspacePath: string
  folderName: string
  totalTokens: number
  entries: AgentContextPreviewWorkspaceEntry[]
}
export interface AgentContextPreviewAuxiliary {
  compaction: {
    enabled: boolean; mode: SessionCompactionMode; modelLabel: string
    source: Exclude<RuntimeCompactionPrompt['source'], 'session'>; sourceLabel: string; promptModuleId?: string
    instruction: string; estimatedTokens: number
  }
  approvalReviewer: {
    permissionMode: 'request' | 'approve_for_me' | 'full_access'
    reviewerModelLabel: string; systemPrompt: string; hostOverlayPrompt?: string; estimatedPromptTokens: number
    tools: Array<{ name: string; description: string; content: string; estimatedTokens: number }>
    estimatedToolTokens: number
  }
}

export interface AgentContextPreview {
  auxiliary?: AgentContextPreviewAuxiliary
  profileId: string
  profileName: string
  model: { id: string; provider: string | null; backendType: string }
  instructions: AgentContextPreviewSection[]
  modelTuning: Pick<ModelTuningOverlay, 'family' | 'officialPromptId' | 'unmatchedOfficialScope' | 'builtinFamilyEnabled' | 'matchedRules' | 'content'> & {
    enabled: boolean
    mode: 'collab' | 'autonomous' | 'bare'
  }
  persona: { content: string; estimatedTokens: number; moduleCount: number }
  skills: {
    content: string
    estimatedTokens: number
    /** Skills actually included at the start, excluding an optional lookup notice. */
    skillCount: number
    lookupCount?: number
    manualCount?: number
    mode?: 'catalog' | 'instructions' | 'deferred'
    entries?: AgentContextPreviewSkillEntry[]
  }
  tools: Array<{ name: string; description?: string; content: string; estimatedTokens: number }>
  /** On-demand originals are visible for inspection, without adding them to the request estimate. */
  deferredTools?: AgentContextPreview['tools']
  sources: AgentContextPreviewSources
  workspace?: AgentContextPreviewWorkspace
  stats: {
    runtimeTokens: number
    modelTuningTokens: number
    personaTokens: number
    skillTokens: number
    toolTokens: number
    workspaceTokens?: number
    totalTokens: number
    complete: boolean
  }
  omissions: string[]
}

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const validTools = (value: unknown) => Array.isArray(value) && value.every(tool => record(tool) && typeof tool.name === 'string'
  && (tool.description === undefined || typeof tool.description === 'string') && typeof tool.content === 'string' && count(tool.estimatedTokens))
const statusOf = (value: unknown): value is 'ready' | 'unavailable' | 'disabled' | 'external' =>
  typeof value === 'string' && ['ready', 'unavailable', 'disabled', 'external'].includes(value)
const validAttributedItems = (value: unknown): boolean =>
  value === undefined || (Array.isArray(value) && value.every(item =>
    record(item) && typeof item.id === 'string' && typeof item.name === 'string' && count(item.estimatedTokens)))

function validAuxiliary(value: unknown): boolean {
  if (!record(value) || !record(value.compaction) || !record(value.approvalReviewer)) return false
  const { compaction: c, approvalReviewer: r } = value
  return typeof c.enabled === 'boolean' && isSessionCompactionMode(c.mode) && typeof c.modelLabel === 'string'
    && (c.source === 'builtin' || c.source === 'profile' || c.source === 'plugin-scene') && typeof c.sourceLabel === 'string'
    && (c.promptModuleId === undefined || typeof c.promptModuleId === 'string') && typeof c.instruction === 'string' && count(c.estimatedTokens)
    && (r.permissionMode === 'request' || r.permissionMode === 'approve_for_me' || r.permissionMode === 'full_access')
    && typeof r.reviewerModelLabel === 'string' && typeof r.systemPrompt === 'string' && (r.hostOverlayPrompt === undefined || typeof r.hostOverlayPrompt === 'string')
    && count(r.estimatedPromptTokens) && count(r.estimatedToolTokens) && Array.isArray(r.tools) && r.tools.every(tool => record(tool)
      && typeof tool.name === 'string' && typeof tool.description === 'string' && typeof tool.content === 'string' && count(tool.estimatedTokens))
}

export function parseAgentContextPreviewRequest(value: unknown): AgentContextPreviewRequest {
  if (!record(value) || Object.keys(value).some(key => !['profileId', 'mainModelId', 'workspacePath', 'extensionId', 'slotId', 'sessionProfileId', 'envelopeMode'].includes(key))
    || ['extensionId', 'slotId', 'sessionProfileId'].some(key => value[key] !== undefined && (typeof value[key] !== 'string' || !value[key].trim()))
    || value.envelopeMode !== undefined && (!value.extensionId || value.slotId !== undefined || value.envelopeMode !== 'collab' && value.envelopeMode !== 'autonomous' && value.envelopeMode !== 'bare')
    || (value.slotId !== undefined || value.sessionProfileId !== undefined) && value.extensionId === undefined
    || typeof value.profileId !== 'string' || !value.profileId.trim()
    || value.workspacePath !== undefined && value.workspacePath !== null && (typeof value.workspacePath !== 'string' || !value.workspacePath.trim())) {
    throw new Error('agent_context_preview_invalid_request')
  }
  const mainModelId = value.mainModelId
  if (mainModelId !== undefined && (value.extensionId !== undefined
    || mainModelId !== null && (typeof mainModelId !== 'string' || !createSessionExecutionRoute({ selectionId: mainModelId })))) {
    throw new Error('agent_context_preview_invalid_request')
  }
  return { profileId: value.profileId, ...(mainModelId !== undefined && { mainModelId }), ...(value.envelopeMode && { envelopeMode: value.envelopeMode }), ...(typeof value.extensionId === 'string' && { extensionId: value.extensionId.trim() }),
    ...(typeof value.slotId === 'string' && { slotId: value.slotId.trim() }), ...(typeof value.sessionProfileId === 'string' && { sessionProfileId: value.sessionProfileId.trim() }),
    ...(value.workspacePath === undefined ? {} : { workspacePath: value.workspacePath as string | null }) }
}

function validModelTuningPreview(value: unknown): boolean {
  return record(value) && (value.family === null || typeof value.family === 'string')
    && (value.officialPromptId === undefined || typeof value.officialPromptId === 'string')
    && (value.unmatchedOfficialScope === undefined || value.unmatchedOfficialScope === 'scoped'
      || PROMPT_SCOPES.some(scope => scope === value.unmatchedOfficialScope))
    && typeof value.builtinFamilyEnabled === 'boolean' && typeof value.enabled === 'boolean'
    && (value.mode === 'collab' || value.mode === 'autonomous' || value.mode === 'bare')
    && typeof value.content === 'string' && Array.isArray(value.matchedRules)
    && value.matchedRules.every(rule => record(rule) && typeof rule.id === 'string' && typeof rule.matcher === 'string')
}

export function parseAgentContextPreview(value: unknown): AgentContextPreview {
  if (!record(value) || typeof value.profileId !== 'string' || typeof value.profileName !== 'string'
    || !record(value.model) || typeof value.model.id !== 'string' || typeof value.model.backendType !== 'string'
    || value.model.provider !== null && typeof value.model.provider !== 'string'
    || !validModelTuningPreview(value.modelTuning)
    || value.auxiliary !== undefined && !validAuxiliary(value.auxiliary)
    || !Array.isArray(value.instructions) || !value.instructions.every(section => record(section)
      && (section.blockId === undefined || typeof section.blockId === 'string') && (section.enabled === undefined || typeof section.enabled === 'boolean')
      && (section.toggleable === undefined || typeof section.toggleable === 'boolean') && typeof section.id === 'string' && typeof section.title === 'string' && typeof section.content === 'string' && count(section.estimatedTokens))
    || !record(value.persona) || typeof value.persona.content !== 'string' || !count(value.persona.estimatedTokens) || !count(value.persona.moduleCount)
    || !record(value.skills) || typeof value.skills.content !== 'string' || !count(value.skills.estimatedTokens) || !count(value.skills.skillCount)
    || value.skills.lookupCount !== undefined && !count(value.skills.lookupCount)
    || value.skills.manualCount !== undefined && !count(value.skills.manualCount)
    || value.skills.mode !== undefined && value.skills.mode !== 'catalog' && value.skills.mode !== 'instructions' && value.skills.mode !== 'deferred'
    || (value.skills.entries !== undefined && (!Array.isArray(value.skills.entries) || !value.skills.entries.every(entry => record(entry)
      && typeof entry.id === 'string' && typeof entry.name === 'string' && typeof entry.scope === 'string'
      && typeof entry.description === 'string' && typeof entry.content === 'string' && count(entry.estimatedTokens)
      && (entry.sourceName === undefined || typeof entry.sourceName === 'string'))))
    || !validTools(value.tools) || value.deferredTools !== undefined && !validTools(value.deferredTools)
    || !record(value.sources) || !Array.isArray(value.sources.mcp) || !value.sources.mcp.every(server => record(server)
      && typeof server.id === 'string' && typeof server.name === 'string' && statusOf(server.status)
      && (server.estimatedTokens === undefined || count(server.estimatedTokens))
      && Array.isArray(server.tools) && server.tools.every(tool => record(tool) && typeof tool.name === 'string'
        && typeof tool.exposure === 'string' && ['direct', 'deferred'].includes(tool.exposure)
        && (tool.estimatedTokens === undefined || count(tool.estimatedTokens))))
    || !Array.isArray(value.sources.plugins) || !value.sources.plugins.every(plugin => record(plugin) && typeof plugin.id === 'string' && typeof plugin.name === 'string'
      && Array.isArray(plugin.skills) && plugin.skills.every(item => typeof item === 'string') && Array.isArray(plugin.mcpServerIds) && plugin.mcpServerIds.every(item => typeof item === 'string')
      && (plugin.estimatedTokens === undefined || count(plugin.estimatedTokens))
      && validAttributedItems(plugin.skillItems)
      && (plugin.mcpItems === undefined || (Array.isArray(plugin.mcpItems) && plugin.mcpItems.every(item => record(item)
        && typeof item.id === 'string' && typeof item.name === 'string' && statusOf(item.status)
        && count(item.directCount) && count(item.deferredCount) && count(item.estimatedTokens)))))
    || (value.sources.subagents !== undefined && (!record(value.sources.subagents)
      || !statusOf(value.sources.subagents.status) || !count(value.sources.subagents.estimatedTokens)
      || !Array.isArray(value.sources.subagents.entries) || !value.sources.subagents.entries.every(entry => record(entry)
        && typeof entry.id === 'string' && typeof entry.name === 'string' && typeof entry.role === 'string'
        && typeof entry.modelLabel === 'string' && typeof entry.content === 'string' && count(entry.estimatedTokens))))
    || (value.workspace !== undefined && (!record(value.workspace)
      || typeof value.workspace.workspacePath !== 'string' || typeof value.workspace.folderName !== 'string'
      || !count(value.workspace.totalTokens) || !Array.isArray(value.workspace.entries)
      || !value.workspace.entries.every(entry => record(entry)
        && typeof entry.id === 'string' && typeof entry.title === 'string' && typeof entry.tag === 'string'
        && typeof entry.status === 'string' && ['ready', 'index', 'missing', 'disabled', 'unavailable'].includes(entry.status)
        && typeof entry.content === 'string' && count(entry.estimatedTokens))))
    || !record(value.stats) || !['runtimeTokens', 'modelTuningTokens', 'personaTokens', 'skillTokens', 'toolTokens', 'totalTokens'].every(key => count(value.stats && (value.stats as Record<string, unknown>)[key]))
    || (value.stats.workspaceTokens !== undefined && !count(value.stats.workspaceTokens))
    || typeof value.stats.complete !== 'boolean' || !Array.isArray(value.omissions) || !value.omissions.every(item => typeof item === 'string')) {
    throw new Error('agent_context_preview_invalid_response')
  }
  return value as unknown as AgentContextPreview
}
