// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import OpenAI from 'openai'
import { createHarnessCore, decodeHarnessSessionSnapshot, type HarnessEvent } from '@hongbaoshu/harness-core'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createOpenAICompatibleHarnessModel } from '../../providers/openai-compatible/openai-compatible-harness-model'
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import { createHbsHarnessProgrammaticToolBinding, createHbsHarnessWorkspaceRuntimeToolBinding } from '../../harness/chat/hbs-harness-workspace-runtime-tools'
import { createHbsTurnPermissionState } from '../permissions/turn-permission-state'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../permissions/trusted-permission-profile-catalog'
import { captureHbsSessionSecurityInstanceSnapshot } from '../permissions/session-security-instance'
import { resolveMainHbsWorkspaceBinding } from '../permissions/main-workspace-binding'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { createDirectApiHostToolRuntimeHost } from '../../harness/runtime-control/direct-api-host-tool-runtime-host'
import { installDirectApiHostToolRuntimePort } from '../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { installRuntimeLocaleGuardHostPorts } from '../../harness/runtime-control/runtime-locale-guard'
import { createMainHostDurableExecutionObserver } from '../../harness/runtime-control/main-host-durable-execution-observer'
import { createRuntimeDurableExecutionStore } from '../../harness/runtime-control/runtime-durable-execution-store'
import { closeDatabase, createSession, getDb } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { readHbsHarnessCoreSessionHistory } from '../../persistence/database/hbs-harness-core-session-history-read'

/** Real HTTP SDK, guest process, Host authority, file effects and SQLite reload in an isolated profile. */
export async function smokeProgrammaticWorkspace(directory: string) {
  const sessionId = 'programmatic-workspace', workspaceId = 'programmatic-workspace-root'
  const workspace = path.join(directory, 'workspace')
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true })
  const entries = [{ id: workspaceId, name: workspaceId, path: workspace, branch: '', sessionId }]
  const dependencies = { loadWorkspaces: () => entries }
  const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
  let writes = 0
  const release = installWorkspaceFilesystemAuthorityPort({ ...authority, writeHostAuthorizedFileAsync(input) {
    writes += 1
    return authority.writeHostAuthorizedFileAsync(input)
  } })
  const executionContext = issueMainOwnedWorkspaceContext(dependencies, { workspaceId, sessionId, folderPath: workspace, accessMode: 'workspace-write', actor: 'main-agent', persistence: 'runtime' })
  const controller = new AbortController()
  const requests: Record<string, unknown>[] = []
  let failedWriteRef = ''
  const code = `const catalog = await tools.catalog.search({query:'read'});
    if (!catalog.some(entry => entry.name === 'read')) throw new Error('Read is missing from catalog');
    const spec = await tools.catalog.get({name:'read'});
    if (!spec.outputDescription.includes('data.content')) throw new Error('Read output contract is missing');
    await tools.hbs.write({path:'notes.txt', content:'alpha beta'});
    const reads = await Promise.allSettled([1, 2].map(() => tools.hbs.read({path:'notes.txt'})));
    let failedEdit, deniedWrite;
    try { await tools.hbs.edit({path:'notes.txt', edits:[{old_string:'alpha',new_string:'first'},{old_string:'missing',new_string:'oops'}]}); }
    catch (error) { failedEdit = error.status; }
    try { await tools.hbs.write({path:'../outside.txt',content:'must not be written'}); }
    catch (error) { deniedWrite = error.status; }
    const afterFailure = await tools.hbs.read({path:'notes.txt'});
    if (afterFailure.data.content !== 'alpha beta') throw new Error('Failed edit changed the file');
    await tools.hbs.edit({path:'notes.txt', edits:[{old_string:'alpha',new_string:'first'},{old_string:'first',new_string:'done'}]});
    const final = await tools.hbs.read({path:'notes.txt'});
    const discovered = await tools.hbs.glob({path:'.',pattern:'*.txt'});
    return {reads:reads.map(result => result.status), failedEdit, deniedWrite, final:final.data.content,
      paths:discovered.data.matches.map(match=>match.path), scanLimited:discovered.data.scanLimited, resultRef:final.resultRef};`
  const server = http.createServer((request, response) => {
    void (async () => {
      const chunks = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      let tool: { id: string; name: string; arguments: Record<string, string> } | undefined
      if (requests.length === 1) tool = { id: 'workspace-program', name: 'run_tool_script', arguments: { code } }
      else if (requests.length === 3) tool = { id: 'failed-workspace-program', name: 'run_tool_script', arguments: {
        code: "await tools.hbs.write({path:'completed-before-error.txt',content:'confirmed once'}); throw new Error('Guest failed after write');",
      } }
      else if (requests.length === 4) {
        const messages = requests.at(-1)!.messages as Array<{ role: string; tool_call_id?: string; content: string }>
        const failed = messages.find(message => message.role === 'tool' && message.tool_call_id === 'failed-workspace-program')!
        const report = JSON.parse(failed.content)
        assert.equal(report.error.message, 'Guest failed after write')
        assert.equal(report.toolCalls.length, 1)
        assert.equal(report.toolCalls[0].status, 'completed')
        failedWriteRef = report.toolCalls[0].resultRef
        tool = { id: 'inspect-completed-write', name: 'read_tool_result', arguments: { resultRef: failedWriteRef } }
      }
      response.setHeader('Content-Type', 'text/event-stream')
      response.end(`data: ${JSON.stringify({ id: `completion-${requests.length}`, choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop', delta: tool ? {
        tool_calls: [{ index: 0, id: tool.id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }],
      } : { content: 'Workspace verified.' } }] })}\n\ndata: [DONE]\n\n`)
    })().catch(error => { response.statusCode = 500; response.end(String(error)) })
  })
  try {
    const address = await listenOnFetchLoopback(server)
    const baseURL = `http://127.0.0.1:${address.port}/v1`
    const client = new OpenAI({ apiKey: 'local-fixture', baseURL, maxRetries: 0 })
    createSession({ id: sessionId, title: 'Programmatic workspace acceptance', createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const selected = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [workspace], registeredWorkspaces: entries, platform: 'win32' })
    if (selected.status !== 'ready') throw new Error(selected.reasonCode)
    const instance = captureHbsSessionSecurityInstanceSnapshot(sessionId)
    if (instance.status !== 'ready') throw new Error(instance.reasonCode)
    installRuntimeLocaleGuardHostPorts()
    installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
    const observer = createMainHostDurableExecutionObserver({ store: createRuntimeDurableExecutionStore(getDb()) })
    const storage = createHbsHarnessStorage({ resolveDatabase: getDb })
    const core = createHarnessCore({ storage, model: createOpenAICompatibleHarnessModel({
      getConfig: () => ({ provider: 'openai', model: 'gpt-6', apiKey: 'local-fixture', baseUrl: baseURL, maxTokens: 1024 }),
      getClient: () => client, registerAbortController: () => () => {},
    }), resolveTools: context => {
      const permission = createHbsTurnPermissionState({ sessionId, turnId: context.turnId, workspaceBinding: selected.binding,
        sessionSecurityInstance: instance.snapshot, catalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
        selection: { schemaVersion: 1, sessionId, profileId: ':workspace', revision: 1, source: 'session-metadata', approvalPolicy: 'never', approvalReviewer: 'user' },
        platform: 'win32', sourceEnvironment: {} })
      if (permission.status !== 'ready') throw new Error(permission.reasonCode)
      const names = ['file_read', 'file_write', 'file_edit', 'glob_files'] as const
      return createHbsHarnessProgrammaticToolBinding(createHbsHarnessWorkspaceRuntimeToolBinding({ sessionId, turnId: context.turnId,
        runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId), permissionState: permission.state, executionContext,
        workspacePath: workspace, capabilityEntries: names.map(name => createBuiltinCapability(name)), executableToolNames: names,
        resolveDurableExecutionObserver: () => observer, recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' } }),
      })).resolveTools(context)
    } })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId, signal: controller.signal, message: [{ type: 'text', text: 'Create notes, validate atomic editing and retain the result.' }] })) events.push(event)
    assert.equal(events.at(-1)?.type, 'turn_completed', JSON.stringify(events.at(-1)))
    assert.equal(requests.length, 2)
    const parentResult = events.find(event => event.type === 'tool_result' && event.call.id === 'workspace-program')
    assert.ok(parentResult?.type === 'tool_result')
    assert.equal(parentResult.result.status, 'completed', JSON.stringify(parentResult))
    const reportPart = parentResult.result.content[0]!
    assert.ok(reportPart.type === 'text')
    const report = JSON.parse(reportPart.text)
    assert.deepEqual(report.value.reads, ['fulfilled', 'fulfilled'])
    assert.equal(report.value.failedEdit, 'failed')
    assert.equal(report.value.deniedWrite, 'failed')
    assert.match(JSON.stringify(report.value.final), /done beta/)
    assert.deepEqual(report.value.paths, ['notes.txt'])
    assert.equal(report.value.scanLimited, false)
    assert.ok(!JSON.stringify(report).includes('runtimeTrace') && !JSON.stringify(report).includes('postToolLifecycle'))
    assert.match(report.value.resultRef, /^tool-result:ptc_/)
    assert.deepEqual(report.logs, [])
    assert.equal(writes, 2)
    assert.equal(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8'), 'done beta')
    assert.equal(fs.existsSync(path.join(directory, 'outside.txt')), false)
    assert.equal(events.filter(event => event.type === 'tool_result' && event.parentCallId === 'workspace-program').length, 9)
    const wire = JSON.stringify(requests[1])
    assert.ok(!wire.includes('hbsProgramData') && !wire.includes('harnessNestedToolV1'))
    assert.ok(!(requests[1]!.messages as Array<{ role: string }>).some(message => message.role === 'tool' && JSON.stringify(message).includes('alpha beta')))
    for await (const event of core.runTurn({ sessionId, signal: controller.signal, message: [{ type: 'text', text: 'Observe a confirmed write after a guest error; do not replay it.' }] })) events.push(event)
    assert.equal(events.at(-1)?.type, 'turn_completed', JSON.stringify(events.at(-1)))
    assert.equal(requests.length, 5)
    assert.equal(writes, 3)
    assert.equal(fs.readFileSync(path.join(workspace, 'completed-before-error.txt'), 'utf8'), 'confirmed once')
    assert.match(failedWriteRef, /^tool-result:ptc_/)
    const inspected = events.find(event => event.type === 'tool_result' && event.call.id === 'inspect-completed-write')
    assert.ok(inspected?.type === 'tool_result')
    assert.equal(inspected.result.status, 'completed')
    assert.match(JSON.stringify(inspected.result.content), /completed/)
    const before = await storage.load(sessionId)
    await closeDatabase()
    const reloaded = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    assert.deepEqual(decodeHarnessSessionSnapshot(reloaded), before)
    const history = readHbsHarnessCoreSessionHistory({ sessionId })
    assert.equal(history.messageCount, 7)
    const owner = history.messages.find(message => message.toolCalls)
    const calls = JSON.parse(owner!.toolCalls!) as Array<{ parentCallId?: string }>
    assert.equal(calls.length, 10)
    assert.equal(calls.filter(call => call.parentCallId === 'workspace-program').length, 9)
    console.log(JSON.stringify({ programmaticWorkspace: { requests: requests.length, childResults: 10, resultReads: 1, writes, visibleMessages: history.messageCount, sdkBusinessData: true, glob: true, recoveredFailure: true, reloaded: true } }))
  } finally {
    controller.abort()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    authority.releaseContext(executionContext)
    release()
    await closeDatabase()
  }
}
