// SPDX-License-Identifier: MPL-2.0
/** Read only an already displayed frame. No offscreen decoders, file reads or extra render passes. */
export function previewThumbnail(source: HTMLCanvasElement | HTMLVideoElement, width = 120, height = 120) {
  const w = source instanceof HTMLVideoElement ? source.videoWidth : source.width
  const h = source instanceof HTMLVideoElement ? source.videoHeight : source.height
  if (!w || !h) return
  const target = document.createElement('canvas')
  target.width = width
  target.height = height
  const video = source instanceof HTMLVideoElement
  // Frame 3D objects at the centre of their square filmstrip tile. Keep
  // full video frames and the wide collapsed preview uncropped.
  const scale = !video && width === height ? Math.max(width / w, height / h) : Math.min(width / w, height / h)
  try {
    const context = target.getContext('2d', { willReadFrequently: true })
    if (!context) return
    if (!video && source.isConnected) {
      const background = source.closest('.hbs-activity-stage')
      if (background) {
        context.fillStyle = getComputedStyle(background).backgroundColor
        context.fillRect(0, 0, width, height)
      }
    }
    context.drawImage(source, (width - w * scale) / 2, (height - h * scale) / 2, w * scale, h * scale)
    if (video && !context.getImageData(width / 2, height / 2, 1, 1).data[3]) return
    return target.toDataURL('image/webp')
  } catch {
    // A preview without pixel readback can still play with a generic icon.
    return
  }
}
