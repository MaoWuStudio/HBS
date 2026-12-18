// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { UNIFIED_EXEC_DEFAULT_MAX_OUTPUT_TOKENS } from '@shared/commands/unifiedExecToolContract'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { snapshotCanonicalRuntimeJson } from '../../harness/runtime-control/canonical-runtime-json'
import {
  safeRuntimeCommandCapabilityDataForModel,
  safeRuntimeTaskOutputCapabilityDataForModel,
} from '../../providers/direct-api/runtime-tool-loop/runtime-capability-provider-projection'
import {
  configureProviderNeutralCommandTaskHistoryRoot,
  readProviderNeutralCommandTaskOutputPage,
  resolveProviderNeutralCommandUnifiedExecControl,
  shutdownProviderNeutralCommandServices,
} from './provider-neutral-command-executor'
import { ProviderNeutralCommandTaskHistory } from './provider-neutral-command-task-history'
import {
  createProviderNeutralCommandTaskScopeDirectoryName,
  createProviderNeutralCommandTaskScopeKey,
  registerProviderNeutralCommandPrivateTaskScope,
} from './provider-neutral-command-task-scope'
import type { ProviderNeutralCommandTaskControl } from './runtime-command-task-control-adapter'
import { installToolsRuntimeLocaleGuardPort } from './runtime-locale-guard-port'
import {
  __runtimeTaskNotificationQueueTestHooks,
  acknowledgeRuntimeTaskCompletionNotification,
  acknowledgeRuntimeTaskNotificationReservation,
  claimRuntimeTaskNotification,
  drainRuntimeTaskNotifications,
  enqueueRuntimeTaskNotification,
  formatRuntimeTaskNotificationsForSystemPrompt,
  listRuntimeTaskNotifications,
  releaseRuntimeTaskNotificationReservation,
  reserveRuntimeTaskNotifications,
  resetRuntimeTaskNotificationsForTests,
  shutdownRuntimeTaskNotifications,
  subscribeRuntimeTaskNotifications,
  type RuntimeTaskNotificationReservationLease,
} from './runtime-task-notification-queue'
import { createSandboxCommandSupervisor, type SandboxCommandTerminal } from './sandbox-command-supervisor'
import { createSandboxCommandTaskManager, readRecoveredSandboxCommandTask } from './sandbox-command-task-manager'
import { resolveShellCommandLifecycleBinding } from './shell-command-lifecycle-policy'
import {
  executeRuntimeCommandUnifiedWriteStdin,
  clearRuntimeCommandUnifiedExecSessionsForSession,
  findRuntimeCommandUnifiedExecSessionId,
  formatRuntimeCommandUnifiedExecMiddleOmissionMarker,
  generateRuntimeCommandUnifiedExecChunkId,
  projectRuntimeCommandUnifiedExecInitialPage,
  readRuntimeCommandUnifiedExecInitialOutput,
  registerRuntimeCommandUnifiedExecSession,
  releaseRuntimeCommandUnifiedExecSession,
  resetRuntimeCommandUnifiedExecSessionsForTests,
  RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES,
} from './runtime-command-unified-exec-session'

const executionContext: ToolExecutionContext = {
  contextId: 'unified-exec-test',
  sessionId: 'session-1',
  actor: 'main-agent',
  workspaceId: 'workspace-1',
  workspaceRoot: 'C:\\workspace',
  runPosture: 'normal-task',
  persistence: 'runtime',
}

describe('runtime command unified exec session adapter', () => {
  beforeEach(() => {
    resetRuntimeCommandUnifiedExecSessionsForTests()
    resetRuntimeTaskNotificationsForTests()
  })

  it('terminates the exact owned command while a poll is pending and retains its logs', async () => {
    let status = task('backgrounded') as ReturnType<ProviderNeutralCommandTaskControl['status']>, finish!: () => void, entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const cancel = vi.fn(async () => { status = task('killed'); finish(); return status })
    const control = { status: () => status, cancel, input: vi.fn(),
      wait: async () => { if (status.status === 'backgrounded') { entered(); await new Promise<void>(resolve => { finish = resolve }) }; return status },
      output: async () => ({ data: 'retained', nextOffset: 8, totalBytes: 8 }),
    } as unknown as ProviderNeutralCommandTaskControl
    const session_id = registerRuntimeCommandUnifiedExecSession(executionContext, 'stoppable')
    const run = (args: Record<string, unknown>, context = executionContext) => executeRuntimeCommandUnifiedWriteStdin({ executionContext: context, args: { session_id, ...args }, resolveControl: () => control })
    expect(await run({ terminate: true }, { ...executionContext, sessionId: 'foreign' })).toMatchObject({ ok: false })
    expect(cancel).not.toHaveBeenCalled()
    const poll = run({ yield_time_ms: 30_000 }); await waiting
    expect(await run({ terminate: true })).toMatchObject({ ok: true, status: 'killed', termination: 'confirmed', session_id })
    expect(await poll).toMatchObject({ output: 'retained', status: 'killed', session_id })
    expect(await run({ terminate: true })).toMatchObject({ termination: 'already_finished' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(await run({ output_offset: 0 })).toMatchObject({ output: 'retained' })
  })

  it('does not claim successful termination when the owner cannot confirm it', async () => {
    const session_id = registerRuntimeCommandUnifiedExecSession(executionContext, 'unknown-stop')
    const cancel = vi.fn(async () => { throw new Error('lost receipt') })
    const control = { status: () => task('backgrounded'), cancel } as unknown as ProviderNeutralCommandTaskControl
    const run = (args: Record<string, unknown>) => executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, ...args }, resolveControl: () => control })
    expect(await run({ terminate: true, chars: 'must-not-send' })).toMatchObject({ ok: false, reasonCode: 'write_stdin_terminate_invalid' })
    expect(cancel).not.toHaveBeenCalled()
    expect(await run({ terminate: true })).toMatchObject({ ok: false, termination: 'unconfirmed', session_id })
  })

  it('orders stdin and output cursors for one session while another session runs independently', async () => {
    const order: string[] = []
    let release!: () => void, entered!: () => void
    const firstEntered = new Promise<void>(resolve => { entered = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const controls = new Map<string, ProviderNeutralCommandTaskControl>()
    for (const id of ['a', 'b']) controls.set(id, {
      taskId: id, status: () => task('backgrounded'), wait: vi.fn(),
      input: async (chars: string) => { order.push(`${id}:${chars}`); if (chars === 'first') { entered(); await held } },
      output: async (offset: number) => { order.push(`${id}:output:${offset}`); return { taskId: id, status: 'backgrounded', data: String(offset), nextOffset: offset + 1, totalBytes: offset + 1 } },
    } as unknown as ProviderNeutralCommandTaskControl)
    const a = registerRuntimeCommandUnifiedExecSession(executionContext, 'a'), b = registerRuntimeCommandUnifiedExecSession(executionContext, 'b')
    const run = (session_id: number, chars: string, signal?: AbortSignal) => executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, chars, 'yield-time_ms': 0 }, resolveControl: (_context, id) => controls.get(id), signal })
    const first = run(a, 'first')
    await firstEntered
    const cancelled = new AbortController(), skipped = run(a, 'must-not-send', cancelled.signal)
    const skippedCheck = expect(skipped).rejects.toThrow()
    const second = run(a, 'second'), independent = run(b, 'independent')
    cancelled.abort()
    await independent
    expect(order).toEqual(['a:first', 'b:independent', 'b:output:0'])
    release()
    const [one, two] = await Promise.all([first, second]); await skippedCheck
    expect(one.output).toBe('0'); expect(two.output).toBe('1')
    expect(order).toEqual(['a:first', 'b:independent', 'b:output:0', 'a:output:0', 'a:second', 'a:output:1'])
  })

  it('does not deliver queued input after terminal output releases its binding', async () => {
    let release!: () => void, entered!: () => void
    const active = new Promise<void>(resolve => { entered = resolve })
    const input = vi.fn(), control = {
      taskId: 'terminal', status: () => task('completed'), wait: async () => task('completed'), input,
      output: async () => { entered(); await new Promise<void>(resolve => { release = resolve }); return { data: 'final', nextOffset: 5, totalBytes: 5 } },
    } as unknown as ProviderNeutralCommandTaskControl
    const session_id = registerRuntimeCommandUnifiedExecSession(executionContext, 'terminal')
    const run = (chars: string) => executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, chars, 'yield-time_ms': 0 }, resolveControl: () => control })
    const first = run(''); await active
    const queued = run('stale input'); release()
    expect((await first).output).toBe('final')
    expect(await queued).toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
    expect(input).not.toHaveBeenCalled()
  })

  it('keeps an unobserved output window readable after cancellation without replaying stdin', async () => {
    let release!: () => void, entered!: () => void
    const active = new Promise<void>(resolve => { entered = resolve })
    let reads = 0
    const input = vi.fn(), offsets: number[] = [], control = {
      taskId: 'cancelled-page', status: () => task('backgrounded'), input,
      output: async (offset: number) => {
        offsets.push(offset)
        if (++reads === 1) { entered(); await new Promise<void>(resolve => { release = resolve }) }
        return { data: 'retained', nextOffset: 8, totalBytes: 8 }
      },
    } as unknown as ProviderNeutralCommandTaskControl
    const session_id = registerRuntimeCommandUnifiedExecSession(executionContext, 'cancelled-page'), controller = new AbortController()
    const first = executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, chars: 'send once', 'yield-time_ms': 0 }, signal: controller.signal, resolveControl: () => control })
    const stopped = expect(first).rejects.toThrow()
    await active; controller.abort(); release(); await stopped
    const observed = await executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, 'yield-time_ms': 0 }, resolveControl: () => control })
    expect(observed.output).toBe('retained'); expect(offsets).toEqual([0, 0])
    expect(input).toHaveBeenCalledExactlyOnceWith('send once')
  })

  it('releases a stopped long poll so a later turn can send input before the old observation finishes', async () => {
    let release!: () => void, entered!: () => void
    const active = new Promise<void>(resolve => { entered = resolve })
    const input = vi.fn(), output = vi.fn(async (offset: number) => ({ data: 'new', nextOffset: offset + 3, totalBytes: offset + 3 }))
    const control = { taskId: 'long-poll', status: () => task('backgrounded'), input, output,
      wait: () => { entered(); return new Promise(resolve => { release = () => resolve(task('backgrounded')) }) },
    } as unknown as ProviderNeutralCommandTaskControl
    const session_id = registerRuntimeCommandUnifiedExecSession(executionContext, 'long-poll'), controller = new AbortController()
    const first = executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, 'yield-time_ms': 300_000 }, signal: controller.signal, resolveControl: () => control })
    const stopped = expect(first).rejects.toThrow()
    await active; controller.abort(); await stopped
    const next = await executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, chars: 'next turn', 'yield-time_ms': 0 }, resolveControl: () => control })
    expect(next.output).toBe('new')
    expect(input).toHaveBeenCalledExactlyOnceWith('next turn')
    expect(output).toHaveBeenCalledExactlyOnceWith(0, UNIFIED_EXEC_DEFAULT_MAX_OUTPUT_TOKENS * 4)
    release(); await Promise.resolve()
    expect(output).toHaveBeenCalledOnce()
  })

  it('writes and polls the same native task without starting another command', async () => {
    let running = true
    let offset = 0
    const input = vi.fn(async () => undefined)
    const wait = vi.fn(async () => {
      if (!running) enqueueRuntimeTaskNotification({
        sessionId: executionContext.sessionId, workspacePath: executionContext.workspaceRoot,
        taskId: 'task-native-1', priority: 'next', kind: 'background_command_completed',
      })
      return task(running ? 'backgrounded' : 'completed')
    })
    const output = vi.fn(async (afterOffset = 0) => {
      const data = afterOffset === 0 ? 'ready>' : 'done\n'
      offset = afterOffset + Buffer.byteLength(data)
      return {
        taskId: 'task-native-1',
        status: running ? 'backgrounded' : 'completed',
        data,
        nextOffset: offset,
        totalBytes: offset,
        localEvidenceTruncated: false,
      }
    })
    const control = {
      taskId: 'task-native-1',
      status: () => task(running ? 'backgrounded' : 'completed'),
      output,
      wait,
      input,
    } as unknown as ProviderNeutralCommandTaskControl
    const resolveControl = vi.fn(() => control)
    const sessionId = registerRuntimeCommandUnifiedExecSession(executionContext, 'task-native-1')

    const written = await executeRuntimeCommandUnifiedWriteStdin({
      args: { session_id: sessionId, chars: 'hello', 'yield-time_ms': 0 },
      executionContext,
      resolveControl,
    })
    expect(input).toHaveBeenCalledOnce()
    expect(input).toHaveBeenCalledWith('hello')
    expect(written).toMatchObject({ ok: true, session_id: sessionId, output: 'ready>' })
    expect(written.chunk_id).toMatch(/^[0-9a-f]{6}$/u)
    // 进程还在跑：没有退出码，结果要能通过 Main 的结果快照。
    expect(written).not.toHaveProperty('exit_code')
    expect(snapshotCanonicalRuntimeJson(written)).not.toBeNull()

    running = false
    const otherNotification = enqueueRuntimeTaskNotification({
      sessionId: executionContext.sessionId, workspacePath: executionContext.workspaceRoot,
      taskId: 'another-task', priority: 'next', kind: 'background_command_completed',
    })
    const polled = await executeRuntimeCommandUnifiedWriteStdin({
      args: { session_id: sessionId, chars: '', 'yield-time_ms': 0 },
      executionContext,
      resolveControl,
    })
    expect(input).toHaveBeenCalledOnce()
    expect(polled).toMatchObject({ ok: true, exit_code: 0, output: 'done\n' })
    expect(polled.chunk_id).toMatch(/^[0-9a-f]{6}$/u)
    expect(polled).not.toHaveProperty('session_id')
    expect(wait).toHaveBeenCalledWith(0)
    expect(listRuntimeTaskNotifications()).toEqual([otherNotification])
    expect(resolveControl).toHaveBeenCalledTimes(2)

    await expect(executeRuntimeCommandUnifiedWriteStdin({
      args: { session_id: sessionId },
      executionContext,
      resolveControl,
    })).resolves.toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
    expect(resolveControl).toHaveBeenCalledTimes(2)
  })

  it('uses the requested page budget and preserves the cursor on a metadata-only poll', async () => {
    const data = 'abcdefghij'.repeat(4)
    const control = {
      taskId: 'task-native-2',
      status: () => task('completed'),
      output: vi.fn(async (offset: number, limit: number) => ({
        taskId: 'task-native-2',
        status: 'completed',
        data: data.slice(offset, offset + limit),
        nextOffset: Math.min(data.length, offset + limit),
        totalBytes: Buffer.byteLength(data),
        localEvidenceTruncated: false,
      })),
      wait: vi.fn(async () => task('completed')),
      input: vi.fn(),
    } as unknown as ProviderNeutralCommandTaskControl
    const sessionId = registerRuntimeCommandUnifiedExecSession(executionContext, 'task-native-2')
    const run = (max_output_tokens: number) => executeRuntimeCommandUnifiedWriteStdin({
      args: { session_id: sessionId, 'yield-time_ms': 0, max_output_tokens },
      executionContext,
      resolveControl: () => control,
    })
    expect(await run(0)).toMatchObject({ output: '', start_offset: 0, next_offset: 0, output_bytes: data.length, truncated: true })
    expect(await run(4)).toMatchObject({ ok: true, output: data.slice(0, 16), start_offset: 0, next_offset: 16, truncated: true,
      session_id: sessionId, read_output: { session_id: sessionId, output_offset: 16, output_limit: 16 } })
    expect(control.output).toHaveBeenNthCalledWith(1, 0, 1)
    expect(control.output).toHaveBeenNthCalledWith(2, 0, 16)
  })

  it('reads the next saved byte range without moving the live cursor or replaying stdin', async () => {
    const text = 'START\n' + 'x'.repeat(30) + '\nSTDERR: original failure\nEND'
    const bytes = Buffer.from(text)
    const input = vi.fn(), offsets: number[] = []
    const control = { taskId: 'retained-log', status: () => task('completed'), wait: async () => task('completed'), input,
      output: async (offset: number, limit: number) => {
        offsets.push(offset)
        return { data: bytes.subarray(offset, offset + limit).toString('utf8'), nextOffset: Math.min(bytes.length, offset + limit), totalBytes: bytes.length, localEvidenceTruncated: false }
      } } as unknown as ProviderNeutralCommandTaskControl
    const session_id = registerRuntimeCommandUnifiedExecSession(executionContext, 'retained-log')
    const run = (args: Record<string, unknown>) => executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, 'yield-time_ms': 0, ...args }, resolveControl: () => control })
    const first = await run({ max_output_tokens: 4 })
    expect(first).toMatchObject({ output: text.slice(0, 16), next_offset: 16, truncated: true, session_id, exit_code: 0, local_evidence_truncated: false })
    const second = await run(first.read_output as Record<string, unknown>)
    expect(second).toMatchObject({ output: text.slice(16, 32), start_offset: 16, next_offset: 32, truncated: true })
    const poll = await run({})
    expect(poll).toMatchObject({ output: text.slice(16), start_offset: 16, next_offset: bytes.length, truncated: false })
    expect(offsets).toEqual([0, 16, 16])
    expect(input).not.toHaveBeenCalled()
    expect(await run({ output_offset: 0, chars: 'must not replay' })).toMatchObject({ ok: false, reasonCode: 'write_stdin_output_range_invalid' })
    expect(input).not.toHaveBeenCalled()
    releaseRuntimeCommandUnifiedExecSession(session_id)
    expect(await run({ output_offset: 0 })).toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
  })

  it('continues past the byte window even with a larger requested output budget', async () => {
    const data = 'x'.repeat(RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES)
    const output = vi
      .fn()
      .mockResolvedValueOnce({
        taskId: 'task-pageable',
        status: 'completed',
        data,
        nextOffset: data.length,
        totalBytes: data.length + 4,
        localEvidenceTruncated: false,
      })
      .mockResolvedValueOnce({
        taskId: 'task-pageable',
        status: 'completed',
        data: 'tail',
        nextOffset: data.length + 4,
        totalBytes: data.length + 4,
        localEvidenceTruncated: false,
      })
    const control = {
      taskId: 'task-pageable',
      status: () => task('completed'),
      output,
      wait: vi.fn(async () => task('completed')),
      input: vi.fn(),
    } as unknown as ProviderNeutralCommandTaskControl
    const sessionId = registerRuntimeCommandUnifiedExecSession(executionContext, 'task-pageable')

    const first = await executeRuntimeCommandUnifiedWriteStdin({
      args: { session_id: sessionId, 'yield-time_ms': 0, max_output_tokens: Number.MAX_SAFE_INTEGER },
      executionContext,
      resolveControl: () => control,
    })
    expect(first).toMatchObject({
      ok: true,
      session_id: sessionId,
      exit_code: 0,
      next_offset: data.length,
      truncated: true,
      read_output: { session_id: sessionId, output_offset: data.length, output_limit: RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES,
        max_output_tokens: RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES / 4 },
    })
    const second = await executeRuntimeCommandUnifiedWriteStdin({
      args: first.read_output,
      executionContext,
      resolveControl: () => control,
    })
    expect(second).toMatchObject({ ok: true, output: 'tail', exit_code: 0 })
    expect(second).toHaveProperty('session_id', sessionId)
    expect(second).not.toHaveProperty('read_output')
    expect(output).toHaveBeenNthCalledWith(
      1,
      0,
      RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES,
    )
    expect(output).toHaveBeenNthCalledWith(
      2,
      data.length,
      RUNTIME_COMMAND_UNIFIED_EXEC_OUTPUT_MAX_BYTES,
    )
  })

  it.each(['session-1', 'other-session'])('keeps live input and saved log access after many registrations in %s', async sessionId => {
    const active = registerRuntimeCommandUnifiedExecSession(executionContext, 'active')
    const saved = registerRuntimeCommandUnifiedExecSession(executionContext, 'saved', 4, true)
    // Cross the former global 64-binding eviction threshold.
    for (let i = 0; i < 80; i += 1) registerRuntimeCommandUnifiedExecSession({ ...executionContext, sessionId }, `later-${i}`, 0, true)
    const input = vi.fn(), output = vi.fn(async () => ({ taskId: 'saved', status: 'completed' as const, data: 'log', nextOffset: 3, totalBytes: 3 }))
    const run = (id: number, status: 'backgrounded' | 'completed', args: Record<string, unknown>) => executeRuntimeCommandUnifiedWriteStdin({
      executionContext, args: { session_id: id, 'yield-time_ms': 0, ...args },
      resolveControl: () => ({ status: () => task(status), wait: async () => task(status), input, output }),
    })
    expect(await run(active, 'backgrounded', { chars: 'continue' })).toMatchObject({ ok: true, session_id: active })
    expect(input).toHaveBeenCalledExactlyOnceWith('continue')
    expect(await run(saved, 'completed', { output_offset: 0 })).toMatchObject({ ok: true, session_id: saved, output: 'log', next_offset: 3 })
    expect(registerRuntimeCommandUnifiedExecSession(executionContext, 'active')).toBe(active)
    releaseRuntimeCommandUnifiedExecSession(active)
    expect(await run(active, 'backgrounded', {})).toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
    expect(findRuntimeCommandUnifiedExecSessionId(executionContext, 'saved')).toBe(saved)
  })

  it('keeps an in-flight poll and its returned session usable while other chats register commands', async () => {
    let release!: () => void, enter!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const input = vi.fn(), control = {
      status: () => task('backgrounded'), wait: async () => task('backgrounded'), input,
      output: async () => { enter(); await held; return { taskId: 'in-flight', status: 'backgrounded' as const, data: 'ready', nextOffset: 5, totalBytes: 5 } },
    }
    const session_id = registerRuntimeCommandUnifiedExecSession(executionContext, 'in-flight')
    const run = (chars = '') => executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, chars, 'yield-time_ms': 0 }, resolveControl: () => control })
    const pending = run()
    await entered
    for (let i = 0; i < 80; i += 1) registerRuntimeCommandUnifiedExecSession({ ...executionContext, sessionId: 'other-chat' }, `other-${i}`)
    release()
    expect(await pending).toMatchObject({ ok: true, session_id })
    expect(await run('continue')).toMatchObject({ ok: true, session_id })
    expect(input).toHaveBeenCalledExactlyOnceWith('continue')
  })

  it('releases only the retired chat handles across its workspaces and private contexts', async () => {
    const privateContext = { ...executionContext, contextId: 'private-review' }
    const releasePrivate = registerProviderNeutralCommandPrivateTaskScope(privateContext)
    try {
      const contexts = [executionContext, { ...executionContext, workspaceRoot: 'C:\\another' }, privateContext]
      const ids = contexts.map(context => registerRuntimeCommandUnifiedExecSession(context, 'retained', 0, true))
      const other = { ...executionContext, sessionId: 'other-chat' }
      const otherId = registerRuntimeCommandUnifiedExecSession(other, 'retained', 0, true)
      clearRuntimeCommandUnifiedExecSessionsForSession(executionContext.sessionId!)
      const resolveControl = vi.fn()
      for (const [index, context] of contexts.entries()) {
        expect(findRuntimeCommandUnifiedExecSessionId(context, 'retained')).toBeUndefined()
        expect(await executeRuntimeCommandUnifiedWriteStdin({ executionContext: context, args: { session_id: ids[index], chars: 'must not send' }, resolveControl }))
          .toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
      }
      expect(resolveControl).not.toHaveBeenCalled()
      expect(findRuntimeCommandUnifiedExecSessionId(other, 'retained')).toBe(otherId)
    } finally { releasePrivate() }
  })

  it('does not expose a released in-flight handle, replay input, or forget a replacement binding', async () => {
    let release!: () => void, enter!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const input = vi.fn(), control = {
      status: () => task('backgrounded'), wait: async () => task('backgrounded'), input,
      output: async () => { enter(); await held; return { taskId: 'retiring', status: 'backgrounded' as const, data: 'late', nextOffset: 4, totalBytes: 4 } },
    }
    const session_id = registerRuntimeCommandUnifiedExecSession(executionContext, 'retiring')
    const run = (chars: string) => executeRuntimeCommandUnifiedWriteStdin({ executionContext, args: { session_id, chars, 'yield-time_ms': 0 }, resolveControl: () => control })
    const pending = run('send once')
    await entered
    const queued = run('do not send')
    releaseRuntimeCommandUnifiedExecSession(session_id)
    const replacement = registerRuntimeCommandUnifiedExecSession(executionContext, 'retiring')
    release()
    const result = await pending
    expect(result).toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found', message: expect.stringContaining('do not replay') })
    expect(result).not.toHaveProperty('session_id')
    expect(result).not.toHaveProperty('read_output')
    expect(await queued).toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
    expect(input).toHaveBeenCalledExactlyOnceWith('send once')
    expect(findRuntimeCommandUnifiedExecSessionId(executionContext, 'retiring')).toBe(replacement)
  })

  it('keeps a session id usable across turns in the same Session and workspace', async () => {
    const control = {
      taskId: 'task-cross-turn',
      status: () => task('backgrounded'),
      output: vi.fn(async () => ({
        taskId: 'task-cross-turn',
        status: 'backgrounded',
        data: '',
        nextOffset: 0,
        totalBytes: 0,
        localEvidenceTruncated: false,
      })),
      wait: vi.fn(),
      input: vi.fn(),
    } as unknown as ProviderNeutralCommandTaskControl
    const sessionId = registerRuntimeCommandUnifiedExecSession(executionContext, 'task-cross-turn')
    const nextTurnContext = { ...executionContext, contextId: 'next-turn-context' }
    await expect(executeRuntimeCommandUnifiedWriteStdin({
      args: { session_id: sessionId, 'yield-time_ms': 0 },
      executionContext: nextTurnContext,
      resolveControl: () => control,
    })).resolves.toMatchObject({ ok: true, session_id: sessionId })
    await expect(executeRuntimeCommandUnifiedWriteStdin({
      args: { session_id: sessionId, 'yield-time_ms': 0 },
      executionContext: { ...nextTurnContext, workspaceRoot: 'C:\\other' },
      resolveControl: () => control,
    })).resolves.toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
  })

  it('distinguishes process completion from unread retained log tail across initial and follow-up pages', async () => {
    const fullLog = 'HEAD\n' + 'x'.repeat(6_689) + 'TAIL_SUMMARY\n' + 'y'.repeat(4_729)
    const bytes = Buffer.from(fullLog, 'utf8')
    expect(bytes.length).toBe(11_436)

    const runningPage = projectRuntimeCommandUnifiedExecInitialPage(executionContext, {
      taskId: 'task-tail-0',
      status: 'backgrounded',
      output: fullLog.slice(0, 128),
      outputOffset: 128,
      outputBytes: 128,
      localEvidenceTruncated: false,
    })
    expect(runningPage).toMatchObject({
      status: 'backgrounded',
      process_complete: false,
      output_complete: false,
      has_more_output: false,
      truncated: false,
    })

    const initialPage = projectRuntimeCommandUnifiedExecInitialPage(executionContext, {
      retainedTaskId: 'task-tail-1',
      status: 'completed',
      exitCode: 0,
      output: bytes.subarray(0, 6_694).toString('utf8'),
      outputOffset: 6_694,
      outputBytes: bytes.length,
      localEvidenceTruncated: false,
    })
    expect(initialPage).toMatchObject({
      status: 'completed',
      exit_code: 0,
      process_complete: true,
      output_complete: false,
      has_more_output: true,
      truncated: true,
      start_offset: 0,
      next_offset: 6_694,
      output_bytes: 11_436,
      read_output: {
        session_id: initialPage.session_id,
        output_offset: 6_694,
      },
    })
    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        ...initialPage,
        chunk_id: generateRuntimeCommandUnifiedExecChunkId(),
        wall_time_seconds: 1.25,
      },
    })).toMatchObject({
      status: 'completed',
      exit_code: 0,
      process_complete: true,
      output_complete: false,
      has_more_output: true,
      truncated: true,
      read_output: initialPage.read_output,
    })

    const control = {
      taskId: 'task-tail-1',
      status: () => task('completed'),
      wait: vi.fn(async () => task('completed')),
      input: vi.fn(),
      output: vi.fn(async (offset: number, limit: number) => ({
        taskId: 'task-tail-1',
        status: 'completed' as const,
        data: bytes.subarray(offset, offset + limit).toString('utf8'),
        nextOffset: Math.min(bytes.length, offset + limit),
        totalBytes: bytes.length,
        localEvidenceTruncated: false,
      })),
    } as unknown as ProviderNeutralCommandTaskControl

    const tailPage = await executeRuntimeCommandUnifiedWriteStdin({
      args: initialPage.read_output,
      executionContext,
      resolveControl: () => control,
    })
    expect(tailPage).toMatchObject({
      ok: true,
      status: 'completed',
      exit_code: 0,
      process_complete: true,
      output_complete: true,
      has_more_output: false,
      truncated: false,
      start_offset: 6_694,
      next_offset: 11_436,
      output_bytes: 11_436,
    })
    expect(tailPage.output).toContain('TAIL_SUMMARY')
    expect(tailPage).not.toHaveProperty('read_output')
    expect(safeRuntimeTaskOutputCapabilityDataForModel({ toolName: 'task_output', data: tailPage })).toMatchObject({
      status: 'completed',
      exit_code: 0,
      process_complete: true,
      output_complete: true,
      has_more_output: false,
      truncated: false,
    })
  })

  it('delivers head + tail on settled oversized exec_command and reads the exact omitted middle range via read_output', async () => {
    const fullLog = 'HEAD_BANNER\n' + 'a'.repeat(1_200) + 'MIDDLE_SECRET_1\n' + 'b'.repeat(2_500) + 'MIDDLE_SECRET_2\n' + 'c'.repeat(1_200) + '\nFINAL_EXIT_SUMMARY\n'
    const bytes = Buffer.from(fullLog, 'utf8')
    const maxOutputTokens = 400 // 1,600-byte page budget

    const readSlice = (localEvidenceTruncated = false) => async (offset: number, limit: number) => {
      const end = Math.min(bytes.length, offset + limit)
      return {
        taskId: 'task-head-tail',
        status: 'completed' as const,
        data: bytes.subarray(offset, end).toString('utf8'),
        nextOffset: end,
        totalBytes: bytes.length,
        localEvidenceTruncated,
      }
    }

    // While still running, initial output remains a contiguous prefix page.
    const runningWindow = await readRuntimeCommandUnifiedExecInitialOutput(readSlice(), maxOutputTokens, false)
    expect(runningWindow.omittedBytes).toBeUndefined()
    expect(runningWindow.tailStartOffset).toBeUndefined()
    expect(runningWindow.nextOffset).toBe(1_600)
    expect(runningWindow.data).toBe(bytes.subarray(0, 1_600).toString('utf8'))

    // When local log retention was truncated early, do not claim the capped file end is the command tail.
    const incompleteWindow = await readRuntimeCommandUnifiedExecInitialOutput(readSlice(true), maxOutputTokens, true)
    expect(incompleteWindow.omittedBytes).toBeUndefined()
    expect(incompleteWindow.tailStartOffset).toBeUndefined()
    expect(incompleteWindow.nextOffset).toBe(1_600)

    // When settled with complete log retention, initial output delivers head + marker + tail within budget.
    const settledWindow = await readRuntimeCommandUnifiedExecInitialOutput(readSlice(), maxOutputTokens, true)
    expect(Buffer.byteLength(settledWindow.data, 'utf8')).toBeLessThanOrEqual(maxOutputTokens * 4)
    expect(settledWindow.data).toContain('HEAD_BANNER\n')
    expect(settledWindow.data).toContain('\nFINAL_EXIT_SUMMARY\n')
    expect(settledWindow.omittedBytes).toBe(settledWindow.tailStartOffset! - settledWindow.nextOffset)

    const initialPage = projectRuntimeCommandUnifiedExecInitialPage(executionContext, {
      retainedTaskId: 'task-head-tail',
      status: 'completed',
      exitCode: 0,
      output: settledWindow.data,
      outputOffset: settledWindow.nextOffset,
      outputBytes: settledWindow.totalBytes,
      omittedBytes: settledWindow.omittedBytes,
      tailStartOffset: settledWindow.tailStartOffset,
      localEvidenceTruncated: false,
    }, maxOutputTokens)

    expect(snapshotCanonicalRuntimeJson(initialPage)).not.toBeNull()
    expect(initialPage).toMatchObject({
      status: 'completed',
      exit_code: 0,
      process_complete: true,
      output_complete: false,
      has_more_output: true,
      truncated: true,
      start_offset: 0,
      next_offset: settledWindow.nextOffset,
      omitted_bytes: settledWindow.omittedBytes,
      tail_start_offset: settledWindow.tailStartOffset,
      output_bytes: bytes.length,
      read_output: {
        session_id: initialPage.session_id,
        output_offset: settledWindow.nextOffset,
        output_limit: 1_600,
        max_output_tokens: maxOutputTokens,
      },
    })
    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        ...initialPage,
        chunk_id: generateRuntimeCommandUnifiedExecChunkId(),
        wall_time_seconds: 0.5,
      },
    })).toMatchObject({
      omitted_bytes: settledWindow.omittedBytes,
      tail_start_offset: settledWindow.tailStartOffset,
      read_output: initialPage.read_output,
    })

    const control = {
      taskId: 'task-head-tail',
      status: () => task('completed'),
      wait: vi.fn(async () => task('completed')),
      input: vi.fn(),
      output: vi.fn(readSlice()),
    } as unknown as ProviderNeutralCommandTaskControl

    const middleChunks: string[] = []
    let cursorArgs: Record<string, unknown> | undefined = initialPage.read_output
    let steps = 0
    while (cursorArgs) {
      steps += 1
      const page = await executeRuntimeCommandUnifiedWriteStdin({
        args: cursorArgs,
        executionContext,
        resolveControl: () => control,
      })
      expect(snapshotCanonicalRuntimeJson(page)).not.toBeNull()
      middleChunks.push(String(page.output))
      if (page.has_more_output) {
        expect(page.output_complete).toBe(false)
        expect(page.truncated).toBe(true)
        cursorArgs = page.read_output as Record<string, unknown>
      } else {
        expect(page.output_complete).toBe(true)
        expect(page.truncated).toBe(false)
        expect(page.next_offset).toBe(settledWindow.tailStartOffset)
        expect(page).not.toHaveProperty('read_output')
        cursorArgs = undefined
      }
    }
    expect(steps).toBe(3)
    const marker = formatRuntimeCommandUnifiedExecMiddleOmissionMarker(
      settledWindow.omittedBytes!,
      settledWindow.nextOffset,
      settledWindow.tailStartOffset!,
    )
    const [headPart, tailPart] = settledWindow.data.split(marker)
    expect(`${headPart}${middleChunks.join('')}${tailPart}`).toBe(fullLog)
  })

  it('projects orphaned_unconfirmed with process_state: unknown and process_complete: false without deleting its notification', async () => {
    const orphanNotification = enqueueRuntimeTaskNotification({
      sessionId: executionContext.sessionId,
      workspacePath: executionContext.workspaceRoot,
      taskId: 'task-orphan',
      priority: 'next',
      kind: 'background_command_orphaned',
      status: 'failed',
      data: { terminalStatus: 'orphaned_unconfirmed' },
    })
    const orphanTask = {
      taskId: 'task-orphan',
      description: 'detached broker task',
      command: 'npm test',
      status: 'orphaned_unconfirmed' as const,
      createdAt: new Date(0).toISOString(),
      outputBytes: 6,
      maxOutputPreviewBytes: 4_000,
    } as never
    const control = {
      taskId: 'task-orphan',
      status: () => orphanTask,
      wait: vi.fn(async () => orphanTask),
      input: vi.fn(),
      output: vi.fn(async () => ({
        taskId: 'task-orphan',
        status: 'orphaned_unconfirmed' as const,
        data: 'orphan',
        nextOffset: 6,
        totalBytes: 6,
        localEvidenceTruncated: false,
      })),
    } as unknown as ProviderNeutralCommandTaskControl

    const sessionId = registerRuntimeCommandUnifiedExecSession(executionContext, 'task-orphan')
    const polled = await executeRuntimeCommandUnifiedWriteStdin({
      args: { session_id: sessionId, 'yield-time_ms': 0 },
      executionContext,
      resolveControl: () => control,
    })

    expect(polled).toMatchObject({
      ok: true,
      status: 'orphaned_unconfirmed',
      process_state: 'unknown',
      process_complete: false,
    })
    expect(safeRuntimeTaskOutputCapabilityDataForModel({ toolName: 'task_output', data: polled })).toMatchObject({
      status: 'orphaned_unconfirmed',
      process_state: 'unknown',
      process_complete: false,
    })
    expect(listRuntimeTaskNotifications()).toEqual([orphanNotification])
  })
})

function task(status: 'backgrounded' | 'completed' | 'killed') {
  return {
    taskId: 'task-native-1',
    description: 'interactive command',
    command: 'Read-Host',
    status,
    createdAt: new Date(0).toISOString(),
    outputBytes: 0,
    maxOutputPreviewBytes: 4_000,
    exitCode: status === 'completed' ? 0 : undefined,
  } as never
}

describe('runtime task notification queue, reservations, and retention', () => {
  const TEST_SCOPE = Object.freeze({ sessionId: 'session-1', workspacePath: 'D:/workspace/project' })

  afterEach(() => {
    resetRuntimeTaskNotificationsForTests()
    vi.useRealTimers()
  })

  it('projects only scoped handles to the model and requires both session and workspace for list/drain', () => {
    const prompt = formatRuntimeTaskNotificationsForSystemPrompt([{
      id: 'notification-secret', priority: 'next', kind: 'background_command_completed', taskId: 'task-secret',
      sessionId: 'session-secret', workspacePath: 'D:/private/workspace', origin: 'agent', autoResumeEligible: true,
      status: 'completed', title: 'Background command status changed', message: 'Background command completed.',
      data: { task_handle: 'task-scoped-1', taskId: 'task-secret', logPath: 'D:/private/output.log', exitCode: 0 },
      createdAt: '2026-08-08T00:00:00.000Z',
    }])
    expect(prompt).toContain('&quot;task_handle&quot;:&quot;task-scoped-1&quot;')
    expect(prompt).toContain('&quot;exitCode&quot;:0')
    for (const secret of ['task-secret', 'session-secret', 'private', 'notification-secret']) {
      expect(prompt).not.toContain(secret)
    }

    enqueueRuntimeTaskNotification({ priority: 'next', kind: 'background_command_completed', sessionId: 'session-1', workspacePath: 'D:/workspace/left', taskId: 'left-task' })
    enqueueRuntimeTaskNotification({ priority: 'next', kind: 'background_command_completed', sessionId: 'session-1', workspacePath: 'D:/workspace/right', taskId: 'right-task' })
    expect(listRuntimeTaskNotifications({ sessionId: 'session-1', workspacePath: 'd:\\workspace\\right\\' })).toEqual([expect.objectContaining({ taskId: 'right-task' })])
    expect(drainRuntimeTaskNotifications({ sessionId: 'session-1', workspacePath: 'D:/workspace/right' })).toEqual([expect.objectContaining({ taskId: 'right-task' })])
    expect(listRuntimeTaskNotifications({ sessionId: 'session-1', workspacePath: 'D:/workspace/left' })).toEqual([expect.objectContaining({ taskId: 'left-task' })])
  })

  it('enforces exclusive exact-capability reservation leases, snapshot isolation, priority order, abort, and expiry', () => {
    const notification = enqueueRuntimeTaskNotification({ priority: 'next', kind: 'background_command_completed', taskId: 'task-1', ...TEST_SCOPE })
    const lease = reserveRuntimeTaskNotifications(TEST_SCOPE)!
    expect(lease.notifications).toEqual([expect.objectContaining({ id: notification.id })])
    expect(reserveRuntimeTaskNotifications(TEST_SCOPE)).toBeUndefined()
    expect(claimRuntimeTaskNotification({ notificationId: notification.id, ...TEST_SCOPE })).toBeUndefined()
    expect(drainRuntimeTaskNotifications(TEST_SCOPE)).toEqual([])
    expect(acknowledgeRuntimeTaskCompletionNotification({ taskId: 'task-1', ...TEST_SCOPE })).toBe(0)
    const copiedLease = { ...lease } as RuntimeTaskNotificationReservationLease
    expect(acknowledgeRuntimeTaskNotificationReservation(copiedLease)).toBeUndefined()
    expect(releaseRuntimeTaskNotificationReservation(copiedLease)).toBe(false)
    expect(releaseRuntimeTaskNotificationReservation(lease)).toBe(true)
    expect(claimRuntimeTaskNotification({ notificationId: notification.id, ...TEST_SCOPE })).toEqual(expect.objectContaining({ id: notification.id }))

    const data = { nested: { state: 'before' }, list: [{ count: 1 }] }
    enqueueRuntimeTaskNotification({ priority: 'later', kind: 'later-event', createdAt: '2026-08-01T00:00:00.000Z', ...TEST_SCOPE })
    enqueueRuntimeTaskNotification({ priority: 'next', kind: 'next-event', createdAt: '2026-08-03T00:00:00.000Z', data, ...TEST_SCOPE })
    enqueueRuntimeTaskNotification({ priority: 'now', kind: 'now-event', createdAt: '2026-08-04T00:00:00.000Z', ...TEST_SCOPE })
    const defaultLease = reserveRuntimeTaskNotifications(TEST_SCOPE)!
    data.nested.state = 'after'
    data.list[0]!.count = 2
    expect(defaultLease.notifications.map((item) => item.kind)).toEqual(['now-event', 'next-event'])
    expect(defaultLease.notifications[1]!.data).toEqual({ nested: { state: 'before' }, list: [{ count: 1 }] })
    expect(Object.isFrozen(defaultLease.notifications[1]!.data)).toBe(true)
    expect(releaseRuntimeTaskNotificationReservation(defaultLease)).toBe(true)
    const allLease = reserveRuntimeTaskNotifications({ ...TEST_SCOPE, includeLater: true })!
    expect(allLease.notifications.map((item) => item.kind)).toEqual(['now-event', 'next-event', 'later-event'])
    expect(acknowledgeRuntimeTaskNotificationReservation(allLease)).toBe(3)

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const bad = enqueueRuntimeTaskNotification({ priority: 'next', kind: 'cyclic', data: cyclic, ...TEST_SCOPE })
    expect(() => reserveRuntimeTaskNotifications(TEST_SCOPE)).toThrow(/safely snapshotted/u)
    expect(claimRuntimeTaskNotification({ notificationId: bad.id, ...TEST_SCOPE })).toEqual(expect.objectContaining({ id: bad.id }))

    const first = enqueueRuntimeTaskNotification({ priority: 'next', kind: 'abort-event', ...TEST_SCOPE })
    const controller = new AbortController()
    const abortLease = reserveRuntimeTaskNotifications({ ...TEST_SCOPE, signal: controller.signal })!
    controller.abort()
    expect(drainRuntimeTaskNotifications(TEST_SCOPE)).toEqual([expect.objectContaining({ id: first.id })])
    enqueueRuntimeTaskNotification({ priority: 'next', kind: 'already-aborted', ...TEST_SCOPE })
    expect(reserveRuntimeTaskNotifications({ ...TEST_SCOPE, signal: controller.signal })).toBeUndefined()
    expect(releaseRuntimeTaskNotificationReservation(abortLease)).toBe(false)
    expect(() => reserveRuntimeTaskNotifications({ ...TEST_SCOPE, leaseDurationMs: 0 })).toThrow('leaseDurationMs')
    expect(() => reserveRuntimeTaskNotifications({ sessionId: '', workspacePath: TEST_SCOPE.workspacePath })).toThrow('sessionId')
    expect(drainRuntimeTaskNotifications(TEST_SCOPE)).toHaveLength(1)
    expect(reserveRuntimeTaskNotifications(TEST_SCOPE)).toBeUndefined()

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-29T00:00:00.000Z'))
    enqueueRuntimeTaskNotification({ priority: 'now', kind: 'expiring-event', ...TEST_SCOPE })
    const expiringLease = reserveRuntimeTaskNotifications({ ...TEST_SCOPE, leaseDurationMs: 50 })!
    vi.advanceTimersByTime(50)
    expect(acknowledgeRuntimeTaskNotificationReservation(expiringLease)).toBeUndefined()
    expect(drainRuntimeTaskNotifications(TEST_SCOPE)).toEqual([expect.objectContaining({ kind: 'expiring-event' })])
  })

  it('handles colliding or reused notification and lease IDs without overwriting or transferring lease authority', () => {
    const seq = ['notification-collision', 'notification-collision', 'notification-right', 'lease-collision', 'lease-collision', 'lease-right']
    __runtimeTaskNotificationQueueTestHooks.setRandomUuidFactory(() => seq.shift() ?? 'unexpected')
    const leftScope = { sessionId: 'session-left', workspacePath: 'D:/workspace/left' }
    const rightScope = { sessionId: 'session-right', workspacePath: 'D:/workspace/right' }
    const left = enqueueRuntimeTaskNotification({ priority: 'now', kind: 'runtime_state_changed', ...leftScope })
    const right = enqueueRuntimeTaskNotification({ priority: 'now', kind: 'runtime_state_changed', ...rightScope })
    expect(left.id).not.toBe(right.id)
    const leftLease = reserveRuntimeTaskNotifications(leftScope)!
    const rightLease = reserveRuntimeTaskNotifications(rightScope)!
    expect(leftLease.leaseId).not.toBe(rightLease.leaseId)
    expect(acknowledgeRuntimeTaskNotificationReservation(leftLease)).toBe(1)
    expect(acknowledgeRuntimeTaskNotificationReservation(rightLease)).toBe(1)

    __runtimeTaskNotificationQueueTestHooks.setRandomUuidFactory(() => 'fixed-notification')
    const first = enqueueRuntimeTaskNotification({ priority: 'now', kind: 'runtime_state_changed', ...TEST_SCOPE })
    expect(() => enqueueRuntimeTaskNotification({ priority: 'next', kind: 'runtime_state_changed', ...TEST_SCOPE })).toThrow(/unique runtime-task id/u)
    expect(listRuntimeTaskNotifications(TEST_SCOPE)).toEqual([expect.objectContaining({ id: first.id })])
    const leaseValues = ['right-notification', 'fixed-lease']
    __runtimeTaskNotificationQueueTestHooks.setRandomUuidFactory(() => leaseValues.shift() ?? 'fixed-lease')
    const right2 = enqueueRuntimeTaskNotification({ priority: 'next', kind: 'runtime_state_changed', ...rightScope })
    const firstLease = reserveRuntimeTaskNotifications(TEST_SCOPE)!
    expect(() => reserveRuntimeTaskNotifications(rightScope)).toThrow(/unique runtime-task-reservation id/u)
    expect(acknowledgeRuntimeTaskNotificationReservation(firstLease)).toBe(1)
    expect(claimRuntimeTaskNotification({ notificationId: right2.id, ...rightScope })).toEqual(expect.objectContaining({ id: right2.id }))

    const reuseSeq = ['reused-notification', 'reused-lease', 'reused-notification', 'reused-lease']
    __runtimeTaskNotificationQueueTestHooks.setRandomUuidFactory(() => reuseSeq.shift() ?? 'unexpected')
    const n1 = enqueueRuntimeTaskNotification({ priority: 'now', kind: 'runtime_state_changed', ...TEST_SCOPE })
    const l1 = reserveRuntimeTaskNotifications(TEST_SCOPE)!
    expect(acknowledgeRuntimeTaskNotificationReservation(l1)).toBe(1)
    const n2 = enqueueRuntimeTaskNotification({ priority: 'next', kind: 'runtime_state_changed', ...TEST_SCOPE })
    const l2 = reserveRuntimeTaskNotifications(TEST_SCOPE)!
    expect(n2.id).toBe(n1.id)
    expect(l2.leaseId).toBe(l1.leaseId)
    expect(acknowledgeRuntimeTaskNotificationReservation(l1)).toBeUndefined()
    expect(releaseRuntimeTaskNotificationReservation(l1)).toBe(false)
    expect(acknowledgeRuntimeTaskNotificationReservation(l2)).toBe(1)
  })

  it('bounds per-session retention, preserves long payloads, expires old items, and resets on shutdown', () => {
    const scopeA = { sessionId: 'session-a', workspacePath: 'D:/workspace/a' }
    const scopeB = { sessionId: 'session-b', workspacePath: 'D:/workspace/b' }
    const longMarker = 'END_OF_LONG_PAYLOAD_' + 'x'.repeat(3_600)
    enqueueRuntimeTaskNotification({ priority: 'now', kind: 'background_command_completed', taskId: 'task-a1', data: { task_handle: 'handle-a1', summary: longMarker }, ...scopeA })
    enqueueRuntimeTaskNotification({ priority: 'next', kind: 'background_command_completed', taskId: 'task-a2', data: { task_handle: 'handle-a2', exitCode: 0 }, ...scopeA })
    for (let index = 0; index < 1_050; index += 1) {
      enqueueRuntimeTaskNotification({ priority: 'later', kind: `noisy-${index}`, ...scopeB })
    }
    const leaseA = reserveRuntimeTaskNotifications(scopeA)!
    expect(leaseA.notifications).toHaveLength(2)
    expect(formatRuntimeTaskNotificationsForSystemPrompt(leaseA.notifications)).toContain(longMarker)
    expect(acknowledgeRuntimeTaskNotificationReservation(leaseA)).toBe(2)
    const retainedB = listRuntimeTaskNotifications({ ...scopeB, includeLater: true })
    expect(retainedB).toHaveLength(1_000)
    expect(retainedB[0]?.kind).toBe('noisy-50')

    resetRuntimeTaskNotificationsForTests()
    let now = Date.parse('2026-08-01T00:00:00.000Z')
    __runtimeTaskNotificationQueueTestHooks.setNowFactory(() => now)
    enqueueRuntimeTaskNotification({ priority: 'later', kind: 'old-event' })
    now += 7 * 24 * 60 * 60 * 1_000
    expect(listRuntimeTaskNotifications({ includeLater: true })).toEqual([])

    resetRuntimeTaskNotificationsForTests()
    const listener = vi.fn()
    subscribeRuntimeTaskNotifications(listener)
    enqueueRuntimeTaskNotification({ priority: 'next', kind: 'before-shutdown', ...TEST_SCOPE })
    reserveRuntimeTaskNotifications({ ...TEST_SCOPE, leaseDurationMs: 60_000 })
    shutdownRuntimeTaskNotifications()
    enqueueRuntimeTaskNotification({ priority: 'next', kind: 'after-shutdown', ...TEST_SCOPE })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listRuntimeTaskNotifications(TEST_SCOPE)).toEqual([expect.objectContaining({ kind: 'after-shutdown' })])
  })
})

describe('read-only task history index and description readback integration', () => {
  const parent = path.resolve('.tmp/test-artifacts/unified-exec-history')
  const result = { status: 'completed' as const, createdAt: '2026-09-18T00:00:00Z', updatedAt: '2026-09-18T00:00:12Z', exitCode: 0, description: 'Build' }
  let historyRoot = ''
  let directory = ''

  beforeAll(() => {
    fs.mkdirSync(parent, { recursive: true })
    historyRoot = fs.mkdtempSync(path.join(parent, 'readback-root-'))
    configureProviderNeutralCommandTaskHistoryRoot(historyRoot)
  })

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    directory = fs.mkdtempSync(path.join(parent, 'history-'))
  })

  afterEach(() => {
    if (directory && path.dirname(directory) === parent) fs.rmSync(directory, { recursive: true, force: true })
    directory = ''
  })

  afterAll(async () => {
    resetRuntimeCommandUnifiedExecSessionsForTests()
    await shutdownProviderNeutralCommandServices()
    if (historyRoot && path.dirname(historyRoot) === parent) fs.rmSync(historyRoot, { recursive: true, force: true })
  })

  it('persists history results/removals, preserves unknown fields, rejects corrupt indices, and recovers from write errors', async () => {
    const file = path.join(directory, 'task.log')
    fs.writeFileSync(file, 'retained output')
    const history = new ProviderNeutralCommandTaskHistory(directory)
    await history.observe('task', result)
    await Promise.all([history.remove(['task', 'unknown']), history.observe('task', result), history.observe('later', { ...result, status: 'failed', exitCode: 1 })])
    const reopened = new ProviderNeutralCommandTaskHistory(directory).read()
    expect(reopened.task).toMatchObject({ removed: true, result })
    expect(reopened.unknown).toEqual({ removed: true })
    expect(reopened.later).toMatchObject({ result: { status: 'failed', exitCode: 1 } })
    expect(fs.readFileSync(file, 'utf8')).toBe('retained output')
    await history.show('task')
    expect(new ProviderNeutralCommandTaskHistory(directory).read().task.removed).toBeUndefined()

    await history.observe('__proto__', result)
    await history.remove(['__proto__', 'constructor'])
    expect(history.read()['__proto__']).toMatchObject({ removed: true, result })
    expect(history.read()['constructor']).toEqual({ removed: true })
    await expect(history.remove(['../outside'])).rejects.toThrow('invalid_task_id')

    const extraDir = path.join(directory, 'extra-fields')
    fs.mkdirSync(extraDir)
    const extraFile = path.join(extraDir, 'task-history-view.json')
    fs.writeFileSync(extraFile, JSON.stringify({ schemaVersion: 1, futureTop: { kept: true }, entries: { task: { futureEntry: 42, result: { ...result, futureResult: 'retained privately' } } } }))
    const extraHistory = new ProviderNeutralCommandTaskHistory(extraDir)
    expect(extraHistory.read().task.result).not.toHaveProperty('futureResult')
    await extraHistory.remove(['task'])
    expect(JSON.parse(fs.readFileSync(extraFile, 'utf8'))).toMatchObject({ futureTop: { kept: true }, entries: { task: { futureEntry: 42, result: { futureResult: 'retained privately' }, removed: true } } })

    for (const [index, bytes] of ['{"schemaVersion":2,"entries":{},"future":true}', '{invalid'].entries()) {
      const corruptDir = path.join(directory, `corrupt-${index}`)
      fs.mkdirSync(corruptDir)
      const corruptFile = path.join(corruptDir, 'task-history-view.json')
      fs.writeFileSync(corruptFile, bytes)
      const corrupt = new ProviderNeutralCommandTaskHistory(corruptDir)
      expect(() => corrupt.read()).toThrow()
      await expect(corrupt.observe('task', result)).rejects.toThrow()
      await corrupt.flush()
      expect(corrupt.persistenceError).toBe('task_history_write_failed')
      expect(fs.readFileSync(corruptFile, 'utf8')).toBe(bytes)
    }

    const occupied = path.join(directory, 'occupied')
    fs.writeFileSync(occupied, 'not a directory')
    const recovering = new ProviderNeutralCommandTaskHistory(occupied)
    await expect(recovering.observe('task', result)).rejects.toThrow()
    expect(recovering.persistenceError).toBe('task_history_write_failed')
    fs.unlinkSync(occupied)
    await recovering.observe('task', result)
    expect(recovering.persistenceError).toBeUndefined()
    expect(recovering.read().task.result).toEqual(result)
  })

  it.each([
    { name: '100emoji', description: '😀'.repeat(100) },
    { name: '101emoji', description: '😀'.repeat(101) },
    { name: '200emoji', description: '😀'.repeat(200) },
    { name: '200ascii', description: 'a'.repeat(200) },
    { name: 'mixed', description: 'a'.repeat(100) + '😀'.repeat(100) },
  ])('reads an accepted $name task after its live owner has gone without upgrading its execution facts', async ({ name, description }) => {
    const context = {
      sessionId: 'description-session', contextId: 'description-session',
      workspaceRoot: path.join(historyRoot, `workspace-${name}`), actor: 'main-agent' as const,
      runPosture: 'normal-task' as const, persistence: 'runtime' as const,
    }
    const outputDirectory = path.join(historyRoot, createProviderNeutralCommandTaskScopeDirectoryName(createProviderNeutralCommandTaskScopeKey(context)))
    fs.mkdirSync(context.workspaceRoot, { recursive: true })
    installToolsRuntimeLocaleGuardPort({
      createRuntimeProcessLocaleGuard: () => ({ env: {}, snapshot: { schemaVersion: 1, platform: 'win32', shellKind: 'unknown', preferredEncoding: 'utf-8', fallbackEncodings: [], utf8ShimApplied: false, envOverrides: {} } }),
      createRuntimeOutputDecoder: (_guard, options = {}) => {
        const encoding = options.primaryEncoding ?? 'utf-8', decoder = new TextDecoder(encoding)
        return { decode: (chunk) => decoder.decode(chunk, { stream: true }), flush: () => decoder.decode(), summary: () => ({ primaryEncoding: encoding, currentEncoding: encoding, fallbackDecodeCount: 0, replacementCount: 0, corruptionDetected: false }) }
      },
      mergeRuntimeOutputDecodingSummaries: (stdout) => stdout,
    })
    const input = { command: 'synthetic-no-OS-process', description }
    const resolution = resolveShellCommandLifecycleBinding({ commandInput: input })
    if (resolution.status !== 'resolved') throw new Error('Expected accepted lifecycle')
    const stdout = new PassThrough()
    let finish!: (terminal: SandboxCommandTerminal) => void
    const launch = vi.fn(async () => ({ stdout, stderr: null, completion: new Promise<SandboxCommandTerminal>((resolve) => { finish = resolve }), killTree: vi.fn(async () => {}) }))
    const manager = createSandboxCommandTaskManager({ supervisor: createSandboxCommandSupervisor({ launcher: { launch } }), outputDirectory, createTaskId: () => `description-${name}` })
    try {
      const started = await manager.start(input, { lifecycle: resolution.binding })
      stdout.end('Original 中文😀 LOG_TAIL')
      finish({ exitCode: 0 })
      expect((await manager.wait(started.taskId)).status).toBe('completed')
      await manager.shutdown()
      expect(readRecoveredSandboxCommandTask(outputDirectory, started.taskId)!.snapshot).toMatchObject({ description, status: 'orphaned_unconfirmed', targetProcessFinalStateKnown: false })
      expect(await readProviderNeutralCommandTaskOutputPage(context, { taskId: started.taskId })).toMatchObject({ ok: true, content: 'Original 中文😀 LOG_TAIL' })
      const session_id = registerRuntimeCommandUnifiedExecSession(context, started.taskId, 0, true)
      expect(await executeRuntimeCommandUnifiedWriteStdin({ args: { session_id, 'yield-time_ms': 0, output_offset: 0 }, executionContext: context, resolveControl: resolveProviderNeutralCommandUnifiedExecControl }))
        .toMatchObject({ ok: true, output: 'Original 中文😀 LOG_TAIL', status: 'orphaned_unconfirmed' })
      expect(await executeRuntimeCommandUnifiedWriteStdin({ args: { session_id, terminate: true }, executionContext: context, resolveControl: resolveProviderNeutralCommandUnifiedExecControl }))
        .toMatchObject({ ok: false, termination: 'unconfirmed', status: 'orphaned_unconfirmed' })
      expect(await readProviderNeutralCommandTaskOutputPage({ ...context, sessionId: 'other-session', contextId: 'other-context' }, { taskId: started.taskId })).toMatchObject({ ok: false })
      expect(fs.readFileSync(path.join(outputDirectory, `${started.taskId}.log`), 'utf8')).toBe('Original 中文😀 LOG_TAIL')
      expect(launch).toHaveBeenCalledOnce()
    } finally {
      await manager.shutdown()
    }
  })
})
