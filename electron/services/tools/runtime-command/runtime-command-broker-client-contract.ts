// SPDX-License-Identifier: MPL-2.0
import type { Stats } from 'fs'
import type { Duplex, PassThrough, Readable, Writable } from 'stream'

import type {
  RuntimeCommandBackgroundedReceipt,
} from '@shared/commands/runtimeCommandExecutionIdentity'
import type { RuntimeCommandFilesystemIdentity } from '@shared/commands/runtimeCommandResolvedInvocation'
import type {
  RuntimeCommandBrokerEnvelope,
  RuntimeCommandBrokerObservation,
  RuntimeCommandBrokerOwnershipState,
  RuntimeCommandBrokerTerminalPayload,
  RuntimeCommandSandboxEvidence,
} from './runtime-command-broker-protocol'
import type { RuntimeCommandBrokerWorkerAuthority } from './runtime-command-native-bundle-authority'
import type { RuntimeCommandTerminalSession } from './runtime-command-terminal-session'
import type {
  prepareWindowsCommandSandboxProtectedRunner,
  WindowsCommandSandboxProtectedRunnerInput,
} from './windows-command-sandbox-protected-runner'

/** Independent bootstrap admission ceiling; target execution has its own timeout. */
export const RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS = 60_000 as const

export const RUNTIME_COMMAND_BROKER_CLIENT_ERROR_CODES = [
  'hbs_command_authorization_expired',
  'runtime_command_broker_bootstrap_invalid',
  'runtime_command_broker_worker_spawn_failed',
  'runtime_command_broker_connection_failed',
  'runtime_command_broker_authentication_failed',
  'runtime_command_broker_protocol_mismatch',
  'runtime_command_broker_control_unavailable',
  'runtime_command_broker_control_rejected',
  'runtime_command_broker_owner_lost',
  'runtime_command_broker_handoff_receipt_invalid',
  'runtime_command_broker_reconnect_invalid',
] as const

export type RuntimeCommandBrokerClientErrorCode =
  typeof RUNTIME_COMMAND_BROKER_CLIENT_ERROR_CODES[number]

export class RuntimeCommandBrokerClientError extends Error {
  readonly name = 'RuntimeCommandBrokerClientError'

  constructor(
    readonly code: RuntimeCommandBrokerClientErrorCode,
    message: string = code,
    readonly targetProcessSpawnState?: 'not_started' | 'unknown',
  ) {
    super(message)
  }
}

export interface RuntimeCommandBrokerWorkerSpawnOptions {
  shell: false
  windowsHide: true
  stdio: readonly ['pipe', 'ignore', 'pipe']
  env: Readonly<Record<string, string>>
}

export interface RuntimeCommandBrokerWorkerHandle {
  readonly stdin: Writable
  readonly stderr?: Readable | null
  once(event: 'error', listener: (error: Error) => void): unknown
  once(event: 'exit', listener: (
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ) => void): unknown
}

export interface RuntimeCommandBrokerPathResolver {
  resolveWorkerPath(): string
  resolvePipeName(executionId: string): string
  resolveReceiptPath(input: { commandId: string; executionId: string }): string
  prepareWorkerPath?(workerPath: string): Promise<RuntimeCommandBrokerWorkerAuthority | void>
  revalidateWorkerPath?(
    workerPath: string,
    authority: RuntimeCommandBrokerWorkerAuthority | void,
  ): Promise<void>
  prepareProtectedRunner?(
    input: Readonly<WindowsCommandSandboxProtectedRunnerInput>,
  ): ReturnType<typeof prepareWindowsCommandSandboxProtectedRunner>
  prepareReceiptPath?(receiptPath: string): Promise<void>
}

export interface RuntimeCommandBrokerClientDependencies {
  workerSpawner: (
    executablePath: string,
    argv: readonly string[],
    options: RuntimeCommandBrokerWorkerSpawnOptions,
  ) => RuntimeCommandBrokerWorkerHandle
  connector: (pipeName: string, signal?: AbortSignal) => Promise<Duplex>
  now: () => number
  uptimeNow: () => number
  paths: RuntimeCommandBrokerPathResolver
  receiptReader: (receiptPath: string) => Promise<Buffer>
  protectedRunnerPreparer: (
    input: Readonly<WindowsCommandSandboxProtectedRunnerInput>,
  ) => ReturnType<typeof prepareWindowsCommandSandboxProtectedRunner>
  sandboxPolicyRootAuthorityRevalidator: (
    authority: Readonly<RuntimeCommandSandboxPolicyRootAuthority>,
  ) => boolean
  responseTimeoutMs?: number
}

export interface RuntimeCommandBrokerReceiptFileHandle {
  stat(): Promise<Stats>
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>
  close(): Promise<void>
}

export interface RuntimeCommandBrokerReceiptFileSystem {
  lstat(candidate: string): Promise<Stats>
  realpath(candidate: string): Promise<string>
  open(candidate: string): Promise<RuntimeCommandBrokerReceiptFileHandle>
}

export interface RuntimeCommandBrokerStartInput {
  /** A Main-owned terminal or open-stdin service lives until its Host owner exits. */
  lifetime?: 'host_owned'
  commandId: string
  executionId: string
  leaseToken: string
  leaseEpoch: number
  executablePath: string
  targetExecutablePath: string
  argv: readonly string[]
  cwd: string
  authorizationExpiresAtMs?: number
  authorizationExpiresAtUptimeMs?: number
  sandboxPolicyRootAuthorities?: readonly RuntimeCommandSandboxPolicyRootAuthority[]
  env: Readonly<Record<string, string>>
  foregroundTimeoutMs: number
  backgroundLeaseMs: number
  hardSafetyTimeoutMs: number
  deadlineAtMs: number
  maxOutputBytes: number
  sandboxLaunch?: RuntimeCommandSandboxLaunch
  terminalSession?: RuntimeCommandTerminalSession
}

export type RuntimeCommandSandboxPolicyRootAccess =
  | 'read'
  | 'write'
  | 'read_only_carveout'
  | 'deny_carveout'
  | 'namespace'

export interface RuntimeCommandSandboxPolicyRootAuthority {
  readonly canonicalPath: string
  readonly access: RuntimeCommandSandboxPolicyRootAccess
  readonly authorityScope: 'turn_snapshot' | 'additional_permissions'
  readonly expectedKind: 'directory' | 'file' | 'file_identity' | 'reparse_point'
  readonly expectedIdentity: Readonly<RuntimeCommandFilesystemIdentity>
}

export interface RuntimeCommandOfflineProxySettingsLaunch {
  readonly proxyPorts: readonly number[]
  readonly allowLocalBinding: boolean
}

export type RuntimeCommandSandboxLaunch =
  | { readonly type: 'host_process_containment'; readonly schemaVersion: 1 }
  | {
      readonly type: 'explicit_host_full_access'
      readonly schemaVersion: 1
      readonly policySha256: string
    }
  | {
      readonly type: 'codex_native_windows_elevated'
      readonly schemaVersion: 2
      readonly policyJson: string
      readonly policySha256: string
      readonly stateRoot: string
      readonly ownerAccount: string
      readonly usePrivateDesktop: boolean
      readonly offlineProxySettings: Readonly<RuntimeCommandOfflineProxySettingsLaunch>
    }
  | {
      readonly type: 'codex_native_windows_unelevated'
      readonly schemaVersion: 1
      readonly policyJson: string
      readonly policySha256: string
      readonly usePrivateDesktop: boolean
    }

export type RuntimeCommandBrokerAttachmentEvent =
  | 'spawn_observed'
  | 'owner_loss'
  | 'terminal'
  | 'error'

export type RuntimeCommandBrokerTerminalFact =
  | Extract<RuntimeCommandBrokerEnvelope, { type: 'terminal' | 'unknown' }>
  | RuntimeCommandBrokerTerminalPayload

export interface RuntimeCommandBrokerSpawnObservedEvent {
  type: 'target_started'
  schemaVersion: 1
  commandId: string
  executionId: string
  leaseTokenHash: string
  controlVersion: 2
  brokerEventSequence: number
  ownershipState: 'foreground_owned'
  state: 'foreground_owned'
  observation: 'target_spawn_observed'
  targetProcessSpawnState: 'started'
  finalStateKnown: false
  leaseEpoch: number
  deadlineAtMs: number
  foregroundDeadlineAtMs: number
  hardSafetyDeadlineAtMs: number
  sandboxEvidence?: RuntimeCommandSandboxEvidence
}

export interface RuntimeCommandBrokerOwnerLossEvent {
  executionId: string
  observation: 'unknown'
  reasonCode:
    | 'runtime_command_broker_owner_lost'
    | 'runtime_command_broker_control_unavailable'
}

export type RuntimeCommandBrokerStatusEnvelope = Extract<
  RuntimeCommandBrokerEnvelope,
  { type: 'status' }
>
export type RuntimeCommandBrokerControlAcceptedEnvelope = Extract<
  RuntimeCommandBrokerEnvelope,
  { type: 'control_accepted' }
>
export type RuntimeCommandBrokerHandoffAcceptedEnvelope =
  RuntimeCommandBrokerControlAcceptedEnvelope & {
    requestType: 'handoff_commit'
    controlVersion: 4
    ownershipState: 'background_owned'
    state: 'background_owned'
    observation: 'handoff_committed'
    backgroundLeaseDeadlineAtMs: number
  }
export type RuntimeCommandBrokerStdinAcceptedEnvelope =
  RuntimeCommandBrokerControlAcceptedEnvelope & { requestType: 'stdin' }

export interface RuntimeCommandBrokerAttachment {
  readonly commandId: string
  readonly executionId: string
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly leaseTokenHash: string
  readonly controlVersion: number
  readonly brokerEventSequence: number
  readonly leaseEpoch: number
  readonly ownershipState: RuntimeCommandBrokerOwnershipState
  readonly brokerObservation: RuntimeCommandBrokerObservation
  readonly observation: 'alive' | 'unknown' | 'terminated_confirmed'
  readonly targetProcessSpawnState: 'not_started' | 'started' | 'unknown'
  readonly foregroundDeadlineAtMs?: number
  readonly hardSafetyDeadlineAtMs?: number
  readonly backgroundLeaseDeadlineAtMs?: number
  readonly spawnObservedFact?: RuntimeCommandBrokerSpawnObservedEvent
  readonly terminalFact?: RuntimeCommandBrokerTerminalFact
  readonly sandboxEvidence?: RuntimeCommandSandboxEvidence
  readonly terminalSession: RuntimeCommandTerminalSession
  on(event: RuntimeCommandBrokerAttachmentEvent, listener: (value: unknown) => void): () => void
  handoff(receipt: RuntimeCommandBackgroundedReceipt): Promise<RuntimeCommandBrokerHandoffAcceptedEnvelope>
  status(): Promise<RuntimeCommandBrokerEnvelope>
  writeStdin(input: string | Buffer): Promise<{
    accepted: true
  } & RuntimeCommandBrokerControlAcceptedEnvelope>
  closeStdin(): Promise<void>
  resizeTerminal(input: Readonly<{ columns: number; rows: number }>): Promise<void>
  extendBackgroundLease(deadlineAtMs: number): Promise<RuntimeCommandBrokerEnvelope>
  terminate(input: { reasonCode: string; force: boolean }): Promise<RuntimeCommandBrokerEnvelope>
  shutdownOwner(): void
}

export interface RuntimeCommandBrokerClient {
  start(input: RuntimeCommandBrokerStartInput): Promise<RuntimeCommandBrokerAttachment>
  reconnect(input: RuntimeCommandBrokerReconnectInput): Promise<RuntimeCommandBrokerReconnectResult>
  shutdownOwner(): void
}

export interface RuntimeCommandBrokerReconnectInput {
  commandId: string
  executionId: string
  leaseToken: string
  leaseEpoch: number
  controlVersion: number
  liveControlVersions?: readonly number[]
  brokerEndpointRef: string
  terminalControlVersions?: readonly number[]
  signal?: AbortSignal
}

export interface RuntimeCommandBrokerReconnectSnapshot {
  commandId: string
  executionId: string
  leaseTokenHash: string
  controlVersion: number
  brokerEventSequence: number
  ownershipState: 'background_owned' | 'termination_requested'
  observation: 'handoff_committed' | 'lease_extended' | 'termination_requested'
  targetProcessSpawnState: 'started'
  leaseEpoch: number
  deadlineAtMs: number
  foregroundDeadlineAtMs: number
  hardSafetyDeadlineAtMs: number
  backgroundLeaseDeadlineAtMs: number
  readonly sandboxEvidence?: RuntimeCommandSandboxEvidence
}

export type RuntimeCommandBrokerReconnectResult =
  | {
      snapshot: RuntimeCommandBrokerReconnectSnapshot
      attachment: RuntimeCommandBrokerAttachment
      disposeControl(): void
    }
  | { snapshot: RuntimeCommandBrokerTerminalPayload; attachment?: never }
