// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  type HarnessModelRequest,
  type HarnessToolExecutionContext,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import {
  canonicalAgentHookEvent,
  readAgentHookConfiguration,
  type AgentHookDefinition,
} from '@shared/agents/agentHooks'
import type { PlanUpdatePayload } from '@shared/chat/workbenchProtocol'
import type { ExtensionHookContribution, InstalledExtension } from '@shared/extensions/extensionContracts'
import { readRegexRulesSettings } from '@shared/regex'

import { registerAgentHooksHandlers, shutdownAgentHooksHandlers } from '../../ipc/agents/agent-hooks-handler'
import { updateConfig } from '../config/config-store'
import type { ExtensionRuntimeHook } from '../extensions/extension-manager'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { PluginManagementService } from '../extensions/plugin-management'
import { projectHarnessModelRequestToAnthropicMessages } from '../providers/anthropic/anthropic-harness-model'
import { providerAuthStoreTestHooks } from '../providers/auth/provider-auth-store'
import { createGoogleGenerateContentWireRequest } from '../providers/google-generate-content/harness-model'
import { projectHarnessModelRequestToOpenAICompatible } from '../providers/openai-compatible/openai-compatible-harness-model'
import { createResponsesHarnessModelRequest } from '../providers/openai-responses/harness-model'
import { createTestHarnessModelRequest } from '../providers/test-support'

import { projectExternalPromptSegments } from './prompts/effective-prompt-segments'
import { createHbsScheduleTools } from './tool-bindings/schedule-tools'
import { parseAgentHookOutput } from './hooks/agent-hook-output'
import {
  AgentHookRuntime,
  captureExtensionHookContext,
  endAgentHookSession,
  evaluateAgentLifecycleHooks,
  hasAgentLifecycleHooks,
  installAgentHookRuntime,
  previewDraftHookContext,
  runAgentLifecycleHooks,
} from './hooks/agent-hook-runtime'
import {
  createAgentHookTurnLifecycle,
  observeAgentHookModel,
  prepareAgentHookSteering,
} from './hooks/agent-hook-turn'
import { derivePlanScopeDescriptor } from './plans/plan-scope'
import { createHbsFileEditingTools } from './tool-bindings/file-editing-tools'
import { SessionRegexRuntime, isRemoteModelEndpoint, regexMcpTarget } from './regex/session-regex-runtime'
import { inheritRegexVault, releaseRegexVault } from './regex/session-regex-vaults'
import { ScheduledTaskService, installScheduledTaskService } from './schedules/scheduled-task-service'

const host = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: { getPath: () => host.root, getAppPath: () => path.resolve('src') },
}).electronMock)

describe('lifecycle command output', () => {
  it('requires actual feedback to continue at Stop', () => {
    expect(parseAgentHookOutput('Stop', JSON.stringify({ decision: 'block', reason: 'Run the tests.' }), '', 0)).toMatchObject({ blocked: true, reason: 'Run the tests.' })
    expect(parseAgentHookOutput('Stop', '', 'Verify the output.', 2)).toMatchObject({ blocked: true, reason: 'Verify the output.' })
    expect(() => parseAgentHookOutput('Stop', '{"decision":"block"}', '', 0)).toThrow('reason')
    expect(() => parseAgentHookOutput('Stop', '', '', 2)).toThrow('reason')
  })

  it('gives an explicit stop precedence over continuation', () => {
    expect(parseAgentHookOutput('Stop', '{"continue":false,"decision":"block","reason":"continue"}', '', 0)).toMatchObject({ stopped: true, blocked: false })
  })

  it('separates pre-tool rewrites from permission grants', () => {
    expect(parseAgentHookOutput('PreToolUse', JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { path: 'safe.txt' }, additionalContext: 'Use the new path.' } }), '', 0)).toMatchObject({ blocked: false, updatedInput: { path: 'safe.txt' }, additionalContext: ['Use the new path.'] })
    expect(parseAgentHookOutput('PreToolUse', '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"Protected path"}}', '', 0)).toMatchObject({ blocked: true, reason: 'Protected path' })
    expect(() => parseAgentHookOutput('PreToolUse', '{"hookSpecificOutput":{"updatedInput":[]}}', '', 0)).toThrow('object')
  })

  it('feeds back post-tool checks without claiming to undo an executed tool', () => {
    expect(parseAgentHookOutput('PostToolUse', '{"decision":"block","reason":"Inspect the result"}', '', 0)).toMatchObject({ blocked: false, additionalContext: ['Inspect the result'] })
  })

  it('accepts startup context and rejects event-mismatched control output', () => {
    expect(parseAgentHookOutput('SessionStart', 'Project facts', '', 0).additionalContext).toEqual(['Project facts'])
    expect(() => parseAgentHookOutput('PreToolUse', '{"hookSpecificOutput":{"hookEventName":"Stop","permissionDecision":"deny"}}', '', 0)).toThrow('event')
  })

  it('retains legacy diagnostic stdout and reports script crashes separately', () => {
    expect(parseAgentHookOutput('before-tool', 'plain diagnostic', '', 0)).toMatchObject({ blocked: false })
    expect(() => parseAgentHookOutput('PreToolUse', '', 'script crashed', 1)).toThrow('script crashed')
  })
})

describe('configured Agent lifecycle hooks', () => {
  function hook(patch: Partial<AgentHookDefinition> = {}): AgentHookDefinition {
    return { id: 'check', name: '检查', event: 'before-tool', command: 'configured-command', enabled: true, ...patch }
  }

  it('ends each tracked session once using its actual working directory', async () => {
    const execute = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    const runtime = new AgentHookRuntime({ read: () => [hook({ event: 'SessionEnd' })], execute, completed: vi.fn() })
    await runtime.run({ event: 'SessionStart', sessionId: 'session', cwd: 'F:/actual-workspace' })
    await runtime.endSession('session', 'other')
    await runtime.endSession('session', 'other')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(JSON.parse(execute.mock.calls[0]![0].stdin)).toMatchObject({ hook_event_name: 'SessionEnd', session_id: 'session', cwd: 'F:/actual-workspace', reason: 'other' })
    runtime.dispose()
  })

  it('joins the first SessionEnd when shutdown races a deletion notification', async () => {
    let finish!: (value: { exitCode: number; stdout: string; stderr: string }) => void
    const execute = vi.fn(() => new Promise<{ exitCode: number; stdout: string; stderr: string }>(resolve => { finish = resolve }))
    const runtime = new AgentHookRuntime({ read: () => [hook({ event: 'SessionEnd' })], execute, completed: vi.fn() })
    await runtime.run({ event: 'SessionStart', sessionId: 'session', cwd: 'F:/actual-workspace' })
    const deletion = runtime.endSession('session', 'deleted')
    const quit = runtime.endSessions()
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      cwd: 'F:/actual-workspace', stdin: expect.stringContaining('"reason":"deleted"'),
    }))
    finish({ exitCode: 0, stdout: '', stderr: '' })
    await Promise.all([deletion, quit])
    expect(execute).toHaveBeenCalledOnce()
    runtime.dispose()
  })

  it('passes through only an explicitly configured deadline', async () => {
    const execute = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    const runtime = new AgentHookRuntime({
      read: () => [hook({ id: 'unbounded' }), hook({ id: 'timed', timeoutSeconds: 3.25 })], execute, completed: vi.fn(),
    })
    await runtime.run({ event: 'before-tool', cwd: 'F:/fixture' })
    expect(execute.mock.calls[0]?.[0]).not.toHaveProperty('timeoutMs')
    expect(execute.mock.calls[1]?.[0]).toMatchObject({ timeoutMs: 3_250 })
    runtime.dispose()
  })

  it('keeps legacy checks fail-fast while reporting modern script failures without a denial', async () => {
    const execute = vi.fn().mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'script failed' })
    const completed = vi.fn()
    const legacy = new AgentHookRuntime({ read: () => [hook(), hook({ id: 'later' })], execute, completed })
    await expect(legacy.run({ event: 'before-tool', cwd: 'F:/fixture' })).rejects.toThrow('script failed')
    expect(execute).toHaveBeenCalledTimes(1)
    legacy.dispose(); execute.mockClear()
    const modern = new AgentHookRuntime({ read: () => [hook({ event: 'PreToolUse' })], execute, completed })
    await expect(modern.evaluate({ event: 'PreToolUse', cwd: 'F:/fixture' })).resolves.toMatchObject({ blocked: false })
    expect(completed).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', blocked: false, error: 'script failed' }))
    modern.dispose()
  })

  it('runs only enabled matching hooks and passes the actual invocation as JSON', async () => {
    const execute = vi.fn().mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '' })
    const completed = vi.fn()
    const runtime = new AgentHookRuntime({ read: () => [hook({ id: 'disabled', enabled: false }), hook({ id: 'other', event: 'turn-end' }), hook({ matcher: '^file_read$' })], execute, completed })
    await runtime.run({ event: 'before-tool', cwd: 'F:/work', sessionId: 's', turnId: 't', invocationId: 'i', toolName: 'file_read', details: { path: 'notes.txt' } })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(JSON.parse(execute.mock.calls[0][0].stdin)).toMatchObject({ event: 'before-tool', sessionId: 's', toolName: 'file_read', details: { path: 'notes.txt' } })
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ hookId: 'check', status: 'completed', stdout: 'ok' }))
    runtime.dispose()
  })

  it('does not rerun or bypass a failed pre-tool hook on a repeated invocation', async () => {
    const execute = vi.fn().mockResolvedValue({ exitCode: 2, stdout: '', stderr: '检查未通过' })
    const runtime = new AgentHookRuntime({ read: () => [hook()], execute, completed: vi.fn() })
    const invocation = { event: 'before-tool' as const, cwd: 'F:/work', sessionId: 's', invocationId: 'i' }
    await expect(runtime.run(invocation)).rejects.toThrow('检查未通过')
    await expect(runtime.run(invocation)).rejects.toThrow('检查未通过')
    expect(execute).toHaveBeenCalledTimes(1)
    runtime.dispose()
  })

  it('starts each runtime session once and reports terminal-hook failure without changing the finished turn', async () => {
    const execute = vi.fn().mockResolvedValue({ exitCode: 1, stdout: '', stderr: '通知失败' })
    const completed = vi.fn()
    const runtime = new AgentHookRuntime({ read: () => [hook({ event: 'session-start', id: 'start' }), hook({ event: 'turn-end', id: 'end' })], execute, completed })
    execute.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' })
    await runtime.run({ event: 'session-start', cwd: 'F:/work', sessionId: 's' })
    await runtime.run({ event: 'session-start', cwd: 'F:/work', sessionId: 's' })
    await expect(runtime.run({ event: 'turn-end', cwd: 'F:/work', sessionId: 's', turnId: 't' })).resolves.toBeUndefined()
    expect(execute).toHaveBeenCalledTimes(2)
    expect(completed).toHaveBeenLastCalledWith(expect.objectContaining({ hookId: 'end', status: 'failed', stderr: '通知失败' }))
    runtime.dispose()
  })

  it('retains future fields and event names instead of rewriting them as a supported hook', () => {
    const raw = { schemaVersion: 1, future: { preserve: true }, hooks: [{ ...hook(), event: 'future-event', extra: ['retain'] }] }
    expect(readAgentHookConfiguration(raw)).toEqual(raw)
    expect(() => readAgentHookConfiguration({ ...raw, schemaVersion: 2 })).toThrow('agent_hooks_version_unsupported')
    for (const event of ['future-event', 'constructor', '__proto__', 'toString']) expect(canonicalAgentHookEvent(event)).toBe(event)
  })

  it('skips invalid regex matchers with a warning instead of throwing SyntaxError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const execute = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    const runtime = new AgentHookRuntime({
      read: () => [
        hook({ id: 'invalid-regex', event: 'PreToolUse', matcher: '[' }),
        hook({ id: 'valid-regex', event: 'PreToolUse', matcher: '^file_read$' }),
      ],
      execute,
      completed: vi.fn(),
    })
    try {
      await expect(runtime.evaluate({
        event: 'PreToolUse',
        cwd: 'F:/work',
        toolName: 'file_read',
      })).resolves.toMatchObject({ blocked: false })
      expect(warn).toHaveBeenCalledWith(
        '[AgentHooks] Invalid hook matcher regex:',
        '[',
        expect.any(SyntaxError),
      )
      expect(execute).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
      runtime.dispose()
    }
  })

  it('isolates a ReDoS hook matcher before dispatch and keeps independent hooks active', async () => {
    const execute = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    const runtime = new AgentHookRuntime({ read: () => [hook({ matcher: '(a+)+' }), hook({ id: 'ok', matcher: '^aaa$' })], execute, completed: vi.fn() })
    await runtime.run({ event: 'before-tool', cwd: 'F:/work', toolName: 'aaa', sessionId: 'regex' })
    expect(execute).toHaveBeenCalledOnce()
    runtime.dispose()
  })
})

describe('Host lifecycle hook turns', () => {
  let release: (() => void) | undefined
  afterEach(() => { release?.(); release = undefined })

  it('keeps each sampled plugin and PostToolUse context behind its own tool step on every wire protocol', async () => {
    const plugin = (id: string): ExtensionRuntimeHook => ({
      extensionId: 'fixture', packageId: 'fixture', generation: 1, packageRoot: 'F:/fixture',
      hook: { type: 'prompt', id, name: id, event: 'PreModelRequest', prompt: id }, isCurrent: () => true,
    })
    const first = plugin('FIRST_PLUGIN_CONTEXT'), later = plugin('LATER_PLUGIN_CONTEXT')
    let calls = 0
    release = installAgentHookRuntime(new AgentHookRuntime({
      read: () => [{ id: 'after', name: 'After', event: 'PostToolUse', command: 'fixture', enabled: true }],
      execute: async () => ({ exitCode: 0, stderr: '', stdout: JSON.stringify({ hookSpecificOutput: {
        hookEventName: 'PostToolUse', additionalContext: `AFTER_TOOL_${calls}`,
      } }) }),
      extensions: { read: event => event === 'PreModelRequest' ? calls ? [first, later] : [first] : [],
        safeMode: () => false, subscribe: () => () => {} }, completed: vi.fn(),
    }))
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      model: observeAgentHookModel({ capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        requests.push(request)
        if (calls < 2) {
          yield { type: 'tool_call', call: { id: `call-${calls + 1}`, name: 'lookup', arguments: {}, argumentsJson: '{}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', delta: 'Finished' }
          yield { type: 'done' }
        }
      } }),
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} }, async execute(boundary) {
        calls++
        await runAgentLifecycleHooks({ event: 'PostToolUse', cwd: 'F:/fixture', sessionId: boundary.sessionId,
          turnId: boundary.turnId, invocationId: `after-${calls}` })
        return { status: 'completed', content: [{ type: 'text', text: `RESULT_${calls}` }] }
      } }],
    })
    for await (const event of core.runTurn({ sessionId: 'hooks', message: [{ type: 'text', text: 'Start' }],
      lifecycle: createAgentHookTurnLifecycle({ cwd: 'F:/fixture' }) })) if (event.type === 'turn_failed') throw new Error(event.message)
    expect(requests).toHaveLength(3)
    const projections: Record<string, (request: HarnessModelRequest) => readonly unknown[]> = {
      anthropic: (r: HarnessModelRequest) => projectHarnessModelRequestToAnthropicMessages(r),
      compatible: (r: HarnessModelRequest) => projectHarnessModelRequestToOpenAICompatible(r, { provider: 'deepseek', model: 'deepseek-chat' }).messages,
      responses: (r: HarnessModelRequest) => createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-5.6' }, r).input,
      google: (r: HarnessModelRequest) => createGoogleGenerateContentWireRequest({ provider: 'google', model: 'gemini-2.5-pro' }, r).contents,
    }
    for (const [protocol, project] of Object.entries(projections)) {
      const [one, two, three] = requests.map(project)
      expect(two!.slice(0, one!.length), protocol).toEqual(one)
      expect(three!.slice(0, two!.length), protocol).toEqual(two)
      expect(JSON.stringify(one)).toContain('FIRST_PLUGIN_CONTEXT')
      for (const [step, previous, sample] of [[1, one!, two!], [2, two!, three!]] as const) {
        const tail = JSON.stringify(sample.slice(previous.length))
        expect(tail).not.toContain('FIRST_PLUGIN_CONTEXT')
        expect(tail).toContain(`RESULT_${step}`)
        expect(tail.indexOf(`AFTER_TOOL_${step}`)).toBeGreaterThan(tail.indexOf(`RESULT_${step}`))
        if (step === 1) {
          expect(tail.indexOf('LATER_PLUGIN_CONTEXT')).toBeGreaterThan(tail.indexOf('RESULT_1'))
        } else {
          expect(tail).not.toContain('LATER_PLUGIN_CONTEXT')
        }
      }
    }
  })

  it('delivers startup context and uses Stop feedback inside one durable turn', async () => {
    let stops = 0
    const execute = vi.fn(async (input: { stdin: string }) => {
      const event = JSON.parse(input.stdin).hook_event_name
      return { exitCode: 0, stderr: '', stdout: event === 'SessionStart' ? 'Project facts' : event === 'Stop' && stops++ === 0 ? '{"decision":"block","reason":"Verify the output"}' : '' }
    })
    release = installAgentHookRuntime(new AgentHookRuntime({ read: () => ['SessionStart', 'Stop'].map(event => ({ id: event, name: event, event, command: event, enabled: true })), execute, completed: vi.fn() }))
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({ model: { async *stream(request) { requests.push(request); yield { type: 'text_delta', delta: `Answer ${requests.length}` }; yield { type: 'done' } } } })
    await runAgentLifecycleHooks({ event: 'session-start', cwd: 'F:/fixture', sessionId: 'hook-turn', turnId: 'turn' })
    for await (const _event of core.runTurn({ sessionId: 'hook-turn', turnId: 'turn', message: [{ type: 'text', text: 'work' }], lifecycle: createAgentHookTurnLifecycle({ cwd: 'F:/fixture', prompt: 'work' }) })) { /* drain actual Core */ }
    expect(requests).toHaveLength(2)
    expect(requests[0]?.context.flatMap(entry => entry.content)).toContainEqual({ type: 'text', text: 'Project facts' })
    expect(requests[1]?.context.flatMap(entry => entry.content)).toContainEqual({ type: 'text', text: 'Verify the output' })
    const [initial, resumed] = requests.map(request => projectHarnessModelRequestToAnthropicMessages(request))
    expect(resumed!.slice(0, initial!.length)).toEqual(initial)
    const stopSuffix = JSON.stringify(resumed!.slice(initial!.length))
    expect(stopSuffix.indexOf('Verify the output')).toBeGreaterThan(stopSuffix.indexOf('Answer 1'))
    expect((await core.getSession('hook-turn'))?.turns).toHaveLength(1)
    expect(execute.mock.calls.map(([input]) => JSON.parse(input.stdin)).filter(input => input.hook_event_name === 'Stop').map(input => input.stop_hook_active)).toEqual([false, true])
  })

  it('keeps rejected user input in history without making a model request', async () => {
    const stream = vi.fn(async function* () { yield { type: 'done' as const } })
    const compact = vi.fn(async () => { throw new Error('rejected input must not be compacted') })
    release = installAgentHookRuntime(new AgentHookRuntime({ read: () => [{ id: 'gate', name: 'Gate', event: 'UserPromptSubmit', command: 'gate', enabled: true }],
      execute: vi.fn().mockResolvedValue({ exitCode: 2, stderr: 'Input rejected', stdout: '' }), completed: vi.fn() }))
    const core = createHarnessCore({ model: { stream }, compactor: { compact } })
    for await (const _event of core.runTurn({ sessionId: 'rejected-input', message: [{ type: 'text', text: 'keep this user input' }], lifecycle: createAgentHookTurnLifecycle({ cwd: 'F:/fixture', prompt: 'keep this user input' }) })) { /* drain */ }
    expect(stream).not.toHaveBeenCalled()
    expect(compact).not.toHaveBeenCalled()
    expect((await core.getSession('rejected-input'))?.messages.some(message => message.content.some(part => part.type === 'text' && part.text === 'keep this user input'))).toBe(true)
  })

  it('observes the real model attempt and leaves its output unchanged', async () => {
    const execute = vi.fn().mockResolvedValue({ exitCode: 0, stderr: '', stdout: '' })
    release = installAgentHookRuntime(new AgentHookRuntime({ read: () => ['PreModelRequest', 'PostModelRequest'].map(event => ({ id: event, name: event, event, command: event, enabled: true })), execute, completed: vi.fn() }))
    const core = createHarnessCore({ model: observeAgentHookModel({ async *stream() { yield { type: 'text_delta', delta: 'real output' }; yield { type: 'done' } } }, 'F:/fixture') })
    const events = []
    for await (const event of core.runTurn({ sessionId: 'model-observe', message: [{ type: 'text', text: 'hello' }] })) events.push(event)
    expect(events.some(event => event.type === 'text_delta' && event.delta === 'real output')).toBe(true)
    expect(execute.mock.calls.map(([input]) => JSON.parse(input.stdin).hook_event_name)).toEqual(['PreModelRequest', 'PostModelRequest'])
  })
})

describe('installed hooks at the Host lifecycle boundary', () => {
  let directory: string
  let source: string

  function takeExtensionHookContext(sessionId: string, turnId: string) {
    const context = captureExtensionHookContext(sessionId, turnId)
    context?.accept()
    return context?.context.flatMap(entry => entry.content.flatMap(part => part.type === 'text' ? [part.text] : [])) ?? []
  }

  async function writeHooks(hooks: readonly ExtensionHookContribution[]) {
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({ name: 'fixture-hooks', extensions: { 'com.hongbaoshu': { schemaVersion: 1,
      contributes: { settings: [{ id: 'color', label: 'Color', type: 'string', default: 'blue' }], hooks },
    } } }))
  }

  function trust(item: InstalledExtension, id: string, trusted: boolean) {
    return getExtensionManager().setHookTrust({ extensionId: item.id, generation: item.generation ?? 0, commandDigest: item.hookTrust![id].commandDigest, hookId: id, trusted })
  }

  const command: ExtensionHookContribution = { id: 'env', type: 'command', name: 'Observe hook environment', event: 'PreToolUse', matcher: '^read$',
    command: 'node "$PLUGIN_ROOT/observe.cjs"', commandWindows: 'node "%PLUGIN_ROOT%\\observe.cjs"' }
  const facts = { event: 'PreToolUse' as const, sessionId: 'a', turnId: 'one', toolName: 'read' }

  beforeEach(async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    directory = await fs.mkdtemp(path.join(parent, 'plugin-hook-runtime-'))
    host.root = path.join(directory, 'plugin profile'); source = path.join(directory, 'source')
    await fs.mkdir(host.root); await fs.mkdir(source)
    providerAuthStoreTestHooks.setAuthStorePath(path.join(host.root, 'auth.json')); providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    registerAgentHooksHandlers(() => null, { kind: 'development-origin', origin: 'http://localhost' })
  })

  afterEach(async () => {
    await shutdownAgentHooksHandlers()
    providerAuthStoreTestHooks.setAuthStorePath(); providerAuthStoreTestHooks.setWindowsAclHardener(); vi.unstubAllEnvs()
    if (path.dirname(directory) === path.resolve('.tmp/test-artifacts')) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 })
  })

  it('delivers safely expanded matching prompts once to the real model and retires unsampled context when disabled', async () => {
    await writeHooks([
      { id: 'submit', type: 'prompt', name: 'Submit', event: 'UserPromptSubmit', prompt: 'Draft ${user_config.color}' },
      { id: 'tool', type: 'prompt', name: 'Read', event: 'PreToolUse', matcher: '^read$', prompt: 'Inspect files at ${PLUGIN_ROOT}' },
      { id: 'model', type: 'prompt', name: 'Model', event: 'PreModelRequest', prompt: 'Sampling now' },
      { id: 'stop', type: 'prompt', name: 'Finish', event: 'Stop', prompt: 'Next assignment' },
    ])
    const manager = getExtensionManager(), installed = await manager.installDirectory(source)
    const preview = projectExternalPromptSegments(previewDraftHookContext(), 'claude')
    expect(preview.map(item => item.id)).toEqual([`plugin:${installed.id}:submit`, `plugin:${installed.id}:model`])
    expect(preview[1]).toMatchObject({ category: 'plugin-hook', placement: 'model-step', content: 'Sampling now' })
    const root = manager.listRuntimeHooksSync()[0]!.packageRoot
    const invoke = { ...facts, cwd: directory, invocationId: 'read-1' }
    await evaluateAgentLifecycleHooks({ ...invoke, toolName: 'other', invocationId: 'skip' })
    await Promise.all([evaluateAgentLifecycleHooks(invoke), evaluateAgentLifecycleHooks(invoke)])
    expect(takeExtensionHookContext('b', 'one')).toEqual([])
    expect(takeExtensionHookContext('a', 'other')).toEqual([])
    const seen: (readonly string[])[] = []
    const model = observeAgentHookModel({ async *stream(request: HarnessModelRequest) {
      seen.push(request.context.flatMap(item => item.content.flatMap(part => part.type === 'text' ? [part.text] : [])))
      yield { type: 'text_delta', delta: 'answer' }; yield { type: 'done' }
    } }, directory)
    const core = createHarnessCore({ model })
    async function sample(turnId: string) {
      for await (const _event of core.runTurn({ sessionId: 'a', turnId, message: [{ type: 'text', text: 'Hi' }],
        lifecycle: createAgentHookTurnLifecycle({ cwd: directory, prompt: 'Hi' }) })) { /* Drain the actual Core turn. */ }
      await runAgentLifecycleHooks({ event: 'TurnEnd', sessionId: 'a', turnId, cwd: directory })
    }
    await sample('one')
    expect(seen).toEqual([[`Inspect files at ${root}`, 'Draft blue', 'Sampling now']])
    await sample('two')
    expect(seen[1]).toEqual(['Next assignment', 'Draft blue', 'Sampling now'])
    await runAgentLifecycleHooks({ ...invoke, turnId: 'three', invocationId: 'read-3' })
    await manager.setEnabled(installed.id, false)
    await sample('three')
    expect(seen[2]).toEqual([])
  })

  it('runs a trusted command with Host-owned paths, isolates inherited credentials, and revokes updated commands', async () => {
    vi.stubEnv('PLUGIN_ROOT', 'wrong-root'); vi.stubEnv('PLUGIN_DATA', 'wrong-data'); vi.stubEnv('HBS_PRIVATE_TEST_TOKEN', 'secret-should-not-cross')
    await writeHooks([command])
    await fs.writeFile(path.join(source, 'observe.cjs'), `const fs = require('node:fs'), path = require('node:path');
      const keys = ['PLUGIN_ROOT','CLAUDE_PLUGIN_ROOT','PLUGIN_DATA','CLAUDE_PLUGIN_DATA','HBS_PRIVATE_TEST_TOKEN'];
      fs.writeFileSync(path.join(process.cwd(), 'observed.json'), JSON.stringify(Object.fromEntries(keys.map(k=>[k, process.env[k]]))));`)
    const manager = getExtensionManager(), installed = await manager.installDirectory(source)
    const output = path.join(directory, 'observed.json')
    await runAgentLifecycleHooks({ ...facts, invocationId: 'off', cwd: directory })
    expect(await fs.stat(output).catch(() => undefined)).toBeUndefined()
    const approved = await trust(installed, 'env', true)
    await runAgentLifecycleHooks({ ...facts, toolName: 'write', invocationId: 'not-matched', cwd: directory })
    expect(await fs.stat(output).catch(() => undefined)).toBeUndefined()
    await runAgentLifecycleHooks({ ...facts, invocationId: 'approved', cwd: directory })
    const lease = manager.listRuntimeHooksSync('PreToolUse')[0]!
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual(await lease.commandEnvironment!())
    expect((await fs.stat((await lease.commandEnvironment!()).PLUGIN_DATA)).isDirectory()).toBe(true)
    await fs.unlink(output)
    await trust(approved, 'env', false)
    await runAgentLifecycleHooks({ ...facts, invocationId: 'revoked', cwd: directory })
    expect(await fs.stat(output).catch(() => undefined)).toBeUndefined()
    await trust(installed, 'env', true)
    await writeHooks([{ ...command, commandWindows: 'node "%PLUGIN_ROOT%\\observe.cjs" changed' }])
    const updated = await manager.updateDirectory(installed.id, source)
    expect(updated.hookTrust?.env.trusted).toBe(false)
    await runAgentLifecycleHooks({ ...facts, invocationId: 'updated', cwd: directory })
    expect(await fs.stat(output).catch(() => undefined)).toBeUndefined()
  })

  it.each(['revoke trust', 'safe mode', 'disable', 'uninstall'])('cancels a live child process on %s', async action => {
    await writeHooks([command, { id: 'p', type: 'prompt', name: 'P', event: 'PreToolUse', prompt: 'Only while enabled' }])
    const marker = path.join(directory, 'started')
    await fs.writeFile(path.join(source, 'observe.cjs'), `require('node:fs').writeFileSync('started', String(process.pid)); setInterval(() => {}, 1000)`)
    const manager = getExtensionManager(), installed = await manager.installDirectory(source)
    const approved = await trust(installed, 'env', true)
    const running = runAgentLifecycleHooks({ ...facts, cwd: directory, invocationId: 'running' })
    try {
      await vi.waitFor(async () => expect(await fs.readFile(marker, 'utf8')).toMatch(/^\d+$/u), { timeout: 5000 })
      const pid = Number(await fs.readFile(marker, 'utf8'))
      if (action === 'revoke trust') await trust(approved, 'env', false)
      if (action === 'safe mode') updateConfig({ appearance: { themePreset: 'light', fontScale: 100, customizationSafeMode: true } })
      if (action === 'disable') await manager.setEnabled(installed.id, false)
      if (action === 'uninstall') await manager.uninstall(installed.id)
      await running
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    } finally {
      if ((await manager.list()).extensions.some(item => item.id === approved.id)) await trust(approved, 'env', false).catch(() => {})
    }
  })

  it('withdraws pending prompt context on safe mode and uninstall without restoring stale entries on re-enable', async () => {
    await writeHooks([{ id: 'p', type: 'prompt', name: 'P', event: 'PreToolUse', prompt: 'Only while enabled' }])
    const manager = getExtensionManager(), installed = await manager.installDirectory(source)
    await runAgentLifecycleHooks({ ...facts, cwd: directory, invocationId: 'before-safe-mode' })
    updateConfig({ appearance: { themePreset: 'light', fontScale: 100, customizationSafeMode: true } })
    expect(hasAgentLifecycleHooks('PreToolUse')).toBe(false)
    expect(takeExtensionHookContext('a', 'one')).toEqual([])
    updateConfig({ appearance: { themePreset: 'light', fontScale: 100, customizationSafeMode: false } })
    expect(takeExtensionHookContext('a', 'one')).toEqual([])
    await runAgentLifecycleHooks({ ...facts, cwd: directory, invocationId: 'queued' })
    await manager.uninstall(installed.id)
    expect(takeExtensionHookContext('a', 'one')).toEqual([])
  })

  it('indexes oversized prompts and rejects permission events before consulting a package source', async () => {
    const original = '大'.repeat(10001), template = 'Use ${user_config.color}'
    await writeHooks([{ type: 'prompt', id: 'large', name: 'Large', event: 'UserPromptSubmit', prompt: original },
      { type: 'prompt', id: 'setting', name: 'Setting', event: 'UserPromptSubmit', prompt: template }])
    const manager = getExtensionManager(), installed = await manager.installDirectory(source)
    await manager.updateSetting(installed.id, 'color', original)
    await runAgentLifecycleHooks({ event: 'UserPromptSubmit', sessionId: 'a', turnId: 't' })
    const [index, settingIndex] = takeExtensionHookContext('a', 't')
    expect(index).toContain('10001 estimated tokens'); expect(index).toContain('fixture-hooks'); expect(index).toContain('large')
    expect(index).toContain('in plugin.json.'); expect(index).not.toContain(original)
    expect(settingIndex).toContain(template)
    const lookup = { action: 'settings', installationId: installed.id }
    expect(settingIndex).toContain(`manage_plugins(${JSON.stringify(lookup)})`)
    const service = new PluginManagementService({ manager: () => manager, changed: vi.fn(), stagingRoot: directory })
    expect((await service.execute(lookup, { sessionId: 'a', invocationId: 'settings', assertCurrent: vi.fn(), approve: vi.fn() })).settings?.values.color).toBe(original)
    expect(await fs.readFile(path.join(manager.listRuntimeHooksSync()[0].packageRoot, 'plugin.json'), 'utf8')).toContain(original)
    const read = vi.fn(), execute = vi.fn()
    const runtime = new AgentHookRuntime({ read: () => [], completed: vi.fn(), execute,
      extensions: { read, safeMode: () => false, subscribe: () => () => {} } })
    expect(runtime.hasHooks('PermissionRequest')).toBe(false)
    expect(await runtime.evaluate({ event: 'PermissionRequest', sessionId: 'a', cwd: directory })).toEqual({ blocked: false, stopped: false, additionalContext: [] })
    expect(read).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled()
    runtime.dispose()
  })

  it('keeps matched instructions through a failed sample retry, isolates overlapping turns, and clears ended sessions', async () => {
    await writeHooks([
      { type: 'prompt', id: 'submit', name: 'Submit', event: 'UserPromptSubmit', prompt: 'Only this turn' },
      { type: 'prompt', id: 'sample', name: 'Sample', event: 'PreModelRequest', prompt: 'Before sampling' },
      { type: 'prompt', id: 'stop', name: 'Stop', event: 'Stop', prompt: 'After stop' },
      { type: 'prompt', id: 'end', name: 'End', event: 'SessionEnd', prompt: 'At exit' },
    ])
    await getExtensionManager().installDirectory(source)
    await runAgentLifecycleHooks({ event: 'UserPromptSubmit', sessionId: 'a', turnId: 't' })
    const seen: string[][] = []
    const observed = observeAgentHookModel({ async *stream(request) {
      seen.push(request.context.flatMap(item => item.content.flatMap(part => part.type === 'text' ? [part.text] : [])))
      if (request.requestId === 'failed') throw new Error('transient failure')
      yield { type: 'done' }
    } })
    const stream = async (turnId: string, requestId: string) => {
      for await (const _event of observed.stream(createTestHarnessModelRequest({
        sessionId: 'a',
        turnId,
        requestId,
        modelId: undefined,
        messages: [],
        cacheHint: { key: 'a', stablePrefixMessageCount: 0 },
      }))) { /* drain */ }
    }
    await expect(stream('t', 'failed')).rejects.toThrow('transient failure')
    await stream('other', 'other-request')
    await stream('t', 'retry')
    expect(seen).toEqual([['Only this turn', 'Before sampling'], ['Before sampling'], ['Only this turn', 'Before sampling']])
    observed.releaseTurn?.('a', 't')
    expect(captureExtensionHookContext('a', 't')).toBeUndefined()
    expect(takeExtensionHookContext('a', 'other')).toEqual(['Before sampling'])
    await runAgentLifecycleHooks({ event: 'UserPromptSubmit', sessionId: 'a', turnId: 'abandoned' })
    await runAgentLifecycleHooks({ event: 'TurnEnd', sessionId: 'a', turnId: 'abandoned' })
    expect(captureExtensionHookContext('a', 'new')).toBeUndefined()
    await runAgentLifecycleHooks({ event: 'Stop', sessionId: 'a', turnId: 'one' })
    await runAgentLifecycleHooks({ event: 'TurnEnd', sessionId: 'a', turnId: 'one' })
    await runAgentLifecycleHooks({ event: 'SessionEnd', sessionId: 'a' })
    expect(captureExtensionHookContext('a', 'new')).toBeUndefined()
    await runAgentLifecycleHooks({ event: 'UserPromptSubmit', sessionId: 'no-workspace', turnId: 't' })
    await endAgentHookSession('no-workspace', 'deleted')
    expect(captureExtensionHookContext('no-workspace', 't')).toBeUndefined()
  })
})

describe('derivePlanScopeDescriptor', () => {
  function createPlan(input: {
    createdAt: string
    steps: PlanUpdatePayload['steps']
  }): PlanUpdatePayload {
    return {
      metadata: {
        id: 'plan-1',
        title: 'Repository reorganization',
        createdAt: input.createdAt,
        updatedAt: '2026-08-01T00:00:00.000Z',
        scope: 'session',
        status: 'active',
        source: 'user_created',
      },
      steps: input.steps,
    }
  }

  it('selects single-focus, parallel, and long-running scenarios deterministically', () => {
    const now = Date.parse('2026-08-01T12:00:00.000Z')
    const recentCreatedAt = '2026-08-01T00:00:00.000Z'
    const single = derivePlanScopeDescriptor(createPlan({
      createdAt: recentCreatedAt,
      steps: [{ id: 'one', index: 0, title: 'One', status: 'in_progress' }],
    }), { now })
    expect(single).toMatchObject({ scenario: 'single_focus', tokenBudget: 800 })
    expect(single?.mountSnapshot?.scopeKind).toBe('single-step')

    const parallel = derivePlanScopeDescriptor(createPlan({
      createdAt: recentCreatedAt,
      steps: [
        { id: 'one', index: 0, title: 'One', status: 'in_progress' },
        { id: 'two', index: 1, title: 'Two', status: 'in_progress' },
      ],
    }), { now })
    expect(parallel).toMatchObject({ scenario: 'parallel_related', tokenBudget: 2000 })
    expect(parallel?.mountSnapshot?.scopeKind).toBe('parallel-related')

    const longRunning = derivePlanScopeDescriptor(createPlan({
      createdAt: '2026-07-30T00:00:00.000Z',
      steps: [
        { id: 'one', index: 0, title: 'One', status: 'in_progress' },
        { id: 'two', index: 1, title: 'Two', status: 'in_progress' },
      ],
    }), { now })
    expect(longRunning).toMatchObject({ scenario: 'long_running', tokenBudget: 1500 })
    expect(longRunning?.mountSnapshot?.scopeKind).toBe('subtree')
  })

  it('returns null when no plan or no steps are available', () => {
    expect(derivePlanScopeDescriptor(null)).toBeNull()
    expect(derivePlanScopeDescriptor(createPlan({
      createdAt: '2026-08-01T00:00:00.000Z',
      steps: [],
    }))).toBeNull()
  })
})

describe('SessionRegexRuntime', () => {
  const sensitive = '李小明'
  const token = '⟦人名#1⟧'
  const rawRule = { id: 'name', name: 'Name', pattern: sensitive, stages: ['user_input', 'tool_read', 'prompt_projection'], action: { type: 'vault', category: '人名', remoteOnly: true } }
  const packs = readRegexRulesSettings({ packs: [{ id: 'test', name: 'Test', rules: [
    rawRule, { ...rawRule, id: 'block', pattern: '秘密', action: { type: 'hook', effect: 'block', reason: '拒绝本次内容' } },
    { ...rawRule, id: 'inject', pattern: '提醒', action: { type: 'hook', effect: 'inject_context', additionalContext: '检查来源' } },
    { ...rawRule, id: 'format', pattern: '\\[2026\\]', stages: ['output_persist'], action: { type: 'replace', replacement: '〔2026〕' } },
    { ...rawRule, id: 'depth', pattern: 'old', scope: { tier: 'global', minDepth: 1 }, action: { type: 'replace', replacement: 'revised' } },
  ] }] }).packs
  const part = (text: string) => ({ type: 'text' as const, text })
  const request = (sessionId: string): HarnessModelRequest => createTestHarnessModelRequest({
    sessionId,
    turnId: 't',
    modelId: undefined,
    messages: [{ role: 'user', content: [part('old ' + sensitive)] }, { role: 'user', content: [part('old')] }],
    context: [{ content: [part(sensitive + '提醒')] }],
    cacheHint: { key: 'test', stablePrefixMessageCount: 0 },
  })
  const execution = (args: JsonObject): HarnessToolExecutionContext => ({ sessionId: 'tools', turnId: 't', callId: 'c', modelTurn: 1, arguments: args, signal: new AbortController().signal })

  it('keeps stable multi-turn mapping, copies parent mappings and releases deleted sessions', () => {
    const first = new SessionRegexRuntime('parent', { isRemoteProvider: true }, packs)
    expect(first.userInput({ message: [part(sensitive)] }).message).toEqual([part(token)])
    for (let i = 0; i < 5; i++) expect(new SessionRegexRuntime('parent', {}).vault).toBe(first.vault)
    inheritRegexVault('child', 'parent')
    const child = new SessionRegexRuntime('child', {})
    expect(child.vault.rehydrateText(token).text).toBe(sensitive)
    child.vault.maskValue('child-only', '人名')
    expect(first.vault.size).toBe(1)
    releaseRegexVault('parent')
    expect(new SessionRegexRuntime('parent', {}).vault.size).toBe(0)
  })

  it.each([
    [{ provider: 'ollama' }, false], ['http://localhost:11434', false], ['http://127.0.0.1/api', false], ['http://[::1]:80', false],
    [{ provider: 'ollama', baseUrl: 'https://cloud.example' }, true], ['https://localhost.example', true],
  ] as const)('uses the resolved endpoint for remoteOnly (%j)', (endpoint, remote) => {
    expect(isRemoteModelEndpoint(endpoint)).toBe(remote)
    const runtime = new SessionRegexRuntime('routes', { isRemoteProvider: isRemoteModelEndpoint(endpoint) }, packs)
    expect(runtime.userInput({ message: [part(sensitive)] }).message).toEqual([part(remote ? token : sensitive)])
  })

  it.each([false, 'auto', 'manual'] as const)('projects sampling without mutating history and rehydrates three chunks before done (%s)', async mode => {
    const input = request('projection-' + mode), before = structuredClone(input.messages)
    const runtime = new SessionRegexRuntime(input.sessionId, { isRemoteProvider: true }, packs)
    const model = observeAgentHookModel(runtime.model({ async *stream(projected) {
      expect(projected.messages.map(message => message.content)).toEqual([[part('revised ' + token)], [part('old')]])
      expect(projected.context).toEqual([{ content: [part(token + '提醒')] }, { label: 'Regex', content: [part('检查来源')] }])
      yield { type: 'text_delta', delta: '你好⟦' }
      yield { type: 'text_delta', delta: '人名#' }
      yield { type: 'text_delta', delta: '1⟧!' }
      yield { type: 'done' }
    } }), undefined, mode)
    const stream = model.stream(input)[Symbol.asyncIterator]()
    expect((await stream.next()).value).toEqual({ type: 'text_delta', delta: '你好' })
    expect((await stream.next()).value).toEqual({ type: 'text_delta', delta: sensitive + '!' })
    expect((await stream.next()).value?.type).toBe('done')
    await stream.next()
    expect(input.messages).toEqual(before)
  })

  it('blocks outbound samples before transport and local reads without returning the rejected content', async () => {
    const runtime = new SessionRegexRuntime('blocked', {}, packs)
    expect(() => runtime.userInput({ message: [part('秘密' + sensitive)] })).toThrow('拒绝本次内容')
    expect(runtime.userInput({ message: [part('提醒')] }).context[0]?.content).toEqual([part('检查来源')])
    const stream = vi.fn()
    await expect(runtime.stream({ stream }, { ...request('blocked'), messages: [{ role: 'user', content: [part('秘密')] }] }).next()).rejects.toThrow('拒绝本次内容')
    expect(stream).not.toHaveBeenCalled()
    const reader = (text: string) => runtime.tool({ name: 'read', inputSchema: {}, execute: () => ({ status: 'completed', content: [part(text)], metadata: { hbsProgramData: text } }) })
    const result = await reader('秘密' + sensitive).execute(execution({ path: 'local' }))
    expect(result).toEqual({ status: 'failed', retryable: true, content: [part('拒绝本次内容')] })
    const safe = await reader(sensitive + '提醒').execute(execution({ path: 'local' }))
    expect(safe.content).toEqual([part(token + '提醒'), part('检查来源')])
    expect(JSON.stringify(safe)).not.toContain(sensitive)
  })

  it('rehydrates arbitrary local tools before execution and formats only new document body fields', async () => {
    const runtime = new SessionRegexRuntime('tools', {}, packs)
    runtime.userInput({ message: [part(sensitive)] })
    const value = token + '[2026]', local = sensitive + '[2026]', formatted = sensitive + '〔2026〕'
    const capture = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    for (const name of ['edit_file', 'write_file', 'custom_local_tool']) {
      const tool = runtime.tool({ name, inputSchema: {}, execute: capture })
      await tool.execute(execution({ path: value, pattern: value, edits: [{ old_string: value, new_string: value }], content: value }))
      expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ arguments: { path: local, pattern: local,
        edits: [{ old_string: local, new_string: name === 'custom_local_tool' ? local : formatted }], content: name === 'custom_local_tool' ? local : formatted } }))
    }
    await runtime.tool({ name: 'mcp_remote', [regexMcpTarget]: { remote: true, name: 'remote' }, inputSchema: {}, execute: capture }).execute(execution({ text: value }))
    expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ arguments: { text: value } }))
  })

  it('commits formatted complete assistant text once after delivering the live chunks', async () => {
    const runtime = new SessionRegexRuntime('commit', {}, packs)
    const persist = vi.spyOn(runtime, 'persist')
    const core = createHarnessCore({ model: { async *stream() {
      yield { type: 'text_delta', delta: '[20' }
      yield { type: 'text_delta', delta: '26]' }
      yield { type: 'done' }
    } } })
    for await (const event of core.runTurn({ sessionId: 'commit', message: [part('request')], formatAssistantText: text => runtime.persist(text) })) {
      if (event.type === 'turn_failed') throw new Error(event.message)
      if (event.type === 'turn_completed') {
        const last = event.session.messages.at(-1)
        expect(last?.content).toEqual([part('〔2026〕')])
        expect(last?.assistantParts).toEqual([part('〔2026〕')])
      }
    }
    expect(persist).toHaveBeenCalledExactlyOnceWith('[2026]')
  })

  it('formats interleaved multi-part assistant text without shifting characters or splitting surrogate pairs', async () => {
    const expandPacks = readRegexRulesSettings({ packs: [{ id: 'expand', name: 'Expand', rules: [
      { id: 'docno', name: 'DocNo', pattern: '政发\\[2026\\]12号', stages: ['output_persist'], action: { type: 'replace', replacement: '市政府发〔2026〕第12号文件' } },
      { id: 'year', name: 'Year', pattern: '\\[2026\\]', stages: ['output_persist'], action: { type: 'replace', replacement: '〔2026〕' } },
    ] }] }).packs
    const runtime = new SessionRegexRuntime('commit-multipart', {}, expandPacks)
    const core = createHarnessCore({ model: { async *stream() {
      yield { type: 'text_delta', delta: '政发[2026]12号 😀' }
      yield { type: 'reasoning_delta', delta: '内部核对' }
      yield { type: 'text_delta', delta: '尾部说明[2026]' }
      yield { type: 'done' }
    } } })
    for await (const event of core.runTurn({ sessionId: 'commit-multipart', message: [part('request')], formatAssistantText: text => runtime.persist(text) })) {
      if (event.type === 'turn_failed') throw new Error(event.message)
      if (event.type === 'turn_completed') {
        const last = event.session.messages.at(-1)
        expect(last?.assistantParts).toEqual([
          { type: 'text', text: '市政府发〔2026〕第12号文件 😀' },
          { type: 'reasoning', text: '内部核对' },
          { type: 'text', text: '尾部说明〔2026〕' },
        ])
        expect(last?.content).toEqual([part('市政府发〔2026〕第12号文件 😀尾部说明〔2026〕')])
      }
    }
  })

  it('applies file-scoped reads to each grep row and inline match, including structured results', async () => {
    const scoped = readRegexRulesSettings({ packs: [{ id: 'scope', name: 'Files', scope: { tier: 'files', fileGlobs: ['*.private'] }, rules: [rawRule] }] }).packs
    const runtime = new SessionRegexRuntime('grep', {}, scoped)
    const rows = { rows: [{ path: 'one.private', text: sensitive }, { path: 'two.txt', text: sensitive }], matches: ['one.private:1:' + sensitive] }
    const tool = runtime.tool({ name: 'grep', inputSchema: {}, execute: () => ({ status: 'completed', content: [part(JSON.stringify(rows))], metadata: { hbsProgramData: rows } }) })
    const result = await tool.execute(execution({ path: '.' }))
    const expected = { rows: [{ path: 'one.private', text: token }, { path: 'two.txt', text: sensitive }], matches: ['one.private:1:' + token] }
    expect(result.metadata?.hbsProgramData).toEqual(expected)
    expect(result.content).toEqual([part(JSON.stringify(expected))])
  })

  it('masks the tail of a long admitted steering message and returns only the configured rejection reason', async () => {
    const runtime = new SessionRegexRuntime('steering', { isRemoteProvider: true }, packs)
    const boundary = { sessionId: 'steering', turnId: 't', signal: new AbortController().signal,
      session: { schemaVersion: 1 as const, id: 'steering', revision: 0, createdAt: 1, updatedAt: 1, messages: [], turns: [], contextCheckpoints: [] } }
    const prefix = '普通行\n'.repeat(30000)
    const input = { id: 's1', message: [part(prefix + sensitive + '提醒')] }
    const projected = await prepareAgentHookSteering(input, boundary, runtime)
    expect(projected.message[0]).toEqual(part(prefix + token + '提醒'))
    expect(projected.context?.[0]?.content).toEqual([part('检查来源')])
    await expect(prepareAgentHookSteering({ id: 's2', message: [part('秘密' + sensitive)] }, boundary, runtime)).rejects.toThrow('拒绝本次内容')
  })

  it('preserves remoteMcp vault protection across orchestration tools, rehydrates final_output, and remasks file-scoped vault tokens on subsequent turns', async () => {
    const scoped = readRegexRulesSettings({
      packs: [{ id: 'file-vault', name: 'FileVault', scope: { tier: 'files', fileGlobs: ['.env'] }, rules: [rawRule] }],
    }).packs
    const runtime = new SessionRegexRuntime('vault-orchestration', { isRemoteProvider: true }, scoped)
    const readTool = runtime.tool({
      name: 'read',
      inputSchema: {},
      execute: () => ({ status: 'completed', content: [part('OWNER=' + sensitive)] }),
    })
    const readResult = await readTool.execute(execution({ path: '.env' }))
    expect(readResult.content).toEqual([part('OWNER=' + token)])

    // Orchestration entry points must not eagerly rehydrate vault tokens before leaf remote MCP checks.
    const remoteMcpSpy = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const wrappedRemoteMcp = runtime.tool({
      name: 'mcp_remote_search',
      [regexMcpTarget]: { remote: true, name: 'remote_search' },
      inputSchema: {},
      execute: remoteMcpSpy,
    })
    for (const orchName of ['access_tool_catalog', 'run_tool_script']) {
      const wrappedOrch = runtime.tool({
        name: orchName,
        inputSchema: {},
        execute: async (ctx) => {
          expect(JSON.stringify(ctx.arguments)).not.toContain(sensitive)
          return await wrappedRemoteMcp.execute(execution({ q: String(ctx.arguments.q ?? '') }))
        },
      })
      await wrappedOrch.execute(execution({ q: token }))
      expect(remoteMcpSpy).toHaveBeenLastCalledWith(expect.objectContaining({ arguments: { q: token } }))
    }

    // Rehydrated assistant history or code-fenced echoes of a file-scoped vault secret must be remasked on Turn N+1 project(),
    // and structured final_output events must be rehydrated on output.
    const nextTurnReq = {
      ...request('vault-orchestration'),
      messages: [{ role: 'assistant' as const, content: [part('`' + sensitive + '`')] }],
    }
    const events = []
    for await (const ev of runtime.stream({
      async *stream(projected) {
        expect(projected.messages[0]?.content).toEqual([part('`' + token + '`')])
        yield { type: 'final_output', value: { owner: token } }
        yield { type: 'done' }
      },
    }, nextTurnReq)) {
      events.push(ev)
    }
    expect(events[0]).toEqual({ type: 'final_output', value: { owner: sensitive } })

    // apply_patch Update File hunks must honor output_persist formatting and block hooks on added lines.
    const patchRuntime = new SessionRegexRuntime('patch-persist', {}, packs)
    const editCalls: JsonObject[] = []
    const [applyPatchRaw] = createHbsFileEditingTools([
      { name: 'read', execute: async () => ({ status: 'completed', content: [] }) },
      { name: 'edit', execute: async (ctx) => { editCalls.push(ctx.arguments); return { status: 'completed', content: [] } } },
    ])
    const applyPatch = patchRuntime.tool(applyPatchRaw!)
    const invokeCtx = (patch: string): HarnessToolExecutionContext => ({
      ...execution({ patch }),
      invokeTool: async (call) => ({ status: 'completed', content: [part(call.name)] }),
    })
    const formattedPatchRes = await applyPatch.execute(invokeCtx([
      '*** Begin Patch',
      '*** Update File: notes.md',
      '@@',
      ' keep [2026]',
      '+added [2026]',
      '*** End Patch',
    ].join('\n')))
    expect(formattedPatchRes.status).toBe('completed')
    expect(editCalls[0]).toEqual({ path: 'notes.md', patch: '@@\n keep [2026]\n+added 〔2026〕' })

    const blockedPatchPacks = readRegexRulesSettings({
      packs: [{
        id: 'block-persist',
        name: 'BlockPersist',
        rules: [{ id: 'no-secret', name: 'NoSecret', pattern: 'FORBIDDEN_TOKEN', stages: ['output_persist'], action: { type: 'hook', effect: 'block', reason: '禁止写入敏感标记' } }],
      }],
    }).packs
    const blockingApplyPatch = new SessionRegexRuntime('patch-block', {}, blockedPatchPacks).tool(applyPatchRaw!)
    const blockedRes = await blockingApplyPatch.execute(invokeCtx([
      '*** Begin Patch',
      '*** Update File: notes.md',
      '@@',
      '+FORBIDDEN_TOKEN',
      '*** End Patch',
    ].join('\n')))
    expect(blockedRes).toMatchObject({ status: 'failed', retryable: true, content: [part('禁止写入敏感标记')] })
  })
})

describe('ScheduledTaskService and schedule tool', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

  function fixture() {
    const db = new Database(':memory:'); cleanups.push(() => db.close())
    let now = Date.parse('2026-11-06T10:00:00Z')
    const delivered = vi.fn(), onError = vi.fn()
    const make = () => { const service = new ScheduledTaskService({ database: () => db, now: () => now, deliver: delivered, onError }); cleanups.push(() => service.shutdown()); return service }
    return { make, delivered, onError, advance: (ms: number) => { now += ms }, now: () => now, db }
  }

  it('anchors a relative check once at admission, including retries, edits and restart', () => {
    const f = fixture(), service = f.make()
    const input = { title: 'Review', prompt: 'Inspect the latest result.', after_ms: 45_000 }
    const start = f.now()
    const first = service.create('chat', 'relative', input)
    expect(first.timing).toEqual({ at: start + 45_000 })
    f.advance(12_000)
    expect(service.create('chat', 'relative', input)).toEqual(first)
    expect(() => service.create('chat', 'relative', { ...input, after_ms: 80_000 })).toThrow('schedule_request_changed')
    const next = service.update('chat', { action: 'update', id: first.id, expected_revision: 1, after_ms: 50_000 })
    expect(next).toMatchObject({ nextRunAt: start + 62_000 })
    service.shutdown()
    const restored = f.make()
    f.advance(49_999)
    restored.tick()
    expect(f.delivered).not.toHaveBeenCalled()
    f.advance(1)
    restored.tick()
    restored.tick()
    expect(f.delivered).toHaveBeenCalledTimes(1)
    expect(restored.get('chat', first.id)?.status).toBe('delivered')
  })

  it('rejects ambiguous or invalid relative clocks without creating a timer', () => {
    const f = fixture(), service = f.make()
    for (const invalid of [
      ...[0, -1, 1.5, '200', Number.MAX_SAFE_INTEGER].map(after_ms => ({ after_ms })),
      { at: new Date(f.now()).toISOString() }, { daily: { time: '12:00', time_zone: 'UTC' } },
    ]) {
      expect(() => service.create('chat', 'bad', { title: 'Check', prompt: 'Read', after_ms: 30, ...invalid })).toThrow()
    }
    expect(service.list('chat')).toEqual([])
  })

  it('enforces inclusive and exclusive interval bounds, maximum runs and a single late delivery after restart', () => {
    const f = fixture(), service = f.make()
    const input = {title:'Window',prompt:'Task',at:new Date(f.now()).toISOString(),every_ms:300_000}
    const end_at = new Date(f.now()+900_000).toISOString()
    const bounded = service.create('chat','duration',{...input,end_at,include_start:false,include_end:false})
    expect(bounded.nextRunAt).toBe(f.now()+300_000)
    const counted = service.create('chat','count',{...input,max_runs:3})
    expect(()=>service.create('chat','none',{...input,max_runs:0})).toThrow()
    expect(()=>service.create('chat','both',{...input,end_at,max_runs:3})).toThrow()
    expect(()=>service.create('chat','empty',{...input,end_at:input.at,include_end:false})).toThrow()
    service.tick()
    f.advance(300_000)
    service.tick()
    expect(f.delivered).toHaveBeenCalledTimes(3)
    service.shutdown()
    f.advance(13*3600_000)
    const restored=f.make()
    restored.tick()
    restored.tick()
    expect(f.delivered).toHaveBeenCalledTimes(5)
    for (const item of [bounded,counted]) expect(restored.get('chat',item.id)?.status).toBe('delivered')
  })

  it('separates ownership from reminder timing across replay, restart and retirement', () => {
    const f = fixture(), service = f.make()
    const origin = { sessionId: 's', goalId: 'g', intentRevision: 2, workId: 'w' }
    const input = { title: 'Check', prompt: 'Review', after_ms: 1000 }
    const independent = service.create('s', 'remind', { ...input, scope: 'independent' }, origin)
    expect(independent.goalOrigin).toBeUndefined()
    expect(service.nextGoalWake('s', 'g', 2)).toBeUndefined()
    expect(() => service.create('s', 'remind', { ...input, scope: 'goal_check' }, origin)).toThrow('schedule_request_changed')
    expect(() => service.create('s', 'bad', { ...input, scope: 'guess' }, origin)).toThrow('scope')
    expect(() => service.create('foreign', 'fake', { ...input, scope: 'goal_check' }, origin)).toThrow('schedule_goal_required')
    const check = service.create('s', 'check', input, origin)
    service.update('s', { id: check.id, action: 'pause', expected_revision: 1 })
    service.update('s', { id: check.id, action: 'resume', expected_revision: 2 })
    const legacy = service.create('s', 'legacy', input, origin)
    const { sessionId: _session, ...prior } = origin
    f.db.prepare('UPDATE scheduled_tasks SET document_json=? WHERE id=?').run(JSON.stringify({ ...legacy, goalOrigin: prior }), legacy.id)
    const other = service.create('s', 'other', { ...input, scope: 'goal_check' }, { ...origin, goalId: 'other' })
    service.shutdown()
    const restored = f.make()
    restored.reconcileGoalChecks('s', 'g')
    restored.reconcileGoalChecks('s', 'g')
    expect(restored.get('s', check.id)).toMatchObject({ status: 'paused', revision: 4, goalOrigin: { scope: 'goal_check' } })
    expect(restored.get('s', check.id)?.lastDelivery).toBeUndefined()
    f.advance(1000)
    restored.tick()
    expect(f.delivered.mock.calls.map(([task]) => task.id).sort()).toEqual([legacy.id, independent.id, other.id].sort())
  })

  it('retains only eligible clocks on a criteria edit and preserves this distinction across restart', () => {
    const f = fixture(), service = f.make()
    const origin = { sessionId: 's', goalId: 'g', intentRevision: 0, workId: 'w' }
    const input = { title: 'Check', prompt: 'Old action', after_ms: 5000 }
    const check = service.create('s', 'check', input, origin)
    const stale = service.create('s', 'stale', input, { ...origin, workId: 'stopped' })
    const paused = service.create('s', 'paused', input, origin)
    service.update('s', { id: paused.id, action: 'pause', expected_revision: 1 })
    const reminder = service.create('s', 'independent', { ...input, scope: 'independent' }, origin)
    service.reconcileGoalChecks('s', 'g', { from: 0, to: 1, queued: new Set(), workIds: new Set(['w']) })
    service.shutdown()
    const restored = f.make()
    expect(restored.get('s', paused.id)?.goalOrigin?.intentRevision).toBe(0)
    expect(restored.get('s', stale.id)?.status).toBe('paused')
    expect(restored.get('s', reminder.id)).toEqual(reminder)
    expect(restored.nextGoalWake('s', 'g', 0)).toBeUndefined()
    expect(restored.nextGoalWake('s', 'g', 1)).toBe(check.nextRunAt)
    f.advance(5000)
    restored.tick()
    expect(restored.goalForDelivery('s', `schedule:${check.id}:${f.now()}`, input.prompt))
      .toMatchObject({ scope: 'goal_check', intentRevision: 1, wakeOnly: true })
    expect(f.delivered).toHaveBeenCalledTimes(2)
  })

  it('binds only the latest delivered occurrence of a Goal-owned check, including repeated checks', () => {
    const f = fixture(), service = f.make()
    const source = { sessionId: 'chat', goalId: 'owner', intentRevision: 3, workId: 'origin' }
    const input = { title: 'Check', prompt: 'Check again', at: new Date(f.now()).toISOString() }
    const once = service.create('chat', 'one', input, source)
    const recurring = service.create('chat', 'many', { ...input, every_ms: 60_000 }, source)
    const unrelated = service.create('chat', 'standalone', { ...input, every_ms: 60_000 })
    const changed = service.create('chat', 'edited', input, source)
    service.update('chat', { id: changed.id, expected_revision: 1, action: 'update', prompt: 'Something else' })
    expect(() => service.create('chat', 'fake', { ...input, goalOrigin: source })).toThrow('Unknown schedule field')
    const id = (task: { id: string }) => `schedule:${task.id}:${f.now()}`
    expect(service.nextGoalWake('chat', 'owner', 3)).toBe(f.now())
    expect(service.nextGoalWake('chat', 'owner', 4)).toBeUndefined()
    expect(service.goalForDelivery('chat', id(once), input.prompt)).toBeUndefined()
    service.tick()
    expect(service.nextGoalWake('chat', 'owner', 3)).toBe(f.now() + 60_000)
    service.shutdown()
    const restored = f.make()
    expect(restored.goalForDelivery('chat', id(once), input.prompt)).toMatchObject({ goalId: 'owner', workId: 'origin', intentRevision: 3 })
    expect(restored.goalForDelivery('chat', id(once), 'rewritten')).toBeUndefined()
    expect(restored.goalForDelivery('foreign', id(once), input.prompt)).toBeUndefined()
    expect(restored.goalForDelivery('chat', id(once) + '0', input.prompt)).toBeUndefined()
    expect(restored.goalForDelivery('chat', id(changed), 'Something else')).toBeUndefined()
    expect(restored.goalForDelivery('chat', id(unrelated), input.prompt)).toBeUndefined()
    const first = id(recurring)
    expect(restored.goalForDelivery('chat', first, input.prompt)).toMatchObject({ goalId: 'owner' })
    f.advance(60_000)
    restored.tick()
    expect(restored.goalForDelivery('chat', first, input.prompt)).toBeUndefined()
    expect(restored.goalForDelivery('chat', id(recurring), input.prompt)).toMatchObject({ goalId: 'owner' })
  })

  it('lets the bound check update its next occurrence without transferring a different schedule', () => {
    const f = fixture(), service = f.make()
    const work = { sessionId: 'chat', goalId: 'owner', workId: 'first', intentRevision: 0 }
    const input = { title: 'Check', prompt: 'Review', at: new Date(f.now()).toISOString(), every_ms: 60_000 }
    const owned = service.create('chat', 'initial', input, work)
    const other = service.create('chat', 'independent', input)
    service.tick()
    const next = { ...work, workId: 'second' }
    const edit = { action: 'update', expected_revision: 2, title: 'Renamed', prompt: input.prompt }
    service.update('chat', { ...edit, id: owned.id }, next)
    service.update('chat', { ...edit, id: other.id }, next)
    expect(service.goalForDelivery('chat', `schedule:${owned.id}:${f.now()}`, input.prompt)).toBeUndefined()
    f.advance(60_000)
    service.tick()
    const id = (task: { id: string }) => `schedule:${task.id}:${f.now()}`
    expect(service.goalForDelivery('chat', id(owned), edit.prompt)).toMatchObject({ workId: 'second' })
    expect(service.goalForDelivery('chat', id(other), edit.prompt)).toBeUndefined()
    service.update('chat', { ...edit, expected_revision: 4, id: owned.id }, { ...work, intentRevision: 1 })
    expect(service.goalForDelivery('chat', id(owned), edit.prompt)).toBeUndefined()
  })

  it('never lets an unbound update acquire another timer or revive a stopped owner', () => {
    const f = fixture(), service = f.make()
    const input = { title: 'Check', prompt: 'Review', at: new Date(f.now()).toISOString() }
    const work = { sessionId: 'chat', goalId: 'owner', workId: 'first', intentRevision: 0 }
    const own = service.create('chat', 'own', input, work)
    const other = service.create('chat', 'other', input)
    const stopped = service.create('chat', 'stopped', input, work)
    const edit = { action: 'update', expected_revision: 1, prompt: 'Revised' }
    const permit = vi.fn(() => true)
    service.update('chat', { ...edit, id: other.id }, undefined, permit)
    service.update('chat', { ...edit, id: stopped.id }, { ...work, goalId: 'unrelated' }, permit)
    expect(permit).not.toHaveBeenCalled()
    service.update('chat', { ...edit, id: own.id }, undefined, () => false)
    service.tick()
    for (const task of [own, other, stopped]) {
      expect(service.goalForDelivery('chat', `schedule:${task.id}:${f.now()}`, edit.prompt)).toBeUndefined()
    }
  })

  it('persists schedules and coalesces offline occurrences once without replaying accepted delivery', () => {
    const f = fixture(), first = f.make()
    const task = first.create('chat', 'call', { title: 'Report', prompt: 'Write the report', at: '2026-11-06T10:01:00Z', every_ms: 60_000 })
    first.shutdown(); f.advance(8 * 60_000)
    const restarted = f.make(); restarted.tick(); restarted.tick()
    expect(f.delivered).toHaveBeenCalledOnce()
    expect(f.delivered.mock.calls[0]![1]).toBe(`schedule:${task.id}:${task.nextRunAt}`)
    expect(restarted.list('chat')[0]).toMatchObject({ status: 'active', nextRunAt: Date.parse('2026-11-06T10:09:00Z'), lastDelivery: { deliveredAt: f.now() } })
    expect(restarted.list('foreign')).toEqual([])
  })

  it('checks revisions and scopes for updates, pauses and explicit deletion', () => {
    const f = fixture(), service = f.make()
    const task = service.create('chat', 'call', { title: 'Once', prompt: 'Task', at: '2026-11-06T10:01:00Z' })
    expect(() => service.update('foreign', { id: task.id, expected_revision: 1, action: 'delete' })).toThrow('not_found')
    service.update('chat', { id: task.id, expected_revision: 1, action: 'pause' }); f.advance(120_000); service.tick()
    expect(f.delivered).not.toHaveBeenCalled()
    expect(() => service.update('chat', { id: task.id, expected_revision: 1, action: 'resume' })).toThrow('revision_changed')
    service.update('chat', { id: task.id, expected_revision: 2, action: 'resume' }); service.tick()
    expect(service.list('chat')[0]).toMatchObject({ status: 'delivered' })
    expect(service.update('chat', { id: task.id, expected_revision: 4, action: 'delete' })).toEqual({ deleted: true, id: task.id })
    expect(service.list('chat')).toEqual([])
  })

  it('does not overwrite a pause during delivery or dispatch another withdrawn row from the same tick', () => {
    const f = fixture(), service = f.make()
    const input = { title: 'Once', prompt: 'Task', at: '2026-11-06T10:01:00Z' }
    const a = service.create('chat', 'a', input), b = service.create('chat', 'b', input)
    f.delivered.mockImplementationOnce(() => {
      for (const { id, revision } of [a, b]) service.update('chat', { id, action: 'pause', expected_revision: revision })
    })
    f.advance(60_000)
    service.tick()
    expect(f.delivered).toHaveBeenCalledOnce()
    expect(service.list().map(task => task.status)).toEqual(['paused', 'paused'])
  })

  it('preserves an unsupported task without blocking valid schedules in other chats', () => {
    const f = fixture(), service = f.make()
    const invalid = service.create('future-chat', 'future', { title: 'Future', prompt: 'Retain', at: '2026-11-06T10:01:00Z' })
    const valid = service.create('chat', 'valid', { title: 'Report', prompt: 'Run', at: '2026-11-06T10:01:00Z' })
    const stored = JSON.stringify({ ...invalid, futureField: 'preserve' })
    f.db.prepare('UPDATE scheduled_tasks SET document_json=? WHERE id=?').run(stored, invalid.id)
    f.advance(60_000); service.tick()
    expect(f.delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: valid.id }), expect.any(String), expect.objectContaining({ catchUp: false }))
    expect(service.list('chat')[0]).toMatchObject({ status: 'delivered' })
    expect(() => service.list('future-chat')).toThrow('storage_unsupported')
    expect(f.db.prepare('SELECT document_json FROM scheduled_tasks WHERE id=?').get(invalid.id)).toEqual({ document_json: stored })
    expect(f.onError).toHaveBeenCalled()
  })

  it('isolates a future-format row when creating, retrying or updating another task in the same chat', () => {
    const f = fixture(), service = f.make()
    const input = { title: 'Report', prompt: 'Write it', at: '2026-11-06T10:01:00Z' }
    const future = service.create('chat', 'future', input)
    const stored = JSON.stringify({ ...future, futureField: 'preserve' })
    f.db.prepare('UPDATE scheduled_tasks SET document_json=? WHERE id=?').run(stored, future.id)
    const task = service.create('chat', 'new', input)
    expect(service.create('chat', 'new', input)).toEqual(task)
    expect(service.update('chat', { id: task.id, expected_revision: task.revision, action: 'pause' }))
      .toMatchObject({ id: task.id, status: 'paused' })
    expect(() => service.create('chat', 'future', input)).toThrow('storage_unsupported')
    expect(() => service.update('chat', { id: future.id, expected_revision: 1, action: 'delete' })).toThrow('storage_unsupported')
    expect(f.db.prepare('SELECT document_json FROM scheduled_tasks WHERE id=?').get(future.id)).toEqual({ document_json: stored })
  })

  it('uses the requested local time and preserves a failed enqueue for inspection', () => {
    const f = fixture(), service = f.make()
    const task = service.create('chat', 'daily', { title: 'Evening', prompt: 'Check', daily: { time: '18:01', time_zone: 'Asia/Hong_Kong', weekdays: [5] } })
    expect(task.nextRunAt).toBe(Date.parse('2026-11-06T10:01:00Z'))
    f.delivered.mockImplementationOnce(() => { throw new Error('session unavailable') })
    f.advance(60_000); service.tick()
    expect(service.list('chat')[0]).toMatchObject({ status: 'paused', lastError: expect.stringContaining('session unavailable'), prompt: 'Check' })
    expect(f.onError).toHaveBeenCalledOnce()
  })

  it('does not deliver twice on a repeated DST clock time and does not overwrite future storage fields', () => {
    const f = fixture(), service = f.make()
    f.advance(Date.parse('2026-11-01T05:29:00Z') - f.now())
    const task = service.create('chat', 'dst', { title: 'Daily', prompt: 'Check', daily: { time: '01:30', time_zone: 'America/New_York' } })
    expect(task.nextRunAt).toBe(Date.parse('2026-11-01T05:30:00Z'))
    f.advance(60_000); service.tick()
    expect(service.list('chat')[0]!.nextRunAt).toBe(Date.parse('2026-11-02T06:30:00Z'))
    const before = JSON.stringify({ ...service.list('chat')[0]!, futureField: 'preserve' })
    f.db.prepare('UPDATE scheduled_tasks SET document_json=? WHERE id=?').run(before, task.id)
    expect(() => service.list('chat')).toThrow('storage_unsupported')
    expect(f.db.prepare('SELECT document_json FROM scheduled_tasks WHERE id=?').get(task.id)).toEqual({ document_json: before })
  })

  it('retries a transient queue error using the original occurrence and delivery identity', () => {
    const f = fixture(), service = f.make()
    const task = service.create('chat', 'reminder', { title: '提醒', prompt: '执行', at: '2026-11-06T10:01:00Z' })
    f.advance(25 * 60_000)
    f.delivered.mockImplementationOnce(() => { throw new Error('queue busy') })
    service.tick()
    expect(service.list()[0]).toMatchObject({ status: 'active', nextRunAt: task.nextRunAt, lastError: expect.stringContaining('queue busy') })
    service.tick()
    expect(f.delivered).toHaveBeenCalledTimes(1)
    f.advance(5000)
    service.tick()
    expect(f.delivered.mock.calls[1]?.[1]).toBe(f.delivered.mock.calls[0]?.[1])
    expect(f.delivered.mock.calls[1]?.[2]).toEqual({ scheduledAt: task.nextRunAt, deliveredAt: f.now(), catchUp: true })
    expect(service.list()[0]?.lastError).toBeUndefined()
  })

  it('defers a resumed tick until the network grace period ends and detaches on shutdown', () => {
    vi.useFakeTimers()
    const f = fixture(), release = vi.fn(), afterResume = vi.fn()
    let resume!: () => void
    const service = new ScheduledTaskService({ database: () => f.db, now: f.now, deliver: f.delivered, onError: f.onError,
      subscribeResume: callback => { resume = callback; return release }, afterResume })
    try {
      service.start()
      service.create('chat', 'wake', { title: '提醒', prompt: '查看', at: '2026-11-06T10:01:00Z' })
      f.advance(3_600_000)
      resume()
      vi.advanceTimersByTime(2999)
      expect(f.delivered).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(f.delivered.mock.calls[0]?.[2]).toMatchObject({ catchUp: true })
      expect(afterResume).toHaveBeenCalledOnce()
    } finally { service.shutdown(); vi.useRealTimers() }
    expect(release).toHaveBeenCalledOnce()
  })

  it('coalesces missed intervals after two online samples and bounds offline settling', () => {
    vi.useFakeTimers()
    const f = fixture(), afterResume = vi.fn()
    let wake!: () => void, online = false
    const service = new ScheduledTaskService({ database: () => f.db, now: f.now, deliver: f.delivered, onError: f.onError, isOnline: () => online, wakeSettle: { intervalMs: 10, maxMs: 50 }, subscribeResume: callback => { wake = callback; return () => {} }, afterResume })
    try {
      service.start()
      service.create('chat', 'periodic', { title: '检查', prompt: '只读', at: '2026-11-06T10:01:00Z', every_ms: 60000 })
      f.advance(3600000); wake()
      vi.advanceTimersByTime(20); service.tick()
      expect(f.delivered).not.toHaveBeenCalled()
      online = true; vi.advanceTimersByTime(10); expect(afterResume).not.toHaveBeenCalled()
      vi.advanceTimersByTime(10); expect(afterResume).toHaveBeenCalledOnce(); expect(f.delivered).toHaveBeenCalledOnce()
      online = false; wake(); vi.advanceTimersByTime(50); expect(afterResume).toHaveBeenCalledTimes(2)
      expect(f.delivered).toHaveBeenCalledOnce()
    } finally { service.shutdown(); vi.useRealTimers() }
  })

  it('creates, lists, pauses and deletes the same persisted schedule through the unified schedule tool', async () => {
    const database = new Database(':memory:')
    const service = installScheduledTaskService({ database: () => database, deliver: () => { throw new Error('No delivery expected') }, onError: error => { throw error } })
    let step = 0
    try {
      const core = createHarnessCore({ tools: createHbsScheduleTools(), model: { async *stream(request) {
        const names = request.tools.map(tool => tool.name)
        expect(names).toEqual(['schedule'])
        const task = service.list(request.sessionId)[0]
        const current = step++
        if (current === 4) {
          expect(service.list(request.sessionId)).toEqual([])
          yield { type: 'done' }; return
        }
        if (current === 3) expect(task?.status).toBe('paused')
        const args: JsonObject = current === 0
          ? { action: 'create', title: 'Report', prompt: 'Create report', at: new Date(Date.now() + 3_600_000).toISOString() }
          : current === 1
            ? { action: 'list' }
            : { action: current === 2 ? 'pause' : 'delete', id: task!.id, expected_revision: task!.revision }
        yield { type: 'tool_call', call: { id: `schedule-${current}`, name: 'schedule',
          arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } } })
      for await (const event of core.runTurn({ sessionId: 'scheduled', message: [{ type: 'text', text: 'Schedule a report, list it, pause it and remove it.' }] })) {
        expect(event.type).not.toBe('turn_failed')
        if (event.type === 'tool_result') expect(event.result.status).toBe('completed')
      }
      expect(step).toBe(5)
    } finally { service.shutdown(); database.close() }
  })
})
