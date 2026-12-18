// SPDX-License-Identifier: MPL-2.0
import { zipSync } from 'fflate'
import type { GeneratedImageFile } from '@shared/contracts/generationParameters'
import { UPSCALE_IMAGE_SIZES, type NativeImageOperation } from '@shared/contracts/modalityRouting'
import { generatedImageDimensions } from '../../providers/assets/provider-image-sidecar'
import { checkImageOutput } from './image-output'

type Options = {
  operation: NativeImageOperation
  imageSize?: string | undefined
  layerCount?: number | undefined
  sourceImages: readonly { bytes: Buffer }[]
}

export function upscaleInputIssue({ imageSize, sourceImages }: Pick<Options, 'imageSize' | 'sourceImages'>) {
  if (!sourceImages.length || !UPSCALE_IMAGE_SIZES.some(size => size === imageSize)) return '原生放大需要源图和 2K、4K 或 8K 目标。'
  for (const file of sourceImages) {
    const { width: w, height: h } = generatedImageDimensions(file.bytes)
    if (!w || !h || Math.min(w, h) < 16 || Math.max(w, h) > 16384 || w * h > 8192 ** 2 || Math.max(w/h, h/w) > 8)
      return '源图尺寸或比例不符合原生放大要求。'
    if (imageSize === '8K' && Math.max(w,h) < 4096 && Math.ceil(w / 32) * Math.ceil(h / 32) <= 2048)
      return '8K 需要至少 2K 级别的源图。未自动发起额外的付费放大。'
  }
}

// Interactions uses an explicit task for upsampling and SVG. Raster decomposition
// uses an ordered image + instruction and multiple registered PNG blocks.
export function nativeBody(options: Options, body: Record<string, unknown>, blocks: Record<string, unknown>[],
  format: Record<string, unknown>, prompt: string, thinking?: string) {
  const { operation, layerCount, imageSize } = options
  const images = blocks.filter(block => block.type === 'image')
  if (operation === 'upscale') return { ...body, input: images, generation_config: { image_config: { task: operation } },
    response_format: { type: 'image', image_size: imageSize, mime_type: 'image/png' } }
  if (operation === 'svg_layering') return { ...body, response_modalities: ['text','image'],
    generation_config: { image_config: { task: operation }, ...(thinking && { thinking_level: thinking }) },
    response_format: { type: 'image', image_size: imageSize, aspect_ratio: format.aspect_ratio } }
  return { ...body, input: [...images, { type: 'text', text:
    'Decompose this source into exactly ' + layerCount + ' separate full-canvas registered PNG layers in z-order. '
    + 'Return the inpainted background first, then transparent RGBA foregrounds at original coordinates and scale. ' + prompt }],
    generation_config: { thinking_level: thinking ?? 'high' },
    response_format: { type: 'image', image_size: imageSize, mime_type: 'image/png', aspect_ratio: format.aspect_ratio } }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function verifyUpscale(source: Buffer, imageSize: string | undefined, width: number, height: number) {
  const { width: w, height: h } = generatedImageDimensions(source)
  if (!w || !h) return { sizeMismatch: true }
  // Only 4K has a documented fixed multiplier. Other tiers still need an
  // actual enlargement of both axes with the same composition ratio.
  if (imageSize === '4K') {
    const factor = Math.ceil(w / 32) * Math.ceil(h / 32) <= 2048 ? 4 : 2
    if (width !== w * factor || height !== h * factor) {
      return { sizeMismatch: true, expectedWidth: w * factor, expectedHeight: h * factor }
    }
  }
  if (width <= w || height <= h || width * h !== height * w) return { sizeMismatch: true }
  return {}
}

export function nativeResult(options: Options, payload: Record<string, unknown>, upstreamError: boolean) {
  const { operation, layerCount, sourceImages } = options
  const svg = operation === 'svg_layering'
  const raster = operation === 'layer_decomposition'
  const expected = svg ? 2 : raster ? layerCount! : sourceImages.length
  const names = svg ? ['layers.svg', 'preview.png'] : Array.from({ length: expected }, (_, i) =>
    (raster ? 'layer-' : 'upscale-') + i + '.png')
  const files: Record<string, Buffer> = {}
  const manifest: GeneratedImageFile[] = []
  let index = 0
  let canvas: string | undefined
  const steps: unknown[] = Array.isArray(payload.steps)
    ? payload.steps.flatMap((step: unknown) => record(step) && step.type === 'model_output' && Array.isArray(step.content) ? step.content : [])
    : []
  const blocks: unknown[] = steps.some(block => record(block) && block.type === 'image') ? steps
    : Array.isArray(payload.outputs) && payload.outputs.length ? payload.outputs
      : (expected === 1 || svg) && record(payload.output_image) ? [{ ...payload.output_image, type: 'image' }] : []
  for (const block of blocks) {
    if (!record(block) || block.type !== 'image') continue
    const n = index++
    if ((!svg && n >= expected) || typeof block.data !== 'string' || !block.data.trim()) continue
    const bytes = Buffer.from(block.data, 'base64')
    if (bytes.toString('base64').replace(/=+$/u, '') !== block.data.replace(/\s/gu, '').replace(/=+$/u, '')) continue
    const output = checkImageOutput(bytes, undefined)
    if (!output.ok || (block.mime_type !== undefined && block.mime_type !== output.mimeType)) continue
    if (svg && output.extension === 'svg') {
      if (files['layers.svg']) continue
      files['layers.svg'] = bytes
      manifest.push({ name: 'layers.svg' })
      continue
    }
    if (output.extension !== 'png') continue
    const { width, height } = generatedImageDimensions(bytes)
    if (!width || !height) continue
    if (raster) {
      canvas ??= width + 'x' + height
      if (canvas !== width + 'x' + height || (n > 0 && bytes[25] !== 6)) continue
    }
    const name = svg ? 'preview.png' : names[n]!
    if (files[name]) continue
    files[name] = bytes
    manifest.push({ name, width, height,
      ...(operation === 'upscale' && verifyUpscale(sourceImages[n]!.bytes, options.imageSize, width, height)) })
  }
  const entries = Object.keys(files)
  const missing = names.filter(name => !files[name])
  const partial = !!missing.length || index !== expected || upstreamError || manifest.some(file => file.sizeMismatch)
    || (payload.status !== undefined && payload.status !== 'completed')
  if (!entries.length) return { ok: false, status: 502, outputObserved: true, detail: '未取得可验证的原生图像产物，未重发。' } as const
  const bytes = expected === 1 ? files[entries[0]!]! : Buffer.from(zipSync(files, { level: 0 }))
  return { ok: true, generated: { bytes, entries, partial, expected, manifest, missing, upstreamError } } as const
}
