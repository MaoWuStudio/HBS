// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimePromptImage,
  RuntimePromptImageDetail,
} from '@shared/runtime/context/runtimePromptImage'
import {
  isCanonicalRuntimeImageBase64,
  RUNTIME_PROMPT_IMAGE_MAX_BYTES,
  RUNTIME_PROMPT_IMAGE_MAX_COUNT,
  RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES,
} from '@shared/runtime/context/runtimePromptImage'
import {
  inspectProviderImageData,
  ProviderImageValidationError,
  verifyProviderImageTrailer,
} from './provider-image-sidecar'

export type ProviderPromptImageProjectionErrorCode =
  | 'provider_prompt_image_attachments_invalid'
  | 'provider_prompt_image_base64_invalid'
  | 'provider_prompt_image_count_exceeded'
  | 'provider_prompt_image_total_bytes_exceeded'
  | 'provider_prompt_image_mime_mismatch'
  | ProviderImageValidationError['code']

export class ProviderPromptImageProjectionError extends Error {
  constructor(readonly code: ProviderPromptImageProjectionErrorCode, readonly imageIndex?: number) {
    super(code)
    this.name = 'ProviderPromptImageProjectionError'
  }
}

function canonicalBase64ByteLength(value: string): number | null {
  if (
    value.length === 0
    || value.length % 4 !== 0
    || value.length > Math.ceil(RUNTIME_PROMPT_IMAGE_MAX_BYTES / 3) * 4
    || !isCanonicalRuntimeImageBase64(value)
  ) return null
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const byteLength = (value.length / 4) * 3 - padding
  return byteLength <= RUNTIME_PROMPT_IMAGE_MAX_BYTES ? byteLength : null
}

function normalizePromptImageDetail(value: unknown): RuntimePromptImageDetail {
  return value === 'low' || value === 'high' || value === 'original' || value === 'auto'
    ? value
    : 'auto'
}

type PromptImageAttachment = Readonly<{
  content: unknown
  mimeType?: unknown
  name?: unknown
  detail?: unknown
}>

function inspectAttachment(attachment: PromptImageAttachment) {
  const content = attachment.content
  if (typeof content !== 'string' || canonicalBase64ByteLength(content) === null) {
    throw new ProviderPromptImageProjectionError('provider_prompt_image_base64_invalid')
  }
  try {
    const facts = inspectProviderImageData(content)
    const declaredMimeType = typeof attachment.mimeType === 'string'
      ? attachment.mimeType.trim().toLowerCase()
      : ''
    if (declaredMimeType && declaredMimeType !== facts.mediaType) {
      throw new ProviderPromptImageProjectionError('provider_prompt_image_mime_mismatch')
    }
    return { data: content, facts }
  } catch (error) {
    if (error instanceof ProviderImageValidationError) throw new ProviderPromptImageProjectionError(error.code)
    throw error
  }
}

/** Pixel verification for structurally complete images with extra bytes, before enqueue. */
export async function verifyProviderPromptImageAttachment(attachment: PromptImageAttachment): Promise<void> {
  const { data, facts } = inspectAttachment(attachment)
  try {
    await verifyProviderImageTrailer(data, facts)
  } catch (error) {
    if (error instanceof ProviderImageValidationError) throw new ProviderPromptImageProjectionError(error.code)
    throw error
  }
}

/** Preserve the original bytes and identity through history and replay. */
export function projectProviderPromptImage(attachment: PromptImageAttachment): RuntimePromptImage {
  const { data, facts } = inspectAttachment(attachment)
  const name = typeof attachment.name === 'string' ? attachment.name.trim() : ''
  return Object.freeze({
    type: 'image' as const,
    mediaType: facts.mediaType,
    data,
    detail: normalizePromptImageDetail(attachment.detail),
    sha256: `sha256:${facts.digest}`,
    width: facts.width,
    height: facts.height,
    ...(name ? { name } : {}),
  })
}

/** Converts a newly uploaded batch, retaining the user-selected 50 / 50 MiB contract. */
export function projectProviderPromptImagesFromAttachments(raw: unknown): RuntimePromptImage[] {
  if (raw === undefined || raw === null || raw === '') return []
  if (!Array.isArray(raw)) {
    throw new ProviderPromptImageProjectionError('provider_prompt_image_attachments_invalid')
  }
  const imageAttachments = raw.filter((value) => (
    value && typeof value === 'object' && !Array.isArray(value)
    && (value as Record<string, unknown>).type === 'image'
  )) as Array<Record<string, unknown>>
  if (imageAttachments.length > RUNTIME_PROMPT_IMAGE_MAX_COUNT) {
    throw new ProviderPromptImageProjectionError('provider_prompt_image_count_exceeded', RUNTIME_PROMPT_IMAGE_MAX_COUNT)
  }
  let totalBytes = 0
  for (const [index, attachment] of imageAttachments.entries()) {
    const byteLength = typeof attachment.content === 'string'
      ? canonicalBase64ByteLength(attachment.content) : null
    if (byteLength === null) throw new ProviderPromptImageProjectionError('provider_prompt_image_base64_invalid', index)
    totalBytes += byteLength
    if (totalBytes > RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES) {
      throw new ProviderPromptImageProjectionError('provider_prompt_image_total_bytes_exceeded', index)
    }
  }
  return imageAttachments.map((attachment, index) => {
    try {
      return projectProviderPromptImage({ content: attachment.content, mimeType: attachment.mimeType, name: attachment.name })
    } catch (error) {
      if (error instanceof ProviderPromptImageProjectionError) throw new ProviderPromptImageProjectionError(error.code, index)
      throw error
    }
  })
}
