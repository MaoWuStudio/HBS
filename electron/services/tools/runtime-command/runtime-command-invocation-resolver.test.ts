// SPDX-License-Identifier: MPL-2.0
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  normalizeHostManagedNativeAgentRunCommandInvocation,
  normalizeRuntimeCommandInvocation,
  RUNTIME_COMMAND_INVOCATION_SCHEMA_VERSION,
  type RuntimeCommandInvocation,
} from './runtime-command-invocation'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
  ToolFilesystemOperation,
} from '@shared/tools/toolExecutionContext'
import { resolveHbsCommandPathWithinContext } from './command-path-resolution'
import {
  materializeRuntimeCommandEnvironmentForSpawn,
  resolveRuntimeCommandInvocation,
  type RuntimeCommandInvocationResolverDependencies,
} from './runtime-command-invocation-resolver'
import { resolveBundledWindowsPowerShellCandidates } from './bundled-powershell'

const WORKSPACE_ROOT = '/workspace'
const EXECUTABLE_PATH = '/opt/hbs/bin/custom'
const ENVIRONMENT_HASH_KEY = Buffer.alloc(32, 7)
const WINDOWS_WORKSPACE_ROOT = String.raw`C:\workspace`
const WINDOWS_SYSTEM_ROOT = String.raw`C:\Windows`
const WINDOWS_SYSTEM32 = String.raw`C:\Windows\System32`
const WINDOWS_PWSH_PATH = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`
const WINDOWS_PWSH_DIRECTORY = String.raw`C:\Program Files\PowerShell\7`
const WINDOWS_POWERSHELL_PATH = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`
const WINDOWS_POWERSHELL_DIRECTORY = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0`
const WINDOWS_CMD_PATH = String.raw`C:\Windows\System32\cmd.exe`
const WINDOWS_CUSTOM_PATH = String.raw`C:\Users\alice\custom-tools\bin`
const WINDOWS_TEMP_ROOT = String.raw`C:\Users\alice\AppData\Local\Temp`
const WINDOWS_TMP_ROOT = String.raw`C:\Users\alice\AppData\Local\Tmp`

const toolExecutionContext: ToolExecutionContext = {
  contextId: 'runtime-command-resolver-test',
  actor: 'system',
  workspaceId: 'workspace-test',
  workspaceRoot: WORKSPACE_ROOT,
  runPosture: 'normal-task',
  persistence: 'runtime',
}

const windowsToolExecutionContext: ToolExecutionContext = {
  ...toolExecutionContext,
  contextId: 'runtime-command-resolver-windows-test',
  workspaceRoot: WINDOWS_WORKSPACE_ROOT,
}

function invocation(overrides: Partial<RuntimeCommandInvocation> = {}): RuntimeCommandInvocation {
  return {
    schemaVersion: RUNTIME_COMMAND_INVOCATION_SCHEMA_VERSION,
    shell: 'direct',
    argv: [EXECUTABLE_PATH, '--version'],
    requestedSandboxProfile: 'host-resolved',
    environmentRefs: [],
    ...overrides,
  }
}

function resolvedPath(absolutePath: string): ResolvedToolExecutionPath {
  const relativeToWorkspace = path.posix.relative(WORKSPACE_ROOT, absolutePath)
  const insideWorkspace = relativeToWorkspace === '' || (
    relativeToWorkspace !== '..'
    && !relativeToWorkspace.startsWith('../')
    && !path.posix.isAbsolute(relativeToWorkspace)
  )
  const scopeRoot = insideWorkspace ? WORKSPACE_ROOT : '/opt/hbs/bin'
  const scopeRelativePath = insideWorkspace ? relativeToWorkspace || '.' : 'custom'
  return {
    relativePath: scopeRelativePath,
    absolutePath,
    insideWorkspace,
    scopeRoot,
    scopeRelativePath,
    displayPath: insideWorkspace ? '.' : absolutePath,
  }
}

function resolverDependencies(): RuntimeCommandInvocationResolverDependencies {
  const directories = new Set([WORKSPACE_ROOT, '/opt/hbs/bin', '/usr/bin'])
  return {
    realpath: (value) => value,
    isRegularFile: (value) => value === EXECUTABLE_PATH,
    isDirectory: (value) => directories.has(value) || resolvedPath(value).insideWorkspace,
    readDirectoryNames: () => [],
    resolveCwd: (_context, requestedPath) => resolvedPath(requestedPath),
  }
}

function windowsResolverDependencies(
  executablePaths: readonly string[],
): RuntimeCommandInvocationResolverDependencies {
  const normalizedExecutables = new Set(executablePaths.map(normalizeWindowsTestPath))
  const normalizedDirectories = new Set([
    WINDOWS_WORKSPACE_ROOT,
    WINDOWS_SYSTEM32,
    WINDOWS_PWSH_DIRECTORY,
    WINDOWS_POWERSHELL_DIRECTORY,
    WINDOWS_CUSTOM_PATH,
    ...executablePaths.map((value) => path.win32.dirname(value)),
  ].map(normalizeWindowsTestPath))
  const resolveKnownPath = (value: string) => {
    const normalized = path.win32.normalize(value)
    const key = normalizeWindowsTestPath(normalized)
    return normalizedExecutables.has(key) || normalizedDirectories.has(key)
      ? normalized
      : undefined
  }
  const resolveWindowsPath = (absolutePath: string): ResolvedToolExecutionPath => {
    const normalized = path.win32.normalize(absolutePath)
    const insideWorkspace = normalizeWindowsTestPath(normalized) === normalizeWindowsTestPath(WINDOWS_WORKSPACE_ROOT)
    return {
      relativePath: insideWorkspace ? '.' : normalized,
      absolutePath: normalized,
      insideWorkspace,
      scopeRoot: insideWorkspace ? WINDOWS_WORKSPACE_ROOT : path.win32.dirname(normalized),
      scopeRelativePath: insideWorkspace ? '.' : path.win32.basename(normalized),
      displayPath: insideWorkspace ? '.' : normalized,
    }
  }
  return {
    realpath: resolveKnownPath,
    isRegularFile: (value) => normalizedExecutables.has(normalizeWindowsTestPath(value)),
    isDirectory: (value) => normalizedDirectories.has(normalizeWindowsTestPath(value)),
    readDirectoryNames: () => [],
    resolveCwd: (_context, requestedPath) => resolveWindowsPath(requestedPath),
  }
}

function normalizeWindowsTestPath(value: string): string {
  return path.win32.normalize(value).toLowerCase()
}

function resolveWindowsShell(
  shell: 'powershell' | 'cmd',
  executablePaths: readonly string[] = [
    WINDOWS_PWSH_PATH,
    WINDOWS_POWERSHELL_PATH,
    WINDOWS_CMD_PATH,
  ],
  loginShell = false,
  shellProgram?: string,
): ReturnType<typeof resolveRuntimeCommandInvocation> {
  return resolveRuntimeCommandInvocation({
    invocation: invocation({
      shell,
        shellProgram,
      commandText: shell === 'powershell'
        ? 'powershell -NoProfile -Command "$PSVersionTable.PSVersion"'
        : 'where powershell',
      argv: [],
      loginShell,
    }),
    toolExecutionContext: windowsToolExecutionContext,
    sourceEnvironment: {
      SystemRoot: WINDOWS_SYSTEM_ROOT,
      WINDIR: WINDOWS_SYSTEM_ROOT,
      ProgramFiles: String.raw`C:\Program Files`,
      ProgramW6432: String.raw`C:\Program Files`,
      USERPROFILE: String.raw`C:\Users\alice`,
      Path: [WINDOWS_CUSTOM_PATH, WINDOWS_PWSH_DIRECTORY].join(';'),
    },
    environmentHashKey: ENVIRONMENT_HASH_KEY,
    hostHomeDirectory: String.raw`C:\Users\alice`,
    hostExecutableCandidates: {
      pwsh: [WINDOWS_PWSH_PATH],
      powershell: [WINDOWS_POWERSHELL_PATH],
      cmd: [WINDOWS_CMD_PATH],
    },
    platform: 'win32',
    dependencies: windowsResolverDependencies(executablePaths),
  })
}

describe('runtime command invocation resolver', () => {
  it('does not apply a workspace filesystem gate to an explicit executable pathname', () => {
    const dependencies = resolverDependencies()
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ argv: [EXECUTABLE_PATH, '--version'] }),
      toolExecutionContext,
      sourceEnvironment: { PATH: '/opt/hbs/bin:/usr/bin' },
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      hostHomeDirectory: '/home/alice',
      platform: 'linux',
      dependencies,
    })

    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return
    expect(result.plan.executablePath).toBe(EXECUTABLE_PATH)
  })

  it('loads shell profiles only for Environment-authorized login execution', () => {
    const direct = resolveWindowsShell('powershell')
    const login = resolveWindowsShell('powershell', undefined, true)
    expect(direct.status === 'resolved' ? direct.plan.argv : []).toContain('-NoProfile')
    expect(login.status === 'resolved' ? login.plan.argv : []).not.toContain('-NoProfile')
  })

  it('keeps both Windows PowerShell families reachable when pwsh is the outer shell', () => {
    const result = resolveWindowsShell('powershell')

    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return

    expect(result.plan.executablePath).toBe(WINDOWS_PWSH_PATH)
    expect(result.plan.hostPath.directories).toEqual(expect.arrayContaining([
      WINDOWS_CUSTOM_PATH,
      WINDOWS_PWSH_DIRECTORY,
      WINDOWS_POWERSHELL_DIRECTORY,
      WINDOWS_SYSTEM32,
    ]))
  })

  it('preserves Host PATH directories independently from the outer shell family', () => {
    const result = resolveWindowsShell('cmd')

    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return

    expect(result.plan.executablePath).toBe(WINDOWS_CMD_PATH)
    expect(result.plan.hostPath.directories).toContain(WINDOWS_CUSTOM_PATH)
    expect(result.plan.hostPath.directories).toContain(WINDOWS_PWSH_DIRECTORY)
    expect(result.plan.hostPath.directories).not.toContain(WINDOWS_POWERSHELL_DIRECTORY)
  })

  it.each([undefined, 'PowerShell', 'pwsh'])('does not start legacy PowerShell implicitly for %s', program => {
    expect(resolveWindowsShell('powershell', [WINDOWS_POWERSHELL_PATH], false, program)).toMatchObject({
      status: 'rejected', reasonCode: 'runtime_command_invocation_shell_unavailable',
    })
    expect(resolveWindowsShell('powershell', undefined, false, program)).toMatchObject({
      status: 'resolved', plan: { executablePath: WINDOWS_PWSH_PATH },
    })
  })

  it.each(['powershell.exe', WINDOWS_POWERSHELL_PATH])('honors explicit Windows PowerShell compatibility via %s', program => {
    expect(resolveWindowsShell('powershell', undefined, false, program)).toMatchObject({
      status: 'resolved', plan: { executablePath: WINDOWS_POWERSHELL_PATH },
    })
    expect(resolveWindowsShell('powershell', [WINDOWS_PWSH_PATH], false, program)).toMatchObject({
      status: 'rejected', reasonCode: 'runtime_command_invocation_shell_unavailable',
    })
  })

  it('uses bundled pwsh by default ahead of system PATH pwsh, Store aliases, and legacy Windows PowerShell', () => {
    const bundledPwsh = resolveBundledWindowsPowerShellCandidates({ platform: 'win32' })[0]
    expect(bundledPwsh).toBeDefined()
    if (!bundledPwsh) return
    const storeAlias = String.raw`C:\Users\alice\AppData\Local\Microsoft\WindowsApps\pwsh.exe`
    const systemPwsh = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({
        shell: 'powershell',
        commandText: 'Write-Output ok',
        argv: [],
      }),
      toolExecutionContext: windowsToolExecutionContext,
      sourceEnvironment: {
        SystemRoot: WINDOWS_SYSTEM_ROOT,
        WINDIR: WINDOWS_SYSTEM_ROOT,
        ProgramFiles: String.raw`C:\Program Files`,
        ProgramW6432: String.raw`C:\Program Files`,
        USERPROFILE: String.raw`C:\Users\alice`,
        Path: String.raw`C:\Program Files\PowerShell\7;C:\Users\alice\AppData\Local\Microsoft\WindowsApps;C:\Windows\System32`,
      },
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      hostHomeDirectory: String.raw`C:\Users\alice`,
      platform: 'win32',
      dependencies: windowsResolverDependencies([
        systemPwsh,
        storeAlias,
        bundledPwsh,
        WINDOWS_POWERSHELL_PATH,
      ]),
    })

    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return
    expect(result.plan.executablePath).toBe(bundledPwsh)
    expect(result.plan.hostPath.directories).toContain(path.win32.dirname(bundledPwsh))
    expect(result.plan.executionSupportRoots.map(entry => entry.path)).toContain(
      path.win32.dirname(bundledPwsh),
    )
  })

  it.each([
    ['custom user PATH', String.raw`C:\Users\alice\tools\bin\hello.exe`],
    ['workspace PATH', String.raw`C:\workspace\bin\hello.exe`],
    ['Scoop PATH', String.raw`C:\Users\alice\scoop\shims\hello.exe`],
    [
      'WindowsApps PATH',
      String.raw`C:\Users\alice\AppData\Local\Microsoft\WindowsApps\hello.exe`,
    ],
  ])('resolves a generic executable from %s', (_label, executablePath) => {
    const executableDirectory = path.win32.dirname(executablePath)
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ argv: ['hello', '--version'] }),
      toolExecutionContext: windowsToolExecutionContext,
      sourceEnvironment: {
        SystemRoot: WINDOWS_SYSTEM_ROOT,
        WINDIR: WINDOWS_SYSTEM_ROOT,
        USERPROFILE: String.raw`C:\Users\alice`,
        Path: executableDirectory,
      },
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      hostHomeDirectory: String.raw`C:\Users\alice`,
      platform: 'win32',
      dependencies: windowsResolverDependencies([executablePath]),
    })

    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return
    expect(result.plan.executablePath.toLowerCase()).toBe(executablePath.toLowerCase())
    expect(result.plan.hostPath.directories).toContain(executableDirectory)
  })

  it('executes an arbitrary Host PATH batch alias without an HBS-only shim grammar gate', () => {
    const batchPath = String.raw`C:\Users\alice\tools\bin\hello.cmd`
    const executableDirectory = path.win32.dirname(batchPath)
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ argv: ['hello', '--version'] }),
      toolExecutionContext: windowsToolExecutionContext,
      sourceEnvironment: {
        SystemRoot: WINDOWS_SYSTEM_ROOT,
        WINDIR: WINDOWS_SYSTEM_ROOT,
        USERPROFILE: String.raw`C:\Users\alice`,
        Path: executableDirectory,
        PATHEXT: '.EXE;.CMD',
      },
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      hostHomeDirectory: String.raw`C:\Users\alice`,
      hostExecutableCandidates: { cmd: [WINDOWS_CMD_PATH] },
      platform: 'win32',
      dependencies: windowsResolverDependencies([batchPath, WINDOWS_CMD_PATH]),
    })

    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return
    expect(result.plan.executablePath).toBe(WINDOWS_CMD_PATH)
    expect(result.plan.targetExecutablePath.toLowerCase()).toBe(batchPath.toLowerCase())
    expect(result.plan.argv).toEqual([
      '/d',
      '/v:off',
      '/s',
      '/c',
      `""${result.plan.targetExecutablePath}" "--version""`,
    ])
  })

  it('uses the Host PATHEXT order for custom executable suffix discovery', () => {
    const executablePath = String.raw`C:\Users\alice\tools\bin\hello.HBS`
    const executableDirectory = path.win32.dirname(executablePath)
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ argv: ['hello', '--version'] }),
      toolExecutionContext: windowsToolExecutionContext,
      sourceEnvironment: {
        SystemRoot: WINDOWS_SYSTEM_ROOT,
        WINDIR: WINDOWS_SYSTEM_ROOT,
        USERPROFILE: String.raw`C:\Users\alice`,
        Path: executableDirectory,
        PATHEXT: '.HBS;.EXE;.CMD',
      },
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      hostHomeDirectory: String.raw`C:\Users\alice`,
      platform: 'win32',
      dependencies: windowsResolverDependencies([executablePath]),
    })

    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return
    expect(result.plan.executablePath).toBe(executablePath)
    expect(result.plan.hostPath.pathext).toBe('.HBS;.EXE;.CMD')
  })

  it('materializes workspace-write TEMP/TMP from the Host-bound target baseline', () => {
    const sourceEnvironment = {
      SystemRoot: WINDOWS_SYSTEM_ROOT,
      WINDIR: WINDOWS_SYSTEM_ROOT,
      TEMP: WINDOWS_TEMP_ROOT,
      TMP: WINDOWS_TMP_ROOT,
    }
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({
        shell: 'cmd',
        commandText: 'echo temp',
        argv: [],
        requestedSandboxProfile: 'workspace-write',
      }),
      toolExecutionContext: windowsToolExecutionContext,
      sourceEnvironment,
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      hostHomeDirectory: String.raw`C:\Users\alice`,
      hostExecutableCandidates: { cmd: [WINDOWS_CMD_PATH] },
      platform: 'win32',
      dependencies: windowsResolverDependencies([WINDOWS_CMD_PATH]),
    })
    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return

    expect(result.plan.environment.baseline.entryKeys).toEqual([
      'CI',
      'FORCE_COLOR',
      'NO_COLOR',
      'TEMP',
      'TMP',
    ])
    const materialized = materializeRuntimeCommandEnvironmentForSpawn({
      plan: result.plan,
      sourceEnvironment,
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      platform: 'win32',
    })
    expect(materialized).toMatchObject({
      status: 'materialized',
      baselineEnvironment: {
        TEMP: WINDOWS_TEMP_ROOT,
        TMP: WINDOWS_TMP_ROOT,
      },
    })
  })

  it('binds and materializes the complete Host-issued Codex target environment', () => {
    const sourceEnvironment = {
      SystemRoot: WINDOWS_SYSTEM_ROOT,
      WINDIR: WINDOWS_SYSTEM_ROOT,
      Path: WINDOWS_SYSTEM32,
    }
    const targetEnvironment = {
      Path: String.raw`C:\SDK\bin;C:\Windows\System32`,
      PATHEXT: '.EXE;.CMD',
      SDK_ROOT: String.raw`C:\SDK`,
      OPENAI_API_KEY: 'host-bound-secret',
    }
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({
        shell: 'cmd',
        commandText: 'sdk-tool --version',
        argv: [],
      }),
      toolExecutionContext: windowsToolExecutionContext,
      sourceEnvironment,
      targetEnvironment,
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      hostHomeDirectory: String.raw`C:\Users\alice`,
      hostExecutableCandidates: { cmd: [WINDOWS_CMD_PATH] },
      platform: 'win32',
      dependencies: windowsResolverDependencies([WINDOWS_CMD_PATH]),
    })
    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return

    expect(result.plan.environment.baseline).toMatchObject({
      kind: 'shell-environment-policy',
      entryKeys: ['OPENAI_API_KEY', 'Path', 'PATHEXT', 'SDK_ROOT'],
    })
    expect(JSON.stringify(result.plan)).not.toContain('host-bound-secret')
    const materialized = materializeRuntimeCommandEnvironmentForSpawn({
      plan: result.plan,
      sourceEnvironment: { ...sourceEnvironment, SDK_ROOT: 'changed-after-resolution' },
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      platform: 'win32',
    })
    expect(materialized).toMatchObject({
      status: 'materialized',
      baselineEnvironment: targetEnvironment,
    })
  })

  it('builds an immutable value-free plan from an explicitly authorized executable', () => {
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ environmentRefs: ['TERM'] }),
      toolExecutionContext,
      sourceEnvironment: { TERM: 'xterm-256color' },
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      hostHomeDirectory: '/home/hbs',
      platform: 'linux',
      dependencies: resolverDependencies(),
    })

    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return

    expect(result.plan).toMatchObject({
      schemaVersion: 1,
      shell: 'direct',
      effectiveSandboxProfile: 'read-only',
      cwd: {
        absolutePath: WORKSPACE_ROOT,
        access: 'read',
        location: 'workspace',
      },
      executablePath: EXECUTABLE_PATH,
      targetExecutablePath: EXECUTABLE_PATH,
      argv: ['--version'],
      hostPath: {
        policy: 'host_path_v1',
        toolFamily: 'generic',
        key: 'PATH',
        directories: ['/usr/bin'],
      },
      environment: {
        requestedRefs: ['TERM'],
        presentRefs: ['TERM'],
        missingRefs: [],
        redactedValues: { TERM: '[REDACTED]' },
      },
    })
    expect(JSON.stringify(result.plan)).not.toContain('xterm-256color')
    expect(Object.isFrozen(result.plan)).toBe(true)
    expect(Object.isFrozen(result.plan.argv)).toBe(true)
  })

  it('fails before filesystem resolution for forbidden environment delegation', () => {
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ environmentRefs: ['PATH'] }),
      toolExecutionContext,
      platform: 'linux',
    })

    expect(result).toMatchObject({
      status: 'rejected',
      reasonCode: 'runtime_command_invocation_environment_ref_injection_rejected',
    })
  })

  it('rejects a write cwd under a read-only Sandbox profile', () => {
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ requestedSandboxProfile: 'read-only' }),
      toolExecutionContext,
      cwdAccess: 'write',
      platform: 'linux',
    })

    expect(result).toMatchObject({
      status: 'rejected',
      reasonCode: 'runtime_command_invocation_cwd_boundary_rejected',
    })
  })

  it.each([
    { requested: undefined, expected: WORKSPACE_ROOT },
    { requested: '', expected: WORKSPACE_ROOT },
    { requested: '.', expected: WORKSPACE_ROOT },
    { requested: '..cache', expected: '/workspace/..cache' },
    { requested: ' spaced ', expected: '/workspace/ spaced ' },
    { requested: '~/project', expected: '/workspace/~/project' },
  ])('resolves Provider cwd $requested without trimming or home expansion', ({ requested, expected }) => {
    const seen: string[] = []
    const dependencies = resolverDependencies()
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ ...(requested === undefined ? {} : { cwd: requested }) }),
      toolExecutionContext,
      platform: 'linux',
      dependencies: {
        ...dependencies,
        resolveCwd: (_context, requestedPath) => {
          seen.push(requestedPath)
          return resolvedPath(requestedPath)
        },
      },
    })

    expect(result.status).toBe('resolved')
    expect(seen).toEqual([expected])
  })

  it('resolves a relative cwd outside the workspace and leaves access to the sandbox profile', () => {
    const dependencies = resolverDependencies()
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ cwd: '../outside' }),
      toolExecutionContext,
      platform: 'linux',
      dependencies: {
        ...dependencies,
        isDirectory: (value) => value === '/outside' || dependencies.isDirectory(value),
      },
    })

    expect(result).toMatchObject({ status: 'resolved', plan: { cwd: { absolutePath: '/outside' } } })
  })

  it('accepts a lexically internal cwd that canonically resolves outside', () => {
    const dependencies = resolverDependencies()
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ cwd: 'linked-outside' }),
      toolExecutionContext,
      platform: 'linux',
      dependencies: {
        ...dependencies,
        resolveCwd: () => ({
          ...resolvedPath('/outside'),
          absolutePath: '/outside',
        }),
        isDirectory: (value) => value === '/outside' || dependencies.isDirectory(value),
      },
    })

    expect(result).toMatchObject({
      status: 'resolved',
      plan: { cwd: { absolutePath: '/outside', insideWorkspace: false } },
    })
  })

  it('preserves an explicitly absolute external cwd', () => {
    const dependencies = resolverDependencies()
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ cwd: '/external' }),
      toolExecutionContext,
      platform: 'linux',
      dependencies: {
        ...dependencies,
        isDirectory: (value) => value === '/external' || dependencies.isDirectory(value),
        resolveCwd: (_context, requestedPath) => ({
          ...resolvedPath(requestedPath),
          absolutePath: requestedPath,
        }),
      },
    })

    expect(result).toMatchObject({
      status: 'resolved',
      plan: {
        cwd: {
          absolutePath: '/external',
          insideWorkspace: false,
          location: 'external',
        },
      },
    })
  })

  it('binds credential-free proxies in the full-access Host baseline', () => {
    const sourceEnvironment = { SystemRoot: WINDOWS_SYSTEM_ROOT, SystemDrive: 'C:', http_proxy: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://user:password@local:443', all_proxy: 'socks5://127.0.0.1:7890', NO_PROXY: 'localhost' }
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ shell: 'cmd', commandText: 'echo ok', argv: [], requestedSandboxProfile: 'full-access' }),
      toolExecutionContext: windowsToolExecutionContext, sourceEnvironment, platform: 'win32',
      environmentHashKey: ENVIRONMENT_HASH_KEY, hostHomeDirectory: 'C:/Users/alice', hostExecutableCandidates: { cmd: [WINDOWS_CMD_PATH] },
      dependencies: windowsResolverDependencies([WINDOWS_CMD_PATH]),
    })
    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') throw new Error(result.reasonCode)
    const prepared = materializeRuntimeCommandEnvironmentForSpawn({ plan: result.plan, sourceEnvironment,
      platform: 'win32', environmentHashKey: ENVIRONMENT_HASH_KEY })
    expect(prepared).toMatchObject({ status: 'materialized', baselineEnvironment: {
      HTTP_PROXY: sourceEnvironment.http_proxy, ALL_PROXY: sourceEnvironment.all_proxy, NO_PROXY: 'localhost' } })
    expect(JSON.stringify(prepared)).not.toContain('user:password')
    expect(result.plan.environment.baseline.entryKeys).not.toContain('HTTPS_PROXY')
  })

  it('requires a new plan when a Host-bound environment ref changes', () => {
    const result = resolveRuntimeCommandInvocation({
      invocation: invocation({ environmentRefs: ['TERM'] }),
      toolExecutionContext,
      sourceEnvironment: { TERM: 'xterm-256color' },
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      hostHomeDirectory: '/home/hbs',
      platform: 'linux',
      dependencies: resolverDependencies(),
    })
    expect(result.status).toBe('resolved')
    if (result.status !== 'resolved') return

    const materialized = materializeRuntimeCommandEnvironmentForSpawn({
      plan: result.plan,
      sourceEnvironment: { TERM: 'dumb' },
      environmentHashKey: ENVIRONMENT_HASH_KEY,
      platform: 'linux',
    })

    expect(materialized).toMatchObject({
      status: 'rejected',
      reasonCode: 'runtime_command_invocation_environment_changed',
    })
  })
})

describe('runtime command invocation normalization', () => {
  it('accepts long commands, argv, and cwd without Host-only caps, and retains known-shell paths', () => {
    expect(normalizeRuntimeCommandInvocation({ command: `Write-Output '${'x'.repeat(30_001)}'`, shell: 'powershell' }).status).toBe('normalized')
    expect(normalizeRuntimeCommandInvocation({
      argv: ['tool.exe', ...Array.from({ length: 300 }, (_, index) => `arg-${index}`)],
      shell: 'direct', cwd: `C:\\${'d'.repeat(5_000)}`,
    }).status).toBe('normalized')

    expect(normalizeHostManagedNativeAgentRunCommandInvocation({ command: 'echo custom', shell: 'C:\\portable\\bash.exe' })).toMatchObject({
      status: 'normalized', invocation: { shell: 'git-bash', shellProgram: 'C:\\portable\\bash.exe', commandText: 'echo custom' },
    })
    expect(normalizeHostManagedNativeAgentRunCommandInvocation({ command: 'echo fallback', shell: 'unknown-shell.exe' })).toMatchObject({
      status: 'normalized',
      invocation: { ...(process.platform === 'win32' ? { shell: 'cmd' } : { shell: 'git-bash', shellProgram: '/bin/bash' }), commandText: 'echo fallback' },
    })
  })

  it.each([
    [String.raw`C:\Tools\PowerShell.EXE`, 'powershell'],
    [String.raw`C:\Tools\PWSH.EXE`, 'powershell'],
    [String.raw`C:\Tools\CMD.EXE`, 'cmd'],
    [String.raw`C:\Tools\BASH.EXE`, 'git-bash'],
  ] as const)('classifies a mixed-case Windows shell basename %s', (shellProgram, shell) => {
    expect(normalizeHostManagedNativeAgentRunCommandInvocation({ command: 'echo stable', shell: shellProgram })).toMatchObject({
      status: 'normalized', invocation: { shell, shellProgram },
    })
  })
})

describe('Codex command path resolution', () => {
  const createdRoots: string[] = []
  function temporaryRoot(label: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `hbs-codex-path-${label}-`))
    createdRoots.push(root)
    return root
  }
  function pathContext(workspaceRoot: string): ToolExecutionContext {
    return { contextId: 'codex-command-path-test', sessionId: 'session-1', actor: 'main-agent', workspaceRoot, runPosture: 'normal-task', persistence: 'runtime' }
  }

  afterEach(() => {
    for (const root of createdRoots.splice(0).reverse()) fs.rmSync(root, { recursive: true, force: true })
  })

  it.each(['read', 'execute'] as const)('canonicalizes an existing workspace path for %s without granting access', (operation) => {
    const workspaceRoot = temporaryRoot('workspace')
    const binDirectory = path.join(workspaceRoot, 'bin')
    const targetPath = path.join(binDirectory, 'tool.exe')
    fs.mkdirSync(binDirectory)
    fs.writeFileSync(targetPath, 'test')

    const resolution = resolveHbsCommandPathWithinContext(pathContext(workspaceRoot), path.join('bin', 'tool.exe'), operation)
    const canonicalWorkspace = fs.realpathSync.native(workspaceRoot)
    const canonicalTarget = fs.realpathSync.native(targetPath)
    expect(resolution).toEqual({
      relativePath: path.relative(canonicalWorkspace, canonicalTarget),
      absolutePath: canonicalTarget,
      insideWorkspace: true,
      scopeRoot: canonicalWorkspace,
      scopeRelativePath: path.relative(canonicalWorkspace, canonicalTarget),
      displayPath: path.relative(canonicalWorkspace, canonicalTarget),
    })
    expect(Object.isFrozen(resolution)).toBe(true)
    expect(resolution).not.toHaveProperty('allowed')
    expect(resolution).not.toHaveProperty('authorized')
  })

  it('reports symlink escapes, relative parents, and external paths as facts without authorizing them', () => {
    const parentRoot = temporaryRoot('external-parent')
    const workspaceRoot = path.join(parentRoot, 'workspace')
    const externalRoot = path.join(parentRoot, 'outside')
    const externalTarget = path.join(externalRoot, 'tool.exe')
    const linkedDirectory = path.join(workspaceRoot, 'linked-external')
    fs.mkdirSync(workspaceRoot)
    fs.mkdirSync(externalRoot)
    fs.writeFileSync(externalTarget, 'outside')
    fs.symlinkSync(externalRoot, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir')

    const canonicalTarget = fs.realpathSync.native(externalTarget)
    const expectedScopeRoot = path.parse(canonicalTarget).root
    for (const [requested, operation] of [
      [path.join('linked-external', 'tool.exe'), 'read'],
      [externalTarget, 'execute'],
    ] as const) {
      const resolution = resolveHbsCommandPathWithinContext(pathContext(workspaceRoot), requested, operation)
      expect(resolution).toEqual({
        relativePath: canonicalTarget,
        absolutePath: canonicalTarget,
        insideWorkspace: false,
        scopeRoot: expectedScopeRoot,
        scopeRelativePath: path.relative(expectedScopeRoot, canonicalTarget),
        displayPath: canonicalTarget,
      })
      expect(Object.keys(resolution).sort()).toEqual(['absolutePath', 'displayPath', 'insideWorkspace', 'relativePath', 'scopeRelativePath', 'scopeRoot'])
    }
    expect(resolveHbsCommandPathWithinContext(pathContext(workspaceRoot), path.join('..', 'outside'), 'read')).toMatchObject({
      absolutePath: fs.realpathSync.native(externalRoot), insideWorkspace: false,
    })
  })

  it('rejects non-read/execute operations, invalid workspace coordinates, NUL paths, and missing targets', () => {
    const workspaceRoot = temporaryRoot('invalid')
    for (const operation of ['write', 'manage', 'approve' as ToolFilesystemOperation] as const) {
      expect(() => resolveHbsCommandPathWithinContext(pathContext(workspaceRoot), '.', operation)).toThrow('hbs_command_path_operation_invalid')
    }
    expect(() => resolveHbsCommandPathWithinContext({ ...pathContext(workspaceRoot), workspaceRoot: 'relative-workspace' }, '.', 'read')).toThrow('hbs_command_workspace_invalid')
    expect(() => resolveHbsCommandPathWithinContext(pathContext(workspaceRoot), 'bad\0path', 'read')).toThrow('hbs_command_path_invalid')
    expect(() => resolveHbsCommandPathWithinContext(pathContext(workspaceRoot), 'missing.exe', 'execute')).toThrow()
  })
})

describe('PowerShell encoding in the actual resolved Host spawn plan', () => {
  const marker = '青禾-放大排版-😀-𠮷.txt'
  const installedPwsh = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell/7/pwsh.exe')
  const pwshCandidate = fs.existsSync(installedPwsh)
    ? installedPwsh
    : (resolveBundledWindowsPowerShellCandidates().find((candidate) => fs.existsSync(candidate)) ?? installedPwsh)
  const shells = [
    path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    pwshCandidate,
  ]
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  // PowerShell does not await a GUI-subsystem Electron executable outside a pipeline.
  // Resolve a console Node executable even when invoked directly without npm_node_execpath.
  const consoleNodePath = (() => {
    if (process.env.npm_node_execpath && fs.existsSync(process.env.npm_node_execpath)) {
      return process.env.npm_node_execpath
    }
    if (process.platform === 'win32') {
      const located = spawnSync('where.exe', ['node.exe'], { encoding: 'utf8', windowsHide: true })
      const first = located.stdout?.split(/\r?\n/u).map((line) => line.trim()).find((line) => line && fs.existsSync(line))
      if (first) return first
    }
    return process.execPath
  })()
  const native = (code: string) => `& ${quote(consoleNodePath)} -e ${quote(code)}`

  for (const shell of shells) describe.runIf(process.platform === 'win32' && fs.existsSync(shell))(path.basename(shell), () => {
    const run = (script: string, input = '', planned = true) => {
      const root = path.resolve('.tmp/test-artifacts/grok-tool-fixes-20261017/encoding')
      fs.mkdirSync(root, { recursive: true })
      const resolution = resolveRuntimeCommandInvocation({
        invocation: { schemaVersion: RUNTIME_COMMAND_INVOCATION_SCHEMA_VERSION, shell: 'powershell', shellProgram: shell, commandText: script, argv: [], loginShell: false, requestedSandboxProfile: 'host-resolved', environmentRefs: [], cwd: root },
        toolExecutionContext: { contextId: 'encoding-plan', actor: 'system', workspaceId: 'encoding', workspaceRoot: root, runPosture: 'normal-task', persistence: 'runtime' },
        sourceEnvironment: process.env,
        dependencies: { resolveCwd: () => ({ absolutePath: root, relativePath: '.', insideWorkspace: true, scopeRoot: root, scopeRelativePath: '.', displayPath: '.' }) },
      })
      if (resolution.status !== 'resolved') throw new Error(resolution.reasonCode)
      expect(resolution.plan.executablePath.toLowerCase()).toBe(fs.realpathSync.native(shell).toLowerCase())
      const argv = planned ? [...resolution.plan.argv] : ['-NoProfile', '-Command', script]
      return new Promise<{ output: string; error: string; code: number | null }>((resolve, reject) => {
        const child = spawn(resolution.plan.executablePath, argv, {
          cwd: resolution.plan.cwd.absolutePath,
          windowsHide: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
          stdio: 'pipe',
        })
        const stdout: Buffer[] = [], stderr: Buffer[] = []
        child.stdout.on('data', (value) => stdout.push(value))
        child.stderr.on('data', (value) => stderr.push(value))
        child.once('error', reject)
        child.once('close', (code) => resolve({ output: Buffer.concat(stdout).toString('utf8').trim(), error: Buffer.concat(stderr).toString('utf8').trim(), code }))
        child.stdin.end(input, 'utf8')
      })
    }

    it('round-trips Chinese and non-BMP native pipeline bytes with script headers, quotes and trailing comments', async () => {
      const script = `using namespace System.Text\nparam([string]$Text = ${quote(marker)})\n$Text | ${native("const chunks=[];process.stdin.on('data',b=>chunks.push(b));process.stdin.on('end',()=>console.log(Buffer.concat(chunks).toString('hex')))")}\n# keep this trailing comment`
      const result = await run(script)
      expect(result.error).toBe('')
      expect(result.code).toBe(0)
      expect(Buffer.from(result.output, 'hex').toString('utf8').trim()).toBe(marker)
      if (path.basename(shell).toLowerCase() === 'powershell.exe') {
        const control = await run(script, '', false)
        expect(Buffer.from(control.output, 'hex').toString('utf8').trim()).not.toBe(marker)
      }
    })

    it('round-trips interactive stdin and keeps explicit exit codes', async () => {
      const result = await run('[Console]::WriteLine([Console]::ReadLine()); exit 37', `${marker}\n`)
      expect(result.error).toBe('')
      expect(result.output).toBe(marker)
      expect(result.code).toBe(37)
    })

    it.each([0, 23])('preserves the native final-command success/failure meaning (%i)', async (code) => {
      const result = await run(native(`process.exit(${code})`))
      const control = await run(native(`process.exit(${code})`), '', false)
      expect(control.code, JSON.stringify(control)).toBe(code === 0 ? 0 : 1)
      expect(result.code).toBe(code === 0 ? 0 : 1)
      expect(result.error).toBe('')
    })

    it.each([
      `return ${native('process.exit(23)')}`,
      `${native('process.exit(23)')}; Write-Output 'recovered'`,
      "Write-Error 'expected-error'",
      "throw 'expected-error'",
      `begin { ${native('process.exit(23)')} } end { Write-Output 'recovered' }`,
      `begin { return ${native('process.exit(23)')} } end { Write-Output 'after begin' }`,
      "begin { 'begin' } process { 'process' } end { 'end' }",
      `begin { 'begin' } process { ${native('process.exit(23)')} }`,
      `begin { 'begin' } process { ${native('process.exit(23)')} } end { }`,
      `begin { 'begin' } process { 'process' } end { ${native('process.exit(23)')} }`,
      "trap { 'handled'; continue }; throw 'expected-error'; 'after'",
      'function {',
    ])('preserves early return, recovery and PowerShell failure semantics (%s)', async (script) => {
      const [result, control] = await Promise.all([run(script), run(script, '', false)])
      expect(result.code).toBe(control.code)
      expect(result.output).toBe(control.output)
      expect(Boolean(result.error)).toBe(Boolean(control.error))
    })
  })
})
