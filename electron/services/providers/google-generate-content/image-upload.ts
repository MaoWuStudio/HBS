// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { HarnessContentPart, HarnessImagePart } from '@hongbaoshu/harness-core'
import { isRuntimePromptImageMediaType, runtimePromptImageBase64ByteLength } from '@shared/runtime/context/runtimePromptImage'
import { verifiedImageDigest, rememberVerifiedImageDigest } from '../assets/verified-image-digest'
import type { ProviderConfig } from '../../ai/types'
import type { ProviderResponseRecordingContext } from '../diagnostics/provider-response-recording'
import { peekGeminiUploadedFileCache, type GeminiGenerateContentRequest, type GeminiPart, type GoogleGenerateContentTransport } from './wire-client'

export interface MediaOptions {
  readonly config: Readonly<ProviderConfig>
  readonly transport: GoogleGenerateContentTransport
  readonly recording?: ProviderResponseRecordingContext
  readonly signal: AbortSignal
  readonly cachedUris?: Set<string>
  readonly forceUploadDigests?: Set<string>
}

export type GoogleBase64Image = HarnessImagePart & { source: Extract<HarnessImagePart['source'], { type: 'base64' }> }
export const GOOGLE_SINGLE_IMAGE_UPLOAD_BYTES = 256 * 1024
export const googleWireImageSources = new WeakMap<GeminiPart, GoogleBase64Image>()

export function isGoogleBase64Image(part: HarnessContentPart): part is GoogleBase64Image {
  return part.type === 'image' && part.source.type === 'base64' && isRuntimePromptImageMediaType(part.source.mediaType)
}

export function googleImageBytes(part: GoogleBase64Image): number {
  const { data } = part.source
  if (verifiedImageDigest(part)) return (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
  const size = runtimePromptImageBase64ByteLength(data)
  if (size === null) throw new TypeError('Google image bytes are not valid base64 image data.')
  return size
}

export function googleImageDigest(part: GoogleBase64Image): string {
  const verified = verifiedImageDigest(part)
  if (verified) return verified
  const sha256 = createHash('sha256').update(part.source.data, 'base64').digest('hex')
  rememberVerifiedImageDigest(part, sha256)
  return sha256
}

interface GoogleImageFile { fileUri: string; mimeType: string }

export interface GoogleInlineImageOccurrenceRecord {
  readonly sha256: string
  readonly sourceMimeType: string
  readonly inline: boolean
}

/** Occurrences are in transmission order. Upload jobs can share bytes without changing earlier inline occurrences. */
export async function resolveGoogleImages(
  images: readonly GoogleBase64Image[],
  options: MediaOptions,
  batchThreshold: number,
  lockedInlineIndexes?: ReadonlySet<number>,
  preferInlineIndexes?: ReadonlySet<number>,
) {
  const files: (GoogleImageFile | undefined)[] = []
  if (!images.length) return files
  const origin = new URL(options.transport.endpoint.canonicalEndpoint).origin
  const jobs = new Map<string, { sha256: string; source: GoogleBase64Image['source']; indexes: number[] }>()
  const schedule = (index: number, sha256: string) => {
    const source = images[index]!.source
    const key = sha256 + ':' + source.mediaType
    const job = jobs.get(key)
    if (job) job.indexes.push(index)
    else jobs.set(key, { sha256, source, indexes: [index] })
  }
  const inline: { index: number; size: number; sha256: string }[] = []
  let inlineBytes = 0
  for (const [index, part] of images.entries()) {
    options.signal.throwIfAborted()
    const { mediaType } = part.source
    const size = googleImageBytes(part)
    const sha256 = googleImageDigest(part)
    const key = sha256 + ':' + mediaType
    const lockedInline = lockedInlineIndexes?.has(index) === true
    const cached = lockedInline
      ? undefined
      : peekGeminiUploadedFileCache(origin, options.config.authToken || options.config.apiKey, sha256, mediaType)
    if (cached) {
      options.cachedUris?.add(cached.fileUri)
      options.forceUploadDigests?.add(key)
      files[index] = { fileUri: cached.fileUri, mimeType: cached.mimeType }
    } else if (!lockedInline && ((size > GOOGLE_SINGLE_IMAGE_UPLOAD_BYTES && !preferInlineIndexes?.has(index))
      || options.forceUploadDigests?.has(key))) {
      schedule(index, sha256)
    } else {
      inlineBytes += size
      inline.push({ index, size, sha256 })
    }
  }
  for (let i = inline.length - 1; inlineBytes > batchThreshold && i >= 0; i--) {
    const { index, size, sha256 } = inline[i]!
    schedule(index, sha256)
    inlineBytes -= size
  }

  const pending = jobs.values()
  const stop = new AbortController()
  const signal = AbortSignal.any([options.signal, stop.signal])
  const worker = async () => {
    for (const { sha256, source, indexes } of pending) {
      signal.throwIfAborted()
      const file = await options.transport.uploadFile({
        bytes: Buffer.from(source.data, 'base64'), mimeType: source.mediaType, sha256,
      }, { signal, recording: options.recording })
      for (const index of indexes) files[index] = file
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(4, jobs.size) }, worker))
  } finally {
    stop.abort()
  }
  return files
}

export async function prepareGoogleGenerateContentImages(
  wire: GeminiGenerateContentRequest,
  options: MediaOptions,
  batchThreshold: number,
  priorOccurrences?: ReadonlyMap<string, GoogleInlineImageOccurrenceRecord>,
  onOccurrencesResolved?: (occurrences: Map<string, GoogleInlineImageOccurrenceRecord>) => void,
) {
  const images: Array<{ key: string; contentIndex: number; part: GeminiPart; source: GoogleBase64Image }> = []
  wire.contents.forEach((entry, contentIndex) => {
    entry.parts.forEach((outerPart, partIndex) => {
      const innerParts = outerPart.functionResponse?.parts ?? [outerPart]
      innerParts.forEach((part, subIndex) => {
        const source = googleWireImageSources.get(part)
        if (source) {
          images.push({ key: `${contentIndex}:${partIndex}:${subIndex}`, contentIndex, part, source })
        }
      })
    })
  })
  if (!images.length) return wire
  const lockedInlineIndexes = new Set<number>()
  const lastContentIndex = wire.contents.length - 1
  if (priorOccurrences && lastContentIndex > 0) {
    images.forEach(({ key, contentIndex, source }, index) => {
      if (contentIndex >= lastContentIndex) return
      const prior = priorOccurrences.get(key)
      if (prior?.inline && prior.sourceMimeType === source.source.mediaType && googleImageDigest(source) === prior.sha256) {
        lockedInlineIndexes.add(index)
      }
    })
  }
  const files = await resolveGoogleImages(
    images.map(image => image.source),
    options,
    batchThreshold,
    lockedInlineIndexes.size > 0 ? lockedInlineIndexes : undefined,
  )
  if (onOccurrencesResolved) {
    const resolved = new Map<string, GoogleInlineImageOccurrenceRecord>()
    images.forEach(({ key, source }, index) => {
      resolved.set(key, {
        sha256: googleImageDigest(source),
        sourceMimeType: source.source.mediaType,
        inline: !files[index],
      })
    })
    onOccurrencesResolved(resolved)
  }
  if (!files.length) return wire
  const replacements = new Map<GeminiPart, GeminiPart>()
  files.forEach((file, i) => {
    if (!file) return
    const { inlineData: _inline, ...rest } = images[i]!.part
    replacements.set(images[i]!.part, { fileData: file, ...rest })
  })
  const replace = (part: GeminiPart) => replacements.get(part) ?? part
  const replacePart = (part: GeminiPart) => {
    const response = part.functionResponse
    if (!response?.parts) return replace(part)
    return { ...part, functionResponse: { ...response, parts: response.parts.map(replace) } }
  }
  return { ...wire, contents: wire.contents.map(entry => ({ ...entry, parts: entry.parts.map(replacePart) })) }
}
