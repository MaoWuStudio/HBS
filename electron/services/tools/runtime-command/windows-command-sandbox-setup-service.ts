// SPDX-License-Identifier: MPL-2.0
import { isWindowsCommandSandboxSetupDiagnosticCode } from '@shared/commands/windowsCommandSandboxDiagnostics'
import type { WindowsCommandIsolationState } from '@shared/permissions/windowsCommandIsolation'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

import {
  compileCommandSandboxPolicy,
  serializeCommandSandboxPolicy,
  type HbsNativeWindowsSandboxImplementation,
} from '../../sandbox/command-sandbox-policy'
import type { HbsWindowsOfflineProxySettings } from './windows-offline-proxy-settings'
import {
  defaultWindowsOwnerAccount,
  defaultWindowsSandboxStateRoot,
} from './provider-neutral-windows-command-launcher'
import {
  createProductionRuntimeCommandBrokerPathResolver,
  type RuntimeCommandBrokerPathResolver,
} from './runtime-command-broker-client'
import { buildRuntimeCommandBrokerEnvironment } from './runtime-command-broker-environment'
import {
  validateRuntimeCommandSandboxEvidence
} from './runtime-command-broker-protocol'
import { launchNativeRuntimeCommandJob } from './runtime-command-job-client'
import type { RuntimeCommandBrokerWorkerAuthority } from './runtime-command-native-bundle-authority'
import {
  prepareWindowsCommandSandboxProtectedRunner,
  validateWindowsCommandSandboxProtectedRunnerAuthority,
  type WindowsCommandSandboxProtectedRunnerAuthority,
  type WindowsCommandSandboxProtectedRunnerInput,
} from './windows-command-sandbox-protected-runner'

type WindowsCommandSandboxImplementationDto = HbsNativeWindowsSandboxImplementation
type WindowsCommandSandboxReadinessStatusDto =
  | 'ready'
  | 'not_configured'
  | 'update_required'
  | 'manual_recovery_required'
  | 'unavailable'

const INSPECT_TIMEOUT_MS = 10_000
const MAX_INSPECT_STDOUT_BYTES = 64 * 1024
const MAX_INSPECT_STDERR_BYTES = 4 * 1024
const MAX_INSPECT_ISSUE_CODES = 32
const SELF_TEST_TIMEOUT_MS = 10 * 60_000
const SAFE_CODE = /^[a-z][a-z0-9_]{2,127}$/
const SELF_TEST_NETWORK_ENVIRONMENT_KEYS = new Set([
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'ws_proxy',
  'wss_proxy',
  'codex_windows_sandbox_proxy_ports',
  'codex_network_allow_local_binding',
])
const INSPECT_OUTPUT_KEYS = Object.freeze([
  'errorCode',
  'issueCodes',
  'ok',
  'ready',
  'schemaVersion',
] as const)
const SETUP_ERROR_CODES = new Set([
  'invalid_request',
  'elevation_required',
  'setup_busy',
  'control_directory_unsafe',
  'ownership_marker_invalid',
  'unowned_object_collision',
  'account_provision_failed',
  'account_validation_failed',
  'secret_protection_failed',
  'secret_state_invalid',
  'firewall_policy_ineffective',
  'firewall_provision_failed',
  'firewall_validation_failed',
  'acl_provision_failed',
  'acl_validation_failed',
  'io_failed',
  'win32_failed',
])
const SETUP_ISSUE_CODES = new Set([
  'owner_sid_unavailable',
  'marker_missing',
  'marker_invalid',
  'marker_ownership_mismatch',
  'unowned_object_collision',
  'control_directory_unsafe',
  'setup_incomplete',
  'setup_request_changed',
  'control_acl_invalid',
  'secrets_acl_invalid',
  'accounts_invalid',
  'account_sid_changed',
  'secrets_invalid',
  'firewall_invalid',
  'root_acl_invalid',
  'root_acl_principal_invalid',
])
const MANUAL_RECOVERY_ISSUE_CODES = new Set([
  'ownership_marker_invalid',
  'marker_invalid',
  'marker_ownership_mismatch',
  'unowned_object_collision',
  'control_directory_unsafe',
  'control_acl_invalid',
])
const TRANSIENT_UNAVAILABLE_ISSUE_CODES = new Set([
  'owner_sid_unavailable',
])

export interface WindowsCommandSandboxReadinessInspection {
  readonly implementation: WindowsCommandSandboxImplementationDto
  readonly status: WindowsCommandSandboxReadinessStatusDto
  readonly issueCodes: readonly string[]
}

export type WindowsCommandSandboxSetupProbeResult =
  | Readonly<{
      status: 'ready'
      readiness: Readonly<WindowsCommandSandboxReadinessInspection>
    }>
  | Readonly<{
      status: 'failed'
      readiness: Readonly<WindowsCommandSandboxReadinessInspection>
      errorCode: string
      windowsErrorCode?: number
    }>

export interface WindowsCommandSandboxSetupFlight {
  readonly operationId: string
  readonly completion: Promise<Readonly<WindowsCommandSandboxSetupProbeResult>>
}

export interface WindowsCommandSandboxSetupService {
  recordFailure(input: { implementation: WindowsCommandSandboxImplementationDto; privateDesktop: boolean }, diagnostics: { windowsErrorCode?: number; setupIssueCodes: readonly string[] }): void
  readState(input: { implementation: WindowsCommandSandboxImplementationDto; privateDesktop: boolean }): WindowsCommandIsolationState | null
  subscribe(listener: (state: WindowsCommandIsolationState) => void): () => void
  inspect(input: Readonly<{
    implementation: WindowsCommandSandboxImplementationDto
    offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
  }>): Promise<Readonly<WindowsCommandSandboxReadinessInspection>>
  ensure(input: Readonly<{
    implementation: WindowsCommandSandboxImplementationDto
    privateDesktop: boolean
    offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
  }>): Promise<Readonly<WindowsCommandSandboxSetupProbeResult>>
  start(input: Readonly<{
    implementation: WindowsCommandSandboxImplementationDto
    privateDesktop: boolean
    offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
  }>): Readonly<WindowsCommandSandboxSetupFlight>
}

interface WindowsCommandSandboxSetupServiceDependencies {
  readonly platform?: NodeJS.Platform
  readonly pathResolver?: RuntimeCommandBrokerPathResolver
  readonly inspectHelper?: (
    authority: Readonly<RuntimeCommandBrokerWorkerAuthority>,
    payloadBase64: string,
  ) => Promise<unknown>
  readonly runSelfTest?: (
    input: Readonly<{
      implementation: WindowsCommandSandboxImplementationDto
      privateDesktop: boolean
      offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
    }>,
  ) => Promise<void>
  readonly protectedRunnerPreparer?: (
    input: Readonly<WindowsCommandSandboxProtectedRunnerInput>,
  ) => ReturnType<typeof prepareWindowsCommandSandboxProtectedRunner>
}

/** Publish fixed descriptions of native diagnostic codes, never raw helper errors or paths. */
function setupFailureReason(result: Extract<WindowsCommandSandboxSetupProbeResult, { status: 'failed' }>, codes: readonly string[]): string {
  if (result.windowsErrorCode === 1223) return '管理员授权已取消。'
  if (codes.includes('setup_busy')) return '另一次命令隔离准备尚未结束。'
  if (codes.includes('elevation_required')) return '准备命令隔离需要管理员授权。'
  if (result.readiness.status === 'manual_recovery_required') return '本机命令隔离资源未通过归属或权限检查，需要手动处理。'
  if (codes.some(code => code.startsWith('account') || code.startsWith('secret'))) return '隔离账户或凭据未通过准备检查。'
  if (codes.some(code => code.startsWith('firewall'))) return '命令隔离的防火墙规则未准备好。'
  if (codes.some(code => code.includes('acl'))) return '命令隔离所需的文件夹访问权限未准备好。'
  return '命令隔离准备未完成。'
}

export function createWindowsCommandSandboxSetupService(
  dependencies: WindowsCommandSandboxSetupServiceDependencies = {},
): WindowsCommandSandboxSetupService {
  const platform = dependencies.platform ?? process.platform
  let stateRevision = 0
  const states = new Map<string, WindowsCommandIsolationState>()
  const listeners = new Set<(state: WindowsCommandIsolationState) => void>()
  const stateKey = (input: { implementation: WindowsCommandSandboxImplementationDto; privateDesktop: boolean }) => `${input.implementation}:${input.privateDesktop}`
  const publish = (input: { implementation: WindowsCommandSandboxImplementationDto; privateDesktop: boolean }, status: WindowsCommandIsolationState['status'], result?: Extract<WindowsCommandSandboxSetupProbeResult, { status: 'failed' }>) => {
    const codes = result ? [...new Set([...result.readiness.issueCodes, result.errorCode].filter(isWindowsCommandSandboxSetupDiagnosticCode))].sort() : []
    const state: WindowsCommandIsolationState = { implementation: input.implementation, privateDesktop: input.privateDesktop, status, revision: ++stateRevision,
      canRetry: status === 'failed' && result?.readiness.status !== 'manual_recovery_required' && !codes.includes('setup_busy'),
      ...(result ? { reason: setupFailureReason(result, codes) } : {}),
    }
    states.set(stateKey(input), state)
    for (const listener of listeners) { try { listener(state) } catch { /* A view never controls setup. */ } }
    return state
  }
  const pathResolver = dependencies.pathResolver ?? createProductionRuntimeCommandBrokerPathResolver()
  const protectedRunnerPreparer = dependencies.protectedRunnerPreparer
    ?? pathResolver.prepareProtectedRunner
    ?? prepareWindowsCommandSandboxProtectedRunner
  const validationFlights = new Map<string, Readonly<WindowsCommandSandboxSetupFlight>>()
  const provisioningFlights = new Map<
    string,
    Promise<Readonly<{
      privateDesktop: boolean
      result: Readonly<WindowsCommandSandboxSetupProbeResult>
    }>>
  >()

  const inspect = async (input: Readonly<{
    implementation: WindowsCommandSandboxImplementationDto
    offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
  }>): Promise<Readonly<WindowsCommandSandboxReadinessInspection>> => {
    if (platform !== 'win32') return readiness(input.implementation, 'unavailable', ['native_windows_required'])
    if (input.implementation === 'unelevated') return readiness('unelevated', 'ready', [])
    try {
      const authority = await prepareNativeAuthority(pathResolver, protectedRunnerPreparer)
      const payload = Buffer.from(JSON.stringify(
        baseSetupRequest(authority.protectedRunner, offlineProxySettingsForInput(input)),
      ), 'utf8').toString('base64')
      const output = dependencies.inspectHelper
        ? await dependencies.inspectHelper(authority.bundle, payload)
        : await inspectSetupHelper(authority.bundle, payload)
      return readinessFromHelperOutput(output)
    } catch (error) {
      return readiness('elevated', 'unavailable', [safeErrorCode(error, 'sandbox_readiness_unavailable')])
    }
  }

  const runProbe = async (input: Readonly<{
    implementation: WindowsCommandSandboxImplementationDto
    privateDesktop: boolean
    offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
  }>): Promise<Readonly<WindowsCommandSandboxSetupProbeResult>> => {
    try {
      if (dependencies.runSelfTest) await dependencies.runSelfTest(input)
      else await runSandboxSelfTest(input)
      const inspected = await inspect({
        implementation: input.implementation,
        ...(input.offlineProxySettings
          ? { offlineProxySettings: input.offlineProxySettings }
          : {}),
      })
      if (inspected.status !== 'ready') {
        return Object.freeze({
          status: 'failed' as const,
          readiness: inspected,
          errorCode: 'windows_command_sandbox_post_setup_readiness_failed',
        })
      }
      return Object.freeze({ status: 'ready' as const, readiness: inspected })
    } catch (error) {
      const windowsErrorCode = safeWindowsErrorCode(error)
      const setupIssueCodes = safeSetupIssueCodes(error)
      const inspected = await inspect({
        implementation: input.implementation,
        ...(input.offlineProxySettings
          ? { offlineProxySettings: input.offlineProxySettings }
          : {}),
      })
      const diagnosticCodes = Object.freeze([
        ...new Set([...inspected.issueCodes, ...setupIssueCodes]),
      ].sort())
      const terminalStatus = input.implementation === 'elevated'
        ? elevatedReadinessStatus(setupIssueCodes)
        : 'unavailable'
      const diagnosticStatus = input.implementation === 'unelevated'
        ? 'unavailable'
        : inspected.status === 'manual_recovery_required'
          || terminalStatus === 'manual_recovery_required'
          ? 'manual_recovery_required'
          : inspected.status === 'unavailable' || terminalStatus === 'unavailable'
            ? 'unavailable'
            : inspected.status === 'ready' ? terminalStatus : inspected.status
      const diagnosticReadiness = setupIssueCodes.length === 0
        ? inspected
        : readiness(
            input.implementation,
            diagnosticStatus,
            diagnosticCodes,
          )
      return Object.freeze({
        status: 'failed' as const,
        readiness: diagnosticReadiness,
        errorCode: safeErrorCode(error, 'windows_command_sandbox_setup_failed'),
        ...(windowsErrorCode === undefined ? {} : { windowsErrorCode }),
      })
    }
  }

  const provision = (input: Readonly<{
    implementation: WindowsCommandSandboxImplementationDto
    privateDesktop: boolean
    offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
  }>) => {
    const provisionKey = setupContextKey(input)
    const active = provisioningFlights.get(provisionKey)
    if (active) return active
    // Account/ACL/credential provisioning is implementation-wide, while the
    // marker's firewall listener set is part of this exact setup context. The
    // desktop selection belongs only to validation and remains singleflighted.
    let completion: Promise<Readonly<{
      privateDesktop: boolean
      result: Readonly<WindowsCommandSandboxSetupProbeResult>
    }>>
    completion = runProbe(input).then((result) => Object.freeze({
      privateDesktop: input.privateDesktop,
      result,
    })).finally(() => {
      if (provisioningFlights.get(provisionKey) === completion) {
        provisioningFlights.delete(provisionKey)
      }
    })
    provisioningFlights.set(provisionKey, completion)
    return completion
  }

  const start = (input: Readonly<{
    implementation: WindowsCommandSandboxImplementationDto
    privateDesktop: boolean
    offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
  }>): Readonly<WindowsCommandSandboxSetupFlight> => {
    if (platform !== 'win32') throw new Error('windows_command_sandbox_native_windows_required')
    const key = `${setupContextKey(input)}:${input.privateDesktop ? 'private' : 'shared'}`
    const active = validationFlights.get(key)
    if (active) return active
    const operationId = `windows-sandbox-setup-${randomUUID()}`
    publish(input, 'preparing')
    const completion = (async (): Promise<Readonly<WindowsCommandSandboxSetupProbeResult>> => {
      const inspected = await inspect({
        implementation: input.implementation,
        ...(input.offlineProxySettings
          ? { offlineProxySettings: input.offlineProxySettings }
          : {}),
      })
      if (inspected.status === 'manual_recovery_required') {
        return Object.freeze({
          status: 'failed' as const,
          readiness: inspected,
          errorCode: 'windows_command_sandbox_manual_recovery_required',
        })
      }
      if (inspected.status === 'unavailable') {
        return Object.freeze({
          status: 'failed' as const,
          readiness: inspected,
          errorCode: 'windows_command_sandbox_readiness_unavailable',
        })
      }
      if (input.implementation === 'unelevated' || inspected.status === 'ready') {
        return await runProbe(input)
      }

      const provisioned = await provision(input)
      if (provisioned.privateDesktop === input.privateDesktop) return provisioned.result
      if (
        provisioned.result.status === 'failed'
        && provisioned.result.readiness.status !== 'ready'
      ) return provisioned.result
      return await runProbe(input)
    })().then(result => {
      publish(input, result.status === 'ready' ? 'ready' : 'failed', result.status === 'failed' ? result : undefined)
      return result
    }).finally(() => {
      if (validationFlights.get(key)?.operationId === operationId) validationFlights.delete(key)
    })
    const flight = Object.freeze({ operationId, completion })
    validationFlights.set(key, flight)
    return flight
  }

  const ensure = async (input: Readonly<{
    implementation: WindowsCommandSandboxImplementationDto
    privateDesktop: boolean
    offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
  }>): Promise<Readonly<WindowsCommandSandboxSetupProbeResult>> => {
    const inspected = await inspect({
      implementation: input.implementation,
      ...(input.offlineProxySettings
        ? { offlineProxySettings: input.offlineProxySettings }
        : {}),
    })
    if (inspected.status === 'ready') {
      if (states.get(stateKey(input))?.status === 'failed') publish(input, 'ready')
      return Object.freeze({ status: 'ready' as const, readiness: inspected })
    }
    return await start(input).completion
  }

  return Object.freeze({ inspect, ensure, start,
    recordFailure: (input: { implementation: WindowsCommandSandboxImplementationDto; privateDesktop: boolean }, diagnostics: { windowsErrorCode?: number; setupIssueCodes: readonly string[] }) => {
      const issueCodes = diagnostics.setupIssueCodes.filter(isWindowsCommandSandboxSetupDiagnosticCode)
      if (!issueCodes.length) return
      publish(input, 'failed', { status: 'failed', errorCode: 'setup_incomplete', readiness: readiness(input.implementation, elevatedReadinessStatus(issueCodes), issueCodes), ...(diagnostics.windowsErrorCode ? { windowsErrorCode: diagnostics.windowsErrorCode } : {}) })
    },
    readState: (input: { implementation: WindowsCommandSandboxImplementationDto; privateDesktop: boolean }) => states.get(stateKey(input)) ?? null,
    subscribe: (listener: (state: WindowsCommandIsolationState) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
}

let productionService: WindowsCommandSandboxSetupService | undefined

export function getWindowsCommandSandboxSetupService(): WindowsCommandSandboxSetupService {
  productionService ??= createWindowsCommandSandboxSetupService()
  return productionService
}

/** Main-process pre-dispatch gate shared by UI setup and every restricted command launcher. */
export async function ensureWindowsCommandSandboxReady(input: Readonly<{
  implementation: WindowsCommandSandboxImplementationDto
  privateDesktop: boolean
  offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
}>): Promise<void> {
  const result = await getWindowsCommandSandboxSetupService().ensure(input)
  if (result.status === 'ready') return
  throw Object.assign(new Error(result.errorCode), {
    ...(result.windowsErrorCode === undefined ? {} : { windowsErrorCode: result.windowsErrorCode }),
    setupIssueCodes: result.readiness.issueCodes,
  })
}

async function prepareNativeAuthority(
  resolver: RuntimeCommandBrokerPathResolver,
  prepareProtectedRunner: (
    input: Readonly<WindowsCommandSandboxProtectedRunnerInput>,
  ) => ReturnType<typeof prepareWindowsCommandSandboxProtectedRunner>,
): Promise<Readonly<{
  bundle: RuntimeCommandBrokerWorkerAuthority
  protectedRunner: WindowsCommandSandboxProtectedRunnerAuthority
}>> {
  const workerPath = resolver.resolveWorkerPath()
  const authority = await resolver.prepareWorkerPath?.(workerPath)
  if (!authority) throw new Error('runtime_command_native_bundle_authority_unavailable')
  await resolver.revalidateWorkerPath?.(workerPath, authority)
  const protectedRunnerInput = Object.freeze({
    stateRoot: defaultWindowsSandboxStateRoot(),
    sourceRunnerPath: authority.runnerPath,
    expectedRunnerSha256: authority.runnerSha256,
  })
  const protectedRunner = validateWindowsCommandSandboxProtectedRunnerAuthority(
    protectedRunnerInput,
    await prepareProtectedRunner(protectedRunnerInput),
  )
  return Object.freeze({ bundle: authority, protectedRunner })
}

function setupContextKey(input: Readonly<{
  implementation: WindowsCommandSandboxImplementationDto
  offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
}>): string {
  const offline = offlineProxySettingsForInput(input)
  return `${input.implementation}:direct:${offline.proxyPorts.join(',')}:${offline.allowLocalBinding}`
}

function baseSetupRequest(
  protectedRunner: Readonly<WindowsCommandSandboxProtectedRunnerAuthority>,
  offlineProxySettings: Readonly<HbsWindowsOfflineProxySettings>,
) {
  return Object.freeze({
    stateRoot: defaultWindowsSandboxStateRoot(),
    ownerAccount: defaultWindowsOwnerAccount(),
    firewall: Object.freeze({
      proxyPorts: Object.freeze([...offlineProxySettings.proxyPorts]),
      allowLocalBinding: offlineProxySettings.allowLocalBinding,
    }),
    aclRequirements: Object.freeze([
      aclRequirement(protectedRunner.binRoot, 'allow_read'),
      aclRequirement(protectedRunner.runnerPath, 'allow_read'),
    ]),
  })
}

function aclRequirement(pathValue: string, access: 'allow_read') {
  return Object.freeze({
    path: pathValue,
    principal: Object.freeze({ kind: 'sandbox_group' }),
    access,
  })
}

async function inspectSetupHelper(
  authority: Readonly<RuntimeCommandBrokerWorkerAuthority>,
  payloadBase64: string,
): Promise<unknown> {
  const output = await new Promise<string>((resolve, reject) => {
    execFile(
      authority.setupPath,
      ['--inspect', `--payload-base64=${payloadBase64}`],
      {
        encoding: 'utf8',
        maxBuffer: MAX_INSPECT_STDOUT_BYTES,
        timeout: INSPECT_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (Buffer.byteLength(stderr, 'utf8') > MAX_INSPECT_STDERR_BYTES) {
          reject(new Error('windows_command_sandbox_readiness_stderr_oversized'))
          return
        }
        // A not-ready inspection may use a non-zero process exit. Its fresh,
        // bounded stdout remains the sole authority; stderr is never projected.
        if (!stdout || Buffer.byteLength(stdout, 'utf8') > MAX_INSPECT_STDOUT_BYTES) {
          reject(error ?? new Error('windows_command_sandbox_readiness_output_invalid'))
          return
        }
        resolve(stdout)
      },
    )
  })
  const trimmed = output.trim()
  if (!trimmed || trimmed.includes('\n')) throw new Error('windows_command_sandbox_readiness_output_invalid')
  return JSON.parse(trimmed) as unknown
}

function readinessFromHelperOutput(value: unknown): Readonly<WindowsCommandSandboxReadinessInspection> {
  if (
    !isRecord(value)
    || !hasExactKeys(value, INSPECT_OUTPUT_KEYS)
    || value.schemaVersion !== 1
    || typeof value.ok !== 'boolean'
    || typeof value.ready !== 'boolean'
    || !Array.isArray(value.issueCodes)
    || value.issueCodes.length > MAX_INSPECT_ISSUE_CODES
    || !(value.errorCode === null || (typeof value.errorCode === 'string' && SETUP_ERROR_CODES.has(value.errorCode)))
  ) {
    throw new Error('windows_command_sandbox_readiness_output_invalid')
  }
  const issueCodes = value.issueCodes.map((candidate) => {
    if (typeof candidate !== 'string' || !SETUP_ISSUE_CODES.has(candidate)) {
      throw new Error('windows_command_sandbox_readiness_output_invalid')
    }
    return candidate
  })
  const sortedCodes = [...issueCodes].sort()
  if (new Set(issueCodes).size !== issueCodes.length || issueCodes.some((code, index) => code !== sortedCodes[index])) {
    throw new Error('windows_command_sandbox_readiness_output_invalid')
  }
  if (
    value.ok !== (value.errorCode === null)
    || (value.ready && (!value.ok || issueCodes.length > 0))
    || (!value.ready && value.ok && issueCodes.length === 0)
  ) {
    throw new Error('windows_command_sandbox_readiness_output_invalid')
  }
  if (value.ready) return readiness('elevated', 'ready', [])
  if (!value.ok) {
    const diagnosticCodes = [value.errorCode as string, ...issueCodes]
    return readiness('elevated', elevatedReadinessStatus(diagnosticCodes), diagnosticCodes)
  }
  return readiness(
    'elevated',
    elevatedReadinessStatus(issueCodes),
    issueCodes,
  )
}

async function runSandboxSelfTest(input: Readonly<{
  implementation: WindowsCommandSandboxImplementationDto
  privateDesktop: boolean
  offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
}>): Promise<void> {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
  if (!systemRoot || !path.win32.isAbsolute(systemRoot)) {
    throw new Error('windows_command_sandbox_self_test_environment_unavailable')
  }
  const system32 = path.win32.join(systemRoot, 'System32')
  const commandProcessor = path.win32.join(system32, 'cmd.exe')
  const compilation = compileCommandSandboxPolicy({
    mode: 'read-only',
    workspaceRoots: [system32],
    networkAccess: false,
  })
  if (compilation.status !== 'compiled') throw new Error(compilation.reasonCode)
  const offlineProxySettings = offlineProxySettingsForInput(input)
  const environment = buildRuntimeCommandBrokerEnvironment({
    targetAccess: 'codex-native-restricted',
    sourceEnv: sandboxSelfTestSourceEnvironment(process.env, offlineProxySettings),
    executablePath: commandProcessor,
    workspaceRoot: system32,
    controlledPath: system32,
    platform: 'win32',
  })
  const id = randomUUID()
  const job = await launchNativeRuntimeCommandJob({
    commandId: `runtime-command-sandbox-self-test-${id}`,
    executionId: `runtime-execution-${id}`,
    executablePath: commandProcessor,
    targetExecutablePath: commandProcessor,
    argv: ['/d', '/q', '/c', 'exit /b 0'],
    cwd: system32,
    environment,
    foregroundTimeoutMs: SELF_TEST_TIMEOUT_MS,
    backgroundLeaseMs: SELF_TEST_TIMEOUT_MS,
    hardSafetyTimeoutMs: SELF_TEST_TIMEOUT_MS,
    maxOutputBytes: 4 * 1024,
    sandboxLaunch: input.implementation === 'elevated'
      ? {
          type: 'codex_native_windows_elevated',
          schemaVersion: 2,
          policyJson: serializeCommandSandboxPolicy(compilation.policy),
          policySha256: compilation.policy.policySha256,
          stateRoot: defaultWindowsSandboxStateRoot(),
          ownerAccount: defaultWindowsOwnerAccount(),
          usePrivateDesktop: input.privateDesktop,
          offlineProxySettings,
          ...({}),
        }
      : {
          type: 'codex_native_windows_unelevated',
          schemaVersion: 1,
          policyJson: serializeCommandSandboxPolicy(compilation.policy),
          policySha256: compilation.policy.policySha256,
          usePrivateDesktop: input.privateDesktop,
        },
  })
  job.stdout.resume()
  job.stderr.resume()
  const terminal = await job.completion
  if (terminal.exitCode !== 0 || terminal.signal !== null) {
    const reasonCode = terminal.reasonCode && SAFE_CODE.test(terminal.reasonCode)
      ? terminal.reasonCode
      : 'windows_command_sandbox_self_test_failed'
    throw Object.assign(new Error(reasonCode), {
      reasonCode,
      ...(terminal.windowsErrorCode === undefined
        ? {}
        : { windowsErrorCode: terminal.windowsErrorCode }),
      ...(terminal.setupIssueCodes === undefined
        ? {}
        : { setupIssueCodes: terminal.setupIssueCodes }),
    })
  }
  const evidence = validateRuntimeCommandSandboxEvidence(job.sandboxEvidence)
  const expectedType = input.implementation === 'elevated'
    ? 'codex_native_windows_elevated'
    : 'codex_native_windows_unelevated'
  const expectedNetworkAccess = 'restricted'
  if (
    evidence.type !== expectedType
    || evidence.policySha256 !== compilation.policy.policySha256
    || evidence.networkAccess !== expectedNetworkAccess
    || evidence.privateDesktopUsed !== input.privateDesktop
  ) throw new Error('windows_command_sandbox_self_test_evidence_invalid')
}

function sandboxSelfTestSourceEnvironment(
  source: Readonly<NodeJS.ProcessEnv>,
  offlineProxySettings: Readonly<HbsWindowsOfflineProxySettings>,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (SELF_TEST_NETWORK_ENVIRONMENT_KEYS.has(key.toLowerCase())) continue
    environment[key] = value
  }
  if (offlineProxySettings.proxyPorts.length > 0) {
    environment.CODEX_WINDOWS_SANDBOX_PROXY_PORTS = offlineProxySettings.proxyPorts.join(',')
  }
  if (offlineProxySettings.allowLocalBinding) {
    environment.CODEX_NETWORK_ALLOW_LOCAL_BINDING = '1'
  }
  return environment
}

function offlineProxySettingsForInput(input: Readonly<{
  offlineProxySettings?: Readonly<HbsWindowsOfflineProxySettings>
}>): Readonly<HbsWindowsOfflineProxySettings> {
  const candidate = input.offlineProxySettings ?? {
    proxyPorts: [],
    allowLocalBinding: false,
  }
  if (!Array.isArray(candidate.proxyPorts)
    || Object.keys(candidate.proxyPorts).length !== candidate.proxyPorts.length
    || candidate.proxyPorts.some((port) => (
      !Number.isSafeInteger(port) || port < 1 || port > 65_535
    ))
    || candidate.proxyPorts.some((port, index) => (
      index > 0 && port <= candidate.proxyPorts[index - 1]!
    ))
    || typeof candidate.allowLocalBinding !== 'boolean') {
    throw new Error('windows_command_sandbox_offline_proxy_settings_invalid')
  }
  return Object.freeze({
    proxyPorts: Object.freeze([...candidate.proxyPorts]),
    allowLocalBinding: candidate.allowLocalBinding,
  })
}

function readiness(
  implementation: WindowsCommandSandboxImplementationDto,
  status: WindowsCommandSandboxReadinessStatusDto,
  issueCodes: readonly string[],
): Readonly<WindowsCommandSandboxReadinessInspection> {
  return Object.freeze({ implementation, status, issueCodes: Object.freeze([...issueCodes]) })
}

function elevatedReadinessStatus(
  issueCodes: readonly string[],
): WindowsCommandSandboxReadinessStatusDto {
  if (issueCodes.some((code) => MANUAL_RECOVERY_ISSUE_CODES.has(code))) {
    return 'manual_recovery_required'
  }
  if (
    issueCodes.some((code) => TRANSIENT_UNAVAILABLE_ISSUE_CODES.has(code))
    || issueCodes.some((code) => SETUP_ERROR_CODES.has(code))
  ) return 'unavailable'
  return issueCodes.includes('marker_missing') ? 'not_configured' : 'update_required'
}

function safeSetupIssueCodes(error: unknown): readonly string[] {
  if (!isRecord(error) || !Array.isArray(error.setupIssueCodes)) return []
  const issueCodes = error.setupIssueCodes.filter((value): value is string => (
    isWindowsCommandSandboxSetupDiagnosticCode(value)
  ))
  return Object.freeze([...new Set(issueCodes)].sort())
}

function safeErrorCode(error: unknown, fallback: string): string {
  if (error instanceof Error && SAFE_CODE.test(error.message)) return error.message
  if (isRecord(error)) {
    const code = typeof error.reasonCode === 'string'
      ? error.reasonCode
      : typeof error.code === 'string' ? error.code : undefined
    if (code && SAFE_CODE.test(code)) return code
  }
  return fallback
}

function safeWindowsErrorCode(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined
  const value = error.windowsErrorCode
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 0xffff_ffff
    ? Number(value)
    : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value).sort()
  return keys.length === expected.length && keys.every((key, index) => key === expected[index])
}
