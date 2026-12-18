// SPDX-License-Identifier: MPL-2.0
export interface ComposerTextSelection { start: number; end: number }
export interface ComposerMarkdownEdit extends ComposerTextSelection {
  value: string
  replaceStart: number
  replaceEnd: number
  replacement: string
}
export type ComposerBlockType = 'text' | 'h1' | 'h2' | 'h3' | 'ordered' | 'unordered'

function edit(value: string, replaceStart: number, replaceEnd: number, replacement: string, start = replaceStart, end = replaceStart + replacement.length): ComposerMarkdownEdit {
  return { value: value.slice(0, replaceStart) + replacement + value.slice(replaceEnd), replaceStart, replaceEnd, replacement, start, end }
}
function escaped(value: string, offset: number): boolean {
  let slashes = 0
  while (offset > 0 && value[--offset] === '\\') slashes++
  return slashes % 2 === 1
}

/** UTF-16 offsets match textarea selectionStart/selectionEnd, including emoji. */
export function toggleComposerEmphasis(value: string, selection: ComposerTextSelection, kind: 'bold' | 'italic'): ComposerMarkdownEdit {
  const marker = kind === 'bold' ? '**' : '*'
  const { start, end } = selection
  const selected = value.slice(start, end)
  const beforeRun = value.slice(0, start).match(/\*+$/u)?.[0].length ?? 0
  const before = beforeRun - Number(beforeRun > 0 && escaped(value, start - beforeRun))
  const after = escaped(value, end) ? 0 : value.slice(end).match(/^\*+/u)?.[0].length ?? 0
  const surrounded = kind === 'bold' ? before >= 2 && after >= 2 : before % 2 === 1 && after % 2 === 1
  if (surrounded) return edit(value, start - marker.length, end + marker.length, selected, start - marker.length, end - marker.length)
  const leading = escaped(value, start) ? 0 : selected.match(/^\*+/u)?.[0].length ?? 0
  const trailingRun = selected.match(/\*+$/u)?.[0].length ?? 0
  const trailing = trailingRun - Number(trailingRun > 0 && escaped(value, end - trailingRun))
  if (selected.length > leading + trailing && (kind === 'bold' ? leading >= 2 && trailing >= 2 : leading % 2 === 1 && trailing % 2 === 1)) {
    return edit(value, start, end, selected.slice(marker.length, -marker.length))
  }
  return edit(value, start, end, `${marker}${selected}${marker}`, start + marker.length, end + marker.length)
}

function paragraphRange(value: string, selection: ComposerTextSelection) {
  const start = selection.start === 0 ? 0 : value.lastIndexOf('\n', selection.start - 1) + 1
  const last = selection.end > selection.start && value[selection.end - 1] === '\n' ? selection.end - 1 : selection.end
  const next = value.indexOf('\n', last)
  return { start, end: next < 0 ? value.length : next }
}
function paragraph(line: string) {
  const match = /^([\t ]*)(#{1,6}[\t ]+|(?:[-+*]|\d+[.)])[\t ]+)?(.*)$/u.exec(line)!
  return { indent: match[1], prefix: match[2] ?? '', text: match[3] }
}
function blockType(prefix: string): ComposerBlockType {
  if (/^#{1,3}\s/u.test(prefix)) return `h${prefix.trim().length}` as ComposerBlockType
  if (/^\d+[.)]\s/u.test(prefix)) return 'ordered'
  if (/^[-+*]\s/u.test(prefix)) return 'unordered'
  return 'text'
}
export function readComposerBlockType(value: string, selection: ComposerTextSelection): ComposerBlockType | 'mixed' {
  const range = paragraphRange(value, selection)
  const types = new Set(value.slice(range.start, range.end).split('\n').filter((line) => line.trim()).map((line) => blockType(paragraph(line).prefix)))
  return types.size > 1 ? 'mixed' : [...types][0] ?? 'text'
}
export function formatComposerParagraphs(value: string, selection: ComposerTextSelection, type: ComposerBlockType): ComposerMarkdownEdit {
  const range = paragraphRange(value, selection)
  let ordinal = 0
  const lines = value.slice(range.start, range.end).split('\n')
  const changes = lines.map((line) => {
    const old = paragraph(line)
    const prefix = !old.text.trim() ? '' : type === 'ordered' ? `${++ordinal}. ` : type === 'unordered' ? '- ' : type === 'text' ? '' : `${'#'.repeat(Number(type.slice(1)))} `
    return { ...old, next: old.indent + prefix + old.text, prefixLength: prefix.length }
  })
  const mapOffset = (offset: number) => {
    let oldOffset = range.start, nextOffset = range.start
    for (let i = 0; i < lines.length; i++) {
      if (offset <= oldOffset + lines[i].length) {
        const change = changes[i], position = offset - oldOffset
        return nextOffset + (position <= change.indent.length ? position : Math.max(change.indent.length + change.prefixLength, position + change.prefixLength - change.prefix.length))
      }
      oldOffset += lines[i].length + 1; nextOffset += changes[i].next.length + 1
    }
    return nextOffset - 1
  }
  return edit(value, range.start, range.end, changes.map((line) => line.next).join('\n'), mapOffset(selection.start), mapOffset(Math.min(selection.end, range.end)))
}

export interface ComposerInlineLink { start: number; end: number; label: string; url: string; title: string }
const unescape = (text: string) => text.replace(/\\([\\[\]()<>])/gu, '$1')
/** Read inline links around a selection, respecting escaped and balanced delimiters. */
export function readComposerInlineLink(value: string, selection: ComposerTextSelection): ComposerInlineLink | undefined {
  for (let start = 0; start <= selection.start; start++) {
    if (value[start] === '\\') { start++; continue }
    if (value[start] !== '[') continue
    let labelEnd = start + 1, brackets = 1
    for (; labelEnd < value.length; labelEnd++) {
      if (value[labelEnd] === '\\') { labelEnd++; continue }
      if (value[labelEnd] === '[') brackets++
      if (value[labelEnd] === ']' && --brackets === 0) break
    }
    if (value[labelEnd + 1] !== '(') continue
    let end = labelEnd + 2, depth = 1, angle = false, quote = ''
    for (; end < value.length; end++) {
      const char = value[end]
      if (char === '\\') { end++; continue }
      if (quote) { if (char === quote) quote = ''; continue }
      if (!angle && (char === '"' || char === "'") && /\s/u.test(value[end - 1])) { quote = char; continue }
      if (char === '<') angle = true
      if (char === '>') angle = false
      if (!angle && char === '(') depth++
      if (!angle && char === ')' && --depth === 0) break
    }
    if (depth !== 0 || selection.end > end + 1) continue
    const destination = value.slice(labelEnd + 2, end).trim()
    const match = /^(?:<((?:\\.|[^\\>])*)>|((?:\\.|[^\\\s])+))(.*)$/u.exec(destination)
    if (!match) continue
    return { start, end: end + 1, label: unescape(value.slice(start + 1, labelEnd)), url: unescape(match[1] ?? match[2]), title: match[3] }
  }
  return undefined
}
export function editComposerLink(value: string, selection: ComposerTextSelection, label: string, url: string | null): ComposerMarkdownEdit {
  const existing = readComposerInlineLink(value, selection)
  const start = existing?.start ?? selection.start, end = existing?.end ?? selection.end
  if (url === null) return edit(value, start, end, label)
  const escapedLabel = label.replace(/[\\[\]]/gu, '\\$&')
  const destination = url.trim().replace(/\\/gu, '\\\\').replace(/[()<>\s]/gu, (char) => /\s/u.test(char) ? encodeURIComponent(char) : `\\${char}`)
  const replacement = `[${escapedLabel}](${destination}${existing?.title ?? ''})`
  return edit(value, start, end, replacement, start + 1, start + 1 + escapedLabel.length)
}
