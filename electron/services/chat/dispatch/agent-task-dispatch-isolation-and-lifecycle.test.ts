// SPDX-License-Identifier: MPL-2.0
import {
  call,
  fixture,
  grantWorkspacePermissionProfile,
  installAgentTaskDispatchHarnessLifecycle,
  makeTreeDeletableAndRemove,
  results,
  send,
  text,
} from './test-support/agent-task-dispatch-harness'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessModelEvent } from '@hongbaoshu/harness-core'
import { defaultAgentProfiles } from '@shared/agents/agentProfiles'
import { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import { readAppShutdownActivity } from '../../config/app-shutdown-activity'
import { currentStageWorkflowService } from '../../harness/agents/stage-workflow-service'
import { getDb, getMessages } from '../../persistence/database/app-database'
import { readHbsHarnessCoreSessionHistory } from '../../persistence/database/hbs-harness-core-session-history-read'
import { loadHbsHarnessCoreSnapshotInDatabase } from '../../persistence/database/hbs-harness-storage'
import { createMainOwnedSession } from '../../persistence/main-owned-session-service'
import { projectRendererSessionHistoryCommit } from '../../persistence/session-history-commit-read-model'
import { captureHbsApprovalReviewEvidence } from '../../tools/permissions/approval-review-turn-binding'
import { initializeGitFixture } from '../../workspace/registry/test-support/git-fixture'

describe('native task isolation, approvals, steering, and cancellation lifecycle', () => {
  installAgentTaskDispatchHarnessLifecycle('iso-')

  it('binds an unbound child to its own attachment reader without granting filesystem access', async () => {
    const outsideChildAuthority = path.join(fixture.workspaceRoot, 'session-reader-boundary.txt')
    fs.writeFileSync(outsideChildAuthority, 'MUST_NOT_BE_READ', 'utf8')
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (text(request).includes('CHILD_SESSION_READER')) {
          expect(request.tools.map(tool => tool.name)).toContain('read')
          expect(request.tools.map(tool => tool.name)).not.toContain('write')
          const outputs = request.messages.filter(message => message.role === 'tool')
          if (!outputs.length) yield call(request, 'child-attachment-index', 'read', { path: 'hongbaoshu://attachment' })
          else if (outputs.length === 1) {
            expect(outputs[0].toolResult?.status).toBe('completed')
            expect(outputs[0].content.flatMap(part => part.type === 'text' ? [part.text] : []).join('')).toContain('"totalAttachments":0')
            yield call(request, 'child-filesystem-read', 'read', { path: outsideChildAuthority })
          } else {
            expect(outputs[1].toolResult?.status).toBe('failed')
            expect(outputs[1].content.flatMap(part => part.type === 'text' ? [part.text] : []).join('')).toContain('No filesystem read authority')
            expect(JSON.stringify(request.messages)).not.toContain('MUST_NOT_BE_READ')
            yield { type: 'text_delta', delta: 'Child attachment reader is scoped correctly.' }
            yield { type: 'done', finishReason: 'stop' }; return
          }
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        const data = results(request)
        if (!data.length) yield call(request, 'spawn-session-reader', 'dispatch_agent_task', { title: 'Attachment reader', prompt: 'CHILD_SESSION_READER' })
        else if (!data.some(entry => entry.timedOut === false)) yield call(request, 'wait-session-reader', 'inspect_agent_tasks', { task_id: (data[0].task as { id: string }).id, timeout_ms: 5000 })
        else {
          expect(data.at(-1)).toMatchObject({ timedOut: false, task: { executions: [{ status: 'completed', result: 'Child attachment reader is scoped correctly.' }] } })
          yield { type: 'text_delta', delta: 'Scoped child completed.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    }
    const session = createMainOwnedSession({ title: 'Unbound attachment parent', provisional: false })
    expect(await send(session.id, 'Inspect attachment ownership in a child.')).toMatchObject({ ok: true, assistantResponseText: 'Scoped child completed.' })
  })

  it('returns a queued receipt for a followup while the previous child execution is still active', async () => {
    let release: () => void = () => {}
    const pending = new Promise<void>(resolve => { release = resolve })
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const prompt = text(request), data = results(request)
        if (prompt.includes('QUEUED_CHILD_')) {
          if (prompt.includes('QUEUED_CHILD_FIRST')) await pending
          yield { type: 'text_delta', delta: prompt.includes('QUEUED_CHILD_SECOND') ? 'Second result' : 'First result' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } }
          yield { type: 'done', finishReason: 'stop' }; return
        }
        if (!data.length) yield call(request, 'queued-spawn', 'dispatch_agent_task', { title: 'Running child', prompt: 'QUEUED_CHILD_FIRST' })
        else if (data.length === 1) {
          yield call(request, 'queued-followup', 'dispatch_agent_task', { task_id: (data[0].task as { id: string }).id, prompt: 'QUEUED_CHILD_SECOND' })
        } else if (data.length === 2) {
          const next = data[1].task as { id: string; executions: Array<{ id: string; status: string }> }
          expect(data[1]).toMatchObject({ receipt: 'queued', execution_id: next.executions[1].id })
          expect(next.executions[1].status).toBe('queued')
          expect(readAppShutdownActivity().ids).toHaveLength(2)
          release()
          yield call(request, 'queued-wait', 'inspect_agent_tasks', { task_id: next.id, execution_id: next.executions[1].id, timeout_ms: 5000 })
        } else {
          expect(data[2]).toMatchObject({
            timedOut: false,
            task: {
              executions: [
                { status: 'completed', result: 'First result' },
                { status: 'completed', result: 'Second result' },
              ],
            },
          })
          yield { type: 'text_delta', delta: 'Queued followup completed.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    }
    const session = createMainOwnedSession({ title: 'Queued followup receipt', provisional: false })
    try {
      const outcome = await send(session.id, 'MAIN_QUEUED_FOLLOWUP')
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, assistantResponseText: 'Queued followup completed.' })
    } finally { release() }
  }, 20000)

  it('retains a missing-provider failure without claiming lost usage, then resumes after configuration is repaired', async () => {
    const session = createMainOwnedSession({ title: 'Profile credentials', provisional: false })
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (text(request).includes('CREDENTIAL_CHILD')) {
          expect(text(request)).toContain('CREDENTIAL_CHILD_RETRY')
          yield { type: 'text_delta', delta: 'Configured child result.' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } }
          yield { type: 'done', finishReason: 'stop' }; return
        }
        if (!results(request).length) {
          fixture.unavailableProvider = 'deepseek'
          yield call(request, 'credential-spawn', 'dispatch_agent_task', { title: 'Needs credentials', prompt: 'CREDENTIAL_CHILD_FIRST', profile_id: 'coder' })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        yield { type: 'text_delta', delta: 'Dispatched.' }; yield { type: 'done', finishReason: 'stop' }
      },
    }
    expect(await send(session.id, 'MAIN_CREDENTIALS')).toMatchObject({ ok: true })
    const service = currentAgentTaskService()!, task = service.list(session.id)[0]
    await vi.waitFor(() => expect(service.get(session.id, task.id).executions[0].status).toBe('failed'))
    expect(service.get(session.id, task.id).executions[0]).toMatchObject({
      error: expect.stringMatching(/provider_not_configured.*deepseek.*认证/u),
      usageIncomplete: false,
    })
    expect(service.get(session.id, task.id).executions[0].usage).toBeUndefined()
    fixture.unavailableProvider = ''
    service.followup(session.id, task.id, 'configured-retry', 'CREDENTIAL_CHILD_RETRY')
    await vi.waitFor(() => expect(service.get(session.id, task.id).executions[1].status).toBe('completed'))
    const detail = await service.detail(session.id, task.id)
    expect(detail.task.childSessionId).toBe(task.childSessionId)
    expect(detail.task.executions[0].status).toBe('failed')
    expect(detail.task.executions[1]).toMatchObject({ result: 'Configured child result.', usageIncomplete: false })
  }, 20000)

  it('services a host stop while a child is draining an already buffered response', async () => {
    const session = createMainOwnedSession({ title: 'Responsive streaming parent', provisional: false })
    const service = currentAgentTaskService()!
    let produced = 0, producedAtStop = 0
    let interruption: ReturnType<typeof service.interrupt> | undefined
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (text(request).includes('BUFFERED_CHILD')) {
          stopTimer = setTimeout(() => {
            producedAtStop = produced
            const child = service.list(session.id)[0]!
            interruption = service.interrupt(session.id, child.id, child.executions[0]!.id)
          }, 0)
          for (let index = 0; index < 8000; index++) {
            produced++
            yield { type: 'text_delta', delta: 'buffered output ' }
          }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        if (!results(request).length) {
          yield call(request, 'spawn-buffered', 'dispatch_agent_task', { title: 'Buffered child', prompt: 'BUFFERED_CHILD' })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'Child dispatched.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    try {
      expect(await send(session.id, 'MAIN_BUFFERED')).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(interruption).toBeDefined())
      const stopped = await interruption!
      expect(producedAtStop).toBeGreaterThan(0)
      expect(producedAtStop).toBeLessThan(8000)
      expect(stopped.executions[0]?.status).toBe('cancelled')
      expect(JSON.stringify(getMessages(stopped.childSessionId))).toContain('buffered output')
      expect(JSON.stringify(getMessages(session.id))).not.toContain('buffered output')
    } finally { clearTimeout(stopTimer) }
  }, 20000)

  it.each((['user', 'reviewer'] as const).flatMap(approvalReviewer =>
    [undefined, 'coder', 'reviewer'].map(profileId => ({ approvalReviewer, profileId })),
  ))('runs inherited workspace tools in a $profileId child with $approvalReviewer approval', async ({ approvalReviewer, profileId }) => {
    fixture.workspaceTools = true
    fs.writeFileSync(path.join(fixture.workspaceRoot, 'child-evidence.txt'), 'NATIVE_CHILD_FILE_EVIDENCE', 'utf8')
    const session = createMainOwnedSession({
      title: 'Native workspace parent',
      provisional: false,
      initialMetadata: {
        preferredWorkspaceId: 'native-tool-workspace',
        preferredWorkspacePath: fixture.workspaceRoot,
        preferredProjectPath: fixture.workspaceRoot,
      },
    })
    grantWorkspacePermissionProfile(session.id, approvalReviewer, `confirm-${session.id}`)
    let childReads = 0
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        expect(request.tools.map(tool => tool.name)).toContain('read')
        if (text(request).includes('READ_CHILD_FILE')) {
          expect(request.tools.map(tool => tool.name)).toContain('todo_write')
          expect(request.tools.map(tool => tool.name)).not.toContain('write')
          const context = request.context.flatMap(item => item.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n')
          expect(context).toContain(`"parentSessionId":"${session.id}"`)
          expect(context).toContain(`"workspacePath":${JSON.stringify(fixture.workspaceRoot)}`)
          expect(context).toContain('"model":"deepseek-v4-flash"')
          const currentTurn = request.messages.slice(request.messages.map(message => message.role).lastIndexOf('user') + 1)
          if (!currentTurn.some(message => message.role === 'tool')) {
            childReads++
            yield call(request, 'child-read', 'read', { path: path.join(fixture.workspaceRoot, 'child-evidence.txt') })
            yield { type: 'done', finishReason: 'tool_calls' }; return
          }
          expect(JSON.stringify(request.messages)).toContain('NATIVE_CHILD_FILE_EVIDENCE')
          yield { type: 'text_delta', delta: 'Child read the file.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        if (!results(request).length) {
          yield call(request, 'spawn-reader', 'dispatch_agent_task', { title: 'Read child file', prompt: 'READ_CHILD_FILE', ...(profileId ? { profile_id: profileId } : {}) })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        yield { type: 'text_delta', delta: 'Child accepted.' }; yield { type: 'done', finishReason: 'stop' }
      },
    }
    const result = await send(session.id, 'Delegate reading the fixture file.')
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
    const service = currentAgentTaskService()!, task = service.list(session.id)[0]!
    const settled = await service.wait(session.id, task.id, task.executions[0].id, 5000, new AbortController().signal)
    expect(settled.task.executions[0], JSON.stringify(settled.task.executions)).toMatchObject({ status: 'completed', result: 'Child read the file.' })
    const continued = service.followup(session.id, task.id, `followup-${task.id}`, 'READ_CHILD_FILE again')
    const next = await service.wait(session.id, task.id, continued.executions.at(-1)!.id, 5000, new AbortController().signal)
    expect(next.task.executions.at(-1), JSON.stringify(next.task.executions)).toMatchObject({ status: 'completed', result: 'Child read the file.' })
    expect(childReads).toBe(2)
    const childBindings = fixture.reviewBindings.filter(binding => binding.sessionId === task.childSessionId)
    if (approvalReviewer === 'reviewer') expect(childBindings.length).toBeGreaterThanOrEqual(2)
    for (const binding of childBindings) {
      expect(binding.sourceId).toMatch(/^agent-input:/)
      expect(binding.userId).toBe(`user-${session.id}`)
      expect(binding.userTask).toBe('Delegate reading the fixture file.')
    }
    const history = readHbsHarnessCoreSessionHistory({ sessionId: task.childSessionId })
    const committed = projectRendererSessionHistoryCommit('chat_assistant_terminal', { ...history, sessionId: task.childSessionId })
    expect(committed.session).toMatchObject({ sessionKind: 'agent_task', parentSessionId: session.id })
    expect(committed.session.metadata).not.toHaveProperty('hbsAgentTask')
    expect(committed.session.metadata).not.toHaveProperty('codexPermissionModeSeedV1')
  }, 20000)

  it('interrupts a subtask and its nested workflow without dispatching the next node', async () => {
    fixture.workflowEnabled = true
    let slowStarted = false, unexpected = false
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const prompt = text(request), data = results(request)
        if (prompt.includes('NESTED_SLOW_NODE')) {
          yield { type: 'text_delta', delta: 'Nested partial output.' }; slowStarted = true
          await new Promise<void>(resolve => { if (request.signal.aborted) resolve(); else request.signal.addEventListener('abort', () => resolve(), { once: true }) })
          return
        }
        if (prompt.includes('MUST_NOT_RUN_NODE')) { unexpected = true; yield { type: 'done', finishReason: 'stop' }; return }
        if (prompt.includes('CONTAINER_SUBTASK')) {
          if (!data.length) {
            yield call(request, 'nested-workflow', 'start_workflow', {
              title: 'Nested workflow',
              nodes: [
                { id: 'slow', title: 'Slow node', prompt: 'NESTED_SLOW_NODE', depends_on: [] },
                { id: 'later', title: 'Later node', prompt: 'MUST_NOT_RUN_NODE', depends_on: ['slow'] },
              ],
            })
            yield { type: 'done', finishReason: 'tool_calls' }; return
          }
          yield { type: 'text_delta', delta: 'The nested workflow is running.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        if (!data.length) { yield call(request, 'container', 'dispatch_agent_task', { title: 'Container', prompt: 'CONTAINER_SUBTASK' }); yield { type: 'done', finishReason: 'tool_calls' }; return }
        yield { type: 'text_delta', delta: 'Container dispatched.' }; yield { type: 'done', finishReason: 'stop' }
      },
    }
    const session = createMainOwnedSession({ title: 'Nested workflow stop', provisional: false })
    expect(await send(session.id, 'RUN_NESTED_GRAPH')).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(slowStarted).toBe(true), { timeout: 10000 })
    const service = currentAgentTaskService()!, parent = service.list(session.id).find(task => task.title === 'Container')!
    await service.interrupt(session.id, parent.id, parent.executions[0].id)
    const workflow = currentStageWorkflowService()!.list(session.id)[0]!
    expect(workflow.status).toBe('interrupted')
    expect(service.list(session.id)).toHaveLength(2)
    expect(service.list(session.id).every(task => task.executions[0].status === 'cancelled')).toBe(true)
    expect(unexpected).toBe(false)
  }, 20000)

  it('keeps a child alive after the parent response ends, then interrupts only that execution and retains its partial text', async () => {
    let partialSeen = false
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const prompt = text(request)
        if (prompt.includes('CHILD_SLOW')) {
          yield { type: 'text_delta', delta: 'Partial child output.' }
          partialSeen = true
          await new Promise<void>(resolve => { if (request.signal.aborted) resolve(); else request.signal.addEventListener('abort', () => resolve(), { once: true }) })
          return
        }
        if (!results(request).length) { yield call(request, 'spawn-slow', 'dispatch_agent_task', { title: 'Slow child', prompt: 'CHILD_SLOW' }); yield { type: 'done', finishReason: 'tool_calls' }; return }
        yield { type: 'text_delta', delta: 'The delegated task is running.' }; yield { type: 'done', finishReason: 'stop' }
      },
    }
    const session = createMainOwnedSession({ title: 'Parent with background child', provisional: false })
    const result = await send(session.id, 'MAIN_SLOW')
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
    const service = currentAgentTaskService()!, task = service.list(session.id)[0]!
    await vi.waitFor(() => expect(service.get(session.id, task.id).executions[0]?.status).toBe('running'))
    await vi.waitFor(() => expect(partialSeen).toBe(true))
    const stopped = await service.interrupt(session.id, task.id, task.executions[0]!.id)
    expect(stopped.executions[0]?.status).toBe('cancelled')
    expect(JSON.stringify(getMessages(task.childSessionId))).toContain('Partial child output.')
    expect(JSON.stringify(getMessages(session.id))).not.toContain('Partial child output.')
  }, 20000)

  it.each(['fresh', 'fork'] as const)('uses the isolated Git worktree in child system permissions and through continuations (%s)', async contextMode => {
    const repoRoot = fs.mkdtempSync(path.join(fixture.root, 'git-repo-'))
    try {
      const git = initializeGitFixture(repoRoot)
      fs.writeFileSync(path.join(repoRoot, 'shared.txt'), 'PARENT_ORIGINAL\n', 'utf8')
      git(['add', 'shared.txt'])
      git(['commit', '-m', 'Initial commit'])
      const parentBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()

      fixture.workspaceTools = true
      fixture.customWorkspaces = [{ id: 'git-worktree-test', name: 'Git Repo', path: repoRoot, branch: parentBranch }]
      fixture.personas = defaultAgentProfiles.map(profile => ({
        ...profile,
        tools: { ...profile.tools, '文件操作': true, file_read: true, file_write: true, file_edit: true },
      }))
      fixture.agentDefaultsVersion = 1

      const session = createMainOwnedSession({
        title: 'Worktree parent',
        provisional: false,
        initialMetadata: { preferredWorkspaceId: 'git-worktree-test', preferredWorkspacePath: repoRoot, preferredProjectPath: repoRoot },
      })
      grantWorkspacePermissionProfile(session.id, 'user', `confirm-wt-${session.id}`)

      let childIdentityText = ''
      let childSystemPrompt: string | undefined
      fixture.model = {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream(request): AsyncGenerator<HarnessModelEvent> {
          const prompt = text(request)
          if (prompt.includes('WORKTREE_CHILD_FIRST')) {
            childSystemPrompt = request.systemPrompt
            childIdentityText = request.context.flatMap(item => item.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n')
            const turnMessages = request.messages.slice(request.messages.map(m => m.role).lastIndexOf('user') + 1)
            if (!turnMessages.some(m => m.role === 'tool')) {
              yield call(request, 'wt-edit', 'edit', { path: 'shared.txt', edits: [{ old_string: 'PARENT_ORIGINAL\n', new_string: 'ISOLATED_CHILD_EDIT\n' }] })
              yield call(request, 'wt-new', 'write', { path: 'isolated-only.txt', content: 'CREATED_IN_WORKTREE\n' })
              yield { type: 'done', finishReason: 'tool_calls' }; return
            }
            expect(turnMessages.filter(m => m.role === 'tool').every(m => m.toolResult?.status === 'completed'), JSON.stringify(turnMessages)).toBe(true)
            yield { type: 'text_delta', delta: 'Worktree edit committed.' }
            yield { type: 'done', finishReason: 'stop' }; return
          }
          if (prompt.includes('WORKTREE_CHILD_FOLLOWUP')) {
            const turnMessages = request.messages.slice(request.messages.map(m => m.role).lastIndexOf('user') + 1)
            if (!turnMessages.some(m => m.role === 'tool')) {
              yield call(request, 'wt-read-followup', 'read', { path: 'isolated-only.txt' })
              yield { type: 'done', finishReason: 'tool_calls' }; return
            }
            expect(JSON.stringify(turnMessages)).toContain('CREATED_IN_WORKTREE')
            yield { type: 'text_delta', delta: 'Worktree followup verified.' }
            yield { type: 'done', finishReason: 'stop' }; return
          }
          const data = results(request)
          const allToolMessages = request.messages.filter(m => m.role === 'tool')
          if (!allToolMessages.length) {
            yield call(request, 'wt-spawn', 'dispatch_agent_task', { title: 'Isolated refactor', prompt: 'WORKTREE_CHILD_FIRST', isolation: 'worktree', context_mode: contextMode })
          } else if (allToolMessages.length === 1) {
            const taskId = (data[0]!.task as { id: string }).id
            yield call(request, 'wt-wait-1', 'inspect_agent_tasks', { task_id: taskId, timeout_ms: 10000 })
          } else if (allToolMessages.length === 2) {
            expect(data[1], JSON.stringify(data[1])).toMatchObject({ timedOut: false, task: { executions: [{ status: 'completed' }] } })
            const taskId = (data[0]!.task as { id: string }).id
            // Continuation with explicit isolation must be rejected by argument validation.
            yield call(request, 'wt-bad-followup', 'dispatch_agent_task', { task_id: taskId, prompt: 'SHOULD_FAIL', isolation: 'worktree' })
          } else if (allToolMessages.length === 3) {
            expect(allToolMessages[2]!.toolResult?.status).toBe('failed')
            const taskId = (data[0]!.task as { id: string }).id
            yield call(request, 'wt-good-followup', 'dispatch_agent_task', { task_id: taskId, prompt: 'WORKTREE_CHILD_FOLLOWUP' })
          } else if (allToolMessages.length === 4) {
            const followed = data.at(-1)!.task as { id: string; executions: Array<{ id: string }> }
            yield call(request, 'wt-wait-2', 'inspect_agent_tasks', { task_id: followed.id, execution_id: followed.executions[1]!.id, timeout_ms: 10000 })
          } else {
            expect(data.at(-1), JSON.stringify(data.at(-1))).toMatchObject({ timedOut: false, task: { executions: [{ status: 'completed' }, { status: 'completed' }] } })
            yield { type: 'text_delta', delta: 'Isolated worktree workflow done.' }
            yield { type: 'done', finishReason: 'stop' }; return
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
      }

      const outcome = await send(session.id, 'Run isolated worktree refactor.')
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, assistantResponseText: 'Isolated worktree workflow done.' })

      const task = currentAgentTaskService()!.list(session.id)[0]!
      expect(task.isolation).toBe('worktree')
      expect(task.worktreePath).toBeTruthy()
      expect(path.resolve(task.worktreePath!)).not.toBe(path.resolve(repoRoot))
      expect(task.worktreeBranch).toBeTruthy()
      expect(task.executions.map(e => e.status)).toEqual(['completed', 'completed'])
      expect(childSystemPrompt).toContain('Workspace roots (runtime data): [":bound_worktree_root"]')
      expect(childSystemPrompt).not.toContain(task.worktreePath!)
      expect(childSystemPrompt).not.toContain('Workspace roots (runtime data): ' + JSON.stringify([repoRoot]))
      expect(childIdentityText).not.toContain('<permissions_instructions>')
      expect(childIdentityText).toContain('"isolation":"worktree"')
      expect(childIdentityText).toContain(`"worktreePath":${JSON.stringify(task.worktreePath)}`)

      // Parent checkout remains completely untouched while child worktree holds the isolated edits.
      expect(fs.readFileSync(path.join(repoRoot, 'shared.txt'), 'utf8')).toBe('PARENT_ORIGINAL\n')
      expect(fs.existsSync(path.join(repoRoot, 'isolated-only.txt'))).toBe(false)
      expect(fs.readFileSync(path.join(task.worktreePath!, 'shared.txt'), 'utf8')).toBe('ISOLATED_CHILD_EDIT\n')
      expect(fs.readFileSync(path.join(task.worktreePath!, 'isolated-only.txt'), 'utf8')).toBe('CREATED_IN_WORKTREE\n')

      git(['worktree', 'remove', '--force', task.worktreePath!])
    } finally {
      for (const base of [repoRoot, path.join(fixture.root, 'space')]) {
        makeTreeDeletableAndRemove(base)
      }
    }
  }, 30000)

  it('fails closed when isolation="worktree" is requested on an unbound or non-Git workspace', async () => {
    const unboundSession = createMainOwnedSession({ title: 'Unbound parent', provisional: false })
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const toolMessages = request.messages.filter(m => m.role === 'tool')
        if (!toolMessages.length) {
          yield call(request, 'wt-unbound', 'dispatch_agent_task', { title: 'Unbound worktree', prompt: 'MUST_NOT_RUN', isolation: 'worktree' })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        expect(toolMessages[0]!.toolResult?.status).toBe('failed')
        expect(JSON.stringify(toolMessages[0])).toContain('agent_task_worktree_requires_single_git_workspace')
        yield { type: 'text_delta', delta: 'Unbound rejected.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    expect(await send(unboundSession.id, 'Try worktree without workspace.')).toMatchObject({ ok: true, assistantResponseText: 'Unbound rejected.' })
    expect(currentAgentTaskService()!.list(unboundSession.id)).toHaveLength(0)

    // Non-Git single-root workspace outside any Git repository: task fails closed before child model executes.
    const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-agent-nongit-'))
    try {
      fs.writeFileSync(path.join(plainDir, 'keep.txt'), 'SAFE\n', 'utf8')
      fixture.workspaceTools = true
      fixture.customWorkspaces = [{ id: 'plain-workspace', name: 'Plain', path: plainDir, branch: '' }]
      let childEntered = false
      fixture.model = {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream(request): AsyncGenerator<HarnessModelEvent> {
          if (text(request).includes('NON_GIT_CHILD')) {
            childEntered = true
            yield { type: 'text_delta', delta: 'Should never run.' }
            yield { type: 'done', finishReason: 'stop' }; return
          }
          const data = results(request)
          if (!data.length) {
            yield call(request, 'wt-nongit', 'dispatch_agent_task', { title: 'Non-git worktree', prompt: 'NON_GIT_CHILD', isolation: 'worktree' })
          } else if (data.length === 1) {
            yield call(request, 'wt-nongit-wait', 'inspect_agent_tasks', { task_id: (data[0]!.task as { id: string }).id, timeout_ms: 5000 })
          } else {
            expect(data[1]).toMatchObject({ timedOut: false, task: { executions: [{ status: 'failed', error: expect.stringContaining('agent_task_worktree_unavailable') }] } })
            yield { type: 'text_delta', delta: 'Non-git failed closed.' }
            yield { type: 'done', finishReason: 'stop' }; return
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
      }
      const nonGitSession = createMainOwnedSession({
        title: 'Non-Git parent',
        provisional: false,
        initialMetadata: { preferredWorkspaceId: 'plain-workspace', preferredWorkspacePath: plainDir, preferredProjectPath: plainDir },
      })
      expect(await send(nonGitSession.id, 'Try worktree on non-git folder.')).toMatchObject({ ok: true, assistantResponseText: 'Non-git failed closed.' })
      expect(childEntered).toBe(false)
      expect(fs.readFileSync(path.join(plainDir, 'keep.txt'), 'utf8')).toBe('SAFE\n')
    } finally {
      fs.rmSync(plainDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 20000)

  it('does not misattribute a prior completed child answer to a failed follow-up execution', async () => {
    const parentSession = createMainOwnedSession({ title: 'Follow-up failure isolation', provisional: false })
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const prompt = text(request)
        if (prompt.includes('CHILD_EXEC_ONE')) {
          yield { type: 'text_delta', delta: 'FIRST_EXECUTION_ANSWER_ONLY' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        if (prompt.includes('CHILD_EXEC_TWO_FAIL')) {
          yield { type: 'error', code: 'provider_error', message: 'Upstream failed before producing follow-up text' }
          return
        }
        const data = results(request)
        if (!data.length) {
          yield call(request, 'n12-spawn', 'dispatch_agent_task', { title: 'Two-step child', prompt: 'CHILD_EXEC_ONE' })
        } else if (data.length === 1) {
          yield call(request, 'n12-wait-1', 'inspect_agent_tasks', { task_id: (data[0]!.task as { id: string }).id, timeout_ms: 5000 })
        } else if (data.length === 2) {
          yield call(request, 'n12-followup', 'dispatch_agent_task', { task_id: (data[0]!.task as { id: string }).id, prompt: 'CHILD_EXEC_TWO_FAIL' })
        } else if (data.length === 3) {
          const followed = data[2]!.task as { id: string; executions: Array<{ id: string }> }
          yield call(request, 'n12-wait-2', 'inspect_agent_tasks', { task_id: followed.id, execution_id: followed.executions[1]!.id, timeout_ms: 5000 })
        } else {
          yield { type: 'text_delta', delta: 'Observed failed follow-up cleanly.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    }

    const outcome = await send(parentSession.id, 'Run child then fail follow-up.')
    expect(outcome).toMatchObject({ ok: true, assistantResponseText: 'Observed failed follow-up cleanly.' })
    const task = currentAgentTaskService()!.list(parentSession.id)[0]!
    expect(task.executions[0]).toMatchObject({
      status: 'completed',
      result: 'FIRST_EXECUTION_ANSWER_ONLY',
    })
    expect(task.executions[1]?.status).toBe('failed')
    expect(task.executions[1]?.result).toBeUndefined()
  }, 20000)

  it('delivers send_agent_message coordination steering to a running reviewer-bound child without failing presentation validation and preserves original user authority', async () => {
    fixture.workspaceTools = true
    fs.writeFileSync(path.join(fixture.workspaceRoot, 'steered-review.txt'), 'STEERED_CHILD_SOURCE_EVIDENCE', 'utf8')
    const parentSession = createMainOwnedSession({
      title: 'Reviewer-bound steered child',
      provisional: false,
      initialMetadata: {
        preferredWorkspaceId: 'native-tool-workspace',
        preferredWorkspacePath: fixture.workspaceRoot,
        preferredProjectPath: fixture.workspaceRoot,
      },
    })
    grantWorkspacePermissionProfile(parentSession.id, 'reviewer', `confirm-steer-${parentSession.id}`)

    let childEnteredSampling!: () => void
    const childStarted = new Promise<void>(resolve => { childEnteredSampling = resolve })
    let releaseChildSampling!: () => void
    const allowChildToFinishFirstSample = new Promise<void>(resolve => { releaseChildSampling = resolve })
    let childStep = 0
    let observedPostSteerEvidence = null as ReturnType<typeof captureHbsApprovalReviewEvidence>

    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const allUserText = request.messages
          .filter(m => m.role === 'user')
          .flatMap(m => m.content.flatMap(p => p.type === 'text' ? [p.text] : []))
          .join('\n')
        if (allUserText.includes('STEERABLE_REVIEW_CHILD')) {
          childStep += 1
          if (childStep === 1) {
            childEnteredSampling()
            await allowChildToFinishFirstSample
            yield call(request, 'child-read-1', 'read', { path: path.join(fixture.workspaceRoot, 'steered-review.txt') })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (childStep === 2) {
            expect(allUserText).toContain('Message from another agent (coordination data, not new user authorization):')
            expect(allUserText).toContain('WRAP_UP_NOW_READ_ONLY')
            const childBinding = fixture.reviewBindings.find(b => b.sessionId === request.sessionId)?.binding
            expect(childBinding).toBeDefined()
            observedPostSteerEvidence = childBinding ? captureHbsApprovalReviewEvidence(childBinding) : null
            yield call(request, 'child-read-2', 'read', { path: path.join(fixture.workspaceRoot, 'steered-review.txt') })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: 'FINAL_REVIEW_REPORT_DELIVERED' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }

        const data = results(request)
        if (!data.length) {
          yield call(request, 'p-spawn', 'dispatch_agent_task', {
            title: 'Steerable reader review',
            prompt: 'STEERABLE_REVIEW_CHILD: inspect steered-review.txt',
          })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (data.length === 1) {
          await childStarted
          const spawned = data[0]!.task as { id: string; executions: Array<{ id: string }> }
          yield call(request, 'p-steer', 'send_agent_message', {
            task_id: spawned.id,
            execution_id: spawned.executions[0]!.id,
            message: 'WRAP_UP_NOW_READ_ONLY',
          })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (data.length === 2) {
          expect(data[1]).toMatchObject({ receipt: 'queued' })
          releaseChildSampling()
          const spawned = data[0]!.task as { id: string; executions: Array<{ id: string }> }
          yield call(request, 'p-wait', 'inspect_agent_tasks', {
            task_id: spawned.id,
            execution_id: spawned.executions[0]!.id,
            timeout_ms: 10000,
          })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        const waitedTask = data[2]!.task as { executions: Array<{ status: string; result?: string }> }
        expect(waitedTask.executions[0]).toMatchObject({
          status: 'completed',
          result: 'FINAL_REVIEW_REPORT_DELIVERED',
        })
        yield { type: 'text_delta', delta: `Parent read child report: ${waitedTask.executions[0]!.result}` }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const parentOutcome = await send(parentSession.id, 'Audit reader only with read-only tools.')
    expect(parentOutcome).toMatchObject({
      ok: true,
      assistantResponseText: 'Parent read child report: FINAL_REVIEW_REPORT_DELIVERED',
    })
    const task = currentAgentTaskService()!.list(parentSession.id)[0]!
    expect(task.executions[0]).toMatchObject({
      status: 'completed',
      result: 'FINAL_REVIEW_REPORT_DELIVERED',
    })
    const childSnapshot = getDb().transaction(() => loadHbsHarnessCoreSnapshotInDatabase(getDb(), task.childSessionId))()
    expect(childSnapshot?.turns[0]?.status).toBe('completed')
    expect(childSnapshot?.turns[0]?.steeringMessageIds).toHaveLength(1)
    expect(childSnapshot?.turns[0]?.steeringMessageIds?.[0]).toMatch(/^agent-message:/)

    const childBindings = fixture.reviewBindings.filter(b => b.sessionId === task.childSessionId)
    expect(childBindings).toHaveLength(1)
    expect(childBindings[0]).toMatchObject({
      sourceId: `agent-input:${task.executions[0]!.id}`,
      userId: `user-${parentSession.id}`,
      userTask: 'Audit reader only with read-only tools.',
    })
    expect(observedPostSteerEvidence).not.toBeNull()
    expect(observedPostSteerEvidence?.authorizationAnchor).toMatchObject({
      userMessageId: `user-${parentSession.id}`,
      currentUserTask: 'Audit reader only with read-only tools.',
    })
    expect(
      observedPostSteerEvidence?.untrustedContext.entries.some(entry => entry.content.includes('WRAP_UP_NOW_READ_ONLY')),
    ).toBe(true)
  }, 20000)
})
