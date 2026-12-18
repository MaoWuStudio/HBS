// SPDX-License-Identifier: MPL-2.0
import { getActiveMarketplaceCatalogEntries } from '../extensions/marketplace-catalog-service'
import { marketplaceModeration } from '../extensions/marketplace-moderation'
import { mcpToolPreferenceKey } from '@shared/tools/toolConfiguration'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AssetInventoryEntry, AssetInventoryResult, AssetManifest, McpServerAsset } from '@shared/assets/assetContracts'
import { parseServiceConfigurationRequest, ServiceConfigurationFieldError, type ServiceConfigurationResult, type ServiceConnectionSummary, type ServiceCredentialPrompt } from '@shared/contracts/serviceConnections'
import { listHostMcpTrustedRuntimeProjections, resolveHostMcpTrustedRuntime } from '../tools/mcp/mcp-trusted-runtime-authority'
import { assessMcpServerAssetEligibility } from '@shared/assets/mcpStdioLaunch'
import type { McpServerInspectionResult } from '@shared/extensions/mcp'
import { projectMcpConnectionAvailability, type McpConnectionObservationContext } from './mcp-connection-status'
import type { SettingsExecutionContext } from './app-settings-service'
import { loadWebSearchSettings, saveWebSearchSettings, testWebSearchConnection } from './config-store'
import { createHostMcpAssetProvenance, hostMcpToolBindingIdentity, resolveHostMcpServerConfiguration, resolveHostMcpServerToolBinding, revalidateHostMcpServerToolBinding } from '../harness/mcp/mcp-host-asset-registry'
import { createMcpAuthenticationBinding, mcpAuthentication } from '../tools/mcp/mcp-authentication'
import {
  readHostMcpServerOverride,
  readMcpAuthenticationConfiguration,
  removeHostMcpServerOverride,
  removeMcpAuthenticationConfiguration,
  saveHostMcpServerOverride,
  saveMcpAuthenticationConfiguration,
} from '../tools/mcp/mcp-authentication-config'
import { redactMcpDiagnosticText } from '../tools/mcp/mcp-diagnostics'
import { inspectMcpServer } from '../tools/mcp/mcp-server-inspector'
import { getMcpServerRuntime, retireMcpServerDefinition } from '../tools/mcp/mcp-server-lifecycle'
import { closeMcpServerSessionConnections, getObservedSessionMcpServerInfo } from '../tools/mcp/mcp-session-connections'
import { invalidateMcpDiscoveryInspectionCache, mcpDiscoveryInspectionCache } from '../tools/mcp/mcp-discovery-inspection-cache'
import { prepareMcpCredentialMigration } from '../persistence/mcp-credential-store'
import { getSessionById, getSessionMetadata, updateSessionMeta } from '../persistence/database/app-database'
import { cleanupRemovedMcpServerReferences } from './mcp-reference-cleanup'
import { invalidateAllSessionRuntimeAssetInventories } from '../harness/agents/agent-runtime-assembly'
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import { resolveMcpToolTimeoutMs } from '@shared/extensions/mcp'
import { readMcpToolTimeoutPreference, saveMcpToolTimeoutPreference } from '../tools/mcp/mcp-tool-timeout-preferences'

export interface ServiceConfigurationContext extends SettingsExecutionContext, McpConnectionObservationContext {
  readonly workspacePath?: string | null
  /** Host-only proof of current local Full Access; never accepted from tool/Renderer arguments. */
  readonly assertWorkspaceStdioInspection?: () => void
  /** Host marketplace approval. Null authorizes a new personal connection only. */
  readonly catalogHttpTarget?: Pick<ServiceConnectionSummary, 'serverId' | 'url' | 'name' | 'enabled'> | null
}
type Configuration = ReturnType<typeof resolveHostMcpServerConfiguration> & { authenticationRevision?: string }
type MutationGuard = { assertCurrent(): void; onCommitted?(): void }

function webSearchConfigurationRevision(settings: ReturnType<typeof loadWebSearchSettings>, includeCredentials: boolean): string {
  return JSON.stringify(includeCredentials ? settings : {
    ...settings,
    providers: settings.providers.map(({ hasApiKey: _hasApiKey, runtimeAvailable: _runtimeAvailable, ...provider }) => provider),
  })
}

const publicInventoryFailureCodes = new Set([
  'asset_scan_time_budget_exceeded', 'asset_scan_directory_entry_budget_exceeded', 'asset_scan_file_count_budget_exceeded',
  'asset_scan_total_bytes_budget_exceeded', 'asset_scan_file_bytes_exceeded', 'asset_scan_json_node_budget_exceeded',
  'asset_scan_json_depth_budget_exceeded', 'asset_scan_not_regular_file', 'asset_scan_manifest_invalid',
  'asset_workspace_scan_authority_required', 'asset_workspace_scan_path_outside_root',
  'asset_workspace_scan_read_identity_changed', 'asset_workspace_scan_authority_changed',
])

function redactServiceMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const cleaned = redactMcpDiagnosticText(raw)
    .replace(/[A-Za-z]:\\[^\s"',;)]+/gu, '[path]')
    .trim()
  return cleaned || fallback
}

function safeRelativeInventoryPath(
  manifestPath: string,
  roots: Readonly<{ profileRoot: string; workspaceRoot: string | null }>,
): string | undefined {
  if (!manifestPath || !path.isAbsolute(manifestPath)) return undefined
  for (const candidateRoot of [roots.workspaceRoot, roots.profileRoot]) {
    if (!candidateRoot || !path.isAbsolute(candidateRoot)) continue
    const rel = path.relative(path.resolve(candidateRoot), path.resolve(manifestPath))
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const normalized = rel.replace(/\\/gu, '/')
      if (!/\bsk-[A-Za-z0-9_-]{6,}/iu.test(normalized)) return normalized
    }
  }
  return undefined
}

function projectObservedServerInfo(
  serverInfo: McpServerInspectionResult['serverInfo'],
): ServiceConnectionSummary['serverInfo'] {
  if (!serverInfo) return undefined
  const name = typeof serverInfo.name === 'string' && serverInfo.name.trim() ? serverInfo.name.trim() : undefined
  const version = typeof serverInfo.version === 'string' && serverInfo.version.trim() ? serverInfo.version.trim() : undefined
  if (!name && !version) return undefined
  return {
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
  }
}

export class ServiceConfigurationService {
  private readonly checks = new Map<string, { digest: string; result: McpServerInspectionResult }>()
  requestCredential(prompt: Omit<ServiceCredentialPrompt, 'requestId'>, signal?: AbortSignal) {
    return this.ports.credential(prompt, signal)
  }
  constructor(private readonly ports: {
    inventory: (input: { kinds: ['mcp-server']; workspacePath?: string | null; sessionId?: string }) => Promise<AssetInventoryResult>
    writeAsset: (input: { scope: 'profile' | 'workspace'; workspacePath?: string | null; asset: AssetManifest }, guard?: MutationGuard) => Promise<unknown>
    deleteAsset: (input: { scope: 'profile' | 'workspace'; workspacePath?: string | null; kind: 'mcp-server'; id: string }, guard: MutationGuard) => Promise<unknown>
    credential: (prompt: Omit<ServiceCredentialPrompt, 'requestId'>, signal?: AbortSignal) => Promise<string | undefined>
    openAuthorization: (url: string) => Promise<void>
    changed: () => void
  }) {}

  private binding(serverId: string, context: ServiceConfigurationContext) {
    return resolveHostMcpServerToolBinding({ serverId, workspacePath: context.workspacePath, ...(context.sessionId ? { sessionId: context.sessionId } : {}) })
  }
  private auth(serverId: string, context: ServiceConfigurationContext) {
    const binding = this.binding(serverId, context)
    if (binding.asset.transport !== 'http') throw new Error('mcp_remote_configuration_required')
    const authentication = createMcpAuthenticationBinding(binding.asset, createHostMcpAssetProvenance(binding), () => {
      if (!revalidateHostMcpServerToolBinding(binding)) throw new Error('mcp_asset_authority_changed')
    })
    return { binding, authentication }
  }
  clearCheckCache(serverId?: string) {
    for (const [key] of this.checks) if (!serverId || JSON.parse(key)[1] === serverId) this.checks.delete(key)
  }
  private changed(serverId?: string) {
    this.clearCheckCache(serverId)
    invalidateMcpDiscoveryInspectionCache(serverId); invalidateAllSessionRuntimeAssetInventories()
    this.ports.changed()
  }
  private configuration(serverId: string, context: ServiceConfigurationContext) {
    const selected = resolveHostMcpServerConfiguration({ serverId, workspacePath: context.workspacePath })
    let authenticationRevision: string | undefined
    if (selected.asset.transport === 'http') {
      try { authenticationRevision = JSON.stringify(readMcpAuthenticationConfiguration(selected.manifestPath, selected.asset)) }
      catch { authenticationRevision = 'unreadable' }
    }
    return { ...selected, authenticationRevision }
  }
  private assertConfiguration(before: Configuration, context: ServiceConfigurationContext) {
    context.assertCurrent()
    const current = this.configuration(before.asset.id, context)
    if (current.manifestPath !== before.manifestPath || current.contentHash !== before.contentHash || current.authenticationRevision !== before.authenticationRevision) throw new Error('mcp_asset_authority_changed')
  }
  private isReadonlyPackage(before: Configuration): boolean {
    return !['profile', 'workspace'].includes(before.scope) || Boolean(before.asset.metadata?.extensionId || before.asset.metadata?.readonly)
  }
  private writable(before: Configuration) {
    if (this.isReadonlyPackage(before)) throw new Error('mcp_package_configuration_readonly')
  }
  private mount(serverId: string, selected: boolean, context: ServiceConfigurationContext) {
    if (!context.sessionId || !getSessionById(context.sessionId)) throw new Error('service_session_missing')
    context.assertCurrent()
    const metadata = getSessionMetadata(context.sessionId) ?? {}
    const ids = (key: string) => Array.isArray(metadata[key]) ? metadata[key].filter((id): id is string => typeof id === 'string') : []
    updateSessionMeta(context.sessionId, { metadata: { ...metadata,
      serviceMcpServerIds: selected ? [...new Set([...ids('serviceMcpServerIds'), serverId])] : ids('serviceMcpServerIds').filter(id => id !== serverId),
      serviceMcpExcludedServerIds: selected ? ids('serviceMcpExcludedServerIds').filter(id => id !== serverId) : [...new Set([...ids('serviceMcpExcludedServerIds'), serverId])],
    } })
  }
  async connections(context: ServiceConfigurationContext, justInspected?: { serverId: string; digest: string; result: McpServerInspectionResult }): Promise<ServiceConnectionSummary[]> {
    return (await this.connectionInventory(context, justInspected)).connections
  }
  private async connectionInventory(context: ServiceConfigurationContext, justInspected?: { serverId: string; digest: string; result: McpServerInspectionResult }): Promise<{
    connections: ServiceConnectionSummary[]; connectionInventory: NonNullable<ServiceConfigurationResult['connectionInventory']>
  }> {
    const inventory = await this.ports.inventory({ kinds: ['mcp-server'], workspacePath: context.workspacePath, ...(context.sessionId ? { sessionId: context.sessionId } : {}) })
    context.assertCurrent()
    const ids = [...new Set(inventory.assets.filter(entry => entry.asset.kind === 'mcp-server').map(entry => entry.asset.id))]
    const metadata = context.sessionId ? getSessionMetadata(context.sessionId) ?? {} : {}
    const connections = ids.map(serverId => this.projectConnection(inventory.assets.find(entry => entry.asset.id === serverId)!, context, metadata, justInspected))
    const errors = inventory.errors.filter(error => error.kind === 'mcp-server' && error.affectsResolution !== false).map(error => {
      const reasonCode = publicInventoryFailureCodes.has(error.message) ? error.message : 'asset_inventory_read_failed'
      const manifestPath = safeRelativeInventoryPath(error.manifestPath, inventory.roots)
      const detail = publicInventoryFailureCodes.has(error.message) ? undefined : redactServiceMessage(error.message, reasonCode)
      return {
        scope: error.scope,
        reasonCode,
        ...(manifestPath ? { manifestPath } : {}),
        ...(detail && detail !== reasonCode ? { detail } : {}),
      }
    })
    return { connections, connectionInventory: { complete: errors.length === 0, errors } }
  }

  /** Project previously observed status for an exact plugin asset without scanning for peers. */
  pluginConnectionAvailability(entry: Readonly<AssetInventoryEntry<McpServerAsset>>, context: ServiceConfigurationContext) {
    context.assertCurrent()
    const metadata = context.sessionId ? getSessionMetadata(context.sessionId) ?? {} : {}
    return this.projectConnection(entry, context, metadata).availability
  }

  private projectConnection(entry: Readonly<AssetInventoryEntry>, context: ServiceConfigurationContext, metadata: Readonly<Record<string, unknown>>,
    justInspected?: { serverId: string; digest: string; result: McpServerInspectionResult }): ServiceConnectionSummary {
      const serverId = entry.asset.id
      let asset = entry.asset as McpServerAsset, scope = entry.scope
      let authentication: ServiceConnectionSummary['authentication'] = { serverId, state: 'none' }, configuration: ServiceConnectionSummary['configuration'] = { type: 'none' }
      let digest: string | undefined, failure: string | undefined, installationId: string | undefined, configurationAliasFor: string | undefined
      let toolTimeoutMs: number | undefined, toolTimeoutOverrideMs: number | undefined
      try {
        const source = this.configuration(serverId, context); asset = source.asset; scope = source.scope
        if (asset.transport === 'stdio' || asset.transport === 'http') {
          toolTimeoutOverrideMs = readMcpToolTimeoutPreference(source.manifestPath, serverId)
          toolTimeoutMs = resolveMcpToolTimeoutMs(asset, toolTimeoutOverrideMs)
        }
        const binding = this.binding(serverId, context); digest = hostMcpToolBindingIdentity(binding)
        installationId = typeof binding.asset.metadata?.extensionId === 'string' ? binding.asset.metadata.extensionId : undefined
        const alias = binding.asset.metadata?.hbsBrowserBinding as { installationId?: unknown; serverId?: unknown } | undefined
        if (installationId && alias?.installationId === installationId && typeof alias.serverId === 'string' && alias.serverId !== serverId) configurationAliasFor = alias.serverId
        if (asset.transport === 'http') {
          const auth = this.auth(serverId, context)
          authentication = auth.authentication ? mcpAuthentication.summary(auth.authentication) : authentication
          configuration = auth.binding.asset.authentication ?? configuration
        }
      } catch (error) {
        failure = redactServiceMessage(error, 'mcp_configuration_unavailable')
        if (asset.transport === 'http') authentication = { serverId, state: 'failed', error: failure }
      }
      const selected = Array.isArray(metadata.serviceMcpExcludedServerIds) && metadata.serviceMcpExcludedServerIds.includes(serverId) ? false
        : Array.isArray(metadata.serviceMcpServerIds) && metadata.serviceMcpServerIds.includes(serverId) ? true
          : context.selectedMcpServerIds ? context.selectedMcpServerIds.includes(serverId) : undefined
      const checked = this.checks.get(JSON.stringify([context.sessionId, serverId]))
      const inspection = justInspected?.serverId === serverId && justInspected.digest === digest ? justInspected.result
        : checked?.digest === digest && (checked?.result.catalogExpiresAt ?? Infinity) > Date.now() ? checked?.result : undefined
      // Last observed declarations are management data, never execution authority.
      const catalog = inspection ?? [...this.checks.values()].find(check => check.digest === digest)?.result
      const serverInfo = projectObservedServerInfo(
        catalog?.serverInfo
        ?? mcpDiscoveryInspectionCache.readObservedServerInfo(serverId)
        ?? getObservedSessionMcpServerInfo(serverId)
        ?? getMcpServerRuntime(serverId).serverInfo,
      )
      return { serverId, name: asset.name,
        ...(serverInfo ? { serverInfo } : {}),
        ...(catalog?.ok
          ? {
              toolsCheckedAt: catalog.startedAt,
              tools: catalog.tools.map(tool => ({
                key: mcpToolPreferenceKey(serverId, tool.name),
                name: tool.name,
                ...(typeof tool.title === 'string' ? { title: tool.title } : {}),
                ...(tool.description ? { description: tool.description } : {}),
              })),
            }
          : catalog
            ? {
                toolsCheckedAt: catalog.startedAt,
                inspectionError: redactServiceMessage(catalog.diagnostic?.message ?? catalog.errors[0] ?? catalog.status, catalog.status),
              }
            : {}),
        transport: asset.transport, url: projectWebSourceUrl(asset.url ?? '') ?? '', enabled: asset.enabled, source: scope,
        configuration, authentication, editable: ['profile', 'workspace'].includes(scope) && !asset.metadata?.readonly && !asset.metadata?.extensionId,
        removable: ['profile', 'workspace'].includes(scope) && !asset.metadata?.readonly && !asset.metadata?.extensionId,
        ...(typeof asset.metadata?.extensionServerId === 'string' && { extensionServerId: asset.metadata.extensionServerId }),
        ...(installationId ? { installationId } : typeof asset.metadata?.extensionId === 'string' ? { installationId: asset.metadata.extensionId } : {}),
        ...(configurationAliasFor ? { configurationAliasFor } : {}),
        ...(toolTimeoutMs === undefined ? {} : { toolTimeoutMs }),
        ...(toolTimeoutOverrideMs === undefined ? {} : { toolTimeoutOverrideMs }),
        ...(asset.transport === 'stdio' ? { stdio: { runtimeId: asset.launch?.runtimeId, args: asset.args ?? [], cwd: asset.cwd, plainEnv: asset.plainEnv ?? {}, credentialNames: Object.keys(asset.envCredentialRefs ?? {}) } } : {}),
        availability: projectMcpConnectionAvailability({ asset, authentication, selected, context, bindingDigest: digest, failure, inspection }),
      }
  }
  /** Only personal, editable HTTP connections with this exact endpoint. Never erase credentials. */
  async disableRevokedMarketConnections(): Promise<string[]> {
    if (!marketplaceModeration.hasRevokedHttp) return []
    const disabled: string[] = []
    const inventory = await this.ports.inventory({ kinds: ['mcp-server'] })
    for (const { asset } of inventory.assets) {
      if (asset.kind !== 'mcp-server' || asset.transport !== 'http' || !asset.enabled || !asset.url) continue
      try {
        if (!marketplaceModeration.http(asset.url, true)) continue
        const current = resolveHostMcpServerConfiguration({ serverId: asset.id })
        if (current.scope !== 'profile' || this.isReadonlyPackage(current) || !current.asset.enabled
          || current.asset.transport !== 'http' || current.asset.url !== asset.url) continue
        await this.ports.writeAsset({ scope: 'profile', asset: { ...current.asset, enabled: false } }, {
          assertCurrent: () => {
            const latest = resolveHostMcpServerConfiguration({ serverId: asset.id })
            if (current.manifestPath !== latest.manifestPath || current.contentHash !== latest.contentHash
              || !marketplaceModeration.http(current.asset.url!, true)) throw new Error('mcp_asset_authority_changed')
          },
        })
        mcpAuthentication.retire(asset.id, current.manifestPath)
        await closeMcpServerSessionConnections(asset.id, current.manifestPath)
        this.changed(asset.id)
        disabled.push(asset.name)
      } catch { console.warn('[marketplace] Pending HTTP service decision', asset.id) }
    }
    return disabled
  }

  async execute(raw: unknown, context: ServiceConfigurationContext): Promise<ServiceConfigurationResult> {
    let saved = false
    let configuredMcpServerId: string | undefined
    let attempted: { serverId: string; before?: Configuration } | undefined
    try {
      context.assertCurrent()
      const input = parseServiceConfigurationRequest(structuredClone(raw))
      if (input.action === 'runtimes') return { status: 'completed', runtimes: listHostMcpTrustedRuntimeProjections() }
      if (input.action === 'list') {
        const listing = await this.connectionInventory(context)
        return { status: listing.connectionInventory.complete ? 'completed' : 'partial', search: loadWebSearchSettings(), ...listing,
          ...(!listing.connectionInventory.complete ? { message: 'Connection inventory is incomplete; some saved connections could not be read. Do not treat an absent entry as proof that it was deleted.' } : {}) }
      }
      if (input.action === 'test_search') {
        const verification = await testWebSearchConnection({ providerId: input.providerId, signal: context.signal }); context.assertCurrent()
        return { status: 'completed', verification }
      }
      if (input.action === 'cancel_auth') {
        const { authentication } = this.auth(input.serverId, context)
        if (!authentication) throw new Error('mcp_authentication_not_configured')
        return { status: 'completed', authentication: mcpAuthentication.cancel(authentication, input.operationId) }
      }
      if (input.action === 'logout') {
        const { binding, authentication } = this.auth(input.serverId, context)
        if (!authentication) throw new Error('mcp_authentication_not_configured')
        const state = await mcpAuthentication.logout(authentication)
        if (binding.asset.authentication?.type === 'header') {
          saveMcpAuthenticationConfiguration(binding.manifestPath, binding.asset, {
            type: 'header',
            headerName: binding.asset.authentication.headerName,
            prefix: binding.asset.authentication.prefix,
          })
          saved = true
        }
        await closeMcpServerSessionConnections(input.serverId, binding.manifestPath); this.changed(input.serverId)
        return { status: 'completed', authentication: state, message: '已退出本地连接；服务设置保留。' }
      }
      const serverSelector = 'serverId' in input ? input.serverId : input.action === 'credential' && input.target.kind !== 'search' ? input.target.serverId : undefined
      const before = input.action === 'search' || input.action === 'credential' && input.target.kind === 'search'
        ? loadWebSearchSettings() : serverSelector ? this.configuration(serverSelector, context) : undefined
      const inspectionBinding = input.action === 'inspect' ? this.binding(input.serverId, context) : undefined
      const requiresApproval = !(input.action === 'inspect' && inspectionBinding?.asset.transport !== 'stdio')
      const previousToolTimeout = input.action === 'tool_timeout' && before && 'asset' in before
        ? readMcpToolTimeoutPreference(before.manifestPath, input.serverId) : undefined
      if (requiresApproval) {
        const publicBefore = before && 'asset' in before ? { serverId: before.asset.id, name: before.asset.name, url: projectWebSourceUrl(before.asset.url ?? ''), source: before.scope,
          ...(inspectionBinding?.asset.transport === 'stdio' ? { command: inspectionBinding.asset.command, args: inspectionBinding.asset.args ?? [], cwd: inspectionBinding.asset.cwd,
            processDefinition: hostMcpToolBindingIdentity(inspectionBinding), execution: 'unsandboxed-local-process' } : {}) }
          : before ?? null
        if (input.action === 'tool_timeout' && publicBefore && 'serverId' in publicBefore) Object.assign(publicBefore, { toolTimeoutMs: previousToolTimeout ?? null })
        const review = await context.approve([{ key: 'serviceConnections', label: '服务连接', before: JSON.parse(JSON.stringify(publicBefore)), after: JSON.parse(JSON.stringify(input)) }], false)
        if (!review.approved) return { status: review.status === 'cancelled' ? 'cancelled' : 'blocked', message: review.message }
        context.assertCurrent()
      }
      if (input.action === 'tool_timeout') {
        const old = before as Configuration
        const current = resolveHostMcpServerConfiguration({ serverId: input.serverId, workspacePath: context.workspacePath })
        if (current.asset.transport !== 'http' && current.asset.transport !== 'stdio') throw new Error('mcp_transport_unsupported')
        if (current.manifestPath !== old.manifestPath || current.contentHash !== old.contentHash
          || readMcpToolTimeoutPreference(current.manifestPath, input.serverId) !== previousToolTimeout) throw new Error('mcp_asset_authority_changed')
        saveMcpToolTimeoutPreference(current.manifestPath, input.serverId, input.toolTimeoutMs)
        saved = true
        this.ports.changed()
        return { status: 'completed', configurationSaved: true, connections: await this.connections(context) }
      }
      if (before && 'asset' in before) this.assertConfiguration(before, context)
      if (inspectionBinding && !revalidateHostMcpServerToolBinding(inspectionBinding)) throw new Error('mcp_asset_authority_changed')
      if (before && 'providers' in before && webSearchConfigurationRevision(before, input.action === 'credential')
        !== webSearchConfigurationRevision(loadWebSearchSettings(), input.action === 'credential')) throw new Error('settings_changed_since_review')
      if (input.action === 'search') {
        const search = saveWebSearchSettings({
          ...(input.active ? { activeProviderId: input.providerId } : {}), ...(input.execution ? { execution: input.execution } : {}),
          providers: [{ providerId: input.providerId, ...(input.enabled === undefined ? {} : { status: input.enabled ? 'enabled' : 'disabled' }),
            ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }) }],
        })
        saved = true; this.changed()
        return { status: 'completed', configurationSaved: true, search, message: '搜索配置已保存；连接测试尚未执行。' }
      }
      if (input.action === 'mount') {
        this.mount(input.serverId, input.mount, context); saved = true; this.changed(input.serverId)
        return { status: 'completed', configurationSaved: true, connections: await this.connections(context), message: '会话选择已保存，下一轮重新准入工具。' }
      }
      if (input.action === 'delete') {
        const old = before as Configuration; this.writable(old)
        let authenticationCleanupFailed = false
        // Revoke the current OAuth grant before deleting its authority; shared credential entries are retained.
        if (old.asset.transport === 'http') {
          try {
            const { authentication } = this.auth(input.serverId, context)
            if (authentication) { await mcpAuthentication.logout(authentication); saved = true }
          } catch { authenticationCleanupFailed = true }
        }
        this.assertConfiguration(old, context)
        if (old.asset.transport === 'http') { removeMcpAuthenticationConfiguration(old.manifestPath, old.asset); saved = true }
        removeHostMcpServerOverride(old.manifestPath, input.serverId)
        const deletion = this.configuration(input.serverId, context)
        attempted = { serverId: input.serverId, before: deletion }
        await this.ports.deleteAsset({ scope: old.scope as 'profile' | 'workspace', workspacePath: context.workspacePath, kind: 'mcp-server', id: input.serverId }, {
          assertCurrent: () => this.assertConfiguration(deletion, context), onCommitted: () => { saved = true },
        })
        saved = true
        if (context.sessionId) this.mount(input.serverId, false, context)
        cleanupRemovedMcpServerReferences([input.serverId])
        this.changed(input.serverId)
        return { status: authenticationCleanupFailed ? 'partial' : 'completed', configurationSaved: true, connections: await this.connections(context),
          message: `连接定义已删除，旧连接已关闭；共享凭据及插件数据保留。${authenticationCleanupFailed ? '原认证数据无法核对，未宣称已清除；请检查凭据存储。' : ''}` }
      }
      if (input.action === 'stdio') {
        const old = input.serverId ? this.configuration(input.serverId, context) : undefined
        if (old && old.asset.transport !== 'stdio') throw new Error('mcp_stdio_configuration_required')
        const serverId = input.serverId ?? `mcp-${randomUUID()}`
        if (old && this.isReadonlyPackage(old)) {
          if (
            input.runtimeId !== undefined
            || input.args !== undefined
            || input.cwd !== undefined
            || (input.name !== undefined && input.name !== old.asset.name)
          ) {
            throw new Error('mcp_package_configuration_readonly')
          }
          const existingOverride = readHostMcpServerOverride(old.manifestPath, serverId)
          saveHostMcpServerOverride(old.manifestPath, serverId, {
            ...existingOverride,
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            ...(input.plainEnv ? { plainEnv: Object.fromEntries(input.plainEnv.map(entry => [entry.key, entry.value])) } : {}),
          })
          saved = true
          if (context.sessionId && input.mount !== undefined) this.mount(serverId, input.mount, context)
          await retireMcpServerDefinition(serverId, old.manifestPath)
          this.changed(serverId)
          return { status: 'completed', configurationSaved: true, connections: await this.connections(context), message: '插件本地 MCP 宿主覆盖配置已保存。' }
        }
        let asset: McpServerAsset
        if (old && input.runtimeId === undefined && input.args === undefined && input.cwd === undefined && input.plainEnv === undefined) {
          // Enablement/name/selection must remain manageable after a runtime or entry disappears.
          asset = { ...old.asset, name: input.name ?? old.asset.name, enabled: input.enabled ?? old.asset.enabled }
        } else {
          const runtimeId = input.runtimeId ?? old?.asset.launch?.runtimeId
          const runtime = listHostMcpTrustedRuntimeProjections().find(runtime => runtime.runtimeId === runtimeId)
          if (!runtime) throw new Error('mcp_trusted_runtime_unavailable')
          const trusted = resolveHostMcpTrustedRuntime({ runtimeId: runtime.runtimeId, expectedKind: runtime.kind })
          const cwd = input.cwd ?? old?.asset.cwd
          if (!cwd || !path.isAbsolute(cwd)) throw new Error('mcp_cwd_absolute_required')
          asset = { ...old?.asset, id: serverId, kind: 'mcp-server', schemaVersion: 1, version: old?.asset.version ?? '1.0.0',
            source: 'local', scope: old?.asset.scope ?? 'global', name: input.name ?? old?.asset.name ?? serverId, enabled: input.enabled ?? old?.asset.enabled ?? true,
            transport: 'stdio', command: trusted.executableIdentity.canonicalPath, args: input.args ?? old?.asset.args ?? [], cwd,
            ...(input.plainEnv ? { plainEnv: Object.fromEntries(input.plainEnv.map(entry => [entry.key, entry.value])) } : {}), launch: runtime.kind === 'node-runtime' ? { kind: 'node-script', runtimeId: runtime.runtimeId, scriptArgIndex: 0 } : { kind: 'native-executable', runtimeId: runtime.runtimeId } }
          const eligibility = assessMcpServerAssetEligibility({ ...asset, enabled: true })
          if (!eligibility.runnable) throw new Error(eligibility.reasonCode)
        }
        attempted = { serverId, before: old }
        const written = await this.ports.writeAsset({ scope: old?.scope === 'workspace' ? 'workspace' : 'profile', workspacePath: context.workspacePath, asset }, {
          assertCurrent: () => { context.assertCurrent(); if (old) this.assertConfiguration(old, context) }, onCommitted: () => { saved = true },
        })
        saved = true
        if (context.sessionId && (input.mount !== undefined || !old)) this.mount(serverId, input.mount ?? true, context)
        this.changed(serverId)
        if (written && typeof written === 'object' && 'runtimeWarning' in written && written.runtimeWarning) throw new Error('mcp_previous_connection_cleanup_failed')
        return { status: 'completed', configurationSaved: true, connections: await this.connections(context), message: '本地启动配置已保存；使用 inspect 检查依赖与协议，工具仍在下一轮准入。' }
      }
      if (input.action === 'mcp') {
        const serverId = input.serverId ?? `mcp-${randomUUID()}`
        configuredMcpServerId = serverId
        const old = input.serverId ? this.configuration(input.serverId, context) : undefined
        if (old && old.asset.transport !== 'http') throw new Error('mcp_remote_configuration_required')
        const target = context.catalogHttpTarget
        if (target !== undefined) {
          if (target?.serverId !== input.serverId) throw new Error('mcp_asset_authority_changed')
          if (target && (!old || old.scope !== 'profile' || this.isReadonlyPackage(old)
            || old.asset.name !== target.name || old.asset.enabled !== target.enabled
            || projectWebSourceUrl(old.asset.url) !== target.url)) throw new Error('mcp_asset_authority_changed')
        }
        const name = input.name ?? old?.asset.name, url = input.url ?? old?.asset.url
        if (!name || !url) throw new Error('mcp_configuration_invalid')
        const checkEndpoint = () => {
          if (input.enabled !== false && marketplaceModeration.http(url, Boolean(old && old.asset.url === url))) {
            throw new Error('此服务已被插件市场暂停或撤销信任。')
          }
        }
        if (!old && (context.catalogHttpTarget !== undefined ||
          getActiveMarketplaceCatalogEntries().some(entry => entry.source.kind === 'mcp-http' && entry.source.url === url))) {
          await marketplaceModeration.refresh()
          context.assertCurrent()
        }
        checkEndpoint()
        const customHeaders = input.httpHeaders
          ? Object.fromEntries(input.httpHeaders.map(entry => [entry.key, entry.value]))
          : undefined
        if (old && this.isReadonlyPackage(old)) {
          if (input.name !== undefined && old.asset.name !== name) throw new Error('mcp_package_configuration_readonly')
          if (old.asset.url !== url && !input.authentication) {
            removeMcpAuthenticationConfiguration(old.manifestPath, old.asset)
          }
          const existingOverride = readHostMcpServerOverride(old.manifestPath, serverId)
          if (input.enabled !== undefined || input.url !== undefined || customHeaders !== undefined) {
            saveHostMcpServerOverride(old.manifestPath, serverId, {
              ...existingOverride,
              ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
              ...(input.url !== undefined ? { url } : {}),
              ...(customHeaders !== undefined ? { httpHeaders: customHeaders } : {}),
            })
          }
          const effectiveAsset: McpServerAsset = { ...old.asset, url }
          if (input.authentication) saveMcpAuthenticationConfiguration(old.manifestPath, effectiveAsset, input.authentication)
        } else {
          const retained = { ...old?.asset }
          const urlChanged = Boolean(old && old.asset.url !== url)
          if (urlChanged) {
            delete retained.authentication
          }
          if (customHeaders !== undefined) {
            retained.httpHeaders = customHeaders
            delete retained.http_headers
          }
          const asset: McpServerAsset = { ...retained, id: serverId, kind: 'mcp-server', schemaVersion: 1, version: old?.asset.version ?? '1.0.0',
            source: 'local', scope: old?.asset.scope ?? 'global', name, enabled: input.enabled ?? old?.asset.enabled ?? true, transport: 'http', url }
          attempted = { serverId, before: old }
          const written = await this.ports.writeAsset({ scope: old?.scope === 'workspace' ? 'workspace' : 'profile', workspacePath: context.workspacePath, asset }, { assertCurrent: () => { context.assertCurrent(); checkEndpoint(); if (old) this.assertConfiguration(old, context) }, onCommitted: () => { saved = true } })
          saved = true; context.assertCurrent()
          if (written && typeof written === 'object' && 'runtimeWarning' in written && written.runtimeWarning) throw new Error('mcp_previous_connection_cleanup_failed')
          if (urlChanged && old) removeMcpAuthenticationConfiguration(old.manifestPath, old.asset)
          const binding = this.binding(serverId, context)
          if (target !== undefined && (binding.scope !== 'profile' || binding.asset.transport !== 'http'
            || binding.asset.metadata?.extensionId || (old && binding.manifestPath !== old.manifestPath))) {
            throw new Error('mcp_asset_authority_changed')
          }
          if (input.authentication) saveMcpAuthenticationConfiguration(binding.manifestPath, binding.asset, input.authentication)
        }
        saved = true
        const mount = input.mount ?? !input.serverId
        if (context.sessionId && (input.mount !== undefined || !input.serverId)) {
          this.mount(serverId, mount, context)
        }
        const sourcePath = this.binding(serverId, context).manifestPath
        mcpAuthentication.retire(serverId, sourcePath)
        await closeMcpServerSessionConnections(serverId, sourcePath); this.changed(serverId)
        return { status: 'completed', configuredMcpServerId, connections: await this.connections(context), message: `连接已保存${context.sessionId && mount ? '并记录到当前会话，下一轮对话重新检查可用工具' : ''}；认证和工具发现状态请分别核对。` }
      }
      if (input.action === 'credential') {
        const target = input.target
        if (target.kind === 'mcp-env') {
          const old = this.configuration(target.serverId, context)
          if (old.asset.transport !== 'stdio') throw new Error('mcp_stdio_configuration_required')
          const value = input.environmentVariable ? process.env[input.environmentVariable] : await this.ports.credential({ title: 'MCP 环境凭据', destination: `${old.asset.name} · ${target.name}` }, context.signal)
          this.assertConfiguration(old, context)
          if (value === undefined && !input.environmentVariable) return { status: 'cancelled' }
          if (!value) throw new Error('service_credential_source_empty')
          const migration = prepareMcpCredentialMigration([{ name: `${old.asset.name} · ${target.name}`, value }])
          if (this.isReadonlyPackage(old)) {
            try {
              migration.commit()
              const existingOverride = readHostMcpServerOverride(old.manifestPath, target.serverId)
              const nextPlainEnv = existingOverride?.plainEnv ? { ...existingOverride.plainEnv } : undefined
              if (nextPlainEnv) delete nextPlainEnv[target.name]
              saveHostMcpServerOverride(old.manifestPath, target.serverId, {
                ...existingOverride,
                ...(nextPlainEnv ? { plainEnv: nextPlainEnv } : {}),
                envCredentialRefs: { ...existingOverride?.envCredentialRefs, [target.name]: migration.credentials[0].id },
              })
              saved = true
            } catch (error) {
              if (!saved) migration.rollback()
              throw error
            }
            await retireMcpServerDefinition(target.serverId, old.manifestPath)
          } else {
            try {
              migration.commit()
              const asset = { ...old.asset, env: { ...old.asset.env }, plainEnv: { ...old.asset.plainEnv }, envCredentialRefs: { ...old.asset.envCredentialRefs, [target.name]: migration.credentials[0].id } }
              delete asset.env[target.name]; delete asset.plainEnv[target.name]
              attempted = { serverId: target.serverId, before: old }
              await this.ports.writeAsset({ scope: old.scope as 'profile' | 'workspace', workspacePath: context.workspacePath, asset }, {
                assertCurrent: () => this.assertConfiguration(old, context), onCommitted: () => { saved = true },
              })
              saved = true
            } catch (error) {
              // An uncertain asset write may already reference this credential. Retain it for readback.
              if (!saved && !attempted) migration.rollback()
              throw error
            }
          }
          this.changed(target.serverId)
          return { status: 'completed', configurationSaved: true, message: 'MCP 环境凭据已安全保存，未返回凭据内容。' }
        }
        const bound = target.kind === 'search' ? undefined : this.binding(target.serverId, context)
        if (bound && (!bound.asset.authentication || target.kind === 'mcp-header' && bound.asset.authentication.type !== 'header'
          || target.kind === 'mcp-client' && bound.asset.authentication.type !== 'oauth')) throw new Error('mcp_credential_configuration_required')
        const clientBinding = target.kind === 'mcp-client' ? this.auth(target.serverId, context).authentication : undefined
        const issuer = clientBinding ? await mcpAuthentication.clientCredentialIssuer(clientBinding, context.signal) : undefined
        context.assertCurrent()
        const destination = target.kind === 'search' ? target.providerId : projectWebSourceUrl(bound!.asset.url ?? '') ?? bound!.asset.name
        const credential = input.environmentVariable ? process.env[input.environmentVariable]
          : await this.ports.credential({ title: target.kind === 'mcp-client' ? 'OAuth 客户端密钥' : '服务密钥', destination }, context.signal)
        context.assertCurrent()
        if (credential === undefined && !input.environmentVariable) return { status: 'cancelled', message: '密钥输入已取消。' }
        if (!credential) throw new Error('service_credential_source_empty')
        if (target.kind === 'search') {
          saveWebSearchSettings({ providers: [{ providerId: target.providerId, apiKey: credential }] })
        } else {
          if (!revalidateHostMcpServerToolBinding(bound!)) throw new Error('mcp_asset_authority_changed')
          const auth = bound!.asset.authentication
          if (!auth || target.kind === 'mcp-header' && auth.type !== 'header' || target.kind === 'mcp-client' && auth.type !== 'oauth') throw new Error('mcp_credential_configuration_required')
          const migration = prepareMcpCredentialMigration([{ name: `${bound!.asset.name} · ${target.kind}`, value: credential }])
          try {
            migration.commit()
            saveMcpAuthenticationConfiguration(bound!.manifestPath, bound!.asset, { ...auth,
              ...(target.kind === 'mcp-header' ? { credentialId: migration.credentials[0].id } : { clientSecretRef: migration.credentials[0].id, issuer }) })
          } catch (error) { migration.rollback(); throw error }
          saved = true
          mcpAuthentication.retire(target.serverId, bound!.manifestPath)
          await closeMcpServerSessionConnections(target.serverId, bound!.manifestPath)
        }
        saved = true; this.changed(target.kind === 'search' ? undefined : target.serverId)
        return { status: 'completed', message: '密钥已保存到 Host 凭据存储，未返回密钥内容。' }
      }
      if (input.action === 'inspect') {
        const binding = inspectionBinding!
        if (!binding.asset.enabled) throw new Error('mcp_asset_disabled')
        const assertInspectionCurrent = () => {
          context.assertCurrent()
          if (binding.asset.transport === 'stdio' && binding.scope === 'workspace') {
            if (!context.assertWorkspaceStdioInspection) throw new Error('mcp_workspace_process_sandbox_unavailable')
            context.assertWorkspaceStdioInspection()
          }
          if (!revalidateHostMcpServerToolBinding(binding)) throw new Error('mcp_asset_authority_changed')
        }
        assertInspectionCurrent()
        const verification = await inspectMcpServer(binding.asset, { workspacePath: binding.workspacePath, signal: context.signal,
          hostAssetProvenance: createHostMcpAssetProvenance(binding), assertCurrent: assertInspectionCurrent })
        assertInspectionCurrent()
        const digest = hostMcpToolBindingIdentity(binding)
        this.checks.set(JSON.stringify([context.sessionId, input.serverId]), { digest, result: verification })
        const connections = await this.connections(context, { serverId: input.serverId, digest, result: verification }), connection = connections.find(item => item.serverId === input.serverId)
        return { status: 'completed', verification, connections, availability: connection?.availability, authentication: connection?.authentication }
      }
      let { binding, authentication } = this.auth(input.serverId, context)
      if (!authentication) throw new Error('mcp_authentication_not_configured')
      if (!binding.asset.authentication || binding.asset.authentication.type === 'none') {
        saveMcpAuthenticationConfiguration(binding.manifestPath, binding.asset, { type: 'oauth' })
        saved = true
        const promoted = this.auth(input.serverId, context)
        binding = promoted.binding
        authentication = promoted.authentication!
      }
      const state = await mcpAuthentication.start(authentication, context.signal)
      context.assertCurrent()
      if (state.authorizationUrl) await this.ports.openAuthorization(state.authorizationUrl)
      if (saved) this.changed(input.serverId)
      return { status: state.state === 'authorizing' || state.state === 'needs_client_configuration' ? 'needs_input' : state.state === 'failed' ? 'failed' : state.state === 'cancelled' ? 'cancelled' : 'completed', authentication: state }
    } catch (error) {
      if (attempted && !saved) {
        let unchanged = false
        try {
          const current = this.configuration(attempted.serverId, context)
          unchanged = !!attempted.before && current.manifestPath === attempted.before.manifestPath && current.contentHash === attempted.before.contentHash && current.authenticationRevision === attempted.before.authenticationRevision
        } catch { /* Absence/unreadable state after starting a mutation is not proof that it never committed. */ }
        if (!unchanged) {
          try { this.changed(attempted.serverId) } catch { /* Observation remains available on the next request. */ }
          return { status: 'completion_unknown', message: '无法确认配置变更的提交状态；请先 list/inspect 核对，不要自动重放。' }
        }
      }
      if (saved) { try { this.changed(attempted?.serverId) } catch { /* Preserve the confirmed commit receipt. */ } }
      const parameterError = error instanceof ServiceConfigurationFieldError ? error.details : undefined
      const reason = error instanceof ServiceConfigurationFieldError ? error.explanation
        : redactServiceMessage(error, 'service_configuration_failed')
      return { status: saved ? 'partial' : context.signal?.aborted ? 'cancelled' : 'failed', configurationSaved: saved,
        ...(saved && configuredMcpServerId ? { configuredMcpServerId } : {}),
        ...(parameterError ? { parameterError } : {}),
        message: saved ? `部分变更已提交，后续处理未完成：${reason}。请读取状态后继续，不要盲目重复写入。` : reason }
    }
  }
}
let service: ServiceConfigurationService | undefined
export function installServiceConfigurationService(value: ServiceConfigurationService) { service = value; return () => { if (service === value) service = undefined } }
export function currentServiceConfigurationService() { return service }
