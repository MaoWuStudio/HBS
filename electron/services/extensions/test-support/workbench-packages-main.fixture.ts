// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createServer } from 'node:http'
import { app, BrowserWindow, WebContentsView, ipcMain, protocol, screen, shell, type WebFrameMain } from 'electron'
import { getExtensionManager } from '../extension-manager-instance'
import { registerExtensionsHandlers } from '../../../ipc/extensions/extensions-handler'
import { registerBrowserWorkbenchHandlers } from '../../../ipc/browser/browser-workbench-handler'
import { registerWorkspaceHandlers } from '../../../ipc/workspace/workspace-handler'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, createMainOwnedWorkspaceSidecarAuthorityHost } from '../../workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { installWorkspaceSidecarAuthorityHost } from '../../workspace/sidecars/workspace-sidecar-authority-port'
import { installRuntimeLocaleGuardHostPorts } from '../../harness/runtime-control/runtime-locale-guard'
import { runWorkspaceGit } from '../../workspace/registry/workspace-git-process'
import { createHostPinnedAppLocation } from '../../host/host-pinned-app-location'
import { createMainOwnedSession } from '../../persistence/main-owned-session-service'
import { closeDatabase } from '../../persistence/database/app-database'
import { WorkspaceRegistryService } from '../../workspace/registry/workspace-registry-service'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'
import { TerminalWorkbenchService } from '../../terminal/terminal-workbench-service'
import { createTerminalPluginPort } from '../../terminal/terminal-plugin-port'
import { installExtensionWorkbenchDomain } from '../extension-workbench-domain'
import { createProductionRuntimeCommandBrokerPathResolver, createRuntimeCommandBrokerClient } from '../../tools/runtime-command/runtime-command-broker-client'
import { isWorkbenchDeviceEnabled } from '../builtin-module-manager'
import { getBrowserWorkbenchHost } from '../../browser/browser-workbench-service'
import type { HbsTerminalOutput, HbsTerminalState, WorkspaceGitReviewSnapshot } from '@hongbaoshu/frontend-api/plugin'
import { HBS_PERMISSION_PROFILE_GET_CHANNEL } from '@shared/permissions/permissionProfiles'
import { runBrowserHandoffUi } from './browser-handoff-ui.fixture'

const directory = path.resolve(process.argv[2]), project = path.resolve(process.argv[3]), host = path.join(directory, 'host')
app.setPath('userData', path.join(directory, 'user-data'))
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
protocol.registerSchemesAsPrivileged([{ scheme: 'hbs-extension', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
let win: BrowserWindow | undefined, terminals: TerminalWorkbenchService | undefined, stage = 'setup'
const messages: string[] = []
const server = createServer((request, response) => { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(request.url === '/handoff' ? '<!doctype html><title>Headless handoff</title><label>Name<input></label><button onclick="document.querySelector(\'p\').textContent=\'Saved: \'+document.querySelector(\'input\').value">Save</button><p>Ready</p>' : '<!doctype html><html><title>Installed package page</title><style>body{min-height:4000px;min-width:1280px}</style><body><h1>Browser native viewport</h1><p id="original">Authoritative original text</p></body></html>') })
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (read: () => Promise<unknown> | unknown, label: string) => { for (let count = 0; count < 180; count++) { if (await read()) return; await sleep(40) } throw new Error(label) }
const ui = (code: string) => win!.webContents.executeJavaScript(code)
const capture = async (name: string) => {
  // Prime the off-display compositor before recording the actual installed UI.
  await win!.webContents.capturePage(); await sleep(150)
  await fs.writeFile(path.join(directory, name), await win!.webContents.capturePage().then(image => image.toPNG()))
}
const frame = () => win!.webContents.mainFrame.frames.find(value => value.url.startsWith('hbs-extension:'))!
async function request<T>(target: WebFrameMain, type: 'browser' | 'terminal' | 'git-review', method: string, input: object = {}): Promise<T> {
  const result = await target.executeJavaScript(`new Promise(resolve=>{const requestId=crypto.randomUUID();const listen=event=>{if(event.data?.requestId===requestId){window.removeEventListener('message',listen);resolve(event.data.result)}};window.addEventListener('message',listen);parent.postMessage({channel:'hbs:app',requestId,type:${JSON.stringify(type + ':request')},request:${JSON.stringify({ method, input })}},'*')})`) as { ok: boolean; value: T }
  assert.equal(result.ok, true, JSON.stringify(result)); return result.value
}
const timeout = setTimeout(() => { void fs.writeFile(path.join(directory, 'report.json'), JSON.stringify({ ok: false, stage, messages, error: 'timeout' })).finally(() => app.exit(2)) }, 130_000)
void app.whenReady().then(async () => {
  const workspace = { id: 'installed-workbench-fixture', name: 'Installed workspace', path: path.join(directory, 'workspace'), branch: '' }
  await fs.mkdir(workspace.path, { recursive: true })
  const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison }); registry.saveWorkspaces([workspace])
  const filesystemDependencies = { loadWorkspaces: () => registry.loadWorkspaces() }
  installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort(filesystemDependencies))
  installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(filesystemDependencies))
  installRuntimeLocaleGuardHostPorts()
  const git = async (args: string[]) => {
    const result = await runWorkspaceGit(workspace.path, ['-c', 'user.name=Plugin Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', ...args], { configuration: 'user-action' })
    assert.equal(result.exitCode, 0, result.stderr); return result.stdout
  }
  await git(['init', '--initial-branch=main'])
  await fs.appendFile(path.join(workspace.path, '.git/info/exclude'), '\n/.hongbaoshu/artifacts/browser/\n')
  await git(['config', 'core.autocrlf', 'false'])
  await git(['config', 'user.name', 'Plugin Fixture'])
  await git(['config', 'user.email', 'fixture@example.invalid'])
  await git(['config', 'commit.gpgSign', 'false'])
  await fs.mkdir(path.join(directory, 'empty-hooks'))
  await git(['config', 'core.hooksPath', path.join(directory, 'empty-hooks')])
  await fs.writeFile(path.join(workspace.path, 'greeting.ts'), 'export function greet(name: string) {\n  return `Hello, ${name}`\n}\n')
  await git(['add', '--', 'greeting.ts']); await git(['commit', '-m', 'fixture baseline'])
  const edited = 'export function greet(name: string) {\n  const message = `Welcome, ${name}!`\n  return message.toUpperCase()\n}\n'
  await fs.writeFile(path.join(workspace.path, 'greeting.ts'), edited)
  const session = createMainOwnedSession({ title: 'Installed workbench test', provisional: false })
  const manager = getExtensionManager()
  const browserPackage = await manager.installDirectory(path.join(directory, 'browser'))
  const terminalPackage = await manager.installDirectory(path.join(directory, 'terminal'))
  const diffPackage = await manager.installDirectory(path.join(directory, 'diff'))
  const ids = { browser: browserPackage.id, terminal: terminalPackage.id, diff: diffPackage.id }
  assert.equal(browserPackage.packageId, 'example.independent-browser')
  assert.equal(terminalPackage.packageId, 'example.independent-terminal')
  assert.equal(diffPackage.packageId, 'example.independent-diff')
  ipcMain.handle('plugin-fixture:bootstrap', () => ({ ids, workspace, sessionId: session.id }))
  ipcMain.handle(HBS_PERMISSION_PROFILE_GET_CHANNEL, () => ({ ok: true, profiles: [], catalogDigest: `sha256:${'a'.repeat(64)}`, catalogGeneration: 1,
    selection: { schemaVersion: 1, sessionId: session.id, profileId: ':danger-full-access', modeId: 'full_access', approvalPolicy: 'never', approvalReviewer: 'user', revision: 1, source: 'session-metadata' },
  }))
  const entry = path.join(host, 'index.html'), location = createHostPinnedAppLocation({ packagedEntryPath: entry })
  // Native child views need a compositor host on Windows. Keep this test-only
  // window outside every display, absent from the taskbar and unable to focus.
  const outsideDisplayX = Math.min(...screen.getAllDisplays().map(display => display.bounds.x)) - 1040
  win = new BrowserWindow({ show: false, x: outsideDisplayX, y: 0, skipTaskbar: true, focusable: false, width: 940, height: 640, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(host, 'preload.cjs'), backgroundThrottling: false } })
  win.setIgnoreMouseEvents(true)
  win.showInactive()
  win.webContents.on('console-message', event => messages.push(event.message))
  registerExtensionsHandlers(() => win ?? null, location)
  registerBrowserWorkbenchHandlers(() => win ?? null, location)
  registerWorkspaceHandlers(() => win ?? null, location)
  const paths = createProductionRuntimeCommandBrokerPathResolver({ isPackaged: false, moduleDir: path.join(project, 'electron/services'), localAppData: directory })
  terminals = new TerminalWorkbenchService({ storageRoot: path.join(directory, 'terminal-output'), isEnabled: () => isWorkbenchDeviceEnabled('terminal'), publish: () => {},
    resolveShell: async () => ({ executablePath: path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), argv: ['-NoLogo', '-NoProfile', '-NoExit', '-Command', `Set-PSReadLineOption -HistorySaveStyle SaveNothing -HistorySavePath '${path.join(directory, 'shell-history.txt').replaceAll("'", "''")}'`] }),
    environment: { ...process.env, APPDATA: path.join(directory, 'app-data'), USERPROFILE: path.join(directory, 'profile') },
    createClient: () => createRuntimeCommandBrokerClient({ paths: { ...paths, resolveWorkerPath: () => path.join(project, 'build/runtime-command-broker', `win32-${process.arch}`, 'hbs-runtime-command-broker.exe') } }),
  })
  installExtensionWorkbenchDomain('terminalV1', createTerminalPluginPort(terminals, { selectExportPath: async () => null, openOutputDirectory: async () => {} }))
  await win.loadFile(entry)
  await until(() => ui('Boolean(window.pluginFixture)'), 'Real parent frame did not mount')
  await listenOnFetchLoopback(server)
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/`
  stage = 'browser-package-ui'
  await ui('window.pluginFixture.open("browser")')
  await until(async () => Boolean(frame()) && await frame().executeJavaScript('Boolean(document.querySelector("input"))'), 'Installed browser UI did not load')
  let browserFrame = frame()
  // React can paint the address field before iframe load delivers the Host's
  // configured key bindings. Wait for that same public environment message to
  // be applied, rather than sending a one-shot key into an unconfigured page.
  await until(() => browserFrame.executeJavaScript('Boolean(document.documentElement.dataset.hbsTheme)'), 'Installed page did not receive its Host UI environment')
  await browserFrame.executeJavaScript(`document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'p',ctrlKey:true,shiftKey:true,bubbles:true}))`)
  await until(() => ui('window.fixtureNavigationCount===1'), 'Installed page did not honor the configured navigation shortcut')
  const forbiddenShortcut = await browserFrame.executeJavaScript(`new Promise(resolve=>{
    const listen=event=>{if(event.data?.requestId==='forbidden-send'){window.removeEventListener('message',listen);resolve(event.data.result)}};
    window.addEventListener('message',listen);parent.postMessage({channel:'hbs:app',requestId:'forbidden-send',type:'workbench:shortcut',command:'composer.send'},'*')})`)
  assert.ok(forbiddenShortcut && typeof forbiddenShortcut === 'object' && 'ok' in forbiddenShortcut)
  assert.equal(forbiddenShortcut.ok, false)
  assert.equal(await ui('window.fixtureSendCount||0'), 0)
  assert.deepEqual(await browserFrame.executeJavaScript('({origin:window.origin,preload:typeof window.workbench,parent:(()=>{try{return Boolean(parent.document)}catch{return false}})()})'), { origin: 'null', preload: 'undefined', parent: false })
  await browserFrame.executeJavaScript(`(()=>{const input=document.querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(url)});input.dispatchEvent(new Event('input',{bubbles:true}));})()`)
  await sleep(30)
  await browserFrame.executeJavaScript(`document.querySelector('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`)
  await until(() => getBrowserWorkbenchHost().getState().url === url && getBrowserWorkbenchHost().getState().visible, 'Real native viewport was not opened from the installed address bar')
  await until(() => !getBrowserWorkbenchHost().getState().loading && getBrowserWorkbenchHost().getState().title === 'Installed package page', 'Native browser content did not finish loading')
  stage = 'browser-default-browser-action'
  for (const width of [940, 480, 320]) {
    win.setBounds({ x: outsideDisplayX, y: 0, width, height: 640 })
    await until(() => browserFrame.executeJavaScript('window.innerWidth>0'), 'Browser frame layout unavailable')
    await browserFrame.executeJavaScript(`document.activeElement?.blur();document.querySelector('[aria-label="网址"], [aria-label="Address"]').focus()`)
    await sleep(180)
    const layout = await browserFrame.executeJavaScript(`(() => {
      const address=document.querySelector('[data-browser-address]'), action=document.querySelector('.hbs-browser-address-actions'), button=action.querySelector('button');
      const a=address.getBoundingClientRect(), b=button.getBoundingClientRect(), input=address.querySelector('input').getBoundingClientRect();
      return {inside:address.contains(button)&&b.left>=a.left&&b.right<=a.right,visible:getComputedStyle(action).opacity==='1',inputClear:input.right<=b.left,overflow:document.documentElement.scrollWidth>window.innerWidth};
    })()`)
    assert.deepEqual(layout, { inside: true, visible: true, inputClear: true, overflow: false }, `Address actions at ${width}px`)
  }
  await capture('browser-address-320.png')
  win.setBounds({ x: outsideDisplayX, y: 0, width: 940, height: 640 })
  const openedUrls: string[] = [], originalOpenExternal = shell.openExternal
  shell.openExternal = async value => { openedUrls.push(value) }
  try {
    await browserFrame.executeJavaScript('document.querySelector("[aria-label=\\"用默认浏览器打开\\"], [aria-label=\\"Open in default browser\\"]").click()')
    await until(() => openedUrls.length === 1, 'Installed browser action did not reach the native opener')
    assert.deepEqual(openedUrls, [url])
    assert.equal(getBrowserWorkbenchHost().getState().url, url)
  } finally { shell.openExternal = originalOpenExternal }
  await capture('browser-before-snapshot.png')
  let snapshot: { text: string; screenshotDataUrl?: string } | undefined
  // Navigation can finish before the first compositor surface exists. Wait for
  // that specific rendering condition through the real installed-page API.
  await until(async () => {
    try { snapshot = await request(browserFrame, 'browser', 'captureSnapshot', { includeScreenshot: true }); return true }
    catch (error) { if (String(error).includes('Current display surface not available for capture')) return false; throw error }
  }, 'Native browser did not produce its first screenshot surface')
  assert.ok(snapshot)
  assert.ok(snapshot.text.includes('Authoritative original text'))
  assert.ok(snapshot.screenshotDataUrl?.startsWith('data:image/png;base64,'))
  await capture('browser.png')
  stage = 'billing-management-ui'
  const billingAccount = 'ABCDEF-123456-ABC123'
  ipcMain.handle('provider:google-billing', () => ({ connections: [{ id: 'old', kind: 'extension', name: 'Edge / Chrome', connected: false, reconnectRequired: true }],
    accounts: [{ id: billingAccount, observations: [{ accountId: billingAccount, currency: 'USD', amount: '12.00', observedAt: 1000, connectionId: 'old' }] }],
    keys: [{ id: 'one', name: '工作密钥', accountId: billingAccount }, { id: 'two', name: '备用密钥', accountId: billingAccount }] }))
  await ui('window.pluginFixture.presentation({visible:false,layoutKey:"billing-review"});window.fixtureBillingOpen()')
  await until(() => ui('Boolean(document.querySelector(".hbs-google-billing-dialog")?.textContent.includes("USD 12.00"))'), 'Retained billing account did not render')
  assert.equal(await ui('document.querySelectorAll(".hbs-google-billing-dialog select").length'), 1)
  await capture('billing-legacy.png')
  win.setBounds({ x: outsideDisplayX, y: 0, width: 480, height: 780 })
  await sleep(150); await capture('billing-legacy-narrow.png')
  assert.equal(await ui('(()=>{const card=document.querySelector(".hbs-google-billing-dialog"),rect=card.getBoundingClientRect();return rect.left>=0&&rect.right<=window.innerWidth&&card.scrollWidth<=card.clientWidth+1})()'), true)
  await ui('window.fixtureBillingClose()')
  win.setBounds({ x: outsideDisplayX, y: 0, width: 940, height: 640 })
  await ui('window.pluginFixture.presentation({visible:true,layoutKey:"after-billing-review"})')
  stage = 'browser-adjacent-chat-overlay'
  await ui('window.pluginFixture.chatOverlay(null)')
  const browserView = win.contentView.children.find((view): view is WebContentsView => view instanceof WebContentsView)!
  await until(() => browserView.getBounds().x >= 430 && browserView.getVisible(), 'Browser did not move beside the chat')
  const visibilityChanges: boolean[] = []
  const originalSetVisible = browserView.setVisible
  browserView.setVisible = value => { visibilityChanges.push(value); originalSetVisible.call(browserView, value) }
  try {
    await ui('window.pluginFixture.chatOverlay("adjacent")')
    await until(() => ui('Boolean(document.querySelector("[data-screen-label=上下文估算浮层]"))'), 'Chat context popup did not open')
    await capture('browser-adjacent-context.png')
    // BrowserWindow captures its renderer; record the separate native surface too.
    await fs.writeFile(path.join(directory, 'browser-adjacent-native.png'), (await browserView.webContents.capturePage()).toPNG())
    await ui('window.pluginFixture.chatOverlay(null)')
    await sleep(150)
    assert.equal(browserView.getVisible(), true)
    assert.equal(visibilityChanges.includes(false), false, 'Adjacent chat popup interrupted the live native browser')
    stage = 'browser-overlapping-chat-overlay'
    await ui('window.pluginFixture.chatOverlay("overlap")')
    await until(() => !browserView.getVisible(), 'Overlapping chat popup did not cover the native browser')
    await capture('browser-overlapping-context.png')
    await ui('window.pluginFixture.chatOverlay(null)')
    await until(() => browserView.getVisible(), 'Closing the overlapping popup did not restore the native browser')
    stage = 'browser-real-composer-popovers'
    win.setBounds({ x: outsideDisplayX - 460, y: 0, width: 1400, height: 700 })
    await ui('window.pluginFixture.presentation({visible:true,layoutKey:"real-composer",besideChat:true,browserWidth:850,composer:true})')
    await until(() => ui('Boolean(document.querySelector("[data-fixture-composer] [aria-label=权限档位]")?.textContent.includes("完全访问"))'), 'Real composer permission read did not finish')
    await until(() => browserView.getBounds().width > 800 && browserView.getVisible(), 'Browser app did not resize around its native viewport')
    await request(browserFrame, 'browser', 'setBounds', { bounds: { x: 320, y: 45, width: 530, height: 465 } })
    await until(() => browserView.getBounds().x >= 750 && browserView.getVisible(), 'Native page viewport did not move within its app container')
    visibilityChanges.length = 0
    for (const [label, panel] of [['权限档位', '权限档位菜单'], ['上下文占用：', '上下文估算浮层'], ['模型与推理设置', '模型选择器'], ['添加到这条消息', '添加菜单']]) {
      await ui(`document.querySelector('[data-fixture-composer] [aria-label^="${label}"]').click()`)
      await until(() => ui(`Boolean(document.querySelector('[data-screen-label="${panel}"]'))`), `${panel} did not open`)
      const popup = await ui(`document.querySelector('[data-screen-label="${panel}"]').getBoundingClientRect().toJSON()`)
      assert.ok(popup.right < browserView.getBounds().x, `${panel} must stay outside the actual native page: ${JSON.stringify(popup)}`)
      await capture(`browser-composer-${panel}.png`)
      await ui(`document.querySelector('[data-fixture-composer] [aria-label^="${label}"]').click()`)
      await until(() => ui(`!document.querySelector('[data-screen-label="${panel}"]')`), `${panel} did not close`)
    }
    await sleep(150)
    assert.equal(visibilityChanges.includes(false), false, 'Real composer popovers interrupted an unoccluded native page')
    stage = 'browser-popover-scroll-stability'
    win.setBounds({ x: outsideDisplayX - 1260, y: 0, width: 2200, height: 1000 })
    await ui('window.pluginFixture.presentation({visible:true,layoutKey:"scroll-stability",scrollLayout:true})')
    await until(async () => await ui('Boolean(document.querySelector("[data-fixture-split]"))') && browserView.getBounds().width >= 890 && browserView.getVisible(), 'Split layout did not mount its natural browser viewport')
    await until(async () => Boolean(frame()) && await frame().executeJavaScript('Boolean(document.querySelector("input"))'), 'Browser frame did not remount')
    const scrollMetrics = async () => ({
      host: await ui('({x:scrollX,y:scrollY,width:document.documentElement.clientWidth,height:document.documentElement.clientHeight,scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight})'),
      viewport: browserView.getBounds(), visible: browserView.getVisible(), zoom: browserView.webContents.getZoomFactor(),
      page: await browserView.webContents.executeJavaScript('({x:scrollX,y:scrollY,width:innerWidth,height:innerHeight,scrollWidth:document.scrollingElement.scrollWidth,scrollHeight:document.scrollingElement.scrollHeight})'),
    })
    const scrollTrace: unknown[] = []
    for (const [windowWidth, interfaceZoom, browserPaneWidth] of [[2200, 1, 900], [1000, 1, 660], [1100, 1.1, 660], [1300, 1.3, 660]]) {
      win.setBounds({ x: outsideDisplayX - 1260, y: 0, width: windowWidth, height: 1000 })
      await ui(`window.pluginFixture.presentation({visible:true,layoutKey:"scroll-stability",scrollLayout:true,browserPaneWidth:${browserPaneWidth}})`)
      win.webContents.setZoomFactor(interfaceZoom)
      await sleep(250)
      await browserView.webContents.executeJavaScript('scrollTo(4,800)')
      await sleep(100)
      for (const [label, panel] of [['权限档位', '权限档位菜单'], ['上下文占用：', '上下文估算浮层'], ['模型与推理设置', '模型选择器'], ['添加到这条消息', '添加菜单']]) {
        const before = await scrollMetrics()
        visibilityChanges.length = 0
        const click = `(()=>{const b=document.querySelector('[data-fixture-composer] [aria-label^="${label}"]');b.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));b.focus();b.click()})()`
        await ui(click)
        await until(() => ui(`Boolean(document.querySelector('[data-screen-label="${panel}"]'))`), `${panel} did not open for scroll testing`)
        const geometry = await ui(`({popup:document.querySelector('[data-screen-label="${panel}"]').getBoundingClientRect().toJSON(),column:document.querySelector('[data-surface="chat"]').getBoundingClientRect().toJSON()})`)
        assert.ok(geometry.popup.left >= geometry.column.left && geometry.popup.right <= geometry.column.right, `${panel} crossed the conversation column: ${JSON.stringify(geometry)}`)
        if (windowWidth === 1000 && (label === '权限档位' || label === '上下文占用：')) await capture(`browser-narrow-${panel}.png`)
        await sleep(120)
        const opened = await scrollMetrics()
        await ui(click)
        await sleep(120)
        const closed = await scrollMetrics()
        scrollTrace.push({ windowWidth, interfaceZoom, label, before, opened, closed })
        await fs.writeFile(path.join(directory, 'scroll-metrics.json'), JSON.stringify(scrollTrace, null, 2))
        assert.deepEqual(opened, before, `${panel} changed scroll or viewport metrics on open at ${interfaceZoom}`)
        assert.deepEqual(closed, before, `${panel} changed scroll or viewport metrics on close at ${interfaceZoom}`)
        assert.equal(visibilityChanges.includes(false), false, `${panel} briefly hid the native browser during a toggle`)
      }
    }
    win.webContents.setZoomFactor(1)
  } finally { browserView.setVisible = originalSetVisible }
  win.setBounds({ x: outsideDisplayX, y: 0, width: 940, height: 640 })
  await ui('window.pluginFixture.presentation({visible:true,layoutKey:"after-chat-overlay",narrow:false})')
  await until(() => browserView.getBounds().x < 430 && browserView.getVisible(), 'Browser did not restore its original layout')
  await until(async () => Boolean(frame()) && await frame().executeJavaScript('Boolean(document.querySelector("input"))'), 'Browser frame did not restore after scroll testing')
  browserFrame = frame()
  await browserFrame.executeJavaScript(`document.querySelector('[aria-label="更多"]').click()`)
  await until(() => !getBrowserWorkbenchHost().getState().visible, 'Browser menu failed to cover its native view')
  await capture('browser-menu.png')
  await browserFrame.executeJavaScript(`document.querySelector('[aria-label="更多"]').click()`)
  await ui('window.pluginFixture.presentation({visible:false,layoutKey:"hidden",narrow:false})')
  await until(() => !getBrowserWorkbenchHost().getState().visible, 'Hidden plugin left a native view visible')
  await ui('window.pluginFixture.presentation({visible:true,layoutKey:"visible",narrow:false})')
  await until(() => getBrowserWorkbenchHost().getState().visible, 'Visible plugin did not restore its native view')
  const staleBrowser = await ui('window.pluginFixture.target()')
  stage = 'browser-update'
  await manager.updateDirectory(browserPackage.id, path.join(directory, 'browser'))
  stage = 'browser-stale-check'
  assert.equal((await ui(`window.pluginFixture.stale(${JSON.stringify(staleBrowser)})`)).ok, false)
  assert.equal(getBrowserWorkbenchHost().getState().visible, false)
  stage = 'browser-reopen'
  const updatedDocument = await ui('window.pluginFixture.open("browser")')
  await until(async () => frame()?.url === updatedDocument.url && await frame().executeJavaScript('Boolean(document.querySelector("input"))'), 'Updated package did not reopen')
  const reopened = await request<{ tabs: unknown[] }>(frame(), 'browser', 'getState')
  assert.equal(reopened.tabs.length, 1)
  stage = 'browser-headless-handoff'
  await runBrowserHandoffUi({ win, frame: frame(), project, sessionId: session.id, workspacePath: workspace.path, url: url + 'handoff', capture })
  stage = 'terminal-package-ui'
  const terminalDocument = await ui('window.pluginFixture.open("terminal")')
  await until(async () => frame()?.url === terminalDocument.url && await frame().executeJavaScript('document.body?.textContent?.includes("还没有终端实例") === true'), 'Installed terminal UI did not load')
  const terminalFrame = frame()
  await capture('terminal-empty.png')
  await terminalFrame.executeJavaScript(`([...document.querySelectorAll('button')].find(button=>button.textContent==='新建终端')).click()`)
  await until(() => terminals!.getState().sessions[0]?.status === 'running', 'Real native terminal did not start from the package')
  await until(() => terminalFrame.executeJavaScript('Boolean(document.querySelector(".xterm-helper-textarea"))'), 'Original xterm canvas did not mount')
  const terminalId = terminals.getState().sessions[0]!.id
  await request(terminalFrame, 'terminal', 'input', { id: terminalId, data: 'Write-Output ("HBS_PLUGIN_" + (6 * 7))\r' })
  let output = ''
  await until(async () => { const value = await request<HbsTerminalOutput>(terminalFrame, 'terminal', 'readOutput', { id: terminalId, offset: 0 }); output = Buffer.from(value.data).toString('utf8'); return output.includes('HBS_PLUGIN_42') }, 'PTY result did not return through the installed public bridge')
  await request(terminalFrame, 'terminal', 'resize', { id: terminalId, columns: 94, rows: 28 })
  await capture('terminal.png')
  await terminalFrame.executeJavaScript(`document.querySelector('[aria-label="切换终端实例"]').click()`)
  await capture('terminal-menu.png')
  await terminalFrame.executeJavaScript(`document.querySelector('[aria-label="切换终端实例"]').click()`)
  const staleTerminal = await ui('window.pluginFixture.target()')
  await manager.setEnabled(terminalPackage.id, false)
  assert.equal((await ui(`window.pluginFixture.stale(${JSON.stringify(staleTerminal)})`)).ok, false)
  assert.equal(terminals.getState().sessions[0]?.id, terminalId)
  await manager.setEnabled(terminalPackage.id, true)
  const restoredDocument = await ui('window.pluginFixture.open("terminal")')
  await until(async () => frame()?.url === restoredDocument.url && await frame().executeJavaScript('Boolean(document.querySelector(".xterm-helper-textarea"))'), 'Re-enabled terminal did not resume its preserved output')
  const restored = await request<HbsTerminalState>(frame(), 'terminal', 'getState')
  assert.equal(restored.sessions[0]?.id, terminalId)
  await request(frame(), 'terminal', 'close', { id: terminalId })
  await until(() => terminals!.getState().sessions[0]?.status === 'exited', 'Native terminal did not confirm its exit')
  await request(frame(), 'terminal', 'remove', { id: terminalId })
  assert.equal(terminals.getState().sessions.length, 0)
  assert.equal((await manager.list()).extensions.find(entry => entry.id === terminalPackage.id)?.hasData, false)
  const removedTerminal = await manager.uninstall(terminalPackage.id)
  assert.equal(removedTerminal.retained?.some(entry => entry.id === terminalPackage.id) ?? false, false)
  assert.ok((await manager.uninstalledPackageIds()).includes(terminalPackage.packageId))
  const reinstalled = await manager.installDirectory(path.join(directory, 'terminal'))
  assert.notEqual(reinstalled.id, terminalPackage.id)
  assert.equal(reinstalled.packageId, terminalPackage.packageId)
  assert.equal(reinstalled.enabled, true)
  assert.equal((await ui(`window.pluginFixture.stale(${JSON.stringify(staleTerminal)})`)).ok, false)
  const reinstalledDocument = await ui(`window.pluginFixture.open("terminal", ${JSON.stringify(reinstalled.id)})`)
  await until(async () => frame()?.url === reinstalledDocument.url && await frame().executeJavaScript('document.body?.textContent?.includes("还没有终端实例") === true'), 'Reinstalled terminal UI did not open under its new identity')
  assert.equal((await request<HbsTerminalState>(frame(), 'terminal', 'getState')).sessions.length, 0)
  stage = 'diff-package-ui'
  await ui(`window.pluginFixture.presentation(${JSON.stringify({ visible: true, workspacePath: workspace.path, workspaceName: workspace.name, selectedPath: 'greeting.ts', expanded: false, refreshToken: 1 })})`)
  const diffDocument = await ui('window.pluginFixture.open("diff")')
  await until(async () => frame()?.url === diffDocument.url && await frame().executeJavaScript('document.body?.textContent?.includes("Welcome,") === true'), 'Installed Diff UI did not render the real Git patch')
  const diffFrame = frame()
  assert.deepEqual(await diffFrame.executeJavaScript('({origin:window.origin,preload:typeof window.workbench,parent:(()=>{try{return Boolean(parent.document)}catch{return false}})()})'), { origin: 'null', preload: 'undefined', parent: false })
  await capture('diff-compact.png')
  await ui(`window.pluginFixture.presentation(${JSON.stringify({ visible: true, workspacePath: workspace.path, workspaceName: workspace.name, selectedPath: 'greeting.ts', expanded: true, sidebarWidth: 252, sidebarCollapsed: false, refreshToken: 1 })})`)
  await until(() => diffFrame.executeJavaScript('Boolean(document.querySelector(".diff-sidebar")) && document.body.textContent.includes("待审阅")'), 'Diff expanded sidebar did not render')
  await capture('diff-expanded.png')
  await diffFrame.executeJavaScript(`document.querySelector('[aria-label="更多"]').click()`)
  await until(() => diffFrame.executeJavaScript('Boolean(document.querySelector("[data-screen-label=文件右键菜单]"))'), 'Diff actions did not open')
  await capture('diff-menu.png')
  await diffFrame.executeJavaScript(`([...document.querySelectorAll('button')].find(button=>button.textContent==='并排对比')).click()`)
  await capture('diff-split.png')
  await diffFrame.executeJavaScript(`([...document.querySelectorAll('button')].find(button=>button.textContent==='丢弃')).click()`)
  // Keep the observer's file handle out of the Host's atomic replacement window.
  await until(() => readFileSync(path.join(workspace.path, 'greeting.ts'), 'utf8').includes('Hello,'), 'Diff discard did not use the real Git owner')
  const clean = await request<WorkspaceGitReviewSnapshot>(diffFrame, 'git-review', 'read')
  assert.equal(clean.files.length, 0)
  stage = 'renamed-diff-public-commit'
  await fs.writeFile(path.join(workspace.path, 'greeting.ts'), edited)
  const toStage = await request<WorkspaceGitReviewSnapshot>(diffFrame, 'git-review', 'read')
  await request(diffFrame, 'git-review', 'mutate', { expectedRevision: toStage.revision, action: 'stage' })
  await ui(`window.pluginFixture.presentation(${JSON.stringify({ visible: true, workspacePath: workspace.path, workspaceName: workspace.name, expanded: true, sidebarWidth: 252, refreshToken: 2 })})`)
  await diffFrame.executeJavaScript(`([...document.querySelectorAll('button')].find(button=>button.textContent?.trim()==='提交…')).click()`)
  await until(() => ui('Boolean(document.querySelector("[data-screen-label=变更与提交] textarea"))'), 'Renamed package did not open the public Host commit UI')
  await ui(`(()=>{const textarea=document.querySelector('[data-screen-label="变更与提交"] textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(textarea,'Commit through public plugin interface');textarea.dispatchEvent(new Event('input',{bubbles:true}));})()`)
  await until(() => ui(`([...document.querySelectorAll('[data-screen-label="变更与提交"] button')].some(button=>button.textContent.trim()==='提交'&&button.getAttribute('aria-disabled')==='false'))`), 'Public commit did not become available')
  await capture('diff-public-commit.png')
  await ui(`([...document.querySelectorAll('[data-screen-label="变更与提交"] button')].find(button=>button.textContent.trim()==='提交')).click()`)
  await until(async () => (await git(['log', '-1', '--format=%s'])).trim() === 'Commit through public plugin interface', 'Public popup did not commit through the bound Git owner')
  await until(() => ui('!document.querySelector("[data-screen-label=变更与提交]")'), 'Completed public commit popup remained open')
  const staleDiff = await ui('window.pluginFixture.target()')
  await manager.setEnabled(diffPackage.id, false)
  assert.equal((await ui(`window.pluginFixture.stale(${JSON.stringify(staleDiff)})`)).ok, false)
  assert.ok((await fs.readdir(path.join(workspace.path, '.hongbaoshu'))).length > 0, 'Discard recovery remains workspace-owned')
  assert.deepEqual(messages.filter(message => message.startsWith('Uncaught')), [], 'Installed page lifecycle must not leave uncaught rejections')
  await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify({ ok: true, stage: 'complete', messages, terminalResult: output.includes('HBS_PLUGIN_42') }))
}).catch(async error => {
  const diagnostic = await frame()?.executeJavaScript('({url:location.href,text:document.body.innerText,rect:document.body.getBoundingClientRect().toJSON(),root:document.querySelector("#root")?.getBoundingClientRect().toJSON()})').catch(() => null)
  const views = await Promise.all((win?.contentView.children ?? []).filter((view): view is WebContentsView => view instanceof WebContentsView).map(async view => ({
    bounds: view.getBounds(), visible: view.getVisible(), url: view.webContents.getURL(),
    page: await view.webContents.executeJavaScript('({hidden:document.hidden,visibility:document.visibilityState,innerWidth,innerHeight})').catch(() => null),
  })))
  await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify({ ok: false, stage, messages, error: String(error), stack: error?.stack, diagnostic, views, browser: getBrowserWorkbenchHost().getState(), terminals: terminals?.getState() }))
}).finally(async () => {
  clearTimeout(timeout)
  await terminals?.dispose().catch(() => {})
  await new Promise<void>(resolve => server.close(() => resolve()))
  await closeDatabase(); win?.destroy(); app.exit()
})
