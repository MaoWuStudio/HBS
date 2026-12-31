// SPDX-License-Identifier: MPL-2.0
import { isLoopbackProviderEndpoint } from '../providers/providerSourceKind'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'

/** Check the spelling before URL normalization can erase credentials, dot segments or a noncanonical IP. */
function parseLocalLiveEndpoint(value: unknown) {
  if (typeof value !== 'string' || !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/v1(?:\/realtime)?)?\/?$/iu.test(value)
    || !isLoopbackProviderEndpoint(value)) return
  const url = parseRuntimeUrl(value)
  if (!url || url.username || url.password || url.search || url.hash || url.port === '0'
    || !/^\/(?:v1(?:\/realtime)?\/?)?$/u.test(url.pathname)) return
  return url
}

export function localRealtimeUrl(value: unknown) {
  const url = parseLocalLiveEndpoint(value)
  if (url) return (url.protocol === 'https:' ? 'wss://' : 'ws://') + url.host + '/v1/realtime'
}

/** Checked against the normalized HTTPS host and again against the host resolver's addresses. */
export function publicRealtimeHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.$/u, '')
  if (normalized.includes(':')) {
    // Only globally routed IPv6. Exclude local, mapped, transition and documentation addresses.
    const address = normalized.replace(/^\[|\]$/gu, '')
    return /^[23][0-9a-f]{3}:/u.test(address) && !/^(?:2001:(?:0?|db8):|2002:)/u.test(address)
  }
  if (/^\d+(?:\.\d+){3}$/u.test(normalized)) {
    const [a, b, c] = normalized.split('.').map(Number)
    return a > 0 && a < 224 && a !== 10 && a !== 127
      && !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254)
      && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2)))
      && !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) && !(a === 203 && b === 0 && c === 113)
  }
  return normalized.includes('.') && !/\.(?:local|localhost|internal|lan|home\.arpa)$/u.test(normalized)
}

/** Custom cloud connections use the configured API origin only. Never relax localRealtimeUrl. */
export function customRealtimeUrl(channelId: string, value: unknown) {
  if (!/^api_[^\s:]+$/u.test(channelId) || typeof value !== 'string' || !/^https:\/\/[^/]/iu.test(value)
    || /[?#@\\\s]|%(?:2e|2f|5c)|\/\.{1,2}(?:\/|$)/iu.test(value)) return
  const url = parseRuntimeUrl(value)
  if (!url || url.protocol !== 'https:' || url.port === '0' || !publicRealtimeHost(url.hostname)) return
  const path = url.pathname.replace(/\/+$/u, '') || '/v1'
  return 'wss://' + url.host + (path.endsWith('/realtime') ? path : path + '/realtime')
}

/** The model catalog is a sibling of the WebSocket resource. */
export function localLiveCatalogBaseUrl(value: unknown) {
  const url = parseLocalLiveEndpoint(value)
  if (url) return url.protocol + '//' + url.host + (url.pathname === '/' ? '' : '/v1')
}

export const localLiveProtocols = ['duplex', 'server_vad', 'realtime', 'map.realtime', 'moshi', 'personaplex'] as const
export type LocalLiveProtocol = typeof localLiveProtocols[number]
export const defaultPersonaVoice = 'NATF2.pt'
export interface LocalLiveRoute {
  model: string
  protocol?: LocalLiveProtocol
  video?: boolean
  toolMode?: 'auto' | 'native' | 'transcript'
  /** Optional local reference for MAP speech. The host resolves it in the active workspace at call time. */
  mapReferenceWav?: string
  /** A server-side filename and an explicit public persona, never session instructions. */
  personaVoice?: string
  personaPrompt?: string
}

/** 'auto' removes a saved override. Persisted routes keep their optional boolean. */
export type LocalLiveRouteUpdate = Omit<LocalLiveRoute, 'video'> & { video?: boolean | 'auto' }

export function readLocalLiveRoute(value: unknown): LocalLiveRoute | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('model' in value)) return
  const { model } = value
  const protocol = 'protocol' in value ? value.protocol : undefined
  const video = 'video' in value ? value.video : undefined
  const toolMode = 'toolMode' in value ? value.toolMode : undefined
  const wav = 'mapReferenceWav' in value ? value.mapReferenceWav : undefined
  const voice = 'personaVoice' in value ? value.personaVoice : undefined
  const prompt = 'personaPrompt' in value ? value.personaPrompt : undefined
  const selected = localLiveProtocols.find(item => item === protocol)
  if (typeof model !== 'string' || !model || model.trim() !== model || /[\0\r\n]/u.test(model)
    || video !== undefined && typeof video !== 'boolean'
    || toolMode !== undefined && toolMode !== 'auto' && toolMode !== 'native' && toolMode !== 'transcript'
    || wav !== undefined && (typeof wav !== 'string' || /[\0\r\n]/u.test(wav))
    || voice !== undefined && (typeof voice !== 'string' || /[\0\r\n/\\:]/u.test(voice) || /^\.\.?$/u.test(voice.trim()))
    || prompt !== undefined && (typeof prompt !== 'string' || /[\0\r\n]/u.test(prompt))
    || protocol !== undefined && !selected) return
  return { model, ...(selected && { protocol: selected }), ...(video !== undefined && { video }), ...(toolMode && { toolMode }),
    ...(voice !== undefined && { personaVoice: voice.trim() }), ...(prompt !== undefined && { personaPrompt: prompt.trim() }),
    ...(wav !== undefined && { mapReferenceWav: wav.trim() }) }
}

// Stored names are presets. The codec, media clock, turn and cancellation
// behavior are separate so the wire never has to identify a particular model.
const moshi = { format: 'moshi', turn: 'continuous', truncatePlayback: false, inputRate: 24000, outputRate: 24000, tools: false } as const
const presets = {
  moshi,
  personaplex: moshi,
  'map.realtime': { format: 'map', turn: 'continuous', truncatePlayback: false, inputRate: 16000, outputRate: 24000, tools: true },
  duplex: { format: 'flat', turn: 'continuous', truncatePlayback: false, inputRate: 16000, outputRate: 24000, tools: false },
  server_vad: { format: 'flat', turn: 'server_vad', truncatePlayback: false, inputRate: 16000, outputRate: 24000, tools: false },
  realtime: { format: 'nested', turn: 'server_vad', truncatePlayback: true, inputRate: 24000, outputRate: 24000, tools: true },
} as const satisfies Record<LocalLiveProtocol, {
  format: 'flat' | 'nested' | 'map' | 'moshi'
  turn: 'continuous' | 'server_vad'
  truncatePlayback: boolean
  inputRate: number
  outputRate: number
  tools: boolean
}>

/** Hints for a new registration only. A saved preference belongs to one exact model on one channel. */
export function localLiveProfile(model: string, route?: LocalLiveRoute, inputModalities?: readonly string[]) {
  const saved = route?.model === model ? route : undefined
  const hint = inputModalities ? '' : model.split('/').at(-1) ?? ''
  const omni = /omni/iu.test(hint)
  const duplex = /duplex/iu.test(hint) || omni
  const mode = saved?.protocol ?? (duplex ? 'duplex' : 'realtime')
  const preset = presets[mode]
  const map = preset.format === 'map'
  const audioOnly = preset.format === 'moshi'
  return {
    mode,
    automaticProtocol: !saved?.protocol,
    automaticTools: !audioOnly && (!saved?.toolMode || saved.toolMode === 'auto'),
    ...preset,
    // MAP omni needs a real frame for every audio unit. Never infer that choice from a model ID.
    video: !audioOnly && (saved?.video ?? (map ? false : inputModalities?.some(kind => /^(image|video)$/iu.test(kind)) ?? omni)),
    personaVoice: mode === 'personaplex' ? saved?.personaVoice || defaultPersonaVoice : undefined,
    personaPrompt: mode === 'personaplex' ? saved?.personaPrompt ?? '' : undefined,
    mapReferenceWav: map ? saved?.mapReferenceWav : undefined,
    videoDisabled: audioOnly || saved?.video === false,
    tools: !audioOnly && (saved?.toolMode && saved.toolMode !== 'auto' ? saved.toolMode === 'native' : preset.tools),
    suggested: duplex || /realtime/iu.test(hint),
  }
}

/** Only normalized evidence crosses IPC. Omitted flags are unknown, not a negative answer. */
export interface LocalLiveCapabilities {
  protocol?: LocalLiveProtocol
  tools?: boolean
  video?: boolean
  maxVideoFps?: number
  maxVideoLongEdge?: number
  chunkPeriodMs?: number
  videoFrameLayout?: string
  transcription?: boolean
  audio?: boolean
  source: 'protocol' | 'catalog' | 'handshake' | 'tool'
}
