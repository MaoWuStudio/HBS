// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../host/platform-composition'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { AssetInventoryEntry, PromptModuleAsset } from '@shared/assets/assetContracts'
import type { PromptModuleSourcePage, PromptModuleSourceRequest, PromptModuleSourceScope } from '@shared/assets/promptModuleSource'
import { createUserProfilePromptModule, readUserProfile, USER_PROFILE_MODULE_ID } from '@shared/agents/userProfile'
import { defaultPromptModuleAssets } from '@shared/prompts/defaultPromptModules'
import { loadConfig } from '../config/config-store'
import { resolveLegacyAppBaseDir, resolveProfileAssetRoot } from '../workspace/local-space/local-space'
import type { AssetScannerRestrictedReadAuthority } from '../workspace/assets/asset-scanner'
import {
  readSelectedPromptModules,
  readSelectedPromptModulesInBackground,
  promptModuleResolutionErrors,
  type PromptModuleBodyReadResult,
} from './selected-prompt-modules'
import { createMainOwnedWorkspaceAssetScanLease } from '../workspace/assets/workspace-asset-scan-authority'
import { WorkspaceRegistryService } from '../workspace/registry/workspace-registry-service'
import { resolveCurrentMainProvisionedSessionWorktreeBinding } from '../tools/permissions/session-workspace-root-selection'
import { createChatWorkspaceAssetAuthorityIssuer } from '../chat/dispatch/chat-workspace-execution-context'
import { readPromptModuleEntryContent } from './prompt-module-content'
import { readPluginPromptModules } from './plugin-prompt-inventory'

const PAGE_LENGTH = 64 * 1024
type Entry = AssetInventoryEntry<PromptModuleAsset>
type Catalog = {
  entries: Entry[]
  profileRoot: string
  workspaceAuthority?: AssetScannerRestrictedReadAuthority
  errors: ReturnType<typeof readSelectedPromptModules>['errors']
  bodiesByManifestPath?: Readonly<Record<string, PromptModuleBodyReadResult>>
}
const { absoluteKey: normalizePath } = workspacePlatform
function scopeOf(entry: Entry): PromptModuleSourceScope { return entry.manifestPath.startsWith('builtin://') ? 'builtin' : entry.scope }

function sourceKind(entry: Entry): PromptModuleSourcePage['sourceKind'] {
  if (entry.manifestPath === 'config://user-profile') return 'user-profile'
  return entry.manifestPath.startsWith('plugin-prompt://') || typeof entry.asset.inlineContent !== 'string' ? 'file' : 'inline'
}

function resolveEntryContent(entry: Entry, catalog: Catalog): string {
  if (typeof entry.asset.inlineContent === 'string') return entry.asset.inlineContent
  if (entry.scope === 'profile' && entry.asset.contentRef && catalog.bodiesByManifestPath && Object.prototype.hasOwnProperty.call(catalog.bodiesByManifestPath, entry.manifestPath)) {
    const preRead = catalog.bodiesByManifestPath[entry.manifestPath]!
    if (preRead.error !== undefined) throw new Error(preRead.error)
    return preRead.content ?? ''
  }
  return readPromptModuleEntryContent(entry, catalog)
}

function appendUserProfileEntry(value: unknown, entries: Entry[], errors: Catalog['errors']) {
  try {
    const user = createUserProfilePromptModule(readUserProfile(value), { includeEmpty: true })
    if (user) entries.push(user)
  } catch (error) {
    errors.push({ assetId: USER_PROFILE_MODULE_ID, scope: 'profile', kind: 'prompt-module',
      manifestPath: 'config://user-profile', message: String(error) })
  }
}

function appendPackageEntries(ids: readonly string[], entries: Entry[], errors: Catalog['errors']) {
  const selected = new Set(ids.filter(id => id.startsWith('plugin-prompt:')))
  if (!selected.size) return
  const result = readPluginPromptModules(id => selected.has(id))
  entries.push(...result.assets)
  errors.push(...result.errors.filter(issue => issue.assetId !== undefined))
}

async function withCatalogAsync<T>(
  input: Pick<PromptModuleSourceRequest, 'workspacePath' | 'sessionId' | 'scope'> & { ids: readonly string[]; includeBodies?: boolean },
  read: (catalog: Catalog) => T | Promise<T>,
  allowUnavailableWorkspace = false,
): Promise<T> {
  const config = loadConfig()
  const profileRoot = resolveProfileAssetRoot({ config: config.localSpace, legacyBaseDir: resolveLegacyAppBaseDir() })
  const entries: Entry[] = defaultPromptModuleAssets.map((asset) => ({ scope: 'profile', kind: 'prompt-module', manifestPath: `builtin://prompt-modules/${asset.id}`, asset }))
  const profile = await readSelectedPromptModulesInBackground({
    profileRoot,
    scopes: ['profile'],
    ids: input.ids,
    includeBodies: input.includeBodies === true,
  })
  const errors = [...profile.errors]
  entries.push(...profile.entries)
  let lease: ReturnType<typeof createMainOwnedWorkspaceAssetScanLease> | undefined
  try {
    if (input.workspacePath && (input.scope === undefined || input.scope === 'workspace')) {
      try {
        const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison: normalizePath })
        const binding = input.sessionId ? resolveCurrentMainProvisionedSessionWorktreeBinding(input.sessionId) : undefined
        const issuer = binding && normalizePath(binding.canonicalPath) === normalizePath(input.workspacePath) ? createChatWorkspaceAssetAuthorityIssuer({ binding, sessionId: input.sessionId! }) : undefined
        lease = createMainOwnedWorkspaceAssetScanLease({ workspacePath: input.workspacePath, sessionId: input.sessionId, issueWorkspaceAuthority: issuer, loadWorkspaces: () => registry.loadWorkspaces() })
        const workspace = await readSelectedPromptModulesInBackground({
          profileRoot,
          scopes: ['workspace'],
          ids: input.ids,
          workspaceAuthority: lease.authority,
        })
        entries.push(...workspace.entries)
        errors.push(...workspace.errors)
      } catch (error) { lease?.release(); lease = undefined; if (!allowUnavailableWorkspace) throw error }
    }
    if (input.ids.includes(USER_PROFILE_MODULE_ID)) appendUserProfileEntry(config.userProfile, entries, errors)
    appendPackageEntries(input.ids, entries, errors)
    return await read({ entries, profileRoot, workspaceAuthority: lease?.authority, errors, bodiesByManifestPath: profile.bodiesByManifestPath })
  } finally { lease?.release() }
}

function withCatalog<T>(input: Pick<PromptModuleSourceRequest, 'workspacePath' | 'sessionId' | 'scope'> & { ids: readonly string[] }, read: (catalog: Catalog) => T, allowUnavailableWorkspace = false): T {
  const config = loadConfig()
  const profileRoot = resolveProfileAssetRoot({ config: config.localSpace, legacyBaseDir: resolveLegacyAppBaseDir() })
  const entries: Entry[] = defaultPromptModuleAssets.map((asset) => ({ scope: 'profile', kind: 'prompt-module', manifestPath: `builtin://prompt-modules/${asset.id}`, asset }))
  const profile = readSelectedPromptModules({ profileRoot, scopes: ['profile'], ids: input.ids })
  const errors = profile.errors
  entries.push(...profile.entries)
  let lease: ReturnType<typeof createMainOwnedWorkspaceAssetScanLease> | undefined
  try {
    if (input.workspacePath && (input.scope === undefined || input.scope === 'workspace')) {
      try {
        const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison: normalizePath })
        const binding = input.sessionId ? resolveCurrentMainProvisionedSessionWorktreeBinding(input.sessionId) : undefined
        const issuer = binding && normalizePath(binding.canonicalPath) === normalizePath(input.workspacePath) ? createChatWorkspaceAssetAuthorityIssuer({ binding, sessionId: input.sessionId! }) : undefined
        lease = createMainOwnedWorkspaceAssetScanLease({ workspacePath: input.workspacePath, sessionId: input.sessionId, issueWorkspaceAuthority: issuer, loadWorkspaces: () => registry.loadWorkspaces() })
        const workspace = readSelectedPromptModules({ profileRoot, scopes: ['workspace'], ids: input.ids, workspaceAuthority: lease.authority })
        entries.push(...workspace.entries); errors.push(...workspace.errors)
      } catch (error) { lease?.release(); lease = undefined; if (!allowUnavailableWorkspace) throw error }
    }
    if (input.ids.includes(USER_PROFILE_MODULE_ID)) appendUserProfileEntry(config.userProfile, entries, errors)
    appendPackageEntries(input.ids, entries, errors)
    return read({ entries, profileRoot, workspaceAuthority: lease?.authority, errors })
  } finally { lease?.release() }
}

function requireRequest(input: unknown): PromptModuleSourceRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('prompt_module_source_request_invalid')
  const value = input as Record<string, unknown>
  if (Object.keys(value).some((key) => !['id', 'scope', 'workspacePath', 'sessionId', 'offset', 'expectedRevision'].includes(key))
    || typeof value.id !== 'string' || !value.id.trim()
    || (value.scope !== undefined && (typeof value.scope !== 'string' || !['system', 'profile', 'workspace', 'builtin'].includes(value.scope)))
    || (value.workspacePath !== undefined && value.workspacePath !== null && (typeof value.workspacePath !== 'string' || !path.isAbsolute(value.workspacePath)))
    || (value.sessionId !== undefined && value.sessionId !== null && (typeof value.sessionId !== 'string' || !value.sessionId.trim()))
    || (value.offset !== undefined && (!Number.isSafeInteger(value.offset) || Number(value.offset) < 0))
    || (value.expectedRevision !== undefined && (typeof value.expectedRevision !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(value.expectedRevision)))
    || (Number(value.offset) > 0 && value.expectedRevision === undefined)) throw new Error('prompt_module_source_request_invalid')
  if (value.scope === 'workspace' && !value.workspacePath) throw new Error('prompt_module_source_workspace_required')
  return { id: value.id, scope: value.scope as PromptModuleSourceRequest['scope'], workspacePath: value.workspacePath as string | null | undefined, sessionId: value.sessionId as string | null | undefined, offset: value.offset as number | undefined, expectedRevision: value.expectedRevision as string | undefined }
}

function selectEntry(catalog: Catalog, input: PromptModuleSourceRequest): Entry {
  const entry = catalog.entries.filter((candidate) => candidate.asset.id === input.id && (input.scope === undefined || scopeOf(candidate) === input.scope)).at(-1)
  const scopeErrors = input.scope === undefined ? catalog.errors : catalog.errors.filter(error => error.scope === input.scope)
  const resolutionErrors = promptModuleResolutionErrors(input.id, entry, scopeErrors)
  if (resolutionErrors.length) throw new Error(`prompt_module_source_unavailable: ${input.id}: ${resolutionErrors.map(error => error.message).join('; ')}`)
  if (!entry) throw new Error(`prompt_module_source_not_found: ${input.id}`)
  return entry
}

/** Fresh ID/scope selection and exact revision checks on each page; disabled modules remain readable. */
function withSelectedSource<T>(payload: unknown, read: (entry: Entry, content: string, revision: string, input: PromptModuleSourceRequest) => T): T {
  const input = requireRequest(payload)
  return withCatalog({ ...input, ids: [input.id] }, (catalog) => {
    const entry = selectEntry(catalog, input)
    const content = readPromptModuleEntryContent(entry, catalog)
    const revision = `sha256:${createHash('sha256').update(JSON.stringify([scopeOf(entry), entry.manifestPath, entry.asset])).update('\0').update(content).digest('hex')}`
    if (input.expectedRevision !== undefined && input.expectedRevision !== revision) throw new Error('prompt_module_source_changed')
    return read(entry, content, revision, input)
  })
}

/** Manifest and inline body are captured together. A missing external body still permits repair/deletion of its definition. */
export function readPromptModuleConfiguration(payload: unknown): { entry: Entry; revision: string } {
  const input = requireRequest(payload)
  return withCatalog({ ...input, ids: [input.id] }, catalog => {
    const entry = selectEntry(catalog, input)
    return { entry, revision: `sha256:${createHash('sha256').update(JSON.stringify([scopeOf(entry), entry.manifestPath, entry.asset])).digest('hex')}` }
  })
}

export function readPromptModuleSource(payload: unknown): PromptModuleSourcePage {
  return withSelectedSource(payload, (entry, content, revision, input) => {
    const offset = input.offset ?? 0
    if (offset > content.length) throw new Error('prompt_module_source_offset_invalid')
    let end = Math.min(offset + PAGE_LENGTH, content.length)
    if (end < content.length && /[\uD800-\uDBFF]/u.test(content[end - 1]) && /[\uDC00-\uDFFF]/u.test(content[end])) end -= 1
    return { id: entry.asset.id, scope: scopeOf(entry), name: entry.asset.name, manifestPath: entry.manifestPath, sourceKind: sourceKind(entry), contentRef: entry.asset.contentRef, revision, offset, nextOffset: end < content.length ? end : null, totalLength: content.length, content: content.slice(offset, end) }
  })
}

/** Ledger projections use the same body owner, preserving failures instead of inventing content. */
export function readRuntimePromptModuleSources(input: { ids: string[]; workspacePath?: string | null; sessionId?: string | null }): Array<{ entry: Entry; content?: string; readError?: string }> {
  return withCatalog(input, (catalog) => {
    const byId = new Map(catalog.entries.map((entry) => [entry.asset.id, entry]))
    return [...new Set(input.ids)].flatMap<{ entry: Entry; content?: string; readError?: string }>((id) => {
      const entry = byId.get(id)
      if (!entry || !entry.asset.enabled) return []
      try {
        const errors = promptModuleResolutionErrors(id, entry, catalog.errors)
        if (errors.length) throw new Error(`prompt_module_source_unavailable: ${id}: ${errors.map(error => error.message).join('; ')}`)
        return [{ entry, content: readPromptModuleEntryContent(entry, catalog) }]
      }
      catch (error) { return [{ entry, readError: error instanceof Error ? error.message : String(error) }] }
    })
  }, true)
}

export async function readPromptModuleConfigurationAsync(payload: unknown): Promise<{ entry: Entry; revision: string }> {
  const input = requireRequest(payload)
  return await withCatalogAsync({ ...input, ids: [input.id], includeBodies: false }, (catalog) => {
    const entry = selectEntry(catalog, input)
    return { entry, revision: `sha256:${createHash('sha256').update(JSON.stringify([scopeOf(entry), entry.manifestPath, entry.asset])).digest('hex')}` }
  })
}

export async function readPromptModuleSourceAsync(payload: unknown): Promise<PromptModuleSourcePage> {
  const input = requireRequest(payload)
  return await withCatalogAsync({ ...input, ids: [input.id], includeBodies: true }, (catalog) => {
    const entry = selectEntry(catalog, input)
    const content = resolveEntryContent(entry, catalog)
    const revision = `sha256:${createHash('sha256').update(JSON.stringify([scopeOf(entry), entry.manifestPath, entry.asset])).update('\0').update(content).digest('hex')}`
    if (input.expectedRevision !== undefined && input.expectedRevision !== revision) throw new Error('prompt_module_source_changed')
    const offset = input.offset ?? 0
    if (offset > content.length) throw new Error('prompt_module_source_offset_invalid')
    let end = Math.min(offset + PAGE_LENGTH, content.length)
    if (end < content.length && /[\uD800-\uDBFF]/u.test(content[end - 1]) && /[\uDC00-\uDFFF]/u.test(content[end])) end -= 1
    return { id: entry.asset.id, scope: scopeOf(entry), name: entry.asset.name, manifestPath: entry.manifestPath, sourceKind: sourceKind(entry), contentRef: entry.asset.contentRef, revision, offset, nextOffset: end < content.length ? end : null, totalLength: content.length, content: content.slice(offset, end) }
  })
}

export async function readRuntimePromptModuleSourcesAsync(input: { ids: string[]; workspacePath?: string | null; sessionId?: string | null }): Promise<Array<{ entry: Entry; content?: string; readError?: string }>> {
  return await withCatalogAsync({ ...input, includeBodies: true }, (catalog) => {
    const byId = new Map(catalog.entries.map((entry) => [entry.asset.id, entry]))
    return [...new Set(input.ids)].flatMap<{ entry: Entry; content?: string; readError?: string }>((id) => {
      const entry = byId.get(id)
      if (!entry || !entry.asset.enabled) return []
      try {
        const errors = promptModuleResolutionErrors(id, entry, catalog.errors)
        if (errors.length) throw new Error(`prompt_module_source_unavailable: ${id}: ${errors.map(error => error.message).join('; ')}`)
        return [{ entry, content: resolveEntryContent(entry, catalog) }]
      }
      catch (error) { return [{ entry, readError: error instanceof Error ? error.message : String(error) }] }
    })
  }, true)
}
