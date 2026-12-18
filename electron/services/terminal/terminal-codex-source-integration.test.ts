// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { zstdDecompressSync, gunzipSync } from 'node:zlib'
import { Terminal } from '@xterm/xterm'
import { expect, it } from 'vitest'
import type { TerminalWorkbenchSession } from '@shared/terminal/terminalWorkbench'
import { TerminalWorkbenchService } from './terminal-workbench-service'
import { createProductionRuntimeCommandBrokerPathResolver, createRuntimeCommandBrokerClient } from '../tools/runtime-command/runtime-command-broker-client'

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
const execute = promisify(execFile)
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))

/** Real source-built Codex, real approval UI/tool loop and real HBS ConPTY.
 * Only the HTTP model peer is scripted, so failure/approval timing is repeatable
 * and this opt-in acceptance run never needs account credentials or a paid turn.
 */
it.runIf(process.platform === 'win32' && Boolean(process.env.HBS_CODEX_SOURCE_EXE)).each([
  { approval: 'shortcut', key: 'y' }, { approval: 'Enter', key: '\r' },
])('runs source-built Codex with $approval approval through work, completion, failure and continuation without releasing its shell early', async ({ key: approvalKey }) => {
  const executable = path.resolve(process.env.HBS_CODEX_SOURCE_EXE!)
  const executableSha256 = createHash('sha256').update(await readFile(executable)).digest('hex')
  const artifactParent = path.resolve('.tmp/test-artifacts')
  const root = path.join(artifactParent, `codex-source-${randomUUID()}`)
  if (path.dirname(root) !== artifactParent) throw new Error('unsafe_test_cleanup')
  const workspace = path.join(root, 'workspace'), codexHome = path.join(root, 'codex-home')
  const powershell = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  await mkdir(workspace, { recursive: true }); await mkdir(codexHome, { recursive: true })
  await mkdir(path.join(codexHome, 'rules'), { recursive: true })
  await writeFile(path.join(codexHome, 'rules', 'terminal-test.rules'), 'prefix_rule(pattern=["Set-Content"], decision="prompt")\n')
  await execute('git', ['init', '--quiet', workspace], { windowsHide: true })
  const requests: Array<{ body: Record<string, unknown>; response: ServerResponse }> = []
  const protocolErrors: string[] = []
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== 'POST' || !request.url?.endsWith('/responses')) {
        response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"models":[]}'); return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const compressed = Buffer.concat(chunks)
      const bytes = request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(compressed)
        : request.headers['content-encoding'] === 'gzip' ? gunzipSync(compressed) : compressed
      const body: unknown = JSON.parse(bytes.toString('utf8'))
      if (!record(body)) throw new Error('invalid Responses request')
      // Codex may generate a task title in a separate model call. Complete it
      // without treating that auxiliary request as a foreground turn.
      if (Array.isArray(body.tools) && body.tools.length === 0) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        const items = [
          { type: 'response.created', response: { id: 'title' } },
          { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: 'title-message', content: [{ type: 'output_text', text: 'Test terminal states' }] } },
          { type: 'response.completed', response: { id: 'title', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } },
        ]
        response.end(items.map(item => `event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`).join(''))
        return
      }
      requests.push({ body, response })
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      response.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: `response-${requests.length}` } })}\n\n`)
    })().catch(error => { protocolErrors.push(String(error)); response.destroy() })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server address missing')
  await writeFile(path.join(codexHome, 'config.toml'), `
model = "gpt-5.2"
model_provider = "hbs_fixture"
approval_policy = "on-request"
approvals_reviewer = "user"
sandbox_mode = "danger-full-access"
check_for_update_on_startup = false
cli_auth_credentials_store = "file"
log_dir = ${JSON.stringify(path.join(root, 'codex-log'))}

[model_providers.hbs_fixture]
name = "HBS local terminal acceptance fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0

[features]
code_mode = false
code_mode_only = false
unified_exec = true
plugins = false
recommended_plugins = false

[projects.${JSON.stringify(workspace)}]
trust_level = "trusted"

[notice]
hide_full_access_warning = true

[analytics]
enabled = false

[tui]
animations = false
notifications = false
disable_paste_burst = true
`)
  const paths = createProductionRuntimeCommandBrokerPathResolver({ isPackaged: false, moduleDir: path.resolve('electron/services'), localAppData: root })
  const service = new TerminalWorkbenchService({
    storageRoot: path.join(root, 'output'), isEnabled: () => true, publish: () => {},
    resolveShell: async () => ({ executablePath: path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), argv: ['-NoLogo', '-NoProfile'] }),
    environment: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CODEX_|OPENAI_|ANTHROPIC_|CLAUDE_)/iu.test(key))),
      CODEX_HOME: codexHome, APPDATA: path.join(root, 'app-data'), USERPROFILE: path.join(root, 'profile'), RUST_LOG: 'warn,codex_core::exec_policy=trace',
    },
    createClient: () => createRuntimeCommandBrokerClient({ paths: { ...paths, resolveWorkerPath: () => path.resolve('build/runtime-command-broker', `win32-${process.arch}`, 'hbs-runtime-command-broker.exe') } }),
  })
  let id = '', cursor = 0, raw = '', passed = false
  const timeline: Array<{ program: string; inputState?: string; executionStatus?: string; exitCode?: number | null; outputEnd?: number }> = []
  const current = () => service.getState().sessions.find(session => session.id === id)!
  const unsubscribe = service.subscribe(state => {
    const session = state.sessions.find(item => item.execution?.sourceKey === 'codex-source-run')
    if (!session) return
    const status = session.programStatuses?.find(item => item.app === 'codex')
    const event = { program: status ? `${status.state}${status.kind ? `:${status.kind}` : ''}` : 'clear', inputState: session.inputState,
      executionStatus: session.execution?.status, exitCode: session.execution?.exitCode, outputEnd: session.execution?.outputEnd }
    if (JSON.stringify(event) !== JSON.stringify(timeline.at(-1))) timeline.push(event)
  })
  const canvas = new Terminal({ cols: 140, rows: 45 })
  canvas.parser.registerCsiHandler({ final: 'c' }, params => params.length === 0 || params.length === 1 && params[0] === 0)
  canvas.onData(data => { if (id) void service.input(id, data).catch(error => { protocolErrors.push(String(error)) }) })
  const drain = async () => {
    while (cursor < current().outputBytes) {
      const page = await service.readOutput(id, cursor)
      if (page.nextOffset <= cursor) break
      cursor = page.nextOffset
      raw += Buffer.from(page.data).toString('utf8')
      await new Promise<void>(resolve => canvas.write(page.data, resolve))
    }
  }
  const wait = async <T>(observe: () => T, expected: T, timeout = 20000) => {
    await expect.poll(async () => { await drain(); return observe() }, { timeout, interval: 25 }).toEqual(expected)
  }
  const stateIs = (state: string) => wait(() => current().programStatuses?.find(status => status.app === 'codex')?.state, state)
  const screenText = () => Array.from({ length: canvas.buffer.active.length }, (_, line) => canvas.buffer.active.getLine(line)?.translateToString(true) ?? '').join('\n')
  const busy = () => {
    expect(current()).toMatchObject({ status: 'running', inputState: 'busy', execution: { status: 'running', exitCode: null } })
    expect(current().execution?.outputEnd).toBeUndefined()
  }
  const send = async (text: string) => {
    await service.input(id, `\x1b[200~${text}\x1b[201~`)
    await delay(80)
    await service.input(id, '\r')
  }
  const reply = (index: number, items: unknown[]) => {
    const response = requests[index]!.response
    for (const item of items) response.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', item })}\n\n`)
    response.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: `response-${index + 1}`, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } })}\n\n`)
  }
  const finish = (index: number, text: string) => reply(index, [{ type: 'message', role: 'assistant', id: `message-${index}`, phase: 'final_answer', content: [{ type: 'output_text', text }] }])
  const shellRequest = (command: string, sourceKey: string) => ({ command, sourceKey, language: 'shell', cwd: workspace, columns: 140, rows: 45, sessionId: 'codex-source-acceptance', preferredTerminalId: id })
  const notReusable = async (phase: string) => {
    const before = current().programStatuses
    const other = (await service.execute(shellRequest("Write-Output 'INDEPENDENT_SHELL'", `independent-${phase}`))).selectedId!
    expect(other).not.toBe(id)
    await wait(() => service.getState().sessions.find(session => session.id === other)?.execution?.status, 'completed')
    await service.remove(other)
    expect(current().programStatuses).toEqual(before)
    busy()
  }
  let completedExecution: TerminalWorkbenchSession['execution']
  try {
    id = (await service.execute(shellRequest(`& ${quote(executable)} --no-alt-screen --no-daemon`, 'codex-source-run'))).selectedId!
    await stateIs('idle')
    busy()
    await send('HBS_SOURCE_APPROVAL_ROUND')
    await wait(() => requests.length, 1)
    await stateIs('working'); busy()
    const tools = requests[0]!.body.tools
    const topLevel = Array.isArray(tools) ? tools.filter(record) : []
    const namespace = topLevel.find(tool => Array.isArray(tool.tools) && tool.tools.some(child => record(child) && child.name === 'exec_command'))
    expect(topLevel.some(tool => tool.name === 'exec_command') || namespace !== undefined).toBe(true)
    reply(0, [{ type: 'function_call', call_id: 'approval-command', name: 'exec_command', ...(namespace ? { namespace: namespace.name } : {}), arguments: JSON.stringify({
      cmd: "Set-Content -LiteralPath 'approval-proof.txt' -Value 'approved' -NoNewline; Start-Sleep -Milliseconds 300; Write-Output 'SOURCE_APPROVAL_OK'",
      workdir: workspace, shell: powershell, login: false, yield_time_ms: 1000,
    }) }])
    await stateIs('blocked')
    expect(current().programStatuses?.[0]?.kind).toBe('permission'); busy()
    expect(await readFile(path.join(workspace, 'approval-proof.txt'), 'utf8').catch(() => null)).toBeNull()
    // A separate message command cannot reuse a live Codex session, even though
    // the program is waiting for a user action rather than producing output.
    await notReusable('blocked')
    expect(requests).toHaveLength(1)
    await wait(() => screenText().includes('Press enter to confirm'), true)
    await service.input(id, approvalKey)
    await stateIs('working'); busy()
    await wait(() => requests.length, 2)
    expect(await readFile(path.join(workspace, 'approval-proof.txt'), 'utf8')).toBe('approved')
    expect(JSON.stringify(requests[1]!.body.input)).toContain('SOURCE_APPROVAL_OK')
    finish(1, 'SOURCE_FIRST_ROUND_DONE')
    await stateIs('done'); busy()
    await delay(300); await drain()
    expect(current().programStatuses?.[0]?.state).toBe('done')
    await notReusable('done')
    await send('HBS_SOURCE_FAILURE_ROUND')
    await wait(() => requests.length, 3)
    await stateIs('working'); busy()
    requests[2]!.response.end(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { id: 'intentional-failure', error: { code: 'insufficient_quota', message: 'HBS intentional local fixture failure; no real account is involved.' } } })}\n\n`)
    await stateIs('error'); busy()
    await delay(300); await drain()
    expect(current().programStatuses?.[0]?.state).toBe('error')
    await notReusable('error')
    await send('HBS_SOURCE_CONTINUE_AFTER_FAILURE')
    await wait(() => requests.length, 4)
    await stateIs('working'); busy()
    finish(3, 'SOURCE_RECOVERY_DONE')
    await stateIs('done'); busy()
    expect(protocolErrors).toEqual([])
    await send('/quit')
    await wait(() => current().execution?.status, 'completed')
    expect(current().inputState).toBe('idle')
    expect(current().execution?.exitCode).toBe(0)
    expect(current().programStatuses).toEqual([])
    completedExecution = { ...current().execution! }
    expect(completedExecution.outputEnd).toBeGreaterThan(completedExecution.outputStart!)
    const reused = (await service.execute(shellRequest("Write-Output 'AFTER_CODEX_REUSED'", 'after-codex'))).selectedId!
    expect(reused).toBe(id)
    await wait(() => current().execution?.status, 'completed')
    expect(current().executions?.find(execution => execution.id === completedExecution?.id)).toEqual(completedExecution)
    expect(current().execution?.outputStart).toBeGreaterThanOrEqual(completedExecution.outputEnd!)
    passed = true
  } finally {
    await drain().catch(() => {})
    const result = { passed, executable, executableSha256, timeline, protocolErrors,
      requests: requests.map(request => request.body), completedExecution, state: service.getState() }
    canvas.dispose(); unsubscribe()
    try { await service.dispose() }
    finally {
      for (const request of requests) request.response.destroy()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    await writeFile(path.join(root, 'result.json'), JSON.stringify(result, null, 2))
    await writeFile(path.join(root, 'codex.vt'), raw)
    if (passed && process.env.HBS_KEEP_TEST_ARTIFACTS !== '1') {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } else console.log(`Codex source acceptance artifacts: ${root}`)
  }
}, 120000)
