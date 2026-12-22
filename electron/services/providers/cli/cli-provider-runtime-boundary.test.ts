// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'stream'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AIProvider, ChatChunk, ChatParams } from '../../ai/types'
import { ClaudeCodePersistentCliProvider } from './claude-code-persistent'
import { ClaudeCodeCliProvider } from './claude-code'
import { CodexCliProvider } from './codex-cli'
import { GrokBuildCliProvider } from './grok-build-cli'
import { resolveExternalAgentMainWorkspaceBinding } from '../../ai/external-agent-workspace-binding'
import { subscribeSubagentCompletion, type SubagentCompletionEvent } from '../../notifications/workbench-notification-events'

const spawnMock = vi.hoisted(() => vi.fn())
const temporaryRoots: string[] = []

function createImmediatelyClosedProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    pid: number
    killed: boolean
    kill: ReturnType<typeof vi.fn>
    ref: ReturnType<typeof vi.fn>
    unref: ReturnType<typeof vi.fn>
  }
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.pid = 42_001
  proc.killed = false
  proc.kill = vi.fn(() => {
    proc.killed = true
    return true
  })
  proc.ref = vi.fn(() => proc)
  proc.unref = vi.fn(() => proc)
  setImmediate(() => {
    proc.stdout.end()
    proc.stderr.end()
    proc.emit('close', 0, null)
  })
  return proc
}

function createPersistentClaudeProcess(sessionId: string, prompts: string[]) {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    pid: number
    killed: boolean
    kill: ReturnType<typeof vi.fn>
  }
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  // A zero pid prevents the Windows-only taskkill fallback from creating an
  // unrelated mocked spawn while this in-memory child is torn down.
  proc.pid = 0
  proc.killed = false
  proc.kill = vi.fn(() => {
    if (!proc.killed) {
      proc.killed = true
      queueMicrotask(() => proc.emit('close', 0, null))
    }
    return true
  })
  proc.stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      if (!line.trim()) continue
      const input = JSON.parse(line) as {
        message?: { content?: Array<{ text?: string }> }
      }
      prompts.push(input.message?.content?.[0]?.text ?? '')
      queueMicrotask(() => {
        proc.stdout.write(`${JSON.stringify({
          type: 'result',
          session_id: sessionId,
          is_error: false,
          result: 'ok',
        })}\n`)
      })
    }
  })
  return proc
}

function createCodexTurnStartRejectingProcess(input: {
  threadMethod: 'thread/start' | 'thread/resume'
  threadId: string
  observedThreadId: string
  requests: Array<Record<string, unknown>>
  reportStartedItem?: boolean
  rejectThread?: boolean
  closeBeforeTurnAcknowledgement?: boolean
}) {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    pid: number
    killed: boolean
    kill: ReturnType<typeof vi.fn>
  }
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.pid = 0
  proc.killed = false
  proc.kill = vi.fn(() => {
    if (!proc.killed) {
      proc.killed = true
      queueMicrotask(() => proc.emit('close', 0, null))
    }
    return true
  })
  proc.stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      if (!line.trim()) continue
      const request = JSON.parse(line) as Record<string, unknown>
      input.requests.push(request)
      if (typeof request.id !== 'string') continue
      if (request.method === 'initialize') {
        proc.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`)
      } else if (request.method === input.threadMethod) {
        if (input.rejectThread) {
          proc.stdout.write(`${JSON.stringify({
            id: request.id,
            error: { code: -32_000, message: 'synthetic thread/resume rejection' },
          })}\n`)
          continue
        }
        proc.stdout.write(`${JSON.stringify({
          id: request.id,
          result: {
            thread: { id: input.threadId },
            approvalPolicy: 'never',
            sandboxPolicy: { type: 'workspaceWrite' },
          },
        })}\n`)
      } else if (request.method === 'turn/start') {
        if (input.closeBeforeTurnAcknowledgement) {
          queueMicrotask(() => {
            proc.killed = true
            proc.emit('close', 1, null)
          })
          continue
        }
        proc.stdout.write(`${JSON.stringify({
          method: 'thread/started',
          params: { thread: { id: input.observedThreadId } },
        })}\n`)
        if (input.reportStartedItem) {
          proc.stdout.write(`${JSON.stringify({
            method: 'item/started',
            params: {
              threadId: input.threadId, turnId: 'unacknowledged-turn',
              item: { type: 'mcpToolCall', id: 'mcp-1', server: 'catalog', tool: 'lookup', arguments: {}, status: 'inProgress' },
            },
          })}\n`)
        }
        proc.stdout.write(`${JSON.stringify({
          id: request.id,
          error: { code: -32_000, message: 'synthetic turn/start rejection' },
        })}\n`)
      }
    }
  })
  return proc
}

function createCodexResumeBlockingProcess(input: {
  requests: Array<Record<string, unknown>>
  onResumeRequested: () => void
}) {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    pid: number
    killed: boolean
    kill: ReturnType<typeof vi.fn>
  }
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.pid = 0
  proc.killed = false
  proc.kill = vi.fn(() => {
    if (!proc.killed) {
      proc.killed = true
      queueMicrotask(() => proc.emit('close', 0, null))
    }
    return true
  })
  proc.stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      if (!line.trim()) continue
      const request = JSON.parse(line) as Record<string, unknown>
      input.requests.push(request)
      if (typeof request.id !== 'string') continue
      if (request.method === 'initialize') {
        proc.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`)
      } else if (request.method === 'thread/resume') {
        input.onResumeRequested()
      }
    }
  })
  return proc
}

function createClaudeResumeBlockingProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    pid: number
    killed: boolean
    kill: ReturnType<typeof vi.fn>
  }
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.pid = 0
  proc.killed = false
  proc.kill = vi.fn(() => {
    if (!proc.killed) {
      proc.killed = true
      proc.stderr.write('synthetic resume transport failure')
      proc.stdout.end()
      proc.stderr.end()
      queueMicrotask(() => proc.emit('close', 1, null))
    }
    return true
  })
  return proc
}

function createBoundWorkspace(sessionId = 'external-runtime-session') {
  const container = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-external-agent-cwd-'))
  temporaryRoots.push(container)
  const workspacePath = path.join(container, 'workspace')
  fs.mkdirSync(workspacePath)
  const resolution = resolveExternalAgentMainWorkspaceBinding({
    sessionId,
    selectors: [workspacePath],
    registeredWorkspaces: [{ id: 'workspace-test', path: workspacePath, sessionId }],
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return {
    container,
    workspacePath: resolution.binding.canonicalPath,
    binding: resolution.binding,
    params: {
      sessionId,
      cwd: resolution.binding.canonicalPath,
      hostWorkspacePath: resolution.binding.canonicalPath,
      hostWorkspaceBinding: resolution.binding,
    } satisfies Partial<ChatParams>,
  }
}

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    spawn: spawnMock,
  }
})

vi.mock('./host-managed-cli-runtime', () => ({
  createCodexHostManagedCliRuntime: vi.fn(() => ({
    env: { ...process.env },
    homePath: 'D:\\codex-home',
    isolationMode: 'native_user_runtime',
    serverName: 'test-codex-runtime',
    configArgs: [],
    shellDeveloperInstruction: 'Use the runtime-owned shell.',
    prepareShellCapabilities: async () => undefined,
    cleanup: vi.fn(),
  })),
}))

vi.mock('./runtime-locale-guard-port', () => ({
  createRuntimeProcessLocaleGuard: vi.fn((input?: { env?: NodeJS.ProcessEnv }) => ({
    env: { ...(input?.env ?? process.env) },
  })),
}))

async function collect(provider: AIProvider, params: ChatParams): Promise<ChatChunk[]> {
  const sendMessage = provider.sendMessage
  if (!sendMessage) throw new Error('expected legacy chat Provider')
  const chunks: ChatChunk[] = []
  for await (const chunk of sendMessage.call(provider, params)) chunks.push(chunk)
  return chunks
}

describe('CLI provider runtime boundary', () => {
  beforeEach(() => {
    spawnMock.mockReset()
  })

  afterEach(() => {
    for (const root of temporaryRoots.splice(0).reverse()) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['Codex CLI', () => new CodexCliProvider()],
    ['Claude CLI', () => new ClaudeCodeCliProvider()],
    ['persistent Claude CLI', () => new ClaudeCodePersistentCliProvider()],
    ['Grok Build CLI', () => new GrokBuildCliProvider()],
  ])('%s settles an already-aborted turn before process startup', async (_name, createProvider) => {
    const controller = new AbortController()
    controller.abort()

    await expect(collect(createProvider(), {
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
      signal: controller.signal,
    })).resolves.toEqual([{ type: 'done', content: '' }])
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('requires Codex to receive a Main-bound workspace path', async () => {
    const chunks = await collect(new CodexCliProvider(), {
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
      cwd: 'D:\\renderer-controlled',
    })

    expect(chunks).toEqual([
      { type: 'error', content: 'External agent runtime requires a current exact Main-bound workspace binding.' },
      { type: 'done', content: '' },
    ])
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it.each([
    ['Claude CLI', () => new ClaudeCodeCliProvider()],
    ['persistent Claude CLI', () => new ClaudeCodePersistentCliProvider()],
    ['Grok Build CLI', () => new GrokBuildCliProvider()],
  ])('%s rejects a renderer-only cwd before process startup', async (_name, createProvider) => {
    const chunks = await collect(createProvider(), {
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
      cwd: 'D:\\renderer-controlled',
    })

    expect(chunks).toEqual([
      { type: 'error', content: 'External agent runtime requires a current exact Main-bound workspace binding.' },
      { type: 'done', content: '' },
    ])
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it.each([
    ['Codex CLI', () => new CodexCliProvider()],
    ['Claude CLI', () => new ClaudeCodeCliProvider()],
    ['persistent Claude CLI', () => new ClaudeCodePersistentCliProvider()],
    ['Grok Build CLI', () => new GrokBuildCliProvider()],
  ])('%s starts from the same canonical path after its directory is replaced', async (_name, createProvider) => {
    const workspace = createBoundWorkspace()
    fs.rmSync(workspace.workspacePath, { recursive: true, force: false })
    fs.mkdirSync(workspace.workspacePath)
    spawnMock.mockImplementation(() => createImmediatelyClosedProcess())

    const chunks = await collect(createProvider(), {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
    })

    expect(spawnMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cwd: workspace.workspacePath }),
    )
    expect(chunks).not.toContainEqual({
      type: 'error',
      content: 'External agent runtime requires a current exact Main-bound workspace binding.',
    })
  })

  it.each([
    ['Codex CLI', () => new CodexCliProvider()],
    ['Claude CLI', () => new ClaudeCodeCliProvider()],
    ['persistent Claude CLI', () => new ClaudeCodePersistentCliProvider()],
    ['Grok Build CLI', () => new GrokBuildCliProvider()],
  ])('%s defers a missing cwd failure to process startup', async (_name, createProvider) => {
    const workspace = createBoundWorkspace()
    fs.rmSync(workspace.workspacePath, { recursive: true, force: false })
    spawnMock.mockImplementation(() => createImmediatelyClosedProcess())

    const chunks = await collect(createProvider(), {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
    })

    expect(spawnMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cwd: workspace.workspacePath }),
    )
    expect(chunks).not.toContainEqual({
      type: 'error',
      content: 'External agent runtime requires a current exact Main-bound workspace binding.',
    })
  })

  it.each([
    ['Codex CLI', () => new CodexCliProvider()],
    ['Claude CLI', () => new ClaudeCodeCliProvider()],
    ['persistent Claude CLI', () => new ClaudeCodePersistentCliProvider()],
    ['Grok Build CLI', () => new GrokBuildCliProvider()],
  ])('%s defers a same-path file cwd failure to process startup', async (_name, createProvider) => {
    const workspace = createBoundWorkspace()
    fs.rmSync(workspace.workspacePath, { recursive: true, force: false })
    fs.writeFileSync(workspace.workspacePath, 'not a directory')
    spawnMock.mockImplementation(() => createImmediatelyClosedProcess())

    const chunks = await collect(createProvider(), {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
    })

    expect(spawnMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cwd: workspace.workspacePath }),
    )
    expect(chunks).not.toContainEqual({
      type: 'error',
      content: 'External agent runtime requires a current exact Main-bound workspace binding.',
    })
  })

  it.each([
    ['Codex CLI', () => new CodexCliProvider()],
    ['Claude CLI', () => new ClaudeCodeCliProvider()],
    ['persistent Claude CLI', () => new ClaudeCodePersistentCliProvider()],
    ['Grok Build CLI', () => new GrokBuildCliProvider()],
  ])('%s does not treat a same-path junction retarget as a permission denial', async (_name, createProvider) => {
    const workspace = createBoundWorkspace()
    const outside = path.join(workspace.container, 'outside')
    fs.mkdirSync(outside)
    fs.rmSync(workspace.workspacePath, { recursive: true, force: false })
    fs.symlinkSync(outside, workspace.workspacePath, process.platform === 'win32' ? 'junction' : 'dir')
    spawnMock.mockImplementation(() => createImmediatelyClosedProcess())

    const chunks = await collect(createProvider(), {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
    })

    expect(spawnMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cwd: workspace.workspacePath }),
    )
    expect(chunks).not.toContainEqual({
      type: 'error',
      content: 'External agent runtime requires a current exact Main-bound workspace binding.',
    })
  })

  it('bootstraps full history when a config change rebuilds Claude without resume', async () => {
    const workspace = createBoundWorkspace('persistent-claude-history-session')
    const prompts: string[] = []
    const firstProcess = createPersistentClaudeProcess('claude-session-1', prompts)
    const secondProcess = createPersistentClaudeProcess('claude-session-2', prompts)
    const processes = [firstProcess, secondProcess]
    spawnMock.mockImplementation(() => {
      const proc = processes.shift()
      if (!proc) throw new Error('Unexpected extra Claude process spawn.')
      return proc
    })
    const provider = new ClaudeCodePersistentCliProvider()

    await collect(provider, {
      ...workspace.params,
      systemPrompt: 'Use the first runtime configuration.',
      messages: [{ role: 'user', content: 'Remember the durable prefix.' }],
    })
    expect(provider.getSessionState()?.resumeToken).toBe('claude-session-1')

    const rebuiltChunks = await collect(provider, {
      ...workspace.params,
      systemPrompt: 'Use the changed runtime configuration.',
      messages: [
        { role: 'user', content: 'Remember the durable prefix.' },
        { role: 'assistant', content: 'I will remember it.' },
        { role: 'user', content: 'What did I ask you to remember?' },
      ],
    })

    expect(spawnMock).toHaveBeenCalledTimes(2)
    expect(firstProcess.kill).toHaveBeenCalledWith('SIGTERM')
    expect(spawnMock.mock.calls[1]?.[1]).not.toContain('--resume')
    expect(prompts[1]).toContain('以下是到目前为止的对话记录')
    expect(prompts[1]).toContain('User: Remember the durable prefix.')
    expect(prompts[1]).toContain('Assistant: I will remember it.')
    expect(prompts[1]).toContain('User: What did I ask you to remember?')
    expect(prompts[1]).not.toBe('What did I ask you to remember?')
    expect(rebuiltChunks).toEqual(expect.arrayContaining([
      { type: 'text', content: 'ok' },
      { type: 'done', content: '' },
    ]))

    provider.destroy()
  })

  it('observes a native subagent finishing after the persistent parent turn has settled', async () => {
    const workspace = createBoundWorkspace('persistent-claude-child-completion')
    const proc = createPersistentClaudeProcess('native-parent', [])
    spawnMock.mockReturnValue(proc)
    const provider = new ClaudeCodePersistentCliProvider()
    const events: SubagentCompletionEvent[] = []
    const unsubscribe = subscribeSubagentCompletion((event) => events.push(event))
    try {
      await collect(provider, { ...workspace.params, messages: [{ role: 'user', content: 'Delegate the task.' }] })
      proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: 'child-one', session_id: 'native-parent' })}\n`)
      proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'child-one', status: 'completed',
        session_id: 'native-parent', summary: ' ', description: '  Child completed.  ', output_file: 'private/result' })}\n`)
      expect(events).toEqual([{ sessionId: 'persistent-claude-child-completion',
        id: JSON.stringify(['claude', 'native-parent', 'child-one']), detail: 'Child completed.' }])
    } finally { unsubscribe(); provider.destroy() }
  })

  it('does not persist a fresh Codex thread candidate when turn/start is rejected', async () => {
    const workspace = createBoundWorkspace('codex-fresh-rejected-turn')
    const requests: Array<Record<string, unknown>> = []
    const proc = createCodexTurnStartRejectingProcess({
      threadMethod: 'thread/start',
      threadId: 'fresh-thread-candidate',
      observedThreadId: 'fresh-observed-candidate',
      requests,
    })
    spawnMock.mockReturnValue(proc)
    const provider = new CodexCliProvider('gpt-test')

    const chunks = await collect(provider, {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Start a fresh Codex turn.' }],
    })

    expect(requests.map((request) => request.method)).toEqual([
      'initialize',
      'initialized',
      'thread/start',
      'turn/start',
    ])
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', content: 'synthetic turn/start rejection' }),
      { type: 'done', content: '' },
    ]))
    expect(provider.getSessionState()).toBeNull()
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it.each([
    'resume rejection', 'start rejection', 'start rejection after an item', 'close before acknowledgement',
  ] as const)('does not persist unconfirmed Codex candidates and retries only before dispatch (%s)', async (failure) => {
    const workspace = createBoundWorkspace('codex-resumed-rejected-turn')
    const resumeRequests: Array<Record<string, unknown>> = []
    const fallbackRequests: Array<Record<string, unknown>> = []
    const resumedProcess = createCodexTurnStartRejectingProcess({
      threadMethod: 'thread/resume',
      threadId: 'restored-thread',
      observedThreadId: 'resumed-observed-candidate',
      requests: resumeRequests,
      reportStartedItem: failure === 'start rejection after an item',
      rejectThread: failure === 'resume rejection',
      closeBeforeTurnAcknowledgement: failure === 'close before acknowledgement',
    })
    const fallbackProcess = createCodexTurnStartRejectingProcess({
      threadMethod: 'thread/start',
      threadId: 'fallback-thread-candidate',
      observedThreadId: 'fallback-observed-candidate',
      requests: fallbackRequests,
    })
    const processes = [resumedProcess, fallbackProcess]
    spawnMock.mockImplementation(() => {
      const proc = processes.shift()
      if (!proc) throw new Error('Unexpected extra Codex process spawn.')
      return proc
    })
    const provider = new CodexCliProvider('gpt-test')
    provider.restoreSessionState({
      provider: 'codex-cli',
      backendType: 'codex',
      model: 'gpt-test',
      resumeToken: 'restored-thread',
      workspacePath: workspace.workspacePath,
      runtimeHomePath: 'D:\\codex-home',
      runtimeIsolationMode: 'native_user_runtime',
      runtimeOwnerSessionId: 'codex-resumed-rejected-turn',
    })

    const chunks = await collect(provider, {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Resume the Codex turn.' }],
    })

    expect(resumeRequests.some((request) => request.method === 'thread/resume')).toBe(true)
    expect(resumeRequests.some((request) => request.method === 'turn/start')).toBe(failure !== 'resume rejection')
    expect(fallbackRequests.some((request) => request.method === 'thread/start')).toBe(failure === 'resume rejection')
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        content: failure === 'close before acknowledgement' ? 'Codex app-server closed' : 'synthetic turn/start rejection',
      }),
      { type: 'done', content: '' },
    ]))
    expect(provider.getSessionState()).toBeNull()
    if (failure !== 'close before acknowledgement') expect(resumedProcess.kill).toHaveBeenCalledWith('SIGTERM')
    if (failure === 'resume rejection') expect(fallbackProcess.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('does not start a fresh Codex process after the owning signal stops a resume', async () => {
    const workspace = createBoundWorkspace('codex-stopped-resume-turn')
    const requests: Array<Record<string, unknown>> = []
    let markResumeRequested!: () => void
    const resumeRequested = new Promise<void>((resolve) => {
      markResumeRequested = resolve
    })
    const resumedProcess = createCodexResumeBlockingProcess({
      requests,
      onResumeRequested: markResumeRequested,
    })
    spawnMock.mockImplementation(() => {
      if (spawnMock.mock.calls.length > 1) {
        throw new Error('A stopped Codex resume must not spawn a fallback process.')
      }
      return resumedProcess
    })
    const provider = new CodexCliProvider('gpt-test')
    provider.restoreSessionState({
      provider: 'codex-cli',
      backendType: 'codex',
      model: 'gpt-test',
      resumeToken: 'restored-thread',
      workspacePath: workspace.workspacePath,
      runtimeHomePath: 'D:\\codex-home',
      runtimeIsolationMode: 'native_user_runtime',
      runtimeOwnerSessionId: 'codex-stopped-resume-turn',
    })
    const controller = new AbortController()
    const completion = collect(provider, {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Resume until stopped.' }],
      signal: controller.signal,
    })
    await resumeRequested

    controller.abort()
    provider.stop()
    const chunks = await completion

    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(requests.some((request) => request.method === 'thread/resume')).toBe(true)
    expect(requests.some((request) => request.method === 'thread/start')).toBe(false)
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error' }),
      { type: 'done', content: '' },
    ]))
  })

  it('does not replay Claude history after the owning signal stops a resume', async () => {
    const workspace = createBoundWorkspace('claude-stopped-resume-turn')
    const resumedProcess = createClaudeResumeBlockingProcess()
    let markSpawned!: () => void
    const spawned = new Promise<void>((resolve) => {
      markSpawned = resolve
    })
    spawnMock.mockImplementation(() => {
      if (spawnMock.mock.calls.length > 1) {
        throw new Error('A stopped Claude resume must not spawn a history fallback process.')
      }
      markSpawned()
      return resumedProcess
    })
    const provider = new ClaudeCodeCliProvider('claude-test')
    provider.restoreSessionState({
      provider: 'claude-code-cli',
      backendType: 'claude_code',
      model: 'claude-test',
      resumeToken: 'restored-claude-session',
    })
    const controller = new AbortController()
    const completion = collect(provider, {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Resume until stopped.' }],
      signal: controller.signal,
    })
    await spawned

    controller.abort()
    provider.stop()
    const chunks = await completion

    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        content: expect.stringContaining('synthetic resume transport failure'),
      }),
      { type: 'done', content: '' },
    ]))
  })

  it.each(['completed', 'interrupted'] as const)('starts Codex app-server with a no-prompt workspace sandbox and streams native events through a %s turn', async (turnStatus) => {
    const workspace = createBoundWorkspace('codex-runtime-session')
    const proc = new EventEmitter() as EventEmitter & {
      stdin: PassThrough
      stdout: PassThrough
      stderr: PassThrough
      killed: boolean
      kill: ReturnType<typeof vi.fn>
    }
    proc.stdin = new PassThrough()
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.killed = false
    proc.kill = vi.fn(() => {
      if (!proc.killed) {
        proc.killed = true
        queueMicrotask(() => proc.emit('close', 0))
      }
      return true
    })
    const requests: Array<Record<string, unknown>> = []
    proc.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const request = JSON.parse(line) as Record<string, unknown>
        requests.push(request)
        if (typeof request.id !== 'string') continue
        if (request.method === 'initialize') {
          proc.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`)
        } else if (request.method === 'thread/start') {
          proc.stdout.write(`${JSON.stringify({
            id: request.id,
            result: {
              thread: { id: 'thread-1' },
              approvalPolicy: 'never',
              sandboxPolicy: { type: 'workspaceWrite' },
            },
          })}\n`)
        } else if (request.method === 'turn/start') {
          const scope = { threadId: 'thread-1', turnId: 'turn-1' }
          const tool = {
            id: 'mcp-1', type: 'mcpToolCall', server: 'catalog', tool: 'lookup',
            arguments: { id: 42 }, status: 'inProgress',
          }
          const terminal = { ...tool, status: 'completed', result: {
            content: [{ type: 'text', text: 'found' }],
            structuredContent: { count: 1 },
            _meta: { internal: 'provider-only' },
          }, durationMs: 12 }
          // An MCP item may start before the turn/start response arrives.
          proc.stdout.write(`${JSON.stringify({ method: 'item/started', params: { ...scope, item: tool } })}\n`)
          proc.stdout.write(`${JSON.stringify({ id: request.id, result: { turn: { id: 'turn-1' } } })}\n`)
          queueMicrotask(() => {
            const notifications = [
              { method: 'turn/completed', params: { threadId: scope.threadId, turn: { id: 'old-turn', status: 'completed' } } },
              { method: 'item/started', params: { ...scope, item: tool } },
              { method: 'item/mcpToolCall/progress', params: { ...scope, threadId: 'other-thread', itemId: tool.id, message: 'Wrong thread' } },
              { method: 'item/mcpToolCall/progress', params: { ...scope, turnId: 'old-turn', itemId: tool.id, message: 'Wrong turn' } },
              { method: 'item/mcpToolCall/progress', params: { ...scope, itemId: tool.id, message: 'Looking up record 42' } },
              { method: 'item/completed', params: { ...scope, item: terminal } },
              { method: 'item/completed', params: { ...scope, item: terminal } },
              { method: 'item/mcpToolCall/progress', params: { ...scope, itemId: tool.id, message: 'Late progress' } },
              { method: 'item/completed', params: { ...scope, item: {
                ...tool, id: 'mcp-failed', status: 'failed', error: { message: 'MCP unavailable' },
              } } },
              { method: 'item/started', params: { ...scope, item: { ...tool, id: 'mcp-pending' } } },
              { method: 'item/started', params: { item: {
                id: 'command-1',
                type: 'commandExecution',
                command: 'git status --short',
                cwd: 'D:\\HBS files',
              } } },
              { method: 'item/commandExecution/outputDelta', params: {
                itemId: 'command-1',
                delta: 'clean',
              } },
              { method: 'item/completed', params: { item: {
                id: 'command-1',
                type: 'commandExecution',
                status: 'completed',
                exitCode: 0,
                aggregatedOutput: 'clean',
              } } },
              { method: 'item/agentMessage/delta', params: {
                itemId: 'message-1',
                delta: 'Repository is clean.',
              } },
              { method: 'turn/completed', params: { threadId: scope.threadId, turn: { id: scope.turnId, status: turnStatus } } },
            ]
            for (const notification of notifications) {
              proc.stdout.write(`${JSON.stringify(notification)}\n`)
            }
          })
        }
      }
    })
    spawnMock.mockReturnValue(proc)

    const chunks = await collect(new CodexCliProvider('gpt-test'), {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
    })

    expect(spawnMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['app-server']),
      expect.objectContaining({ cwd: workspace.workspacePath, shell: false }),
    )
    const threadStart = requests.find((request) => request.method === 'thread/start')
    expect(threadStart?.params).toMatchObject({
      cwd: workspace.workspacePath,
      approvalPolicy: 'never',
      sandbox: 'workspace-write',
    })
    const turnStart = requests.find((request) => request.method === 'turn/start')
    expect(turnStart?.params).toMatchObject({
      cwd: workspace.workspacePath,
      approvalPolicy: 'never',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [workspace.workspacePath],
        networkAccess: false,
      },
    })
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'tool_call',
        toolName: 'codex_shell',
        executionProvenance: 'provider_observed',
      }),
      expect.objectContaining({
        type: 'tool_result',
        callId: 'command-1',
        success: true,
        executionProvenance: 'provider_observed',
      }),
      { type: 'text', content: 'Repository is clean.' },
      turnStatus === 'completed' ? { type: 'done', content: '' } : { type: 'error', content: 'Codex 本轮执行中断' },
    ]))
    const mcpChunks = chunks.filter(chunk => 'callId' in chunk && chunk.callId.startsWith('codex_mcp:'))
    const mcpCallIds = mcpChunks.filter(chunk => chunk.type === 'tool_call').map(chunk => chunk.callId)
    expect(new Set(mcpCallIds).size).toBe(3)
    expect(mcpChunks).toEqual([
      expect.objectContaining({
        type: 'tool_call', callId: mcpCallIds[0], toolName: 'Codex MCP (catalog/lookup)',
        arguments: { id: 42 }, executionProvenance: 'provider_observed',
      }),
      expect.objectContaining({
        type: 'tool_progress', callId: mcpCallIds[0], progress: { kind: 'codex_mcp', message: 'Looking up record 42' },
      }),
      expect.objectContaining({
        type: 'tool_result', callId: mcpCallIds[0], success: true, executionProvenance: 'provider_observed',
        result: expect.objectContaining({
          server: 'catalog', tool: 'lookup', content: [{ type: 'text', text: 'found' }],
          structuredContent: { count: 1 }, durationMs: 12,
        }),
      }),
      expect.objectContaining({ type: 'tool_call', callId: mcpCallIds[1] }),
      expect.objectContaining({
        type: 'tool_result', callId: mcpCallIds[1], success: false, error: 'MCP unavailable',
        result: expect.objectContaining({ error: 'MCP unavailable' }),
      }),
      expect.objectContaining({ type: 'tool_call', callId: mcpCallIds[2] }),
      expect.objectContaining({
        type: 'tool_result', callId: mcpCallIds[2], success: false,
        result: expect.objectContaining({ status: 'provider_outcome_unconfirmed' }),
      }),
    ])
    expect(JSON.stringify(chunks)).not.toContain('provider-only')
    expect(chunks.some(chunk => chunk.type === 'done')).toBe(turnStatus === 'completed')
  })

  it('denies Claude CLI control_request tool permission prompts in-band on stdin without hanging', async () => {
    const workspace = createBoundWorkspace('claude-control-request-session')
    const stdinObjects: Array<Record<string, unknown>> = []
    const proc = new EventEmitter() as EventEmitter & {
      stdin: PassThrough
      stdout: PassThrough
      stderr: PassThrough
      pid: number
      killed: boolean
      kill: ReturnType<typeof vi.fn>
    }
    proc.stdin = new PassThrough()
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.pid = 0
    proc.killed = false
    proc.kill = vi.fn(() => {
      proc.killed = true
      return true
    })
    proc.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const parsed = JSON.parse(line) as Record<string, unknown>
        stdinObjects.push(parsed)
        if (parsed.type === 'user') {
          queueMicrotask(() => {
            proc.stdout.write(`${JSON.stringify({
              type: 'control_request',
              request_id: 'perm-req-1',
              request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /' } },
            })}\n`)
          })
        } else if (parsed.type === 'control_response') {
          queueMicrotask(() => {
            proc.stdout.write(`${JSON.stringify({
              type: 'result',
              session_id: 'claude-control-1',
              is_error: false,
              result: 'Handled denial cleanly.',
            })}\n`)
            proc.stdout.end()
            proc.stderr.end()
            proc.emit('close', 0, null)
          })
        }
      }
    })
    spawnMock.mockReturnValue(proc)

    const chunks = await collect(new ClaudeCodeCliProvider('claude-sonnet-4-6'), {
      ...workspace.params,
      messages: [{ role: 'user', content: 'Run the check.' }],
    })

    expect(stdinObjects).toContainEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'perm-req-1',
        response: {
          behavior: 'deny',
          message: expect.stringContaining('headless HBS'),
        },
      },
    })
    expect(chunks).toEqual([
      { type: 'text', content: 'Handled denial cleanly.' },
      { type: 'done', content: '' },
    ])
  })

  it('falls back from a failed Claude --resume stdout is_error result to full history before visible output', async () => {
    const workspace = createBoundWorkspace('claude-resume-is-error-fallback')
    const capturedPrompts: string[] = []
    const createSingleTurnClaude = (payload: Record<string, unknown>) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough
        stdout: PassThrough
        stderr: PassThrough
        pid: number
        killed: boolean
        kill: ReturnType<typeof vi.fn>
      }
      proc.stdin = new PassThrough()
      proc.stdout = new PassThrough()
      proc.stderr = new PassThrough()
      proc.pid = 0
      proc.killed = false
      proc.kill = vi.fn(() => {
        proc.killed = true
        return true
      })
      proc.stdin.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n')) {
          if (!line.trim()) continue
          const parsed = JSON.parse(line) as { message?: { content?: Array<{ text?: string }> } }
          capturedPrompts.push(parsed.message?.content?.[0]?.text ?? '')
          queueMicrotask(() => {
            proc.stdout.write(`${JSON.stringify(payload)}\n`)
            proc.stdout.end()
            proc.stderr.end()
            proc.emit('close', 0, null)
          })
        }
      })
      return proc
    }
    spawnMock
      .mockReturnValueOnce(createSingleTurnClaude({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['No conversation found with session ID: stale-claude-session'],
      }))
      .mockReturnValueOnce(createSingleTurnClaude({
        type: 'result',
        is_error: false,
        session_id: 'fresh-claude-session',
        result: 'Recovered with full history.',
      }))

    const provider = new ClaudeCodeCliProvider('claude-sonnet-4-6')
    provider.restoreSessionState({
      provider: 'claude-code-cli',
      backendType: 'claude_code',
      model: 'claude-sonnet-4-6',
      resumeToken: 'stale-claude-session',
    })

    const chunks = await collect(provider, {
      ...workspace.params,
      messages: [
        { role: 'user', content: 'First turn question.' },
        { role: 'assistant', content: 'First turn answer.' },
        { role: 'user', content: 'Follow-up after stale session.' },
      ],
    })

    expect(spawnMock).toHaveBeenCalledTimes(2)
    expect(spawnMock.mock.calls[0]?.[1]).toContain('--resume')
    expect(spawnMock.mock.calls[1]?.[1]).not.toContain('--resume')
    expect(capturedPrompts[1]).toContain('First turn question.')
    expect(capturedPrompts[1]).toContain('Follow-up after stale session.')
    expect(provider.getSessionState()?.resumeToken).toBe('fresh-claude-session')
    expect(chunks).toEqual([
      { type: 'text', content: 'Recovered with full history.' },
      { type: 'done', content: '' },
    ])
  })
})
