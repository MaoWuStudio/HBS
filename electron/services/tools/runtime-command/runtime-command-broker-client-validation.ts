// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import path from 'path'
import type { Writable } from 'stream'

import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from '@shared/commands/runtimeCommandLimits'
import { isRuntimeCommandAuthorizationDeadlineCurrent } from './runtime-command-authorization-deadline'
import {
  RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS,
  RuntimeCommandBrokerClientError,
  type RuntimeCommandBrokerClientDependencies,
  type RuntimeCommandBrokerClientErrorCode,
  type RuntimeCommandBrokerReconnectInput,
  type RuntimeCommandBrokerStartInput,
  type RuntimeCommandOfflineProxySettingsLaunch,
  type RuntimeCommandSandboxLaunch,
  type RuntimeCommandSandboxPolicyRootAuthority,
} from './runtime-command-broker-client-contract'
import {
  type RuntimeCommandBrokerEnvelope,
  type RuntimeCommandBrokerObservation,
} from './runtime-command-broker-protocol'
import { deriveRuntimeCommandBrokerEndpointRef } from './runtime-command-execution-credential'
import { validateRuntimeCommandExecutionId } from './runtime-command-execution-identity'
import {
  captureRuntimeCommandFilesystemIdentity,
  isRuntimeCommandExecutableIdentity,
  isRuntimeCommandFilesystemIdentity,
} from './runtime-command-filesystem-identity'
import type { RuntimeCommandBrokerWorkerAuthority } from './runtime-command-native-bundle-authority'
import {
  normalizeRuntimeCommandTerminalSession,
  type RuntimeCommandTerminalSession,
} from './runtime-command-terminal-session'
import {
  validateWindowsCommandSandboxProtectedRunnerAuthority,
  type WindowsCommandSandboxProtectedRunnerAuthority,
} from './windows-command-sandbox-protected-runner'

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const COMMAND_ID = /^runtime-command-[A-Za-z0-9._:-]{1,112}$/
const SAFE_ENDPOINT_REF = /^[a-z0-9][a-z0-9:_-]{2,95}sha256:[a-f0-9]{64}$/
const PIPE_PREFIX = '\\\\.\\pipe\\hbs-runtime-command-broker-'
const DEFAULT_RESPONSE_TIMEOUT_MS = 5_000

export function normalizeStartInput(
  input: RuntimeCommandBrokerStartInput,
  dependencies: RuntimeCommandBrokerClientDependencies,
) {
  if (!COMMAND_ID.test(input.commandId)) throw clientError('runtime_command_broker_bootstrap_invalid')
  const executionId = validateRuntimeCommandExecutionId(input.executionId)
  const leaseToken = validateLeaseToken(input.leaseToken)
  const leaseEpoch = positiveInteger(input.leaseEpoch)
  const executablePath = validateWindowsAbsolutePath(input.executablePath, 'runtime_command_broker_bootstrap_invalid')
  const targetExecutablePath = validateWindowsAbsolutePath(
    input.targetExecutablePath,
    'runtime_command_broker_bootstrap_invalid',
  )
  const cwd = validateWindowsAbsolutePath(input.cwd, 'runtime_command_broker_bootstrap_invalid')
  if (
    !Array.isArray(input.argv)
    || input.argv.some((value) => typeof value !== 'string' || value.length > 32_767 || value.includes('\0'))
  ) throw clientError('runtime_command_broker_bootstrap_invalid')
  if (!isRecord(input.env)) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  const env = Object.entries(input.env)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => {
      if (!isSafeTargetEnvironmentKey(key)
        || typeof value !== 'string'
        || value.length > 32_767
        || value.includes('\0')) {
        throw clientError('runtime_command_broker_bootstrap_invalid')
      }
      return { key, value }
    })
  if (input.lifetime !== undefined && input.lifetime !== 'host_owned') throw clientError('runtime_command_broker_bootstrap_invalid')
  const hostOwnedLifetime = input.lifetime === 'host_owned'
  const foregroundTimeoutMs = hostOwnedLifetime ? input.foregroundTimeoutMs : positiveInteger(input.foregroundTimeoutMs)
  const backgroundLeaseMs = hostOwnedLifetime ? input.backgroundLeaseMs : positiveInteger(input.backgroundLeaseMs)
  const hardSafetyTimeoutMs = hostOwnedLifetime ? input.hardSafetyTimeoutMs : positiveInteger(input.hardSafetyTimeoutMs)
  if (
    (hostOwnedLifetime && (foregroundTimeoutMs !== 0 || backgroundLeaseMs !== 0 || hardSafetyTimeoutMs !== 0))
    || foregroundTimeoutMs > RUNTIME_COMMAND_MAX_TIMEOUT_MS
    || backgroundLeaseMs > RUNTIME_COMMAND_MAX_TIMEOUT_MS
    || hardSafetyTimeoutMs > RUNTIME_COMMAND_MAX_TIMEOUT_MS
    || backgroundLeaseMs > hardSafetyTimeoutMs
  ) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  const deadlineAtMs = positiveInteger(input.deadlineAtMs)
  const observedNow = dependencies.now()
  if (
    !Number.isSafeInteger(observedNow)
    || observedNow <= 0
    || deadlineAtMs <= observedNow
    || deadlineAtMs - observedNow > RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS
  ) throw clientError('runtime_command_broker_bootstrap_invalid')
  const authorizationExpiresAtMs = input.authorizationExpiresAtMs === undefined
    ? undefined
    : positiveInteger(input.authorizationExpiresAtMs)
  const authorizationExpiresAtUptimeMs = input.authorizationExpiresAtUptimeMs === undefined
    ? undefined
    : positiveInteger(input.authorizationExpiresAtUptimeMs)
  if ((authorizationExpiresAtMs === undefined) !== (authorizationExpiresAtUptimeMs === undefined)) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  if (authorizationExpiresAtMs !== undefined && !isRuntimeCommandAuthorizationDeadlineCurrent({
    wallClockExpiresAtMs: authorizationExpiresAtMs,
    uptimeExpiresAtMs: authorizationExpiresAtUptimeMs,
    wallClockNowMs: observedNow,
    uptimeNowMs: dependencies.uptimeNow(),
  })) {
    throw clientError('hbs_command_authorization_expired')
  }
  const maxOutputBytes = positiveInteger(input.maxOutputBytes)
  const sandboxLaunch = normalizeRuntimeCommandSandboxLaunch(input.sandboxLaunch)
  const sandboxPolicyRootAuthorities = normalizeSandboxPolicyRootAuthorities(
    input.sandboxPolicyRootAuthorities,
  )
  if (sandboxPolicyRootAuthorities !== undefined && (
    sandboxLaunch.type !== 'codex_native_windows_elevated'
      && sandboxLaunch.type !== 'codex_native_windows_unelevated')
  ) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  let terminalSession: RuntimeCommandTerminalSession
  try {
    terminalSession = normalizeRuntimeCommandTerminalSession(input.terminalSession)
    if (terminalSession.type === 'posix-pty') throw clientError('runtime_command_broker_bootstrap_invalid')
  } catch {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  if (hostOwnedLifetime && (sandboxLaunch.type !== 'host_process_containment'
    || terminalSession.type !== 'conpty' && !terminalSession.stdinOpen)) throw clientError('runtime_command_broker_bootstrap_invalid')
  return {
    ...(hostOwnedLifetime ? { lifetime: 'host_owned' as const } : {}),
    commandId: input.commandId,
    executionId,
    leaseToken,
    leaseEpoch,
    executablePath,
    targetExecutablePath,
    argv: [...input.argv],
    cwd,
    sandboxLaunch,
    terminalSession,
    env,
    deadlineAtMs,
    ...(authorizationExpiresAtMs === undefined
      ? {}
      : { authorizationExpiresAtMs, authorizationExpiresAtUptimeMs }),
    ...(sandboxPolicyRootAuthorities === undefined
      ? {}
      : { sandboxPolicyRootAuthorities }),
    foregroundTimeoutMs,
    backgroundLeaseMs,
    hardSafetyTimeoutMs,
    maxOutputBytes,
  }
}

export function normalizeSandboxPolicyRootAuthorities(
  input: RuntimeCommandBrokerStartInput['sandboxPolicyRootAuthorities'],
): readonly RuntimeCommandSandboxPolicyRootAuthority[] | undefined {
  if (input === undefined) return undefined
  if (
    !Array.isArray(input)
    || input.length === 0
    || Object.keys(input).length !== input.length
  ) throw clientError('runtime_command_broker_bootstrap_invalid')
  const seenPaths = new Set<string>()
  const seenIdentities = new Set<string>()
  return Object.freeze(input.map((entry) => {
    if (!isRecord(entry) || !hasOnlyKeys(
      entry,
      ['canonicalPath', 'access', 'authorityScope', 'expectedKind', 'expectedIdentity'],
    )) {
      throw clientError('runtime_command_broker_bootstrap_invalid')
    }
    const canonicalPath = validateWindowsAbsolutePath(
      entry.canonicalPath,
      'runtime_command_broker_bootstrap_invalid',
    )
    const key = path.win32.normalize(canonicalPath).toLowerCase()
    if (
      (entry.expectedKind !== 'directory'
        && entry.expectedKind !== 'file'
        && entry.expectedKind !== 'file_identity'
        && entry.expectedKind !== 'reparse_point')
      || !isRuntimeCommandFilesystemIdentity(entry.expectedIdentity)
      || (entry.expectedKind === 'directory'
        || entry.expectedKind === 'file_identity'
        || entry.expectedKind === 'reparse_point'
        ? Object.keys(entry.expectedIdentity).length !== 3
        : !isRuntimeCommandExecutableIdentity(entry.expectedIdentity)
          || Object.keys(entry.expectedIdentity).length !== 5)
    ) throw clientError('runtime_command_broker_bootstrap_invalid')
    const identity = entry.expectedIdentity
    const identityKey = `${identity.volumeSerialNumber}:${identity.fileId}`
    if (
      canonicalPath.includes('/')
      || path.win32.normalize(canonicalPath) !== canonicalPath
      || seenPaths.has(key)
      || seenIdentities.has(identityKey)
      || (entry.access !== 'read'
        && entry.access !== 'write'
        && entry.access !== 'read_only_carveout'
        && entry.access !== 'deny_carveout'
        && entry.access !== 'namespace')
      || (entry.authorityScope !== 'turn_snapshot'
        && entry.authorityScope !== 'additional_permissions')
      || (entry.authorityScope === 'additional_permissions'
        && entry.access === 'deny_carveout')
      || (entry.expectedKind === 'reparse_point'
        && entry.authorityScope !== 'additional_permissions')
      || (entry.access === 'namespace'
        && (entry.authorityScope !== 'additional_permissions'
          || (entry.expectedKind !== 'directory'
            && entry.expectedKind !== 'reparse_point')))
      || (entry.expectedKind === 'file_identity'
        && entry.authorityScope !== 'additional_permissions')
      || (entry.expectedKind === 'file'
        && (entry.access === 'write'
          || (entry.access === 'read' && entry.authorityScope !== 'turn_snapshot')))
    ) throw clientError('runtime_command_broker_bootstrap_invalid')
    seenPaths.add(key)
    seenIdentities.add(identityKey)
    return Object.freeze({
      canonicalPath,
      access: entry.access,
      authorityScope: entry.authorityScope,
      expectedKind: entry.expectedKind,
      expectedIdentity: Object.freeze({ ...entry.expectedIdentity }),
    })
  }))
}

export function normalizeRuntimeCommandSandboxLaunch(
  input: RuntimeCommandSandboxLaunch | undefined,
): RuntimeCommandSandboxLaunch {
  if (input === undefined) {
    return Object.freeze({ type: 'host_process_containment', schemaVersion: 1 })
  }
  if (!isRecord(input)) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  if (input.type === 'host_process_containment') {
    if (input.schemaVersion !== 1
      || !hasOnlyKeys(input, ['type', 'schemaVersion'])) rejectSandboxLaunch()
    return Object.freeze({ type: input.type, schemaVersion: 1 })
  }
  if (input.type === 'explicit_host_full_access') {
    if (
      input.schemaVersion !== 1
      || !hasOnlyKeys(input, ['type', 'schemaVersion', 'policySha256'])
      || !isPolicySha256(input.policySha256)
    ) rejectSandboxLaunch()
    return Object.freeze({
      type: input.type,
      schemaVersion: 1,
      policySha256: input.policySha256,
    })
  }
  if (input.type === 'codex_native_windows_unelevated') {
    if (
      input.schemaVersion !== 1
      || !hasOnlyKeys(input, [
        'type', 'schemaVersion', 'policyJson', 'policySha256', 'usePrivateDesktop',
      ])
      || typeof input.policyJson !== 'string'
      || input.policyJson.length === 0
      || !isPolicySha256(input.policySha256)
      || `sha256:${createHash('sha256').update(input.policyJson, 'utf8').digest('hex')}`
        !== input.policySha256
      || typeof input.usePrivateDesktop !== 'boolean'
    ) rejectSandboxLaunch()
    return Object.freeze({
      type: input.type,
      schemaVersion: 1,
      policyJson: input.policyJson,
      policySha256: input.policySha256,
      usePrivateDesktop: input.usePrivateDesktop,
    })
  }
  if (input.type !== 'codex_native_windows_elevated'
    || input.schemaVersion !== 2
    || !hasOnlyKeys(input, [
      'type', 'schemaVersion', 'policyJson', 'policySha256', 'stateRoot', 'ownerAccount',
      'usePrivateDesktop', 'offlineProxySettings',
    ])
    || typeof input.policyJson !== 'string'
    || input.policyJson.length === 0
    || !isPolicySha256(input.policySha256)
    || `sha256:${createHash('sha256').update(input.policyJson, 'utf8').digest('hex')}`
      !== input.policySha256
    || typeof input.ownerAccount !== 'string'
    || input.ownerAccount.trim().length === 0
    || input.ownerAccount.length > 256
    || input.ownerAccount.includes('\0')
    || input.ownerAccount.includes('/')
    || typeof input.usePrivateDesktop !== 'boolean'
  ) rejectSandboxLaunch()
  const offlineProxySettings = normalizeOfflineProxySettingsLaunch(input.offlineProxySettings)
  return Object.freeze({
    type: input.type,
    schemaVersion: 2,
    policyJson: input.policyJson,
    policySha256: input.policySha256,
    stateRoot: validateWindowsAbsolutePath(
      input.stateRoot,
      'runtime_command_broker_bootstrap_invalid',
    ),
    ownerAccount: input.ownerAccount,
    usePrivateDesktop: input.usePrivateDesktop,
    offlineProxySettings,
  })
}

export function normalizeOfflineProxySettingsLaunch(
  input: unknown,
): Readonly<RuntimeCommandOfflineProxySettingsLaunch> {
  if (!isRecord(input)
    || !hasOnlyKeys(input, ['proxyPorts', 'allowLocalBinding'])
    || !Array.isArray(input.proxyPorts)
    || Object.keys(input.proxyPorts).length !== input.proxyPorts.length
    || input.proxyPorts.some((port) => (
      !Number.isSafeInteger(port) || (port as number) < 1 || (port as number) > 65_535
    ))
    || typeof input.allowLocalBinding !== 'boolean') {
    rejectSandboxLaunch()
  }
  const proxyPorts = input.proxyPorts as number[]
  if (new Set(proxyPorts).size !== proxyPorts.length
    || proxyPorts.some((port, index) => index > 0 && port <= proxyPorts[index - 1]!)) {
    rejectSandboxLaunch()
  }
  return Object.freeze({
    proxyPorts: Object.freeze([...proxyPorts]),
    allowLocalBinding: input.allowLocalBinding,
  })
}

export function isCanonicalWindowsSid(value: string): boolean {
  if (value.length < 7 || value.length > 184 || !value.startsWith('S-1-')) return false
  const [prefix, revision, ...numeric] = value.split('-')
  return prefix === 'S'
    && revision === '1'
    && numeric.length >= 2
    && numeric.length <= 15
    && numeric.every((part) => /^\d{1,20}$/.test(part))
}

export async function materializeRuntimeCommandSandboxLaunch(
  input: RuntimeCommandSandboxLaunch,
  authority: RuntimeCommandBrokerWorkerAuthority | void,
  prepareProtectedRunner: RuntimeCommandBrokerClientDependencies['protectedRunnerPreparer'],
) {
  if (input.type !== 'codex_native_windows_elevated') return input
  if (!authority) rejectSandboxLaunch()
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData || !path.win32.isAbsolute(localAppData)) rejectSandboxLaunch()
  const expectedStateRoot = path.win32.join(localAppData, 'HongBaoShu', 'windows-sandbox')
  if (
    path.win32.normalize(input.stateRoot) !== input.stateRoot
    || input.stateRoot.includes('/')
    || !sameWindowsPath(input.stateRoot, expectedStateRoot)
  ) rejectSandboxLaunch()
  const protectedRunnerInput = Object.freeze({
    stateRoot: input.stateRoot,
    sourceRunnerPath: authority.runnerPath,
    expectedRunnerSha256: authority.runnerSha256,
  })
  let protectedRunner: Readonly<WindowsCommandSandboxProtectedRunnerAuthority>
  try {
    protectedRunner = validateWindowsCommandSandboxProtectedRunnerAuthority(
      protectedRunnerInput,
      await prepareProtectedRunner(protectedRunnerInput),
    )
  } catch {
    rejectSandboxLaunch()
  }
  const expectedSetupIdentity = captureRuntimeCommandFilesystemIdentity({
    absolutePath: authority.setupPath,
    kind: 'file',
    platform: 'win32',
  })
  if (
    !isRuntimeCommandExecutableIdentity(protectedRunner.expectedRunnerIdentity)
    || !isRuntimeCommandExecutableIdentity(expectedSetupIdentity)
    || protectedRunner.runnerSha256 !== authority.runnerSha256
    || protectedRunner.expectedRunnerIdentity.sha256 !== authority.runnerSha256
    || expectedSetupIdentity.sha256 !== authority.setupSha256
  ) rejectSandboxLaunch()
  return Object.freeze({
    ...input,
    runnerPath: protectedRunner.runnerPath,
    expectedRunnerIdentity: protectedRunner.expectedRunnerIdentity,
    setupPath: authority.setupPath,
    expectedSetupIdentity,
  })
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const expected = new Set(keys)
  const actual = Object.keys(value)
  return actual.length === expected.size && actual.every((key) => expected.has(key))
}

function isPolicySha256(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
}

function rejectSandboxLaunch(): never {
  throw clientError('runtime_command_broker_bootstrap_invalid')
}

function isSafeTargetEnvironmentKey(value: string): boolean {
  return value.length > 0
    && value.length <= 32_767
    && !/[=\0\r\n]/.test(value)
}

export function isPreAuthenticationBrokerFact(envelope: RuntimeCommandBrokerEnvelope): boolean {
  return envelope.type === 'target_started'
    || envelope.type === 'output'
    || envelope.type === 'terminal'
    || envelope.type === 'unknown'
}

export function projectBrokerObservation(
  observation: RuntimeCommandBrokerObservation,
): 'alive' | 'unknown' | 'terminated_confirmed' {
  if (observation === 'terminal_observed') return 'terminated_confirmed'
  if (observation === 'outcome_unknown') return 'unknown'
  return 'alive'
}

export function closeWritable(value: Writable | undefined): void {
  if (!value || value.destroyed || value.writableEnded) return
  try {
    value.end()
    // This pipe is the foreground ownership lifeline, not a continuing data
    // channel. Do not let a stalled graceful-final callback retain execution
    // authority indefinitely after the owner has gone away.
    value.destroy()
  } catch {
    // Closing the owner lifeline is the only authorized fallback. Never kill by PID.
  }
}

export function normalizeReconnectInput(input: RuntimeCommandBrokerReconnectInput) {
  if (!COMMAND_ID.test(input.commandId)) {
    throw clientError('runtime_command_broker_reconnect_invalid')
  }
  let executionId: string
  let leaseToken: string
  let leaseEpoch: number
  let controlVersion: number
  try {
    executionId = validateRuntimeCommandExecutionId(input.executionId)
    leaseToken = validateLeaseToken(input.leaseToken)
    leaseEpoch = positiveInteger(input.leaseEpoch)
    controlVersion = positiveInteger(input.controlVersion)
  } catch {
    throw clientError('runtime_command_broker_reconnect_invalid')
  }
  const brokerEndpointRef = input.brokerEndpointRef
  const expectedBrokerEndpointRef = deriveRuntimeCommandBrokerEndpointRef(executionId)
  if (
    typeof brokerEndpointRef !== 'string'
    || !SAFE_ENDPOINT_REF.test(brokerEndpointRef)
    || brokerEndpointRef !== expectedBrokerEndpointRef
  ) {
    throw clientError('runtime_command_broker_reconnect_invalid')
  }
  const signal = input.signal
  if (
    signal !== undefined
    && (
      typeof signal !== 'object'
      || typeof signal.aborted !== 'boolean'
      || typeof signal.addEventListener !== 'function'
      || typeof signal.removeEventListener !== 'function'
    )
  ) throw clientError('runtime_command_broker_reconnect_invalid')
  let terminalControlVersions: number[] | undefined
  if (input.terminalControlVersions !== undefined) {
    if (
      !Array.isArray(input.terminalControlVersions)
      || input.terminalControlVersions.length === 0
      || input.terminalControlVersions.length > 3
    ) throw clientError('runtime_command_broker_reconnect_invalid')
    try {
      terminalControlVersions = [...new Set(input.terminalControlVersions.map(positiveInteger))]
        .sort((left, right) => left - right)
    } catch {
      throw clientError('runtime_command_broker_reconnect_invalid')
    }
    if (terminalControlVersions.length !== input.terminalControlVersions.length) {
      throw clientError('runtime_command_broker_reconnect_invalid')
    }
  }
  let liveControlVersions: number[]
  if (input.liveControlVersions === undefined) {
    liveControlVersions = [controlVersion]
  } else {
    if (
      !Array.isArray(input.liveControlVersions)
      || input.liveControlVersions.length === 0
      || input.liveControlVersions.length > 2
    ) throw clientError('runtime_command_broker_reconnect_invalid')
    try {
      liveControlVersions = [...new Set(input.liveControlVersions.map(positiveInteger))]
        .sort((left, right) => left - right)
    } catch {
      throw clientError('runtime_command_broker_reconnect_invalid')
    }
    if (
      liveControlVersions.length !== input.liveControlVersions.length
      || !liveControlVersions.includes(controlVersion)
      || liveControlVersions.some((version) => Math.abs(version - controlVersion) > 1)
    ) throw clientError('runtime_command_broker_reconnect_invalid')
  }
  return {
    commandId: input.commandId,
    executionId,
    leaseToken,
    leaseEpoch,
    controlVersion,
    liveControlVersions,
    brokerEndpointRef,
    ...(terminalControlVersions ? { terminalControlVersions } : {}),
    ...(signal ? { signal } : {}),
  }
}

function sameWindowsPath(left: string, right: string): boolean {
  const normalize = (value: string) => path.win32.normalize(value)
    .replace(/^\\\\\?\\/, '')
    .toLowerCase()
  return normalize(left) === normalize(path.win32.resolve(right))
}

function validateLeaseToken(value: unknown): string {
  if (typeof value !== 'string' || !CANONICAL_BASE64.test(value)) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== 32 || bytes.toString('base64') !== value) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  return value
}

function validatePipeName(
  value: unknown,
  executionId: string,
  errorCode: 'runtime_command_broker_bootstrap_invalid' | 'runtime_command_broker_reconnect_invalid',
): string {
  const expected = `${PIPE_PREFIX}${executionId}`
  if (
    typeof value !== 'string'
    || value !== expected
    || value.length > 240
  ) throw clientError(errorCode)
  return value
}

export function validateWindowsAbsolutePath(
  value: unknown,
  code: RuntimeCommandBrokerClientErrorCode,
): string {
  if (typeof value !== 'string' || !path.win32.isAbsolute(value) || value.includes('\0')) {
    throw clientError(code)
  }
  return value
}

function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw clientError('runtime_command_broker_bootstrap_invalid')
  }
  return value as number
}

export function normalizeResponseTimeout(value: number | undefined): number {
  return Number.isSafeInteger(value) && typeof value === 'number' && value > 0
    ? Math.min(value, 60_000)
    : DEFAULT_RESPONSE_TIMEOUT_MS
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clientError(
  code: RuntimeCommandBrokerClientErrorCode,
  message: string = code,
  targetProcessSpawnState?: 'not_started' | 'unknown',
): RuntimeCommandBrokerClientError {
  return new RuntimeCommandBrokerClientError(code, message, targetProcessSpawnState)
}
