// SPDX-License-Identifier: MPL-2.0
import { setTimeout as delay } from 'node:timers/promises'
import { ensureComputerUsePlugin, onComputerUsePluginInvalidated } from '../computer-use/computer-use-plugin'
import { ComputerUseSidecarClient } from '../computer-use/sidecar-client'
import { liveRecord, type LivePerceptionCoordinator } from './live-perception-coordinator'

export function watchSampleRate(value: unknown) {
  if (value == null || value === 16000) return 16000
  if (value === 24000) return 24000
  throw new Error('live_audio_sample_rate_invalid')
}

type AudioTarget = { audio: 'process'; window_id: string } | { audio: 'system_exclude_hbs' }

const LIVE_SHARE_AUDIO_POLL_MS = 100

async function sample(target: AudioTarget, signal: AbortSignal, send: (pcm: string, sampleRate?: number) => void) {
  if (process.platform !== 'win32' || !await ensureComputerUsePlugin('observe')) throw new Error('live_share_audio_unavailable')
  signal.throwIfAborted()
  const client = new ComputerUseSidecarClient()
  const stop = () => { void client.shutdown().catch(() => {}) }
  signal.addEventListener('abort', stop, { once: true })
  try {
    while (!signal.aborted) {
      const result = await client.callTool('watch_sample', { ...target, audio_only: true }, { signal, showTargetBorder: false })
      const block = result.content.find(item => item.type === 'text')
      const data: unknown = block && JSON.parse(block.text)
      if (result.isError || !liveRecord(data) || typeof data.audio !== 'string') throw new Error('live_share_audio_unavailable')
      signal.throwIfAborted()
      if (data.audio) send(data.audio, watchSampleRate(data.sample_rate))
      await delay(LIVE_SHARE_AUDIO_POLL_MS, undefined, { signal })
    }
  } finally {
    signal.removeEventListener('abort', stop)
    if (!signal.aborted) stop()
  }
}

export function bindLiveShareAudio(live: LivePerceptionCoordinator, send: (id: string, pcm: string | null, sampleRate?: number) => void,
  capture = sample) {
  let active: { id: string; windowId?: string; monitorId?: string; abort: AbortController } | undefined
  const stop = () => {
    if (!active) return
    const previous = active
    active = undefined
    previous.abort.abort()
    send(previous.id, null)
  }
  const refresh = () => {
    const call = live.activeCall
    const source = call?.shareAudioEnabled && call.status !== 'error' && live.latest(call.owner.sessionId, call.callId)
    if (!call || !source || (source.sourceKind !== 'window' && source.sourceKind !== 'screen')) return stop()
    const id = call.callId
    const windowId = source.windowId ?? call.shareAudioWindowId
    const monitorId = source.monitorId
    if (!windowId && !monitorId) return stop()
    if (active?.id === id && active.windowId === windowId && active.monitorId === monitorId) return
    stop()
    const abort = new AbortController()
    active = { id, windowId, monitorId, abort }
    const target: AudioTarget = windowId ? { audio: 'process', window_id: windowId } : { audio: 'system_exclude_hbs' }
    void capture(target, abort.signal, (pcm, sampleRate) => {
      if (!abort.signal.aborted) send(id, pcm, sampleRate)
    }).catch(() => {
      if (abort.signal.aborted) return
      live.setShareAudio(id, false)
      console.warn('[Live] 当前来源的画面伴音不可用。')
    })
  }
  const detach = live.subscribe(refresh)
  const invalidate = onComputerUsePluginInvalidated(async () => {
    if (active) live.setShareAudio(active.id, false)
  })
  refresh()
  return () => { detach(); invalidate(); stop() }
}
