// SPDX-License-Identifier: MPL-2.0
import { createHash, createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Duplex, PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => vi.useRealTimers())

import {
  parseCommandExecutionTypedRunnerResultProjection,
  type CommandExecutionSandboxDisplayLabels,
} from '@shared/commands/commandExecutionStatusProjection'

import {
  compileCommandSandboxPolicy,
  createHbsNativeWindowsSandboxBackendCapability,
  resolveCommandSandboxPolicy,
  serializeCommandSandboxPolicy,
  type CommandSandboxPolicyResolution,
} from '../../sandbox/command-sandbox-policy'
import { buildProviderNeutralCommandSandboxReceipt } from './provider-neutral-command-sandbox-receipt'
import {
  adaptProviderNeutralCommandResultToRuntimeTool,
  type ProviderNeutralCommandExecutionResult,
} from './provider-neutral-command-service'
import {
  createRuntimeCommandBrokerClient,
  RuntimeCommandBrokerClientError,
  type RuntimeCommandBrokerStartInput,
  type RuntimeCommandBrokerClientDependencies,
  type RuntimeCommandBrokerWorkerHandle,
} from './runtime-command-broker-client'
import {
  prepareWindowsCommandSandboxProtectedRunner,
  windowsCommandSandboxProtectedBinRoot,
} from './windows-command-sandbox-protected-runner'
import {
  BROKER_CONTROL_MAX_BYTES,
  BROKER_BOOTSTRAP_MAX_BYTES,
  decodeRuntimeCommandBrokerFrame,
  encodeRuntimeCommandBrokerFrame,
  validateRuntimeCommandBrokerTerminalReceipt,
  type RuntimeCommandBrokerTerminalPayload,
  type RuntimeCommandSandboxEvidence,
} from './runtime-command-broker-protocol'
import { DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION } from './runtime-command-terminal-session'
import { launchHostMcpContainedProcess, terminateHostMcpProcessTreeAndWait } from '../mcp/mcp-process-containment'
import { terminateMcpProcessAndWait } from '../mcp/mcp-process-lifecycle'

import Database from 'better-sqlite3'
import { RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES } from '@shared/commands/runtimeCommandLimits'
import { createRuntimeCommandExecutionControlStore } from '../../sandbox/native/runtime-command-execution-control-store'
import { createRuntimeCommandFactStore } from './runtime-command-fact-store'
import { createRuntimeCommandExecutionSupervisor } from './runtime-command-execution-supervisor'
import { validateRuntimeCommandExecutionId, validateRuntimeCommandLeaseTokenHash } from './runtime-command-execution-identity'

const COMMAND_ID = 'runtime-command-client-test'
const EXECUTION_ID = 'runtime-execution-00000000-0000-4000-8000-000000000001'
const LEASE_TOKEN = Buffer.alloc(32, 7).toString('base64')
const LEASE_TOKEN_HASH = createHash('sha256')
  .update(Buffer.from(LEASE_TOKEN, 'base64'))
  .digest('hex')
const POLICY_SHA256 = `sha256:${'a'.repeat(64)}`

const executableIdentity = Object.freeze({
  volumeSerialNumber: '0000000000000001',
  fileId: '00000000000000000000000000000001',
  linkCount: 1,
  sha256: 'a'.repeat(64),
  byteLength: 4_096,
})

const directoryIdentity = Object.freeze({
  volumeSerialNumber: '0000000000000002',
  fileId: '00000000000000000000000000000002',
  linkCount: 1,
})

function fullAccessEvidence(policySha256 = POLICY_SHA256): RuntimeCommandSandboxEvidence {
  return {
    type: 'explicit_host_full_access',
    schemaVersion: 2,
    policySha256,
    filesystemEnforcement: 'not_enforced',
    networkEnforcement: 'not_enforced',
    processTreeEnforcement: 'atomic_job_assignment',
    jobLimitFlags: 0x2000,
    atomicJobMembershipReverified: true,
    terminalSession: DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
  }
}

function legacyFullAccessEvidence(): Extract<RuntimeCommandSandboxEvidence, {
  type: 'explicit_host_full_access'
  schemaVersion: 1
}> {
  return {
    type: 'explicit_host_full_access',
    schemaVersion: 1,
    policySha256: POLICY_SHA256,
    filesystemEnforcement: 'not_enforced',
    networkEnforcement: 'not_enforced',
    processTreeEnforcement: 'atomic_job_assignment',
    jobLimitFlags: 0x2000,
    atomicJobMembershipReverified: true,
  }
}

function createReadyWorkspaceWriteSandbox(): Extract<
  CommandSandboxPolicyResolution,
  { status: 'ready' }
> {
  const compilation = compileCommandSandboxPolicy({
    mode: 'workspace-write',
    workspaceRoots: [String.raw`C:\workspace`],
  })
  if (compilation.status !== 'compiled') {
    throw new Error(`Unexpected SandboxPolicy compilation: ${compilation.status}`)
  }
  const sandbox = resolveCommandSandboxPolicy({
    policy: compilation.policy,
    backend: createHbsNativeWindowsSandboxBackendCapability({ implementation: 'unelevated' }),
  })
  if (sandbox.status !== 'ready') {
    throw new Error(`Unexpected SandboxPolicy resolution: ${sandbox.status}`)
  }
  return sandbox
}

function unelevatedWorkspaceWriteEvidence(
  policySha256: string,
): Extract<RuntimeCommandSandboxEvidence, { type: 'codex_native_windows_unelevated' }> {
  return {
    type: 'codex_native_windows_unelevated',
    schemaVersion: 3,
    policySha256,
    networkAccess: 'restricted',
    filesystemEnforcement: 'capability_acl_and_write_restricted_token',
    networkEnforcement: 'environment_offline_controls',
    processTreeEnforcement: 'atomic_job_assignment',
    runtimeAclPolicyApplied: true,
    nullDeviceAclApplied: true,
    targetProcessId: 102,
    currentUserSid: 'S-1-5-21-1-2-3-1001',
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
  }
}

function settledPayload(
  evidence: RuntimeCommandSandboxEvidence,
): RuntimeCommandBrokerTerminalPayload {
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
    observedAtMs: 1_001,
    sandboxEvidence: evidence,
  }
}

function notStartedSetupFailurePayload(): RuntimeCommandBrokerTerminalPayload {
  return {
    schemaVersion: 1,
    executionId: EXECUTION_ID,
    commandId: COMMAND_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: 2,
    // Sequence 1 is the authenticated status; the signed terminal is the next
    // broker fact when native setup fails before target process creation.
    brokerEventSequence: 2,
    leaseEpoch: 1,
    ownershipState: 'settled',
    observation: 'terminal_observed',
    targetProcessSpawnState: 'not_started',
    finalStateKnown: true,
    reasonCode: 'runtime_sandbox_setup_failed',
    setupIssueCodes: ['account_validation_failed'],
    exitCode: null,
    signal: null,
    outputBytes: 0,
    outputTruncated: false,
    observedAtMs: 1_001,
  }
}

function unknownRunnerFailurePayload(): RuntimeCommandBrokerTerminalPayload {
  return {
    schemaVersion: 1,
    executionId: EXECUTION_ID,
    commandId: COMMAND_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: 2,
    brokerEventSequence: 2,
    leaseEpoch: 1,
    ownershipState: 'unknown',
    observation: 'outcome_unknown',
    targetProcessSpawnState: 'unknown',
    finalStateKnown: false,
    reasonCode: 'runtime_sandbox_runner_rejected',
    exitCode: null,
    signal: null,
    outputBytes: 0,
    outputTruncated: false,
    observedAtMs: 1_001,
  }
}

function nativeStartInput(
  sandbox: Extract<CommandSandboxPolicyResolution, { status: 'ready' }>,
): RuntimeCommandBrokerStartInput {
  const input = startInput()
  input.sandboxLaunch = {
    type: 'codex_native_windows_unelevated',
    schemaVersion: 1,
    policyJson: serializeCommandSandboxPolicy(sandbox.policy),
    policySha256: sandbox.policy.policySha256,
    usePrivateDesktop: true,
  }
  return input
}

const UNELEVATED_WORKSPACE_WRITE_LABELS: CommandExecutionSandboxDisplayLabels = Object.freeze({
  profile: 'windows-os-sandbox',
  sharedProfile: 'workspace-write',
  backendKind: 'codex_native_windows_unelevated',
  status: 'ready',
  canFallbackToUnsandboxed: false,
  osSandbox: true,
  networkBlocked: false,
  networkIsolation: 'environment_offline_controls',
  filesystemIsolation: 'acl_and_write_restricted_token_workspace_write',
  childProcessContainment: 'unknown',
  desktopIsolation: 'private_desktop',
  restrictedTokenAttached: true,
  writeRestrictedFlagSet: true,
  writeRestrictedSemanticsProven: true,
})

class BrokerTestSocket extends Duplex {
  readonly outbound: Buffer[] = []

  _read() {}

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.outbound.push(Buffer.from(chunk))
    callback()
  }

  receive(value: unknown) {
    this.push(encodeRuntimeCommandBrokerFrame(value, BROKER_CONTROL_MAX_BYTES))
  }
}

function fakeWorker(stderr?: PassThrough): RuntimeCommandBrokerWorkerHandle {
  const events = new EventEmitter()
  return {
    stdin: new PassThrough(),
    stderr,
    once(event, listener) {
      events.once(event, listener)
      return events
    },
  }
}

function startInput(): RuntimeCommandBrokerStartInput {
  return {
    commandId: COMMAND_ID,
    executionId: EXECUTION_ID,
    leaseToken: LEASE_TOKEN,
    leaseEpoch: 1,
    executablePath: String.raw`C:\runtime\hbs-runtime-command-broker.exe`,
    targetExecutablePath: String.raw`C:\Windows\System32\cmd.exe`,
    argv: ['/d', '/s', '/c', 'echo client'],
    cwd: String.raw`C:\workspace`,
    env: { Path: String.raw`C:\Windows\System32` },
    foregroundTimeoutMs: 15_000,
    backgroundLeaseMs: 30_000,
    hardSafetyTimeoutMs: 30_000,
    deadlineAtMs: 5_000,
    maxOutputBytes: 64 * 1_024,
    sandboxLaunch: {
      type: 'explicit_host_full_access',
      schemaVersion: 1,
      policySha256: POLICY_SHA256,
    },
  }
}

function fixedWindowsSandboxStateRoot(): string {
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData || !path.win32.isAbsolute(localAppData)) {
    throw new Error('test Windows LocalAppData is unavailable')
  }
  return path.win32.join(localAppData, 'HongBaoShu', 'windows-sandbox')
}

function clientWith(input: {
  readonly responseTimeoutMs?: number | null
  readonly socket?: BrokerTestSocket
  readonly connector?: () => Promise<Duplex>
  readonly receiptReader?: () => Promise<Buffer>
  readonly workerSpawner?: RuntimeCommandBrokerClientDependencies['workerSpawner']
  readonly prepareWorkerPath?: RuntimeCommandBrokerClientDependencies['paths']['prepareWorkerPath']
  readonly protectedRunnerPreparer?: RuntimeCommandBrokerClientDependencies['protectedRunnerPreparer']
  readonly sandboxPolicyRootAuthorityRevalidator?: RuntimeCommandBrokerClientDependencies['sandboxPolicyRootAuthorityRevalidator']
  readonly now?: () => number
  readonly uptimeNow?: () => number
}) {
  const socket = input.socket ?? new BrokerTestSocket()
  const client = createRuntimeCommandBrokerClient({
    workerSpawner: input.workerSpawner ?? vi.fn(() => fakeWorker()),
    connector: input.connector ?? vi.fn(async () => socket),
    now: input.now ?? (() => 1_000),
    uptimeNow: input.uptimeNow ?? (() => 1_000),
    paths: {
      resolveWorkerPath: () => String.raw`C:\runtime\hbs-runtime-command-broker.exe`,
      resolvePipeName: (executionId) => `\\\\.\\pipe\\hbs-runtime-command-broker-${executionId}`,
      resolveReceiptPath: () => String.raw`C:\runtime\terminal-receipt.json`,
      prepareWorkerPath: input.prepareWorkerPath,
    },
    receiptReader: input.receiptReader ?? vi.fn(async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    }),
    protectedRunnerPreparer: input.protectedRunnerPreparer,
    sandboxPolicyRootAuthorityRevalidator: input.sandboxPolicyRootAuthorityRevalidator,
    ...(input.responseTimeoutMs === null ? {} : { responseTimeoutMs: input.responseTimeoutMs ?? 25 }),
  })
  return { client, socket }
}

function initialStatus(evidence?: RuntimeCommandSandboxEvidence) {
  return {
    type: 'status',
    schemaVersion: 1,
    executionId: EXECUTION_ID,
    commandId: COMMAND_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: evidence ? 2 : 1,
    brokerEventSequence: 1,
    ownershipState: 'foreground_owned',
    state: 'foreground_owned',
    observation: evidence ? 'target_spawn_observed' : 'not_started',
    leaseEpoch: 1,
    targetProcessSpawnState: evidence ? 'started' : 'not_started',
    finalStateKnown: false,
    deadlineAtMs: evidence ? 31_000 : 5_000,
    ...(evidence
      ? {
          foregroundDeadlineAtMs: 16_000,
          hardSafetyDeadlineAtMs: 31_000,
        }
      : {}),
    ...(evidence ? { sandboxEvidence: evidence } : {}),
  }
}

function controlAccepted(
  requestType: 'stdin' | 'close_stdin' | 'resize_terminal',
  brokerEventSequence: number,
) {
  return {
    type: 'control_accepted',
    schemaVersion: 1,
    executionId: EXECUTION_ID,
    commandId: COMMAND_ID,
    leaseTokenHash: LEASE_TOKEN_HASH,
    controlVersion: 1,
    brokerEventSequence,
    ownershipState: 'foreground_owned',
    state: 'foreground_owned',
    observation: 'not_started',
    leaseEpoch: 1,
    requestType,
    deadlineAtMs: 5_000,
  }
}

describe('runtime command broker client sandbox evidence', () => {
  it.each(['handoff', 'extend_lease', 'lost_handoff_ack', 'lost_lease_ack', 'terminal_frame'] as const)('recovers the signed natural exit during %s', async control => {
    const evidence = fullAccessEvidence()
    const background = control === 'extend_lease' || control === 'lost_lease_ack'
    const committed = background || control === 'lost_handoff_ack'
    const payload = {
      ...settledPayload(evidence), exitCode: 7, reasonCode: 'runtime_command_failed',
      controlVersion: control === 'lost_lease_ack' ? 6 : committed ? 5 : 3,
      brokerEventSequence: committed ? 6 : 4,
      leaseEpoch: committed ? 2 : 1,
    }
    const signed = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const { client, socket } = clientWith({ receiptReader: async () => Buffer.from(JSON.stringify(signed)) })
    const database = new Database(':memory:')
    try {
      const facts = createRuntimeCommandFactStore(database)
      const store = createRuntimeCommandExecutionControlStore(database)
      const observedAt = new Date().toISOString()
      const identity = {
        executionId: validateRuntimeCommandExecutionId(EXECUTION_ID),
        leaseTokenHash: validateRuntimeCommandLeaseTokenHash(LEASE_TOKEN_HASH), leaseEpoch: 1 as const,
        brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${createHash('sha256').update(EXECUTION_ID).digest('hex')}`,
      }
      facts.prepareCommand({
        commandId: COMMAND_ID, capabilityId: 'control-race', capabilityName: 'run_workspace_command', runnerKind: 'registered_workspace_command',
        workspaceHash: 'a'.repeat(64), intentHash: 'b'.repeat(64), executionProfileHash: 'c'.repeat(64), observedAt,
        safeExecutionProfile: {
          schemaVersion: 1, runnerKind: 'registered_workspace_command', shellMode: 'exec_file_shell_false', cwdPolicy: 'workspace_root_fixed',
          envPolicy: 'workspace_registration_env', sandboxMode: 'none_unsandboxed_host',
          timeoutMs: 5000, maxOutputBytes: RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES, maxOutputPreviewBytes: 65536, outputContractVersion: 1,
        },
        executionControl: {
          executionId: EXECUTION_ID, leaseTokenSha256: LEASE_TOKEN_HASH, leaseEpoch: 1, brokerEndpointRef: identity.brokerEndpointRef,
          encryptedLeaseCredential: Buffer.from('encrypted-fixture').toString('base64'), observedAt,
        },
      })
      const start = createRuntimeCommandExecutionSupervisor({ client, controlStore: store }).start({
        ...startInput(), executionControl: { ...identity, takeLeaseToken: () => LEASE_TOKEN, toJSON: () => identity },
      })
      setImmediate(() => socket.receive(initialStatus()))
      const result = await start
      if (!result.ok) throw new Error('expected attached execution')
      const attachment = result.attachment
      const spawned = new Promise(resolve => attachment.on('spawn_observed', resolve))
      socket.receive({ ...initialStatus(evidence), type: 'target_started', brokerEventSequence: 2 })
      await spawned
      const live = { targetProcessSpawnState: 'started' as const, finalStateKnown: false }
      facts.appendLifecycle({ commandId: COMMAND_ID, expectedVersion: 1, eventType: 'spawn_observed', payload: live, observedAt })
      const recorded = facts.appendLifecycle({ commandId: COMMAND_ID, expectedVersion: 2, eventType: 'backgrounded', payload: live, observedAt })
      const receipt = { commandId: COMMAND_ID, eventId: recorded.journal.eventId, sequence: 3,
        aggregateVersion: recorded.aggregate.version, payloadSha256: recorded.journal.payloadSha256 }
      const base = { schemaVersion: 1, executionId: EXECUTION_ID, commandId: COMMAND_ID, leaseTokenHash: LEASE_TOKEN_HASH }
      let request: Promise<unknown> = attachment.handoff(receipt)
      if (background) {
        const accepted = { ...base, type: 'control_accepted', foregroundDeadlineAtMs: 16_000, hardSafetyDeadlineAtMs: 31_000 }
        socket.receive({ ...accepted, controlVersion: 3, leaseEpoch: 1, brokerEventSequence: 3,
          ownershipState: 'foreground_owned', state: 'foreground_owned', observation: 'handoff_pending',
          requestType: 'handoff_pending', deadlineAtMs: 31_000 })
        socket.receive({ ...accepted, controlVersion: 4, leaseEpoch: 2, brokerEventSequence: 4,
          ownershipState: 'background_owned', state: 'background_owned', observation: 'handoff_committed',
          requestType: 'handoff_commit', deadlineAtMs: 20_000, backgroundLeaseDeadlineAtMs: 20_000 })
        await request
        request = attachment.extendBackgroundLease(25_000)
      }
      const rejected = expect(request).rejects.toMatchObject({ code: 'runtime_command_broker_control_unavailable' })
      const failed = vi.fn()
      attachment.on('error', failed)
      const terminal = new Promise(resolve => attachment.on('terminal', resolve))
      if (control === 'lost_handoff_ack' || control === 'lost_lease_ack') socket.destroy()
      else if (control === 'terminal_frame') {
        socket.receive({ ...payload, type: 'terminal', state: 'settled' })
      } else socket.receive({ ...base, type: 'protocol_error', leaseEpoch: payload.leaseEpoch, controlVersion: payload.controlVersion - 1,
        brokerEventSequence: payload.brokerEventSequence - 1, ownershipState: background ? 'background_owned' : 'foreground_owned',
        state: background ? 'background_owned' : 'foreground_owned', observation: background ? 'handoff_committed' : 'target_spawn_observed',
        reasonCode: 'runtime_command_broker_protocol_rejected' })
      await rejected
      expect(await terminal).toMatchObject({ finalStateKnown: true, exitCode: 7, leaseEpoch: payload.leaseEpoch })
      expect(store.getByExecutionId(EXECUTION_ID)).toMatchObject({
        state: 'settled', finalStateKnown: true, exitCode: 7, terminalReasonCode: 'runtime_command_failed', leaseEpoch: payload.leaseEpoch,
      })
      const events = store.listJournal(EXECUTION_ID).map(event => event.eventType)
      expect(events).not.toContain('marked_unknown')
      expect(events).not.toContain('termination_requested')
      expect(failed).not.toHaveBeenCalled()
    } finally {
      client.shutdownOwner()
      database.close()
    }
  })

  it.each(['close_stdin', 'terminate'] as const)('settles an MCP process from its authenticated receipt after a rejected %s control', async (control) => {
    const terminalSession = { type: 'pipes' as const, stdinOpen: true }
    const evidence = { ...fullAccessEvidence(), terminalSession }
    const payload = { ...settledPayload(evidence), exitCode: 7 }
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const { client, socket } = clientWith({ receiptReader: async () => Buffer.from(JSON.stringify(receipt)) })
    const started = client.start({ ...startInput(), terminalSession })
    setImmediate(() => socket.receive(initialStatus(evidence)))
    const attachment = await started
    expect(attachment.terminalFact).toBeUndefined()
    const proc = await launchHostMcpContainedProcess({
      executablePath: String.raw`C:\runtime\node.exe`, argv: ['server.js'], cwd: String.raw`C:\workspace`, env: {},
      startupTimeoutMs: 1_000, entryArtifactIdentities: [],
    }, { platform: 'win32', brokerClient: { ...client, start: async () => attachment } })
    try {
      const stopped = control === 'close_stdin' ? terminateMcpProcessAndWait(proc, 25) : terminateHostMcpProcessTreeAndWait(proc, 25)
      socket.receive({ type: 'protocol_error', schemaVersion: 1, executionId: EXECUTION_ID, commandId: COMMAND_ID, leaseTokenHash: LEASE_TOKEN_HASH, leaseEpoch: 1, controlVersion: 2, brokerEventSequence: 2, ownershipState: 'foreground_owned', state: 'foreground_owned', observation: 'target_spawn_observed', reasonCode: 'runtime_command_broker_protocol_rejected' })
      await expect(stopped).resolves.toBeUndefined()
      expect(proc.exitCode).toBe(7)
      expect(attachment.terminalFact).toEqual(payload)
    } finally { client.shutdownOwner() }
  })

  it.each([
    ['close_stdin', false], ['terminate', false], ['close_stdin', true], ['terminate', true],
  ] as const)('recovers a rejected late pipe %s only with an authentic exit receipt (tampered=%s)', async (control, tampered) => {
    const terminalSession = { type: 'pipes' as const, stdinOpen: true }
    const evidence = { ...fullAccessEvidence(), terminalSession }
    const payload = { ...settledPayload(evidence), exitCode: 7 }
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const receiptReader = vi.fn(async () => Buffer.from(JSON.stringify(tampered ? { ...receipt, hmacSha256: '0'.repeat(64) } : receipt)))
    const { client, socket } = clientWith({ receiptReader })
    const started = client.start({ ...startInput(), terminalSession })
    setImmediate(() => socket.receive(initialStatus(evidence)))
    const attachment = await started
    expect(attachment.terminalFact).toBeUndefined()
    expect(receiptReader).not.toHaveBeenCalled()
    const terminal = vi.fn(), failed = vi.fn()
    attachment.on('terminal', terminal); attachment.on('error', failed)
    const pending = control === 'close_stdin' ? attachment.closeStdin()
      : attachment.terminate({ reasonCode: 'mcp_one_shot_completed', force: true })
    const rejected = expect(pending).rejects.toMatchObject({ code: tampered ? 'runtime_command_broker_control_rejected' : 'runtime_command_broker_control_unavailable' })
    socket.receive({ type: 'protocol_error', schemaVersion: 1, executionId: EXECUTION_ID, commandId: COMMAND_ID, leaseTokenHash: LEASE_TOKEN_HASH, leaseEpoch: 1, controlVersion: 2, brokerEventSequence: 2, ownershipState: 'foreground_owned', state: 'foreground_owned', observation: 'target_spawn_observed', reasonCode: 'runtime_command_broker_protocol_rejected' })
    try {
      await rejected
      if (tampered) {
        expect(attachment.terminalFact).toBeUndefined()
        expect(terminal).not.toHaveBeenCalled()
        expect(failed).toHaveBeenCalledOnce()
      } else {
        expect(attachment.terminalFact).toEqual(payload)
        expect(terminal).toHaveBeenCalledOnce()
        expect(failed).not.toHaveBeenCalled()
      }
      expect(receiptReader).toHaveBeenCalled()
      expect(socket.outbound.map(frame => decodeRuntimeCommandBrokerFrame(frame, BROKER_CONTROL_MAX_BYTES))
        .filter((frame) => (frame as { type: string }).type === control)).toHaveLength(1)
    } finally { client.shutdownOwner() }
  })

  it.each([false, true])('recovers a rejected late user-terminal resize only with an authentic exit receipt (tampered=%s)', async (tampered) => {
    const terminalSession = { type: 'conpty' as const, columns: 80, rows: 24 }
    const evidence = { ...fullAccessEvidence(), terminalSession }
    const payload = { ...settledPayload(evidence), brokerEventSequence: 3, exitCode: 7 }
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const harness = clientWith({ receiptReader: async () => Buffer.from(JSON.stringify(tampered ? { ...receipt, hmacSha256: '0'.repeat(64) } : receipt)) })
    const started = harness.client.start({ ...startInput(), lifetime: 'host_owned', terminalSession, foregroundTimeoutMs: 0, backgroundLeaseMs: 0, hardSafetyTimeoutMs: 0, sandboxLaunch: { type: 'host_process_containment', schemaVersion: 1 } })
    setImmediate(() => harness.socket.receive({ ...initialStatus(evidence), deadlineAtMs: 0, foregroundDeadlineAtMs: 0, hardSafetyDeadlineAtMs: 0 }))
    const attachment = await started
    const terminal = vi.fn(), failed = vi.fn()
    attachment.on('terminal', terminal); attachment.on('error', failed)
    const resize = attachment.resizeTerminal({ columns: 81, rows: 24 })
    const rejected = expect(resize).rejects.toMatchObject({ code: tampered ? 'runtime_command_broker_control_rejected' : 'runtime_command_broker_control_unavailable' })
    harness.socket.receive({ type: 'protocol_error', schemaVersion: 1, executionId: EXECUTION_ID, commandId: COMMAND_ID, leaseTokenHash: LEASE_TOKEN_HASH, leaseEpoch: 1, controlVersion: 2, brokerEventSequence: 2, ownershipState: 'foreground_owned', state: 'foreground_owned', observation: 'target_spawn_observed', reasonCode: 'runtime_command_broker_protocol_rejected' })
    await rejected
    if (tampered) {
      await expect.poll(() => failed.mock.calls.length).toBe(1)
      expect(terminal).not.toHaveBeenCalled()
      expect(attachment.terminalFact).toBeUndefined()
    } else {
      await expect.poll(() => terminal.mock.calls.length).toBe(1)
      expect(attachment.terminalFact).toMatchObject({ finalStateKnown: true, exitCode: 7 })
      expect(failed).not.toHaveBeenCalled()
    }
    harness.client.shutdownOwner()
  })

  it('accepts bootstrap frames between one and eight MiB', () => {
    const payload = { value: 'x'.repeat((1024 * 1024) + 1) }
    const frame = encodeRuntimeCommandBrokerFrame(payload, BROKER_BOOTSTRAP_MAX_BYTES)

    expect(frame.length).toBeGreaterThan(1024 * 1024)
    expect(decodeRuntimeCommandBrokerFrame(frame, BROKER_BOOTSTRAP_MAX_BYTES)).toEqual(payload)
  })

  it('transports a native policy larger than the historical 512 KiB cap', async () => {
    const policyJson = JSON.stringify({ padding: 'x'.repeat(600 * 1024) })
    const policySha256 = `sha256:${createHash('sha256').update(policyJson).digest('hex')}`
    const worker = fakeWorker()
    const workerSpawner = vi.fn(() => worker)
    const { client, socket } = clientWith({ workerSpawner })
    const input = startInput()
    input.sandboxLaunch = {
      type: 'codex_native_windows_unelevated',
      schemaVersion: 1,
      policyJson,
      policySha256,
      usePrivateDesktop: false,
    }

    const start = client.start(input)
    setImmediate(() => socket.receive(initialStatus()))
    await start
    expect(workerSpawner).toHaveBeenCalledOnce()
    client.shutdownOwner()
  })

  it('transports legacy output accounting above the historical 64 MiB cap', async () => {
    const worker = fakeWorker()
    const bootstrapChunks: Buffer[] = []
    worker.stdin.on('data', (chunk: Buffer) => bootstrapChunks.push(Buffer.from(chunk)))
    const { client, socket } = clientWith({ workerSpawner: vi.fn(() => worker) })
    const input = startInput()
    input.maxOutputBytes = 64 * 1024 * 1024 + 1

    const attachmentPromise = client.start(input)
    setImmediate(() => socket.receive(initialStatus()))
    await attachmentPromise
    const bootstrap = decodeRuntimeCommandBrokerFrame(
      Buffer.concat(bootstrapChunks),
      BROKER_BOOTSTRAP_MAX_BYTES,
    ) as Record<string, unknown>
    expect(bootstrap.maxOutputBytes).toBe(input.maxOutputBytes)
    client.shutdownOwner()
  })

  it('stages more than 256 output frames until the authentication status arrives', async () => {
    const { client, socket } = clientWith({})
    const attachmentPromise = client.start(startInput())
    setImmediate(() => {
      for (let index = 1; index <= 300; index += 1) {
        socket.receive({
          type: 'output',
          schemaVersion: 1,
          executionId: EXECUTION_ID,
          commandId: COMMAND_ID,
          leaseTokenHash: LEASE_TOKEN_HASH,
          controlVersion: 1,
          brokerEventSequence: index,
          ownershipState: 'foreground_owned',
          state: 'foreground_owned',
          observation: 'not_started',
          leaseEpoch: 1,
          stream: 'stdout',
          chunkBase64: Buffer.from('x').toString('base64'),
        })
      }
      socket.receive({ ...initialStatus(), brokerEventSequence: 301 })
    })

    const attachment = await attachmentPromise
    expect(attachment.stdout.read()?.toString()).toBe('x'.repeat(300))
    client.shutdownOwner()
  })

  it('retains only changed path-free native sandbox audit diagnostics across workers', async () => {
    const firstStderr = new PassThrough()
    const secondStderr = new PassThrough()
    const firstWorker = fakeWorker(firstStderr)
    const secondWorker = fakeWorker(secondStderr)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const first = clientWith({ workerSpawner: vi.fn(() => firstWorker) })
    const second = clientWith({ workerSpawner: vi.fn(() => secondWorker) })
    try {
      const firstAttachment = first.client.start(startInput())
      firstStderr.write('native detail for C:\\sensitive\\path\n')
      firstStderr.write(
        'runtime_sandbox_world_writable_audit_incomplete probe_failures=2 truncated=true\n',
      )
      setImmediate(() => first.socket.receive(initialStatus()))
      await expect(firstAttachment).resolves.toMatchObject({ commandId: COMMAND_ID })

      const secondAttachment = second.client.start(startInput())
      secondStderr.write(
        'runtime_sandbox_world_writable_audit_incomplete probe_failures=2 truncated=true\n',
      )
      secondStderr.write(
        'runtime_sandbox_world_writable_audit_incomplete probe_failures=3 truncated=false\n',
      )
      setImmediate(() => second.socket.receive(initialStatus()))
      await expect(secondAttachment).resolves.toMatchObject({ commandId: COMMAND_ID })

      expect(warning).toHaveBeenCalledTimes(2)
      expect(warning).toHaveBeenNthCalledWith(
        1,
        '[RuntimeCommandBroker] Windows sandbox audit incomplete:',
        'runtime_sandbox_world_writable_audit_incomplete probe_failures=2 truncated=true',
      )
      expect(warning).toHaveBeenNthCalledWith(
        2,
        '[RuntimeCommandBroker] Windows sandbox audit incomplete:',
        'runtime_sandbox_world_writable_audit_incomplete probe_failures=3 truncated=false',
      )
    } finally {
      firstStderr.end()
      secondStderr.end()
      first.client.shutdownOwner()
      second.client.shutdownOwner()
      warning.mockRestore()
    }
  })

  it('transports a valid optional authorization deadline and Codex target PATH unchanged', async () => {
    const worker = fakeWorker()
    const bootstrapChunks: Buffer[] = []
    worker.stdin.on('data', (chunk: Buffer) => bootstrapChunks.push(Buffer.from(chunk)))
    const { client, socket } = clientWith({ workerSpawner: vi.fn(() => worker) })
    const input = {
      ...startInput(),
      authorizationExpiresAtMs: 4_000,
      authorizationExpiresAtUptimeMs: 4_000,
    }
    input.env = {
      Path: String.raw`C:\SDK\bin;C:\Windows\System32`,
      'ProgramFiles(x86)': String.raw`C:\Program Files (x86)`,
    }
    const attachmentPromise = client.start(input)
    setImmediate(() => socket.receive(initialStatus()))
    await attachmentPromise

    const bootstrap = decodeRuntimeCommandBrokerFrame(
      Buffer.concat(bootstrapChunks),
      BROKER_BOOTSTRAP_MAX_BYTES,
    ) as {
      env: Array<{ key: string; value: string }>
      deadlineAtMs: number
      foregroundTimeoutMs: number
      backgroundLeaseMs: number
      hardSafetyTimeoutMs: number
      authorizationExpiresAtMs?: number
      authorizationExpiresAtUptimeMs?: number
      terminalSession: unknown
    }
    expect(bootstrap.env).toEqual([
      { key: 'Path', value: String.raw`C:\SDK\bin;C:\Windows\System32` },
      { key: 'ProgramFiles(x86)', value: String.raw`C:\Program Files (x86)` },
    ])
    expect(bootstrap.deadlineAtMs).toBe(5_000)
    expect(bootstrap.foregroundTimeoutMs).toBe(15_000)
    expect(bootstrap.backgroundLeaseMs).toBe(30_000)
    expect(bootstrap.hardSafetyTimeoutMs).toBe(30_000)
    expect(bootstrap.authorizationExpiresAtMs).toBe(4_000)
    expect(bootstrap.authorizationExpiresAtUptimeMs).toBe(4_000)
    expect(bootstrap.terminalSession).toEqual({ type: 'pipes', stdinOpen: false })
    client.shutdownOwner()
  })

  it('does not add ordinary executable, PATH, cwd, or artifact identity metadata', async () => {
    const worker = fakeWorker()
    const bootstrapChunks: Buffer[] = []
    worker.stdin.on('data', (chunk: Buffer) => bootstrapChunks.push(Buffer.from(chunk)))
    const workerSpawner = vi.fn(() => worker)
    const { client, socket } = clientWith({ workerSpawner })
    const input = startInput()
    const attachmentPromise = client.start(input)
    setImmediate(() => socket.receive(initialStatus()))
    await attachmentPromise

    const bootstrap = decodeRuntimeCommandBrokerFrame(
      Buffer.concat(bootstrapChunks),
      BROKER_BOOTSTRAP_MAX_BYTES,
    ) as Record<string, unknown>
    expect(bootstrap).not.toHaveProperty('expectedExecutableIdentity')
    expect(bootstrap).not.toHaveProperty('expectedTargetExecutableIdentity')
    expect(bootstrap).not.toHaveProperty('pathDirectoryAuthorities')
    expect(bootstrap).not.toHaveProperty('pinnedExecutionArtifactAuthorities')
    expect(bootstrap).not.toHaveProperty('expectedCwdIdentity')
    expect(workerSpawner).toHaveBeenCalledOnce()
    client.shutdownOwner()
  })

  it('serializes the strict unelevated launch tag without elevated authority fields', async () => {
    const policyJson = '{}'
    const policySha256 = `sha256:${createHash('sha256').update(policyJson).digest('hex')}`
    const worker = fakeWorker()
    const bootstrapChunks: Buffer[] = []
    worker.stdin.on('data', (chunk: Buffer) => bootstrapChunks.push(Buffer.from(chunk)))
    const workerSpawner = vi.fn<RuntimeCommandBrokerClientDependencies['workerSpawner']>(() => worker)
    const { client, socket } = clientWith({ workerSpawner })
    const input = startInput()
    input.sandboxLaunch = {
      type: 'codex_native_windows_unelevated',
      schemaVersion: 1,
      policyJson,
      policySha256,
      usePrivateDesktop: false,
    }
    input.terminalSession = { type: 'conpty', columns: 132, rows: 43 }
    const local = String.raw`C:\Users\owner\AppData\Local`
    vi.stubEnv('LOCALAPPDATA', local)
    let attachment
    try {
      const attachmentPromise = client.start(input)
      setImmediate(() => socket.receive(initialStatus()))
      attachment = await attachmentPromise
    } finally {
      vi.unstubAllEnvs()
    }
    expect(workerSpawner.mock.calls[0]![2].env.LOCALAPPDATA).toBe(local)

    const bootstrap = decodeRuntimeCommandBrokerFrame(
      Buffer.concat(bootstrapChunks),
      BROKER_BOOTSTRAP_MAX_BYTES,
    ) as Record<string, unknown>
    expect(JSON.stringify(bootstrap.env)).not.toContain('LOCALAPPDATA')
    expect(bootstrap.sandboxLaunch).toEqual({
      type: 'codex_native_windows_unelevated',
      schemaVersion: 1,
      policyJson,
      policySha256,
      usePrivateDesktop: false,
    })
    expect(bootstrap.schemaVersion).toBe(15)
    expect(bootstrap).not.toHaveProperty('authorizationExpiresAtMs')
    expect(bootstrap).not.toHaveProperty('authorizationExpiresAtUptimeMs')
    expect(bootstrap).not.toHaveProperty('sandboxPolicyRootAuthorities')
    expect(bootstrap.terminalSession).toEqual({ type: 'conpty', columns: 132, rows: 43 })
    expect(attachment.terminalSession).toEqual({ type: 'conpty', columns: 132, rows: 43 })
    client.shutdownOwner()
    expect(attachment.sandboxEvidence).toBeUndefined()
  })

  it('strictly transports approved overlay root identities and revalidates them before worker spawn', async () => {
    const policyJson = '{}'
    const policySha256 = `sha256:${createHash('sha256').update(policyJson).digest('hex')}`
    const worker = fakeWorker()
    const bootstrapChunks: Buffer[] = []
    worker.stdin.on('data', (chunk: Buffer) => bootstrapChunks.push(Buffer.from(chunk)))
    const revalidate = vi.fn(() => true)
    const workerSpawner = vi.fn(() => worker)
    const { client, socket } = clientWith({
      workerSpawner,
      sandboxPolicyRootAuthorityRevalidator: revalidate,
    })
    const input = startInput()
    input.sandboxLaunch = {
      type: 'codex_native_windows_unelevated',
      schemaVersion: 1,
      policyJson,
      policySha256,
      usePrivateDesktop: true,
    }
    input.sandboxPolicyRootAuthorities = [{
      canonicalPath: String.raw`D:\outside`,
      access: 'write',
      authorityScope: 'additional_permissions',
      expectedKind: 'directory',
      expectedIdentity: directoryIdentity,
    }, {
      canonicalPath: String.raw`D:\outside\.git`,
      access: 'read_only_carveout',
      authorityScope: 'additional_permissions',
      expectedKind: 'directory',
      expectedIdentity: {
        ...directoryIdentity,
        fileId: '00000000000000000000000000000003',
      },
    }]

    const attachmentPromise = client.start(input)
    setImmediate(() => socket.receive(initialStatus()))
    await attachmentPromise
    expect(revalidate).toHaveBeenCalledTimes(input.sandboxPolicyRootAuthorities.length)
    expect(workerSpawner).toHaveBeenCalledTimes(1)
    const bootstrap = decodeRuntimeCommandBrokerFrame(
      Buffer.concat(bootstrapChunks),
      BROKER_BOOTSTRAP_MAX_BYTES,
    ) as Record<string, unknown>
    expect(bootstrap.schemaVersion).toBe(15)
    expect(bootstrap).not.toHaveProperty('authorizationExpiresAtMs')
    expect(bootstrap).not.toHaveProperty('authorizationExpiresAtUptimeMs')
    expect(bootstrap.sandboxPolicyRootAuthorities).toEqual(input.sandboxPolicyRootAuthorities)
    client.shutdownOwner()
  })

  it('transports identity-pinned Turn read/write roots and carveouts without an approval deadline', async () => {
    const policyJson = '{}'
    const policySha256 = `sha256:${createHash('sha256').update(policyJson).digest('hex')}`
    const worker = fakeWorker()
    const bootstrapChunks: Buffer[] = []
    worker.stdin.on('data', (chunk: Buffer) => bootstrapChunks.push(Buffer.from(chunk)))
    const revalidate = vi.fn(() => true)
    const workerSpawner = vi.fn(() => worker)
    const { client, socket } = clientWith({
      workerSpawner,
      sandboxPolicyRootAuthorityRevalidator: revalidate,
    })
    const gitFileIdentity = {
      ...executableIdentity,
      fileId: '00000000000000000000000000000003',
      byteLength: 24,
    }
    const readFileIdentity = {
      ...executableIdentity,
      fileId: '00000000000000000000000000000006',
      byteLength: 128,
    }
    const input = startInput()
    input.sandboxLaunch = {
      type: 'codex_native_windows_unelevated',
      schemaVersion: 1,
      policyJson,
      policySha256,
      usePrivateDesktop: true,
    }
    input.sandboxPolicyRootAuthorities = [{
      canonicalPath: String.raw`D:\workspace`,
      access: 'read',
      authorityScope: 'turn_snapshot',
      expectedKind: 'directory',
      expectedIdentity: directoryIdentity,
    }, {
      canonicalPath: String.raw`D:\turn-temp`,
      access: 'write',
      authorityScope: 'turn_snapshot',
      expectedKind: 'directory',
      expectedIdentity: {
        ...directoryIdentity,
        fileId: '00000000000000000000000000000005',
      },
    }, {
      canonicalPath: String.raw`D:\workspace\README.md`,
      access: 'read',
      authorityScope: 'turn_snapshot',
      expectedKind: 'file',
      expectedIdentity: readFileIdentity,
    }, {
      canonicalPath: String.raw`D:\workspace\.git`,
      access: 'read_only_carveout',
      authorityScope: 'turn_snapshot',
      expectedKind: 'file',
      expectedIdentity: gitFileIdentity,
    }, {
      canonicalPath: String.raw`D:\workspace\.config`,
      access: 'deny_carveout',
      authorityScope: 'turn_snapshot',
      expectedKind: 'directory',
      expectedIdentity: {
        ...directoryIdentity,
        fileId: '00000000000000000000000000000004',
      },
    }]

    const attachmentPromise = client.start(input)
    setImmediate(() => socket.receive(initialStatus()))
    await attachmentPromise
    expect(revalidate).toHaveBeenCalledTimes(input.sandboxPolicyRootAuthorities.length)
    expect(workerSpawner).toHaveBeenCalledOnce()
    const bootstrap = decodeRuntimeCommandBrokerFrame(
      Buffer.concat(bootstrapChunks),
      BROKER_BOOTSTRAP_MAX_BYTES,
    ) as Record<string, unknown>
    expect(bootstrap).not.toHaveProperty('authorizationExpiresAtMs')
    expect(bootstrap).not.toHaveProperty('authorizationExpiresAtUptimeMs')
    expect(bootstrap.sandboxPolicyRootAuthorities).toEqual(input.sandboxPolicyRootAuthorities)
    client.shutdownOwner()

    const invalid = startInput()
    invalid.sandboxLaunch = input.sandboxLaunch
    invalid.sandboxPolicyRootAuthorities = [{
      ...input.sandboxPolicyRootAuthorities![2]!,
      access: 'write',
    }]
    const invalidSpawner = vi.fn(() => fakeWorker())
    const invalidHarness = clientWith({
      workerSpawner: invalidSpawner,
      sandboxPolicyRootAuthorityRevalidator: vi.fn(() => true),
    })
    await expect(invalidHarness.client.start(invalid)).rejects.toMatchObject({
      code: 'runtime_command_broker_bootstrap_invalid',
    })
    expect(invalidSpawner).not.toHaveBeenCalled()
  })

  it('accepts more than the historical Turn authority count cap', async () => {
    const policyJson = '{}'
    const policySha256 = `sha256:${createHash('sha256').update(policyJson).digest('hex')}`
    const roots = Array.from(
      { length: 300 },
      (_, index) => ({
        canonicalPath: `D:\\turn-roots\\root-${index.toString().padStart(3, '0')}`,
        access: 'read' as const,
        authorityScope: 'turn_snapshot' as const,
        expectedKind: 'directory' as const,
        expectedIdentity: {
          ...directoryIdentity,
          fileId: (index + 1).toString(16).padStart(32, '0'),
        },
      }),
    )
    const bounded = startInput()
    bounded.sandboxLaunch = {
      type: 'codex_native_windows_unelevated',
      schemaVersion: 1,
      policyJson,
      policySha256,
      usePrivateDesktop: true,
    }
    bounded.sandboxPolicyRootAuthorities = roots
    const boundedSpawner = vi.fn(() => fakeWorker())
    const boundedHarness = clientWith({
      workerSpawner: boundedSpawner,
      sandboxPolicyRootAuthorityRevalidator: vi.fn(() => true),
    })
    const boundedStart = boundedHarness.client.start(bounded)
    setImmediate(() => boundedHarness.socket.receive(initialStatus()))
    await boundedStart
    expect(boundedSpawner).toHaveBeenCalledOnce()
    boundedHarness.client.shutdownOwner()
  })

  it('fails closed before worker spawn for changed, partial, duplicate, or unscoped overlay roots', async () => {
    const policyJson = '{}'
    const policySha256 = `sha256:${createHash('sha256').update(policyJson).digest('hex')}`
    const overlayInput = () => {
      const input = startInput()
      input.authorizationExpiresAtMs = 4_000
      input.authorizationExpiresAtUptimeMs = 4_000
      input.sandboxLaunch = {
        type: 'codex_native_windows_unelevated' as const,
        schemaVersion: 1 as const,
        policyJson,
        policySha256,
        usePrivateDesktop: true,
      }
      input.sandboxPolicyRootAuthorities = [{
        canonicalPath: String.raw`D:\outside`,
        access: 'read' as const,
        authorityScope: 'additional_permissions' as const,
        expectedKind: 'directory' as const,
        expectedIdentity: directoryIdentity,
      }]
      return input
    }

    const changedSpawner = vi.fn(() => fakeWorker())
    const changed = clientWith({
      workerSpawner: changedSpawner,
      sandboxPolicyRootAuthorityRevalidator: vi.fn(() => false),
    })
    await expect(changed.client.start(overlayInput())).rejects.toMatchObject({
      code: 'runtime_command_broker_bootstrap_invalid',
      targetProcessSpawnState: 'not_started',
    })
    expect(changedSpawner).not.toHaveBeenCalled()

    const expired = overlayInput()
    expired.authorizationExpiresAtMs = 3_000
    expired.authorizationExpiresAtUptimeMs = 3_000
    const expiredSpawner = vi.fn(() => fakeWorker())
    const expiredHarness = clientWith({
      workerSpawner: expiredSpawner,
      sandboxPolicyRootAuthorityRevalidator: vi.fn(() => true),
      now: vi.fn().mockReturnValueOnce(1_000).mockReturnValue(3_000),
      uptimeNow: vi.fn().mockReturnValueOnce(1_000).mockReturnValue(3_000),
    })
    await expect(expiredHarness.client.start(expired)).rejects.toMatchObject({
      code: 'hbs_command_authorization_expired',
      targetProcessSpawnState: 'not_started',
    })
    expect(expiredSpawner).not.toHaveBeenCalled()

    const duplicateIdentity = overlayInput()
    duplicateIdentity.sandboxPolicyRootAuthorities = [
      duplicateIdentity.sandboxPolicyRootAuthorities![0]!,
      {
        canonicalPath: String.raw`D:\other`,
        access: 'write',
        authorityScope: 'additional_permissions',
        expectedKind: 'directory',
        expectedIdentity: directoryIdentity,
      },
    ]
    const duplicatePath = overlayInput()
    duplicatePath.sandboxPolicyRootAuthorities = [
      duplicatePath.sandboxPolicyRootAuthorities![0]!,
      {
        canonicalPath: String.raw`d:\OUTSIDE`,
        access: 'write',
        authorityScope: 'additional_permissions',
        expectedKind: 'directory',
        expectedIdentity: {
          ...directoryIdentity,
          fileId: '00000000000000000000000000000003',
        },
      },
    ]
    const missingAccess = overlayInput()
    missingAccess.sandboxPolicyRootAuthorities = [{
      canonicalPath: String.raw`D:\outside`,
      expectedIdentity: directoryIdentity,
    } as never]
    const additionalDeny = overlayInput()
    additionalDeny.sandboxPolicyRootAuthorities = [{
      ...additionalDeny.sandboxPolicyRootAuthorities![0]!,
      access: 'deny_carveout',
    }]
    const fullAccess = overlayInput()
    fullAccess.sandboxLaunch = startInput().sandboxLaunch

    for (const malformed of [
      duplicateIdentity,
      duplicatePath,
      missingAccess,
      additionalDeny,
      fullAccess,
    ]) {
      const workerSpawner = vi.fn(() => fakeWorker())
      const harness = clientWith({
        workerSpawner,
        sandboxPolicyRootAuthorityRevalidator: vi.fn(() => true),
      })
      await expect(harness.client.start(malformed)).rejects.toMatchObject({
        code: 'runtime_command_broker_bootstrap_invalid',
      })
      expect(workerSpawner).not.toHaveBeenCalled()
    }
  })

  it('keeps closed pipes non-interactive and routes ConPTY close/resize controls exactly', async () => {
    const closed = clientWith({})
    const closedAttachmentPromise = closed.client.start(startInput())
    setImmediate(() => closed.socket.receive(initialStatus()))
    const closedAttachment = await closedAttachmentPromise
    closed.socket.outbound.length = 0
    await expect(closedAttachment.writeStdin('must-not-send')).rejects.toMatchObject({
      code: 'runtime_command_broker_control_unavailable',
    })
    await expect(closedAttachment.closeStdin()).resolves.toBeUndefined()
    expect(closed.socket.outbound).toHaveLength(0)
    closed.client.shutdownOwner()

    const interactive = clientWith({})
    const input = startInput()
    input.terminalSession = { type: 'conpty', columns: 80, rows: 24 }
    const interactiveAttachmentPromise = interactive.client.start(input)
    setImmediate(() => interactive.socket.receive(initialStatus()))
    const attachment = await interactiveAttachmentPromise
    interactive.socket.outbound.length = 0

    const resized = attachment.resizeTerminal({ columns: 120, rows: 40 })
    setImmediate(() => interactive.socket.receive(controlAccepted('resize_terminal', 2)))
    await resized
    expect(decodeRuntimeCommandBrokerFrame(
      interactive.socket.outbound[0]!,
      BROKER_CONTROL_MAX_BYTES,
    )).toMatchObject({ type: 'resize_terminal', columns: 120, rows: 40 })

    const closedStdin = attachment.closeStdin()
    setImmediate(() => interactive.socket.receive(controlAccepted('close_stdin', 3)))
    await closedStdin
    expect(decodeRuntimeCommandBrokerFrame(
      interactive.socket.outbound[1]!,
      BROKER_CONTROL_MAX_BYTES,
    )).toMatchObject({ type: 'close_stdin' })
    await expect(attachment.writeStdin('after-close')).rejects.toMatchObject({
      code: 'runtime_command_broker_control_unavailable',
    })
    const protocolError = new Promise<unknown>((resolve) => attachment.on('error', resolve))
    interactive.socket.receive({
      type: 'output',
      schemaVersion: 1,
      executionId: EXECUTION_ID,
      commandId: COMMAND_ID,
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 1,
      brokerEventSequence: 4,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'not_started',
      leaseEpoch: 1,
      stream: 'stderr',
      chunkBase64: Buffer.from('must-not-split-tty').toString('base64'),
    })
    await expect(protocolError).resolves.toMatchObject({
      code: 'runtime_command_broker_protocol_mismatch',
    })
    interactive.client.shutdownOwner()
  })

  it('streams stdin larger than one broker frame without rejecting stable tool input', async () => {
    const interactive = clientWith({})
    const input = startInput()
    input.terminalSession = { type: 'conpty', columns: 80, rows: 24 }
    const attachmentPromise = interactive.client.start(input)
    setImmediate(() => interactive.socket.receive(initialStatus()))
    const attachment = await attachmentPromise
    interactive.socket.outbound.length = 0
    const payload = Buffer.alloc(16 * 1024 * 2 + 37, 0x61)

    const written = attachment.writeStdin(payload)
    setImmediate(() => {
      interactive.socket.receive(controlAccepted('stdin', 2))
      setImmediate(() => {
        interactive.socket.receive(controlAccepted('stdin', 3))
        setImmediate(() => interactive.socket.receive(controlAccepted('stdin', 4)))
      })
    })
    await expect(written).resolves.toMatchObject({ accepted: true, requestType: 'stdin' })
    const received = Buffer.concat(interactive.socket.outbound.map((frame) => {
      const decoded = decodeRuntimeCommandBrokerFrame(
        frame,
        BROKER_CONTROL_MAX_BYTES,
      ) as { inputBase64: string }
      return Buffer.from(decoded.inputBase64, 'base64')
    }))
    expect(received.equals(payload)).toBe(true)
    interactive.client.shutdownOwner()
  })

  it('rejects an expired authorization before spawning or writing a strict bootstrap', async () => {
    const worker = fakeWorker()
    const workerSpawner = vi.fn(() => worker)
    const { client } = clientWith({ workerSpawner })
    const input = {
      ...startInput(),
      authorizationExpiresAtMs: 1_000,
      authorizationExpiresAtUptimeMs: 4_000,
    }

    await expect(client.start(input)).rejects.toBeInstanceOf(Error)
    expect(workerSpawner).not.toHaveBeenCalled()
    client.shutdownOwner()
  })

  it('rejects a missing deadline half or uptime expiry before worker spawn', async () => {
    for (const deadline of [
      { authorizationExpiresAtMs: 4_000 },
      { authorizationExpiresAtMs: 4_000, authorizationExpiresAtUptimeMs: 1_000 },
    ]) {
      const workerSpawner = vi.fn(() => fakeWorker())
      const { client } = clientWith({ workerSpawner, uptimeNow: () => 1_000 })

      await expect(client.start({
        ...startInput(),
        ...deadline,
      })).rejects.toBeInstanceOf(Error)
      expect(workerSpawner).not.toHaveBeenCalled()
      client.shutdownOwner()
    }
  })

  it('rechecks authorization after awaited Host preparation and before worker spawn', async () => {
    let observedNow = 1_000
    const workerSpawner = vi.fn(() => fakeWorker())
    const { client } = clientWith({
      workerSpawner,
      now: () => observedNow,
      prepareWorkerPath: vi.fn(async () => {
        observedNow = 4_000
      }),
    })
    const input = {
      ...startInput(),
      authorizationExpiresAtMs: 4_000,
      authorizationExpiresAtUptimeMs: 4_000,
    }

    await expect(client.start(input)).rejects.toBeInstanceOf(Error)
    expect(workerSpawner).not.toHaveBeenCalled()
    client.shutdownOwner()
  })

  it('requires three exact bounded lifecycle budgets and an independent startup ceiling', async () => {
    const malformed: RuntimeCommandBrokerStartInput[] = []
    for (const field of [
      'foregroundTimeoutMs',
      'backgroundLeaseMs',
      'hardSafetyTimeoutMs',
    ] as const) {
      for (const value of [0, 2_147_483_648, Number.NaN]) {
        malformed.push({ ...startInput(), [field]: value })
      }
      const missing = startInput() as unknown as Record<string, unknown>
      delete missing[field]
      malformed.push(missing as unknown as RuntimeCommandBrokerStartInput)
    }
    malformed.push({ ...startInput(), backgroundLeaseMs: 30_001 })
    malformed.push({ ...startInput(), deadlineAtMs: 61_001 })

    for (const input of malformed) {
      const workerSpawner = vi.fn(() => fakeWorker())
      const { client } = clientWith({ workerSpawner })
      await expect(client.start(input)).rejects.toMatchObject({
        code: 'runtime_command_broker_bootstrap_invalid',
      })
      expect(workerSpawner).not.toHaveBeenCalled()
      client.shutdownOwner()
    }
  })

  it('keeps Host-owned lifetime unavailable to closed-stdin pipes and restricted command launches', async () => {
    const userTerminal = { ...startInput(), lifetime: 'host_owned' as const, foregroundTimeoutMs: 0, backgroundLeaseMs: 0, hardSafetyTimeoutMs: 0, terminalSession: { type: 'conpty' as const, columns: 80, rows: 24 } }
    for (const input of [
      { ...userTerminal, terminalSession: { type: 'pipes' as const, stdinOpen: false } },
      { ...userTerminal, foregroundTimeoutMs: 1 },
      { ...userTerminal, sandboxLaunch: { type: 'explicit_host_full_access' as const, schemaVersion: 1 as const, policySha256: `sha256:${'a'.repeat(64)}` } },
    ]) {
      const workerSpawner = vi.fn(() => fakeWorker())
      const { client } = clientWith({ workerSpawner })
      await expect(client.start(input)).rejects.toMatchObject({ code: 'runtime_command_broker_bootstrap_invalid' })
      expect(workerSpawner).not.toHaveBeenCalled()
      client.shutdownOwner()
    }
  })

  it('rejects retired managed-network proxy fields and malformed offlineProxySettings before materialization', async () => {
    const policyJson = '{}'
    const policySha256 = `sha256:${createHash('sha256').update(policyJson).digest('hex')}`
    const elevatedLaunch = {
      type: 'codex_native_windows_elevated',
      schemaVersion: 2,
      policyJson,
      policySha256,
      stateRoot: String.raw`C:\runtime\sandbox-state`,
      ownerAccount: 'Owner',
      usePrivateDesktop: true,
      offlineProxySettings: { proxyPorts: [3128, 8081], allowLocalBinding: false },
    } as const
    const missingOfflineProxySettings = { ...elevatedLaunch } as Record<string, unknown>
    delete missingOfflineProxySettings.offlineProxySettings

    for (const malformed of [
      { ...elevatedLaunch, managedNetworkProxy: { proxyPorts: [3128], allowLocalBinding: false } },
      missingOfflineProxySettings,
      { ...elevatedLaunch, schemaVersion: 1 },
      { ...elevatedLaunch, offlineProxySettings: { proxyPorts: [8081, 3128], allowLocalBinding: false } },
      { ...elevatedLaunch, offlineProxySettings: { proxyPorts: [0], allowLocalBinding: false } },
      { type: 'host_process_containment', schemaVersion: 1, managedNetworkProxy: {} },
      { type: 'explicit_host_full_access', schemaVersion: 1, policySha256: POLICY_SHA256, managedNetworkProxy: {} },
      { type: 'codex_native_windows_unelevated', schemaVersion: 1, policyJson, policySha256, usePrivateDesktop: true, managedNetworkProxy: {} },
      { type: 'codex_native_windows_unelevated', schemaVersion: 1, policyJson, policySha256, usePrivateDesktop: true, proxyEnforced: true },
    ]) {
      const prepareWorkerPath = vi.fn(async () => undefined)
      const workerSpawner = vi.fn(() => fakeWorker())
      const { client } = clientWith({ prepareWorkerPath, workerSpawner })
      const input = startInput()
      input.sandboxLaunch = malformed as unknown as NonNullable<RuntimeCommandBrokerStartInput['sandboxLaunch']>
      await expect(client.start(input)).rejects.toMatchObject({ code: 'runtime_command_broker_bootstrap_invalid' })
      expect(prepareWorkerPath).not.toHaveBeenCalled()
      expect(workerSpawner).not.toHaveBeenCalled()
      client.shutdownOwner()
    }

    const unmanagedPrepareWorkerPath = vi.fn(async () => undefined)
    const unmanaged = clientWith({ prepareWorkerPath: unmanagedPrepareWorkerPath })
    const unmanagedInput = startInput()
    unmanagedInput.sandboxLaunch = {
      ...elevatedLaunch,
      offlineProxySettings: { proxyPorts: [3128, 8081, 9000], allowLocalBinding: true },
    } as unknown as NonNullable<RuntimeCommandBrokerStartInput['sandboxLaunch']>
    await expect(unmanaged.client.start(unmanagedInput)).rejects.toMatchObject({
      code: 'runtime_command_broker_bootstrap_invalid',
    })
    expect(unmanagedPrepareWorkerPath).toHaveBeenCalledOnce()
    unmanaged.client.shutdownOwner()
  })

  it('binds every elevated launch to the verified protected runner copy', async () => {
    const artifactRoot = path.resolve('.tmp/test-artifacts')
    mkdirSync(artifactRoot, { recursive: true })
    const runDirectory = mkdtempSync(path.join(artifactRoot, 'broker-protected-runner-'))
    const setupPath = path.join(runDirectory, 'hbs-windows-sandbox-setup.exe')
    const setupBytes = Buffer.from('setup-authority')
    writeFileSync(setupPath, setupBytes)
    const runnerSha256 = 'b'.repeat(64)
    const protectedRunnerIdentity = {
      volumeSerialNumber: '3'.repeat(16),
      fileId: '4'.repeat(32),
      linkCount: 1,
      sha256: runnerSha256,
      byteLength: 8_192,
    }
    const sourceRunnerPath = path.join(runDirectory, 'hbs-runtime-command-runner.exe')
    const stateRoot = fixedWindowsSandboxStateRoot()
    const protectedBinRoot = windowsCommandSandboxProtectedBinRoot(stateRoot)
    const protectedRunnerPath = path.win32.join(
      protectedBinRoot,
      runnerSha256,
      'hbs-runtime-command-runner.exe',
    )
    const protectedRunnerPreparer = vi.fn(async () => ({
      binRoot: protectedBinRoot,
      runnerPath: protectedRunnerPath,
      runnerSha256,
      expectedRunnerIdentity: protectedRunnerIdentity,
    }))
    const prepareWorkerPath = vi.fn(async () => ({
      runnerPath: sourceRunnerPath,
      runnerSha256,
      setupPath,
      setupSha256: createHash('sha256').update(setupBytes).digest('hex'),
    } as Awaited<ReturnType<NonNullable<
      RuntimeCommandBrokerClientDependencies['paths']['prepareWorkerPath']
    >>>))
    const worker = fakeWorker()
    const bootstrapChunks: Buffer[] = []
    worker.stdin.on('data', (chunk: Buffer) => bootstrapChunks.push(Buffer.from(chunk)))
    const { client, socket } = clientWith({
      workerSpawner: vi.fn(() => worker),
      prepareWorkerPath,
      protectedRunnerPreparer,
    })
    try {
      const policyJson = '{}'
      const policySha256 = `sha256:${createHash('sha256').update(policyJson).digest('hex')}`
      const input = startInput()
      input.sandboxLaunch = {
        type: 'codex_native_windows_elevated',
        schemaVersion: 2,
        policyJson,
        policySha256,
        stateRoot,
        ownerAccount: 'Owner',
        usePrivateDesktop: true,
        offlineProxySettings: { proxyPorts: [], allowLocalBinding: false },
      }
      const attachmentPromise = client.start(input)
      setImmediate(() => socket.receive(initialStatus()))
      await attachmentPromise

      const bootstrap = decodeRuntimeCommandBrokerFrame(
        Buffer.concat(bootstrapChunks),
        BROKER_BOOTSTRAP_MAX_BYTES,
      ) as { sandboxLaunch: Record<string, unknown> }
      expect(protectedRunnerPreparer).toHaveBeenCalledWith({
        stateRoot: input.sandboxLaunch.stateRoot,
        sourceRunnerPath,
        expectedRunnerSha256: runnerSha256,
      })
      expect(bootstrap.sandboxLaunch).toMatchObject({
        runnerPath: protectedRunnerPath,
        expectedRunnerIdentity: protectedRunnerIdentity,
      })
      expect(bootstrap.sandboxLaunch.runnerPath).not.toBe(sourceRunnerPath)
    } finally {
      client.shutdownOwner()
      rmSync(runDirectory, { recursive: true, force: true })
    }
  })

  it('fails closed before worker spawn on an unbound protected runner authority', async () => {
    const artifactRoot = path.resolve('.tmp/test-artifacts')
    mkdirSync(artifactRoot, { recursive: true })
    const runDirectory = mkdtempSync(path.join(artifactRoot, 'broker-invalid-protected-runner-'))
    const setupPath = path.join(runDirectory, 'hbs-windows-sandbox-setup.exe')
    const setupBytes = Buffer.from('setup-authority')
    writeFileSync(setupPath, setupBytes)
    const runnerSha256 = 'b'.repeat(64)
    const sourceRunnerPath = path.join(runDirectory, 'hbs-runtime-command-runner.exe')
    const stateRoot = fixedWindowsSandboxStateRoot()
    const protectedBinRoot = windowsCommandSandboxProtectedBinRoot(stateRoot)
    const protectedRunnerPath = path.win32.join(
      protectedBinRoot,
      runnerSha256,
      'hbs-runtime-command-runner.exe',
    )
    const identity = {
      volumeSerialNumber: '3'.repeat(16),
      fileId: '4'.repeat(32),
      linkCount: 1,
      sha256: runnerSha256,
      byteLength: 8_192,
    }
    const validAuthority = {
      binRoot: protectedBinRoot,
      runnerPath: protectedRunnerPath,
      runnerSha256,
      expectedRunnerIdentity: identity,
    }
    const prepareWorkerPath = vi.fn(async () => ({
      runnerPath: sourceRunnerPath,
      runnerSha256,
      setupPath,
      setupSha256: createHash('sha256').update(setupBytes).digest('hex'),
    } as Awaited<ReturnType<NonNullable<
      RuntimeCommandBrokerClientDependencies['paths']['prepareWorkerPath']
    >>>))

    try {
      for (const invalidAuthority of [
        { ...validAuthority, runnerPath: sourceRunnerPath },
        {
          ...validAuthority,
          binRoot: path.join(runDirectory, 'alternate-bin'),
          runnerPath: path.join(
            runDirectory,
            'alternate-bin',
            runnerSha256,
            'hbs-runtime-command-runner.exe',
          ),
        },
        {
          ...validAuthority,
          expectedRunnerIdentity: { ...identity, linkCount: 2 },
        },
      ]) {
        const workerSpawner = vi.fn(() => fakeWorker())
        const { client } = clientWith({
          workerSpawner,
          prepareWorkerPath,
          protectedRunnerPreparer: async () => invalidAuthority,
        })
        const input = startInput()
        const policyJson = '{}'
        input.sandboxLaunch = {
          type: 'codex_native_windows_elevated',
          schemaVersion: 2,
          policyJson,
          policySha256: `sha256:${createHash('sha256').update(policyJson).digest('hex')}`,
          stateRoot,
          ownerAccount: 'Owner',
          usePrivateDesktop: true,
          offlineProxySettings: { proxyPorts: [], allowLocalBinding: false },
        }

        await expect(client.start(input)).rejects.toMatchObject({
          code: 'runtime_command_broker_bootstrap_invalid',
        })
        expect(workerSpawner).not.toHaveBeenCalled()
        client.shutdownOwner()
      }
    } finally {
      rmSync(runDirectory, { recursive: true, force: true })
    }
  })

  it('rejects an arbitrary elevated state root before protected-runner or worker filesystem effects', async () => {
    const artifactRoot = path.resolve('.tmp/test-artifacts')
    mkdirSync(artifactRoot, { recursive: true })
    const runDirectory = mkdtempSync(path.join(artifactRoot, 'broker-arbitrary-state-root-'))
    const setupPath = path.join(runDirectory, 'hbs-windows-sandbox-setup.exe')
    const sourceRunnerPath = path.join(runDirectory, 'hbs-runtime-command-runner.exe')
    const setupBytes = Buffer.from('setup-authority')
    const runnerBytes = Buffer.from('runner-authority')
    writeFileSync(setupPath, setupBytes)
    writeFileSync(sourceRunnerPath, runnerBytes)
    const runnerSha256 = createHash('sha256').update(runnerBytes).digest('hex')
    const arbitraryStateRoot = path.join(
      runDirectory,
      'arbitrary-host-root',
      'windows-sandbox',
    )
    const arbitraryBinRoot = windowsCommandSandboxProtectedBinRoot(arbitraryStateRoot)
    const protectedRunnerPreparer = vi.fn(prepareWindowsCommandSandboxProtectedRunner)
    const workerSpawner = vi.fn(() => fakeWorker())
    const prepareWorkerPath = vi.fn(async () => ({
      runnerPath: sourceRunnerPath,
      runnerSha256,
      setupPath,
      setupSha256: createHash('sha256').update(setupBytes).digest('hex'),
    } as Awaited<ReturnType<NonNullable<
      RuntimeCommandBrokerClientDependencies['paths']['prepareWorkerPath']
    >>>))
    const { client } = clientWith({
      workerSpawner,
      prepareWorkerPath,
      protectedRunnerPreparer,
    })
    const input = startInput()
    const policyJson = '{}'
    input.sandboxLaunch = {
      type: 'codex_native_windows_elevated',
      schemaVersion: 2,
      policyJson,
      policySha256: `sha256:${createHash('sha256').update(policyJson).digest('hex')}`,
      stateRoot: arbitraryStateRoot,
      ownerAccount: 'Owner',
      usePrivateDesktop: true,
      offlineProxySettings: { proxyPorts: [], allowLocalBinding: false },
    }

    try {
      expect(existsSync(arbitraryBinRoot)).toBe(false)
      await expect(client.start(input)).rejects.toMatchObject({
        code: 'runtime_command_broker_bootstrap_invalid',
      })
      expect(protectedRunnerPreparer).not.toHaveBeenCalled()
      expect(workerSpawner).not.toHaveBeenCalled()
      expect(existsSync(arbitraryBinRoot)).toBe(false)
    } finally {
      client.shutdownOwner()
      rmSync(runDirectory, { recursive: true, force: true })
    }
  })

  it('fails closed before dispatch when a native launch omits the Host desktop selection', async () => {
    const policyJson = '{}'
    const policySha256 = `sha256:${createHash('sha256').update(policyJson).digest('hex')}`
    const workerSpawner = vi.fn(() => fakeWorker())
    const { client } = clientWith({ workerSpawner })
    const input = startInput()
    input.sandboxLaunch = {
      type: 'codex_native_windows_unelevated',
      schemaVersion: 1,
      policyJson,
      policySha256,
    } as unknown as NonNullable<RuntimeCommandBrokerStartInput['sandboxLaunch']>

    await expect(client.start(input)).rejects.toMatchObject({
      code: 'runtime_command_broker_bootstrap_invalid',
    })
    expect(workerSpawner).not.toHaveBeenCalled()
    client.shutdownOwner()
  })

  it('restores evidence from an authenticated live status and rejects a conflicting terminal', async () => {
    const { client, socket } = clientWith({})
    const attachmentPromise = client.start(startInput())
    setImmediate(() => socket.receive(initialStatus(fullAccessEvidence())))
    const attachment = await attachmentPromise
    expect(attachment.sandboxEvidence).toEqual(fullAccessEvidence())

    const protocolError = new Promise<unknown>((resolve) => attachment.on('error', resolve))
    socket.receive({
      type: 'terminal',
      schemaVersion: 1,
      executionId: EXECUTION_ID,
      commandId: COMMAND_ID,
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 3,
      brokerEventSequence: 2,
      ownershipState: 'settled',
      state: 'settled',
      observation: 'terminal_observed',
      leaseEpoch: 1,
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
      outputBytes: 0,
      outputTruncated: false,
      observedAtMs: 1_001,
      sandboxEvidence: fullAccessEvidence(`sha256:${'f'.repeat(64)}`),
    })

    await expect(protocolError).resolves.toMatchObject({
      code: 'runtime_command_broker_protocol_mismatch',
    })
    expect(attachment.terminalFact).toBeUndefined()
    client.shutdownOwner()
  })

  it('keeps legacy or terminal-mismatched evidence recovery-only during a live start', async () => {
    const conptyEvidence = {
      ...fullAccessEvidence(),
      terminalSession: { type: 'conpty', columns: 80, rows: 24 },
    } as RuntimeCommandSandboxEvidence
    for (const evidence of [legacyFullAccessEvidence(), conptyEvidence]) {
      const { client, socket } = clientWith({})
      const started = client.start(startInput())
      setImmediate(() => socket.receive(initialStatus(evidence)))
      await expect(started).rejects.toMatchObject({
        code: 'runtime_command_broker_protocol_mismatch',
      })
      client.shutdownOwner()
    }
  })

  it('restores evidence from an authenticated terminal receipt when the pipe is unavailable', async () => {
    const payload: RuntimeCommandBrokerTerminalPayload = {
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
      observedAtMs: 1_001,
      sandboxEvidence: fullAccessEvidence(),
    }
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const { client } = clientWith({
      connector: vi.fn(async () => {
        throw new RuntimeCommandBrokerClientError('runtime_command_broker_connection_failed')
      }),
      receiptReader: vi.fn(async () => Buffer.from(JSON.stringify(receipt))),
    })

    const attachment = await client.start(startInput())

    expect(attachment.sandboxEvidence).toEqual(fullAccessEvidence())
    expect(attachment.terminalFact).toEqual(payload)
    client.shutdownOwner()
  })

  it('recovers a post-authentication not-started setup failure instead of reporting owner loss', async () => {
    const payload = notStartedSetupFailurePayload()
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const receiptReader = vi.fn(async () => Buffer.from(JSON.stringify(receipt)))
    const { client, socket } = clientWith({ receiptReader })
    const started = client.start(startInput())
    setImmediate(() => socket.receive(initialStatus()))
    const attachment = await started
    const ownerLoss = vi.fn()
    const terminalObserved = new Promise<unknown>((resolve) => {
      attachment.on('terminal', resolve)
    })
    attachment.on('owner_loss', ownerLoss)

    socket.destroy()

    await expect(terminalObserved).resolves.toEqual(payload)
    expect(attachment.terminalFact).toEqual(payload)
    expect(ownerLoss).not.toHaveBeenCalled()
    expect(receiptReader).toHaveBeenCalled()
    client.shutdownOwner()
  })

  it('recovers an authenticated startup-unknown receipt without claiming the target never started', async () => {
    const payload = unknownRunnerFailurePayload()
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const { client } = clientWith({
      connector: vi.fn(async () => {
        throw new RuntimeCommandBrokerClientError('runtime_command_broker_connection_failed')
      }),
      receiptReader: vi.fn(async () => Buffer.from(JSON.stringify(receipt))),
    })

    const attachment = await client.start(startInput())

    expect(attachment.targetProcessSpawnState).toBe('unknown')
    expect(attachment.terminalFact).toEqual(payload)
    expect(attachment.terminalFact).toMatchObject({
      targetProcessSpawnState: 'unknown',
      finalStateKnown: false,
      reasonCode: 'runtime_sandbox_runner_rejected',
    })
    client.shutdownOwner()
  })

  it('recovers the exact startup-unknown receipt after authenticated status and socket loss', async () => {
    const payload = unknownRunnerFailurePayload()
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const receiptReader = vi.fn(async () => Buffer.from(JSON.stringify(receipt)))
    const { client, socket } = clientWith({ receiptReader })
    const started = client.start(startInput())
    setImmediate(() => socket.receive(initialStatus()))
    const attachment = await started
    const ownerLoss = vi.fn()
    const terminalObserved = new Promise<unknown>((resolve) => {
      attachment.on('terminal', resolve)
    })
    attachment.on('owner_loss', ownerLoss)

    socket.destroy()

    await expect(terminalObserved).resolves.toEqual(payload)
    expect(attachment.targetProcessSpawnState).toBe('unknown')
    expect(attachment.terminalFact).toEqual(payload)
    expect(ownerLoss).not.toHaveBeenCalled()
    client.shutdownOwner()
  })

  it('does not widen startup recovery to a re-signed unknown receipt outside the exact window', async () => {
    const payload: RuntimeCommandBrokerTerminalPayload = {
      ...unknownRunnerFailurePayload(),
      controlVersion: 3,
      brokerEventSequence: 3,
    }
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const { client } = clientWith({
      connector: vi.fn(async () => {
        throw new RuntimeCommandBrokerClientError('runtime_command_broker_connection_failed')
      }),
      receiptReader: vi.fn(async () => Buffer.from(JSON.stringify(receipt))),
    })

    await expect(client.start(startInput())).rejects.toMatchObject({
      code: 'runtime_command_broker_connection_failed',
    })
    client.shutdownOwner()
  })

  it('authenticates a native terminal receipt in Main and serializes only its display projection', async () => {
    const sandbox = createReadyWorkspaceWriteSandbox()
    const evidence = unelevatedWorkspaceWriteEvidence(sandbox.policy.policySha256)
    const payload = settledPayload(evidence)
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const { client } = clientWith({
      connector: vi.fn(async () => {
        throw new RuntimeCommandBrokerClientError('runtime_command_broker_connection_failed')
      }),
      receiptReader: vi.fn(async () => Buffer.from(JSON.stringify(receipt))),
    })

    const attachment = await client.start(nativeStartInput(sandbox))

    expect(attachment.terminalFact).toEqual(payload)
    expect(attachment.sandboxEvidence).toEqual(evidence)
    expect(attachment.sandboxEvidence).toMatchObject({
      type: 'codex_native_windows_unelevated',
      schemaVersion: 3,
      policySha256: sandbox.policy.policySha256,
      networkAccess: 'restricted',
      filesystemEnforcement: 'capability_acl_and_write_restricted_token',
      networkEnforcement: 'environment_offline_controls',
      processTreeEnforcement: 'atomic_job_assignment',
      restrictedTokenFlags: 0x0d,
      jobLimitFlags: 0x2800,
      jobAllowsBreakaway: true,
    })

    const sandboxReceipt = buildProviderNeutralCommandSandboxReceipt({
      sandbox,
      evidence: attachment.sandboxEvidence,
    })
    expect(sandboxReceipt).toEqual({
      status: 'ready',
      labels: UNELEVATED_WORKSPACE_WRITE_LABELS,
    })
    if (sandboxReceipt.status !== 'ready') {
      throw new Error(`Unexpected native Sandbox receipt: ${sandboxReceipt.status}`)
    }

    const providerResult = {
      status: 'completed',
      ok: true,
      durableCoordinationUsed: false,
      targetProcessSpawnState: 'started',
      targetProcessFinalStateKnown: true,
      exitCode: 0,
      output: '(no output)',
      outputTruncated: false,
      sandboxMode: sandbox.policy.mode,
      sandbox: sandboxReceipt.labels,
    } satisfies ProviderNeutralCommandExecutionResult
    const runtimeToolResult = adaptProviderNeutralCommandResultToRuntimeTool(providerResult)
    const ipcRoundTrip = JSON.parse(JSON.stringify(runtimeToolResult)) as {
      readonly data?: { readonly commandExecution?: unknown }
    }
    const rendererProjection = parseCommandExecutionTypedRunnerResultProjection({
      capabilityName: 'run_command',
      value: ipcRoundTrip.data?.commandExecution,
    })

    expect(rendererProjection?.sandboxDisplayLabels).toEqual(UNELEVATED_WORKSPACE_WRITE_LABELS)
    expect(rendererProjection?.sandboxDisplayLabels).not.toHaveProperty('source')
    expect(rendererProjection?.sandboxDisplayLabels).not.toHaveProperty('childProcessesContained')

    client.shutdownOwner()
  })

  it('rejects a tampered terminal receipt HMAC instead of projecting its evidence', async () => {
    const payload = settledPayload(fullAccessEvidence())
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const receiptReader = vi.fn(async () => Buffer.from(JSON.stringify({
      ...receipt,
      hmacSha256: receipt.hmacSha256 === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64),
    })))
    const { client } = clientWith({
      connector: vi.fn(async () => {
        throw new RuntimeCommandBrokerClientError('runtime_command_broker_connection_failed')
      }),
      receiptReader,
    })

    await expect(client.start(startInput())).rejects.toMatchObject({
      code: 'runtime_command_broker_connection_failed',
    })
    expect(receiptReader).toHaveBeenCalled()
    client.shutdownOwner()
  })

  it('rejects re-signed native evidence whose policy SHA differs from Host authority', async () => {
    const sandbox = createReadyWorkspaceWriteSandbox()
    const mismatchedEvidence = unelevatedWorkspaceWriteEvidence(`sha256:${'f'.repeat(64)}`)
    const payload = settledPayload(mismatchedEvidence)
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    const { client } = clientWith({
      connector: vi.fn(async () => {
        throw new RuntimeCommandBrokerClientError('runtime_command_broker_connection_failed')
      }),
      receiptReader: vi.fn(async () => Buffer.from(JSON.stringify(receipt))),
    })

    const attachment = await client.start(nativeStartInput(sandbox))

    expect(attachment.sandboxEvidence).toEqual(mismatchedEvidence)
    expect(attachment.sandboxEvidence?.policySha256).not.toBe(sandbox.policy.policySha256)
    expect(buildProviderNeutralCommandSandboxReceipt({
      sandbox,
      evidence: attachment.sandboxEvidence,
    })).toEqual({
      status: 'mismatch',
      reasonCode: 'sandbox_runtime_evidence_mismatch',
    })
    client.shutdownOwner()
  })

  it.each([undefined, 25, 2500])('keeps slow authenticated recovery reads governed by the explicit timeout %s', async explicitTimeout => {
    if (explicitTimeout === undefined) vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const payload = settledPayload(fullAccessEvidence())
    const receipt = { payload, hmacSha256: createHmac('sha256', Buffer.from(LEASE_TOKEN, 'base64')).update(JSON.stringify(payload)).digest('hex') }
    const connector = vi.fn(async () => { throw new Error('Recovery must not reopen the broker pipe') })
    const { client } = clientWith({ connector, responseTimeoutMs: explicitTimeout ?? null,
      receiptReader: async () => await new Promise(resolve => setTimeout(() => resolve(Buffer.from(JSON.stringify(receipt))), explicitTimeout === undefined ? 2100 : explicitTimeout === 25 ? 75 : 1300)) })
    try {
      const pending = client.reconnect({ commandId: COMMAND_ID, executionId: EXECUTION_ID, leaseToken: LEASE_TOKEN, leaseEpoch: 1,
        controlVersion: 2, brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${createHash('sha256').update(EXECUTION_ID).digest('hex')}`, terminalControlVersions: [3] })
      const observed = pending.then(value => ({ value }), error => ({ error }))
      if (explicitTimeout === undefined) await vi.advanceTimersByTimeAsync(2101)
      expect(await observed).toMatchObject(explicitTimeout !== 25
        ? { value: { snapshot: payload } } : { error: { code: 'runtime_command_broker_connection_failed' } })
      expect(connector).not.toHaveBeenCalled()
    } finally { client.shutdownOwner() }
  })

  it.each(['caller', 'owner'] as const)('cancels an in-flight recovery read from the %s without opening a live control channel', async source => {
    const controller = new AbortController()
    const connector = vi.fn(async () => { throw new Error('Recovery must not reopen the broker pipe') })
    const { client } = clientWith({ connector, responseTimeoutMs: null, receiptReader: async () => await new Promise(() => {}) })
    try {
      const pending = client.reconnect({ commandId: COMMAND_ID, executionId: EXECUTION_ID, leaseToken: LEASE_TOKEN, leaseEpoch: 1,
        controlVersion: 2, brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${createHash('sha256').update(EXECUTION_ID).digest('hex')}`, terminalControlVersions: [3], signal: controller.signal })
      const checked = expect(pending).rejects.toThrow(source === 'caller' ? 'User stopped' : 'runtime_command_broker_control_unavailable')
      if (source === 'caller') controller.abort(new Error('User stopped'))
      else client.shutdownOwner()
      await checked
      expect(connector).not.toHaveBeenCalled()
    } finally { client.shutdownOwner() }
  })

  it('rejects a wrong token without consuming a native-ordered terminal receipt', async () => {
    const connector = vi.fn(async () => {
      throw new Error('reconnect must not open the broker pipe')
    })
    const payload = settledPayload(fullAccessEvidence())
    // Model the Rust serde receipt directly: its nested evidence field order is
    // authenticated before the Host projects that evidence into normalized order.
    const receipt = {
      payload,
      hmacSha256: createHmac('sha256', Buffer.from(LEASE_TOKEN, 'base64'))
        .update(JSON.stringify(payload))
        .digest('hex'),
    }
    const receiptReader = vi.fn(async () => Buffer.from(JSON.stringify(receipt)))
    const { client } = clientWith({
      connector,
      receiptReader,
    })
    const reconnect = {
      commandId: COMMAND_ID,
      executionId: EXECUTION_ID,
      leaseToken: LEASE_TOKEN,
      leaseEpoch: 1,
      controlVersion: 2,
      brokerEndpointRef: `runtime-command-broker-endpoint-sha256:${createHash('sha256')
        .update(EXECUTION_ID)
        .digest('hex')}`,
      terminalControlVersions: [3],
    }

    await expect(client.reconnect({
      ...reconnect,
      leaseToken: Buffer.alloc(32, 8).toString('base64'),
    })).rejects.toMatchObject({ code: 'runtime_command_broker_connection_failed' })
    expect(receiptReader).toHaveBeenCalledOnce()
    const recovered = await client.reconnect(reconnect)

    expect(recovered).toEqual({ snapshot: payload })
    expect('attachment' in recovered).toBe(false)
    expect(connector).not.toHaveBeenCalled()
    expect(receiptReader).toHaveBeenCalled()
    client.shutdownOwner()
  })
})
