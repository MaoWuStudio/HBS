// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import {
  admittedUserTurn,
  catalogCall,
  createChunkBackedRawHarnessModel,
  createCoreProfileSession,
  durableCoreWorkspaceToolMetadata,
  harness,
  installChatDispatchHarnessLifecycle,
  ONE_PIXEL_PNG_BASE64,
  registerCoreToolWorkspace,
  selectWorkspacePermissionProfile,
} from './test-support/chat-dispatch-harness'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { HarnessModelEvent, HarnessModelRequest, JsonObject } from '@hongbaoshu/harness-core'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { installServiceConfigurationService, ServiceConfigurationService } from '../../config/service-configuration'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { enqueueRuntimeTaskNotification, listRuntimeTaskNotifications } from '../../tools/runtime-command/runtime-task-notification-queue'
import { imageJournal } from '../../tools/image-generation/image-journal'
import { getSessionSecurityInstanceId, createSession, updateSessionMeta, getDb, getMessages, getSessionMetadata, getSessionHistoryRevision } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { readHbsHarnessCoreSessionHistory } from '../../persistence/database/hbs-harness-core-session-history-read'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY } from '../../persistence/database/harness-session-transcript-owner'
import { beginSessionHistoryRewind } from '../../persistence/database/session-history-rewind'
import { readAgentUsageInDatabase } from '../../persistence/agent-usage-read-model'
import { projectAdmittedChatUserTurnModelContent } from '../composer/chat-user-turn-quote-projection'
import { normalizeRendererChatUserTurnDraft } from './chat-user-turn-admission'
import { dispatchChatToSession, handleChatContinue, initializeChatRuntime } from './chat-runtime'

describe('chat dispatch media_read, attachments, plugin agents, secretary, and background resume', () => {
  installChatDispatchHarnessLifecycle('chat-dispatch-media-agents-')

  async function installCanvasAgent(name: string) {
    const { getExtensionManager } = await import('../../extensions/extension-manager-instance')
    const manager = getExtensionManager()
    const source = path.join(harness.storageRoot, name)
    const { buildMcpExample } = await import('../../../../examples/extensions/mcp-only/build.mjs')
    await buildMcpExample(source)
    const { configureDefaultHostMcpTrustedRuntimeAuthority } = await import('../../tools/mcp/mcp-trusted-runtime-authority')
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    const { installRuntimeLocaleGuardHostPorts } = await import('../../harness/runtime-control/runtime-locale-guard')
    installRuntimeLocaleGuardHostPorts()
    await fs.promises.writeFile(path.join(source, 'page.html'), '<main>Canvas</main>')
    await fs.promises.writeFile(path.join(source, 'plugin.json'), JSON.stringify({ name, version: '1',
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { apps: [{ id: 'canvas', title: 'Canvas', entry: 'page.html',
        requirements: [{ capability: 'agentRuntimeV1', scope: 'extension', access: 'read-write' }] }] } } } }))
    const extension = await manager.installDirectory(source), document = await manager.readAppDocument(extension.id, 'canvas')
    return { manager, extension, document }
  }

  it('runs a plugin agent through native dispatch with a private role and an empty host tool surface', async () => {
    const { manager, extension, document } = await installCanvasAgent('canvas.runtime')
    const requests: HarnessModelRequest[] = [], events: unknown[] = []
    const release = manager.onAdvancedChanged(event => events.push(event.value))
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request): AsyncGenerator<HarnessModelEvent> {
      requests.push(request)
      if (requests.length === 2 && request.tools[0]) {
        const args = { text: 'package-rpc-receipt' }
        yield { type: 'tool_call', call: { id: 'extension-echo', name: request.tools[0].name, arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      yield { type: 'text_delta', delta: 'Ready.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      const receipt = await manager.advancedRequest(extension.id, 'canvas', document.url, { type: 'agent-runtime:run-turn', request: {
        sessionKey: 'preview', roleInstructions: 'Canvas layout role.', mcpServers: [], inputText: 'Hello', modelId: 'api_deepseek::deepseek-v4-flash',
      } })
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: expect.stringMatching(/^turn_(completed|failed)$/u) }), { timeout: 8000 })
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed', text: 'Ready.' })
      expect(events).toContainEqual(expect.objectContaining({ ...receipt as object, type: 'text_delta', delta: 'Ready.' }))
      expect(requests[0]?.tools).toEqual([])
      expect(requests[0]?.systemPrompt).toContain('Canvas layout role.')
      events.length = 0
      await manager.advancedRequest(extension.id, 'canvas', document.url, { type: 'agent-runtime:run-turn', request: {
        sessionKey: 'tools', roleInstructions: 'Canvas layout role.', inputText: 'Inspect.', modelId: 'api_deepseek::deepseek-v4-flash',
      } })
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: expect.stringMatching(/^turn_(completed|failed)$/u) }), { timeout: 8000 })
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
      expect(requests[1]?.tools.map(tool => tool.name)).toEqual([expect.stringMatching(/^mcp_[0-9a-f]+$/u)])
      const result = requests[2]?.messages.filter(message => message.role === 'tool')
      expect(JSON.stringify(result)).toContain('package-rpc-receipt')
      expect(events).toContainEqual(expect.objectContaining({ type: 'tool_call' }))
      const schema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }
      const structured = { sessionKey: 'json', roleInstructions: 'Reply with data.', envelopeMode: 'bare', mcpServers: [], inputText: 'Sample',
        modelId: 'api_deepseek::deepseek-v4-flash', responseJsonSchema: schema, sampling: { temperature: 0.3, maxOutputTokens: 200 } }
      for (const native of [false, true]) {
        events.length = 0
        harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false, finalOutputJsonSchema: native }, async *stream(sample): AsyncGenerator<HarnessModelEvent> {
          requests.push(sample)
          yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, cachedInputTokens: 6 }, final: true }
          if (sample.finalOutput) yield { type: 'final_output', value: { value: 'ok' } }
          else yield { type: 'text_delta', delta: '{"value":"ok"}' }
          yield { type: 'done', finishReason: 'stop' }
        } }
        await manager.advancedRequest(extension.id, 'canvas', document.url, { type: 'agent-runtime:run-turn', request: structured })
        await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: expect.stringMatching(/^turn_(completed|failed)$/u) }), { timeout: 8000 })
        expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed', text: '{"value":"ok"}', finishReason: 'stop',
          usage: { inputTokens: 12, outputTokens: 3, cachedInputTokens: 6 } })
        const sample = requests.at(-1)!
        expect(sample.systemPrompt).toBe('Reply with data.')
        if (native) expect(sample.finalOutput?.jsonSchema).toEqual(schema)
        else expect(JSON.stringify(sample.context)).toContain('plugin-response-schema')
      }
      const scope = { executor: 'plugin', packageId: 'canvas.runtime', installationId: extension.id, appId: 'canvas' }
      expect(readAgentUsageInDatabase(getDb(), scope)).toMatchObject({
        totalTokens: 18, measuredRequests: 2, unmeasuredRequests: 3, cachedInputTokens: 12,
      })
      const sessionsBefore = getDb().prepare('SELECT COUNT(*) FROM sessions').pluck().get()
      events.length = 0
      await manager.advancedRequest(extension.id, 'canvas', document.url, { type: 'agent-runtime:run-turn',
        request: { ...structured, ephemeral: true, sessionKey: 'private-key' } })
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'turn_completed' }), { timeout: 8000 })
      expect(getDb().prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(sessionsBefore)
      expect(readAgentUsageInDatabase(getDb(), { ...scope, kind: 'inference' })).toMatchObject({
        totalTokens: 9, measuredRequests: 1, unmeasuredRequests: 0, cachedInputTokens: 6,
      })
      expect(readAgentUsageInDatabase(getDb(), scope).totalTokens).toBe(27)
      expect(readAgentUsageInDatabase(getDb(), { ...scope, appId: 'private-key' }).measuredRequests).toBe(0)
    } finally {
      release()
      manager.closeAppDocument(extension.id, 'canvas', document.url)
      const { closeAllSessionMcpConnections } = await import('../../tools/mcp/mcp-session-connections')
      await closeAllSessionMcpConnections()
    }
  }, 15_000)

  it('preserves absent and explicit thinking preferences for ephemeral and durable plugin turns', async () => {
    const { manager, extension, document } = await installCanvasAgent('canvas.thinking')
    const { loadConfig } = await import('../../config/config-store')
    const { resolveApiProviderConfig } = await import('../../routing/api-provider-config')
    const { createAnthropicHarnessModelRequest } = await import('../../providers/anthropic/harness-request')
    const channel = { baseUrl: 'https://api.minimax.cn/anthropic', apiKey: 'fixture', defaultModel: 'MiniMax-M4' }
    const config = loadConfig()
    config.providers.minimax = channel
    const samples: HarnessModelRequest[] = [], events: unknown[] = []
    const release = manager.onAdvancedChanged(event => events.push(event.value))
    onTestFinished(() => { release(); manager.closeAppDocument(extension.id, 'canvas', document.url) })
    harness.providerName = 'anthropic-messages'
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: true }, async *stream(request): AsyncGenerator<HarnessModelEvent> {
      samples.push(request)
      yield { type: 'text_delta', delta: 'Ready.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const run = async (model: string, ephemeral: boolean, thinkingTier?: 'off' | 'high') => {
      channel.defaultModel = model
      events.length = 0
      await manager.advancedRequest(extension.id, 'canvas', document.url, { type: 'agent-runtime:run-turn', request: {
        sessionKey: 'sample-' + samples.length, envelopeMode: 'bare', mcpServers: [], inputText: 'Hello',
        modelId: 'api_minimax::' + model, ephemeral, ...(thinkingTier && { thinkingTier }),
      } })
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: expect.stringMatching(/^turn_(completed|failed)$/u) }), { timeout: 8000 })
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
      return createAnthropicHarnessModelRequest({ provider: 'minimax', model, baseUrl: channel.baseUrl }, samples.at(-1)!)
    }
    await vi.mocked(loadConfig).withImplementation(() => config, async () => {
      await vi.mocked(resolveApiProviderConfig).withImplementation((_provider, model) => ({ provider: 'minimax', model, ...channel }), async () => {
        const expectDefault = (body: Awaited<ReturnType<typeof run>>) => {
          expect(body).not.toHaveProperty('thinking')
          expect(body).not.toHaveProperty('output_config.effort')
        }
        for (const model of ['MiniMax-M3.1-Flash', 'MiniMax-M4', 'MiniMax-M4-Highspeed']) {
          expectDefault(await run(model, true))
        }
        expectDefault(await run('MiniMax-M4', false))
        expect((await run('MiniMax-M4', true, 'off')).thinking).toEqual({ type: 'disabled' })
        expect((await run('MiniMax-M4', false, 'off')).thinking).toEqual({ type: 'disabled' })
        expect((await run('MiniMax-M4', false, 'high')).output_config).toEqual({ effort: 'high' })
        expectDefault(await run('MiniMax-M3', true))
        channel.baseUrl = 'https://relay.example/anthropic'
        expectDefault(await run('MiniMax-M4', true))
        const official = { id: 'a', name: 'a', apiKey: 'fixture-a', baseUrl: 'https://api.minimax.cn/anthropic' }
        const relay = { id: 'b', name: 'b', apiKey: 'fixture-b', baseUrl: channel.baseUrl }
        Object.assign(channel, { keyRotationMode: 'round_robin', apiKeys: [relay, official] })
        expectDefault(await run('MiniMax-M4', true))
        Object.assign(channel, { apiKeys: [relay, { ...official, enabled: false }] })
        expectDefault(await run('MiniMax-M4', true))
      })
    })
  }, 15_000)

  async function installSecretaryFixture() {
    const { getExtensionManager } = await import('../../extensions/extension-manager-instance')
    if (!getExtensionManager().readWorkbenchInstallations().some(item => item.manifest.id === 'hbs.secretary')) {
      await getExtensionManager().installDirectory(path.resolve('plugins/secretary'), { bundledPackageId: 'hbs.secretary' })
    }
    const { AppSettingsService, installAppSettingsService } = await import('../../config/app-settings-service')
    const { SettingsDatabaseUnit } = await import('../../config/settings-database-unit')
    const { SettingsChangeStore } = await import('../../persistence/database/settings-change-store')
    const { SettingsRendererBridge } = await import('../../config/settings-renderer-bridge')
    const service = new AppSettingsService({ store: new SettingsChangeStore(getDb), database: new SettingsDatabaseUnit(getDb),
      renderer: new SettingsRendererBridge(() => null, () => false), apply: vi.fn() })
    onTestFinished(installAppSettingsService(service))
    return { getExtensionManager, service }
  }

  it('runs the secretary chief through native dispatch with only its assistant tools and private context', async () => {
    const { getExtensionManager } = await installSecretaryFixture()
    const { chiefSession, secretaryStore, secretaryRequest } = await import('../../secretary/secretary-runtime')
    const {SkillManagementService,installSkillManagementService}=await import('../../assets/skill-management')
    const {PluginManagementService,installPluginManagementService}=await import('../../extensions/plugin-management')
    const {ProviderManagementService,installProviderManagementService}=await import('../../config/provider-management')
    const staging={manager:getExtensionManager,stagingRoot:harness.storageRoot,changed:vi.fn()}
    const inventory=vi.fn().mockResolvedValue({assets:[],errors:[]})
    const releases=[installSkillManagementService(new SkillManagementService({...staging,inventory})),installPluginManagementService(new PluginManagementService(staging)),
      installProviderManagementService(new ProviderManagementService({changed:vi.fn(),selectModel:vi.fn(),readSelection:vi.fn()})),
      installServiceConfigurationService(new ServiceConfigurationService({inventory,writeAsset:vi.fn(),deleteAsset:vi.fn(),credential:vi.fn(),openAuthorization:vi.fn(),changed:vi.fn()}))]
    onTestFinished(()=>{for (const release of releases) release()})
    await secretaryRequest('saveSpecialist',{id:'web',name:'网页分身',description:'协助浏览网页',allowedTools:['browser','web_search','web_fetch','file_read','view_image']})
    await secretaryRequest('updateProfile', { defaultModel: 'api_deepseek::deepseek-v4-flash' })
    const sessionId = chiefSession()
    const {resolveMainSessionExecutionDirectory}=await import('../../tools/permissions/session-execution-directory')
    fs.writeFileSync(path.join(resolveMainSessionExecutionDirectory(sessionId).canonicalPath,'summary.md'),'# Summary')
    const deferredTools = ['live_watch', 'configure_provider', 'manage_model_library', 'manage_ollama', 'manage_settings', 'configure_service', 'manage_skills', 'manage_plugins']
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request): AsyncGenerator<HarnessModelEvent> {
      requests.push(request)
      if (requests.length === 1) {
        yield { type: 'tool_call', call: { id: 'discover', name: 'access_tool_catalog', arguments: {}, argumentsJson: '{}' } }
        const argsForRead = { name: 'manage_settings' }
        yield { type: 'tool_call', call: { id: 'definition', name: 'access_tool_catalog', arguments: argsForRead, argumentsJson: JSON.stringify(argsForRead) } }
        yield catalogCall('managed-list', 'manage_model_library', { action: 'list' })
        yield catalogCall('read-policy', 'manage_settings', { read: ['secretary.dreamPrompt'] })
        const args = { action: 'save', id: 'color', topic: 'preferences', text: '喜欢蓝色' }
        yield { type: 'tool_call', call: { id: 'remember-color', name: 'secretary_memory', arguments: args, argumentsJson: JSON.stringify(args) } }
        yield {type:'tool_call',call:{id:'send-smile',name:'send_sticker',arguments:{id:'happy'},argumentsJson:'{"id":"happy"}'}}
        yield {type:'tool_call',call:{id:'share',name:'deliver_artifact',arguments:{path:'summary.md'},argumentsJson:'{"path":"summary.md"}'}}
        const handoff = { action:'handoff', title:'构建配置', symptom:'启动失败', diagnosis:'配置缺项', nextSteps:'检查启动配置' }
        yield { type: 'tool_call', call: { id:'handoff', name:'secretary_handoff_coding', arguments:handoff, argumentsJson:JSON.stringify(handoff) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: '记下了。' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const admission = admittedUserTurn({ messageId: 'voice-user-chief-first', displayContent: '请记住我喜欢蓝色。' })
    const {registerVoiceDelegation}=await import('../../voice/voice-delegated-turn')
    registerVoiceDelegation(sessionId,admission.messageId,admission.displayContent,'live-test')
    const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent, cwd: path.resolve('.'),
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', userMessageId: admission.messageId,
      userTurnAdmission: admission, rendererUserTurnClaim: 'new', emitResponses: false })
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
    expect(JSON.stringify(requests[0].messages)).toContain('<live_call_context>')
    expect(JSON.stringify(requests[0].messages)).toContain('仅作委托时的观察记录')
    expect(requests[0].systemPrompt).not.toContain('<live_call_context>')
    expect(requests[0].systemPrompt).not.toContain('仅作委托时的观察记录')
    expect(JSON.stringify(requests[0].messages)).toContain('<self_state>')
    expect(requests[0].systemPrompt).not.toContain('<self_state>')
    const evidence = getDb().prepare('SELECT request,activity,details FROM secretary_context_requests WHERE session=? AND purpose=? ORDER BY rowid')
      .all(sessionId, 'answer') as { request: string; activity: string; details: string }[]
    expect(evidence.map(row => row.request)).toEqual(requests.map(request => request.requestId))
    expect(new Set(evidence.map(row => row.activity)).size).toBe(1)
    expect(JSON.parse(evidence[0]!.details)).toMatchObject({ start: 'initial', tools: requests[0]!.tools.map(tool => tool.name) })
    expect(readAgentUsageInDatabase(getDb(), { packageId: 'hbs.secretary', trigger: 'voice', workspace: 'unbound' }))
      .toMatchObject({ unmeasuredRequests: requests.length, totalTokens: null })
    const history=await secretaryRequest('readMessages',{sessionId}) as import('@hongbaoshu/frontend-api/plugin').HbsAssistantHistory
    expect(history.messages.some(message=>message.role==='user')).toBe(false)
    expect(history.messages.some(message=>message.text==='记下了。' && !message.attachments?.length && !message.handoffs?.length)).toBe(false)
    const names = requests[0].tools.map(tool => tool.name)
    const bytes = (tools: HarnessModelRequest['tools']) => Buffer.byteLength(JSON.stringify(tools), 'utf8')
    expect(requests[1].tools).toEqual(requests[0].tools)
    const response = (id: string) => {
      const content = requests[1].messages.find(message => message.toolResult?.callId === id)?.content[0]
      if (content?.type !== 'text') throw new Error('Missing catalog receipt: ' + id)
      return JSON.parse(content.text)
    }
    expect(response('discover')).toEqual([...deferredTools].sort())
    expect(response('managed-list')).toMatchObject({ status: 'completed', library: { items: expect.any(Array) } })
    expect(response('definition')).toMatchObject({ name: 'manage_settings', inputSchema: { type: 'object' } })
    const { resolveSessionRuntimeAssemblyForDispatch } = await import('../../harness/agents/agent-runtime-assembly')
    const { projectHbsHarnessCoreRequestToolDefinitions } = await import('../../harness/prompts/harness-request-tool-definitions')
    const { projectHarnessModelRequestToOpenAICompatible } = await import('../../providers/openai-compatible/openai-compatible-harness-model')
    const assembly = await resolveSessionRuntimeAssemblyForDispatch(sessionId) ?? null
    const config = { provider: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', apiKey: 'fixture' }
    let definitions: HarnessModelRequest['tools'] = []
    const projected = projectHbsHarnessCoreRequestToolDefinitions({
      sessionId, assembly, activeTools: getCapabilityBroker().snapshot(sessionId).activeTools,
      provider: config.provider, model: config.model, workspaceAvailable: true, sessionReadAvailable: true,
      onDeferredTools: tools => { definitions = tools },
    })
    const wire = projectHarnessModelRequestToOpenAICompatible(requests[0], config)
    expect(wire.tools.map(tool => tool.function.name)).toEqual(names)
    expect(definitions.map(tool => tool.name)).toEqual(deferredTools)
    expect(projected.filter(tool => tool.name === 'access_tool_catalog' || tool.name === 'schedule'))
      .toEqual(requests[0].tools.filter(tool => tool.name === 'access_tool_catalog' || tool.name === 'schedule'))
    expect(projected.map(tool => tool.name).sort()).toEqual([...names].sort())
    const direct = requests[0].tools.filter(tool => tool.name !== 'access_tool_catalog')
    expect(bytes(requests[0].tools)).toBeLessThan(bytes([...direct, ...definitions]))
    expect(requests[1].messages.filter(message => message.toolResult?.callId === 'read-policy')).toMatchObject([
      { toolResult: { status: 'completed' } },
    ])
    expect(names).toEqual(expect.arrayContaining(['access_tool_catalog','secretary_profile','exec_command','secretary_handoff_coding','secretary_memory','secretary_call_user','secretary_specialists','schedule','create_goal','get_goal','update_goal','ask_user_question','deliver_artifact','publish_ui']))
    expect(requests[0].tools.filter(tool => tool.name === 'schedule')).toMatchObject([{ inputSchema: { properties: { watchMode: { type: 'boolean' } } } }])
    for (const name of [...deferredTools,'secretary_routines','apply_patch','edit','run_tool_script','read_tool_result']) expect(names).not.toContain(name)
    expect(requests[0].systemPrompt).not.toContain('secretary_routines')
    expect(JSON.stringify(requests[1]?.messages)).toContain('prune')
    expect(secretaryStore().memory('蓝色')).toHaveLength(1)
    expect(await secretaryRequest('readMessages', {sessionId})).toMatchObject({messages:expect.arrayContaining([
      expect.objectContaining({text:'', handoffs:[expect.objectContaining({title:'构建配置'})]}),
      expect.objectContaining({sticker:{id:'happy',name:'开心'}}),
      expect.objectContaining({attachments:expect.arrayContaining([expect.objectContaining({name:'summary.md'})])}),
    ])})
    let delegated = false
    let childRequest: HarnessModelRequest | undefined
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      if (request.sessionId !== sessionId) {
        childRequest = request
        yield { type: 'text_delta', delta: '资讯核验完毕。' }
      } else if (!delegated) {
        delegated = true
        const args = { action: 'delegate', id: 'web', prompt: '核验资讯标题。' }
        yield { type: 'tool_call', call: { id: 'delegate-news', name: 'secretary_specialists', arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      } else yield { type: 'text_delta', delta: '已交给资讯分身。' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const assignment = admittedUserTurn({ messageId: 'chief-second', displayContent: '请分身检查资讯。' })
    const assigned = await dispatchChatToSession({ sessionId, content: assignment.displayContent, rawUserContent: assignment.displayContent,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', userMessageId: assignment.messageId,
      userTurnAdmission: assignment, rendererUserTurnClaim: 'new', emitResponses: false })
    expect(assigned, JSON.stringify(assigned)).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(secretaryStore().activities().map(row => row.text)).toContain('资讯核验完毕。'))
    const delegatedUsage = readAgentUsageInDatabase(getDb(), { origin: 'secretary', trigger: 'delegation', mode: 'background' })
    expect(delegatedUsage.unmeasuredRequests).toBe(1)
    const delegatedDay = delegatedUsage.days.find(day => day.active)!
    const [delegation] = readAgentUsageInDatabase(getDb(), { trigger: 'delegation', date: delegatedDay.date }).details
    expect(delegation.operation).toBe('specialist')
    const linked = readAgentUsageInDatabase(getDb(), { rootRunId: delegation.rootRunId })
    expect(linked.details.some(item => item.runId === delegation.parentRunId && item.operation === 'chief')).toBe(true)
    expect(childRequest?.tools.map(tool => tool.name)).not.toContain('secretary_memory')
    expect(childRequest?.tools.map(tool => tool.name)).not.toContain('access_tool_catalog')
    expect(JSON.stringify(childRequest?.messages)).not.toContain('喜欢蓝色')
    const { subscribeSecretaryIM } = await import('../../secretary/secretary-im')
    const events = vi.fn(), unsubscribe = subscribeSecretaryIM(events)
    try {
      const specialist = await secretaryRequest('openSpecialist', {id:'web'}) as {sessionId:string}
      await secretaryRequest('sendMessage',{sessionId:specialist.sessionId,requestId:'im-user',text:'核对标题',attachments:[]})
      await vi.waitFor(() => expect(events).toHaveBeenCalledWith(expect.objectContaining({type:'history',sessionId:specialist.sessionId})),{timeout:10000})
      expect(events).toHaveBeenCalledWith(expect.objectContaining({type:'stream',sessionId:specialist.sessionId,tool:''}))
      expect(await secretaryRequest('readMessages',{sessionId:specialist.sessionId})).toMatchObject({
        messages:[{role:'user',text:'核验资讯标题。'},{role:'assistant',text:'资讯核验完毕。'},
          {role:'user',text:'核对标题'},{role:'assistant',text:'资讯核验完毕。'}],
      })
    } finally { unsubscribe() }
  })

  it('offers a standalone secretary inspector only while this session has a live view', async () => {
    await installSecretaryFixture()
    const { secretaryRequest } = await import('../../secretary/secretary-runtime')
    const { setRuntimeRenderer, acceptRuntimeReply } = await import('../../gen-ui/runtime-requests')
    const { EventEmitter } = await import('node:events')
    const { sessionId } = await secretaryRequest('newTopic', { name: 'View inspection' }) as { sessionId: string }
    await secretaryRequest('saveTopicConfig', { sessionId, allowedTools: ['inspect_runtime'] })
    const calls: import('@shared/gen-ui/runtimePreview').RuntimeEnvelope[] = []
    const renderer = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send(_channel: string, query: import('@shared/gen-ui/runtimePreview').RuntimeEnvelope) {
        calls.push(query)
        acceptRuntimeReply(renderer, { id: query.id, value: [{ target: 'local-view', actions: ['inspect'] }] })
      },
    }) as unknown as Electron.WebContents
    setRuntimeRenderer(renderer, true)
    onTestFinished(() => setRuntimeRenderer(renderer, false))
    const exercise = async (id: string, mounted: string[]) => {
      setRuntimeRenderer(renderer, { sessionIds: mounted })
      const requests: HarnessModelRequest[] = []
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        requests.push(request)
        if (requests.length === 1 && request.tools.some(tool => tool.name === 'inspect_runtime')) {
          yield { type: 'tool_call', call: { id: 'inspect-' + id, name: 'inspect_runtime', arguments: {}, argumentsJson: '{}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', finishReason: 'stop' }
      } }
      const admission = admittedUserTurn({ messageId: id, displayContent: '检查交互视图' })
      const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', userMessageId: admission.messageId,
        userTurnAdmission: admission, rendererUserTurnClaim: 'new', emitResponses: false })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      return requests
    }
    expect((await exercise('before', ['other']))[0]!.tools).toEqual([])
    const active = await exercise('active', [sessionId])
    expect(active[0]!.tools.map(tool => tool.name)).toEqual(['inspect_runtime'])
    expect(JSON.stringify(active[1]!.messages)).toContain('local-view')
    expect((await exercise('retired', []))[0]!.tools).toEqual([])
    expect(calls.map(call => call.sessionId)).toEqual([sessionId])
  })

  it('checks the secretary topic grant again during settings approval and respects the old reminder call id', async () => {
    const { service } = await installSecretaryFixture()
    const { secretaryRequest, secretaryStore } = await import('../../secretary/secretary-runtime')
    const { currentSettingsApprovalHost } = await import('../../config/settings-approval-host')
    const calls = vi.spyOn(service, 'execute')
    const { sessionId } = await secretaryRequest('newTopic', { name: '工具验证' }) as { sessionId: string }
    const before = secretaryStore().profile().dreamPrompt
    const approval = vi.spyOn(currentSettingsApprovalHost()!, 'request').mockImplementationOnce(async () => {
      await secretaryRequest('saveTopicConfig', { sessionId, allowedTools: ['secretary_routines'] })
      return { approved: true }
    })
    onTestFinished(() => { approval.mockRestore() })
    const captures: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request): AsyncGenerator<HarnessModelEvent> {
      captures.push(request)
      if (captures.length === 1) {
        const list = { action: 'list' }
        yield { type: 'tool_call', call: { id: 'legacy-list', name: 'secretary_routines', arguments: list, argumentsJson: JSON.stringify(list) } }
        const batch = { names: ['manage_settings', 'secretary_profile'] }
        yield { type: 'tool_call', call: { id: 'batch', name: 'access_tool_catalog', arguments: batch, argumentsJson: JSON.stringify(batch) } }
        yield catalogCall('settings-write', 'manage_settings', { changes: [{ key: 'secretary.dreamPrompt', value: 'do not apply' }] })
        yield { type: 'tool_call', call: { id: 'recheck', name: 'access_tool_catalog', arguments: {}, argumentsJson: '{}' } }
        yield catalogCall('revoked-read', 'manage_settings', { read: ['secretary.dreamPrompt'] })
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: '已撤销。' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const user = admittedUserTurn({ messageId: 'topic-grant', displayContent: '检查设置和提醒。' })
    const result = await dispatchChatToSession({ sessionId, content: user.displayContent, rawUserContent: user.displayContent,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', userMessageId: user.messageId,
      userTurnAdmission: user, rendererUserTurnClaim: 'new', emitResponses: false })
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
    expect(captures).toHaveLength(2)
    expect(captures[0].tools.map(tool => tool.name)).toContain('access_tool_catalog')
    expect(captures[1].tools.map(tool => tool.name)).not.toContain('access_tool_catalog')
    const receipt = (id: string) => captures[1].messages.find(message => message.toolResult?.callId === id)
    expect(receipt('legacy-list')?.toolResult).toMatchObject({ toolName: 'schedule', status: 'completed' })
    expect(receipt('batch')?.content[0]).toMatchObject({ text: expect.stringContaining('inputSchema') })
    expect(receipt('batch')?.content[0]).toMatchObject({ text: expect.stringContaining('Tool unavailable') })
    expect(approval).toHaveBeenCalledTimes(1)
    expect(calls).toHaveBeenCalledTimes(1)
    expect(receipt('settings-write')?.content[0]).toMatchObject({ text: expect.stringContaining('授权已关闭') })
    expect(receipt('recheck')?.content[0]).toEqual({ type: 'text', text: '[]' })
    expect(receipt('revoked-read')?.toolResult?.status).toBe('failed')
    expect(secretaryStore().profile().dreamPrompt).toBe(before)
  })

  it.each([false, true])('resumes a background completion without another user message (Renderer: %s)', async withRenderer => {
    const sessionId = `background-command-core-resume-${withRenderer}`
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'background-resume')
    createSession({
      id: sessionId, title: 'Background command', createdAt: 1, updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(workspaceRoot, ['run_command', 'task_output'], 'background-resume'),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    selectWorkspacePermissionProfile(sessionId)
    const send = vi.fn()
    const origin = 'http://127.0.0.1:5173'
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: `${origin}/#/chat` }, getURL: () => `${origin}/#/chat`, isDestroyed: () => false, send,
    })
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    initializeChatRuntime(() => withRenderer ? win : null, { kind: 'development-origin', origin })
    try {
      const requests: HarnessModelRequest[] = []
      harness.rawHarnessModel = {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream(request) {
          requests.push(request)
          yield { type: 'text_delta', delta: requests.length === 1 ? 'Command is running.' : 'Command finished; original task completed.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
      const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Update the repository.' })
      const result = await dispatchChatToSession({
        sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash',
        allowedTools: ['run_command', 'task_output'], emitResponses: false,
      })
      expect(result).toMatchObject({ ok: true })
      expect(requests[0]!.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(['exec_command', 'control_command']))
      const storage = createHbsHarnessStorage({ resolveDatabase: getDb })
      const initial = (await storage.load(sessionId))!
      enqueueRuntimeTaskNotification({
        sessionId, workspacePath: workspaceRoot, taskId: 'completed-command',
        origin: 'agent', autoResumeEligible: true, kind: 'background_command_completed',
        status: 'completed', priority: 'next',
        data: { sourceTurnId: initial.turns[0]!.id, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId) },
      })
      await vi.waitFor(async () => {
        const snapshot = (await storage.load(sessionId))!
        expect(snapshot.turns, JSON.stringify(harness.backgroundDispatchResults)).toHaveLength(2)
        expect(snapshot.turns[1]!.status).toBe('completed')
      }, { timeout: 3000 })
      const resumed = (await storage.load(sessionId))!
      expect(resumed.turns[1]!.continuationOf).toBe(initial.turns[0]!.id)
      expect(resumed.messages.filter(message => message.role === 'user')).toHaveLength(1)
      expect(requests).toHaveLength(2)
      expect(requests[1]!.messages.filter(message => message.role === 'user')).toHaveLength(1)
      expect(JSON.stringify(requests[1]!.context)).toContain('background_command_completed')
      expect(listRuntimeTaskNotifications({ sessionId })).toEqual([])
      if (withRenderer) expect(JSON.stringify(send.mock.calls)).toContain('Command finished; original task completed.')
    } finally {
      initializeChatRuntime(() => null)
    }
  })

  it('admits a custom local speech endpoint on a real workspace turn and receives its catalog tool result', async () => {
    const paths: string[] = []
    const server = createServer((req, res) => {
      paths.push(req.url ?? '')
      req.resume()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"text":"local caption"}')
    })
    const address = await listenOnFetchLoopback(server)
    onTestFinished(() => { server.closeAllConnections(); server.close() })
    harness.speechEndpoint = 'http://127.0.0.1:' + address.port + '/api_local/v1'
    harness.providerName = 'openai-compatible-deepseek'
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { transcribe_media: true, run_code: false } }]
    const sessionId = 'transcribe-local-speech'
    createCoreProfileSession(sessionId, 'Local transcription')
    const workspace = registerCoreToolWorkspace(sessionId, 'speech')
    const { wrapPcm16AsWav } = await import('../../voice/runtime-voice-service')
    fs.writeFileSync(path.join(workspace, 'sample.wav'), wrapPcm16AsWav(Buffer.alloc(3200), 16_000, 1))
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspace, preferredProjectPath: workspace } })
    selectWorkspacePermissionProfile(sessionId)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield catalogCall('local-speech', 'transcribe_media', { path: 'sample.wav' })
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const content = 'Transcribe sample.wav'
    const admission = admittedUserTurn({ messageId: sessionId + '-user', displayContent: content })
    const result = await dispatchChatToSession({ sessionId, content, rawUserContent: content, backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', userMessageId: admission.messageId, userTurnAdmission: admission,
      rendererUserTurnClaim: 'new', allowedTools: ['transcribe_media'], emitResponses: false })
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
    expect(requests[0].tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain('transcribe_media')
    const reply = requests[1]?.messages.find(message => message.toolResult?.callId === 'local-speech')
    expect(JSON.stringify(reply?.content)).toContain('local caption')
    expect(paths).toEqual(['/api_local/v1/audio/transcriptions'])
  })

  it.each(['allowed', 'off', 'no-library'])('checks a first-turn image tool before any channel exists (%s)', async variant => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.imageChannelEnabled = false
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { generate_image: true, manage_model_library: true } }]
    const sessionId = 'first-install-' + variant
    createCoreProfileSession(sessionId, 'First managed image')
    const workspace = registerCoreToolWorkspace(sessionId, sessionId)
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspace, preferredProjectPath: workspace,
      imageGenerationExecution: variant === 'off' ? 'off' : 'auto' } })
    selectWorkspacePermissionProfile(sessionId)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: 'OK' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const content = '适配本地模型并出图'
    const admission = admittedUserTurn({ messageId: sessionId + '-user', displayContent: content })
    const allowedTools = variant === 'no-library' ? ['generate_image'] : ['generate_image', 'manage_model_library']
    const result = await dispatchChatToSession({ sessionId, content, rawUserContent: content, backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', userMessageId: admission.messageId, userTurnAdmission: admission,
      rendererUserTurnClaim: 'new', allowedTools, emitResponses: false })
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
    const tools = requests[0].tools
    expect(tools.some(t => t.name === 'generate_image' || t.name === 'access_tool_catalog' && t.description?.includes('generate_image'))).toBe(variant === 'allowed')
  })

  it('keeps a local image step reachable through the real tool catalog after generation is turned off', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.imageChannelEnabled = false
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { generate_image: true } }]
    const sessionId = 'recover-image-only'
    createCoreProfileSession(sessionId, 'Recover image')
    const workspace = registerCoreToolWorkspace(sessionId, 'recover-image')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspace, preferredProjectPath: workspace, imageGenerationExecution: 'off' } })
    selectWorkspacePermissionProfile(sessionId)
    const journal = imageJournal(getDb(), sessionId, getSessionSecurityInstanceId(sessionId)!)
    const step = journal.begin({ callId: 'old', turnId: 'earlier', modelTurn: 1 },
      { channelId: 'google', model: 'image', endpoint: 'example', localOnly: false }, { operation: 'generate' })
    journal.finishSubmission(step, 'unknown')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield catalogCall('check-image', 'generate_image', { recoverStep: 'pending' })
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const content = '找回上次的图片'
    const admission = admittedUserTurn({ messageId: 'recover-image-user', displayContent: content })
    const result = await dispatchChatToSession({ sessionId, content, rawUserContent: content, backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', userMessageId: admission.messageId, userTurnAdmission: admission,
      rendererUserTurnClaim: 'new', allowedTools: ['generate_image'], emitResponses: false })
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
    const reply = requests[1]?.messages.find(m => m.toolResult?.callId === 'check-image')
    expect(JSON.stringify(reply?.content)).toContain(step)
  })

  it('does not advertise OpenAI image generation automatically to a DeepSeek conversation', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.imageChannelEnabled = true
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { generate_image: true } }]
    const sessionId = 'image-channel-boundary'
    createCoreProfileSession(sessionId, 'Automatic image routing')
    const workspace = registerCoreToolWorkspace(sessionId, 'auto-image')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspace, preferredProjectPath: workspace, imageGenerationExecution: 'auto' } })
    selectWorkspacePermissionProfile(sessionId)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: 'OK' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const admission = admittedUserTurn({ messageId: sessionId + '-input', displayContent: '请生成图片' })
    const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', userMessageId: admission.messageId,
      userTurnAdmission: admission, rendererUserTurnClaim: 'new', allowedTools: ['generate_image'], emitResponses: false })
    expect(result).toMatchObject({ ok: true, completed: true })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.tools.some(tool => tool.name === 'generate_image' || tool.description?.includes('generate_image ('))).toBe(false)
  })

  it.each([true, false])('sends a compact image capability on hello and loads its native parameters on demand (scripts=%s)', async runCodeEnabled => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.imageChannelEnabled = true
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { generate_image: true, run_code: runCodeEnabled } }]
    const sessionId = `visual-disclosure-${runCodeEnabled}`
    createCoreProfileSession(sessionId, 'Visual tool discovery')
    const workspace = registerCoreToolWorkspace(sessionId, 'visual-disclosure')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspace, preferredProjectPath: workspace, imageGenerationExecution: 'openai' } })
    selectWorkspacePermissionProfile(sessionId)
    const entry = runCodeEnabled ? 'run_tool_script' : 'access_tool_catalog'
    const requests: HarnessModelRequest[] = []
    if (runCodeEnabled) vi.mocked(runProgrammaticCode).mockImplementationOnce(async program => ({
      status: 'completed', value: await program.executeTool('get', { name: 'generate_image' }, program.signal, 'catalog'), logs: [], pendingCalls: 0,
    }))
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 2) {
        const args: JsonObject = runCodeEnabled ? { code: 'return await tools.catalog.get({name:"generate_image"})' } : { name: 'generate_image' }
        yield { type: 'tool_call', call: { id: 'read-image-definition', name: entry, arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    for (const [index, content] of ['你好？', '查一下生图需要哪些参数。'].entries()) {
      const admission = admittedUserTurn({ messageId: `${sessionId}-${index}`, displayContent: content })
      const result = await dispatchChatToSession({ sessionId, content, rawUserContent: content, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash',
        userMessageId: admission.messageId, userTurnAdmission: admission, rendererUserTurnClaim: 'new', allowedTools: ['generate_image'], emitResponses: false })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
    }
    expect(requests).toHaveLength(3)
    for (const request of requests) {
      expect(request.tools.some(tool => tool.name === 'generate_image')).toBe(false)
      expect(request.tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain('generate_image (生成与编辑图片)')
    }
    expect(JSON.stringify(requests[0])).not.toContain('sourceImages')
    expect(JSON.stringify(requests[2]!.messages.find(message => message.toolResult?.callId === 'read-image-definition')?.content)).toContain('sourceImages')
  })

  it.each(['session', 'explicit', 'restricted'] as const)('preserves management tools and caller restrictions after background completion (%s)', async selection => {
    const sessionId = `background-management-${selection}`
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'background-management')
    createSession({ id: sessionId, title: 'Background management', createdAt: 1, updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(workspaceRoot, ['run_command', 'task_output'], 'background-management'),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    selectWorkspacePermissionProfile(sessionId)
    const inventory = vi.fn().mockResolvedValue({ assets: [], errors: [] })
    const release = installServiceConfigurationService(new ServiceConfigurationService({
      inventory, writeAsset: vi.fn(), deleteAsset: vi.fn(), credential: vi.fn(), openAuthorization: vi.fn(), changed: vi.fn(),
    }))
    initializeChatRuntime(() => null)
    try {
      const observed: boolean[] = []
      const toolResults: string[] = []
      vi.mocked(runProgrammaticCode).mockImplementation(async input => {
        const entries = await input.executeTool('search', {}, input.signal, 'catalog') as { name: string }[]
        const available = entries.some(entry => entry.name === 'configure_service')
        let serviceSummary: { serviceStatus: string; connectionCount: number } | undefined
        if (available) {
          const management = await input.executeTool('configure_service', { action: 'list' }, input.signal, 'hbs') as {
            status: string; content: { type: string; text?: string }[]
          }
          expect(management.status).toBe('completed')
          const payload = JSON.parse(management.content.filter(part => part.type === 'text').map(part => part.text).join(''))
          expect(payload).toMatchObject({ status: 'completed', connections: [] })
          serviceSummary = { serviceStatus: payload.status, connectionCount: payload.connections.length }
        }
        return { status: 'completed', value: { available, ...serviceSummary }, logs: [], pendingCalls: 0 }
      })
      let step = 0
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        step++
        if (step % 2 === 1) {
          const args = { code: 'const available = (await tools.catalog.search({})).some(entry => entry.name === "configure_service"); if (!available) return { available }; const result = await tools.hbs.configure_service({ action: "list" }); const service = JSON.parse(result.content.map(part => part.text || "").join("")); return { available, serviceStatus: service.status, connectionCount: service.connections.length };' }
          yield { type: 'tool_call', call: { id: `catalog-${step}`, name: 'run_tool_script', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        const result = request.messages.filter(message => message.role === 'tool').at(-1)!
        const text = result.content.filter(part => part.type === 'text').map(part => part.text).join('')
        const parsed = JSON.parse(text)
        toolResults.push(text)
        observed.push(parsed.value.available)
        if (selection !== 'restricted') expect(parsed.value).toMatchObject({ serviceStatus: 'completed', connectionCount: 0 })
        yield { type: 'text_delta', delta: 'Background work observed.' }
        yield { type: 'done', finishReason: 'stop' }
      } }
      const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Inspect the connection after the command finishes.' })
      await expect(dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', emitResponses: false,
        ...(selection === 'session' ? {} : { allowedTools: ['run_command', 'task_output', ...(selection === 'explicit' ? ['configure_service'] : [])] }),
      })).resolves.toMatchObject({ ok: true })
      expect(observed, JSON.stringify(toolResults)).toEqual([selection !== 'restricted'])
      const storage = createHbsHarnessStorage({ resolveDatabase: getDb })
      const initial = (await storage.load(sessionId))!
      enqueueRuntimeTaskNotification({ sessionId, workspacePath: workspaceRoot, taskId: 'completed-command',
        origin: 'agent', autoResumeEligible: true, kind: 'background_command_completed', status: 'completed', priority: 'next',
        data: { sourceTurnId: initial.turns[0]!.id, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId) } })
      await vi.waitFor(async () => expect((await storage.load(sessionId))?.turns[1]?.status).toBe('completed'), { timeout: 5000 })
      expect(observed).toEqual([selection !== 'restricted', selection !== 'restricted'])
      expect(inventory).toHaveBeenCalledTimes(selection === 'restricted' ? 0 : 2)
    } finally { release(); initializeChatRuntime(() => null) }
  })

  it('carries a pending admitted image through durable Core without a legacy user write', async () => {
    harness.providerName = 'anthropic-messages'
    const sessionId = 'session-durable-core-image'
    createSession({
      id: sessionId,
      title: 'Durable Core image',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    harness.providerSendHarnessCoreModelMessage.mockImplementation(() => (async function* () {
      yield { type: 'text', content: 'Turn left at the lift.' }
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    const admission = admittedUserTurn({
      messageId: 'durable-core-image-user',
      displayContent: 'Where should I go?',
      attachments: [{
        type: 'image',
        name: 'hospital-map.png',
        mimeType: 'image/png',
        content: ONE_PIXEL_PNG_BASE64,
      }],
    })

    await expect(dispatchChatToSession({
      sessionId,
      content: 'Where should I go?',
      rawUserContent: 'Where should I go?',
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'anthropic',
      model: 'claude-sonnet-4-5',
      allowedTools: [],
      requestId: 'request-durable-core-image',
      emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })

    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    const providerInput = harness.providerSendHarnessCoreModelMessage.mock.calls[0]?.[0]
    expect(providerInput?.messages.at(-1)?.images).toEqual([
      expect.objectContaining({ name: 'hospital-map.png', mediaType: 'image/png' }),
    ])
    expect(getMessages(sessionId).map((message) => message.id)).toEqual([
      'durable-core-image-user',
      expect.stringMatching(/^assistant-/u),
    ])
  })

  it('preserves the quoted original and user annotation through Core dispatch, persisted history and edit rewind', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'session-core-file-annotation'
    createCoreProfileSession(sessionId, 'File annotation')
    harness.providerSendHarnessCoreModelMessage.mockImplementation(() => (async function* () {
      yield { type: 'text', content: 'Annotation reviewed.' }
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    const quote = { sourceRole: 'user' as const, sourceLabel: 'source.ts', scope: 'selection' as const,
      text: `\t${'source original line\r\n'.repeat(400)}  `,
      source: { workspacePath: 'F:/original-project', relativePath: 'src/source.ts', startLine: 12, endLine: 411 },
      annotation: { id: 'file-annotation-1', note: '  请检查缩进\r\n并保留原文  ' } }
    const normalized = normalizeRendererChatUserTurnDraft({ version: 1, messageId: 'file-annotation-user', displayContent: '', quotes: [quote] })
    if (!normalized.ok) throw new Error(normalized.reasonCode)
    const admission = normalized.admission
    await expect(dispatchChatToSession({ sessionId, content: projectAdmittedChatUserTurnModelContent(admission), rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], requestId: 'file-annotation-first', emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })
    const firstInput = harness.providerSendHarnessCoreModelMessage.mock.calls[0]![0] as { messages: Array<{ role: string; content: string }> }
    const firstReference = [...firstInput.messages].reverse().find((message) => message.role === 'user')!.content.split('\n').find((line) => line.startsWith('{"reference":'))!
    expect(JSON.parse(firstReference)).toMatchObject({ content: quote.text, source: quote.source, userAnnotation: quote.annotation })
    const followup = admittedUserTurn({ messageId: 'file-annotation-followup', displayContent: '继续检查' })
    await expect(dispatchChatToSession({ sessionId, content: followup.displayContent, rawUserContent: followup.displayContent,
      userMessageId: followup.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: followup,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], requestId: 'file-annotation-next', emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })
    const secondInput = harness.providerSendHarnessCoreModelMessage.mock.calls[1]![0] as { messages: Array<{ role: string; content: string }> }
    expect(secondInput.messages.some((message) => message.content.includes(firstReference))).toBe(true)
    const rewound = beginSessionHistoryRewind({ sessionId, userMessageId: admission.messageId, requestId: 'file-annotation-rewind', expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
    expect(rewound.rewindStatus.pending?.draft.quotes).toEqual([quote])
  })

  describe('media_read dispatch', () => {
    // One second of silent 16 kHz PCM. No external material or paid provider is needed.
    const wav = Buffer.concat([Buffer.from('52494646247d000057415645666d74201000000001000100803e0000007d00000200100064617461007d0000', 'hex'), Buffer.alloc(32_000)])
    const audio = { type: 'file' as const, name: 'sound.wav', mimeType: 'audio/wav', content: wav.toString('base64') }
    const astra = 'gpt-6.3-astra', gemini = 'gemini-3-pro-preview'
    const send = async (id: string, options: { workspace?: boolean; allowedTools?: string[]; manual?: boolean; empty?: boolean } = {}) => {
      const admission = admittedUserTurn({ messageId: id + '-user', displayContent: 'Review sound.wav.', ...(!options.workspace && !options.empty ? { attachments: [audio] } : {}) })
      return dispatchChatToSession({ sessionId: id, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: harness.providerName === 'google-generate-content' ? 'google' : 'openai',
        model: harness.requestedModel, requestId: id + '-request', emitResponses: false,
        ...(options.allowedTools ? { allowedTools: options.allowedTools } : {}),
        ...(options.manual ? { astra: { media: { index: 0, name: audio.name, kind: 'audio' as const } } } : {}),
      })
    }
    const exercise = async (provider: 'google' | 'openai', workspace: boolean, secretaryId?: string, metadataOnly = false) => {
      const { readHbsStoredMediaRoute } = await import('@shared/providers/googleMultimodalFiles')
      const id = secretaryId ?? 'media-read-' + provider + (workspace ? '-workspace' : '-attachment')
      harness.providerName = provider === 'google' ? 'google-generate-content' : 'openai-responses'
      harness.requestedModel = provider === 'google' ? gemini : astra
      if (workspace) {
        const root = registerCoreToolWorkspace(id, id)
        fs.writeFileSync(path.join(root, audio.name), wav)
        createSession({ id, title: id, createdAt: 1, updatedAt: 1,
          metadata: durableCoreWorkspaceToolMetadata(root, ['media_read'], id),
          hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
      } else if (!secretaryId) createCoreProfileSession(id, id)
      const requests: HarnessModelRequest[] = []
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        requests.push(request)
        if (requests.length === 1 && request.tools.some(tool => tool.name === 'media_read')) {
          const text = request.messages.flatMap(message => message.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n')
          const handle = text.match(/attachment:[a-f0-9]{64}/u)?.[0]
          const args = { ...(metadataOnly ? { metadata_only: true } : { source_version: 'sha256:' + createHash('sha256').update(wav).digest('hex') }), path: workspace ? audio.name : 'hongbaoshu://attachment/' + encodeURIComponent(handle ?? ''), start_sec: 0.25, end_sec: 0.75, tracks: ['audio'] }
          yield { type: 'tool_call', call: { id: id + '-call', name: 'media_read', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', finishReason: 'stop' }
      } }
      const result = await send(id, secretaryId ? {} : { workspace, allowedTools: ['media_read'] })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      const tools = requests[0]!.tools
      if (secretaryId) expect(tools.map(tool => tool.name)).toEqual(['media_read'])
      expect(tools.map(tool => tool.name)).not.toContain('video_read')
      const readers = tools.filter(tool => tool.name === 'media_read')
      expect(readers, JSON.stringify(tools.map(tool => tool.name))).toHaveLength(1)
      expect(JSON.stringify(readers[0]!.inputSchema).includes('"fps"')).toBe(provider === 'google')
      expect(requests).toHaveLength(2)
      const reply = requests[1]!.messages.find(message => message.toolResult?.callId === id + '-call')
      expect(reply?.toolResult?.status, JSON.stringify(reply)).toBe('completed')
      const file = reply!.content.find(part => part.type === 'file')
      if (metadataOnly) {
        expect(file).toBeUndefined()
        expect(reply?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"transfer":"metadata_only"') })
        return
      }
      expect(file).toMatchObject({ name: audio.name, source: { type: 'url', sha256: 'sha256:' + createHash('sha256').update(wav).digest('hex') },
        slice: { audio: { startOffsetSeconds: 0.25, endOffsetSeconds: 0.75 } } })
      if (file?.source.type !== 'url') throw new Error('Expected a host-backed file')
      expect(readHbsStoredMediaRoute(file.source.url)).toBe(provider)
      if (!workspace && !secretaryId) expect(harness.workspaceAuthorityPathResolutionCount).toBe(0)
    }
    it('inspects a session attachment without emitting any audio', () => exercise('openai', false, undefined, true))
    it.each(['google', 'secretary', 'openai'])('routes YouTube in an empty %s session without filesystem authority', async mode => {
      let id = 'url-only-' + mode
      harness.providerName = mode === 'openai' ? 'openai-responses' : 'google-generate-content'
      harness.requestedModel = mode === 'openai' ? astra : gemini
      if (mode === 'secretary') {
        await installSecretaryFixture()
        const { secretaryRequest } = await import('../../secretary/secretary-runtime')
        id = (await secretaryRequest('newTopic', { name: 'URL review' }) as { sessionId: string }).sessionId
        await secretaryRequest('saveTopicConfig', { sessionId: id, allowedTools: ['media_read'], model: 'api_google::' + gemini })
      } else createCoreProfileSession(id, id)
      const requests: HarnessModelRequest[] = []
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        requests.push(request)
        if (requests.length === 1 && request.tools.some(t => t.name === 'media_read')) {
          const args = { path: 'https://youtu.be/abcdeFG_123?si=abc', start_sec: 1, end_sec: 4,
            ...(mode !== 'openai' ? { fps: 2, processing: 'static', content_layers: ['frames', 'audio'], detail: 'high' } : {}) }
          yield { type: 'tool_call', call: { id: 'watch', name: 'media_read', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', finishReason: 'stop' }
      } }
      const outcome = await send(id, { empty: true, ...(mode === 'openai' ? { allowedTools: ['media_read'] } : {}) })
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true })
      expect(requests[0]!.tools.filter(t => t.name === 'media_read')).toHaveLength(1)
      const reply = requests[1]!.messages.find(m => m.toolResult?.callId === 'watch')
      if (mode === 'openai') {
        expect(reply?.toolResult?.status).toBe('failed')
        expect(JSON.stringify(reply?.content)).toMatch(/browser.*record_clip.*hongbaoshu:\/\/attachment/u)
      } else {
        expect(reply?.content.find(part => part.type === 'file')).toMatchObject({
          source: { type: 'url', url: 'https://www.youtube.com/watch?v=abcdeFG_123', mediaType: 'video/mp4' },
          detail: 'high', slice: { video: { startOffsetSeconds: 1, endOffsetSeconds: 4, fps: 2, contentLayers: ['frames', 'audio'] } },
        })
      }
      expect(harness.workspaceAuthorityPathResolutionCount).toBe(0)
    })

    it('binds a media-only secretary to the direct attachment reader without file or device tools', async () => {
      await installSecretaryFixture()
      const { secretaryRequest } = await import('../../secretary/secretary-runtime')
      const { sessionId } = await secretaryRequest('newTopic', { name: 'Media review' }) as { sessionId: string }
      await secretaryRequest('saveTopicConfig', { sessionId, allowedTools: ['media_read'], model: 'api_google::' + gemini })
      await exercise('google', false, sessionId)
    })
    it('binds a Google session attachment without filesystem access', () => exercise('google', false))
    it('binds Google workspace media to the authorized version', () => exercise('google', true))
    it.skipIf(spawnSync('ffprobe', ['-version'], { windowsHide: true }).status !== 0)('binds OpenAI workspace media without Gemini-only parameters', () => exercise('openai', true))

    it.each([
      ['openai', astra, 'default', true],
      ['openai', 'gpt-5.6', 'other-model', false],
      ['openai', astra, 'media_read', false],
      ['openai', astra, 'media_read:openai', false],
      ['openai', astra, 'media_read:google', true],
      ['google', gemini, 'default', true],
      ['google', 'gemini-2.5-pro', 'other-model', false],
      ['google', gemini, 'media_read:google', false],
      ['google', gemini, 'media_read:openai', true],
      ['google', gemini, 'read-only-selection', false],
    ] as const)('respects %s model %s and %s', async (provider, model, setting, available) => {
      const id = 'media-read-' + provider + '-' + setting.replace(':', '-')
      harness.providerName = provider === 'google' ? 'google-generate-content' : 'openai-responses'
      harness.requestedModel = model
      if (setting.startsWith('media_read')) harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { 文件操作: true, [setting]: false } }]
      createCoreProfileSession(id, id)
      const requests: HarnessModelRequest[] = []
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        requests.push(request)
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', finishReason: 'stop' }
      } }
      const result = await send(id, setting === 'read-only-selection' ? { allowedTools: ['file_read'] } : {})
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      const names = requests[0]!.tools.map(tool => tool.name)
      expect(names).toContain('read')
      expect(names).not.toContain('video_read')
      expect(names.filter(name => name === 'media_read'), JSON.stringify(names)).toHaveLength(available ? 1 : 0)
    })

    it.each(['first request', 'frozen intervals', 'legacy receipt', 'changed endpoint', 'unresolved transcript'] as const)(
      'keeps manual Astra review isolated on checkpoint retry after %s', async scenario => {
        const { resolveAstraTurn } = await import('../../providers/openai-responses/astra-turn')
        const { createProviderContinuation } = await import('../../providers/protocol/provider-continuation')
        const sessionId = 'media-review-retry-' + scenario.replace(' ', '-')
        const scope = { provider: 'openai', protocol: 'openai-responses', modelId: astra, endpoint: 'https://api.openai.com/v1' }
        harness.providerName = 'openai-responses'
        harness.requestedModel = astra
        createCoreProfileSession(sessionId, sessionId)
        const file = scenario === 'first request' ? audio : { ...audio, name: 'clip.mp4', mimeType: 'video/mp4' }
        const selection = { index: 0, name: file.name }
        const options = scenario === 'first request' ? { media: { ...selection, kind: 'audio' as const } }
          : { media: { ...selection, kind: 'transcript' as const, keywords: ['private-query'] } }
        const frozen = { media: { ...selection, kind: 'video', intervals: [{ start: 1, end: 2 }] } }
        const user = admittedUserTurn({ messageId: sessionId + '-user', displayContent: 'review', attachments: [file] })
        const requests: HarnessModelRequest[] = []
        harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'text_delta', delta: 'Partial' }
            if (scenario !== 'first request' && scenario !== 'unresolved transcript') {
              const original = scenario === 'changed endpoint' ? { ...scope, endpoint: 'https://other.invalid/v1' } : scope
              yield { type: 'provider_continuation', continuation: createProviderContinuation(original, {
                astra: { turnId: request.turnId, messageId: user.messageId, options: frozen },
              }) }
            }
            yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'interrupted', retryable: true } }
          } else {
            yield { type: 'text_delta', delta: 'Recovered' }
            yield { type: 'done', finishReason: 'stop' }
          }
        } }
        const result = await dispatchChatToSession({ sessionId, content: user.displayContent, rawUserContent: user.displayContent,
          userMessageId: user.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: user,
          backendType: 'native_agent', apiProvider: 'openai', model: astra, emitResponses: false,
          // Legacy turns only carried the resolved selection on the assistant's continuation.
          ...(scenario === 'legacy receipt' ? {} : { astra: options }) })
        expect(result).toMatchObject({ ok: false, completed: true })
        const history = readHbsHarnessCoreSessionHistory({ sessionId })
        expect(JSON.stringify(history)).not.toContain('private-query')
        const retry = await handleChatContinue({ sessionId, continuationMessageId: history.turnSettlement!.assistantMessageId! })
        if (scenario === 'unresolved transcript' || scenario === 'changed endpoint') {
          expect(retry).toMatchObject({ ok: false })
          expect(requests).toHaveLength(1)
          return
        }
        expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, assistantResponseText: 'Recovered' })
        expect(requests).toHaveLength(2)
        const checkpoint = history.turnSettlement!.samplingCheckpoint!.requestId
        expect(readHbsHarnessCoreSessionHistory({ sessionId }).turnSettlement?.retryOf).toBe(checkpoint)
        expect(requests[1]!.tools.some(tool => tool.name === 'media_read')).toBe(false)
        expect(resolveAstraTurn(requests[1]!, { provider: 'openai', baseUrl: scope.endpoint, model: astra }, scope)?.options)
          .toEqual(scenario === 'first request' ? options : frozen)
      })

    it.each(['media_read', 'media_read:openai'])('separates manual review from the %s switch', async setting => {
      const { resolveAstraTurn } = await import('../../providers/openai-responses/astra-turn')
      const id = 'media-manual-' + setting.replace(':', '-')
      harness.providerName = 'openai-responses'
      harness.requestedModel = astra
      harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { 文件操作: true, [setting]: false } }]
      createCoreProfileSession(id, id)
      const requests: HarnessModelRequest[] = []
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        requests.push(request)
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', finishReason: 'stop' }
      } }
      const result = await send(id, { manual: true })
      if (setting === 'media_read:openai') {
        expect(result).toMatchObject({ ok: false })
        expect(requests).toHaveLength(0)
      } else {
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
        expect(requests[0]!.tools.some(tool => tool.name === 'media_read')).toBe(false)
        const endpoint = 'https://api.openai.com/v1'
        expect(resolveAstraTurn(requests[0]!, { provider: 'openai', baseUrl: endpoint, model: astra },
          { provider: 'openai', protocol: 'openai-responses', modelId: astra, endpoint })?.options.media).toEqual({ index: 0, name: audio.name, kind: 'audio' })
      }
    })
  })

  it('retains originals and lets a real Core tool call read a user file without a workspace grant', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'session-core-retained-file'
    createCoreProfileSession(sessionId, 'Retained original')
    const original = Buffer.from('A durable UTF-8 attachment: 中文原件')
    const rawRequests: HarnessModelRequest[] = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
        rawRequests.push(request)
        const callId = `${request.turnId}-read-retained-file`
        const result = request.messages.find((message) => message.toolResult?.callId === callId)
        if (!result) {
          const text = request.messages.flatMap((message) => message.content.flatMap((part) => part.type === 'text' ? [part.text] : [])).join('\n')
          const attachmentId = text.match(/attachment:[a-f0-9]{64}/u)?.[0]
          expect(attachmentId).toBeTruthy()
          expect(request.tools.filter(tool => tool.name === 'read')).toHaveLength(1)
          expect(request.tools.map(tool => tool.name)).not.toContain('read_chat_attachment')
          const args = { path: `hongbaoshu://attachment/${encodeURIComponent(attachmentId!)}`, format: 'text' }
          yield { type: 'tool_call', call: { id: callId, name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        expect(result.toolResult?.status).toBe('completed')
        expect(JSON.stringify(result.content)).toContain('中文原件')
        yield { type: 'text_delta', delta: 'The retained attachment was read.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const admission = admittedUserTurn({ messageId: 'retained-file-user', displayContent: 'Read this original.', attachments: [{ type: 'file', name: 'note.txt', mimeType: 'text/plain', content: original.toString('base64'), source: { workspacePath: 'F:\\source-no-longer-present', relativePath: 'note.txt' } }] })
    const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent, userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], requestId: 'retained-file-request', emitResponses: false })
    expect(result).toMatchObject({ ok: true, completed: true })
    const followup = admittedUserTurn({ messageId: 'retained-file-followup', displayContent: 'Read the same saved file again.' })
    expect(await dispatchChatToSession({ sessionId, content: followup.displayContent, rawUserContent: followup.displayContent, userMessageId: followup.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: followup, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], requestId: 'retained-file-followup-request', emitResponses: false })).toMatchObject({ ok: true, completed: true })
    expect(rawRequests).toHaveLength(4)
    expect(harness.workspaceAuthorityPathResolutionCount).toBe(0)
    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    const row = getMessages(sessionId).find((message) => message.id === admission.messageId)!
    expect(JSON.parse(row.attachments!)).toEqual(admission.attachments)
    expect(row.content).toBe(admission.displayContent)
    expect(row.metadata).toContain(original.toString('base64'))
  })

  it('exposes Turn-1 hongbaoshu://attachment image handles and lets Core read inline chat image metadata without workspace grants', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'session-core-retained-inline-image'
    createCoreProfileSession(sessionId, 'Retained inline image')
    const rawRequests: HarnessModelRequest[] = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
        rawRequests.push(request)
        const callId = `${request.turnId}-read-inline-image-index`
        const result = request.messages.find((message) => message.toolResult?.callId === callId)
        if (!result) {
          const text = request.messages.flatMap((message) => message.content.flatMap((part) => part.type === 'text' ? [part.text] : [])).join('\n')
          const imageAddress = text.match(/hongbaoshu:\/\/attachment\/image-[a-f0-9]{32}/u)?.[0]
          expect(imageAddress).toBeTruthy()
          const args = { path: 'hongbaoshu://attachment', format: 'metadata' }
          yield { type: 'tool_call', call: { id: callId, name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        expect(result.toolResult?.status).toBe('completed')
        expect(JSON.stringify(result.content)).toContain('ref-girl.png')
        expect(JSON.stringify(result.content)).toMatch(/hongbaoshu:\/\/attachment\/image-[a-f0-9]{32}/u)
        yield { type: 'text_delta', delta: 'Inline image attachment handle verified.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const admission = admittedUserTurn({
      messageId: 'retained-inline-image-user',
      displayContent: 'Generate from this reference photo.',
      attachments: [{
        type: 'image',
        name: 'ref-girl.png',
        mimeType: 'image/png',
        content: ONE_PIXEL_PNG_BASE64,
      }],
    })
    const result = await dispatchChatToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      model: 'deepseek-v4-flash',
      allowedTools: [],
      requestId: 'retained-inline-image-request',
      emitResponses: false,
    })
    expect(result).toMatchObject({ ok: true, completed: true })
    expect(rawRequests).toHaveLength(2)
    expect(harness.workspaceAuthorityPathResolutionCount).toBe(0)
  })

  it('rejects a pending file when the raw Provider implementation has no tool-call path without claiming legacy', async () => {
    harness.providerName = 'xai-responses'
    harness.rawHarnessModel = createChunkBackedRawHarnessModel(
      (params) => harness.providerSendHarnessCoreModelMessage(params),
      false,
    )
    const sessionId = 'session-core-profile-file-fallback'
    createSession({
      id: sessionId,
      title: 'File fallback',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const admission = admittedUserTurn({
      messageId: 'core-profile-file-user',
      displayContent: 'Read this note.',
      attachments: [{
        type: 'file',
        name: 'note.txt',
        mimeType: 'text/plain',
        content: Buffer.from('hello').toString('base64'),
      }],
    })

    await expect(dispatchChatToSession({
      sessionId,
      content: 'Read this note.',
      rawUserContent: 'Read this note.',
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      model: 'deepseek-v4-flash',
      allowedTools: [],
      requestId: 'request-core-profile-file-fallback',
      emitResponses: false,
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_session_core_route_unsupported',
    })

    expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    expect(getSessionMetadata(sessionId)).toHaveProperty(
      HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
      { schemaVersion: 1, owner: 'unassigned_v1' },
    )
    expect(getMessages(sessionId)).toEqual([])
  })
})
