// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessSessionSnapshot } from '@hongbaoshu/harness-core'

const runtimeState = vi.hoisted(() => ({
  db: null as Database.Database | null,
  todo: {
    schemaVersion: 1 as const,
    listId: 'todo-list-hydration',
    sessionId: 'session-hydration',
    createdAt: '2026-08-30T00:00:00.000Z',
    updatedAt: '2026-08-30T00:00:00.000Z',
    items: [{
      id: 'todo-hydration',
      title: 'Hydration todo marker',
      status: 'in_progress' as const,
      createdAt: '2026-08-30T00:00:00.000Z',
      updatedAt: '2026-08-30T00:00:00.000Z',
    }],
  },
  verification: {
    schemaVersion: 1 as const,
    policyId: 'verification-hydration',
    status: 'pending' as const,
    createdAt: '2026-08-30T00:00:00.000Z',
    updatedAt: '2026-08-30T00:00:00.000Z',
    touchedFiles: ['src/hydration-marker.ts'],
    checks: [{
      id: 'verification-check-hydration',
      kind: 'typecheck' as const,
      title: 'Hydration verification marker',
      status: 'planned' as const,
      required: true,
      createdAt: '2026-08-30T00:00:00.000Z',
      updatedAt: '2026-08-30T00:00:00.000Z',
    }],
  },
  workflow: {
    schemaVersion: 1 as const,
    updatedAtMs: Date.parse('2026-08-30T00:00:00.000Z'),
    runs: [{
      runId: 'workflow-run-hydration',
      workflowId: 'workflow-hydration-marker',
      workflowVersion: '1',
      sessionId: 'session-hydration',
      status: 'running' as const,
      currentStepIndex: 0,
      startedAtMs: Date.parse('2026-08-30T00:00:00.000Z'),
      metadata: {},
      artifactIds: [],
    }],
    stepsByRunId: {
      'workflow-run-hydration': [{
        stepId: 'workflow-step-hydration',
        runId: 'workflow-run-hydration',
        stepIndex: 0,
        name: 'Hydration workflow step marker',
        status: 'running' as const,
        inputRefs: [],
        outputArtifacts: [],
        checks: [],
      }],
    },
  },
}))

vi.mock('../../persistence/database/app-database', () => ({
  getDb: () => runtimeState.db,
  getSessionMetadata: vi.fn(() => null),
}))
vi.mock('../../extensions/extension-manager-instance', () => ({
  getExtensionManager: () => ({
    readWorkbenchInstallations: () => [{ installed: true, enabled: true, id: 'current', manifest: { id: 'hbs.secretary' } }],
  }),
}))
vi.mock('../../harness/long-tasks/runtime-todo-store', () => ({
  readRuntimeTodoList: vi.fn(() => runtimeState.todo),
}))
vi.mock('../../harness/long-tasks/runtime-quality-gate-store', () => ({
  readRuntimeVerificationPolicy: vi.fn(() => runtimeState.verification),
}))
vi.mock('../../harness/long-tasks/runtime-workflow-run-ledger-store', () => ({
  readRuntimeWorkflowRunLedgerRaw: vi.fn(() => runtimeState.workflow),
}))

import { issueHbsEnvironmentPermissionSnapshot } from '../../tools/permissions/environment-permission-snapshot'
import {
  enqueueRuntimeTaskNotification,
  listRuntimeTaskNotifications,
  resetRuntimeTaskNotificationsForTests,
} from '../../tools/runtime-command/runtime-task-notification-queue'
import {
  CHAT_CALLER_TOOL_SELECTION_METADATA_KEY,
  createChatBackgroundCommandResumeController,
  type BackgroundCommandResumeRequest,
} from './chat-background-command-resume'
import {
  hydrateChatDispatchRuntimeContext,
  projectChatDispatchPermissionPrompt,
  RUNTIME_CONTEXT_HYDRATION_CLEARED_BODY,
} from './chat-dispatch-prompt-runtime'
import {
  acquireChatDispatchRuntimeTaskNotificationContext,
  prepareChatDispatchRuntimeTaskNotification,
} from './chat-dispatch-runtime-task-notification'
import { chatUsageContext } from '../../harness/sessions/chat-usage-context'

describe('chat dispatch runtime hydration and permission prompt projection', () => {
  it('explains retained retired environment settings without advertising their tools', () => {
    const permissionProfile = { type: 'managed' as const, file_system: { type: 'restricted' as const, entries: [] }, network: 'restricted' as const }
    const result = issueHbsEnvironmentPermissionSnapshot({
      threadConfig: {
        cwd: 'F:\\workspace',
        workspaceRoots: ['F:\\workspace'],
        permissionProfile,
        allowLoginShell: true,
        selectedCapabilityRoots: [{ id: 'old-plugin', location: { type: 'environment', environmentId: 'local', path: 'F:\\old-plugin' } }],
        credentialBroker: { enabled: true },
      },
    })
    expect(result.status).toBe('ready')
    if (result.status !== 'ready') return
    const prompt = projectChatDispatchPermissionPrompt({
      approvalPolicy: 'on-request',
      reviewer: 'user',
      sandboxMode: 'workspace-write',
      permissionProfile,
      workspaceRoots: ['F:\\workspace'],
      temporaryWriteRoots: [],
      environment: result.snapshot,
      granularApprovalPolicy: { granular: { sandbox_approval: true, rules: false, skill_approval: true, request_permissions: true, mcp_elicitations: true } },
    })!
    expect(prompt).toContain('capability-root discovery has been retired')
    expect(prompt).toContain('credential-broker setting is retired and inactive')
    expect(prompt).not.toContain('request_permissions')
    expect(prompt).not.toContain('old-plugin')
  })

  it('describes admitted Full Access vs restricted paths accurately', () => {
    const fullAccess = projectChatDispatchPermissionPrompt({
      approvalPolicy: 'never',
      reviewer: 'user',
      sandboxMode: 'danger-full-access',
      permissionProfile: { type: 'disabled' },
      workspaceRoots: ['F:\\project'],
      temporaryWriteRoots: [],
    })!
    expect(fullAccess).toContain('Full Access is already enabled')
    expect(fullAccess).toContain('Approval policy: never')
    expect(fullAccess).toContain('omit sandbox_permissions')
    expect(fullAccess).toContain(JSON.stringify(['F:\\project']))
    expect(fullAccess).toContain('does not confer operating-system administrator privileges')
    expect(projectChatDispatchPermissionPrompt()).toBeUndefined()

    const permissionProfile = {
      type: 'managed' as const,
      network: 'restricted' as const,
      file_system: { type: 'restricted' as const, entries: [{ path: { type: 'path' as const, path: 'F:\\private' }, access: 'deny' as const }] },
    }
    const restricted = projectChatDispatchPermissionPrompt({
      approvalPolicy: 'on-request',
      reviewer: 'reviewer',
      sandboxMode: 'workspace-write',
      permissionProfile,
      workspaceRoots: ['F:\\project'],
      temporaryWriteRoots: ['F:\\temp'],
    })!
    expect(restricted).toContain(JSON.stringify(permissionProfile))
    expect(restricted).toContain('Use default permissions first')
    expect(restricted).toContain('Approval reviewer: automatic reviewer')
    expect(restricted).not.toContain('Full Access is already enabled')
  })

  it('normalizes isolated worktree roots and external gitdir carveouts identically across sibling worktrees without mutating state', () => {
    const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-worktree-perm-prompt-'))
    try {
      const repoGitWorktrees = path.join(tempBase, 'repo', '.git', 'worktrees')
      const gitDirA = path.join(repoGitWorktrees, 'wt-alpha')
      const gitDirB = path.join(repoGitWorktrees, 'wt-beta')
      const worktreeA = path.join(tempBase, 'worktrees', 'child-alpha')
      const worktreeB = path.join(tempBase, 'worktrees', 'child-beta')
      for (const dir of [gitDirA, gitDirB, worktreeA, worktreeB, path.join(worktreeA, '.agents'), path.join(worktreeB, '.agents')]) {
        fs.mkdirSync(dir, { recursive: true })
      }
      fs.writeFileSync(path.join(worktreeA, '.git'), `gitdir: ${gitDirA}\n`, 'utf8')
      fs.writeFileSync(path.join(worktreeB, '.git'), `gitdir: ${gitDirB}\n`, 'utf8')

      const buildState = (worktreeRoot: string, gitDir: string, reverseCarveouts: boolean) => {
        const carveouts = [
          { path: { type: 'path' as const, path: gitDir }, access: 'read' as const, missing_path_behavior: 'skip' as const },
          { path: { type: 'path' as const, path: path.join(worktreeRoot, '.git') }, access: 'read' as const, missing_path_behavior: 'skip' as const },
          { path: { type: 'path' as const, path: path.join(worktreeRoot, '.agents') }, access: 'read' as const, missing_path_behavior: 'skip' as const },
        ]
        return {
          approvalPolicy: 'on-request' as const,
          reviewer: 'user' as const,
          sandboxMode: 'workspace-write' as const,
          permissionProfile: {
            type: 'managed' as const,
            network: 'restricted' as const,
            file_system: {
              type: 'restricted' as const,
              entries: [
                { path: { type: 'special' as const, value: { kind: 'project_roots' as const } }, access: 'write' as const },
                ...(reverseCarveouts ? [...carveouts].reverse() : carveouts),
              ],
            },
          },
          workspaceRoots: [worktreeRoot],
          temporaryWriteRoots: [os.tmpdir()],
        }
      }

      const stateA = buildState(worktreeA, gitDirA, false)
      const stateB = buildState(worktreeB, gitDirB, true)
      const snapshotBeforeA = JSON.stringify(stateA)

      const promptA = projectChatDispatchPermissionPrompt(stateA, { isolatedWorktreeRoot: worktreeA })!
      const promptB = projectChatDispatchPermissionPrompt(stateB, { isolatedWorktreeRoot: worktreeB })!

      expect(promptA).toBe(promptB)
      expect(promptA).toContain('Workspace roots (runtime data): [":bound_worktree_root"]')
      expect(promptA).toContain(':bound_worktree_gitdir')
      expect(promptA).toContain('The concrete path for :bound_worktree_root is supplied in the subagent runtime identity context')
      expect(promptA).not.toContain('child-alpha')
      expect(promptA).not.toContain('child-beta')
      expect(promptA).not.toContain('wt-alpha')
      expect(promptA).not.toContain('wt-beta')
      expect(JSON.stringify(stateA)).toBe(snapshotBeforeA)
    } finally {
      fs.rmSync(tempBase, { recursive: true, force: true })
    }
  })

  it('injects Host todo, verification, and workflow state, deduplicates unchanged hydration, and avoids stale verification_missing blocks', async () => {
    const { readRuntimeTodoList } = await import('../../harness/long-tasks/runtime-todo-store')
    const { readRuntimeVerificationPolicy } = await import('../../harness/long-tasks/runtime-quality-gate-store')
    const { readRuntimeWorkflowRunLedgerRaw } = await import('../../harness/long-tasks/runtime-workflow-run-ledger-store')
    const { buildRuntimeLongTaskHarnessRuntimeContext } = await import('../../harness/long-tasks/runtime-long-task-harness-runtime-context')

    const messages = [{ role: 'user' as const, content: 'Continue.' }]
    const accountingMessages = [{ role: 'user' as const, content: 'Continue.' }]
    const hydrated = hydrateChatDispatchRuntimeContext({
      sessionId: 'session-hydration',
      previousCheckpoint: null,
      providerMessageOverlayParts: {},
      currentUserProviderContent: 'Continue.',
      messages,
      accountingMessages,
      hydration: {
        allowedTools: ['preview_only_tool'],
        capabilityEntries: [],
        compiledToolSurface: { source: 'test', allowedTools: ['preview_only_tool'], visibleToolNames: ['preview_only_tool'], executableToolNames: ['preview_only_tool'] },
        mcpServerAssets: [],
      },
    })

    for (const marker of ['<runtime_context_hydration authority="host" version="2">', 'Runtime todos:', 'Hydration todo marker', 'Quality gates:', 'Hydration verification marker', 'Workflow runs:', 'workflow-hydration-marker']) {
      expect(hydrated.currentUserModelContent).toContain(marker)
    }
    expect(hydrated.currentUserModelContent).not.toContain('preview_only_tool')
    expect(messages[0].content).toBe(hydrated.currentUserModelContent)

    const emptyHydration = {
      allowedTools: [] as string[],
      capabilityEntries: [],
      compiledToolSurface: { source: 'test', allowedTools: [] as string[], visibleToolNames: [] as string[], executableToolNames: [] as string[] },
      mcpServerAssets: [],
    }
    const turn2Messages = [
      { role: 'user' as const, content: hydrated.currentUserModelContent },
      { role: 'assistant' as const, content: 'Working.' },
      { role: 'user' as const, content: 'Second.' },
    ]
    expect(hydrateChatDispatchRuntimeContext({
      sessionId: 'session-hydration',
      previousCheckpoint: null,
      providerMessageOverlayParts: {},
      currentUserProviderContent: 'Second.',
      messages: turn2Messages,
      accountingMessages: [...turn2Messages],
      hydration: emptyHydration,
    }).currentUserModelContent).toBe('Second.')

    expect(hydrateChatDispatchRuntimeContext({
      sessionId: 'session-hydration',
      previousCheckpoint: null,
      providerMessageOverlayParts: {},
      currentUserProviderContent: 'After compact.',
      messages: [{ role: 'user', content: 'After compact.' }],
      accountingMessages: [{ role: 'user', content: 'After compact.' }],
      priorRetainedHydrationTexts: [],
      hydration: emptyHydration,
    }).currentUserModelContent).toContain('Hydration todo marker')

    vi.mocked(readRuntimeTodoList).mockReturnValueOnce(null)
    vi.mocked(readRuntimeVerificationPolicy).mockReturnValueOnce(null)
    vi.mocked(readRuntimeWorkflowRunLedgerRaw).mockReturnValueOnce(null)
    const clearMessages = [
      { role: 'user' as const, content: hydrated.currentUserModelContent },
      { role: 'assistant' as const, content: 'Done.' },
      { role: 'user' as const, content: 'Next.' },
    ]
    const cleared = hydrateChatDispatchRuntimeContext({
      sessionId: 'session-hydration',
      previousCheckpoint: null,
      providerMessageOverlayParts: {},
      currentUserProviderContent: 'Next.',
      messages: clearMessages,
      accountingMessages: [...clearMessages],
      hydration: emptyHydration,
    })
    expect(cleared.currentUserModelContent).toContain(RUNTIME_CONTEXT_HYDRATION_CLEARED_BODY)

    vi.mocked(readRuntimeTodoList).mockReturnValueOnce(null)
    vi.mocked(readRuntimeVerificationPolicy).mockReturnValueOnce(null)
    vi.mocked(readRuntimeWorkflowRunLedgerRaw).mockReturnValueOnce(null)
    const afterClearMessages = [...clearMessages, { role: 'assistant' as const, content: 'Ack.' }, { role: 'user' as const, content: 'Still empty.' }]
    expect(hydrateChatDispatchRuntimeContext({
      sessionId: 'session-hydration',
      previousCheckpoint: null,
      providerMessageOverlayParts: {},
      currentUserProviderContent: 'Still empty.',
      messages: afterClearMessages,
      accountingMessages: [...afterClearMessages],
      hydration: emptyHydration,
    }).currentUserModelContent).toBe('Still empty.')

    const completedTodoList = {
      schemaVersion: 1 as const,
      listId: 'todo-completed',
      sessionId: 'session-hydration',
      createdAt: '2026-08-30T00:00:00.000Z',
      updatedAt: '2026-08-30T00:00:00.000Z',
      items: [{ id: 'todo-1', title: 'Update lore sheets', status: 'completed' as const, createdAt: '2026-08-30T00:00:00.000Z', updatedAt: '2026-08-30T00:00:00.000Z' }],
    }
    expect(buildRuntimeLongTaskHarnessRuntimeContext({
      runtimeTodoList: completedTodoList,
      runtimeVerificationPolicy: null,
      previousCheckpoint: null,
    }).finalAnswerContract).toMatchObject({ taskState: 'completed', answerStatus: 'completed', verificationStatus: 'verified', canClaimCompleted: true, blockingRequirements: [] })

    vi.mocked(readRuntimeTodoList).mockReturnValueOnce(completedTodoList)
    vi.mocked(readRuntimeVerificationPolicy).mockReturnValueOnce(null)
    vi.mocked(readRuntimeWorkflowRunLedgerRaw).mockReturnValueOnce(null)
    const settledHydrated = hydrateChatDispatchRuntimeContext({
      sessionId: 'session-hydration',
      previousCheckpoint: null,
      providerMessageOverlayParts: {},
      currentUserProviderContent: 'New follow-up turn.',
      messages: [{ role: 'user', content: 'New follow-up turn.' }],
      accountingMessages: [{ role: 'user', content: 'New follow-up turn.' }],
      priorRetainedHydrationTexts: [],
      hydration: emptyHydration,
    })
    expect(settledHydrated.currentUserModelContent).toBe('New follow-up turn.')
    expect(settledHydrated.currentUserModelContent).not.toContain('verification_missing')
  })
})

describe('chat usage context attribution', () => {
  const base = { sessionId: 'test', turnId: 'turn' }
  const secretary = { sessionProfile: 'secretary-topic', workspaceContext: 'disabled', secretaryBackground: true }

  beforeEach(() => {
    runtimeState.db = new Database(':memory:')
    runtimeState.db.exec(`CREATE TABLE secretary_sessions(id TEXT PRIMARY KEY, slot TEXT);
      CREATE TABLE secretary_handoffs(source TEXT, turn TEXT, call TEXT, target TEXT)`)
  })

  afterEach(() => {
    runtimeState.db?.close()
    runtimeState.db = null
  })

  it('attributes live app slots, secretary slots, handoff/timer receipts, continuations, and private chats', () => {
    const metadata = { extensionAssistantApp: { extensionId: 'inst', appId: 'workspace' }, workspacePath: 'F:/A' }
    const scene = { extensionId: 'inst', packageId: 'example.workspace', extensionName: 'Example' }
    expect(chatUsageContext({ ...base, metadata })).toMatchObject({ executor: 'chat' })
    expect(chatUsageContext({ ...base, metadata, scene, workspacePath: 'F:/B' })).toMatchObject({
      packageId: 'example.workspace', executor: 'plugin', workspacePath: 'F:/B', appId: 'workspace', installationId: 'inst',
    })
    expect(chatUsageContext({ ...base, scene, metadata: { workspacePath: 'F:/A' } })?.appId).toBeUndefined()

    runtimeState.db!.prepare('INSERT INTO secretary_sessions VALUES (?,?)').run('test', 'inbox:extension:event')
    expect(chatUsageContext({ ...base, metadata: secretary })).toMatchObject({
      executor: 'secretary', origin: 'plugin', trigger: 'plugin_event', mode: 'background', installationId: 'current',
    })
    runtimeState.db!.exec("UPDATE secretary_sessions SET slot='dream'")
    expect(chatUsageContext({ ...base, metadata: secretary })).toMatchObject({ operation: 'dream', trigger: 'maintenance' })
    runtimeState.db!.exec("UPDATE secretary_sessions SET slot='routine:run:abc'")
    expect(chatUsageContext({ ...base, metadata: { ...secretary, secretaryRoutineId: 'abc' } })).toMatchObject({
      operation: 'routine',
      trigger: 'routine',
      workspacePath: null,
      routineKey: createHash('sha256').update(JSON.stringify(['current', 'abc'])).digest('base64url'),
    })
    runtimeState.db!.exec("UPDATE secretary_sessions SET slot='topic:example'")
    expect(chatUsageContext({ ...base, metadata: { ...secretary, secretaryBackground: false } })).toMatchObject({
      operation: 'topic', trigger: 'manual', mode: 'foreground',
    })

    const requestId = 'schedule:timer:123'
    expect(chatUsageContext({ ...base, requestId })?.trigger).toBe('manual')
    expect(chatUsageContext({ ...base, requestId, scheduledDelivery: true })).toMatchObject({ trigger: 'schedule', mode: 'background' })
    runtimeState.db!.exec("INSERT INTO secretary_handoffs VALUES ('source','turn','call','test')")
    const receipt = 'handoff:' + createHash('sha256').update(JSON.stringify(['source', 'turn', 'call'])).digest('hex')
    expect(chatUsageContext({ ...base, requestId: receipt, workspacePath: 'F:/demo' })).toMatchObject({
      origin: 'secretary', executor: 'chat', operation: 'handoff', trigger: 'delegation',
      parentRunId: JSON.stringify(['source', 'turn']), workspacePath: 'F:/demo',
    })
    expect(chatUsageContext({ ...base, requestId: receipt + '-other' })?.trigger).toBe('manual')

    expect(chatUsageContext({ ...base, automatic: true, fromTurnId: 'first' })).toMatchObject({
      parentRunId: JSON.stringify(['test', 'first']), trigger: 'continuation', mode: 'background',
    })
    for (const conversationContext of [{ lifecycle: { kind: 'ephemeral' } }, { interactionKind: 'local-temporary' }]) {
      expect(chatUsageContext({ ...base, metadata: { conversationContext } })).toBeUndefined()
    }
  })
})

describe('background command conversation resumption and runtime task notifications', () => {
  const SCOPE = Object.freeze({ sessionId: 'session-1', workspacePath: 'D:/workspace' })
  const controllers: ReturnType<typeof createChatBackgroundCommandResumeController>[] = []

  afterEach(() => {
    for (const controller of controllers.splice(0)) controller.dispose()
    resetRuntimeTaskNotificationsForTests()
  })

  async function setupResume(toolSelection?: { allowedTools?: string[] }) {
    const core = createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'Command is in the background.' }
          yield { type: 'done' }
        },
      },
    })
    for await (const _event of core.runTurn({
      sessionId: 'session',
      turnId: 'source',
      message: [{ type: 'text', text: 'Update the repository.' }],
      ...(toolSelection ? { assistantMetadata: { [CHAT_CALLER_TOOL_SELECTION_METADATA_KEY]: toolSelection } } : {}),
    })) { /* consume */ }
    const state = {
      snapshot: (await core.getSession('session')) as HarnessSessionSnapshot,
      workspacePath: 'D:/workspace',
      runtimeAuthorityGeneration: 1,
    }
    const busy = { value: false }
    const canResume = vi.fn(() => true)
    const dispatch = vi.fn<(_request: BackgroundCommandResumeRequest) => Promise<unknown>>(async () => undefined)
    const onError = vi.fn()
    const controller = createChatBackgroundCommandResumeController({
      isBusy: () => busy.value,
      readState: () => state,
      dispatch,
      onError,
      canResume,
    })
    controllers.push(controller)
    const notify = () => enqueueRuntimeTaskNotification({
      sessionId: 'session',
      workspacePath: 'D:/workspace',
      taskId: 'command',
      kind: 'background_command_completed',
      status: 'completed',
      priority: 'next',
      origin: 'agent',
      autoResumeEligible: true,
      data: { sourceTurnId: 'source', runtimeAuthorityGeneration: 1 },
    })
    return { core, state, busy, dispatch, onError, controller, notify, canResume }
  }

  it.each([{}, { allowedTools: [] }, { allowedTools: ['run_command', 'configure_service'] }])(
    'retains the caller selection across background continuations: %j',
    async (toolSelection) => {
      const fixture = await setupResume(toolSelection)
      fixture.notify()
      await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledOnce())
      expect(fixture.dispatch.mock.calls[0]?.[0]).toMatchObject({ toolSelection })
    },
  )

  it('defers to Goal owner, waits for active turn, deduplicates, handles failures/contention, and fences stopEpoch', async () => {
    const goalOwned = await setupResume()
    goalOwned.canResume.mockReturnValue(false)
    goalOwned.notify()
    await Promise.resolve(); await Promise.resolve()
    expect(goalOwned.canResume).toHaveBeenCalledWith('session', 'source')
    expect(goalOwned.dispatch).not.toHaveBeenCalled()
    goalOwned.controller.dispose()
    resetRuntimeTaskNotificationsForTests()

    const busyFixture = await setupResume()
    busyFixture.busy.value = true
    const notification = busyFixture.notify()
    await Promise.resolve()
    expect(busyFixture.dispatch).not.toHaveBeenCalled()
    busyFixture.busy.value = false
    busyFixture.controller.wake('session')
    busyFixture.controller.wake('session')
    await vi.waitFor(() => expect(busyFixture.dispatch).toHaveBeenCalledOnce())
    expect(busyFixture.dispatch).toHaveBeenCalledWith({
      sessionId: 'session',
      userMessageId: busyFixture.state.snapshot.turns[0]!.inputMessageId,
      fromTurnId: 'source',
      notificationId: notification.id,
      workspacePath: 'D:/workspace',
    })
    busyFixture.controller.wake('session')
    await Promise.resolve()
    expect(busyFixture.dispatch).toHaveBeenCalledOnce()
    busyFixture.controller.dispose()
    resetRuntimeTaskNotificationsForTests()

    const failFixture = await setupResume()
    failFixture.dispatch.mockRejectedValue(new Error('Provider is unavailable'))
    failFixture.notify()
    await vi.waitFor(() => expect(failFixture.onError).toHaveBeenCalledOnce())
    failFixture.controller.wake('session')
    await Promise.resolve()
    expect(failFixture.dispatch).toHaveBeenCalledOnce()
    failFixture.controller.dispose()
    resetRuntimeTaskNotificationsForTests()

    const contentionFixture = await setupResume()
    let rejectedOnce = false
    contentionFixture.dispatch.mockImplementation(async () => {
      if (!rejectedOnce) {
        rejectedOnce = true
        return { ok: false, errorCode: 'chat_session_dispatch_in_progress' }
      }
      return { ok: true }
    })
    contentionFixture.notify()
    await vi.waitFor(() => expect(contentionFixture.dispatch).toHaveBeenCalledOnce())
    contentionFixture.controller.wake('session')
    await vi.waitFor(() => expect(contentionFixture.dispatch).toHaveBeenCalledTimes(2))
    expect(contentionFixture.onError).not.toHaveBeenCalled()
    contentionFixture.controller.dispose()
    resetRuntimeTaskNotificationsForTests()

    const epochFixture = await setupResume()
    ;(epochFixture.state as typeof epochFixture.state & { stopEpoch?: number }).stopEpoch = 2
    enqueueRuntimeTaskNotification({
      sessionId: 'session', workspacePath: 'D:/workspace', taskId: 'pre-stop-cmd',
      kind: 'background_command_completed', status: 'completed', priority: 'next',
      origin: 'agent', autoResumeEligible: true,
      data: { sourceTurnId: 'source', runtimeAuthorityGeneration: 1, sourceWakeEpoch: 1 },
    })
    await Promise.resolve(); await Promise.resolve()
    expect(epochFixture.dispatch).not.toHaveBeenCalled()
    const allowed = enqueueRuntimeTaskNotification({
      sessionId: 'session', workspacePath: 'D:/workspace', taskId: 'post-stop-cmd',
      kind: 'background_command_completed', status: 'completed', priority: 'next',
      origin: 'agent', autoResumeEligible: true,
      data: { sourceTurnId: 'source', runtimeAuthorityGeneration: 1, sourceWakeEpoch: 2 },
    })
    await vi.waitFor(() => expect(epochFixture.dispatch).toHaveBeenCalledOnce())
    expect(epochFixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ notificationId: allowed.id }))
  })

  it.each(['cancel', 'workspace', 'new-user', 'dispose'] as const)('does not revive old work after %s', async (reason) => {
    const fixture = await setupResume()
    if (reason === 'cancel') fixture.state.runtimeAuthorityGeneration += 1
    if (reason === 'workspace') fixture.state.workspacePath = 'D:/other'
    if (reason === 'dispose') fixture.controller.dispose()
    if (reason === 'new-user') {
      for await (const _event of fixture.core.runTurn({
        sessionId: 'session', turnId: 'new-user', message: [{ type: 'text', text: 'Do something else.' }],
      })) { /* supersede */ }
      fixture.state.snapshot = (await fixture.core.getSession('session'))!
    }
    fixture.notify()
    await Promise.resolve(); await Promise.resolve()
    expect(fixture.dispatch).not.toHaveBeenCalled()
  })

  it('reserves, verifies, rolls back, commits, filters, and refuses legacy claims for runtime task notifications', () => {
    const exact = enqueueRuntimeTaskNotification({
      ...SCOPE, priority: 'next', kind: 'background_command_completed', origin: 'agent',
      autoResumeEligible: true, data: { runtimeAuthorityGeneration: 3 },
    })
    const other = enqueueRuntimeTaskNotification({ ...SCOPE, priority: 'now', kind: 'runtime_state_changed' })
    const input = {
      ...SCOPE, hasCanonicalUserTurn: false, continuation: false, coreRequired: true,
      runtimeAuthorityGeneration: 3,
      runtimeTaskContinuation: { notificationId: exact.id, workspacePath: SCOPE.workspacePath },
      selectLegacyWriterForProductMutation: vi.fn(() => 'core_route_unsupported' as const),
    }
    expect(prepareChatDispatchRuntimeTaskNotification({ ...input, runtimeAuthorityGeneration: 4 })).toEqual({ status: 'claim_rejected' })
    const prepared = prepareChatDispatchRuntimeTaskNotification(input)
    if (prepared.status !== 'ready') throw new Error('Expected Core continuation')
    acquireChatDispatchRuntimeTaskNotificationContext(prepared.coreReservationInput)!.acceptFirstAnswerSample()
    expect(listRuntimeTaskNotifications(SCOPE)).toEqual([other])
    expect(input.selectLegacyWriterForProductMutation).not.toHaveBeenCalled()

    resetRuntimeTaskNotificationsForTests()
    const queued = enqueueRuntimeTaskNotification({ ...SCOPE, priority: 'now', kind: 'background_command_completed', message: 'Host-only output' })
    const lease = acquireChatDispatchRuntimeTaskNotificationContext(SCOPE)!
    expect(JSON.stringify(lease.context)).not.toContain('Host-only output')
    lease.verifyBeforeAnswerSample()
    expect(listRuntimeTaskNotifications(SCOPE)).toEqual([queued])
    lease.rollback()
    expect(listRuntimeTaskNotifications(SCOPE)).toEqual([queued])
    const retried = acquireChatDispatchRuntimeTaskNotificationContext(SCOPE)!
    retried.verifyBeforeAnswerSample()
    retried.commitFirstAnswerSample()
    expect(listRuntimeTaskNotifications(SCOPE)).toEqual([])

    const legacyItem = enqueueRuntimeTaskNotification({ ...SCOPE, priority: 'next', kind: 'background_command_failed', message: 'legacy prompt detail' })
    expect(prepareChatDispatchRuntimeTaskNotification({
      ...SCOPE,
      runtimeTaskNotificationClaim: { notificationId: legacyItem.id, ...SCOPE },
      hasCanonicalUserTurn: false,
      continuation: false,
      coreRequired: true,
      selectLegacyWriterForProductMutation: () => 'core_route_unsupported',
    })).toEqual({ status: 'core_route_unsupported' })
    const legacyPrepared = prepareChatDispatchRuntimeTaskNotification({
      ...SCOPE, hasCanonicalUserTurn: true, continuation: false, coreRequired: false,
      selectLegacyWriterForProductMutation: () => 'selected',
    })
    expect(legacyPrepared.status === 'ready' && legacyPrepared.legacyPrompt).toContain('legacy prompt detail')
    expect(listRuntimeTaskNotifications(SCOPE)).toEqual([])

    const archived = enqueueRuntimeTaskNotification({ ...SCOPE, priority: 'next', kind: 'background_command_completed', data: { sourceTurnId: 'archived-turn' } })
    const active = enqueueRuntimeTaskNotification({ ...SCOPE, priority: 'next', kind: 'background_command_completed', data: { sourceTurnId: 'active-turn' } })
    const filtered = prepareChatDispatchRuntimeTaskNotification({
      ...SCOPE, hasCanonicalUserTurn: true, continuation: false, coreRequired: true,
      isNotificationSourceReachable: (item) => item.data?.sourceTurnId === 'active-turn',
      selectLegacyWriterForProductMutation: () => 'core_route_unsupported',
    })
    if (filtered.status !== 'ready') throw new Error('expected ready reservation')
    const filteredLease = acquireChatDispatchRuntimeTaskNotificationContext(filtered.coreReservationInput)!
    filteredLease.verifyBeforeAnswerSample()
    filteredLease.commitFirstAnswerSample()
    expect(listRuntimeTaskNotifications(SCOPE)).toEqual([archived])
    expect(listRuntimeTaskNotifications(SCOPE)).not.toContainEqual(active)
    const own = enqueueRuntimeTaskNotification({ ...SCOPE, priority: 'next', kind: 'background_command_completed', data: { sourceTurnId: 'prior', runtimeAuthorityGeneration: 3 } })
    const revoked = enqueueRuntimeTaskNotification({ ...SCOPE, priority: 'next', kind: 'background_command_completed', data: { sourceTurnId: 'prior', runtimeAuthorityGeneration: 2 } })
    const unrelated = enqueueRuntimeTaskNotification({ ...SCOPE, priority: 'next', kind: 'background_command_completed', data: { sourceTurnId: 'other' } })
    const goal = prepareChatDispatchRuntimeTaskNotification({
      ...SCOPE, hasCanonicalUserTurn: false, continuation: true, coreRequired: true,
      goalSources: new Set(['prior', 'archived-turn']), runtimeAuthorityGeneration: 3,
      isNotificationSourceReachable: item => item.data?.sourceTurnId !== 'archived-turn',
      selectLegacyWriterForProductMutation: () => 'core_route_unsupported',
    })
    if (goal.status !== 'ready') throw new Error('expected goal reservation')
    acquireChatDispatchRuntimeTaskNotificationContext(goal.coreReservationInput)!.rollback()
    expect(listRuntimeTaskNotifications(SCOPE)).toContainEqual(own)
    acquireChatDispatchRuntimeTaskNotificationContext(goal.coreReservationInput)!.commitFirstAnswerSample()
    expect(listRuntimeTaskNotifications(SCOPE)).toEqual([archived, revoked, unrelated])
    expect(acquireChatDispatchRuntimeTaskNotificationContext(goal.coreReservationInput)).toBeUndefined()
  })
})
