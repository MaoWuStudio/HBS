// SPDX-License-Identifier: MPL-2.0
import { compileSafeRegex } from '@shared/regex'
import { spawn } from 'node:child_process'

import type {
  HbsPermissionRequestHookCompletedEvent,
  HbsPermissionRequestHookOutputEntry,
  HbsPermissionRequestHookRunStatus,
} from '@shared/permissions/permissionRequestHookEvents'
import type { HbsPermissionRequestHookGroup } from '@shared/permissions/permissionRequestHooks'
import { MAX_HOST_TIMER_DELAY_MS } from '@shared/runtime/hostTimerDelay'
import { terminateOwnedChildProcessTree } from '../../sandbox/command/owned-child-process'
import type { HbsEnvironmentShell } from './environment-permission-snapshot'
import type { HbsTurnPermissionState } from './turn-permission-state'

export interface HbsPermissionRequestHookInput {
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly cwd: string
  readonly model: string
  readonly toolName: string
  readonly matcherAliases: readonly string[]
  readonly runIdSuffix: string
  readonly toolInput: unknown
  readonly signal?: AbortSignal
}

export type HbsPermissionRequestHookDecision = Readonly<
  | { behavior: 'allow' }
  | { behavior: 'deny'; message: string }
>

type HookCommandResult = Readonly<{
  exitCode: number | null
  stdout: string
  stderr: string
  error?: string
}>

export type HbsPermissionRequestHookCommandRunner = (input: Readonly<{
  command: string
  cwd: string
  stdin: string
  timeoutMs?: number
  shell?: Readonly<HbsEnvironmentShell>
  pluginEnvironment?: Readonly<Record<string, string>>
  signal?: AbortSignal
}>) => Promise<HookCommandResult>

export type HbsPermissionRequestHookCompletedSink = (
  event: Readonly<HbsPermissionRequestHookCompletedEvent>,
) => void

interface MatchedCommandHook {
  readonly handler: Readonly<HbsPermissionRequestHookGroup['hooks'][number]>
  readonly displayOrder: number
  readonly source: 'user'
}

interface HookEvaluation {
  readonly decision: HbsPermissionRequestHookDecision | null
  readonly status: HbsPermissionRequestHookRunStatus
  readonly entries: readonly Readonly<HbsPermissionRequestHookOutputEntry>[]
}

interface AsyncHookJob {
  readonly controller: AbortController
  readonly detach: () => void
  readonly run: (signal: AbortSignal) => Promise<void>
}

interface AsyncHookSessionState {
  active: Set<AsyncHookJob>
  queue: AsyncHookJob[]
}

const MAX_CONCURRENT_ASYNC_HOOKS_PER_SESSION = 8

let localGroups: () => readonly Readonly<HbsPermissionRequestHookGroup>[] = () => []
let commandRunner: HbsPermissionRequestHookCommandRunner = runConfiguredHookCommand
let completedSink: HbsPermissionRequestHookCompletedSink = () => undefined
let lifecycleHooks: { hasHooks: () => boolean; run: (input: Readonly<HbsPermissionRequestHookInput>) => Promise<HbsPermissionRequestHookDecision | null> } | undefined
export function installPermissionRequestLifecycleHooks(hooks: NonNullable<typeof lifecycleHooks>): () => void {
  lifecycleHooks = hooks
  return () => { if (lifecycleHooks === hooks) lifecycleHooks = undefined }
}
const asyncHooksBySession = new Map<string, AsyncHookSessionState>()

export function installHbsPermissionRequestHookConfig(
  load: () => readonly Readonly<HbsPermissionRequestHookGroup>[],
): () => void {
  localGroups = load
  return () => { if (localGroups === load) localGroups = () => [] }
}

export function installHbsPermissionRequestHookCommandRunner(
  runner: HbsPermissionRequestHookCommandRunner,
): () => void {
  commandRunner = runner
  return () => { if (commandRunner === runner) commandRunner = runConfiguredHookCommand }
}

export function installHbsPermissionRequestHookCompletedSink(
  sink: HbsPermissionRequestHookCompletedSink,
): () => void {
  completedSink = sink
  return () => { if (completedSink === sink) completedSink = () => undefined }
}

function matcherMatches(matcher: string | undefined, values: readonly string[]): boolean {
  if (!matcher) return true
  const result = compileSafeRegex(matcher, { forceFlags: 'u', parseSlashLiteral: false, allowLegacyEscapeFallback: false })
  return result.ok && values.some(value => result.regex.test(value))
}

export async function runConfiguredHookCommand(input: Parameters<HbsPermissionRequestHookCommandRunner>[0]): Promise<HookCommandResult> {
  if (input.signal?.aborted) return Object.freeze({ exitCode: null, stdout: '', stderr: '', error: 'aborted' })
  if (input.timeoutMs !== undefined && (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0)) {
    return Object.freeze({ exitCode: null, stdout: '', stderr: '', error: 'hook_timeout_invalid' })
  }
  return await new Promise((resolve) => {
    const windows = process.platform === 'win32'
    const shell = input.shell ?? (windows ? undefined : { program: '/bin/sh', args: ['-c'] })
    // cmd.exe parses /C command text itself. CRT escaping would pass literal quotes to a package script path.
    const windowsPlugin = windows && input.pluginEnvironment !== undefined && !shell
    const child = spawn(
      shell?.program ?? process.env.COMSPEC ?? 'cmd.exe',
      shell ? [...shell.args, input.command] : windowsPlugin ? ['/d', '/s', '/c', '"' + input.command + '"'] : ['/C', input.command],
      {
        cwd: input.cwd,
        windowsHide: true,
        shell: false,
        detached: !windows,
        ...(input.pluginEnvironment ? { env: input.pluginEnvironment } : {}),
        ...(windowsPlugin ? { windowsVerbatimArguments: true } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopReason: 'aborted' | 'timeout' | undefined
    let settled = false
    let processError: string | undefined
    const capturedOutput = () => ({
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    })
    const finish = (exitCode: number | null, error?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', abort)
      try {
        resolve(Object.freeze({ exitCode, ...capturedOutput(), ...(error ? { error } : {}) }))
      } catch (failure) {
        resolve(Object.freeze({ exitCode: null, stdout: '', stderr: '', error: failure instanceof Error ? failure.message : String(failure) }))
      }
    }
    const stop = (reason: 'aborted' | 'timeout') => {
      if (settled || stopReason) return
      stopReason = reason
      clearTimeout(timer)
      void terminateOwnedChildProcessTree(child).catch(() => {
        try { child.kill() } catch { /* The close event still owns cleanup. */ }
      }).then(() => {
        // A detached descendant can outlive an exited Windows shell and retain
        // its pipes. Release our handles after requesting tree termination.
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
        finish(null, reason)
      })
    }
    const abort = () => stop('aborted')
    child.stdout.on('data', (chunk: Buffer) => { stdoutChunks.push(chunk) })
    child.stderr.on('data', (chunk: Buffer) => { stderrChunks.push(chunk) })
    child.once('error', (error) => { processError = error.message })
    child.once('close', (code) => {
      if (!stopReason) finish(processError ? null : code, processError)
    })
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') processError ??= error.message
    })
    input.signal?.addEventListener('abort', abort, { once: true })
    if (input.signal?.aborted) abort()
    else {
      if (input.timeoutMs !== undefined) {
        const deadline = performance.now() + input.timeoutMs
        const schedule = () => {
          const remaining = deadline - performance.now()
          if (remaining <= 0) { stop('timeout'); return }
          timer = setTimeout(schedule, Math.min(Math.ceil(remaining), MAX_HOST_TIMER_DELAY_MS))
          timer.unref?.()
        }
        schedule()
      }
      child.stdin.end(input.stdin)
    }
  })
}

function evaluation(
  status: HbsPermissionRequestHookRunStatus,
  entries: readonly Readonly<HbsPermissionRequestHookOutputEntry>[],
  decision: HbsPermissionRequestHookDecision | null = null,
): HookEvaluation {
  return Object.freeze({ status, entries: Object.freeze([...entries]), decision })
}

function failedEvaluation(message: string, entries: readonly Readonly<HbsPermissionRequestHookOutputEntry>[] = []) {
  return evaluation('failed', [
    ...entries,
    Object.freeze({ kind: 'error' as const, text: message }),
  ])
}

function evaluateHookResult(result: HookCommandResult): HookEvaluation {
  if (result.error) return failedEvaluation(result.error)
  if (result.exitCode === 2) {
    const message = result.stderr.trim()
    return message
      ? evaluation('blocked', [Object.freeze({ kind: 'feedback', text: message })],
          Object.freeze({ behavior: 'deny', message }))
      : failedEvaluation('PermissionRequest hook exited with code 2 but did not write a denial reason to stderr')
  }
  if (result.exitCode === null) return failedEvaluation('hook exited without a status code')
  if (result.exitCode !== 0) return failedEvaluation(`hook exited with code ${result.exitCode}`)
  if (!result.stdout.trim()) return evaluation('completed', [])
  let parsed: unknown
  try {
    const rawStdout = result.stdout.startsWith('\uFEFF') ? result.stdout.slice(1) : result.stdout
    parsed = JSON.parse(rawStdout) as unknown
  } catch {
    return /^[\s\uFEFF]*(?:\{|\[)/u.test(result.stdout)
      ? failedEvaluation('hook returned invalid permission-request JSON output')
      : evaluation('completed', [])
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failedEvaluation('hook returned invalid permission-request JSON output')
  }
  const output = parsed as Record<string, unknown>
  if (!hasOnlyKeys(output, ['continue', 'stopReason', 'suppressOutput', 'systemMessage', 'hookSpecificOutput'])) {
    return failedEvaluation('hook returned invalid permission-request JSON output')
  }
  if (output.continue != null && typeof output.continue !== 'boolean') {
    return failedEvaluation('hook returned invalid permission-request JSON output')
  }
  if (output.stopReason != null && typeof output.stopReason !== 'string') {
    return failedEvaluation('hook returned invalid permission-request JSON output')
  }
  if (output.suppressOutput != null && typeof output.suppressOutput !== 'boolean') {
    return failedEvaluation('hook returned invalid permission-request JSON output')
  }
  if (output.systemMessage != null && typeof output.systemMessage !== 'string') {
    return failedEvaluation('hook returned invalid permission-request JSON output')
  }
  const warnings = typeof output.systemMessage === 'string'
    ? [Object.freeze({ kind: 'warning' as const, text: output.systemMessage })]
    : []
  if (
    output.continue === false
    || (output.stopReason !== undefined && output.stopReason !== null)
    || output.suppressOutput === true
  ) return failedEvaluation('PermissionRequest hook returned unsupported universal control output', warnings)
  const specific = output.hookSpecificOutput
  if (specific === undefined || specific === null) return evaluation('completed', warnings)
  if (typeof specific !== 'object' || Array.isArray(specific)) {
    return failedEvaluation('hook returned invalid permission-request JSON output', warnings)
  }
  const hookOutput = specific as Record<string, unknown>
  if (!hasOnlyKeys(hookOutput, ['hookEventName', 'decision'])
    || hookOutput.hookEventName !== 'PermissionRequest') {
    return failedEvaluation('hook returned invalid permission-request JSON output', warnings)
  }
  const decision = hookOutput.decision
  if (decision === undefined || decision === null) return evaluation('completed', warnings)
  if (typeof decision !== 'object' || Array.isArray(decision)) {
    return failedEvaluation('hook returned invalid permission-request JSON output', warnings)
  }
  const record = decision as Record<string, unknown>
  if (!hasOnlyKeys(record, ['behavior', 'updatedInput', 'updatedPermissions', 'message', 'interrupt'])
    || (record.interrupt != null && typeof record.interrupt !== 'boolean')
    || (record.message != null && typeof record.message !== 'string')
    || (record.behavior !== 'allow' && record.behavior !== 'deny')) {
    return failedEvaluation('hook returned invalid permission-request JSON output', warnings)
  }
  if (record.updatedInput !== undefined && record.updatedInput !== null) {
    return failedEvaluation('PermissionRequest hook returned unsupported updatedInput', warnings)
  }
  if (record.updatedPermissions !== undefined && record.updatedPermissions !== null) {
    return failedEvaluation('PermissionRequest hook returned unsupported updatedPermissions', warnings)
  }
  if (record.interrupt === true) {
    return failedEvaluation('PermissionRequest hook returned unsupported interrupt:true', warnings)
  }
  if (record.behavior === 'allow') {
    return evaluation('completed', warnings, Object.freeze({ behavior: 'allow' }))
  }
  const message = typeof record.message === 'string' && record.message.trim()
    ? record.message.trim()
    : 'PermissionRequest hook denied approval'
  return evaluation('blocked', [
    ...warnings,
    Object.freeze({ kind: 'feedback', text: message }),
  ], Object.freeze({ behavior: 'deny', message }))
}

function hasOnlyKeys(record: Readonly<Record<string, unknown>>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed)
  return Object.keys(record).every((key) => record[key] === undefined || allowedKeys.has(key))
}

function hookPayload(input: Readonly<HbsPermissionRequestHookInput>): string {
  return JSON.stringify({
    session_id: input.permissionState.sessionId,
    turn_id: input.permissionState.turnId,
    transcript_path: null,
    cwd: input.cwd,
    hook_event_name: 'PermissionRequest',
    model: input.model,
    permission_mode: input.permissionState.approvalPolicy === 'never'
      ? 'bypassPermissions'
      : 'default',
    tool_name: input.toolName,
    tool_input: input.toolInput,
  })
}

function emitHookCompleted(
  input: Readonly<HbsPermissionRequestHookInput>,
  matched: Readonly<MatchedCommandHook>,
  startedAtMs: number,
  result: Readonly<HookEvaluation>,
): void {
  const completedAtMs = Date.now()
  const event: HbsPermissionRequestHookCompletedEvent = Object.freeze({
    schemaVersion: 1,
    sessionId: input.permissionState.sessionId,
    turn_id: input.permissionState.turnId,
    run: Object.freeze({
      id: `permission_request:${matched.source}:${matched.displayOrder}:${input.runIdSuffix}`,
      event_name: 'permission_request',
      handler_type: 'command',
      execution_mode: matched.handler.async ? 'async' : 'sync',
      scope: 'turn',
      source: matched.source,
      display_order: matched.displayOrder,
      status: result.status,
      status_message: matched.handler.statusMessage ?? null,
      started_at: Math.trunc(startedAtMs / 1_000),
      completed_at: Math.trunc(completedAtMs / 1_000),
      duration_ms: Math.max(0, completedAtMs - startedAtMs),
      entries: result.entries,
    }),
  })
  try { completedSink(event) } catch { /* observation cannot change the permission decision */ }
}

async function executeHook(
  input: Readonly<HbsPermissionRequestHookInput>,
  matched: Readonly<MatchedCommandHook>,
  stdin: string,
  signal: AbortSignal | undefined,
  runner: HbsPermissionRequestHookCommandRunner,
): Promise<HookEvaluation> {
  const startedAtMs = Date.now()
  const handler = matched.handler
  const command = handler.commandWindows ?? handler.command
  let result: HookCommandResult
  try {
    result = await runner({
      command,
      cwd: input.cwd,
      stdin,
      ...(handler.timeout === undefined ? {} : { timeoutMs: Math.max(1, handler.timeout) * 1_000 }),
      ...(input.permissionState.environment.config.shell
        ? { shell: input.permissionState.environment.config.shell }
        : {}),
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    result = Object.freeze({
      exitCode: null,
      stdout: '',
      stderr: '',
      error: error instanceof Error ? error.message : 'hook command failed',
    })
  }
  const evaluated = evaluateHookResult(result)
  emitHookCompleted(input, matched, startedAtMs, evaluated)
  return evaluated
}

function asyncSessionState(sessionId: string): AsyncHookSessionState {
  const existing = asyncHooksBySession.get(sessionId)
  if (existing) return existing
  const created: AsyncHookSessionState = { active: new Set(), queue: [] }
  asyncHooksBySession.set(sessionId, created)
  return created
}

function pumpAsyncHooks(sessionId: string): void {
  const state = asyncHooksBySession.get(sessionId)
  if (!state) return
  while (state.active.size < MAX_CONCURRENT_ASYNC_HOOKS_PER_SESSION && state.queue.length > 0) {
    const job = state.queue.shift()!
    if (job.controller.signal.aborted) {
      job.detach()
      continue
    }
    state.active.add(job)
    void job.run(job.controller.signal).catch(() => undefined).finally(() => {
      job.detach()
      state.active.delete(job)
      if (asyncHooksBySession.get(sessionId) !== state) return
      if (state.active.size === 0 && state.queue.length === 0) {
        asyncHooksBySession.delete(sessionId)
      } else {
        pumpAsyncHooks(sessionId)
      }
    })
  }
  if (state.active.size === 0 && state.queue.length === 0) asyncHooksBySession.delete(sessionId)
}

function scheduleAsyncHook(
  input: Readonly<HbsPermissionRequestHookInput>,
  run: (signal: AbortSignal) => Promise<void>,
): void {
  const sessionId = input.permissionState.sessionId
  const controller = new AbortController()
  const abort = () => {
    controller.abort()
    pumpAsyncHooks(sessionId)
  }
  if (input.signal?.aborted) return
  input.signal?.addEventListener('abort', abort, { once: true })
  const state = asyncSessionState(sessionId)
  state.queue.push({
    controller,
    detach: () => input.signal?.removeEventListener('abort', abort),
    run,
  })
  pumpAsyncHooks(sessionId)
}

export function cancelHbsPermissionRequestHooksForSession(sessionId: string): void {
  const state = asyncHooksBySession.get(sessionId)
  if (!state) return
  asyncHooksBySession.delete(sessionId)
  for (const job of state.queue.splice(0)) {
    job.controller.abort()
    job.detach()
  }
  for (const job of state.active) {
    job.controller.abort()
    job.detach()
  }
  state.active.clear()
}

export function shutdownHbsPermissionRequestHookRuntime(): void {
  for (const sessionId of [...asyncHooksBySession.keys()]) {
    cancelHbsPermissionRequestHooksForSession(sessionId)
  }
}

export async function runHbsPermissionRequestHooks(
  input: Readonly<HbsPermissionRequestHookInput>,
): Promise<HbsPermissionRequestHookDecision | null> {
  const handlers = matchingHandlers(input.toolName, input.matcherAliases)
  if (input.signal?.aborted) return null
  const lifecycleDecision = lifecycleHooks?.hasHooks() ? await lifecycleHooks.run(input) : null
  if (handlers.length === 0) return lifecycleDecision
  const stdin = hookPayload(input)
  const runner = commandRunner
  const decisions = await Promise.all(handlers.map(async (matched) => {
    if (matched.handler.async) {
      scheduleAsyncHook(input, async (signal) => {
        await executeHook(input, matched, stdin, signal, runner)
      })
      return null
    }
    return (await executeHook(input, matched, stdin, input.signal, runner)).decision
  }))
  decisions.push(lifecycleDecision)
  const denial = decisions.find((decision) => decision?.behavior === 'deny')
  if (denial?.behavior === 'deny') return denial
  return decisions.some((decision) => decision?.behavior === 'allow')
    ? Object.freeze({ behavior: 'allow' })
    : null
}

function matchingHandlers(toolName: string, matcherAliases: readonly string[]): readonly MatchedCommandHook[] {
  const groups = localGroups().map(group => ({ group, source: 'user' as const }))
  const matcherInputs = Object.freeze([toolName, ...matcherAliases])
  let displayOrder = 0
  const matched: MatchedCommandHook[] = []
  for (const entry of groups) {
    if (!matcherMatches(entry.group.matcher, matcherInputs)) continue
    for (const handler of entry.group.hooks) {
      matched.push(Object.freeze({ handler, source: entry.source, displayOrder: displayOrder++ }))
    }
  }
  return Object.freeze(matched)
}

export function hasHbsPermissionRequestHooks(
  toolName: string,
  matcherAliases: readonly string[],
): boolean {
  return matchingHandlers(toolName, matcherAliases).length > 0 || lifecycleHooks?.hasHooks() === true
}

export const hbsPermissionRequestHookTestHooks = Object.freeze({
  reset() {
    shutdownHbsPermissionRequestHookRuntime()
    localGroups = () => []
    commandRunner = runConfiguredHookCommand
    completedSink = () => undefined
    lifecycleHooks = undefined
  },
})
