// SPDX-License-Identifier: MPL-2.0
import {
  providerVisionCapabilityAllowsImageAttempt,
  type ProviderVisionCapability,
} from '../../providers/providerVisionCapability'

export const RUNTIME_PROMPT_IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const RUNTIME_PROMPT_IMAGE_MAX_COUNT = 50
export const RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES = 50 * 1024 * 1024

export const RUNTIME_PROMPT_IMAGE_MEDIA_TYPES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const)

export type RuntimePromptImageMediaType = typeof RUNTIME_PROMPT_IMAGE_MEDIA_TYPES[number]
export type RuntimePromptImageDetail = 'auto' | 'low' | 'high' | 'original'

/**
 * Provider-neutral, immutable image input. Main validates the bytes and fills
 * the digest/dimensions before a value crosses the Provider boundary.
 */
export interface RuntimePromptImage {
  readonly type: 'image'
  readonly mediaType: RuntimePromptImageMediaType
  readonly data: string
  readonly detail: RuntimePromptImageDetail
  readonly name?: string
  readonly sha256?: string
  readonly width?: number
  readonly height?: number
}

export const RUNTIME_PROMPT_IMAGE_OMITTED_TEXT =
  'image content omitted because you do not support image input'

export const RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE = Math.ceil(7_373 / 4)
const ORIGINAL_IMAGE_PATCH_SIZE = 32
const ORIGINAL_IMAGE_MAX_PATCHES = 10_000

export function isRuntimePromptImageMediaType(value: unknown): value is RuntimePromptImageMediaType {
  return typeof value === 'string'
    && (RUNTIME_PROMPT_IMAGE_MEDIA_TYPES as readonly string[]).includes(value)
}

export function isCanonicalRuntimeImageBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) {
    return false
  }
  // Validate alphabet, padding and unused trailing bits without copying the payload.
  if (/[^A-Za-z0-9+/=]/u.test(value)) return false
  const pad = value.indexOf('=')
  if (pad === -1) return true
  if (pad === value.length - 1) return /[AEIMQUYcgkosw048]/u.test(value[pad - 1]!)
  return pad === value.length - 2 && value.endsWith('==') && /[AQgw]/u.test(value[pad - 1]!)
}

export function runtimePromptImageBase64ByteLength(value: string): number | null {
  if (
    value.length === 0
    || value.length % 4 !== 0
    || /[^A-Za-z0-9+/=]/u.test(value)
  ) return null
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  if (value.indexOf('=') !== (padding ? value.length - padding : -1)) return null
  return (value.length / 4) * 3 - padding
}

/** Strict parser for Host-owned durable image values. */
export function parseRuntimePromptImage(value: unknown): RuntimePromptImage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const byteLength = typeof record.data === 'string'
    ? runtimePromptImageBase64ByteLength(record.data)
    : null
  if (
    record.type !== 'image'
    || !isRuntimePromptImageMediaType(record.mediaType)
    || typeof record.data !== 'string'
    || byteLength === null
    || (
      record.detail !== 'auto'
      && record.detail !== 'low'
      && record.detail !== 'high'
      && record.detail !== 'original'
    )
  ) return null

  const name = record.name
  if (
    name !== undefined
    && (
      typeof name !== 'string'
      || !name
      || name !== name.trim()
    )
  ) return null
  const sha256 = record.sha256
  if (
    sha256 !== undefined
    && (typeof sha256 !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(sha256))
  ) return null

  const width = record.width
  const height = record.height
  const hasWidth = width !== undefined
  const hasHeight = height !== undefined
  if (hasWidth !== hasHeight) return null
  if (
    hasWidth
    && (
      !Number.isSafeInteger(width)
      || !Number.isSafeInteger(height)
      || Number(width) <= 0
      || Number(height) <= 0
    )
  ) return null

  return Object.freeze({
    type: 'image' as const,
    mediaType: record.mediaType,
    data: record.data,
    detail: record.detail,
    ...(name === undefined ? {} : { name }),
    ...(sha256 === undefined ? {} : { sha256 }),
    ...(hasWidth ? { width: Number(width), height: Number(height) } : {}),
  })
}

/** Validate a retained/request image list. New-upload budgets belong to admission. */
export function parseRuntimePromptImages(value: unknown): RuntimePromptImage[] | null {
  if (!Array.isArray(value)) return null
  const images: RuntimePromptImage[] = []
  for (const candidate of value) {
    const image = parseRuntimePromptImage(candidate)
    if (!image) return null
    images.push(image)
  }
  return images
}

/** Lightweight renderer-side projection for context estimates only. */
export function estimateRuntimePromptImagesFromAttachments(input: unknown): RuntimePromptImage[] {
  if (!Array.isArray(input)) return []
  const images: RuntimePromptImage[] = []
  for (const value of input) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const attachment = value as Record<string, unknown>
    if (attachment.type !== 'image') continue
    if (!isRuntimePromptImageMediaType(attachment.mimeType)) continue
    if (typeof attachment.content !== 'string') continue
    const byteLength = runtimePromptImageBase64ByteLength(attachment.content)
    if (byteLength === null) continue
    const name = typeof attachment.name === 'string'
      ? attachment.name.trim()
      : ''
    images.push({
      type: 'image',
      mediaType: attachment.mimeType,
      data: attachment.content,
      detail: 'auto',
      ...(name ? { name } : {}),
    })
  }
  return images
}

export function estimateRuntimePromptImageTokens(image: RuntimePromptImage): number {
  if (
    image.detail === 'original'
    && Number.isSafeInteger(image.width)
    && Number.isSafeInteger(image.height)
    && Number(image.width) > 0
    && Number(image.height) > 0
  ) {
    const patchesWide = Math.ceil(Number(image.width) / ORIGINAL_IMAGE_PATCH_SIZE)
    const patchesHigh = Math.ceil(Number(image.height) / ORIGINAL_IMAGE_PATCH_SIZE)
    return Math.min(ORIGINAL_IMAGE_MAX_PATCHES, patchesWide * patchesHigh)
  }
  return RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE
}

export function estimateRuntimePromptImagesTokens(
  images: readonly RuntimePromptImage[] | undefined,
): number {
  return (images ?? []).reduce(
    (sum, image) => sum + estimateRuntimePromptImageTokens(image),
    0,
  )
}

const cachedImageDataUrls = new WeakMap<RuntimePromptImage, string>()

export function runtimePromptImageDataUrl(image: RuntimePromptImage): string {
  const cached = cachedImageDataUrls.get(image)
  if (cached !== undefined) return cached
  const url = `data:${image.mediaType};base64,${image.data}`
  if (Object.isFrozen(image)) cachedImageDataUrls.set(image, url)
  return url
}

export function cloneRuntimePromptImages(
  images: readonly RuntimePromptImage[] | undefined,
): RuntimePromptImage[] | undefined {
  return images?.length
    ? images.map((image) => ({ ...image }))
    : undefined
}

export function projectRuntimePromptMessageForProviderVision<
  T extends Readonly<{ content: string; images?: readonly RuntimePromptImage[] }>,
>(
  message: T,
  capability: ProviderVisionCapability | undefined,
  supportedMediaTypes?: readonly RuntimePromptImageMediaType[],
): T {
  const images = message.images
  if (!images?.length) return message
  const supported = supportedMediaTypes === undefined
    ? null
    : new Set(supportedMediaTypes)
  const retained = !providerVisionCapabilityAllowsImageAttempt(capability)
    ? []
    : supported
      ? images.filter((image) => supported.has(image.mediaType))
      : [...images]
  const omittedCount = images.length - retained.length
  if (omittedCount === 0) return message
  const omittedText = Array.from(
    { length: omittedCount },
    () => RUNTIME_PROMPT_IMAGE_OMITTED_TEXT,
  ).join('\n')
  return {
    ...message,
    content: [message.content, omittedText].filter(Boolean).join('\n\n'),
    images: retained.length > 0 ? retained.map((image) => ({ ...image })) : undefined,
  }
}

export function projectRuntimePromptMessagesForProviderVision<
  T extends Readonly<{ content: string; images?: readonly RuntimePromptImage[] }>,
>(
  messages: readonly T[],
  capability: ProviderVisionCapability | undefined,
  supportedMediaTypes?: readonly RuntimePromptImageMediaType[],
): T[] {
  let changed = false
  const projected = messages.map((message) => {
    const next = projectRuntimePromptMessageForProviderVision(
      message,
      capability,
      supportedMediaTypes,
    )
    if (next !== message) changed = true
    return next
  })
  return changed ? projected : [...messages]
}
