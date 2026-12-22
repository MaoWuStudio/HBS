// SPDX-License-Identifier: MPL-2.0
// Real workbench, local Chromium page. Companion replaces only the extension
// peer with an in-process CDP endpoint, never touching a personal browser.
import { app, BrowserWindow, type WebContents, type WebContentsView } from 'electron'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserWorkbenchService } from '../../electron/services/browser/browser-workbench-service'
import { BrowserUserPreferencesStore } from '../../electron/services/browser/browser-user-preferences'
import { getExtensionManager } from '../../electron/services/extensions/extension-manager-instance'
import { ensureBrowserControlPlugin } from '../../electron/services/browser/browser-control-plugin'
import { CompanionService } from '../../electron/services/browser/companion/companion-service'
import { CompanionRegistry } from '../../electron/services/browser/companion/companion-registry'
import type { CompanionPeer } from '../../electron/services/browser/companion/companion-bridge'
import type { BrowserWorkbenchActionRequest, BrowserWorkbenchActionResult } from '../../shared/browser/browserWorkbench'

const [directory, port, bundle, samples] = process.argv.slice(2)
const url = 'http://127.0.0.1:' + Number(port)
app.setPath('userData', path.join(directory, 'profile'))
app.getAppPath = () => path.join(directory, 'application-code')
const rows: object[] = []
let callId = 0
const owner = () => ({ sessionId: 'benchmark', turnId: 'test', callId: String(++callId) })
let cdp = 0,
  attach = 0,
  newWindows = 0,
  approvals = 0
const authorize = async () => {
  approvals++
}
type Action = Omit<BrowserWorkbenchActionRequest, 'tabId'>
function instrument(contents: WebContents) {
  const debug = contents.debugger
  const send = debug.sendCommand.bind(debug),
    start = debug.attach.bind(debug)
  debug.sendCommand = (...args) => {
    cdp++
    return send(...args)
  }
  debug.attach = (version) => {
    attach++
    start(version)
  }
}
async function measure(
  mode: string,
  size: number,
  contents: WebContents,
  run: (request: Action) => Promise<BrowserWorkbenchActionResult>,
) {
  await delay(125)
  let count = 0
  for (const kind of ['css', 'role', 'snapshot']) {
    for (let i = -2; i < Number(samples); i++) {
      const open = i % 2 === 0
      const locator =
        kind === 'role' ? { role: 'button', name: open ? 'OpenMenu' : 'ChooseItem' } : { selector: open ? '#a' : '#b' }
      cdp = attach = newWindows = approvals = 0
      const start = Date.now(),
        t = performance.now()
      const result = await run(kind === 'snapshot' ? { action: 'snapshot' } : { action: 'click', locator })
      const ms = performance.now() - t
      assert.ok(result.ok, result.error ?? result.reasonCode)
      assert.equal(approvals, 1)
      let hitMs
      if (kind !== 'snapshot') {
        const text = await contents.executeJavaScript('document.querySelector("#state").textContent')
        const hit = /^CLICK(\d+)_(\d+)_(true|false)_(\d+)$/u.exec(text)
        assert.ok(hit)
        assert.equal(+hit[1], ++count)
        assert.equal(hit[2], open ? '1' : '2')
        assert.equal(hit[3], open ? 'false' : 'true')
        assert.equal(result.feedback?.pageTextChanged, true)
        hitMs = +hit[4] - start
      } else assert.ok(result.snapshot?.includes('OpenMenu'))
      if (i >= 0) rows.push({ mode, size, kind, ms, hitMs, cdp, attach, newWindows })
      await delay(25)
    }
  }
}
async function run() {
  await app.whenReady()
  app.on('browser-window-created', () => {
    newWindows++
  })
  fs.mkdirSync(app.getAppPath(), { recursive: true })
  const win = new BrowserWindow({ show: false, width: 1000, height: 760, opacity: 0, focusable: false, skipTaskbar: true })
  win.setIgnoreMouseEvents(true)
  await win.loadURL('about:blank')
  await getExtensionManager().installDirectory(bundle)
  assert.ok(await ensureBrowserControlPlugin())
  const browser = new BrowserWorkbenchService(() => win, {
    isEnabled: () => true,
    subscribeEnabled: () => () => {},
    preferences: new BrowserUserPreferencesStore(path.join(directory, 'profile', 'prefs.json')),
  })
  for (const size of [6, 1000]) {
    const page = url + '/?size=' + size
    const first = (await browser.open({ url: page, bounds: { x: 0, y: 0, width: 980, height: 700 } })).activeTabId!
    const view = win.contentView.children.find(
      (c) => 'webContents' in c && (c as WebContentsView).webContents.getURL() === page,
    ) as WebContentsView
    instrument(view.webContents)
    win.showInactive()
    const other = (await browser.createTab({ url: url + '/other' })).activeTabId!
    for (const mode of ['selected', 'background']) {
      browser.selectTab(mode === 'selected' ? first : other)
      await view.webContents.executeJavaScript('count=0;opened=false')
      await measure(mode, size, view.webContents, async (request) => {
        const current = owner()
        browser.beginControl(first, current, true)
        try {
          return await browser.performAction({ ...request, tabId: first }, undefined, () => {}, authorize)
        } finally {
          browser.completeControl(first, current.callId, request.action === 'snapshot')
        }
      })
    }
    browser.finishTurn('benchmark', 'test')
    browser.closeTab(other)
    browser.closeTab(first)
    const window = new BrowserWindow({
      show: false,
      webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
    })
    const contents = window.webContents
    await window.loadURL(page)
    instrument(contents)
    const registry = new CompanionRegistry({
      base: directory,
      bundle,
      home: directory,
      platform: 'linux',
      browserLocations: {},
      executable: process.execPath,
    })
    registry.statusAsync = async () => 'registered'
    const service = new CompanionService(
      registry,
      () => {},
      async () => {},
    )
    await service.request({ action: 'status' })
    const target = { engine: 'companion', profileId: 'bench', tabId: '1' } as const
    const peer = {
      close() {},
      async request(action: string, fields: Record<string, unknown> = {}) {
        if (action === 'attach') {
          contents.debugger.attach('1.3')
          return { targetId: (await contents.debugger.sendCommand('Target.getTargetInfo')).targetInfo.targetId }
        }
        if (action === 'release') {
          if (contents.debugger.isAttached()) contents.debugger.detach()
          return {}
        }
        assert.equal(action, 'cdp')
        return contents.debugger.sendCommand(
          String(fields.method),
          fields.params as object,
          fields.sessionId as string | undefined,
        )
      },
    } as CompanionPeer
    contents.debugger.on('message', (_event, method, params, sessionId) =>
      service.receive(peer, { kind: 'cdp_event', tabId: '1', method, params, sessionId: sessionId || undefined }),
    )
    service.receive(peer, {
      kind: 'profile',
      profileId: 'bench',
      browser: 'chrome',
      profileName: 'Test',
      allowNewTabs: false,
      tabs: [
        {
          tabId: '1',
          active: true,
          managed: false,
          windowId: 1,
          url: page,
          title: 'Test',
          phase: 'waiting',
          documentRevision: 0,
        },
      ],
    })
    await measure('companion', size, contents, (request) =>
      service.perform(target, { ...request, tabId: '1' }, () => {}, authorize, owner()),
    )
    service.finishTurn('benchmark', 'test')
    await delay(25)
    assert.equal(contents.debugger.isAttached(), false)
    service.close()
    window.destroy()
  }
  fs.writeFileSync(path.join(directory, 'electron.json'), JSON.stringify(rows))
  win.destroy()
}
function fail(e: unknown) {
  fs.writeFileSync(path.join(directory, 'error.log'), e instanceof Error ? (e.stack ?? e.message) : String(e))
  console.error(e)
  app.exit(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
run().then(() => app.exit(), fail)
