// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import { app, BrowserWindow, dialog, session, WebContentsView } from 'electron'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import { zipSync } from 'fflate'
import { BrowserWorkbenchService } from './browser-workbench-service'
import { verifyExtensionTabBridge } from './browser-extension-tabs.fixture'

const root = process.argv[2]
const restoring = process.argv.includes('--restore')
app.setPath('userData', path.join(root, 'user-data'))
app.setPath('sessionData', path.join(root, 'user-data'))
app.commandLine.appendSwitch('host-resolver-rules', 'MAP scripts.example.test 127.0.0.1')
const report: Record<string, unknown> = { stages: [] }, logs: unknown[] = []
let stage = 'setup', server: http.Server, win: BrowserWindow
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> { const end = Date.now() + 12000; while (Date.now() < end) { const value = await read(); if (value) return value as NonNullable<T>; await delay(50) }; throw new Error(`${stage}: ${label}`) }
async function verifyStartup(browser: BrowserWorkbenchService) {
  const name = 'Extension lifecycle'
  if (!restoring) {
    const source = path.join(root, 'startup-extension')
    await fs.mkdir(source)
    await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, name, version: '1',
      permissions: ['storage'], background: { service_worker: 'startup.js' }, options_page: 'lifecycle.html' }))
    await fs.writeFile(path.join(source, 'startup.js'), `
      chrome.runtime.onInstalled.addListener(({reason})=>chrome.storage.local.set({reason}))
      chrome.runtime.onStartup.addListener(()=>chrome.storage.local.set({startup:true}))
    `)
    await fs.writeFile(path.join(source, 'lifecycle.html'), '<!doctype html><title>Lifecycle</title>')
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
    const picked = await browser.extensionsRequest({ action: 'pick', kind: 'folder' })
    await browser.extensionsRequest({ action: 'install', candidateIds: picked.candidates!.map(item => item.id) })
  }
  const entry = (await browser.extensionsRequest({ action: 'list' })).extensions.find(item => item.name === name)!
  await browser.extensionsRequest({ action: 'options', id: entry.id })
  const options = win.contentView.children.find(view => view instanceof WebContentsView && view.webContents.getURL().endsWith('/lifecycle.html')) as WebContentsView
  const js = (code: string) => options.webContents.executeJavaScript(code)
  if (restoring) {
    await until(() => js("chrome.storage.local.get('startup').then(v=>v.startup)"), 'startup event missing')
    assert.deepEqual(await js('chrome.storage.local.get(null)'), { reason: 'install', startup: true })
    assert.deepEqual(await js('chrome.storage.sync.get(null)'), { retained: 'original', migrated: '旧设置' })
    await browser.extensionsRequest({ action: 'remove', id: entry.id, clearData: true })
  } else {
    await until(() => js("chrome.storage.local.get('reason').then(v=>v.reason==='install')"), 'install event missing')
    await js("chrome.storage.sync.set({retained:'original'})")
    const directory = path.join(root, 'user-data', 'browser-extensions', 'data', entry.id)
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(path.join(directory, 'sync-storage.json'), JSON.stringify({ schemaVersion: 1, values: { migrated: '旧设置', retained: 'older' } }))
  }
}
async function verifyActiveTab(browser: BrowserWorkbenchService, base: string) {
  const source = path.join(root, 'temporary-access-extension')
  await fs.mkdir(source)
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Temporary access', version: '1',
    permissions: ['activeTab', 'scripting'], action: {}, options_page: 'options.html' }))
  await fs.writeFile(path.join(source, 'options.html'), '<!doctype html><title>Temporary access</title>')
  await fs.writeFile(path.join(source, 'content.js'), 'globalThis.injectedValue = 38;')
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
  const chosen = await browser.extensionsRequest({ action: 'pick', kind: 'folder' })
  const result = await browser.extensionsRequest({ action: 'install', candidateIds: chosen.candidates!.map(item => item.id) })
  const extension = result.extensions.find(item => item.name === 'Temporary access')!
  await browser.extensionsRequest({ action: 'options', id: extension.id })
  const options = win.contentView.children.find(view => view instanceof WebContentsView && view.webContents.getURL() === `chrome-extension://${extension.id}/options.html`) as WebContentsView
  const js = (code: string) => options.webContents.executeJavaScript(code)
  const state = await browser.createTab({ url: base + '/active' })
  const id = state.activeTabId!
  const page = (win.contentView.children.at(-1) as WebContentsView).webContents
  const tabId = page.id
  const inspect = `chrome.scripting.executeScript({target:{tabId:${tabId}},func:()=>location.pathname})`
  await assert.rejects(js(inspect))
  await assert.rejects(js('chrome.tabs.captureVisibleTab()'))
  await browser.extensionsRequest({ action: 'activate', id: extension.id, anchor: { x: 650, y: 0, width: 26, height: 26 } })
  const injection = await js(`(async () => {
    const target = {tabId:${tabId}}
    const style = {target, css:'body {letter-spacing:13px !important}', origin:'USER'}
    await browser.scripting.executeScript({target,files:['content.js']})
    const [isolated] = await chrome.scripting.executeScript({target,func:x=>Promise.resolve(globalThis.injectedValue + x),args:[4]})
    const [main] = await chrome.scripting.executeScript({target,world:'MAIN',func:()=>typeof globalThis.injectedValue})
    await chrome.scripting.insertCSS(style)
    const read = () => chrome.scripting.executeScript({target,func:()=>getComputedStyle(document.body).letterSpacing}).then(([r])=>r.result)
    const enabled = await read()
    await browser.scripting.removeCSS(style)
    const [api] = await browser.scripting.executeScript({target,func:()=>chrome.runtime.getURL('content.js')})
    return [isolated.result, main.result, enabled, await read(), api.result===chrome.runtime.getURL('content.js')]
  })()`)
  assert.deepEqual(injection, [42, 'undefined', '13px', 'normal', true])
  const throttled = page.getBackgroundThrottling()
  assert.equal(await js("chrome.tabs.captureVisibleTab({format:'png'}).then(image=>image.startsWith('data:image/png;base64,'))"), true)
  assert.equal(await js("chrome.tabs.captureVisibleTab(-2,{format:'jpeg',quality:80}).then(image=>image.startsWith('data:image/jpeg;base64,'))"), true)
  assert.equal(page.getBackgroundThrottling(), throttled)
  await browser.open({ tabId: id, url: base + '/still-active' })
  assert.equal((await js(inspect))[0].result, '/still-active')
  await browser.open({ tabId: id, url: base.replace('127.0.0.1', 'localhost') + '/new-origin' })
  await assert.rejects(js(inspect))
  await browser.open({ tabId: id, url: base + '/back' })
  await assert.rejects(js(inspect))
  await browser.extensionsRequest({ action: 'remove', id: extension.id, clearData: true })
  browser.closeTab(id)
}
async function verifyCookieExtension(browser: BrowserWorkbenchService, browserSession: Electron.Session, base: string) {
  const source = path.join(root, 'cookie-extension')
  await fs.mkdir(source)
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Scoped cookie fixture', version: '1',
    permissions: ['cookies', 'contextMenus'], host_permissions: ['http://127.0.0.1/*'], optional_host_permissions: ['https://*.example.org/*'], action: {}, options_page: 'options.html' }))
  await fs.writeFile(path.join(source, 'options.html'), '<!doctype html><title>Cookies</title>')
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
  const chosen = await browser.extensionsRequest({ action: 'pick', kind: 'folder' })
  const result = await browser.extensionsRequest({ action: 'install', candidateIds: chosen.candidates!.filter(candidate => candidate.name === 'Scoped cookie fixture').map(candidate => candidate.id) })
  const extension = result.extensions.find(item => item.name === 'Scoped cookie fixture')!
  await browser.extensionsRequest({ action: 'options', id: extension.id })
  const options = win.contentView.children.find(view => view instanceof WebContentsView && view.webContents.getURL() === `chrome-extension://${extension.id}/options.html`) as WebContentsView
  assert.ok(options)
  const js = (code: string) => options.webContents.executeJavaScript(code)
  const site = 'https://docs.example.org/*'
  const scope = JSON.stringify({ origins: [site] })
  assert.equal(await js(`chrome.permissions.contains(${scope})`), false)
  assert.equal(await options.webContents.executeJavaScript(`chrome.permissions.request(${scope})`, true), true)
  assert.equal(await js(`chrome.permissions.contains(${scope})`), true)
  assert.ok((await browser.extensionsRequest({ action: 'list' })).extensions.find(value => value.id === extension.id)?.sites.includes(site))
  assert.equal(await js(`chrome.permissions.remove(${scope})`), true)
  assert.equal(await js(`chrome.permissions.contains(${scope})`), false)
  await js("chrome.action.setTitle({title:'MV3 title'})")
  assert.equal(await js('browser.action.getTitle({})'), 'MV3 title')
  const menu = await js(`new Promise((resolve, reject) => {
    const id = chrome.contextMenus.create({title:'Scoped item'}, () => {
      const error = chrome.runtime.lastError
      if (error) reject(new Error(error.message)); else resolve(id)
    })
  })`)
  assert.ok(typeof menu === 'string' || typeof menu === 'number')
  await js(`chrome.contextMenus.remove(${JSON.stringify(menu)})`)
  await js("globalThis.cookieChanges = []; chrome.cookies.onChanged.addListener(info => cookieChanges.push(info));")
  const count = browser.getState().tabs.length
  await js('chrome.runtime.openOptionsPage()')
  assert.equal(browser.getState().tabs.length, count)
  const url = JSON.stringify(base + '/account'), other = 'https://cookie-ungranted.example/'
  await browserSession.cookies.set({ url: other, name: 'ungranted', value: 'fixture' })
  const values = await js(`Promise.all(['first','second'].map(value => chrome.cookies.set({url:${url}, name:'scoped', path:'/account', value}).then(cookie => cookie.value)))`)
  assert.deepEqual(values, ['first', 'second'])
  assert.equal(await js(`chrome.cookies.get({url:${url}, name:'scoped'}).then(cookie => cookie.value)`), 'second')
  assert.equal(await js("chrome.cookies.getAll({}).then(cookies => cookies.some(cookie => cookie.name === 'ungranted'))"), false)
  assert.equal(await js(`new Promise(resolve => chrome.cookies.get({url:${JSON.stringify(other)}, name:'ungranted'}, () => resolve(Boolean(chrome.runtime.lastError))))`), true)
  await js(`chrome.cookies.remove({url:${url},name:'scoped'})`)
  await until(() => js("cookieChanges.some(info => info.cookie?.name === 'scoped' && info.removed && info.cause === 'explicit')"), 'cookie removal event missing')
  assert.equal(await js("cookieChanges.some(info => info.cookie?.name === 'ungranted')"), false)
  assert.equal((await browserSession.cookies.get({ name: 'scoped' })).length, 0)
  await browser.extensionsRequest({ action: 'remove', id: extension.id, clearData: true })
}
async function verifyImportedUpdates(browser: BrowserWorkbenchService) {
  const old = process.env.LOCALAPPDATA
  const local = path.join(root, 'import-profile')
  const source = path.join(local, 'Google/Chrome/User Data/Default/Extensions', 'a'.repeat(32))
  const publish = async (version: string, permissions: string[] = []) => {
    const folder = path.join(source, version)
    await fs.mkdir(folder, { recursive: true })
    await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify({ name: 'Local fixture', manifest_version: 3, version, permissions }))
  }
  try {
    process.env.LOCALAPPDATA = local
    await publish('1.0')
    const found = await browser.extensionsRequest({ action: 'discover' }, undefined, 'host')
    const candidateIds = found.candidates!.map(item => item.id)
    assert.equal(candidateIds.length, 1)
    const initial = await browser.extensionsRequest({ action: 'install', candidateIds }, undefined, 'host')
    const { id } = initial.extensions[0]
    await browser.extensionsRequest({ action: 'configure', id, pinned: true })
    let prompts = 0
    dialog.showMessageBox = async () => { prompts++; return { response: 1, checkboxChecked: false } }
    await publish('1.1')
    const next = await browser.extensionsRequest({ action: 'check-updates' })
    assert.equal(next.extensions[0].version, '1.1')
    assert.equal(next.extensions[0].id, id)
    assert.equal(next.extensions[0].pinned, true)
    assert.equal(prompts, 0)
    await publish('1.2', ['tabs'])
    const declined = await browser.extensionsRequest({ action: 'check-updates' })
    assert.equal(prompts, 1)
    assert.equal(declined.extensions[0].version, '1.1')
    await browser.extensionsRequest({ action: 'remove', id, clearData: true })
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = old
  }
}
async function run() {
  await app.whenReady()
  app.on('web-contents-created', (_event, contents) => contents.on('console-message', (_event, details) => logs.push(details)))
  const source = path.join(root, 'sample'); await fs.mkdir(source, { recursive: true })
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Extension acceptance', version: '1.0.0', permissions: ['storage', 'tabs', 'tabGroups', 'webNavigation', 'history', 'topSites', 'sessions', 'webRequest', 'debugger', 'userScripts', 'scripting', 'downloads', 'declarativeNetRequest'], optional_permissions: ['bookmarks'], host_permissions: ['<all_urls>'], background: { service_worker: 'background.js' }, action: { default_popup: 'popup.html' }, options_page: 'popup.html' }))
  await fs.writeFile(path.join(source, 'background.js'), `chrome.runtime.onUserScriptMessage.addListener((message,sender,reply)=>reply({echo:message,tab:sender.tab.id}));chrome.runtime.onUserScriptConnect.addListener(port=>port.onMessage.addListener(message=>port.postMessage({echo:message})));chrome.runtime.onMessage.addListener((message,sender,reply)=>{if(message==='setup'){(async()=>{await chrome.userScripts.configureWorld({messaging:true,csp:"script-src 'self' 'unsafe-inline' 'unsafe-eval'"});await chrome.userScripts.unregister();await chrome.userScripts.register([{id:'hello',matches:['http://127.0.0.1/*','http://localhost/*','http://scripts.example.test/*'],allFrames:true,runAt:'document_start',js:[{code:"window.__userStarted=true;chrome.runtime.onMessage.addListener((msg,sender,respond)=>{if(msg==='survey')respond({top:window===top})});const put=(key,value)=>{if(document.documentElement)document.documentElement.dataset[key]=value;else document.addEventListener('DOMContentLoaded',()=>document.documentElement.dataset[key]=value,{once:true})};chrome.runtime.sendMessage('hello').then(value=>put('message',value.echo));const port=chrome.runtime.connect({name:'test'});port.onMessage.addListener(value=>put('port',value.echo));port.postMessage('connected');put('userNode',typeof require);put('userEval',String(eval('2+2')));"}]}]);await chrome.declarativeNetRequest.updateDynamicRules({removeRuleIds:[1],addRules:[{id:1,priority:1,action:{type:'block'},condition:{urlFilter:'/ad.js',resourceTypes:['script']}}]});await chrome.storage.sync.set({kept:42});reply({ok:true})})().catch(error=>reply({error:String(error)}));return true}})`)
  await fs.appendFile(path.join(source, 'background.js'), `
    const originalTabs = chrome.tabs
    chrome.runtime.onMessage.addListener((message, sender, reply) => {
      if (message === 'checkBindings') {
        reply({ same: chrome.tabs === originalTabs, none: chrome.tabs.TAB_ID_NONE, current: chrome.windows.WINDOW_ID_CURRENT })
        return
      }
      if (message !== 'updateActionIcon') return
      chrome.action.setIcon({imageData: new ImageData(new Uint8ClampedArray([0,255,0,255]),1,1)})
        .then(() => reply('updated'), error => reply(String(error)))
      return true
    })
  `)
  await fs.writeFile(path.join(source, 'popup.html'), '<!doctype html><title>Extension acceptance</title><body><h1>Extension acceptance</h1><button id="setup">Setup</button><script src="popup.js"></script></body>')
  await fs.writeFile(path.join(source, 'popup.js'), "document.querySelector('#setup').onclick=()=>chrome.runtime.sendMessage('setup').then(value=>document.body.dataset.result=JSON.stringify(value))")
  let adRequests = 0, policyRequests = 0, socketRequests = 0, conditionalRequests = 0
  server = http.createServer((req, res) => {
    if (req.url === '/policy-hop') { res.writeHead(302, { Location: base.replace('127.0.0.1', 'localhost') + '/policy-probe' }); res.end(); return }
    if (req.url?.startsWith('/conditional/')) {
      conditionalRequests++
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('X-Case', req.url.split('/')[2])
      res.setHeader('Cache-Control', 'no-store')
      res.end('response')
      return
    }
    if (req.url === '/header-probe') {
      res.setHeader('Cache-Control', 'no-store')
      res.end(req.headers['x-browser-test'] ?? 'absent')
      return
    }
    if (req.url === '/policy-probe') {
      policyRequests++
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Cache-Control', 'no-store')
      res.end('allowed')
      return
    }
    if (req.url === '/worker.js') { res.setHeader('Content-Type', 'application/javascript'); res.end("onmessage=async event=>{try{const response=await fetch(event.data);postMessage({body:await response.text(),header:response.headers.get('X-HBS-Test')})}catch(error){postMessage({error:String(error)})}};"); return }
    if (req.url === '/cors-data') { res.setHeader('Content-Type', 'text/plain'); res.end('scoped response'); return }
    if (req.url === '/ad.js' || req.url === '/ad.js?frame') {
      adRequests++
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'application/javascript')
      res.end('window.adLoaded=true')
      return
    }
    if (req.url === '/post-download') {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', text => { body += text })
      req.on('end', () => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end([req.method, req.headers['x-export'], body].join('|'))
      })
      return
    }
    if (req.url === '/download') { res.setHeader('Content-Type', 'application/octet-stream'); res.setHeader('Content-Disposition', 'attachment; filename="server.txt"'); res.end('actual-extension-download'); return }
    res.setHeader('Content-Type', 'text/html'); res.setHeader('Content-Security-Policy', "script-src 'nonce-probe'; frame-src *; worker-src 'self'")
    // Give each frame its own request so cache reuse cannot mask rule inheritance.
    const child = req.url === '/frame'
    res.end(`<!doctype html><html><head><title>Native extension page</title><script nonce="probe">document.documentElement.dataset.pageNode=typeof require;document.documentElement.dataset.isolated=String(window.__userStarted===undefined)</script></head><body><h1>Page</h1><script nonce="probe" src="${child ? '/ad.js?frame' : '/ad.js'}"></script>${child ? '' : '<iframe src="/frame"></iframe>'}</body></html>`)
  })
  server.on('upgrade', (_req, socket) => {
    socketRequests++
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })
  const { port } = await listenOnFetchLoopback(server)
  const base = `http://127.0.0.1:${port}`
  win = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { sandbox: true } })
  const browser = new BrowserWorkbenchService(() => win, { isEnabled: () => true, extensionPreload: path.join(root, 'host/browser-extension-preload.js') })
  browser.setUserPreferences({ downloadDirectory: path.join(root, 'downloads') })
  await browser.createTab({ url: base + '/before', bounds: { x: 0, y: 0, width: 900, height: 650 } })
  const browserSession = session.fromPartition('persist:hbs-browser-workbench')
  browserSession.serviceWorkers.on('console-message', (_event, details) => logs.push(details))
  if (restoring) { stage = 'startup'; await verifyStartup(browser) }
  const archive = path.join(root, 'sample.zip')
  const files = await Promise.all((await fs.readdir(source)).map(async name =>
    [`sample/${name}`, await fs.readFile(path.join(source, name))] as const))
  const packageBytes = zipSync(Object.fromEntries(files))
  await fs.writeFile(archive, packageBytes)
  const staging = path.join(app.getPath('userData'), 'browser-extensions', 'staging')
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [archive] })
  dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  stage = 'install'
  const chosen = await browser.extensionsRequest({ action: 'pick', kind: 'archive' })
  const candidateIds = chosen.candidates!.map(item => item.id)
  const other = await browser.extensionsRequest({ action: 'pick', kind: 'archive' }, undefined, 'host')
  const hostId = other.candidates![0].id
  assert.ok(!candidateIds.includes(hostId))
  const batch = await browser.extensionsRequest({ action: 'install', candidateIds: ['expired', hostId] }, undefined, 'host')
  assert.deepEqual(batch.results?.map(item => item.status), ['failed', 'cancelled'])
  dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
  assert.deepEqual((await browser.extensionsRequest({ action: 'pick', kind: 'archive' }, undefined, 'host')).candidates, [])
  assert.deepEqual(await fs.readdir(staging), [])
  await browser.extensionsRequest({ action: 'install', candidateIds })
  assert.deepEqual(await fs.readdir(staging), [])
  await fs.writeFile(archive, zipSync({ 'manifest.json': Buffer.from('{}') }))
  await assert.rejects(browser.extensionsRequest({ action: 'install', candidateIds }), /已更改/u)
  assert.deepEqual(await fs.readdir(staging), [])
  await fs.writeFile(archive, packageBytes)
  dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: true })
  const installed = await browser.extensionsRequest({ action: 'install', candidateIds })
  assert.deepEqual(await fs.readdir(staging), [])
  const extension = installed.extensions[0]; assert.ok(extension.enabled); assert.ok(extension.allowUserScripts)
  assert.deepEqual(browserSession.extensions.getAllExtensions().map(item => item.id), [extension.id])
  await assert.rejects(fs.access(path.join(app.getPath('userData'), 'browser-extensions', 'request-policy')), { code: 'ENOENT' })
  report.extensionId = extension.id
  stage = 'extension-options'
  await browser.extensionsRequest({ action: 'options', id: extension.id })
  const options = win.contentView.children.find(view => view instanceof WebContentsView && view.webContents.getURL().startsWith(`chrome-extension://${extension.id}/popup`)) as WebContentsView
  assert.ok(options)
  assert.equal(await options.webContents.executeJavaScript('typeof chrome.cookies'), 'undefined')
  assert.equal(await options.webContents.executeJavaScript('chrome.extension.isAllowedIncognitoAccess()'), false)
  assert.equal(await options.webContents.executeJavaScript('new Promise(resolve => chrome.extension.isAllowedFileSchemeAccess(resolve))'), false)
  assert.equal(await options.webContents.executeJavaScript('typeof chrome.webNavigation.onErrorOccurred.addListener'), 'function')
  assert.equal(await options.webContents.executeJavaScript('typeof globalThis.__hbsExtensionBridge'), 'undefined')
  if (restoring) {
    assert.equal(await options.webContents.executeJavaScript("chrome.bookmarks.search('saved-bookmark').then(items=>items.length)"), 1)
    assert.equal(await options.webContents.executeJavaScript("chrome.permissions.remove({permissions:['bookmarks']})"), true)
    await assert.rejects(options.webContents.executeJavaScript("chrome.bookmarks.getTree()"))
    assert.equal(await options.webContents.executeJavaScript("chrome.storage.sync.get('kept').then(value=>value.kept)"), 42)
    assert.equal(await options.webContents.executeJavaScript("chrome.storage.local.get('localKept').then(value=>value.localKept)"), 43)
    assert.equal(await options.webContents.executeJavaScript("localStorage.getItem('kept')"), 'settings')
    assert.equal(await options.webContents.executeJavaScript("new Promise((resolve,reject)=>{const request=indexedDB.open('extension-settings',1);request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result;if(!db.objectStoreNames.contains('values')){db.close();reject(new Error('Extension database was cleared'));return}const read=db.transaction('values').objectStore('values').get('kept');read.onsuccess=()=>{db.close();resolve(read.result)}}})"), 44)
    assert.equal((await browserSession.cookies.get({ name: 'website-session' })).length, 0)
    await browser.extensionsRequest({ action: 'remove', id: extension.id, clearData: true })
    report.retention = { restartWithWebsiteSessionDisabled: true, extensionDataRetained: true, websiteCookieCleared: true, explicitRemovalCompleted: true }; report.ok = true; return
  }
  stage = 'load-errors'
  for (const metadata of [{ minimum_chrome_version: '9999.0' }, { content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['missing-file.js'] }] }]) {
    const incompatible = path.join(root, 'load-failure')
    await fs.mkdir(incompatible, { recursive: true })
    await fs.writeFile(path.join(incompatible, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Load failure', version: '1', ...metadata }))
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [incompatible] })
    const picked = await browser.extensionsRequest({ action: 'pick', kind: 'folder' }, undefined, 'host')
    const failed = await browser.extensionsRequest({ action: 'install', candidateIds: picked.candidates!.map(item => item.id) }, undefined, 'host')
    const error = failed.results?.[0]?.error
    assert.equal(failed.results?.[0].status, 'failed', JSON.stringify(failed.results))
    if ('minimum_chrome_version' in metadata) assert.equal(error, '此扩展与当前浏览器不兼容')
    else assert.match(error ?? '', /missing-file\.js/u)
    assert.deepEqual(browserSession.extensions.getAllExtensions().map(item => item.id), [extension.id])
  }
  stage = 'tabs-windows-navigation'
  // Chromium refreshes extension bindings in *existing* frames and workers
  // when another package is loaded into their session.
  const second = path.join(root, 'second-extension')
  await fs.mkdir(second)
  await fs.writeFile(path.join(second, 'manifest.json'), JSON.stringify({ name: 'Second extension', version: '1', manifest_version: 3 }))
  const otherExtension = await browserSession.extensions.loadExtension(second)
  try {
    assert.deepEqual(await options.webContents.executeJavaScript('([chrome.tabs.TAB_ID_NONE, chrome.windows.WINDOW_ID_NONE, chrome.windows.WINDOW_ID_CURRENT])'), [-1, -1, -2])
    assert.deepEqual(await options.webContents.executeJavaScript("chrome.runtime.sendMessage('checkBindings')"), { same: true, none: -1, current: -2 })
  } finally { browserSession.extensions.removeExtension(otherExtension.id) }
  await verifyExtensionTabBridge(options.webContents, base, id => (win.contentView.children.find(view => view instanceof WebContentsView && view.webContents.id === id) as WebContentsView | undefined)?.webContents)
  options.webContents.on('console-message', (_event, details) => logs.push(details))
  await options.webContents.executeJavaScript("document.querySelector('#setup').click()")
  const setup = await until(() => options.webContents.executeJavaScript('document.body.dataset.result'), 'extension setup did not respond')
  assert.deepEqual(JSON.parse(setup), { ok: true })
  await options.webContents.executeJavaScript("(async()=>{await chrome.storage.local.set({localKept:43});localStorage.setItem('kept','settings');await new Promise((resolve,reject)=>{const request=indexedDB.open('extension-settings',1);request.onupgradeneeded=()=>request.result.createObjectStore('values');request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result,tx=db.transaction('values','readwrite');tx.objectStore('values').put(44,'kept');tx.oncomplete=()=>{db.close();resolve()};tx.onerror=()=>reject(tx.error)}})})()")
  stage = 'sessions'
  assert.deepEqual(await options.webContents.executeJavaScript(`(async () => {
    const url = ${JSON.stringify(base + '/recent-tab')}
    const tab = await chrome.tabs.create({url, active:false})
    await chrome.tabs.remove(tab.id)
    const [closed] = await browser.sessions.getRecentlyClosed({maxResults:1})
    const restored = await chrome.sessions.restore(closed.tab.sessionId)
    const duplicate = await chrome.sessions.restore(closed.tab.sessionId).then(()=>true,()=>false)
    await chrome.tabs.remove(restored.tab.id)
    return [closed.tab.url===url,restored.tab.url===url,restored.tab.id!==tab.id,duplicate,await browser.sessions.getDevices()]
  })()`), [true,true,true,false,[]])
  stage = 'history'
  assert.deepEqual(await options.webContents.executeJavaScript(`(async () => {
    const url = ${JSON.stringify(base + '/history-test')}
    const events = []
    chrome.history.onVisited.addListener(item=>{if(item.url===url)events.push(item.visitCount)})
    chrome.history.onVisitRemoved.addListener(e=>{if(e.urls.includes(url))events.push('removed')})
    await browser.history.addUrl({url})
    await browser.history.addUrl({url})
    const [item] = await chrome.history.search({text:'history-test',startTime:0})
    const visits = await chrome.history.getVisits({url})
    const once = 'https://one-off.example.test/private?q=1'
    await chrome.history.addUrl({url:once})
    const sites = await browser.topSites.get()
    const onceInHistory = await chrome.history.search({text:'one-off.example.test'})
    await chrome.history.deleteUrl({url:once})
    await chrome.history.deleteUrl({url})
    const after = await chrome.history.getVisits({url})
    return [item.visitCount,visits.length,visits.every(v=>v.id===item.id),sites.some(x=>x.url===new URL(url).origin+'/'),sites.every(x=>x.url===new URL(x.url).origin+'/' && !x.url.includes('one-off')),onceInHistory.length,after.length,events]
  })()`), [2,2,true,true,true,1,0,[1,2,'removed']])
  stage = 'bookmarks-permission'
  await assert.rejects(options.webContents.executeJavaScript('chrome.bookmarks.getTree()'))
  assert.equal(await options.webContents.executeJavaScript("chrome.permissions.request({permissions:['bookmarks']})", true), true)
  assert.deepEqual(await options.webContents.executeJavaScript(`(async () => {
    const api = browser.bookmarks
    const events = []
    for (const name of ['onCreated','onMoved','onChanged','onRemoved']) api[name].addListener(id => events.push(name))
    const [root] = await api.getTree()
    const bar = root.children.find(x=>x.folderType==='bookmarks-bar')
    const folder = await api.create({parentId:bar.id,title:'Group'})
    const child = await api.create({title:'item',url:'https://example.org/page'})
    await api.move(child.id,{parentId:folder.id})
    await api.update(child.id,{title:'saved-bookmark'})
    const rejected = await Promise.all([api.remove(folder.id),api.move(folder.id,{parentId:folder.id}),api.removeTree(bar.id)]
      .map(p=>p.then(()=>false,()=>true)))
    const [tree] = await api.getSubTree(folder.id)
    const [recent] = await new Promise(resolve=>api.getRecent(1,resolve))
    await api.move(child.id,{parentId:bar.id,index:0})
    await api.removeTree(folder.id)
    const children = await api.getChildren(bar.id)
    return [tree.children[0].id===child.id, recent.title, children.length, children[0].index, children[0].syncing, rejected, events]
  })()`), [true, 'saved-bookmark', 1, 0, false, [true, true, true], ['onCreated','onCreated','onMoved','onChanged','onMoved','onRemoved']])
  stage = 'storage-actions'
  assert.deepEqual(await options.webContents.executeJavaScript(`(async () => {
    const area = browser.storage.sync
    await area.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'})
    await area.setAccessLevel({accessLevel:'TRUSTED_AND_UNTRUSTED_CONTEXTS'})
    await chrome.storage.managed.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'})
    const seen = []
    const receive = changes => seen.push(changes)
    area.onChanged.addListener(receive)
    await area.set({sample:'中文'})
    const keys = await new Promise(resolve => area.getKeys(resolve))
    const bytes = await area.getBytesInUse(['sample','sample'])
    await area.remove('sample')
    area.onChanged.removeListener(receive)
    await chrome.action.disable()
    const off = await new Promise(resolve => chrome.action.isEnabled(resolve))
    await browser.action.enable()
    await browser.action.setBadgeTextColor({ color: 'yellow' })
    return [keys.sort(), bytes, seen, area.onChanged.hasListeners(), off, await browser.action.isEnabled(), await chrome.action.getBadgeTextColor({})]
  })()`), [['kept', 'sample'], 14, [{ sample: { newValue: '中文' } }, { sample: { oldValue: '中文' } }], false, false, true, [255, 255, 0, 255]])
  await options.webContents.executeJavaScript(`chrome.userScripts.register([{id:'main',matches:['http://127.0.0.1/*'],world:'MAIN',runAt:'document_start',js:[{code:'window.pageMainValue = 11'}]}])`)
  stage = 'user-script-filter'
  adRequests = 0
  const pageId = (await browser.createTab({ url: base + '/after' })).activeTabId!
  const page = win.contentView.children.at(-1) as WebContentsView
  page.webContents.on('console-message', (_event, details) => logs.push(details))
  const scripts = await until(async () => { const value = await page.webContents.executeJavaScript('({...document.documentElement.dataset})'); return value.message && value.port ? value : null }, 'user script messages not received')
  assert.equal(scripts.message, 'hello'); assert.equal(scripts.port, 'connected'); assert.equal(scripts.pageNode, 'undefined'); assert.equal(scripts.userNode, 'undefined'); assert.equal(scripts.userEval, '4'); assert.equal(scripts.isolated, 'true')
  const subframe = await until(() => page.webContents.mainFrame.frames.find(frame => frame.url.endsWith('/frame')), 'frame not loaded')
  report.subframeBeforeWait = await subframe.executeJavaScript('({...document.documentElement.dataset})')
  const subframeScripts = await until(async () => { const value = await subframe.executeJavaScript('({...document.documentElement.dataset})') as Record<string, string>; return value.message && value.port ? value : null }, 'subframe user scripts not injected')
  assert.equal(subframeScripts.userNode, 'undefined'); assert.equal(adRequests, 0)
  report.scripts = { main: scripts, frame: subframeScripts, adRequests }
  stage = 'user-script-execute'
  const execution = await options.webContents.executeJavaScript(`(async () => {
    const tabId = ${page.webContents.id}
    const execute = (code, options = {}) => browser.userScripts.execute({target:{tabId}, js:[{code}], ...options})
    const [first] = await execute('Promise.resolve([window.pageMainValue,typeof window.__hbsClaimUserScriptBridge,typeof require])',{world:'MAIN'})
    const [isolated] = await execute('[window.__userStarted, typeof window.pageMainValue, typeof require]')
    const frames = await execute('window===top',{target:{tabId,allFrames:true}})
    const child = frames.find(item => item.frameId !== 0)
    const named = {worldId:'my-world', target:{tabId, documentIds:[child.documentId]}}
    await execute('window.named = 77', named)
    const [same] = await execute('window.named', {worldId:'my-world',target:{tabId,frameIds:[child.frameId]}})
    const [different] = await execute('typeof window.named', {...named,worldId:'another-world'})
    const [failure] = await execute('throw new Error("broken script")')
    const rejected = await Promise.all([{world:'MAIN',worldId:'named'}, {target:{tabId,documentIds:['gone']}}, {target:{tabId,allFrames:true,frameIds:[0]}}]
      .map(options => execute('false',options).then(()=>false,()=>true)))
    return [first.result, isolated.result, first.frameId, !!first.documentId, frames.map(x=>x.result), same.result, different.result, Boolean(failure.error), rejected]
  })()`)
  assert.deepEqual(execution, [[11, 'undefined', 'undefined'], [true, 'undefined', 'undefined'], 0, true, [true, false], 77, 'undefined', true, [true, true, true]])
  await options.webContents.executeJavaScript("chrome.userScripts.unregister({ids:['main']})")
  stage = 'debugger'
  const debugTarget = { tabId: page.webContents.id }
  const attach = () => options.webContents.executeJavaScript(`chrome.debugger.attach(${JSON.stringify(debugTarget)}, '1.3')`)
  await attach()
  assert.deepEqual(await options.webContents.executeJavaScript(`(async () => {
    const target = ${JSON.stringify(debugTarget)}
    const attached = (await chrome.debugger.getTargets()).find(t=>t.tabId===target.tabId)
    const frame = await chrome.debugger.sendCommand(target,'Page.getFrameTree')
    const rejected = await chrome.debugger.sendCommand(target,'Target.getTargets').then(()=>false,()=>true)
    await chrome.debugger.detach({targetId:attached.id})
    return [attached.attached,frame.frameTree.frame.url,rejected]
  })()`), [true, base + '/after', true])
  stage = 'host-network-policy'
  const otherBase = base.replace('127.0.0.1', 'localhost')
  const target = otherBase + '/policy-probe'
  const request = (url: string, contents = page.webContents) => contents.executeJavaScript(
    `fetch(${JSON.stringify(url)}).then(r=>r.text(),()=>false)`)
  const socket = () => page.webContents.executeJavaScript(`new Promise(resolve=>{
    const ws=new WebSocket(${JSON.stringify(otherBase.replace('http:', 'ws:') + '/policy-socket')})
    ws.onclose=()=>resolve(true)
  })`)
  assert.equal(await options.webContents.executeJavaScript('typeof globalThis.__hbsRequestPolicy'), 'undefined')
  await options.webContents.executeJavaScript(`globalThis.observedRequests=[]
    chrome.webRequest.onCompleted.addListener(info=>observedRequests.push([info.type, info.tabId, info.statusCode]),{urls:['http://localhost/policy-probe'],types:['xmlhttprequest']}); true`)
  browser.setUserPreferences({ allowedOrigins: [base] })
  assert.equal(await request(target), false)
  assert.equal(await request(target, options.webContents), false)
  assert.equal(await request(base + '/policy-hop'), false)
  await assert.rejects(browserSession.fetch(target))
  await socket()
  assert.equal(policyRequests, 0)
  assert.equal(socketRequests, 0)
  browser.setUserPreferences({ allowedOrigins: [base, otherBase] })
  assert.equal(await request(target), 'allowed')
  await until(() => options.webContents.executeJavaScript('observedRequests.length===1'), 'missing webRequest event')
  assert.deepEqual(await options.webContents.executeJavaScript('observedRequests'), [['xmlhttprequest', page.webContents.id, 200]])
  await socket()
  assert.equal(socketRequests, 1)
  assert.equal(policyRequests, 1)
  browser.setUserPreferences({ allowedOrigins: [base] })
  await options.webContents.executeJavaScript(`chrome.declarativeNetRequest.updateDynamicRules({addRules:[
    {id:90,priority:1,action:{type:'redirect',redirect:{url:${JSON.stringify(target)}}},condition:{urlFilter:'policy-redirect',resourceTypes:['xmlhttprequest']}}
  ]})`)
  assert.equal(await request(base + '/policy-redirect'), false)
  assert.equal(policyRequests, 1)
  await options.webContents.executeJavaScript('chrome.declarativeNetRequest.updateDynamicRules({removeRuleIds:[90]})')
  browser.setUserPreferences({ allowedOrigins: [] })
  assert.equal(await request(target), 'allowed')
  assert.equal(policyRequests, 2)
  const headerProbe = () => page.webContents.executeJavaScript("fetch('/header-probe').then(async r=>[await r.text(),r.headers.get('x-browser-reply')])")
  await options.webContents.executeJavaScript(`chrome.declarativeNetRequest.updateSessionRules({addRules:[{
    id:91,priority:1,action:{type:'modifyHeaders',
      requestHeaders:[{header:'X-Browser-Test',operation:'set',value:'sent'}],
      responseHeaders:[{header:'X-Browser-Reply',operation:'set',value:'received'}]},
    condition:{urlFilter:'/header-probe',resourceTypes:['xmlhttprequest']}
  }]})`)
  assert.deepEqual(await headerProbe(), ['sent','received'])
  stage = 'overlapping-extensions'
  const filters = path.join(root, 'newer-filter')
  await fs.mkdir(filters)
  await fs.writeFile(path.join(filters, 'manifest.json'), JSON.stringify({
    name: 'Newer filter', version: '1', manifest_version: 3, options_page: 'settings.html',
    permissions: ['declarativeNetRequest'], host_permissions: ['http://127.0.0.1/*'],
    declarative_net_request: { rule_resources: [{ id: 'main', enabled: true, path: 'rules.json' }] },
  }))
  await fs.writeFile(path.join(filters, 'settings.html'), '<!doctype html><title>Filter</title>')
  await fs.writeFile(path.join(filters, 'rules.json'), JSON.stringify([
    { id: 1, action: { type: 'modifyHeaders', responseHeaders: [{ header: 'X-Browser-Reply', operation: 'set', value: 'newer' }] },
      condition: { urlFilter: '||127.0.0.1^*header-probe', resourceTypes: ['xmlhttprequest'] } },
    { id: 2, action: { type: 'block' }, condition: { urlFilter: '/conditional/', responseHeaders: [{ header: 'X-Case', values: ['deny'] }] } },
  ]))
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filters] })
  const selected = await browser.extensionsRequest({ action: 'pick', kind: 'folder' })
  const extra = await browser.extensionsRequest({ action: 'install', candidateIds: selected.candidates!.map(item => item.id) })
  const newer = extra.extensions.find(item => item.name === 'Newer filter')
  assert.ok(newer?.enabled, JSON.stringify(extra.results))
  assert.deepEqual(await headerProbe(), ['sent', 'newer'])
  assert.equal(await request(base + '/conditional/deny'), false)
  assert.equal(conditionalRequests, 1)
  assert.equal(await request(base + '/conditional/permit'), 'response')
  await browser.extensionsRequest({ action: 'configure', id: newer.id, enabled: false })
  assert.equal(await request(base + '/conditional/deny'), 'response')
  assert.deepEqual(await headerProbe(), ['sent', 'received'])
  await browser.extensionsRequest({ action: 'configure', id: newer.id, enabled: true })
  assert.deepEqual(await headerProbe(), ['sent', 'newer'])
  await browser.extensionsRequest({ action: 'options', id: newer.id })
  const settings = win.contentView.children.find(view => view instanceof WebContentsView &&
    view.webContents.getURL() === `chrome-extension://${newer.id}/settings.html`) as WebContentsView
  await settings.webContents.executeJavaScript("chrome.declarativeNetRequest.updateEnabledRulesets({disableRulesetIds:['main']})")
  browser.selectTab(pageId)
  assert.deepEqual(await headerProbe(), ['sent', 'received'])
  await browser.extensionsRequest({ action: 'reload', id: newer.id })
  assert.deepEqual(await headerProbe(), ['sent', 'received'], 'reload must preserve a user-disabled static ruleset')
  await browser.extensionsRequest({ action: 'configure', id: newer.id, enabled: false })
  await browser.extensionsRequest({ action: 'remove', id: newer.id, clearData: true })
  assert.equal(browserSession.extensions.getExtension(newer.id), null)
  await options.webContents.executeJavaScript('chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:[91]})')
  assert.deepEqual(await headerProbe(), ['absent',null])
  stage = 'response-conditions'
  const conditional = { urlFilter: '/conditional/', resourceTypes: ['xmlhttprequest'] }
  const update = (rules: unknown[]) => options.webContents.executeJavaScript(
    `chrome.declarativeNetRequest.updateDynamicRules({removeRuleIds:[92,93,94,95],addRules:${JSON.stringify(rules)}})`)
  await update([
    { id: 92, action: { type: 'block' }, condition: { ...conditional, excludedResponseHeaders: [{ header: 'x-case', values: ['permit', 'redirect', 'forbidden'] }] } },
    { id: 93, action: { type: 'modifyHeaders', responseHeaders: [{ header: 'X-Filtered', operation: 'set', value: 'yes' }] },
      condition: { ...conditional, responseHeaders: [{ header: 'content-type' }] } },
    ...['redirect', 'forbidden'].map((name, index) => ({ id: 94 + index, action: { type: 'redirect', redirect: { url: index ? target : base + '/header-probe' } },
      condition: { ...conditional, responseHeaders: [{ header: 'x-case', values: [name] }] } })),
  ])
  assert.equal(await request(base + '/conditional/deny'), false)
  assert.equal(conditionalRequests, 4)
  assert.equal(await page.webContents.executeJavaScript("fetch('/conditional/permit').then(r=>r.headers.get('x-filtered'))"), 'yes')
  assert.equal(await request(base + '/conditional/redirect'), 'absent')
  browser.setUserPreferences({ allowedOrigins: [base] })
  assert.equal(await request(base + '/conditional/forbidden'), false)
  assert.equal(policyRequests, 2)
  browser.setUserPreferences({ allowedOrigins: [] })
  await update([])
  assert.equal(await request(base + '/conditional/deny'), 'response')
  stage = 'native-private-observer'
  win.showInactive(); page.webContents.focus()
  await page.webContents.executeJavaScript("document.body.insertAdjacentHTML('beforeend','<input id=private-test type=password>');document.querySelector('#private-test').focus()")
  page.webContents.debugger.attach('1.3')
  await page.webContents.debugger.sendCommand('Input.insertText', { text: 'x' })
  page.webContents.debugger.detach()
  await until(() => page.webContents.executeJavaScript("document.querySelector('#private-test').value === 'x'"), 'native typing did not reach the password field')
  await until(() => browser.getState().tabs.find(tab => tab.id === pageId)?.privatePage, 'private form observation did not protect the page')
  await assert.rejects(attach(), /Cannot access/u)
  await assert.rejects(options.webContents.executeJavaScript("chrome.tabs.captureVisibleTab()"), /browser_private_login_waiting_user/u)
  await page.webContents.executeJavaScript("document.querySelector('#private-test').remove()")
  await browser.finishPrivatePage(pageId)
  stage = 'scoped-worker-headers'
  await options.webContents.executeJavaScript(`chrome.declarativeNetRequest.updateSessionRules({addRules:[{id:2,priority:1,condition:{tabIds:[${page.webContents.id}],regexFilter:'/cors-(data|other)$',domainType:'thirdParty',resourceTypes:['xmlhttprequest']},action:{type:'modifyHeaders',responseHeaders:[{header:'Access-Control-Allow-Origin',operation:'set',value:'*'},{header:'Access-Control-Expose-Headers',operation:'set',value:'X-HBS-Test'},{header:'X-HBS-Test',operation:'set',value:'yes'}]}}]})`)
  const workerRequest = `new Promise(resolve=>{const worker=new Worker('/worker.js');worker.onmessage=event=>{worker.terminate();resolve(event.data)};worker.postMessage(${JSON.stringify(base.replace('127.0.0.1', 'localhost') + '/cors-data')})})`
  const adapted = await page.webContents.executeJavaScript(workerRequest)
  assert.deepEqual(adapted, { body: 'scoped response', header: 'yes' })
  await browser.createTab({ url: base + '/unrelated' })
  const unrelated = win.contentView.children.at(-1) as WebContentsView
  const unadapted = await unrelated.webContents.executeJavaScript(workerRequest)
  assert.ok(unadapted.error, 'A tab-specific rule must not change another tab with the same origin')
  report.scopedHeaders = { adapted, unrelatedBlocked: true }
  await options.webContents.executeJavaScript('chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:[2]})')
  stage = 'download'
  await options.webContents.executeJavaScript("chrome.downloads.onChanged.addListener(delta=>{if(delta.state?.current==='complete')globalThis.downloadCompleted=delta.state.previous})")
  const result = await options.webContents.executeJavaScript(`chrome.downloads.download({url:${JSON.stringify(base + '/download')},filename:'extension.txt'})`)
  assert.equal(typeof result, 'number')
  const complete = await until(async () => (await browser.libraryRequest({ action: 'list' })).downloads.find(item => item.state === 'completed'), 'download did not finish')
  assert.equal(await fs.readFile(complete.path!, 'utf8'), 'actual-extension-download')
  await until(() => options.webContents.executeJavaScript("globalThis.downloadCompleted === 'in_progress'"), 'missing download state transition')
  report.download = { filename: complete.safeFileName, bytes: complete.receivedBytes }
  stage = 'extension-page-export'
  const blobUrl = await page.webContents.executeJavaScript("URL.createObjectURL(new Blob(['<h1>Saved page</h1>'], {type:'text/html'}))") as string
  const exportPage = (url: string) => options.webContents.executeJavaScript(`chrome.downloads.download({url:${JSON.stringify(url)},filename:'export.html'})`)
  await assert.rejects(exportPage(blobUrl.replace(base, 'https://unrelated.example')), /下载地址/u)
  await assert.rejects(exportPage(blobUrl.replace(base, 'null')), /下载地址/u)
  await assert.rejects(exportPage(blobUrl.replace(base, 'chrome-extension://' + 'a'.repeat(32))), /下载地址/u)
  assert.equal(typeof await exportPage(blobUrl), 'number')
  const exported = await until(async () => (await browser.libraryRequest({ action: 'list' })).downloads
    .find(item => item.safeFileName === 'export.html' && item.state === 'completed'), 'page export did not finish')
  assert.equal(await fs.readFile(exported.path!, 'utf8'), '<h1>Saved page</h1>')
  await page.webContents.executeJavaScript(`URL.revokeObjectURL(${JSON.stringify(blobUrl)})`)
  stage = 'download-query'
  assert.deepEqual(await options.webContents.executeJavaScript(`(async () => {
    const api = browser.downloads
    const byName = (await api.search({query:['extension','-export'],state:'complete',exists:true,totalBytesGreater:0})).map(entry=>entry.id)
    const top = (await api.search({orderBy:['-id'],limit:1}))[0]
    const bad = await api.erase({filenameRegex:'['}).then(()=>false,()=>true)
    const missing = await api.erase({startedAfter:'2100-01-01T00:00:00Z'})
    const erased = await new Promise(resolve=>chrome.downloads.erase({filenameRegex:'export[.]html$',limit:0},resolve))
    const remaining = (await api.search({})).map(entry=>entry.id)
    return [byName, bad, missing, erased[0]===top.id, erased.length, remaining]
  })()`), [[result], true, [], true, 1, [result]])
  assert.equal(await fs.readFile(exported.path!, 'utf8'), '<h1>Saved page</h1>')
  stage = 'local-access'
  const directory = path.join(root, 'selected-local')
  await fs.mkdir(directory)
  await fs.writeFile(path.join(directory, 'inside.js'), 'window.inside = true')
  await fs.writeFile(path.join(root, 'outside.js'), 'window.outside = true')
  const localDoc = path.join(directory, 'index.html')
  await fs.writeFile(localDoc, '<!doctype html><script src="inside.js"></script><script src="../outside.js"></script>')
  const localTab = (await browser.createTab()).activeTabId!
  await browser.openUserLocalFile(localDoc, localTab)
  const localView = win.contentView.children.at(-1) as WebContentsView
  assert.deepEqual(await localView.webContents.executeJavaScript('[Boolean(window.inside), Boolean(window.outside)]'), [true, false])
  browser.closeTab(localTab)
  stage = 'post-download'
  const postUrl = JSON.stringify(base + '/post-download')
  await assert.rejects(options.webContents.executeJavaScript(`chrome.downloads.download({url:${postUrl},method:'POST',headers:[{name:'Cookie',value:'not-allowed'}]})`))
  const post = await options.webContents.executeJavaScript(`chrome.downloads.download({url:${postUrl},filename:'posted.txt',method:'POST',headers:[{name:'X-Export',value:'file'}],body:'test=中文'})`)
  assert.equal(typeof post, 'number')
  const posted = await until(async () => (await browser.libraryRequest({ action: 'list' })).downloads
    .find(item => item.safeFileName === 'posted.txt' && item.state === 'completed'), 'POST download did not finish')
  assert.equal(await fs.readFile(posted.path!, 'utf8'), 'POST|file|test=中文')
  stage = 'http-user-script-messaging'
  await options.webContents.executeJavaScript("chrome.runtime.onUserScriptMessage.addListener((msg,sender)=>{if(msg==='hello'&&sender.frameId===0)document.body.dataset.fromScript=sender.url})")
  const httpTab = (await browser.createTab({ url: `http://scripts.example.test:${port}/plain-http` })).activeTabId!
  const plain = win.contentView.children.at(-1) as WebContentsView
  assert.equal(await plain.webContents.executeJavaScript('window.isSecureContext'), false)
  await until(() => plain.webContents.executeJavaScript("document.documentElement.dataset.message === 'hello' && document.documentElement.dataset.port === 'connected'"), 'HTTP script messaging failed')
  await until(() => options.webContents.executeJavaScript("document.body.dataset.fromScript?.endsWith('/plain-http')"), 'missing extension-page user script event')
  const survey = (frameId: number) => options.webContents.executeJavaScript(`chrome.tabs.sendMessage(${plain.webContents.id}, 'survey', {frameId:${frameId}})`)
  assert.deepEqual(await survey(0), { top: true })
  const child = await until(() => plain.webContents.mainFrame.frames.find(frame => frame.url.endsWith('/frame')), 'HTTP subframe missing')
  assert.deepEqual(await survey(child.frameTreeNodeId), { top: false })
  await plain.webContents.executeJavaScript("history.pushState({}, '', '/in-page');true")
  assert.deepEqual(await survey(0), { top: true })
  await assert.rejects(survey(999999), /Receiving end|frame/iu)
  stage = 'domain-filter-exception'
  const exception = { id: 3, priority: 100, action: { type: 'allowAllRequests' },
    condition: { resourceTypes: ['main_frame'], requestDomains: ['scripts.example.test'] } }
  await options.webContents.executeJavaScript(`chrome.declarativeNetRequest.updateDynamicRules({addRules:[${JSON.stringify(exception)}]})`)
  assert.equal(await options.webContents.executeJavaScript("chrome.declarativeNetRequest.getDynamicRules({ruleIds:[3]}).then(r=>r[0].action.type)"), 'allowAllRequests')
  adRequests = 0
  await browser.open({ tabId: httpTab, url: `http://scripts.example.test:${port}/unfiltered` })
  assert.ok(adRequests > 0)
  adRequests = 0
  await browser.open({ tabId: httpTab, url: base + '/other-domain' })
  assert.equal(adRequests, 0)
  await options.webContents.executeJavaScript('chrome.declarativeNetRequest.updateDynamicRules({removeRuleIds:[3]})')
  await browser.open({ tabId: httpTab, url: `http://scripts.example.test:${port}/filtered` })
  assert.equal(adRequests, 0)
  const restrictedException = { ...exception, condition: { ...exception.condition, urlFilter: '/allowed-document' } }
  await options.webContents.executeJavaScript(`chrome.declarativeNetRequest.updateDynamicRules({addRules:[${JSON.stringify(restrictedException)}]})`)
  await browser.open({ tabId: httpTab, url: `http://scripts.example.test:${port}/allowed-document` })
  assert.equal(adRequests, 2, 'both the top document and its iframe should inherit the exception')
  assert.deepEqual(await plain.webContents.executeJavaScript('[window.adLoaded, frames[0].adLoaded]'), [true, true])
  adRequests = 0
  await browser.open({ tabId: httpTab, url: `http://scripts.example.test:${port}/same-site-next-document` })
  assert.equal(adRequests, 0, 'a new document on the same site must not inherit the previous exception')
  await options.webContents.executeJavaScript('chrome.declarativeNetRequest.updateDynamicRules({removeRuleIds:[3]})')
  browser.closeTab(httpTab)
  browser.selectTab(pageId)
  stage = 'clear-website-data'
  await browser.clearBrowsingData()
  assert.equal(await options.webContents.executeJavaScript("chrome.storage.sync.get('kept').then(value=>value.kept)"), 42)
  assert.equal(await options.webContents.executeJavaScript("chrome.storage.local.get('localKept').then(value=>value.localKept)"), 43)
  assert.equal(await options.webContents.executeJavaScript("localStorage.getItem('kept')"), 'settings')
  assert.equal(await options.webContents.executeJavaScript("new Promise((resolve,reject)=>{const request=indexedDB.open('extension-settings',1);request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result;if(!db.objectStoreNames.contains('values')){db.close();reject(new Error('Extension database was cleared'));return}const read=db.transaction('values').objectStore('values').get('kept');read.onsuccess=()=>{db.close();resolve(read.result)};read.onerror=()=>reject(read.error)}})"), 44)
  await browser.open({ tabId: pageId, url: base + '/after-clear' })
  await until(async () => (await page.webContents.executeJavaScript('({...document.documentElement.dataset})')).message === 'hello', 'website clear stopped extension')
  stage = 'disable-enable'
  await browser.extensionsRequest({ action: 'configure', id: extension.id, enabled: false })
  await browser.open({ tabId: pageId, url: base + '/disabled' })
  assert.equal(await page.webContents.executeJavaScript('document.documentElement.dataset.message'), undefined)
  assert.ok(adRequests > 0)
  const extensions = page.webContents.session.extensions
  let ready = false
  const onReady = (_event: Electron.Event, loaded: Electron.Extension) => { if (loaded.id === extension.id) ready = true }
  extensions.on('extension-ready', onReady)
  try {
    await browser.extensionsRequest({ action: 'configure', id: extension.id, enabled: true })
    await until(() => ready, 're-enabled extension did not become ready')
  } finally { extensions.off('extension-ready', onReady) }
  // extension-ready can precede the MV3 worker that handles document_start messages.
  await until(() => browserSession.serviceWorkers.startWorkerForScope(`chrome-extension://${extension.id}/`).catch(() => null),
    're-enabled background worker did not start')
  await browser.open({ tabId: pageId, url: base + '/enabled' })
  await until(async () => (await page.webContents.executeJavaScript('({...document.documentElement.dataset})')).message === 'hello', 're-enabled script did not run')
  stage = 'popup'
  await browser.extensionsRequest({ action: 'activate', id: extension.id, anchor: { x: 850, y: 0, width: 26, height: 26 } })
  const popup = await until(() => BrowserWindow.getAllWindows().find(window => window !== win && window.webContents.getURL().endsWith('/popup.html')), 'toolbar popup did not open')
  assert.equal(await popup.webContents.executeJavaScript('document.querySelector("h1").textContent'), 'Extension acceptance')
  assert.equal(await popup.webContents.executeJavaScript("chrome.extension.getViews({type:'popup'}).includes(window)"), true)
  assert.equal(popup.webContents.getWebRTCIPHandlingPolicy(), 'disable_non_proxied_udp')
  await popup.webContents.executeJavaScript(`(async () => {
    await chrome.action.setTitle({title:'Global action'})
    const [tab] = await chrome.tabs.query({active:true, currentWindow:true})
    await chrome.action.setTitle({title:'Current tab action', tabId:tab.id})
    await chrome.action.setBadgeText({text:'42', tabId:tab.id})
    await chrome.action.setBadgeBackgroundColor({color:'rebeccapurple'})
  })()`)
  assert.equal(await popup.webContents.executeJavaScript("chrome.runtime.sendMessage('updateActionIcon')"), 'updated')
  const toolbar = (await browser.extensionsRequest({ action: 'list' })).extensions[0]
  assert.equal(toolbar.actionTitle, 'Current tab action')
  assert.equal(toolbar.badge, '42')
  assert.equal(toolbar.badgeColor, '#663399ff')
  assert.match(toolbar.icon ?? '', /^data:image\/png;base64,/u)
  assert.deepEqual(await popup.webContents.executeJavaScript('browser.action.getBadgeBackgroundColor({})'), [102, 51, 153, 255])
  await popup.webContents.executeJavaScript(`setTimeout(() => window.open(${JSON.stringify(base + '/from-action-popup')}), 0); true`)
  await until(() => browser.getState().tabs.some(tab => tab.url === base + '/from-action-popup'), 'popup link did not open in HBS')
  await until(() => popup.isDestroyed(), 'tab switch did not close the popup')
  stage = 'remove'
  await browserSession.cookies.set({ url: base, name: 'website-session', value: 'fixture' })
  browser.setUserPreferences({ retainSession: false })
  await browser.extensionsRequest({ action: 'remove', id: extension.id, clearData: false })
  assert.equal((await browser.extensionsRequest({ action: 'list' })).extensions.length, 0)
  stage = 'temporary-tab-access'
  await verifyActiveTab(browser, base)
  stage = 'scoped-cookie-bridge'
  await verifyCookieExtension(browser, browserSession, base)
  await verifyImportedUpdates(browser)
  stage = 'startup-preparation'
  await verifyStartup(browser)
  report.ok = true
}
run().catch(error => { report.ok = false; report.error = String(error); report.stack = error.stack; report.stage = stage }).finally(async () => {
  report.logs = logs
  await fs.writeFile(path.join(root, restoring ? 'report-restore.json' : 'report.json'), JSON.stringify(report, null, 2))
  server?.close(); app.exit(report.ok ? 0 : 1)
})
