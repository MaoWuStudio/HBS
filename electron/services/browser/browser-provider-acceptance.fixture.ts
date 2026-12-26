// SPDX-License-Identifier: MPL-2.0
import { verifyBrowserRecording } from './browser-recording.fixture'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import OpenAI from 'openai'
import Anthropic from '@anthropic-ai/sdk'
import { app, BrowserWindow, webContents } from 'electron'
import type { HarnessModel, HarnessModelMessage, HarnessModelRequest, HarnessSessionSnapshot, JsonObject } from '@hongbaoshu/harness-core'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import { createOpenAICompatibleHarnessModel } from '../providers/openai-compatible/openai-compatible-harness-model'
import { createAnthropicHarnessModel } from '../providers/anthropic/anthropic-harness-model'
import { createResponsesHarnessModel } from '../providers/openai-responses/harness-model'
import { createHbsHarnessWorkspaceRuntimeToolBinding } from '../harness/tool-bindings/workspace-runtime-tools'
import { createHbsTurnPermissionState } from '../tools/permissions/test-support/create-turn-permission-state'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../workspace/files/workspace-filesystem-authority-port'
import { createDirectApiHostToolRuntimeHost } from '../harness/runtime-control/direct-api-host-tool-runtime-host'
import { installDirectApiHostToolRuntimePort } from '../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { installRuntimeLocaleGuardHostPorts } from '../harness/runtime-control/runtime-locale-guard'
import { installBrowserWorkbenchHost, type BrowserWorkbenchService } from './browser-workbench-service'
import { SettingsApprovalHost, installSettingsApprovalHost } from '../config/settings-approval-host'
import { HumanToolApprovalHost, installHumanToolApprovalHost } from '../tools/permissions/human-tool-approval-host'
import { HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, type HbsToolApprovalRequestedEvent } from '@shared/permissions/toolApprovals'

const collectBody = async (request: http.IncomingMessage) => { const chunks = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }

/** Local HTTP fixtures exercise the production SDKs, model adapters and Host tool binding. */
export async function runBrowserProviderAcceptance(browser: BrowserWorkbenchService, directory: string, pageUrl: string, recordingStage?: (label: string) => void): Promise<void> {
  installBrowserWorkbenchHost(browser)
  installRuntimeLocaleGuardHostPorts()
  installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
  const workspace = path.join(directory, 'provider-workspace')
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'upload.txt'), 'provider-authorized upload')
  // Script the real human-approval owner; browser actions must traverse the
  // same exact-call approval path as production rather than bypassing it.
  let approvalCount = 0
  let nextApprovalDecision: 'allow_once' | 'reject' = 'allow_once'
  let beforeNextApprovalResponse: (() => Promise<void>) | undefined
  let approvalResponse = Promise.resolve()
  const approvalWindow = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { send: (channel: string, event: HbsToolApprovalRequestedEvent) => {
      if (channel !== HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) return
      assert.equal(event.requestKind, 'builtin_tool')
      assert.equal(event.toolName, 'browser')
      approvalCount += 1
      const decision = nextApprovalDecision
      nextApprovalDecision = 'allow_once'
      const beforeResponse = beforeNextApprovalResponse
      beforeNextApprovalResponse = undefined
      queueMicrotask(() => { approvalResponse = Promise.resolve().then(beforeResponse).then(() => { humanApproval.respond({ requestId: event.requestId, decision }) }) })
    } }),
  }) as unknown as BrowserWindow
  const approvalOptions = { getMainWindow: () => approvalWindow, isWindowTrusted: () => true }
  const humanApproval = new HumanToolApprovalHost(approvalOptions)
  installHumanToolApprovalHost(humanApproval)
  installSettingsApprovalHost(new SettingsApprovalHost({ ...approvalOptions, reviewer: {
    review: async () => { throw new Error('This fixture uses an explicit scripted human approval.') },
  } }))
  let shownCaptureWindows = 0
  const originalWindows = new Set(BrowserWindow.getAllWindows())
  const observeWindow = (_event: Electron.Event, window: BrowserWindow) => window.on('show', () => { shownCaptureWindows += 1 })
  app.on('browser-window-created', observeWindow)
  const foreignTab = await browser.createSessionTab({ sessionId: 'foreign-browser-session', workspaceId: 'foreign-browser-workspace', url: pageUrl })
  for (const kind of ['chat', 'responses', 'xai', 'anthropic', 'gemini'] as const) {
    const sessionId = `browser-provider-${kind}`, turnId = `turn-${kind}`, workspaceId = `workspace-${kind}`
    const entries = [{ id: workspaceId, path: workspace, name: workspaceId, branch: '', sessionId }]
    const dependencies = { loadWorkspaces: () => entries }
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId, folderPath: workspace, accessMode: 'workspace-write', sessionId, actor: 'main-agent', persistence: 'runtime' })
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
    const release = installWorkspaceFilesystemAuthorityPort(authority)
    const selected = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [workspace], registeredWorkspaces: entries, platform: 'win32' })
    if (selected.status !== 'ready') throw new Error(selected.reasonCode)
    const permission = createHbsTurnPermissionState({ sessionId, turnId: `permission-${turnId}`, workspaceBinding: selected.binding, selection: { schemaVersion: 1, sessionId, profileId: ':workspace', revision: 1, source: 'session-metadata' }, platform: 'win32', sourceEnvironment: {} })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    const controller = new AbortController(), signal = controller.signal
    let cancelAfterEffect = false
    const binding = createHbsHarnessWorkspaceRuntimeToolBinding({ sessionId, turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId), permissionState: permission.state, executionContext: context, workspacePath: workspace, capabilityEntries: [createBuiltinCapability('browser'), createBuiltinCapability('present_browser')], executableToolNames: ['browser', 'present_browser'], providerImageMediaTypes: ['image/jpeg'], recordRuntimeCapabilityExecution: () => { if (cancelAfterEffect) controller.abort(); return { append: { state: 'accepted' } } } })
    const snapshot: HarnessSessionSnapshot = { schemaVersion: 1, id: sessionId, revision: 1, createdAt: 1, updatedAt: 1, messages: [], turns: [{ id: turnId, status: 'running', startedAt: 1, inputMessageId: 'user', outputMessageIds: [], runtimeId: 'runtime' }], contextCheckpoints: [] }
    const tools = await binding.resolveTools({ sessionId, turnId, session: snapshot, signal })
    assert.equal(tools.length, 2)
    const tool = tools.find(tool => tool.name === 'browser')!
    if (recordingStage) {
      try {
        await verifyBrowserRecording(browser, pageUrl, recordingStage, tool, snapshot)
        assert.equal(shownCaptureWindows, 0)
        assert.deepEqual(fs.readdirSync(workspace).sort(), ['.git', 'upload.txt'])
      } finally {
        authority.releaseContext(context)
        release()
        browser.closeTab(foreignTab.id)
        humanApproval.cancelAll()
        app.removeListener('browser-window-created', observeWindow)
      }
      return
    }
    const presentationTool = tools.find(tool => tool.name === 'present_browser')!
    assert.equal(tool.name, 'browser')
    assert.deepEqual(tool.inputSchema.required, ['action'])
    assert.deepEqual(presentationTool.inputSchema.required, ['target'])
    let observedTabId = ''
    let screenshotPrefix = ''
    const tabId = () => { assert.ok(observedTabId); return observedTabId }
    const requests: Record<string, unknown>[] = []
    const plan: (() => JsonObject)[] = [
      () => ({ action: 'open', url: pageUrl }),
      () => ({ action: 'tabs' }),
      () => ({ action: 'type', tabId: tabId(), locator: { label: 'Name' }, text: kind }),
      () => ({ action: 'click', tabId: tabId(), locator: { role: 'button', name: 'Save' }, timeoutMs: 3000 }),
      () => ({ action: 'click', tabId: tabId(), locator: { text: 'Saved', exact: true } }),
      () => ({ action: 'click', tabId: tabId(), locator: { role: 'button', name: `Saved ${kind}` } }),
      () => ({ action: 'click', tabId: tabId(), locator: { text: `Saved ${kind}`, exact: true } }),
      () => ({ action: 'scroll', tabId: tabId(), scroll: { y: 300 } }),
      () => ({ action: 'snapshot', tabId: tabId() }),
      () => ({ action: 'screenshot', tabId: tabId() }),
      () => ({ action: 'upload', tabId: tabId(), locator: { selector: '#upload' }, files: ['upload.txt'] }),
    ]
    let callIndex = 0
    const server = http.createServer((request, response) => {
      void collectBody(request).then((body) => {
        if (request.url?.includes('countTokens')) { response.setHeader('Content-Type', 'application/json'); response.end('{"totalTokens":100}'); return }
        requests.push(body)
        const args = plan[callIndex]?.(), id = `call_${kind}_${callIndex++}`
        response.setHeader('Content-Type', 'text/event-stream')
        const emit = (value: unknown, event?: string) => response.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(value)}\n\n`)
        if (kind === 'anthropic') {
          emit({ type: 'message_start', message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } }, 'message_start')
          if (args) {
            emit({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'browser', input: {} } }, 'content_block_start')
            emit({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } }, 'content_block_delta')
          } else {
            emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start')
            emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Verified.' } }, 'content_block_delta')
          }
          emit({ type: 'content_block_stop', index: 0 }, 'content_block_stop')
          emit({ type: 'message_delta', delta: { stop_reason: args ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }, 'message_delta')
          emit({ type: 'message_stop' }, 'message_stop')
        } else if (kind === 'responses' || kind === 'xai') {
          const output = args ? [{ id: `fc_${id}`, type: 'function_call', call_id: id, name: 'browser', arguments: JSON.stringify(args), status: 'completed' }] : [{ id: `msg_${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Verified.', annotations: [] }] }]
          emit({ type: 'response.completed', sequence_number: 1, response: { id: `resp_${id}`, object: 'response', created_at: 1, model: 'gpt-5', status: 'completed', output, error: null, incomplete_details: null, usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } })
        } else {
          emit({ id, object: 'chat.completion.chunk', created: 1, model: kind === 'gemini' ? 'gemini-2.5-pro' : 'gpt-5', choices: [{ index: 0, delta: args ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name: 'browser', arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: 'Verified.' }, finish_reason: args ? 'tool_calls' : 'stop' }] })
          response.write('data: [DONE]\n\n')
        }
        response.end()
      }).catch((error: unknown) => { response.statusCode = 500; response.end(String(error)) })
    })
    const { port } = await listenOnFetchLoopback(server)
    const baseURL = `http://127.0.0.1:${port}/v1`
    const registerAbortController = () => () => {}
    const config = { provider: kind === 'gemini' ? 'google' : kind === 'anthropic' ? 'anthropic' : kind === 'xai' ? 'xai' : 'openai', apiKey: 'local-fixture-only', baseUrl: baseURL, model: kind === 'gemini' ? 'gemini-2.5-pro' : kind === 'anthropic' ? 'claude-sonnet-4-6' : kind === 'xai' ? 'grok-4.7' : 'gpt-5', maxTokens: 2048 }
    const openai = new OpenAI({ apiKey: config.apiKey, baseURL, maxRetries: 0 })
    const anthropic = new Anthropic({ apiKey: config.apiKey, baseURL, maxRetries: 0 })
    const model: HarnessModel = kind === 'anthropic'
      ? createAnthropicHarnessModel({ getConfig: () => config, registerAbortController, getTransport: () => ({
          stream(request, options) {
            assert.equal(request.max_tokens, config.maxTokens)
            return anthropic.messages.stream({ ...request, max_tokens: request.max_tokens }, options)
          },
        }) })
      : kind === 'responses' || kind === 'xai'
        ? createResponsesHarnessModel({ getConfig: () => config, registerAbortController, getTransport: () => ({ stream: async (request, options) => await openai.responses.create({ ...request, stream: true } as OpenAI.Responses.ResponseCreateParamsStreaming, options) as never }) })
        : createOpenAICompatibleHarnessModel({ getConfig: () => config, registerAbortController, getClient: () => openai })
    const messages: HarnessModelMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'Verify browser controls on the local test page.' }] }]
    try {
      for (let modelTurn = 1; modelTurn <= plan.length + 1; modelTurn++) {
        const request: HarnessModelRequest = { sessionId, turnId, messages, context: [], tools, cacheHint: { key: sessionId, stablePrefixMessageCount: 0 }, signal }
        const calls = []
        for await (const event of model.stream(request)) {
          if (event.type === 'error') throw new Error(`${kind}: ${JSON.stringify(event)}`)
          if (event.type === 'tool_call') calls.push(event.call)
        }
        if (modelTurn === plan.length + 1) { assert.equal(calls.length, 0); break }
        assert.equal(calls.length, 1, `${kind} must produce a complete structured call`)
        const call = calls[0]
        assert.ok(call.arguments !== null, `${kind} must produce valid object arguments in this fixture`)
        const result = await tool.execute({ sessionId, turnId, modelTurn, callId: call.id, arguments: call.arguments, signal })
        const requestedLocator = call.arguments.locator as JsonObject | undefined
        const expectedMismatch = call.arguments.action === 'click' && (requestedLocator?.text === 'Saved'
          || requestedLocator?.role === 'button' && requestedLocator.name === `Saved ${kind}`)
        if (result.status !== 'completed' && !expectedMismatch) {
          const states = await Promise.all(webContents.getAllWebContents().filter((contents) => contents.getURL() === `${pageUrl}/`).map((contents) => contents.executeJavaScript('({width:innerWidth,height:innerHeight,visibility:document.visibilityState,name:document.querySelector("#name")?.value,button:document.querySelector("#save")?.getBoundingClientRect().toJSON()})')))
          console.log('provider browser failure', kind, JSON.stringify(states))
        }
        assert.equal(result.status, expectedMismatch ? 'failed' : 'completed', `${kind}: ${JSON.stringify(result)}`)
        if (expectedMismatch || call.arguments.action === 'scroll') {
          const text = result.content.find(part => part.type === 'text')
          assert.ok(text && text.type === 'text')
          const receipt = JSON.parse(text.text)
          if (expectedMismatch) {
            assert.equal(receipt.executed, false)
            assert.equal(receipt.retryable, true)
            assert.equal(receipt.data.outcome, 'not-started')
            assert.match(JSON.stringify(receipt.data.locatorDiagnostics), new RegExp(`Saved ${kind}`))
          } else {
            assert.equal(receipt.data.scroll.moved, true)
            assert.equal(receipt.data.scroll.target.kind, 'document')
            assert.ok(receipt.data.scroll.y > receipt.data.scroll.before.y)
          }
        }
        if (call.arguments.action === 'open') {
          const text = result.content.find((part) => part.type === 'text')
          assert.ok(text && text.type === 'text')
          const payload = JSON.parse(text.text) as { data?: { tab?: { id?: string } } }
          assert.ok(typeof payload.data?.tab?.id === 'string', 'the model must receive the created tab identity')
          observedTabId = payload.data.tab.id
          assert.equal(browser.getState().tabs.find(tab => tab.id === observedTabId)?.control?.owner.turnId, turnId, 'Browser activity belongs to the Core turn, not the permission snapshot turn')
          const reference = await presentationTool.execute({ sessionId, turnId, modelTurn, callId: `present-${kind}`,
            arguments: { target: { engine: 'embedded', tabId: observedTabId }, presentation: 'silent' }, signal })
          assert.equal(reference.status, 'completed', JSON.stringify(reference))
        }
        if (call.arguments.action === 'snapshot' || call.arguments.action === 'click' && requestedLocator?.name === 'Save') {
          const text = result.content.find(part => part.type === 'text')
          assert.ok(text && text.type === 'text')
          const receipt = JSON.parse(text.text)
          if (call.arguments.action === 'snapshot') {
            assert.equal(receipt.data.content.format, 'markdown')
            assert.match(receipt.data.content.text, new RegExp(`Saved ${kind}`))
            assert.match(receipt.guidance, /pendingVisualTransitions/)
          } else {
            assert.equal(receipt.data.feedback.status, 'observed')
            assert.equal(receipt.data.feedback.before.target.text, 'Save')
            assert.equal(receipt.data.feedback.pageTextChanged, true)
            assert.match(receipt.guidance, /does not verify/)
          }
        }
        if (call.arguments.action === 'tabs') assert.ok(!JSON.stringify(result).includes(foreignTab.id))
        if (call.arguments.action === 'screenshot') {
          const image = result.content.find((part) => part.type === 'image')
          assert.ok(image && image.type === 'image' && image.source.type === 'base64')
          assert.equal(image.source.mediaType, 'image/jpeg')
          fs.writeFileSync(path.join(directory, `provider-${kind}.jpg`), Buffer.from(image.source.data, 'base64'))
          screenshotPrefix = image.source.data.slice(0, 128)
          // A running tab may reuse its empty input host until the turn ends.
          const hosts = BrowserWindow.getAllWindows().filter(window => !originalWindows.has(window))
          assert.ok(hosts.length <= 1, 'an input host must not accumulate per screenshot')
          for (const host of hosts) {
            assert.equal(host.isVisible(), false)
            assert.equal(host.isFocusable(), false)
            assert.equal(host.contentView.children.length, 0, 'the captured page must be returned to its owner')
          }
          assert.equal(shownCaptureWindows, 0, 'background screenshots must not show a window')
        }
        if (call.arguments.action === 'upload') { assert.match(JSON.stringify(result), /text\/plain/); assert.ok(!JSON.stringify(result).includes(Buffer.from('provider-authorized upload').toString('base64'))) }
        messages.push({ role: 'assistant', content: [], toolCalls: [call] }, { role: 'tool', content: result.content, toolResult: { callId: call.id, toolName: call.name, status: result.status, isError: result.status !== 'completed' } })
      }
      assert.equal(requests.length, plan.length + 1)
      assert.match(JSON.stringify(requests[0].tools), /browser/)
      const finalWire = JSON.stringify(requests.at(-1))
      assert.match(finalWire, /Saved/)
      assert.match(finalWire, /locatorDiagnostics/, 'The next Provider requests must retain the failed locator diagnostic')
      assert.match(finalWire, /moved/, 'Scroll feedback must reach the model across provider adapters')
      assert.match(finalWire, /pageTextChanged/, 'Input feedback must survive the next Provider request')
      assert.match(finalWire, /markdown/, 'Rendered content must survive the next Provider request')
      assert.ok(screenshotPrefix && finalWire.includes(screenshotPrefix), 'the next Provider request must contain the actual screenshot bytes')
      assert.ok(!finalWire.includes('local-fixture-only'), 'credentials are transport headers, never tool content')
      if (kind === 'chat') {
        for (const [selector, expected] of [['#result', true], ['#save', false], ['#absent', false]] as const) {
          const found = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: `scoped_find_${selector}`,
            arguments: { action: 'find_text', tabId: tabId(), locator: { selector }, text: 'Saved chat', timeoutMs: 1000 }, signal })
          assert.equal(found.status, 'completed')
          const text = found.content.find(part => part.type === 'text')
          assert.ok(text && text.type === 'text')
          assert.equal(JSON.parse(text.text).data.foundText, expected)
        }
        for (const action of ['back', 'forward']) {
          const navigation = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: `unavailable_${action}`, arguments: { action, tabId: tabId() }, signal })
          assert.equal(navigation.status, 'failed')
          assert.equal(navigation.metadata?.targetStarted, false)
          assert.match(JSON.stringify(navigation.content), /browser_navigation_unavailable/)
        }
        const viewBefore = browser.getState()
        const unavailable = await presentationTool.execute({ sessionId, turnId, modelTurn: 19, callId: 'placeholder_presentation', arguments: { target: { engine: 'embedded', tabId: 'pending' }, presentation: 'reveal', follow: true }, signal })
        const unavailableText = unavailable.content.find(part => part.type === 'text')
        assert.ok(unavailableText && unavailableText.type === 'text')
        const unavailableReceipt = JSON.parse(unavailableText.text).data
        assert.ok(unavailableReceipt, unavailableText.text)
        assert.equal(unavailableReceipt.reason, 'target_unavailable')
        assert.equal(unavailableReceipt.effectivePresentation, 'silent')
        assert.equal(unavailableReceipt.follow, false)
        assert.equal(browser.getState().activeTabId, viewBefore.activeTabId, 'A fabricated identity cannot select another page')
        assert.deepEqual(browser.getState().presentations, viewBefore.presentations)
        const missing = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: 'missing_locator', arguments: { action: 'type', tabId: tabId(), locator: { role: 'textbox', name: 'missing field' }, text: 'must-not-type', timeoutMs: 150 }, signal })
        assert.equal(missing.status, 'failed')
        assert.equal(missing.metadata?.targetStarted, false)
        assert.equal(missing.metadata?.executed, false)
        const missingText = missing.content.find(part => part.type === 'text')
        assert.ok(missingText && missingText.type === 'text')
        const missingResult = JSON.parse(missingText.text)
        assert.equal(missingResult.executed, false)
        assert.equal(missingResult.retryable, true)
        assert.notEqual(missingResult.nextAction?.kind, 'stop')
        assert.equal(missingResult.data.reasonCode, 'browser_action_target_unavailable')
        const approvalsBeforeMissingTab = approvalCount
        const missingTabActions: JsonObject[] = [{ action: 'download', url: `${pageUrl}/download` }, { action: 'snapshot' }]
        for (const args of missingTabActions) {
          const failed = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: `missing-tab-${args.action}`, arguments: args, signal })
          assert.equal(failed.status, 'failed')
          assert.equal(failed.metadata?.targetStarted, false)
          const content = failed.content.find(part => part.type === 'text')
          assert.ok(content && content.type === 'text')
          const receipt = JSON.parse(content.text)
          assert.equal(receipt.status, 'failed_retryable')
          assert.equal(receipt.executed, false)
          assert.equal(receipt.retryable, true)
          assert.equal(receipt.nextAction.kind, 'retry_different_args')
          assert.equal(receipt.data.argumentName, 'tabId')
          assert.match(receipt.guidance, /tabId/)
        }
        assert.equal(approvalCount, approvalsBeforeMissingTab)
        const invalidActions: JsonObject[] = [
          { action: 'click', locator: { selector: '[' } },
          { action: 'click', locator: {} },
          { action: 'click', locator: { role: 'button', selector: '#save' } },
          { action: 'handle_dialog', accept: true },
          { action: 'upload', files: [] },
        ]
        for (const [index, args] of invalidActions.entries()) {
          const failed = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: `precondition-${index}-${args.action}`, arguments: { ...args, tabId: tabId() }, signal })
          assert.equal(failed.status, 'failed')
          assert.equal(failed.metadata?.targetStarted, false)
          const content = failed.content.find(part => part.type === 'text')
          assert.ok(content && content.type === 'text')
          const receipt = JSON.parse(content.text)
          assert.equal(receipt.retryable, true, JSON.stringify(receipt))
          assert.equal(receipt.executed, false)
          assert.notEqual(receipt.nextAction?.kind, 'stop')
        }
        const performAction = browser.performAction.bind(browser)
        browser.performAction = async request => request.action === 'find_text'
          ? { tabId: request.tabId, action: 'find_text', currentUrl: pageUrl, ok: false, executed: false, outcome: 'unknown', reasonCode: 'browser_automation_timeout', error: 'fixture observation timeout' }
          : performAction(request)
        try {
          const observation = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: 'failed_observation', arguments: { action: 'find_text', tabId: tabId(), text: 'fixture' }, signal })
          assert.equal(observation.status, 'failed')
          const observationText = observation.content.find(part => part.type === 'text')
          assert.ok(observationText && observationText.type === 'text')
          const observationResult = JSON.parse(observationText.text)
          assert.equal(observationResult.retryable, true, JSON.stringify(observationResult))
          assert.notEqual(observationResult.nextAction?.kind, 'stop')
          assert.notEqual(observationResult.reason?.code, 'browser_action_outcome_unknown')
        } finally { browser.performAction = performAction }
        nextApprovalDecision = 'reject'
        const call = { id: 'rejected_input', name: 'browser', arguments: { action: 'type', tabId: tabId(), locator: { label: 'Name' }, text: 'must-not-type' }, argumentsJson: '' }
        call.argumentsJson = JSON.stringify(call.arguments)
        const rejected = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: call.id, arguments: call.arguments, signal })
        assert.equal(rejected.status, 'failed')
        assert.equal(rejected.metadata?.executed, false)
        assert.equal(rejected.metadata?.targetStarted, false)
        const rejectionText = rejected.content.find(part => part.type === 'text')
        assert.ok(rejectionText && rejectionText.type === 'text')
        const rejection = JSON.parse(rejectionText.text).data
        assert.equal(rejection.approvalStatus, 'denied')
        assert.equal(rejection.reasonCode, 'browser_action_approval_denied')
        assert.equal(rejection.executed, false)
        assert.equal(rejection.targetStarted, false)
        assert.match(rejection.message, /not started/i)
        const unchanged = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: 'observe_after_rejection', arguments: { action: 'snapshot', tabId: tabId() }, signal })
        assert.equal(unchanged.status, 'completed')
        assert.ok(!JSON.stringify(unchanged).includes('must-not-type'), 'A rejected input must never reach the DOM')
        messages.push({ role: 'assistant', content: [], toolCalls: [call] }, { role: 'tool', content: rejected.content, toolResult: { callId: call.id, toolName: call.name, status: rejected.status, isError: true } })
        const resumed = []
        for await (const event of model.stream({ sessionId, turnId, messages, context: [], tools, cacheHint: { key: sessionId, stablePrefixMessageCount: 0 }, signal })) resumed.push(event)
        assert.ok(resumed.some(event => event.type === 'text_delta'), 'The model can respond after receiving a browser approval failure')
        assert.match(JSON.stringify(requests.at(-1)), /browser_action_approval_denied/)
        const downloadsBefore = browser.listDownloads(tabId(), sessionId).downloads.length
        beforeNextApprovalResponse = async () => { await browser.controlPage(tabId(), 'takeover') }
        const interruptedDownload = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: 'download_during_takeover', arguments: { action: 'download', tabId: tabId(), url: `${pageUrl}/download` }, signal })
        await approvalResponse
        assert.equal(interruptedDownload.status, 'failed')
        assert.equal(interruptedDownload.metadata?.targetStarted, false)
        assert.match(JSON.stringify(interruptedDownload.content), /browser_action_target_changed/)
        assert.equal(browser.listDownloads(tabId(), sessionId).downloads.length, downloadsBefore, 'A late approval must not start a download after takeover')
        assert.equal(browser.getState().tabs.find(tab => tab.id === tabId())?.control?.phase, 'human')
        await browser.controlPage(tabId(), 'resume')
        const stopped = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: 'stop_after_takeover', arguments: { action: 'stop', tabId: tabId() }, signal })
        assert.equal(stopped.status, 'completed')
        const control = browser.getState().tabs.find(tab => tab.id === tabId())?.control
        assert.equal(control?.phase, 'ended')
        assert.equal(control?.observationRequired, true)
        const observed = await tool.execute({ sessionId, turnId, modelTurn: 19, callId: 'observe_after_takeover', arguments: { action: 'snapshot', tabId: tabId() }, signal })
        assert.equal(observed.status, 'completed')
      }
      const denied = await tool.execute({ sessionId, turnId, modelTurn: 20, callId: `foreign_${kind}`, arguments: { action: 'snapshot', tabId: foreignTab.id }, signal })
      assert.equal(denied.status, 'failed')
      assert.match(JSON.stringify(denied), /browser_tab_out_of_scope/)
      const deniedFile = await tool.execute({ sessionId, turnId, modelTurn: 21, callId: `file_${kind}`, arguments: { action: 'upload', tabId: tabId(), locator: { selector: '#upload' }, files: [path.join(directory, 'index.html')] }, signal })
      assert.equal(deniedFile.status, 'failed')
      cancelAfterEffect = true
      const cancelledAfterClick = await tool.execute({ sessionId, turnId, modelTurn: 22, callId: `cancel_${kind}`, arguments: { action: 'click', tabId: tabId(), locator: { role: 'button', name: 'Save' } }, signal })
      assert.equal(cancelledAfterClick.status, 'indeterminate', 'cancellation after an action must not claim that no effect occurred')
      browser.finishTurn(sessionId, turnId)
      assert.deepEqual(new Set(BrowserWindow.getAllWindows()), originalWindows, 'input hosts must be released at turn end')
      assert.equal(browser.getState().tabs.find(tab => tab.id === observedTabId)?.control?.phase, 'ended', 'The Core terminal event must clear this turn\'s browser activity')
    } finally {
      server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()))
      await browser.stopSessionAutomation(sessionId)
      for (const tab of browser.getState().tabs.filter((tab) => tab.sessionId === sessionId)) browser.closeTab(tab.id)
      authority.releaseContext(context); release()
    }
  }
  browser.closeTab(foreignTab.id)
  assert.ok(approvalCount >= 15, 'Every provider must traverse actual approvals for type, click and upload.')
  humanApproval.cancelAll()
  app.removeListener('browser-window-created', observeWindow)
}
