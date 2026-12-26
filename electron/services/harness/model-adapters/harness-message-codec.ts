// SPDX-License-Identifier: MPL-2.0
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { rememberVerifiedImageDigest, verifiedImageDigest } from '../../providers/assets/verified-image-digest'

import type {
  HarnessContentPart,
  HarnessModelMessage,
} from '@hongbaoshu/harness-core'
import {
  isCanonicalRuntimeImageBase64,
  parseRuntimePromptImage,
  type RuntimePromptImage,
  type RuntimePromptImageDetail,
  type RuntimePromptImageMediaType,
} from '@shared/runtime/context/runtimePromptImage'
import type { ChatMessage } from '../../ai/types'
import {
  createProviderImageSidecar,
  isVerifiedSidecarImage,
  readInspectedImage,
  rememberInspectedImage,
  type ProviderImageSidecar,
} from '../../providers/assets/provider-image-sidecar'

function projectionError(label: string, reason: string): TypeError {
  return new TypeError(`${label} ${reason}`)
}

const validatedRuntimeImages = new WeakMap<object, RuntimePromptImage>()

function normalizeRuntimeImage(
  candidate: unknown,
  label: string,
  storedDigest?: string,
): RuntimePromptImage {
  if (isVerifiedSidecarImage(candidate)) return candidate
  if (candidate && typeof candidate === 'object') {
    const cached = validatedRuntimeImages.get(candidate)
    if (cached) return cached
  }
  const parsed = parseRuntimePromptImage(candidate)
  if (!parsed) {
    throw projectionError(label, 'contains an invalid HBS image value.')
  }
  const bytes = Buffer.from(parsed.data, 'base64')
  let sidecar: ProviderImageSidecar | undefined
  try {
    if (!storedDigest && !isCanonicalRuntimeImageBase64(parsed.data)) {
      throw new Error('noncanonical_base64')
    }
    sidecar = createProviderImageSidecar(bytes)
    if (
      sidecar.mediaType !== parsed.mediaType
      || (parsed.width !== undefined && parsed.width !== sidecar.width)
      || (parsed.height !== undefined && parsed.height !== sidecar.height)
    ) {
      throw new Error('image_identity_mismatch')
    }
    const sha256 = `sha256:${storedDigest ?? createHash('sha256').update(bytes).digest('hex')}`
    if (parsed.sha256 !== undefined && parsed.sha256 !== sha256) throw new Error('image_digest_mismatch')
    rememberInspectedImage(sha256.slice(7), sidecar)
    const withName = Object.freeze({ ...parsed, width: sidecar.width, height: sidecar.height, sha256 })
    if (candidate && typeof candidate === 'object' && Object.isFrozen(candidate)) {
      validatedRuntimeImages.set(candidate, withName)
    }
    validatedRuntimeImages.set(withName, withName)
    return withName
  } catch {
    if (!sidecar) bytes.fill(0)
    throw projectionError(label, 'does not match validated image bytes.')
  } finally {
    sidecar?.dispose()
  }
}

function normalizeRuntimeImages(value: unknown, label: string): RuntimePromptImage[] {
  if (!Array.isArray(value)) throw projectionError(label, 'contains invalid images.')
  const normalized = value.map((image, index) => (
    normalizeRuntimeImage(image, `${label}.images[${index}]`)
  ))
  return normalized
}

export interface HbsHarnessImageProjectionPreflight {
  readonly imageCount: number
  readonly totalBytes: number
  readonly mediaTypes: readonly RuntimePromptImageMediaType[]
  readonly details: readonly RuntimePromptImageDetail[]
}

const EMPTY_IMAGE_PROJECTION_PREFLIGHT = Object.freeze({
  imageCount: 0,
  totalBytes: 0,
  mediaTypes: Object.freeze([]),
  details: Object.freeze([]),
})

function imageProjectionPreflight(
  images: readonly RuntimePromptImage[],
  initialProjection: Readonly<HbsHarnessImageProjectionPreflight>,
): HbsHarnessImageProjectionPreflight {
  const imageCount = initialProjection.imageCount + images.length
  const totalBytes = images.reduce(
    (sum, image) => sum + image.data.length / 4 * 3 - (image.data.endsWith('==') ? 2 : image.data.endsWith('=') ? 1 : 0),
    initialProjection.totalBytes,
  )
  return Object.freeze({
    imageCount,
    totalBytes,
    mediaTypes: Object.freeze([
      ...initialProjection.mediaTypes,
      ...images.map((image) => image.mediaType),
    ]),
    details: Object.freeze([
      ...initialProjection.details,
      ...images.map((image) => image.detail),
    ]),
  })
}

function projectHarnessImageToRuntime(
  part: Extract<HarnessContentPart, { type: 'image' }>,
  label: string,
): RuntimePromptImage {
  const cached = validatedRuntimeImages.get(part) ?? readInspectedImage(part)
  if (cached) return cached
  if (part.source.type !== 'base64') {
    throw projectionError(label, 'contains a URL image that HBS cannot represent.')
  }
  const normalized = normalizeRuntimeImage({
    type: 'image',
    mediaType: part.source.mediaType,
    data: part.source.data,
    detail: part.detail ?? 'auto',
    ...(part.name === undefined ? {} : { name: part.name }),
    ...(part.width === undefined ? {} : { width: part.width }),
    ...(part.height === undefined ? {} : { height: part.height }),
  }, label, verifiedImageDigest(part))
  if (Object.isFrozen(part) && Object.isFrozen(part.source)) {
    validatedRuntimeImages.set(part, normalized)
    rememberVerifiedImageDigest(part, normalized.sha256!.slice(7))
  }
  return normalized
}

/** Validates retained image data and reports aggregate usage without applying upload-batch limits. */
export function preflightHbsHarnessContentImageProjection(
  content: readonly HarnessContentPart[],
  label = 'Harness Core content',
  initialProjection: Readonly<HbsHarnessImageProjectionPreflight>
    = EMPTY_IMAGE_PROJECTION_PREFLIGHT,
): HbsHarnessImageProjectionPreflight {
  const images: RuntimePromptImage[] = []
  content.forEach((part, index) => {
    if (part.type !== 'image') return
    images.push(projectHarnessImageToRuntime(part, `${label}[${index}]`))
  })
  return imageProjectionPreflight(images, initialProjection)
}

export function preflightHbsChatMessageImageProjection(
  message: Readonly<ChatMessage>,
  label = 'HBS message',
  initialProjection: Readonly<HbsHarnessImageProjectionPreflight>
    = EMPTY_IMAGE_PROJECTION_PREFLIGHT,
): HbsHarnessImageProjectionPreflight {
  const images = normalizeRuntimeImages(message.images ?? [], label)
  if (images.length > 0 && message.role !== 'user') {
    throw projectionError(label, 'contains non-user images.')
  }
  return imageProjectionPreflight(images, initialProjection)
}

export function isHbsChatMessageImageProjectionSupported(
  message: Readonly<ChatMessage>,
): boolean {
  try {
    preflightHbsChatMessageImageProjection(message)
    return true
  } catch {
    return false
  }
}

export function projectHbsChatMessageToHarnessContent(
  message: Readonly<ChatMessage>,
  label = 'HBS message',
): readonly HarnessContentPart[] {
  const images = normalizeRuntimeImages(message.images ?? [], label)
  if (images.length > 0 && message.role !== 'user') {
    throw projectionError(label, 'contains non-user images.')
  }
  return Object.freeze([
    Object.freeze({ type: 'text' as const, text: message.content }),
    ...images.map((image) => Object.freeze({
      type: 'image' as const,
      source: Object.freeze({
        type: 'base64' as const,
        mediaType: image.mediaType,
        data: image.data,
      }),
      detail: image.detail,
      ...(image.name === undefined ? {} : { name: image.name }),
      ...(image.width === undefined ? {} : { width: image.width }),
      ...(image.height === undefined ? {} : { height: image.height }),
    })),
  ])
}

export function projectHarnessModelMessageToHbsChatMessage(
  message: Readonly<HarnessModelMessage>,
  label = 'Harness Core message',
): ChatMessage {
  if (message.role === 'tool' || message.toolResult || message.toolCalls?.length) {
    throw projectionError(label, 'contains a tool transcript message.')
  }
  let content = ''
  let sawImage = false
  const images: RuntimePromptImage[] = []
  message.content.forEach((part, index) => {
    if (part.type === 'text') {
      if (sawImage) {
        throw projectionError(label, 'contains text after an image and cannot preserve ordering.')
      }
      content += part.text
      return
    }
    if (part.type === 'file') {
      const fileLabel = part.name ? `${part.name} (${part.source.mediaType})` : part.source.mediaType
      content += `[Multimodal file: ${fileLabel}]`
      return
    }
    if (message.role !== 'user') {
      throw projectionError(label, 'contains non-user images.')
    }
    sawImage = true
    images.push(projectHarnessImageToRuntime(part, `${label}.content[${index}]`))
  })
  return Object.freeze({
    role: message.role,
    content,
    ...(images.length === 0 ? {} : { images }),
  })
}
