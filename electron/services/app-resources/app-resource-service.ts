// SPDX-License-Identifier: MPL-2.0
import { compileSafeRegex } from '@shared/regex'
import { createHash } from 'node:crypto'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { parseHongbaoshuAddress } from '@shared/links/hongbaoshuAddress'
import { RESOURCE_SEARCH_LINE_PAGE_SIZE, SESSION_RESOURCE_SCAN_PAGE_SIZE, type AppResourceEntry, type AppResourceResult } from '@shared/links/appResources'
import { globPatternToRegExp } from '../tools/workspace-files/workspace-glob-pattern'
import { ManualService } from './manual-service'

export interface SessionResourceEntry extends AppResourceEntry { readonly id: string; readonly updatedAt: number }
export interface AppResourceContext {
  readonly sessionId: string
  readonly workspacePath?: string
  readonly signal?: AbortSignal
  readonly assertCurrent: () => void
  readonly authorizeOtherWorkspaces: (paths: readonly string[]) => Promise<boolean>
}
interface Cursor { version: 1; digest: string; indexDigest: string; document: number; line: number; revision?: string }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const workspaceKey = (value?: string) => (value ?? '').replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase()
const MAX_VIRTUAL_SEARCH_LINE_COLUMNS = 2_000
const VIRTUAL_REGEX_CHUNK_CHARS = 32_768
const VIRTUAL_REGEX_OVERLAP_CHARS = 512

function hasUnsafeRegexConstruct(pattern: string): boolean {
  if (/\\[1-9]/u.test(pattern)) return true
  const groupHasRepeatOrBranch: boolean[] = []
  let escaped = false
  let inCharClass = false
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      continue
    }
    if (ch === '[') { inCharClass = true; continue }
    if (ch === '(') { groupHasRepeatOrBranch.push(false); continue }
    if (ch === ')') {
      const risky = groupHasRepeatOrBranch.pop() ?? false
      const next = pattern[i + 1]
      if (risky && (next === '*' || next === '+' || next === '{')) return true
      if (risky && groupHasRepeatOrBranch.length > 0) {
        groupHasRepeatOrBranch[groupHasRepeatOrBranch.length - 1] = true
      }
      continue
    }
    if (groupHasRepeatOrBranch.length > 0 && (ch === '*' || ch === '+' || ch === '?' || ch === '{' || ch === '|')) {
      groupHasRepeatOrBranch[groupHasRepeatOrBranch.length - 1] = true
    }
  }
  return false
}

function compileVirtualResourceMatcher(rawPattern: string, caseInsensitive: boolean): (line: string) => number {
  let cleaned = rawPattern
  let insensitive = caseInsensitive
  let dotAll = false
  const inlineFlags = /^(?:\(\?([imsu]+)\))+/u.exec(cleaned)
  if (inlineFlags && inlineFlags[0].length < cleaned.length) {
    const flagsText = inlineFlags[0]
    if (flagsText.includes('i')) insensitive = true
    if (flagsText.includes('s')) dotAll = true
    cleaned = cleaned.slice(flagsText.length)
  }
  const literalIndex = (haystack: string, needle: string, foldCase: boolean): number =>
    (foldCase ? haystack.toLocaleLowerCase() : haystack).indexOf(foldCase ? needle.toLocaleLowerCase() : needle)

  if (!/[\\^$.|?*+()[\]{}]/u.test(cleaned)) {
    return (line) => literalIndex(line, cleaned, insensitive)
  }
  if (cleaned.includes('|')) {
    const branches = cleaned.split('|')
    if (branches.every((branch) => branch.length > 0 && !/[\\^$.?*+()[\]{}]/u.test(branch))) {
      const normalizedBranches = insensitive ? branches.map((branch) => branch.toLocaleLowerCase()) : branches
      return (line) => {
        const target = insensitive ? line.toLocaleLowerCase() : line
        let best = -1
        for (const branch of normalizedBranches) {
          const at = target.indexOf(branch)
          if (at !== -1 && (best === -1 || at < best)) best = at
        }
        return best
      }
    }
  }
  if (!hasUnsafeRegexConstruct(cleaned)) {
    try {
      const flags = `${insensitive ? 'i' : ''}${dotAll ? 's' : ''}u`
      const compiled = compileSafeRegex(cleaned, { forceFlags: flags, parseSlashLiteral: false, allowLegacyEscapeFallback: false })
      if (!compiled.ok) return line => literalIndex(line, rawPattern, caseInsensitive)
      const expression = compiled.regex
      return (line) => {
        if (line.length <= VIRTUAL_REGEX_CHUNK_CHARS) {
          return expression.exec(line)?.index ?? -1
        }
        const step = VIRTUAL_REGEX_CHUNK_CHARS - VIRTUAL_REGEX_OVERLAP_CHARS
        for (let offset = 0; offset < line.length; offset += step) {
          const hit = expression.exec(line.slice(offset, offset + VIRTUAL_REGEX_CHUNK_CHARS))
          if (hit) return offset + hit.index
        }
        return -1
      }
    } catch {
      // Fall back to literal substring matching when the caller passed unescaped punctuation.
    }
  }
  return (line) => literalIndex(line, rawPattern, caseInsensitive)
}

function formatVirtualResourceMatchLine(line: string, matchUtf16Index: number): string {
  if (line.length <= MAX_VIRTUAL_SEARCH_LINE_COLUMNS) return line
  const codePoints = Array.from(line)
  if (codePoints.length <= MAX_VIRTUAL_SEARCH_LINE_COLUMNS) return line
  const matchColumn = Array.from(line.slice(0, Math.max(0, matchUtf16Index))).length
  const start = Math.max(0, Math.min(codePoints.length - MAX_VIRTUAL_SEARCH_LINE_COLUMNS, matchColumn - 200))
  const end = Math.min(codePoints.length, start + MAX_VIRTUAL_SEARCH_LINE_COLUMNS)
  const prefix = start > 0 ? '...' : ''
  const suffix = end < codePoints.length ? `... [columns ${start + 1}-${end} of ${codePoints.length}]` : ''
  return `${prefix}${codePoints.slice(start, end).join('')}${suffix}`
}
function integer(value: unknown, fallback: number, minimum = 1): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new TypeError('resource_integer_invalid')
  return value as number
}
function cursorOf(value: unknown, digest: string, indexDigest: string): Cursor {
  if (value === undefined) return { version: 1, digest, indexDigest, document: 0, line: 0 }
  if (typeof value !== 'string') throw new Error('resource_cursor_invalid')
  let row: unknown
  try { row = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) } catch { throw new Error('resource_cursor_invalid') }
  if (!row || typeof row !== 'object') throw new Error('resource_cursor_invalid')
  const cursor = row as Cursor
  if (cursor.version !== 1 || cursor.digest !== digest || !Number.isSafeInteger(cursor.document) || cursor.document < 0 || !Number.isSafeInteger(cursor.line) || cursor.line < 0 || cursor.revision !== undefined && typeof cursor.revision !== 'string') throw new Error('resource_cursor_invalid')
  if (cursor.indexDigest !== indexDigest) throw new Error('resource_index_changed_restart_search')
  return cursor
}

/** Virtual paths never become filesystem grants; history is read only after its own scope check. */
export class AppResourceService {
  constructor(private readonly manual: ManualService, private readonly sessions: {
    list: () => readonly SessionResourceEntry[]
    getById?: (id: string, callerSessionId?: string) => SessionResourceEntry | undefined
    read: (id: string, expectedWorkspacePath: string | undefined, callerSessionId?: string) => { content: string; revision: string; searchableLines?: readonly number[] }
  }) {}

  async execute(tool: 'file_read' | 'glob_files' | 'search_files', args: Readonly<Record<string, unknown>>, context: AppResourceContext): Promise<AppResourceResult> {
    const address = parseHongbaoshuAddress(args.path)
    if (!address || address.kind !== 'help' && address.kind !== 'session') throw new Error('resource_address_invalid')
    const check = () => { context.signal?.throwIfAborted(); context.assertCurrent() }
    check()
    if (typeof args.cursor === 'string' && args.cursor.startsWith('glob:')) throw new Error('glob_cursor_query_mismatch')
    if (tool === 'search_files' && (args.page_size !== undefined || args.column_limit !== undefined) || typeof args.cursor === 'string' && args.cursor.startsWith('grep:')) {
      throw new Error('grep snapshot pages require a filesystem path')
    }
    if (tool === 'file_read' && args.ranges !== undefined) throw new Error('ranges requires a filesystem text file')
    if (tool === 'glob_files' && args.preview !== undefined) throw new Error('glob preview requires a filesystem path')
    if (tool === 'search_files' && (args.count_unit !== undefined || args.output_mode === 'files_with_matches' || args.output_mode === 'count')) {
      throw new Error(`${args.output_mode === 'files_with_matches' ? 'files_with_matches' : 'count'} requires a filesystem path; use content for hongbaoshu:// resources.`)
    }
    const all: readonly AppResourceEntry[] = address.kind === 'help' ? tool === 'file_read'
      ? (() => { const document = this.manual.read(address.path); return [{ address: document.path, title: document.title, kind: 'file' as const }] })()
      : this.manual.list(address.path)
      : address.sessionId && this.sessions.getById
        ? (() => {
            if (address.sessionId === context.sessionId) return []
            const direct = this.sessions.getById(address.sessionId, context.sessionId)
            return direct ? [direct] : []
          })()
        : this.sessions.list().filter((entry) => entry.id !== context.sessionId).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    const elsewhere = address.kind === 'session' ? (all as SessionResourceEntry[]).filter((entry) => workspaceKey(entry.workspacePath) !== workspaceKey(context.workspacePath)) : []
    const explicit = address.kind === 'session' && address.sessionId ? all.filter((entry) => (entry as SessionResourceEntry).id === address.sessionId) : all
    if (tool === 'file_read' && address.kind === 'session' && !address.sessionId) throw new Error('resource_session_id_required')
    if (tool === 'file_read' && !explicit.length) throw new Error('resource_not_found')
    const crossScope = tool === 'file_read' ? explicit.filter((entry) => elsewhere.includes(entry as SessionResourceEntry)) : args.include_other_workspaces === true ? elsewhere : []
    if (crossScope.length) {
      if (!await context.authorizeOtherWorkspaces([...new Set(crossScope.map((entry) => entry.workspacePath ?? ''))])) throw new Error('resource_history_scope_not_approved')
      check()
    }
    const entries = tool === 'file_read' || args.include_other_workspaces === true ? explicit : explicit.filter((entry) => !elsewhere.includes(entry as SessionResourceEntry))
    const read = (entry: AppResourceEntry) => {
      check()
      if (address.kind === 'help') { const parsed = parseHongbaoshuAddress(entry.address)!; const document = this.manual.read(parsed.kind === 'help' ? parsed.path : ''); return { content: document.content, revision: hash(document.content), searchableLines: undefined } }
      return this.sessions.read((entry as SessionResourceEntry).id, entry.workspacePath, context.sessionId)
    }
    const base = { kind: 'app-resource' as const, resource: address.kind, path: String(args.path) }
    if (tool === 'file_read') {
      const entry = entries[0], document = read(entry), lines = document.content.replace(/\r\n/g, '\n').split('\n')
      const offset = integer(args.offset, 1), limit = integer(args.limit, 400)
      const end = Math.min(lines.length, offset - 1 + limit)
      return { ...base, action: 'read', path: entry.address, title: entry.title, ...(entry.workspacePath ? { workspacePath: entry.workspacePath } : {}), ...(entry.archived !== undefined ? { archived: entry.archived } : {}), content: lines.slice(offset - 1, end).map((line, index) => `${offset + index}\t${line}`).join('\n'), startLine: offset, endLine: end, totalLines: lines.length, nextOffset: end < lines.length ? end + 1 : null }
    }
    if (typeof args.pattern !== 'string' || !args.pattern) throw new Error('resource_pattern_required')
    const max = integer(args.max_results, tool === 'glob_files' ? 200 : 100)
    const matcher = tool === 'glob_files' ? globPatternToRegExp(args.pattern) : typeof args.glob === 'string' ? globPatternToRegExp(args.glob) : undefined
    const relative = (entry: AppResourceEntry) => {
      const parsed = parseHongbaoshuAddress(entry.address)!
      return parsed.kind === 'session' ? parsed.sessionId! : parsed.kind === 'help' ? parsed.path.slice(address.kind === 'help' && address.path ? address.path.replace(/\/$/u, '').length + 1 : 0) : ''
    }
    const candidates = entries.filter((entry) => (tool === 'glob_files' || entry.kind !== 'directory') && (!matcher || matcher.test(relative(entry))))
    const digest = hash({ tool, path: args.path, pattern: args.pattern, glob: args.glob, insensitive: args.case_insensitive === true, others: args.include_other_workspaces === true, session: context.sessionId, workspace: context.workspacePath })
    const indexDigest = hash(candidates.map((entry) => [entry.address, entry.updatedAt]))
    const cursor = cursorOf(args.cursor, digest, indexDigest)
    if (cursor.document > candidates.length) throw new Error('resource_cursor_invalid')
    const next = (document: number, line = 0, revision?: string) => document < candidates.length ? Buffer.from(JSON.stringify({ version: 1, digest, indexDigest, document, line, ...(revision ? { revision } : {}) })).toString('base64url') : null
    const otherWorkspaceCount = args.include_other_workspaces === true ? 0 : elsewhere.length
    if (tool === 'glob_files') {
      const end = Math.min(candidates.length, cursor.document + max), nextCursor = next(end)
      return { ...base, action: 'list', entries: candidates.slice(cursor.document, end), nextCursor, complete: nextCursor === null && otherWorkspaceCount === 0, unscannedDocuments: candidates.length - end, otherWorkspaceCount }
    }
    const matches: Array<{ path: string; title: string; line: number; text: string }> = []
    const matchLine = compileVirtualResourceMatcher(args.pattern, args.case_insensitive === true)
    let scannedDocuments = 0, scannedLines = 0, documentIndex = cursor.document, lineIndex = cursor.line, revision: string | undefined
    for (; documentIndex < candidates.length; documentIndex += 1, lineIndex = 0) {
      check(); await yieldTurn(); check()
      const entry = candidates[documentIndex], document = read(entry)
      revision = document.revision
      if (documentIndex === cursor.document && cursor.revision && cursor.revision !== revision) throw new Error('resource_history_changed_restart_search')
      const lines = document.content.replace(/\r\n/g, '\n').split('\n')
      const searchable = document.searchableLines ? new Set(document.searchableLines) : undefined
      if (lineIndex > lines.length) throw new Error('resource_cursor_invalid')
      for (; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex]
        scannedLines += 1
        if (!searchable || searchable.has(lineIndex + 1)) {
          const hitIndex = matchLine(line)
          if (hitIndex !== -1) {
            matches.push({ path: entry.address, title: entry.title, line: lineIndex + 1, text: formatVirtualResourceMatchLine(line, hitIndex) })
          }
        }
        if (matches.length >= max || scannedLines >= RESOURCE_SEARCH_LINE_PAGE_SIZE) { lineIndex += 1; break }
      }
      scannedDocuments += 1
      if (lineIndex >= lines.length) { documentIndex += 1; lineIndex = 0; revision = undefined }
      if (matches.length >= max || scannedLines >= RESOURCE_SEARCH_LINE_PAGE_SIZE || scannedDocuments >= SESSION_RESOURCE_SCAN_PAGE_SIZE) break
      if (lineIndex === 0) documentIndex -= 1
    }
    const nextCursor = next(documentIndex, lineIndex, revision)
    return { ...base, action: 'search', matches, nextCursor, complete: nextCursor === null && otherWorkspaceCount === 0, scannedDocuments, scannedLines, unscannedDocuments: Math.max(0, candidates.length - documentIndex), otherWorkspaceCount,
      message: 'Virtual resources support regular expressions and literal keyword search. A page with no matches is not a claim about unscanned history. Use nextCursor to continue; include_other_workspaces requests access to excluded workspaces.' }
  }
}

let installed: AppResourceService | undefined
export function installAppResourceService(service: AppResourceService): () => void {
  installed = service
  return () => {
    if (installed === service) installed = undefined
  }
}
export function currentAppResourceService(): AppResourceService | undefined { return installed }
