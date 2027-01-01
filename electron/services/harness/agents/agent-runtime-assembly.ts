// SPDX-License-Identifier: MPL-2.0
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { extensionAgentAssembly } from '../../extensions/extension-agent-runtime'
import { getExtensionManager } from '../../extensions/extension-manager-instance'
import { independentSurface, SECRETARY_SURFACE } from '@shared/workspace/capabilityPolicy'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { secretaryModelToolName } from '../../secretary/secretary-tool-disclosure'
import { mediaReadImplementationKey } from '@shared/tools/mediaRead'
import { secretaryAssembly } from '../../secretary/secretary-runtime'
import { ensureBrowserControlPlugin, isBrowserControlPluginReady, browserControlOwnsMcp, browserControlUnavailableReason } from '../../browser/browser-control-plugin'
import { ensureComputerUsePlugin } from '../../computer-use/computer-use-plugin'
import { hasRequiredControlPlugin } from '../../host/control-tool-availability'
import { yieldToWorkbench } from '../../session-operations/yield-to-workbench'
import { COMPUTER_USE_TOOL_NAMES } from '@shared/computer-use/computerUseTools'
import { HEADLESS_BROWSER_MCP_ID } from '@shared/browser/headlessBrowser'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { defaultHeadlessBrowserMcpServerId } from '../../browser/headless-browser-mcp'
import path from 'path'
import { isDeepStrictEqual } from 'node:util'
import {
  mergeAgentAssemblyIntoMetadata,
  resolveAgentAssetAssembly,
  resolveAgentProfileFromIdentity,
} from '@shared/agents/agentAssetAssembly'
import type { DraftPromptContextPreview, PromptSegmentContent } from '@shared/runtime/runtimeContextLedgerContract'
import { prepareModelTuning, readModelTuning, type ModelTuningOverlay, type ModelTuningRoute } from '@shared/prompts/modelTuning'
import { compileAgentPrompt, resolvePromptIdsForProfile, matchesPromptModule, type CompiledAgentPrompt, type CompiledAgentPromptSnapshot } from '@shared/agents/agentPromptCompiler'
import { readWorkspaceSlotSelection, type WorkspaceSlotSelection } from '@shared/workspace/workspaceCollections'
import { sceneAllowsBuiltin } from '@shared/workspace/workspaceCollections'
import { readSessionExtensionAssistantApp, type ExtensionAssistantAppSelection } from '@shared/extensions/extensionAssistantApp'
import { discoverySurface } from '@shared/extensions/pluginDiscovery'
import { surfaceServers } from '@shared/extensions/pluginInstallScope'
import { resolveSessionCapabilityPolicy, resolveWorkspaceScene } from './workspace-session-profile'
import type { EffectiveCapabilityPolicy } from '@shared/workspace/capabilityPolicy'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { marketplaceInventory } from './marketplace-inventory'
import { includePluginPromptModules, readPluginPromptModules } from '../../assets/plugin-prompt-inventory'
import { pluginPromptModuleId } from '../../extensions/extension-prompt-modules'
import { readUserProfile, USER_PROFILE_MODULE_ID } from '@shared/agents/userProfile'
import {
  agentToolList,
  type AgentProfile,
  defaultAgentProfiles,
  normalizePersonaSamplingParameters,
  type AgentProfileKind,
  type PersonaSamplingParameters,
  normalizeAgentProfiles,
  resolveDefaultAgentProfile,
  resolveAgentPermittedToolNames,
} from '@shared/agents/agentProfiles'
import { createBuiltinCapability, projectRuntimeCapabilities } from '@shared/runtime/runtimeCapabilityRegistry'
import { HONGBAOSHU_BUILTIN_TOOL_CATALOG } from '@shared/tools/canonicalToolRegistry'
import { createSessionExecutionRoute, readSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import {
  RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY,
  type RuntimeCompactionPrompt,
  type RuntimeContextPolicy,
} from '@shared/runtime/runtimeContextPolicy'
import { filterProviderVisibleToolNames } from '@shared/providers/providerToolExposurePolicy'
import {
  createLocalToolBuiltinCapabilityEntries,
  extractAgentIdentity,
  isLocalToolSessionMetadata,
  resolveAllowedToolsFromLocalToolMetadata,
} from '@shared/agents/agentRuntimeAssembly'
import { loadConfig } from '../../config/config-store'
import { hasImageSteps } from '../../tools/image-generation/image-recovery'
import { getSessionMetadata, updateSessionMeta } from '../../persistence/database/app-database'
import { listMcpServerRuntimes } from '../../tools/mcp/mcp-server-lifecycle'
import {
  readSelectedPromptModules,
  readSelectedPromptModulesInBackground,
  promptModuleResolutionErrors,
  type SelectedPromptModulesBackgroundReadResult,
  type SelectedPromptModulesReadResult,
} from '../../assets/selected-prompt-modules'
import { availableChatSkills, defaultSkillCatalog, readChatSkill, projectSessionSkills, withSkillTimingDefaults } from '../../assets/skill-discovery'
import { allowsSkillDiscovery, defaultSkillTiming } from '@shared/assets/skillCatalog'
import { readPromptModuleEntryContent } from '../../assets/prompt-module-content'
import { computePromptModuleContentHash } from '@shared/prompts/promptModuleManifest'
import {
  type MainOwnedWorkspaceAssetAuthorityIssuer,
} from '../../workspace/assets/workspace-asset-scan-authority'
import type {
  AssetInventoryResult,
  AssetInventoryEntry,
  PromptModuleAsset,
  McpServerAsset,
} from '@shared/assets/assetContracts'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { sessionAllowsMcpTool, type SessionMcpToolRestriction } from '../tool-bindings/mcp-tools'
import { isLiveLeanDisclosurePinned } from '../tool-bindings/live-call-tool'
import { resolveSessionCompaction, resolveSessionRuntimeContextPolicy, resolveSessionToolSurfacePolicy } from './agent-runtime-context-policy'
import type { GenerativeUiPolicy } from '@shared/chat/chatUiArtifactDelivery'

import { runtimeAssetCache } from './runtime-asset-cache'
import {
  normalizeWorkspacePath,
  createRuntimeWorkspaceAssetLease,
  resolveInventoryRoots,
  inventoryMatchesRoots,
  type PreparedSessionRuntimeAssetInventory,
  refreshInventory,
  prepareSessionRuntimeAssetInventory,
  buildInventory,
} from './runtime-asset-inventory'

export { invalidateAllSessionRuntimeAssetInventories } from './runtime-asset-cache'
export {
  warmRuntimeAssetInventory,
  refreshSessionRuntimeAssetInventory,
  ensureSessionRuntimeAssetInventory,
  invalidateSessionRuntimeAssetInventory,
  invalidateSessionRuntimeAssetInventoryForSession,
  drainSessionRuntimeAssetInventory,
  clearSessionRuntimeAssetInventoryCacheForTest,
  getSessionRuntimeAssetInventoryCacheSizeForTest,
} from './runtime-asset-inventory'

function comparableSnapshot(value: unknown, clock: 'generatedAt' | 'resolvedAt'): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const time = record[clock]
  if (typeof time !== 'string' || !Number.isFinite(Date.parse(time))) return null
  const { [clock]: _observationTime, ...payload } = record
  return payload
}

/** Only these four fields are produced by assembly. Preserve the last durable
 * observation when the newly resolved assets, prompt and capabilities match. */
function assemblySnapshotFields(metadata: Record<string, unknown>) {
  const config = metadata.agentConfig
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null
  const agent = config as Record<string, unknown>
  return [
    { ...agent, assetAssembly: comparableSnapshot(agent.assetAssembly, 'resolvedAt'),
      capabilityRegistry: comparableSnapshot(agent.capabilityRegistry, 'generatedAt') },
    metadata.agentPromptAssembly,
    comparableSnapshot(metadata.agentAssetAssembly, 'resolvedAt'),
    comparableSnapshot(metadata.agentCapabilityRegistry, 'generatedAt'),
  ]
}

function isJsonOmittedValue(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol'
}

function unwrapJsonValue(value: unknown, key: string): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return (value as { toJSON: (propertyKey: string) => unknown }).toJSON(key)
  }
  return value
}

/** Compares a JSON-persisted value against a live JS value using JSON serialization
 * equivalence (omitting undefined object keys and normalizing undefined array slots to null). */
function equalsPersistedJsonValue(stored: unknown, projected: unknown): boolean {
  if (projected === null || typeof projected === 'string' || typeof projected === 'boolean') {
    return stored === projected
  }
  if (typeof projected === 'number') {
    return Number.isFinite(projected)
      ? Object.is(stored, projected === 0 ? 0 : projected)
      : stored === null
  }
  if (Array.isArray(projected)) {
    if (!Array.isArray(stored) || stored.length !== projected.length) return false
    for (let index = 0; index < projected.length; index += 1) {
      const rawItem = unwrapJsonValue(projected[index], String(index))
      const item = isJsonOmittedValue(rawItem) ? null : rawItem
      if (!equalsPersistedJsonValue(stored[index], item)) return false
    }
    return true
  }
  if (typeof projected !== 'object') return false
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return false
  const storedRecord = stored as Record<string, unknown>
  const projectedRecord = projected as Record<string, unknown>
  let projectedKeyCount = 0
  for (const key of Object.keys(projectedRecord)) {
    const value = unwrapJsonValue(projectedRecord[key], key)
    if (isJsonOmittedValue(value)) continue
    projectedKeyCount += 1
    if (!Object.hasOwn(storedRecord, key)) return false
    if (!equalsPersistedJsonValue(storedRecord[key], value)) return false
  }
  return Object.keys(storedRecord).length === projectedKeyCount
}

function resolveWorkspacePath(
  metadata: Record<string, unknown>,
  fallbackWorkspacePath: string | null | undefined,
  sessionId: string | undefined,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
) {
  if (hasSecretaryProfile(metadata) || hasExtensionAgentProfile(metadata)) return null
  const candidate = normalizeWorkspacePath(fallbackWorkspacePath)
    ?? normalizeWorkspacePath(metadata.preferredProjectPath)
    ?? normalizeWorkspacePath(metadata.preferredWorkspacePath)
  if (!candidate) return null
  try {
    const lease = createRuntimeWorkspaceAssetLease(candidate, sessionId, workspaceAuthorityIssuer)
    try {
      return lease.workspace.path
    } finally {
      lease.release()
    }
  } catch {
    // Renderer/session metadata is only a selector. Unregistered, stale, or
    // session-mismatched paths do not contribute workspace-scoped assets.
    return null
  }
}

export interface SessionRuntimeAssemblyResult {
  capabilityPolicy?: EffectiveCapabilityPolicy
  agentID: string | null
  envelopeMode?: import('@hongbaoshu/frontend-api/plugin').HbsSessionEnvelopeMode
  builtinTools?: import('@hongbaoshu/frontend-api/plugin').HbsSessionBuiltinToolsPolicy
  mountedSkillIds?: string[]
  extensionAgent?: boolean
  compactionPrompt?: RuntimeCompactionPrompt
  mcpToolRestriction?: SessionMcpToolRestriction
  secretarySession?: boolean
  secretarySettingsCatalog?: boolean
  secretaryToolExclusions?: { name: string; reason: string }[]
  liveLeanDisclosure?: boolean
  agentKind?: AgentProfileKind
  permittedTools: string[]
  toolPreferences?: Readonly<Record<string, boolean>>
  selectedMcpServerIds?: string[]
  marketplaceInventory?: ReturnType<typeof marketplaceInventory>
  mcpServerAssets: McpServerAsset[]
  capabilityEntries: RuntimeCapabilityEntry[]
  systemPromptAppend?: string
  modelTuning?: ModelTuningOverlay
  modelTuningWithBrowser?: ModelTuningOverlay
  scene?: DraftPromptContextPreview['scene']
  route?: ModelTuningRoute
  promptParts: { sections?: PromptSegmentContent[]; selfState?: string; memoryIndex?: string; persona: string; skills: ReturnType<typeof defaultSkillCatalog>; browserStatus: string }
  promptAssemblySnapshot?: CompiledAgentPromptSnapshot
  runtimeContextPolicy: RuntimeContextPolicy
  generativeUiPolicy?: GenerativeUiPolicy
  samplingParameters?: PersonaSamplingParameters
}

function assemblePromptSections(sections: PromptSegmentContent[], skills: ReturnType<typeof defaultSkillCatalog>, browserStatus: string, selfState?: string, memoryIndex?: string) {
  const persona = sections.map(section => section.content).join('\n\n')
  return { promptParts: { sections, persona, skills, browserStatus, selfState, ...(memoryIndex ? { memoryIndex } : {}) },
    systemPromptAppend: [persona, skills.content, browserStatus].filter(Boolean).join('\n\n') }
}

function resolveModelAdaptation(
  tuning: ReturnType<typeof prepareModelTuning>, route: ModelTuningRoute,
  options: { compiledPrompt?: CompiledAgentPrompt; mainSession?: boolean; personaSampling?: PersonaSamplingParameters } = {},
) {
  const context = { persona: options.compiledPrompt?.systemPromptAppend, mainSession: options.mainSession }
  const modelTuning = tuning.resolve(context)
  const disabled = new Set(modelTuning.disabledPromptBlockIds)
  const samplingParameters = { ...modelTuning.samplingParameters }
  for (const { asset } of options.compiledPrompt?.modules ?? []) {
    Object.assign(samplingParameters, normalizePersonaSamplingParameters(asset.samplingParameters))
    for (const id of asset.disabledPromptBlockIds ?? []) disabled.add(id)
  }
  modelTuning.disabledPromptBlockIds = [...disabled]
  Object.assign(samplingParameters, options.personaSampling)
  // Dispatch and previews select this variant only after the executable tool list is final.
  const browserTuning = tuning.usesBrowser ? tuning.resolve({ ...context, browserAvailable: true }) : undefined
  return { modelTuning, route: { backendType: route.backendType, apiProvider: route.apiProvider, model: route.model },
    ...(browserTuning && { modelTuningWithBrowser: { ...browserTuning, disabledPromptBlockIds: modelTuning.disabledPromptBlockIds } }),
    ...(Object.keys(samplingParameters).length ? { samplingParameters } : {}) }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(signal.aborted ? undefined : value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) resolve(undefined)
        else reject(error)
      },
    )
  })
}

type HydratedPromptModulesResult = {
  inventory: AssetInventoryResult
  errors: NonNullable<CompiledAgentPromptSnapshot['promptModuleReadErrors']>
}

function acquirePromptModuleWorkspaceLease(
  workspacePath: string | null,
  sessionId: string | undefined,
  issuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
): { lease?: ReturnType<typeof createRuntimeWorkspaceAssetLease>; workspaceError?: unknown } {
  if (!workspacePath) return {}
  try {
    return { lease: createRuntimeWorkspaceAssetLease(workspacePath, sessionId, issuer) }
  } catch (error) {
    return { workspaceError: error }
  }
}

function applyHydratedPromptModules(
  inventory: AssetInventoryResult,
  ids: Set<string>,
  explicit: SelectedPromptModulesReadResult & { bodiesByManifestPath?: SelectedPromptModulesBackgroundReadResult['bodiesByManifestPath'] },
  workspaceAuthority: ReturnType<typeof createRuntimeWorkspaceAssetLease>['authority'] | undefined,
  workspaceError: unknown,
): HydratedPromptModulesResult {
  const errors: HydratedPromptModulesResult['errors'] = []
  const selected = new Map<string, AssetInventoryEntry<PromptModuleAsset>>()
  for (const entry of explicit.entries) selected.set(entry.asset.id, entry)
  for (const id of ids) {
    if (workspaceError) errors.push({ id, scope: 'workspace', message: workspaceError instanceof Error ? workspaceError.message : String(workspaceError) })
    errors.push(...promptModuleResolutionErrors(id, selected.get(id), explicit.errors).map(error => ({ id, scope: error.scope, message: error.message })))
  }
  const bodies = explicit.bodiesByManifestPath
  const hydrated = new Map<AssetInventoryEntry, AssetInventoryEntry>()
  for (const entry of selected.values()) {
    if (entry.asset.enabled === false) continue
    try {
      let content: string
      if (typeof entry.asset.inlineContent === 'string') {
        content = entry.asset.inlineContent
      } else if (bodies && entry.scope === 'profile' && entry.asset.contentRef && Object.hasOwn(bodies, entry.manifestPath)) {
        const workerBody = bodies[entry.manifestPath]!
        if (workerBody.error !== undefined) throw new Error(workerBody.error)
        content = workerBody.content ?? ''
      } else {
        content = readPromptModuleEntryContent(entry, { profileRoot: inventory.roots.profileRoot, workspaceAuthority })
      }
      const asset = { ...entry.asset, inlineContent: content }
      hydrated.set(entry, { ...entry, asset: { ...asset, contentHash: computePromptModuleContentHash(asset) } })
    } catch (error) {
      errors.push({ id: entry.asset.id, scope: entry.scope, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return {
    inventory: {
      ...inventory,
      assets: [
        ...inventory.assets.filter(entry => entry.kind !== 'prompt-module' || !ids.has(entry.asset.id)),
        ...[...selected.values()].map(entry => hydrated.get(entry) ?? entry),
      ],
    },
    errors,
  }
}

async function hydrateSelectedPromptModulesInBackground(
  inventory: AssetInventoryResult,
  ids: Set<string>,
  workspacePath: string | null,
  sessionId: string | undefined,
  issuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
  signal?: AbortSignal,
): Promise<HydratedPromptModulesResult | undefined> {
  if (!ids.size) return { inventory, errors: [] }
  if (signal?.aborted) return undefined
  const { lease, workspaceError } = acquirePromptModuleWorkspaceLease(workspacePath, sessionId, issuer)
  try {
    let explicit: SelectedPromptModulesBackgroundReadResult
    try {
      explicit = await readSelectedPromptModulesInBackground({
        profileRoot: inventory.roots.profileRoot,
        workspaceAuthority: lease?.authority,
        ids: [...ids],
        includeBodies: true,
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        return undefined
      }
      throw error
    }
    if (signal?.aborted) return undefined
    return applyHydratedPromptModules(inventory, ids, explicit, lease?.authority, workspaceError)
  } finally { lease?.release() }
}

function hydrateSelectedPromptModules(
  inventory: AssetInventoryResult,
  ids: Set<string>,
  workspacePath: string | null,
  sessionId: string | undefined,
  issuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
): HydratedPromptModulesResult {
  if (!ids.size) return { inventory, errors: [] }
  const { lease, workspaceError } = acquirePromptModuleWorkspaceLease(workspacePath, sessionId, issuer)
  try {
    const explicit = readSelectedPromptModules({
      profileRoot: inventory.roots.profileRoot,
      workspaceAuthority: lease?.authority,
      ids: [...ids],
    })
    return applyHydratedPromptModules(inventory, ids, explicit, lease?.authority, workspaceError)
  } finally { lease?.release() }
}

type ResolvedScene = ReturnType<typeof resolveWorkspaceScene>
type PreparedPrompts = ReturnType<typeof hydrateSelectedPromptModules> & { ids: Set<string> }

function sessionMatchContext(metadata: Record<string, unknown>, scene: ResolvedScene) {
  const tags = [metadata.tags, metadata.extensionSessionTags].flatMap(items => Array.isArray(items) ? items.filter((tag): tag is string => typeof tag === 'string') : [])
  return { scene: scene?.source ?? (hasSecretaryProfile(metadata) ? 'secretary' as const : undefined), tags: [...scene?.defaultTags ?? [], ...tags] }
}

function localPromptIds(profile: AgentProfile | null | undefined, inventory: AssetInventoryResult, route: ModelTuningRoute,
  metadata: Record<string, unknown>, scene: ResolvedScene) {
  const selected = resolvePromptIdsForProfile(promptProfile(profile, scene), inventory, route, metadata.promptModuleOverrides, scene, sessionMatchContext(metadata, scene))
  const ids = new Set([...selected].filter(id => !id.startsWith('plugin-prompt:')))
  if (scene?.compactionModuleId) ids.add(scene.compactionModuleId)
  return ids
}

function isolatedPromptProfile(profile: AgentProfile | null | undefined): AgentProfile {
  return { ...(profile ?? defaultAgentProfiles[0]!), systemPrompt: '', promptModuleRefs: [], disabledPromptModuleRefs: [], promptModuleOverrides: {} }
}

function promptProfile(profile: AgentProfile | null | undefined, scene: ResolvedScene) {
  return scene?.envelopeMode === 'bare' || scene?.inheritUserPreset && scene.inheritUserPreset !== 'full' ? isolatedPromptProfile(profile) : profile
}

function mountedSkills(inventory: AssetInventoryResult, scene: NonNullable<ResolvedScene>, localIds: readonly string[], policy?: EffectiveCapabilityPolicy) {
  const entries = availableChatSkills(inventory, 'system').filter(({ asset, manifestPath }) => {
    const id = asset.metadata?.extensionSkillId
    return typeof asset.metadata?.body === 'string' && !!asset.metadata.body.trim() && asset.metadata.extensionId === scene.source.extensionId && typeof id === 'string' && localIds.includes(id)
      && asset.id === `extension:${scene.source.packageId}:${id}` && scene.ownedSkillFiles.get(id) === manifestPath
  })
  const active = entries.filter(entry => policy?.skills[entry.asset.id] !== 'off')
  const initial = active.filter(entry => !policy?.skills[entry.asset.id] || policy.skills[entry.asset.id] === 'start')
  // Explicit plugin mounts historically provide the whole instruction body.
  const rows = initial.map(entry => {
    const { id, scope, name, description, instructions } = readChatSkill(entry)
    return { id, scope, name, description, instructions }
  })
  return { ids: active.map(entry => entry.asset.id), content: rows.map(row => row.instructions).join('\n\n'), skillCount: rows.length, rows }
}

function toolPreferencesWithExclusions(tools: Readonly<Record<string, boolean>>, policy?: EffectiveCapabilityPolicy) {
  return { ...tools, ...Object.fromEntries(Object.entries(policy?.tools ?? {})
    .filter(([, action]) => action === 'off').map(([name]) => [name, false])) }
}

function sessionSurface(scene: ResolvedScene, metadata: Record<string, unknown>, draftApp?: ExtensionAssistantAppSelection, draftSlot?: WorkspaceSlotSelection) {
  if (scene && hasExtensionAgentProfile(metadata) && typeof metadata.extensionAgentAppId === 'string') {
    const owner = getExtensionManager().readWorkbenchInstallations().find(item => item.id === scene.source.extensionId)
    if (owner?.manifest.contributes.agentSurfaces?.some(app => app.id === metadata.extensionAgentAppId)) {
      return independentSurface(scene.source.packageId, metadata.extensionAgentAppId)
    }
  }
  const app = draftApp ?? readSessionExtensionAssistantApp(metadata)
  // An assistant app may have been reinstalled and rebound by its package ID.
  // The resolved installation, not the retired selection, owns the current rules.
  return discoverySurface(app ? { extensionId: scene?.source.extensionId ?? app.extensionId, appId: app.appId }
    : draftSlot ?? readWorkspaceSlotSelection(metadata.workspaceSlot) ?? scene?.source)
}

/** The picker consumes the authorized inventory. It must not perform a dispatch,
 * populate a second registry, or persist a runtime snapshot just to list skills. */
export function selectableChatSkills(inventory: AssetInventoryResult, sessionId?: string) {
  const metadata = sessionId ? getSessionMetadata(sessionId) ?? {} : {}
  if (hasSecretaryProfile(metadata) || isLocalToolSessionMetadata(metadata)) {
    const policy = resolveSessionCapabilityPolicy(loadConfig(), metadata, null, hasSecretaryProfile(metadata) ? SECRETARY_SURFACE : 'isolated')
    return projectSessionSkills(inventory, policy, 'selection')
  }
  const config = loadConfig()
  const root = inventory.roots.workspaceRoot ? path.dirname(inventory.roots.workspaceRoot) : null
  const isolated = hasExtensionAgentProfile(metadata)
  const scene = isolated ? extensionAgentScene(metadata)
    : resolveWorkspaceScene(config, metadata, root, undefined, () => {})
  if (isolated && !scene) throw new Error('Extension session profile unavailable.')
  const surface = sessionSurface(scene, metadata)
  const policy = resolveSessionCapabilityPolicy(config, metadata, root, surface)
  const result = projectSessionSkills(inventory, policy, 'selection')
  if (!scene || (!isolated && scene.skills === undefined && scene.envelopeMode !== 'bare'
    && scene.inheritUserPreset !== 'none' && scene.inheritUserPreset !== 'sampling-only')) return result
  const additional = isolated ? extensionAgentAssembly(metadata, getExtensionManager().ownedServiceKeys(scene.source.extensionId)).enabledSkills : []
  const mounted = mountedSkills(inventory, scene, [...scene.skills ?? [], ...additional], policy)
  return { ...result, assets: result.assets.filter(entry => entry.scope === 'system' && mounted.ids.includes(entry.asset.id)) }
}

function extensionAgentScene(metadata: Record<string, unknown>) {
  const { extensionInstallationId, extensionSessionProfileId } = metadata
  if (typeof extensionInstallationId !== 'string' || extensionSessionProfileId !== undefined && typeof extensionSessionProfileId !== 'string') throw new Error('Invalid extension session profile.')
  const scene = getExtensionManager().resolveWorkspaceSessionProfile({ extensionId: extensionInstallationId, sessionProfileId: extensionSessionProfileId })
  const mode = metadata.extensionEnvelopeMode
  if (scene && (mode === 'collab' || mode === 'autonomous' || mode === 'bare')) scene.envelopeMode = mode
  return scene
}

function assembleSessionModules(input: {
  profile: AgentProfile; inventory: AssetInventoryResult; route: ModelTuningRoute; scene: ResolvedScene
  config: ReturnType<typeof loadConfig>; metadata: Record<string, unknown>; workspacePath: string | null
  sessionId?: string; issuer?: MainOwnedWorkspaceAssetAuthorityIssuer; prepared?: PreparedPrompts
  isolated?: boolean; mainSession?: boolean; errors?: NonNullable<CompiledAgentPromptSnapshot['promptModuleReadErrors']>
}) {
  const { route, scene, config, metadata } = input
  const profile = promptProfile(input.profile, scene)!
  const declarations = includePluginPromptModules(input.inventory)
  const matchContext = sessionMatchContext(metadata, scene)
  const ids = resolvePromptIdsForProfile(profile, declarations, route, metadata.promptModuleOverrides, scene, matchContext)
  const localIds = new Set([...ids].filter(id => !id.startsWith('plugin-prompt:')))
  if (scene?.compactionModuleId) {
    ids.add(scene.compactionModuleId)
    localIds.add(scene.compactionModuleId)
  }
  const missing = new Set([...localIds].filter(id => !input.prepared?.ids.has(id)))
  const local = hydrateSelectedPromptModules(input.prepared?.inventory ?? input.inventory, missing, input.workspacePath, input.sessionId, input.issuer)
  const plugin = [...ids].some(id => id.startsWith('plugin-prompt:')) ? readPluginPromptModules(id => ids.has(id)) : { assets: [], errors: [] }
  const errors = [...input.errors ?? [], ...input.prepared?.errors ?? [], ...local.errors,
    ...plugin.errors.map(issue => ({ id: issue.assetId ?? issue.manifestPath, scope: issue.scope, message: issue.message }))]
  let userProfile
  if (!input.isolated && profile === input.profile) {
    try { userProfile = readUserProfile(config.userProfile) }
    catch (error) { errors.push({ id: USER_PROFILE_MODULE_ID, scope: 'profile', message: String(error) }) }
  }
  const inventory = { ...local.inventory, assets: [...local.inventory.assets,
    ...declarations.assets.filter(entry => entry.manifestPath.startsWith('plugin-prompt://')), ...plugin.assets] }
  const tuning = prepareModelTuning(readModelTuning(config.modelTuning), route, scene?.envelopeMode)
  const compiledPrompt = compileAgentPrompt(profile, inventory, { userProfile, route, scene, matchContext,
    sessionPromptModuleOverrides: metadata.promptModuleOverrides, disabledPromptBlockIds: tuning.disabledPromptBlockIds,
    unavailableModuleIds: new Set(errors.map(error => error.id)) })
  const adaptation = resolveModelAdaptation(tuning, route, {
    compiledPrompt, mainSession: input.mainSession,
    personaSampling: scene?.inheritUserPreset === 'none' ? undefined : profile.samplingParameters,
  })
  if (errors.length) compiledPrompt.snapshot.promptModuleReadErrors = [...compiledPrompt.snapshot.promptModuleReadErrors ?? [], ...errors]
  const summaryId = scene?.compactionModuleId
  const selectedCopy = summaryId && [...compiledPrompt.modules].reverse().find(({ asset }) => asset.source === 'local'
    && (Array.isArray(asset.extends) && asset.extends.some(ref => ref?.kind === 'prompt-module' && ref.id === summaryId)
      || asset.metadata?.extensionId === scene?.source.extensionId && asset.metadata?.localId === scene?.compaction?.promptModule))
  const summary = selectedCopy ? selectedCopy.asset : summaryId && [...local.inventory.assets].reverse().concat(plugin.assets).find(entry =>
    entry.asset.kind === 'prompt-module' && entry.asset.id === summaryId && entry.asset.enabled !== false
    && entry.asset.inlineContent?.trim() && matchesPromptModule(entry.asset, route, matchContext))?.asset
  const compaction = resolveSessionCompaction(config, metadata, scene?.compaction, summary && summary.kind === 'prompt-module' ? summary : undefined,
    scene?.inheritUserPreset, { sessionId: input.sessionId, workspacePath: input.workspacePath, route })
  return { compiledPrompt, adaptation, ...compaction }
}

export function resolveSessionRuntimeAssembly(
  sessionId: string | undefined,
  options?: {
    workspacePath?: string | null
    workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer
    metadata?: Record<string, unknown> | null
    route?: ModelTuningRoute
    preparedInventory?: PreparedSessionRuntimeAssetInventory
    preparedPromptInput?: PreparedPrompts
    draftWorkspaceSlot?: WorkspaceSlotSelection & { sessionProfileId?: string }
    draftAssistantApp?: ExtensionAssistantAppSelection
    /** Workspace settings need the global baseline before applying unsaved local changes. */
    globalCapabilityPreview?: boolean | { collectionId?: string }
    /** Declaration-only consumers must not replace the session's dispatch projection. */
    persistMetadata?: boolean
    /** Main-admitted native child selection; ordinary profile tool defaults do not replace it. */
    inheritedToolNames?: readonly string[]
    inheritedMcpServerIds?: readonly string[]
  },
): SessionRuntimeAssemblyResult | null {
  let isolated = false
  let activePolicy: EffectiveCapabilityPolicy | undefined
  try {
    const metadata = options?.metadata ?? (sessionId ? getSessionMetadata(sessionId) : null) ?? {}
    const extensionAgent = hasExtensionAgentProfile(metadata)
    isolated = hasSecretaryProfile(metadata) || extensionAgent
    if (isolated) {
      const role = extensionAgent ? extensionAgentAssembly(metadata, getExtensionManager().ownedServiceKeys(String(metadata.extensionInstallationId))) : secretaryAssembly(sessionId ?? '', metadata)
      const { tools, persona, selfState, mcp: requestedMcp, enabledSkills } = role
      let permittedTools = tools.filter(hasRequiredControlPlugin)
      if (!extensionAgent) permittedTools = permittedTools.map(secretaryModelToolName)
      const config = loadConfig()
      const profiles = normalizeAgentProfiles(config.agentProfiles)
      const identity = extractAgentIdentity(metadata.agentConfig)
      const profile = (identity && resolveAgentProfileFromIdentity(profiles, identity)) ?? resolveDefaultAgentProfile(profiles)
      const scene = extensionAgent && !config.appearance?.customizationSafeMode ? extensionAgentScene(metadata) : undefined
      if (extensionAgent && scene?.builtinTools?.mode === 'allowlist' && sceneAllowsBuiltin(scene.builtinTools, 'live_watch')) {
        permittedTools.push('live_watch')
      }
      if (extensionAgent && !scene) throw new Error('Extension session profile unavailable.')
      if (scene && Array.isArray(metadata.extensionPromptModules)) {
        scene.promptModuleIds = [...new Set([...scene.promptModuleIds, ...metadata.extensionPromptModules.filter((id): id is string => typeof id === 'string')
          .map(id => pluginPromptModuleId(scene.source.extensionId, id))])]
      }
      const capabilityPolicy = resolveSessionCapabilityPolicy(config, metadata, null, scene ? sessionSurface(scene, metadata) : SECRETARY_SURFACE, options?.globalCapabilityPreview)
      const mcp = requestedMcp.filter(id => (!scene?.hasMcpSelection || scene.mcpServerIds.includes(id)) && !capabilityPolicy?.mcpDisabled.includes(id))
      const requestTools = metadata.extensionAllowedMcpTools
      if (requestTools !== undefined && (!Array.isArray(requestTools) || !requestTools.every(name => typeof name === 'string'))) throw new Error('Invalid stored MCP tool selection.')
      const allowedNames = [scene?.allowedMcpTools, requestTools as string[] | undefined].filter(names => names !== undefined)
      const mcpToolRestriction = allowedNames.length ? { serverIds: mcp, allowedNames } : undefined
      const inventory = options?.preparedInventory?.inventory ?? buildInventory(null, sessionId)
      const toolInventory = scene ? { ...inventory, assets: inventory.assets.filter(entry => entry.kind !== 'mcp-server'
        || entry.scope === 'profile' && entry.manifestPath === scene.mcpManifestPath) } : inventory
      const assembly = mcp.length && profile ? resolveAgentAssetAssembly({ ...profile, mcpRefs: mcp.map(id => ({ kind: 'mcp-server', id })) },
        toolInventory, { workspacePath: null }) : undefined
      const mcpEntries = assembly ? projectRuntimeCapabilities(assembly, { mcpRuntimeSnapshots: listMcpServerRuntimes() })
        .filter(entry => entry.kind === 'mcp.tool' && mcp.includes(entry.sourceRef.id) && sessionAllowsMcpTool(entry, mcpToolRestriction)) : []
      permittedTools = permittedTools.filter(name => (!scene || sceneAllowsBuiltin(scene.builtinTools, name))
        && capabilityPolicy?.tools[resolveBuiltinToolLogicalName(name)] !== 'off')
      const mounted = scene && mountedSkills(inventory, scene, [...new Set([...scene.skills ?? [], ...enabledSkills])], capabilityPolicy)
      const skillInventory = enabledSkills.length ? projectSessionSkills(inventory, capabilityPolicy, 'start') : undefined
      const skills = mounted ?? (skillInventory
        ? defaultSkillCatalog({ ...skillInventory, assets: skillInventory.assets.filter(item => item.kind === 'skill' && enabledSkills.includes(item.asset.id)) }, true)
        : { content: '', skillCount: 0 })
      const browserUnavailable = tools.includes('browser') || 'requestedBrowser' in role && role.requestedBrowser ? browserControlUnavailableReason() : null
      const browserStatus = browserUnavailable
        ? `[当前浏览器控制状态] ${browserUnavailable} 如需访问登录态网页或私有 GitHub 仓库，可请用户在秘书资料卡「设备 → 浏览器控制」开启；本轮无法调用 browser。`
        : ''
      const route = options?.route ?? readSessionExecutionRoute(metadata) ?? {}
      const { compiledPrompt, adaptation, runtimeContextPolicy, compactionPrompt } = assembleSessionModules({
        profile: isolatedPromptProfile(profile), inventory,
        route, scene, config, metadata, workspacePath: null, sessionId, isolated: true, prepared: options?.preparedPromptInput,
      })
      const sections: PromptSegmentContent[] = persona.trim() ? [{ id: extensionAgent ? 'extension-agent' : 'secretary',
        title: extensionAgent ? '插件角色指令' : '秘书身份', category: 'extension-role',
        source: extensionAgent ? 'extension-agent.roleInstructions' : 'secretary.identityText', content: persona.trim() }] : []
      sections.push(...compiledPrompt.sections)
      const toolPreferences = toolPreferencesWithExclusions(Object.fromEntries(permittedTools.map(name => [name, true])), capabilityPolicy)
      const secretaryPolicy = extensionAgent ? undefined : resolveSessionToolSurfacePolicy(config, metadata, profile)
      for (const disabled of secretaryPolicy?.disabledMediaRoutes ?? []) toolPreferences[mediaReadImplementationKey(disabled)] = false
      return { agentID: null, ...(scene && { envelopeMode: scene.envelopeMode, builtinTools: scene.builtinTools, mountedSkillIds: mounted?.ids }), secretarySession: !extensionAgent, extensionAgent, permittedTools, selectedMcpServerIds: [...mcp], toolPreferences, mcpServerAssets: assembly?.runnableMcpServers.filter(entry => mcp.includes(entry.asset.id)).map(entry => entry.asset) ?? [],
        ...(secretaryPolicy && { generativeUiPolicy: secretaryPolicy.generativeUiPolicy }),
        ...(capabilityPolicy && { capabilityPolicy }),
        capabilityEntries: [...permittedTools.map(createBuiltinCapability), ...mcpEntries], ...adaptation,
        ...(!extensionAgent && { secretaryToolExclusions: [
          ...('toolExclusions' in role ? role.toolExclusions ?? [] : []),
          ...tools.map(secretaryModelToolName).filter(name => !permittedTools.includes(name))
            .map(name => ({ name, reason: 'capability_or_plugin' })),
        ] }),
        ...('settingsCatalog' in role && role.settingsCatalog && { secretarySettingsCatalog: true }),
        ...assemblePromptSections(sections, skills, browserStatus, selfState, 'memoryIndex' in role ? role.memoryIndex : undefined),
        promptAssemblySnapshot: compiledPrompt.snapshot, runtimeContextPolicy, compactionPrompt, mcpToolRestriction,
        ...(scene && { scene: { ...scene.source, selectedMcpServerIds: [...mcp] } }) }
    }
    if (isLocalToolSessionMetadata(metadata)) {
      const config = loadConfig()
      const route = options?.route ?? readSessionExecutionRoute(metadata) ?? {}
      const capabilityPolicy = resolveSessionCapabilityPolicy(config, metadata, null, 'isolated')
      const permittedTools = resolveAllowedToolsFromLocalToolMetadata(metadata)
        .filter(name => capabilityPolicy?.tools[resolveBuiltinToolLogicalName(name)] !== 'off')
      return {
        agentID: null,
        ...(capabilityPolicy && { capabilityPolicy }),
        permittedTools,
        mcpServerAssets: [],
        capabilityEntries: createLocalToolBuiltinCapabilityEntries(permittedTools, {
          additionalBuiltinCapabilityNames: Object.keys(HONGBAOSHU_BUILTIN_TOOL_CATALOG),
        }),
        ...resolveModelAdaptation(prepareModelTuning(readModelTuning(config.modelTuning), route), route),
        systemPromptAppend: '',
        promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
        runtimeContextPolicy: resolveSessionRuntimeContextPolicy(config, metadata),
      }
    }

    const config = loadConfig()
    const profiles = normalizeAgentProfiles(config.agentProfiles)
    const identity = extractAgentIdentity(metadata.agentConfig)
    const profile = identity
      ? resolveAgentProfileFromIdentity(profiles, identity) ?? resolveDefaultAgentProfile(profiles)
      : resolveDefaultAgentProfile(profiles)
    if (!profile) {
      return null
    }

    const workspacePath = resolveWorkspacePath(
      metadata,
      options?.workspacePath,
      sessionId,
      options?.workspaceAuthorityIssuer,
    )
    const roots = resolveInventoryRoots(workspacePath)
    const inventory = options?.preparedInventory
      && options.preparedInventory.generation === runtimeAssetCache.revision
      && inventoryMatchesRoots(options.preparedInventory.inventory, roots)
      ? options.preparedInventory.inventory
      : buildInventory(workspacePath, sessionId, options?.workspaceAuthorityIssuer)
    const toolProfile = options?.inheritedToolNames === undefined ? profile : {
      ...profile,
      ...(options.inheritedMcpServerIds ? { mcpRefs: options.inheritedMcpServerIds.map(id => ({ kind: 'mcp-server' as const, id })), headlessBrowserEnabled: true } : {}),
      tools: {
        ...Object.fromEntries(agentToolList.map(name => [name, false])),
        browser: false, live_watch: false,
        ...Object.fromEntries(COMPUTER_USE_TOOL_NAMES.map(name => [name, false])),
        ...Object.fromEntries(options.inheritedToolNames.map(name => [name, true])),
      },
    }
    const promptIssues: NonNullable<CompiledAgentPromptSnapshot['promptModuleReadErrors']> = []
    const reportSceneIssue = (message: string) => { promptIssues.push({ id: 'workspaceSlot', scope: 'profile', message }) }
    const scene = resolveWorkspaceScene(config, metadata, options?.globalCapabilityPreview ? null : workspacePath, options?.draftWorkspaceSlot, reportSceneIssue, options?.draftAssistantApp)
    const surface = sessionSurface(scene, metadata, options?.draftAssistantApp, options?.draftWorkspaceSlot)
    const skipPreset = scene?.inheritUserPreset === 'none' || scene?.inheritUserPreset === 'sampling-only'
    const explicitMounts = scene && (scene.skills !== undefined || scene.envelopeMode === 'bare' || skipPreset)
    const surfacePolicy = resolveSessionCapabilityPolicy(config, metadata, workspacePath, surface, options?.globalCapabilityPreview)
    const capabilityPolicy = explicitMounts ? surfacePolicy : withSkillTimingDefaults(inventory, surfacePolicy)
    activePolicy = capabilityPolicy
    const allowedByPolicy = (name: string) => capabilityPolicy?.tools[resolveBuiltinToolLogicalName(name)] !== 'off'
    const builtinTools = skipPreset && (!scene.builtinTools || scene.builtinTools.mode !== 'allowlist') ? { mode: 'none' as const } : scene?.builtinTools
    const mcpRefs = (skipPreset && !options?.inheritedMcpServerIds ? [] : toolProfile.mcpRefs ?? []).filter(ref => toolProfile.headlessBrowserEnabled !== false || !browserControlOwnsMcp(ref.id))
    if (options?.inheritedMcpServerIds === undefined) {
      const extra = skipPreset || config.appearance?.customizationSafeMode || (!scene && (metadata.extensionAssistantApp || metadata.workspaceSlot))
        ? [] : surfaceServers(config.pluginSurfaceBindings, surface)
      for (const id of [...scene?.mcpServerIds ?? [], ...extra]) {
        if (!mcpRefs.some(ref => ref.id === id) && (toolProfile.headlessBrowserEnabled !== false || !browserControlOwnsMcp(id))) mcpRefs.push({ kind: 'mcp-server', id })
      }
    }
    if (options?.inheritedMcpServerIds === undefined && Array.isArray(metadata.serviceMcpServerIds)) {
      for (const id of metadata.serviceMcpServerIds) if (typeof id === 'string' && !mcpRefs.some(ref => ref.id === id)) mcpRefs.push({ kind: 'mcp-server', id })
    }
    if (!skipPreset && options?.inheritedMcpServerIds === undefined && toolProfile.headlessBrowserEnabled !== false && resolveAgentPermittedToolNames(toolProfile).includes('browser')
      && !mcpRefs.some(ref => browserControlOwnsMcp(ref.id))) {
      const serverId = defaultHeadlessBrowserMcpServerId()
      if (serverId) mcpRefs.push({ kind: 'mcp-server', id: serverId })
    }
    const excludedMcp = [...(options?.inheritedMcpServerIds === undefined && Array.isArray(metadata.serviceMcpExcludedServerIds) ? metadata.serviceMcpExcludedServerIds : []),
      ...capabilityPolicy?.mcpDisabled ?? []]
    const selectedMcpServerIds = mcpRefs.filter(ref => !excludedMcp.includes(ref.id)).map(ref => ref.id)
    const sceneServices = new Set(scene?.mcpServerIds)
    const toolInventory = sceneServices.size ? { ...inventory, assets: inventory.assets.filter(entry =>
      entry.kind !== 'mcp-server' || !sceneServices.has(entry.asset.id) || entry.scope === 'profile' && entry.manifestPath === scene?.mcpManifestPath) } : inventory
    const assembly = resolveAgentAssetAssembly({ ...toolProfile, mcpRefs: mcpRefs.filter(ref => !excludedMcp.includes(ref.id)) }, toolInventory, { workspacePath })
    const route = options?.route ?? readSessionExecutionRoute(metadata) ?? profile
    const providerOwnsToolSurface = route.backendType === 'grok_build'
    if (providerOwnsToolSurface) {
      assembly.snapshot.permittedTools = []
    } else {
      assembly.snapshot.permittedTools = filterProviderVisibleToolNames(assembly.snapshot.permittedTools).filter(allowedByPolicy)
    }
    const { compiledPrompt, adaptation, runtimeContextPolicy, compactionPrompt } = assembleSessionModules({ profile, inventory,
      mainSession: !metadata[AGENT_TASK_METADATA_KEY] && !metadata.parentSessionId && options?.inheritedToolNames === undefined,
      route, scene, config, metadata, workspacePath, sessionId, issuer: options?.workspaceAuthorityIssuer, prepared: options?.preparedPromptInput, errors: promptIssues })
    const mcpToolRestriction = scene?.allowedMcpTools ? { serverIds: scene.ownedMcpServerIds, allowedNames: [scene.allowedMcpTools] } : undefined
    const browserUnavailable = !providerOwnsToolSurface && assembly.snapshot.permittedTools.includes('browser')
      ? browserControlUnavailableReason() : null
    const liveLean = !scene && options?.inheritedToolNames === undefined && isLiveLeanDisclosurePinned(metadata)
    const mounted = explicitMounts ? mountedSkills(inventory, scene, scene.skills ?? [], capabilityPolicy) : undefined
    const prompt = assemblePromptSections(compiledPrompt.sections, mounted ?? defaultSkillCatalog(projectSessionSkills(inventory, capabilityPolicy, 'start'), false, liveLean),
      browserUnavailable ? `[当前浏览器控制状态] ${browserUnavailable} 浏览器工作面可手动打开不代表模型控制工具已就绪；本轮无法调用 browser 或通过文字声明启动浏览器。` : '')
    const projectedCapabilityEntries = providerOwnsToolSurface
      ? []
      : projectRuntimeCapabilities(assembly, {
          mcpRuntimeSnapshots: listMcpServerRuntimes(),
        }).filter(entry => entry.kind === 'mcp.tool' ? !excludedMcp.includes(entry.sourceRef.id) : allowedByPolicy(entry.name))
    const toolPolicy = resolveSessionToolSurfacePolicy(config, metadata, profile)
    const imageEnabled = toolPolicy.generateImage || hasImageSteps(sessionId)
    const isModalityToolEnabled = (toolName: string) =>
      (toolName !== 'generate_image' || imageEnabled)
      && (toolName !== 'generate_audio' || toolPolicy.generateAudio)
      && (toolName !== 'generate_3d' || toolPolicy.generateModel3d)
      && (toolName !== 'generate_video' || toolPolicy.generateVideo)
      && (toolName !== 'transcribe_media' || toolPolicy.transcribeMedia)
    const capabilityEntries = projectedCapabilityEntries.filter(entry => sessionAllowsMcpTool(entry, mcpToolRestriction)
      && hasRequiredControlPlugin(entry.name)
      && (entry.sourceRef.id !== HEADLESS_BROWSER_MCP_ID || isBrowserControlPluginReady())
      && isModalityToolEnabled(entry.name) && (entry.kind === 'mcp.tool' || sceneAllowsBuiltin(builtinTools, entry.name)))
    const permittedTools = providerOwnsToolSurface ? [] : assembly.snapshot.permittedTools.filter(name =>
      hasRequiredControlPlugin(name) && isModalityToolEnabled(name) && sceneAllowsBuiltin(builtinTools, name))
    // Presentation is a companion of the mounted browser capability, not another required user toggle.
    if (allowedByPolicy('present_browser') && sceneAllowsBuiltin(builtinTools, 'present_browser') && !providerOwnsToolSurface && toolProfile.tools.present_browser !== false
      && (!options?.inheritedToolNames || options.inheritedToolNames.includes('present_browser'))
      && isBrowserControlPluginReady('present_browser') && (permittedTools.includes('browser')
        || assembly.runnableMcpServers.some(entry => browserControlOwnsMcp(entry.asset.id)))) {
      if (!capabilityEntries.some(entry => entry.name === 'present_browser')) capabilityEntries.push(createBuiltinCapability('present_browser'))
      if (!permittedTools.includes('present_browser')) permittedTools.push('present_browser')
    }
    const currentMetadata = sessionId ? getSessionMetadata(sessionId) ?? {} : {}
    const currentIdentity = extractAgentIdentity(currentMetadata.agentConfig)
    const currentProfile = currentIdentity
      ? resolveAgentProfileFromIdentity(profiles, currentIdentity) ?? resolveDefaultAgentProfile(profiles)
      : resolveDefaultAgentProfile(profiles)
    const selectionIsCurrent = currentProfile?.id === profile.id
      && JSON.stringify(readSessionExecutionRoute(currentMetadata))
        === JSON.stringify(readSessionExecutionRoute(metadata))
      && JSON.stringify(currentMetadata[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY] ?? null)
        === JSON.stringify(metadata[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY] ?? null)
      && currentMetadata.preferredProjectPath === metadata.preferredProjectPath
      && currentMetadata.preferredWorkspacePath === metadata.preferredWorkspacePath
      && currentMetadata.preferredWorkspaceId === metadata.preferredWorkspaceId
      && currentMetadata.preferredWorkspaceCollectionId === metadata.preferredWorkspaceCollectionId
      && isDeepStrictEqual(currentMetadata.workspaceSlot, metadata.workspaceSlot)
      && isDeepStrictEqual(currentMetadata.extensionAssistantApp, metadata.extensionAssistantApp)
      && isDeepStrictEqual(currentMetadata.promptModuleOverrides, metadata.promptModuleOverrides)
      && currentMetadata.preferredUseWorktree === metadata.preferredUseWorktree
      && currentMetadata.preferredExecEnvironment === metadata.preferredExecEnvironment
    const nextMetadata = mergeAgentAssemblyIntoMetadata(currentMetadata, assembly)
    const existingAgentConfig = nextMetadata.agentConfig && typeof nextMetadata.agentConfig === 'object'
      ? nextMetadata.agentConfig as Record<string, unknown>
      : {}
    nextMetadata.agentConfig = {
      ...existingAgentConfig,
      id: profile.id,
      name: profile.name,
      role: profile.role,
      systemPrompt: profile.systemPrompt,
      model: profile.model,
      backendType: profile.backendType,
      apiProvider: profile.apiProvider ?? null,
      permittedTools: [...permittedTools],
      promptModuleRefs: compiledPrompt.snapshot.promptModuleRefs,
      promptAssembly: compiledPrompt.snapshot,
      runtimeContextPolicy,
      capabilityRegistry: {
        version: 1,
        generatedAt: new Date().toISOString(),
        entries: capabilityEntries,
      },
    }
    nextMetadata.agentPromptAssembly = compiledPrompt.snapshot
    nextMetadata.agentCapabilityRegistry = {
      version: 1,
      generatedAt: new Date().toISOString(),
      entries: capabilityEntries,
    }
    if (sessionId && options?.persistMetadata !== false && typeof updateSessionMeta === 'function' && selectionIsCurrent) {
      const stored = assemblySnapshotFields(currentMetadata)
      // SQLite stores JSON, which omits optional undefined fields in the new projection.
      if (!stored || !equalsPersistedJsonValue(stored, assemblySnapshotFields(nextMetadata))) {
        updateSessionMeta(sessionId, { metadata: nextMetadata })
      }
    }

    return {
      agentID: profile.id,
      ...(scene && { envelopeMode: scene.envelopeMode, builtinTools, ...(mounted && { mountedSkillIds: mounted.ids }) }),
      ...(liveLean && { liveLeanDisclosure: true }),
      agentKind: profile.kind,
      toolPreferences: toolPreferencesWithExclusions(toolProfile.tools, capabilityPolicy),
      ...(capabilityPolicy && { capabilityPolicy }),
      permittedTools: [...permittedTools],
      selectedMcpServerIds,
      marketplaceInventory: marketplaceInventory(toolInventory.assets, selectedMcpServerIds, excludedMcp),
      ...(scene && { scene: { ...scene.source, selectedMcpServerIds: selectedMcpServerIds.filter(id => sceneServices.has(id)) } }),
      mcpServerAssets: providerOwnsToolSurface
        ? []
        : assembly.runnableMcpServers.map((entry) => entry.asset),
      capabilityEntries,
      ...prompt,
      promptAssemblySnapshot: compiledPrompt.snapshot,
      runtimeContextPolicy,
      compactionPrompt, mcpToolRestriction,
      generativeUiPolicy: toolPolicy.generativeUiPolicy,
      ...adaptation,
    }
  } catch (error) {
    // A fallback to the last persisted tool registry could undo a current exclusion.
    if (isolated || activePolicy) throw error
    console.warn('[AgentRuntimeAssembly] resolve session runtime assembly failed:', error)
    return null
  }
}

/** Current configuration declarations: no session selection, metadata writes or executable bindings. */
export async function resolveAgentConfigurationRuntimeAssembly(profileId?: string, requestedWorkspacePath?: string | null, selected?: ModelTuningRoute & Partial<WorkspaceSlotSelection> & { mainModelId?: string | null; sessionProfileId?: string; envelopeMode?: SessionRuntimeAssemblyResult['envelopeMode']; appId?: string }, globalCapabilityPreview: boolean | { collectionId?: string } = false) {
  const config = loadConfig()
  const profiles = normalizeAgentProfiles(config.agentProfiles)
  const profile = profileId === undefined ? resolveDefaultAgentProfile(profiles) : profiles.find(profile => profile.id === profileId)
  if (!profile) throw new Error('agent_profile_not_found')
  const slot = readWorkspaceSlotSelection(selected)
  const draftAssistantApp = selected?.extensionId && selected.appId
    ? { extensionId: selected.extensionId, appId: selected.appId }
    : undefined
  const privatePreview = Boolean(selected?.extensionId && !slot && !draftAssistantApp)
  let workspacePath: string | null = null
  if (requestedWorkspacePath && selected && selected.mainModelId === undefined && !privatePreview) workspacePath = resolveWorkspacePath({}, requestedWorkspacePath, undefined)
  else if (requestedWorkspacePath && !privatePreview) {
    const lease = createRuntimeWorkspaceAssetLease(requestedWorkspacePath)
    try { workspacePath = lease.workspace.path } finally { lease.release() }
  }
  const inventory = await refreshInventory(resolveInventoryRoots(workspacePath), undefined, undefined, 'preview')
  const currentProfile = normalizeAgentProfiles(loadConfig().agentProfiles).find(current => current.id === profile.id)
  if (JSON.stringify(currentProfile) !== JSON.stringify(profile)) throw new Error('agent_context_preview_configuration_changed')
  const backendType = privatePreview ? 'native_agent' : selected?.backendType ?? (selected?.apiProvider ? 'native_agent' : profile.backendType ?? 'native_agent')
  const routeProfile = privatePreview && profile.backendType !== 'native_agent' ? undefined : profile
  const defaultChannel = privatePreview && !routeProfile?.apiProvider ? Object.keys(config.providers ?? {}).find(id => config.providers[id].defaultModel) : undefined
  const apiProvider = backendType === 'native_agent' ? selected?.apiProvider ?? routeProfile?.apiProvider ?? defaultChannel ?? null : null
  const model = selected?.model ?? (apiProvider && apiProvider !== routeProfile?.apiProvider ? config.providers?.[apiProvider]?.defaultModel : routeProfile?.model) ?? null
  // No main chat means no backend either. A synthetic backend would still
  // activate its tuning rules and suppress host instructions during compilation.
  const main = selected?.mainModelId ? createSessionExecutionRoute({ selectionId: selected.mainModelId }) : null
  const route = selected?.mainModelId === undefined ? { backendType, apiProvider, model }
    : { backendType: main?.backendType ?? null, apiProvider: main?.apiProvider ?? null, model: main?.model ?? '' }
  const metadata: Record<string, unknown> = { agentConfig: { id: profile.id } }
  if (selected?.extensionId && privatePreview) {
    const scene = !config.appearance?.customizationSafeMode && getExtensionManager().resolveWorkspaceSessionProfile({
      extensionId: selected.extensionId, sessionProfileId: selected.sessionProfileId })
    if (!scene) throw new Error('agent_context_preview_scene_unavailable')
    Object.assign(metadata, { sessionProfile: 'extension-agent', workspaceContext: 'disabled', extensionInstallationId: scene.source.extensionId,
      extensionPackageId: scene.source.packageId, extensionSessionKey: 'preview', extensionEnvelopeMode: selected.envelopeMode, extensionSessionProfileId: selected.sessionProfileId,
      extensionMcpServers: scene.hasMcpSelection ? scene.mcpServerIds : scene.ownedMcpServerIds })
  }
  const draftWorkspaceSlot = (!requestedWorkspacePath || workspacePath) && slot ? { ...slot, ...(selected?.sessionProfileId && { sessionProfileId: selected.sessionProfileId }) } : undefined
  const isolated = hasExtensionAgentProfile(metadata)
  const scene = isolated ? extensionAgentScene(metadata) : resolveWorkspaceScene(config, metadata, workspacePath, draftWorkspaceSlot, () => {}, draftAssistantApp)
  const promptIds = localPromptIds(isolated ? isolatedPromptProfile(profile) : profile, inventory, route, metadata, scene)
  const preparedPromptInput = promptIds.size ? await hydrateSelectedPromptModulesInBackground(inventory, promptIds, workspacePath, undefined) : undefined
  const assembly = resolveSessionRuntimeAssembly(undefined, {
    metadata, route, draftWorkspaceSlot, draftAssistantApp, globalCapabilityPreview,
    preparedInventory: { inventory, generation: runtimeAssetCache.revision },
    workspacePath,
    persistMetadata: false,
    ...(preparedPromptInput ? { preparedPromptInput: { ...preparedPromptInput, ids: promptIds } } : {}),
  })
  if (!assembly) throw new Error('agent_context_preview_unavailable')
  if (selected?.sessionProfileId && assembly.scene?.sessionProfileId !== selected.sessionProfileId) throw new Error('agent_context_preview_scene_unavailable')
  // Count available choices before the start projection removes manual and lookup entries.
  const skillTiming = { lookup: 0, manual: 0 }
  const mounted = assembly.mountedSkillIds && new Set(assembly.mountedSkillIds)
  if (!globalCapabilityPreview && (mounted || !assembly.extensionAgent && !assembly.secretarySession)) {
    for (const entry of availableChatSkills(inventory, mounted ? 'system' : undefined)) {
      if (mounted && !mounted.has(entry.asset.id)) continue
      const timing = assembly.capabilityPolicy?.skills[entry.asset.id] ?? (mounted ? 'start' : defaultSkillTiming(entry))
      if (timing === 'off') continue
      if (timing === 'manual' || !mounted && !allowsSkillDiscovery(entry)) skillTiming.manual++
      else if (timing === 'lookup') skillTiming.lookup++
    }
  }
  return { profile, route, assembly, config, workspacePath, inventoryErrors: inventory.errors, skillTiming,
    inventory: globalCapabilityPreview ? inventory : projectSessionSkills(inventory, assembly.capabilityPolicy, 'start') }
}

/**
 * Main chat dispatch entry point. A cold inventory is populated before the
 * first assembly so a new session does not silently lose its profile/workspace
 * prompt, tool preset, or MCP assets for one turn. Stale last-known-good data
 * remains usable while its bounded refresh runs in the background.
 */
export async function resolveSessionRuntimeAssemblyForDispatch(
  sessionId: string,
  options?: {
    workspacePath?: string | null
    workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer
    metadata?: Record<string, unknown> | null
    persistMetadata?: boolean
    route?: ModelTuningRoute
    signal?: AbortSignal
    inheritedToolNames?: readonly string[]
    inheritedMcpServerIds?: readonly string[]
  },
): Promise<SessionRuntimeAssemblyResult | null | undefined> {
  await ensureBrowserControlPlugin()
  await ensureComputerUsePlugin()
  // Warm plugin promises can settle without servicing window IPC. Accept a
  // pending stop before taking the turn's workspace and asset snapshots.
  await yieldToWorkbench()
  if (options?.signal?.aborted) return undefined
  const initialMetadata = options?.metadata ?? getSessionMetadata(sessionId) ?? {}
  let preparedInventory: PreparedSessionRuntimeAssetInventory | undefined
  let resolvedWorkspacePath: string | null = null
  const isolated = hasExtensionAgentProfile(initialMetadata) || hasSecretaryProfile(initialMetadata)
  if (isolated) {
    preparedInventory = await raceWithAbort(prepareSessionRuntimeAssetInventory(null, sessionId), options?.signal)
    if (!preparedInventory) return undefined
  } else if (!isLocalToolSessionMetadata(initialMetadata)) {
    resolvedWorkspacePath = resolveWorkspacePath(
      initialMetadata,
      options?.workspacePath,
      sessionId,
      options?.workspaceAuthorityIssuer,
    )
    preparedInventory = await raceWithAbort(
      prepareSessionRuntimeAssetInventory(
        resolvedWorkspacePath,
        sessionId,
        options?.workspaceAuthorityIssuer,
      ),
      options?.signal,
    )
    if (!preparedInventory) return undefined
  }
  if (options?.signal?.aborted) return undefined
  let preparedPromptInput: PreparedPrompts | undefined
  if (preparedInventory && !isLocalToolSessionMetadata(initialMetadata)) {
    const config = loadConfig()
    const profiles = normalizeAgentProfiles(config.agentProfiles)
    const identity = extractAgentIdentity(initialMetadata.agentConfig)
    const profile = identity
      ? resolveAgentProfileFromIdentity(profiles, identity) ?? resolveDefaultAgentProfile(profiles)
      : resolveDefaultAgentProfile(profiles)
    const route = options?.route ?? readSessionExecutionRoute(initialMetadata) ?? profile ?? {}
    const scene = hasExtensionAgentProfile(initialMetadata) ? extensionAgentScene(initialMetadata)
      : resolveWorkspaceScene(config, initialMetadata, resolvedWorkspacePath, undefined, () => {})
    const promptIds = localPromptIds(isolated ? isolatedPromptProfile(profile) : profile, preparedInventory.inventory, route, initialMetadata, scene)
    if (promptIds.size > 0) {
      const hydrated = await hydrateSelectedPromptModulesInBackground(
        preparedInventory.inventory,
        promptIds,
        resolvedWorkspacePath,
        sessionId,
        options?.workspaceAuthorityIssuer,
        options?.signal,
      )
      if (!hydrated || options?.signal?.aborted) return undefined
      preparedPromptInput = { ...hydrated, ids: promptIds }
    }
  }
  const { signal: _signal, ...assemblyOptions } = options ?? {}
  return resolveSessionRuntimeAssembly(sessionId, {
    ...assemblyOptions,
    metadata: initialMetadata,
    ...(preparedInventory ? { preparedInventory } : {}),
    ...(preparedPromptInput ? { preparedPromptInput } : {}),
  })
}
