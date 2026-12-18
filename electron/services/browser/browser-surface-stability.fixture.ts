// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import { app, BrowserWindow, dialog, ipcMain, nativeImage, session, WebContentsView } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { X509Certificate } from 'node:crypto'
import assert from 'node:assert/strict'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { getExtensionWorkbenchDomain } from '../extensions/extension-workbench-domain'
import { registerBrowserWorkbenchHandlers } from '../../ipc/browser/browser-workbench-handler'
import { createHostPinnedAppLocation } from '../host/host-pinned-app-location'
import { getBrowserWorkbenchHost } from './browser-workbench-service'

const [root, project] = process.argv.slice(2), host = path.join(root, 'host')
app.setPath('userData', path.join(root, 'user-data'))
app.commandLine.appendSwitch('force-device-scale-factor', '1.5')
const report: Record<string, unknown> = {}, sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
let win: BrowserWindow, server: http.Server, secure: https.Server, stage = 'setup'
async function until(check: () => unknown | Promise<unknown>) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await sleep(25) }
  throw new Error(`${stage} timed out`)
}
async function run() {
  await app.whenReady()
  const tls = process.platform === 'win32' ? { pfx: await fs.readFile(path.join(host, 'loopback.pfx')), passphrase: '' }
    : { cert: await fs.readFile(path.join(host, 'loopback.crt')), key: await fs.readFile(path.join(host, 'loopback.key')) }
  secure = https.createServer(tls, (request, response) => {
    response.setHeader('content-type', 'text/html;charset=utf-8')
    if (request.url === '/nested') { response.end('<iframe src="/login" style="position:absolute;left:27px;top:18px;border:2px solid;padding:3px;width:420px;height:170px"></iframe>'); return }
    response.end(`<form><input autocomplete="username"><input type="password"><div class="btn_primary" style="cursor:pointer;display:grid;place-items:center;height:100px" onclick="this.parentElement.innerHTML='&lt;input autocomplete=one-time-code&gt;'">登录</div></form>`)
  })
  const { port: securePort } = await listenOnFetchLoopback(secure)
  const childOrigin = `https://127.0.0.1:${securePort}`
  const fingerprint = new X509Certificate(await fs.readFile(path.join(host, 'loopback.crt'))).fingerprint256
  session.fromPartition('persist:hbs-browser-workbench').setCertificateVerifyProc((request, done) => done(request.hostname === '127.0.0.1' && new X509Certificate(request.certificate.data).fingerprint256 === fingerprint ? 0 : -3))
  await getExtensionManager().installDirectory(path.join(project, 'build/plugins/browser'))
  let pageLoads = 0
  server = http.createServer((request, response) => {
    if (request.url === '/embedded-login') { response.end(`<iframe src="${childOrigin}" style="border:0;width:450px;height:200px"></iframe>`); return }
    if (request.url === '/nested-login') { response.end(`<iframe src="${childOrigin}/nested" style="position:absolute;left:72px;top:34px;border:4px solid;padding:6px;width:500px;height:240px"></iframe>`); return }
    if (request.url === '/page') pageLoads++
    response.setHeader('Content-Type', 'text/html;charset=utf-8')
    response.end('<!doctype html><title>Surface stability</title><style>body{margin:24px;font:18px/1.6 Arial;background:#fff;color:#17212b}p{max-width:460px}i{display:block;width:360px;height:60px;background:repeating-linear-gradient(90deg,#123 0 1px,#fff 1px 2px)}</style><h1>原生网页 · Native browser</h1><p id="selection">Selection sent to the extension.</p><p>检查菜单打开前后的字体、边缘和像素密度。</p><i></i><input placeholder="交互继续可用">')
  })
  const { port } = await listenOnFetchLoopback(server)
  const base = `http://127.0.0.1:${port}`
  const entry = path.join(host, 'index.html')
  win = new BrowserWindow({ show: false, width: 800, height: 780, webPreferences: { preload: path.join(host, 'preload.cjs'), contextIsolation: true, sandbox: true, backgroundThrottling: false } })
  win.setContentSize(800, 780)
  registerBrowserWorkbenchHandlers(() => win, createHostPinnedAppLocation({ packagedEntryPath: entry }))
  const lifetime = new AbortController(), scope = { installationId: 'fixture', bundledBrowser: true, sessionId: null, workspaceId: null, workspacePath: null, access: 'read-write' as const, resourceScope: 'workbench' as const, signal: lifetime.signal, assertCurrent: () => lifetime.signal.throwIfAborted() }
  const domain = getExtensionWorkbenchDomain('browserV1'), browser = getBrowserWorkbenchHost()
  ipcMain.handle('browser-fixture', (_event, request: unknown) => domain.request(scope, request))
  assert.ok(domain.subscribe)
  domain.subscribe(scope, event => { if (!win.isDestroyed()) win.webContents.send('browser-event', event) })
  await win.loadFile(entry)
  const js = (code: string) => win.webContents.executeJavaScript(code), click = (label: string) => js(`Array.from(document.querySelectorAll('button')).find(button=>(button.getAttribute('aria-label')||button.textContent)===${JSON.stringify(label)}).click()`)
  const shot = async (name: string) => { const image = await win.webContents.capturePage(); await fs.writeFile(path.join(root, name), image.toPNG({ scaleFactor: Math.max(...image.getScaleFactors()) })) }
  await until(() => js('Boolean(document.querySelector("[aria-label=网址]"))'))
  await browser.open({ url: `${base}/page` })
  const view = win.contentView.children.find(view => view instanceof WebContentsView && view.webContents.getURL().startsWith(base)) as WebContentsView
  await until(() => view.getVisible())
  const contents = view.webContents
  contents.setBackgroundThrottling(false)
  win.showInactive()
  // Showing the native frame can settle its non-client metrics and trigger a
  // renderer ResizeObserver. Measure the page after that layout reaches Main.
  await win.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
  await contents.capturePage()
  await browser.protectAutofillPage(browser.getState().activeTabId!)
  stage = 'page-modes'
  await click('网页操作')
  await until(() => !view.getVisible())
  assert.deepEqual(await js('Array.from(document.querySelectorAll("[data-web-pop=actions] [role^=menuitem]")).map(item=>item.textContent)'), ['浏览', '检查', '批注'])
  report.modeMenu = await js('(()=>{const menu=document.querySelector("[data-web-pop=actions] [role=menu]");return {width:menu.getBoundingClientRect().width,scrollWidth:menu.scrollWidth,clientWidth:menu.clientWidth}})()')
  await shot('page-modes.png')
  await click('网页操作')
  await until(() => view.getVisible())
  const initialZoom = contents.getZoomFactor(), initialBounds = view.getBounds()
  const visibility: boolean[] = [], setVisible = view.setVisible.bind(view)
  view.setVisible = visible => { if (visible !== view.getVisible()) visibility.push(visible); setVisible(visible) }
  stage = 'frames'
  const native = await contents.capturePage(), scale = Math.max(...native.getScaleFactors()), bytes = native.toPNG({ scaleFactor: scale })
  const fullWidth = bytes.readUInt32BE(16), legacyWidth = native.toPNG().readUInt32BE(16)
  report.nativePixels = { scale, fullWidth, legacyWidth }
  await fs.writeFile(path.join(root, 'page-native.png'), bytes)
  const viewport = await js('(()=>{const r=document.querySelector("[data-browser-viewport]").getBoundingClientRect();return{x:r.x,y:r.y,dpr:devicePixelRatio}})()') as { x: number; y: number; dpr: number }
  for (const label of ['历史记录', '下载', '扩展']) {
    await click(label); await until(() => !view.getVisible())
    assert.equal(await js('Boolean(document.querySelector("[data-browser-page-preview]")?.complete)'), true)
    await shot(`${label}.png`)
    if (label === '历史记录') {
      const composite = await win.webContents.capturePage(), area = { width: 400, height: 450 }
      const original = nativeImage.createFromBuffer(native.toJPEG(90)).crop({ x: 0, y: 0, ...area }).toBitmap(), displayed = composite.crop({ x: Math.round(initialBounds.x * viewport.dpr), y: Math.round(initialBounds.y * viewport.dpr), ...area }).toBitmap()
      assert.equal(original.length, displayed.length)
      let differences = 0, totalDelta = 0
      for (let i = 0; i < original.length; i++) { const delta = Math.abs(original[i] - displayed[i]); if (delta > 4) differences++; totalDelta += delta }
      report.pixelComparison = { differentChannels: differences, channels: original.length, meanDelta: totalDelta / original.length, viewport, initialBounds, initialZoom }
      assert.ok(totalDelta / original.length < 1, 'The decoded JPEG must be painted at its native pixel coordinates')
    }
  }
  const overlayFrames = await js('window.overlayFrames') as Array<{ active: boolean; decoded: boolean; width?: number }>
  assert.ok(overlayFrames.filter(frame => frame.active).every(frame => frame.decoded && frame.width === fullWidth))
  assert.deepEqual(visibility, [false], 'Switching menus must keep the prepared page in place')
  await click('管理扩展')
  const manageWidth = await js('document.querySelector("[aria-label=管理扩展][role=dialog]").getBoundingClientRect().width')
  await click('返回')
  const listWidth = await js('document.querySelector("[aria-label=扩展][role=dialog]").getBoundingClientRect().width')
  assert.equal(listWidth, manageWidth)
  await click('关闭'); await until(() => view.getVisible())
  assert.equal(contents.getZoomFactor(), initialZoom); assert.deepEqual(view.getBounds(), initialBounds); assert.equal(pageLoads, 1)
  report.presentation = { overlayFrames, visibility: [...visibility], listWidth, manageWidth, pageLoads, zoomUnchanged: true }
  stage = 'empty-and-changing-frames'
  const captureFrame = browser.capturePageFrame.bind(browser)
  try {
    browser.capturePageFrame = async () => null
    await click('更多'); await until(() => !view.getVisible())
    assert.equal(await js('Boolean(document.querySelector("[data-browser-page-preview]"))'), false)
    await click('更多'); await until(() => view.getVisible())
    let attempts = 0
    browser.capturePageFrame = async id => {
      if (++attempts === 1) throw new Error('browser_snapshot_page_changed')
      return captureFrame(id)
    }
    await click('更多'); await until(() => !view.getVisible())
    assert.equal(attempts, 2)
    assert.equal(await js('Boolean(document.querySelector("[data-browser-page-preview]")?.naturalWidth)'), true)
    await click('更多'); await until(() => view.getVisible())
  } finally { browser.capturePageFrame = captureFrame }
  stage = 'context-extension'
  const source = path.join(root, 'context-extension'); await fs.mkdir(source)
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Selection test', version: '1.0.0', permissions: ['contextMenus', 'storage'], background: { service_worker: 'background.js' }, options_page: 'options.html' }))
  await fs.writeFile(path.join(source, 'background.js'), "chrome.contextMenus.create({id:'selection',title:'处理选中文字',contexts:['selection']});chrome.contextMenus.onClicked.addListener((info,tab)=>chrome.storage.local.set({clicked:{text:info.selectionText,url:info.pageUrl,tabId:tab.id}}));")
  await fs.writeFile(path.join(source, 'options.html'), '<!doctype html><title>Options</title>')
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] }); dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  const picked = await browser.extensionsRequest({ action: 'pick', kind: 'folder' })
  const installed = await browser.extensionsRequest({ action: 'install', candidateIds: picked.candidates!.map(item => item.id) })
  const extension = installed.extensions.find(item => item.name === 'Selection test')!
  await sleep(150)
  const point = await contents.executeJavaScript(`(()=>{const p=document.getElementById('selection'),range=document.createRange();range.selectNodeContents(p);getSelection().removeAllRanges();getSelection().addRange(range);const r=p.getBoundingClientRect();return {x:r.x+20,y:r.y+10}})()`) as { x: number; y: number }
  contents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, x: Math.round(point.x * initialZoom), y: Math.round(point.y * initialZoom) })
  contents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, x: Math.round(point.x * initialZoom), y: Math.round(point.y * initialZoom) })
  await until(() => js('Array.from(document.querySelectorAll("[role=menuitem]")).some(button=>button.textContent==="处理选中文字")'))
  await until(() => !view.getVisible()); await shot('extension-selection-menu.png')
  await click('处理选中文字')
  const helper = new WebContentsView({ webPreferences: { session: contents.session, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  await helper.webContents.loadURL(`chrome-extension://${extension.id}/options.html`)
  const clicked = await until(() => helper.webContents.executeJavaScript('chrome.storage.local.get("clicked").then(value=>value.clicked)')) as { text: string; url: string; tabId: number }
  assert.equal(clicked.text, 'Selection sent to the extension.'); assert.equal(clicked.url, `${base}/page`); assert.equal(clicked.tabId, contents.id)
  helper.webContents.close(); report.extensionContext = clicked
  await until(() => view.getVisible()); await shot('page-after.png')
  stage = 'cross-origin-login'
  const tabId = browser.getState().activeTabId!
  {
    await browser.open({ tabId, url: base + '/embedded-login' })
    const child = await until(() => contents.mainFrame.frames.find(frame => frame.origin === childOrigin)) as Electron.WebFrameMain
    stage = 'child-focus'
    await until(() => child.executeJavaScript('Boolean(document.querySelector("input[type=password]"))'))
    contents.focus()
    await until(async () => {
      await child.executeJavaScript('(()=>{const field=document.querySelector("input[type=password]");field.blur();field.focus()})()')
      return browser.childFormOrigin(tabId) === childOrigin
    })
    const forms = await browser.userPageContent(tabId, { action: 'forms' }) as Array<{ id: string; origin: string; kind: string }>
    const form = forms.find(row => row.kind === 'account' && row.origin === childOrigin)
    assert.ok(form)
    const fill = { action: 'fill' as const, formId: form.id, kind: 'account' as const, values: { username: 'fixture', password: 'synthetic' } }
    await assert.rejects(() => browser.userPageContent(tabId, { ...fill, expectedOrigin: base }))
    await browser.userPageContent(tabId, { ...fill, expectedOrigin: childOrigin })
    const control = await child.executeJavaScript('document.querySelector(".btn_primary").getBoundingClientRect().toJSON()') as Electron.Rectangle
    const x = control.x + control.width / 2, y = control.y + control.height / 2
    let origin: string | undefined
    const stop = browser.subscribePrivateForms(({ capture }) => { if (capture.kind === 'account' && capture.values.username === 'fixture') origin = capture.origin })
    try {
      // Route the native click through Chromium's compositor into its cross-process child.
      const dbg = contents.debugger
      if (!dbg.isAttached()) dbg.attach()
      stage = 'child-compositor'
      const targetInfo = await until(async () => {
        const { targetInfos } = await dbg.sendCommand('Target.getTargets')
        return (targetInfos as Array<{ type: string; url: string; targetId: string }>).find(target => target.type === 'iframe' && target.url.startsWith(childOrigin))
      }) as { targetId: string }
      const { sessionId } = await dbg.sendCommand('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true })
      try {
        for (const type of ['mousePressed', 'mouseReleased']) await dbg.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId)
      } finally { await dbg.sendCommand('Target.detachFromTarget', { sessionId }) }
      stage = 'child-submission'
      await until(() => origin === childOrigin)
      await until(() => child.executeJavaScript('Boolean(document.querySelector("[autocomplete=one-time-code]"))'))
      assert.equal((await browser.userPageContent(tabId, { action: 'privacy' }) as { hasPasswordOrCardForm: boolean }).hasPasswordOrCardForm, false)
    } finally { stop() }
  }
  stage = 'nested-frame-anchor'
  await browser.open({ tabId, url: base + '/nested-login' })
  const inner = await until(() => contents.mainFrame.framesInSubtree.find(frame => frame.url === childOrigin + '/login')) as Electron.WebFrameMain
  await until(() => inner.executeJavaScript('Boolean(document.querySelector("[type=password]"))'))
  let anchor: Electron.Rectangle | undefined
  const unsubscribe = browser.subscribeFormUi(event => { if (event.type === 'autofill-anchor' && event.fieldName === 'password') anchor = event.rect })
  try {
    await until(async () => {
      await inner.executeJavaScript('(()=>{const field=document.querySelector("[type=password]");field.blur();field.focus()})()')
      return anchor
    })
    const scale = contents.getZoomFactor()
    const field = await inner.executeJavaScript('document.querySelector("[type=password]").getBoundingClientRect().toJSON()') as Electron.Rectangle
    // Chromium snaps border widths to device pixels at fractional zoom.
    const border = 'parseFloat(getComputedStyle(document.querySelector("iframe")).borderLeftWidth)'
    const borderWidths = Number(await inner.parent!.executeJavaScript(border)) + Number(await contents.executeJavaScript(border))
    assert.equal(anchor!.x, Math.round((Math.round(field.x) + 72 + 6 + 27 + 3 + borderWidths) * scale))
    assert.equal(anchor!.y, Math.round((Math.round(field.y) + 34 + 6 + 18 + 3 + borderWidths) * scale))
  } finally { unsubscribe() }
  report.ok = true
}
void run().catch(error => { report.ok = false; report.stage = stage; report.error = String(error); report.stack = error.stack }).finally(async () => { await fs.writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2)); win?.destroy(); server?.close(); secure?.close(); app.exit(report.ok ? 0 : 1) })
