// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const workspaceToolMocks = vi.hoisted(() => ({
  resolveExecutable: vi.fn(),
  runSearchProcess: vi.fn(),
  searchInputRoots: [] as string[],
  interceptOrchestrator: false,
  orchestrateHbsToolExecution: vi.fn(),
  trashItem: vi.fn(),
}))

vi.mock('../tools/permissions/session-security-instance', async () => (
  await import('../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

vi.mock('../tools/runtime-command/runtime-executable-resolver', () => ({
  resolveRuntimeExecutable: workspaceToolMocks.resolveExecutable,
}))

vi.mock('../tools/workspace-files/structured-workspace-search', async importOriginal => ({
  ...await importOriginal<typeof import('../tools/workspace-files/structured-workspace-search')>(),
  runBoundedStructuredSearchProcess: workspaceToolMocks.runSearchProcess,
}))

vi.mock('../tools/workspace-files/structured-search-input-directory', () => ({
  createStructuredSearchInputDirectory: () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-main-workspace-tools-inputs-'))
    workspaceToolMocks.searchInputRoots.push(root)
    return fs.promises.mkdtemp(path.join(root, 'query-'))
  },
  retireStructuredSearchInputDirectory: (directory: string) => fs.promises.rmdir(directory),
}))

vi.mock('../tools/permissions/tool-orchestrator', async importOriginal => {
  const actual = await importOriginal<typeof import('../tools/permissions/tool-orchestrator')>()
  return {
    ...actual,
    orchestrateHbsToolExecution: (...args: Parameters<typeof actual.orchestrateHbsToolExecution>) => (
      workspaceToolMocks.interceptOrchestrator
        ? workspaceToolMocks.orchestrateHbsToolExecution(...args)
        : actual.orchestrateHbsToolExecution(...args)
    ),
  }
})

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock({
  shell: { trashItem: workspaceToolMocks.trashItem },
}).electronMock)

import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { compileRuntimeToolSurface } from '@shared/tools/runtimeToolSurfaceCompiler'
import {
  createPrecommittedProviderAssistantMessageID,
  createProviderToolInvocationSource,
} from '@shared/providers/providerToolInvocationSource'
import type { HbsBuiltInPermissionProfileId } from '@shared/permissions/permissionProfiles'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { digestCanonicalRuntimeJson } from '../harness/runtime-control/canonical-runtime-json'
import type { MainHostDurableExecutionObserver } from '../harness/runtime-control/main-host-durable-execution-observer'
import { executeCapability } from '../harness/runtime-control/runtime-capability-executor'
import { projectHbsHarnessWorkspaceToolDefinitions } from '../harness/chat/hbs-harness-workspace-runtime-tools'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { issueHbsBaselineToolExecutionGrant } from '../tools/permissions/baseline-tool-execution-grant'
import { createHbsTurnPermissionState } from '../tools/permissions/test-support/create-turn-permission-state'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  issueMainOwnedWorkspaceContext,
} from '../workspace/files/workspace-filesystem-authority-composition'
import {
  installWorkspaceFilesystemAuthorityPort,
  type WorkspaceFilesystemAuthorityPort,
} from '../workspace/files/workspace-filesystem-authority-port'
import { releaseMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import type {
  AIProvider,
  HostRuntimeCapabilityExecution,
  HostRuntimeCapabilityRejection,
} from './types'
import { ProviderManager } from './provider-manager'
import { dispatchSyntheticProviderForTest } from './test-support/provider-manager-synthetic-dispatch'

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const

function createWorkspaceDirectory(prefix: string, createdRoots: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  createdRoots.push(root)
  for (const name of ['.git', '.agents', '.codex']) fs.mkdirSync(path.join(root, name))
  return fs.realpathSync.native(root)
}

function buildPermissionState(input: Readonly<{
  profileId: HbsBuiltInPermissionProfileId
  root: string
  sessionId: string
  workspaceId: string
  turnId: string
}>) {
  const binding = resolveMainHbsWorkspaceBinding({
    sessionId: input.sessionId,
    selectors: [input.root],
    platform: 'win32',
    registeredWorkspaces: [{ id: input.workspaceId, path: input.root, sessionId: input.sessionId }],
  })
  if (binding.status !== 'ready') throw new Error(binding.reasonCode)
  const resolution = createHbsTurnPermissionState({
    sessionId: input.sessionId,
    turnId: input.turnId,
    workspaceBinding: binding.binding,
    selection: {
      schemaVersion: 1,
      sessionId: input.sessionId,
      profileId: input.profileId,
      revision: 1,
      source: 'session-metadata',
    },
    platform: 'win32',
    sourceEnvironment: {},
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.state
}

describe('ProviderManager Main-owned workspace tools', () => {
  const SESSION_ID = 'session-main-owned-workspace-tools'
  const WORKSPACE_ID = 'workspace-main-owned-workspace-tools'
  const createdRoots: string[] = []
  const issuedContexts: ToolExecutionContext[] = []
  let workspaceRoot = ''
  let workspaceEntries: Array<{
    id: string
    name: string
    path: string
    branch: string
    sessionId: string
  }> = []
  let releasePort: (() => void) | undefined
  let authorityPort: WorkspaceFilesystemAuthorityPort
  let directCallSequence = 0

  function temporaryRoot(label: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `hbs-main-workspace-tools-${label}-`))
    createdRoots.push(root)
    return root
  }

  async function runStructuredSearchFixture(input: Readonly<{
    cwd: string
    argv: readonly string[]
    maxResults: number
  }>) {
    expect(input.argv.slice(-2)).toEqual(['needle', 'file-000000'])
    expect(input.maxResults).toBe(100)
    expect(path.resolve(input.cwd)).not.toBe(path.resolve(workspaceRoot))

    const snapshotNames = fs.readdirSync(input.cwd, { withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => entry.name)
      .sort()
    if (snapshotNames.length !== 1) {
      throw new Error(`Expected one descriptor-checked search snapshot, received ${snapshotNames.length}`)
    }
    const snapshotPath = path.join(input.cwd, snapshotNames[0]!)
    const lines = fs.readFileSync(snapshotPath, 'utf8').split(/\r?\n/)
    const matchingLineIndex = lines.findIndex(line => line.includes('needle'))
    if (matchingLineIndex < 0) throw new Error('Expected the search snapshot to contain the fixture match')

    return {
      output: `${JSON.stringify({
        type: 'match',
        data: {
          path: { text: snapshotNames[0] },
          lines: { text: `${lines[matchingLineIndex]}\n` },
          line_number: matchingLineIndex + 1,
        },
      })}\n`,
      limited: false,
    }
  }

  function permissionState(
    profileId: HbsBuiltInPermissionProfileId,
    input: Readonly<{ root?: string; sessionId?: string; workspaceId?: string; turnId?: string }> = {},
  ) {
    return buildPermissionState({
      profileId,
      root: input.root ?? workspaceRoot,
      sessionId: input.sessionId ?? SESSION_ID,
      workspaceId: input.workspaceId ?? WORKSPACE_ID,
      turnId: input.turnId ?? 'turn-main-owned-workspace-tools',
    })
  }

  function executionContext(
    accessMode: 'read-only' | 'workspace-write',
    input: Readonly<{ root?: string; sessionId?: string; workspaceId?: string }> = {},
  ): ToolExecutionContext {
    const root = input.root ?? workspaceRoot
    const workspaceId = input.workspaceId ?? WORKSPACE_ID
    const sessionId = input.sessionId ?? SESSION_ID
    const entries = root === workspaceRoot
      ? workspaceEntries
      : [{ id: workspaceId, name: workspaceId, path: root, branch: '', sessionId }]
    const context = issueMainOwnedWorkspaceContext(
      { loadWorkspaces: () => entries },
      { workspaceId, folderPath: root, accessMode, sessionId, actor: 'main-agent', persistence: 'runtime' },
    )
    issuedContexts.push(context)
    return context
  }

  function installDirectProvider(manager: ProviderManager, provider: AIProvider): void {
    const internals = manager as unknown as {
      activeProvider: AIProvider | null
      sessionProviders: Map<string, AIProvider>
      nativeExecutionProviders: WeakSet<AIProvider>
    }
    internals.activeProvider = provider
    internals.sessionProviders.set(SESSION_ID, provider)
    internals.nativeExecutionProviders.add(provider)
  }

  function createTestDurableExecutionObserver(): MainHostDurableExecutionObserver {
    const invocationId = 'd'.repeat(64)
    const admittedLease = Object.freeze({ invocationId, version: 1, state: 'admitted' as const })
    const effectLease = Object.freeze({ invocationId, version: 2, state: 'effect' as const })
    return Object.freeze({
      admit: () => Object.freeze({ kind: 'fresh' as const, lease: admittedLease }),
      markEffect: () => effectLease,
      settleResult: (
        _lease: Parameters<MainHostDurableExecutionObserver['settleResult']>[0],
        result: Parameters<MainHostDurableExecutionObserver['settleResult']>[1],
      ) => {
        const resultDigest = digestCanonicalRuntimeJson(result)
        if (!resultDigest) throw new Error('Expected canonical durable result')
        return Object.freeze({ invocationId, resultDigest })
      },
      settleUnknown: () => Object.freeze({ invocationId, state: 'unknown' as const }),
    })
  }

  async function drain(stream: AsyncIterable<unknown>): Promise<void> {
    for await (const _chunk of stream) {
      // Drain the Host-owned dispatch so its closer seals all receipts.
    }
  }

  async function executeStructuredCapability(input: Readonly<{
    name: Parameters<typeof createBuiltinCapability>[0]
    args: Record<string, unknown>
    profileId?: HbsBuiltInPermissionProfileId
    context?: ToolExecutionContext
  }>) {
    const capability = createBuiltinCapability(input.name)
    const state = permissionState(input.profileId ?? ':read-only')
    const providerToolCallIdentity = `direct-call-${++directCallSequence}`
    const grant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity,
      capabilityId: capability.id,
      args: input.args,
    })
    if (!grant) throw new Error('Expected baseline grant')
    return await executeCapability({
      capability,
      args: input.args,
      sessionId: SESSION_ID,
      backendType: 'native_agent',
      workspacePath: workspaceRoot,
    }, {
      permissionState: state,
      baselineGrant: grant,
      executionContext: input.context ?? executionContext(
        input.profileId === ':workspace' || input.profileId === ':danger-full-access'
          ? 'workspace-write'
          : 'read-only',
      ),
      providerToolCallIdentity,
    })
  }

  beforeEach(() => {
    workspaceToolMocks.interceptOrchestrator = false
    workspaceToolMocks.resolveExecutable.mockReset()
    workspaceToolMocks.resolveExecutable.mockReturnValue({ status: 'resolved', executablePath: 'test-rg' })
    workspaceToolMocks.runSearchProcess.mockReset()
    workspaceToolMocks.runSearchProcess.mockImplementation(runStructuredSearchFixture)
    workspaceRoot = createWorkspaceDirectory('hbs-main-workspace-tools-workspace-', createdRoots)
    workspaceEntries = [{ id: WORKSPACE_ID, name: WORKSPACE_ID, path: workspaceRoot, branch: '', sessionId: SESSION_ID }]
    authorityPort = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => workspaceEntries })
    releasePort = installWorkspaceFilesystemAuthorityPort(authorityPort)
  })

  afterEach(() => {
    for (const context of issuedContexts.splice(0)) releaseMainWorkspaceToolExecutionContext(context)
    releasePort?.()
    releasePort = undefined
    for (const root of [...createdRoots.splice(0), ...workspaceToolMocks.searchInputRoots.splice(0)]) {
      fs.rmSync(root, RM_OPTIONS)
    }
    vi.clearAllMocks()
  })

  it('executes provider read, write, and canonical move calls through the exact workspace authority', async () => {
    fs.writeFileSync(path.join(workspaceRoot, 'probe.txt'), 'alpha', 'utf8')
    fs.writeFileSync(path.join(workspaceRoot, 'move-source.txt'), 'move-me', 'utf8')
    const outcomes: Array<HostRuntimeCapabilityExecution | HostRuntimeCapabilityRejection | null> = []
    const messageID = createPrecommittedProviderAssistantMessageID({
      protocol: 'openai-compatible',
      transcriptKey: SESSION_ID,
      turnSequence: 1,
    })
    const provider: AIProvider = {
      name: 'main-owned-workspace-tools-provider',
      contextHistoryOwnership: 'host_full',
      async *sendMessage(params) {
        expect(params).not.toHaveProperty('hostNativeToolExecutionContext')
        expect(params).not.toHaveProperty('hostExecutionContext')
        const execute = params.hostRuntimeCapabilityExecutor
        if (!execute) throw new Error('Expected the Host executor.')
        for (const [callID, capabilityId, args] of [
          ['call-read', 'builtin:profile-tools:file_read', { path: 'probe.txt' }],
          ['call-write', 'builtin:profile-tools:file_write', { path: 'probe.txt', content: 'beta' }],
          ['call-move', 'builtin:profile-tools:file_move', { path: 'move-source.txt', destination_path: 'move-destination.txt' }],
        ] as const) {
          const source = createProviderToolInvocationSource({ turn: { messageID }, callID })
          const outcome = await execute({ toolCallId: callID, capabilityId, args, source })
          outcomes.push(outcome)
          if (outcome && 'takeHostExecutionReceipt' in outcome) {
            expect(outcome.takeHostExecutionReceipt()).toEqual(expect.any(String))
          }
        }
        yield { type: 'done', content: '', finishReason: 'stop' }
      },
      stop: vi.fn(),
    }
    const durableExecutionObserver = createTestDurableExecutionObserver()
    const manager = new ProviderManager()
    installDirectProvider(manager, provider)

    await drain(dispatchSyntheticProviderForTest(manager, {
      messages: [{ role: 'user', content: 'Read then update probe.txt.' }],
      sessionId: SESSION_ID,
      cwd: workspaceRoot,
      allowedTools: ['file_read', 'file_write', 'file_move'],
      capabilityEntries: [createBuiltinCapability('file_read'), createBuiltinCapability('file_write'), createBuiltinCapability('file_move')],
      hostExecutionContext: executionContext('workspace-write'),
      hostTurnPermissionState: permissionState(':workspace'),
    }, () => durableExecutionObserver))

    expect(outcomes[0]).toMatchObject({ result: { ok: true, output: { toolName: 'file_read', data: { content: 'alpha' } } } })
    expect(outcomes[1]).toMatchObject({ result: { ok: true, output: { toolName: 'file_write' } } })
    expect(outcomes[2]).toMatchObject({ result: { ok: true, output: { toolName: 'file_move' } } })
    expect(fs.readFileSync(path.join(workspaceRoot, 'probe.txt'), 'utf8')).toBe('beta')
    expect(fs.existsSync(path.join(workspaceRoot, 'move-source.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(workspaceRoot, 'move-destination.txt'), 'utf8')).toBe('move-me')
    manager.destroyAll()
  })

  it.each([':read-only', ':workspace'] as const)('honors %s broad reads outside the workspace while rejecting junction redirection', async profileId => {
    const outside = temporaryRoot('outside')
    const reference = path.join(outside, 'reference.txt')
    fs.writeFileSync(reference, 'external-reference', 'utf8')
    fs.symlinkSync(outside, path.join(workspaceRoot, 'outside-link'), 'junction')
    const outcomes: Array<HostRuntimeCapabilityExecution | HostRuntimeCapabilityRejection | null> = []
    const messageID = createPrecommittedProviderAssistantMessageID({
      protocol: 'openai-compatible',
      transcriptKey: SESSION_ID,
      turnSequence: 2,
    })
    const provider: AIProvider = {
      name: 'workspace-read-scope-test-provider',
      contextHistoryOwnership: 'host_full',
      async *sendMessage(params) {
        const execute = params.hostRuntimeCapabilityExecutor
        if (!execute) throw new Error('Expected the Host executor.')
        for (const [callID, requestedPath] of [
          ['call-parent', path.relative(workspaceRoot, reference)],
          ['call-absolute', reference],
          ['call-junction', 'outside-link/reference.txt'],
        ] as const) {
          outcomes.push(await execute({
            toolCallId: callID,
            capabilityId: 'builtin:profile-tools:file_read',
            args: { path: requestedPath },
            source: createProviderToolInvocationSource({ turn: { messageID }, callID }),
          }))
        }
        yield { type: 'done', content: '', finishReason: 'stop' }
      },
      stop: vi.fn(),
    }
    const manager = new ProviderManager()
    installDirectProvider(manager, provider)

    await drain(dispatchSyntheticProviderForTest(manager, {
      messages: [{ role: 'user', content: 'Read the external reference by relative, absolute and junction paths.' }],
      sessionId: SESSION_ID,
      cwd: workspaceRoot,
      allowedTools: ['file_read'],
      capabilityEntries: [createBuiltinCapability('file_read')],
      hostExecutionContext: executionContext(profileId === ':workspace' ? 'workspace-write' : 'read-only'),
      hostTurnPermissionState: permissionState(profileId),
    }))

    expect(outcomes).toHaveLength(3)
    for (const outcome of outcomes.slice(0, 2)) {
      expect(outcome).toMatchObject({ result: { ok: true, output: { data: { path: reference, content: 'external-reference' } } } })
    }
    expect(outcomes[2]).toMatchObject({ result: { ok: false } })
    expect(JSON.stringify(outcomes[2])).toContain('workspace_path_reparse_escape')
    expect(JSON.stringify(outcomes[2])).not.toContain('external-reference')
    manager.destroyAll()
  })

  it('lists, globs, and searches only descriptor-checked workspace snapshots', async () => {
    fs.mkdirSync(path.join(workspaceRoot, 'src'))
    fs.writeFileSync(path.join(workspaceRoot, 'src', 'alpha.txt'), 'needle one\nplain', 'utf8')
    fs.writeFileSync(path.join(workspaceRoot, 'src', 'beta.md'), 'needle two', 'utf8')

    const listed = await executeStructuredCapability({ name: 'list_files', args: { path: 'src', recursive: true } })
    const globbed = await executeStructuredCapability({ name: 'glob_files', args: { path: 'src', pattern: '**/*.txt' } })
    const searched = await executeStructuredCapability({ name: 'search_files', args: { path: 'src', pattern: 'needle', glob: '**/*.txt' } })

    expect(listed).toMatchObject({ ok: true, output: { data: { entries: ['src/alpha.txt', 'src/beta.md'] } } })
    expect(globbed).toMatchObject({ ok: true, output: { data: { matches: [{ path: 'src/alpha.txt', kind: 'file' }] } } })
    expect(searched).toMatchObject({ ok: true, output: { data: { matches: ['src/alpha.txt:1:needle one'] } } })
    expect(workspaceToolMocks.resolveExecutable).toHaveBeenCalledWith({
      names: process.platform === 'win32' ? ['rg.exe', 'rg'] : ['rg'],
    })
    expect(workspaceToolMocks.runSearchProcess).toHaveBeenCalledTimes(1)
  })

  it('rejects list, glob, and search roots that are junctions', async () => {
    const outside = temporaryRoot('structured-read-outside')
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret', 'utf8')
    fs.symlinkSync(outside, path.join(workspaceRoot, 'outside-link'), 'junction')

    const outcomes = await Promise.all([
      executeStructuredCapability({ name: 'list_files', args: { path: 'outside-link' } }),
      executeStructuredCapability({ name: 'glob_files', args: { path: 'outside-link', pattern: '**/*' } }),
      executeStructuredCapability({ name: 'search_files', args: { path: 'outside-link', pattern: 'outside-secret' } }),
    ])

    for (const outcome of outcomes) {
      expect(outcome.ok).toBe(false)
      expect(JSON.stringify(outcome)).not.toContain('outside-secret')
    }
  })

  it('rejects a directory replaced by a junction during structured traversal', async () => {
    const outside = temporaryRoot('traversal-race-outside')
    const raceRoot = path.join(workspaceRoot, 'race')
    const movedRoot = path.join(workspaceRoot, 'race-original')
    fs.mkdirSync(raceRoot)
    fs.writeFileSync(path.join(raceRoot, 'safe.txt'), 'safe', 'utf8')
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret', 'utf8')
    const originalReaddir = fs.promises.readdir.bind(fs.promises)
    const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementationOnce(((...args: unknown[]) => {
      fs.renameSync(raceRoot, movedRoot)
      fs.symlinkSync(outside, raceRoot, 'junction')
      return originalReaddir(...args as Parameters<typeof fs.promises.readdir>)
    }) as typeof fs.promises.readdir)

    try {
      const outcome = await executeStructuredCapability({ name: 'list_files', args: { path: 'race', recursive: true } })
      expect(outcome.ok).toBe(false)
      expect(JSON.stringify(outcome)).not.toContain('outside-secret')
    } finally {
      readdirSpy.mockRestore()
      if (fs.existsSync(raceRoot)) fs.unlinkSync(raceRoot)
      if (fs.existsSync(movedRoot)) fs.renameSync(movedRoot, raceRoot)
    }
  })

  it('does not verify a committed write through a parent replaced by a junction', async () => {
    const outside = temporaryRoot('write-race-outside')
    const writeRoot = path.join(workspaceRoot, 'write-race')
    const movedRoot = path.join(workspaceRoot, 'write-race-original')
    fs.mkdirSync(writeRoot)
    fs.writeFileSync(path.join(writeRoot, 'probe.txt'), 'old', 'utf8')
    fs.writeFileSync(path.join(outside, 'probe.txt'), 'outside-secret', 'utf8')

    expect((await executeStructuredCapability({ name: 'file_read', args: { path: 'write-race/probe.txt' } })).ok).toBe(true)

    releasePort?.()
    const baseAuthority = authorityPort
    releasePort = installWorkspaceFilesystemAuthorityPort(Object.freeze({
      ...baseAuthority,
      writeHostAuthorizedFileAsync: async (input: Parameters<WorkspaceFilesystemAuthorityPort['writeHostAuthorizedFile']>[0]) => {
        const result = await baseAuthority.writeHostAuthorizedFileAsync(input)
        fs.renameSync(writeRoot, movedRoot)
        fs.symlinkSync(outside, writeRoot, 'junction')
        return result
      },
    }))
    const outcome = await executeStructuredCapability({
      name: 'file_write',
      args: { path: 'write-race/probe.txt', content: 'updated' },
      profileId: ':workspace',
    })

    expect(outcome.ok).toBe(false)
    expect(JSON.stringify(outcome)).not.toContain('outside-secret')
    expect(fs.readFileSync(path.join(outside, 'probe.txt'), 'utf8')).toBe('outside-secret')
    fs.unlinkSync(writeRoot)
    fs.renameSync(movedRoot, writeRoot)
  })

  it('rejects cross-session/workspace contexts, forged clones, unregistered roots, and read-only writes', async () => {
    const otherRoot = createWorkspaceDirectory('hbs-main-workspace-tools-other-', createdRoots)
    expect(() => issueMainOwnedWorkspaceContext(
      { loadWorkspaces: () => workspaceEntries },
      { folderPath: otherRoot, accessMode: 'read-only', sessionId: SESSION_ID },
    )).toThrow('workspace_selector_not_registered')

    const state = permissionState(':read-only')
    const canonical = createBuiltinCapability('file_write')
    const args = { path: 'denied.txt', content: 'must-not-write' }
    const request = {
      capability: canonical,
      args,
      sessionId: SESSION_ID,
      backendType: 'native_agent' as const,
      workspacePath: workspaceRoot,
    }
    const context = executionContext('workspace-write')
    const grant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity: 'readonly-write-call',
      capabilityId: canonical.id,
      args,
    })
    if (!grant) throw new Error('Expected baseline grant')
    expect(await executeCapability(request, {
      permissionState: state,
      baselineGrant: grant,
      executionContext: context,
      providerToolCallIdentity: 'readonly-write-call',
    })).toMatchObject({ ok: false, status: 'blocked', error: 'hbs_permission_profile_write_denied' })
    expect(fs.existsSync(path.join(workspaceRoot, 'denied.txt'))).toBe(false)

    const clonedGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity: 'clone-call',
      capabilityId: createBuiltinCapability('file_read').id,
      args: { path: 'missing.txt' },
    })
    if (!clonedGrant) throw new Error('Expected clone baseline grant')
    expect(await executeCapability({
      ...request,
      capability: createBuiltinCapability('file_read'),
      args: { path: 'missing.txt' },
    }, {
      permissionState: state,
      baselineGrant: clonedGrant,
      executionContext: { ...context },
      providerToolCallIdentity: 'clone-call',
    })).toMatchObject({ ok: false, status: 'blocked', error: 'workspace_authority_not_main_issued' })

    const otherContext = executionContext('read-only', {
      root: otherRoot,
      workspaceId: 'workspace-other',
      sessionId: 'session-other',
    })
    const crossGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity: 'cross-call',
      capabilityId: createBuiltinCapability('file_read').id,
      args: { path: 'anything.txt' },
    })
    if (!crossGrant) throw new Error('Expected cross baseline grant')
    expect(await executeCapability({
      ...request,
      capability: createBuiltinCapability('file_read'),
      args: { path: 'anything.txt' },
    }, {
      permissionState: state,
      baselineGrant: crossGrant,
      executionContext: otherContext,
      providerToolCallIdentity: 'cross-call',
    })).toMatchObject({ ok: false, status: 'blocked', error: 'hbs_permission_turn_context_mismatch' })
  })
})

describe('production Direct API structured file mutation surface and delete boundary', () => {
  const FILE_MUTATION_TOOL_NAMES = ['file_delete', 'file_move'] as const
  const sessionId = 'session-structured-delete-contract'
  const workspaceId = 'workspace-structured-delete-contract'
  const createdRoots: string[] = []
  let workspaceRoot = ''
  let releaseAuthorityPort: (() => void) | undefined
  let executionContext: ReturnType<typeof issueMainOwnedWorkspaceContext> | undefined

  function unavailableCapability(
    name: typeof FILE_MUTATION_TOOL_NAMES[number],
    unavailable: 'disabled' | 'unmounted' | 'unexecutable',
  ): RuntimeCapabilityEntry {
    const capability = createBuiltinCapability(name)
    if (unavailable === 'disabled') return { ...capability, enabled: false }
    if (unavailable === 'unmounted') return { ...capability, mounted: false }
    return { ...capability, audit: { ...capability.audit, executable: false, state: 'unsupported' } }
  }

  beforeEach(() => {
    workspaceToolMocks.interceptOrchestrator = true
    workspaceToolMocks.orchestrateHbsToolExecution.mockReset()
    workspaceToolMocks.trashItem.mockReset()
    workspaceRoot = createWorkspaceDirectory('hbs-structured-delete-contract-', createdRoots)
    const workspaces = [{ id: workspaceId, name: workspaceId, path: workspaceRoot, branch: '', sessionId }]
    const dependencies = { loadWorkspaces: () => workspaces }
    executionContext = issueMainOwnedWorkspaceContext(dependencies, {
      workspaceId,
      folderPath: workspaceRoot,
      accessMode: 'workspace-write',
      sessionId,
      actor: 'main-agent',
      persistence: 'runtime',
    })
    releaseAuthorityPort = installWorkspaceFilesystemAuthorityPort(
      createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies),
    )
    workspaceToolMocks.trashItem.mockImplementation(async (absolutePath: string) => {
      fs.unlinkSync(absolutePath)
    })
  })

  afterEach(() => {
    workspaceToolMocks.interceptOrchestrator = false
    if (executionContext) releaseMainWorkspaceToolExecutionContext(executionContext)
    executionContext = undefined
    releaseAuthorityPort?.()
    releaseAuthorityPort = undefined
    for (const root of createdRoots.splice(0)) fs.rmSync(root, RM_OPTIONS)
    workspaceRoot = ''
    vi.clearAllMocks()
  })

  it('projects mounted coding capabilities through the final Provider wire names and hides unavailable claims', () => {
    const mounted = compileRuntimeToolSurface({
      scenario: 'coding',
      requestedAllowedToolsSource: 'profile-default',
      requestedAllowedTools: [...FILE_MUTATION_TOOL_NAMES],
      capabilityEntries: FILE_MUTATION_TOOL_NAMES.map(createBuiltinCapability),
    })

    expect(mounted.allowedTools.filter(toolName =>
      FILE_MUTATION_TOOL_NAMES.includes(toolName as typeof FILE_MUTATION_TOOL_NAMES[number]),
    )).toEqual(FILE_MUTATION_TOOL_NAMES)
    expect(mounted.executableToolNames).toEqual(FILE_MUTATION_TOOL_NAMES)
    expect(projectHbsHarnessWorkspaceToolDefinitions(mounted.executableToolNames)
      .map(tool => tool.name)
      .filter(toolName => ['trash_files', 'move', 'rename'].includes(toolName))).toEqual(['move', 'trash_files'])

    const unavailable = compileRuntimeToolSurface({
      scenario: 'coding',
      requestedAllowedToolsSource: 'profile-default',
      requestedAllowedTools: [...FILE_MUTATION_TOOL_NAMES],
      capabilityEntries: [
        unavailableCapability('file_delete', 'disabled'),
        unavailableCapability('file_move', 'unmounted'),
        unavailableCapability('file_move', 'unexecutable'),
      ],
    })

    expect(unavailable.allowedTools).not.toEqual(expect.arrayContaining(['file_delete', 'file_move']))
    expect(unavailable.capabilityEntries).toEqual([])
    expect(projectHbsHarnessWorkspaceToolDefinitions(unavailable.executableToolNames).map(tool => tool.name))
      .not.toEqual(expect.arrayContaining(['trash_files', 'move']))
  })

  it('uses recoverable trash through Main and never enters command orchestration', async () => {
    const targetPath = path.join(workspaceRoot, 'perm-test.txt')
    fs.writeFileSync(targetPath, 'temporary permission probe', 'utf8')
    const state = buildPermissionState({
      profileId: ':workspace',
      root: workspaceRoot,
      sessionId,
      workspaceId,
      turnId: 'turn-structured-delete-contract',
    })
    const capability = createBuiltinCapability('file_delete')
    const args = { path: 'perm-test.txt' }
    const providerToolCallIdentity = 'provider-delete-call'
    const baselineGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity,
      capabilityId: capability.id,
      args,
    })
    if (!baselineGrant || !executionContext) throw new Error('Main authority was not issued')

    const result = await executeCapability({
      capability,
      args,
      sessionId,
      backendType: 'native_agent',
      workspacePath: workspaceRoot,
    }, {
      permissionState: state,
      baselineGrant,
      executionContext,
      providerToolCallIdentity,
    })

    expect(result).toMatchObject({
      ok: true,
      status: 'completed',
      dispatch: {
        target: 'runtime-host',
        handler: 'main-owned-workspace-filesystem-authority',
        command: 'file_delete',
      },
      output: {
        ok: true,
        toolName: 'file_delete',
        data: {
          path: 'perm-test.txt',
          deleted: true,
          recoverable: true,
          deleteSummary: { readback: { recoveryAvailable: true } },
        },
      },
    })
    expect(workspaceToolMocks.trashItem).toHaveBeenCalledTimes(1)
    expect(workspaceToolMocks.trashItem).toHaveBeenCalledWith(targetPath)
    expect(workspaceToolMocks.orchestrateHbsToolExecution).not.toHaveBeenCalled()
    expect(fs.existsSync(targetPath)).toBe(false)
  })
})
