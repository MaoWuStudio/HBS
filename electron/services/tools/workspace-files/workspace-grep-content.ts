// SPDX-License-Identifier: MPL-2.0
import { utf8CodePointBytes } from '@shared/runtime/utf8'
import { DEFAULT_GREP_PAGE_COLUMNS, type WorkspaceGrepContentRow } from '@shared/tools/workspaceGrepResult'
import { isRecord } from './structured-tool-arguments'
import type { GrepBinaryRow, GrepTextRow } from './workspace-grep-content-batch'
import type { WorkspaceGrepRow } from './workspace-grep-snapshots'
import { EncryptedGrepSpool, type GrepBlockCache } from './workspace-grep-spool'

export const DEFAULT_GREP_UNPAGED_INLINE_COLUMNS = 20_000
export const DEFAULT_GREP_AUTO_PAGE_SIZE = 20
const GREP_MATCH_PREVIEW_COLUMNS = 240

export interface GrepLinePosition { byte: number; column: number }

// Storage choices, not search or retention limits. Charge admitted bytes to their read scope.
const SNAPSHOT_MEMORY_BYTES = 4 * 1024 * 1024
const SESSION_MEMORY_BYTES = 16 * 1024 * 1024

export class GrepContentCapture {
  readonly rows: (GrepTextRow<Buffer | number> | GrepBinaryRow)[] = []
  private residentBytes = 0
  private maxRowColumns = 0
  private totalTextColumns = 0
  private spool?: EncryptedGrepSpool
  private retired = false

  constructor(private readonly scope: { residentGrepBytes: number }) {}

  private releaseResidency(bytes = this.residentBytes): void {
    this.scope.residentGrepBytes -= bytes
    this.residentBytes -= bytes
  }

  private assertLive(): void {
    if (this.retired) throw new Error('grep_snapshot_unavailable')
  }

  shouldAutoPage(explicitMaxResults: boolean): boolean {
    return this.maxRowColumns > DEFAULT_GREP_PAGE_COLUMNS
      || (!explicitMaxResults && this.totalTextColumns > DEFAULT_GREP_UNPAGED_INLINE_COLUMNS)
  }

  async materializeInlineMatches(signal?: AbortSignal): Promise<{ matches: string[]; binaryMatchCount: number }> {
    this.assertLive()
    const matches: string[] = []
    const emittedBinaryPaths = new Set<string>()
    const cache: GrepBlockCache = {}
    const activeSignal = signal ?? new AbortController().signal
    const check = () => {
      activeSignal.throwIfAborted()
      this.assertLive()
    }
    for (const row of this.rows) {
      check()
      const displayPath = row.source.displayPath
      if (row.kind === 'binary') {
        if (!emittedBinaryPaths.has(displayPath)) {
          emittedBinaryPaths.add(displayPath)
          matches.push(displayPath)
        }
        continue
      }
      const fragment = this.fragment(row, 0, row.columns, true, cache, check, activeSignal)
      const part = fragment instanceof Promise ? await fragment : fragment
      check()
      matches.push(`${displayPath}:${row.line}:${part.text}`)
    }
    return { matches, binaryMatchCount: emittedBinaryPaths.size }
  }

  appendBinary(row: GrepBinaryRow): void {
    this.rows.push(row)
  }

  async append(row: GrepTextRow<Buffer>): Promise<void> {
    this.assertLive()
    this.maxRowColumns = Math.max(this.maxRowColumns, row.columns)
    this.totalTextColumns += row.columns
    if (!this.spool && this.residentBytes + row.length < SNAPSHOT_MEMORY_BYTES
      && this.scope.residentGrepBytes + row.length <= SESSION_MEMORY_BYTES) {
      this.residentBytes += row.length
      this.scope.residentGrepBytes += row.length
      this.rows.push(row)
      return
    }
    try {
      if (!this.spool) {
        this.spool = new EncryptedGrepSpool()
        for (const prior of this.rows) {
          if (prior.kind === 'binary' || typeof prior.body === 'number') continue
          const offset = await this.spool.append(prior.body)
          this.assertLive() // Retirement may already have returned the whole reservation.
          prior.body = offset
          this.releaseResidency(prior.length)
        }
      }
      const offset = await this.spool.append(row.body)
      this.assertLive()
      this.rows.push({ ...row, body: offset })
    } catch (error) {
      this.failStorage(error)
    }
  }

  async seal(): Promise<void> {
    try { await this.spool?.seal() }
    catch (error) { this.failStorage(error) }
  }

  private failStorage(error: unknown): never {
    this.assertLive()
    // A partially written block is terminal. Drop its key before awaiting rg cleanup.
    void this.dispose()
    const code = isRecord(error) && typeof error.code === 'string' && /^E[A-Z]+$/.test(error.code) ? ' (' + error.code + ')' : ''
    throw new Error('grep_snapshot_storage_failed' + code)
  }

  fragment(row: GrepTextRow<Buffer | number>, start: number, width: number, complete: boolean, cache: GrepBlockCache, check: () => void, signal: AbortSignal) {
    if (typeof row.body === 'number') return this.spool!.fragment(row.body + start, row.body + row.length, width, complete, cache, check, signal)
    let end = row.body.length
    if (!complete) {
      end = start
      for (let n = 0; n < width; n++) end += utf8CodePointBytes(row.body[end]!)
    }
    return { text: row.body.toString('utf8', start, end), bytes: end - start }
  }

  dispose(): Promise<void> | undefined {
    this.retired = true
    this.rows.length = 0
    this.maxRowColumns = 0
    this.totalTextColumns = 0
    this.releaseResidency()
    return this.spool?.dispose()
  }
}

/** Plan using coordinates so the caller can resolve every source before decoding the selected fragments. */
export function selectGrepContentRows(content: GrepContentCapture, index: number, position: GrepLinePosition | undefined,
  pageSize: number, columnLimit: number) {
  const { rows } = content
  const sources = new Set<WorkspaceGrepRow>()
  // Keep coordinates and source identities across the authority wait. Retirement
  // clears the shared row table, including for an already planned or suspended page.
  let end = index
  while (end < rows.length && end - index < pageSize) {
    const row = rows[end]!
    sources.add(row.source)
    const column = end === index ? position?.column ?? 1 : 1
    end++
    if (row.kind !== 'binary' && row.columns - column + 1 > columnLimit) break
  }
  return { sources: [...sources], async disclose(check: () => void, signal: AbortSignal) {
    const visible: WorkspaceGrepContentRow[] = []
    const cache: GrepBlockCache = {}
    let nextIndex = index, nextPosition = position, matchCount = 0, binaryMatchCount = 0
    while (nextIndex < end) {
      const row = rows[nextIndex]!
      const path = row.source.displayPath
      if (row.kind === 'binary') {
        visible.push({ path, kind: 'binary' })
        binaryMatchCount++
        matchCount += row.hits
      } else {
        const startColumn = nextPosition?.column ?? 1, startByte = nextPosition?.byte ?? 0
        const width = Math.min(columnLimit, row.columns - startColumn + 1)
        const endColumn = startColumn - 1 + width
        const lineComplete = endColumn === row.columns
        const fragment = content.fragment(row, startByte, width, lineComplete, cache, check, signal)
        const part = fragment instanceof Promise ? await fragment : fragment
        check()
        let extra: Pick<Extract<WorkspaceGrepContentRow, { kind: 'match' | 'context' }>, 'firstMatchColumn' | 'matchPreview'> | undefined
        if (startColumn === 1 && !lineComplete && row.firstMatch && row.firstMatch.startColumn > endColumn) {
          const previewStartColumn = row.firstMatch.previewStartColumn
          const previewWidth = Math.min(GREP_MATCH_PREVIEW_COLUMNS, row.columns - previewStartColumn + 1)
          const previewComplete = previewStartColumn - 1 + previewWidth === row.columns
          const previewFragment = content.fragment(row, row.firstMatch.previewStartByte, previewWidth, previewComplete, cache, check, signal)
          const previewPart = previewFragment instanceof Promise ? await previewFragment : previewFragment
          check()
          extra = {
            firstMatchColumn: row.firstMatch.startColumn,
            matchPreview: {
              startColumn: previewStartColumn,
              endColumn: previewStartColumn - 1 + previewWidth,
              text: previewPart.text,
            },
          }
        }
        visible.push({
          path,
          kind: row.kind,
          line: row.line,
          startColumn,
          endColumn,
          lineComplete,
          text: part.text,
          ...(extra ?? {}),
        })
        if (row.matchStart && startColumn === 1) matchCount++
        if (!lineComplete) {
          nextPosition = { byte: startByte + part.bytes, column: endColumn + 1 }
          break
        }
      }
      nextIndex++
      nextPosition = undefined
    }
    return { rows: visible, matchCount, binaryMatchCount, nextIndex, nextPosition }
  } }
}
