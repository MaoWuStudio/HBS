// SPDX-License-Identifier: MPL-2.0
import { personalRevision } from './personal-command-store'
import { retireMcpServerDefinition } from '../tools/mcp/mcp-server-lifecycle'
import { BrowserWindow, dialog } from 'electron'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'

import {
  ASSET_KINDS,
  type AssetInventoryResult,
  type AssetKind,
  type AssetManifest,
  type AssetStoreScope,
} from '@shared/assets/assetContracts'
import { preservePromptModuleFields, promptModuleFieldIssue } from '@shared/prompts/promptModuleManifest'
import { defaultPromptModuleAssets } from '@shared/prompts/defaultPromptModules'
import { normalizeAgentProfiles, type AgentProfile } from '@shared/agents/agentProfiles'
import { personaImportIds, type PersonaImportResult } from '@shared/assets/personaImport'
import { skillResourcePath } from '@shared/contracts/skillManagement'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { includeSkillPresentation } from './skill-inventory-presentation'
import { includePluginMcpAssets } from './plugin-mcp-inventory'
import { includePluginPromptModules } from './plugin-prompt-inventory'
import { invalidateProfilePromptModuleIndex } from './selected-prompt-modules'
import { resolveCurrentMainProvisionedSessionWorktreeBinding } from '../tools/permissions/session-workspace-root-selection'
import { createChatWorkspaceAssetAuthorityIssuer } from '../chat/dispatch/chat-workspace-execution-context'
import { prepareMcpAssetCredentialWrite, projectMcpAssetForRenderer } from './mcp-asset-credentials'
import { mcpAuthentication } from '../tools/mcp/mcp-authentication'
import {
  authorizeFileAssetMutationOperation,
  authorizeFileAssetMutationTarget,
  getAssetDirectory,
  listAssetManifestPaths,
  publishAssetWithCompanions,
  readAssetManifest,
  readProfileAssetImportFile,
  removeAuthorizedAssetDirectory,
  removeProfileAssetDirectory,
  writeAssetManifest,
} from './file-asset-store'
import { loadAgentProfiles, loadConfig, saveAgentProfiles } from '../config/config-store'
import { invalidateAllSessionRuntimeAssetInventories } from '../harness/agents/agent-runtime-assembly'
import { offerChatSkillScan } from '../harness/agents/runtime-asset-inventory'
import { scanFileAssetsInBackground, type AssetScanResult } from '../workspace/assets/asset-scanner'
import { createMainOwnedWorkspaceAssetScanLease } from '../workspace/assets/workspace-asset-scan-authority'
import { resolveLegacyAppBaseDir, resolveProfileAssetRoot } from '../workspace/local-space/local-space'
import { WorkspaceRegistryService } from '../workspace/registry/workspace-registry-service'
import { issueMainOwnedWorkspaceContext } from '../workspace/files/workspace-filesystem-authority-composition'
import { releaseMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'

type WritableAssetStoreScope = Exclude<AssetStoreScope, 'system'>

function requireWritableAssetStoreScope(value: unknown): WritableAssetStoreScope {
  if (value === undefined || value === 'profile') return 'profile'
  if (value === 'workspace') return 'workspace'
  if (value === 'system') throw new Error('system assets are read-only')
  throw new Error('asset_scope_invalid')
}

function normalizeForComparison(value: string): string {
  const normalized = path.resolve(value).replace(/[\\/]+$/gu, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function getProfileAssetRoot(): string {
  return resolveProfileAssetRoot({
    config: loadConfig().localSpace,
    legacyBaseDir: resolveLegacyAppBaseDir(),
  })
}

function normalizeKinds(kinds?: AssetKind[]): AssetKind[] {
  if (!Array.isArray(kinds) || kinds.length === 0) return [...ASSET_KINDS]
  const allowedKinds = new Set<AssetKind>(ASSET_KINDS)
  const normalized = kinds.filter((kind): kind is AssetKind => allowedKinds.has(kind))
  return normalized.length > 0 ? [...new Set(normalized)] : [...ASSET_KINDS]
}

/** Renderer paths are selectors only; exact workspace authority comes from Main's registry. */
function resolveRegisteredWorkspacePath(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value.trim())) {
    throw new Error('asset_workspace_selector_invalid')
  }
  const requested = normalizeForComparison(value.trim())
  const registry = new WorkspaceRegistryService({
    normalizeFilesystemPathForComparison: normalizeForComparison,
  })
  const matches = registry.loadWorkspaces().filter((workspace) => (
    normalizeForComparison(workspace.path) === requested
  ))
  if (matches.length !== 1) {
    throw new Error(matches.length > 1
      ? 'asset_workspace_selector_ambiguous'
      : 'asset_workspace_not_registered')
  }
  return path.resolve(matches[0].path)
}

function getAssetRoots(workspacePath: string | null) {
  const workspaceRoot = workspacePath ? path.join(workspacePath, '.hongbaoshu') : undefined
  return {
    profileRoot: getProfileAssetRoot(),
    ...(workspaceRoot ? { workspaceRoot } : {}),
  }
}

function createWorkspaceAssetMutationTarget(input: {
  workspacePath: string
  kind: AssetKind
  id: string
}) {
  const registry = new WorkspaceRegistryService({
    normalizeFilesystemPathForComparison: normalizeForComparison,
  })
  const context = issueMainOwnedWorkspaceContext(
    { loadWorkspaces: () => registry.loadWorkspaces() },
    {
      folderPath: input.workspacePath,
      accessMode: 'workspace-write',
      actor: 'system',
      persistence: 'workspace',
    },
  )
  try {
    const assetRoot = path.join(input.workspacePath, '.hongbaoshu')
    const operation = authorizeFileAssetMutationOperation({
      executionContext: context,
      operationRootPath: assetRoot,
    })
    const requestedManifestPath = resolveManifestPath({
      scope: 'workspace',
      workspacePath: input.workspacePath,
      kind: input.kind,
      id: input.id,
    })
    return {
      context,
      operation,
      manifestPath: requestedManifestPath,
      manifestAuthority: authorizeFileAssetMutationTarget({
        operation,
        requestedPath: requestedManifestPath,
      }),
    }
  } catch (error) {
    releaseMainWorkspaceToolExecutionContext(context)
    throw error
  }
}

const ASSET_INVENTORY_CACHE_LIMIT = 32
const inventoryCache = new BoundedLruMap<
  string,
  { expiresAtMs: number; result: AssetInventoryResult }
>(ASSET_INVENTORY_CACHE_LIMIT)

export function clearAssetInventoryCache() {
  inventoryCache.clear()
  invalidateProfilePromptModuleIndex()
  invalidateAllSessionRuntimeAssetInventories()
}

function manifestFileNameForKind(kind: AssetKind): string {
  if (kind === 'prompt-module') return 'module.json'
  if (kind === 'mcp-server') return 'server.json'
  if (kind === 'skill') return 'skill.json'
  if (kind === 'knowledge-pack' || kind === 'prompt-pack') return 'pack.json'
  return 'asset.json'
}

function sanitizeAssetDirectoryName(id: string): string {
  const name = id.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'asset'
  if (name === '.' || name === '..') throw new Error('asset_id_invalid')
  return name
}

function resolveManifestPath(input: {
  scope: WritableAssetStoreScope
  workspacePath?: string | null
  kind: AssetKind
  id: string
}) {
  const directory = getAssetDirectory(getAssetRoots(input.workspacePath ?? null), input.scope, input.kind)
  return path.join(directory, sanitizeAssetDirectoryName(input.id), manifestFileNameForKind(input.kind))
}

function assertManifestIdentityCompatible(
  manifestPath: string,
  identity: Pick<AssetManifest, 'kind' | 'id'>,
) {
  if (!existsSync(manifestPath)) return
  let previous: AssetManifest
  try {
    previous = readAssetManifest(manifestPath)
  } catch {
    throw new Error('asset_manifest_identity_unreadable')
  }
  if (previous.kind !== identity.kind || previous.id !== identity.id) {
    throw new Error('asset_manifest_identity_collision')
  }
}

function normalizeAssetFiles(kind: AssetKind, files: unknown): Record<string, string> | null {
  if (files == null) return null
  if ((kind !== 'skill' && kind !== 'prompt-pack') || !files || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('asset_companion_files_invalid')
  }
  const normalized: Record<string, string> = {}
  for (const [relativePath, content] of Object.entries(files as Record<string, unknown>)) {
    if (typeof content !== 'string') {
      throw new Error('asset_companion_file_invalid')
    }
    let cleanPath: string
    try {
      cleanPath = skillResourcePath(relativePath)
    } catch {
      throw new Error('asset_companion_file_invalid')
    }
    if (kind === 'prompt-pack' && cleanPath !== 'import-source.json') {
      throw new Error('asset_companion_file_invalid')
    }
    if (kind === 'skill' && cleanPath.toLowerCase() === 'skill.json') {
      throw new Error('asset_companion_file_invalid')
    }
    if (Object.hasOwn(normalized, cleanPath)) {
      throw new Error('asset_companion_file_invalid')
    }
    normalized[cleanPath] = content
  }
  return Object.keys(normalized).length > 0 ? normalized : null
}

function ensureDefaultPromptModules(profileRoot: string) {
  if (listAssetManifestPaths({ profileRoot }, 'profile', 'prompt-module').length > 0) return
  for (const asset of defaultPromptModuleAssets) {
    const manifestPath = resolveManifestPath({ scope: 'profile', kind: 'prompt-module', id: asset.id })
    if (!existsSync(manifestPath)) writeAssetManifest(manifestPath, asset)
  }
}

function mcpProcessDefinitionSignature(asset?: AssetManifest) {
  if (asset?.kind !== 'mcp-server') return null
  return JSON.stringify({
    enabled: asset.enabled,
    transport: asset.transport,
    command: asset.command?.trim() ?? '',
    args: Array.isArray(asset.args) ? asset.args : [],
    launch: asset.launch ?? null,
    cwd: asset.cwd?.trim() ?? '',
    env: Object.fromEntries(Object.entries(asset.env ?? {}).sort(([left], [right]) => left.localeCompare(right))),
    plainEnv: asset.plainEnv ?? {},
    envCredentialRefs: asset.envCredentialRefs ?? {},
    url: asset.url,
    authentication: asset.authentication,
  })
}

async function confirmMcpDefinitionWrite(input: {
  windowGetter: () => BrowserWindow | null
  asset: AssetManifest
  manifestPath: string
}) {
  if (input.asset.kind !== 'mcp-server' || input.asset.transport !== 'stdio') return
  let previous: AssetManifest | undefined
  try {
    if (existsSync(input.manifestPath)) previous = readAssetManifest(input.manifestPath)
  } catch {
    // A malformed prior definition cannot authorize a replacement.
  }
  if (mcpProcessDefinitionSignature(previous) === mcpProcessDefinitionSignature(input.asset)) return
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    title: '确认 MCP 本机进程定义',
    message: 'MCP 配置将获得本机进程启动能力',
    detail: `服务器：${input.asset.name} (${input.asset.id})\n命令：${input.asset.command?.trim().slice(0, 256) || '(未配置)'}\n启动类型：${input.asset.launch?.kind ?? '(未配置，无法启动)'}\n\n请只保存你信任的本机命令。`,
    buttons: ['取消', '确认保存'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
  const window = input.windowGetter()
  const decision = window && !window.isDestroyed()
    ? await dialog.showMessageBox(window, options)
    : await dialog.showMessageBox(options)
  if (decision.response !== 1) throw new Error('mcp_asset_write_not_confirmed')
}

export async function readHostAssetInventory(
  payload?: { kinds?: AssetKind[]; workspacePath?: string | null; sessionId?: string | null; fresh?: boolean },
  purpose?: 'chat-skills',
): Promise<AssetInventoryResult> {
    const workspaceSelector = payload?.workspacePath
    if (workspaceSelector !== undefined && workspaceSelector !== null && workspaceSelector !== '' && (typeof workspaceSelector !== 'string' || !path.isAbsolute(workspaceSelector))) throw new Error('asset_workspace_selector_invalid')
    const sessionId = payload?.sessionId
    if (sessionId !== undefined && sessionId !== null && (typeof sessionId !== 'string' || !sessionId.trim())) throw new Error('asset_session_selector_invalid')
    const provisioned = sessionId ? resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId) : undefined
    const issuer = provisioned && typeof workspaceSelector === 'string' && normalizeForComparison(workspaceSelector) === normalizeForComparison(provisioned.canonicalPath)
      ? createChatWorkspaceAssetAuthorityIssuer({ binding: provisioned, sessionId: sessionId! }) : undefined
    const registry = new WorkspaceRegistryService({
      normalizeFilesystemPathForComparison: normalizeForComparison,
    })
    const kinds = normalizeKinds(payload?.kinds)
    const workspaceErrors: AssetScanResult['errors'] = []
    let workspaceLease: ReturnType<typeof createMainOwnedWorkspaceAssetScanLease> | null = null
    try {
      workspaceLease = workspaceSelector ? createMainOwnedWorkspaceAssetScanLease({
          workspacePath: workspaceSelector,
          sessionId,
          ...(issuer ? { issueWorkspaceAuthority: issuer } : {}),
          loadWorkspaces: () => registry.loadWorkspaces(),
        }) : null
    } catch (error) {
      for (const kind of kinds) workspaceErrors.push({ scope: 'workspace', kind, manifestPath: path.join(workspaceSelector!, '.hongbaoshu'), message: error instanceof Error ? error.message : String(error) })
    }
    const workspacePath = workspaceLease?.workspace.path ?? null
    const roots = getAssetRoots(workspacePath)
    const key = JSON.stringify({ roots, kinds: [...kinds].sort() })
    const cached = inventoryCache.get(key)
    try {
      // Workspace inventories never reuse a path-keyed cache: each request
      // receives a fresh registry/identity-bound Main read lease.
      if (!payload?.fresh && !workspaceSelector && cached && cached.expiresAtMs > Date.now()) {
        const prompts = kinds.includes('prompt-module') ? includePluginPromptModules(cached.result) : cached.result
        const result = kinds.includes('mcp-server') ? await includePluginMcpAssets(prompts) : prompts
        return kinds.includes('skill') ? includeSkillPresentation(result) : result
      }
      if (kinds.includes('prompt-module')) ensureDefaultPromptModules(roots.profileRoot)
      const profileScan = await scanFileAssetsInBackground(
        { profileRoot: roots.profileRoot },
        { kinds, scopes: ['profile'], canonicalReadRoot: roots.profileRoot },
      )
      let workspaceScan: AssetScanResult = { assets: [], errors: workspaceErrors }
      if (roots.workspaceRoot && workspaceLease) try {
        const pending = scanFileAssetsInBackground(roots, {
          kinds,
          scopes: ['workspace'],
          restrictedReadAuthority: workspaceLease.authority,
        })
        if (purpose === 'chat-skills' && sessionId && !issuer && kinds.length === 1 && kinds[0] === 'skill') {
          offerChatSkillScan(roots, sessionId, workspaceLease, pending)
        }
        workspaceScan = await pending
      } catch (error) {
        workspaceScan = { assets: [], errors: kinds.map((kind) => ({ scope: 'workspace', kind, manifestPath: roots.workspaceRoot!, message: error instanceof Error ? error.message : String(error) })) }
      }
      const scanned = {
        assets: [...profileScan.assets, ...workspaceScan.assets],
        errors: [...profileScan.errors, ...workspaceScan.errors],
      }
      const result: AssetInventoryResult = {
        roots: { profileRoot: roots.profileRoot, workspaceRoot: roots.workspaceRoot ?? null },
        assets: scanned.assets.map((entry) => ({
          scope: entry.scope,
          kind: entry.kind,
          manifestPath: entry.manifestPath,
          asset: entry.asset.kind === 'mcp-server' ? projectMcpAssetForRenderer(entry.asset) : entry.asset,
        })),
        errors: scanned.errors,
      }
      if (!workspaceSelector) inventoryCache.set(key, { expiresAtMs: Date.now() + 10_000, result })
      const prompts = kinds.includes('prompt-module') ? includePluginPromptModules(result) : result
      const withPlugins = kinds.includes('mcp-server') ? await includePluginMcpAssets(prompts) : prompts
      return kinds.includes('skill') ? await includeSkillPresentation(withPlugins) : withPlugins
    } finally {
      workspaceLease?.release()
    }
}

/** Profile import identities derive from the exact original bytes, so a retry
 * can continue a known partial import without modifying a previous result. */
export function importHostPersonaPreset(value: unknown): PersonaImportResult {
  const record = (raw: unknown): raw is Record<string, unknown> => Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
  if (!record(value) || typeof value.source !== 'string' || !record(value.profile) || !Array.isArray(value.modules) || !record(value.pack)) throw new Error('persona_import_invalid')
  const source = value.source
  if (!record(JSON.parse(source.replace(/^\uFEFF/u, '')))) throw new Error('persona_import_source_invalid')
  const digest = createHash('sha256').update(source).digest('hex'), ids = personaImportIds(digest)
  if (value.profile.id !== ids.profile || typeof value.profile.name !== 'string' || !value.profile.name.trim()) throw new Error('persona_import_profile_invalid')
  const profile: AgentProfile & { personaImportDigest: string } = { ...normalizeAgentProfiles([value.profile])[0], defaultForChat: false, personaImportDigest: digest }
  const root = getProfileAssetRoot()
  const validItem = (raw: unknown, kind: 'prompt-module' | 'prompt-pack', id: string): raw is Record<string, unknown> & { metadata?: Record<string, unknown> } =>
    record(raw) && raw.kind === kind && raw.id === id && raw.schemaVersion === 1 && typeof raw.name === 'string' && !!raw.name.trim()
    && (raw.metadata === undefined || record(raw.metadata))
  const prepare = (raw: unknown, kind: 'prompt-module' | 'prompt-pack', id: string) => {
    if (!validItem(raw, kind, id)) throw new Error('persona_import_asset_invalid')
    const manifestPath = path.join(getAssetDirectory({ profileRoot: root }, 'profile', kind), id, manifestFileNameForKind(kind))
    const existing = readProfileAssetImportFile(root, manifestPath)
    if (existing !== undefined) {
      const saved: unknown = JSON.parse(existing)
      if (!record(saved) || saved.kind !== kind || saved.id !== id || !record(saved.metadata) || saved.metadata.personaImportDigest !== digest) throw new Error('persona_import_destination_exists')
      return { manifestPath, existing: true, asset: saved as unknown as AssetManifest }
    }
    const asset = { ...raw, source: 'imported', scope: 'global', updatedAt: new Date().toISOString(),
      metadata: { ...raw.metadata, personaImportDigest: digest, ...(kind === 'prompt-pack' ? { originalFile: 'import-source.json' } : {}) } } as unknown as AssetManifest
    return { manifestPath, existing: false, asset }
  }
  const diagnostics = value.modules.flatMap((module, index) => {
    const message = validItem(module, 'prompt-module', ids.module(index)) ? promptModuleFieldIssue(module) : '提示模块清单无效，已保留在原始导入包。'
    return message ? [{ path: `promptModules[${index}]`, message }] : []
  })
  const profiles = loadAgentProfiles()
  const previous = profiles.find(item => item.id === ids.profile)
  if (previous) {
    if (!('personaImportDigest' in previous) || previous.personaImportDigest !== digest) throw new Error('persona_import_destination_exists')
    return { profileId: ids.profile, profiles, ...(diagnostics.length > 0 && { diagnostics }) }
  }
  const modules = value.modules.flatMap((raw, index) => validItem(raw, 'prompt-module', ids.module(index)) ? [prepare(raw, 'prompt-module', ids.module(index))] : [])
  const pack = prepare(value.pack, 'prompt-pack', ids.pack)
  const sourcePath = path.join(path.dirname(pack.manifestPath), 'import-source.json')
  const savedSource = readProfileAssetImportFile(root, sourcePath)
  if (savedSource !== undefined && savedSource !== source) throw new Error('persona_import_source_changed')
  let modulesReady = 0, packReady = false
  try {
    for (const module of modules) {
      if (!module.existing) publishAssetWithCompanions({ root, ...module, files: {}, createOnly: true })
      modulesReady++
    }
    if (!pack.existing || savedSource === undefined) publishAssetWithCompanions({ root, ...pack, files: savedSource === undefined ? { 'import-source.json': source } : {},
      createOnly: !pack.existing })
    packReady = true
    return { profileId: ids.profile, profiles: saveAgentProfiles([...profiles, profile]), ...(diagnostics.length > 0 && { diagnostics }) }
  } catch (error) {
    throw new Error(`人格导入未完成。已有 ${modulesReady}/${modules.length} 个模块就绪${packReady ? '，原始导入包已保留' : ''}。可用同一原文件重试。${String(error)}`, { cause: error })
  } finally { clearAssetInventoryCache() }
}

export function deleteHostAssetManifest(payload: { scope?: AssetStoreScope; workspacePath?: string | null; kind?: AssetKind; id?: string } | undefined, guard?: { assertCurrent(): void; onCommitted?(): void; commandRevision?: string | null }) {
  if (!payload?.kind || !ASSET_KINDS.includes(payload.kind)) throw new Error('unsupported asset kind')
  if (typeof payload.id !== 'string' || !payload.id.trim()) throw new Error('asset.id is required')
  const requestedScope = requireWritableAssetStoreScope(payload.scope)
  const workspacePath = requestedScope === 'workspace'
    ? resolveRegisteredWorkspacePath(payload.workspacePath)
    : null
  if (requestedScope === 'workspace' && !workspacePath) {
    throw new Error('asset_workspace_selector_required')
  }
  const workspaceTarget = workspacePath
    ? createWorkspaceAssetMutationTarget({ workspacePath, kind: payload.kind, id: payload.id })
    : null
  const profileRoot = getProfileAssetRoot()
  const manifestPath = workspaceTarget?.manifestPath
    ?? resolveManifestPath({ scope: 'profile', kind: payload.kind, id: payload.id })
  try {
    if (payload.kind === 'prompt-module' && defaultPromptModuleAssets.some(item => item.id === payload.id)) {
      throw new Error('agent_prompt_module_readonly')
    }
    let previous: AssetManifest | undefined
    if (existsSync(manifestPath)) {
      try {
        const parsed = readAssetManifest(manifestPath)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          previous = parsed
        }
      } catch {
        // Allow deleting damaged/unparseable JSON manifests inside controlled asset directories.
      }
    }
    if (previous) {
      if (
        typeof previous.kind === 'string'
        && typeof previous.id === 'string'
        && (previous.kind !== payload.kind || previous.id !== payload.id)
      ) {
        throw new Error('asset_manifest_identity_collision')
      }
      if (previous.kind === 'prompt-module' && previous.source === 'official') {
        throw new Error('agent_prompt_module_readonly')
      }
    }
    guard?.assertCurrent()
    if (payload.kind === 'personal-command' && (!previous || guard?.commandRevision !== personalRevision(previous))) throw new Error('personal_command_changed')
    const deleted = workspaceTarget
      ? removeAuthorizedAssetDirectory({
          directory: authorizeFileAssetMutationTarget({
            operation: workspaceTarget.operation,
            requestedPath: path.dirname(manifestPath),
            targetKind: 'directory',
          }),
          manifestPath,
        })
      : removeProfileAssetDirectory({
          profileRoot,
          directoryPath: path.dirname(manifestPath),
          manifestPath,
        })
    if (deleted) { guard?.onCommitted?.(); clearAssetInventoryCache(); if (payload.kind === 'mcp-server') mcpAuthentication.retire(payload.id, manifestPath) }
    const result = { scope: requestedScope, kind: payload.kind, manifestPath, deleted }
    return deleted && payload.kind === 'mcp-server'
      ? retireMcpServerDefinition(payload.id, manifestPath).then(() => result)
      : result
  } finally {
    if (workspaceTarget) releaseMainWorkspaceToolExecutionContext(workspaceTarget.context)
  }
}

export async function writeHostAssetManifest(payload: {
    scope?: AssetStoreScope
    workspacePath?: string | null
    asset?: AssetManifest
    files?: Record<string, string>
    mcpEnvClassifications?: unknown
  } | undefined, windowGetter: () => BrowserWindow | null, guard?: { assertCurrent(): void; onCommitted?(): void; commandRevision?: string | null }) {
    const asset = payload?.asset
    if (!asset || typeof asset !== 'object' || !ASSET_KINDS.includes(asset.kind)) throw new Error('asset is required')
    if (typeof asset.id !== 'string' || !asset.id.trim()) throw new Error('asset.id is required')
    const requestedScope = requireWritableAssetStoreScope(payload?.scope)
    const workspacePath = requestedScope === 'workspace'
      ? resolveRegisteredWorkspacePath(payload.workspacePath)
      : null
    if (requestedScope === 'workspace' && !workspacePath) {
      throw new Error('asset_workspace_selector_required')
    }
    const files = normalizeAssetFiles(asset.kind, payload?.files)
    const workspaceTarget = workspacePath
      ? createWorkspaceAssetMutationTarget({ workspacePath, kind: asset.kind, id: asset.id })
      : null
    const manifestPath = workspaceTarget?.manifestPath
      ?? resolveManifestPath({ scope: 'profile', kind: asset.kind, id: asset.id })
    try {
      assertManifestIdentityCompatible(manifestPath, asset)
      const previous = existsSync(manifestPath) ? readAssetManifest(manifestPath) : undefined
      if (asset.kind === 'personal-command' && guard?.commandRevision !== (previous ? personalRevision(previous) : null)) throw new Error('personal_command_changed')
      if (asset.kind === 'prompt-module' && (previous?.source === 'official' || asset.source === 'official')) {
        throw new Error('agent_prompt_module_readonly')
      }
      const credentialWrite = asset.kind === 'mcp-server'
        ? prepareMcpAssetCredentialWrite(asset, previous?.kind === 'mcp-server' ? previous : undefined, payload?.mcpEnvClassifications)
        : null
      const prompt = asset.kind === 'prompt-module' && previous?.kind === 'prompt-module'
        ? preservePromptModuleFields(previous, asset) : undefined
      const updatedAsset = { ...(credentialWrite?.asset ?? prompt ?? asset), updatedAt: new Date().toISOString() }
      if (guard) guard.assertCurrent()
      else await confirmMcpDefinitionWrite({ windowGetter, asset: updatedAsset, manifestPath })
      if (JSON.stringify(existsSync(manifestPath) ? readAssetManifest(manifestPath) : undefined) !== JSON.stringify(previous)) throw new Error('asset_changed_since_review')
      try {
        credentialWrite?.commit()
        guard?.assertCurrent()
        if (files) publishAssetWithCompanions({ root: workspaceTarget?.operation.operationRootPath ?? getProfileAssetRoot(), manifestPath, asset: updatedAsset, files,
          authority: workspaceTarget?.manifestAuthority, assertCurrent: () => guard?.assertCurrent() })
        else writeAssetManifest(manifestPath, updatedAsset, workspaceTarget?.manifestAuthority)
      } catch (error) {
        credentialWrite?.rollback()
        throw error
      }
      clearAssetInventoryCache()
      guard?.onCommitted?.()
      let runtimeWarning: string | undefined
      if (updatedAsset.kind === 'mcp-server' && mcpProcessDefinitionSignature(previous) !== mcpProcessDefinitionSignature(updatedAsset)) {
        mcpAuthentication.retire(updatedAsset.id, manifestPath)
        try { await retireMcpServerDefinition(updatedAsset.id, manifestPath) } catch { runtimeWarning = 'mcp_previous_connection_cleanup_failed' }
      }
      return {
        scope: requestedScope,
        kind: asset.kind,
        manifestPath,
        asset: updatedAsset.kind === 'mcp-server' ? projectMcpAssetForRenderer(updatedAsset) : updatedAsset,
        ...(runtimeWarning ? { runtimeWarning } : {}),
      }
    } finally {
      if (workspaceTarget) releaseMainWorkspaceToolExecutionContext(workspaceTarget.context)
    }
}
