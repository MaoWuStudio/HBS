// SPDX-License-Identifier: MPL-2.0
import { createHmac, randomBytes } from 'crypto'
import os from 'os'
import path from 'path'

import {
  materializeRuntimeCommandEffectiveSandboxProfile,
  type RuntimeCommandInvocation,
} from './runtime-command-invocation'
import type {
  RuntimeCommandEffectiveSandboxProfile,
} from '@shared/commands/runtimeCommandInvocation'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import {
  RUNTIME_COMMAND_RESOLVED_INVOCATION_SCHEMA_VERSION,
  type RuntimeCommandCwdAccess,
  type RuntimeCommandHostPathToolFamily,
  type RuntimeCommandNetworkPolicy,
  type RuntimeCommandNetworkPolicyHash,
  type RuntimeCommandResolvedCwd,
  type RuntimeCommandResolvedEnvironment,
  type RuntimeCommandResolvedExecutionSupportRoot,
  type RuntimeCommandResolvedHostPath,
  type RuntimeCommandResolvedInvocationPlan,
} from '@shared/commands/runtimeCommandResolvedInvocation'
import { isRuntimeCommandWindowsCommandLineWithinBudget } from './runtime-command-line-budget'
import {
  RUNTIME_COMMAND_HBS_RESTRICTED_MSYS_RUNTIME_MANAGED_ENVIRONMENT_KEYS,
  RUNTIME_COMMAND_HBS_RESTRICTED_RUNTIME_MANAGED_ENVIRONMENT_KEYS,
  classifyRuntimeCommandEnvironmentRef,
} from '@shared/commands/runtimeCommandEnvironmentPolicy'
import {
  isRuntimeCommandNetworkPolicyBinding,
  resolveRuntimeCommandNetworkPolicy,
} from '../../sandbox/command/runtime-command-network-policy'
import { inheritedEnvironmentValue, isProxyEnvironmentKey } from '../../sandbox/proxy-environment'
import {
  RUNTIME_COMMAND_FULL_ACCESS_SANITIZED_BASELINE_KEYS,
  resolveRuntimeCommandTargetTemporaryEnvironment,
} from './runtime-command-broker-environment'
import {
  buildHostPathDirectories,
  buildRuntimeCommandToolFamilyPathCatalog,
  isMsysProcessImage,
  mergeRuntimeCommandExecutionSupportRoots,
  resolveRuntimeCommandSpawn,
  type ExecutableResolverContext,
} from './runtime-command-executable-resolution'
import {
  boundedRuntimeCommandLabel as boundedLabel,
  isSameOrInsideRuntimeCommandPath as isSameOrInside,
  normalizeRuntimeCommandPathIdentity as normalizePathIdentity,
  readCanonicalRuntimeCommandWindowsRoot as readCanonicalWindowsRoot,
  readRuntimeCommandEnvironmentValue as readEnvironmentValue,
  readRuntimeCommandWindowsPathext,
} from './runtime-command-resolver-path-utils'
import {
  DEFAULT_RUNTIME_COMMAND_INVOCATION_RESOLVER_DEPENDENCIES as DEFAULT_DEPENDENCIES,
  type RuntimeCommandInvocationResolverDependencies,
} from './runtime-command-invocation-resolver-dependencies'

export type {
  RuntimeCommandInvocationResolverDependencies,
} from './runtime-command-invocation-resolver-dependencies'

const MAX_HOST_PATH_CHARS = 32_767
const MAX_ENVIRONMENT_VALUE_CHARS = 32_767
const PROCESS_ENVIRONMENT_HASH_KEY = randomBytes(32)
const REDACTED_ENVIRONMENT_VALUE = '[REDACTED]' as const
const UNSET_ENVIRONMENT_VALUE = '[UNSET]' as const
const RUNTIME_COMMAND_RESTRICTED_PRIVATE_BASELINE = Object.freeze({
  CI: '1',
  NO_COLOR: '1',
  FORCE_COLOR: '0',
})
const runtimeCommandBoundEnvironmentBaselines = new WeakMap<
  RuntimeCommandResolvedEnvironment,
  Readonly<Record<string, string>>
>()

export type RuntimeCommandInvocationResolutionReasonCode =
  | 'runtime_command_invocation_cwd_missing'
  | 'runtime_command_invocation_cwd_unavailable'
  | 'runtime_command_invocation_cwd_boundary_rejected'
  | 'runtime_command_invocation_executable_unsupported'
  | 'runtime_command_invocation_executable_path_escape'
  | 'runtime_command_invocation_executable_unavailable'
  | 'runtime_command_invocation_shell_unavailable'
  | 'runtime_command_invocation_batch_argument_unsafe'
  | 'runtime_command_invocation_environment_ref_injection_rejected'
  | 'runtime_command_invocation_environment_ref_sensitive_rejected'
  | 'runtime_command_invocation_environment_ref_not_host_managed'
  | 'runtime_command_invocation_environment_value_invalid'
  | 'runtime_command_invocation_environment_hash_key_invalid'
  | 'runtime_command_invocation_environment_changed'
  | 'runtime_command_invocation_host_path_unavailable'
  | 'runtime_command_invocation_host_path_unbounded'
  | 'runtime_command_invocation_argv_budget_exceeded'

const RUNTIME_COMMAND_HOST_PATH_TOOL_FAMILIES = new Set<RuntimeCommandHostPathToolFamily>([
  'powershell-shell',
  'cmd-shell',
  'git-bash-shell',
  'git',
  'node',
  'node-package',
  'python',
  'rust',
  'go',
  'dotnet',
  'generic',
])

export function isRuntimeCommandResolvedHostPathStructurallyBound(
  hostPath: RuntimeCommandResolvedHostPath,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (
    hostPath.policy !== 'host_path_v1'
    || !RUNTIME_COMMAND_HOST_PATH_TOOL_FAMILIES.has(hostPath.toolFamily)
    || hostPath.key !== (platform === 'win32' ? 'Path' : 'PATH')
    || hostPath.directories.length === 0
    || hostPath.value !== hostPath.directories.join(pathApi.delimiter)
    || hostPath.value.length > MAX_HOST_PATH_CHARS
    || hostPath.value.includes('\0')
    || (platform === 'win32' && (
      typeof hostPath.pathext !== 'string'
      || hostPath.pathext.length > MAX_ENVIRONMENT_VALUE_CHARS
      || hostPath.pathext.includes('\0')
    ))
    || (platform !== 'win32' && hostPath.pathext !== undefined)
  ) return false
  const seen = new Set<string>()
  for (let index = 0; index < hostPath.directories.length; index += 1) {
    const directory = hostPath.directories[index]
    if (
      !pathApi.isAbsolute(directory)
      || directory.includes('\0')
    ) return false
    const key = normalizePathIdentity(directory, platform)
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}

export type RuntimeCommandInvocationResolution =
  | { status: 'resolved'; plan: RuntimeCommandResolvedInvocationPlan }
  | {
      status: 'rejected'
      reasonCode: RuntimeCommandInvocationResolutionReasonCode
      message: string
    }

export type RuntimeCommandEnvironmentMaterialization =
  | {
      status: 'materialized'
      /**
       * Exact Host-bound execution baseline. It is a separate input to the
       * broker and must never be treated as caller-supplied environment.
       */
      baselineEnvironment: Readonly<Record<string, string>>
      /**
       * Only explicitly materialized Host-managed refs. Baseline-owned keys can
       * never enter this overlay.
       */
      additionalEnvironment: Readonly<Record<string, string>>
      /**
       * Removes values from both ephemeral maps. Node strings plus
       * JSON/OS/native spawn copies are transient and cannot be honestly
       * claimed as reliably zeroizable.
       */
      dispose(): void
    }
  | {
      status: 'rejected'
      reasonCode: RuntimeCommandInvocationResolutionReasonCode
      message: string
    }

export interface ResolveRuntimeCommandInvocationInput {
  invocation: RuntimeCommandInvocation
  toolExecutionContext: ToolExecutionContext
  cwdAccess?: RuntimeCommandCwdAccess
  sourceEnvironment?: NodeJS.ProcessEnv
  /** Exact Main-materialized target environment; never Provider/model input. */
  targetEnvironment?: Readonly<Record<string, string>>
  /** Optional Host key override, primarily for deterministic tests. */
  environmentHashKey?: Uint8Array
  platform?: NodeJS.Platform
  /** Host-owned discovery results. This must never be populated from Provider/model input. */
  hostExecutableCandidates?: Readonly<Record<string, readonly string[]>>
  /** Host-owned home directory; defaults to os.homedir(). */
  hostHomeDirectory?: string
  dependencies?: Partial<RuntimeCommandInvocationResolverDependencies>
}

type RejectedResolution = Extract<RuntimeCommandInvocationResolution, { status: 'rejected' }>

/**
 * Resolves a normalized model-visible invocation into a Host-owned spawn plan.
 * This module deliberately does not execute the plan or persist source
 * environment values. Executor integration is a separate control-plane step.
 */
export function resolveRuntimeCommandInvocation(
  input: ResolveRuntimeCommandInvocationInput,
): RuntimeCommandInvocationResolution {
  const environmentRefValidation = validateEnvironmentRefNames(input.invocation.environmentRefs)
  if (environmentRefValidation) return environmentRefValidation
  const platform = input.platform ?? process.platform
  const sourceEnvironment = input.sourceEnvironment ?? process.env
  const rawDependencies: RuntimeCommandInvocationResolverDependencies = {
    ...DEFAULT_DEPENDENCIES,
    ...input.dependencies,
  }
  const dependencies = rawDependencies
  const effectiveSandboxProfile = materializeRuntimeCommandEffectiveSandboxProfile(
    input.invocation.requestedSandboxProfile,
  )

  // A process working directory is a read/execution concern, not an implicit
  // write scope. Sandbox writable roots are materialized independently and
  // must never be inferred from cwd.
  const cwdAccess = input.cwdAccess ?? 'read'
  if (cwdAccess === 'write' && effectiveSandboxProfile === 'read-only') {
    return reject(
      'runtime_command_invocation_cwd_boundary_rejected',
      'A writable Command working directory requires a writable effective Sandbox profile.',
    )
  }
  const cwd = resolveCommandCwd({
    context: input.toolExecutionContext,
    requestedPath: input.invocation.cwd,
    access: cwdAccess,
    platform,
    dependencies,
  })
  if (cwd.status === 'rejected') return cwd

  const resolverContext: ExecutableResolverContext = {
    platform,
    sourceEnvironment,
    workspaceRoot: input.toolExecutionContext.workspaceRoot,
    hostExecutableCandidates: input.hostExecutableCandidates,
    hostHomeDirectory: input.hostHomeDirectory ?? os.homedir(),
    cwd: cwd.cwd,
    dependencies,
  }
  const spawn = resolveRuntimeCommandSpawn(input.invocation, resolverContext)
  if (spawn.status === 'rejected') return spawn
  if (
    platform === 'win32'
    && !isRuntimeCommandWindowsCommandLineWithinBudget(spawn.executablePath, spawn.argv)
  ) {
    return reject(
      'runtime_command_invocation_argv_budget_exceeded',
      'The resolved Windows command line exceeds the Host pre-spawn UTF-16 budget.',
    )
  }

  const hostPath = buildHostPath({
    platform,
    sourceEnvironment,
    workspaceRoot: input.toolExecutionContext.workspaceRoot,
    hostHomeDirectory: resolverContext.hostHomeDirectory,
    cwd: cwd.cwd,
    executablePath: spawn.executablePath,
    targetExecutablePath: spawn.targetExecutablePath,
    hostPathToolFamily: spawn.hostPathToolFamily,
    includeTargetExecutableDirectory: spawn.includeTargetExecutableDirectoryInPath,
    hostExecutableCandidates: resolverContext.hostExecutableCandidates,
    dependencies,
  })
  if (hostPath.status === 'rejected') return hostPath
  const executionSupportRoots = mergeRuntimeCommandExecutionSupportRoots([
    ...spawn.executionSupportRoots,
    ...hostPath.executionSupportRoots,
  ], platform)
  if (executionSupportRoots.status === 'rejected') return executionSupportRoots

  const environment = resolveEnvironmentRefs({
    refs: input.invocation.environmentRefs,
    sourceEnvironment,
    platform,
    hashKey: input.environmentHashKey ?? PROCESS_ENVIRONMENT_HASH_KEY,
    effectiveSandboxProfile,
    msysProcessImage: isMsysProcessImage(spawn.executablePath, platform),
    targetEnvironment: input.targetEnvironment,
    networkPolicy: resolveRuntimeCommandNetworkPolicy(effectiveSandboxProfile),
  })
  if (environment.status === 'rejected') return environment

  const plan: RuntimeCommandResolvedInvocationPlan = Object.freeze({
    schemaVersion: RUNTIME_COMMAND_RESOLVED_INVOCATION_SCHEMA_VERSION,
    shell: input.invocation.shell,
    effectiveSandboxProfile,
    cwd: cwd.cwd,
    executablePath: spawn.executablePath,
    targetExecutablePath: spawn.targetExecutablePath,
    executionSupportRoots: executionSupportRoots.roots,
    argv: Object.freeze([...spawn.argv]),
    hostPath: hostPath.hostPath,
    environment: environment.environment,
  })
  return { status: 'resolved', plan }
}

/**
 * Production Electron-Main resolver. Stable resolves the executable and PATH
 * for the current spawn without creating a pre-dispatch filesystem identity.
 */
export async function resolveRuntimeCommandInvocationAsync(
  input: ResolveRuntimeCommandInvocationInput,
): Promise<RuntimeCommandInvocationResolution> {
  return resolveRuntimeCommandInvocation(input)
}

/**
 * Re-resolves Host-managed, non-secret environment refs at the last possible
 * pre-spawn boundary. Sensitive and arbitrary Provider refs never enter a
 * plan, so this boundary cannot turn a Command execution into a credential
 * delegation.
 */
export function materializeRuntimeCommandEnvironmentForSpawn(input: {
  plan: RuntimeCommandResolvedInvocationPlan
  sourceEnvironment?: NodeJS.ProcessEnv
  environmentHashKey?: Uint8Array
  platform?: NodeJS.Platform
}): RuntimeCommandEnvironmentMaterialization {
  const sourceEnvironment = input.sourceEnvironment ?? process.env
  const platform = input.platform ?? process.platform
  const hashKey = input.environmentHashKey ?? PROCESS_ENVIRONMENT_HASH_KEY
  const networkPolicy = resolveRuntimeCommandNetworkPolicy(input.plan.effectiveSandboxProfile)
  if (
    !isRuntimeCommandNetworkPolicyBinding(input.plan.environment)
    || input.plan.environment.networkPolicy !== networkPolicy.networkPolicy
    || input.plan.environment.networkPolicyHash !== networkPolicy.networkPolicyHash
  ) {
    return reject(
      'runtime_command_invocation_environment_changed',
      'The Host Command network policy binding changed after invocation resolution; a new plan is required.',
    )
  }
  const boundBaseline = resolveBoundEnvironmentBaselineForMaterialization({
    environment: input.plan.environment,
    effectiveSandboxProfile: input.plan.effectiveSandboxProfile,
    platform,
    hashKey,
  })
  if (!boundBaseline) {
    return reject(
      'runtime_command_invocation_environment_changed',
      'The Host-bound Command environment baseline is unavailable; a new plan is required.',
    )
  }
  const resolved = resolveEnvironmentRefs({
    refs: input.plan.environment.requestedRefs,
    sourceEnvironment,
    platform,
    hashKey,
    effectiveSandboxProfile: input.plan.effectiveSandboxProfile,
    msysProcessImage: isMsysProcessImage(input.plan.executablePath, platform),
    boundBaseline,
    networkPolicy,
  })
  if (resolved.status === 'rejected') return resolved
  if (
    resolved.environment.environmentHash !== input.plan.environment.environmentHash
    || resolved.environment.runtimeManagedEntryKeys.length
      !== input.plan.environment.runtimeManagedEntryKeys.length
    || resolved.environment.runtimeManagedEntryKeys.some((key, index) => (
      key !== input.plan.environment.runtimeManagedEntryKeys[index]
    ))
  ) {
    return reject(
      'runtime_command_invocation_environment_changed',
      'Host environment refs changed after invocation resolution; a new plan is required.',
    )
  }
  const baselineEnvironment: Record<string, string> = { ...boundBaseline.values }
  const additionalEnvironment: Record<string, string> = {
    ...resolved.additionalMaterializedValues,
  }
  let disposed = false
  return {
    status: 'materialized',
    baselineEnvironment,
    additionalEnvironment,
    dispose() {
      if (disposed) return
      disposed = true
      for (const key of Object.keys(baselineEnvironment)) baselineEnvironment[key] = ''
      for (const key of Object.keys(additionalEnvironment)) additionalEnvironment[key] = ''
    },
  }
}

function resolveCommandCwd(input: {
  context: ToolExecutionContext
  requestedPath?: string
  access: RuntimeCommandCwdAccess
  platform: NodeJS.Platform
  dependencies: RuntimeCommandInvocationResolverDependencies
  requireDirectory?: boolean
}): { status: 'resolved'; cwd: RuntimeCommandResolvedCwd } | RejectedResolution {
  const requestedPath = input.requestedPath === undefined || input.requestedPath === ''
    ? input.context.workspaceRoot
    : input.requestedPath
  if (!requestedPath) {
    return reject(
      'runtime_command_invocation_cwd_missing',
      'Command execution requires an explicit cwd when no workspace root is available.',
    )
  }
  const pathApi = input.platform === 'win32' ? path.win32 : path.posix
  const workspaceRoot = input.context.workspaceRoot
  if (!workspaceRoot && !pathApi.isAbsolute(requestedPath)) {
    return reject(
      'runtime_command_invocation_cwd_missing',
      'Command execution requires an active workspace for a relative cwd.',
    )
  }
  const requestedAbsolutePath = pathApi.isAbsolute(requestedPath)
    ? pathApi.normalize(requestedPath)
    : pathApi.resolve(workspaceRoot!, requestedPath)
  const lexicallyInsideWorkspace = Boolean(
    workspaceRoot && isSameOrInside(requestedAbsolutePath, workspaceRoot, pathApi),
  )
  let resolved: ResolvedToolExecutionPath
  try {
    // Pass an absolute path into the shared authority resolver so Command
    // semantics neither trim the Provider value nor expand a leading `~`.
    resolved = input.dependencies.resolveCwd(input.context, requestedAbsolutePath, input.access)
  } catch (error) {
    return reject(
      'runtime_command_invocation_cwd_boundary_rejected',
      `Command cwd canonicalization failed at the Host path boundary: ${formatError(error)}`,
    )
  }
  if (input.requireDirectory !== false && !input.dependencies.isDirectory(resolved.absolutePath)) {
    return reject(
      'runtime_command_invocation_cwd_unavailable',
      'Command cwd must resolve canonically to an existing directory.',
    )
  }
  return {
    status: 'resolved',
    cwd: Object.freeze({
      absolutePath: resolved.absolutePath,
      access: input.access,
      location: resolved.insideWorkspace ? 'workspace' : 'external',
      insideWorkspace: resolved.insideWorkspace,
      lexicallyInsideWorkspace,
      scopeRoot: resolved.scopeRoot,
      scopeRelativePath: resolved.scopeRelativePath,
    }),
  }
}

/**
 * Resolves the exact Provider workdir before execution without selecting a
 * shell or executable. The launcher calls the full resolver again at the
 * spawn boundary and requires the target to still be a directory.
 */
export function resolveRuntimeCommandWorkingDirectory(input: {
  readonly context: ToolExecutionContext
  readonly requestedPath?: string
  readonly access?: RuntimeCommandCwdAccess
  readonly platform?: NodeJS.Platform
  readonly requireDirectory?: boolean
  readonly dependencies?: Partial<RuntimeCommandInvocationResolverDependencies>
}):
  | { status: 'resolved'; cwd: RuntimeCommandResolvedCwd }
  | RejectedResolution {
  return resolveCommandCwd({
    context: input.context,
    requestedPath: input.requestedPath,
    access: input.access ?? 'read',
    platform: input.platform ?? process.platform,
    dependencies: {
      ...DEFAULT_DEPENDENCIES,
      ...input.dependencies,
    },
    requireDirectory: input.requireDirectory,
  })
}

function buildHostPath(input: {
  platform: NodeJS.Platform
  sourceEnvironment: NodeJS.ProcessEnv
  workspaceRoot?: string
  hostHomeDirectory: string
  cwd: RuntimeCommandResolvedCwd
  executablePath: string
  targetExecutablePath: string
  hostPathToolFamily: RuntimeCommandHostPathToolFamily
  includeTargetExecutableDirectory: boolean
  hostExecutableCandidates?: Readonly<Record<string, readonly string[]>>
  dependencies: RuntimeCommandInvocationResolverDependencies
}): {
  status: 'resolved'
  hostPath: RuntimeCommandResolvedHostPath
  executionSupportRoots: readonly RuntimeCommandResolvedExecutionSupportRoot[]
} | RejectedResolution {
  const pathApi = input.platform === 'win32' ? path.win32 : path.posix
  const windowsPathext = input.platform === 'win32'
    ? readRuntimeCommandWindowsPathext(input.sourceEnvironment)
    : undefined
  if (input.platform === 'win32' && windowsPathext === undefined) {
    return reject(
      'runtime_command_invocation_host_path_unavailable',
      'Resolved Windows Command has no valid PATHEXT authority.',
    )
  }
  const resolverContext: ExecutableResolverContext = {
    platform: input.platform,
    sourceEnvironment: input.sourceEnvironment,
    workspaceRoot: input.workspaceRoot,
    hostExecutableCandidates: input.hostExecutableCandidates,
    hostHomeDirectory: input.hostHomeDirectory,
    cwd: input.cwd,
    dependencies: input.dependencies,
  }
  const inheritedPathDirectories = buildHostPathDirectories(resolverContext)
  const candidates: Array<{ path: string; source: string }> = [
    ...(input.includeTargetExecutableDirectory
      ? [
          { path: pathApi.dirname(input.targetExecutablePath), source: 'resolved-target' },
          { path: pathApi.dirname(input.executablePath), source: 'resolved-process-image' },
        ]
      : normalizePathIdentity(input.executablePath, input.platform)
          !== normalizePathIdentity(input.targetExecutablePath, input.platform)
        ? [{ path: pathApi.dirname(input.executablePath), source: 'resolved-process-image' }]
        : []),
    ...inheritedPathDirectories.map((directory) => ({
      path: directory,
      source: 'host-path',
    })),
  ]
  if (input.platform === 'win32') {
    const systemRoot = readCanonicalWindowsRoot(input.sourceEnvironment.SystemRoot)
      ?? readCanonicalWindowsRoot(input.sourceEnvironment.WINDIR)
    if (!systemRoot) {
      return reject(
        'runtime_command_invocation_host_path_unavailable',
        'Resolved Windows Command has no canonical SystemRoot authority.',
      )
    }
    candidates.push({ path: path.win32.join(systemRoot, 'System32'), source: 'windows-system32' })
  } else {
    candidates.push({ path: '/usr/bin', source: 'posix-system-bin' })
  }
  const familySupport = buildRuntimeCommandToolFamilyPathCatalog({
    context: resolverContext,
    toolFamily: input.hostPathToolFamily,
    resolvedExecutablePath: input.executablePath,
  })
  if (familySupport.status === 'rejected') return familySupport
  candidates.push(...familySupport.directories.map((directory) => ({
    path: directory,
    source: `${input.hostPathToolFamily}-catalog`,
  })))

  const directories: string[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (!candidate.path || !pathApi.isAbsolute(candidate.path)) continue
    const requested = pathApi.normalize(candidate.path)
    const normalized = input.dependencies.realpath(requested)
    if (
      !normalized
      || !pathApi.isAbsolute(normalized)
      || !input.dependencies.isDirectory(normalized)
    ) {
      return reject(
        'runtime_command_invocation_host_path_unavailable',
        `Resolved ${candidate.source} PATH authority is unavailable.`,
      )
    }
    const key = normalizePathIdentity(normalized, input.platform)
    if (seen.has(key)) continue
    seen.add(key)
    directories.push(normalized)
  }
  if (directories.length === 0) {
    return reject(
      'runtime_command_invocation_host_path_unavailable',
      'Resolved Command has no absolute Host PATH directory.',
    )
  }
  const value = directories.join(pathApi.delimiter)
  if (value.length > MAX_HOST_PATH_CHARS) {
    return reject(
      'runtime_command_invocation_host_path_unbounded',
      'Resolved Host PATH exceeds the character bound.',
    )
  }
  return {
    status: 'resolved',
    executionSupportRoots: familySupport.executionSupportRoots,
    hostPath: Object.freeze({
      policy: 'host_path_v1' as const,
      toolFamily: input.hostPathToolFamily,
      key: input.platform === 'win32' ? 'Path' : 'PATH',
      value,
      directories: Object.freeze(directories),
      ...(windowsPathext === undefined ? {} : { pathext: windowsPathext }),
    }),
  }
}

interface RuntimeCommandBoundEnvironmentBaseline {
  descriptor: RuntimeCommandResolvedEnvironment['baseline']
  values: Readonly<Record<string, string>>
}

function captureRuntimeCommandEnvironmentBaseline(input: {
  effectiveSandboxProfile: RuntimeCommandEffectiveSandboxProfile
  sourceEnvironment: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  hashKey: Uint8Array
  targetEnvironment?: Readonly<Record<string, string>>
}): RuntimeCommandBoundEnvironmentBaseline | null {
  const kind = input.targetEnvironment
    ? 'shell-environment-policy' as const
    : input.effectiveSandboxProfile === 'full-access'
      ? 'full-access-sanitized-host-profile' as const
      : 'restricted-private-profile' as const
  const values: Record<string, string> = {}
  if (kind === 'shell-environment-policy') {
    const seen = new Set<string>()
    for (const [key, value] of Object.entries(input.targetEnvironment ?? {})) {
      if (
        !key
        || key.length > 256
        || /[=\0\r\n]/.test(key)
        || value.length > MAX_ENVIRONMENT_VALUE_CHARS
        || value.includes('\0')
      ) return null
      const identity = input.platform === 'win32' ? key.toUpperCase() : key
      if (seen.has(identity)) return null
      seen.add(identity)
      values[key] = value
    }
  } else if (kind === 'restricted-private-profile') {
    Object.assign(values, RUNTIME_COMMAND_RESTRICTED_PRIVATE_BASELINE)
    if (input.effectiveSandboxProfile === 'workspace-write') {
      Object.assign(
        values,
        resolveRuntimeCommandTargetTemporaryEnvironment(
          input.sourceEnvironment,
          input.platform,
        ).environment,
      )
    }
  } else {
    for (const key of RUNTIME_COMMAND_FULL_ACCESS_SANITIZED_BASELINE_KEYS) {
      if (input.platform === 'win32' && isProxyEnvironmentKey(key) && key !== key.toUpperCase()) continue
      const raw = readEnvironmentValue(input.sourceEnvironment, key, input.platform)
      const value = raw === undefined ? undefined : inheritedEnvironmentValue(key, raw)
      if (value === undefined) continue
      if (value.length > MAX_ENVIRONMENT_VALUE_CHARS || value.includes('\0')) return null
      values[key] = value
    }
  }
  const frozenValues = Object.freeze({ ...values })
  return Object.freeze({
    descriptor: createRuntimeCommandEnvironmentBaselineDescriptor({
      kind,
      values: frozenValues,
      hashKey: input.hashKey,
    }),
    values: frozenValues,
  })
}

function createRuntimeCommandEnvironmentBaselineDescriptor(input: {
  kind: RuntimeCommandResolvedEnvironment['baseline']['kind']
  values: Readonly<Record<string, string>>
  hashKey: Uint8Array
}): RuntimeCommandResolvedEnvironment['baseline'] {
  const entryKeys = Object.keys(input.values).sort((left, right) => left.localeCompare(right))
  const hmac = createHmac('sha256', input.hashKey)
  hmac.update('hbs-runtime-command-environment-baseline-v1\0')
  hmac.update(input.kind)
  hmac.update('\0')
  for (const key of entryKeys) {
    const value = input.values[key]!
    hmac.update(key)
    hmac.update('\0')
    hmac.update(String(Buffer.byteLength(value, 'utf8')))
    hmac.update('\0')
    hmac.update(value)
    hmac.update('\0')
  }
  return Object.freeze({
    schemaVersion: 1 as const,
    kind: input.kind,
    entryKeys: Object.freeze(entryKeys),
    entriesDigest: `hmac-sha256:${hmac.digest('hex')}`,
  })
}

function resolveBoundEnvironmentBaselineForMaterialization(input: {
  environment: RuntimeCommandResolvedEnvironment
  effectiveSandboxProfile: RuntimeCommandEffectiveSandboxProfile
  platform: NodeJS.Platform
  hashKey: Uint8Array
}): RuntimeCommandBoundEnvironmentBaseline | null {
  const expectedLegacyKind = input.effectiveSandboxProfile === 'full-access'
    ? 'full-access-sanitized-host-profile' as const
    : 'restricted-private-profile' as const
  const expectedKind = input.environment.baseline.kind === 'shell-environment-policy'
    ? 'shell-environment-policy' as const
    : expectedLegacyKind
  if (
    input.environment.baseline?.schemaVersion !== 1
    || input.environment.baseline.kind !== expectedKind
    || !Array.isArray(input.environment.baseline.entryKeys)
    || !/^hmac-sha256:[a-f0-9]{64}$/.test(input.environment.baseline.entriesDigest)
  ) return null
  let values = runtimeCommandBoundEnvironmentBaselines.get(input.environment)
  if (!values && expectedKind === 'restricted-private-profile') {
    values = RUNTIME_COMMAND_RESTRICTED_PRIVATE_BASELINE
  }
  if (!values) return null
  const canonical = createRuntimeCommandEnvironmentBaselineDescriptor({
    kind: expectedKind,
    values,
    hashKey: input.hashKey,
  })
  if (
    canonical.entriesDigest !== input.environment.baseline.entriesDigest
    || canonical.entryKeys.length !== input.environment.baseline.entryKeys.length
    || canonical.entryKeys.some((key, index) => key !== input.environment.baseline.entryKeys[index])
  ) return null
  return Object.freeze({
    descriptor: input.environment.baseline,
    values,
  })
}

/**
 * Returns a clone of the Host-bound baseline for spawn preparation.
 * Full-access baselines are available only for the original in-memory plan;
 * serializing/copying a plan cannot recreate or widen this authority.
 */
export function readRuntimeCommandBoundEnvironmentBaseline(input: {
  plan: RuntimeCommandResolvedInvocationPlan
  platform?: NodeJS.Platform
  environmentHashKey?: Uint8Array
}): Readonly<Record<string, string>> | undefined {
  const baseline = resolveBoundEnvironmentBaselineForMaterialization({
    environment: input.plan.environment,
    effectiveSandboxProfile: input.plan.effectiveSandboxProfile,
    platform: input.platform ?? process.platform,
    hashKey: input.environmentHashKey ?? PROCESS_ENVIRONMENT_HASH_KEY,
  })
  return baseline ? Object.freeze({ ...baseline.values }) : undefined
}

function resolveEnvironmentRefs(input: {
  refs: readonly string[]
  sourceEnvironment: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  hashKey: Uint8Array
  effectiveSandboxProfile: RuntimeCommandEffectiveSandboxProfile
  msysProcessImage: boolean
  targetEnvironment?: Readonly<Record<string, string>>
  boundBaseline?: Readonly<{
    descriptor: RuntimeCommandResolvedEnvironment['baseline']
    values: Readonly<Record<string, string>>
  }>
  networkPolicy: Readonly<{
    networkPolicy: RuntimeCommandNetworkPolicy
    networkPolicyHash: RuntimeCommandNetworkPolicyHash
  }>
}): {
  status: 'resolved'
  environment: RuntimeCommandResolvedEnvironment
  /** Explicit, non-baseline values used only by the pre-spawn materializer. */
  additionalMaterializedValues: Readonly<Record<string, string>>
} | RejectedResolution {
  if (input.hashKey.byteLength < 16) {
    return reject(
      'runtime_command_invocation_environment_hash_key_invalid',
      'Host environment HMAC key must contain at least 16 bytes.',
    )
  }
  const baseline = input.boundBaseline ?? captureRuntimeCommandEnvironmentBaseline({
    effectiveSandboxProfile: input.effectiveSandboxProfile,
    sourceEnvironment: input.sourceEnvironment,
    platform: input.platform,
    hashKey: input.hashKey,
    targetEnvironment: input.targetEnvironment,
  })
  if (!baseline) {
    return reject(
      'runtime_command_invocation_environment_value_invalid',
      'The Host Command environment baseline contains an invalid value.',
    )
  }
  const refValidation = validateEnvironmentRefNames(input.refs)
  if (refValidation) return refValidation

  const requestedRefs = [...input.refs]
  const presentRefs: string[] = []
  const missingRefs: string[] = []
  const redactedValues: Record<string, typeof REDACTED_ENVIRONMENT_VALUE | typeof UNSET_ENVIRONMENT_VALUE> = {}
  const additionalMaterializedValues: Record<string, string> = {}
  const hashEntries: Array<{ name: string; present: boolean; value: string }> = []
  for (const ref of requestedRefs) {
    const baselineValue = readEnvironmentValue(baseline.values, ref, input.platform)
    if (baselineValue !== undefined) {
      presentRefs.push(ref)
      redactedValues[ref] = REDACTED_ENVIRONMENT_VALUE
      hashEntries.push({ name: ref, present: true, value: baselineValue })
      continue
    }
    const value = readEnvironmentValue(input.sourceEnvironment, ref, input.platform)
    if (value !== undefined && (value.length > MAX_ENVIRONMENT_VALUE_CHARS || value.includes('\0'))) {
      return reject(
        'runtime_command_invocation_environment_value_invalid',
        `Environment ref "${boundedLabel(ref)}" resolved to an invalid Host value.`,
      )
    }
    if (value === undefined) {
      missingRefs.push(ref)
      redactedValues[ref] = UNSET_ENVIRONMENT_VALUE
      hashEntries.push({ name: ref, present: false, value: '' })
    } else {
      presentRefs.push(ref)
      redactedValues[ref] = REDACTED_ENVIRONMENT_VALUE
      additionalMaterializedValues[ref] = value
      hashEntries.push({ name: ref, present: true, value })
    }
  }
  hashEntries.sort((left, right) => left.name.localeCompare(right.name))
  const hmac = createHmac('sha256', input.hashKey)
  hmac.update('hbs-runtime-command-environment-v1\0')
  for (const entry of hashEntries) {
    hmac.update(entry.name)
    hmac.update('\0')
    hmac.update(entry.present ? '1' : '0')
    hmac.update('\0')
    if (entry.present) {
      hmac.update(String(Buffer.byteLength(entry.value, 'utf8')))
      hmac.update('\0')
      hmac.update(entry.value)
    }
    hmac.update('\0')
  }
  const environment: RuntimeCommandResolvedEnvironment = Object.freeze({
    baseline: baseline.descriptor,
    runtimeManagedEntryKeys: Object.freeze(
      input.platform === 'win32' && input.effectiveSandboxProfile !== 'full-access'
        ? input.msysProcessImage
          ? [...RUNTIME_COMMAND_HBS_RESTRICTED_MSYS_RUNTIME_MANAGED_ENVIRONMENT_KEYS]
          : [...RUNTIME_COMMAND_HBS_RESTRICTED_RUNTIME_MANAGED_ENVIRONMENT_KEYS]
        : [],
    ),
    requestedRefs: Object.freeze(requestedRefs),
    presentRefs: Object.freeze(presentRefs),
    missingRefs: Object.freeze(missingRefs),
    redactedValues: Object.freeze(redactedValues),
    environmentHash: `hmac-sha256:${hmac.digest('hex')}`,
    networkPolicy: input.networkPolicy.networkPolicy,
    networkPolicyHash: input.networkPolicy.networkPolicyHash,
  })
  runtimeCommandBoundEnvironmentBaselines.set(environment, baseline.values)
  return {
    status: 'resolved',
    environment,
    additionalMaterializedValues: Object.freeze(additionalMaterializedValues),
  }
}

function validateEnvironmentRefNames(refs: readonly string[]): RejectedResolution | null {
  for (const ref of refs) {
    const refClass = classifyRuntimeCommandEnvironmentRef(ref)
    if (refClass === 'forbidden_injection') {
      return reject(
        'runtime_command_invocation_environment_ref_injection_rejected',
        `Environment ref "${boundedLabel(ref)}" controls process loading, executable resolution, config, or network routing and cannot be delegated.`,
      )
    }
    if (refClass === 'sensitive_rejected') {
      return reject(
        'runtime_command_invocation_environment_ref_sensitive_rejected',
        `Sensitive environment ref "${boundedLabel(ref)}" cannot be delegated to Command execution.`,
      )
    }
    if (refClass === 'host_unmanaged') {
      return reject(
        'runtime_command_invocation_environment_ref_not_host_managed',
        `Environment ref "${boundedLabel(ref)}" is not in the Host-managed non-secret allowlist.`,
      )
    }
  }
  return null
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function reject(
  reasonCode: RuntimeCommandInvocationResolutionReasonCode,
  message: string,
): RejectedResolution {
  return { status: 'rejected', reasonCode, message }
}
