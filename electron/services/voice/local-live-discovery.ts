// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { localLiveCatalogBaseUrl, localLiveProfile, localLiveProtocols, localRealtimeUrl, type LocalLiveCapabilities } from '@shared/contracts/localLiveVoice'
import type { localLiveTarget } from '../config/local-live-channel'
import type { ApiProviderConfig } from '../config/provider-api-key-config'
import { restrictLoopbackFetch } from '../providers/protocol/host-fetch'
import type { VoiceCredentialAttempt } from './runtime-voice-service'

type Target = NonNullable<ReturnType<typeof localLiveTarget>>
type Evidence = LocalLiveCapabilities & { revision?: string }

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Preserve missing flags. A negative flag wins over a contradictory alias on the same message. */
export function readLiveEvidence(value: unknown, source: 'catalog' | 'handshake'): Evidence {
  const data = object(value)
  const capabilities = object(data.capabilities)
  const result: Evidence = { source }
  const flag = (key: 'tools' | 'video' | 'transcription' | 'audio', ...names: string[]) => {
    const values = names.flatMap(name => [capabilities[name], data[name]])
    if (values.includes(false)) result[key] = false
    else if (values.includes(true)) result[key] = true
  }
  flag('tools', 'supports_tools', 'supports_function_calling', 'function_calling', 'fc_duplex')
  flag('video', 'supports_video_input', 'supports_video_frames')
  flag('transcription', 'supports_input_audio_transcription', 'supports_user_transcription')
  flag('audio', 'supports_audio_output', 'generate_audio')
  // Rates are ceilings, not proof that the endpoint accepts pictures. Keep
  // fractional FPS but require discrete pixel dimensions and PCM periods.
  const fps = capabilities.max_video_fps ?? data.max_video_fps
  const edge = capabilities.max_video_long_edge ?? data.max_video_long_edge
  const period = capabilities.chunk_period_ms ?? data.chunk_period_ms
  const layout = capabilities.video_frame_layout ?? data.video_frame_layout
  if (typeof fps === 'number' && Number.isFinite(fps) && fps > 0 && Number.isFinite(1000 / fps)) result.maxVideoFps = fps
  if (typeof edge === 'number' && Number.isSafeInteger(edge) && edge > 0) result.maxVideoLongEdge = edge
  if (typeof period === 'number' && Number.isSafeInteger(period) && period > 0) result.chunkPeriodMs = period
  if (layout === 'single' || layout === 'latest_with_changes') result.videoFrameLayout = layout
  const protocol = localLiveProtocols.find(p => p === (capabilities.realtime_protocol ?? data.realtime_protocol))
  if (protocol) result.protocol = protocol
  const revision = capabilities.revision ?? data.revision
  if (typeof revision === 'string' && revision) result.revision = revision
  const inputs = capabilities.input_modalities ?? data.input_modalities
  if (Array.isArray(inputs) && inputs.some(m => m === 'image' || m === 'video')) result.video ??= true
  if (source === 'catalog' && Array.isArray(data.output_modalities) && data.output_modalities.includes('audio')) result.audio ??= true
  return result
}

function identity(target: Target, channel: ApiProviderConfig) {
  // Store only an opaque binding, never raw secrets, URLs, personas or server messages.
  return createHash('sha256').update(JSON.stringify([target.id, target.model, target.mode, target.automaticProtocol, target.video, target.videoDisabled,
    channel.baseUrl, channel.apiKey, channel.activeApiKeyId, channel.apiKeys?.map(k => [k.id, k.enabled, k.baseUrl, k.apiKey]),
    channel.localRuntime?.executable, channel.localRuntime?.generationModels?.[target.model]])).digest('hex')
}

interface Entry {
  binding: string
  credential: string
  declared: Evidence
  observed?: Evidence
}
const entries = new Map<string, Entry>()
const keyOf = (target: Target) => JSON.stringify([target.id, target.model])

export function knownLiveCapabilities(target: Target, channel: ApiProviderConfig): LocalLiveCapabilities | undefined {
  if (target.format === 'moshi') return { source: 'protocol', protocol: target.mode, tools: false, transcription: false, video: false, audio: true }
  const entry = entries.get(keyOf(target))
  if (entry?.binding !== identity(target, channel)) return
  const { revision: _revision, ...safe } = { ...entry.declared, ...entry.observed }
  return safe
}

/** The picker and the connection must agree. MAP requires explicit omni registration. */
export function supportsLocalLiveVideo(target: Target, capabilities: LocalLiveCapabilities | undefined): boolean {
  if (target.videoDisabled || capabilities?.video === false) return false
  return target.video || (target.format !== 'map' && capabilities?.video === true)
}

/** Read only the chosen model at the exact bound loopback service. No inference, tools, session or media. */
async function catalog(target: Target, key: VoiceCredentialAttempt, send: typeof fetch, signal: AbortSignal) {
  const base = localLiveCatalogBaseUrl(key.effectiveBaseUrl ?? key.endpoint.realtimeWsUrl?.replace(/^ws/u, 'http'))
  if (!base || localRealtimeUrl(base) !== key.endpoint.realtimeWsUrl) throw new Error('local_endpoint_changed')
  try {
    const response = await restrictLoopbackFetch(base, send)(base + '/models', {
      signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: key.apiKey ? { Authorization: 'Bearer ' + key.apiKey } : {},
    })
    if (!response.ok) { await response.body?.cancel(); return }
    const payload: unknown = await response.json()
    const rows = object(payload).data
    if (!Array.isArray(rows)) return
    const matches = rows.filter((row: unknown) => object(row).id === target.model)
    if (matches.length === 1) return readLiveEvidence(matches[0], 'catalog')
  } catch {
    signal.throwIfAborted()
    // WebSocket-only servers need not implement a model catalog.
  }
}

export async function discoverLocalLive(target: Target, channel: ApiProviderConfig, key: VoiceCredentialAttempt,
  send: typeof fetch | undefined, signal: AbortSignal, refresh = false) {
  const id = keyOf(target)
  const binding = identity(target, channel)
  const credential = createHash('sha256').update(JSON.stringify([key.effectiveBaseUrl, key.credentialId, key.apiKey])).digest('hex')
  let entry = entries.get(id)
  const fixed = target.format === 'moshi' || target.format === 'map'
  if (refresh || !entry || entry.binding !== binding || entry.credential !== credential
    || !fixed && send && target.automaticTools && entry.declared.source === 'protocol' && !entry.observed) {
    const declared = !target.remote && !fixed && send && (refresh || target.automaticTools || target.automaticProtocol || (!target.videoDisabled && !target.video))
      ? await catalog(target, key, send, signal) : undefined
    signal.throwIfAborted()
    entry = { binding, credential, declared: declared ?? { source: 'protocol' } }
    entries.set(id, entry)
  }
  const evidence = { ...entry.declared, ...entry.observed }
  const selected = evidence.protocol
  // Only auto-select compatible JSON presets. Distinct subprotocols and persona URLs require explicit registration.
  const mode = target.automaticProtocol && (selected === 'duplex' || selected === 'server_vad' || selected === 'realtime')
    ? selected : target.mode
  const native = target.automaticTools && !fixed ? evidence.tools ?? (mode === 'realtime') : target.tools
  // A WebSocket-only bridge can acknowledge tools only after seeing declarations.
  // For flat protocols, offering an unknown capability does not authorize dispatch.
  const offer = !fixed && target.automaticTools && !native && evidence.tools === undefined && !!send
  const video = supportsLocalLiveVideo(target, evidence)
  const preset = mode === target.mode ? target : localLiveProfile(target.model, { model: target.model, protocol: mode })
  return {
    target: { ...target, ...preset, videoDisabled: target.videoDisabled, tools: native || offer, video },
    awaitingToolSupport: offer,
    transcription: fixed ? false : evidence.transcription,
    observe(session: unknown, offered: boolean) {
      if (entries.get(id) !== entry) return
      const flags = readLiveEvidence(session, 'handshake')
      if (flags.revision && flags.revision !== (entry.observed?.revision ?? entry.declared.revision)) {
        entry.declared = { source: 'protocol' }
        delete entry.observed
      }
      // A bridge may disable tools for a client that did not send any. That describes this call only.
      if (!offered && flags.tools === false && !fixed) delete flags.tools
      // MAP echoes the chosen input mode. Dialling audio must not revoke the registered omni route.
      if (target.format === 'map' && target.video && flags.video === false) delete flags.video
      if (flags.protocol && flags.protocol !== mode) delete flags.protocol
      if (entry.observed?.source === 'tool' && flags.tools !== false) flags.source = 'tool'
      if (Object.keys(flags).length > 1) entry.observed = { ...entry.observed, ...flags, protocol: mode }
    },
    confirmed() {
      if (entries.get(id) === entry) entry.observed = { ...entry.observed, protocol: mode, tools: true, source: 'tool' }
    },
  }
}
