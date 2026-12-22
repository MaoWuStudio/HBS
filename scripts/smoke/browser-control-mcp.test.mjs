// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import fs, { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStdioMcpClient } from '../../electron/services/tools/mcp/mcp-stdio-transport'

const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const realBrowserAvailable = process.platform === 'win32' && existsSync(edge)

it('ships the browser server with its own pinned Playwright Core and no legacy CLI', () => {
  const plugin = path.resolve('build/plugins/browser-control')
  const runtime = path.join(plugin, 'runtime')
  const local = createRequire(path.join(runtime, 'mcp.cjs'))
  const modules = path.join(runtime, 'node_modules')
  const core = path.join(modules, 'playwright-core')
  const manifest = JSON.parse(fs.readFileSync(path.join(plugin, 'mcp.json'), 'utf8'))
  expect(manifest.mcpServers.headless.args[0]).toBe('${PLUGIN_ROOT}/runtime/mcp.cjs')
  expect(local.resolve('playwright-core/package.json')).toBe(path.join(core, 'package.json'))
  expect(local('playwright-core/package.json').version).toBe(local(path.resolve('plugins/browser-control/package.json')).dependencies['playwright-core'])
  for (const name of ['playwright', '@playwright/mcp']) expect(existsSync(path.join(modules, name))).toBe(false)
})

const harness = vi.hoisted(() => ({ values: {}, server: undefined, createBrowser: vi.fn() }))
vi.mock('node:util', async importOriginal => ({ ...await importOriginal(), parseArgs: () => ({ values: harness.values }) }))
vi.mock('@modelcontextprotocol/server', () => ({ Server: class {
  handlers = new Map()
  constructor() { harness.server = this }
  setRequestHandler(method, schemaOrHandler, handler) { this.handlers.set(method, handler ?? schemaOrHandler) }
  async sendToolListChanged() {}
} }))
vi.mock('@modelcontextprotocol/server/stdio', () => ({ serveStdio: () => ({ async close() {} }) }))
vi.mock('playwright-core/lib/coreBundle', async importOriginal => {
  const actual = await importOriginal()
  return { ...actual, tools: { ...actual.tools, createBrowserWithInfo: harness.createBrowser } }
})

describe('browser MCP entry lifecycle with the real Playwright Backend', () => {
  let stdinListeners
  let unhandledListeners
  beforeEach(() => {
    vi.resetModules()
    harness.server = undefined
    harness.values = {}
    harness.createBrowser.mockReset()
    stdinListeners = new Set(process.stdin.listeners('end'))
    unhandledListeners = process.listenerCount('unhandledRejection')
  })
  afterEach(async () => {
    harness.server?.onclose?.()
    await vi.waitFor(() => expect(process.listenerCount('unhandledRejection')).toBe(unhandledListeners))
    for (const listener of process.stdin.listeners('end')) if (!stdinListeners.has(listener)) process.stdin.off('end', listener)
  })

  async function loadEntry() {
    await import('../../plugins/browser-control/src/mcp.mjs')
    await vi.waitFor(() => expect(harness.server?.handlers.has('tools/call')).toBe(true))
    return (name = 'unknown_probe', args = {}, signal = new AbortController().signal) => harness.server.handlers.get('tools/call')({ params: { name, arguments: args } }, { mcpReq: { signal } })
  }

  async function start({ existing = true, values = {}, closeError = false } = {}) {
    harness.values = { headless: true, ...values }
    const order = []
    const browser = new EventEmitter()
    const context = new EventEmitter()
    context.pages = () => []
    context.browser = () => browser
    context.close = vi.fn(async () => { order.push('context'); context.emit('close'); if (closeError) throw new Error('context close failed') })
    browser.contexts = () => existing ? [context] : []
    browser.newContext = vi.fn(async () => context)
    browser.close = vi.fn(async () => { order.push('browser'); browser.emit('disconnected') })
    const idleTimer = { poke: vi.fn() }
    harness.createBrowser.mockImplementation(async () => ({ browser, idleTimer }))
    const call = await loadEntry()
    await call()
    return { browser, context, idleTimer, order, call }
  }

  it.each([false, true])('closes the context before the browser, even if context close fails (%s)', async closeError => {
    const { browser, context, order } = await start({ closeError })
    expect(browser.newContext).not.toHaveBeenCalled()
    harness.server.onclose()
    await vi.waitFor(() => expect(browser.close).toHaveBeenCalledOnce())
    expect(context.close).toHaveBeenCalledOnce()
    expect(order).toEqual(['context', 'browser'])
  })

  it('creates a context when a non-isolated connection has none', async () => {
    const { browser, call } = await start({ existing: false })
    expect(browser.newContext).toHaveBeenCalledOnce()
    expect(await call()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('not found') }] })
  })

  it('still creates a fresh context for isolated mode', async () => {
    const { browser } = await start({ values: { isolated: true } })
    expect(browser.newContext).toHaveBeenCalledOnce()
  })

  it.skipIf(!realBrowserAvailable)('uses a real browser with no pre-existing context and closes its new context', async () => {
    const browser = await chromium.launch({ executablePath: edge, headless: true })
    try {
      expect(browser.contexts()).toHaveLength(0)
      harness.values = { headless: true }
      harness.createBrowser.mockResolvedValue({ browser })
      const call = await loadEntry()
      const result = await call('browser_evaluate', { function: '() => "created-context"' })
      expect(result.isError, JSON.stringify(result)).not.toBe(true)
      expect(JSON.stringify(result)).toContain('created-context')
      expect(browser.contexts()).toHaveLength(1)
      const context = browser.contexts()[0]
      const closed = vi.fn()
      context.once('close', closed)
      await call('browser_close')
      expect(closed).toHaveBeenCalledOnce()
      expect(browser.isConnected()).toBe(false)
    } finally { await browser.close() }
  }, 30_000)

  async function startUpload() {
    const parent = path.resolve('.tmp/test-artifacts')
    await mkdir(parent, { recursive: true })
    const root = await mkdtemp(path.join(parent, 'headless-upload-'))
    const filename = path.join(root, 'synthetic.txt')
    await writeFile(filename, 'Synthetic upload bytes')
    const browser = await chromium.launch({ executablePath: edge, headless: true })
    harness.values = { headless: true, 'output-dir': root }
    harness.createBrowser.mockResolvedValue({ browser })
    const call = await loadEntry()
    const opened = await call('browser_evaluate', { function: '() => { document.body.innerHTML = `<input type="file" id="file" multiple onchange="window.uploadChanges=(window.uploadChanges||0)+1"><p>Upload fixture</p>` }' })
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true)
    const page = browser.contexts()[0].pages()[0]
    return { call, page, filename, async close() {
      await browser.close()
      if (path.dirname(root) === parent) await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    } }
  }

  it.skipIf(!realBrowserAvailable)('uploads after a real chooser event arrives later than the click receipt', async () => {
    const fixture = await startUpload()
    const emit = fixture.page.emit.bind(fixture.page)
    let chooser
    const hold = vi.spyOn(fixture.page, 'emit').mockImplementation((event, ...args) => {
      if (event === 'filechooser') { chooser = args[0]; return true }
      return emit(event, ...args)
    })
    try {
      expect((await fixture.call('browser_click', { target: '#file' })).isError).not.toBe(true)
      await vi.waitFor(() => expect(chooser).toBeTruthy())
      const uploading = fixture.call('browser_file_upload', { paths: [fixture.filename] })
      // The actual Chromium event is held, not replaced by a fake chooser.
      expect(await Promise.race([uploading.then(() => 'settled'), delay(60, 'waiting')])).toBe('waiting')
      hold.mockRestore(); emit('filechooser', chooser)
      const result = await uploading
      expect(result.isError, JSON.stringify(result)).not.toBe(true)
      expect(await fixture.page.locator('#file').evaluate(input => input.files[0].text())).toBe('Synthetic upload bytes')
      // Dismissing the next chooser must not erase a previously selected file.
      await fixture.call('browser_click', { target: '#file' })
      expect((await fixture.call('browser_file_upload')).isError).not.toBe(true)
      expect(await fixture.page.locator('#file').evaluate(input => input.files[0].text())).toBe('Synthetic upload bytes')
      expect(await fixture.page.evaluate(() => window.uploadChanges)).toBe(1)
    } finally { hold.mockRestore(); await fixture.close() }
  }, 30_000)

  it.skipIf(!realBrowserAvailable).each(['request', 'takeover'])('does not upload after %s cancels pending file preparation', async mode => {
    const fixture = await startUpload(), controller = new AbortController()
    let release, entered = false
    const gate = new Promise(resolve => { release = resolve })
    const stat = fs.promises.stat.bind(fs.promises)
    const held = vi.spyOn(fs.promises, 'stat').mockImplementation(async (...args) => {
      if (args[0] === fixture.filename) { entered = true; await gate }
      return stat(...args)
    })
    try {
      const clicked = await fixture.call('browser_click', { target: '#file' })
      expect(JSON.stringify(clicked)).toContain('File chooser')
      const pending = fixture.call('browser_file_upload', { paths: [fixture.filename] }, controller.signal)
      await vi.waitFor(() => expect(entered).toBe(true))
      const control = harness.server.handlers.get('hbs/browser')
      const tabId = clicked._meta['hbs.browser'].activeTabId
      const takeover = mode === 'takeover' ? control({ operation: 'control', tabId, action: 'takeover' }, { mcpReq: { signal: new AbortController().signal } }) : undefined
      if (mode === 'request') controller.abort(new Error('synthetic_user_cancelled'))
      release()
      expect((await pending).isError).toBe(true)
      await takeover
      expect(await fixture.page.locator('#file').evaluate(input => input.files.length)).toBe(0)
      expect(await fixture.page.evaluate(() => window.uploadChanges ?? 0)).toBe(0)
      held.mockRestore()
      if (mode === 'takeover') await control({ operation: 'control', tabId, action: 'resume' }, { mcpReq: { signal: new AbortController().signal } })
      await fixture.call('browser_snapshot')
      expect((await fixture.call('browser_click', { target: '#file' })).isError).not.toBe(true)
      const retried = await fixture.call('browser_file_upload', { paths: [fixture.filename] })
      expect(retried.isError, JSON.stringify(retried)).not.toBe(true)
      expect(await fixture.page.locator('#file').evaluate(input => input.files[0].text())).toBe('Synthetic upload bytes')
    } finally { release(); held.mockRestore(); await fixture.close() }
  }, 30_000)

  it.skipIf(!realBrowserAvailable)('releases a cancelled chooser wait without uploading when the event arrives later', async () => {
    const fixture = await startUpload(), controller = new AbortController()
    const emit = fixture.page.emit.bind(fixture.page)
    let chooser
    const hold = vi.spyOn(fixture.page, 'emit').mockImplementation((event, ...args) => {
      if (event === 'filechooser') { chooser = args[0]; return true }
      return emit(event, ...args)
    })
    try {
      await fixture.call('browser_click', { target: '#file' })
      await vi.waitFor(() => expect(chooser).toBeTruthy())
      const listeners = fixture.page.listenerCount('filechooser')
      const uploading = fixture.call('browser_file_upload', { paths: [fixture.filename] }, controller.signal)
      await vi.waitFor(() => expect(fixture.page.listenerCount('filechooser')).toBeGreaterThan(listeners))
      controller.abort(new Error('synthetic_user_cancelled'))
      expect((await uploading).isError).toBe(true)
      expect(fixture.page.listenerCount('filechooser')).toBe(listeners)
      hold.mockRestore(); emit('filechooser', chooser)
      // A late event may remain a pending interaction. It has no surviving
      // upload consumer; cancelling it explicitly must also leave files empty.
      const cancelled = await fixture.call('browser_file_upload')
      expect(cancelled.isError, JSON.stringify(cancelled)).not.toBe(true)
      expect(await fixture.page.locator('#file').evaluate(input => input.files.length)).toBe(0)
      expect(await fixture.page.evaluate(() => window.uploadChanges ?? 0)).toBe(0)
      expect((await fixture.call('browser_click', { target: '#file' })).isError).not.toBe(true)
      const fresh = await fixture.call('browser_file_upload', { paths: [fixture.filename] })
      expect(fresh.isError, JSON.stringify(fresh)).not.toBe(true)
    } finally { hold.mockRestore(); await fixture.close() }
  }, 30_000)

  it.skipIf(!realBrowserAvailable)('does not settle a pending upload when another chooser arrives', async () => {
    const fixture = await startUpload(), controller = new AbortController()
    let release, entered = false
    const gate = new Promise(resolve => { release = resolve })
    const stat = fs.promises.stat.bind(fs.promises)
    const held = vi.spyOn(fs.promises, 'stat').mockImplementation(async (...args) => {
      if (args[0] === fixture.filename) { entered = true; await gate }
      return stat(...args)
    })
    try {
      await fixture.call('browser_click', { target: '#file' })
      const uploading = fixture.call('browser_file_upload', { paths: [fixture.filename] }, controller.signal)
      await vi.waitFor(() => expect(entered).toBe(true))
      // A separate genuine interaction races the still-preparing transfer.
      const nextChooser = fixture.page.waitForEvent('filechooser')
      await fixture.page.locator('#file').click()
      await nextChooser
      expect(await Promise.race([uploading.then(() => 'settled'), delay(60, 'waiting')])).toBe('waiting')
      controller.abort(new Error('synthetic_user_cancelled')); release()
      expect((await uploading).isError).toBe(true)
      expect(await fixture.page.locator('#file').evaluate(input => input.files.length)).toBe(0)
      expect(await fixture.page.evaluate(() => window.uploadChanges ?? 0)).toBe(0)
      expect((await fixture.call('browser_file_upload')).isError).not.toBe(true)
    } finally { release(); held.mockRestore(); await fixture.close() }
  }, 30_000)

  it.skipIf(!realBrowserAvailable)('does not navigate a newly created tab after its request was cancelled', async () => {
    const fixture = await startUpload(), controller = new AbortController()
    const context = fixture.page.context(), newPage = context.newPage.bind(context)
    let release, created
    const gate = new Promise(resolve => { release = resolve })
    const held = vi.spyOn(context, 'newPage').mockImplementation(async () => {
      created = await newPage()
      await gate
      return created
    })
    try {
      const opening = fixture.call('browser_tabs', { action: 'new', url: 'data:text/html,<title>Cancelled navigation</title>' }, controller.signal)
      await vi.waitFor(() => expect(created).toBeDefined())
      controller.abort(new Error('synthetic_user_cancelled')); release()
      expect((await opening).isError).toBe(true)
      expect(created.url()).toBe('about:blank')
    } finally { release(); held.mockRestore(); await fixture.close() }
  }, 30_000)

  it.skipIf(!realBrowserAvailable).each(['dialog response', 'takeover'])('does not resume old typing or submit after %s handles a modal', async mode => {
    const fixture = await startUpload()
    try {
      await fixture.page.setContent('<form onsubmit="event.preventDefault();window.submits=(window.submits||0)+1"><input id="text" oninput="if(!window.prompted){window.prompted=true;confirm(\'Continue?\')}"><button>Submit</button></form>')
      const observed = await fixture.call('browser_snapshot')
      const listeners = fixture.page.listenerCount('request')
      let dialog
      fixture.page.on('dialog', value => { dialog = value })
      const typing = fixture.call('browser_type', { target: '#text', text: 'abc', slowly: true, submit: true })
      await vi.waitFor(() => expect(dialog).toBeDefined())
      const deadline = new AbortController()
      const typed = await Promise.race([typing, delay(10_000, 'blocked', { signal: deadline.signal })]).finally(() => deadline.abort())
      expect(typed).not.toBe('blocked')
      expect(typed.isError, JSON.stringify(typed)).not.toBe(true)
      const control = harness.server.handlers.get('hbs/browser')
      if (mode === 'takeover') {
        const releases = [], context = fixture.page.context(), newCDPSession = context.newCDPSession.bind(context)
        const held = vi.spyOn(context, 'newCDPSession').mockImplementation(async (...args) => {
          const session = await newCDPSession(...args)
          const detach = session.detach.bind(session)
          session.detach = () => { const released = detach(); releases.push(released); return released }
          return session
        })
        await control({ operation: 'control', tabId: observed._meta['hbs.browser'].activeTabId, action: 'takeover' }, { mcpReq: { signal: new AbortController().signal } })
        await dialog.dismiss()
        expect(releases.length).toBeGreaterThan(0)
        await Promise.all(releases)
        held.mockRestore()
      } else {
        const handled = await fixture.call('browser_handle_dialog', { accept: false })
        expect(handled.isError, JSON.stringify(handled)).not.toBe(true)
      }
      await delay(100)
      expect(await fixture.page.locator('#text').inputValue()).toBe('a')
      expect(await fixture.page.evaluate(() => window.submits ?? 0)).toBe(0)
      await vi.waitFor(() => expect(fixture.page.listenerCount('request')).toBe(listeners))
    } finally { await fixture.close() }
  }, 30_000)

  it.skipIf(!realBrowserAvailable).each(['form', 'select', 'drag'])('cancels a waiting %s action without late effects or poisoning the next request', async kind => {
    const fixture = await startUpload(), controller = new AbortController()
    try {
      await fixture.page.setContent('<input id="blocked" disabled><input id="later"><select id="choice"><option value="a">A</option></select><div id="source" draggable="true">Drag</div><div id="destination" style="display:none;width:120px;height:100px" ondragover="event.preventDefault()" ondrop="window.dropped=true">Drop</div>')
      const tool = kind === 'form' ? 'browser_fill_form' : kind === 'select' ? 'browser_select_option' : 'browser_drag'
      const args = kind === 'form' ? { fields: [{ name: 'First', type: 'textbox', target: '#blocked', value: 'first' }, { name: 'Second', type: 'textbox', target: '#later', value: 'second' }] }
        : kind === 'select' ? { target: '#choice', values: ['b'] } : { startTarget: '#source', endTarget: '#destination' }
      const pending = fixture.call(tool, args, controller.signal)
      await delay(100)
      controller.abort(new Error('synthetic_user_cancelled'))
      expect((await pending).isError).toBe(true)
      await fixture.page.evaluate(() => {
        document.querySelector('#blocked').disabled = false
        document.querySelector('#choice').add(new Option('B', 'b'))
        document.querySelector('#destination').style.display = 'block'
      })
      await delay(100)
      expect(await fixture.page.locator('#blocked').inputValue()).toBe('')
      expect(await fixture.page.locator('#later').inputValue()).toBe('')
      expect(await fixture.page.locator('#choice').inputValue()).toBe('a')
      expect(await fixture.page.evaluate(() => window.dropped ?? false)).toBe(false)
      const fresh = await fixture.call(tool, args)
      expect(fresh.isError, JSON.stringify(fresh)).not.toBe(true)
      if (kind === 'form') expect(await fixture.page.locator('#later').inputValue()).toBe('second')
      if (kind === 'select') expect(await fixture.page.locator('#choice').inputValue()).toBe('b')
      if (kind === 'drag') expect(await fixture.page.evaluate(() => window.dropped)).toBe(true)
    } finally { await fixture.close() }
  }, 30_000)

  it.skipIf(!realBrowserAvailable).each(['finishPrivate', 'resume'])('keeps private control when %s is cancelled while checking the page', async operation => {
    const fixture = await startUpload(), controller = new AbortController()
    let release, entered = false, held
    const gate = new Promise(resolve => { release = resolve })
    try {
      const observed = await fixture.call('browser_snapshot')
      const control = (input, signal = new AbortController().signal) => harness.server.handlers.get('hbs/browser')(input, { mcpReq: { signal } })
      const created = await control({ operation: 'createPrivateLogin', tabId: observed._meta['hbs.browser'].activeTabId })
      const tabId = created.value.tabId, page = fixture.page.context().pages().find(page => page !== fixture.page)
      const evaluate = page.evaluate.bind(page)
      held = vi.spyOn(page, 'evaluate').mockImplementation(async (...args) => {
        const result = await evaluate(...args)
        if (typeof args[0] === 'string' && args[0].includes("action:'privacy'")) { entered = true; await gate }
        return result
      })
      const input = operation === 'resume' ? { operation: 'control', action: 'resume', tabId } : { operation, tabId }
      const pending = control(input, controller.signal).then(() => 'completed', () => 'cancelled')
      await vi.waitFor(() => expect(entered).toBe(true))
      controller.abort(new Error('synthetic_user_cancelled')); release()
      expect(await pending).toBe('cancelled')
      const state = await control({ operation: 'state', tabId })
      expect(state.control).toBe('human')
      expect(state.pages.find(page => page.id === tabId).privatePage).toBe(true)
      held.mockRestore()
      await control({ operation: 'finishPrivate', tabId })
      expect((await control({ operation: 'control', action: 'resume', tabId })).control).toBe('waiting')
    } finally { release(); held?.mockRestore(); await fixture.close() }
  }, 30_000)

  it.skipIf(!realBrowserAvailable)('accepts a single concurrent resume after checking a private headless page', async () => {
    const fixture = await startUpload()
    let release, entered = 0, held
    const gate = new Promise(resolve => { release = resolve })
    try {
      const observed = await fixture.call('browser_snapshot')
      const control = (input) => harness.server.handlers.get('hbs/browser')(input, { mcpReq: { signal: new AbortController().signal } })
      const created = await control({ operation: 'createPrivateLogin', tabId: observed._meta['hbs.browser'].activeTabId })
      const tabId = created.value.tabId, page = fixture.page.context().pages().find(page => page !== fixture.page)
      const evaluate = page.evaluate.bind(page)
      held = vi.spyOn(page, 'evaluate').mockImplementation(async (...args) => {
        const result = await evaluate(...args)
        if (typeof args[0] === 'string' && args[0].includes("action:'privacy'")) { entered += 1; await gate }
        return result
      })
      const resume = { operation: 'control', action: 'resume', tabId }
      const both = Promise.allSettled([control(resume), control(resume)])
      await vi.waitFor(() => expect(entered).toBe(2))
      release()
      const settled = await both
      expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      expect(settled.filter(result => result.status === 'rejected')).toEqual([{ status: 'rejected', reason: expect.objectContaining({ message: 'browser_controller_changed' }) }])
      const state = await control({ operation: 'state', tabId })
      expect(state.control).toBe('waiting')
      expect(state.pages.find(page => page.id === tabId).privatePage).toBe(false)
    } finally { release(); held?.mockRestore(); await fixture.close() }
  }, 30_000)

  it.skipIf(!realBrowserAvailable).each(['request', 'takeover', 'manual'])('stops a pending document load on %s cancellation before a late HTTP response commits', async mode => {
    const fixture = await startUpload(), controller = new AbortController()
    let release
    const server = createServer((_request, response) => { release = () => response.end('<title>Late response</title>') })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const before = await fixture.call('browser_snapshot')
      const tabId = before._meta['hbs.browser'].activeTabId
      const control = (input, signal = new AbortController().signal) => harness.server.handlers.get('hbs/browser')(input, { mcpReq: { signal } })
      const url = `http://127.0.0.1:${server.address().port}/late`
      if (mode === 'manual') await control({ operation: 'control', tabId, action: 'takeover' })
      const pending = mode === 'manual'
        ? control({ operation: 'input', tabId, documentRevision: before._meta['hbs.browser'].pages.find(page => page.id === tabId).documentRevision, input: { type: 'navigate', url } }, controller.signal).then(() => ({ isError: false }), () => ({ isError: true }))
        : fixture.call('browser_navigate', { url }, controller.signal)
      await vi.waitFor(() => expect(release).toBeDefined())
      if (mode === 'takeover') await control({ operation: 'control', tabId, action: 'takeover' })
      else controller.abort(new Error('synthetic_user_cancelled'))
      expect((await pending).isError).toBe(true)
      release()
      await delay(200)
      expect(fixture.page.url()).toBe('about:blank')
    } finally { release?.(); await fixture.close(); await new Promise(resolve => server.close(resolve)) }
  }, 30_000)

  it.skipIf(!realBrowserAvailable)('discards cancelled manual input queued behind another user action', async () => {
    const fixture = await startUpload(), controller = new AbortController()
    let release, entered = false
    const gate = new Promise(resolve => { release = resolve })
    const press = fixture.page.keyboard.press.bind(fixture.page.keyboard)
    const held = vi.spyOn(fixture.page.keyboard, 'press').mockImplementation(async (...args) => { entered = true; await gate; return press(...args) })
    try {
      await fixture.page.setContent('<input id="text" autofocus>')
      await fixture.page.locator('#text').focus()
      const observed = await fixture.call('browser_snapshot'), state = observed._meta['hbs.browser']
      const tabId = state.activeTabId, revision = state.pages.find(page => page.id === tabId).documentRevision
      const control = (input, signal = new AbortController().signal) => harness.server.handlers.get('hbs/browser')(input, { mcpReq: { signal } })
      await control({ operation: 'control', tabId, action: 'takeover' })
      const first = control({ operation: 'input', tabId, documentRevision: revision, input: { type: 'key', key: 'ArrowRight' } })
      await vi.waitFor(() => expect(entered).toBe(true))
      const second = control({ operation: 'input', tabId, documentRevision: revision, input: { type: 'text', text: 'stale' } }, controller.signal)
      const settled = second.then(() => 'completed', () => 'cancelled')
      controller.abort(new Error('synthetic_user_cancelled')); release()
      await first
      expect(await settled).toBe('cancelled')
      expect(await fixture.page.locator('#text').inputValue()).toBe('')
    } finally { release(); held.mockRestore(); await fixture.close() }
  }, 30_000)

  it.each([undefined, '0', '1500'])('passes the idle timer to the Backend and parses CLI timeout %s', async timeout => {
    const { idleTimer, call } = await start({ values: timeout === undefined ? {} : { 'idle-timeout': timeout } })
    expect(harness.createBrowser.mock.calls[0][0].timeouts?.idle).toBe(timeout === undefined ? undefined : Number(timeout))
    expect(idleTimer.poke).toHaveBeenCalledOnce()
    await call()
    expect(idleTimer.poke).toHaveBeenCalledTimes(2)
  })
})

describe.skipIf(!realBrowserAvailable)('built browser MCP process and real browser artifacts', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<title>Lifecycle probe</title><input id="name"><input type="file" id="file" multiple onchange="window.uploadChanges=(window.uploadChanges||0)+1"><p>Browser lifecycle</p>')
  })
  let url, root, proc, client
  beforeAll(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${server.address().port}/`
  })
  afterAll(async () => { await new Promise(resolve => server.close(resolve)) })
  beforeEach(async () => {
    await mkdir(parent, { recursive: true })
    root = await mkdtemp(path.join(parent, 'browser-mcp-lifecycle-'))
    proc = client = undefined
  })
  async function stop() {
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      proc.stdin.end()
      try { await vi.waitFor(() => expect(proc.exitCode).toBe(0), { timeout: 15_000 }) }
      finally { if (proc.exitCode === null && proc.signalCode === null) proc.kill() }
    }
    await client?.close()
  }
  afterEach(async () => {
    try { await stop() }
    finally { if (path.dirname(root) === parent) await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) }
  }, 20_000)

  async function start(timeout, recordHar = false) {
    const config = path.join(root, 'config.json')
    await writeFile(config, JSON.stringify({ browser: { contextOptions: recordHar ? { recordHar: { path: path.join(root, 'session.har') } } : {} } }))
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PLAYWRIGHT_MCP_')))
    proc = spawn(process.execPath, [path.resolve('build/plugins/browser-control/runtime/mcp.cjs'), '--headless', '--isolated', '--executable-path', edge,
      '--idle-timeout', String(timeout), '--output-dir', root], {
      cwd: root, env: { ...env, ELECTRON_RUN_AS_NODE: '1', PLAYWRIGHT_MCP_CONFIG: config }, windowsHide: true,
    })
    client = createStdioMcpClient(proc)
    await client.connect(15_000)
    return async (name, args = {}) => {
      const result = await client.request('tools/call', { name, arguments: args }, 15_000)
      expect(result.isError, JSON.stringify(result)).not.toBe(true)
      return result
    }
  }

  it.each(['browser_close', 'stdin EOF'])('flushes HAR before %s and can reopen after the close tool', async closeMethod => {
    const call = await start(0, true)
    await call('browser_navigate', { url })
    if (closeMethod === 'stdin EOF') await stop()
    else await call('browser_close')
    const har = JSON.parse(await readFile(path.join(root, 'session.har'), 'utf8'))
    expect(har.log.entries.some(entry => entry.request.url === url && entry.response.status === 200)).toBe(true)
    if (closeMethod === 'browser_close') {
      expect(JSON.stringify(await call('browser_navigate', { url }))).toContain('Lifecycle probe')
      await call('browser_close')
    }
  }, 40_000)

  it('keeps --idle-timeout 0 disabled', async () => {
    const call = await start(0)
    await call('browser_evaluate', { function: '() => { globalThis.lifecycleToken = "kept"; return "set" }' })
    await delay(300)
    expect(JSON.stringify(await call('browser_evaluate', { function: '() => globalThis.lifecycleToken' }))).toContain('kept')
  }, 30_000)

  it('cancels a chooser wait across stdio and only uploads on a fresh request', async () => {
    const call = await start(0)
    const opened = await call('browser_navigate', { url })
    const tabId = opened._meta['hbs.browser'].activeTabId
    const filename = path.join(root, 'wire-upload.txt')
    await writeFile(filename, 'Synthetic bytes through stdio')
    const controller = new AbortController()
    const pending = client.request('tools/call', { name: 'browser_file_upload', arguments: { paths: [filename] } }, 15_000, controller.signal)
    const cancelled = expect(pending).rejects.toThrow('aborted')
    const state = () => client.request('hbs/browser', { operation: 'state', tabId }, 5_000)
    await vi.waitFor(async () => expect((await state()).control).toBe('running'))
    controller.abort()
    await cancelled
    await vi.waitFor(async () => expect((await state()).control).toBe('waiting'))
    const chosen = await call('browser_click', { target: '#file' })
    expect(JSON.stringify(chosen)).toContain('File chooser')
    await call('browser_file_upload')
    const observed = await call('browser_evaluate', { function: '() => ({ files: document.querySelector("#file").files.length, changes: window.uploadChanges ?? 0 })' })
    const text = observed.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(text).toContain('"files": 0')
    expect(text).toContain('"changes": 0')
    await call('browser_click', { target: '#file' })
    await call('browser_file_upload', { paths: [filename] })
    expect(JSON.stringify(await call('browser_evaluate', { function: '() => document.querySelector("#file").files[0].text()' }))).toContain('Synthetic bytes through stdio')
  }, 30_000)

  it('relaunches an idle browser on the next tool call in the same MCP process', async () => {
    const call = await start(1500)
    await call('browser_evaluate', { function: '() => { globalThis.lifecycleToken = "old-context"; return "set" }' })
    const pid = proc.pid
    await delay(2200)
    expect(JSON.stringify(await call('browser_evaluate', { function: '() => globalThis.lifecycleToken ?? "new-context"' }))).toContain('new-context')
    expect(proc.pid).toBe(pid)
    expect(proc.exitCode).toBeNull()
  }, 30_000)

  it('returns a pending dialog over stdio without resuming the old typing after its response', async () => {
    const call = await start(0)
    await call('browser_navigate', { url })
    await call('browser_evaluate', { function: `() => { document.body.innerHTML = '<form onsubmit="event.preventDefault();window.submits=(window.submits||0)+1"><input id="typing"><button>Submit</button></form>'; document.querySelector('#typing').oninput = () => { if (!window.prompted) { window.prompted = true; confirm('Continue?') } } }` })
    const typed = await call('browser_type', { target: '#typing', text: 'abc', slowly: true, submit: true })
    expect(JSON.stringify(typed)).toContain('Modal state')
    await call('browser_handle_dialog', { accept: false })
    const observed = await call('browser_evaluate', { function: '() => ({ text: document.querySelector("#typing").value, submits: window.submits ?? 0 })' })
    const text = observed.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(text).toContain('"text": "a"')
    expect(text).toContain('"submits": 0')
  }, 30_000)
})
