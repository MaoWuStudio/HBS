// SPDX-License-Identifier: MPL-2.0
import { GOOGLE_VERTEX_PROVIDER_ID } from '../providers/googleVertex'
import { normalizeCanonicalModelSlug } from '../providers/modelIdentity'
import { isAstra63 } from '../providers/openaiAstra'
import { resolveOfficialOpenAIEndpoint } from '../providers/providerDefaults'

export type MediaReadRoute = 'google' | 'openai'

/** An implementation preference never grants a tool or a filesystem permission. */
export function mediaReadImplementationKey(route: MediaReadRoute): string {
  return `media_read:${route}`
}

export function disabledMediaReadRoutes(preferences?: Readonly<Record<string, boolean>>) {
  return (['openai', 'google'] as const).filter(route => preferences?.[mediaReadImplementationKey(route)] === false)
}

/**
 * Gemini 3+, Gemini 4+, and `gemini-helium` models (plus `gemini-robotics-er-2+`)
 * accept multimodal `functionResponse.parts`, per-part media resolution, native
 * file slicing, and Interactions API chat routing. Gemini 2.5 and earlier stay
 * on generateContent with fallback user media turns.
 */
export function supportsGoogleNativeFileSlicing(model: string): boolean {
  const bare = normalizeCanonicalModelSlug(model)
  if (!bare || /^(?:imagen|veo|gemma)(?:$|-)/u.test(bare) || /-(?:tts|transcribe|live|embedding)(?:$|-)/u.test(bare)) {
    return false
  }
  if (/^gemini-(?:helium|robotics-er-(?:[2-9]|\d{2,}))(?:$|[.-])/u.test(bare)) return true
  const match = /^gemini-(\d+)/u.exec(bare)
  return match !== null && Number(match[1]) >= 3
}

/** Vertex media function responses have narrower support than document/image parts.
 * https://docs.cloud.google.com/gemini/platform/models/tools/function-calling#multimodal-function-responses */
export function supportsGoogleMediaRead(model: string, isVertex: boolean): boolean {
  if (!supportsGoogleNativeFileSlicing(model)) return false
  if (!isVertex) return true
  const bare = normalizeCanonicalModelSlug(model)
  return !/^gemini-(?:3(?:$|[.-])|4-argon(?:$|-))/u.test(bare)
}

export function resolveMediaReadRoute(input: Readonly<{
  providerName?: string
  provider?: string
  model?: string
  baseUrl?: string
  protocolAdapterId?: string | null
}>): MediaReadRoute | undefined {
  if (input.protocolAdapterId) return
  if (input.providerName === 'openai-responses' && input.provider?.trim().toLowerCase() === 'openai'
    && resolveOfficialOpenAIEndpoint(input.baseUrl) && isAstra63(input.model)) return 'openai'
  if (input.providerName === 'google-generate-content'
    && supportsGoogleMediaRead(input.model ?? '', input.provider?.trim().toLowerCase() === GOOGLE_VERTEX_PROVIDER_ID)) return 'google'
}

/** Discard sharing, playlist and timestamp parameters. Only slice arguments control sampling. */
export function canonicalYoutubeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https:\/\/(?:www\.youtube\.com|m\.youtube\.com|youtube\.com|youtu\.be)\//iu.test(value)
    || /[\\#\s]/u.test(value)) return
  let url: URL
  try { url = new URL(value) } catch { return }
  if (url.username || url.password || url.port || url.pathname !== value.slice(url.origin.length).split('?')[0]) return
  const ids = url.searchParams.getAll('v')
  const id = url.hostname === 'youtu.be' ? /^\/([^/]+)\/?$/u.exec(url.pathname)?.[1]
    : url.pathname === '/watch' ? (ids.length === 1 ? ids[0] : undefined)
      : /^\/shorts\/([^/]+)\/?$/u.exec(url.pathname)?.[1]
  if (id && /^[A-Za-z0-9_-]{11}$/u.test(id)) return 'https://www.youtube.com/watch?v=' + id
}

export function createMediaReadParameters(route?: MediaReadRoute, youtube = route === 'google') {
  return {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1, description: 'Workspace path or current-session hongbaoshu://attachment/<id>.'
        + (youtube ? ' Official Gemini also accepts public YouTube HTTPS video URLs (watch, shorts, youtu.be) without downloading.' : '') },
      start_sec: { type: 'number', minimum: 0, description: 'Inclusive start in source seconds. Defaults to the beginning.' },
      end_sec: { type: 'number', minimum: 0, description: 'Exclusive end in source seconds. Defaults to the end.' },
      tracks: { type: 'array', minItems: 1, items: { type: 'string', enum: ['video', 'audio'] }, description: 'Omit for all available tracks.' },
      ...(route === 'google' ? {
        detail: { type: 'string', enum: ['auto', 'low', 'high', 'original'] },
        fps: { type: 'number', maximum: 24, description: 'Video frame sampling rate in (0, 24].' },
        processing: { type: 'string', enum: ['auto', 'static', 'agentic'], description: 'Use auto or agentic only for whole videos without sampling or track selection.' },
        content_layers: { type: 'array', minItems: 1, items: { type: 'string', enum: ['frames', 'audio', 'transcript'] }, description: 'Video layers instead of tracks.' },
      } : {}),
    },
    required: ['path'],
    additionalProperties: false,
  }
}
