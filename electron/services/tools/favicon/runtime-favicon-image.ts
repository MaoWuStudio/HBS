// SPDX-License-Identifier: MPL-2.0
import { nativeImage } from 'electron'

/** Memory budget for an encoded raster that must be buffered for the decoder. ICO containers are streamed. */
export const RUNTIME_FAVICON_MAX_BUFFERED_BYTES = 131_072
/** 兜底通道的上限：nativeImage 解不了的格式原样内嵌，只收小图。 */
export const RUNTIME_FAVICON_MAX_INLINE_BYTES = 16_384
/** 统一缩到这个边长，短行里的圆圈本来也只有 17px。 */
export const RUNTIME_FAVICON_PIXELS = 32

/**
 * 缩成 32 像素的 PNG。这是主路：不管站点给的是多大的图，落进消息库的都是一两 KB。
 * nativeImage 只保证解 PNG / JPEG，别的格式（尤其是 .ico）解不了是正常的，交给兜底。
 */
function normalizeWithNativeImage(bytes: Uint8Array): string | undefined {
  try {
    if (typeof nativeImage?.createFromBuffer !== 'function') {
      return undefined
    }
    const image = nativeImage.createFromBuffer(Buffer.from(bytes))
    if (image.isEmpty()) {
      return undefined
    }
    const png = image
      .resize({ width: RUNTIME_FAVICON_PIXELS, height: RUNTIME_FAVICON_PIXELS, quality: 'good' })
      .toPNG()
    return png.length ? `data:image/png;base64,${png.toString('base64')}` : undefined
  } catch {
    return undefined
  }
}

/**
 * 渲染侧白名单认的媒体类型，顺带把 ico 的几种写法归一。
 * 归不到这张表上的（svg 等）一律不收，编出来界面也不认。
 */
function whitelistedMediaType(contentType: string): string | undefined {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (type === 'image/x-icon' || type === 'image/vnd.microsoft.icon' || type === 'image/ico') {
    return 'image/x-icon'
  }
  return ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'].includes(type)
    ? type
    : undefined
}

/** 兜底：解不了的格式就原样内嵌，但只收小图，免得一张巨图进消息库。 */
function inlineSmallIcon(bytes: Uint8Array, contentType: string): string | undefined {
  const media = whitelistedMediaType(contentType)
  if (!media || bytes.byteLength > RUNTIME_FAVICON_MAX_INLINE_BYTES) {
    return undefined
  }
  return `data:${media};base64,${Buffer.from(bytes).toString('base64')}`
}

export function encodeRuntimeFaviconBytes(bytes: Uint8Array, contentType: string): string | undefined {
  return normalizeWithNativeImage(bytes) ?? inlineSmallIcon(bytes, contentType)
}
