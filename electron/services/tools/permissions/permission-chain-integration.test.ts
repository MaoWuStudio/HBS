// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import type { BrowserWindow } from 'electron'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./session-security-instance', async () => (
  await import('./test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

import type { ShellCommandInput } from '@shared/commands/shellCommandContract'
import { normalizeHbsCustomPermissionProfileId } from '@shared/permissions/permissionProfiles'
import {
  HBS_TOOL_APPROVAL_REQUESTED_CHANNEL,
  type HbsToolApprovalRequestedEvent,
} from '@shared/permissions/toolApprovals'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { CommandSandboxPolicy } from '../../sandbox/command-sandbox-policy'
import type { ProviderNeutralWindowsCommandLauncherFactoryOptions } from '../runtime-command/provider-neutral-windows-command-launcher'
import type { RuntimeCommandSandboxEvidence } from '../runtime-command/runtime-command-broker-protocol'
import type { RuntimeCommandTerminalSession } from '../runtime-command/runtime-command-terminal-session'

const windowsLauncherFactory = vi.hoisted(() => vi.fn())
const launcherCreate = vi.hoisted(() => vi.fn())
const nativeLaunch = vi.hoisted(() => vi.fn())

vi.mock('../runtime-command/provider-neutral-windows-command-launcher', () => ({
  createProviderNeutralWindowsCommandLauncherFactory: windowsLauncherFactory,
}))

import {
  initializeProviderNeutralCommandTaskHistoryRetention,
  shutdownProviderNeutralCommandServices,
} from '../runtime-command/provider-neutral-command-executor'
import { readRuntimeCommandSystemUptimeMs } from '../runtime-command/runtime-command-authorization-deadline'
import { installToolsRuntimeLocaleGuardPort } from '../runtime-command/runtime-locale-guard-port'
import { issueHbsBaselineToolExecutionGrant } from './baseline-tool-execution-grant'
import { shutdownHbsPowerShellAstParsers } from './powershell-ast-parser'
import { HbsToolApprovalCoordinator } from './tool-approval-coordinator'
import {
  HBS_RUN_COMMAND_CAPABILITY_ID,
  orchestrateHbsToolExecution,
} from './tool-orchestrator'
import {
  digestMainHbsWorkspaceBinding,
  resolveMainHbsWorkspaceBinding,
} from './main-workspace-binding'
import { createHbsTurnPermissionState } from './test-support/create-turn-permission-state'
import {
  describeHbsTrustedPermissionProfile,
  loadHbsTrustedPermissionProfileCatalog,
} from './trusted-permission-profile-catalog'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')
const PROVIDER_CALL_IDENTITY = JSON.stringify(['phase12-provider-message', 'call-1'])

interface LauncherCreateInput {
  readonly command: Readonly<ShellCommandInput>
  readonly sandboxPolicy: Readonly<CommandSandboxPolicy>
  readonly terminalSession: Readonly<RuntimeCommandTerminalSession>
}

interface NativeLaunchCapture {
  readonly factoryOptions: Readonly<ProviderNeutralWindowsCommandLauncherFactoryOptions>
  readonly createInput: Readonly<LauncherCreateInput>
  readonly command: Readonly<ShellCommandInput>
}

interface WorkspaceFixture {
  readonly parentRoot: string
  readonly workspaceRoot: string
  readonly sessionId: string
  readonly workspaceId: string
}

let suiteRoot = ''
let workspaceSequence = 0

function createWorkspace(label: string): WorkspaceFixture {
  const parentRoot = fs.mkdtempSync(path.join(suiteRoot, `${label}-`))
  const workspaceRoot = path.join(parentRoot, 'workspace')
  fs.mkdirSync(workspaceRoot)
  for (const name of ['.git', '.agents', '.codex']) {
    fs.mkdirSync(path.join(workspaceRoot, name))
  }
  const id = ++workspaceSequence
  return {
    parentRoot,
    workspaceRoot,
    sessionId: `session-phase12-chain-${id}`,
    workspaceId: `workspace-phase12-chain-${id}`,
  }
}

function createEmptyWorkspace(label: string): WorkspaceFixture {
  const parentRoot = fs.mkdtempSync(path.join(suiteRoot, `${label}-`))
  const workspaceRoot = path.join(parentRoot, 'workspace')
  fs.mkdirSync(workspaceRoot)
  const id = ++workspaceSequence
  return {
    parentRoot,
    workspaceRoot,
    sessionId: `session-phase12-chain-${id}`,
    workspaceId: `workspace-phase12-chain-${id}`,
  }
}

function permissionState(
  fixture: Readonly<WorkspaceFixture>,
  turnId: string,
  profileId: ':read-only' | ':workspace' | ':danger-full-access' = ':read-only',
) {
  const binding = resolveMainHbsWorkspaceBinding({
    sessionId: fixture.sessionId,
    selectors: [fixture.workspaceRoot],
    registeredWorkspaces: [{
      id: fixture.workspaceId,
      path: fixture.workspaceRoot,
      sessionId: fixture.sessionId,
    }],
    platform: 'win32',
  })
  if (binding.status !== 'ready') throw new Error(binding.reasonCode)
  const resolution = createHbsTurnPermissionState({
    sessionId: fixture.sessionId,
    turnId,
    workspaceBinding: binding.binding,
    selection: {
      schemaVersion: 1,
      sessionId: fixture.sessionId,
      profileId,
      revision: 1,
      source: 'session-metadata',
    },
    platform: 'win32',
    sourceEnvironment: { TEMP: os.tmpdir(), TMP: os.tmpdir() },
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.state
}

async function customWorkspacePermissionState(
  fixture: Readonly<WorkspaceFixture>,
  turnId: string,
) {
  const additionalWorkspaceRoot = path.join(fixture.parentRoot, 'additional-workspace')
  fs.mkdirSync(additionalWorkspaceRoot)
  for (const root of [additionalWorkspaceRoot]) {
    for (const name of ['.git', '.agents', '.codex']) fs.mkdirSync(path.join(root, name))
  }
  const securityRoot = path.join(fixture.parentRoot, 'security')
  fs.mkdirSync(securityRoot)
  const explicitReadRoot = path.join(fixture.parentRoot, 'explicit-read')
  const temporaryRoot = path.join(fixture.parentRoot, 'turn-temp')
  fs.mkdirSync(explicitReadRoot)
  fs.mkdirSync(temporaryRoot)
  const catalogPath = path.join(securityRoot, 'codex-permission-profiles.json')
  fs.writeFileSync(catalogPath, JSON.stringify({
    default_permissions: ':workspace',
    permissions: {
      'custom-workspace': {
        description: 'Managed writes in both registered workspaces',
        extends: ':workspace',
        workspace_roots: { [additionalWorkspaceRoot]: true },
        filesystem: { [explicitReadRoot]: 'read' },
      },
    },
  }))
  const loaded = await loadHbsTrustedPermissionProfileCatalog({
    securityRoot,
    catalogPath,
    workspaceRoots: [fixture.workspaceRoot, additionalWorkspaceRoot],
  })
  if (loaded.status !== 'ready') throw new Error(loaded.reasonCode)
  const binding = resolveMainHbsWorkspaceBinding({
    sessionId: fixture.sessionId,
    selectors: [fixture.workspaceRoot],
    registeredWorkspaces: [{
      id: fixture.workspaceId,
      path: fixture.workspaceRoot,
      sessionId: fixture.sessionId,
    }],
    platform: 'win32',
  })
  if (binding.status !== 'ready') throw new Error(binding.reasonCode)
  const profileId = normalizeHbsCustomPermissionProfileId('custom-workspace')!
  const descriptor = describeHbsTrustedPermissionProfile(loaded.snapshot, profileId)
  const workspaceBindingDigest = digestMainHbsWorkspaceBinding(binding.binding)
  if (!descriptor || !workspaceBindingDigest) throw new Error('custom provenance unavailable')
  const resolution = createHbsTurnPermissionState({
    sessionId: fixture.sessionId,
    turnId,
    workspaceBinding: binding.binding,
    catalogSnapshot: loaded.snapshot,
    selection: {
      schemaVersion: 1,
      sessionId: fixture.sessionId,
      profileId,
      profileKind: 'custom',
      profileDigest: descriptor.profileDigest,
      compilerVersion: descriptor.compilerVersion,
      workspaceBindingDigest,
      executionStatus: 'ready',
      revision: 1,
      source: 'session-metadata',
    },
    platform: 'win32',
    sourceEnvironment: { TEMP: temporaryRoot, TMP: temporaryRoot },
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return Object.freeze({
    state: resolution.state,
    additionalWorkspaceRoot,
    explicitReadRoot,
    temporaryRoot,
  })
}

function runCommandCapability(
  overrides: Partial<RuntimeCapabilityEntry> = {},
): RuntimeCapabilityEntry {
  return {
    id: HBS_RUN_COMMAND_CAPABILITY_ID,
    kind: 'builtin.tool',
    name: 'run_command',
    description: 'Execute one command through the Host runtime.',
    actionKind: 'command',
    sourceRef: {
      kind: 'builtin',
      id: 'profile-tools',
      name: 'Profile Tools',
      source: 'builtin',
    },
    enabled: true,
    mounted: true,
    risk: 'high',
    trust: 'builtin',
    workspaceScoped: true,
    labels: ['host-canonical'],
    audit: {
      inspectable: true,
      executable: true,
      state: 'ready',
      reason: 'ready',
      warnings: [],
    },
    ...overrides,
  }
}

function executionContext(fixture: Readonly<WorkspaceFixture>): ToolExecutionContext {
  return {
    contextId: `context-${fixture.sessionId}`,
    sessionId: fixture.sessionId,
    actor: 'main-agent',
    workspaceId: fixture.workspaceId,
    workspaceRoot: fixture.workspaceRoot,
    runPosture: 'normal-task',
    persistence: 'runtime',
    source: 'workspace-path',
  }
}

function baselineGrant(
  state: ReturnType<typeof permissionState>,
  args: Readonly<Record<string, unknown>>,
  capabilityId = HBS_RUN_COMMAND_CAPABILITY_ID,
) {
  const grant = issueHbsBaselineToolExecutionGrant({
    permissionState: state,
    providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    capabilityId,
    args,
  })
  if (!grant) throw new Error('Expected a Main-issued baseline Grant')
  return grant
}

function restrictedEvidence(
  policy: Readonly<CommandSandboxPolicy>,
  terminalSession: Readonly<RuntimeCommandTerminalSession>,
  implementation: 'elevated' | 'unelevated' = 'unelevated',
): RuntimeCommandSandboxEvidence {
  if (implementation === 'unelevated') {
    return {
      type: 'codex_native_windows_unelevated',
      schemaVersion: 3,
      policySha256: policy.policySha256,
      networkAccess: policy.network.access,
      filesystemEnforcement: 'capability_acl_and_write_restricted_token',
      networkEnforcement: policy.network.access === 'restricted'
        ? 'environment_offline_controls'
        : 'enabled',
      processTreeEnforcement: 'atomic_job_assignment',
      runtimeAclPolicyApplied: true,
      nullDeviceAclApplied: true,
      targetProcessId: 102,
      currentUserSid: 'S-1-5-21-1-2-3-1000',
      restrictedTokenFlags: 0x0d,
      restrictingSidsSha256: `sha256:${'a'.repeat(64)}`,
      privateDesktopUsed: true,
      privateDesktopName: `HBSSandboxDesktop-${'b'.repeat(32)}`,
      jobLimitFlags: 0x2800,
      targetTokenReverified: true,
      atomicJobMembershipReverified: true,
      jobAllowsBreakaway: true,
      environmentOfflineControlsApplied: policy.network.access === 'restricted',
      terminalSession,
    }
  }
  return {
    type: 'codex_native_windows_elevated',
    schemaVersion: 3,
    policySha256: policy.policySha256,
    networkAccess: policy.network.access,
    filesystemEnforcement: 'acl_and_write_restricted_token',
    networkEnforcement: policy.network.access === 'restricted'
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
    terminalSession,
  }
}

function fullAccessEvidence(
  policy: Readonly<CommandSandboxPolicy>,
  terminalSession: Readonly<RuntimeCommandTerminalSession>,
): RuntimeCommandSandboxEvidence {
  return {
    type: 'explicit_host_full_access',
    schemaVersion: 2,
    policySha256: policy.policySha256,
    filesystemEnforcement: 'not_enforced',
    networkEnforcement: 'not_enforced',
    processTreeEnforcement: 'atomic_job_assignment',
    jobLimitFlags: 0x2000,
    atomicJobMembershipReverified: true,
    terminalSession,
  }
}

function createTestWindow(
  onRequested: (event: Readonly<HbsToolApprovalRequestedEvent>) => void,
) {
  const webContents = Object.assign(new EventEmitter(), {
    send: vi.fn((channel: string, value: unknown) => {
      if (channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) {
        onRequested(value as HbsToolApprovalRequestedEvent)
      }
    }),
  })
  const window = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: vi.fn(() => false),
  }) as unknown as BrowserWindow
  return { window, send: webContents.send }
}

function approvalCoordinator(input: Readonly<{
  decision: 'allow_once' | 'reject' | 'none'
  beforeRespond?: (event: Readonly<HbsToolApprovalRequestedEvent>) => void
  timeoutMs?: number
}>) {
  let coordinator!: HbsToolApprovalCoordinator
  let wallClockNowMs = Date.now()
  let uptimeNowMs = readRuntimeCommandSystemUptimeMs()
  let requested: HbsToolApprovalRequestedEvent | undefined
  const windowHarness = createTestWindow((event) => {
    requested = event
    if (input.decision !== 'none') {
      queueMicrotask(() => {
        input.beforeRespond?.(event)
        coordinator.respond({
          requestId: event.requestId,
          decision: input.decision as 'allow_once' | 'reject',
        })
      })
    }
  })
  const timeoutMs = input.timeoutMs ?? 60_000
  coordinator = new HbsToolApprovalCoordinator({
    getMainWindow: () => windowHarness.window,
    isWindowTrusted: (window) => window === windowHarness.window,
    timeoutMs,
    now: () => new Date(wallClockNowMs),
    uptimeNow: () => uptimeNowMs,
    createRequestId: () => `approval-${randomUUID()}`,
  })
  return {
    coordinator,
    windowHarness,
    timeoutMs,
    get requested() {
      return requested
    },
    setClocks(nextWallClockMs: number, nextUptimeMs: number) {
      wallClockNowMs = nextWallClockMs
      uptimeNowMs = nextUptimeMs
    },
    clocks() {
      return { wallClockNowMs, uptimeNowMs }
    },
  }
}

function orchestrationInput(
  fixture: Readonly<WorkspaceFixture>,
  state: ReturnType<typeof permissionState>,
  args: Readonly<Record<string, unknown>>,
  capability = runCommandCapability(),
) {
  return {
    request: {
      capability,
      args,
      sessionId: fixture.sessionId,
      workspacePath: fixture.workspaceRoot,
    },
    executionContext: executionContext(fixture),
    permissionState: state,
    baselineGrant: baselineGrant(state, args, capability.id),
    providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
  }
}

beforeAll(async () => {
  fs.mkdirSync(ARTIFACT_ROOT, { recursive: true })
  suiteRoot = fs.mkdtempSync(path.join(ARTIFACT_ROOT, 'codex-phase12-chain-'))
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
  await initializeProviderNeutralCommandTaskHistoryRetention({
    historyRootDirectory: path.join(suiteRoot, 'history'),
  })
})

beforeEach(() => {
  vi.clearAllMocks()
  windowsLauncherFactory.mockImplementation((
    factoryOptions: Readonly<ProviderNeutralWindowsCommandLauncherFactoryOptions>,
  ) => ({
    create: async (createInput: LauncherCreateInput) => {
      launcherCreate(createInput)
      return {
        launch: async (command: Readonly<ShellCommandInput>) => await nativeLaunch({
          factoryOptions,
          createInput,
          command,
        } satisfies NativeLaunchCapture),
      }
    },
  }))
  nativeLaunch.mockImplementation(async ({ factoryOptions, createInput }: NativeLaunchCapture) => {
    const terminalSession = createInput.terminalSession
    const sandboxEvidence = createInput.sandboxPolicy.mode === 'danger-full-access'
      ? fullAccessEvidence(createInput.sandboxPolicy, terminalSession)
      : restrictedEvidence(
          createInput.sandboxPolicy,
          terminalSession,
          factoryOptions.windowsSandboxImplementation ?? 'unelevated',
        )
    return {
      stdout: Readable.from([Buffer.from('phase12-chain-ok', 'utf8')]),
      stderr: null,
      completion: Promise.resolve({
        exitCode: 0,
        targetProcessSpawnState: 'started' as const,
        targetProcessFinalStateKnown: true,
      }),
      sandboxEvidence,
      terminalSession,
      killTree: vi.fn(async () => undefined),
    }
  })
})

afterAll(async () => {
  vi.useRealTimers()
  shutdownHbsPowerShellAstParsers()
  await shutdownProviderNeutralCommandServices()
  if (suiteRoot) {
    const target = path.resolve(suiteRoot)
    if (path.dirname(target) !== ARTIFACT_ROOT) throw new Error('Unexpected permission-chain fixture cleanup target')
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}, 30_000)

describe.skipIf(process.platform !== 'win32')('Codex phase 1/2 vertical permission chain', () => {
  // This first launch owns the suite's real, cached PowerShell AST parser cold
  // start. On contended Windows CI that process startup can exceed Vitest's
  // generic 5 second unit-test budget; keep its integration budget here so a
  // timed-out continuation cannot write into the next test's shared captures.
  it('keeps missing Codex metadata logical without creating workspace entries through one baseline launch', async () => {
    const fixture = createEmptyWorkspace('baseline-missing-metadata')
    const workspaceEntriesBeforeAdmission = fs.readdirSync(fixture.workspaceRoot).sort()
    const state = permissionState(fixture, 'turn-baseline-protected-metadata', ':workspace')
    const args = Object.freeze({
      command: 'Set-Content -LiteralPath baseline.txt -Value protected',
      sandbox_permissions: 'use_default',
    })
    const input = orchestrationInput(fixture, state, args)
    const metadataPaths = ['.git', '.agents', '.codex'].map((name) => (
      path.win32.join(fixture.workspaceRoot, name)
    ))
    const ordinaryConfigPath = path.win32.join(fixture.workspaceRoot, '.config')

    expect(workspaceEntriesBeforeAdmission).toEqual([])
    expect(fs.readdirSync(fixture.workspaceRoot).sort()).toEqual(workspaceEntriesBeforeAdmission)
    expect(state.workspaceIdentitySnapshots).toHaveLength(1)
    expect(state.workspaceIdentitySnapshots[0]?.protectedMetadata).toEqual([])

    await expect(orchestrateHbsToolExecution(input)).resolves.toMatchObject({
      ok: true,
      data: {
        status: 'completed',
        sandboxMode: 'workspace-write',
        targetProcessSpawnState: 'started',
      },
    })

    expect(windowsLauncherFactory).toHaveBeenCalledOnce()
    const factoryOptions = windowsLauncherFactory.mock.calls[0]?.[0] as
      | Readonly<ProviderNeutralWindowsCommandLauncherFactoryOptions>
      | undefined
    expect(factoryOptions).not.toHaveProperty('authorizationExpiresAt')
    expect(factoryOptions).not.toHaveProperty('authorizationExpiresAtUptimeMs')
    expect(factoryOptions?.sandboxPolicyRootAuthorities).toEqual(expect.arrayContaining([
      expect.objectContaining({
        canonicalPath: fixture.workspaceRoot,
        access: 'write',
        authorityScope: 'turn_snapshot',
        expectedKind: 'directory',
        expectedIdentity: state.workspaceIdentitySnapshots[0]?.rootIdentity,
      }),
      ...state.temporaryWriteRootIdentitySnapshots.map((snapshot) => expect.objectContaining({
        canonicalPath: snapshot.temporaryWriteRoot,
        access: 'write',
        authorityScope: 'turn_snapshot',
        expectedKind: 'directory',
        expectedIdentity: snapshot.identity,
      })),
    ]))
    const sandboxEntries = launcherCreate.mock.calls[0]?.[0]?.sandboxPolicy
      .windows?.file_system.entries
    for (const metadataPath of metadataPaths) {
      expect(sandboxEntries).toContainEqual({
        path: { type: 'path', path: metadataPath },
        access: 'read',
        missing_path_behavior: 'skip',
      })
    }
    expect(sandboxEntries).not.toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: { type: 'path', path: ordinaryConfigPath },
      }),
    ]))
    expect(fs.readdirSync(fixture.workspaceRoot).sort()).toEqual(workspaceEntriesBeforeAdmission)
    expect(nativeLaunch).toHaveBeenCalledOnce()

    await expect(orchestrateHbsToolExecution(input)).resolves.toMatchObject({
      ok: false,
      reasonCode: 'hbs_baseline_grant_invalid_or_replayed',
    })
    expect(nativeLaunch).toHaveBeenCalledOnce()
  }, 60_000)

  it('carries a valid gitdir file and its resolved target as concrete read-only authorities', async () => {
    const fixture = createEmptyWorkspace('baseline-gitdir-file')
    const gitFile = path.join(fixture.workspaceRoot, '.git')
    const gitdirTarget = path.join(fixture.parentRoot, 'actual-gitdir')
    fs.mkdirSync(gitdirTarget)
    fs.writeFileSync(gitFile, 'gitdir: ../actual-gitdir\n', 'utf8')
    const state = permissionState(fixture, 'turn-baseline-gitdir-file', ':workspace')
    const args = Object.freeze({ command: 'Write-Output gitdir-chain-ok' })
    const input = orchestrationInput(fixture, state, args)
    const workspaceSnapshot = state.workspaceIdentitySnapshots[0]
    const metadataByPath = new Map(workspaceSnapshot?.protectedMetadata.map((metadata) => [
      path.win32.normalize(metadata.absolutePath).toLowerCase(),
      metadata,
    ]))
    const gitFileMetadata = metadataByPath.get(path.win32.normalize(gitFile).toLowerCase())
    const gitdirTargetMetadata = metadataByPath.get(
      path.win32.normalize(gitdirTarget).toLowerCase(),
    )

    expect(workspaceSnapshot?.protectedMetadata).toHaveLength(2)
    expect(gitFileMetadata).toMatchObject({
      name: '.git',
      kind: 'file',
      role: 'namespace',
      access: 'read_only_carveout',
    })
    expect(gitdirTargetMetadata).toMatchObject({
      name: '.git',
      kind: 'directory',
      role: 'gitdir_target',
      access: 'read_only_carveout',
    })
    expect(fs.existsSync(path.join(fixture.workspaceRoot, '.agents'))).toBe(false)
    expect(fs.existsSync(path.join(fixture.workspaceRoot, '.codex'))).toBe(false)
    expect(fs.existsSync(path.join(fixture.workspaceRoot, '.config'))).toBe(false)

    await expect(orchestrateHbsToolExecution(input)).resolves.toMatchObject({
      ok: true,
      data: {
        status: 'completed',
        sandboxMode: 'workspace-write',
        targetProcessSpawnState: 'started',
      },
    })
    expect(windowsLauncherFactory).toHaveBeenCalledOnce()
    const factoryOptions = windowsLauncherFactory.mock.calls[0]?.[0] as
      | Readonly<ProviderNeutralWindowsCommandLauncherFactoryOptions>
      | undefined
    expect(factoryOptions?.sandboxPolicyRootAuthorities).toEqual(expect.arrayContaining([
      expect.objectContaining({
        canonicalPath: fixture.workspaceRoot,
        access: 'write',
        authorityScope: 'turn_snapshot',
        expectedKind: 'directory',
        expectedIdentity: workspaceSnapshot?.rootIdentity,
      }),
      expect.objectContaining({
        canonicalPath: gitFile,
        access: 'read_only_carveout',
        authorityScope: 'turn_snapshot',
        expectedKind: 'file',
        expectedIdentity: gitFileMetadata?.identity,
      }),
      expect.objectContaining({
        canonicalPath: gitdirTarget,
        access: 'read_only_carveout',
        authorityScope: 'turn_snapshot',
        expectedKind: 'directory',
        expectedIdentity: gitdirTargetMetadata?.identity,
      }),
    ]))
    const sandboxEntries = launcherCreate.mock.calls[0]?.[0]?.sandboxPolicy
      .windows?.file_system.entries
    expect(sandboxEntries).toContainEqual({
      path: { type: 'path', path: path.win32.normalize(gitFile) },
      access: 'read',
      missing_path_behavior: 'skip',
    })
    expect(sandboxEntries).toContainEqual({
      path: { type: 'path', path: path.win32.normalize(gitdirTarget) },
      access: 'read',
      missing_path_behavior: 'skip',
    })
    expect(nativeLaunch).toHaveBeenCalledOnce()
  })

  it('fails closed before launch when captured metadata identity changes', async () => {
    const fixture = createEmptyWorkspace('metadata-identity-drift')
    const gitPath = path.join(fixture.workspaceRoot, '.git')
    fs.mkdirSync(gitPath)
    const state = permissionState(fixture, 'turn-metadata-identity-drift', ':workspace')
    expect(state.workspaceIdentitySnapshots[0]?.protectedMetadata).toEqual([
      expect.objectContaining({
        absolutePath: gitPath,
        kind: 'directory',
        access: 'read_only_carveout',
      }),
    ])

    const displaced = path.join(fixture.workspaceRoot, '.git-before-turn')
    fs.renameSync(gitPath, displaced)
    fs.mkdirSync(gitPath)

    await expect(orchestrateHbsToolExecution(orchestrationInput(
      fixture,
      state,
      Object.freeze({ command: 'Write-Output metadata-drift-ok' }),
    ))).resolves.toMatchObject({
      ok: false,
      reasonCode: 'hbs_permission_turn_workspace_identity_changed',
      data: {
        status: 'unavailable',
        targetProcessSpawnState: 'not_started',
      },
    })
    expect(windowsLauncherFactory).not.toHaveBeenCalled()
    expect(launcherCreate).not.toHaveBeenCalled()
    expect(nativeLaunch).not.toHaveBeenCalled()
  })

  it('carries an exact custom Profile snapshot through the existing managed launcher chain', async () => {
    const fixture = createWorkspace('custom-profile')
    const {
      state,
      additionalWorkspaceRoot,
      explicitReadRoot,
      temporaryRoot,
    } = await customWorkspacePermissionState(
      fixture,
      'turn-custom-profile',
    )
    const args = Object.freeze({
      command: 'Write-Output custom-profile-chain-ok',
      sandbox_permissions: 'use_default',
    })

    const result = await orchestrateHbsToolExecution(
      orchestrationInput(fixture, state, args),
    )

    expect(result).toMatchObject({
      ok: true,
      data: {
        status: 'completed',
        sandboxMode: 'workspace-write',
        targetProcessSpawnState: 'started',
      },
    })
    expect(state.profileId).toBe('custom-workspace')
    expect(state.workspaceRoots).toContain(additionalWorkspaceRoot)
    expect(windowsLauncherFactory).toHaveBeenCalledOnce()
    const factoryOptions = windowsLauncherFactory.mock.calls[0]?.[0] as
      | Readonly<ProviderNeutralWindowsCommandLauncherFactoryOptions>
      | undefined
    expect(factoryOptions).toMatchObject({
      activePermissionProfileId: 'custom-workspace',
    })
    expect(factoryOptions).not.toHaveProperty('authorizationExpiresAt')
    expect(factoryOptions).not.toHaveProperty('authorizationExpiresAtUptimeMs')
    expect(factoryOptions?.sandboxPolicyRootAuthorities).toEqual(expect.arrayContaining([
      ...state.workspaceIdentitySnapshots.map((snapshot) => expect.objectContaining({
        canonicalPath: snapshot.workspaceRoot,
        access: 'write',
        authorityScope: 'turn_snapshot',
        expectedKind: 'directory',
        expectedIdentity: snapshot.rootIdentity,
      })),
      ...state.readGrantIdentitySnapshots.map((snapshot) => expect.objectContaining({
        canonicalPath: snapshot.readRoot,
        access: 'read',
        authorityScope: 'turn_snapshot',
        expectedKind: snapshot.kind,
        expectedIdentity: snapshot.identity,
      })),
      ...state.temporaryWriteRootIdentitySnapshots.map((snapshot) => expect.objectContaining({
        canonicalPath: snapshot.temporaryWriteRoot,
        access: 'write',
        authorityScope: 'turn_snapshot',
        expectedKind: 'directory',
        expectedIdentity: snapshot.identity,
      })),
    ]))
    expect(launcherCreate.mock.calls[0]?.[0]?.sandboxPolicy).toMatchObject({
      mode: 'workspace-write',
    })
    expect(nativeLaunch).toHaveBeenCalledOnce()
  })

  it.each(['second workspace', 'explicit read root', 'temporary write root'] as const)(
    'fails a managed multi-root Turn closed after %s object drift',
    async (kind) => {
      const fixture = createWorkspace(`custom-profile-drift-${kind}`)
      const {
        state,
        additionalWorkspaceRoot,
        explicitReadRoot,
        temporaryRoot,
      } = await customWorkspacePermissionState(
        fixture,
        `turn-custom-profile-drift-${kind}`,
      )
      const target = kind === 'second workspace'
        ? additionalWorkspaceRoot
        : kind === 'explicit read root'
          ? explicitReadRoot
          : temporaryRoot
      fs.renameSync(target, `${target}-displaced`)
      fs.mkdirSync(target)

      await expect(orchestrateHbsToolExecution(orchestrationInput(
        fixture,
        state,
        Object.freeze({ command: 'Write-Output drift-must-not-start' }),
      ))).resolves.toMatchObject({
        ok: false,
        reasonCode: 'hbs_permission_turn_workspace_identity_changed',
        data: { targetProcessSpawnState: 'not_started' },
      })
      expect(windowsLauncherFactory).not.toHaveBeenCalled()
      expect(nativeLaunch).not.toHaveBeenCalled()
    },
  )

  it('carries use_default through the real Provider-neutral service to one managed launch', async () => {
    const fixture = createWorkspace('baseline')
    const state = permissionState(fixture, 'turn-baseline')
    const args = Object.freeze({
      command: 'Write-Output phase12-chain-ok',
      sandbox_permissions: 'use_default',
    })

    const result = await orchestrateHbsToolExecution(
      orchestrationInput(fixture, state, args),
    )

    expect(result).toMatchObject({
      ok: true,
      toolName: 'run_command',
      data: {
        ok: true,
        status: 'completed',
        output: expect.stringContaining('phase12-chain-ok'),
        sandboxMode: 'read-only',
        targetProcessSpawnState: 'started',
      },
    })
    expect(windowsLauncherFactory).toHaveBeenCalledOnce()
    expect(windowsLauncherFactory.mock.calls[0]?.[0]).toMatchObject({
      activePermissionProfileId: ':read-only',
      authorizedCanonicalWorkdir: state.workspaceRoot,
    })
    expect(windowsLauncherFactory.mock.calls[0]?.[0])
      .not.toHaveProperty('authorizationExpiresAt')
    expect(windowsLauncherFactory.mock.calls[0]?.[0]?.sandboxPolicyRootAuthorities)
      .toEqual([
        expect.objectContaining({
          canonicalPath: state.workspaceRoot,
          access: 'read',
          authorityScope: 'turn_snapshot',
          expectedKind: 'directory',
          expectedIdentity: state.workspaceIdentitySnapshots[0]?.rootIdentity,
        }),
      ])
    expect(launcherCreate).toHaveBeenCalledOnce()
    expect(launcherCreate.mock.calls[0]?.[0]).toMatchObject({
      command: {
        command: 'Write-Output phase12-chain-ok',
        workdir: state.workspaceRoot,
      },
      sandboxPolicy: { mode: 'read-only' },
    })
    expect(launcherCreate.mock.calls[0]?.[0]?.command)
      .not.toHaveProperty('sandbox_permissions')
    expect(nativeLaunch).toHaveBeenCalledOnce()
  })

  it('requires the Host-pinned Renderer allow_once decision before a full-access launch', async () => {
    const fixture = createWorkspace('escalated')
    const state = permissionState(fixture, 'turn-escalated', ':workspace')
    const args = Object.freeze({
      command: 'Write-Output approved-once',
      sandbox_permissions: 'require_escalated',
      justification: 'This exact command needs one full-access execution.',
    })
    const approval = approvalCoordinator({ decision: 'allow_once' })

    const result = await orchestrateHbsToolExecution({
      ...orchestrationInput(fixture, state, args),
      requestCommandApproval: approval.coordinator.request,
    })

    expect(result).toMatchObject({ ok: true, data: { sandboxMode: 'danger-full-access' } })
    expect(approval.requested).toMatchObject({
      schemaVersion: 2,
      sessionId: fixture.sessionId,
      turnId: state.turnId,
      toolName: 'run_command',
      activeProfileId: ':workspace',
      requestKind: 'full_access',
      requestedProfileId: ':danger-full-access',
    })
    expect(approval.requested).not.toHaveProperty('grant')
    expect(approval.requested).not.toHaveProperty('permissionState')
    const factoryOptions = windowsLauncherFactory.mock.calls[0]?.[0]
    expect(factoryOptions).toMatchObject({
      activePermissionProfileId: ':danger-full-access',
    })
    expect(factoryOptions).not.toHaveProperty('authorizationExpiresAt')
    expect(factoryOptions).not.toHaveProperty('authorizationExpiresAtUptimeMs')
    expect(factoryOptions).not.toHaveProperty('sandboxPolicyRootAuthorities')
    expect(launcherCreate.mock.calls[0]?.[0]?.sandboxPolicy).toMatchObject({
      mode: 'danger-full-access',
    })
    expect(nativeLaunch).toHaveBeenCalledOnce()
  })

  it('returns a Git permission failure without replay and accepts a separate exact-command approval request', async () => {
    const fixture = createWorkspace('git-recovery')
    const state = permissionState(fixture, 'git-recovery-turn', ':workspace')
    const command = 'git push -u origin main'
    nativeLaunch.mockImplementationOnce(async ({ factoryOptions, createInput }: NativeLaunchCapture) => ({
      stdout: Readable.from([Buffer.from('fatal: detected dubious ownership in repository at local-remote\n')]), stderr: null,
      completion: Promise.resolve({ exitCode: 128, targetProcessSpawnState: 'started' as const, targetProcessFinalStateKnown: true }),
      sandboxEvidence: restrictedEvidence(
        createInput.sandboxPolicy,
        createInput.terminalSession,
        factoryOptions.windowsSandboxImplementation ?? 'unelevated',
      ),
      terminalSession: createInput.terminalSession, killTree: vi.fn(async () => undefined),
    }))
    const approval = approvalCoordinator({ decision: 'allow_once' })
    const failed = await orchestrateHbsToolExecution({ ...orchestrationInput(fixture, state, { command }), requestCommandApproval: approval.coordinator.request })
    // The tool completed the command; its nonzero process exit remains the failure evidence.
    expect(failed).toMatchObject({ ok: true, data: { status: 'completed', exitCode: 128 } })
    expect(nativeLaunch).toHaveBeenCalledOnce()
    expect(approval.requested).toBeUndefined()
    const recovered = await orchestrateHbsToolExecution({ ...orchestrationInput(fixture, state, {
      command, sandbox_permissions: 'require_escalated', justification: 'Run this Git push with the project owner permissions.',
    }), requestCommandApproval: approval.coordinator.request })
    expect(recovered).toMatchObject({ ok: true, data: { sandboxMode: 'danger-full-access' } })
    expect(approval.requested).toMatchObject({ requestKind: 'full_access' })
    expect(nativeLaunch).toHaveBeenCalledTimes(2)
    expect(nativeLaunch.mock.calls[1]?.[0]).toMatchObject({ command: { command } })
    expect(state.sandboxMode).toBe('workspace-write')
  })

  it.each([
    {
      label: 'Renderer rejection',
      decision: 'reject' as const,
      reasonCode: 'hbs_command_approval_denied',
    },
  ])('keeps $label blocked with zero launch', async ({
    decision,
    reasonCode,
  }) => {
    const fixture = createWorkspace(`blocked-${decision}`)
    const state = permissionState(fixture, `turn-${decision}`)
    const args = Object.freeze({
      command: 'Write-Output must-not-start',
      sandbox_permissions: 'require_escalated',
      justification: 'This exact command requests one full-access execution.',
    })
    const approval = approvalCoordinator({ decision })

    const result = await orchestrateHbsToolExecution({
      ...orchestrationInput(fixture, state, args),
      requestCommandApproval: approval.coordinator.request,
    })

    expect(result).toMatchObject({
      ok: false,
      status: 'blocked',
      reasonCode,
      data: { targetProcessSpawnState: 'not_started' },
    })
    expect(nativeLaunch).not.toHaveBeenCalled()
  })

  it('launches after allow_once even when the former approval clocks have elapsed', async () => {
    const fixture = createWorkspace('expired')
    const state = permissionState(fixture, 'turn-expired')
    const args = Object.freeze({
      command: 'Write-Output approved-after-delay',
      sandbox_permissions: 'require_escalated',
      justification: 'This exact command requests one full-access execution.',
    })
    let approval!: ReturnType<typeof approvalCoordinator>
    approval = approvalCoordinator({
      decision: 'allow_once',
      timeoutMs: 5_000,
      beforeRespond: () => {
        const clocks = approval.clocks()
        approval.setClocks(
          clocks.wallClockNowMs + approval.timeoutMs + 1,
          clocks.uptimeNowMs + approval.timeoutMs + 1,
        )
      },
    })
    const result = await orchestrateHbsToolExecution({
      ...orchestrationInput(fixture, state, args),
      requestCommandApproval: approval.coordinator.request,
    })

    expect(result).toMatchObject({
      ok: true,
      data: { targetProcessSpawnState: 'started' },
    })
    expect(nativeLaunch).toHaveBeenCalledOnce()
  })

  it('fails an approved command closed after Turn workspace object drift', async () => {
    const fixture = createWorkspace('identity-drift')
    const state = permissionState(fixture, 'turn-identity-drift')
    const args = Object.freeze({
      command: 'Write-Output drift-must-not-start',
      sandbox_permissions: 'require_escalated',
      justification: 'This exact command requests one full-access execution.',
    })
    const approval = approvalCoordinator({
      decision: 'allow_once',
      beforeRespond: () => {
        const displaced = path.join(fixture.parentRoot, 'workspace-displaced')
        fs.renameSync(fixture.workspaceRoot, displaced)
        fs.mkdirSync(fixture.workspaceRoot)
        for (const name of ['.git', '.agents', '.codex']) {
          fs.mkdirSync(path.join(fixture.workspaceRoot, name))
        }
      },
    })
    const result = await orchestrateHbsToolExecution({
      ...orchestrationInput(fixture, state, args),
      requestCommandApproval: approval.coordinator.request,
    })

    expect(result).toMatchObject({
      ok: false,
      reasonCode: 'hbs_command_approval_state_changed',
      data: { targetProcessSpawnState: 'not_started' },
    })
    expect(nativeLaunch).not.toHaveBeenCalled()
  })

  it('rejects same-name tool spoofing and replay before any additional launch', async () => {
    const spoofFixture = createWorkspace('spoof')
    const spoofState = permissionState(spoofFixture, 'turn-spoof')
    const spoofArgs = Object.freeze({ command: 'Write-Output spoof' })
    const spoofCapability = runCommandCapability({
      kind: 'mcp.tool',
      sourceRef: {
        kind: 'mcp-server',
        id: 'profile-tools',
        name: 'Profile Tools',
        source: 'builtin',
      },
    })

    await expect(orchestrateHbsToolExecution(orchestrationInput(
      spoofFixture,
      spoofState,
      spoofArgs,
      spoofCapability,
    ))).resolves.toMatchObject({
      ok: false,
      reasonCode: 'hbs_tool_orchestrator_capability_unavailable',
    })
    expect(nativeLaunch).not.toHaveBeenCalled()

    const replayFixture = createWorkspace('replay')
    const replayState = permissionState(replayFixture, 'turn-replay')
    const replayArgs = Object.freeze({ command: 'Write-Output replay-once' })
    const replayInput = orchestrationInput(replayFixture, replayState, replayArgs)
    await expect(orchestrateHbsToolExecution(replayInput)).resolves.toMatchObject({ ok: true })
    expect(nativeLaunch).toHaveBeenCalledOnce()
    await expect(orchestrateHbsToolExecution(replayInput)).resolves.toMatchObject({
      ok: false,
      reasonCode: 'hbs_baseline_grant_invalid_or_replayed',
    })
    expect(nativeLaunch).toHaveBeenCalledOnce()
  })
})
