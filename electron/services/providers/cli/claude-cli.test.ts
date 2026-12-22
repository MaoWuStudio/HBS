// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  spawn: spawnMock,
}))

vi.mock('./runtime-locale-guard-port', () => ({
  createRuntimeProcessLocaleGuard: () => ({ env: {} }),
}))

vi.mock('./process-utils', async (importOriginal) => ({
  ...await importOriginal<typeof import('./process-utils')>(),
  resolveCliSpawnCommand: (command: string, args: string[]) => ({ command, args }),
  terminateChildProcess: vi.fn(),
}))

import type { ChatChunk, ChatParams } from '../../ai/types'
import { resolveExternalAgentMainWorkspaceBinding } from '../../ai/external-agent-workspace-binding'
import { issueSelectionAiProviderNativeToolPolicy } from '../../ai/provider-native-tool-policy'
import { subscribeSubagentCompletion, type SubagentCompletionEvent } from '../../notifications/workbench-notification-events'
import { ClaudeCodeCliProvider } from './claude-code'
import { ClaudeCodePersistentCliProvider } from './claude-code-persistent'
import { buildClaudeCliNativeToolPolicyArgs } from './claude-native-tool-policy'
import { ClaudeSubagentCompletionObserver } from './claude-subagent-completion'
import { claudeResultUsageChunk } from './claude-usage'
import { buildHostManagedCliSystemPrompt } from './host-managed-runtime'
import { formatWindowsCommandLine } from './process-utils'

function createBoundWorkspace(prefix: string, sessionId: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const resolution = resolveExternalAgentMainWorkspaceBinding({
    sessionId,
    selectors: [root],
    registeredWorkspaces: [{ id: `${sessionId}-workspace`, path: root, sessionId }],
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return {
    root,
    params: {
      sessionId,
      cwd: resolution.binding.canonicalPath,
      hostWorkspacePath: resolution.binding.canonicalPath,
      hostWorkspaceBinding: resolution.binding,
    } satisfies Pick<ChatParams, 'sessionId' | 'cwd' | 'hostWorkspacePath' | 'hostWorkspaceBinding'>,
  }
}

function makeFakeChildProcess(script: (proc: {
  stdout: PassThrough
  stderr: PassThrough
  emitClose: (code: number) => void
}) => void): ChildProcess {
  const emitter = new EventEmitter()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const proc = Object.assign(emitter, {
    stdin, stdout, stderr, pid: 4242, killed: false, kill: vi.fn(() => true),
  }) as unknown as ChildProcess

  queueMicrotask(() => {
    script({
      stdout,
      stderr,
      emitClose: (code) => {
        stdout.end()
        stderr.end()
        emitter.emit('close', code)
      },
    })
  })

  return proc
}

async function collectChunks(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

describe('ClaudeCodeCliProvider stream-json robustness', () => {
  let workspaceRoot = ''
  let workspaceParams: Pick<ChatParams, 'sessionId' | 'cwd' | 'hostWorkspacePath' | 'hostWorkspaceBinding'>

  beforeAll(() => {
    const bound = createBoundWorkspace('hbs-claude-robust-', 'claude-sess-robust')
    workspaceRoot = bound.root
    workspaceParams = bound.params
  })
  afterAll(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true })
  })
  beforeEach(() => {
    spawnMock.mockReset()
  })

  it('records non-JSON stdout lines as diagnostics instead of assistant text, and errors when exit 0 lacks a terminal result frame', async () => {
    spawnMock.mockImplementationOnce(() => makeFakeChildProcess(({ stdout, emitClose }) => {
      stdout.write('WARNING: transient node deprecation notice\n')
      emitClose(0)
    }))

    const provider = new ClaudeCodeCliProvider('claude-sonnet-4-5')
    const chunks = await collectChunks(provider.sendMessage({
      ...workspaceParams,
      messages: [{ role: 'user', content: 'Hello' }],
      externalAgentConfig: {
        runtimeId: 'claude_code',
        extendedThinking: true,
        effort: 'max',
        model: 'claude-sonnet-4-5',
      },
    }))

    const spawnedArgs = spawnMock.mock.calls[0]?.[1] as string[]
    const effortIdx = spawnedArgs.indexOf('--effort')
    expect(effortIdx).toBeGreaterThanOrEqual(0)
    expect(spawnedArgs[effortIdx + 1]).toBe('max')
    expect(chunks.filter((c) => c.type === 'text')).toEqual([])
    const errorChunk = chunks.find((c) => c.type === 'error')
    expect(errorChunk).toBeDefined()
    expect(errorChunk?.content).toContain('WARNING: transient node deprecation notice')
  })

  it('completes normally when a valid terminal result frame is received after non-JSON diagnostic noise', async () => {
    spawnMock.mockImplementationOnce(() => makeFakeChildProcess(({ stdout, emitClose }) => {
      stdout.write('Debugger attached.\n')
      stdout.write(`${JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Real assistant reply.' }] },
      })}\n`)
      stdout.write(`${JSON.stringify({
        type: 'result',
        is_error: false,
        session_id: 'cli-sess-ok',
        result: 'Real assistant reply.',
      })}\n`)
      emitClose(0)
    }))

    const provider = new ClaudeCodeCliProvider('claude-opus-4-7')
    const chunks = await collectChunks(provider.sendMessage({
      ...workspaceParams,
      messages: [{ role: 'user', content: 'Ping' }],
    }))

    expect(chunks.filter((c) => c.type === 'error')).toEqual([])
    expect(chunks.filter((c) => c.type === 'text').map((c) => c.content)).toEqual(['Real assistant reply.'])
    expect(chunks.at(-1)?.type).toBe('done')
  })
})

describe('Claude provider-native tool policy', () => {
  type SpawnProviderTestPort = { buildArgs(params: ChatParams): string[] }
  type PersistentProviderTestPort = {
    resolveBootstrapConfig(params: ChatParams): unknown
    buildProcessArgs(bootstrap: unknown): string[]
  }

  let testWorkspaceRoot = ''
  let testWorkspaceParams: Pick<ChatParams, 'sessionId' | 'cwd' | 'hostWorkspacePath' | 'hostWorkspaceBinding'>

  beforeAll(() => {
    const bound = createBoundWorkspace('hbs-claude-policy-cwd-', 'claude-policy-session')
    testWorkspaceRoot = bound.root
    testWorkspaceParams = bound.params
  })

  afterAll(() => {
    fs.rmSync(testWorkspaceRoot, { recursive: true, force: true })
  })

  function textOnlyParams(): ChatParams {
    return {
      ...testWorkspaceParams,
      messages: [{ role: 'user', content: 'Rewrite this sentence.' }],
      hostProviderNativeToolPolicy: issueSelectionAiProviderNativeToolPolicy(),
    }
  }

  function systemPromptArg(args: string[]): string {
    const index = args.findIndex((arg) => arg === '--system-prompt' || arg === '--append-system-prompt')
    return index >= 0 ? args[index + 1] ?? '' : ''
  }

  it('does not impose a hidden turn allowance in either CLI process mode', () => {
    const params: ChatParams = { ...testWorkspaceParams, messages: [{ role: 'user', content: 'Finish the task.' }] }
    const spawnProvider = new ClaudeCodeCliProvider() as unknown as SpawnProviderTestPort
    const persistentProvider = new ClaudeCodePersistentCliProvider() as unknown as PersistentProviderTestPort
    const invocations = [spawnProvider.buildArgs(params), persistentProvider.buildProcessArgs(persistentProvider.resolveBootstrapConfig(params))]
    for (const args of invocations) {
      expect(args).not.toContain('--max-turns')
      expect(args).toContain('--input-format')
      expect(args).not.toContain('--tools')
      expect(args).not.toContain('--no-session-persistence')
    }
  })

  it('passes --no-session-persistence only on native-tools-disabled turns and allows max effort on Claude 5 models', () => {
    const spawnProvider = new ClaudeCodeCliProvider('claude-sonnet-5') as unknown as SpawnProviderTestPort
    const persistentProvider = new ClaudeCodePersistentCliProvider('claude-sonnet-5') as unknown as PersistentProviderTestPort
    const claudeMaxEffort = { runtimeId: 'claude_code' as const, extendedThinking: true, effort: 'max' as const }
    const disabledParams: ChatParams = { ...textOnlyParams(), externalAgentConfig: claudeMaxEffort }
    const enabledParams: ChatParams = {
      ...testWorkspaceParams,
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
      externalAgentConfig: claudeMaxEffort,
    }

    const disabledSpawnArgs = spawnProvider.buildArgs(disabledParams)
    const disabledPersistentArgs = persistentProvider.buildProcessArgs(persistentProvider.resolveBootstrapConfig(disabledParams))
    expect(disabledSpawnArgs).toContain('--no-session-persistence')
    expect(disabledPersistentArgs).toContain('--no-session-persistence')

    const enabledSpawnArgs = spawnProvider.buildArgs(enabledParams)
    const enabledPersistentArgs = persistentProvider.buildProcessArgs(persistentProvider.resolveBootstrapConfig(enabledParams))
    expect(enabledSpawnArgs).not.toContain('--no-session-persistence')
    expect(enabledPersistentArgs).not.toContain('--no-session-persistence')
    expect(enabledSpawnArgs.slice(enabledSpawnArgs.indexOf('--effort'), enabledSpawnArgs.indexOf('--effort') + 2)).toEqual(['--effort', 'max'])
    expect(enabledPersistentArgs.slice(enabledPersistentArgs.indexOf('--effort'), enabledPersistentArgs.indexOf('--effort') + 2)).toEqual(['--effort', 'max'])
  })

  it('applies the empty-tools argument to spawn and persistent Claude runtimes', () => {
    const spawnProvider = new ClaudeCodeCliProvider() as unknown as SpawnProviderTestPort
    const persistentProvider = new ClaudeCodePersistentCliProvider() as unknown as PersistentProviderTestPort
    const params = textOnlyParams()
    const spawnArgs = spawnProvider.buildArgs(params)
    const bootstrap = persistentProvider.resolveBootstrapConfig(params)
    const persistentArgs = persistentProvider.buildProcessArgs(bootstrap)

    expect(spawnArgs).toContain('--tools')
    expect(spawnArgs[spawnArgs.indexOf('--tools') + 1]).toBe('')
    expect(spawnArgs).toContain('--strict-mcp-config')
    expect(spawnArgs).toContain('--setting-sources=')
    expect(spawnArgs[spawnArgs.indexOf('--mcp-config') + 1]).toBe('{"mcpServers":{}}')
    expect(systemPromptArg(spawnArgs)).toContain('All Claude-native tools are disabled')
    expect(systemPromptArg(spawnArgs)).not.toContain('official tools are available')
    expect(persistentArgs).toContain('--tools')
    expect(persistentArgs[persistentArgs.indexOf('--tools') + 1]).toBe('')
    expect(persistentArgs).toContain('--strict-mcp-config')
    expect(persistentArgs).toContain('--setting-sources=')
    expect(persistentArgs[persistentArgs.indexOf('--mcp-config') + 1]).toBe('{"mcpServers":{}}')
    expect(systemPromptArg(persistentArgs)).toContain('All Claude-native tools are disabled')
    expect(systemPromptArg(persistentArgs)).not.toContain('official tools are available')
  })

  it('keeps ordinary and forged-policy Claude turns tool-enabled', () => {
    const spawnProvider = new ClaudeCodeCliProvider() as unknown as SpawnProviderTestPort
    const ordinaryArgs = spawnProvider.buildArgs({
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
    })
    const forgedArgs = spawnProvider.buildArgs({
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
      hostProviderNativeToolPolicy: { mode: 'disabled', scope: 'selection-ai' },
    } as unknown as ChatParams)

    expect(ordinaryArgs).not.toContain('--tools')
    expect(ordinaryArgs).not.toContain('--strict-mcp-config')
    expect(forgedArgs).not.toContain('--tools')
    expect(forgedArgs).not.toContain('--strict-mcp-config')
  })

  it('uses distinct persistent bootstrap keys and a truthful text-only guard', () => {
    const persistentProvider = new ClaudeCodePersistentCliProvider() as unknown as PersistentProviderTestPort
    const ordinaryBootstrap = persistentProvider.resolveBootstrapConfig({
      ...testWorkspaceParams,
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
    })
    const textOnlyBootstrap = persistentProvider.resolveBootstrapConfig(textOnlyParams())
    const textOnlyGuard = buildHostManagedCliSystemPrompt({ nativeToolsDisabled: true })

    expect(JSON.stringify(ordinaryBootstrap)).not.toBe(JSON.stringify(textOnlyBootstrap))
    expect(textOnlyGuard).toContain('All Claude-native tools are disabled')
    expect(textOnlyGuard).not.toContain('official tools are available')
  })

  it('preserves the empty --tools value in Windows command-line formatting', () => {
    const commandLine = formatWindowsCommandLine(
      'C:\\Users\\test\\claude.cmd',
      buildClaudeCliNativeToolPolicyArgs(true),
    )
    expect(commandLine).toContain('--tools ""')
    expect(commandLine).toContain('--strict-mcp-config')
  })

  it('preserves >64,000-char Claude native tool inputs and outputs without truncation', async () => {
    const { ClaudeCliNativeToolEventProjector } = await import('./claude-cli-native-tool-events')
    const projector = new ClaudeCliNativeToolEventProjector('claude_code_cli')
    const largeText = `${'a'.repeat(70_000)}-tail`
    const callChunks = projector.projectAssistantContent([{
      type: 'tool_use',
      id: `call-${'id'.repeat(200)}`,
      name: 'Read',
      input: { content: largeText },
    }], false)
    expect(callChunks).toEqual([{
      type: 'tool_call',
      content: '',
      callId: `call-${'id'.repeat(200)}`,
      toolName: 'Read',
      arguments: { content: largeText },
      argumentsJson: JSON.stringify({ content: largeText }),
      executionProvenance: 'provider_observed',
      providerName: 'claude_code_cli',
    }])

    const resultChunks = projector.projectUserMessage({
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: `call-${'id'.repeat(200)}`,
          content: largeText,
        }],
      },
    })
    expect(resultChunks).toEqual([expect.objectContaining({
      type: 'tool_result',
      callId: `call-${'id'.repeat(200)}`,
      success: true,
      result: expect.objectContaining({ output: largeText }),
    })])
  })
})

describe('Claude runtime subagent completion observation', () => {
  it('publishes only a known agent task completion and retains its original HBS session', () => {
    const events: SubagentCompletionEvent[] = [], stop = subscribeSubagentCompletion((event) => events.push(event))
    try {
      const observer = new ClaudeSubagentCompletionObserver()
      const started = { type: 'system', subtype: 'task_started', session_id: 'claude-session', task_id: 'agent-one', task_type: 'local_agent' }
      observer.observe(started, 'hbs-parent')
      observer.observe({ ...started, task_type: 'local_bash', task_id: 'command-one' }, 'hbs-parent')
      const complete = { type: 'system', subtype: 'task_notification', session_id: 'claude-session', status: 'completed',
        summary: '  Task finished.  ', description: 'private task description', output_file: 'private/result' }
      observer.observe({ ...complete, task_id: 'command-one' }, 'another-parent')
      observer.observe({ ...complete, task_id: 'unknown' }, 'another-parent')
      observer.observe({ ...complete, task_id: 'agent-one' }, 'another-parent')
      observer.observe({ ...complete, task_id: 'agent-one' }, 'another-parent')
      expect(events).toEqual([{ sessionId: 'hbs-parent', id: JSON.stringify(['claude', 'claude-session', 'agent-one']), detail: 'Task finished.' }])
      expect(JSON.stringify(events)).not.toContain('private')
    } finally { stop() }
  })

  it('does not report failed, stopped, or abandoned tasks as completed', () => {
    const events: SubagentCompletionEvent[] = [], stop = subscribeSubagentCompletion((event) => events.push(event))
    try {
      const observer = new ClaudeSubagentCompletionObserver()
      for (const status of ['failed', 'stopped']) {
        observer.observe({ type: 'system', subtype: 'task_started', session_id: 'native', task_id: status, task_type: 'remote_agent' }, 'parent')
        observer.observe({ type: 'system', subtype: 'task_notification', session_id: 'native', task_id: status, status }, 'parent')
        observer.observe({ type: 'system', subtype: 'task_notification', session_id: 'native', task_id: status, status: 'completed' }, 'parent')
      }
      observer.observe({ type: 'system', subtype: 'task_started', session_id: 'native', task_id: 'discarded', task_type: 'local_agent' }, 'parent')
      observer.clear()
      observer.observe({ type: 'system', subtype: 'task_notification', session_id: 'native', task_id: 'discarded', status: 'completed' }, 'parent')
      expect(events).toEqual([])
    } finally { stop() }
  })
})

describe('claudeResultUsageChunk', () => {
  it('keeps CLI operation totals cumulative and cache buckets disjoint', () => {
    const chunk = claudeResultUsageChunk({
      uuid: 'claude-operation-1',
      usage: { input_tokens: 10, output_tokens: 8, cache_read_input_tokens: 40, cache_creation_input_tokens: 20 },
      modelUsage: {
        'claude-test': {
          inputTokens: 5, outputTokens: 8, cacheReadInputTokens: 40, cacheCreationInputTokens: 20,
          costUSD: 0.25, contextWindow: 200_000, maxOutputTokens: 32_000,
        },
      },
      total_cost_usd: 0.25,
    }, { source: 'claude_cli', model: 'claude-test' })

    expect(chunk).toEqual(expect.objectContaining({
      type: 'metadata',
      meta: expect.objectContaining({
        providerUsage: expect.objectContaining({
          scope: 'operation',
          providerRequestId: 'claude-operation-1',
          usageEventSemantics: 'final_snapshot',
          inputTokens: 70,
          outputTokens: 8,
          totalTokens: 78,
          cacheReadInputTokens: 40,
          cacheCreationInputTokens: 20,
          cumulative: expect.objectContaining({ inputTokens: 70 }),
          modelUsage: {
            'claude-test': expect.objectContaining({
              inputTokens: 65, costUsd: 0.25, contextWindowTokens: 200_000, maxOutputTokens: 32_000,
            }),
          },
        }),
      }),
    }))
    expect((chunk as Extract<typeof chunk, { type: 'metadata' }>)?.meta.providerUsage)
      .not.toHaveProperty('liveContextTokens')
  })
})
