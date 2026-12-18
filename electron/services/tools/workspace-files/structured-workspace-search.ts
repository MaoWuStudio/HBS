// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import {
  isRecord,
  withoutUndefined,
} from './structured-tool-arguments'
import { DEFAULT_GLOB_IGNORED_SEGMENTS, normalizeGlobPath } from './workspace-glob-pattern'
import {
  RecoveryPolicyError,
  createRuntimeRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import {
  NATIVE_RUNTIME_EXECUTOR_TOOL_NAMES_FOR_PROMPT,
  STRUCTURED_SEARCH_ERROR_BUFFER_BYTES,
  type StructuredWorkspaceDocumentProjection,
} from './structured-workspace-file-contracts'
import {
  compareWorkspaceDisplayOrder,
  formatStructuredReadPath,
  isAbsolutePathExcludedByDocumentPolicy,
} from './structured-workspace-path-support'
import {
  consumeStructuredTraversalEntry,
  createStructuredTraversalBudget,
  throwIfStructuredTraversalAborted,
  type StructuredTraversalBudget,
} from './structured-workspace-traversal'

export function isLikelyBinaryBuffer(bytes: Buffer) {
  return bytes.subarray(0, 8192).includes(0)
}

export type StructuredSearchFallbackState = {
  matches: string[]
  matchCount: number
  binaryMatchCount: number
  truncated: boolean
  emittedLines: Set<string>
}

export async function searchWorkspaceFallback(
  workspaceRoot: string,
  absolutePath: string,
  pattern: RegExp,
  maxResults: number,
  state: StructuredSearchFallbackState,
  policy: StructuredWorkspaceDocumentProjection,
  options: {
    projectAsAbsolute?: boolean
    globMatcher?: RegExp
    contextLines: number
    budget?: StructuredTraversalBudget
    depth?: number
  },
): Promise<StructuredTraversalBudget> {
  const budget = options.budget ?? createStructuredTraversalBudget()
  const depth = options.depth ?? 0
  if (state.truncated || !consumeStructuredTraversalEntry(budget, depth)) return budget
  const projectAsAbsolute = options.projectAsAbsolute === true
  const relativePath = formatStructuredReadPath(workspaceRoot, absolutePath, projectAsAbsolute)
  if (isAbsolutePathExcludedByDocumentPolicy(policy, workspaceRoot, absolutePath)) {
    return budget
  }
  // Never follow a symlink/junction during the fallback walk. The requested
  // root was canonically authorized, but a nested reparse point may target an
  // unrelated Host directory and would otherwise bypass that read authority.
  let stats: fs.Stats
  try {
    stats = await fs.promises.lstat(absolutePath)
  } catch {
    return budget
  }
  if (stats.isSymbolicLink()) return budget
  if (stats.isDirectory()) {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(absolutePath, { withFileTypes: true })
    } catch {
      return budget
    }
    for (const entry of entries.sort((left, right) => compareWorkspaceDisplayOrder(left.name, right.name))) {
      if (state.truncated || budget.exhausted) return budget
      if (DEFAULT_GLOB_IGNORED_SEGMENTS.has(entry.name.toLocaleLowerCase())) continue
      await searchWorkspaceFallback(
        workspaceRoot,
        path.join(absolutePath, entry.name),
        pattern,
        maxResults,
        state,
        policy,
        {
          ...options,
          projectAsAbsolute,
          budget,
          depth: depth + 1,
        },
      )
    }
    return budget
  }

  if (!stats.isFile()) return budget
  if (options.globMatcher && !options.globMatcher.test(normalizeGlobPath(relativePath))) {
    return budget
  }
  let bytes: Buffer
  try {
    bytes = await fs.promises.readFile(absolutePath)
  } catch {
    return budget
  }
  if (isLikelyBinaryBuffer(bytes)) {
    pattern.lastIndex = 0
    if (pattern.test(bytes.toString('latin1'))) {
      state.matchCount += 1
      if (state.matchCount > maxResults) {
        state.truncated = true
      } else {
        state.binaryMatchCount += 1
        state.matches.push(relativePath)
      }
    }
    return budget
  }

  const lines = bytes.toString('utf8').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    pattern.lastIndex = 0
    if (!pattern.test(lines[index])) continue
    state.matchCount += 1
    if (state.matchCount > maxResults) {
      state.truncated = true
      return budget
    }
    const firstLine = Math.max(0, index - options.contextLines)
    const lastLine = Math.min(lines.length - 1, index + options.contextLines)
    for (let lineIndex = firstLine; lineIndex <= lastLine; lineIndex += 1) {
      const key = `${relativePath}:${lineIndex + 1}`
      if (state.emittedLines.has(key)) continue
      state.emittedLines.add(key)
      state.matches.push(`${key}:${lines[lineIndex]}`)
    }
  }
  return budget
}

export interface StructuredSearchProcessResult {
  output: string
  limited: boolean
  truncationReason?: 'result-limit' | 'timeout' | 'output-limit' | 'traversal-limit'
}

export function runBoundedStructuredSearchProcess(input: {
  executablePath: string
  argv: string[]
  cwd: string
  maxResults: number
  countMode?: 'lines' | 'rg-json-matches' | 'nul-paths'
  /** Consume complete records without accumulating stdout. Return true after the requested coverage is exhausted. */
  consumeRecord?: (record: string) => boolean | Promise<boolean>
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<StructuredSearchProcessResult> {
  throwIfStructuredTraversalAborted(input.signal)
  if (input.timeoutMs !== undefined && input.timeoutMs <= 0) {
    return Promise.resolve({ output: '', limited: true, truncationReason: 'timeout' })
  }
  return new Promise((resolve, reject) => {
    const child = spawn(input.executablePath, input.argv, {
      cwd: input.cwd,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const output: string[] = []
    let stderr = ''
    let observedResults = 0
    const pendingRecord: string[] = []
    let settled = false
    let aborted = false
    let recordError: Error | undefined
    let truncationReason: StructuredSearchProcessResult['truncationReason']

    const cleanup = () => {
      clearTimeout(timeout)
      input.signal?.removeEventListener('abort', abort)
    }
    const finishResolve = (result: StructuredSearchProcessResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const finishReject = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const stopAfterBound = (reason: NonNullable<StructuredSearchProcessResult['truncationReason']>) => {
      truncationReason ??= reason
      child.kill()
    }
    const abort = () => {
      aborted = true
      child.kill()
    }
    let timeout: ReturnType<typeof setTimeout> | undefined
    if (input.timeoutMs !== undefined) {
      const deadline = Date.now() + input.timeoutMs
      const schedule = () => {
        const remaining = deadline - Date.now()
        if (remaining <= 0) { stopAfterBound('timeout'); return }
        timeout = setTimeout(schedule, Math.min(remaining, 2_147_483_647))
      }
      schedule()
    }

    input.signal?.addEventListener('abort', abort, { once: true })
    if (input.signal?.aborted) abort()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    const separator = input.countMode === 'nul-paths' ? '\0' : '\n'
    const acceptRecord = (record: string, terminated: boolean): boolean | Promise<boolean> => {
      if (input.consumeRecord) return input.consumeRecord(record)
      output.push(record, terminated ? separator : '')
      if (input.countMode === 'rg-json-matches') {
        try {
          const parsed: unknown = JSON.parse(record)
          if (isRecord(parsed) && parsed.type === 'match') observedResults += 1
        } catch {
          // Preserve complete diagnostic records for the caller's parser.
        }
      } else observedResults += 1
      // A complete extra record establishes truncation. Do not cut inside a
      // requested match, Unicode sequence or NUL-delimited filename.
      return observedResults > input.maxResults
    }
    // Pull stdout at the speed of the record consumer, including encrypted writes.
    const consumeOutput = async () => {
      for await (const chunk of child.stdout as AsyncIterable<string>) {
        if (settled || aborted || truncationReason) continue
        let start = 0
        for (let end = chunk.indexOf(separator); end !== -1; end = chunk.indexOf(separator, start)) {
          pendingRecord.push(chunk.slice(start, end))
          const record = pendingRecord.length === 1 ? pendingRecord[0]! : pendingRecord.join('')
          pendingRecord.length = 0
          const bound = acceptRecord(record, true)
          if (typeof bound === 'boolean' ? bound : await bound) stopAfterBound('result-limit')
          if (aborted || truncationReason) break
          start = end + separator.length
        }
        if (!aborted && !truncationReason && start < chunk.length) pendingRecord.push(chunk.slice(start))
      }
    }
    const consumed = consumeOutput().catch(error => {
      recordError = error instanceof Error ? error : new Error(String(error))
      child.kill()
    })
    child.stderr.on('data', (chunk: string) => {
      if (Buffer.byteLength(stderr, 'utf8') >= STRUCTURED_SEARCH_ERROR_BUFFER_BYTES) return
      stderr += chunk
      if (Buffer.byteLength(stderr, 'utf8') > STRUCTURED_SEARCH_ERROR_BUFFER_BYTES) {
        stderr = Buffer
          .from(stderr, 'utf8')
          .subarray(0, STRUCTURED_SEARCH_ERROR_BUFFER_BYTES)
          .toString('utf8')
      }
    })
    child.once('error', finishReject)
    child.once('close', async (status) => {
      await consumed
      if (aborted) {
        const error = Object.assign(new Error('search_files aborted'), { code: 'ABORT_ERR' })
        finishReject(error)
        return
      }
      if (recordError) { finishReject(recordError); return }
      if (truncationReason) {
        finishResolve({ output: output.join(''), limited: true, truncationReason })
        return
      }
      if (status === 0 || status === 1) {
        try { if (pendingRecord.length && await acceptRecord(pendingRecord.join(''), false)) stopAfterBound('result-limit') }
        catch (error) { finishReject(error); return }
        if (aborted) { finishReject(Object.assign(new Error('search_files aborted'), { code: 'ABORT_ERR' })); return }
        finishResolve({ output: output.join(''), limited: Boolean(truncationReason), ...(truncationReason ? { truncationReason } : {}) })
        return
      }
      finishReject(Object.assign(
        new Error(stderr.trim() || `ripgrep exited with status ${String(status)}`),
        { status, stderr },
      ))
    })
  })
}

export function decodeRipgrepJsonText(value: unknown) {
  if (!isRecord(value)) return undefined
  if (typeof value.text === 'string') return value.text
  if (typeof value.bytes === 'string') {
    try {
      return Buffer.from(value.bytes, 'base64').toString('utf8')
    } catch {
      return undefined
    }
  }
  return undefined
}

export async function isLikelyBinaryFile(absolutePath: string) {
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(absolutePath, 'r')
    const prefix = Buffer.alloc(8192)
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0)
    return isLikelyBinaryBuffer(prefix.subarray(0, bytesRead))
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export function parseStructuredRipgrepFileOutput<T extends { absolutePath: string; binary?: boolean }>(input: {
  output: string
  workspaceRoot: string
  observedRoot: string
  maxResults: number
  projectAsAbsolute: boolean
  policy: StructuredWorkspaceDocumentProjection
  resolveObservedPath: (observedAbsolutePath: string) => T | null
}, counting = false, onMatch?: (source: T, displayPath: string, count: number) => void) {
  const matches: string[] = []
  const counts: Array<{ path: string; count: number } | { path: string; binary: true }> = []
  const emittedPaths = new Set<string>()
  let binaryMatchCount = 0
  // Count output uses generated snapshot basenames: name NUL decimal LF. Drop any unfinished record.
  const records = input.output.split(counting ? '\n' : '\0')
  records.pop()
  for (const record of records) {
    let rawPath = record
    let count = 0
    if (counting) {
      const parsed = /^([^\0]+)\0(\d+)\r?$/u.exec(record)
      if (!parsed) throw new Error('Invalid ripgrep count record')
      count = Number(parsed[2])
      if (!Number.isSafeInteger(count)) throw new Error('Unrepresentable ripgrep count')
      rawPath = parsed[1]!
    }
    if (!rawPath) continue
    const observed = input.resolveObservedPath(path.resolve(input.observedRoot, rawPath))
    if (!observed || isAbsolutePathExcludedByDocumentPolicy(input.policy, input.workspaceRoot, observed.absolutePath)) continue
    const displayPath = formatStructuredReadPath(input.workspaceRoot, observed.absolutePath, input.projectAsAbsolute)
    if (emittedPaths.has(displayPath)) continue
    if (matches.length >= input.maxResults) break
    emittedPaths.add(displayPath)
    matches.push(displayPath)
    onMatch?.(observed, displayPath, count)
    if (observed.binary) binaryMatchCount += 1
    if (counting) counts.push(observed.binary ? { path: displayPath, binary: true } : { path: displayPath, count })
  }
  return { matches, fileCount: matches.length, binaryMatchCount, counts }
}

export async function parseStructuredRipgrepJsonOutput(input: {
  output: string
  workspaceRoot: string
  observedRoot?: string
  maxResults: number
  projectAsAbsolute: boolean
  policy: StructuredWorkspaceDocumentProjection
  resolveObservedPath?: (observedAbsolutePath: string) => Readonly<{
    absolutePath: string
    binary?: boolean
  }> | null
}) {
  const matches: string[] = []
  const emittedBinaryPaths = new Set<string>()
  const binaryByAbsolutePath = new Map<string, boolean>()
  let observedMatches = 0
  let binaryMatchCount = 0

  for (const line of input.output.split(/\r?\n/)) {
    if (!line.trim()) continue
    let record: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (!isRecord(parsed) || !isRecord(parsed.data)) continue
      record = parsed
    } catch {
      continue
    }
    if (record.type !== 'match' && record.type !== 'context') continue
    const data = record.data as Record<string, unknown>
    const rawPath = decodeRipgrepJsonText(data.path)
    if (!rawPath) continue
    const observedAbsolutePath = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(input.observedRoot ?? input.workspaceRoot, rawPath)
    const observed = input.resolveObservedPath?.(observedAbsolutePath)
    if (input.resolveObservedPath && !observed) continue
    const absolutePath = observed?.absolutePath ?? observedAbsolutePath
    if (isAbsolutePathExcludedByDocumentPolicy(input.policy, input.workspaceRoot, absolutePath)) {
      continue
    }

    if (record.type === 'match') {
      observedMatches += 1
      if (observedMatches > input.maxResults) continue
    } else if (observedMatches > input.maxResults) {
      continue
    }

    let binary = binaryByAbsolutePath.get(absolutePath)
    if (binary === undefined) {
      binary = observed?.binary ?? await isLikelyBinaryFile(observedAbsolutePath)
      binaryByAbsolutePath.set(absolutePath, binary)
    }
    const displayPath = formatStructuredReadPath(
      input.workspaceRoot,
      absolutePath,
      input.projectAsAbsolute,
    )
    if (binary) {
      if (record.type === 'match' && !emittedBinaryPaths.has(displayPath)) {
        emittedBinaryPaths.add(displayPath)
        binaryMatchCount += 1
        matches.push(displayPath)
      }
      continue
    }

    const rawText = decodeRipgrepJsonText(data.lines)
    if (rawText === undefined) continue
    const startingLine = typeof data.line_number === 'number'
      ? Math.max(1, Math.trunc(data.line_number))
      : 1
    const lines = rawText.replace(/\r?\n$/, '').split(/\r?\n/)
    lines.forEach((text, index) => {
      matches.push(`${displayPath}:${startingLine + index}:${text}`)
    })
  }

  return {
    matches,
    matchCount: Math.min(observedMatches, input.maxResults),
    binaryMatchCount,
  }
}

export function normalizeExecFileErrorText(value: unknown) {
  if (typeof value === 'string') {
    return value
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('utf-8')
  }
  return undefined
}

export function compactSearchErrorText(value: unknown) {
  const text = normalizeExecFileErrorText(value)?.trim()
  if (!text) {
    return undefined
  }
  return text.length > 500 ? `${text.slice(0, 500)}...` : text
}

export function searchFilesRecoveryError(input: {
  code: 'grep_invalid_pattern' | 'grep_failed'
  relativePath: string
  pattern: string
  message: string
  modelInstruction: string
  ripgrepExitStatus?: number
  ripgrepErrorCode?: string
  ripgrepStderr?: string
}) {
  const { searchFiles, runCommand } = NATIVE_RUNTIME_EXECUTOR_TOOL_NAMES_FOR_PROMPT
  return new RecoveryPolicyError(
    createRuntimeRecoveryPolicy({
      code: input.code,
      kind: 'tool_precondition_failed',
      scope: 'filesystem',
      severity: input.code === 'grep_invalid_pattern' ? 'warning' : 'error',
      retryable: true,
      action: 'fix_search_query_then_retry',
      title: 'Grep needs a valid regular expression',
      summary: input.message,
      modelInstruction: input.modelInstruction,
      suggestedArgs: {
        path: input.relativePath,
        pattern: '<valid ripgrep regex or escaped literal>',
      },
      suggestions: [
        `Retry ${searchFiles} with a valid ripgrep-compatible regex.`,
        'Escape regex metacharacters when searching for literal punctuation.',
        `Do not switch to ${runCommand}, PowerShell, cmd, bash, node, or shell redirection as a fallback for workspace search.`,
      ],
      details: withoutUndefined({
        toolName: 'search_files',
        path: input.relativePath,
        pattern: input.pattern,
        ripgrepExitStatus: input.ripgrepExitStatus,
        ripgrepErrorCode: input.ripgrepErrorCode,
        ripgrepStderr: input.ripgrepStderr,
      }),
      ui: {
        tone: input.code === 'grep_invalid_pattern' ? 'warning' : 'error',
        title: 'Grep pattern needs attention',
        nextStep: `Retry ${searchFiles} with an escaped literal or a valid regex.`,
      },
    }),
    { message: input.message },
  )
}
