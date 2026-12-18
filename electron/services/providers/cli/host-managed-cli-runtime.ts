// SPDX-License-Identifier: MPL-2.0
import os from 'os'
import path from 'path'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import {
  CODEX_NATIVE_BASH_OVERRIDE_ENV,
  buildCodexNativeShellDeveloperInstruction,
  discoverCodexNativeShellCapabilities,
  discoverCodexNativeShellCapabilitiesAsync,
  getCodexNativeGitBashCandidates as getWindowsGitBashCandidates,
  supplementCodexNativeBashPath,
  type CodexNativeShellCapabilitySnapshot,
} from './windows-shell-discovery'

const HONGBAOSHU_HOST_MANAGED_CLI_RUNTIME_NAME = 'hongbaoshu_host_managed_cli'

export interface HostManagedCliRuntime {
  env: NodeJS.ProcessEnv
  homePath: string
  isolationMode: 'temporary' | 'session_scoped' | 'native_user_runtime'
  serverName: string
  capabilityStatePath?: string
  configArgs?: string[]
  allowedMcpServerNames?: string[]
  shellCapabilities?: CodexNativeShellCapabilitySnapshot
  shellDeveloperInstruction?: string
  prepareShellCapabilities?: () => Promise<void>
  cleanup: () => void
}

export interface CodexNativeGitBashDiscovery {
  executablePath: string
  binDirectory: string
}

export interface DiscoverCodexNativeGitBashOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  candidates?: readonly string[]
}

function snapshotCodexNativeProcessEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const shellDiscoveryKeys = [
    CODEX_NATIVE_BASH_OVERRIDE_ENV,
    'SystemDrive',
    'SystemRoot',
    'windir',
    'ProgramW6432',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'LOCALAPPDATA',
  ] as const
  for (const key of shellDiscoveryKeys) {
    const value = process.env[key]
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') delete env[key]
  }
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'Path'
  const inheritedPath = process.env[pathKey]
  if (inheritedPath !== undefined) env[pathKey] = inheritedPath
  return env
}

export function createCodexHostManagedCliRuntime(options?: {
  cwd?: string
  allowedTools?: string[]
  mcpServerAssets?: McpServerAsset[]
  executablePath?: string
  sessionId?: string
  backendType?: string
  providerName?: string
}): HostManagedCliRuntime {
  // Codex is a complete native Agent Runtime. Do not replace HOME,
  // USERPROFILE, or CODEX_HOME, and do not expose a writable file snapshot
  // channel back into Host capability policy.
  const serverName = buildEphemeralMcpServerName('codex', options?.sessionId)
  const inheritedEnv = snapshotCodexNativeProcessEnv()
  const nativeCodexHome = inheritedEnv.CODEX_HOME || path.join(os.homedir(), '.codex')
  const shellCapabilities = discoverCodexNativeShellCapabilities({ env: inheritedEnv })
  const env = supplementCodexNativeBashPath(inheritedEnv, shellCapabilities.nativeBash)
  const shellDeveloperInstruction = buildCodexNativeShellDeveloperInstruction(shellCapabilities)
  const configArgs = buildCodexHostManagedConfigArgs()

  const runtime: HostManagedCliRuntime = {
    env,
    homePath: nativeCodexHome,
    isolationMode: 'native_user_runtime',
    serverName,
    configArgs,
    allowedMcpServerNames: [],
    shellCapabilities,
    shellDeveloperInstruction,
    cleanup: () => undefined,
  }
  let preparation: Promise<void> | null = null
  runtime.prepareShellCapabilities = () => {
    preparation ??= discoverCodexNativeShellCapabilitiesAsync({ env: inheritedEnv }).then((prepared) => {
      runtime.shellCapabilities = prepared
      runtime.shellDeveloperInstruction = buildCodexNativeShellDeveloperInstruction(prepared)
      runtime.env = supplementCodexNativeBashPath(inheritedEnv, prepared.nativeBash)
    })
    return preparation
  }
  return runtime
}

export function discoverCodexNativeGitBash(
  options: DiscoverCodexNativeGitBashOptions = {},
): CodexNativeGitBashDiscovery | null {
  const env = { ...(options.env ?? process.env) }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') delete env[key]
  }
  delete env[CODEX_NATIVE_BASH_OVERRIDE_ENV]
  const snapshot = discoverCodexNativeShellCapabilities({
    platform: options.platform,
    env,
    gitBashCandidates: options.candidates,
    msys2BashCandidates: [],
    wslLauncherCandidates: [],
  })
  return snapshot.nativeBash.status === 'available'
    && snapshot.nativeBash.source === 'git_for_windows'
    ? {
        executablePath: snapshot.nativeBash.executablePath,
        binDirectory: snapshot.nativeBash.pathDirectory,
      }
    : null
}

export function supplementCodexNativeGitBashPath(
  inheritedEnv: NodeJS.ProcessEnv,
  discovery: CodexNativeGitBashDiscovery | null,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return supplementCodexNativeBashPath(
    inheritedEnv,
    discovery
      ? {
          shell: 'bash',
          status: 'available',
          source: 'git_for_windows',
          transport: 'win32_process',
          executablePath: discovery.executablePath,
          pathDirectory: discovery.binDirectory,
          verified: true,
        }
      : null,
    platform,
  )
}

export function getCodexNativeGitBashCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  return getWindowsGitBashCandidates(env)
}

function buildEphemeralMcpServerName(kind: 'codex', sessionId?: string) {
  const sessionPart = (sessionId ?? 'session')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 24)
  const uniquePart = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  return `${HONGBAOSHU_HOST_MANAGED_CLI_RUNTIME_NAME}_${kind}_${sessionPart}_${uniquePart}`
}

function buildCodexHostManagedConfigArgs() {
  // Do not override Codex-native tools, MCP servers, skills, plugins, or
  // feature flags. The app-server thread owns its built-in tool runtime; HBS
  // binds only the canonical workspace and explicit thread sandbox fields.
  return []
}
