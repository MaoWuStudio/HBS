// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/client'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import type { McpDiscoveredItem } from '@shared/extensions/mcp'
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import type { HostMcpClient } from './mcp-client'
import type { McpStdioProcess } from './mcp-process-containment'

const hooks = vi.hoisted(() => ({
  mode: 'real' as 'real' | 'persistent' | 'session',
  spawn: vi.fn(),
  terminateProcess: vi.fn(),
  terminateAndWait: vi.fn(),
  invalidateCache: vi.fn(),
  requestOptionalList: vi.fn(async (
    _client: unknown,
    _method: string,
    _key: string,
    _errors: string[],
    _timeoutMs: number,
  ): Promise<McpDiscoveredItem[]> => []),
  shouldRequestCapabilityList: vi.fn(() => false),
  assertBinding: vi.fn(),
  serverInstructions: undefined as string | undefined,
  stdioOptions: [] as Array<{
    onStderr?: (chunk: string) => void
    onProtocolFailure?: (error: Error) => void
  }>,
}))

vi.mock('./mcp-server-inspector', async importOriginal => {
  const orig = await importOriginal<typeof import('./mcp-server-inspector')>()
  return {
    ...orig,
    spawnMcpServerProcess: (...args: Parameters<typeof orig.spawnMcpServerProcess>) => (
      hooks.mode === 'real' ? orig.spawnMcpServerProcess(...args) : hooks.spawn(...args)
    ),
    terminateMcpProcessAndWait: (...args: Parameters<typeof orig.terminateMcpProcessAndWait>) => (
      hooks.mode === 'real' ? orig.terminateMcpProcessAndWait(...args) : hooks.terminateAndWait(...args)
    ),
    terminateProcess: (...args: Parameters<typeof orig.terminateProcess>) => (
      hooks.mode === 'persistent' ? hooks.terminateProcess(...args) : orig.terminateProcess(...args)
    ),
    requestOptionalList: (...args: Parameters<typeof orig.requestOptionalList>) => (
      hooks.mode === 'persistent'
        ? hooks.requestOptionalList(args[0], args[1], args[2], args[3], args[4]!)
        : orig.requestOptionalList(...args)
    ),
    shouldRequestCapabilityList: (...args: Parameters<typeof orig.shouldRequestCapabilityList>) => (
      hooks.mode === 'persistent' ? hooks.shouldRequestCapabilityList() : orig.shouldRequestCapabilityList(...args)
    ),
    resolveCwd: (...args: Parameters<typeof orig.resolveCwd>) => (
      hooks.mode === 'persistent' ? (args[1] ?? undefined) : orig.resolveCwd(...args)
    ),
  }
})

vi.mock('./mcp-stdio-transport', async importOriginal => {
  const orig = await importOriginal<typeof import('./mcp-stdio-transport')>()
  return {
    ...orig,
    connectStdioMcpClient: async (
      launch: Parameters<typeof orig.connectStdioMcpClient>[0],
      options: Parameters<typeof orig.connectStdioMcpClient>[1],
      timeoutMs: number,
      signal?: AbortSignal,
    ) => {
      if (hooks.mode !== 'persistent') return orig.connectStdioMcpClient(launch, options, timeoutMs, signal)
      const proc = await launch(signal ?? new AbortController().signal, timeoutMs)
      hooks.stdioOptions.push(options)
      const client = {
        connect: vi.fn(async () => ({
          protocolVersion: '2024-11-05',
          capabilities: {},
          serverInfo: { name: 'Fixture', version: '1.0.0' },
          ...(hooks.serverInstructions !== undefined ? { instructions: hooks.serverInstructions } : {}),
        })),
        request: vi.fn(async () => ({})),
        close: vi.fn(async () => {}),
      } as unknown as HostMcpClient
      options.onStarted?.(proc, client)
      return { proc, client, info: await client.connect() }
    },
  }
})

vi.mock('./mcp-discovery-inspection-cache', async importOriginal => {
  const orig = await importOriginal<typeof import('./mcp-discovery-inspection-cache')>()
  return {
    ...orig,
    invalidateMcpDiscoveryInspectionCache: (...args: Parameters<typeof orig.invalidateMcpDiscoveryInspectionCache>) => (
      hooks.mode === 'persistent' ? hooks.invalidateCache(...args) : orig.invalidateMcpDiscoveryInspectionCache(...args)
    ),
  }
})

vi.mock('./mcp-process-definition-authority', async importOriginal => {
  const orig = await importOriginal<typeof import('./mcp-process-definition-authority')>()
  return {
    ...orig,
    assertHostMcpProcessDefinitionBinding: (...args: Parameters<typeof orig.assertHostMcpProcessDefinitionBinding>) => (
      hooks.mode === 'session' ? hooks.assertBinding(...args) : orig.assertHostMcpProcessDefinitionBinding(...args)
    ),
  }
})

import {
  callManagedMcpTool,
  createMcpServerRuntimeFingerprint,
  getMcpServerRuntime,
  healthCheckMcpServer,
  listMcpServerRuntimes,
  MCP_TERMINAL_RUNTIME_MAX_ENTRIES,
  MCP_TERMINAL_RUNTIME_TTL_MS,
  startMcpServer,
  stopAllMcpServers,
  stopMcpServer,
} from './mcp-server-lifecycle'
import {
  closeAllSessionMcpConnections,
  closeSessionMcpConnections,
  connectedSessionMcpServers,
  requestExistingMcpSessionExtension,
  subscribeSessionMcpConnectionChanges,
} from './mcp-session-connections'
import { observeMcpSessions } from './mcp-session-observer'

describe('persistent MCP lifecycle', () => {
  const hostAssetProvenance = {
    manifestPath: 'C:\\app\\assets.json',
    contentHash: 'content-hash',
    scope: 'profile',
    processDefinitionDigest: 'process-digest',
  }

  function runnableAsset(
    id: string,
    overrides: Partial<McpServerAsset> = {},
  ): McpServerAsset {
    return {
      id, kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: id,
      source: 'local', scope: 'global', enabled: true, transport: 'stdio',
      command: 'C:\\fixtures\\node.exe', args: ['server.mjs'],
      launch: { kind: 'node-script', runtimeId: 'hbs.runtime.node.host-v1', scriptArgIndex: 0 },
      ...overrides,
    }
  }

  function processFixture(pid: number) {
    return {
      pid, exitCode: null, signalCode: null, killed: false,
      stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, stdin: { write: vi.fn() },
      on: vi.fn(), once: vi.fn(), off: vi.fn(),
    }
  }

  beforeEach(() => {
    hooks.mode = 'persistent'
    vi.clearAllMocks()
    hooks.shouldRequestCapabilityList.mockReturnValue(false)
    hooks.requestOptionalList.mockResolvedValue([])
    hooks.terminateAndWait.mockResolvedValue(undefined)
    hooks.serverInstructions = undefined
    hooks.stdioOptions.length = 0
  })

  afterEach(async () => {
    await stopAllMcpServers()
    hooks.mode = 'real'
    vi.useRealTimers()
  })

  it('stops the exact held instance after env changes and rejects stale or foreign instance controls', async () => {
    const firstProcess = processFixture(8811), secondProcess = processFixture(8812)
    hooks.spawn.mockResolvedValueOnce(firstProcess).mockResolvedValueOnce(secondProcess)
    const original = runnableAsset('mcp.credential-instance', { env: { TOKEN: 'original-value' } })
    const started = await startMcpServer(original, { discoverCapabilities: false, hostAssetProvenance })
    const instanceId = started.snapshot.runtimeInstanceId!
    expect(instanceId).toBeTruthy()
    const replacement = { ...original, env: { TOKEN: 'replacement-value' } }
    await expect(stopMcpServer(original.id, { expectedFingerprint: createMcpServerRuntimeFingerprint(replacement) }))
      .resolves.toMatchObject({ ok: false, error: 'mcp_runtime_identity_conflict' })
    await expect(stopMcpServer(original.id, { expectedRuntimeInstanceId: 'foreign-instance', expectedWorkspacePath: null }))
      .resolves.toMatchObject({ ok: false, error: 'mcp_runtime_identity_conflict' })
    await expect(stopMcpServer(original.id, { expectedRuntimeInstanceId: instanceId, expectedWorkspacePath: 'D:\\other-workspace' }))
      .resolves.toMatchObject({ ok: false, error: 'mcp_runtime_identity_conflict' })
    expect(hooks.terminateAndWait).not.toHaveBeenCalled()
    await expect(stopMcpServer(original.id, { expectedRuntimeInstanceId: instanceId, expectedWorkspacePath: null }))
      .resolves.toMatchObject({ ok: true, status: 'stopped' })
    expect(hooks.terminateAndWait.mock.calls[0]![0]).toBe(firstProcess)

    const next = await startMcpServer(replacement, { discoverCapabilities: false, hostAssetProvenance })
    expect(next.ok).toBe(true)
    expect(next.snapshot.runtimeInstanceId).not.toBe(instanceId)
    expect(hooks.spawn.mock.calls[1]![0].env).toEqual({ TOKEN: 'replacement-value' })
    await expect(stopMcpServer(original.id, { expectedRuntimeInstanceId: instanceId, expectedWorkspacePath: null }))
      .resolves.toMatchObject({ ok: false, error: 'mcp_runtime_identity_conflict' })
    expect(hooks.terminateAndWait).toHaveBeenCalledTimes(1)
  })

  it('waits for a pending spawn and terminates its late process handle before confirming stop', async () => {
    const lateProcess = processFixture(8821)
    let finishSpawn!: (value: ReturnType<typeof processFixture>) => void
    hooks.spawn.mockReturnValueOnce(new Promise(resolve => { finishSpawn = resolve }))
    const asset = runnableAsset('mcp.pending-stop-instance')
    const starting = startMcpServer(asset, { discoverCapabilities: false, hostAssetProvenance })
    const instanceId = getMcpServerRuntime(asset.id).runtimeInstanceId
    let stopSettled = false
    const stopping = stopMcpServer(asset.id, { expectedRuntimeInstanceId: instanceId, expectedWorkspacePath: null }).then(v => { stopSettled = true; return v })
    await Promise.resolve()
    expect(stopSettled).toBe(false)
    expect(hooks.spawn.mock.calls[0]![2].signal.aborted).toBe(true)
    finishSpawn(lateProcess)
    expect((await starting).ok).toBe(false)
    await expect(stopping).resolves.toMatchObject({ ok: true, status: 'stopped' })
    expect(hooks.terminateAndWait.mock.calls[0]![0]).toBe(lateProcess)
    expect(getMcpServerRuntime(asset.id).status).toBe('stopped')
  })

  it('keeps untrusted Node and legacy native manifests unspawned', async () => {
    const untrustedNode = runnableAsset('mcp.persistent-fixture', { launch: { kind: 'node-script', scriptArgIndex: 0 } })
    await expect(startMcpServer(untrustedNode, { discoverCapabilities: false, hostAssetProvenance }))
      .resolves.toMatchObject({ ok: false, status: 'not_configured', error: 'mcp_node_runtime_trust_required' })

    const nativeHistory = runnableAsset('mcp.native-history-fixture', { command: 'C:\\fixtures\\server.exe', args: undefined, launch: { kind: 'native-executable' } })
    await expect(startMcpServer(nativeHistory))
      .resolves.toMatchObject({ ok: false, status: 'not_configured', error: 'mcp_native_executable_trust_required' })
    expect(hooks.spawn).not.toHaveBeenCalled()
    expect(hooks.terminateProcess).not.toHaveBeenCalled()
  })

  it('keeps timeout policy outside runtime fingerprint, refreshes health-check timeout, and allows Stop', async () => {
    const base = runnableAsset('mcp.timeout-policy-refresh')
    const omitted = createMcpServerRuntimeFingerprint(base)
    expect(omitted).toBe(createMcpServerRuntimeFingerprint({ ...base, startupTimeoutMs: 30_000, toolTimeoutMs: 300_000 }))
    expect(omitted).toBe(createMcpServerRuntimeFingerprint({ ...base, startupTimeoutMs: 45_000, toolTimeoutMs: 900_000 }))

    const proc = processFixture(43)
    hooks.spawn.mockResolvedValue(proc)
    await expect(startMcpServer(base, { discoverCapabilities: false, hostAssetProvenance })).resolves.toMatchObject({ ok: true, status: 'running' })
    const updated = { ...base, startupTimeoutMs: 45_000, toolTimeoutMs: 900_000 }
    await expect(startMcpServer(updated, { discoverCapabilities: false, hostAssetProvenance })).resolves.toMatchObject({ ok: true, status: 'running' })
    expect(hooks.spawn).toHaveBeenCalledTimes(1)

    hooks.shouldRequestCapabilityList.mockReturnValue(true)
    await expect(healthCheckMcpServer(updated.id, { expectedFingerprint: createMcpServerRuntimeFingerprint(updated) })).resolves.toMatchObject({ ok: true, status: 'running' })
    expect(hooks.requestOptionalList).toHaveBeenCalledWith(expect.anything(), 'tools/list', 'tools', expect.any(Array), 900_000)

    hooks.requestOptionalList.mockClear()
    const healthUpdated = { ...updated, toolTimeoutMs: 1_200_000 }
    await expect(healthCheckMcpServer(updated.id, { expectedFingerprint: createMcpServerRuntimeFingerprint(healthUpdated), currentAsset: healthUpdated })).resolves.toMatchObject({ ok: true, status: 'running' })
    expect(hooks.requestOptionalList).toHaveBeenCalledWith(expect.anything(), 'tools/list', 'tools', expect.any(Array), 1_200_000)

    hooks.requestOptionalList.mockClear()
    await expect(healthCheckMcpServer(updated.id)).resolves.toMatchObject({ ok: true, status: 'running' })
    expect(hooks.requestOptionalList).toHaveBeenCalledWith(expect.anything(), 'tools/list', 'tools', expect.any(Array), 1_200_000)

    proc.killed = true
    await expect(stopMcpServer(updated.id, { expectedFingerprint: createMcpServerRuntimeFingerprint(updated), expectedWorkspacePath: null })).resolves.toMatchObject({ ok: true, status: 'stopped' })
    expect(hooks.terminateAndWait).toHaveBeenCalledWith(proc, 2_000)
    expect(hooks.invalidateCache).toHaveBeenCalledWith(updated.id)
  })

  it('retains initialize instructions verbatim and keeps process handle when termination is unconfirmed', async () => {
    const instructions = '{"resource":"docs://guide"}\n' + 'x'.repeat(80_000)
    hooks.serverInstructions = instructions
    hooks.spawn.mockResolvedValue(processFixture(50))
    const instAsset = runnableAsset('mcp.instructions')
    await expect(startMcpServer(instAsset, { discoverCapabilities: false, hostAssetProvenance })).resolves.toMatchObject({ ok: true, snapshot: { instructions } })
    expect(getMcpServerRuntime(instAsset.id).instructions).toBe(instructions)

    const proc = processFixture(45)
    hooks.spawn.mockResolvedValue(proc)
    const stopAsset = runnableAsset('mcp.stop-unconfirmed')
    await expect(startMcpServer(stopAsset, { discoverCapabilities: false, hostAssetProvenance })).resolves.toMatchObject({ ok: true, status: 'running' })
    hooks.terminateAndWait.mockRejectedValueOnce(new Error('mcp_process_tree_termination_unconfirmed'))
    await expect(stopMcpServer(stopAsset.id, { expectedFingerprint: createMcpServerRuntimeFingerprint(stopAsset), expectedWorkspacePath: null })).rejects.toThrow('mcp_process_tree_termination_unconfirmed')
    expect(getMcpServerRuntime(stopAsset.id)).toMatchObject({ status: 'failed', pid: 45, error: 'mcp_process_tree_termination_unconfirmed' })
    await expect(stopMcpServer(stopAsset.id, { expectedFingerprint: createMcpServerRuntimeFingerprint(stopAsset), expectedWorkspacePath: null })).resolves.toMatchObject({ ok: true, status: 'stopped' })
    expect(hooks.terminateAndWait).toHaveBeenCalledTimes(2)
  })

  it('ends startup deadline after initialize, keeps stderr bounded/healthy, and expires protocol failure only after close', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-31T00:00:00.000Z'))
    const closeListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
    const proc = processFixture(49)
    proc.on.mockImplementation((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'close') closeListeners.push(listener as (code: number | null, signal: NodeJS.Signals | null) => void)
      return proc
    })
    hooks.spawn.mockResolvedValue(proc)
    hooks.shouldRequestCapabilityList.mockReturnValue(true)
    hooks.requestOptionalList.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 31_000))
      return []
    })
    const asset = runnableAsset('mcp.discovery-budget', { startupTimeoutMs: 30_000, toolTimeoutMs: 300_000 })
    const pending = startMcpServer(asset, { hostAssetProvenance })
    await vi.advanceTimersByTimeAsync(31_000)
    await expect(pending).resolves.toMatchObject({ ok: true, status: 'running' })
    expect(hooks.requestOptionalList).toHaveBeenCalledTimes(1)
    expect(hooks.requestOptionalList).toHaveBeenCalledWith(expect.anything(), 'tools/list', 'tools', expect.any(Array), 300_000)

    const options = hooks.stdioOptions.at(-1)
    for (let i = 0; i < 300; i++) options?.onStderr?.('x'.repeat(1_024))
    expect(getMcpServerRuntime(asset.id).logs).toHaveLength(50)
    options?.onStderr?.('😀'.repeat(6_000) + ' latest diagnostic')
    const preview = getMcpServerRuntime(asset.id).logs.at(-1)?.message ?? ''
    expect(preview).toContain('latest diagnostic')
    expect(preview).toContain('stderr preview truncated')
    expect(preview.length).toBeLessThanOrEqual(4000)
    expect(hooks.terminateProcess).not.toHaveBeenCalled()

    options?.onProtocolFailure?.(new Error('mcp_stdio_invalid_message'))
    await vi.advanceTimersByTimeAsync(MCP_TERMINAL_RUNTIME_TTL_MS + 1)
    expect(listMcpServerRuntimes().some(r => r.serverId === asset.id)).toBe(true)
    for (const listener of closeListeners) listener(1, null)
    await vi.advanceTimersByTimeAsync(MCP_TERMINAL_RUNTIME_TTL_MS + 1)
    expect(listMcpServerRuntimes().some(r => r.serverId === asset.id)).toBe(false)
  })

  it('marks startup unhealthy on empty tools/list error and retains valid tools on partial discovery failure', async () => {
    hooks.spawn.mockResolvedValue(processFixture(48))
    hooks.requestOptionalList.mockImplementationOnce(async (_c, method, _k, errors) => {
      if (method === 'tools/list') errors.push('tools/list: fixture failure')
      return []
    })
    await expect(startMcpServer(runnableAsset('mcp.tools-list-required'), { hostAssetProvenance })).resolves.toMatchObject({
      ok: false, status: 'unhealthy', error: 'MCP capability discovery failed: tools/list: fixture failure',
    })

    hooks.spawn.mockResolvedValue(processFixture(61))
    hooks.requestOptionalList.mockImplementationOnce(async (_c, _m, _k, errors) => {
      errors.push('tools/list incomplete at page 2: upstream unavailable')
      return [{ name: 'available', inputSchema: { type: 'object' } }]
    })
    const partial = await startMcpServer(runnableAsset('mcp.partial-tools'), { hostAssetProvenance })
    expect(partial).toMatchObject({ ok: true, status: 'running', snapshot: { discoveredTools: [{ name: 'available' }] } })
    expect(partial.snapshot.logs.some(log => log.message.includes('incomplete at page 2'))).toBe(true)
    expect(hooks.terminateProcess).not.toHaveBeenCalled()
  })
})

describe('MCP terminal runtime retention and recovery', () => {
  const artifactParent = path.resolve('.tmp/test-artifacts/mcp-terminal-recovery')
  let root = ''

  function disabledAsset(id: string): McpServerAsset {
    return { id, kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: id, source: 'local', scope: 'global', enabled: false, transport: 'stdio' }
  }

  beforeEach(() => {
    hooks.mode = 'real'
    mkdirSync(artifactParent, { recursive: true })
    root = mkdtempSync(path.join(artifactParent, 'run-'))
  })

  afterEach(async () => {
    await stopAllMcpServers()
    vi.useRealTimers()
    if (root && path.dirname(root) === artifactParent) rmSync(root, { recursive: true, force: true })
  })

  it('bounds 300+ terminal diagnostics and expires them while preserving stopped fallback projection', async () => {
    const count = MCP_TERMINAL_RUNTIME_MAX_ENTRIES + 64
    for (let i = 0; i < count; i++) await startMcpServer(disabledAsset(`terminal-${i}`))
    const retained = listMcpServerRuntimes()
    expect(retained).toHaveLength(MCP_TERMINAL_RUNTIME_MAX_ENTRIES)
    expect(retained.some(r => r.serverId === 'terminal-0')).toBe(false)
    expect(retained.some(r => r.serverId === `terminal-${count - 1}`)).toBe(true)
    await stopAllMcpServers()
    expect(listMcpServerRuntimes()).toEqual([])
    expect(getMcpServerRuntime(`terminal-${count - 1}`).status).toBe('stopped')

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-31T00:00:00.000Z'))
    await startMcpServer(disabledAsset('terminal-expiring'))
    expect(listMcpServerRuntimes()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(MCP_TERMINAL_RUNTIME_TTL_MS + 1)
    expect(listMcpServerRuntimes()).toEqual([])
    expect(getMcpServerRuntime('terminal-expiring').status).toBe('stopped')
  })

  it('survives deleted cwd in listMcpServerRuntimes and allows starting/stopping with changed fingerprint from terminal states', async () => {
    const serverId = 'mcp.terminal-recovery'
    const missingCwd = path.join(root, 'deleted-cwd-folder')
    const brokenAsset: McpServerAsset = {
      id: serverId, kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'Broken Stdio',
      source: 'local', scope: 'global', enabled: true, transport: 'stdio', command: 'C:\\legacy\\unmigrated.exe', cwd: missingCwd,
    }
    expect(await startMcpServer(brokenAsset)).toMatchObject({ ok: false, status: 'not_configured' })
    expect(() => listMcpServerRuntimes()).not.toThrow()
    expect(getMcpServerRuntime(serverId).cwd).toBe(missingCwd)

    const updatedAsset: McpServerAsset = { ...brokenAsset, cwd: root, args: ['--updated'] }
    expect(await stopMcpServer(serverId, { expectedFingerprint: createMcpServerRuntimeFingerprint(updatedAsset, null) }))
      .toMatchObject({ ok: true, status: 'stopped' })
    await startMcpServer(brokenAsset)
    expect((await startMcpServer(updatedAsset)).error).not.toBe('mcp_runtime_identity_conflict')
  })
})

describe('session MCP tool execution', () => {
  const asset: McpServerAsset = {
    id: 'stateful-fixture', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Stateful',
    source: 'local', scope: 'global', enabled: true, transport: 'stdio',
    command: 'node', args: ['fixture.cjs'],
    launch: { kind: 'node-script', runtimeId: 'hbs.runtime.node.host-v1', scriptArgIndex: 0 },
  }
  const provenance = { manifestPath: 'fixture.json', contentHash: 'manifest', scope: 'profile', processDefinitionDigest: 'definition' }
  const options = (sessionId = 'session-a') => ({ session: { sessionId, identity: sessionId, isCurrent: () => true }, hostAssetProvenance: provenance })

  function fixture(onInteractiveReply?: () => void) {
    const proc = new EventEmitter() as EventEmitter & McpStdioProcess
    let value = ''
    const messages: Record<string, unknown>[] = []
    const send = (message: unknown) => (proc.stdout as PassThrough).write(JSON.stringify(message) + '\n')
    Object.assign(proc, {
      stdout: new PassThrough(), stderr: new PassThrough(), pid: 123, exitCode: null, signalCode: null, killed: false,
      stdin: new Writable({
        write(chunk, _encoding, done) {
          const message = JSON.parse(String(chunk)) as Record<string, unknown>
          messages.push(message)
          queueMicrotask(() => {
            if (message.method === 'server/discover') {
              send({ jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {}, resources: {} } } })
            }
            if (message.method === 'tools/list') {
              const tools = ['missing-output', 'error'].map(name => ({ name, inputSchema: { type: 'object' }, outputSchema: { type: 'object' } }))
              send({ jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', ttlMs: 60000, cacheScope: 'private', tools } })
            }
            if (message.method === 'resources/list' || message.method === 'resources/templates/list') {
              const key = message.method === 'resources/list' ? 'resources' : 'resourceTemplates'
              send({ jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', ttlMs: 0, cacheScope: 'private', [key]: [{ uri: 'docs://one', uriTemplate: 'docs://{id}', name: 'One' }], nextCursor: 'page-two' } })
            }
            if (message.method === 'resources/read') {
              const params = message.params as { uri: string }
              send(params.uri === 'docs://missing'
                ? { jsonrpc: '2.0', id: message.id, error: { code: -32002, message: 'Resource missing' } }
                : { jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', ttlMs: 0, cacheScope: 'private', contents: [{ uri: params.uri, mimeType: 'text/plain', text: value || 'resource text' }] } })
            }
            if (message.method === 'tools/call') {
              const params = message.params as { name: string; arguments: { value?: string } }
              if (params.name === 'hang') return
              if (params.name === 'large') {
                value = params.arguments.value ?? ''
                send({ jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', content: [{ type: 'text', text: 'x'.repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE) }] } })
                return
              }
              if (params.name === 'interactive') {
                value = params.arguments.value ?? ''
                send({ jsonrpc: '2.0', id: message.id, result: { resultType: 'input_required', inputRequests: {}, requestState: 'private-interaction-state' } })
                onInteractiveReply?.()
                return
              }
              if (params.name === 'set') value = params.arguments.value ?? ''
              send({ jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', content: [{ type: 'text', text: value }], ...(params.name === 'error' ? { isError: true } : {}) } })
            }
          })
          done()
        },
      }),
      kill() { Object.assign(proc, { exitCode: 0, killed: true }); proc.emit('close', 0); return true },
    })
    proc.stdin.once('finish', () => proc.kill())
    return { proc, messages, send }
  }

  beforeEach(() => {
    hooks.mode = 'session'
    vi.clearAllMocks()
    hooks.assertBinding.mockImplementation(() => undefined)
    hooks.spawn.mockImplementation(async () => fixture().proc)
    hooks.terminateAndWait.mockImplementation(async (proc: McpStdioProcess) => { proc.kill() })
  })

  afterEach(async () => {
    await closeAllSessionMcpConnections()
    hooks.mode = 'real'
  })

  it('reports real stdio connection after handshake and removes it when the child exits', async () => {
    const peer = spawn(process.execPath, ['-e', `
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line)
        if (request.id === undefined) return
        const result = request.method === 'server/discover'
          ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'peer', version: '1' } }
          : request.method === 'tools/list' ? { tools: [], ttlMs: 0, cacheScope: 'private' }
            : { content: [{ type: 'text', text: 'ready' }] }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ...result, resultType: 'complete' } }) + '\\n')
      })`], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'pipe' })
    const exited = once(peer, 'close')
    const observed: string[][] = []
    const release = subscribeSessionMcpConnectionChanges(sessionId => {
      observed.push([sessionId, ...connectedSessionMcpServers(sessionId).map(item => item.serverId)])
    })
    try {
      hooks.spawn.mockResolvedValueOnce(peer)
      const pending = callManagedMcpTool(asset, 'get', {}, { ...options('stdio-session'), workspacePath: 'project' })
      expect(connectedSessionMcpServers('stdio-session')).toEqual([])
      expect((await pending).ok).toBe(true)
      expect(connectedSessionMcpServers('stdio-session')).toEqual([{ serverId: asset.id, workspacePath: 'project', manifestPath: provenance.manifestPath }])
      expect(connectedSessionMcpServers('other-session')).toEqual([])
      peer.kill()
      await exited
      expect(connectedSessionMcpServers('stdio-session')).toEqual([])
      expect(observed).toEqual([['stdio-session', asset.id], ['stdio-session']])
      expect(hooks.spawn).toHaveBeenCalledOnce()
    } finally {
      release()
      if (peer.exitCode === null && peer.signalCode === null) peer.kill()
      await exited
    }
  })

  it('isolates completed output errors across stdio and UI calls while retaining state and cached declarations', async () => {
    const server = fixture()
    hooks.spawn.mockResolvedValueOnce(server.proc)
    let connectionId = ''
    const release = observeMcpSessions(event => { if (event.phase === 'started') connectionId = event.connectionId! })
    try {
      expect((await callManagedMcpTool(asset, 'set', { value: 'retained' }, options())).ok).toBe(true)
      expect(await callManagedMcpTool(asset, 'missing-output', {}, options())).toMatchObject({
        ok: false, diagnostic: { kind: 'protocol', completion: 'completed', message: 'mcp_tool_structured_content_missing' },
      })
      await expect(requestExistingMcpSessionExtension({
        sessionId: 'session-a', serverId: asset.id, connectionId, method: 'tools/call',
        params: { name: 'missing-output', arguments: {} }, assertCurrent: () => {},
      })).rejects.toThrow('mcp_tool_structured_content_missing')
      expect(await callManagedMcpTool(asset, 'error', {}, options())).toMatchObject({
        ok: false, diagnostic: { kind: 'tool', completion: 'completed' }, result: { isError: true },
      })
      expect(await callManagedMcpTool(asset, 'get', {}, options())).toMatchObject({ ok: true, content: [{ text: 'retained' }] })
      expect(server.messages.filter(m => m.method === 'tools/list')).toHaveLength(1)
      expect(hooks.spawn).toHaveBeenCalledOnce()
    } finally { release() }
  })

  it('retains state and metadata across calls, lists/reads resources, and binds UI extension generations', async () => {
    const server = fixture(); hooks.spawn.mockResolvedValue(server.proc)
    let connectionId = ''
    const release = observeMcpSessions(event => { if (event.phase === 'started') connectionId = event.connectionId! })
    try {
      const first = await callManagedMcpTool(asset, 'set', { value: 'page-1' }, { ...options(), requestMeta: { turnId: 'first' } })
      const second = await callManagedMcpTool(asset, 'get', {}, { ...options(), requestMeta: { turnId: 'second' } })
      expect(first.ok).toBe(true)
      expect(second.content).toEqual([{ type: 'text', text: 'page-1' }])
      expect(server.messages.filter(m => m.method === 'server/discover')).toHaveLength(1)
      expect(server.messages.filter(m => m.method === 'tools/call').map(m => (m.params as Record<string, unknown>)._meta))
        .toMatchObject([{ turnId: 'first', 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }, { turnId: 'second', 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }])
      expect(hooks.assertBinding).toHaveBeenCalledTimes(4)

      for (const resourceMethod of ['resources/list', 'resources/templates/list'] as const) {
        const page = await callManagedMcpTool(asset, resourceMethod, { cursor: 'opaque-page' }, { ...options(), resourceMethod })
        expect(page).toMatchObject({ ok: true, result: { structuredContent: { nextCursor: 'page-two' } } })
        expect(server.messages.find(m => m.method === resourceMethod)?.params).toMatchObject({ cursor: 'opaque-page' })
      }
      expect(await callManagedMcpTool(asset, 'resources/read', { uri: 'docs://one' }, { ...options(), resourceMethod: 'resources/read' }))
        .toMatchObject({ ok: true, content: [{ type: 'resource', resource: { uri: 'docs://one', text: 'page-1' } }] })

      const uiReq = { sessionId: 'session-a', serverId: asset.id, connectionId, method: 'tools/call', params: { name: 'get', arguments: {} }, assertCurrent: () => {} }
      await expect(requestExistingMcpSessionExtension(uiReq)).resolves.toMatchObject({ content: [{ type: 'text', text: 'page-1' }] })
      await expect(requestExistingMcpSessionExtension({ ...uiReq, connectionId: 'old-generation' })).rejects.toThrow('mcp_session_connection_unavailable')
      await expect(requestExistingMcpSessionExtension({ ...uiReq, assertCurrent: () => { throw new Error('revoked UI') } })).rejects.toThrow('revoked UI')
      await closeSessionMcpConnections('session-a')
      await expect(requestExistingMcpSessionExtension(uiReq)).rejects.toThrow('mcp_session_connection_unavailable')
      expect(hooks.spawn).toHaveBeenCalledOnce()
    } finally { release() }
  })

  it('isolates sessions, rotates on definition changes, and retains connection after normal/resource/oversized/interactive errors', async () => {
    const [a1, a2, b1] = await Promise.all([
      callManagedMcpTool(asset, 'set', { value: 'A' }, options('a')),
      callManagedMcpTool(asset, 'get', {}, options('a')),
      callManagedMcpTool(asset, 'get', {}, options('b')),
    ])
    expect([a1.content, a2.content, b1.content]).toEqual([[{ type: 'text', text: 'A' }], [{ type: 'text', text: 'A' }], [{ type: 'text', text: '' }]])
    expect(hooks.spawn).toHaveBeenCalledTimes(2)
    await closeSessionMcpConnections('a')
    expect(hooks.terminateAndWait).toHaveBeenCalledOnce()
    expect((await callManagedMcpTool(asset, 'get', {}, options('b'))).ok).toBe(true)

    const changed = { ...options('b'), hostAssetProvenance: { ...provenance, processDefinitionDigest: 'replacement' } }
    expect((await callManagedMcpTool(asset, 'get', {}, changed)).content).toEqual([{ type: 'text', text: '' }])
    expect(hooks.spawn).toHaveBeenCalledTimes(3)
    const revoked = { ...changed, session: { ...changed.session, isCurrent: () => false } }
    expect((await callManagedMcpTool(asset, 'get', {}, revoked)).errors).toContain('mcp_session_authority_changed')
    await closeAllSessionMcpConnections()
    vi.clearAllMocks()

    const server = fixture(); hooks.spawn.mockResolvedValue(server.proc)
    await callManagedMcpTool(asset, 'set', { value: 'retained' }, options())
    expect((await callManagedMcpTool(asset, 'error', {}, options())).ok).toBe(false)
    const pending = callManagedMcpTool(asset, 'hang', {}, options())
    const pendingMsg = () => server.messages.find(m => (m.params as { name?: string })?.name === 'hang')
    await vi.waitFor(() => expect(pendingMsg()).toBeDefined())
    expect(await callManagedMcpTool(asset, 'resources/read', { uri: 'docs://missing' }, { ...options(), resourceMethod: 'resources/read' }))
      .toMatchObject({ ok: false, diagnostic: { kind: 'protocol', protocolCode: -32002 } })
    ;(server.proc.stdout as PassThrough).write(JSON.stringify({ jsonrpc: '2.0', id: pendingMsg()!.id, result: { resultType: 'complete', content: [{ type: 'text', text: 'delivered once' }] } }) + '\n')
    expect((await pending).content).toEqual([{ type: 'text', text: 'delivered once' }])

    const large = await callManagedMcpTool(asset, 'large', { value: 'already executed' }, options())
    expect(large).toMatchObject({ ok: false, diagnostic: { kind: 'protocol', completion: 'unknown' } })
    expect((await callManagedMcpTool(asset, 'get', {}, options())).content).toEqual([{ type: 'text', text: 'already executed' }])

    const interaction = await callManagedMcpTool(asset, 'interactive', { value: 'pending survives' }, options())
    expect(interaction).toMatchObject({ ok: false, status: 'tool_call_failed', diagnostic: { kind: 'unsupported-interaction', completion: 'unknown' } })
    expect(JSON.stringify(interaction)).not.toContain('private-interaction-state')
    expect((await callManagedMcpTool(asset, 'get', {}, options())).content).toEqual([{ type: 'text', text: 'pending survives' }])
    expect(hooks.spawn).toHaveBeenCalledOnce()
    expect(hooks.terminateAndWait).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'revoked'] as const)('closes an unsupported interaction when its owner is concurrently %s', async mode => {
    const controller = new AbortController()
    let current = true
    const server = fixture(() => { if (mode === 'cancelled') controller.abort(); else current = false })
    hooks.spawn.mockImplementationOnce(async () => server.proc)
    const input = options()
    const result = await callManagedMcpTool(asset, 'interactive', { value: 'unfinished' }, {
      ...input, signal: controller.signal, session: { ...input.session, isCurrent: () => current },
    })
    expect(result.ok).toBe(false)
    expect(hooks.terminateAndWait).toHaveBeenCalledOnce()
    expect(server.messages.filter(m => m.method === 'tools/call')).toHaveLength(1)
  })

  it('handles active/queued cancellation, shared-service document isolation, late launch cleanup, and multiplexed timeouts', async () => {
    // Active call abort terminates process and sends notifications/cancelled
    const s1 = fixture(); hooks.spawn.mockResolvedValueOnce(s1.proc)
    const c1 = new AbortController()
    const p1 = callManagedMcpTool(asset, 'hang', {}, { ...options('abort-active'), signal: c1.signal })
    await vi.waitFor(() => expect(s1.messages.some(m => m.method === 'tools/call')).toBe(true))
    c1.abort()
    const r1 = await p1
    expect(r1).toMatchObject({ ok: false, status: 'tool_call_failed' })
    expect(r1.errors.join(' ')).toContain('completion is unknown')
    expect(s1.messages.some(m => m.method === 'notifications/cancelled')).toBe(true)
    expect(hooks.terminateAndWait).toHaveBeenCalledTimes(1)

    // Queued call cancellation does not terminate active connection
    const s2 = fixture(); hooks.spawn.mockResolvedValueOnce(s2.proc)
    const active = callManagedMcpTool(asset, 'hang', {}, options('abort-queued'))
    await vi.waitFor(() => expect(s2.messages.some(m => m.method === 'tools/call')).toBe(true))
    const c2 = new AbortController()
    const queued = callManagedMcpTool(asset, 'set', { value: 'no' }, { ...options('abort-queued'), signal: c2.signal })
    c2.abort()
    expect((await queued).ok).toBe(false)
    expect(hooks.terminateAndWait).toHaveBeenCalledTimes(1)
    await closeSessionMcpConnections('abort-queued')
    expect((await active).ok).toBe(false)

    // Shared extension-service isolates closing document 0 or 1
    for (const closed of [0, 1] as const) {
      await closeAllSessionMcpConnections()
      vi.clearAllMocks()
      const sharedSrv = fixture(); hooks.spawn.mockResolvedValue(sharedSrv.proc)
      const docs = [new AbortController(), new AbortController()]
      const reqs = () => sharedSrv.messages.filter(m => m.method === 'tools/call')
      const call = (index: number) => {
        const { signal } = docs[index]!
        const baseOpt = options('extension-service:sample')
        return callManagedMcpTool(asset, 'hang', { index }, { ...baseOpt, signal, session: { ...baseOpt.session, isCurrent: () => !signal.aborted } })
      }
      const pending = [call(0), call(1)]
      await vi.waitFor(() => expect(reqs()).toHaveLength(2))
      docs[closed].abort()
      expect(await pending[closed]).toMatchObject({ ok: false, diagnostic: { kind: 'cancelled', completion: 'unknown' } })
      const other = 1 - closed
      const reply = reqs().find(m => (m.params as { arguments: { index: number } }).arguments.index === other)!
      sharedSrv.send({ jsonrpc: '2.0', id: reply.id, result: { resultType: 'complete', content: [{ type: 'text', text: 'still active' }] } })
      expect(await pending[other]).toMatchObject({ ok: true, content: [{ text: 'still active' }] })
      expect(hooks.terminateAndWait).not.toHaveBeenCalled()
    }

    // Shared startup finishes for live document when another waiter cancels; late launch after release is terminated
    await closeAllSessionMcpConnections()
    vi.clearAllMocks()
    const s3 = fixture()
    let resolveStart!: (p: McpStdioProcess) => void
    hooks.spawn.mockImplementationOnce(() => new Promise<McpStdioProcess>(r => { resolveStart = r }))
    const sharedStart = options('extension-service:startup')
    const liveReq = callManagedMcpTool(asset, 'get', {}, sharedStart)
    await vi.waitFor(() => expect(resolveStart).toBeTypeOf('function'))
    const closing = new AbortController()
    const cancelledWaiter = callManagedMcpTool(asset, 'set', { value: 'no' }, { ...sharedStart, signal: closing.signal, session: { ...sharedStart.session, isCurrent: () => !closing.signal.aborted } })
    closing.abort()
    resolveStart(s3.proc)
    expect(await cancelledWaiter).toMatchObject({ ok: false, diagnostic: { completion: 'not-started' } })
    expect(await liveReq).toMatchObject({ ok: true, content: [{ text: '' }] })
    expect(s3.messages.filter(m => m.method === 'tools/call')).toHaveLength(1)

    let resolveLate!: (p: McpStdioProcess) => void
    hooks.spawn.mockImplementationOnce(() => new Promise<McpStdioProcess>(r => { resolveLate = r }))
    const latePending = callManagedMcpTool(asset, 'set', { value: 'late' }, options('late-release'))
    await vi.waitFor(() => expect(resolveLate).toBeTypeOf('function'))
    const closingLate = closeSessionMcpConnections('late-release')
    const sLate = fixture(); resolveLate(sLate.proc)
    await closingLate
    expect((await latePending).ok).toBe(false)
    expect(sLate.messages).toEqual([])
    expect(hooks.terminateAndWait).toHaveBeenCalledWith(sLate.proc)

    // Multiplexed concurrent tools/call retains stateful child across single-call timeout
    await closeAllSessionMcpConnections()
    vi.clearAllMocks()
    const sMulti = fixture(); hooks.spawn.mockResolvedValue(sMulti.proc)
    await callManagedMcpTool(asset, 'set', { value: 'kept-state' }, options())
    const slowTimedOut = callManagedMcpTool(asset, 'hang', {}, { ...options(), timeoutMs: 100 })
    await vi.waitFor(() => expect(sMulti.messages.some(m => (m.params as { name?: string })?.name === 'hang')).toBe(true))
    expect(await callManagedMcpTool(asset, 'get', {}, options())).toMatchObject({ ok: true, content: [{ type: 'text', text: 'kept-state' }] })
    expect(await slowTimedOut).toMatchObject({ ok: false, status: 'timeout', diagnostic: { completion: 'unknown' } })
    expect(hooks.terminateAndWait).not.toHaveBeenCalled()
    expect(await callManagedMcpTool(asset, 'get', {}, options())).toMatchObject({ ok: true, content: [{ type: 'text', text: 'kept-state' }] })
    expect(hooks.spawn).toHaveBeenCalledOnce()
  })

  it('reuses modern HTTP session connection without Mcp-Session-Id or DELETE', async () => {
    const requests: Array<{ method: string; session: string | null; body?: Record<string, unknown> }> = []
    let initializations = 0
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : undefined
      requests.push({ method: request.method ?? '', session: (request.headers['mcp-session-id'] as string | undefined) ?? null, body })
      if (body?.method === 'notifications/initialized' || request.method === 'DELETE') { response.writeHead(202).end(); return }
      if (request.method === 'GET') { response.writeHead(405).end(); return }
      if (body?.method === 'server/discover') initializations++
      response.writeHead(200, { 'Content-Type': 'application/json', ...(body?.method === 'server/discover' ? { 'Mcp-Session-Id': 'remote-page-session' } : {}) })
      response.end(JSON.stringify({
        jsonrpc: '2.0', id: body?.id,
        result: body?.method === 'server/discover'
          ? { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {}, serverInfo: { name: 'fixture', version: '1' } }
          : body?.method === 'tools/list' ? { resultType: 'complete', tools: [], ttlMs: 0, cacheScope: 'private' }
            : { resultType: 'complete', content: [{ type: 'text', text: 'same page' }] },
      }))
    })
    const address = await listenOnFetchLoopback(server)
    const fetchPort: typeof fetch = (_url, init) => fetch(`http://127.0.0.1:${address.port}/mcp`, init)
    const changed = vi.fn()
    const release = subscribeSessionMcpConnectionChanges(changed)
    try {
      const remote = { ...asset, transport: 'http' as const, url: 'https://mcp.example.com/mcp' }
      await callManagedMcpTool(remote, 'navigate', {}, { ...options(), fetchPort })
      await callManagedMcpTool(remote, 'click', {}, { ...options(), fetchPort })
      expect(initializations).toBe(1)
      expect(requests.filter(r => r.body?.method === 'tools/call').map(r => r.session)).toEqual([null, null])
      expect(requests.some(r => r.method === 'DELETE')).toBe(false)
      expect(connectedSessionMcpServers('session-a')).toEqual([{ serverId: asset.id, workspacePath: undefined, manifestPath: provenance.manifestPath }])
      expect(changed.mock.calls).toEqual([['session-a']])
      release()
      await closeSessionMcpConnections('session-a')
      expect(connectedSessionMcpServers('session-a')).toEqual([])
      expect(changed).toHaveBeenCalledOnce()
    } finally {
      release()
      await new Promise<void>((resolve, reject) => { server.close(e => e ? reject(e) : resolve()); server.closeAllConnections() })
    }
  })
})
