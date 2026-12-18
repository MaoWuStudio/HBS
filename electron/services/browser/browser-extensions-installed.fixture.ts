// SPDX-License-Identifier: MPL-2.0
import { app, BrowserWindow, dialog, session, WebContentsView } from 'electron'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { BrowserWorkbenchService } from './browser-workbench-service'

const root = process.argv[2], originalLocal = process.env.LOCALAPPDATA!
app.setPath('userData', path.join(root, 'user-data')); app.setPath('sessionData', path.join(root, 'user-data'))
app.commandLine.appendSwitch('host-resolver-rules', 'MAP doubleclick.net 127.0.0.1')
const ids = { tampermonkey: 'dhdgffkkebhmkfjojejmpbldmpobfkfo', ublock: 'cimighlppcgcoapaliogpjjdehbnofhn', fetchv: 'ihibohcfelkaekclengnnbabckojcmnf', downloader: 'elicpjhcidhpjomhibiffojpinpmmpil' }
const report: Record<string, unknown> = { versions: process.versions }, logs: unknown[] = []
let stage = 'setup', server: http.Server, win: BrowserWindow
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function mark(value: string) { stage = value; report.stage = value; await fs.writeFile(path.join(root, 'report.json'), JSON.stringify({ ...report, logs }, null, 2)) }
async function until<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> { const end = Date.now() + 18000; while (Date.now() < end) { const value = await read(); if (value) return value as NonNullable<T>; await delay(80) }; throw new Error(`${stage}: ${label}`) }
async function run() {
  const local = path.join(root, 'browser-imports')
  for (const [name, id] of Object.entries(ids)) {
    const browserRoot = ['ublock', 'fetchv'].includes(name) ? 'Microsoft/Edge/User Data' : 'Google/Chrome/User Data'
    const source = path.join(originalLocal, browserRoot, 'Default/Extensions', id), versions = (await fs.readdir(source)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    await fs.cp(path.join(source, versions[0]), path.join(local, browserRoot, 'Default/Extensions', id, versions[0]), { recursive: true })
  }
  process.env.LOCALAPPDATA = local
  await app.whenReady()
  const video = await fs.readFile(path.join(root, 'sample.mp4')), videoHash = createHash('sha256').update(video).digest('hex')
  let ads = 0, port = 0
  const script = `// ==UserScript==\n// @name HBS actual userscript acceptance\n// @namespace hbs-acceptance\n// @version 1.0\n// @match http://127.0.0.1/*\n// @grant GM_setValue\n// @grant GM_getValue\n// @grant GM_xmlhttpRequest\n// @run-at document-start\n// ==/UserScript==\nconst put=(key,value)=>{const apply=()=>document.documentElement.dataset[key]=String(value);if(document.documentElement)apply();else document.addEventListener('DOMContentLoaded',apply,{once:true})};GM_setValue('acceptance','stored');put('tampermonkey',GM_getValue('acceptance'));GM_xmlhttpRequest({method:'GET',url:location.origin+'/ping',onload:r=>put('tmNetwork',r.responseText)});`
  server = http.createServer((req, res) => {
    if (req.url?.startsWith('/ad.js')) { ads++; res.setHeader('Content-Type', 'application/javascript'); res.end('window.testAdLoaded=true'); return }
    if (req.url === '/ping') { res.end('gm-request-ok'); return }
    if (req.url === '/acceptance.user.js') { res.setHeader('Content-Type', 'application/javascript'); res.end(script); return }
    if (req.url?.startsWith('/sample.mp4')) { const range = /bytes=(\d+)-(\d*)/u.exec(req.headers.range ?? ''), start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), video.length - 1) : video.length - 1; res.setHeader('Content-Type', 'video/mp4'); res.setHeader('Accept-Ranges', 'bytes'); res.setHeader('Content-Length', end - start + 1); if (range) { res.statusCode = 206; res.setHeader('Content-Range', `bytes ${start}-${end}/${video.length}`) }; res.end(video.subarray(start, end + 1)); return }
    res.setHeader('Content-Type', 'text/html'); res.end(`<!doctype html><title>HBS extension acceptance video</title><h1>Extension acceptance</h1><a href="/acceptance.user.js">Install user script</a><video width="320" height="240" controls autoplay muted src="/sample.mp4?test=${Date.now()}"></video><script src="http://doubleclick.net:${port}/ad.js?${Date.now()}"></script>`)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); port = (server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`
  win = new BrowserWindow({ show: false, width: 1000, height: 760, webPreferences: { sandbox: true } })
  const browser = new BrowserWorkbenchService(() => win, { isEnabled: () => true, extensionPreload: path.join(root, 'host/browser-extension-preload.js') })
  browser.setUserPreferences({ downloadDirectory: path.join(root, 'downloads'), allowedOrigins: [base, `http://doubleclick.net:${port}`] })
  dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: true })
  const browserSession = session.fromPartition('persist:hbs-browser-workbench')
  browserSession.serviceWorkers.on('console-message', (_event, details) => logs.push(details))
  app.on('web-contents-created', (_event, contents) => contents.on('console-message', (_event, level, message, line, source) => logs.push({ level, message, line, source, url: contents.getURL() })))
  await browser.createTab({ url: base + '/before', bounds: { x: 0, y: 30, width: 1000, height: 700 } })
  await mark('import')
  const found = await browser.extensionsRequest({ action: 'discover' }); assert.equal(found.candidates?.length, 4)
  const installed = await browser.extensionsRequest({ action: 'install', candidateIds: found.candidates!.map(item => item.id) }); assert.equal(installed.extensions.length, 4)
  report.extensions = installed.extensions.map(({ id, name, version, error }) => ({ id, name, version, error }))
  const contentsFor = (tabId: string) => { const url = browser.getState().tabs.find(tab => tab.id === tabId)?.url; return (win.contentView.children.find(view => view instanceof WebContentsView && view.webContents.getURL() === url) as WebContentsView).webContents }
  const open = async (url: string) => { const tabId = (await browser.createTab({ url })).activeTabId!; return { tabId, contents: contentsFor(tabId) } }
  await mark('tampermonkey-save')
  await browser.extensionsRequest({ action: 'options', id: ids.tampermonkey })
  const dashboard = contentsFor(browser.getState().activeTabId!)
  await until(() => dashboard.executeJavaScript('typeof window.sendMessage === "function"'), 'Tampermonkey dashboard not ready')
  report.saveScript = await dashboard.executeJavaScript(`new Promise(resolve=>window.sendMessage({method:'saveScript',uuid:'new',code:${JSON.stringify(script)},new_script:true,force:true,reload:false},resolve))`)
  await until(() => dashboard.executeJavaScript('chrome.userScripts.getScripts().then(scripts=>scripts.length>0)'), 'Tampermonkey did not register its runners')
  await mark('tampermonkey-execute')
  let page = await open(base + '/scripts')
  report.userscript = await until(async () => { const value = await page.contents.executeJavaScript('({...document.documentElement.dataset})'); return value.tampermonkey && value.tmNetwork ? value : null }, 'Tampermonkey script or GM request did not run')
  assert.deepEqual(report.userscript, { tampermonkey: 'stored', tmNetwork: 'gm-request-ok' })
  await mark('ublock-filter')
  await browser.extensionsRequest({ action: 'configure', id: ids.ublock, enabled: false }); ads = 0
  await browser.open({ tabId: page.tabId, url: base + '/ads-unblocked' }); await until(() => ads > 0, 'baseline ad request not received')
  const baselineAds = ads
  await browser.extensionsRequest({ action: 'configure', id: ids.ublock, enabled: true })
  const ublockPage = await open(`chrome-extension://${ids.ublock}/dashboard.html`)
  const rules = await until(() => ublockPage.contents.executeJavaScript('chrome.declarativeNetRequest.getEnabledRulesets().then(value=>value.length?value:null)'), 'uBlock rules not enabled')
  ads = 0; await browser.open({ tabId: page.tabId, url: base + '/ads-blocked' }); await delay(300); assert.equal(ads, 0)
  report.adBlocking = { baselineAds, blockedAds: ads, rules }
  const popup = async (id: string) => { browser.selectTab(page.tabId); await browser.extensionsRequest({ action: 'activate', id, anchor: { x: 940, y: 5, width: 26, height: 26 } }); return until(() => BrowserWindow.getAllWindows().find(window => window !== win && window.webContents.getURL().startsWith(`chrome-extension://${id}/`)), 'extension popup missing') }
  for (const id of [ids.downloader, ids.fetchv]) {
    await mark(`download-${id}`)
    await browser.open({ tabId: page.tabId, url: base + `/video-${id}` })
    await until(() => page.contents.executeJavaScript('document.querySelector("video").readyState>=2'), 'fixture video not loaded')
    const currentVideo = await page.contents.executeJavaScript('document.querySelector("video").currentSrc')
    const panel = await popup(id)
    await delay(500)
    report[`popup-${id}`] = await panel.webContents.executeJavaScript('({text:document.body.innerText,buttons:[...document.querySelectorAll("button,a,[role=button]")].map(e=>({text:e.textContent,id:e.id,cls:e.className}))})')
    if (id === ids.fetchv) {
      const resources = await panel.webContents.executeJavaScript(`chrome.storage.local.get('storage${page.contents.id}').then(value=>Object.values(value['storage${page.contents.id}']||{}).map(item=>item.url))`) as string[]
      assert.ok(resources.length > 0 && resources.every(url => url === currentVideo), 'FetchV retained media from a previous page')
      report.fetchvCurrentPageOnly = true
    }
    await fs.writeFile(path.join(root, `${id}.png`), (await panel.webContents.capturePage()).toPNG())
    await mark(`click-download-${id}`)
    if (id === ids.downloader) {
      // The extension's actual button requests saveAs; choose the fixture path
      // through the native DownloadItem so no OS save dialog blocks automation.
      browserSession.prependOnceListener('will-download', (_event, item) => { const native = item.setSaveDialogOptions.bind(item); item.setSaveDialogOptions = () => { item.setSavePath(path.join(root, 'downloads', 'video-professional.mp4')); void native } })
      await panel.webContents.executeJavaScript("(()=>{const button=[...document.querySelectorAll('.clDownloadButton')].find(e=>/Download|下载/.test(e.textContent));if(!button)throw new Error('Download button absent');button.click()})()")
    } else {
      browser.setUserPreferences({ allowedOrigins: [] })
      win.showInactive()
      await panel.webContents.executeJavaScript("(()=>{const button=document.querySelector('.btn-download');if(!button)throw new Error('Download button absent');button.click()})()")
      const isFetchvVideoDownloaderUrl = (candidate?: string | null) => {
        if (!candidate) return false
        try {
          const parsed = new URL(candidate)
          return (parsed.hostname === 'fetchv.net' || parsed.hostname.endsWith('.fetchv.net')) && parsed.href.includes('videodownloader')
        } catch { return false }
      }
      await until(() => browser.getState().tabs.find(tab => isFetchvVideoDownloaderUrl(tab.url)), 'FetchV task page did not open')
      const taskView = await until(() => win.contentView.children.find(view => view instanceof WebContentsView && isFetchvVideoDownloaderUrl(view.webContents.getURL())) as WebContentsView | undefined, 'FetchV task navigation did not commit')
      const taskContents = taskView.webContents
      report.fetchvNativeIds = { task: taskContents.id, video: page.contents.id }
      // The hosted task can keep unrelated frames and resources loading
      // while the main document and extension are ready for interaction.
      await until(() => taskContents.executeJavaScript("document.readyState !== 'loading' && Boolean(document.body)"), 'FetchV task document did not load')
      report.fetchvTask = await taskContents.executeJavaScript('({url:location.href,text:document.body.innerText,buttons:[...document.querySelectorAll("button,a,[role=button]")].map(e=>({text:e.textContent,id:e.id,cls:e.className}))})')
      const inspector = new WebContentsView({ webPreferences: { session: browserSession, sandbox: true, contextIsolation: true, nodeIntegration: false } })
      await inspector.webContents.loadURL(`chrome-extension://${ids.fetchv}/hbs-extension-management.html`)
      report.fetchvRules = await until(() => inspector.webContents.executeJavaScript('chrome.declarativeNetRequest.getSessionRules().then(rules=>rules.length?rules:null)'), 'FetchV header rule was not registered')
      inspector.webContents.close()
      await mark('fetchv-task-ready')
      await taskContents.executeJavaScript("window.findFetchVSave=()=>{const find=root=>{for(const button of root.querySelectorAll('button[selector=save]'))if(!button.disabled&&button.getClientRects().length)return button;for(const node of root.querySelectorAll('*'))if(node.shadowRoot){const found=find(node.shadowRoot);if(found)return found}return null};return find(document)};undefined")
      await until(async () => {
        report.fetchvProgress = await taskContents.executeJavaScript("({text:document.body.innerText.slice(-5000),save:[...document.querySelectorAll('button[selector=save]')].map(e=>({disabled:e.disabled,rect:e.getBoundingClientRect().toJSON(),parent:e.parentElement.outerHTML.slice(0,600)})),frames:[...document.querySelectorAll('iframe')].map(e=>e.src),shadow:[...document.querySelectorAll('*')].filter(e=>e.shadowRoot).map(e=>e.tagName)})")
        return taskContents.executeJavaScript('Boolean(window.findFetchVSave())')
      }, 'FetchV save button not ready')
      await taskContents.executeJavaScript('window.findFetchVSave().click()', true)
    }
    const download = await until(async () => (await browser.libraryRequest({ action: 'list' })).downloads.find(item => item.state === 'completed' && item.safeFileName.endsWith('.mp4') && !(report.downloadPaths as string[] | undefined)?.includes(item.path!)), 'video download did not finish')
    assert.equal(createHash('sha256').update(await fs.readFile(download.path!)).digest('hex'), videoHash)
    report.downloadPaths = [...(report.downloadPaths as string[] | undefined ?? []), download.path!]
    report[`download-${id}`] = { name: download.safeFileName, bytes: download.receivedBytes, sha256: videoHash }
    await browser.extensionsRequest({ action: 'close-popup' })
  }
  report.ok = true
  report.fetchvWorkflow = { website: 'https://fetchv.net', saveButton: true, nativeDownload: true, fileHashVerified: true }
  delete report.fetchvTask; delete report.fetchvProgress
}
run().catch(error => { report.ok = false; report.error = String(error); report.stack = error.stack; report.stage = stage }).finally(async () => { report.logs = logs; await fs.writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2)); server?.close(); app.exit(report.ok ? 0 : 1) })
