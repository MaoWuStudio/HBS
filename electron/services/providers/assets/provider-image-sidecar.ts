// SPDX-License-Identifier: MPL-2.0
import { decodeHarnessContent, type HarnessImagePart } from '@hongbaoshu/harness-core'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { verifiedImageDigest, rememberVerifiedImageDigest } from './verified-image-digest'
import { createHash } from 'node:crypto'
import { isCanonicalRuntimeImageBase64, RUNTIME_PROMPT_IMAGE_MAX_BYTES } from '@shared/runtime/context/runtimePromptImage'

import type {
  RuntimePromptImage,
  RuntimePromptImageDetail,
} from '@shared/runtime/context/runtimePromptImage'
import {
  SharpOperationFailedError,
  verifyImagePixelsDecodable,
} from './sharp-runtime'

export const PROVIDER_IMAGE_MAX_BYTES = RUNTIME_PROMPT_IMAGE_MAX_BYTES

export type ProviderImageMediaType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'

export type ProviderImageValidationErrorCode =
  | 'provider_image_empty'
  | 'provider_image_too_large'
  | 'provider_image_format_unsupported'
  | 'provider_image_truncated'
  | 'provider_image_dimensions_invalid'
  | 'provider_image_decode_failed'

export class ProviderImageValidationError extends Error {
  constructor(readonly code: ProviderImageValidationErrorCode) {
    super(code)
    this.name = 'ProviderImageValidationError'
  }
}

export interface ProviderImageSidecar {
  readonly mediaType: ProviderImageMediaType
  readonly byteLength: number
  readonly width: number
  readonly height: number
  readonly preferredDetail?: RuntimePromptImageDetail
  takeBase64(): string | null
  dispose(): void
  toJSON(): never
}

interface ParsedProviderImage {
  mediaType: ProviderImageMediaType
  width: number
  height: number
  /** First structural EOI/IEND, including the marker, when a trailer follows. */
  payloadLength?: number
}

class HostProviderImageSidecar implements ProviderImageSidecar {
  #buffer: Buffer | null
  #knownBase64: string | null

  constructor(
    buffer: Buffer,
    readonly mediaType: ProviderImageMediaType,
    readonly width: number,
    readonly height: number,
    readonly preferredDetail?: RuntimePromptImageDetail,
    readonly payloadLength?: number,
    knownBase64?: string,
  ) {
    this.#buffer = buffer
    this.#knownBase64 = knownBase64 ?? null
    this.byteLength = buffer.byteLength
    Object.freeze(this)
  }

  readonly byteLength: number

  digest(): string | undefined {
    return this.#buffer ? createHash('sha256').update(this.#buffer).digest('hex') : undefined
  }

  takeBase64(): string | null {
    const buffer = this.#buffer
    const known = this.#knownBase64
    if (!buffer) return null
    this.#buffer = null
    this.#knownBase64 = null
    try {
      return known ?? buffer.toString('base64')
    } finally {
      buffer.fill(0)
    }
  }

  dispose(): void {
    const buffer = this.#buffer
    this.#buffer = null
    this.#knownBase64 = null
    buffer?.fill(0)
  }

  toJSON(): never {
    throw new Error('provider_image_sidecar_not_serializable')
  }
}

/**
 * Transfers ownership of `buffer` to a one-shot Host-only sidecar. The caller
 * must not retain or reuse it; takeBase64/dispose zeroes the same allocation.
 */
export function createProviderImageSidecar(
  buffer: Buffer,
  preferredDetail?: RuntimePromptImageDetail,
  sourceBase64?: string,
): ProviderImageSidecar {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw new ProviderImageValidationError('provider_image_empty')
  }
  // This sidecar validates format and owns bytes. Upload budgets belong to
  // their admission surface; model-specific limits belong to each Provider.
  const parsed = parseProviderImage(buffer)
  assertProviderImageDimensions(parsed.width, parsed.height)
  const expectedBase64Len = Math.ceil(buffer.byteLength / 3) * 4
  const knownBase64 = sourceBase64 !== undefined
    && sourceBase64.length === expectedBase64Len
    && isCanonicalRuntimeImageBase64(sourceBase64)
    ? sourceBase64
    : undefined
  return new HostProviderImageSidecar(
    buffer,
    parsed.mediaType,
    parsed.width,
    parsed.height,
    preferredDetail,
    parsed.payloadLength,
    knownBase64,
  )
}

/**
 * view_image admission: verify pixels before handing off the original bytes,
 * as Codex's view_image does. Structural and dimension checks remain authoritative.
 * Like image::load_from_memory, animated inputs validate their first image;
 * their animation, metadata and encoded bytes are retained unchanged.
 */
export async function createDecodedProviderImageSidecar(
  buffer: Buffer,
  preferredDetail?: RuntimePromptImageDetail,
): Promise<ProviderImageSidecar> {
  const sidecar = createProviderImageSidecar(buffer, preferredDetail)
  try {
    const end = sidecar instanceof HostProviderImageSidecar ? sidecar.payloadLength : undefined
    await verifyProviderPixels(buffer, end)
    return sidecar
  } catch (error) {
    sidecar.dispose()
    throw error
  }
}

async function verifyProviderPixels(buffer: Buffer, end?: number, signal?: AbortSignal): Promise<void> {
  try {
    // Decode a 1x1 downsample, requiring a clean decode for an extracted stream.
    await verifyImagePixelsDecodable(buffer.subarray(0, end), signal, end !== undefined)
  } catch (error) {
    if (error instanceof SharpOperationFailedError) throw new ProviderImageValidationError('provider_image_decode_failed')
    throw error
  }
}

// Reopened Core rows may have new object identities. Keep only structural facts, never their bytes.
type ImageFacts = Readonly<ParsedProviderImage & { byteLength: number; trailerVerified?: boolean }>
const inspectedDigests = new BoundedLruMap<string, ImageFacts>(1024)
export function rememberInspectedImage(digest: string, sidecar: ProviderImageSidecar): void {
  if (sidecar instanceof HostProviderImageSidecar) inspectedDigests.set(digest, {
    mediaType: sidecar.mediaType, width: sidecar.width, height: sidecar.height, byteLength: sidecar.byteLength,
    payloadLength: sidecar.payloadLength, trailerVerified: inspectedDigests.peek(digest)?.trailerVerified,
  })
}

/** Callers establish canonical base64 before looking up the content digest. */
export function inspectProviderImageData(data: string, verifiedDigest?: string): ImageFacts & { digest: string } {
  if (verifiedDigest) {
    const prior = inspectedDigests.get(verifiedDigest)
    if (prior) return { ...prior, digest: verifiedDigest }
  }
  const bytes = Buffer.from(data, 'base64')
  try {
    const digest = verifiedDigest ?? createHash('sha256').update(bytes).digest('hex')
    const prior = inspectedDigests.get(digest)
    if (prior) return { ...prior, digest }
    const parsed = parseProviderImage(bytes)
    assertProviderImageDimensions(parsed.width, parsed.height)
    const facts = { ...parsed, byteLength: bytes.byteLength }
    inspectedDigests.set(digest, facts)
    return { digest, ...facts }
  } finally {
    bytes.fill(0)
  }
}

/** Only anomalous files need decoder admission. Cache success by source bytes. */
export async function verifyProviderImageTrailer(
  data: string, facts: ImageFacts & { digest: string }, signal?: AbortSignal,
): Promise<void> {
  if (facts.payloadLength === undefined || facts.trailerVerified) return
  const bytes = Buffer.from(data, 'base64')
  try {
    await verifyProviderPixels(bytes, facts.payloadLength, signal)
    const { digest, ...shape } = facts
    inspectedDigests.set(digest, { ...shape, trailerVerified: true })
  } finally {
    bytes.fill(0)
  }
}

const verifiedSidecarImages = new WeakSet<object>()
export function isVerifiedSidecarImage(value: unknown): value is RuntimePromptImage {
  return value !== null && typeof value === 'object' && verifiedSidecarImages.has(value)
}

export function takeProviderImageSidecarRuntimePromptImage(
  sidecar: ProviderImageSidecar,
  detail: RuntimePromptImageDetail = sidecar.preferredDetail ?? 'auto',
): RuntimePromptImage | null {
  const digest = sidecar instanceof HostProviderImageSidecar ? sidecar.digest() : undefined
  const data = sidecar.takeBase64()
  if (!data) return null
  const image = Object.freeze({
    type: 'image' as const, mediaType: sidecar.mediaType, data, detail,
    sha256: `sha256:${digest ?? createHash('sha256').update(data, 'base64').digest('hex')}`,
    width: sidecar.width, height: sidecar.height,
  })
  if (digest) { rememberInspectedImage(digest, sidecar); verifiedSidecarImages.add(image) }
  return image
}

const inspectedParts = new WeakMap<HarnessImagePart, RuntimePromptImage>()
export function readInspectedImage(part: HarnessImagePart): RuntimePromptImage | undefined {
  const prior = inspectedParts.get(part)
  if (prior) return prior
  const digest = verifiedImageDigest(part)
  const shape = digest && inspectedDigests.get(digest)
  if (!shape || part.source.type !== 'base64' || part.source.mediaType !== shape.mediaType
      || (part.name !== undefined && (!part.name || part.name.trim() !== part.name))
      || (part.width !== undefined || part.height !== undefined) && (part.width !== shape.width || part.height !== shape.height)) return undefined
  return Object.freeze({ type: 'image', data: part.source.data, mediaType: shape.mediaType,
    width: shape.width, height: shape.height, detail: part.detail ?? 'auto', sha256: `sha256:${digest}`,
    ...(part.name ? { name: part.name } : {}) })
}

export function projectRuntimeImagePart(image: RuntimePromptImage): HarnessImagePart {
  const [part] = decodeHarnessContent([{
    type: 'image', source: { type: 'base64', mediaType: image.mediaType, data: image.data },
    detail: image.detail, ...(image.name ? { name: image.name } : {}),
    ...(image.width === undefined ? {} : { width: image.width, height: image.height }),
  }])
  if (part?.type !== 'image') throw new TypeError('invalid_runtime_image_part')
  if (isVerifiedSidecarImage(image) && image.sha256) {
    rememberVerifiedImageDigest(part, image.sha256.slice(7))
    inspectedParts.set(part, image)
  }
  return part
}

/** Inspect existing bytes without transferring ownership to the vision sidecar. */
export function generatedImageDimensions(buffer: Buffer) {
  try {
    const { width, height } = parseProviderImage(buffer)
    return { width, height }
  } catch { return {} }
}

function parseProviderImage(buffer: Buffer): ParsedProviderImage {
  if (hasPrefix(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return parsePng(buffer)
  }
  if (hasPrefix(buffer, [0xff, 0xd8])) {
    return parseJpeg(buffer)
  }
  const header = buffer.subarray(0, 6).toString('ascii')
  if (header === 'GIF87a' || header === 'GIF89a') {
    return parseGif(buffer)
  }
  if (
    buffer.byteLength >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return parseWebp(buffer)
  }
  throw new ProviderImageValidationError('provider_image_format_unsupported')
}

function parsePng(buffer: Buffer): ParsedProviderImage {
  if (buffer.byteLength < 33) {
    throw new ProviderImageValidationError('provider_image_truncated')
  }
  let offset = 8
  let width = 0
  let height = 0
  let sawHeader = false
  let sawImageData = false
  while (offset + 12 <= buffer.byteLength) {
    const chunkLength = buffer.readUInt32BE(offset)
    const chunkType = buffer.subarray(offset + 4, offset + 8).toString('latin1')
    const chunkEnd = offset + 12 + chunkLength
    if (chunkEnd > buffer.byteLength) {
      throw new ProviderImageValidationError('provider_image_truncated')
    }
    if (!sawHeader && chunkType !== 'IHDR') {
      throw new ProviderImageValidationError('provider_image_format_unsupported')
    }
    if (chunkType === 'IHDR') {
      if (sawHeader || chunkLength !== 13) {
        throw new ProviderImageValidationError('provider_image_format_unsupported')
      }
      width = buffer.readUInt32BE(offset + 8)
      height = buffer.readUInt32BE(offset + 12)
      sawHeader = true
    } else if (chunkType === 'IDAT') {
      sawImageData = true
    } else if (chunkType === 'IEND') {
      // A decoder may stop at the last pixel and never check IEND's CRC.
      // Only extract a prefix when the complete, fixed end chunk is present.
      if (chunkLength !== 0 || (chunkEnd < buffer.length && buffer.readUInt32BE(offset + 8) !== 0xae426082)) {
        throw new ProviderImageValidationError('provider_image_format_unsupported')
      }
      if (!sawImageData) throw new ProviderImageValidationError('provider_image_truncated')
      return { mediaType: 'image/png', width, height, payloadLength: chunkEnd < buffer.length ? chunkEnd : undefined }
    }
    offset = chunkEnd
  }
  throw new ProviderImageValidationError('provider_image_truncated')
}

function parseGif(buffer: Buffer): ParsedProviderImage {
  if (buffer.byteLength < 14 || buffer[buffer.byteLength - 1] !== 0x3b) {
    throw new ProviderImageValidationError('provider_image_truncated')
  }
  return {
    mediaType: 'image/gif',
    width: buffer.readUInt16LE(6),
    height: buffer.readUInt16LE(8),
  }
}

function parseJpeg(buffer: Buffer): ParsedProviderImage {
  if (buffer.byteLength < 12) throw new ProviderImageValidationError('provider_image_truncated')
  let offset = 2
  let width = 0
  let height = 0
  let inScan = false
  let sawScan = false
  while (offset < buffer.byteLength) {
    // APP/EXIF segments may contain embedded JPEGs. Only search for markers
    // inside entropy-coded scans, where FF00 and restart markers are data.
    if (inScan) {
      offset = buffer.indexOf(0xff, offset)
      if (offset < 0) break
    }
    if (buffer[offset] !== 0xff) {
      throw new ProviderImageValidationError('provider_image_format_unsupported')
    }
    while (offset < buffer.byteLength && buffer[offset] === 0xff) offset += 1
    if (offset >= buffer.byteLength) {
      throw new ProviderImageValidationError('provider_image_truncated')
    }
    const marker = buffer[offset]
    offset += 1
    if (inScan && (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7))) continue
    if (marker === 0xd9) {
      if (!width || !height) throw new ProviderImageValidationError('provider_image_format_unsupported')
      if (!sawScan) throw new ProviderImageValidationError('provider_image_decode_failed')
      return { mediaType: 'image/jpeg', width, height, payloadLength: offset < buffer.length ? offset : undefined }
    }
    if (marker === 0x01) continue
    inScan = marker === 0xda
    sawScan ||= inScan
    if (offset + 2 > buffer.byteLength) {
      throw new ProviderImageValidationError('provider_image_truncated')
    }
    const segmentLength = buffer.readUInt16BE(offset)
    if (segmentLength < 2 || offset + segmentLength > buffer.byteLength) {
      throw new ProviderImageValidationError('provider_image_truncated')
    }
    if (isJpegStartOfFrame(marker)) {
      if (segmentLength < 8) {
        throw new ProviderImageValidationError('provider_image_truncated')
      }
      height = buffer.readUInt16BE(offset + 3)
      width = buffer.readUInt16BE(offset + 5)
    }
    offset += segmentLength
  }
  throw new ProviderImageValidationError('provider_image_truncated')
}

function parseWebp(buffer: Buffer): ParsedProviderImage {
  if (buffer.byteLength < 20 || buffer.readUInt32LE(4) + 8 !== buffer.byteLength) {
    throw new ProviderImageValidationError('provider_image_truncated')
  }
  let offset = 12
  while (offset + 8 <= buffer.byteLength) {
    const chunkType = buffer.subarray(offset, offset + 4).toString('ascii')
    const chunkLength = buffer.readUInt32LE(offset + 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + chunkLength
    if (dataEnd > buffer.byteLength) {
      throw new ProviderImageValidationError('provider_image_truncated')
    }
    if (chunkType === 'VP8X' && chunkLength >= 10) {
      return {
        mediaType: 'image/webp',
        width: readUInt24LE(buffer, dataStart + 4) + 1,
        height: readUInt24LE(buffer, dataStart + 7) + 1,
      }
    }
    if (
      chunkType === 'VP8 '
      && chunkLength >= 10
      && hasPrefixAt(buffer, dataStart + 3, [0x9d, 0x01, 0x2a])
    ) {
      return {
        mediaType: 'image/webp',
        width: buffer.readUInt16LE(dataStart + 6) & 0x3fff,
        height: buffer.readUInt16LE(dataStart + 8) & 0x3fff,
      }
    }
    if (chunkType === 'VP8L' && chunkLength >= 5 && buffer[dataStart] === 0x2f) {
      const bits = buffer.readUInt32LE(dataStart + 1)
      return {
        mediaType: 'image/webp',
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      }
    }
    offset = dataEnd + (chunkLength % 2)
  }
  throw new ProviderImageValidationError('provider_image_format_unsupported')
}

function assertProviderImageDimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new ProviderImageValidationError('provider_image_dimensions_invalid')
  }
}

function isJpegStartOfFrame(marker: number): boolean {
  return (
    marker >= 0xc0
    && marker <= 0xcf
    && marker !== 0xc4
    && marker !== 0xc8
    && marker !== 0xcc
  )
}

function hasPrefix(buffer: Buffer, bytes: readonly number[]): boolean {
  return hasPrefixAt(buffer, 0, bytes)
}

function hasPrefixAt(buffer: Buffer, offset: number, bytes: readonly number[]): boolean {
  if (offset < 0 || offset + bytes.length > buffer.byteLength) return false
  return bytes.every((value, index) => buffer[offset + index] === value)
}

function readUInt24LE(buffer: Buffer, offset: number): number {
  return buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16)
}
