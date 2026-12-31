// SPDX-License-Identifier: MPL-2.0
/**
 * Google Gemini Interactions API adapter for HBS general chat.
 *
 * Design & support boundaries:
 * - Routes Gemini 3+ and Gemini 4+ chat models through Interactions (gated via
 *   `supportsGoogleNativeFileSlicing`); Gemini 2.5 and earlier stay on
 *   GenerateContent.
 * - SSE stream resume (`last_event_id` / checkpoint replay) is intentionally omitted
 *   to keep streaming failure handling simple and avoid fragile partial-replay states.
 */
import { prepareProviderImageWireRequest } from '../assets/provider-image-request-budget'
import { sumGoogleCacheReads } from '@hongbaoshu/ai'
import { googleErrorAfterOutput, googleProtocolError } from '../google-generate-content/protocol-error'
import type { HarnessModelEvent, HarnessModelRequest, HarnessModelUsage } from '@hongbaoshu/harness-core'
import { isGeminiHeliumModel } from '@shared/providers/capabilities/google'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import type { createProviderStreamAttempt } from '../protocol/provider-stream-attempt'
import { isProviderContextWindowExceeded } from '@shared/providers/provider-context-window-error'
import { estimateProviderImageTokens } from '@shared/runtime/context/providerImageTokenEstimate'
import { cacheCounterEvidence, emitNativeRuntimeObservation } from '../diagnostics/native-runtime-observer'
import { recordGeminiCacheReceipt } from '../google-generate-content/cache-receipt'
import { partitionHarnessExternalContext } from '../protocol/external-context-placement'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { isRetryableTransportConnectionError } from '../protocol/provider-request-failure'
import { buildProviderRequestManifest } from '../protocol/provider-request-manifest'
import { providerWireJsonSize } from '../protocol/provider-wire-json'
import { observeServiceTier, hasProviderRequestManifestObserver, providerTransportProgress, publishProviderRequestManifest } from '../protocol/provider-request-manifest-observer'
import { supportsGoogleNativeFileSlicing, usesOfficialGoogleGenerateContent } from '../google-generate-content/endpoint'
import { googleInteractionsContinuationScope } from '../google-generate-content/continuation'
import { interactionFrameUsage, type GeminiGenerateContentRequest, type GoogleGenerateContentTransport } from '../google-generate-content/wire-client'
import { GOOGLE_INLINE_FILE_UPLOAD_THRESHOLD_BYTES } from '../google-generate-content/file-media'
import { googleImageDigest, resolveGoogleImages, type MediaOptions } from '../google-generate-content/image-upload'
import { interactionUsage, InteractionOutput, record } from './events'
import { projectInteraction, publicOutputKey, wireHash } from './projection'

interface Cursor {
  turnId: string
  transport: GoogleGenerateContentTransport
  id: string
  prefix: string
  settings: string
  system: string
  systemPrefix?: string
  tools: string
  turnContext?: { index: number; hash: string }
  output: string
  messageCount: number
  /** Uploaded small-image occurrences in the accepted prefix. Contains no image bytes. */
  files: Map<number, { sha256: string; sourceMimeType: string; mimeType: string; uri: string }>
  calls: Array<{ id: string; wireId: string }>
}

function deltaInput(p: NonNullable<ReturnType<typeof projectInteraction>>, cursor: Cursor) {
  const boundary = p.boundary
  if (!boundary || cursor.output !== boundary.publicKey || wireHash(p.input.slice(0, boundary.start)) !== cursor.prefix) return undefined
  const extra = p.input.slice(boundary.end)
  if (!extra.length || extra.length < cursor.calls.length || !extra.slice(cursor.calls.length).every(step => step.type === 'user_input')) return undefined
  for (const [index, call] of cursor.calls.entries()) {
    const result = extra[index]!
    if (result.type !== 'function_result' || (result.call_id !== call.id && result.call_id !== call.wireId)) return undefined
    if (result.call_id !== call.wireId) extra[index] = { ...result, call_id: call.wireId }
  }
  return extra
}

function mergeUsageSnapshot(previous: Record<string, unknown> | undefined, next: Record<string, unknown>) {
  const merged = { ...previous, ...next }
  // Partial updates can advance individual counters without reporting a new total.
  if (previous?.total_tokens !== undefined && next.total_tokens === undefined
    && ['total_input_tokens', 'total_output_tokens', 'total_tool_use_tokens', 'total_thought_tokens']
      .some(key => next[key] !== undefined && next[key] !== previous[key])) delete merged.total_tokens
  return merged
}

function sumUsage(hops: HarnessModelUsage[], rejected = false): HarnessModelUsage {
  if (hops.length === 1) return hops[0]!
  const requestInputTokens = hops[0]?.requestInputTokens
    ?? hops[0]?.inputTokens
    ?? hops.find(hop => hop.requestInputTokens !== undefined)?.requestInputTokens
  const usage: HarnessModelUsage = {
    inputTokensScope: 'billing',
    ...sumGoogleCacheReads(hops),
    ...(requestInputTokens !== undefined ? { requestInputTokens } : {}),
  }
  for (const key of ['inputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens'] as const) {
    // A rejected next request has no bill to add, but is still a gap in cache coverage.
    if (key === 'totalTokens' && hops.some((hop, i) => hop.totalTokens === undefined && !(rejected && i === hops.length - 1))) continue
    if (hops.some(hop => hop[key] !== undefined)) {
      Object.assign(usage, { [key]: hops.reduce((sum, hop) => sum + (hop[key] ?? 0), 0) })
    }
  }
  return usage
}

interface Sampling {
  request: HarnessModelRequest
  filePreparationMs: number
  wire: GeminiGenerateContentRequest
  projectWire: (candidate: HarnessModelRequest, turnContextIndex?: number) => GeminiGenerateContentRequest
  vertexSharedRequestType?: 'priority' | 'flex'
  attempt: ReturnType<typeof createProviderStreamAttempt>
  isStaleFile: (error: unknown) => boolean
  media: MediaOptions
}

const UNSUPPORTED_INTERACTIONS_ENDPOINT_TTL_MS = 30 * 60 * 1_000
const sharedUnsupportedEndpointsByFetch = new WeakMap<typeof fetch, BoundedLruMap<string, number>>()

function isSharedEndpointUnsupported(transport: GoogleGenerateContentTransport, key: string): boolean {
  const hostFetch = transport.sharedHostFetch
  if (!hostFetch) return false
  const map = sharedUnsupportedEndpointsByFetch.get(hostFetch)
  if (!map) return false
  const expiresAt = map.get(key)
  if (expiresAt === undefined) return false
  if (expiresAt <= Date.now()) {
    map.delete(key)
    return false
  }
  return true
}

function markSharedEndpointUnsupported(transport: GoogleGenerateContentTransport, key: string): void {
  const hostFetch = transport.sharedHostFetch
  if (!hostFetch) return
  let map = sharedUnsupportedEndpointsByFetch.get(hostFetch)
  if (!map) {
    map = new BoundedLruMap<string, number>(128)
    sharedUnsupportedEndpointsByFetch.set(hostFetch, map)
  }
  map.set(key, Date.now() + UNSUPPORTED_INTERACTIONS_ENDPOINT_TTL_MS)
}

function isVertexInteractionsModelRejection(status: number | undefined, detail: string): boolean {
  if (!status || /api.?key|billing|safety|blocked/iu.test(detail)) return false
  if (status === 404) return true
  if (status !== 400) return false
  return /\b(?:publisher\s+)?model\b[^.\n]{0,120}\b(?:is\s+)?(?:not\s+(?:found|supported|available|enabled)|unsupported|unknown|unrecognized)\b/iu.test(detail)
    || /\b(?:unsupported|unknown|unrecognized)\s+(?:publisher\s+)?model\b/iu.test(detail)
}

// A rejected parameter isn't evidence that a second generation protocol will work.
function canFallbackToGenerateContent(status: number | undefined, detail: string, hasParent: boolean, isVertex = false) {
  if (!status || ![400, 404, 501].includes(status) || /api.?key|billing|safety|blocked/iu.test(detail)) return false
  if (hasParent && (
    /\b(?:unknown|invalid|expired)\s+(?:value for\s+)?['"\x60]?previous_interaction_id\b/iu.test(detail)
    || /\bprevious_interaction_id['"\x60]?\s+(?:(?:is|has|was)\s+)?(?:unknown|invalid|expired|not found|does not exist)\b/iu.test(detail)
  )) return true
  if (status === 404 && /^(?:404\s+)?not found\.?$/iu.test(detail.trim())) return true
  if (status === 501 && /^not implemented\.?$/iu.test(detail.trim())) return true
  if (/\binteractions(?: API| endpoint| method)? (?:is |are )?(?:unavailable in this region|not (?:found|supported|implemented)|unsupported)\b/iu.test(detail)
    || /\b(?:unsupported|unknown) (?:endpoint |method )?interactions(?: API| endpoint| method)?[.!]?$/iu.test(detail)) return true
  if (isVertex && !hasParent && isVertexInteractionsModelRejection(status, detail)) return true
  return status === 400 && (
    /\bmissing (?:a )?thought[_ ]?signature\b|\bthought[_ ]?signature (?:is )?(?:missing|invalid)\b/iu.test(detail)
    || /\bmissing text in content of type text\b/iu.test(detail)
    || /\binvalid function_response\.response: .* has an empty value\b/iu.test(detail)
  )
}

// Ordinary IAM, billing and validation failures must retain their original error.
function rejectsInteractionStorage(error: Record<string, unknown>): boolean {
  const constraint = /\b(?:constraints\/)?vertexai\.disableAPIStorage\b/iu
  const message = String(error.message)
  if (constraint.test(message) && !/\bnot\s+(?:active|enforced)\b/iu.test(message)
    && /\b(?:active|enforced|violat\w*|denied|blocked|disabled|disallowed|prohibited|not allowed|set\s+['"\x60]?store['"\x60]?\s*(?:to|[:=])\s*['"\x60]?false)\b/iu.test(message)) return true
  const details = record(error.error) ? error.error.details : undefined
  return Array.isArray(details) && details.some(detail => {
    if (!record(detail)) return false
    if (detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' && record(detail.metadata)
      && typeof detail.metadata.constraint === 'string' && constraint.test(detail.metadata.constraint)) return true
    return Array.isArray(detail.violations) && detail.violations.some(violation => record(violation)
      && [violation.type, violation.subject, violation.constraint].some(value => typeof value === 'string' && constraint.test(value)))
  })
}

function collectWireUris(value: unknown, target: Set<string>): void {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) collectWireUris(item, target)
    return
  }
  const obj = value as Record<string, unknown>
  if (typeof obj.uri === 'string' && obj.uri) target.add(obj.uri)
  for (const child of Object.values(obj)) {
    if (child && typeof child === 'object') collectWireUris(child, target)
  }
}

export class GoogleInteractions {
  private readonly sessions = new BoundedLruMap<string, Cursor>(256)
  private readonly unsupportedEndpoints = new Set<string>()

  clear() {
    this.sessions.clear()
    this.unsupportedEndpoints.clear()
  }

  releaseTurn(sessionId: string, turnId: string) {
    const cursor = this.sessions.get(sessionId)
    if (cursor?.turnId === turnId && cursor.calls.length > 0) {
      this.sessions.delete(sessionId)
    }
  }

  async *sample({ request, wire, projectWire, filePreparationMs, vertexSharedRequestType, attempt, isStaleFile, media }: Sampling):
  AsyncGenerator<HarnessModelEvent, 'handled' | 'fallback' | 'stale_file'> {
    const { signal } = attempt
    const { config, transport, recording } = media
    const { endpoint } = transport
    const trace = (reason: string) => emitNativeRuntimeObservation(request.sessionId, {
      kind: 'google_continuation', provider: config.provider, model: endpoint.model,
      turnId: request.turnId, requestId: request.requestId, reason,
    })
    const fallback = (reason: string) => { trace(reason); return 'fallback' as const }
    if (config.openaiProtocol === 'google_generate_content') return fallback('configured_generate_content')
    const explicit = config.openaiProtocol === 'google_interactions'
    const existing = this.sessions.get(request.sessionId)
    const previous = existing && (existing.calls.length === 0 || existing.turnId === request.turnId)
      ? existing
      : undefined
    if (existing?.turnId === request.turnId) this.sessions.delete(request.sessionId)
    if (!explicit && !previous && (request.internalCompactionInstruction === true || request.turnId.startsWith('compaction:'))) {
      return fallback('stateless_compaction')
    }
    const normalizedProvider = config.provider.trim().toLowerCase()
    const principal = config.credentialIdentity || wireHash(config.authToken || config.apiKey)
    const endpointKey = JSON.stringify([endpoint.interactionsUrl, endpoint.model, principal])
    // Routes Gemini 3+ and Gemini 4+ chat models through Interactions (gated via
    // `supportsGoogleNativeFileSlicing`); Gemini 2.5 and earlier stay on GenerateContent.
    if (endpoint.vertexLocation && !['global', 'us', 'eu'].includes(endpoint.vertexLocation)) return fallback('single_region')
    if (!explicit && (this.unsupportedEndpoints.has(endpointKey) || isSharedEndpointUnsupported(transport, endpointKey))) return fallback('unsupported_endpoint')
    if (config.store === false) return fallback('storage_disabled')
    // A storage constraint can change independently of endpoint support. Recheck
    // after the existing cooldown and never apply this hint to explicit store=true.
    const storageKey = !explicit && endpoint.isVertex && config.store === undefined ? 'storage:' + endpointKey : undefined
    if (storageKey && isSharedEndpointUnsupported(transport, storageKey)) return fallback('storage_policy')
    if (!usesOfficialGoogleGenerateContent(config) || config.requestMode === 'non_streaming'
      || request.finalOutput || !supportsGoogleNativeFileSlicing(endpoint.model)
      || /-(?:image|audio|robotics)(?:-|$)/iu.test(endpoint.model)) return fallback('request_mode')
    const scope = googleInteractionsContinuationScope(config, endpoint.canonicalEndpoint, endpoint.model)
    const preparationStarted = performance.now()
    const current = projectInteraction(request, wire, scope, previous?.messageCount)
    if (!current) return fallback('history_requires_generate')
    const { settings, serviceTier } = current
    const { system_instruction, tools: declarations, ...generation } = settings
    const system = wireHash(system_instruction ?? '')
    const parts = wire.systemInstruction?.parts
    const systemPrefix = parts?.length === 1 ? system : parts?.length ? wireHash(parts[0]!.text) : undefined
    const tools = wireHash(declarations ?? [])
    const settingsKey = wireHash([system, tools, generation])
    const match = (projected: typeof current) => {
      if (previous?.transport !== transport || previous.settings !== settingsKey) return undefined
      // Restore only the exact file occurrences retained by this session.
      for (const [index, file] of previous.files) {
        const image = projected.images[index]
        if (image && image.source.source.mediaType === file.sourceMimeType && googleImageDigest(image.source) === file.sha256) {
          delete image.block.data
          image.block.uri = file.uri
          image.block.mime_type = file.mimeType
        }
      }
      return deltaInput(projected, previous)
    }
    let projection = current
    let delta = match(current)
    // An unchanged text overlay can already be in the server's history. Recreate
    // its original position only to prove an exact prefix; never move a changed
    // overlay, a plugin/step placement, or anything in a full replay.
    const { turnScoped } = partitionHarnessExternalContext(request.context, request.messageTimeline, request)
    let turnContext = request.turnStartMessageIndex !== undefined && turnScoped.length
      && turnScoped.every(entry => entry.metadata?.placement === undefined && !entry.metadata?.pluginContext
        && entry.content.every(part => part.type === 'text'))
      ? { index: request.turnStartMessageIndex, hash: wireHash(turnScoped) } : undefined
    if (!delta && previous?.turnContext && turnContext?.hash === previous.turnContext.hash
      && previous.transport === transport && previous.settings === settingsKey
      && previous.turnContext.index < turnContext.index && current.boundary) {
      const anchored = projectInteraction(request, projectWire(request, previous.turnContext.index), scope, previous.messageCount)
      const retained = anchored && match(anchored)
      if (anchored && retained) {
        delta = retained
        projection = anchored
        turnContext = previous.turnContext
      }
    }
    // Budget the actual input before choosing Files API uploads. The budget
    // owner can try several sizes and return an earlier candidate. Keep that
    // candidate's full history and image references together for replay.
    // Input-only. Send on every continuation without changing the reusable prefix.
    const wireSettings = {
      ...settings,
      ...(serviceTier ? { service_tier: serviceTier } : {}),
      ...(wire.cacheControl?.mode === 'OFF' ? { cache_control: { mode: 'off' } } : {}),
    }
    const initialBody = { ...wireSettings, input: delta ?? projection.input, ...(delta && previous ? { previous_interaction_id: previous.id } : {}) }
    // Projection order can differ from request order (prefix context, parallel tools).
    // Only images in the outgoing input can participate in the byte budget.
    const firstImage = delta ? projection.boundary!.imageEnd : 0
    const sentImages = new Set(projection.images.slice(firstImage).map(image => image.source))
    for (let index = 0; index < firstImage; index++) sentImages.delete(projection.images[index]!.source)
    const revisions = new WeakMap<object, typeof projection>()
    const body = await prepareProviderImageWireRequest(request, candidate => {
      const revised = projectInteraction(candidate, projectWire(candidate, delta ? turnContext?.index : undefined), scope, previous?.messageCount)
      if (!revised) throw new Error('Invalid resized Google Interactions request.')
      const extra = delta && match(revised)
      // Reject a candidate that would change the prefix. The budget owner
      // retains the native body for advisory limits and enforces hard limits.
      if (delta && !extra) return initialBody
      const resized = { ...initialBody, input: extra ?? revised.input }
      revisions.set(resized, revised)
      return resized
    }, initialBody, sentImages)
    projection = revisions.get(body) ?? projection
    if (delta) delta = body.input
    const { input, images } = projection
    const sending = images.slice(firstImage)
    const files = new Map(delta ? previous?.files : undefined)
    // Fresh function results and Live frames are ephemeral. Keep the same bytes on
    // the incremental hop. A full replay still uses the ordinary Files policy.
    // https://ai.google.dev/gemini-api/docs/image-understanding (whole body)
    const inline = new Set<number>()
    if (!endpoint.isVertex && delta && sending.length && providerWireJsonSize(body, 'utf8') < 20_000_000) {
      const toolBlocks = new Set(delta.flatMap(step => step.type === 'function_result' && Array.isArray(step.result) ? step.result : []))
      sending.forEach(({ block, source }, index) => {
        if (toolBlocks.has(block) || source.name === 'live.jpg' || source.name === 'live.png') inline.add(index)
      })
    }
    const resolutionStarted = performance.now()
    const uploaded = endpoint.isVertex
      ? []
      : await resolveGoogleImages(sending.map(image => image.source), media, GOOGLE_INLINE_FILE_UPLOAD_THRESHOLD_BYTES, undefined, inline)
    const resolvedAt = performance.now()
    for (const [offset, { block, source }] of sending.entries()) {
      const file = uploaded[offset]
      if (file) {
        delete block.data
        block.uri = file.fileUri
        block.mime_type = file.mimeType
        files.set(firstImage + offset, { sha256: googleImageDigest(source), sourceMimeType: source.source.mediaType, mimeType: file.mimeType, uri: file.fileUri })
      } else if (block.uri !== undefined) {
        // A full replay re-evaluates even a previously uploaded occurrence.
        delete block.uri
        block.data = source.source.data
        block.mime_type = source.source.mediaType
      }
    }
    trace(delta ? 'reused' : !previous ? 'no_cursor' : previous.transport !== transport ? 'route_changed'
      : previous.tools !== tools ? 'tools_changed'
      : previous.system !== system ? (systemPrefix && systemPrefix === previous.systemPrefix ? 'system_suffix_changed' : 'system_changed')
      : previous.settings !== settingsKey ? 'generation_changed'
      : previous.turnContext?.hash !== turnContext?.hash ? 'context_changed'
      : 'history_changed')
    const output = new InteractionOutput(
      request.messages.flatMap(m => m.toolCalls?.map(c => c.id) ?? []),
      Boolean(request.hostedTools?.length),
      normalizedProvider,
    )
    const usages: HarnessModelUsage[] = []
    let allReported = true
    let allBreakdowns = true
    let settledFinal = false
    const tokens = new Set<string>()
    let continuation: string | undefined
    let continuationParentId: string | undefined
    let stepObserved = false
    let interactionId: string | undefined
    let inputHash: string | undefined
    let lastUsage: Record<string, unknown> | undefined
    const startedAt = Date.now()
    let receiptRecorded = false
    const recordReceipt = (usage: HarnessModelUsage, final: boolean, failed = false) => {
      receiptRecorded = true
      recordGeminiCacheReceipt(request, config, endpoint.model, {
        protocol: 'google-interactions', startedAt, mode: delta ? 'delta' : 'full',
        writesDisabled: wire.cacheControl?.mode === 'OFF', usage, final, failed,
      })
    }
    try {
      for (;;) {
        lastUsage = undefined
        stepObserved = false
        signal.throwIfAborted()
        const payload = continuation
          ? (continuationParentId
              ? { ...wireSettings, previous_interaction_id: continuationParentId, continuation_token: continuation }
              : { ...body, continuation_token: continuation })
          : body
        emitNativeRuntimeObservation(request.sessionId, { kind: 'wire_request', provider: config.provider,
          protocol: scope.protocol, requestId: request.requestId, turnId: request.turnId,
          endpoint: endpoint.interactionsUrl, payload })
        if (!continuation && hasProviderRequestManifestObserver(request.cacheHint)) {
          const estimate = (image: { detail: 'auto' | 'low' | 'high' | 'original'; width?: number; height?: number }) =>
            estimateProviderImageTokens({ provider: config.provider, model: endpoint.model, image })
          const manifest = buildProviderRequestManifest({
            protocol: 'google-interactions', operation: 'interactions.create', wireRequest: payload,
            model: endpoint.model, messages: body.input, system: body.system_instruction, tools: body.tools, imageTokenEstimator: estimate,
            ...(delta ? { continuationHistory: input } : {}),
          })
          inputHash = (manifest.continuationHistory ?? manifest).messagesHash.slice('sha256:'.length)
          publishProviderRequestManifest(request.cacheHint, manifest)
        }
        let terminal: Record<string, unknown> | undefined
        observeServiceTier(request.cacheHint, 'wire', payload, vertexSharedRequestType)
        const progress = providerTransportProgress(request.cacheHint)
        let sentAt = 0
        const stream = transport.streamInteractions(payload, {
          onTransportProgress: progress && ((phase, timing) => {
            if (phase === 'sent') sentAt = performance.now()
            if (!continuation && timing && sentAt) {
              const fileImages = uploaded.filter(Boolean).length
              timing.media = { filePreparationMs, imagePrepareMs: Math.round(resolutionStarted - preparationStarted),
                imageResolveMs: Math.round(resolvedAt - resolutionStarted), imageToSendMs: Math.round(sentAt - resolvedAt),
                inlineImages: sending.length - fileImages, fileImages }
            }
            progress(phase, timing)
          }),
          signal,
          recording,
          ...(vertexSharedRequestType ? { vertexSharedRequestType } : {}),
        })
        for await (const frame of attempt.watch(stream)) {
          observeServiceTier(request.cacheHint, 'receipt', frame)
          const type = frame.event_type
          if (interactionId && frame.interaction_id !== undefined && frame.interaction_id !== interactionId) {
            throw new Error('Mismatched Google Interactions stream ID.')
          }
          if (type === 'interaction.created') {
            if (interactionId || !record(frame.interaction) || typeof frame.interaction.id !== 'string' || !frame.interaction.id.trim()) {
              throw new Error('Invalid Google Interactions creation event.')
            }
            interactionId = frame.interaction.id
          } else if (type === 'interaction.status_update') {
            if (record(frame.usage)) lastUsage = mergeUsageSnapshot(lastUsage, frame.usage)
          } else if (type === 'step.start' || type === 'step.delta' || type === 'step.stop') {
            if (!interactionId) throw new Error('Google Interactions step arrived before creation.')
            const snapshot = type === 'step.start' ? undefined : interactionFrameUsage(frame)
            if (snapshot) lastUsage = mergeUsageSnapshot(lastUsage, snapshot)
            stepObserved = true
            yield* output.consume(frame)
          } else if (type === 'interaction.completed' && record(frame.interaction)) {
            terminal = frame.interaction
            break
          } else if (type === 'error' || type === 'interaction.failed' || (type === undefined && record(frame.error))) {
            throw googleProtocolError(
              frame.error ?? (record(frame.interaction) ? (frame.interaction.error ?? frame.interaction) : undefined) ?? frame,
              'Google Interactions failed.',
            )
          }
        }
        signal.throwIfAborted()
        if (!terminal) {
          usages.push(interactionUsage(lastUsage)?.usage ?? {})
          if (usages.some(u => Object.keys(u).length)) {
            yield { type: 'usage', final: false, usage: sumUsage(usages) }
          }
          yield* output.hosted.finish('incomplete')
          yield { type: 'done', finishReason: 'early_eof', nextAction: 'incomplete', outcome: {
            status: 'incomplete', reason: 'early_eof', retryable: !output.remoteActivity, message: 'Google Interactions stream ended before completion.',
          } }
          return 'handled'
        }
        if (interactionId && terminal.id !== undefined && terminal.id !== interactionId) {
          throw new Error('Mismatched Google Interactions completion ID.')
        }
        if (terminal.status === 'requires_action' && (!interactionId || !terminal.id)) {
          throw new Error('Missing Google Interactions tool request ID.')
        }
        if (typeof terminal.id === 'string') interactionId = terminal.id
        if (record(terminal.usage)) lastUsage = mergeUsageSnapshot(lastUsage, terminal.usage)
        const usage = interactionUsage(lastUsage)
        usages.push(usage?.usage ?? {})
        if (usage) emitNativeRuntimeObservation(request.sessionId, { kind: 'raw_usage', provider: config.provider,
          requestId: request.requestId, turnId: request.turnId, usage: lastUsage,
          ...cacheCounterEvidence(lastUsage?.total_cached_tokens) })
        const status = terminal.status
        // A delta is only a running estimate. Each accepted hop needs its own
        // terminal counters before we can treat a combined bill as complete.
        const rejected = status === 'failed' && !stepObserved && !lastUsage && !!continuation
        if (!rejected) {
          const counts = usage?.usage ?? {}
          const receipt = interactionUsage(terminal.usage)?.usage
          allReported &&= receipt?.totalTokens !== undefined || receipt?.inputTokens !== undefined || receipt?.outputTokens !== undefined
          allBreakdowns &&= Number.isSafeInteger(lastUsage?.total_input_tokens)
            && Number(lastUsage?.total_input_tokens) >= 0 && counts.outputTokens !== undefined
          settledFinal = allReported && (!continuation || allBreakdowns || usages.every(hop => hop.totalTokens !== undefined))
        }
        if (status === 'requires_continuation' && typeof terminal.continuation_token === 'string'
          && terminal.continuation_token && !tokens.has(terminal.continuation_token)) {
          continuation = terminal.continuation_token
          continuationParentId = interactionId
          tokens.add(continuation)
          output.nextHop()
          interactionId = undefined
          continue
        }
        const total = sumUsage(usages, rejected)
        if (usage || usages.some(u => Object.keys(u).length)) {
          recordReceipt(total, status === 'completed' && settledFinal, status === 'failed')
          yield { type: 'usage', final: settledFinal, usage: total }
        }
        if (status === 'incomplete' || status === 'requires_continuation') {
          // https://aistudio.google.com/docs/long-decode
          // Only a confirmed budget stop can enter Core's bounded length recovery.
          // A missing or repeated checkpoint is not permission to raise the limit.
          const maximum = wire.generationConfig?.maxOutputTokens
          const exhausted = status === 'incomplete' && (isGeminiHeliumModel(endpoint.model) || /^gemini-4(?:\.|-)/iu.test(endpoint.model))
            && (typeof terminal.continuation_token === 'string' && !!terminal.continuation_token.trim() && !tokens.has(terminal.continuation_token)
              || maximum !== undefined && maximum > 0 && (total.outputTokens ?? 0) >= maximum)
          yield* output.hosted.finish('incomplete')
          yield { type: 'done', finishReason: 'length', nextAction: 'incomplete', outcome: {
            status: 'incomplete', reason: exhausted ? 'max_tokens' : status, retryable: !output.remoteActivity,
            message: exhausted ? 'Google Interactions stopped at the output token limit. Partial output is retained.'
              : 'Google Interactions returned an incomplete generation.',
          } }
          return 'handled'
        }
        if (status !== 'requires_action' && status !== 'completed') {
          throw googleProtocolError(terminal.error ?? terminal, 'Google Interactions stopped with status ' + String(status))
        }
        const { calls, steps } = yield* output.settle(status)
        if (!calls.length && (status === 'requires_action' || !output.text)) throw new Error('Google Interactions returned no actionable output.')
        const publicKey = publicOutputKey(output.text, calls)
        for (const call of calls) yield { type: 'tool_call', call }
        const { groundingChunks, groundingSupports } = output.groundingData()
        if (groundingChunks.length > 0) {
          yield* output.hosted.observe({ groundingChunks, groundingSupports })
        }
        yield* output.hosted.finish('completed')
        yield { type: 'provider_continuation', continuation: createProviderContinuation(scope, { publicOutputKey: publicKey, steps }) }
        yield output.metadata(interactionId, endpoint.model, status)
        if (interactionId && !signal.aborted) {
          this.sessions.set(request.sessionId, {
            turnId: request.turnId, transport, id: interactionId, prefix: inputHash ?? wireHash(input),
            settings: settingsKey, system, systemPrefix, tools, turnContext,
            output: publicKey, messageCount: request.messages.length, files,
            calls: steps.filter(step => step.type === 'function_call')
              .map((step, index) => ({ id: calls[index]!.id, wireId: String(step.id) })),
          })
        }
        yield { type: 'done', finishReason: calls.length ? 'tool_calls' : 'stop', nextAction: calls.length ? 'host_tools' : 'complete' }
        return 'handled'
      }
    } catch (error) {
      const status = record(error) && typeof error.status === 'number' ? error.status : undefined
      if (!stepObserved && !signal.aborted && !continuation && record(error)) {
        if (isStaleFile(error)) {
          if (delta && previous && media.cachedUris) {
            const sentUris = new Set<string>()
            collectWireUris(delta, sentUris)
            const sentCachedUris = [...media.cachedUris].filter(uri => sentUris.has(uri))
            if (sentCachedUris.length > 0) {
              // Preserve the valid cursor and historical URIs; heal only stale URIs sent in this delta.
              media.cachedUris.clear()
              for (const uri of sentCachedUris) media.cachedUris.add(uri)
              this.sessions.set(request.sessionId, previous)
            }
          }
          return 'stale_file'
        }
        if (storageKey && !interactionId && (status === 400 || status === 403 || status === 412)
          && rejectsInteractionStorage(error)) {
          markSharedEndpointUnsupported(transport, storageKey)
          return fallback('storage_policy')
        }
        if (!explicit && !isProviderContextWindowExceeded(error, 'google-generate-content')
          && canFallbackToGenerateContent(status, String(error.message), Boolean(delta), endpoint.isVertex)) {
          if (!delta && (status === 404 || status === 501 || (endpoint.isVertex && isVertexInteractionsModelRejection(status, String(error.message))))) {
            this.unsupportedEndpoints.add(endpointKey)
            markSharedEndpointUnsupported(transport, endpointKey)
          }
          return fallback('protocol_rejected')
        }
      }
      if (!output.remoteActivity && !continuation && !request.signal.aborted && delta && previous
        && (status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500)
          || isRetryableTransportConnectionError(error)
          || (error instanceof Error && (error.name === 'TypeError' || /fetch|network|econn|timeout/iu.test(error.message))))) {
        this.sessions.set(request.sessionId, previous)
      }
      // Each accepted checkpoint has one usage entry. A terminal frame (even a
      // failed one) already appended and reported its own entry before throwing.
      const cancelled = attempt.cancelled(error)
      if (!cancelled && usages.length === tokens.size) {
        const pending = interactionUsage(lastUsage)
        if (pending || usages.some(u => Object.keys(u).length)) {
          // A created ID can precede explicit throttling. It is not evidence
          // that a step ran, but a bare disconnect is not a rejection either.
          const rejected = !attempt.timedOut && !pending && !stepObserved && (!interactionId || status === 429)
          yield { type: 'usage', final: settledFinal && rejected,
            usage: sumUsage([...usages, pending?.usage ?? {}], rejected) }
        }
      }
      yield* output.hosted.finish(cancelled ? 'cancelled' : 'incomplete')
      throw output.remoteActivity || continuation ? googleErrorAfterOutput(error) : error
    } finally {
      if (!receiptRecorded) {
        // A checkpoint is already in usages. Include the last open hop once,
        // with its own read denominator, without promoting it to a final bill.
        try {
          const hops = usages.length === tokens.size ? [...usages, interactionUsage(lastUsage)?.usage ?? {}] : usages
          if (hops.some(hop => Object.keys(hop).length)) recordReceipt(sumUsage(hops), false)
        } catch { /* Diagnostics only. */ }
      }
    }
  }
}
