// SPDX-License-Identifier: MPL-2.0
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as fsPromises from 'node:fs/promises'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { once } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createSandboxCommandTaskManager as createManager,
  readRecoveredSandboxCommandTasks,
  readRecoveredSandboxCommandTaskOutput,
  type RecoveredSandboxCommandTask,
} from './sandbox-command-task-manager'
import { installToolsRuntimeLocaleGuardPort } from './runtime-locale-guard-port'
import type {
  SandboxCommandExecution,
  SandboxCommandResult,
  SandboxCommandSupervisor,
  SandboxCommandTerminationReason,
} from './sandbox-command-supervisor'
import { createSandboxCommandSupervisor } from './sandbox-command-supervisor'
import { executeRuntimeCommandUnifiedWriteStdin, registerRuntimeCommandUnifiedExecSession } from './runtime-command-unified-exec-session'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { RuntimeCommandSandboxEvidence } from './runtime-command-broker-protocol'
import type { ShellCommandLifecycleBinding } from '@shared/commands/shellCommandLifecycle'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})

let artifactDirectory: string | undefined
const managers: ReturnType<typeof createManager>[] = []

function createSandboxCommandTaskManager(options: Parameters<typeof createManager>[0]) {
  const manager = createManager(options)
  managers.push(manager)
  return manager
}

const legacySandboxEvidence: RuntimeCommandSandboxEvidence = Object.freeze({
  type: 'codex_native_windows_elevated',
  schemaVersion: 1,
  policySha256: `sha256:${'a'.repeat(64)}`,
  networkAccess: 'restricted',
  filesystemEnforcement: 'acl_and_write_restricted_token',
  networkEnforcement: 'windows_firewall_offline_account',
  processTreeEnforcement: 'atomic_job_assignment',
  setupDeepReadinessVerified: true,
  runtimeAclPolicyApplied: true,
  nullDeviceAclApplied: true,
  setupWasLaunched: false,
  runnerProcessId: 101,
  targetProcessId: 202,
  runnerAccountSid: 'S-1-5-21-1000',
  restrictedTokenFlags: 0x0d,
  restrictingSidsSha256: `sha256:${'b'.repeat(64)}`,
  privateDesktopUsed: true,
  privateDesktopName: `HBSSandboxDesktop-${'c'.repeat(32)}`,
  jobLimitFlags: 0x2000,
  pipeClientPidVerified: true,
  targetTokenReverified: true,
  atomicJobMembershipReverified: true,
  jobAllowsBreakaway: false,
})

const breakawayLegacySandboxEvidence: RuntimeCommandSandboxEvidence = Object.freeze({
  ...legacySandboxEvidence,
  schemaVersion: 2,
  jobLimitFlags: 0x2800,
  jobAllowsBreakaway: true,
})

const currentSandboxEvidence: RuntimeCommandSandboxEvidence = Object.freeze({
  ...breakawayLegacySandboxEvidence,
  schemaVersion: 3,
  terminalSession: Object.freeze({ type: 'pipes', stdinOpen: false }),
})

const installUtf8LocaleGuardPort = () => {
  installToolsRuntimeLocaleGuardPort({
    createRuntimeProcessLocaleGuard: () => ({
      env: {},
      snapshot: {
        schemaVersion: 1,
        platform: 'win32',
        shellKind: 'unknown',
        preferredEncoding: 'utf-8',
        fallbackEncodings: [],
        utf8ShimApplied: false,
        envOverrides: {},
      },
    }),
    createRuntimeOutputDecoder: (_guard, options = {}) => {
      const primaryEncoding = options.primaryEncoding ?? 'utf-8'
      const decoder = new TextDecoder(primaryEncoding)
      return {
        decode: (chunk: Uint8Array) => decoder.decode(chunk, { stream: true }),
        flush: () => decoder.decode(),
        summary: () => ({
          primaryEncoding,
          currentEncoding: primaryEncoding,
          fallbackDecodeCount: 0,
          replacementCount: 0,
          corruptionDetected: false,
        }),
      }
    },
    mergeRuntimeOutputDecodingSummaries: (stdout) => stdout,
  })
}

function terminalResult(
  status: 'completed' | 'killed',
  terminationReason?: 'host_shutdown',
): Readonly<SandboxCommandResult> {
  return {
    status,
    targetProcessSpawnState: 'started',
    targetProcessFinalStateKnown: true,
    exitCode: status === 'completed' ? 0 : null,
    signal: null,
    ...(terminationReason ? { terminationReason } : {}),
    stdout: '',
    stderr: '',
    combinedOutput: '',
    producedOutputBytes: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
    combinedOutputTruncated: false,
    outputTruncated: false,
    outputEncoding: {
      primaryEncoding: 'utf-8',
      currentEncoding: 'utf-8',
      fallbackDecodeCount: 0,
      replacementCount: 0,
      corruptionDetected: false,
    },
  }
}

function backgroundControlStubs(commandId: string) {
  return {
    commandId,
    prepareBackgroundHandoffReceipt: vi.fn(async () => Object.freeze({
      commandId,
      eventId: `runtime-command:${commandId}:event:2`,
      sequence: 2,
      aggregateVersion: 2,
      payloadSha256: 'a'.repeat(64),
    })),
    handoff: vi.fn(async () => undefined),
    renewBackgroundLease: vi.fn(async () => undefined),
  }
}

function lifecycle(
  overrides: Partial<ShellCommandLifecycleBinding> = {},
): Readonly<ShellCommandLifecycleBinding> {
  return Object.freeze({
    schemaVersion: 1,
    description: null,
    runInBackground: false,
    backgroundEnabled: true,
    foregroundTimeoutMs: 120_000,
    autoBackgroundAfterMs: 15_000,
    backgroundLeaseMs: 120_000,
    hardSafetyTimeoutMs: 86_400_000,
    ...overrides,
  })
}

function controlledExecution(input: {
  commandId: string
  prepareFailure?: Error
  handoffFailure?: Error
  timeoutAuthority?: 'supervisor' | 'backend'
  foregroundDeadlineAtMs?: number
  hardSafetyDeadlineAtMs?: number
  producedOutputBytes?: number
  outputTruncated?: boolean
}) {
  let status: ReturnType<SandboxCommandExecution['status']> = 'running'
  let resolveCompletion!: (result: Readonly<SandboxCommandResult>) => void
  const completion = new Promise<Readonly<SandboxCommandResult>>((resolve) => {
    resolveCompletion = resolve
  }).then((result) => {
    status = result.status
    return result
  })
  const finish = (
    nextStatus: 'completed' | 'killed',
    terminationReason?: 'timeout' | 'cancelled' | 'host_shutdown',
  ) => resolveCompletion({
    ...terminalResult(nextStatus),
    ...(input.producedOutputBytes === undefined
      ? {}
      : { producedOutputBytes: input.producedOutputBytes }),
    ...(input.outputTruncated === undefined
      ? {}
      : { outputTruncated: input.outputTruncated }),
    ...(terminationReason ? { terminationReason } : {}),
  })
  const prepareBackgroundHandoffReceipt = vi.fn(async () => {
    if (input.prepareFailure) throw input.prepareFailure
    return Object.freeze({
      commandId: input.commandId,
      eventId: `runtime-command:${input.commandId}:event:2`,
      sequence: 2,
      aggregateVersion: 2,
      payloadSha256: 'b'.repeat(64),
    })
  })
  const handoff = vi.fn(async () => {
    if (input.handoffFailure) throw input.handoffFailure
  })
  const renewBackgroundLease = vi.fn(async () => undefined)
  const cancel = vi.fn(async (reason: SandboxCommandTerminationReason = 'cancelled') => {
    if (status !== 'running') return
    finish('killed', reason === 'timeout' || reason === 'host_shutdown' ? reason : 'cancelled')
  })
  const execution: SandboxCommandExecution = {
    commandId: input.commandId,
    ...(input.timeoutAuthority ? { timeoutAuthority: input.timeoutAuthority } : {}),
    ...(input.foregroundDeadlineAtMs === undefined
      ? {}
      : { foregroundDeadlineAtMs: input.foregroundDeadlineAtMs }),
    ...(input.hardSafetyDeadlineAtMs === undefined
      ? {}
      : { hardSafetyDeadlineAtMs: input.hardSafetyDeadlineAtMs }),
    completion,
    status: () => status,
    timeoutMs: () => 120_000,
    extendTimeout: vi.fn(async () => 120_000),
    prepareBackgroundHandoffReceipt,
    handoff,
    renewBackgroundLease,
    cancel,
    writeStdin: vi.fn(async () => undefined),
    closeStdin: vi.fn(async () => undefined),
    resizeTerminal: vi.fn(async () => undefined),
  }
  return {
    execution,
    finish,
    prepareBackgroundHandoffReceipt,
    handoff,
    renewBackgroundLease,
    cancel,
  }
}

beforeEach(async () => {
  const artifactRoot = path.resolve(process.cwd(), '.tmp/test-artifacts')
  await mkdir(artifactRoot, { recursive: true })
  artifactDirectory = await mkdtemp(path.join(artifactRoot, 'ansi-task-output-'))
})

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(managers.splice(0).map(manager => manager.shutdown()))
  vi.restoreAllMocks()
  if (!artifactDirectory) return
  await rm(artifactDirectory, { recursive: true, force: true })
  artifactDirectory = undefined
})

describe('sandbox command task manager module initialization', () => {
  it('joins a natural exit across the foreground deadline while 235 interleaved fragments flush', async () => {
    installUtf8LocaleGuardPort()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let release!: () => void
    const disk = new Promise<void>(resolve => { release = resolve })
    const writes = vi.fn()
    vi.mocked(fsPromises.open).mockImplementationOnce(async (...args) => {
      const file = await actual.open(...args)
      const write = file.writeFile.bind(file)
      vi.spyOn(file, 'writeFile').mockImplementation(async (...batch) => {
        writes()
        await disk
        return write(...batch)
      })
      return file
    })
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const killTree = vi.fn(async () => undefined)
    const controls = backgroundControlStubs('fragmented')
    let exit!: (result: { exitCode: number }) => void
    const launcher = { launch: vi.fn(async () => ({
      ...controls, stdout, stderr, killTree,
      completion: new Promise<{ exitCode: number }>(resolve => { exit = resolve }),
    })) }
    const manager = createSandboxCommandTaskManager({
      supervisor: createSandboxCommandSupervisor({ launcher }),
      outputDirectory: artifactDirectory!,
    })
    const policy = lifecycle({ foregroundTimeoutMs: 10_000, autoBackgroundAfterMs: null })
    const task = await manager.start({ command: 'fragmented' }, { lifecycle: policy })
    const foreground = manager.observeForeground(task.taskId, policy)
    const fragments = Array.from({ length: 235 }, (_, i) => `fragment-${i}\n`)
    fragments.forEach((fragment, i) => (i % 2 ? stderr : stdout).write(fragment))
    expect(stdout.isPaused()).toBe(false)
    expect(stderr.isPaused()).toBe(false)
    stdout.end()
    stderr.end()
    exit({ exitCode: 0 })
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(writes).toHaveBeenCalledTimes(1)
      expect(controls.prepareBackgroundHandoffReceipt).not.toHaveBeenCalled()
      expect(controls.handoff).not.toHaveBeenCalled()
      const cancelDuringDrain = manager.cancel(task.taskId)
      expect(killTree).not.toHaveBeenCalled()
      release()
      await cancelDuringDrain
      const content = fragments.join('')
      expect(await foreground).toMatchObject({
        kind: 'completed', task: { status: 'completed', exitCode: 0, outputBytes: Buffer.byteLength(content) },
      })
      expect((await manager.output(task.taskId)).data).toBe(content)
      const next = await manager.start({ command: 'next' })
      exit({ exitCode: 3 })
      expect(await manager.wait(next.taskId)).toMatchObject({ status: 'completed', exitCode: 3 })
    } finally {
      release()
    }
  })

  it('reports log I/O failure without fabricating command termination or complete evidence', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    installUtf8LocaleGuardPort()
    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(fsPromises.open).mockImplementationOnce(async (...args) => {
      const handle = await actualFs.open(...args)
      vi.spyOn(handle, 'writeFile').mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
      return handle
    })
    const stdout = new PassThrough()
    let finish!: (terminal: { exitCode: number }) => void
    const killTree = vi.fn(async () => undefined)
    const supervisor = createSandboxCommandSupervisor({ launcher: { launch: async () => ({
      stdout, stderr: null, completion: new Promise(resolve => { finish = resolve }), killTree,
    }) } })
    const manager = createSandboxCommandTaskManager({ supervisor, outputDirectory: artifactDirectory })
    const started = await manager.start({ command: 'output' })
    stdout.end('retained only in preview')
    finish({ exitCode: 0 })
    expect(await manager.wait(started.taskId)).toMatchObject({
      status: 'completed', exitCode: 0, localEvidenceTruncated: true,
      error: 'sandbox_command_task_output_write_failed: disk full',
    })
    expect(await manager.output(started.taskId)).toMatchObject({
      status: 'completed', data: '', totalBytes: 0, localEvidenceTruncated: true,
      outputError: 'sandbox_command_task_output_write_failed: disk full',
    })
    expect(killTree).not.toHaveBeenCalled()
  })
  it.each([false, true])('retains output beyond 10 MiB for live and recovered paging (cancelled: %s)', async cancelled => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    installUtf8LocaleGuardPort()
    const stdout = new PassThrough()
    let finish!: (terminal: { exitCode: number | null }) => void
    const killTree = vi.fn(async () => { finish({ exitCode: null }) })
    const supervisor = createSandboxCommandSupervisor({ launcher: { launch: async () => ({
      stdout, stderr: null, completion: new Promise(resolve => { finish = resolve }), killTree,
    }) } })
    const manager = createSandboxCommandTaskManager({ supervisor, outputDirectory: artifactDirectory, createTaskId: () => 'complete-output' })
    const task = await manager.start({ command: 'large-output' })
    const chunk = Buffer.alloc(256 * 1024, 0x78)
    for (let index = 0; index < 44; index++) {
      if (!stdout.write(chunk)) await once(stdout, 'drain')
    }
    const suffix = '最后的错误 😀\n'
    stdout.end(suffix)
    if (cancelled) await manager.cancel(task.taskId)
    else finish({ exitCode: 1 })
    const snapshot = await manager.wait(task.taskId)
    expect(snapshot).toMatchObject({
      status: cancelled ? 'killed' : 'completed',
      outputBytes: chunk.length * 44 + Buffer.byteLength(suffix),
      localEvidenceTruncated: false,
    })
    expect(snapshot.outputTailPreview).toContain(suffix)
    expect(await manager.output(task.taskId, chunk.length * 44)).toMatchObject({ data: suffix, localEvidenceTruncated: false })
    const executionContext = { sessionId: 'complete-output-test', workspaceRoot: artifactDirectory } as ToolExecutionContext
    const sessionId = registerRuntimeCommandUnifiedExecSession(executionContext, task.taskId, chunk.length * 44)
    const received = await executeRuntimeCommandUnifiedWriteStdin({
      executionContext, args: { session_id: sessionId, 'yield-time_ms': 0 },
      resolveControl: () => ({
        taskId: task.taskId, status: () => manager.status(task.taskId),
        output: (offset, limit) => manager.output(task.taskId, offset, limit),
        wait: timeout => manager.wait(task.taskId, timeout),
        extendTimeout: (options: Parameters<SandboxCommandExecution['extendTimeout']>[0]) => manager.extendTimeout(task.taskId, options),
        cancel: () => manager.cancel(task.taskId), input: data => manager.input(task.taskId, data),
      }),
    })
    expect(received).toMatchObject({ ok: true, output: suffix, truncated: false, local_evidence_truncated: false })
    const [recovered] = readRecoveredSandboxCommandTasks(artifactDirectory)
    expect(await readRecoveredSandboxCommandTaskOutput(recovered, chunk.length * 44)).toMatchObject({ data: suffix, localEvidenceTruncated: false })
    if (!cancelled) expect(killTree).not.toHaveBeenCalled()
  })
  it('loads before the runtime locale guard port is installed', async () => {
    vi.resetModules()

    const taskManagerModule = await import('./sandbox-command-task-manager')

    expect(taskManagerModule.createSandboxCommandTaskManager).toBeTypeOf('function')
  })

  it.each([
    ['legacy v1', legacySandboxEvidence],
    ['legacy v2', breakawayLegacySandboxEvidence],
    ['current v3', currentSandboxEvidence],
  ] as const)('keeps validated %s evidence live but does not trust it after restart', async (_label, evidence) => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const durableOutput = 'durable output before restart'
    let resolveCompletion!: (result: Readonly<SandboxCommandResult>) => void
    const completion = new Promise<Readonly<SandboxCommandResult>>((resolve) => {
      resolveCompletion = resolve
    })
    const execution: SandboxCommandExecution = {
      ...backgroundControlStubs('evidence-command'),
      sandboxEvidence: evidence,
      completion,
      status: () => 'running',
      timeoutMs: () => 5_000,
      extendTimeout: vi.fn(async () => 5_000),
      cancel: vi.fn(async () => undefined),
      writeStdin: vi.fn(async () => undefined),
      closeStdin: vi.fn(async () => undefined),
      resizeTerminal: vi.fn(async () => undefined),
    }
    const supervisor = {
      start: vi.fn(async (
        _input: Parameters<SandboxCommandSupervisor['start']>[0],
        options: Parameters<SandboxCommandSupervisor['start']>[1],
      ) => {
        options?.onOutput?.({
          stream: 'stdout',
          offset: 0,
          endOffset: Buffer.byteLength(durableOutput),
          bytes: Buffer.from(durableOutput),
        })
        return execution
      }),
    } as unknown as SandboxCommandSupervisor
    const manager = createSandboxCommandTaskManager({
      supervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'evidence-task',
      now: () => new Date('2026-08-03T00:00:00.000Z'),
    })

    const started = await manager.start({ command: 'echo evidence', timeout: 5_000 })
    expect(started.sandboxEvidence).toEqual(evidence)
    const manifestPath = path.join(artifactDirectory, 'evidence-task.task.json')
    await vi.waitFor(async () => { await readFile(manifestPath, 'utf8') })
    const runningManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
    expect(runningManifest).toMatchObject({
      schemaVersion: 3,
      status: 'running',
      description: null,
    })
    expect(Object.keys(runningManifest).sort()).toEqual([
      'createdAt',
      'description',
      'outputBytes',
      'outputTruncated',
      'producedOutputBytes',
      'schemaVersion',
      'status',
      'taskId',
    ])

    resolveCompletion({
      status: 'completed',
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: true,
      exitCode: 0,
      signal: null,
      stdout: durableOutput,
      stderr: '',
      combinedOutput: durableOutput,
      producedOutputBytes: Buffer.byteLength(durableOutput),
      stdoutTruncated: false,
      stderrTruncated: false,
      combinedOutputTruncated: false,
      outputTruncated: false,
      outputEncoding: {
        primaryEncoding: 'utf-8',
        currentEncoding: 'utf-8',
        fallbackDecodeCount: 0,
        replacementCount: 0,
        corruptionDetected: false,
      },
      sandboxEvidence: evidence,
    })
    const completed = await manager.wait(started.taskId)

    expect(completed.sandboxEvidence).toEqual(evidence)
    expect(completed).toMatchObject({
      finishedAt: '2026-08-03T00:00:00.000Z',
      exitCode: 0,
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: true,
    })
    await manager.shutdown()
    const terminalManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
    expect(terminalManifest).toMatchObject({
      schemaVersion: 3,
      status: 'completed',
    })
    expect(Object.keys(terminalManifest).sort()).toEqual([
      'createdAt',
      'description',
      'outputBytes',
      'outputTruncated',
      'producedOutputBytes',
      'schemaVersion',
      'status',
      'taskId',
    ])
    const [recovered] = readRecoveredSandboxCommandTasks(artifactDirectory)
    expect(recovered?.snapshot).toMatchObject({
      taskId: 'evidence-task',
      status: 'orphaned_unconfirmed',
      reasonCode: 'sandbox_command_task_host_restarted',
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
    })
    expect(recovered?.snapshot).not.toHaveProperty('exitCode')
    expect(recovered?.snapshot).not.toHaveProperty('sandboxEvidence')
    installUtf8LocaleGuardPort()
    await expect(readRecoveredSandboxCommandTaskOutput(recovered!)).resolves.toMatchObject({
      taskId: 'evidence-task',
      status: 'orphaned_unconfirmed',
      data: durableOutput,
      totalBytes: Buffer.byteLength(durableOutput),
    })
  })

  it('rejects old, extra-key, and malformed-evidence manifests during recovery', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const base = {
      schemaVersion: 2,
      status: 'completed',
      createdAt: '2026-08-03T00:00:00.000Z',
      finishedAt: '2026-08-03T00:00:01.000Z',
      exitCode: 0,
      outputBytes: 0,
      producedOutputBytes: 0,
      outputTruncated: false,
      sandboxEvidence: legacySandboxEvidence,
    }
    const invalid = [
      { ...base, schemaVersion: 1, taskId: 'old-schema' },
      { ...base, taskId: 'extra-key', unexpectedAuthority: true },
      {
        ...base,
        taskId: 'bad-evidence',
        sandboxEvidence: { ...legacySandboxEvidence, unexpectedAuthority: true },
      },
    ]
    await Promise.all(invalid.flatMap(async (manifest) => {
      const taskId = manifest.taskId
      await writeFile(path.join(artifactDirectory!, `${taskId}.log`), '')
      await writeFile(
        path.join(artifactDirectory!, `${taskId}.task.json`),
        JSON.stringify(manifest),
      )
    }))

    expect(readRecoveredSandboxCommandTasks(artifactDirectory)).toEqual([])
  })

  it('keeps legacy terminal catalogs readable only as outcome-unknown output history', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const legacyOutput = 'legacy durable output'
    await writeFile(path.join(artifactDirectory, 'legacy-terminal.log'), legacyOutput)
    await writeFile(
      path.join(artifactDirectory, 'legacy-terminal.task.json'),
      JSON.stringify({
        schemaVersion: 2,
        taskId: 'legacy-terminal',
        status: 'completed',
        createdAt: '2026-08-03T00:00:00.000Z',
        finishedAt: '2026-08-03T00:00:01.000Z',
        timeoutMs: 5_000,
        exitCode: 0,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
        outputBytes: Buffer.byteLength(legacyOutput),
        producedOutputBytes: Buffer.byteLength(legacyOutput),
        outputTruncated: false,
        sandboxEvidence: legacySandboxEvidence,
      }),
    )

    const [recovered] = readRecoveredSandboxCommandTasks(artifactDirectory)
    expect(recovered?.snapshot).toMatchObject({
      taskId: 'legacy-terminal',
      status: 'orphaned_unconfirmed',
      timeoutMs: 5_000,
      reasonCode: 'sandbox_command_task_host_restarted',
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
    })
    expect(recovered?.snapshot).not.toHaveProperty('finishedAt')
    expect(recovered?.snapshot).not.toHaveProperty('exitCode')
    expect(recovered?.snapshot).not.toHaveProperty('sandboxEvidence')
    installUtf8LocaleGuardPort()
    await expect(readRecoveredSandboxCommandTaskOutput(recovered!)).resolves.toMatchObject({
      taskId: 'legacy-terminal',
      status: 'orphaned_unconfirmed',
      data: legacyOutput,
      totalBytes: Buffer.byteLength(legacyOutput),
    })
  })

  it('repairs a prior Host backgrounded manifest to explicit unknown without replay authority', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    await writeFile(path.join(artifactDirectory, 'interrupted-task.log'), 'partial output')
    await writeFile(
      path.join(artifactDirectory, 'interrupted-task.task.json'),
      JSON.stringify({
        schemaVersion: 2,
        taskId: 'interrupted-task',
        status: 'backgrounded',
        createdAt: '2026-08-03T00:00:00.000Z',
        timeoutMs: 5_000,
        outputBytes: Buffer.byteLength('partial output'),
        producedOutputBytes: Buffer.byteLength('partial output'),
        outputTruncated: false,
      }),
    )

    expect(readRecoveredSandboxCommandTasks(artifactDirectory)).toEqual([
      expect.objectContaining({
        snapshot: expect.objectContaining({
          taskId: 'interrupted-task',
          status: 'orphaned_unconfirmed',
          reasonCode: 'sandbox_command_task_host_restarted',
          message: expect.stringContaining('will not be replayed automatically'),
          targetProcessSpawnState: 'unknown',
          targetProcessFinalStateKnown: false,
        }),
      }),
    ])
  })

  it('does not promote an unsigned outcome-unknown sidecar or its native evidence after restart', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    let resolveCompletion!: (result: Readonly<SandboxCommandResult>) => void
    const completion = new Promise<Readonly<SandboxCommandResult>>((resolve) => {
      resolveCompletion = resolve
    })
    const execution: SandboxCommandExecution = {
      ...backgroundControlStubs('outcome-unknown-command'),
      sandboxEvidence: currentSandboxEvidence,
      completion,
      status: () => 'running',
      timeoutMs: () => 5_000,
      extendTimeout: vi.fn(async () => 5_000),
      cancel: vi.fn(async () => undefined),
      writeStdin: vi.fn(async () => undefined),
      closeStdin: vi.fn(async () => undefined),
      resizeTerminal: vi.fn(async () => undefined),
    }
    const manager = createSandboxCommandTaskManager({
      supervisor: { start: vi.fn(async () => execution) } as unknown as SandboxCommandSupervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'outcome-unknown-task',
      now: () => new Date('2026-08-03T00:00:00.000Z'),
    })

    const started = await manager.start({ command: 'side-effecting-command', timeout: 5_000 })
    resolveCompletion({
      status: 'orphaned_unconfirmed',
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: false,
      reasonCode: 'runtime_command_broker_owner_loss',
      exitCode: null,
      signal: null,
      stdout: 'output before authority loss',
      stderr: '',
      combinedOutput: 'output before authority loss',
      producedOutputBytes: Buffer.byteLength('output before authority loss'),
      stdoutTruncated: false,
      stderrTruncated: false,
      combinedOutputTruncated: false,
      outputTruncated: false,
      outputEncoding: {
        primaryEncoding: 'utf-8',
        currentEncoding: 'utf-8',
        fallbackDecodeCount: 0,
        replacementCount: 0,
        corruptionDetected: false,
      },
      sandboxEvidence: currentSandboxEvidence,
    })

    await expect(manager.wait(started.taskId)).resolves.toMatchObject({
      status: 'orphaned_unconfirmed',
      exitCode: null,
      reasonCode: 'runtime_command_broker_owner_loss',
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: false,
      sandboxEvidence: currentSandboxEvidence,
    })
    await manager.shutdown()
    const persisted = JSON.parse(await readFile(path.join(
      artifactDirectory,
      'outcome-unknown-task.task.json',
    ), 'utf8')) as Record<string, unknown>
    expect(persisted).toMatchObject({
      schemaVersion: 3,
      status: 'orphaned_unconfirmed',
    })
    expect(Object.keys(persisted).sort()).toEqual([
      'createdAt',
      'description',
      'outputBytes',
      'outputTruncated',
      'producedOutputBytes',
      'schemaVersion',
      'status',
      'taskId',
    ])
    const [recovered] = readRecoveredSandboxCommandTasks(artifactDirectory)
    expect(recovered?.snapshot).toMatchObject({
      taskId: 'outcome-unknown-task',
      status: 'orphaned_unconfirmed',
      reasonCode: 'sandbox_command_task_host_restarted',
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
    })
    expect(recovered?.snapshot).not.toHaveProperty('exitCode')
    expect(recovered?.snapshot).not.toHaveProperty('sandboxEvidence')
  })

  it('rejects malformed outcome-unknown manifests instead of treating them as terminal', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const base = {
      schemaVersion: 2,
      status: 'orphaned_unconfirmed',
      createdAt: '2026-08-03T00:00:00.000Z',
      finishedAt: '2026-08-03T00:00:01.000Z',
      exitCode: null,
      reasonCode: 'runtime_command_broker_owner_loss',
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: false,
      outputBytes: 0,
      producedOutputBytes: 0,
      outputTruncated: false,
    }
    const invalid = [
      { ...base, taskId: 'known-final', targetProcessFinalStateKnown: true },
      { ...base, taskId: 'invented-exit', exitCode: 0 },
      { ...base, taskId: 'terminal-reason', terminationReason: 'host_shutdown' },
    ]
    await Promise.all(invalid.flatMap(async (manifest) => {
      const taskId = manifest.taskId
      await writeFile(path.join(artifactDirectory!, `${taskId}.log`), '')
      await writeFile(
        path.join(artifactDirectory!, `${taskId}.task.json`),
        JSON.stringify(manifest),
      )
    }))

    expect(readRecoveredSandboxCommandTasks(artifactDirectory)).toEqual([])
  })

  it('runs the command through an initial history catalog failure and writes its terminal catalog after recovery', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    let resolveCompletion!: (result: Readonly<SandboxCommandResult>) => void
    const completion = new Promise<Readonly<SandboxCommandResult>>((resolve) => {
      resolveCompletion = resolve
    })
    const cancel = vi.fn(async () => undefined)
    const execution: SandboxCommandExecution = {
      ...backgroundControlStubs('initial-manifest-command'),
      completion,
      status: () => 'running',
      timeoutMs: () => 5_000,
      extendTimeout: vi.fn(async () => 5_000),
      cancel,
      writeStdin: vi.fn(async () => undefined),
      closeStdin: vi.fn(async () => undefined),
      resizeTerminal: vi.fn(async () => undefined),
    }
    const supervisor = {
      start: vi.fn(async () => execution),
    } as unknown as SandboxCommandSupervisor
    const manager = createSandboxCommandTaskManager({
      supervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'initial-manifest-failure',
    })

    const catalog = path.join(artifactDirectory, 'initial-manifest-failure.task.json')
    await mkdir(catalog)
    const start = await manager.start({ command: 'side-effecting-command', timeout: 5_000 })
    expect(start.status).toBe('running')
    await vi.waitFor(() => expect(manager.status(start.taskId).historyCatalogIssue)
      .toBe('sandbox_command_task_history_catalog_unavailable'))
    await rm(catalog, { recursive: true })
    resolveCompletion(terminalResult('completed'))
    await expect(manager.wait(start.taskId)).resolves.toMatchObject({ status: 'completed', exitCode: 0 })
    await manager.shutdown()
    expect(JSON.parse(await readFile(catalog, 'utf8'))).toMatchObject({ status: 'completed' })
    expect(manager.status(start.taskId).historyCatalogIssue).toBeUndefined()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('preserves a completed terminal fact when terminal manifest promotion fails', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    let resolveCompletion!: (result: Readonly<SandboxCommandResult>) => void
    const completion = new Promise<Readonly<SandboxCommandResult>>((resolve) => {
      resolveCompletion = resolve
    })
    const cancel = vi.fn(async () => undefined)
    const execution: SandboxCommandExecution = {
      ...backgroundControlStubs('terminal-manifest-command'),
      completion,
      status: () => 'running',
      timeoutMs: () => 5_000,
      extendTimeout: vi.fn(async () => 5_000),
      cancel,
      writeStdin: vi.fn(async () => undefined),
      closeStdin: vi.fn(async () => undefined),
      resizeTerminal: vi.fn(async () => undefined),
    }
    const supervisor = {
      start: vi.fn(async () => execution),
    } as unknown as SandboxCommandSupervisor
    const manager = createSandboxCommandTaskManager({
      supervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'terminal-manifest-failure',
    })
    const started = await manager.start({ command: 'exit /b 0', timeout: 5_000 })
    const manifestPath = path.join(artifactDirectory, `${started.taskId}.task.json`)
    await vi.waitFor(async () => expect(JSON.parse(await readFile(manifestPath, 'utf8'))).toMatchObject({ status: 'running' }))
    await rm(manifestPath, { force: true })
    await mkdir(manifestPath)

    resolveCompletion(terminalResult('completed'))
    await expect(manager.wait(started.taskId)).resolves.toMatchObject({ status: 'completed', exitCode: 0 })
    await manager.shutdown()
    expect(manager.status(started.taskId)).toMatchObject({
      status: 'completed',
      exitCode: 0,
      historyCatalogIssue: 'sandbox_command_task_history_catalog_unavailable',
    })
    expect(cancel).not.toHaveBeenCalled()
    await manager.shutdown()
  })

  it('joins an in-flight start before Host shutdown cancellation and rejects later starts', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    let resolveStart!: (execution: SandboxCommandExecution) => void
    let resolveCompletion!: (result: Readonly<SandboxCommandResult>) => void
    const completion = new Promise<Readonly<SandboxCommandResult>>((resolve) => {
      resolveCompletion = resolve
    })
    const cancel = vi.fn(async (reason: Parameters<SandboxCommandExecution['cancel']>[0]) => {
      resolveCompletion(terminalResult('killed', reason === 'host_shutdown' ? reason : undefined))
    })
    const execution: SandboxCommandExecution = {
      ...backgroundControlStubs('shutdown-race-command'),
      completion,
      status: () => 'running',
      timeoutMs: () => 5_000,
      extendTimeout: vi.fn(async () => 5_000),
      cancel,
      writeStdin: vi.fn(async () => undefined),
      closeStdin: vi.fn(async () => undefined),
      resizeTerminal: vi.fn(async () => undefined),
    }
    const supervisor = {
      start: vi.fn(() => new Promise<SandboxCommandExecution>((resolve) => {
        resolveStart = resolve
      })),
    } as unknown as SandboxCommandSupervisor
    const manager = createSandboxCommandTaskManager({
      supervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'shutdown-race-task',
    })

    const starting = manager.start({ command: 'long-running-command', timeout: 5_000 })
    await vi.waitFor(() => expect(supervisor.start).toHaveBeenCalledOnce())
    const shutdown = manager.shutdown()
    resolveStart(execution)

    const [started] = await Promise.all([starting, shutdown])
    expect(started.taskId).toBe('shutdown-race-task')
    expect(cancel).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledWith('host_shutdown')
    expect(manager.status(started.taskId)).toMatchObject({
      status: 'killed',
      terminationReason: 'host_shutdown',
      targetProcessFinalStateKnown: true,
    })
    await expect(manager.start({ command: 'must-not-start' })).rejects.toThrow(
      'sandbox_command_task_manager_shutting_down',
    )
    expect(supervisor.start).toHaveBeenCalledOnce()
  })

  it.each([
    ['explicit', lifecycle({ runInBackground: true, autoBackgroundAfterMs: null }), 0],
    ['automatic', lifecycle({ foregroundTimeoutMs: 200, autoBackgroundAfterMs: 50 }), 50],
    ['model timeout', lifecycle({ foregroundTimeoutMs: 50, autoBackgroundAfterMs: 200 }), 50],
  ] as const)('hands off the same Job once for the %s transition', async (_label, binding, advanceMs) => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const controlled = controlledExecution({ commandId: `handoff-${_label.replace(' ', '-')}` })
    const supervisor = {
      start: vi.fn(async () => controlled.execution),
    } as unknown as SandboxCommandSupervisor
    const manager = createSandboxCommandTaskManager({
      supervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => `task-${_label.replace(' ', '-')}`,
    })

    const started = await manager.start(
      { command: 'long-running-command', timeout: binding.foregroundTimeoutMs },
      { lifecycle: binding },
    )
    expect(started.status).toBe('running')
    const observing = manager.observeForeground(started.taskId, binding)
    if (advanceMs > 0) await vi.advanceTimersByTimeAsync(advanceMs)
    const outcome = await observing

    expect(outcome).toMatchObject({ kind: 'backgrounded', task: { status: 'backgrounded' } })
    expect(supervisor.start).toHaveBeenCalledOnce()
    expect(controlled.prepareBackgroundHandoffReceipt).toHaveBeenCalledOnce()
    expect(controlled.handoff).toHaveBeenCalledOnce()
    controlled.finish('completed')
    await manager.wait(started.taskId)
  })

  it('measures automatic handoff from the authenticated native target-start deadline', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date('2026-08-08T00:00:00.000Z'))
    const targetStartedAtMs = Date.now()
    const binding = lifecycle({
      foregroundTimeoutMs: 200,
      autoBackgroundAfterMs: 50,
      backgroundLeaseMs: 500,
      hardSafetyTimeoutMs: 1_000,
    })
    const controlled = controlledExecution({
      commandId: 'authenticated-deadline-command',
      timeoutAuthority: 'backend',
      foregroundDeadlineAtMs: targetStartedAtMs + 50,
      hardSafetyDeadlineAtMs: targetStartedAtMs + 1_000,
    })
    const manager = createSandboxCommandTaskManager({
      supervisor: { start: vi.fn(async () => controlled.execution) } as unknown as SandboxCommandSupervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'authenticated-deadline-task',
    })

    const started = await manager.start(
      { command: 'long-running-command', timeout: 200 },
      { lifecycle: binding },
    )
    await vi.advanceTimersByTimeAsync(40)
    const observing = manager.observeForeground(started.taskId, binding)
    await vi.advanceTimersByTimeAsync(9)
    expect(controlled.handoff).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(observing).resolves.toMatchObject({
      kind: 'backgrounded',
      task: { status: 'backgrounded' },
    })
    expect(controlled.handoff).toHaveBeenCalledOnce()
    controlled.finish('completed')
    await manager.wait(started.taskId)
  })

  it('coalesces concurrent manual background requests into one durable handoff', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const controlled = controlledExecution({ commandId: 'manual-command' })
    const notify = vi.fn(async () => undefined)
    const manager = createSandboxCommandTaskManager({
      supervisor: { start: vi.fn(async () => controlled.execution) } as unknown as SandboxCommandSupervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'manual-task',
      notify,
    })
    const binding = lifecycle({ description: 'Manual background build' })
    const started = await manager.start(
      { command: 'long-running-command', description: binding.description ?? undefined },
      { lifecycle: binding },
    )
    const observing = manager.observeForeground(started.taskId, binding)

    const [left, right] = await Promise.all([
      manager.background(started.taskId, 'manual', binding.backgroundLeaseMs),
      manager.background(started.taskId, 'manual', binding.backgroundLeaseMs),
    ])
    const outcome = await observing

    expect(left).toMatchObject({ status: 'backgrounded', description: 'Manual background build' })
    expect(right).toEqual(left)
    expect(outcome.kind).toBe('backgrounded')
    expect(controlled.prepareBackgroundHandoffReceipt).toHaveBeenCalledOnce()
    expect(controlled.handoff).toHaveBeenCalledOnce()
    const manifestPath = path.join(artifactDirectory, 'manual-task.task.json')
    await vi.waitFor(async () => expect(JSON.parse(await readFile(manifestPath, 'utf8'))).toMatchObject({
      schemaVersion: 3,
      status: 'backgrounded',
      description: 'Manual background build',
    }))
    controlled.finish('completed')
    await manager.wait(started.taskId)
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'manual-task',
      description: 'Manual background build',
      status: 'completed',
    }))
  })

  it('kills at the model timeout when background tasks are disabled', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const controlled = controlledExecution({ commandId: 'disabled-command' })
    const manager = createSandboxCommandTaskManager({
      supervisor: { start: vi.fn(async () => controlled.execution) } as unknown as SandboxCommandSupervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'disabled-task',
    })
    const binding = lifecycle({
      backgroundEnabled: false,
      autoBackgroundAfterMs: null,
      foregroundTimeoutMs: 50,
    })
    const started = await manager.start(
      { command: 'long-running-command', timeout: 50 },
      { lifecycle: binding },
    )
    const observing = manager.observeForeground(started.taskId, binding)
    await vi.advanceTimersByTimeAsync(50)

    await expect(observing).resolves.toMatchObject({
      kind: 'completed',
      task: { status: 'killed', terminationReason: 'timeout' },
    })
    expect(controlled.cancel).toHaveBeenCalledWith('timeout')
    expect(controlled.prepareBackgroundHandoffReceipt).not.toHaveBeenCalled()
    expect(controlled.handoff).not.toHaveBeenCalled()
  })

  it('returns a quick completion without preparing or handing off background authority', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const controlled = controlledExecution({ commandId: 'quick-command' })
    controlled.finish('completed')
    const supervisor = {
      start: vi.fn(async () => controlled.execution),
    } as unknown as SandboxCommandSupervisor
    const manager = createSandboxCommandTaskManager({
      supervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'quick-task',
    })
    const binding = lifecycle({ runInBackground: true, autoBackgroundAfterMs: null })
    const started = await manager.start({ command: 'echo ok' }, { lifecycle: binding })

    await expect(manager.observeForeground(started.taskId, binding)).resolves.toMatchObject({
      kind: 'completed',
      task: { status: 'completed' },
    })
    expect(supervisor.start).toHaveBeenCalledOnce()
    expect(controlled.prepareBackgroundHandoffReceipt).not.toHaveBeenCalled()
    expect(controlled.handoff).not.toHaveBeenCalled()
  })

  it('fails closed on handoff rejection by cancelling the same Job without relaunch', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const failure = new Error('runtime_command_broker_handoff_rejected')
    const controlled = controlledExecution({ commandId: 'failed-handoff-command', handoffFailure: failure })
    const supervisor = {
      start: vi.fn(async () => controlled.execution),
    } as unknown as SandboxCommandSupervisor
    const manager = createSandboxCommandTaskManager({
      supervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'failed-handoff-task',
    })
    const binding = lifecycle({ runInBackground: true, autoBackgroundAfterMs: null })
    const started = await manager.start({ command: 'side-effecting-command' }, { lifecycle: binding })

    await expect(manager.observeForeground(started.taskId, binding)).rejects.toBe(failure)
    expect(supervisor.start).toHaveBeenCalledOnce()
    expect(controlled.prepareBackgroundHandoffReceipt).toHaveBeenCalledOnce()
    expect(controlled.handoff).toHaveBeenCalledOnce()
    expect(controlled.cancel).toHaveBeenCalledWith('cancelled')
    expect(manager.status(started.taskId)).toMatchObject({ status: 'killed' })
  })

  it('keeps the handed-off Job running and reports completion when its history catalog fails', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const controlled = controlledExecution({ commandId: 'background-catalog-command' })
    const notify = vi.fn()
    const manager = createSandboxCommandTaskManager({
      supervisor: { start: vi.fn(async () => controlled.execution) } as unknown as SandboxCommandSupervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'background-catalog-task',
      notify,
    })
    const binding = lifecycle({ runInBackground: true, autoBackgroundAfterMs: null })
    const started = await manager.start({ command: 'build' }, { lifecycle: binding })
    const catalog = path.join(artifactDirectory, `${started.taskId}.task.json`)
    await vi.waitFor(async () => { await readFile(catalog, 'utf8') })
    await rm(catalog)
    await mkdir(catalog)

    await expect(manager.observeForeground(started.taskId, binding)).resolves.toMatchObject({
      kind: 'backgrounded',
      task: { status: 'backgrounded' },
    })
    await vi.waitFor(() => expect(manager.status(started.taskId).historyCatalogIssue)
      .toBe('sandbox_command_task_history_catalog_unavailable'))
    expect(controlled.handoff).toHaveBeenCalledOnce()
    await manager.renewBackgroundLease(started.taskId)
    expect(controlled.renewBackgroundLease).toHaveBeenCalledOnce()

    controlled.finish('completed')
    await expect(manager.wait(started.taskId)).resolves.toMatchObject({ status: 'completed', exitCode: 0 })
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed', exitCode: 0 }))
    expect(controlled.cancel).not.toHaveBeenCalled()
  })

  it('fails closed before broker handoff when durable background authority is unavailable', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const failure = new Error('sandbox_command_background_receipt_unavailable')
    const controlled = controlledExecution({
      commandId: 'missing-receipt-command',
      prepareFailure: failure,
    })
    const supervisor = {
      start: vi.fn(async () => controlled.execution),
    } as unknown as SandboxCommandSupervisor
    const manager = createSandboxCommandTaskManager({
      supervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'missing-receipt-task',
    })
    const binding = lifecycle({ runInBackground: true, autoBackgroundAfterMs: null })
    const started = await manager.start({ command: 'side-effecting-command' }, { lifecycle: binding })

    await expect(manager.observeForeground(started.taskId, binding)).rejects.toBe(failure)
    expect(supervisor.start).toHaveBeenCalledOnce()
    expect(controlled.prepareBackgroundHandoffReceipt).toHaveBeenCalledOnce()
    expect(controlled.handoff).not.toHaveBeenCalled()
    expect(controlled.cancel).toHaveBeenCalledWith('cancelled')
    expect(manager.status(started.taskId)).toMatchObject({ status: 'killed' })
  })

  it('renews a background lease on its own timer seam and stops after completion', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const controlled = controlledExecution({ commandId: 'lease-command' })
    const manager = createSandboxCommandTaskManager({
      supervisor: { start: vi.fn(async () => controlled.execution) } as unknown as SandboxCommandSupervisor,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'lease-task',
    })
    const binding = lifecycle({
      runInBackground: true,
      autoBackgroundAfterMs: null,
      backgroundLeaseMs: 100,
    })
    const started = await manager.start({ command: 'long-running-command' }, { lifecycle: binding })
    await manager.observeForeground(started.taskId, binding)

    await vi.advanceTimersByTimeAsync(50)
    expect(controlled.renewBackgroundLease).toHaveBeenCalledOnce()
    controlled.finish('completed')
    await manager.wait(started.taskId)
    await vi.advanceTimersByTimeAsync(100)
    expect(controlled.renewBackgroundLease).toHaveBeenCalledOnce()
  })

  it('truncates durable local output without cancelling the command', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const output = Buffer.from('abcdef')
    const controlled = controlledExecution({
      commandId: 'truncated-output-command',
      producedOutputBytes: output.length,
    })
    const supervisor = {
      start: vi.fn(async (
        _input: Parameters<SandboxCommandSupervisor['start']>[0],
        options?: Parameters<SandboxCommandSupervisor['start']>[1],
      ) => {
        options?.onOutput?.({
          stream: 'stdout',
          offset: 0,
          endOffset: output.length,
          bytes: output,
        })
        return controlled.execution
      }),
    } as unknown as SandboxCommandSupervisor
    const manager = createSandboxCommandTaskManager({
      supervisor,
      outputDirectory: artifactDirectory,
      maxOutputFileBytes: 4,
      createTaskId: () => 'truncated-output-task',
    })

    const started = await manager.start({ command: 'large-output' })
    await manager.output(started.taskId)
    expect(manager.status(started.taskId)).toMatchObject({
      status: 'running',
      outputBytes: 4,
      producedOutputBytes: output.length,
      localEvidenceTruncated: true,
      outputTruncated: true,
    })
    expect(controlled.cancel).not.toHaveBeenCalled()

    controlled.finish('completed')
    await expect(manager.wait(started.taskId)).resolves.toMatchObject({
      status: 'completed',
      outputBytes: 4,
      producedOutputBytes: output.length,
      localEvidenceTruncated: true,
      outputTruncated: true,
    })
    await expect(manager.output(started.taskId)).resolves.toMatchObject({
      status: 'completed',
      data: 'abcd',
      totalBytes: 4,
      producedOutputBytes: output.length,
      localEvidenceTruncated: true,
    })
    expect(controlled.cancel).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'immediately after ESC',
      raw: 'head \u001b[31;1mred\u001b[0m tail',
      prefix: 'head \u001b',
      expected: 'red tail',
    },
    {
      label: 'inside CSI parameters',
      raw: 'head \u001b[31;1mred\u001b[0m tail',
      prefix: 'head \u001b[31;',
      expected: 'red tail',
    },
    {
      label: 'inside an OSC terminator',
      raw: 'head \u001b]8;;https://example.com\u001b\\link\u001b]8;;\u0007 tail',
      prefix: 'head \u001b]8;;https://example.com\u001b',
      expected: 'link tail',
    },
  ])('sanitizes output when afterOffset lands $label', async ({ raw, prefix, expected }) => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    installUtf8LocaleGuardPort()
    const outputPath = path.join(artifactDirectory, 'task-1.log')
    await writeFile(outputPath, raw)
    const task: RecoveredSandboxCommandTask = {
      snapshot: {
        taskId: 'task-1',
        status: 'completed',
        createdAt: '2026-08-03T00:00:00.000Z',
        producedOutputBytes: Buffer.byteLength(raw),
      },
      outputPath,
    }

    const output = await readRecoveredSandboxCommandTaskOutput(
      task,
      Buffer.byteLength(prefix),
    )

    expect(output.data).toBe(expected)
    expect(await readFile(outputPath)).toEqual(Buffer.from(raw))
  })

  it('streams a large consumed output prefix through bounded decoder chunks', async () => {
    if (!artifactDirectory) throw new Error('Missing test artifact directory')
    const decodedChunkSizes: number[] = []
    installToolsRuntimeLocaleGuardPort({
      createRuntimeProcessLocaleGuard: () => ({
        env: {},
        snapshot: {
          schemaVersion: 1,
          platform: 'win32',
          shellKind: 'unknown',
          preferredEncoding: 'utf-8',
          fallbackEncodings: [],
          utf8ShimApplied: false,
          envOverrides: {},
        },
      }),
      createRuntimeOutputDecoder: (_guard, options = {}) => {
        const primaryEncoding = options.primaryEncoding ?? 'utf-8'
        const decoder = new TextDecoder(primaryEncoding)
        return {
          decode: (chunk: Uint8Array) => {
            decodedChunkSizes.push(chunk.byteLength)
            return decoder.decode(chunk, { stream: true })
          },
          flush: () => decoder.decode(),
          summary: () => ({
            primaryEncoding,
            currentEncoding: primaryEncoding,
            fallbackDecodeCount: 0,
            replacementCount: 0,
            corruptionDetected: false,
          }),
        }
      },
      mergeRuntimeOutputDecodingSummaries: (stdout) => stdout,
    })
    const prefix = Buffer.alloc(2 * 1024 * 1024, 0x78)
    const suffix = Buffer.from('tail')
    const outputPath = path.join(artifactDirectory, 'large-prefix-task.log')
    await writeFile(outputPath, Buffer.concat([prefix, suffix]))
    const task: RecoveredSandboxCommandTask = {
      snapshot: {
        taskId: 'large-prefix-task',
        status: 'completed',
        createdAt: '2026-08-03T00:00:00.000Z',
        producedOutputBytes: prefix.length + suffix.length,
      },
      outputPath,
    }

    const output = await readRecoveredSandboxCommandTaskOutput(
      task,
      prefix.length,
      suffix.length,
    )

    expect(output.data).toBe('tail')
    expect(Math.max(...decodedChunkSizes)).toBeLessThanOrEqual(64 * 1024)
    expect(decodedChunkSizes.length).toBeGreaterThan(60)
  })
})
