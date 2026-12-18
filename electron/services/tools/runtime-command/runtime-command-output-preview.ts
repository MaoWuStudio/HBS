// SPDX-License-Identifier: MPL-2.0
import {
  RUNTIME_COMMAND_DEFAULT_MAX_OUTPUT_PREVIEW_BYTES,
  RUNTIME_COMMAND_MAX_OUTPUT_PREVIEW_BYTES,
} from '@shared/commands/runtimeCommandLimits'
import {
  RuntimeCommandTerminalTextSanitizer,
  sanitizeRuntimeCommandTerminalText,
} from '@shared/commands/runtimeCommandTerminalText'

export type RuntimeCommandPreviewRetention = 'prefix' | 'suffix'

export interface RuntimeCommandOutputPreviewProjection {
  maxOutputPreviewBytes: number
  outputPreviewBytes: number
  outputPreviewTruncated: boolean
  stdoutPreview?: string
  stderrPreview?: string
  outputTailPreview?: string
  stdoutPreviewTruncated?: boolean
  stderrPreviewTruncated?: boolean
  outputTailPreviewTruncated?: boolean
}

interface RuntimeCommandPreviewChunk {
  text: string
  bytes: number
  /** UTF-16 offset already consumed from a suffix-retained head chunk. */
  start: number
}

const PREVIEW_CHUNK_COALESCE_BYTES = 4 * 1024
const PREVIEW_HEAD_COMPACT_THRESHOLD = 256
const PREVIEW_PARTIAL_CHUNK_REBASE_UTF16_UNITS = 4 * 1024

export function runtimeCommandUtf8ByteLength(value: string): number {
  let bytes = 0
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index)!
    bytes += runtimeCommandUtf8CodePointByteLength(codePoint)
    index += codePoint > 0xffff ? 2 : 1
  }
  return bytes
}

function runtimeCommandUtf8CodePointByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint <= 0xffff) return 3
  return 4
}

function detachRuntimeCommandUtf8Text(value: string): string {
  const codePoints: string[] = []
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index)!
    codePoints.push(String.fromCodePoint(
      codePoint >= 0xd800 && codePoint <= 0xdfff ? 0xfffd : codePoint,
    ))
    index += codePoint > 0xffff ? 2 : 1
  }
  return codePoints.join('')
}

/**
 * Bounded UTF-8 accumulator used only for UI/model projections. It never
 * controls execution or the complete Host-owned evidence stream.
 */
export class RuntimeCommandUtf8PreviewBuffer {
  readonly maxBytes: number
  readonly retention: RuntimeCommandPreviewRetention

  private readonly chunks: RuntimeCommandPreviewChunk[] = []
  private headIndex = 0
  private retainedBytesValue = 0
  private truncatedValue = false
  private cachedText: string | undefined = ''
  private readonly terminalTextSanitizer = new RuntimeCommandTerminalTextSanitizer()

  constructor(
    maxBytes: number,
    retention: RuntimeCommandPreviewRetention,
  ) {
    this.maxBytes = normalizeRuntimeCommandPreviewBudget(maxBytes)
    this.retention = retention
  }

  append(value: string): void {
    if (!value) return
    if (this.retention === 'prefix' && this.truncatedValue) return
    value = this.terminalTextSanitizer.append(value)
    if (!value) return
    this.cachedText = undefined
    const bytes = runtimeCommandUtf8ByteLength(value)
    if (this.retention === 'prefix') {
      this.appendPrefix(value, bytes)
      return
    }
    this.appendSuffix(value, bytes)
  }

  text(): string {
    if (this.cachedText !== undefined) return this.cachedText
    let value = ''
    for (let index = this.headIndex; index < this.chunks.length; index += 1) {
      const chunk = this.chunks[index]!
      value += chunk.start === 0 ? chunk.text : chunk.text.slice(chunk.start)
    }
    this.cachedText = value
    return value
  }

  retainedBytes(): number {
    return this.retainedBytesValue
  }

  truncated(): boolean {
    return this.truncatedValue
  }

  /** Bounded-storage diagnostic used by high-chunk-count regressions. */
  retainedChunkCount(): number {
    return this.chunks.length - this.headIndex
  }

  /** Actual UTF-16 storage still reachable from the chunk array. */
  retainedStorageUtf16Units(): number {
    let units = 0
    for (const chunk of this.chunks) units += chunk.text.length
    return units
  }

  private appendPrefix(value: string, bytes: number): void {
    if (this.truncatedValue) return
    const remaining = this.maxBytes - this.retainedBytesValue
    if (bytes <= remaining) {
      this.pushCoalesced(value, bytes)
      this.retainedBytesValue += bytes
      return
    }
    const prefix = takeRuntimeCommandUtf8Prefix(value, remaining)
    if (prefix.text) {
      this.pushCoalesced(prefix.text, prefix.bytes)
      this.retainedBytesValue += prefix.bytes
    }
    this.truncatedValue = true
  }

  private appendSuffix(value: string, bytes: number): void {
    this.pushCoalesced(value, bytes)
    this.retainedBytesValue += bytes
    if (this.retainedBytesValue <= this.maxBytes) return
    this.truncatedValue = true

    while (this.headIndex < this.chunks.length && this.retainedBytesValue > this.maxBytes) {
      const first = this.chunks[this.headIndex]!
      const overflow = this.retainedBytesValue - this.maxBytes
      if (first.bytes <= overflow) {
        this.headIndex += 1
        this.retainedBytesValue -= first.bytes
        continue
      }
      // Advance through only the newly discarded code points. Keeping a
      // cursor avoids rebuilding/scanning a 4 KiB head chunk for every
      // one-byte process event once the suffix buffer is full.
      let removedBytes = 0
      let start = first.start
      while (start < first.text.length && removedBytes < overflow) {
        const codePoint = first.text.codePointAt(start)!
        removedBytes += runtimeCommandUtf8CodePointByteLength(codePoint)
        start += codePoint > 0xffff ? 2 : 1
      }
      first.start = start
      first.bytes -= removedBytes
      this.retainedBytesValue -= removedBytes
      this.rebasePartiallyConsumedChunk(first)
    }
    this.compactConsumedHead()
  }

  private pushCoalesced(text: string, bytes: number): void {
    const lastIndex = this.chunks.length - 1
    const last = lastIndex >= this.headIndex ? this.chunks[lastIndex] : undefined
    if (last && last.start === 0 && last.bytes + bytes <= PREVIEW_CHUNK_COALESCE_BYTES) {
      this.chunks[lastIndex] = {
        text: last.text + text,
        bytes: last.bytes + bytes,
        start: 0,
      }
      return
    }
    this.chunks.push({ text, bytes, start: 0 })
  }

  private compactConsumedHead(): void {
    if (
      this.headIndex < PREVIEW_HEAD_COMPACT_THRESHOLD
      || this.headIndex * 2 < this.chunks.length
    ) return
    this.chunks.splice(0, this.headIndex)
    this.headIndex = 0
  }

  private rebasePartiallyConsumedChunk(chunk: RuntimeCommandPreviewChunk): void {
    if (
      chunk.start < PREVIEW_PARTIAL_CHUNK_REBASE_UTF16_UNITS
      && chunk.start * 2 < chunk.text.length
    ) return
    // V8 may represent slice() as a view over its parent. The bounded
    // encode/decode copy deliberately detaches the retained preview from a
    // potentially very large process-output chunk whose prefix was dropped.
    const retained = chunk.text.slice(chunk.start)
    chunk.text = detachRuntimeCommandUtf8Text(retained)
    chunk.start = 0
  }
}

/**
 * Applies one shared Host-bound budget to stdout, stderr and merged tail.
 * Active fields receive a fair share; unused bytes flow to later fields. The
 * merged tail is processed last and retains its suffix.
 */
export function projectRuntimeCommandOutputPreview(input: {
  maxOutputPreviewBytes: number
  stdout?: string
  stderr?: string
  outputTail?: string
  stdoutSourceTruncated?: boolean
  stderrSourceTruncated?: boolean
  outputTailSourceTruncated?: boolean
}): RuntimeCommandOutputPreviewProjection {
  const maxOutputPreviewBytes = normalizeRuntimeCommandPreviewBudget(input.maxOutputPreviewBytes)
  const fields = [
    {
      source: typeof input.stdout === 'string'
        ? sanitizeRuntimeCommandTerminalText(input.stdout)
        : undefined,
      sourceTruncated: input.stdoutSourceTruncated === true,
      retention: 'prefix' as const,
      valueKey: 'stdoutPreview' as const,
      truncatedKey: 'stdoutPreviewTruncated' as const,
    },
    {
      source: typeof input.stderr === 'string'
        ? sanitizeRuntimeCommandTerminalText(input.stderr)
        : undefined,
      sourceTruncated: input.stderrSourceTruncated === true,
      retention: 'prefix' as const,
      valueKey: 'stderrPreview' as const,
      truncatedKey: 'stderrPreviewTruncated' as const,
    },
    {
      source: typeof input.outputTail === 'string'
        ? sanitizeRuntimeCommandTerminalText(input.outputTail)
        : undefined,
      sourceTruncated: input.outputTailSourceTruncated === true,
      retention: 'suffix' as const,
      valueKey: 'outputTailPreview' as const,
      truncatedKey: 'outputTailPreviewTruncated' as const,
    },
  ].filter((field) => (
    typeof field.source === 'string'
    && (field.source.length > 0 || field.sourceTruncated)
  ))

  const projection: RuntimeCommandOutputPreviewProjection = {
    maxOutputPreviewBytes,
    outputPreviewBytes: 0,
    outputPreviewTruncated: false,
  }
  let remainingBytes = maxOutputPreviewBytes
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!
    const remainingFields = fields.length - index
    const allocation = Math.floor(remainingBytes / remainingFields)
    const source = field.source!
    const retained = field.retention === 'prefix'
      ? takeRuntimeCommandUtf8Prefix(source, allocation)
      : takeRuntimeCommandUtf8Suffix(source, allocation)
    const fieldTruncated = field.sourceTruncated || retained.truncated
    if (retained.text) {
      projection[field.valueKey] = retained.text
    }
    if (fieldTruncated) {
      projection[field.truncatedKey] = true
      projection.outputPreviewTruncated = true
    }
    projection.outputPreviewBytes += retained.bytes
    remainingBytes -= retained.bytes
  }
  return projection
}

export function normalizeRuntimeCommandPreviewBudget(value: number | undefined): number {
  if (!Number.isFinite(value)) return RUNTIME_COMMAND_DEFAULT_MAX_OUTPUT_PREVIEW_BYTES
  return Math.max(1, Math.min(RUNTIME_COMMAND_MAX_OUTPUT_PREVIEW_BYTES, Math.trunc(value!)))
}

function takeRuntimeCommandUtf8Prefix(value: string, maxBytes: number) {
  if (maxBytes <= 0) {
    return { text: '', bytes: 0, truncated: value.length > 0 }
  }
  const totalBytes = runtimeCommandUtf8ByteLength(value)
  if (totalBytes <= maxBytes) {
    return { text: value, bytes: totalBytes, truncated: false }
  }
  let bytes = 0
  let end = 0
  while (end < value.length) {
    const codePoint = value.codePointAt(end)!
    const codePointBytes = runtimeCommandUtf8CodePointByteLength(codePoint)
    if (bytes + codePointBytes > maxBytes) break
    bytes += codePointBytes
    end += codePoint > 0xffff ? 2 : 1
  }
  return { text: value.slice(0, end), bytes, truncated: true }
}

function takeRuntimeCommandUtf8Suffix(value: string, maxBytes: number) {
  if (maxBytes <= 0) {
    return { text: '', bytes: 0, truncated: value.length > 0 }
  }
  const totalBytes = runtimeCommandUtf8ByteLength(value)
  if (totalBytes <= maxBytes) {
    return { text: value, bytes: totalBytes, truncated: false }
  }
  let bytes = 0
  let start = value.length
  while (start > 0) {
    let codePointStart = start - 1
    const unit = value.charCodeAt(codePointStart)
    if (
      unit >= 0xdc00
      && unit <= 0xdfff
      && codePointStart > 0
      && value.charCodeAt(codePointStart - 1) >= 0xd800
      && value.charCodeAt(codePointStart - 1) <= 0xdbff
    ) {
      codePointStart -= 1
    }
    const codePointBytes = runtimeCommandUtf8CodePointByteLength(value.codePointAt(codePointStart)!)
    if (bytes + codePointBytes > maxBytes) break
    start = codePointStart
    bytes += codePointBytes
  }
  return { text: value.slice(start), bytes, truncated: true }
}
