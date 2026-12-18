// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  RuntimeCommandBackgroundedReceipt,
  RuntimeCommandExecutionLeaseBinding,
} from '@shared/commands/runtimeCommandExecutionIdentity'
import type { RuntimeCommandFactBinding } from '@shared/commands/runtimeCommandFactSpine'
import type { RuntimeCommandResolvedInvocationPlan } from '@shared/commands/runtimeCommandResolvedInvocation'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { compileCommandSandboxPolicy } from '../../sandbox/command-sandbox-policy'
import {
  ProviderNeutralWindowsCommandLauncherFactory,
  defaultWindowsSandboxStateRoot,
  type ProviderNeutralWindowsCommandLauncherFactoryOptions,
} from './provider-neutral-windows-command-launcher'
import type { RuntimeCommandFactCoordinator } from './runtime-command-fact-coordinator'
import {
  launchNativeRuntimeCommandJob,
} from './runtime-command-job-client'
import type {
  RuntimeCommandBrokerAttachment,
  RuntimeCommandBrokerAttachmentEvent,
  RuntimeCommandBrokerClient,
  RuntimeCommandBrokerSpawnObservedEvent,
} from './runtime-command-broker-client'
import type { RuntimeCommandSandboxEvidence } from './runtime-command-broker-protocol'
import type {
  RuntimeCommandExecutionAttachment,
  RuntimeCommandExecutionSupervisor,
} from './runtime-command-execution-supervisor'
import { DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION } from './runtime-command-terminal-session'

const POLICY_JSON = '{}'
const POLICY_SHA256 = `sha256:${createHash('sha256').update(POLICY_JSON).digest('hex')}`
const backgroundedReceipt: RuntimeCommandBackgroundedReceipt = Object.freeze({
  commandId: 'runtime-command-job-test',
  eventId: 'runtime-command:runtime-command-job-test:event:1',
  sequence: 1,
  aggregateVersion: 1,
  payloadSha256: 'c'.repeat(64),
})
const sandboxEvidence: RuntimeCommandSandboxEvidence = Object.freeze({
  type: 'codex_native_windows_unelevated',
  schemaVersion: 3,
  policySha256: POLICY_SHA256,
  networkAccess: 'restricted',
  filesystemEnforcement: 'capability_acl_and_write_restricted_token',
  networkEnforcement: 'environment_offline_controls',
  processTreeEnforcement: 'atomic_job_assignment',
  runtimeAclPolicyApplied: true,
  nullDeviceAclApplied: true,
  targetProcessId: 202,
  currentUserSid: 'S-1-5-21-1000',
  restrictedTokenFlags: 0x0d,
  restrictingSidsSha256: `sha256:${'b'.repeat(64)}`,
  privateDesktopUsed: true,
  privateDesktopName: `HBSSandboxDesktop-${'c'.repeat(32)}`,
  jobLimitFlags: 0x2800,
  targetTokenReverified: true,
  atomicJobMembershipReverified: true,
  jobAllowsBreakaway: true,
  environmentOfflineControlsApplied: true,
  terminalSession: DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
})

function startRequest(brokerClient: RuntimeCommandBrokerClient) {
  return {
    commandId: 'runtime-command-job-test',
    executionId: 'runtime-execution-job-test',
    executablePath: String.raw`C:\runtime\hbs-runtime-command-broker.exe`,
    targetExecutablePath: String.raw`C:\Windows\System32\cmd.exe`,
    argv: ['/d', '/s', '/c', 'echo job'],
    cwd: String.raw`C:\workspace`,
    environment: {},
    foregroundTimeoutMs: 5_000,
    backgroundLeaseMs: 30_000,
    hardSafetyTimeoutMs: 60_000,
    maxOutputBytes: 64 * 1_024,
    sandboxLaunch: {
      type: 'codex_native_windows_unelevated' as const,
      schemaVersion: 1 as const,
      policyJson: POLICY_JSON,
      policySha256: POLICY_SHA256,
      usePrivateDesktop: true,
    },
    brokerClient,
    now: () => 1_000,
    uptimeNow: () => 1_000,
    randomBytes: () => Buffer.alloc(32, 7),
  }
}

function pendingAttachment(events: EventEmitter): RuntimeCommandBrokerAttachment {
  events.on('error', () => undefined)
  return {
    commandId: 'runtime-command-job-test',
    executionId: 'runtime-execution-job-test',
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    leaseTokenHash: 'a'.repeat(64),
    controlVersion: 1,
    brokerEventSequence: 1,
    leaseEpoch: 1,
    ownershipState: 'foreground_owned',
    brokerObservation: 'not_started',
    observation: 'alive',
    targetProcessSpawnState: 'not_started',
    sandboxEvidence,
    terminalSession: DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
    on(event: RuntimeCommandBrokerAttachmentEvent, listener: (value: unknown) => void) {
      events.on(event, listener)
      return () => events.off(event, listener)
    },
    handoff: vi.fn(async () => { throw new Error('unused') }),
    status: vi.fn(async () => { throw new Error('unused') }),
    writeStdin: vi.fn(async () => { throw new Error('unused') }),
    closeStdin: vi.fn(async () => { throw new Error('unused') }),
    resizeTerminal: vi.fn(async () => { throw new Error('unused') }),
    extendBackgroundLease: vi.fn(async () => { throw new Error('unused') }),
    terminate: vi.fn(async () => { throw new Error('unused') }),
    shutdownOwner: vi.fn(),
  }
}

describe('runtime command job evidence gate', () => {
  it('rejects an expired authorization before either supervisor or broker dispatch', async () => {
    const brokerStart = vi.fn(async () => { throw new Error('broker must not be reached') })
    const brokerClient: RuntimeCommandBrokerClient = {
      start: brokerStart,
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const supervisorStart = vi.fn(async () => { throw new Error('supervisor must not be reached') })
    const supervisor = {
      start: supervisorStart,
      adoptRecovered: vi.fn(() => { throw new Error('unused') }),
    } as unknown as RuntimeCommandExecutionSupervisor
    const executionControl = {
      executionId: 'runtime-execution-job-test',
      leaseTokenHash: 'd'.repeat(64),
      leaseEpoch: 1,
      brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'e'.repeat(64)}`,
      takeLeaseToken: vi.fn(() => Buffer.alloc(32, 9).toString('base64')),
      toJSON: vi.fn(),
    } as unknown as RuntimeCommandExecutionLeaseBinding
    const request = {
      ...startRequest(brokerClient),
      executionControl,
      executionSupervisor: supervisor,
      authorizationExpiresAtMs: 1_000,
      authorizationExpiresAtUptimeMs: 4_000,
    }

    await expect(launchNativeRuntimeCommandJob(request)).rejects.toBeInstanceOf(Error)
    expect(supervisorStart).not.toHaveBeenCalled()
    expect(brokerStart).not.toHaveBeenCalled()
    expect(executionControl.takeLeaseToken).not.toHaveBeenCalled()
  })

  it('rejects a missing pair half or uptime expiry without consuming the execution token', async () => {
    const brokerStart = vi.fn(async () => { throw new Error('broker must not be reached') })
    const brokerClient: RuntimeCommandBrokerClient = {
      start: brokerStart,
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const supervisorStart = vi.fn(async () => { throw new Error('supervisor must not be reached') })
    const supervisor = {
      start: supervisorStart,
      adoptRecovered: vi.fn(() => { throw new Error('unused') }),
    } as unknown as RuntimeCommandExecutionSupervisor
    const executionControl = {
      executionId: 'runtime-execution-job-test',
      leaseTokenHash: 'd'.repeat(64),
      leaseEpoch: 1,
      brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'e'.repeat(64)}`,
      takeLeaseToken: vi.fn(() => Buffer.alloc(32, 9).toString('base64')),
      toJSON: vi.fn(),
    } as unknown as RuntimeCommandExecutionLeaseBinding

    for (const deadline of [
      { authorizationExpiresAtMs: 4_000 },
      { authorizationExpiresAtMs: 4_000, authorizationExpiresAtUptimeMs: 1_000 },
    ]) {
      await expect(launchNativeRuntimeCommandJob({
        ...startRequest(brokerClient),
        executionControl,
        executionSupervisor: supervisor,
        ...deadline,
      })).rejects.toBeInstanceOf(Error)
    }

    expect(supervisorStart).not.toHaveBeenCalled()
    expect(brokerStart).not.toHaveBeenCalled()
    expect(executionControl.takeLeaseToken).not.toHaveBeenCalled()
  })

  it('passes a valid optional authorization deadline unchanged to the supervisor', async () => {
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => { throw new Error('broker must not be reached') }),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const supervisorStart = vi.fn(async () => { throw new Error('stop after input capture') })
    const supervisor = {
      start: supervisorStart,
      adoptRecovered: vi.fn(() => { throw new Error('unused') }),
    } as unknown as RuntimeCommandExecutionSupervisor
    const executionControl = {
      executionId: 'runtime-execution-job-test',
      leaseTokenHash: 'd'.repeat(64),
      leaseEpoch: 1,
      brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'e'.repeat(64)}`,
      takeLeaseToken: vi.fn(() => Buffer.alloc(32, 9).toString('base64')),
      toJSON: vi.fn(),
    } as unknown as RuntimeCommandExecutionLeaseBinding
    const request = {
      ...startRequest(brokerClient),
      executionControl,
      executionSupervisor: supervisor,
      authorizationExpiresAtMs: 4_000,
      authorizationExpiresAtUptimeMs: 4_000,
    }

    await expect(launchNativeRuntimeCommandJob(request)).rejects.toThrow('stop after input capture')
    expect(supervisorStart).toHaveBeenCalledWith(expect.objectContaining({
      authorizationExpiresAtMs: 4_000,
      authorizationExpiresAtUptimeMs: 4_000,
    }))
  })

  it('uses the supplied execution binding through the sole supervisor path', async () => {
    const events = new EventEmitter()
    events.on('error', () => undefined)
    const attachment = {
      commandId: 'runtime-command-job-test',
      executionId: 'runtime-execution-job-test',
      targetProcessSpawnState: 'unknown',
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      terminalSession: DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
      on(event: string, listener: (value: unknown) => void) {
        events.on(event, listener)
        return () => events.off(event, listener)
      },
      write: vi.fn(async () => ({ accepted: true as const })),
      writeStdin: vi.fn(async () => ({ accepted: true as const })),
      closeStdin: vi.fn(async () => undefined),
      resizeTerminal: vi.fn(async () => undefined),
      terminate: vi.fn(async () => { throw new Error('unused') }),
      extend: vi.fn(async () => { throw new Error('unused') }),
      extendBackgroundLease: vi.fn(async () => { throw new Error('unused') }),
      handoff: vi.fn(async () => { throw new Error('unused') }),
    } as unknown as RuntimeCommandExecutionAttachment
    const supervisor: RuntimeCommandExecutionSupervisor = {
      start: vi.fn(async () => ({ ok: true as const, status: 'attached' as const, attachment })),
      adoptRecovered: vi.fn(() => { throw new Error('unused') }),
    }
    const takeLeaseToken = vi.fn(() => Buffer.alloc(32, 9).toString('base64'))
    const executionControl = {
      executionId: 'runtime-execution-job-test',
      leaseTokenHash: 'd'.repeat(64),
      leaseEpoch: 1,
      brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'e'.repeat(64)}`,
      takeLeaseToken,
      toJSON: () => ({
        executionId: 'runtime-execution-job-test',
        leaseTokenHash: 'd'.repeat(64),
        leaseEpoch: 1,
        brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'e'.repeat(64)}`,
      }),
    } as unknown as RuntimeCommandExecutionLeaseBinding
    const brokerStart = vi.fn(async () => { throw new Error('parallel broker path used') })
    const brokerClient: RuntimeCommandBrokerClient = {
      start: brokerStart,
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const randomBytes = vi.fn(() => { throw new Error('second credential generated') })

    const launched = launchNativeRuntimeCommandJob({
      ...startRequest(brokerClient),
      executionControl,
      executionSupervisor: supervisor,
      randomBytes,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(supervisor.start).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'runtime-command-job-test',
      executionControl,
      foregroundTimeoutMs: 5_000,
      backgroundLeaseMs: 30_000,
      hardSafetyTimeoutMs: 60_000,
    }))
    expect(supervisor.start).toHaveBeenCalledWith(expect.not.objectContaining({
      authorizationExpiresAtMs: expect.anything(),
      authorizationExpiresAtUptimeMs: expect.anything(),
    }))
    expect(brokerStart).not.toHaveBeenCalled()
    expect(randomBytes).not.toHaveBeenCalled()
    expect(takeLeaseToken).not.toHaveBeenCalled()

    events.emit('spawn_observed', {
      type: 'target_started',
      schemaVersion: 1,
      commandId: attachment.commandId,
      executionId: attachment.executionId,
      leaseTokenHash: executionControl.leaseTokenHash,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      leaseEpoch: 1,
      deadlineAtMs: 61_000,
      foregroundDeadlineAtMs: 6_000,
      hardSafetyDeadlineAtMs: 61_000,
      sandboxEvidence,
    } satisfies RuntimeCommandBrokerSpawnObservedEvent)
    const handle = await launched
    expect(handle.commandId).toBe(attachment.commandId)
    expect(handle.executionId).toBe(executionControl.executionId)

    events.emit('terminal', {
      type: 'terminal',
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
    })
    await expect(handle.completion).resolves.toMatchObject({ exitCode: 0 })
  })

  it('waits for target_started and returns its validated sandbox evidence', async () => {
    const events = new EventEmitter()
    events.on('error', () => undefined)
    const terminalSession = Object.freeze({ type: 'conpty' as const, columns: 80, rows: 24 })
    const liveSandboxEvidence = Object.freeze({ ...sandboxEvidence, terminalSession })
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let currentEvidence: RuntimeCommandSandboxEvidence | undefined
    const attachment: RuntimeCommandBrokerAttachment = {
      commandId: 'runtime-command-job-test',
      executionId: 'runtime-execution-job-test',
      stdout,
      stderr,
      leaseTokenHash: 'a'.repeat(64),
      controlVersion: 2,
      brokerEventSequence: 2,
      leaseEpoch: 1,
      ownershipState: 'foreground_owned',
      brokerObservation: 'target_spawn_observed',
      observation: 'alive',
      // A status snapshot alone must not let the Job return before the
      // authoritative target_started event is observed.
      targetProcessSpawnState: 'started',
      terminalSession,
      get sandboxEvidence() {
        return currentEvidence
      },
      on(event: RuntimeCommandBrokerAttachmentEvent, listener: (value: unknown) => void) {
        events.on(event, listener)
        return () => events.off(event, listener)
      },
      handoff: vi.fn(async () => { throw new Error('unused') }),
      status: vi.fn(async () => { throw new Error('unused') }),
      writeStdin: vi.fn(async () => ({
        accepted: true as const,
        type: 'control_accepted' as const,
        schemaVersion: 1 as const,
        commandId: 'runtime-command-job-test',
        executionId: 'runtime-execution-job-test',
        leaseTokenHash: 'a'.repeat(64),
        controlVersion: 2,
        brokerEventSequence: 3,
        ownershipState: 'foreground_owned' as const,
        state: 'foreground_owned' as const,
        observation: 'target_spawn_observed' as const,
        leaseEpoch: 1,
        requestType: 'stdin' as const,
        deadlineAtMs: 61_000,
        foregroundDeadlineAtMs: 6_000,
        hardSafetyDeadlineAtMs: 61_000,
      })),
      closeStdin: vi.fn(async () => undefined),
      resizeTerminal: vi.fn(async () => undefined),
      extendBackgroundLease: vi.fn(async () => { throw new Error('unused') }),
      terminate: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const shutdownOwner = vi.fn()
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => attachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner,
    }

    let resolved = false
    const launched = launchNativeRuntimeCommandJob({
      ...startRequest(brokerClient),
      terminalSession,
    })
      .then((value) => {
        resolved = true
        return value
      })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(resolved).toBe(false)

    currentEvidence = liveSandboxEvidence
    events.emit('spawn_observed', {
      type: 'target_started',
      schemaVersion: 1,
      commandId: attachment.commandId,
      executionId: attachment.executionId,
      leaseTokenHash: attachment.leaseTokenHash,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      leaseEpoch: 1,
      deadlineAtMs: 61_000,
      foregroundDeadlineAtMs: 6_000,
      hardSafetyDeadlineAtMs: 61_000,
      sandboxEvidence: liveSandboxEvidence,
    } satisfies RuntimeCommandBrokerSpawnObservedEvent)
    const handle = await launched
    expect(handle.sandboxEvidence).toEqual(liveSandboxEvidence)
    expect(handle.foregroundDeadlineAtMs).toBe(6_000)
    expect(handle.hardSafetyDeadlineAtMs).toBe(61_000)
    const stdin = Buffer.from([0x00, 0xff, 0x41])
    await expect(handle.writeStdin(stdin)).resolves.toBeUndefined()
    expect(attachment.writeStdin).toHaveBeenCalledWith(stdin)
    await expect(handle.closeStdin()).resolves.toBeUndefined()
    expect(attachment.closeStdin).toHaveBeenCalledOnce()
    await expect(handle.resizeTerminal({ columns: 100, rows: 30 })).resolves.toBeUndefined()
    expect(attachment.resizeTerminal).toHaveBeenCalledWith({ columns: 100, rows: 30 })
    expect(handle.terminalSession).toEqual(terminalSession)
    expect(brokerClient.start).toHaveBeenCalledWith(expect.objectContaining({
      deadlineAtMs: 61_000,
      foregroundTimeoutMs: 5_000,
      backgroundLeaseMs: 30_000,
      hardSafetyTimeoutMs: 60_000,
      sandboxLaunch: {
        type: 'codex_native_windows_unelevated',
        schemaVersion: 1,
        policyJson: POLICY_JSON,
        policySha256: POLICY_SHA256,
        usePrivateDesktop: true,
      },
    }))

    events.emit('terminal', {
      type: 'terminal',
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
    })
    await expect(handle.completion).resolves.toEqual({
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: true,
      exitCode: 0,
      signal: null,
      reasonCode: 'runtime_command_completed',
    })
    expect(shutdownOwner).toHaveBeenCalledOnce()
  })

  it('exposes the exact Job identity and commits one handoff without redispatching', async () => {
    const events = new EventEmitter()
    const handoff = vi.fn(async () => ({
      type: 'control_accepted',
      schemaVersion: 1,
      commandId: 'runtime-command-job-test',
      executionId: 'runtime-execution-job-test',
      leaseTokenHash: 'a'.repeat(64),
      controlVersion: 4,
      brokerEventSequence: 4,
      ownershipState: 'background_owned',
      state: 'background_owned',
      observation: 'handoff_committed',
      leaseEpoch: 2,
      requestType: 'handoff_commit',
      deadlineAtMs: 31_000,
      foregroundDeadlineAtMs: 6_000,
      hardSafetyDeadlineAtMs: 61_000,
      backgroundLeaseDeadlineAtMs: 31_000,
    } as never))
    const extendBackgroundLease = vi.fn(async (deadlineAtMs: number) => ({
      type: 'control_accepted',
      requestType: 'extend_lease',
      backgroundLeaseDeadlineAtMs: deadlineAtMs,
    } as never))
    const attachment: RuntimeCommandBrokerAttachment = {
      ...pendingAttachment(events),
      handoff,
      extendBackgroundLease,
    }
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => attachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }

    const launched = launchNativeRuntimeCommandJob(startRequest(brokerClient))
    await new Promise<void>((resolve) => setImmediate(resolve))
    events.emit('spawn_observed', {
      type: 'target_started',
      schemaVersion: 1,
      commandId: attachment.commandId,
      executionId: attachment.executionId,
      leaseTokenHash: attachment.leaseTokenHash,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      leaseEpoch: 1,
      deadlineAtMs: 61_000,
      foregroundDeadlineAtMs: 6_000,
      hardSafetyDeadlineAtMs: 61_000,
      sandboxEvidence,
    } satisfies RuntimeCommandBrokerSpawnObservedEvent)
    const handle = await launched

    expect(handle.commandId).toBe(attachment.commandId)
    expect(handle.executionId).toBe(attachment.executionId)
    expect(handle.foregroundDeadlineAtMs).toBe(6_000)
    expect(handle.hardSafetyDeadlineAtMs).toBe(61_000)
    expect(handle.backgroundLeaseDeadlineAtMs).toBeUndefined()
    await expect(Promise.all([
      handle.handoff(backgroundedReceipt),
      handle.handoff(backgroundedReceipt),
    ])).resolves.toEqual([31_000, 31_000])
    expect(handle.backgroundLeaseDeadlineAtMs).toBe(31_000)
    await expect(handle.extendBackgroundLease(40_000)).resolves.toBe(40_000)
    expect(handle.backgroundLeaseDeadlineAtMs).toBe(40_000)
    expect(extendBackgroundLease).toHaveBeenCalledWith(40_000)
    expect(handoff).toHaveBeenCalledOnce()
    expect(handoff).toHaveBeenCalledWith(backgroundedReceipt)
    expect(brokerClient.start).toHaveBeenCalledOnce()

    events.emit('terminal', {
      type: 'terminal',
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
    })
    await expect(handle.completion).resolves.toMatchObject({ exitCode: 0 })
    await expect(handle.handoff(backgroundedReceipt)).rejects.toThrow('sandbox_command_not_running')
    expect(handoff).toHaveBeenCalledOnce()
    expect(brokerClient.start).toHaveBeenCalledOnce()
  })

  it('propagates and memoizes a native handoff failure while the Job keeps running', async () => {
    const events = new EventEmitter()
    const failure = new Error('runtime_command_broker_handoff_rejected')
    const handoff = vi.fn(async () => { throw failure })
    const attachment: RuntimeCommandBrokerAttachment = {
      ...pendingAttachment(events),
      handoff,
    }
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => attachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }

    const launched = launchNativeRuntimeCommandJob(startRequest(brokerClient))
    await new Promise<void>((resolve) => setImmediate(resolve))
    events.emit('spawn_observed', {
      type: 'target_started',
      schemaVersion: 1,
      commandId: attachment.commandId,
      executionId: attachment.executionId,
      leaseTokenHash: attachment.leaseTokenHash,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      leaseEpoch: 1,
      deadlineAtMs: 61_000,
      foregroundDeadlineAtMs: 6_000,
      hardSafetyDeadlineAtMs: 61_000,
      sandboxEvidence,
    } satisfies RuntimeCommandBrokerSpawnObservedEvent)
    const handle = await launched

    await expect(handle.handoff(backgroundedReceipt)).rejects.toBe(failure)
    await expect(handle.handoff(backgroundedReceipt)).rejects.toBe(failure)
    expect(handoff).toHaveBeenCalledOnce()
    expect(brokerClient.start).toHaveBeenCalledOnce()

    events.emit('terminal', {
      type: 'terminal',
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
    })
    await expect(handle.completion).resolves.toMatchObject({ exitCode: 0 })
    expect(brokerClient.start).toHaveBeenCalledOnce()
  })

  it.each([
    'runtime_command_timeout',
    'runtime_command_hard_safety_timeout',
    'runtime_command_background_lease_expired',
  ] as const)(
    'preserves all target budgets and projects %s as a timeout after delayed target start',
    async (reasonCode) => {
    const events = new EventEmitter()
    const attachment = pendingAttachment(events)
    let resolveStart!: (value: RuntimeCommandBrokerAttachment) => void
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(() => new Promise<RuntimeCommandBrokerAttachment>((resolve) => {
        resolveStart = resolve
      })),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }

    let now = 1_000
    const launched = launchNativeRuntimeCommandJob({
      ...startRequest(brokerClient),
      now: () => now,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(brokerClient.start).toHaveBeenCalledWith(expect.objectContaining({
      deadlineAtMs: 61_000,
      foregroundTimeoutMs: 5_000,
      backgroundLeaseMs: 30_000,
      hardSafetyTimeoutMs: 60_000,
    }))

    // Both bootstrap attachment and target creation finish after the foreground
    // budget would previously have expired. Native arms all three target budgets
    // only when target_started is observed.
    now = 8_000
    resolveStart(attachment)
    await new Promise<void>((resolve) => setImmediate(resolve))
    now = 14_000
    events.emit('spawn_observed', {
      type: 'target_started',
      schemaVersion: 1,
      commandId: attachment.commandId,
      executionId: attachment.executionId,
      leaseTokenHash: attachment.leaseTokenHash,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      leaseEpoch: 1,
      deadlineAtMs: 74_000,
      foregroundDeadlineAtMs: 19_000,
      hardSafetyDeadlineAtMs: 74_000,
      sandboxEvidence,
    } satisfies RuntimeCommandBrokerSpawnObservedEvent)
    const handle = await launched
    expect(handle.foregroundDeadlineAtMs).toBe(19_000)
    expect(handle.hardSafetyDeadlineAtMs).toBe(74_000)

    events.emit('terminal', {
      type: 'terminal',
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode,
      exitCode: 192,
      signal: null,
    })
    await expect(handle.completion).resolves.toEqual({
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: true,
      exitCode: 192,
      signal: 'timeout',
      reasonCode,
    })
    },
  )

  it('preserves an authenticated unknown outcome after the target starts', async () => {
    const events = new EventEmitter()
    events.on('error', () => undefined)
    const attachment: RuntimeCommandBrokerAttachment = {
      commandId: 'runtime-command-job-test',
      executionId: 'runtime-execution-job-test',
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      leaseTokenHash: 'a'.repeat(64),
      controlVersion: 2,
      brokerEventSequence: 2,
      leaseEpoch: 1,
      ownershipState: 'foreground_owned',
      brokerObservation: 'not_started',
      observation: 'alive',
      targetProcessSpawnState: 'not_started',
      sandboxEvidence,
      terminalSession: DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
      on(event: RuntimeCommandBrokerAttachmentEvent, listener: (value: unknown) => void) {
        events.on(event, listener)
        return () => events.off(event, listener)
      },
      handoff: vi.fn(async () => { throw new Error('unused') }),
      status: vi.fn(async () => { throw new Error('unused') }),
      writeStdin: vi.fn(async () => { throw new Error('unused') }),
      closeStdin: vi.fn(async () => { throw new Error('unused') }),
      resizeTerminal: vi.fn(async () => { throw new Error('unused') }),
      extendBackgroundLease: vi.fn(async () => { throw new Error('unused') }),
      terminate: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const shutdownOwner = vi.fn()
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => attachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner,
    }

    const launched = launchNativeRuntimeCommandJob(startRequest(brokerClient))
    await new Promise<void>((resolve) => setImmediate(resolve))
    events.emit('spawn_observed', {
      type: 'target_started',
      schemaVersion: 1,
      commandId: attachment.commandId,
      executionId: attachment.executionId,
      leaseTokenHash: attachment.leaseTokenHash,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      leaseEpoch: 1,
      deadlineAtMs: 61_000,
      foregroundDeadlineAtMs: 6_000,
      hardSafetyDeadlineAtMs: 61_000,
      sandboxEvidence,
    } satisfies RuntimeCommandBrokerSpawnObservedEvent)
    const handle = await launched

    events.emit('terminal', {
      type: 'terminal',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      reasonCode: 'runtime_command_broker_owner_lost',
      exitCode: null,
      signal: null,
    })

    await expect(handle.completion).resolves.toEqual({
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: false,
      exitCode: null,
      signal: null,
      reasonCode: 'runtime_command_broker_owner_lost',
    })
    expect(shutdownOwner).toHaveBeenCalledOnce()
  })

  it('preserves a signed runner outcome-unknown when the target_started event was lost', async () => {
    const events = new EventEmitter()
    const attachment = pendingAttachment(events)
    const shutdownOwner = vi.fn()
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => attachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner,
    }

    const launched = launchNativeRuntimeCommandJob(startRequest(brokerClient))
    await new Promise<void>((resolve) => setImmediate(resolve))
    events.emit('terminal', {
      type: 'unknown',
      targetProcessSpawnState: 'unknown',
      finalStateKnown: false,
      reasonCode: 'runtime_sandbox_runner_rejected',
      exitCode: null,
      signal: null,
    })

    const handle = await launched
    await expect(handle.completion).resolves.toEqual({
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
      exitCode: null,
      signal: null,
      reasonCode: 'runtime_sandbox_runner_rejected',
    })
    expect(shutdownOwner).toHaveBeenCalledOnce()
  })

  it('treats broker owner loss during the startup window as outcome unknown', async () => {
    const events = new EventEmitter()
    const attachment = pendingAttachment(events)
    const shutdownOwner = vi.fn()
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => attachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner,
    }

    const launched = launchNativeRuntimeCommandJob(startRequest(brokerClient))
    await new Promise<void>((resolve) => setImmediate(resolve))
    events.emit('owner_loss', {
      executionId: attachment.executionId,
      observation: 'unknown',
      reasonCode: 'runtime_command_broker_owner_lost',
    })

    const handle = await launched
    await expect(handle.completion).resolves.toEqual({
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
      exitCode: null,
      signal: null,
      reasonCode: 'runtime_command_broker_owner_lost',
    })
    expect(shutdownOwner).toHaveBeenCalledOnce()
  })

  it('preserves authenticated sandbox diagnostics when the target never starts', async () => {
    const events = new EventEmitter()
    events.on('error', () => undefined)
    const attachment: RuntimeCommandBrokerAttachment = {
      commandId: 'runtime-command-job-test',
      executionId: 'runtime-execution-job-test',
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      leaseTokenHash: 'a'.repeat(64),
      controlVersion: 1,
      brokerEventSequence: 1,
      leaseEpoch: 1,
      ownershipState: 'foreground_owned',
      brokerObservation: 'not_started',
      observation: 'terminated_confirmed',
      targetProcessSpawnState: 'not_started',
      terminalSession: DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
      on(event: RuntimeCommandBrokerAttachmentEvent, listener: (value: unknown) => void) {
        events.on(event, listener)
        return () => events.off(event, listener)
      },
      handoff: vi.fn(async () => { throw new Error('unused') }),
      status: vi.fn(async () => { throw new Error('unused') }),
      writeStdin: vi.fn(async () => { throw new Error('unused') }),
      closeStdin: vi.fn(async () => { throw new Error('unused') }),
      resizeTerminal: vi.fn(async () => { throw new Error('unused') }),
      extendBackgroundLease: vi.fn(async () => { throw new Error('unused') }),
      terminate: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => attachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }

    const launched = launchNativeRuntimeCommandJob(startRequest(brokerClient))
    await new Promise<void>((resolve) => setImmediate(resolve))
    events.emit('terminal', {
      type: 'terminal',
      targetProcessSpawnState: 'not_started',
      finalStateKnown: true,
      reasonCode: 'runtime_sandbox_setup_failed',
      exitCode: null,
      signal: null,
      windowsErrorCode: 1385,
      setupIssueCodes: ['account_validation_failed'],
    })

    await expect(launched).rejects.toMatchObject({
      message: 'runtime_sandbox_setup_failed',
      reasonCode: 'runtime_sandbox_setup_failed',
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
      windowsErrorCode: 1385,
      setupIssueCodes: ['account_validation_failed'],
    })
    expect(brokerClient.shutdownOwner).toHaveBeenCalledOnce()
  })

  it('rejects an incompatible not_started terminal instead of upgrading test-seam input', async () => {
    const events = new EventEmitter()
    const brokerClient: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => pendingAttachment(events)),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }

    const launched = launchNativeRuntimeCommandJob(startRequest(brokerClient))
    await new Promise<void>((resolve) => setImmediate(resolve))
    events.emit('terminal', {
      type: 'terminal',
      targetProcessSpawnState: 'not_started',
      finalStateKnown: false,
      reasonCode: 'runtime_sandbox_runner_rejected',
      exitCode: null,
      signal: null,
    })

    await expect(launched).rejects.toMatchObject({
      message: 'runtime_command_broker_terminal_invalid',
      reasonCode: 'runtime_command_broker_terminal_invalid',
    })
    await expect(launched).rejects.not.toHaveProperty('targetProcessSpawnState', 'not_started')
  })
})

describe('Provider-neutral Windows command launcher', () => {
  const CAPABILITY_ID = 'builtin:profile-tools:run_command'
  const createdRoots: string[] = []

  function temporaryRoot(label: string): string {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `hbs-launch-${label}-`)))
    createdRoots.push(root)
    return root
  }

  function createLauncherFixture(input: Readonly<{
    canonicalWorkdir: string
    authorizedCanonicalWorkdir?: string
    authorizationExpiresAt?: string
    authorizationExpiresAtUptimeMs?: number
    uptimeNow?: () => number
    ensureSandboxReady?: () => Promise<void>
    launchError?: Error
    launchJob?: NonNullable<ProviderNeutralWindowsCommandLauncherFactoryOptions['launchRuntimeCommandJob']>
  }>) {
    const executablePath = String.raw`C:\Windows\System32\cmd.exe`
    const plan: RuntimeCommandResolvedInvocationPlan = Object.freeze({
      schemaVersion: 1,
      shell: 'cmd',
      effectiveSandboxProfile: 'read-only',
      cwd: Object.freeze({ absolutePath: input.canonicalWorkdir, access: 'read', location: 'workspace', insideWorkspace: true, lexicallyInsideWorkspace: true, scopeRoot: input.canonicalWorkdir, scopeRelativePath: '.' }),
      executablePath,
      targetExecutablePath: executablePath,
      executionSupportRoots: Object.freeze([]),
      argv: Object.freeze(['/d', '/s', '/c', 'echo authorized']),
      hostPath: Object.freeze({ policy: 'host_path_v1', toolFamily: 'cmd-shell', key: 'Path', value: String.raw`C:\Windows\System32`, directories: Object.freeze([String.raw`C:\Windows\System32`]), pathext: '.COM;.EXE;.BAT;.CMD' }),
      environment: Object.freeze({
        baseline: Object.freeze({ schemaVersion: 1, kind: 'shell-environment-policy', entryKeys: Object.freeze([]), entriesDigest: 'sha256:baseline' }),
        runtimeManagedEntryKeys: Object.freeze([]), requestedRefs: Object.freeze([]), presentRefs: Object.freeze([]),
        missingRefs: Object.freeze([]), redactedValues: Object.freeze({}), environmentHash: 'sha256:environment',
        networkPolicy: 'not_enforced', networkPolicyHash: 'sha256:network',
      }),
    })
    const lease = {
      executionId: 'runtime-execution-11111111-1111-4111-8111-111111111111',
      leaseTokenHash: 'a'.repeat(64), leaseEpoch: 1 as const,
      brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'b'.repeat(64)}`,
      takeLeaseToken: () => Buffer.alloc(32, 1).toString('base64'),
      toJSON() { return { executionId: this.executionId, leaseTokenHash: this.leaseTokenHash, leaseEpoch: this.leaseEpoch, brokerEndpointRef: this.brokerEndpointRef } },
    } as RuntimeCommandExecutionLeaseBinding
    const binding = {
      commandId: 'runtime-command-launcher-final-boundary', runnerKind: 'general_run_command', prepared: true,
      executionControl: lease, currentVersion: () => 1, commitHostDirectResult: vi.fn(), spawnObserved: vi.fn(),
      backgrounded: vi.fn(() => ({ commandId: 'runtime-command-launcher-final-boundary', eventId: 'runtime-command-launcher-final-boundary:backgrounded', sequence: 2, aggregateVersion: 2, payloadSha256: 'c'.repeat(64) })),
      terminationRequested: vi.fn(), orphanedUnconfirmed: vi.fn(), settled: vi.fn(),
    } as unknown as RuntimeCommandFactBinding
    const coordinator: RuntimeCommandFactCoordinator = {
      readiness: () => 'ready',
      initializeAndRecover: () => ({ status: 'ready', orphaned: 0, projected: 0, blocked: 0, pending: 0, retained: 0, settled: 0 }),
      prepare: () => binding,
      bindExistingBackground: () => binding,
    }
    const ensureSandboxReady = vi.fn(input.ensureSandboxReady ?? (async () => undefined))
    const launchRuntimeCommandJob = vi.fn(input.launchJob ?? (async () => { throw input.launchError ?? new Error('native launch must not be reached') }))
    const executionContext: ToolExecutionContext = {
      contextId: 'launcher-final-boundary', sessionId: 'session-launcher-final-boundary', actor: 'main-agent',
      workspaceId: 'workspace-launcher-final-boundary', workspaceRoot: input.canonicalWorkdir,
      runPosture: 'normal-task', persistence: 'runtime', source: 'workspace-path',
    }
    const factory = new ProviderNeutralWindowsCommandLauncherFactory({
      executionContext, ensureSandboxReady, revalidateTurnFilesystem: () => true,
      authorizedCanonicalWorkdir: input.authorizedCanonicalWorkdir ?? input.canonicalWorkdir,
      ...(input.authorizationExpiresAt === undefined ? {} : { authorizationExpiresAt: input.authorizationExpiresAt }),
      ...(input.authorizationExpiresAtUptimeMs === undefined ? {} : { authorizationExpiresAtUptimeMs: input.authorizationExpiresAtUptimeMs }),
      ...(input.uptimeNow === undefined ? {} : { uptimeNow: input.uptimeNow }),
      platform: 'win32', sourceEnvironment: {},
      resolveInvocation: async () => ({ status: 'resolved', plan }),
      resolveWorkingDirectory: () => ({ status: 'resolved', cwd: plan.cwd }),
      materializeEnvironment: () => ({ status: 'materialized', baselineEnvironment: {}, additionalEnvironment: {}, dispose: vi.fn() }),
      factCoordinator: coordinator,
      resolveSandboxStateRoot: () => String.raw`C:\hbs-test\windows-sandbox`,
      resolveOwnerAccount: () => String.raw`TESTMACHINE\owner`,
      launchRuntimeCommandJob,
    })
    return { factory, ensureSandboxReady, launchRuntimeCommandJob, binding }
  }

  function readOnlyPolicy(canonicalWorkdir: string) {
    const compilation = compileCommandSandboxPolicy({ mode: 'read-only', workspaceRoots: [canonicalWorkdir] })
    if (compilation.status !== 'compiled') throw new Error('Expected compiled policy')
    return compilation.policy
  }

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    for (const root of createdRoots.splice(0).reverse()) fs.rmSync(root, { recursive: true, force: true })
  })

  it('derives Windows sandbox state root strictly from LOCALAPPDATA without APPDATA fallback', () => {
    vi.stubEnv('LOCALAPPDATA', undefined)
    vi.stubEnv('APPDATA', String.raw`C:\Users\test\AppData\Roaming`)
    expect(() => defaultWindowsSandboxStateRoot()).toThrow('provider_neutral_windows_sandbox_state_unavailable')

    vi.stubEnv('LOCALAPPDATA', String.raw`C:\Users\test\AppData\Local`)
    expect(defaultWindowsSandboxStateRoot()).toBe(String.raw`C:\Users\test\AppData\Local\HongBaoShu\windows-sandbox`)
  })

  it.skipIf(process.platform !== 'win32')('enforces Turn filesystem revalidation, cwd authorization, and directory replacement semantics', async () => {
    const fullAccess = compileCommandSandboxPolicy({ mode: 'danger-full-access' })
    if (fullAccess.status !== 'compiled') throw new Error('Expected compiled full-access policy')
    const revalWorkdir = temporaryRoot('turn-revalidation')
    const ensure1 = vi.fn(async () => undefined), launch1 = vi.fn()
    const failFactory = new ProviderNeutralWindowsCommandLauncherFactory({
      executionContext: { contextId: 'turn-fs', sessionId: 'session-1', actor: 'main-agent', workspaceRoot: revalWorkdir, runPosture: 'normal-task', persistence: 'runtime' },
      ensureSandboxReady: ensure1, revalidateTurnFilesystem: () => false, authorizedCanonicalWorkdir: revalWorkdir, launchRuntimeCommandJob: launch1, platform: 'win32',
    })
    await expect(failFactory.create({ command: { command: 'echo blocked' }, sandboxPolicy: fullAccess.policy, capabilityId: CAPABILITY_ID }))
      .rejects.toThrow('hbs_permission_turn_workspace_identity_changed')
    expect(ensure1).not.toHaveBeenCalled()
    expect(launch1).not.toHaveBeenCalled()

    const canonicalWorkdir = temporaryRoot('identity-drift')
    const displacedCwd = `${canonicalWorkdir}-displaced`
    const driftFixture = createLauncherFixture({
      canonicalWorkdir,
      ensureSandboxReady: async () => { fs.renameSync(canonicalWorkdir, displacedCwd); createdRoots.push(displacedCwd); fs.mkdirSync(canonicalWorkdir) },
    })
    const command = Object.freeze({ command: 'echo authorized' })
    const driftLauncher = await driftFixture.factory.create({ command, sandboxPolicy: readOnlyPolicy(canonicalWorkdir), capabilityId: CAPABILITY_ID })
    await expect(driftLauncher.launch(command)).rejects.toThrow('native launch must not be reached')
    expect(driftFixture.launchRuntimeCommandJob).toHaveBeenCalledOnce()
    expect(driftFixture.launchRuntimeCommandJob.mock.calls[0]?.[0]).not.toHaveProperty('expectedCwdIdentity')

    const mismatchFixture = createLauncherFixture({ canonicalWorkdir, authorizedCanonicalWorkdir: temporaryRoot('authorized-cwd') })
    const mismatchLauncher = await mismatchFixture.factory.create({ command, sandboxPolicy: readOnlyPolicy(canonicalWorkdir), capabilityId: CAPABILITY_ID })
    await expect(mismatchLauncher.launch(command)).rejects.toThrow('hbs_command_launch_authorization_invalid')
    expect(mismatchFixture.launchRuntimeCommandJob).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== 'win32')('validates authorization deadlines before and after awaited setup, and forwards valid pairs', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-11T04:59:59.000Z'))
    const canonicalWorkdir = temporaryRoot('auth-deadlines')
    const command = Object.freeze({ command: 'echo authorized' })

    const validFixture = createLauncherFixture({ canonicalWorkdir, authorizationExpiresAt: '2026-08-11T05:00:30.000Z', authorizationExpiresAtUptimeMs: 40_000, uptimeNow: () => 10_000 })
    const validLauncher = await validFixture.factory.create({ command, sandboxPolicy: readOnlyPolicy(canonicalWorkdir), capabilityId: CAPABILITY_ID })
    await expect(validLauncher.launch(command)).rejects.toThrow('native launch must not be reached')
    expect(validFixture.launchRuntimeCommandJob).toHaveBeenCalledWith(expect.objectContaining({
      authorizationExpiresAtMs: Date.parse('2026-08-11T05:00:30.000Z'), authorizationExpiresAtUptimeMs: 40_000,
    }))

    for (const [expiresAt, uptimeExpires, expected] of [
      ['not-a-timestamp', 40_000, 'hbs_command_authorization_expired'],
      ['2026-08-11T05:00:30.000Z', undefined, 'hbs_command_launch_authorization_invalid'],
      ['2026-08-11T05:00:30.000Z', 10_000, 'hbs_command_authorization_expired'],
    ] as const) {
      const fixture = createLauncherFixture({ canonicalWorkdir, authorizationExpiresAt: expiresAt, ...(uptimeExpires !== undefined ? { authorizationExpiresAtUptimeMs: uptimeExpires } : {}), uptimeNow: () => 10_000 })
      const launcher = await fixture.factory.create({ command, sandboxPolicy: readOnlyPolicy(canonicalWorkdir), capabilityId: CAPABILITY_ID })
      await expect(launcher.launch(command)).rejects.toThrow(expected)
      expect(fixture.ensureSandboxReady).not.toHaveBeenCalled()
      expect(fixture.launchRuntimeCommandJob).not.toHaveBeenCalled()
    }

    let uptimeNowMs = 10_000
    for (const onSetup of [
      async () => { vi.setSystemTime(new Date('2026-08-11T05:00:00.000Z')) },
      async () => { vi.setSystemTime(new Date('2026-08-11T04:00:00.000Z')); uptimeNowMs = 11_000 },
    ]) {
      vi.setSystemTime(new Date('2026-08-11T04:59:59.000Z'))
      uptimeNowMs = 10_000
      const fixture = createLauncherFixture({
        canonicalWorkdir, authorizationExpiresAt: '2026-08-11T05:00:00.000Z', authorizationExpiresAtUptimeMs: 11_000,
        uptimeNow: () => uptimeNowMs, ensureSandboxReady: onSetup,
      })
      const launcher = await fixture.factory.create({ command, sandboxPolicy: readOnlyPolicy(canonicalWorkdir), capabilityId: CAPABILITY_ID })
      await expect(launcher.launch(command)).rejects.toThrow('hbs_command_authorization_expired')
      expect(fixture.ensureSandboxReady).toHaveBeenCalledOnce()
      expect(fixture.launchRuntimeCommandJob).not.toHaveBeenCalled()
    }
  })

  it.skipIf(process.platform !== 'win32')('distinguishes authenticated not-started truth from unverified or evidence-missing outcomes', async () => {
    const canonicalWorkdir = temporaryRoot('not-started-truth')
    const command = Object.freeze({ command: 'echo truth' })

    const authenticated = Object.assign(new Error('runtime_sandbox_runner_rejected'), {
      reasonCode: 'runtime_sandbox_runner_rejected', targetProcessSpawnState: 'not_started' as const,
      targetProcessFinalStateKnown: true, executionControlLifecycleRecorded: true,
    })
    const authFixture = createLauncherFixture({ canonicalWorkdir, launchError: authenticated })
    const authLauncher = await authFixture.factory.create({ command, sandboxPolicy: readOnlyPolicy(canonicalWorkdir), capabilityId: CAPABILITY_ID })
    await expect(authLauncher.launch(command)).rejects.toBe(authenticated)
    expect(authFixture.binding.settled).toHaveBeenCalledWith(expect.objectContaining({ targetProcessSpawnState: 'not_started', finalStateKnown: true, reasonCode: 'runtime_sandbox_runner_rejected' }))
    expect(authFixture.binding.orphanedUnconfirmed).not.toHaveBeenCalled()

    const bare = Object.assign(new Error('runtime_sandbox_runner_rejected'), { targetProcessSpawnState: 'not_started' as const })
    const bareFixture = createLauncherFixture({ canonicalWorkdir, launchError: bare })
    const bareLauncher = await bareFixture.factory.create({ command, sandboxPolicy: readOnlyPolicy(canonicalWorkdir), capabilityId: CAPABILITY_ID })
    await expect(bareLauncher.launch(command)).rejects.toBe(bare)
    expect(bareFixture.binding.commitHostDirectResult).toHaveBeenCalledWith(expect.objectContaining({ targetProcessSpawnState: 'unknown', finalStateKnown: false }))

    const missingEvidenceFixture = createLauncherFixture({
      canonicalWorkdir,
      launchJob: async (input) => ({
        commandId: input.commandId, executionId: input.executionId, stdout: new PassThrough(), stderr: new PassThrough(),
        completion: Promise.resolve(Object.freeze({ exitCode: null, signal: null, targetProcessSpawnState: 'not_started' as const, reasonCode: 'runtime_sandbox_runner_rejected' })),
        terminalSession: DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION, targetProcessSpawnState: 'unknown' as const,
        writeStdin: vi.fn(async () => undefined), closeStdin: vi.fn(async () => undefined), resizeTerminal: vi.fn(async () => undefined),
        handoff: vi.fn(async () => 0), terminate: vi.fn(async () => undefined), extendBackgroundLease: vi.fn(async () => 0),
      }),
    })
    const missingLauncher = await missingEvidenceFixture.factory.create({ command, sandboxPolicy: readOnlyPolicy(canonicalWorkdir), capabilityId: CAPABILITY_ID })
    await expect(missingLauncher.launch(command)).rejects.toMatchObject({
      code: 'provider_neutral_windows_sandbox_evidence_missing', targetProcessSpawnState: 'unknown', targetProcessFinalStateKnown: false,
    })
    expect(missingEvidenceFixture.binding.orphanedUnconfirmed).toHaveBeenCalled()
    expect(missingEvidenceFixture.binding.settled).not.toHaveBeenCalled()
  })
})
