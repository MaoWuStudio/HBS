// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { registerRuntimePreview, type HbsRuntimeCommand } from '@hongbaoshu/frontend-api/plugin'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import {
  buildCommandExecutionTypedRunnerResultProjection,
  buildNativeWindowsSandboxDisplayLabels,
} from '@shared/commands/commandExecutionStatusProjection'
import { parseCommand, parsePresentation, readRuntimeFrame } from '@shared/gen-ui/runtimePreview'
import { getRuntimeCapabilityChainItems } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { createRuntimePort, observeInspectableSessions, queryRuntime } from '../runtime-preview/runtimeRegistry'
import { buildRuntimeTaskActiveCardProjection } from './runtimeTaskActiveCardProjection'
import {
  applyProviderRuntimeTaskCenterOutputResponse,
  beginProviderRuntimeTaskCenterOutputRequest,
  createRuntimeTaskCenterOutputScope,
  initializeLegacyRuntimeTaskCenterOutput,
  initializeProviderRuntimeTaskCenterOutput,
  type RuntimeTaskCenterOutputEntry,
} from './runtimeTaskCenterOutputState'
import {
  buildRuntimeTaskCenterProjection,
  projectProviderNeutralLifecycleFromTaskCenter,
} from './runtimeTaskCenterProjection'
import {
  shouldShowRuntimeTaskNotificationInChat,
  type RuntimeTaskNotification,
} from './runtimeTaskNotifications'
import {
  readRuntimeCommandTaskTraceSummary,
  summarizeRuntimeCapabilityOutput,
} from './runtimeTraceRecorder'

describe('runtime task active status projection', () => {
  it('counts only live tasks and disappears after their terminal updates', () => {
    const runningTasks = buildRuntimeTaskCenterProjection({
      providerNeutralTasks: [{
        taskId: 'cmd-fast',
        status: 'running',
        description: 'Run checks',
        createdAt: '2026-08-09T00:00:00.000Z',
        updatedAt: '2026-08-09T00:00:00.000Z',
      }],
    })
    expect(buildRuntimeTaskActiveCardProjection({
      tasks: runningTasks,
      hasInFlightAssistantActivity: false,
      nowMs: Date.parse('2026-08-09T00:00:01.000Z'),
    })).toMatchObject({
      activeCount: 1,
      phase: 'running',
    })

    const completedTasks = buildRuntimeTaskCenterProjection({
      providerNeutralTasks: [{
        taskId: 'cmd-fast',
        status: 'completed',
        description: 'Run checks',
        createdAt: '2026-08-09T00:00:00.000Z',
        updatedAt: '2026-08-09T00:00:01.000Z',
      }],
    })
    expect(buildRuntimeTaskActiveCardProjection({
      tasks: completedTasks,
      hasInFlightAssistantActivity: false,
      nowMs: Date.parse('2026-08-09T00:00:01.000Z'),
    })).toBeNull()
  })

  it('shows background-owned live tasks as waiting when the model is idle', () => {
    const tasks = buildRuntimeTaskCenterProjection({
      providerNeutralTasks: [{
        taskId: 'cmd-background',
        status: 'backgrounded',
        description: 'Watch tests',
        createdAt: '2026-08-09T00:00:00.000Z',
        updatedAt: '2026-08-09T00:00:01.000Z',
      }],
    })
    expect(buildRuntimeTaskActiveCardProjection({
      tasks,
      hasInFlightAssistantActivity: false,
      nowMs: Date.parse('2026-08-09T00:00:02.000Z'),
    })).toMatchObject({
      activeCount: 1,
      phase: 'waiting',
    })
  })
})

describe('runtime task center output state', () => {
  const scope = createRuntimeTaskCenterOutputScope({
    sessionId: 'session-1',
    workspacePath: 'D:/workspace',
    taskKey: 'task-1',
    generation: 1,
  })

  const applyPage = (
    entry: RuntimeTaskCenterOutputEntry,
    content: string,
    hasMore: boolean,
  ): RuntimeTaskCenterOutputEntry => {
    const begin = beginProviderRuntimeTaskCenterOutputRequest(entry)
    expect(begin.status).toBe('started')
    if (begin.status !== 'started') throw new Error('Expected output request to start')

    const result = applyProviderRuntimeTaskCenterOutputResponse(
      begin.entry,
      begin.request,
      { content, nextOffset: begin.request.requestedOffset + 64, hasMore },
    )
    expect(result.status).toBe('applied')
    if (result.status !== 'applied') throw new Error('Expected output page to apply')
    return result.entry
  }

  it('removes terminal control sequences split across provider output pages', () => {
    let entry = initializeProviderRuntimeTaskCenterOutput(scope)
    entry = applyPage(entry, 'plain \u001b[', true)
    entry = applyPage(entry, '31;1mred\u001b]8;;https://example.com\u001b', true)
    entry = applyPage(entry, '\\link\u001b]8;;\u0007 done', false)
    expect(entry.state.content).toBe('plain redlink done')
    expect(entry.state.hasMore).toBe(false)
  })

  it('sanitizes the bounded legacy preview before displaying it', () => {
    const entry = initializeLegacyRuntimeTaskCenterOutput(scope, { content: '\u001b[31mred\u001b[0m' })
    expect(entry.state.content).toBe('red')
  })

  it('takes a Unicode-safe tail without splitting surrogate pairs', () => {
    const entry = initializeLegacyRuntimeTaskCenterOutput(scope, { content: `old-${'😀'.repeat(4)}-tail`, maxChars: 6 })
    expect(entry.state.content).toBe('😀-tail')
    expect(entry.state.truncated).toBe(true)
  })

  it('preserves all accumulated provider output pages beyond 128k chars without dropping earlier pages', () => {
    let entry = initializeProviderRuntimeTaskCenterOutput(scope)
    const firstPage = `early-head-${'x'.repeat(130_000)}`
    const secondPage = `-${'y'.repeat(40_000)}-latest-tail`
    entry = applyPage(entry, firstPage, true)
    entry = applyPage(entry, secondPage, false)
    expect(entry.state.content.startsWith('early-head-')).toBe(true)
    expect(entry.state.content.endsWith('-latest-tail')).toBe(true)
    expect(entry.state.content).toHaveLength(firstPage.length + secondPage.length)
    expect(entry.state.truncated).toBe(false)
    expect(entry.state.settled).toBe(true)
  })

  it('keeps settled=true across subsequent empty background poll cycles', () => {
    const initial = initializeProviderRuntimeTaskCenterOutput(scope)
    expect(initial.state.settled).toBe(false)
    const first = applyPage(initial, '', false)
    expect(first.state.settled).toBe(true)
    const secondPoll = beginProviderRuntimeTaskCenterOutputRequest(first)
    expect(secondPoll.status).toBe('started')
    if (secondPoll.status === 'started') {
      expect(secondPoll.entry.state.loading).toBe(true)
      expect(secondPoll.entry.state.settled).toBe(true)
    }
  })
})

describe('runtime task center Provider-neutral projection', () => {
  it('keeps a foreground-owned task live and exposes only its sanitized description', () => {
    const [task] = buildRuntimeTaskCenterProjection({
      providerNeutralTasks: [{
        taskId: 'cmd_running',
        status: 'running',
        description: '  Build\n\u202ethe workspace  ',
        createdAt: '2026-08-08T01:00:00.000Z',
        updatedAt: '2026-08-08T01:00:00.000Z',
      }],
    })
    expect(task).toMatchObject({
      source: 'provider_neutral_command',
      taskId: 'cmd_running',
      status: 'running',
      authority: 'live',
      section: 'active',
      displayLabel: 'Build the workspace',
      canMoveToBackground: true,
      canCancel: true,
      canReadOutput: true,
    })
    expect(projectProviderNeutralLifecycleFromTaskCenter([task!])).toEqual([])
  })

  it('keeps a background-owned task live without offering a second handoff', () => {
    const [task] = buildRuntimeTaskCenterProjection({
      providerNeutralTasks: [{
        taskId: 'cmd_backgrounded',
        status: 'backgrounded',
        description: 'Watch tests',
        createdAt: '2026-08-08T01:00:00.000Z',
        updatedAt: '2026-08-08T01:00:01.000Z',
      }],
    })
    expect(task).toMatchObject({
      authority: 'live',
      section: 'active',
      displayLabel: 'Watch tests',
      canMoveToBackground: false,
      canCancel: true,
    })
    expect(projectProviderNeutralLifecycleFromTaskCenter([task!])).toEqual([{
      taskId: 'cmd_backgrounded',
      status: 'backgrounded',
      description: 'Watch tests',
      createdAt: '2026-08-08T01:00:00.000Z',
      updatedAt: '2026-08-08T01:00:01.000Z',
    }])
  })

  it('keeps a restored display result separate from execution status and control capabilities', () => {
    const [task] = buildRuntimeTaskCenterProjection({
      providerNeutralTasks: [{
        taskId: 'restored',
        status: 'orphaned_unconfirmed',
        createdAt: '2026-09-18T00:00:00Z',
        historicalResult: { status: 'completed', createdAt: '2026-09-18T00:00:00Z', updatedAt: '2026-09-18T00:00:12Z', exitCode: 0, description: 'Saved build' },
      }],
    })
    expect(task).toMatchObject({ status: 'orphaned_unconfirmed', section: 'attention', canCancel: false, canMoveToBackground: false, canRemoveHistory: true, displayLabel: 'Saved build', historicalResult: { status: 'completed' } })
    expect(projectProviderNeutralLifecycleFromTaskCenter([task!])[0]).toMatchObject({ status: 'orphaned_unconfirmed' })
  })
})

describe('runtime task notification presentation', () => {
  function notification(overrides: Partial<RuntimeTaskNotification> = {}): RuntimeTaskNotification {
    return {
      id: 'notification-1',
      priority: 'next',
      kind: 'background_command_completed',
      taskId: 'task-1',
      sessionId: 'session-1',
      workspacePath: 'F:/workspace',
      origin: 'agent',
      status: 'completed',
      createdAt: '2026-08-08T00:00:00.000Z',
      ...overrides,
    }
  }

  it('keeps routine completion and cancellation out of chat chrome', () => {
    expect(shouldShowRuntimeTaskNotificationInChat(notification(), 'session-1')).toBe(false)
    expect(shouldShowRuntimeTaskNotificationInChat(notification({ status: 'cancelled' }), 'session-1')).toBe(false)
  })

  it('shows one actionable failure without enabling autonomous dispatch', () => {
    const failed = notification({ kind: 'background_command_failed', status: 'failed' })
    expect(shouldShowRuntimeTaskNotificationInChat(failed, 'session-1')).toBe(true)
  })

  it('hides maintenance and cross-session notifications', () => {
    expect(shouldShowRuntimeTaskNotificationInChat(notification({ kind: 'background_command_wait_budget', status: 'need_help' }), 'session-1')).toBe(false)
    expect(shouldShowRuntimeTaskNotificationInChat(notification({ status: 'failed' }), 'session-2')).toBe(false)
  })
})

describe('runtime trace recorder and capability provenance boundaries', () => {
  it('preserves nonzero command semantics through runtime summary and replay', () => {
    const data = {
      ok: false,
      status: 'completed',
      exitCode: 7,
      targetProcessSpawnState: 'started' as const,
      targetProcessFinalStateKnown: true,
    }
    const commandExecution = buildCommandExecutionTypedRunnerResultProjection({ capabilityName: 'run_command', result: data })
    const outputSummary = summarizeRuntimeCapabilityOutput({ ok: true, toolName: 'run_command', data: { ...data, commandExecution } })
    const replayed = readRuntimeCommandTaskTraceSummary(JSON.parse(JSON.stringify(outputSummary)) as unknown)
    expect(replayed).toMatchObject({
      taskStatus: 'completed',
      exitCode: 7,
      semanticStatus: 'failure',
      semanticReasonCode: 'command_semantics_exit_nonzero',
    })
  })

  it('carries outcome-unknown truth from runtime output through runtime capability chain', () => {
    const outputSummary = summarizeRuntimeCapabilityOutput({
      ok: false,
      toolName: 'run_command',
      data: {
        status: 'unavailable',
        reasonCode: 'provider_neutral_windows_sandbox_evidence_missing',
        targetProcessSpawnState: 'unknown',
        targetProcessFinalStateKnown: false,
      },
    })
    const traceSummary = readRuntimeCommandTaskTraceSummary(outputSummary)
    const message = {
      id: 'assistant-native-outcome-unknown',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-native-outcome-unknown',
            capabilityId: 'run-command',
            capabilityName: 'run_command',
            status: 'unavailable',
            ok: false,
            outputSummary,
          }],
        },
      },
    } as unknown as ChatMessage
    const [item] = getRuntimeCapabilityChainItems(message)
    expect(traceSummary).toMatchObject({ targetProcessSpawnState: 'unknown', targetProcessFinalStateKnown: false })
    expect(item?.outputSummary).toMatchObject({ targetProcessSpawnState: 'unknown', targetProcessFinalStateKnown: false })
  })

  it('preserves a known not-started target through runtime summary replay', () => {
    const outputSummary = summarizeRuntimeCapabilityOutput({
      ok: false,
      toolName: 'run_command',
      data: {
        status: 'unavailable',
        reasonCode: 'runtime_command_fact_persistence_failed',
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })
    expect(readRuntimeCommandTaskTraceSummary(JSON.parse(JSON.stringify(outputSummary)) as unknown)).toMatchObject({
      ok: false,
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
    })
  })

  it('rejects forged native_evidence provenance from Renderer-controlled message metadata', () => {
    const sandbox = buildNativeWindowsSandboxDisplayLabels({
      sharedProfile: 'workspace-write',
      networkAccess: 'restricted',
      privateDesktopUsed: true,
      childProcessContainment: 'unknown',
      nativeSandboxVerified: true,
    })
    const message = {
      id: 'assistant-forged-native-evidence',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-forged-native-evidence',
            capabilityId: 'run-command',
            capabilityName: 'run_command',
            status: 'completed',
            ok: true,
            outputSummary: { sandboxDisplayLabels: { ...sandbox, source: 'native_evidence' } },
          }],
        },
      },
    } as unknown as ChatMessage
    expect(getRuntimeCapabilityChainItems(message)[0]?.outputSummary?.sandboxDisplayLabels).toBeUndefined()
  })

  it('rejects a historical profile carrying a current Host-policy filesystem label', () => {
    const malformed = {
      profile: 'windows-os-sandbox',
      mode: 'windows_os_sandbox',
      sharedProfile: 'read-only',
      backendKind: 'windows_restricted_token_job_acl',
      status: 'unavailable',
      canFallbackToUnsandboxed: false,
      osSandbox: false,
      networkBlocked: false,
      networkIsolation: 'unavailable',
      filesystemIsolation: 'hbs_host_policy_read_only',
      childProcessContainment: 'unavailable',
    }
    const message = {
      id: 'assistant-malformed-hybrid',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-malformed-hybrid',
            capabilityId: 'run-command',
            capabilityName: 'run_command',
            status: 'completed',
            ok: true,
            outputSummary: { sandboxDisplayLabels: malformed },
          }],
        },
      },
    } as unknown as ChatMessage
    expect(getRuntimeCapabilityChainItems(message)[0]?.outputSummary?.sandboxDisplayLabels).toBeUndefined()
  })

  it('does not let projection erase an invalid backend into a replayable historical receipt', () => {
    const malformed = {
      profile: 'windows-os-sandbox',
      mode: 'windows_os_sandbox',
      sharedProfile: 'read-only',
      backendKind: 'hbs_host_policy',
      status: 'unavailable',
      canFallbackToUnsandboxed: false,
      osSandbox: false,
      networkBlocked: false,
      networkIsolation: 'unavailable',
      filesystemIsolation: 'unavailable',
      childProcessContainment: 'unavailable',
    }
    const data = {
      ok: true,
      status: 'completed',
      exitCode: 0,
      targetProcessSpawnState: 'started' as const,
      targetProcessFinalStateKnown: true,
      sandbox: malformed,
    }
    const commandExecution = buildCommandExecutionTypedRunnerResultProjection({ capabilityName: 'run_command', result: data })
    const outputSummary = summarizeRuntimeCapabilityOutput({ ok: true, toolName: 'run_command', data: { ...data, commandExecution } })
    const message = {
      id: 'assistant-invalid-backend',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-invalid-backend',
            capabilityId: 'run-command',
            capabilityName: 'run_command',
            status: 'completed',
            ok: true,
            outputSummary,
          }],
        },
      },
    } as unknown as ChatMessage
    expect(commandExecution?.sandboxDisplayLabels).toBeUndefined()
    expect(outputSummary && 'sandboxDisplayLabels' in outputSummary ? outputSummary.sandboxDisplayLabels : undefined).toBeUndefined()
    expect(getRuntimeCapabilityChainItems(message)[0]?.outputSummary?.sandboxDisplayLabels).toBeUndefined()
  })
})

describe('live view discovery and commands', () => {
  const update = { type: 'runtime-preview:update', value: { title: 'Motion', phase: 'ready', actions: ['inspect', 'step', 'frame'] } }
  const signal = new AbortController().signal
  const owner = { sessionId: 'motion-1', key: 'view-1', label: 'Motion', revision: 1, owner: 'gen-ui' as const }

  it('announces only changes to the set of sessions with readable GenUI views', () => {
    const notify = vi.fn()
    const release = observeInspectableSessions(notify)
    let visible = true
    const view = createRuntimePort(owner, vi.fn(), () => visible)
    const plugin = createRuntimePort({ ...owner, owner: 'plugin' }, vi.fn(), () => true)
    const parked = createRuntimePort(owner, vi.fn(), () => false)
    try {
      plugin.receive(update)
      parked.receive(update)
      view.receive({ ...update, value: { ...update.value, actions: ['step'] } })
      expect(notify).not.toHaveBeenCalled()
      view.receive(update)
      view.receive({ ...update, value: { ...update.value, progress: 0.25 } })
      visible = false
      view.refreshAvailability()
      visible = true
      view.refreshAvailability()
      view.close()
      expect(notify.mock.calls).toEqual([[[owner.sessionId]], [[]], [[owner.sessionId]], [[]]])
    } finally { release(); view.close(); plugin.close(); parked.close() }
  })

  it('limits discovery to the same session and active GenUI documents, never plugin instances', async () => {
    const port = createRuntimePort(owner, vi.fn(), () => true)
    const plugin = createRuntimePort({ ...owner, owner: 'plugin' }, vi.fn(), () => true)
    const parked = createRuntimePort(owner, vi.fn(), () => false)
    try {
      for (const p of [plugin, port, parked]) p.receive(update)
      expect(await queryRuntime({ sessionId: 'other' }, signal)).toEqual([])
      const list = await queryRuntime({ sessionId: owner.sessionId }, signal)
      expect(list).toEqual([expect.objectContaining({ title: 'Motion', actions: update.value.actions })])
    } finally { port.close(); plugin.close(); parked.close() }
  })

  it('does not mix callbacks across documents and rejects retired, aborted and unsupported commands', async () => {
    const send = vi.fn()
    const port = createRuntimePort(owner, send, () => true)
    const other = createRuntimePort({ ...owner, key: 'view-2' }, vi.fn(), () => true)
    try {
      port.receive(update)
      const [item] = await queryRuntime({ sessionId: owner.sessionId }, signal) as { target: string }[]
      const query = { sessionId: owner.sessionId, target: item.target, command: parseCommand('step', { frames: 2 }) }
      await expect(queryRuntime({ ...query, sessionId: 'other' }, signal)).rejects.toThrow('runtime_unavailable')
      await expect(queryRuntime({ ...query, command: parseCommand('pause') }, signal)).rejects.toThrow('runtime_unsupported')
      const first = queryRuntime(query, signal)
      const reply = { type: 'runtime-preview:reply', id: send.mock.calls[0][0].id, value: { x: 7 } }
      expect(other.receive(reply)).toBe(false)
      await expect(queryRuntime(query, signal)).rejects.toThrow('runtime_busy')
      expect(port.receive(reply)).toBe(true)
      await expect(first).resolves.toEqual({ x: 7 })
      const abort = new AbortController()
      const second = queryRuntime(query, abort.signal)
      abort.abort()
      await expect(second).rejects.toThrow('runtime_cancelled')
      expect(port.receive({ ...reply, id: send.mock.calls[1][0].id })).toBe(false)
      const third = queryRuntime(query, signal)
      port.close()
      await expect(third).rejects.toThrow('runtime_retired')
      port.receive(update)
      await expect(queryRuntime(query, signal)).rejects.toThrow('runtime_unavailable')
      expect(send).toHaveBeenCalledTimes(3)
    } finally { port.close(); other.close() }
  })

  it('rejects non-finite values, invalid actions and remote or executable frames', () => {
    for (const extra of [{ phase: 'done' }, { actions: ['execute'] }, { progress: 2 }, { preview: 'https://example.org/a' },
      { preview: 'data:image/svg+xml;base64,AA==' }]) expect(() => parsePresentation({ ...update.value, ...extra })).toThrow()
    for (const args of [{ frames: -1 }, { frames: 0.5 }, { frames: NaN }]) expect(() => parseCommand('step', args)).toThrow()
    expect(() => parseCommand('pick', { x: 0.1, y: 2 })).toThrow()
    expect(() => parseCommand('frame', { url: () => {} })).toThrow()
  })

  it('preserves a snapshot and its facts together and rejects a non-image URL', () => {
    const frame = { image: 'data:image/png;base64,AQ==', state: { tick: 3 }, checkpoint: 'start' }
    expect(readRuntimeFrame(frame)).toEqual(frame)
    expect(() => readRuntimeFrame({ ...frame, image: 'file:///local.png' })).toThrow()
    expect(() => readRuntimeFrame({ ...frame, state: { value: Infinity } })).toThrow()
  })

  it('uses the public app helper with a provided transport and stops answering on close', async () => {
    let listener: ((cmd: HbsRuntimeCommand) => void) | undefined
    const request = vi.fn().mockResolvedValue({ published: true })
    const card = await registerRuntimePreview({
      request, subscribe: fn => { listener = fn; return () => { listener = undefined } },
    }, { title: 'Run', phase: 'ready' }, { inspect: () => ({ tick: 3 }) }, 'side')
    expect(request).toHaveBeenCalledWith({ type: 'runtime-preview:update', destination: 'side',
      value: { title: 'Run', phase: 'ready', actions: ['inspect'] } })
    listener?.({ id: 'one', action: 'inspect', args: {} })
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith({ type: 'runtime-preview:reply', id: 'one', value: { tick: 3 } }))
    await card.update({ phase: 'settled' })
    await card.close()
    expect(listener).toBeUndefined()
    expect(() => card.update({ phase: 'running' })).toThrow('runtime_retired')
  })
})
