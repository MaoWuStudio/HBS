// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import { canDefaultGitLongPaths, windowsLongPathsEnabled } from './windows-git-long-paths'

import type { HbsShellEnvironmentPolicy } from '@shared/commands/shellEnvironmentPolicy'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { materializeHbsTargetShellEnvironment } from '../../sandbox/shell-environment-policy'

export interface HbsCommandTargetEnvironmentPreparation {
  readonly environment: Readonly<Record<string, string>>
}

interface HbsWindowsSandboxEnvironmentPreparation {
  readonly cwd: string
  readonly addGitSafeDirectory: boolean
  readonly inheritProxyEnvironment?: boolean
}

const WINDOWS_NULL_DEVICE_ALIASES = new Set([
  '/dev/null',
  String.raw`\\\\dev\\\\null`,
])
const WINDOWS_MAX_USIZE = 18_446_744_073_709_551_615n
const HBS_PERMISSION_PROFILE_ENV_VAR = 'HBS_PERMISSION_PROFILE'

/**
 * Materializes the exact Host-owned target environment before execution.
 */
export async function prepareHbsCommandTargetEnvironment(input: Readonly<{
  executionContext: Readonly<ToolExecutionContext>
  shellEnvironmentPolicy: Readonly<HbsShellEnvironmentPolicy>
  /** Informational child-process identity only; never Sandbox enforcement proof. */
  activePermissionProfileId?: string
  sourceEnvironment?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  cwd?: string
  windowsSandbox?: Readonly<HbsWindowsSandboxEnvironmentPreparation>
}>): Promise<Readonly<HbsCommandTargetEnvironmentPreparation>> {
  const platform = input.platform ?? process.platform
  const target = materializeHbsTargetShellEnvironment({
    policy: input.shellEnvironmentPolicy,
    inheritProxyEnvironment: input.windowsSandbox?.inheritProxyEnvironment,
    sourceEnvironment: input.sourceEnvironment ?? process.env,
    platform,
    ...(input.executionContext.sessionId
      ? { threadId: input.executionContext.sessionId }
      : {}),
  })
  if (target.status !== 'materialized') throw new Error(target.reasonCode)
  const profileEnvironment = injectHbsPermissionProfileEnvironment({
    environment: target.environment,
    activePermissionProfileId: input.activePermissionProfileId,
    platform,
  })
  if (input.windowsSandbox && platform !== 'win32') throw new Error('hbs_windows_sandbox_environment_requires_win32')
  const environment = platform === 'win32'
    ? await prepareWindowsGitEnvironment(profileEnvironment, input.windowsSandbox?.cwd ?? input.cwd ?? input.executionContext.workspaceRoot, input.windowsSandbox)
    : Object.freeze({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...profileEnvironment })
  return Object.freeze({ environment })
}

/** Uses the reference injection order with an HBS-owned informational identity. */
function injectHbsPermissionProfileEnvironment(input: Readonly<{
  environment: Readonly<Record<string, string>>
  activePermissionProfileId?: string
  platform: NodeJS.Platform
}>): Readonly<Record<string, string>> {
  const environment: Record<string, string> = {}
  for (const [key, value] of Object.entries(input.environment)) {
    const matches = input.platform === 'win32'
      ? asciiLowercase(key) === 'hbs_permission_profile'
      : key === HBS_PERMISSION_PROFILE_ENV_VAR
    if (!matches) environment[key] = value
  }
  if (input.activePermissionProfileId !== undefined) {
    environment[HBS_PERMISSION_PROFILE_ENV_VAR] = input.activePermissionProfileId
  }
  return Object.freeze(environment)
}

async function prepareWindowsGitEnvironment(
  target: Readonly<Record<string, string>>,
  cwd: string | undefined,
  sandbox?: Readonly<HbsWindowsSandboxEnvironmentPreparation>,
): Promise<Readonly<Record<string, string>>> {
  const environment = new Map<string, { key: string; value: string }>()
  const put = (key: string, value: string) => {
    environment.set(key.toUpperCase(), { key, value })
  }
  for (const [key, rawValue] of Object.entries(target)) {
    const normalized = asciiLowercase(rawValue.trim())
    put(key, sandbox && WINDOWS_NULL_DEVICE_ALIASES.has(normalized) ? 'NUL' : rawValue)
  }
  putIfAbsent(environment, 'GIT_TERMINAL_PROMPT', '0')
  putIfAbsent(environment, 'GCM_INTERACTIVE', 'never')
  putIfAbsent(environment, 'GIT_PAGER', 'more.com')
  putIfAbsent(environment, 'PAGER', 'more.com')
  if (sandbox) putIfAbsent(environment, 'LESS', '')

  const countEntry = environment.get('GIT_CONFIG_COUNT')
  let count = countEntry ? parseWindowsUsize(countEntry.value) : 0n
  const appendConfig = (key: string, value: string) => {
    if (count === undefined) return
    put(`GIT_CONFIG_KEY_${count}`, key)
    put(`GIT_CONFIG_VALUE_${count}`, value)
    put(countEntry?.key ?? 'GIT_CONFIG_COUNT', (++count).toString())
  }
  if (sandbox?.addGitSafeDirectory) {
    const worktreeRoot = await findGitSafeDirectoryRoot(sandbox.cwd)
    if (worktreeRoot) {
      const gitPath = worktreeRoot.replaceAll('\\', '/')
      // The command may initialize a repository after this environment is bound.
      // Trust only its selected root and descendants, never all repositories.
      for (const safePath of [gitPath, `${gitPath.replace(/\/$/, '')}/*`]) {
        appendConfig('safe.directory', safePath)
      }
    }
  }

  const hasLongPaths = [...environment].some(([key, entry]) => /^GIT_CONFIG_KEY_\d+$/u.test(key) && entry.value.toLowerCase() === 'core.longpaths')
  if (cwd && count !== undefined && !hasLongPaths && await windowsLongPathsEnabled()
      && await canDefaultGitLongPaths(cwd, Object.fromEntries([...environment].map(([key, entry]) => [key, entry.value])))) {
    appendConfig('core.longpaths', 'true')
  }
  return Object.freeze(Object.fromEntries(
    [...environment.values()]
      .sort((left, right) => left.key.toUpperCase().localeCompare(right.key.toUpperCase()))
      .map(({ key, value }) => [key, value]),
  ))
}

async function findGitSafeDirectoryRoot(start: string): Promise<string | undefined> {
  let canonicalStart: string
  try {
    canonicalStart = await fs.realpath(start)
    if (!(await fs.stat(canonicalStart)).isDirectory()) return undefined
  } catch {
    return undefined
  }
  let current = canonicalStart
  while (true) {
    try {
      await fs.access(path.win32.join(current, '.git'))
      return current
    } catch {
      // Existing repositories include linked worktrees whose .git is a file.
    }
    const parent = path.win32.dirname(current)
    if (parent === current) return canonicalStart
    current = parent
  }
}

function putIfAbsent(
  environment: Map<string, { key: string; value: string }>,
  key: string,
  value: string,
): void {
  if (!environment.has(key.toUpperCase())) {
    environment.set(key.toUpperCase(), { key, value })
  }
}

function parseWindowsUsize(value: string | undefined): bigint | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined
  try {
    const parsed = BigInt(value)
    return parsed <= WINDOWS_MAX_USIZE ? parsed : undefined
  } catch {
    return undefined
  }
}

function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase())
}
