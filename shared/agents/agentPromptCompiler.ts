// SPDX-License-Identifier: MPL-2.0
import type {
  AssetInventoryEntry,
  AssetInventoryResult,
  AssetReference,
  AssetStoreScope,
  PromptModuleAsset,
} from '../assets/assetContracts'
import { defaultAgentProfiles, type AgentProfile } from './agentProfiles'
import { defaultPromptModuleAssets } from '../prompts/defaultPromptModules'
import type { PromptSceneSource, PromptSegmentContent } from '../runtime/runtimeContextLedgerContract'
import { promptModuleFieldIssue } from '../prompts/promptModuleManifest'
import { matchModelTuningRule, matchesPromptPattern, type ModelTuningRoute } from '../prompts/modelTuning'
import { USER_PROFILE_MODULE_ID, createUserProfilePromptModule, type UserProfile } from './userProfile'

export interface CompiledAgentPromptSnapshot {
  profileId: string
  profileName: string
  promptModuleRefs: string[]
  resolvedPromptModuleIds: string[]
  resolvedPromptModules: Array<{
    id: string
    name: string
    source: PromptModuleAsset['source']
    scope: AssetStoreScope | 'builtin'
    originPackage?: string
    contentHash?: string
  }>
  skippedPromptModuleIds: string[]
  unresolvedPromptModuleIds: string[]
  promptModuleReadErrors?: Array<{ id: string; scope: AssetStoreScope; message: string }>
  disabledPromptModuleIds: string[]
  promptModuleScopes: Record<string, AssetStoreScope | 'builtin'>
  baseSystemPromptHash: string
  promptModuleContentHash: string
  compiledSystemPromptHash: string
}

export interface CompiledAgentPrompt {
  sections: PromptSegmentContent[]
  systemPromptAppend: string
  modules: Array<AssetInventoryEntry<PromptModuleAsset>>
  snapshot: CompiledAgentPromptSnapshot
}

function hashText(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function listReferenceIds(refs: AssetReference[] | undefined): string[] {
  if (!Array.isArray(refs)) {
    return []
  }

  const seen = new Set<string>()
  const result: string[] = []
  for (const ref of refs) {
    if (ref.kind !== 'prompt-module') {
      continue
    }
    const id = ref.id.trim()
    if (!id || seen.has(id)) {
      continue
    }
    seen.add(id)
    result.push(id)
  }
  return result
}

function builtinEntries(): Array<AssetInventoryEntry<PromptModuleAsset>> {
  return defaultPromptModuleAssets.map((asset) => ({
    scope: 'profile',
    kind: 'prompt-module',
    manifestPath: `builtin://prompt-modules/${asset.id}`,
    asset,
  }))
}

function buildPromptModuleMap(
  inventory: AssetInventoryResult | null | undefined,
): Map<string, AssetInventoryEntry<PromptModuleAsset>> {
  const byId = new Map<string, AssetInventoryEntry<PromptModuleAsset>>()
  for (const entry of builtinEntries()) {
    byId.set(entry.asset.id, entry)
  }

  const entries = (inventory?.assets ?? [])
    .filter((entry) => entry.kind === 'prompt-module')
    .sort((left, right) => {
      if (left.scope === right.scope) {
        return 0
      }
      return left.scope === 'profile' ? -1 : 1
    }) as Array<AssetInventoryEntry<PromptModuleAsset>>

  for (const entry of entries) {
    const existing = byId.get(entry.asset.id)
    if (!existing?.manifestPath.startsWith('plugin-prompt://') || entry.manifestPath === existing.manifestPath && entry.asset.inlineContent !== undefined) byId.set(entry.asset.id, entry)
  }

  return byId
}

interface PromptMatchContext {
  scene?: PromptSceneSource | 'secretary'
  tags?: readonly string[]
}

export function matchesPromptModule(asset: PromptModuleAsset, route: ModelTuningRoute, context: PromptMatchContext): boolean {
  if (promptModuleFieldIssue(asset)) return false
  if (asset.modelMatchers?.length && !matchModelTuningRule(asset.modelMatchers, route)) return false
  const scene = context.scene
  const names = new Set<string>()
  if (!scene || scene === 'secretary') names.add(scene ?? 'chat')
  else {
    for (const owner of [scene.packageId, scene.extensionId]) {
      names.add(`extension:${owner}`)
      if (scene.slotId) { names.add(scene.slotId); names.add(`slot:${owner}/${scene.slotId}`) }
      if (scene.sessionProfileId) { names.add(scene.sessionProfileId); names.add(`profile:${owner}/${scene.sessionProfileId}`) }
    }
  }
  const matches = (patterns: string[] | undefined, values: readonly string[]) =>
    !patterns?.length || patterns.some(pattern => values.some(value => matchesPromptPattern(pattern.trim(), value)))
  return matches(asset.sceneMatchers, [...names]) && matches(asset.tagMatchers, context.tags ?? [])
}

function matchingPromptModuleIds(entries: Iterable<AssetInventoryEntry<PromptModuleAsset>>, route: ModelTuningRoute, context: PromptMatchContext): string[] {
  return [...entries].filter(({ asset, manifestPath }) => {
    const plugin = manifestPath.startsWith('plugin-prompt://')
    const global = asset.activationScope === 'global' || plugin && asset.activationScope === undefined
      && Boolean(asset.modelMatchers?.length || asset.sceneMatchers?.length || asset.tagMatchers?.length)
    return global && asset.enabled !== false && (!plugin || asset.metadata?.defaultEnabled !== false)
      && matchesPromptModule(asset, route, context)
  }).map(({ asset }) => asset.id).sort()
}

export function promptModuleSection(entry: AssetInventoryEntry<PromptModuleAsset>, category: PromptSegmentContent['category'] = 'prompt-module', scene?: PromptSceneSource): PromptSegmentContent[] {
  const content = typeof entry.asset.inlineContent === 'string' ? entry.asset.inlineContent.trim() : ''
  return content ? [{ id: entry.asset.id, title: entry.asset.name, source: entry.manifestPath, category,
    ...(scene && { scene }), content: `### ${entry.asset.name}\n${content}` }] : []
}

function promptModuleChoices(value: unknown): Map<string, boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Map()
  return new Map(Object.entries(value).filter((pair): pair is [string, boolean] => typeof pair[1] === 'boolean'))
}

interface PromptScene {
  envelopeMode?: 'collab' | 'autonomous' | 'bare'
  inheritUserPreset?: 'full' | 'sampling-only' | 'none'
  source: PromptSceneSource
  promptModuleIds: readonly string[]
  excludeBuiltinPromptModules: readonly string[]
}

function selectPromptModules(profile: AgentProfile, inventory: AssetInventoryResult | null | undefined, route: ModelTuningRoute,
  sessionOverrides?: unknown, scene?: PromptScene, context: PromptMatchContext = {}) {
  const profileRefs = listReferenceIds(profile.promptModuleRefs)
  const promptModulesById = buildPromptModuleMap(inventory)
  const selectedAliases = new Map<string, string>()
  for (const id of profileRefs) {
    const entry = promptModulesById.get(id)
    const original = entry?.asset.metadata?.builtinDefaultModuleId
    if (entry?.asset.source === 'official' && typeof original === 'string' && !profileRefs.includes(original)) selectedAliases.set(original, id)
  }
  const choices = new Map<string, boolean>()
  for (const [id, enabled] of promptModuleChoices(profile.promptModuleOverrides)) choices.set(selectedAliases.get(id) ?? id, enabled)
  for (const id of listReferenceIds(profile.disabledPromptModuleRefs)) choices.set(selectedAliases.get(id) ?? id, false)
  for (const [id, enabled] of promptModuleChoices(sessionOverrides)) choices.set(selectedAliases.get(id) ?? id, enabled)
  const sceneRefs = new Set(scene?.promptModuleIds)
  const promptModuleRefs = [...new Set([...profileRefs.filter(id => !sceneRefs.has(id)), ...sceneRefs,
    ...(scene?.envelopeMode === 'bare' || scene?.inheritUserPreset && scene.inheritUserPreset !== 'full'
      ? [...choices].filter(([, enabled]) => enabled).map(([id]) => id)
      : matchingPromptModuleIds(promptModulesById.values(), route, context))])]
  const disabledPromptModuleIds = new Set([...choices].filter(([, enabled]) => !enabled).map(([id]) => id))
  return { profileRefs, promptModulesById, sceneRefs, choices, promptModuleRefs, disabledPromptModuleIds }
}

export function resolvePromptIdsForProfile(profile: AgentProfile | null | undefined, inventory: AssetInventoryResult, route: ModelTuningRoute,
  sessionOverrides?: unknown, scene?: PromptScene, context: PromptMatchContext = { scene: scene?.source }): Set<string> {
  if (!profile) return new Set()
  const { promptModuleRefs, disabledPromptModuleIds, promptModulesById } = selectPromptModules(profile, inventory, route, sessionOverrides, scene, context)
  return new Set(promptModuleRefs.filter(id => {
    const entry = promptModulesById.get(id)
    return !disabledPromptModuleIds.has(id) && (!entry || matchesPromptModule(entry.asset, route, context))
  }))
}

export function compileAgentPrompt(
  profile: AgentProfile,
  inventory?: AssetInventoryResult | null,
  options?: { userProfile?: UserProfile; route?: ModelTuningRoute; disabledPromptBlockIds?: string[]; unavailableModuleIds?: Set<string>;
    scene?: PromptScene; matchContext?: PromptMatchContext; sessionPromptModuleOverrides?: unknown },
): CompiledAgentPrompt {
  const route = options?.route ?? profile
  const context = options?.matchContext ?? { scene: options?.scene?.source }
  const { profileRefs, promptModulesById, sceneRefs, choices, promptModuleRefs, disabledPromptModuleIds } =
    selectPromptModules(profile, inventory, route, options?.sessionPromptModuleOverrides, options?.scene, context)
  const disabledBlockIds = new Set(options?.disabledPromptBlockIds)
  const modules: Array<AssetInventoryEntry<PromptModuleAsset>> = []
  const unresolvedPromptModuleIds: string[] = []
  const skippedPromptModuleIds: string[] = []
  const promptModuleScopes: Record<string, AssetStoreScope | 'builtin'> = {}
  const stockRefs = defaultAgentProfiles.find(preset => preset.id === profile.id)?.promptModuleRefs
  const sceneExcluded = new Set(options?.scene?.excludeBuiltinPromptModules)

  for (const id of promptModuleRefs) {
    if (disabledPromptModuleIds.has(id)) {
      continue
    }

    const entry = promptModulesById.get(id)
    if (sceneRefs.has(id) && !entry?.manifestPath.startsWith('plugin-prompt://')) {
      unresolvedPromptModuleIds.push(id)
      continue
    }
    const builtinId = typeof entry?.asset.metadata?.builtinDefaultModuleId === 'string' ? entry.asset.metadata.builtinDefaultModuleId : id
    const builtinAsset = sceneExcluded.has(builtinId) && defaultPromptModuleAssets.find(asset => asset.id === builtinId)
    if (builtinAsset && !choices.has(id)
        && (!profileRefs.includes(id) || stockRefs?.some(ref => ref.id === builtinId))
        && entry?.scope !== 'workspace' && entry?.asset.source === 'official' && typeof entry.asset.inlineContent === 'string'
        && entry.asset.inlineContent.trim() === builtinAsset.inlineContent?.trim()) {
      disabledPromptModuleIds.add(id)
      continue
    }
    if (entry && !matchesPromptModule(entry.asset, route, context)) {
      skippedPromptModuleIds.push(id)
      continue
    }
    if (disabledBlockIds.has(id)
        || typeof entry?.asset.metadata?.builtinDefaultModuleId === 'string' && disabledBlockIds.has(entry.asset.metadata.builtinDefaultModuleId)) {
      disabledPromptModuleIds.add(id)
      continue
    }
    if (options?.unavailableModuleIds?.has(id) || !entry || entry.asset.enabled === false || (entry.asset.contentRef && typeof entry.asset.inlineContent !== 'string')) {
      unresolvedPromptModuleIds.push(id)
      continue
    }

    modules.push(entry)
    promptModuleScopes[id] = entry.manifestPath.startsWith('builtin://') ? 'builtin' : entry.scope
  }

  const matcherErrors: NonNullable<CompiledAgentPromptSnapshot['promptModuleReadErrors']> = []
  for (const { asset, scope } of promptModulesById.values()) {
    const message = promptModuleFieldIssue(asset)
    if (message) matcherErrors.push({ id: asset.id, scope, message })
  }

  const userProfileModule = createUserProfilePromptModule(options?.userProfile)
  if (userProfileModule && !disabledBlockIds.has(USER_PROFILE_MODULE_ID)) {
    modules.push(userProfileModule)
    promptModuleScopes[userProfileModule.asset.id] = 'profile'
  }

  const moduleSections = modules.flatMap(entry => {
    const scene = sceneRefs.has(entry.asset.id) ? options?.scene?.source : undefined
    return promptModuleSection(entry, scene ? 'scene-contract' : entry === userProfileModule ? 'user-profile' : 'prompt-module', scene)
  })

  const legacySystemPrompt = typeof profile.systemPrompt === 'string'
    ? profile.systemPrompt.trim()
    : ''
  const sections: PromptSegmentContent[] = legacySystemPrompt ? [{
    id: `persona:${profile.id}`, title: profile.name, source: 'AgentProfile.systemPrompt',
    category: 'persona-preset', content: `### ${profile.name}\n${legacySystemPrompt}`,
  }, ...moduleSections] : moduleSections
  const systemPromptAppend = sections.map(section => section.content).join('\n\n')
  const moduleContentHash = hashText(moduleSections.map(section => section.content).join('\n\n'))

  return {
    systemPromptAppend,
    sections,
    modules,
    snapshot: {
      profileId: profile.id,
      profileName: profile.name,
      promptModuleRefs,
      resolvedPromptModuleIds: modules.map((entry) => entry.asset.id),
      resolvedPromptModules: modules.map((entry) => ({
        id: entry.asset.id,
        name: entry.asset.name,
        source: entry.asset.source,
        scope: entry.manifestPath.startsWith('builtin://') ? 'builtin' : entry.scope,
        ...(entry.asset.originPackage ? { originPackage: entry.asset.originPackage } : {}),
        ...(entry.asset.contentHash ? { contentHash: entry.asset.contentHash } : {}),
      })),
      unresolvedPromptModuleIds,
      skippedPromptModuleIds,
      ...(matcherErrors.length ? { promptModuleReadErrors: matcherErrors } : {}),
      disabledPromptModuleIds: [...disabledPromptModuleIds],
      promptModuleScopes,
      baseSystemPromptHash: hashText(legacySystemPrompt),
      promptModuleContentHash: moduleContentHash,
      compiledSystemPromptHash: hashText(systemPromptAppend),
    },
  }
}
