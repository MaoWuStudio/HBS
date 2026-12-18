// SPDX-License-Identifier: MPL-2.0
import { mkdirSync, mkdtempSync, promises as fs, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CliDetectionCoordinator } from './cli-detection-coordinator'
import {
  parseClaudeAuthStatus,
  parseGrokModelsAuth,
  type CliDetectionResult,
} from './cli-detector'
import {
  classifyClaudeStatusFailure,
  classifyCodexStatusFailure,
  classifyGrokModelsFailure,
} from './cli-runtime-health'
import {
  CLI_RESOLUTION_CACHE_MAX_ENTRIES,
  CLI_RESOLUTION_CACHE_TTL_MS,
  clearCliSpawnCommandCache,
  getCliSpawnCommandCacheSnapshot,
  resolveCliSpawnCommand,
  resolveExplicitCliTimeoutMs,
  scheduleExplicitCliTimeout,
} from './process-utils'

describe('CliDetectionCoordinator', () => {
  function result(id: string, available = true): CliDetectionResult {
    return { id, name: id, installed: true, available, runtimeHealth: available ? 'ready' : 'auth_missing' }
  }

  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise })
    return { promise, resolve }
  }

  it('shares one in-flight probe across repeated forced and normal callers', async () => {
    const pending = deferred<CliDetectionResult[]>()
    const detector = { detectAll: vi.fn(() => pending.promise), detectOne: vi.fn() }
    const coordinator = new CliDetectionCoordinator(detector)

    const callers = Array.from({ length: 100 }, (_, index) => coordinator.detectAll({ force: index % 2 === 0 }))
    expect(detector.detectAll).toHaveBeenCalledOnce()

    pending.resolve([result('codex')])
    await expect(Promise.all(callers)).resolves.toHaveLength(100)
    expect(detector.detectAll).toHaveBeenCalledOnce()
  })

  it('reuses a recent startup probe for model discovery and expires it', async () => {
    let now = 1_000
    const detector = { detectAll: vi.fn(async () => [result('codex')]), detectOne: vi.fn() }
    const coordinator = new CliDetectionCoordinator(detector, { cacheTtlMs: 5_000, now: () => now })

    await coordinator.detectAll()
    await coordinator.detectAll()
    expect(detector.detectAll).toHaveBeenCalledOnce()

    now += 5_001
    await coordinator.detectAll()
    expect(detector.detectAll).toHaveBeenCalledTimes(2)
  })

  it('projects a fresh single-CLI result into a recent all-CLI snapshot', async () => {
    let now = 1_000
    const detector = {
      detectAll: vi.fn(async () => [result('codex', false), result('claude_code')]),
      detectOne: vi.fn(async () => result('codex', true)),
    }
    const coordinator = new CliDetectionCoordinator(detector, { cacheTtlMs: 5_000, now: () => now })

    await coordinator.detectAll()
    await coordinator.detectOne('codex')
    now += 1
    const projected = await coordinator.detectAll()

    expect(projected.find((entry) => entry.id === 'codex')?.available).toBe(true)
    expect(detector.detectAll).toHaveBeenCalledOnce()
  })

  it('coalesces repeated single-CLI probes and joins an all-CLI probe when available', async () => {
    const allPending = deferred<CliDetectionResult[]>()
    const detector = { detectAll: vi.fn(() => allPending.promise), detectOne: vi.fn(async () => result('codex')) }
    const coordinator = new CliDetectionCoordinator(detector)

    const allRequest = coordinator.detectAll({ force: true })
    const joinedSingles = Array.from({ length: 100 }, () => coordinator.detectOne('codex'))
    allPending.resolve([result('codex')])
    await allRequest
    await Promise.all(joinedSingles)
    expect(detector.detectOne).not.toHaveBeenCalled()

    const singlePending = deferred<CliDetectionResult>()
    detector.detectOne.mockImplementationOnce(() => singlePending.promise)
    const forcedSingles = Array.from({ length: 100 }, () => coordinator.detectOne('claude_code'))
    singlePending.resolve(result('claude_code'))
    await Promise.all(forcedSingles)
    expect(detector.detectOne).toHaveBeenCalledOnce()
  })
})

describe('Claude Code structured auth status parsing', () => {
  it('projects a Claude subscription without reading credential files', () => {
    expect(parseClaudeAuthStatus(JSON.stringify({
      loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max',
    }))).toEqual({ authType: 'subscription', authStatus: 'logged_in', subscriptionType: 'max' })
  })

  it('projects an API key explicitly', () => {
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'api_key' })))
      .toEqual({ authType: 'api_key', authStatus: 'api_key' })
  })

  it('treats a valid logged-out response as auth_missing data', () => {
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: false, authMethod: 'none' })))
      .toEqual({ authType: 'none', authStatus: 'none' })
  })

  it('rejects an unrecognized success payload', () => {
    expect(parseClaudeAuthStatus('{"authMethod":"claude.ai"}')).toBeNull()
  })
})

describe('Grok Build models preflight auth parsing', () => {
  it('projects an authenticated Grok account', () => {
    expect(parseGrokModelsAuth('You are logged in with grok.com.\n\nDefault model: grok-4.5'))
      .toEqual({ authType: 'oauth', authStatus: 'logged_in' })
  })

  it('projects an unauthenticated ACP runtime without treating it as broken', () => {
    expect(parseGrokModelsAuth('You are not authenticated.\n\nDefault model: grok-4.5'))
      .toEqual({ authType: 'none', authStatus: 'none' })
  })
})

describe('Codex CLI runtime health classification', () => {
  it('treats a config schema mismatch as config_invalid', () => {
    expect(classifyCodexStatusFailure(`
      Error loading configuration: unknown variant \`max\`, expected one of
      none, minimal, low, medium, high, xhigh in C:\\Users\\test\\.codex\\config.toml
    `)).toMatchObject({ runtimeHealth: 'config_invalid' })
  })

  it('distinguishes an older CLI that lacks login status', () => {
    expect(classifyCodexStatusFailure('error: unrecognized subcommand status\nUsage: codex login'))
      .toMatchObject({ runtimeHealth: 'protocol_incompatible' })
  })

  it('does not invent readiness for an unclassified command failure', () => {
    expect(classifyCodexStatusFailure('process exited with status 1')).toEqual({
      runtimeHealth: 'runtime_unavailable',
      healthMessage: 'process exited with status 1',
    })
  })

  it('bounds provider-owned diagnostics before projecting them to the renderer', () => {
    const projection = classifyCodexStatusFailure('x'.repeat(1_000))
    expect(projection.healthMessage).toHaveLength(500)
  })
})

describe('Claude Code CLI runtime health classification', () => {
  it('distinguishes a CLI version that lacks the structured auth command', () => {
    expect(classifyClaudeStatusFailure('error: unknown command auth\nUsage: claude'))
      .toMatchObject({ runtimeHealth: 'protocol_incompatible' })
  })

  it('does not turn an arbitrary auth command failure into readiness', () => {
    expect(classifyClaudeStatusFailure('authentication subsystem failed')).toEqual({
      runtimeHealth: 'runtime_unavailable',
      healthMessage: 'authentication subsystem failed',
    })
  })
})

describe('Grok Build CLI runtime health classification', () => {
  it('distinguishes a CLI version that lacks the models preflight', () => {
    expect(classifyGrokModelsFailure('error: unrecognized subcommand models\nUsage: grok'))
      .toMatchObject({ runtimeHealth: 'protocol_incompatible' })
  })
})

describe.skipIf(process.platform !== 'win32')('CLI resolution cache lifecycle', () => {
  const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')
  let TEST_ROOT: string

  function createExecutable(index: number) {
    const executable = path.join(TEST_ROOT, `provider-cli-${index}.exe`)
    writeFileSync(executable, '')
    return executable
  }

  beforeEach(() => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    TEST_ROOT = mkdtempSync(path.join(ARTIFACT_ROOT, 'process-utils-cache-'))
    clearCliSpawnCommandCache()
  })

  afterEach(async () => {
    clearCliSpawnCommandCache()
    vi.useRealTimers()
    if (path.dirname(path.resolve(TEST_ROOT)) !== ARTIFACT_ROOT) throw new Error('Invalid fixture cleanup path')
    await fs.rm(TEST_ROOT, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 })
  })

  it('bounds 300+ executable identities and evicts the least recently used resolution', () => {
    const executables = Array.from({ length: CLI_RESOLUTION_CACHE_MAX_ENTRIES + 64 }, (_, index) => createExecutable(index))
    for (const executable of executables.slice(0, CLI_RESOLUTION_CACHE_MAX_ENTRIES)) {
      resolveCliSpawnCommand(executable, [])
    }
    resolveCliSpawnCommand(executables[0]!, [])
    for (const executable of executables.slice(CLI_RESOLUTION_CACHE_MAX_ENTRIES)) {
      resolveCliSpawnCommand(executable, [])
    }

    const snapshot = getCliSpawnCommandCacheSnapshot()
    expect(Object.keys(snapshot)).toHaveLength(CLI_RESOLUTION_CACHE_MAX_ENTRIES)
    expect(snapshot[executables[0]!.toLowerCase()]).toBe(executables[0])
    expect(snapshot[executables[1]!.toLowerCase()]).toBeUndefined()
    expect(snapshot[executables.at(-1)!.toLowerCase()]).toBe(executables.at(-1))
  })

  it('expires a completed resolution and resolves it again without retaining stale state', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-31T00:00:00.000Z'))
    const executable = createExecutable(0)
    resolveCliSpawnCommand(executable, [])
    expect(getCliSpawnCommandCacheSnapshot()).toHaveProperty(executable.toLowerCase())

    vi.advanceTimersByTime(CLI_RESOLUTION_CACHE_TTL_MS + 1)
    expect(getCliSpawnCommandCacheSnapshot()).not.toHaveProperty(executable.toLowerCase())

    expect(resolveCliSpawnCommand(executable, []).resolvedPath).toBe(executable)
    expect(getCliSpawnCommandCacheSnapshot()).toHaveProperty(executable.toLowerCase())
  })

  it('drops an invalidated resolution and retries successfully after the file returns', () => {
    const executable = createExecutable(0)
    expect(resolveCliSpawnCommand(executable, []).resolvedPath).toBe(executable)

    rmSync(executable)
    expect(resolveCliSpawnCommand(executable, [])).toEqual({ command: executable, args: [] })
    expect(getCliSpawnCommandCacheSnapshot()).not.toHaveProperty(executable.toLowerCase())

    writeFileSync(executable, '')
    expect(resolveCliSpawnCommand(executable, []).resolvedPath).toBe(executable)
  })
})

describe('external CLI timeout policy', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('does not arm a default turn timer when timeoutMs is absent', async () => {
    const terminateChildProcess = vi.fn()
    const timeoutMs = resolveExplicitCliTimeoutMs(undefined)

    expect(timeoutMs).toBeNull()
    expect(scheduleExplicitCliTimeout(timeoutMs, terminateChildProcess)).toBeNull()
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(120_001)
    expect(terminateChildProcess).not.toHaveBeenCalled()
  })

  it('runs the provider process termination hook for an explicit valid timeoutMs', async () => {
    const terminateChildProcess = vi.fn()
    const timeoutMs = resolveExplicitCliTimeoutMs(120_000)

    expect(timeoutMs).toBe(120_000)
    expect(scheduleExplicitCliTimeout(timeoutMs, terminateChildProcess)).not.toBeNull()

    await vi.advanceTimersByTimeAsync(119_999)
    expect(terminateChildProcess).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(terminateChildProcess).toHaveBeenCalledOnce()
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'does not arm a timer for invalid timeoutMs %s',
    (value) => {
      const onTimeout = vi.fn()
      const timeoutMs = resolveExplicitCliTimeoutMs(value)

      expect(timeoutMs).toBeNull()
      expect(scheduleExplicitCliTimeout(timeoutMs, onTimeout)).toBeNull()
      expect(vi.getTimerCount()).toBe(0)
    },
  )
})
