// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'events'
import { PassThrough, Writable } from 'stream'
import type { RuntimeCommandBackgroundedReceipt } from '@shared/commands/runtimeCommandExecutionIdentity'
import type { RuntimeCommandBrokerEnvelope } from './runtime-command-broker-protocol'
import {
  normalizeRuntimeCommandTerminalSession,
  type RuntimeCommandTerminalSession,
} from './runtime-command-terminal-session'
import type { RuntimeCommandBrokerTerminalFact } from './runtime-command-broker-client'
import type {
  RuntimeCommandExecutionAttachment,
  RuntimeCommandExecutionSupervisor,
  RuntimeCommandExecutionSupervisorStartInput,
  RuntimeCommandExecutionSupervisorStartResult,
} from './runtime-command-execution-supervisor'
import {
  RuntimeCommandBrokerClientError,
  type RuntimeCommandBrokerClientErrorCode,
} from './runtime-command-broker-client'

export type RuntimeCommandBrokerChildAdapterFailureCause = Extract<
  RuntimeCommandExecutionSupervisorStartResult,
  { ok: false }
>['cause']

export class RuntimeCommandBrokerChildAdapterError extends Error {
  readonly name = 'RuntimeCommandBrokerChildAdapterError'

  constructor(
    readonly code: string,
    readonly cause?: RuntimeCommandBrokerChildAdapterFailureCause,
    readonly brokerErrorCode?: RuntimeCommandBrokerClientErrorCode,
  ) {
    super(code)
  }
}

export interface RuntimeCommandBrokerChildAdapter extends EventEmitter {
  readonly brokerOwned: true
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly stdin: Writable
  readonly terminalSession: RuntimeCommandTerminalSession
  readonly executionId?: string
  readonly targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  readonly brokerTerminationConfirmed: boolean
  readonly terminalReasonCode?: string
  readonly terminalFinalStateKnown?: boolean
  readonly terminalOutputBytes?: number
  readonly terminalOutputTruncated?: boolean
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly killed: boolean
  ready(): Promise<void>
  dispose(): void
  kill(signal: NodeJS.Signals | number | undefined, reasonCode: string): boolean
  requestTermination(input: { reasonCode: string; force: boolean }): Promise<RuntimeCommandBrokerEnvelope>
  closeStdin(): Promise<void>
  resizeTerminal(input: Readonly<{ columns: number; rows: number }>): Promise<void>
  extendBackgroundLease(deadlineAtMs: number): Promise<RuntimeCommandBrokerEnvelope>
  handoff(receipt: RuntimeCommandBackgroundedReceipt): Promise<{
    executionId: string
    ownershipState: 'background_owned'
    leaseEpoch: number
  }>
}

export function createRuntimeCommandBrokerChildAdapter(input: {
  supervisor: RuntimeCommandExecutionSupervisor
  start: RuntimeCommandExecutionSupervisorStartInput
}): RuntimeCommandBrokerChildAdapter {
  return new BrokerOwnedChildAdapter({ start: input })
}

export function createRuntimeCommandBrokerChildAdapterFromAttachment(
  attachment: RuntimeCommandExecutionAttachment,
): RuntimeCommandBrokerChildAdapter {
  return new BrokerOwnedChildAdapter({ attachment })
}

class BrokerOwnedChildAdapter extends EventEmitter implements RuntimeCommandBrokerChildAdapter {
  readonly brokerOwned = true as const
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  readonly terminalSession: RuntimeCommandTerminalSession
  executionId?: string
  targetProcessSpawnState: 'not_started' | 'started' | 'unknown' = 'not_started'
  brokerTerminationConfirmed = false
  terminalReasonCode?: string
  terminalFinalStateKnown?: boolean
  terminalOutputBytes?: number
  terminalOutputTruncated?: boolean
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  killed = false
  private attachment?: RuntimeCommandExecutionAttachment
  private drainingAttachment?: RuntimeCommandExecutionAttachment
  private readonly attachmentUnsubscribers: Array<() => void> = []
  private firstTerminationReasonCode?: string
  private terminalObservationHandled = false
  private disposed = false
  private controlRevoked = false
  private readonly readyPromise: Promise<void>

  constructor(input:
    | {
        start: {
          supervisor: RuntimeCommandExecutionSupervisor
          start: RuntimeCommandExecutionSupervisorStartInput
        }
        attachment?: never
      }
    | {
        start?: never
        attachment: RuntimeCommandExecutionAttachment
      }
  ) {
    super()
    this.on('error', () => undefined)
    this.terminalSession = input.attachment
      ? input.attachment.terminalSession
      : normalizeRuntimeCommandTerminalSession(input.start.start.terminalSession)
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        void this.readyPromise
          .then(() => this.requireAttachment().write(Buffer.from(chunk)))
          .then(() => callback(), (error) => callback(runtimeCommandBrokerStdinWriteError(error)))
      },
      final: (callback) => {
        void this.closeStdin()
          .then(() => callback(), (error) => callback(runtimeCommandBrokerStdinWriteError(error)))
      },
    })
    // Callers receive write failures through their per-write callback. Keep the
    // Writable's mandatory error event from becoming an uncaught Main-process
    // exception after that same typed callback has already settled.
    this.stdin.on('error', () => undefined)
    this.readyPromise = input.attachment
      ? this.attach(input.attachment)
      : this.start(input.start)
  }

  ready(): Promise<void> {
    return this.readyPromise
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.controlRevoked = true
    this.revokeAttachmentControl()
    this.removeAllListeners()
  }

  private revokeAttachmentControl(options: { preserveOutput?: boolean } = {}): RuntimeCommandExecutionAttachment | undefined {
    for (const unsubscribe of this.attachmentUnsubscribers.splice(0)) {
      try {
        unsubscribe()
      } catch {
        // The transient main-process projection is already being revoked.
      }
    }
    const attachment = this.attachment
    this.attachment = undefined
    this.stdin.destroy()
    if (options.preserveOutput && attachment) {
      this.drainingAttachment = attachment
      return attachment
    }
    const outputAttachment = attachment ?? this.drainingAttachment
    if (outputAttachment) {
      outputAttachment.stdout.unpipe(this.stdout)
      outputAttachment.stderr.unpipe(this.stderr)
    }
    this.drainingAttachment = undefined
    this.stdout.end()
    this.stderr.end()
    return attachment
  }

  kill(signal: NodeJS.Signals | number | undefined, reasonCode: string): boolean {
    if (this.controlRevoked) return false
    const force = signal === 'SIGKILL' || signal === 9
    this.killed = true
    void this.requestTermination({ reasonCode, force })
      .catch(() => undefined)
    return true
  }

  requestTermination(input: { reasonCode: string; force: boolean }): Promise<RuntimeCommandBrokerEnvelope> {
    const reasonCode = this.firstTerminationReasonCode ?? input.reasonCode
    this.firstTerminationReasonCode = reasonCode
    return this.readyPromise.then(() => this.requireAttachment().terminate({
      reasonCode,
      force: input.force,
    }))
  }

  closeStdin(): Promise<void> {
    return this.readyPromise.then(() => this.requireAttachment().closeStdin())
  }

  resizeTerminal(input: Readonly<{ columns: number; rows: number }>): Promise<void> {
    return this.readyPromise.then(() => this.requireAttachment().resizeTerminal(input))
  }

  extendBackgroundLease(deadlineAtMs: number): Promise<RuntimeCommandBrokerEnvelope> {
    return this.readyPromise.then(() => this.requireAttachment().extend(deadlineAtMs))
  }

  handoff(receipt: RuntimeCommandBackgroundedReceipt) {
    return this.readyPromise.then(() => this.requireAttachment().handoff(receipt))
  }

  private async start(input: {
    supervisor: RuntimeCommandExecutionSupervisor
    start: RuntimeCommandExecutionSupervisorStartInput
  }): Promise<void> {
    const result = await input.supervisor.start(input.start)
    if (!result.ok) {
      this.controlRevoked = true
      this.targetProcessSpawnState = result.targetProcessSpawnState
      const error = new RuntimeCommandBrokerChildAdapterError(
        result.reasonCode,
        result.cause,
        result.brokerErrorCode,
      )
      queueMicrotask(() => {
        this.emit('error', error)
        if (result.targetProcessSpawnState === 'not_started') {
          this.stdout.end()
          this.stderr.end()
          this.emit('close', null, null)
        } else {
          this.drainAttachmentOutput(undefined, () => {
            if (this.disposed) return
            this.emit('broker_owner_loss', {
              executionId: result.executionId,
              observation: 'unknown',
              reasonCode: result.reasonCode,
            })
          })
        }
      })
      return
    }

    const attachment = result.attachment
    await this.attach(attachment)
  }

  private async attach(attachment: RuntimeCommandExecutionAttachment): Promise<void> {
    if (this.disposed) return
    this.attachment = attachment
    this.executionId = attachment.executionId
    this.targetProcessSpawnState = attachment.targetProcessSpawnState
    attachment.stdout.pipe(this.stdout, { end: false })
    attachment.stderr.pipe(this.stderr, { end: false })
    this.attachmentUnsubscribers.push(attachment.on('spawn_observed', (event) => {
      if (this.disposed) return
      if (this.targetProcessSpawnState === 'started') return
      this.targetProcessSpawnState = 'started'
      this.emit('spawn', event)
    }))
    // A stable attachment can already represent a process that started and then
    // exited before the renderer-side child adapter subscribed. Queue the spawn
    // projection before subscribing to terminal replay so consumers always see
    // prepared -> spawn_observed -> settled in that order.
    if (attachment.targetProcessSpawnState === 'started') {
      queueMicrotask(() => {
        if (this.disposed || this.terminalObservationHandled) return
        this.emit('spawn', {
          executionId: attachment.executionId,
          targetProcessSpawnState: 'started',
        })
      })
    }
    this.attachmentUnsubscribers.push(attachment.on('terminal', (event) => this.observeTerminal(event)))
    this.attachmentUnsubscribers.push(attachment.on('owner_loss', (event) => {
      if (this.disposed) return
      this.targetProcessSpawnState = 'unknown'
      this.controlRevoked = true
      const ownerLossAttachment = this.revokeAttachmentControl({ preserveOutput: true })
      this.drainAttachmentOutput(ownerLossAttachment, () => {
        if (this.disposed) return
        this.emit('broker_owner_loss', event)
      })
    }))
    this.attachmentUnsubscribers.push(attachment.on('error', (event) => {
      if (this.disposed) return
      this.emit('error', new RuntimeCommandBrokerChildAdapterError(event.reasonCode))
    }))
  }

  private observeTerminal(
    event: RuntimeCommandBrokerTerminalFact,
  ): void {
    if (this.disposed || this.terminalObservationHandled) return
    this.terminalObservationHandled = true
    this.targetProcessSpawnState = event.targetProcessSpawnState
    this.terminalFinalStateKnown = event.finalStateKnown
    this.brokerTerminationConfirmed = event.finalStateKnown
    this.terminalReasonCode = event.reasonCode
    this.terminalOutputBytes = event.outputBytes
    this.terminalOutputTruncated = event.outputTruncated
    this.exitCode = event.exitCode
    this.signalCode = normalizeSignal(event.signal)
    this.controlRevoked = true
    if (!event.finalStateKnown || event.targetProcessSpawnState === 'unknown') {
      const terminalAttachment = this.revokeAttachmentControl({ preserveOutput: true })
      this.drainAttachmentOutput(terminalAttachment, () => {
        if (this.disposed) return
        this.emit('broker_owner_loss', {
          executionId: event.executionId,
          observation: 'unknown',
          reasonCode: event.reasonCode,
        })
      })
      return
    }
    // A broker terminal frame is ordered after all output frames, but those
    // frames may still be buffered on the readable side of the attachment
    // PassThrough streams while the evidence writer applies backpressure.
    // Writable `drain` is not proof that this readable tail reached the child
    // adapter. Keep both pipes attached until their sources emit `end`, then
    // end and drain the adapter streams before publishing child close.
    const terminalAttachment = this.revokeAttachmentControl({ preserveOutput: true })
    this.drainAttachmentOutput(terminalAttachment, () => {
      if (this.disposed) return
      this.emit('exit', this.exitCode, this.signalCode)
      this.emit('close', this.exitCode, this.signalCode)
    })
  }

  private drainAttachmentOutput(
    terminalAttachment: RuntimeCommandExecutionAttachment | undefined,
    onDrained: () => void,
  ): void {
    let pendingStreams = 0
    let drainPublished = false
    const publishDrain = () => {
      if (drainPublished || pendingStreams !== 0) return
      drainPublished = true
      if (terminalAttachment) {
        terminalAttachment.stdout.unpipe(this.stdout)
        terminalAttachment.stderr.unpipe(this.stderr)
      }
      if (this.drainingAttachment === terminalAttachment) {
        this.drainingAttachment = undefined
      }
      onDrained()
    }
    const streamPairs = [
      { source: terminalAttachment?.stdout, destination: this.stdout },
      { source: terminalAttachment?.stderr, destination: this.stderr },
    ] as const
    for (const { source, destination } of streamPairs) {
      if (destination.readableEnded) continue
      pendingStreams += 1
      destination.once('end', () => {
        pendingStreams -= 1
        publishDrain()
      })
      let destinationEnded = false
      const endDestination = () => {
        if (destinationEnded) return
        destinationEnded = true
        destination.end()
      }
      if (!source || source.readableEnded) {
        endDestination()
      } else {
        source.once('end', endDestination)
        // A destroyed source cannot produce more output. Avoid permanently
        // withholding terminal publication if transport teardown closes it
        // without a normal readable `end`.
        source.once('close', endDestination)
      }
    }
    publishDrain()
  }

  private requireAttachment(): RuntimeCommandExecutionAttachment {
    if (this.disposed || !this.attachment) {
      throw new RuntimeCommandBrokerChildAdapterError('runtime_command_execution_attachment_unavailable')
    }
    return this.attachment
  }
}

function runtimeCommandBrokerStdinWriteError(error: unknown): RuntimeCommandBrokerChildAdapterError {
  if (error instanceof RuntimeCommandBrokerChildAdapterError) return error
  if (error instanceof RuntimeCommandBrokerClientError) {
    return new RuntimeCommandBrokerChildAdapterError(error.code, undefined, error.code)
  }
  return new RuntimeCommandBrokerChildAdapterError('runtime_command_execution_attachment_unavailable')
}

function normalizeSignal(value: string | null): NodeJS.Signals | null {
  return value && /^SIG[A-Z0-9]+$/.test(value) ? value as NodeJS.Signals : null
}
