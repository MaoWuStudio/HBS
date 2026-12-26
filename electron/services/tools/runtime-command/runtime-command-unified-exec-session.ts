// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from 'node:crypto'
import path from 'node:path'

import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { normalizeWriteStdinInput, UNIFIED_EXEC_DEFAULT_MAX_OUTPUT_TOKENS, type WriteStdinInput } from '@shared/commands/unifiedExecToolContract'
import type { ProviderNeutralCommandTaskControl } from './runtime-command-task-control-adapter'
import { acknowledgeRuntimeCommandTaskNotifications } from './runtime-task-notification-queue'
import { isProviderNeutralCommandPrivateTaskScope } from './provider-neutral-command-task-scope'
import type { SandboxCommandTaskOutput } from './sandbox-command-task-manager'

interface UnifiedExecSessionBinding {
  readonly sessionId: number
  readonly chatSessionId: string
  readonly taskId: string
  readonly scopeKey: string
  readonly taskKey: string
  outputOffset: number
  omittedEndOffset?: number
  retainOutput: boolean
  pending?: Promise<void>
}

export interface RuntimeCommandUnifiedExecOutputWindow extends SandboxCommandTaskOutput {
  readonly omittedBytes?: number
  readonly tailStartOffset?: number
}

/** Maximum bytes in one source read. The retained log may span any number of pages. */
export const RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES = 1024 * 1024

const MIN_SETTLED_HEAD_TAIL_PAGE_BYTES = 512
const UTF8_BOUNDARY_SLACK_BYTES = 4

function outputPageBytes(maxTokens: number, outputLimit = RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES) {
  return Math.min(RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES, outputLimit, maxTokens * 4)
}

export function formatRuntimeCommandUnifiedExecMiddleOmissionMarker(
  omittedBytes: number,
  headEndOffset: number,
  tailStartOffset: number,
): string {
  return `\n... [${omittedBytes} bytes omitted (offset ${headEndOffset}..${tailStartOffset}); pass read_output to control_command to read middle output] ...\n`
}

/** Size the source read before decoding so the cursor follows the delivered log range. */
export async function readRuntimeCommandUnifiedExecOutputPage(
  read: (offset: number, limit: number) => Promise<Readonly<SandboxCommandTaskOutput>>,
  offset: number,
  maxTokens: number,
  outputLimit?: number,
) {
  const pageBytes = outputPageBytes(maxTokens, outputLimit)
  const output = await read(offset, Math.max(1, pageBytes))
  return pageBytes === 0 ? { ...output, data: '', nextOffset: Math.min(offset, output.totalBytes) } : output
}

/**
 * When a foreground command has already settled and its complete retained log
 * exceeds the initial page budget, return symmetric head + tail slices within
 * the page budget and leave the exact omitted middle byte range for read_output.
 */
export async function readRuntimeCommandUnifiedExecInitialOutput(
  read: (offset: number, limit: number) => Promise<Readonly<SandboxCommandTaskOutput>>,
  maxTokens: number,
  settled: boolean,
): Promise<Readonly<RuntimeCommandUnifiedExecOutputWindow>> {
  const pageBytes = outputPageBytes(maxTokens)
  const firstPage = await readRuntimeCommandUnifiedExecOutputPage(read, 0, maxTokens)
  if (
    !settled
    || pageBytes < MIN_SETTLED_HEAD_TAIL_PAGE_BYTES
    || firstPage.localEvidenceTruncated === true
    || firstPage.totalBytes <= pageBytes
  ) {
    return firstPage
  }

  const totalBytes = firstPage.totalBytes
  const reservedMarkerBytes = Buffer.byteLength(
    formatRuntimeCommandUnifiedExecMiddleOmissionMarker(totalBytes, totalBytes, totalBytes),
    'utf8',
  )
  const contentBudgetBytes = pageBytes - reservedMarkerBytes - UTF8_BOUNDARY_SLACK_BYTES
  if (contentBudgetBytes < 2) {
    return firstPage
  }
  const headBudgetBytes = Math.floor(contentBudgetBytes / 2)
  const tailBudgetBytes = contentBudgetBytes - headBudgetBytes
  if (headBudgetBytes < 1 || tailBudgetBytes < 1 || headBudgetBytes + tailBudgetBytes >= totalBytes) {
    return firstPage
  }

  const head = await read(0, headBudgetBytes)
  const tailStartOffset = totalBytes - tailBudgetBytes
  if (head.nextOffset >= tailStartOffset) {
    return firstPage
  }
  const tail = await read(tailStartOffset, tailBudgetBytes)
  const omittedBytes = tailStartOffset - head.nextOffset
  const marker = formatRuntimeCommandUnifiedExecMiddleOmissionMarker(
    omittedBytes,
    head.nextOffset,
    tailStartOffset,
  )
  return Object.freeze({
    ...firstPage,
    data: `${head.data}${marker}${tail.data}`,
    nextOffset: head.nextOffset,
    totalBytes,
    omittedBytes,
    tailStartOffset,
  })
}

export function createRuntimeCommandUnifiedExecReadArgs(
  sessionId: number, offset: number, maxTokens = UNIFIED_EXEC_DEFAULT_MAX_OUTPUT_TOKENS, outputLimit?: number,
) {
  const outputLimitBytes = outputPageBytes(maxTokens || UNIFIED_EXEC_DEFAULT_MAX_OUTPUT_TOKENS, outputLimit)
  return {
    session_id: sessionId,
    output_offset: offset,
    output_limit: outputLimitBytes,
    max_output_tokens: Math.ceil(outputLimitBytes / 4),
  }
}

// These are handles, not process owners. Their lifetime follows the task/log or
// chat owner; registering another command must not evict a usable handle.
const sessions = new Map<number, UnifiedExecSessionBinding>()
const sessionIdByTask = new Map<string, number>()
let nextSessionId = 1

export function registerRuntimeCommandUnifiedExecSession(
  context: Readonly<ToolExecutionContext>,
  taskId: string,
  outputOffset = 0,
  retainOutput = false,
  omittedEndOffset?: number,
): number {
  const scopeKey = unifiedExecScopeKey(context)
  const taskKey = JSON.stringify([scopeKey, taskId])
  const existing = sessionIdByTask.get(taskKey)
  if (existing) {
    const binding = sessions.get(existing)
    if (binding) {
      binding.retainOutput ||= retainOutput
      if (omittedEndOffset !== undefined) {
        binding.omittedEndOffset = omittedEndOffset
      }
      return existing
    }
    sessionIdByTask.delete(taskKey)
  }
  const sessionId = allocateSessionId()
  sessions.set(sessionId, {
    sessionId,
    chatSessionId: context.sessionId?.trim() ?? '',
    taskId,
    scopeKey,
    taskKey,
    outputOffset: Math.max(0, outputOffset),
    ...(omittedEndOffset !== undefined ? { omittedEndOffset } : {}),
    retainOutput,
  })
  sessionIdByTask.set(taskKey, sessionId)
  return sessionId
}

export function projectRuntimeCommandUnifiedExecInitialPage(
  context: Readonly<ToolExecutionContext>, data: Readonly<Record<string, unknown>>, maxOutputTokens?: number,
) {
  const taskId = typeof data.taskId === 'string' ? data.taskId : typeof data.retainedTaskId === 'string' ? data.retainedTaskId : undefined
  const nextOffset = typeof data.outputOffset === 'number' ? data.outputOffset : 0
  const outputBytes = typeof data.outputBytes === 'number' ? data.outputBytes : undefined
  const tailStartOffset = typeof data.tailStartOffset === 'number'
    && Number.isSafeInteger(data.tailStartOffset)
    && outputBytes !== undefined
    && data.tailStartOffset > nextOffset
    && data.tailStartOffset <= outputBytes
    ? data.tailStartOffset
    : undefined
  const omittedBytes = tailStartOffset !== undefined ? tailStartOffset - nextOffset : undefined
  const hasMore = outputBytes !== undefined && nextOffset < (tailStartOffset ?? outputBytes)
  const incompleteLog = data.localEvidenceTruncated === true
  const truncated = hasMore || incompleteLog
  // A supervised live process has no final state yet. Lost ownership remains unknown.
  const supervised = !!taskId && data.status === 'backgrounded' && data.targetProcessSpawnState === 'started'
  const unconfirmedExit = data.status === 'orphaned_unconfirmed' || data.targetProcessFinalStateKnown === false && !supervised
  const processState = data.status === 'unavailable'
    ? 'not_started' as const
    : unconfirmedExit
      ? 'unknown' as const
      : typeof data.status === 'string' && isRunning(data.status)
        ? 'running' as const
        : 'exited' as const
  const processComplete = processState === 'exited'
  const outputComplete = processComplete && !hasMore && !incompleteLog
  const sessionId = taskId && (data.status === 'backgrounded' || unconfirmedExit || (truncated && data.status !== 'unavailable'))
    ? registerRuntimeCommandUnifiedExecSession(context, taskId, nextOffset, truncated || unconfirmedExit, tailStartOffset)
    : undefined
  return {
    ...(sessionId ? { session_id: sessionId } : {}),
    output: maxOutputTokens !== 0 && typeof data.output === 'string' ? data.output : '',
    status: data.status,
    process_state: processState,
    ...(processComplete && typeof data.exitCode === 'number' ? { exit_code: data.exitCode } : {}),
    process_complete: processComplete,
    output_complete: outputComplete,
    has_more_output: hasMore,
    start_offset: 0,
    next_offset: nextOffset,
    ...(omittedBytes !== undefined ? { omitted_bytes: omittedBytes } : {}),
    ...(tailStartOffset !== undefined ? { tail_start_offset: tailStartOffset } : {}),
    ...(outputBytes === undefined ? {} : { output_bytes: outputBytes }),
    truncated,
    local_evidence_truncated: incompleteLog,
    ...(hasMore && sessionId
      ? { read_output: createRuntimeCommandUnifiedExecReadArgs(sessionId, nextOffset, maxOutputTokens, omittedBytes) }
      : {}),
  }
}

export function releaseRuntimeCommandUnifiedExecSession(sessionId: number): void {
  const binding = sessions.get(sessionId)
  if (binding) forgetBinding(binding)
}

export function clearRuntimeCommandUnifiedExecSessionsForSession(chatSessionId: string): void {
  for (const binding of sessions.values()) {
    if (binding.chatSessionId === chatSessionId.trim()) forgetBinding(binding)
  }
}

export function clearRuntimeCommandUnifiedExecSessions(): void {
  sessions.clear()
  sessionIdByTask.clear()
}

export function findRuntimeCommandUnifiedExecSessionId(
  scope: Readonly<Pick<ToolExecutionContext, 'sessionId' | 'workspaceRoot'>>,
  taskId: string,
): number | undefined {
  return sessionIdByTask.get(JSON.stringify([unifiedExecScopeKey(scope), taskId]))
}

interface WriteStdinExecutionInput {
  args: unknown
  executionContext: Readonly<ToolExecutionContext>
  resolveControl: (
    context: Readonly<ToolExecutionContext>,
    taskId: string,
  ) => (Pick<ProviderNeutralCommandTaskControl, 'status' | 'wait' | 'input' | 'output'> & Partial<Pick<ProviderNeutralCommandTaskControl, 'cancel'>>) | undefined
  /** Optional caller-owned subset while still using the shared numeric registry. */
  allowedSessionIds?: ReadonlySet<number>
  signal?: AbortSignal
}

export async function executeRuntimeCommandUnifiedWriteStdin(input: Readonly<WriteStdinExecutionInput>): Promise<Readonly<Record<string, unknown>>> {
  const startedAtMs = Date.now()
  const normalized = normalizeWriteStdinInput(input.args)
  if (normalized.status === 'rejected') {
    return Object.freeze({ ok: false, reasonCode: normalized.reasonCode, message: normalized.message })
  }
  const binding = sessions.get(normalized.input.session_id)
  if (!binding
    || binding.scopeKey !== unifiedExecScopeKey(input.executionContext)
    || (input.allowedSessionIds && !input.allowedSessionIds.has(binding.sessionId))) {
    return Object.freeze({ ok: false, reasonCode: 'write_stdin_session_not_found', message: 'Unified exec session was not found in this Host scope.' })
  }
  if (normalized.input.terminate) return await terminateBoundCommand(binding, input, startedAtMs)
  const execution = (binding.pending ?? Promise.resolve()).then(() => {
    input.signal?.throwIfAborted()
    // Revalidate after the preceding call: it may have consumed terminal output
    // or the owner may have released/replaced this binding while we queued.
    if (!isCurrentBinding(binding, input)) {
      return Object.freeze({ ok: false, reasonCode: 'write_stdin_session_not_found', message: 'Unified exec session is no longer attached.' })
    }
    return executeBoundWriteStdin(binding, normalized.input, input, startedAtMs)
  })
  binding.pending = execution.then(() => undefined, () => undefined)
  return await execution
}

/** Termination must not queue behind the output wait it is intended to wake. */
async function terminateBoundCommand(binding: UnifiedExecSessionBinding, input: Readonly<WriteStdinExecutionInput>, startedAtMs: number) {
  input.signal?.throwIfAborted()
  const control = input.resolveControl(input.executionContext, binding.taskId)
  if (!control || !isCurrentBinding(binding, input)) return { ok: false, reasonCode: 'write_stdin_session_not_found' }
  const before = control.status()
  if (isRunning(before.status) && !control.cancel) return { ok: false, reasonCode: 'write_stdin_termination_unavailable' }
  binding.retainOutput = true
  try {
    const snapshot = isRunning(before.status) ? await control.cancel!() : before
    const confirmed = (snapshot.status === 'completed' || snapshot.status === 'killed')
      && (snapshot.targetProcessSpawnState === 'not_started' || snapshot.targetProcessFinalStateKnown !== false)
    return { ok: confirmed, chunk_id: generateRuntimeCommandUnifiedExecChunkId(), session_id: binding.sessionId, status: snapshot.status,
      output: confirmed ? 'Command is no longer running. Retained logs can be read with read_output.' : 'Command termination could not be confirmed.',
      termination: confirmed ? isRunning(before.status) ? 'confirmed' : 'already_finished' : 'unconfirmed',
      ...(confirmed ? { exit_code: snapshot.exitCode ?? null } : { reasonCode: 'write_stdin_termination_unconfirmed' }),
      read_output: createRuntimeCommandUnifiedExecReadArgs(binding.sessionId, 0),
      wall_time_seconds: Math.max(0, Date.now() - startedAtMs) / 1000 }
  } catch (error) {
    return { ok: false, chunk_id: generateRuntimeCommandUnifiedExecChunkId(), session_id: binding.sessionId, termination: 'unconfirmed',
      output: 'Command termination could not be confirmed. Inspect the existing command before retrying.',
      reasonCode: 'write_stdin_termination_unconfirmed',
      message: error instanceof Error ? error.message : 'Command termination could not be confirmed.' }
  }
}

async function executeBoundWriteStdin(binding: UnifiedExecSessionBinding, command: WriteStdinInput, input: Readonly<WriteStdinExecutionInput>, startedAtMs: number): Promise<Readonly<Record<string, unknown>>> {
  const control = input.resolveControl(
    input.executionContext,
    binding.taskId,
  )
  if (!control) {
    forgetBinding(binding)
    return Object.freeze({ ok: false, reasonCode: 'write_stdin_session_not_found', message: 'Unified exec session is no longer attached.' })
  }
  const released = Object.freeze({
    ok: false,
    reasonCode: 'write_stdin_session_not_found',
    message: 'Unified exec session was released while this call was in progress.'
      + (command.chars ? ' Input may already have been sent; do not replay it.' : ''),
  })
  if (command.chars) {
    try {
      await control.input(command.chars)
    } catch (error) {
      return Object.freeze({
        ok: false,
        reasonCode: error instanceof Error ? error.message : 'write_stdin_input_failed',
        message: 'Writing to the existing unified exec session failed.',
      })
    }
  }
  input.signal?.throwIfAborted()
  if (!isCurrentBinding(binding, input)) return released
  let snapshot = control.status()
  if (isRunning(snapshot.status) && command['yield-time_ms'] > 0) {
    snapshot = await observeUntilAborted(() => control.wait(command['yield-time_ms']), input.signal)
  }
  if (!isRunning(snapshot.status)) snapshot = await observeUntilAborted(() => control.wait(0), input.signal)
  input.signal?.throwIfAborted()
  if (!isCurrentBinding(binding, input)) return released
  const startOffset = command.output_offset ?? binding.outputOffset
  const readingOmittedMiddle = binding.omittedEndOffset !== undefined
    && startOffset >= binding.outputOffset
    && startOffset < binding.omittedEndOffset
    && (command.output_limit === undefined || startOffset + command.output_limit <= binding.omittedEndOffset)
  const effectiveOutputLimit = readingOmittedMiddle
    ? Math.min(
        command.output_limit ?? RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES,
        binding.omittedEndOffset! - startOffset,
      )
    : command.output_limit
  const output = await observeUntilAborted(() => readRuntimeCommandUnifiedExecOutputPage(
    (offset, limit) => control.output(offset, limit),
    startOffset,
    command.max_output_tokens,
    effectiveOutputLimit,
  ), input.signal)
  input.signal?.throwIfAborted()
  if (!isCurrentBinding(binding, input)) return released
  if (command.output_offset === undefined) binding.outputOffset = output.nextOffset
  const unconfirmedExit = snapshot.status === 'orphaned_unconfirmed'
  const processState = unconfirmedExit
    ? 'unknown' as const
    : isRunning(snapshot.status)
      ? 'running' as const
      : 'exited' as const
  const terminal = processState === 'exited'
  if (terminal) acknowledgeRuntimeCommandTaskNotifications({
    sessionId: input.executionContext.sessionId,
    workspacePath: input.executionContext.workspaceRoot,
    taskId: binding.taskId,
  })
  const targetEndOffset = readingOmittedMiddle ? binding.omittedEndOffset! : output.totalBytes
  const hasMore = output.nextOffset < targetEndOffset
  const nextReadLimit = readingOmittedMiddle
    ? Math.min(
        command.output_limit ?? RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES,
        Math.max(1, targetEndOffset - output.nextOffset),
      )
    : command.output_limit
  const incompleteLog = output.localEvidenceTruncated === true
  const outputComplete = terminal && !hasMore && !incompleteLog
  binding.retainOutput ||= hasMore || incompleteLog || unconfirmedExit
  const retainedForOutput = !terminal || binding.retainOutput
  if (!retainedForOutput) forgetBinding(binding)
  return Object.freeze({
    ok: true,
    ...(retainedForOutput ? { session_id: binding.sessionId } : {}),
    chunk_id: generateRuntimeCommandUnifiedExecChunkId(),
    output: output.data,
    // 运行中或退出未知不带这个键：值为 undefined 的键过不了 Main 的结果快照，会被判成「结果无法确认」。
    ...(terminal ? { exit_code: snapshot.exitCode ?? null } : {}),
    status: snapshot.status,
    process_state: processState,
    process_complete: terminal,
    output_complete: outputComplete,
    has_more_output: hasMore,
    output_bytes: output.totalBytes,
    start_offset: Math.min(startOffset, output.totalBytes),
    next_offset: output.nextOffset,
    local_evidence_truncated: incompleteLog,
    ...(hasMore ? { read_output: createRuntimeCommandUnifiedExecReadArgs(binding.sessionId, output.nextOffset, command.max_output_tokens, nextReadLimit) } : {}),
    truncated: hasMore || incompleteLog,
    wall_time_seconds: Math.max(0, Date.now() - startedAtMs) / 1_000,
  })
}

/** Observation has no stdin/cursor effects. A stopped poll must release its
 * queue slot even if the task stays live; its late observation is discarded.
 * Mutating control.input intentionally drains before the slot can be reused. */
function observeUntilAborted<T>(observe: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  if (!signal) return observe()
  return new Promise<T>((resolve, reject) => {
    const abort = () => { detach(); reject(signal.reason) }
    const detach = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    try {
      observe().then(value => { detach(); resolve(value) }, error => { detach(); reject(error) })
    } catch (error) { detach(); reject(error) }
  })
}

export function resetRuntimeCommandUnifiedExecSessionsForTests() {
  clearRuntimeCommandUnifiedExecSessions()
  nextSessionId = 1
}

/** Stable unified exec emits six lowercase hexadecimal characters. */
export function generateRuntimeCommandUnifiedExecChunkId() {
  return randomBytes(3).toString('hex')
}

function allocateSessionId() {
  for (let attempts = 0; attempts < 2_147_483_646; attempts += 1) {
    const candidate = nextSessionId
    nextSessionId = nextSessionId >= 2_147_483_646 ? 1 : nextSessionId + 1
    if (!sessions.has(candidate)) return candidate
  }
  throw new Error('unified_exec_session_id_exhausted')
}

function forgetBinding(binding: UnifiedExecSessionBinding) {
  if (sessions.get(binding.sessionId) !== binding) return
  sessions.delete(binding.sessionId)
  sessionIdByTask.delete(binding.taskKey)
}

function isCurrentBinding(binding: UnifiedExecSessionBinding, input: Readonly<WriteStdinExecutionInput>): boolean {
  return sessions.get(binding.sessionId) === binding
    && (!input.allowedSessionIds || input.allowedSessionIds.has(binding.sessionId))
}

function unifiedExecScopeKey(context: Readonly<Pick<ToolExecutionContext, 'sessionId' | 'workspaceRoot'>> & Readonly<{ contextId?: string }>) {
  const workspaceRoot = path.resolve(context.workspaceRoot ?? '')
  return JSON.stringify([
    context.sessionId?.trim() ?? '',
    process.platform === 'win32' ? workspaceRoot.toLowerCase() : workspaceRoot,
    ...(isProviderNeutralCommandPrivateTaskScope(context) ? [context.contextId] : []),
  ])
}

function isRunning(status: string) {
  return status === 'running' || status === 'backgrounded'
}
