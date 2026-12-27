// SPDX-License-Identifier: MPL-2.0
import { ToolObjectInputError } from '@shared/tools/toolObjectInput'
import { marketplaceModeration } from './marketplace-moderation'
import {
  catalogMcpOverrideUrl,
  connectionNeedsRemoteAuth,
  createCatalogMcpRequest,
  resolveCatalogMcpSave,
  type CatalogMcpInstallResult,
} from '@shared/extensions/pluginMcpAssembly'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isControlledExternalMcpCommand } from '@shared/assets/mcpStdioLaunch'
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import {
  AGENT_PLUGIN_SCHEMA,
  type ExtensionManifestV1,
  type ExtensionRemoteUpdateCheckResult,
  type InstalledExtension,
} from '@shared/extensions/extensionContracts'
import {
  findCatalogEntryById,
  findCompanionConnectionsForCatalogEntry,
  findConnectionForCatalogEntry,
  findInstalledForCatalogEntry,
  PLUGIN_MARKETPLACE_SHELVES,
  searchPluginMarketplaceCatalog,
  type PluginMarketplaceCatalogEntry,
  type PluginMarketplaceMcpHttpDeclaration,
} from '@shared/extensions/pluginMarketplaceCatalog'
import {
  parsePluginManagementRequest,
  type PluginCatalogInstallSummary,
  type PluginInstallationSummary,
  type PluginManagementResult,
  type PluginPackageSource,
  type PluginMarketplaceSearchItem,
} from '@shared/contracts/pluginManagement'
import type {
  ServiceConfigurationRequest,
  ServiceConfigurationResult,
  ServiceConnectionSummary,
} from '@shared/contracts/serviceConnections'
import { exportAppearanceColorsToExtensionThemes, type AppearanceColorOverrides } from '@shared/settings/appearanceColorOverrides'
import type { SkillManagementContext } from '../assets/skill-management'
import type { ExtensionManager } from './extension-manager'
import {
  acceptsExtensionSetting,
  compareExtensionSemver,
  ExtensionOperationError,
  isMajorSemverBump,
} from './extension-manifest'
import { ensureManagedPluginAuthoringDirectory, isManagedAuthoringPluginSourcePath } from './plugin-authoring-directory'
import { installCatalogStdioExtension } from './catalog-mcp-install'
import type { ServiceConfigurationContext } from '../config/service-configuration'
import { loadConfig } from '../config/config-store'
import type { AssetInventoryEntry, McpServerAsset } from '@shared/assets/assetContracts'
import type { McpAvailability } from '@shared/contracts/mcpAvailability'
import { preparePluginPackage } from './plugin-package-source'
import { probeGitHubRefCommitSha, probeRemoteArchiveNotModified } from './package-source'
import { getActiveMarketplaceCatalogEntries } from './marketplace-catalog-service'
import { resolvePluginInstallScope, type PluginInstallScope } from '@shared/extensions/pluginInstallScope'
import type { DiscoveryRule } from '@shared/extensions/pluginDiscovery'
import {
  authorFullLanguagePackDirectory,
  inferLanguagePackFallbackLocale,
  type LanguagePackBatchTranslator,
} from './plugin-language-pack-generator'
import type { FetchPort } from '../tools/mcp/mcp-remote-http'

const sameLocalPath = (left: string | undefined, right: string | undefined) => {
  if (!left || !right) return false
  const norm = (value: string) => {
    const resolved = path.resolve(value).replace(/[\\/]+$/gu, '')
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return norm(left) === norm(right)
}

function shelfTitleForCategory(category: PluginMarketplaceCatalogEntry['category']): string {
  return PLUGIN_MARKETPLACE_SHELVES.find(shelf => shelf.id === category)?.title ?? category
}

function collectOwnedCatalogConnections(
  entry: PluginMarketplaceCatalogEntry,
  installedMatch: InstalledExtension | undefined,
  connections: readonly ServiceConnectionSummary[],
): readonly ServiceConnectionSummary[] {
  const directMatch = !installedMatch ? findConnectionForCatalogEntry(entry, connections) : undefined
  const companionMatches = findCompanionConnectionsForCatalogEntry(entry, connections)
  const raw = [
    ...(installedMatch
      ? connections.filter(conn => conn.installationId === installedMatch.id)
      : directMatch
        ? [directMatch]
        : []),
    ...companionMatches,
  ]
  return raw.filter((conn, index, all) => all.findIndex(other => other.serverId === conn.serverId) === index)
}

const summary = (item: InstalledExtension): PluginInstallationSummary => ({
  installationId: item.id, packageId: item.packageId, name: item.name, version: item.version, enabled: item.enabled,
  source: item.pluginOrigin?.source ?? (item.sourceDirectory ? { kind: 'local', path: item.sourceDirectory } : undefined),
  resolvedRevision: item.pluginOrigin?.resolvedRevision, contentDigest: item.contentDigest,
  components: {
    skills: item.contributes.skills?.length ?? 0,
    mcp: item.bundledCapabilities.mcp,
    apps: item.contributes.apps.length,
    themes: item.contributes.themes.length,
    ...(item.contributes.languagePacks?.length ? { languagePacks: item.contributes.languagePacks.length } : {}),
  },
  ...(item.contributes.apps.length ? { apps: item.contributes.apps.map(app => ({ id: app.id, title: app.title, placement: app.placement ?? 'page' })) } : {}),
  diagnostics: [...item.diagnostics ?? []],
})

export type PluginManagementContext = SkillManagementContext & ServiceConfigurationContext & {
  engineReview?: import('./inference-engine-review').EngineReview
  readonly grantAuthoringLease?: (canonicalDirectory: string) => void
  readonly dependencyPackageId?: string
  /** Host provenance of a catalog installation initiated in the desktop UI. */
  readonly catalogInstallId?: string
}

export interface RemoteUpdateProbeHint {
  readonly commitSha?: string
  readonly etag?: string
  readonly installedDigest?: string
  readonly installedGeneration?: number
  readonly lastResult?: ExtensionRemoteUpdateCheckResult
  readonly refProbeCache?: Map<string, Promise<string | null>>
}

export interface RemoteUpdateObservedProbe {
  readonly commitSha?: string
  readonly etag?: string
  readonly installedDigest?: string
  readonly installedGeneration?: number
  readonly skippedDownload: boolean
}

function summarizeMcpPermissionSignatures(
  declarations: Readonly<Record<string, import('./extension-mcp').PluginMcpDeclaration>> | undefined,
  fallbackAssets?: readonly { readonly asset: { readonly id: string; readonly transport?: string; readonly url?: string; readonly command?: string; readonly args?: readonly string[]; readonly metadata?: Readonly<Record<string, unknown>> } }[],
  fallbackSummary?: readonly ({ readonly id: string; readonly type?: string; readonly url?: string; readonly headerNames?: readonly string[]; readonly command?: string; readonly argumentCount?: number; readonly environmentNames?: readonly string[] })[],
): string[] {
  if (declarations) {
    return Object.entries(declarations).map(([id, decl]) => decl.type === 'streamable-http'
      ? JSON.stringify([id, 'streamable-http', projectWebSourceUrl(decl.url), Object.keys(decl.headers ?? {}).sort()])
      : JSON.stringify([id, 'stdio', decl.command, decl.args ?? [], decl.cwd ?? '', Object.keys(decl.env ?? {}).sort()]))
  }
  if (fallbackSummary) {
    return fallbackSummary.map(item => item.type === 'streamable-http'
      ? JSON.stringify([item.id, 'streamable-http', item.url ?? '', [...(item.headerNames ?? [])].sort()])
      : item.type === 'stdio'
        ? JSON.stringify([item.id, 'stdio', item.command ?? '', item.argumentCount ?? 0, [...(item.environmentNames ?? [])].sort()])
        : item.id)
  }
  return (fallbackAssets ?? []).map(({ asset }) => {
    const rawId = typeof asset.metadata?.extensionServerId === 'string' && asset.metadata.extensionServerId
      ? asset.metadata.extensionServerId
      : asset.id
    return asset.transport === 'http'
      ? JSON.stringify([rawId, 'streamable-http', asset.url ? projectWebSourceUrl(asset.url) : ''])
      : JSON.stringify([rawId, 'stdio', asset.command ?? '', asset.args ?? []])
  })
}

function collectPermissionSignature(manifest: ExtensionManifestV1, mcpServerSignatures: readonly string[]): {
  capabilities: Set<string>
  mcpKeys: Set<string>
  commandHooks: Set<string>
} {
  const capabilities = new Set<string>()
  for (const app of manifest.contributes.apps ?? []) {
    for (const req of [...app.requirements ?? [], ...app.serviceRequirements ?? [], ...(app.fileLeaseRequirement ? [app.fileLeaseRequirement] : [])]) {
      const access = typeof req.access === 'string' ? req.access : ''
      const scope = 'scope' in req && typeof req.scope === 'string' ? req.scope : ''
      capabilities.add(`${req.capability}:${access}:${scope}`)
      if (req.capability === 'modalityV1') for (const modality of req.modalities) capabilities.add(`${app.id}:modalityV1:${modality}`)
      if (access === 'read-write') {
        capabilities.add(`${req.capability}:read:${scope}`)
      }
    }
  }
  for (const item of manifest.contributes.capabilityProviders ?? []) {
    capabilities.add('provider:' + JSON.stringify([item.id,item.capability,item.contractVersion,item.effects,item.mediaTypes,item.target,item.input,item.output]))
  }
  for (const item of manifest.contributes.consumesCapabilities ?? []) capabilities.add('consumer:' + JSON.stringify(item))
  for (const engine of manifest.contributes.inferenceEngines ?? []) capabilities.add('inference-engine:' + JSON.stringify(engine))
  for (const adapter of manifest.contributes.providerAdapters ?? []) {
    capabilities.add('provider-adapter:' + JSON.stringify(adapter))
  }
  for (const task of manifest.contributes.backgroundTasks ?? []) {
    const key = JSON.stringify([task.appId, task.id, task.capability, task.customCapability, task.publicCapability, task.service])
    for (const trigger of task.triggers) capabilities.add('background:' + key + ':trigger:' + trigger)
    for (const type of task.mediaTypes ?? []) capabilities.add('background:' + key + ':media:' + type)
  }
  const commandHooks = new Set<string>()
  for (const hook of manifest.contributes.hooks ?? []) {
    if (hook.type === 'command') {
      commandHooks.add(`${hook.id}:${hook.event}:${hook.command}:${hook.commandWindows ?? ''}`)
    }
  }
  return {
    capabilities,
    mcpKeys: new Set(mcpServerSignatures),
    commandHooks,
  }
}

function hasExpandedPermissions(
  current: InstalledExtension,
  currentMcpSignatures: readonly string[],
  nextManifest: ExtensionManifestV1,
  nextMcpSignatures: readonly string[],
): boolean {
  const prevSig = collectPermissionSignature(
    {
      schemaVersion: 1,
      id: current.packageId,
      name: current.name,
      version: current.version,
      contributes: current.contributes,
    },
    currentMcpSignatures,
  )
  const nextSig = collectPermissionSignature(
    nextManifest,
    nextMcpSignatures,
  )
  for (const cap of nextSig.capabilities) {
    if (!prevSig.capabilities.has(cap)) return true
  }
  for (const key of nextSig.mcpKeys) {
    if (!prevSig.mcpKeys.has(key)) return true
  }
  for (const hook of nextSig.commandHooks) {
    if (!prevSig.commandHooks.has(hook)) return true
  }
  return false
}

const publicSettings = (item: InstalledExtension) => ({ definitions: item.contributes.settings, values: item.settings })
function planCatalogHttpInstall(decl: PluginMarketplaceMcpHttpDeclaration, connections: readonly ServiceConnectionSummary[]) {
  const existing = findConnectionForCatalogEntry({ source: decl }, connections)
  const before = existing ? {
    serverId: existing.serverId, source: existing.source, name: existing.name, url: existing.url,
    enabled: existing.enabled, configuration: existing.configuration,
  } : null
  return structuredClone({ decl, before })
}
type CatalogHttpInstall = ReturnType<typeof planCatalogHttpInstall>

export class PluginManagementService {
  constructor(private readonly ports: {
    manager: () => ExtensionManager
    stagingRoot: string
    changed: () => void | Promise<void>
    fetchPort?: FetchPort
    readAppearanceColors?: () => AppearanceColorOverrides | undefined
    connectionAvailability?: (entry: Readonly<AssetInventoryEntry<McpServerAsset>>, context: ServiceConfigurationContext) => McpAvailability | undefined
    listConnections?: (context: ServiceConfigurationContext) => Promise<readonly ServiceConnectionSummary[]>
    configureService?: (request: ServiceConfigurationRequest, context: ServiceConfigurationContext) => Promise<ServiceConfigurationResult>
    bindMarketplaceServers?: (serverIds: readonly string[], scope: PluginInstallScope) => void | Promise<void>
    createLanguagePackTranslator?: (context: PluginManagementContext) => LanguagePackBatchTranslator | Promise<LanguagePackBatchTranslator>
    activateLanguagePack?: (extensionId: string, locale: string) => void | Promise<void>
    languagePackBatchSize?: number
    languagePackConcurrency?: number
    catalogStorageRoot?: string
    marketplaceEntries?: () => readonly PluginMarketplaceCatalogEntry[]
    discoveryRules?: () => readonly DiscoveryRule[]
  }) {}
  private currentMarketplaceEntries(): readonly PluginMarketplaceCatalogEntry[] {
    return this.ports.marketplaceEntries?.() ?? getActiveMarketplaceCatalogEntries()
  }
  private approvedEntry(id: string, pkg?: string) {
    const entry = findCatalogEntryById(id, this.currentMarketplaceEntries())
    if (!entry || (pkg && !entry.packageIds.some(key => key.toLowerCase() === pkg.toLowerCase()))) {
      throw new ExtensionOperationError('unavailable', '市场条目已下架或安装包身份发生变化。')
    }
    if (entry.source.kind === 'github' ? !/^[a-f0-9]{40}$/iu.test(entry.source.ref ?? '')
      : entry.source.kind !== 'https' || !/^[a-f0-9]{64}$/iu.test(entry.source.sha256 ?? '')) {
      throw new ExtensionOperationError('unavailable', '插件尚未固定到已审核版本，请等待市场更新。')
    }
    return entry
  }

  private updateSource(item: InstalledExtension) {
    const source = summary(item).source
    const id = item.pluginOrigin?.catalogId
    if (id) {
      // Resolve the reviewed root and package selector together. The resulting effective
      // identity must still match the installed directory before any replacement.
      const next = this.approvedEntry(id, item.packageId).source
      if (source?.kind === 'github' && next.kind === 'github' && source.repository.toLowerCase() === next.repository.toLowerCase()) {
        return next
      }
      if (source?.kind === 'https' && next.kind === 'https' && source.url === next.url) return next
      throw new ExtensionOperationError('unavailable', '市场来源发生变化，请重新核实插件来源。')
    }
    if (source?.kind !== 'https' || !source.sha256) return source
    // A hosted ZIP has a stable URL but a new digest on each market publication.
    const current = this.currentMarketplaceEntries().find(entry => entry.packageIds.includes(item.packageId)
      && entry.source.kind === 'https' && entry.source.url === source.url && entry.source.subdirectory === source.subdirectory)
    return current?.source.kind === 'https' && current.source.sha256 ? { ...source, sha256: current.source.sha256 } : source
  }
  private assertMarketTarget(id: string, source: PluginPackageSource, pkg?: string, installed?: InstalledExtension) {
    const current = installed ? this.updateSource(installed) : this.approvedEntry(id, pkg).source
    if (!isDeepStrictEqual(source, current)) throw new ExtensionOperationError('unavailable', '市场审核版本已变化，请刷新后重试。')
  }

  private async listLiveConnections(context: ServiceConfigurationContext): Promise<readonly ServiceConnectionSummary[]> {
    if (!this.ports.listConnections) return []
    try {
      return await this.ports.listConnections(context)
    } catch {
      return []
    }
  }
  private async installHostHttpMcpDeclaration(input: {
    readonly plan: CatalogHttpInstall
    readonly context: ServiceConfigurationContext
    readonly enabled: boolean
  }): Promise<CatalogMcpInstallResult> {
    const configure = this.ports.configureService
    if (!configure) return { ok: false, message: 'service_configuration_owner_unavailable' }
    const { plan: { decl, before }, context, enabled } = input
    const connections = await this.ports.listConnections?.(context) ?? []
    context.assertCurrent()
    if (!isDeepStrictEqual(before, planCatalogHttpInstall(decl, connections).before)) {
      return { ok: false, message: '审批期间服务连接已变更，请核对后重新安装。' }
    }
    const request = createCatalogMcpRequest(decl, connections, {
      enabled, hasSession: Boolean(context.sessionId?.trim()),
    })
    const saved = await configure(request, { ...context, catalogHttpTarget: before })
    const refreshed = !saved.connections && saved.status === 'partial' && saved.configurationSaved
      ? await this.listLiveConnections(context) : undefined
    return resolveCatalogMcpSave(request, saved, refreshed)
  }
  private async bindCatalogServers(ids: readonly string[], scope: PluginInstallScope, context: ServiceConfigurationContext) {
    if (!ids.length || (scope.kind !== 'profile' && scope.kind !== 'global' && scope.kind !== 'surface')) return
    context.assertCurrent()
    if (!this.ports.bindMarketplaceServers) throw new Error('plugin_install_scope_unavailable')
    await this.ports.bindMarketplaceServers(ids, scope)
  }

  private async assembleHostCatalogPlugin(input: {
    readonly entry: PluginMarketplaceCatalogEntry
    readonly installationId?: string
    readonly companions: readonly CatalogHttpInstall[]
    readonly scope: PluginInstallScope
    readonly verifiedServerIds: readonly string[]
    readonly initialNeedsAuthServerId?: string
    readonly context: ServiceConfigurationContext
    readonly enabled: boolean
  }): Promise<PluginCatalogInstallSummary> {
    const { entry, installationId, context, enabled, scope } = input
    const serverIds = new Set<string>(input.verifiedServerIds)
    let needsAuthServerId = input.initialNeedsAuthServerId
    const warnings: string[] = []
    const configure = scope.kind === 'provider' ? undefined : this.ports.configureService
    const hasSession = scope.kind === 'session' && enabled && Boolean(context.sessionId?.trim())

    if (configure) {
      try {
        const connections = await this.listLiveConnections(context)
        let matchedConnections = connections.filter(conn =>
          (installationId && conn.installationId === installationId) || serverIds.has(conn.serverId),
        )
        for (const conn of matchedConnections) {
          serverIds.add(conn.serverId)
          if (!needsAuthServerId && connectionNeedsRemoteAuth(conn)) {
            needsAuthServerId = conn.serverId
          }
        }

        if (entry.mcpOverrides?.length && matchedConnections.length > 0) {
          for (const conn of matchedConnections) {
            const url = catalogMcpOverrideUrl(conn, entry.mcpOverrides)
            if (!url) continue
            const updated = await configure({
              action: 'mcp',
              serverId: conn.serverId,
              url,
              enabled,
              ...(hasSession ? { mount: enabled } : {}),
            }, context).catch(() => undefined)
            const refreshed = updated?.connections?.find(item => item.serverId === conn.serverId)
            if (refreshed) {
              matchedConnections = matchedConnections.map(item => (item.serverId === conn.serverId ? refreshed : item))
              if (needsAuthServerId === conn.serverId && !connectionNeedsRemoteAuth(refreshed)) {
                needsAuthServerId = undefined
              }
            }
          }
        }

        if (hasSession) {
          for (const serverId of serverIds) {
            const result = await configure({ action: 'mount', serverId, mount: true }, context)
            if (result.status !== 'completed') warnings.push('服务挂载未完成，请在会话中核对。')
          }
        }
      } catch {
        warnings.push('服务配置未完成，请在插件详情中核对。')
      }
    }

    if (input.companions.length) {
      if (!configure) {
        warnings.push('伴生 MCP 服务配置通道尚未就绪，可稍后在插件详情中重新配置。')
      } else {
        for (const plan of input.companions) {
          const { decl } = plan
          try {
            const extra = await this.installHostHttpMcpDeclaration({ plan, context, enabled })
            if (extra.ok) {
              if (extra.warning) warnings.push(extra.warning)
              if (extra.serverId) serverIds.add(extra.serverId)
              if (!needsAuthServerId && extra.needsAuthServerId) {
                needsAuthServerId = extra.needsAuthServerId
              }
            } else {
              warnings.push(`${decl.name} 伴生 MCP 未完成配置：${extra.message}`)
            }
          } catch (error) {
            warnings.push(`${decl.name} 伴生 MCP 配置失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    }

    const finalServerIds = [...serverIds]
    if (enabled) await this.bindCatalogServers(finalServerIds, scope, context)

    return {
      catalogId: entry.id, scope,
      name: entry.name,
      authMode: entry.authMode,
      serverIds: finalServerIds,
      ...(needsAuthServerId ? { needsAuthServerId } : {}),
      ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
    }
  }
  private async verify(id: string, context: PluginManagementContext): Promise<Pick<PluginManagementResult, 'installation' | 'verification'>> {
    const manager = this.ports.manager(), checked = await manager.inspectPluginPackage(id, context.signal)
    context.assertCurrent()
    const mcpServers = (checked.mcp?.assets ?? []).map(entry => {
      let availability: McpAvailability | undefined
      try { availability = this.ports.connectionAvailability?.(entry, context) } catch { /* Availability is an optional local observation. */ }
      return { id: entry.asset.id, enabled: entry.asset.enabled, ...(availability ? { availability } : {}) }
    })
    context.assertCurrent()
    if (!manager.isPluginPackageIdentityCurrent(checked.identity)) throw new Error('plugin_installation_changed_during_verification')
    return { installation: summary(checked.installation), verification: { installed: true, enabled: checked.installation.enabled, integrity: checked.integrity, fileCount: checked.fileCount,
      skills: (checked.skills?.assets ?? []).map(entry => ({ id: entry.asset.id, enabled: entry.asset.enabled })),
      mcpServers,
      inventory: {
        skills: !checked.skills ? 'unknown' : checked.skills.errors.length ? 'partial' : 'complete',
        mcpServers: !checked.mcp ? 'unknown' : checked.mcp.errors.length ? 'partial' : 'complete',
        mcpAvailability: !checked.mcp || checked.mcp.errors.length || mcpServers.some(server => !server.availability) ? 'unknown' : 'observed',
      },
      execution: 'not_tested' } }
  }
  async checkRemoteUpdate(
    input: {
      installationId: string
      ref?: string
      allowAutoApply?: boolean
      onApplying?: () => void
      probe?: RemoteUpdateProbeHint
      onProbeObserved?: (observed: RemoteUpdateObservedProbe) => void
    },
    context: PluginManagementContext,
  ): Promise<ExtensionRemoteUpdateCheckResult> {
    const manager = this.ports.manager()
    context.assertCurrent()
    const snapshot = await manager.list()
    const before = snapshot.extensions.find(item => item.id === input.installationId && !item.skillOrigin)
    if (!before) throw new ExtensionOperationError('not_found', '未找到已安装的扩展记录。')
    const baseSource = this.updateSource(before)
    if (!baseSource || baseSource.kind === 'local') {
      throw new ExtensionOperationError('unavailable', '当前扩展不是远程来源，无法执行远程更新检查。')
    }
    if (marketplaceModeration.blocked({ packageId: before.packageId, origin: before.pluginOrigin }, true)) {
      throw new ExtensionOperationError('disabled', '此版本已被插件市场撤销信任。')
    }
    const inspected = await manager.inspectPluginPackage(before.id, context.signal)
    const localModified = inspected.integrity === 'changed'
    const currentMcpSignatures = summarizeMcpPermissionSignatures(inspected.mcpDeclarations, inspected.mcp?.assets)

    let source = baseSource
    const reviewedId = before.pluginOrigin?.catalogId
    if (input.ref !== undefined && !reviewedId) {
      if (source.kind !== 'github') {
        throw new ExtensionOperationError('unavailable', '仅 GitHub 来源支持指定分支或标签检查更新。')
      }
      source = { ...source, ref: input.ref }
    }

    const policy = before.updatePolicy ?? 'manual'
    const currentHostVersion = manager.getHostVersion()
    const probe = reviewedId && !isDeepStrictEqual(before.pluginOrigin?.source, source) ? undefined : input.probe
    const probeMatchesInstalled = Boolean(
      probe
      && probe.installedDigest !== undefined
      && probe.installedDigest === before.contentDigest
      && probe.installedGeneration === before.generation,
    )
    const canReuseCachedResult = (candidate: ExtensionRemoteUpdateCheckResult | undefined): candidate is ExtensionRemoteUpdateCheckResult => {
      if (!candidate) return false
      if (candidate.localModified !== localModified) return false
      if (candidate.status === 'up-to-date') return true
      if (candidate.status !== 'update-available') return false
      const wouldAutoApply =
        input.allowAutoApply === true
        && policy === 'auto-compatible'
        && !localModified
        && !candidate.breaking
        && !candidate.permissionChanged
        && !candidate.hostIncompatible
      return !wouldAutoApply
    }

    let observedCommitSha: string | undefined
    let observedEtag: string | undefined

    if (probe) {
      if (source.kind === 'github') {
        const ref = source.ref ?? 'HEAD'
        if (/^[a-f0-9]{40}$/iu.test(ref) && before.pluginOrigin?.resolvedRevision?.toLowerCase() === ref.toLowerCase()) {
          const pinnedSha = ref.toLowerCase()
          input.onProbeObserved?.({
            commitSha: pinnedSha,
            etag: probe.etag,
            installedDigest: before.contentDigest,
            installedGeneration: before.generation,
            skippedDownload: true,
          })
          return {
            extensionId: before.id,
            status: policy === 'pinned' ? 'pinned' : 'up-to-date',
            currentVersion: before.version,
            latestVersion: before.version,
            currentDigest: before.contentDigest,
            latestDigest: before.contentDigest,
            resolvedRevision: before.pluginOrigin.resolvedRevision,
            localModified,
            breaking: false,
            permissionChanged: false,
            hostIncompatible: false,
            currentHostVersion,
          }
        }
        const cacheKey = `${source.repository.toLowerCase()}::${ref}`
        const shaPromise = probe.refProbeCache?.get(cacheKey)
          ?? probeGitHubRefCommitSha({
            repository: source.repository,
            ref,
            fetchPort: this.ports.fetchPort,
            signal: context.signal,
          })
        if (probe.refProbeCache && !probe.refProbeCache.has(cacheKey)) {
          probe.refProbeCache.set(cacheKey, shaPromise)
        }
        const remoteSha = await shaPromise
        context.assertCurrent()
        if (remoteSha) {
          observedCommitSha = remoteSha
          if (probeMatchesInstalled && probe.commitSha === remoteSha && canReuseCachedResult(probe.lastResult)) {
            input.onProbeObserved?.({
              commitSha: remoteSha,
              etag: probe.etag,
              installedDigest: before.contentDigest,
              installedGeneration: before.generation,
              skippedDownload: true,
            })
            return {
              ...probe.lastResult,
              status: policy === 'pinned' ? 'pinned' : probe.lastResult.status,
              localModified,
              currentHostVersion,
            }
          }
        }
      } else if (source.kind === 'https' && probeMatchesInstalled && probe.etag && canReuseCachedResult(probe.lastResult)) {
        const etagCheck = await probeRemoteArchiveNotModified({
          url: source.url,
          etag: probe.etag,
          fetchPort: this.ports.fetchPort,
          signal: context.signal,
        })
        context.assertCurrent()
        if (etagCheck.etag) observedEtag = etagCheck.etag
        if (etagCheck.notModified) {
          input.onProbeObserved?.({
            etag: etagCheck.etag ?? probe.etag,
            installedDigest: before.contentDigest,
            installedGeneration: before.generation,
            skippedDownload: true,
          })
          return {
            ...probe.lastResult,
            status: policy === 'pinned' ? 'pinned' : probe.lastResult.status,
            localModified,
            currentHostVersion,
          }
        }
      }
    }

    const prepared = await preparePluginPackage({
      source,
      plugin: reviewedId ? this.approvedEntry(reviewedId, before.packageId).pluginName : undefined,
      stagingRoot: this.ports.stagingRoot,
      signal: context.signal,
      fetchPort: this.ports.fetchPort,
      assertLocalRead: context.assertLocalRead,
    })
    try {
      context.assertCurrent()
      if (prepared.manifest.id !== before.packageId || (before.pluginOrigin && prepared.origin.identity !== before.pluginOrigin.identity)) {
        throw new ExtensionOperationError('invalid_manifest', '远程包标识与已安装扩展来源不一致。')
      }
      const finalEtag = prepared.etag ?? observedEtag
      const updateAvailable = prepared.contentDigest !== before.contentDigest || prepared.manifest.version !== before.version
      const requiredHostVersion = prepared.manifest.minHostVersion
      const hostCmp = requiredHostVersion ? compareExtensionSemver(currentHostVersion, requiredHostVersion) : null
      const hostIncompatible = hostCmp !== null && hostCmp < 0
      const breaking = Boolean(prepared.manifest.breaking) || isMajorSemverBump(before.version, prepared.manifest.version)
      const nextMcpSignatures = summarizeMcpPermissionSignatures(prepared.mcpDeclarations, undefined, prepared.mcpSummary)
      const permissionChanged = hasExpandedPermissions(before, currentMcpSignatures, prepared.manifest, nextMcpSignatures)

      if (policy === 'pinned') {
        input.onProbeObserved?.({
          ...(observedCommitSha ? { commitSha: observedCommitSha } : {}),
          ...(finalEtag ? { etag: finalEtag } : {}),
          installedDigest: before.contentDigest,
          installedGeneration: before.generation,
          skippedDownload: false,
        })
        return {
          extensionId: before.id,
          status: 'pinned',
          currentVersion: before.version,
          latestVersion: prepared.manifest.version,
          currentDigest: before.contentDigest,
          latestDigest: prepared.contentDigest,
          resolvedRevision: prepared.origin.resolvedRevision,
          localModified,
          breaking,
          permissionChanged,
          hostIncompatible,
          ...(requiredHostVersion ? { requiredHostVersion } : {}),
          currentHostVersion,
        }
      }

      if (
        input.allowAutoApply === true
        && policy === 'auto-compatible'
        && updateAvailable
        && !localModified
        && !breaking
        && !permissionChanged
        && !hostIncompatible
      ) {
        input.onApplying?.()
        const updatedExt = await manager.installPluginPackage(prepared.directory, {
          origin: { ...prepared.origin, ...(reviewedId ? { catalogId: reviewedId } : {}) },
          contentDigest: prepared.contentDigest,
          ...(prepared.fallbackVersion ? { fallbackVersion: prepared.fallbackVersion } : {}),
          updateId: before.id,
          expectedGeneration: before.generation,
          signal: context.signal,
          assertCurrent: () => {
            context.assertCurrent()
            if (reviewedId) this.assertMarketTarget(reviewedId, source, before.packageId, before)
          },
        })
        await this.ports.changed()
        input.onProbeObserved?.({
          ...(observedCommitSha ? { commitSha: observedCommitSha } : {}),
          ...(finalEtag ? { etag: finalEtag } : {}),
          installedDigest: updatedExt.contentDigest ?? prepared.contentDigest,
          installedGeneration: updatedExt.generation,
          skippedDownload: false,
        })
        return {
          extensionId: before.id,
          status: 'up-to-date',
          currentVersion: prepared.manifest.version,
          latestVersion: prepared.manifest.version,
          currentDigest: prepared.contentDigest,
          latestDigest: prepared.contentDigest,
          resolvedRevision: prepared.origin.resolvedRevision,
          localModified: false,
          breaking: false,
          permissionChanged: false,
          hostIncompatible: false,
          ...(requiredHostVersion ? { requiredHostVersion } : {}),
          currentHostVersion,
          autoApplied: true,
        }
      }

      input.onProbeObserved?.({
        ...(observedCommitSha ? { commitSha: observedCommitSha } : {}),
        ...(finalEtag ? { etag: finalEtag } : {}),
        installedDigest: before.contentDigest,
        installedGeneration: before.generation,
        skippedDownload: false,
      })
      return {
        extensionId: before.id,
        status: updateAvailable ? 'update-available' : 'up-to-date',
        currentVersion: before.version,
        latestVersion: prepared.manifest.version,
        currentDigest: before.contentDigest,
        latestDigest: prepared.contentDigest,
        resolvedRevision: prepared.origin.resolvedRevision,
        localModified,
        breaking,
        permissionChanged,
        hostIncompatible,
        ...(requiredHostVersion ? { requiredHostVersion } : {}),
        currentHostVersion,
      }
    } finally {
      await prepared.cleanup().catch(() => undefined)
    }
  }

  async execute(raw: unknown, context: PluginManagementContext): Promise<PluginManagementResult> {
    const manager = this.ports.manager()
    let prepared: Awaited<ReturnType<typeof preparePluginPackage>> | undefined, before: InstalledExtension | undefined, id: string | undefined
    let saved = false, started = false, clearingData = false
    const run = async (): Promise<PluginManagementResult> => {
      try {
        context.assertCurrent()
        const input = parsePluginManagementRequest(structuredClone(raw))
        if (input.action === 'update' || (input.action === 'install' && ('catalogId' in input || input.source.kind !== 'local'))) {
          await marketplaceModeration.refresh()
          context.assertCurrent()
        }
        if (input.action === 'capability') {
          const { manageAgentCapabilities } = await import('./capability-management')
          return await manageAgentCapabilities(input.request, context)
        }
        if (input.action === 'verify') return { status: 'completed', ...await this.verify(input.installationId, context) }
        const snapshot = await manager.list(), installed = snapshot.extensions
        if (input.action === 'list') return { status: 'completed', installations: installed.filter(item => !item.skillOrigin).map(summary), retained: snapshot.retained?.filter(item => !item.managedSkill) }
        if (input.action === 'search_marketplace') {
          const connections = await this.listLiveConnections(context)
          context.assertCurrent()
          const result = searchPluginMarketplaceCatalog({
            queries: input.queries,
            rules: this.ports.discoveryRules?.(),
            shelf: input.shelf,
            capability: input.capability,
            limit: input.limit,
            catalog: this.currentMarketplaceEntries(),
          })
          const items: PluginMarketplaceSearchItem[] = result.entries.map(entry => {
            const installedMatch = findInstalledForCatalogEntry(entry, installed)
            const directConnectionMatch = !installedMatch ? findConnectionForCatalogEntry(entry, connections) : undefined
            const ownedMcp = collectOwnedCatalogConnections(entry, installedMatch, connections)
            const pendingAuth = ownedMcp.find(connectionNeedsRemoteAuth)
            const isInstalled = Boolean(installedMatch || directConnectionMatch)
            return {
              id: entry.id,
              name: entry.name,
              category: entry.category,
              shelfTitle: shelfTitleForCategory(entry.category),
              ...(entry.featured ? { featured: true } : {}),
              summary: entry.summary,
              capabilities: [...entry.capabilities],
              authMode: entry.authMode,
              authBadge: entry.authBadge,
              sourceKind: entry.source.kind,
              author: entry.author,
              installed: isInstalled,
              status: !isInstalled ? 'marketplace' : !(installedMatch?.enabled ?? directConnectionMatch?.enabled) ? 'disabled'
                : pendingAuth ? 'needs_auth' : ownedMcp.some(conn => !conn.enabled || conn.availability?.dependencies === 'missing')
                  ? 'needs_config' : 'installed',
              ...(entry.contracts && { contractHints: entry.contracts }),
              ...(installedMatch ? { enabled: installedMatch.enabled, installationId: installedMatch.id } : directConnectionMatch ? { enabled: directConnectionMatch.enabled } : {}),
              ...(ownedMcp.length ? { serverIds: ownedMcp.map(conn => conn.serverId) } : {}),
              ...(pendingAuth ? { needsAuth: true, needsAuthServerId: pendingAuth.serverId } : isInstalled ? { needsAuth: false } : {}),
              ...(entry.prerequisiteNote ? { prerequisiteNote: entry.prerequisiteNote } : {}),
            }
          })
          return {
            status: 'completed',
            marketplace: {
              total: result.total,
              matched: result.matched,
              items,
            },
          }
        }
        if (input.action === 'install' && 'catalogId' in input) {
          const entry = findCatalogEntryById(input.catalogId, this.currentMarketplaceEntries())
          if (!entry) throw new Error('plugin_marketplace_entry_not_found')
          if (entry.source.kind === 'mcp-stdio' && !isControlledExternalMcpCommand(entry.source.command)) {
            throw new Error('plugin_marketplace_entry_unavailable')
          }
          const desiredEnabled = input.enabled ?? true
          const scope = desiredEnabled ? resolvePluginInstallScope('agent', context.sessionId, input.scope) : { kind: 'install' as const }
          const dependency = context.dependencyPackageId
          if (dependency && (scope.kind !== 'install' || entry.source.kind === 'mcp-http'
            || (entry.source.kind === 'mcp-stdio' && dependency !== entry.packageIds[0]))) throw new Error('repair_plan_changed')
          const existingConnections = dependency || scope.kind === 'provider' ? [] : await this.listLiveConnections(context)
          context.assertCurrent()
          const existingExt = entry.source.kind === 'mcp-http' ? undefined : findInstalledForCatalogEntry(entry, installed)
          const existingDirectConn = entry.source.kind === 'mcp-http' ? findConnectionForCatalogEntry(entry, existingConnections) : undefined
          if (entry.source.kind === 'mcp-http' && existingDirectConn?.enabled && desiredEnabled) {
            const pendingAuth = connectionNeedsRemoteAuth(existingDirectConn) ? existingDirectConn.serverId : undefined
            return {
              status: 'completed',
              saved: false,
              message: pendingAuth
                ? `${entry.name} 已安装，但仍需完成登录或密钥配置。`
                : `${entry.name} 已经安装并启用。`,
              catalogInstall: {
                catalogId: entry.id,
                name: entry.name,
                authMode: entry.authMode,
                serverIds: [existingDirectConn.serverId],
                ...(pendingAuth ? { needsAuthServerId: pendingAuth } : {}),
              },
            }
          }
          if (existingExt) {
            const ownedMcp = collectOwnedCatalogConnections(entry, existingExt, existingConnections)
            const pendingAuth = ownedMcp.find(connectionNeedsRemoteAuth)
            const verified = await this.verify(existingExt.id, context)
            const serverIds = [...new Set([
              ...(verified.verification?.mcpServers.map(item => item.id) ?? []),
              ...ownedMcp.map(conn => conn.serverId),
            ])]
            return {
              status: 'completed',
              saved: false,
              message: pendingAuth
                ? `${entry.name} 已经安装，但仍需完成登录或密钥配置。`
                : '插件已经安装；修改请使用 update 或 set_enabled。',
              ...verified,
              catalogInstall: {
                catalogId: entry.id,
                name: entry.name,
                authMode: entry.authMode,
                serverIds,
                ...(pendingAuth ? { needsAuthServerId: pendingAuth.serverId } : {}),
              },
            }
          }

          if (entry.source.kind === 'github' || entry.source.kind === 'https') {
            this.approvedEntry(entry.id)
            prepared = await preparePluginPackage({
              source: entry.source,
              plugin: entry.pluginName,
              stagingRoot: this.ports.stagingRoot,
              signal: context.signal,
              fetchPort: this.ports.fetchPort,
              assertLocalRead: context.assertLocalRead,
            })
            context.assertCurrent()
          }

          if (dependency && prepared && prepared.manifest.id !== dependency) throw new Error('repair_package_id_mismatch')
          const direct = entry.source.kind === 'mcp-http' ? planCatalogHttpInstall(entry.source, existingConnections) : undefined
          const companions = dependency || scope.kind === 'provider' ? [] : (entry.companionMcp ?? []).map(decl => planCatalogHttpInstall(decl, existingConnections))
          const previousConnections = direct ? direct.before : companions.length
            ? { companionMcp: companions.map(plan => plan.before) }
            : null
          const approval = await context.approve([{
            key: 'plugins',
            label: `从插件市场安装 ${entry.name}`,
            before: JSON.parse(JSON.stringify(previousConnections)),
            after: JSON.parse(JSON.stringify({
              action: 'install',
              target: 'personal',
              scope,
              catalogId: entry.id,
              name: entry.name,
              author: entry.author,
              capabilities: entry.capabilities,
              authMode: entry.authMode,
              enabled: desiredEnabled,
              source: entry.source,
              ...(companions.length ? { companionMcp: companions.map(plan => plan.decl) } : {}),
              ...(prepared ? {
                origin: prepared.origin,
                contentDigest: prepared.contentDigest,
                fileCount: prepared.fileCount,
                components: prepared.manifest.contributes,
                mcp: prepared.mcpSummary,
                diagnostics: prepared.diagnostics,
              } : {}),
            })),
          }], false)
          if (!approval.approved) return { status: approval.status === 'cancelled' ? 'cancelled' : 'blocked', saved: false, message: approval.message }
          context.assertCurrent()
          started = true
          const approvedServiceContext: ServiceConfigurationContext = {
            ...context,
            sessionId: scope.kind === 'session' ? context.sessionId : '',
            approve: async () => ({ approved: true }),
          }

          if (direct) {
            const httpOutcome = await this.installHostHttpMcpDeclaration({
              plan: direct,
              context: approvedServiceContext,
              enabled: desiredEnabled,
            })
            if (!httpOutcome.ok) throw new Error(httpOutcome.message)
            saved = true
            const serverIds = httpOutcome.serverId ? [httpOutcome.serverId] : []
            if (desiredEnabled) await this.bindCatalogServers(serverIds, scope, context)
            await this.ports.changed()
            return {
              status: httpOutcome.warning ? 'partial' : 'completed',
              saved: true,
              message: httpOutcome.warning ?? (httpOutcome.needsAuthServerId
                ? `${entry.name} 已安装，请完成账号授权或密钥配置。`
                : `${entry.name} 已安装。`),
              catalogInstall: {
                catalogId: entry.id, scope,
                name: entry.name,
                authMode: entry.authMode,
                serverIds,
                ...(httpOutcome.warning && { warning: httpOutcome.warning }),
                ...(httpOutcome.needsAuthServerId ? { needsAuthServerId: httpOutcome.needsAuthServerId } : {}),
              },
            }
          }

          if (entry.source.kind === 'mcp-stdio') {
            const stdioResult = await installCatalogStdioExtension({
              entry,
              manager: this.ports.manager,
              changed: this.ports.changed,
              catalogStorageRoot: this.ports.catalogStorageRoot,
              signal: context.signal,
            })
            if (!stdioResult.installation?.installationId) {
              throw new Error(stdioResult.message ?? 'plugin_management_failed')
            }
            id = stdioResult.installation.installationId
            saved = Boolean(stdioResult.saved)
            if (!desiredEnabled && stdioResult.installation.enabled) {
              const latest = (await manager.list()).extensions.find(item => item.id === id)
              if (latest) {
                await manager.setEnabled(id, false, { expectedGeneration: latest.generation, assertCurrent: context.assertCurrent })
                saved = true
                await this.ports.changed()
              }
            }
          } else {
            const installedPkg = await manager.installPluginPackage(prepared!.directory, {
              origin: { ...prepared!.origin, catalogId: entry.id },
              contentDigest: prepared!.contentDigest,
              ...(prepared!.fallbackVersion ? { fallbackVersion: prepared!.fallbackVersion } : {}),
              enabled: desiredEnabled,
              signal: context.signal,
              assertCurrent: () => {
                context.assertCurrent()
                if (entry.source.kind === 'github' || entry.source.kind === 'https') this.assertMarketTarget(entry.id, entry.source, prepared!.manifest.id)
              },
              onCommitted: value => { saved = true; id = value },
            })
            id = installedPkg.id
            saved = true
            if (!desiredEnabled && installedPkg.enabled) {
              await manager.setEnabled(installedPkg.id, false, { expectedGeneration: installedPkg.generation, assertCurrent: context.assertCurrent })
            }
            await this.ports.changed()
          }
          const checked = await this.verify(id, context)
          const catalogInstall: PluginCatalogInstallSummary = dependency ? {
            catalogId: entry.id, scope, name: entry.name, authMode: entry.authMode,
            serverIds: checked.verification?.mcpServers.map(item => item.id) ?? [],
          } : await this.assembleHostCatalogPlugin({
            entry, companions, scope,
            installationId: id,
            verifiedServerIds: checked.verification?.mcpServers.map(item => item.id) ?? [],
            initialNeedsAuthServerId: checked.verification?.mcpServers.find(item => item.availability?.state === 'needs_auth')?.id,
            context: approvedServiceContext,
            enabled: desiredEnabled,
          })
          return {
            status: checked.installation?.diagnostics.some(item => item.severity === 'error') || catalogInstall.warning ? 'partial' : 'completed',
            saved,
            message: catalogInstall.needsAuthServerId
              ? `${entry.name} 已安装，请完成账号授权或密钥配置。`
              : catalogInstall.warning
                ? `${entry.name} 已安装（${catalogInstall.warning}）。`
                : `${entry.name} 已安装。`,
            ...checked,
            catalogInstall,
          }
        }
        if (input.action === 'author_engine') {
          const { engineDiagnostic } = await import('../providers/local/model-adaptation')
          const { draftEngine, writeEngineDraft } = await import('./inference-engine-author')
          const signal = context.signal ?? new AbortController().signal
          let draft
          try {
            const spec = input.engine
            draft = await draftEngine(input.slug, context.engineReview ? context.engineReview.prepare(spec) : spec, signal)
          }
          catch (error) {
            signal.throwIfAborted()
            const message = error instanceof SyntaxError ? 'model_engine_json_invalid'
              : error instanceof Error && /^model_\w+$/u.test(error.message) ? error.message : 'model_engine_invalid'
            return { status: 'failed', message, diagnostic: engineDiagnostic(message, error, raw) }
          }
          context.assertCurrent()
          const engine = { packageId: draft.descriptor.id, model: draft.descriptor.model, digest: draft.digest }
          const answer = await context.approve([{ key: 'plugins', label: '创建推理引擎插件 · ' + engine.model, before: null,
            after: { ...engine, slug: input.slug, files: [...draft.documents.keys()] } }], false)
          if (!answer.approved) return { status: answer.status === 'cancelled' ? 'cancelled' : 'blocked', message: answer.message }
          context.assertCurrent()
          const authoring = await writeEngineDraft(input.slug, draft, signal)
          context.grantAuthoringLease?.(authoring.sourcePath)
          return { status: 'completed', authoring, engine, saved: true }
        }
        if (input.action === 'prepare_authoring') {
          if (input.installationId) {
            const target = installed.find(item => item.id === input.installationId && !item.skillOrigin)
            if (!target) throw new Error('plugin_installation_not_found')
            const localSource = target.pluginOrigin?.source.kind === 'local' ? target.pluginOrigin.source.path : target.sourceDirectory
            if (!localSource || !isManagedAuthoringPluginSourcePath(localSource)) {
              throw new Error('plugin_authoring_source_not_managed')
            }
            const inferredSlug = path.basename(path.dirname(localSource))
            const ensured = ensureManagedPluginAuthoringDirectory(inferredSlug)
            context.grantAuthoringLease?.(ensured.sourcePath)
            return {
              status: 'completed',
              saved: false,
              installation: summary(target),
              authoring: { slug: ensured.slug, sourcePath: ensured.sourcePath, existingInstallationId: target.id },
            }
          }
          const ensured = ensureManagedPluginAuthoringDirectory(input.slug!)
          context.grantAuthoringLease?.(ensured.sourcePath)
          const existing = installed.find(item => !item.skillOrigin && sameLocalPath(
            item.pluginOrigin?.source.kind === 'local' ? item.pluginOrigin.source.path : item.sourceDirectory,
            ensured.sourcePath,
          ))
          return {
            status: 'completed',
            saved: false,
            ...(existing ? { installation: summary(existing) } : {}),
            authoring: {
              slug: ensured.slug,
              sourcePath: ensured.sourcePath,
              ...(existing ? { existingInstallationId: existing.id } : {}),
            },
          }
        }
        if (input.action === 'generate_language_pack') {
          if (!this.ports.createLanguagePackTranslator) {
            throw new Error('plugin_language_pack_translator_unavailable')
          }
          const translateBatch = await this.ports.createLanguagePackTranslator(context)
          context.assertCurrent()
          const ensured = ensureManagedPluginAuthoringDirectory(input.slug)
          const existing = installed.find(item => !item.skillOrigin && sameLocalPath(
            item.pluginOrigin?.source.kind === 'local' ? item.pluginOrigin.source.path : item.sourceDirectory,
            ensured.sourcePath,
          ))
          const shouldActivate = input.activate !== false
          const fallbackLocale = inferLanguagePackFallbackLocale(input.locale, input.fallbackLocale)
          const approval = await context.approve([{
            key: 'plugins',
            label: `生成并安装全量语言包插件 ${input.label} (${input.locale})`,
            before: existing ? JSON.parse(JSON.stringify(summary(existing))) : null,
            after: JSON.parse(JSON.stringify({
              action: 'generate_language_pack',
              slug: ensured.slug,
              sourcePath: ensured.sourcePath,
              locale: input.locale,
              label: input.label,
              fallbackLocale,
              activate: shouldActivate,
            })),
          }], false)
          if (!approval.approved) return { status: approval.status === 'cancelled' ? 'cancelled' : 'blocked', saved: false, message: approval.message }
          context.assertCurrent()
          started = true
          const pluginSourceTables = await manager.collectPluginSourceMessageTables()
          const authored = await authorFullLanguagePackDirectory({
            slug: ensured.slug,
            sourcePath: ensured.sourcePath,
            locale: input.locale,
            label: input.label,
            ...(input.name ? { name: input.name } : {}),
            ...(input.description ? { description: input.description } : {}),
            fallbackLocale,
            ...(input.instructions ? { instructions: input.instructions } : {}),
            ...(this.ports.languagePackBatchSize ? { batchSize: this.ports.languagePackBatchSize } : {}),
            ...(this.ports.languagePackConcurrency ? { concurrency: this.ports.languagePackConcurrency } : {}),
            pluginSourceTables,
            signal: context.signal ?? new AbortController().signal,
            translateBatch,
          })
          context.assertCurrent()
          let installedExt = existing
            ? await manager.updateDirectory(existing.id, ensured.sourcePath)
            : await manager.installDirectory(ensured.sourcePath, { initialEnabled: true })
          if (!installedExt.enabled) {
            installedExt = await manager.setEnabled(installedExt.id, true)
          }
          saved = true
          id = installedExt.id
          context.grantAuthoringLease?.(ensured.sourcePath)
          await this.ports.changed()
          const preferenceValue = `ext:${installedExt.id}:${input.locale}`
          if (shouldActivate && this.ports.activateLanguagePack) {
            await this.ports.activateLanguagePack(installedExt.id, input.locale)
          }
          return {
            status: 'completed',
            saved: true,
            message: shouldActivate
              ? `已生成并安装启用「${input.label}」全量语言包（${authored.translatedKeys}/${authored.totalKeys} 条主词条），并已切换界面语言；可在「插件 → 已安装」中随时开启或关闭。`
              : `已生成并安装「${input.label}」全量语言包（${authored.translatedKeys}/${authored.totalKeys} 条主词条），可在「设置 → 界面语言」中切换或在「插件 → 已安装」中管理。`,
            installation: summary(installedExt),
            authoring: {
              slug: ensured.slug,
              sourcePath: ensured.sourcePath,
              ...(existing ? { existingInstallationId: existing.id } : {}),
            },
            languagePack: {
              locale: input.locale,
              label: input.label,
              preferenceValue,
              translatedKeys: authored.translatedKeys,
              totalKeys: authored.totalKeys,
            },
          }
        }
        if (input.action === 'export_theme') {
          const colors = this.ports.readAppearanceColors ? this.ports.readAppearanceColors() : loadConfig().appearance?.colors ?? undefined
          const labelPrefix = input.name?.trim() || input.slug
          const themes = exportAppearanceColorsToExtensionThemes(colors, { idPrefix: input.slug, labelPrefix })
          if (!themes.length) throw new Error('plugin_export_theme_empty')
          const ensured = ensureManagedPluginAuthoringDirectory(input.slug)
          const existing = installed.find(item => !item.skillOrigin && sameLocalPath(
            item.pluginOrigin?.source.kind === 'local' ? item.pluginOrigin.source.path : item.sourceDirectory,
            ensured.sourcePath,
          ))
          const approval = await context.approve([{
            key: 'plugins',
            label: '导出外观配色为主题插件草稿',
            before: existing ? JSON.parse(JSON.stringify(summary(existing))) : null,
            after: JSON.parse(JSON.stringify({ action: 'export_theme', slug: ensured.slug, sourcePath: ensured.sourcePath, themeCount: themes.length })),
          }], false)
          if (!approval.approved) return { status: approval.status === 'cancelled' ? 'cancelled' : 'blocked', saved: false, message: approval.message }
          context.assertCurrent()
          const manifestDoc = {
            $schema: AGENT_PLUGIN_SCHEMA,
            name: `local.${ensured.slug}`,
            version: '0.1.0',
            description: input.description?.trim() || `${labelPrefix} 主题扩展`,
            extensions: {
              'com.hongbaoshu': {
                schemaVersion: 1,
                displayName: labelPrefix,
                contributes: { themes },
              },
            },
          }
          await fs.writeFile(path.join(ensured.sourcePath, 'plugin.json'), `${JSON.stringify(manifestDoc, null, 2)}\n`, 'utf8')
          saved = true
          context.grantAuthoringLease?.(ensured.sourcePath)
          return {
            status: 'completed',
            saved: true,
            message: '已将当前个人外观配色写入受管创作目录；可继续调用 install 或 update 安装启用。',
            ...(existing ? { installation: summary(existing) } : {}),
            authoring: {
              slug: ensured.slug,
              sourcePath: ensured.sourcePath,
              ...(existing ? { existingInstallationId: existing.id } : {}),
            },
          }
        }
        if (input.action === 'clear_data') {
          const retained = snapshot.retained?.find(item => item.id === input.installationId && !item.managedSkill)
          if (!retained) throw new Error('plugin_retained_data_not_found')
          id = retained.id
          const approval = await context.approve([{ key: 'plugins', label: '清除插件保留数据', before: JSON.parse(JSON.stringify(retained)), after: { action: 'clear_data', installationId: retained.id } }], false)
          if (!approval.approved) return { status: approval.status === 'cancelled' ? 'cancelled' : 'blocked', saved: false, message: approval.message }
          started = true
          clearingData = true
          await manager.clearData(retained.id, { expectedGeneration: retained.generation, assertCurrent: context.assertCurrent, onCommitted: () => { saved = true } })
          await this.ports.changed()
          return { status: 'completed', saved: true, message: '插件保留数据已清除；工作区源文件和会话历史保留。' }
        }
        if ('installationId' in input) {
          id = input.installationId; before = installed.find(item => item.id === id && !item.skillOrigin)
          if (!before) throw new Error('plugin_installation_not_found')
        }
        if (input.action === 'settings') return { status: 'completed', installation: summary(before!), settings: publicSettings(before!) }
        if (input.action === 'set_settings') {
          for (const { key, value } of input.changes) {
            const setting = before!.contributes.settings.find(setting => setting.id === key)
            if (!setting || !acceptsExtensionSetting(setting, value)) throw new Error('plugin_setting_value_invalid')
          }
        }
        const catalogId = input.action === 'install' ? context.catalogInstallId : before?.pluginOrigin?.catalogId
        let assertTarget = context.assertCurrent
        if (input.action === 'install' || input.action === 'update') {
          let source = input.action === 'install' ? input.source : this.updateSource(before!)
          if (!source) throw new Error('plugin_source_unbound')
          if (input.action === 'update' && input.ref !== undefined && !catalogId) {
            if (source.kind !== 'github') throw new Error('plugin_update_ref_requires_github')
            source = { ...source, ref: input.ref }
          }
          if (catalogId) {
            const reviewedSource = source
            assertTarget = () => {
              context.assertCurrent()
              this.assertMarketTarget(catalogId, reviewedSource, prepared?.manifest.id, before)
            }
            assertTarget()
            if (input.action === 'install' && this.approvedEntry(catalogId).pluginName !== input.plugin) throw new Error('plugin_marketplace_entry_changed')
          }
          prepared = await preparePluginPackage({
            source,
            plugin: input.action === 'install' ? input.plugin : catalogId ? this.approvedEntry(catalogId).pluginName : undefined,
            stagingRoot: this.ports.stagingRoot,
            signal: context.signal,
            fetchPort: this.ports.fetchPort,
            assertLocalRead: context.assertLocalRead,
          })
          context.assertCurrent()
          if (input.action === 'install') {
            const existing = installed.find(item => item.packageId === prepared!.manifest.id)
            if (existing) {
              if (existing.skillOrigin || existing.pluginOrigin ? existing.pluginOrigin?.identity !== prepared.origin.identity
                : prepared.origin.source.kind !== 'local' || !sameLocalPath(existing.sourceDirectory, prepared.origin.source.path)) throw new Error('plugin_source_conflict')
              return { status: 'completed', saved: false, message: '插件已经安装；修改请使用 update 或 set_enabled。', ...await this.verify(existing.id, context) }
            }
          } else if (prepared.manifest.id !== before!.packageId || before!.pluginOrigin && prepared.origin.identity !== before!.pluginOrigin.identity) throw new Error('plugin_update_source_changed')
        }
        const approval = await context.approve([{ key: 'plugins', label: '插件管理', before: before ? JSON.parse(JSON.stringify(input.action === 'set_settings' ? { installation: summary(before), settings: publicSettings(before) } : summary(before))) : null,
          after: JSON.parse(JSON.stringify({ ...input, target: 'personal', ...(prepared ? { origin: prepared.origin, contentDigest: prepared.contentDigest,
            fileCount: prepared.fileCount, components: prepared.manifest.contributes, mcp: prepared.mcpSummary, diagnostics: prepared.diagnostics } : {}) })),
        }], false)
        if (!approval.approved) return { status: approval.status === 'cancelled' ? 'cancelled' : 'blocked', saved: false, message: approval.message }
        context.assertCurrent()
        if (before) {
          const current = (await manager.list()).extensions.find(item => item.id === before!.id)
          const sameIdentity = Boolean(
            current
            && current.id === before.id
            && current.generation === before.generation
            && current.contentDigest === before.contentDigest
            && current.enabled === before.enabled,
          )
          const unchanged = input.action === 'set_settings'
            ? sameIdentity && input.changes.every(({ key }) => current!.settings[key] === before!.settings[key])
            : sameIdentity
          if (!unchanged) throw new Error('plugin_installation_changed_since_review')
        }
        started = true
        let localBackupPath: string | undefined
        if (input.action === 'set_settings') {
          const updated = await manager.updateSettings(input.installationId, Object.fromEntries(input.changes.map(change => [change.key, change.value])), { expectedGeneration: before!.generation, expectedSettings: before!.settings,
            assertCurrent: context.assertCurrent, onCommitted: () => { saved = true } })
          await this.ports.changed()
          return { status: 'completed', saved: true, installation: summary(updated), settings: publicSettings(updated) }
        } else if (prepared) {
          const installed = await manager.installPluginPackage(prepared.directory, {
            origin: { ...prepared.origin, ...(catalogId ? { catalogId } : {}) }, contentDigest: prepared.contentDigest,
            ...(prepared.fallbackVersion ? { fallbackVersion: prepared.fallbackVersion } : {}),
            ...(input.action === 'update' && input.localChanges ? { localChanges: input.localChanges } : {}),
            onLocalBackupCreated: backupDir => { localBackupPath = backupDir },
            enabled: input.action === 'install' ? input.enabled ?? true : undefined, updateId: input.action === 'update' ? input.installationId : undefined,
            expectedGeneration: before?.generation, signal: context.signal, assertCurrent: assertTarget, onCommitted: value => { saved = true; id = value } })
          id = installed.id; saved = true
          if (input.action === 'install' && input.enabled !== undefined && installed.enabled !== input.enabled) {
            await manager.setEnabled(installed.id, input.enabled, { expectedGeneration: installed.generation, assertCurrent: context.assertCurrent })
          }
        } else if (input.action === 'set_enabled') {
          await manager.setEnabled(input.installationId, input.enabled, { expectedGeneration: before!.generation, assertCurrent: context.assertCurrent, onCommitted: () => { saved = true } })
        } else if (input.action === 'uninstall') {
          await manager.uninstall(input.installationId, { keepData: input.keepData, expectedGeneration: before!.generation, assertCurrent: context.assertCurrent, onCommitted: () => { saved = true } })
        }
        await this.ports.changed()
        if (input.action === 'uninstall') {
          const retained = (await manager.list()).retained?.filter(item => item.id === input.installationId)
          return { status: 'completed', saved: true, retained, message: retained?.some(item => item.hasData) ? '插件已卸载；用户数据已保留，可用 clear_data 清除。' : '插件已卸载，没有保留的插件用户数据。' }
        }
        const checked = await this.verify(id!, context)
        return {
          status: checked.installation?.diagnostics.some(item => item.severity === 'error') ? 'partial' : 'completed',
          saved,
          ...(localBackupPath ? { backupPath: localBackupPath, message: `已将本地修改备份至 ${localBackupPath} 并完成热更新。` } : {}),
          ...checked,
        }
      } catch (error) {
        if (error instanceof ToolObjectInputError && !started && !saved) {
          return { status: 'failed', message: error.path === '/engineJson' ? 'model_engine_json_invalid' : 'plugin_management_invalid',
            diagnostic: error.diagnostic }
        }
        if (clearingData && !saved) return { status: 'completion_unknown', message: `数据清理未完成，请先 list 核对保留状态。${error instanceof Error ? error.message : String(error)}` }
        if (started && !saved) {
          try {
            const current = (await manager.list()).extensions.find(item => id ? item.id === id : item.packageId === prepared?.manifest.id)
            if (!before && current && error instanceof ExtensionOperationError && error.code === 'already_installed' && current.pluginOrigin?.identity === prepared?.origin.identity) {
              return { status: 'completed', saved: false, message: '另一操作已安装同来源插件；请核对当前状态。', ...await this.verify(current.id, context) }
            }
            if (before ? !current || current.contentDigest !== before.contentDigest || current.enabled !== before.enabled || JSON.stringify(current.settings) !== JSON.stringify(before.settings) : Boolean(current)) return { status: 'completion_unknown', message: '插件或设置状态已变化，但本次提交尚未确认；请先 list/settings/verify，不要重复提交。' }
          } catch { return { status: 'completion_unknown', message: '无法核对提交状态；请先 list/verify。' } }
        }
        return { status: saved ? 'partial' : context.signal?.aborted ? 'cancelled' : 'failed', saved,
          message: error instanceof Error ? error.message : 'plugin_management_failed', ...(id ? { installations: await manager.list().then(state => state.extensions.filter(item => item.id === id).map(summary)).catch(() => []) } : {}) }
      }
    }
    const result = await run()
    try { await prepared?.cleanup() } catch { return { ...result, status: result.status === 'completed' ? 'partial' : result.status, message: `${result.message ?? ''} 临时包未能清理；请以上述提交状态为准。` } }
    return result
  }
}
let current: PluginManagementService | undefined
export function installPluginManagementService(service: PluginManagementService) { current = service; return () => { if (current === service) current = undefined } }
export function currentPluginManagementService() { return current }
