// SPDX-License-Identifier: MPL-2.0
import type { HarnessImagePart } from '@hongbaoshu/harness-core'
import { isCanonicalRuntimeImageBase64, isRuntimePromptImageMediaType } from '@shared/runtime/context/runtimePromptImage'
import {
  createProviderImageSidecar,
  inspectProviderImageData,
  verifyProviderImageTrailer,
} from './provider-image-sidecar'
import { rememberVerifiedImageDigest, verifiedImageDigest } from './verified-image-digest'
import { readImageSharpMetadata, transformImageWithSharp } from './sharp-runtime'

/** Static browsing-copy constraints and any stricter image or request limits for this endpoint. */
export interface ProviderImageLimits {
  readonly maxBytes?: number
  readonly maxBase64Bytes?: number
  readonly maxWidth?: number
  readonly maxHeight?: number
  readonly maxPatches?: number
  readonly patchSize?: number
  readonly resizeOriginal?: boolean
  readonly mediaTypes?: readonly string[]
}

export interface PreparedProviderImage {
  readonly image: Readonly<HarnessImagePart>
  readonly changed: boolean
  readonly originalWidth?: number
  readonly originalHeight?: number
  readonly originalBytes?: number
  readonly sentBytes?: number
}

/** An advisory compatibility target must not turn an otherwise valid original into a local refusal. */
export class ProviderImagePreparationUnavailable extends Error {}

/** Strip bytes beyond the structural image end on the send copy only. This
 * preserves all encoded pixels, EXIF and the original attachment identity. */
export async function normalizeProviderImageTrailer(
  part: HarnessImagePart, signal: AbortSignal,
): Promise<HarnessImagePart> {
  signal.throwIfAborted()
  const { source } = part
  if (source.type !== 'base64' || (source.mediaType !== 'image/jpeg' && source.mediaType !== 'image/png')) return part
  const digest = verifiedImageDigest(part)
  if (!digest && !isCanonicalRuntimeImageBase64(source.data)) throw new TypeError('Image input is not canonical base64.')
  const facts = inspectProviderImageData(source.data, digest)
  if (facts.mediaType !== source.mediaType
      || (part.width !== undefined && facts.width !== part.width)
      || (part.height !== undefined && facts.height !== part.height)) {
    throw new TypeError('Image identity does not match its original bytes.')
  }
  if (!digest) rememberVerifiedImageDigest(part, facts.digest)
  if (facts.payloadLength === undefined) return part
  await verifyProviderImageTrailer(source.data, facts, signal)
  signal.throwIfAborted()
  const bytes = Buffer.from(source.data, 'base64')
  try {
    const copy = Object.freeze({
      ...part, width: facts.width, height: facts.height,
      source: Object.freeze({ ...source, data: bytes.toString('base64', 0, facts.payloadLength) }),
    })
    const sent = inspectProviderImageData(copy.source.data)
    rememberVerifiedImageDigest(copy, sent.digest)
    return copy
  } finally {
    bytes.fill(0)
  }
}

function bytesFit(bytes: number, limits: Readonly<ProviderImageLimits>): boolean {
  return (limits.maxBytes === undefined || bytes <= limits.maxBytes)
    && (limits.maxBase64Bytes === undefined || Math.ceil(bytes / 3) * 4 <= limits.maxBase64Bytes)
}

function dimensionsFit(width: number, height: number, limits: Readonly<ProviderImageLimits>): boolean {
  return (limits.maxWidth === undefined || width <= limits.maxWidth)
    && (limits.maxHeight === undefined || height <= limits.maxHeight)
    && (limits.maxPatches === undefined || limits.patchSize === undefined
      || Math.ceil(width / limits.patchSize) * Math.ceil(height / limits.patchSize) <= limits.maxPatches)
}

/** Creates a disposable send representation; the source part and its bytes remain authoritative. */
export async function prepareProviderImage(
  image: Readonly<HarnessImagePart>,
  limits: Readonly<ProviderImageLimits>,
  signal: AbortSignal,
): Promise<PreparedProviderImage> {
  signal.throwIfAborted()
  if (image.source.type !== 'base64' || !isRuntimePromptImageMediaType(image.source.mediaType)
      || (image.detail === 'original' && !limits.resizeOriginal) || Object.keys(limits).length === 0) {
    return { image, changed: false }
  }
  const bytes = Buffer.from(image.source.data, 'base64')
  let sidecar: ReturnType<typeof createProviderImageSidecar> | undefined
  try {
    if (!bytes.length || bytes.toString('base64') !== image.source.data) throw new TypeError('Image input is not canonical base64.')
    sidecar = createProviderImageSidecar(bytes)
    if (sidecar.mediaType !== image.source.mediaType
        || (image.width !== undefined && image.width !== sidecar.width)
        || (image.height !== undefined && image.height !== sidecar.height)) {
      throw new TypeError('Image identity does not match its original bytes.')
    }
    const formatFits = limits.mediaTypes === undefined || limits.mediaTypes.includes(sidecar.mediaType)
    if (formatFits && bytesFit(bytes.length, limits) && limits.maxWidth === limits.maxHeight
        && dimensionsFit(sidecar.width, sidecar.height, limits)) {
      return { image, changed: false }
    }
    const metadata = await readImageSharpMetadata(bytes, signal)
    const rotated = metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8
    const width = rotated ? sidecar.height : sidecar.width
    const height = rotated ? sidecar.width : sidecar.height
    if (formatFits && bytesFit(bytes.length, limits) && dimensionsFit(width, height, limits)) return { image, changed: false }
    if ((metadata.pages ?? 1) > 1) {
      throw new ProviderImagePreparationUnavailable('Automatic adaptation cannot preserve this animation. The original is retained.')
    }
    const mediaType = formatFits && sidecar.mediaType !== 'image/gif' ? sidecar.mediaType : 'image/png'
    if (limits.mediaTypes !== undefined && !limits.mediaTypes.includes(mediaType)) {
      throw new ProviderImagePreparationUnavailable('No supported send format can preserve this image. The original is retained.')
    }
    const originalLongEdge = Math.max(width, height)
    const dimensions = (edge: number) => ({
      width: Math.max(1, Math.floor(width * edge / originalLongEdge)),
      height: Math.max(1, Math.floor(height * edge / originalLongEdge)),
    })
    const encode = async (edge: number) => {
      const size = dimensions(edge)
      // Keep pixel detail when encoding; resizing, not a hidden JPEG quality search, fits the budget.
      const format = mediaType === 'image/jpeg'
        ? { kind: 'jpeg' as const, quality: 100, chromaSubsampling: '4:4:4' }
        : mediaType === 'image/webp'
          ? { kind: 'webp' as const, lossless: true }
          : { kind: 'png' as const, compressionLevel: 9 }
      const encoded = await transformImageWithSharp({
        buffer: bytes,
        autoOrient: true,
        resize: { ...size, fit: 'inside', withoutEnlargement: true },
        format,
      }, signal)
      return { bytes: encoded, size }
    }
    let upper = originalLongEdge
    let lower = 1
    // Find the largest dimension that satisfies actual pixel/patch constraints.
    while (lower <= upper) {
      const middle = Math.floor((lower + upper) / 2)
      const size = dimensions(middle)
      if (dimensionsFit(size.width, size.height, limits)) lower = middle + 1
      else upper = middle - 1
    }
    if (upper < 1) throw new ProviderImagePreparationUnavailable('The reported image limit cannot hold this image. The original is retained.')
    // Re-encoding first can remove encoded overhead without reducing any pixels.
    let best = await encode(upper)
    if (!bytesFit(best.bytes.length, limits)) {
      let accepted: typeof best | undefined
      lower = 1
      upper -= 1
      while (lower <= upper) {
        signal.throwIfAborted()
        const middle = Math.floor((lower + upper) / 2)
        const candidate = await encode(middle)
        if (bytesFit(candidate.bytes.length, limits)) {
          accepted?.bytes.fill(0)
          accepted = candidate
          lower = middle + 1
        } else {
          candidate.bytes.fill(0)
          upper = middle - 1
        }
      }
      best.bytes.fill(0)
      if (!accepted) throw new ProviderImagePreparationUnavailable('No send copy fits the reported image limit. The original is retained.')
      best = accepted
    }
    signal.throwIfAborted()
    try {
      const output = createProviderImageSidecar(best.bytes)
      try {
        return {
          changed: true, originalWidth: width, originalHeight: height,
          originalBytes: bytes.length, sentBytes: best.bytes.length,
          image: Object.freeze({ ...image, width: output.width, height: output.height,
            source: Object.freeze({ type: 'base64' as const, mediaType: output.mediaType, data: best.bytes.toString('base64') }) }),
        }
      } finally { output.dispose() }
    } finally { best.bytes.fill(0) }
  } finally {
    if (sidecar) sidecar.dispose()
    else bytes.fill(0)
  }
}
