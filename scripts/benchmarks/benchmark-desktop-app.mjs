// SPDX-License-Identifier: MPL-2.0
import { _electron as electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { cp, mkdir, readFile, writeFile, appendFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import path from 'node:path'
import { measure } from '../fixtures/desktop-app-performance/measure.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const options = Object.fromEntries(process.argv.slice(2).map(arg => { const [key, ...rest] = arg.replace(/^--/, '').split('='); return [key, rest.join('=')] }))
const devUrl = new URL(options['dev-url'] ?? 'http://127.0.0.1:5417')
if (!['127.0.0.1', 'localhost'].includes(devUrl.hostname)) throw new Error('Use the local Vite development server')
const source = path.resolve(options.source ?? repo), samples = Number(options.samples ?? 30)
if (!Number.isSafeInteger(samples) || samples < 1) throw new Error('Invalid samples')
const parent = path.join(repo, '.tmp/test-artifacts'), directory = path.resolve(parent, options.label ?? `desktop-app-${Date.now()}`)
if (path.dirname(directory) !== parent) throw new Error('label must name a direct child of .tmp/test-artifacts')
await mkdir(directory)
if (options['history-db']) {
  // Use SQLite backup so WAL content is included without touching the source.
  const Database = require('better-sqlite3'), database = new Database(path.resolve(options['history-db']), { readonly: true, fileMustExist: true })
  try { await mkdir(path.join(directory, 'profile/.config'), { recursive: true }); await database.backup(path.join(directory, 'profile/.config/workbench.db')) }
  finally { database.close() }
}
// Storage must not overlap app.getAppPath(). Stage actual product resources in
// a sibling directory; load the actual built Main, preload and Vite entry below.
const appRoot = path.join(directory, 'application')
await mkdir(appRoot)
for (const name of ['package.json', 'public', 'docs/manual', 'build/plugins', 'build/runtime-command-broker']) {
  await cp(path.join(repo, name), path.join(appRoot, name), { recursive: true })
}
const requests = [], errors = []
const server = http.createServer(async (request, response) => {
  if (request.method === 'GET') {
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-chat', object: 'model', owned_by: 'fixture' }] }))
    return
  }
  const bytes = []; for await (const chunk of request) bytes.push(chunk)
  const body = JSON.parse(Buffer.concat(bytes).toString('utf8'))
  requests.push({ path: request.url, stream: body.stream, messageCount: body.messages?.length,
    ...(options['search-path'] ? { tools: body.tools?.map(tool => tool.function?.name), results: body.messages?.filter(message => message.role === 'tool').map(message => message.content) } : {}) })
  const id = `local-${requests.length}`
  response.setHeader('Content-Type', 'text/event-stream')
  if (options['search-path'] && !body.messages?.some(message => message.role === 'tool')) {
    const tool = body.tools?.find(tool => tool.function?.name === 'grep')
    if (!tool) { errors.push('Search workload requires the admitted grep tool.'); response.end(); return }
    response.end(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `search-${id}`, type: 'function', function: { name: 'grep', arguments: JSON.stringify({ path: path.resolve(options['search-path']), pattern: options.pattern ?? '已保留的数据' }) } }] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
    return
  }
  response.end(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'deepseek-chat', choices: [{ index: 0, delta: { role: 'assistant', content: '本地完整响应。' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'deepseek-chat', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const env = { ...process.env, HBS_FULL_APP_SOURCE: source, HBS_FULL_APP_RUN: directory, HBS_FULL_APP_APP_ROOT: appRoot,
  HBS_FULL_APP_PROVIDER: `http://127.0.0.1:${server.address().port}/v1`, VITE_DEV_SERVER_URL: devUrl.origin }
if (options['search-path']) env.HBS_FULL_APP_WORKSPACE = path.resolve(options['search-path'])
delete env.ELECTRON_RUN_AS_NODE
let app
try {
  app = await electron.launch({ executablePath: require('electron'), args: [path.join(repo, 'scripts/fixtures/desktop-app-performance/main.cjs')], env, timeout: 90_000 })
  app.process().stdout.on('data', data => { void appendFile(path.join(directory, 'main.log'), data) })
  app.process().stderr.on('data', data => { void appendFile(path.join(directory, 'main.log'), data) })
  const page = await app.firstWindow()
  page.on('pageerror', error => errors.push(error.stack ?? String(error)))
  await page.waitForURL(`${devUrl.origin}/**`, { timeout: 90_000 })
  await page.waitForSelector('textarea', { timeout: 90_000 })
  await page.evaluate(async () => { window.__benchmarkStore = (await import('/src/store/index.ts')).useWorkbenchStore })
  if (options['search-path']) await page.evaluate(async () => {
    const { editId } = await window.workbench.beginWorkspaceCollectionEdit()
    const selected = await window.workbench.selectWorkspaceCollectionPath({ editId })
    if (!selected) throw new Error('Benchmark workspace was not selected')
    const registered = await window.workbench.commitWorkspaceCollectionEdit({ editId, name: 'Search benchmark', roots: [{ selectionId: selected.selectionId }] })
    const state = window.__benchmarkStore.getState()
    state.setWorkspaces(registered.workspaces); state.setCurrentWorkspace(registered.workspaces.find(workspace => workspace.path === selected.path))
  })
  await page.waitForFunction(() => window.__benchmarkStore.getState().availableModels.some(model => model.id === 'api_deepseek::deepseek-chat'), null, { timeout: 90_000 })
  await page.getByRole('button', { name: '模型与推理设置', exact: true }).click()
  await page.getByRole('button', { name: '模型 选择模型', exact: true }).click()
  await page.getByRole('button', { name: 'DeepSeek API · 本地', exact: true }).click()
  const modelName = await (await page.waitForFunction(() => window.__benchmarkStore.getState().availableModels.find(model => model.id === 'api_deepseek::deepseek-chat')?.name, null, { timeout: 90_000 })).jsonValue()
  await page.getByText(modelName, { exact: true }).click()
  await page.waitForFunction(() => window.__benchmarkStore.getState().selectedModel === 'api_deepseek::deepseek-chat')
  if (options.profile === 'true') await app.evaluate(async () => {
    const { Session } = process.getBuiltinModule('inspector'), session = new Session()
    session.connect()
    const post = (method, params = {}) => new Promise((resolve, reject) => session.post(method, params, (error, value) => error ? reject(error) : resolve(value)))
    await post('Profiler.enable'); await post('Profiler.start')
    globalThis.__fullAppProfile = { session, post }
  })
  const result = await measure({ app, page, directory, control: { historySession: options['history-session'], continueSession: options['continue-session'] === 'true' }, errors }, 'results', samples)
  if (options.profile === 'true') {
    const profile = await app.evaluate(async () => { const probe = globalThis.__fullAppProfile; const result = await probe.post('Profiler.stop'); probe.session.disconnect(); return result.profile })
    await writeFile(path.join(directory, 'main.cpuprofile'), JSON.stringify(profile))
  }
  const bytes = await readFile(path.join(source, 'dist-electron/main.js'))
  await writeFile(path.join(directory, 'environment.json'), JSON.stringify({ devUrl: devUrl.origin, source,
    mainSha256: createHash('sha256').update(bytes).digest('hex'), versions: await app.evaluate(() => process.versions), requests, result }, null, 2))
  await page.screenshot({ path: path.join(directory, 'completed.png') })
  if (options['extension-data-check'] === 'true') {
    const extension = await app.evaluate(async () => {
      const fs = process.getBuiltinModule('fs/promises'), path = process.getBuiltinModule('path')
      const source = path.join(globalThis.__fullAppProbe.directory, 'removal-ui-source')
      await fs.mkdir(path.join(source, '.hbs'), { recursive: true })
      await fs.writeFile(path.join(source, '.hbs/extension.json'), JSON.stringify({ schemaVersion: 1, id: 'benchmark.removal-ui', name: '验收插件 · 保留设置和用户笔记的长名称', version: '1', contributes: { apps: [{ id: 'notes', title: 'Notes', entry: 'index.html' }] } }))
      await fs.writeFile(path.join(source, 'index.html'), '<p>Local fixture</p>')
      const owner = globalThis.__fullAppProbe.exported('getExtensionManager')()
      const installed = await owner.installDirectory(source)
      await owner.writeAppState(installed.id, 'notes', { text: 'Preserved fixture note' })
      return { id: installed.id, name: installed.name }
    })
    await page.evaluate(async id => {
      const refreshed = await window.workbench.extensionsSetEnabled({ extensionId: id, enabled: true })
      if (!refreshed.ok) throw new Error(refreshed.error.message)
    }, extension.id)
    await page.evaluate(() => { window.location.hash = '/agent?section=tools' })
    await page.getByText(extension.name, { exact: true }).click()
    await page.getByRole('button', { name: '卸载', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '卸载', exact: true })
    await dialog.waitFor()
    await page.setViewportSize({ width: 640, height: 760 })
    await page.screenshot({ path: path.join(directory, 'removal-dialog.png') })
    await page.getByRole('button', { name: '卸载并保留数据', exact: true }).click()
    await page.getByRole('radio', { name: '保留的数据', exact: true }).click()
    await page.getByText(extension.name, { exact: true }).waitFor()
    await page.screenshot({ path: path.join(directory, 'retained-data.png') })
    await page.getByRole('button', { name: '彻底清除', exact: true }).click()
    await page.getByRole('dialog', { name: '彻底清除', exact: true }).getByRole('button', { name: '彻底清除', exact: true }).click()
    await page.getByText('没有保留的插件数据', { exact: true }).waitFor()
    const cleared = await app.evaluate(async (_electron, id) => {
      const snapshot = await globalThis.__fullAppProbe.exported('getExtensionManager')().list()
      return !snapshot.extensions.some(item => item.id === id) && !snapshot.retained?.some(item => item.id === id)
    }, extension.id)
    if (!cleared) throw new Error('Plugin data cleanup did not complete')
    await page.screenshot({ path: path.join(directory, 'cleared-data.png') })
  }
  if (errors.length || requests.length < samples + 3 || options['search-path'] && requests.filter(request => request.results?.length).length < samples + 3) throw new Error('Incomplete full application workload')
  console.log(JSON.stringify({ directory, ...result }))
} catch (error) {
  const page = app?.windows()[0]
  if (page) {
    await page.screenshot({ path: path.join(directory, 'failure.png') }).catch(() => {})
      await writeFile(path.join(directory, 'failure.json'), JSON.stringify({ error: String(error), errors, body: await page.locator('body').innerText().catch(() => ''), selection: await page.evaluate(() => { const state = window.__benchmarkStore?.getState(); return state ? { selectedModel: state.selectedModel, availableModels: state.availableModels, connectionStatus: state.connectionStatus } : null }).catch(() => null) }, null, 2))
  }
  throw error
} finally {
  await app?.close()
  await new Promise(resolve => server.close(resolve))
}
