// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { verifyCompanionAutomation } from './companion/companion-automation.fixture'
import { verifyBrowserSemantics } from './browser-semantics.fixture'
import { verifyBrowserTabLifecycle } from './browser-tab-lifecycle.fixture'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import { app, BrowserWindow, WebContentsView, nativeImage } from 'electron'
import type { BrowserWorkbenchActionRequest } from '@shared/browser/browserWorkbench'
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import { BrowserWorkbenchService } from './browser-workbench-service'
import { BrowserDebugger } from './browser-debugger'
import { TabTransport } from './browser-tab-bridge'
import { BrowserTabBridge } from './browser-automation-bridge'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { ensureBrowserControlPlugin } from './browser-control-plugin'
import { BrowserUserPreferencesStore } from './browser-user-preferences'
import { runBrowserProviderAcceptance } from './browser-provider-acceptance.fixture'
import { mkdirSync } from 'node:fs'

if (process.argv[4] === '--camera-check') app.commandLine.appendSwitch('use-fake-device-for-media-stream')
const directory = process.argv[2]
app.setPath('userData', path.join(directory, 'user-data'))
mkdirSync(path.join(directory, 'downloads'), { recursive: true })
app.setPath('downloads', path.join(directory, 'downloads'))
let win: BrowserWindow | null = null
let stage = 'start'
const server = http.createServer()
let nestedFrameUrl = ''
const frameServer = http.createServer((request, response) => response.end(request.url === '/nested' ? `<iframe src="${nestedFrameUrl}"></iframe>` : '<button onclick="this.textContent=\'Frame done\'">Frame action</button><input type="file" aria-label="Frame upload">'))
// Includes real DOM semantics, five Provider adapters, approvals and lifecycle races.
const timeout = setTimeout(() => { void finish(new Error('native browser bridge test timeout')) }, 120_000)
let finished = false
async function finish(error?: unknown) {
  if (finished) return
  finished = true
  clearTimeout(timeout)
  await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify({ ok: !error, stage, error: error instanceof Error ? error.stack : String(error ?? '') }))
  win?.destroy(); server.close(); frameServer.close(); app.exit(error ? 1 : 0)
}
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
function markStage(value: string) { stage = value; console.log(value) }
async function until<T>(check: () => T | Promise<T>): Promise<NonNullable<T>> {
  const end = Date.now() + 7000
  while (Date.now() < end) { const value = await check(); if (value) return value; await delay(25) }
  throw new Error(`condition timed out at ${stage}`)
}

async function run() {
  await app.whenReady()
  await fs.mkdir(path.join(directory, 'application-code'), { recursive: true })
  // The fixture's code and userData are siblings, as in an installed application.
  app.getAppPath = () => path.join(directory, 'application-code')
  assert.equal(await ensureBrowserControlPlugin(), false)
  markStage('ready')
  const frameAddress = await listenOnFetchLoopback(frameServer, '127.0.0.2')
  const frameUrl = `http://${frameAddress.address}:${frameAddress.port}`
  let completeSlowNavigation: (() => void) | undefined
  let inlinePdf: Buffer | undefined
  server.on('request', (request, response) => {
    if (request.url === '/recording') {
      response.setHeader('Content-Type', 'text/html')
      response.end(`<!doctype html><style>@keyframes change{to{background:blue}}button{border:0;width:320px;height:180px;background:red;animation:change .4s infinite alternate}</style>
        <button onclick="const c=new AudioContext();const s=c.createOscillator();s.connect(c.destination);s.start();s.stop(c.currentTime+0.6)">Tone</button>`)
      return
    }
    if (request.url === '/inline-document' && inlinePdf) {
      response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': inlinePdf.length })
      response.end(inlinePdf)
      return
    }
    if (request.url === '/slow-control-navigation') { completeSlowNavigation = () => response.end('<title>Late navigation</title>'); return }
    if (request.url === '/favicon.png') { response.setHeader('Content-Type', 'image/png'); response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')); return }
    if (request.url === '/navigation-test') { response.setHeader('Content-Type', 'text/html'); response.end('<title>Navigation test</title><link rel="icon" href="/favicon.png"><label>Search <input></label><a href="#section" onmousedown="window.pointerBeforeNavigation=Boolean(document.querySelector(\'[data-hbs-agent-pointer]\'))">Jump</a><a href="/navigated">Next page</a><div style="height:1200px"></div><h2 id="section">Section</h2>'); return }
    if (request.url === '/navigated') {
      response.setHeader('Content-Type', 'text/html;charset=utf-8')
      response.setHeader('Content-Security-Policy', "require-trusted-types-for 'script'")
      response.end('<title>Trusted Types page</title><label>Name<input id="name"></label><button id="save" onclick="document.querySelector(\'#result\').textContent=document.querySelector(\'#name\').value">Save</button><p id="result">Ready</p>')
      return
    }
    if (request.url === '/local-frame') { response.end('<button onclick="window.nestedClicks=(window.nestedClicks||0)+1;window.nestedTrusted=event.isTrusted;this.textContent=\'Nested done\'">Nested action</button><div style="height:900px"></div><button onclick="this.textContent=\'Offscreen done\'">Offscreen nested action</button>'); return }
    if (request.url === '/download') { response.setHeader('Content-Disposition', 'attachment; filename="example.txt"'); response.end('downloaded bytes'); return }
    if (request.url === '/slow-download') {
      const bytes = Buffer.alloc(512 * 1024, 'd')
      let position = Number(request.headers.range?.match(/bytes=(\d+)-/)?.[1] ?? 0)
      response.setHeader('Content-Disposition', 'attachment; filename="slow.txt"')
      response.setHeader('Accept-Ranges', 'bytes'); response.setHeader('ETag', '"fixture-v1"'); response.setHeader('Last-Modified', 'Fri, 18 Sep 2026 00:00:00 GMT')
      if (position) { response.statusCode = 206; response.setHeader('Content-Range', `bytes ${position}-${bytes.length - 1}/${bytes.length}`) }
      response.setHeader('Content-Length', bytes.length - position)
      const timer = setInterval(() => { const end = Math.min(position + 8192, bytes.length); response.write(bytes.subarray(position, end)); position = end; if (position === bytes.length) { clearInterval(timer); response.end() } }, 15)
      response.on('close', () => clearInterval(timer))
      return
    }
    if (request.url === '/popup') { response.end('<title>Popup</title><script>opener.postMessage("popup ready","*")</script><button onclick="window.close()">Close popup</button>'); return }
    if (request.url === '/post-popup') { let body = ''; request.on('data', (data) => { body += data }); request.on('end', () => response.end('<title>POST popup</title><p>' + body + '</p>')); return }
    response.setHeader('Content-Type', 'text/html;charset=utf-8')
    response.end(`<!doctype html><title>Owned page</title><label>Name <input id="name"></label><button id="save" onclick="window.trusted=event.isTrusted;document.querySelector('#result').textContent='Saved '+document.querySelector('#name').value">Save</button><p id="result">Ready</p><select aria-label="Choice"><option value="a">Alpha</option><option value="b">Beta</option></select><label>Enabled<input type="checkbox"></label><div id="shadow"></div><iframe src="${frameUrl}"></iframe><button onclick="window.promptResult=confirm('Your answer')">Prompt</button><input id="upload" type="file" multiple><button onclick="document.querySelector('#upload').click()">Choose files</button><a href="/download" download>Download file</a><button onclick="window.open('/popup')">Open popup</button><form action="/post-popup" method="post" target="_blank"><input name="sample" value="post-body"><button>Submit popup</button></form><div style="height:1700px">Tall page</div><script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<button>Shadow action</button>';document.querySelector('#shadow').shadowRoot.querySelector('button').onclick=function(){this.textContent='Shadow done'};window.addEventListener('message',event=>window.popupMessage=event.data)</script>`)
  })
  const { port } = await listenOnFetchLoopback(server)
  const url = `http://127.0.0.1:${port}`
  nestedFrameUrl = `${url}/local-frame`
  win = new BrowserWindow({ show: false, width: 1000, height: 760, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  markStage('window-created')
  const hostFile = path.join(directory, 'index.html')
  await fs.writeFile(hostFile, '<!doctype html><title>Test Host</title>')
  await win.loadFile(hostFile)
  markStage('host-loaded')
  let enabled = true
  let changed = () => {}
  const service = new BrowserWorkbenchService(() => win, { preferences: new BrowserUserPreferencesStore(path.join(directory, 'preferences.json')), isEnabled: () => enabled, subscribeEnabled: (listener) => { changed = listener; return () => {} } })
  const first = (await service.open({ url, bounds: { x: 0, y: 0, width: 980, height: 700 } })).activeTabId!
  markStage('first-tab-opened')
  const firstView = win.contentView.children[0] as WebContentsView
  const contents = firstView.webContents
  const second = (await service.createTab({ url: `${url}/other` })).activeTabId!
  markStage('second-tab-opened')
  const secondView = win.contentView.children[1] as WebContentsView
  if (process.argv[4] === '--tab-lifecycle') {
    markStage('repeated-tab-lifecycle')
    await verifyBrowserTabLifecycle(service, win, url, directory, first)
    return
  }
  let attaches = 0
  const attach = contents.debugger.attach.bind(contents.debugger)
  contents.debugger.attach = (version) => { attaches += 1; attach(version) }
  const act = async (input: Omit<BrowserWorkbenchActionRequest, 'tabId'>, tabId = first) => {
    const result = await service.performAction({ ...input, tabId, timeoutMs: input.timeoutMs ?? 8000 })
    assert.equal(result.ok, true, JSON.stringify({ input, result }))
    assert.equal(result.tabId, tabId)
    return result
  }
  markStage('uninstalled-manual-browser')
  assert.equal(contents.isDestroyed(), false)
  await assert.rejects(() => service.performAction({ tabId: first, action: 'snapshot' }), /browser_control_plugin_not_installed_or_enabled/)
  const installation = await getExtensionManager().installDirectory(process.argv[3])
  assert.equal(await ensureBrowserControlPlugin(), true)
  if (process.argv[4] === '--camera-check') {
    const { verifyCamera } = await import('./browser-recording.fixture')
    await verifyCamera(markStage)
    return
  }
  if (process.argv[4] === '--window-recording') {
    const { verifyWindowRecording } = await import('./browser-recording.fixture')
    await verifyWindowRecording(win, markStage)
    return
  }
  if (process.argv[4] === '--recording') {
    markStage('recording')
    await runBrowserProviderAcceptance(service, directory, url + '/recording', markStage)
    return
  }
  if (process.argv[4] === '--provider-acceptance') {
    stage = 'provider-acceptance'
    await runBrowserProviderAcceptance(service, directory, url)
    service.closeTab(first)
    service.closeTab(second)
    return
  }
  if (process.argv[4] === '--companion') {
    const companionWindow = new BrowserWindow({show:false,webPreferences:{partition:'companion-fixture',offscreen:true,sandbox:true,backgroundThrottling:false}})
    try {
      await companionWindow.loadURL(url)
      await verifyCompanionAutomation(companionWindow.webContents, directory, service, url, markStage)
    } finally { companionWindow.destroy() }
    return
  }
  if (process.argv[4] === '--pdf-preview') {
    markStage('pdf-preview')
    inlinePdf = await contents.printToPDF({})
    const pdfUrl = `${url}/inline-document`
    const pdfTab = await service.createSessionTab({ url: pdfUrl, sessionId: 'pdf-preview', workspaceId: 'pdf-workspace' })
    try {
      const pdfViewerUrl = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'
      const pdfView = win.contentView.children.find(view => view instanceof WebContentsView && view.webContents.getURL() === pdfUrl) as WebContentsView
      assert.ok(pdfView)
      await until(() => pdfView.webContents.mainFrame.frames.some(frame => frame.url === pdfViewerUrl && frame.frames.some(child => child.url === pdfUrl)))
      assert.equal((await act({ action: 'snapshot' }, pdfTab.id)).documentType, 'pdf')
      await until(async () => {
        const captured = await act({ action: 'screenshot' }, pdfTab.id)
        const pixels = nativeImage.createFromDataURL(captured.screenshotDataUrl!).toBitmap()
        let pageSamples = 0
        for (let offset = 0; offset + 3 < pixels.length; offset += 256) {
          if (pixels[offset] >= 240 && pixels[offset + 1] >= 240 && pixels[offset + 2] >= 240) pageSamples++
        }
        return pageSamples > pixels.length / 256 * 0.15
      })
      await assert.rejects(() => service.open({ tabId: pdfTab.id, url: pdfViewerUrl }))
      assert.equal(pdfView.webContents.getURL(), pdfUrl)
    } finally { service.closeTab(pdfTab.id) }
    return
  }
  if (process.argv[4] === '--surface-presentation') {
    markStage('background-input-presentation')
    await contents.executeJavaScript(`document.querySelector('iframe').src=${JSON.stringify(`${frameUrl}/nested`)}`)
    await act({ action: 'snapshot', locator: { frames: ['iframe', 'iframe'], selector: 'body' } })
    const frame = contents.mainFrame.frames[0].frames[0]
    const frames = ['iframe', 'iframe']
    const originalBounds = { x: 0, y: 0, width: 980, height: 700 }
    const changedBounds = { x: 27, y: 31, width: 840, height: 610 }
    const finalBounds = { x: 45, y: 55, width: 780, height: 560 }
    const windowsBefore = BrowserWindow.getAllWindows().length
    const surface = () => BrowserWindow.getAllWindows().find(window => window !== win && window.contentView.children.includes(firstView))
    const resetButton = () => frame.executeJavaScript(`window.surfaceClicks=0;window.surfaceTrusted=[];document.body.innerHTML='<button id="pending" disabled onclick="window.surfaceClicks++;window.surfaceTrusted.push(event.isTrusted)">Pending action</button>'`)
    for (const outcome of ['success', 'success-visible', 'cancel', 'timeout'] as const) {
      markStage(`background-input-${outcome}`)
      service.selectTab(second); service.setBounds(originalBounds)
      await resetButton()
      const cancel = new AbortController()
      const pending = service.performAction({ tabId: first, action: 'click', locator: { frames, selector: '#pending' }, timeoutMs: outcome === 'timeout' ? 1500 : 8000 }, cancel.signal)
      try {
        const backgroundWindow = await until(surface)
        if (process.platform === 'win32' || process.platform === 'darwin') {
          assert.equal(backgroundWindow.isFocusable(), false, 'The background input surface must not accept native window focus')
        }
        service.selectTab(first)
        assert.equal(win.contentView.children.includes(firstView), true, 'Selecting an actionable tab must immediately present its same native view')
        assert.equal(firstView.getVisible(), true)
        service.setBounds(changedBounds)
        assert.deepEqual(firstView.getBounds(), changedBounds)
        if (outcome !== 'timeout' && outcome !== 'success-visible') {
          service.selectTab(second)
          await until(surface)
          assert.equal(firstView.getVisible(), true, 'The input surface stays rendered when its tab returns to the background')
          service.setBounds(null)
          assert.equal(service.getState().visible, false)
          assert.equal(firstView.getVisible(), true)
          assert.equal(secondView.getVisible(), false)
          service.setBounds(finalBounds)
          service.selectTab(first)
          assert.equal(win.contentView.children.includes(firstView), true)
          assert.deepEqual(firstView.getBounds(), finalBounds)
          service.selectTab(second)
          await until(surface)
        }
        const succeeds = outcome === 'success' || outcome === 'success-visible'
        const staysVisible = outcome === 'timeout' || outcome === 'success-visible'
        if (succeeds) await frame.executeJavaScript('document.querySelector("button").disabled=false')
        if (outcome === 'cancel') cancel.abort(new Error('Cancel pending frame input'))
        const result = await pending
        assert.equal(result.ok, succeeds, JSON.stringify(result))
        if (outcome === 'timeout') assert.equal(result.reasonCode, 'browser_automation_timeout')
        if (succeeds) await until(() => frame.executeJavaScript('window.surfaceClicks === 1'))
        assert.deepEqual(await frame.executeJavaScript('({count:window.surfaceClicks,trusted:window.surfaceTrusted})'), succeeds ? { count: 1, trusted: [true] } : { count: 0, trusted: [] })
        assert.equal(service.getState().activeTabId, staysVisible ? first : second)
        assert.equal(win.contentView.children.includes(firstView), true)
        assert.equal(firstView.getVisible(), staysVisible)
        assert.deepEqual((staysVisible ? firstView : secondView).getBounds(), staysVisible ? changedBounds : finalBounds)
        assert.equal(BrowserWindow.getAllWindows().length, windowsBefore)
      } finally {
        cancel.abort(new Error('Frame presentation fixture settled'))
        await pending
      }
    }
    markStage('background-surface-turn-reuse')
    service.selectTab(second)
    let retained: BrowserWindow | undefined
    for (const callId of ['first', 'second']) {
      await resetButton()
      service.beginControl(first, { sessionId: 'surface', turnId: 'reuse', callId })
      const operation = service.performAction({ tabId: first, action: 'click', locator: { frames, selector: '#pending' }, timeoutMs: 8000 })
      const window = await until(surface)
      if (retained) assert.equal(window, retained)
      retained = window
      await frame.executeJavaScript('document.querySelector("button").disabled=false')
      assert.equal((await operation).ok, true)
      service.completeControl(first, callId)
      assert.equal(window.contentView.children.length, 0)
      assert.equal(win.contentView.children.includes(firstView), true)
      assert.equal(firstView.getVisible(), false)
    }
    service.finishTurn('surface', 'reuse')
    assert.equal(retained?.isDestroyed(), true)
    assert.equal(BrowserWindow.getAllWindows().length, windowsBefore)
    markStage('background-input-close-tab')
    service.selectTab(second)
    await resetButton()
    const closing = service.performAction({ tabId: first, action: 'click', locator: { frames, selector: '#pending' }, timeoutMs: 8000 })
    await until(surface)
    service.closeTab(first)
    assert.equal((await closing).ok, false)
    assert.equal(contents.isDestroyed(), true)
    assert.equal(service.getState().activeTabId, second)
    assert.equal(BrowserWindow.getAllWindows().length, windowsBefore)
    markStage('background-input-close-owner')
    const extra = (await service.createTab({ url })).activeTabId!
    const extraView = win.contentView.children.at(-1) as WebContentsView
    const extraContents = extraView.webContents
    await act({ action: 'snapshot', locator: { frames: ['iframe'], selector: 'body' } }, extra)
    await extraContents.mainFrame.frames[0].executeJavaScript('document.querySelector("button").disabled=true')
    service.selectTab(second)
    const ownerClosing = service.performAction({ tabId: extra, action: 'click', locator: { frames: ['iframe'], role: 'button', name: 'Frame action' }, timeoutMs: 8000 })
    await until(() => BrowserWindow.getAllWindows().some(window => window !== win && window.contentView.children.includes(extraView)))
    app.on('window-all-closed', () => {})
    win.destroy()
    assert.equal((await ownerClosing).ok, false)
    assert.equal(extraContents.isDestroyed(), true)
    assert.equal(BrowserWindow.getAllWindows().length, 0)
    return
  }
  markStage('scroll-feedback-and-locator-diagnostics')
  const selectedBeforeFeedback = service.getState().activeTabId!
  const feedbackTab = (await service.createTab({ url })).activeTabId!
  const feedbackContents = (win.contentView.children.at(-1) as WebContentsView).webContents
  try {
    await act({ action: 'snapshot' }, feedbackTab)
    markStage('rendered-semantics-and-action-feedback')
    await verifyBrowserSemantics(service, feedbackTab, feedbackContents)
    markStage('dynamic-content-dom-recovery')
    await feedbackContents.executeJavaScript(`document.body.innerHTML = '<h1>Downloads</h1><div id="platforms" class="flex"></div><button id="payment" aria-expanded="false">Payment methods</button><div id="answer"></div>'; setTimeout(() => { document.querySelector('#platforms').innerHTML = '<button id="windows">Windows</button>'; document.querySelector('#windows').onclick = () => { document.querySelector('#platforms').insertAdjacentHTML('beforeend', '<a href="/windows-installer.exe">64-bit installer</a>') } }, 30); document.querySelector('#payment').onclick = () => { document.querySelector('#payment').setAttribute('aria-expanded', 'true'); document.querySelector('#answer').textContent = 'Credit card and bank transfer' }; void 0`)
    await act({ action: 'wait', locator: { role: 'button', name: 'Windows' } }, feedbackTab)
    const platforms = await act({ action: 'snapshot' }, feedbackTab)
    assert.match(platforms.snapshot!, /Windows/)
    assert.doesNotMatch(platforms.snapshot!, /64-bit installer|Credit card and bank transfer/)
    await act({ action: 'click', locator: { role: 'button', name: 'Windows' } }, feedbackTab)
    const downloads = await act({ action: 'snapshot' }, feedbackTab)
    assert.match(downloads.snapshot!, /64-bit installer/)
    assert.match(downloads.snapshot!, /windows-installer\.exe/)
    await act({ action: 'click', locator: { role: 'button', name: 'Payment methods' } }, feedbackTab)
    assert.match((await act({ action: 'snapshot' }, feedbackTab)).snapshot!, /Credit card and bank transfer/)
    markStage('scroll-feedback-and-locator-diagnostics')
    await feedbackContents.executeJavaScript(`document.body.innerHTML = '<style>html{scroll-behavior:smooth}body{margin:0;height:3000px}</style><p>Scroll fixture</p>'`)
    const scrolled = await act({ action: 'scroll', scroll: { y: 400 } }, feedbackTab)
    assert.deepEqual(scrolled.scroll?.before, { x: 0, y: 0 })
    assert.ok(Math.abs(scrolled.scroll!.y - 400) < 1, 'A smooth stylesheet must reach the requested position within CSS-pixel rounding')
    assert.equal(scrolled.scroll?.moved, true)
    assert.equal(scrolled.scroll?.target?.kind, 'document')
    assert.equal(await feedbackContents.executeJavaScript('scrollY'), scrolled.scroll?.y)
    const end = await act({ action: 'scroll', scroll: { mode: 'to', y: 100_000 } }, feedbackTab)
    // Chromium may quantize a fractional layout extent to a device-pixel scroll offset.
    assert.ok(Math.abs(end.scroll!.y - end.scroll!.max!.y) < 1, JSON.stringify(end.scroll))
    const boundary = await act({ action: 'scroll', scroll: { y: 500 } }, feedbackTab)
    assert.equal(boundary.scroll?.moved, false, 'Dispatch success must not claim movement at a boundary')
    assert.deepEqual(boundary.scroll?.before, { x: boundary.scroll?.x, y: boundary.scroll?.y })

    await feedbackContents.executeJavaScript(`document.body.innerHTML = '<style>html,body{margin:0;height:100%;overflow:hidden}main{height:100%;overflow:auto;scroll-behavior:smooth}.tall{height:2400px}</style><main id="reader" tabindex="0"><div class="tall">Nested scroll</div></main>'`)
    const nested = await act({ action: 'scroll', scroll: { y: 350 } }, feedbackTab)
    assert.equal(nested.scroll?.target?.id, 'reader')
    assert.ok(Math.abs(nested.scroll!.y - 350) < 1, JSON.stringify(nested.scroll))
    assert.equal(nested.scroll?.moved, true)
    assert.equal(await feedbackContents.executeJavaScript('scrollY'), 0)
    assert.equal(await feedbackContents.executeJavaScript('document.querySelector("main").scrollTop'), nested.scroll?.y)
    await feedbackContents.executeJavaScript(`document.querySelector('main').insertAdjacentHTML('afterbegin', '<div id="other" style="height:100px;overflow:auto"><div style="height:700px;width:1500px">Other panel</div></div>')`)
    const outerBeforeExplicit = await feedbackContents.executeJavaScript('document.querySelector("main").scrollTop')
    const explicit = await act({ action: 'scroll', locator: { selector: '#other' }, scroll: { x: 75, y: 90 } }, feedbackTab)
    assert.equal(explicit.scroll?.target?.id, 'other')
    assert.ok(Math.abs(explicit.scroll!.x - 75) < 1, 'Chromium may align offsets to physical pixels')
    assert.ok(Math.abs(explicit.scroll!.y - 90) < 1)
    assert.deepEqual(await feedbackContents.executeJavaScript('({x:document.querySelector("#other").scrollLeft,y:document.querySelector("#other").scrollTop})'), { x: explicit.scroll?.x, y: explicit.scroll?.y })
    assert.equal(await feedbackContents.executeJavaScript('document.querySelector("main").scrollTop'), outerBeforeExplicit, 'An explicit panel must not scroll the outer reader')

    await feedbackContents.executeJavaScript(`document.body.innerHTML = ''; const frame = document.createElement('iframe'); frame.srcdoc = '<style>html{scroll-behavior:smooth}body{height:2000px}</style><p>Frame scroll</p>'; document.body.append(frame)`)
    await act({ action: 'wait', locator: { frames: ['iframe'], text: 'Frame scroll' } }, feedbackTab)
    const frameScroll = await act({ action: 'scroll', locator: { frames: ['iframe'], selector: 'body' }, scroll: { y: 120 } }, feedbackTab)
    assert.ok(Math.abs(frameScroll.scroll!.y - 120) < 1, JSON.stringify(frameScroll.scroll))
    assert.equal(frameScroll.scroll?.target?.kind, 'document')
    assert.ok(Math.abs(await feedbackContents.executeJavaScript('document.querySelector("iframe").contentWindow.scrollY') - 120) < 1)
    const frameCrop = await act({ action: 'screenshot', locator: { frames: ['iframe'], selector: 'body' } }, feedbackTab)
    const frameHeight = await feedbackContents.executeJavaScript('document.querySelector("iframe").clientHeight')
    assert.ok(Math.abs(nativeImage.createFromDataURL(frameCrop.screenshotDataUrl!).getSize().height - frameHeight) <= 1)

    await feedbackContents.executeJavaScript(`document.body.innerHTML = '<button onclick="window.feedbackClicks=(window.feedbackClicks||0)+1">真人语音朗读 支持多种语言</button><button hidden>真人语音朗读 隐藏说明</button><input role="combobox" aria-label="Search books">'`)
    const started = Date.now()
    const mismatch = await service.performAction({ tabId: feedbackTab, action: 'click', locator: { text: '真人语音朗读', exact: true } })
    assert.equal(mismatch.reasonCode, 'browser_action_target_unavailable')
    assert.equal(mismatch.outcome, 'not-started')
    assert.equal(mismatch.executed, false)
    assert.equal(mismatch.locatorDiagnostics?.candidateCount, 1)
    assert.match(JSON.stringify(mismatch.locatorDiagnostics), /真人语音朗读 支持多种语言/)
    assert.doesNotMatch(JSON.stringify(mismatch.locatorDiagnostics), /隐藏说明/)
    assert.ok(Date.now() - started < 5000, 'A proven exact-text mismatch should not wait for the default 30-second deadline')
    const absent = await service.performAction({ tabId: feedbackTab, action: 'click', locator: { text: 'Absent button', exact: false } })
    assert.equal(absent.reasonCode, 'browser_action_target_unavailable')
    assert.equal(absent.outcome, 'not-started')
    assert.doesNotMatch(absent.error!, /browser_automation_timeout/)
    assert.match(absent.error!, /Use wait/)
    assert.equal(await feedbackContents.executeJavaScript('window.feedbackClicks||0'), 0, 'Diagnostic candidates must never receive input')
    const roleMismatch = await service.performAction({ tabId: feedbackTab, action: 'type', locator: { role: 'textbox', name: 'Search books' }, text: 'do not type' })
    assert.match(JSON.stringify(roleMismatch.locatorDiagnostics), /combobox.*Search books/)
    assert.equal(await feedbackContents.executeJavaScript('document.querySelector("input").value'), '')
    await act({ action: 'click', locator: { text: '真人语音朗读 支持多种语言' } }, feedbackTab)
    assert.equal(await feedbackContents.executeJavaScript('window.feedbackClicks'), 1)
    await feedbackContents.executeJavaScript(`setTimeout(() => { const button = document.createElement('button'); button.textContent = '真人语音朗读'; document.body.append(button) }, 150)`)
    await act({ action: 'wait', locator: { text: '真人语音朗读' } }, feedbackTab)
    await act({ action: 'click', locator: { text: '真人语音朗读' } }, feedbackTab)
    await feedbackContents.executeJavaScript(`document.body.innerHTML = '<button>Loading complete soon</button>'; setTimeout(() => { const button = document.createElement('button'); button.textContent = 'Loading complete'; document.body.append(button) }, 150)`)
    await act({ action: 'click', locator: { text: 'Loading complete' }, timeoutMs: 8000 }, feedbackTab)
    const noRange = await act({ action: 'scroll', scroll: { y: 50 } }, feedbackTab)
    assert.equal(noRange.scroll?.moved, false)
    assert.equal(noRange.scroll?.max?.y, 0)
  } finally {
    service.closeTab(feedbackTab)
    service.selectTab(selectedBeforeFeedback)
  }
  markStage('visible-text-and-semantic-locators')
  await contents.executeJavaScript(`document.body.insertAdjacentHTML('afterbegin', '<div id="lookup-fixture"><span hidden>Search marker</span><button>Search marker</button><input role="combobox" aria-label="Fixture search"><input role="combobox" aria-label="Fixture search" hidden></div>')`)
  assert.equal((await act({ action: 'find_text', text: 'Search marker' })).foundText, true, 'A hidden first text match must not mask a visible later match')
  assert.equal((await act({ action: 'find_text', text: 'Absent marker', timeoutMs: 1000 })).foundText, false, 'A current-page lookup returns absence without waiting for future content')
  const wrongRole = await service.performAction({ tabId: first, action: 'type', locator: { role: 'textbox', name: 'Fixture search' }, text: 'wrong', timeoutMs: 150 })
  assert.equal(wrongRole.outcome, 'not-started')
  assert.equal(wrongRole.reasonCode, 'browser_action_target_unavailable')
  await contents.executeJavaScript('document.querySelector("#lookup-fixture input:last-child").hidden = false')
  const ambiguous = await service.performAction({ tabId: first, action: 'type', locator: { selector: '[aria-label="Fixture search"]' }, text: 'wrong', timeoutMs: 1000 })
  assert.equal(ambiguous.reasonCode, 'browser_action_target_ambiguous')
  assert.equal(await contents.executeJavaScript('document.querySelector("#lookup-fixture input").value'), '')
  await contents.executeJavaScript('document.querySelector("#lookup-fixture input:last-child").hidden = true')
  await act({ action: 'type', locator: { role: 'combobox', name: 'Fixture search' }, text: 'correct target' })
  assert.equal(await contents.executeJavaScript('document.querySelector("#lookup-fixture input").value'), 'correct target')
  await contents.executeJavaScript('document.querySelector("#lookup-fixture").insertAdjacentHTML("beforeend", "<h1>网页浏览器</h1>")')
  const wrongHeading = await service.performAction({ tabId: first, action: 'wait', locator: { role: 'heading', name: '浏览器' }, timeoutMs: 150 })
  assert.equal(wrongHeading.ok, false)
  assert.equal(wrongHeading.reasonCode, 'browser_action_target_unavailable')
  assert.match(wrongHeading.error!, /heading.*浏览器.*no input was dispatched/s)
  await act({ action: 'wait', locator: { role: 'heading', name: '网页浏览器' } })
  await act({ action: 'wait', locator: { role: 'heading', name: '浏览器', exact: false } })
  await contents.executeJavaScript('document.querySelector("#lookup-fixture").remove()')
  markStage('action-preconditions')
  for (const [input, reason] of [
    [{ action: 'handle_dialog', accept: true }, 'browser_dialog_not_found'],
    [{ action: 'upload', files: [] }, 'browser_file_chooser_not_found'],
    [{ action: 'type', locator: { selector: '#name' } }, 'browser_action_text_required'],
    [{ action: 'click', locator: { selector: '[' } }, 'browser_action_locator_failed'],
  ] as const) {
    const rejected = await service.performAction({ ...input, files: 'files' in input ? [] : undefined, tabId: first, timeoutMs: 300 })
    assert.equal(rejected.outcome, 'not-started', JSON.stringify(rejected))
    assert.equal(rejected.reasonCode, reason, JSON.stringify(rejected))
    assert.equal(rejected.executed, false)
  }
  markStage('background-tab-screenshot')
  const initialCapture = (await act({ action: 'screenshot' })).screenshotDataUrl!
  assert.ok(initialCapture.startsWith('data:image/jpeg;base64,'))
  assert.equal(nativeImage.createFromDataURL(initialCapture).isEmpty(), false)
  const windowsBeforeCapture = BrowserWindow.getAllWindows().length
  const originalCapture = contents.capturePage.bind(contents)
  let captureStarted = false
  let finishCapture!: (image: Electron.NativeImage) => void
  contents.capturePage = async () => { captureStarted = true; return await new Promise<Electron.NativeImage>((resolve) => { finishCapture = resolve }) }
  const interruptedCapture = service.performAction({ tabId: first, action: 'screenshot' })
  await until(() => captureStarted)
  await service.stopAutomation(first)
  assert.equal((await interruptedCapture).outcome, 'unknown')
  assert.equal(BrowserWindow.getAllWindows().length, windowsBeforeCapture)
  finishCapture(nativeImage.createFromDataURL(initialCapture))
  contents.capturePage = originalCapture
  markStage('background-tab-input')
  service.beginControl(first, { sessionId: 'cursor-probe', turnId: 'cursor-turn', callId: 'cursor-input' })
  await until(() => contents.executeJavaScript('Boolean(document.querySelector("[data-hbs-agent-pointer]"))'))
  assert.deepEqual(service.getState().tabs.find(tab => tab.id === first)?.pointer && { x: service.getState().tabs.find(tab => tab.id === first)!.pointer!.x, y: service.getState().tabs.find(tab => tab.id === first)!.pointer!.y }, { x: 24, y: 24 }, 'The control cursor exists before the first input')
  await fs.writeFile(path.join(directory, 'native-agent-cursor-before-input.png'), nativeImage.createFromDataURL((await act({ action: 'screenshot' })).screenshotDataUrl!).toPNG())
  await contents.executeJavaScript(`document.body.insertAdjacentHTML('beforeend', '<div id="swatch" style="position:fixed;left:0;top:0;width:96px;height:80px;background:lime"></div>')`)
  const swatch = await act({ action: 'screenshot', locator: { selector: '#swatch' } })
  const crop = nativeImage.createFromDataURL(swatch.screenshotDataUrl!)
  assert.deepEqual(crop.getSize(), { width: 96, height: 80 })
  assert.ok(crop.toBitmap().every((byte, index) => index % 4 !== 1 || byte > 220), 'The model crop excludes the control cursor and frame')
  assert.equal(await contents.executeJavaScript(`document.querySelector('[data-hbs-agent-pointer]').style.visibility`), '')
  await contents.executeJavaScript(`{
    const panel = document.querySelector('#swatch')
    panel.style.overflow = 'hidden'
    panel.innerHTML = '<div id="partial" style="height:180px"></div><div id="clipped" style="height:40px"></div>'
  }`)
  const partial = await act({ action: 'screenshot', locator: { selector: '#partial' } })
  assert.deepEqual(nativeImage.createFromDataURL(partial.screenshotDataUrl!).getSize(), crop.getSize())
  const clipped = await service.performAction({ action: 'screenshot', tabId: first, locator: { selector: '#clipped' } })
  assert.equal(clipped.reasonCode, 'browser_action_target_outside_viewport')
  assert.equal(clipped.screenshotDataUrl, undefined)
  await contents.executeJavaScript(`document.querySelector('#swatch').style.top='3000px';document.querySelector('#swatch').style.position='absolute'`)
  const outside = await service.performAction({ action: 'screenshot', tabId: first, locator: { selector: '#swatch' } })
  assert.equal(outside.reasonCode, 'browser_action_target_outside_viewport')
  assert.equal(outside.screenshotDataUrl, undefined)
  await contents.executeJavaScript(`document.querySelector('#swatch').remove()`)
  await act({ action: 'type', locator: { role: 'textbox', name: 'Name' }, text: 'Embedded' })
  await until(() => contents.executeJavaScript('Boolean(document.querySelector("[data-hbs-agent-pointer]"))'))
  const inputPointer = service.getState().tabs.find(tab => tab.id === first)?.pointer
  const inputBox = await contents.executeJavaScript('(()=>{const box=document.querySelector("#name").getBoundingClientRect();return{x:box.x+box.width/2,y:box.y+box.height/2}})()')
  assert.ok(inputPointer && Math.abs(inputPointer.x - inputBox.x) < 1 && Math.abs(inputPointer.y - inputBox.y) < 1, 'Semantic fill paints its observed input target')
  const actionAttachments = attaches
  const saved = await act({ action: 'click', locator: { role: 'button', name: 'Save' }, postSnapshot: { selector: '#result' } })
  assert.ok(saved.postSnapshot && 'content' in saved.postSnapshot)
  assert.equal(saved.postSnapshot.content.text, 'Saved Embedded')
  assert.match(saved.postSnapshot.snapshot, /Saved Embedded/)
  assert.equal(await contents.executeJavaScript('window.trusted'), true)
  assert.equal(await contents.executeJavaScript('document.querySelector("#result").textContent'), 'Saved Embedded')
  await until(() => contents.executeJavaScript('Boolean(document.querySelector("[data-hbs-agent-pointer]"))'))
  const pointer = service.getState().tabs.find(tab => tab.id === first)?.pointer
  const clicked = await contents.executeJavaScript('(()=>{const box=document.querySelector("#save").getBoundingClientRect();return{x:box.x+box.width/2,y:box.y+box.height/2}})()')
  assert.ok(pointer && pointer.action === 'click' && Math.abs(pointer.x - clicked.x) <= 1 && Math.abs(pointer.y - clicked.y) <= 1, 'Pointer hotspot must match the actual dispatched click')
  await delay(300)
  const cursorImage = (await act({ action: 'screenshot' })).screenshotDataUrl!
  await fs.writeFile(path.join(directory, 'native-agent-cursor.png'), nativeImage.createFromDataURL(cursorImage).toPNG())
  service.finishTurn('cursor-probe', 'cursor-turn')
  await until(() => contents.executeJavaScript('!document.querySelector("[data-hbs-agent-pointer]")'))
  assert.equal(await secondView.webContents.executeJavaScript('document.querySelector("#name").value'), '')
  assert.equal(service.getState().activeTabId, second)
  assert.equal(win.isVisible(), false)
  assert.equal(win.isFocused(), false, 'Background input must leave the hidden owner window unfocused')
  assert.equal(firstView.getVisible(), false)
  assert.equal(contents.getBackgroundThrottling(), true)
  stage = 'shadow-and-oopif'
  await act({ action: 'click', locator: { role: 'button', name: 'Shadow action' } })
  const frameClick = await act({ action: 'click', locator: { frames: ['iframe'], role: 'button', name: 'Frame action' }, postSnapshot: { frames: ['iframe'], selector: 'body' } })
  assert.ok(frameClick.postSnapshot && 'content' in frameClick.postSnapshot)
  assert.match(frameClick.postSnapshot.content.text, /Frame done/)
  assert.match((await act({ action: 'snapshot', locator: { frames: ['iframe'], selector: 'body' } })).snapshot!, /Frame done/)
  await act({ action: 'select', locator: { label: 'Choice' }, value: 'b' })
  await act({ action: 'checkbox', locator: { label: 'Enabled' }, checked: true })
  assert.equal(attaches, actionAttachments)
  stage = 'uploads-and-dialogs'
  const files = [{ name: 'example.txt', mimeType: 'text/plain', content: Buffer.from('uploaded bytes').toString('base64') }]
  await act({ action: 'upload', locator: { frames: ['iframe'], label: 'Frame upload' }, files })
  markStage('nested-frame')
  const windowsBeforeFrameInput = BrowserWindow.getAllWindows().length
  await contents.executeJavaScript(`document.querySelector('iframe').src=${JSON.stringify(`${frameUrl}/nested`)}`)
  const nestedBody = { frames: ['iframe', 'iframe'], selector: 'body' }
  await act({ action: 'snapshot', locator: nestedBody })
  assert.equal((await act({ action: 'find_text', locator: nestedBody, text: 'Nested action' })).foundText, true)
  assert.equal((await act({ action: 'find_text', locator: nestedBody, text: 'Choose files' })).foundText, false)
  await act({ action: 'click', locator: { frames: ['iframe', 'iframe'], role: 'button', name: 'Nested action' } })
  assert.match((await act({ action: 'snapshot', locator: { frames: ['iframe', 'iframe'], selector: 'body' } })).snapshot!, /Nested done/)
  assert.deepEqual(await contents.mainFrame.frames[0].frames[0].executeJavaScript('({count:window.nestedClicks,trusted:window.nestedTrusted})'), { count: 1, trusted: true })
  const nestedScroll = await act({ action: 'scroll', locator: nestedBody, scroll: { y: 120 } })
  assert.ok(Math.abs(nestedScroll.scroll!.y - 120) < 1)
  assert.equal(await contents.mainFrame.frames[0].frames[0].executeJavaScript('scrollY'), nestedScroll.scroll!.y)
  await act({ action: 'click', locator: { frames: ['iframe', 'iframe'], role: 'button', name: 'Offscreen nested action' } })
  assert.match((await act({ action: 'snapshot', locator: { frames: ['iframe', 'iframe'], selector: 'body' } })).snapshot!, /Offscreen done/)
  assert.equal(BrowserWindow.getAllWindows().length, windowsBeforeFrameInput)
  assert.equal(service.getState().activeTabId, second)
  assert.equal(firstView.getVisible(), false)
  assert.equal(win.isVisible(), false)
  assert.equal(win.isFocused(), false)
  await contents.executeJavaScript(`document.querySelector('iframe').src=${JSON.stringify(frameUrl)}`)
  await act({ action: 'upload', locator: { frames: ['iframe'], label: 'Frame upload' }, files })
  markStage('delayed-file-chooser')
  // The native event precedes Playwright's asynchronous DOM resolution. Keep
  // that real protocol reply pending so click/upload cannot win by scheduler luck.
  let chooserOpening = false, chooserResolveDelayed = false
  const chooserOpened = (_event: Electron.Event, method: string) => { if (method === 'Page.fileChooserOpened') chooserOpening = true }
  const nativeCommand = contents.debugger.sendCommand.bind(contents.debugger)
  contents.debugger.on('message', chooserOpened)
  contents.debugger.sendCommand = async (method, params, sessionId) => {
    if (chooserOpening && method === 'DOM.resolveNode' && !chooserResolveDelayed) {
      chooserResolveDelayed = true
      await delay(250)
    }
    return nativeCommand(method, params, sessionId)
  }
  try {
    const chosen = await act({ action: 'click', locator: { role: 'button', name: 'Choose files' } })
    assert.equal(chooserResolveDelayed, true)
    assert.equal(chosen.outcome, 'pending', 'Click must report the chooser even while Playwright is resolving its input')
    assert.equal(chosen.interaction?.fileChooser?.multiple, true)
    await act({ action: 'upload', files })
  } finally {
    contents.debugger.sendCommand = nativeCommand
    contents.debugger.off('message', chooserOpened)
  }
  assert.equal(await contents.executeJavaScript('document.querySelector("#upload").files[0].text()'), 'uploaded bytes')
  markStage('cancel-file-chooser-resolution')
  chooserOpening = false; chooserResolveDelayed = false
  let releaseChooser!: () => void
  const chooserGate = new Promise<void>(resolve => { releaseChooser = resolve })
  let finishLateResolution!: () => void
  const lateResolution = new Promise<void>(resolve => { finishLateResolution = resolve })
  contents.debugger.on('message', chooserOpened)
  contents.debugger.sendCommand = async (method, params, sessionId) => {
    if (chooserOpening && method === 'DOM.resolveNode' && !chooserResolveDelayed) {
      chooserResolveDelayed = true
      await chooserGate
      try { return await nativeCommand(method, params, sessionId) }
      finally { finishLateResolution() }
    }
    return nativeCommand(method, params, sessionId)
  }
  try {
    await act({ action: 'upload', locator: { selector: '#upload' }, files: [] })
    const opening = service.performAction({ tabId: first, action: 'click', locator: { role: 'button', name: 'Choose files' } })
    await until(() => chooserResolveDelayed)
    const queuedUpload = service.performAction({ tabId: first, action: 'upload', files })
    await service.stopAutomation(first)
    assert.equal((await opening).outcome, 'unknown', 'The click occurred, but the chooser did not finish resolving before stop')
    assert.equal((await queuedUpload).outcome, 'not-started')
    releaseChooser()
    await lateResolution
    const staleUpload = await service.performAction({ tabId: first, action: 'upload', files })
    assert.equal(staleUpload.reasonCode, 'browser_file_chooser_not_found', 'A late chooser cannot survive its closed bridge')
    assert.equal(staleUpload.outcome, 'not-started')
    assert.equal(await contents.executeJavaScript('document.querySelector("#upload").files.length'), 0)
  } finally {
    releaseChooser()
    contents.debugger.sendCommand = nativeCommand
    contents.debugger.off('message', chooserOpened)
  }
  await act({ action: 'upload', locator: { selector: '#upload' }, files })
  assert.equal(await contents.executeJavaScript('document.querySelector("#upload").files[0].text()'), 'uploaded bytes')
  markStage('dialog-open')
  const prompted = await act({ action: 'click', locator: { role: 'button', name: 'Prompt' }, postSnapshot: { selector: '#result' } })
  assert.equal(prompted.postSnapshot, undefined)
  assert.equal(prompted.interaction?.dialog?.message, 'Your answer')
  markStage('dialog-accept')
  await act({ action: 'handle_dialog', accept: true })
  assert.equal(await contents.executeJavaScript('window.promptResult'), true)
  await act({ action: 'click', locator: { role: 'button', name: 'Prompt' } })
  markStage('dialog-cancel')
  await service.stopAutomation(first)
  await until(() => contents.executeJavaScript('window.promptResult===false'))
  await act({ action: 'snapshot' })
  markStage('modal-interrupts-old-typing')
  // Keep the input attached while Chromium owns the modal. A background
  // input surface is removed when the typing operation returns pending.
  service.selectTab(first)
  await contents.executeJavaScript(`document.body.insertAdjacentHTML('afterbegin', ${JSON.stringify('<input id="modal-text" oninput="if(!window.typingPrompted){window.typingPrompted=true;confirm(\'Continue typing?\')}">')})`)
  const interruptedTyping = await act({ action: 'type', locator: { selector: '#modal-text' }, text: 'abc', replace: false })
  assert.equal(interruptedTyping.outcome, 'pending')
  assert.equal(interruptedTyping.interaction?.dialog?.message, 'Continue typing?')
  await act({ action: 'handle_dialog', accept: false })
  await delay(100)
  assert.equal(await contents.executeJavaScript('document.querySelector("#modal-text").value'), 'a', 'Handling a modal must not resume the preceding typing operation')
  service.selectTab(second)
  markStage('takeover-pending-navigation')
  const navigating = service.createSessionTab({ sessionId: 'slow-navigation', workspaceId: 'workspace', url: `${url}/slow-control-navigation` }, undefined,
    { sessionId: 'slow-navigation', turnId: 'turn', callId: 'open' }).then(() => 'completed', error => String(error))
  await until(() => completeSlowNavigation)
  const navigatingTab = service.getState().tabs.find(tab => tab.sessionId === 'slow-navigation')!
  await service.controlPage(navigatingTab.id, 'takeover')
  assert.match(await navigating, /browser_navigation_interrupted/)
  completeSlowNavigation!()
  await delay(100)
  const handedOff = service.getState().tabs.find(tab => tab.id === navigatingTab.id)!
  assert.equal(handedOff.control?.phase, 'human')
  assert.equal(handedOff.automation?.status, 'unknown')
  assert.notEqual(handedOff.title, 'Late navigation')
  service.closeTab(navigatingTab.id)
  stage = 'download-and-popup'
  await act({ action: 'click', locator: { role: 'link', name: 'Download file' } })
  const downloaded = await until(() => service.listDownloads(first).downloads.find((entry) => entry.state === 'completed'))
  assert.equal(await fs.readFile(downloaded.path!, 'utf8'), 'downloaded bytes')
  service.downloadUrl(first, `${url}/slow-download`)
  const slow = await until(() => service.listDownloads(first).downloads.find((entry) => entry.originalFileName === 'slow.txt'))
  assert.equal(service.controlDownload(slow.id, 'pause').paused, true)
  await delay(70)
  service.controlDownload(slow.id, 'resume')
  await until(() => service.listDownloads(first).downloads.find((entry) => entry.id === slow.id && entry.state === 'completed'))
  assert.equal((await fs.readFile(slow.path!)).length, 512 * 1024)
  service.downloadUrl(first, `${url}/slow-download`)
  const cancelled = await until(() => service.listDownloads(first).downloads.find((entry) => entry.originalFileName === 'slow.txt' && entry.id !== slow.id))
  service.controlDownload(cancelled.id, 'cancel')
  await until(() => service.listDownloads(first).downloads.some((entry) => entry.id === cancelled.id && entry.state === 'cancelled'))
  await act({ action: 'click', locator: { role: 'button', name: 'Open popup' } })
  const popup = await until(() => service.getState().tabs.find((tab) => tab.openerTabId === first && tab.title === 'Popup'))
  assert.equal(await contents.executeJavaScript('window.popupMessage'), 'popup ready')
  await act({ action: 'snapshot' }, popup.id)
  await service.performAction({ tabId: popup.id, action: 'click', locator: { role: 'button', name: 'Close popup' } })
  await until(() => !service.getState().tabs.some((tab) => tab.id === popup.id))
  await act({ action: 'click', locator: { role: 'button', name: 'Submit popup' } })
  const posted = await until(() => service.getState().tabs.find((tab) => tab.openerTabId === first && tab.title === 'POST popup'))
  assert.match((await act({ action: 'snapshot' }, posted.id)).snapshot!, /sample=post-body/)
  service.closeTab(posted.id)
  const beforeInspection = attaches
  stage = 'native-screenshot-and-inspector'
  const screenshot = await act({ action: 'screenshot' })
  assert.ok(!nativeImage.createFromDataURL(screenshot.screenshotDataUrl!).isEmpty())
  service.selectTab(first)
  // A visible native page permits full-page CDP capture; no foreground activation.
  win.showInactive()
  await service.setReviewMode(first, 'inspect')
  assert.equal(attaches, beforeInspection, 'idle Playwright connection and inspector must share the native attachment')
  const full = await service.captureUserScreenshot(first)
  assert.ok(nativeImage.createFromBuffer(full).getSize().height > 700)
  assert.equal(contents.debugger.isAttached(), true)
  await act({ action: 'type', locator: { label: 'Name' }, text: 'After inspection' })
  assert.equal(service.getReview(first).mode, 'browse')
  assert.equal(attaches, beforeInspection, 'releasing the inspector or screenshot must not detach Playwright')
  stage = 'observed-action-approval'
  const approvedInput = await service.performAction({ tabId: first, action: 'type', locator: { label: 'Name' }, text: 'After inspection' }, undefined, undefined, async observation => {
    assert.equal(observation.tabId, first)
    assert.equal(observation.element?.tag, 'input')
    assert.equal(observation.element?.inputType, 'text')
    assert.equal(Object.prototype.hasOwnProperty.call(observation.element, 'value'), false)
    assert.ok(Number.isInteger(observation.documentRevision))
  })
  assert.equal(approvedInput.ok, true, JSON.stringify(approvedInput))
  const changedTarget = await service.performAction({ tabId: first, action: 'click', locator: { selector: '#save' } }, undefined, undefined, async observation => {
    assert.equal(observation.element?.text, 'Save')
    await contents.executeJavaScript('document.querySelector("#save").textContent="Changed action"')
  })
  assert.equal(changedTarget.outcome, 'not-started', JSON.stringify(changedTarget))
  assert.equal(changedTarget.reasonCode, 'browser_action_target_changed')
  await contents.executeJavaScript('document.querySelector("#save").textContent="Save"')
  stage = 'takeover-during-approval'
  service.beginControl(first, { sessionId: 'approval-probe', turnId: 'approval-turn', callId: 'waiting-approval' })
  let approveLater!: () => void
  let approvalSignal: AbortSignal | undefined
  const approval = new Promise<void>(resolve => { approveLater = resolve })
  const pendingApproval = service.performAction({ tabId: first, action: 'type', locator: { label: 'Name' }, text: 'stale approval input' }, undefined, undefined, (_observation, signal) => { approvalSignal = signal; return approval })
  const waitingApprovalSignal = await until(() => approvalSignal)
  await service.controlPage(first, 'takeover')
  assert.equal((await pendingApproval).outcome, 'not-started')
  assert.equal(waitingApprovalSignal.aborted, true)
  approveLater()
  await delay(0)
  assert.equal(await contents.executeJavaScript('document.querySelector("#name").value'), 'After inspection', 'A late approval cannot act after user takeover')
  assert.equal(service.getState().tabs.find(tab => tab.id === first)?.control?.phase, 'human')
  await service.controlPage(first, 'resume')
  service.beginControl(first, { sessionId: 'approval-probe', turnId: 'approval-turn', callId: 'fresh-observation' }, true)
  await act({ action: 'snapshot' })
  service.completeControl(first, 'fresh-observation', true)
  stage = 'interrupt-and-reconnect'
  const pending = service.performAction({ tabId: first, action: 'click', locator: { text: 'Does not exist' }, timeoutMs: 0 })
  await delay(100)
  await service.stopAutomation(first)
  const interrupted = await pending
  assert.equal(interrupted.ok, false)
  assert.equal(interrupted.outcome, 'not-started', 'Cancelling a locator wait dispatches no input')
  stage = 'queued-cancellation'
  const waiting = service.performAction({ tabId: first, action: 'wait', waitMs: 60_000, timeoutMs: 0 })
  const controller = new AbortController()
  const queued = service.performAction({ tabId: first, action: 'type', locator: { label: 'Name' }, text: 'cancelled edit' }, controller.signal)
  controller.abort()
  assert.equal((await queued).outcome, 'not-started')
  await service.stopAutomation(first)
  assert.equal((await waiting).ok, false)
  await act({ action: 'click', locator: { role: 'button', name: 'Save' } })
  assert.equal(await contents.executeJavaScript('document.querySelector("#name").value'), 'After inspection')
  stage = 'navigation-interruption'
  await service.open({ tabId: first, url: `${url}/navigation-test` })
  await until(() => service.getState().tabs.find(tab => tab.id === first)?.faviconUrl)
  const favicon = service.getState().tabs.find(tab => tab.id === first)?.faviconUrl
  service.beginControl(first, { sessionId: 'navigation-probe', turnId: 'navigation-turn', callId: 'navigation-input' })
  await act({ action: 'click', locator: { role: 'link', name: 'Jump' } })
  assert.equal(contents.getURL(), `${url}/navigation-test#section`)
  assert.equal(await contents.executeJavaScript('window.pointerBeforeNavigation'), true, 'The native pointer is drawn before the click that navigates, not after its reply')
  assert.equal(service.getState().tabs.find(tab => tab.id === first)?.faviconUrl, favicon, 'Hash navigation retains the document favicon')
  assert.ok(service.getState().tabs.find(tab => tab.id === first)?.pointer, 'A same-document anchor keeps the actual viewport pointer visible')
  const navigated = await act({ action: 'click', locator: { role: 'link', name: 'Next page' }, postSnapshot: { selector: 'body' } })
  assert.deepEqual(navigated.postSnapshot, { reasonCode: 'browser_observation_failed' })
  assert.equal(contents.getURL(), `${url}/navigated`, 'A navigation caused by a dispatched click completes')
  await until(() => contents.executeJavaScript('Boolean(document.querySelector("[data-hbs-agent-pointer]"))'))
  assert.equal(service.getState().tabs.find(tab => tab.id === first)?.pointer?.action, 'move', 'The next document retains a resting cursor without replaying the click')
  service.completeControl(first, 'navigation-input')
  const presence: Array<{ at: number; visible: boolean; phase: string | undefined }> = []
  for (let index = 0; index < 5; index += 1) {
    await act({ action: 'snapshot' })
    await delay(400)
    const visible = await contents.executeJavaScript('Boolean(document.querySelector("[data-hbs-agent-pointer]"))')
    presence.push({ at: Date.now(), visible, phase: service.getState().tabs.find(tab => tab.id === first)?.control?.phase })
    assert.equal(visible, true, 'The cursor remains throughout waiting and repeated observations on a Trusted Types page')
  }
  await fs.writeFile(path.join(directory, 'cursor-continuity.json'), JSON.stringify(presence))
  await fs.writeFile(path.join(directory, 'native-agent-cursor-after-navigation.png'), nativeImage.createFromDataURL((await act({ action: 'screenshot' })).screenshotDataUrl!).toPNG())
  const missing = await service.performAction({ tabId: first, action: 'type', locator: { role: 'searchbox', name: 'Search' }, text: 'must not enter', timeoutMs: 100 })
  assert.equal(missing.reasonCode, 'browser_action_target_unavailable')
  assert.equal(missing.outcome, 'not-started')
  assert.match(missing.error!, /searchbox.*Search/)
  assert.equal(await contents.executeJavaScript('document.querySelector("#name").value'), '')
  await act({ action: 'type', locator: { role: 'textbox', name: 'Name' }, text: 'observed target' })
  await service.controlPage(first, 'pause')
  await until(() => contents.executeJavaScript('!document.querySelector("[data-hbs-agent-pointer]")'))
  await service.controlPage(first, 'resume')
  service.beginControl(first, { sessionId: 'navigation-probe', turnId: 'navigation-turn', callId: 'resumed-observation' }, true)
  await act({ action: 'snapshot' })
  service.completeControl(first, 'resumed-observation', true)
  await until(() => contents.executeJavaScript('Boolean(document.querySelector("[data-hbs-agent-pointer]"))'))
  const beforeNavigation = service.performAction({ tabId: first, action: 'click', locator: { text: 'Never' }, timeoutMs: 0 })
  const queuedBeforeNavigation = service.performAction({ tabId: first, action: 'type', locator: { label: 'Name' }, text: 'stale edit' })
  await delay(100)
  await service.open({ tabId: first, url: `${url}/navigated` })
  assert.equal((await beforeNavigation).outcome, 'not-started')
  assert.equal((await queuedBeforeNavigation).outcome, 'not-started')
  assert.equal(await contents.executeJavaScript('document.querySelector("#name").value'), '')
  await act({ action: 'snapshot' })
  stage = 'detach-and-timeout'
  contents.debugger.detach()
  await act({ action: 'snapshot' })
  const timedOut = await service.performAction({ tabId: first, action: 'wait', locator: { text: 'Never' }, timeoutMs: 50 })
  assert.equal(timedOut.reasonCode, 'browser_action_target_unavailable')
  const cancelWait = new AbortController()
  const timedWait = service.performAction({ tabId: first, action: 'wait', waitMs: 60_000, timeoutMs: 0 }, cancelWait.signal)
  await delay(30)
  cancelWait.abort()
  assert.equal((await timedWait).reasonCode, 'browser_automation_cancelled')
  await act({ action: 'snapshot' })
  stage = 'module-lifecycle'
  enabled = false; changed()
  assert.equal(contents.debugger.isAttached(), false)
  assert.equal(contents.isDestroyed(), false)
  await assert.rejects(() => service.performAction({ tabId: first, action: 'snapshot' }), /browser_module_disabled/)
  enabled = true; changed()
  await act({ action: 'snapshot' })
  await service.stopAutomation(first)
  stage = 'scope'
  // The private-form observer retains the existing Host attachment. A second owner cannot steal it.
  await assert.rejects(() => new BrowserDebugger(contents).acquire(), /browser_debugger_in_use/)
  const scopeWindow = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })
  const scopedContents = scopeWindow.webContents, debuggerOwner = new BrowserDebugger(scopedContents)
  const bridge = new BrowserTabBridge({ tabId: 'scope', assertCurrent: () => assert.equal(scopedContents.isDestroyed(), false), createTransport: (assertCurrent) => new TabTransport({ tabId: 'scope', contents: scopedContents, debugger: debuggerOwner, assertCurrent, validateNavigation: () => { throw new Error('test_navigation_denied') } }), stopInspection: async () => {}, publicUrl: () => scopedContents.getURL(), documentRevision: () => 0, keepAwake: () => () => {}, capture: async () => '', activity: () => {} })
  try {
    await scopedContents.loadURL(url)
    const page = await bridge.page()
    assert.equal(page.context().pages().length, 1)
    await assert.rejects(() => page.context().newPage(), /browser_cdp_browser_command_unavailable/)
    await assert.rejects(() => page.context().cookies(), /browser_cdp_browser_command_unavailable/)
    await assert.rejects(() => page.goto(`${url}/blocked`), /test_navigation_denied/)
  } finally { await bridge.close(); debuggerOwner.dispose(); scopeWindow.destroy() }
  if (process.argv[4] !== '--tab-bridge-core') {
    stage = 'provider-acceptance'
    await runBrowserProviderAcceptance(service, directory, url)
  }
  stage = 'plugin-lifecycle'
  // The UI reports "running" while the bridge is still attaching. Wait for
  // this locator to reach Chromium before disabling the plugin mid-action.
  const missingText = 'missing-during-plugin-disable'
  let locatorDispatched = false
  contents.debugger.sendCommand = (method, params, sessionId) => {
    const reply = nativeCommand(method, params, sessionId)
    if (method.startsWith('Runtime.') && JSON.stringify(params)?.includes(missingText)) locatorDispatched = true
    return reply
  }
  try {
    const interruptedByPlugin = service.performAction({ tabId: first, action: 'wait', locator: { text: missingText }, timeoutMs: 0 })
    await until(() => locatorDispatched)
    const activity = service.getState().tabs.find(tab => tab.id === first)?.automation
    assert.equal(activity?.action, 'wait')
    assert.equal(activity.status, 'running')
    await getExtensionManager().setEnabled(installation.id, false)
    assert.equal((await interruptedByPlugin).outcome, 'unknown')
  } finally {
    contents.debugger.sendCommand = nativeCommand
  }
  assert.equal(contents.isDestroyed(), false)
  await assert.rejects(() => service.performAction({ tabId: first, action: 'snapshot' }), /browser_control_plugin_not_installed_or_enabled/)
  await getExtensionManager().setEnabled(installation.id, true)
  await act({ action: 'snapshot' })
  await service.open({ tabId: first, url })
  await act({ action: 'click', locator: { role: 'button', name: 'Prompt' } })
  await getExtensionManager().setEnabled(installation.id, false)
  assert.equal(await contents.executeJavaScript('window.promptResult'), false)
  await getExtensionManager().setEnabled(installation.id, true)
  await act({ action: 'snapshot' })
  // Live tabs belong to the shared browser owner, not this stateless control package.
  assert.equal((await getExtensionManager().list()).extensions.find(entry => entry.id === installation.id)?.hasData, false)
  const uninstalled = await getExtensionManager().uninstall(installation.id)
  assert.equal(uninstalled.retained?.some(entry => entry.id === installation.id) ?? false, false)
  assert.ok((await getExtensionManager().uninstalledPackageIds()).includes(installation.packageId))
  assert.equal(contents.isDestroyed(), false)
  await service.open({ tabId: first, url })
  await assert.rejects(() => service.performAction({ tabId: first, action: 'snapshot' }), /browser_control_plugin_not_installed_or_enabled/)
  const reinstalled = await getExtensionManager().installDirectory(process.argv[3])
  assert.notEqual(reinstalled.id, installation.id)
  assert.equal(reinstalled.packageId, installation.packageId)
  assert.equal(reinstalled.enabled, true)
  await assert.rejects(() => getExtensionManager().setEnabled(installation.id, true), { code: 'not_found' })
  await act({ action: 'snapshot' })
  assert.equal(contents.isDestroyed(), false)
  stage = 'close'
  const closing = service.performAction({ tabId: first, action: 'click', locator: { text: 'Never' }, timeoutMs: 0 })
  await until(() => { const activity = service.getState().tabs.find(tab => tab.id === first)?.automation; return activity?.action === 'click' && activity.status === 'running' })
  service.closeTab(first)
  assert.equal((await closing).ok, false)
  assert.equal(secondView.webContents.isDestroyed(), false)
  service.closeTab(second)
}
// Report errors from native callbacks as fixture failures instead of waiting
// behind Electron's modal error window on the build machine.
process.on('uncaughtException', error => { void finish(error) })
process.on('unhandledRejection', error => { void finish(error) })
void run().then(() => finish(), finish)
