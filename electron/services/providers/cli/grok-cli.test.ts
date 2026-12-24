// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createReasoningRuntimeConfig } from '@shared/runtime/reasoningRuntime'
import type { AIProvider, ChatChunk, ChatParams } from '../../ai/types'
import { resolveExternalAgentMainWorkspaceBinding } from '../../ai/external-agent-workspace-binding'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  spawn: spawnMock,
}))
vi.mock('./process-utils', async (importOriginal) => ({
  ...await importOriginal<typeof import('./process-utils')>(),
  resolveCliSpawnCommand: (name: string, args: string[]) => ({ command: name, args }),
}))
vi.mock('./runtime-locale-guard-port', () => ({
  createRuntimeProcessLocaleGuard: vi.fn(() => ({ env: { ...process.env } })),
  createRuntimeOutputDecoder: () => {
    const decoder = new TextDecoder()
    return { decode: (data: Uint8Array) => decoder.decode(data, { stream: true }), flush: () => decoder.decode() }
  },
}))

import { ModelFetcher } from '../catalog/model-fetcher'
import { CliDetector } from './cli-detector'
import { GrokBuildCliProvider, type GrokBuildToolPermissionRequester } from './grok-build-cli'
import {
  grokBuildSessionUpdateEnvelope,
  GrokBuildUsageTracker,
  grokBuildUsageChunk,
} from './grok-build-usage'

describe('Grok Build ACP history recovery', () => {
  interface AcpRequest { jsonrpc: '2.0'; id: string; method: string; params?: Record<string, unknown> }
  interface AcpReply { id: string | number; result?: unknown; error?: unknown }

  const temporaryRoots: string[] = []
  const systemPromptFingerprint = (value: string | undefined): string =>
    `sha256:${createHash('sha256').update(value?.trim() ?? '', 'utf8').digest('hex')}`

  function createAcpProcess(
    requests: AcpRequest[],
    options: {
      loadSucceeds?: boolean
      promptFails?: boolean
      finalResponseAtEof?: boolean
      modelMetadata?: boolean
      onPrompt?: (stdout: PassThrough) => void | Promise<void>
      onClientReply?: (reply: AcpReply) => void
    } = {},
  ) {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: 42_101, killed: false, kill: vi.fn(() => { proc.killed = true; return true }),
    })

    let stdinBuffer = ''
    proc.stdin.on('data', (chunk: Buffer | string) => {
      stdinBuffer += chunk.toString()
      while (true) {
        const newlineIndex = stdinBuffer.indexOf('\n')
        if (newlineIndex < 0) return
        const line = stdinBuffer.slice(0, newlineIndex).trim()
        stdinBuffer = stdinBuffer.slice(newlineIndex + 1)
        if (!line) continue
        const request = JSON.parse(line) as AcpRequest | AcpReply
        if (!('method' in request)) { options.onClientReply?.(request); continue }
        requests.push(request)
        const promptHandled = request.method === 'session/prompt' ? options.onPrompt?.(proc.stdout) : undefined
        const response = request.method === 'initialize'
          ? { result: options.modelMetadata === false ? {} : { _meta: { modelState: { currentModelId: 'grok-test' } } } }
          : request.method === 'session/load' && !options.loadSucceeds ? { error: { code: -32_000, message: 'unknown session' } }
          : request.method === 'session/load' ? { result: { models: { currentModelId: 'grok-test', availableModels: [] } } }
          : request.method === 'session/prompt' && options.promptFails ? { error: { code: -32_001, message: 'prompt rejected' } }
          : request.method === 'session/new' ? { result: { sessionId: 'fresh-session' } }
          : { result: request.method === 'session/prompt' ? { stopReason: 'end_turn' } : {} }
        const finalResponseAtEof = request.method === 'session/prompt' && options.finalResponseAtEof
        const respond = () => {
          proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, ...response })}${finalResponseAtEof ? '' : '\n'}`)
          if (finalResponseAtEof) proc.stdout.end()
        }
        if (promptHandled) void promptHandled.then(respond)
        else respond()
      }
    })
    return proc
  }

  function createBoundParams(): ChatParams {
    const parent = path.resolve('.tmp/test-artifacts/grok-build-cli-history')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, 'workspace-'))
    temporaryRoots.push(root)
    const workspacePath = path.join(root, 'workspace')
    fs.mkdirSync(workspacePath)
    const sessionId = 'grok-host-session'
    const resolution = resolveExternalAgentMainWorkspaceBinding({
      sessionId, selectors: [workspacePath],
      registeredWorkspaces: [{ id: 'workspace-test', path: workspacePath, sessionId }],
    })
    if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
    return {
      sessionId,
      cwd: resolution.binding.canonicalPath,
      hostWorkspacePath: resolution.binding.canonicalPath,
      hostWorkspaceBinding: resolution.binding,
      messages: [
        { role: 'user', content: 'old question' },
        { role: 'assistant', content: 'old answer' },
        { role: 'user', content: 'provider overlay\ncurrent model prompt' },
      ],
      rawUserContent: 'display text only',
    }
  }

  async function collect(provider: AIProvider, params: ChatParams): Promise<ChatChunk[]> {
    const sendMessage = provider.sendMessage
    if (!sendMessage) throw new Error('expected legacy chat Provider')
    const chunks: ChatChunk[] = []
    for await (const chunk of sendMessage.call(provider, params)) chunks.push(chunk)
    return chunks
  }

  beforeEach(() => { spawnMock.mockReset() })
  afterEach(() => {
    for (const root of temporaryRoots.splice(0).reverse()) fs.rmSync(root, { recursive: true, force: true })
  })

  it('keeps the CLI default-model attempt when initialization has no model metadata', async () => {
    const requests: AcpRequest[] = []
    spawnMock.mockImplementationOnce(() => createAcpProcess(requests, { modelMetadata: false }))
    const chunks = await collect(new GrokBuildCliProvider(), createBoundParams())
    expect(chunks.some(chunk => chunk.type === 'error')).toBe(false)
    expect(requests.find(request => request.method === 'session/new')?.params?._meta).not.toHaveProperty('modelId')
    expect(requests.filter(request => request.method === 'session/prompt')).toHaveLength(1)
  })

  it.each(['resume', 'changed-system', 'stale-token'] as const)('replays previously accepted 9 MiB output for %s without repeating the prompt', async scenario => {
    const original = 'x'.repeat(9 * 1024 * 1024 - 8) + 'END_TAIL'
    const params = createBoundParams()
    const firstRequests: AcpRequest[] = []
    spawnMock.mockImplementationOnce(() => createAcpProcess(firstRequests, { onPrompt(stdout) {
      for (let offset = 0; offset < original.length; offset += 3 * 1024 * 1024) stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: 'fresh-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: original.slice(offset, offset + 3 * 1024 * 1024) } },
      } }) + '\n')
    } }))
    const provider = new GrokBuildCliProvider()
    const first = await collect(provider, { ...params, messages: [{ role: 'user', content: 'First' }] })
    const received = first.filter(chunk => chunk.type === 'text').map(chunk => chunk.content).join('')
    expect(received).toBe(original)
    const requests: AcpRequest[] = []
    spawnMock.mockImplementationOnce(() => createAcpProcess(requests, { loadSucceeds: scenario !== 'stale-token' }))
    const second = await collect(provider, { ...params, ...(scenario === 'changed-system' ? { systemPrompt: 'Revised instruction' } : {}),
      messages: [{ role: 'user', content: 'First' }, { role: 'assistant', content: received }, { role: 'user', content: 'Next' }] })
    expect(second.some(chunk => chunk.type === 'error')).toBe(false)
    expect(requests.filter(request => request.method === 'session/prompt')).toHaveLength(1)
    const text = (requests.find(request => request.method === 'session/prompt')!.params!.prompt as Array<{ text: string }>)[0].text
    if (scenario === 'resume') expect(text).toBe('Next')
    else { expect(text).toContain(original); expect(text).toContain('First'); expect(text).toContain('Next') }
    expect(second.at(-1)?.type).toBe('done')
  })

  it('cancels a backpressured partial history frame without queuing the full body or replaying it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const requests: AcpRequest[] = []
    const proc = createAcpProcess(requests)
    const accept = proc.stdin.listeners('data')[0] as (chunk: Buffer | string) => void
    proc.stdin.removeAllListeners('data')
    let blocked = false
    proc.stdin.on('data', (chunk: Buffer | string) => {
      if (String(chunk).includes('"method":"session/prompt"')) { blocked = true; proc.stdin.pause(); return }
      accept(chunk)
    })
    spawnMock.mockReturnValueOnce(proc)
    const params = { ...createBoundParams(), messages: [{ role: 'user' as const, content: 'x'.repeat(9 * 1024 * 1024) }] }
    const provider = new GrokBuildCliProvider()
    try {
      const pending = collect(provider, params)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(blocked).toBe(true)
      expect(proc.stdin.writableLength).toBeLessThan(params.messages[0].content.length)
      provider.stop(params.sessionId)
      await vi.advanceTimersByTimeAsync(5000)
      const chunks = await pending
      expect(chunks.some(chunk => chunk.type === 'error')).toBe(false)
      expect(chunks.at(-1)?.type).toBe('done')
      expect(requests.filter(request => request.method === 'session/prompt')).toHaveLength(0)
      expect(spawnMock).toHaveBeenCalledOnce()
      expect(proc.kill).toHaveBeenCalledOnce()
      expect(provider.getSessionState()).toBeNull()
    } finally { provider.destroy(); proc.stdin.destroy(); vi.useRealTimers() }
  })

  it('sends escaped Unicode history through a real child stdin pipe with backpressure', async () => {
    const actual = await vi.importActual<typeof import('child_process')>('child_process')
    const original = '中文😀\n"\\'.repeat(700_000) + 'END_TAIL'
    const params = { ...createBoundParams(), messages: [{ role: 'user' as const, content: 'First' },
      { role: 'assistant' as const, content: original }, { role: 'user' as const, content: 'Next' }] }
    const expected = createHash('sha256').update(`User:\nFirst\n\nAssistant:\n${original}\n\nUser:\nNext`).digest('hex')
    const script = `const {createHash}=require('node:crypto');let buffered='';process.stdin.setEncoding('utf8');
      const emit=value=>process.stdout.write(JSON.stringify(value)+'\\n');
      process.stdin.on('data',chunk=>{process.stdin.pause();buffered+=chunk;for(;;){const end=buffered.indexOf('\\n');if(end<0)break;
        const request=JSON.parse(buffered.slice(0,end));buffered=buffered.slice(end+1);let result={};
        if(request.method==='initialize')result={_meta:{modelState:{currentModelId:'grok-test'}}};
        if(request.method==='session/new')result={sessionId:'pipe-session'};
        if(request.method==='session/prompt'){emit({jsonrpc:'2.0',method:'session/update',params:{sessionId:'pipe-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:createHash('sha256').update(request.params.prompt[0].text).digest('hex')}}}});result={stopReason:'end_turn'}};
        emit({jsonrpc:'2.0',id:request.id,result})}setTimeout(()=>process.stdin.resume(),1)})`
    const child = actual.spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'],
      env: { ELECTRON_RUN_AS_NODE: '1', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } })
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    spawnMock.mockReturnValueOnce(child)
    const provider = new GrokBuildCliProvider()
    try {
      const chunks = await collect(provider, params)
      expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([])
      expect(chunks.filter(chunk => chunk.type === 'text').map(chunk => chunk.content).join('')).toBe(expected)
      expect(spawnMock).toHaveBeenCalledOnce()
    } finally { provider.destroy(); if (child.exitCode === null && child.signalCode === null) child.kill(); await closed }
  }, 30_000)

  it('combines tool fields across incremental ACP updates and settles each call once', async () => {
    spawnMock.mockImplementationOnce(() => createAcpProcess([], {
      onPrompt(stdout) {
        const notify = (update: Record<string, unknown>, sessionId = 'fresh-session') => {
          stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }) + '\n')
        }
        notify({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Reading file', status: 'pending' })
        notify({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', name: 'read_file', status: 'in_progress', rawInput: { path: 'draft.txt' }, rawOutput: { text: 'partial' } })
        notify({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', rawInput: { path: 'final.txt' }, rawOutput: { text: 'contents' } })
        notify({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', rawOutput: 'unrelated' }, 'other-session')
        notify({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', rawInput: null, rawOutput: null })
        notify({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'failed', rawOutput: 'duplicate' })
      },
    }))
    const chunks = await collect(new GrokBuildCliProvider(), createBoundParams())
    expect(chunks.filter(chunk => chunk.type === 'tool_call')).toEqual([{
      type: 'tool_call', callId: 'call-1', content: '', toolName: 'read_file',
      arguments: { path: 'final.txt' }, argumentsJson: '{"path":"final.txt"}',
      executionProvenance: 'provider_observed', providerName: 'grok-build-cli',
    }])
    expect(chunks.filter(chunk => chunk.type === 'tool_result')).toEqual([expect.objectContaining({
      callId: 'call-1', success: true, result: expect.objectContaining({ output: { text: 'contents' } }),
    })])
  })

  it('answers ACP permission requests in-band without granting external execution authority', async () => {
    const replies: AcpReply[] = []
    let finishPrompt!: () => void
    const receivedReplies = new Promise<void>(resolve => { finishPrompt = resolve })
    const provider = new GrokBuildCliProvider()
    const params = createBoundParams()
    spawnMock.mockImplementationOnce(() => createAcpProcess([], {
      onClientReply(reply) { replies.push(reply); if (replies.length === 5) finishPrompt() },
      onPrompt(stdout) {
        const ask = (id: number, sessionId: string, options: unknown[]) => {
          stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission',
            params: { sessionId, toolCall: { toolCallId: 'call-1', title: 'Run command', kind: 'execute' }, options },
          }) + '\n')
        }
        const allow = { optionId: 'grant', name: 'Allow once', kind: 'allow_once' }
        const deny = { optionId: 'deny', name: 'Reject once', kind: 'reject_once' }
        ask(1, 'fresh-session', [allow, deny])
        ask(2, 'other-session', [allow, deny])
        ask(3, 'fresh-session', [allow])
        ask(4, 'fresh-session', [allow, { ...deny, optionId: 'grant' }])
        provider.stop(params.sessionId)
        ask(5, 'fresh-session', [allow, deny])
        return receivedReplies
      },
    }))
    const chunks = await collect(provider, params)
    expect(replies).toEqual([
      expect.objectContaining({ id: 1, result: { outcome: { outcome: 'selected', optionId: 'deny' } } }),
      ...[2, 3, 4, 5].map(id => expect.objectContaining({ id, result: { outcome: { outcome: 'cancelled' } } })),
    ])
    expect(chunks).toEqual([{ type: 'done', content: '' }])
  })

  it.each(['one-shot', 'mode-change', 'location-only'] as const)(
    'requires a genuine one-shot option and an identifiable command (%s)', async scenario => {
      const replies: AcpReply[] = []
      let finishPrompt!: () => void
      const receivedReply = new Promise<void>(resolve => { finishPrompt = resolve })
      const params = createBoundParams()
      const requestToolPermission = vi.fn(async () => 'allow_once' as const)
      spawnMock.mockImplementationOnce(() => createAcpProcess([], {
        onClientReply(reply) { replies.push(reply); finishPrompt() },
        onPrompt(stdout) {
          stdout.write(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fresh-session',
              update: { sessionUpdate: 'tool_call', toolCallId: 'call', title: 'Run tool', kind: 'execute',
                ...(scenario === 'location-only' ? { locations: [{ path: params.cwd }] } : { rawInput: { command: 'git status --short' } }) } },
          }) + '\n')
          stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'session/request_permission', params: {
              sessionId: 'fresh-session', toolCall: { toolCallId: 'call' }, options: [
                { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
                { optionId: 'enable-always-approve', name: 'Enable always-approve mode', kind: 'allow_once' },
                ...(scenario !== 'mode-change' ? [{ optionId: 'once', name: 'Run this command once', kind: 'allow_once' }] : []),
              ],
            },
          }) + '\n')
          return receivedReply
        },
      }))
      await collect(new GrokBuildCliProvider(undefined, { requestToolPermission }), params)
      if (scenario !== 'one-shot') {
        expect(requestToolPermission).not.toHaveBeenCalled()
        expect(replies).toEqual([expect.objectContaining({ id: 1, result: { outcome: { outcome: 'cancelled' } } })])
        return
      }
      expect(requestToolPermission).toHaveBeenCalledExactlyOnceWith({
        sessionId: params.sessionId, workspacePath: params.cwd,
        toolCall: { toolCallId: 'call', title: 'Run tool', kind: 'execute', rawInput: { command: 'git status --short' } },
        signal: expect.any(AbortSignal),
      })
      expect(replies).toEqual([expect.objectContaining({ id: 1, result: { outcome: { outcome: 'selected', optionId: 'once' } } })])
    })

  it.each(['changed', 'stopped', 'duplicate', 'settled'] as const)(
    'cancels native approval when the pending request is %s',
    async scenario => {
      const replies: AcpReply[] = []
      let finishPrompt!: () => void
      const receivedReply = new Promise<void>(resolve => { finishPrompt = resolve })
      let allow!: () => void
      const decision = new Promise<'allow_once'>(resolve => { allow = () => resolve('allow_once') })
      let permissionSignal: AbortSignal | undefined
      const provider = new GrokBuildCliProvider(undefined, {
        requestToolPermission(input) { permissionSignal = input.signal; return decision },
      })
      const params = createBoundParams()
      const requests: AcpRequest[] = []
      spawnMock.mockImplementationOnce(() => createAcpProcess(requests, {
        onClientReply(reply) { replies.push(reply); finishPrompt() },
        onPrompt(stdout) {
          const update = () => stdout.write(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fresh-session',
              update: { sessionUpdate: 'tool_call_update', toolCallId: 'call', rawInput: { path: 'other.txt' } } },
          }) + '\n')
          if (scenario === 'changed') update()
          const ask = {
            jsonrpc: '2.0', id: 1, method: 'session/request_permission', params: {
              sessionId: 'fresh-session', toolCall: { toolCallId: 'call', rawInput: { path: 'original.txt' } },
              options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }],
            },
          }
          stdout.write(JSON.stringify(ask) + '\n')
          if (scenario === 'changed') update()
          else if (scenario === 'stopped') provider.stop(params.sessionId)
          else if (scenario === 'duplicate') stdout.write(JSON.stringify(ask) + '\n')
          allow()
          if (scenario === 'settled') stdout.write(JSON.stringify({ jsonrpc: '2.0', id: requests.at(-1)?.id, result: { stopReason: 'end_turn' } }) + '\n')
          return receivedReply
        },
      }))
      await collect(provider, params)
      if (scenario === 'settled') {
        expect(replies).not.toContainEqual(expect.objectContaining({ result: { outcome: { outcome: 'selected', optionId: 'once' } } }))
        return
      }
      expect(permissionSignal?.aborted).toBe(true)
      expect(replies).toEqual([expect.objectContaining({ id: 1, result: { outcome: { outcome: 'cancelled' } } })])
    },
  )

  it('asks again when Grok requests approval for a changed target after a previous decision', async () => {
    const replies: AcpReply[] = []
    let finishPrompt!: () => void
    const promptResult = new Promise<void>(resolve => { finishPrompt = resolve })
    const requestToolPermission = vi.fn<GrokBuildToolPermissionRequester>().mockResolvedValueOnce('reject').mockResolvedValueOnce('allow_once')
    const ask = (stdout: PassThrough, id: number, filePath: string) => stdout.write(JSON.stringify({
      jsonrpc: '2.0', id, method: 'session/request_permission', params: {
        sessionId: 'fresh-session', toolCall: { toolCallId: 'call', rawInput: { path: filePath } },
        options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Reject once', kind: 'reject_once' }],
      },
    }) + '\n')
    spawnMock.mockImplementationOnce(() => {
      const proc = createAcpProcess([], {
        onClientReply(reply) { replies.push(reply); if (reply.id === 1) ask(proc.stdout, 2, 'changed.txt'); else finishPrompt() },
        onPrompt(stdout) { ask(stdout, 1, 'original.txt'); return promptResult },
      })
      return proc
    })
    await collect(new GrokBuildCliProvider(undefined, { requestToolPermission }), createBoundParams())
    expect(requestToolPermission.mock.calls.map(([input]) => input.toolCall.rawInput)).toEqual([{ path: 'original.txt' }, { path: 'changed.txt' }])
    expect(replies).toEqual([
      expect.objectContaining({ id: 1, result: { outcome: { outcome: 'selected', optionId: 'deny' } } }),
      expect.objectContaining({ id: 2, result: { outcome: { outcome: 'selected', optionId: 'once' } } }),
    ])
  })

  it.each(['changed', 'stopped', 'duplicated'] as const)('cancels an approved reply still queued behind a write when the request is %s', async scenario => {
    const replies: AcpReply[] = []
    let finishPrompt!: () => void
    const promptResult = new Promise<void>(resolve => { finishPrompt = resolve })
    const params = createBoundParams()
    const requestToolPermission = vi.fn<GrokBuildToolPermissionRequester>().mockResolvedValue('allow_once')
    const provider = new GrokBuildCliProvider(undefined, { requestToolPermission })
    spawnMock.mockImplementationOnce(() => {
      let finishWrite!: () => void
      const proc = createAcpProcess([], {
        onClientReply(reply) { replies.push(reply); finishPrompt() },
        onPrompt(stdout) {
          const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/request_permission', params: {
            sessionId: 'fresh-session', toolCall: { toolCallId: 'call', rawInput: { path: 'original.txt' } },
            options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }],
          } }) + '\n'
          stdout.write(request)
          setImmediate(() => {
            if (scenario === 'stopped') provider.stop(params.sessionId)
            else if (scenario === 'duplicated') stdout.write(request)
            else stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
              sessionId: 'fresh-session', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call', rawInput: { path: 'changed.txt' } },
            } }) + '\n')
            finishWrite()
          })
          return promptResult
        },
      })
      const write = proc.stdin._write.bind(proc.stdin)
      vi.spyOn(proc.stdin, '_write').mockImplementation((chunk, encoding, done) => {
        if (!String(chunk).includes('"method":"session/prompt"')) return write(chunk, encoding, done)
        return write(chunk, encoding, (error) => { finishWrite = () => done(error) })
      })
      return proc
    })
    await collect(provider, params)
    expect(requestToolPermission).toHaveBeenCalledOnce()
    expect(replies).toEqual([{ jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'cancelled' } } }])
    expect(requestToolPermission.mock.calls[0]?.[0].signal.aborted).toBe(true)
  })

  it.each(['single', 'split'] as const)('preserves long text and thinking in %s notifications', async mode => {
    const original = 'a'.repeat(63_999) + '😀' + '中'.repeat(6000) + 'TAIL'
    spawnMock.mockImplementation(() => createAcpProcess([], {
      onPrompt(stdout) {
        const chunks = mode === 'single' ? [original] : [original.slice(0, 60_000), original.slice(60_000)]
        for (const sessionUpdate of ['agent_message_chunk', 'agent_thought_chunk']) {
          for (const value of chunks) stdout.write(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: 'fresh-session', update: { sessionUpdate, content: { type: 'text', text: value } } },
          }) + '\n')
        }
      },
    }))
    const chunks = await collect(new GrokBuildCliProvider(), {
      ...createBoundParams(), reasoningConfig: createReasoningRuntimeConfig({ apiProvider: 'xai', tier: 'high' }),
    })
    for (const type of ['text', 'thinking']) expect(chunks.filter(chunk => chunk.type === type).map(chunk => chunk.content).join('')).toBe(original)
    expect(chunks.at(-1)).toMatchObject({ type: 'done' })
  })

  it.each([1, 2, 3])('decodes UTF-8 when an emoji is split after byte %i', async split => {
    const original = '中文😀TAIL'
    spawnMock.mockImplementation(() => createAcpProcess([], {
      onPrompt(stdout) {
        const frame = Buffer.from(JSON.stringify({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: 'fresh-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: original } } },
        }) + '\n')
        const offset = frame.indexOf(Buffer.from('😀')) + split
        stdout.write(frame.subarray(0, offset))
        stdout.write(frame.subarray(offset))
      },
    }))
    const chunks = await collect(new GrokBuildCliProvider(), createBoundParams())
    expect(chunks.filter(chunk => chunk.type === 'text').map(chunk => chunk.content).join('')).toBe(original)
    expect(chunks.at(-1)).toMatchObject({ type: 'done' })
  })

  it('consumes a valid final response at EOF without a trailing newline', async () => {
    spawnMock.mockImplementation(() => createAcpProcess([], { finalResponseAtEof: true }))
    expect(await collect(new GrokBuildCliProvider(), createBoundParams())).toEqual([{ type: 'done', content: '' }])
  })

  it('still reports malformed JSON without replaying the prompt', async () => {
    spawnMock.mockImplementation(() => createAcpProcess([], { onPrompt: stdout => { stdout.write('{broken}\n') } }))
    const chunks = await collect(new GrokBuildCliProvider(), createBoundParams())
    expect(chunks.some(chunk => chunk.type === 'error')).toBe(true)
    expect(spawnMock).toHaveBeenCalledOnce()
  })

  it('creates a fresh session with full history when a persisted resume token is stale', async () => {
    const requests: AcpRequest[] = []
    spawnMock.mockImplementation(() => createAcpProcess(requests))
    const params = createBoundParams()
    const provider = new GrokBuildCliProvider()
    provider.restoreSessionState({
      provider: provider.name, backendType: 'grok_build', resumeToken: 'stale-session',
      workspacePath: params.hostWorkspacePath, systemPromptFingerprint: systemPromptFingerprint(params.systemPrompt),
    })

    await expect(collect(provider, params)).resolves.toEqual([{ type: 'done', content: '' }])
    expect(requests.map((request) => request.method)).toEqual(['initialize', 'session/load', 'session/new', 'session/prompt'])
    const promptRequest = requests.find((request) => request.method === 'session/prompt')
    expect(promptRequest?.params).toMatchObject({ sessionId: 'fresh-session' })
    expect(promptRequest?.params?.prompt).toEqual([{
      type: 'text', text: ['User:\nold question', 'Assistant:\nold answer', 'User:\nprovider overlay\ncurrent model prompt'].join('\n\n'),
    }])
    expect(provider.getSessionState()?.resumeToken).toBe('fresh-session')
  })

  it('sends the latest Provider-projected user bytes when an ACP session resumes', async () => {
    const requests: AcpRequest[] = []
    spawnMock.mockImplementation(() => createAcpProcess(requests, { loadSucceeds: true }))
    const params = createBoundParams()
    const provider = new GrokBuildCliProvider()
    provider.restoreSessionState({
      provider: provider.name, backendType: 'grok_build', resumeToken: 'live-session',
      workspacePath: params.hostWorkspacePath, systemPromptFingerprint: systemPromptFingerprint(params.systemPrompt),
    })

    await expect(collect(provider, params)).resolves.toEqual([{ type: 'done', content: '' }])
    expect(requests.map((request) => request.method)).toEqual(['initialize', 'session/load', 'session/prompt'])
    expect(requests.find((request) => request.method === 'session/prompt')?.params?.prompt).toEqual([{
      type: 'text', text: 'provider overlay\ncurrent model prompt',
    }])
  })

  it('starts a fresh full-history session when canonical system instructions change', async () => {
    const requests: AcpRequest[] = []
    spawnMock.mockImplementation(() => createAcpProcess(requests, { loadSucceeds: true }))
    const params = { ...createBoundParams(), systemPrompt: 'new canonical system instructions' }
    const provider = new GrokBuildCliProvider()
    provider.restoreSessionState({
      provider: provider.name, backendType: 'grok_build', resumeToken: 'old-instruction-session',
      workspacePath: params.hostWorkspacePath, systemPromptFingerprint: systemPromptFingerprint('old canonical system instructions'),
    })

    await expect(collect(provider, params)).resolves.toEqual([{ type: 'done', content: '' }])
    expect(requests.map((request) => request.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
    const prompt = requests.find((request) => request.method === 'session/prompt')?.params?.prompt as Array<{ text?: string }> | undefined
    expect(prompt?.[0]?.text).toContain('System:\nnew canonical system instructions')
    expect(prompt?.[0]?.text).toContain('User:\nold question')
    expect(provider.getSessionState()?.systemPromptFingerprint).toBe(systemPromptFingerprint(params.systemPrompt))
  })

  it.each([['mid', 'medium'], ['xhigh', 'xhigh']] as const)('applies %s effort to the runtime default model without selecting a model', async (tier, effort) => {
    const requests: AcpRequest[] = []
    spawnMock.mockImplementation(() => createAcpProcess(requests))
    const params = { ...createBoundParams(), reasoningConfig: createReasoningRuntimeConfig({ apiProvider: 'xai', backendType: 'grok_build', tier }) }
    const provider = new GrokBuildCliProvider()

    await expect(collect(provider, params)).resolves.toEqual([{ type: 'done', content: '' }])
    expect(requests.map((request) => request.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
    expect(requests.find((request) => request.method === 'session/new')?.params).toMatchObject({
      _meta: { modelId: 'grok-test', reasoningEffort: effort },
    })
    expect(spawnMock.mock.calls[0]?.[1]).not.toContain('--model')
  })

  it('sends the highest supported effort for an explicit Grok 4.7 model', async () => {
    const requests: AcpRequest[] = []
    spawnMock.mockImplementation(() => createAcpProcess(requests))
    const model = 'grok-4.7'
    const reasoningConfig = createReasoningRuntimeConfig({ backendType: 'grok_build', apiProvider: 'xai', model, tier: 'max' })
    const params = { ...createBoundParams(), model, reasoningConfig }
    await expect(collect(new GrokBuildCliProvider(), params)).resolves.toEqual([{ type: 'done', content: '' }])
    expect(requests.find(request => request.method === 'session/set_model')?.params).toMatchObject({
      modelId: model, _meta: { reasoningEffort: 'xhigh' },
    })
  })

  it('resets a resumed default-model session to Provider default before applying low effort', async () => {
    const requests: AcpRequest[] = []
    spawnMock.mockImplementation(() => createAcpProcess(requests, { loadSucceeds: true }))
    const params = createBoundParams()
    const provider = new GrokBuildCliProvider()

    await expect(collect(provider, { ...params, reasoningConfig: createReasoningRuntimeConfig({ apiProvider: 'xai', tier: 'high' }) })).resolves.toEqual([{ type: 'done', content: '' }])
    expect(requests.map((request) => request.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
    expect(requests.find((request) => request.method === 'session/new')?.params).toMatchObject({ _meta: { reasoningEffort: 'high' } })

    const offStart = requests.length
    await expect(collect(provider, { ...params, reasoningConfig: createReasoningRuntimeConfig({ apiProvider: 'xai', tier: 'off' }) })).resolves.toEqual([{ type: 'done', content: '' }])
    const offRequests = requests.slice(offStart)
    expect(offRequests.map((request) => request.method)).toEqual(['initialize', 'session/load', 'session/set_model', 'session/prompt'])
    expect(offRequests.find((request) => request.method === 'session/set_model')?.params).toEqual({ sessionId: 'fresh-session', modelId: 'grok-test', _meta: {} })

    const lowStart = requests.length
    await expect(collect(provider, { ...params, reasoningConfig: createReasoningRuntimeConfig({ apiProvider: 'xai', tier: 'low' }) })).resolves.toEqual([{ type: 'done', content: '' }])
    const lowRequests = requests.slice(lowStart)
    expect(lowRequests.map((request) => request.method)).toEqual(['initialize', 'session/load', 'session/set_model', 'session/prompt'])
    expect(lowRequests.find((request) => request.method === 'session/set_model')?.params).toEqual({ sessionId: 'fresh-session', modelId: 'grok-test', _meta: { reasoningEffort: 'low' } })
    expect(provider.getSessionState()?.resumeToken).toBe('fresh-session')
  })

  it('preserves >64,000-char ACP native tool inputs and outputs without truncation', async () => {
    const largeValue = `${'g'.repeat(70_000)}-end`
    spawnMock.mockImplementationOnce(() => createAcpProcess([], {
      onPrompt(stdout) {
        const notify = (update: Record<string, unknown>) => {
          stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fresh-session', update } }) + '\n')
        }
        notify({ sessionUpdate: 'tool_call', toolCallId: 'call-large', name: 'read_file', status: 'in_progress', rawInput: { content: largeValue } })
        notify({ sessionUpdate: 'tool_call_update', toolCallId: 'call-large', status: 'completed', rawOutput: { output: largeValue } })
      },
    }))
    const chunks = await collect(new GrokBuildCliProvider(), createBoundParams())
    expect(chunks.filter((chunk) => chunk.type === 'tool_call')).toEqual([expect.objectContaining({ callId: 'call-large', arguments: { content: largeValue } })])
    expect(chunks.filter((chunk) => chunk.type === 'tool_result')).toEqual([expect.objectContaining({ callId: 'call-large', success: true, result: expect.objectContaining({ output: { output: largeValue } }) })])
  })

  it('does not persist a fresh ACP session until its full-history prompt is confirmed', async () => {
    const requests: AcpRequest[] = []
    spawnMock.mockImplementationOnce(() => createAcpProcess(requests, { promptFails: true })).mockImplementationOnce(() => createAcpProcess(requests))
    const params = createBoundParams()
    const provider = new GrokBuildCliProvider()

    const failed = await collect(provider, params)
    expect(failed).toContainEqual({ type: 'error', content: 'prompt rejected' })
    expect(provider.getSessionState()).toBeNull()
    const firstTurnRequestCount = requests.length

    await expect(collect(provider, params)).resolves.toEqual([{ type: 'done', content: '' }])
    expect(requests.slice(firstTurnRequestCount).map((request) => request.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
    const retriedPrompt = requests.slice(firstTurnRequestCount).find((request) => request.method === 'session/prompt')
    expect(retriedPrompt?.params?.prompt).toEqual([{
      type: 'text', text: ['User:\nold question', 'Assistant:\nold answer', 'User:\nprovider overlay\ncurrent model prompt'].join('\n\n'),
    }])
  })
})

describe('Grok Build model discovery', () => {
  const liveOutput = 'You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.7-build-fast\n  - grok-4.6\n  - grok-4.5\n'
  let output = liveOutput
  let exitCode = 0

  beforeEach(() => {
    output = liveOutput
    exitCode = 0
    spawnMock.mockReset().mockImplementation((_name: string, args: string[]) => {
      const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() })
      queueMicrotask(() => {
        proc.stdout.end(args[0] === '--version' ? 'grok 1.0.34\n' : output)
        proc.emit('close', args[0] === '--version' ? 0 : exitCode)
      })
      return proc
    })
  })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('carries the authenticated CLI model list through the real catalog owner without a second command', async () => {
    const backend = await new CliDetector().detectOne('grok_build')
    const models = await new ModelFetcher().fetchAll({}, [backend])

    expect(backend).toMatchObject({ installed: true, available: true, authStatus: 'logged_in', version: '1.0.34' })
    expect(models['cli:grok_build']?.map(model => model.id)).toEqual(['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5'])
    expect(models['cli:grok_build'][0]).toMatchObject({
      displayName: 'grok-4.7', provider: 'xai', contextWindowStatus: 'unknown',
      contextWindowIdentity: { backendType: 'grok_build', productRoute: 'grok_build', model: 'grok-4.7', modelVersion: '1.0.34' },
    })
    expect(models['cli:grok_build'][0].contextWindow).toBeUndefined()
    expect(spawnMock.mock.calls.map(call => call.slice(0, 2))).toEqual([['grok', ['--version']], ['grok', ['models']]])
  })

  it('keeps refreshed CLI IDs independent from the xAI API catalog', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      data: [{ id: 'grok-api-only' }],
      models: [{ id: 'grok-api-only' }],
    })))
    const fetcher = new ModelFetcher()
    const first = await fetcher.fetchAll({ xai: { apiKey: 'fixture' } }, [await new CliDetector().detectOne('grok_build')])
    expect(first['api:xai'].map(model => model.id)).toEqual(['grok-api-only'])
    expect(first['cli:grok_build']?.map(model => model.id)).toContain('grok-4.7-build-fast')
    expect(first.xai).toEqual(first['api:xai'])

    output = 'You are using XAI_API_KEY.\r\n\r\nAvailable models:\r\n  - \u001b[32mcustom-grok\u001b[0m\r\n  - custom-grok\r\n'
    const refreshed = await fetcher.fetchAll({}, [await new CliDetector().detectOne('grok_build')])
    expect(refreshed['cli:grok_build']?.map(model => model.id)).toEqual(['custom-grok'])

    output = 'You are logged in with grok.com.\n\nAvailable models:\n'
    const empty = await fetcher.fetchAll({ xai: { apiKey: 'fixture' } }, [await new CliDetector().detectOne('grok_build')])
    expect(empty['cli:grok_build']).toEqual([])
    expect(empty['api:xai'].map(model => model.id)).toEqual(['grok-api-only'])
  })

  it.each([
    { sample: liveOutput, code: 1 },
    { sample: liveOutput.replace('You are logged in with grok.com.', 'You are not authenticated.'), code: 0 },
    { sample: 'Unrecognized status\n\nAvailable models:\n  - unavailable-model', code: 0 },
  ])('does not treat a catalog as proof that the CLI is ready: $code / $sample', async ({ sample, code }) => {
    output = sample; exitCode = code
    const backend = await new CliDetector().detectOne('grok_build')
    expect(backend.available).toBe(false)
    expect(await new ModelFetcher().fetchAll({}, [backend])).toEqual({})
  })
})

describe('grokBuildUsageChunk', () => {
  it.each([
    {
      name: 'live response_started',
      wire: { jsonrpc: '2.0', method: 'x.ai/session_notification', params: { sessionId: 'grok-session', update: { sessionUpdate: 'response_started', message_id: 'msg-started', model: 'grok-4', inputTokens: 10, cacheReadInputTokens: 60, cacheCreationInputTokens: 20 } } },
      expectedInput: 90, expectedScope: 'request', expectedLive: 90, expectedRequestSequence: 1, expectedProviderRequestId: 'msg-started', expectedEventSemantics: 'cumulative_snapshot',
    },
    {
      name: 'leader-wrapped response_completed',
      wire: { jsonrpc: '2.0', method: '_x.ai/session_notification', params: { method: 'x.ai/session_notification', params: { sessionId: 'grok-session', update: { sessionUpdate: 'response_completed', messageId: 'msg-completed', usage: { inputTokens: 20, outputTokens: 15, cacheReadInputTokens: 60, cacheCreationInputTokens: 10, reasoningTokens: 8 } } } } },
      expectedInput: 90, expectedScope: 'request', expectedLive: 90, expectedRequestSequence: 1, expectedProviderRequestId: 'msg-completed', expectedEventSemantics: 'final_snapshot',
    },
    {
      name: 'live turn_completed',
      wire: { jsonrpc: '2.0', method: 'x.ai/session_notification', params: { sessionId: 'grok-session', update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250, cachedReadTokens: 120, cacheCreationTokens: 20, reasoningTokens: 30 } } } },
      expectedInput: 200, expectedScope: 'turn', expectedLive: undefined, expectedRequestSequence: undefined, expectedProviderRequestId: undefined, expectedEventSemantics: undefined,
    },
  ])('unwraps the real Grok Build $name envelope', ({
    wire, expectedInput, expectedScope, expectedLive, expectedRequestSequence, expectedProviderRequestId, expectedEventSemantics,
  }) => {
    const envelope = grokBuildSessionUpdateEnvelope(wire)
    expect(envelope?.sessionId).toBe('grok-session')
    const chunk = new GrokBuildUsageTracker().usageChunk(envelope?.update)
    expect(chunk).toEqual(expect.objectContaining({
      type: 'metadata',
      meta: expect.objectContaining({
        providerUsage: expect.objectContaining({
          inputTokens: expectedInput, scope: expectedScope,
          ...(expectedLive !== undefined ? { liveContextTokens: expectedLive } : {}),
          ...(expectedRequestSequence !== undefined ? { requestSequence: expectedRequestSequence } : {}),
          ...(expectedProviderRequestId ? { providerRequestId: expectedProviderRequestId } : {}),
          ...(expectedEventSemantics ? { usageEventSemantics: expectedEventSemantics } : {}),
        }),
      }),
    }))
    if (expectedLive === undefined && chunk?.type === 'metadata') expect(chunk.meta.providerUsage).not.toHaveProperty('liveContextTokens')
    if (expectedRequestSequence === undefined && chunk?.type === 'metadata') {
      expect(chunk.meta.providerUsage).not.toHaveProperty('requestSequence')
      expect(chunk.meta.providerUsage).not.toHaveProperty('providerRequestId')
      expect(chunk.meta.providerUsage).not.toHaveProperty('usageEventSemantics')
    }
  })

  it('reconstructs full request input from response cache buckets', () => {
    const chunk = grokBuildUsageChunk({
      sessionUpdate: 'response_completed',
      usage: { inputTokens: 20, outputTokens: 15, cacheReadInputTokens: 60, cacheCreationInputTokens: 10, reasoningTokens: 8 },
    })
    expect(chunk).toEqual(expect.objectContaining({
      type: 'metadata',
      meta: expect.objectContaining({
        providerUsage: expect.objectContaining({ inputTokens: 90, outputTokens: 15, totalTokens: 105, reasoningTokens: 8, liveContextTokens: 90 }),
      }),
    }))
  })

  it('keeps turn-completed usage cumulative rather than a live prompt anchor', () => {
    const chunk = grokBuildUsageChunk({
      sessionUpdate: 'turn_completed',
      usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250, cachedReadTokens: 120, cacheCreationTokens: 20, reasoningTokens: 30 },
    })
    expect(chunk).toEqual(expect.objectContaining({
      type: 'metadata',
      meta: expect.objectContaining({
        providerUsage: expect.not.objectContaining({ liveContextTokens: expect.any(Number) }),
      }),
    }))
  })

  it('keeps started and completed snapshots on stable, ordered request identities', () => {
    const tracker = new GrokBuildUsageTracker()
    const chunks = [
      { sessionUpdate: 'response_started', message_id: 'msg-1', input_tokens: 10 },
      { sessionUpdate: 'response_completed', message_id: 'msg-1', usage: { input_tokens: 10, output_tokens: 5 } },
      { sessionUpdate: 'response_started', message_id: 'msg-2', input_tokens: 20 },
      { sessionUpdate: 'response_completed', usage: { input_tokens: 20, output_tokens: 7 } },
    ].map((update) => tracker.usageChunk(update))

    expect(chunks.map((chunk) => (chunk?.type === 'metadata' ? chunk.meta.providerUsage : undefined))).toEqual([
      expect.objectContaining({ requestSequence: 1, providerRequestId: 'msg-1', usageEventSemantics: 'cumulative_snapshot' }),
      expect.objectContaining({ requestSequence: 1, providerRequestId: 'msg-1', usageEventSemantics: 'final_snapshot' }),
      expect.objectContaining({ requestSequence: 2, providerRequestId: 'msg-2', usageEventSemantics: 'cumulative_snapshot' }),
      expect.objectContaining({ requestSequence: 2, providerRequestId: 'msg-2', usageEventSemantics: 'final_snapshot' }),
    ])
  })
})
