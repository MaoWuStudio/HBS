// SPDX-License-Identifier: MPL-2.0
import { createHarnessCore, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import { HbsHarnessStorage } from '../persistence/database/hbs-harness-storage'
import { projectExternalPromptSegments, projectPromptSegment } from '../harness/prompts/effective-prompt-segments'
import { retainPromptReadback } from '../harness/prompts/prompt-readback'
import { readAgentContextPreview } from '../harness/context/agent-context-preview'
import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import { readChatAttachmentBytes, verifyChatStoredFile } from '../persistence/chat-stored-file'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { localizeInstalledExtension } from '@shared/extensions/extensionLocalization'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import { getExtensionManager } from './extension-manager-instance'
import { closeAllSessionMcpConnections } from '../tools/mcp/mcp-session-connections'
import { configureDefaultHostMcpTrustedRuntimeAuthority } from '../tools/mcp/mcp-trusted-runtime-authority'
import { installRuntimeLocaleGuardHostPorts } from '../harness/runtime-control/runtime-locale-guard'
import { bindExtensionAgentDispatch, extensionAgentStream, extensionAgentTurnContext } from './extension-agent-runtime'
import { closeDatabase, createSession, getDb, getMessages, getSessionMetadata } from '../persistence/database/app-database'
import { loadProductBootstrap, updateConfig } from '../config/config-store'
import { updateModelTuning } from '../config/model-tuning-settings'
import { previewDraftPromptContext } from '../harness/prompts/draft-prompt-context'
import { resolveRuntimeContextLedger } from '../harness/context/runtime-context-ledger'
import { readEffectivePromptSegments } from '@shared/runtime/runtimeContextLedgerCodec'
import { readPluginPromptModules } from '../assets/plugin-prompt-inventory'
import { readPromptModuleSource } from '../assets/prompt-module-source'
import { pluginPromptModuleId } from './extension-prompt-modules'
import { listRendererSessionIndex, listRendererSessionIndexByIds } from '../persistence/session-index-read-model'
import { resolveSessionRuntimeAssemblyForDispatch } from '../harness/agents/agent-runtime-assembly'
import { pluginMcpId } from './extension-mcp'

const state = vi.hoisted(() => ({ root: '', pick: vi.fn(), save: vi.fn(), confirm:vi.fn() }))
vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  dialog: { showMessageBox: state.confirm, showOpenDialog: state.pick, showSaveDialog: state.save },
  app: { isPackaged: false, getAppPath: () => process.cwd() },
}).electronMock)
vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => state.root }))
vi.mock('../tools/runtime-command/runtime-command-broker-client', async importOriginal => {
  const original = await importOriginal<typeof import('../tools/runtime-command/runtime-command-broker-client')>()
  return { ...original, createRuntimeCommandBrokerClient: () => original.createRuntimeCommandBrokerClient({ paths: original.createProductionRuntimeCommandBrokerPathResolver({
    isPackaged: false, moduleDir: path.join(process.cwd(), 'electron/services'), localAppData: state.root,
  }) }) }
})
const parent = path.resolve('.tmp/test-artifacts')
beforeEach(async () => {
  await fs.mkdir(parent, { recursive: true })
  state.root = await fs.mkdtemp(path.join(parent, 'advanced-'))
})
afterEach(async () => {
  await closeAllSessionMcpConnections()
  await closeDatabase()
  if (path.dirname(state.root) === parent) await fs.rm(state.root, { recursive: true, force: true, maxRetries: 5 })
})
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/jV8AAAAASUVORK5CYII='
const slot = { id: 'pane', label: 'Pane', contract: 'canvas.v1' }
const view = { id: 'original', title: 'Original', contract: slot.contract, kind: 'app-frame', entry: 'ui/page.html', targetSlot: 'canvas:pane' }
const requirements = [
  { capability: 'fileLeasesV1', access: 'read-write' },
  { capability: 'workspaceSlotsV1', access: 'read-write' },
  { capability: 'pluginServiceV1', access: 'read-write', server: 'local' },
  { capability: 'surfaceSlotsV1', access: 'read' }, { capability: 'viewportSnapshotV1', access: 'read-write' },
  { capability: 'agentRuntimeV1', access: 'read-write', scope: 'extension' },
]
async function makePackage(name: string, contributes: object, html = '<main>Pane</main>') {
  const root = path.join(state.root, name)
  await fs.mkdir(path.join(root, 'ui'), { recursive: true })
  await fs.writeFile(path.join(root, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name, version: '1', extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes } } }))
  await fs.writeFile(path.join(root, 'ui/page.html'), html)
  return root
}

it('projects one live scene into drafts, dispatch and ledger with owned service defaults and explicit overrides', async () => {
  const module = { id: 'setting', name: 'Setting', description: 'Story conventions', path: 'story.md' }
  const profile = { promptModules: ['setting', 'absent'], excludeBuiltinPromptModules: ['identity-core'], mcpServers: ['notes', 'foreign'] }
  const source = await makePackage('story', { promptModules: [module,
    { ...module, id: 'voice', modelMatchers: ['office::gpt*'] }, { ...module, id: 'opt-in', modelMatchers: ['gpt*'], defaultEnabled: false },
    { ...module, id: 'absent', path: 'missing.md' }, { ...module, id: 'binary', path: 'bad.md' }],
    sessionProfiles: [{ id: 'cast', name: 'Cast', promptModules: ['setting'], allowedMcpTools: ['read_state'], mcpServers: ['notes'],
      compaction: { mode: 'sliding_window', keepRecentTurns: 2, promptModule: 'setting' } }],
    workspaceSlots: [{ id: 'stage', name: 'Stage', sessionProfile: profile }, { id: 'cast-slot', name: 'Cast', sessionProfile: 'cast' }] })
  await fs.mkdir(path.join(source, 'locales'))
  await fs.writeFile(path.join(source, 'locales', 'zh-CN.json'), JSON.stringify({ 'sessionProfiles.cast.name': '角色组', 'sessionProfiles.cast.description': '分镜角色' }))
  const body = 'The setting belongs to this story.'
  await fs.writeFile(path.join(source, 'story.md'), body)
  await fs.writeFile(path.join(source, 'bad.md'), Buffer.from([0xff]))
  await fs.writeFile(path.join(source, 'mcp.json'), JSON.stringify({ mcpServers: { notes: { url: 'https://notes.invalid/mcp' } } }))
  const manager = getExtensionManager(), owner = await manager.installDirectory(source)
  expect(owner.diagnostics?.map(issue => [issue.component, issue.severity])).toEqual(expect.arrayContaining([
    ['promptModules:absent', 'warning'], ['promptModules:binary', 'warning'], ['workspaceSlots:stage.sessionProfile.mcpServers', 'warning']]))
  expect(owner.contributes.promptModules?.map(item => item.id)).toEqual(['setting', 'voice', 'opt-in'])
  expect(localizeInstalledExtension(owner, 'zh-CN').contributes.sessionProfiles).toMatchObject([{ id: 'cast', name: '角色组', description: '分镜角色' }])
  const selection = { extensionId: owner.id, slotId: 'stage' }
  const workspacePath = path.join(state.root, 'project')
  await fs.mkdir(workspacePath)
  const collection = { id: 'collection', name: 'Shared project', workspaceIds: ['root'], slots: ['builtin.chat', 'stage'] }
  updateConfig({ workspaces: [{ id: 'root', path: workspacePath, name: 'Project', branch: 'main' }],
    workspaceCollections: { schemaVersion: 1, collections: [collection] } })
  const route = { backendType: 'native_agent', apiProvider: 'office', model: 'gpt-5' }
  const { resolveAgentConfigurationRuntimeAssembly } = await import('../harness/agents/agent-runtime-assembly')
  const named = await resolveAgentConfigurationRuntimeAssembly(undefined, undefined, { ...route, extensionId: owner.id, slotId: 'cast-slot' })
  expect(named.assembly).toMatchObject({ scene: { slotId: 'cast-slot', sessionProfileId: 'cast' },
    mcpToolRestriction: { serverIds: [pluginMcpId(owner.id, 'notes')], allowedNames: [['read_state']] },
    compactionPrompt: { source: 'plugin-scene', instruction: body, mode: 'sliding_window', keepRecentTurns: 2 } })
  const id = pluginPromptModuleId(owner.id, 'setting'), voice = pluginPromptModuleId(owner.id, 'voice')
  const metadata = { preferredProjectPath: workspacePath, preferredWorkspaceCollectionId: collection.id, workspaceSlot: selection }
  const sqlChanges = () => getDb().prepare('SELECT total_changes()').pluck().get()
  const changesBeforePreview = sqlChanges()
  const preview = await previewDraftPromptContext({ ...selection, ...route, workspacePath })
  const segment = preview.effectivePromptSegments.find(part => part.id === id)
  expect(segment).toMatchObject({ category: 'scene-contract', placement: 'persona-system', cacheAffinity: 'persona',
    scene: { ...selection, extensionName: owner.name, packageId: owner.packageId }, content: `### Setting\n${body}` })
  expect(readEffectivePromptSegments(preview.effectivePromptSegments)).toEqual(preview.effectivePromptSegments)
  expect(preview.effectivePromptSegments.map(part => part.id)).toContain(voice)
  expect(preview.effectivePromptSegments.map(part => part.id)).not.toContain(pluginPromptModuleId(owner.id, 'opt-in'))
  expect(preview.effectivePromptSegments.map(part => part.id)).not.toContain('identity-core')
  expect((await previewDraftPromptContext({ ...route, ...selection })).effectivePromptSegments).toContainEqual(segment)
  expect((await previewDraftPromptContext({ ...route, workspacePath })).effectivePromptSegments.some(part => part.category === 'scene-contract')).toBe(false)
  expect((await previewDraftPromptContext({ ...route, ...selection, model: 'claude-4' })).effectivePromptSegments.map(part => part.id)).not.toContain(voice)
  expect(sqlChanges()).toBe(changesBeforePreview)
  expect(readPromptModuleSource({ id })).toMatchObject({ content: body, sourceKind: 'file', contentRef: 'story.md' })

  const sessionId = 'scene-session'
  createSession({ id: sessionId, title: 'Story', createdAt: 1, updatedAt: 1, metadata })
  const dispatch = (extra: Record<string, unknown> = {}) => resolveSessionRuntimeAssemblyForDispatch(sessionId,
    { metadata: { ...metadata, ...extra }, route, persistMetadata: false })
  const serviceId = pluginMcpId(owner.id, 'notes')
  expect(preview.scene).toMatchObject({ ...selection, selectedMcpServerIds: [serviceId] })
  const actual = await dispatch()
  expect(actual?.promptParts.sections).toContainEqual(expect.objectContaining({ id, content: segment!.content, scene: segment!.scene }))
  expect(actual?.selectedMcpServerIds).toContain(serviceId)
  expect(actual?.mcpServerAssets.map(server => server.id)).toContain(serviceId)
  expect(actual?.selectedMcpServerIds).not.toContain('foreign')
  const { writeHostAssetManifest } = await import('../assets/host-asset-inventory')
  const overrideRoot = path.join(state.root, 'assets')
  vi.stubEnv('HBS_PROFILE_ASSET_ROOT', overrideRoot)
  try {
    await writeHostAssetManifest({ asset: { id, name: 'Cast summary', kind: 'prompt-module', version: '1', schemaVersion: 1,
      source: 'local', scope: 'global', enabled: true, sceneMatchers: ['profile:story/cast'], inlineContent: 'Preserve cast decisions.' } }, () => null)
    const cast = await resolveAgentConfigurationRuntimeAssembly(undefined, undefined, { ...route, extensionId: owner.id, slotId: 'cast-slot' })
    expect(cast.assembly.compactionPrompt).toMatchObject({ promptModuleId: id, instruction: 'Preserve cast decisions.' })
  } finally { vi.unstubAllEnvs() }
  const ledger = resolveRuntimeContextLedger({ sessionId, detailLevel: 'prompt', ...route })
  expect(ledger.prompt.effectivePromptSegments).toContainEqual(expect.objectContaining({ id, category: 'scene-contract', scene: segment!.scene }))
  expect(ledger.prompt.effectivePromptSegments?.map(part => part.id)).toContain(voice)
  const override = await dispatch({ promptModuleOverrides: { 'identity-core': true, [id]: false }, serviceMcpExcludedServerIds: [serviceId] })
  expect(override?.promptParts.sections?.map(part => part.id)).toContain('identity-core')
  expect(override?.promptParts.sections?.map(part => part.id)).not.toContain(id)
  expect(override?.selectedMcpServerIds).not.toContain(serviceId)
  expect((await dispatch({ workspaceSlot: { ...selection, extensionId: 'other' } }))?.selectedMcpServerIds).not.toContain(serviceId)
  expect((await dispatch({ workspaceSlot: undefined }))?.selectedMcpServerIds).not.toContain(serviceId)

  updateConfig({ workspaceCollections: { schemaVersion: 1, collections: [{ ...collection, slots: ['builtin.chat'] }] } })
  expect((await dispatch())?.scene).toBeUndefined()
  updateConfig({ workspaceCollections: { schemaVersion: 1, collections: [{ ...collection, slots: ['stage'] }] } })
  expect((await dispatch({ workspaceSlot: undefined }))?.selectedMcpServerIds).toContain(serviceId)
  const { appearance } = loadProductBootstrap()
  updateConfig({ appearance: { ...appearance, customizationSafeMode: true } })
  expect(readPluginPromptModules().assets).toEqual([])
  expect((await dispatch())?.selectedMcpServerIds).not.toContain(serviceId)
  expect((await dispatch())?.promptParts.sections?.some(part => part.id === id || part.id === voice)).toBe(false)
  updateConfig({ appearance })
  await manager.setEnabled(owner.id, false)
  expect((await dispatch())?.selectedMcpServerIds).not.toContain(serviceId)
  expect(readPluginPromptModules().assets).toEqual([])
  await manager.setEnabled(owner.id, true)
  expect((await dispatch())?.selectedMcpServerIds).toContain(serviceId)
  await manager.uninstall(owner.id)
  expect((await dispatch())?.promptParts.sections?.some(part => part.id === id || part.id === voice)).toBe(false)
})

it('binds an unconstrained assistant app to the built-in workspace and excludes disabled apps from collaboration', async () => {
  const source = await makePackage('example.agenda', {sessionProfiles:[{id:'role',name:'Agenda'}],workspaceSlots:[{id:'projects',name:'Projects'}],
    apps:[{id:'assistant',title:'Agenda',hostSurface:'chat',sessionProfile:'role'},{id:'project',title:'Projects',hostSurface:'chat',sessionProfile:'role',workspaceSlot:'projects'}]})
  const manager = getExtensionManager()
  const installed = await manager.installDirectory(source)
  const {createMainOwnedSession} = await import('../persistence/main-owned-session-service')
  const {collaborationSessions} = await import('../harness/sessions/session-collaboration-service')
  const open = (appId:string) => createMainOwnedSession({title:appId,provisional:false,initialMetadata:{
    extensionAssistantApp:{extensionId:installed.id,packageId:installed.packageId,appId},
  }})
  vi.stubEnv('HBS_LOCAL_SPACE_ROOT',path.join(state.root,'local-space'))
  try {
    const session = open('assistant')
    expect(getSessionMetadata(session.id)?.preferredWorkspacePath).toBeTruthy()
    expect(getSessionMetadata(open('project').id)?.preferredWorkspacePath).toBeUndefined()
    expect(collaborationSessions().map(s=>s.id)).toContain(session.id)
    await manager.setEnabled(installed.id,false)
    expect(collaborationSessions().map(s=>s.id)).not.toContain(session.id)
  } finally { vi.unstubAllEnvs() }
})

it('assembles a hostSurface: chat assistant sessionProfile on unbound and bound conversations without losing native chat tools', async () => {
  const pkgRoot = path.join(state.root, 'clause-assistant')
  await fs.mkdir(pkgRoot, { recursive: true })
  await fs.writeFile(path.join(pkgRoot, 'rubric.md'), 'Classify risks into high, medium, and low.')
  await fs.writeFile(path.join(pkgRoot, 'mcp.json'), JSON.stringify({ mcpServers: { clauses: { url: 'https://clauses.invalid/mcp' } } }))
  await fs.writeFile(path.join(pkgRoot, 'plugin.json'), JSON.stringify({
    $schema: AGENT_PLUGIN_SCHEMA,
    name: 'example.clause-assistant',
    version: '1.0.0',
    extensions: {
      'com.hongbaoshu': {
        schemaVersion: 1,
        contributes: {
          promptModules: [{ id: 'rubric', name: 'Rubric', description: 'Clause rubric', path: 'rubric.md', activationScope: 'referenced' }],
          sessionProfiles: [{
            id: 'reviewer',
            name: 'Reviewer',
            promptModules: ['rubric'],
            excludeBuiltinPromptModules: ['implementation-style'],
            mcpServers: ['clauses'],
          }],
          apps: [{
            id: 'assistant',
            title: 'Clause Assistant',
            placement: 'workspace',
            hostSurface: 'chat',
            sessionProfile: 'reviewer',
          }],
          actions: [{
            id: 'open',
            label: 'Clause Assistant',
            placement: 'activity-bar',
            command: { type: 'open-app', appId: 'assistant' },
          }],
        },
      },
    },
  }))

  const manager = getExtensionManager()
  const owner = await manager.installDirectory(pkgRoot)
  expect(owner.diagnostics).toEqual([])
  const route = { backendType: 'native_agent' as const, apiProvider: 'office', model: 'gpt-5' }
  const moduleId = pluginPromptModuleId(owner.id, 'rubric')
  const serviceId = pluginMcpId(owner.id, 'clauses')

  const draftPreview = await previewDraftPromptContext({ ...route, extensionId: owner.id, appId: 'assistant' })
  expect(draftPreview.scene).toMatchObject({
    extensionId: owner.id,
    packageId: 'example.clause-assistant',
    sessionProfileId: 'reviewer',
    selectedMcpServerIds: [serviceId],
  })
  expect(draftPreview.effectivePromptSegments).toContainEqual(expect.objectContaining({
    id: moduleId,
    category: 'scene-contract',
    content: '### Rubric\nClassify risks into high, medium, and low.',
  }))
  expect(draftPreview.effectivePromptSegments.map((part) => part.id)).not.toContain('implementation-style')

  const sessionId = 'clause-assistant-unbound-session'
  const metadata = {
    extensionAssistantApp: {
      extensionId: owner.id,
      packageId: owner.packageId,
      appId: 'assistant',
    },
  }
  createSession({ id: sessionId, title: 'Clause review', createdAt: 1, updatedAt: 1, metadata })
  const assembled = await resolveSessionRuntimeAssemblyForDispatch(sessionId, { metadata, route, persistMetadata: false })
  expect(assembled?.extensionAgent).toBeUndefined()
  expect(assembled?.permittedTools).toContain('file_read')
  expect(assembled?.selectedMcpServerIds).toContain(serviceId)
  expect(assembled?.promptParts.sections).toContainEqual(expect.objectContaining({
    id: moduleId,
    scene: expect.objectContaining({ extensionId: owner.id, sessionProfileId: 'reviewer' }),
  }))

  await manager.setEnabled(owner.id, false)
  const disabledAssembly = await resolveSessionRuntimeAssemblyForDispatch(sessionId, { metadata, route, persistMetadata: false })
  expect(disabledAssembly?.scene).toBeUndefined()
  expect(disabledAssembly?.selectedMcpServerIds).not.toContain(serviceId)
})
async function canvas(withDrafts = false) {
  const source = await makePackage('canvas', { apps: [
    { id: 'canvas', title: 'Canvas', entry: view.entry, requirements: withDrafts ? [...requirements, { capability: 'mediaPreviewV1', access: 'read-write' },
      { capability: 'conversationDraftsV1', access: 'attach-references', scope: 'workbench' }] : requirements },
    { id: 'reader', title: 'Reader', entry: view.entry, requirements: [{ capability: 'pluginServiceV1', access: 'read' }, { capability: 'fileLeasesV1', access: 'read' }] },
    { id: 'plain', title: 'Plain', entry: view.entry },
  ], workspaceSlots: [{ id: 'canvas.project', name: 'Canvas' }], surfaceSlots: [slot], surfaceViews: [view],
    sessionProfiles: [{ id: 'director', name: 'Director', promptModules: ['stage'], defaultTags: ['actor:npc'], mcpServers: ['local'],
      allowedMcpTools: ['read'], compaction: { promptModule: 'stage' } }],
    promptModules: [{ id: 'stage', name: 'Stage', description: 'Stage rules', path: 'stage.md' }] })
  await fs.writeFile(path.join(source, 'stage.md'), 'Stage-only directions.')
  await fs.mkdir(path.join(source, 'runtime'))
  await fs.writeFile(path.join(source, 'mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'node', type: 'stdio', args: ['${PLUGIN_ROOT}/runtime/server.cjs'] } } }))
  await fs.writeFile(path.join(source, 'runtime/server.cjs'), `
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const r=JSON.parse(line); if(r.id===undefined)return;
      const result=r.method==='server/discover'?{supportedVersions:['2026-07-28'],capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:
        r.method==='tools/list'?{ttlMs:0,cacheScope:'private',tools:['read','write'].map(name=>({name,inputSchema:{type:'object'},annotations:{readOnlyHint:name==='read'}}))}:
        {content:[],structuredContent:{leases:r.params?._meta?.hbsFileLeases?.map(({leaseId,path,access})=>({leaseId,access,read:require('node:fs').readFileSync(path).toString('hex')})),slots:r.params?._meta?.hbsWorkspaceSlots,args:r.params?.arguments,_hbsEvents:[{topic:'changed',revision:1,payload:{value:2}}]}};
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{resultType:'complete',...result}})+'\\n');
    })`)
  const manager = getExtensionManager(), owner = await manager.installDirectory(source)
  expect(owner.diagnostics).toEqual([])
  const doc = await manager.readAppDocument(owner.id, 'canvas', withDrafts
    ? { workbench: { sessionId: null, workspaceId: null, workspacePath: null } } : {})
  return { manager, owner, doc, request: (raw: unknown) => manager.advancedRequest(owner.id, 'canvas', doc.url, raw) }
}
it('publishes only verified current document media and preserves the owned snapshot across replacement and revocation', async () => {
  const { manager, owner, doc, request } = await canvas(true)
  const data = Buffer.from('000000186674797069736f6d0000000069736f6d6d703431', 'hex')
  const revision = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  const stored = await request({ type: 'plugin-service:store-media', name: 'clip.mp4', mimeType: 'video/mp4', base64: data.toString('base64') }) as { url: string }
  const publish = { type: 'conversation-drafts:attach-media', name: 'Movie', byteLength: data.byteLength,
    revision: revision(data), url: new URL(stored.url, doc.url).href, destination: 'side' }
  const first = await request(publish) as { name: string; mimeType: string; storedFile: ChatStoredFile }
  expect(first).toMatchObject({ name: 'Movie.mp4', mimeType: 'video/mp4', storedFile: { mediaDelivery: 'video', sha256: revision(data) } })
  expect(JSON.stringify(first)).not.toContain(state.root)
  expect(await request(publish)).toEqual(first)
  expect(() => verifyChatStoredFile({ ...first.storedFile, mediaDelivery: 'audio' })).toThrow()
  for (const overrides of [{ url: stored.url }, { url: 'hbs-media://preview/token' }, { url: 'file:///tmp/movie.mp4' },
    { url: publish.url.replace(new URL(doc.url).hostname, 'other-document') }, { name: '../traversal' },
    { revision: undefined }, { revision: revision(Buffer.from('other')) }, { byteLength: 1 }]) {
    await expect(request({ ...publish, ...overrides })).rejects.toThrow()
  }
  const mount = (enabled: boolean) => updateConfig({
    workspaces: [{ id: 'root', path: state.root, name: 'Root', branch: '' }],
    workspaceCollections: { schemaVersion: 1, collections: enabled ? [{ id: 'p', name: 'Project', workspaceIds: ['root'], slots: ['canvas.project'] }] : [] },
  })
  mount(true)
  const file = path.join(state.root, 'audition.wav')
  const audio = Buffer.from('RIFF....WAVE0000')
  await fs.writeFile(file, audio)
  const url = await request({ type: 'workspace-slots:request', action: { type: 'resolve-asset-url', id: 'p', relativePath: 'audition.wav', slotId: 'canvas.project' } })
  const slot = { ...publish, url, name: 'Audition', byteLength: audio.length, revision: revision(audio) }
  const result = await request(slot) as { storedFile: ChatStoredFile }
  expect(result).toMatchObject({ name: 'Audition.wav', storedFile: { mediaDelivery: 'audio' } })
  const replaced = Buffer.from('RIFF....WAVE0001')
  await fs.writeFile(file, replaced)
  await expect(request(slot)).rejects.toThrow()
  const updated = { ...slot, revision: revision(replaced) }
  expect(await request(updated)).toMatchObject({ storedFile: { sha256: updated.revision } })
  mount(false)
  await expect(request(updated)).rejects.toThrow()
  manager.closeAppDocument(owner.id, 'canvas', doc.url)
  await expect(request(publish)).rejects.toThrow()
  await closeDatabase()
  expect(await readChatAttachmentBytes({ content: '', storedFile: result.storedFile })).toEqual(audio)
  expect(await readChatAttachmentBytes({ content: '', storedFile: first.storedFile })).toEqual(data)
})

it('uses a real package-scoped stdio service and revocable document media grants', async () => {
  configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
  installRuntimeLocaleGuardHostPorts()
  const { manager, owner, doc, request } = await canvas(true)
  const reader = await manager.readAppDocument(owner.id, 'reader'), plain = await manager.readAppDocument(owner.id, 'plain')
  const collection = { id: 'c', name: 'Project', workspaceIds: ['r'], slots: ['canvas.project'] }
  updateConfig({ workspaces: [{ id: 'r', name: 'Root', path: state.root, branch: '' }], workspaceCollections: { schemaVersion: 1, collections: [collection] } })
  const file = path.join(state.root, 'leased.mov')
  await fs.writeFile(file, Buffer.from('000000086d6f6f76','hex'))
  const [lease] = await manager.grantDroppedFileLeases(owner.id, 'canvas', doc.url, [file], () => {})
  expect(JSON.stringify(lease)).not.toContain(state.root)
  const attachment = await request({ type: 'conversation-drafts:attach-lease', leaseId: lease.leaseId, destination: 'side' })
  expect(attachment).toMatchObject({ name: 'leased.mov', mimeType: 'video/quicktime', storedFile: { byteLength: 8 } })
  expect(JSON.stringify(attachment)).not.toContain(state.root)
  await expect(request({ type: 'conversation-drafts:attach-lease', leaseId: 'unrelated' })).rejects.toThrow()
  const range = (url: string) => manager.readResource(new Request(url, {headers:{Range:'bytes=4-7'}}))
  const streamed = await range(lease.streamUrl)
  expect([streamed.status,streamed.headers.get('content-type'),await streamed.text()]).toEqual([206,'video/quicktime','moov'])
  expect((await range(lease.streamUrl.replace(/lease=.*/u, 'lease=invalid'))).status).toBe(404)
  await expect(manager.grantDroppedFileLeases(owner.id, 'plain', plain.url, [file], () => {})).rejects.toThrow()
  await expect(manager.grantDroppedFileLeases(owner.id, 'canvas', doc.url, [state.root], () => {})).rejects.toThrow()
  await request({type:'workspace-slots:request',action:{type:'import-file-lease',id:'c',leaseId:lease.leaseId,relativePath:'import.mov'}})
  expect(await fs.readFile(path.join(state.root,'import.mov'))).toEqual(await fs.readFile(file))
  await fs.writeFile(path.join(state.root,'import.mov'), 'edited')
  expect((await fs.readFile(file)).toString('hex')).toBe('000000086d6f6f76')
  state.pick.mockResolvedValue({canceled:false,filePaths:[file]})
  const readerRequest = (raw:unknown) => manager.advancedRequest(owner.id,'reader',reader.url,raw)
  const [selected] = await readerRequest({type:'file-leases:pick',multiSelections:true,filters:[{name:'Movie',extensions:['mov']}]}) as import('@hongbaoshu/frontend-api/plugin').HbsPluginFileLease[]
  expect(await readerRequest({type:'file-leases:list'})).toEqual([selected])
  expect((await range(selected.streamUrl.replace(new URL(reader.url).hostname,new URL(doc.url).hostname))).status).toBe(404)
  await expect(readerRequest({type:'file-leases:save-stream-begin',name:'file'})).rejects.toThrow('write')
  await readerRequest({type:'file-leases:revoke',leaseId:selected.leaseId})
  state.save.mockResolvedValue({canceled:false,filePath:path.join(state.root,'cancelled.mov')})
  const choosing = await request({type:'file-leases:save-stream-begin',name:'cancelled.mov'}) as {streamId:string}
  await request({type:'file-leases:save-stream-abort',...choosing})
  await expect(fs.stat(path.join(state.root,'cancelled.mov'))).rejects.toMatchObject({code:'ENOENT'})
  const begin = () => request({type:'file-leases:save-stream-begin',target:{id:'c',relativePath:'out.bin'}}) as Promise<{streamId:string}>
  const {streamId} = await begin()
  await request({type:'file-leases:save-stream-chunk',streamId,offset:0,bytes:new Uint8Array([1,2])})
  await request({type:'file-leases:save-stream-chunk',streamId,offset:2,bytes:new Uint8Array([3]).buffer})
  await request({type:'file-leases:save-stream-finish',streamId})
  expect(await fs.readFile(path.join(state.root,'out.bin'))).toEqual(Buffer.from([1,2,3]))
  const retry = await begin()
  await expect(request({type:'file-leases:save-stream-chunk',...retry,offset:9,bytes:new Uint8Array([4])})).rejects.toThrow()
  expect(await fs.readFile(path.join(state.root,'out.bin'))).toEqual(Buffer.from([1,2,3]))
  const spoof = { hbsWorkspaceSlots: 'forged', hbsFileLeases: 'forged' }
  await expect(request({ type: 'plugin-service:call', tool: 'read', args: { ...spoof, _meta: spoof }, _meta: spoof })).resolves.toMatchObject({
    structuredContent: { args: { _meta: {} }, leases:[{leaseId:lease.leaseId,read:'000000086d6f6f76',access:'read'}], slots: { slotIds: ['canvas.project'], projects: [{ id: 'c', roots: [await fs.realpath(state.root)] }] } },
  })
  await request({type:'file-leases:revoke',leaseId:lease.leaseId})
  expect((await range(lease.streamUrl)).status).toBe(404)
  for (const [mimeType, ext, hex] of [
    ['video/quicktime','mov','000000086d6f6f76'], ['video/x-matroska','mkv','1a45dfa3'], ['audio/mp4','m4a','0000000866747970'],
    ['audio/aac','aac','fff15080'], ['audio/flac','flac','664c6143'],
  ]) {
    const data = Buffer.from(hex,'hex')
    await expect(request({type:'plugin-service:store-media',name:'bad.'+ext,mimeType,base64:'AAAA'})).rejects.toThrow()
    const receipt = await request({type:'plugin-service:store-media',name:'clip.'+ext,mimeType,base64:data.toString('base64')}) as {url:string}
    const res = await manager.readResource(new Request(new URL(receipt.url,doc.url),{headers:{range:'bytes=0-2'}}))
    expect([res.status,res.headers.get('content-type'),Buffer.from(await res.arrayBuffer())]).toEqual([206,mimeType,data.subarray(0,3)])
  }
  const events = vi.fn()
  manager.onAdvancedChanged(events)
  await expect(manager.advancedRequest(owner.id, 'reader', reader.url, { type: 'plugin-service:call', tool: 'write' })).rejects.toThrow('write access')
  await expect(manager.advancedRequest(owner.id, 'reader', reader.url, { type: 'plugin-service:call', tool: 'read' })).resolves.toMatchObject({ structuredContent: expect.anything() })
  expect(events.mock.calls.map(call => call[0].documentUrl).sort()).toEqual([reader.url, doc.url].sort())
  expect(events.mock.calls[0][0].value).toEqual({ server: 'local', topic: 'changed', revision: 1, payload: { value: 2 } })
  await expect(request({ type: 'plugin-service:call', server: 'elsewhere', tool: 'read' })).rejects.toThrow()
  const media = await request({ type: 'plugin-service:store-media', name: 'pixel.png', mimeType: 'image/png', base64: png })
  expect(media).toMatchObject({ byteLength: Buffer.from(png, 'base64').length, mimeType: 'image/png' })
  if (!media || typeof media !== 'object' || !('url' in media) || typeof media.url !== 'string') throw new Error('Missing media receipt')
  const read = (url: string, resource: string) => manager.readResource(new Request(new URL(resource, url)))
  const response = await read(doc.url, media.url)
  expect(Buffer.from(await response.arrayBuffer()).toString('base64')).toBe(png)
  for (const resource of [media.url, '/ui/page.html']) {
    const response = await manager.readResource(new Request(new URL(resource, doc.url), { headers: { range: 'bytes=0-2' } }))
    expect([response.status, response.headers.get('accept-ranges'), response.headers.get('content-length')]).toEqual([206, 'bytes', '3'])
    expect((await response.arrayBuffer()).byteLength).toBe(3)
  }
  expect((await read(plain.url, media.url)).status).toBe(404)
  expect((await read(doc.url, '/__plugin-data/media/..%2fother.png')).status).toBe(404)
  expect((await read(doc.url, '/runtime/server.cjs')).status).toBe(404)
  const [closing] = await manager.grantDroppedFileLeases(owner.id,'canvas',doc.url,[file],()=>{})
  manager.closeAppDocument(owner.id, 'canvas', doc.url)
  expect((await range(closing.streamUrl)).status).toBe(404)
  expect((await read(doc.url, media.url)).status).toBe(404)
}, 30_000)
it('requires the document checkpoint array only for a Documents binding', async () => {
  const { decodeAppCloseResult } = await import('../../ipc/extensions/extension-close-result')
  const pending = [{ documentId: 'note', baseRevision: 'revision', markdown: 'edit' }]
  expect(decodeAppCloseResult({ settled: true }, false)).toEqual([])
  expect(decodeAppCloseResult({ pending }, true)).toEqual(pending)
  expect(() => decodeAppCloseResult({ settled: true }, true)).toThrow()
  expect(() => decodeAppCloseResult({ settled: true, pending: [{}] }, true)).toThrow()
  expect(() => decodeAppCloseResult({ pending }, false)).toThrow()
})

it('streams only live mounted project resources and protects repository metadata on every write path', async () => {
  const requirements = [{ capability: 'workspaceSlotsV1', access: 'read-write' }]
  const source = await makePackage('studio', { apps: [{ id: 'view', title: 'View', entry: view.entry, requirements, closeHandshake: true },
    { id: 'read', title: 'Read', entry: view.entry, requirements: [{ ...requirements[0], access: 'read' }] }],
    workspaceSlots: [{ id: 'studio.project', name: 'Project' }] })
  const manager = getExtensionManager(), owner = await manager.installDirectory(source)
  const doc = await manager.readAppDocument(owner.id, 'view'), read = await manager.readAppDocument(owner.id, 'read')
  const root = path.join(state.root, 'project')
  await fs.mkdir(root)
  const collection = { id: 'collection', name: 'Studio', workspaceIds: ['root'], slots: ['studio.project'] }
  const mount = (attached: boolean) => updateConfig({ workspaces: [{ id: 'root', path: root, name: 'Project', branch: '' }],
    workspaceCollections: { schemaVersion: 1, collections: attached ? [collection] : [] } })
  mount(true)
  const act = (type: string, relativePath: string, fields = {}, target = doc) => manager.advancedRequest(owner.id, target.appId, target.url, {
    type: 'workspace-slots:request', action: { type, id: collection.id, relativePath, ...fields },
  })
  await act('write-text', 'audio/clip.txt', { content: '012345', createParents: true })
  expect(await act('read-text', 'audio/clip.txt')).toBe('012345')
  expect(await act('list-dir', 'audio')).toEqual([{ name: 'clip.txt', kind: 'file' }])
  expect(await act('stat', 'audio/clip.txt')).toMatchObject({ size: 6 })
  await act('mkdir', 'empty')
  await act('delete-path', 'empty')
  await expect(act('write-text', 'file', { content: '' }, read)).rejects.toThrow()
  for (const name of ['../outside', '/absolute', 'D:foo', 'NUL.txt', 'a\0b', '.git/objects/a', '.hongbaoshu/state']) {
    await expect(act('write-text', name, { content: 'bad', createParents: true })).rejects.toThrow()
  }
  await fs.mkdir(path.join(root, '.hongbaoshu'))
  await fs.symlink(path.join(root, '.hongbaoshu'), path.join(root, 'alias'), 'junction')
  await expect(act('write-text', 'alias/data', { content: 'bad' })).rejects.toThrow()
  await fs.symlink(source, path.join(root, 'redirect'), 'junction')
  await expect(act('read-text', 'redirect/plugin.json')).rejects.toThrow()
  await fs.mkdir(path.join(root, 'nested/.git'), { recursive: true })
  await expect(act('delete-path', 'nested', { recursive: true })).rejects.toThrow()
  await expect(act('read-text', 'audio/clip.txt', { slotId: 'foreign' })).rejects.toThrow()
  const asset = String(await act('resolve-asset-url', 'audio/clip.txt'))
  const partial = await manager.readResource(new Request(asset, { headers: { Range: 'bytes=2-4' } }))
  expect([partial.status, partial.headers.get('content-range'), await partial.text()]).toEqual([206, 'bytes 2-4/6', '234'])
  const head = await manager.readResource(new Request(asset, { method: 'HEAD', headers: { Range: 'bytes=1-99' } }))
  expect([head.status, head.headers.get('content-length'), await head.text()]).toEqual([206, '5', ''])
  const beyond = await manager.readResource(new Request(asset, { headers: { Range: 'bytes=6-' } }))
  expect([beyond.status, beyond.headers.get('content-range')]).toEqual([416, 'bytes */6'])
  mount(false)
  expect((await manager.readResource(new Request(asset))).status).toBe(404)
  mount(true)
  expect((await manager.readResource(new Request(asset))).status).toBe(404)
  const renewed = String(await act('resolve-asset-url', 'audio/clip.txt'))
  expect(renewed).not.toBe(asset)
  const policy = (await manager.readResource(new Request(doc.url))).headers
  expect(policy.get('content-security-policy')).toContain("'wasm-unsafe-eval'")
  expect(policy.get('content-security-policy')).toContain('worker-src hbs-extension://' + new URL(doc.url).hostname + ' blob:')
  const generic = vi.fn(async () => ({ commit: vi.fn(), cancel: vi.fn() }))
  manager.setAppDocumentSettler(async () => { throw new Error('Unexpected documents binding') }, generic)
  await manager.settleAppDocument(doc.url)
  expect(generic).toHaveBeenCalledTimes(1)
  manager.closeAppDocument(owner.id, doc.appId, doc.url)
  expect((await manager.readResource(new Request(renewed))).status).toBe(404)
})

it('resolves only matching owned slots, sanitizes styles and revokes nested documents on either lifecycle', async () => {
  const { manager, owner, doc, request } = await canvas()
  const source = await makePackage('alternate', { surfaceViews: [{ ...view, id: 'alternate', replacesViewId: 'canvas:original' },
    { ...view, id: 'skin', kind: 'style-pack', entry: 'ui/skin.css' }, { ...view, id: 'wrong', contract: 'incompatible' }] })
  await fs.writeFile(path.join(source, 'ui/skin.css'), '@import "https://example.test/a"; .a{color:red;background:image-set("https://example.test/a")}')
  const contributor = await manager.installDirectory(source)
  const ref = contributor.id + ':alternate'
  const views = await request({ type: 'surface-slots:list', slotId: 'pane' })
  expect(views).toHaveLength(3)
  expect(views).toContainEqual(expect.objectContaining({ id: 'original', overriddenByViewRef: ref }))
  expect(await request({ type: 'surface-slots:resolve', viewRef: contributor.id + ':skin' })).toMatchObject({ css: expect.stringContaining('color:red') })
  expect(JSON.stringify(await request({ type: 'surface-slots:resolve', viewRef: contributor.id + ':skin' }))).not.toContain('example.test')
  const childUrl = async (parentUrl: string) => {
    const child = await manager.advancedRequest(owner.id, 'canvas', parentUrl, { type: 'surface-slots:resolve', viewRef: ref })
    if (!child || typeof child !== 'object' || !('documentUrl' in child) || typeof child.documentUrl !== 'string') throw new Error('Missing child')
    return new Request(child.documentUrl)
  }
  const first = await childUrl(doc.url)
  expect(await (await manager.readResource(first)).text()).toContain('Pane')
  manager.closeAppDocument(owner.id, 'canvas', doc.url)
  expect((await manager.readResource(first)).status).toBe(404)
  const next = await childUrl((await manager.readAppDocument(owner.id, 'canvas')).url)
  await manager.setEnabled(contributor.id, false)
  expect((await manager.readResource(next)).status).toBe(404)
})
it('registers an independent surface, filters shortcuts and enforces private skills and MCP through actual session assembly', async () => {
  const { readCapabilitySettings, saveCapabilitySettings } = await import('../workspace/capability-catalog')
  const { resolveSessionCapabilityPolicy } = await import('../harness/agents/workspace-session-profile')
  const { loadConfig } = await import('../config/config-store')
  const source = await makePackage('private-shop', {
    apps: [{ id: 'shop', title: 'Shop', entry: view.entry, requirements: [{ capability: 'agentRuntimeV1', access: 'read-write', scope: 'extension' }] }],
    agentSurfaces: [{ id: 'shop', skillSlots: ['shop.composer'] }],
    skillSlots: [{ id: 'shop.composer', name: 'Input', kind: 'ui' }],
    skillPresentation: { audit: { displayName: 'Audit', slots: ['shop.composer'] } },
    capabilityManagement: [
      { kind: 'skill', id: 'audit', availability: 'plugin', management: 'plugin', presentation: 'plugin', settingsApp: 'shop' },
      { kind: 'mcp', id: 'notes', availability: 'plugin' },
    ],
  })
  await fs.mkdir(path.join(source, 'skills/audit'), { recursive: true })
  await fs.writeFile(path.join(source, 'skills/audit/SKILL.md'), '---\nname: audit\ndescription: Audit orders\n---\nPrivate audit body')
  await fs.writeFile(path.join(source, 'mcp.json'), JSON.stringify({ mcpServers: { notes: { url: 'https://notes.invalid/mcp' } } }))
  const manager = getExtensionManager(), owner = await manager.installDirectory(source)
  const doc = await manager.readAppDocument(owner.id, 'shop')
  const request = (slotId: string) => manager.advancedRequest(owner.id, 'shop', doc.url, { type: 'agent-runtime:list-shortcuts', slotId })
  const memory = (request: unknown) => manager.advancedRequest(owner.id,'shop',doc.url,{ type:'agent-runtime:memory', request })
  await expect(memory({ action:'save', entry:{ id:'shop',topic:'order',text:'local note' },subject:'user' }))
    .resolves.toMatchObject({ saved:{ id:'shop', version:1, shared:false } })
  await expect(memory({ action:'assemble' })).resolves.toMatchObject({ text:expect.stringContaining('local note') })
  await expect(memory({ action:'share',recipient:'user' })).rejects.toThrow()
  const prepare = { action:'dream_prepare', evidence:[{ id:'order',revision:'1',text:'Send invoices on Friday',at:1 }] }
  const pending = await memory(prepare) as { snapshot:string;prompt:string }
  const seq = JSON.parse(pending.prompt.split('\n').at(-1)!).turns[0].seq as number
  const commit = { action:'dream_commit',snapshot:pending.snapshot,result:{save:[
    { kind:'fact',id:'billing',topic:'orders',text:'Friday invoices',refs:[seq] },
  ],prune:[]} }
  await memory({action:'save',entry:{ id:'shop',topic:'order',text:'manual correction' }})
  await expect(memory(commit)).rejects.toThrow('snapshot changed')
  commit.snapshot = (await memory(prepare) as {snapshot:string}).snapshot
  await expect(memory(commit)).resolves.toEqual({committed:true,changes:1,skipped:[]})
  await expect(memory(commit)).rejects.toThrow('expired')
  await expect(memory(prepare)).resolves.toEqual({pending:false})
  await expect(memory({action:'search',query:'invoices'})).resolves.toMatchObject({items:[{id:'billing'}]})
  const surface = 'app:private-shop:shop', id = 'extension:private-shop:audit'
  expect(readCapabilitySettings().surfaces).toContainEqual(expect.objectContaining({ id: surface, independent: true, skillSlots: ['shop.composer'] }))
  const foreign = resolveSessionCapabilityPolicy(loadConfig(), {}, null, 'chat')
  expect(foreign?.skills[id]).toBe('off')
  expect(foreign?.mcpDisabled).toHaveLength(1)
  expect(await request('shop.composer')).toEqual([{ id: 'audit', name: 'Audit' }])
  await expect(request('chat.composer')).rejects.toThrow('Unknown skill shortcut')
  const edit = { kind: 'skill', ids: [id], rules: [] }
  saveCapabilitySettings({ ...edit, surfaceIds: ['chat'] })
  expect(await request('shop.composer')).toEqual([])
  expect(resolveSessionCapabilityPolicy(loadConfig(), {}, null, 'chat')?.skills[id]).toBe('off')
  saveCapabilitySettings({ ...edit, surfaceIds: [surface] })
  const run = vi.fn(async (_sessionId: string) => 'ok')
  bindExtensionAgentDispatch(run, async () => {})
  await manager.advancedRequest(owner.id, 'shop', doc.url, { type: 'agent-runtime:run-turn', request: {
    sessionKey: 'orders', roleInstructions: 'Audit.', inputText: 'Review.', skills: ['audit'] } })
  await vi.waitFor(() => expect(run).toHaveBeenCalled())
  const sessionId = run.mock.calls[0][0]
  expect(getSessionMetadata(sessionId)?.extensionAgentAppId).toBe('shop')
  expect((await resolveSessionRuntimeAssemblyForDispatch(sessionId))?.promptParts.skills.content).toContain('Private audit body')
  saveCapabilitySettings({ ...edit, surfaceIds: [] })
  expect((await resolveSessionRuntimeAssemblyForDispatch(sessionId))?.promptParts.skills.content).not.toContain('Private audit body')
})

it('persists a hidden session and restricts actual assembly to selected services of the owning installation', async () => {
  const { owner, request, manager } = await canvas()
  const run = vi.fn(async (id: string, turnId: string, _request: unknown, _attachments: unknown) => { extensionAgentStream(id, turnId, { delta: 'ok' }); return 'ok' })
  bindExtensionAgentDispatch(run, async () => {})
  const image = await request({ type: 'plugin-service:store-media', name: 'pixel.png', mimeType: 'image/png', base64: png })
  if (!image || typeof image !== 'object' || !('fileName' in image)) throw new Error('Expected private media receipt.')
  const turn = { sessionKey: 'private:1', roleInstructions: 'Describe shapes.', inputText: 'Observe.', mediaFiles: [image.fileName] }
  const events = vi.fn()
  manager.onAdvancedChanged(events)
  await request({ type: 'agent-runtime:run-turn', request: turn })
  await vi.waitFor(() => expect(events.mock.calls.at(-1)?.[0].value.type).toBe('turn_completed'))
  const id = run.mock.calls[0][0], metadata = getSessionMetadata(id)
  expect(run.mock.calls[0][3]).toEqual([{ type: 'image', mimeType: 'image/png', name: image.fileName, content: png }])
  expect(metadata?.extensionRoleInstructions).toBe(turn.roleInstructions)
  expect(listRendererSessionIndexByIds([id])).toEqual([])
  expect(listRendererSessionIndex().some(row => row.id === id)).toBe(false)
  const assembly = await resolveSessionRuntimeAssemblyForDispatch(id)
  expect(assembly).toMatchObject({ extensionAgent: true, permittedTools: [], selectedMcpServerIds: [pluginMcpId(owner.id, 'local')], systemPromptAppend: turn.roleInstructions })
  expect(assembly?.mcpServerAssets.map(asset => asset.id)).toEqual([pluginMcpId(owner.id, 'local')])
  await expect(request({ type: 'agent-runtime:run-turn', request: { ...turn, promptModules: ['another:stage'] } })).rejects.toThrow('foreign prompt')
  updateModelTuning({ rules: [{ id: 'studio', modelMatchers: ['office::gpt-5'], customInstructions: 'Studio voice.', samplingParameters: { topP: 0.7 } }] })
  await request({ type: 'agent-runtime:run-turn', request: { ...turn, promptModules: ['stage'] } })
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
  const route = { backendType: 'native_agent', apiProvider: 'office', model: 'gpt-5' }
  const withRules = await resolveSessionRuntimeAssemblyForDispatch(id, { route })
  expect(withRules).toMatchObject({ modelTuning: { family: 'gpt', content: expect.stringContaining('Studio voice.') }, samplingParameters: { topP: 0.7 },
    permittedTools: [], promptParts: { sections: [expect.objectContaining({ content: turn.roleInstructions }),
      expect.objectContaining({ id: pluginPromptModuleId(owner.id, 'stage'), content: '### Stage\nStage-only directions.' })] } })
  await expect(request({ type: 'agent-runtime:run-turn', request: { ...turn, mcpServers: ['another'] } })).rejects.toThrow()
  await expect(request({ type: 'agent-runtime:run-turn', request: { ...turn, fresh:true } })).rejects.toThrow('history')
  await expect(request({ type: 'agent-runtime:delete-session', sessionKey: '../bad' })).rejects.toThrow()
  const foreign=await manager.installDirectory(await makePackage('second-owner',{apps:[{id:'canvas',title:'Second',entry:view.entry,requirements}]}))
  const foreignDoc=await manager.readAppDocument(foreign.id,'canvas')
  const foreignRequest=(type:string)=>manager.advancedRequest(foreign.id,'canvas',foreignDoc.url,{type,sessionId:id})
  expect(await foreignRequest('agent-runtime:list-sessions')).toEqual({items:[]})
  await expect(foreignRequest('agent-runtime:delete-session')).rejects.toThrow()
  await request({type:'agent-runtime:archive-session',sessionId:id})
  expect(await request({type:'agent-runtime:list-sessions',state:'archived'})).toMatchObject({items:[{sessionId:id,state:'archived'}]})
  await request({type:'agent-runtime:trash-session',sessionKey:turn.sessionKey})
  expect(await request({type:'agent-runtime:list-sessions',state:'trashed'})).toMatchObject({items:[{sessionId:id,state:'trashed'}]})
  await request({type:'agent-runtime:restore-session',sessionId:id})
  expect(await request({type:'agent-runtime:list-sessions',state:'active'})).toEqual({items:[]})
  await request({type:'agent-runtime:unarchive-session',sessionId:id})
  await expect(request({type:'agent-runtime:delete-session',sessionId:'foreign'})).rejects.toThrow()
  await request({ type: 'agent-runtime:delete-session', sessionId: id })
  expect(getSessionMetadata(id)).toBeNull()
  await request({ type: 'agent-runtime:run-turn', request: { sessionKey: turn.sessionKey, inputText: turn.inputText, promptModules: ['stage'] } })
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3))
  const retained = run.mock.calls[2][0]
  expect((await resolveSessionRuntimeAssemblyForDispatch(retained, { route }))?.promptParts.sections?.map(part => part.id)).toEqual([pluginPromptModuleId(owner.id, 'stage')])
  await manager.uninstall(owner.id, { keepData: true, assertCurrent() {} })
  expect(getSessionMetadata(retained)?.extensionSessionKey).toBe(turn.sessionKey)
  await manager.clearData(owner.id)
  expect(getSessionMetadata(retained)).toBeNull()
})
it('runs named private turns with scoped grants, replaces transient blocks in SQLite readback and preserves original messages', async () => {
  const { owner, manager, request } = await canvas()
  const events = vi.fn()
  manager.onAdvancedChanged(events)
  const route = { backendType: 'native_agent', apiProvider: 'office', model: 'gpt-5' }
  const observed: HarnessModelRequest[] = []
  const store = new HbsHarnessStorage({ resolveDatabase: getDb })
  const core = createHarnessCore({ storage: store, model: { async *stream(sample) {
    observed.push(sample)
    yield { type: 'text_delta', delta: 'Answer' }
    yield { type: 'done', finishReason: 'stop' }
  } } })
  let sessionId = ''
  bindExtensionAgentDispatch(async (id, turnId, turn) => {
    sessionId = id
    const assembly = await resolveSessionRuntimeAssemblyForDispatch(id, { route })
    expect(assembly?.compactionPrompt).toMatchObject({ source: 'plugin-scene', mode: 'host_summary', instruction: 'Stage-only directions.' })
    expect(assembly?.mcpToolRestriction?.allowedNames).toContainEqual(['read'])
    const systemPrompt = assembly!.promptParts.persona
    for await (const event of core.runTurn({ sessionId: id, turnId, systemPrompt, context: extensionAgentTurnContext(id, turnId),
      message: [{ type: 'text', text: turn.inputText }] })) {
      if (event.type === 'turn_failed') throw new Error(event.message)
    }
    const sample = observed.at(-1)!
    retainPromptReadback(id, turnId, systemPrompt, { route, effectivePromptSegments: [
      ...assembly!.promptParts.sections!.map(part => projectPromptSegment(part, 'persona-system', 'codex')),
      ...projectExternalPromptSegments(sample.context, 'codex'),
    ] })
    return 'Answer'
  }, async () => {})
  const base = { sessionKey: 'actor', sessionProfileId: 'director', inputText: 'Continue.', tags: ['actor:npc', 'scene:1'], allowedMcpTools: [] }
  await expect(request({ type: 'agent-runtime:run-turn', request: { ...base, sessionProfileId: 'foreign' } })).rejects.toThrow('foreign')
  await expect(request({ type: 'agent-runtime:run-turn', request: { ...base, tags: [''] } })).rejects.toThrow('tags')
  await expect(request({ type: 'agent-runtime:run-turn', request: { ...base, contextBlocks: [{ id: 'state', title: 'State', content: 'X', placement: 'persona-system' }] } })).rejects.toThrow('context block')
  const blocks = [{ id: 'state', title: 'State', content: 'Transient A' }, { id: 'focus', title: 'Focus', content: 'Transient B', placement: 'runtime-context' }]
  const replacement = [{ id: 'state', title: 'State', content: 'Transient C', placement: 'user-turn-tail' }]
  for (const [index, contextBlocks] of [blocks, replacement, undefined].entries()) {
    const receipt = await request({ type: 'agent-runtime:run-turn', request: { ...base, ...(contextBlocks && { contextBlocks }) } }) as { turnId: string }
    await vi.waitFor(() => expect(events.mock.calls.map(call => call[0].value)).toContainEqual(expect.objectContaining({ type: 'turn_completed', turnId: receipt.turnId })))
    const ledger = resolveRuntimeContextLedger({ sessionId, detailLevel: 'prompt', ...route })
    expect(ledger.prompt.segmentBasis).toBe('sampled')
    const parts = ledger.prompt.effectivePromptSegments?.filter(part => part.category === 'plugin-context')
    if (contextBlocks) {
      expect(parts).toMatchObject(contextBlocks.map(block => ({ ...block, placement: block.placement ?? 'user-turn-tail',
        scene: { extensionId: owner.id, sessionProfileId: 'director' }, estimatedTokens: expect.any(Number) })))
      expect(ledger.contextPolicy.compactionPrompt?.source).toBe('plugin-scene')
      expect(getSessionMetadata(sessionId)).toMatchObject({ extensionSessionTags: ['actor:npc', 'scene:1'], extensionAllowedMcpTools: [] })
    } else expect(parts).toEqual([])
    expect(observed.at(-1)!.systemPrompt).not.toContain('Transient')
    expect(JSON.stringify(observed.at(-1)!.messages)).not.toContain('Transient')
    expect(getMessages(sessionId).map(message => message.content)).toEqual(Array.from({ length: index + 1 }, () => ['Continue.', 'Answer']).flat())
  }
  const persona = (await previewDraftPromptContext({ ...route })).effectivePromptSegments
  expect(persona.some(part => part.id === pluginPromptModuleId(owner.id, 'stage'))).toBe(false)
  const profileId = (await resolveSessionRuntimeAssemblyForDispatch(sessionId))?.promptAssemblySnapshot!.profileId
  const preview = await readAgentContextPreview({ profileId, extensionId: owner.id, sessionProfileId: 'director' })
  expect(preview.auxiliary?.compaction).toMatchObject({ source: 'plugin-scene', instruction: 'Stage-only directions.' })
  expect(preview.persona.content).toContain('Stage-only directions.')
})

it('keeps an admitted turn alive when its caller closes and stops it on installation revocation', async () => {
  const { owner, doc, manager, request } = await canvas()
  const observer = await manager.readAppDocument(owner.id, 'canvas', { instanceId: 'observer' })
  let finish!: (text: string) => void
  const stop = vi.fn(async () => { finish('cancelled') })
  const run = vi.fn(async () => new Promise<string>(resolve => { finish = resolve }))
  bindExtensionAgentDispatch(run, stop)
  const events = vi.fn()
  manager.onAdvancedChanged(events)
  const turn = { sessionKey: 'long', roleInstructions: 'Observe.', inputText: 'Start.' }
  const first = await request({ type: 'agent-runtime:run-turn', request: turn }) as { turnId: string }
  manager.closeAppDocument(owner.id, 'canvas', doc.url)
  expect(stop).not.toHaveBeenCalled()
  finish('complete')
  await vi.waitFor(() => expect(events).toHaveBeenCalledWith(expect.objectContaining({ documentUrl: observer.url, value: expect.objectContaining({ type: 'turn_completed', text: 'complete' }) })))
  await manager.advancedRequest(owner.id, 'canvas', observer.url, { type: 'agent-runtime:run-turn', request: turn })
  await manager.advancedRequest(owner.id, 'canvas', observer.url, { type: 'agent-runtime:abort-turn', sessionKey: turn.sessionKey, turnId: first.turnId })
  expect(stop).not.toHaveBeenCalled()
  await manager.setEnabled(owner.id, false)
  expect(stop).toHaveBeenCalledTimes(1)
})
it.each(['collab', 'autonomous', 'bare'] as const)('projects the %s envelope and owned skills through the same slot, private-turn and preview compiler', async mode => {
  const profile = { id: 'role', name: 'Role', promptModules: ['scene'], skills: ['local'], envelopeMode: mode,
    builtinTools: { mode: 'allowlist', tools: ['nonexistent'] }, inheritUserPreset: 'sampling-only' }
  const source = await makePackage('envelopes', { sessionProfiles: [profile, { ...profile, id: 'broken', envelopeMode: 'bogus' }],
    apps: [{ id: 'app', title: 'App', entry: view.entry, requirements: [{ capability: 'agentRuntimeV1', access: 'read-write', scope: 'extension' }] }],
    workspaceSlots: [{ id: 'project', name: 'Project', sessionProfile: 'role' }],
    promptModules: [{ id: 'scene', name: 'Scene', description: 'Role', path: 'scene.md' }] })
  await fs.writeFile(path.join(source, 'scene.md'), 'Scene body.')
  await fs.mkdir(path.join(source, 'skills/local'), { recursive: true })
  await fs.writeFile(path.join(source, 'skills/local/SKILL.md'), '---\nname: local\ndescription: Local skill\n---\nMounted skill body.')
  const manager = getExtensionManager(), owner = await manager.installDirectory(source)
  expect(owner.diagnostics?.some(issue => issue.component === 'sessionProfiles:broken')).toBe(true)
  const selection = { extensionId: owner.id, slotId: 'project' }
  const route = { backendType: 'native_agent', apiProvider: 'office', model: 'gpt-5' }
  const draft = await previewDraftPromptContext({ ...route, ...selection })
  const moduleId = pluginPromptModuleId(owner.id, 'scene')
  expect(draft.effectivePromptSegments.map(part => part.id)).toContain(moduleId)
  const ids = draft.effectivePromptSegments.map(p => p.id)
  expect(ids.includes('narration-guidance')).toBe(mode === 'collab')
  expect(ids).not.toContain('agent-preset-header')
  expect(ids.includes('context-scope')).toBe(mode !== 'bare')
  if (mode === 'bare') expect(ids.sort()).toEqual([moduleId, 'skills-catalog'].sort())
  const { assembly } = await (await import('../harness/agents/agent-runtime-assembly')).resolveAgentConfigurationRuntimeAssembly(undefined, null, { ...route, ...selection })
  expect(assembly.permittedTools).toEqual([])
  const configPreview = await readAgentContextPreview({ profileId: assembly.promptAssemblySnapshot!.profileId, ...selection })
  expect(configPreview.tools).toEqual([])
  expect(configPreview.skills.content).toContain('Mounted skill body.')
  expect(configPreview.skills.mode).toBe('instructions')
  expect(configPreview.skills.entries?.[0]?.content).toBe(configPreview.skills.content)
  expect(configPreview.skills.entries?.[0]?.estimatedTokens).toBe(configPreview.stats.skillTokens)
  expect(configPreview.sources.plugins.find(plugin => plugin.id === owner.id)?.skillItems?.[0]?.estimatedTokens)
    .toBe(configPreview.stats.skillTokens)
  expect(configPreview.persona.content).toContain('Scene body.')
  const doc = await manager.readAppDocument(owner.id, 'app')
  const privateTurn = (extra: object) => manager.advancedRequest(owner.id, 'app', doc.url, { type: 'agent-runtime:run-turn', request: {
    sessionKey: 'a', inputText: 'Go', sessionProfileId: 'role', ...extra } })
  let observed = ''
  bindExtensionAgentDispatch(async (id) => {
    const result = await resolveSessionRuntimeAssemblyForDispatch(id, { route })
    expect(result?.promptParts.skills.content).toContain('Mounted skill body.')
    const { assembleRuntimeSystemPromptParts } = await import('../harness/prompts/agent-runtime-prompt')
    observed = assembleRuntimeSystemPromptParts(result, {})['agent-preset'] ?? ''
    return 'ok'
  }, async () => {})
  await privateTurn({ skills: ['local'] })
  await vi.waitFor(() => expect(observed).toBe(configPreview.persona.content))
  await expect(privateTurn({ skills: ['foreign'] })).rejects.toThrow('foreign skill')
  await (await import('../assets/skill-presentation-store')).setSkillEnabledOverride('extension:envelopes:local', false)
  await expect(privateTurn({ skills: ['local'] })).rejects.toThrow('skill')
})

it('applies only the edited surface and resource, including owned mounts and future preference fields', async () => {
  const { readCapabilitySettings, saveCapabilitySettings, readWorkspaceCapabilities } = await import('../workspace/capability-catalog')
  const { loadConfig } = await import('../config/config-store')
  const { resolveAgentConfigurationRuntimeAssembly } = await import('../harness/agents/agent-runtime-assembly')
  const source = await makePackage('layout-review', {
    workspaceSlots: [{ id: 'canvas', name: 'Canvas', sessionProfile: { skills: ['layout'] } }],
  })
  await fs.mkdir(path.join(source, 'skills/layout'), { recursive: true })
  await fs.writeFile(path.join(source, 'skills/layout/SKILL.md'), '---\nname: layout\ndescription: Layout review\n---\nReview body')
  const owner = await getExtensionManager().installDirectory(source)
  const selection = { extensionId: owner.id, slotId: 'canvas' }
  const id = 'extension:layout-review:layout'
  const surface = JSON.stringify([owner.id, 'slot', 'canvas'])
  const rule = { kind: 'skill', id, surface }
  const foreign = { kind: 'future', opaque: 'keep' }
  const sibling = { kind: 'tool', id: 'file_read', surface: 'chat', timing: 'lookup' }
  updateConfig({ capabilityRules: [foreign, sibling, { ...rule, enabled: false, future: true }] })
  expect(readCapabilitySettings().surfaces).toContainEqual(expect.objectContaining({ name: 'Canvas', id: surface, mountedSkillIds: [id] }))
  const get = async () => (await resolveAgentConfigurationRuntimeAssembly(undefined, null, selection)).assembly
  expect((await get()).mountedSkillIds).toEqual([])
  const edit = { kind: 'skill', ids: [id] }
  expect(() => saveCapabilitySettings({ ...edit, rules: [sibling] })).toThrow('capability_target_mismatch')
  expect(() => saveCapabilitySettings({ ...edit, rules: [{ ...rule, timing: 'bad' }] })).toThrow('capability_rule_invalid')
  saveCapabilitySettings({ ...edit, rules: [{ ...rule, timing: 'lookup' }] })
  const lookup = await get()
  expect(lookup.mountedSkillIds).toEqual([id])
  expect(lookup.promptParts.skills.content).not.toContain('Review body')
  const preview = await readAgentContextPreview({ profileId: lookup.promptAssemblySnapshot!.profileId, ...selection })
  expect(preview.skills).toMatchObject({ content: '', estimatedTokens: 0, skillCount: 0, lookupCount: 1 })
  expect(preview.sources.plugins.flatMap(plugin => plugin.skills)).not.toContain('layout')
  expect(loadConfig().capabilityRules).toEqual([foreign, sibling, { ...rule, future: true, timing: 'lookup' }])
  saveCapabilitySettings({ ...edit, rules: [] })
  expect((await get()).promptParts.skills.content).toContain('Review body')
  expect((await readWorkspaceCapabilities({ kind: 'skill', surface })).items.find(item => item.id === id))
    .toMatchObject({ enabled: true, mountedBody: true, timing: 'start' })
  expect((await readWorkspaceCapabilities({ kind: 'skill', surface: 'chat' })).items.find(item => item.id === id))
    .toMatchObject({ enabled: true, timing: 'start' })
  updateConfig({ workspaceCollections: { schemaVersion: 1, collections: [{ id: 'store', name: 'Store', workspaceIds: [] }] },
    capabilityScopes: [foreign] })
  expect(() => saveCapabilitySettings({ ...edit, rules: [], collectionIds: [] })).toThrow('capability_scope_invalid')
  expect(() => saveCapabilitySettings({ ...edit, rules: [], collectionIds: ['missing'] })).toThrow('workspace_collection_unavailable')
  const settings = saveCapabilitySettings({ ...edit, rules: [], collectionIds: ['store'] })
  expect(settings.scopes).toEqual([{ kind: 'skill', id, collectionIds: ['store'] }])
  expect(settings.collections).toContainEqual({ id: 'store', name: 'Store' })
  expect((await get()).mountedSkillIds).toEqual([])
  expect((await get()).promptParts.skills.content).not.toContain('Review body')
  expect((await readWorkspaceCapabilities({ kind: 'skill', surface })).items.find(item => item.id === id))
    .toMatchObject({ enabled: false, outsideScope: true })
  expect((await readWorkspaceCapabilities({ kind: 'skill', surface, collectionId: 'store' })).items.find(item => item.id === id))
    .toMatchObject({ enabled: true, mountedBody: true })
  saveCapabilitySettings({ ...edit, rules: [], collectionIds: null })
  expect(loadConfig().capabilityScopes).toEqual([foreign])
  saveCapabilitySettings({ ...edit, rules: [], surfaceIds: ['chat'] })
  expect((await get()).mountedSkillIds).toEqual([])
  expect(() => saveCapabilitySettings({ ...edit, rules: [], surfaceIds: ['unknown'] })).toThrow()
  expect(readCapabilitySettings().surfaceScopes).toEqual([{ kind: 'skill', id, surfaceIds: ['chat'] }])
  saveCapabilitySettings({ ...edit, rules: [], surfaceIds: null })
  expect((await get()).promptParts.skills.content).toContain('Review body')
})

it('intersects each workspace builtin policy with the admitted tools and separates preset text from sampling', async () => {
  const { normalizeAgentProfiles } = await import('@shared/agents/agentProfiles')
  const { loadConfig } = await import('../config/config-store')
  const profiles = normalizeAgentProfiles(loadConfig().agentProfiles).map(p => ({ ...p, systemPrompt: 'Private coding persona',
    samplingParameters: { temperature: 0.42 }, tools: { ...p.tools, file_read: true, file_write: false } }))
  updateConfig({ agentProfiles: profiles })
  const policies = [
    { id: 'inherited' },
    { id: 'allow', builtinTools: { mode: 'allowlist', tools: ['read', 'file_write', 'fabricated'] } },
    { id: 'deny', builtinTools: { mode: 'denylist', tools: ['read'] } },
    { id: 'none', builtinTools: { mode: 'none' } },
    { id: 'sample', inheritUserPreset: 'sampling-only' },
    { id: 'independent', inheritUserPreset: 'none' },
  ]
  const source = await makePackage('policies', { workspaceSlots: policies.map(({ id, ...sessionProfile }) => ({ id: 'policy.' + id, name: id, sessionProfile })) })
  const manager = getExtensionManager(), owner = await manager.installDirectory(source)
  const { resolveAgentConfigurationRuntimeAssembly } = await import('../harness/agents/agent-runtime-assembly')
  const get = async (id: string) => (await resolveAgentConfigurationRuntimeAssembly(undefined, undefined, { extensionId: owner.id, slotId: 'policy.' + id })).assembly
  const baseline = await get('inherited'), restricted = await get('allow')
  expect(baseline.permittedTools).toContain('file_read')
  expect(restricted.permittedTools).toEqual(['file_read'])
  expect((await get('deny')).permittedTools).toEqual(baseline.permittedTools.filter(name => name !== 'file_read'))
  expect((await get('none')).permittedTools).toEqual([])
  expect(baseline.promptParts.persona).toContain('Private coding persona')
  const sample = await get('sample'), independent = await get('independent')
  expect(sample.promptParts.persona).not.toContain('Private coding persona')
  expect(sample.samplingParameters?.temperature).toBe(0.42)
  expect(independent.promptParts.persona).not.toContain('Private coding persona')
  expect(independent.samplingParameters?.temperature).not.toBe(0.42)
  expect(independent.permittedTools).toEqual([])
})

it('runs concurrent ephemeral samples with no session rows, precise cancellation, schema, sampling and usage', async () => {
  const { owner, request, manager } = await canvas()
  const { runEphemeralExtensionInference, extensionModelRoute, extensionOutputContract } = await import('./extension-agent-inference')
  const { ProviderManager } = await import('../ai/provider-manager')
  const config = await import('../routing/api-provider-config')
  const configure = vi.spyOn(ProviderManager.prototype, 'configureForExecutionRoute').mockImplementation(() => true)
  const resolve = vi.spyOn(config, 'resolveApiProviderConfig').mockReturnValue({ provider: 'test-model', model: 'balanced' })
  const samples: HarnessModelRequest[] = []
  const releases = new Map<string, () => void>()
  const lease = vi.spyOn(ProviderManager.prototype, 'acquireHarnessCoreSessionModelLease').mockImplementation(() => ({ release() {},
    model: { capabilities: { finalOutputJsonSchema: true, toolCalls: true, reasoning: false }, async *stream(sample) {
      samples.push(sample)
      await new Promise<void>(done => { releases.set(sample.turnId, done); sample.signal.addEventListener('abort', () => done(), { once: true }) })
      sample.signal.throwIfAborted()
      yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 4, cachedInputTokens: 3 } }
      yield { type: 'final_output', value: { answer: 'Yes' } }
      yield { type: 'done', finishReason: 'stop' }
    } } }))
  const route = { version: 1 as const, backendType: 'native_agent', apiProvider: 'test-model', model: 'balanced', selectionId: 'api_test-model::balanced', thinkingTier: 'off' as const }
  const events = vi.fn(), unsubscribe = manager.onAdvancedChanged(events)
  const db = getDb()
  const counts = () => ['sessions', 'messages', 'extension_agent_sessions'].map(name =>
    db.prepare('SELECT name FROM sqlite_master WHERE name=?').get(name) ? db.prepare('SELECT COUNT(*) FROM ' + name).pluck().get() : null)
  const before = counts()
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false }
  const base = { sessionKey: 'same', ephemeral: true, envelopeMode: 'bare' as const, mcpServers: [], inputText: 'Fresh', roleInstructions: 'Role',
    responseJsonSchema: schema, sampling: { maxOutputTokens: 32, temperature: 0.25, topP: 0.82 } }
  try {
    bindExtensionAgentDispatch((...args) => runEphemeralExtensionInference(...args, route), async () => { throw new Error('Unexpected durable stop') })
    const run = async () => await request({ type: 'agent-runtime:run-turn', request: base }) as { turnId: string }
    const [a, b] = await Promise.all([run(), run()])
    await vi.waitFor(() => expect(samples).toHaveLength(2))
    expect(samples[0]).toMatchObject({ systemPrompt: 'Role', finalOutput: { jsonSchema: schema }, maxOutputTokens: 32,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Fresh' }] }] })
    expect(resolve).toHaveBeenCalledWith('test-model', 'balanced', expect.anything(), expect.any(String), expect.objectContaining(base.sampling))
    await request({ type: 'agent-runtime:abort-turn', sessionKey: 'other', turnId: b.turnId })
    await request({ type: 'agent-runtime:abort-turn', turnId: a.turnId })
    await vi.waitFor(() => expect(events.mock.calls.map(c => c[0].value)).toContainEqual(expect.objectContaining({ type: 'turn_failed', turnId: a.turnId })))
    await request({ type: 'agent-runtime:abort-turn', turnId: a.turnId })
    expect(samples.find(s => s.turnId === b.turnId)?.signal.aborted).toBe(false)
    releases.get(b.turnId)!()
    await vi.waitFor(() => expect(events.mock.calls.map(c => c[0].value)).toContainEqual(expect.objectContaining({ type: 'turn_completed', turnId: b.turnId,
      text: '{"answer":"Yes"}', finishReason: 'stop', usage: { inputTokens: 11, outputTokens: 4, cachedInputTokens: 3 } })))
    expect(counts()).toEqual(before)
    const { readAgentUsageInDatabase } = await import('../persistence/agent-usage-read-model')
    expect(readAgentUsageInDatabase(db, { installationId: owner.id, operation: 'plugin_inference', provider: 'test-model' }))
      .toMatchObject({ totalTokens: 12, measuredRequests: 1, unmeasuredRequests: 1, cachedInputTokens: 3 })
    expect(extensionOutputContract(schema, false).context?.content).toEqual([expect.objectContaining({ text: expect.stringContaining(JSON.stringify(schema)) })])
    const configOwner = await import('../config/config-store')
    const selected = { ...configOwner.loadConfig(), providers: { 'test-model': { defaultModel: 'balanced', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:8181/v1' } }, agentProfiles: [],
      instructionPrediction: { ...configOwner.loadInstructionPredictionSettings(), modelSelection: { provider: 'missing', model: 'absent' } } }
    expect(extensionModelRoute({ ...base, modelTier: 'fast' }, selected).model).toBe('balanced')
    expect(() => extensionModelRoute({ ...base, modelId: 'api_other::explicit', modelTier: 'fast' }, selected)).toThrow('unavailable')
    expect(owner.enabled).toBe(true)
  } finally { for (const done of releases.values()) done(); configure.mockRestore(); resolve.mockRestore(); lease.mockRestore(); unsubscribe() }
})

it('captures the context-painted HTML in an isolated Electron partition into installation media', async () => {
  await makePackage('snapshot', { apps: [{ id: 'canvas', title: 'Canvas', entry: view.entry, requirements }] },
    '<style>html{background:white}</style><script>document.documentElement.dataset.hbsSnapshotReady="false";onmessage=e=>{if(e.data.context?.snapshotMode){document.documentElement.style.background=e.data.context.fill; document.documentElement.dataset.hbsSnapshotReady="true"}}</script>')
  const entry = path.join(state.root, 'main.cjs')
  await build({ entryPoints: ['electron/services/extensions/test-support/advanced-viewport.fixture.ts'], outfile: entry, bundle: true, platform: 'node', format: 'cjs',
    external: ['electron', 'better-sqlite3', 'playwright-core', 'xlsx', 'mammoth', 'fflate', 'fast-xml-parser'], loader: { '.py': 'text' }, tsconfig: 'tsconfig.json',
    plugins: [{ name: 'fixture-raw', setup(builder) {
      builder.onResolve({ filter: /\?raw$/ }, args => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'raw' }))
      builder.onLoad({ filter: /.*/, namespace: 'raw' }, async args => ({ contents: await fs.readFile(args.path, 'utf8'), loader: 'text' }))
    } }] })
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  await promisify(execFile)(process.execPath, [entry, state.root], { env, cwd: process.cwd(), windowsHide: true, timeout: 25_000, maxBuffer: 1024 * 1024 })
  expect(await fs.readFile(path.join(state.root, 'snapshot-result'), 'utf8')).toBe('snapshot-ok')
}, 50_000)

it('retains verified automations across two restarts and isolates unowned or unreadable rows', async () => {
  const { installScheduledTaskService } = await import('../harness/schedules/scheduled-task-service')
  const { deliverPluginAutomation, bindPluginAutomations } = await import('./plugin-automations')
  const manager = getExtensionManager()
  const app = { id: 'test', title: 'Test', entry: 'ui/page.html', requirements: [{ capability: 'automationsV1', access: 'read-write' }] }
  const { id } = await manager.installDirectory(await makePackage('legacy', { apps: [app] }))
  const doc = await manager.readAppDocument(id, 'test')
  const request = (raw: unknown) => manager.advancedRequest(id, 'test', doc.url, raw)
  const session = 'plugin-automation:' + id
  const intent = { source: 'calendar' }, authority = { readOnly: true, allowedConnections: ['account'] }
  const rule = JSON.stringify({ intent, authority, appId: 'test', browserAccess: false, providers: [] })
  let now = Date.now()
  const at = new Date(now + 60000).toISOString()
  const input = { title: '检查', at, prompt: rule }
  const install = (recover = false) => installScheduledTaskService({
    database: getDb, now: () => now, onError: vi.fn(),
    deliver: (task, key, meta) => { deliverPluginAutomation(task, key, meta.scheduledAt) },
  }, recover ? bindPluginAutomations : undefined)
  let scheduler = install()
  try {
    const db = getDb()
    db.exec(`
      CREATE TABLE plugin_automations(installation TEXT NOT NULL,id TEXT PRIMARY KEY,rule TEXT NOT NULL,cursor TEXT);
      CREATE TABLE plugin_automation_runs(installation TEXT NOT NULL,task TEXT NOT NULL,id TEXT PRIMARY KEY,scheduledAt INTEGER NOT NULL,receipt TEXT);
    `)
    const active = scheduler.create(session, 'once', input)
    const paused = scheduler.create(session, 'paused', input)
    const damaged = scheduler.create(session, 'damaged', input)
    const missing = scheduler.create(session, 'missing', input)
    const obsolete = scheduler.create(session, 'obsolete', input)
    const missingRule = scheduler.create(session, 'missing-rule', input)
    const cursor = JSON.stringify({ source: { account: { since: 'old' } }, revisions: { item: 'v1' }, future: 'keep' })
    const receipt = JSON.stringify({ id: 'old', preview: { status: 'verified' }, future: true })
    for (const task of [active, paused, damaged, missing, obsolete])
      db.prepare('INSERT INTO plugin_automations VALUES(?,?,?,?)').run(id, task.id, rule, cursor)
    const { automationStore } = await import('./plugin-automation-store')
    const installation = manager.readWorkbenchInstallations().find(entry => entry.id === id)!
    for (const t of [active, paused, obsolete]) automationStore().checkOwner(t.id, installation, 'create')
    db.prepare('UPDATE plugin_automation_owners SET generation=? WHERE task=?')
      .run(JSON.stringify([installation.generation, installation.contentDigest]), obsolete.id)
    db.prepare('INSERT INTO plugin_automation_runs VALUES(?,?,?,?,?)').run(id, active.id, 'old', now, receipt)
    db.prepare('INSERT INTO plugin_automation_runs VALUES(?,?,?,?,?)').run(id, active.id, 'bad', now, '{')
    db.prepare('INSERT INTO plugin_automation_runs VALUES(?,?,?,?,?)').run(id, paused.id, 'queued', now, null)
    scheduler.update(session, { id: paused.id, action: 'pause', expected_revision: 1 })
    db.prepare("UPDATE scheduled_tasks SET document_json='{' WHERE id=?").run(damaged.id)
    for (let round = 0; round < 2; round++) {
      scheduler.shutdown()
      await closeDatabase()
      scheduler = install(true)
      const task = await request({ type: 'automations:create', requestId: 'once', title: input.title, at, intent, authority })
      expect(task).toMatchObject({ id: active.id, authority })
      now += 60000
      scheduler.tick()
      await vi.waitFor(async () => expect(await request({ type: 'automations:runs', id: active.id })).toMatchObject({
        items: [{ verificationStatus: 'unavailable' }, { id: 'old', future: true }],
      }))
      expect(await request({ type: 'automations:list' })).toMatchObject({ items: [
        { id: active.id, status: 'delivered', revision: 2 }, { id: paused.id, status: 'paused', revision: 2 },
      ] })
      expect(getDb().prepare('SELECT cursor FROM plugin_automations WHERE id=?').pluck().get(active.id)).toBe(cursor)
      expect(getDb().prepare('SELECT count(*) FROM scheduled_tasks').pluck().get()).toBe(6)
      await expect(request({ type:'automations:create', requestId:'missing-rule', title:input.title, at, intent, authority })).rejects.toThrow()
      expect(getDb().prepare('SELECT id FROM plugin_automations WHERE id=?').get(missingRule.id)).toBeUndefined()
      for (const t of [missing, obsolete]) {
        expect(scheduler.get(session,t.id)?.status).toBe('paused')
        await expect(request({ type: 'automations:create', requestId: t === missing ? 'missing' : 'obsolete', title: input.title, at, intent, authority })).rejects.toThrow()
      }
      expect(getDb().prepare('SELECT document_json FROM scheduled_tasks WHERE id=?').pluck().get(damaged.id)).toBe('{')
      expect(getDb().prepare("SELECT receipt FROM plugin_automation_runs WHERE id='bad'").pluck().get()).toBe('{')
      expect(getDb().prepare("SELECT name FROM sqlite_master WHERE name GLOB 'secretary_*'").all()).toEqual([])
    }
  } finally { scheduler.shutdown() }
})

it('links an authorized inspection without cloning its timer and separates preview, real trial and delivery', async () => {
  const { installScheduledTaskService } = await import('../harness/schedules/scheduled-task-service')
  const { managePersonalAutomation } = await import('./personal-automation')
  const { editPersonalCommand } = await import('../assets/personal-command-store')
  const { parsePersonalCommand } = await import('@shared/commands/personalCommands')
  vi.stubEnv('HBS_PROFILE_ASSET_ROOT', path.join(state.root, 'assets'))
  const sampling = await import('../secretary/intent-sampling')
  const probe = vi.spyOn(sampling, 'sampleIntent').mockResolvedValue({
    cursor: {},
    candidates: [],
    preview: {
      status: 'verified',
      checkedScope: 'Fixture',
      totalSampled: 1,
      wouldNotify: [],
      skipped: { count: 0, categories: [] },
    },
  })
  const clock = installScheduledTaskService({ database: getDb, onError: vi.fn(), deliver: vi.fn() })
  try {
    const manager = getExtensionManager()
    const app = {
      id: 'test',
      title: 'Test',
      entry: 'ui/page.html',
      requirements: [{ capability: 'automationsV1', access: 'read-write' }],
    }
    const { id } = await manager.installDirectory(await makePackage('inspection', { apps: [app] }))
    const doc = await manager.readAppDocument(id, 'test')
    const request = (raw: unknown) => manager.advancedRequest(id, 'test', doc.url, raw)
    const task = (await request({
      type: 'automations:create',
      requestId: 'inspection',
      title: '检查',
      at: new Date(Date.now() + 60000).toISOString(),
      every_ms: 60000,
      intent: { source: 'calendar' },
    })) as { id: string }
    const asset = parsePersonalCommand({
      kind: 'personal-command',
      schemaVersion: 1,
      id: 'agenda',
      name: '日程',
      version: '1',
      source: 'local',
      scope: 'global',
      enabled: true,
      action: { kind: 'automation', packageId: 'inspection', taskId: task.id },
      input: 'none',
      output: 'owner',
      placements: ['slash'],
      parameters: [],
      aliases: [],
      triggers: ['manual', 'schedule'],
    })
    await editPersonalCommand({ workspacePath: null, id: asset.id, asset, expectedRevision: null })
    const call = (action: string, extra: Record<string, unknown> = {}) =>
      managePersonalAutomation({ asset, workspacePath: null, action, ...extra })
    const offline = await call('inspect')
    expect(offline.canBind).toBe(true)
    const { revision } = await call('bind', { revision: offline.revision })
    expect(probe).not.toHaveBeenCalled()
    expect(clock.list()).toHaveLength(1)
    expect((await call('trial', { revision, requestId: 'trial' })).result?.status).toBe('ready')
    expect(probe).toHaveBeenCalledTimes(1)
    expect(await request({ type: 'automations:runs', id: task.id })).toEqual({ items: [] })
    const receipt = (await call('run', { revision, requestId: 'real' })).result!
    expect(receipt.status).toBe('submitted')
    expect((await call('run', { revision, requestId: 'real' })).result).toEqual(receipt)
    await vi.waitFor(async () =>
      expect(await request({ type: 'automations:runs', id: task.id })).toMatchObject({
        items: [{ id: 'personal:' + receipt.id, receipt: { triggerReason: '手动执行个人命令' } }],
      }),
    )
    expect(probe).toHaveBeenCalledTimes(2)
    await call('revoke', { revision })
    expect(clock.list()).toMatchObject([{ id: task.id, status: 'active' }])
  } finally {
    clock.shutdown()
    probe.mockRestore()
    vi.unstubAllEnvs()
  }
})

it('withdraws queued work on pause and cannot commit an in-flight sample after pause and resume', async () => {
  const { installScheduledTaskService } = await import('../harness/schedules/scheduled-task-service')
  const { deliverPluginAutomation, reconcilePluginAutomations } = await import('./plugin-automations')
  const { automationStore } = await import('./plugin-automation-store')
  const sampling = await import('../secretary/intent-sampling')
  const probe = vi.spyOn(sampling, 'sampleIntent')
  const db = getDb()
  let now = Date.parse('2026-12-14T00:00:00Z')
  const scheduler = installScheduledTaskService({
    database: getDb, now: () => now, onError: e => { throw e },
    deliver: (task, key, meta) => { deliverPluginAutomation(task, key, meta.scheduledAt) },
  })
  try {
    const manager = getExtensionManager()
    const app = { id: 'test', title: 'Test', entry: 'ui/page.html', requirements: [{ capability: 'automationsV1', access: 'read-write' }] }
    const { id } = await manager.installDirectory(await makePackage('race', { apps: [app] }))
    const doc = await manager.readAppDocument(id, 'test')
    const request = (raw: unknown) => manager.advancedRequest(id, 'test', doc.url, raw)
    const task = await request({
      type: 'automations:create', requestId: 'race', title: '检查', at: new Date(now + 60000).toISOString(),
      every_ms: 60000, intent: { source: 'calendar' },
    }) as { id: string }
    const current = () => scheduler.list('plugin-automation:' + id)[0]!
    const control = (action: string) => request({ type: 'automations:' + action, id: task.id, expected_revision: current().revision })
    await control('pause')
    db.prepare('INSERT INTO plugin_automation_runs(installation,task,id,scheduledAt) VALUES(?,?,?,?)').run(id, task.id, 'queued', now)
    reconcilePluginAutomations(automationStore())
    await new Promise(resolve => setImmediate(resolve))
    expect(probe).not.toHaveBeenCalled()
    await control('resume')
    let release!: () => void
    const deferred = new Promise<void>(resolve => { release = resolve })
    probe.mockImplementationOnce(async () => {
      await deferred
      return { cursor: { updated: true }, candidates: [], preview: { status: 'verified', checkedScope: 'sample', totalSampled: 0, wouldNotify: [], skipped: { count: 0, categories: [] } } }
    })
    now += 60000
    scheduler.tick()
    await Promise.resolve()
    expect(current().lastDelivery?.scheduledAt).toBe(now)
    const signal = probe.mock.calls[0]?.[3]?.signal
    expect(signal?.aborted).toBe(false)
    await control('pause')
    expect(signal?.aborted).toBe(true)
    await control('resume')
    release()
    await new Promise(resolve => setImmediate(resolve))
    expect(db.prepare('SELECT cursor FROM plugin_automations WHERE id=?').pluck().get(task.id)).toBeNull()
    expect(probe).toHaveBeenCalledTimes(1)
    await manager.setEnabled(id, false)
    await manager.setEnabled(id, true)
    expect(current().status).toBe('paused')
    now += 60000
    scheduler.tick()
    expect(probe).toHaveBeenCalledTimes(1)
    const next = await manager.readAppDocument(id, 'test')
    await manager.advancedRequest(id, 'test', next.url, {
      type: 'automations:resume', id: task.id, expected_revision: current().revision,
    })
    scheduler.tick()
    await new Promise(resolve => setImmediate(resolve))
    expect(probe).toHaveBeenCalledTimes(2)
  } finally {
    scheduler.shutdown()
    probe.mockRestore()
  }
})

it('isolates automation, connection and proposal requests by installed document and retires schedules on uninstall',async()=>{
  const {installScheduledTaskService}=await import('../harness/schedules/scheduled-task-service')
  const scheduler=installScheduledTaskService({database:getDb,deliver:vi.fn(),onError:e=>{throw e}})
  const manager=getExtensionManager()
  const app={id:'test',title:'Test',entry:'ui/page.html',requirements:[
    {capability:'connectionsV1',access:'read',providers:['github']},{capability:'actionProposalsV1',access:'read-write'},{capability:'automationsV1',access:'read-write'}]}
  const install=async(name:string)=>{
    const installed=await manager.installDirectory(await makePackage(name,{apps:[app]}))
    const doc=await manager.readAppDocument(installed.id,'test')
    return {id:installed.id,request:(raw:unknown)=>manager.advancedRequest(installed.id,'test',doc.url,raw)}
  }
  try {
    const first=await install('source-one'),other=await install('source-two')
    const task=await first.request({type:'automations:create',requestId:'r',title:'观察',at:'2099-02-01T00:00:00Z',intent:{source:'calendar'}}) as {id:string;revision:number}
    const {deliverPluginAutomation}=await import('./plugin-automations')
    const scheduled=scheduler.list('plugin-automation:'+first.id)[0]!
    expect(deliverPluginAutomation(scheduled,'sample-run',123)).toBe(true)
    await vi.waitFor(async()=>expect(await first.request({type:'automations:runs',id:task.id})).toMatchObject({items:[{verificationStatus:'unavailable',receipt:{externalEffect:'none',triggerReason:expect.any(String),checkedScope:expect.any(String),evidenceSummary:expect.any(String)}}]}))
    const { readAgentUsageInDatabase } = await import('../persistence/agent-usage-read-model')
    expect(readAgentUsageInDatabase(getDb(), { installationId: first.id, operation: 'automation', trigger: 'schedule', appId: 'test' }))
      .toMatchObject({ operations: 1, measuredRequests: 0, unmeasuredRequests: 0 })
    expect(readAgentUsageInDatabase(getDb(), { installationId: other.id }).operations).toBe(0)
    expect(await other.request({type:'automations:runs',id:task.id})).toEqual({items:[]})
    expect(await other.request({type:'automations:list'})).toEqual({items:[]})
    await expect(first.request({type:'automations:dry-run',intent:{source:'calendar'}})).resolves.toMatchObject({status:'unavailable'})
    expect(await first.request({type:'connections:list'})).toEqual({connections:[]})
    expect(getDb().prepare("SELECT name FROM sqlite_master WHERE name GLOB 'secretary_*'").all()).toEqual([])
    await expect(other.request({type:'automations:delete',id:task.id,expected_revision:task.revision})).rejects.toThrow()
    await expect(first.request({type:'connections:probe-cli',provider:'google'})).rejects.toThrow('未授权')
    await expect(first.request({type:'connections:disconnect',connectionId:'foreign'})).rejects.toThrow('读写')
    const proposal=await first.request({type:'action-proposals:create',title:'确认',summary:'样例',actionLabel:'执行',payload:{item:1}}) as {id:string}
    expect(await other.request({type:'action-proposals:list'})).toEqual({items:[]})
    await expect(other.request({type:'action-proposals:resolve',proposalId:proposal.id,action:'confirm'})).rejects.toThrow()
    state.confirm.mockResolvedValueOnce({response:0}).mockResolvedValueOnce({response:1})
    await expect(first.request({type:'action-proposals:resolve',proposalId:proposal.id,action:'confirm'})).rejects.toThrow('已取消')
    expect(await first.request({type:'action-proposals:resolve',proposalId:proposal.id,action:'confirm'})).toMatchObject({status:'confirmed'})
    await expect(other.request({type:'action-proposals:resolve',proposalId:'foreign',action:'confirm'})).rejects.toThrow()
    await expect(fs.stat(path.join(state.root,'secretary'))).rejects.toMatchObject({code:'ENOENT'})
    await manager.setEnabled(first.id,false)
    expect(scheduler.list('plugin-automation:'+first.id)[0]?.status).toBe('paused')
    await expect(first.request({type:'automations:list'})).rejects.toThrow()
    await manager.uninstall(first.id)
    expect(scheduler.list('plugin-automation:'+first.id)).toEqual([])
    expect(getDb().prepare('SELECT COUNT(*) FROM plugin_automations WHERE installation=?').pluck().get(first.id)).toBe(0)
  } finally {scheduler.shutdown()}
})
