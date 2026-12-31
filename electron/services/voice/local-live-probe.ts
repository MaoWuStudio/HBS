// SPDX-License-Identifier: MPL-2.0
import type { AppConfig } from '../config/config-store'
import { localLiveTarget } from '../config/local-live-channel'
import { liveRouteForModel } from '../config/live-model-profiles'
import { resolveProviderHostFetch } from '../providers/protocol/host-fetch'
import { discoverLocalLive, knownLiveCapabilities } from './local-live-discovery'
import { LIVE_SETUP_TIMEOUT_MS } from './live-voice-transport'
import { localRealtimeWire } from './local-realtime-wire'
import { miniCpmRealtime } from '../providers/local/minicpm-realtime'
import { canResumeVoiceCredential, connectElectronVoiceWebSocket, decodeWebSocketMessageText, inspectConfiguredVoiceChannel,
  selectNextVoiceCredential, type VoiceWebSocketHandle } from './runtime-voice-service'

/** An explicit, isolated handshake. It has no executor, microphone, workspace, history or reference recording. */
export async function probeLocalLive(id: string, model: string, config: () => AppConfig,
  send = resolveProviderHostFetch(), connect = connectElectronVoiceWebSocket) {
  const current = () => {
    const snapshot = config()
    const channel = inspectConfiguredVoiceChannel(id, snapshot)
    const target = channel && localLiveTarget(id, channel.providerConfig, liveRouteForModel(snapshot.voiceSettings?.live, id, model), model)
    if (!target || target.remote || !channel?.endpoint.supportsLiveVoice) throw new Error('local_live_unavailable')
    return { channel, target }
  }
  const { channel, target } = current()
  if (target.format === 'moshi') return knownLiveCapabilities(target, channel.providerConfig)!
  const key = selectNextVoiceCredential(channel, undefined, [], undefined, endpoint => endpoint.supportsLiveVoice)
  const base = key?.endpoint.realtimeWsUrl
  if (!key || !base) throw new Error('local_live_unavailable')
  const check = () => {
    const latest = current()
    if (latest.target.mode !== target.mode || latest.target.video !== target.video
      || latest.target.automaticProtocol !== target.automaticProtocol
      || !canResumeVoiceCredential(id, latest.channel.providerConfig, key)) throw new Error('local_endpoint_changed')
  }
  const controller = new AbortController()
  const discovery = await discoverLocalLive(target, channel.providerConfig, key, send, controller.signal, true)
  check()
  const test = { name: 'capability_probe', description: 'Inert capability check.', parameters: { type: 'object', properties: {} } }
  const wire = localRealtimeWire({ ...discovery.target, tools: true }, '', [test],
    target.format === 'map' ? { profile: miniCpmRealtime, reference: undefined } : undefined,
    decodeWebSocketMessageText, discovery)
  const url = wire.url(base)
  await new Promise<void>((resolve, reject) => {
    let socket: VoiceWebSocketHandle | undefined
    let done = false
    const finish = (ok = false) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket?.close(1000, 'probe_complete')
      if (ok) resolve()
      else reject(new Error('local_live_probe_failed'))
    }
    const timer = setTimeout(finish, LIVE_SETUP_TIMEOUT_MS)
    try {
      socket = (wire.adapter?.wrap(connect) ?? connect)(url, key.apiKey ? { Authorization: 'Bearer ' + key.apiKey } : {}, {
        opened() { try { check(); socket?.send(wire.setup) } catch { finish() } },
        error: () => finish(), closed: () => finish(),
        message(data) {
          if (done) return
          try {
            const raw: unknown = JSON.parse(decodeWebSocketMessageText(data))
            if (!raw || typeof raw !== 'object' || !('type' in raw)) return
            if (raw.type === 'error') return finish()
            if (raw.type === 'local.model.loading') { clearTimeout(timer); return }
            if (raw.type !== 'session.updated' && !(wire.continuous && raw.type === 'session.created')) return
            const session = 'session' in raw ? raw.session : undefined
            if (session && typeof session === 'object' && 'model' in session && session.model !== model) return finish()
            check()
            wire.negotiate(session)
            finish(true)
          } catch { finish() }
        },
      })
    } catch { finish() }
  })
  const caps = knownLiveCapabilities(target, channel.providerConfig)
  if (!caps) throw new Error('local_endpoint_changed')
  return caps
}
