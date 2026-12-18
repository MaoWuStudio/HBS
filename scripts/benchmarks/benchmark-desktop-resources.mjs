// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, writeSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch, seedMixed } from '../fixtures/desktop-app-performance/mixed-app.mjs'

// Repeated lifecycle diagnostics only. Do not run beside paired latency samples.
const options = Object.fromEntries(process.argv.slice(2).map(value => {
  const [key, ...rest] = value.replace(/^--/, '').split('=')
  return [key, rest.join('=')]
}))
const cycles = Number(options.cycles ?? 30)
assert(Number.isSafeInteger(cycles) && cycles > 0)
assert(options['heap-snapshots'] === undefined || ['true', 'false'].includes(options['heap-snapshots']))
const captureHeapSnapshots = options['heap-snapshots'] === 'true'
const label = options.label ?? `resource-cycle-${Date.now()}`
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const root = path.join(repo, '.tmp/test-artifacts')
const expectedDirectory = path.resolve(root, label)
assert.equal(path.dirname(expectedDirectory), root, 'run must be a direct child of the isolated fixture root')
assert(!existsSync(expectedDirectory), 'resource cycle requires a new private profile')
const run = await launch(label, options.source, options['dev-url'])
const launcher = run.app.process()
const checkpoints = [], transitions = []
const heapSnapshots = []
let cdp
let identity
let monacoModuleUrl
run.page.on('request', request => {
  const url = request.url()
  if (new URL(url).pathname.endsWith('/monaco-editor.js')) monacoModuleUrl = url
})

async function waitFor(predicate, arg) {
  const deadline = Date.now() + 30_000
  do {
    const value = await run.page.evaluate(predicate, arg)
    if (value) return value
    await run.page.waitForTimeout(50)
  } while (Date.now() < deadline)
  throw new Error(`Resource condition timed out: ${String(predicate).slice(0, 180)}`)
}

async function openSource(fixture) {
  await run.page.evaluate(async directory => {
    const store = (await import('/src/store/index.ts')).useWorkbenchStore
    store.getState().openWorkbenchSurface('files', { path: 'sample.ts', workspacePath: directory, editor: true })
  }, fixture.directory)
  await run.page.locator('.monaco-editor').first().waitFor({ state: 'visible', timeout: 30_000 })
  await waitFor(() => [...document.querySelectorAll('.monaco-editor .view-lines')].some(item => item.textContent.includes('entry0')))
  assert(monacoModuleUrl, 'observe the actual Vite Monaco module rather than importing another model registry')
  await run.page.evaluate(url => { window.__resourceMonacoModuleUrl = url }, monacoModuleUrl)
}

async function nativePages() {
  return run.app.evaluate(({ webContents }, url) => webContents.getAllWebContents().filter(item => item.getURL().startsWith(url)).map(item => ({ id: item.id, url: item.getURL(), title: item.getTitle() })), run.url)
}

async function waitNativeClosed(ids) {
  const deadline = Date.now() + 30_000
  do {
    const active = await run.app.evaluate(({ webContents }) => webContents.getAllWebContents().map(item => item.id))
    if (ids.every(id => !active.includes(id))) return
    await run.page.waitForTimeout(50)
  } while (Date.now() < deadline)
  throw new Error(`Closed native browser pages retained: ${ids.join(', ')}`)
}

async function readForms() {
  const forms = await run.app.evaluate(async ({ webContents }, url) => Promise.all(webContents.getAllWebContents().filter(item => item.getURL().startsWith(url)).map(async item => ({ id: item.id, url: item.getURL(), value: await item.executeJavaScript('document.querySelector("input")?.value') }))), run.url)
  return forms.sort((left, right) => left.id - right.id)
}

async function captureHeap(label) {
  const filename = `${label}.heapsnapshot`
  const target = path.join(run.directory, filename)
  const descriptor = openSync(target, 'wx')
  const digest = createHash('sha256')
  let bytes = 0, chunks = 0
  let writeFailure
  // Write each CDP chunk immediately. Neither the Renderer nor this driver
  // keeps a full snapshot string or parses the large object graph in memory.
  const receive = ({ chunk }) => {
    if (writeFailure) return
    try {
      const buffer = Buffer.from(chunk)
      let offset = 0
      while (offset < buffer.length) {
        const written = writeSync(descriptor, buffer, offset, buffer.length - offset)
        assert(written > 0, 'heap snapshot chunk write made no progress')
        offset += written
      }
      digest.update(buffer); bytes += buffer.length; chunks += 1
    } catch (error) { writeFailure = error }
  }
  cdp.on('HeapProfiler.addHeapSnapshotChunk', receive)
  try {
    await cdp.send('HeapProfiler.collectGarbage')
    await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false })
  } finally {
    cdp.off('HeapProfiler.addHeapSnapshotChunk', receive)
    closeSync(descriptor)
  }
  if (writeFailure) throw writeFailure
  assert(bytes > 0 && chunks > 0, 'heap snapshot stream must not be empty')
  const result = { label, filename, bytes, chunks, sha256: digest.digest('hex') }
  heapSnapshots.push(result)
  await writeFile(path.join(run.directory, 'heap-snapshots.json'), JSON.stringify(heapSnapshots, null, 2))
  console.log(JSON.stringify({ heapSnapshot: result }))
}

async function sample(label, forceGc = false) {
  // The shared diagnostic bootstrap records every IPC span. Keep that fixture
  // collector from masquerading as application retention across the cycles.
  await run.app.evaluate(() => globalThis.__fullAppProbe.reset())
  const natural = { heap: await cdp.send('Runtime.getHeapUsage'), dom: await cdp.send('Memory.getDOMCounters') }
  if (forceGc) await cdp.send('HeapProfiler.collectGarbage')
  const retained = forceGc ? { heap: await cdp.send('Runtime.getHeapUsage'), dom: await cdp.send('Memory.getDOMCounters') } : null
  const renderer = await run.page.evaluate(async () => {
    const store = (await import('/src/store/index.ts')).useWorkbenchStore.getState()
    const monaco = await import(window.__resourceMonacoModuleUrl)
    return { sessionId: store.currentSessionId, panels: store.workbenchPanel, file: store.filesWorksurface,
      browser: await window.workbench.browserWorkbenchGetState(), frames: document.querySelectorAll('iframe').length,
      monacoEditors: document.querySelectorAll('.monaco-editor').length,
      monacoModels: monaco.editor.getModels().map(model => ({ uri: model.uri.toString(), lines: model.getLineCount(), version: model.getVersionId() })),
      viewport: { width: window.innerWidth, height: window.innerHeight, deviceScale: window.devicePixelRatio, visibility: document.visibilityState, focused: document.hasFocus() },
      performanceEntries: { marks: performance.getEntriesByType('mark').length, measures: performance.getEntriesByType('measure').length, resources: performance.getEntriesByType('resource').length },
      historyPages: Object.keys(store.messagesBySession).length }
  })
  const host = await run.app.evaluate(({ app, webContents, BrowserWindow }) => ({
    pid: process.pid, memory: process.memoryUsage(), windows: BrowserWindow.getAllWindows().length,
    windowStates: BrowserWindow.getAllWindows().map(window => ({ id: window.id, visible: window.isVisible(), minimized: window.isMinimized(), focused: window.isFocused(), bounds: window.getBounds() })),
    contents: webContents.getAllWebContents().map(item => ({ id: item.id, type: item.getType(), url: item.getURL() })),
    beforeQuitListeners: app.listenerCount('before-quit'), metrics: app.getAppMetrics(),
  }))
  const result = { label, at: Date.now(), natural, retained, renderer, host }
  checkpoints.push(result)
  await writeFile(path.join(run.directory, 'checkpoints.json'), JSON.stringify(checkpoints, null, 2))
  return result
}

try {
  identity = await run.app.evaluate(({ app }) => ({ pid: process.pid, parentPid: process.ppid, profile: app.getPath('userData'), appPath: app.getAppPath(), versions: process.versions }))
  assert.equal(path.resolve(run.directory), expectedDirectory)
  assert.equal(path.resolve(identity.profile), path.join(expectedDirectory, 'profile'))
  assert.equal(path.resolve(identity.appPath), path.join(expectedDirectory, 'application'))
  assert(identity.pid === launcher.pid || identity.parentPid === launcher.pid, 'only a dedicated launched application is allowed')
  const fixture = await seedMixed(run)
  cdp = await run.page.context().newCDPSession(run.page)
  const initialHistory = await run.app.evaluate(async (_, sessions) => {
    await new Promise(resolve => setImmediate(resolve))
    const call = globalThis.__fullAppProbe.exported
    const storage = new (call('HbsHarnessStorage'))({ resolveDatabase: call('getDb') })
    return Promise.all(sessions.map(id => storage.load(id)))
  }, fixture.sessions)
  assert(initialHistory.every(item => item.messages.length === 512 && item.turns.length === 256))
  const historyHash = createHash('sha256').update(JSON.stringify(initialHistory)).digest('hex')
  await writeFile(path.join(run.directory, 'initial-history.json'), JSON.stringify(initialHistory))
  for (let index = 0; index < cycles; index++) {
    await run.app.evaluate(() => globalThis.__fullAppProbe.reset())
    const sessionId = fixture.sessions[index % fixture.sessions.length]
    const selected = await run.page.evaluate(async sessionId => (await import('/src/store/index.ts')).useWorkbenchStore.getState().switchSession(sessionId), sessionId)
    assert.equal(selected, 'activated', 'real persistent history must be loaded before cycling its surfaces')
    await waitFor(async sessionId => {
      const state = (await import('/src/store/index.ts')).useWorkbenchStore.getState()
      return state.currentSessionId === sessionId && state.messages.some(item => item.role === 'assistant' && item.content.includes('历史回答 255'))
    }, sessionId)
    await openSource(fixture)
    const browser = await run.page.evaluate(async ({ url, sessionId }) => {
      const state = (await import('/src/store/index.ts')).useWorkbenchStore.getState()
      state.openWorkbenchSurface('browser')
      const first = await window.workbench.browserWorkbenchCreateTab({ url: `${url}/resource-first`, sessionId })
      const second = await window.workbench.browserWorkbenchCreateTab({ url: `${url}/resource-second`, sessionId })
      const failure = [...first.tabs, ...second.tabs].find(tab => tab.lastError)
      if (failure) throw new Error(failure.lastError)
      return second
    }, { url: run.url, sessionId })
    assert.equal(browser.tabs.length, 2)
    await waitFor(async url => {
      const state = await window.workbench.browserWorkbenchGetState()
      return state.tabs.length === 2 && state.tabs.every(tab => !tab.loading && tab.url.startsWith(url) && tab.title === '本地混合面板测试' && !tab.lastError)
    }, run.url)
    const openedNative = await nativePages()
    assert.equal(openedNative.length, 2)
    // Put deterministic fixture form values into the actual native pages. This
    // checks page lifetime, not native keyboard or browser automation latency.
    await run.app.evaluate(async ({ webContents }, { url, cycle }) => {
      const pages = webContents.getAllWebContents().filter(item => item.getURL().startsWith(url))
      for (const item of pages) await item.executeJavaScript(`document.querySelector('input').value = ${JSON.stringify(`retained-${cycle}-${item.id}`)}`)
    }, { url: run.url, cycle: index + 1 })
    const formsBefore = await readForms()
    // Hide and restore without closing: native page contents must survive.
    await run.page.evaluate(async () => (await import('/src/store/index.ts')).useWorkbenchStore.getState().setWorkbenchPanelOpen(false))
    await run.page.waitForTimeout(100)
    await run.page.evaluate(async () => (await import('/src/store/index.ts')).useWorkbenchStore.getState().setWorkbenchPanelOpen(true))
    const afterShow = await run.page.evaluate(() => window.workbench.browserWorkbenchGetState())
    assert.deepEqual(afterShow.tabs.map(item => item.id), browser.tabs.map(item => item.id))
    assert.deepEqual(await readForms(), formsBefore)
    if (index === 0 || (index + 1) % 5 === 0) await sample(`opened-${index + 1}`)
    await run.page.evaluate(async () => {
      const browser = await window.workbench.browserWorkbenchGetState()
      for (const tab of browser.tabs) await window.workbench.browserWorkbenchClose({ tabId: tab.id })
      const state = (await import('/src/store/index.ts')).useWorkbenchStore.getState()
      for (const surface of ['browser', 'files']) state.closeWorkbenchSurface(surface)
      state.setWorkbenchPanelOpen(false)
    })
    await waitFor(async () => (await window.workbench.browserWorkbenchGetState()).tabs.length === 0)
    await waitNativeClosed(openedNative.map(item => item.id))
    await run.page.waitForTimeout(500)
    if (index === 0 || (index + 1) % 5 === 0) {
      const closed = await sample(`closed-${index + 1}`, true)
      assert.equal(closed.host.contents.filter(item => item.url.startsWith(run.url)).length, 0, 'closed local browser tabs must release native WebContents')
      assert.equal(closed.renderer.browser.tabs.length, 0)
      if (captureHeapSnapshots && (index + 1 === 5 || index + 1 === 30)) await captureHeap(`closed-${index + 1}`)
    }
    transitions.push({ cycle: index + 1, sessionId, openedTabs: browser.tabs.map(item => item.id), nativeIds: openedNative.map(item => item.id), formValuesPreserved: true, nativeDestroyed: true, closed: true })
    console.log(JSON.stringify({ cycle: index + 1, total: cycles }))
  }
  const finalHistory = await run.app.evaluate(async (_, sessions) => {
    await new Promise(resolve => setImmediate(resolve))
    const call = globalThis.__fullAppProbe.exported
    const storage = new (call('HbsHarnessStorage'))({ resolveDatabase: call('getDb') })
    return Promise.all(sessions.map(id => storage.load(id)))
  }, fixture.sessions)
  assert.deepEqual(finalHistory, initialHistory, 'read-only resource cycling must preserve all stored Core history')
  assert.equal(run.requests.length, 0, 'opening/switching/closing must not create Provider requests')
  assert.equal(run.errors.length, 0)
  const closed = checkpoints.filter(item => item.label.startsWith('closed-'))
  const report = { passed: true, source: path.resolve(options.source ?? repo), devUrl: run.devUrl, memoryTrendAssessment: 'Raw post-GC trend; passed means history, no-request, page-preservation and native-close assertions passed, not an all-day leak proof.', cycles, warmupCyclesForTrend: 5, identity, fixture, historyHash, transitions, checkpoints, heapSnapshots, requests: run.requests, errors: run.errors,
    closedCounters: closed.map(item => ({ label: item.label, heapUsed: item.retained.heap.usedSize, documents: item.retained.dom.documents,
      nodes: item.retained.dom.nodes, listeners: item.retained.dom.jsEventListeners, windows: item.host.windows,
      webContents: item.host.contents.length, beforeQuitListeners: item.host.beforeQuitListeners, monacoEditors: item.renderer.monacoEditors, monacoModels: item.renderer.monacoModels.length, iframes: item.renderer.frames })),
    scope: 'Actual development workbench: three persisted 256-turn histories, TypeScript Monaco editor, two local native browser tabs per cycle, hide/show and explicit close. Uses product Store actions and typed preload; does not set fake terminal/session activity. Post-GC snapshots occur only between cycles and are not latency samples. Compare trends after the first five cycles load all three history caches and lazy editor/browser modules; initial growth is not by itself a leak.',
    excluded: ['all-day usage', 'live delegated subagents', 'heavy remote websites', 'Office parsing resource trends', 'proof that all native/worker allocations are reclaimed', 'native keyboard latency; form values are deterministic native-page fixture setup'],
  }
  await writeFile(path.join(run.directory, 'results.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ passed: true, directory: run.directory, cycles, closedCounters: report.closedCounters }))
} catch (error) {
  await writeFile(path.join(run.directory, 'failure.json'), JSON.stringify({ error: String(error), stack: error.stack, transitions, checkpoints, errors: run.errors }, null, 2))
  await run.page.screenshot({ path: path.join(run.directory, 'failure.png') }).catch(() => {})
  throw error
} finally {
  await cdp?.detach().catch(() => {})
  await run.close()
  const stopped = [launcher.pid, identity?.pid].filter(Boolean).map(pid => {
    try { process.kill(pid, 0); return { pid, running: true } }
    catch (error) { if (error.code === 'ESRCH') return { pid, running: false }; throw error }
  })
  await writeFile(path.join(run.directory, 'closed-processes.json'), JSON.stringify(stopped, null, 2))
  assert(stopped.every(item => !item.running), 'all fixture-owned processes must exit')
}
