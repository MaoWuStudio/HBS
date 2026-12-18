// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { TextDecoder } from 'node:util'

import {
  HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  HBS_BUILT_IN_PERMISSION_PROFILE_IDS,
  HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
  HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  normalizeHbsCustomPermissionProfileId,
  type HbsPermissionProfileId,
  type HbsPermissionProfileSummary,
} from '@shared/permissions/permissionProfiles'
import type { HbsConfiguredNetworkPermissions } from '../../sandbox/network-permission-config'
import {
  normalizeHostCanonicalAbsolutePath,
  type HbsPermissionProfile
} from '../../sandbox/permission-profile'
import {
  compileHbsTrustedPermissionProfileCatalog,
  DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
  normalizeHbsPermissionProfileCatalog,
  resolveHbsTrustedPermissionProfileSemantics,
  type HbsPermissionProfileCatalog,
} from '../../sandbox/command-sandbox-profile-catalog'

export const HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION =
  'hbs-trusted-permission-profile-catalog-v1' as const

const catalogSnapshotBrand: unique symbol = Symbol('HbsTrustedPermissionProfileCatalogSnapshot')
const resolvedProfileBrand: unique symbol = Symbol('HbsTrustedResolvedPermissionProfile')
const issuedCatalogSnapshots = new WeakSet<object>()
const issuedResolvedProfiles = new WeakSet<object>()
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

export interface HbsTrustedCustomPermissionProfileSnapshot {
  readonly profileId: string
  readonly kind: 'custom'
  readonly description?: string
  readonly inheritanceClosure: readonly string[]
  readonly profileDigest: `sha256:${string}`
  readonly diagnostics: readonly string[]
}

export interface HbsTrustedPermissionProfileCatalogSnapshot {
  readonly [catalogSnapshotBrand]: true
  readonly schemaVersion: 1
  readonly compilerVersion: typeof HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION
  readonly source: Readonly<{
    readonly kind: 'built-in-default' | 'security-root-json'
    readonly catalogPath?: string
    readonly generation?: number
    readonly loadedAt?: string
  }>
  readonly catalogDigest: `sha256:${string}`
  readonly defaultProfileId: string
  readonly catalog: Readonly<HbsPermissionProfileCatalog>
  readonly customProfiles: Readonly<Record<string, Readonly<HbsTrustedCustomPermissionProfileSnapshot>>>
  /** Effective only for a config-derived implicit default `:workspace` selection. */
}

export interface HbsTrustedResolvedPermissionProfile {
  readonly [resolvedProfileBrand]: true
  readonly schemaVersion: 1
  readonly compilerVersion: typeof HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION
  readonly catalogDigest: `sha256:${string}`
  readonly profileId: string
  readonly profileKind: 'built-in' | 'custom'
  readonly description?: string
  readonly inheritanceClosure: readonly string[]
  readonly profileDigest: `sha256:${string}`
  readonly permissionProfile: Readonly<HbsPermissionProfile>
  readonly configuredNetworkProxyConfig: Readonly<HbsConfiguredNetworkPermissions>
  readonly policyCwd: string
  readonly workspaceRoots: readonly string[]
  readonly additionalWorkspaceRoots: readonly string[]
  readonly diagnostics: readonly string[]
  readonly resolutionDigest: `sha256:${string}`
}

export type HbsTrustedPermissionProfileCatalogUnavailableReason =
  | 'hbs_permission_profile_catalog_io_unavailable'
  | 'hbs_permission_profile_catalog_json_invalid'
  | 'hbs_permission_profile_catalog_invalid'

export type HbsTrustedPermissionProfileCatalogLoadResult =
  | Readonly<{
      status: 'ready'
      snapshot: Readonly<HbsTrustedPermissionProfileCatalogSnapshot>
    }>
  | Readonly<{
      status: 'unavailable'
      reasonCode: HbsTrustedPermissionProfileCatalogUnavailableReason
      details: readonly string[]
    }>

export type HbsTrustedPermissionProfileResolution =
  | Readonly<{
      status: 'ready'
      profile: Readonly<HbsTrustedResolvedPermissionProfile>
    }>
  | Readonly<{
      status: 'unavailable'
      reasonCode:
        | 'hbs_permission_profile_catalog_snapshot_invalid'
        | 'hbs_permission_profile_id_invalid'
        | 'hbs_permission_profile_not_found'
        | 'hbs_permission_profile_disallowed_by_requirements'
        | 'sandbox_permission_profile_catalog_invalid'
        | 'sandbox_permission_profile_invalid'
        | 'sandbox_policy_invalid_root'
      details: readonly string[]
    }>

function unavailable(
  reasonCode: HbsTrustedPermissionProfileCatalogUnavailableReason,
  details: readonly string[],
): HbsTrustedPermissionProfileCatalogLoadResult {
  return Object.freeze({ status: 'unavailable', reasonCode, details: Object.freeze([...details]) })
}

function resolutionUnavailable(
  reasonCode: Extract<HbsTrustedPermissionProfileResolution, { status: 'unavailable' }>['reasonCode'],
  details: readonly string[],
): HbsTrustedPermissionProfileResolution {
  return Object.freeze({ status: 'unavailable', reasonCode, details: Object.freeze([...details]) })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: false,
    writable: false,
  })
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number'
    || typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (!isRecord(value)) throw new Error('non_json_value')
  return `{${Object.keys(value).sort().map((key) => (
    `${JSON.stringify(key)}:${canonicalJson(value[key])}`
  )).join(',')}}`
}

function digest(value: unknown): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`
}

function isValidProfileId(value: string): boolean {
  return HBS_BUILT_IN_PERMISSION_PROFILE_IDS.includes(value as never)
    || (value.length > 0 && !value.includes('\0') && !value.startsWith(':'))
}

function createSnapshot(input: {
  readonly source: HbsTrustedPermissionProfileCatalogSnapshot['source']
  readonly catalog: Readonly<HbsPermissionProfileCatalog>
  readonly customProfiles: Readonly<Record<string, Readonly<HbsTrustedCustomPermissionProfileSnapshot>>>
}): Readonly<HbsTrustedPermissionProfileCatalogSnapshot> {
  const snapshot = Object.freeze({
    [catalogSnapshotBrand]: true as const,
    schemaVersion: 1 as const,
    compilerVersion: HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
    source: Object.freeze({ ...input.source }),
    catalogDigest: digest({
      compilerVersion: HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
      catalog: input.catalog,
    }),
    defaultProfileId: input.catalog.default_permissions,
    catalog: input.catalog,
    customProfiles: input.customProfiles,
  })
  issuedCatalogSnapshots.add(snapshot)
  return snapshot
}

export const DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT = createSnapshot({
  source: Object.freeze({ kind: 'built-in-default' }),
  catalog: DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
  customProfiles: Object.freeze({}),
})

function snapshotFromCatalog(input: Readonly<{
  catalog: Readonly<HbsPermissionProfileCatalog>
  source: HbsTrustedPermissionProfileCatalogSnapshot['source']
}>): HbsTrustedPermissionProfileCatalogLoadResult {
  const customProfiles: Record<string, Readonly<HbsTrustedCustomPermissionProfileSnapshot>> = {}
  for (const profileId of Object.keys(input.catalog.permissions).sort()) {
    const semantics = resolveHbsTrustedPermissionProfileSemantics({
      catalog: input.catalog,
      profileId,
    })
    if (semantics.status === 'invalid') {
      return unavailable('hbs_permission_profile_catalog_invalid', [
        `profile:${profileId}`,
        ...semantics.details,
      ])
    }
    setOwn(customProfiles, profileId, Object.freeze({
      profileId,
      kind: 'custom',
      ...(semantics.profile.description === undefined
        ? {}
        : { description: semantics.profile.description }),
      inheritanceClosure: semantics.inheritanceClosure,
      profileDigest: digest({
        compilerVersion: HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
        profileId,
        inheritanceClosure: semantics.inheritanceClosure,
        profile: semantics.profile,
      }),
      diagnostics: semantics.warnings,
    }))
  }
  if (!input.catalog.default_permissions.startsWith(':')
    && !Object.prototype.hasOwnProperty.call(customProfiles, input.catalog.default_permissions)) {
    return unavailable('hbs_permission_profile_catalog_invalid', ['default_profile_not_found'])
  }
  return Object.freeze({
    status: 'ready',
    snapshot: createSnapshot({
      source: input.source,
      catalog: input.catalog,
      customProfiles: Object.freeze(customProfiles),
    }),
  })
}

export function isIssuedHbsTrustedPermissionProfileCatalogSnapshot(
  value: unknown,
): value is Readonly<HbsTrustedPermissionProfileCatalogSnapshot> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedCatalogSnapshots.has(value as object)
    && (value as Partial<HbsTrustedPermissionProfileCatalogSnapshot>)[catalogSnapshotBrand] === true
}

export function isIssuedHbsTrustedResolvedPermissionProfile(
  value: unknown,
): value is Readonly<HbsTrustedResolvedPermissionProfile> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedResolvedProfiles.has(value as object)
    && (value as Partial<HbsTrustedResolvedPermissionProfile>)[resolvedProfileBrand] === true
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const normalized = path.normalize(value).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  }
  return normalize(left) === normalize(right)
}

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}

async function readCatalogFile(filePath: string): Promise<
  | Readonly<{ status: 'missing' }>
  | Readonly<{ status: 'ready'; text: string }>
  | Readonly<{ status: 'error'; detail: string }>
> {
  let bytes: Buffer
  try {
    bytes = await readFile(filePath)
  } catch (error) {
    return isEnoent(error)
      ? Object.freeze({ status: 'missing' })
      : Object.freeze({ status: 'error', detail: 'catalog_read_failed' })
  }
  try {
    return Object.freeze({ status: 'ready', text: UTF8_DECODER.decode(bytes) })
  } catch {
    return Object.freeze({ status: 'error', detail: 'catalog_utf8_invalid' })
  }
}

export async function loadHbsTrustedPermissionProfileCatalog(input: {
  readonly securityRoot: string
  readonly catalogPath: string
  readonly workspaceRoots: readonly string[]
  readonly generation?: number
  readonly loadedAt?: string
}): Promise<HbsTrustedPermissionProfileCatalogLoadResult> {
  const catalogPath = input.catalogPath
  const read = await readCatalogFile(catalogPath)
  if (read.status === 'missing') {
    return Object.freeze({
      status: 'ready',
      snapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
    })
  }
  if (read.status === 'error') {
    return unavailable('hbs_permission_profile_catalog_io_unavailable', [read.detail])
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(read.text)
  } catch {
    return unavailable('hbs_permission_profile_catalog_json_invalid', ['catalog_json_parse_failed'])
  }
  const catalog = normalizeHbsPermissionProfileCatalog(parsed)
  if (!catalog || !isValidProfileId(catalog.default_permissions)) {
    return unavailable('hbs_permission_profile_catalog_invalid', ['catalog_shape_invalid'])
  }

  return snapshotFromCatalog({
    source: Object.freeze({
      kind: 'security-root-json',
      catalogPath,
      ...(input.generation === undefined ? {} : { generation: input.generation }),
      ...(input.loadedAt === undefined ? {} : { loadedAt: input.loadedAt }),
    }),
    catalog,
  })
}

function canonicalWorkspaceRoots(
  values: readonly string[],
): readonly string[] | undefined {
  const output: string[] = []
  for (const value of values) {
    const normalized = normalizeHostCanonicalAbsolutePath(value)
    if (!normalized) return undefined
    if (!output.some((candidate) => samePath(candidate, normalized))) output.push(normalized)
  }
  return Object.freeze(output)
}

function builtInDescription(profileId: string): string | undefined {
  if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY) return 'Built-in read-only profile'
  if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE) return 'Built-in workspace-write profile'
  if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS) {
    return 'Built-in unrestricted host profile'
  }
  return undefined
}

function builtInProfileDigest(profileId: string): `sha256:${string}` {
  return digest({
    compilerVersion: HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
    builtInProfileId: profileId,
  })
}

function isProfileCompilable(
  snapshot: Readonly<HbsTrustedPermissionProfileCatalogSnapshot>,
  profileId: string,
): boolean {
  const compiled = compileHbsTrustedPermissionProfileCatalog({
    catalog: snapshot.catalog,
    policyCwd: process.platform === 'win32' ? 'C:\\' : '/',
    selectedProfileId: profileId,
  })
  return compiled.status === 'compiled'
}

export function describeHbsTrustedPermissionProfiles(
  snapshot: unknown,
): readonly Readonly<HbsPermissionProfileSummary>[] {
  if (!isIssuedHbsTrustedPermissionProfileCatalogSnapshot(snapshot)) return Object.freeze([])
  const builtIns = HBS_BUILT_IN_PERMISSION_PROFILE_IDS.map((profileId) => Object.freeze({
    profileId,
    kind: 'built-in' as const,
    ...(builtInDescription(profileId) === undefined
      ? {}
      : { description: builtInDescription(profileId) }),
    profileDigest: builtInProfileDigest(profileId),
    compilerVersion: HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
    selectable: profileId !== HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY
      && isProfileCompilable(snapshot, profileId),
    diagnostics: Object.freeze([]),
  }))
  const custom = Object.keys(snapshot.customProfiles).sort().map((profileId) => {
    const profile = snapshot.customProfiles[profileId]
    return Object.freeze({
      profileId: normalizeHbsCustomPermissionProfileId(profileId)!,
      kind: 'custom' as const,
      ...(profile.description === undefined ? {} : { description: profile.description }),
      profileDigest: profile.profileDigest,
      compilerVersion: HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
      selectable: isProfileCompilable(snapshot, profileId),
      diagnostics: profile.diagnostics,
    })
  })
  return Object.freeze([...builtIns, ...custom])
}

export function describeHbsTrustedPermissionProfile(
  snapshot: unknown,
  profileId: unknown,
): Readonly<HbsPermissionProfileSummary> | undefined {
  if (typeof profileId !== 'string') return undefined
  return describeHbsTrustedPermissionProfiles(snapshot).find((profile) => (
    profile.profileId === profileId
  ))
}

export function resolveHbsTrustedPermissionProfileForWorkspace(
  snapshot: unknown,
  input: Readonly<{
    profileId: string
    policyCwd: string
    workspaceRoots?: readonly string[]
    /** Stable legacy settings apply only while config implicitly selects its default profile. */
    selectionSource?: 'implicit-default' | 'explicit'
  }>,
): HbsTrustedPermissionProfileResolution {
  if (!isIssuedHbsTrustedPermissionProfileCatalogSnapshot(snapshot)) {
    return resolutionUnavailable(
      'hbs_permission_profile_catalog_snapshot_invalid',
      ['catalog_snapshot_not_exact_issued_object'],
    )
  }
  if (typeof input.profileId !== 'string' || !isValidProfileId(input.profileId)) {
    return resolutionUnavailable('hbs_permission_profile_id_invalid', ['profile_id_invalid'])
  }
  const customProfile = snapshot.customProfiles[input.profileId]
  const isBuiltIn = HBS_BUILT_IN_PERMISSION_PROFILE_IDS.includes(input.profileId as never)
  if (!isBuiltIn && !customProfile) {
    return resolutionUnavailable('hbs_permission_profile_not_found', ['profile_not_in_snapshot'])
  }
  const policyCwd = normalizeHostCanonicalAbsolutePath(input.policyCwd)
  if (!policyCwd) return resolutionUnavailable('sandbox_policy_invalid_root', ['policy_cwd_invalid'])
  const baseWorkspaceRoots = canonicalWorkspaceRoots(input.workspaceRoots ?? [policyCwd])
  if (!baseWorkspaceRoots || baseWorkspaceRoots.length === 0
    || !baseWorkspaceRoots.some((root) => samePath(root, policyCwd))) {
    return resolutionUnavailable('sandbox_policy_invalid_root', ['policy_cwd_not_main_workspace_root'])
  }
  const compilation = compileHbsTrustedPermissionProfileCatalog({
    catalog: snapshot.catalog,
    policyCwd,
    selectedProfileId: input.profileId,
  })
  if (compilation.status === 'invalid') {
    return resolutionUnavailable(compilation.reasonCode, compilation.details)
  }
  const additionalWorkspaceRoots = compilation.additionalWorkspaceRoots
  const workspaceRoots = canonicalWorkspaceRoots([
    ...baseWorkspaceRoots,
    ...additionalWorkspaceRoots,
  ])
  if (!workspaceRoots) return resolutionUnavailable('sandbox_policy_invalid_root', ['workspace_root_invalid'])
  const permissionProfile = compilation.permissionProfile
  const inheritanceClosure = customProfile?.inheritanceClosure ?? Object.freeze([input.profileId])
  const profileDigest = customProfile?.profileDigest ?? builtInProfileDigest(input.profileId)
  const description = customProfile?.description ?? builtInDescription(input.profileId)
  const profileWithoutDigest = {
    schemaVersion: 1 as const,
    compilerVersion: HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
    catalogDigest: snapshot.catalogDigest,
    profileId: input.profileId as HbsPermissionProfileId,
    profileKind: customProfile ? 'custom' as const : 'built-in' as const,
    ...(description === undefined ? {} : { description }),
    inheritanceClosure,
    profileDigest,
    permissionProfile,
    configuredNetworkProxyConfig: compilation.configuredNetworkProxyConfig,
    policyCwd,
    workspaceRoots,
    additionalWorkspaceRoots,
    diagnostics: compilation.warnings,
  }
  const profile = Object.freeze({
    [resolvedProfileBrand]: true as const,
    ...profileWithoutDigest,
    resolutionDigest: digest(profileWithoutDigest),
  })
  issuedResolvedProfiles.add(profile)
  return Object.freeze({ status: 'ready', profile })
}
