// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { RuntimeCommandTaskSnapshot } from './runtime-command-task-contracts'
import type {
  SandboxCommandTaskNotification,
  SandboxCommandTaskOutput,
  SandboxCommandTaskSnapshot,
} from './sandbox-command-task-manager'

type ServiceOptions = Parameters<typeof import('./provider-neutral-command-service').createProviderNeutralCommandService>[0]

const harness = vi.hoisted(() => ({
  tasks: [] as SandboxCommandTaskSnapshot[],
  update: undefined as ((task: SandboxCommandTaskSnapshot) => void) | undefined,
  services: [] as import('./provider-neutral-command-service').ProviderNeutralCommandService[],
  serviceOptions: [] as ServiceOptions[],
  notifications: [] as Array<ServiceOptions['notify']>,
  listMode: 'dynamic' as 'dynamic' | 'fixed',
  fixedTaskId: 'task-observed',
  persistedActive: false,
  persisted: {
    read: vi.fn(),
    scan: vi.fn(),
    output: vi.fn(),
    list: vi.fn(),
    remove: vi.fn(),
  },
  runnerMocks: {
    listRuntimeCommandTasks: vi.fn(),
    subscribeRuntimeCommandTaskUpdates: vi.fn(),
  },
}))

vi.mock('./provider-neutral-windows-command-launcher', () => ({
  createProviderNeutralWindowsCommandLauncherFactory: () => ({ create: () => ({ launch: vi.fn() }) }),
}))

vi.mock('../permissions/session-security-instance', async () => (
  await import('../permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

vi.mock('./provider-neutral-command-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./provider-neutral-command-service')>()
  return {
    ...actual,
    createProviderNeutralCommandService: (options: Parameters<typeof actual.createProviderNeutralCommandService>[0]) => {
      const service = actual.createProviderNeutralCommandService(options)
      harness.update = options.onTaskUpdate
      harness.notifications.push(options.notify)
      harness.serviceOptions.push(options)
      const taskId = harness.fixedTaskId
      vi.spyOn(service, 'execute').mockResolvedValue({
        status: 'backgrounded', ok: true, durableCoordinationUsed: false, taskId,
        backgrounded: true, targetProcessSpawnState: 'started', targetProcessFinalStateKnown: false,
      })
      vi.spyOn(service, 'list').mockImplementation(() => (
        harness.listMode === 'fixed'
          ? [{ taskId, status: 'backgrounded', createdAt: '2026-10-12T00:00:00.000Z' }]
          : harness.tasks
      ))
      harness.services.push(service)
      return service
    },
  }
})

vi.mock('./sandbox-command-task-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sandbox-command-task-manager')>()
  return {
    ...actual,
    readRecoveredSandboxCommandTask: (...args: Parameters<typeof actual.readRecoveredSandboxCommandTask>) => (
      harness.persistedActive ? harness.persisted.read(...args) : actual.readRecoveredSandboxCommandTask(...args)
    ),
    readRecoveredSandboxCommandTasks: (...args: Parameters<typeof actual.readRecoveredSandboxCommandTasks>) => (
      harness.persistedActive ? harness.persisted.scan(...args) : actual.readRecoveredSandboxCommandTasks(...args)
    ),
    readRecoveredSandboxCommandTaskOutput: (...args: Parameters<typeof actual.readRecoveredSandboxCommandTaskOutput>) => (
      harness.persistedActive ? harness.persisted.output(...args) : actual.readRecoveredSandboxCommandTaskOutput(...args)
    ),
    listValidatedSandboxCommandTaskHistory: (...args: Parameters<typeof actual.listValidatedSandboxCommandTaskHistory>) => (
      harness.persistedActive ? harness.persisted.list(...args) : actual.listValidatedSandboxCommandTaskHistory(...args)
    ),
    deleteSandboxCommandTaskHistoryEntry: (...args: Parameters<typeof actual.deleteSandboxCommandTaskHistoryEntry>) => (
      harness.persistedActive ? harness.persisted.remove(...args) : actual.deleteSandboxCommandTaskHistoryEntry(...args)
    ),
  }
})

vi.mock('./runtime-command-task-registry', () => ({
  listRuntimeCommandTasks: harness.runnerMocks.listRuntimeCommandTasks,
  subscribeRuntimeCommandTaskUpdates: harness.runnerMocks.subscribeRuntimeCommandTaskUpdates,
}))

import { issueHbsBaselineAuthorizedCommandPlan } from '../permissions/authorized-command-plan'
import { resolveMainHbsWorkspaceBinding } from '../permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../permissions/test-support/create-turn-permission-state'
import {
  __providerNeutralCommandExecutorLifecycleTestHooks,
  bindProviderNeutralCommandTaskOrigin,
  cancelProviderNeutralCommandTurns,
  clearProviderNeutralCommandTaskHistory,
  configureProviderNeutralCommandTaskHistoryRoot,
  consumeProviderNeutralCommandSessionCleanupProof,
  executeProviderNeutralCommand,
  hasNonterminalProviderNeutralCommandTasks,
  listProviderNeutralCommandTasks,
  quiesceProviderNeutralCommandSessionScopes,
  readProviderNeutralCommandTaskOutputPage,
  releaseProviderNeutralCommandTurn,
  removeProviderNeutralCommandTaskHistory,
  resolveProviderNeutralCommandTaskControl,
  resolveProviderNeutralCommandUnifiedExecControl,
  shutdownProviderNeutralCommandServices,
  subscribeProviderNeutralCommandTaskUpdates,
} from './provider-neutral-command-executor'
import { ProviderNeutralCommandTaskHistory } from './provider-neutral-command-task-history'
import {
  createProviderNeutralCommandTaskScopeDirectoryName,
  createProviderNeutralCommandTaskScopeKey,
  registerProviderNeutralCommandPrivateTaskScope,
} from './provider-neutral-command-task-scope'
import {
  providerNeutralCommandControlFailure,
  resolveRuntimeCommandTaskForAgentControl,
  summarizeProviderNeutralCommandStatusForAgent,
  summarizeProviderNeutralCommandTaskForAgent,
  summarizeRuntimeCommandStatusForAgent,
  summarizeRuntimeCommandTaskForAgent,
  waitForRuntimeCommandTaskForAgentControl,
  type ProviderNeutralCommandTaskControl,
} from './runtime-command-task-control-adapter'
import {
  executeRuntimeCommandTaskOutput,
  TASK_OUTPUT_MAX_RESULT_BYTES,
} from './runtime-command-task-output'
import {
  executeRuntimeCommandUnifiedWriteStdin,
  findRuntimeCommandUnifiedExecSessionId,
  registerRuntimeCommandUnifiedExecSession,
  releaseRuntimeCommandUnifiedExecSession,
  resetRuntimeCommandUnifiedExecSessionsForTests,
} from './runtime-command-unified-exec-session'
import {
  listRuntimeTaskNotifications,
  resetRuntimeTaskNotificationsForTests,
} from './runtime-task-notification-queue'

const artifactParent = path.resolve('.tmp/test-artifacts')
fs.mkdirSync(artifactParent, { recursive: true })
const artifactRoot = fs.mkdtempSync(path.join(artifactParent, 'command-executor-suite-'))
const historyRoot = path.join(artifactRoot, 'history')
configureProviderNeutralCommandTaskHistoryRoot(historyRoot)

afterAll(async () => {
  await shutdownProviderNeutralCommandServices()
  resetRuntimeTaskNotificationsForTests()
  resetRuntimeCommandUnifiedExecSessionsForTests()
  if (path.dirname(artifactRoot) === artifactParent) fs.rmSync(artifactRoot, { recursive: true, force: true })
})

describe('Provider-neutral command executor lifecycle and notification wiring', () => {
  beforeEach(() => {
    harness.persistedActive = false
    harness.listMode = 'dynamic'
    harness.fixedTaskId = 'task-observed'
    harness.tasks = []
    harness.notifications = []
    harness.serviceOptions = []
    resetRuntimeTaskNotificationsForTests()
  })

  function fullAccessPermission(sessionId: string, turnId: string, workspaceRoot = artifactRoot) {
    const binding = resolveMainHbsWorkspaceBinding({
      sessionId, selectors: [workspaceRoot], registeredWorkspaces: [{ id: sessionId, path: workspaceRoot, sessionId }], platform: process.platform,
    })
    if (binding.status !== 'ready') throw new Error(binding.reasonCode)
    const permission = createHbsTurnPermissionState({
      sessionId, turnId, workspaceBinding: binding.binding,
      selection: { schemaVersion: 1, sessionId, profileId: ':danger-full-access', revision: 1, source: 'session-metadata' },
      platform: process.platform, sourceEnvironment: {},
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    return permission.state
  }

  it('retains observed terminal facts after releasing a turn and removes only selected UI records', async () => {
    const sessionId = 'observed-history'
    const state = fullAccessPermission(sessionId, 'turn-history')
    const plan = issueHbsBaselineAuthorizedCommandPlan({
      permissionState: state, providerToolCallIdentity: 'history-call', capabilityId: 'builtin:profile-tools:run_command',
      args: { command: 'Write-Output fixture', run_in_background: true }, canonicalWorkdir: artifactRoot, workdirInsideWorkspace: true,
    })
    if (!plan) throw new Error('Fixture plan missing')
    const context: ToolExecutionContext = { contextId: sessionId, sessionId, actor: 'main-agent', workspaceRoot: artifactRoot, runPosture: 'normal-task', persistence: 'runtime' }
    expect(await executeProviderNeutralCommand({ executionContext: context, authorizationPlan: plan })).toMatchObject({ ok: true })
    const live: SandboxCommandTaskSnapshot = { taskId: 'task-observed', status: 'backgrounded', createdAt: '2026-09-18T00:00:00Z' }
    harness.tasks = [live]
    harness.update!(live)
    expect(await removeProviderNeutralCommandTaskHistory(context, [live.taskId])).toEqual({ ok: true, removedTaskIds: [], skippedTaskIds: [live.taskId] })
    const ended: SandboxCommandTaskSnapshot = { ...live, status: 'completed', finishedAt: '2026-09-18T00:00:12Z', exitCode: 0 }
    harness.tasks = [ended]
    harness.update!(ended)
    releaseProviderNeutralCommandTurn(state)
    await vi.waitFor(() => expect(__providerNeutralCommandExecutorLifecycleTestHooks.snapshotCounts().services).toBe(0))
    const input = { sessionId, workspacePath: artifactRoot }
    expect(listProviderNeutralCommandTasks(input)).toMatchObject([{ status: 'completed', exitCode: 0, updatedAt: ended.finishedAt }])
    expect(hasNonterminalProviderNeutralCommandTasks(input)).toBe(false)
    expect(await removeProviderNeutralCommandTaskHistory(context, [ended.taskId])).toEqual({ ok: true, removedTaskIds: [ended.taskId], skippedTaskIds: [] })
    expect(listProviderNeutralCommandTasks(input)).toEqual([])
    harness.update!({ ...ended, taskId: 'later-task' })
    expect(listProviderNeutralCommandTasks(input).map((task) => task.taskId)).toEqual(['later-task'])
    const targets = [{ sessionId, workspaceRoots: [artifactRoot] }]
    const proof = await quiesceProviderNeutralCommandSessionScopes(targets)
    consumeProviderNeutralCommandSessionCleanupProof(proof, targets)
    proof.release()
  })

  it('rejects calls without a Main-issued plan and reuses one service per turn/workdir without plan replay', async () => {
    await expect(executeProviderNeutralCommand({
      executionContext: { contextId: 'phase1-test', sessionId: 'session-phase1-test', actor: 'system', workspaceRoot: String.raw`C:\workspace`, runPosture: 'normal-task', persistence: 'runtime' },
    })).resolves.toMatchObject({ ok: false, status: 'unavailable', reasonCode: 'hbs_authorized_command_plan_invalid' })

    const sessionId = 'baseline-service-reuse'
    const subdir = path.join(artifactRoot, 'nested-workdir')
    fs.mkdirSync(subdir, { recursive: true })
    const state = fullAccessPermission(sessionId, 'turn-reuse')
    const context: ToolExecutionContext = { contextId: sessionId, sessionId, actor: 'main-agent', workspaceRoot: artifactRoot, runPosture: 'normal-task', persistence: 'runtime' }
    try {
      const beforeCount = harness.services.length
      const plan1 = issueHbsBaselineAuthorizedCommandPlan({ permissionState: state, providerToolCallIdentity: 'reuse-call-1', capabilityId: 'builtin:profile-tools:run_command', args: { command: 'Write-Output one' }, canonicalWorkdir: artifactRoot, workdirInsideWorkspace: true })
      const plan2 = issueHbsBaselineAuthorizedCommandPlan({ permissionState: state, providerToolCallIdentity: 'reuse-call-2', capabilityId: 'builtin:profile-tools:run_command', args: { command: 'Write-Output two' }, canonicalWorkdir: artifactRoot, workdirInsideWorkspace: true })
      const planDifferent = issueHbsBaselineAuthorizedCommandPlan({ permissionState: state, providerToolCallIdentity: 'reuse-call-3', capabilityId: 'builtin:profile-tools:run_command', args: { command: 'Write-Output three', workdir: subdir }, canonicalWorkdir: subdir, workdirInsideWorkspace: true })
      if (!plan1 || !plan2 || !planDifferent) throw new Error('Fixture plan missing')
      expect(await executeProviderNeutralCommand({ executionContext: context, authorizationPlan: plan1 })).toMatchObject({ ok: true })
      expect(await executeProviderNeutralCommand({ executionContext: context, authorizationPlan: plan2 })).toMatchObject({ ok: true })
      expect(harness.services.length - beforeCount).toBe(1)
      expect(await executeProviderNeutralCommand({ executionContext: context, authorizationPlan: plan1 })).toMatchObject({ ok: false, status: 'unavailable' })
      expect(await executeProviderNeutralCommand({ executionContext: context, authorizationPlan: planDifferent })).toMatchObject({ ok: true })
      expect(harness.services.length - beforeCount).toBe(2)
    } finally {
      releaseProviderNeutralCommandTurn(state)
      const targets = [{ sessionId, workspaceRoots: [artifactRoot] }]
      const proof = await quiesceProviderNeutralCommandSessionScopes(targets)
      consumeProviderNeutralCommandSessionCleanupProof(proof, targets)
      proof.release()
    }
  })

  it('cancels only live commands from the selected session/turn and fails closed when stop is unconfirmed', async () => {
    const owners: Array<{ sessionId: string; service: (typeof harness.services)[number]; tasks: SandboxCommandTaskSnapshot[] }> = []
    try {
      for (const [sessionId, turnId, attachOrigin] of [
        ['goal-command-scope', 'selected-turn', true],
        ['goal-command-scope', 'unrelated-turn', true],
        ['other-command-session', 'selected-turn', true],
        ['goal-command-scope', 'manual-turn', false],
      ] as const) {
        const state = fullAccessPermission(sessionId, turnId)
        if (attachOrigin) bindProviderNeutralCommandTaskOrigin(state, { turnId, runtimeAuthorityGeneration: 0 })
        const plan = issueHbsBaselineAuthorizedCommandPlan({
          permissionState: state, providerToolCallIdentity: `${sessionId}-${turnId}`, capabilityId: 'builtin:profile-tools:run_command',
          args: { command: 'Write-Output fixture', run_in_background: true }, canonicalWorkdir: artifactRoot, workdirInsideWorkspace: true,
        })
        if (!plan) throw new Error('Fixture plan missing')
        const context: ToolExecutionContext = { contextId: `${sessionId}:${turnId}`, sessionId, actor: 'main-agent', workspaceRoot: artifactRoot, runPosture: 'normal-task', persistence: 'runtime' }
        expect(await executeProviderNeutralCommand({ executionContext: context, authorizationPlan: plan })).toMatchObject({ ok: true })
        const service = harness.services.at(-1)!
        const tasks: SandboxCommandTaskSnapshot[] = [
          { taskId: `${turnId}-running`, status: 'running', createdAt: '2026-11-02T00:00:00Z' },
          { taskId: `${turnId}-background`, status: 'backgrounded', createdAt: '2026-11-02T00:00:00Z' },
          { taskId: `${turnId}-completed`, status: 'completed', exitCode: 0, createdAt: '2026-11-02T00:00:00Z' },
        ]
        vi.mocked(service.list).mockImplementation(() => tasks)
        vi.spyOn(service, 'cancel').mockImplementation(async (taskId) => {
          const index = tasks.findIndex((task) => task.taskId === taskId)
          const stopped: SandboxCommandTaskSnapshot = { ...tasks[index]!, status: 'killed', terminationReason: 'cancelled', targetProcessFinalStateKnown: true }
          tasks[index] = stopped
          return stopped
        })
        owners.push({ sessionId, service, tasks })
      }
      await cancelProviderNeutralCommandTurns('goal-command-scope', ['selected-turn'])
      expect(vi.mocked(owners[0]!.service.cancel).mock.calls).toEqual([['selected-turn-running'], ['selected-turn-background']])
      expect(owners[0]!.tasks.map((task) => task.status)).toEqual(['killed', 'killed', 'completed'])
      for (const owner of owners.slice(1)) expect(owner.service.cancel).not.toHaveBeenCalled()
      for (const stopped of [
        { status: 'orphaned_unconfirmed' as const },
        { status: 'lost' as const },
        { status: 'killed' as const, targetProcessFinalStateKnown: false },
      ]) {
        owners[0]!.tasks[0] = { ...owners[0]!.tasks[0]!, status: 'running' }
        vi.mocked(owners[0]!.service.cancel).mockResolvedValueOnce({ ...owners[0]!.tasks[0]!, ...stopped })
        await expect(cancelProviderNeutralCommandTurns('goal-command-scope', ['selected-turn'])).rejects.toThrow('chat_goal_stop_unconfirmed')
      }
    } finally {
      const targets = [...new Set(owners.map((owner) => owner.sessionId))].map((sessionId) => ({ sessionId, workspaceRoots: [artifactRoot] }))
      if (targets.length) {
        const proof = await quiesceProviderNeutralCommandSessionScopes(targets)
        consumeProviderNeutralCommandSessionCleanupProof(proof, targets)
        proof.release()
      }
    }
  })

  it('releases recovered scope, cleanup admissions, and history mutation chains across 320 scopes', async () => {
    const targets = Array.from({ length: 320 }, (_, index) => ({
      sessionId: `session-lifecycle-${index}`,
      workspaceRoots: [path.resolve(`provider-neutral-command-lifecycle-workspace-${index}`)],
    }))
    for (const target of targets) {
      __providerNeutralCommandExecutorLifecycleTestHooks.rememberRecoveredTaskScope({ contextId: target.sessionId, sessionId: target.sessionId, workspaceRoot: target.workspaceRoots[0] })
    }
    const proof = await quiesceProviderNeutralCommandSessionScopes(targets)
    try {
      expect(__providerNeutralCommandExecutorLifecycleTestHooks.snapshotCounts()).toMatchObject({
        sessionHistoryCleanupAdmissions: 320, activeSessionHistoryCleanupOperations: 320, recoveredTaskScopeKeys: 320, taskHistoryMutationsByScope: 0,
      })
      expect(consumeProviderNeutralCommandSessionCleanupProof(proof, targets)).toBe(true)
      await expect(quiesceProviderNeutralCommandSessionScopes([targets[0]!])).rejects.toThrow('provider_neutral_command_session_cleanup_in_progress')
    } finally {
      proof.release()
    }
    expect(__providerNeutralCommandExecutorLifecycleTestHooks.snapshotCounts()).toMatchObject({
      sessionHistoryCleanupAdmissions: 0, activeSessionHistoryCleanupOperations: 0, recoveredTaskScopeKeys: 0, taskHistoryMutationsByScope: 0,
    })

    const releases: Array<() => void> = []
    const mutations = Array.from({ length: 320 }, (_, index) => __providerNeutralCommandExecutorLifecycleTestHooks.serializeTaskHistoryMutation(
      `scope-${index}`, () => new Promise<void>((resolve) => { releases.push(resolve) }),
    ))
    await Promise.resolve()
    await Promise.resolve()
    expect(__providerNeutralCommandExecutorLifecycleTestHooks.snapshotCounts()).toMatchObject({ taskHistoryMutationsByScope: 320 })
    for (const release of releases) release()
    await Promise.all(mutations)
    await Promise.resolve()
    expect(__providerNeutralCommandExecutorLifecycleTestHooks.snapshotCounts()).toMatchObject({ taskHistoryMutationsByScope: 0 })
  })

  it('keeps private review commands isolated from parent notifications/listings and forwards agent completion notifications', async () => {
    harness.listMode = 'fixed'
    harness.fixedTaskId = 'command-task'
    const sessionId = 'private-review-notification'
    const state = fullAccessPermission(sessionId, 'private-review')
    const context = { contextId: 'private-review-context', sessionId, actor: 'system' as const, workspaceRoot: artifactRoot, runPosture: 'normal-task' as const, persistence: 'runtime' as const }
    const releaseScope = registerProviderNeutralCommandPrivateTaskScope(context)
    const onUpdate = vi.fn(), unsubscribe = subscribeProviderNeutralCommandTaskUpdates(onUpdate)
    let numericSession: number | undefined
    try {
      const plan = issueHbsBaselineAuthorizedCommandPlan({
        permissionState: state, providerToolCallIdentity: 'private-command', capabilityId: 'approval-reviewer.exec-command',
        args: { command: 'Write-Output fixture', run_in_background: true }, canonicalWorkdir: artifactRoot, workdirInsideWorkspace: true,
      })
      if (!plan) throw new Error('Expected Main command plan')
      expect(await executeProviderNeutralCommand({ executionContext: context, authorizationPlan: plan })).toMatchObject({ ok: true })
      const service = harness.serviceOptions[0]!
      service.notify!({ taskId: 'command-task', status: 'completed', exitCode: 1 })
      service.onTaskUpdate!({ taskId: 'command-task', status: 'completed', exitCode: 1, createdAt: '2026-10-12T00:00:00.000Z' })
      expect(listRuntimeTaskNotifications({ sessionId })).toEqual([])
      expect(onUpdate).not.toHaveBeenCalled()
      expect(listProviderNeutralCommandTasks({ sessionId, workspacePath: artifactRoot })).toEqual([])
      expect(resolveProviderNeutralCommandTaskControl(context, 'command-task')?.taskId).toBe('command-task')
      const parentContext = { ...context, contextId: sessionId, actor: 'main-agent' as const }
      expect(resolveProviderNeutralCommandTaskControl(parentContext, 'command-task')).toBeUndefined()
      numericSession = registerRuntimeCommandUnifiedExecSession(context, 'command-task')
      const resolveControl = vi.fn()
      expect(await executeRuntimeCommandUnifiedWriteStdin({ args: { session_id: numericSession }, executionContext: parentContext, resolveControl })).toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
      expect(resolveControl).not.toHaveBeenCalled()
    } finally {
      if (numericSession) releaseRuntimeCommandUnifiedExecSession(numericSession)
      unsubscribe()
      releaseScope()
    }

    for (const exitCode of [0, 1] as const) {
      harness.notifications = []
      const sid = `notification-${exitCode}`
      const perm = fullAccessPermission(sid, `permission-${exitCode}`)
      bindProviderNeutralCommandTaskOrigin(perm, { turnId: 'core-origin', runtimeAuthorityGeneration: 42 })
      const plan = issueHbsBaselineAuthorizedCommandPlan({
        permissionState: perm, providerToolCallIdentity: `call-${exitCode}`, capabilityId: 'builtin:profile-tools:run_command',
        args: { command: 'Write-Output fixture', run_in_background: true }, canonicalWorkdir: artifactRoot, workdirInsideWorkspace: true,
      })
      if (!plan) throw new Error('Fixture plan missing')
      expect(await executeProviderNeutralCommand({
        executionContext: { contextId: sid, sessionId: sid, actor: 'main-agent', workspaceRoot: artifactRoot, runPosture: 'normal-task', persistence: 'runtime' },
        authorizationPlan: plan,
      })).toMatchObject({ ok: true, data: { status: 'backgrounded' } })
      const notify = harness.notifications[0] as (notification: SandboxCommandTaskNotification) => void
      notify({ taskId: 'command-task', status: 'completed', exitCode })
      await vi.waitFor(() => expect(listRuntimeTaskNotifications({ sessionId: sid })).toHaveLength(1))
      expect(listRuntimeTaskNotifications({ sessionId: sid })[0]).toMatchObject({
        sessionId: sid, workspacePath: artifactRoot, origin: 'agent', autoResumeEligible: true,
        kind: exitCode === 0 ? 'background_command_completed' : 'background_command_failed',
        data: { sourceTurnId: 'core-origin', runtimeAuthorityGeneration: 42, exitCode },
      })
    }
  })
})

describe('Provider-neutral persisted output and worktree admission without a live service', () => {
  const workspaceRoot = path.resolve('persisted-output-workspace')
  const context: ToolExecutionContext = {
    sessionId: 'session-a', contextId: 'session-a',
    workspaceRoot,
    actor: 'main-agent', runPosture: 'normal-task', persistence: 'runtime',
  }
  const snapshot: SandboxCommandTaskSnapshot = {
    taskId: 'task-1', status: 'orphaned_unconfirmed',
    createdAt: '2026-09-10T07:03:00.000Z', reasonCode: 'sandbox_command_task_host_restarted',
  }
  const writeStdin = (session_id: number, args: Record<string, unknown> = {}, executionContext = context) => (
    executeRuntimeCommandUnifiedWriteStdin({
      executionContext, args: { session_id, yield_time_ms: 0, ...args }, resolveControl: resolveProviderNeutralCommandUnifiedExecControl,
    })
  )

  beforeEach(() => {
    harness.persistedActive = true
    resetRuntimeCommandUnifiedExecSessionsForTests()
    for (const mock of Object.values(harness.persisted)) mock.mockReset()
    harness.persisted.scan.mockReturnValue([])
  })

  afterEach(() => {
    harness.persistedActive = false
  })

  it('replays/pages persisted output without directory scanning, preserves logs on UI removal, and reports unreadable/missing tasks', async () => {
    const outputPath = path.join(artifactRoot, 'retained.log')
    fs.writeFileSync(outputPath, 'retained bytes')
    harness.persisted.scan.mockReturnValue([{ outputPath, snapshot }])
    harness.persisted.read.mockImplementation((_dir: string, id: string) => id === 'task-1' ? { outputPath, snapshot } : null)
    harness.persisted.output.mockImplementation(async () => ({ taskId: snapshot.taskId, status: snapshot.status, data: fs.readFileSync(outputPath, 'utf8'), nextOffset: 14, totalBytes: 14 }))

    const sessionId = registerRuntimeCommandUnifiedExecSession(context, snapshot.taskId, 0, true)
    await expect(removeProviderNeutralCommandTaskHistory(context, [snapshot.taskId])).resolves.toMatchObject({ ok: true, removedTaskIds: [snapshot.taskId] })
    expect(listProviderNeutralCommandTasks({ sessionId: 'session-a', workspacePath: workspaceRoot })).toEqual([])
    await expect(readProviderNeutralCommandTaskOutputPage(context, { taskId: snapshot.taskId })).resolves.toMatchObject({ ok: true, content: 'retained bytes' })
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('retained bytes')
    expect(await writeStdin(sessionId, { output_offset: 0 })).toMatchObject({ ok: true, session_id: sessionId, output: 'retained bytes', status: 'orphaned_unconfirmed' })

    harness.persisted.scan.mockClear()
    harness.persisted.output.mockResolvedValueOnce({ taskId: 'task-1', status: 'orphaned_unconfirmed', data: 'CMD_OK', nextOffset: 6, totalBytes: 12 })
    await expect(readProviderNeutralCommandTaskOutputPage(context, { taskId: 'task-1' })).resolves.toEqual({
      ok: true, status: 'orphaned_unconfirmed', content: 'CMD_OK', nextOffset: 6, hasMore: true, localEvidenceTruncated: false,
    })
    expect(harness.persisted.scan).not.toHaveBeenCalled()

    harness.persisted.output.mockResolvedValueOnce({ taskId: 'task-1', status: 'orphaned_unconfirmed', data: 'tail', nextOffset: 12, totalBytes: 12, localEvidenceTruncated: true })
    await expect(readProviderNeutralCommandTaskOutputPage(context, { taskId: 'task-1', afterOffset: 6 })).resolves.toMatchObject({ ok: true, hasMore: false, localEvidenceTruncated: true })
    expect(harness.persisted.output.mock.calls.at(-1)?.[1]).toBe(6)

    await expect(readProviderNeutralCommandTaskOutputPage(context, { taskId: 'task-9' })).resolves.toEqual({ ok: false, reasonCode: 'task_not_found_in_scope' })
    harness.persisted.output.mockRejectedValueOnce(new Error('EACCES'))
    await expect(readProviderNeutralCommandTaskOutputPage(context, { taskId: 'task-1' })).resolves.toEqual({ ok: false, reasonCode: 'task_output_unavailable' })
  })

  it('reads retained evidence across turns without reviving stdin, enforces scope, and releases retained IDs only after deletion/shutdown', async () => {
    const directory = path.join(historyRoot, createProviderNeutralCommandTaskScopeDirectoryName(createProviderNeutralCommandTaskScopeKey(context)))
    for (const status of ['completed', 'orphaned_unconfirmed'] as const) {
      resetRuntimeCommandUnifiedExecSessionsForTests()
      harness.persisted.output.mockReset()
      const retained = { outputPath: 'retained.log', snapshot: { ...snapshot, status, ...(status === 'completed' ? { exitCode: 0 } : {}) } }
      harness.persisted.read.mockImplementation((scope: string, id: string) => scope === directory && id === snapshot.taskId ? retained : null)
      harness.persisted.output.mockResolvedValue({ taskId: snapshot.taskId, status, data: 'tail', nextOffset: 12, totalBytes: 20, localEvidenceTruncated: true })
      const sessionId = registerRuntimeCommandUnifiedExecSession(context, snapshot.taskId, 4, true)
      const nextTurn = { ...context, contextId: 'next-turn' }
      const page = await writeStdin(sessionId, { output_offset: 8, output_limit: 4 }, nextTurn)
      expect(page).toMatchObject({ ok: true, session_id: sessionId, output: 'tail', status, process_complete: status === 'completed', start_offset: 8, next_offset: 12, output_bytes: 20, local_evidence_truncated: true })
      if (status === 'completed') expect(page).toHaveProperty('exit_code', 0)
      else expect(page).not.toHaveProperty('exit_code')
      expect(await writeStdin(sessionId, { chars: 'must not rerun' }, nextTurn)).toMatchObject({ ok: false, reasonCode: 'write_stdin_input_unavailable_without_live_task' })
    }

    resetRuntimeCommandUnifiedExecSessionsForTests()
    harness.persisted.read.mockReset()
    const scopedId = registerRuntimeCommandUnifiedExecSession(context, snapshot.taskId, 0, true)
    for (const denied of [{ ...context, sessionId: 'another-chat' }, { ...context, workspaceRoot: path.resolve('another-workspace') }]) {
      expect(await writeStdin(scopedId, {}, denied)).toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
    }
    expect(harness.persisted.read).not.toHaveBeenCalled()

    harness.persisted.list.mockReturnValue({ entries: [{ taskId: snapshot.taskId, status: 'completed' }] })
    const other = { ...context, sessionId: 'another-chat' }
    const otherId = registerRuntimeCommandUnifiedExecSession(other, snapshot.taskId, 0, true)
    harness.persisted.remove.mockResolvedValueOnce({ status: 'failed' }).mockResolvedValueOnce({ status: 'retained' }).mockResolvedValueOnce({ status: 'deleted' })
    expect(await clearProviderNeutralCommandTaskHistory(context)).toMatchObject({ ok: true, failedCount: 1 })
    expect(findRuntimeCommandUnifiedExecSessionId(context, snapshot.taskId)).toBe(scopedId)
    expect(await clearProviderNeutralCommandTaskHistory(context)).toMatchObject({ ok: true, skippedCount: 1 })
    expect(findRuntimeCommandUnifiedExecSessionId(context, snapshot.taskId)).toBe(scopedId)
    expect(await clearProviderNeutralCommandTaskHistory(context)).toMatchObject({ ok: true, deletedCount: 1 })
    expect(await writeStdin(scopedId)).toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
    expect(findRuntimeCommandUnifiedExecSessionId(other, snapshot.taskId)).toBe(otherId)

    await shutdownProviderNeutralCommandServices()
    expect(await writeStdin(otherId, {}, other)).toMatchObject({ ok: false, reasonCode: 'write_stdin_session_not_found' })
  })

  it('protects nonterminal tasks outside the visible page and keeps disk history non-authoritative for worktree cleanup', async () => {
    const snapshots: SandboxCommandTaskSnapshot[] = Array.from({ length: 105 }, (_, index) => ({
      taskId: `task-${index}`, status: index === 0 ? 'orphaned_unconfirmed' : 'completed',
      exitCode: index === 0 ? undefined : 0, createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }))
    harness.persisted.scan.mockReturnValue(snapshots.map((item) => ({ snapshot: item })))
    const input = { sessionId: 'session-a', workspacePath: path.resolve('worktree-admission-workspace') }
    expect(listProviderNeutralCommandTasks({ ...input, limit: 100 })).toHaveLength(100)
    expect(listProviderNeutralCommandTasks({ ...input, limit: 100 }).every((task) => task.status === 'completed')).toBe(true)
    expect(hasNonterminalProviderNeutralCommandTasks(input)).toBe(true)
    harness.persisted.scan.mockReturnValue(snapshots.slice(1).map((item) => ({ snapshot: item })))
    expect(hasNonterminalProviderNeutralCommandTasks(input)).toBe(false)

    const unconfirmed = { sessionId: 'unconfirmed-history', workspacePath: path.resolve('unconfirmed-history-workspace') }
    const ctx = { sessionId: unconfirmed.sessionId, contextId: unconfirmed.sessionId, workspaceRoot: unconfirmed.workspacePath }
    const dir = path.join(historyRoot, createProviderNeutralCommandTaskScopeDirectoryName(createProviderNeutralCommandTaskScopeKey(ctx)))
    const createdAt = '2026-09-18T00:00:00Z'
    await new ProviderNeutralCommandTaskHistory(dir).observe('task', { status: 'completed', createdAt, updatedAt: '2026-09-18T00:00:12Z', exitCode: 0 })
    harness.persisted.scan.mockReturnValue([{ snapshot: { taskId: 'task', status: 'orphaned_unconfirmed', createdAt } }])
    expect(listProviderNeutralCommandTasks(unconfirmed)).toMatchObject([{ status: 'orphaned_unconfirmed', historicalResult: { status: 'completed', exitCode: 0 } }])
    expect(hasNonterminalProviderNeutralCommandTasks(unconfirmed)).toBe(true)
    expect(await removeProviderNeutralCommandTaskHistory(ctx as never, ['task'])).toMatchObject({ ok: true, removedTaskIds: ['task'] })
    expect(listProviderNeutralCommandTasks(unconfirmed)).toEqual([])
    expect(hasNonterminalProviderNeutralCommandTasks(unconfirmed)).toBe(true)
  })
})

describe('runtime command TaskOutput and task control adapter', () => {
  function taskSnap(status: SandboxCommandTaskSnapshot['status'], overrides: Partial<SandboxCommandTaskSnapshot> = {}): Readonly<SandboxCommandTaskSnapshot> {
    return Object.freeze({ taskId: 'task-scoped-1', status, createdAt: '2026-08-08T00:00:00.000Z', outputBytes: 6, ...overrides })
  }
  function taskOut(status: SandboxCommandTaskOutput['status'], overrides: Partial<SandboxCommandTaskOutput> = {}): Readonly<SandboxCommandTaskOutput> {
    return Object.freeze({ taskId: 'task-scoped-1', status, data: 'hello\n', nextOffset: 6, totalBytes: 6, ...overrides })
  }
  function makeControl(input: Readonly<{ current: Readonly<SandboxCommandTaskSnapshot>; waited?: Readonly<SandboxCommandTaskSnapshot>; observedOutput?: Readonly<SandboxCommandTaskOutput> }>): ProviderNeutralCommandTaskControl {
    return {
      taskId: input.current.taskId,
      status: vi.fn(() => input.current),
      output: vi.fn(async () => input.observedOutput ?? taskOut(input.current.status)),
      wait: vi.fn(async () => input.waited ?? input.current),
      extendTimeout: vi.fn(async () => input.current),
      cancel: vi.fn(async () => input.current),
      input: vi.fn(async () => undefined),
    }
  }
  function runtimeTask(overrides: Partial<RuntimeCommandTaskSnapshot> = {}): RuntimeCommandTaskSnapshot {
    const outputTail = '你a'
    return {
      taskId: 'runtime-task-1', command: 'printf output', workspacePath: 'C:/workspace', sessionId: 'session-1',
      status: 'backgrounded', startedAt: '2026-08-02T00:00:00.000Z', durationMs: 10, backgrounded: true,
      logPath: 'runtime-logs/runtime-task-1.log', outputBytes: Buffer.byteLength(outputTail, 'utf8'),
      maxOutputPreviewBytes: 4_000, previewBytes: Buffer.byteLength(outputTail, 'utf8'), outputTail,
      foregroundTimeoutMs: 1_000, timeoutMs: 5_000, stallWatchdogMs: 1_000, maxOutputBytes: 64_000,
      ...overrides,
    }
  }

  beforeEach(() => {
    harness.runnerMocks.listRuntimeCommandTasks.mockReset()
    harness.runnerMocks.subscribeRuntimeCommandTaskUpdates.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('polls, waits with settlement join, aborts cleanly, and observes timeout without mutating the command', async () => {
    const pollingControl = makeControl({ current: taskSnap('backgrounded', { description: 'Build the workspace' }) })
    await expect(executeRuntimeCommandTaskOutput({ args: { task_id: pollingControl.taskId, block: false, timeout: 4_000 }, control: pollingControl })).resolves.toEqual({
      ok: true,
      data: { retrieval_status: 'not_ready', task: { task_id: pollingControl.taskId, task_type: 'local_bash', description: 'Build the workspace', status: 'running', output: 'hello\n', sourceStatus: 'backgrounded', outputBytes: 6, truncated: false } },
    })
    expect(pollingControl.wait).not.toHaveBeenCalled()
    expect(pollingControl.cancel).not.toHaveBeenCalled()

    const terminal = taskSnap('completed', { exitCode: 7 })
    let finishSettlement!: () => void
    const settlement = new Promise<void>((resolve) => { finishSettlement = resolve })
    const acknowledgeTerminal = vi.fn()
    const waitControl = makeControl({ current: taskSnap('backgrounded'), observedOutput: taskOut('completed', { data: 'failed\n', nextOffset: 7, totalBytes: 7 }) })
    vi.mocked(waitControl.wait).mockResolvedValueOnce(terminal).mockImplementationOnce(async () => { await settlement; return terminal })
    const observing = executeRuntimeCommandTaskOutput({ args: { task_id: waitControl.taskId, block: true, timeout: 12_345 }, control: waitControl, acknowledgeTerminal })
    await vi.waitFor(() => expect(waitControl.wait).toHaveBeenCalledTimes(2))
    expect(acknowledgeTerminal).not.toHaveBeenCalled()
    finishSettlement()
    await expect(observing).resolves.toMatchObject({ ok: true, data: { retrieval_status: 'success', task: { status: 'failed', sourceStatus: 'completed', exitCode: 7, output: 'failed\n' } } })
    expect(acknowledgeTerminal).toHaveBeenCalledExactlyOnceWith(waitControl.taskId)

    const running = taskSnap('backgrounded')
    const timeoutControl = makeControl({ current: running, waited: running })
    await expect(executeRuntimeCommandTaskOutput({ args: { task_id: timeoutControl.taskId }, control: timeoutControl })).resolves.toMatchObject({
      ok: true, data: { retrieval_status: 'timeout', task: { status: 'running' } },
    })
    expect(timeoutControl.wait).toHaveBeenCalledWith(30_000)

    let finishAbortWait!: (value: Readonly<SandboxCommandTaskSnapshot>) => void
    const abortControl = makeControl({ current: running })
    abortControl.wait = vi.fn(() => new Promise<Readonly<SandboxCommandTaskSnapshot>>((resolve) => { finishAbortWait = resolve }))
    const controller = new AbortController()
    const aborted = executeRuntimeCommandTaskOutput({ args: { task_id: abortControl.taskId, block: true, timeout: 60_000 }, control: abortControl, signal: controller.signal })
    controller.abort()
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError', message: 'task_output_observation_aborted' })
    expect(abortControl.cancel).not.toHaveBeenCalled()
    finishAbortWait(running)
  })

  it('rejects missing/mismatched/malformed TaskOutput requests, supports paging, and maps unknown outcomes', async () => {
    await expect(executeRuntimeCommandTaskOutput({ args: { task_id: 'other-session-task', block: false } })).resolves.toEqual({
      ok: false, data: { retrieval_status: 'not_found', task: null, reasonCode: 'task_output_task_not_found', message: 'No background command task was found for this session.' },
    })
    const mismatchControl = makeControl({ current: taskSnap('backgrounded') })
    await expect(executeRuntimeCommandTaskOutput({ args: { task_id: 'different-task', block: false }, control: mismatchControl })).resolves.toMatchObject({ ok: false, data: { retrieval_status: 'not_found', task: null } })
    await expect(executeRuntimeCommandTaskOutput({ args: { task_id: mismatchControl.taskId, block: 'yes' }, control: mismatchControl })).resolves.toMatchObject({ ok: false, data: { retrieval_status: 'invalid_input', reasonCode: 'task_output_block_invalid' } })
    expect(mismatchControl.status).not.toHaveBeenCalled()

    const totalBytes = TASK_OUTPUT_MAX_RESULT_BYTES + 25
    const boundedControl = makeControl({
      current: taskSnap('completed', { exitCode: 0, outputBytes: totalBytes }),
      observedOutput: taskOut('completed', { data: 'tail', nextOffset: totalBytes, totalBytes, producedOutputBytes: totalBytes + 10, localEvidenceTruncated: true }),
    })
    expect(await executeRuntimeCommandTaskOutput({ args: { task_id: boundedControl.taskId, block: false }, control: boundedControl })).toMatchObject({
      data: { task: { output: 'tail', outputBytes: totalBytes, producedOutputBytes: totalBytes + 10, truncated: true } },
    })
    expect(boundedControl.output).toHaveBeenCalledWith(25, TASK_OUTPUT_MAX_RESULT_BYTES)

    const pagedControl = makeControl({
      current: taskSnap('completed', { exitCode: 0, outputBytes: 12 }),
      observedOutput: taskOut('completed', { data: 'abcd', nextOffset: 4, totalBytes: 12, producedOutputBytes: 12 }),
    })
    expect(await executeRuntimeCommandTaskOutput({ args: { task_id: pagedControl.taskId, block: false, offset: 0, limit: 4 }, control: pagedControl })).toMatchObject({
      ok: true, data: { retrieval_status: 'success', task: { output: 'abcd', offset: 0, nextOffset: 4, hasMore: true, totalBytes: 12, retainedBytes: 12, truncated: true } },
    })

    const orphanControl = makeControl({ current: taskSnap('orphaned_unconfirmed', { exitCode: null, reasonCode: 'runtime_command_broker_outcome_unknown' }), observedOutput: taskOut('orphaned_unconfirmed') })
    await expect(executeRuntimeCommandTaskOutput({ args: { task_id: orphanControl.taskId }, control: orphanControl })).resolves.toMatchObject({
      ok: true, data: { retrieval_status: 'success', task: { status: 'stopped', sourceStatus: 'orphaned_unconfirmed', reasonCode: 'runtime_command_broker_outcome_unknown' } },
    })
  })

  it('resolves scoped tasks, summarizes redaction/unknown outcomes, cleans up wait subscriptions, and maps control failures', async () => {
    const ctx = { sessionId: 'session-1' } as ToolExecutionContext
    const foreground = runtimeTask({ taskId: 'foreground-running', status: 'running', backgrounded: false })
    const durable = runtimeTask({ taskId: 'durable-background' })
    harness.runnerMocks.listRuntimeCommandTasks.mockReturnValue([foreground, durable])
    expect(resolveRuntimeCommandTaskForAgentControl(ctx, 'C:/workspace', {})).toBe(durable)
    expect(resolveRuntimeCommandTaskForAgentControl(ctx, 'C:/workspace', { task_handle: 'foreground-running' })).toBe(foreground)
    expect(resolveRuntimeCommandTaskForAgentControl({} as ToolExecutionContext, 'C:/workspace', {})).toBeNull()

    expect(summarizeRuntimeCommandStatusForAgent(runtimeTask({ status: 'completed', backgrounded: false, exitCode: 0 }), 3)).toMatchObject({ taskId: 'runtime-task-1', status: 'completed', output: 'a', nextOffset: 4 })
    const redacted = summarizeRuntimeCommandTaskForAgent(runtimeTask({ command: 'printf secret', message: 'secret', outputTail: 'secret', providerOutputPolicy: 'status-only' }))
    expect(redacted).not.toHaveProperty('command')
    expect(redacted).not.toHaveProperty('outputTail')

    const pnControl = makeControl({ current: taskSnap('completed', { exitCode: 0 }), observedOutput: taskOut('completed', { data: 'tail', nextOffset: 9, totalBytes: 12, localEvidenceTruncated: true }) })
    const summary = await summarizeProviderNeutralCommandTaskForAgent(pnControl, 3)
    expect(summary).toMatchObject({ taskId: 'task-scoped-1', outputBytes: 12, outputOffset: 9, previewTruncated: true })
    expect(Object.values(summary)).not.toContain(undefined)
    await expect(summarizeProviderNeutralCommandStatusForAgent(pnControl, 3)).resolves.toMatchObject({ status: 'completed', output: 'tail', nextOffset: 9 })

    const orphanSummaryControl = makeControl({
      current: taskSnap('orphaned_unconfirmed', { exitCode: null, reasonCode: 'sandbox_command_task_host_restarted', targetProcessSpawnState: 'unknown', targetProcessFinalStateKnown: false }),
      observedOutput: taskOut('orphaned_unconfirmed', { data: 'partial output' }),
    })
    await expect(summarizeProviderNeutralCommandStatusForAgent(orphanSummaryControl, 0)).resolves.toMatchObject({
      status: 'orphaned_unconfirmed', exitCode: null, targetProcessSpawnState: 'unknown', targetProcessFinalStateKnown: false, output: 'partial output',
    })

    const running = runtimeTask()
    const completed = runtimeTask({ status: 'completed', backgrounded: false, exitCode: 0 })
    const unsubComplete = vi.fn(), unsubAbort = vi.fn(), unsubTimeout = vi.fn()
    let listener: ((task: RuntimeCommandTaskSnapshot) => void) | undefined
    harness.runnerMocks.listRuntimeCommandTasks.mockReturnValue([running])
    harness.runnerMocks.subscribeRuntimeCommandTaskUpdates
      .mockImplementationOnce((next) => { listener = next; return unsubComplete })
      .mockReturnValueOnce(unsubAbort)
      .mockReturnValueOnce(unsubTimeout)

    const p1 = waitForRuntimeCommandTaskForAgentControl({ executionContext: ctx, workspaceRoot: 'C:/workspace', args: {}, taskId: running.taskId, waitMs: 10_000 })
    listener?.(completed)
    await expect(p1).resolves.toBe(completed)
    expect(unsubComplete).toHaveBeenCalledOnce()

    vi.useFakeTimers()
    const controller = new AbortController()
    const p2 = waitForRuntimeCommandTaskForAgentControl({ executionContext: ctx, workspaceRoot: 'C:/workspace', args: {}, taskId: running.taskId, waitMs: 10_000, signal: controller.signal })
    controller.abort()
    await expect(p2).resolves.toBe(running)
    expect(unsubAbort).toHaveBeenCalledOnce()

    harness.runnerMocks.listRuntimeCommandTasks.mockReturnValueOnce([running]).mockReturnValueOnce([completed])
    const p3 = waitForRuntimeCommandTaskForAgentControl({ executionContext: ctx, workspaceRoot: 'C:/workspace', args: {}, taskId: running.taskId, waitMs: 50 })
    await vi.advanceTimersByTimeAsync(50)
    await expect(p3).resolves.toBe(completed)
    expect(unsubTimeout).toHaveBeenCalledOnce()

    expect(providerNeutralCommandControlFailure(new Error('sandbox_command_timeout_extension_unavailable'))).toMatchObject({ status: 'unsupported', reasonCode: 'sandbox_command_timeout_extension_unavailable' })
    expect(providerNeutralCommandControlFailure(new Error('not a stable reason code'))).toMatchObject({ status: 'failed', reasonCode: 'provider_neutral_command_task_control_failed' })
  })
})
