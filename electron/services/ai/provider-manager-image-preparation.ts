// SPDX-License-Identifier: MPL-2.0
import type { HarnessContentPart, HarnessImagePart, HarnessModel, HarnessModelEvent, HarnessModelMessage, HarnessModelRequest, JsonObject } from '@hongbaoshu/harness-core'
import { readToolSizedImageHint } from '@hongbaoshu/harness-core'
import { modelInputIssue } from '../providers/capabilities/model-execution-policy'
import { providerWireJsonSize } from '../providers/protocol/provider-wire-json'
import { providerPreparationTiming } from '../providers/protocol/provider-request-manifest-observer'
import { imagePreparationIdentity } from '../providers/assets/verified-image-digest'
import { createHash } from 'node:crypto'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { CODEX_HIGH_IMAGE_BUDGET, OPENAI_ORIGINAL_IMAGE_BUDGET, openAIHighDetailPatchBudget, usesUnifiedOpenAIImageBudget } from '@shared/runtime/context/providerImagePolicy'
import { resolveOfficialOpenAICodexEndpoint, resolveOfficialOpenAIEndpoint } from '@shared/providers/providerDefaults'
import { usesOfficialGoogleGenerateContent } from '../providers/google-generate-content/endpoint'
import type { ProviderConfig } from './types'
import type { HarnessCoreModelDispatchLease } from './provider-manager-harness-core-model'
import { normalizeProviderImageTrailer, prepareProviderImage, ProviderImagePreparationUnavailable, type PreparedProviderImage, type ProviderImageLimits } from '../providers/assets/provider-image-preparation'
import { inheritProviderRequestFailure, readProviderRequestFailure } from '../providers/protocol/provider-request-failure'
import { bindProviderImageRequestPreparation, hasVoiceFrameRequest, providerWireImageBytes, wireContainsBase64Image } from '../providers/assets/provider-image-request-budget'

const SCRIPT_CU_VISUAL_RE = /(?:\[["'](?:observe|inspect_visual|act|window_manage)["']\]|\.(?:observe|inspect_visual|act|window_manage)\s*\()/u
const SCRIPT_NON_CU_IMAGE_RE = /(?:\[["'](?:read|file_read|view_image|browser|browser_take_screenshot)["']\]|\.(?:read|file_read|view_image|browser|browser_take_screenshot)\s*\()/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Prefer tool-managed images. For older transcripts, infer only desktop-only scripts. */
export function collectDesktopImageScriptResults(
  messages: readonly HarnessModelMessage[],
): ReadonlySet<HarnessModelMessage> {
  const matched = new Set<HarnessModelMessage>()
  const pending = new Set<string>()
  for (const msg of messages) {
    if (msg.role === 'tool' && msg.toolResult?.toolName === 'run_tool_script') {
      const inferred = pending.delete(msg.toolResult.callId)
      if (msg.content.some(part => part.type === 'image' && (readToolSizedImageHint(part) ?? inferred))) matched.add(msg)
    }
    if (msg.role !== 'assistant' || !Array.isArray(msg.toolCalls)) continue
    for (const call of msg.toolCalls) {
      if (call.name !== 'run_tool_script' || !isRecord(call.arguments)) continue
      const code = typeof call.arguments.code === 'string' ? call.arguments.code : ''
      if (code && SCRIPT_CU_VISUAL_RE.test(code) && !SCRIPT_NON_CU_IMAGE_RE.test(code)) {
        pending.add(call.id)
      }
    }
  }
  return matched
}

// A send copy must stop at the image boundary even when the endpoint has no
// resize policy, the image is tool-managed, or the caller requested original.
async function normalizeImageTrailers(request: HarnessModelRequest): Promise<HarnessModelRequest> {
  async function normalize<T extends { content: readonly HarnessContentPart[] }>(items: readonly T[]) {
    let changed: T[] | undefined
    for (const [i, item] of items.entries()) {
      let content: HarnessContentPart[] | undefined
      for (const [j, part] of item.content.entries()) {
        if (part.type !== 'image' || part.source.type !== 'base64') continue
        const copy = await normalizeProviderImageTrailer(part, request.signal)
        if (copy !== part) (content ??= item.content.slice())[j] = copy
      }
      if (content) (changed ??= items.slice())[i] = { ...item, content }
    }
    return changed ?? items
  }
  const messages = await normalize(request.messages)
  const context = await normalize(request.context)
  return messages === request.messages && context === request.context ? request : { ...request, messages, context }
}

function endpointRequestLimit(config: Readonly<ProviderConfig>): number | undefined {
  if (config.imageRequestMaxBytes === null) return undefined
  if (config.imageRequestMaxBytes !== undefined) {
    if (!Number.isSafeInteger(config.imageRequestMaxBytes) || config.imageRequestMaxBytes <= 0) {
      throw new RangeError('imageRequestMaxBytes must be a positive safe integer or null.')
    }
    return config.imageRequestMaxBytes
  }
  const fallback = ['anthropic', 'claude'].includes(config.provider.toLowerCase()) ? 'https://api.anthropic.com' : ''
  try {
    // Messages JSON body, MB (decimal), checked 2026-10-20. This is an
    // adaptation target, not a local rejection gate or a gateway default.
    // https://platform.claude.com/docs/en/api/errors#request-size-limits
    if (new URL(config.baseUrl || fallback).origin === 'https://api.anthropic.com') return 32_000_000
  } catch { /* No documented whole-request limit for an unknown endpoint. */ }
  return undefined
}

const originalDetailLimits: Readonly<ProviderImageLimits> = Object.freeze({
  maxWidth: OPENAI_ORIGINAL_IMAGE_BUDGET.maxEdge,
  maxHeight: OPENAI_ORIGINAL_IMAGE_BUDGET.maxEdge,
  patchSize: OPENAI_ORIGINAL_IMAGE_BUDGET.grid,
  maxPatches: OPENAI_ORIGINAL_IMAGE_BUDGET.maxPatches,
  resizeOriginal: true,
})

function endpointLimits(config: Readonly<ProviderConfig>, modelId?: string): Readonly<ProviderImageLimits> {
  const provider = config.provider.trim().toLowerCase()
  if (provider === 'google' && !config.protocolAdapterId && usesOfficialGoogleGenerateContent(config)) return {}
  const codex = provider === 'openai-codex' && resolveOfficialOpenAICodexEndpoint(config.baseUrl)
  const openai = provider === 'openai' && !config.oauthCredentials && resolveOfficialOpenAIEndpoint(config.baseUrl)
  if (!config.protocolAdapterId && (codex || openai)) {
    if (usesUnifiedOpenAIImageBudget(provider, modelId ?? config.model)) return originalDetailLimits
    if (codex) {
      const { maxEdge, grid, maxPatches } = CODEX_HIGH_IMAGE_BUDGET
      return { maxWidth: maxEdge, maxHeight: maxEdge, patchSize: grid, maxPatches }
    }
  }
  const maxPatches = openAIHighDetailPatchBudget(provider, modelId ?? config.model)
  const browsing = { maxWidth: 2048, maxHeight: 2048, ...(maxPatches ? { patchSize: 32, maxPatches } : {}) }
  const fallback = provider === 'anthropic' || provider === 'claude' ? 'https://api.anthropic.com'
    : provider === 'xai' || provider === 'grok' ? 'https://api.x.ai' : undefined
  let origin: string | undefined
  try { origin = new URL(config.baseUrl || fallback || '').origin } catch { return browsing }
  // Only direct endpoints establish these additional per-image format and byte limits.
  // https://platform.claude.com/docs/en/build-with-claude/vision
  if (origin === 'https://api.anthropic.com') return { ...browsing, maxBase64Bytes: 10_000_000 }
  // https://docs.x.ai/developers/model-capabilities/images/understanding
  if (origin === 'https://api.x.ai') return { ...browsing, maxBytes: 20 * 1024 * 1024, mediaTypes: ['image/png', 'image/jpeg'] }
  return browsing
}

interface PreparedRequest {
  readonly messages: HarnessModelRequest['messages']
  readonly context: HarnessModelRequest['context']
  readonly notes: readonly JsonObject[]
  readonly unavailable?: string
  readonly images: readonly ImageCopy[]
}

interface ImageCopy {
  readonly preservePixels: boolean
  readonly result: PreparedProviderImage
  readonly unavailable?: string
}

function sameImageSource(left: Readonly<HarnessImagePart>, right: Readonly<HarnessImagePart>): boolean {
  return left.source.type === 'base64' && right.source.type === 'base64'
    ? left.source.data === right.source.data && left.source.mediaType === right.source.mediaType
    : left.source.type === 'url' && right.source.type === 'url' && left.source.url === right.source.url
}

const cachedPreparedCopyKeys = new WeakMap<HarnessImagePart, Map<string, string>>()

function preparedCopyCacheKey(part: Readonly<HarnessImagePart>, limits: Readonly<ProviderImageLimits>): string {
  const limitsJson = JSON.stringify(limits)
  const immutable = Object.isFrozen(part) && Object.isFrozen(part.source)
  if (immutable) {
    const existing = cachedPreparedCopyKeys.get(part)?.get(limitsJson)
    if (existing !== undefined) return existing
  }
  const hash = createHash('sha256')
  hash.update(limitsJson)
  hash.update(`\0${part.detail ?? 'auto'}\0${part.width ?? ''}\0${part.height ?? ''}\0${part.source.mediaType}\0`)
  hash.update(imagePreparationIdentity(part))
  const key = hash.digest('hex')
  if (immutable) {
    let byLimits = cachedPreparedCopyKeys.get(part)
    if (!byLimits) { byLimits = new Map(); cachedPreparedCopyKeys.set(part, byLimits) }
    byLimits.set(limitsJson, key)
  }
  return key
}

function reusePreparedImage(part: Readonly<HarnessImagePart>, result: PreparedProviderImage): PreparedProviderImage {
  return { ...result, image: Object.freeze({ ...part, source: result.image.source, width: result.image.width, height: result.image.height }) }
}

async function prepareRequest(request: HarnessModelRequest, limits: Readonly<ProviderImageLimits>, preparedCopies: PreparedImageCache, byteTargets?: readonly (number | undefined)[]): Promise<PreparedRequest> {
  const notes: JsonObject[] = []
  const images: ImageCopy[] = []
  let unavailable: string | undefined
  const originalCrops = new Set<string>()
  let desktopScripts: ReadonlySet<HarnessModelMessage> | undefined
  const content = async (parts: readonly HarnessContentPart[], message?: HarnessModelMessage) => {
    const tool = message?.toolResult
    const crop = tool?.toolName === 'view_image' && originalCrops.delete(tool.callId)
    const prepared: HarnessContentPart[] = []
    for (const part of parts) {
      request.signal.throwIfAborted()
      if (part.type !== 'image') { prepared.push(part); continue }
      const preservePixels = part.detail === 'original' || (crop && part.detail !== 'low')
      const target = byteTargets?.[images.length]
      let result: PreparedProviderImage
      try {
        const managed = readToolSizedImageHint(part) ?? (isComputerUseToolName(tool?.toolName)
          || Boolean(message && tool?.toolName === 'run_tool_script' && (desktopScripts ??= collectDesktopImageScriptResults(request.messages)).has(message)))
        // Desktop screenshots and explicit crops already have a coordinate frame.
        // Original-detail uploads use only their model grid, never a byte-budget retry.
        const gridOnly = limits.resizeOriginal && part.detail === 'original' && !managed && !crop
        if ((preservePixels && !gridOnly) || (managed && target === undefined) || part.source.type !== 'base64') {
          result = { image: part, changed: false }
        } else {
          const imageLimits: Readonly<ProviderImageLimits> = gridOnly ? originalDetailLimits : managed ? {} : limits
          const effectiveLimits = target === undefined ? imageLimits
            : { ...imageLimits, maxBase64Bytes: Math.min(target, imageLimits.maxBase64Bytes ?? Infinity) }
          const cacheKey = preparedCopyCacheKey(part, effectiveLimits)
          const cached = preparedCopies.get(cacheKey)
          if (cached === 'unchanged') {
            result = { image: part, changed: false }
          } else if (cached) {
            result = reusePreparedImage(part, cached)
          } else {
            result = await prepareProviderImage(part, effectiveLimits, request.signal)
            preparedCopies.set(cacheKey, result.changed ? result : 'unchanged')
          }
        }
      }
      catch (error) {
        if (!(error instanceof ProviderImagePreparationUnavailable)) throw error
        unavailable ??= error.message
        images.push({ preservePixels, result: { image: part, changed: false }, unavailable: error.message })
        prepared.push(part)
        continue
      }
      images.push({ preservePixels, result })
      prepared.push(result.image)
      if (!result.changed) continue
      notes.push({ ...(part.name ? { name: part.name } : {}), originalWidth: result.originalWidth!, originalHeight: result.originalHeight!,
        width: result.image.width!, height: result.image.height!, originalBytes: result.originalBytes!, sentBytes: result.sentBytes! })
      prepared.push({ type: 'text', text: `[HBS image preparation: ${part.name ? JSON.stringify(part.name) + ' ' : ''}send copy ${result.image.width}×${result.image.height}, original display size ${result.originalWidth}×${result.originalHeight}. For pixel coordinates, scale to the original display dimensions. Normalized coordinates (0–1000) keep the same proportions and need no conversion.]` })
    }
    return Object.freeze(prepared)
  }
  const messages: HarnessModelMessage[] = []
  for (const message of request.messages) {
    for (const call of message.toolCalls ?? []) {
      if (call.name === 'view_image' && call.arguments?.crop && call.arguments.detail !== 'low') originalCrops.add(call.id)
    }
    messages.push(Object.freeze({ ...message, content: await content(message.content, message) }))
  }
  const context = []
  for (const entry of request.context) context.push(Object.freeze({ ...entry, content: await content(entry.content) }))
  return { messages: Object.freeze(messages), context: Object.freeze(context), notes: Object.freeze(notes), images: Object.freeze(images), ...(unavailable ? { unavailable } : {}) }
}

function stricterLimits(current: Readonly<ProviderImageLimits>, reported: Readonly<ProviderImageLimits>, config: Readonly<ProviderConfig>): ProviderImageLimits | undefined {
  const next = { ...current }
  let changed = false
  for (const key of ['maxBytes', 'maxBase64Bytes', 'maxWidth', 'maxHeight'] as const) {
    const value = reported[key]
    if (value !== undefined && (current[key] === undefined || value < current[key])) { next[key] = value; changed = true }
  }
  if (reported.maxPatches !== undefined && (current.maxPatches === undefined || reported.maxPatches < current.maxPatches)) {
    let origin: string | undefined
    try { origin = new URL(config.baseUrl || (config.provider === 'openai' ? 'https://api.openai.com' : '')).origin } catch { /* Unknown endpoint. */ }
    if (origin === 'https://api.openai.com') {
      // A direct endpoint may confirm a tighter grid than its model's browsing budget.
      next.maxPatches = reported.maxPatches; next.patchSize = 32; changed = true
    }
  }
  return changed ? next : undefined
}

function sameImageSources(left: PreparedRequest, right: PreparedRequest): boolean {
  const images = (value: PreparedRequest) => [...value.messages, ...value.context].flatMap(entry => entry.content.filter(part => part.type === 'image'))
  const previous = images(left)
  const next = images(right)
  return previous.length === next.length && previous.every((image, index) => {
    const other = next[index]!
    return sameImageSource(image, other)
  })
}

type EndpointImageLimits = { limits: Readonly<ProviderImageLimits>; requestMaxBytes?: number }
type SettledImageTarget = { readonly key: string; readonly target: number | undefined }

// A Google Interactions cursor can outlive a dispatch lease. Keep only digests and
// send-size targets with its model owner, never the original bytes or resized copies.
const googleImageTargets = new WeakMap<HarnessModel, BoundedLruMap<string, readonly SettledImageTarget[]>>()

const MAX_PREPARED_COPY_BYTES = 128 * 1024 * 1024

type CachedImage = PreparedProviderImage | 'unchanged'
class PreparedImageCache extends BoundedLruMap<string, CachedImage> {
  override set(key: string, value: CachedImage): this {
    const payloadSize = (copy: CachedImage) => copy !== 'unchanged' && copy.image.source.type === 'base64' ? copy.image.source.data.length : 0
    if (payloadSize(value) > MAX_PREPARED_COPY_BYTES) return this
    super.set(key, value)
    let bytes = 0
    for (const copy of this.values()) bytes += payloadSize(copy)
    for (const [id, copy] of this.entriesIterator()) {
      if (bytes <= MAX_PREPARED_COPY_BYTES) break
      this.delete(id)
      bytes -= payloadSize(copy)
    }
    return this
  }
}

/** Do not transfer previous turns' generated/file pixels to a new sampling
 * recipient on replay or compaction. Preserve the original transcript and
 * the tool pair, and leave live desktop observations and user uploads alone. */
export function projectHistoricalToolImages(request: HarnessModelRequest): HarnessModelRequest {
  const boundary = request.turnStartMessageIndex
  if (!boundary) return request
  const calls = new Map<string, string>()
  let changed = false
  const messages = request.messages.map((message, index) => {
    if (index >= boundary) return message
    for (const call of message.toolCalls ?? []) {
      if (call.name === 'access_tool_catalog' && typeof call.arguments?.name === 'string') calls.set(call.id, call.arguments.name)
    }
    const result = message.toolResult
    if (!result || !message.content.some(part => part.type === 'image')) return message
    const name = calls.get(result.callId) ?? result.toolName
    if (!['generate_image', 'view_image', 'read', 'file_read', 'access_tool_catalog', 'read_tool_result', 'run_tool_script'].includes(name)) return message
    let removed = false
    const content = message.content.filter(part => {
      if (part.type !== 'image' || readToolSizedImageHint(part)) return true
      removed = true
      return false
    })
    if (!removed) return message
    changed = true
    return { ...message, content: [...content, { type: 'text' as const, text: 'Historical image withheld. Use view_image for a new authorized inspection.' }] }
  })
  return changed ? { ...request, messages } : request
}

type PrepareTransport = (session: string, model: string, signal: AbortSignal, turn: string) => void

/** The dispatch retains endpoint evidence across its sampling steps and credential leases. */
export function createProviderImagePreparation() {
  const endpoints = new Map<string, EndpointImageLimits>()
  const preparedCopies = new PreparedImageCache(64)
  const sessionTargets = new BoundedLruMap<string, readonly SettledImageTarget[]>(64)
  return {
    wrap: (lease: HarnessCoreModelDispatchLease, config: Readonly<ProviderConfig> | undefined,
      boundary: Readonly<{ sessionId: string; modelIdentity?: string }>, owner = lease.model, prepareTransport?: PrepareTransport) => {
      let targets = sessionTargets
      if (owner && config && !config.protocolAdapterId && usesOfficialGoogleGenerateContent(config)) {
        targets = googleImageTargets.get(owner) ?? new BoundedLruMap(64)
        googleImageTargets.set(owner, targets)
      }
      return prepareHarnessModelLeaseImages(lease, config, boundary, endpoints, preparedCopies, targets, prepareTransport)
    },
    dispose: () => {
      endpoints.clear()
      preparedCopies.clear()
      sessionTargets.clear()
    },
  }
}

/** Core owns retry count, delay and cancellation; each lease supplies its actual endpoint. */
function prepareHarnessModelLeaseImages(
  lease: HarnessCoreModelDispatchLease,
  config: Readonly<ProviderConfig> | undefined,
  boundary: Readonly<{ sessionId: string; modelIdentity?: string }>,
  endpoints: Map<string, EndpointImageLimits>,
  preparedCopies: PreparedImageCache,
  sessionTargets: BoundedLruMap<string, readonly SettledImageTarget[]>,
  prepareTransport?: PrepareTransport,
): HarnessCoreModelDispatchLease {
  if (!lease.model || !config) return lease
  const model = lease.model
  const modelId = boundary.modelIdentity ?? config.model
  const endpointKey = JSON.stringify([config.provider, config.baseUrl, modelId, config.protocolAdapterId])
  const sessionKey = JSON.stringify([endpointKey, boundary.sessionId])
  const policy: EndpointImageLimits = endpoints.get(endpointKey) ?? { limits: endpointLimits(config, modelId) }
  endpoints.set(endpointKey, policy)
  const configuredRequestLimit = endpointRequestLimit(config)
  let released = false
  const adapted: HarnessModel = {
    ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
    ...(model.releaseTurn === undefined ? {} : { releaseTurn: (sessionId: string, turnId: string) => model.releaseTurn!(sessionId, turnId) }),
    async *stream(original) {
      const timing = providerPreparationTiming(original.cacheHint)
      const started = timing ? performance.now() : 0
      let request = projectHistoricalToolImages(original)
      if (released || request.sessionId !== boundary.sessionId
          || (request.modelId !== undefined && request.modelId !== boundary.modelIdentity)) {
        yield* model.stream(request)
        return
      }
      // The policy and the selected credential are already pinned here. Start the
      // handshake alongside image normalization, even on a new voice session.
      if (prepareTransport && modelId && !config.verificationProbe && hasVoiceFrameRequest(request)) {
        prepareTransport(boundary.sessionId, modelId, request.signal, request.turnId)
      }
      try {
        request = await normalizeImageTrailers(request)
      } catch (error) {
        request.signal.throwIfAborted()
        yield { type: 'error', code: 'provider_image_preparation_failed', message: error instanceof Error ? error.message : 'Image preparation failed. Originals are retained.', retryable: false }
        return
      }
      const configuredLimit = config.modelCapabilityOverrides?.imageRequestMaxBytes
      const requestMaxBytes = configuredLimit ? Math.min(policy.requestMaxBytes ?? Infinity, configuredLimit) : policy.requestMaxBytes ?? configuredRequestLimit
      const unrestricted = !Object.keys(policy.limits).length && requestMaxBytes === undefined
      const imageKeys = [...request.messages, ...request.context].flatMap(entry =>
        entry.content.flatMap(part => part.type === 'image' ? [preparedCopyCacheKey(part, policy.limits)] : []))
      if (imageKeys.length === 0) { yield* model.stream(request); return }
      const priorTargets = sessionTargets.get(sessionKey)
      let prefixCount = 0
      if (priorTargets) {
        while (prefixCount < priorTargets.length && prefixCount < imageKeys.length
          && priorTargets[prefixCount]!.key === imageKeys[prefixCount]) {
          prefixCount += 1
        }
      }
      const initialTargets = requestMaxBytes !== undefined && prefixCount > 0
        && priorTargets!.slice(0, prefixCount).some(entry => entry.target !== undefined)
        ? imageKeys.map((_, index) => index < prefixCount ? priorTargets![index]!.target : undefined)
        : undefined
      let preparedRequest: PreparedRequest
      try {
        preparedRequest = unrestricted
          ? { messages: request.messages, context: request.context, images: [], notes: [] }
          : await prepareRequest(request, policy.limits, preparedCopies, initialTargets)
      } catch (error) {
        request.signal.throwIfAborted()
        yield { type: 'error', code: 'provider_image_preparation_failed', message: error instanceof Error ? error.message : 'Image preparation failed. Originals are retained.', retryable: false }
        return
      }
      if (timing) timing.imageInputMs = Math.round(performance.now() - started)
      const pending: HarnessModelEvent[] = []
      let outputObserved = false
      let settledTargets: readonly (number | undefined)[] | undefined = initialTargets
      const rememberSettledTargets = (targets: readonly (number | undefined)[] | undefined) => {
        sessionTargets.set(sessionKey, Object.freeze(imageKeys.map((key, index) => ({
          key,
          target: targets?.[index] !== undefined && targets[index]! > 0 ? targets[index] : undefined,
        }))))
      }
      const initialPreparedRequest = preparedRequest
      const candidate = { ...request, messages: initialPreparedRequest.messages, context: initialPreparedRequest.context }
      const latest = candidate.messages.at(-1)
      const crop = latest?.toolResult?.toolName === 'act' && latest.content[0]?.type === 'text'
        && latest.content[0].text.includes('"next_click"') ? latest.content[1] : undefined
      let observeClick: ((event: HarnessModelEvent) => void) | undefined
      let correctWireBudget: ((limit: number) => Promise<boolean>) | undefined
      const unbind = bindProviderImageRequestPreparation(candidate, async (project, initialWire, sentImages) => {
        // Each projection (including a protocol fallback or file retry) starts
        // from candidate. Do not pair its original wire with a previous resize.
        preparedRequest = initialPreparedRequest
        settledTargets = initialTargets
        let wire = initialWire
        // Keep eligibility by occurrence, since the resized copies get new identities
        // and the protocol may reorder context, messages and tool results.
        const eligible = sentImages && [...candidate.messages, ...candidate.context]
          .flatMap(entry => entry.content.filter(part => part.type === 'image').map(part => sentImages.has(part)))
        correctWireBudget = async limit => {
          const originalWire = wire
          let prepared = preparedRequest
          if (unrestricted && !prepared.images.length) {
            prepared = await prepareRequest(request, policy.limits, preparedCopies, initialTargets)
          }
          let bodyBytes = providerWireJsonSize(wire, 'utf8')
          let activeTargets = settledTargets?.slice()
          const adaptRange = async (fromIndex: number) => {
            let previousTargets = activeTargets
            while (bodyBytes > limit) {
              request.signal.throwIfAborted()
              // A stateful request may omit the entire history. Count only mutable
              // occurrences actually present on the wire, including repeated images.
              const occurrences = new Map<string, number[]>()
              for (let index = fromIndex; index < prepared.images.length; index++) {
                if (eligible && !eligible[index]) continue
                const { result, preservePixels, unavailable } = prepared.images[index]!
                const source = result.image.source
                if (source.type !== 'base64' || preservePixels || unavailable) continue
                const indexes = occurrences.get(source.data)
                if (indexes) indexes.push(index)
                else occurrences.set(source.data, [index])
              }
              const onWire = new Set<number>()
              const encodedBytes = providerWireImageBytes(wire, data => {
                const index = occurrences.get(data)?.pop()
                if (index === undefined) return false
                onWire.add(index)
                return true
              })
              const available = limit - (bodyBytes - encodedBytes)
              if (encodedBytes === 0 || available <= 0) break
              const ratio = available / encodedBytes
              const targets = prepared.images.map(({ result }, index) => {
                if (!onWire.has(index) || result.image.source.type !== 'base64') return previousTargets?.[index]
                return Math.min(previousTargets?.[index] ?? Infinity, Math.floor(result.image.source.data.length * ratio / 4) * 4)
              })
              if (targets.every((target, index) => target === previousTargets?.[index]
                || (index >= fromIndex && (target === undefined || target <= 0)))) break
              // Each attempt starts from the authoritative original, never from a
              // previously resized copy. Re-measure JSON, including added notices.
              const next = await prepareRequest(request, policy.limits, preparedCopies, targets.map(target => target !== undefined && target > 0 ? target : undefined))
              const nextWire = project({ ...request, messages: next.messages, context: next.context })
              const nextBytes = providerWireJsonSize(nextWire, 'utf8')
              if (nextBytes >= bodyBytes) break
              prepared = next
              wire = nextWire
              bodyBytes = nextBytes
              previousTargets = targets
            }
            activeTargets = previousTargets
          }
          // Adapt newly appended images first so historical prefix base64 bytes stay cache-identical.
          if (prefixCount > 0 && prefixCount < prepared.images.length) await adaptRange(prefixCount)
          if (bodyBytes > limit) await adaptRange(0)
          if (bodyBytes > limit) {
            // Preserve the native attempt when an advisory target cannot fit
            // (original detail, animation, fixed text/tools or unsupported data).
            wire = originalWire
            preparedRequest = { ...preparedRequest, unavailable: `The ${limit}-byte request target could not be met by preparing image send copies. The native request is retained.` }
            return false
          }
          settledTargets = activeTargets
          rememberSettledTargets(activeTargets)
          const changed = !sameImageSources(preparedRequest, prepared)
          preparedRequest = prepared
          return changed
        }
        if (requestMaxBytes !== undefined) await correctWireBudget(requestMaxBytes)
        const issue = modelInputIssue(config, request)
        if (issue) throw new Error(issue)
        const liveLimit = config.liveModelOverrides?.().imageRequestMaxBytes
        if ((configuredLimit || liveLimit) && providerWireJsonSize(wire, 'utf8') > Math.min(configuredLimit ?? Infinity, liveLimit ?? Infinity)) {
          // The native request was not sent. Do not attach an advisory fallback notice.
          preparedRequest = initialPreparedRequest
          throw new Error('provider_image_request_limit_exceeded')
        }
        // Bind only if the exact crop is still present after the final image
        // projection. A missing image or a text-only reference cannot authorize input.
        if (crop?.type === 'image' && crop.source.type === 'base64') {
          const encoded = crop.source.data
          observeClick = undefined
          if ((!sentImages || sentImages.has(crop)) && wireContainsBase64Image(wire, encoded)) {
            const { observeDesktopPointInput } = await import('../computer-use/computer-use-service')
            observeClick = observeDesktopPointInput(candidate)
          }
        }
        return wire
      })
      try {
        for await (const event of model.stream(candidate)) {
          request.signal.throwIfAborted()
          observeClick?.(event)
          if (event.type === 'usage') { yield event; continue }
          if (event.type === 'metadata') {
            if (outputObserved) yield event
            else pending.push(event)
            continue
          }
          if ((event.type === 'text_delta' || event.type === 'reasoning_delta') && event.delta.length === 0) continue
          if (event.type === 'error') {
            const failure = readProviderRequestFailure(event)
            // Ordinary 400/413 errors also start as non-retryable. Respect an explicit server veto before preparing a retry.
            const canCorrect = !outputObserved && !failure?.activityObserved && !failure?.preventFailover
            if (canCorrect && failure?.requestMaxBytes !== undefined && correctWireBudget) {
              policy.requestMaxBytes = Math.min(policy.requestMaxBytes ?? Infinity, failure.requestMaxBytes)
              try {
                if (await correctWireBudget(policy.requestMaxBytes)) {
                  yield inheritProviderRequestFailure({ ...event, retryable: true,
                    message: `${event.message} Image send copies now fit the reported request-body limit; originals are retained.` }, event)
                  return
                }
              } catch { request.signal.throwIfAborted() }
            }
            const next = canCorrect && failure?.imageLimits
              ? stricterLimits(policy.limits, failure.imageLimits, config) : undefined
            let unavailable = preparedRequest.unavailable
            if (next) {
              policy.limits = next
              try {
                const prepared = await prepareRequest(request, next, preparedCopies)
                unavailable = prepared.unavailable
                // A caller requesting original pixels must not be silently overridden.
                if (prepared.notes.length > 0 && !sameImageSources(preparedRequest, prepared)) {
                  yield inheritProviderRequestFailure({ ...event, retryable: true,
                    message: `${event.message} A smaller image send copy is prepared for the request retry; originals are retained.` }, event)
                  return
                }
              } catch { request.signal.throwIfAborted() }
            }
            yield unavailable ? inheritProviderRequestFailure({ ...event, message: `${event.message} ${unavailable}` }, event) : event
            return
          }
          if (!outputObserved && preparedRequest.notes.length > 0) {
            yield { type: 'metadata', metadata: { imagePreparation: {
              source: 'hbs', originalsRetained: true, count: preparedRequest.notes.length,
              originalBytes: preparedRequest.notes.reduce((total, note) => total + Number(note.originalBytes), 0),
              sentBytes: preparedRequest.notes.reduce((total, note) => total + Number(note.sentBytes), 0),
            } } }
          }
          for (const metadata of pending.splice(0)) yield metadata
          outputObserved = true
          yield event
        }
        rememberSettledTargets(settledTargets)
      } finally { unbind() }
    },
  }
  return Object.freeze({ ...lease, model: Object.freeze(adapted), release: () => { released = true; lease.release() } })
}
