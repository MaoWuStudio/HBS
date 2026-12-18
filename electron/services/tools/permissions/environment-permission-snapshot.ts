// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import path from 'node:path'

import {
  HBS_BUILT_IN_PERMISSION_PROFILE_IDS,
  normalizeHbsCustomPermissionProfileId,
  type HbsPermissionProfileId,
} from '@shared/permissions/permissionProfiles'
import {
  normalizeHbsConfiguredNetworkPermissions,
  type HbsConfiguredNetworkPermissions,
} from '../../sandbox/network-permission-config'
import {
  compileHbsPermissionProfile,
  normalizeHostCanonicalAbsolutePath,
  normalizeRootsPreservingOrder,
  type HbsPermissionProfile,
} from '../../sandbox/permission-profile'

export const HBS_LOCAL_ENVIRONMENT_ID = 'local' as const
export const HBS_MAX_SELECTED_CAPABILITY_ROOTS = 256 as const

const environmentPermissionSnapshotBrand: unique symbol = Symbol(
  'environment-permission-snapshot',
)
const issuedEnvironmentPermissionSnapshots = new WeakSet<object>()

export interface HbsActivePermissionProfile {
  readonly id: HbsPermissionProfileId
  readonly extends?: HbsPermissionProfileId
}

export interface HbsPermissionProfileSnapshot {
  readonly permissionProfile: Readonly<HbsPermissionProfile>
  readonly activePermissionProfile?: Readonly<HbsActivePermissionProfile>
  readonly profileWorkspaceRoots: readonly string[]
  readonly profileDigest: `sha256:${string}`
}

export interface HbsSelectedCapabilityRoot {
  readonly id: string
  readonly location: Readonly<{
    readonly type: 'environment'
    readonly environmentId: string
    readonly path: string
  }>
}

export interface HbsEnvironmentShell {
  readonly program: string
  /** Arguments placed before the hook command string. */
  readonly args: readonly string[]
}

export interface HbsEnvironmentConfigSnapshot {
  readonly allowLoginShell: boolean
  readonly shell?: Readonly<HbsEnvironmentShell>
  readonly permissionProfile: Readonly<HbsPermissionProfileSnapshot>
  readonly selectedCapabilityRoots: readonly Readonly<HbsSelectedCapabilityRoot>[]
  readonly configuredNetworkProxyConfig: Readonly<HbsConfiguredNetworkPermissions>
  readonly networkProxyFeatureEnabled: boolean
  readonly credentialBroker?: Readonly<{
    readonly enabled: boolean
    readonly openaiBaseUrl?: string
  }>
}

export interface HbsEnvironmentPermissionSnapshot {
  readonly [environmentPermissionSnapshotBrand]: true
  readonly schemaVersion: 1
  readonly environmentId: string
  readonly configOrigin: 'thread' | 'owner'
  readonly cwd: string
  readonly workspaceRoots: readonly string[]
  readonly config: Readonly<HbsEnvironmentConfigSnapshot>
  /** Digest of the complete concrete profile plus its optional identity sidecar. */
  readonly environmentProfileDigest: `sha256:${string}`
  /** Digest of the whole attachment snapshot, including cwd and capability roots. */
  readonly environmentDigest: `sha256:${string}`
}

export interface HbsEnvironmentReadyConfigInput {
  readonly state: 'ready'
  readonly allowLoginShell: boolean
  readonly shell?: unknown
  readonly permissionProfile: unknown
  readonly activePermissionProfile?: unknown
  readonly profileWorkspaceRoots?: readonly unknown[]
  readonly selectedCapabilityRoots?: readonly unknown[]
  readonly configuredNetworkProxyConfig?: unknown
  readonly credentialBroker?: unknown
}

export interface HbsEnvironmentFromThreadConfigInput {
  readonly state: 'from_thread'
}

export interface HbsEnvironmentPendingConfigInput {
  readonly state: 'pending'
}

export interface HbsEnvironmentFailedConfigInput {
  readonly state: 'failed'
  readonly error: string
}

export interface HbsTurnEnvironmentSelectionInput {
  readonly environmentId: unknown
  readonly cwd: unknown
  readonly workspaceRoots: readonly unknown[]
  readonly config:
    | Readonly<HbsEnvironmentFromThreadConfigInput>
    | Readonly<HbsEnvironmentReadyConfigInput>
    | Readonly<HbsEnvironmentPendingConfigInput>
    | Readonly<HbsEnvironmentFailedConfigInput>
}

export interface HbsThreadEnvironmentConfigInput {
  readonly cwd: string
  readonly workspaceRoots: readonly string[]
  readonly permissionProfile: Readonly<HbsPermissionProfile>
  readonly activePermissionProfile?: Readonly<HbsActivePermissionProfile>
  readonly profileWorkspaceRoots?: readonly string[]
  readonly allowLoginShell: boolean
  readonly shell?: Readonly<HbsEnvironmentShell>
  readonly selectedCapabilityRoots?: readonly Readonly<HbsSelectedCapabilityRoot>[]
  readonly configuredNetworkProxyConfig?: unknown
  readonly networkProxyFeatureEnabled?: boolean
  readonly credentialBroker?: unknown
}

export type HbsEnvironmentPermissionSnapshotResolution =
  | Readonly<{
      status: 'ready'
      snapshot: Readonly<HbsEnvironmentPermissionSnapshot>
    }>
  | Readonly<{
      status: 'unavailable'
      reasonCode:
        | 'hbs_environment_selection_invalid'
        | 'hbs_environment_not_supported'
        | 'hbs_environment_workspace_not_supported'
        | 'hbs_environment_permission_profile_invalid'
        | 'hbs_environment_network_proxy_retired'
        | 'hbs_environment_configuration_pending'
        | 'hbs_environment_configuration_failed'
      details: readonly string[]
    }>

interface NormalizedConfig {
  readonly allowLoginShell: boolean
  readonly shell?: Readonly<HbsEnvironmentShell>
  readonly permissionProfile: Readonly<HbsPermissionProfile>
  readonly activePermissionProfile?: Readonly<HbsActivePermissionProfile>
  readonly profileWorkspaceRoots: readonly string[]
  readonly selectedCapabilityRoots: readonly Readonly<HbsSelectedCapabilityRoot>[]
  readonly configuredNetworkProxyConfig: Readonly<HbsConfiguredNetworkPermissions>
  readonly networkProxyFeatureEnabled: boolean
  readonly credentialBroker?: Readonly<{
    readonly enabled: boolean
    readonly openaiBaseUrl?: string
  }>
}

function unavailable(
  reasonCode: Extract<
    HbsEnvironmentPermissionSnapshotResolution,
    { status: 'unavailable' }
  >['reasonCode'],
  details: readonly string[] = [],
): HbsEnvironmentPermissionSnapshotResolution {
  return Object.freeze({
    status: 'unavailable',
    reasonCode,
    details: Object.freeze([...details]),
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function identity(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : undefined
}

function permissionProfileId(value: unknown): HbsPermissionProfileId | undefined {
  if (typeof value !== 'string') return undefined
  return HBS_BUILT_IN_PERMISSION_PROFILE_IDS.includes(value as never)
    ? value as HbsPermissionProfileId
    : normalizeHbsCustomPermissionProfileId(value) ?? undefined
}

function activePermissionProfile(value: unknown): Readonly<HbsActivePermissionProfile> | undefined {
  if (!isRecord(value)) return undefined
  const id = permissionProfileId(value.id)
  const extendsId = value.extends === undefined
    ? undefined
    : permissionProfileId(value.extends)
  if (!id || (value.extends !== undefined && !extendsId)) return undefined
  return Object.freeze({
    id,
    ...(extendsId ? { extends: extendsId } : {}),
  })
}

function normalizedRoots(values: readonly unknown[]): readonly string[] | undefined {
  if (!Array.isArray(values) || values.some((value) => typeof value !== 'string')) return undefined
  try {
    return normalizeRootsPreservingOrder(values as readonly string[])
  } catch {
    return undefined
  }
}

function samePath(left: string, right: string): boolean {
  return path.win32.normalize(left).toLowerCase() === path.win32.normalize(right).toLowerCase()
}

function normalizeSelectedCapabilityRoots(
  value: unknown,
  environmentId: string,
  platform: NodeJS.Platform,
): readonly Readonly<HbsSelectedCapabilityRoot>[] | undefined {
  if (!Array.isArray(value) || value.length > HBS_MAX_SELECTED_CAPABILITY_ROOTS) return undefined
  const seen = new Set<string>()
  const roots: Readonly<HbsSelectedCapabilityRoot>[] = []
  for (const entry of value) {
    if (!isRecord(entry) || !isRecord(entry.location)) return undefined
    const id = identity(entry.id)
    const locationEnvironmentId = identity(entry.location.environmentId)
    const locationPath = normalizeHostCanonicalAbsolutePath(entry.location.path, platform)
    if (
      !id
      || seen.has(id)
      || entry.location.type !== 'environment'
      || locationEnvironmentId !== environmentId
      || !locationPath
    ) return undefined
    seen.add(id)
    roots.push(Object.freeze({
      id,
      location: Object.freeze({
        type: 'environment' as const,
        environmentId,
        path: locationPath,
      }),
    }))
  }
  return Object.freeze(roots)
}

function normalizeCredentialBroker(value: unknown): Readonly<{
  enabled: boolean
  openaiBaseUrl?: string
}> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)
    || Object.keys(value).some((key) => key !== 'enabled' && key !== 'openaiBaseUrl')
    || typeof value.enabled !== 'boolean'
    || (value.openaiBaseUrl !== undefined
      && (typeof value.openaiBaseUrl !== 'string'
        || !value.openaiBaseUrl.trim()
        || /[\0\r\n]/u.test(value.openaiBaseUrl)))) return undefined
  return Object.freeze({
    enabled: value.enabled,
    ...(typeof value.openaiBaseUrl === 'string'
      ? { openaiBaseUrl: value.openaiBaseUrl.trim() }
      : {}),
  })
}

function normalizeEnvironmentShell(value: unknown): Readonly<HbsEnvironmentShell> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)
    || Object.keys(value).some((key) => key !== 'program' && key !== 'args')
    || typeof value.program !== 'string'
    || !value.program.trim()
    || value.program.includes('\0')
    || !Array.isArray(value.args)
    || value.args.some((argument) => typeof argument !== 'string' || argument.includes('\0'))) {
    return undefined
  }
  return Object.freeze({
    program: value.program,
    args: Object.freeze([...(value.args as string[])]),
  })
}

function normalizeConfig(
  input: Readonly<{
    allowLoginShell: unknown
    shell?: unknown
    permissionProfile: unknown
    activePermissionProfile?: unknown
    profileWorkspaceRoots?: readonly unknown[]
    selectedCapabilityRoots?: readonly unknown[]
    configuredNetworkProxyConfig?: unknown
    networkProxyFeatureEnabled: unknown
    credentialBroker?: unknown
  }>,
  environmentId: string,
  platform: NodeJS.Platform,
): NormalizedConfig | undefined {
  if (typeof input.allowLoginShell !== 'boolean') return undefined
  const shell = normalizeEnvironmentShell(input.shell)
  const compilation = compileHbsPermissionProfile(input.permissionProfile)
  if (compilation.status !== 'compiled') return undefined
  const active = input.activePermissionProfile === undefined
    ? undefined
    : activePermissionProfile(input.activePermissionProfile)
  if (input.activePermissionProfile !== undefined && !active) return undefined
  const profileWorkspaceRoots = normalizedRoots(input.profileWorkspaceRoots ?? [])
  const selectedCapabilityRoots = normalizeSelectedCapabilityRoots(
    input.selectedCapabilityRoots ?? [],
    environmentId,
    platform,
  )
  const configuredNetworkProxyConfigInput = normalizeHbsConfiguredNetworkPermissions(
    input.configuredNetworkProxyConfig ?? {},
  )
  const configuredNetworkProxyConfig = configuredNetworkProxyConfigInput
    ? configuredNetworkProxyConfigInput
    : undefined
  const credentialBroker = normalizeCredentialBroker(input.credentialBroker)
  if (
    !profileWorkspaceRoots
    || !selectedCapabilityRoots
    || !configuredNetworkProxyConfig
    || typeof input.networkProxyFeatureEnabled !== 'boolean'
    || (input.shell !== undefined && !shell)
    || (input.credentialBroker !== undefined && !credentialBroker)
  ) return undefined
  return Object.freeze({
    allowLoginShell: input.allowLoginShell,
    ...(shell ? { shell } : {}),
    permissionProfile: deepFreezeClone(compilation.permissionProfile),
    ...(active ? { activePermissionProfile: active } : {}),
    profileWorkspaceRoots,
    selectedCapabilityRoots,
    configuredNetworkProxyConfig: deepFreezeClone(configuredNetworkProxyConfig),
    networkProxyFeatureEnabled: input.networkProxyFeatureEnabled
      && compilation.permissionProfile.type !== 'disabled'
      && compilation.permissionProfile.network === 'enabled',
    ...(credentialBroker ? { credentialBroker } : {}),
  })
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => (
    `${JSON.stringify(key)}:${canonicalJson(record[key])}`
  )).join(',')}}`
}

function digest(value: unknown): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`
}

function deepFreezeClone<T>(value: T): Readonly<T> {
  if (value === null || typeof value !== 'object') return value
  const clone = Array.isArray(value)
    ? value.map((entry) => deepFreezeClone(entry))
    : Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => (
        [key, deepFreezeClone(entry)]
      )))
  return Object.freeze(clone) as Readonly<T>
}

function threadConfig(
  input: Readonly<HbsThreadEnvironmentConfigInput>,
  environmentId: string,
  platform: NodeJS.Platform,
): NormalizedConfig | undefined {
  return normalizeConfig({
    allowLoginShell: input.allowLoginShell,
    ...(input.shell ? { shell: input.shell } : {}),
    permissionProfile: input.permissionProfile,
    ...(input.activePermissionProfile
      ? { activePermissionProfile: input.activePermissionProfile }
      : {}),
    profileWorkspaceRoots: input.profileWorkspaceRoots ?? [],
    selectedCapabilityRoots: input.selectedCapabilityRoots ?? [],
    configuredNetworkProxyConfig: input.configuredNetworkProxyConfig ?? {},
    networkProxyFeatureEnabled: input.networkProxyFeatureEnabled ?? false,
    ...(input.credentialBroker === undefined ? {} : { credentialBroker: input.credentialBroker }),
  }, environmentId, platform)
}

/**
 * Main-private Environment attachment boundary. Local environments may bind
 * their own owner roots, including roots that differ from the thread workspace.
 * Remote execution is retired; stored non-local selections remain diagnostic data.
 */
export function issueHbsEnvironmentPermissionSnapshot(input: Readonly<{
  selection?: unknown
  threadConfig: Readonly<HbsThreadEnvironmentConfigInput>
  platform?: NodeJS.Platform
}>): HbsEnvironmentPermissionSnapshotResolution {
  const platform = input.platform ?? process.platform
  const threadCwd = normalizeHostCanonicalAbsolutePath(input.threadConfig.cwd, platform)
  const threadWorkspaceRoots = normalizedRoots(input.threadConfig.workspaceRoots)
  if (
    !threadCwd
    || !threadWorkspaceRoots
    || threadWorkspaceRoots.length === 0
  ) return unavailable('hbs_environment_selection_invalid', ['thread_environment_invalid'])

  const selection = input.selection === undefined
    ? Object.freeze({
        environmentId: HBS_LOCAL_ENVIRONMENT_ID,
        cwd: threadCwd,
        workspaceRoots: threadWorkspaceRoots,
        config: Object.freeze({ state: 'from_thread' as const }),
      })
    : input.selection
  if (!isRecord(selection) || !isRecord(selection.config)) {
    return unavailable('hbs_environment_selection_invalid')
  }
  const environmentId = identity(selection.environmentId)
  if (!environmentId) return unavailable('hbs_environment_selection_invalid')
  if (environmentId !== HBS_LOCAL_ENVIRONMENT_ID) {
    return unavailable('hbs_environment_not_supported', ['remote_environment_retired_use_local'])
  }
  const cwd = normalizeHostCanonicalAbsolutePath(selection.cwd, platform)
  const workspaceRoots = normalizedRoots(
    Array.isArray(selection.workspaceRoots) ? selection.workspaceRoots : [],
  )
  if (!cwd || !workspaceRoots || workspaceRoots.length === 0) {
    return unavailable('hbs_environment_selection_invalid')
  }
  if (selection.config.state === 'pending') {
    return unavailable('hbs_environment_configuration_pending', ['owner_configuration_pending'])
  }
  if (selection.config.state === 'failed') {
    return unavailable('hbs_environment_configuration_failed', [
      typeof selection.config.error === 'string' && selection.config.error.trim()
        ? selection.config.error.trim()
        : 'owner_configuration_failed',
    ])
  }

  const origin = selection.config.state === 'from_thread'
    ? 'thread' as const
    : selection.config.state === 'ready'
      ? 'owner' as const
      : undefined
  if (!origin) return unavailable('hbs_environment_selection_invalid')
  const config = origin === 'thread'
    ? threadConfig(input.threadConfig, environmentId, platform)
    : normalizeConfig({
        ...(selection.config as unknown as Readonly<HbsEnvironmentReadyConfigInput>),
        allowLoginShell: (selection.config as unknown as Readonly<HbsEnvironmentReadyConfigInput>).allowLoginShell,
        ...((selection.config as unknown as Readonly<HbsEnvironmentReadyConfigInput>).shell
          === undefined
          ? {}
          : {
              shell: (selection.config as unknown as Readonly<HbsEnvironmentReadyConfigInput>)
                .shell,
            }),
        configuredNetworkProxyConfig:
          (selection.config as unknown as Readonly<HbsEnvironmentReadyConfigInput>)
            .configuredNetworkProxyConfig ?? {},
        networkProxyFeatureEnabled: (input.threadConfig.networkProxyFeatureEnabled ?? false),
        ...((selection.config as unknown as Readonly<HbsEnvironmentReadyConfigInput>)
          .credentialBroker === undefined
          ? {}
          : {
              credentialBroker: (selection.config as unknown as Readonly<HbsEnvironmentReadyConfigInput>)
                .credentialBroker,
            }),
      }, environmentId, platform)
  if (!config) return unavailable('hbs_environment_permission_profile_invalid')
  if (config.networkProxyFeatureEnabled) {
    return unavailable('hbs_environment_network_proxy_retired', [
      'The managed network proxy has been retired. Select a network-restricted profile, or explicitly disable the legacy network_proxy setting before choosing direct network access. Saved configuration is preserved.',
    ])
  }

  const profileSemantic = Object.freeze({
    permissionProfile: config.permissionProfile,
    ...(config.activePermissionProfile
      ? { activePermissionProfile: config.activePermissionProfile }
      : {}),
    profileWorkspaceRoots: config.profileWorkspaceRoots,
  })
  const environmentProfileDigest = digest(profileSemantic)
  const permissionProfileSnapshot: HbsPermissionProfileSnapshot = Object.freeze({
    ...profileSemantic,
    profileDigest: environmentProfileDigest,
  })
  const environmentConfig: HbsEnvironmentConfigSnapshot = Object.freeze({
    allowLoginShell: config.allowLoginShell,
    ...(config.shell ? { shell: config.shell } : {}),
    permissionProfile: permissionProfileSnapshot,
    selectedCapabilityRoots: config.selectedCapabilityRoots,
    configuredNetworkProxyConfig: config.configuredNetworkProxyConfig,
    networkProxyFeatureEnabled: config.networkProxyFeatureEnabled,
    ...(config.credentialBroker ? { credentialBroker: config.credentialBroker } : {}),
  })
  const semantic = Object.freeze({
    schemaVersion: 1 as const,
    environmentId,
    configOrigin: origin,
    cwd,
    workspaceRoots,
    config: environmentConfig,
    environmentProfileDigest,
  })
  const snapshot: HbsEnvironmentPermissionSnapshot = Object.freeze({
    [environmentPermissionSnapshotBrand]: true as const,
    ...semantic,
    environmentDigest: digest(semantic),
  })
  issuedEnvironmentPermissionSnapshots.add(snapshot)
  return Object.freeze({ status: 'ready', snapshot })
}

export function isIssuedHbsEnvironmentPermissionSnapshot(
  value: unknown,
): value is Readonly<HbsEnvironmentPermissionSnapshot> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedEnvironmentPermissionSnapshots.has(value as object)
}

export function activeHbsEnvironmentProfileId(
  value: unknown,
  fallback: HbsPermissionProfileId,
): HbsPermissionProfileId {
  return isIssuedHbsEnvironmentPermissionSnapshot(value)
    ? value.config.permissionProfile.activePermissionProfile?.id ?? fallback
    : fallback
}
