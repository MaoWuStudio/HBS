// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import {
  GIF_FRAME_COUNT,
  GIF_FRAME_DURATION_MS,
  IMAGE_OUTPUT_FORMAT_VALUES,
  OPENAI_IMAGE_MODELS,
  stripModalityCatalogVendorPrefix,
  type ImageOutputFormat,
  type ModalityEndpointProtocol,
} from '@shared/contracts/modalityRouting'
import { detectPreviewMimeTypeFromSignature } from '@shared/workspace/mediaPreview'

function formatOf(value: unknown) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return IMAGE_OUTPUT_FORMAT_VALUES.find(format => format === (name === 'jpg' ? 'jpeg' : name))
}

function outputError(reasonCode: string, message: string) {
  return { ok: false, reasonCode, message } as const
}

function inRange(value: unknown, range: { minimum: number; maximum: number }): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= range.minimum && value <= range.maximum
}

/** Resolve intent before channel selection. No filename or frame defaults are invented here. */
export function resolveImageOutput(args: Readonly<Record<string, unknown>>) {
  const requestedOutputPath = typeof args.outputPath === 'string' ? args.outputPath.trim() || undefined : undefined
  const inferred = requestedOutputPath ? formatOf(path.extname(requestedOutputPath).slice(1)) : undefined
  const declared = formatOf(args.outputFormat)
  if (args.outputFormat != null && !declared) {
    return outputError('image_generation_output_format_invalid', 'outputFormat must be one of: ' + IMAGE_OUTPUT_FORMAT_VALUES.join(', ') + '.')
  }
  if (declared && inferred && declared !== inferred) {
    return outputError('image_output_format_mismatch', 'Choose an outputPath extension matching outputFormat.')
  }
  const outputFormat = declared ?? inferred
  const { frameCount, frameDurationMs } = args
  if ((frameCount !== undefined || frameDurationMs !== undefined) && outputFormat !== 'gif') {
    return outputError('image_gif_parameters_invalid', 'frameCount and frameDurationMs require GIF output.')
  }
  if (frameCount !== undefined && !inRange(frameCount, GIF_FRAME_COUNT)) {
    return outputError('image_gif_parameters_invalid', 'frameCount must be an integer from 2 to 16.')
  }
  if (frameDurationMs !== undefined && !inRange(frameDurationMs, GIF_FRAME_DURATION_MS)) {
    return outputError('image_gif_parameters_invalid', 'frameDurationMs must be an integer from 20 to 2000.')
  }
  return { ok: true, outputFormat, requestedOutputPath, frameCount, frameDurationMs } as const
}

/** Unknown compatible endpoints can be called explicitly but have no advertised format preference. */
export function imageFormatSupport(protocol: ModalityEndpointProtocol | 'plugin', model: string, format: ImageOutputFormat | undefined) {
  if (format !== 'gif' && format !== 'svg') return 'supported'
  if (protocol === 'google_native' || protocol === 'plugin' || protocol === 'meta_official' || protocol === 'qwen_official') return 'unsupported'
  if (protocol !== 'openai_official') return 'unknown'
  const id = stripModalityCatalogVendorPrefix(model).toLowerCase()
  const known = OPENAI_IMAGE_MODELS.find(entry => entry.id === id)
  if (!known) return 'unknown'
  return known.supportsExtendedOutputFormats ? 'supported' : 'unsupported'
}

// Recognize the root element without parsing entities, embedding XML in the renderer or
// scanning past a different document root (e.g. HTML containing an inline SVG).
function hasSvgRoot(bytes: Buffer) {
  let xml = bytes.toString('utf8').trimStart().replace(/^<\?xml[^?]*\?>\s*/u, '')
  while (xml.startsWith('<!--')) {
    const end = xml.indexOf('-->', 4)
    if (end < 0) return false
    xml = xml.slice(end + 3).trimStart()
  }
  return /^<svg(?:\s|\/?>)/u.test(xml)
}

/** Check the delivered bytes before writing a project file or returning a plugin result. */
export function checkImageOutput(bytes: Buffer, expected: ImageOutputFormat | undefined) {
  const signature = detectPreviewMimeTypeFromSignature(bytes)
  const svg = !signature && hasSvgRoot(bytes)
  const mimeType = svg ? 'image/svg+xml' : signature
  const extension = svg ? 'svg' : formatOf(mimeType?.startsWith('image/') ? mimeType.slice(6) : undefined)
  if (!extension || !mimeType || (extension === 'png' && bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a')) {
    return outputError('image_output_invalid', 'The provider did not return a recognized image file.')
  }
  if (expected && extension !== expected) {
    return outputError('image_output_format_mismatch', 'The provider returned ' + extension + ' instead of ' + expected + '.')
  }
  return { ok: true, extension, mimeType } as const
}
