// SPDX-License-Identifier: MPL-2.0
import path from 'path'
import type { RuntimeCommandSandboxLaunch } from './runtime-command-broker-client-contract'
import { inheritedEnvironmentValue, isProxyEnvironmentKey, PROXY_ENVIRONMENT_KEYS } from '../../sandbox/proxy-environment'
import {
  classifyRuntimeCommandEnvironmentRef,
} from '@shared/commands/runtimeCommandEnvironmentPolicy'

const MAX_ENV_VALUE_CHARS = 32_767

const BROKER_WORKER_ENV_KEYS = [
  'SystemRoot',
  'WINDIR',
  'TEMP',
  'TMP',
] as const

/**
 * Exact Host-profile keys that a full-access Command may receive. The
 * resolver snapshots these values before dispatch; the broker builder must
 * never expand this list from ambient process.env at dispatch time.
 */
export const RUNTIME_COMMAND_FULL_ACCESS_SANITIZED_BASELINE_KEYS = [
  ...PROXY_ENVIRONMENT_KEYS,
  ...PROXY_ENVIRONMENT_KEYS.map(key => key.toLowerCase()),
  'APPDATA',
  'CI',
  'COLORTERM',
  'FORCE_COLOR',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LOCALAPPDATA',
  'NO_COLOR',
  'POWERSHELL_DISTRIBUTION_CHANNEL',
  'POWERSHELL_TELEMETRY_OPTOUT',
  'ProgramData',
  'ProgramFiles',
  'ProgramW6432',
  'SystemDrive',
  'SystemRoot',
  'TEMP',
  'TERM',
  'TMP',
  'USERPROFILE',
  'WINDIR',
] as const

const RUNTIME_COMMAND_TARGET_TEMPORARY_ENVIRONMENT_KEYS = ['TEMP', 'TMP'] as const

export interface RuntimeCommandTargetTemporaryEnvironment {
  readonly environment: Readonly<Partial<Record<'TEMP' | 'TMP', string>>>
  readonly roots: readonly string[]
}
/**
 * Resolves the exact target TEMP/TMP coordinates once, using the same path
 * normalization as the environment and SandboxPolicy bridge. These are
 * backend special roots, not ordinary project roots with metadata guards.
 */
export function resolveRuntimeCommandTargetTemporaryEnvironment(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): RuntimeCommandTargetTemporaryEnvironment {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const environment: Partial<Record<'TEMP' | 'TMP', string>> = {}
  const rootsByKey = new Map<string, string>()
  for (const key of RUNTIME_COMMAND_TARGET_TEMPORARY_ENVIRONMENT_KEYS) {
    const value = readEnvironmentValue(sourceEnv, key, platform)
    if (!isSafeAbsolutePath(value, pathApi)) continue
    const normalized = pathApi.normalize(value)
    environment[key] = normalized
    const comparisonKey = platform === 'win32' ? normalized.toLowerCase() : normalized
    if (!rootsByKey.has(comparisonKey)) rootsByKey.set(comparisonKey, normalized)
  }
  const roots = [...rootsByKey.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([, value]) => value)
  return Object.freeze({
    environment: Object.freeze(environment),
    roots: Object.freeze(roots),
  })
}

export interface RuntimeCommandBrokerEnvironmentInput {
  /** Host-selected target profile; never Provider/model input. */
  targetAccess: 'explicit-full-access' | 'codex-native-restricted'
  sourceEnv: NodeJS.ProcessEnv
  executablePath: string
  workspaceRoot: string
  hostExecutablePath?: string
  /** Host-resolved PATH snapshot; never Provider/model input. */
  controlledPath?: string
  /** Host-resolved Windows PATHEXT snapshot paired with controlledPath. */
  controlledPathext?: string
  /**
   * Ephemeral Host-authorized values. They are copied through transient
   * broker/spawn transport but are never serialized into Command facts,
   * receipts, audit diagnostics, or local task logs.
   */
  additionalEnvironment?: Readonly<Record<string, string>>
  platform?: NodeJS.Platform
}

/**
 * The broker worker is part of the Host control plane, but it is still a child
 * process and must not inherit provider credentials or arbitrary IDE state.
 * The unelevated worker resolves its capability store from the Host profile.
 * The target's environment travels separately in the bootstrap frame.
 */
export function buildRuntimeCommandBrokerWorkerEnvironment(
  sourceEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  launchType?: RuntimeCommandSandboxLaunch['type'],
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const key of BROKER_WORKER_ENV_KEYS) {
    const value = readEnvironmentValue(sourceEnv, key, platform)
    if (isSafeEnvironmentValue(value)) result[key] = value
  }
  if (launchType === 'codex_native_windows_unelevated') {
    // Match default_unelevated_sandbox_state_root: only a missing local root
    // selects the roaming profile. Never take this path from the command.
    const local = readEnvironmentValue(sourceEnv, 'LOCALAPPDATA', platform)
    const value = local ?? readEnvironmentValue(sourceEnv, 'APPDATA', platform)
    if (isSafeAbsolutePath(value, path.win32)) result[local === undefined ? 'APPDATA' : 'LOCALAPPDATA'] = value
  }
  return Object.freeze(result)
}

/**
 * Builds the explicit target environment sent to the durable command broker.
 *
 * The broker is an execution boundary, so this function consumes only the
 * Host-bound target snapshot. It never reads ambient process.env. The
 * broker worker continues to use buildRuntimeCommandBrokerWorkerEnvironment.
 */
export function buildRuntimeCommandBrokerEnvironment(
  input: RuntimeCommandBrokerEnvironmentInput,
): Readonly<Record<string, string>> {
  if (input.targetAccess !== 'explicit-full-access'
    && input.targetAccess !== 'codex-native-restricted') {
    throw new Error('runtime_command_broker_environment_access_invalid')
  }
  const platform = input.platform ?? process.platform
  const result: Record<string, string> = {}
  const sourceEntries = Object.entries(input.sourceEnv)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  if (platform === 'win32') sourceEntries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  const environmentKeys = new Map<string, string>()
  for (const [key, value] of sourceEntries) {
    if (!isSafeEnvironmentKey(key) || !isSafeEnvironmentValue(value)) {
      throw new Error('runtime_command_environment_invalid')
    }
    const identity = environmentKeyIdentity(key, platform)
    if (environmentKeys.has(identity)) {
      if (isProxyEnvironmentKey(key)) continue
      throw new Error('runtime_command_environment_duplicate_key')
    }
    environmentKeys.set(identity, key)
    const inherited = inheritedEnvironmentValue(key, value)
    if (inherited !== undefined) result[key] = inherited
  }

  const pathIdentity = environmentKeyIdentity('PATH', platform)
  if (!environmentKeys.has(pathIdentity)) {
    const controlledPath = input.controlledPath !== undefined
      ? validateResolvedControlledPath(input.controlledPath, platform)
      : buildControlledPath({
          targetAccess: input.targetAccess,
          sourceEnv: input.sourceEnv,
          executablePath: input.executablePath,
          workspaceRoot: input.workspaceRoot,
          hostExecutablePath: input.hostExecutablePath,
          platform,
        })
    if (controlledPath) {
      const key = platform === 'win32' ? 'Path' : 'PATH'
      result[key] = controlledPath
      environmentKeys.set(pathIdentity, key)
    }
  }
  if (platform === 'win32' && !environmentKeys.has(environmentKeyIdentity('PATHEXT', platform))) {
    const pathext = input.controlledPathext ?? '.COM;.EXE;.BAT;.CMD'
    if (!isSafeEnvironmentValue(pathext)) {
      throw new Error('runtime_command_environment_invalid')
    }
    result.PATHEXT = pathext
    environmentKeys.set(environmentKeyIdentity('PATHEXT', platform), 'PATHEXT')
  }

  for (const [key, value] of Object.entries(input.additionalEnvironment ?? {})) {
    const identity = environmentKeyIdentity(key, platform)
    if (environmentKeys.has(identity)) {
      throw new Error('runtime_command_environment_baseline_override_rejected')
    }
    if (!isAllowedAdditionalEnvironmentKey(key) || !isSafeEnvironmentValue(value) || /[\r\n]/.test(value)) {
      throw new Error('runtime_command_environment_invalid')
    }
    result[key] = value
    environmentKeys.set(identity, key)
  }

  return Object.freeze(result)
}

function validateResolvedControlledPath(
  value: string,
  platform: NodeJS.Platform,
): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!value || value.length > MAX_ENV_VALUE_CHARS || value.includes('\0')) {
    throw new Error('runtime_command_controlled_path_invalid')
  }
  const entries = value.split(pathApi.delimiter)
  if (
    entries.length === 0
    || entries.some((entry) => !entry)
  ) {
    throw new Error('runtime_command_controlled_path_invalid')
  }
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (!isSafeAbsolutePath(entry, pathApi)) {
      throw new Error('runtime_command_controlled_path_invalid')
    }
    const candidate = pathApi.normalize(entry)
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate
    if (!seen.has(key)) {
      seen.add(key)
      normalized.push(candidate)
    }
  }
  return normalized.join(pathApi.delimiter)
}

function isAllowedAdditionalEnvironmentKey(key: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) return false
  return classifyRuntimeCommandEnvironmentRef(key) !== 'forbidden_injection'
}

function isSafeEnvironmentKey(key: string): boolean {
  return key.length > 0
    && key.length <= 256
    && !/[=\0\r\n]/.test(key)
}

function environmentKeyIdentity(key: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? key.toUpperCase() : key
}

function buildControlledPath(input: RuntimeCommandBrokerEnvironmentInput & {
  platform: NodeJS.Platform
}): string | undefined {
  const pathApi = input.platform === 'win32' ? path.win32 : path.posix
  const systemRoot = readEnvironmentValue(input.sourceEnv, 'SystemRoot', input.platform)

  const executableDirectory = safeDirectoryName(input.executablePath, pathApi)
  const hostExecutableDirectory = safeDirectoryName(input.hostExecutablePath, pathApi)

  // Legacy fallback only: current shell-policy baselines carry
  // their own Host-bound PATH. If an older baseline omitted it, construct a
  // small launchable PATH from already resolved Host locations.
  const candidates = [
    executableDirectory,
    systemRoot && isSafeAbsolutePath(systemRoot, pathApi)
      ? pathApi.join(systemRoot, 'System32')
      : undefined,
    systemRoot,
    hostExecutableDirectory,
  ]
  const selected: string[] = []
  const selectedKeys = new Set<string>()
  for (const candidate of candidates) {
    if (!isSafeAbsolutePath(candidate, pathApi)) continue
    const normalized = pathApi.normalize(candidate)
    const dedupeKey = input.platform === 'win32' ? normalized.toLowerCase() : normalized
    if (selectedKeys.has(dedupeKey)) continue
    selectedKeys.add(dedupeKey)
    selected.push(normalized)
  }
  return selected.length > 0 ? selected.join(pathApi.delimiter) : undefined
}

function readEnvironmentValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[key]
  if (typeof direct === 'string') return direct
  if (platform !== 'win32') return undefined
  const normalizedKey = key.toLowerCase()
  for (const [candidate, value] of Object.entries(env)) {
    if (candidate.toLowerCase() === normalizedKey && typeof value === 'string') return value
  }
  return undefined
}

function isSafeEnvironmentValue(value: string | undefined): value is string {
  return typeof value === 'string'
    && value.length <= MAX_ENV_VALUE_CHARS
    && !value.includes('\0')
}

function safeDirectoryName(
  value: string | undefined,
  pathApi: typeof path.win32 | typeof path.posix,
): string | undefined {
  if (!isSafeAbsolutePath(value, pathApi)) return undefined
  return pathApi.dirname(value)
}

function isSafeAbsolutePath(
  value: string | undefined,
  pathApi: typeof path.win32 | typeof path.posix,
): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ENV_VALUE_CHARS
    && !value.includes('\0')
    && pathApi.isAbsolute(value)
}
