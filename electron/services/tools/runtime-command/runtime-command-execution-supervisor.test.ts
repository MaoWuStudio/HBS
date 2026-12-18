// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  RUNTIME_COMMAND_DEFAULT_MAX_OUTPUT_PREVIEW_BYTES,
  RUNTIME_COMMAND_MAX_OUTPUT_PREVIEW_BYTES,
} from '@shared/commands/runtimeCommandLimits'
import type {
  RuntimeCommandBackgroundedReceipt,
  RuntimeCommandExecutionLeaseBinding,
} from '@shared/commands/runtimeCommandExecutionIdentity'
import type {
  RuntimeCommandExecutionControlRecord,
  RuntimeCommandExecutionControlStore,
} from '../../sandbox/native/runtime-command-execution-control-store'
import type {
  RuntimeCommandBrokerAttachment,
  RuntimeCommandBrokerClient,
  RuntimeCommandBrokerSpawnObservedEvent,
} from './runtime-command-broker-client'
import type { RuntimeCommandSandboxEvidence } from './runtime-command-broker-protocol'
import { createRuntimeCommandExecutionSupervisor } from './runtime-command-execution-supervisor'
import {
  normalizeRuntimeCommandPreviewBudget,
  projectRuntimeCommandOutputPreview,
  RuntimeCommandUtf8PreviewBuffer,
  runtimeCommandUtf8ByteLength,
} from './runtime-command-output-preview'
import { DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION } from './runtime-command-terminal-session'
import { installToolsRuntimeLocaleGuardPort } from './runtime-locale-guard-port'
import {
  createSandboxCommandSupervisor,
  type SandboxCommandTerminal,
} from './sandbox-command-supervisor'

const COMMAND_ID = 'runtime-command-supervisor-test'
const EXECUTION_ID = 'runtime-execution-00000000-0000-4000-8000-000000000001'
const LEASE_TOKEN = Buffer.alloc(32, 7).toString('base64')
const LEASE_TOKEN_HASH = createHash('sha256')
  .update(Buffer.from(LEASE_TOKEN, 'base64'))
  .digest('hex')

function leaseBinding(): RuntimeCommandExecutionLeaseBinding {
  return {
    executionId: EXECUTION_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    leaseEpoch: 1,
    brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'b'.repeat(64)}`,
    takeLeaseToken: vi.fn(() => LEASE_TOKEN),
    toJSON: vi.fn(() => ({
      executionId: EXECUTION_ID,
      leaseTokenHash: LEASE_TOKEN_HASH,
      leaseEpoch: 1,
      brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'b'.repeat(64)}`,
    })),
  } as unknown as RuntimeCommandExecutionLeaseBinding
}

function attachment(
  events: EventEmitter,
  terminalFact?: RuntimeCommandBrokerAttachment['terminalFact'],
): RuntimeCommandBrokerAttachment {
  return {
    commandId: COMMAND_ID,
    executionId: EXECUTION_ID,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: terminalFact ? terminalFact.controlVersion : 1,
    brokerEventSequence: terminalFact ? terminalFact.brokerEventSequence : 1,
    leaseEpoch: 1,
    ownershipState: terminalFact ? terminalFact.ownershipState : 'foreground_owned',
    brokerObservation: terminalFact ? terminalFact.observation : 'not_started',
    observation: terminalFact ? 'terminated_confirmed' : 'alive',
    targetProcessSpawnState: terminalFact ? terminalFact.targetProcessSpawnState : 'not_started',
    terminalFact,
    terminalSession: DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
    on(event, listener) {
      events.on(event, listener)
      return () => events.off(event, listener)
    },
    handoff: vi.fn(async () => { throw new Error('unused') }),
    status: vi.fn(async () => { throw new Error('unused') }),
    writeStdin: vi.fn(async () => { throw new Error('unused') }),
    closeStdin: vi.fn(async () => undefined),
    resizeTerminal: vi.fn(async () => undefined),
    extendBackgroundLease: vi.fn(async () => { throw new Error('unused') }),
    terminate: vi.fn(async () => { throw new Error('unused') }),
    shutdownOwner: vi.fn(),
  }
}

function controlStore() {
  let control: RuntimeCommandExecutionControlRecord = {
    commandId: COMMAND_ID,
    executionId: EXECUTION_ID,
    version: 1,
    state: 'reserved',
    leaseTokenSha256: LEASE_TOKEN_HASH,
    encryptedLeaseCredential: Buffer.from('credential').toString('base64'),
    leaseEpoch: 1,
    brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'b'.repeat(64)}`,
    targetProcessSpawnState: 'not_started',
    finalStateKnown: false,
    createdAt: '2026-08-08T00:00:00.000Z',
    updatedAt: '2026-08-08T00:00:00.000Z',
    lastEventId: `runtime-execution:${EXECUTION_ID}:event:1`,
  }
  const append = vi.fn<RuntimeCommandExecutionControlStore['append']>((input) => {
    const nextState = input.eventType === 'target_spawn_observed'
      ? 'foreground_owned'
      : input.eventType === 'background_handoff_requested'
        ? 'handoff_pending'
        : input.eventType === 'background_handoff_committed'
          ? 'background_owned'
        : input.eventType === 'termination_requested'
          ? 'termination_requested'
          : input.eventType === 'settled'
            ? 'settled'
            : input.eventType === 'marked_unknown'
              ? 'unknown'
              : control.state
    control = {
      ...control,
      version: input.expectedVersion + 1,
      state: nextState,
      targetProcessSpawnState: input.payload.targetProcessSpawnState ?? control.targetProcessSpawnState,
      finalStateKnown: input.payload.finalStateKnown ?? control.finalStateKnown,
      backgroundedReceipt: input.payload.backgroundCommitReceipt ?? control.backgroundedReceipt,
      leaseEpoch: input.payload.leaseEpoch ?? control.leaseEpoch,
      leaseExpiresAt: input.payload.leaseExpiresAt ?? control.leaseExpiresAt,
      updatedAt: input.observedAt,
      lastEventId: `runtime-execution:${EXECUTION_ID}:event:${input.expectedVersion + 1}`,
    }
    return {
      control,
      journal: {
        eventId: control.lastEventId,
        commandId: COMMAND_ID,
        executionId: EXECUTION_ID,
        sequence: control.version,
        eventType: input.eventType,
        payloadJson: JSON.stringify(input.payload),
        payloadSha256: 'c'.repeat(64),
        observedAt: input.observedAt,
      },
      exactRetry: false,
    }
  })
  const store: RuntimeCommandExecutionControlStore = {
    ensureSchema: vi.fn(),
    getByCommandId: vi.fn(() => control),
    getByExecutionId: vi.fn(() => control),
    listRecoveryCommandIds: vi.fn((_limit, after) => after === undefined ? [control.commandId] : []),
    listJournal: vi.fn(() => []),
    append,
  }
  return { store, append }
}

function startInput() {
  return {
    commandId: COMMAND_ID,
    executionControl: leaseBinding(),
    executablePath: String.raw`C:\runtime\hbs-runtime-command-broker.exe`,
    targetExecutablePath: String.raw`C:\Windows\System32\cmd.exe`,
    argv: ['/d', '/s', '/c', 'echo supervisor'],
    cwd: process.cwd(),
    env: {},
    executionTimeoutMs: 5_000,
    deadlineAtMs: Date.now() + 60_000,
    maxOutputBytes: 64 * 1_024,
  }
}

describe('runtime command execution supervisor deadline authority', () => {
  it('rejects an expired authorization before consuming its lease or calling broker client', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      const client: RuntimeCommandBrokerClient = {
        start: vi.fn(async () => { throw new Error('broker must not be reached') }),
        reconnect: vi.fn(async () => { throw new Error('unused') }),
        shutdownOwner: vi.fn(),
      }
      const input = {
        ...startInput(),
        authorizationExpiresAtMs: 1_000,
        authorizationExpiresAtUptimeMs: 4_000,
      }
      const takeLeaseToken = input.executionControl.takeLeaseToken as ReturnType<typeof vi.fn>
      const supervisor = createRuntimeCommandExecutionSupervisor({ client, uptimeNow: () => 1_000 })

      const result = await supervisor.start(input)
      expect(result).toMatchObject({
        ok: false,
        targetProcessSpawnState: 'not_started',
      })
      expect(takeLeaseToken).not.toHaveBeenCalled()
      expect(client.start).not.toHaveBeenCalled()
    } finally {
      now.mockRestore()
    }
  })

  it('passes a valid optional authorization deadline unchanged to broker client', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      const events = new EventEmitter()
      const client: RuntimeCommandBrokerClient = {
        start: vi.fn(async () => attachment(events)),
        reconnect: vi.fn(async () => { throw new Error('unused') }),
        shutdownOwner: vi.fn(),
      }
      const supervisor = createRuntimeCommandExecutionSupervisor({ client, uptimeNow: () => 1_000 })
      const input = {
        ...startInput(),
        authorizationExpiresAtMs: 4_000,
        authorizationExpiresAtUptimeMs: 4_000,
      }

      const result = await supervisor.start(input)
      expect(result.ok).toBe(true)
      expect(client.start).toHaveBeenCalledWith(expect.objectContaining({
        authorizationExpiresAtMs: 4_000,
        authorizationExpiresAtUptimeMs: 4_000,
      }))
    } finally {
      now.mockRestore()
    }
  })

  it('rejects a missing deadline half or uptime expiry before consuming its lease', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      const client: RuntimeCommandBrokerClient = {
        start: vi.fn(async () => { throw new Error('broker must not be reached') }),
        reconnect: vi.fn(async () => { throw new Error('unused') }),
        shutdownOwner: vi.fn(),
      }
      const supervisor = createRuntimeCommandExecutionSupervisor({ client, uptimeNow: () => 1_000 })

      for (const deadline of [
        { authorizationExpiresAtMs: 4_000 },
        { authorizationExpiresAtMs: 4_000, authorizationExpiresAtUptimeMs: 1_000 },
      ]) {
        const input = { ...startInput(), ...deadline }
        const takeLeaseToken = input.executionControl.takeLeaseToken as ReturnType<typeof vi.fn>
        await expect(supervisor.start(input)).resolves.toMatchObject({
          ok: false,
          targetProcessSpawnState: 'not_started',
        })
        expect(takeLeaseToken).not.toHaveBeenCalled()
      }
      expect(client.start).not.toHaveBeenCalled()
    } finally {
      now.mockRestore()
    }
  })

  it('projects late sandbox evidence and replays the latest target_started fact', async () => {
    const events = new EventEmitter()
    const brokerAttachment = attachment(events)
    let liveEvidence: RuntimeCommandBrokerAttachment['sandboxEvidence']
    Object.defineProperty(brokerAttachment, 'sandboxEvidence', {
      configurable: true,
      get: () => liveEvidence,
    })
    const client: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => brokerAttachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const supervisor = createRuntimeCommandExecutionSupervisor({ client })
    const result = await supervisor.start(startInput())
    expect(result.ok).toBe(true)
    expect(client.start).toHaveBeenCalledWith(expect.not.objectContaining({
      authorizationExpiresAtMs: expect.anything(),
      authorizationExpiresAtUptimeMs: expect.anything(),
    }))
    if (!result.ok) throw new Error(result.reasonCode)
    expect(result.attachment.sandboxEvidence).toBeUndefined()

    liveEvidence = {
      type: 'explicit_host_full_access',
      schemaVersion: 2,
      policySha256: 'd'.repeat(64),
      filesystemEnforcement: 'not_enforced',
      networkEnforcement: 'not_enforced',
      processTreeEnforcement: 'atomic_job_assignment',
      jobLimitFlags: 0x2000,
      atomicJobMembershipReverified: true,
      terminalSession: DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
    }
    const spawnObservation = {
      type: 'target_started',
      schemaVersion: 1,
      commandId: COMMAND_ID,
      executionId: EXECUTION_ID,
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      leaseEpoch: 1,
      deadlineAtMs: 20_000,
      foregroundDeadlineAtMs: 10_000,
      hardSafetyDeadlineAtMs: 20_000,
      sandboxEvidence: liveEvidence,
    } satisfies RuntimeCommandBrokerSpawnObservedEvent
    events.emit('spawn_observed', spawnObservation)

    expect(result.attachment.sandboxEvidence).toEqual(liveEvidence)
    const lateSpawnObserver = vi.fn()
    result.attachment.on('spawn_observed', lateSpawnObserver)
    await Promise.resolve()
    expect(lateSpawnObserver).toHaveBeenCalledOnce()
    expect(lateSpawnObserver).toHaveBeenCalledWith(spawnObservation)
  })

  it('records the armed target_started deadline instead of the startup deadline', async () => {
    const events = new EventEmitter()
    const brokerAttachment = attachment(events)
    const client: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => brokerAttachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const { store, append } = controlStore()
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore: store })
    const input = startInput()
    const result = await supervisor.start(input)
    expect(result.ok).toBe(true)
    expect(client.start).toHaveBeenCalledWith(expect.objectContaining({
      foregroundTimeoutMs: 5_000,
      backgroundLeaseMs: 5_000,
      hardSafetyTimeoutMs: 5_000,
      deadlineAtMs: input.deadlineAtMs,
    }))

    const armedDeadlineAtMs = input.deadlineAtMs + 5_000
    events.emit('spawn_observed', {
      type: 'target_started',
      schemaVersion: 1,
      commandId: COMMAND_ID,
      executionId: EXECUTION_ID,
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      leaseEpoch: 1,
      deadlineAtMs: armedDeadlineAtMs,
      foregroundDeadlineAtMs: armedDeadlineAtMs,
      hardSafetyDeadlineAtMs: armedDeadlineAtMs,
    } satisfies RuntimeCommandBrokerSpawnObservedEvent)

    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'target_spawn_observed',
      payload: {
        targetProcessSpawnState: 'started',
        leaseExpiresAt: new Date(armedDeadlineAtMs).toISOString(),
      },
    }))
  })

  it('does not manufacture an armed deadline from a receipt-only terminal', async () => {
    const events = new EventEmitter()
    const brokerAttachment = attachment(events, {
      schemaVersion: 1,
      executionId: EXECUTION_ID,
      commandId: COMMAND_ID,
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 3,
      brokerEventSequence: 3,
      leaseEpoch: 1,
      ownershipState: 'settled',
      observation: 'terminal_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
      outputBytes: 0,
      outputTruncated: false,
      observedAtMs: Date.now(),
    })
    const client: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => brokerAttachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const { store, append } = controlStore()
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore: store })

    await expect(supervisor.start(startInput())).resolves.toMatchObject({
      ok: false,
      status: 'unavailable',
      cause: 'broker_client_failed',
      targetProcessSpawnState: 'unknown',
    })
    expect(append).not.toHaveBeenCalled()
    expect(brokerAttachment.shutdownOwner).toHaveBeenCalledOnce()
  })

  it('reconciles a natural terminal racing the durable termination intent', async () => {
    const events = new EventEmitter()
    const brokerAttachment = attachment(events)
    const client: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => brokerAttachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const { store, append } = controlStore()
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore: store })
    const result = await supervisor.start(startInput())
    if (!result.ok) throw new Error('Expected attached execution')
    emitTargetStarted(events)

    await expect(result.attachment.terminate({
      reasonCode: 'host_shutdown',
      force: false,
    })).rejects.toThrow('unused')
    emitTerminalAtCompetingVersion(events)

    expect(append.mock.calls.map(([input]) => input.eventType)).toEqual([
      'target_spawn_observed',
      'termination_requested',
      'settled',
    ])
    expect(append.mock.calls[2]![0]).toMatchObject({
      expectedVersion: 3,
      eventType: 'settled',
      payload: {
        targetProcessSpawnState: 'started',
        finalStateKnown: true,
        nativeControlVersion: 3,
        reasonCode: 'runtime_command_completed',
        exitCode: 0,
        signal: null,
      },
    })
  })

  it('reconciles a natural terminal racing the durable background handoff intent', async () => {
    const events = new EventEmitter()
    const brokerAttachment = attachment(events)
    const client: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => brokerAttachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const { store, append } = controlStore()
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore: store })
    const result = await supervisor.start(startInput())
    if (!result.ok) throw new Error('Expected attached execution')
    emitTargetStarted(events)
    const receipt: RuntimeCommandBackgroundedReceipt = Object.freeze({
      commandId: COMMAND_ID,
      eventId: `runtime-command:${COMMAND_ID}:event:3`,
      sequence: 3,
      aggregateVersion: 3,
      payloadSha256: 'c'.repeat(64),
    })

    await expect(result.attachment.handoff(receipt)).rejects.toThrow('unused')
    emitTerminalAtCompetingVersion(events)

    expect(append.mock.calls.map(([input]) => input.eventType)).toEqual([
      'target_spawn_observed',
      'background_handoff_requested',
      'settled',
    ])
    expect(append.mock.calls[2]![0]).toMatchObject({
      expectedVersion: 3,
      eventType: 'settled',
    })
  })

  it('persists the authenticated background lease deadline on handoff commit', async () => {
    const events = new EventEmitter()
    const backgroundLeaseDeadlineAtMs = 30_000
    const brokerAttachment: RuntimeCommandBrokerAttachment = {
      ...attachment(events),
      handoff: vi.fn(async () => ({
        type: 'control_accepted',
        schemaVersion: 1,
        commandId: COMMAND_ID,
        executionId: EXECUTION_ID,
        leaseTokenHash: LEASE_TOKEN_HASH,
        controlVersion: 4,
        brokerEventSequence: 4,
        ownershipState: 'background_owned',
        state: 'background_owned',
        observation: 'handoff_committed',
        leaseEpoch: 2,
        requestType: 'handoff_commit',
        deadlineAtMs: backgroundLeaseDeadlineAtMs,
        foregroundDeadlineAtMs: 10_000,
        hardSafetyDeadlineAtMs: 60_000,
        backgroundLeaseDeadlineAtMs,
      } as never)),
    }
    const client: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => brokerAttachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const { store, append } = controlStore()
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore: store })
    const result = await supervisor.start(startInput())
    if (!result.ok) throw new Error('Expected attached execution')
    emitTargetStarted(events)
    const receipt: RuntimeCommandBackgroundedReceipt = Object.freeze({
      commandId: COMMAND_ID,
      eventId: `runtime-command:${COMMAND_ID}:event:3`,
      sequence: 3,
      aggregateVersion: 3,
      payloadSha256: 'c'.repeat(64),
    })

    await expect(result.attachment.handoff(receipt)).resolves.toMatchObject({
      backgroundLeaseDeadlineAtMs,
    })
    expect(append.mock.calls[2]![0]).toMatchObject({
      expectedVersion: 3,
      eventType: 'background_handoff_committed',
      payload: {
        backgroundCommitReceipt: receipt,
        targetProcessSpawnState: 'started',
        leaseEpoch: 2,
        leaseExpiresAt: new Date(backgroundLeaseDeadlineAtMs).toISOString(),
      },
    })
  })

  it('commits handoff before recording a terminal delivered in the same receive turn', async () => {
    const events = new EventEmitter()
    const receipt: RuntimeCommandBackgroundedReceipt = Object.freeze({
      commandId: COMMAND_ID,
      eventId: `runtime-command:${COMMAND_ID}:event:3`,
      sequence: 3,
      aggregateVersion: 3,
      payloadSha256: 'c'.repeat(64),
    })
    const backgroundLeaseDeadlineAtMs = 30_000
    const committed = {
      type: 'control_accepted',
      schemaVersion: 1,
      commandId: COMMAND_ID,
      executionId: EXECUTION_ID,
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 4,
      brokerEventSequence: 4,
      ownershipState: 'background_owned',
      state: 'background_owned',
      observation: 'handoff_committed',
      leaseEpoch: 2,
      requestType: 'handoff_commit',
      deadlineAtMs: backgroundLeaseDeadlineAtMs,
      foregroundDeadlineAtMs: 10_000,
      hardSafetyDeadlineAtMs: 60_000,
      backgroundLeaseDeadlineAtMs,
    } as const
    const brokerAttachment: RuntimeCommandBrokerAttachment = {
      ...attachment(events),
      handoff: vi.fn(async () => {
        events.emit('terminal', {
          schemaVersion: 1,
          type: 'terminal',
          executionId: EXECUTION_ID,
          commandId: COMMAND_ID,
          leaseTokenHash: LEASE_TOKEN_HASH,
          controlVersion: 5,
          brokerEventSequence: 5,
          leaseEpoch: 2,
          ownershipState: 'settled',
          observation: 'terminal_observed',
          targetProcessSpawnState: 'started',
          finalStateKnown: true,
          reasonCode: 'runtime_command_completed',
          exitCode: 0,
          signal: null,
          outputBytes: 0,
          outputTruncated: false,
          observedAtMs: Date.now(),
        })
        return committed as never
      }),
    }
    const client: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => brokerAttachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const { store, append } = controlStore()
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore: store })
    const result = await supervisor.start(startInput())
    if (!result.ok) throw new Error('Expected attached execution')
    const terminal = vi.fn()
    result.attachment.on('terminal', terminal)
    emitTargetStarted(events)

    await expect(result.attachment.handoff(receipt)).resolves.toEqual(committed)

    expect(append.mock.calls.map(([input]) => input.eventType)).toEqual([
      'target_spawn_observed',
      'background_handoff_requested',
      'background_handoff_committed',
      'settled',
    ])
    expect(append.mock.calls[3]![0]).toMatchObject({
      expectedVersion: 4,
      eventType: 'settled',
      payload: { reasonCode: 'runtime_command_completed' },
    })
    expect(terminal).toHaveBeenCalledOnce()
  })

  it('serializes a concurrent handoff before termination on the same execution', async () => {
    const events = new EventEmitter()
    const receipt = backgroundReceipt()
    const committed = handoffAcceptedEnvelope()
    let resolveHandoff!: (value: unknown) => void
    const handoff = vi.fn(() => new Promise((resolve) => {
      resolveHandoff = resolve
    }))
    const terminate = vi.fn(async () => {
      emitKnownTerminal(events, { controlVersion: 6, leaseEpoch: 2 })
      return terminationAcceptedEnvelope({ controlVersion: 5, leaseEpoch: 2 }) as never
    })
    const brokerAttachment: RuntimeCommandBrokerAttachment = {
      ...attachment(events),
      handoff: handoff as unknown as RuntimeCommandBrokerAttachment['handoff'],
      terminate,
    }
    const client: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => brokerAttachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const { store, append } = controlStore()
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore: store })
    const result = await supervisor.start(startInput())
    if (!result.ok) throw new Error('Expected attached execution')
    emitTargetStarted(events)

    const handoffResult = result.attachment.handoff(receipt)
    expect(handoff).toHaveBeenCalledOnce()
    const terminationResult = result.attachment.terminate({
      reasonCode: 'host_shutdown',
      force: false,
    })
    expect(terminate).not.toHaveBeenCalled()

    resolveHandoff(committed)
    await expect(handoffResult).resolves.toEqual(committed)
    await expect(terminationResult).resolves.toMatchObject({
      requestType: 'terminate',
      controlVersion: 5,
    })

    expect(handoff.mock.invocationCallOrder[0]).toBeLessThan(
      terminate.mock.invocationCallOrder[0]!,
    )
    expect(append.mock.calls.map(([input]) => input.eventType)).toEqual([
      'target_spawn_observed',
      'background_handoff_requested',
      'background_handoff_committed',
      'termination_requested',
      'settled',
    ])
    expect(append.mock.calls[4]![0]).toMatchObject({
      expectedVersion: 5,
      eventType: 'settled',
      payload: { reasonCode: 'host_shutdown' },
    })
  })

  it('serializes a concurrent lease extension before termination on the same execution', async () => {
    const events = new EventEmitter()
    const committed = handoffAcceptedEnvelope()
    let resolveExtension!: (value: unknown) => void
    const extendBackgroundLease = vi.fn(() => new Promise((resolve) => {
      resolveExtension = resolve
    }))
    const terminate = vi.fn(async () => {
      emitKnownTerminal(events, { controlVersion: 7, leaseEpoch: 2 })
      return terminationAcceptedEnvelope({ controlVersion: 6, leaseEpoch: 2 }) as never
    })
    const brokerAttachment: RuntimeCommandBrokerAttachment = {
      ...attachment(events),
      handoff: vi.fn(async () => committed as never),
      extendBackgroundLease: extendBackgroundLease as unknown as RuntimeCommandBrokerAttachment[
        'extendBackgroundLease'
      ],
      terminate,
    }
    const client: RuntimeCommandBrokerClient = {
      start: vi.fn(async () => brokerAttachment),
      reconnect: vi.fn(async () => { throw new Error('unused') }),
      shutdownOwner: vi.fn(),
    }
    const { store, append } = controlStore()
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore: store })
    const result = await supervisor.start(startInput())
    if (!result.ok) throw new Error('Expected attached execution')
    emitTargetStarted(events)
    await result.attachment.handoff(backgroundReceipt())

    const extendedDeadlineAtMs = 40_000
    const extensionResult = result.attachment.extendBackgroundLease(extendedDeadlineAtMs)
    expect(extendBackgroundLease).toHaveBeenCalledOnce()
    const terminationResult = result.attachment.terminate({
      reasonCode: 'host_shutdown',
      force: false,
    })
    expect(terminate).not.toHaveBeenCalled()

    resolveExtension({
      type: 'control_accepted',
      schemaVersion: 1,
      commandId: COMMAND_ID,
      executionId: EXECUTION_ID,
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 5,
      brokerEventSequence: 5,
      ownershipState: 'background_owned',
      state: 'background_owned',
      observation: 'lease_extended',
      leaseEpoch: 2,
      requestType: 'extend_lease',
      deadlineAtMs: extendedDeadlineAtMs,
      foregroundDeadlineAtMs: 10_000,
      hardSafetyDeadlineAtMs: 60_000,
      backgroundLeaseDeadlineAtMs: extendedDeadlineAtMs,
    })
    await expect(extensionResult).resolves.toMatchObject({
      requestType: 'extend_lease',
      controlVersion: 5,
    })
    await expect(terminationResult).resolves.toMatchObject({
      requestType: 'terminate',
      controlVersion: 6,
    })

    expect(extendBackgroundLease.mock.invocationCallOrder[0]).toBeLessThan(
      terminate.mock.invocationCallOrder[0]!,
    )
    expect(append.mock.calls.map(([input]) => input.eventType)).toEqual([
      'target_spawn_observed',
      'background_handoff_requested',
      'background_handoff_committed',
      'lease_extended',
      'termination_requested',
      'settled',
    ])
    expect(append.mock.calls[5]![0]).toMatchObject({
      expectedVersion: 6,
      eventType: 'settled',
    })
  })
})

function emitTargetStarted(events: EventEmitter): void {
  events.emit('spawn_observed', {
    type: 'target_started',
    schemaVersion: 1,
    commandId: COMMAND_ID,
    executionId: EXECUTION_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: 2,
    brokerEventSequence: 2,
    ownershipState: 'foreground_owned',
    state: 'foreground_owned',
    observation: 'target_spawn_observed',
    targetProcessSpawnState: 'started',
    finalStateKnown: false,
    leaseEpoch: 1,
    deadlineAtMs: 60_000,
    foregroundDeadlineAtMs: 10_000,
    hardSafetyDeadlineAtMs: 60_000,
  } satisfies RuntimeCommandBrokerSpawnObservedEvent)
}

function emitTerminalAtCompetingVersion(events: EventEmitter): void {
  events.emit('terminal', {
    schemaVersion: 1,
    type: 'terminal',
    executionId: EXECUTION_ID,
    commandId: COMMAND_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: 3,
    brokerEventSequence: 3,
    leaseEpoch: 1,
    ownershipState: 'settled',
    observation: 'terminal_observed',
    targetProcessSpawnState: 'started',
    finalStateKnown: true,
    reasonCode: 'runtime_command_completed',
    exitCode: 0,
    signal: null,
    outputBytes: 0,
    outputTruncated: false,
    observedAtMs: Date.now(),
  })
}

function backgroundReceipt(): RuntimeCommandBackgroundedReceipt {
  return Object.freeze({
    commandId: COMMAND_ID,
    eventId: `runtime-command:${COMMAND_ID}:event:3`,
    sequence: 3,
    aggregateVersion: 3,
    payloadSha256: 'c'.repeat(64),
  })
}

function handoffAcceptedEnvelope() {
  return Object.freeze({
    type: 'control_accepted' as const,
    schemaVersion: 1 as const,
    commandId: COMMAND_ID,
    executionId: EXECUTION_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: 4,
    brokerEventSequence: 4,
    ownershipState: 'background_owned' as const,
    state: 'background_owned' as const,
    observation: 'handoff_committed' as const,
    leaseEpoch: 2,
    requestType: 'handoff_commit' as const,
    deadlineAtMs: 30_000,
    foregroundDeadlineAtMs: 10_000,
    hardSafetyDeadlineAtMs: 60_000,
    backgroundLeaseDeadlineAtMs: 30_000,
  })
}

function terminationAcceptedEnvelope(input: {
  controlVersion: number
  leaseEpoch: number
}) {
  return Object.freeze({
    type: 'control_accepted' as const,
    schemaVersion: 1 as const,
    commandId: COMMAND_ID,
    executionId: EXECUTION_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: input.controlVersion,
    brokerEventSequence: input.controlVersion,
    ownershipState: 'termination_requested' as const,
    state: 'termination_requested' as const,
    observation: 'termination_requested' as const,
    leaseEpoch: input.leaseEpoch,
    requestType: 'terminate' as const,
    deadlineAtMs: 60_000,
    foregroundDeadlineAtMs: 10_000,
    hardSafetyDeadlineAtMs: 60_000,
    backgroundLeaseDeadlineAtMs: 30_000,
  })
}

function emitKnownTerminal(
  events: EventEmitter,
  input: { controlVersion: number; leaseEpoch: number },
): void {
  events.emit('terminal', {
    schemaVersion: 1,
    type: 'terminal',
    executionId: EXECUTION_ID,
    commandId: COMMAND_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: input.controlVersion,
    brokerEventSequence: input.controlVersion,
    leaseEpoch: input.leaseEpoch,
    ownershipState: 'settled',
    observation: 'terminal_observed',
    targetProcessSpawnState: 'started',
    finalStateKnown: true,
    reasonCode: 'host_shutdown',
    exitCode: 0,
    signal: null,
    outputBytes: 0,
    outputTruncated: false,
    observedAtMs: Date.now(),
  })
}

describe('sandbox command supervisor output projection', () => {
  const supervisorSandboxEvidence: RuntimeCommandSandboxEvidence = Object.freeze({
    type: 'codex_native_windows_elevated',
    schemaVersion: 2,
    policySha256: `sha256:${'a'.repeat(64)}`,
    networkAccess: 'restricted',
    filesystemEnforcement: 'acl_and_write_restricted_token',
    networkEnforcement: 'windows_firewall_offline_account',
    processTreeEnforcement: 'atomic_job_assignment',
    setupDeepReadinessVerified: true,
    runtimeAclPolicyApplied: true,
    nullDeviceAclApplied: true,
    setupWasLaunched: false,
    runnerProcessId: 101,
    targetProcessId: 202,
    runnerAccountSid: 'S-1-5-21-1000',
    restrictedTokenFlags: 0x0d,
    restrictingSidsSha256: `sha256:${'b'.repeat(64)}`,
    privateDesktopUsed: true,
    privateDesktopName: `HBSSandboxDesktop-${'c'.repeat(32)}`,
    jobLimitFlags: 0x2800,
    pipeClientPidVerified: true,
    targetTokenReverified: true,
    atomicJobMembershipReverified: true,
    jobAllowsBreakaway: true,
  })
  const supervisorReceipt: RuntimeCommandBackgroundedReceipt = Object.freeze({
    commandId: 'runtime-command-supervisor-test',
    eventId: 'runtime-command:runtime-command-supervisor-test:event:1',
    sequence: 1,
    aggregateVersion: 1,
    payloadSha256: 'd'.repeat(64),
  })

  function installUtf8LocaleGuardPort() {
    installToolsRuntimeLocaleGuardPort({
      createRuntimeProcessLocaleGuard: () => ({
        env: {},
        snapshot: { schemaVersion: 1, platform: 'win32', shellKind: 'unknown', preferredEncoding: 'utf-8', fallbackEncodings: [], utf8ShimApplied: false, envOverrides: {} },
      }),
      createRuntimeOutputDecoder: (_guard, options = {}) => {
        const primaryEncoding = options.primaryEncoding ?? 'utf-8'
        const decoder = new TextDecoder(primaryEncoding)
        return {
          decode: (chunk: Uint8Array) => decoder.decode(chunk, { stream: true }),
          flush: () => decoder.decode(),
          summary: () => ({ primaryEncoding, currentEncoding: primaryEncoding, fallbackDecodeCount: 0, replacementCount: 0, corruptionDetected: false }),
        }
      },
      mergeRuntimeOutputDecodingSummaries: (stdout) => stdout,
    })
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([false, true])('backpressures output and drains final chunks after settlement (cancelled: %s)', async (cancelled) => {
    installUtf8LocaleGuardPort()
    const stdout = new PassThrough(), stderr = new PassThrough()
    let finish!: (terminal: SandboxCommandTerminal) => void
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const chunks: string[] = []
    const supervisor = createSandboxCommandSupervisor({
      launcher: {
        launch: async () => ({
          stdout, stderr, completion: new Promise((resolve) => { finish = resolve }),
          killTree: vi.fn(async () => { finish({ exitCode: null, signal: 'aborted' }) }),
        }),
      },
    })
    const execution = await supervisor.start({ command: 'stream' }, {
      onOutput: async (event) => {
        chunks.push(event.bytes.toString())
        if (chunks.length === 1) await gate
      },
    })
    stdout.write('first')
    stderr.end('last')
    if (cancelled) await execution.cancel('aborted')
    else finish({ exitCode: 0 })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(stdout.isPaused()).toBe(true)
    expect(stderr.isPaused()).toBe(true)
    expect(chunks).toEqual(['first'])
    const settled = vi.fn()
    void execution.completion.then(settled)
    expect(settled).not.toHaveBeenCalled()
    release()
    expect(await execution.completion).toMatchObject({ status: cancelled ? 'killed' : 'completed', combinedOutput: 'firstlast' })
    expect(chunks).toEqual(['first', 'last'])
  })

  it('stops all process controls as soon as the owner sees exit, even before its pipes close', async () => {
    installUtf8LocaleGuardPort()
    const mutate = vi.fn(async () => undefined)
    const prepare = vi.fn(async () => supervisorReceipt)
    let terminalObserved = false
    let finish!: (terminal: SandboxCommandTerminal) => void
    const controller = new AbortController()
    const supervisor = createSandboxCommandSupervisor({
      launcher: {
        launch: async () => ({
          get terminalObserved() { return terminalObserved },
          completion: new Promise((resolve) => { finish = resolve }),
          timeoutAuthority: 'backend', prepareBackgroundHandoffReceipt: prepare,
          killTree: mutate, handoff: mutate, extendTimeout: mutate, renewBackgroundLease: mutate,
          writeStdin: mutate, closeStdin: mutate, resizeTerminal: mutate,
        }),
      },
    })
    const execution = await supervisor.start({ command: 'short' }, { signal: controller.signal })
    terminalObserved = true
    controller.abort()
    expect(execution.status()).toBe('draining')
    await execution.cancel()
    for (const control of [
      () => execution.prepareBackgroundHandoffReceipt(), () => execution.handoff(supervisorReceipt),
      () => execution.extendTimeout(), () => execution.renewBackgroundLease(),
      () => execution.writeStdin('input'), () => execution.closeStdin(),
      () => execution.resizeTerminal({ columns: 80, rows: 24 }),
    ]) await expect(control()).rejects.toThrow('sandbox_command_not_running')
    expect(prepare).not.toHaveBeenCalled()
    expect(mutate).not.toHaveBeenCalled()
    finish({ exitCode: 7 })
    expect(await execution.completion).toMatchObject({ status: 'completed', exitCode: 7 })
  })

  it('preserves native Job identity, coalesces handoff, memoizes handoff failure, and defers timers to task_manager', async () => {
    installUtf8LocaleGuardPort()
    let resolveCompletion!: (terminal: Readonly<SandboxCommandTerminal>) => void
    const prepareBackgroundHandoffReceipt = vi.fn(async () => supervisorReceipt)
    const handoff = vi.fn(async () => undefined)
    const renewBackgroundLease = vi.fn(async () => undefined)
    const supervisor = createSandboxCommandSupervisor({
      launcher: {
        launch: vi.fn(async () => ({
          commandId: supervisorReceipt.commandId, executionId: 'runtime-execution-supervisor-test',
          stdout: null, stderr: null, completion: new Promise<Readonly<SandboxCommandTerminal>>((resolve) => { resolveCompletion = resolve }),
          sandboxEvidence: supervisorSandboxEvidence, prepareBackgroundHandoffReceipt, handoff, renewBackgroundLease, killTree: vi.fn(async () => undefined),
        })),
      },
    })

    const execution = await supervisor.start({ command: 'test-handoff', timeout: 1_000 })
    expect(execution.commandId).toBe(supervisorReceipt.commandId)
    expect(execution.executionId).toBe('runtime-execution-supervisor-test')
    await expect(Promise.all([execution.prepareBackgroundHandoffReceipt(), execution.prepareBackgroundHandoffReceipt()])).resolves.toEqual([supervisorReceipt, supervisorReceipt])
    expect(prepareBackgroundHandoffReceipt).toHaveBeenCalledOnce()
    await expect(Promise.all([execution.handoff(supervisorReceipt), execution.handoff(supervisorReceipt)])).resolves.toEqual([undefined, undefined])
    expect(handoff).toHaveBeenCalledOnce()
    await execution.renewBackgroundLease()
    await execution.renewBackgroundLease()
    expect(renewBackgroundLease).toHaveBeenCalledTimes(2)
    resolveCompletion({ exitCode: 0 })
    await expect(execution.completion).resolves.toMatchObject({ status: 'completed' })
    await expect(execution.handoff(supervisorReceipt)).rejects.toThrow('sandbox_command_not_running')

    let resolveFailed!: (terminal: Readonly<SandboxCommandTerminal>) => void
    const failure = new Error('runtime_command_broker_handoff_rejected')
    const failHandoff = vi.fn(async () => { throw failure })
    const failSupervisor = createSandboxCommandSupervisor({
      launcher: {
        launch: vi.fn(async () => ({
          commandId: supervisorReceipt.commandId, executionId: 'runtime-execution-supervisor-test',
          stdout: null, stderr: null, completion: new Promise<Readonly<SandboxCommandTerminal>>((resolve) => { resolveFailed = resolve }),
          handoff: failHandoff, killTree: vi.fn(async () => undefined),
        })),
      },
    })
    const failedExec = await failSupervisor.start({ command: 'test-handoff-failure', timeout: 1_000 })
    await expect(failedExec.handoff(supervisorReceipt)).rejects.toBe(failure)
    await expect(failedExec.handoff(supervisorReceipt)).rejects.toBe(failure)
    expect(failedExec.status()).toBe('running')
    expect(failHandoff).toHaveBeenCalledOnce()
    resolveFailed({ exitCode: 0 })
    await expect(failedExec.completion).resolves.toMatchObject({ status: 'completed' })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let resolveTimed!: (terminal: Readonly<SandboxCommandTerminal>) => void
    const killTree = vi.fn(async () => undefined)
    const timedSupervisor = createSandboxCommandSupervisor({
      launcher: { launch: vi.fn(async () => ({ stdout: null, stderr: null, completion: new Promise<Readonly<SandboxCommandTerminal>>((resolve) => { resolveTimed = resolve }), killTree })) },
    })
    const timedExec = await timedSupervisor.start({ command: 'model-timeout-becomes-background', timeout: 10 }, { lifecycleAuthority: 'task_manager' })
    await vi.advanceTimersByTimeAsync(20)
    expect(timedExec.status()).toBe('running')
    expect(killTree).not.toHaveBeenCalled()
    resolveTimed({ exitCode: 0 })
    await expect(timedExec.completion).resolves.toMatchObject({ status: 'completed' })
  })

  it('sanitizes streaming terminal text, drains past 10 MiB / legacy limits, and projects unknown outcomes truthfully', async () => {
    installUtf8LocaleGuardPort()
    const stdout1 = new PassThrough()
    let finish1!: (terminal: Readonly<SandboxCommandTerminal>) => void
    const rawOutput: Buffer[] = []
    const sup1 = createSandboxCommandSupervisor({
      maxMemoryBytes: 9,
      launcher: { launch: vi.fn(async () => ({ stdout: stdout1, stderr: null, completion: new Promise<Readonly<SandboxCommandTerminal>>((resolve) => { finish1 = resolve }), sandboxEvidence: supervisorSandboxEvidence, killTree: vi.fn(async () => undefined) })) },
    })
    const exec1 = await sup1.start({ command: 'test-output', timeout: 1_000 }, { onOutput: (event) => { rawOutput.push(event.bytes) } })
    stdout1.write('prefix \u001b[')
    stdout1.end('31;1mred')
    finish1({ exitCode: 0 })
    const res1 = await exec1.completion
    expect(res1).toMatchObject({ sandboxEvidence: supervisorSandboxEvidence, stdout: 'refix red', combinedOutput: 'refix red', stdoutTruncated: true })
    expect(Buffer.concat(rawOutput).toString('utf8')).toBe('prefix \u001b[31;1mred')

    for (const [maxOutputBytes, payload] of [
      [undefined, Buffer.alloc((10 * 1024 * 1024) + 1, 0x61)],
      [4, Buffer.from('abcde')],
    ] as const) {
      const stdout = new PassThrough()
      let finish!: (terminal: Readonly<SandboxCommandTerminal>) => void
      const killTree = vi.fn(async () => undefined)
      const sup = createSandboxCommandSupervisor({
        ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
        launcher: { launch: vi.fn(async () => ({ stdout, stderr: null, completion: new Promise<Readonly<SandboxCommandTerminal>>((resolve) => { finish = resolve }), killTree })) },
      })
      const exec = await sup.start({ command: 'large-output', timeout: 30_000 })
      stdout.end(payload)
      finish({ exitCode: 0 })
      await expect(exec.completion).resolves.toMatchObject({ status: 'completed', producedOutputBytes: payload.length })
      expect(killTree).not.toHaveBeenCalled()
    }

    const stdoutU = new PassThrough(), stderrU = new PassThrough()
    let finishU!: (terminal: Readonly<SandboxCommandTerminal>) => void
    const killU = vi.fn(async () => undefined)
    const supU = createSandboxCommandSupervisor({
      launcher: { launch: vi.fn(async () => ({ stdout: stdoutU, stderr: stderrU, completion: new Promise<Readonly<SandboxCommandTerminal>>((resolve) => { finishU = resolve }), sandboxEvidence: supervisorSandboxEvidence, killTree: killU })) },
    })
    const execU = await supU.start({ command: 'unknown-outcome', timeout: 1_000 })
    stdoutU.end('partial stdout')
    stderrU.end('partial stderr')
    finishU({ targetProcessSpawnState: 'started', targetProcessFinalStateKnown: false, exitCode: null, signal: null, reasonCode: 'runtime_command_broker_owner_lost' })
    const resU = await execU.completion
    expect(execU.status()).toBe('orphaned_unconfirmed')
    expect(resU).toMatchObject({ status: 'orphaned_unconfirmed', targetProcessSpawnState: 'started', targetProcessFinalStateKnown: false, combinedOutput: 'partial stdoutpartial stderr', sandboxEvidence: supervisorSandboxEvidence })
    expect(resU).not.toHaveProperty('terminationReason')
    expect(killU).not.toHaveBeenCalled()

    let finishC!: (terminal: Readonly<SandboxCommandTerminal>) => void
    const killC = vi.fn(async () => undefined)
    const supC = createSandboxCommandSupervisor({
      launcher: { launch: vi.fn(async () => ({ stdout: null, stderr: null, completion: new Promise<Readonly<SandboxCommandTerminal>>((resolve) => { finishC = resolve }), sandboxEvidence: supervisorSandboxEvidence, killTree: killC })) },
    })
    const execC = await supC.start({ command: 'unconfirmed-timeout', timeout: 1_000 })
    await execC.cancel('timeout')
    finishC({ targetProcessSpawnState: 'unknown', targetProcessFinalStateKnown: false, exitCode: null, signal: null, reasonCode: 'runtime_command_termination_unconfirmed' })
    const resC = await execC.completion
    expect(resC).toMatchObject({ status: 'orphaned_unconfirmed', targetProcessSpawnState: 'unknown', targetProcessFinalStateKnown: false, reasonCode: 'runtime_command_termination_unconfirmed' })
    expect(resC).not.toHaveProperty('terminationReason')
    expect(killC).toHaveBeenCalledWith('timeout')
  })
})

describe('runtime command output preview', () => {
  it('strips chunked CSI/OSC sequences, preserves UTF-8 surrogate boundaries, and bounds suffix storage', () => {
    const escape = '\u001b'
    const buffer = new RuntimeCommandUtf8PreviewBuffer(128, 'prefix')
    buffer.append(`plain ${escape}[`)
    buffer.append('31;1mred')
    buffer.append(`${escape}[0m ${escape}]8;;https://example`)
    buffer.append(`.com${escape}`)
    buffer.append(`\\link${escape}]8;;\u0007 done`)
    expect(buffer.text()).toBe('plain red link done')
    expect(buffer.retainedBytes()).toBe(Buffer.byteLength('plain red link done'))

    expect(projectRuntimeCommandOutputPreview({
      maxOutputPreviewBytes: 64, stdout: '\u009b32mgreen\u001b[0m', stderr: '\u001b]0;ignored title\u0007visible',
    })).toMatchObject({ stdoutPreview: 'green', stderrPreview: 'visible', outputPreviewBytes: 12, outputPreviewTruncated: false })

    expect(runtimeCommandUtf8ByteLength('A😀B')).toBe(6)
    expect(runtimeCommandUtf8ByteLength('\ud800')).toBe(3)
    const prefix = new RuntimeCommandUtf8PreviewBuffer(5, 'prefix')
    prefix.append('A😀B')
    expect([prefix.text(), prefix.retainedBytes(), prefix.truncated()]).toEqual(['A😀', 5, true])
    const suffix = new RuntimeCommandUtf8PreviewBuffer(5, 'suffix')
    suffix.append('A😀')
    suffix.append('B')
    expect([suffix.text(), suffix.retainedBytes(), suffix.truncated()]).toEqual(['😀B', 5, true])
    const malformedSuffix = new RuntimeCommandUtf8PreviewBuffer(4, 'suffix')
    malformedSuffix.append(`${'x'.repeat(5_000)}\ud800A`)
    expect([malformedSuffix.text(), malformedSuffix.retainedBytes()]).toEqual(['\uFFFDA', 4])

    const highChunk = new RuntimeCommandUtf8PreviewBuffer(64, 'suffix')
    for (let index = 0; index < 20_000; index += 1) highChunk.append(String(index % 10))
    expect(highChunk.text()).toHaveLength(64)
    expect(highChunk.retainedChunkCount()).toBeLessThanOrEqual(2)
    expect(highChunk.retainedStorageUtf16Units()).toBeLessThanOrEqual(4_096)
  })

  it('allocates shared preview budget fairly, flows unused bytes, and normalizes out-of-range budgets', () => {
    expect(projectRuntimeCommandOutputPreview({ maxOutputPreviewBytes: 10, stdout: '1234567890', stderr: 'abcdefghij', outputTail: 'ABCDEFGHIJ' })).toEqual({
      maxOutputPreviewBytes: 10, outputPreviewBytes: 10, outputPreviewTruncated: true,
      stdoutPreview: '123', stdoutPreviewTruncated: true, stderrPreview: 'abc', stderrPreviewTruncated: true,
      outputTailPreview: 'GHIJ', outputTailPreviewTruncated: true,
    })
    expect(projectRuntimeCommandOutputPreview({ maxOutputPreviewBytes: 10, stdout: 'x', stderr: 'y', outputTail: '0123456789', stdoutSourceTruncated: true })).toMatchObject({
      outputPreviewBytes: 10, outputPreviewTruncated: true, stdoutPreview: 'x', stdoutPreviewTruncated: true, stderrPreview: 'y', outputTailPreview: '23456789', outputTailPreviewTruncated: true,
    })
    expect(normalizeRuntimeCommandPreviewBudget(Number.NaN)).toBe(RUNTIME_COMMAND_DEFAULT_MAX_OUTPUT_PREVIEW_BYTES)
    expect(normalizeRuntimeCommandPreviewBudget(0)).toBe(1)
    expect(normalizeRuntimeCommandPreviewBudget(Number.MAX_SAFE_INTEGER)).toBe(RUNTIME_COMMAND_MAX_OUTPUT_PREVIEW_BYTES)
  })
})
