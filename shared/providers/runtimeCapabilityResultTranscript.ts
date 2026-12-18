// SPDX-License-Identifier: MPL-2.0
import { GLOB_HISTORY_MATCH_LIMIT, readGlobHistoryPath, readGlobPageSelector, readSafeRelativePath, type WorkspaceGlobPageSelector } from '../tools/workspaceGlobResult'
import { narrowGrepPage, readGrepContentRow, readGrepPageSelector, type WorkspaceGrepPageSelector } from '../tools/workspaceGrepResult'
import {
  createNativeMcpRuntimeToolName,
  createNativeRuntimeToolName,
} from '../commands/nativeRuntimeToolNameContract'
import {
  getCanonicalToolRegistryEntry,
  getCanonicalToolRegistryEntryByWireName,
  resolveCanonicalToolWireName,
} from '../tools/canonicalToolRegistry'
import { validateProviderToolCallReference } from './providerToolCallReference'
import { projectWebSourceUrl } from '../runtime/readback/webSourceUrl'
import type { ProviderToolCallReference } from './providerToolCallReferenceContract'
import { sanitizeRuntimeCommandTerminalText } from '../commands/runtimeCommandTerminalText'
import { projectWindowsCommandSandboxSetupDiagnostics } from '../commands/windowsCommandSandboxDiagnostics'
import {
  projectHbsCommandApprovalEvidence,
  type HbsCommandApprovalEvidence,
} from '../permissions/commandApprovalEvidence'

export const RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_SCHEMA_VERSION = 1
export const RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_DEFAULT_CONTENT_CAP = 12_000
export const RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_DEFAULT_HEAD_CHARS = 8_000
export const RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_DEFAULT_TAIL_CHARS = 4_000
export const RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_DEFAULT_COMMAND_TAIL_CAP = 4_000

export type RuntimeCapabilityResultState = 'content' | 'content-cleared'
export type RuntimeCapabilityResultTruncationReason =
  | 'head_tail_cap'
  | 'source_truncated'
  | 'unsupported_capability'
  | 'empty_result'

export interface RuntimeCapabilityModelVisibleResult {
  schemaVersion: typeof RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_SCHEMA_VERSION
  type: 'runtime_capability_result'
  source: 'runtime_capability_execution'
  messageId: string
  chainItemId?: string
  executionId?: string
  capabilityId: string
  capabilityName: string
  capabilityKind?: string
  status: string
  ok: boolean
  recordedAt: number
  resultState: RuntimeCapabilityResultState
  truncated: boolean
  truncationReason?: RuntimeCapabilityResultTruncationReason
  content?: string
  contentLength?: number
  contentKind?: 'file_content' | 'search_matches' | 'filename_matches' | 'web_excerpt' | 'command_output_tail' | 'tool_error' | 'structured_result'
  marker?: string
  path?: string
  query?: string
  matchCount?: number
  fileCount?: number
  countUnit?: 'lines' | 'matches'
  outputMode?: 'content' | 'files_with_matches' | 'count'
  page?: WorkspaceGrepPageSelector
  nextGrep?: WorkspaceGrepPageSelector | null
  scanTruncationReason?: string
  binaryMatchCount?: number
  preview?: 'by_directory'
  observedTopLevelCount?: number
  shownTopLevelCount?: number
  fullList?: WorkspaceGlobPageSelector
  nextGlob?: WorkspaceGlobPageSelector | null
  scanComplete?: boolean
  scanLimited?: boolean
  skippedCount?: number
  retainedMatchCount?: number
  fullListUnavailable?: boolean
  sourceVersion?: string
  limited?: boolean
  url?: string
  finalUrl?: string
  title?: string
  statusCode?: number
  sourceId?: string
  commandStatus?: string
  exitCode?: number | null
  reasonCode?: string
  windowsErrorCode?: number
  setupIssueCodes?: readonly string[]
  durationMs?: number
  approvalEvidence?: Readonly<HbsCommandApprovalEvidence>
  windowed?: boolean
  sizeBytes?: number
  offset?: number
  startLine?: number
  endLine?: number
  totalLines?: number
  hasMore?: boolean
  nextOffset?: number
  nextStartLine?: number
  matches?: RuntimeCapabilityGlobMatch[]
}

export interface RuntimeCapabilityGlobMatch {
  path: string
  basename: string
  kind: 'file' | 'directory'
  sizeBytes?: number
  modifiedTime?: string
}

export interface RuntimeCapabilityResultTranscriptInput {
  messageId: string
  chainItemId?: string
  executionId?: string
  capabilityId: string
  capabilityName: string
  capabilityKind?: string
  status: string
  ok: boolean
  recordedAt: number | string | Date
  output?: unknown
}

export interface RuntimeCapabilityResultTranscriptBuildOptions {
  contentCap?: number
  headChars?: number
  tailChars?: number
  commandOutputTailCap?: number
}

export interface RuntimeCapabilityHistoryToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  argumentsJson?: string
  status: 'completed' | 'failed'
  result?: string
  providerToolCallRef?: ProviderToolCallReference
}

export interface RuntimeCapabilityResultProjectionOptions {
  providerToolCallRef?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readTrimmedString(value: unknown, maxChars = 1024): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxChars) : undefined
}

function readRawString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function readResultState(value: unknown): RuntimeCapabilityResultState | undefined {
  return value === 'content' || value === 'content-cleared' ? value : undefined
}

function readTruncationReason(value: unknown): RuntimeCapabilityResultTruncationReason | undefined {
  return value === 'head_tail_cap'
    || value === 'source_truncated'
    || value === 'unsupported_capability'
    || value === 'empty_result'
    ? value
    : undefined
}

function readContentKind(value: unknown): RuntimeCapabilityModelVisibleResult['contentKind'] | undefined {
  return value === 'file_content'
    || value === 'search_matches'
    || value === 'filename_matches'
    || value === 'web_excerpt'
    || value === 'command_output_tail'
    || value === 'tool_error'
    || value === 'structured_result'
    ? value
    : undefined
}

function normalizeRecordedAt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : undefined
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback
}


function readSafeHttpUrl(value: unknown): string | undefined {
  return projectWebSourceUrl(readTrimmedString(value, 4096))
}

function readSafeCode(value: unknown): string | undefined {
  const text = readTrimmedString(value, 96)
  return text && /^[a-z0-9_:-]+$/i.test(text) ? text : undefined
}

function readSafeWebFetchSourceId(value: unknown): string | undefined {
  const text = readTrimmedString(value, 256)
  return text && /^web-source:[a-f0-9]{16}$/i.test(text) ? text : undefined
}

function readGlobMatchKind(value: unknown): RuntimeCapabilityGlobMatch['kind'] | undefined {
  return value === 'file' || value === 'directory' ? value : undefined
}

function readSafeIsoLikeString(value: unknown): string | undefined {
  const text = readTrimmedString(value, 128)
  if (!text) return undefined
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined
}

/** Let the filesystem owner retain the original before a history projection drops rows or cuts its text. */
export function globHistoryNeedsReadback(rows: readonly { path: string; basename: string; kind: string }[]): boolean {
  if (rows.length > GLOB_HISTORY_MATCH_LIMIT) return true
  for (const row of rows) {
    if (!readGlobHistoryPath(row.path, row.basename)) return true
  }
  return false
}

function readGlobMatches(value: unknown, maxMatches?: number): RuntimeCapabilityGlobMatch[] {
  if (!Array.isArray(value)) return []
  const matches: RuntimeCapabilityGlobMatch[] = []
  const limit = typeof maxMatches === 'number' && Number.isFinite(maxMatches) && maxMatches > 0
    ? Math.floor(maxMatches)
    : undefined
  for (const item of value) {
    if (!isRecord(item)) continue
    const basename = readRawString(item.basename)
    const path = readGlobHistoryPath(item.path, basename)
    const kind = readGlobMatchKind(item.kind)
    if (!path || !basename || !kind) continue
    matches.push({
      path,
      basename,
      kind,
      ...(readFiniteNumber(item.sizeBytes) !== undefined ? { sizeBytes: readFiniteNumber(item.sizeBytes) } : {}),
      ...(readSafeIsoLikeString(item.modifiedTime) ? { modifiedTime: readSafeIsoLikeString(item.modifiedTime) } : {}),
    })
    if (limit !== undefined && matches.length >= limit) break
  }
  return matches
}

function shownGlobTopLevelCount(matches: readonly RuntimeCapabilityGlobMatch[], root?: string): number {
  const prefix = root && root !== '.' ? root + '/' : ''
  const groups = new Set<string>()
  for (const { path } of matches) {
    const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path
    groups.add(relative.split('/', 1)[0]!)
  }
  return groups.size
}

function readData(output: unknown): Record<string, unknown> {
  if (!isRecord(output)) return {}
  return isRecord(output.data) ? output.data : output
}

function boundTextContent(
  value: string,
  options: RuntimeCapabilityResultTranscriptBuildOptions = {},
): {
  content: string
  contentLength: number
  truncated: boolean
  truncationReason?: RuntimeCapabilityResultTruncationReason
} {
  const explicitCap = typeof options.contentCap === 'number' && Number.isFinite(options.contentCap) && options.contentCap > 0
    ? Math.floor(options.contentCap)
    : undefined
  if (explicitCap === undefined || value.length <= explicitCap) {
    return {
      content: value,
      contentLength: value.length,
      truncated: false,
    }
  }
  const contentCap = explicitCap

  const marker = '\n...[truncated]...\n'
  const available = contentCap - marker.length
  if (available <= 0) {
    return {
      content: value.slice(0, contentCap),
      contentLength: value.length,
      truncated: true,
      truncationReason: 'head_tail_cap',
    }
  }

  const preferredHead = Math.min(
    normalizePositiveInt(options.headChars, RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_DEFAULT_HEAD_CHARS),
    available,
  )
  const preferredTail = Math.min(
    normalizePositiveInt(options.tailChars, RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_DEFAULT_TAIL_CHARS),
    Math.max(0, available - preferredHead),
  )
  const spare = Math.max(0, available - preferredHead - preferredTail)
  const headChars = preferredHead + spare
  const tailChars = preferredTail

  return {
    content: `${value.slice(0, headChars)}${marker}${tailChars > 0 ? value.slice(-tailChars) : ''}`,
    contentLength: value.length,
    truncated: true,
    truncationReason: 'head_tail_cap',
  }
}

function boundCommandOutputTail(
  value: string,
  options: RuntimeCapabilityResultTranscriptBuildOptions = {},
) {
  const terminalText = sanitizeRuntimeCommandTerminalText(value)
  const explicitCap = typeof options.commandOutputTailCap === 'number'
    && Number.isFinite(options.commandOutputTailCap)
    && options.commandOutputTailCap > 0
    ? Math.floor(options.commandOutputTailCap)
    : undefined
  if (explicitCap === undefined || terminalText.length <= explicitCap) {
    return {
      content: terminalText,
      contentLength: terminalText.length,
      truncated: false,
    }
  }
  const contentCap = explicitCap
  const marker = '[output tail truncated]\n'
  const tailChars = Math.max(0, contentCap - marker.length)
  return {
    content: `${marker}${tailChars > 0 ? terminalText.slice(-tailChars) : ''}`.slice(0, contentCap),
    contentLength: terminalText.length,
    truncated: true,
    truncationReason: 'head_tail_cap' as const,
  }
}

function baseRecord(input: RuntimeCapabilityResultTranscriptInput): Omit<
  RuntimeCapabilityModelVisibleResult,
  'resultState' | 'truncated'
> {
  const messageId = readTrimmedString(input.messageId)
  const capabilityId = readTrimmedString(input.capabilityId)
  const rawCapabilityName = readTrimmedString(input.capabilityName)
  const capabilityName = rawCapabilityName
    ? resolveCanonicalToolWireName(rawCapabilityName)
    : undefined
  const status = readTrimmedString(input.status)
  const recordedAt = normalizeRecordedAt(input.recordedAt)
  const chainItemId = readTrimmedString(input.chainItemId)
  const executionId = readTrimmedString(input.executionId)
  const capabilityKind = readTrimmedString(input.capabilityKind)
  if (!messageId || !capabilityId || !capabilityName || !status || recordedAt === undefined || (!chainItemId && !executionId)) {
    throw new Error('runtime capability result transcript requires durable identity fields')
  }
  return {
    schemaVersion: RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_SCHEMA_VERSION,
    type: 'runtime_capability_result',
    source: 'runtime_capability_execution',
    messageId,
    ...(chainItemId ? { chainItemId } : {}),
    ...(executionId ? { executionId } : {}),
    capabilityId,
    capabilityName,
    ...(capabilityKind ? { capabilityKind } : {}),
    status,
    ok: input.ok === true,
    recordedAt,
  }
}

function contentClearedRecord(
  base: Omit<RuntimeCapabilityModelVisibleResult, 'resultState' | 'truncated'>,
  reason: RuntimeCapabilityResultTruncationReason,
  marker = 'Runtime capability result content cleared from durable transcript.',
): RuntimeCapabilityModelVisibleResult {
  return {
    ...base,
    resultState: 'content-cleared',
    truncated: true,
    truncationReason: reason,
    marker,
  }
}

function pathNotFoundErrorRecord(
  base: Omit<RuntimeCapabilityModelVisibleResult, 'resultState' | 'truncated'>,
  output: Record<string, unknown>,
  options?: RuntimeCapabilityResultTranscriptBuildOptions,
): RuntimeCapabilityModelVisibleResult | null {
  if (base.ok || !isRecord(output.error)) return null
  if (readSafeCode(output.error.code) !== 'path_not_found') return null
  const message = readRawString(output.error.message)
  if (message === undefined) return null
  const bounded = boundTextContent(message, options)
  return {
    ...base,
    resultState: 'content',
    contentKind: 'tool_error',
    content: bounded.content,
    contentLength: bounded.contentLength,
    truncated: bounded.truncated,
    ...(bounded.truncationReason ? { truncationReason: bounded.truncationReason } : {}),
    reasonCode: 'path_not_found',
  }
}

function readFileSourceVersion(value: unknown): string | undefined {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value) ? value : undefined
}

function readRangeContinuation(value: unknown) {
  if (!isRecord(value)) return undefined
  const offset = readFiniteNumber(value.offset)
  if (offset === undefined) return undefined
  return { path: readSafeRelativePath(value.path), offset, limit: readFiniteNumber(value.limit),
    column_offset: readFiniteNumber(value.column_offset), column_limit: readFiniteNumber(value.column_limit),
    source_version: readFileSourceVersion(value.source_version) }
}

function fileReadRecord(
  base: Omit<RuntimeCapabilityModelVisibleResult, 'resultState' | 'truncated'>,
  data: Record<string, unknown>,
  options?: RuntimeCapabilityResultTranscriptBuildOptions,
): RuntimeCapabilityModelVisibleResult {
  const ranges = Array.isArray(data.ranges) ? data.ranges.filter(isRecord) : undefined
  const safePath = readSafeRelativePath(data.path)
  const content = readRawString(data.content)
    ?? (ranges && JSON.stringify(ranges.map(range => ({
      offset: readFiniteNumber(range.offset), limit: readFiniteNumber(range.limit), startLine: readFiniteNumber(range.startLine),
      endLine: readFiniteNumber(range.endLine), content: readRawString(range.content), nextRead: readRangeContinuation(range.nextRead),
      omittedReads: Array.isArray(range.omittedReads) ? range.omittedReads.map(readRangeContinuation).filter(Boolean) : undefined,
    }))))
    ?? (data.missing === true
      ? JSON.stringify({ missing: true, ...(safePath ? { path: safePath } : {}) })
      : data.format === 'notebook' && Array.isArray(data.cells)
        ? JSON.stringify({
            format: 'notebook',
            ...(safePath ? { path: safePath } : {}),
            ...(readFiniteNumber(data.totalCells) !== undefined ? { totalCells: readFiniteNumber(data.totalCells) } : {}),
            ...(readFiniteNumber(data.start) !== undefined ? { start: readFiniteNumber(data.start) } : {}),
            cells: data.cells,
            ...(readRangeContinuation(data.nextRead) ? { nextRead: readRangeContinuation(data.nextRead) } : {}),
          })
        : undefined)
  if (content === undefined) {
    return contentClearedRecord(base, 'empty_result')
  }
  const bounded = boundTextContent(content, options)
  const sourceTruncated = readBoolean(data.truncated) === true
    || readBoolean(data.truncatedByWindowLimit) === true || ranges?.some(range => range.contentTruncated === true) === true
  const nextOffset = readFiniteNumber(data.nextOffset)
  const windowed = readBoolean(data.windowed) ?? (
    sourceTruncated || nextOffset !== undefined ? true : undefined
  )
  return {
    ...base,
    resultState: 'content',
    contentKind: 'file_content',
    ...(ranges ? { sourceVersion: readFileSourceVersion(data.sourceVersion) } : {}),
    content: bounded.content,
    contentLength: bounded.contentLength,
    truncated: bounded.truncated || sourceTruncated,
    ...(bounded.truncationReason ? { truncationReason: bounded.truncationReason } : sourceTruncated ? { truncationReason: 'source_truncated' as const } : {}),
    ...(readSafeRelativePath(data.path) ? { path: readSafeRelativePath(data.path) } : {}),
    ...(windowed !== undefined ? { windowed } : {}),
    ...(readFiniteNumber(data.sizeBytes) !== undefined ? { sizeBytes: readFiniteNumber(data.sizeBytes) } : {}),
    ...(readFiniteNumber(data.offset) !== undefined ? { offset: readFiniteNumber(data.offset) } : {}),
    ...(readFiniteNumber(data.startLine) !== undefined ? { startLine: readFiniteNumber(data.startLine) } : {}),
    ...(readFiniteNumber(data.endLine) !== undefined ? { endLine: readFiniteNumber(data.endLine) } : {}),
    ...(readFiniteNumber(data.totalLines) !== undefined ? { totalLines: readFiniteNumber(data.totalLines) } : {}),
    ...(readBoolean(data.hasMore) !== undefined ? { hasMore: readBoolean(data.hasMore) } : {}),
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(readFiniteNumber(data.nextStartLine) !== undefined ? { nextStartLine: readFiniteNumber(data.nextStartLine) } : {}),
  }
}

function grepReadbackFields(data: Record<string, unknown>, clipped: boolean) {
  const outputMode = data.outputMode
  if (typeof data.scanComplete !== 'boolean' || (outputMode !== 'content' && outputMode !== 'count' && outputMode !== 'files_with_matches')) return {}
  const page = readGrepPageSelector(data.page)
  const next = clipped && page ? narrowGrepPage(page) : readGrepPageSelector(data.nextGrep)
  const reason = readSafeCode(data.scanTruncationReason ?? data.truncationReason)
  return {
    outputMode, scanComplete: data.scanComplete, fileCount: readFiniteNumber(data.fileCount),
    skippedCount: readFiniteNumber(data.skippedCount), binaryMatchCount: readFiniteNumber(data.binaryMatchCount),
    ...(page ? { page } : {}), ...(next ? { nextGrep: next } : data.nextGrep === null ? { nextGrep: null } : {}),
    ...(!data.scanComplete && reason && reason !== 'source_truncated' && reason !== 'head_tail_cap' ? { scanTruncationReason: reason } : {}),
  } as const
}

function grepRecord(
  base: Omit<RuntimeCapabilityModelVisibleResult, 'resultState' | 'truncated'>,
  data: Record<string, unknown>,
  options?: RuntimeCapabilityResultTranscriptBuildOptions,
): RuntimeCapabilityModelVisibleResult {
  const matches = Array.isArray(data.matches)
    ? data.matches.filter((match): match is string => typeof match === 'string')
    : []
  const counts = data.outputMode === 'count' && Array.isArray(data.counts) ? data.counts.flatMap(item => {
    if (!isRecord(item)) return []
    const path = readSafeRelativePath(item.path)
    // Retain counts for authorized external files without exposing an absolute Host path in the transcript.
    const count = readFiniteNumber(item.count)
    return count === undefined && item.binary !== true ? [] : [{ path, ...(item.binary === true ? { binary: true } : { count }) }]
  }) : undefined
  const pagedFiles = data.outputMode === 'files_with_matches' && typeof data.scanComplete === 'boolean'
  const filenames = pagedFiles ? matches.flatMap(path => readSafeRelativePath(path) ?? []) : matches
  const rows = data.outputMode === 'content' && Array.isArray(data.rows) ? data.rows.flatMap(value => {
    const row = readGrepContentRow(value)
    return row ? [{ ...row, path: readSafeRelativePath(row.path) }] : []
  }) : undefined
  const content = rows ? JSON.stringify(rows) : counts ? JSON.stringify(counts) : filenames.join('\n')
  const bounded = boundTextContent(content, options)
  const clipped = bounded.truncated || filenames.length < matches.length || Boolean(data.page && (counts ?? rows)?.some(row => !row.path))
  const sourceTruncated = readBoolean(data.truncated) === true
    || readBoolean(data.limited) === true
  const pattern = readTrimmedString(data.pattern, 512)
    ?? readTrimmedString(data.query, 512)
  return {
    ...base,
    ...grepReadbackFields(data, clipped),
    resultState: 'content',
    contentKind: 'search_matches',
    content: bounded.content,
    contentLength: bounded.contentLength,
    truncated: clipped || sourceTruncated,
    ...(bounded.truncationReason ? { truncationReason: bounded.truncationReason } : clipped || sourceTruncated ? { truncationReason: 'source_truncated' as const } : {}),
    ...(readSafeRelativePath(data.path) ? { path: readSafeRelativePath(data.path) } : {}),
    ...(pattern ? { query: pattern } : {}),
    ...(counts ? { countUnit: data.countUnit === 'matches' ? 'matches' as const : 'lines' as const, fileCount: readFiniteNumber(data.fileCount) ?? counts.length }
      : pagedFiles ? { fileCount: matches.length }
      : { matchCount: readFiniteNumber(data.matchCount) ?? matches.length }),
    ...(readBoolean(data.truncated) !== undefined
      ? { limited: readBoolean(data.truncated) }
      : readBoolean(data.limited) !== undefined
        ? { limited: readBoolean(data.limited) }
        : {}),
  }
}

function globReadbackFields(data: Record<string, unknown>, clipped = false) {
  const fullList = readGlobPageSelector(data.fullList)
  const next = clipped ? readGlobPageSelector(data.historyNextGlob) ?? readGlobPageSelector(data.page) : readGlobPageSelector(data.nextGlob)
  return {
    ...(fullList ? { fullList } : {}),
    ...(data.fullListUnavailable === true ? { fullListUnavailable: true } : {}),
    ...(next ? { nextGlob: next } : data.nextGlob === null ? { nextGlob: null } : {}),
    ...(typeof data.scanComplete === 'boolean' ? { scanComplete: data.scanComplete } : {}),
    ...(typeof data.scanLimited === 'boolean' ? { scanLimited: data.scanLimited } : {}),
    ...(typeof data.skippedCount === 'number' && Number.isSafeInteger(data.skippedCount) ? { skippedCount: data.skippedCount } : {}),
    ...(typeof data.retainedMatchCount === 'number' && Number.isSafeInteger(data.retainedMatchCount) ? { retainedMatchCount: data.retainedMatchCount } : {}),
  }
}

function globFilesRecord(
  base: Omit<RuntimeCapabilityModelVisibleResult, 'resultState' | 'truncated'>,
  data: Record<string, unknown>,
  options?: RuntimeCapabilityResultTranscriptBuildOptions,
): RuntimeCapabilityModelVisibleResult {
  const matches = readGlobMatches(data.matches, GLOB_HISTORY_MATCH_LIMIT)
  const byDirectory = data.preview === 'by_directory'
  const clipped = Array.isArray(data.matches) && matches.length < data.matches.length
  const root = readSafeRelativePath(data.path)
  const content = matches.length
    ? matches.map((match) => `${match.kind}:${match.path}`).join('\n')
    : (data.truncated === true || (readFiniteNumber(data.matchCount) ?? 0) > 0) ? 'No paths retained in this preview' : 'No files found'
  const bounded = boundTextContent(content, options)
  const sourceTruncated = readBoolean(data.truncated) === true || clipped
  return {
    ...base,
    ...globReadbackFields(data, clipped),
    ...(byDirectory ? { preview: 'by_directory', observedTopLevelCount: readFiniteNumber(data.observedTopLevelCount),
      shownTopLevelCount: shownGlobTopLevelCount(matches, root) } : {}),
    resultState: 'content',
    contentKind: 'filename_matches',
    content: bounded.content,
    contentLength: bounded.contentLength,
    truncated: bounded.truncated || sourceTruncated,
    ...(bounded.truncationReason ? { truncationReason: bounded.truncationReason } : sourceTruncated ? { truncationReason: 'source_truncated' as const } : {}),
    ...(root ? { path: root } : {}),
    ...(readTrimmedString(data.pattern, 512) ? { query: readTrimmedString(data.pattern, 512) } : {}),
    matchCount: readFiniteNumber(data.matchCount) ?? matches.length,
    ...(readBoolean(data.truncated) !== undefined ? { limited: readBoolean(data.truncated) } : {}),
    matches,
  }
}

function webFetchRecord(
  base: Omit<RuntimeCapabilityModelVisibleResult, 'resultState' | 'truncated'>,
  data: Record<string, unknown>,
  options?: RuntimeCapabilityResultTranscriptBuildOptions,
): RuntimeCapabilityModelVisibleResult {
  const excerpt = readRawString(data.excerpt)
  if (excerpt === undefined) {
    return contentClearedRecord(base, 'empty_result')
  }
  const bounded = boundTextContent(excerpt, options)
  const sourceTruncated = readBoolean(data.truncated) === true
  return {
    ...base,
    resultState: 'content',
    contentKind: 'web_excerpt',
    content: bounded.content,
    contentLength: bounded.contentLength,
    truncated: bounded.truncated || sourceTruncated,
    ...(bounded.truncationReason ? { truncationReason: bounded.truncationReason } : sourceTruncated ? { truncationReason: 'source_truncated' as const } : {}),
    ...(readSafeHttpUrl(data.url) ? { url: readSafeHttpUrl(data.url) } : {}),
    ...(readSafeHttpUrl(data.finalUrl) ? { finalUrl: readSafeHttpUrl(data.finalUrl) } : {}),
    ...(readTrimmedString(data.title, 512) ? { title: readTrimmedString(data.title, 512) } : {}),
    ...(readFiniteNumber(data.statusCode) !== undefined ? { statusCode: readFiniteNumber(data.statusCode) } : {}),
    ...(readSafeWebFetchSourceId(data.sourceId) ? { sourceId: readSafeWebFetchSourceId(data.sourceId) } : {}),
  }
}

function runCommandRecord(
  base: Omit<RuntimeCapabilityModelVisibleResult, 'resultState' | 'truncated'>,
  data: Record<string, unknown>,
  options?: RuntimeCapabilityResultTranscriptBuildOptions,
): RuntimeCapabilityModelVisibleResult {
  const setupDiagnostics = projectWindowsCommandSandboxSetupDiagnostics(data)
  const approvalEvidence = projectHbsCommandApprovalEvidence(data.approvalEvidence)
  const core = {
    ...base,
    ...(readTrimmedString(data.status, 128) ? { commandStatus: readTrimmedString(data.status, 128) } : {}),
    ...(data.exitCode === null || typeof data.exitCode === 'number' ? { exitCode: data.exitCode as number | null } : {}),
    ...(readSafeCode(data.reasonCode) ? { reasonCode: readSafeCode(data.reasonCode) } : {}),
    ...(setupDiagnostics ?? {}),
    ...(readFiniteNumber(data.duration) !== undefined ? { durationMs: readFiniteNumber(data.duration) } : {}),
    ...(approvalEvidence ? { approvalEvidence } : {}),
  }
  const outputTail = readRawString(data.outputTailPreview) ?? readRawString(data.output)
  if (outputTail === undefined) {
    return contentClearedRecord(core, 'empty_result')
  }
  const bounded = boundCommandOutputTail(outputTail, options)
  return {
    ...core,
    resultState: 'content',
    contentKind: 'command_output_tail',
    content: bounded.content,
    contentLength: bounded.contentLength,
    truncated: bounded.truncated,
    ...(bounded.truncationReason ? { truncationReason: bounded.truncationReason } : {}),
  }
}

function serializeGenericCapabilityContent(output: unknown, data: Record<string, unknown>): string | undefined {
  if (output === undefined || output === null) return undefined
  if (typeof output === 'string') return output
  const directText = readRawString(data.content)
    ?? readRawString(data.text)
    ?? readRawString(data.output)
    ?? readRawString(data.message)
  if (directText !== undefined && Object.keys(data).length <= 2) {
    return directText
  }
  try {
    return JSON.stringify(isRecord(output) ? output : data)
  } catch {
    return directText
  }
}

function genericCapabilityRecord(
  base: Omit<RuntimeCapabilityModelVisibleResult, 'resultState' | 'truncated'>,
  output: unknown,
  data: Record<string, unknown>,
  options?: RuntimeCapabilityResultTranscriptBuildOptions,
): RuntimeCapabilityModelVisibleResult {
  const content = serializeGenericCapabilityContent(output, data)
  if (content === undefined) {
    return contentClearedRecord(base, 'empty_result')
  }
  const bounded = boundTextContent(content, options)
  const sourceTruncated = readBoolean(data.truncated) === true
  return {
    ...base,
    resultState: 'content',
    contentKind: base.ok ? 'structured_result' : 'tool_error',
    content: bounded.content,
    contentLength: bounded.contentLength,
    truncated: bounded.truncated || sourceTruncated,
    ...(bounded.truncationReason
      ? { truncationReason: bounded.truncationReason }
      : sourceTruncated
        ? { truncationReason: 'source_truncated' as const }
        : {}),
    ...(readSafeCode(data.reasonCode) ? { reasonCode: readSafeCode(data.reasonCode) } : {}),
  }
}

export function buildRuntimeCapabilityModelVisibleResult(
  input: RuntimeCapabilityResultTranscriptInput,
  options?: RuntimeCapabilityResultTranscriptBuildOptions,
): RuntimeCapabilityModelVisibleResult {
  const base = baseRecord(input)
  const data = readData(input.output)
  const pathError = pathNotFoundErrorRecord(base, data, options)
  if (pathError) return pathError
  switch (base.capabilityName) {
    case 'read':
    case 'file_read':
      return fileReadRecord(base, data, options)
    case 'grep':
    case 'search_files':
      return grepRecord(base, data, options)
    case 'glob':
    case 'glob_files':
      return globFilesRecord(base, data, options)
    case 'web_fetch':
      return webFetchRecord(base, data, options)
    case 'exec_command':
    case 'shell_command':
    case 'bash':
      return runCommandRecord(base, data, options)
    default:
      return genericCapabilityRecord(base, input.output, data, options)
  }
}

function assignString<T extends keyof RuntimeCapabilityModelVisibleResult>(
  target: Partial<RuntimeCapabilityModelVisibleResult>,
  source: Record<string, unknown>,
  key: T,
  maxChars = 1024,
) {
  const value = readTrimmedString(source[key], maxChars)
  if (value) {
    target[key] = value as RuntimeCapabilityModelVisibleResult[T]
  }
}

function assignNumber<T extends keyof RuntimeCapabilityModelVisibleResult>(
  target: Partial<RuntimeCapabilityModelVisibleResult>,
  source: Record<string, unknown>,
  key: T,
) {
  const value = readFiniteNumber(source[key])
  if (value !== undefined) {
    target[key] = value as RuntimeCapabilityModelVisibleResult[T]
  }
}

function assignBoolean<T extends keyof RuntimeCapabilityModelVisibleResult>(
  target: Partial<RuntimeCapabilityModelVisibleResult>,
  source: Record<string, unknown>,
  key: T,
) {
  const value = readBoolean(source[key])
  if (value !== undefined) {
    target[key] = value as RuntimeCapabilityModelVisibleResult[T]
  }
}

function assignSafeRelativePath<T extends keyof RuntimeCapabilityModelVisibleResult>(
  target: Partial<RuntimeCapabilityModelVisibleResult>,
  source: Record<string, unknown>,
  key: T,
) {
  const value = readSafeRelativePath(source[key])
  if (value) {
    target[key] = value as RuntimeCapabilityModelVisibleResult[T]
  }
}

function assignSafeHttpUrl<T extends keyof RuntimeCapabilityModelVisibleResult>(
  target: Partial<RuntimeCapabilityModelVisibleResult>,
  source: Record<string, unknown>,
  key: T,
) {
  const value = readSafeHttpUrl(source[key])
  if (value) {
    target[key] = value as RuntimeCapabilityModelVisibleResult[T]
  }
}

export function parseRuntimeCapabilityModelVisibleResult(
  value: unknown,
  options?: RuntimeCapabilityResultTranscriptBuildOptions,
): RuntimeCapabilityModelVisibleResult | null {
  if (!isRecord(value)) return null
  if (value.schemaVersion !== RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_SCHEMA_VERSION) return null
  if (value.type !== 'runtime_capability_result') return null
  if (value.source !== 'runtime_capability_execution') return null

  const messageId = readTrimmedString(value.messageId)
  const capabilityId = readTrimmedString(value.capabilityId)
  const rawCapabilityName = readTrimmedString(value.capabilityName)
  const capabilityName = rawCapabilityName
    ? resolveCanonicalToolWireName(rawCapabilityName)
    : undefined
  const status = readTrimmedString(value.status)
  const ok = readBoolean(value.ok)
  const recordedAt = readFiniteNumber(value.recordedAt)
  const resultState = readResultState(value.resultState)
  const truncated = readBoolean(value.truncated)
  const chainItemId = readTrimmedString(value.chainItemId)
  const executionId = readTrimmedString(value.executionId)
  if (!messageId || !capabilityId || !capabilityName || !status || ok === undefined || recordedAt === undefined || !resultState || truncated === undefined || (!chainItemId && !executionId)) {
    return null
  }
  if (resultState === 'content' && typeof value.content !== 'string') {
    return null
  }
  if (resultState === 'content-cleared' && !readTrimmedString(value.marker, 512)) {
    return null
  }

  const parsed: Partial<RuntimeCapabilityModelVisibleResult> = {
    schemaVersion: RUNTIME_CAPABILITY_RESULT_TRANSCRIPT_SCHEMA_VERSION,
    type: 'runtime_capability_result',
    source: 'runtime_capability_execution',
    messageId,
    capabilityId,
    capabilityName,
    status,
    ok,
    recordedAt,
    resultState,
    truncated,
  }
  if (chainItemId) parsed.chainItemId = chainItemId
  if (executionId) parsed.executionId = executionId
  assignString(parsed, value, 'capabilityKind')
  const contentKind = readContentKind(value.contentKind)
  if (contentKind) parsed.contentKind = contentKind
  const truncationReason = readTruncationReason(value.truncationReason)
  if (truncationReason) parsed.truncationReason = truncationReason
  if (resultState === 'content') {
    const bounded = contentKind === 'command_output_tail'
      ? boundCommandOutputTail(value.content as string, options)
      : boundTextContent(value.content as string, options)
    parsed.content = bounded.content
    parsed.contentLength = readFiniteNumber(value.contentLength) ?? bounded.contentLength
    if (bounded.truncated) {
      parsed.truncated = true
      parsed.truncationReason = 'head_tail_cap'
    }
  } else {
    assignString(parsed, value, 'marker', 512)
    assignNumber(parsed, value, 'contentLength')
  }
  assignSafeRelativePath(parsed, value, 'path')
  assignString(parsed, value, 'query', 512)
  assignNumber(parsed, value, 'matchCount')
  if (parsed.capabilityName === 'grep' || parsed.capabilityName === 'search_files') {
    Object.assign(parsed, grepReadbackFields(value, parsed.truncationReason === 'head_tail_cap'))
  }
  if (parsed.capabilityName === 'glob' || parsed.capabilityName === 'glob_files') Object.assign(parsed, globReadbackFields(value))
  if (value.countUnit === 'lines' || value.countUnit === 'matches') {
    parsed.countUnit = value.countUnit
    assignNumber(parsed, value, 'fileCount')
  }
  if (value.preview === 'by_directory') {
    parsed.preview = value.preview
    assignNumber(parsed, value, 'observedTopLevelCount')
  }
  const sourceVersion = readFileSourceVersion(value.sourceVersion)
  if (sourceVersion) parsed.sourceVersion = sourceVersion
  assignBoolean(parsed, value, 'limited')
  assignSafeHttpUrl(parsed, value, 'url')
  assignSafeHttpUrl(parsed, value, 'finalUrl')
  assignString(parsed, value, 'title', 512)
  assignNumber(parsed, value, 'statusCode')
  if (parsed.capabilityName === 'web_fetch') {
    const sourceId = readSafeWebFetchSourceId(value.sourceId)
    if (sourceId) parsed.sourceId = sourceId
  } else {
    assignString(parsed, value, 'sourceId', 256)
  }
  assignString(parsed, value, 'commandStatus', 128)
  if (value.exitCode === null || typeof value.exitCode === 'number') {
    parsed.exitCode = value.exitCode as number | null
  }
  assignString(parsed, value, 'reasonCode', 96)
  Object.assign(parsed, projectWindowsCommandSandboxSetupDiagnostics(value) ?? {})
  assignNumber(parsed, value, 'durationMs')
  if (
    parsed.capabilityName === 'exec_command'
    || parsed.capabilityName === 'shell_command'
    || parsed.capabilityName === 'bash'
  ) {
    const approvalEvidence = projectHbsCommandApprovalEvidence(value.approvalEvidence)
    if (approvalEvidence) parsed.approvalEvidence = approvalEvidence
  }
  assignBoolean(parsed, value, 'windowed')
  assignNumber(parsed, value, 'sizeBytes')
  assignNumber(parsed, value, 'offset')
  assignNumber(parsed, value, 'startLine')
  assignNumber(parsed, value, 'endLine')
  assignNumber(parsed, value, 'totalLines')
  assignBoolean(parsed, value, 'hasMore')
  assignNumber(parsed, value, 'nextOffset')
  assignNumber(parsed, value, 'nextStartLine')
  const matches = readGlobMatches(value.matches)
  if (parsed.preview === 'by_directory') parsed.shownTopLevelCount = shownGlobTopLevelCount(matches, parsed.path)
  if (matches.length > 0) {
    parsed.matches = matches
  }

  return parsed as RuntimeCapabilityModelVisibleResult
}

function runtimeResultIdentity(record: RuntimeCapabilityModelVisibleResult) {
  return [
    record.messageId,
    record.chainItemId ?? '',
    record.executionId ?? '',
    record.capabilityName,
    String(record.recordedAt),
  ].join('\u001f')
}

function stableHash(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function runtimeCapabilityProviderToolName(record: RuntimeCapabilityModelVisibleResult) {
  const canonicalEntry = getCanonicalToolRegistryEntry(record.capabilityName)
    ?? getCanonicalToolRegistryEntryByWireName(record.capabilityName)
  if (canonicalEntry) return resolveCanonicalToolWireName(record.capabilityName)
  if (record.capabilityKind === 'mcp.tool' || record.capabilityId.startsWith('mcp:')) {
    const serverId = /^mcp:(?:system|profile|workspace):(.+):[^:]+$/
      .exec(record.capabilityId)?.[1] ?? 'server'
    return createNativeMcpRuntimeToolName({
      serverId,
      toolName: record.capabilityName,
      capabilityId: record.capabilityId,
    })
  }
  return createNativeRuntimeToolName({
    toolName: record.capabilityName,
    capabilityId: record.capabilityId,
  })
}

export function projectRuntimeCapabilityResultToSyntheticToolCall(
  value: unknown,
  options?: RuntimeCapabilityResultProjectionOptions | number,
): RuntimeCapabilityHistoryToolCall {
  const record = parseRuntimeCapabilityModelVisibleResult(value)
  if (!record) {
    throw new Error('Cannot project invalid runtime capability model-visible result.')
  }
  const canonicalEntry = getCanonicalToolRegistryEntry(record.capabilityName)
    ?? getCanonicalToolRegistryEntryByWireName(record.capabilityName)
  const providerRecord = {
    ...record,
    capabilityId: canonicalEntry?.capabilityId ?? record.capabilityId,
    capabilityName: canonicalEntry?.wireName ?? record.capabilityName,
  }
  const projectionOptions = typeof options === 'number' ? undefined : options
  const referenceValidation = validateProviderToolCallReference(
    projectionOptions?.providerToolCallRef,
    {
      fieldPresent: Boolean(projectionOptions) && Object.prototype.hasOwnProperty.call(
        projectionOptions,
        'providerToolCallRef',
      ),
    },
  )
  if (referenceValidation.status === 'invalid') {
    throw new Error('Cannot project a malformed Provider tool-call reference.')
  }
  const providerToolCallRef = referenceValidation.status === 'valid'
    ? referenceValidation.reference
    : undefined
  if (providerToolCallRef) {
    return {
      id: providerToolCallRef.toolCallId,
      name: runtimeCapabilityProviderToolName(record),
      arguments: {},
      status: record.ok ? 'completed' : 'failed',
      providerToolCallRef,
    }
  }
  const identity = runtimeResultIdentity(record)
  return {
    id: `runtime_capability_result_${stableHash(identity)}`,
    name: runtimeCapabilityProviderToolName(record),
    arguments: {
      source: 'runtime_capability_execution',
      messageId: providerRecord.messageId,
      ...(providerRecord.chainItemId ? { chainItemId: providerRecord.chainItemId } : {}),
      ...(providerRecord.executionId ? { executionId: providerRecord.executionId } : {}),
      capabilityId: providerRecord.capabilityId,
      capabilityName: providerRecord.capabilityName,
      recordedAt: providerRecord.recordedAt,
      resultState: providerRecord.resultState,
    },
    status: record.ok ? 'completed' : 'failed',
    result: JSON.stringify(providerRecord),
  }
}
