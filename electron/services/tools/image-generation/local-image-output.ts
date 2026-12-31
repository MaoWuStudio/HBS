// SPDX-License-Identifier: MPL-2.0
import { zipSync } from 'fflate'
import type { GeneratedImageFile } from '@shared/contracts/generationParameters'
import type { ImageOutputFormat } from '@shared/contracts/modalityRouting'
import { generatedImageDimensions } from '../../providers/assets/provider-image-sidecar'
import { transformImageWithSharp } from '../../providers/assets/sharp-runtime'
import { checkImageOutput } from './image-output'

/** Only providers that delegate the final raster encoding to the host use this conversion. */
export async function encodeImageOutput(bytes: Buffer, format: ImageOutputFormat | undefined, signal?: AbortSignal) {
  if (format !== 'png' && format !== 'jpeg' && format !== 'webp') return bytes
  const source = checkImageOutput(bytes, undefined)
  if (!source.ok || source.extension === format || source.extension === 'gif' || source.extension === 'svg') return bytes
  return transformImageWithSharp({ buffer: bytes, autoOrient: true,
    format: format === 'png' ? { kind: 'png', compressionLevel: 6 }
      : format === 'webp' ? { kind: 'webp', lossless: true }
        : { kind: 'jpeg', quality: 100, chromaSubsampling: '4:4:4' },
  }, signal ?? new AbortController().signal)
}

/** A batch has one journal entry and one delivery target. Names only come from indices and verified formats. */
export async function localImageArchive(
  items: readonly (Buffer | undefined)[], expected: number, format: ImageOutputFormat | undefined,
  source: 'images' | 'comfyui', signal: AbortSignal | undefined, upstreamError = false,
) {
  const files: Record<string, Buffer> = {}
  const manifest: GeneratedImageFile[] = []
  for (const [index, item] of items.entries()) {
    signal?.throwIfAborted()
    if (!item) continue
    let bytes = item
    if (source === 'comfyui') {
      try { bytes = await encodeImageOutput(item, format, signal) }
      catch { signal?.throwIfAborted(); continue }
    }
    const checked = checkImageOutput(bytes, format)
    if (!checked.ok) continue
    const dimensions = generatedImageDimensions(bytes)
    if (checked.extension !== 'svg' && !dimensions.width) continue
    const name = 'image-' + (index + 1) + '.' + checked.extension
    files[name] = bytes
    manifest.push({ name, ...dimensions })
  }
  const entries = Object.keys(files)
  if (!entries.length) return
  // A malformed count must not cause an allocation or loop proportional to the requested n.
  const mismatch = items.length !== expected || entries.length !== expected
  return {
    bytes: Buffer.from(zipSync(files, { level: 0 })), entries, manifest, expected, upstreamError,
    partial: mismatch || upstreamError,
    ...(mismatch && { warning: '请求 ' + expected + ' 张，收到 ' + items.length + ' 项，已打包 ' + entries.length + ' 张可用图片。' }),
  }
}
