// SPDX-License-Identifier: MPL-2.0
// Exercise the actual installed app, including its ASAR and unpacked native
// bindings. No source imports, developer profile, provider key or paid request.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { _electron as electron } from 'playwright-core'

if (!process.argv[2]) throw new Error('Usage: npm run smoke:desktop -- <packaged executable>')
const executablePath = path.resolve(process.argv[2])
const parent = path.resolve('.tmp/test-artifacts')
await mkdir(parent, { recursive: true })
const home = await mkdtemp(path.join(parent, 'desktop-smoke-'))
const userData = path.join(home, 'profile')
const env = {
  ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'),
  XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'), HBS_DISABLE_GPU: '1',
}
for (const name of ['HBS_UPDATE_FEED_URL', 'HBS_UPDATE_GITHUB_REPO', 'ELECTRON_RUN_AS_NODE', 'VITE_DEV_SERVER_URL']) delete env[name]
if (process.platform === 'linux') {
  env.PATH = '/usr/bin:/bin'
  for (const name of ['NODE_PATH', 'HBS_SHARP_NODE_BINARY', 'HBS_SHARP_MODULE_PATH']) delete env[name]
}

const question = '验证桌面版消息收发'
const answer = '本地对话测试成功。'
const workspace = path.join(home, 'project')
const exerciseLinuxSandbox = process.platform === 'linux'
const exerciseOffice = process.argv.includes('--office')
let sends = 0
let verifiedCommand = false
const server = createServer(async (request, response) => {
  if (request.url === '/browser-smoke') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return response.end('<!doctype html><title>HBS local page</title><main>Browser smoke</main>')
  }
  if (request.url === '/v1/models') {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    return response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-chat', object: 'model' }] }))
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404)
    return response.end()
  }
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (body.stream && JSON.stringify(body.messages).includes(question)) sends++
  const frame = { id: 'local-' + sends, object: 'chat.completion.chunk', created: 1, model: 'deepseek-chat' }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  if (exerciseLinuxSandbox && body.tools?.some(tool => tool.function?.name === 'exec_command')) {
    const result = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'local-command')
    if (!result) {
      const command = 'test -t 0 && test -w . && test ! -w .agents && test ! -w .git && printf "workspace-%s" verified'
      const call = { index: 0, id: 'local-command', type: 'function',
        function: { name: 'exec_command', arguments: JSON.stringify({ tty: true, cmd: command }) } }
      const start = { ...frame, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null }] }
      const end = { ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
      return response.end('data: ' + JSON.stringify(start) + '\n\ndata: ' + JSON.stringify(end) + '\n\ndata: [DONE]\n\n')
    }
    const receipt = JSON.parse(result.content)
    verifiedCommand = receipt.ok && receipt.data?.exit_code === 0 && receipt.data?.output === 'workspace-verified'
  }
  for (const content of [answer.slice(0, 3), answer.slice(3)]) {
    response.write('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }) + '\n\n')
  }
  response.end('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) + '\n\ndata: [DONE]\n\n')
})

async function boot(check) {
  const args = ['--user-data-dir=' + userData, '--lang=zh-CN']
  if (process.platform === 'linux') args.push('--password-store=basic')
  const app = await electron.launch({ executablePath, env, chromiumSandbox: true, args })
  try {
    const actual = await app.evaluate(({ app }) => ({
      packaged: app.isPackaged, userData: app.getPath('userData'), sandboxDisabled: app.commandLine.hasSwitch('no-sandbox'),
    }))
    assert.deepEqual(actual, { packaged: true, userData, sandboxDisabled: false })
    const isMain = page => page.url().includes('/dist/index.html')
    const page = app.windows().find(isMain) ?? await app.waitForEvent('window', { predicate: isMain })
    await page.waitForFunction(() => Boolean(window.workbench))
    await page.locator('#root button:visible').first().waitFor()
    await check(page, app)
  } finally { await app.close() }
}

async function checkShell(page) {
  const id = await page.evaluate(async cwd => {
    const api = window.workbench
    await api.terminalWorkbenchSetDefaultShell('bash')
    return (await api.terminalWorkbenchCreate({ cwd, columns: 80, rows: 24 })).selectedId
  }, home)
  assert.ok(id)
  try {
    await page.waitForFunction(async id => (await window.workbench.terminalWorkbenchGetState()).sessions
      .some(s => s.id === id && s.inputState === 'idle'), id)
    await page.evaluate(async id => {
      await window.workbench.terminalWorkbenchResize(id, 91, 35)
      await window.workbench.terminalWorkbenchInput(id, "stty size; printf '终端 %s\\n' '正常'\r")
    }, id)
    await page.waitForFunction(async id => {
      const { data } = await window.workbench.terminalWorkbenchReadOutput(id, 0)
      const text = new TextDecoder().decode(data)
      return text.includes('35 91') && text.includes('终端 正常')
    }, id)
  } finally { await page.evaluate(id => window.workbench.terminalWorkbenchRemove(id), id) }
}

try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  let sessionId
  await boot(async (page, app) => {
    await page.locator('.first-run-welcome__start').waitFor({ state: 'visible' })
    if (exerciseLinuxSandbox || exerciseOffice) {
      await mkdir(path.join(workspace, '.agents'), { recursive: true })
      execFileSync('git', ['init', '--quiet', workspace], { env })
      // Supply only the picker result. The app owns registration, turn
      // permissions, tool dispatch, sandbox setup and completion receipts.
      await app.evaluate(({ dialog }, workspace) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] })
      }, workspace)
      await page.evaluate(async () => {
        const api = window.workbench
        const { editId } = await api.beginWorkspaceCollectionEdit()
        const selected = await api.selectWorkspaceCollectionPath({ editId })
        await api.commitWorkspaceCollectionEdit({ editId, name: 'Linux 项目', roots: [{ selectionId: selected.selectionId }] })
      })
    }
    const avatar = 'data:image/png;base64,' + await readFile('public/brand/hongbaoshu-tray-icon.png', 'base64')
    await page.evaluate(async ({ baseUrl, avatar }) => {
      const api = window.workbench
      await api.setLocalePreference('zh-CN')
      await api.updateProductBootstrap({ account: { firstRunCompleted: true, localProfileAvatar: avatar }, windowBehavior: { floatingDockEnabled: false } })
      await api.updateConfig({ provider: 'deepseek', baseUrl, model: 'deepseek-chat', modelAllowlist: ['deepseek-chat'],
        modelAllowlistMode: 'explicit', apiKeyMutations: [{ action: 'replace', apiKey: 'local-fixture', id: 'local-smoke',
          name: '本地', enabled: true }], activeApiKeyId: 'local-smoke' })
    }, { baseUrl, avatar })
    await page.reload()
    await page.getByRole('button', { name: '模型与推理设置', exact: true }).click()
    await page.getByRole('button', { name: /^模型 (?:选择模型|DeepSeek Chat)$/u }).click()
    await page.getByRole('option', { name: 'DeepSeek Chat', exact: true }).click()
    const composer = page.locator('textarea:visible').first()
    await composer.fill(question)
    await composer.press('Enter')
    await page.getByText(answer, { exact: true }).first().waitFor()
    assert.ok(sends > 0)
    if (exerciseLinuxSandbox) assert.ok(verifiedCommand, 'Missing restricted shell receipt or incorrect workspace permissions')
    assert.equal((await page.evaluate(() => window.workbench.getAppUpdateState())).status, 'unsupported')
    await page.waitForFunction(async () => (await window.workbench.listSessions()).some(s => s.messageCount >= 2))
    sessionId = await page.evaluate(async () => (await window.workbench.listSessions()).find(s => s.messageCount >= 2).id)
    if (process.platform === 'linux' || process.platform === 'darwin') await checkShell(page)
    await page.evaluate(async baseUrl => {
      await window.workbench.browserWorkbenchOpen({ url: new URL('/browser-smoke', baseUrl).href })
    }, baseUrl)
    await page.waitForFunction(async () => (await window.workbench.browserWorkbenchGetState())
      .tabs.some(tab => tab.title === 'HBS local page'))
    await page.evaluate(() => window.workbench.browserWorkbenchClose())
    const resources = await app.evaluate(() => process.resourcesPath)
    for (const asset of ['controls.css', 'controls.mjs', 'calendar.css', 'calendar.mjs', 'prediction.css', 'prediction.mjs']) {
      assert.ok((await readFile(path.join(resources, 'plugin-ui/v1', asset))).length, asset)
    }
    console.log('[desktop-smoke] Packaged plugin controls and calendar assets present.')
    if (exerciseOffice) {
      const runtime = path.join(resources, 'document-components', process.platform + '-' + process.arch)
      const python = process.platform === 'win32' ? process.env.HBS_OFFICE_RUNTIME_PYTHON : path.join(runtime, 'bin/python3')
      assert.ok(python, 'Set HBS_OFFICE_RUNTIME_PYTHON to the prepared Windows Office Python executable.')
      execFileSync(python, ['-I', '-B', path.resolve('plugins/office/test/authoring-fixture.py'), workspace], { env })
      for (const file of ['report.docx', 'budget.xlsx', 'slides.pptx']) {
        const result = await page.evaluate(([workspace, file]) => window.workbench.readWorkspaceOfficeLayout(
          workspace, file, { requestId: 'desktop-smoke-' + file }), [workspace, file])
        assert.equal(result.engine.id, process.platform === 'win32' ? 'collabora' : 'libreoffice')
        assert.ok(result.previewUrl)
      }
      console.log('[desktop-smoke] Packaged Word, Excel and PowerPoint layout previews passed.')
    }
    if (process.env.HBS_SMOKE_SCREENSHOT) await page.screenshot({ path: process.env.HBS_SMOKE_SCREENSHOT })
  })
  await boot(async page => {
    const messages = await page.evaluate(async sessionId =>
      JSON.stringify(await window.workbench.loadMessagePage({ sessionId })), sessionId)
    const log = await readFile(path.join(userData, 'logs', 'main.log'), 'utf8')
    assert.doesNotMatch(log, /Workbench package migration failed/u)
    assert.ok(messages.includes(question) && messages.includes(answer), 'Conversation was not restored from the packaged database')
  })
  console.log('[desktop-smoke] Packaged startup, avatar, local streaming chat, terminal, browser and restart passed.')
  if (path.dirname(home) === parent) await rm(home, { recursive: true, force: true })
} catch (error) {
  console.error('[desktop-smoke] Diagnostic profile retained:', home)
  throw error
} finally {
  server.close()
  server.closeAllConnections()
}
