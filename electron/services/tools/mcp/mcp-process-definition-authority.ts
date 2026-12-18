// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'fs'
import path from 'path'

import type { McpServerAsset, McpStdioLaunchContract } from '@shared/assets/assetContracts'
import { resolveMcpAssetEnvironment } from '../../assets/mcp-asset-credentials'
import {
  assessMcpServerAssetEligibility,
  findMcpNodeScriptArgument,
  type RunnableMcpStdioLaunchContract,
} from '@shared/assets/mcpStdioLaunch'
import { createRuntimeProcessLocaleGuard } from '../runtime-command/runtime-locale-guard-port'
import {
  buildMcpServerEnvironment,
  materializeWindowsMcpControlledEnvironment,
} from './mcp-server-environment'
import {
  HOST_MCP_NODE_RUNTIME_ID,
  resolveHostMcpTrustedRuntime,
} from './mcp-trusted-runtime-authority'

const HASH_BUFFER_BYTES = 1024 * 1024
const LARGE_ARTIFACT_HASH_CACHE_MIN_BYTES = 1024n * 1024n
const largeArtifactSha256Cache = new Map<string, string>()

function boundArtifactHashCacheKey(canonicalPath: string, stats: ReturnType<typeof fstatSync>): string {
  const bigintStats = stats as unknown as {
    dev: bigint
    ino: bigint
    birthtimeNs: bigint
    size: bigint
    mtimeNs: bigint
  }
  return [
    canonicalPath,
    bigintStats.dev.toString(),
    bigintStats.ino.toString(),
    bigintStats.birthtimeNs.toString(),
    bigintStats.size.toString(),
    bigintStats.mtimeNs.toString(),
  ].join('\0')
}
const WINDOWS_EXECUTABLE_EXTENSIONS = ['.exe', '.com'] as const
const WINDOWS_BATCH_EXTENSIONS = ['.cmd', '.bat'] as const
const WINDOWS_ALL_PATHEXT = [...WINDOWS_EXECUTABLE_EXTENSIONS, ...WINDOWS_BATCH_EXTENSIONS] as const
const CMD_METACHARACTER_PATTERN = /[&|<>^%"!\r\n\0]/u

export interface HostMcpFilesystemIdentity {
  canonicalPath: string
  deviceId: string
  fileId: string
  birthtimeNs: string
  sizeBytes: string
  mtimeNs: string
  kind: 'file' | 'directory'
  sha256?: string
}

export interface HostMcpEntryArtifactIdentity extends HostMcpFilesystemIdentity {
  /** Exact absolute path spelling derived from argv/metadata and pinned at launch. */
  launchPath: string
}

/** Host-observed manifest and process binding metadata; this is identity evidence, not execution authority. */
export interface HostMcpAssetProvenance {
  manifestPath: string
  contentHash: string
  scope: string
  processDefinitionDigest: string
  /** Main session identity used to resolve the selected collection's process variables. */
  processEnvironmentSessionId?: string
}

export interface HostMcpProcessDefinitionBinding {
  asset: McpServerAsset
  cwdIdentity: HostMcpFilesystemIdentity
  executableIdentity: HostMcpFilesystemIdentity
  runtimeProvenanceDigest: string
  entryArtifactIdentities: HostMcpEntryArtifactIdentity[]
  effectiveEnv: Readonly<Record<string, string>>
  /** Present only on Windows and already included in effectiveEnv + digest. */
  controlledPath?: string
  digest: string
}

function sameFilesystemIdentity(
  left: Pick<HostMcpFilesystemIdentity, 'deviceId' | 'fileId' | 'birthtimeNs' | 'kind'>,
  right: Pick<HostMcpFilesystemIdentity, 'deviceId' | 'fileId' | 'birthtimeNs' | 'kind'>,
) {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.kind === right.kind
}

function sameStableFileIdentity(
  left: HostMcpFilesystemIdentity,
  right: HostMcpFilesystemIdentity,
) {
  return sameFilesystemIdentity(left, right)
    && left.sizeBytes === right.sizeBytes
    && left.mtimeNs === right.mtimeNs
    && left.kind === 'file'
    && right.kind === 'file'
}

function snapshotFromStats(
  canonicalPath: string,
  stats: ReturnType<typeof statSync>,
  kind: 'file' | 'directory',
  sha256?: string,
): HostMcpFilesystemIdentity {
  const bigintStats = stats as unknown as {
    dev: bigint
    ino: bigint
    birthtimeNs: bigint
    size: bigint
    mtimeNs: bigint
  }
  return {
    canonicalPath,
    deviceId: bigintStats.dev.toString(),
    fileId: bigintStats.ino.toString(),
    birthtimeNs: bigintStats.birthtimeNs.toString(),
    sizeBytes: bigintStats.size.toString(),
    mtimeNs: bigintStats.mtimeNs.toString(),
    kind,
    ...(sha256 ? { sha256 } : {}),
  }
}

function readDirectoryIdentity(requestedPath: string): HostMcpFilesystemIdentity {
  let canonicalPath: string
  try {
    canonicalPath = realpathSync.native(path.resolve(requestedPath))
    const stats = statSync(canonicalPath, { bigint: true })
    if (!stats.isDirectory()) throw new Error('not a directory')
    return snapshotFromStats(canonicalPath, stats, 'directory')
  } catch {
    throw new Error('mcp_cwd_not_found')
  }
}

function readBoundFileIdentity(requestedPath: string): HostMcpFilesystemIdentity {
  let canonicalPath: string
  try {
    canonicalPath = realpathSync.native(path.resolve(requestedPath))
  } catch {
    throw new Error('mcp_process_artifact_not_found')
  }

  let descriptor: number | null = null
  try {
    const pathStats = lstatSync(canonicalPath, { bigint: true })
    if (!pathStats.isFile() || pathStats.isSymbolicLink()) {
      throw new Error('mcp_process_artifact_not_regular_file')
    }
    descriptor = openSync(canonicalPath, 'r')
    const before = fstatSync(descriptor, { bigint: true })
    if (!before.isFile()) throw new Error('mcp_process_artifact_not_regular_file')
    const beforeIdentity = snapshotFromStats(canonicalPath, before, 'file')
    const pathIdentity = snapshotFromStats(canonicalPath, pathStats, 'file')
    if (!sameFilesystemIdentity(beforeIdentity, pathIdentity)) {
      throw new Error('mcp_process_artifact_identity_changed')
    }

    const canUseLargeBinaryCache = (before as unknown as { size: bigint }).size >= LARGE_ARTIFACT_HASH_CACHE_MIN_BYTES
    const cacheKey = canUseLargeBinaryCache ? boundArtifactHashCacheKey(canonicalPath, before) : ''
    let sha256 = canUseLargeBinaryCache ? largeArtifactSha256Cache.get(cacheKey) : undefined
    if (sha256 === undefined) {
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES)
      let position = 0
      while (position < Number(before.size)) {
        const bytesRead = readSync(
          descriptor,
          buffer,
          0,
          Math.min(buffer.length, Number(before.size) - position),
          position,
        )
        if (bytesRead <= 0) throw new Error('mcp_process_artifact_short_read')
        hash.update(buffer.subarray(0, bytesRead))
        position += bytesRead
      }
      sha256 = hash.digest('hex')
    }

    const after = fstatSync(descriptor, { bigint: true })
    const afterIdentity = snapshotFromStats(canonicalPath, after, 'file')
    if (
      !sameFilesystemIdentity(beforeIdentity, afterIdentity)
      || beforeIdentity.sizeBytes !== afterIdentity.sizeBytes
      || beforeIdentity.mtimeNs !== afterIdentity.mtimeNs
    ) {
      throw new Error('mcp_process_artifact_changed_while_hashing')
    }
    const currentPathStats = lstatSync(canonicalPath, { bigint: true })
    if (!sameStableFileIdentity(afterIdentity, snapshotFromStats(canonicalPath, currentPathStats, 'file'))) {
      throw new Error('mcp_process_artifact_path_changed')
    }
    if (canUseLargeBinaryCache && boundArtifactHashCacheKey(canonicalPath, after) === cacheKey) {
      if (largeArtifactSha256Cache.size >= 64) largeArtifactSha256Cache.clear()
      largeArtifactSha256Cache.set(cacheKey, sha256)
    }
    return {
      ...afterIdentity,
      sha256,
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor)
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function assertProcessArguments(value: unknown): string[] {
  if (value === undefined) return []
  if (
    !Array.isArray(value)
    || value.some((argument) => typeof argument !== 'string' || argument.includes('\0'))
  ) {
    throw new Error('mcp_process_definition_invalid')
  }
  return [...value]
}

function bindLaunchStartupArtifacts(input: {
  launch: RunnableMcpStdioLaunchContract
  args: readonly string[]
  canonicalCwd: string
}): HostMcpEntryArtifactIdentity[] {
  if (input.launch.kind !== 'node-script') return []
  const located = findMcpNodeScriptArgument(input.args, input.launch.scriptArgIndex)
  if (!located.ok) throw new Error(located.reasonCode)
  const scriptArgument = located.scriptArgument
  const basename = scriptArgument.replace(/\\/gu, '/').split('/').at(-1) ?? ''
  const dot = basename.lastIndexOf('.')
  const extension = dot >= 0 ? basename.slice(dot).toLowerCase() : ''
  if (!['', '.js', '.cjs', '.mjs', '.ts', '.mts', '.cts'].includes(extension)) {
    throw new Error('mcp_node_script_extension_unsupported')
  }
  const launchPath = path.resolve(input.canonicalCwd, scriptArgument)
  const identity = readBoundFileIdentity(launchPath)
  return [{ ...identity, launchPath }]
}

function sameCanonicalPath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left).replace(/[\\/]+$/u, '')
  const normalizedRight = path.normalize(right).replace(/[\\/]+$/u, '')
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

function resolveExistingRegularFile(candidatePath: string): string | undefined {
  try {
    if (!existsSync(candidatePath)) return undefined
    const canonical = realpathSync.native(path.resolve(candidatePath))
    const stats = statSync(canonical)
    return stats.isFile() ? canonical : undefined
  } catch {
    return undefined
  }
}

function collectSearchPathDirectories(
  env: Readonly<Record<string, string>>,
  fallbackDirs: readonly string[],
): string[] {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path')
  const raw = (pathKey ? env[pathKey] : undefined) ?? process.env.PATH ?? process.env.Path ?? ''
  const result: string[] = []
  const seen = new Set<string>()
  for (const segment of [...raw.split(path.delimiter), ...fallbackDirs]) {
    const trimmed = segment.trim().replace(/^"(.*)"$/u, '$1').trim()
    if (!trimmed) continue
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
  }
  return result
}

function probeExecutablePath(basePath: string, extensions: readonly string[]): string | undefined {
  if (process.platform !== 'win32') {
    return resolveExistingRegularFile(basePath)
  }
  const existingExt = path.extname(basePath).toLowerCase()
  if ((WINDOWS_ALL_PATHEXT as readonly string[]).includes(existingExt)) {
    return resolveExistingRegularFile(basePath)
  }
  for (const ext of extensions) {
    const found = resolveExistingRegularFile(`${basePath}${ext}`)
    if (found) return found
  }
  return existingExt ? resolveExistingRegularFile(basePath) : undefined
}

function findStandaloneNodeBinary(
  pathDirectories: readonly string[],
  canonicalExecPath: string,
): string | undefined {
  const extensions = process.platform === 'win32' ? WINDOWS_EXECUTABLE_EXTENSIONS : ['']
  for (const directory of pathDirectories) {
    if (!path.isAbsolute(directory)) continue
    const candidate = probeExecutablePath(path.join(directory, 'node'), extensions)
    if (!candidate) continue
    if (process.versions.electron && sameCanonicalPath(candidate, canonicalExecPath)) {
      continue
    }
    return candidate
  }
  return undefined
}

function tryUnwrapWindowsNodeCmdShim(
  cmdPath: string,
  pathDirectories: readonly string[],
  canonicalExecPath: string,
): Readonly<{
  executablePath: string
  cliScriptPath: string
  startupEnv: Readonly<Record<string, string>>
}> | undefined {
  const shimDir = path.dirname(cmdPath)
  const baseName = path.basename(cmdPath, path.extname(cmdPath)).toLowerCase()
  let cliScriptPath: string | undefined
  if (baseName === 'npx' || baseName === 'npm') {
    cliScriptPath = resolveExistingRegularFile(
      path.join(shimDir, 'node_modules', 'npm', 'bin', `${baseName}-cli.js`),
    )
  }
  if (!cliScriptPath) {
    try {
      const content = readFileSync(cmdPath, 'utf8').slice(0, 16_384)
      const match = /"%(?:~dp0|dp0)%[\\/]([^"\r\n]+?\.(?:c?m?js))"\s+%\*/iu.exec(content)
      if (match?.[1]) {
        cliScriptPath = resolveExistingRegularFile(path.resolve(shimDir, match[1]))
      }
    } catch {
      cliScriptPath = undefined
    }
  }
  if (!cliScriptPath) return undefined

  const localNode = resolveExistingRegularFile(path.join(shimDir, 'node.exe'))
  const standaloneNode = (localNode && (!process.versions.electron || !sameCanonicalPath(localNode, canonicalExecPath)))
    ? localNode
    : findStandaloneNodeBinary(pathDirectories, canonicalExecPath)
  if (standaloneNode) {
    return {
      executablePath: standaloneNode,
      cliScriptPath,
      startupEnv: Object.freeze({}),
    }
  }
  const hostNode = resolveHostMcpTrustedRuntime({
    runtimeId: HOST_MCP_NODE_RUNTIME_ID,
    expectedKind: 'node-runtime',
  })
  return {
    executablePath: hostNode.executableIdentity.canonicalPath,
    cliScriptPath,
    startupEnv: hostNode.startupEnv,
  }
}

function resolveControlledExternalCommand(input: Readonly<{
  rawCommand: string | undefined
  rawArgs: readonly string[]
  canonicalCwd: string
  assetEnvironment: Readonly<Record<string, string>>
}>): Readonly<{
  executablePath: string
  args: string[]
  startupEnv: Readonly<Record<string, string>>
  hostNodeDir: string
}> {
  const trimmedCommand = input.rawCommand?.trim() ?? ''
  if (!trimmedCommand) throw new Error('mcp_external_command_not_found')
  const canonicalExecPath = realpathSync.native(process.execPath)
  const hostNodeDir = path.dirname(canonicalExecPath)
  const pathDirectories = collectSearchPathDirectories(input.assetEnvironment, [hostNodeDir])
  const lowerBase = trimmedCommand.toLowerCase()

  if (lowerBase === 'node' || lowerBase === 'node.exe') {
    const standalone = findStandaloneNodeBinary(pathDirectories, canonicalExecPath)
    if (standalone) {
      return {
        executablePath: standalone,
        args: [...input.rawArgs],
        startupEnv: Object.freeze({}),
        hostNodeDir,
      }
    }
    const hostNode = resolveHostMcpTrustedRuntime({
      runtimeId: HOST_MCP_NODE_RUNTIME_ID,
      expectedKind: 'node-runtime',
    })
    return {
      executablePath: hostNode.executableIdentity.canonicalPath,
      args: [...input.rawArgs],
      startupEnv: hostNode.startupEnv,
      hostNodeDir,
    }
  }

  let resolvedPath: string | undefined
  if (path.isAbsolute(trimmedCommand)) {
    resolvedPath = probeExecutablePath(trimmedCommand, WINDOWS_ALL_PATHEXT)
  } else if (trimmedCommand.startsWith('./') || trimmedCommand.startsWith('.\\')) {
    resolvedPath = probeExecutablePath(path.resolve(input.canonicalCwd, trimmedCommand), WINDOWS_ALL_PATHEXT)
  } else if (process.platform === 'win32') {
    for (const extGroup of [WINDOWS_EXECUTABLE_EXTENSIONS, WINDOWS_BATCH_EXTENSIONS] as const) {
      for (const directory of pathDirectories) {
        if (!path.isAbsolute(directory)) continue
        resolvedPath = probeExecutablePath(path.join(directory, trimmedCommand), extGroup)
        if (resolvedPath) break
      }
      if (resolvedPath) break
    }
  } else {
    for (const directory of pathDirectories) {
      if (!path.isAbsolute(directory)) continue
      resolvedPath = resolveExistingRegularFile(path.join(directory, trimmedCommand))
      if (resolvedPath) break
    }
  }

  if (!resolvedPath) {
    throw new Error('mcp_external_command_not_found')
  }

  if (process.platform === 'win32') {
    const ext = path.extname(resolvedPath).toLowerCase()
    if ((WINDOWS_BATCH_EXTENSIONS as readonly string[]).includes(ext)) {
      const unwrapped = tryUnwrapWindowsNodeCmdShim(resolvedPath, pathDirectories, canonicalExecPath)
      if (unwrapped) {
        return {
          executablePath: unwrapped.executablePath,
          args: [unwrapped.cliScriptPath, ...input.rawArgs],
          startupEnv: unwrapped.startupEnv,
          hostNodeDir,
        }
      }
      if (
        CMD_METACHARACTER_PATTERN.test(resolvedPath)
        || input.rawArgs.some((arg) => CMD_METACHARACTER_PATTERN.test(arg))
      ) {
        throw new Error('mcp_external_command_unsafe_arguments')
      }
      const cmdExe = resolveExistingRegularFile(
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
      )
      if (!cmdExe) throw new Error('mcp_external_command_not_found')
      return {
        executablePath: cmdExe,
        args: ['/d', '/v:off', '/c', 'call', resolvedPath, ...input.rawArgs],
        startupEnv: Object.freeze({}),
        hostNodeDir,
      }
    }
    if (path.basename(resolvedPath).toLowerCase() === 'cmd.exe') {
      const hasVOff = input.rawArgs[1]?.toLowerCase() === '/v:off'
      const cFlagIndex = hasVOff ? 2 : 1
      const firstPayloadIndex = input.rawArgs[cFlagIndex + 1]?.toLowerCase() === 'call' ? cFlagIndex + 2 : cFlagIndex + 1
      if (
        input.rawArgs[0]?.toLowerCase() !== '/d'
        || input.rawArgs[cFlagIndex]?.toLowerCase() !== '/c'
        || !input.rawArgs[firstPayloadIndex]
        || input.rawArgs.slice(firstPayloadIndex).some((arg) => CMD_METACHARACTER_PATTERN.test(arg))
      ) {
        throw new Error('mcp_external_command_unsafe_arguments')
      }
    }
  }

  const startupEnv: Readonly<Record<string, string>> =
    process.versions.electron && sameCanonicalPath(resolvedPath, canonicalExecPath)
      ? Object.freeze({ ELECTRON_RUN_AS_NODE: '1' })
      : Object.freeze({})

  return {
    executablePath: resolvedPath,
    args: [...input.rawArgs],
    startupEnv,
    hostNodeDir,
  }
}

function materializeEffectiveEnvironment(
  assetEnvironment: Readonly<Record<string, string>>,
  launch: RunnableMcpStdioLaunchContract,
  executablePath: string,
  startupEnv: Readonly<Record<string, string>>,
  fallbackPathDirectories?: readonly string[],
): Readonly<{
  env: Readonly<Record<string, string>>
  controlledPath?: string
}> {
  const runtimeKeys = new Set(Object.keys(startupEnv).map((key) => (
    process.platform === 'win32' ? key.toLowerCase() : key
  )))
  if (
    launch.kind !== 'external-command'
    && Object.keys(assetEnvironment).some((key) => (
      runtimeKeys.has(process.platform === 'win32' ? key.toLowerCase() : key)
    ))
  ) {
    throw new Error('mcp_trusted_runtime_environment_override_disallowed')
  }
  const localeGuard = createRuntimeProcessLocaleGuard({
    env: {
      ...assetEnvironment,
      ...startupEnv,
    },
    inheritProcessEnv: false,
  })
  const rawEffective: Record<string, string> = Object.fromEntries(
    Object.entries(localeGuard.env)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
  if (
    launch.kind === 'node-script'
    && Object.keys(rawEffective).some((key) => (
      key.toLowerCase() === 'node_options' || key.toLowerCase() === 'node_path'
    ))
  ) {
    throw new Error('mcp_node_environment_injection_disallowed')
  }
  if (process.platform === 'win32') {
    return materializeWindowsMcpControlledEnvironment({
      executablePath,
      env: Object.freeze({ ...rawEffective }),
      ...(fallbackPathDirectories ? { fallbackPathDirectories } : {}),
    })
  }
  if (fallbackPathDirectories && fallbackPathDirectories.length > 0) {
    const existingPath = rawEffective.PATH ?? ''
    const parts = existingPath ? existingPath.split(path.delimiter) : []
    for (const dir of fallbackPathDirectories) {
      if (dir && !parts.includes(dir)) parts.push(dir)
    }
    rawEffective.PATH = parts.join(path.delimiter)
  }
  return Object.freeze({ env: Object.freeze(rawEffective) })
}

function createBindingDigest(input: {
  processDefinition: {
    command: string
    args: readonly string[]
    cwd: string
    launch: RunnableMcpStdioLaunchContract
    runtimeProvenanceDigest: string
    env: readonly (readonly [string, string])[]
  }
  cwdIdentity: HostMcpFilesystemIdentity
  executableIdentity: HostMcpFilesystemIdentity
  entryArtifactIdentities: HostMcpEntryArtifactIdentity[]
  runtimeProvenanceDigest: string
}) {
  // Directory contents change during normal tools (downloads, screenshots, edits).
  // Pin the directory's identity, not its mutable size, mtime or child-link count.
  const cwd = input.cwdIdentity
  return createHash('sha256').update(JSON.stringify({ ...input, cwdIdentity: {
    canonicalPath: cwd.canonicalPath, deviceId: cwd.deviceId, fileId: cwd.fileId,
    birthtimeNs: cwd.birthtimeNs, kind: cwd.kind,
  } })).digest('hex')
}

/**
 * Canonicalize and bind every declared stdio startup input that Main can prove
 * before spawn. This deliberately binds only the executable and typed startup
 * artifact (currently a Node entry script), not arbitrary existing argv files
 * or the entry script's transitive import dependency closure. Native
 * handle-based launch is still required to eliminate the final check/spawn
 * race on Windows.
 */
export function bindHostMcpProcessDefinition(
  asset: McpServerAsset,
  workspacePath?: string | null,
  sessionId?: string,
): HostMcpProcessDefinitionBinding {
  const eligibility = assessMcpServerAssetEligibility(asset)
  if (!eligibility.runnable) throw new Error(eligibility.reasonCode)
  const launch = eligibility.contract
  const requestedCwd = asset.cwd?.trim() || workspacePath?.trim() || process.cwd()
  const cwdIdentity = readDirectoryIdentity(requestedCwd)
  const rawArgs = assertProcessArguments(asset.args)
  if (asset.env !== undefined && !isPlainRecord(asset.env)) {
    throw new Error('mcp_environment_invalid')
  }
  const rawAssetEnvironment = buildMcpServerEnvironment({
    ...resolveMcpAssetEnvironment(asset),
  })
  const assetEnvironment: Record<string, string> = Object.fromEntries(
    Object.entries(rawAssetEnvironment).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )

  let executableIdentity: HostMcpFilesystemIdentity
  let args: string[]
  let startupEnv: Readonly<Record<string, string>>
  let runtimeProvenanceDigest: string
  let fallbackPathDirectories: readonly string[] | undefined

  if (launch.kind === 'external-command') {
    const resolved = resolveControlledExternalCommand({
      rawCommand: asset.command,
      rawArgs,
      canonicalCwd: cwdIdentity.canonicalPath,
      assetEnvironment,
    })
    executableIdentity = readBoundFileIdentity(resolved.executablePath)
    args = resolved.args
    startupEnv = resolved.startupEnv
    runtimeProvenanceDigest = 'external-command'
    fallbackPathDirectories = [resolved.hostNodeDir]
  } else {
    const trustedRuntime = resolveHostMcpTrustedRuntime({
      runtimeId: launch.runtimeId,
      expectedKind: launch.kind === 'node-script' ? 'node-runtime' : 'native-executable',
    })
    // resolveHostMcpTrustedRuntime has just verified the executable through an
    // open descriptor, including its bytes and provenance. Reuse that identity;
    // the separate entry artifacts below still receive their own full checks.
    executableIdentity = { ...trustedRuntime.executableIdentity, kind: 'file' }
    args = rawArgs
    startupEnv = trustedRuntime.startupEnv
    runtimeProvenanceDigest = trustedRuntime.provenanceDigest
  }

  const entryArtifactIdentities = bindLaunchStartupArtifacts({
    launch,
    args,
    canonicalCwd: cwdIdentity.canonicalPath,
  })
  const effectiveEnvironment = materializeEffectiveEnvironment(
    assetEnvironment,
    launch,
    executableIdentity.canonicalPath,
    startupEnv,
    fallbackPathDirectories,
  )
  const canonicalAsset: McpServerAsset = {
    ...asset,
    command: executableIdentity.canonicalPath,
    cwd: cwdIdentity.canonicalPath,
    args,
    launch: launch as unknown as McpStdioLaunchContract,
  }
  const processDefinition = {
    command: executableIdentity.canonicalPath,
    args,
    cwd: cwdIdentity.canonicalPath,
    launch,
    runtimeProvenanceDigest,
    env: Object.entries(effectiveEnvironment.env)
      .sort(([left], [right]) => left.localeCompare(right)),
  } as const
  return {
    asset: canonicalAsset,
    cwdIdentity,
    executableIdentity,
    runtimeProvenanceDigest,
    entryArtifactIdentities,
    effectiveEnv: effectiveEnvironment.env,
    ...(effectiveEnvironment.controlledPath
      ? { controlledPath: effectiveEnvironment.controlledPath }
      : {}),
    digest: createBindingDigest({
      processDefinition,
      cwdIdentity,
      executableIdentity,
      entryArtifactIdentities,
      runtimeProvenanceDigest,
    }),
  }
}

export function assertHostMcpProcessDefinitionBinding(input: {
  asset: McpServerAsset
  workspacePath?: string | null
  expectedDigest?: string | null
  sessionId?: string
}) {
  if (!input.expectedDigest?.trim()) {
    throw new Error('mcp_process_definition_binding_required')
  }
  const current = bindHostMcpProcessDefinition(input.asset, input.workspacePath, input.sessionId)
  if (current.digest !== input.expectedDigest.trim()) {
    throw new Error('mcp_process_definition_binding_changed')
  }
  return current
}
