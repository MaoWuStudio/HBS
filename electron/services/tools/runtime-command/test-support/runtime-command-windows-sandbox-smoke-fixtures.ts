// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { access, mkdir, readdir, readFile } from 'node:fs/promises'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import net, { type Server, type Socket } from 'node:net'
import path from 'node:path'
import { finished } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'

import { expect } from 'vitest'

import type { RuntimeCommandFilesystemIdentity } from '@shared/commands/runtimeCommandResolvedInvocation'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  compileCommandSandboxPermissionProfile,
  compileCommandSandboxPolicy,
  serializeCommandSandboxPolicy,
  type CommandSandboxPolicy,
} from '../../../sandbox/command-sandbox-policy'
import { prepareHbsCommandTargetEnvironment } from '../command-target-environment'
import { resolveHbsWindowsOfflineProxySettings } from '../windows-offline-proxy-settings'
import {
  createRuntimeCommandBrokerClient,
  RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS,
  RuntimeCommandBrokerClientError,
  type RuntimeCommandBrokerAttachment, type RuntimeCommandBrokerClient,
  type RuntimeCommandBrokerPathResolver, type RuntimeCommandBrokerReconnectInput,
  type RuntimeCommandBrokerReconnectResult,
  type RuntimeCommandSandboxPolicyRootAuthority
} from '../runtime-command-broker-client'
import { buildRuntimeCommandBrokerEnvironment } from '../runtime-command-broker-environment'
import type {
  RuntimeCommandBrokerTerminalPayload,
  RuntimeCommandSandboxEvidence
} from '../runtime-command-broker-protocol'
import { deriveRuntimeCommandBrokerEndpointRef } from '../runtime-command-execution-credential'
import { captureRuntimeCommandFilesystemIdentity } from '../runtime-command-filesystem-identity'
import type { RuntimeCommandTerminalSession } from '../runtime-command-terminal-session'

export type TerminalEnvelope = RuntimeCommandBrokerTerminalPayload
export type ElevatedEvidence = Extract<RuntimeCommandSandboxEvidence,
  { type: 'codex_native_windows_elevated' }>
export type UnelevatedEvidence = Extract<RuntimeCommandSandboxEvidence,
  { type: 'codex_native_windows_unelevated' }>
export interface RuntimeCommandSmokeExecutionPaths {
  readonly executablePath: string
  readonly targetExecutablePath: string
}
export interface SmokeHarness {
  readonly paths: RuntimeCommandBrokerPathResolver
  readonly workerPath: string
  readonly commandProcessor: string
  readonly system32: string
  readonly stateRoot: string
  readonly ownerAccount: string
  readonly ownerSid: string
  readonly executionPaths: RuntimeCommandSmokeExecutionPaths
  readonly clients: Set<RuntimeCommandBrokerClient>
  readonly activeAttachments: Set<RuntimeCommandBrokerAttachment>
}
export interface SmokeLaunch {
  readonly client: RuntimeCommandBrokerClient
  readonly attachment: RuntimeCommandBrokerAttachment
  readonly commandId: string
  readonly executionId: string
  readonly leaseToken: string
  readonly leaseTokenHash: string
  readonly policy: Readonly<CommandSandboxPolicy>
}
export interface CompletedSmokeLaunch extends SmokeLaunch {
  readonly terminal: TerminalEnvelope
  readonly stdout: string
  readonly stderr: string
}
export const SMOKE_CMD_QUOTE_ENVIRONMENT_KEY = 'HBS_WINDOWS_SANDBOX_SMOKE_CMD_QUOTE'
export const SMOKE_CMD_QUOTE_EXPANSION = `%${SMOKE_CMD_QUOTE_ENVIRONMENT_KEY}%`
export const RUN_UNELEVATED_COMPATIBILITY_PROBES =
  process.env.HBS_WINDOWS_SANDBOX_UNELEVATED_OS_SMOKE === '1'
export const RUN_GIT_SAFE_DIRECTORY_PROBE =
  process.env.HBS_WINDOWS_SANDBOX_GIT_SAFE_DIRECTORY_OS_SMOKE === '1'
export const RUN_WORKSPACE_ADS_COMPATIBILITY_PROBE =
  process.env.HBS_WINDOWS_SANDBOX_WORKSPACE_ADS_OS_SMOKE === '1'
export const RUN_DIRECT_PWSH_ONLY =
  process.env.HBS_WINDOWS_SANDBOX_DIRECT_PWSH_ONLY === '1'
export interface SmokeFirewallContext {
  readonly proxyPorts: readonly number[]
  readonly allowLocalBinding: boolean
}
export interface SmokeWfpEvidence {
  readonly status: 'active' | 'failed'
  readonly detail: string
}
export interface SmokeOwnedSetupMarkerContext {
  readonly phase: 'provisioning' | 'ready'
  readonly firewall: Readonly<SmokeFirewallContext>
  readonly wfp: Readonly<{
    status: 'not_attempted' | 'active' | 'failed'
    detail: string
  }>
  readonly principalSids: readonly (string | null)[]
}
export interface SmokeSetupMarkerContext {
  readonly firewall: Readonly<SmokeFirewallContext>
  readonly wfp: Readonly<SmokeWfpEvidence>
}

export const MAX_WFP_DETAIL_BYTES = 2_048
export const ACTIVE_WFP_DETAIL = 'persistent_filters_installed_and_verified=12'
export const HBS_SANDBOX_OWNERSHIP_NAMESPACE = 'com.hongbaoshu.windows-sandbox'
export const HBS_SANDBOX_GROUP_NAME = 'HBSCommandSandboxUsers'
export const HBS_SANDBOX_OFFLINE_ACCOUNT_NAME = 'HBSSandboxOffline'
export const HBS_SANDBOX_ONLINE_ACCOUNT_NAME = 'HBSSandboxOnline'
export const HBS_SANDBOX_CURRENT_SETUP_GENERATION = 2
export const WINDOWS_SID = /^S-1-\d+(?:-\d+)+$/iu
export const SETUP_ATOMIC_TEMP_NAME = /^\.hbs-setup-[0-9a-f]{16}\.tmp$/u
export const CAPABILITY_ATOMIC_TEMP_NAME = /^\.capability-sids\.json\.[0-9a-f]{16}\.tmp$/u

export function waitForTerminal(
  attachment: RuntimeCommandBrokerAttachment,
  timeoutMs: number,
): Promise<TerminalEnvelope> {
  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | undefined
    const unsubscribers: Array<() => void> = []
    const cleanup = () => {
      if (timeout) clearTimeout(timeout)
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe()
    }
    const fail = (reason: unknown) => {
      cleanup()
      reject(reason instanceof Error ? reason : new Error(String(reason)))
    }
    unsubscribers.push(
      attachment.on('terminal', (value) => {
        if (
          isSmokeRecord(value)
          && value.schemaVersion === 1
          && typeof value.commandId === 'string'
          && typeof value.executionId === 'string'
          && typeof value.reasonCode === 'string'
          && typeof value.finalStateKnown === 'boolean'
          && (value.observation === 'terminal_observed' || value.observation === 'outcome_unknown')
        ) {
          cleanup()
          resolve(value as unknown as TerminalEnvelope)
        } else fail('runtime_command_windows_sandbox_smoke_terminal_invalid')
      }),
      attachment.on('error', fail),
      attachment.on('owner_loss', fail),
    )
    timeout = setTimeout(() => {
      void attachment.terminate({
        reasonCode: 'runtime_command_windows_sandbox_smoke_timeout',
        force: true,
      }).catch(() => undefined).finally(() => fail('runtime_command_windows_sandbox_smoke_timeout'))
    }, timeoutMs)
  })
}

export function waitForSpawnObserved(
  attachment: RuntimeCommandBrokerAttachment,
  timeoutMs: number,
): Promise<void> {
  if (attachment.targetProcessSpawnState === 'started') return Promise.resolve()
  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | undefined
    const unsubscribers: Array<() => void> = []
    const cleanup = () => {
      if (timeout) clearTimeout(timeout)
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe()
    }
    const fail = (reason: unknown) => {
      cleanup()
      reject(reason instanceof Error ? reason : new Error(String(reason)))
    }
    unsubscribers.push(
      attachment.on('spawn_observed', () => { cleanup(); resolve() }),
      attachment.on('terminal', () => fail('runtime_command_windows_sandbox_smoke_started_too_late')),
      attachment.on('error', fail),
      attachment.on('owner_loss', fail),
    )
    timeout = setTimeout(() => fail('runtime_command_windows_sandbox_smoke_start_timeout'), timeoutMs)
  })
}

export async function waitForFile(filePath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  do {
    try {
      await access(filePath)
      return
    } catch {
      await delay(Math.min(50, Math.max(1, deadline - Date.now())))
    }
  } while (Date.now() < deadline)
  throw new Error(`runtime_command_windows_sandbox_smoke_marker_timeout:${path.basename(filePath)}`)
}
export async function expectMissing(...paths: readonly string[]): Promise<void> {
  for (const candidate of paths) await expect(access(candidate)).rejects.toThrow()
}

export async function assertNoExactAtomicWriteResidue(
  directories: readonly Readonly<{ path: string; namePattern: RegExp }>[],
): Promise<void> {
  for (const directory of directories) {
    let names: string[]
    try {
      names = await readdir(directory.path)
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') continue
      throw error
    }
    if (names.some((name) => directory.namePattern.test(name))) {
      throw new Error('runtime_command_windows_sandbox_smoke_atomic_write_residue')
    }
  }
}

export async function waitForTcpRefusal(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  do {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host: '127.0.0.1', port })
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('error', () => resolve(false))
    })
    if (!connected) return
    await delay(Math.min(50, Math.max(1, deadline - Date.now())))
  } while (Date.now() < deadline)
  throw new Error('runtime_command_windows_sandbox_smoke_proxy_port_still_open')
}

export function currentOwnerAccount(): string {
  const username = process.env.USERNAME
  if (!username) throw new Error('runtime_command_windows_sandbox_smoke_owner_missing')
  return process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${username}` : username
}

export function runHostExecutable(executable: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executable, [...args], { encoding: 'utf8', windowsHide: true }, (
      error,
      stdout,
      stderr,
    ) => {
      if (error) {
        reject(Object.assign(new Error(
          `runtime_command_windows_sandbox_smoke_host_command_failed:${path.basename(executable)}:${String(stderr).trim()}`,
        ), { cause: error }))
        return
      }
      resolve(String(stdout))
    })
  })
}

export function errnoCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

export interface SmokeRemoteTcpTarget {
  readonly address: string
  readonly port: number
  readonly url: string
}

export async function resolveReachableRemoteTcpTarget(
  windowsPowerShell: string,
  curlExecutable: string,
): Promise<SmokeRemoteTcpTarget> {
  const probeScript = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "$routes=@(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' | Where-Object { $_.NextHop -and $_.NextHop -ne '0.0.0.0' } | Sort-Object RouteMetric,InterfaceMetric)",
    '$seen=@{}',
    '$found=$false',
    'foreach($route in $routes){',
    '  $address=[string]$route.NextHop',
    '  if($seen.ContainsKey($address)){continue}',
    '  $seen[$address]=$true',
    '  foreach($port in @(80)){',
    '    $client=[Net.Sockets.TcpClient]::new()',
    '    try{',
    '      $task=$client.ConnectAsync($address,$port)',
    '      if($task.Wait(1500) -and $client.Connected){',
    '        [Console]::Out.WriteLine("$address|$port")',
    '        $found=$true',
    '      }',
    '    }catch{}finally{$client.Dispose()}',
    '  }',
    '}',
    'if($found){exit 0}',
    'exit 1',
  ].join(';')
  const output = await runHostExecutable(windowsPowerShell, [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    probeScript,
  ])
  for (const line of output.split(/\r?\n/u)) {
    const match = /^(\d{1,3}(?:\.\d{1,3}){3})\|(\d{1,5})$/u.exec(line.trim())
    if (!match || !net.isIPv4(match[1])) continue
    const port = Number(match[2])
    if (Number.isInteger(port) && port >= 1 && port <= 65_535) {
      const url = `${port === 443 ? 'https' : 'http'}://${match[1]}:${port}/`
      try {
        await runHostExecutable(curlExecutable, [
          '--noproxy', '*', '-k', '-sS',
          '--connect-timeout', '2', '--max-time', '3',
          '-o', 'NUL', url,
        ])
        return { address: match[1], port, url }
      } catch {
        continue
      }
    }
  }
  throw new Error('runtime_command_windows_sandbox_smoke_remote_tcp_target_unavailable')
}

export async function acquireExclusiveSmokeRunRoot(
  artifactRoot: string,
  runRoot: string,
): Promise<void> {
  await mkdir(artifactRoot, { recursive: true })
  try {
    await mkdir(runRoot)
  } catch (error) {
    if (errnoCode(error) === 'EEXIST') {
      throw new Error('runtime_command_windows_sandbox_smoke_run_root_already_exists')
    }
    throw error
  }
}

export async function activeNativeSandboxProcesses(system32: string): Promise<readonly string[]> {
  const executableNames = [
    'hbs-runtime-command-broker.exe',
    'hbs-runtime-command-runner.exe',
    'hbs-windows-sandbox-setup.exe',
    'hbs-network-proxy-host.exe',
  ] as const
  const tasklist = path.win32.join(system32, 'tasklist.exe')
  return (await Promise.all(executableNames.map(async (executableName) => {
    const output = await runHostExecutable(tasklist, [
      '/fo',
      'csv',
      '/nh',
      '/fi',
      `IMAGENAME eq ${executableName}`,
    ])
    const expectedPrefix = `"${executableName}"`.toLowerCase()
    return output.split(/\r?\n/u).some((line) => line.trim().toLowerCase().startsWith(expectedPrefix))
      ? executableName
      : undefined
  }))).filter((value): value is typeof executableNames[number] => value !== undefined)
}

export async function assertNoActiveNativeSandboxProcesses(system32: string): Promise<void> {
  const active = await activeNativeSandboxProcesses(system32)
  if (active.length > 0) {
    throw new Error(`runtime_command_windows_sandbox_smoke_native_process_active:${active.join(',')}`)
  }
}

export async function waitForNoActiveNativeSandboxProcesses(
  system32: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let active: readonly string[] = []
  do {
    active = await activeNativeSandboxProcesses(system32)
    if (active.length === 0) return
    await delay(Math.min(50, Math.max(1, deadline - Date.now())))
  } while (Date.now() < deadline)
  throw new Error(`runtime_command_windows_sandbox_smoke_native_process_active:${active.join(',')}`)
}

export async function readExistingOwnedSetupMarkerContext(
  setupMarkerPath: string,
  expectedOwnerSid: string,
): Promise<Readonly<SmokeOwnedSetupMarkerContext> | undefined> {
  let encoded: string
  try {
    encoded = await readFile(setupMarkerPath, 'utf8')
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined
    throw error
  }
  let marker: unknown
  try {
    marker = JSON.parse(encoded) as unknown
  } catch {
    throw new Error('runtime_command_windows_sandbox_smoke_setup_marker_invalid')
  }
  return parseOwnedSetupMarkerContext(marker, expectedOwnerSid)
}

export function parseOwnedSetupMarkerContext(
  marker: unknown,
  expectedOwnerSid: string,
): Readonly<SmokeOwnedSetupMarkerContext> {
  if (!isSmokeRecord(marker)) {
    throw new Error('runtime_command_windows_sandbox_smoke_setup_marker_invalid')
  }
  const principals = [
    [marker.group, HBS_SANDBOX_GROUP_NAME],
    [marker.offline, HBS_SANDBOX_OFFLINE_ACCOUNT_NAME],
    [marker.online, HBS_SANDBOX_ONLINE_ACCOUNT_NAME],
  ] as const
  if (
    marker.schemaVersion !== 1
    || (marker.setupGeneration !== 1
      && marker.setupGeneration !== HBS_SANDBOX_CURRENT_SETUP_GENERATION)
    || marker.ownershipNamespace !== HBS_SANDBOX_OWNERSHIP_NAMESPACE
    || typeof marker.installationId !== 'string'
    || !/^[0-9a-f]{32}$/iu.test(marker.installationId)
    || typeof marker.ownerSid !== 'string'
    || marker.ownerSid.toUpperCase() !== expectedOwnerSid.toUpperCase()
    || principals.some(([principal, expectedName]) => (
      !isSmokeRecord(principal)
      || principal.name !== expectedName
      || (principal.sid !== null
        && (typeof principal.sid !== 'string' || !WINDOWS_SID.test(principal.sid)))
    ))
  ) {
    throw new Error('runtime_command_windows_sandbox_smoke_setup_marker_ownership_invalid')
  }
  if (marker.phase !== 'provisioning' && marker.phase !== 'ready') {
    throw new Error('runtime_command_windows_sandbox_smoke_setup_marker_invalid')
  }
  const firewall = marker.firewall
  const wfp = marker.wfp
  if (
    !isSmokeRecord(firewall)
    || !Array.isArray(firewall.proxyPorts)
    || firewall.proxyPorts.some((port) => !Number.isInteger(port) || port < 1 || port > 65_535)
    || typeof firewall.allowLocalBinding !== 'boolean'
  ) {
    throw new Error('runtime_command_windows_sandbox_smoke_setup_marker_invalid')
  }
  if (
    !isSmokeRecord(wfp)
    || (wfp.status !== 'not_attempted' && wfp.status !== 'active' && wfp.status !== 'failed')
    || typeof wfp.detail !== 'string'
    || Buffer.byteLength(wfp.detail, 'utf8') < 1
    || Buffer.byteLength(wfp.detail, 'utf8') > MAX_WFP_DETAIL_BYTES
    || (wfp.status === 'not_attempted' && wfp.detail !== 'not_attempted')
    || (wfp.status === 'active' && wfp.detail !== ACTIVE_WFP_DETAIL)
  ) {
    throw new Error('runtime_command_windows_sandbox_smoke_setup_marker_wfp_invalid')
  }
  return Object.freeze({
    phase: marker.phase,
    firewall: Object.freeze({
      proxyPorts: Object.freeze([...firewall.proxyPorts] as number[]),
      allowLocalBinding: firewall.allowLocalBinding,
    }),
    wfp: Object.freeze({ status: wfp.status, detail: wfp.detail }),
    principalSids: Object.freeze(principals.map(([principal]) => (
      (principal as { sid: string | null }).sid
    ))),
  })
}

export function finalSetupMarkerContext(
  marker: Readonly<SmokeOwnedSetupMarkerContext>,
): Readonly<SmokeSetupMarkerContext> {
  const distinctSids = marker.principalSids.filter((sid): sid is string => sid !== null)
  if (
    marker.phase !== 'ready'
    || distinctSids.length !== marker.principalSids.length
    || new Set(distinctSids.map((sid) => sid.toUpperCase())).size !== distinctSids.length
  ) {
    throw new Error('runtime_command_windows_sandbox_smoke_setup_marker_incomplete')
  }
  if (marker.wfp.status !== 'active' && marker.wfp.status !== 'failed') {
    // WFP is defense in depth, so a bounded production failure is accepted.
    // A provisioning-only status is never terminal setup evidence.
    throw new Error('runtime_command_windows_sandbox_smoke_setup_marker_wfp_invalid')
  }
  return Object.freeze({
    firewall: marker.firewall,
    wfp: Object.freeze({ status: marker.wfp.status, detail: marker.wfp.detail }),
  })
}

export async function readExistingSetupMarkerContext(
  setupMarkerPath: string,
  expectedOwnerSid: string,
): Promise<Readonly<SmokeSetupMarkerContext> | undefined> {
  const marker = await readExistingOwnedSetupMarkerContext(setupMarkerPath, expectedOwnerSid)
  return marker ? finalSetupMarkerContext(marker) : undefined
}

export async function readExistingFirewallContext(
  setupMarkerPath: string,
  expectedOwnerSid: string,
): Promise<Readonly<SmokeFirewallContext> | undefined> {
  return (await readExistingSetupMarkerContext(setupMarkerPath, expectedOwnerSid))?.firewall
}

export function directFirewallContext(value: Readonly<SmokeFirewallContext>): boolean {
  return value.proxyPorts.length === 0 && !value.allowLocalBinding
}

export function sameFirewallContext(
  left: Readonly<SmokeFirewallContext>,
  right: Readonly<SmokeFirewallContext>,
): boolean {
  return left.allowLocalBinding === right.allowLocalBinding
    && left.proxyPorts.length === right.proxyPorts.length
    && left.proxyPorts.every((port, index) => port === right.proxyPorts[index])
}

export async function assertExistingFirewallContextMatches(
  setupMarkerPath: string,
  expectedOwnerSid: string,
  expectedFirewall: Readonly<SmokeFirewallContext>,
): Promise<void> {
  const marker = await readExistingOwnedSetupMarkerContext(setupMarkerPath, expectedOwnerSid)
  if (!marker) return
  assertSmokeSetupMarkerPreflight(marker, expectedFirewall)
}

export function assertSmokeSetupMarkerPreflight(
  marker: Readonly<SmokeOwnedSetupMarkerContext>,
  expectedFirewall: Readonly<SmokeFirewallContext>,
): void {
  // A current-owner HBS marker may legitimately be left in provisioning with
  // the prior exact Firewall context after a setup crash. Let native setup
  // validate owner DACL/accounts and reconcile that context to the requested
  // baseline. A committed marker retains the original damage-avoidance rule
  // and must already match the ambient non-managed proxy context before this
  // opt-in smoke begins.
  if (marker.phase === 'provisioning') return
  const finalMarker = finalSetupMarkerContext(marker)
  if (!sameFirewallContext(finalMarker.firewall, expectedFirewall)) {
    throw new Error('runtime_command_windows_sandbox_smoke_existing_unexpected_firewall_context')
  }
}

export async function reconcileSmokeManagedFirewallToBaseline(input: Readonly<{
  harness: SmokeHarness
  setupMarkerPath: string
  system32: string
  expected: Readonly<SmokeFirewallContext>
  baseline: Readonly<SmokeFirewallContext>
}>): Promise<void> {
  const verifyExpectedOrBaseline = async (): Promise<'baseline' | 'expected'> => {
    const current = await readExistingFirewallContext(
      input.setupMarkerPath,
      input.harness.ownerSid,
    )
    if (!current) throw new Error('runtime_command_windows_sandbox_smoke_setup_marker_missing')
    if (sameFirewallContext(current, input.baseline)) return 'baseline'
    if (!sameFirewallContext(current, input.expected)) {
      throw new Error('runtime_command_windows_sandbox_smoke_firewall_context_changed')
    }
    return 'expected'
  }
  if (await verifyExpectedOrBaseline() === 'baseline') return
  // This is a narrow damage-avoidance check, not a concurrency lease. The
  // operator must keep HBS closed for the whole opt-in run.
  await waitForNoActiveNativeSandboxProcesses(input.system32, 5_000)
  if (await verifyExpectedOrBaseline() === 'baseline') return
  await reconcileBaselineElevatedSetup(input.harness)
  if (await verifyExpectedOrBaseline() !== 'baseline') {
    throw new Error('runtime_command_windows_sandbox_smoke_firewall_reconcile_failed')
  }
}

export function quoteCmd(value: string): string { return `"${value.replaceAll('"', '""')}"` }
export function encodeSmokeCmdTransport(value: string): string {
  if (value.toUpperCase().includes(SMOKE_CMD_QUOTE_EXPANSION)) {
    throw new Error('runtime_command_windows_sandbox_smoke_quote_transport_collision')
  }
  return value.replaceAll('"', SMOKE_CMD_QUOTE_EXPANSION)
}
export function smokeSourceEnvironment(
  overrides: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const replacedKeys = new Set([
    SMOKE_CMD_QUOTE_ENVIRONMENT_KEY,
    ...Object.keys(overrides),
  ].map((key) => key.toUpperCase()))
  return {
    ...Object.fromEntries(Object.entries(process.env)
      .filter(([key, value]) => typeof value === 'string' && !replacedKeys.has(key.toUpperCase()))),
    ...overrides,
    [SMOKE_CMD_QUOTE_ENVIRONMENT_KEY]: '"',
  }
}
export function quotePowerShell(value: string): string { return `'${value.replaceAll("'", "''")}'` }
export function isSmokeRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
export function extractWhoamiSid(output: string): string {
  const match = output.match(/S-\d-\d+(?:-\d+)+/i)
  if (!match) throw new Error('runtime_command_windows_sandbox_smoke_whoami_sid_missing')
  return match[0].toUpperCase()
}
export function compiledBuiltIn(input: Parameters<typeof compileCommandSandboxPolicy>[0]) {
  const compilation = compileCommandSandboxPolicy(input)
  if (compilation.status !== 'compiled') throw new Error(compilation.reasonCode)
  return compilation.policy
}
export function compiledProfile(input: Parameters<typeof compileCommandSandboxPermissionProfile>[0]) {
  const compilation = compileCommandSandboxPermissionProfile(input)
  if (compilation.status !== 'compiled') throw new Error(compilation.reasonCode)
  return compilation.policy
}
export function requiredDirectoryIdentity(absolutePath: string): Readonly<RuntimeCommandFilesystemIdentity> {
  const identity = captureRuntimeCommandFilesystemIdentity({
    absolutePath,
    kind: 'directory',
    platform: 'win32',
  })
  if (!identity) {
    throw new Error(`runtime_command_windows_sandbox_smoke_directory_identity_unavailable:${path.basename(absolutePath)}`)
  }
  return identity
}
export function createClient(harness: SmokeHarness): RuntimeCommandBrokerClient {
  const client = createRuntimeCommandBrokerClient({
    paths: harness.paths,
    responseTimeoutMs: 10_000,
  })
  harness.clients.add(client)
  return client
}
export async function launchSandboxCommand(
  harness: SmokeHarness,
  input: Readonly<{
    implementation: 'elevated' | 'unelevated'
    policy: Readonly<CommandSandboxPolicy>
    cwd: string
    command?: string
    argv?: readonly string[]
    executionPaths?: Readonly<RuntimeCommandSmokeExecutionPaths>
    deadlineMs?: number
    temporaryEnvironmentRoot?: string
    environment?: Readonly<Record<string, string>>
    privateDesktop?: boolean
    terminalSession?: Readonly<RuntimeCommandTerminalSession>
    sandboxPolicyRootAuthorities?: readonly RuntimeCommandSandboxPolicyRootAuthority[]
  }>,
): Promise<SmokeLaunch> {
  const environment = input.environment ?? buildSmokeEnvironment(harness, {
    cwd: input.cwd,
    temporaryEnvironmentRoot: input.temporaryEnvironmentRoot,
  })
  const id = randomUUID()
  const commandId = `runtime-command-sandbox-smoke-${id}`
  const executionId = `runtime-execution-${id}`
  const leaseToken = randomBytes(32).toString('base64')
  const leaseTokenHash = createHash('sha256')
    .update(Buffer.from(leaseToken, 'base64'))
    .digest('hex')
  const policyJson = serializeCommandSandboxPolicy(input.policy)
  const executionPaths = input.executionPaths ?? harness.executionPaths
  const argv = input.argv ?? (input.command === undefined
    ? undefined
    : ['/d', '/q', '/c', encodeSmokeCmdTransport(input.command)])
  if (!argv) throw new Error('runtime_command_windows_sandbox_smoke_argv_missing')
  const offlineProxySettings = resolveHbsWindowsOfflineProxySettings({
        environment,
        usesOfflineIdentity: input.implementation === 'elevated',
      })
  const client = createClient(harness)
  const attachment = await client.start({
    commandId,
    executionId,
    leaseToken,
    leaseEpoch: 1,
    executablePath: executionPaths.executablePath,
    targetExecutablePath: executionPaths.targetExecutablePath,
    argv: [...argv],
    cwd: input.cwd,
    env: environment,
    foregroundTimeoutMs: input.deadlineMs ?? 10 * 60_000,
    backgroundLeaseMs: input.deadlineMs ?? 10 * 60_000,
    hardSafetyTimeoutMs: input.deadlineMs ?? 10 * 60_000,
    deadlineAtMs: Date.now() + RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS,
    maxOutputBytes: 64 * 1_024,
    ...(input.terminalSession ? { terminalSession: input.terminalSession } : {}),
    ...(input.sandboxPolicyRootAuthorities
      ? { sandboxPolicyRootAuthorities: input.sandboxPolicyRootAuthorities }
      : {}),
    sandboxLaunch: input.implementation === 'elevated'
      ? {
          type: 'codex_native_windows_elevated',
          schemaVersion: 2,
          policyJson,
          policySha256: input.policy.policySha256,
          stateRoot: harness.stateRoot,
          ownerAccount: harness.ownerAccount,
          usePrivateDesktop: input.privateDesktop ?? true,
          offlineProxySettings,
          ...({}),
        }
      : {
          type: 'codex_native_windows_unelevated',
          schemaVersion: 1,
          policyJson,
          policySha256: input.policy.policySha256,
          usePrivateDesktop: input.privateDesktop ?? true,
        },
  })
  harness.activeAttachments.add(attachment)
  attachment.on('terminal', (value) => {
    if (
      value
      && typeof value === 'object'
      && (value as { finalStateKnown?: unknown }).finalStateKnown === true
    ) harness.activeAttachments.delete(attachment)
  })
  return {
    client,
    attachment,
    commandId,
    executionId,
    leaseToken,
    leaseTokenHash,
    policy: input.policy,
  }
}

export function buildSmokeEnvironment(
  harness: SmokeHarness,
  input: Readonly<{ cwd: string; temporaryEnvironmentRoot?: string }>,
): Readonly<Record<string, string>> {
  const sourceEnv = smokeSourceEnvironment(input.temporaryEnvironmentRoot
    ? {
        TEMP: input.temporaryEnvironmentRoot,
        TMP: input.temporaryEnvironmentRoot,
      }
    : {})
  return buildRuntimeCommandBrokerEnvironment({
    targetAccess: 'codex-native-restricted',
    sourceEnv,
    executablePath: harness.commandProcessor,
    workspaceRoot: input.cwd,
    controlledPath: harness.system32,
    platform: 'win32',
  })
}

export function windowsEnvironmentValue(
  environment: Readonly<Record<string, string>>,
  requested: string,
): string | undefined {
  return Object.entries(environment)
    .find(([key]) => key.toUpperCase() === requested.toUpperCase())?.[1]
}

export function withWindowsEnvironmentValue(
  environment: Readonly<Record<string, string>>,
  key: string,
  value: string,
): Readonly<Record<string, string>> {
  return Object.freeze(Object.fromEntries([
    ...Object.entries(environment)
      .filter(([candidate]) => candidate.toUpperCase() !== key.toUpperCase()),
    [key, value],
  ]))
}

export async function prepareElevatedGitSmokeEnvironment(
  harness: SmokeHarness,
  cwd: string,
): Promise<Readonly<Record<string, string>>> {
  const baseEnvironment = buildSmokeEnvironment(harness, { cwd })
  const executionContext: ToolExecutionContext = {
    contextId: `windows-sandbox-smoke-${randomUUID()}`,
    actor: 'system',
    workspaceRoot: cwd,
    runPosture: 'normal-task',
    persistence: 'runtime',
  }
  const prepared = await prepareHbsCommandTargetEnvironment({
    executionContext,
    shellEnvironmentPolicy: {
      schemaVersion: 1,
      inherit: 'none',
      ignore_default_excludes: true,
      exclude: [],
      set: {
        ...baseEnvironment,
        GIT_CONFIG_GLOBAL: 'NUL',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_OPTIONAL_LOCKS: '0',
      },
      include_only: [],
      use_profile: false,
    },
    sourceEnvironment: {},
    platform: 'win32',
    windowsSandbox: { cwd, addGitSafeDirectory: true },
  })
  return prepared.environment
}

export async function completeLaunch(launch: SmokeLaunch): Promise<CompletedSmokeLaunch> {
  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  launch.attachment.stdout.on('data', (chunk: Buffer | string) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  })
  launch.attachment.stderr.on('data', (chunk: Buffer | string) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  })
  const terminal = await waitForTerminal(launch.attachment, 10 * 60_000)
  await Promise.all([
    finished(launch.attachment.stdout, { cleanup: true }),
    finished(launch.attachment.stderr, { cleanup: true }),
  ])
  return {
    ...launch,
    terminal,
    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
    stderr: Buffer.concat(stderrChunks).toString('utf8'),
  }
}
export function expectCompleted(launch: CompletedSmokeLaunch): void {
  if (launch.terminal.reasonCode !== 'runtime_command_completed') {
    const diagnostics = [
      launch.terminal.reasonCode,
      `exit=${String(launch.terminal.exitCode)}`,
      launch.stdout ? `stdout=${JSON.stringify(launch.stdout.slice(0, 8_192))}` : undefined,
      launch.stderr ? `stderr=${JSON.stringify(launch.stderr.slice(0, 8_192))}` : undefined,
      launch.terminal.windowsErrorCode === undefined
        ? undefined
        : `win32=${launch.terminal.windowsErrorCode}`,
      launch.terminal.setupIssueCodes?.length
        ? `setup=${launch.terminal.setupIssueCodes.join(',')}`
        : undefined,
    ].filter(Boolean).join(';')
    throw new Error(`runtime_command_windows_sandbox_smoke_command_failed:${diagnostics}`)
  }
  expect(launch.terminal).toMatchObject({
    commandId: launch.commandId,
    executionId: launch.executionId,
    leaseTokenHash: launch.leaseTokenHash,
    targetProcessSpawnState: 'started',
    finalStateKnown: true,
    reasonCode: 'runtime_command_completed',
    exitCode: 0,
  })
}
export function expectElevatedDirectoryRejection(launch: CompletedSmokeLaunch): void {
  expect(launch.terminal).toMatchObject({
    commandId: launch.commandId,
    executionId: launch.executionId,
    leaseTokenHash: launch.leaseTokenHash,
    targetProcessSpawnState: 'not_started',
    finalStateKnown: true,
    reasonCode: 'runtime_command_broker_directory_invalid',
    exitCode: null,
    outputBytes: 0,
  })
  expect(launch.terminal.sandboxEvidence).toBeUndefined()
  expect(launch.stdout).toBe('')
}
export function expectRestrictedEvidenceCommon(
  value: ElevatedEvidence | UnelevatedEvidence,
  input: Readonly<{
    privateDesktop?: boolean
    terminalSession?: Readonly<RuntimeCommandTerminalSession>
  }> = {},
): void {
  const privateDesktop = input.privateDesktop ?? true
  expect(value).toMatchObject({
    schemaVersion: 3,
    processTreeEnforcement: 'atomic_job_assignment',
    runtimeAclPolicyApplied: true,
    privateDesktopUsed: privateDesktop,
    privateDesktopName: privateDesktop
      ? expect.stringMatching(/^HBSSandboxDesktop-[a-f0-9]{32}$/)
      : null,
    restrictedTokenFlags: 0x0d,
    jobLimitFlags: 0x2800,
    targetTokenReverified: true,
    atomicJobMembershipReverified: true,
    jobAllowsBreakaway: true,
    terminalSession: input.terminalSession ?? { type: 'pipes', stdinOpen: false },
  })
  expect(typeof value.nullDeviceAclApplied).toBe('boolean')
  expect(value.targetProcessId).toBeGreaterThan(0)
  expect(value.restrictingSidsSha256).toMatch(/^sha256:[a-f0-9]{64}$/)
}
export function expectElevatedEvidence(
  launch: CompletedSmokeLaunch,
  networkAccess: 'restricted' | 'enabled',
  networkEnforcement?: ElevatedEvidence['networkEnforcement'],
  expectedRuntime: Readonly<{
    privateDesktop?: boolean
    terminalSession?: Readonly<RuntimeCommandTerminalSession>
  }> = {},
): ElevatedEvidence {
  const value = launch.terminal.sandboxEvidence
  if (value?.type !== 'codex_native_windows_elevated') {
    throw new Error('runtime_command_windows_sandbox_smoke_elevated_evidence_missing')
  }
  expectRestrictedEvidenceCommon(value, expectedRuntime)
  expect(value).toMatchObject({
    policySha256: launch.policy.policySha256,
    networkAccess,
    filesystemEnforcement: 'acl_and_write_restricted_token',
    networkEnforcement: networkEnforcement ?? (networkAccess === 'restricted'
      ? 'windows_firewall_offline_account' : 'online_account'),
    setupDeepReadinessVerified: true,
    pipeClientPidVerified: true,
  })
  expect(typeof value.setupWasLaunched).toBe('boolean')
  expect(value.runnerProcessId).toBeGreaterThan(0)
  expect(value.runnerAccountSid).toMatch(/^S-1-\d+(?:-\d+)+$/i)
  return value
}
export function expectUnelevatedEvidence(launch: CompletedSmokeLaunch): UnelevatedEvidence {
  const value = launch.terminal.sandboxEvidence
  if (value?.type !== 'codex_native_windows_unelevated') {
    throw new Error('runtime_command_windows_sandbox_smoke_unelevated_evidence_missing')
  }
  expectRestrictedEvidenceCommon(value)
  expect(value).toMatchObject({
    policySha256: launch.policy.policySha256,
    networkAccess: 'restricted',
    filesystemEnforcement: 'capability_acl_and_write_restricted_token',
    networkEnforcement: 'environment_offline_controls',
    environmentOfflineControlsApplied: true,
  })
  expect(value.currentUserSid).toMatch(/^S-1-\d+(?:-\d+)+$/i)
  return value
}

export async function reconcileBaselineElevatedSetup(harness: SmokeHarness): Promise<void> {
  const policy = compiledBuiltIn({ mode: 'read-only', networkAccess: false })
  const launch = await completeLaunch(await launchSandboxCommand(harness, {
    implementation: 'elevated',
    policy,
    cwd: harness.system32,
    command: 'exit /b 0',
  }))
  expectCompleted(launch)
  const evidence = expectElevatedEvidence(launch, 'restricted')
  expect(evidence.managedNetworkProxy).toBeUndefined()
}

export function cleanupFailure(label: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error)
  return Object.assign(new Error(`${label}: ${detail}`), { cause: error })
}

export async function collectCleanupFailure(
  failures: Error[],
  label: string,
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action()
  } catch (error) {
    failures.push(cleanupFailure(label, error))
  }
}

export async function settleActiveAttachments(
  harness: SmokeHarness,
  finalAttempt: boolean,
): Promise<Error[]> {
  const failures: Error[] = []
  for (const attachment of [...harness.activeAttachments]) {
    if (attachment.terminalFact) {
      if (attachment.terminalFact.finalStateKnown) {
        harness.activeAttachments.delete(attachment)
      } else if (finalAttempt) {
        failures.push(new Error(
          `sandbox attachment ${attachment.executionId} already has an outcome-unknown terminal`,
        ))
        harness.activeAttachments.delete(attachment)
      }
      continue
    }
    const [termination, terminal] = await Promise.allSettled([
      attachment.terminate({ reasonCode: 'host_shutdown', force: true }),
      waitForTerminal(attachment, 15_000),
    ])
    if (terminal.status === 'fulfilled' && terminal.value.finalStateKnown) {
      harness.activeAttachments.delete(attachment)
      continue
    }
    if (finalAttempt) {
      if (terminal.status === 'rejected') {
        failures.push(cleanupFailure(
          `sandbox attachment ${attachment.executionId} terminal unconfirmed`,
          terminal.reason,
        ))
        if (termination.status === 'rejected') {
          failures.push(cleanupFailure(
            `sandbox attachment ${attachment.executionId} termination rejected`,
            termination.reason,
          ))
        }
      } else {
        failures.push(new Error(
          `sandbox attachment ${attachment.executionId} cleanup left the target outcome unknown`,
        ))
      }
      harness.activeAttachments.delete(attachment)
    }
  }
  return failures
}
export function reconnectInput(
  launch: SmokeLaunch,
  terminalControlVersion: number,
  leaseToken = launch.leaseToken,
  lastLiveControlVersion = terminalControlVersion - 1,
): RuntimeCommandBrokerReconnectInput {
  return {
    commandId: launch.commandId,
    executionId: launch.executionId,
    leaseToken,
    leaseEpoch: 1,
    controlVersion: lastLiveControlVersion,
    liveControlVersions: [lastLiveControlVersion],
    terminalControlVersions: [terminalControlVersion],
    brokerEndpointRef: deriveRuntimeCommandBrokerEndpointRef(launch.executionId),
  }
}
export async function recoverUntil(
  client: RuntimeCommandBrokerClient,
  input: RuntimeCommandBrokerReconnectInput,
  timeoutMs = 10_000,
): Promise<RuntimeCommandBrokerReconnectResult> {
  const deadline = Date.now() + timeoutMs
  do {
    try {
      return await client.reconnect(input)
    } catch (error) {
      if (!(error instanceof RuntimeCommandBrokerClientError)
        || error.code !== 'runtime_command_broker_connection_failed'
        || Date.now() >= deadline) throw error
      await delay(Math.min(50, Math.max(1, deadline - Date.now())))
    }
  } while (Date.now() < deadline)
  throw new Error('runtime_command_windows_sandbox_smoke_recovery_timeout')
}
export class TcpMarkerServer {
  private readonly server: Server
  private readonly sockets = new Set<Socket>()
  private readonly received = new Map<Socket, string>()
  private listeningPort = 0
  private accepted = 0

  constructor(private readonly host: string) {
    this.server = net.createServer((socket) => {
      this.accepted += 1
      this.sockets.add(socket)
      this.received.set(socket, '')
      socket.on('data', (chunk: Buffer) => {
        this.received.set(socket, `${this.received.get(socket) ?? ''}${chunk.toString('utf8')}`)
      })
      socket.once('close', () => this.sockets.delete(socket))
    })
  }
  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, this.host, () => {
        this.server.off('error', reject)
        const address = this.server.address()
        if (!address || typeof address === 'string') {
          reject(new Error('runtime_command_windows_sandbox_smoke_tcp_marker_address_invalid'))
          return
        }
        this.listeningPort = address.port
        resolve()
      })
    })
  }
  get port(): number {
    if (this.listeningPort === 0) {
      throw new Error('runtime_command_windows_sandbox_smoke_tcp_marker_not_listening')
    }
    return this.listeningPort
  }
  get acceptedConnections(): number {
    return this.accepted
  }

  hasMarker(marker: string): boolean {
    return [...this.received.values()].some((value) => value.includes(marker))
  }
  async sendPositiveControl(marker: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port })
      socket.once('error', reject)
      socket.once('connect', () => socket.end(marker, 'utf8', resolve))
    })
    await this.waitForMarker(marker, 2_000)
  }
  async waitForMarker(marker: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    do {
      if (this.hasMarker(marker)) return
      await delay(Math.min(25, Math.max(1, deadline - Date.now())))
    } while (Date.now() < deadline)
    throw new Error('runtime_command_windows_sandbox_smoke_tcp_marker_missing')
  }
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    if (!this.server.listening) return
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => error ? reject(error) : resolve())
    })
  }
}
export class HttpMarkerServer {
  private readonly server: HttpServer
  private readonly sockets = new Set<Socket>()
  private readonly receivedTargets: string[] = []
  private listeningPort = 0

  constructor() {
    this.server = createHttpServer((request, response) => {
      const target = request.url ?? ''
      this.receivedTargets.push(target)
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(`HBS_MANAGED_PROXY_OK:${target}`)
    })
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.once('close', () => this.sockets.delete(socket))
    })
  }
  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject)
        const address = this.server.address()
        if (!address || typeof address === 'string') {
          reject(new Error('runtime_command_windows_sandbox_smoke_http_address_invalid'))
          return
        }
        this.listeningPort = address.port
        resolve()
      })
    })
  }
  get port(): number {
    if (this.listeningPort === 0) throw new Error('runtime_command_windows_sandbox_smoke_http_not_listening')
    return this.listeningPort
  }
  targetUrl(marker: string, host = '127.0.0.1'): string {
    return `http://${host}:${this.port}/hbs-managed-proxy/${encodeURIComponent(marker)}`
  }
  hasMarker(marker: string): boolean {
    return this.receivedTargets.some((target) => target.includes(marker))
  }
  async waitForMarker(marker: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    do {
      if (this.hasMarker(marker)) return
      await delay(Math.min(25, Math.max(1, deadline - Date.now())))
    } while (Date.now() < deadline)
    throw new Error('runtime_command_windows_sandbox_smoke_http_marker_missing')
  }
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    if (!this.server.listening) return
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => error ? reject(error) : resolve())
    })
  }
}
export function delayedDescendantCommand(
  readyPath: string,
  markerPath: string,
  marker: string,
  delayMs: number,
): string {
  const script = [
    `Set-Content -LiteralPath ${quotePowerShell(readyPath)} -Value 'ready' -NoNewline`,
    `Start-Sleep -Milliseconds ${delayMs}`,
    `Set-Content -LiteralPath ${quotePowerShell(markerPath)} -Value ${quotePowerShell(marker)} -NoNewline`,
  ].join(';')
  return `start "" /b powershell.exe -NoLogo -NoProfile -NonInteractive -Command ${quoteCmd(script)}`
}

export function smokeOwnedSetupMarkerFixture(input: Readonly<{
  phase: 'provisioning' | 'ready'
  ownerSid?: string
  ownershipNamespace?: string
  principalSids?: readonly [string | null, string | null, string | null]
  firewall?: Readonly<SmokeFirewallContext>
  wfp?: Readonly<{ status: 'not_attempted' | 'active' | 'failed'; detail: string }>
}>): Record<string, unknown> {
  const principalSids = input.principalSids ?? [null, null, null]
  return {
    schemaVersion: 1,
    setupGeneration: HBS_SANDBOX_CURRENT_SETUP_GENERATION,
    ownershipNamespace: input.ownershipNamespace ?? HBS_SANDBOX_OWNERSHIP_NAMESPACE,
    installationId: '00112233445566778899aabbccddeeff',
    ownerSid: input.ownerSid ?? 'S-1-5-21-1-2-3-1001',
    phase: input.phase,
    group: { name: HBS_SANDBOX_GROUP_NAME, sid: principalSids[0] },
    offline: { name: HBS_SANDBOX_OFFLINE_ACCOUNT_NAME, sid: principalSids[1] },
    online: { name: HBS_SANDBOX_ONLINE_ACCOUNT_NAME, sid: principalSids[2] },
    firewall: input.firewall ?? { proxyPorts: [], allowLocalBinding: false },
    wfp: input.wfp ?? { status: 'not_attempted', detail: 'not_attempted' },
  }
}
