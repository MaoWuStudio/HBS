// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryEntry, SkillAsset } from '@shared/assets/assetContracts'
import type { HbsWorkspaceSessionProfile } from '@hongbaoshu/frontend-api/plugin'
import { allowsSkillDiscovery, resolveEffectiveSkillEntries } from '@shared/assets/skillCatalog'
import { discoverySurface } from '@shared/extensions/pluginDiscovery'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { COMPANION_HIDDEN_TOOL_NAMES, LIFECYCLE_TOOL_NAMES, SESSION_CONFIGURABLE_TOOL_NAMES, isSessionToolSelected } from '@shared/tools/toolConfiguration'
import { TOOL_USER_PRESENTATION } from '@shared/tools/toolUserPresentation'
import { sceneAllowsBuiltin } from '@shared/workspace/workspaceCollections'
import {
  capabilityIdentifier, capabilityKind, defaultCapabilityTiming, independentSurface, readSurfaceScopes, readCapabilityRules, readCapabilityScopes, replaceCapabilityRules,
  type CapabilityCatalog, type CapabilityItem, type CapabilitySettings,
} from '@shared/workspace/capabilityPolicy'
import { loadConfig, updateConfig } from '../config/config-store'
import { capabilityCollections } from '../harness/agents/workspace-session-profile'
import { updateCapabilityScopes } from './capability-scopes'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { resolveAgentConfigurationRuntimeAssembly, selectableChatSkills } from '../harness/agents/agent-runtime-assembly'
import { readHostAssetInventory } from '../assets/host-asset-inventory'
import { projectHbsCoreChatRuntimeToolCatalog } from '../harness/chat/hbs-core-chat-tool-catalog-projection'
import { listMcpServerRuntimes } from '../tools/mcp/mcp-server-lifecycle'
import { managedResources } from './agent-surfaces'

interface Surface {
  independent?: boolean
  packageId?: string
  skillSlots?: readonly string[]
  id: string
  name: string
  mountedSkillIds?: string[]
  selection?: { extensionId: string; slotId?: string; appId?: string }
}

// Use the same owner-qualified identities as Host dispatch. UI shortcuts, app
// surfaces, and the list of workspaces displayed in a sidebar are independent.
function capabilitySurfaces(installs = getExtensionManager().readWorkbenchInstallations()): Surface[] {
  const result: Surface[] = [{ id: 'chat', name: '主对话' }]
  for (const { id: extensionId, manifest, installed, enabled } of installs) {
    if (!installed || !enabled) continue
    const mounts = (ref?: HbsWorkspaceSessionProfile | string) => {
      const profile = typeof ref === 'string' ? manifest.contributes.sessionProfiles?.find(p => p.id === ref) : ref
      if (!profile || (profile.skills === undefined && profile.envelopeMode !== 'bare'
        && profile.inheritUserPreset !== 'none' && profile.inheritUserPreset !== 'sampling-only')) return {}
      return { mountedSkillIds: (profile.skills ?? []).map(id => 'extension:' + manifest.id + ':' + id) }
    }
    for (const slot of manifest.contributes.workspaceSlots ?? []) {
      const selection = { extensionId, slotId: slot.id }
      result.push({ id: discoverySurface(selection), name: slot.name, packageId: manifest.id, selection, ...mounts(slot.sessionProfile) })
    }
    for (const surface of manifest.contributes.agentSurfaces ?? []) {
      const app = manifest.contributes.apps.find(app => app.id === surface.id)
      if (!app) continue
      const secretary = manifest.id === 'hbs.secretary' && app.id === 'secretary'
      result.push({ id: independentSurface(manifest.id, app.id), packageId: manifest.id,
        name: secretary ? '个人秘书' : app.title, independent: true,
        skillSlots: surface.skillSlots?.filter(id => manifest.contributes.skillSlots?.some(s => s.id === id && s.kind === 'ui')),
        ...(!secretary && { mountedSkillIds: (manifest.contributes.skills ?? []).map(s => 'extension:' + manifest.id + ':' + s.id) }) })
    }
    for (const app of manifest.contributes.apps) {
      if (app.hostSurface !== 'chat' || !app.sessionProfile) continue
      const selection = { extensionId, appId: app.id }
      result.push({ id: discoverySurface(selection), name: app.title, packageId: manifest.id, selection, ...mounts(app.sessionProfile) })
    }
  }
  return result
}

const publicSurface = ({ selection: _selection, ...surface }: Surface) => surface

export function readCapabilitySettings(): CapabilitySettings {
  const installs = getExtensionManager().readWorkbenchInstallations()
  const config = loadConfig(['capabilityRules', 'capabilityScopes', 'capabilitySurfaceScopes', 'workspaceCollections', 'workspaces'])
  return {
    surfaces: capabilitySurfaces(installs).map(publicSurface),
    surfaceScopes: readSurfaceScopes(config.capabilitySurfaceScopes), managed: managedResources(installs), rules: readCapabilityRules(config.capabilityRules),
    scopes: readCapabilityScopes(config.capabilityScopes),
    collections: capabilityCollections(config).map(({ id, name }) => ({ id, name })),
  }
}

function fields(input: unknown, keys: string[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))) {
    throw new Error('capability_request_invalid')
  }
  return input as Record<string, unknown>
}

export function saveCapabilitySettings(input: unknown): CapabilitySettings {
  const { kind, ids, rules, collectionIds, surfaceIds } = fields(input, ['kind', 'ids', 'rules', 'collectionIds', 'surfaceIds'])
  if (!capabilityKind(kind) || !Array.isArray(ids) || !ids.length || !ids.every(capabilityIdentifier)) throw new Error('capability_target_invalid')
  if (collectionIds != null && (!Array.isArray(collectionIds) || !collectionIds.length || !collectionIds.every(capabilityIdentifier))) throw new Error('capability_scope_invalid')
  if (surfaceIds != null && (!Array.isArray(surfaceIds) || !surfaceIds.every(capabilityIdentifier))) throw new Error('capability_surface_invalid')
  const targets = new Set<string>(ids)
  const knownSurfaces = surfaceIds !== undefined ? new Set(capabilitySurfaces().map(item => item.id)) : new Set<string>()
  const next = readCapabilityRules(rules, true)
  if (next.some(rule => rule.kind !== kind || !targets.has(rule.id))) throw new Error('capability_target_mismatch')
  updateConfig(config => ({
    ...(surfaceIds !== undefined && { capabilitySurfaceScopes: updateCapabilityScopes(config.capabilitySurfaceScopes, kind, ids, surfaceIds,
      knownSurfaces, false, 'surfaceIds') }),
    capabilityRules: replaceCapabilityRules(config.capabilityRules, next, rule => rule.kind === kind && targets.has(rule.id)),
    ...(collectionIds !== undefined && { capabilityScopes: updateCapabilityScopes(config.capabilityScopes, kind, ids, collectionIds,
      new Set(capabilityCollections(config).map(item => item.id))) }),
  }))
  return readCapabilitySettings()
}

const serviceStatus = {
  running: '已连接', starting: '连接中', stopping: '正在断开', stopped: '尚未连接',
  failed: '连接失败', unhealthy: '连接异常', unsupported: '协议不兼容', not_configured: '尚未配置',
}

export async function listChatSkillManifests(input: unknown) {
  const { sessionId, workspacePath } = fields(input, ['sessionId', 'workspacePath'])
  if ((sessionId != null && !capabilityIdentifier(sessionId)) || (workspacePath != null && typeof workspacePath !== 'string')) {
    throw new Error('capability_request_invalid')
  }
  const inventory = await readHostAssetInventory({ sessionId, workspacePath, kinds: ['skill'] }, 'chat-skills')
  return selectableChatSkills(inventory, sessionId ?? undefined)
}

/** Preview the default persona under this surface, before applying the editor
 * draft. No credential, endpoint, skill body or executable binding crosses IPC. */
export async function readWorkspaceCapabilities(input: unknown): Promise<CapabilityCatalog> {
  const { kind, collectionId, workspaceId, surface = 'chat' } = fields(input, ['kind', 'collectionId', 'workspaceId', 'surface'])
  if (!capabilityKind(kind) || !capabilityIdentifier(surface) || (collectionId !== undefined && !capabilityIdentifier(collectionId))
    || (workspaceId !== undefined && !capabilityIdentifier(workspaceId))) throw new Error('capability_request_invalid')
  const installs = getExtensionManager().readWorkbenchInstallations()
  const known = capabilitySurfaces(installs).filter(s => !s.independent)
  const policies = managedResources(installs).filter(item => item.kind === kind)
  const choice = known.find(entry => entry.id === surface)
  if (!choice) throw new Error('工作面不可用')
  const root = workspaceId && loadConfig(['workspaces']).workspaces?.find(w => w.id === workspaceId && !w.sessionId)
  if (workspaceId && !root) throw new Error('工作区目录不可用')
  const { assembly, inventory, route, config } = await resolveAgentConfigurationRuntimeAssembly(undefined, root ? root.path : null, choice.selection, { collectionId })
  const outside = new Set(readCapabilityScopes(config.capabilityScopes).filter(scope =>
    scope.kind === kind && (!collectionId || !scope.collectionIds.includes(collectionId))).map(scope => scope.id))
  if (choice.selection && !assembly.scene) throw new Error('工作面不可用')
  const policy = assembly.capabilityPolicy
  const items: CapabilityItem[] = []
  const toolsActive = isRuntimeContextSourceActive(assembly.runtimeContextPolicy, 'tools')
  if (kind === 'skill') {
    const entries = resolveEffectiveSkillEntries(inventory.assets.filter((entry): entry is AssetInventoryEntry<SkillAsset> =>
      entry.kind === 'skill' && entry.asset.kind === 'skill'))
    for (const entry of entries) {
      const { id, name } = entry.asset
      const action = policy?.skills[id]
      const reason = action === 'off' || !entry.asset.enabled ? '全局已停用' : entry.availabilityError ? '技能不可用'
        : assembly.mountedSkillIds && !assembly.mountedSkillIds.includes(id) ? '此工作面未开放' : undefined
      const mountedBody = assembly.mountedSkillIds?.includes(id)
      const implicit = mountedBody || allowsSkillDiscovery(entry)
      const timing = action && action !== 'off' ? action : defaultCapabilityTiming(kind, id, !mountedBody && entry.asset.exposureMode === 'explicit-only')
      items.push({ kind, id, name, enabled: !reason, reason, timing: implicit ? timing : undefined, mountedBody,
        status: !implicit ? '我选用时提供简介' : undefined, descriptionTokens: estimateTextTokens(entry.asset.description ?? '') })
    }
  } else if (kind === 'tool') {
    const configurable = new Set<string>(SESSION_CONFIGURABLE_TOOL_NAMES)
    const seen = new Set<string>([...LIFECYCLE_TOOL_NAMES, ...COMPANION_HIDDEN_TOOL_NAMES])
    for (const entry of projectHbsCoreChatRuntimeToolCatalog().entries) {
      const id = entry.logicalName
      if (seen.has(id)) continue
      seen.add(id)
      const action = policy?.tools[id]
      const selected = configurable.has(id) ? isSessionToolSelected(id, assembly.toolPreferences, { provider: route.apiProvider, model: route.model })
        : assembly.permittedTools.includes(id)
      const reason = action === 'off' ? '全局已停用' : !entry.hbsCoreChat.available ? '工具不可用'
        : !sceneAllowsBuiltin(assembly.builtinTools, id) ? '此工作面未开放'
          : !toolsActive || !selected ? '默认人格未启用' : undefined
      const supportsCatalog = sceneAllowsBuiltin(assembly.builtinTools, 'access_tool_catalog') && policy?.tools.access_tool_catalog !== 'off'
      const timing = action && action !== 'off' ? action : defaultCapabilityTiming(kind, id)
      const name = Object.hasOwn(TOOL_USER_PRESENTATION, id) ? TOOL_USER_PRESENTATION[id as keyof typeof TOOL_USER_PRESENTATION][0] : id
      items.push({ kind, id, name, enabled: !reason, timing: supportsCatalog ? timing : undefined, reason })
    }
  } else {
    const status = new Map(listMcpServerRuntimes().map(runtime => [runtime.serverId, serviceStatus[runtime.status]]))
    const seen = new Set<string>()
    for (const { asset, availabilityError } of inventory.assets) {
      if (asset.kind !== 'mcp-server' || seen.has(asset.id)) continue
      const { id, name } = asset
      seen.add(id)
      const reason = policy?.mcpDisabled.includes(id) || !asset.enabled ? '全局已停用' : availabilityError ? '服务不可用'
        : !toolsActive || !assembly.selectedMcpServerIds?.includes(id) ? '未挂载到当前工作面' : undefined
      items.push({ kind, id, name, enabled: !reason, reason, status: status.get(id) ?? '尚未连接' })
    }
  }
  for (const item of items) if (outside.has(item.id)) {
    item.outsideScope = true
    item.enabled = false
    item.reason = '未纳入此工作区'
  }
  return { surfaces: known.map(publicSurface), items: items.filter(item => {
    const managed = policies.find(policy => policy.id === item.id)
    return managed?.presentation !== 'plugin' && managed?.management !== 'plugin'
  }).sort((a, b) => Number(b.enabled) - Number(a.enabled)) }
}
