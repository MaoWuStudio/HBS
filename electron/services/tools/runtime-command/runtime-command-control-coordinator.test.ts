// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createRuntimeCommandExecutionControlStore } from '../../sandbox/native/runtime-command-execution-control-store'
import {
  createRuntimeCommandFactCoordinator,
  setRuntimeCommandFactCoordinatorForTests,
  setRuntimeCommandFactSpineInitialization,
  waitForRuntimeCommandFactSpineReadiness,
  type RuntimeCommandFactCoordinator,
  type RuntimeCommandHostPrepareInput,
  type RuntimeCommandRecoverySummary,
} from './runtime-command-fact-coordinator'
import {
  createRuntimeCommandOutboxProjector,
  type RuntimeCommandLifecycleLedgerAppender,
  type RuntimeCommandOutboxProjectionStore,
} from './runtime-command-outbox-projector'
import { createRuntimeCommandFactStore } from './runtime-command-fact-store'
import { RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES } from '@shared/commands/runtimeCommandLimits'
import type { RuntimeCommandResolvedInvocationPlan } from '@shared/commands/runtimeCommandResolvedInvocation'
import type { ShellCommandLifecycleBinding } from '@shared/commands/shellCommandLifecycle'
import type { RuntimeEventDraftRecord } from '@shared/runtime/events/runtimeEventDraftIngestion'

import {
  RuntimeCommandFactError,
  type RuntimeCommandAggregate,
  type RuntimeCommandFactBinding,
  type RuntimeCommandJournalEvent,
  type RuntimeCommandOutboxBlockedDiagnostic,
  type RuntimeCommandOutboxRow,
} from '@shared/commands/runtimeCommandFactSpine'
import type {
  RuntimeCommandExecutionControlAppendInput,
  RuntimeCommandExecutionControlRecord,
  RuntimeCommandExecutionControlStore,
} from '../../sandbox/native/runtime-command-execution-control-store'
import { resolveRuntimeCommandNetworkPolicy } from '../../sandbox/command/runtime-command-network-policy'
import {
  hashRuntimeCommandExecutionValue,
  prepareProviderNeutralShellCommandFacts,
  type RuntimeCommandExecutionLimits,
} from './runtime-command-capability-facts'
import { initializeRuntimeCommandControlPlaneWithDependencies } from './runtime-command-control-plane'
import {
  createElectronRuntimeCommandExecutionCredentialProtector,
  createRuntimeCommandExecutionCredentialFactory,
  RuntimeCommandExecutionCredentialError,
  type RuntimeCommandExecutionCredentialFactory,
} from './runtime-command-execution-credential'
import type { RuntimeCommandFactStore } from './runtime-command-fact-store'
import {
  createRuntimeCommandControlCoordinator,
  type RuntimeCommandBrokerReconnectPort,
} from './runtime-command-control-coordinator'
import type { RuntimeCommandBrokerTerminalPayload } from './runtime-command-broker-protocol'
import { MAX_TASK_SNAPSHOTS } from './runtime-command-task-policy'
import type { RuntimeCommandTaskSnapshot } from './runtime-command-task-contracts'
import {
  admitRuntimeCommandTask,
  lastRuntimeCommandTaskPublishKeys,
  pendingRuntimeCommandTaskAdmissions,
  pendingRuntimeCommandTaskUpdates,
  resetRuntimeCommandTasksForTests,
  runtimeCommandTaskPublishTimers,
  runtimeCommandTasks,
  upsertRuntimeCommandTask,
} from './runtime-command-task-registry'

vi.mock('./runtime-command-evidence-log', () => ({
  closeRuntimeCommandEvidenceLog: vi.fn(async () => undefined),
  prepareRuntimeCommandEvidenceLogTarget: vi.fn(async (taskId: string) => ({ taskId })),
  runtimeCommandEvidenceLogSize: vi.fn(() => 0),
  syncRuntimeCommandEvidenceLog: vi.fn(async () => undefined),
  writeRuntimeCommandEvidenceBytes: vi.fn(),
  writeRuntimeCommandEvidenceBytesWithBackpressure: vi.fn(async () => undefined),
  writeRuntimeCommandEvidenceText: vi.fn(),
}))

import { closeRuntimeCommandEvidenceLog } from './runtime-command-evidence-log'
import {
  closeRuntimeCommandLogTarget,
  resolveLogTarget,
  runtimeCommandLogClosures,
  runtimeCommandLogTargets,
} from './runtime-command-task-log'

const COMMAND_ID = 'runtime-command-control-recovery-test'
const EXECUTION_ID = 'runtime-execution-00000000-0000-4000-8000-000000000021'
const LEASE_TOKEN = Buffer.alloc(32, 21).toString('base64')
const LEASE_TOKEN_HASH = createHash('sha256')
  .update(Buffer.from(LEASE_TOKEN, 'base64'))
  .digest('hex')
const OBSERVED_AT = '2026-08-05T00:00:00.000Z'
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function aggregateAndJournal(): {
  aggregate: RuntimeCommandAggregate
  journal: RuntimeCommandJournalEvent
} {
  const payloadJson = '{}'
  const eventId = `runtime-command:${COMMAND_ID}:event:2`
  return {
    aggregate: {
      commandId: COMMAND_ID,
      schemaVersion: 1,
      version: 2,
      state: 'spawn_observed',
      capabilityId: 'runtime-command-control-recovery-capability',
      capabilityName: 'run_command',
      runnerKind: 'general_run_command',
      workspaceHash: 'a'.repeat(64),
      intentHash: 'b'.repeat(64),
      executionProfileHash: 'c'.repeat(64),
      safeExecutionProfile: {
        schemaVersion: 1,
        runnerKind: 'general_run_command',
        shellMode: 'exec_file_shell_false',
        cwdPolicy: 'host_authorized_cwd',
        envPolicy: 'host_restricted_private_environment_baseline',
        sandboxMode: 'codex_compatible_sandbox_policy',
        timeoutMs: 5_000,
        maxOutputBytes: 64 * 1_024,
      },
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      preparedAt: OBSERVED_AT,
      updatedAt: OBSERVED_AT,
      lastEventId: eventId,
    },
    journal: {
      eventId,
      commandId: COMMAND_ID,
      sequence: 2,
      eventType: 'spawn_observed',
      payloadJson,
      payloadSha256: sha256(payloadJson),
      observedAt: OBSERVED_AT,
    },
  }
}

function initialControl(): RuntimeCommandExecutionControlRecord {
  return {
    commandId: COMMAND_ID,
    executionId: EXECUTION_ID,
    version: 2,
    state: 'foreground_owned',
    leaseTokenSha256: LEASE_TOKEN_HASH,
    encryptedLeaseCredential: Buffer.from('encrypted-lease-token').toString('base64'),
    leaseEpoch: 1,
    brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${'d'.repeat(64)}`,
    brokerInstanceRef: `runtime-command-broker-instance-sha256:${'e'.repeat(64)}`,
    targetProcessSpawnState: 'started',
    finalStateKnown: false,
    createdAt: OBSERVED_AT,
    updatedAt: OBSERVED_AT,
    lastEventId: `runtime-execution:${EXECUTION_ID}:event:2`,
  }
}

function terminalPayload(): RuntimeCommandBrokerTerminalPayload {
  return {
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
    observedAtMs: Date.parse(OBSERVED_AT),
  }
}

function createFactStore(): RuntimeCommandFactStore {
  const { aggregate, journal } = aggregateAndJournal()
  const unsupported = () => {
    throw new Error('unexpected fact-store call')
  }
  return {
    ensureSchema: vi.fn(),
    prepareCommand: unsupported,
    appendLifecycle: unsupported,
    getAggregate: (commandId) => commandId === COMMAND_ID ? aggregate : undefined,
    listJournal: (commandId) => commandId === COMMAND_ID ? [journal] : [],
    listNonterminalCommandIds: () => [aggregate.commandId],
    listNonterminalAggregates: () => [aggregate],
    listPendingOutbox: () => [],
    listBlockedOutbox: () => [],
    recordOutboxTransientFailure: vi.fn(),
    markOutboxBlocked: vi.fn(),
    markOutboxProjected: vi.fn(),
  }
}

function createControlStore(initial = initialControl()) {
  let control = initial
  const appendInputs: RuntimeCommandExecutionControlAppendInput[] = []
  const store: RuntimeCommandExecutionControlStore = {
    ensureSchema: vi.fn(),
    getByCommandId: (commandId) => commandId === COMMAND_ID ? control : undefined,
    getByExecutionId: (executionId) => executionId === EXECUTION_ID ? control : undefined,
    listRecoveryCommandIds: (_limit, after) => after === undefined ? [control.commandId] : [],
    listJournal: () => [],
    append(input) {
      appendInputs.push(input)
      if (input.expectedVersion !== control.version) throw new Error('unexpected control version')
      if (input.eventType === 'settled') {
        control = {
          ...control,
          version: control.version + 1,
          state: 'settled',
          targetProcessSpawnState: input.payload.targetProcessSpawnState ?? 'unknown',
          finalStateKnown: true,
          terminalReasonCode: input.payload.reasonCode,
          exitCode: input.payload.exitCode,
          signal: input.payload.signal,
          updatedAt: input.observedAt,
          terminalAt: input.observedAt,
          lastEventId: `runtime-execution:${EXECUTION_ID}:event:${control.version + 1}`,
        }
      } else if (input.eventType === 'marked_unknown') {
        control = {
          ...control,
          version: control.version + 1,
          state: 'unknown',
          targetProcessSpawnState: 'unknown',
          finalStateKnown: false,
          terminalReasonCode: input.payload.reasonCode,
          updatedAt: input.observedAt,
          lastEventId: `runtime-execution:${EXECUTION_ID}:event:${control.version + 1}`,
        }
      } else {
        throw new Error(`unexpected control event: ${input.eventType}`)
      }
      const payloadJson = JSON.stringify(input.payload)
      return {
        control,
        journal: {
          eventId: control.lastEventId,
          commandId: COMMAND_ID,
          executionId: EXECUTION_ID,
          sequence: control.version,
          eventType: input.eventType,
          payloadJson,
          payloadSha256: sha256(payloadJson),
          observedAt: input.observedAt,
        },
        exactRetry: false,
      }
    },
  }
  return { store, appendInputs, current: () => control }
}

function credentialFactory(): RuntimeCommandExecutionCredentialFactory {
  return {
    prepare() {
      throw new Error('unexpected credential prepare')
    },
    recoverLeaseToken: () => LEASE_TOKEN,
  }
}

async function recoverWith(reconnector: RuntimeCommandBrokerReconnectPort) {
  const control = createControlStore()
  const coordinator = createRuntimeCommandControlCoordinator({
    factStore: createFactStore(),
    controlStore: control.store,
    credentialFactory: credentialFactory(),
    reconnector,
    now: () => OBSERVED_AT,
  })
  return { result: await coordinator.reconcileBeforeFactRecovery(), control }
}

describe('runtime command receipt-only control recovery', () => {
  it.each([false, true])('recovers a terminal across an interrupted handoff (committed=%s)', async committed => {
    const receipt = { commandId: COMMAND_ID, eventId: `runtime-command:${COMMAND_ID}:event:3`,
      sequence: 3, aggregateVersion: 3, payloadSha256: 'a'.repeat(64) }
    const control = createControlStore({
      ...initialControl(), state: 'handoff_pending', version: 3, backgroundedReceipt: receipt,
    })
    const payload = { ...terminalPayload(), controlVersion: committed ? 5 : 3, leaseEpoch: committed ? 2 : 1, exitCode: 7 }
    const append = vi.spyOn(control.store, 'append')
    const coordinator = createRuntimeCommandControlCoordinator({
      factStore: createFactStore(), controlStore: control.store, credentialFactory: credentialFactory(),
      reconnector: { reconnect: async request => {
        if (request.leaseEpoch !== payload.leaseEpoch || !request.terminalControlVersions?.includes(payload.controlVersion)) throw new Error('no matching receipt')
        return { snapshot: payload }
      } },
    })
    const recovered = await coordinator.reconcileBeforeFactRecovery()
    expect(recovered.decisions.get(COMMAND_ID)).toMatchObject({ action: 'settle', payload: { exitCode: 7 } })
    expect(append).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedVersion: 3, eventType: 'settled', payload: expect.objectContaining({ nativeControlVersion: payload.controlVersion, exitCode: 7 }),
    }))
  })

  it('retains a bad control record and reconciles its healthy neighbor in the same page', async () => {
    const control = createControlStore()
    const badId = 'runtime-command-bad-record'
    vi.spyOn(control.store, 'listRecoveryCommandIds').mockImplementation((_limit, after) =>
      after === undefined ? [badId, COMMAND_ID] : [])
    vi.spyOn(control.store, 'getByCommandId').mockImplementation(id => {
      if (id === badId) throw Object.assign(new Error('invalid record'), { code: 'runtime_command_control_invalid_transition' })
      return control.current()
    })
    const coordinator = createRuntimeCommandControlCoordinator({
      factStore: createFactStore(), controlStore: control.store, credentialFactory: credentialFactory(),
      reconnector: { reconnect: async () => ({ snapshot: terminalPayload() }) },
    })
    const recovered = await coordinator.reconcileBeforeFactRecovery()
    expect(recovered.decisions.get(badId)).toEqual({ action: 'retain' })
    expect(recovered.decisions.get(COMMAND_ID)).toMatchObject({ action: 'settle', payload: { exitCode: 0 } })
    expect(control.current()).toMatchObject({ state: 'settled', finalStateKnown: true })
  })

  it('accepts a matching receipt after the former shared two-second cutoff', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const reconnect = vi.fn(async () => await new Promise(resolve => setTimeout(() => resolve({ snapshot: terminalPayload() }), 2100)))
    const pending = recoverWith({ reconnect })
    await vi.advanceTimersByTimeAsync(2101)
    const { result, control } = await pending
    expect(result.decisions.get(COMMAND_ID)?.action).toBe('settle')
    expect(control.current()).toMatchObject({ state: 'settled', finalStateKnown: true })
  })

  it('cancels a stalled receipt read without changing durable command truth', async () => {
    const control = createControlStore(), controller = new AbortController()
    const reconnect = vi.fn<RuntimeCommandBrokerReconnectPort['reconnect']>(async () => await new Promise(() => {}))
    const coordinator = createRuntimeCommandControlCoordinator({ factStore: createFactStore(), controlStore: control.store, credentialFactory: credentialFactory(), reconnector: { reconnect } })
    const pending = coordinator.reconcileBeforeFactRecovery(controller.signal)
    const checked = expect(pending).rejects.toThrow('Stopped')
    controller.abort(new Error('Stopped'))
    await checked
    expect(reconnect.mock.calls[0][0].signal?.aborted).toBe(true)
    expect(control.appendInputs).toEqual([])
    expect(control.current()).toEqual(initialControl())
  })

  it('still honors an explicit recovery deadline and never claims an unknown effect completed', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const control = createControlStore()
    const coordinator = createRuntimeCommandControlCoordinator({ factStore: createFactStore(), controlStore: control.store,
      credentialFactory: credentialFactory(), reconnector: { reconnect: async () => await new Promise(() => {}) }, recoveryBudgetMs: 25 })
    const pending = coordinator.reconcileBeforeFactRecovery()
    await vi.advanceTimersByTimeAsync(26)
    expect((await pending).decisions.get(COMMAND_ID)).toEqual({ action: 'orphan_unknown' })
    expect(control.current()).toMatchObject({ state: 'unknown', finalStateKnown: false })
  })

  it('pages more than ten thousand durable candidates while their state changes', async () => {
    const database = new Database(':memory:')
    try {
      const factStore = createRuntimeCommandFactStore(database)
      const controlStore = createRuntimeCommandExecutionControlStore(database)
      database.transaction(() => {
        for (let i = 0; i < 10001; i++) {
          const executionId = `runtime-execution-00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
          factStore.prepareCommand({ commandId: `runtime-command-${String(i).padStart(5, '0')}`, capabilityId: 'recovery-test', capabilityName: 'run_command',
            runnerKind: 'general_run_command', workspaceHash: 'a'.repeat(64), intentHash: 'b'.repeat(64), executionProfileHash: 'c'.repeat(64),
            safeExecutionProfile: { ...aggregateAndJournal().aggregate.safeExecutionProfile,
              envPolicy: 'host_codex_shell_environment_policy', outputContractVersion: 1,
              maxOutputPreviewBytes: 64 * 1024, maxOutputBytes: RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES,
              runtimeManagedEnvironmentEntryCount: 0, runtimeManagedEnvironmentEntryKeySetHash: `sha256:${'d'.repeat(64)}` }, observedAt: OBSERVED_AT,
            executionControl: { executionId,
              leaseTokenSha256: LEASE_TOKEN_HASH, encryptedLeaseCredential: Buffer.from('encrypted-fixture').toString('base64'), leaseEpoch: 1,
              brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${sha256(executionId)}`, observedAt: OBSERVED_AT } })
        }
      })()
      const pages = vi.spyOn(controlStore, 'listRecoveryCommandIds')
      const reconnect = vi.fn()
      const coordinator = createRuntimeCommandControlCoordinator({ factStore, controlStore, credentialFactory: credentialFactory(), reconnector: { reconnect } })
      const { decisions } = await coordinator.reconcileBeforeFactRecovery()
      expect(decisions.size).toBe(10001)
      expect([...decisions.values()].every(value => value.action === 'orphan_unknown')).toBe(true)
      expect(pages.mock.calls.length).toBeGreaterThan(20)
      expect(pages.mock.results.every(result => result.type === 'return' && result.value.length <= 500)).toBe(true)
      expect(controlStore.getByCommandId('runtime-command-10000')).toMatchObject({ state: 'unknown', finalStateKnown: false })
      expect(reconnect).not.toHaveBeenCalled()
    } finally { database.close() }
  }, 30000)

  it('isolates a stale binding, an outbox gap and a malformed recovery row from later commands', () => {
    const db = new Database(':memory:')
    const store = createRuntimeCommandFactStore(db)
    const ledger = { appendRuntimeCommandLifecycleRecord: vi.fn(() => ({
      accepted: [{}], denied: [], skipped: [], duplicates: [],
    })) }
    const coordinator = createRuntimeCommandFactCoordinator({
      store, projector: createRuntimeCommandOutboxProjector({ store, ledger }),
    })
    const hostInput = {
      capabilityId: 'isolation-test', capabilityName: 'run_workspace_command' as const,
      runnerKind: 'registered_workspace_command' as const, workspacePath: process.cwd(), normalizedIntent: {},
      safeExecutionProfile: {
        schemaVersion: 1, runnerKind: 'registered_workspace_command', shellMode: 'exec_file_shell_false',
        cwdPolicy: 'workspace_root_fixed', envPolicy: 'workspace_registration_env', sandboxMode: 'none_unsandboxed_host',
        timeoutMs: 5000, maxOutputBytes: RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES, maxOutputPreviewBytes: 65536, outputContractVersion: 1,
      } as const,
    }
    const terminal = { targetProcessSpawnState: 'started' as const, finalStateKnown: true, exitCode: 0 }
    try {
      expect(coordinator.initializeAndRecover().status).toBe('ready')
      const first = coordinator.prepare(hostInput)
      first.spawnObserved()
      first.backgrounded()
      const stale = coordinator.bindExistingBackground(first.commandId)
      first.settled(terminal)
      stale.settled(terminal)
      expect(store.listJournal(first.commandId)).toHaveLength(4)
      expect(() => stale.terminationRequested({ reasonCode: 'cancelled' })).toThrow()
      expect(() => first.backgrounded()).toThrow('runtime_command_fact_invalid_transition')

      db.prepare('DELETE FROM runtime_command_outbox WHERE command_id = ? AND sequence = 2').run(first.commandId)
      db.prepare("UPDATE runtime_command_outbox SET state = 'pending' WHERE command_id = ? AND sequence = 4").run(first.commandId)
      const malformed = coordinator.prepare(hostInput)
      db.prepare("UPDATE runtime_command_aggregates SET safe_execution_profile_json = '{}' WHERE command_id = ?").run(malformed.commandId)
      expect(coordinator.initializeAndRecover()).toMatchObject({ status: 'ready', retained: 1 })
      expect(store.listBlockedOutbox(10)).toMatchObject([{ commandId: first.commandId, sequence: 4 }])

      const healthy = coordinator.prepare(hostInput)
      healthy.spawnObserved()
      healthy.settled(terminal)
      expect(store.getAggregate(healthy.commandId)).toMatchObject({ state: 'settled', exitCode: 0 })
      expect(store.listPendingOutbox(10)).toEqual([])
    } finally {
      coordinator.dispose?.()
      db.close()
    }
  })

  it('settles from an exact authenticated terminal-only reconnect result', async () => {
    const reconnect = vi.fn(async () => ({ snapshot: terminalPayload() }))

    const { result, control } = await recoverWith({ reconnect })

    expect(result.decisions.get(COMMAND_ID)).toEqual({
      action: 'settle',
      payload: {
        targetProcessSpawnState: 'started',
        finalStateKnown: true,
        reasonCode: 'runtime_command_completed',
        exitCode: 0,
        signal: null,
      },
    })
    expect(control.appendInputs).toHaveLength(1)
    expect(control.appendInputs[0]).toMatchObject({ eventType: 'settled', expectedVersion: 2 })
    expect(control.current()).toMatchObject({ state: 'settled', finalStateKnown: true })
    expect(reconnect).toHaveBeenCalledWith(expect.objectContaining({
      terminalControlVersions: [3, 4],
    }))
  })

  it('rejects an injected live attachment without invoking any control method', async () => {
    const terminate = vi.fn()
    const shutdownOwner = vi.fn()
    const disposeControl = vi.fn()
    const reconnect = vi.fn(async () => ({
      snapshot: terminalPayload(),
      attachment: { terminate, shutdownOwner },
      disposeControl,
    }))

    const { result, control } = await recoverWith({ reconnect })

    expect(result.decisions.get(COMMAND_ID)).toEqual({ action: 'orphan_unknown' })
    expect(control.appendInputs).toHaveLength(1)
    expect(control.appendInputs[0]).toMatchObject({ eventType: 'marked_unknown', expectedVersion: 2 })
    expect(control.current()).toMatchObject({ state: 'unknown', finalStateKnown: false })
    expect(terminate).not.toHaveBeenCalled()
    expect(shutdownOwner).not.toHaveBeenCalled()
    expect(disposeControl).not.toHaveBeenCalled()
  })

  it('awaits asynchronous lease token decryption during control recovery', async () => {
    const control = createControlStore()
    const reconnect = vi.fn(async () => ({ snapshot: terminalPayload() }))
    const coordinator = createRuntimeCommandControlCoordinator({
      factStore: createFactStore(),
      controlStore: control.store,
      credentialFactory: {
        prepare() {
          throw new Error('unexpected credential prepare')
        },
        recoverLeaseToken: async () => {
          await Promise.resolve()
          return LEASE_TOKEN
        },
      },
      reconnector: { reconnect },
      now: () => OBSERVED_AT,
    })

    const result = await coordinator.reconcileBeforeFactRecovery()
    expect(result.decisions.get(COMMAND_ID)?.action).toBe('settle')
    expect(reconnect).toHaveBeenCalledWith(expect.objectContaining({ leaseToken: LEASE_TOKEN }))
    expect(control.current()).toMatchObject({ state: 'settled', finalStateKnown: true })
  })
})

describe('Runtime Command fact-spine readiness, binding, and async credentials', () => {
  const WORKSPACE_ROOT = String.raw`C:\workspace`
  const EXECUTABLE_PATH = String.raw`C:\Windows\System32\cmd.exe`
  const EXECUTABLE_DIRECTORY = String.raw`C:\Windows\System32`
  const resolvedPlan: RuntimeCommandResolvedInvocationPlan = Object.freeze({
    schemaVersion: 1,
    shell: 'cmd',
    effectiveSandboxProfile: 'read-only',
    cwd: Object.freeze({ absolutePath: WORKSPACE_ROOT, access: 'read', location: 'workspace', insideWorkspace: true, scopeRoot: WORKSPACE_ROOT, scopeRelativePath: '.' }),
    executablePath: EXECUTABLE_PATH,
    targetExecutablePath: EXECUTABLE_PATH,
    executionSupportRoots: Object.freeze([]),
    argv: Object.freeze(['/d', '/s', '/c', 'echo approved']),
    hostPath: Object.freeze({ policy: 'host_path_v1', toolFamily: 'cmd-shell', key: 'Path', value: EXECUTABLE_DIRECTORY, directories: Object.freeze([EXECUTABLE_DIRECTORY]), pathext: '.COM;.EXE;.BAT;.CMD' }),
    environment: Object.freeze({
      baseline: Object.freeze({ schemaVersion: 1, kind: 'shell-environment-policy', entryKeys: Object.freeze([]), entriesDigest: `sha256:${'b'.repeat(64)}` }),
      runtimeManagedEntryKeys: Object.freeze([]),
      requestedRefs: Object.freeze([]),
      presentRefs: Object.freeze([]),
      missingRefs: Object.freeze([]),
      redactedValues: Object.freeze({}),
      environmentHash: `sha256:${'c'.repeat(64)}`,
      ...resolveRuntimeCommandNetworkPolicy('read-only'),
    }),
  })
  const lifecycle: Readonly<ShellCommandLifecycleBinding> = Object.freeze({
    schemaVersion: 1,
    description: 'Run the approved probe',
    runInBackground: false,
    backgroundEnabled: true,
    foregroundTimeoutMs: 60_000,
    autoBackgroundAfterMs: 15_000,
    backgroundLeaseMs: 120_000,
    hardSafetyTimeoutMs: 86_400_000,
  })
  const limits: RuntimeCommandExecutionLimits = Object.freeze({
    timeoutMs: 60_000,
    foregroundTimeoutMs: 60_000,
    stallWatchdogMs: 30_000,
    maxOutputPreviewBytes: 64 * 1_024,
  })

  function createCapturingCoordinator(): {
    coordinator: RuntimeCommandFactCoordinator
    binding: RuntimeCommandFactBinding
    input?: RuntimeCommandHostPrepareInput
  } {
    const state: { input?: RuntimeCommandHostPrepareInput } = {}
    const binding: RuntimeCommandFactBinding = {
      commandId: 'runtime-command-provider-fact-test',
      runnerKind: 'general_run_command',
      prepared: true,
      currentVersion: () => 1,
      spawnObserved: () => undefined,
      backgrounded: () => ({ commandId: 'runtime-command-provider-fact-test', eventId: 'runtime-command-provider-fact-test:2', sequence: 2, aggregateVersion: 2, payloadSha256: 'a'.repeat(64) }),
      terminationRequested: () => undefined,
      orphanedUnconfirmed: () => undefined,
      settled: () => undefined,
    }
    const coordinator: RuntimeCommandFactCoordinator = {
      readiness: () => 'ready',
      initializeAndRecover: () => ({ status: 'ready', orphaned: 0, projected: 0, blocked: 0, pending: 0, retained: 0, settled: 0 }),
      prepare: (input) => { state.input = input; return binding },
      bindExistingBackground: () => binding,
    }
    return Object.defineProperties({ coordinator, binding }, {
      input: { get: () => state.input, enumerable: true },
    }) as { coordinator: RuntimeCommandFactCoordinator; binding: RuntimeCommandFactBinding; input?: RuntimeCommandHostPrepareInput }
  }

  function createMockSafeStorage() {
    return {
      isAsyncEncryptionAvailable: vi.fn(async () => true),
      encryptStringAsync: vi.fn(async (plainText: string) => Buffer.from(`enc:${plainText}`, 'utf8')),
      decryptStringAsync: vi.fn(async (encrypted: Buffer) => {
        const text = encrypted.toString('utf8')
        if (!text.startsWith('enc:')) throw new Error('decryption failed')
        return { result: text.slice(4), shouldReEncrypt: true }
      }),
      isEncryptionAvailable: vi.fn(() => { throw new Error('deprecated safeStorage.isEncryptionAvailable must not be called') }),
      encryptString: vi.fn(() => { throw new Error('deprecated safeStorage.encryptString must not be called') }),
      decryptString: vi.fn(() => { throw new Error('deprecated safeStorage.decryptString must not be called') }),
    }
  }

  afterEach(() => {
    setRuntimeCommandFactSpineInitialization(undefined)
    setRuntimeCommandFactCoordinatorForTests(undefined)
  })

  it('waits for in-progress fact-spine initialization and preserves exact readiness or failure reason', async () => {
    let resolveInit: ((summary: RuntimeCommandRecoverySummary) => void) | undefined
    setRuntimeCommandFactSpineInitialization(new Promise<RuntimeCommandRecoverySummary>((resolve) => { resolveInit = resolve }))
    let settled = false
    const readiness = waitForRuntimeCommandFactSpineReadiness().then((value) => { settled = true; return value })
    await Promise.resolve()
    expect(settled).toBe(false)
    resolveInit?.({ status: 'unavailable', reasonCode: 'runtime_command_execution_credential_protection_unavailable', orphaned: 0, projected: 0, blocked: 0, pending: 0, retained: 0, settled: 0 })
    await expect(readiness).resolves.toEqual({ status: 'unavailable', reasonCode: 'runtime_command_execution_credential_protection_unavailable' })

    setRuntimeCommandFactSpineInitialization(undefined)
    setRuntimeCommandFactCoordinatorForTests({ readiness: () => 'ready' } as RuntimeCommandFactCoordinator)
    await expect(waitForRuntimeCommandFactSpineReadiness()).resolves.toEqual({ status: 'ready' })
  })

  it('binds exact plan and lifecycle hashes without expanding authority, and reports coordinator unavailability', () => {
    const first = createCapturingCoordinator()
    const second = createCapturingCoordinator()
    expect(prepareProviderNeutralShellCommandFacts({
      context: { coordinator: first.coordinator, capabilityId: 'runtime-command-capability-test', sessionId: 'runtime-command-session-test' },
      workspaceOwnershipRoot: WORKSPACE_ROOT, plan: resolvedPlan, lifecycle, limits,
    })).toEqual({ ok: true, binding: first.binding })

    const firstIntent = first.input!.normalizedIntent as Record<string, unknown>
    expect(firstIntent).toMatchObject({
      planRef: hashRuntimeCommandExecutionValue(resolvedPlan),
      lifecycleRef: hashRuntimeCommandExecutionValue(lifecycle),
      runInBackground: false, backgroundEnabled: true, foregroundTimeoutMs: 60_000, autoBackgroundAfterMs: 15_000,
      backgroundLeaseMs: 120_000, hardSafetyTimeoutMs: 86_400_000, effectiveSandboxProfile: 'read-only',
      networkPolicy: 'not_enforced', networkPolicyHash: resolvedPlan.environment.networkPolicyHash,
    })
    expect(first.input!.safeExecutionProfile).toMatchObject({
      runnerKind: 'general_run_command', shellMode: 'exec_file_shell_false', cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_codex_shell_environment_policy', sandboxMode: 'codex_compatible_sandbox_policy',
      timeoutMs: lifecycle.hardSafetyTimeoutMs, foregroundTimeoutMs: lifecycle.autoBackgroundAfterMs,
    })
    expect(first.input!.safeExecutionProfile).not.toHaveProperty('backgroundLeaseMs')
    expect(first.input!.safeExecutionProfile).not.toHaveProperty('runInBackground')

    prepareProviderNeutralShellCommandFacts({
      context: { coordinator: second.coordinator, capabilityId: 'capability-second' },
      workspaceOwnershipRoot: WORKSPACE_ROOT, plan: resolvedPlan,
      lifecycle: Object.freeze({ ...lifecycle, description: 'Changed description', foregroundTimeoutMs: 10_000, autoBackgroundAfterMs: 15_000 }),
      limits,
    })
    const secondIntent = second.input!.normalizedIntent as Record<string, unknown>
    expect(secondIntent.planRef).toBe(firstIntent.planRef)
    expect(secondIntent.lifecycleRef).not.toBe(firstIntent.lifecycleRef)
    expect(second.input!.safeExecutionProfile.foregroundTimeoutMs).toBe(10_000)

    for (const reason of [undefined, 'runtime_command_execution_credential_protection_unavailable'] as const) {
      expect(prepareProviderNeutralShellCommandFacts({
        context: { coordinator: { ...createCapturingCoordinator().coordinator, readiness: () => 'unavailable', unavailableReason: () => reason }, capabilityId: 'cap' },
        workspaceOwnershipRoot: WORKSPACE_ROOT, plan: resolvedPlan, lifecycle, limits,
      })).toMatchObject({
        ok: false, data: { executed: false, targetProcessSpawnState: 'not_started', reasonCode: reason ?? 'runtime_command_fact_spine_unavailable' },
      })
    }
  })

  it('protects execution lease credentials via async safeStorage, fails closed when unavailable, and prevents replay in prepare', async () => {
    const mockedSafeStorage = createMockSafeStorage()
    const factory = createRuntimeCommandExecutionCredentialFactory({
      protector: createElectronRuntimeCommandExecutionCredentialProtector({ safeStorage: mockedSafeStorage as unknown as typeof import('electron')['safeStorage'] }),
      now: () => '2026-11-21T15:30:00.000Z',
    })

    const prepared = await factory.prepare('runtime-command-test-1')
    const leaseToken = prepared.binding.takeLeaseToken()
    expect(() => prepared.binding.takeLeaseToken()).toThrow(
      new RuntimeCommandExecutionCredentialError('runtime_command_execution_lease_already_consumed'),
    )
    await expect(factory.recoverLeaseToken({
      executionId: prepared.storeInput.executionId,
      leaseTokenSha256: prepared.storeInput.leaseTokenSha256,
      encryptedLeaseCredential: prepared.storeInput.encryptedLeaseCredential,
    })).resolves.toBe(leaseToken)
    expect(mockedSafeStorage.isAsyncEncryptionAvailable).toHaveBeenCalledTimes(2)
    expect(mockedSafeStorage.isEncryptionAvailable).not.toHaveBeenCalled()

    for (const isAvailable of [async () => false, async () => { throw new Error('keyring unavailable') }]) {
      const broken = createRuntimeCommandExecutionCredentialFactory({
        protector: { isAvailable, encrypt: async (value) => Buffer.from(value, 'utf8'), decrypt: async (value) => value.toString('utf8') },
      })
      await expect(broken.prepare()).rejects.toMatchObject({ code: 'runtime_command_execution_credential_protection_unavailable' })
    }

    const parentDir = path.resolve('.tmp/test-artifacts')
    mkdirSync(parentDir, { recursive: true })
    const runDir = mkdtempSync(path.join(parentDir, 'exec-cred-async-'))
    const db = new Database(path.join(runDir, 'command-facts.db'))
    try {
      const store = createRuntimeCommandFactStore(db)
      store.ensureSchema()
      const coordinator = createRuntimeCommandFactCoordinator({
        store, projector: { drainPending: () => ({ attempted: 0, projected: 0, blocked: 0, pending: 0 }) },
        executionCredentialFactory: factory, now: () => '2026-11-21T15:30:00.000Z',
      })
      expect(coordinator.initializeAndRecover().status).toBe('ready')
      const minted = await coordinator.prepareExecutionCredential!()
      const first = prepareProviderNeutralShellCommandFacts({
        context: { coordinator, capabilityId: 'cap-test-1' }, workspaceOwnershipRoot: WORKSPACE_ROOT,
        plan: resolvedPlan, lifecycle, limits, preparedExecution: minted,
      })
      expect(first.ok).toBe(true)
      if (first.ok) expect(first.binding.executionControl?.executionId).toBe(minted!.storeInput.executionId)
      expect(prepareProviderNeutralShellCommandFacts({
        context: { coordinator, capabilityId: 'cap-test-2' }, workspaceOwnershipRoot: WORKSPACE_ROOT,
        plan: resolvedPlan, lifecycle, limits, preparedExecution: minted,
      })).toMatchObject({ ok: false, data: { reasonCode: 'runtime_command_fact_persistence_failed' } })
    } finally {
      db.close()
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

describe('Runtime Command outbox projector adapter', () => {
  function createOutboxRow(overrides: Partial<RuntimeCommandOutboxRow> = {}): RuntimeCommandOutboxRow {
    const commandId = overrides.commandId ?? 'command-1'
    const sequence = overrides.sequence ?? 1
    const journalEventId = overrides.journalEventId ?? `runtime-command:${commandId}:event:${sequence}`
    const ledgerDraftId = overrides.ledgerDraftId ?? `runtime-event:command:${commandId}:${sequence}`
    const draftRecordJson = JSON.stringify({
      draft: { id: ledgerDraftId, type: 'runtime.command.lifecycle', attribution: { source: 'runtime-command' }, facts: { commandLifecycle: { commandId, journalSequence: sequence, aggregateVersion: sequence } } },
      draftId: ledgerDraftId, messageId: journalEventId, messageRole: 'system',
      messageTimestamp: Date.parse('2026-08-29T00:00:00.000Z'), ingestionSource: 'runtime-command-outbox',
    } as unknown as RuntimeEventDraftRecord)
    return {
      outboxId: `runtime-command:${commandId}:outbox:${sequence}`, commandId, sequence, journalEventId,
      ledgerDraftId, ledgerDedupeKey: ledgerDraftId, draftRecordJson,
      draftRecordSha256: createHash('sha256').update(draftRecordJson).digest('hex'),
      state: 'pending', attemptCount: 0, createdAt: '2026-08-29T00:00:00.000Z',
      ...overrides,
    }
  }

  function createFixture(input: Readonly<{
    rows?: RuntimeCommandOutboxRow[]
    appendResult?: ReturnType<RuntimeCommandLifecycleLedgerAppender['appendRuntimeCommandLifecycleRecord']>
  }> = {}) {
    const rows = input.rows ?? [createOutboxRow()]
    const store: RuntimeCommandOutboxProjectionStore = {
      listPendingOutbox: vi.fn(() => rows),
      markOutboxProjected: vi.fn(),
      markOutboxBlocked: vi.fn(),
      recordOutboxTransientFailure: vi.fn(),
    }
    const ledger: RuntimeCommandLifecycleLedgerAppender = {
      appendRuntimeCommandLifecycleRecord: vi.fn(() => input.appendResult ?? ({ accepted: [{}], duplicates: [], denied: [], skipped: [] })),
    }
    const projector = createRuntimeCommandOutboxProjector({ store, ledger, now: () => '2026-08-29T10:11:12.345+08:00' })
    return { rows, store, ledger, projector }
  }

  it('recovers across slow batches and isolates an unrelated blocked command', async () => {
    let pending = [createOutboxRow({ draftRecordSha256: '0'.repeat(64) }), createOutboxRow({ commandId: 'healthy' })]
    const blocked: RuntimeCommandOutboxRow[] = []
    const unexpected = () => { throw new Error('unexpected runtime command operation') }
    const store: RuntimeCommandFactStore = {
      ensureSchema: vi.fn(), prepareCommand: unexpected, appendLifecycle: unexpected,
      getAggregate: () => undefined, listJournal: () => [], listNonterminalAggregates: () => [], listNonterminalCommandIds: () => [],
      listPendingOutbox: (limit) => pending.slice(0, limit), listBlockedOutbox: (limit) => blocked.slice(0, limit),
      markOutboxProjected: (id) => { pending = pending.filter((row) => row.outboxId !== id) },
      markOutboxBlocked: (id) => {
        const row = pending.find((entry) => entry.outboxId === id)!
        blocked.push({ ...row, state: 'blocked' })
        pending = pending.filter((entry) => entry.outboxId !== id)
      },
      recordOutboxTransientFailure: unexpected,
    }
    const appendRuntimeCommandLifecycleRecord = vi.fn(() => ({ accepted: [{}], duplicates: [], denied: [], skipped: [] }))
    const projector = createRuntimeCommandOutboxProjector({ store, ledger: { appendRuntimeCommandLifecycleRecord } })
    const supervisor = { start: unexpected, adoptRecovered: unexpected }
    const setSupervisor = vi.fn()
    let now = 0

    const recovered = await initializeRuntimeCommandControlPlaneWithDependencies({
      factStore: store, projector, supervisor, setSupervisor,
      credentialFactory: { prepare: unexpected, recoverLeaseToken: unexpected },
      controlCoordinator: { reconcileBeforeFactRecovery: async () => ({ decisions: new Map() }) },
      initializeFactSpine: (dependencies) => createRuntimeCommandFactCoordinator(dependencies).initializeAndRecover(),
      outboxRecoveryPolicy: { batchLimit: 1, now: () => now, yieldToEventLoop: async () => { now += 3_000 } },
    })

    expect(recovered.status).toBe('ready')
    expect(setSupervisor).toHaveBeenLastCalledWith(supervisor)
    expect(blocked.map((row) => row.commandId)).toEqual(['command-1'])
    expect(appendRuntimeCommandLifecycleRecord).toHaveBeenCalledWith(expect.objectContaining({ draftId: 'runtime-event:command:healthy:1' }), expect.anything())
  })

  it('projects verified records, blocks hash mismatches and non-accepted dispositions, and surfaces store errors', () => {
    const verified = createFixture()
    expect(verified.projector.drainPending()).toEqual({ attempted: 1, projected: 1, blocked: 0, pending: 0 })
    expect(verified.ledger.appendRuntimeCommandLifecycleRecord).toHaveBeenCalledWith(
      expect.objectContaining({ draftId: verified.rows[0]!.ledgerDraftId, ingestionSource: 'runtime-command-outbox' }),
      { ingestedAt: '2026-08-29T02:11:12.345Z' },
    )
    expect(verified.store.markOutboxProjected).toHaveBeenCalledWith(verified.rows[0]!.outboxId, '2026-08-29T02:11:12.345Z')

    const mismatched = createFixture({ rows: [createOutboxRow({ draftRecordSha256: '0'.repeat(64) })] })
    expect(mismatched.projector.drainPending()).toEqual({ attempted: 1, projected: 0, blocked: 1, pending: 0 })
    expect(mismatched.ledger.appendRuntimeCommandLifecycleRecord).not.toHaveBeenCalled()
    expect(mismatched.store.markOutboxBlocked).toHaveBeenCalledWith(mismatched.rows[0]!.outboxId, 'hash_mismatch', '2026-08-29T02:11:12.345Z')

    for (const [diagnostic, appendResult] of [
      ['ledger_denied', { accepted: [], duplicates: [], denied: [{}], skipped: [] }],
      ['ledger_skipped', { accepted: [], duplicates: [], denied: [], skipped: [{}] }],
      ['empty_disposition', { accepted: [], duplicates: [], denied: [], skipped: [] }],
    ] as const) {
      const fixture = createFixture({ appendResult })
      expect(fixture.projector.drainPending()).toMatchObject({ blocked: 1 })
      expect(fixture.store.markOutboxBlocked).toHaveBeenCalledWith(fixture.rows[0]!.outboxId, diagnostic satisfies RuntimeCommandOutboxBlockedDiagnostic, '2026-08-29T02:11:12.345Z')
    }

    const failing = createFixture()
    const failure = new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    vi.mocked(failing.store.listPendingOutbox).mockImplementation(() => { throw failure })
    expect(() => failing.projector.drainPending()).toThrow(failure)
  })
})

describe('runtime command task registry and log lifecycle', () => {
  function taskSnapshot(taskId: string, status: RuntimeCommandTaskSnapshot['status']): RuntimeCommandTaskSnapshot {
    return {
      taskId, command: 'test command', workspacePath: 'D:/workspace', sessionId: 'session-lifecycle', status,
      startedAt: '2026-08-31T00:00:00.000Z', ...(status === 'completed' ? { completedAt: '2026-08-31T00:00:01.000Z' } : {}),
      durationMs: 0, backgrounded: false, logPath: '', outputBytes: 0, maxOutputPreviewBytes: 4_000, previewBytes: 0,
      foregroundTimeoutMs: 30_000, timeoutMs: 30_000, stallWatchdogMs: 30_000, maxOutputBytes: 1_000_000,
    }
  }

  beforeEach(() => {
    resetRuntimeCommandTasksForTests()
  })

  afterEach(async () => {
    resetRuntimeCommandTasksForTests()
    await Promise.all([...runtimeCommandLogTargets.keys()].map((taskId) => closeRuntimeCommandLogTarget(taskId, true)))
    runtimeCommandLogClosures.clear()
    vi.mocked(closeRuntimeCommandEvidenceLog).mockReset()
    vi.mocked(closeRuntimeCommandEvidenceLog).mockResolvedValue(undefined)
    vi.useRealTimers()
  })

  it('bounds terminal snapshots and coalesces low-priority updates cleanly at terminal transition', () => {
    for (let index = 0; index < 320; index += 1) {
      const taskId = `terminal-task-${index}`
      admitRuntimeCommandTask(taskId)
      upsertRuntimeCommandTask(taskSnapshot(taskId, 'completed'))
    }
    expect(runtimeCommandTasks).toHaveLength(MAX_TASK_SNAPSHOTS)
    expect(lastRuntimeCommandTaskPublishKeys.size).toBe(MAX_TASK_SNAPSHOTS)
    expect(pendingRuntimeCommandTaskAdmissions.size).toBe(0)
    expect(pendingRuntimeCommandTaskUpdates.size).toBe(0)
    expect(runtimeCommandTaskPublishTimers.size).toBe(0)
    expect(runtimeCommandTasks[0]?.taskId).toBe('terminal-task-220')

    resetRuntimeCommandTasksForTests()
    vi.useFakeTimers()
    admitRuntimeCommandTask('coalesced-task')
    upsertRuntimeCommandTask(taskSnapshot('coalesced-task', 'running'))
    for (let index = 1; index <= 320; index += 1) {
      upsertRuntimeCommandTask({ ...taskSnapshot('coalesced-task', 'running'), durationMs: index })
    }
    expect(pendingRuntimeCommandTaskUpdates.size).toBe(1)
    expect(runtimeCommandTaskPublishTimers.size).toBe(1)
    upsertRuntimeCommandTask(taskSnapshot('coalesced-task', 'completed'))
    expect(pendingRuntimeCommandTaskUpdates.size).toBe(0)
    expect(runtimeCommandTaskPublishTimers.size).toBe(0)
    expect(lastRuntimeCommandTaskPublishKeys.size).toBe(1)
  })

  it('cleans up closed task log targets and serializes reopen behind pending close', async () => {
    const taskIds = Array.from({ length: 320 }, (_, index) => `log-task-${index}`)
    await Promise.all(taskIds.map((taskId) => resolveLogTarget(taskId)))
    expect(runtimeCommandLogTargets.size).toBe(320)
    await Promise.all(taskIds.map((taskId) => closeRuntimeCommandLogTarget(taskId, true)))
    expect(runtimeCommandLogTargets.size).toBe(0)
    expect(runtimeCommandLogClosures.size).toBe(0)

    let finishClose: (() => void) | undefined
    const closeGate = new Promise<void>((resolve) => { finishClose = resolve })
    vi.mocked(closeRuntimeCommandEvidenceLog).mockImplementationOnce(() => closeGate)
    await resolveLogTarget('reopened-task')
    const closing = closeRuntimeCommandLogTarget('reopened-task', true)
    const reopening = resolveLogTarget('reopened-task')
    await Promise.resolve()
    expect(runtimeCommandLogTargets.has('reopened-task')).toBe(false)
    expect(runtimeCommandLogClosures.size).toBe(1)
    finishClose?.()
    await Promise.all([closing, reopening])
    expect(runtimeCommandLogTargets.has('reopened-task')).toBe(true)
    expect(runtimeCommandLogClosures.size).toBe(0)
  })
})
