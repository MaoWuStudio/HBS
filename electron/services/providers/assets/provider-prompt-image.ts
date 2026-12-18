// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import type {
  RuntimePromptImage,
  RuntimePromptImageDetail,
} from '@shared/runtime/context/runtimePromptImage'
import {
  RUNTIME_PROMPT_IMAGE_MAX_BYTES,
  RUNTIME_PROMPT_IMAGE_MAX_COUNT,
  RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES,
} from '@shared/runtime/context/runtimePromptImage'
import {
  createProviderImageSidecar,
  ProviderImageValidationError,
} from './provider-image-sidecar'

export type ProviderPromptImageProjectionErrorCode =
  | 'provider_prompt_image_attachments_invalid'
  | 'provider_prompt_image_base64_invalid'
  | 'provider_prompt_image_count_exceeded'
  | 'provider_prompt_image_total_bytes_exceeded'
  | 'provider_prompt_image_mime_mismatch'
  | ProviderImageValidationError['code']

export class ProviderPromptImageProjectionError extends Error {
  constructor(readonly code: ProviderPromptImageProjectionErrorCode) {
    super(code)
    this.name = 'ProviderPromptImageProjectionError'
  }
}

function canonicalBase64ByteLength(value: string): number | null {
  if (
    value.length === 0
    || value.length % 4 !== 0
    || value.length > Math.ceil(RUNTIME_PROMPT_IMAGE_MAX_BYTES / 3) * 4
    || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)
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

/** Validates one original image; upload batch admission belongs to its caller. */
export function projectProviderPromptImage(attachment: Readonly<{
  content: unknown
  mimeType?: unknown
  name?: unknown
  detail?: unknown
}>): RuntimePromptImage {
  const content = attachment.content
  if (typeof content !== 'string') {
    throw new ProviderPromptImageProjectionError('provider_prompt_image_base64_invalid')
  }
  const expectedByteLength = canonicalBase64ByteLength(content)
  if (expectedByteLength === null) {
    throw new ProviderPromptImageProjectionError('provider_prompt_image_base64_invalid')
  }
  const buffer = Buffer.from(content, 'base64')
  if (
    buffer.byteLength !== expectedByteLength
    || buffer.toString('base64') !== content
  ) {
    buffer.fill(0)
    throw new ProviderPromptImageProjectionError('provider_prompt_image_base64_invalid')
  }
  const sha256 = `sha256:${createHash('sha256').update(buffer).digest('hex')}`
  let sidecar
  try {
    sidecar = createProviderImageSidecar(buffer)
  } catch (error) {
    buffer.fill(0)
    if (error instanceof ProviderImageValidationError) {
      throw new ProviderPromptImageProjectionError(error.code)
    }
    throw error
  }
  try {
    const declaredMimeType = typeof attachment.mimeType === 'string'
      ? attachment.mimeType.trim().toLowerCase()
      : ''
    if (declaredMimeType && declaredMimeType !== sidecar.mediaType) {
      throw new ProviderPromptImageProjectionError('provider_prompt_image_mime_mismatch')
    }
    const data = sidecar.takeBase64()
    if (!data) {
      throw new ProviderPromptImageProjectionError('provider_prompt_image_base64_invalid')
    }
    const name = typeof attachment.name === 'string'
      ? attachment.name.trim()
      : ''
    const detail = normalizePromptImageDetail(attachment.detail)
    return Object.freeze({
      type: 'image' as const,
      mediaType: sidecar.mediaType,
      data,
      detail,
      sha256,
      width: sidecar.width,
      height: sidecar.height,
      ...(name ? { name } : {}),
    })
  } finally {
    sidecar.dispose()
  }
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
    throw new ProviderPromptImageProjectionError('provider_prompt_image_count_exceeded')
  }
  let totalBytes = 0
  for (const attachment of imageAttachments) {
    const byteLength = typeof attachment.content === 'string'
      ? canonicalBase64ByteLength(attachment.content) : null
    if (byteLength === null) throw new ProviderPromptImageProjectionError('provider_prompt_image_base64_invalid')
    totalBytes += byteLength
    if (totalBytes > RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES) {
      throw new ProviderPromptImageProjectionError('provider_prompt_image_total_bytes_exceeded')
    }
  }
  return imageAttachments.map(attachment => projectProviderPromptImage({
    content: attachment.content, mimeType: attachment.mimeType, name: attachment.name,
  }))
}
