// SPDX-License-Identifier: MPL-2.0
import type { HarnessToolDefinition } from '@hongbaoshu/harness-core'
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import type { AgentContextPreviewSources, AgentContextPreviewSubagentEntry } from '@shared/agents/agentContextPreview'
import { estimateUtf8Tokens } from '@shared/runtime/tokenEstimate'
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { isSessionToolSelected, mcpToolPreferenceKey } from '@shared/tools/toolConfiguration'
import { describeChatSkill, discoverableChatSkills } from '../../assets/skill-discovery'
import type { SessionRuntimeAssemblyResult } from '../agents/agent-runtime-assembly'
import { readNativeAgentTaskProfiles } from '../agents/agent-task-session'
import { projectHbsMcpToolDefinition } from '../tool-bindings/mcp-tools'

export interface AgentContextSourcesTarget {
  readonly provider: string
  readonly model?: string
}

/** Reuse the declaration/catalog owners. Installed UI packages and deferred bodies add no initial context. */
export function projectAgentContextSources(
  assembly: SessionRuntimeAssemblyResult,
  inventory: AssetInventoryResult,
  definitions: readonly HarnessToolDefinition[],
  native: boolean,
  target?: AgentContextSourcesTarget,
): AgentContextPreviewSources {
  const sources: AgentContextPreviewSources = { mcp: [], plugins: [] }
  const toolsEnabled = isRuntimeContextSourceActive(assembly.runtimeContextPolicy, 'tools')
  const definitionTokens = new Map(definitions.map(tool => [tool.name, estimateUtf8Tokens(JSON.stringify(tool))]))
  const direct = new Set(definitions.map(tool => tool.name))
  const pluginFor = (metadata: Record<string, unknown> | undefined) => {
    const id = metadata?.extensionId
    if (typeof id !== 'string' || !id) return undefined
    let plugin = sources.plugins.find(value => value.id === id)
    if (!plugin) {
      const name = metadata.extensionName ?? metadata.extensionPackageId
      plugin = {
        id,
        name: typeof name === 'string' ? name : id,
        skills: [],
        mcpServerIds: [],
        estimatedTokens: 0,
        skillItems: [],
        mcpItems: [],
      }
      sources.plugins.push(plugin)
    }
    return plugin
  }

  if (!assembly.extensionAgent && isRuntimeContextSourceActive(assembly.runtimeContextPolicy, 'skills')) {
    for (const entry of discoverableChatSkills(inventory)) {
      const plugin = pluginFor(entry.asset.metadata)
      if (!plugin) continue
      const tokens = estimateUtf8Tokens(JSON.stringify(describeChatSkill(entry)))
      plugin.skills.push(entry.asset.name)
      plugin.skillItems?.push({ id: entry.asset.id, name: entry.asset.name, estimatedTokens: tokens })
      plugin.estimatedTokens = (plugin.estimatedTokens ?? 0) + tokens
    }
  }

  for (const id of new Set(assembly.selectedMcpServerIds ?? [])) {
    const entries = assembly.capabilityEntries.filter(entry => entry.kind === 'mcp.tool' && entry.sourceRef.id === id)
    const source = entries[0]?.sourceRef
    const asset = assembly.mcpServerAssets.find(entry => entry.id === id)
      ?? inventory.assets.find(entry => entry.kind === 'mcp-server' && entry.asset.id === id
        && (!source?.scope || entry.scope === source.scope) && (!source?.manifestPath || entry.manifestPath === source.manifestPath))?.asset
    const admitted = native && toolsEnabled ? entries.filter(entry => entry.enabled && entry.mounted && entry.audit.executable
      && isSessionToolSelected(mcpToolPreferenceKey(id, entry.name), assembly.toolPreferences)) : []
    const tools = admitted.flatMap(entry => {
      const definition = projectHbsMcpToolDefinition(entry)
      const exposure = direct.has(definition.name) ? 'direct' : direct.has('access_tool_catalog') ? 'deferred' : undefined
      if (!exposure) return []
      const estimatedTokens = exposure === 'direct'
        ? (definitionTokens.get(definition.name) ?? estimateUtf8Tokens(JSON.stringify(definition)))
        : 0
      return [{ name: entry.name, exposure, estimatedTokens } as const]
    })
    const serverName = asset?.name ?? entries[0]?.sourceRef.name ?? id
    const status = !native ? 'external' : !toolsEnabled || asset?.enabled === false ? 'disabled' : entries.some(entry => entry.enabled && entry.mounted && entry.audit.executable) ? 'ready' : 'unavailable'
    const serverTokens = tools.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
    sources.mcp.push({ id, name: serverName, status, estimatedTokens: serverTokens, tools })
    const plugin = pluginFor(asset?.metadata)
    if (plugin) {
      plugin.mcpServerIds.push(id)
      plugin.mcpItems?.push({
        id,
        name: serverName,
        status,
        directCount: tools.filter(tool => tool.exposure === 'direct').length,
        deferredCount: tools.filter(tool => tool.exposure === 'deferred').length,
        estimatedTokens: serverTokens,
      })
      plugin.estimatedTokens = (plugin.estimatedTokens ?? 0) + serverTokens
    }
  }

  const spawnSelected = toolsEnabled
    && isSessionToolSelected('spawn_agent', assembly.toolPreferences, { provider: target?.provider ?? '' })

  if (!native) {
    sources.subagents = { status: 'external', estimatedTokens: 0, entries: [] }
  } else if (!spawnSelected) {
    sources.subagents = { status: 'disabled', estimatedTokens: 0, entries: [] }
  } else if (!direct.has('dispatch_agent_task')) {
    sources.subagents = { status: 'unavailable', estimatedTokens: 0, entries: [] }
  } else {
    const resolved = readNativeAgentTaskProfiles({
      provider: target?.provider ?? '',
      ...(target?.model ? { model: target.model } : {}),
    })
    if (resolved.profileError) {
      sources.subagents = { status: 'unavailable', estimatedTokens: 0, entries: [] }
    } else {
      const subagentEntries: AgentContextPreviewSubagentEntry[] = resolved.profiles.map(profile => {
        const estimatedTokens = estimateUtf8Tokens(JSON.stringify(profile))
        const modelLabel = profile.modelSource === 'subagent_profile' && profile.model
          ? `${profile.provider ? `${profile.provider} · ` : ''}${profile.model}`
          : '跟随父会话模型'
        return {
          id: profile.id,
          name: profile.name,
          role: profile.role,
          modelLabel,
          content: JSON.stringify(profile, null, 2),
          estimatedTokens,
        }
      }).sort((left, right) => right.estimatedTokens - left.estimatedTokens || left.name.localeCompare(right.name))
      sources.subagents = {
        status: 'ready',
        estimatedTokens: subagentEntries.reduce((sum, entry) => sum + entry.estimatedTokens, 0),
        entries: subagentEntries,
      }
    }
  }

  return sources
}
