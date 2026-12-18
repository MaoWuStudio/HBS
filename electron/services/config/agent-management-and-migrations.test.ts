// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import { readAgentHookConfiguration } from '@shared/agents/agentHooks'
import { compileAgentPrompt } from '@shared/agents/agentPromptCompiler'
import { normalizeAgentProfiles, resolveAgentPermittedToolNames } from '@shared/agents/agentProfiles'
import type { AssetInventoryResult, PromptModuleAsset } from '@shared/assets/assetContracts'
import type { AgentManagementResult } from '@shared/contracts/agentManagement'
import {
  createDefaultRuntimeContextPolicy,
  RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY,
} from '@shared/runtime/runtimeContextPolicy'

const host = vi.hoisted(() => ({ userDataPath: '', appPath: '', failWrite: false }))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: () => host.userDataPath,
    getAppPath: () => host.appPath,
  },
  net: { fetch: globalThis.fetch },
}).electronMock)
vi.mock('../tools/permissions/session-security-instance', async () => (
  (await import('../tools/permissions/test-support/session-security-instance-stub')).sessionSecurityInstanceModuleStub
))
vi.mock('./config-file-persistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config-file-persistence')>()
  return {
    ...actual,
    writeConfigDocumentAtomically: (input: Parameters<typeof actual.writeConfigDocumentAtomically>[0]) => {
      if (host.failWrite) throw new Error('settings disk failure')
      return actual.writeConfigDocumentAtomically(input)
    },
  }
})

import {
  AgentManagementService,
  installAgentManagementService,
  type AgentManagementContext,
  type AgentManagementPorts,
} from './agent-management'
import {
  getConfigPath,
  loadAgentProfiles,
  loadConfig,
  loadRuntimeContextPolicy,
  saveAgentProfiles,
  saveRuntimeContextPolicy,
  updateConfig,
} from './config-store'
import { migratePersonaPromptModules } from './persona-prompt-module-migration'
import { getRegexRules } from './regex-rules-settings'
import { loadUserProfile, updateUserProfile } from './user-profile'
import { writeAssetManifest } from '../assets/file-asset-store'
import { deleteHostAssetManifest, readHostAssetInventory, writeHostAssetManifest } from '../assets/host-asset-inventory'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { pluginPromptModuleId } from '../extensions/extension-prompt-modules'
import { resolveSessionRuntimeContextPolicy } from '../harness/agents/agent-runtime-context-policy'
import { loadSubagentProfiles, saveSubagentProfiles } from '../harness/agents/subagent-configuration'
import '../prediction/instruction-prediction-service'
import { createHbsHarnessSettingsToolResolver } from '../harness/chat/hbs-harness-settings-tools'
import { AgentHookRuntime } from '../harness/hooks/agent-hook-runtime'
import { providerAuthStoreTestHooks } from '../providers/auth/provider-auth-store'
import { issueMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../tools/permissions/test-support/create-turn-permission-state'

describe('agent management through existing Host owners', () => {
  const parent = path.resolve('.tmp/test-artifacts/agent-management')
  let root: string
  let service: AgentManagementService
  let metadata: Record<string, unknown>
  let ports: AgentManagementPorts
  const approve = vi.fn()
  const changed = vi.fn()
  const context = (): AgentManagementContext => ({ sessionId: 'session', invocationId: 'i', assertCurrent: () => {}, approve })
  const data = (result: AgentManagementResult): Record<string, any> => result.data as Record<string, any>

  beforeEach(() => {
    mkdirSync(parent, { recursive: true })
    root = mkdtempSync(path.join(parent, 'run-'))
    host.userDataPath = path.join(root, 'user-data')
    host.appPath = path.join(root, 'app')
    host.failWrite = false
    mkdirSync(host.appPath)
    mkdirSync(path.join(host.userDataPath, '.config'), { recursive: true })
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(root, 'space'))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(host.userDataPath, '.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    approve.mockReset().mockResolvedValue({ approved: true })
    changed.mockReset()
    metadata = { future: 'keep', preferredModelId: 'api_local::m', preferredThinkingTier: 'high', permission: 'keep', agentConfig: { id: 'master', model: 'm', backendType: 'native_agent' } }
    ports = {
      inventory: readHostAssetInventory,
      writeModule: (input, guard) => writeHostAssetManifest(input, () => null, guard),
      deleteModule: async (input, guard) => deleteHostAssetManifest(input, guard),
      readSession: () => structuredClone(metadata),
      patchSession: (sessionId, set, remove) => {
        const before = Object.fromEntries([...Object.keys(set), ...remove].map(key => [key, metadata[key]]))
        metadata = { ...metadata, ...set }
        for (const key of remove) delete metadata[key]
        return { sessionId, before, set, remove, updatedAt: Date.now() }
      },
      changed,
    }
    service = new AgentManagementService(ports)
  })

  it('routes generation through configure_agent with scoped restores and a single approval', async () => {
    const save = (scope: 'global' | 'session' | 'profile', generation: unknown) =>
      service.execute({ action: 'save', target: 'routing', scope, generation, ...(scope === 'profile' && { id: 'master' }) }, context())
    const video = { kind: 'video', mode: 'model', channelId: 'local-8000', model: 'local-clip' }
    const image = { kind: 'image', mode: 'model', channelId: 'local-8000', model: 'photo-base' }
    const mesh = { kind: 'model3d', mode: 'model', channelId: 'local-8188', model: 'local-mesh' }
    expect(await save('global', video)).toMatchObject({ status: 'completed' })
    expect(approve).toHaveBeenCalledTimes(1)
    expect(loadConfig().videoGenerationSettings).toMatchObject({ channelId: video.channelId, model: video.model })
    expect(await save('profile', image)).toMatchObject({ status: 'completed' })
    expect(await save('session', mesh)).toMatchObject({ status: 'completed' })
    const read = async () => data(await service.execute({ target: 'routing', action: 'read', scope: 'session' }, context()))
    expect((await read()).generationRoutes).toMatchObject({
      image: { selected: { channelId: image.channelId, model: image.model } },
      video: { selected: { channelId: video.channelId, model: video.model } },
      model3d: { selected: { channelId: mesh.channelId, model: mesh.model }, source: 'override' },
    })
    expect((await read()).imageGeneration).toMatchObject({ effective: image.channelId, openaiModel: image.model })
    metadata.imageGenerationExecution = 'openai'
    expect(await save('session', { kind: 'image', mode: 'inherit' })).toMatchObject({ status: 'completed' })
    expect(metadata.imageGenerationRoute).toBeNull()
    expect((await read()).generationRoutes.image).toMatchObject({ selected: { channelId: image.channelId }, source: 'agent' })
    expect(await save('session', { kind: 'model3d', mode: 'inherit' })).toMatchObject({ status: 'completed' })
    expect((await read()).generationRoutes.model3d).toMatchObject({ source: 'agent', selected: 'auto' })
    expect(metadata.preferredModelId).toBe('api_local::m')
    approve.mockClear()
    for (const invalid of [{ ...image, mode: 'off' }, { ...video, credential: 'not allowed' },
      { ...mesh, channelId: 'openai' }, { kind: 'image', mode: 'inherit' }]) {
      expect(await save('global', invalid)).toMatchObject({ status: 'failed' })
    }
    expect(approve).not.toHaveBeenCalled()
  })

  afterEach(async () => {
    host.failWrite = false
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    vi.unstubAllEnvs()
    if (path.dirname(root) !== parent) throw new Error('Unexpected test artifact directory')
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('reviews and writes command declarations through the same revision-checked asset owner, never granting or executing', async () => {
    const target = 'command'
    const example = data(await service.execute({ target, action: 'inspect' }, context())).example
    const save = { target, action: 'save', commandJson: JSON.stringify(example) }
    approve.mockResolvedValueOnce({ approved: false })
    expect(await service.execute(save, context())).toMatchObject({ status: 'blocked' })
    expect(data(await service.execute({ target, action: 'list' }, context())).items).toEqual([])
    const made = await service.execute(save, context())
    expect(made).toMatchObject({ status: 'completed', configurationSaved: true })
    const id = made.id!
    const read = async () => data(await service.execute({ target, action: 'read', id }, context()))
    const { asset, revision } = await read()
    expect(asset).toMatchObject({ aliases: ['校对'], output: 'draft', enabled: true })
    const next = { ...save, id, expectedRevision: revision, commandJson: JSON.stringify({ ...asset, enabled: false }) }
    expect(await service.execute({ ...next, action: 'inspect' }, context())).toMatchObject({ data: { before: { enabled: true }, after: { enabled: false } } })
    expect(await service.execute(next, context())).toMatchObject({ status: 'completed' })
    expect(await service.execute(next, context())).toMatchObject({ status: 'failed', message: 'agent_configuration_changed_since_review' })
    const current = await read()
    expect(current.asset.enabled).toBe(false)
    approve.mockImplementationOnce(async () => {
      const { editPersonalCommand } = await import('../assets/personal-command-store')
      await editPersonalCommand({ id, workspacePath: null, asset: { ...current.asset, name: '编辑器的新改动' }, expectedRevision: current.revision })
      return { approved: true }
    })
    const remove = { target, action: 'delete', id, expectedRevision: current.revision }
    expect(await service.execute(remove, context())).toMatchObject({ status: 'failed', configurationSaved: false })
    expect((await read()).asset.name).toBe('编辑器的新改动')
    expect(await service.execute({ ...remove, expectedRevision: (await read()).revision }, context())).toMatchObject({ status: 'completed' })
    expect(data(await service.execute({ target, action: 'list' }, context())).items).toEqual([])
    expect(await service.execute({ ...save, commandJson: JSON.stringify({ ...example, shareable: true }) }, context())).toMatchObject({ status: 'failed' })
  })

  it('reviews only the host-bound workspace prediction patch, rejects a stale revision and restores inheritance', async () => {
    const scoped = { ...context(), workspacePath: root }
    const read = { target: 'prediction', action: 'read', store: 'workspace' }
    const first = data(await service.execute(read, scoped))
    const save = { ...read, action: 'save', prediction: { guidance: '先确认已有实现。' }, expectedRevision: first.revision }
    expect(await service.execute(save, scoped)).toMatchObject({ status: 'completed', configurationSaved: true })
    expect(approve).toHaveBeenCalledTimes(1)
    expect(data(await service.execute(read, scoped)).effective.guidance).toBe('先确认已有实现。')
    expect(data(await service.execute(read, { ...scoped, workspacePath: root + '-other' })).effective.guidance).toBe('')
    expect(await service.execute(save, scoped)).toMatchObject({ status: 'failed', configurationSaved: false })
    expect((await service.execute({ ...read, action: 'delete' }, scoped)).status).toBe('completed')
    expect(data(await service.execute(read, scoped)).effective.guidance).toBe('')
    expect(await service.execute(save, context())).toMatchObject({ status: 'failed' })
  })

  it('discovers and inspects a model-specific Markdown-only plugin without a persona mount', async () => {
    const directory = path.join(root, 'voice')
    mkdirSync(directory)
    writeFileSync(path.join(directory, 'plugin.json'), JSON.stringify({
      name: 'voice',
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { promptModules: [{ id: 'delivery', name: 'Voice', description: 'Delivery style', path: 'voice.md', modelMatchers: ['*'] }] } } },
    }))
    writeFileSync(path.join(directory, 'voice.md'), 'Use the shared vocabulary.')
    const plugin = await getExtensionManager().installDirectory(directory)
    const id = pluginPromptModuleId(plugin.id, 'delivery')
    const inventory = await readHostAssetInventory({ kinds: ['prompt-module'] })
    expect(inventory.assets.find(entry => entry.asset.id === id)?.asset).toMatchObject({ contentRef: 'voice.md', originPackage: plugin.packageId })
    const result = await service.execute({ target: 'profile', action: 'inspect', id: 'master' }, context())
    expect(data(result).moduleStates).toContainEqual({ id, state: 'ready' })
    expect(loadAgentProfiles().flatMap(profile => profile.promptModuleRefs ?? []).some(ref => ref.id === id)).toBe(false)
  })

  it('preserves retired routing in stored settings without enabling a tool', () => {
    const settings = getConfigPath()
    const profile = { id: 'master', decisionExecution: { future: true }, tools: { evaluate_decisions: true } }
    const legacy = { execution: 'future-route', opaque: ['keep'] }
    writeFileSync(settings, JSON.stringify({ decisionSettings: legacy, agentProfiles: [profile], imageGenerationSettings: { execution: 'google' } }))

    const [loaded] = loadAgentProfiles()
    expect(loadConfig()).not.toHaveProperty('decisionSettings')
    expect(resolveAgentPermittedToolNames(loaded!)).not.toContain('evaluate_decisions')
    saveAgentProfiles([{ ...loaded!, name: 'Updated' }])
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toMatchObject({
      decisionSettings: legacy,
      imageGenerationSettings: { execution: 'google' },
      agentProfiles: [expect.objectContaining({ ...profile, name: 'Updated', tools: expect.objectContaining(profile.tools) })],
    })
  })

  it('exposes the actual schema through Core, approves a change, and continues after invalid arguments', async () => {
    const binding = resolveMainHbsWorkspaceBinding({ sessionId: 'session', selectors: [root], registeredWorkspaces: [{ id: 'w', path: root, sessionId: 'session' }] })
    if (binding.status !== 'ready') throw new Error(binding.reasonCode)
    const permission = createHbsTurnPermissionState({
      sessionId: 'session', turnId: 'p', workspaceBinding: binding.binding,
      selection: { schemaVersion: 1, sessionId: 'session', profileId: ':workspace', revision: 1, source: 'session-metadata' }, sourceEnvironment: {},
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    const release = installAgentManagementService(service)
    const requests: HarnessModelRequest[] = []
    const actions: JsonObject[] = [
      { target: 'profile', action: 'save', profile: { name: 'Managed persona', systemPrompt: 'Help with this task.' } },
      { target: 'profile', action: 'save', id: 'master', profile: { name: 'Denied fields', permissionMode: 'full' } },
      { target: 'profile', action: 'list' },
    ]
    const core = createHarnessCore({
      compactor: null,
      resolveTools: createHbsHarnessSettingsToolResolver({
        sessionId: 'session', turnId: 't', runtimeAuthorityGeneration: 0,
        settingsEnabled: false, agentManagementEnabled: true, permissionState: () => permission.state, requestApproval: approve,
      }),
      model: {
        async *stream(request) {
          requests.push(request)
          const args = actions[requests.length - 1]
          if (args) yield { type: 'tool_call', call: { id: `c${requests.length}`, name: 'configure_agent', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done' }
        },
      },
    })
    try {
      for await (const _event of core.runTurn({ sessionId: 'session', turnId: 't', message: [{ type: 'text', text: 'Create the requested persona, then report its saved state.' }] })) { /* production resolver */ }
      expect(requests).toHaveLength(4)
      expect(requests[2]!.messages.find(message => message.toolResult?.callId === 'c2')?.toolResult?.status).toBe('failed')
      expect(loadAgentProfiles().some(profile => profile.name === 'Managed persona')).toBe(true)
      expect(approve).toHaveBeenCalledTimes(1)
    } finally { release() }
  })

  it('creates, edits, selects, and deletes personas while preserving sibling settings and retaining a final preset', async () => {
    const previous = loadAgentProfiles()
    saveAgentProfiles(previous.map(item => ({ ...item, futurePreference: 'retained' })))
    const created = await service.execute({ target: 'profile', action: 'save', profile: { name: 'Review', role: 'Review work', promptModuleIds: [] } }, context())
    expect(created).toMatchObject({ status: 'completed', configurationSaved: true })
    expect((await service.execute({ target: 'profile', action: 'save', id: created.id, profile: { name: 'Review 2', active: false } }, context())).status).toBe('completed')
    expect(loadAgentProfiles().filter(item => item.id !== created.id)).toEqual(previous.map(item => ({ ...item, futurePreference: 'retained' })))
    expect(metadata.agentConfig).toMatchObject({ id: 'master' })

    const alternate = await service.execute({ target: 'profile', action: 'save', profile: { name: 'Alternate' } }, context())
    const original = structuredClone(metadata)
    expect(await service.execute({ target: 'profile', action: 'select', id: alternate.id, scope: 'session' }, context())).toMatchObject({ status: 'completed', effective: 'next_turn' })
    expect(metadata).toEqual({ ...original, agentConfig: { ...(original.agentConfig as object), id: alternate.id, name: 'Alternate', role: '执行者' } })
    expect(loadAgentProfiles().find(item => item.id === 'master')!.defaultForChat).toBe(true)
    await service.execute({ target: 'profile', action: 'select', id: alternate.id, scope: 'global' }, context())
    expect(loadAgentProfiles().filter(item => item.defaultForChat).map(item => item.id)).toEqual([alternate.id])

    for (const id of ['reviewer', created.id!, alternate.id!]) {
      await service.execute({ target: 'profile', action: 'delete', id }, context())
    }
    expect(await service.execute({ target: 'profile', action: 'delete', id: 'master' }, context())).toMatchObject({ status: 'failed', message: 'agent_last_profile_retained' })
    expect(loadAgentProfiles()).toHaveLength(1)
  })

  it('rejects stale or cancelled approval and distinguishes denial from notification failures', async () => {
    approve.mockImplementationOnce(async () => {
      saveAgentProfiles(loadAgentProfiles().map(item => item.id === 'master' ? { ...item, name: 'User edit' } : item))
      return { approved: true }
    })
    expect(await service.execute({ target: 'profile', action: 'save', id: 'master', profile: { name: 'Old proposal' } }, context()))
      .toMatchObject({ status: 'failed', configurationSaved: false, message: 'agent_configuration_changed_since_review' })
    expect(loadAgentProfiles().find(item => item.id === 'master')!.name).toBe('User edit')

    const controller = new AbortController()
    approve.mockImplementationOnce(async () => { controller.abort(); return { approved: true } })
    expect(await service.execute({ target: 'hook', action: 'save', hook: { name: 'Cancelled', event: 'turn-end', command: 'echo no' } }, {
      ...context(), signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted(),
    })).toMatchObject({ status: 'cancelled', configurationSaved: false })
    expect(readAgentHookConfiguration(loadConfig().agentHooks).hooks).toEqual([])

    approve.mockResolvedValueOnce({ approved: false, status: 'denied', message: 'denied' })
    expect(await service.execute({ target: 'profile', action: 'save', profile: { name: 'Denied' } }, context())).toMatchObject({ status: 'blocked', configurationSaved: false })
    changed.mockImplementationOnce(() => { throw new Error('notification_failed') })
    expect(await service.execute({ target: 'profile', action: 'save', profile: { name: 'Saved' } }, context())).toMatchObject({ status: 'partial', configurationSaved: true })
    expect(loadAgentProfiles().some(item => item.name === 'Saved')).toBe(true)
  })

  it('manages prompt modules, paging, source protection, official readonly guards, and missing external bodies', async () => {
    const created = await service.execute({ target: 'module', action: 'save', module: { name: 'Test instruction', content: 'Use the project conventions.' } }, context())
    expect(created).toMatchObject({ status: 'completed' })
    expect(data(await service.execute({ target: 'module', action: 'read', id: created.id }, context())).content).toBe('Use the project conventions.')
    await service.execute({ target: 'profile', action: 'save', id: 'master', profile: { promptModuleIds: [created.id] } }, context())
    const inspected = await service.execute({ target: 'profile', action: 'inspect', id: 'master' }, context())
    expect(data(inspected).resolvedPromptModuleIds).toContain(created.id)
    expect(data(inspected).execution).toBe('not_tested')
    expect(await service.execute({ target: 'module', action: 'delete', id: created.id }, context())).toMatchObject({ status: 'failed', message: 'agent_prompt_module_referenced:master' })
    await service.execute({ target: 'module', action: 'save', id: created.id, module: { enabled: false } }, context())
    expect(data(await service.execute({ target: 'profile', action: 'inspect', id: 'master' }, context())).moduleStates).toContainEqual({ id: created.id, state: 'disabled_globally' })
    await service.execute({ target: 'profile', action: 'save', id: 'master', profile: { promptModuleIds: [] } }, context())
    expect(await service.execute({ target: 'module', action: 'delete', id: created.id }, context())).toMatchObject({ status: 'completed' })
    expect(await service.execute({ target: 'module', action: 'read', id: created.id }, context())).toMatchObject({ status: 'failed' })

    // Paging and source edit detection during approval.
    const text = '内容😀'.repeat(25000)
    const longMod = await service.execute({ target: 'module', action: 'save', module: { name: 'Long', content: text } }, context())
    const first = data(await service.execute({ target: 'module', action: 'read', id: longMod.id }, context()))
    let full = first.content, offset = first.nextOffset
    while (offset !== null) {
      const page = data(await service.execute({ target: 'module', action: 'read', id: longMod.id, offset, expectedRevision: first.revision }, context()))
      full += page.content; offset = page.nextOffset
    }
    expect(full).toBe(text)
    approve.mockImplementationOnce(async () => {
      const asset = JSON.parse(readFileSync(first.manifestPath, 'utf8')); asset.inlineContent = 'external edit'; writeFileSync(first.manifestPath, JSON.stringify(asset)); return { approved: true }
    })
    expect(await service.execute({ target: 'module', action: 'save', id: longMod.id, module: { content: 'stale edit' } }, context())).toMatchObject({ status: 'failed', message: 'agent_configuration_changed_since_review' })
    expect(await service.execute({ target: 'module', action: 'read', id: longMod.id, offset: first.nextOffset, expectedRevision: first.revision }, context())).toMatchObject({ status: 'failed', message: 'prompt_module_source_changed' })

    // File-backed bodies, synthetic user profile, missing body cleanup, official readonly & schema validation.
    const fileBacked = await service.execute({ target: 'module', action: 'save', module: { name: 'File backed', content: 'initial' } }, context())
    const fbPage = data(await service.execute({ target: 'module', action: 'read', id: fileBacked.id }, context()))
    const fbAsset = JSON.parse(readFileSync(fbPage.manifestPath, 'utf8')); delete fbAsset.inlineContent; fbAsset.contentRef = 'body.md'
    writeFileSync(path.join(path.dirname(fbPage.manifestPath), 'body.md'), 'source file'); writeFileSync(fbPage.manifestPath, JSON.stringify(fbAsset))
    expect(data(await service.execute({ target: 'module', action: 'read', id: fileBacked.id }, context())).content).toBe('source file')
    expect(await service.execute({ target: 'module', action: 'save', id: fileBacked.id, module: { content: 'overwrite' } }, context())).toMatchObject({ status: 'failed' })
    expect(await service.execute({ target: 'module', action: 'save', id: 'hbs:user-profile', module: { content: 'bypass' } }, context())).toMatchObject({ status: 'failed' })
    expect(readFileSync(path.join(path.dirname(fbPage.manifestPath), 'body.md'), 'utf8')).toBe('source file')

    const missingMod = await service.execute({ target: 'module', action: 'save', module: { name: 'Missing source', content: 'initial' } }, context())
    const missingPage = data(await service.execute({ target: 'module', action: 'read', id: missingMod.id }, context()))
    const missingAsset = JSON.parse(readFileSync(missingPage.manifestPath, 'utf8')); delete missingAsset.inlineContent; missingAsset.contentRef = 'missing.md'
    writeFileSync(missingPage.manifestPath, JSON.stringify(missingAsset))
    expect(await service.execute({ target: 'module', action: 'read', id: missingMod.id }, context())).toMatchObject({ status: 'failed' })
    expect(await service.execute({ target: 'module', action: 'save', id: missingMod.id, module: { enabled: false } }, context())).toMatchObject({ status: 'completed' })
    expect(await service.execute({ target: 'module', action: 'delete', id: missingMod.id }, context())).toMatchObject({ status: 'completed' })
  })

  it('protects official materialized prompt modules and rejects unimplemented module schema fields', async () => {
    await service.execute({ target: 'module', action: 'list' }, context())
    expect(await service.execute({ target: 'module', action: 'save', id: 'identity-core', module: { content: 'overwrite official' } }, context())).toMatchObject({ status: 'failed', message: 'agent_prompt_module_readonly' })
    expect(await service.execute({ target: 'module', action: 'delete', id: 'identity-core' }, context())).toMatchObject({ status: 'failed', message: 'agent_prompt_module_readonly' })
    await expect(writeHostAssetManifest({ scope: 'profile', asset: { id: 'identity-core', kind: 'prompt-module', schemaVersion: 1, version: '1.0.0', name: 'Hijack', source: 'local', scope: 'global', enabled: true, inlineContent: 'hijack' } }, () => null)).rejects.toThrow('agent_prompt_module_readonly')
    expect(() => deleteHostAssetManifest({ scope: 'profile', kind: 'prompt-module', id: 'identity-core' })).toThrow('agent_prompt_module_readonly')
    for (const invalid of [{ moduleType: 'identity' }, { assemblyMode: 'prepend' }, { priority: 10 }, { dependencyIds: ['a'] }, { scope: 'session' }]) {
      expect(await service.execute({ target: 'module', action: 'save', module: { name: 'Invalid', content: 'Body', ...invalid } }, context())).toMatchObject({ status: 'failed', message: 'agent_management_arguments_invalid' })
    }
  })

  it('preserves uncertain asset writes and does not replay them', async () => {
    const write = vi.fn(ports.writeModule)
    ports.writeModule = async (input, guard) => { await write(input, { assertCurrent: guard.assertCurrent, onCommitted: () => {} }); throw new Error('receipt_lost') }
    const result = await service.execute({ target: 'module', action: 'save', module: { name: 'Uncertain', content: 'Kept' } }, context())
    expect(result.status).toBe('completion_unknown')
    expect(result.configurationSaved).toBeUndefined()
    expect(write).toHaveBeenCalledTimes(1)
    expect(data(await service.execute({ target: 'module', action: 'list' }, context())).modules.some((item: { name: string }) => item.name === 'Uncertain')).toBe(true)
  })

  it('projects legacy prediction choices without a write, then atomically resets only the edited scope', async () => {
    const { readAuxiliarySettings, saveAuxiliarySettings } = await import('./auxiliary-routing-settings')
    const { saveInstructionPredictionSettings, loadInstructionPredictionSettings } = await import('./config-store')
    const key = 'session:fixture'
    updateConfig(() => ({ auxiliaryRouting: { tasks: {}, groups: [],
      scopes: { 'other:future': { mode: 'new' }, [key]: { future: true } } } }))
    saveInstructionPredictionSettings({ modelSelection: { provider: 'local', model: 'old' },
      overrides: { [key]: { route: 'session', historyEnabled: false } } })
    const before = readAuxiliarySettings()
    expect(before.tasks.prediction).toMatchObject({ mode: 'model', target: { provider: 'local', modelId: 'old' } })
    expect(before.scopes?.[key]?.prediction).toEqual({ mode: 'session' })
    saveAuxiliarySettings({ ...before, scopes: {} }, before)
    expect(readAuxiliarySettings().scopes?.[key]?.prediction).toBeUndefined()
    expect(loadConfig().auxiliaryRouting).toMatchObject({ scopes: { 'other:future': { mode: 'new' }, [key]: { future: true } } })
    expect(loadInstructionPredictionSettings().overrides?.[key]).toEqual({ historyEnabled: false })
    expect(() => saveAuxiliarySettings(before, before)).toThrow('auxiliary_settings_changed')
    const latest = readAuxiliarySettings()
    latest.tasks.prediction = { mode: 'session' }
    saveAuxiliarySettings(latest)
    expect(readAuxiliarySettings().tasks.prediction).toEqual({ mode: 'session' })
  })

  it('manages auxiliary bindings, capability overrides, installed app purposes, and scoped search/image routing', async () => {
    const { readAuxiliarySettings, saveAuxiliarySettings } = await import('./auxiliary-routing-settings')
    const initial = readAuxiliarySettings()
    initial.groups.push({ id: 'ordered', name: 'Ordered', targets: [{ provider: 'channel', modelId: 'm' }] })
    saveAuxiliarySettings(initial)
    const change = { target: 'routing', action: 'save', scope: 'global', auxiliary: { task: 'dream', mode: 'group', groupId: 'ordered', localOnly: true } }
    expect(await service.execute({ ...change, scope: 'session' }, context())).toMatchObject({ status: 'failed' })
    expect(approve).not.toHaveBeenCalled()
    approve.mockResolvedValueOnce({ approved: false })
    expect(await service.execute(change, context())).toMatchObject({ status: 'blocked' })
    expect(readAuxiliarySettings()).toEqual(initial)
    expect(await service.execute(change, context())).toMatchObject({ status: 'completed', effective: 'future_events' })
    const savedAux = readAuxiliarySettings()
    expect(savedAux.tasks.dream).toEqual({ mode: 'group', groupId: 'ordered', localOnly: true })
    expect(savedAux.tasks.research).toEqual(initial.tasks.research)
    expect(data(await service.execute({ target: 'routing', action: 'read', scope: 'global' }, context())).auxiliary).toEqual(savedAux)

    const binding = { installationId: 'i', capability: 'text.extract', taskId: 'dream', mode: 'off' }
    const capChange = { target: 'routing', action: 'save', scope: 'global', auxiliary: { task: 'capability', ...binding } }
    approve.mockResolvedValueOnce({ approved: false })
    expect(await service.execute(capChange, context())).toMatchObject({ status: 'blocked' })
    expect(await service.execute(capChange, context())).toMatchObject({ status: 'completed' })
    expect(readAuxiliarySettings().routes).toEqual([binding])
    expect(await service.execute({ ...capChange, auxiliary: { ...capChange.auxiliary, installationId: null } }, context())).toMatchObject({ status: 'failed' })

    const manager = getExtensionManager()
    const owner = await manager.installDirectory(path.resolve('examples/extensions/model-picker'))
    const readRouting = async () => data(await service.execute({ target: 'routing', action: 'read', scope: 'global' }, context()))
    const purposes = (await readRouting()).modelPurposes as { installationId: string; purposeId: string }[]
    expect(purposes).toHaveLength(2)
    const purposeAux = { task: 'capability', installationId: owner.id, purposeId: purposes[0].purposeId, capability: 'text.generate', mode: 'off' }
    expect(await service.execute({ target: 'routing', action: 'save', scope: 'global', auxiliary: purposeAux }, context())).toMatchObject({ status: 'completed' })
    expect(await readRouting()).toMatchObject({ effectiveRoutes: expect.arrayContaining([expect.objectContaining({ purposeId: purposes[0].purposeId, available: false, reason: 'disabled' })]) })
    expect(await service.execute({ target: 'routing', action: 'save', scope: 'global', auxiliary: { ...purposeAux, taskId: 'foreign' } }, context())).toMatchObject({ status: 'failed' })
    await manager.setEnabled(owner.id, false)
    expect(await service.execute({ target: 'routing', action: 'save', scope: 'global', auxiliary: purposeAux }, context())).toMatchObject({ status: 'failed' })

    // Scoped web search & image routing + unrecognized search preference fallback.
    metadata.webSearchExecution = 'host'
    await service.execute({ target: 'routing', action: 'save', scope: 'global', execution: 'off' }, context())
    await service.execute({ target: 'routing', action: 'save', scope: 'profile', id: 'master', execution: 'provider' }, context())
    expect(metadata.webSearchExecution).toBe('host')
    await service.execute({ target: 'routing', action: 'save', scope: 'session', execution: 'auto' }, context())
    expect(metadata.webSearchExecution).toBe('auto')
    expect(metadata.preferredModelId).toBe('api_local::m')
    expect((await service.execute({ target: 'routing', action: 'save', scope: 'global', imageExecution: 'google', openaiImageModel: 'gpt-image-2.6-flare', googleImageModel: 'gemini-nano-banana-2.1' }, context())).status).toBe('completed')
    expect((await service.execute({ target: 'routing', action: 'save', scope: 'profile', id: 'master', imageExecution: 'openai' }, context())).status).toBe('completed')
    expect((await service.execute({ target: 'routing', action: 'save', scope: 'session', imageExecution: 'off' }, context())).status).toBe('completed')
    expect(data(await service.execute({ target: 'routing', action: 'read', scope: 'global' }, context()))).toMatchObject({
      effective: 'off', imageGeneration: { effective: 'google', openaiModel: 'gpt-image-2.6-flare', googleModel: 'gemini-nano-banana-2.1' },
    })
    expect(data(await service.execute({ target: 'routing', action: 'read', scope: 'profile', id: 'master' }, context()))).toMatchObject({ effective: 'provider', imageGeneration: { effective: 'openai' } })
    expect(data(await service.execute({ target: 'routing', action: 'read', scope: 'session' }, context()))).toMatchObject({ effective: 'auto', imageGeneration: { effective: 'off' } })

    approve.mockClear()
    metadata.webSearchExecution = 'future-search-policy'
    expect(data(await service.execute({ target: 'routing', action: 'read', scope: 'session' }, context()))).toMatchObject({
      stored: 'future-search-policy', effective: 'host', preferenceRecognized: false,
    })
    expect(metadata.webSearchExecution).toBe('future-search-policy')
    expect(approve).not.toHaveBeenCalled()
  })

  it('patches, validates, and resets runtime context policy across scopes without freezing stale inheritance', async () => {
    saveRuntimeContextPolicy({ ...loadRuntimeContextPolicy(), compaction: { enabled: true, summaryPrompt: 'Global', future: 'keep' } })
    expect(await service.execute({ target: 'context', action: 'save', scope: 'profile', id: 'master', context: null }, context())).toMatchObject({ status: 'completed' })
    expect(resolveSessionRuntimeContextPolicy(loadConfig(), metadata).compaction?.summaryPrompt).toBe('Global')
    const result = await service.execute({ target: 'context', action: 'save', scope: 'session', context: { compaction: { summaryModel: { backendType: 'native_agent', apiProvider: 'local', model: 'unlisted' }, summaryReasoning: 'low' } } }, context())
    expect(result.status, result.message).toBe('completed')
    expect(resolveSessionRuntimeContextPolicy(loadConfig(), metadata).compaction).toMatchObject({ summaryPrompt: 'Global', future: 'keep', summaryModel: { model: 'unlisted' }, summaryReasoning: 'low' })
    await service.execute({ target: 'context', action: 'save', scope: 'session', context: { compaction: { summaryModel: null } } }, context())
    expect(resolveSessionRuntimeContextPolicy(loadConfig(), metadata).compaction?.summaryModel).toBeUndefined()
    await service.execute({ target: 'context', action: 'save', scope: 'session', context: null }, context())
    expect(metadata[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY]).toBeUndefined()

    const before = loadRuntimeContextPolicy()
    approve.mockClear()
    for (const patch of [{ globalTokenBudget: 0 }, { sources: [{ id: 'tools', tokenBudget: -1 }] }, { compaction: { summaryPrompt: false } }, { compaction: { enabled: null } }, { compaction: { strategy: 'conservative' } }, { permission: 'full' }]) {
      expect(await service.execute({ target: 'context', action: 'save', scope: 'global', context: patch }, context())).toMatchObject({ status: 'failed' })
    }
    expect(loadRuntimeContextPolicy()).toEqual(before)
    expect(approve).not.toHaveBeenCalled()
    expect(await service.execute({ target: 'context', action: 'save', scope: 'global', context: { sources: [{ id: 'documents', enabled: false }] } }, context())).toMatchObject({ status: 'completed' })
    expect(loadRuntimeContextPolicy().sources.find(item => item.id === 'tools')).toEqual(before.sources.find(item => item.id === 'tools'))

    approve.mockImplementationOnce(async () => {
      saveRuntimeContextPolicy({ ...loadRuntimeContextPolicy(), compaction: { enabled: true, summaryPrompt: 'new parent' } })
      return { approved: true }
    })
    expect(await service.execute({ target: 'context', action: 'save', scope: 'session', context: { compaction: { summaryReasoning: 'low' } } }, context()))
      .toMatchObject({ status: 'failed', configurationSaved: false, message: 'agent_configuration_changed_since_review' })
    expect(metadata[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY]).toBeUndefined()
    expect(resolveSessionRuntimeContextPolicy(loadConfig(), metadata).compaction?.summaryPrompt).toBe('new parent')
    await service.execute({ target: 'context', action: 'save', scope: 'global', context: { compaction: null } }, context())
    expect(loadRuntimeContextPolicy().compaction).toBeUndefined()
  })

  it('configures lifecycle hooks with approval, runs them through AgentHookRuntime, and protects approval hooks', async () => {
    const created = await service.execute({ target: 'hook', action: 'save', hook: { name: 'Lifecycle fixture', event: 'turn-end', command: 'echo hbs-hook-fixture', timeoutSeconds: 5 } }, context())
    expect(created).toMatchObject({ status: 'completed', effective: 'future_events' })
    expect(JSON.stringify(approve.mock.calls)).toContain('persistent Host lifecycle command')
    expect(data(await service.execute({ target: 'hook', action: 'inspect', id: created.id }, context()))).toMatchObject({ supported: true, execution: 'not_tested' })
    const completed = vi.fn()
    const runtime = new AgentHookRuntime({ read: () => readAgentHookConfiguration(loadConfig().agentHooks).hooks, completed })
    try { await runtime.run({ event: 'turn-end', cwd: root, sessionId: 'fixture', turnId: 't' }) } finally { runtime.dispose() }
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed', stdout: expect.stringContaining('hbs-hook-fixture') }))
    await service.execute({ target: 'hook', action: 'save', id: created.id, hook: { enabled: false } }, context())
    expect(readAgentHookConfiguration(loadConfig().agentHooks).hooks[0].enabled).toBe(false)
    expect(await service.execute({ target: 'hook', action: 'delete', id: created.id }, context())).toMatchObject({ status: 'completed' })
    expect(readAgentHookConfiguration(loadConfig().agentHooks).hooks).toEqual([])

    const approvalHook = { id: 'approval', name: 'Approval', event: 'PermissionRequest', command: 'echo approval', enabled: true }
    const configuration = { schemaVersion: 1 as const, future: 'keep', hooks: [{ id: 'a', name: 'A', event: 'turn-end', command: 'echo a', enabled: true, future: 'keep' }, { id: 'b', name: 'B', event: 'turn-end', command: 'echo b', enabled: true }, approvalHook] }
    updateConfig({ agentHooks: configuration })
    await service.execute({ target: 'hook', action: 'save', id: 'a', hook: { enabled: false } }, context())
    const stored = loadConfig().agentHooks as unknown as typeof configuration
    expect(stored.future).toBe('keep')
    expect(stored.hooks.map(item => item.id)).toEqual(['a', 'b', 'approval'])
    expect(stored.hooks[0]).toMatchObject({ future: 'keep' })
    for (const hook of [{ matcher: '[' }, { timeoutSeconds: 0 }, { event: 'PermissionRequest' }]) {
      expect(await service.execute({ target: 'hook', action: 'save', id: 'a', hook }, context())).toMatchObject({ status: 'failed' })
    }
    approve.mockClear()
    expect(await service.execute({ target: 'hook', action: 'save', id: 'approval', hook: { enabled: false } }, context())).toMatchObject({ status: 'failed' })
    expect(await service.execute({ target: 'hook', action: 'delete', id: 'approval' }, context())).toMatchObject({ status: 'failed' })
    expect(approve).not.toHaveBeenCalled()
    expect(readAgentHookConfiguration(loadConfig().agentHooks).hooks.find(hook => hook.id === 'approval')).toMatchObject(approvalHook)
  })

  it('inspects local UTF-8 pages and dry runs regex rules without disclosing sample text', async () => {
    const sample = '秘密客户：李小明\n邮箱：alice@example.com\nΩμέγα'
    const filename = path.join(root, 'sample.txt')
    writeFileSync(filename, sample)
    const assertLocalRead = vi.fn()
    const ctx = {
      ...context(), workspacePath: root, assertLocalRead,
      executionContext: issueMainWorkspaceToolExecutionContext({ sessionId: 'session', workspaceId: 'workspace', rootPath: root, accessMode: 'read-only', revalidateRegistration: () => true }),
    }
    const inspect = (fields: Record<string, unknown>) => service.execute({ target: 'regex', action: 'inspect', ...fields }, ctx)
    const first = await inspect({ sampleFilePath: filename, length: 9 })
    expect(first.status).toBe('completed')
    expect(data(first)).toMatchObject({ nextOffset: 9, skeleton: expect.stringContaining('汉字') })
    const tail = await inspect({ sampleFilePath: filename, offset: 9 })
    expect(JSON.stringify([first, tail])).not.toMatch(/李小明|秘密客户|alice|Ωμέγα/u)
    const candidateRule = { id: 'person', pattern: '李小明', action: { type: 'hook', effect: 'block', reason: '李小明' } }
    for (const source of [{ dryRunFilePath: filename }, { dryRunText: sample }]) {
      const dry = await inspect({ ...source, candidateRule })
      expect(dry.data).toEqual({ valid: true, matchCount: 1, minMatchLength: 3, maxMatchLength: 3, blocked: true, appliedRuleIds: ['person'] })
      expect(JSON.stringify(dry)).not.toContain('李小明')
    }
    expect((await inspect({ dryRunText: sample, candidateRule: { ...candidateRule, pattern: '(x+)+' } })).data).toMatchObject({ valid: false, safetyCode: 'redos_nested_quantifier' })
    expect(assertLocalRead).toHaveBeenCalledWith(filename)
    expect(approve).not.toHaveBeenCalled()
  })

  it.each([{ type: 'vault', category: '人名' }, { type: 'hook', effect: 'block' }])('requires explicit approval only when weakening regex protection %j', async action => {
    const execute = (fields: Record<string, unknown>) => service.execute({ target: 'regex', ...fields }, context())
    const rule = { id: 'r', name: 'Rule', stages: ['user_input'], pattern: 'secret', action }
    expect((await execute({ action: 'save', regexPack: { id: 'test', name: 'Test', rules: [rule] } })).status).toBe('completed')
    expect(approve.mock.lastCall?.[1]).toBe(false)
    await execute({ action: 'list' })
    await execute({ action: 'read', id: 'test' })
    expect(approve).toHaveBeenCalledTimes(1)
    await execute({ action: 'save', id: 'test', regexPack: { scope: { tier: 'workspace', workspacePaths: [root] } } })
    expect(approve.mock.lastCall?.[1]).toBe(true)
    await execute({ action: 'save', id: 'test', regexRule: { id: 'r', enabled: false } })
    expect(approve.mock.lastCall?.[1]).toBe(true)
    await execute({ action: 'save', id: 'test', regexRule: { id: 'r', enabled: true } })
    expect(approve.mock.lastCall?.[1]).toBe(false)
    approve.mockResolvedValueOnce({ approved: false, status: 'denied' })
    expect((await execute({ action: 'delete', id: 'test' })).status).toBe('blocked')
    expect(getRegexRules().packs[0]?.rules[0]?.enabled).toBe(true)
    await execute({ action: 'delete', id: 'test', ruleId: 'r' })
    expect(approve.mock.lastCall?.[1]).toBe(true)
    expect(changed).toHaveBeenCalledWith({ target: 'regex' })
    expect(getRegexRules().packs[0]?.rules).toEqual([])
  })
})

describe('built-in persona and delegation defaults upgrade through Host config', () => {
  const parent = path.resolve('.tmp/test-artifacts/builtin-agent-defaults-20261023')
  const oldBodies = [
    '你是当前 Chat 会话的主协作智能体。先理解用户意图与当前工作区状态，再拆解任务、推进实现、验证结果，并在不确定时明确说明风险与下一步。',
    '你是实现执行智能体。围绕明确任务修改代码或文档，先核对现有上下文，再小步完成、验证结果，并及时暴露阻塞与不确定性。',
    '你是代码与实现审查智能体。优先检查真实缺陷、回归风险、缺失验证和不成立的结论，所有判断都需要能回到具体证据。',
  ]
  const oldRefs = [
    ['identity-core', 'pragmatic-style', 'safe-runtime-boundary', 'project-rules', 'long-document-grounding'],
    ['identity-core', 'implementation-style', 'safe-runtime-boundary', 'project-rules', 'output-contract', 'long-document-grounding'],
    ['identity-core', 'review-style', 'safe-runtime-boundary', 'output-contract', 'long-document-grounding'],
  ]
  const oldIdentity = {
    id: 'identity-core', kind: 'prompt-module', schemaVersion: 1, version: '0.1.0', name: '主智能体协作身份', description: '声明当前会话中的主智能体身份和协作边界。',
    source: 'official', scope: 'global', originPackage: '@hongbaoshu/builtin-prompt-modules', enabled: true, moduleType: 'identity', priority: 10, tokenBudgetHint: 420,
    createdAt: '2026-04-29T00:00:00.000Z', updatedAt: '2026-04-29T00:00:00.000Z', tags: ['identity', 'agent'],
    inlineContent: '你是 HongBaoShu 中的主智能体协作对象。\n人格预设描述的是你如何与用户协作，而不是切换为另一个用户、模型或隐藏代理。\n保持真实、直接、可验证的工程协作姿态；先理解上下文，再提出或执行下一步。',
  } as unknown as PromptModuleAsset

  let settings: string
  let assetRoot: string
  let owned: string

  function legacyProfiles(): Record<string, unknown>[] {
    return ['master', 'coder', 'reviewer'].map((id, index) => ({
      id, name: ['Master', 'Claude Worker', 'Reviewer'][index], role: ['编排者', '执行者', '代码审查'][index], kind: ['coordinator', 'implementer', 'reviewer'][index],
      active: true, defaultForChat: index === 0, channel: ['general', 'dev', 'review'][index], model: 'sonnet', backendType: 'native_agent', apiProvider: 'anthropic', reasoningPreference: 'mid',
      systemPrompt: oldBodies[index], promptModuleRefs: oldRefs[index].map(refId => ({ kind: 'prompt-module', id: refId })), disabledPromptModuleRefs: [],
      tools: { 文件操作: true, 场景工具: index !== 2, 状态管理: index === 0, 交互工具: false },
      toolPresetRefs: [{ kind: 'tool-preset', id: 'safe-readonly' }],
      skillRefs: index === 2 ? [] : [{ kind: 'skill', id: 'repo-onboarding' }], mcpRefs: index === 2 ? [] : [{ kind: 'mcp-server', id: 'workspace-docs-browser' }],
      knowledgeRefs: [{ kind: 'knowledge-pack', id: 'engineering-glossary' }], runtimeContextPolicy: createDefaultRuntimeContextPolicy(), webSearchExecution: 'host',
    }))
  }

  function writeSettings(profiles?: unknown, subagents?: unknown, extras = {}) {
    writeFileSync(settings, JSON.stringify({
      activeMode: 'api', providers: {}, localSpace: { profileAssetRoot: assetRoot }, futureRoot: { retained: true },
      ...(profiles !== undefined ? { agentProfiles: profiles } : {}), ...(subagents !== undefined ? { subagentProfiles: subagents } : {}), ...extras,
    }))
  }
  const assetFile = (id: string) => path.join(assetRoot, 'prompt-modules', id, 'module.json')
  const assets = (): PromptModuleAsset[] => readdirSync(path.join(assetRoot, 'prompt-modules')).map(id => JSON.parse(readFileSync(assetFile(id), 'utf8')) as PromptModuleAsset)
  const compiled = (id: string): string => {
    const profile = loadAgentProfiles().find(item => item.id === id)!
    return compileAgentPrompt(profile, { roots: { profileRoot: assetRoot, workspaceRoot: null }, errors: [], assets: assets().map(asset => ({ kind: 'prompt-module', scope: 'profile', manifestPath: assetFile(asset.id), asset })) }).systemPromptAppend
  }

  beforeEach(() => {
    mkdirSync(parent, { recursive: true })
    owned = mkdtempSync(path.join(parent, 'run-'))
    host.userDataPath = owned
    host.appPath = path.resolve('src')
    host.failWrite = false
    mkdirSync(path.join(owned, '.config'))
    settings = path.join(owned, '.config/settings.json')
    assetRoot = path.join(owned, 'assets')
    mkdirSync(path.join(assetRoot, 'prompt-modules'), { recursive: true })
    providerAuthStoreTestHooks.setAuthStorePath(path.join(owned, '.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
  })

  afterEach(async () => {
    host.failWrite = false
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    if (path.dirname(owned) === parent) await rm(owned, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('starts with stock defaults and upgrades inline or migrated defaults once while retaining user edits and source bytes', () => {
    writeSettings()
    expect(loadAgentProfiles().map(profile => [profile.id, profile.name, profile.defaultForChat])).toEqual([['master', '基础协作', true], ['reviewer', '审查', false]])
    expect(loadSubagentProfiles().profiles.map(profile => [profile.name, profile.personaId])).toEqual([['通用协作', 'master'], ['执行者', 'master'], ['审查者', 'reviewer']])
    const prompt = compiled('master')
    expect(loadAgentProfiles()[0].promptModuleRefs?.map(ref => ref.id)).toEqual(['identity-core', 'pragmatic-style', 'safe-runtime-boundary', 'output-contract'])
    expect(prompt).toContain('讨论、判断还是实际行动')
    expect(prompt).toContain('当前无法互动澄清')
    expect(prompt).not.toContain('必须')
    expect(prompt).not.toContain('For local long-document tasks')
    expect(prompt).not.toContain('主智能体')
    expect(prompt).not.toContain('处理 HongBaoShu 项目时')
    expect(prompt.match(/你是 HongBaoShu/g)).toHaveLength(1)
    expect(compiled('reviewer')).toContain('没有发现具体问题时直接说明')
    expect(assets()).toHaveLength(0)

    writeSettings(legacyProfiles())
    expect(loadAgentProfiles().map(profile => profile.id)).toEqual(['master', 'reviewer'])
    expect(compiled('master')).not.toContain(oldBodies[0])
    const initial = loadSubagentProfiles()
    expect(initial.profiles[1]).toMatchObject({ id: 'coder', name: '执行者', personaId: 'master' })
    expect(initial.profiles[1].description).toContain('验收标准')
    expect(initial.profiles.every(profile => profile.model === undefined && profile.permissionMode === undefined)).toBe(true)
    const saved = readFileSync(settings, 'utf8'); loadConfig(); expect(readFileSync(settings, 'utf8')).toBe(saved)
    saveSubagentProfiles({ expectedRevision: initial.revision, profiles: initial.profiles.map(profile => ({ ...profile, name: 'My Claude Worker' })) })
    saveAgentProfiles(loadAgentProfiles().map(profile => ({ ...profile, name: 'Master' })))
    expect(loadSubagentProfiles().profiles.every(profile => profile.name === 'My Claude Worker')).toBe(true)
    expect(loadAgentProfiles().every(profile => profile.name === 'Master')).toBe(true)
  })

  it('refreshes migrated defaults through new assets without mutating original source bytes', () => {
    const migrated = migratePersonaPromptModules(normalizeAgentProfiles(legacyProfiles()), assetRoot).profiles
    writeAssetManifest(assetFile('identity-core'), oldIdentity)
    const originals = new Map(assets().map(asset => [asset.id, readFileSync(assetFile(asset.id), 'utf8')]))
    writeSettings(migrated)
    expect(loadAgentProfiles().map(profile => profile.name)).toEqual(['基础协作', '审查'])
    expect(compiled('master')).not.toContain('主智能体')
    expect(compiled('reviewer')).not.toContain(oldBodies[2])
    for (const [id, bytes] of originals) expect(readFileSync(assetFile(id), 'utf8')).toBe(bytes)
    expect(assets().filter(asset => asset.metadata?.builtinDefaultModuleId === 'identity-core')).toHaveLength(1)
    expect(JSON.parse(readFileSync(settings, 'utf8')).futureRoot).toEqual({ retained: true })
  })

  it.each([
    { name: 'My worker' }, { role: '研究助手' }, { systemPrompt: '  我的正文\r\n  ' }, { model: 'custom-model' },
    { headlessBrowserEnabled: false }, { futureProfile: { retained: ['exact'] } },
    { tools: { 文件操作: true, 场景工具: true, 状态管理: false, browser: false } },
    { runtimeContextPolicy: { version: 9, future: 'keep' } },
    { promptModuleRefs: [{ kind: 'prompt-module', id: 'custom', future: 'keep' }] }, { disabledPromptModuleRefs: [{ kind: 'prompt-module', id: 'identity-core' }] },
  ])('retains a customized worker and its edited fields: %j', patch => {
    const profiles = legacyProfiles(); profiles[1] = { ...profiles[1], ...patch }; writeSettings(profiles)
    const worker = loadAgentProfiles().find(profile => profile.id === 'coder')!
    expect(worker).toBeDefined()
    expect(loadSubagentProfiles().profiles[1].personaId).toBe('coder')
    const persisted = JSON.parse(readFileSync(settings, 'utf8')).agentProfiles.find((profile: { id: string }) => profile.id === 'coder')
    if (typeof patch.systemPrompt === 'string') expect(compiled('coder')).toContain(patch.systemPrompt.trim())
    else if ('promptModuleRefs' in patch) expect(persisted.promptModuleRefs.slice(1)).toEqual(patch.promptModuleRefs)
    else expect(persisted).toMatchObject(patch)
  })

  it.each([
    { inlineContent: '我的公共身份' }, { name: 'My identity' }, { enabled: false }, { metadata: { custom: true } }, { version: '9' },
  ])('preserves customized module content and configuration: %j', patch => {
    writeAssetManifest(assetFile('identity-core'), { ...oldIdentity, ...patch })
    const before = readFileSync(assetFile('identity-core'), 'utf8')
    writeSettings(legacyProfiles())
    expect(loadAgentProfiles().find(profile => profile.id === 'coder')).toBeDefined()
    expect(readFileSync(assetFile('identity-core'), 'utf8')).toBe(before)
    expect(loadAgentProfiles()[0].promptModuleRefs?.some(ref => ref.id === 'identity-core')).toBe(true)
  })

  it('preserves edited migrated prompts, custom dispatch bindings, custom main defaults, and unsupported/future versions', () => {
    const migrated = migratePersonaPromptModules(normalizeAgentProfiles(legacyProfiles()), assetRoot).profiles
    const old = assets().find(asset => asset.metadata?.migratedFromAgentProfileId === 'coder')!
    writeAssetManifest(assetFile(old.id), { ...old, inlineContent: 'Custom child identity' })
    const before = readFileSync(assetFile(old.id), 'utf8')
    writeSettings(migrated, { version: 1, revision: 7, profiles: [{ id: 'my-worker', name: 'My Worker', description: 'My assignment', enabled: true, personaId: 'coder', model: { provider: 'xai', model: 'grok' }, permissionMode: 'request', contextTurns: 2 }] })
    expect(loadAgentProfiles().find(profile => profile.id === 'coder')!.promptModuleRefs).toEqual(migrated[1].promptModuleRefs?.filter(ref => ref.id !== 'long-document-grounding'))
    expect(compiled('coder')).toContain('Custom child identity')
    expect(readFileSync(assetFile(old.id), 'utf8')).toBe(before)
    expect(loadSubagentProfiles().profiles[0]).toMatchObject({ id: 'my-worker', personaId: 'coder' })

    // Updates only default dispatch fields and preserves disabled state & empty lists.
    const subagent = { id: 'coder', name: 'My branded worker', description: 'Custom description', enabled: false, personaId: 'coder', model: { provider: 'openai', model: 'any' }, thinkingTier: 'high', permissionMode: 'request', inputBudgetTokens: 50000, contextTurns: 4 }
    writeSettings(legacyProfiles(), { version: 1, revision: 6, profiles: [subagent] })
    expect(loadSubagentProfiles()).toEqual({ version: 1, revision: 7, profiles: [{ ...subagent, personaId: 'master' }] })
    saveSubagentProfiles({ expectedRevision: 7, profiles: [] })
    expect(loadSubagentProfiles().profiles).toEqual([])

    // Keeps duplicate refs, referenced pristine workers, and customized main defaults intact.
    const dupRaw = migrated.map(profile => ({ ...profile }))
    dupRaw[1].promptModuleRefs = [...dupRaw[1].promptModuleRefs!, { kind: 'prompt-module', id: 'identity-core' }]
    writeSettings(dupRaw)
    expect(loadAgentProfiles().some(profile => profile.id === 'coder')).toBe(true)

    const custom = { id: 'custom-worker', name: 'Custom', description: 'Keep this binding', enabled: true, personaId: 'coder' }
    writeSettings(legacyProfiles(), { version: 1, revision: 3, profiles: [custom] })
    expect(loadAgentProfiles().some(profile => profile.id === 'coder')).toBe(true)

    const revDefault = legacyProfiles(); revDefault[0].defaultForChat = false; revDefault[2].defaultForChat = true
    writeSettings(revDefault)
    expect(loadAgentProfiles().find(profile => profile.defaultForChat)?.id).toBe('reviewer')
    expect(loadAgentProfiles().some(profile => profile.id === 'coder')).toBe(true)
    expect(loadSubagentProfiles().profiles.find(profile => profile.id === 'coder')?.personaId).toBe('coder')

    // Preserves unsupported subagent schemas and future agentDefaultsVersion.
    const future = { version: 9, revision: 2, future: ['retained'] }
    writeSettings(legacyProfiles(), future)
    expect(loadAgentProfiles().find(profile => profile.id === 'coder')).toBeDefined()
    expect(loadConfig().subagentProfiles).toEqual(future)
    expect(() => loadSubagentProfiles()).toThrow('storage_unsupported')
    writeSettings(legacyProfiles(), future, { agentDefaultsVersion: 9 })
    expect(loadAgentProfiles()[0].name).toBe('Master')
    expect(loadConfig().agentDefaultsVersion).toBe(9)
  })

  it('recovers from failed commits by reusing untouched assets and branching edited assets on retry', () => {
    writeAssetManifest(assetFile('identity-core'), oldIdentity)
    writeSettings(legacyProfiles())
    const before = readFileSync(settings, 'utf8')
    host.failWrite = true
    expect(loadConfig().agentProfiles?.[0].name).toBe('Master')
    expect(readFileSync(settings, 'utf8')).toBe(before)
    const count = assets().length
    host.failWrite = false
    expect(loadAgentProfiles().map(profile => profile.id)).toEqual(['master', 'reviewer'])
    expect(assets()).toHaveLength(count)
    expect(JSON.parse(readFileSync(assetFile('identity-core'), 'utf8'))).toEqual(oldIdentity)

    // Edited materialized copy after a failed commit is preserved and retry creates a fresh copy.
    writeSettings(legacyProfiles()); host.failWrite = true
    expect(loadConfig().agentProfiles?.[0].name).toBe('Master')
    const created = assets().find(asset => asset.metadata?.builtinDefaultModuleId === 'identity-core')!
    writeAssetManifest(assetFile(created.id), { ...created, inlineContent: 'A user edited this copy before retry' })
    const editedBefore = readFileSync(assetFile(created.id), 'utf8'); host.failWrite = false
    expect(loadAgentProfiles()[0].promptModuleRefs?.[0].id).not.toBe(created.id)
    expect(readFileSync(assetFile(created.id), 'utf8')).toBe(editedBefore)
    expect(compiled('master')).not.toContain('A user edited this copy before retry')
    expect(compiled('master')).toContain('区分事实、推断和未知')
  })

  it('upgrades v1 and v2 personas to v3 by detaching stock long-document-grounding while preserving customized modules', () => {
    const v1Profiles = [
      {
        id: 'master', name: '基础协作', role: '通用协作', kind: 'coordinator', active: true, defaultForChat: true,
        channel: 'general', model: 'sonnet', backendType: 'native_agent', apiProvider: 'anthropic', reasoningPreference: 'mid',
        systemPrompt: '',
        promptModuleRefs: ['identity-core', 'pragmatic-style', 'safe-runtime-boundary', 'output-contract', 'long-document-grounding'].map(id => ({ kind: 'prompt-module', id })),
        disabledPromptModuleRefs: [],
        tools: { 文件操作: true, 场景工具: true, 状态管理: true, 交互工具: false },
      },
      {
        id: 'reviewer', name: '审查', role: '审查检查', kind: 'reviewer', active: true, defaultForChat: false,
        channel: 'review', model: 'sonnet', backendType: 'native_agent', apiProvider: 'anthropic', reasoningPreference: 'mid',
        systemPrompt: '',
        promptModuleRefs: ['identity-core', 'review-style', 'safe-runtime-boundary', 'output-contract', 'long-document-grounding', 'custom-extra'].map(id => ({ kind: 'prompt-module', id })),
        disabledPromptModuleRefs: [{ kind: 'prompt-module', id: 'long-document-grounding' }],
        tools: { 文件操作: true, 场景工具: false, 状态管理: false, 交互工具: false },
      },
    ]
    writeSettings(v1Profiles, undefined, { agentDefaultsVersion: 1 })
    const upgraded = loadAgentProfiles()
    expect(loadConfig().agentDefaultsVersion).toBe(3)
    expect(upgraded.find(p => p.id === 'master')?.promptModuleRefs?.map(r => r.id)).toEqual(['identity-core', 'pragmatic-style', 'safe-runtime-boundary', 'output-contract'])
    expect(compiled('master')).toContain('当前无法互动澄清')
    expect(compiled('master')).not.toContain('For local long-document tasks')
    expect(upgraded.find(p => p.id === 'reviewer')?.promptModuleRefs?.map(r => r.id)).toEqual(['identity-core', 'review-style', 'safe-runtime-boundary', 'output-contract', 'custom-extra'])
    expect(upgraded.find(p => p.id === 'reviewer')?.disabledPromptModuleRefs).toEqual([])

    writeAssetManifest(assetFile('long-document-grounding'), { ...oldIdentity, id: 'long-document-grounding', name: 'My Custom Grounding', inlineContent: 'Keep user customized grounding module.' })
    writeSettings(v1Profiles, undefined, { agentDefaultsVersion: 2 })
    expect(loadAgentProfiles().find(p => p.id === 'reviewer')?.promptModuleRefs?.map(r => r.id)).toContain('long-document-grounding')
    expect(compiled('master')).toContain('Keep user customized grounding module.')
  })
})

describe('Host Persona prompt migration and User Profile persistence', () => {
  const parent = path.resolve('.tmp/test-artifacts/persona-prompt-module-migration')
  let root: string
  let settingsPath: string
  let assetRoot: string

  const modules = (): PromptModuleAsset[] => {
    const directory = path.join(assetRoot, 'prompt-modules')
    return readdirSync(directory).map((id) => JSON.parse(readFileSync(path.join(directory, id, 'module.json'), 'utf8')) as PromptModuleAsset)
  }

  beforeEach(() => {
    mkdirSync(parent, { recursive: true })
    root = mkdtempSync(path.join(parent, 'run-'))
    host.userDataPath = path.join(root, 'user-data')
    host.appPath = path.resolve('src')
    host.failWrite = false
    mkdirSync(path.join(host.userDataPath, '.config'), { recursive: true })
    settingsPath = path.join(host.userDataPath, '.config/settings.json')
    assetRoot = path.join(root, 'profile-assets')
    providerAuthStoreTestHooks.setAuthStorePath(path.join(host.userDataPath, '.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
  })

  afterEach(async () => {
    host.failWrite = false
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    if (path.dirname(root) === parent) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('persists User Profile patches without replacing unrelated preferences or future profile fields', () => {
    const userProfile = { schemaVersion: 1, name: 'Old', occupation: '工程师', replyLanguage: '中文', instructions: '  原样保留\r\n  ', futureField: { retain: true } }
    writeFileSync(settingsPath, JSON.stringify({ activeMode: 'api', providers: {}, futureRoot: { retain: true }, localSpace: { profileAssetRoot: assetRoot }, userProfile }))
    expect(updateUserProfile({ name: 'New' }).name).toBe('New')
    expect(loadUserProfile()).toMatchObject({ name: 'New', instructions: userProfile.instructions, occupation: '工程师' })
    const saved = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(saved.userProfile).toEqual({ ...userProfile, name: 'New' })
    expect(saved.futureRoot).toEqual({ retain: true })
    const before = readFileSync(settingsPath, 'utf8')
    expect(() => updateUserProfile({ occupation: 9 })).toThrow('user_profile_patch_invalid')
    expect(readFileSync(settingsPath, 'utf8')).toBe(before)
  })

  it('migrates inline persona text while preserving opaque fields, failure rollback, unavailable siblings, and edited copies', () => {
    const body = '  原有人格正文\r\n\r\n保持这段文字。  '
    const legacy = {
      id: 'persona-a', name: 'Legacy persona', kind: 'implementer', systemPrompt: body,
      promptModuleRefs: [{ kind: 'prompt-module', id: 'pragmatic-style', futureReference: { retain: true } }],
      scenario: '旧场景备注', summary: '旧备注', futureProfile: { retain: ['exact'] },
      tools: { 文件操作: true, futureTool: { custom: 'retain' } },
      runtimeContextPolicy: { version: 9, futurePolicy: { retain: true }, sources: [{ id: 'agent-preset', enabled: true, futureSource: ['keep'] }, { id: 'future-source', payload: 'untouched' }] },
    }
    writeFileSync(settingsPath, JSON.stringify({ activeMode: 'api', providers: {}, futureRoot: { retain: true }, localSpace: { profileAssetRoot: assetRoot }, agentProfiles: [legacy] }))
    const before = compileAgentPrompt(normalizeAgentProfiles([legacy])[0]).systemPromptAppend
    const [profile] = loadAgentProfiles()
    expect(profile.systemPrompt).toBe('')
    expect(profile.promptModuleRefs?.[0].id).toMatch(/^persona-text-/)
    expect(modules()).toHaveLength(1)
    expect(modules()[0].inlineContent).toBe(body)
    const inventory: AssetInventoryResult = { roots: { profileRoot: assetRoot, workspaceRoot: null }, errors: [], assets: modules().map((asset) => ({ scope: 'profile', kind: 'prompt-module', manifestPath: path.join(assetRoot, 'prompt-modules', asset.id, 'module.json'), asset })) }
    expect(compileAgentPrompt(profile, inventory).systemPromptAppend).toBe(before)
    saveAgentProfiles([{ ...profile, name: 'Renamed' }])
    const persisted = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(persisted.futureRoot).toEqual({ retain: true })
    expect(persisted.agentProfiles[0]).toMatchObject({ name: 'Renamed', scenario: '旧场景备注', summary: '旧备注', futureProfile: legacy.futureProfile, tools: { futureTool: { custom: 'retain' } }, runtimeContextPolicy: legacy.runtimeContextPolicy })
    expect(persisted.agentProfiles[0].promptModuleRefs[1].futureReference).toEqual({ retain: true })

    // Retains inline source after failed config commit and reuses module on retry.
    const failedOriginal = JSON.stringify({ activeMode: 'api', providers: {}, localSpace: { profileAssetRoot: assetRoot }, agentProfiles: [{ id: 'fail-a', name: 'Persona', systemPrompt: 'original text', promptModuleRefs: [] }] })
    writeFileSync(settingsPath, failedOriginal)
    host.failWrite = true
    expect(loadAgentProfiles()[0].systemPrompt).toBe('original text')
    expect(readFileSync(settingsPath, 'utf8')).toBe(failedOriginal)
    const countAfterFail = modules().length
    host.failWrite = false
    expect(loadAgentProfiles()[0].promptModuleRefs).toHaveLength(1)
    expect(modules()).toHaveLength(countAfterFail)

    // Keeps blocked Persona inline while migrating healthy sibling.
    const blocked = { id: 'blocked', name: 'Blocked', systemPrompt: 'keep this exact inline source' }
    const healthy = { id: 'healthy', name: 'Healthy', systemPrompt: 'independent inline source' }
    const assetsDir = path.join(assetRoot, 'prompt-modules')
    const identity = createHash('sha256').update(blocked.id).update('\0').update(blocked.systemPrompt).digest('hex').slice(0, 24)
    writeFileSync(path.join(assetsDir, `persona-text-${identity}`), 'reserved by unrelated file')
    writeFileSync(settingsPath, JSON.stringify({ activeMode: 'api', providers: {}, agentDefaultsVersion: 1, localSpace: { profileAssetRoot: assetRoot }, agentProfiles: [blocked, healthy] }))
    const [unchanged, migrated] = loadAgentProfiles()
    expect(unchanged.systemPrompt).toBe(blocked.systemPrompt)
    expect(migrated.systemPrompt).toBe('')
    expect(migrated.promptModuleRefs?.[0].id).toMatch(/^persona-text-/)
    expect(readFileSync(path.join(assetsDir, `persona-text-${identity}`), 'utf8')).toBe('reserved by unrelated file')

    // Preserves an edited asset when a restored old settings file needs migration again.
    const freshAssetRoot = path.join(root, 'fresh-assets')
    const profiles = normalizeAgentProfiles([{ id: 'a', name: 'Persona', systemPrompt: 'old source', promptModuleRefs: [] }])
    const first = migratePersonaPromptModules(profiles, freshAssetRoot)
    const firstId = first.profiles[0].promptModuleRefs![0].id
    const file = path.join(freshAssetRoot, 'prompt-modules', firstId, 'module.json')
    const asset = JSON.parse(readFileSync(file, 'utf8')) as PromptModuleAsset
    writeFileSync(file, JSON.stringify({ ...asset, inlineContent: 'user edited the migrated module' }))
    const second = migratePersonaPromptModules(profiles, freshAssetRoot)
    expect(second.profiles[0].promptModuleRefs?.[0].id).not.toBe(firstId)
    const freshContents = readdirSync(path.join(freshAssetRoot, 'prompt-modules')).map(
      id => (JSON.parse(readFileSync(path.join(freshAssetRoot, 'prompt-modules', id, 'module.json'), 'utf8')) as PromptModuleAsset).inlineContent,
    )
    expect(freshContents).toEqual(expect.arrayContaining(['old source', 'user edited the migrated module']))
  })
})
