// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { summarizeSessionCacheUsage } from '@shared/chat/sessionCacheUsage'
import { mergeProviderMessageMetadata } from '@shared/providers/messageMetadataMerge'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  spawn,
}))
vi.mock('fs', async (original) => {
  const fs = await original<typeof import('fs')>()
  return {
    ...fs,
    existsSync: (file: import('fs').PathLike) =>
      String(file).endsWith('models_cache.json') ? false : fs.existsSync(file),
  }
})
vi.mock('./process-utils', async (original) => ({
  ...await original<typeof import('./process-utils')>(),
  resolveCliSpawnCommand: (command: string, args: string[]) => ({ command, args }),
}))
vi.mock('./host-managed-cli-runtime', () => ({
  createCodexHostManagedCliRuntime: () => ({ env: {}, cleanup: vi.fn() }),
}))
vi.mock('./runtime-locale-guard-port', () => ({
  createRuntimeProcessLocaleGuard: () => ({ env: {} }),
  createRuntimeOutputDecoder: () => ({ decode: (data: Buffer) => data.toString('utf8'), flush: () => '' }),
}))

import { ModelFetcher } from '../catalog/model-fetcher'
import { probeCodexAppServer } from './codex-app-server-preflight'
import { CodexAppServerTransport } from './codex-app-server-transport'
import { codexTokenUsageChunk } from './codex-usage'
import {
  discoverCodexNativeShellCapabilitiesAsync,
  type CodexWslCommandResult,
} from './windows-shell-discovery'

describe('Codex app-server probes and preflight', () => {
  function appServer() {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    })
    spawn.mockReturnValueOnce(proc)
    return proc
  }

  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('keeps the live model list when a later pipe error arrives during teardown', async () => {
    const proc = appServer()
    const result = new ModelFetcher({ maintainedCatalog: null }).fetchFromCliCache('codex')
    proc.stdout.write('{"id":"model-list-1","result":{}}\n')
    await Promise.resolve()
    proc.stdout.write('{"id":"model-list-2","result":{"data":[{"id":"live-probe-model"}]}}\n')
    expect(await result).toContainEqual(expect.objectContaining({ id: 'live-probe-model' }))
    expect(() => proc.stdin.emit('error', new Error('write EPIPE'))).not.toThrow()
    expect(proc.kill).toHaveBeenCalledOnce()
  })

  it('uses the catalog fallback when the app-server input pipe fails independently of child exit', async () => {
    const proc = appServer()
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const result = fetcher.fetchFromCliCache('codex')
    const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    expect(() => proc.stdin.emit('error', error)).not.toThrow()
    expect((await result).length).toBeGreaterThan(0)
    expect(proc.kill).toHaveBeenCalledOnce()
    expect(() => proc.stdin.emit('error', error)).not.toThrow()
    expect(proc.kill).toHaveBeenCalledOnce()
  })

  it('does not write initialized or model/list after a timed-out catalog handshake', async () => {
    vi.useFakeTimers()
    const proc = appServer()
    const writes = vi.spyOn(proc.stdin, 'write')
    const result = new ModelFetcher({ maintainedCatalog: null }).fetchFromCliCache('codex')
    await vi.runAllTimersAsync()
    await result
    proc.stdout.write('{"id":"model-list-1","result":{}}\n')
    await Promise.resolve()
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('settles the runtime probe on a stdin error and ignores a late initialize acknowledgement', async () => {
    const proc = appServer()
    const writes = vi.spyOn(proc.stdin, 'write')
    const result = probeCodexAppServer()
    proc.emit('spawn')
    expect(() => proc.stdin.emit('error', new Error('write EPIPE'))).not.toThrow()
    expect(await result).toMatchObject({ runtimeHealth: 'runtime_unavailable' })
    proc.stdout.write('{"id":"hbs-codex-preflight-initialize-1","result":{}}\n')
    expect(writes).toHaveBeenCalledTimes(1)
    expect(proc.kill).toHaveBeenCalledOnce()
  })

  it('keeps the successful preflight if its final initialized notification breaks the pipe', async () => {
    const proc = appServer()
    const result = probeCodexAppServer()
    proc.emit('spawn')
    proc.stdout.write('{"id":"hbs-codex-preflight-initialize-1","result":{}}\n')
    expect(proc.stdin.read().toString()).toContain('"method":"initialized"')
    expect(() => proc.stdin.emit('error', new Error('write EPIPE'))).not.toThrow()
    expect(await result).toMatchObject({ runtimeHealth: 'ready' })
    expect(proc.kill).toHaveBeenCalledOnce()
  })
})

describe('Codex app-server stdio transport', () => {
  function fixture() {
    const proc = new EventEmitter() as ChildProcess
    const stdout = new EventEmitter()
    const stdin = Object.assign(new EventEmitter(), { write: vi.fn((_text: string, callback: () => void) => { callback(); return true }) })
    Object.assign(proc, { stdout, stdin })
    const hooks = { onNotification: vi.fn(), onServerRequest: vi.fn(), onProtocolFatal: vi.fn(), onProtocolWarning: vi.fn() }
    const transport = new CodexAppServerTransport(proc, hooks)
    return { proc, stdout, stdin, hooks, transport }
  }

  it('receives large complete responses without a local frame ceiling', async () => {
    const { stdout, stdin, transport, hooks } = fixture()
    const pending = transport.request('thread/resume')
    const id = JSON.parse(stdin.write.mock.calls[0]![0]).id
    const result = { text: '正文😀'.repeat(200_000) }
    const bytes = Buffer.from(`${JSON.stringify({ id, result })}\n`)
    for (let offset = 0; offset < bytes.length; offset += 997) stdout.emit('data', bytes.subarray(offset, offset + 997))
    expect(await pending).toEqual(result)
    expect(hooks.onProtocolFatal).not.toHaveBeenCalled()
  })

  it('preserves Unicode across byte boundaries and notification ordering across lines', () => {
    const { stdout, hooks } = fixture()
    const messages = [{ method: 'item/agentMessage/delta', params: { delta: '中文😀' } }, { method: 'turn/completed' }]
    const bytes = Buffer.from(`${messages.map(message => JSON.stringify(message)).join('\r\n')}\n`)
    for (const byte of bytes) stdout.emit('data', Buffer.from([byte]))
    expect(hooks.onNotification.mock.calls.map(([message]) => message)).toEqual(messages)
  })

  it('keeps malformed-line diagnostics and closes pending requests on real transport failure', async () => {
    const { stdout, proc, transport, hooks } = fixture()
    stdout.emit('data', Buffer.from('not json\n'))
    expect(hooks.onProtocolWarning).toHaveBeenCalledOnce()
    const pending = transport.request('thread/resume')
    const rejected = expect(pending).rejects.toThrow('broken pipe')
    proc.emit('error', new Error('broken pipe'))
    await rejected
    expect(hooks.onProtocolFatal).toHaveBeenCalledOnce()
    stdout.emit('data', Buffer.from('{"method":"turn/completed"}\n'))
    expect(hooks.onNotification).not.toHaveBeenCalled()
  })

  it('rejects pending work on process close, including an incomplete frame', async () => {
    const { stdout, proc, transport, hooks } = fixture()
    const pending = transport.request('thread/resume')
    const rejected = expect(pending).rejects.toThrow('closed')
    stdout.emit('data', Buffer.from('{"id":'))
    proc.emit('close', 0)
    await rejected
    expect(hooks.onProtocolFatal).not.toHaveBeenCalled()
  })
})

describe('codexTokenUsageChunk', () => {
  it('replaces resumed usage after a counter reset and does not carry absent cache fields across snapshots', () => {
    const snapshot = (last: Record<string, number>, total: number) => {
      const chunk = codexTokenUsageChunk({ last, total: { inputTokens: total } }, { providerRequestId: 'turn' })
      if (chunk?.type !== 'metadata') throw new Error('Expected a usage notification')
      return { ...chunk.meta }
    }
    const resumed = snapshot({ inputTokens: 5000, cachedInputTokens: 4000, cacheWriteInputTokens: 100 }, 90000)
    const reset = snapshot({ inputTokens: 600 }, 600)
    const merged = mergeProviderMessageMetadata(resumed, reset)
    expect(merged?.providerUsage).toMatchObject({ liveContextTokens: 600, cumulative: { inputTokens: 600 } })
    expect(merged?.providerStats).not.toHaveProperty('cachedInputTokens')
    expect(merged?.providerStats).not.toHaveProperty('cacheWriteInputTokens')
    const zero = snapshot({ inputTokens: 700, cachedInputTokens: 0 }, 1300)
    const repeated = mergeProviderMessageMetadata(mergeProviderMessageMetadata(merged, zero), zero)
    expect(repeated?.providerUsage).toMatchObject({ liveContextTokens: 700, cumulative: { inputTokens: 1300 } })
    expect(summarizeSessionCacheUsage([resumed, reset, zero, repeated].map((meta, i) => ({
      id: String(i), role: 'assistant', meta,
    })))).toMatchObject({ cachedInputTokens: 0, cacheMeasuredInputTokens: 700, latest: { contextInput: 700 } })
  })

  it('preserves last and total usage including cache-write and reasoning subsets', () => {
    const chunk = codexTokenUsageChunk({
      last: { inputTokens: 100, cachedInputTokens: 60, cacheWriteInputTokens: 7, outputTokens: 20, reasoningOutputTokens: 8, totalTokens: 120 },
      total: { inputTokens: 300, cachedInputTokens: 180, cacheWriteInputTokens: 10, outputTokens: 70, reasoningOutputTokens: 25, totalTokens: 370 },
      modelContextWindow: 272_000,
    }, { providerRequestId: 'codex-turn-1' })

    expect(chunk).toEqual(expect.objectContaining({
      type: 'metadata',
      meta: expect.objectContaining({
        providerUsage: expect.objectContaining({
          scope: 'operation',
          providerRequestId: 'codex-turn-1',
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 60,
          cacheWriteInputTokens: 7,
          reasoningTokens: 8,
          liveContextTokens: 100,
          liveContextSemantics: 'current_request_input',
          cumulative: expect.objectContaining({ totalTokens: 370 }),
        }),
      }),
    }))
  })
})

describe('Windows shell discovery in-flight lifecycle', () => {
  const DISCOVERY_OPTIONS = {
    platform: 'win32' as const,
    env: {},
    gitBashCandidates: [] as readonly string[],
    msys2BashCandidates: [] as readonly string[],
    wslLauncherCandidates: [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe')] as readonly string[],
    cache: false,
  }

  it('singleflights concurrent discovery for the exact signature', async () => {
    let finish!: (result: CodexWslCommandResult) => void
    const runWslCommand = vi.fn(() => new Promise<CodexWslCommandResult>((resolve) => { finish = resolve }))

    const first = discoverCodexNativeShellCapabilitiesAsync({ ...DISCOVERY_OPTIONS, runWslCommand })
    const second = discoverCodexNativeShellCapabilitiesAsync({ ...DISCOVERY_OPTIONS, runWslCommand })
    await Promise.resolve()
    await Promise.resolve()
    expect(runWslCommand).toHaveBeenCalledOnce()

    finish({ status: 0, stdout: 'Ubuntu\n', stderr: '' })
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult).toEqual(secondResult)
    expect(firstResult.wsl.status).toBe('available')
  })

  it('clears a failed discovery flight so a later call retries', async () => {
    const runWslCommand = vi.fn()
      .mockRejectedValueOnce(new Error('temporary discovery failure'))
      .mockResolvedValueOnce({ status: 0, stdout: 'Ubuntu\n', stderr: '' })

    const failed = await discoverCodexNativeShellCapabilitiesAsync({ ...DISCOVERY_OPTIONS, runWslCommand })
    expect(failed.wsl.status).toBe('unavailable')

    const retried = await discoverCodexNativeShellCapabilitiesAsync({ ...DISCOVERY_OPTIONS, runWslCommand })
    expect(runWslCommand).toHaveBeenCalledTimes(2)
    expect(retried.wsl.status).toBe('available')
  })
})
