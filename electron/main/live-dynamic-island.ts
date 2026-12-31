// SPDX-License-Identifier: MPL-2.0
import { armVoiceVideo } from '../ipc/runtime/live-video-grant'
import { loadConfig } from '../services/config/config-store'
import { app, BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { LIVE_ISLAND_IPC as channels, liveIslandScale, type LiveIslandBounds, type LiveIslandControlAction } from '@shared/live/liveIslandState'
import { WORKBENCH_NOTIFICATION_OPEN_CHANNEL } from '@shared/contracts/workbenchNotifications'
import { assertHostPinnedMainFrame, installHostPinnedTopLevelNavigationGuard, type HostPinnedAppLocation } from '../ipc/runtime/host-pinned-app-trust'
import { livePerception as live, liveRecord } from '../services/voice/live-perception-coordinator'
import { bindLiveShareAudio } from '../services/voice/live-share-audio'
import { liveVoiceSessionManager } from '../services/voice/live-voice-session-service'
import { installWatchTransport } from '../services/voice/live-watch'
import { getComputerUseService } from '../services/computer-use/computer-use-service'

export function registerLiveIsland(main: () => BrowserWindow | null, location: HostPinnedAppLocation, focus: () => void) {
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
  const desktop = getComputerUseService()
  const detachAudio = bindLiveShareAudio(live, (id, pcm, rate) => liveVoiceSessionManager.sendWatchAudio(id, pcm, rate))
  const detach = desktop.subscribeState(state => live.setDesktop(state))
  live.onRelease = owner => { void desktop.stop(owner.sessionId) }
  live.interruptDesktop = owner => desktop.interrupt(owner.rootSessionId)
  live.yieldDesktop = sessionId => desktop.yieldToSteering(sessionId)
  live.windowPreparation.prepareWindow = id => desktop.prepareVoiceWindow(id)
  live.pauseDesktop = sessionId => desktop.pause(sessionId, true)
  live.replacePausedDesktop = async sessionId => {
    // The new instruction supplies its own turn. Do not also start a continuation.
    const result = await desktop.resume(sessionId)
    return result.requiresContinuationTurn || result.snapshot.status === 'running'
  }
  live.stopScroll = sessionId => desktop.controlScroll(sessionId, 'stop')
  live.controlDesktop = async (sessionId, action) => {
    const holder = live.snapshot().desktopControl
    if (!holder || holder.sessionId !== sessionId) return false
    const result = await desktop[action](sessionId)
    if (result.requiresContinuationTurn) {
      // resume() releases a finished lease. As in the in-window capsule,
      // continue the task in the root chat, not the retired helper.
      const win = main()
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
      const continuation: LiveIslandControlAction = { type: 'continue-desktop-session', sessionId: holder.rootSessionId ?? sessionId }
      win.webContents.send(channels.command, continuation)
      return true
    }
    return result.snapshot.sessionId === sessionId && result.snapshot.status === (action === 'pause' ? 'paused' : 'running')
  }
  const detachWatch = installWatchTransport(packet => {
    const win = main()
    if (!win || win.isDestroyed()) {
      if (packet.type !== 'close') throw new Error('watch_media_unavailable')
      return
    }
    win.webContents.send(channels.watchPacket, packet)
  })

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
  live.controlVideo = (callId, request, explicit) => {
    const win = main()
    const call = live.snapshot().call
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || call?.callId !== callId) return
    const owner = win.webContents
    const target = request.action === 'stop' || request.action === 'open_picker' ? undefined : request
    const voiceToken = armVoiceVideo(owner, callId,
      explicit && loadConfig().voiceSettings?.live?.voiceAutoStartVideo === true ? target : undefined)
    if (request.action !== 'stop' && !voiceToken) {
      focus()
      owner.send(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, {
        sessionId: call.owner.sessionId, pluginId: call.owner.pluginId, appId: call.owner.appId,
      })
    }
    const command: LiveIslandControlAction = target
      ? { type: 'request-video', callId, request: target, ...(voiceToken ? { voiceToken } : {}) }
      : { type: request.action === 'stop' ? 'stop-video' : 'open-video-picker', callId }
    owner.send(channels.command, command)
    if (request.action === 'stop') return '已停止共享画面。'
    if (!target) return '请选择要共享的画面。'
    return voiceToken ? '正在请求共享画面，若出现选择或授权提示请点按确认。' : '请在界面确认共享目标，点击允许本次即可开启。'
  }
  async function actLiveIsland(raw: unknown) {
    if (!liveRecord(raw)) return false
    const { call, watch, desktopControl: control } = live.snapshot()
    switch (raw.type) {
      case 'toggle-share-audio':
        return !!call && raw.callId === call.callId && live.setShareAudio(call.callId, !call.shareAudioEnabled)
      case 'set-share-audio': {
        if (!call || raw.callId !== call.callId || typeof raw.enabled !== 'boolean') return false
        const windowId = raw.windowId
        if (windowId != null) {
          if (call.videoSourceKind !== 'screen' || typeof windowId !== 'string' || !/^hwnd:0x[0-9a-f]+$/u.test(windowId)) return false
          const source = live.latest(call.owner.sessionId, call.callId)
          const { desktopCapturer } = await import('electron')
          const windows = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })
          if (!source?.monitorId || live.latest(call.owner.sessionId, call.callId)?.monitorId !== source.monitorId
            || !windows.some(item => item.id.split(':')[1] === BigInt(windowId.slice(5)).toString())) return false
        }
        return live.setShareAudio(call.callId, raw.enabled, windowId)
      }
      case 'toggle-mic': case 'toggle-speaker': case 'toggle-screen-replies': case 'hangup': case 'stop-video': case 'open-video-picker': {
        if (!call || raw.callId !== call.callId) return false
        if (raw.type === 'open-video-picker') {
          if (call.videoAvailable === false) return false
          focus()
          main()?.webContents.send(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, {
            sessionId: call.owner.sessionId,
            pluginId: call.owner.pluginId,
            appId: call.owner.appId,
          })
        }
        const action: LiveIslandControlAction = { type: raw.type, callId: call.callId }
        main()?.webContents.send(channels.command, action)
        if (raw.type === 'hangup') await liveVoiceSessionManager.stopSession(call.callId)
        return true
      }
      case 'stop-watch':
        if (!watch || raw.watchId !== watch.watchId) return false
        live.stopWatch()
        return true
      case 'pause-desktop': case 'resume-desktop': case 'stop-desktop':
        if (!control?.sessionId || raw.sessionId !== control.sessionId) return false
        if (raw.type !== 'stop-desktop') return live.controlDesktop?.(control.sessionId, raw.type === 'pause-desktop' ? 'pause' : 'resume')
        await desktop.stop(control.sessionId)
        return true
      case 'focus-owner-session': {
        const sessionId = raw.sessionId
        const owner = [call?.owner, watch?.owner].find(
          o => o && (o.sessionId === sessionId || (sessionId === '' && o === call?.owner)),
        )
        if (typeof sessionId !== 'string' || (!owner && sessionId !== control?.sessionId)) return false
        focus()
        const targetSessionId = sessionId || owner?.sessionId || ''
        if (targetSessionId) {
          main()?.webContents.send(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, {
            sessionId: targetSessionId,
            pluginId: owner?.pluginId,
            appId: owner?.appId,
          })
        }
        return true
      }
      case 'open-route': {
        if (typeof raw.route !== 'string' || !raw.route.startsWith('/')) return false
        if (typeof raw.hangupCallId === 'string' && call?.callId === raw.hangupCallId) {
          const hangup: LiveIslandControlAction = { type: 'hangup', callId: call.callId }
          main()?.webContents.send(channels.command, hangup)
          await liveVoiceSessionManager.stopSession(call.callId)
        }
        focus()
        const navigateAction: LiveIslandControlAction = { type: 'open-route', route: raw.route }
        main()?.webContents.send(channels.command, navigateAction)
        return true
      }
      case 'set-expanded':
        if (typeof raw.expanded !== 'boolean') return false
        live.setExpanded(raw.expanded)
        return true
      default: return false
    }
  }
  ipcMain.handle(channels.control, (event, raw: unknown) => { trusted(event); return actLiveIsland(raw) })
  app.once('will-quit', () => {
    live.controlVideo = undefined
    live.stopScroll = undefined
    live.controlDesktop = undefined
    live.yieldDesktop = undefined
    live.windowPreparation.prepareWindow = undefined
    live.pauseDesktop = undefined
    live.replacePausedDesktop = undefined
    detachAudio()
    unsubscribe()
    bindMain(null)
    detach()
    live.stopWatch()
    detachWatch()
    reply?.destroy()
    island?.destroy()
    screen.off('display-metrics-changed', updateDisplay)
    screen.off('display-removed', updateDisplay)
    screen.off('display-added', updateDisplay)
  })
  return { rebind: publish, window: () => island }
}
