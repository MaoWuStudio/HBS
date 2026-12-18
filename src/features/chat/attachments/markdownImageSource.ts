// SPDX-License-Identifier: MPL-2.0
const OPAQUE_MEDIA_URL_PATTERN = /^hbs-media:\/\/preview\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const INLINE_IMAGE_URL_PATTERN = /^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon|svg\+xml);base64,[a-z0-9+/=]+$/iu

/** Existing chat-media boundary; model-authored URLs cannot issue browser requests. */
export function resolveSafeMarkdownImageSource(value: unknown): string | null {
  const source = typeof value === 'string' ? value.trim() : ''
  if (!source) return null
  return OPAQUE_MEDIA_URL_PATTERN.test(source) || INLINE_IMAGE_URL_PATTERN.test(source) ? source : null
}
