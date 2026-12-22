// SPDX-License-Identifier: MPL-2.0
import { matchLiveVideoSource } from '@shared/live/liveIslandState'
import { loadConfig } from '../../services/config/config-store'
import { livePerception } from '../../services/voice/live-perception-coordinator'
import { desktopCapturer, screen, type WebContents } from 'electron'
import type { LiveVideoSource } from '@shared/contracts/voiceRouting'
import { liveVoiceSessionManager } from '../../services/voice/live-voice-session-service'
import { pendingVideoGrant as pending, takeVoiceVideo, currentVoiceVideo } from './live-video-grant'

async function tab(callId: string) {
  const sessionId = liveVoiceSessionManager.videoOwner(callId)
  const { getBrowserWorkbenchHost } = await import('../../services/browser/browser-workbench-service')
  return getBrowserWorkbenchHost().liveVideoTab(sessionId)
}

async function desktopSources() {
  return desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })
}

function readPrimaryDisplayId(): string | undefined {
  try {
    const id = screen?.getPrimaryDisplay?.()?.id
    return id !== undefined && id !== null ? String(id) : undefined
  } catch {
    return undefined
  }
}

function monitorForDisplay(id: string) {
  if (id === readPrimaryDisplayId()) return 'monitor:primary'
  const display = screen.getAllDisplays().find(d => String(d.id) === id)
  if (!display) throw new Error('live_display_unavailable')
  const point = process.platform === 'win32' ? screen.dipToScreenPoint(display.bounds) : display.bounds
  return 'monitor:' + point.x + ',' + point.y
}

async function listLiveSources(callId: string, requireKnownPrimary = false): Promise<LiveVideoSource[]> {
  const active = await tab(callId).catch(() => undefined)
  const captured = await desktopSources().catch(() => [])
  const primaryDisplayId = readPrimaryDisplayId()
  const screens = captured
    .filter(source => source.id.startsWith('screen:'))
    .map(source => ({
      kind: 'screen' as const,
      id: source.id,
      name: source.name,
      primary: primaryDisplayId !== undefined && source.display_id === primaryDisplayId,
    }))
  if (!requireKnownPrimary && screens.length > 0 && !screens.some(item => item.primary)) {
    screens[0] = { ...screens[0]!, primary: true }
  }
  screens.sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)))
  const list: LiveVideoSource[] = [...screens]
  if (active) list.push({ kind: 'browser', id: active.id, name: active.name })
  for (const source of captured) {
    if (source.id.startsWith('window:')) list.push({ kind: 'window', id: source.id, name: source.name })
  }
  return list
}

export async function liveSources(owner: WebContents, raw: unknown): Promise<LiveVideoSource[]> {
  if (!raw || typeof raw !== 'object' || !('callId' in raw) || typeof raw.callId !== 'string') throw new Error('live_sources_invalid')
  const callId = raw.callId
  const previous = pending.get(owner)
  // The renderer may finish releasing a share after the call was archived.
  // A late release must never revoke the next call's grant.
  if ('source' in raw && raw.source === null) {
    if (previous?.callId === callId) {
      pending.delete(owner)
      owner.session.setDisplayMediaRequestHandler(null)
    }
    return []
  }
  liveVoiceSessionManager.videoOwner(callId)
  pending.delete(owner)
  if (!('source' in raw)) return listLiveSources(callId)
  const source = raw.source
  if (!source || typeof source !== 'object' || !('kind' in source) || !('id' in source) || typeof source.id !== 'string'
    || !source.id || (source.kind !== 'camera' && source.kind !== 'browser' && source.kind !== 'window' && source.kind !== 'screen')) {
    throw new Error('live_source_invalid')
  }
  const voiceToken = 'voiceToken' in raw && typeof raw.voiceToken === 'string' ? raw.voiceToken : undefined
  if ('desktopFallback' in raw && raw.desktopFallback === true) {
    if (!previous || previous.desktopFallback || !voiceToken || previous.voiceToken !== voiceToken
      || previous.callId !== callId || previous.id !== source.id || previous.kind !== source.kind
      || (source.kind !== 'screen' && source.kind !== 'window')) throw new Error('live_source_requires_user_activation')
    const target = (await desktopSources()).find(item => item.id === source.id && item.id.startsWith(source.kind + ':'))
    previous.check()
    if (!target || owner.isDestroyed() || pending.has(owner)) throw new Error('live_source_invalid')
    livePerception.authorizeSource(callId, source.kind === 'screen'
      ? { sourceKind: 'screen', monitorId: monitorForDisplay(target.display_id), title: target.name }
      : { sourceKind: 'window', windowId: 'hwnd:0x' + BigInt(target.id.split(':')[1]!).toString(16), title: target.name })
    owner.session.setDisplayMediaRequestHandler(null)
    pending.set(owner, { ...previous, desktopFallback: true })
    return []
  }
  const activation = takeVoiceVideo(owner, callId, voiceToken)
  const check = () => {
    liveVoiceSessionManager.videoOwner(callId)
    if (voiceToken !== undefined && (!activation || !currentVoiceVideo(owner, activation.generation) || Date.now() >= activation.expires
      || livePerception.snapshot().call?.callId !== callId || loadConfig().voiceSettings?.live?.voiceAutoStartVideo !== true)) {
      throw new Error('live_source_requires_user_activation')
    }
  }
  if (voiceToken !== undefined) {
    check()
    if (!activation) throw new Error('live_source_requires_user_activation')
    const target = activation.request.action === 'share_camera'
      ? { kind: 'camera', id: source.id }
      : matchLiveVideoSource(activation.request, await listLiveSources(callId, true))
    if (!target || target.kind !== source.kind || target.id !== source.id) {
      throw new Error('live_source_invalid')
    }
  } else {
    const activated: unknown = await owner.executeJavaScript('navigator.userActivation.isActive')
    if (activated !== true) throw new Error('live_source_requires_user_activation')
  }
  check()
  pending.set(owner, { callId, kind: source.kind, id: source.id, check, ...(voiceToken ? { voiceToken } : {}) })
  if (source.kind === 'camera') livePerception.authorizeSource(callId, { sourceKind: 'camera', title: '摄像头' })
  if (source.kind !== 'camera') {
    owner.session.setDisplayMediaRequestHandler((req, respond) => {
      const grant = pending.get(owner)
      if (!grant || grant.kind === 'camera' || owner.isDestroyed() || req.frame !== owner.mainFrame || (req.audioRequested && grant.kind !== 'browser') || !req.videoRequested) {
        if (!grant) owner.session.setDisplayMediaRequestHandler(null)
        respond(null)
        return
      }
      // One video-only retry may use the same tab grant if its audio track cannot be opened.
      if (grant.kind === 'browser' && req.audioRequested && !grant.videoOnly) {
        grant.videoOnly = true
      } else {
        pending.delete(owner)
        owner.session.setDisplayMediaRequestHandler(null)
        if (req.audioRequested) { respond(null); return }
      }
      void (async () => {
        const video = grant.kind === 'browser'
          ? await tab(grant.callId)
          : grant.kind === 'screen'
            ? (await desktopSources()).find(s => s.id === grant.id && s.id.startsWith('screen:'))
            : grant.kind === 'window'
              ? (await desktopSources()).find(w => w.id === grant.id && w.id.startsWith('window:'))
              : undefined
        grant.check()
        if (!video || video.id !== grant.id || owner.isDestroyed() || req.frame !== owner.mainFrame) return respond(null)
        const target = 'frame' in video
          ? { sourceKind: 'tab' as const, tabId: video.id }
          : grant.kind === 'window'
            ? { sourceKind: 'window' as const, windowId: 'hwnd:0x' + BigInt(video.id.split(':')[1]!).toString(16) }
            : { sourceKind: 'screen' as const, monitorId: monitorForDisplay(video.display_id) }
        livePerception.authorizeSource(grant.callId, { ...target, title: video.name })
        if ('frame' in video) {
          respond({ video: video.frame, ...(req.audioRequested ? { audio: video.frame, enableLocalEcho: true } : {}) })
        } else respond({ video })

      })().catch(() => respond(null))
    })
  }
  return []
}
