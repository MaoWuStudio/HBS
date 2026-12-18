// SPDX-License-Identifier: MPL-2.0
export type TextPatchFile = { path: string; kind: 'add'; content: string }
  | { path: string; kind: 'delete' }
  | { path: string; kind: 'update'; patch: string; destination?: string }

const BEGIN_PATCH_MARKER_RE = /^\*\*\* Begin Patch(?: \*\*\*)?$/u
const END_PATCH_MARKER_RE = /^\*\*\* End Patch(?: \*\*\*)?$/u

/** Parse the complete envelope before dispatching any file mutation. */
export function parseTextPatch(value: unknown): TextPatchFile[] {
  if (typeof value !== 'string') throw new Error('patch must be a string')
  const lines = value.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/gu, '').split('\n')
  const end = lines.length - 1
  if (!BEGIN_PATCH_MARKER_RE.test(lines[0] ?? '') || !END_PATCH_MARKER_RE.test(lines[end] ?? '')) {
    throw new Error('Expected *** Begin Patch and *** End Patch')
  }
  const files: TextPatchFile[] = []
  let index = 1
  while (index < end) {
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/u.exec(lines[index++]!)
    if (!header || !header[2]!.trim()) throw new Error('Invalid patch file header')
    const path = header[2]!
    if (header[1] === 'Delete') { files.push({ kind: 'delete', path }); continue }
    let destination: string | undefined
    if (header[1] === 'Update' && lines[index]?.startsWith('*** Move to: ')) destination = lines[index++]!.slice(13)
    const bodyStart = index
    while (index < end && !/^\*\*\* (Add|Delete|Update) File:/u.test(lines[index]!)) index++
    const body = lines.slice(bodyStart, index)
    if (header[1] === 'Add') {
      if (body.some(line => !line.startsWith('+'))) throw new Error('Added lines must start with +')
      files.push({ kind: 'add', path, content: body.map(line => line.slice(1)).join('\n') + (body.length ? '\n' : '') })
    } else {
      if (body.length || !destination) parseHunks(body.join('\n'))
      if (destination !== undefined && !destination.trim()) throw new Error('Empty move destination')
      files.push({ kind: 'update', path, patch: body.join('\n'), ...(destination ? { destination } : {}) })
    }
  }
  if (!files.length) throw new Error('Patch contains no files')
  return files
}

function parseHunks(patch: string) {
  const hunks: { old: string[]; next: string[]; operations: string[]; anchor?: string; end: boolean }[] = []
  let current: typeof hunks[number] | undefined
  const normalized = patch.replace(/\r\n/g, '\n')
  const lines = normalized.replace(/\n$/u, '').split('\n')
  const firstLine = lines[0]!
  if (BEGIN_PATCH_MARKER_RE.test(firstLine)) {
    throw new Error('Unexpected *** Begin Patch envelope; pass bare @@ hunks or use apply_patch')
  }
  if (/^[ +-]/u.test(firstLine) || (firstLine === '' && lines.length > 1)) lines.unshift('@@')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (line === '' && i === lines.length - 1 && (!current || current.end)) break
    if (line === '@@' || line.startsWith('@@ ')) {
      current = { old: [], next: [], operations: [], end: false, ...(line.length > 3 ? { anchor: line.slice(3) } : {}) }
      hunks.push(current)
    } else if (line === '*** End of File' && current) current.end = true
    else if (current && !current.end && (line === '' || [' ', '+', '-'].includes(line[0]!))) {
      const normalizedLine = line === '' ? ' ' : line
      current.operations.push(normalizedLine)
      if (normalizedLine[0] !== '+') current.old.push(normalizedLine.slice(1))
      if (normalizedLine[0] !== '-') current.next.push(normalizedLine.slice(1))
    } else throw new Error('Invalid patch hunk; use @@ and lines prefixed with space, + or -')
  }
  if (!hunks.length || hunks.some(hunk => !hunk.old.length && !hunk.next.length)) throw new Error('Empty patch hunk')
  return hunks
}

export class TextPatchMatchError extends Error {
  constructor(
    message: string,
    readonly details: {
      readonly reason: 'anchor_not_found' | 'hunk_not_found' | 'hunk_ambiguous'
      readonly hunkIndex: number
      readonly targetText: string
      readonly matchCount: number
    },
  ) {
    super(message)
    this.name = 'TextPatchMatchError'
  }
}

function normalizePatchPunctuation(line: string): string {
  return line
    .trim()
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu, ' ')
    .replace(/[\u2018\u2019\u201A\u201B]/gu, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/gu, '"')
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
}

const PATCH_LINE_COMPARATORS: readonly ((fileLine: string, hunkLine: string) => boolean)[] = [
  (fileLine, hunkLine) => fileLine === hunkLine,
  (fileLine, hunkLine) => fileLine.trimEnd() === hunkLine.trimEnd(),
  (fileLine, hunkLine) => fileLine.trim() === hunkLine.trim(),
  (fileLine, hunkLine) => normalizePatchPunctuation(fileLine) === normalizePatchPunctuation(hunkLine),
]

function findAnchorMatches(
  lines: readonly { text: string }[],
  cursor: number,
  anchor: string,
): number[] {
  for (const compare of PATCH_LINE_COMPARATORS) {
    const matches: number[] = []
    for (let i = cursor; i < lines.length; i += 1) {
      if (compare(lines[i]!.text, anchor)) matches.push(i)
    }
    if (matches.length) return matches
  }
  return []
}

function findHunkCandidates(
  lines: readonly { text: string }[],
  cursor: number,
  oldLines: readonly string[],
  atEnd: boolean,
): number[] {
  for (let pass = 0; pass < PATCH_LINE_COMPARATORS.length; pass += 1) {
    // Require at least 2 context/old lines (or non-blank content) before relaxing leading whitespace.
    if (pass >= 2 && oldLines.every(line => line.trim().length === 0)) continue
    const compare = PATCH_LINE_COMPARATORS[pass]!
    const candidates: number[] = []
    for (let i = cursor; i <= lines.length - oldLines.length; i += 1) {
      if (atEnd && i + oldLines.length !== lines.length) continue
      if (oldLines.every((line, offset) => compare(lines[i + offset]!.text, line))) {
        candidates.push(i)
      }
    }
    if (candidates.length > 0) return candidates
  }
  return []
}

/** Deterministic multi-pass line matching; never silently pick an ambiguous hunk or rewrite EOLs. */
export function applyTextPatch(content: string, patch: string): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = [...content.matchAll(/[^\n]*(?:\n|$)/gu)].filter(match => match[0]).map(match => ({
    text: match[0].replace(/\r?\n$/u, ''), ending: /\r?\n$/u.exec(match[0])?.[0] ?? '',
  }))
  let cursor = 0
  let consumed = 0
  const output: typeof lines = []
  const appendedLines: string[] = []
  for (const [hunkIndex, hunk] of parseHunks(patch).entries()) {
    if (hunk.anchor) {
      const matches = findAnchorMatches(lines, cursor, hunk.anchor)
      const at = matches[0]
      if (at === undefined) {
        const unifiedHeaderHint = /^-\d+(?:,\d+)? \+\d+(?:,\d+)? @@/u.test(hunk.anchor)
        throw new TextPatchMatchError(
          unifiedHeaderHint
            ? 'Patch anchor not found: this looks like a unified-diff line-number header. Use a bare @@, or @@ followed by an exact source anchor line; prefix hunk lines with space, + or -.'
            : `Patch anchor not found in hunk ${hunkIndex + 1}: ${hunk.anchor.slice(0, 120)}`,
          { reason: 'anchor_not_found', hunkIndex, targetText: hunk.anchor, matchCount: 0 },
        )
      }
      if (matches.length > 1 && !hunk.old.length && !hunk.end) {
        throw new TextPatchMatchError(`Patch anchor in hunk ${hunkIndex + 1} is ambiguous (${matches.length} matches); include more context`,
          { reason: 'hunk_ambiguous', hunkIndex, targetText: hunk.anchor, matchCount: matches.length })
      }
      const anchorRepeatedInHunk = hunk.old.length > 0
        && PATCH_LINE_COMPARATORS.some(compare => compare(lines[at]!.text, hunk.old[0]!))
      cursor = anchorRepeatedInHunk ? at : at + 1
    }
    // Keep file-end additions out of the source searched by subsequent hunks.
    if (!hunk.old.length && (!hunk.anchor || hunk.end)) {
      for (const line of hunk.next) appendedLines.push(line)
      continue
    }
    const candidates: number[] = !hunk.old.length
      ? [cursor]
      : findHunkCandidates(lines, cursor, hunk.old, hunk.end)
    if (candidates.length !== 1) {
      const targetText = hunk.old.join('\n') || hunk.anchor || ''
      throw new TextPatchMatchError(
        candidates.length
          ? `Patch hunk ${hunkIndex + 1} is ambiguous (${candidates.length} matches); include more context`
          : `Patch hunk ${hunkIndex + 1} not found`,
        {
          reason: candidates.length ? 'hunk_ambiguous' : 'hunk_not_found',
          hunkIndex,
          targetText,
          matchCount: candidates.length,
        },
      )
    }
    const at = candidates[0]!
    while (consumed < at) output.push(lines[consumed++]!)
    const previous = output.at(-1)
    const ending = lines[at]?.ending || previous?.ending || eol
    const replacement = hunk.operations.flatMap(operation => {
      if (operation[0] === '+') return [{ text: operation.slice(1), ending }]
      const original = lines[consumed++]!
      return operation[0] === ' ' ? [{ ...original }] : []
    })
    // A preserved EOF context line becomes an interior line when appending.
    for (const row of replacement.slice(0, -1)) if (!row.ending) row.ending = ending
    if (replacement.length && at + hunk.old.length === lines.length && !content.endsWith('\n')) replacement.at(-1)!.ending = ''
    if (replacement.length && previous && !previous.ending) previous.ending = ending
    for (const row of replacement) output.push(row)
    cursor = consumed
  }
  while (consumed < lines.length) output.push(lines[consumed++]!)
  const updated = output.map(line => line.text + line.ending).join('')
  if (!appendedLines.length) return updated
  const ending = output.at(-1)?.ending || eol
  const separator = updated.length && !updated.endsWith('\n') ? ending : ''
  return updated + separator + appendedLines.join(ending) + (content.endsWith('\n') ? ending : '')
}
