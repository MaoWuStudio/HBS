// SPDX-License-Identifier: MPL-2.0
import { utf8CodePointBytes } from '@shared/runtime/utf8'
import { isRecord } from './structured-tool-arguments'
import { decodeRipgrepJsonText } from './structured-workspace-search'
import type { WorkspaceGrepRow } from './workspace-grep-snapshots'

const GREP_MATCH_PREVIEW_LEAD_COLUMNS = 80

interface FirstMatchAnchor {
  startColumn: number
  previewStartByte: number
  previewStartColumn: number
}

export type GrepTextRow<Body> = {
  source: WorkspaceGrepRow
  kind: 'match' | 'context'
  line: number
  body: Body
  length: number
  columns: number
  matchStart: boolean
  firstMatch?: FirstMatchAnchor
}
export type GrepBinaryRow = { source: WorkspaceGrepRow; kind: 'binary'; hits: number }

interface GrepContentBatchSink {
  append(row: GrepTextRow<Buffer>): void | Promise<void>
  appendBinary(row: GrepBinaryRow): void
}

function firstSubmatchStartByte(submatches: unknown): number | undefined {
  if (!Array.isArray(submatches) || submatches.length === 0) return undefined
  const first = submatches[0]
  return isRecord(first) && typeof first.start === 'number' && Number.isSafeInteger(first.start) && first.start >= 0
    ? first.start
    : undefined
}

function freezeLine(
  source: WorkspaceGrepRow,
  kind: GrepTextRow<Buffer>['kind'],
  line: number,
  text: string,
  matchStart: boolean,
  submatchStart?: number,
): GrepTextRow<Buffer> {
  // The selected text must not keep the NDJSON record (including its submatches) alive.
  const body = Buffer.from(text, 'utf8')
  let columns = 0
  let matchStartColumn: number | undefined
  for (let i = 0; i < body.length; i++) {
    if (submatchStart !== undefined && i === submatchStart) matchStartColumn = columns + 1
    if ((body[i]! & 0xc0) !== 0x80) columns++
  }
  if (submatchStart !== undefined && submatchStart === body.length) matchStartColumn = columns + 1
  let firstMatch: FirstMatchAnchor | undefined
  if (matchStart && matchStartColumn !== undefined) {
    const previewStartColumn = Math.max(1, matchStartColumn - GREP_MATCH_PREVIEW_LEAD_COLUMNS)
    let previewStartByte = 0
    for (let col = 1; col < previewStartColumn; col++) {
      previewStartByte += utf8CodePointBytes(body[previewStartByte]!)
    }
    firstMatch = { startColumn: matchStartColumn, previewStartByte, previewStartColumn }
  }
  return { source, kind, line, body, length: body.length, columns, matchStart, ...(firstMatch ? { firstMatch } : {}) }
}

/** rg emits a file's physical lines once, in order. Only commit leading context
 * when its match is admitted. Drain the last admitted window, even if the next
 * match proves the coverage limit while still inside that window. */
export function captureGrepContentBatch(content: GrepContentBatchSink, maxMatches: number, contextLines: number,
  resolve: (snapshotPath: string) => WorkspaceGrepRow | undefined, canProject: (source: WorkspaceGrepRow) => boolean) {
  let file: WorkspaceGrepRow | undefined
  let afterThrough = 0, matchCount = 0, overflow = false
  let binary: GrepBinaryRow | undefined
  let projectFile = true, disclosureLimited = false
  const before: GrepTextRow<Buffer>[] = []
  return {
    get matchCount() { return matchCount },
    get disclosureLimited() { return disclosureLimited },
    async consumeRecord(record: string): Promise<boolean> {
      const event: unknown = JSON.parse(record)
      if (!isRecord(event)) throw new Error('Invalid ripgrep JSON record')
      if (event.type === 'end') {
        before.length = 0
        return overflow
      }
      if (event.type !== 'match' && event.type !== 'context') return false
      if (!isRecord(event.data)) throw new Error('Invalid ripgrep content record')
      const name = decodeRipgrepJsonText(event.data.path)
      const source = name && resolve(name)
      if (!source) throw new Error('Unrecognized ripgrep source')
      if (file !== source) {
        if (overflow) return true
        file = source
        projectFile = canProject(source)
        before.length = 0
        afterThrough = 0
        binary = undefined
      }
      const admitted = event.type === 'match' && matchCount < maxMatches
      if (admitted) matchCount++
      else if (event.type === 'match') overflow = true
      if (!projectFile) {
        if (admitted) disclosureLimited = true
        return overflow
      }
      if (source.binary) {
        if (admitted) {
          if (!binary) {
            binary = { source, kind: 'binary', hits: 0 }
            content.appendBinary(binary)
          }
          binary.hits++
        }
        return overflow
      }
      const line = event.data.line_number
      if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) throw new Error('Invalid ripgrep line number')
      if (!admitted && line > afterThrough && matchCount >= maxMatches) return overflow
      const raw = decodeRipgrepJsonText(event.data.lines)
      if (raw === undefined) throw new Error('Missing ripgrep line text')
      const lines = raw.replace(/\r?\n$/u, '').split(/\r?\n/u)
      const submatchStart = admitted ? firstSubmatchStartByte(event.data.submatches) : undefined
      if (admitted) {
        for (const pending of before) if (pending.line >= line - contextLines) await content.append(pending)
        before.length = 0
        afterThrough = line + lines.length - 1 + contextLines
      }
      for (const [offset, text] of lines.entries()) {
        const row = freezeLine(
          source,
          admitted ? 'match' : 'context',
          line + offset,
          text,
          admitted && offset === 0,
          admitted && offset === 0 ? submatchStart : undefined,
        )
        if (admitted || row.line <= afterThrough) await content.append(row)
        else if (!overflow) {
          before.push(row)
          if (before.length > contextLines) before.shift()
        }
      }
      return overflow && line + lines.length - 1 >= afterThrough
    },
  }
}
