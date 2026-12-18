// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import { app, BrowserWindow, dialog, ipcMain, nativeImage, WebContentsView } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import assert from 'node:assert/strict'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { getExtensionWorkbenchDomain } from '../extensions/extension-workbench-domain'
import { registerBrowserWorkbenchHandlers } from '../../ipc/browser/browser-workbench-handler'
import { createHostPinnedAppLocation } from '../host/host-pinned-app-location'
import { getBrowserWorkbenchHost } from './browser-workbench-service'
import type { BrowserExtensionSidePanels } from './browser-extension-side-panels'

const [root, project] = process.argv.slice(2), host = path.join(root, 'host')
app.setPath('userData', path.join(root, 'user-data'))
app.commandLine.appendSwitch('force-device-scale-factor', '1.5')
// Exercise the compositor even when the native test window sits behind the desktop.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
const report: Record<string, unknown> = {}, sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
let win: BrowserWindow, server: http.Server, stage = 'setup'
async function until(check: () => unknown | Promise<unknown>) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await sleep(25) }
  throw new Error(`${stage} timed out`)
}
async function run() {
  await app.whenReady()
  await getExtensionManager().installDirectory(path.join(project, 'build/plugins/browser'))
  let pageLoads = 0
  server = http.createServer((request, response) => {
    if (request.url === '/page') pageLoads++
    response.setHeader('Content-Type', 'text/html;charset=utf-8')
    response.end('<!doctype html><title>Surface stability</title><style>body{margin:24px;font:18px/1.6 Arial;background:#fff;color:#17212b}p{max-width:460px}i{display:block;width:360px;height:60px;background:repeating-linear-gradient(90deg,#123 0 1px,#fff 1px 2px)}</style><h1>原生网页 · Native browser</h1><p id="selection">Selection sent to the extension.</p><p>检查菜单打开前后的字体、边缘和像素密度。</p><i></i><input placeholder="交互继续可用">')
  })
  const { port } = await listenOnFetchLoopback(server)
  const base = `http://127.0.0.1:${port}`
  const entry = path.join(host, 'index.html')
  win = new BrowserWindow({ show: false, width: 1060, height: 780, webPreferences: { preload: path.join(host, 'preload.cjs'), contextIsolation: true, sandbox: true, backgroundThrottling: false } })
  registerBrowserWorkbenchHandlers(() => win, createHostPinnedAppLocation({ packagedEntryPath: entry }))
  const lifetime = new AbortController(), scope = { installationId: 'fixture', sessionId: null, workspaceId: null, workspacePath: null, access: 'read-write' as const, resourceScope: 'workbench' as const, signal: lifetime.signal, assertCurrent: () => lifetime.signal.throwIfAborted() }
  const domain = getExtensionWorkbenchDomain('browserV1'), browser = getBrowserWorkbenchHost()
  ipcMain.handle('browser-fixture', (_event, request: unknown) => domain.request(scope, request))
  assert.ok(domain.subscribe)
  domain.subscribe(scope, event => { if (!win.isDestroyed()) win.webContents.send('browser-event', event) })
  browser.subscribeContextMenu(event => { report.lastContextMenu = event })
  await win.loadFile(entry)
  const js = (code: string) => win.webContents.executeJavaScript(code), click = (label: string) => js(`Array.from(document.querySelectorAll('button')).find(button=>(button.getAttribute('aria-label')||button.textContent)===${JSON.stringify(label)}).click()`)
  const shot = async (name: string) => { const image = await win.webContents.capturePage(); await fs.writeFile(path.join(root, name), image.toPNG({ scaleFactor: Math.max(...image.getScaleFactors()) })) }
  await until(() => js('Boolean(document.querySelector("[aria-label=网址]"))'))
  await browser.open({ url: `${base}/page` })
  const view = win.contentView.children.find(view => view instanceof WebContentsView && view.webContents.getURL().startsWith(base)) as WebContentsView
  await until(() => view.getVisible())
  const contents = view.webContents
  win.showInactive()
  contents.setBackgroundThrottling(false)
  // Showing the native frame can settle its non-client metrics and trigger a
  // renderer ResizeObserver. Measure the page after that layout reaches Main.
  await win.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
  await contents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
  const source = path.join(root, 'side-panel-extension'); await fs.mkdir(source)
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Side panel test', version: '1.0.0', permissions: ['sidePanel', 'contextMenus', 'storage', 'tabs'], background: { service_worker: 'background.js' }, action: {}, side_panel: { default_path: 'panel.html' } }))
  await fs.writeFile(path.join(source, 'background.js'), `
    chrome.contextMenus.create({id:'selection',title:'侧栏处理选中文字',contexts:['selection']});
    chrome.contextMenus.onClicked.addListener(async(info,tab)=>{await chrome.storage.local.set({selection:{text:info.selectionText,url:info.pageUrl,tabId:tab.id}});await chrome.sidePanel.setOptions({tabId:tab.id,path:'panel.html?tabId='+tab.id,enabled:true});await chrome.sidePanel.open({tabId:tab.id})});
    chrome.action.onClicked.addListener(tab=>chrome.sidePanel.open({windowId:tab.windowId}));
    chrome.sidePanel.onOpened.addListener(info=>chrome.storage.local.set({opened:info}));
    chrome.sidePanel.onClosed.addListener(info=>chrome.storage.local.set({closed:info}));
    chrome.runtime.onMessage.addListener((message,_sender,reply)=>{if(message==='ping')reply('pong')});
    chrome.runtime.onInstalled.addListener(info=>chrome.storage.local.set({installLifecycle:info}));
  `)
  await fs.writeFile(path.join(source, 'panel.html'), '<!doctype html><meta charset="utf-8"><title>Side panel</title><style>body{font:15px Arial;margin:18px}textarea{box-sizing:border-box;width:100%;height:100px}</style><h2>Side panel</h2><textarea aria-label="Draft"></textarea><p id="message"></p><script src="panel.js"></script>')
  await fs.writeFile(path.join(source, 'panel.js'), "chrome.runtime.sendMessage('ping').then(result=>document.getElementById('message').textContent=result)")
  dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  const install = async (directory: string) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] })
    const picked = await browser.extensionsRequest({ action: 'pick', kind: 'folder' })
    return browser.extensionsRequest({ action: 'install', candidateIds: picked.candidates!.map(item => item.id) })
  }
  const installed = await install(source), extension = installed.extensions.find(item => item.name === 'Side panel test')!
  const helper = new WebContentsView({ webPreferences: { session: contents.session, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  await helper.webContents.loadURL(`chrome-extension://${extension.id}/panel.html`)
  stage = 'untrusted-open'
  assert.match(await helper.webContents.executeJavaScript(`chrome.sidePanel.open({windowId:${win.id}}).then(()=>'unexpected',e=>e.message)`), /user gesture/u)
  assert.match(await helper.webContents.executeJavaScript("chrome.sidePanel.setOptions({path:'https://example.com/'}).then(()=>'unexpected',e=>e.message)"), /within this extension/u)
  assert.match(await helper.webContents.executeJavaScript("chrome.sidePanel.setOptions({tabId:999999,path:'panel.html'}).then(()=>'unexpected',e=>e.message)"), /No browser tab/u)
  const contextClick = async (label: string) => {
    const point = await contents.executeJavaScript(`(()=>{const p=document.getElementById('selection'),range=document.createRange();range.selectNodeContents(p);getSelection().removeAllRanges();getSelection().addRange(range);const r=p.getBoundingClientRect();return{x:r.x+20,y:r.y+10}})()`) as {x:number;y:number}
    const zoom = contents.getZoomFactor()
    for (const type of ['mouseDown','mouseUp'] as const) contents.sendInputEvent({type,button:'right',clickCount:1,x:Math.round(point.x*zoom),y:Math.round(point.y*zoom)})
    await until(()=>js(`Array.from(document.querySelectorAll('[role=menuitem]')).some(button=>button.textContent===${JSON.stringify(label)})`))
    await click(label)
  }
  const currentPanel = () => win.contentView.children.find(child => child instanceof WebContentsView && child.webContents.getURL().startsWith(`chrome-extension://${extension.id}/panel.html`)) as WebContentsView | undefined
  stage = 'selection-open'; await contextClick('侧栏处理选中文字')
  const panel = await until(()=>{const panel=currentPanel();return panel?.getVisible() && panel}) as WebContentsView
  panel.webContents.setBackgroundThrottling(false)
  await until(()=>panel.webContents.executeJavaScript("document.getElementById('message').textContent==='pong'"))
  const selection = await helper.webContents.executeJavaScript("chrome.storage.local.get('selection').then(x=>x.selection)")
  report.installLifecycle = await helper.webContents.executeJavaScript("chrome.storage.local.get('installLifecycle')")
  assert.deepEqual(selection,{text:'Selection sent to the extension.',url:`${base}/page`,tabId:contents.id})
  const contexts = await panel.webContents.executeJavaScript("chrome.runtime.getContexts({contextTypes:['SIDE_PANEL']})") as Array<{documentUrl:string;windowId:number}>
  assert.equal(contexts.length,1); assert.equal(contexts[0].windowId,win.id)
  assert.equal(browser.getState().tabs.length,1)
  assert.ok(view.getBounds().x+view.getBounds().width <= panel.getBounds().x)
  await panel.webContents.executeJavaScript("document.querySelector('textarea').value='Keep this draft'")
  const firstTab = browser.getState().activeTabId!, second = await browser.createTab({url:`${base}/other`})
  await until(()=>!panel.getVisible()); browser.selectTab(firstTab); await until(()=>panel.getVisible())
  assert.equal(await panel.webContents.executeJavaScript("document.querySelector('textarea').value"),'Keep this draft')
  browser.closeTab(second.activeTabId!); await until(()=>panel.getVisible())
  stage = 'menus'
  // A reattached view can be visible before Chromium submits its first frame.
  await until(async () => { try { return !(await panel.webContents.capturePage()).isEmpty() } catch { return false } })
  const changes: boolean[] = [], nativeSet = panel.setVisible.bind(panel)
  panel.setVisible = value => { if(panel.getVisible()!==value)changes.push(value);nativeSet(value) }
  for (const label of ['历史记录','下载','扩展']) {
    await click(label); await until(()=>!panel.getVisible())
    assert.equal(await js('Boolean(document.querySelector("[data-browser-extension-panel-preview]")?.complete)'),true)
  }
  assert.deepEqual(changes,[false]); await shot('side-panel-menu.png')
  await click('关闭'); await until(()=>panel.getVisible())
  assert.deepEqual(changes,[false,true]); assert.equal(pageLoads,1)
  stage = 'empty-panel-frame'
  const capturePanel = panel.webContents.capturePage.bind(panel.webContents)
  try {
    panel.webContents.capturePage = async () => nativeImage.createEmpty()
    await click('更多'); await until(() => !panel.getVisible() && !view.getVisible())
    assert.equal(await js('Boolean(document.querySelector("[data-browser-extension-panel-preview]"))'), false)
    await click('更多'); await until(() => panel.getVisible() && view.getVisible())
  } finally { panel.webContents.capturePage = capturePanel }
  stage = 'narrow-layout'
  win.setContentSize(440,700)
  await until(()=>panel.getBounds().width<360)
  const narrow = await js('(()=>{const panel=document.querySelector("[data-browser-extension-side-panel]"),r=panel.getBoundingClientRect();return{width:r.width,right:r.right,window:innerWidth,scroll:document.documentElement.scrollWidth}})()') as {width:number;right:number;window:number;scroll:number}
  report.narrow = narrow
  assert.ok(narrow.right<=narrow.window); assert.ok(narrow.scroll<=narrow.window)
  await click('历史记录'); await until(()=>!panel.getVisible()); await shot('side-panel-narrow.png'); await click('历史记录'); await until(()=>panel.getVisible())
  win.setContentSize(1040,740)
  await click('关闭侧栏'); await until(()=>!panel.webContents || panel.webContents.isDestroyed())
  const closed = await helper.webContents.executeJavaScript("chrome.storage.local.get('closed').then(x=>x.closed)")
  assert.equal(closed.tabId,contents.id)
  report.fixture = {selection,contexts,narrow,changes,pageLoads,retainedDraft:true}
  stage = 'global-and-behavior'
  await browser.extensionsRequest({action:'activate',id:extension.id,anchor:{x:800,y:12,width:24,height:24}})
  const globalPanel = await until(()=>{const panel=currentPanel();return panel?.getVisible()&&panel}) as WebContentsView
  const third = await browser.createTab({url:`${base}/third`}); await until(()=>globalPanel.getVisible()); browser.selectTab(firstTab); browser.closeTab(third.activeTabId!)
  await helper.webContents.executeJavaScript('chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:true})')
  await browser.extensionsRequest({action:'activate',id:extension.id,anchor:{x:800,y:12,width:24,height:24}})
  await until(()=>!globalPanel.webContents || globalPanel.webContents.isDestroyed())
  await browser.extensionsRequest({action:'activate',id:extension.id,anchor:{x:800,y:12,width:24,height:24}})
  const reopened = await until(()=>{const panel=currentPanel();return panel?.getVisible()&&panel}) as WebContentsView
  await browser.extensionsRequest({action:'configure',id:extension.id,enabled:false}); await until(()=>!reopened.webContents || reopened.webContents.isDestroyed()); helper.webContents.close()
  if(process.env.HBS_BROWSER_SIDEPANEL_ACCEPTANCE === '1') {
    report.real = []
    const panels = Reflect.get(Reflect.get(browser, 'browserExtensions'), 'runtime').sidePanels as BrowserExtensionSidePanels
    const panelRequest = panels.request.bind(panels)
    report.panelCalls = []
    panels.request = async (...args) => { (report.panelCalls as unknown[]).push({ extension: args[0].id, method: args[1], input: args[2] }); return panelRequest(...args) }
    for(const [id,name] of [['hehggadaopoacecdllhhajmbjkdcmajg','ChatGPT'],['fcoeoabgfenejglbffodgkkbkcdhcgfn','Claude']]) {
      stage = `installed-${name}`
      const directory=path.join(process.env.APPDATA!,'hongbaoshu-workbench/browser-extensions/packages',id)
      await install(directory)
      if(name==='ChatGPT') await browser.extensionsRequest({action:'reload',id})
      browser.selectTab(firstTab)
      await sleep(750)
      report.beforeRealClick = { active: browser.getState().activeTabId, firstTab, visible: view.getVisible(), tabs: browser.getState().tabs.map(tab=>({id:tab.id,url:tab.url})) }
      browser.selectTab(firstTab); await until(()=>view.getVisible())
      const tabCountBeforePanel = browser.getState().tabs.length
      const observer = new WebContentsView({webPreferences:{session:contents.session,sandbox:true,contextIsolation:true,nodeIntegration:false}})
      await observer.webContents.loadURL(`chrome-extension://${id}/hbs-extension-management.html`)
      const invocationKey = `codexWorkSidePanelInvocation:${contents.id}`
      if(name==='ChatGPT') {
        await until(()=>observer.webContents.executeJavaScript(`chrome.sidePanel.getOptions({tabId:${contents.id}}).then(options=>options.path==='codex-work-sidepanel.html')`))
        await observer.webContents.executeJavaScript(`globalThis.selectionInvocation=null;chrome.storage.onChanged.addListener((changes,area)=>{if(area==='session'&&changes[${JSON.stringify(invocationKey)}]?.newValue)globalThis.selectionInvocation=changes[${JSON.stringify(invocationKey)}].newValue})`)
      }
      const clickPinned = async () => {
        const item = (await browser.extensionsRequest({action:'list'})).extensions.find(entry => entry.id === id)!
        const title = item.actionTitle || item.name
        await until(()=>js(`Array.from(document.querySelectorAll('button')).some(button => button.getAttribute('aria-label') === ${JSON.stringify(title)})`))
        await click(title)
      }
      if(name==='ChatGPT') await contextClick('Ask ChatGPT')
      else { await browser.extensionsRequest({action:'configure',id,pinned:true}); await clickPinned() }
      let realPanel=await until(()=>{const panel=win.contentView.children.find(child=>child instanceof WebContentsView && child.webContents.getURL().startsWith(`chrome-extension://${id}/`)) as WebContentsView|undefined;return panel?.getVisible()&&panel}) as WebContentsView
      await sleep(2500)
      // Fresh installs can finish opening their own welcome tab after the
      // action. Return to the source tab to inspect its retained side panel.
      browser.selectTab(firstTab); await until(()=>view.getVisible())
      realPanel = await until(()=>{const panel=win.contentView.children.find(child=>child instanceof WebContentsView && child.webContents?.getURL().startsWith(`chrome-extension://${id}/`)) as WebContentsView|undefined;return panel?.getVisible()&&panel}) as WebContentsView
      const real = {name,url:realPanel.webContents.getURL(),text:await realPanel.webContents.executeJavaScript('document.body.innerText'),tabs:browser.getState().tabs.length,frame:await realPanel.webContents.executeJavaScript('({hasNode:typeof require!=="undefined",sidePanel:typeof chrome.sidePanel.open})')}
      if(name==='ChatGPT') {
        report.chatgptSelection = await observer.webContents.executeJavaScript('globalThis.selectionInvocation')
        assert.equal((report.chatgptSelection as { selectedText: string })?.selectedText, 'Selection sent to the extension.')
      }
      await fs.writeFile(path.join(root,`${name}-native.png`),(await realPanel.webContents.capturePage()).toPNG())
      await click('历史记录');await until(()=>!realPanel.getVisible());await shot(`${name}-sidebar.png`);await click('历史记录');await until(()=>realPanel.getVisible())
      assert.equal(real.frame.hasNode,false);assert.equal(real.frame.sidePanel,'function');assert.equal(real.tabs,tabCountBeforePanel)
      ;(report.real as unknown[]).push(real)
      if(name==='Claude') {
        const panelIdentity=(await browser.extensionsRequest({action:'list'})).sidePanel?.id
        await clickPinned(); await sleep(100)
        assert.equal((await browser.extensionsRequest({action:'list'})).sidePanel?.id,panelIdentity)
        assert.equal(realPanel.getVisible(),true)
        report.claudeToolbarReusesPanel=true
      }
      await click('关闭侧栏'); await until(()=>!realPanel.webContents || realPanel.webContents.isDestroyed())
      observer.webContents.close()
    }
  }
  report.ok=true
}
void run().catch(error=>{report.ok=false;report.stage=stage;report.error=String(error);report.stack=error?.stack}).finally(async()=>{await fs.writeFile(path.join(root,'report.json'),JSON.stringify(report,null,2));server?.close();try{if(win&&!win.isDestroyed())win.destroy()}finally{app.exit(report.ok?0:1)}})
