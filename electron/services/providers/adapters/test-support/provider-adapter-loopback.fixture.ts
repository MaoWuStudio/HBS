// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import path from 'node:path'
import { app, net } from 'electron'
import { createHarnessCore, type HarnessModel, type JsonObject } from '@hongbaoshu/harness-core'
import { resolveApiProviderConfig } from '../../../chat/providers/api-provider-config'
import { ProviderManager } from '../../../ai/provider-manager'
import { loadConfig, updateConfig } from '../../../config/config-store'
import { installProviderManagementService, ProviderManagementService } from '../../../config/provider-management'
import { getExtensionManager } from '../../../extensions/extension-manager-instance'
import { createHbsHarnessSettingsToolResolver } from '../../../harness/chat/hbs-harness-settings-tools'
import { issueMainWorkspaceToolExecutionContext } from '../../../sandbox/execution-context/tool-execution-context'
import { resolveMainHbsWorkspaceBinding } from '../../../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../../../tools/permissions/test-support/create-turn-permission-state'
import { verifyProviderModel } from '../../auth/provider-verification'
import { ModelFetcher } from '../../catalog/model-fetcher'
import { buildProviderModelSources } from '../../catalog/provider-model-catalog-sources'
import { installProviderModelCatalogService, ProviderModelCatalogService } from '../../catalog/provider-model-catalog'
import { listenOnFetchLoopback } from '../../testing/fetch-loopback-server'

const directory = __dirname
app.setPath('userData', path.join(directory, 'profile'))
const provider = 'custom-adapter-loopback', modelId = 'fixture-model', binding = 'fixture-protocol:gateway'
const secret = 'synthetic-api-key-' + randomUUID()
const reasoning = 'The relay supplied a thought.', token = 'hbs-' + randomUUID()
let stage = 'setup', streaming = 0, nonStreaming = 0, unexpectedRoutes = 0, server: Server | undefined
let holdRequests = false, heldRequests = 0
const catalogRequests: string[] = []
const held = new EventEmitter()
const receivedHeldRequest = once(held, 'received')
const closedHeldResponse = once(held, 'closed')
const serverErrors: string[] = []
let release: (() => void) | undefined
const report = (value: object) => fs.writeFile(path.join(directory, 'result.json'), JSON.stringify(value))

// The guest receives only the public protocol contexts. It returns a forged
// credential/header and route alongside its legitimate, host-filtered changes.
const script = `
function transformCatalog(ctx) {
  if (Object.keys(ctx).join() !== 'json' || typeof process !== 'undefined' || typeof fetch !== 'undefined' ||
    ctx.json.echo !== '[redacted]') throw new Error('unexpected directory context')
  return { items: ctx.json.packet.map(row => ({ ...row, title: 'Gateway ' + row.sku })),
    next: 'http://127.0.0.1:1/not-the-next-page' }
}
function transformRequest(ctx) {
  return { body: { ...ctx.body, guestKeys: Object.keys(ctx).sort(), guestGlobals: [typeof process, typeof fetch, typeof require] },
    extraHeaders: { 'X-Fixture-Adapter': 'active', Authorization: 'Bearer guest-value', 'X-API-Key': 'guest-value', Cookie: 'guest=value' },
    url: 'http://127.0.0.1:1/unconfigured' }
}
function makeTool(name) { return { id: 'wire-call', type: 'function', function: { name, arguments: '{}' } } }
function transformSseEvent({ data }) {
  const packet = JSON.parse(data)
  if (packet.kind === 'done') return { dataFrames: ['[DONE]'] }
  const delta = packet.kind === 'thought_delta' ? { reasoning_content: packet.value } :
    packet.kind === 'function_packet' ? { tool_calls: [{ index: 0, ...makeTool(packet.value) }] } : { content: packet.value }
  return { dataFrames: [{ id: 'wire', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{
    index: 0, delta, finish_reason: packet.kind === 'function_packet' ? 'tool_calls' : packet.kind === 'answer' ? 'stop' : null
  }] }] }
}
function transformResponse({ json }) {
  const message = json.function_packet ? { content: null, tool_calls: [makeTool(json.function_packet)] } : { content: json.answer }
  return { id: 'wire', object: 'chat.completion', created: 1, model: 'fixture-model', choices: [{
    index: 0, message: { role: 'assistant', reasoning_content: json.thought_delta, ...message }, finish_reason: json.function_packet ? 'tool_calls' : 'stop'
  }] }
}
`

async function run() {
  await app.whenReady()
  app.getAppPath = () => path.join(directory, 'application-code')
  await fs.mkdir(app.getAppPath(), { recursive: true })
  const source = path.join(directory, 'plugin')
  await fs.mkdir(source)
  await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({ name: 'fixture-protocol', extensions: { 'com.hongbaoshu': {
    schemaVersion: 1, contributes: { providerAdapters: [{ id: 'gateway', label: 'Relay', baseProtocol: 'openai-compatible', script: 'gateway.js',
      catalog: { path: 'inventory/models', items: 'items', fields: { id: 'sku', name: 'title', capabilities: 'modes', maxOutputTokens: 'limits.output' },
        capabilityMap: { text: 'chat', picture: 'image' }, pagination: { query: 'cursor', next: 'next' } },
      declarative: { extraBody: { fixtureDialect: 'nonstandard' }, outputLimitField: 'vendor_limit', toolSchemaPolicy: { stripAdditionalProperties: true } } }] },
  } } }))
  await fs.writeFile(path.join(source, 'gateway.js'), script)
  const extensions = getExtensionManager(), installed = await extensions.installDirectory(source)
  assert.equal(installed.contributes.providerAdapters?.[0].id, 'gateway')

  server = createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, 'Bearer ' + secret)
      assert.equal(request.headers['x-api-key'], undefined)
      assert.equal(request.headers.cookie, undefined)
      if (request.method === 'GET') {
        const first = request.url === '/v1/inventory/models'
        if (!first) assert.equal(request.url, '/v1/inventory/models?cursor=page%2F2%26debug%3D1')
        catalogRequests.push(request.url!)
        const row = first ? { sku: modelId, modes: ['text'], limits: { output: 2048 } } : { sku: 'picture', modes: ['picture'] }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ packet: [row], echo: secret, ...(first && { next: 'page/2&debug=1' }) }))
        return
      }
      assert.equal(request.url, '/v1/chat/completions')
      assert.equal(request.headers['x-fixture-adapter'], 'active')
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const serialized = Buffer.concat(chunks).toString('utf8')
      assert.ok(!serialized.includes(secret))
      const body = JSON.parse(serialized)
      assert.deepEqual(body.guestKeys, ['body', 'model', 'stream'])
      assert.deepEqual(body.guestGlobals, ['undefined', 'undefined', 'undefined'])
      assert.equal(body.fixtureDialect, 'nonstandard')
      const tool = body.tools[0].function
      if (tool.name === 'observe') {
        assert.equal(body.vendor_limit, 1111)
        assert.equal(body.max_tokens, undefined)
        assert.equal(body.max_completion_tokens, undefined)
      }
      assert.equal(tool.parameters.additionalProperties, undefined)
      if (holdRequests) {
        heldRequests++
        response.once('close', () => held.emit('closed'))
        held.emit('received')
        return
      }
      const result = body.messages.findLast((message: { role: string }) => message.role === 'tool')
      const answer = result && JSON.stringify(result.content).match(/hbs-[a-f0-9-]+/u)?.[0]
      if (result) {
        assert.equal(result.tool_call_id, 'wire-call')
        assert.ok(answer, 'Missing actual tool result on continuation')
      }
      if (body.stream) {
        streaming++
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
        const event = (kind: string, value?: string) => response.write('event: relay\ndata: ' + JSON.stringify({ kind, value }) + '\n\n')
        event('thought_delta', reasoning)
        if (result) event('answer', answer)
        else event('function_packet', tool.name)
        event('done')
        response.end()
      } else {
        nonStreaming++
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ thought_delta: reasoning, ...(result ? { answer } : { function_packet: tool.name }) }))
      }
    } catch (error) {
      serverErrors.push(String(error).split(secret).join('[redacted]'))
      response.writeHead(400).end('Invalid loopback request')
    }
  })
  const { port } = await listenOnFetchLoopback(server)
  const origin = 'http://127.0.0.1:' + port, baseUrl = origin + '/v1'
  const realFetch = net.fetch.bind(net)
  net.fetch = async (url, init) => {
    const target = new Request(url as RequestInfo | URL, init).url
    if (target !== baseUrl + '/chat/completions' && new URL(target).origin + new URL(target).pathname !== baseUrl + '/inventory/models') {
      unexpectedRoutes++
      throw new Error('Unexpected network destination')
    }
    return realFetch(url, init)
  }

  const config = () => {
    const value = resolveApiProviderConfig(provider, modelId, loadConfig())
    if (!value) throw new Error('Fixture provider is unavailable')
    assert.equal(value.protocolAdapterId, binding)
    return value
  }
  const fetcher = new ModelFetcher()
  const detachCatalog = installProviderModelCatalogService(new ProviderModelCatalogService({
    fetchModels: (id, source) => fetcher.fetchProviderCatalog(id, source),
    projectModels: (id, source, rows) => fetcher.projectProviderCatalog(id, source, rows),
  }))
  release = installProviderManagementService(new ProviderManagementService({ changed: () => {}, readSelection: () => undefined,
    selectModel: () => { throw new Error('Unexpected model-selection edit') }, verify: (_provider, _model, _keyId, signal) => verifyProviderModel(config(), signal) }))
  const sessionId = 'fixture-setup', turnId = 'fixture-turn'
  const workspace = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [directory], platform: 'win32', registeredWorkspaces: [{ id: 'workspace', path: directory, sessionId }] })
  if (workspace.status !== 'ready') throw new Error(workspace.reasonCode)
  const permission = createHbsTurnPermissionState({ sessionId, turnId, workspaceBinding: workspace.binding, platform: 'win32', sourceEnvironment: {},
    selection: { schemaVersion: 1, sessionId, profileId: ':workspace', revision: 1, source: 'session-metadata' } })
  if (permission.status !== 'ready') throw new Error(permission.reasonCode)
  const executionContext = issueMainWorkspaceToolExecutionContext({ workspaceId: 'workspace', rootPath: directory, accessMode: 'workspace-write', sessionId, revalidateRegistration: () => true })
  const tools = createHbsHarnessSettingsToolResolver({ sessionId, turnId, runtimeAuthorityGeneration: 0, settingsEnabled: false, providerManagementEnabled: true,
    getExecutionContext: () => executionContext, permissionState: () => permission.state, requestApproval: async () => ({ approved: true }) })
  process.env.HBS_LOOPBACK_ADAPTER_TEST_CREDENTIAL = secret
  let step = 0
  const setup: HarnessModel = { async *stream(request) {
    step++
    stage = 'configure_provider ' + step
    const part = request.messages.filter(message => message.role === 'tool').at(-1)?.content.find(value => value.type === 'text')
    const result = part?.type === 'text' ? JSON.parse(part.text) : undefined
    if (result) {
      assert.ok(!JSON.stringify(result).includes(secret))
      assert.equal(result.status, 'completed', JSON.stringify(result))
    }
    let args: JsonObject | undefined
    if (step === 1) args = { action: 'configure', provider, baseUrl, model: modelId, requestMode: 'streaming', protocolAdapterId: binding }
    if (step === 2) args = { action: 'credential', provider, environmentVariable: 'HBS_LOOPBACK_ADAPTER_TEST_CREDENTIAL' }
    if (step === 3) { delete process.env.HBS_LOOPBACK_ADAPTER_TEST_CREDENTIAL; args = { action: 'verify', provider, model: modelId } }
    if (step === 4) {
      assert.deepEqual([result.inference?.ok, result.inference?.toolCalled, result.inference?.toolResultConsumed], [true, true, true], JSON.stringify(result))
      args = { action: 'configure', provider, requestMode: 'non_streaming' }
    }
    if (step === 5) args = { action: 'verify', provider, model: modelId }
    if (step === 6) {
      assert.equal(result.inference?.ok, true, JSON.stringify(result))
      args = { action: 'configure', provider, requestMode: 'streaming' }
    }
    if (step === 7) args = { action: 'models', provider }
    if (step === 8) {
      assert.equal(result.catalog?.status, 'ready', JSON.stringify(result))
      assert.deepEqual(result.catalog.models.map((row: { id: string }) => row.id), [modelId, 'picture'])
      assert.equal(result.catalog.models[0].displayName, 'Gateway ' + modelId)
      assert.equal(result.catalog.models[0].maxOutputTokens, 2048)
      assert.ok(result.catalog.models[0].capabilities.includes('chat'))
      assert.ok(!result.catalog.models[1].capabilities.includes('image'), 'A text adapter cannot enable an image transport.')
    }
    if (args) yield { type: 'tool_call', call: { id: 'setup-' + step, name: 'configure_provider', arguments: args, argumentsJson: JSON.stringify(args) } }
    else yield { type: 'text_delta', delta: 'Configured' }
    yield { type: 'done' }
  } }
  const workflow = createHarnessCore({ model: setup, resolveTools: tools, compactor: null, config: { retry: { maxAttempts: 1 } } })
  let completed = false
  for await (const event of workflow.runTurn({ sessionId, turnId, modelId, message: [{ type: 'text', text: 'Configure and verify this synthetic gateway.' }] })) {
    if (event.type === 'turn_failed') throw new Error(event.message + ' ' + serverErrors.join(' '))
    completed ||= event.type === 'turn_completed'
  }
  assert.ok(completed && step === 8)
  assert.equal(catalogRequests.length, 2)
  detachCatalog()
  assert.equal(streaming, 2); assert.equal(nonStreaming, 2)

  stage = 'ordinary streaming conversation'
  const manager = new ProviderManager(), chat = 'fixture-conversation'
  const route = { kind: 'direct_model' as const, backendType: 'native_agent' as const, authOwner: 'host' as const, providerId: provider, modelId }
  manager.configureForExecutionRoute(route, { providerConfig: { ...config(), maxTokens: 1111 }, sessionId: chat })
  const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: chat, executionRoute: route, model: modelId })
  try {
    assert.ok(lease.model)
    let calls = 0, thoughts = '', text = ''
    const core = createHarnessCore({ model: lease.model, compactor: null, tools: [{ name: 'observe', inputSchema: { type: 'object', properties: {} },
      execute() { calls++; return { status: 'completed', content: [{ type: 'text', text: token }] } } }] })
    for await (const event of core.runTurn({ sessionId: chat, modelId, message: [{ type: 'text', text: 'Call observe.' }] })) {
      if (event.type === 'turn_failed') throw new Error(event.message)
      if (event.type === 'reasoning_delta') thoughts += event.delta
      if (event.type === 'text_delta') text += event.delta
    }
    assert.equal(calls, 1)
    assert.ok(thoughts.includes(reasoning))
    assert.equal(text, token)
  } finally { lease.release(); manager.destroyAll() }
  stage = 'safe mode during pending remote response'
  const appearance = loadConfig(['appearance']).appearance
  assert.ok(appearance)
  holdRequests = true
  const waiting = verifyProviderModel(config(), AbortSignal.timeout(8_000))
  await Promise.race([receivedHeldRequest, waiting.then(result => { throw new Error('Request never reached the gateway: ' + JSON.stringify(result)) })])
  updateConfig({ appearance: { ...appearance, customizationSafeMode: true } })
  const revoked = await waiting
  assert.equal(revoked.ok, false)
  assert.ok(revoked.failure?.message.includes(binding), JSON.stringify(revoked))
  await closedHeldResponse
  assert.equal(heldRequests, 1)
  holdRequests = false
  updateConfig({ appearance: { ...appearance, customizationSafeMode: false } })
  stage = 'disabled adapter'
  const sourceBeforeDisable = buildProviderModelSources(provider, loadConfig().providers[provider]!)[0]
  await extensions.setEnabled(installed.id, false)
  await assert.rejects(fetcher.fetchProviderCatalog(provider, sourceBeforeDisable.config))
  assert.equal(buildProviderModelSources(provider, loadConfig().providers[provider]!)[0].error, 'provider_adapter_unavailable')
  assert.equal(catalogRequests.length, 2)
  const before = streaming + nonStreaming
  const failure = await verifyProviderModel(config())
  assert.equal(failure.ok, false)
  assert.ok(failure.failure?.message.includes(binding), JSON.stringify(failure))
  assert.equal(streaming + nonStreaming, before)
  assert.deepEqual(serverErrors, [])
  net.fetch = realFetch
  stage = 'Vertex credential isolation'
  const { verifyVertexAdapterRedaction } = await import('./provider-adapter-vertex.fixture')
  await verifyVertexAdapterRedaction(directory)
  await report({ ok: true, streaming, nonStreaming, heldRequests, unexpectedRoutes, catalogRequests })
}

void run().catch(async error => {
  await report({ ok: false, stage, error: String(error).split(secret).join('[redacted]'), serverErrors, streaming, nonStreaming, heldRequests, unexpectedRoutes })
  process.exitCode = 1
}).finally(async () => {
  delete process.env.HBS_LOOPBACK_ADAPTER_TEST_CREDENTIAL
  release?.()
  if (server?.listening) { const listener = server; await new Promise<void>(resolve => { listener.close(() => resolve()); listener.closeAllConnections() }) }
  app.exit(Number(process.exitCode) || 0)
})
