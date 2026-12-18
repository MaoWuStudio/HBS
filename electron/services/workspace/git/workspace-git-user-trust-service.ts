// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../../host/platform-composition'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { WorkspaceGitTrustState, WorkspaceGitTrustResult } from '@shared/workspace/workspaceGitTrust'
import { isWorkspaceGitNotRepository, materializeWorkspaceGitEnvironment } from '../registry/workspace-git-process'
import { resolveRegisteredWindowsGit } from '../registry/windows-registered-git'

interface DirectoryIdentity {
  path: string
  device: bigint
  inode: bigint
}

class GitExecutableUnavailable extends Error {}

async function directoryIdentity(directory: string): Promise<DirectoryIdentity> {
  const canonical = await fs.realpath(directory)
  const stat = await fs.stat(canonical, { bigint: true })
  if (!stat.isDirectory()) throw new Error('workspace_git_trust_directory_required')
  return { path: canonical, device: stat.dev, inode: stat.ino }
}

async function assertIdentity(expected: DirectoryIdentity): Promise<void> {
  const current = await directoryIdentity(expected.path)
  if (current.path !== expected.path || current.device !== expected.device || current.inode !== expected.inode) {
    throw new Error('workspace_git_trust_directory_changed')
  }
}

const { gitPath, gitTrustKey: comparablePath } = workspacePlatform

function protectedValuesNamePath(values: readonly string[], target: string): boolean {
  let configured = false
  const comparedTarget = comparablePath(target)
  for (const value of values) {
    if (value === '') {
      configured = false
    } else if (value !== '*' && !value.endsWith('/*') && path.isAbsolute(value)) {
      configured ||= comparablePath(value) === comparedTarget
    }
  }
  return configured
}

/** Host-owned user configuration, never environment values supplied by a model or repository. */
function userGitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...materializeWorkspaceGitEnvironment(process.env, workspacePlatform.platform, 'user-read'),
    LC_ALL: 'C.UTF-8',
    LANG: 'C.UTF-8',
  }
  // Respect the actual user's Git configuration location, including isolated
  // XDG/HOME setups. Do not inherit GIT_DIR, GIT_CONFIG_COUNT or command overrides.
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']) {
    if (process.env[key] !== undefined) environment[key] = process.env[key]
  }
  return environment
}

async function runGit(cwd: string, args: readonly string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const run = (executable: string) => new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve, reject) => {
    execFile(executable, [
      '-c', 'core.fsmonitor=false',
      '-c', workspacePlatform.disabledHooks,
      ...args,
    ], { cwd, env: userGitEnvironment(), encoding: 'utf8', windowsHide: true, maxBuffer: Number.MAX_SAFE_INTEGER }, (error, stdout, stderr) => {
      if (error?.code === 'ENOENT') {
        reject(new GitExecutableUnavailable('workspace_git_executable_unavailable', { cause: error }))
        return
      }
      resolve({ stdout, stderr: stderr || error?.message || '', exitCode: error ? typeof error.code === 'number' ? error.code : -1 : 0 })
    })
  })
  try {
    return await run('git')
  } catch (error) {
    if (!(error instanceof GitExecutableUnavailable)) throw error
    const registered = await resolveRegisteredWindowsGit(workspacePlatform.platform)
    if (!registered) throw error
    return run(registered)
  }
}

function failed(result: { stdout: string; stderr: string; exitCode: number }): Error {
  return new Error(result.stderr.trim() || result.stdout.trim() || `Git exited with code ${result.exitCode}`)
}

async function resolveTarget(selected: DirectoryIdentity) {
  let candidate = selected.path
  for (;;) {
    try {
      await fs.access(path.join(candidate, '.git'))
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const parent = path.dirname(candidate)
    if (parent === candidate) { candidate = selected.path; break }
    candidate = parent
  }
  const discovery = await runGit(selected.path, ['-c', `safe.directory=${gitPath(candidate)}`, 'rev-parse', '--show-toplevel'])
  if (discovery.exitCode === 0) {
    const repository = await directoryIdentity(discovery.stdout.replace(/\r?\n$/u, ''))
    return { selected, target: repository, isGitRepository: true }
  }
  if (isWorkspaceGitNotRepository(discovery)) return { selected, target: selected, isGitRepository: false }
  const bare = await runGit(selected.path, ['-c', `safe.directory=${gitPath(candidate)}`, 'rev-parse', '--is-bare-repository'])
  if (bare.exitCode === 0 && bare.stdout.trim() === 'true') return { selected, target: selected, isGitRepository: true }
  throw failed(discovery)
}

async function inspectTarget(resolved: Awaited<ReturnType<typeof resolveTarget>>): Promise<WorkspaceGitTrustState> {
  const trustPath = gitPath(resolved.target.path)
  const ownership = resolved.isGitRepository
    ? await runGit(resolved.selected.path, ['rev-parse', '--git-dir'])
    : null
  const needsTrust = ownership !== null && ownership.exitCode !== 0
    && /^fatal: detected dubious ownership in repository at /u.test(ownership.stderr)
  if (ownership && ownership.exitCode !== 0 && !needsTrust) throw failed(ownership)
  const result = await runGit(resolved.selected.path, [
    '-c', `safe.directory=${trustPath}`, 'config', '--includes', '--null', '--show-scope', '--path', '--get-all', 'safe.directory',
  ])
  if (result.exitCode !== 0 && result.exitCode !== 1) throw failed(result)
  const entries = result.stdout.split('\0')
  const protectedValues: string[] = []
  for (let index = 0; index + 1 < entries.length; index += 2) {
    if (entries[index] === 'system' || entries[index] === 'global') protectedValues.push(entries[index + 1])
  }
  return {
    directoryPath: resolved.selected.path,
    trustPath,
    isGitRepository: resolved.isGitRepository,
    needsTrust,
    configured: protectedValuesNamePath(protectedValues, trustPath),
  }
}

/**
 * Explicit user action only. This is shared Git trust, not filesystem authority:
 * trusted repositories may supply Git configuration and hooks to other clients.
 * Callers must not invoke prepare from registration, observation or model tools.
 */
export class WorkspaceGitUserTrustService {
  async inspect(directory: string): Promise<WorkspaceGitTrustState | null> {
    const selected = await directoryIdentity(directory)
    try {
      const resolved = await resolveTarget(selected)
      const state = await inspectTarget(resolved)
      await assertIdentity(selected)
      await assertIdentity(resolved.target)
      return state
    } catch (error) {
      if (!(error instanceof GitExecutableUnavailable)) throw error
      // Spawning can also return ENOENT when its working directory disappears.
      await assertIdentity(selected)
      return null
    }
  }

  async prepare(
    directory: string,
    confirm: (state: Readonly<WorkspaceGitTrustState>) => Promise<boolean>,
    assertCurrent: () => void = () => {},
  ): Promise<WorkspaceGitTrustResult | null> {
    const resolved = await resolveTarget(await directoryIdentity(directory))
    const before = await inspectTarget(resolved)
    if (!before.isGitRepository) throw new Error('workspace_git_trust_repository_required')
    await assertIdentity(resolved.selected)
    await assertIdentity(resolved.target)
    assertCurrent()
    if (before.configured) return { ...before, changed: false }
    if (!await confirm(Object.freeze(before))) return null
    await assertIdentity(resolved.selected)
    await assertIdentity(resolved.target)
    const confirmed = await resolveTarget(await directoryIdentity(directory))
    if (!confirmed.isGitRepository || confirmed.target.path !== resolved.target.path || confirmed.target.device !== resolved.target.device
      || confirmed.target.inode !== resolved.target.inode) throw new Error('workspace_git_trust_directory_changed')
    // Git owns its configuration lock and serialization. Append one canonical
    // path, preserving every unrelated value, comment and existing trust entry.
    assertCurrent()
    const result = await runGit(resolved.selected.path, ['config', '--global', '--add', 'safe.directory', before.trustPath])
    if (result.exitCode !== 0) throw failed(result)
    await assertIdentity(resolved.selected)
    await assertIdentity(resolved.target)
    const after = await inspectTarget(resolved)
    if (!after.configured) throw new Error('workspace_git_user_trust_verification_failed')
    return { ...after, changed: true }
  }
}
