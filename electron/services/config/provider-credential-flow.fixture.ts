// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { app, BrowserWindow, net } from 'electron'
import { createHarnessCore, type HarnessModel, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import { BrowserWorkbenchService, installBrowserWorkbenchHost } from '../browser/browser-workbench-service'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { ensureBrowserControlPlugin } from '../browser/browser-control-plugin'
import { BrowserUserPreferencesStore } from '../browser/browser-user-preferences'
import { ProviderManagementService, installProviderManagementService } from './provider-management'
import { loadConfig, getProviderApiKeyEntries } from './config-store'
import { createHbsHarnessSettingsToolResolver } from '../harness/chat/hbs-harness-settings-tools'
import { issueMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../tools/permissions/test-support/create-turn-permission-state'
import { resolveApiProviderConfig } from '../chat/providers/api-provider-config'
import { verifyProviderModel } from '../providers/auth/provider-verification'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { googleServiceAccountFixture } from '../providers/auth/test-support/google-service-account'
import { ProviderManager } from '../ai/provider-manager'

const directory = process.argv[2], live = process.argv.includes('--live')
const liveAgent = live && process.argv.includes('--agent')
app.setPath('userData', path.join(directory, 'user-data'))
let window: BrowserWindow | undefined, browser: BrowserWorkbenchService | undefined, server: http.Server | undefined, release: (() => void) | undefined
let bootstrapManager: ProviderManager | undefined, releaseBootstrap: (() => void) | undefined
let stage = 'start', secret = 'fixture-bound-cloud-key', requests = 0, tokenExchanges = 0
let lastStatus: unknown
const events: unknown[] = []
const transportObservations: unknown[] = []
const report = (value: object) => fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(value))
const timeout = setTimeout(() => { void report({ ok: false, stage, reason: 'fixture_timeout' }).finally(() => app.exit(2)) }, live ? 300_000 : 60_000)
const waitFor = async (condition: () => boolean) => {
  const deadline = Date.now() + 10_000
  while (!condition()) { if (Date.now() > deadline) throw new Error('fixture_wait_timeout'); await new Promise(resolve => setTimeout(resolve, 20)) }
}
async function run() {
  await app.whenReady()
  app.getAppPath = () => path.join(directory, 'application-code')
  await fs.mkdir(app.getAppPath(), { recursive: true })
  let project = 'hbs-test'
  if (live) {
    const filename = process.env.HBS_LIVE_VERTEX_AUTH_FILE, keyId = process.env.HBS_LIVE_VERTEX_KEY_ID
    project = process.env.HBS_LIVE_VERTEX_PROJECT ?? ''
    if (!filename || !keyId || !project) throw new Error('live_source_required')
    const auth: unknown = JSON.parse(await fs.readFile(filename, 'utf8'))
    const keys = auth && typeof auth === 'object' && 'apiKeys' in auth ? auth.apiKeys : undefined
    const vertex = keys && typeof keys === 'object' && 'google-vertex' in keys ? keys['google-vertex'] : undefined
    const value = vertex && typeof vertex === 'object' ? (vertex as Record<string, unknown>)[keyId] : undefined
    if (typeof value !== 'string' || !value) throw new Error('live_key_unavailable')
    secret = value
  }
  server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    if (request.url === '/download') { response.setHeader('Content-Disposition', 'attachment; filename="credential.txt"'); response.end(secret); return }
    if (request.url === '/model') {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { contents?: { role?: string; parts?: { functionResponse?: { response?: unknown } }[] }[] }
      requests++
      const fnResponses = (body.contents ?? []).flatMap(item => item.parts ?? []).filter(part => part.functionResponse)
      const result = fnResponses.at(-1)
      const token = result ? JSON.stringify(result.functionResponse?.response).match(/hbs-[a-f0-9-]+/)?.[0] : undefined
      if (result) assert.ok(JSON.stringify(body).includes('fixture-thought-signature'), 'Native continuation missing')
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({
        responseId: 'fixture-response',
        candidates: [{
          finishReason: 'STOP',
          content: {
            role: 'model',
            parts: result
              ? [{ thought: true, text: 'Use the tool result.' }, { text: token ?? '' }]
              : [{ functionCall: { id: 'probe-call', name: 'hbs_probe', args: {} }, thoughtSignature: 'fixture-thought-signature' }],
          },
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 44, totalTokenCount: 58 },
      }))
      return
    }
    response.setHeader('Content-Type', 'text/html;charset=utf-8')
    response.setHeader('Content-Security-Policy', "require-trusted-types-for 'script'")
    const escaped = secret.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
    response.end(`<title>Credential setup fixture</title><input id="cloud-key" aria-label="Cloud API Key" readonly value="${escaped}"><a href="/download" download>Download credential</a>`)
  })
  const address = await listenOnFetchLoopback(server)
  const origin = `http://127.0.0.1:${address.port}`
  if (!live) {
    net.fetch = async (input, init) => {
      const request = new Request(input as RequestInfo | URL, init)
      if (request.url === 'https://oauth2.googleapis.com/token') { tokenExchanges++; return Response.json({ access_token: 'fixture-access', expires_in: 3600 }) }
      assert.equal(request.url, 'https://aiplatform.googleapis.com/v1beta1/projects/hbs-test/locations/global/publishers/google/models/gemini-fixture:generateContent',
        'Unexpected credential destination')
      assert.ok(request.headers.get('x-goog-api-key') === secret || request.headers.get('Authorization') === 'Bearer fixture-access', 'Incorrect transport authentication')
      return fetch(origin + '/model', { method: request.method, headers: request.headers, body: await request.text(), signal: request.signal })
    }
  } else {
    const transport = net.fetch.bind(net)
    net.fetch = async (input, init) => {
      const response = await transport(input, init)
      const data = await response.clone().json().catch(() => undefined) as {
        choices?: { finish_reason?: string; message?: { content?: unknown; tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[] } }[]
        candidates?: { finishReason?: string; content?: { parts?: { text?: unknown; thought?: unknown; functionCall?: { id?: string; name?: string; args?: unknown } }[] } }[]
        usage?: unknown
        usageMetadata?: unknown
      } | undefined
      if (data?.choices || data?.candidates) requests++
      transportObservations.push({
        status: response.status,
        usage: data?.usage ?? data?.usageMetadata,
        choices: data?.choices?.map(choice => ({ finishReason: choice.finish_reason, contentType: typeof choice.message?.content,
          contentLength: typeof choice.message?.content === 'string' ? choice.message.content.length : null,
          toolCalls: choice.message?.tool_calls?.map(call => ({ id: call.id, name: call.function?.name, argumentType: typeof call.function?.arguments })) }))
          ?? data?.candidates?.map(candidate => ({ finishReason: candidate.finishReason,
            parts: candidate.content?.parts?.map(part => ({ thought: part.thought === true, textLength: typeof part.text === 'string' ? part.text.length : null, toolName: part.functionCall?.name })) })),
      })
      return response
    }
  }
  window = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { sandbox: true, contextIsolation: true } })
  await window.loadURL('about:blank')
  await getExtensionManager().installDirectory(process.argv[3])
  assert.ok(await ensureBrowserControlPlugin())
  browser = new BrowserWorkbenchService(() => window!, { isEnabled: () => true, preferences: new BrowserUserPreferencesStore(path.join(directory, 'browser-preferences.json')), downloadsDirectory: path.join(directory, 'downloads') })
  installBrowserWorkbenchHost(browser)
  const tab = await browser.createSessionTab({ sessionId: 'setup', workspaceId: 'workspace', url: origin })
  await waitFor(() => !browser!.getState().tabs.find(item => item.id === tab.id)?.loading)
  const target = { engine: 'embedded' as const, tabId: tab.id }
  const workspace = resolveMainHbsWorkspaceBinding({ sessionId: 'setup', selectors: [directory], platform: 'win32', registeredWorkspaces: [{ id: 'workspace', path: directory, sessionId: 'setup' }] })
  if (workspace.status !== 'ready') throw new Error(workspace.reasonCode)
  const permission = createHbsTurnPermissionState({ sessionId: 'setup', turnId: 'permission', workspaceBinding: workspace.binding,
    selection: { schemaVersion: 1, sessionId: 'setup', profileId: ':workspace', revision: 1, source: 'session-metadata' }, platform: 'win32', sourceEnvironment: {} })
  if (permission.status !== 'ready') throw new Error(permission.reasonCode)
  const executionContext = issueMainWorkspaceToolExecutionContext({ workspaceId: 'workspace', rootPath: directory, accessMode: 'workspace-write', sessionId: 'setup', revalidateRegistration: () => true })
  const approvals: unknown[] = [], transcript: HarnessModelRequest[] = []
  const manager = new ProviderManagementService({ changed: () => {}, readSelection: () => 'unchanged', selectModel: () => { throw new Error('selection_must_not_change') },
    verify: async (provider, model, _keyId, signal) => {
      const config = resolveApiProviderConfig(provider, model, loadConfig())
      if (!config) throw new Error('probe_config_missing')
      const result = await verifyProviderModel(config, signal)
      if (!live) transportObservations.push({ requests, tokenExchanges, ok: result.ok, failure: result.failure })
      return result
    } })
  release = installProviderManagementService(manager)
  const settings = createHbsHarnessSettingsToolResolver({ sessionId: 'setup', turnId: 'setup-turn', runtimeAuthorityGeneration: 0, settingsEnabled: false, providerManagementEnabled: true,
    getExecutionContext: () => executionContext, browserEnabled: true, permissionState: () => permission.state, requestApproval: async input => { approvals.push(input.changes); return { approved: true } } })
  const model = live ? process.env.HBS_LIVE_VERTEX_MODEL ?? 'google/gemini-3.8-flash' : 'google/gemini-fixture'
  const file = path.join(directory, 'credential.txt'); await fs.writeFile(file, secret)
  browser.downloadUrl(tab.id, origin + '/download')
  await waitFor(() => browser!.listDownloads(tab.id, 'setup').downloads.some(item => item.state === 'completed'))
  const downloadId = browser.listDownloads(tab.id, 'setup').downloads[0].id
  let keyId: string | undefined, source: JsonObject | undefined
  const scriptedModel: HarnessModel = { async *stream(request) {
      transcript.push(request)
      const step = transcript.length
      stage = `agent-step-${step}`
      const resultText = request.messages.filter(message => message.role === 'tool').at(-1)?.content.find(part => part.type === 'text')
      const result = resultText?.type === 'text' ? JSON.parse(resultText.text) : undefined
      lastStatus = result && { status: result.status, message: result.message, inference: result.inference }
      let args: JsonObject | undefined
      if (step === 1) args = { action: 'configure', provider: 'google-vertex', baseUrl: googleVertexBaseUrl(project), model, requestMode: 'non_streaming' }
      if (step === 2) args = { action: 'credential_fields', provider: 'google-vertex', target }
      if (step === 3) {
        assert.ok(result?.credentialFields?.fields?.length === 1, 'Field inventory not returned')
        const fields = result.credentialFields
        source = { kind: 'browser_field', target: fields.target, url: fields.url, documentRevision: fields.documentRevision, fieldId: fields.fields[0].fieldId }
        args = { action: 'credential', provider: 'google-vertex', source, name: 'Browser import' }
      }
      if (step === 4) { assert.ok(result?.status === 'completed', 'Browser import failed'); keyId = result.credentialId; args = { action: 'credential', provider: 'google-vertex', keyId: keyId!, source: { kind: 'file', path: file } } }
      if (step === 5) { assert.ok(result?.status === 'completed', 'File import failed'); args = { action: 'credential', provider: 'google-vertex', keyId: keyId!, source: { kind: 'browser_download', downloadId } } }
      if (step === 6) { assert.ok(result?.status === 'completed', 'Download import failed'); args = { action: 'verify', provider: 'google-vertex', model, keyId: keyId! } }
      if (step === 7) { assert.ok(result?.inference?.ok === true, 'Inference and tool-result probe failed'); args = { action: 'list' } }
      if (step === 8) assert.ok(result?.providers?.['google-vertex']?.apiKeys?.[0]?.configured === true, 'Public receipt missing')
      if (args) yield { type: 'tool_call', call: { id: `setup-${step}`, name: 'configure_provider', arguments: args, argumentsJson: JSON.stringify(args) } }
      else yield { type: 'text_delta', delta: 'Verified.' }
      yield { type: 'done' }
    } }
  let setupModel = scriptedModel
  if (liveAgent) {
    bootstrapManager = new ProviderManager()
    const executionRoute = { kind: 'direct_model' as const, backendType: 'native_agent' as const, authOwner: 'host' as const, providerId: 'google-vertex', modelId: model }
    bootstrapManager.configureForExecutionRoute(executionRoute, { sessionId: 'setup', providerConfig: { provider: 'google-vertex', apiKey: secret, baseUrl: googleVertexBaseUrl(project), model, requestMode: 'non_streaming' } })
    const lease = bootstrapManager.acquireHarnessCoreSessionModelLease({ sessionId: 'setup', executionRoute, model })
    releaseBootstrap = lease.release
    if (!lease.model) throw new Error('setup_model_unavailable')
    setupModel = { ...lease.model, async *stream(request) { transcript.push(request); yield* lease.model!.stream(request) } }
  }
  const core = createHarnessCore({ compactor: null, model: setupModel, config: { toolLoop: { maxModelTurns: 12, maxToolExecutions: 12 } },
    resolveTools: async context => [...await settings(context), { name: 'browser', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [{ type: 'text', text: JSON.stringify({ target, url: origin }) }] }) }],
  })
  stage = 'agent-import-and-verify'
  let completed = false
  const prompt = liveAgent ? `Perform this authorized credential setup using configure_provider. Configure provider google-vertex at ${googleVertexBaseUrl(project)} with non_streaming requests. Inspect credential_fields for target ${JSON.stringify(target)} and import its populated Cloud API Key field. Retain the returned credentialId, then replace that same entry from file ${file}, then from completed browser_download ID ${downloadId}. Never read or echo credential values; use references only. Finally verify model ${model} with the saved keyId. Check inference.ok. Do not change conversation model selection. After all three imports and verification succeed, respond READY.` : 'Import the authorized Vertex credential and verify it.'
  let verified = false
  const importedKinds = new Set<string>()
  for await (const event of core.runTurn({ sessionId: 'setup', turnId: 'setup-turn', modelId: model, maxOutputTokens: 2048, signal: AbortSignal.timeout(240_000), message: [{ type: 'text', text: prompt }] })) {
    if (event.type === 'turn_completed') completed = true
    events.push({ type: event.type, ...('message' in event && !live ? { message: event.message } : {}) })
  }
  for (const request of transcript) for (const message of request.messages) {
    for (const call of message.toolCalls ?? []) {
      const kind = call.arguments?.source
      if (call.name === 'configure_provider' && call.arguments?.action === 'credential' && kind && typeof kind === 'object' && 'kind' in kind && typeof kind.kind === 'string') importedKinds.add(kind.kind)
    }
    if (message.role === 'tool') for (const part of message.content) if (part.type === 'text') {
      try { const result = JSON.parse(part.text); if (result.inference?.ok === true) verified = true } catch { /* Other tool text. */ }
    }
  }
  lastStatus = { completed, verified, importedKinds: [...importedKinds], modelSteps: transcript.length,
    secretInTranscript: JSON.stringify([transcript, approvals]).includes(secret),
    credentialSaved: getProviderApiKeyEntries(loadConfig().providers['google-vertex'])[0]?.apiKey === secret }
  assert.ok(completed && verified && importedKinds.size === 3 && (liveAgent || transcript.length === 8), 'Configuration tool loop incomplete')
  assert.ok(!JSON.stringify([transcript, approvals]).includes(secret), 'Secret reached model or approval transcript')
  assert.ok(getProviderApiKeyEntries(loadConfig().providers['google-vertex'])[0].apiKey === secret, 'Host secret was not saved')
  if (!live) {
    stage = 'json-authentication-probe'
    const json = path.join(directory, 'service-account.json'); await fs.writeFile(json, googleServiceAccountFixture.json)
    const { readCredentialSource } = await import('./credential-source-reader')
    const context = { sessionId: 'setup', invocationId: 'json-import', assertCurrent: () => {}, approve: async () => ({ approved: true as const }) }
    const imported = await manager.execute({ action: 'credential', provider: 'google-vertex', keyId, source: { kind: 'file', path: json } }, { ...context, readCredentialSource: input => readCredentialSource(input, { ...context, executionContext, assertLocalRead: () => {}, browserAllowed: () => true }) })
    assert.ok(imported.status === 'completed', 'JSON import failed')
    const verification = await manager.execute({ action: 'verify', provider: 'google-vertex', model, keyId }, context)
    assert.ok(verification.inference?.ok, 'JSON-backed inference failed')
    assert.ok(tokenExchanges > 0 && requests === 4, 'Expected authenticated SDK requests')
    let rejectedRequests = 0
    net.fetch = async () => { rejectedRequests++; return Response.json({ error: { message: `Rejected credential ${secret}` } }, { status: 403 }) }
    const rejected = await verifyProviderModel({ provider: 'google-vertex', baseUrl: googleVertexBaseUrl(project), apiKey: secret, model, requestMode: 'non_streaming' })
    assert.ok(!rejected.ok && rejected.failure && !JSON.stringify(rejected).includes(secret), 'Verification failure must retain a redacted cause')
    const stopped = new AbortController(); stopped.abort(new Error('fixture_user_stop'))
    const beforeStop = rejectedRequests
    await assert.rejects(() => verifyProviderModel({ provider: 'google-vertex', baseUrl: googleVertexBaseUrl(project), apiKey: secret, model }, stopped.signal), { name: 'HarnessAbortError' })
    assert.ok(rejectedRequests === beforeStop, 'Stopped verification sent a request')
  }
  stage = 'finished'
  await report({ ok: true, live, liveAgent, stage, model, checks: ['real-browser-private-field', 'file-import', 'owned-download-import', 'production-configure-provider-tool', 'secret-free-model-and-approval', 'Host-secret-store', 'SDK-inference', 'tool-result-continuation', ...live ? [] : ['JSON-token-exchange']], requests, tokenExchanges, transportObservations })
}
void run().catch(async error => { await report({ ok: false, live, stage, reason: 'credential_flow_failed', lastStatus, transportObservations, ...live ? {} : { events, error: String(error).split(secret).join('[redacted]') } }); process.exitCode = 1 }).finally(async () => {
  clearTimeout(timeout); releaseBootstrap?.(); bootstrapManager?.destroyAll(); release?.(); for (const tab of browser?.getState().tabs ?? []) browser?.closeTab(tab.id)
  window?.destroy(); server?.close(); app.exit(Number(process.exitCode) || 0)
})
