// SPDX-License-Identifier: MPL-2.0
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { SHELL_COMMAND_DEFAULT_TIMEOUT_MS } from '@shared/commands/shellCommandContract'
import type { ShellCommandLifecycleBinding } from '@shared/commands/shellCommandLifecycle'
import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from '@shared/commands/runtimeCommandLimits'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  compileCommandSandboxPolicy,
  createExplicitFullAccessBackendCapability,
  createUnavailableRestrictedSandboxBackendCapability,
  resolveCommandSandboxPolicy,
  type CommandSandboxBackendCapability,
  type CommandSandboxMode,
  type CommandSandboxPolicy,
} from '../../sandbox/command-sandbox-policy'
import type { RuntimeCommandSandboxEvidence } from './runtime-command-broker-protocol'
import type { SandboxCommandTerminationReason } from './sandbox-command-supervisor'
import { installToolsRuntimeLocaleGuardPort } from './runtime-locale-guard-port'
import {
  buildProviderNeutralCommandSandboxReceipt,
} from './provider-neutral-command-sandbox-receipt'
import {
  adaptProviderNeutralCommandResultToRuntimeTool,
  createProviderNeutralCommandService,
  type ProviderNeutralCommandServiceOptions,
} from './provider-neutral-command-service'
import {
  createSandboxCommandTaskManager,
} from './sandbox-command-task-manager'
import {
  createRuntimeCommandUnifiedExecReadArgs,
  executeRuntimeCommandUnifiedWriteStdin,
  formatRuntimeCommandUnifiedExecMiddleOmissionMarker,
  projectRuntimeCommandUnifiedExecInitialPage,
  releaseRuntimeCommandUnifiedExecSession,
} from './runtime-command-unified-exec-session'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

let artifactDirectory = ''
let services: ReturnType<typeof createProviderNeutralCommandService>[] = []
let nextTaskId = 0

function testLifecycle(
  overrides: Partial<ShellCommandLifecycleBinding> = {},
): Readonly<ShellCommandLifecycleBinding> {
  return Object.freeze({
    schemaVersion: 1,
    description: null,
    runInBackground: false,
    backgroundEnabled: true,
    foregroundTimeoutMs: 120_000,
    autoBackgroundAfterMs: 15_000,
    backgroundLeaseMs: 120_000,
    hardSafetyTimeoutMs: 86_400_000,
    ...overrides,
  })
}

beforeAll(() => {
  installToolsRuntimeLocaleGuardPort({
    createRuntimeProcessLocaleGuard: () => ({
      env: {},
      snapshot: {
        schemaVersion: 1,
        platform: 'win32',
        shellKind: 'unknown',
        preferredEncoding: 'utf-8',
        fallbackEncodings: [],
        utf8ShimApplied: false,
        envOverrides: {},
      },
    }),
    createRuntimeOutputDecoder: (_guard, options = {}) => {
      const primaryEncoding = options.primaryEncoding ?? 'utf-8'
      const decoder = new TextDecoder(primaryEncoding)
      return {
        decode: (chunk: Uint8Array) => decoder.decode(chunk, { stream: true }),
        flush: () => decoder.decode(),
        summary: () => ({
          primaryEncoding,
          currentEncoding: primaryEncoding,
          fallbackDecodeCount: 0,
          replacementCount: 0,
          corruptionDetected: false,
        }),
      }
    },
    mergeRuntimeOutputDecodingSummaries: (stdout) => stdout,
  })
})

beforeEach(async () => {
  await mkdir(ARTIFACT_ROOT, { recursive: true })
  artifactDirectory = await mkdtemp(path.join(ARTIFACT_ROOT, 'provider-neutral-receipt-'))
  services = []
  nextTaskId = 0
})

afterEach(async () => {
  vi.useRealTimers()
  await Promise.allSettled(services.map((service) => service.shutdown()))
  if (artifactDirectory) {
    await rm(artifactDirectory, { recursive: true, force: true })
  }
})

type TestSandboxEvidenceFactory = (
  policy: Readonly<CommandSandboxPolicy>,
) => RuntimeCommandSandboxEvidence | undefined

function createTestService(evidenceFactory?: TestSandboxEvidenceFactory) {
  const launcherFactory: ProviderNeutralCommandServiceOptions['launcherFactory'] = {
    create: vi.fn(({ sandboxPolicy }) => ({
      launch: vi.fn(async () => {
        const sandboxEvidence = evidenceFactory?.(sandboxPolicy)
        return {
          stdout: null,
          stderr: null,
          completion: Promise.resolve({ exitCode: 0 }),
          killTree: vi.fn(async () => undefined),
          ...(sandboxEvidence ? { sandboxEvidence } : {}),
        }
      }),
    })),
  }
  const service = createProviderNeutralCommandService({
    launcherFactory,
    outputDirectory: artifactDirectory,
    createTaskId: () => `receipt-task-${nextTaskId += 1}`,
    recoverPersistedTasks: false,
  })
  services.push(service)
  return service
}

function createRestrictedSandboxEvidence(
  policy: Readonly<CommandSandboxPolicy>,
  networkAccess: 'restricted' | 'enabled' = policy.network.access,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'codex_native_windows_elevated'
  schemaVersion: 3
}> {
  return {
    type: 'codex_native_windows_elevated',
    schemaVersion: 3,
    policySha256: policy.policySha256,
    networkAccess,
    filesystemEnforcement: 'acl_and_write_restricted_token',
    networkEnforcement: networkAccess === 'restricted'
      ? 'windows_firewall_offline_account'
      : 'online_account',
    processTreeEnforcement: 'atomic_job_assignment',
    setupDeepReadinessVerified: true,
    runtimeAclPolicyApplied: true,
    nullDeviceAclApplied: true,
    setupWasLaunched: false,
    runnerProcessId: 101,
    targetProcessId: 102,
    runnerAccountSid: 'S-1-5-21-1-2-3-1001',
    restrictedTokenFlags: 0x0d,
    restrictingSidsSha256: `sha256:${'a'.repeat(64)}`,
    privateDesktopUsed: true,
    privateDesktopName: `HBSSandboxDesktop-${'b'.repeat(32)}`,
    jobLimitFlags: 0x2800,
    pipeClientPidVerified: true,
    targetTokenReverified: true,
    atomicJobMembershipReverified: true,
    jobAllowsBreakaway: true,
    terminalSession: { type: 'pipes', stdinOpen: false },
  }
}

function createLegacyRestrictedSandboxEvidence(
  policy: Readonly<CommandSandboxPolicy>,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'codex_native_windows_elevated'
  schemaVersion: 1
}> {
  const { terminalSession: _terminalSession, ...current } = createRestrictedSandboxEvidence(policy)
  return {
    ...current,
    schemaVersion: 1,
    jobLimitFlags: 0x2000,
    jobAllowsBreakaway: false,
  }
}

function createFullAccessSandboxEvidence(
  policy: Readonly<CommandSandboxPolicy>,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'explicit_host_full_access'
  schemaVersion: 2
}> {
  return {
    type: 'explicit_host_full_access',
    schemaVersion: 2,
    policySha256: policy.policySha256,
    filesystemEnforcement: 'not_enforced',
    networkEnforcement: 'not_enforced',
    processTreeEnforcement: 'atomic_job_assignment',
    jobLimitFlags: 0x2000,
    atomicJobMembershipReverified: true,
    terminalSession: { type: 'pipes', stdinOpen: false },
  }
}

function createUnelevatedSandboxEvidence(
  policy: Readonly<CommandSandboxPolicy>,
  networkAccess: 'restricted' | 'enabled' = policy.network.access,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'codex_native_windows_unelevated'
  schemaVersion: 3
}> {
  return {
    type: 'codex_native_windows_unelevated',
    schemaVersion: 3,
    policySha256: policy.policySha256,
    networkAccess,
    filesystemEnforcement: 'capability_acl_and_write_restricted_token',
    networkEnforcement: networkAccess === 'restricted'
      ? 'environment_offline_controls'
      : 'enabled',
    processTreeEnforcement: 'atomic_job_assignment',
    runtimeAclPolicyApplied: true,
    nullDeviceAclApplied: true,
    targetProcessId: 102,
    currentUserSid: 'S-1-5-21-1-2-3-1001',
    restrictedTokenFlags: 0x0d,
    restrictingSidsSha256: `sha256:${'c'.repeat(64)}`,
    privateDesktopUsed: true,
    privateDesktopName: `HBSSandboxDesktop-${'d'.repeat(32)}`,
    jobLimitFlags: 0x2800,
    targetTokenReverified: true,
    atomicJobMembershipReverified: true,
    jobAllowsBreakaway: true,
    environmentOfflineControlsApplied: networkAccess === 'restricted',
    terminalSession: { type: 'pipes', stdinOpen: false },
  }
}

function createTestRestrictedSandboxBackend(): Readonly<CommandSandboxBackendCapability> {
  return Object.freeze({
    kind: 'codex-compatible-native',
    available: true,
    supportedModes: Object.freeze(['read-only', 'workspace-write'] as const),
    filesystemEnforcement: 'enforced',
    networkEnforcement: 'enforced',
    processTreeEnforcement: 'enforced',
    unavailableReasons: Object.freeze([]),
  })
}

function createTestUnelevatedSandboxBackend(): Readonly<CommandSandboxBackendCapability> {
  return Object.freeze({
    ...createTestRestrictedSandboxBackend(),
    networkEnforcement: 'environment_restricted',
  })
}

async function executeCommand(input: {
  mode: CommandSandboxMode
  sandboxBackend?: Readonly<CommandSandboxBackendCapability>
  evidenceFactory?: TestSandboxEvidenceFactory
}) {
  const fullAccess = input.mode === 'danger-full-access'
  const service = createTestService(input.evidenceFactory)
  return await service.execute({
    lifecycle: testLifecycle(),
    input: { command: 'echo receipt' },
    sessionId: 'provider-neutral-receipt-session',
    sandboxMode: input.mode,
    ...(input.mode === 'workspace-write'
      ? { workspaceRoots: [path.resolve('.')] }
      : {}),
    sandboxBackend: input.sandboxBackend ?? (fullAccess
      ? createExplicitFullAccessBackendCapability({ available: true })
      : createTestRestrictedSandboxBackend()),
  })
}

describe('provider-neutral SandboxPolicy boundary', () => {
  it('returns the observed exit and the local fact error independently', async () => {
    const terminal = { exitCode: 0, signal: null, targetProcessSpawnState: 'started' as const,
      targetProcessFinalStateKnown: true, factErrorCode: 'runtime_command_fact_version_conflict' }
    const service = createProviderNeutralCommandService({
      launcherFactory: { create: () => ({ launch: async () => ({
        completion: Promise.resolve(terminal), killTree: vi.fn(),
      }) }) },
      outputDirectory: artifactDirectory, recoverPersistedTasks: false,
    })
    services.push(service)
    const result = await service.execute({
      input: { command: 'short command' }, lifecycle: testLifecycle(), sessionId: 'terminal-truth',
      sandboxMode: 'danger-full-access', sandboxBackend: createExplicitFullAccessBackendCapability({ available: true }),
    })
    expect(result).toMatchObject({
      ok: false, status: 'completed', exitCode: 0, targetProcessFinalStateKnown: true,
      reasonCode: 'runtime_command_fact_version_conflict',
    })
  })

  it.each([8_000, 25_000])('delivers the retained log in contiguous output pages with budget %i', async maxOutputTokens => {
    const text = 'x'.repeat(31_999) + '中文😀'.repeat(4_100) + '\nfinal line\n'
    const bytes = Buffer.from(text)
    const launch = vi.fn(async () => ({
      stdout: Readable.from([bytes]), stderr: null,
      completion: Promise.resolve({ exitCode: 7 }), killTree: vi.fn(async () => undefined),
    }))
    const service = createProviderNeutralCommandService({
      launcherFactory: { create: () => ({ launch }) }, outputDirectory: artifactDirectory, recoverPersistedTasks: false,
    })
    services.push(service)
    const context: ToolExecutionContext = { contextId: 'log-turn', sessionId: 'log-session', actor: 'main-agent',
      workspaceId: 'log-workspace', workspaceRoot: artifactDirectory, runPosture: 'normal-task', persistence: 'runtime' }
    const result = await service.execute({
      input: { command: 'fixture command', unified_exec: { tty: false, yieldTimeMs: 10_000, maxOutputTokens } },
      lifecycle: testLifecycle(), sessionId: context.sessionId!, sandboxMode: 'danger-full-access',
      sandboxBackend: createExplicitFullAccessBackendCapability({ available: true }),
    })
    const pageBytes = maxOutputTokens * 4
    expect(result).toMatchObject({
      status: 'completed',
      exitCode: 7,
      outputBytes: bytes.length,
      outputTruncated: pageBytes < bytes.length,
      localEvidenceTruncated: false,
    })
    const initialPage = projectRuntimeCommandUnifiedExecInitialPage(context, result, maxOutputTokens)
    if (pageBytes >= bytes.length) {
      expect(result.output).toBe(text)
      expect(result.outputOffset).toBe(bytes.length)
      expect(result.omittedBytes).toBeUndefined()
      expect(initialPage).toMatchObject({ output_complete: true, has_more_output: false, truncated: false })
      expect(launch).toHaveBeenCalledOnce()
      return
    }

    expect(Buffer.byteLength(result.output ?? '', 'utf8')).toBeLessThanOrEqual(pageBytes)
    expect(result.output).toContain('xxxx')
    expect(result.output).toContain('\nfinal line\n')
    expect(result.omittedBytes).toBe(result.tailStartOffset! - result.outputOffset!)
    const taskId = result.taskId!
    const sessionId = initialPage.session_id!
    const resolveControl = () => ({
      status: () => service.status(taskId),
      wait: () => service.wait(taskId),
      input: (data: string | Uint8Array) => service.input(taskId, data),
      output: (start: number, limit?: number) => service.output(taskId, start, limit),
    })
    try {
      const marker = formatRuntimeCommandUnifiedExecMiddleOmissionMarker(
        result.omittedBytes!,
        result.outputOffset!,
        result.tailStartOffset!,
      )
      const [headText, tailText] = (result.output ?? '').split(marker)
      const middlePieces: string[] = []
      let readArgs: Record<string, unknown> | undefined = initialPage.read_output
      while (readArgs) {
        const page = await executeRuntimeCommandUnifiedWriteStdin({
          executionContext: context,
          args: readArgs,
          resolveControl,
        })
        middlePieces.push(String(page.output))
        readArgs = page.has_more_output ? (page.read_output as Record<string, unknown>) : undefined
        if (!readArgs) {
          expect(page).toMatchObject({
            status: 'completed',
            exit_code: 7,
            output_complete: true,
            has_more_output: false,
            truncated: false,
            next_offset: result.tailStartOffset,
            output_bytes: bytes.length,
          })
        }
      }
      expect(`${headText}${middlePieces.join('')}${tailText}`).toBe(text)

      // Explicit byte-0 sequential paging across the full retained log also stays lossless.
      const fullSequentialPieces: string[] = []
      for (let offset = 0; offset < bytes.length; offset += pageBytes) {
        const nextOffset = Math.min(offset + pageBytes, bytes.length)
        const page = await executeRuntimeCommandUnifiedWriteStdin({
          executionContext: context,
          args: createRuntimeCommandUnifiedExecReadArgs(sessionId, offset, maxOutputTokens),
          resolveControl,
        })
        expect(page).toMatchObject({
          status: 'completed',
          exit_code: 7,
          start_offset: offset,
          next_offset: nextOffset,
          truncated: nextOffset < bytes.length,
          output_bytes: bytes.length,
        })
        fullSequentialPieces.push(String(page.output))
      }
      expect(fullSequentialPieces.join('')).toBe(text)
      expect(launch).toHaveBeenCalledOnce()
    } finally { releaseRuntimeCommandUnifiedExecSession(sessionId) }
  })

  it('threads only the Host-owned terminal session beside the unchanged Provider command', async () => {
    const create = vi.fn(() => ({
      launch: vi.fn(async () => ({
        stdout: null,
        stderr: null,
        completion: Promise.resolve({ exitCode: 0 }),
        killTree: vi.fn(async () => undefined),
      })),
    }))
    const service = createProviderNeutralCommandService({
      launcherFactory: { create },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'terminal-session-task',
      recoverPersistedTasks: false,
    })
    services.push(service)
    const terminalSession = Object.freeze({ type: 'conpty' as const, columns: 100, rows: 30 })

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo terminal' },
      sessionId: 'terminal-session',
      sandboxMode: 'read-only',
      terminalSession,
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })

    expect(result.status).toBe('completed')
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      command: expect.objectContaining({ command: 'echo terminal' }),
      terminalSession,
    }))

    const malformed = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo must-not-dispatch' },
      sessionId: 'terminal-session',
      sandboxMode: 'read-only',
      terminalSession: {
        type: 'conpty',
        columns: 32_768,
        rows: 30,
      } as unknown as typeof terminalSession,
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    expect(malformed).toMatchObject({
      status: 'unavailable',
      reasonCode: 'runtime_command_terminal_session_invalid',
    })
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('passes a Host-owned ordered PermissionProfile to the launcher unchanged', async () => {
    const workspaceRoot = path.resolve('.')
    const temporaryRoot = path.resolve(artifactDirectory)
    const denyPath = path.join(workspaceRoot, '.env')
    const permissionProfile = {
      type: 'managed',
      file_system: {
        type: 'restricted',
        entries: [
          { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
          { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
          { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' },
          {
            path: { type: 'path', path: denyPath },
            access: 'deny',
            missing_path_behavior: 'skip',
          },
        ],
      },
      network: 'restricted',
    } as const
    const create = vi.fn((createInput: {
      readonly sandboxPolicy: Readonly<CommandSandboxPolicy>
    }) => ({
      launch: vi.fn(async () => ({
        stdout: null,
        stderr: null,
        completion: Promise.resolve({ exitCode: 0 }),
        killTree: vi.fn(async () => undefined),
        sandboxEvidence: createRestrictedSandboxEvidence(createInput.sandboxPolicy),
      })),
    }))
    const service = createProviderNeutralCommandService({
      launcherFactory: { create },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'permission-profile-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo profile' },
      sessionId: 'permission-profile-session',
      sandboxMode: 'workspace-write',
      permissionProfile,
      workspaceRoots: [workspaceRoot],
      temporaryWriteRoots: [temporaryRoot],
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })

    expect(result.status).toBe('completed')
    expect(result.sandbox).toMatchObject({
      backendKind: 'codex_native_windows_elevated',
    })
    expect(result.sandbox).not.toHaveProperty('source')
    const sandboxPolicy = create.mock.calls[0]?.[0].sandboxPolicy
    expect(sandboxPolicy).toMatchObject({
      schemaVersion: 3,
      profileKind: 'permission-profile',
      mode: 'workspace-write',
      permissionProfile,
    })
    expect(sandboxPolicy?.windows?.file_system.entries.map((entry) => entry.access)).toEqual([
      'read', 'write', 'write', 'deny',
    ])
    expect(sandboxPolicy?.windows?.temporary_write_roots).toEqual([temporaryRoot])
  })

  it('rejects a PermissionProfile whose compiled mode contradicts Host authority', async () => {
    const service = createTestService()
    const mismatch = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo must-not-run' },
      sessionId: 'permission-profile-mismatch-session',
      sandboxMode: 'read-only',
      permissionProfile: {
        type: 'managed',
        file_system: {
          type: 'restricted',
          entries: [{
            path: { type: 'special', value: { kind: 'project_roots' } },
            access: 'write',
          }],
        },
        network: 'restricted',
      },
      workspaceRoots: [path.resolve('.')],
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })

    expect(mismatch).toMatchObject({
      status: 'unavailable',
      reasonCode: 'sandbox_permission_profile_mode_mismatch',
    })
  })

  it.each(['read-only', 'workspace-write'] as const)(
    'does not turn a test-only %s capability into a production sandbox receipt',
    async (mode) => {
      const result = await executeCommand({ mode })

      expect(result).toMatchObject({
        status: 'completed',
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
        sandboxMode: mode,
      })
      expect(result.sandbox).toBeUndefined()
      expect(adaptProviderNeutralCommandResultToRuntimeTool(result).data.commandExecution)
        .not.toHaveProperty('sandboxDisplayLabels')
      expect(adaptProviderNeutralCommandResultToRuntimeTool(result).data).not.toHaveProperty('taskId')
      expect(adaptProviderNeutralCommandResultToRuntimeTool(result).data).not.toHaveProperty('backgrounded')
    },
  )

  it.each(['read-only', 'workspace-write'] as const)(
    'projects %s unelevated facts without claiming an OS network block or serializable authority',
    async (mode) => {
      const result = await executeCommand({
        mode,
        sandboxBackend: createTestUnelevatedSandboxBackend(),
        evidenceFactory: (policy) => createUnelevatedSandboxEvidence(policy),
      })

      expect(result).toMatchObject({
        status: 'completed',
        sandbox: {
          profile: 'windows-os-sandbox',
          sharedProfile: mode,
          backendKind: 'codex_native_windows_unelevated',
          status: 'ready',
          osSandbox: true,
          networkBlocked: false,
          networkIsolation: 'environment_offline_controls',
          childProcessContainment: 'unknown',
        },
      })
      expect(result.sandbox).not.toHaveProperty('source')
      expect(result.sandbox).not.toHaveProperty('childProcessesContained')
    },
  )

  it.each(['read-only', 'workspace-write'] as const)(
    'projects native %s facts from authenticated Main evidence without serializing authority',
    async (mode) => {
      const result = await executeCommand({
        mode,
        evidenceFactory: (policy) => createRestrictedSandboxEvidence(policy),
      })

      expect(result).toMatchObject({
        status: 'completed',
        sandbox: {
          profile: 'windows-os-sandbox',
          sharedProfile: mode,
          backendKind: 'codex_native_windows_elevated',
          status: 'ready',
          osSandbox: true,
          networkBlocked: true,
          networkIsolation: 'windows_firewall_offline_account',
          filesystemIsolation: mode === 'read-only'
            ? 'acl_and_write_restricted_token_read_only'
            : 'acl_and_write_restricted_token_workspace_write',
          childProcessContainment: 'unknown',
        },
      })
      expect(result.sandbox).not.toHaveProperty('source')
      expect(result.sandbox).not.toHaveProperty('childProcessesContained')
      expect(adaptProviderNeutralCommandResultToRuntimeTool(result).data).toMatchObject({
        commandExecution: { sandboxDisplayLabels: result.sandbox },
      })
    },
  )

  it('keeps an exact legacy v1 restricted receipt replayable as contained', async () => {
    const result = await executeCommand({
      mode: 'read-only',
      evidenceFactory: createLegacyRestrictedSandboxEvidence,
    })

    expect(result).toMatchObject({
      status: 'completed',
      sandbox: {
        childProcessContainment: 'contained',
        childProcessesContained: true,
      },
    })
  })

  it('projects managed proxy enforcement without claiming that network access is disabled', () => {
    const compiled = compileCommandSandboxPolicy({ mode: 'read-only', networkAccess: true })
    if (compiled.status !== 'compiled') throw new Error('Expected compiled policy')
    const resolved = resolveCommandSandboxPolicy({
      policy: compiled.policy,
      backend: createTestRestrictedSandboxBackend(),
    })
    if (resolved.status !== 'ready') throw new Error('Expected ready sandbox')
    const receipt = buildProviderNeutralCommandSandboxReceipt({
      sandbox: resolved,
      evidence: {
        ...createRestrictedSandboxEvidence(resolved.policy, 'enabled'),
        networkEnforcement: 'managed_proxy_offline_account',
        managedNetworkProxy: {
          proxyPorts: [3128, 8081],
          restrictingSidSha256: `sha256:${'f'.repeat(64)}`,
          allowLocalBinding: false,
          configSha256: `sha256:${'9'.repeat(64)}`,
          restrictingSidInToken: true,
        },
      },
    })

    expect(receipt).toMatchObject({
      status: 'ready',
      labels: {
        networkBlocked: false,
        networkIsolation: 'managed_proxy_offline_account',
      },
    })
  })

  it('attaches the native full-access Sandbox receipt', async () => {
      const result = await executeCommand({
        mode: 'danger-full-access',
        evidenceFactory: createFullAccessSandboxEvidence,
      })

      expect(result).toMatchObject({
        status: 'completed',
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
        sandbox: {
          profile: 'host-full-access',
          sharedProfile: 'full-access',
          backendKind: 'explicit_host_full_access',
          status: 'ready',
          osSandbox: false,
          networkIsolation: 'not_enforced',
          filesystemIsolation: 'none_full_host_access',
          childProcessContainment: 'contained',
        },
      })
      expect(result.sandbox).not.toHaveProperty('source')
      expect(adaptProviderNeutralCommandResultToRuntimeTool(result).data).toMatchObject({
        commandExecution: {
          sandboxDisplayLabels: result.sandbox,
        },
      })
  })

  it('does not imply full-access Job containment without native evidence', async () => {
    const result = await executeCommand({
      mode: 'danger-full-access',
    })

    expect(result.status).toBe('completed')
    expect(result.sandbox).toBeUndefined()
  })

  it('keeps NUL compatibility evidence truthful without treating it as isolation proof', async () => {
    const elevated = await executeCommand({
      mode: 'read-only',
      evidenceFactory: (policy) => ({
        ...createRestrictedSandboxEvidence(policy),
        nullDeviceAclApplied: false,
      }),
    })
    expect(elevated).toMatchObject({
      status: 'completed',
      sandbox: { status: 'ready' },
    })
    expect(elevated.sandbox).not.toHaveProperty('source')

    const unelevated = await executeCommand({
      mode: 'read-only',
      sandboxBackend: createTestUnelevatedSandboxBackend(),
      evidenceFactory: (policy) => ({
        ...createUnelevatedSandboxEvidence(policy),
        nullDeviceAclApplied: false,
      }),
    })
    expect(unelevated).toMatchObject({
      status: 'completed',
      sandbox: { status: 'ready' },
    })
    expect(unelevated.sandbox).not.toHaveProperty('source')
  })

  it.each([
    {
      name: 'policy hash',
      evidenceFactory: (policy: Readonly<CommandSandboxPolicy>) => ({
        ...createRestrictedSandboxEvidence(policy),
        policySha256: `sha256:${'f'.repeat(64)}`,
      }),
    },
    {
      name: 'network tuple',
      evidenceFactory: (policy: Readonly<CommandSandboxPolicy>) =>
        createRestrictedSandboxEvidence(policy, 'enabled'),
    },
    {
      name: 'mode/backend tuple',
      evidenceFactory: (policy: Readonly<CommandSandboxPolicy>) =>
        createFullAccessSandboxEvidence(policy),
    },
  ])('fails closed on a mismatched native $name receipt', async ({ evidenceFactory }) => {
    const result = await executeCommand({
      mode: 'read-only',
      evidenceFactory: evidenceFactory as TestSandboxEvidenceFactory,
    })

    expect(result).toMatchObject({
      status: 'unavailable',
      ok: false,
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: true,
      reasonCode: 'sandbox_runtime_evidence_mismatch',
    })
    expect(result.sandbox).toBeUndefined()
  })

  it('fails closed when implementation capability and native evidence disagree', async () => {
    const unelevatedEvidenceWithElevatedBackend = await executeCommand({
      mode: 'read-only',
      evidenceFactory: createUnelevatedSandboxEvidence,
    })
    expect(unelevatedEvidenceWithElevatedBackend).toMatchObject({
      status: 'unavailable',
      reasonCode: 'sandbox_runtime_evidence_mismatch',
    })

    const elevatedEvidenceWithUnelevatedBackend = await executeCommand({
      mode: 'read-only',
      sandboxBackend: createTestUnelevatedSandboxBackend(),
      evidenceFactory: createRestrictedSandboxEvidence,
    })
    expect(elevatedEvidenceWithUnelevatedBackend).toMatchObject({
      status: 'unavailable',
      reasonCode: 'sandbox_runtime_evidence_mismatch',
    })
  })

  it('fails closed before dispatch when the restricted production backend is unavailable', async () => {
    const create = vi.fn(() => {
      throw new Error('launcher_must_not_be_created')
    })
    const service = createProviderNeutralCommandService({
      launcherFactory: { create },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'unavailable-sandbox-task',
      recoverPersistedTasks: false,
    })
    services.push(service)
    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo must-not-run' },
      sessionId: 'unavailable-sandbox-session',
      sandboxMode: 'read-only',
      sandboxBackend: createUnavailableRestrictedSandboxBackendCapability(),
    })

    expect(result).toMatchObject({
      status: 'unavailable',
      reasonCode: 'sandbox_backend_unavailable',
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
    })
    expect(create).not.toHaveBeenCalled()
  })

  it.each([
    'windows_command_sandbox_manual_recovery_required',
    'windows_command_sandbox_readiness_unavailable',
    'windows_command_sandbox_setup_failed',
    'windows_command_sandbox_post_setup_readiness_failed',
    'windows_command_sandbox_self_test_failed',
    'windows_command_sandbox_offline_proxy_settings_invalid',
    'windows_command_sandbox_offline_proxy_settings_mismatch',
  ])('preserves the safe automatic setup failure code %s without projecting helper details', async (reasonCode) => {
    const secretPath = 'C:\\Users\\operator\\.sandbox-secrets'
    const launch = vi.fn(async () => {
      throw Object.assign(new Error(reasonCode), {
        windowsErrorCode: 1385,
        setupIssueCodes: ['accounts_invalid'],
        helperOutput: `failed at ${secretPath}`,
      })
    })
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({ launch })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'automatic-setup-failure-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo must-not-run' },
      sessionId: 'automatic-setup-failure-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    const providerResult = adaptProviderNeutralCommandResultToRuntimeTool(result)

    expect(result).toMatchObject({
      status: 'unavailable',
      reasonCode,
      message: `The command target could not be started (${reasonCode}).`,
      windowsErrorCode: 1385,
      setupIssueCodes: ['accounts_invalid'],
    })
    expect(providerResult).toMatchObject({
      ok: false,
      data: {
        status: 'unavailable',
        reasonCode,
        message: `The command target could not be started (${reasonCode}).`,
        windowsErrorCode: 1385,
        setupIssueCodes: ['accounts_invalid'],
      },
    })
    expect(JSON.stringify(providerResult)).not.toContain(secretPath)
  })

  it('preserves allowlisted diagnostics for the native runtime setup failure code', async () => {
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error('runtime_sandbox_setup_failed'), {
              windowsErrorCode: 1332,
              setupIssueCodes: ['account_validation_failed', 'accounts_invalid'],
              helperOutput: 'raw helper diagnostics must remain Host-only',
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'native-runtime-setup-failure-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const providerResult = adaptProviderNeutralCommandResultToRuntimeTool(await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo must-not-run' },
      sessionId: 'native-runtime-setup-failure-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    }))

    expect(providerResult).toMatchObject({
      ok: false,
      data: {
        status: 'unavailable',
        reasonCode: 'runtime_sandbox_setup_failed',
        windowsErrorCode: 1332,
        setupIssueCodes: ['account_validation_failed', 'accounts_invalid'],
      },
    })
    expect(JSON.stringify(providerResult)).not.toContain('raw helper diagnostics')
  })

  it('preserves the bounded ACL refresh phase and Win32 code without helper text', async () => {
    const secretPath = 'C:\\Users\\operator\\workspace-secret'
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error('runtime_sandbox_acl_refresh_failed'), {
              targetProcessSpawnState: 'not_started',
              targetProcessFinalStateKnown: true,
              windowsErrorCode: 5,
              setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
              helperOutput: `SetNamedSecurityInfoW(${secretPath}) failed`,
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'native-runtime-acl-refresh-failure-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo must-not-run' },
      sessionId: 'native-runtime-acl-refresh-failure-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    const providerResult = adaptProviderNeutralCommandResultToRuntimeTool(result)

    expect(result).toMatchObject({
      status: 'unavailable',
      reasonCode: 'runtime_sandbox_acl_refresh_failed',
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
      windowsErrorCode: 5,
      setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
    })
    expect(providerResult).toMatchObject({
      ok: false,
      data: {
        status: 'unavailable',
        reasonCode: 'runtime_sandbox_acl_refresh_failed',
        windowsErrorCode: 5,
        setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
      },
    })
    expect(JSON.stringify(providerResult)).not.toContain(secretPath)
    expect(JSON.stringify(providerResult)).not.toContain('SetNamedSecurityInfoW')
  })

  it('preserves an authenticated runner rejection as known not-started truth', async () => {
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error('runtime_sandbox_runner_rejected'), {
              reasonCode: 'runtime_sandbox_runner_rejected',
              targetProcessSpawnState: 'not_started',
              targetProcessFinalStateKnown: true,
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'native-runtime-runner-rejection-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo must-not-run' },
      sessionId: 'native-runtime-runner-rejection-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    const providerResult = adaptProviderNeutralCommandResultToRuntimeTool(result)

    expect(result).toMatchObject({
      status: 'unavailable',
      reasonCode: 'runtime_sandbox_runner_rejected',
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
    })
    expect(providerResult.data).toMatchObject({
      status: 'unavailable',
      reasonCode: 'runtime_sandbox_runner_rejected',
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
    })
  })

  it('does not promote a bare test-seam not_started claim without final-state truth', async () => {
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error('runtime_sandbox_runner_rejected'), {
              targetProcessSpawnState: 'not_started',
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'untrusted-not-started-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo outcome-unknown' },
      sessionId: 'untrusted-not-started-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })

    expect(result).toMatchObject({
      status: 'unavailable',
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
    })
  })

  it('drops malformed diagnostics even when the setup failure reason is trusted', async () => {
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error('runtime_sandbox_setup_failed'), {
              windowsErrorCode: 0,
              setupIssueCodes: ['accounts_invalid', 'helper_secret_must_not_cross_boundary'],
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'malformed-runtime-setup-failure-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo must-not-run' },
      sessionId: 'malformed-runtime-setup-failure-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })

    expect(result).toMatchObject({
      status: 'unavailable',
      reasonCode: 'runtime_sandbox_setup_failed',
    })
    expect(result).not.toHaveProperty('windowsErrorCode')
    expect(result).not.toHaveProperty('setupIssueCodes')
  })

  it('does not treat an arbitrary Windows sandbox-prefixed helper message as a Provider-safe reason code', async () => {
    const leakedHelperMessage = 'windows_command_sandbox_secret_operator_token'
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error(leakedHelperMessage), {
              windowsErrorCode: -1,
              setupIssueCodes: ['accounts_invalid'],
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'untrusted-setup-failure-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo must-not-run' },
      sessionId: 'untrusted-setup-failure-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    const providerResult = adaptProviderNeutralCommandResultToRuntimeTool(result)

    expect(result).toMatchObject({
      status: 'unavailable',
      reasonCode: 'command_sandbox_launch_failed',
    })
    expect(JSON.stringify(providerResult)).not.toContain(leakedHelperMessage)
    expect(providerResult.data).not.toHaveProperty('windowsErrorCode')
    expect(providerResult.data).not.toHaveProperty('setupIssueCodes')
  })

  it('shuts down an unregistered manager when foreground execution rejects after possible start', async () => {
    const shutdown = vi.fn(async () => undefined)
    const start = vi.fn(async () => {
      throw new Error('unannotated launch failure')
    })
    const manager = {
      start,
      observeForeground: vi.fn(),
      shutdown,
    } as unknown as ReturnType<typeof createSandboxCommandTaskManager>
    const createTaskManager = vi.fn(() => manager)
    const create = vi.fn(() => ({
      launch: vi.fn(async () => {
        throw new Error('mock manager must own foreground execution')
      }),
    }))
    const service = createProviderNeutralCommandService({
      launcherFactory: { create },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'unregistered-manager-task',
      createTaskManager,
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'side-effecting-command' },
      sessionId: 'unregistered-manager-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    const providerResult = adaptProviderNeutralCommandResultToRuntimeTool(result)

    expect(result).toEqual({
      status: 'unavailable',
      ok: false,
      durableCoordinationUsed: false,
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
      reasonCode: 'command_sandbox_launch_failed',
      message: 'The command may have been dispatched, but its native Sandbox launch evidence or final outcome could not be verified (command_sandbox_launch_failed). Its outcome is unknown and it will not be replayed automatically.',
    })
    expect(providerResult).toMatchObject({
      ok: false,
      data: {
        status: 'unavailable',
        targetProcessSpawnState: 'unknown',
        targetProcessFinalStateKnown: false,
        reasonCode: 'command_sandbox_launch_failed',
      },
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(createTaskManager).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledTimes(1)
    expect(shutdown).toHaveBeenCalledTimes(1)
  })

  it('preserves post-dispatch outcome-unknown truth when sandbox evidence cannot be trusted', async () => {
    const reasonCode = 'provider_neutral_windows_sandbox_evidence_missing'
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error(reasonCode), {
              code: reasonCode,
              targetProcessSpawnState: 'started' as const,
              targetProcessFinalStateKnown: false,
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'post-dispatch-unknown-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'side-effecting-command' },
      sessionId: 'post-dispatch-unknown-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    const providerResult = adaptProviderNeutralCommandResultToRuntimeTool(result)

    expect(result).toEqual({
      status: 'unavailable',
      ok: false,
      durableCoordinationUsed: false,
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: false,
      reasonCode,
      message: `The command may have been dispatched, but its native Sandbox launch evidence or final outcome could not be verified (${reasonCode}). Its outcome is unknown and it will not be replayed automatically.`,
    })
    expect(result).not.toHaveProperty('sandbox')
    expect(providerResult).toMatchObject({
      ok: false,
      data: {
        status: 'unavailable',
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: false,
        reasonCode,
      },
    })
    expect(JSON.stringify(providerResult)).not.toContain('retry')
  })

  it('preserves a known post-dispatch final state while rejecting untrusted evidence and result', async () => {
    const reasonCode = 'provider_neutral_windows_sandbox_evidence_invalid'
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error(reasonCode), {
              code: reasonCode,
              targetProcessSpawnState: 'started' as const,
              targetProcessFinalStateKnown: true,
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'post-dispatch-known-final-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'completed-but-untrusted-command' },
      sessionId: 'post-dispatch-known-final-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })

    expect(result).toEqual({
      status: 'unavailable',
      ok: false,
      durableCoordinationUsed: false,
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: true,
      reasonCode,
      message: `The command was dispatched and reached a final state, but its native Sandbox launch evidence could not be verified (${reasonCode}); the command result is not trusted.`,
    })
    expect(result).not.toHaveProperty('sandbox')
  })

  it('projects authenticated outcome-unknown truth without inventing failure or replay authority', async () => {
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => ({
            stdout: null,
            stderr: null,
            completion: Promise.resolve({
              exitCode: null,
              signal: null,
              targetProcessSpawnState: 'started' as const,
              targetProcessFinalStateKnown: false,
              reasonCode: 'runtime_command_broker_owner_loss',
            }),
            killTree: vi.fn(async () => undefined),
          })),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'outcome-unknown-service-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const result = await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'side-effecting-command' },
      sessionId: 'outcome-unknown-service-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    const providerResult = adaptProviderNeutralCommandResultToRuntimeTool(result)

    expect(result).toMatchObject({
      status: 'orphaned_unconfirmed',
      ok: false,
      taskId: 'outcome-unknown-service-task',
      exitCode: null,
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: false,
      reasonCode: 'runtime_command_broker_owner_loss',
      message: expect.stringContaining('will not be replayed automatically'),
    })
    expect(result).not.toHaveProperty('terminationReason')
    expect(providerResult).toMatchObject({
      ok: false,
      data: {
        status: 'orphaned_unconfirmed',
        exitCode: null,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: false,
        reasonCode: 'runtime_command_broker_owner_loss',
        commandExecution: {
          status: 'orphaned_unconfirmed',
          targetProcessSpawnState: 'started',
          targetProcessFinalStateKnown: false,
        },
      },
    })
    expect(JSON.stringify(providerResult)).not.toContain('retry')
  })

  it('joins an in-flight foreground launch during Host shutdown and rejects later dispatch', async () => {
    let resolveCompletion!: (terminal: Readonly<{
      exitCode: number | null
      signal: string | null
      targetProcessSpawnState: 'started'
      targetProcessFinalStateKnown: true
    }>) => void
    const completion = new Promise<Readonly<{
      exitCode: number | null
      signal: string | null
      targetProcessSpawnState: 'started'
      targetProcessFinalStateKnown: true
    }>>((resolve) => {
      resolveCompletion = resolve
    })
    const killTree = vi.fn(async (_reason: SandboxCommandTerminationReason) => {
      resolveCompletion({
        exitCode: null,
        signal: null,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
      })
    })
    const launch = vi.fn(async () => ({
      stdout: null,
      stderr: null,
      completion,
      killTree,
    }))
    const service = createProviderNeutralCommandService({
      launcherFactory: { create: vi.fn(() => ({ launch })) },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'shutdown-foreground-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    const executing = service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'long-running-command' },
      sessionId: 'shutdown-foreground-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce())
    const shuttingDown = service.shutdown()
    const [result] = await Promise.all([executing, shuttingDown])

    expect(killTree).toHaveBeenCalledOnce()
    expect(killTree).toHaveBeenCalledWith('host_shutdown')
    expect(result).toMatchObject({
      status: 'killed',
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: true,
      terminationReason: 'host_shutdown',
    })
    await expect(service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'must-not-start' },
      sessionId: 'shutdown-foreground-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })).resolves.toMatchObject({
      status: 'unavailable',
      reasonCode: 'provider_neutral_command_host_shutting_down',
    })
    expect(launch).toHaveBeenCalledOnce()
  })

  it('strictly quiesces one command owner without stopping an unrelated peer owner', async () => {
    const createLongRunningService = (taskId: string) => {
      let resolveCompletion!: (terminal: Readonly<{
        exitCode: number | null
        signal: string | null
        targetProcessSpawnState: 'started'
        targetProcessFinalStateKnown: true
      }>) => void
      const completion = new Promise<Readonly<{
        exitCode: number | null
        signal: string | null
        targetProcessSpawnState: 'started'
        targetProcessFinalStateKnown: true
      }>>((resolve) => { resolveCompletion = resolve })
      const killTree = vi.fn(async () => {
        resolveCompletion({
          exitCode: null,
          signal: null,
          targetProcessSpawnState: 'started',
          targetProcessFinalStateKnown: true,
        })
      })
      const launch = vi.fn(async () => ({ stdout: null, stderr: null, completion, killTree }))
      const service = createProviderNeutralCommandService({
        launcherFactory: { create: vi.fn(() => ({ launch })) },
        outputDirectory: path.join(artifactDirectory, taskId),
        createTaskId: () => taskId,
        recoverPersistedTasks: false,
      })
      services.push(service)
      return { service, launch, killTree }
    }
    const selected = createLongRunningService('selected-quiesce-task')
    const peer = createLongRunningService('peer-quiesce-task')
    const selectedExecution = selected.service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'selected' },
      sessionId: 'selected-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    const peerExecution = peer.service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'peer' },
      sessionId: 'peer-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    await vi.waitFor(() => {
      expect(selected.launch).toHaveBeenCalledOnce()
      expect(peer.launch).toHaveBeenCalledOnce()
    })

    await selected.service.quiesceForHistoryRemoval()
    await expect(selectedExecution).resolves.toMatchObject({ status: 'killed' })
    expect(selected.killTree).toHaveBeenCalledOnce()
    expect(peer.killTree).not.toHaveBeenCalled()

    await peer.service.shutdown()
    await peerExecution
  })

  it('surfaces strict owner-settlement failure instead of issuing cleanup success', async () => {
    const terminalTask = Object.freeze({
      taskId: 'strict-settlement-failure-task',
      status: 'completed' as const,
      createdAt: '2026-08-25T00:00:00.000Z',
      finishedAt: '2026-08-25T00:00:01.000Z',
      exitCode: 0,
      targetProcessSpawnState: 'started' as const,
      targetProcessFinalStateKnown: true,
    })
    const manager = {
      start: vi.fn(async () => terminalTask),
      observeForeground: vi.fn(async () => ({ kind: 'completed' as const, task: terminalTask })),
      output: vi.fn(async () => ({
        taskId: terminalTask.taskId,
        status: terminalTask.status,
        data: '',
        nextOffset: 0,
        totalBytes: 0,
      })),
      list: vi.fn(() => [terminalTask]),
      quiesceForHistoryRemoval: vi.fn(async () => {
        throw new Error('native settlement failed')
      }),
      shutdown: vi.fn(async () => undefined),
    } as unknown as ReturnType<typeof createSandboxCommandTaskManager>
    const service = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => { throw new Error('manager owns execution') }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskManager: vi.fn(() => manager),
      recoverPersistedTasks: false,
    })
    services.push(service)
    await service.execute({
      lifecycle: testLifecycle(),
      input: { command: 'completed-before-cleanup' },
      sessionId: 'strict-failure-session',
      sandboxMode: 'read-only',
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })

    await expect(service.quiesceForHistoryRemoval()).rejects.toThrow(
      'native settlement failed',
    )
  })

  it('settles a nonzero exit as a normal Provider result and supplies the empty-output marker', () => {
    const projected = adaptProviderNeutralCommandResultToRuntimeTool({
      status: 'completed',
      ok: false,
      durableCoordinationUsed: false,
      exitCode: 2,
      output: '',
      reasonCode: 'runtime_command_failed',
    })

    expect(projected).toMatchObject({
      ok: true,
      data: {
        ok: false,
        status: 'completed',
        exitCode: 2,
        output: '(no output)',
        commandExecution: {
          ok: false,
          semanticStatus: 'failure',
          semanticReasonCode: 'command_semantics_exit_nonzero',
        },
      },
    })
    expect(projected.data).not.toHaveProperty('reasonCode')
  })

  it('settles a timeout as a normal Provider result while retaining timeout metadata', () => {
    const projected = adaptProviderNeutralCommandResultToRuntimeTool({
      status: 'killed',
      ok: false,
      durableCoordinationUsed: false,
      exitCode: null,
      output: '',
      terminationReason: 'timeout',
      reasonCode: 'runtime_command_timeout',
    })

    expect(projected).toMatchObject({
      ok: true,
      data: {
        ok: false,
        status: 'timed_out',
        timeout: true,
        truncated: false,
        output: 'Command timed out before completion.',
        commandExecution: {
          ok: false,
          semanticStatus: 'timeout',
          semanticReasonCode: 'command_semantics_timeout',
        },
      },
    })
    expect(projected.data).not.toHaveProperty('reasonCode')
  })

  it('applies the public default timeout and requires Host-canonical absolute workdir', async () => {
    const create = vi.fn(() => ({
      launch: vi.fn(async () => ({
        stdout: null,
        stderr: null,
        completion: Promise.resolve({ exitCode: 0 }),
        killTree: vi.fn(async () => undefined),
      })),
    }))
    const service = createProviderNeutralCommandService({
      launcherFactory: { create },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'default-timeout-task',
      recoverPersistedTasks: false,
    })
    services.push(service)
    const request = {
      lifecycle: testLifecycle(),
      sessionId: 'command-contract-service',
      sandboxMode: 'read-only' as const,
      workspaceRoots: [path.resolve('.')],
      sandboxBackend: createTestRestrictedSandboxBackend(),
    }

    const completed = await service.execute({
      ...request,
      input: { command: 'echo default-timeout' },
    })
    expect(completed.status).toBe('completed')
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      command: {
        command: 'echo default-timeout',
        timeout: SHELL_COMMAND_DEFAULT_TIMEOUT_MS,
      },
    }))

    create.mockClear()
    const relativeWorkdir = await service.execute({
      ...request,
      input: { command: 'echo relative', workdir: 'subdir' },
    })
    expect(relativeWorkdir).toMatchObject({
      status: 'unavailable',
      reasonCode: 'command_workdir_not_host_canonical',
    })
    expect(create).not.toHaveBeenCalled()
  })

  it('keeps the Host runtime timeout ceiling independent from the Provider wire contract', async () => {
    const create = vi.fn(() => ({
      launch: vi.fn(async () => ({
        stdout: null,
        stderr: null,
        completion: Promise.resolve({ exitCode: 0 }),
        killTree: vi.fn(async () => undefined),
      })),
    }))
    let taskSequence = 0
    const service = createProviderNeutralCommandService({
      launcherFactory: { create },
      outputDirectory: artifactDirectory,
      createTaskId: () => `host-timeout-ceiling-task-${++taskSequence}`,
      recoverPersistedTasks: false,
    })
    services.push(service)

    const aboveRetiredLimit = await service.execute({
      lifecycle: testLifecycle({ foregroundTimeoutMs: 600_001 }),
      sessionId: 'host-timeout-ceiling-service',
      sandboxMode: 'read-only',
      workspaceRoots: [path.resolve('.')],
      sandboxBackend: createTestRestrictedSandboxBackend(),
      input: {
        command: 'echo above-retired-limit',
        timeout: 600_001,
      },
    })

    expect(aboveRetiredLimit.status).toBe('completed')
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({
      command: {
        command: 'echo above-retired-limit',
        timeout: 600_001,
      },
    }))

    const completed = await service.execute({
      lifecycle: testLifecycle({
        foregroundTimeoutMs: RUNTIME_COMMAND_MAX_TIMEOUT_MS,
        hardSafetyTimeoutMs: RUNTIME_COMMAND_MAX_TIMEOUT_MS,
      }),
      sessionId: 'host-timeout-ceiling-service',
      sandboxMode: 'read-only',
      workspaceRoots: [path.resolve('.')],
      sandboxBackend: createTestRestrictedSandboxBackend(),
      input: {
        command: 'echo host-timeout-ceiling',
        timeout: RUNTIME_COMMAND_MAX_TIMEOUT_MS + 1,
      },
    })

    expect(completed.status).toBe('completed')
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      command: {
        command: 'echo host-timeout-ceiling',
        timeout: RUNTIME_COMMAND_MAX_TIMEOUT_MS,
      },
    }))
  })

  it('hands the same native execution to background ownership after the Host foreground budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let complete!: (value: { exitCode: number }) => void
    const completion = new Promise<{ exitCode: number }>((resolve) => {
      complete = resolve
    })
    const prepareBackgroundHandoffReceipt = vi.fn(async () => Object.freeze({
      commandId: 'host-lifecycle-background-command',
      eventId: 'runtime-command:host-lifecycle-background-command:event:2',
      sequence: 2,
      aggregateVersion: 2,
      payloadSha256: 'c'.repeat(64),
    }))
    const handoff = vi.fn(async () => undefined)
    const onTaskUpdate = vi.fn()
    const launch = vi.fn(async () => ({
      commandId: 'host-lifecycle-background-command',
      stdout: null,
      stderr: null,
      completion,
      killTree: vi.fn(async () => undefined),
      prepareBackgroundHandoffReceipt,
      handoff,
      renewBackgroundLease: vi.fn(async () => undefined),
    }))
    const service = createProviderNeutralCommandService({
      launcherFactory: { create: vi.fn(() => ({ launch })) },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'host-lifecycle-background-task',
      recoverPersistedTasks: false,
      onTaskUpdate,
    })
    services.push(service)

    const execution = service.execute({
      lifecycle: testLifecycle({
        foregroundTimeoutMs: 120_000,
        autoBackgroundAfterMs: 15_000,
      }),
      input: { command: 'long-running-command', timeout: 120_000 },
      sessionId: 'host-lifecycle-background-session',
      sandboxMode: 'read-only',
      workspaceRoots: [path.resolve('.')],
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })

    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce())
    await vi.waitFor(() => {
      expect(service.list()).toContainEqual(expect.objectContaining({
        taskId: 'host-lifecycle-background-task',
        status: 'running',
      }))
    })
    await vi.advanceTimersByTimeAsync(15_001)
    const result = await execution
    expect(result).toMatchObject({
      status: 'backgrounded',
      taskId: 'host-lifecycle-background-task',
      backgrounded: true,
      durationMs: expect.any(Number),
    })
    expect(result.durationMs).toBeGreaterThanOrEqual(15_000)
    expect(adaptProviderNeutralCommandResultToRuntimeTool(result).data).toMatchObject({
      status: 'backgrounded',
      taskId: 'host-lifecycle-background-task',
    })
    expect(launch).toHaveBeenCalledOnce()
    expect(prepareBackgroundHandoffReceipt).toHaveBeenCalledOnce()
    expect(handoff).toHaveBeenCalledOnce()
    expect(service.status('host-lifecycle-background-task')).toMatchObject({
      status: 'backgrounded',
    })
    expect(onTaskUpdate.mock.calls.map(([task]) => task.status)).toEqual([
      'running',
      'backgrounded',
    ])

    complete({ exitCode: 0 })
    await service.wait('host-lifecycle-background-task')
    expect(onTaskUpdate.mock.calls.map(([task]) => task.status)).toEqual([
      'running',
      'backgrounded',
      'completed',
    ])
  })

  it('keeps recovered manifests as history without replaying task notifications', async () => {
    const first = createTestService()
    await first.execute({
      lifecycle: testLifecycle(),
      input: { command: 'echo persisted-history' },
      sessionId: 'recovered-history-session',
      sandboxMode: 'read-only',
      workspaceRoots: [path.resolve('.')],
      sandboxBackend: createTestRestrictedSandboxBackend(),
    })
    await first.shutdown()

    const notify = vi.fn()
    const recovered = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => ({
            stdout: null,
            stderr: null,
            completion: Promise.resolve({ exitCode: 0 }),
            killTree: vi.fn(async () => undefined),
          })),
        })),
      },
      outputDirectory: artifactDirectory,
      recoverPersistedTasks: true,
      notify,
    })
    services.push(recovered)

    expect(recovered.list()).toContainEqual(expect.objectContaining({
      status: 'orphaned_unconfirmed',
      reasonCode: 'sandbox_command_task_host_restarted',
    }))
    await Promise.resolve()
    expect(notify).not.toHaveBeenCalled()
  })

  it('keeps a command in the foreground while background tasks are disabled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let complete!: (value: { exitCode: number }) => void
    const completion = new Promise<{ exitCode: number }>((resolve) => {
      complete = resolve
    })
    const launcherFactory: ProviderNeutralCommandServiceOptions['launcherFactory'] = {
      create: vi.fn(() => ({
        launch: vi.fn(async () => ({
          stdout: null,
          stderr: null,
          completion,
          killTree: vi.fn(async () => undefined),
        })),
      })),
    }
    const service = createProviderNeutralCommandService({
      launcherFactory,
      outputDirectory: artifactDirectory,
      createTaskId: () => 'foreground-only-task',
      recoverPersistedTasks: false,
    })
    services.push(service)

    let settled = false
    const execution = service.execute({
      lifecycle: testLifecycle({
        backgroundEnabled: false,
        autoBackgroundAfterMs: null,
        foregroundTimeoutMs: 120_000,
      }),
      input: { command: 'ping -n 31 127.0.0.1 >NUL', timeout: 120_000 },
      sessionId: 'foreground-only-session',
      sandboxMode: 'read-only',
      workspaceRoots: [path.resolve('.')],
      sandboxBackend: createTestRestrictedSandboxBackend(),
    }).then((result) => {
      settled = true
      return result
    })

    await vi.advanceTimersByTimeAsync(15_001)
    expect(settled).toBe(false)

    complete({ exitCode: 0 })
    const result = await execution
    expect(result.status).toBe('completed')
    expect(result.backgrounded).toBe(false)
  })

  it('preserves allowlisted Linux command worker and PTY launch diagnostics without masking them as generic sandbox failure', async () => {
    const workerLostService = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error('linux_command_worker_lost'), {
              code: 'linux_command_worker_lost',
              targetProcessSpawnState: 'unknown' as const,
              targetProcessFinalStateKnown: false,
              launchStage: 'ipc_start_dispatched' as const,
              workerExitCode: 1,
              osErrorCode: 'ERR_DLOPEN_FAILED',
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'linux-worker-lost-task',
      recoverPersistedTasks: false,
    })
    services.push(workerLostService)

    const workerLost = await workerLostService.execute({
      lifecycle: testLifecycle(),
      input: { command: 'python3 -c "print(1)"' },
      sessionId: 'linux-worker-lost-session',
      sandboxMode: 'danger-full-access',
      sandboxBackend: createExplicitFullAccessBackendCapability({ available: true }),
    })
    const adaptedWorkerLost = adaptProviderNeutralCommandResultToRuntimeTool(workerLost)

    expect(workerLost).toMatchObject({
      status: 'unavailable',
      ok: false,
      reasonCode: 'linux_command_worker_lost',
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
      launchStage: 'ipc_start_dispatched',
      workerExitCode: 1,
      osErrorCode: 'ERR_DLOPEN_FAILED',
      message: expect.stringContaining('linux_command_worker_lost, stage=ipc_start_dispatched, errno=ERR_DLOPEN_FAILED, workerExitCode=1'),
    })
    expect(adaptedWorkerLost.data).toMatchObject({
      status: 'unavailable',
      reasonCode: 'linux_command_worker_lost',
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
      launchStage: 'ipc_start_dispatched',
      workerExitCode: 1,
      osErrorCode: 'ERR_DLOPEN_FAILED',
    })

    const ptyUnavailableService = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error('linux_pty_runtime_unavailable'), {
              code: 'linux_pty_runtime_unavailable',
              targetProcessSpawnState: 'not_started' as const,
              targetProcessFinalStateKnown: true,
              launchStage: 'target_spawn' as const,
              osErrorCode: 'MODULE_NOT_FOUND',
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'linux-pty-unavailable-task',
      recoverPersistedTasks: false,
    })
    services.push(ptyUnavailableService)

    const ptyUnavailable = await ptyUnavailableService.execute({
      lifecycle: testLifecycle(),
      input: { command: 'ls -la' },
      sessionId: 'linux-pty-unavailable-session',
      sandboxMode: 'danger-full-access',
      sandboxBackend: createExplicitFullAccessBackendCapability({ available: true }),
    })

    expect(ptyUnavailable).toMatchObject({
      status: 'unavailable',
      ok: false,
      reasonCode: 'linux_pty_runtime_unavailable',
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
      launchStage: 'target_spawn',
      osErrorCode: 'MODULE_NOT_FOUND',
    })

    const untrustedLinuxReasonService = createProviderNeutralCommandService({
      launcherFactory: {
        create: vi.fn(() => ({
          launch: vi.fn(async () => {
            throw Object.assign(new Error('linux_command_secret_token_leak'), {
              code: 'linux_command_secret_token_leak',
              targetProcessSpawnState: 'not_started' as const,
              targetProcessFinalStateKnown: true,
            })
          }),
        })),
      },
      outputDirectory: artifactDirectory,
      createTaskId: () => 'untrusted-linux-reason-task',
      recoverPersistedTasks: false,
    })
    services.push(untrustedLinuxReasonService)

    const untrusted = await untrustedLinuxReasonService.execute({
      lifecycle: testLifecycle(),
      input: { command: 'ls' },
      sessionId: 'untrusted-linux-reason-session',
      sandboxMode: 'danger-full-access',
      sandboxBackend: createExplicitFullAccessBackendCapability({ available: true }),
    })
    expect(untrusted.reasonCode).toBe('command_sandbox_launch_failed')
    expect(JSON.stringify(untrusted)).not.toContain('linux_command_secret_token_leak')
  })
})
