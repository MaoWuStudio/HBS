// SPDX-License-Identifier: MPL-2.0
import { createWebSpecialist, installSecretaryIntegrationLifecycle, storage } from './test-support/secretary-integration-harness'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { HbsAssistantHistorySearchPage, HbsAssistantHubSnapshot, HbsAssistantThread } from '@hongbaoshu/frontend-api/plugin'
import type { JsonObject } from '@hongbaoshu/harness-core'
import type { ExtensionDiagnostic } from '@shared/extensions/extensionContracts'
import { webCitationContentFingerprint } from '@shared/providers/providerWebCitations'
import { readCallVoice, secretaryVoiceChoice } from '@shared/secretary/secretaryVoice'
import { isComputerUsePluginReady } from '../computer-use/computer-use-plugin'
import { AppSettingsService, installAppSettingsService } from '../config/app-settings-service'
import { updateModelTuning } from '../config/model-tuning-settings'
import { SettingsDatabaseUnit } from '../config/settings-database-unit'
import { SettingsRendererBridge } from '../config/settings-renderer-bridge'
import { ExtensionFileLeases } from '../extensions/extension-file-leases'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { projectExtensionContributions } from '../extensions/extension-manifest'
import { resolveSessionRuntimeAssemblyForDispatch } from '../harness/agents/agent-runtime-assembly'
import { assembleRuntimeSystemPromptParts } from '../harness/chat/agent-runtime-prompt'
import { buildChatDispatchSystemPromptEnvelope } from '../harness/chat/chat-dispatch-system-prompt-inventory'
import { projectHbsHarnessCoreRequestToolDefinitions } from '../harness/chat/hbs-harness-core-request-tool-definitions'
import { currentScheduledTaskService, type ScheduledTask } from '../harness/schedules/scheduled-task-service'
import { desktopPlatform } from '../host/platform-composition'
import { getDb, getMessages, getSessionMetadata } from '../persistence/database/app-database'
import { createHbsHarnessCoreUserMetadata } from '../persistence/database/hbs-harness-core-presentation'
import { encodeHarnessMessageToHbsDbMessage } from '../persistence/database/hbs-harness-message-codec'
import { packSessionTexts, retainSessionTexts } from '../persistence/database/session-text-storage'
import { SettingsChangeStore } from '../persistence/database/settings-change-store'
import { listRendererSessionIndex } from '../persistence/session-index-read-model'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { secretaryHistoryChanged, secretaryHistorySessions, secretaryHistoryTool, secretaryStream, subscribeSecretaryIM } from './secretary-im'
import { bindSecretaryQueue, chiefSession, finishSecretaryTurn, secretaryAdmissionRoute, secretaryAssembly, secretaryConversationModels, secretaryRequest, secretaryRoutine, secretaryStore } from './secretary-runtime'
import { createSecretaryTools } from './secretary-tools'

describe('secretary core contacts, profiles, tool admission, history, and media', () => {
  installSecretaryIntegrationLifecycle({ prefix: 'secretary-core-', installScheduler: true })

  it('limits the bundled manual shortcut to the secretary and applies surface scope without adding its body automatically', async () => {
    const { readCapabilitySettings, saveCapabilitySettings } = await import('../workspace/capability-catalog')
    const { SECRETARY_SURFACE } = await import('@shared/workspace/capabilityPolicy')
    const sessionId = chiefSession()
    const id = 'extension:hbs.secretary:secretary'
    expect(readCapabilitySettings().surfaces).toContainEqual(expect.objectContaining({ independent: true, id: SECRETARY_SURFACE }))
    const choices = () => secretaryRequest('skillShortcuts', { sessionId })
    expect(await choices()).toMatchObject({ shortcuts: [expect.objectContaining({ command: '/skill @system/' + id + ' ' })] })
    expect(secretaryAssembly(sessionId, { sessionProfile: 'secretary-chief', workspaceContext: 'disabled' }).enabledSkills).not.toContain(id)
    const chat = await resolveSessionRuntimeAssemblyForDispatch('outside-secretary', { metadata: {}, persistMetadata: false })
    expect(chat?.capabilityPolicy?.skills[id]).toBe('off')
    saveCapabilitySettings({ kind: 'skill', ids: [id], rules: [], surfaceIds: [] })
    expect(await choices()).toEqual({ shortcuts: [] })
    saveCapabilitySettings({ kind: 'skill', ids: [id], rules: [], surfaceIds: [SECRETARY_SURFACE] })
    expect(await choices()).toMatchObject({ shortcuts: [expect.objectContaining({ command: '/skill @system/' + id + ' ' })] })
  })

  it('starts with chief only, retains contact ownership across chapters and removes scoped trash', async () => {
    expect(await secretaryRequest('specialists', {})).toEqual([])
    await secretaryRequest('saveSpecialist', { id: 'writer', name: '编辑', description: '校对文章' })
    const open = async (method: string) => (await secretaryRequest(method, { id: 'writer' }) as { sessionId: string }).sessionId
    const old = await open('openSpecialist'), current = await open('resetSpecialist'), chief = chiefSession()
    expect(secretaryHistorySessions(current)).toEqual([current, old])
    expect(secretaryHistorySessions(chief)).not.toContain(old)
    await secretaryRequest('deleteSpecialist', { id: 'writer' })
    expect(await secretaryRequest('listLifecycleSessions', { filter: 'trashed' })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ sessionId: old }), expect.objectContaining({ sessionId: current })]),
    })
    await secretaryRequest('restoreLifecycleSession', { sessionId: old })
    expect(await secretaryRequest('openChapter', { id: old })).toEqual({ sessionId: old })
    const db = getDb()
    const { claimHarnessSessionTranscriptOwnerInDatabase } = await import('../persistence/database/harness-session-transcript-owner')
    db.transaction(() => claimHarnessSessionTranscriptOwnerInDatabase(db, current, 'core_v1'))()
    const packed = packSessionTexts(encodeHarnessMessageToHbsDbMessage(current, {
      id: 'cached', createdAt: 3, role: 'assistant', content: [{ type: 'text', text: '归档附属正文'.repeat(180) }],
    }))
    db.transaction(() => {
      db.prepare("INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence,metadata) VALUES('cached',?,'assistant',?,3,1,1,?)").run(current, packed.row.content, packed.row.metadata)
      retainSessionTexts(db, [current, 'cached'], packed.blobs)
      db.prepare('INSERT INTO secretary_action_receipts VALUES(?,?,?,?)').run(current, 't', 'c', 'receipt')
    })()
    expect(packed.blobs.size).toBeGreaterThan(0)
    const background = secretaryRoutine({ action: 'create', title: '已回收的例程', prompt: '测试', at: '2099-01-01T00:00:00Z' }, 'background-trash') as ScheduledTask
    const { trashSession } = await import('../persistence/database/app-database')
    trashSession(background.sessionId)
    expect(await secretaryRequest('listLifecycleSessions', { filter: 'trashed' })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ sessionId: background.sessionId, canRestoreContact: false })]),
    })
    await secretaryRequest('restoreLifecycleSession', { sessionId: background.sessionId })
    expect(getSessionMetadata(background.sessionId)?.trashKind).toBeUndefined()
    trashSession(background.sessionId)
    await secretaryRequest('emptyLifecycleTrash', {})
    expect(getSessionMetadata(background.sessionId)).toBeNull()
    for (const digest of packed.blobs.keys()) expect(db.prepare('SELECT 1 FROM session_text_blobs WHERE digest=?').get(digest)).toBeUndefined()
    expect(db.prepare('SELECT 1 FROM secretary_action_receipts WHERE session=?').get(current)).toBeUndefined()
    expect(getSessionMetadata(current)).toBeNull()
    expect(getSessionMetadata(old)?.archivedAt).toEqual(expect.any(Number))
  })

  it('preserves manual history and custom roles on startup and detaches orphan routines', async () => {
    const { installSecretarySessionCleanup } = await import('./secretary-session-lifecycle')
    const store = secretaryStore()
    await createWebSpecialist()
    await secretaryRequest('saveSpecialist', { id: 'desktop', name: '桌面', description: '桌面操作' })
    await secretaryRequest('saveSpecialist', { id: 'extension-author', name: '作者', description: '创作', systemPrompt: '只写本部门的复盘记录' })
    const open = async (id: string) => (await secretaryRequest('openSpecialist', { id }) as { sessionId: string }).sessionId
    const used = await open('web'), empty = await open('desktop')
    await open('extension-author')
    store.db.prepare("INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence) VALUES('manual',?,'user','请记一下',10,1,1)").run(used)
    const routine = secretaryRoutine({ action: 'create', title: '提醒', prompt: '查看', specialistId: 'desktop', at: '2099-01-01T00:00:00Z' }, 'routine') as ScheduledTask
    store.db.prepare("DELETE FROM secretary_specialists WHERE id='desktop'").run()
    installSecretarySessionCleanup(store)
    installSecretarySessionCleanup(store)
    expect(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('secretary_reaction_pending','secretary_migrations')").get()).toBeUndefined()
    const roles = await secretaryRequest('specialists', {}) as { id: string }[]
    expect(roles.map(role => role.id).sort()).toEqual(['extension-author', 'web'])
    expect(getSessionMetadata(empty)?.trashKind).toBeUndefined()
    expect(getSessionMetadata(used)?.trashKind).toBeUndefined()
    expect(await secretaryRequest('routine', { action: 'list' })).toContainEqual(expect.objectContaining({ id: routine.id, specialistId: null }))
    expect(getSessionMetadata(routine.sessionId)?.sessionProfile).toBe('secretary-topic')
  })

  it('allows profile preference edits and requires a human approval for approvalMode changes', async () => {
    const id = chiefSession(), store = secretaryStore()
    store.saveProfile({ approvalMode: 'strict' })
    const tool = createSecretaryTools(id, ['secretary_profile'], getMainSessionRuntimeAuthorityGeneration(id)).find(t => t.name === 'secretary_profile')!
    const invoke = (args: JsonObject) => tool.execute({ sessionId: id, turnId: 't', callId: 'p', arguments: args, signal: new AbortController().signal, modelTurn: 1 })
    await expect(invoke({ action: 'update', approvalMode: 'autonomous', style: 'unexpected' })).rejects.toThrow('审批服务')
    expect(store.profile().approvalMode).toBe('strict')
    await invoke({ action: 'update', dreamPrompt: '记住协作约定' })
    expect(store.profile().dreamPrompt).toBe('记住协作约定')
    await invoke({ action: 'reset_dream_prompt' })
    expect(await secretaryRequest('settings', {})).toMatchObject({ dreamPrompt: expect.stringContaining('prune') })
    await invoke({ action: 'update', conductPrompt: '仅在出现紧急故障时主动通知。' })
    expect(store.profile().conductPrompt).toBe('仅在出现紧急故障时主动通知。')
    expect(await secretaryRequest('settings', {})).toMatchObject({
      conductPrompt: '仅在出现紧急故障时主动通知。',
      defaultConductPrompt: expect.stringContaining('无实质变化保持静默'),
    })
    await expect(invoke({ action: 'update', conductPrompt: '超长行为准则测试。'.repeat(1200) })).rejects.toThrow('2.5K token')
    await invoke({ action: 'reset_conduct_prompt' })
    expect(store.profile().conductPrompt).toBe('')
    expect(await secretaryRequest('settings', {})).toMatchObject({ conductPrompt: expect.stringContaining('无实质变化保持静默') })
  })

  it('hides and restores contributed roles without deleting their installation', async () => {
    const manager = getExtensionManager(), read = manager.readWorkbenchInstallations.bind(manager), original = read()[0]!
    const contributed = {
      ...original,
      id: 'contributor',
      manifest: {
        ...original.manifest,
        id: 'test.contributor',
        contributes: { ...original.manifest.contributes, assistantExtensions: { specialists: [{ id: 'agent', name: '协作者', description: '校对' }] } },
      },
    }
    const spy = vi.spyOn(manager, 'readWorkbenchInstallations').mockImplementation(() => [...read(), contributed])
    try {
      const id = 'test.contributor/agent'
      await secretaryRequest('openSpecialist', { id })
      await secretaryRequest('deleteSpecialist', { id })
      expect(await secretaryRequest('specialists', {})).toEqual([])
      expect(await secretaryRequest('listLifecycleSessions', { filter: 'trashed' })).toMatchObject({ items: [{ contactSlot: 'specialist:' + id }] })
      await secretaryRequest('restoreContributedSpecialist', { id })
      expect(await secretaryRequest('specialists', {})).toMatchObject([{ id }])
    } finally { spy.mockRestore() }
  })

  it('pages activities, keeps unread notices and skips login-item writes in development', async () => {
    const store = secretaryStore(), insert = store.db.prepare('INSERT INTO secretary_activity VALUES(?,?,?,?,?,?)')
    store.db.transaction(() => {
      insert.run('unread', 'report', '保留', '消息', 0, 1)
      for (let i = 1; i < 503; i++) insert.run('read' + i, 'report', '已读', '消息', i, 0)
    })()
    const snap = await secretaryRequest('snapshot', {}) as HbsAssistantHubSnapshot
    expect(snap.activitiesTotal).toBe(500)
    expect(snap.activities).toHaveLength(50)
    expect(await secretaryRequest('listActivities', { limit: 1, beforeAt: 502 })).toMatchObject({ items: [{ id: 'read501' }] })
    await secretaryRequest('clearActivities', { mode: 'read' })
    expect(store.activities().map(row => row.id)).toEqual(['unread'])
    const prior = Object.getOwnPropertyDescriptor(process, 'defaultApp')
    Object.defineProperty(process, 'defaultApp', { value: true, configurable: true })
    try {
      await secretaryRequest('setDevice', { device: 'autostart', enabled: true })
      expect(await secretaryRequest('settings', {})).toMatchObject({ autostart: false })
    } finally {
      if (prior) Object.defineProperty(process, 'defaultApp', prior)
      else Reflect.deleteProperty(process, 'defaultApp')
    }
  })

  it('keeps explicit tool choices unchanged on read and preserves unrelated profile fields', () => {
    const store = secretaryStore(), file = path.join(store.root, 'profile.json')
    for (const allowedTools of [[], ['browser'], ['view_image']]) {
      for (const knownDefaultTools of [undefined, ['browser']]) {
        const saved = JSON.stringify({ allowedTools, knownDefaultTools, preserved: 42 })
        fs.writeFileSync(file, saved)
        expect(store.profile().allowedTools).toEqual(allowedTools)
        expect(fs.readFileSync(file, 'utf8')).toBe(saved)
      }
    }
    store.saveProfile({ allowedTools: [] })
    expect(store.profile().allowedTools).toEqual([])
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).preserved).toBe(42)
    fs.writeFileSync(file, '{}')
    expect(store.profile().allowedTools).toBeUndefined()
    expect(fs.readFileSync(file, 'utf8')).toBe('{}')
  })

  it.each(['secretary_routines', 'schedule'])('keeps a single authorized reminder owner for stored %s grants', async grant => {
    const store = secretaryStore(), sessionId = chiefSession()
    store.saveProfile({ allowedTools: [grant] })
    expect(store.profile().allowedTools).toEqual(['secretary_routines'])
    expect((await resolveSessionRuntimeAssemblyForDispatch(sessionId))?.permittedTools).toEqual(['schedule'])
    const resolve = (allowed: string[]) => createSecretaryTools(sessionId, allowed, getMainSessionRuntimeAuthorityGeneration(sessionId))
    const tools = resolve([grant, 'schedule', 'secretary_routines'])
    expect(tools.map(tool => tool.name)).toEqual(['schedule'])
    const invoke = async (callId: string, args: JsonObject) => {
      const result = await tools[0]!.execute({ sessionId, turnId: 'reminders', modelTurn: 1, callId, arguments: args, signal: new AbortController().signal })
      const first = result.content[0]
      if (first?.type !== 'text') throw new Error('missing secretary reminder receipt')
      return JSON.parse(first.text)
    }
    const create = { action: 'create', plan:{kind:'reminder'},title: '出门', prompt: '检查天气', at: '2099-01-01T00:00:00Z' }
    const task = await invoke('same', create)
    expect(await invoke('same', create)).toMatchObject({ id: task.id })
    expect(await invoke('list', { action: 'list' })).toHaveLength(1)
    expect(await invoke('pause', { action: 'pause', id: task.id })).toMatchObject({ status: 'paused' })
    expect(await invoke('edit', { action: 'update', id: task.id, title: '旅行' })).toMatchObject({ title: '旅行' })
    expect(await invoke('resume', { action: 'resume', id: task.id })).toMatchObject({ status: 'active' })
    store.saveProfile({ allowedTools: [] })
    expect(resolve(secretaryAssembly(sessionId, getSessionMetadata(sessionId)!).tools)).toHaveLength(0)
    await expect(invoke('after', create)).rejects.toThrow('授权已变更')
    expect(currentScheduledTaskService()?.list()).toHaveLength(1)
  })

  it('admits only the enabled observations, independently of publish, editing and device commands', async () => {
    const { bindSecretaryTools } = await import('../harness/chat/hbs-harness-secretary-tools')
    const { setRuntimeRenderer } = await import('../gen-ui/runtime-requests')
    const { EventEmitter } = await import('node:events')
    const emitter = new EventEmitter()
    const sender = Object.assign(emitter, { isDestroyed: () => false }) as unknown as Electron.WebContents
    const store = secretaryStore(), chief = chiefSession()
    expect(secretaryAssembly(chief, getSessionMetadata(chief)!).tools).toContain('media_read')
    store.saveProfile({ allowedTools: ['media_read', 'inspect_runtime'] })
    await createWebSpecialist()
    const { sessionId: web } = await secretaryRequest('openSpecialist', { id: 'web' }) as { sessionId: string }
    const { sessionId: topic } = await secretaryRequest('newTopic', { name: '视频' }) as { sessionId: string }
    const definitions = async (sessionId: string, supported = true, disabled = false) => {
      const assembly = await resolveSessionRuntimeAssemblyForDispatch(sessionId)
      if (!assembly) throw new Error('missing assembly')
      if (disabled) assembly.toolPreferences = { ...assembly.toolPreferences, 'media_read:google': false }
      return projectHbsHarnessCoreRequestToolDefinitions({
        sessionId, assembly, activeTools: assembly.permittedTools, provider: supported ? 'google' : 'unsupported',
        model: 'gemini-4-carbon', sessionReadAvailable: true, ...(supported && { providerMediaReadRoute: 'google' as const }),
      }).map(tool => tool.name)
    }
    expect(await definitions(chief)).toEqual(['media_read'])
    expect(await definitions(chief, false)).toEqual([])
    expect(await definitions(chief, true, true)).toEqual([])
    expect(await definitions(topic)).toEqual(['media_read'])
    expect(await definitions(web)).not.toContain('media_read')
    const choices = await secretaryRequest('capabilityChoices', { sessionId: chief }) as { tools: string[] }
    expect(choices.tools).toEqual(expect.arrayContaining(['media_read', 'inspect_runtime']))
    expect(choices.tools).not.toContain('control_runtime')
    setRuntimeRenderer(sender, true)
    try {
      setRuntimeRenderer(sender, { sessionIds: [topic] })
      expect(await definitions(chief)).toEqual(['media_read'])
      expect(await definitions(topic)).toEqual(['media_read', 'inspect_runtime'])
      await secretaryRequest('saveTopicConfig', { sessionId: topic, allowedTools: ['inspect_runtime'] })
      expect(await definitions(topic)).toEqual(['inspect_runtime'])
      const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
      const [inspect] = bindSecretaryTools(topic, [{ name: 'inspect_runtime', inputSchema: { type: 'object' }, execute }], { secretaryTools: ['inspect_runtime'] })
      const call = { sessionId: topic, turnId: 'read', modelTurn: 1, callId: 'call', arguments: {}, signal: new AbortController().signal }
      await inspect!.execute(call)
      emitter.emit('render-process-gone')
      expect(await definitions(topic)).toEqual([])
      await expect(inspect!.execute(call)).rejects.toThrow('授权已关闭')
      expect(execute).toHaveBeenCalledOnce()
    } finally { setRuntimeRenderer(sender, false) }
    const revoke = vi.fn(() => { store.saveProfile({ allowedTools: [] }); return { status: 'completed' as const, content: [] } })
    const [media] = bindSecretaryTools(chief, [{ name: 'media_read', inputSchema: { type: 'object' }, execute: revoke }], { secretaryTools: ['media_read'], secretaryMediaReadRoute: 'google' })
    const call = { sessionId: chief, turnId: 'read', modelTurn: 1, callId: 'call', arguments: {}, signal: new AbortController().signal }
    await expect(media!.execute(call)).rejects.toThrow('授权已关闭')
    await expect(media!.execute(call)).rejects.toThrow('授权已关闭')
    expect(revoke).toHaveBeenCalledOnce()
  })

  it('keeps browser and desktop direct, with no catalog on restricted roles or a disabled tool source', async () => {
    const release = installAppSettingsService(new AppSettingsService({
      store: new SettingsChangeStore(getDb), database: new SettingsDatabaseUnit(getDb),
      renderer: new SettingsRendererBridge(() => null, () => false), apply: vi.fn(),
    }))
    try {
      for (const name of ['browser-control', 'computer-use']) {
        await getExtensionManager().installDirectory(path.resolve('build/plugins/' + name), { bundledPackageId: 'hbs.' + name })
      }
      await secretaryRequest('capabilityChoices', {})
      const preview = async (sessionId: string, mode?: 'no-catalog' | 'off') => {
        const assembly = await resolveSessionRuntimeAssemblyForDispatch(sessionId)
        if (!assembly) throw new Error('missing assembly')
        if (mode === 'no-catalog') assembly.toolPreferences = { ...assembly.toolPreferences, access_tool_catalog: false }
        if (mode === 'off') {
          assembly.runtimeContextPolicy = {
            ...assembly.runtimeContextPolicy,
            sources: assembly.runtimeContextPolicy.sources.map(item => (item.id === 'tools' ? { ...item, enabled: false } : item)),
          }
        }
        return projectHbsHarnessCoreRequestToolDefinitions({ sessionId, assembly, activeTools: assembly.permittedTools, provider: 'deepseek', model: 'deepseek-v4-flash' }).map(tool => tool.name)
      }
      const chief = chiefSession(), desktop = ['window_manage', 'observe', 'inspect_visual', 'act'], names = await preview(chief)
      expect(names).toEqual(expect.arrayContaining(['browser', 'present_browser', 'access_tool_catalog']))
      const ready = isComputerUsePluginReady()
      if (desktopPlatform.kind === 'windows' || process.env.HBS_TEST_ISOLATED_X11 === '1') expect(ready).toBe(true)
      if (desktopPlatform.kind === 'none') expect(ready).toBe(false)
      expect(names.filter(name => desktop.includes(name)).sort()).toEqual(ready ? desktop.sort() : [])
      expect(names).not.toContain('manage_settings')
      expect(await preview(chief, 'off')).toEqual([])
      const direct = await preview(chief, 'no-catalog')
      expect(direct).not.toContain('access_tool_catalog')
      expect(direct).toContain('manage_settings')
      const job = secretaryRoutine({ action: 'create', title: '监控', prompt: '只读检查', watchMode: true, at: '2099-01-01T00:00:00Z' }, 'test') as ScheduledTask
      const restricted = await preview(job.sessionId)
      for (const name of ['schedule', 'access_tool_catalog', 'manage_settings', 'act', 'run_tool_script']) expect(restricted).not.toContain(name)
      const { sessionId } = await secretaryRequest('newTopic', { name: '独立话题' }) as { sessionId: string }
      expect(await preview(sessionId)).toContain('access_tool_catalog')
      await secretaryRequest('saveTopicConfig', { sessionId, allowedTools: ['update_settings'] })
      expect(await preview(sessionId)).toEqual(['manage_settings'])
      await secretaryRequest('saveTopicConfig', { sessionId, allowedTools: [] })
      expect(await preview(sessionId)).toEqual([])
    } finally { release() }
  })

  it('uses the read-only model catalog under a live secretary grant without calling management tools', async ({ onTestFinished }) => {
    const { installProviderManagementService, ProviderManagementService } = await import('../config/provider-management')
    const owner = new ProviderManagementService({ changed: vi.fn(), selectModel: vi.fn(), readSelection: vi.fn() })
    const executeProvider = vi.spyOn(owner, 'execute')
    onTestFinished(installProviderManagementService(owner))
    const { bindSecretaryTools } = await import('../harness/chat/hbs-harness-secretary-tools')
    const store = secretaryStore(), sessionId = chiefSession(), allowedTools = ['configure_provider', 'update_settings']
    store.saveProfile({ allowedTools })
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const leaves = ['configure_provider', 'manage_settings'].map(name => ({ name, inputSchema: { type: 'object' as const }, execute }))
    const catalog = bindSecretaryTools(sessionId, leaves, { secretaryTools: allowedTools, secretarySettingsCatalog: true })
      .find(tool => tool.name === 'access_tool_catalog')!
    const context = { sessionId, turnId: 'read', modelTurn: 1, callId: 'catalog', arguments: { query: '@models' }, signal: new AbortController().signal }
    expect(JSON.stringify((await catalog.execute(context)).content)).toContain('chat')
    store.saveProfile({ allowedTools: ['update_settings'] })
    const denied = await catalog.execute({ ...context, callId: 'revoked' })
    expect(JSON.stringify(denied.content)).toContain('tool_unavailable')
    expect(executeProvider).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps only admitted direct actions when the catalog is unavailable and rechecks MCP on use', async () => {
    const { bindSecretaryTools } = await import('../harness/chat/hbs-harness-secretary-tools')
    const store = secretaryStore(), sessionId = chiefSession(), allowedTools = ['update_settings']
    store.saveProfile({ allowedTools, mcpServers: ['selected'] })
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const leaves = ['manage_settings', 'manage_plugins', 'write', 'run_tool_script', 'mcp_selected', 'mcp_other', 'access_mcp_service']
      .map(name => ({ name, inputSchema: { type: 'object' as const }, execute }))
    const tools = bindSecretaryTools(sessionId, leaves, {
      secretaryTools: allowedTools, secretarySettingsCatalog: true, catalogEnabled: false,
      secretaryMcpCatalog: true, secretaryMcpTools: new Map([['mcp_selected', 'selected']]),
    })
    expect(tools.map(tool => tool.name)).toEqual(['manage_settings', 'mcp_selected', 'access_mcp_service'])
    expect(tools.every(tool => tool.modelVisibility === 'direct')).toBe(true)
    const context = { sessionId, turnId: 'test', modelTurn: 1, callId: 'test', arguments: { server_id: 'selected' }, signal: new AbortController().signal }
    await tools[1]!.execute(context)
    store.saveProfile({ allowedTools: [], mcpServers: [] })
    for (const tool of tools) await expect(tool.execute(context)).rejects.toThrow('授权已关闭')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('projects running delegations, contact decisions and a single completion report', async () => {
    await createWebSpecialist()
    const { secretaryDecision } = await import('./secretary-runtime')
    const source = chiefSession(), enqueue = vi.fn()
    bindSecretaryQueue(enqueue)
    const { HbsHarnessStorage } = await import('../persistence/database/hbs-harness-storage')
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save({
      schemaVersion: 1, id: source, revision: 0, createdAt: 1, updatedAt: 1, turns: [], contextCheckpoints: [],
      messages: [{ id: 'assistant', role: 'assistant', createdAt: 1, content: [{ type: 'text', text: '分身正在核对。' }] }],
    }, null)
    const args = { sessionId: source, sourceTurn: 'hbs-core-turn:assistant', sourceCall: 'call', id: 'web', prompt: '核对' }
    const { sessionId: target } = await secretaryRequest('delegate', args, 'key') as { sessionId: string }
    await secretaryRequest('delegate', args, 'key')
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(await secretaryRequest('listThreads', {})).toContainEqual(expect.objectContaining({ sessionId: target, busy: true, lastMessagePreview: '核对' }))
    expect(await secretaryRequest('readMessages', { sessionId: source })).toMatchObject({ messages: [{ delegations: [{ sessionId: target, status: 'running' }] }] })
    secretaryDecision('pending', target, 'question')
    expect(await secretaryRequest('snapshot', {})).toMatchObject({ pendingDecisions: [{ id: 'pending', sessionId: target, contactSessionId: target, kind: 'question' }] })
    expect(await secretaryRequest('listThreads', {})).toContainEqual(expect.objectContaining({ sessionId: target, pendingDecisionCount: 1 }))
    secretaryDecision('pending')
    expect(await secretaryRequest('snapshot', {})).toMatchObject({ pendingDecisions: [] })
    await finishSecretaryTurn(target, '核对', '已核对。', 'output', 'delegation:key')
    await finishSecretaryTurn(target, '核对', '已核对。', 'output', 'delegation:key')
    expect(getDb().prepare('SELECT target,delivered FROM secretary_reports WHERE id=?').get('delegation:key')).toEqual({ target: source, delivered: 1 })
    enqueue.mockImplementationOnce(() => { throw new Error('queue unavailable') })
    await expect(secretaryRequest('delegate', { ...args, sourceTurn: 'other', sourceCall: 'other' }, 'failed')).rejects.toThrow('queue unavailable')
    await vi.waitFor(() => expect(getDb().prepare('SELECT status,delivered FROM secretary_delegations d JOIN secretary_reports r ON r.id=d.request WHERE request=?').get('delegation:failed')).toEqual({ status: 'failed', delivered: 1 }))
    expect(await secretaryRequest('readMessages', { sessionId: source })).toMatchObject({
      messages: expect.arrayContaining([expect.objectContaining({ delegations: [expect.objectContaining({ status: 'completed' })] })]),
    })
  })

  it('keeps contact preferences, silent message reactions and quoted input bound to the selected conversation', async () => {
    const sessionId = chiefSession(), enqueue = vi.fn()
    bindSecretaryQueue(enqueue)
    const insert = getDb().prepare('INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence) VALUES(?,?,?,?,?,?,?)')
    insert.run('original', sessionId, 'assistant', '明天出发', 1, 1, 1)
    await secretaryRequest('socialMessage', { action: 'reaction', sessionId, id: 'original', symbol: 'happy' })
    expect(enqueue).not.toHaveBeenCalled()
    expect(await secretaryRequest('readMessages', { sessionId })).toMatchObject({ messages: [{ reactions: [{ actor: 'user', symbol: 'happy' }] }] })
    await secretaryRequest('sendMessage', { sessionId, requestId: 'q', text: '几点？', quoteId: 'original' })
    const { normalizeQueuedChatSendRequest } = await import('../chat/dispatch/chat-user-turn-admission')
    const [, requestId, content, , attachments, quotes] = enqueue.mock.calls[0]
    const queued = normalizeQueuedChatSendRequest({
      sessionId, requestId, content, backendType: 'native_agent',
      userTurn: { version: 1, messageId: requestId + ':input', displayContent: content, attachments, quotes },
    })
    expect(queued.content).toContain('明天出发')
    const { secretaryTurnAttention } = await import('./secretary-runtime')
    expect(secretaryTurnAttention(sessionId, 'q')).toContain('happy')
    expect(secretaryTurnAttention(sessionId, 'next')).toBeUndefined()
    expect(queued.userTurn.displayContent).toBe('几点？')
    insert.run('q:input', sessionId, 'user', '几点？', 2, 1, 2)
    await secretaryRequest('agentReaction', { sessionId, id: 'q:input', symbol: 'ok' })
    await secretaryRequest('socialMessage', { action: 'hide', sessionId, id: 'original' })
    expect(await secretaryRequest('readMessages', { sessionId })).toMatchObject({
      messages: [{ text: '几点？', quote: { id: 'original', text: '明天出发' }, reactions: [{ actor: 'chief', symbol: 'ok' }] }],
    })
    await expect(secretaryRequest('contactAction', { sessionId, action: 'presence', signature: '冒名' })).rejects.toThrow('角色自己')
    expect(await secretaryRequest('agentPresence', { sessionId, statusLabel: '专注巡检', signature: '听雨' })).toEqual({ ok: true, statusLabel: '专注巡检', signature: '听雨' })
    const assembly = secretaryAssembly(sessionId, getSessionMetadata(sessionId)!)
    expect(assembly.selfState).toContain('听雨')
    expect(assembly.persona).not.toContain('听雨')
    const { estimateTextTokens } = await import('@shared/runtime/tokenEstimate')
    expect(estimateTextTokens(assembly.selfState)).toBeLessThan(80)
    await secretaryRequest('contactAction', { sessionId, action: 'pin', enabled: false })
    await secretaryRequest('contactAction', { sessionId, action: 'unread', enabled: true })
    expect(await secretaryRequest('listThreads', {})).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId, pinned: false, manualUnread: true, statusLabel: '专注巡检', signature: '听雨' }),
    ]))
    await expect(secretaryRequest('contactAction', { sessionId, action: 'remove' })).rejects.toThrow()
    await secretaryRequest('updateProfile', { allowedTools: ['secretary_presence'] })
    expect(secretaryAssembly(sessionId, getSessionMetadata(sessionId)!).tools).toEqual(['secretary_presence'])
    expect(await secretaryRequest('callContact', { sessionId })).toMatchObject({ avatar: expect.stringContaining('data:image/svg+xml;base64,') })
  })

  it('resolves live assistant model choices by verified role, without modifying other conversations', async () => {
    const { updateConfig } = await import('../config/config-store')
    const { readAuxiliarySettings } = await import('../config/auxiliary-routing-settings')
    updateConfig(() => ({
      providers: { api_local: { apiKey: 'fixture', defaultModel: 'fixture', baseUrl: 'http://127.0.0.1:11434/v1' } },
      auxiliaryRouting: { default: { mode: 'model', target: { provider: 'api_local', modelId: 'fixture' } },
        groups: [], tasks: { research: { mode: 'original' } }, modelTiers: { fast: { provider: 'api_local', modelId: 'fixture' } },
        scopes: { 'session:unrelated': { prediction: { mode: 'session' } } } },
    }))
    const chief = chiefSession()
    await createWebSpecialist()
    const { sessionId: topic } = await secretaryRequest('newTopic', {}) as { sessionId: string }
    const target = 'api_api_local::fixture'
    const set = (kind: string, selection: string, id?: string, previous = 'parent', task = 'prediction') =>
      secretaryConversationModels({ kind, id, change: { task, previous, selection } })
    expect(() => set('topic', 'session', chief)).toThrow()
    expect(() => set('specialist', 'session', 'missing')).toThrow()
    expect(() => set('session:unrelated', 'session')).toThrow()
    expect(() => set('default', 'api_ghost::unknown')).toThrow()
    expect(set('default', 'inherit').rows.prediction.effective).toBe(target)
    expect(secretaryConversationModels({ kind: 'chief' }).rows.prediction).toMatchObject({ selection: 'parent', effective: target })
    expect(set('specialist', 'session', 'web').rows.prediction.effective).toBe('session')
    expect(set('topic', target, topic).rows.prediction.effective).toBe(target)
    await secretaryRequest('saveTopicConfig', { sessionId: topic, model: target })
    await secretaryRequest('saveSpecialist', { id: 'web', name: '网页分身', description: '整理资料', model: target })
    expect(secretaryConversationModels({ kind: 'specialist', id: 'web' }).rows.prediction.selection).toBe('session')
    expect(secretaryConversationModels({ kind: 'topic', id: topic }).rows.prediction.selection).toBe(target)
    expect(secretaryConversationModels({ kind: 'default' }).previews).toContainEqual(
      { sessionId: topic, prediction: target, compaction: 'session' })
    expect(() => set('topic', 'inherit', topic)).toThrow('变化')
    set('default', 'session', undefined, 'inherit')
    expect(secretaryConversationModels({ kind: 'topic', id: topic }).rows.prediction.effective).toBe(target)
    expect(set('topic', 'parent', topic, target).rows.prediction.effective).toBe('session')
    expect(set('chief', target, undefined, 'parent', 'compaction').rows.compaction.effective).toBe(target)
    expect(readAuxiliarySettings()).toMatchObject({
      tasks: { research: { mode: 'original' } }, modelTiers: { fast: { provider: 'api_local', modelId: 'fixture' } },
    })
    expect(readAuxiliarySettings().scopes).toEqual({
      'session:unrelated': { prediction: { mode: 'session' } },
      secretary: { prediction: { mode: 'session' } },
      'secretary:specialist:web': { prediction: { mode: 'session' } },
      'secretary:chief': { compaction: { mode: 'model', target: { provider: 'api_local', modelId: 'fixture' } } },
    })
    await expect(secretaryRequest('conversationModels', { kind: 'chief' })).rejects.toThrow()
  })

  it('mounts only the generation manuals for tools admitted to the current secretary topic', async () => {
    const { saveCapabilitySettings } = await import('../workspace/capability-catalog')
    const { sessionId } = await secretaryRequest('newTopic', {}) as { sessionId: string }
    const enabledSkills = ['hbs-image-generation', 'hbs-video-generation', 'hbs-3d-generation']
    for (const [tool, guide] of [['generate_video', 'hbs-video-generation'], ['generate_3d', 'hbs-3d-generation']] as const) {
      await secretaryRequest('saveTopicConfig', { sessionId, allowedTools: [tool], enabledSkills })
      expect(secretaryAssembly(sessionId, getSessionMetadata(sessionId)!)).toMatchObject({
        tools: [tool, 'skills_list', 'skills_read'], enabledSkills: [guide],
      })
      const assembly = await resolveSessionRuntimeAssemblyForDispatch(sessionId)
      expect(assembly?.promptParts.skills).toMatchObject({ skillCount: 1, content: expect.stringContaining(guide) })
      expect(assembly?.promptParts.skills.content).not.toContain('# HBS')
    }
    saveCapabilitySettings({ kind: 'skill', ids: ['hbs-3d-generation'], rules: [], surfaceIds: [] })
    const restricted = await resolveSessionRuntimeAssemblyForDispatch(sessionId)
    expect(restricted?.promptParts.skills.skillCount).toBe(0)
    expect(restricted?.permittedTools).toContain('generate_3d')
  })

  it('persists independent topic overrides, mounts manuals for admitted tools and enforces role ownership', async () => {
    await createWebSpecialist()
    const chief = chiefSession()
    const { sessionId: topic } = await secretaryRequest('newTopic', {}) as { sessionId: string }
    await secretaryRequest('saveTopicConfig', {
      sessionId: topic, model: 'api_office::topic', voice: 'topic-voice',
      allowedTools: ['secretary_specialists', 'secretary_avatar', 'send_voice_message', 'publish_ui'],
      enabledSkills: ['proofread'], mcpServers: ['notes'], defaultWorkspacePath: storage.root,
    })
    const role = secretaryAssembly(topic, getSessionMetadata(topic)!)
    expect(role).toMatchObject({ enabledSkills: ['proofread', 'hbs-generative-ui'], mcp: ['notes'] })
    expect(role.tools).toEqual(expect.arrayContaining(['skills_list', 'skills_read', 'send_voice_message']))
    expect(secretaryAdmissionRoute(topic).preferredModelId).toBe('api_office::topic')
    expect(await secretaryRequest('callContact', { sessionId: topic })).toMatchObject({ voice: 'topic-voice' })
    const invoke = (id: string, name: string, args: Record<string, string>) => {
      const tool = createSecretaryTools(id, secretaryAssembly(id, getSessionMetadata(id)!).tools, getMainSessionRuntimeAuthorityGeneration(id)).find(item => item.name === name)!
      return tool.execute({ sessionId: id, turnId: 't', callId: 'c', arguments: args, signal: new AbortController().signal, modelTurn: 1 })
    }
    await expect(invoke(topic, 'secretary_specialists', { action: 'save', name: 'Nested', description: 'Skip' })).rejects.toThrow('主秘书')
    await expect(invoke(topic, 'secretary_avatar', { action: 'set_preset', specialistId: 'web', presetId: 'preset:blue' })).rejects.toThrow('主秘书')
    await expect(invoke(topic, 'secretary_avatar', { action: 'set_preset', presetId: 'preset:unknown' })).rejects.toThrow('未知预设')
    await invoke(topic, 'secretary_avatar', { action: 'set_preset', presetId: 'preset:blue' })
    expect(await secretaryRequest('listThreads', {})).toContainEqual(expect.objectContaining({ sessionId: topic, avatar: 'preset:blue' }))
    await invoke(chief, 'secretary_avatar', { action: 'set_preset', specialistId: 'web', presetId: 'preset:blue' })
    await secretaryRequest('saveSpecialist', { id: 'reviewer', name: 'Review', description: 'Review docs', allowedTools: ['manage_plugins'] })
    const { sessionId: member } = await secretaryRequest('openSpecialist', { id: 'reviewer' }) as { sessionId: string }
    expect(secretaryAssembly(member, getSessionMetadata(member)!)).toMatchObject({
      enabledSkills: ['hbs-plugin-author'], tools: ['manage_plugins', 'skills_list', 'skills_read'],
    })
    await secretaryRequest('deleteSpecialist', { id: 'reviewer' })
    expect(getDb().prepare('SELECT slot FROM secretary_sessions WHERE id=?').pluck().get(member)).toBe(null)
    await secretaryRequest('deleteSpecialist', { id: 'web' })
    await expect(secretaryRequest('deleteSpecialist', { id: 'web' })).rejects.toThrow('分身不存在')
  })

  it('reads legacy role documents and preserves historical SQL data and disabled device grants', async () => {
    const store = secretaryStore(), profileFile = path.join(store.root, 'profile.json')
    const legacy = { ...JSON.parse(fs.readFileSync(profileFile, 'utf8')), momentsMode: 'obsolete', futureField: { keep: true } }
    fs.writeFileSync(profileFile, JSON.stringify(legacy))
    store.db.exec("CREATE TABLE secretary_moments(id TEXT PRIMARY KEY, text TEXT); INSERT INTO secretary_moments VALUES('old','历史动态')")
    const { SecretaryStore } = await import('./secretary-store')
    const reopened = new SecretaryStore(store.db, store.root)
    expect(reopened.profile()).not.toHaveProperty('momentsMode')
    reopened.saveProfile({ defaultWorkspacePath: storage.root })
    expect(JSON.parse(fs.readFileSync(profileFile, 'utf8')).futureField).toEqual({ keep: true })
    expect(store.db.prepare('SELECT text FROM secretary_moments').pluck().get()).toBe('历史动态')
    store.db.prepare('INSERT INTO secretary_specialists VALUES(?,?)').run('legacy', JSON.stringify({
      id: 'legacy', name: '旧分身', description: '办公', momentsMode: 'legacy', allowedTools: ['browser'], explicitTools: true,
    }))
    const snapshot = await secretaryRequest('snapshot', {}) as HbsAssistantHubSnapshot
    const legacyMember = snapshot.specialists.find(member => member.id === 'legacy')
    expect(legacyMember?.allowedTools).toEqual(['browser'])
    expect(legacyMember).not.toHaveProperty('momentsMode')
    expect(snapshot.resolvedDefaultWorkspacePath).toBe(storage.root)
  })

  it('shows the same tool groups in secretary settings and capability choices', async () => {
    const settings = await secretaryRequest('settings', {}) as { toolGroups: { tools: { id: string }[] }[] }
    expect(settings.toolGroups).toHaveLength(6)
    const ids = settings.toolGroups.flatMap(group => group.tools.map(tool => tool.id))
    for (const excluded of ['file_write', 'skills_read', 'schedule', 'create_plan', 'get_resource_index']) expect(ids).not.toContain(excluded)
    expect(ids).toEqual(expect.arrayContaining([
      'manage_plugins', 'configure_provider', 'secretary_profile', 'view_image',
      'secretary_avatar', 'publish_ui', 'secretary_handoff_coding', 'secretary_reaction',
    ]))
    const { resolveHostBoundWorkspaceBinding } = await import('../chat/dispatch/chat-dispatch-support')
    const chief = chiefSession(), binding = resolveHostBoundWorkspaceBinding(chief, undefined, getSessionMetadata(chief))
    expect(binding?.canonicalPath).toBeTruthy()
    expect(fs.statSync(binding!.canonicalPath).isDirectory()).toBe(true)
    expect(settings.toolGroups.flatMap(group => group.tools)).toContainEqual(expect.objectContaining({ id: 'secretary_presence' }))
    expect(await secretaryRequest('capabilityChoices', {})).toMatchObject({
      toolGroups: settings.toolGroups, tools: expect.arrayContaining(['web_search']), skills: expect.any(Array), mcpServers: expect.any(Array),
    })
  })

  it('searches complete visible history across chief chapters with stable paging and category and date filters', async () => {
    await createWebSpecialist()
    const old = chiefSession()
    const { sessionId } = await secretaryRequest('newChapter', {}) as { sessionId: string }
    const { sessionId: web } = await secretaryRequest('openSpecialist', { id: 'web' }) as { sessionId: string }
    const rich = getDb().prepare('INSERT INTO secretary_rich VALUES(?,?,?,?,?,?)')
    const insert = getDb().prepare('INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence,metadata) VALUES(?,?,?,?,?,?,?,?)')
    insert.run('old-link', old, 'assistant', '行程 https://example.com', 1, 1, 1, null)
    insert.run('deleted', sessionId, 'user', '行程', 2, 1, 1, null)
    insert.run('incomplete', sessionId, 'assistant', '行程', 3, 0, 2, null)
    insert.run('internal', sessionId, 'user', '行程', 3, 1, 3, JSON.stringify({ hbsVoiceDelegatedTurnV1: { internal: true, schemaVersion: 1 } }))
    insert.run('other', web, 'user', '行程', 2, 1, 1, null)
    await secretaryRequest('socialMessage', { sessionId, id: 'deleted', action: 'hide' })
    const search = (options: Record<string, unknown> = {}) => secretaryRequest('searchHistory', { sessionId, ...options }) as Promise<HbsAssistantHistorySearchPage>
    expect((await search({ query: '行程' })).results.map(m => m.id)).toEqual(['old-link'])
    rich.run('photo', old, 'user', 4, 'text', JSON.stringify({ files: [{ type: 'image', name: 'pic.jpg', mimeType: 'image/jpeg' }] }))
    rich.run('file', sessionId, 'user', 5, 'text', JSON.stringify({ files: [{ type: 'file', name: '行程.pdf', mimeType: 'application/pdf' }] }))
    rich.run('voice', old, 'assistant', 6, 'voice', JSON.stringify({ transcript: '行程', durationMs: 1200 }))
    for (const [category, id] of [['media', 'photo'], ['files', 'file'], ['voice_calls', 'voice'], ['links', 'old-link']]) {
      expect((await search({ category })).results.map(m => m.id)).toEqual([id])
    }
    expect((await search({ dateFrom: 4, dateTo: 5 })).results.map(m => m.id)).toEqual(['file', 'photo'])
    rich.run('call-record', old, 'assistant', 8, 'call', JSON.stringify({
      outcome: 'completed', transcript: [{ role: 'assistant', text: '暗号是木棉' }, { role: 'user', text: '（已接收语音）' }],
    }))
    expect((await search({ category: 'voice_calls', query: '木棉' })).results).toMatchObject([{ id: 'call-record', text: '暗号是木棉' }])
    expect((await search({ query: '已接收语音' })).results).toEqual([])
    for (let i = 0; i < 70; i++) rich.run('sticker-' + i, i % 2 ? sessionId : old, 'user', 9, 'sticker', '{"id":"ok","name":"收到"}')
    const first = await search({ category: 'stickers' })
    expect(first.cursor).toBeTypeOf('string')
    const second = await search({ category: 'stickers', cursor: first.cursor })
    expect(new Set([...first.results, ...second.results].map(m => m.id)).size).toBe(70)
    expect(second.cursor).toBeNull()
    expect((await search({ sessionId: web })).results.map(m => m.id)).toEqual(['other'])
    await expect(search({ cursor: '{}' })).rejects.toThrow()
  })

  it('persists video routing without dropping existing config fields', async () => {
    const { loadConfig, updateConfig, saveModalitySettings, loadModalitySettings } = await import('../config/config-store')
    updateConfig(() => ({ videoGenerationSettings: { futureOption: 'retained' } }))
    const videoGeneration = { execution: 'api_video', channelId: 'api_video', model: 'local-v1' }
    expect(saveModalitySettings({ videoGeneration })).toMatchObject({ videoGeneration })
    expect(loadModalitySettings()).toMatchObject({ videoGeneration })
    expect(loadConfig(['videoGenerationSettings']).videoGenerationSettings).toMatchObject({ futureOption: 'retained' })
    saveModalitySettings({ videoGeneration: { execution: 'off' } })
    expect(loadModalitySettings().videoGeneration).toEqual({ execution: 'off' })
    expect(loadConfig(['videoGenerationSettings']).videoGenerationSettings).toMatchObject({ futureOption: 'retained' })
  })

  it('reads original CAS text around a hit only inside the calling contact history', async () => {
    await createWebSpecialist()
    const old = chiefSession(), db = getDb()
    const { sessionId } = await secretaryRequest('newChapter', {}) as { sessionId: string }
    const { sessionId: other } = await secretaryRequest('openSpecialist', { id: 'web' }) as { sessionId: string }
    const body = '历史原文'.repeat(140)
    const metadata = JSON.stringify({
      providerWebCitations: {
        schemaVersion: 1, contentLength: body.length, contentFingerprint: webCitationContentFingerprint(body),
        citations: [{ offset: 4, source: { title: '旧链接', url: 'https://example.org/report', favicon: 'file:///bad.png' } }],
      },
    })
    const row = encodeHarnessMessageToHbsDbMessage(old, {
      id: 'target', createdAt: 3, role: 'assistant', content: [{ type: 'text', text: body }],
      modelMetadata: [{ kind: 'hbs_provider_metadata', value: JSON.parse(metadata) }],
    })
    const packed = packSessionTexts(row)
    expect(packed.blobs.size).toBeGreaterThan(0)
    const insert = db.prepare('INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence,metadata) VALUES(?,?,?,?,?,1,?,?)')
    db.transaction(() => {
      insert.run('before', old, 'user', '查找', 1, 1, null)
      insert.run('hidden', old, 'user', '隐私', 2, 2, null)
      insert.run('target', old, 'assistant', packed.row.content, 3, 3, packed.row.metadata)
      retainSessionTexts(db, [old, 'target'], packed.blobs)
      insert.run('after', old, 'user', '谢谢', 4, 4, null)
      db.prepare('INSERT INTO secretary_message_flags(session,id,hidden) VALUES(?,?,1)').run(old, 'hidden')
    })()
    const page = await secretaryHistoryTool(sessionId, { action: 'search', category: 'links', query: '旧链接', limit: 1 })
    expect(page).toMatchObject({ results: [{ messageId: 'target', chapterSessionId: old }], cursor: expect.any(String) })
    const context = await secretaryHistoryTool(sessionId, { action: 'read_context', messageId: 'target', chapterSessionId: old })
    expect(context).toMatchObject({
      messages: [{ id: 'before' }, { id: 'target', text: body, sources: [{ domain: 'example.org' }], citations: [{ endOffset: 4 }] }, { id: 'after' }],
    })
    expect(JSON.stringify(context)).not.toContain('file:///bad.png')
    for (const actor of [other, (await secretaryRequest('newTopic', { name: '事项' }) as { sessionId: string }).sessionId]) {
      await expect(secretaryHistoryTool(actor, { action: 'read_context', messageId: 'target', chapterSessionId: old })).rejects.toThrow()
      expect(await secretaryHistoryTool(actor, { action: 'search', query: '历史原文' })).toMatchObject({ results: [] })
    }
  })

  it('keeps host compaction independent from the cold history settings', async () => {
    const id = chiefSession(), store = secretaryStore()
    store.saveProfile({ recentMessageCount: 0, recentActivityCount: 2, historyTokenBudget: 1500, activityIdleMinutes: 5 })
    expect(store.profile()).toMatchObject({ recentMessageCount: 0, recentActivityCount: 2, historyTokenBudget: 1500, activityIdleMinutes: 5 })
    expect(() => store.saveProfile({ activityIdleMinutes: 0 })).toThrow()
    expect(() => store.saveProfile({ historyTokenBudget: -1 })).toThrow()
    expect((await resolveSessionRuntimeAssemblyForDispatch(id))?.runtimeContextPolicy.compaction).toMatchObject({ mode: 'host_summary' })
  })

  it('resolves the private execution root and rejects traversal and junction escapes', async () => {
    const sessionId = chiefSession()
    const { resolveMainSessionExecutionDirectory } = await import('../tools/permissions/session-execution-directory')
    const { canonicalPath } = resolveMainSessionExecutionDirectory(sessionId)
    const workspace = path.join(storage.root, 'registered')
    fs.mkdirSync(workspace)
    const { registerCollaborationWorkspace } = await import('../harness/sessions/session-collaboration-workspaces')
    await registerCollaborationWorkspace(workspace, false)
    secretaryStore().saveProfile({ defaultWorkspacePath: workspace })
    fs.writeFileSync(path.join(workspace, 'book.txt'), 'book')
    fs.writeFileSync(path.join(canonicalPath, 'notes.txt'), 'notes')
    const other = path.join(storage.root, 'outside')
    fs.mkdirSync(other)
    fs.writeFileSync(path.join(other, 'private.txt'), 'private')
    fs.symlinkSync(other, path.join(canonicalPath, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    getDb().prepare('INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence) VALUES(?,?,?,?,?,1,?)').run('refs', sessionId, 'assistant', 'notes.txt', 1, 1)
    const request = { sessionId, messageId: 'refs' }
    expect(await secretaryRequest('resolveFileReferences', { ...request, candidates: ['book.txt'] })).toMatchObject([{ resolved: true, displayPath: path.join(workspace, 'book.txt') }])
    const candidates = ['notes.txt', path.join('link', 'private.txt'), '../outside/private.txt', path.join(other, 'private.txt')]
    expect(await secretaryRequest('resolveFileReferences', { ...request, candidates })).toMatchObject([
      { resolved: true, displayName: 'notes.txt' }, { resolved: false }, { resolved: false }, { resolved: false },
    ])
    expect(await secretaryRequest('actOnFileReference', { ...request, candidate: 'notes.txt', action: 'preview', startLine: 1, endLine: 1 }))
      .toMatchObject({ url: expect.stringMatching(/^hbs-media:/u), startLine: 1, endLine: 1 })
  })

  it.skipIf(['ffmpeg', 'ffprobe'].some(command => spawnSync(command, ['-version'], { windowsHide: true }).status !== 0))(
    'delivers leased secretary audio and video from media_read to a second model request without other tools',
    async () => {
      const { createHarnessCore } = await import('@hongbaoshu/harness-core')
      const { createChatAttachmentReadAddress } = await import('@shared/contracts/chatAttachmentRead')
      const { readSessionFileAttachments } = await import('../persistence/database/session-file-attachments')
      const { createHbsHarnessSessionReadToolBinding, createHbsHarnessProgrammaticToolBinding } = await import('../harness/chat/hbs-harness-workspace-runtime-tools')
      const { GoogleGenerateContentProvider } = await import('../providers/google-generate-content/provider')
      const { clearGeminiUploadedFilesCacheForTesting } = await import('../providers/google-generate-content/wire-client')
      const sessionId = chiefSession(), enqueue = vi.fn()
      const audio = path.join(storage.root, 'sample.wav'), video = path.join(storage.root, 'sample.mp4')
      execFileSync('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x48:r=5:d=1', '-f', 'lavfi', '-i', 'sine=duration=1',
        '-map', '0:v', '-c:v', 'mpeg4', video, '-map', '1:a', '-ar', '16000', audio,
      ], { windowsHide: true })
      const controller = new AbortController(), leases = new ExtensionFileLeases('secretary', controller.signal)
      const grants = await leases.grant([audio, video], () => {})
      bindSecretaryQueue(enqueue)
      secretaryStore().saveProfile({ allowedTools: ['media_read'] })
      await secretaryRequest('sendMessage', { sessionId, requestId: 'watch', text: '看一看', attachments: grants.map(grant => ({ type: 'file', leaseId: grant.leaseId })) },
        undefined, undefined, leases.open.bind(leases))
      const files = enqueue.mock.lastCall![4]
      const row = encodeHarnessMessageToHbsDbMessage(sessionId, {
        id: 'watch:input', role: 'user', createdAt: 1, content: [],
        metadata: createHbsHarnessCoreUserMetadata({ displayContent: '看一看', userMessageId: 'watch:input', attachments: files }),
      })
      getDb().prepare('INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence,attachments,metadata) VALUES(?,?,?,?,?,1,?,?,?)')
        .run(row.id, sessionId, 'user', row.content, 1, 1, row.attachments, row.metadata)
      const paths = readSessionFileAttachments(sessionId).map(file => createChatAttachmentReadAddress(file.attachmentId))
      expect(paths).toHaveLength(2)
      const tools = (await resolveSessionRuntimeAssemblyForDispatch(sessionId))!.permittedTools
      expect(tools).toEqual(['media_read'])
      const turnId = 'watch-turn'
      const reader = createHbsHarnessSessionReadToolBinding({
        sessionId, turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
        providerMediaReadRoute: 'google', providerMultimodalFileSupport: true, sessionFileReadEnabled: false, sessionMediaReadEnabled: true,
      })
      const binding = createHbsHarnessProgrammaticToolBinding(reader, false, undefined, { secretaryTools: tools, secretaryMediaReadRoute: 'google' })
      const bodies: ReturnType<typeof import('../providers/google-generate-content/harness-model').createGoogleGenerateContentWireRequest>[] = []
      const uploads: Buffer[] = []
      const origin = 'https://generativelanguage.googleapis.com'
      clearGeminiUploadedFilesCacheForTesting()
      const provider = new GoogleGenerateContentProvider({ provider: 'google', apiKey: 'simulated', model: 'gemini-4-carbon', store: false },
        async (url, init) => {
          if (String(url).endsWith('/upload/v1beta/files')) return new Response(null, { headers: { 'x-goog-upload-url': origin + '/finalize' } })
          if (String(url).endsWith('/finalize')) {
            uploads.push(Buffer.from(await new Response(init!.body).arrayBuffer()))
            return Response.json({ file: { uri: origin + '/v1beta/files/clip', state: 'ACTIVE' } })
          }
          bodies.push(await new Response(init!.body).json())
          const parts = bodies.length === 1
            ? paths.map((address, index) => ({ functionCall: { id: 'read-' + index, name: 'media_read', args: { path: address, start_sec: 0.2, end_sec: 0.6 } } }))
            : [{ text: 'done' }]
          const reply = { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts } }] }
          return new Response('data: ' + JSON.stringify(reply) + '\r\n\r\n', { headers: { 'content-type': 'text/event-stream' } })
        })
      try {
        const core = createHarnessCore({ compactor: null, model: provider.harnessModel, resolveTools: binding.resolveTools })
        const events = []
        for await (const event of core.runTurn({ sessionId, turnId, message: [{ type: 'text', text: '看一看' }] })) events.push(event)
        expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
        expect(bodies).toHaveLength(2)
        const responses = bodies[1]!.contents.flatMap(message => message.parts).flatMap(part => part.functionResponse?.parts ?? [])
        expect(responses).toEqual(expect.arrayContaining([
          expect.objectContaining({
            inlineData: { displayName: 'sample.wav', mimeType: 'audio/wav', data: fs.readFileSync(audio).toString('base64') },
            audioMetadata: { startOffset: '0.2s', endOffset: '0.6s' },
          }),
          expect.objectContaining({
            fileData: { displayName: 'sample.mp4', mimeType: 'video/mp4', fileUri: origin + '/v1beta/files/clip' },
            videoMetadata: expect.objectContaining({ startOffset: '0.2s', endOffset: '0.6s' }),
          }),
        ]))
        expect(uploads).toEqual([fs.readFileSync(video)])
      } finally { controller.abort(); provider.destroy(); clearGeminiUploadedFilesCacheForTesting() }
    },
  )

  it('retains only the originating document lease and streams its stored attachment', async () => {
    const id = chiefSession(), enqueue = vi.fn()
    bindSecretaryQueue(enqueue)
    const file = path.join(storage.root, 'sample.mp4')
    fs.writeFileSync(file, Buffer.from('000000106674797069736f6d', 'hex'))
    fs.truncateSync(file, 26 * 1024 * 1024)
    const a = new ExtensionFileLeases('a', new AbortController().signal), b = new ExtensionFileLeases('b', new AbortController().signal)
    const [lease] = await a.grant([file], () => {})
    const input = { sessionId: id, requestId: 'leased', text: '', attachments: [{ type: 'file', leaseId: lease!.leaseId }] }
    await expect(secretaryRequest('sendMessage', input, undefined, undefined, b.open.bind(b))).rejects.toThrow()
    await expect(secretaryRequest('sendMessage', { ...input, attachments: [{ ...input.attachments[0], content: '' }] }, undefined, undefined, a.open.bind(a))).rejects.toThrow()
    expect(enqueue).not.toHaveBeenCalled()
    await secretaryRequest('sendMessage', input, undefined, undefined, a.open.bind(a))
    const files = enqueue.mock.lastCall![4]
    expect(files).toMatchObject([{ content: '', name: 'sample.mp4', mimeType: 'video/mp4', storedFile: { byteLength: 26 * 1024 * 1024 } }])
    const row = encodeHarnessMessageToHbsDbMessage(id, {
      id: 'leased:input', role: 'user', createdAt: 1, content: [],
      metadata: createHbsHarnessCoreUserMetadata({ displayContent: '', userMessageId: 'leased:input', attachments: files }),
    })
    getDb().prepare('INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence,attachments,metadata) VALUES(?,?,?,?,?,1,?,?,?)')
      .run(row.id, id, 'user', row.content, 1, 1, row.attachments, row.metadata)
    const { readSessionFileAttachment } = await import('../persistence/database/session-file-attachments')
    expect(readSessionFileAttachment(id, { messageId: 'leased:input', attachmentIndex: 0 })).toMatchObject({ storedFile: files[0].storedFile })
    expect(await secretaryRequest('media', { sessionId: id, id: 'leased:input', index: 0 })).toMatchObject({ url: expect.stringMatching(/^hbs-media:/u), mimeType: 'video/mp4' })
    const { liveVoiceSessionManager } = await import('../voice/live-voice-session-service')
    const inCall = vi.spyOn(liveVoiceSessionManager, 'hasSessionCall').mockReturnValue(true)
    try {
      await secretaryRequest('sendMessage', { ...input, requestId: 'during-call' }, undefined, undefined, a.open.bind(a))
      expect(enqueue).toHaveBeenCalledOnce()
      const rich = getDb().prepare('SELECT payload FROM secretary_rich WHERE session=? AND id=?').pluck().get(id, 'during-call:input')
      expect(JSON.parse(String(rich)).files).toMatchObject([{ name: 'sample.mp4', storedFile: { byteLength: 26 * 1024 * 1024 } }])
      expect(await secretaryRequest('media', { sessionId: id, id: 'during-call:input', index: 0 })).toMatchObject({ url: expect.stringMatching(/^hbs-media:/u) })
    } finally { inCall.mockRestore() }
  })

  it('registers an animated GIF from the private execution directory and retains its frames after removing the collection entry', async () => {
    const sessionId = chiefSession()
    const { resolveMainSessionExecutionDirectory } = await import('../tools/permissions/session-execution-directory')
    const file = path.join(resolveMainSessionExecutionDirectory(sessionId).canonicalPath, 'reaction.gif')
    const frame = '2c0000000001000100000202440100'
    const bytes = Buffer.from('47494638396101000100800000000000ffffff' + frame + frame + '3b', 'hex')
    fs.writeFileSync(file, bytes)
    const image = await import('./secretary-sticker-image'), avatar = await import('./secretary-avatar')
    const generated = 'data:image/png;base64,iVBORw0KGgo=', pngBytes = Buffer.from('89504e470d0a1a0a', 'hex')
    const fit = vi.spyOn(image, 'fitGeneratedSticker').mockReturnValue(pngBytes)
    const model = vi.spyOn(avatar, 'generateSecretaryAvatar').mockResolvedValue({ avatar: generated })
    try {
      const png = await secretaryRequest('makeSticker', { sessionId, action: 'create_from_prompt', prompt: '春天的小青蛙', name: '春天', tags: '开心' }) as { id: string }
      expect(model).toHaveBeenCalledWith(sessionId, '春天的小青蛙', true)
      expect(fit).toHaveBeenCalledWith(generated)
      expect(fs.readFileSync(path.join(secretaryStore().root, 'media', png.id.slice(6)))).toEqual(pngBytes)
    } finally { model.mockRestore(); fit.mockRestore() }
    const sticker = await secretaryRequest('makeSticker', { sessionId, action: 'save_from_file', name: '点头', tags: '收到', path: file, send: true }) as { id: string }
    expect(fs.readFileSync(path.join(secretaryStore().root, 'media', sticker.id.slice(6)))).toEqual(bytes)
    expect(await secretaryRequest('stickerCatalog', { query: '点头' })).toMatchObject([{ id: sticker.id, animated: true, caption: '点头' }])
    expect(await secretaryRequest('inspectSticker', { id: sticker.id })).toMatchObject({ entry: { animated: true }, image: expect.stringMatching(/^iVBOR/u) })
    await secretaryRequest('deleteSticker', sticker)
    expect(await secretaryRequest('stickerCatalog', {})).not.toContainEqual(expect.objectContaining({ id: sticker.id }))
    expect(await secretaryRequest('readMessages', { sessionId })).toMatchObject({ messages: [{ sticker: { id: sticker.id, name: '点头' } }] })
    expect(await secretaryRequest('media', { sessionId, id: sticker.id, sticker: true })).toMatch(/^hbs-media:/u)
  })

  it('isolates bad contributions, paths and foreign app targets', () => {
    const diagnostics: ExtensionDiagnostic[] = []
    const result = projectExtensionContributions({
      schemaVersion: 1,
      contributes: {
        apps: [{ id: 'connector', entry: 'index.html', title: 'Connector' }],
        assistantExtensions: {
          specialists: [{ id: 'ok', name: 'Web', description: 'Read news' }, { id: 'bad', name: 'bad', description: 'bad', promptPath: '../private.md' }],
          routineTemplates: [{ id: 'watch', title: 'Watch', prompt: 'Check', watchMode: true }, { id: 'invalid', title: 'Empty' }],
          stickers: [{ id: 'wave', name: '挥手', path: 'images/wave.png' }, { id: 'outside', name: '无效', path: '../outside.png' }],
          telephonyProviders: [{ id: 'sip', name: 'SIP' }],
          cards: [{ id: 'ok', title: 'Bridge', action: { type: 'open-popover', appId: 'connector' } }, { id: 'bad', title: 'Other', action: { type: 'open-app', appId: 'outside' } }],
        },
      },
    }, diagnostics)
    expect(diagnostics.map(d => d.component)).toEqual([
      'assistantExtensions.specialists:bad', 'assistantExtensions.routineTemplates:invalid',
      'assistantExtensions.stickers:outside', 'assistantExtensions.cards:bad',
    ])
    expect(result.assistantExtensions?.stickers).toEqual([{ id: 'wave', name: '挥手', path: 'images/wave.png' }])
    expect(result.assistantExtensions?.cards?.map(c => c.id)).toEqual(['ok'])
    expect(result.assistantExtensions?.specialists?.map(s => s.id)).toEqual(['ok'])
  })

  it('opens one chief with a workspace-free grant, separate chapters and specialist tools', async () => {
    await createWebSpecialist()
    await secretaryRequest('saveSpecialist', {
      id: 'desktop', name: '本机与系统分身', description: '操作桌面',
      allowedTools: ['run_command', 'task_output', 'view_image', 'file_read', 'secretary_handoff_coding'],
    })
    const manager = getExtensionManager(), pkg = (await manager.list()).extensions[0]
    expect(pkg.contributes.settingsPage).toBe('assistantHubV1')
    expect(pkg.contributes.widgets).toHaveLength(1)
    expect(pkg.contributes.actions).toHaveLength(0)
    const page = await manager.readAppDocument(pkg.id, 'secretary', { workbench: { sessionId: null, workspaceId: null, workspacePath: null } })
    expect(page.capabilities).toMatchObject({ assistantHubV1: 'read-write', browserV1: 'read-write' })
    expect(page.workbenchResourceScopes?.assistantHubV1).toBe('workbench')
    const chief = chiefSession()
    expect(chiefSession()).toBe(chief)
    updateModelTuning({ rules: [{ id: 'personal', modelMatchers: ['desk::claude-4'], customInstructions: 'Secretary voice.', samplingParameters: { temperature: 0.4 } }] })
    const route = { backendType: 'native_agent', apiProvider: 'desk', model: 'claude-4' }
    const assembly = await resolveSessionRuntimeAssemblyForDispatch(chief, { workspacePath: path.resolve('.'), route })
    expect(assembly).toMatchObject({ secretarySession: true, samplingParameters: { temperature: 0.4 }, modelTuning: { family: 'claude' } })
    const envelope = buildChatDispatchSystemPromptEnvelope(assembleRuntimeSystemPromptParts(assembly, {}), { personaSections: assembly?.promptParts.sections, modelTuning: assembly?.modelTuning })
    expect(envelope.effectivePromptSegments).toContainEqual(expect.objectContaining({ category: 'model-tuning', content: expect.stringContaining('Secretary voice.') }))
    expect(envelope.effectivePromptSegments).toContainEqual(expect.objectContaining({ category: 'extension-role', source: 'secretary.identityText' }))
    expect(envelope.systemPrompt).not.toContain('### 基础协作身份')
    expect(assembly?.permittedTools).toContain('secretary_call_user')
    expect(assembly?.permittedTools).toEqual(expect.arrayContaining(['view_image', 'file_read']))
    expect(assembly?.permittedTools).not.toContain('file_write')
    expect(assembly?.permittedTools).not.toContain('exec_command')
    expect(assembly?.systemPromptAppend).not.toContain(path.resolve('.'))
    await secretaryRequest('saveMemory', { id: 'color', topic: 'preferences', text: '喜欢青色' })
    const afterMemory = await resolveSessionRuntimeAssemblyForDispatch(chief)
    expect(afterMemory?.promptParts.memoryIndex).toContain('喜欢青色')
    expect(afterMemory?.systemPromptAppend).not.toContain('喜欢青色')
    const { sessionId } = await secretaryRequest('openSpecialist', { id: 'web' }) as { sessionId: string }
    expect(sessionId).not.toBe(chief)
    const specialist = await resolveSessionRuntimeAssemblyForDispatch(sessionId)
    expect(specialist?.permittedTools).toEqual(expect.arrayContaining(['web_search', 'view_image', 'file_read']))
    expect(specialist?.permittedTools).not.toContain('file_write')
    expect(specialist?.permittedTools).not.toContain('secretary_memory')
    const { sessionId: desktopId } = await secretaryRequest('openSpecialist', { id: 'desktop' }) as { sessionId: string }
    const desktopSpecialist = await resolveSessionRuntimeAssemblyForDispatch(desktopId)
    expect(desktopSpecialist?.permittedTools).toEqual(expect.arrayContaining(['view_image', 'file_read']))
    expect(desktopSpecialist?.permittedTools).not.toContain('file_write')
    expect(chiefSession(true)).not.toBe(chief)
    expect(getSessionMetadata(chief)).toMatchObject({ sessionProfile: 'secretary-chief', workspaceContext: 'disabled' })
  })

  it('updates existing chief, topic and specialist routes and removes overrides without resetting history', async () => {
    await createWebSpecialist()
    const chief = chiefSession()
    const { sessionId: topic } = await secretaryRequest('newTopic', { name: 'Trip' }) as { sessionId: string }
    const { sessionId: web } = await secretaryRequest('openSpecialist', { id: 'web' }) as { sessionId: string }
    await secretaryRequest('updateProfile', { defaultModel: 'api_channel-a::shared', defaultThinkingTier: 'low', voice: 'Kore' })
    for (const id of [chief, topic, web]) {
      expect(getSessionMetadata(id)).toMatchObject({ preferredApiProvider: 'channel-a', preferredModelId: 'api_channel-a::shared', preferredThinkingTier: 'low' })
    }
    const member = { id: 'web', name: 'Web', description: 'Browse' }
    await secretaryRequest('saveSpecialist', { ...member, model: 'api_channel-b::shared', preferredThinkingTier: 'high' })
    await secretaryRequest('updateProfile', { defaultModel: 'api_channel-c::new' })
    expect(secretaryAdmissionRoute(web)).toMatchObject({ preferredApiProvider: 'channel-b', preferredThinkingTier: 'high' })
    await secretaryRequest('saveSpecialist', member)
    expect(getSessionMetadata(web)).toMatchObject({ preferredApiProvider: 'channel-c', preferredThinkingTier: 'low' })
    expect(await secretaryRequest('settings', {})).toMatchObject({ profile: { voice: 'Kore' }, defaultModel: 'api_channel-c::new' })
    const chosen = readCallVoice(secretaryVoiceChoice('google', 'Kore'))
    expect(chosen.forProvider('google')).toBe('Kore')
    expect(chosen.forProvider('openai')).toBeUndefined()
    expect(readCallVoice('legacy').forProvider('google')).toBe('legacy')
    expect(chiefSession()).toBe(chief)
  })

  it('keeps the public contact list, live history, generation and identity scoped to the selected contact', async () => {
    await createWebSpecialist()
    const run = vi.fn(), events = vi.fn(), release = subscribeSecretaryIM(events)
    bindSecretaryQueue(run)
    const topic = await secretaryRequest('newTopic', { name: '行程' }) as { sessionId: string }
    const list = await secretaryRequest('listThreads', {}) as HbsAssistantThread[]
    const chief = list[0], web = list.find(item => item.id === 'web')!
    expect(chief.kind).toBe('chief')
    expect(list).toHaveLength(3)
    expect(list.find(item => item.sessionId === topic.sessionId)?.name).toBe('行程')
    expect(listRendererSessionIndex().filter(item => list.some(contact => contact.sessionId === item.id)).map(item => item.sessionKind)).toEqual(Array(list.length).fill('secretary'))
    try {
      const sessionId = web.sessionId
      await secretaryRequest('sendMessage', { sessionId, requestId: 'request', text: '你好', attachments: [] })
      expect(run).toHaveBeenCalledWith(sessionId, 'request', '你好', undefined, [])
      secretaryStream(sessionId, 'reply', { delta: '正在' })
      secretaryStream(sessionId, 'reply', { tool: 'web_search', delta: '查找' })
      expect(events).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId, tool: 'web_search', type: 'stream' }))
      expect(await secretaryRequest('readMessages', { sessionId })).toMatchObject({ messages: [] })
      expect(await secretaryRequest('readMessages', { sessionId: chief.sessionId })).toMatchObject({ messages: [] })
      await secretaryRequest('updateContact', { sessionId, name: '小蓝', avatar: 'preset:blue' })
      expect(await secretaryRequest('listThreads', {})).toContainEqual(expect.objectContaining({ id: 'web', name: '小蓝', avatar: 'preset:blue' }))
      const delegated = await secretaryRequest('delegate', { id: 'web', prompt: 'check', sessionId: chief.sessionId, sourceTurn: 'turn', sourceCall: 'call' }) as { sessionId: string }
      expect(delegated.sessionId).toBe(web.sessionId)
      expect(run).toHaveBeenLastCalledWith(web.sessionId, expect.stringMatching(/^delegation:/u), 'check', undefined)
      for (const id of ['engineering']) {
        for (const method of ['readMessages', 'sendMessage', 'stopGeneration']) {
          await expect(secretaryRequest(method, { sessionId: id, text: 'hello', requestId: 'invalid' })).rejects.toThrow('联系人')
        }
      }
    } finally { secretaryHistoryChanged(web.sessionId); release() }
  })

  it('mounts controlled browser tools and skill across chief, topic and routines when browser-control is enabled', async () => {
    const chief = chiefSession()
    const { sessionId: topic } = await secretaryRequest('newTopic', { name: '仓库巡检' }) as { sessionId: string }
    const research = secretaryRoutine({ action: 'create', title: '特性巡检', prompt: '查看 https://github.com/org/repo/tree/workbench', daily: { time: '12:00', time_zone: 'Asia/Shanghai' } }, 'research') as ScheduledTask

    const beforePlugin = await resolveSessionRuntimeAssemblyForDispatch(chief)
    expect(beforePlugin?.permittedTools).not.toContain('browser')
    expect(beforePlugin?.promptParts.browserStatus).toContain('设备 → 浏览器控制')

    await getExtensionManager().installDirectory(path.resolve('build/plugins/browser-control'), { bundledPackageId: 'hbs.browser-control' })
    const coldChoices = await secretaryRequest('capabilityChoices', {}) as { tools: string[] }
    expect(coldChoices.tools).toEqual(expect.arrayContaining(['web_search', 'web_fetch', 'browser', 'present_browser']))
    const coldSettings = await secretaryRequest('settings', {}) as { chiefTools: string[]; toolGroups: { tools: { id: string }[] }[] }
    expect(coldSettings.chiefTools).toEqual(expect.arrayContaining(['browser', 'present_browser', 'generate_image', 'transcribe_media', 'glob_files', 'search_files', 'send_voice_message']))
    const observed = await resolveSessionRuntimeAssemblyForDispatch(research.sessionId)
    expect(observed?.permittedTools).not.toEqual(expect.arrayContaining(['browser', 'present_browser']))
    expect(observed?.permittedTools).not.toContain('run_command')
    for (const id of [chief, topic]) {
      const assembled = await resolveSessionRuntimeAssemblyForDispatch(id)
      expect(assembled?.permittedTools).toEqual(expect.arrayContaining(['browser', 'present_browser', 'skills_read']))
      expect(assembled?.promptParts.browserStatus).toBe('')
      expect(assembled?.promptParts.skills.content).toContain('extension:hbs.browser-control:browser-control')
    }
  })
})
