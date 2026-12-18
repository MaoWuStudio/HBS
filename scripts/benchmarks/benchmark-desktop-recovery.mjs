// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

// This is an isolated functional recovery check, not a latency benchmark.
// It never stops an existing process, changes the production database, or
// claims recovery for keystrokes whose autosave has not been acknowledged.
const directoryOfScript = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(directoryOfScript, '../..')
const require = createRequire(path.join(repo, 'package.json'))
const { _electron: electron } = require('playwright-core')
const options = Object.fromEntries(process.argv.slice(2).map(value => {
  const [key, ...rest] = value.replace(/^--/, '').split('=')
  return [key, rest.join('=')]
}))
const source = path.resolve(options.source ?? repo)
const devUrl = new URL(options['dev-url'] ?? 'http://127.0.0.1:5417')
assert(['127.0.0.1', 'localhost'].includes(devUrl.hostname), 'local development server required')
assert.equal(process.platform, 'win32', 'this check records a Windows taskkill /T /F interruption')
const artifacts = path.join(repo, '.tmp/test-artifacts')
const directory = path.resolve(artifacts, options.label ?? `desktop-recovery-${Date.now()}`)
assert.equal(path.dirname(directory), artifacts, 'run must be a direct child of .tmp/test-artifacts')
await mkdir(directory)
const appRoot = path.join(directory, 'application')
await mkdir(appRoot)
for (const item of ['package.json', 'public', 'docs/manual', 'build/plugins', 'build/runtime-command-broker']) {
  await cp(path.join(repo, item), path.join(appRoot, item), { recursive: true })
}

const requests = [], errors = [], runs = [], killed = []
const server = http.createServer(async (request, response) => {
  if (request.method === 'GET') {
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-chat', object: 'model', owned_by: 'fixture' }] }))
    return
  }
  const pieces = []
  for await (const piece of request) pieces.push(piece)
  const body = JSON.parse(Buffer.concat(pieces).toString('utf8'))
  requests.push({ path: request.url, stream: body.stream, messageCount: body.messages?.length, at: Date.now() })
  const id = `recovery-${requests.length}`
  response.setHeader('Content-Type', 'text/event-stream')
  response.end(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'deepseek-chat', choices: [{ index: 0, delta: { role: 'assistant', content: '已经完成的回答应完整恢复。' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'deepseek-chat', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const env = { ...process.env, HBS_FULL_APP_SOURCE: source, HBS_FULL_APP_RUN: directory,
  HBS_FULL_APP_APP_ROOT: appRoot, HBS_FULL_APP_PROVIDER: `http://127.0.0.1:${server.address().port}/v1`,
  VITE_DEV_SERVER_URL: devUrl.origin }
delete env.ELECTRON_RUN_AS_NODE
delete env.NODE_OPTIONS
const executablePath = require('electron')
const bootstrap = path.join(repo, 'scripts/fixtures/desktop-app-performance/main.cjs')
let active

async function waitFor(page, predicate, arg, { timeout = 30_000 } = {}) {
  const deadline = Date.now() + timeout
  do {
    const value = await page.evaluate(predicate, arg)
    if (value) return value
    await page.waitForTimeout(50)
  } while (Date.now() < deadline)
  throw new Error(`Recovery condition timed out: ${String(predicate).slice(0, 180)}`)
}

async function launch(label) {
  const marker = path.join(directory, `${label}-graceful-shutdown.txt`)
  const app = await electron.launch({ executablePath, args: [path.join(repo, 'scripts/fixtures/desktop-app-performance/hard-stop-main.cjs')],
    env: { ...env, HBS_RECOVERY_BOOTSTRAP: bootstrap, HBS_RECOVERY_GRACEFUL_MARKER: marker }, timeout: 90_000 })
  active = app
  const child = app.process()
  child.stdout.on('data', bytes => { void appendFile(path.join(directory, `${label}-main.log`), bytes) })
  child.stderr.on('data', bytes => { void appendFile(path.join(directory, `${label}-main.log`), bytes) })
  const page = await app.firstWindow()
  page.on('pageerror', error => errors.push({ label, error: String(error) }))
  await page.waitForURL(`${devUrl.origin}/**`, { timeout: 90_000 })
  await page.waitForSelector('textarea', { timeout: 90_000 })
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, parentPid: process.ppid, appPath: app.getAppPath(), profile: app.getPath('userData'), versions: process.versions }))
  // Playwright launches Electron through a shell on Windows. Its ChildProcess
  // is that shell; verify the isolated Main belongs to this exact launch tree.
  assert(identity.pid === child.pid || identity.parentPid === child.pid, 'isolated Main must be the launched process or its direct child')
  assert.equal(path.resolve(identity.appPath), appRoot)
  assert.equal(path.resolve(identity.profile), path.join(directory, 'profile'))
  runs.push({ label, launcherPid: child.pid, ...identity })
  return { app, page, child, label, marker }
}

async function selectModel(page) {
  await waitFor(page, async () => (await import('/src/store/index.ts')).useWorkbenchStore.getState().availableModels.some(model => model.id === 'api_deepseek::deepseek-chat'))
  await page.getByRole('button', { name: '模型与推理设置', exact: true }).click()
  await page.getByRole('button', { name: '模型 选择模型', exact: true }).click()
  await page.getByRole('button', { name: 'DeepSeek API · 本地', exact: true }).click()
  const name = await page.evaluate(async () => (await import('/src/store/index.ts')).useWorkbenchStore.getState().availableModels.find(model => model.id === 'api_deepseek::deepseek-chat').name)
  await page.getByText(name, { exact: true }).click()
  await waitFor(page, async () => (await import('/src/store/index.ts')).useWorkbenchStore.getState().selectedModel === 'api_deepseek::deepseek-chat')
}

async function readDraft(page, sessionId) {
  return page.evaluate(sessionId => window.workbench.composerDraft({ type: 'read', key: { scope: 'main', sessionId } }), sessionId)
}

function normalizeDraft(result) {
  assert.equal(result.ok, true)
  return { record: result.record, assets: [...(result.assets ?? [])].sort((a, b) => a.id.localeCompare(b.id)) }
}

async function waitForDraft(page, sessionId, text, attachmentCount) {
  await waitFor(page, async ({ sessionId, text, attachmentCount }) => {
    const value = await window.workbench.composerDraft({ type: 'read', key: { scope: 'main', sessionId } })
    return value.ok && value.record.revision > 0 && value.record.document.body.text === text
      && value.record.document.body.attachments.length === attachmentCount
      && value.record.document.body.attachments.every(id => value.assets?.some(asset => asset.id === id && asset.kind === 'attachment'))
  }, { sessionId, text, attachmentCount }, { timeout: 30_000 })
  return normalizeDraft(await readDraft(page, sessionId))
}

async function history(app, sessionId) {
  return app.evaluate(async (_, sessionId) => {
    const call = globalThis.__fullAppProbe.exported
    return new (call('HbsHarnessStorage'))({ resolveDatabase: call('getDb') }).load(sessionId)
  }, sessionId)
}

async function resourceSnapshot(run) {
  const cdp = await run.page.context().newCDPSession(run.page)
  const renderer = { heap: await cdp.send('Runtime.getHeapUsage'), dom: await cdp.send('Memory.getDOMCounters') }
  await cdp.detach()
  const host = await run.app.evaluate(({ app, webContents, BrowserWindow }) => ({
    pid: process.pid, memory: process.memoryUsage(), contents: webContents.getAllWebContents().map(item => ({ id: item.id, type: item.getType(), url: item.getURL() })),
    windows: BrowserWindow.getAllWindows().length, beforeQuitListeners: app.listenerCount('before-quit'), metrics: app.getAppMetrics(),
  }))
  return { renderer, host }
}

async function hardStop(run) {
  const identity = await run.app.evaluate(({ app }) => ({ pid: process.pid, parentPid: process.ppid, profile: app.getPath('userData'), appPath: app.getAppPath() }))
  assert(identity.pid === run.child.pid || identity.parentPid === run.child.pid, 'only the verified isolated launch tree may be stopped')
  assert.equal(path.resolve(identity.profile), path.join(directory, 'profile'))
  assert.equal(path.resolve(identity.appPath), appRoot)
  assert.equal(run.child.exitCode, null)
  const exit = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('isolated process did not exit')), 10_000)
    run.child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }) })
  })
  const command = await promisify(execFile)('taskkill.exe', ['/PID', String(run.child.pid), '/T', '/F'], { windowsHide: true })
  const termination = await exit
  active = undefined
  assert.equal(existsSync(run.marker), false, 'hard termination must not run normal quit hooks')
  const evidence = { label: run.label, launcherPid: run.child.pid, ...identity, termination, command, gracefulHooksRan: false }
  killed.push(evidence)
  return evidence
}

const boundText = '强制结束恢复验证：已确认写入的中文草稿。\n第二行与未发送内容均需完整保留。'
const unboundText = '新对话尚未发送的草稿，也应在再次进入新对话后恢复。'
const files = [
  { name: '恢复附件.txt', mimeType: 'text/plain', buffer: Buffer.from('附件原始内容\r\n第二行\r\n', 'utf8') },
  { name: 'recovery-pixel.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII=', 'base64') },
]
try {
  let run = await launch('before-bound-kill')
  await selectModel(run.page)
  await run.page.locator('textarea').first().fill('请给出一个完整回答，用于硬中断后历史比对。')
  await run.page.locator('textarea').first().press('Control+Enter')
  await waitFor(run.page, async () => {
    const state = (await import('/src/store/index.ts')).useWorkbenchStore.getState()
    return state.currentSessionId && state.messages.some(message => message.role === 'assistant' && message.isComplete && message.content === '已经完成的回答应完整恢复。')
  }, null, { timeout: 30_000 })
  const sessionId = await run.page.evaluate(async () => (await import('/src/store/index.ts')).useWorkbenchStore.getState().currentSessionId)
  assert.equal(requests.length, 1)
  await run.page.getByLabel('添加文件或图片', { exact: true }).first().setInputFiles(files)
  await run.page.locator('textarea').first().fill(boundText)
  const beforeBound = await waitForDraft(run.page, sessionId, boundText, files.length)
  await waitFor(run.page, async sessionId => await window.workbench.getLastSessionId() === sessionId, sessionId)
  for (const file of files) {
    const asset = beforeBound.assets.map(asset => JSON.parse(asset.json)).find(asset => asset.name === file.name)
    assert.equal(asset?.content, file.buffer.toString('base64'))
  }
  const beforeHistory = await history(run.app, sessionId)
  assert(beforeHistory?.turns.every(turn => turn.status === 'completed'))
  assert(beforeHistory.messages.some(message => message.role === 'user'))
  assert(beforeHistory.messages.some(message => message.role === 'assistant'))
  const beforeResources = await resourceSnapshot(run)
  await run.page.screenshot({ path: path.join(directory, 'before-bound-kill.png') })
  await writeFile(path.join(directory, 'before.json'), JSON.stringify({ sessionId, beforeBound, beforeHistory, beforeResources, requests }, null, 2))
  await hardStop(run)

  run = await launch('after-bound-kill')
  await waitFor(run.page, async sessionId => (await import('/src/store/index.ts')).useWorkbenchStore.getState().currentSessionId === sessionId, sessionId)
  await run.page.waitForFunction(text => document.querySelector('textarea')?.value === text, boundText)
  const afterBound = await waitForDraft(run.page, sessionId, boundText, files.length)
  assert.deepEqual(afterBound, beforeBound)
  assert.deepEqual(await history(run.app, sessionId), beforeHistory)
  const restoredAttachments = await run.page.evaluate(async () => (await import('/src/store/index.ts')).useWorkbenchStore.getState().pendingAttachments)
  for (const file of files) {
    const attachment = restoredAttachments.find(item => item.name === file.name)
    assert.equal(attachment?.content, file.buffer.toString('base64'))
    if (file.mimeType.startsWith('image/')) assert.equal(attachment.preview, `data:${file.mimeType};base64,${file.buffer.toString('base64')}`)
  }
  await run.page.screenshot({ path: path.join(directory, 'after-bound-kill.png') })
  assert.equal(requests.length, 1, 'opening the recovered draft must not submit it')
  await run.page.getByRole('button', { name: '新对话', exact: true }).click()
  await waitFor(run.page, async () => (await import('/src/store/index.ts')).useWorkbenchStore.getState().currentSessionId === null)
  await run.page.locator('textarea').first().fill(unboundText)
  const beforeUnbound = await waitForDraft(run.page, null, unboundText, 0)
  await waitFor(run.page, async () => await window.workbench.getLastSessionId() === null)
  await hardStop(run)

  run = await launch('after-unbound-kill')
  const reopenedSession = await run.page.evaluate(async () => (await import('/src/store/index.ts')).useWorkbenchStore.getState().currentSessionId)
  if (reopenedSession !== null) await run.page.getByRole('button', { name: '新对话', exact: true }).click()
  await run.page.waitForFunction(text => document.querySelector('textarea')?.value === text, unboundText)
  const afterUnbound = await waitForDraft(run.page, null, unboundText, 0)
  assert.deepEqual(afterUnbound, beforeUnbound)
  assert.deepEqual(normalizeDraft(await readDraft(run.page, sessionId)), beforeBound)
  assert.deepEqual(await history(run.app, sessionId), beforeHistory)
  await run.page.waitForTimeout(1000)
  assert.equal(requests.length, 1, 'restart must not replay a completed turn or submit unsent drafts')
  assert.equal(errors.length, 0)
  const afterResources = await resourceSnapshot(run)
  await run.page.screenshot({ path: path.join(directory, 'after-unbound-kill.png') })
  const report = { passed: true, directory, source, devUrl: devUrl.origin, runs, killed, sessionId,
    boundDraftRevision: beforeBound.record.revision, unboundDraftRevision: beforeUnbound.record.revision,
    messageCount: beforeHistory.messages.length, turnCount: beforeHistory.turns.length,
    historySha256: createHash('sha256').update(JSON.stringify(beforeHistory)).digest('hex'),
    attachmentHashes: files.map(file => ({ name: file.name, bytes: file.buffer.length, sha256: createHash('sha256').update(file.buffer).digest('hex') })),
    requests, errors, beforeResources, afterResources,
    scope: 'Actual development Main/preload/Renderer/Core/SQLite and local deterministic HTTP provider. Completed turn, bound text/file/image draft and unbound draft recovered after two Windows taskkill /T /F terminations without normal quit hooks. All inspected writes had already been read back through the Host API. Resource snapshots are diagnostics, not an all-day leak proof.',
    excluded: ['Unacknowledged last keystrokes', 'OS power loss or storage hardware failure', 'in-flight Provider/tool side-effect recovery', 'real OS IME typing latency', 'all-day retained-object trends'],
  }
  await writeFile(path.join(directory, 'results.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ passed: true, directory, requests: requests.length, kills: killed.length, messageCount: beforeHistory.messages.length, turnCount: beforeHistory.turns.length }))
} catch (error) {
  await writeFile(path.join(directory, 'failure.json'), JSON.stringify({ error: String(error), stack: error.stack, requests, errors, runs, killed }, null, 2))
  if (active) await (await active.firstWindow()).screenshot({ path: path.join(directory, 'failure.png') }).catch(() => {})
  throw error
} finally {
  if (active) await active.close()
  await new Promise(resolve => server.close(resolve))
}
