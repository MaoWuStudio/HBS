// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../../host/platform-composition'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { selectWorkspacePlatform } from '../workspace-platform'
import { resolveRegisteredWindowsGit } from './windows-registered-git'

import {
  createRuntimeOutputDecoder,
  createRuntimeProcessLocaleGuard,
} from './runtime-locale-guard-port'

const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024
const GIT_MUTATION_CONFIG_PATTERN = String.raw`^(core\.fsmonitor|core\.hookspath|filter\..*\.(clean|smudge|process))$`
const WINDOWS_CORE_ENVIRONMENT_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'USERNAME',
  'USERDOMAIN',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'PROGRAMDATA',
  'LOCALAPPDATA',
  'APPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
])
const POSIX_CORE_ENVIRONMENT_KEYS = new Set([
  'PATH',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOGNAME',
  'USER',
])
const SENSITIVE_ENVIRONMENT_KEY = /(?:API_?KEY|AUTH|BEARER|COOKIE|CREDENTIAL|KEY|PASS|PRIVATE|SECRET|SESSION|TOKEN)/iu
// Manual Git actions use the same SSH agent and askpass bridges as the launching shell.
// These select authentication helpers; repository/index overrides and Host API tokens stay isolated.
const USER_GIT_AUTH_ENVIRONMENT_KEYS = new Set([
  'SSH_AUTH_SOCK', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT',
  'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'DISPLAY',
])

export interface WorkspaceGitResult {
  stdout: string
  stderr: string
  exitCode: number
  stdoutBytes?: Buffer
}

export interface WorkspaceGitOptions {
  timeoutMs?: number
  signal?: AbortSignal
  /** Explicit reads can return the full result under the existing Git authority policy. */
  fullOutput?: boolean
  platform?: NodeJS.Platform
  sourceEnvironment?: Readonly<Record<string, string | undefined>>
  /** Manual actions use user hooks/filters; user-read preserves settings without running hooks/fsmonitor. */
  configuration?: 'registry' | 'user-action' | 'user-read'
  stdin?: string | Buffer
  indexFile?: string
}

export type WorkspaceGitRunner = (
  cwd: string,
  args: string[],
) => Promise<WorkspaceGitResult>

export interface SessionWorktreeCoordinates {
  branch: string
  repositoryDirectoryName: string
  sessionDirectoryName: string
  workspaceId: string
}

function digestFragment(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)
}

function slugifyPathSegment(value: string, fallback: string): string {
  const normalized = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '')
    .slice(0, 48)
  return normalized || fallback
}

function gitPlatform(platform: NodeJS.Platform) {
  return platform === workspacePlatform.platform ? workspacePlatform : selectWorkspacePlatform({ platform })
}

export function createSessionWorktreeCoordinates(input: Readonly<{
  repositoryIdentityPath: string
  repoName: string
  sessionId: string
  baseWorkspaceId?: string | null
  platform?: NodeJS.Platform
}>): Readonly<SessionWorktreeCoordinates> {
  const sessionId = input.sessionId.trim()
  if (
    !sessionId
    || sessionId.length > 512
    || /[\u0000-\u001f\u007f]/u.test(sessionId)
  ) {
    throw new Error('workspace_session_id_invalid')
  }
  const platform = input.platform ?? workspacePlatform.platform
  const repositoryIdentity = gitPlatform(platform).repositoryIdentity(input.repositoryIdentityPath)
  const repositoryHash = digestFragment(repositoryIdentity)
  const sessionHash = digestFragment(sessionId)
  const repoSlug = slugifyPathSegment(input.repoName, 'workspace')
  const sessionSlug = slugifyPathSegment(sessionId, 'session')
  const ownerId = input.baseWorkspaceId?.trim() || repositoryHash

  return Object.freeze({
    branch: `hongbaoshu/${sessionSlug}-${sessionHash}`,
    repositoryDirectoryName: `${repoSlug}-${repositoryHash}`,
    sessionDirectoryName: `${sessionSlug}-${sessionHash}`,
    workspaceId: `wt:${ownerId}:${sessionHash}`,
  })
}

export function materializeWorkspaceGitEnvironment(
  sourceEnvironment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = workspacePlatform.platform,
  configuration: WorkspaceGitOptions['configuration'] = 'registry',
): Readonly<Record<string, string>> {
  const coreKeys = platform === 'win32'
    ? WINDOWS_CORE_ENVIRONMENT_KEYS
    : POSIX_CORE_ENVIRONMENT_KEYS
  const inherited: Record<string, string> = {}
  const identities = new Set<string>()
  for (const [key, value] of Object.entries(sourceEnvironment)) {
    const authenticationBridge = configuration === 'user-action' && USER_GIT_AUTH_ENVIRONMENT_KEYS.has(key.toUpperCase())
    if (value === undefined || (!authenticationBridge && (!coreKeys.has(key.toUpperCase()) || SENSITIVE_ENVIRONMENT_KEY.test(key)))) {
      continue
    }
    if (!key || /[=\0\r\n]/u.test(key) || value.includes('\0')) {
      throw new Error('workspace_git_environment_invalid')
    }
    const identity = platform === 'win32' ? key.toUpperCase() : key
    if (identities.has(identity)) throw new Error('workspace_git_environment_invalid')
    identities.add(identity)
    inherited[key] = value
  }
  return Object.freeze({
    ...inherited,
    ...(platform === 'win32' && !identities.has('PATHEXT')
      ? { PATHEXT: '.COM;.EXE;.BAT;.CMD' }
      : {}),
    ...(configuration === 'user-action' || configuration === 'user-read' ? {} : {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: gitPlatform(platform).nullDevice,
    }),
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    PAGER: 'cat',
  })
}

function hardenedGitArgs(args: readonly string[], platform: NodeJS.Platform, userRead = false): string[] {
  if (
    args.length === 0
    || args.some((value) => (
      typeof value !== 'string'
      || (!userRead && value.length === 0)
      || value.includes('\0')
      || (!userRead && /[\r\n]/u.test(value))
    ))
  ) {
    throw new Error('workspace_git_arguments_invalid')
  }
  return [
    '-c',
    gitPlatform(platform).disabledHooks,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.pager=cat',
    ...args,
  ]
}

/** Only the ordinary no-repository diagnostic is an empty workspace state. */
export function isWorkspaceGitNotRepository(result: WorkspaceGitResult): boolean {
  if (result.exitCode === 0) return false
  const diagnostic = result.stderr.trim()
  return diagnostic === 'fatal: not a git repository (or any of the parent directories): .git'
    || /^fatal: not a git repository \(or any parent up to mount point [^\r\n]+\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/u.test(diagnostic)
}

async function selectedGitRoot(cwd: string): Promise<string | null> {
  let current: string
  try { current = await fs.realpath(cwd) } catch { return null }
  for (;;) {
    try {
      // Both regular repositories and linked worktrees have a .git entry.
      await fs.access(path.join(current, '.git'))
      return current.replace(/\\/gu, '/')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

export async function runWorkspaceGit(
  cwd: string,
  args: readonly string[],
  options: Readonly<WorkspaceGitOptions> = {},
): Promise<WorkspaceGitResult> {
  const platform = options.platform ?? workspacePlatform.platform
  const userConfiguration = options.configuration === 'user-action' || options.configuration === 'user-read'
  const environment = { ...materializeWorkspaceGitEnvironment(
    options.sourceEnvironment ?? process.env,
    platform,
    options.configuration,
  ) }
  if (options.indexFile) environment.GIT_INDEX_FILE = options.indexFile
  const localeGuard = createRuntimeProcessLocaleGuard({
    env: environment,
    inheritProcessEnv: false,
    platform,
    shell: 'git',
    shellKind: 'unknown',
  })
  const commandArgs = options.configuration === 'user-action'
    ? args.map((arg) => {
      if (typeof arg !== 'string' || arg.includes('\0')) throw new Error('workspace_git_arguments_invalid')
      return arg
    })
    : hardenedGitArgs(args, platform, options.configuration === 'user-read')

  // The selected workspace can contain .git created by HBS's separate Windows
  // account. Trust this exact repository for this process, never every repository
  // or a persistent user/global setting.
  const selectedRoot = platform === 'win32' ? await selectedGitRoot(cwd) : null
  if (selectedRoot) commandArgs.unshift('-c', `safe.directory=${selectedRoot}`)

  const run = (executable: string, gitArgs: readonly string[], gitEnvironment: NodeJS.ProcessEnv): Promise<WorkspaceGitResult> => new Promise((resolve) => {
    const stdoutDecoder = createRuntimeOutputDecoder(localeGuard.snapshot)
    const stderrDecoder = createRuntimeOutputDecoder(localeGuard.snapshot)
    const child = execFile(executable, gitArgs, {
      cwd,
      timeout: options.timeoutMs ?? 0,
      ...(options.signal ? { signal: options.signal } : {}),
      windowsHide: true,
      // Stable diagnostics are needed to distinguish an ordinary folder from
      // ownership, configuration and access failures without guessing from exit 128.
      env: { ...gitEnvironment, LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' },
      encoding: 'buffer',
      maxBuffer: userConfiguration || options.fullOutput ? Number.MAX_SAFE_INTEGER : GIT_MAX_BUFFER_BYTES,
    }, (error, stdout, stderr) => {
      const errorCode = error && 'code' in error ? error.code : undefined
      if (errorCode === 'ENOENT') {
        resolve({ stdout: '', stderr: 'git not found', exitCode: -1 })
        return
      }
      const stdoutText = stdoutDecoder.decode(stdout ?? Buffer.alloc(0)) + stdoutDecoder.flush()
      const stderrText = stderrDecoder.decode(stderr ?? Buffer.alloc(0)) + stderrDecoder.flush()
      resolve({
        stdout: stdoutText,
        stdoutBytes: stdout ?? Buffer.alloc(0),
        stderr: stderrText,
        exitCode: typeof errorCode === 'number' ? errorCode : error ? 1 : 0,
      })
    })
    child.stdin?.on('error', () => { /* Process exit is reported by execFile. */ })
    child.stdin?.end(options.stdin)
  })
  let registeredGit: string | undefined
  const execute = async (gitArgs: readonly string[], gitEnvironment = localeGuard.env): Promise<WorkspaceGitResult> => {
    const result = await run(registeredGit ?? 'git', gitArgs, gitEnvironment)
    if (registeredGit || result.exitCode !== -1 || result.stderr !== 'git not found') return result
    registeredGit = await resolveRegisteredWindowsGit(platform)
    return registeredGit ? run(registeredGit, gitArgs, gitEnvironment) : result
  }
  if (selectedRoot && options.configuration !== 'user-action') {
    // This non-executing probe honors any trust the user already configured,
    // even when the requested registry operation isolates the remaining settings.
    const ownership = await execute(hardenedGitArgs(['rev-parse', '--git-dir'], platform),
      materializeWorkspaceGitEnvironment(options.sourceEnvironment ?? process.env, platform, 'user-read'))
    if (ownership.exitCode !== 0 && /^fatal: detected dubious ownership in repository at /u.test(ownership.stderr)) {
      // This process is adding trust that Git did not already grant. Merely
      // displaying that repository must not run a sandbox-supplied clean filter
      // with Host permissions. System/global filters were installed by the Host
      // user (for example Git LFS), so only repository/worktree configuration is
      // untrusted here. Do not fake a dirty/clean result by disabling those filters.
      const filters = await execute([
        '-c', `safe.directory=${selectedRoot}`,
        // git config parses POSIX extended regular expressions.
        ...hardenedGitArgs(['config', '--includes', '--null', '--show-scope', '--get-regexp', String.raw`^(filter\..*\.(clean|smudge|process)|diff\.(external|.*\.(textconv|command)))$`], platform),
      ])
      if (filters.exitCode !== 0 && filters.exitCode !== 1) return filters
      const entries = filters.stdout.split('\0')
      if (entries.some((scope, index) => index % 2 === 0 && (scope === 'local' || scope === 'worktree')
        && entries[index + 1]?.slice(entries[index + 1].indexOf('\n') + 1).trim())) {
        return { stdout: '', stderr: 'Git observation did not execute filters from a repository owned by another account. Explicitly trust this repository in Git before reading its filtered contents.', exitCode: 128 }
      }
    }
  }
  return execute(commandArgs)
}

async function configuredMutationKeys(
  runGit: WorkspaceGitRunner,
  cwd: string,
  scope: '--local' | '--worktree',
): Promise<readonly string[]> {
  const result = await runGit(cwd, [
    'config',
    scope,
    '--includes',
    '--name-only',
    '--get-regexp',
    GIT_MUTATION_CONFIG_PATTERN,
  ])
  if (result.exitCode === 1) return Object.freeze([])
  if (result.exitCode !== 0) {
    if (scope === '--worktree' && /worktreeConfig/iu.test(result.stderr)) {
      return Object.freeze([])
    }
    throw new Error('workspace_git_configuration_inspection_failed')
  }
  return Object.freeze(result.stdout.split(/\r?\n/gu).map((key) => key.trim()).filter(Boolean))
}

/**
 * Git checkout/worktree materialization can execute repository-defined hooks,
 * fsmonitor commands and clean/smudge/process filters. The process runner
 * disables Host/global hooks and fsmonitor; this use-time check rejects the
 * remaining repository/worktree-scoped executable configuration.
 */
export async function assertWorkspaceGitMutationConfigurationSafe(
  runGit: WorkspaceGitRunner,
  cwd: string,
): Promise<void> {
  const localKeys = await configuredMutationKeys(runGit, cwd, '--local')
  const worktreeConfigEnabled = await runGit(cwd, [
    'config',
    '--local',
    '--includes',
    '--bool',
    '--get',
    'extensions.worktreeConfig',
  ])
  if (worktreeConfigEnabled.exitCode !== 0 && worktreeConfigEnabled.exitCode !== 1) {
    throw new Error('workspace_git_configuration_inspection_failed')
  }
  const worktreeKeys = worktreeConfigEnabled.exitCode === 0
    && worktreeConfigEnabled.stdout.trim().toLocaleLowerCase('en-US') === 'true'
    ? await configuredMutationKeys(runGit, cwd, '--worktree')
    : Object.freeze([])
  if (localKeys.length > 0 || worktreeKeys.length > 0) {
    throw new Error('workspace_git_executable_configuration_blocked')
  }
}
