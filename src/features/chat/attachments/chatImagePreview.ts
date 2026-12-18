// SPDX-License-Identifier: MPL-2.0
const SAFE_RASTER_IMAGE_MIME_TYPES = new Set([
  'image/apng',
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/vnd.microsoft.icon',
  'image/webp',
  'image/x-icon',
])

const CANONICAL_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u

export interface ChatImagePreviewCandidate {
  preview?: unknown
  content?: unknown
  mimeType?: unknown
}

function isCanonicalBase64(value: string): boolean {
  return value.length > 0
    && value.length % 4 === 0
    && CANONICAL_BASE64_PATTERN.test(value)
}

function buildSafeRasterDataUrl(mimeType: unknown, content: unknown): string | undefined {
  if (typeof mimeType !== 'string' || typeof content !== 'string') return undefined
  const normalizedMimeType = mimeType.trim().toLowerCase()
  if (!SAFE_RASTER_IMAGE_MIME_TYPES.has(normalizedMimeType) || !isCanonicalBase64(content)) {
    return undefined
  }
  return `data:${normalizedMimeType};base64,${content}`
}

/**
 * Returns only self-contained raster previews. In particular, remote/file URLs
 * and SVG data URLs must never reach an image element from persisted or model-
 * influenced attachment state.
 */
export function resolveSafeChatImagePreview(
  candidate: ChatImagePreviewCandidate,
): string | undefined {
  if (typeof candidate.preview === 'string') {
    const separator = candidate.preview.indexOf(',')
    if (separator > 0) {
      const header = candidate.preview.slice(0, separator)
      const match = /^data:([^;,]+);base64$/iu.exec(header)
      const content = candidate.preview.slice(separator + 1)
      const safePreview = buildSafeRasterDataUrl(match?.[1], content)
      if (safePreview) return safePreview
    }
  }

  return buildSafeRasterDataUrl(candidate.mimeType, candidate.content)
}
