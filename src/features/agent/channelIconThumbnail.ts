// SPDX-License-Identifier: MPL-2.0
import { isProviderIconDataUrl, PROVIDER_ICON_MAX_EDGE } from '@shared/contracts/providerConfig'

interface DecodedImageSource {
  readonly source: CanvasImageSource
  readonly width: number
  readonly height: number
  readonly isVector: boolean
  dispose(): void
}

async function decodeImageFile(file: File): Promise<DecodedImageSource> {
  const isVector = file.type === 'image/svg+xml' || /\.svg$/iu.test(file.name)
  if (!isVector && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file)
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          isVector: false,
          dispose: () => bitmap.close(),
        }
      }
      bitmap.close()
    } catch {
      // Fall back to HTMLImageElement decoding below (e.g. ICO / SVG / custom image codecs).
    }
  }

  if (typeof URL.createObjectURL !== 'function' || typeof Image === 'undefined') {
    throw new Error('invalid_channel_icon')
  }
  const objectUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.decoding = 'async'
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error('invalid_channel_icon'))
      element.src = objectUrl
    })
    const width = img.naturalWidth || (isVector ? PROVIDER_ICON_MAX_EDGE : img.width)
    const height = img.naturalHeight || (isVector ? PROVIDER_ICON_MAX_EDGE : img.height)
    if (!width || !height) throw new Error('invalid_channel_icon')
    return {
      source: img,
      width,
      height,
      isVector,
      dispose: () => URL.revokeObjectURL(objectUrl),
    }
  } catch (error) {
    URL.revokeObjectURL(objectUrl)
    throw error
  }
}

/**
 * Proportionally scales any user-selected image (PNG, JPEG, WebP, SVG, ICO, GIF, AVIF)
 * into a centered square thumbnail (<= PROVIDER_ICON_MAX_EDGE) preserving transparency.
 */
export async function channelIconThumbnail(file: File): Promise<string> {
  const decoded = await decodeImageFile(file)
  try {
    const { source, width, height, isVector } = decoded
    const maxEdge = isVector
      ? PROVIDER_ICON_MAX_EDGE
      : Math.min(PROVIDER_ICON_MAX_EDGE, Math.max(1, Math.round(Math.max(width, height))))
    const scale = Math.min(maxEdge / width, maxEdge / height)
    const drawWidth = Math.max(1, Math.round(width * scale))
    const drawHeight = Math.max(1, Math.round(height * scale))
    const offsetX = Math.round((maxEdge - drawWidth) / 2)
    const offsetY = Math.round((maxEdge - drawHeight) / 2)

    const canvas = document.createElement('canvas')
    canvas.width = maxEdge
    canvas.height = maxEdge
    const context = canvas.getContext('2d')
    if (!context) throw new Error('invalid_channel_icon')
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.clearRect(0, 0, maxEdge, maxEdge)
    context.drawImage(source, offsetX, offsetY, drawWidth, drawHeight)

    const webp = canvas.toDataURL('image/webp', 0.92)
    if (isProviderIconDataUrl(webp)) return webp
    const png = canvas.toDataURL('image/png')
    if (isProviderIconDataUrl(png)) return png
    throw new Error('invalid_channel_icon')
  } finally {
    decoded.dispose()
  }
}
