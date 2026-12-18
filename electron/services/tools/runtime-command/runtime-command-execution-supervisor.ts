// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'events'
import type { PassThrough } from 'stream'

import {
  RuntimeCommandBrokerClientError,
  createRuntimeCommandBrokerClient,
  type RuntimeCommandBrokerAttachment,
  type RuntimeCommandBrokerClient,
  type RuntimeCommandBrokerClientErrorCode,
  type RuntimeCommandBrokerOwnerLossEvent,
  type RuntimeCommandBrokerSpawnObservedEvent,
  type RuntimeCommandBrokerTerminalFact,
  type RuntimeCommandSandboxPolicyRootAuthority,
  type RuntimeCommandSandboxLaunch,
} from './runtime-command-broker-client'
import type { RuntimeCommandBrokerEnvelope } from './runtime-command-broker-protocol'
import {
  validateRuntimeCommandBackgroundedReceipt,
  validateRuntimeCommandExecutionId,
} from './runtime-command-execution-identity'
import {
  reconcileRuntimeCommandTerminalVersion,
  type RuntimeCommandBackgroundedReceipt,
  type RuntimeCommandExecutionLeaseBinding,
} from '@shared/commands/runtimeCommandExecutionIdentity'
import type {
  RuntimeCommandExecutionControlRecord,
  RuntimeCommandExecutionControlStore,
  RuntimeCommandExecutionControlTransitionPayload,
  RuntimeCommandExecutionControlEventType,
} from '../../sandbox/native/runtime-command-execution-control-store'
import type { RuntimeCommandTerminalSession } from './runtime-command-terminal-session'
import {
  isRuntimeCommandAuthorizationDeadlineCurrent,
  readRuntimeCommandSystemUptimeMs,
} from './runtime-command-authorization-deadline'

export type RuntimeCommandExecutionSupervisorErrorCode =
  'runtime_command_execution_handoff_receipt_invalid'

export class RuntimeCommandExecutionSupervisorError extends Error {
  readonly name = 'RuntimeCommandExecutionSupervisorError'

  constructor(readonly code: RuntimeCommandExecutionSupervisorErrorCode) {
    super(code)
  }
}

export interface RuntimeCommandExecutionSupervisorStartInput {
  commandId: string
  executionControl?: RuntimeCommandExecutionLeaseBinding
  executablePath: string
  targetExecutablePath: string
  argv: readonly string[]
  cwd: string
  /** Host-only one-shot approval deadline. Baseline requests omit it. */
  authorizationExpiresAtMs?: number
  authorizationExpiresAtUptimeMs?: number
  sandboxPolicyRootAuthorities?: readonly RuntimeCommandSandboxPolicyRootAuthority[]
  env: Readonly<Record<string, string>>
  /** Legacy callers bind one native duration to all three lifecycle budgets. */
  executionTimeoutMs?: number
  foregroundTimeoutMs?: number
  backgroundLeaseMs?: number
  hardSafetyTimeoutMs?: number
  deadlineAtMs: number
  maxOutputBytes: number
  sandboxLaunch?: RuntimeCommandSandboxLaunch
  /** Host-owned; omitted input is canonical closed-pipe execution. */
  terminalSession?: RuntimeCommandTerminalSession
}

export interface RuntimeCommandExecutionSupervisorAdoptInput {
  commandId: string
  executionId: string
  leaseTokenHash: string
  leaseEpoch: number
  controlVersion: number
  attachment: RuntimeCommandBrokerAttachment
}

export interface RuntimeCommandExecutionSupervisorErrorEvent {
  executionId: string
  reasonCode:
    | RuntimeCommandBrokerClientErrorCode
    | 'runtime_command_execution_attachment_unavailable'
}

export interface RuntimeCommandExecutionSupervisorEventMap {
  spawn_observed: RuntimeCommandBrokerSpawnObservedEvent
  terminal: RuntimeCommandBrokerTerminalFact
  owner_loss: RuntimeCommandBrokerOwnerLossEvent
  error: RuntimeCommandExecutionSupervisorErrorEvent
}

export interface RuntimeCommandExecutionAttachment {
  readonly commandId: string
  readonly executionId: string
  readonly targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly sandboxEvidence?: RuntimeCommandBrokerAttachment['sandboxEvidence']
  readonly terminalSession: RuntimeCommandTerminalSession
  readonly foregroundDeadlineAtMs?: number
  readonly hardSafetyDeadlineAtMs?: number
  readonly backgroundLeaseDeadlineAtMs?: number
  on<Event extends keyof RuntimeCommandExecutionSupervisorEventMap>(
    event: Event,
    listener: (value: RuntimeCommandExecutionSupervisorEventMap[Event]) => void,
  ): () => void
  write(input: string | Buffer): Promise<{ accepted: true }>
  writeStdin(input: string | Buffer): Promise<{ accepted: true }>
  closeStdin(): Promise<void>
  resizeTerminal(input: Readonly<{ columns: number; rows: number }>): Promise<void>
  terminate(input: { reasonCode: string; force: boolean }): Promise<RuntimeCommandBrokerEnvelope>
  extend(deadlineAtMs: number): Promise<RuntimeCommandBrokerEnvelope>
  extendBackgroundLease(deadlineAtMs: number): Promise<RuntimeCommandBrokerEnvelope>
  handoff(
    receipt: RuntimeCommandBackgroundedReceipt,
  ): ReturnType<RuntimeCommandBrokerAttachment['handoff']>
}

export type RuntimeCommandExecutionSupervisorStartResult =
  | {
      ok: true
      status: 'attached'
      attachment: RuntimeCommandExecutionAttachment
    }
  | {
      ok: false
      status: 'unavailable'
      commandId: string
      executionId?: string
      targetProcessSpawnState: 'not_started' | 'unknown'
      reasonCode: 'runtime_command_execution_supervisor_unavailable'
      cause:
        | 'lease_binding_missing'
        | 'lease_consumption_failed'
        | 'broker_client_failed'
        | 'recovered_attachment_invalid'
      brokerErrorCode?: RuntimeCommandBrokerClientErrorCode
    }

export interface RuntimeCommandExecutionSupervisor {
  start(
    input: RuntimeCommandExecutionSupervisorStartInput,
  ): Promise<RuntimeCommandExecutionSupervisorStartResult>
  adoptRecovered(
    input: RuntimeCommandExecutionSupervisorAdoptInput,
  ): RuntimeCommandExecutionSupervisorStartResult
}

export function createRuntimeCommandExecutionSupervisor(options: {
  client?: RuntimeCommandBrokerClient
  controlStore?: RuntimeCommandExecutionControlStore
  now?: () => string
  uptimeNow?: () => number
} = {}): RuntimeCommandExecutionSupervisor {
  const client = options.client ?? createRuntimeCommandBrokerClient()
  const recorder = options.controlStore
    ? createExecutionControlRecorder(options.controlStore, options.now)
    : undefined

  return {
    async start(input) {
      const binding = input.executionControl
      if (!binding) {
        return unavailable(input.commandId, 'not_started', 'lease_binding_missing')
      }

      const authorizationExpiresAtMs = input.authorizationExpiresAtMs
      const authorizationExpiresAtUptimeMs = input.authorizationExpiresAtUptimeMs
      if ((authorizationExpiresAtMs === undefined) !== (authorizationExpiresAtUptimeMs === undefined)) {
        return unavailable(
          input.commandId,
          'not_started',
          'broker_client_failed',
          binding.executionId,
          'runtime_command_broker_bootstrap_invalid',
        )
      }
      if (
        authorizationExpiresAtMs !== undefined
        && !isRuntimeCommandAuthorizationDeadlineCurrent({
          wallClockExpiresAtMs: authorizationExpiresAtMs,
          uptimeExpiresAtMs: authorizationExpiresAtUptimeMs,
          uptimeNowMs: (options.uptimeNow ?? readRuntimeCommandSystemUptimeMs)(),
        })
      ) {
        return unavailable(
          input.commandId,
          'not_started',
          'broker_client_failed',
          binding.executionId,
          'hbs_command_authorization_expired',
        )
      }

      let leaseToken: string
      try {
        leaseToken = binding.takeLeaseToken()
      } catch {
        return unavailable(
          input.commandId,
          'not_started',
          'lease_consumption_failed',
          binding.executionId,
        )
      }

      let brokerAttachment: RuntimeCommandBrokerAttachment
      try {
        const legacyTimeoutMs = input.executionTimeoutMs
        const foregroundTimeoutMs = input.foregroundTimeoutMs ?? legacyTimeoutMs
        const backgroundLeaseMs = input.backgroundLeaseMs ?? legacyTimeoutMs
        const hardSafetyTimeoutMs = input.hardSafetyTimeoutMs ?? legacyTimeoutMs
        if (
          foregroundTimeoutMs === undefined
          || backgroundLeaseMs === undefined
          || hardSafetyTimeoutMs === undefined
        ) throw new Error('runtime_command_lifecycle_deadline_unavailable')
        brokerAttachment = await client.start({
          commandId: input.commandId,
          executionId: binding.executionId,
          leaseToken,
          leaseEpoch: binding.leaseEpoch,
          executablePath: input.executablePath,
          targetExecutablePath: input.targetExecutablePath,
          argv: input.argv,
          cwd: input.cwd,
          ...(authorizationExpiresAtMs === undefined
            ? {}
            : { authorizationExpiresAtMs, authorizationExpiresAtUptimeMs }),
          ...(input.sandboxPolicyRootAuthorities === undefined
            ? {}
            : { sandboxPolicyRootAuthorities: input.sandboxPolicyRootAuthorities }),
          env: input.env,
          foregroundTimeoutMs,
          backgroundLeaseMs,
          hardSafetyTimeoutMs,
          deadlineAtMs: input.deadlineAtMs,
          maxOutputBytes: input.maxOutputBytes,
          sandboxLaunch: input.sandboxLaunch,
          terminalSession: input.terminalSession,
        })
      } catch (error) {
        return unavailable(
          input.commandId,
          brokerStartFailureState(error),
          'broker_client_failed',
          binding.executionId,
          brokerErrorCode(error),
        )
      }

      if (
        brokerAttachment.commandId !== input.commandId
        || brokerAttachment.executionId !== binding.executionId
        || brokerAttachment.leaseTokenHash !== binding.leaseTokenHash
        || brokerAttachment.leaseEpoch !== binding.leaseEpoch
      ) {
        brokerAttachment.shutdownOwner()
        return unavailable(
          input.commandId,
          'unknown',
          'broker_client_failed',
          binding.executionId,
        )
      }

      try {
        return {
          ok: true,
          status: 'attached',
          attachment: createStableAttachment(brokerAttachment, recorder),
        }
      } catch {
        brokerAttachment.shutdownOwner()
        return unavailable(
          input.commandId,
          'unknown',
          'broker_client_failed',
          binding.executionId,
        )
      }
    },

    adoptRecovered(input) {
      let executionId: string | undefined
      try {
        executionId = validateRuntimeCommandExecutionId(input.executionId)
      } catch {
        // Keep the stable typed execution id optional in the fail-closed result.
      }
      try {
        input.attachment.shutdownOwner()
      } catch {
        // Recovery has no PID/process fallback and cannot manufacture truth.
      }
      // Local process control authority never crosses a Host lifetime. Keep
      // this legacy interface fail-closed so no future caller can bypass the
      // receipt-only control-plane recovery boundary.
      return unavailable(
        input.commandId,
        'unknown',
        'recovered_attachment_invalid',
        executionId,
      )
    },
  }
}

let sharedRuntimeCommandExecutionSupervisor: RuntimeCommandExecutionSupervisor | undefined

export function getRuntimeCommandExecutionSupervisor(): RuntimeCommandExecutionSupervisor | undefined {
  return sharedRuntimeCommandExecutionSupervisor
}

export function setRuntimeCommandExecutionSupervisor(
  supervisor: RuntimeCommandExecutionSupervisor | undefined,
): void {
  sharedRuntimeCommandExecutionSupervisor = supervisor
}

function createStableAttachment(
  brokerAttachment: RuntimeCommandBrokerAttachment,
  recorder?: RuntimeCommandExecutionControlRecorder,
): RuntimeCommandExecutionAttachment {
  const events = new EventEmitter()
  events.on('error', () => undefined)
  let terminalObservation = brokerAttachment.terminalFact
  let spawnObservation = brokerAttachment.spawnObservedFact
  let ownerLossObservation: RuntimeCommandExecutionSupervisorEventMap['owner_loss'] | undefined
  let terminalRecorded = false
  let durableControlMutationActive = false
  const deferredTerminalObservations: RuntimeCommandBrokerTerminalFact[] = []
  const durableControlMutationQueue: Array<Readonly<{
    operation: () => Promise<unknown>
    resolve(value: unknown): void
    reject(reason: unknown): void
  }>> = []
  if (recorder && spawnObservation) {
    recorder.observeSpawn(spawnObservation)
  }
  if (recorder && terminalObservation) {
    recorder.observeTerminal(terminalObservation)
    terminalRecorded = true
  }
  let factChannelFailed = false
  const failControlChannel = () => {
    if (factChannelFailed) return
    factChannelFailed = true
    brokerAttachment.shutdownOwner()
    events.emit('error', {
      executionId: brokerAttachment.executionId,
      reasonCode: 'runtime_command_execution_attachment_unavailable',
    } satisfies RuntimeCommandExecutionSupervisorErrorEvent)
    ownerLossObservation = {
      executionId: brokerAttachment.executionId,
      observation: 'unknown',
      reasonCode: 'runtime_command_broker_owner_lost',
    }
    events.emit('owner_loss', ownerLossObservation)
  }
  const observeTerminal = (value: RuntimeCommandBrokerTerminalFact) => {
    if (factChannelFailed) return
    try {
      if (!terminalRecorded) {
        recorder?.observeTerminal(value)
        terminalRecorded = true
      }
      terminalObservation = value
      events.emit('terminal', value)
    } catch {
      failControlChannel()
    }
  }
  const flushDeferredTerminals = () => {
    if (durableControlMutationActive || factChannelFailed) return
    for (const terminal of deferredTerminalObservations.splice(0)) {
      observeTerminal(terminal)
      if (factChannelFailed) break
    }
  }
  const drainDurableControlMutationQueue = () => {
    if (durableControlMutationActive) return
    if (factChannelFailed) {
      for (const queued of durableControlMutationQueue.splice(0)) {
        queued.reject(new Error('runtime_command_execution_attachment_unavailable'))
      }
      return
    }
    const next = durableControlMutationQueue.shift()
    if (!next) return
    durableControlMutationActive = true
    void (async () => {
      try {
        if (terminalObservation) throw new Error('sandbox_command_not_running')
        next.resolve(await next.operation())
      } catch (error) {
        next.reject(error)
      } finally {
        durableControlMutationActive = false
        // A terminal delivered with this transaction is causally after its
        // accepted control envelope. Persist that terminal before the next
        // queued mutation is allowed to inspect or advance local control.
        flushDeferredTerminals()
        drainDurableControlMutationQueue()
      }
    })()
  }
  const withDurableControlMutation = <Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> => new Promise<Result>((resolve, reject) => {
    if (factChannelFailed) {
      reject(new Error('runtime_command_execution_attachment_unavailable'))
      return
    }
    durableControlMutationQueue.push({
      operation,
      resolve: (value) => resolve(value as Result),
      reject,
    })
    drainDurableControlMutationQueue()
  })
  brokerAttachment.on('spawn_observed', (value) => {
    const spawn = value as RuntimeCommandBrokerSpawnObservedEvent
    if (factChannelFailed || terminalRecorded || spawn.brokerEventSequence === spawnObservation?.brokerEventSequence) return
    try {
      spawnObservation = spawn
      recorder?.observeSpawn(spawnObservation)
      events.emit('spawn_observed', spawnObservation)
    } catch {
      failControlChannel()
    }
  })
  brokerAttachment.on('terminal', (value) => {
    if (factChannelFailed || terminalRecorded) return
    const terminal = value as RuntimeCommandBrokerTerminalFact
    if (recorder && durableControlMutationActive) {
      deferredTerminalObservations.push(terminal)
      return
    }
    observeTerminal(terminal)
  })
  brokerAttachment.on('owner_loss', (value) => {
    if (factChannelFailed) return
    try {
      recorder?.observeOwnerLoss(brokerAttachment.executionId)
    } catch {
      // Loss of durable control is itself unknown; still project only unknown ownership.
    }
    ownerLossObservation = value as RuntimeCommandExecutionSupervisorEventMap['owner_loss']
    events.emit('owner_loss', value)
  })
  brokerAttachment.on('error', (value) => events.emit('error', {
    executionId: brokerAttachment.executionId,
    reasonCode: brokerErrorCode(value) ?? 'runtime_command_execution_attachment_unavailable',
  } satisfies RuntimeCommandExecutionSupervisorErrorEvent))

  return Object.freeze({
    commandId: brokerAttachment.commandId,
    executionId: brokerAttachment.executionId,
    get targetProcessSpawnState() {
      return brokerAttachment.targetProcessSpawnState
    },
    stdout: brokerAttachment.stdout,
    stderr: brokerAttachment.stderr,
    get sandboxEvidence() {
      return brokerAttachment.sandboxEvidence
    },
    terminalSession: brokerAttachment.terminalSession,
    get foregroundDeadlineAtMs() {
      return brokerAttachment.foregroundDeadlineAtMs
    },
    get hardSafetyDeadlineAtMs() {
      return brokerAttachment.hardSafetyDeadlineAtMs
    },
    get backgroundLeaseDeadlineAtMs() {
      return brokerAttachment.backgroundLeaseDeadlineAtMs
    },
    on<Event extends keyof RuntimeCommandExecutionSupervisorEventMap>(
      event: Event,
      listener: (value: RuntimeCommandExecutionSupervisorEventMap[Event]) => void,
    ) {
      const untypedListener = listener as (value: unknown) => void
      events.on(event, untypedListener)
      const replay = event === 'spawn_observed'
        ? spawnObservation
        : event === 'terminal'
          ? terminalObservation
          : event === 'owner_loss'
            ? ownerLossObservation
            : undefined
      if (replay) {
        queueMicrotask(() => {
          if (events.listeners(event).includes(untypedListener)) untypedListener(replay)
        })
      }
      return () => events.off(event, untypedListener)
    },
    write(input: string | Buffer) {
      return brokerAttachment.writeStdin(input)
    },
    writeStdin(input: string | Buffer) {
      return brokerAttachment.writeStdin(input)
    },
    closeStdin() {
      return brokerAttachment.closeStdin()
    },
    resizeTerminal(input: Readonly<{ columns: number; rows: number }>) {
      return brokerAttachment.resizeTerminal(input)
    },
    async terminate(input: { reasonCode: string; force: boolean }) {
      if (!recorder) return brokerAttachment.terminate(input)
      return withDurableControlMutation(async () => {
        const requested = recorder.requestTermination(
          brokerAttachment.executionId,
          input.reasonCode,
        )
        const accepted = await brokerAttachment.terminate(input)
        recorder.confirmControlVersion(accepted, requested.version)
        return accepted
      })
    },
    async extend(deadlineAtMs: number) {
      if (!recorder) return brokerAttachment.extendBackgroundLease(deadlineAtMs)
      return withDurableControlMutation(async () => {
        const accepted = await brokerAttachment.extendBackgroundLease(deadlineAtMs)
        recorder.recordLeaseExtended(accepted, deadlineAtMs)
        return accepted
      })
    },
    async extendBackgroundLease(deadlineAtMs: number) {
      if (!recorder) return brokerAttachment.extendBackgroundLease(deadlineAtMs)
      return withDurableControlMutation(async () => {
        const accepted = await brokerAttachment.extendBackgroundLease(deadlineAtMs)
        recorder.recordLeaseExtended(accepted, deadlineAtMs)
        return accepted
      })
    },
    async handoff(receipt: RuntimeCommandBackgroundedReceipt) {
      let committed: RuntimeCommandBackgroundedReceipt
      try {
        committed = validateRuntimeCommandBackgroundedReceipt(receipt)
        if (committed.commandId !== brokerAttachment.commandId) throw new Error('command mismatch')
      } catch {
        throw new RuntimeCommandExecutionSupervisorError(
          'runtime_command_execution_handoff_receipt_invalid',
        )
      }
      if (!recorder) return brokerAttachment.handoff(committed)
      return withDurableControlMutation(async () => {
        const requested = recorder.requestBackgroundHandoff(
          brokerAttachment.executionId,
          committed,
        )
        const accepted = await brokerAttachment.handoff(committed)
        recorder.commitBackgroundHandoff(accepted, committed, requested.version)
        return accepted
      })
    },
  })
}

interface RuntimeCommandExecutionControlRecorder {
  observeSpawn(event: RuntimeCommandBrokerSpawnObservedEvent): void
  requestBackgroundHandoff(
    executionId: string,
    receipt: RuntimeCommandBackgroundedReceipt,
  ): RuntimeCommandExecutionControlRecord
  commitBackgroundHandoff(
    accepted: RuntimeCommandBrokerEnvelope,
    receipt: RuntimeCommandBackgroundedReceipt,
    expectedVersion: number,
  ): RuntimeCommandExecutionControlRecord
  requestTermination(executionId: string, reasonCode: string): RuntimeCommandExecutionControlRecord
  confirmControlVersion(envelope: RuntimeCommandBrokerEnvelope, expectedVersion: number): void
  recordLeaseExtended(envelope: RuntimeCommandBrokerEnvelope, deadlineAtMs: number): void
  observeTerminal(
    envelope: RuntimeCommandBrokerTerminalFact,
  ): void
  observeOwnerLoss(executionId: string): void
}

function createExecutionControlRecorder(
  store: RuntimeCommandExecutionControlStore,
  nowInput?: () => string,
): RuntimeCommandExecutionControlRecorder {
  const now = nowInput ?? (() => new Date().toISOString())

  const current = (executionId: string): RuntimeCommandExecutionControlRecord => {
    const value = store.getByExecutionId(executionId)
    if (!value) throw new Error('runtime_command_execution_control_not_found')
    return value
  }
  const append = (
    executionId: string,
    expectedVersion: number,
    eventType: Exclude<RuntimeCommandExecutionControlEventType, 'reserved'>,
    payload: RuntimeCommandExecutionControlTransitionPayload,
  ): RuntimeCommandExecutionControlRecord => store.append({
    executionId,
    expectedVersion,
    eventType,
    payload,
    observedAt: normalizeControlTimestamp(now()),
  }).control
  const assertIdentity = (
    envelope: Pick<
      RuntimeCommandBrokerEnvelope,
      'commandId' | 'executionId' | 'leaseTokenHash' | 'leaseEpoch' | 'controlVersion'
    >,
    control: RuntimeCommandExecutionControlRecord,
    leaseEpoch = control.leaseEpoch,
  ) => {
    if (
      envelope.commandId !== control.commandId
      || envelope.executionId !== control.executionId
      || envelope.leaseTokenHash !== control.leaseTokenSha256
      || envelope.leaseEpoch !== leaseEpoch
      || !Number.isSafeInteger(envelope.controlVersion)
    ) {
      throw new Error('runtime_command_execution_control_identity_mismatch')
    }
  }

  const recorder: RuntimeCommandExecutionControlRecorder = {
    observeSpawn(event) {
      const control = current(event.executionId)
      assertIdentity(event, control)
      if (
        control.state === 'foreground_owned'
        && control.version === event.controlVersion
        && control.leaseExpiresAt === requireLeaseDeadlineTimestamp(
          event.hardSafetyDeadlineAtMs,
        )
      ) return
      if (control.state !== 'reserved' || event.controlVersion !== control.version + 1) {
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
      const observed = append(
        control.executionId,
        control.version,
        'target_spawn_observed',
          {
            targetProcessSpawnState: 'started',
            leaseExpiresAt: requireLeaseDeadlineTimestamp(event.hardSafetyDeadlineAtMs),
          },
      )
      if (observed.version !== event.controlVersion) {
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
    },
    requestBackgroundHandoff(executionId, receipt) {
      const control = current(executionId)
      if (control.state !== 'foreground_owned') {
        throw new Error('runtime_command_execution_control_invalid_transition')
      }
      return append(control.executionId, control.version, 'background_handoff_requested', {
        backgroundCommitReceipt: receipt,
        targetProcessSpawnState: 'started',
      })
    },
    commitBackgroundHandoff(accepted, receipt, expectedVersion) {
      const control = current(accepted.executionId)
      const backgroundLeaseDeadlineAtMs = accepted.type === 'control_accepted'
        ? accepted.backgroundLeaseDeadlineAtMs
        : undefined
      if (
        accepted.commandId !== control.commandId
        || accepted.executionId !== control.executionId
        || accepted.leaseTokenHash !== control.leaseTokenSha256
        || accepted.type !== 'control_accepted'
        || accepted.requestType !== 'handoff_commit'
        || accepted.ownershipState !== 'background_owned'
        || accepted.state !== 'background_owned'
        || accepted.observation !== 'handoff_committed'
        || expectedVersion !== control.version
        || accepted.controlVersion !== control.version + 1
        || accepted.leaseEpoch !== control.leaseEpoch + 1
        || !Number.isSafeInteger(backgroundLeaseDeadlineAtMs)
        || backgroundLeaseDeadlineAtMs! <= 0
        || accepted.deadlineAtMs !== backgroundLeaseDeadlineAtMs
      ) {
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
      const committed = append(control.executionId, control.version, 'background_handoff_committed', {
        backgroundCommitReceipt: receipt,
        targetProcessSpawnState: 'started',
        leaseEpoch: accepted.leaseEpoch,
        leaseExpiresAt: requireLeaseDeadlineTimestamp(backgroundLeaseDeadlineAtMs),
      })
      if (committed.version !== accepted.controlVersion) {
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
      return committed
    },
    requestTermination(executionId, reasonCode) {
      const control = current(executionId)
      if (!['foreground_owned', 'handoff_pending', 'background_owned'].includes(control.state)) {
        throw new Error('runtime_command_execution_control_invalid_transition')
      }
      return append(control.executionId, control.version, 'termination_requested', {
        targetProcessSpawnState: control.targetProcessSpawnState,
        reasonCode,
      })
    },
    confirmControlVersion(envelope, expectedVersion) {
      const control = current(envelope.executionId)
      assertIdentity(envelope, control)
      if (
        envelope.type !== 'control_accepted'
        || envelope.requestType !== 'terminate'
        || envelope.controlVersion !== expectedVersion
        || control.version !== expectedVersion
        || control.state !== 'termination_requested'
      ) {
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
    },
    recordLeaseExtended(envelope, deadlineAtMs) {
      const control = current(envelope.executionId)
      assertIdentity(envelope, control)
      if (
        envelope.type !== 'control_accepted'
        || envelope.requestType !== 'extend_lease'
        || envelope.controlVersion !== control.version + 1
        || envelope.deadlineAtMs !== deadlineAtMs
        || envelope.backgroundLeaseDeadlineAtMs !== deadlineAtMs
      ) {
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
      const extended = append(control.executionId, control.version, 'lease_extended', {
        leaseExpiresAt: requireLeaseDeadlineTimestamp(deadlineAtMs),
      })
      if (extended.version !== envelope.controlVersion) {
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
    },
    observeTerminal(envelope) {
      let control = current(envelope.executionId)
      const reconciled = reconcileRuntimeCommandTerminalVersion(control, envelope)
      assertIdentity(envelope, control, reconciled?.leaseEpoch)
      if (!reconciled && control.version === envelope.controlVersion) {
        const exactKnown = control.state === 'settled'
          && control.finalStateKnown
          && envelope.finalStateKnown
        const exactUnknown = control.state === 'unknown'
          && !control.finalStateKnown
          && !envelope.finalStateKnown
        if (exactKnown || exactUnknown) return
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
      while (!reconciled && control.version + 1 < envelope.controlVersion) {
        if (
          control.state === 'reserved'
          && envelope.targetProcessSpawnState === 'started'
        ) {
          // A terminal receipt has no authenticated armed deadline. Never
          // manufacture a durable live lease without target_started evidence.
          throw new Error('runtime_command_execution_control_deadline_invalid')
        }
        if (
          ['foreground_owned', 'handoff_pending', 'background_owned'].includes(control.state)
          && envelope.targetProcessSpawnState !== 'not_started'
        ) {
          control = append(control.executionId, control.version, 'termination_requested', {
            targetProcessSpawnState: control.targetProcessSpawnState,
            reasonCode: envelope.reasonCode,
          })
          continue
        }
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
      if (!reconciled && envelope.controlVersion !== control.version + 1) {
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
      const observed = envelope.finalStateKnown
        && envelope.ownershipState === 'settled'
        && envelope.observation === 'terminal_observed'
        ? append(control.executionId, control.version, 'settled', {
            targetProcessSpawnState: envelope.targetProcessSpawnState,
            finalStateKnown: true,
            ...reconciled,
            reasonCode: envelope.reasonCode,
            exitCode: envelope.exitCode,
            signal: envelope.signal,
          })
        : append(control.executionId, control.version, 'marked_unknown', {
            targetProcessSpawnState: 'unknown',
            finalStateKnown: false,
            ...reconciled,
            reasonCode: envelope.reasonCode,
          })
      if (observed.version !== control.version + 1) {
        throw new Error('runtime_command_execution_control_version_mismatch')
      }
    },
    observeOwnerLoss(executionId) {
      const control = current(executionId)
      if (control.finalStateKnown || control.state === 'unknown') return
      append(control.executionId, control.version, 'marked_unknown', {
        targetProcessSpawnState: 'unknown',
        finalStateKnown: false,
        reasonCode: 'runtime_command_execution_recovery_unknown',
      })
    },
  }
  return recorder
}

function requireLeaseDeadlineTimestamp(value: number | undefined): string {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new Error('runtime_command_execution_control_deadline_invalid')
  }
  try {
    return new Date(value as number).toISOString()
  } catch {
    throw new Error('runtime_command_execution_control_deadline_invalid')
  }
}

function normalizeControlTimestamp(value: string): string {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) throw new Error('runtime_command_execution_control_timestamp_invalid')
  return new Date(timestamp).toISOString()
}

function unavailable(
  commandId: string,
  targetProcessSpawnState: 'not_started' | 'unknown',
  cause: Extract<
  RuntimeCommandExecutionSupervisorStartResult,
  { ok: false }
  >['cause'],
  executionId?: string,
  errorCode?: RuntimeCommandBrokerClientErrorCode,
): Extract<RuntimeCommandExecutionSupervisorStartResult, { ok: false }> {
  return Object.freeze({
    ok: false,
    status: 'unavailable',
    commandId,
    ...(executionId ? { executionId } : {}),
    targetProcessSpawnState,
    reasonCode: 'runtime_command_execution_supervisor_unavailable',
    cause,
    ...(errorCode ? { brokerErrorCode: errorCode } : {}),
  })
}

function brokerErrorCode(error: unknown): RuntimeCommandBrokerClientErrorCode | undefined {
  return error instanceof RuntimeCommandBrokerClientError ? error.code : undefined
}

function brokerStartFailureState(
  error: unknown,
): 'not_started' | 'unknown' {
  if (!(error instanceof RuntimeCommandBrokerClientError)) return 'unknown'
  if (error.targetProcessSpawnState) return error.targetProcessSpawnState
  return error.code === 'runtime_command_broker_bootstrap_invalid'
    ? 'not_started'
    : 'unknown'
}
