// SPDX-License-Identifier: MPL-2.0
import { armVoiceVideo, liveDocumentSignal } from '../ipc/runtime/live-video-grant'
import { loadConfig } from '../services/config/config-store'
import type { BrowserWindow } from 'electron'
import { LIVE_ISLAND_IPC as channels, type LiveIslandControlAction } from '@shared/live/liveIslandState'
import { WORKBENCH_NOTIFICATION_OPEN_CHANNEL } from '@shared/contracts/workbenchNotifications'
import { livePerception as live, liveRecord } from '../services/voice/live-perception-coordinator'
import { bindLiveShareAudio } from '../services/voice/live-share-audio'
import { liveVoiceSessionManager } from '../services/voice/live-voice-session-service'
import { installWatchTransport } from '../services/voice/live-watch'
import { getComputerUseService } from '../services/computer-use/computer-use-service'

let detachCurrent: (() => void) | undefined

/** Owns the process-level commands. Window lifetime and positioning belong to the island. */
export function bindLiveDesktop(main: () => BrowserWindow | null, focus: () => void) {
  detachCurrent?.()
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
    const holder = desktop.getState()
    if (holder.sessionId !== sessionId) return false
    const owner = main()
    const page = owner && !owner.isDestroyed() ? liveDocumentSignal(owner.webContents) : undefined
    const result = await desktop[action](sessionId)
    if (result.requiresContinuationTurn) {
      // resume() releases a finished lease. As in the in-window capsule,
      // continue the task in the root chat, not the retired helper.
      if (!page || page.aborted || detachCurrent !== dispose || !owner || main() !== owner
        || owner.isDestroyed() || owner.webContents.isDestroyed()) return false
      const continuation: LiveIslandControlAction = { type: 'continue-desktop-session', sessionId: holder.rootSessionId ?? sessionId }
      owner.webContents.send(channels.command, continuation)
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
  // Enumerating an audio window can outlive a newer choice, a mute, or a
  // replacement grant for the very same monitor.
  let pendingAudioWindow: symbol | undefined
  live.controlVideo = (callId, request, explicit) => {
    const win = main()
    const call = live.activeCall
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || call?.callId !== callId) return
    const owner = win.webContents
    pendingAudioWindow = undefined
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
  function cancelVideoSelection(callId: string) {
    pendingAudioWindow = undefined
    const contents = main()?.webContents
    if (contents) armVoiceVideo(contents, callId)
  }
  async function controlCommand(raw: unknown) {
    if (detachCurrent !== dispose) return false
    if (!liveRecord(raw)) return false
    const { activeCall: call, activeWatch: watch } = live
    switch (raw.type) {
      case 'toggle-share-audio':
        if (!call || raw.callId !== call.callId) return false
        pendingAudioWindow = undefined
        return live.setShareAudio(call.callId, !call.shareAudioEnabled)
      case 'set-share-audio': {
        if (!call || raw.callId !== call.callId || typeof raw.enabled !== 'boolean') return false
        const windowId = raw.windowId
        if (windowId != null) {
          if (call.videoSourceKind !== 'screen' || typeof windowId !== 'string' || !/^hwnd:0x[0-9a-f]+$/u.test(windowId)) return false
          const owner = main()
          if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return false
          const page = liveDocumentSignal(owner.webContents)
          const session = call.owner.sessionId
          const monitor = live.latest(session, call.callId)?.monitorId
          const grant = monitor && live.guideSource(session, monitor)?.grant
          if (!monitor || !grant) return false
          const request = Symbol()
          pendingAudioWindow = request
          const current = () => {
            const active = live.activeCall
            return pendingAudioWindow === request && detachCurrent === dispose && !page.aborted
              && main() === owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()
              && active?.callId === call.callId && active.shareAudioEnabled === call.shareAudioEnabled
              && active.shareAudioWindowId === call.shareAudioWindowId
              && live.guideSource(session, monitor)?.grant === grant
          }
          const { desktopCapturer } = await import('electron')
          if (!current()) return false
          const windows = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })
          if (!current() || !windows.some(item => item.id.split(':')[1] === BigInt(windowId.slice(5)).toString())) return false
        }
        pendingAudioWindow = undefined
        return live.setShareAudio(call.callId, raw.enabled, windowId)
      }
      case 'toggle-mic': case 'toggle-speaker': case 'toggle-screen-replies': case 'hangup': case 'stop-video': case 'open-video-picker': {
        if (!call || raw.callId !== call.callId) return false
        if (raw.type === 'open-video-picker' && call.videoAvailable === false) return false
        if (raw.type === 'stop-video' || raw.type === 'open-video-picker' || raw.type === 'hangup') {
          cancelVideoSelection(call.callId)
        }
        if (raw.type === 'open-video-picker') {
          focus()
          main()?.webContents.send(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, {
            sessionId: call.owner.sessionId,
            pluginId: call.owner.pluginId,
            appId: call.owner.appId,
          })
        }
        const action: LiveIslandControlAction = { type: raw.type, callId: call.callId }
        main()?.webContents.send(channels.command, action)
        if (raw.type === 'hangup') await live.hangup(call.callId)
        return true
      }
      case 'stop-watch':
        if (!watch || raw.watchId !== watch.watchId) return false
        live.stopWatch()
        return true
      case 'pause-desktop': case 'resume-desktop': case 'stop-desktop': {
        const control = desktop.getState()
        if (!control.sessionId || raw.sessionId !== control.sessionId) return false
        if (raw.type !== 'stop-desktop') return live.controlDesktop?.(control.sessionId, raw.type === 'pause-desktop' ? 'pause' : 'resume')
        await desktop.stop(control.sessionId)
        return true
      }
      case 'focus-owner-session': {
        const sessionId = raw.sessionId
        const owner = [call?.owner, watch?.owner].find(
          o => o && (o.sessionId === sessionId || (sessionId === '' && o === call?.owner)),
        )
        if (typeof sessionId !== 'string' || (!owner && sessionId !== desktop.getState().sessionId)) return false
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
          cancelVideoSelection(call.callId)
          const hangup: LiveIslandControlAction = { type: 'hangup', callId: call.callId }
          main()?.webContents.send(channels.command, hangup)
          await live.hangup(call.callId)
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

  function dispose() {
    if (detachCurrent !== dispose) return
    detachCurrent = undefined
    live.onRelease = undefined
    live.interruptDesktop = undefined
    live.controlVideo = undefined
    live.stopScroll = undefined
    live.controlDesktop = undefined
    live.yieldDesktop = undefined
    live.windowPreparation.prepareWindow = undefined
    live.pauseDesktop = undefined
    live.replacePausedDesktop = undefined
    detachAudio()
    detach()
    detachWatch()
  }
  detachCurrent = dispose
  return { control: controlCommand, dispose }
}
