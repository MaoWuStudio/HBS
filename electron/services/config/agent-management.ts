// SPDX-License-Identifier: MPL-2.0
import { inspectAgentRegex, weakensRegexProtection } from './agent-regex-management'
import { getRegexRules, previewRegexRulesUpdate, resolveHostEffectiveRegexPacks, updateRegexRules } from './regex-rules-settings'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { createHash, randomUUID } from 'node:crypto'
import { loadInstructionPredictionSettings, saveInstructionPredictionSettings } from './config-store'
import { predictionSettingsForScope, predictionWorkspaceKey, type PredictionPolicy } from '@shared/agents/predictionPolicy'
import { predictionPrompts } from '@shared/agents/predictionPrompts'
import { isDeepStrictEqual } from 'node:util'
import { parseAgentManagementRequest, patchAgentContext, type AgentManagementChanged, type AgentManagementRequest, type AgentManagementResult, type AgentProfilePatch } from '@shared/contracts/agentManagement'
import { createEmptyAgentProfile, normalizeAgentProfiles, type AgentProfile } from '@shared/agents/agentProfiles'
import { AGENT_HOOK_EVENTS, readAgentHookConfiguration } from '@shared/agents/agentHooks'
import { compileAgentPrompt, resolvePromptIdsForProfile } from '@shared/agents/agentPromptCompiler'
import { readUserProfile } from '@shared/agents/userProfile'
import type { AssetInventoryResult, AssetStoreScope, PromptModuleAsset } from '@shared/assets/assetContracts'
import { hashPromptModuleContent } from '@shared/prompts/promptModuleManifest'
import { createDefaultRuntimeContextPolicy, normalizeRuntimeContextPolicy, RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY } from '@shared/runtime/runtimeContextPolicy'
import { normalizeWebSearchExecutionPreference, resolveWebSearchExecutionPreference } from '@shared/tools/toolExecutionPlan'
import {
  normalizeImageGenerationExecutionPreference,
  resolveImageGenerationExecutionPreference,
} from '@shared/contracts/modalityRouting'
import type { SettingValue } from '@shared/settings/settingsOperations'
import {
  readPromptModuleConfiguration,
  readPromptModuleConfigurationAsync,
  readPromptModuleSourceAsync,
  readRuntimePromptModuleSourcesAsync,
} from '../assets/prompt-module-source'
import { invalidateAllSessionRuntimeAssetInventories } from '../harness/agents/agent-runtime-assembly'
import { resolveSessionRuntimeContextPolicy } from '../harness/agents/agent-runtime-context-policy'
import { inheritSessionWebSearchExecution } from '../persistence/session-web-search-preferences'
import { inheritSessionImageGenerationExecution } from '../persistence/session-modality-preferences'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import { generationKinds, generationOverride, generationScope, generationUpdate } from '@shared/contracts/generationScopes'
import { ConfigStorePersistenceError, loadAgentProfiles, loadConfig, loadModalitySettings, loadRuntimeContextPolicy, loadWebSearchSettings, saveAgentProfiles, saveModalitySettings, saveRuntimeContextPolicy, saveWebSearchSettings, updateConfig } from './config-store'
import type { SettingsExecutionContext } from './app-settings-service'
import { readAuxiliarySettings, saveAuxiliarySettings } from './auxiliary-routing-settings'
import { capabilityPlan, inferenceCapabilities, resolveAuxiliaryPlan, updateCapabilityBinding } from '@shared/providers/auxiliaryRouting'
import { inspectAuxiliaryTarget, originalPluginTarget } from '../providers/auxiliary-models'
import { readModelDirectory } from '../providers/catalog/model-directory'
import { modelPurposes } from '../extensions/model-purposes'

async function declaredPurposes() {
  const { getExtensionManager } = await import('../extensions/extension-manager-instance')
  return modelPurposes(getExtensionManager().readWorkbenchInstallations())
}

interface MutationGuard { assertCurrent(): void; onCommitted(): void }
export interface AgentManagementContext extends SettingsExecutionContext {
  workspacePath?: string | null
  executionContext?: Readonly<ToolExecutionContext> | undefined
  assertLocalRead?: (canonicalPath: string) => void
}
export interface AgentManagementPorts {
  inventory(input: { kinds: ['prompt-module']; workspacePath?: string | null; sessionId: string; fresh: true }): Promise<AssetInventoryResult>
  writeModule(input: { scope: AssetStoreScope; workspacePath?: string | null; asset: PromptModuleAsset }, guard: MutationGuard): Promise<unknown>
  deleteModule(input: { scope: AssetStoreScope; workspacePath?: string | null; kind: 'prompt-module'; id: string }, guard: MutationGuard): Promise<unknown>
  readSession(sessionId: string): Record<string, unknown>
  patchSession(sessionId: string, set: Record<string, unknown>, remove: string[]): NonNullable<AgentManagementChanged['session']>
  changed(event: AgentManagementChanged): void
}
const json = (value: unknown): SettingValue => JSON.parse(JSON.stringify(value ?? null)) as SettingValue
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'agent_management_failed'
const refs = (ids: string[]) => ids.map(id => ({ kind: 'prompt-module' as const, id }))
function publicProfile(profile: AgentProfile, body = false) {
  return { id: profile.id, name: profile.name, role: profile.role, kind: profile.kind, active: profile.active, defaultForChat: profile.defaultForChat === true,
    channel: profile.channel, model: profile.model, backendType: profile.backendType, apiProvider: profile.apiProvider,
    summary: profile.summary, scenario: profile.scenario, reasoningPreference: profile.reasoningPreference,
    webSearchExecution: profile.webSearchExecution,
    imageGenerationExecution: profile.imageGenerationExecution,
    generativeUiPolicy: profile.generativeUiPolicy,
    promptModuleIds: profile.promptModuleRefs?.map(ref => ref.id) ?? [], disabledPromptModuleIds: profile.disabledPromptModuleRefs?.map(ref => ref.id) ?? [],
    ...(profile.samplingParameters ? { samplingParameters: profile.samplingParameters } : {}),
    ...(body ? {
      systemPrompt: profile.systemPrompt,
      runtimeContextPolicy: profile.runtimeContextPolicy,
    } : {}),
  }
}
function applyProfilePatch(profile: AgentProfile, patch: AgentProfilePatch): AgentProfile {
  const { promptModuleIds, disabledPromptModuleIds, ...fields } = patch
  return { ...profile, ...fields,
    ...(promptModuleIds && { promptModuleRefs: refs(promptModuleIds), promptModuleOverrides: {
      ...Object.fromEntries(Object.entries(profile.promptModuleOverrides ?? {}).filter(([, enabled]) => enabled !== true)),
      ...Object.fromEntries(promptModuleIds.map(id => [id, true])),
    } }),
    ...(disabledPromptModuleIds && { disabledPromptModuleRefs: refs(disabledPromptModuleIds) }) }
}

/** Model intents delegate to the same config, prompt asset and session owners as the GUI. */
export class AgentManagementService {
  constructor(private readonly ports: AgentManagementPorts) {}

  async execute(raw: unknown, context: AgentManagementContext): Promise<AgentManagementResult> {
    try {
      context.assertCurrent()
      const input = parseAgentManagementRequest(structuredClone(raw))
      if (input.target === 'command') return await this.personalCommand(input, context)
      if (input.target === 'prediction') return await this.prediction(input, context)
      if (input.target === 'regex') return await this.regex(input, context)
      if (input.target === 'profile') return await this.profile(input, context)
      if (input.target === 'module') return await this.module(input, context)
      if (input.target === 'hook') return await this.hook(input, context)
      return await this.settings(input, context)
    } catch (error) { return { status: context.signal?.aborted ? 'cancelled' : 'failed', configurationSaved: false, message: errorMessage(error) } }
  }

  private async personalCommand(input: AgentManagementRequest, context: AgentManagementContext): Promise<AgentManagementResult> {
    const { editPersonalCommand, listPersonalCommands, readPersonalCommand, personalRevision } = await import('../assets/personal-command-store')
    const { parsePersonalCommand } = await import('@shared/commands/personalCommands')
    const workspacePath = input.store === 'workspace' ? context.workspacePath ?? null : null
    if (input.store === 'workspace' && !workspacePath) throw new Error('personal_command_workspace_required')
    const scope = workspacePath ? 'workspace' : 'global'
    context.assertCurrent()
    if (input.action === 'list') {
      const { items, errors } = await listPersonalCommands({ workspacePath, sessionId: context.sessionId })
      context.assertCurrent()
      return { status: 'completed', data: { items: items.filter(({ asset }) => asset.scope === scope)
        .map(({ asset: { id, name, aliases, enabled, action }, revision }) => ({ id, name, aliases, enabled, kind: action.kind, revision })), errors } }
    }
    if (input.action === 'inspect' && !input.commandJson) return { status: 'completed', data: {
      example: { name: '校对', aliases: ['校对'], action: { kind: 'template', template: '校对 $ARGUMENTS' }, parameters: [], input: 'arguments', output: 'draft',
        version: '1.0.0', placements: ['slash', 'shortcut', 'composer-menu', 'composer-bar'], triggers: ['manual'], enabled: true },
      actions: ['template(template)', 'skill(scope,skillId,template)', 'host(id)', 'extension(packageId,actionId)', 'capability(name,version:1)', 'background(packageId,taskId)', 'automation(packageId,taskId)', 'workflow(workflowId,operation)'],
      inputs: ['none', 'arguments', 'selection', 'draft'], outputs: ['draft', 'submit', 'owner'], parameters: ['name', 'default?', 'required?'],
    } }
    const before = input.id ? await readPersonalCommand(input.id, workspacePath) : undefined
    context.assertCurrent()
    if (input.id && !before) throw new Error('personal_command_missing')
    const revision = before ? personalRevision(before) : null
    if (input.action === 'read') return { status: 'completed', data: { asset: before, revision } }
    if ((input.expectedRevision ?? null) !== revision) throw new Error('agent_configuration_changed_since_review')
    const id = before?.id ?? randomUUID()
    const declaration: unknown = input.commandJson ? JSON.parse(input.commandJson) : undefined
    if (input.action !== 'delete' && (!declaration || typeof declaration !== 'object' || Array.isArray(declaration)
      || ('id' in declaration && declaration.id !== id) || ('scope' in declaration && declaration.scope !== scope)
      || ('shareable' in declaration && declaration.shareable))) throw new Error('personal_command_declaration_invalid')
    const asset = input.action === 'delete' ? null : parsePersonalCommand({ ...record(declaration), kind: 'personal-command', schemaVersion: 1,
      source: before?.source ?? 'local', scope, id })
    if (input.action === 'inspect') return { status: 'completed', data: { before, after: asset, revision, execution: 'not_tested' } }
    return this.mutate(input, context, {
      before: revision, beforeReview: before ?? null, after: asset, current: () => revision,
      label: (workspacePath ? '当前工作区命令 · ' : '个人命令 · ') + (asset?.name ?? before?.name ?? id),
      commit: async guard => {
        const saved = await editPersonalCommand({ id, workspacePath, expectedRevision: revision, asset }, guard)
        return { id, data: { revision: saved?.revision ?? null } }
      },
    })
  }

  private async prediction(input: AgentManagementRequest, context: AgentManagementContext): Promise<AgentManagementResult> {
    const key = input.store === 'workspace' ? predictionWorkspaceKey(context.workspacePath) : ''
    if (input.store && !key) throw new Error('prediction_workspace_required')
    const before = loadInstructionPredictionSettings()
    const revision = createHash('sha256').update(JSON.stringify(before)).digest('hex')
    if (input.expectedRevision !== undefined && input.expectedRevision !== revision) throw new Error('agent_configuration_changed_since_review')
    const layer = (key ? before.overrides?.[key] : before.policy) ?? {}
    if (input.action === 'read') {
      const { describePredictionTarget } = await import('../prediction/instruction-prediction-service')
      context.assertCurrent()
      const policy = predictionSettingsForScope(before, context.workspacePath, context.sessionId)
      const target = describePredictionTarget(policy, context.sessionId, this.ports.readSession(context.sessionId), context.workspacePath)
      const { overrides: _private, policy: _base, ...effective } = policy
      return { status: 'completed', data: {
        revision, layer, target, effective, defaults: predictionPrompts, scope: key ? 'workspace' : 'global',
      } }
    }
    const next: PredictionPolicy = input.action === 'delete' ? {} : { ...layer, ...input.prediction,
      ...(input.prediction?.prompts && { prompts: { ...layer.prompts, ...input.prediction.prompts } }) }
    const overrides = { ...before.overrides }
    if (key && input.action === 'delete') delete overrides[key]
    else if (key) overrides[key] = next
    return this.mutate(input, context, {
      label: key ? '当前工作区的预测策略' : '全局预测策略', before, beforeReview: layer, after: next, current: loadInstructionPredictionSettings,
      commit: async guard => {
        const { publishPredictionChanges } = await import('../prediction/instruction-prediction-service')
        guard.assertCurrent()
        saveInstructionPredictionSettings(key ? { overrides } : { policy: next })
        guard.onCommitted()
        await publishPredictionChanges()
        return { data: { layer: next, previous: layer } }
      },
    })
  }

  private async mutate(input: AgentManagementRequest, context: AgentManagementContext, operation: {
    before: unknown; beforeReview?: unknown; after: unknown; current: () => unknown; label: string
    commit: (guard: MutationGuard) => Promise<Partial<AgentManagementResult> | void> | Partial<AgentManagementResult> | void
    forceUser?: boolean
    effective?: AgentManagementResult['effective']
  }): Promise<AgentManagementResult> {
    let saved = false, started = false
    const before = structuredClone(operation.before)
    const assertCurrent = () => { context.assertCurrent(); if (!isDeepStrictEqual(before, operation.current())) throw new Error('agent_configuration_changed_since_review') }
    try {
      const approval = await context.approve([{ key: `agent.${input.target}.${input.id ?? input.scope ?? 'new'}`, label: operation.label, before: json(operation.beforeReview === undefined ? before : operation.beforeReview), after: json(operation.after) }], operation.forceUser ?? false)
      if (!approval.approved) return { status: approval.status === 'cancelled' ? 'cancelled' : 'blocked', configurationSaved: false, message: approval.message ?? 'agent_configuration_approval_required' }
      assertCurrent()
      const details = await operation.commit({ assertCurrent: () => { assertCurrent(); started = true }, onCommitted: () => { saved = true } })
      saved = true
      invalidateAllSessionRuntimeAssetInventories()
      this.ports.changed({ target: input.target })
      return { status: 'completed', configurationSaved: true, effective: operation.effective ?? 'next_turn', ...details }
    } catch (error) {
      // A receipt is stronger than a later notification failure. An uncertain write is never replayed.
      let unknown = error instanceof ConfigStorePersistenceError && error.reasonCode === 'config_store_write_failed'
      if (!saved && started) try { unknown ||= !isDeepStrictEqual(before, operation.current()) } catch { unknown = true }
      return { status: saved ? 'partial' : unknown ? 'completion_unknown' : context.signal?.aborted ? 'cancelled' : 'failed',
        ...(unknown && !saved ? {} : { configurationSaved: saved }), message: errorMessage(error) }
    }
  }

  private async regex(input: AgentManagementRequest, context: AgentManagementContext): Promise<AgentManagementResult> {
    if (input.action === 'inspect') return { status: 'completed', data: inspectAgentRegex(input, context) }
    const state = () => {
      const settings = getRegexRules()
      return { document: settings.document, packs: resolveHostEffectiveRegexPacks(undefined, settings) }
    }
    const before = state()
    if (input.action === 'list') return { status: 'completed', data: before.packs.map(({ rules, ...pack }) => ({ ...pack, ruleCount: rules.length })) }
    const id = input.id ?? input.regexPack?.id
    if (typeof id !== 'string' || !id.trim()) throw new Error('agent_regex_pack_id_required')
    const selected = before.packs.find(pack => pack.id === id)
    if (input.action === 'read') {
      if (!selected) throw new Error('agent_regex_pack_missing')
      return { status: 'completed', data: selected }
    }
    let patch: Record<string, unknown>
    if (input.builtinOverride || input.pluginOverride) {
      const source = input.builtinOverride ? 'builtin' : 'plugin'
      if (selected?.source !== source) throw new Error('agent_regex_override_target_invalid')
      const override = input.builtinOverride ?? input.pluginOverride!
      if (override.enabled !== undefined && typeof override.enabled !== 'boolean'
        || (override.scope !== undefined && override.scope !== null && !record(override.scope))
        || [override.disabledRuleIds, override.enabledRuleIds].some(list => list !== undefined && (!Array.isArray(list) || list.some(item => typeof item !== 'string')))) throw new Error('agent_regex_override_invalid')
      patch = { [source + 'Overrides']: { [id]: override } }
    } else {
      if (selected && selected.source !== 'user') throw new Error('agent_regex_pack_requires_override')
      const raw = (Array.isArray(before.document.packs) ? before.document.packs : []).find(pack => record(pack).id === id)
      const base = record(raw)
      if (input.action === 'delete' && !input.ruleId) {
        if (!selected) throw new Error('agent_regex_pack_missing')
        patch = { removePackIds: [id] }
      } else if (input.regexRule || input.ruleId) {
        if (!selected) throw new Error('agent_regex_pack_missing')
        const ruleId = input.ruleId ?? input.regexRule?.id
        if (typeof ruleId !== 'string' || !ruleId.trim()) throw new Error('agent_regex_rule_id_required')
        const rules: unknown[] = Array.isArray(base.rules) ? [...base.rules] : []
        const index = rules.findIndex(rule => record(rule).id === ruleId)
        if (input.action === 'delete') {
          if (index < 0) throw new Error('agent_regex_rule_missing')
          rules.splice(index, 1)
        } else if (index < 0) rules.push(input.regexRule)
        else rules[index] = { ...record(rules[index]), ...input.regexRule }
        patch = { upsertPacks: [{ ...base, rules }] }
      } else {
        if (input.regexPack?.id !== undefined && input.regexPack.id !== id) throw new Error('agent_regex_pack_id_mismatch')
        patch = { upsertPacks: [{ ...base, ...input.regexPack, id }] }
      }
    }
    const preview = previewRegexRulesUpdate(before.document, patch)
    const after = resolveHostEffectiveRegexPacks(undefined, preview)
    return this.mutate(input, context, { before, current: state, beforeReview: selected ?? null,
      after: after.find(pack => pack.id === id) ?? null, label: '正则规则 · ' + id,
      forceUser: weakensRegexProtection(before.packs, after), commit: guard => {
        guard.assertCurrent()
        updateRegexRules(patch)
        guard.onCommitted()
        return { id }
      } })
  }

  private profileById(id: string | undefined) {
    const profile = loadAgentProfiles().find(item => item.id === id)
    if (!profile) throw new Error('agent_profile_not_found')
    return profile
  }
  private async profile(input: AgentManagementRequest, context: AgentManagementContext): Promise<AgentManagementResult> {
    const storedProfiles = structuredClone(loadConfig().agentProfiles), profiles = normalizeAgentProfiles(storedProfiles)
    if (input.action === 'list') return { status: 'completed', data: profiles.map(profile => publicProfile(profile)) }
    const profile = profiles.find(item => item.id === input.id)
    if (input.id && !profile) throw new Error('agent_profile_not_found')
    if (input.action === 'read') return { status: 'completed', data: publicProfile(profile!, true) }
    if (input.action === 'inspect') {
      const inventory = await this.ports.inventory({ kinds: ['prompt-module'], workspacePath: context.workspacePath, sessionId: context.sessionId, fresh: true })
      context.assertCurrent()
      const ids = resolvePromptIdsForProfile(profile, inventory, profile!)
      const source = await readRuntimePromptModuleSourcesAsync({ ids: [...ids], sessionId: context.sessionId, workspacePath: context.workspacePath })
      const compiled = compileAgentPrompt(profile!, { ...inventory, assets: inventory.assets.map(entry => {
        const body = source.find(item => item.entry.manifestPath === entry.manifestPath)
        return entry.asset.kind === 'prompt-module' && body?.content !== undefined ? { ...entry, asset: { ...entry.asset, inlineContent: body.content } } : entry
      }) }, { userProfile: readUserProfile(loadConfig().userProfile) })
      const moduleStates = compiled.snapshot.promptModuleRefs.map(id => ({ id,
        state: compiled.snapshot.disabledPromptModuleIds.includes(id) ? 'disabled_in_profile'
          : inventory.assets.filter(item => item.asset.id === id).at(-1)?.asset.enabled === false ? 'disabled_globally'
            : source.some(item => item.entry.asset.id === id && item.readError) ? 'unreadable'
              : compiled.snapshot.resolvedPromptModuleIds.includes(id) ? 'ready' : 'unresolved',
      }))
      return { status: 'completed', data: { ...compiled.snapshot, moduleStates, readErrors: source.flatMap(item => item.readError ? [{ id: item.entry.asset.id, message: item.readError }] : []), inventoryErrors: inventory.errors, execution: 'not_tested' } }
    }
    if (input.action === 'select' && input.scope === 'session') {
      if (profile!.active === false) throw new Error('agent_profile_disabled')
      const current = () => ({ profile: this.profileById(input.id), agentConfig: this.ports.readSession(context.sessionId).agentConfig })
      const before = current(), next = { ...record(before.agentConfig), id: profile!.id, name: profile!.name, role: profile!.role }
      return this.mutate(input, context, { before, beforeReview: { sessionId: context.sessionId, identity: { id: record(before.agentConfig).id, name: record(before.agentConfig).name } },
        after: { sessionId: context.sessionId, identity: { id: profile!.id, name: profile!.name, role: profile!.role }, modelAndPermissions: 'unchanged' }, current, label: '当前会话人格（下一轮生效）', commit: guard => {
        guard.assertCurrent(); const session = this.ports.patchSession(context.sessionId, { agentConfig: next }, []); guard.onCommitted()
        this.ports.changed({ target: 'profile', session }); return { id: profile!.id }
      } })
    }
    let previewNext: AgentProfile[]
    let id = input.id
    if (input.action === 'delete') {
      if (profiles.length === 1) throw new Error('agent_last_profile_retained')
      previewNext = profiles.filter(item => item.id !== id)
      if (profile!.defaultForChat) previewNext = previewNext.map((item, index) => ({ ...item, defaultForChat: index === 0 }))
    } else if (input.action === 'select') {
      if (profile!.active === false) throw new Error('agent_profile_disabled')
      previewNext = profiles.map(item => ({ ...item, defaultForChat: item.id === id }))
    } else {
      id ??= `agent-${randomUUID()}`
      const base = profile ?? { ...createEmptyAgentProfile(profiles.length + 1), id, defaultForChat: false, systemPrompt: '', promptModuleRefs: [], disabledPromptModuleRefs: [] }
      const candidate = applyProfilePatch(base, input.profile!)
      previewNext = profile ? profiles.map(item => item.id === id ? candidate : item) : [...profiles, candidate]
    }
    const targetId = id!
    const current = input.action === 'select'
      ? () => {
          const latest = loadAgentProfiles()
          return {
            target: latest.find(item => item.id === targetId) ?? null,
            defaultId: latest.find(item => item.defaultForChat)?.id ?? null,
          }
        }
      : () => loadAgentProfiles().find(item => item.id === targetId) ?? null
    const before = current()
    const defaults = (items: AgentProfile[]) => items.map(item => ({ id: item.id, name: item.name, defaultForChat: item.defaultForChat }))
    return this.mutate(input, context, { before, beforeReview: input.action === 'select' ? defaults(profiles) : profile ? publicProfile(profile, true) : null,
      after: input.action === 'select' ? defaults(previewNext) : input.action === 'delete' ? { delete: targetId, remainingDefault: previewNext.find(item => item.defaultForChat)?.id } : publicProfile(previewNext.find(item => item.id === targetId)!, true),
      current, label: '人格预设', effective: input.action === 'select' ? 'new_sessions' : 'next_turn', commit: guard => {
      guard.assertCurrent()
      const latestProfiles = loadAgentProfiles()
      let nextToSave: AgentProfile[]
      if (input.action === 'delete') {
        if (latestProfiles.length <= 1) throw new Error('agent_last_profile_retained')
        const targetProfile = latestProfiles.find(item => item.id === targetId)
        if (!targetProfile) throw new Error('agent_profile_not_found')
        nextToSave = latestProfiles.filter(item => item.id !== targetId)
        if (targetProfile.defaultForChat && !nextToSave.some(item => item.defaultForChat)) {
          nextToSave = nextToSave.map((item, index) => ({ ...item, defaultForChat: index === 0 }))
        }
      } else if (input.action === 'select') {
        const targetProfile = latestProfiles.find(item => item.id === targetId)
        if (!targetProfile) throw new Error('agent_profile_not_found')
        if (targetProfile.active === false) throw new Error('agent_profile_disabled')
        nextToSave = latestProfiles.map(item => ({ ...item, defaultForChat: item.id === targetId }))
      } else if (input.id) {
        const existing = latestProfiles.find(item => item.id === targetId)
        if (!existing) throw new Error('agent_profile_not_found')
        const candidate = applyProfilePatch(existing, input.profile!)
        nextToSave = latestProfiles.map(item => item.id === targetId ? candidate : item)
      } else {
        const base = { ...createEmptyAgentProfile(latestProfiles.length + 1), id: targetId, defaultForChat: false, systemPrompt: '', promptModuleRefs: [], disabledPromptModuleRefs: [] }
        nextToSave = [...latestProfiles, applyProfilePatch(base, input.profile!)]
      }
      const saved = saveAgentProfiles(nextToSave); guard.onCommitted()
      return { id: targetId, data: saved.filter(item => item.id === targetId).map(item => publicProfile(item, true)), ...(input.action === 'delete' ? { message: '预设已删除；会话历史保留，引用失效的会话沿现有规则使用默认预设。' } : {}) }
    } })
  }

  private async module(input: AgentManagementRequest, context: AgentManagementContext): Promise<AgentManagementResult> {
    if (input.action === 'list') {
      const inventory = await this.ports.inventory({ kinds: ['prompt-module'], workspacePath: context.workspacePath, sessionId: context.sessionId, fresh: true })
      context.assertCurrent()
      return { status: 'completed', data: { modules: inventory.assets.filter(item => item.kind === 'prompt-module' && (!input.store || item.scope === input.store)).map(item => ({
        id: item.asset.id, name: item.asset.name, enabled: item.asset.enabled, store: item.scope, manifestPath: item.manifestPath,
        description: item.asset.description, contentKind: 'inlineContent' in item.asset && typeof item.asset.inlineContent === 'string' ? 'inline' : 'file',
      })), errors: inventory.errors } }
    }
    const store = input.store ?? 'profile', id = input.id ?? `prompt-${randomUUID()}`
    const sourceRequest = { id, scope: store, workspacePath: context.workspacePath, sessionId: context.sessionId }
    if (input.action === 'read') return { status: 'completed', data: await readPromptModuleSourceAsync({ ...sourceRequest, ...(input.offset !== undefined ? { offset: input.offset } : {}), ...(input.expectedRevision ? { expectedRevision: input.expectedRevision } : {}) }) }
    const snapshot = () => {
      try { return readPromptModuleConfiguration(sourceRequest) }
      catch (error) { if (!input.id && errorMessage(error).startsWith('prompt_module_source_not_found:')) return undefined; throw error }
    }
    const selected = await (async () => {
      try { return await readPromptModuleConfigurationAsync(sourceRequest) }
      catch (error) { if (!input.id && errorMessage(error).startsWith('prompt_module_source_not_found:')) return undefined; throw error }
    })(), previous = selected?.entry.asset
    if (selected?.entry.manifestPath.includes('://') || selected?.entry.scope === 'system' || previous?.source === 'official') throw new Error('agent_prompt_module_readonly')
    const current = () => ({ revision: snapshot()?.revision })
    const before = { revision: selected?.revision }
    if (input.action === 'delete') {
      const users = loadAgentProfiles().filter(profile => profile.promptModuleRefs?.some(ref => ref.id === id))
      if (users.length) throw new Error(`agent_prompt_module_referenced:${users.map(item => item.id).join(',')}`)
      return this.mutate(input, context, { before, beforeReview: previous, after: { delete: id, store }, current, label: `删除提示词模块 · ${previous!.name}`, commit: async guard => {
        const currentUsers = loadAgentProfiles().filter(profile => profile.promptModuleRefs?.some(ref => ref.id === id))
        if (currentUsers.length) throw new Error(`agent_prompt_module_referenced:${currentUsers.map(item => item.id).join(',')}`)
        await this.ports.deleteModule({ scope: store, workspacePath: context.workspacePath, kind: 'prompt-module', id }, guard); return { id }
      } })
    }
    const patch = input.module!
    if (patch.content !== undefined && previous?.contentRef && previous.inlineContent === undefined) throw new Error('agent_prompt_module_file_body_readonly: create an inline copy or edit the source with authorized file tools')
    const { content, ...fields } = patch
    const asset: PromptModuleAsset = { id, kind: 'prompt-module', schemaVersion: 1, version: '1.0.0', name: patch.name!, source: 'local', scope: store === 'workspace' ? 'workspace' : 'global', enabled: true, ...previous, ...fields,
      ...(content === undefined ? {} : { inlineContent: content, contentHash: hashPromptModuleContent(content) }),
    }
    return this.mutate(input, context, { before, beforeReview: previous ?? null, after: { store, workspacePath: store === 'workspace' ? context.workspacePath : null, asset }, current, label: `提示词模块 · ${asset.name}`, commit: async guard => {
      await this.ports.writeModule({ scope: store, workspacePath: context.workspacePath, asset }, guard); return { id, data: { store } }
    } })
  }

  private async hook(input: AgentManagementRequest, context: AgentManagementContext): Promise<AgentManagementResult> {
    const current = () => loadConfig().agentHooks, before = structuredClone(current()), config = readAgentHookConfiguration(before)
    const hook = config.hooks.find(item => item.id === input.id)
    if (input.action === 'list') return { status: 'completed', data: { hooks: config.hooks, supportedEvents: AGENT_HOOK_EVENTS.filter(event => event !== 'PermissionRequest') } }
    if (input.id && !hook) throw new Error('agent_hook_not_found')
    if (input.action === 'read' || input.action === 'inspect') return { status: 'completed', data: { hook, supported: AGENT_HOOK_EVENTS.includes(hook!.event as typeof AGENT_HOOK_EVENTS[number]), configurationValid: true, execution: 'not_tested' } }
    if (hook?.event === 'PermissionRequest') throw new Error('agent_hook_event_unsupported')
    const id = input.id ?? `hook-${randomUUID()}`
    const next = input.action === 'delete' ? { ...config, hooks: config.hooks.filter(item => item.id !== id) } : readAgentHookConfiguration({ ...config, hooks: [
      ...config.hooks.filter(item => item.id !== id), { id, name: '', event: '', command: '', enabled: true, ...hook, ...input.hook },
    ] })
    // Keep configured hook order when editing; it determines lifecycle execution order.
    if (hook && input.action === 'save') next.hooks = config.hooks.map(item => item.id === id ? next.hooks.find(candidate => candidate.id === id)! : item)
    return this.mutate(input, context, { before, beforeReview: hook ?? null, after: { hook: next.hooks.find(item => item.id === id) ?? null, execution: 'persistent Host lifecycle command; runs outside model tool grants at matching future events' }, current,
      label: '生命周期 Hooks（持久命令与触发时机）', effective: 'future_events', commit: guard => {
        guard.assertCurrent(); updateConfig({ agentHooks: next }); guard.onCommitted(); return { id, data: { hook: next.hooks.find(item => item.id === id), execution: 'not_tested' } }
      } })
  }

  private async settings(input: AgentManagementRequest, context: AgentManagementContext): Promise<AgentManagementResult> {
    const scope = input.scope!, target = input.target
    const profile = scope === 'profile' ? this.profileById(input.id) : undefined
    const metadata = scope === 'session' ? this.ports.readSession(context.sessionId) : {}
    if (target === 'routing') {
      if (input.auxiliary?.task === 'capability') {
        const { task, ...binding } = input.auxiliary
        const purpose = binding.purposeId && (await declaredPurposes()).find(item =>
          item.purposeId === binding.purposeId && item.installationId === binding.installationId && item.capability === binding.capability)
        if (binding.purposeId && !purpose) throw new Error('agent_model_purpose_unavailable')
        const before = readAuxiliarySettings()
        const next = updateCapabilityBinding(before, binding)
        const config = loadConfig()
        const original = inferenceCapabilities.some(id => id === binding.capability) ? originalPluginTarget(config) : undefined
        const plan = capabilityPlan(next, binding, original, !!purpose && purpose.localOnly)
        if (purpose && binding.target) {
          const { provider, modelId } = binding.target
          const item = readModelDirectory(config, provider).find(entry => entry.model === modelId)
          if (!item?.available || !purpose.required.every(kind => item.capabilities.includes(kind))
            || plan.localOnly && item.source !== 'local') throw new Error('agent_auxiliary_model_unavailable')
        }
        if (plan.reason === 'missing_group') throw new Error('agent_auxiliary_reference_unavailable')
        if (binding.target && inferenceCapabilities.some(id => id === binding.capability)
          && inspectAuxiliaryTarget(config, binding.target, plan.localOnly).reason) throw new Error('agent_auxiliary_model_unavailable')
        return this.mutate(input, context, {
          before, current: readAuxiliarySettings,
          beforeReview: { task, plan: capabilityPlan(before, binding, original) },
          after: { task, binding, plan }, label: ['能力路由', purpose ? purpose.label : binding.installationId, binding.taskId, binding.capability].filter(Boolean).join(' · '),
          effective: 'future_events',
          commit: async guard => {
            if (purpose && !(await declaredPurposes()).some(item => item.purposeId === purpose.purposeId
              && item.installationId === binding.installationId)) throw new Error('agent_model_purpose_unavailable')
            guard.assertCurrent()
            saveAuxiliarySettings(next)
            guard.onCommitted()
          },
        })
      }
      if (input.auxiliary) {
        const { task, ...choice } = input.auxiliary
        const before = readAuxiliarySettings()
        const next = structuredClone(before)
        if (task === 'default') next.default = choice
        else next.tasks[task] = choice
        const plan = resolveAuxiliaryPlan(next, task)
        if (plan && !plan.targets.length) throw new Error('agent_auxiliary_reference_unavailable')
        if (choice.target && inspectAuxiliaryTarget(loadConfig(), choice.target, !!choice.localOnly).reason) {
          throw new Error('agent_auxiliary_model_unavailable')
        }
        return this.mutate(input, context, {
          before, current: readAuxiliarySettings,
          beforeReview: { task, choice: task === 'default' ? before.default : before.tasks[task], plan: resolveAuxiliaryPlan(before, task) },
          after: { task, choice, plan }, label: '辅助模型 · ' + task, effective: 'future_events',
          commit: guard => {
            guard.assertCurrent()
            saveAuxiliarySettings(next)
            guard.onCommitted()
          },
        })
      }
      const modalitySnapshot = loadModalitySettings()
      const profiles = loadAgentProfiles()
      const owner = scope === 'session' ? resolveSessionAgentProfile(metadata, profiles) : profile
      const generationRoutes = Object.fromEntries(generationKinds.map(kind => {
        const route = generationScope(kind, modalitySnapshot, owner, metadata)
        if (scope === 'global') return [kind, { selected: route.global, source: 'global', blocked: false }]
        if (scope === 'profile') return [kind, { selected: route.agent, source: route.agentInherited ? 'global' : 'profile', blocked: route.agentBlocked }]
        return [kind, { selected: route.session, source: route.sessionSource, created: route.created, blocked: route.sessionBlocked }]
      }))
      const generation = input.generation
      const choice = generation?.mode === 'model' ? { channelId: generation.channelId, model: generation.model }
        : generation?.mode === 'inherit' ? null : generation?.mode
      const scopedPatch = generation && choice !== undefined ? generationOverride(generation.kind, choice) : {}
      const storedSearch = scope === 'global' ? loadWebSearchSettings().execution : scope === 'profile' ? profile!.webSearchExecution : metadata.webSearchExecution
      const searchPreference = scope === 'session' ? inheritSessionWebSearchExecution(metadata, profiles, loadWebSearchSettings().execution) : storedSearch ?? loadWebSearchSettings().execution
      const storedImage = scope === 'global' ? modalitySnapshot.imageGeneration.storedExecution ?? modalitySnapshot.imageGeneration.execution
        : scope === 'profile' ? profile!.imageGenerationExecution : metadata.imageGenerationExecution
      const imagePreference = scope === 'session' ? inheritSessionImageGenerationExecution(metadata, profiles, loadConfig().imageGenerationSettings?.execution)
        : storedImage ?? modalitySnapshot.imageGeneration.execution
      const effectiveSearch = resolveWebSearchExecutionPreference(searchPreference)
      const selectedImage = generationRoutes.image!
      const routedImage = selectedImage.blocked ? 'off' : selectedImage.selected
      const effectiveImage = typeof routedImage === 'string' ? routedImage
        : resolveImageGenerationExecutionPreference(routedImage.channelId, 'openai')
      if (input.action === 'read') {
        const auxiliary = scope === 'global' ? readAuxiliarySettings() : undefined
        // A global routing inspection is not permission to enumerate other conversations.
        if (auxiliary) delete auxiliary.scopes
        const purposes = auxiliary ? await declaredPurposes() : []
        const effectiveRoutes = auxiliary?.routes?.length ? await Promise.all(auxiliary.routes.map(async binding => {
          const { inspectBackgroundCapability } = await import('../extensions/background-capabilities')
          const { capability, installationId, taskId, purposeId } = binding
          const purpose = purposes.find(item => item.purposeId === purposeId && item.installationId === installationId)
          if (purposeId && !purpose) return { capability, installationId, purposeId, available: false, reason: 'unavailable' }
          const route = await inspectBackgroundCapability({ capability, installationId, taskId, purposeId, localOnly: purpose?.localOnly })
          return { capability, installationId, taskId, purposeId, ...route }
        })) : []
        return {
          status: 'completed',
          data: {
            scope,
            generationRoutes,
            stored: storedSearch,
            effective: effectiveSearch,
            preferenceRecognized: normalizeWebSearchExecutionPreference(searchPreference) !== undefined,
            vision: 'current_conversation_model',
            service: loadWebSearchSettings().activeProviderId,
            imageGeneration: {
              stored: storedImage,
              effective: effectiveImage,
              preferenceRecognized: imagePreference === undefined || normalizeImageGenerationExecutionPreference(imagePreference) !== undefined,
              metaModel: typeof routedImage === 'object' && effectiveImage === 'meta_muse' ? routedImage.model : modalitySnapshot.imageGeneration.metaModel,
              qwenModel: typeof routedImage === 'object' && effectiveImage === 'qwen' ? routedImage.model : modalitySnapshot.imageGeneration.qwenModel,
              openaiModel: typeof routedImage === 'object' && effectiveImage !== 'google' && effectiveImage !== 'meta_muse' && effectiveImage !== 'qwen' ? routedImage.model : modalitySnapshot.imageGeneration.openaiModel,
              googleModel: typeof routedImage === 'object' && effectiveImage === 'google' ? routedImage.model : modalitySnapshot.imageGeneration.googleModel,
            },
            channels: modalitySnapshot.channels,
            ...(auxiliary && { auxiliary, effectiveRoutes, modelPurposes: purposes }),
            otherModalities: 'managed_in_capability_routing',
          },
        }
      }
      const current = () => {
        if (scope === 'global') return loadConfig(['webSearchSettings', 'imageGenerationSettings', 'videoGenerationSettings', 'model3dGenerationSettings', 'audioGenerationSettings'])
        if (scope === 'profile') return { profile: loadAgentProfiles().find(item => item.id === input.id) ?? null }
        const session = this.ports.readSession(context.sessionId)
        return {
          webSearchExecution: session.webSearchExecution,
          imageGenerationExecution: session.imageGenerationExecution,
          generationDefaults: session.generationDefaults,
          ...Object.fromEntries(generationKinds.map(kind => [kind, session[kind + 'GenerationRoute']])),
        }
      }
      const before = structuredClone(current())
      const nextPatch = {
        ...(generation && { generation }),
        ...(input.execution !== undefined ? { execution: input.execution } : {}),
        ...(input.imageExecution !== undefined ? { imageExecution: input.imageExecution } : {}),
        ...(input.openaiImageModel !== undefined ? { openaiImageModel: input.openaiImageModel.trim() } : {}),
        ...(input.googleImageModel !== undefined ? { googleImageModel: input.googleImageModel.trim() } : {}),
      }
      return this.mutate(input, context, {
        before,
        beforeReview: generation ? { scope, generation: generationRoutes[generation.kind] }
          : { scope, stored: storedSearch, effective: effectiveSearch, imageGeneration: effectiveImage },
        after: { scope, value: input.execution !== undefined && Object.keys(nextPatch).length === 1 ? input.execution : nextPatch },
        current,
        label: `能力路由设置 · ${scope}`,
        effective: scope !== 'session' ? 'new_sessions' : 'next_turn',
        commit: guard => {
          guard.assertCurrent()
          if (scope === 'global') {
            if (generation && choice) saveModalitySettings(generationUpdate(generation.kind, choice))
            if (input.execution !== undefined) saveWebSearchSettings({ execution: input.execution })
            if (input.imageExecution !== undefined || input.openaiImageModel !== undefined || input.googleImageModel !== undefined) {
              saveModalitySettings({
                ...(input.imageExecution !== undefined || input.openaiImageModel !== undefined || input.googleImageModel !== undefined ? {
                  imageGeneration: {
                    ...(input.imageExecution !== undefined ? { execution: input.imageExecution, channelId: null } : {}),
                    ...(input.openaiImageModel !== undefined ? { openaiModel: input.openaiImageModel } : {}),
                    ...(input.googleImageModel !== undefined ? { googleModel: input.googleImageModel } : {}),
                  },
                } : {}),
              })
            }
            guard.onCommitted()
          } else if (scope === 'profile') {
            const nextProfiles = loadAgentProfiles().map(item => item.id !== input.id ? item : {
              ...item,
              ...scopedPatch,
              ...(input.execution !== undefined ? { webSearchExecution: input.execution } : {}),
              ...(input.imageExecution !== undefined ? { imageGenerationExecution: input.imageExecution,
                imageGenerationRoute: generationScope('image', modalitySnapshot, { imageGenerationExecution: input.imageExecution }, null).agent } : {}),
            })
            saveAgentProfiles(nextProfiles)
            guard.onCommitted()
          } else {
            const sessionSet: Record<string, unknown> = {
              ...scopedPatch,
              ...(input.execution !== undefined ? { webSearchExecution: input.execution } : {}),
              ...(input.imageExecution !== undefined ? { imageGenerationExecution: input.imageExecution,
                imageGenerationRoute: generationScope('image', modalitySnapshot, { imageGenerationExecution: input.imageExecution }, null).agent } : {}),
            }
            const session = this.ports.patchSession(context.sessionId, sessionSet, [])
            guard.onCommitted()
            this.ports.changed({ target, session })
          }
          return { data: { scope, stored: input.execution ?? nextPatch } }
        },
      })
    }
    const key = RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY
    const current = () => scope === 'global' ? loadConfig().runtimeContextPolicy
      : scope === 'profile' ? { profile: loadAgentProfiles().find(item => item.id === input.id) ?? null, hostPolicy: loadRuntimeContextPolicy() }
        : { override: this.ports.readSession(context.sessionId)[key], effective: resolveSessionRuntimeContextPolicy(loadConfig(), this.ports.readSession(context.sessionId)) }
    const before = structuredClone(current())
    const stored = scope === 'global' ? loadRuntimeContextPolicy() : scope === 'profile' ? profile!.runtimeContextPolicy : metadata[key]
    const effective = scope === 'session' ? resolveSessionRuntimeContextPolicy(loadConfig(), metadata)
      : normalizeRuntimeContextPolicy({ ...loadRuntimeContextPolicy(), ...record(stored) })
    if (input.action === 'read') return { status: 'completed', data: { scope, stored, effective } }
    const next = input.context === null ? null : patchAgentContext(effective, input.context!)
    return this.mutate(input, context, { before, beforeReview: { scope, stored, effective }, after: { scope, value: next }, current, label: `上下文与压缩设置 · ${scope}`, effective: 'next_turn', commit: guard => {
      guard.assertCurrent()
      if (scope === 'global') {
        saveRuntimeContextPolicy(next ?? createDefaultRuntimeContextPolicy())
        guard.onCommitted()
      } else if (scope === 'profile') {
        const profiles = loadAgentProfiles().map(item => item.id !== input.id ? item : { ...item, runtimeContextPolicy: next as AgentProfile['runtimeContextPolicy'] })
        saveAgentProfiles(profiles); guard.onCommitted()
      } else {
        const session = this.ports.patchSession(context.sessionId, next === null ? {} : { [key]: next }, next === null ? [key] : []); guard.onCommitted()
        this.ports.changed({ target, session })
      }
      return { data: { scope, stored: next } }
    } })
  }
}

let service: AgentManagementService | undefined
export function installAgentManagementService(value: AgentManagementService) { service = value; return () => { if (service === value) service = undefined } }
export function currentAgentManagementService() { return service }
