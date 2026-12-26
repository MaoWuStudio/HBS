// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { capabilityPlan, type AuxiliaryTarget } from '@shared/providers/auxiliaryRouting'
import { nativeMediaReader, type MediaReader, type MediaReadRoute } from '@shared/tools/mediaRead'
import { AuxiliaryError, runAuxiliaryInference } from '../../chat/selection-ai/auxiliary-inference'
import type { AppConfig } from '../../config/config-store'
import { storedAuxiliarySettings } from '../../config/stored-capability-routes'
import { inspectAuxiliaryTarget, routeStamp } from '../../providers/auxiliary-models'
import { acceptsModelMedia } from '../../providers/capabilities/model-input-capabilities'
import { resolveApiProviderConfig } from '../../routing/api-provider-config'
import { decodeLocalMedia } from './media-read-source'

// Only speculative sampling without a handle remains a development experiment.
const variant = process.defaultApp ? process.env.HBS_MEDIA_REVIEW_EXPERIMENT : undefined
export const mediaReviewExperiment = Object.freeze({
  nativeAsync: variant === 'native' || variant === 'both',
})

const scope = { installationId: '@chat', taskId: 'media_read', capability: 'media.understand' }
type Track = 'video' | 'audio'
type Review = Exclude<MediaReader, string>['review']

// Do not send a recording to an implicit default, a generation model or a live call.
function destinations(config: AppConfig) {
  const route = capabilityPlan(storedAuxiliarySettings(config.auxiliaryRouting), scope)
  if (route.reason || route.source === 'original' || route.source === 'default') return
  const candidates = route.targets.flatMap(target => {
    try {
      const provider = resolveApiProviderConfig(target.provider, target.modelId, config)
      if (!provider || inspectAuxiliaryTarget(config, target, route.localOnly).reason) return []
      const video = acceptsModelMedia(provider, 'video/webm')
      const audio = acceptsModelMedia(provider, 'audio/wav')
      if (!video && !audio) return []
      return [{ target, video, audio, stamp: routeStamp(config, target.provider, target.modelId) }]
    } catch { return [] }
  })
  if (!candidates.length) return
  const revision = createHash('sha256').update(JSON.stringify([route.localOnly, candidates])).digest('hex')
  const tracks = (['video', 'audio'] as const).filter(track => candidates.some(c => c[track]))
  const review: Review = Object.freeze({ revision, tracks: Object.freeze(tracks) })
  return { candidates, localOnly: route.localOnly, review }
}

export function bindMediaReader(config: AppConfig | undefined, native?: MediaReadRoute,
  disabled: readonly MediaReadRoute[] = []): MediaReader | undefined {
  const direct = native && !disabled.includes(native) ? native : undefined
  // Auxiliary file parts currently travel on the Google multimodal transport.
  if (!config?.auxiliaryRouting || disabled.includes('google')) return direct
  try {
    const available = destinations(config)
    if (available) return Object.freeze({ ...(direct && { native: direct }), review: available.review })
  } catch { /* A broken auxiliary configuration cannot disable native reading. */ }
  return direct
}

export function restrictMediaReader(reader: MediaReader | undefined, disabled: readonly MediaReadRoute[]) {
  const route = nativeMediaReader(reader)
  const native = route && !disabled.includes(route) ? route : undefined
  if (typeof reader !== 'object' || disabled.includes('google')) return native
  return route === native ? reader : Object.freeze({ review: reader.review })
}

export async function reviewMediaClip(input: {
  source: string; sessionId: string; review: Review; question: string; tracks: Track[]
  start: number; end: number; fps?: number; signal: AbortSignal; verify: () => Promise<void>
}) {
  const { source, signal, start, end, tracks, sessionId } = input
  const resolve = (config: AppConfig) => {
    const current = destinations(config)
    if (!current || current.review.revision !== input.review.revision || !tracks.length) return
    const targets = current.candidates.filter(candidate => tracks.every(track => candidate[track])).map(c => c.target)
    if (targets.length) return { targets, localOnly: current.localOnly }
  }
  const { loadConfig } = await import('../../config/config-store')
  const plan = resolve(loadConfig())
  if (!plan) throw new Error('media.understand unavailable or changed for these tracks. Check the route and selection.')
  const video = tracks.includes('video')
  const audio = tracks.includes('audio')
  const bytes = await decodeLocalMedia('ffmpeg', [
    '-ss', String(start), '-i', source, '-t', String(end - start), '-map_metadata', '-1', '-sn', '-dn',
    ...video ? ['-map', '0:V:0', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '5'] : [],
    ...audio ? ['-map', '0:a:0', '-c:a', video ? 'libopus' : 'pcm_s16le'] : ['-an'],
    '-f', video ? 'webm' : 'wav', 'pipe:1',
  ], signal)
  const { getSessionMetadata } = await import('../../persistence/database/app-database')
  const { chatUsageContext } = await import('../../harness/sessions/chat-usage-context')
  await input.verify()
  signal.throwIfAborted()
  const usage = chatUsageContext({ sessionId, metadata: getSessionMetadata(sessionId), turnId: randomUUID() })
  let selected: AuxiliaryTarget | undefined
  const summary = await runAuxiliaryInference({
    task: { ...scope, resolve }, plan, signal,
    usage: usage && { ...usage, capability: scope.capability, operation: scope.taskId, trigger: 'delegation' },
    // Cropped bytes have a MIME type but no source filename. An invented
    // display name also conflicts with static sampling on video inputs.
    media: [{ type: 'file',
      ...(input.fps !== undefined && { slice: { video: { fps: input.fps } } }),
      source: {
        type: 'base64', mediaType: video ? 'video/webm' : 'audio/wav', data: bytes.toString('base64'),
      } }],
    // Local trimming resets the clock. Keep the source range with the question,
    // never as a second seek on the already cropped media.
    systemPrompt: '',
    userPrompt: start === 0 ? input.question
      : `This clip covers source [${start}, ${end}) seconds. Clip 0 s = source ${start} s. `
        + `To locate a source timestamp in the question, subtract ${start} s. `
        + `Report timestamps in source seconds (clip time + ${start} s).\n\n${input.question}`,
    select(target) { selected = target },
    consume(text) {
      if (!text.trim()) throw new Error('media.understand returned no assessment.')
      return text.trim()
    },
  }).catch((error: unknown) => {
    signal.throwIfAborted()
    if (!(error instanceof AuxiliaryError) || error.reason === 'cancelled') throw error
    const code = error.reason
    const hint = code === 'media_processing_failed' || code === 'unavailable' || code === 'invalid_output'
      ? video ? 'Check source frames locally with extract_keyframes if available. Keep the authorized range.'
        : 'Check the selected audio range and the media.understand route.'
      : 'Check the media.understand route and reported failure before retrying.'
    // Return the classified failure, never upstream error bodies or local paths.
    return { code, capability: scope.capability, tracks, startSec: start, endSec: end,
      timeBase: 'source_seconds', ...(error.retryAt !== undefined && { retryAt: error.retryAt }), hint }
  })
  await input.verify()
  signal.throwIfAborted()
  if (typeof summary !== 'string') return { failure: summary }
  return {
    provider: selected?.provider, model: selected?.modelId, tracks, startSec: start, endSec: end,
    timeBase: 'source_seconds', summary,
  }
}
