// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from '@shared/commands/runtimeCommandLimits'
import { normalizeExecCommandInput } from '@shared/commands/unifiedExecToolContract'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { detectHostEnvironment } from '../../host/platform-environment'
import { compileCommandSandboxPolicy, resolveCommandSandboxPolicy } from '../../sandbox/command-sandbox-policy'
import {
  ensureBundledWindowsPowerShellOnProcessPath,
  isWindowsAppsStorePowerShellPath,
  resolveBundledWindowsPowerShellCandidates,
} from './bundled-powershell'
import { bindCommandBackend } from './command-backend'
import { selectCommandPlatform } from './command-platform'
import { prepareHbsCommandTargetEnvironment } from './command-target-environment'
import { buildCommandExecutionDiagnosticReadback } from './diagnostics/command-execution-diagnostic-readback'
import {
  buildCommandExecutionDiagnosticSnapshot,
  buildCommandExecutionDiagnosticSnapshotForCapabilityResult,
} from './diagnostics/command-execution-diagnostic-snapshot'
import { linuxCommandSandboxBackend } from './linux-command-sandbox'
import {
  isRuntimeCommandAuthorizationDeadlineCurrent,
  readRuntimeCommandSystemUptimeMs,
} from './runtime-command-authorization-deadline'
import {
  buildRuntimeCommandBrokerEnvironment,
  buildRuntimeCommandBrokerWorkerEnvironment,
  RUNTIME_COMMAND_FULL_ACCESS_SANITIZED_BASELINE_KEYS,
} from './runtime-command-broker-environment'
import {
  SHELL_COMMAND_DEFAULT_AUTO_BACKGROUND_AFTER_MS,
  SHELL_COMMAND_DEFAULT_BACKGROUND_LEASE_MS,
  SHELL_COMMAND_DEFAULT_HARD_SAFETY_TIMEOUT_MS,
  createDefaultHostShellCommandLifecycleSettingsReader,
  installHostShellCommandLifecycleSettingsReader,
  resolveShellCommandLifecycleBinding,
  type HostShellCommandLifecycleSettingsReader,
} from './shell-command-lifecycle-policy'
import * as longPaths from './windows-git-long-paths'
import { resolveHbsWindowsOfflineProxySettings } from './windows-offline-proxy-settings'

vi.mock('./linux-command-sandbox', () => ({ linuxCommandSandboxBackend: vi.fn() }))
vi.mock('./windows-git-long-paths', { spy: true })

describe('command backend platform selection', () => {
  beforeEach(() => {
    vi.mocked(linuxCommandSandboxBackend).mockReset()
  })

  function bind(platform: NodeJS.Platform) {
    return bindCommandBackend(selectCommandPlatform(detectHostEnvironment('desktop', platform, 'x64', {})))
  }

  it('preserves Windows isolation choices per turn without probing a Linux installation', () => {
    const backend = bind('win32')!
    expect(backend.tty).toBe('conpty')
    expect(backend.restricted({ sandboxImplementation: 'unelevated' })).toMatchObject({
      available: true, networkEnforcement: 'environment_restricted', filesystemEnforcement: 'enforced',
    })
    expect(backend.restricted({ sandboxImplementation: 'elevated' })).toMatchObject({
      available: true, networkEnforcement: 'enforced', filesystemEnforcement: 'enforced',
    })
    expect(linuxCommandSandboxBackend).not.toHaveBeenCalled()
  })

  it('rechecks Linux availability and rejects restricted execution when isolation is unavailable', () => {
    const mac = bind('darwin')!
    const state = { sandboxImplementation: 'unelevated' } as const
    const unavailable = mac.restricted(state)
    expect(unavailable.available).toBe(false)
    const linux = bind('linux')!
    expect(linux.tty).toBe('posix-pty')
    expect(linux.recordSetupFailure).toBeUndefined()
    vi.mocked(linuxCommandSandboxBackend).mockReturnValueOnce(unavailable).mockReturnValueOnce({
      available: true, kind: 'linux-bubblewrap', filesystemEnforcement: 'enforced',
      networkEnforcement: 'enforced', processTreeEnforcement: 'enforced',
      supportedModes: ['read-only', 'workspace-write'], unavailableReasons: [],
    })
    expect(linuxCommandSandboxBackend).not.toHaveBeenCalled()
    const compiled = compileCommandSandboxPolicy({ mode: 'read-only', workspaceRoots: [process.cwd()] })
    if (compiled.status !== 'compiled') throw new Error(compiled.reasonCode)
    for (const backend of [unavailable, linux.restricted(state)]) {
      expect(resolveCommandSandboxPolicy({ policy: compiled.policy, backend })).toMatchObject({
        status: 'unavailable', reasonCode: 'sandbox_backend_unavailable', canFallbackToUnsandboxed: false,
      })
    }
    expect(linux.restricted(state)).toMatchObject({ available: true, kind: 'linux-bubblewrap' })
    expect(linuxCommandSandboxBackend).toHaveBeenCalledTimes(2)
    expect(bind('freebsd')).toBeUndefined()
  })
})

describe('bundled PowerShell, offline proxy settings, authorization deadline, and diagnostics', () => {
  const requireModule = createRequire(import.meta.url)
  const prepareScript = requireModule(
    path.resolve('scripts/build/prepare-bundled-powershell.cjs'),
  ) as {
    normalizeSafeArchiveRelativePath: (raw: string) => string
    createBundledPowerShellPaths: (arch: string, root?: string) => {
      arch: string
      version: string
      archiveSpec: { fileName: string; sha256: string }
      destinationDirectory: string
    }
  }

  it('resolves bundled PowerShell candidates, distinguishes Store aliases, and rejects unsafe archive paths', async () => {
    expect(resolveBundledWindowsPowerShellCandidates({ platform: 'linux', arch: 'x64', isPackaged: true, resourcesPath: '/opt/hbs/resources' })).toEqual([])
    expect(resolveBundledWindowsPowerShellCandidates({ platform: 'win32', arch: 'x64', isPackaged: true, resourcesPath: 'D:\\鸿宝书\\resources' })).toEqual(['D:\\鸿宝书\\resources\\powershell\\win32-x64\\pwsh.exe'])
    expect(resolveBundledWindowsPowerShellCandidates({ platform: 'win32', arch: 'arm64', isPackaged: true, resourcesPath: 'C:\\Program Files\\HongBaoShu\\resources' })).toEqual(['C:\\Program Files\\HongBaoShu\\resources\\powershell\\win32-arm64\\pwsh.exe'])
    expect(resolveBundledWindowsPowerShellCandidates({
      platform: 'win32', arch: 'x64', isPackaged: false, moduleDir: 'F:\\SampleProject\\electron\\services\\tools\\runtime-command', envOverridePath: '',
    })).toContain('F:\\SampleProject\\build\\powershell\\win32-x64\\pwsh.exe')

    expect(isWindowsAppsStorePowerShellPath('C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe')).toBe(true)
    expect(isWindowsAppsStorePowerShellPath('C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.0.0_x64__8wekyb3d8bbwe\\pwsh.exe')).toBe(true)
    expect(isWindowsAppsStorePowerShellPath('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe(false)
    expect(isWindowsAppsStorePowerShellPath('D:\\鸿宝书\\resources\\powershell\\win32-x64\\pwsh.exe')).toBe(false)

    expect(prepareScript.normalizeSafeArchiveRelativePath('Modules/Microsoft.PowerShell.Utility/module.psd1')).toBe(path.join('Modules', 'Microsoft.PowerShell.Utility', 'module.psd1'))
    expect(() => prepareScript.normalizeSafeArchiveRelativePath('../evil.dll')).toThrow(/Unsafe/)
    expect(() => prepareScript.normalizeSafeArchiveRelativePath('C:\\Windows\\evil.dll')).toThrow(/Unsafe/)
    expect(() => prepareScript.normalizeSafeArchiveRelativePath('/etc/passwd')).toThrow(/Unsafe/)
    for (const arch of ['x64', 'arm64'] as const) {
      const paths = prepareScript.createBundledPowerShellPaths(arch)
      expect(paths.version).toBe('7.7.1')
      expect(paths.archiveSpec.fileName).toBe(`PowerShell-${paths.version}-win-${arch}.zip`)
      expect(paths.archiveSpec.sha256).toMatch(/^[a-f0-9]{64}$/u)
    }

    if (process.platform === 'win32') {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-bundled-pwsh-'))
      try {
        const bundledDir = path.join(root, 'resources', 'powershell', 'win32-x64')
        const userPwshDir = path.join(root, 'user-pwsh')
        const storeAliasDir = path.join(root, 'Microsoft', 'WindowsApps')
        await Promise.all([
          fs.mkdir(bundledDir, { recursive: true }),
          fs.mkdir(userPwshDir, { recursive: true }),
          fs.mkdir(storeAliasDir, { recursive: true }),
        ])
        const bundledExe = path.join(bundledDir, 'pwsh.exe')
        await Promise.all([
          fs.writeFile(bundledExe, 'MZ'),
          fs.writeFile(path.join(userPwshDir, 'pwsh.exe'), 'MZ'),
          fs.writeFile(path.join(storeAliasDir, 'pwsh.exe'), 'MZ'),
        ])

        const emptyEnv: NodeJS.ProcessEnv = { Path: `C:\\Windows\\System32;${storeAliasDir}` }
        const resolved = await ensureBundledWindowsPowerShellOnProcessPath(emptyEnv, {
          platform: 'win32', arch: 'x64', isPackaged: true, resourcesPath: path.join(root, 'resources'),
        })
        expect(resolved).toBe(path.win32.normalize(bundledExe))
        expect(emptyEnv.Path).toBe(`${path.win32.normalize(bundledDir)};C:\\Windows\\System32;${storeAliasDir}`)
        expect(emptyEnv.POWERSHELL_TELEMETRY_OPTOUT).toBe('1')
        expect(emptyEnv.POWERSHELL_UPDATECHECK).toBe('Off')

        const existingEnv: NodeJS.ProcessEnv = { Path: `${userPwshDir};${path.win32.normalize(bundledDir)}` }
        const promoted = await ensureBundledWindowsPowerShellOnProcessPath(existingEnv, {
          platform: 'win32', arch: 'x64', isPackaged: true, resourcesPath: path.join(root, 'resources'),
        })
        expect(promoted).toBe(path.win32.normalize(bundledExe))
        expect(existingEnv.Path).toBe(`${path.win32.normalize(bundledDir)};${userPwshDir}`)
      } finally {
        await fs.rm(root, { recursive: true, force: true })
      }
    }
  })

  it('extracts sorted loopback offline proxy ports and ignores online or non-loopback entries', () => {
    expect(resolveHbsWindowsOfflineProxySettings({
      usesOfflineIdentity: true,
      environment: {
        HTTP_PROXY: 'http://localhost:8080',
        https_proxy: 'https://user:pass@127.0.0.1:8080/path',
        ALL_PROXY: 'socks5h://[::1]:1081',
        WS_PROXY: 'http://example.com:9000',
        CODEX_WINDOWS_SANDBOX_PROXY_PORTS: '43129, 43128,0,bad,65536',
        CODEX_NETWORK_ALLOW_LOCAL_BINDING: '1',
      },
    })).toEqual({ proxyPorts: [1081, 8080, 43128, 43129], allowLocalBinding: true })

    expect(resolveHbsWindowsOfflineProxySettings({
      usesOfflineIdentity: false,
      environment: { HTTP_PROXY: 'http://127.0.0.1:8080', CODEX_WINDOWS_SANDBOX_PROXY_PORTS: '43128', CODEX_NETWORK_ALLOW_LOCAL_BINDING: '1' },
    })).toEqual({ proxyPorts: [], allowLocalBinding: false })

    expect(resolveHbsWindowsOfflineProxySettings({
      usesOfflineIdentity: true,
      environment: {
        HTTP_PROXY: 'localhost:8080', HTTPS_PROXY: 'http://127.0.0.2:8081',
        ALL_PROXY: 'http://[0:0:0:0:0:0:0:1]:8082', WS_PROXY: 'http://127.0.0.1:0',
        WSS_PROXY: 'http://127.0.0.1:65536', codex_network_allow_local_binding: '1',
      },
    })).toEqual({ proxyPorts: [], allowLocalBinding: false })
  })

  it('requires both Host clocks before frozen authorization deadlines and fails closed on invalid values', () => {
    expect(isRuntimeCommandAuthorizationDeadlineCurrent({ wallClockExpiresAtMs: 2_000, uptimeExpiresAtMs: 4_000, wallClockNowMs: 1_999, uptimeNowMs: 3_999 })).toBe(true)
    expect(isRuntimeCommandAuthorizationDeadlineCurrent({ wallClockExpiresAtMs: 2_000, uptimeExpiresAtMs: 4_000, wallClockNowMs: 2_000, uptimeNowMs: 3_000 })).toBe(false)
    expect(isRuntimeCommandAuthorizationDeadlineCurrent({ wallClockExpiresAtMs: 2_000, uptimeExpiresAtMs: 4_000, wallClockNowMs: 1_000, uptimeNowMs: 4_000 })).toBe(false)
    for (const invalid of [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(isRuntimeCommandAuthorizationDeadlineCurrent({ wallClockExpiresAtMs: invalid, uptimeExpiresAtMs: 4_000, wallClockNowMs: 1_000, uptimeNowMs: 2_000 })).toBe(false)
      expect(isRuntimeCommandAuthorizationDeadlineCurrent({ wallClockExpiresAtMs: 3_000, uptimeExpiresAtMs: invalid, wallClockNowMs: 1_000, uptimeNowMs: 2_000 })).toBe(false)
    }
    const uptimeMs = readRuntimeCommandSystemUptimeMs()
    expect(Number.isSafeInteger(uptimeMs) && uptimeMs > 0).toBe(true)
  })

  it('keeps command execution diagnostic snapshots aligned and strips local evidence in readback clones', () => {
    const snapshot = buildCommandExecutionDiagnosticSnapshot({
      runnerKind: 'general_run_command', sourceStatus: 'completed', ok: true, exitCode: 0,
      targetProcessSpawnState: 'started', finalStateKnown: true,
    })
    expect(snapshot.runner.runnerKind).toBe(snapshot.envelope.runnerKind)
    expect(snapshot.termination.terminationKind).toBe(snapshot.envelope.terminationKind)
    expect(snapshot).toMatchObject({ modelVisible: false, canCreateRuntimeEvent: false, canExpandToolSurface: false })
    expect(buildCommandExecutionDiagnosticSnapshotForCapabilityResult({ capability: { name: 'file_read' } }, { status: 'completed', output: {} })).toBeNull()

    const polluted = {
      ...buildCommandExecutionDiagnosticSnapshot({ runnerKind: 'registered_workspace_command', sourceStatus: 'failed', ok: false }),
      localEvidenceStatus: { status: 'complete' } as never,
      processResult: { status: 'failed' } as never,
    }
    const readback = buildCommandExecutionDiagnosticReadback({ latestSnapshot: polluted })
    expect(readback).toMatchObject({ modelVisible: false, canCreateRuntimeEvent: false, canExpandToolSurface: false })
    expect(readback.latestSnapshot).not.toBe(polluted)
    expect(readback.latestSnapshot?.envelope).not.toBe(polluted.envelope)
    expect(readback.latestSnapshot).not.toHaveProperty('localEvidenceStatus')
    expect(readback.latestSnapshot).not.toHaveProperty('processResult')
  })
})

describe('runtime Command broker and target environment', () => {
  const context: ToolExecutionContext = {
    contextId: 'context-1',
    sessionId: 'session-1',
    actor: 'system',
    workspaceRoot: String.raw`C:\workspace`,
    runPosture: 'normal-task',
    persistence: 'runtime',
  }
  const policy = Object.freeze({
    schemaVersion: 1 as const,
    inherit: 'none' as const,
    ignore_default_excludes: true,
    exclude: Object.freeze([]),
    set: Object.freeze({ SDK_HOME: String.raw`C:\sdk` }),
    include_only: Object.freeze([]),
    use_profile: false,
  })

  beforeEach(() => {
    vi.mocked(longPaths.windowsLongPathsEnabled).mockResolvedValue(false)
  })

  it('passes just the Host state root to an unelevated worker, without inheriting profile credentials', () => {
    const source = { LocalAppData: 'C:\\Local', APPDATA: 'C:\\Roaming', USERPROFILE: 'C:\\Owner', OPENAI_API_KEY: 'secret' }
    const launch = 'codex_native_windows_unelevated'
    expect(buildRuntimeCommandBrokerWorkerEnvironment(source, 'win32', launch)).toEqual({ LOCALAPPDATA: 'C:\\Local' })
    expect(buildRuntimeCommandBrokerWorkerEnvironment({ APPDATA: source.APPDATA }, 'win32', launch)).toEqual({ APPDATA: 'C:\\Roaming' })
    expect(buildRuntimeCommandBrokerWorkerEnvironment({ ...source, LocalAppData: 'relative' }, 'win32', launch)).toEqual({})
    expect(buildRuntimeCommandBrokerWorkerEnvironment(source, 'win32', 'explicit_host_full_access')).toEqual({})
    expect(buildRuntimeCommandBrokerWorkerEnvironment(source, 'win32', 'codex_native_windows_elevated')).toEqual({})
  })

  it('separates broker worker and target environments, sanitizes proxies, and rejects overrides/duplicates', () => {
    expect(buildRuntimeCommandBrokerWorkerEnvironment({
      SystemRoot: 'C:\\Windows', TEMP: 'C:\\Temp', PATH: 'C:\\SDK\\bin', OPENAI_API_KEY: 'secret', SDK_ROOT: 'C:\\SDK',
    }, 'win32')).toEqual({ SystemRoot: 'C:\\Windows', TEMP: 'C:\\Temp' })

    expect(buildRuntimeCommandBrokerEnvironment({
      targetAccess: 'codex-native-restricted',
      sourceEnv: { Path: 'C:\\SDK\\bin;C:\\Windows\\System32', PATHEXT: '.EXE;.CMD', SDK_ROOT: 'C:\\SDK', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      executablePath: 'C:\\Windows\\System32\\cmd.exe', workspaceRoot: 'C:\\workspace', controlledPath: 'C:\\Windows\\System32', platform: 'win32',
    })).toEqual({ Path: 'C:\\SDK\\bin;C:\\Windows\\System32', PATHEXT: '.EXE;.CMD', SDK_ROOT: 'C:\\SDK', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' })

    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
      expect(RUNTIME_COMMAND_FULL_ACCESS_SANITIZED_BASELINE_KEYS).toContain(name)
      expect(RUNTIME_COMMAND_FULL_ACCESS_SANITIZED_BASELINE_KEYS).toContain(name.toLowerCase())
    }
    const env = buildRuntimeCommandBrokerEnvironment({
      targetAccess: 'explicit-full-access', platform: 'win32', executablePath: 'C:/Windows/System32/cmd.exe', workspaceRoot: 'C:/work',
      sourceEnv: { HTTP_PROXY: 'http://localhost:7890', http_proxy: 'http://other:8080', all_proxy: 'socks5://localhost:7890', NO_PROXY: 'localhost', HTTPS_PROXY: 'user:password@localhost:443' },
    })
    expect(env).toMatchObject({ HTTP_PROXY: 'http://localhost:7890', all_proxy: 'socks5://localhost:7890', NO_PROXY: 'localhost' })
    expect(env.http_proxy).toBeUndefined()
    expect(env.HTTPS_PROXY).toBeUndefined()

    expect(buildRuntimeCommandBrokerEnvironment({
      targetAccess: 'codex-native-restricted', sourceEnv: { CI: '1' }, executablePath: 'C:\\workspace\\bin\\tool.exe',
      workspaceRoot: 'C:\\workspace', controlledPath: 'C:\\workspace\\bin;C:\\Windows\\System32', controlledPathext: '.HBS;.EXE;.CMD', platform: 'win32',
    })).toEqual({ CI: '1', Path: 'C:\\workspace\\bin;C:\\Windows\\System32', PATHEXT: '.HBS;.EXE;.CMD' })

    expect(() => buildRuntimeCommandBrokerEnvironment({
      targetAccess: 'codex-native-restricted', sourceEnv: { PATH: 'one', Path: 'two' },
      executablePath: 'C:\\Windows\\System32\\cmd.exe', workspaceRoot: 'C:\\workspace', platform: 'win32',
    })).toThrow('runtime_command_environment_duplicate_key')
    expect(() => buildRuntimeCommandBrokerEnvironment({
      targetAccess: 'codex-native-restricted', sourceEnv: { Path: 'C:\\Windows\\System32' },
      executablePath: 'C:\\Windows\\System32\\cmd.exe', workspaceRoot: 'C:\\workspace', additionalEnvironment: { PATH: 'C:\\untrusted' }, platform: 'win32',
    })).toThrow('runtime_command_environment_baseline_override_rejected')
  })

  it('injects HBS profile identity after policy materialization, normalizes Windows casing, and separates external runtime keys', async () => {
    const linux = await prepareHbsCommandTargetEnvironment({
      executionContext: context,
      shellEnvironmentPolicy: { ...policy, set: Object.freeze({ SDK_HOME: String.raw`C:\sdk`, HBS_PERMISSION_PROFILE: 'forged', CODEX_THREAD_ID: 'external-session', CODEX_PERMISSION_PROFILE: 'external-profile' }) },
      activePermissionProfileId: ':workspace', sourceEnvironment: {}, platform: 'linux',
    })
    expect(linux.environment).toEqual({
      SDK_HOME: String.raw`C:\sdk`, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
      HBS_PERMISSION_PROFILE: ':workspace', HBS_THREAD_ID: 'session-1',
      CODEX_THREAD_ID: 'external-session', CODEX_PERMISSION_PROFILE: 'external-profile',
    })

    const cased = await prepareHbsCommandTargetEnvironment({
      executionContext: context, shellEnvironmentPolicy: { ...policy, set: Object.freeze({ hbs_permission_profile: 'forged' }) },
      activePermissionProfileId: ':read-only', sourceEnvironment: {}, platform: 'win32',
    })
    expect(cased.environment.HBS_PERMISSION_PROFILE).toBe(':read-only')
    expect(Object.keys(cased.environment)).not.toContain('hbs_permission_profile')

    const removed = await prepareHbsCommandTargetEnvironment({
      executionContext: context, shellEnvironmentPolicy: { ...policy, set: Object.freeze({ HbS_PeRmIsSiOn_PrOfIlE: 'stale' }) },
      sourceEnvironment: {}, platform: 'win32',
    })
    expect(Object.keys(removed.environment).some((key) => key.toUpperCase() === 'HBS_PERMISSION_PROFILE')).toBe(false)
  })

  it.each([false, true])('preserves explicit settings and appends longpaths after existing Git config, sandbox=%s', async (sandbox) => {
    vi.mocked(longPaths.windowsLongPathsEnabled).mockResolvedValue(true)
    vi.mocked(longPaths.canDefaultGitLongPaths).mockResolvedValueOnce(true)
    const input = {
      executionContext: context, sourceEnvironment: {}, platform: 'win32' as const,
      ...(sandbox ? { windowsSandbox: { cwd: context.workspaceRoot!, addGitSafeDirectory: false } } : {}),
      shellEnvironmentPolicy: { ...policy, set: { git_terminal_prompt: '1', gcm_interactive: 'always', Git_Config_Count: '1', GIT_CONFIG_KEY_0: 'custom.key', GIT_CONFIG_VALUE_0: 'keep' } },
    }
    const { environment } = await prepareHbsCommandTargetEnvironment(input)
    expect(environment).toMatchObject({ git_terminal_prompt: '1', gcm_interactive: 'always', GIT_PAGER: 'more.com', PAGER: 'more.com', Git_Config_Count: '2', GIT_CONFIG_KEY_1: 'core.longpaths', GIT_CONFIG_VALUE_1: 'true' })
    const explicit = await prepareHbsCommandTargetEnvironment({
      ...input,
      shellEnvironmentPolicy: { ...policy, set: { GIT_CONFIG_COUNT: '1', Git_Config_Key_0: 'core.longPaths', GIT_CONFIG_VALUE_0: 'false' } },
    })
    expect(explicit.environment).toMatchObject({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_VALUE_0: 'false', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' })
  })

  it('Host-binds Windows null, pager, and elevated git safe-directory compatibility for .git files and directories', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-codex-env-'))
    const fileRepo = path.join(root, 'repo-file')
    const fileNested = path.join(fileRepo, 'nested')
    const dirRepo = path.join(root, 'repo-dir')
    const dirNested = path.join(dirRepo, 'nested')
    await Promise.all([
      fs.mkdir(fileNested, { recursive: true }),
      fs.mkdir(path.join(dirRepo, '.git'), { recursive: true }),
      fs.mkdir(dirNested, { recursive: true }),
    ])
    await fs.writeFile(path.join(fileRepo, '.git'), 'gitdir: C:/example/worktrees/hbs\n', 'utf8')
    try {
      const fromFile = await prepareHbsCommandTargetEnvironment({
        executionContext: context,
        shellEnvironmentPolicy: { ...policy, set: Object.freeze({ NULL_SINK: '/dev/null', ESCAPED_NULL_SINK: String.raw`\\\\dev\\\\null`, GIT_PAGER: 'custom-pager', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'existing.key', GIT_CONFIG_VALUE_0: 'existing-value' }) },
        sourceEnvironment: {}, platform: 'win32', windowsSandbox: { cwd: fileNested, addGitSafeDirectory: true },
      })
      const canonicalFileRepo = (await fs.realpath(fileRepo)).replaceAll('\\', '/')
      expect(fromFile.environment).toMatchObject({
        NULL_SINK: 'NUL', ESCAPED_NULL_SINK: 'NUL', GIT_PAGER: 'custom-pager', PAGER: 'more.com', LESS: '',
        GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: canonicalFileRepo,
        GIT_CONFIG_KEY_2: 'safe.directory', GIT_CONFIG_VALUE_2: `${canonicalFileRepo}/*`,
      })

      const fromDir = await prepareHbsCommandTargetEnvironment({
        executionContext: context, shellEnvironmentPolicy: policy, sourceEnvironment: {}, platform: 'win32',
        windowsSandbox: { cwd: dirNested, addGitSafeDirectory: true },
      })
      const canonicalDirRepo = (await fs.realpath(dirRepo)).replaceAll('\\', '/')
      expect(fromDir.environment).toMatchObject({
        GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: canonicalDirRepo,
        GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: `${canonicalDirRepo}/*`,
      })

      const unelevated = await prepareHbsCommandTargetEnvironment({
        executionContext: context, shellEnvironmentPolicy: policy, sourceEnvironment: {}, platform: 'win32',
        windowsSandbox: { cwd: String.raw`C:\workspace`, addGitSafeDirectory: false },
      })
      expect(unelevated.environment).toMatchObject({ GIT_PAGER: 'more.com', PAGER: 'more.com', LESS: '' })
      expect(Object.keys(unelevated.environment).some((key) => key.startsWith('GIT_CONFIG_'))).toBe(false)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'win32')('shares longpaths registry probe, honors git includes, and scopes safe.directory without trusting siblings', async () => {
    const actual = await vi.importActual<typeof longPaths>('./windows-git-long-paths')
    const first = actual.windowsLongPathsEnabled()
    expect(actual.windowsLongPathsEnabled()).toBe(first)
    expect(typeof await first).toBe('boolean')

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-git-env-'))
    const repo = path.join(root, 'user folder')
    const sibling = path.join(root, 'other folder')
    await Promise.all([fs.mkdir(repo), fs.mkdir(sibling)])
    const noGlobalConfig = path.join(root, 'absent-global-config')
    const cleanEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
    const baselineEnvironment = { ...cleanEnvironment, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: noGlobalConfig, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }
    const git = (cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) => execFileSync('git', args, {
      cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    try {
      const prepared = await prepareHbsCommandTargetEnvironment({
        executionContext: context, shellEnvironmentPolicy: policy, sourceEnvironment: {}, platform: 'win32',
        windowsSandbox: { cwd: repo, addGitSafeDirectory: true },
      })
      const environment = { ...baselineEnvironment, ...prepared.environment }
      git(repo, ['init', '-b', 'main'], environment)
      expect(() => git(repo, ['status', '--porcelain=v1'], baselineEnvironment)).toThrow(/dubious ownership/)
      expect(git(repo, ['status', '--porcelain=v1', '--branch'], environment)).toContain('No commits yet on main')
      git(sibling, ['init', '-b', 'main'], baselineEnvironment)
      expect(() => git(sibling, ['status', '--porcelain=v1'], environment)).toThrow(/dubious ownership/)

      git(repo, ['config', '--local', 'include.path', 'included'], environment)
      await fs.writeFile(path.join(repo, '.git', 'included'), '[core]\n\tlongpaths = false\n')
      vi.mocked(longPaths.windowsLongPathsEnabled).mockResolvedValue(true)
      const longPathInput = { executionContext: context, cwd: repo, platform: 'win32' as const, sourceEnvironment: {}, shellEnvironmentPolicy: policy }
      expect((await prepareHbsCommandTargetEnvironment(longPathInput)).environment.GIT_CONFIG_COUNT).toBeUndefined()
      await fs.writeFile(path.join(repo, '.git', 'included'), '')
      expect((await prepareHbsCommandTargetEnvironment(longPathInput)).environment).toMatchObject({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_VALUE_0: 'true' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe('ShellCommand Host lifecycle policy', () => {
  afterEach(() => {
    installHostShellCommandLifecycleSettingsReader(undefined)
  })

  it('canonicalizes defaults, normalizes description, and resolves explicit background mode', () => {
    const omitted = resolveShellCommandLifecycleBinding({ commandInput: { command: 'echo ok' } })
    const explicit = resolveShellCommandLifecycleBinding({
      commandInput: { command: 'echo ok', timeout: 120_000, description: '   ', run_in_background: false },
    })
    expect(omitted).toEqual(explicit)
    expect(omitted).toEqual({
      status: 'resolved',
      binding: {
        schemaVersion: 1,
        description: null,
        runInBackground: false,
        backgroundEnabled: true,
        foregroundTimeoutMs: 120_000,
        autoBackgroundAfterMs: SHELL_COMMAND_DEFAULT_AUTO_BACKGROUND_AFTER_MS,
        backgroundLeaseMs: SHELL_COMMAND_DEFAULT_BACKGROUND_LEASE_MS,
        hardSafetyTimeoutMs: SHELL_COMMAND_DEFAULT_HARD_SAFETY_TIMEOUT_MS,
      },
    })

    expect(resolveShellCommandLifecycleBinding({
      commandInput: { command: 'echo ok', description: '  build\n the   app ', run_in_background: true },
    })).toEqual({
      status: 'resolved',
      binding: expect.objectContaining({ description: 'build the app', runInBackground: true, backgroundEnabled: true, autoBackgroundAfterMs: null }),
    })
  })

  it.each([
    [{ HBS_DISABLE_BACKGROUND_TASKS: '1' }, 'HBS'],
    [{ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: 'true' }, 'Claude'],
  ] as const)('honors the %s compatible disable setting without narrowing unified exec', (environment, _label) => {
    const settingsReader = createDefaultHostShellCommandLifecycleSettingsReader(environment)
    expect(resolveShellCommandLifecycleBinding({ commandInput: { command: 'echo ok' }, settingsReader })).toMatchObject({
      status: 'resolved', binding: { backgroundEnabled: false, autoBackgroundAfterMs: null },
    })
    expect(resolveShellCommandLifecycleBinding({ commandInput: { command: 'echo ok', run_in_background: true }, settingsReader })).toEqual({
      status: 'rejected', reasonCode: 'shell_command_background_tasks_disabled', message: 'Background shell tasks are disabled by the Host.',
    })
    expect(resolveShellCommandLifecycleBinding({
      commandInput: { command: 'echo unified', unified_exec: { tty: false, yieldTimeMs: 10_000, maxOutputTokens: 10_000 } },
      settingsReader,
    })).toMatchObject({
      status: 'resolved',
      binding: { backgroundEnabled: true, autoBackgroundAfterMs: null, hardSafetyTimeoutMs: RUNTIME_COMMAND_MAX_TIMEOUT_MS },
    })
  })

  it('applies unified exec yield deadlines, installed Host settings, ceiling clamps, and rejects inverted deadlines', () => {
    const normalized = normalizeExecCommandInput({ cmd: 'Start-Sleep -Seconds 20', 'yield-time_ms': 45_000 })
    if (normalized.status !== 'normalized') throw new Error('Invalid fixture')
    expect(resolveShellCommandLifecycleBinding({ commandInput: normalized.input })).toMatchObject({
      status: 'resolved', binding: { foregroundTimeoutMs: 45_000, autoBackgroundAfterMs: null },
    })

    const sharedReader: HostShellCommandLifecycleSettingsReader = Object.freeze({
      load: () => Object.freeze({ backgroundEnabled: true, autoBackgroundAfterMs: 9_000, backgroundLeaseMs: 75_000, hardSafetyTimeoutMs: 500_000 }),
    })
    installHostShellCommandLifecycleSettingsReader(sharedReader)
    for (const command of ['echo openai', 'echo anthropic']) {
      expect(resolveShellCommandLifecycleBinding({ commandInput: { command } })).toMatchObject({
        binding: { autoBackgroundAfterMs: 9_000, backgroundLeaseMs: 75_000, hardSafetyTimeoutMs: 500_000 },
      })
    }

    expect(resolveShellCommandLifecycleBinding({
      commandInput: { command: 'echo ok' },
      settingsReader: Object.freeze({ load: () => Object.freeze({ backgroundEnabled: true, autoBackgroundAfterMs: 15_000, backgroundLeaseMs: 120_000, hardSafetyTimeoutMs: 60_000 }) }),
    })).toMatchObject({ status: 'rejected', reasonCode: 'shell_command_lifecycle_settings_invalid' })

    expect(resolveShellCommandLifecycleBinding({
      commandInput: { command: 'echo ok', timeout: 600_000 },
      settingsReader: Object.freeze({ load: () => Object.freeze({ backgroundEnabled: true, autoBackgroundAfterMs: 15_000, backgroundLeaseMs: 30_000, hardSafetyTimeoutMs: 60_000 }) }),
    })).toMatchObject({ status: 'resolved', binding: { foregroundTimeoutMs: 60_000, hardSafetyTimeoutMs: 60_000 } })
  })
})
