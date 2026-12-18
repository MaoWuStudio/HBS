// SPDX-License-Identifier: MPL-2.0
import { releaseSelectedToolPresetVersions } from '../../workspace/assets/selected-tool-preset-cache'
import path from 'node:path'
import { workspacePlatform } from '../../host/platform-composition'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'
import { includePluginPromptModules } from '../../assets/plugin-prompt-inventory'
import { loadConfig } from '../../config/config-store'
import { getPersonaPromptMigrationGeneration } from '../../config/persona-prompt-module-migration'
import { scanFileAssetsInBackground, type AssetScanResult } from '../../workspace/assets/asset-scanner'
import {
  invalidateProfilePromptModuleIndex,
} from '../../assets/selected-prompt-modules'
import { includeSkillPresentation } from '../../assets/skill-inventory-presentation'
import { includePluginMcpAssets } from '../../assets/plugin-mcp-inventory'
import {
  createMainOwnedWorkspaceAssetScanLease,
  type MainOwnedWorkspaceAssetAuthorityIssuer,
} from '../../workspace/assets/workspace-asset-scan-authority'
import { resolveLegacyAppBaseDir, resolveProfileAssetRoot } from '../../workspace/local-space/local-space'
import { WorkspaceRegistryService } from '../../workspace/registry/workspace-registry-service'
import type {
  AssetInventoryResult,
} from '@shared/assets/assetContracts'

import { runtimeAssetCache, invalidateAllSessionRuntimeAssetInventories } from './runtime-asset-cache'

const { runtimeAssetInventoryCache, runtimeAssetInventoryRefreshes, profileScanCache, profileBaseInventoryCache, chatSkillScans } = runtimeAssetCache
const RUNTIME_ASSET_INVENTORY_CACHE_TTL_MS = 2_000
let observedPersonaPromptGeneration = getPersonaPromptMigrationGeneration()

function getProfileAssetRoot(): string {
  return resolveProfileAssetRoot({
    config: loadConfig(['localSpace']).localSpace,
    legacyBaseDir: resolveLegacyAppBaseDir(),
  })
}

export function normalizeWorkspacePath(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }

  const normalized = value.trim()
  return normalized ? path.resolve(normalized) : null
}

export function createRuntimeWorkspaceAssetLease(
  workspacePath: string,
  sessionId?: string | null,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
) {
  const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison })
  return createMainOwnedWorkspaceAssetScanLease({
    workspacePath,
    ...(sessionId ? { sessionId } : {}),
    ...(workspaceAuthorityIssuer ? { issueWorkspaceAuthority: workspaceAuthorityIssuer } : {}),
    loadWorkspaces: () => registry.loadWorkspaces(),
  })
}

export function resolveInventoryRoots(workspacePath?: string | null) {
  const normalizedWorkspacePath = normalizeWorkspacePath(workspacePath)
  const workspaceRoot = normalizedWorkspacePath ? path.join(normalizedWorkspacePath, '.hongbaoshu') : null
  const profileRoot = getProfileAssetRoot()
  const personaGeneration = getPersonaPromptMigrationGeneration()
  if (personaGeneration !== observedPersonaPromptGeneration) {
    observedPersonaPromptGeneration = personaGeneration
    invalidateAllSessionRuntimeAssetInventories()
  }
  return {
    profileRoot,
    ...(workspaceRoot ? { workspaceRoot } : {}),
  }
}

const { absoluteKey: profileCacheKey } = workspacePlatform

function inventoryCacheKey(roots: ReturnType<typeof resolveInventoryRoots>, sessionId?: string | null): string {
  // POSIX paths may contain newlines and literal backslashes. NUL cannot
  // occur in a filesystem path and keeps session invalidation unambiguous.
  const workspace = roots.workspaceRoot ? workspacePlatform.absoluteKey(roots.workspaceRoot) : ''
  return [profileCacheKey(roots.profileRoot), workspace, workspace ? sessionId ?? '' : ''].join('\0')
}

function emptyInventory(roots: ReturnType<typeof resolveInventoryRoots>): AssetInventoryResult {
  return {
    roots: {
      profileRoot: roots.profileRoot,
      workspaceRoot: roots.workspaceRoot ?? null,
    },
    assets: [],
    errors: [],
  }
}

export function inventoryMatchesRoots(
  inventory: AssetInventoryResult,
  roots: ReturnType<typeof resolveInventoryRoots>,
): boolean {
  return inventoryCacheKey({
    profileRoot: inventory.roots.profileRoot,
    ...(inventory.roots.workspaceRoot ? { workspaceRoot: inventory.roots.workspaceRoot } : {}),
  }) === inventoryCacheKey(roots)
}

export interface PreparedSessionRuntimeAssetInventory {
  generation: number
  inventory: AssetInventoryResult
}

/** The visible composer reads skills before admission. Share only the raw, successful
 * scan, never its UI policy, plugin overlays, profile data or execution authority. */
export function offerChatSkillScan(
  roots: ReturnType<typeof resolveInventoryRoots>,
  sessionId: string,
  lease: ReturnType<typeof createRuntimeWorkspaceAssetLease>,
  scan: Promise<AssetScanResult>,
): void {
  const workspaceRoot = lease.executionContext.workspaceRoot
  if (!workspaceRoot || !roots.workspaceRoot || lease.executionContext.sessionId !== sessionId) return
  const key = inventoryCacheKey(roots, sessionId)
  if (runtimeAssetInventoryCache.has(key)) return
  const pending = scan.then(result => result.errors.length ? undefined : result, () => undefined)
  chatSkillScans.set(key, { workspaceId: lease.workspace.id, workspaceRoot, pending, startedAt: Date.now() })
}

async function takeChatSkills(
  key: string,
  lease: ReturnType<typeof createRuntimeWorkspaceAssetLease>,
): Promise<AssetScanResult | undefined> {
  const offered = chatSkillScans.get(key)
  if (!offered) return
  const matches = offered.workspaceId === lease.workspace.id && offered.workspaceRoot === lease.executionContext.workspaceRoot
    && Date.now() - offered.startedAt < RUNTIME_ASSET_INVENTORY_CACHE_TTL_MS
  const scan = matches ? await offered.pending : undefined
  if (chatSkillScans.peek(key) !== offered) return
  chatSkillScans.delete(key)
  return lease.authority.isCurrent() ? scan : undefined
}

async function scanWorkspaceInventoryScope(
  roots: ReturnType<typeof resolveInventoryRoots>,
  sessionId?: string | null,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
  reuseChatSkills = false,
): Promise<{
  workspaceScan: AssetScanResult
  canonicalWorkspaceRoot: string | null
}> {
  if (!roots.workspaceRoot) {
    return { workspaceScan: { assets: [], errors: [] }, canonicalWorkspaceRoot: null }
  }
  const requestedWorkspacePath = path.dirname(roots.workspaceRoot)
  try {
    const lease = createRuntimeWorkspaceAssetLease(
      requestedWorkspacePath,
      sessionId,
      workspaceAuthorityIssuer,
    )
    try {
      const canonicalWorkspaceRoot = path.join(lease.workspace.path, '.hongbaoshu')
      const workspaceScan = await scanFileAssetsInBackground(
        { profileRoot: roots.profileRoot, workspaceRoot: canonicalWorkspaceRoot },
        {
          scopes: ['workspace'],
          kinds: ['tool-preset', 'mcp-server', 'skill', 'knowledge-pack', 'prompt-module'],
          restrictedReadAuthority: lease.authority,
          ...(reuseChatSkills && sessionId && !workspaceAuthorityIssuer && {
            takeWorkspaceSkills: () => takeChatSkills(inventoryCacheKey(roots, sessionId), lease),
          }),
        },
      )
      return { workspaceScan, canonicalWorkspaceRoot }
    } finally {
      lease.release()
    }
  } catch (error) {
    // Removed, rebound, or session-mismatched workspaces contribute no
    // workspace assets and never replace the profile inventory.
    return {
      workspaceScan: {
        assets: [],
        errors: [{
          scope: 'workspace',
          kind: 'skill',
          manifestPath: roots.workspaceRoot,
          message: error instanceof Error ? error.message : String(error),
        }],
      },
      canonicalWorkspaceRoot: null,
    }
  }
}

async function composeInventoryFromScans(
  profileRoot: string,
  canonicalWorkspaceRoot: string | null,
  profileScan: Awaited<ReturnType<typeof scanFileAssetsInBackground>>,
  workspaceScan: Awaited<ReturnType<typeof scanFileAssetsInBackground>>,
  preview = false,
): Promise<AssetInventoryResult> {
  const scanResult = {
    assets: [...profileScan.assets, ...workspaceScan.assets],
    errors: [...profileScan.errors, ...workspaceScan.errors],
  }
  return await includeSkillPresentation(await includePluginMcpAssets({
    roots: {
      profileRoot,
      workspaceRoot: canonicalWorkspaceRoot,
    },
    assets: scanResult.assets.map((entry) => ({
      scope: entry.scope,
      kind: entry.kind,
      manifestPath: entry.manifestPath,
      asset: entry.asset,
    })),
    errors: scanResult.errors,
  }, preview), preview)
}

export async function refreshInventory(
  roots: ReturnType<typeof resolveInventoryRoots>,
  sessionId?: string | null,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
  purpose: 'preview' | 'dispatch' | 'refresh' = 'refresh',
): Promise<AssetInventoryResult> {
  const preview = purpose === 'preview'
  const key = (preview ? 'preview:' : '') + inventoryCacheKey(roots, sessionId)
  const activeRefresh = runtimeAssetInventoryRefreshes.get(key)
  if (activeRefresh) return await activeRefresh

  const refreshGeneration = runtimeAssetCache.revision
  let refresh!: Promise<AssetInventoryResult>
  refresh = (async () => {
    // Preserve the scheduling boundary between Chat dispatch and bounded I/O.
    // Workspace scope receives its own exact, short-lived Main read lease.
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (refreshGeneration !== runtimeAssetCache.revision) return emptyInventory(roots)
    const [profile, workspace] = await Promise.allSettled([
      scanFileAssetsInBackground(
        { profileRoot: roots.profileRoot },
        {
          scopes: ['profile'],
          kinds: ['tool-preset', 'mcp-server', 'skill', 'knowledge-pack', 'prompt-module'],
          canonicalReadRoot: roots.profileRoot,
        },
      ),
      scanWorkspaceInventoryScope(roots, sessionId, workspaceAuthorityIssuer, purpose === 'dispatch'),
    ])
    // Release both scopes' resources before surfacing a failed read.
    if (profile.status === 'rejected') throw profile.reason
    if (workspace.status === 'rejected') throw workspace.reason
    const profileScan = profile.value
    const { workspaceScan, canonicalWorkspaceRoot } = workspace.value
    const inventory = await composeInventoryFromScans(
      roots.profileRoot,
      canonicalWorkspaceRoot,
      profileScan,
      workspaceScan,
      preview,
    )
    if (
      !preview && refreshGeneration === runtimeAssetCache.revision
      && runtimeAssetInventoryRefreshes.get(key) === refresh
    ) {
      const refreshedAtMs = Date.now()
      const pKey = profileCacheKey(roots.profileRoot)
      runtimeAssetInventoryCache.set(key, {
        inventory,
        refreshedAtMs,
      })
      profileScanCache.set(pKey, {
        scan: profileScan,
        refreshedAtMs,
      })
      if (workspaceScan.assets.length === 0 && workspaceScan.errors.length === 0) {
        profileBaseInventoryCache.set(pKey, {
          inventory: {
            ...inventory,
            roots: {
              profileRoot: roots.profileRoot,
              workspaceRoot: null,
            },
          },
          refreshedAtMs,
        })
      }
    }
    return inventory
  })()
  runtimeAssetInventoryRefreshes.set(key, refresh)
  try {
    return await refresh
  } finally {
    if (runtimeAssetInventoryRefreshes.get(key) === refresh) {
      runtimeAssetInventoryRefreshes.delete(key)
    }
  }
}

async function hydrateInventoryFromWarmProfile(
  roots: ReturnType<typeof resolveInventoryRoots>,
  sessionId: string | null | undefined,
  workspaceAuthorityIssuer: MainOwnedWorkspaceAssetAuthorityIssuer | undefined,
  cachedProfile: {
    scan: Awaited<ReturnType<typeof scanFileAssetsInBackground>>
    refreshedAtMs: number
  },
): Promise<AssetInventoryResult> {
  const key = inventoryCacheKey(roots, sessionId)
  const activeRefresh = runtimeAssetInventoryRefreshes.get(key)
  if (activeRefresh) return await activeRefresh

  const refreshGeneration = runtimeAssetCache.revision
  const pKey = profileCacheKey(roots.profileRoot)
  let scheduleBackgroundRevalidate = false
  let refresh!: Promise<AssetInventoryResult>
  refresh = (async () => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (refreshGeneration !== runtimeAssetCache.revision) return emptyInventory(roots)
    const { workspaceScan, canonicalWorkspaceRoot } = await scanWorkspaceInventoryScope(
      roots,
      sessionId,
      workspaceAuthorityIssuer,
      true,
    )
    const cachedBase = profileBaseInventoryCache.get(pKey)
    const inventory = cachedBase && workspaceScan.assets.length === 0 && workspaceScan.errors.length === 0
      ? {
          ...cachedBase.inventory,
          roots: {
            profileRoot: roots.profileRoot,
            workspaceRoot: canonicalWorkspaceRoot,
          },
        }
      : await composeInventoryFromScans(
          roots.profileRoot,
          canonicalWorkspaceRoot,
          cachedProfile.scan,
          workspaceScan,
        )
    if (
      refreshGeneration === runtimeAssetCache.revision
      && runtimeAssetInventoryRefreshes.get(key) === refresh
    ) {
      runtimeAssetInventoryCache.set(key, {
        inventory,
        refreshedAtMs: cachedProfile.refreshedAtMs,
      })
      scheduleBackgroundRevalidate = Date.now() - cachedProfile.refreshedAtMs >= RUNTIME_ASSET_INVENTORY_CACHE_TTL_MS
    }
    return inventory
  })()
  runtimeAssetInventoryRefreshes.set(key, refresh)
  try {
    return await refresh
  } finally {
    if (runtimeAssetInventoryRefreshes.get(key) === refresh) {
      runtimeAssetInventoryRefreshes.delete(key)
    }
    if (scheduleBackgroundRevalidate && refreshGeneration === runtimeAssetCache.revision) {
      scheduleInventoryRefresh(roots, sessionId, workspaceAuthorityIssuer)
    }
  }
}

function scheduleInventoryRefresh(
  roots: ReturnType<typeof resolveInventoryRoots>,
  sessionId?: string | null,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
): void {
  const key = inventoryCacheKey(roots, sessionId)
  if (runtimeAssetInventoryRefreshes.has(key)) return
  void refreshInventory(roots, sessionId, workspaceAuthorityIssuer).catch(() => {
    // A failed refresh never replaces the last known-good inventory. Cold
    // callers retain the safe empty inventory and the next TTL check retries.
  })
}

/** Non-blocking startup/session-creation warm-up for profile and extension assets. */
export function warmRuntimeAssetInventory(): void {
  const roots = resolveInventoryRoots(null)
  if (profileBaseInventoryCache.get(profileCacheKey(roots.profileRoot))) return
  scheduleInventoryRefresh(roots)
}

/** Explicit refresh hook for startup and asset mutation paths. */
export async function refreshSessionRuntimeAssetInventory(
  workspacePath?: string | null,
  sessionId?: string | null,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
): Promise<AssetInventoryResult> {
  return includePluginPromptModules(await refreshInventory(resolveInventoryRoots(workspacePath), sessionId, workspaceAuthorityIssuer))
}

export async function ensureSessionRuntimeAssetInventory(
  workspacePath?: string | null,
  sessionId?: string | null,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
): Promise<AssetInventoryResult> {
  return includePluginPromptModules(await ensureBaseInventory(workspacePath, sessionId, workspaceAuthorityIssuer))
}

async function ensureBaseInventory(
  workspacePath?: string | null,
  sessionId?: string | null,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
): Promise<AssetInventoryResult> {
  const roots = resolveInventoryRoots(workspacePath)
  const cached = runtimeAssetInventoryCache.get(inventoryCacheKey(roots, sessionId))
  if (cached) {
    if (Date.now() - cached.refreshedAtMs >= RUNTIME_ASSET_INVENTORY_CACHE_TTL_MS) {
      scheduleInventoryRefresh(roots, sessionId, workspaceAuthorityIssuer)
    }
    return cached.inventory
  }
  const cachedProfile = profileScanCache.get(profileCacheKey(roots.profileRoot))
  if (cachedProfile) {
    return await hydrateInventoryFromWarmProfile(roots, sessionId, workspaceAuthorityIssuer, cachedProfile)
  }
  return await refreshInventory(roots, sessionId, workspaceAuthorityIssuer, 'dispatch')
}

export async function prepareSessionRuntimeAssetInventory(
  workspacePath?: string | null,
  sessionId?: string | null,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
): Promise<PreparedSessionRuntimeAssetInventory> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const generation = runtimeAssetCache.revision
    const inventory = await ensureBaseInventory(
      workspacePath,
      sessionId,
      workspaceAuthorityIssuer,
    )
    if (generation === runtimeAssetCache.revision) return { generation, inventory }
  }
  throw new Error('runtime_asset_inventory_changed_during_refresh')
}

export function invalidateSessionRuntimeAssetInventory(workspacePath?: string | null): void {
  runtimeAssetCache.invalidateProfile()
  const roots = resolveInventoryRoots(workspacePath)
  invalidateProfilePromptModuleIndex(roots.profileRoot)
  const prefix = workspacePath == null
    ? profileCacheKey(roots.profileRoot) + '\0'
    : inventoryCacheKey(roots)
  runtimeAssetInventoryCache.deleteMatching((_value, key) => key.startsWith(prefix))
  for (const key of [...runtimeAssetInventoryRefreshes.keys()]) {
    if (key.startsWith(prefix) || key.startsWith('preview:' + prefix)) runtimeAssetInventoryRefreshes.delete(key)
  }
}

export function invalidateSessionRuntimeAssetInventoryForSession(sessionIdInput: string): void {
  const sessionId = sessionIdInput.trim()
  if (!sessionId) return
  releaseSelectedToolPresetVersions(sessionId)
  const matchesSession = (key: string) => key.split('\0').at(2) === sessionId
  runtimeAssetInventoryCache.deleteMatching((_value, key) => matchesSession(key))
  chatSkillScans.deleteMatching((_value, key) => matchesSession(key))
  for (const key of [...runtimeAssetInventoryRefreshes.keys()]) {
    if (matchesSession(key)) runtimeAssetInventoryRefreshes.delete(key)
  }
}

export async function drainSessionRuntimeAssetInventory(): Promise<void> {
  const pending = [...runtimeAssetInventoryRefreshes.values(), ...Array.from(chatSkillScans.values(), scan => scan.pending)]
  invalidateAllSessionRuntimeAssetInventories()
  if (pending.length > 0) {
    await Promise.allSettled(pending)
  }
}

export function clearSessionRuntimeAssetInventoryCacheForTest(): void {
  invalidateAllSessionRuntimeAssetInventories()
}

export function getSessionRuntimeAssetInventoryCacheSizeForTest(): number {
  return runtimeAssetInventoryCache.size
}

export function buildInventory(
  workspacePath?: string | null,
  sessionId?: string | null,
  workspaceAuthorityIssuer?: MainOwnedWorkspaceAssetAuthorityIssuer,
): AssetInventoryResult {
  const roots = resolveInventoryRoots(workspacePath)
  const key = inventoryCacheKey(roots, sessionId)
  if (roots.workspaceRoot) {
    try {
      const lease = createRuntimeWorkspaceAssetLease(
        path.dirname(roots.workspaceRoot),
        sessionId,
        workspaceAuthorityIssuer,
      )
      lease.release()
    } catch {
      return emptyInventory(resolveInventoryRoots(null))
    }
  }
  const cached = runtimeAssetInventoryCache.get(key)
  if (!cached || Date.now() - cached.refreshedAtMs >= RUNTIME_ASSET_INVENTORY_CACHE_TTL_MS) {
    scheduleInventoryRefresh(roots, sessionId, workspaceAuthorityIssuer)
  }

  return cached?.inventory ?? emptyInventory(roots)
}
