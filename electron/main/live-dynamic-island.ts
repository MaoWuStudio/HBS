// SPDX-License-Identifier: MPL-2.0
import { app, BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { LIVE_ISLAND_IPC as channels, liveIslandScale, type LiveIslandBounds } from '@shared/live/liveIslandState'
import { assertHostPinnedMainFrame, installHostPinnedTopLevelNavigationGuard, type HostPinnedAppLocation } from '../ipc/runtime/host-pinned-app-trust'
import { livePerception as live, liveRecord } from '../services/voice/live-perception-coordinator'

export function registerLiveIsland(
  main: () => BrowserWindow | null, location: HostPinnedAppLocation, control: (raw: unknown) => Promise<boolean | undefined>,
) {
  let island: BrowserWindow | null = null
  let reply: BrowserWindow | null = null
  let replyReady = false
  let lastReply = ''
  let boundMain: BrowserWindow | null = null
  let ready = false
  let area: Electron.Rectangle | undefined
  let size: LiveIslandBounds | undefined
  const events = ['focus', 'blur', 'minimize', 'restore', 'show', 'hide', 'closed'] as const
  function bindMain(next: BrowserWindow | null) {
    if (boundMain === next) return
    const previous: NodeJS.EventEmitter | null = boundMain
    for (const event of events) previous?.removeListener(event, publish)
    previous?.removeListener('move', updateDisplay)
    boundMain = next
    const current: NodeJS.EventEmitter | null = next
    for (const event of events) current?.on(event, publish)
    current?.on('move', updateDisplay)
    if (current) updateDisplay()
  }
  function snapshot() {
    return { ...live.snapshot(), hostVisible: !!island && !island.isDestroyed() && island.isVisible(),
      ...(area && { islandArea: { width: area.width, height: area.height } }) }
  }

  function updateDisplay() {
    const { bounds, workArea } = boundMain && !boundMain.isDestroyed()
      ? screen.getDisplayMatching(boundMain.isMinimized() ? boundMain.getNormalBounds() : boundMain.getBounds())
      : screen.getPrimaryDisplay()
    const y = Math.max(bounds.y + 8, workArea.y + 6)
    const height = Math.max(1, workArea.height - (y - workArea.y))
    if (area?.x === workArea.x && area.y === y && area.width === workArea.width && area.height === height) return
    area = { x: workArea.x, y, width: workArea.width, height }
    layout()
    layoutReply()
    if (island && ready && !island.isDestroyed()) island.webContents.send(channels.changed, snapshot())
  }

  function layout() {
    if (!island || island.isDestroyed() || !area) return
    // First paint includes the transparent stage insets. Subsequent reports are already scaled.
    const scale = liveIslandScale(area.width, area.height)
    const width = Math.min(area.width, Math.ceil(size?.width ?? 336 * scale))
    const height = Math.min(area.height, Math.ceil(size?.height ?? 56 * scale))
    const x = area.x + Math.floor((area.width - width) / 2)
    island.setBounds({ x, y: area.y, width, height })
    island.setIgnoreMouseEvents(!!size?.ignoreMouseEvents, { forward: true })
  }
  function createSurface() {
    const win = new BrowserWindow({
      show: false, frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
      backgroundColor: '#00000000', focusable: false, resizable: false, hasShadow: false, fullscreenable: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.js') },
    })
    win.setContentProtection(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    installHostPinnedTopLevelNavigationGuard(win.webContents, location)
    return win
  }

  function loadSurface(win: BrowserWindow, hash: string) {
    const url = new URL(location.kind === 'packaged-file' ? location.url : location.origin)
    url.hash = hash
    void win.loadURL(url.href).catch(() => { if (!win.isDestroyed()) win.destroy() })
  }

  // A reply must not resize the controls, take focus or intercept a canvas drag.
  function layoutReply() {
    if (!reply || reply.isDestroyed() || !area) return
    const scale = liveIslandScale(area.width, area.height)
    const width = Math.min(area.width, Math.ceil(352 * scale))
    const height = Math.min(area.height, Math.ceil(360 * scale))
    const x = area.x + Math.max(0, Math.round(area.width * 0.94) - width)
    const y = area.y + Math.max(0, Math.round(area.height * 0.92) - height)
    reply.setBounds({ x, y, width, height })
  }

  function publishReply(state: ReturnType<typeof snapshot>) {
    const { call } = state
    if (call?.screenReply === undefined || call.status === 'error') {
      if (reply && !reply.isDestroyed()) reply.destroy()
      reply = null
      return
    }
    const text = state.hostVisible ? call.screenReply : ''
    if (!reply && text) {
      const win = createSurface()
      reply = win
      replyReady = false
      lastReply = ''
      win.setIgnoreMouseEvents(true)
      layoutReply()
      win.webContents.on('did-finish-load', () => {
        if (reply !== win || win.isDestroyed()) return
        replyReady = true
        publishReply(snapshot())
      })
      win.once('closed', () => { if (reply === win) reply = null })
      loadSurface(win, 'live-screen-reply')
    }
    if (!reply || !replyReady || reply.isDestroyed() || reply.webContents.isDestroyed()) return
    if (lastReply !== text) {
      lastReply = text
      reply.webContents.send(channels.changed, state)
    }
    if (text && !reply.isVisible()) reply.showInactive()
    if (!text && reply.isVisible()) reply.hide()
  }

  function create() {
    updateDisplay()
    size = undefined
    const win = createSurface()
    island = win
    win.webContents.on('did-finish-load', () => {
      if (island !== win || win.isDestroyed()) return
      ready = true
      publish()
    })
    win.once('closed', () => {
      if (island !== win) return
      island = null
      ready = false
      if (boundMain && !boundMain.isDestroyed()) boundMain.webContents.send(channels.changed, snapshot())
    })
    layout()
    loadSurface(win, 'live-island')
  }

  function publish() {
    const win = main()
    bindMain(win && !win.isDestroyed() ? win : null)
    const mainWindowFocused = Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused())
    if (live.snapshot().phase === 'idle' || mainWindowFocused) {
      if (island && !island.isDestroyed() && island.isVisible()) island.hide()
    } else if (!island) create()
    else if (ready && !island.isDestroyed() && !island.isVisible()) island.showInactive()
    const state = snapshot()
    publishReply(state)
    for (const target of [boundMain, island]) {
      if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) target.webContents.send(channels.changed, state)
    }
  }
  bindMain(main())
  const unsubscribe = live.subscribe(publish)
  screen.on('display-metrics-changed', updateDisplay)
  screen.on('display-removed', updateDisplay)
  screen.on('display-added', updateDisplay)

  function trusted(event: IpcMainInvokeEvent) {
    assertHostPinnedMainFrame(event, event.sender === island?.webContents ? () => island : main, location)
  }
  ipcMain.handle(channels.get, event => {
    if (event.sender === reply?.webContents) assertHostPinnedMainFrame(event, () => reply, location)
    else trusted(event)
    return snapshot()
  })
  ipcMain.handle(channels.preview, event => { trusted(event); return live.preview() })
  ipcMain.handle(channels.bounds, (event, raw: unknown) => {
    trusted(event)
    if (!liveRecord(raw) || typeof raw.width !== 'number' || typeof raw.height !== 'number'
      || ![raw.width, raw.height].every(n => Number.isFinite(n) && n > 0)) throw new TypeError('live_island_bounds_invalid')
    size = { width: raw.width, height: raw.height, ignoreMouseEvents: raw.ignoreMouseEvents === true }
    layout()
  })
  ipcMain.handle(channels.control, (event, raw: unknown) => { trusted(event); return control(raw) })
  app.once('will-quit', () => {
    unsubscribe()
    bindMain(null)
    reply?.destroy()
    island?.destroy()
    screen.off('display-metrics-changed', updateDisplay)
    screen.off('display-removed', updateDisplay)
    screen.off('display-added', updateDisplay)
  })
  return { rebind: publish, window: () => island }
}
