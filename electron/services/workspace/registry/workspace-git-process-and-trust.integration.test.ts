// SPDX-License-Identifier: MPL-2.0
import * as childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRuntimeOutputDecoder, createRuntimeProcessLocaleGuard } from '../../harness/runtime-control/runtime-locale-guard'
import { fixtureGit as gitFixture, initializeGitFixture } from './test-support/git-fixture'
import { installWorkspaceRuntimeLocaleGuardPort } from './runtime-locale-guard-port'

vi.mock('node:child_process', { spy: true })
vi.mock('./windows-registered-git', { spy: true })

import { WorkspaceGitUserTrustService } from '../git/workspace-git-user-trust-service'
import { ensureRegisteredWindowsGitOnProcessPath, resolveRegisteredWindowsGit } from './windows-registered-git'
import {
  assertWorkspaceGitMutationConfigurationSafe,
  createSessionWorktreeCoordinates,
  isWorkspaceGitNotRepository,
  materializeWorkspaceGitEnvironment,
  runWorkspaceGit,
  type WorkspaceGitRunner,
} from './workspace-git-process'
import type { WorkspaceEntry } from './workspace-registry-service'
import { WorktreeManagementService } from './worktree-management-service'
import { WorktreeStateStore } from './worktree-state-store'

beforeAll(() => installWorkspaceRuntimeLocaleGuardPort({ createRuntimeOutputDecoder, createRuntimeProcessLocaleGuard }))

describe('workspace Git process boundary', () => {
  function assumeDifferentGitOwner(original: typeof childProcess.execFile, globalConfig = 'NUL', systemConfig = 'NUL'): void {
    vi.mocked(childProcess.execFile).mockImplementation(((
      file: string,
      args: readonly string[],
      options: childProcess.ExecFileOptionsWithBufferEncoding,
      callback: (error: childProcess.ExecFileException | null, stdout: Buffer, stderr: Buffer) => void,
    ) => original(file, args, {
      ...options,
      env: {
        ...options.env,
        GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
        GIT_CONFIG_NOSYSTEM: systemConfig === 'NUL' ? '1' : '0',
        GIT_CONFIG_SYSTEM: systemConfig,
        GIT_CONFIG_GLOBAL: globalConfig,
      },
    }, callback)) as typeof childProcess.execFile)
  }

  it.skipIf(process.platform !== 'win32').each(['system', 'global'] as const)('preserves Host-installed %s filters while observing a cross-owner repository', async (scope) => {
    const artifactRoot = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(artifactRoot, { recursive: true })
    const root = await fs.promises.mkdtemp(path.join(artifactRoot, 'git-host-filter-'))
    if (!root.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Unexpected test cleanup target')
    const originalExecFile = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).execFile
    try {
      const repository = path.join(root, 'repository'), marker = path.join(root, 'filter-ran'), filter = path.join(root, 'host-clean.sh'), config = path.join(root, 'host-gitconfig')
      await fs.promises.mkdir(repository)
      const clean = `sh '${filter.replace(/\\/gu, '/')}'`
      await fs.promises.writeFile(filter, `#!/bin/sh\nprintf invoked > '${marker.replace(/\\/gu, '/')}'\nsed 's/^working /stored /'\n`)
      // Model Git for Windows' globally installed LFS driver with a local script,
      // without modifying the real system/user config or requiring an LFS server.
      await fs.promises.writeFile(config, `[filter "lfs"]\n\tclean = ${clean}\n\tsmudge = cat\n\trequired = true\n`)
      const git = (args: string[]) => childProcess.execFileSync('git', ['-c', `filter.lfs.clean=${clean}`, ...args], {
        cwd: repository, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL' },
      })
      git(['init', '-b', 'main'])
      await fs.promises.writeFile(path.join(repository, '.gitattributes'), '*.txt filter=lfs\n')
      await fs.promises.writeFile(path.join(repository, 'sample.txt'), 'working content\n')
      git(['add', '.gitattributes', 'sample.txt'])
      await fs.promises.rm(marker)
      await fs.promises.utimes(path.join(repository, 'sample.txt'), new Date('2020-01-01'), new Date('2020-01-01'))
      assumeDifferentGitOwner(originalExecFile, scope === 'global' ? config : 'NUL', scope === 'system' ? config : 'NUL')
      const result = await runWorkspaceGit(repository, ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv'], { configuration: 'user-read' })
      expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: '' })
      expect(await fs.promises.readFile(marker, 'utf8')).toBe('invoked')
      await fs.promises.rm(marker)
      // A repository/worktree override is not made trusted by sharing the same
      // driver name with the Host's installed filter.
      git(['config', 'extensions.worktreeConfig', 'true'])
      git(['config', '--worktree', 'filter.lfs.clean', clean])
      const overridden = await runWorkspaceGit(repository, ['diff', '--no-ext-diff', '--no-textconv'], { configuration: 'user-read' })
      expect(overridden.exitCode).not.toBe(0)
      expect(overridden.stderr).toContain('did not execute filters')
      await expect(fs.promises.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { vi.mocked(childProcess.execFile).mockImplementation(originalExecFile); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })

  it.skipIf(process.platform !== 'win32')('reads only the selected cross-owner repository without persisting trust', async () => {
    const artifactRoot = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(artifactRoot, { recursive: true })
    const root = await fs.promises.mkdtemp(path.join(artifactRoot, 'git-cross-owner-'))
    if (!root.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Unexpected test cleanup target')
    const originalExecFile = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).execFile
    try {
      const selected = path.join(root, 'selected'), other = path.join(root, 'other'), nested = path.join(selected, 'nested')
      await fs.promises.mkdir(nested, { recursive: true }); await fs.promises.mkdir(other)
      for (const cwd of [selected, other]) childProcess.execFileSync('git', ['init', '-b', 'main'], { cwd, windowsHide: true })
      const configBefore = await fs.promises.readFile(path.join(selected, '.git', 'config'), 'utf8')
      const crossOwnerEnv = { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL' }
      expect(() => childProcess.execFileSync('git', ['status', '--porcelain'], { cwd: selected, env: crossOwnerEnv, windowsHide: true, stdio: 'pipe' })).toThrow(/dubious ownership/u)
      assumeDifferentGitOwner(originalExecFile)
      for (const configuration of ['registry', 'user-read', 'user-action'] as const) {
        const result = await runWorkspaceGit(nested, ['status', '--porcelain=v1', '--branch'], { configuration })
        expect(result, result.stderr).toMatchObject({ exitCode: 0 })
        expect(result.stdout).toContain('No commits yet on main')
      }
      const outside = await runWorkspaceGit(selected, ['-C', other, 'status', '--porcelain'])
      expect(outside.exitCode).not.toBe(0)
      expect(outside.stderr).toContain('dubious ownership')
      childProcess.execFileSync('git', ['-c', 'user.name=HBS Test', '-c', 'user.email=hbs@example.invalid', 'commit', '--allow-empty', '-m', 'initial'], { cwd: selected, windowsHide: true })
      const linked = path.join(root, 'linked')
      childProcess.execFileSync('git', ['worktree', 'add', '-b', 'linked', linked], { cwd: selected, windowsHide: true })
      const linkedStatus = await runWorkspaceGit(linked, ['status', '--porcelain=v1', '--branch'], { configuration: 'user-read' })
      expect(linkedStatus, linkedStatus.stderr).toMatchObject({ exitCode: 0, stdout: '## linked\n' })
      expect(await fs.promises.readFile(path.join(selected, '.git', 'config'), 'utf8')).toBe(configBefore)
    } finally { vi.mocked(childProcess.execFile).mockImplementation(originalExecFile); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })

  it.skipIf(process.platform !== 'win32')('keeps existing filters but does not implicitly execute them when newly trusting a cross-owner repository', async () => {
    const artifactRoot = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(artifactRoot, { recursive: true })
    const root = await fs.promises.mkdtemp(path.join(artifactRoot, 'git-observation-filter-'))
    if (!root.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Unexpected test cleanup target')
    const originalExecFile = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).execFile
    try {
      const marker = path.join(root, 'filter-ran'), filter = path.join(root, '.git', 'clean.sh')
      const git = (args: string[]) => childProcess.execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' })
      git(['init', '-b', 'main'])
      await fs.promises.writeFile(filter, `#!/bin/sh\nprintf invoked > '${marker.replace(/\\/gu, '/')}'\nsed 's/^working /stored /'\n`)
      git(['config', 'filter.example.clean', `sh '${filter.replace(/\\/gu, '/')}'`])
      await fs.promises.writeFile(path.join(root, '.gitattributes'), '*.txt filter=example\n')
      await fs.promises.writeFile(path.join(root, 'sample.txt'), 'working content\n')
      git(['add', '.gitattributes', 'sample.txt'])
      await fs.promises.rm(marker)
      await fs.promises.utimes(path.join(root, 'sample.txt'), new Date('2020-01-01'), new Date('2020-01-01'))
      const sameOwner = await runWorkspaceGit(root, ['diff', '--no-ext-diff', '--no-textconv'], { configuration: 'user-read' })
      expect(sameOwner).toMatchObject({ exitCode: 0, stdout: '' })
      expect(await fs.promises.readFile(marker, 'utf8')).toBe('invoked')
      await fs.promises.rm(marker)
      assumeDifferentGitOwner(originalExecFile)
      const crossOwner = await runWorkspaceGit(root, ['diff', '--no-ext-diff', '--no-textconv'], { configuration: 'user-read' })
      expect(crossOwner.exitCode).not.toBe(0)
      expect(crossOwner.stderr).toContain('did not execute filters')
      await expect(fs.promises.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
      await fs.promises.utimes(path.join(root, 'sample.txt'), new Date('2021-01-01'), new Date('2021-01-01'))
      const explicitTrust = path.join(root, '.git', 'test-user-config')
      await fs.promises.writeFile(explicitTrust, `[safe]\n\tdirectory = ${root.replace(/\\/gu, '/')}\n`)
      assumeDifferentGitOwner(originalExecFile, explicitTrust)
      const trusted = await runWorkspaceGit(root, ['diff', '--no-ext-diff', '--no-textconv'], { configuration: 'user-read' })
      expect(trusted).toMatchObject({ exitCode: 0, stdout: '' })
      expect(await fs.promises.readFile(marker, 'utf8')).toBe('invoked')
      await fs.promises.rm(marker)
      await fs.promises.utimes(path.join(root, 'sample.txt'), new Date('2022-01-01'), new Date('2022-01-01'))
      assumeDifferentGitOwner(originalExecFile)
      const manual = await runWorkspaceGit(root, ['diff', '--no-ext-diff', '--no-textconv'], { configuration: 'user-action' })
      expect(manual).toMatchObject({ exitCode: 0, stdout: '' })
      expect(await fs.promises.readFile(marker, 'utf8')).toBe('invoked')
    } finally { vi.mocked(childProcess.execFile).mockImplementation(originalExecFile); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })

  it('does not inherit Host credentials or Git process-control variables', () => {
    const environment = materializeWorkspaceGitEnvironment({
      Path: 'C:\\Program Files\\Git\\cmd',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: 'C:\\Users\\owner',
      OPENAI_API_KEY: 'must-not-cross',
      GITHUB_TOKEN: 'must-not-cross',
      GIT_CONFIG_GLOBAL: 'C:\\attacker\\config',
      GIT_SSH_COMMAND: 'malicious-command',
    }, 'win32')

    expect(environment.Path).toBe('C:\\Program Files\\Git\\cmd')
    expect(environment.OPENAI_API_KEY).toBeUndefined()
    expect(environment.GITHUB_TOKEN).toBeUndefined()
    expect(environment.GIT_SSH_COMMAND).toBeUndefined()
    expect(environment.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(environment.GIT_CONFIG_GLOBAL).toBe('NUL')
    expect(environment.GIT_TERMINAL_PROMPT).toBe('0')
  })

  it('retains only the selected authentication bridges for manual Git actions', () => {
    const bridges = {
      SSH_AUTH_SOCK: '/tmp/fixture-agent.sock', GIT_SSH: '/fixture/ssh',
      GIT_SSH_COMMAND: '/fixture/ssh -i /fixture/key', GIT_SSH_VARIANT: 'ssh',
      GIT_ASKPASS: '/fixture/git-askpass', SSH_ASKPASS: '/fixture/ssh-askpass',
      SSH_ASKPASS_REQUIRE: 'prefer', DISPLAY: ':1',
    }
    const source = {
      ...bridges, GIT_DIR: '/unrelated/repository', GIT_WORK_TREE: '/unrelated/files',
      GIT_INDEX_FILE: '/unrelated/index', GIT_CONFIG_GLOBAL: '/unrelated/config',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.sshCommand', GIT_CONFIG_VALUE_0: 'unrelated-command',
      OPENAI_API_KEY: 'host-secret', GITHUB_TOKEN: 'host-secret',
    }
    const manual = materializeWorkspaceGitEnvironment(source, 'win32', 'user-action')
    expect(manual).toMatchObject(bridges)
    expect(manual.GIT_TERMINAL_PROMPT).toBe('0')
    expect(manual.GIT_CONFIG_NOSYSTEM).toBeUndefined()
    for (const key of Object.keys(source).filter(key => !(key in bridges))) expect(manual[key], key).toBeUndefined()
    const registry = materializeWorkspaceGitEnvironment(source, 'win32')
    for (const key of Object.keys(bridges)) expect(registry[key], key).toBeUndefined()
    expect(registry.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(() => materializeWorkspaceGitEnvironment({ SSH_AUTH_SOCK: 'invalid\0socket' }, 'win32', 'user-action')).toThrow('workspace_git_environment_invalid')
  })

  it('uses a configured SSH wrapper and its agent bridge in a real Git process without redirecting the repository', async () => {
    const artifactRoot = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(artifactRoot, { recursive: true })
    const root = await fs.promises.mkdtemp(path.join(artifactRoot, 'git-ssh-bridge-'))
    if (!root.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Unexpected test cleanup target')
    try {
      const remote = path.join(root, 'remote.git'), script = path.join(root, 'ssh-wrapper.cjs'), log = path.join(root, 'ssh-env.json')
      expect((await runWorkspaceGit(root, ['init', '--bare', remote])).exitCode).toBe(0)
      // The wrapper speaks Git's real upload-pack protocol over stdio; no SSH server or network is used.
      await fs.promises.writeFile(script, `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  socket: process.env.SSH_AUTH_SOCK, variant: process.env.GIT_SSH_VARIANT,
  gitDir: process.env.GIT_DIR, workTree: process.env.GIT_WORK_TREE, index: process.env.GIT_INDEX_FILE,
  token: process.env.GITHUB_TOKEN,
}));
const child = spawnSync('git', ['upload-pack', ${JSON.stringify(remote)}], { stdio: 'inherit', windowsHide: true });
process.exit(child.status ?? 1);
`)
      const scriptArgument = `'${script.replace(/\\/gu, '/').replace(/'/gu, "'\\''")}'`
      const result = await runWorkspaceGit(root, ['ls-remote', 'ssh://fixture.invalid/repository.git'], {
        configuration: 'user-action', timeoutMs: 15_000,
        sourceEnvironment: {
          ...process.env, GIT_SSH_COMMAND: `node ${scriptArgument}`, GIT_SSH_VARIANT: 'ssh',
          SSH_AUTH_SOCK: 'fixture-agent.sock', GIT_DIR: '/must-not-redirect',
          GIT_WORK_TREE: '/must-not-redirect', GIT_INDEX_FILE: '/must-not-redirect', GITHUB_TOKEN: 'fixture-host-secret',
        },
      })
      expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: '' })
      expect(JSON.parse(await fs.promises.readFile(log, 'utf8'))).toEqual({ socket: 'fixture-agent.sock', variant: 'ssh' })
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }, 30_000)

  it('distinguishes normal mount-point discovery from an incomplete or unrelated Git failure', () => {
    const first = 'fatal: not a git repository (or any parent up to mount point /media/团队 space)'
    const boundary = first + '\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).'
    const isOrdinary = (stderr: string) => isWorkspaceGitNotRepository({ stdout: '', stderr, exitCode: 128 })
    expect(isOrdinary(boundary + '\n')).toBe(true)
    expect(isOrdinary(first)).toBe(false)
    expect(isOrdinary(boundary + '\nconfiguration error')).toBe(false)
    expect(isOrdinary('fatal: detected dubious ownership in repository at /mnt/disk')).toBe(false)
  })

  it('uses native path identity rules when computing the directory of a session worktree', () => {
    const folder = (platform: NodeJS.Platform, repositoryIdentityPath: string) => createSessionWorktreeCoordinates({
      platform, repositoryIdentityPath, repoName: 'app', sessionId: 'same',
    }).repositoryDirectoryName
    expect(folder('win32', 'C:\\Repos\\App\\')).toBe(folder('win32', 'c:/repos/app'))
    expect(folder('linux', '/repos/App/')).toBe(folder('linux', '/repos/App'))
    expect(folder('linux', '/repos/App')).not.toBe(folder('linux', '/repos/app'))
    expect(folder('linux', '/repos/app\\')).not.toBe(folder('linux', '/repos/app'))
  })

  it('uses hashes to disambiguate colliding session slugs and repository names', () => {
    const first = createSessionWorktreeCoordinates({
      repositoryIdentityPath: 'C:\\repos\\same\\.git',
      repoName: 'same',
      sessionId: 'session a',
      baseWorkspaceId: 'workspace-1',
      platform: 'win32',
    })
    const slugCollision = createSessionWorktreeCoordinates({
      repositoryIdentityPath: 'C:\\repos\\same\\.git',
      repoName: 'same',
      sessionId: 'session-a',
      baseWorkspaceId: 'workspace-1',
      platform: 'win32',
    })
    const repoCollision = createSessionWorktreeCoordinates({
      repositoryIdentityPath: 'D:\\other\\same\\.git',
      repoName: 'same',
      sessionId: 'session a',
      baseWorkspaceId: 'workspace-2',
      platform: 'win32',
    })

    expect(first.sessionDirectoryName).not.toBe(slugCollision.sessionDirectoryName)
    expect(first.branch).not.toBe(slugCollision.branch)
    expect(first.workspaceId).not.toBe(slugCollision.workspaceId)
    expect(first.repositoryDirectoryName).not.toBe(repoCollision.repositoryDirectoryName)
    expect(first.workspaceId).not.toBe(repoCollision.workspaceId)
  })

  it('rejects repository-defined executable mutation configuration', async () => {
    const runGit = vi.fn<WorkspaceGitRunner>(async (_cwd, args) => {
      if (args.includes('--get-regexp')) {
        return { stdout: 'filter.payload.process\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 1 }
    })

    await expect(assertWorkspaceGitMutationConfigurationSafe(runGit, 'C:\\repo'))
      .rejects.toThrow('workspace_git_executable_configuration_blocked')
  })

  it('accepts a repository with no executable checkout configuration', async () => {
    const runGit = vi.fn<WorkspaceGitRunner>(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 1,
    }))

    await expect(assertWorkspaceGitMutationConfigurationSafe(runGit, 'C:\\repo'))
      .resolves.toBeUndefined()
  })

  it('fails closed when configuration inspection itself fails', async () => {
    const runGit = vi.fn<WorkspaceGitRunner>(async () => ({
      stdout: '',
      stderr: 'unable to read config',
      exitCode: 128,
    }))

    await expect(assertWorkspaceGitMutationConfigurationSafe(runGit, 'C:\\repo'))
      .rejects.toThrow('workspace_git_configuration_inspection_failed')
  })
})

describe('ensureRegisteredWindowsGitOnProcessPath', () => {
  it('appends the registered Git cmd directory when git.exe is absent from PATH', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hbs-reg-git-'))
    try {
      const systemBin = path.join(root, 'system-bin')
      const gitCmd = path.join(root, 'Git', 'cmd')
      const gitExe = path.join(gitCmd, 'git.exe')
      await fs.promises.mkdir(systemBin, { recursive: true })
      await fs.promises.mkdir(gitCmd, { recursive: true })
      await fs.promises.writeFile(gitExe, 'stub', 'utf8')

      const env: NodeJS.ProcessEnv = { Path: systemBin }
      const resolved = await ensureRegisteredWindowsGitOnProcessPath(env, 'win32', async () => gitExe)
      expect(resolved).toBe(gitExe)
      expect(env.Path).toBe(`${systemBin};${path.win32.normalize(gitCmd)}`)
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true })
    }
  })

  it('leaves PATH untouched when git.exe is already present on PATH', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hbs-reg-git-existing-'))
    try {
      const existingBin = path.join(root, 'existing-bin')
      await fs.promises.mkdir(existingBin, { recursive: true })
      await fs.promises.writeFile(path.join(existingBin, 'git.exe'), 'stub', 'utf8')

      const lookup = vi.fn(async () => 'C:\\Program Files\\Git\\cmd\\git.exe')
      const env: NodeJS.ProcessEnv = { PATH: existingBin }
      const resolved = await ensureRegisteredWindowsGitOnProcessPath(env, 'win32', lookup)
      expect(resolved).toBeUndefined()
      expect(lookup).not.toHaveBeenCalled()
      expect(env.PATH).toBe(existingBin)
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true })
    }
  })
})

describe('explicit current-user Git trust', { timeout: 30_000 }, () => {
  let root: string
  let globalConfig: string
  let forceDifferentOwner = false
  let originalExecFile: typeof childProcess.execFile
  const service = new WorkspaceGitUserTrustService()
  const roots: string[] = []

  beforeEach(async () => {
    originalExecFile = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).execFile
    const artifacts = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(artifacts, { recursive: true })
    root = await fs.promises.mkdtemp(path.join(artifacts, 'git-user-trust-'))
    roots.push(root)
    globalConfig = path.join(root, 'global.gitconfig')
    forceDifferentOwner = false
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig)
    vi.stubEnv('GIT_CONFIG_SYSTEM', path.join(root, 'absent-system-config'))
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
    await fs.promises.writeFile(globalConfig, '# keep this comment\n[user]\n\tname = Interop Fixture\n\temail = interop@example.invalid\n')
    vi.mocked(childProcess.execFile).mockImplementation(((
      file: string, args: readonly string[], options: childProcess.ExecFileOptions,
      callback: (error: childProcess.ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer) => void,
    ) => originalExecFile(file, args, {
      ...options,
      env: {
        ...options.env,
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_SYSTEM: path.join(root, 'absent-system-config'),
        GIT_CONFIG_NOSYSTEM: '1',
        ...(forceDifferentOwner ? { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' } : {}),
      },
    }, callback)) as typeof childProcess.execFile)
  })

  afterEach(async () => {
    vi.mocked(childProcess.execFile).mockImplementation(originalExecFile)
    vi.unstubAllEnvs()
    for (const directory of roots.splice(0)) {
      const absolute = path.resolve(directory)
      if (!absolute.startsWith(`${path.resolve('.tmp/test-artifacts')}${path.sep}`)
        && !absolute.startsWith(`${path.resolve(os.tmpdir())}${path.sep}hbs-git-trust-`)) throw new Error('Unexpected cleanup target')
      await fs.promises.rm(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  function externalGit(cwd: string, args: string[], differentOwner = forceDifferentOwner): string {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
    return childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe', env: {
      ...inherited, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_SYSTEM: path.join(root, 'absent-system-config'), GIT_CONFIG_NOSYSTEM: '1',
      ...(differentOwner ? { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' } : {}),
    } })
  }

  async function repository(name = 'selected repository'): Promise<string> {
    const directory = path.join(root, name)
    await fs.promises.mkdir(directory)
    externalGit(directory, ['init', '-b', 'main'], false)
    return directory
  }

  it('keeps observation and cancellation read-only, then permits independent Git and HBS to alternate commits', async () => {
    const selected = await repository(), other = await repository('other repository')
    const nested = path.join(selected, 'nested')
    await fs.promises.mkdir(nested)
    const before = await fs.promises.readFile(globalConfig, 'utf8')
    forceDifferentOwner = true
    expect(() => externalGit(selected, ['status', '--porcelain'])).toThrow(/dubious ownership/u)
    await expect(service.inspect(nested)).resolves.toMatchObject({ trustPath: selected.replaceAll('\\', '/'), configured: false, needsTrust: true, isGitRepository: true })
    await expect(service.prepare(nested, async () => false)).resolves.toBeNull()
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toBe(before)
    const prepared = await service.prepare(nested, async state => state.needsTrust)
    expect(prepared).toMatchObject({ configured: true, needsTrust: false, changed: true })
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toContain(before)
    await fs.promises.writeFile(path.join(selected, 'external.txt'), 'created from another Git client\n')
    externalGit(selected, ['add', 'external.txt'])
    externalGit(selected, ['commit', '-m', 'external first commit'])
    await fs.promises.writeFile(path.join(selected, 'hbs.txt'), 'created from HBS\n')
    for (const args of [['add', 'hbs.txt'], ['commit', '-m', 'HBS second commit']]) {
      const result = await runWorkspaceGit(selected, args, { configuration: 'user-action' })
      expect(result, result.stderr).toMatchObject({ exitCode: 0 })
    }
    expect(externalGit(selected, ['rev-list', '--count', 'HEAD']).trim()).toBe('2')
    expect(externalGit(selected, ['status', '--porcelain']).trim()).toBe('')
    expect(() => externalGit(other, ['status', '--porcelain'])).toThrow(/dubious ownership/u)
    const after = await fs.promises.readFile(globalConfig, 'utf8')
    await expect(service.prepare(selected, async () => { throw new Error('already configured must not prompt') })).resolves.toMatchObject({ changed: false })
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toBe(after)
  })

  it.runIf(process.platform !== 'win32')('keeps a literal backslash distinct from a Git path separator', async () => {
    const selected = await repository('team\\project')
    await fs.promises.mkdir(path.join(root, 'team'))
    const nested = await repository('team/project')
    externalGit(nested, ['config', '--global', '--add', 'safe.directory', nested])
    const previous = await fs.promises.readFile(globalConfig, 'utf8')
    expect(await service.inspect(nested)).toMatchObject({ trustPath: nested, configured: true })
    expect(await service.inspect(selected)).toMatchObject({ trustPath: selected, configured: false })
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toBe(previous)
  })

  it('does not demand trust for an ordinary owned repository', async () => {
    const selected = await repository()
    await expect(service.inspect(selected)).resolves.toMatchObject({ configured: false, needsTrust: false, isGitRepository: true })
  })

  it('keeps an ordinary directory read-only without pre-trusting a future repository', async () => {
    // Outside the checkout: otherwise Git correctly discovers this project's parent repository.
    const selected = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hbs-git-trust-'))
    roots.push(selected)
    const before = await fs.promises.readFile(globalConfig, 'utf8')
    forceDifferentOwner = true
    await expect(service.inspect(selected)).resolves.toMatchObject({ isGitRepository: false, needsTrust: false, configured: false })
    const confirm = vi.fn(async () => true)
    await expect(service.prepare(selected, confirm)).rejects.toThrow('workspace_git_trust_repository_required')
    expect(confirm).not.toHaveBeenCalled()
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toBe(before)
  })

  it('leaves Git trust unavailable when Git is absent', async () => {
    const selected = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hbs-git-trust-'))
    roots.push(selected)
    const before = await fs.promises.readFile(globalConfig, 'utf8')
    vi.stubEnv('PATH', selected)
    const discovery = vi.mocked(resolveRegisteredWindowsGit).mockResolvedValue(undefined)
    try {
      await expect(service.inspect(selected)).resolves.toBeNull()
      const confirm = vi.fn(async () => true)
      await expect(service.prepare(selected, confirm)).rejects.toThrow('workspace_git_executable_unavailable')
      expect(confirm).not.toHaveBeenCalled()
    } finally {
      discovery.mockRestore()
    }
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toBe(before)
  })

  it('trusts only the selected linked worktree, retaining existing user config and reset semantics', async () => {
    const selected = await repository()
    externalGit(selected, ['commit', '--allow-empty', '-m', 'initial'])
    const linked = path.join(root, 'linked tree')
    externalGit(selected, ['worktree', 'add', '-b', 'linked', linked])
    const before = await fs.promises.readFile(globalConfig, 'utf8')
    await fs.promises.appendFile(globalConfig, `[safe]\n\tdirectory = ${JSON.stringify(linked.replaceAll('\\', '/'))}\n\tdirectory =\n`)
    forceDifferentOwner = true
    await expect(service.inspect(linked)).resolves.toMatchObject({ configured: false, needsTrust: true })
    await expect(service.prepare(linked, async () => true)).resolves.toMatchObject({ trustPath: linked.replaceAll('\\', '/'), configured: true })
    expect(externalGit(linked, ['status', '--porcelain']).trim()).toBe('')
    expect(() => externalGit(selected, ['status', '--porcelain'])).toThrow(/dubious ownership/u)
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toContain(before)
  })

  it('preserves Git lock failures and leaves the configuration untouched', async () => {
    const selected = await repository()
    const before = await fs.promises.readFile(globalConfig, 'utf8')
    await fs.promises.writeFile(`${globalConfig}.lock`, 'another writer')
    await expect(service.prepare(selected, async () => true)).rejects.toThrow(/could not lock config file/u)
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toBe(before)
  })

  it('refuses a changed selected directory or revoked caller after confirmation without persisting trust', async () => {
    const selected = await repository()
    const before = await fs.promises.readFile(globalConfig, 'utf8')
    await expect(service.prepare(selected, async () => {
      const displaced = path.join(root, 'displaced')
      await fs.promises.rename(selected, displaced)
      await fs.promises.mkdir(selected)
      return true
    })).rejects.toThrow('workspace_git_trust_directory_changed')
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toBe(before)
    externalGit(selected, ['init', '-b', 'main'], false)
    let confirmed = false
    await expect(service.prepare(selected, async () => { confirmed = true; return true }, () => {
      if (confirmed) throw new Error('workspace no longer registered')
    })).rejects.toThrow('workspace no longer registered')
    expect(await fs.promises.readFile(globalConfig, 'utf8')).toBe(before)
  })
})

describe('Worktree management with actual Git worktrees', { timeout: 30_000 }, () => {
  const createdRoots: string[] = []

  afterEach(async () => {
    for (const root of createdRoots.splice(0)) {
      const parent = path.resolve('.tmp/test-artifacts'), absolute = path.resolve(root)
      if (!absolute.startsWith(`${parent}${path.sep}`) || !path.basename(root).startsWith('worktree-management-')) throw new Error('test_cleanup_path_invalid')
      await fs.promises.rm(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  function fixture(runGit?: typeof runWorkspaceGit, statusError?: Error) {
    const parent = path.resolve('.tmp/test-artifacts'); fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, 'worktree-management-')); createdRoots.push(root)
    const repo = path.join(root, 'repo'); fs.mkdirSync(repo)
    initializeGitFixture(repo)
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'initial\n'); gitFixture(repo, 'add', '.'); gitFixture(repo, 'commit', '-m', 'Initial')
    let entries: WorkspaceEntry[] = [{ id: 'base', name: 'Repository', path: repo, branch: 'main', kind: 'main' }]
    const busyIds = new Set<string>(), leases = new Set<string>(), retired = vi.fn()
    const filename = path.join(root, 'worktree-state.json'), store = new WorktreeStateStore(filename)
    const openConfiguration = vi.fn(async (_filename: string) => undefined)
    const service = new WorktreeManagementService({
      store, runGit, openConfiguration, defaultRoot: () => path.join(root, 'trees'), snapshotRoot: () => path.join(root, 'snapshots'), loadWorkspaces: () => entries,
      publishWorkspace: (workspace) => { entries = [...entries.filter((entry) => entry.id !== workspace.id), workspace] },
      removeWorkspace: (workspace) => { entries = entries.filter((entry) => entry.id !== workspace.id) },
      retireWorkspace: retired,
      workspaceBusy: (workspace) => busyIds.has(workspace.id),
      acquireWorkspaceLease: (workspace) => { if (leases.has(workspace.id)) throw new Error('busy'); leases.add(workspace.id); return () => { leases.delete(workspace.id) } },
      getStatus: async (directory) => {
        if (statusError && directory !== repo) throw statusError
        const rows = gitFixture(directory, 'status', '--porcelain').split('\n').filter(Boolean)
        return { isGitRepo: true, branch: gitFixture(directory, 'branch', '--show-current'), hasChanges: rows.length > 0, changedFiles: rows.length, stagedFiles: rows.filter((row) => ![' ', '?'].includes(row[0])).length, ahead: 0, behind: 0 }
      },
    })
    return { root, repo, filename, store, service, openConfiguration, busyIds, leases, retired, entries: () => entries }
  }

  it('reads an ordinary folder as a non-repository without creating Git metadata, and still finds a repository from its subfolder', async () => {
    const f = fixture(async (cwd, args) => {
      // Fixtures live inside the HBS checkout; stop Git discovery before that parent repository.
      const result = childProcess.spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...materializeWorkspaceGitEnvironment(process.env), GIT_CEILING_DIRECTORIES: f.root, LC_ALL: 'C' } })
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 }
    })
    const ordinary = path.join(f.root, 'documents'); fs.mkdirSync(ordinary)
    fs.writeFileSync(path.join(ordinary, 'draft.md'), 'Keep my notes\r\n')
    const before = fs.readdirSync(ordinary)
    expect(await f.service.list(ordinary)).toMatchObject({ isGitRepo: false, worktrees: [], preferences: { autoCleanup: false } })
    expect(fs.readdirSync(ordinary)).toEqual(before)
    expect(fs.readFileSync(path.join(ordinary, 'draft.md'), 'utf8')).toBe('Keep my notes\r\n')
    const nested = path.join(f.repo, 'nested'); fs.mkdirSync(nested)
    expect(await f.service.list(nested)).toMatchObject({ isGitRepo: true, worktrees: [expect.objectContaining({ main: true, path: f.repo })] })
  })

  it('keeps broken repository configuration and missing-directory errors visible', async () => {
    const f = fixture()
    fs.appendFileSync(path.join(f.repo, '.git', 'config'), '\n[broken section\n')
    await expect(f.service.list(f.repo)).rejects.toThrow(/bad config/iu)
    await expect(f.service.list(path.join(f.root, 'missing'))).rejects.toThrow()
  })

  it.each(['{ invalid JSON', '{"schemaVersion":2,"future":{"retain":true}}'])(
    'opens unreadable configuration raw while continuing to list live Git worktrees', async (raw) => {
      const f = fixture()
      fs.writeFileSync(f.filename, raw)
      await f.service.openConfiguration()
      expect(f.openConfiguration).toHaveBeenCalledWith(f.filename)
      const state = await f.service.list(f.repo)
      expect(state).toMatchObject({ isGitRepo: true, worktrees: [expect.objectContaining({ main: true, path: f.repo })], metadataIssues: expect.any(Array) })
      expect(state.metadataIssues).toHaveLength(1)
      expect(state.preferences).toBeUndefined()
      await expect(f.service.create(f.repo, 'should-not-run')).rejects.toThrow(/unreadable|version_unsupported/u)
      expect(gitFixture(f.repo, 'worktree', 'list').split('\n')).toHaveLength(1)
      expect(fs.readFileSync(f.filename, 'utf8')).toBe(raw)
    },
  )

  it('removes a managed worktree directly without creating snapshot directories while preserving unrelated unreadable rows', async () => {
    const f = fixture(), first = await f.service.create(f.repo, 'to-remove')
    const unknownWorktree = { id: 'future-worktree', future: { path: f.root } }
    const unknownSnapshot = { id: 'future-snapshot', newer: ['untouched'] }
    const original = f.store.read()
    fs.writeFileSync(f.filename, JSON.stringify({ ...original, worktrees: [...original.worktrees, unknownWorktree], snapshots: [unknownSnapshot] }))
    const removed = await f.service.remove(f.repo, first.id)
    expect(removed.items).toEqual([])
    expect(fs.existsSync(first.path)).toBe(false)
    expect(fs.existsSync(path.join(f.root, 'snapshots'))).toBe(false)
    expect(f.retired).toHaveBeenCalledOnce()
    expect(f.leases.size).toBe(0)
    expect(gitFixture(f.repo, 'show-ref', '--verify', 'refs/heads/to-remove')).toContain('refs/heads/to-remove')
    const second = await f.service.create(f.repo, 'new-tree')
    expect((await f.service.list(f.repo)).metadataIssues).toEqual(['managed_worktree_record_invalid', 'worktree_snapshot_invalid'])
    expect((await f.service.list(f.repo)).worktrees.map(item => item.path)).toContain(second.path)
    expect(JSON.parse(fs.readFileSync(f.filename, 'utf8'))).toMatchObject({ worktrees: expect.arrayContaining([unknownWorktree]), snapshots: [unknownSnapshot] })
  })

  it('does not open a linked directory as the raw configuration file', async () => {
    const f = fixture()
    fs.symlinkSync(f.repo, f.filename, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => f.service.openConfiguration()).toThrow('worktree_state_path_invalid')
    expect(f.openConfiguration).not.toHaveBeenCalled()
    expect(await f.service.list(f.repo)).toMatchObject({ isGitRepo: true, metadataIssues: ['worktree_state_path_invalid'] })
  })

  it('does not remove a worktree whose retained record now conflicts with its Git identity', async () => {
    const f = fixture(), entry = await f.service.create(f.repo, 'claimed-tree')
    const raw = { ...f.store.read(), worktrees: [{ id: entry.id, path: entry.path, future: { retain: true } }] }
    const bytes = JSON.stringify(raw)
    fs.writeFileSync(f.filename, bytes)
    expect((await f.service.list(f.repo)).worktrees).toContainEqual(expect.objectContaining({ path: entry.path }))
    await expect(f.service.remove(f.repo, entry.id)).rejects.toThrow('managed_worktree_identity_conflict')
    expect(fs.readFileSync(path.join(entry.path, 'tracked.txt'), 'utf8')).toBe('initial\n')
    expect(f.retired).not.toHaveBeenCalled()
    expect(fs.readFileSync(f.filename, 'utf8')).toBe(bytes)
  })

  it('reuses an already registered session tree even when the creation preferences are unreadable', async () => {
    const f = fixture(), first = await f.service.ensureSessionWorktree(f.repo, 'existing-session', 'base')
    const preferences = { future: 'retained' }
    fs.writeFileSync(f.filename, JSON.stringify({ ...f.store.read(), preferences }))
    await expect(f.service.ensureSessionWorktree(f.repo, 'existing-session', 'base')).resolves.toMatchObject({
      created: false, workspace: { path: first.workspace.path },
    })
    await expect(f.service.ensureSessionWorktree(f.repo, 'new-session', 'base')).rejects.toThrow('worktree_preferences_invalid')
    expect(JSON.parse(fs.readFileSync(f.filename, 'utf8')).preferences).toEqual(preferences)
  })

  it('waits for one hardened session checkout and does not fail or repeat it when the dirty count is unavailable', async () => {
    const run = vi.fn<typeof runWorkspaceGit>(async (cwd, args, options) => {
      if (args[0] === '--literal-pathspecs' && args[1] === 'worktree' && args[2] === 'add' && options?.timeoutMs !== 0) {
        return { stdout: '', stderr: 'checkout would exceed registry timeout', exitCode: 1 }
      }
      return runWorkspaceGit(cwd, args, options)
    })
    const f = fixture(run, new Error('Git status unavailable'))
    const first = await f.service.ensureSessionWorktree(f.repo, 'checkout-session', 'base')
    expect(first).toMatchObject({ created: true, workspace: { gitStatusError: 'Git status unavailable' } })
    expect(await f.service.ensureSessionWorktree(f.repo, 'checkout-session', 'base')).toMatchObject({ created: false, workspace: { id: first.workspace.id } })
    const add = run.mock.calls.filter(([, args]) => args[1] === 'worktree' && args[2] === 'add')
    expect(add).toHaveLength(1)
    expect(add[0][2]).toMatchObject({ configuration: 'registry', timeoutMs: 0 })
    const listed = (await f.service.list(f.repo)).worktrees
    expect(listed).toContainEqual(expect.objectContaining({ path: f.repo, dirtyCount: 0 }))
    expect(listed).toContainEqual(expect.objectContaining({ path: first.workspace.path, dirtyCount: null }))
  })

  it('keeps existing data by default, then removes only idle older managed worktrees without snapshot leaks when enabled', async () => {
    const f = fixture(); f.service.setPreferences({ keepCount: 1 })
    const first = await f.service.create(f.repo, 'first'), second = await f.service.create(f.repo, 'second')
    expect(fs.existsSync(first.path)).toBe(true); expect(f.service.preferences().autoCleanup).toBe(false)
    f.busyIds.add(first.id); f.service.setPreferences({ autoCleanup: true })
    const third = await f.service.create(f.repo, 'third')
    expect(fs.existsSync(first.path)).toBe(true); expect(fs.existsSync(second.path)).toBe(false); expect(fs.existsSync(third.path)).toBe(true)
    expect(f.service.listTrash().items).toHaveLength(0)
    expect(fs.existsSync(path.join(f.root, 'snapshots'))).toBe(false)
    await expect(f.service.remove(f.repo, first.id)).rejects.toThrow('仍有会话或终端')
  })

  it('uses the selected root for new session worktrees and reuses a session tree after a preference change', async () => {
    const f = fixture(), custom = path.join(f.root, 'custom')
    f.service.setPreferences({ rootPath: custom }); const first = await f.service.ensureSessionWorktree(f.repo, 'session-a', 'base')
    expect(first.created).toBe(true); expect(first.workspace.path.startsWith(custom)).toBe(true)
    f.service.setPreferences({ rootPath: path.join(f.root, 'other') }); const next = await f.service.ensureSessionWorktree(f.repo, 'session-a', 'base')
    expect(next.created).toBe(false); expect(next.workspace.path).toBe(first.workspace.path)
  })

  it('fetches the latest upstream for a new branch and preserves an explicitly selected tag', async () => {
    const f = fixture(), upstream = path.join(f.root, 'upstream'), original = gitFixture(f.repo, 'rev-parse', 'HEAD')
    gitFixture(f.root, 'clone', f.repo, upstream)
    gitFixture(f.repo, 'remote', 'add', 'origin', upstream); gitFixture(f.repo, 'fetch', 'origin'); gitFixture(f.repo, 'branch', '--set-upstream-to=origin/main', 'main'); gitFixture(f.repo, 'tag', 'original-base')
    fs.writeFileSync(path.join(upstream, 'remote.txt'), 'latest remote\n'); gitFixture(upstream, 'add', '.'); gitFixture(upstream, 'commit', '-m', 'Upstream update')
    f.service.setPreferences({ fetchBeforeCreate: true })
    const current = await f.service.create(f.repo, 'from-upstream')
    expect(gitFixture(current.path, 'rev-parse', 'HEAD')).toBe(gitFixture(upstream, 'rev-parse', 'HEAD'))
    expect(gitFixture(f.repo, 'rev-parse', 'HEAD')).toBe(original)
    const tagged = await f.service.create(f.repo, 'from-tag', 'original-base')
    expect(gitFixture(tagged.path, 'rev-parse', 'HEAD')).toBe(original)
  })

  it('starts manual and session worktrees from the selected linked checkout and resolves relative revisions there', async () => {
    const f = fixture(), selected = await f.service.create(f.repo, 'selected')
    const primaryHead = gitFixture(f.repo, 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(selected.path, 'selected.txt'), 'selected checkout\n')
    gitFixture(selected.path, 'add', '.'); gitFixture(selected.path, 'commit', '-m', 'Selected checkout')
    const firstSelectedHead = gitFixture(selected.path, 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(selected.path, 'next.txt'), 'next commit\n')
    gitFixture(selected.path, 'add', '.'); gitFixture(selected.path, 'commit', '-m', 'Next commit')
    const selectedHead = gitFixture(selected.path, 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(selected.path, 'draft.txt'), 'uncommitted draft\n')

    const manual = await f.service.create(selected.path, 'manual-fork')
    expect(gitFixture(manual.path, 'rev-parse', 'HEAD')).toBe(selectedHead)
    expect(fs.readFileSync(path.join(manual.path, 'selected.txt'), 'utf8')).toBe('selected checkout\n')
    expect(fs.existsSync(path.join(manual.path, 'draft.txt'))).toBe(false)
    const relative = await f.service.create(selected.path, 'relative-fork', 'HEAD~1')
    expect(gitFixture(relative.path, 'rev-parse', 'HEAD')).toBe(firstSelectedHead)
    const session = await f.service.ensureSessionWorktree(selected.path, 'linked-session')
    expect(session.created).toBe(true)
    expect(gitFixture(session.workspace.path, 'rev-parse', 'HEAD')).toBe(selectedHead)
    expect(gitFixture(f.repo, 'rev-parse', 'HEAD')).toBe(primaryHead)
    expect(fs.readFileSync(path.join(selected.path, 'draft.txt'), 'utf8')).toBe('uncommitted draft\n')
  })

  it('preserves future fields on writes and rejects a future schema before overwriting it', () => {
    const f = fixture(); f.service.setPreferences({ keepCount: 3 })
    f.store.update((state) => ({ ...state, future: { retained: true }, preferences: { ...state.preferences, future: 'saved' } }))
    f.service.setPreferences({ autoCleanup: true })
    expect(f.store.read().future).toEqual({ retained: true }); expect(f.store.read().preferences.future).toBe('saved')
    const filename = path.join(f.root, 'worktree-state.json'), before = JSON.stringify({ ...f.store.read(), schemaVersion: 2 })
    fs.writeFileSync(filename, before); expect(() => f.service.setPreferences({ keepCount: 4 })).toThrow('version_unsupported'); expect(fs.readFileSync(filename, 'utf8')).toBe(before)
  })
})
