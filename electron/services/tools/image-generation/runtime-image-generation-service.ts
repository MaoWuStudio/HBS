// SPDX-License-Identifier: MPL-2.0
import { META_IMAGE } from '@shared/providers/capabilities/meta'
import { sessionModalityChannel } from '@shared/runtime/sessionExecutionRoute'
import { automaticProviderModel, decideProviderModel } from '../../providers/catalog/model-admission'
import { packageById } from '@shared/contracts/localModelCatalog'
import { generationValue, registeredGenerationTarget } from '../../providers/local/generation-models'
import { reservationError } from '../../providers/local/model-scheduler'
import { ensureGenerationService, requestManagedGeneration } from '../../providers/local/generation-service'
import { ComfyWorkflowError, requestComfyImages } from '../comfy-workflow'
import { encodeImageOutput, localImageArchive } from './local-image-output'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import { callModalityProvider, pluginModalityIssue } from '../../extensions/extension-modality-provider'
import { SseLines } from '@hongbaoshu/ai'
import { inferOpenAIProtocolErrorStatus } from '../../providers/protocol/openai-protocol-error'
import { googleProtocolError } from '../../providers/google-generate-content/protocol-error'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  ARTIFACT_DELIVERY_RESULT_TYPE,
  type ChatDeliveredArtifact,
} from '@shared/chat/chatArtifactDelivery'
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import {
  MAX_SOURCE_IMAGE_COUNT, UPSCALE_IMAGE_SIZES, nativeImageOperations, nativeImageOutput, supportsNativeImageOperations, type NativeImageOperation,
  DEFAULT_GOOGLE_IMAGE_MODEL,
  QWEN_IMAGE,
  DEFAULT_OPENAI_IMAGE_MODEL,
  GEMINI_IMAGE_ASPECT_RATIO_VALUES,
  GEMINI_IMAGE_SIZE_VALUES,
  GEMINI_IMAGE_THINKING_LEVEL_VALUES,
  isModalityProviderId,
  isRetiredOpenAIImageModel,
  normalizeModalityModelId,
  omitsOpenAIImageInputFidelity,
  OPENAI_IMAGE_QUALITY_VALUES,
  IMAGE_OUTPUT_FORMAT_VALUES,
  resolveGeminiImageThinkingLevel,
  resolveImageGenerationExecutionPreference,
  stripModalityCatalogVendorPrefix,
  supportedGeminiImageSizes,
  supportsGeminiExtremeAspectRatios,
  supportsGeminiImageBackground,
  type ClassifiedModalityEndpoint,
  type GeminiImageAspectRatio,
  type GeminiImageSize,
  type GeminiImageThinkingLevel,
  type ImageGenerationExecutionPreference,
  type ImageOutputFormat,
  type ModalityEndpointProtocol,
  type ModalityProviderId,
  type OpenAIImageQuality,
} from '@shared/contracts/modalityRouting'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { ImageGenerationToolProgress } from '@shared/tools/toolCallProgress'
import type { AppConfig } from '../../config/config-store'
import { readSessionAttachmentBytes } from '../../persistence/database/session-file-attachments'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import {
  createDecodedProviderImageSidecar,
  type ProviderImageSidecar,
} from '../../providers/assets/provider-image-sidecar'
import { observeRateLimitFetch } from '../../providers/usage/provider-rate-observations'
import { resolveProviderHostFetch, restrictLoopbackFetch } from '../../providers/protocol/host-fetch'
import { generatedImageDimensions } from '../../providers/assets/provider-image-sidecar'
import { prepareGeneration, type GenerationContext } from '../generation-parameters'
import { transformImageWithSharp } from '../../providers/assets/sharp-runtime'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import {
  allowsModalityKeyFailover,
  collectModalityChannelSecrets,
  inferModalityProviderFromModel,
  inspectConfiguredModalityChannel,
  isRetryableCredentialHttpStatus,
  loadActiveModalityConfigSnapshot,
  readUpstreamErrorDetail,
  redactModalitySecret,
  selectNextModalityApiKey,
  type ModalityCredentialRecovery,
  type ResolvedModalityChannel,
} from '../modality-provider-credentials'
import { deliverArtifact } from '../workspace-files/deliver-artifact'
import { fingerprint } from './image-journal'
import type { ImageTransfer } from './image-transfer'
import { recoverImageStep } from './image-recovery'
import type { GeneratedImageFile } from '@shared/contracts/generationParameters'
import { nativeBody, nativeResult, upscaleInputIssue } from './native-image'
import { checkImageOutput, imageFormatSupport, resolveImageOutput } from './image-output'
import {
  issueManagedGeneratedImageWriteLease,
  shouldRouteDefaultGeneratedImageToManagedStore,
  tryIssueManagedGeneratedImageReadLease,
} from './managed-generated-images-authority'

const MAX_SOURCE_IMAGE_BYTES = 25 * 1024 * 1024
const GEMINI_INTERACTIONS_API_REVISION = '2026-05-20'

export interface ImageGenerationToolExecutionInput {
  readonly generationContext?: GenerationContext
  readonly args: Readonly<Record<string, unknown>>
  readonly sessionId: string
  readonly sessionPreference?: unknown
  readonly chatModel?: string | undefined
  readonly tracking?: { transfer: ImageTransfer; invocation: { turnId: string; callId: string; modelTurn: number } }
  readonly activeChatProvider?: string | undefined
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly filesystemAuthority: WorkspaceFilesystemAuthorityPort
  readonly readOnlySandbox?: boolean | undefined
  readonly configSnapshot?: AppConfig | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly signal?: AbortSignal | undefined
  readonly onImageGenerationProgress?: ((progress: ImageGenerationToolProgress) => void) | undefined
  readonly onProviderMediaReady?: ((sidecar: ProviderImageSidecar) => void) | undefined
  readonly onFileMutationTargetStart?: (() => void) | undefined
}

export interface ImageGenerationToolResultData {
  readonly type: typeof ARTIFACT_DELIVERY_RESULT_TYPE
  readonly schemaVersion: 1
  readonly artifact: ChatDeliveredArtifact
  readonly stepId?: string
  readonly files?: string[]
  readonly partial?: boolean
  readonly expected?: number
  readonly status: 'completed' | 'blocked' | 'failed'
  readonly provider?: string | undefined
  readonly protocol?: string | undefined
  readonly model?: string | undefined
  readonly relativePath?: string | undefined
  readonly mimeType?: string | undefined
  readonly revisedPrompt?: string | undefined
  readonly textOutput?: string | undefined
  readonly reasonCode?: string | undefined
  readonly message?: string | undefined
}

export type ImageGenerationServiceOutcome =
  | {
      readonly status: 'completed'
      readonly data: ImageGenerationToolResultData
    }
  | {
      readonly status: 'blocked' | 'failed'
      readonly retryAt?: number
      readonly reasonCode: string
      readonly message: string
      readonly data: {
        readonly status: 'blocked' | 'failed'
        readonly retryAt?: number
        readonly reasonCode: string
        readonly message: string
      }
    }

interface LoadedReferenceFile {
  readonly relativePath: string
  readonly fileName: string
  readonly mimeType: string
  readonly bytes: Buffer
}

interface GeneratedImageContent {
  readonly imageUsage?: { inputImageCount?: number; outputImageCount?: number }
  readonly entries?: string[]
  readonly manifest?: GeneratedImageFile[]
  readonly missing?: string[]
  readonly upstreamError?: boolean
  readonly warning?: string
  readonly partial?: boolean
  readonly expected?: number
  readonly bytes: Buffer
  readonly revisedPrompt?: string | undefined
  readonly textOutput?: string | undefined
}

interface RawGeneratedImagePayload extends GeneratedImageContent {
  readonly mimeType: string
  readonly extension: ImageOutputFormat
}

function fail(
  status: 'blocked' | 'failed',
  reasonCode: string,
  message: string,
  recovery?: ModalityCredentialRecovery,
): ImageGenerationServiceOutcome {
  return {
    status,
    reasonCode,
    message,
    ...recovery,
    data: { status, reasonCode, message, ...recovery },
  }
}

function inferInputImageMimeType(filePath: string, bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'image/gif'
  }
  if (
    bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  return null
}

function sanitizePromptSlug(prompt: string): string {
  const ascii = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
  return ascii || 'image'
}

function defaultGeneratedRelativePath(prompt: string, extension: ImageOutputFormat | 'zip'): string {
  const stamp = new Date().toISOString().replace(/[-:T]/gu, '').slice(0, 14)
  const shortId = randomUUID().slice(0, 8)
  return `generated-images/${stamp}-${sanitizePromptSlug(prompt)}-${shortId}.${extension}`
}

async function readLocalImageFile(
  requestedPath: string,
  context: Readonly<ToolExecutionContext>,
  authority: WorkspaceFilesystemAuthorityPort,
  options?: {
    readonly sessionId?: string | undefined
    readonly config?: AppConfig | undefined
  },
): Promise<LoadedReferenceFile> {
  if (isChatAttachmentReadAddress(requestedPath)) {
    const sessionId = options?.sessionId ?? context.sessionId
    if (!sessionId) {
      throw new Error(`image_input_session_attachment_unavailable:${requestedPath}`)
    }
    const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
    const attachment = await readSessionAttachmentBytes(sessionId, requestedPath)
    if (getMainSessionRuntimeAuthorityGeneration(sessionId) !== generation) {
      throw new Error('Attachment session authority has been revoked.')
    }
    if (attachment.bytes.byteLength <= 0 || attachment.bytes.byteLength > MAX_SOURCE_IMAGE_BYTES) {
      throw new Error(`image_input_size_exceeded:${requestedPath}`)
    }
    const mimeType = inferInputImageMimeType(attachment.name, attachment.bytes)
    if (!mimeType) {
      throw new Error(`image_input_unsupported_format:${requestedPath}`)
    }
    return {
      relativePath: requestedPath,
      fileName: attachment.name,
      mimeType,
      bytes: attachment.bytes,
    }
  }

  const tryReadFromContext = async (readContext: Readonly<ToolExecutionContext>, targetPath: string): Promise<LoadedReferenceFile> => {
    const target = authority.resolvePathWithinToolExecutionContext(readContext, targetPath, 'read')
    const identity = authority.captureHostReadableFileIdentity({ context: readContext, target })
    const bytes = await authority.readHostReadableFileAsync({
      context: readContext,
      target,
      expectedIdentity: identity,
      maxBytes: MAX_SOURCE_IMAGE_BYTES,
    })
    const mimeType = inferInputImageMimeType(target.absolutePath, bytes)
    if (!mimeType) {
      throw new Error(`image_input_unsupported_format:${requestedPath}`)
    }
    return {
      relativePath: target.relativePath,
      fileName: path.basename(target.absolutePath),
      mimeType,
      bytes,
    }
  }

  try {
    return await tryReadFromContext(context, requestedPath)
  } catch (primaryError) {
    const code = (primaryError as NodeJS.ErrnoException | null)?.code
    const message = primaryError instanceof Error ? primaryError.message : ''
    const eligibleForManagedFallback = code === 'ENOENT'
      || code === 'ENOTDIR'
      || message.includes('workspace_path_outside_registered_root')
      || message.includes('ENOENT')
    if (!eligibleForManagedFallback) {
      throw primaryError
    }
    const managedLease = tryIssueManagedGeneratedImageReadLease({
      requestedPath,
      sessionId: options?.sessionId ?? context.sessionId,
      config: options?.config,
    })
    if (!managedLease) {
      throw primaryError
    }
    try {
      return await tryReadFromContext(managedLease.context, managedLease.target.absolutePath)
    } finally {
      managedLease.release()
    }
  }
}

function resolveTargetChannel(input: {
  channelId?: string | undefined
  explicitProvider: ModalityProviderId | undefined
  explicitModel: string | undefined
  outputFormat?: ImageOutputFormat | undefined
  preference: ImageGenerationExecutionPreference
  activeChatProvider: string | undefined
  needsImageEdit: boolean
  files?: readonly string[]
  config: AppConfig
}): { channel: ResolvedModalityChannel; requireKnownFormat?: boolean } | { reasonCode: string; message: string } {
  const boundId = input.channelId ?? (input.preference === 'meta_muse' || input.preference === 'qwen' || input.preference.startsWith('api_') || input.preference.startsWith('local-')
    ? input.preference
    : input.preference === 'auto'
      ? undefined
      : input.config.imageGenerationSettings?.channelId)
  if (!input.explicitProvider && boundId && (input.channelId || (boundId !== 'openai' && boundId !== 'google'
    && (input.preference === 'openai' || input.preference === boundId)))) {
    const channel = inspectConfiguredModalityChannel(boundId, input.config)
    return channel ? { channel } : { reasonCode: 'image_generation_provider_unconfigured', message: '所选图像渠道不可用。' }
  }
  const automatic = input.preference === 'auto' && !input.channelId && !input.explicitProvider && !input.explicitModel
  const active = automatic ? sessionModalityChannel(undefined, input.activeChatProvider) : undefined
  const purpose = input.needsImageEdit ? 'image-edit' : 'image'
  // Mixed credential pools can expose different formats. Keep the search on the selected channel.
  if (automatic && (input.outputFormat === 'gif' || input.outputFormat === 'svg')) {
    for (const id of active ? [active] : ['google', 'openai']) {
      if (id !== 'google' && id !== 'openai') continue
      const model = automaticProviderModel(id, input.config.providers[id], purpose,
        id === 'google' ? DEFAULT_GOOGLE_IMAGE_MODEL : DEFAULT_OPENAI_IMAGE_MODEL)
      const channel = inspectConfiguredModalityChannel(id, input.config, endpoint =>
        (!input.needsImageEdit || endpoint.supportsImageEdit)
        && imageFormatSupport(endpoint.protocol, model, input.outputFormat) === 'supported')
      if (channel && decideProviderModel(channel.channelId, channel.providerConfig, model, purpose).automatic) {
        return { channel, requireKnownFormat: true }
      }
    }
  }
  if (active) {
    const channel = inspectConfiguredModalityChannel(active, input.config)
    if (!channel || (!isModalityProviderId(active) && !registeredGenerationTarget(channel.providerConfig, 'image', undefined, input.needsImageEdit, input.files))) {
      return { reasonCode: 'image_generation_provider_unconfigured', message: '当前会话渠道没有可用的生图模型，可在能力路由中指定其他渠道。' }
    }
    if (input.needsImageEdit && !channel.endpoint.supportsImageEdit) {
      return { reasonCode: 'image_edit_not_supported_by_relay', message: '当前会话渠道不支持图片编辑。' }
    }
    return { channel }
  }
  const inferredProvider = input.explicitProvider ?? inferModalityProviderFromModel(input.explicitModel)
  const googleChannel = inspectConfiguredModalityChannel('google', input.config)
  const openaiChannel = inspectConfiguredModalityChannel('openai', input.config)

  if (inferredProvider === 'qwen') {
    const channel = inspectConfiguredModalityChannel('qwen', input.config, endpoint => endpoint.protocol === 'qwen_official')
    return channel ? { channel } : { reasonCode: 'image_generation_provider_unconfigured', message: '请检查百炼图像渠道的兼容模式地址和密钥。' }
  }
  if (inferredProvider === 'meta_muse') {
    const channel = inspectConfiguredModalityChannel('meta_muse', input.config, endpoint => endpoint.protocol === 'meta_official')
    return channel ? { channel } : { reasonCode: 'image_generation_provider_unconfigured', message: 'Meta Muse 图像渠道不可用。' }
  }
  if (inferredProvider) {
    const target = inferredProvider === 'google' ? googleChannel : openaiChannel
    if (!target) {
      return {
        reasonCode: 'image_generation_provider_unconfigured',
        message: `Requested ${inferredProvider === 'google' ? 'Gemini (google)' : 'OpenAI (openai)'} image generation, but no enabled API key channel is configured for '${inferredProvider}'. Configure it in Models & Channels first.`,
      }
    }
    return { channel: target }
  }

  if (input.preference === 'google') {
    if (!googleChannel) {
      return {
        reasonCode: 'image_generation_provider_unconfigured',
        message: 'Image generation routing is set to Gemini (google), but no enabled Google API key channel is configured.',
      }
    }
    return { channel: googleChannel }
  }

  if (input.preference === 'openai') {
    if (!openaiChannel) {
      return {
        reasonCode: 'image_generation_provider_unconfigured',
        message: 'Image generation routing is set to OpenAI (openai), but no enabled OpenAI API key channel is configured.',
      }
    }
    return { channel: openaiChannel }
  }

  // 'auto' preference
  const local = () => {
    for (const [id, settings] of Object.entries(input.config.providers)) {
      const target = registeredGenerationTarget(settings, 'image', input.explicitModel, input.needsImageEdit, input.files)
      if (target?.model) {
        const channel = inspectConfiguredModalityChannel(id, input.config)
        if (channel) return channel
      }
    }
  }
  const meta = inspectConfiguredModalityChannel('meta_muse', input.config, endpoint => endpoint.protocol === 'meta_official')
  const autoMeta = meta && !input.explicitModel && decideProviderModel('meta_muse', meta.providerConfig, META_IMAGE, purpose).automatic
    && imageFormatSupport(meta.endpoint.protocol, META_IMAGE, input.outputFormat) === 'supported' ? meta : undefined
  const qwen = !input.explicitModel && inspectConfiguredModalityChannel('qwen', input.config)
  const autoQwen = qwen && decideProviderModel('qwen', qwen.providerConfig, QWEN_IMAGE, purpose).automatic
    && imageFormatSupport(qwen.endpoint.protocol, QWEN_IMAGE, input.outputFormat) === 'supported' ? qwen : undefined

  if (input.needsImageEdit) {
    if (googleChannel?.endpoint.supportsImageEdit) return { channel: googleChannel }
    if (openaiChannel?.endpoint.supportsImageEdit) return { channel: openaiChannel }
    if (autoMeta) return { channel: autoMeta }
    const available = local()
    if (available) return { channel: available }
    if (autoQwen) return { channel: autoQwen }
    if (googleChannel || openaiChannel) {
      return {
        reasonCode: 'image_edit_not_supported_by_relay',
        message: 'The configured channels do not support reference images. Select an image editing model.',
      }
    }
  }

  if (googleChannel?.endpoint.protocol === 'google_native') return { channel: googleChannel }
  if (openaiChannel?.endpoint.protocol === 'openai_official') return { channel: openaiChannel }
  if (googleChannel?.endpoint.supportsImageGeneration) return { channel: googleChannel }
  if (openaiChannel?.endpoint.supportsImageGeneration) return { channel: openaiChannel }
  if (autoMeta) return { channel: autoMeta }
  const available = local()
  if (available) return { channel: available }
  if (autoQwen) return { channel: autoQwen }

  return {
    reasonCode: 'image_generation_provider_unconfigured',
    message: '未找到可用的图像生成渠道，请在「模型与渠道」中配置图像模型。',
  }
}

const OPENAI_DEFAULT_PARTIAL_IMAGE_COUNT = 2
const INLINE_PARTIAL_PREVIEW_FAST_PATH_MAX_BYTES = 96 * 1024
const INLINE_PARTIAL_PREVIEW_FALLBACK_MAX_BYTES = 512 * 1024

function supportsOpenAIStreamingPartialImages(
  model: string,
  outputFormat: ImageOutputFormat | undefined,
  channel: ResolvedModalityChannel,
): boolean {
  if (channel.endpoint.protocol !== 'openai_official') return false
  if (outputFormat === 'svg' || outputFormat === 'gif') return false
  return /^(?:gpt-image-|chatgpt-image-)/iu.test(model.trim())
}

async function buildCompactPartialPreviewDataUrl(
  rawBytes: Buffer,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (rawBytes.byteLength === 0) return undefined
  const safeMime = inferInputImageMimeType('', rawBytes)
  if (!safeMime || safeMime === 'image/gif') return undefined
  if (rawBytes.byteLength <= INLINE_PARTIAL_PREVIEW_FAST_PATH_MAX_BYTES) {
    return `data:${safeMime};base64,${rawBytes.toString('base64')}`
  }
  try {
    const resized = await transformImageWithSharp(
      {
        buffer: rawBytes,
        autoOrient: true,
        resize: { width: 640, height: 640, fit: 'inside', withoutEnlargement: true },
        format: { kind: 'webp', lossless: false },
      },
      signal ?? new AbortController().signal,
    )
    if (resized.byteLength > 0) {
      return `data:image/webp;base64,${resized.toString('base64')}`
    }
  } catch {
    // Fall back to bounded raw preview when isolated sharp worker is unavailable.
  }
  if (rawBytes.byteLength <= INLINE_PARTIAL_PREVIEW_FALLBACK_MAX_BYTES) {
    return `data:${safeMime};base64,${rawBytes.toString('base64')}`
  }
  return undefined
}

type ImageEndpointFailure = { ok: false; uncertain?: boolean; accepted?: boolean; status: number; detail: string; outputObserved?: boolean }
type ImageEndpointOutcome = { ok: true; generated: GeneratedImageContent } | ImageEndpointFailure

function imageRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// A rejected HTTP status alone is not proof that no paid output was produced.
async function readImageResponse(response: Response, apiKey: string, provider: 'google' | 'openai'):
Promise<ImageEndpointFailure | { ok: true; record: Record<string, unknown> }> {
  if (response.ok) {
    const record: unknown = await response.json()
    if (imageRecord(record)) return { ok: true, record }
    return { ok: false, status: 502, uncertain: true, detail: 'Invalid image response from ' + provider + '.' }
  }
  const raw = await response.text()
  let record: unknown
  try { record = JSON.parse(raw) } catch { /* Preserve diagnostics for non-JSON failures. */ }
  if (imageRecord(record) && (provider === 'google' ? hasGoogleOutput(record) : Array.isArray(record.data) && record.data.length)) {
    return { ok: true, record }
  }
  return { ok: false, status: response.status, detail: await readUpstreamErrorDetail(new Response(raw, { status: response.status }), [apiKey]) }
}

function hasGoogleOutput(record: Record<string, unknown>) {
  return Boolean(record.output_image)
    || (Array.isArray(record.outputs) && record.outputs.length > 0)
    || (Array.isArray(record.steps) && record.steps.some((step: unknown) => imageRecord(step)
      && step.type === 'model_output' && Array.isArray(step.content) && step.content.length))
}

// Retain only a final file, never a streaming preview or an invalid payload.
function incompleteImage(data: string, warning?: string): ImageEndpointOutcome {
  const bytes = Buffer.from(data, 'base64')
  const file = checkImageOutput(bytes, undefined)
  if (!file.ok || (file.extension !== 'svg' && !generatedImageDimensions(bytes).width)) {
    return { ok: false, status: 502, outputObserved: true, detail: 'No usable final image returned alongside the error.' }
  }
  return { ok: true, generated: { bytes, partial: true, upstreamError: true, ...(warning && { warning }) } }
}

async function parseOpenAIImageSseStream(input: {
  response: Response
  secrets: readonly string[]
  signal: AbortSignal | undefined
  onProgress: ((progress: ImageGenerationToolProgress) => void) | undefined
}): Promise<ImageEndpointOutcome> {
  const body = input.response.body
  if (!body) {
    return { ok: false, status: 502, uncertain: true, detail: 'OpenAI image event stream had an empty body.' }
  }
  const reader = body.getReader()
  const lines = new SseLines()
  let block: string[] = []
  let finalB64 = ''
  let revisedPrompt: string | undefined

  let outputObserved = false
  const handleEventBlock = async (eventLines: string[]): Promise<ImageEndpointOutcome | undefined> => {
    let eventName = ''
    const dataLines: string[] = []
    for (const line of eventLines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    const rawData = dataLines.join('\n').trim()
    if (!rawData || rawData === '[DONE]') return
    let parsed: unknown
    try {
      parsed = JSON.parse(rawData)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const ev = parsed as Record<string, unknown>
    const evType = typeof ev.type === 'string' && ev.type.trim() ? ev.type.trim() : eventName

    if (evType === 'error' || (ev.error && typeof ev.error === 'object')) {
      const errObj = ev.error && typeof ev.error === 'object' ? (ev.error as Record<string, unknown>) : ev
      const rawMessage = typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : 'Upstream image stream error.'
      if (evType.endsWith('.completed')) {
        const data = typeof ev.b64_json === 'string' ? ev.b64_json : ev.result
        if (typeof data === 'string' && data.trim()) finalB64 = data
      }
      if (finalB64) return incompleteImage(finalB64, redactModalitySecret(rawMessage, input.secrets))
      if (evType.endsWith('.partial_image') && (ev.partial_image_b64 || ev.b64_json)) outputObserved = true
      const status = typeof errObj.status === 'number' ? errObj.status : inferOpenAIProtocolErrorStatus(errObj.code ?? errObj.type, rawMessage)
      return { ok: false, status: status ?? 502, detail: redactModalitySecret(rawMessage, input.secrets), outputObserved }
    }

    if (evType.endsWith('.partial_image')) {
      const partialB64 = typeof ev.b64_json === 'string' && ev.b64_json.trim()
        ? ev.b64_json.trim()
        : typeof ev.partial_image_b64 === 'string' && ev.partial_image_b64.trim()
          ? ev.partial_image_b64.trim()
          : ''
      const idx = typeof ev.partial_image_index === 'number' && Number.isSafeInteger(ev.partial_image_index) && ev.partial_image_index >= 0
        ? ev.partial_image_index
        : 0
      if (partialB64) outputObserved = true
      if (partialB64 && input.onProgress) {
        const partialBytes = Buffer.from(partialB64, 'base64')
        const previewDataUrl = await buildCompactPartialPreviewDataUrl(partialBytes, input.signal)
        input.onProgress({
          kind: 'image_generation',
          phase: 'partial_image',
          partialImageIndex: idx,
          totalPartialImages: OPENAI_DEFAULT_PARTIAL_IMAGE_COUNT,
          ...(previewDataUrl ? { previewDataUrl } : {}),
        })
      }
      return
    }

    if (evType.endsWith('.completed')) {
      const completedB64 = typeof ev.b64_json === 'string' && ev.b64_json.trim()
        ? ev.b64_json.trim()
        : typeof ev.result === 'string' && ev.result.trim()
          ? ev.result.trim()
          : ''
      if (completedB64) {
        outputObserved = true
        finalB64 = completedB64
      }
      if (typeof ev.revised_prompt === 'string' && ev.revised_prompt.trim()) {
        revisedPrompt = ev.revised_prompt.trim()
      }
    }
    return
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      for (const line of lines.read(done ? undefined : value)) {
        if (line) block.push(line)
        else if (block.length) {
          const outcome = await handleEventBlock(block)
          if (outcome) return outcome
          block = []
        }
      }
      if (done) break
    }
    if (block.length) {
      const outcome = await handleEventBlock(block)
      if (outcome) return outcome
    }
  } finally {
    reader.releaseLock()
  }

  if (!finalB64) {
    return { ok: false, status: 502, uncertain: true, outputObserved, detail: 'OpenAI image event stream ended without a completed image payload.' }
  }
  const bytes = Buffer.from(finalB64, 'base64')
  if (bytes.byteLength === 0) {
    return { ok: false, status: 502, uncertain: true, detail: 'Decoded OpenAI streamed image payload was empty.' }
  }
  return {
    ok: true,
    generated: {
      bytes,
      ...(revisedPrompt ? { revisedPrompt } : {}),
    },
  }
}

async function callOpenAIImagesEndpoint(input: {
  channel: ResolvedModalityChannel
  apiKey: string
  model: string
  prompt: string
  sourceImages: readonly LoadedReferenceFile[]
  maskFile: LoadedReferenceFile | null
  markupFile: LoadedReferenceFile | null
  quality: OpenAIImageQuality | undefined
  outputFormat: ImageOutputFormat | undefined
  frameCount: number | undefined
  frameDurationMs: number | undefined
  size: string | undefined
  seed?: number | undefined
  local?: {
    n: number | undefined
    steps: number | undefined
    guidanceScale: number | undefined
    negativePrompt: string | undefined
    canArchive: boolean
  } | undefined
  background: string | undefined
  inputFidelity: string | undefined
  consistentEdit: boolean
  requestFetch: typeof fetch
  upstream: (id: unknown) => void
  signal: AbortSignal | undefined
  onProgress?: ((progress: ImageGenerationToolProgress) => void) | undefined
}): Promise<ImageEndpointOutcome> {
  const isEdit = input.sourceImages.length > 0
  const url = isEdit ? input.channel.endpoint.imagesEditsUrl : input.channel.endpoint.imagesGenerationsUrl
  if (!url) {
    return {
      ok: false,
      status: 400,
      detail: 'Target OpenAI-compatible endpoint does not expose the requested images route.',
    }
  }

  const useStreaming = Boolean(input.onProgress)
    && supportsOpenAIStreamingPartialImages(input.model, input.outputFormat, input.channel)
  input.onProgress?.({ kind: 'image_generation', phase: 'generating' })

  let response: Response
  const meta = input.channel.endpoint.protocol === 'meta_official'
  const qwen = input.channel.endpoint.protocol === 'qwen_official'
  const { n = 1, steps, guidanceScale, negativePrompt } = input.local ?? {}
  const fields = {
    model: input.model,
    prompt: input.prompt,
    n,
    ...(steps !== undefined && { num_inference_steps: steps }),
    ...(guidanceScale !== undefined && { guidance_scale: guidanceScale }),
    ...(negativePrompt !== undefined && { negative_prompt: negativePrompt }),
    ...(input.size ? { size: input.size } : {}),
    ...(input.seed !== undefined ? { seed: input.seed } : {}),
    ...(input.quality ? { quality: input.quality } : {}),
    ...(input.background ? { background: input.background } : {}),
    ...(input.outputFormat ? { output_format: input.outputFormat } : {}),
    ...(input.frameCount !== undefined ? { frame_count: input.frameCount } : {}),
    ...(input.frameDurationMs !== undefined ? { frame_duration_ms: input.frameDurationMs } : {}),
    ...(useStreaming ? { stream: true, partial_images: OPENAI_DEFAULT_PARTIAL_IMAGE_COUNT } : {}),
  }
  if (!isEdit || meta || qwen) {
    // Qwen sends edits as synchronous JSON on /images/generations. Request inline
    // bytes so the same approval and local recovery path owns the entire result.
    const body = qwen ? {
      model: input.model, prompt: input.prompt, n: 1, response_format: 'b64_json',
      ...(input.size && { size: input.size }),
      ...(input.seed !== undefined && { seed: input.seed }),
      ...(isEdit && { image: input.sourceImages.map(file => 'data:' + file.mimeType + ';base64,' + Buffer.from(file.bytes).toString('base64')) }),
      ...(input.consistentEdit && { consistent_edit: true }),
      ...(input.background === 'transparent' && { force_rgba: true }),
    } : {
      ...fields,
      ...(isEdit && { images: input.sourceImages.map(file => ({
        image_url: 'data:' + file.mimeType + ';base64,' + Buffer.from(file.bytes).toString('base64'),
      })) }),
    }
    response = await input.requestFetch(url, {
      method: 'POST',
      headers: {
        ...(input.apiKey && { Authorization: 'Bearer ' + input.apiKey }),
        'Content-Type': 'application/json',
        Accept: useStreaming ? 'text/event-stream, application/json' : 'application/json',
      },
      body: JSON.stringify(body),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } else {
    const form = new FormData()
    for (const [key, value] of Object.entries(fields)) form.append(key, String(value))
    const imageField = input.sourceImages.length === 1 ? 'image' : 'image[]'
    for (const file of input.sourceImages) {
      form.append(imageField, new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.fileName)
    }
    if (input.maskFile) {
      form.append('mask', new Blob([new Uint8Array(input.maskFile.bytes)], { type: input.maskFile.mimeType }), input.maskFile.fileName)
    }
    if (input.markupFile) {
      form.append('markup', new Blob([new Uint8Array(input.markupFile.bytes)], { type: input.markupFile.mimeType }), input.markupFile.fileName)
    }
    // CRITICAL: gpt-image-2.6 rejects input_fidelity on /v1/images/edits.
    if (input.inputFidelity && !omitsOpenAIImageInputFidelity(input.model)) {
      form.append('input_fidelity', input.inputFidelity)
    }
    response = await input.requestFetch(url, {
      method: 'POST',
      headers: {
        ...(input.apiKey && { Authorization: 'Bearer ' + input.apiKey }),
        Accept: useStreaming ? 'text/event-stream, application/json' : 'application/json',
      },
      body: form,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (response.ok && contentType.includes('text/event-stream')) {
    if (n > 1) {
      await response.body?.cancel().catch(() => {})
      return { ok: false, status: 502, uncertain: true, detail: '批量图像需要返回 JSON 图片数组，无法确认流式结果。' }
    }
    return parseOpenAIImageSseStream({
      response,
      secrets: [input.apiKey],
      signal: input.signal,
      onProgress: input.onProgress,
    })
  }

  const payload = await readImageResponse(response, input.apiKey, 'openai')
  if (!payload.ok) return payload
  const { record } = payload
  input.upstream(record.id)
  const items: unknown[] = Array.isArray(record.data) ? record.data : []
  if (input.local && (n > 1 || items.length > 1)) {
    if (!input.local.canArchive) return { ok: false, status: 502, outputObserved: true,
      detail: '本地服务返回了多张图片，单文件图片目标无法接收，请核对原任务。' }
    const bytes = items.map(item => imageRecord(item) && typeof item.b64_json === 'string'
      ? Buffer.from(item.b64_json, 'base64') : undefined)
    const upstreamError = !response.ok || !!record.error || record.status === 'failed' || items.some(item => imageRecord(item) && !!item.error)
    const generated = await localImageArchive(bytes, n, input.outputFormat, 'images', input.signal, upstreamError)
    return generated ? { ok: true, generated } : { ok: false, status: 502, uncertain: true, detail: '本地服务未返回可核验的批量图片。' }
  }
  const first = items[0]
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    return { ok: false, status: 502, uncertain: true, detail: 'OpenAI images response did not contain data[0].' }
  }
  const item = first as Record<string, unknown>
  const b64 = typeof item.b64_json === 'string' ? item.b64_json.trim() : ''
  if (!b64) {
    return { ok: false, status: 502, uncertain: true, detail: 'OpenAI images response did not contain b64_json image bytes.' }
  }
  if (!response.ok || record.error || record.status === 'failed' || item.error) return incompleteImage(b64)
  const bytes = Buffer.from(b64, 'base64')
  if (bytes.byteLength === 0) {
    return { ok: false, status: 502, detail: 'Decoded OpenAI image payload was empty.' }
  }
  const revisedPrompt = typeof item.revised_prompt === 'string' && item.revised_prompt.trim()
    ? item.revised_prompt.trim()
    : undefined
  const imageUsage: NonNullable<GeneratedImageContent['imageUsage']> = {}
  if (qwen && imageRecord(record.usage)) {
    const { input_image_count: inputs, output_image_count: outputs } = record.usage
    if (typeof inputs === 'number' && Number.isSafeInteger(inputs) && inputs >= 0) imageUsage.inputImageCount = inputs
    if (typeof outputs === 'number' && Number.isSafeInteger(outputs) && outputs >= 0) imageUsage.outputImageCount = outputs
  }
  return {
    ok: true,
    generated: {
      bytes,
      ...(Object.keys(imageUsage).length && { imageUsage }),
      ...(revisedPrompt ? { revisedPrompt } : {}),
    },
  }
}

async function callGeminiInteractionsEndpoint(input: {
  operation: NativeImageOperation | undefined
  layerCount: number | undefined
  channel: ResolvedModalityChannel
  apiKey: string
  model: string
  prompt: string
  sourceImages: readonly LoadedReferenceFile[]
  markupFile: LoadedReferenceFile | null
  outputFormat: ImageOutputFormat | undefined
  background: string | undefined
  aspectRatio: GeminiImageAspectRatio | undefined
  imageSize: GeminiImageSize | undefined
  thinkingLevel: GeminiImageThinkingLevel | undefined
  requestFetch: typeof fetch
  upstream: (id: unknown) => void
  signal: AbortSignal | undefined
  onProgress?: ((progress: ImageGenerationToolProgress) => void) | undefined
}): Promise<ImageEndpointOutcome> {
  const url = input.channel.endpoint.interactionsUrl
  if (!url) {
    return { ok: false, status: 400, detail: 'Gemini native /v1beta/interactions endpoint is unavailable.' }
  }
  input.onProgress?.({ kind: 'image_generation', phase: 'generating' })

  const inputBlocks: Array<Record<string, unknown>> = [
    { type: 'text', text: input.prompt },
    ...input.sourceImages.map((file) => ({
      type: 'image',
      mime_type: file.mimeType,
      data: file.bytes.toString('base64'),
    })),
  ]
  if (input.markupFile) {
    inputBlocks.push(
      { type: 'text', text: 'Transparent annotation markup layer indicating the target regions to edit:' },
      {
        type: 'image',
        mime_type: input.markupFile.mimeType,
        data: input.markupFile.bytes.toString('base64'),
      },
    )
  }

  const normalizedBackground = input.background?.trim().toLowerCase()
  const effectiveBackground = supportsGeminiImageBackground(input.model)
    && (normalizedBackground === 'auto' || normalizedBackground === 'opaque' || normalizedBackground === 'transparent')
    ? normalizedBackground
    : undefined

  // Request `image/jpeg` on the wire only when JPEG output is explicitly
  // desired and alpha transparency is not requested; omitting `mime_type`
  // yields native lossless PNG from Gemini so `png` / `webp` / transparent
  // outputs avoid lossy JPEG round-trip transcoding.
  const requestedMime = input.outputFormat === 'jpeg' && effectiveBackground !== 'transparent'
    ? 'image/jpeg'
    : undefined
  // Official Interactions ImageResponseFormat uses "512" on the wire for the 0.5K tier.
  const wireImageSize = input.imageSize === '0.5K' ? '512' : input.imageSize

  const responseFormat: Record<string, unknown> = {
    type: 'image',
    ...(requestedMime ? { mime_type: requestedMime } : {}),
    ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
    ...(wireImageSize ? { image_size: wireImageSize } : {}),
    ...(effectiveBackground ? { background: effectiveBackground } : {}),
  }

  const effectiveThinkingLevel = resolveGeminiImageThinkingLevel(input.model, input.thinkingLevel)

  let body: Record<string, unknown> = {
    model: stripModalityCatalogVendorPrefix(input.model),
    store: false,
    input: inputBlocks,
    response_format: responseFormat,
    ...(effectiveThinkingLevel ? { generation_config: { thinking_level: effectiveThinkingLevel } } : {}),
  }

  if (input.operation) body = nativeBody({ ...input, operation: input.operation }, body, inputBlocks,
    responseFormat, input.prompt, input.thinkingLevel)
  const response = await input.requestFetch(url, {
    method: 'POST',
    headers: {
      'x-goog-api-key': input.apiKey,
      'Api-Revision': GEMINI_INTERACTIONS_API_REVISION,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    ...(input.signal ? { signal: input.signal } : {}),
  })

  const payload = await readImageResponse(response, input.apiKey, 'google')
  if (!payload.ok) return payload
  const { record } = payload
  input.upstream(record.id)

  const upstreamError = !response.ok || record.status === 'failed' || !!record.error || (Array.isArray(record.errors) && record.errors.length > 0)
  const outputObserved = hasGoogleOutput(record)
  const failure = upstreamError ? googleProtocolError(record.error ?? record, 'Gemini image generation failed.') : undefined
  if (failure && !outputObserved) {
    return { ok: false, status: response.ok ? failure.status ?? 502 : response.status, detail: redactModalitySecret(failure.message, [input.apiKey]) }
  }

  if (!upstreamError && record.status !== undefined && record.status !== 'completed' && record.status !== 'budget_exceeded' && record.status !== 'cancelled') {
    return { ok: false, status: 502, uncertain: true, accepted: ['in_progress','queued','requires_action'].includes(String(record.status)),
      detail: 'Image request has no terminal completion.' }
  }
  if (input.operation) return nativeResult({ ...input, operation: input.operation }, record, upstreamError)
  let imageBase64 = ''
  const textFragments: string[] = []

  if (Array.isArray(record.steps)) {
    for (const rawStep of record.steps) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue
      const step = rawStep as Record<string, unknown>
      if (step.type && step.type !== 'model_output') continue
      const content = Array.isArray(step.content) ? step.content : []
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue
        const block = rawBlock as Record<string, unknown>
        if (block.type === 'image' && typeof block.data === 'string' && block.data.trim()) {
          imageBase64 = block.data.trim()
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textFragments.push(block.text.trim())
        }
      }
    }
  }

  if (!imageBase64 && record.output_image && typeof record.output_image === 'object' && !Array.isArray(record.output_image)) {
    const outImg = record.output_image as Record<string, unknown>
    if (typeof outImg.data === 'string' && outImg.data.trim()) {
      imageBase64 = outImg.data.trim()
    }
  }

  // Fallback for outputs array shape if returned by newer Interactions revisions
  if (!imageBase64 && Array.isArray(record.outputs)) {
    for (const rawOutput of record.outputs) {
      if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)) continue
      const out = rawOutput as Record<string, unknown>
      if (out.type === 'image' && typeof out.data === 'string' && out.data.trim()) {
        imageBase64 = out.data.trim()
      } else if (out.type === 'text' && typeof out.text === 'string' && out.text.trim()) {
        textFragments.push(out.text.trim())
      }
    }
  }

  if (!imageBase64) {
    const statusNote = typeof record.status === 'string' && record.status.trim() && record.status.trim() !== 'completed'
      ? ` (status: ${record.status.trim()})`
      : ''
    const reason = textFragments.length > 0 ? ` Model response: ${textFragments.join(' ')}` : ''
    return {
      ok: false,
      status: 502,
      uncertain: !statusNote, outputObserved,
      detail: `Gemini Interactions response did not include a generated image block${statusNote}.${reason}`,
    }
  }

  if (failure) return incompleteImage(imageBase64, redactModalitySecret(failure.message, [input.apiKey]))
  const bytes = Buffer.from(imageBase64, 'base64')
  if (bytes.byteLength === 0) {
    return { ok: false, status: 502, outputObserved, detail: 'Decoded Gemini image payload was empty.' }
  }
  const textOutput = textFragments.length > 0 ? textFragments.join('\n') : undefined
  return {
    ok: true,
    generated: {
      bytes,
      ...(record.status === 'budget_exceeded' || record.status === 'cancelled' ? { partial: true }
          : textOutput ? { textOutput } : {}),
    },
  }
}

interface MediaGenerationInput extends Pick<ImageGenerationToolExecutionInput, 'args' | 'sessionId' | 'signal' | 'generationContext' | 'configSnapshot' | 'fetchImpl' | 'activeChatProvider' | 'sessionPreference' | 'onImageGenerationProgress'> {
  readonly referenceMedia: readonly LoadedReferenceFile[]
  readonly beforePluginSubmit?: () => void
}
type MediaGenerationResult = { status: 'media'; generated: RawGeneratedImagePayload } | Exclude<ImageGenerationServiceOutcome, { status: 'completed' }>

export function resolveImageRoute(config: AppConfig, needsImageEdit = false, activeChatProvider?: string, files?: readonly string[]) {
  const preference = resolveImageGenerationExecutionPreference(config.imageGenerationSettings?.execution, 'auto')
  if (preference === 'off') return { reason: 'disabled' }
  const bound = preference.startsWith('plugin:')
    ? preference
    : preference === 'auto'
      ? undefined
      : config.imageGenerationSettings?.channelId
  if (bound?.startsWith('plugin:')) {
    const model = config.imageGenerationSettings?.openaiModel
    return { provider: bound, model, reason: pluginModalityIssue('image', bound, model, needsImageEdit ? ['reference0'] : []) }
  }
  const result = resolveTargetChannel({ preference, config, explicitProvider: undefined, explicitModel: undefined, activeChatProvider,
    needsImageEdit, ...(files && { files }) })
  if (!('channel' in result)) return { reason: result.reasonCode.startsWith('image_edit') ? 'unsupported_input' : 'missing_channel' }
  const google = result.channel.providerId === 'google'
  const local = registeredGenerationTarget(result.channel.providerConfig, 'image',
    preference === 'auto' ? undefined : config.imageGenerationSettings?.openaiModel, needsImageEdit, files)
  if (local) return { provider: result.channel.channelId, model: local.model, reason: local.reason }
  const meta = result.channel.channelId === 'meta_muse'
  const qwen = result.channel.channelId === 'qwen'
  const preset = qwen ? QWEN_IMAGE : meta ? META_IMAGE : google ? DEFAULT_GOOGLE_IMAGE_MODEL : DEFAULT_OPENAI_IMAGE_MODEL
  const settings = config.imageGenerationSettings
  const purpose = needsImageEdit ? 'image-edit' : 'image'
  const model = preference === 'auto' ? automaticProviderModel(result.channel.channelId, result.channel.providerConfig, purpose, preset)
    : normalizeModalityModelId(qwen ? settings?.qwenModel : meta ? settings?.metaModel : google ? settings?.googleModel : settings?.openaiModel, preset)
  if (qwen && model !== QWEN_IMAGE) return { reason: 'missing_model' }
  if (result.channel.endpoint.protocol === 'meta_official' && model !== META_IMAGE) return { reason: 'missing_model' }
  const decision = decideProviderModel(result.channel.channelId, result.channel.providerConfig, model, purpose)
  if (!decision.available || (preference === 'auto' && !decision.automatic)) return { reason: decision.reason ?? 'manual_only' }
  return { provider: result.channel.channelId, model, reason: needsImageEdit && !result.channel.endpoint.supportsImageEdit ? 'unsupported_input' : undefined }
}

export function isOpenAIAutoImageRoutingActive(input: {
  readonly configSnapshot?: AppConfig | undefined
  readonly sessionPreference?: unknown
  readonly activeChatProvider?: string | undefined
}): boolean {
  const config = input.configSnapshot ?? loadActiveModalityConfigSnapshot()
  const preference = resolveImageGenerationExecutionPreference(
    input.sessionPreference ?? config.imageGenerationSettings?.execution,
    'auto',
  )
  if (preference !== 'auto') return false
  const targetSelection = resolveTargetChannel({
    explicitProvider: undefined,
    explicitModel: undefined,
    preference,
    activeChatProvider: input.activeChatProvider,
    needsImageEdit: false,
    config,
  })
  return 'channel' in targetSelection && targetSelection.channel.endpoint.protocol === 'openai_official'
}

export function runRuntimeImageGeneration(input: MediaGenerationInput): Promise<MediaGenerationResult>
export function runRuntimeImageGeneration(input: ImageGenerationToolExecutionInput): Promise<ImageGenerationServiceOutcome>
export async function runRuntimeImageGeneration(
  input: ImageGenerationToolExecutionInput | MediaGenerationInput,
): Promise<ImageGenerationServiceOutcome | MediaGenerationResult> {
  if (input.signal?.aborted) {
    return fail('blocked', 'image_generation_cancelled', 'Image generation was cancelled.')
  }

  const config = input.configSnapshot ?? loadActiveModalityConfigSnapshot()
  const args = input.args
  const tracking = 'executionContext' in input ? input.tracking : undefined
  if (args.recoverStep !== undefined) {
    if (!('executionContext' in input) || typeof args.recoverStep !== 'string'
      || Object.keys(args).some(k => k !== 'recoverStep' && k !== 'delivery')) {
      return fail('blocked', 'image_recovery_invalid', '恢复只接受步骤编号和交付方式。')
    }
    try { return { status: 'completed', data: recoverImageStep(input, args.recoverStep, config) } }
    catch (error) { return fail('blocked', 'image_recovery_unavailable',
      (error instanceof Error ? error.message : '步骤不可用') + '。未重新提交。') }
  }
  const preference = resolveImageGenerationExecutionPreference(
    input.sessionPreference ?? config.imageGenerationSettings?.execution,
    'auto',
  )
  if (preference === 'off') {
    return fail(
      'blocked',
      'image_generation_disabled',
      'Image generation is disabled in capability routing for this session.',
    )
  }

  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  const operation = nativeImageOperations.find(value => args.operation === value)
  if (args.operation !== undefined && (!operation || 'referenceMedia' in input))
    return fail('blocked', 'image_operation_unsupported', '当前入口不支持该原生图像操作。')
  const layerCount = typeof args.layerCount === 'number' ? args.layerCount : undefined
  if (operation === 'layer_decomposition' ? !layerCount || !Number.isInteger(layerCount) || layerCount < 3 || layerCount > 6
    : args.layerCount !== undefined) return fail('failed', 'invalid_layer_count', '栅格拆层需指定 3 至 6 层（含背景）。')
  if ((!prompt && operation !== 'upscale' && operation !== 'layer_decomposition') || prompt.includes('\0')) {
    return fail('failed', 'image_generation_prompt_required', 'A non-empty prompt string is required.')
  }

  let explicitProvider: ModalityProviderId | undefined
  if (args.provider != null) {
    if (!isModalityProviderId(args.provider)) {
      return fail('failed', 'image_generation_provider_invalid', "provider must be 'openai', 'google', 'qwen' or 'meta_muse'.")
    }
    explicitProvider = args.provider
  }

  let explicitModel: string | undefined
  if (args.model != null) {
    if (typeof args.model !== 'string' || !args.model.trim() || /[\0\r\n]/u.test(args.model)) {
      return fail('failed', 'image_generation_model_invalid', 'model must be a non-empty model identifier string.')
    }
    explicitModel = args.model.trim()
    if (isRetiredOpenAIImageModel(explicitModel)) {
      return fail(
        'failed',
        'openai_image_model_retired',
        "Model 'gpt-image-1' was retired on 2026-10-23. Use 'gpt-image-2.6-flare' or 'gpt-image-2.6-sunburst' instead.",
      )
    }
  }

  const output = resolveImageOutput(args)
  if (!output.ok) return fail('failed', output.reasonCode, output.message)
  const { requestedOutputPath, frameCount, frameDurationMs } = output
  let { outputFormat } = output
  const { n, steps, guidanceScale, negativePrompt } = args
  if ((n !== undefined && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1))
    || (steps !== undefined && (typeof steps !== 'number' || !Number.isSafeInteger(steps) || steps < 1))
    || (guidanceScale !== undefined && (typeof guidanceScale !== 'number' || !Number.isFinite(guidanceScale)))
    || (negativePrompt !== undefined && typeof negativePrompt !== 'string')) {
    return fail('failed', 'image_local_parameters', '请检查本地生图的数量、采样步数、引导强度和负面提示词。')
  }
  const count = n ?? 1
  const canArchive = !('referenceMedia' in input) && (!requestedOutputPath || requestedOutputPath.toLowerCase().endsWith('.zip'))
  if (count > 1 && !canArchive) return fail('blocked', 'image_batch_output_invalid', '批量生成需要多文件交付，请省略输出路径或使用 .zip。')
  if (!operation && count === 1 && requestedOutputPath?.toLowerCase().endsWith('.zip')) {
    return fail('failed', 'image_batch_output_invalid', '普通单张图片不能保存为 ZIP。')
  }

  let quality: OpenAIImageQuality | undefined
  if (args.quality != null) {
    const normalized = typeof args.quality === 'string' ? args.quality.trim().toLowerCase() : ''
    if (!(OPENAI_IMAGE_QUALITY_VALUES as readonly string[]).includes(normalized)) {
      return fail(
        'failed',
        'image_generation_quality_invalid',
        `quality must be one of: ${OPENAI_IMAGE_QUALITY_VALUES.join(', ')}.`,
      )
    }
    quality = normalized as OpenAIImageQuality
  }

  let imageSize: GeminiImageSize | undefined
  if (args.imageSize != null) {
    const rawNormalized = typeof args.imageSize === 'string' ? args.imageSize.trim().toUpperCase() : ''
    const normalized = rawNormalized === '512' ? '0.5K' : rawNormalized
    if (!(GEMINI_IMAGE_SIZE_VALUES as readonly string[]).includes(normalized)) {
      return fail(
        'failed',
        'gemini_image_size_invalid',
        `imageSize must use uppercase K and be one of: ${GEMINI_IMAGE_SIZE_VALUES.join(', ')}.`,
      )
    }
    imageSize = normalized as GeminiImageSize
  }

  let aspectRatio: GeminiImageAspectRatio | undefined
  if (args.aspectRatio != null) {
    const normalized = typeof args.aspectRatio === 'string' ? args.aspectRatio.trim() : ''
    if (!(GEMINI_IMAGE_ASPECT_RATIO_VALUES as readonly string[]).includes(normalized)) {
      return fail(
        'failed',
        'gemini_aspect_ratio_invalid',
        `aspectRatio must be one of: ${GEMINI_IMAGE_ASPECT_RATIO_VALUES.join(', ')}.`,
      )
    }
    aspectRatio = normalized as GeminiImageAspectRatio
  }

  let thinkingLevel: GeminiImageThinkingLevel | undefined
  if (args.thinkingLevel != null) {
    const normalized = typeof args.thinkingLevel === 'string' ? args.thinkingLevel.trim().toLowerCase() : ''
    if (!(GEMINI_IMAGE_THINKING_LEVEL_VALUES as readonly string[]).includes(normalized)) {
      return fail(
        'failed',
        'gemini_thinking_level_invalid',
        `thinkingLevel must be one of: ${GEMINI_IMAGE_THINKING_LEVEL_VALUES.join(', ')}.`,
      )
    }
    thinkingLevel = normalized as GeminiImageThinkingLevel
  }

  let size = typeof args.size === 'string' && args.size.trim() ? args.size.trim() : undefined
  let background = typeof args.background === 'string' && args.background.trim() ? args.background.trim() : undefined
  const inputFidelity = typeof args.inputFidelity === 'string' && args.inputFidelity.trim()
    ? args.inputFidelity.trim()
    : undefined

  let rawSourceImages: string[] = []
  if (args.sourceImages != null) {
    if (
      !Array.isArray(args.sourceImages)
      || args.sourceImages.some((item) => typeof item !== 'string' || !item.trim())
    ) {
      return fail('failed', 'image_generation_source_images_invalid', 'sourceImages must be an array of file paths.')
    }
    if (args.sourceImages.length > MAX_SOURCE_IMAGE_COUNT) {
      return fail(
        'failed',
        'image_generation_too_many_source_images',
        `At most ${MAX_SOURCE_IMAGE_COUNT} reference images can be supplied in a single call.`,
      )
    }
    rawSourceImages = args.sourceImages.map((item: string) => item.trim())
  }

  const maskPath = typeof args.mask === 'string' && args.mask.trim() ? args.mask.trim() : undefined
  const markupPath = typeof args.markup === 'string' && args.markup.trim() ? args.markup.trim() : undefined
  if (maskPath && markupPath) {
    return fail(
      'failed',
      'image_edit_mask_and_markup_conflict',
      'mask and markup are mutually exclusive; provide at most one.',
    )
  }
  if ((maskPath || markupPath) && rawSourceImages.length === 0) {
    return fail(
      'failed',
      'image_edit_source_image_required',
      'sourceImages must include at least one input image when mask or markup is provided.',
    )
  }

  const fileSlots = ('referenceMedia' in input ? input.referenceMedia : rawSourceImages).map((_, index) => 'reference' + index)
  if (maskPath) fileSlots.push('mask')
  if (markupPath) fileSlots.push('markup')
  const needsImageEdit = fileSlots.length > 0
  const purpose = needsImageEdit ? 'image-edit' : 'image'
  if (args.channelId != null && (typeof args.channelId !== 'string' || !args.channelId.trim() || explicitProvider)) {
    return fail('failed', 'image_generation_provider_invalid', '请选择一个图像渠道。')
  }
  const bundle = operation && nativeImageOutput(operation, rawSourceImages.length) === 'zip'
  if (operation) {
    if (maskPath || markupPath || args.quality != null || args.size != null || args.background != null
      || (outputFormat && outputFormat !== (operation === 'svg_layering' ? 'svg' : 'png'))
      || (requestedOutputPath && !requestedOutputPath.toLowerCase().endsWith(bundle ? '.zip' : '.png'))
      || (operation === 'layer_decomposition' && rawSourceImages.length !== 1)
      || (operation === 'upscale' && (prompt || aspectRatio || thinkingLevel || !rawSourceImages.length
        || !imageSize || !UPSCALE_IMAGE_SIZES.some(size => imageSize === size))))
      return fail('failed', 'invalid_native_image_parameters', '请检查源图、原生操作参数和输出后缀。多文件交付用 .zip，放大仅传图片及 2K/4K/8K，不附文字、画幅或思考参数。')
  }
  const selected = typeof args.channelId === 'string'
    ? args.channelId
    : preference.startsWith('plugin:') || preference.startsWith('api_') || preference.startsWith('local-')
      ? preference
      : preference === 'auto'
        ? undefined
        : config.imageGenerationSettings?.channelId
  const pluginId = selected?.startsWith('plugin:') && !explicitProvider ? selected : undefined
  const targetSelection = pluginId ? undefined : resolveTargetChannel({
    channelId: typeof args.channelId === 'string' ? args.channelId : undefined,
    explicitProvider,
    explicitModel,
    outputFormat: operation ? undefined : outputFormat,
    preference: selected?.startsWith('api_') ? selected as ImageGenerationExecutionPreference : preference,
    activeChatProvider: input.activeChatProvider,
    needsImageEdit,
    files: fileSlots,
    config,
  })
  if (targetSelection && !('channel' in targetSelection)) {
    return fail('blocked', targetSelection.reasonCode, targetSelection.message)
  }

  const channel = targetSelection?.channel
  if (needsImageEdit && channel && !channel.endpoint.supportsImageEdit) {
    return fail(
      'blocked',
      'image_edit_not_supported_by_relay',
      'The selected channel does not support reference images. Select an image editing model.',
    )
  }

  const configuredId = config.imageGenerationSettings?.channelId ?? preference
  const switched = (pluginId ?? channel?.channelId) !== configuredId
  const useAutoModelDefaults = preference === 'auto' || switched
  const pluginModel = explicitModel ?? (switched ? undefined : config.imageGenerationSettings?.openaiModel)
  const local = channel && registeredGenerationTarget(channel.providerConfig, 'image',
    explicitModel ?? (useAutoModelDefaults ? undefined : config.imageGenerationSettings?.openaiModel), needsImageEdit, fileSlots)
  if (local?.reason) return fail('blocked', local.reason, local.reason === 'unsupported_input'
    ? '当前模型不支持这组输入，请核对参考图数量与遮罩、标记图设置。' : '请检查本地生图模型。')
  const qwenImage = channel?.endpoint.protocol === 'qwen_official'
  if (args.seed != null && ((!local && !qwenImage) || !Number.isSafeInteger(args.seed))) return fail('failed', 'image_seed_invalid', '请为支持的生图模型指定整数种子。')
  const localImages = local && !channel?.providerConfig.localRuntime?.managedPackage
  if ((!localImages || operation) && [n, steps, guidanceScale, negativePrompt].some(value => value !== undefined)) {
    return fail('blocked', 'image_local_parameters', '批量与扩散参数仅适用于已登记的本地 Images 服务或明确绑定相应参数的 ComfyUI 工作流。')
  }
  const metaImage = channel?.endpoint.protocol === 'meta_official'
  const metaChannel = channel?.channelId === 'meta_muse'
  const resolvedModel = local?.model ?? explicitModel ?? (qwenImage
    ? normalizeModalityModelId(useAutoModelDefaults ? undefined : config.imageGenerationSettings?.qwenModel, QWEN_IMAGE)
    : metaChannel
    ? normalizeModalityModelId(useAutoModelDefaults ? undefined : config.imageGenerationSettings?.metaModel, META_IMAGE)
    : useAutoModelDefaults
      ? automaticProviderModel(channel?.channelId ?? '', channel?.providerConfig, purpose,
        channel?.providerId === 'google' ? DEFAULT_GOOGLE_IMAGE_MODEL : DEFAULT_OPENAI_IMAGE_MODEL)
      : channel?.providerId === 'google'
        ? normalizeModalityModelId(config.imageGenerationSettings?.googleModel, DEFAULT_GOOGLE_IMAGE_MODEL)
        : normalizeModalityModelId(config.imageGenerationSettings?.openaiModel, DEFAULT_OPENAI_IMAGE_MODEL)
  )

  if (operation && (!channel || channel.providerId !== 'google' || !channel.endpoint.interactionsUrl
    || !supportsNativeImageOperations(channel.endpoint.protocol, resolvedModel) || local)) {
    return fail('blocked', 'image_operation_unsupported', '此操作要求 gemini-nano-banana-3 和 Google 原生 Interactions 渠道。')
  }
  const plan = prepareGeneration(config, 'image', pluginId ?? channel!.channelId, pluginId ? pluginModel : resolvedModel,
    { ...args, outputFormat }, local?.options, input.generationContext)
  const defaults = plan.defaults
  quality ??= OPENAI_IMAGE_QUALITY_VALUES.find(v => v === defaults.quality)
  imageSize ??= GEMINI_IMAGE_SIZE_VALUES.find(v => v === defaults.imageSize)
  aspectRatio ??= GEMINI_IMAGE_ASPECT_RATIO_VALUES.find(v => v === defaults.aspectRatio)
  outputFormat ??= IMAGE_OUTPUT_FORMAT_VALUES.find(v => v === defaults.outputFormat)
  if (operation) {
    outputFormat = undefined
    if (operation === 'upscale') aspectRatio = undefined
  }
  if (!operation && !background && typeof defaults.background === 'string') background = defaults.background
  if (!size && typeof defaults.size === 'string') size = defaults.size
  const seed = typeof args.seed === 'number' ? args.seed : typeof defaults.seed === 'number' ? defaults.seed : local?.options?.seed
  try { size = generationValue(local?.options?.size, size, local?.options?.locked) }
  catch (error) { return fail('blocked', 'image_size_locked', String(error)) }

  const visual = packageById(channel?.providerConfig.localRuntime?.managedPackage)?.visual
  if (visual?.sizes) {
    if (!size || size === 'auto') size = visual.sizes[0]
    outputFormat ??= 'png'
    if (!size || !/^[1-9]\d*x[1-9]\d*$/u.test(size) || size.split('x').some(n => !Number.isSafeInteger(Number(n)) || Number(n) % 8)) {
      return fail('blocked', 'image_size_invalid', '本地模型要求图像宽高为 8 的倍数。')
    }
    if (quality && quality !== 'auto' || background === 'transparent' || imageSize || aspectRatio
      || !['png', 'jpeg', 'webp'].includes(outputFormat)) {
      return fail('blocked', 'image_local_parameters', '当前模型支持指定像素尺寸和 PNG、JPEG、WebP，请移除不支持的生成选项。')
    }
  }
  if (channel) {
    const policy = decideProviderModel(channel.channelId, channel.providerConfig, resolvedModel, purpose)
    if (policy.reason === 'unsupported_capability') {
      return fail('blocked', policy.reason, needsImageEdit ? '此模型不支持图片编辑，请选择支持参考图的模型。' : '此模型不支持图片生成。')
    }
    const fixed = !useAutoModelDefaults && (qwenImage ? config.imageGenerationSettings?.qwenModel : metaChannel ? config.imageGenerationSettings?.metaModel
      : channel.providerId === 'google' ? config.imageGenerationSettings?.googleModel : config.imageGenerationSettings?.openaiModel)
    if (!policy.available || (!policy.automatic && fixed !== resolvedModel)) {
      return fail('failed', policy.reason ?? 'manual_only', '当前图像模型不允许此调用，请检查渠道与模型设置。')
    }
  }
  const requireKnownFormat = targetSelection?.requireKnownFormat
  const acceptsOutput = (endpoint: ClassifiedModalityEndpoint) => {
    if (metaImage !== (endpoint.protocol === 'meta_official')) return false
    if (qwenImage !== (endpoint.protocol === 'qwen_official')) return false
    if (operation) return !!endpoint.interactionsUrl && supportsNativeImageOperations(endpoint.protocol, resolvedModel)
    const support = imageFormatSupport(endpoint.protocol, resolvedModel, outputFormat)
    return requireKnownFormat ? support === 'supported' : support !== 'unsupported'
  }
  if (pluginId && imageFormatSupport('plugin', pluginModel ?? '', outputFormat) === 'unsupported') {
    return fail('failed', 'image_output_format_unsupported', 'The image plugin supports PNG, JPEG and WebP output.')
  }
  // Mixed credential pools may expose a different protocol on the user's fixed key.
  // Inspect the same eligible endpoints that the credential pool will later admit.
  if (channel && !requireKnownFormat && (outputFormat === 'gif' || outputFormat === 'svg')) {
    const candidate = inspectConfiguredModalityChannel(channel.channelId, config, endpoint =>
      (!needsImageEdit || endpoint.supportsImageEdit) && acceptsOutput(endpoint))
    if (!candidate) {
      return fail('failed', channel.endpoint.protocol === 'google_native' ? 'gemini_output_format_unsupported' : 'image_output_format_unsupported',
        `The selected image model or endpoint does not support ${outputFormat} output.`)
    }
  }
  const consistentEdit = args.consistentEdit === true
  if (args.consistentEdit !== undefined && (typeof args.consistentEdit !== 'boolean' || !qwenImage)) {
    return fail('failed', 'image_consistent_edit_invalid', 'consistentEdit 仅适用于千问图像 3.5，请传入布尔值。')
  }
  if (qwenImage) {
    if (resolvedModel !== QWEN_IMAGE || maskPath || markupPath || inputFidelity || quality || imageSize || aspectRatio || thinkingLevel
      || background && !['auto', 'opaque', 'transparent'].includes(background) || seed !== undefined && (seed < 0 || seed > 2147483647)) {
      return fail('failed', 'qwen_image_parameters', '千问图像 3.5 支持像素尺寸、参考图、透明背景和 0 到 2147483647 的整数种子。')
    }
    if (consistentEdit && (!needsImageEdit || background === 'transparent')) {
      return fail('failed', 'qwen_image_consistent_edit', '连续编辑需要把上一轮结果放入 sourceImages，且不能同时请求透明背景。')
    }
    if (background === 'transparent' && outputFormat === 'jpeg') {
      return fail('failed', 'qwen_image_alpha_format', '需要透明背景时请选择 PNG 或 WebP。')
    }
    if (size && size !== 'auto') {
      const [width, height] = size.split('x').map(Number)
      if (!/^[1-9]\d*x[1-9]\d*$/u.test(size) || width * height < 512 ** 2 || width * height > 2048 ** 2
        || Math.max(width, height) > 8 * Math.min(width, height)) {
        return fail('failed', 'qwen_image_size', '请使用 auto 或宽x高，总像素在 512² 至 2048² 之间，长短边比例不超过 8:1。')
      }
    }
    if (fileSlots.length > 10) return fail('failed', 'qwen_image_references', '千问图像 3.5 最多接受 10 张参考图。')
  }
  if (metaImage && (resolvedModel !== META_IMAGE || maskPath || markupPath || inputFidelity || quality || background || imageSize || aspectRatio)) {
    return fail('failed', 'meta_image_parameters', 'Muse Image 2 支持 size、outputFormat 和参考图。请用提示描述编辑要求。')
  }
  const useGeminiNative = channel?.endpoint.protocol === 'google_native' && acceptsOutput(channel.endpoint)

  if (useGeminiNative) {
    if (maskPath) {
      return fail(
        'failed',
        'gemini_image_mask_unsupported',
        'Gemini /v1beta/interactions performs edits via sourceImages and natural-language instructions (or markup annotations), and does not accept binary inpainting masks.',
      )
    }
    if (imageSize) {
      const allowedSizes = supportedGeminiImageSizes(resolvedModel)
      if (!allowedSizes.includes(imageSize)) {
        const allowedList = allowedSizes.map((item) => `'${item}'`).join(', ')
        return fail(
          'failed',
          'gemini_image_size_unsupported',
          `Model '${resolvedModel}' does not support imageSize '${imageSize}'; supported imageSize values: ${allowedList}.`,
        )
      }
    }
    if (
      (aspectRatio === '1:4' || aspectRatio === '4:1' || aspectRatio === '1:8' || aspectRatio === '8:1')
      && !supportsGeminiExtremeAspectRatios(resolvedModel)
    ) {
      return fail(
        'failed',
        'gemini_aspect_ratio_unsupported',
        `Model '${resolvedModel}' does not support extreme panoramic aspect ratio '${aspectRatio}'; use 'gemini-nano-banana-3', 'gemini-nano-banana-2.1', or a standard aspect ratio (1:1..21:9).`,
      )
    }
  }

  const sourceImages: LoadedReferenceFile[] = 'referenceMedia' in input ? [...input.referenceMedia] : []
  let maskFile: LoadedReferenceFile | null = null
  let markupFile: LoadedReferenceFile | null = null
  const readOptions = { sessionId: input.sessionId, config }
  try {
    if ('referenceMedia' in input && (rawSourceImages.length || maskPath || markupPath || args.outputPath !== undefined)) throw new Error('Workspace paths are unavailable for media generation.')
    if ('executionContext' in input) {
      for (const filePath of rawSourceImages) {
        sourceImages.push(await readLocalImageFile(filePath, input.executionContext, input.filesystemAuthority, readOptions))
      }
      if (maskPath) maskFile = await readLocalImageFile(maskPath, input.executionContext, input.filesystemAuthority, readOptions)
      if (markupPath) markupFile = await readLocalImageFile(markupPath, input.executionContext, input.filesystemAuthority, readOptions)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to read input reference image.'
    return fail('failed', 'image_input_file_read_failed', message)
  }

  if (operation === 'upscale') {
    const issue = upscaleInputIssue({ imageSize, sourceImages })
    if (issue) return fail('failed', 'invalid_upscale_input', issue)
  }
  const totalReferenceImageCount = sourceImages.length + (markupFile ? 1 : 0)
  if (qwenImage && sourceImages.some(file => file.bytes.byteLength > 10 * 1024 * 1024)) {
    return fail('failed', 'qwen_image_reference_size', '千问图像 3.5 每张参考图不能超过 10 MB。')
  }
  if (metaImage && totalReferenceImageCount > 10) {
    return fail('failed', 'meta_image_references', 'Muse Image 2 最多接受 10 张参考图。')
  }
  if (totalReferenceImageCount > MAX_SOURCE_IMAGE_COUNT) {
    return fail(
      'failed',
      'image_generation_too_many_source_images',
      `At most ${MAX_SOURCE_IMAGE_COUNT} reference images (including markup) can be supplied in a single call.`,
    )
  }
  if (useGeminiNative && totalReferenceImageCount > 0) {
    const totalInlineRawBytes = sourceImages.reduce((sum, item) => sum + item.bytes.byteLength, 0)
      + (markupFile ? markupFile.bytes.byteLength : 0)
    const estimatedInlineWireBytes = Math.ceil((totalInlineRawBytes * 4) / 3) + Buffer.byteLength(prompt, 'utf8')
    if (estimatedInlineWireBytes > 100 * 1024 * 1024) {
      return fail(
        'failed',
        'gemini_image_payload_too_large',
        'Combined inline reference images exceed Gemini Interactions 100 MB request size limit.',
      )
    }
  }

  // Validate requested output path within the workspace before burning upstream API tokens
  if (requestedOutputPath !== undefined && 'executionContext' in input && input.readOnlySandbox) {
    return fail(
      'blocked',
      'image_generation_read_only_sandbox',
      "Current session is in read-only sandbox mode and cannot write to workspace outputPath. Omit 'outputPath' to generate a conversational image in HongBaoShu's managed media library instead.",
    )
  }
  if (requestedOutputPath !== undefined && 'executionContext' in input) {
    try {
      input.filesystemAuthority.resolvePathWithinToolExecutionContext(
        input.executionContext,
        requestedOutputPath,
        'write',
      )
    } catch (error) {
      return fail(
        'failed',
        'image_output_path_invalid',
        error instanceof Error ? error.message : 'Requested outputPath is outside the allowed workspace.',
      )
    }
  }

  const usedSecrets = channel ? collectModalityChannelSecrets(channel) : []
  let stepId: string | undefined
  let staged = false
  let submission = 0
  const originals = [...sourceImages, ...(maskFile ? [maskFile] : []), ...(markupFile ? [markupFile] : [])]
  const names = [...rawSourceImages, ...(maskPath ? [maskPath] : []), ...(markupPath ? [markupPath] : [])]
  const describe = (file: LoadedReferenceFile) => ({ name: file.relativePath, digest: fingerprint(file.bytes) })
  const sources = originals.map(describe)
  async function prepareTransfer(channelId: string, model: string, endpoint?: string, credentialId?: string) {
    if (!tracking || !('executionContext' in input)) return
    const approved = await tracking.transfer.authorize({ channelId, model, endpoint, credentialId,
      purpose, operation: operation ?? purpose },
    sources, async () => {
      const current = []
      for (const name of names) current.push(describe(await readLocalImageFile(name, input.executionContext, input.filesystemAuthority, readOptions)))
      return current
    })
    const begin = () => {
      stepId = tracking.transfer.journal.begin(tracking.invocation, { channelId, model, endpoint: approved.endpoint, localOnly: approved.localOnly },
        { operation: operation ?? (needsImageEdit ? 'edit' : 'generate'), inputs: sources.map(s => s.digest), promptHash: fingerprint(prompt),
          imageSize, layerCount, aspectRatio, outputFormat, background, size, quality, seed, thinkingLevel, frameCount, frameDurationMs,
          ...(consistentEdit && { consistentEdit }),
          n, steps, guidanceScale, ...(typeof negativePrompt === 'string' && { negativePromptHash: fingerprint(negativePrompt) }) }, submission++)
    }
    return { check: approved.check, begin, submit() { approved.check(); begin() } }
  }
  function interrupted(phase: 'unknown' | 'partial_output' | 'accepted' = 'unknown') {
    if (!tracking || !stepId) return
    tracking.transfer.journal.finishSubmission(stepId, phase)
    const note = phase === 'accepted' ? '服务已接收请求，尚无最终结果。'
      : phase === 'partial_output' ? '已观察到部分输出，无法确认最终结果。' : '请求已提交，结果未知。'
    return staged ? fail('failed', 'image_delivery_pending', '文件已暂存，仅用 recoverStep 恢复，不要重新生成。' + stepId)
      : fail('failed', 'image_generation_outcome_unknown', note + '请先核实，不要自动重发。' + stepId)
  }
  async function finish(
    content: GeneratedImageContent, protocol: ModalityEndpointProtocol | 'plugin' | 'comfyui',
  ): Promise<ImageGenerationServiceOutcome | MediaGenerationResult> {
    let { bytes } = content
    // Gemini, ComfyUI and plugin providers return raster data for the host to encode.
    // On other endpoints, a mismatched response must never overwrite the requested file.
    if (!content.entries && (protocol === 'google_native' || protocol === 'qwen_official' || protocol === 'plugin' || protocol === 'comfyui')) {
      bytes = await encodeImageOutput(bytes, outputFormat, input.signal)
    }
    const checked = content.entries && (bundle || (localImages && canArchive))
      ? { ok: true as const, mimeType: 'application/zip', extension: 'zip' as const }
      : checkImageOutput(bytes, outputFormat)
    if (!checked.ok) return fail('failed', checked.reasonCode, checked.message)
    const generated = { ...content, bytes, extension: checked.extension, mimeType: checked.mimeType }
    if ('referenceMedia' in input) {
      if (checked.extension === 'zip') return fail('failed', 'image_operation_unsupported', '当前入口不支持多文件。')
      return { status: 'media', generated: { ...generated, extension: checked.extension } }
    }
    const relativeOutputPath = requestedOutputPath ?? defaultGeneratedRelativePath(prompt, generated.extension)
    const useManagedStore = requestedOutputPath === undefined
      && shouldRouteDefaultGeneratedImageToManagedStore({
        readOnlySandbox: input.readOnlySandbox,
        executionContext: input.executionContext,
      })
    const managedLease = useManagedStore
      ? issueManagedGeneratedImageWriteLease({
          relativeOutputPath,
          sessionId: input.sessionId,
          config,
        })
      : null

    try {
      const writeContext = managedLease ? managedLease.context : input.executionContext
      const target = managedLease
        ? managedLease.target
        : input.filesystemAuthority.resolvePathWithinToolExecutionContext(
            input.executionContext,
            relativeOutputPath,
            'write',
          )

      let existingIdentity = null
      try {
        existingIdentity = input.filesystemAuthority.captureHostAuthorizedPathIdentity({
          context: writeContext,
          target,
          allowedKinds: ['file'],
        })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          throw error
        }
      }

      const submitted = protocol === 'google_native'
        ? { ...(operation && { operation, layerCount, deliveredFiles: content.entries?.length }), imageSize, aspectRatio, background: supportsGeminiImageBackground(resolvedModel) ? background : undefined,
          thinkingLevel: operation === 'upscale' ? undefined : operation === 'layer_decomposition' ? thinkingLevel ?? 'high'
            : resolveGeminiImageThinkingLevel(resolvedModel, thinkingLevel), outputFormat }
        : protocol === 'plugin' ? { size, quality, aspectRatio, outputFormat }
          : { size, quality, background, seed, outputFormat, frameCount, frameDurationMs, ...(consistentEdit && { consistentEdit }),
            n, steps, guidanceScale, ...(content.entries && { deliveredFiles: content.entries.length }) }
      const generation = plan.record(submitted,
        [...sourceImages.map(() => 'reference'), ...(maskFile ? ['mask'] : []), ...(markupFile ? ['markup'] : [])],
        { mimeType: generated.mimeType, ...generatedImageDimensions(generated.bytes), ...content.imageUsage,
          ...(stepId && { stepId }), ...(content.partial && { partial: true }), ...(content.upstreamError && { upstreamError: true }),
          ...(content.manifest && { files: content.manifest }), ...(content.missing?.length && { missing: content.missing }),
          ...(content.expected && { expected: content.expected }) })
      if (stepId && tracking) {
        tracking.transfer.journal.stage(stepId, { target: target.relativePath, destination: fingerprint(target.absolutePath), managed: !!managedLease,
          generation, files: content.entries, expected: content.expected, partial: !!content.partial }, generated.bytes)
        staged = true
      }
      input.onImageGenerationProgress?.({ kind: 'image_generation', phase: 'saving' })
      input.filesystemAuthority.writeHostAuthorizedFile({
        context: writeContext,
        target,
        expectedIdentity: existingIdentity,
        content: generated.bytes,
        ...(!managedLease && input.onFileMutationTargetStart ? { onTargetStart: input.onFileMutationTargetStart } : {}),
      })

      let delivery: ReturnType<typeof deliverArtifact>
      let deliveryWarning: string | undefined
      try {
        delivery = deliverArtifact({
          args: {
            path: target.relativePath,
            ...(typeof args.title === 'string' && args.title.trim() ? { name: args.title.trim() } : {}),
          },
          context: writeContext,
          authority: input.filesystemAuthority,
          ...(input.signal ? { signal: input.signal } : {}),
        })
      } catch (deliveryError) {
        const rawDeliveryMsg = deliveryError instanceof Error ? deliveryError.message : String(deliveryError)
        deliveryWarning = redactModalitySecret(
          `Generated image was written to '${target.relativePath}', but artifact card readback failed: ${rawDeliveryMsg}`,
          usedSecrets,
        )
        const deliveryWorkspaceRoot = managedLease?.workspaceRoot ?? input.executionContext.workspaceRoot
        delivery = {
          type: ARTIFACT_DELIVERY_RESULT_TYPE,
          schemaVersion: 1,
          artifact: {
            id: `artifact-${createHash('sha256').update(target.absolutePath).digest('hex')}`,
            kind: checked.extension === 'zip' ? 'file' : 'image',
            path: target.absolutePath,
            name: (typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '') || path.basename(target.absolutePath),
            ...(deliveryWorkspaceRoot ? { workspacePath: deliveryWorkspaceRoot } : {}),
            byteLength: generated.bytes.byteLength,
          },
        }
      }

      if (stepId && tracking) tracking.transfer.journal.delivered(stepId, !!content.partial)
      if (generation) delivery = { ...delivery, artifact: { ...delivery.artifact, generation } }

      // Attach optional raster vision sidecar on a separate buffer copy so multi-turn
      // vision-capable chat models can inspect the generated image directly.
      let previewWithheld = false
      if (args.delivery !== 'file_only' && input.onProviderMediaReady && generated.extension !== 'svg' && generated.extension !== 'zip') {
        try {
          const sidecar = await createDecodedProviderImageSidecar(Buffer.from(generated.bytes))
          let forwarded = false
          try {
            if (tracking) {
              if (!input.activeChatProvider) throw new Error('image_chat_target_unavailable')
              const source = { name: target.relativePath, digest: fingerprint(generated.bytes) }
              const grant = await tracking.transfer.authorize({ channelId: input.activeChatProvider, model: input.chatModel ?? '',
                purpose: 'chat', operation: '主模型视觉检查' }, [source], async () => {
                const expectedIdentity = input.filesystemAuthority.captureHostReadableFileIdentity({ context: writeContext, target })
                const bytes = await input.filesystemAuthority.readHostReadableFileAsync({
                  context: writeContext, target, expectedIdentity, maxBytes: Number(expectedIdentity.byteLength),
                })
                return [{ name: target.relativePath, digest: fingerprint(bytes) }]
              })
              grant.check()
            }
            input.onProviderMediaReady(sidecar)
            forwarded = true
          } finally { if (!forwarded) sidecar.dispose() }
        } catch {
          // Keep the local delivery if visual transfer was refused or not possible.
          previewWithheld = true
        }
      }

      return {
        status: 'completed',
        data: {
          ...delivery,
          ...(stepId && { stepId }),
          ...(previewWithheld && { message: '文件已交付。主模型未收到预览，不能据此判断画面质量。' }),
          ...(content.entries && { files: content.entries, expected: content.expected }),
          ...(content.partial !== undefined && { partial: content.partial }),
          status: 'completed',
          provider: pluginId ?? channel?.channelId,
          protocol,
          model: pluginId ? pluginModel : resolvedModel,
          relativePath: target.relativePath,
          mimeType: generated.mimeType,
          ...(generated.revisedPrompt ? { revisedPrompt: generated.revisedPrompt } : {}),
          ...(generated.textOutput ? { textOutput: generated.textOutput } : {}),
          ...(content.partial ? { reasonCode: 'image_output_incomplete',
            message: [content.upstreamError && '服务返回错误，已保留可用图片。', content.warning && redactModalitySecret(content.warning, usedSecrets),
              content.missing?.length && '缺少文件 ' + content.missing.join('、') + '。',
              content.manifest?.some(file => file.sizeMismatch) && '放大尺寸或比例不符，请核对实测像素。',
              '交付未完全通过核验，不要自动重复付费。', deliveryWarning, previewWithheld && '主模型未收到预览。'].filter(Boolean).join('') } : deliveryWarning
            ? {
                reasonCode: 'image_generation_delivery_degraded',
                message: deliveryWarning,
              }
            : {}),
        },
      }
    } finally {
      managedLease?.release()
    }
  }
  const managed = local && channel?.providerConfig.localRuntime?.managedPackage
  if (pluginId || managed) {
    const model = pluginId ? pluginModel : resolvedModel
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-image-inputs-'))
    try {
      const files: Record<string,string> = {}
      for (const [key, file] of [...sourceImages.map((file,i) => ['reference' + i, file] as const), ['mask',maskFile] as const, ['markup',markupFile] as const]) {
        if (!file) continue
        const filename = path.join(directory, key + path.extname(file.fileName))
        await fs.writeFile(filename, file.bytes, { flag: 'wx', mode: 0o600 })
        files[key] = filename
      }
      if (!pluginId) {
        const runtime = channel?.providerConfig.localRuntime
        if (!channel || !runtime?.managedPackage || typeof channel.providerConfig.baseUrl !== 'string') throw new Error('local_endpoint_changed')
        const transfer = await prepareTransfer(channel.channelId, resolvedModel, channel.providerConfig.baseUrl, 'loopback')
        transfer?.submit()
        const bytes = await requestManagedGeneration(channel.channelId, channel.providerConfig.baseUrl, runtime,
          { model: resolvedModel, prompt, files, outputFormat, size, seed, quality, aspectRatio, background, inputFidelity, frameCount, frameDurationMs },
          input.signal ?? new AbortController().signal)
        return await finish({ bytes: Buffer.from(bytes) }, channel.endpoint.protocol)
      }
      const transfer = await prepareTransfer(pluginId, model ?? '')
      return await callModalityProvider({ channelId: pluginId, kind: 'image', files, signal: input.signal ?? new AbortController().signal,
        beforeSubmit: 'referenceMedia' in input ? input.beforePluginSubmit : transfer?.submit,
        args: { prompt, ...(model && { model }), ...(aspectRatio && { aspectRatio }), ...(size && { size }), ...(quality && { quality }) } }, async (meta, file) => {
        if (!file) throw new Error('缺少生图结果。')
        return finish({ bytes: await fs.readFile(file.path), ...(typeof meta.revisedPrompt === 'string' && { revisedPrompt: meta.revisedPrompt }) }, 'plugin')
      })
    } catch (error) {
      const issue = reservationError(error)
      return interrupted() ?? fail('failed', issue?.code ?? 'image_generation_failed', issue?.message ?? String(error))
    }
    finally { await fs.rm(directory, { recursive: true, force: true }) }
  }
  if (!channel) return fail('blocked', 'image_generation_provider_unconfigured', '生图渠道不可用。')
  if (local) {
    try { await ensureGenerationService(channel.channelId, input.signal ?? new AbortController().signal, channel.providerConfig.baseUrl) }
    catch (error) { return fail('blocked', 'image_local_service', String(error)) }
  }
  const transport = resolveProviderHostFetch(input.fetchImpl)
  const excludedCredentialIds: string[] = []
  let lastErrorDetail = 'Image generation request failed.'

  while (true) {
    if (input.signal?.aborted) {
      return fail('blocked', 'image_generation_cancelled', 'Image generation was cancelled.')
    }
    const recovery: ModalityCredentialRecovery = {}
    const credential = selectNextModalityApiKey(channel, input.sessionId, excludedCredentialIds, {
      recovery,
      requireImageEdit: needsImageEdit,
      acceptEndpoint: acceptsOutput,
    })
    if (!credential) {
      return fail('failed', 'image_generation_upstream_failed', redactModalitySecret(lastErrorDetail, usedSecrets), recovery)
    }
    excludedCredentialIds.push(credential.credentialId)
    usedSecrets.push(credential.apiKey)
    const attemptChannel: ResolvedModalityChannel = {
      ...channel,
      endpoint: credential.endpoint,
    }
    const attemptUseGeminiNative = attemptChannel.providerId === 'google'
      && attemptChannel.endpoint.protocol === 'google_native'
    const send = observeRateLimitFetch(restrictLoopbackFetch(credential.effectiveBaseUrl, transport), {
      kind: 'image',
      provider: attemptChannel.channelId,
      sessionId: input.sessionId,
      model: resolvedModel,
      baseUrl: attemptChannel.endpoint.openAiBaseUrl ?? attemptChannel.endpoint.origin,
      credentialId: credential.credentialId,
    })

    let workflowAccepted = false
    let releaseUpload: (() => void) | undefined
    try {
      const workflow = local?.options?.media
      if (workflow?.protocol === 'comfyui') {
        if (outputFormat === 'svg' || outputFormat === 'gif') {
          return fail('blocked', 'image_workflow_unsupported', '此 ComfyUI 模板支持输出 PNG、JPEG 或 WebP。')
        }
        input.onImageGenerationProgress?.({ kind: 'image_generation', phase: 'generating' })
        let transfer: Awaited<ReturnType<typeof prepareTransfer>>
        const images = await requestComfyImages({
          kind: 'image', workflow, baseUrl: credential.effectiveBaseUrl, apiKey: credential.apiKey,
          send, signal: input.signal ?? new AbortController().signal,
          files: Object.fromEntries(originals.map((file, index) =>
            [fileSlots[index]!, new Blob([new Uint8Array(file.bytes)], { type: file.mimeType })])),
          params: { prompt, size: size === 'auto' ? undefined : size, seed, n, steps, guidanceScale, negativePrompt, quality: quality === 'auto' ? undefined : quality,
            imageSize, aspectRatio, background: background === 'auto' ? undefined : background, inputFidelity, frameCount, frameDurationMs },
          async beforeSubmit() {
            if (originals.length && tracking) releaseUpload = tracking.transfer.journal.claimUpload(tracking.invocation, submission)
            transfer = await prepareTransfer(channel.channelId, resolvedModel, credential.effectiveBaseUrl, credential.credentialId)
            return transfer?.check
          },
          beforePrompt: () => transfer?.begin(),
          accepted(id) {
            workflowAccepted = true
            if (stepId && tracking) tracking.transfer.journal.upstream(stepId, id)
          },
        }, count)
        const result = count === 1 ? { bytes: images[0]! } : await localImageArchive(images, count, outputFormat, 'comfyui', input.signal)
        if (!result) return interrupted('partial_output') ?? fail('failed', 'image_generation_outcome_unknown', '工作流已完成，但未取得可用图片。请核对原任务，不要自动重发。')
        const outcome = await finish(result, 'comfyui')
        return outcome.status === 'completed' || outcome.status === 'media' ? outcome : interrupted('partial_output') ?? outcome
      }
      const requestFetch: typeof fetch = async (url, init) => {
        const transfer = await prepareTransfer(channel.channelId, resolvedModel, credential.effectiveBaseUrl, credential.credentialId)
        transfer?.submit()
        const result = await send(url, init)
        if (stepId && tracking) tracking.transfer.journal.upstream(stepId, result.headers.get('x-request-id') ?? result.headers.get('x-goog-request-id'))
        return result
      }
      const upstream = (id: unknown) => { if (stepId && tracking) tracking.transfer.journal.upstream(stepId, id) }
      const attempt = attemptUseGeminiNative
        ? await callGeminiInteractionsEndpoint({
            operation, layerCount,
            channel: attemptChannel,
            apiKey: credential.apiKey,
            model: resolvedModel,
            prompt,
            sourceImages,
            markupFile,
            outputFormat,
            background,
            aspectRatio,
            imageSize,
            thinkingLevel,
            requestFetch, upstream,
            signal: input.signal,
            onProgress: input.onImageGenerationProgress,
          })
        : await callOpenAIImagesEndpoint({
            channel: attemptChannel,
            apiKey: credential.apiKey,
            model: resolvedModel,
            prompt,
            sourceImages,
            maskFile,
            markupFile,
            quality,
            outputFormat,
            frameCount,
            frameDurationMs,
            size,
            seed,
            local: localImages ? { n, steps, guidanceScale, negativePrompt, canArchive } : undefined,
            background,
            inputFidelity,
            consistentEdit,
            requestFetch, upstream,
            signal: input.signal,
            onProgress: input.onImageGenerationProgress,
          })

      if (!attempt.ok) {
        lastErrorDetail = redactModalitySecret(attempt.detail, usedSecrets)
        // Only a definite rejection before any output permits credential failover.
        if (attempt.uncertain || attempt.outputObserved || attempt.status >= 500 || attempt.status === 408) {
          const phase = attempt.outputObserved ? 'partial_output' : attempt.accepted ? 'accepted' : 'unknown'
          return interrupted(phase) ?? fail('failed', 'image_generation_outcome_unknown', lastErrorDetail)
        }
        if (stepId && tracking) {
          tracking.transfer.journal.finishSubmission(stepId, 'failed')
          stepId = undefined
        }
        if (
          !attempt.outputObserved && allowsModalityKeyFailover(channel.providerConfig)
          && isRetryableCredentialHttpStatus(attempt.status)
        ) {
          continue
        }
        return fail('failed', 'image_generation_upstream_failed', lastErrorDetail)
      }

      const outcome = await finish(attempt.generated, attemptChannel.endpoint.protocol)
      if (stepId && tracking && outcome.status !== 'completed') return interrupted('partial_output') ?? outcome
      return outcome
    } catch (error) {
      if (error instanceof ComfyWorkflowError) {
        if (stepId && tracking) tracking.transfer.journal.finishSubmission(stepId, 'failed')
        return fail(error.state === 'invalid' ? 'blocked' : 'failed', 'image_workflow_' + error.state, error.message)
      }
      const unknown = interrupted(workflowAccepted ? 'accepted' : 'unknown')
      if (unknown) return unknown
      if (error instanceof Error && error.message.startsWith('image_transfer_')) return fail('blocked', error.message, '素材交接未获许可或目标已变化，未发送。')
      if (input.signal?.aborted) {
        return fail('blocked', 'image_generation_cancelled', 'Image generation was cancelled.')
      }
      const rawMsg = error instanceof Error ? error.message : 'Unexpected image generation error.'
      lastErrorDetail = redactModalitySecret(rawMsg, usedSecrets)
      return fail('failed', 'image_generation_failed', lastErrorDetail)
    } finally {
      releaseUpload?.()
    }
  }
}
