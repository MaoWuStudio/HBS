// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { fstatSync, read, type BigIntStats } from 'node:fs'
import { promisify } from 'node:util'
import { createWorkspaceTextDecoder, createWorkspaceTextEncodingDetector, type WorkspaceTextEncoding } from '../../workspace/files/workspace-text-codec'
import { strictIntegerArg, isRecord } from './structured-tool-arguments'
import { throwIfStructuredTraversalAborted } from './structured-workspace-traversal'

type LineRange = { offset: number; limit: number }
type Columns = { offset: number; limit?: number }
type CollectedLine = { text: string; ending: string }
const readChunk = promisify(read)
const MAX_UTF8_LINE_INDEX_CACHE_ENTRIES = 64
const SETTLED_UTF8_SNAPSHOT_AGE_NS = 250_000_000n
const CHECKPOINT_LINE_MASK = 511

interface Utf8LineCheckpoint {
  readonly line: number
  readonly byteOffset: number
}

interface CachedUtf8LineIndex {
  readonly snapshotKey: string
  readonly totalLines: number
  readonly sourceVersion: string
  readonly bomByteLength: number
  readonly checkpoints: readonly Utf8LineCheckpoint[]
}

const utf8LineIndexCache = new Map<string, CachedUtf8LineIndex>()

function isSettledSingleLinkFile(stats: BigIntStats): boolean {
  if (!stats.isFile() || stats.nlink !== 1n || stats.dev <= 0n || stats.ino <= 0n) return false
  const nowNs = BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1_000_000))
  return nowNs >= stats.mtimeNs + SETTLED_UTF8_SNAPSHOT_AGE_NS
    && nowNs >= stats.ctimeNs + SETTLED_UTF8_SNAPSHOT_AGE_NS
}

function snapshotCacheKey(stats: BigIntStats): string {
  return [
    stats.dev,
    stats.ino,
    stats.nlink,
    stats.size,
    stats.mtimeNs,
    stats.ctimeNs,
    stats.birthtimeNs,
  ].map((value) => value.toString()).join(':')
}

function sameStableSnapshot(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.nlink === right.nlink
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
    && left.birthtimeNs === right.birthtimeNs
}

function rememberUtf8LineIndex(fileKey: string, entry: CachedUtf8LineIndex): void {
  utf8LineIndexCache.delete(fileKey)
  utf8LineIndexCache.set(fileKey, entry)
  while (utf8LineIndexCache.size > MAX_UTF8_LINE_INDEX_CACHE_ENTRIES) {
    const oldest = utf8LineIndexCache.keys().next().value
    if (typeof oldest !== 'string') break
    utf8LineIndexCache.delete(oldest)
  }
}

function findNearestCheckpoint(cached: CachedUtf8LineIndex, targetLine: number): Utf8LineCheckpoint {
  let result: Utf8LineCheckpoint = { line: 1, byteOffset: cached.bomByteLength }
  let low = 0
  let high = cached.checkpoints.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    const candidate = cached.checkpoints[mid]!
    if (candidate.line <= targetLine) {
      result = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return result
}

export function parseWorkspaceReadRanges(input: unknown): LineRange[] {
  if (!Array.isArray(input) || !input.length) throw new TypeError('ranges must be a non-empty array of {offset, limit}')
  return input.map((value, index) => {
    if (!isRecord(value) || Object.keys(value).some(key => value[key] !== undefined && key !== 'offset' && key !== 'limit')) {
      throw new TypeError('Invalid read range at index ' + index)
    }
    const offset = strictIntegerArg(value, 'offset', 1)
    const limit = strictIntegerArg(value, 'limit', 1)
    if (offset === null || limit === null) throw new TypeError('Each read range requires offset and limit')
    return { offset, limit }
  })
}

function mergedIntervals(ranges: readonly LineRange[]) {
  const intervals: { first: number; last: number }[] = []
  for (const { offset, limit } of [...ranges].sort((a, b) => a.offset - b.offset)) {
    const last = Math.min(Number.MAX_SAFE_INTEGER, offset + (limit - 1))
    const previous = intervals.at(-1)
    if (previous && offset - 1 <= previous.last) previous.last = Math.max(previous.last, last)
    else intervals.push({ first: offset, last })
  }
  return intervals
}

/** Keep requested lines once, including partial lines spanning chunks. Unselected long lines do not accumulate. */
function createLineCollector(intervals: ReturnType<typeof mergedIntervals>, initialLine = 1) {
  const lines = new Map<number, CollectedLine>()
  let line = initialLine, interval = 0, hasTail = false
  while (interval < intervals.length && line > intervals[interval]!.last) interval++
  let parts: string[] = []
  const selected = () => interval < intervals.length && line >= intervals[interval]!.first
  function finishLine(ending: string) {
    if (selected()) {
      const raw = parts.join('')
      lines.set(line, raw.endsWith('\r')
        ? { text: raw.slice(0, -1), ending: '\r' + ending }
        : { text: raw, ending })
    }
    line++
    while (interval < intervals.length && line > intervals[interval]!.last) interval++
    if (parts.length) parts = []
    hasTail = false
  }
  function collect(text: string) {
    let from = 0
    while (from < text.length) {
      const newline = text.indexOf('\n', from)
      const end = newline < 0 ? text.length : newline
      if (end > from) {
        hasTail = true
        if (selected()) parts.push(text.slice(from, end))
      }
      if (newline < 0) break
      finishLine('\n')
      from = newline + 1
    }
  }
  return {
    collect,
    isComplete: () => interval >= intervals.length,
    finish() {
      if (hasTail) finishLine('')
      return { lines, totalLines: line - 1 }
    },
  }
}

async function scanDescriptor(fd: number, buffer: Buffer, signal: AbortSignal | undefined, visit: (chunk: Buffer) => void) {
  let position = 0
  for (;;) {
    throwIfStructuredTraversalAborted(signal)
    const { bytesRead } = await readChunk(fd, buffer, 0, buffer.length, position)
    throwIfStructuredTraversalAborted(signal)
    if (bytesRead || position === 0) visit(buffer.subarray(0, bytesRead))
    if (!bytesRead) return
    position += bytesRead
  }
}

function columnWindow(line: string, columns: Columns) {
  const points = Array.from(line)
  const endColumn = Math.min(points.length, columns.offset - 1 + (columns.limit ?? points.length))
  return { text: points.slice(columns.offset - 1, endColumn).join(''), startColumn: columns.offset, endColumn,
    totalColumns: points.length, ...(endColumn < points.length ? { nextColumn: endColumn + 1 } : {}) }
}

function formatLineWindows(
  ranges: readonly LineRange[],
  intervals: ReturnType<typeof mergedIntervals>,
  lines: ReadonlyMap<number, CollectedLine>,
  totalLines: number,
  sourceVersion: string,
  columns?: Columns,
) {
  const windows = ranges.map(({ offset, limit }) => {
    const endLine = Math.max(offset - 1, Math.min(totalLines, offset + (limit - 1)))
    const numbered: string[] = []
    const slice = columns && lines.has(offset) ? columnWindow(lines.get(offset)!.text, columns) : undefined
    let content = ''
    for (let i = offset; i <= endLine; i++) {
      const line = lines.get(i)!
      const entry = i + ': ' + (slice?.text ?? line.text)
      numbered.push(entry)
      content += entry
      if (i < endLine) content += line.ending
    }
    return { lines: numbered, content, startLine: offset, endLine, hasMore: endLine < totalLines || slice?.nextColumn !== undefined,
      ...(endLine < totalLines ? { nextStartLine: endLine + 1 } : {}),
      ...(columns ? { columnWindow: true } : {}),
      ...(slice ? { startColumn: slice.startColumn, endColumn: slice.endColumn, totalColumns: slice.totalColumns, ...(slice.nextColumn ? { nextColumn: slice.nextColumn } : {}) } : {}),
    }
  })
  const full = intervals[0]?.first === 1 && intervals[0].last >= totalLines
    && (!columns || columns.offset === 1 && windows[0]?.nextColumn === undefined)
  return { windows, totalLines, sourceVersion, readMode: full ? 'full' as const : 'partial' as const }
}

/** The full-stream detector decides at EOF. A late encoding change replays the pinned descriptor and verifies the same bytes. */
export async function readWorkspaceLineWindows(fd: number, ranges: readonly LineRange[], columns?: Columns, signal?: AbortSignal) {
  const intervals = mergedIntervals(ranges)
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let beforeStats: BigIntStats | undefined
  try {
    beforeStats = fstatSync(fd, { bigint: true })
  } catch {
    beforeStats = undefined
  }
  const settled = Boolean(beforeStats && isSettledSingleLinkFile(beforeStats))
  const fileKey = settled && beforeStats ? `${beforeStats.dev.toString()}:${beforeStats.ino.toString()}` : ''
  const expectedSnapshotKey = settled && beforeStats ? snapshotCacheKey(beforeStats) : ''

  if (settled && beforeStats && intervals.length > 0) {
    const cached = utf8LineIndexCache.get(fileKey)
    if (cached?.snapshotKey === expectedSnapshotKey) {
      try {
        const startCheckpoint = findNearestCheckpoint(cached, intervals[0]!.first)
        const collector = createLineCollector(intervals, startCheckpoint.line)
        // The index already skips the file BOM. A FEFF at the seek position is content.
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        let position = startCheckpoint.byteOffset
        while (!collector.isComplete()) {
          throwIfStructuredTraversalAborted(signal)
          const { bytesRead } = await readChunk(fd, buffer, 0, buffer.length, position)
          throwIfStructuredTraversalAborted(signal)
          if (!bytesRead) {
            collector.collect(decoder.decode())
            break
          }
          collector.collect(decoder.decode(buffer.subarray(0, bytesRead), { stream: true }))
          position += bytesRead
        }
        const afterStats = fstatSync(fd, { bigint: true })
        if (sameStableSnapshot(beforeStats, afterStats)) {
          utf8LineIndexCache.delete(fileKey)
          utf8LineIndexCache.set(fileKey, cached)
          const { lines } = collector.finish()
          return formatLineWindows(ranges, intervals, lines, cached.totalLines, cached.sourceVersion, columns)
        }
        utf8LineIndexCache.delete(fileKey)
      } catch (error) {
        if (signal?.aborted) throw error
        utf8LineIndexCache.delete(fileKey)
      }
    }
  }

  const hash = createHash('sha256')
  let detector: ReturnType<typeof createWorkspaceTextEncodingDetector> | undefined
  let preferred: WorkspaceTextEncoding['encoding'] | undefined
  let firstChunk: Map<string, string> | undefined = new Map()
  let collector = createLineCollector(intervals)
  const rawCheckpoints: Utf8LineCheckpoint[] = []
  let rawLine = 1
  let scannedBytes = 0
  let bomByteLength = 0
  const maxFileSize = settled && beforeStats && beforeStats.size <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(beforeStats.size)
    : -1
  const collectCandidate = (encoding: string, text: string) => {
    if (firstChunk) firstChunk.set(encoding, text)
    else if (encoding === preferred) collector.collect(text)
  }
  await scanDescriptor(fd, buffer, signal, bytes => {
    if (maxFileSize >= 0) {
      if (scannedBytes === 0 && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        bomByteLength = 3
      }
      for (let index = 0; index < bytes.length; index += 1) {
        if (bytes[index] === 0x0a) {
          rawLine += 1
          if ((rawLine & CHECKPOINT_LINE_MASK) === 1 && scannedBytes + index + 1 < maxFileSize) {
            rawCheckpoints.push({ line: rawLine, byteOffset: scannedBytes + index + 1 })
          }
        }
      }
      scannedBytes += bytes.length
    }
    detector ??= createWorkspaceTextEncodingDetector(bytes, collectCandidate)
    detector.write(bytes)
    if (firstChunk) {
      preferred = detector.end({ complete: false })?.encoding
      if (preferred) collector.collect(firstChunk.get(preferred) ?? '')
      firstChunk = undefined
    }
    hash.update(bytes)
  })
  const encoding = detector!.end()
  if (!encoding) throw new Error('structured_workspace_text_decoding_failed')
  const sourceVersion = 'sha256:' + hash.digest('hex')
  if (encoding.encoding !== preferred) {
    collector = createLineCollector(intervals)
    const decoder = createWorkspaceTextDecoder(encoding), check = createHash('sha256')
    await scanDescriptor(fd, buffer, signal, bytes => {
      check.update(bytes)
      collector.collect(decoder.decode(bytes, { stream: true }))
    })
    if ('sha256:' + check.digest('hex') !== sourceVersion) throw new Error('Workspace file changed during encoding recovery. Read it again.')
    collector.collect(decoder.decode())
  }
  const { totalLines, lines } = collector.finish()
  if (settled && beforeStats && encoding.encoding === 'utf-8') {
    try {
      const afterStats = fstatSync(fd, { bigint: true })
      if (sameStableSnapshot(beforeStats, afterStats)) {
        rememberUtf8LineIndex(fileKey, Object.freeze({
          snapshotKey: expectedSnapshotKey,
          totalLines,
          sourceVersion,
          bomByteLength,
          checkpoints: Object.freeze(rawCheckpoints),
        }))
      }
    } catch {
      // Ignore optional descriptor stat failure during cache population.
    }
  }
  return formatLineWindows(ranges, intervals, lines, totalLines, sourceVersion, columns)
}
