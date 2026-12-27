// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import type { AssetInventoryResult } from '../assets/assetContracts'
import { defaultPromptModuleAssets } from '../prompts/defaultPromptModules'
import { OFFICIAL_MODEL_PROMPTS, renderModelPromptSection } from '../prompts/officialModelPrompts'
import { GPT_MODEL_PROMPTS } from '../prompts/gptModelPrompts'
import {
  exportModelTuningJson,
  mergeModelTuningUpdate,
  officialPromptForModel,
  prepareModelTuning,
  preserveModelTuningFields,
  readModelTuning,
  resolveModelTuning,
  summaryLanguageGuidance,
  validateModelTuningImport,
} from '../prompts/modelTuning'
import { hashText, stableJson } from '../prompts/prompt-envelope/hash'
import {
  assemblePromptEnvelope,
  compileEnvelopeSystemPromptAppend,
  createBodySegmentSpec,
  createPromptSegmentRegistry,
  createResolvedTextSegmentSpec,
  createTextSegmentSpec,
  derivePromptSegmentAccessPolicy,
  inferContextCacheGranularity,
  snapshotPromptEnvelope,
} from '../prompts/prompt-envelope/index'
import { preflightPromptModuleImport, preservePromptModuleFields } from '../prompts/promptModuleManifest'
import { projectRuntimeCapabilities } from '../runtime/runtimeCapabilityRegistry'
import {
  mergeAgentAssemblyIntoMetadata,
  resolveAgentAssetAssembly,
} from './agentAssetAssembly'
import {
  defaultAgentProfiles,
  normalizeAgentProfiles,
  resolveAgentPermittedToolNames,
  retainPresetPromptChoices,
} from './agentProfiles'
import { compileAgentPrompt } from './agentPromptCompiler'
import {
  createLocalToolBuiltinCapabilityEntries,
  extractAgentIdentity,
  isLocalToolSessionMetadata,
  resolveAllowedToolsFromLocalToolMetadata,
} from './agentRuntimeAssembly'
import { parseAgentTaskRequest } from './agentTasks'
import { parseAgentTaskToolArguments } from './agentTaskTools'
import { patchUserProfile, readUserProfile, USER_PROFILE_MODULE_ID } from './userProfile'

describe('agent asset assembly tool selection', () => {
  const emptyInventory: AssetInventoryResult = {
    roots: {
      profileRoot: 'C:\\profile',
      workspaceRoot: null,
    },
    assets: [],
    errors: [],
  }

  it('mounts enabled HTTP sources without a stdio launch contract and rejects invalid or unmounted sources', () => {
    const [profile] = normalizeAgentProfiles(undefined)
    const inventory: AssetInventoryResult = {
      ...emptyInventory,
      assets: ['http', 'disabled', 'invalid', 'unmounted'].map(id => ({
        kind: 'mcp-server',
        scope: 'profile',
        manifestPath: `C:/profile/${id}.json`,
        asset: {
          id,
          kind: 'mcp-server',
          schemaVersion: 1,
          version: '1',
          name: id,
          source: 'local',
          scope: 'global',
          enabled: id !== 'disabled',
          transport: 'http',
          url: id === 'invalid' ? 'broken' : 'https://mcp.example.org/rpc',
        },
      })),
    }
    const assembly = resolveAgentAssetAssembly({ ...profile!, mcpRefs: ['http', 'disabled', 'invalid'].map(id => ({ kind: 'mcp-server', id })) }, inventory)
    expect(assembly.runnableMcpServers.map(entry => entry.asset.id)).toEqual(['http'])
    expect(assembly.snapshot.unsupportedMcpServerIds).toContain('invalid')
    expect(assembly.mcpServers.map(entry => entry.asset.id)).not.toContain('unmounted')
  })

  it('persists permitted tools separately from a legacy provider turn allowlist', () => {
    const [profile] = normalizeAgentProfiles(undefined)
    expect(profile).toBeDefined()

    const assembly = resolveAgentAssetAssembly(profile!, emptyInventory)
    expect(assembly.snapshot.permittedTools).toContain('task_output')
    expect(Object.hasOwn(assembly.snapshot, 'allowedTools')).toBe(false)

    const legacySnapshot = {
      ...assembly.snapshot,
      allowedTools: ['legacy-tool'],
    }
    const metadata = mergeAgentAssemblyIntoMetadata({
      agentConfig: {
        allowedTools: ['legacy-tool'],
        assetAssembly: legacySnapshot,
      },
      agentAssetAssembly: legacySnapshot,
    }, assembly)
    const agentConfig = metadata.agentConfig as Record<string, unknown>
    const persistedAssembly = agentConfig.assetAssembly as Record<string, unknown>

    expect(agentConfig.permittedTools).toEqual(assembly.snapshot.permittedTools)
    expect(agentConfig.allowedTools).toBeUndefined()
    expect(persistedAssembly.permittedTools).toEqual(assembly.snapshot.permittedTools)
    expect(persistedAssembly.allowedTools).toBeUndefined()
    expect(metadata.agentAssetAssembly).toBe(assembly.snapshot)
  })

  it('projects tool-preset toolNames verbatim without injecting implicit tools by preset id', () => {
    const [baseProfile] = normalizeAgentProfiles(undefined)
    const inventory: AssetInventoryResult = {
      ...emptyInventory,
      assets: [{
        kind: 'tool-preset',
        scope: 'workspace',
        manifestPath: 'C:/workspace/.hongbaoshu/tool-presets/safe-readonly.json',
        asset: {
          id: 'safe-readonly',
          kind: 'tool-preset',
          schemaVersion: 1,
          version: '0.2.0',
          name: 'Safe Readonly',
          source: 'local',
          scope: 'workspace',
          enabled: true,
          readOnly: true,
          toolNames: ['file_read', 'search_files'],
        },
      }],
    }
    const assembly = resolveAgentAssetAssembly({
      ...baseProfile!,
      tools: { 文件操作: false, 场景工具: false, 状态管理: false, file_read: true, search_files: true },
      toolPresetRefs: [{ kind: 'tool-preset', id: 'safe-readonly' }],
    }, inventory)
    expect(
      projectRuntimeCapabilities(assembly)
        .filter((entry) => entry.kind === 'tool-preset.tool')
        .map((entry) => entry.name),
    ).toEqual(['file_read', 'search_files'])
  })

  it('admits only exact runnable launch contracts into MCP assembly', () => {
    const [baseProfile] = normalizeAgentProfiles(undefined)
    expect(baseProfile).toBeDefined()
    const ids = ['native-history', 'malformed-node', 'exact-node']
    const inventory: AssetInventoryResult = {
      ...emptyInventory,
      assets: ids.map((id) => ({
        kind: 'mcp-server' as const,
        scope: 'profile' as const,
        manifestPath: `C:\\profile\\${id}.json`,
        asset: {
          id,
          kind: 'mcp-server' as const,
          schemaVersion: 1,
          version: '1.0.0',
          name: id,
          source: 'local' as const,
          scope: 'agent' as const,
          enabled: true,
          transport: 'stdio' as const,
          command: 'C:\\Program Files\\nodejs\\node.exe',
          launch: id === 'native-history'
            ? { kind: 'native-executable' as const }
            : { kind: 'node-script' as const, scriptArgIndex: id === 'exact-node' ? 0 : 1 },
        },
      })) as AssetInventoryResult['assets'],
    }
    const profile = {
      ...baseProfile!,
      mcpRefs: ids.map((id) => ({ kind: 'mcp-server' as const, id })),
    }

    const assembly = resolveAgentAssetAssembly(profile, inventory)

    expect(assembly.runnableMcpServers).toEqual([])
    expect(assembly.snapshot.unsupportedMcpServerIds).toEqual([
      'native-history',
      'malformed-node',
      'exact-node',
    ])
  })
})

describe('normalizeAgentProfiles tool metadata', () => {
  it('does not route an unknown explicit runtime through a model-name inferred API', () => {
    const [profile] = normalizeAgentProfiles([{ id: 'master', backendType: 'retired', model: 'gemini-test' }])
    expect(profile).toMatchObject({ active: false, apiProvider: null, model: 'gemini-test' })
    expect(normalizeAgentProfiles([profile])[0]).toMatchObject({ active: false, apiProvider: null })
    expect(normalizeAgentProfiles([{ id: 'master', model: 'gemini-test' }])[0].apiProvider).toBe('google')
  })

  it('retains an explicit headless opt-out while leaving new profiles on the plugin default', () => {
    expect(normalizeAgentProfiles([{ id: 'master', headlessBrowserEnabled: false }])[0].headlessBrowserEnabled).toBe(false)
    expect(normalizeAgentProfiles([{ id: 'master' }])[0].headlessBrowserEnabled).toBeUndefined()
  })

  it('permits browser tools by default without a skill choice and honors an explicit persona opt-out', () => {
    expect(resolveAgentPermittedToolNames({ tools: {} })).toContain('browser')
    expect(resolveAgentPermittedToolNames({ tools: { browser: false } })).not.toContain('browser')
  })

  it('persists individual tool choices and applies them without changing sibling tools', () => {
    const [profile] = normalizeAgentProfiles([{ id: 'master', tools: { 文件操作: true, 场景工具: false, 状态管理: false, file_write: false, todo_write: true, 'future.tool': true } }])
    expect(profile.tools).toMatchObject({ file_write: false, todo_write: true, 'future.tool': true })
    const permitted = resolveAgentPermittedToolNames(profile)
    expect(permitted).toContain('file_read')
    expect(permitted).not.toContain('file_write')
    expect(permitted).toContain('todo_write')
    expect(permitted).not.toContain('future.tool')
  })

  it('keeps an explicitly empty Persona body and reference chain without adding defaults', () => {
    const [profile] = normalizeAgentProfiles([{ id: 'master', name: 'Empty', systemPrompt: '', promptModuleRefs: [], futureField: { retained: true } }])
    expect(profile.systemPrompt).toBe('')
    expect(profile.promptModuleRefs).toEqual([])
    expect(profile).toMatchObject({ futureField: { retained: true } })
  })

  it('permits the background command companion without making it a default turn tool', () => {
    const [profile] = normalizeAgentProfiles(undefined)

    expect(profile).toBeDefined()
    expect(resolveAgentPermittedToolNames(profile!)).toContain('task_output')
  })
})

describe('agent prompt compiler', () => {
  const preset = defaultAgentProfiles[0]!
  const scene = {
    source: { extensionId: 'installed', packageId: 'writers', extensionName: 'Writers', slotId: 'studio' },
    promptModuleIds: [],
    excludeBuiltinPromptModules: ['identity-core'],
  }
  const id = 'identity-core'
  const isPresent = (ids: string[]) => ids.includes(id)

  it('applies a scene exclusion only to inherited stock text and preserves explicit preset and session selections', () => {
    const compile = (profile = preset, overrides?: Record<string, boolean>) =>
      compileAgentPrompt(profile, null, { scene, sessionPromptModuleOverrides: overrides }).snapshot.resolvedPromptModuleIds
    expect(isPresent(compile())).toBe(false)
    expect(isPresent(compile({ ...preset, id: 'user-preset' }))).toBe(true)
    const disabled = { ...preset, disabledPromptModuleRefs: [{ kind: 'prompt-module' as const, id }] }
    expect(isPresent(compile(disabled))).toBe(false)
    expect(isPresent(compile(disabled, { [id]: true }))).toBe(true)
    const reenabled = retainPresetPromptChoices(preset, disabled)
    expect(isPresent(compile(reenabled))).toBe(true)
    expect(isPresent(compile(reenabled, { [id]: false }))).toBe(false)
    const unmounted = retainPresetPromptChoices({ ...reenabled, promptModuleRefs: preset.promptModuleRefs?.filter(ref => ref.id !== id) }, reenabled)
    expect(isPresent(compile(unmounted))).toBe(false)
  })

  it('resolves canonical overrides to materialized builtins once and retains a customized body at the same ID', () => {
    const builtin = defaultPromptModuleAssets.find(asset => asset.id === id)!
    const alias = 'migrated-default'
    const profile = { ...preset, promptModuleRefs: [{ id: alias, kind: 'prompt-module' as const }] }
    const inventory: AssetInventoryResult = {
      roots: { profileRoot: '', workspaceRoot: null },
      errors: [],
      assets: [{
        kind: 'prompt-module',
        scope: 'profile',
        manifestPath: 'installed/module.json',
        asset: { ...builtin, id: alias, metadata: { builtinDefaultModuleId: id } },
      }],
    }
    expect(compileAgentPrompt(profile, inventory, { scene }).sections).toHaveLength(0)
    expect(compileAgentPrompt(profile, inventory, { scene, sessionPromptModuleOverrides: { [id]: true } }).sections.map(part => part.id)).toEqual([alias])
    expect(compileAgentPrompt(profile, inventory, { scene, sessionPromptModuleOverrides: { [id]: false } }).sections).toHaveLength(0)
    inventory.assets[0]!.asset = { ...builtin, id: alias, metadata: { builtinDefaultModuleId: id }, inlineContent: 'Edited by the user.' }
    expect(compileAgentPrompt(profile, inventory, { scene }).sections[0]?.content).toContain('Edited by the user.')
  })

  it('evaluates referenced and global modules with OR within dimensions and AND across model, scene and tags', () => {
    const module = {
      ...defaultPromptModuleAssets[0]!,
      modelMatchers: ['stale', 'office::gpt*'],
      sceneMatchers: ['profile:writers/*', 'secretary'],
      tagMatchers: ['actor:npc*', 'faction:*'],
    }
    const inventory: AssetInventoryResult = {
      roots: { profileRoot: '', workspaceRoot: null },
      errors: [],
      assets: ['referenced', 'other-preset', 'world'].map(moduleId => ({
        scope: 'profile',
        kind: 'prompt-module',
        manifestPath: moduleId,
        asset: { ...module, id: moduleId, ...(moduleId === 'world' && { activationScope: 'global' }) },
      })),
    }
    const profile = { ...preset, promptModuleRefs: [{ kind: 'prompt-module' as const, id: 'referenced' }] }
    const route = { model: 'gpt-5', apiProvider: 'office' }
    const run = (model = route.model, tags = ['actor:npc2'], source = { ...scene.source, sessionProfileId: 'director' }) =>
      compileAgentPrompt(profile, inventory, { route: { ...route, model }, matchContext: { tags, scene: source } })
    expect(run().snapshot.resolvedPromptModuleIds).toEqual(['referenced', 'world'])
    for (const result of [run('other'), run(undefined, []), run(undefined, ['actor:pc']), run(undefined, undefined, { ...scene.source, packageId: 'unrelated', sessionProfileId: 'director' })]) {
      expect(result.snapshot).toMatchObject({ resolvedPromptModuleIds: [], skippedPromptModuleIds: ['referenced'], unresolvedPromptModuleIds: [] })
      expect(result.systemPromptAppend).toBe('')
    }
    for (const alias of ['studio', 'director', 'extension:installed', 'slot:writers/studio', 'profile:installed/director']) {
      module.sceneMatchers.splice(0, module.sceneMatchers.length, alias)
      expect(run().sections.map(section => section.id)).toEqual(['referenced', 'world'])
    }
    module.sceneMatchers.length = 0
    module.tagMatchers.length = 0
    module.modelMatchers.length = 0
    expect(compileAgentPrompt(profile, inventory).snapshot.resolvedPromptModuleIds).toEqual(['referenced', 'world'])
  })
})

describe('local tool session assembly', () => {
  it('normalizes the shared local-tool surface without duplicating tools', () => {
    expect(resolveAllowedToolsFromLocalToolMetadata({
      localToolRun: { allowedTools: ['glob_files', 'file_read', 'glob_files'] },
      selectionAiRun: { allowedTools: ['search_files', 'file_read'] },
    })).toEqual(['glob_files', 'file_read', 'search_files'])
  })

  it('preserves an explicitly wider Host capability set without duplicating the algorithm', () => {
    expect(createLocalToolBuiltinCapabilityEntries([
      'glob_files',
      'unknown_tool',
      'file_read',
      'view_image',
      'glob_files',
    ]).map((entry) => entry.name)).toEqual(['file_read', 'view_image'])
    expect(createLocalToolBuiltinCapabilityEntries([
      'glob_files',
      'file_read',
    ], {
      additionalBuiltinCapabilityNames: ['glob_files'],
    }).map((entry) => entry.name)).toEqual(['glob_files', 'file_read'])
  })

  it('shares local-session detection and agent identity projection', () => {
    expect(isLocalToolSessionMetadata({ selectionAiRun: {} })).toBe(true)
    expect(isLocalToolSessionMetadata({})).toBe(false)
    expect(extractAgentIdentity({ id: 'agent-1', name: 'Agent' })).toEqual({
      id: 'agent-1',
      name: 'Agent',
    })
    expect(extractAgentIdentity(null)).toBeNull()
  })
})

describe('agent task wire boundaries', () => {
  it('accepts scoped controls and keeps execution identity on interruption', () => {
    expect(parseAgentTaskRequest({ type: 'interrupt', sessionId: 'root', taskId: 'task', executionId: 'run' })).toEqual({ type: 'interrupt', sessionId: 'root', taskId: 'task', executionId: 'run' })
    expect(parseAgentTaskRequest({ type: 'interrupt', sessionId: 'root', taskId: 'task' })).toBeNull()
  })

  it.each([{ rootSessionId: 'foreign' }, { apiKey: 'secret' }, { permission: 'full' }, { source: { role: 'user' } }])('rejects caller-owned authority %j', extra => {
    expect(parseAgentTaskRequest({ type: 'continue', sessionId: 'root', taskId: 'task', requestId: 'request', ...extra })).toBeNull()
    expect(parseAgentTaskToolArguments('spawn_agent', { title: 'Task', prompt: 'Inspect', ...extra })).toBeNull()
  })

  it('allows explicit wait snapshots and validates the wait value', () => {
    expect(parseAgentTaskToolArguments('wait_agent', { task_id: 'task', timeout_ms: 0 })).not.toBeNull()
    expect(parseAgentTaskToolArguments('wait_agent', { task_id: 'task', timeout_ms: -1 })).toBeNull()
    expect(parseAgentTaskToolArguments('wait_agent', { task_id: 'task', timeout_ms: 1.5 })).toBeNull()
  })
})

describe('user profile prompt layer', () => {
  it('adds the current user preferences to every Persona without changing its references', () => {
    const profiles = normalizeAgentProfiles([{ id: 'one', name: 'One', systemPrompt: 'one persona', promptModuleRefs: [] }, { id: 'two', name: 'Two', systemPrompt: 'two persona', promptModuleRefs: [] }])
    const userProfile = readUserProfile({ name: '小林', occupation: '研究员', replyLanguage: '中文', instructions: '给出可核查来源。' })
    for (const profile of profiles) {
      const compiled = compileAgentPrompt(profile, null, { userProfile })
      expect(compiled.systemPromptAppend).toContain(profile.systemPrompt)
      expect(compiled.systemPromptAppend).toContain('称呼：小林')
      expect(compiled.systemPromptAppend).toContain('默认回复语言：中文')
      expect(compiled.modules.find((entry) => entry.asset.id === USER_PROFILE_MODULE_ID)?.asset.metadata).toMatchObject({ layer: 'user', automaticallyMounted: true })
      expect(profile.promptModuleRefs).toEqual([])
      expect(compiled.snapshot.promptModuleRefs).toEqual([])
    }
  })

  it('leaves the pre-existing prompt identical when no user profile is configured', () => {
    const [profile] = normalizeAgentProfiles([{ id: 'custom', name: 'Persona', systemPrompt: 'existing instructions', promptModuleRefs: [] }])
    expect(compileAgentPrompt(profile, null, { userProfile: readUserProfile(undefined) })).toEqual(compileAgentPrompt(profile))
  })

  it('preserves unknown stored fields and exact instruction whitespace across partial updates', () => {
    const stored = { schemaVersion: 1, name: 'Original', occupation: 'Engineer', replyLanguage: '', instructions: '  keep\r\nexact  ', future: { nested: true } }
    expect(patchUserProfile(stored, { name: 'Renamed' })).toEqual({ ...stored, name: 'Renamed' })
    expect(patchUserProfile(stored, { name: 'Renamed', occupation: undefined })).toEqual({ ...stored, name: 'Renamed' })
    expect(() => patchUserProfile({ ...stored, schemaVersion: 2 }, { name: 'Changed' })).toThrow('user_profile_version_unsupported')
    expect(() => patchUserProfile(stored, { instructions: 42 })).toThrow('user_profile_patch_invalid')
  })
})

describe('model tuning configuration', () => {
  const route = { backendType: 'native_agent', apiProvider: 'office', model: 'vendor/gpt-5' }

  it('uses all curated models by default without overriding saved family, model or section choices', () => {
    const available = { mainSession: true, browserAvailable: true }
    for (const item of OFFICIAL_MODEL_PROMPTS) {
      const sections = 'sections' in item ? item.sections : [item]
      const expected = sections.map(renderModelPromptSection).join('\n\n')
      for (const section of sections) expect(expected).toContain(section.content)
      for (const model of item.matchers) {
        expect(prepareModelTuning(readModelTuning({ rules: [] }), { model }).officialEnabled).toBe(true)
        expect(prepareModelTuning(readModelTuning({ enabledOfficialPromptIds: [] }), { model }).officialEnabled).toBe(false)
        expect(resolveModelTuning(undefined, { model }, 'collab', available)).toMatchObject({ officialPromptId: item.id, content: expected })
        for (const mode of ['bare', 'autonomous'] as const) {
          expect(resolveModelTuning(undefined, { model }, mode, available).content).toBe('')
        }
      }
    }
    const settings = { officialPromptPreferences: { families: { gpt: false }, models: {
      'gpt-6.2-astra': { enabled: true, disabledSectionIds: ['feedback'] }, 'claude-opus-5-6': { enabled: false },
    } } }
    expect(resolveModelTuning(settings, { model: 'gpt-6.3-astra' }).content).toBe('')
    const optedIn = resolveModelTuning(settings, { model: 'gpt-6.2-astra' }).content
    expect(optedIn).toContain('check each deliverable')
    expect(optedIn).not.toContain('neutral follow-up')
    expect(resolveModelTuning(settings, { model: 'claude-opus-5-6' }).content).toBe('')
    expect(resolveModelTuning(settings, { model: 'glm-5.4' }).content).toContain('comment density')
    expect(resolveModelTuning({}, { model: 'gpt-not-listed' }).content).toBe('')
  })

  it.each([
    ['openai', 'gpt-6.3-astra', 'gpt'],
    ['google-vertex', 'publishers/anthropic/models/claude-opus-5-6@default', 'claude'],
    ['anthropic', 'claude-opus-5-6', 'claude'],
  ])('only appends the selected original for %s/%s in collaborative sessions', (apiProvider, model, id) => {
    const selection = { apiProvider, model }
    const original = officialPromptForModel(model)!
    const content = ('sections' in original ? original.sections : [original]).map(renderModelPromptSection).join('\n\n')
    const before = resolveModelTuning({ enabledOfficialPromptIds: [] }, selection)
    expect(before.officialPromptId).toBeUndefined()
    const settings = { enabledOfficialPromptIds: OFFICIAL_MODEL_PROMPTS.map(item => item.id) }
    expect(resolveModelTuning(settings, selection)).toMatchObject({ officialPromptId: id, content })
    for (const mode of ['bare', 'autonomous'] as const) {
      expect(resolveModelTuning(settings, selection, mode)).toEqual(resolveModelTuning({}, selection, mode))
    }
  })

  it('includes Claude task conditions for exact models without requiring task tags', () => {
    const settings = { enabledOfficialPromptIds: ['claude'] }
    const routeFor = (model: string) => ({ apiProvider: 'relay', model })
    const read = (model: string) => resolveModelTuning(settings, routeFor(model))
    const opus = 'claude-opus-5-6'
    const sonnet = 'claude-sonnet-5-6'
    const haiku = 'claude-haiku-5-5'
    expect(read(opus).content).toContain('work the calculation out')
    expect(read(sonnet).content).toContain('each part of the question')
    expect(read(haiku).content).toContain('syntax-only check')
    expect(read('api_relay::vendor/claude-sonnet-5-6:free').content).toBe(read(sonnet).content)
    expect(read('publishers/anthropic/models/claude-haiku-5-5@default').content).toBe(read(haiku).content)
    for (const model of [opus, sonnet, haiku]) {
      const route = routeFor(model)
      const { content, officialPromptId, unmatchedOfficialScope } = read(model)
      expect(officialPromptId).toBe('claude')
      expect(unmatchedOfficialScope).toBeUndefined()
      expect(content).not.toMatch(/Claude|Anthropic|CSS|Color & Theme|install|同事|权限|https:/iu)
      expect(resolveModelTuning({}, route, 'collab').content).toBe(content)
      const excerpt = officialPromptForModel(model)
      if (excerpt?.id !== 'claude') throw new Error(`Expected a Claude excerpt for ${model}`)
      for (const supplied of [excerpt.content, content]) {
        const duplicate = resolveModelTuning(settings, route, 'collab', { persona: 'Existing persona\r\n' + supplied })
        expect(duplicate.content).toBe('')
        expect(duplicate.officialPromptId).toBeUndefined()
        expect(duplicate.unmatchedOfficialScope).toBeUndefined()
      }
    }
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5', 'claude-fable-5-2', 'claude-sonnet-5-6-test', 'sonnet', 'haiku', 'opus']) {
      expect(read(model)).toMatchObject({ family: 'claude', builtinFamilyEnabled: false, content: '' })
    }
  })

  it('retains explicit Claude settings without reinstating the family style or duplicating custom text', () => {
    const model = 'claude-sonnet-5-6'
    const family = { id: 'family:claude', modelMatchers: ['claude*'], builtinFamilyEnabled: true,
      officialPrompt: 'enabled', samplingParameters: { temperature: 0.2 }, future: 'keep' }
    const saved = { rules: [family] }
    const read = (settings: unknown) => resolveModelTuning(settings, { model })
    const original = read(saved).content
    expect(original).toContain('re-checking facts')
    expect(summaryLanguageGuidance(saved, { model })).toBe('')
    const off = mergeModelTuningUpdate(saved, { rules: [{ id: 'sonnet', modelMatchers: [model], officialPrompt: 'disabled' }] })
    expect(read(off)).toMatchObject({ family: 'claude', content: '', samplingParameters: { temperature: 0.2 } })
    expect(resolveModelTuning(off, { model: 'claude-opus-5-6' }).content).toContain('calculation')
    const customInstructions = original + '\nMy research preferences.'
    const on = mergeModelTuningUpdate(off, { rules: [{ id: 'sonnet', officialPrompt: 'enabled', customInstructions }] })
    expect(read(on).content).toBe(customInstructions)
    expect(validateModelTuningImport(exportModelTuningJson(on))).toMatchObject({ ok: true, settings: { document: { rules: [
      family, { id: 'sonnet', officialPrompt: 'enabled', customInstructions },
    ] } } })
  })

  it('keeps GPT guidance specific to the requested model without enforcing a product, writing format or workflow', () => {
    const settings = { enabledOfficialPromptIds: ['gpt'] }
    const chapter = (model: string) => resolveModelTuning(settings, { model }).content
    const newer = chapter('gpt-6.3-astra')
    const previous = chapter('gpt-6.2-astra')
    expect(newer).toContain('evaluate the feedback on its merits')
    expect(newer).toContain('reconsider your assumptions')
    expect(previous).toContain('check each deliverable')
    expect(newer).not.toBe(previous)
    expect(chapter('relay/gpt-6.2-astra:free')).toEqual(previous)
    expect(chapter('gpt-5.5')).toContain('after a resume')
    expect(chapter('gpt-other')).toEqual(resolveModelTuning({}, { model: 'gpt-other' }).content)
    expect(chapter('gpt-6.3-astra-unknown')).toBe('')
    for (const item of GPT_MODEL_PROMPTS) {
      const ids = item.sections.map(part => part.id)
      expect(new Set(ids).size).toBe(ids.length)
      const content = chapter(item.matchers[0]!)
      expect(content).toBe(item.sections.map(renderModelPromptSection).join('\n\n'))
      expect(content).not.toMatch(
        /Codex|OpenAI|functions\.|exec_command|apply_patch|commentary|semicolon|use colons|contrastive framing|do not (?:add|write|run) tests|skip new tests|permission|tool calls|\{\{/iu,
      )
    }
  })

  it('keeps GPT coding and design guidance in the prompt and honors per-model exclusions after import', () => {
    const model = 'gpt-6.2-astra'
    const saved = { enabledOfficialPromptIds: ['gpt'], rules: [
      { id: 'astra', modelMatchers: [model], disabledGptSectionIds: ['feedback', 'interface', 'future'] },
    ] }
    const imported = validateModelTuningImport(exportModelTuningJson(saved))
    if (!imported.ok) throw new Error(imported.error)
    expect(imported.settings.rules).toMatchObject(saved.rules)
    const combined = resolveModelTuning(imported.settings.document, { model })
    expect(combined.content).toContain('normal entry points')
    expect(combined.content).not.toMatch(/neutral follow-up|decorative numbering/u)
    const sibling = resolveModelTuning(imported.settings.document, { model: 'gpt-6.2-sol' })
    expect(sibling.content).toContain('decorative numbering')
    expect(sibling.content).toContain('neutral follow-up')
    expect(sibling.content).toContain('normal entry points')
  })

  it('deduplicates verbatim official guidance against persona and explicit text without rewriting either', () => {
    const [part, comparison] = GPT_MODEL_PROMPTS[0]!.sections
    const customInstructions = comparison!.content + '\nKeep my preference.'
    const result = resolveModelTuning({ rules: [{ id: 'custom', modelMatchers: ['gpt*'], officialPrompt: 'enabled', customInstructions }] },
      { model: 'gpt-6.3-astra' }, 'collab', { persona: '### My persona\n' + part!.content.replaceAll('\n', '\r\n') })
    expect(result.content).not.toContain(part!.content)
    expect(result.content.split(comparison!.content)).toHaveLength(2)
    expect(result.content.endsWith(customInstructions)).toBe(true)
    expect(result.content).toContain('reconsider your assumptions')
  })

  it('preserves explicit GPT options without adding the legacy collaboration defaults to chat or summaries', () => {
    const old = { rules: [{ id: 'family:gpt', modelMatchers: ['gpt*'], builtinFamilyEnabled: true,
      customInstructions: 'Keep my preference.', samplingParameters: { temperature: 0.4 }, future: 2 }] }
    expect(resolveModelTuning(old, route)).toMatchObject({
      family: 'gpt', builtinFamilyEnabled: false, content: 'Keep my preference.', samplingParameters: { temperature: 0.4 },
    })
    expect(summaryLanguageGuidance(old, route)).toBe('')
    const changed = mergeModelTuningUpdate(old, { rules: [{ id: 'family:gpt', traits: { natural_human_tone: true } }] })
    expect(summaryLanguageGuidance(changed, route)).toBe('像熟悉任务的同事一样，用自然、平实的语言交流。')
    expect(changed.rules).toMatchObject(old.rules)
  })

  it.each([
    ['deepseek', 'deepseek*', 'deepseek-v4-pro'],
    ['gemini', 'gemini*', 'gemini-4-neon'],
  ])('never reactivates the retired %s defaults on import, even with the original switches on', (family, matcher, model) => {
    const rule = { id: 'family:' + family, modelMatchers: [matcher], enabled: true, builtinFamilyEnabled: true, officialPrompt: 'enabled' }
    const file = exportModelTuningJson({ enabledOfficialPromptIds: [family], rules: [rule] })
    const imported = validateModelTuningImport(file)
    if (!imported.ok) throw new Error(imported.error)
    const original = imported.settings.document
    for (const route of [{ model }, { model: 'gateway/' + model + ':free' }]) {
      expect(resolveModelTuning(original, route))
        .toMatchObject({ content: '', builtinFamilyEnabled: false })
      expect(summaryLanguageGuidance(original, route)).toBe('')
      const explicit = mergeModelTuningUpdate(original, { rules: [{ id: rule.id, customInstructions: 'Only my instructions.' }] })
      expect(resolveModelTuning(explicit, route).content).toBe('Only my instructions.')
      expect(summaryLanguageGuidance(explicit, route)).toBe('')
    }
  })

  it('requires a fresh selection for replacement prompts, including exact rules, wildcard choices and imports', () => {
    const old = {
      enabledOfficialPromptIds: ['deepseek', 'gemini', 'qwen4-max', 'grok', 'glm', 'kimi', 'minimax', 'mimo', 'doubao', 'future'],
      rules: [
        { id: 'all', modelMatchers: ['*'], officialPrompt: 'enabled' },
        { id: 'grok', modelMatchers: ['grok-4.7'], officialPrompt: 'enabled', future: 42 },
        { id: 'family:deepseek', modelMatchers: ['deepseek*'], builtinFamilyEnabled: true,
          customInstructions: 'Keep my text', samplingParameters: { topP: 0.6 } },
      ],
    }
    const context = { mainSession: true, browserAvailable: true }
    const active = (model: string, settings: unknown = old) => resolveModelTuning(settings, { model }, 'collab', context)
    for (const model of ['grok-4.7', 'glm-5.4', 'gemini-4-neon', 'qwen4-max', 'kimi-k3', 'mimo-v2.6-flash', 'MiniMax-M4', 'doubao-seed-2-1-pro-260915', 'hy4', 'muse-spark-1.3']) {
      expect(active(model).content).toBe('')
    }
    expect(active('deepseek-v4-pro')).toMatchObject({ content: 'Keep my text', samplingParameters: { topP: 0.6 }, builtinFamilyEnabled: false })
    expect(summaryLanguageGuidance(old, { model: 'deepseek-v4-pro' })).toBe('')
    expect(active('gpt-6.3-astra').content).toContain('evaluate the feedback')
    const saved = mergeModelTuningUpdate(old, { rules: [{ id: 'grok', officialPrompt: 'enabled-v2', disabledOfficialSectionIds: ['viewports', 'future'] }] })
    expect(validateModelTuningImport(exportModelTuningJson(saved))).toMatchObject({ ok: true, settings: { document: saved } })
    expect(saved.rules).toMatchObject([old.rules[0], { future: 42 }, old.rules[2]])
    expect(active('grok-4.7', saved).content).toContain('Exercise the feature')
    expect(active('grok-4.7', saved).content).not.toContain('mobile viewports')
    expect(active('grok-4.7', mergeModelTuningUpdate(saved, old)).content).toBe('')
    expect(() => mergeModelTuningUpdate(saved, { enabledOfficialPromptIds: [1] })).toThrow()
  })

  it('gates Grok verification on browser availability and respects narrower exclusions across gateways', () => {
    const context = { browserAvailable: true }
    const selection = { apiProvider: 'relay', model: 'x-ai/grok-4.7:free' }
    const rule = { id: 'exact', modelMatchers: ['grok-4.7'], officialPrompt: 'enabled-v2', customInstructions: 'Model only.' }
    const settings = { enabledOfficialPromptIds: [], rules: [rule] }
    const read = (options: unknown, ctx = context) => resolveModelTuning(options, selection, 'collab', ctx)
    expect(read(settings).content).toContain('mobile viewports')
    expect(read(settings, { browserAvailable: false })).toMatchObject({ content: 'Model only.', unmatchedOfficialScope: 'browser-frontend' })
    expect(resolveModelTuning(settings, { model: 'grok-4.7-fast' }, 'collab', context).content).toBe('')
    expect(resolveModelTuning(settings, { model: 'grok-4.6' }, 'collab', context).content).toBe('')
    const optOut = { enabledOfficialPromptIds: ['grok-web'], rules: [
      { ...rule, officialPrompt: 'disabled' }, { id: 'all', modelMatchers: ['grok-*'], officialPrompt: 'enabled-v2' },
      { id: 'gateway', modelMatchers: ['relay::x-ai/grok-4.7:free'], officialPrompt: 'inherit' },
    ] }
    expect(read(optOut).content).toBe('Model only.')
    expect(resolveModelTuning(optOut, { model: 'grok-4.6' }, 'collab', context).content).toContain('mobile viewports')
    expect(read({ ...settings, rules: [{ ...rule, enabled: false }] }).content).toBe('')
    expect(read({ rules: [{ ...rule, enabled: false }] }).content).toBe(read({}).content)
    const original = read(settings).content.split('\n\n')[0]!
    expect(resolveModelTuning(settings, selection, 'collab', { ...context, persona: original }).content).not.toContain(original)
    for (const mode of ['bare', 'autonomous'] as const) expect(resolveModelTuning(optOut, { model: 'grok-4.6' }, mode, context).content).toBe('')
  })

  it('sends both Gemini conditions without tags and respects independent section switches', () => {
    for (const model of ['gemini-helium', 'gemini-4-neon', 'publishers/google/models/gemini-4-carbon@default']) {
      const prompt = resolveModelTuning(undefined, { model })
      expect(prompt.content).toMatch(/When planning interdependent steps[\s\S]*subsequent necessary action/u)
      expect(prompt.content).toMatch(/When troubleshooting[\s\S]*initial hypotheses/u)
      expect(prompt.unmatchedOfficialScope).toBeUndefined()
    }
    expect(resolveModelTuning(undefined, { model: 'gemini-4-neon-preview' }).content).toBe('')
    const model = 'gemini-4-neon'
    const selected = (...disabledSectionIds: string[]) => resolveModelTuning({
      officialPromptPreferences: { families: {}, models: { [model]: { disabledSectionIds } } },
    }, { model })
    const planning = selected('hypotheses').content
    const troubleshooting = selected('dependencies').content
    expect(planning).toContain('When planning interdependent steps')
    expect(planning).not.toMatch(/troubleshooting|initial hypotheses/u)
    expect(troubleshooting).toContain('When troubleshooting')
    expect(troubleshooting).not.toMatch(/interdependent steps|subsequent necessary action/u)
    expect(selected().content).toBe([planning, troubleshooting].join('\n\n'))
    const none = selected('hypotheses', 'dependencies')
    expect(none.content).toBe('')
    expect(none.unmatchedOfficialScope).toBeUndefined()
  })

  it('keeps GLM coding and review conditions without a browser but withholds reference comparison', () => {
    const read = (model: string, browserAvailable = false) => resolveModelTuning(undefined, { model }, 'collab', { browserAvailable })
    expect(read('glm-5.4').content).toContain('建议补充的测试')
    expect(read('glm-5.3').content).not.toContain('建议补充的测试')
    expect(read('glm-5.3').content).toContain('comment density')
    const ordinary = read('glm-5.3-flash')
    expect(ordinary.content).toContain('comment density')
    expect(ordinary.content).not.toContain('参考图')
    expect(ordinary.unmatchedOfficialScope).toBeUndefined()
    expect(read('glm-5.3-flash', true).content).toContain('参考图')
    expect(read('glm-5.3-flashx', true).content).toBe('')
  })

  it('restricts Qwen style instructions to the exact model in main sessions', () => {
    expect(resolveModelTuning(undefined, { model: 'qwen4-max' })).toMatchObject({ content: '', unmatchedOfficialScope: 'main' })
    const main = (model: string) => resolveModelTuning(undefined, { model }, 'collab', { mainSession: true }).content
    expect(main('qwen4-max')).toContain('requested genre')
    expect(main('qwen4-max-preview')).toBe('')
    expect(main('qwen4-plus')).toBe('')
  })

  it('applies backend, provider, family, exact model and channel-model rules in specificity order', () => {
    const rules = [
      { id: 'exact', modelMatchers: ['office::vendor/gpt-5'], customInstructions: 'Exact', traits: { natural_human_tone: false }, samplingParameters: { topP: 0.8 } },
      { id: 'family', modelMatchers: ['gpt*'], customInstructions: 'Family', traits: { natural_human_tone: true, proactive_execution: true }, samplingParameters: { temperature: 0.2 } },
      { id: 'provider', modelMatchers: ['apiProvider:office'], builtinFamilyEnabled: false },
      { id: 'model', modelMatchers: ['vendor/gpt-5'], disabledPromptBlockIds: ['narration-guidance'] },
      { id: 'backend', modelMatchers: ['backendType:native_agent'] },
      { id: 'other', modelMatchers: ['another::vendor/gpt-5'] },
    ]
    const result = resolveModelTuning({ rules }, route)
    expect(result.matchedRules.map(rule => rule.id)).toEqual(['backend', 'provider', 'family', 'model', 'exact'])
    expect(result).toMatchObject({
      family: 'gpt',
      traits: ['proactive_execution'],
      builtinFamilyEnabled: false,
      disabledPromptBlockIds: ['narration-guidance'],
      samplingParameters: { temperature: 0.2, topP: 0.8 },
    })
    expect(result.content).toContain('Exact')
    expect(result.content).not.toContain('Family')
    expect(resolveModelTuning({ rules: [{ id: 'channel', modelMatchers: ['apiProvider::modelId'], customInstructions: 'Channel body' }] },
      { apiProvider: 'apiProvider', model: 'modelId' }).content).toBe('Channel body')
  })

  it.each([
    ['deepseek-v4', null],
    ['claude-opus', 'claude'],
    ['o1', 'gpt'],
    ['o3-mini', 'gpt'],
    ['o4-mini', 'gpt'],
    ['gemini-pro', 'gemini'],
    ['opencode/gpt-5.4:free', 'gpt'],
    ['publishers/anthropic/models/claude-opus-5-5@default', 'claude'],
  ])('identifies %s without appending collaboration defaults', (model, family) => {
    const result = resolveModelTuning(undefined, { model })
    expect(result).toMatchObject({ family, builtinFamilyEnabled: false, content: '' })
  })

  it('matches exact model rules after stripping relay prefixes and routing/version suffixes', () => {
    const settings = {
      rules: [
        { id: 'gpt-exact', modelMatchers: ['gpt-5.4'], customInstructions: 'Use patch' },
        { id: 'claude-exact', modelMatchers: ['claude-opus-5-5'], customInstructions: 'Be direct' },
      ],
    }
    expect(resolveModelTuning(settings, { apiProvider: 'opencode', model: 'opencode/gpt-5.4:free' }).matchedRules.map(r => r.id)).toEqual(['gpt-exact'])
    expect(resolveModelTuning(settings, { apiProvider: 'opencode', model: 'publishers/anthropic/models/claude-opus-5-5@default' }).matchedRules.map(r => r.id)).toEqual(['claude-exact'])
  })

  it('unions global and matched block switches and round trips unknown keyed rules', () => {
    const document = {
      future: 1,
      disabledHostPromptBlockIds: ['context-scope'],
      rules: [
        { id: 'future', nextRule: 2 },
        { id: 'any', modelMatchers: ['*'], disabledPromptBlockIds: ['model-tuning'] },
        { id: 'exact', modelMatchers: ['gpt*'], disabledPromptBlockIds: ['context-scope', 'narration-guidance'] },
      ],
    }
    const updated = mergeModelTuningUpdate(document, { disabledHostPromptBlockIds: ['runtime-permissions'] })
    expect(resolveModelTuning(updated, route).disabledPromptBlockIds).toEqual(['runtime-permissions', 'model-tuning', 'context-scope', 'narration-guidance'])
    expect(readModelTuning(updated)).toMatchObject({ disabledHostPromptBlockIds: ['runtime-permissions'], diagnostics: [expect.anything(), expect.anything()] })
    expect(preserveModelTuningFields(document, { rules: document.rules.slice(1) })).toMatchObject({ future: 1, rules: expect.arrayContaining([document.rules[0]]) })
    expect(() => mergeModelTuningUpdate(document, { disabledHostPromptBlockIds: [2] })).toThrow()
  })

  it('keeps distinct future data on repeated IDs and anonymous entries during unrelated saves', () => {
    const document = {
      rules: [
        { id: 'same', modelMatchers: ['*'], opaqueA: 1 },
        null,
        { id: 'same', modelMatchers: ['gpt*'], opaqueB: 2 },
        null,
      ],
    }
    expect(preserveModelTuningFields(document, structuredClone(document))).toEqual(document)
  })

  it('round-trips unknown fields, malformed rules and unbounded instructions', () => {
    const document = {
      future: { version: 8 },
      rules: [
        false,
        {
          id: 'valid',
          modelMatchers: ['*'],
          customInstructions: '长'.repeat(100_000),
          futureRule: 9,
          traits: { futureTrait: 'yes' },
          samplingParameters: { futureSampling: 2 },
        },
      ],
    }
    const updated = mergeModelTuningUpdate(document, { rules: [{ id: 'valid', traits: { proactive_execution: true }, samplingParameters: { topP: 0.7 } }] })
    const json = exportModelTuningJson(updated)
    const parsed = validateModelTuningImport(json)
    expect(parsed.ok && parsed.settings.document).toEqual(updated)
    expect(readModelTuning(updated).diagnostics).toHaveLength(1)
    expect(updated).toMatchObject({
      future: { version: 8 },
      rules: [
        false,
        {
          futureRule: 9,
          traits: { futureTrait: 'yes', proactive_execution: true },
          samplingParameters: { futureSampling: 2, topP: 0.7 },
        },
      ],
    })
    expect(resolveModelTuning(updated, route).content).toContain('长'.repeat(100_000))
    expect(validateModelTuningImport('{')).toMatchObject({ ok: false })
  })
})

describe('prompt envelope', () => {
  it('normalizes line endings for hashes and canonicalizes object key order', () => {
    expect(hashText('alpha\r\nbeta\rgamma')).toBe(hashText('alpha\nbeta\ngamma'))
    expect(stableJson({ z: 1, nested: { b: 2, a: 1 }, a: 0 })).toBe(
      '{"a":0,"nested":{"a":1,"b":2},"z":1}',
    )
  })

  it('resolves declared dependencies while omitting disabled segments', async () => {
    const envelope = await assemblePromptEnvelope({
      requestId: 'request-1',
      sessionId: 'session-1',
      context: { suffix: 'child' },
      specs: [
        createTextSegmentSpec({
          id: 'base',
          source: 'test',
          placement: 'static-system',
          text: '  base text  ',
        }),
        createResolvedTextSegmentSpec<{ suffix: string }>({
          id: 'dependent',
          source: 'test',
          placement: 'runtime-context',
          requires: [{ id: 'base', consumes: 'content' }],
          resolve: (context, deps) => `${deps.base?.body?.text}:${context.suffix}`,
        }),
        createTextSegmentSpec({
          id: 'disabled',
          source: 'test',
          placement: 'runtime-context',
          text: 'must not appear',
          enabledWhen: () => false,
        }),
      ],
    })

    expect(envelope.resolvedSegments.map((segment) => segment.id)).toEqual(['base', 'dependent'])
    expect(envelope.resolvedSegments[0]?.body.text).toBe('base text')
    expect(envelope.resolvedSegments[1]?.body.text).toBe('base text:child')
    expect(envelope.resolvedSegments[1]?.resolvedDependencyHashes.base).toBe(
      envelope.resolvedSegments[0]?.contentHash,
    )
  })

  it('fails closed on duplicate, missing, and circular dependencies', async () => {
    const duplicate = createTextSegmentSpec({
      id: 'duplicate',
      source: 'test',
      placement: 'static-system',
      text: 'one',
    })
    await expect(assemblePromptEnvelope({
      requestId: 'request-1',
      sessionId: 'session-1',
      context: {},
      specs: [duplicate, { ...duplicate, source: 'other' }],
    })).rejects.toThrow('Duplicate PromptEnvelope segment id')

    await expect(assemblePromptEnvelope({
      requestId: 'request-1',
      sessionId: 'session-1',
      context: {},
      specs: [createTextSegmentSpec({
        id: 'dependent',
        source: 'test',
        placement: 'runtime-context',
        text: 'value',
        requires: [{ id: 'missing', consumes: 'hash' }],
      })],
    })).rejects.toThrow('requires missing segment')

    const cyclicA = createTextSegmentSpec({
      id: 'a',
      source: 'test',
      placement: 'runtime-context',
      text: 'a',
      requires: [{ id: 'b', consumes: 'hash' }],
    })
    const cyclicB = createTextSegmentSpec({
      id: 'b',
      source: 'test',
      placement: 'runtime-context',
      text: 'b',
      requires: [{ id: 'a', consumes: 'hash' }],
    })
    await expect(assemblePromptEnvelope({
      requestId: 'request-1',
      sessionId: 'session-1',
      context: {},
      specs: [cyclicA, cyclicB],
    })).rejects.toThrow('Circular PromptEnvelope segment dependency')
  })

  it('routes placements deterministically and reports only changed cache blocks', async () => {
    const assemble = (runtimeText: string, previousProjection?: Awaited<ReturnType<typeof assemblePromptEnvelope>>['plan']['cacheProjection']) => (
      assemblePromptEnvelope({
        requestId: 'request-1',
        sessionId: 'session-1',
        context: {},
        previousProjection,
        specs: [
          createTextSegmentSpec({ id: 'kernel', source: 'test', placement: 'static-system', priority: 10, text: 'Kernel' }),
          createTextSegmentSpec({ id: 'runtime', source: 'test', placement: 'runtime-context', priority: 20, text: runtimeText }),
          createTextSegmentSpec({ id: 'persona', source: 'test', placement: 'persona-system', priority: 30, text: 'Persona' }),
          createBodySegmentSpec({
            id: 'protocol',
            source: 'test',
            placement: 'synthetic-protocol',
            priority: 40,
            resolve: () => ({
              messages: [
                { role: 'system', content: 'ignored system protocol' },
                { role: 'user', content: ' synthetic user ' },
              ],
            }),
          }),
          createBodySegmentSpec({
            id: 'recent',
            source: 'test',
            placement: 'recent-transcript',
            priority: 50,
            resolve: () => ({ messages: [{ role: 'assistant', content: ' recent reply ' }] }),
          }),
          createTextSegmentSpec({ id: 'tail', source: 'test', placement: 'user-turn-tail', priority: 60, text: 'Turn tail' }),
          createTextSegmentSpec({ id: 'prefill', source: 'test', placement: 'assistant-prefill', priority: 70, text: 'Prefill' }),
        ],
      })
    )

    const first = await assemble('SECRET_RUNTIME_TEXT_A')
    expect(compileEnvelopeSystemPromptAppend(first.plan)).toBe(
      'Kernel\n\nSECRET_RUNTIME_TEXT_A\n\nPersona',
    )
    expect(first.plan.syntheticProtocolMessages).toEqual([{
      role: 'user',
      content: 'synthetic user',
      sourceSegments: ['protocol'],
      synthetic: 'host-protocol',
    }])
    expect(first.plan.recentMessages).toEqual([{ role: 'assistant', content: 'recent reply' }])
    expect(first.plan.userTurnTail).toBe('Turn tail')
    expect(first.plan.assistantPrefill).toBe('Prefill')
    expect(first.plan.cacheProjection.expectedStableThrough).toBe(0)

    const second = await assemble('SECRET_RUNTIME_TEXT_B', first.plan.cacheProjection)
    expect(second.plan.cacheProjection.lastTurnDeltaBlocks).toEqual([1])
    expect(JSON.stringify(snapshotPromptEnvelope(second))).not.toContain('SECRET_RUNTIME_TEXT_B')
  })

  it('keeps registry duplicate rejection and placement access policy explicit', () => {
    const persona = createTextSegmentSpec({
      id: 'persona',
      source: 'profile',
      placement: 'persona-system',
      text: 'Persona',
    })
    const registry = createPromptSegmentRegistry([persona])
    expect(registry.get('persona')).toBe(persona)
    expect(registry.list({ placement: 'persona-system' })).toEqual([persona])
    expect(() => registry.register(persona)).toThrow('Duplicate PromptEnvelope registry segment id')
    expect(derivePromptSegmentAccessPolicy('runtime-context')).toEqual({
      defaultVisibility: 'collapsed',
      editableBy: 'none',
      overrideBy: 'runtime',
      runtimeTruthOnly: true,
      auditedSynthetic: false,
    })
  })

  it('infers string-prefix cache granularity for Google Gemini providers and models', () => {
    expect(inferContextCacheGranularity({ provider: 'google', model: 'gemini-4-hydrogen', toolMode: 'native-tools' })).toBe('string-prefix')
    expect(inferContextCacheGranularity({ provider: 'google-vertex', model: 'google/gemini-3.8-flash', toolMode: 'native-tools' })).toBe('string-prefix')
    expect(inferContextCacheGranularity({ provider: 'custom-relay', model: 'gemini-3.8-pro', toolMode: 'native-tools' })).toBe('string-prefix')
  })
})

describe('prompt module manifest import and preservation', () => {
  it('isolates unrecognized JSON entries and reviews changed activation on an identical body', () => {
    const local = { ...defaultPromptModuleAssets[0]!, sceneMatchers: ['chat'] }
    const incoming = { ...local, sceneMatchers: ['secretary'], futureField: { revision: 2 } }
    const bad = { ...local, tagMatchers: { any: true } }
    const report = preflightPromptModuleImport([null, incoming, bad], [local])
    expect(report.total).toBe(3)
    expect(report.results).toMatchObject([{ incoming: { futureField: incoming.futureField }, recommendedAction: 'review' }])
    expect(report.results[0]!.findings).not.toContain('exact_duplicate')
    expect(report.diagnostics).toMatchObject([{ path: 'promptModules[0]', value: null }, { path: 'promptModules[2]', value: bad }])
  })

  it('replaces known sampling and content fields while retaining future sampling parameters', () => {
    const base = defaultPromptModuleAssets[0]!
    const previous = { ...base, samplingParameters: { temperature: 0.4, future: 3 } }
    const { inlineContent: _inline, ...file } = base
    const result = preservePromptModuleFields(previous, { ...file, contentRef: 'module.md', samplingParameters: {} })
    expect(result.inlineContent).toBeUndefined()
    expect(result.contentRef).toBe('module.md')
    expect(result.samplingParameters).toEqual({ future: 3 })
  })
})
