// SPDX-License-Identifier: MPL-2.0

import {
  catalogMcpOverrideUrl,
  connectionNeedsRemoteAuth,
  createCatalogMcpRequest,
  resolveCatalogMcpSave,
  type CatalogMcpInstallResult,
} from '@shared/extensions/pluginMcpAssembly'
import type { PluginManagementResult, PluginPackageSource } from '@shared/contracts/pluginManagement'
import { resolvePluginInstallScope, type PluginInstallScope } from '@shared/extensions/pluginInstallScope'
import {
  type PluginMarketplaceCatalogEntry,
  type PluginMarketplaceMcpHttpDeclaration,
  type PluginMarketplaceMcpOverride,
} from '@shared/extensions/pluginMarketplaceCatalog'
import type { ServiceConfigurationRequest, ServiceConfigurationResult, ServiceConnectionSummary } from '@shared/contracts/serviceConnections'

export interface AssembledPluginResult {
  readonly installationId?: string
  readonly serverIds: readonly string[]
  readonly needsAuthServerId?: string
  readonly warning?: string
}

async function bindServers(serverIds: readonly string[], scope: PluginInstallScope) {
  if (!serverIds.length || (scope.kind !== 'global' && scope.kind !== 'profile' && scope.kind !== 'surface')) return
  const result = await window.workbench.extensionsMarketplaceBind?.({ scope, serverIds })
  if (!result?.ok) return '已安装，所选范围尚未绑定。请在插件详情中检查服务。'
}
export async function assembleInstalledPlugin(input: {
  readonly result: PluginManagementResult
  readonly currentSessionId?: string | null
  readonly enableMcp?: boolean
  readonly scope?: PluginInstallScope
  readonly mcpOverrides?: readonly PluginMarketplaceMcpOverride[]
}): Promise<AssembledPluginResult> {
  const installationId = input.result.installation?.installationId
  if (input.enableMcp === false) {
    return { ...(installationId ? { installationId } : {}), serverIds: [] }
  }

  const verifiedServers = input.result.verification?.mcpServers ?? []
  const verifiedIds = new Set(verifiedServers.map(item => item.id))
  const serverIds = new Set<string>(verifiedIds)
  let needsAuthServerId = verifiedServers.find(item => item.availability?.state === 'needs_auth')?.id
  const scope = resolvePluginInstallScope('marketplace', input.currentSessionId, input.scope)
  const sessionId = scope.kind === 'session' ? input.currentSessionId?.trim() : undefined
  let warning: string | undefined

  const configure = typeof window.workbench?.configureService === 'function'
    ? window.workbench.configureService.bind(window.workbench)
    : undefined

  let matchedConnections: ServiceConnectionSummary[] = []
  if (configure && scope.kind !== 'provider') {
    try {
      const listing = await (sessionId
        ? configure({ action: 'list' }, { sessionId })
        : configure({ action: 'list' }))
      matchedConnections = (listing.connections ?? []).filter(conn =>
        (installationId && conn.installationId === installationId) || verifiedIds.has(conn.serverId),
      )
      for (const conn of matchedConnections) {
        serverIds.add(conn.serverId)
        if (!needsAuthServerId && connectionNeedsRemoteAuth(conn)) {
          needsAuthServerId = conn.serverId
        }
      }

      if (input.mcpOverrides?.length && matchedConnections.length > 0) {
        for (const conn of matchedConnections) {
          const url = catalogMcpOverrideUrl(conn, input.mcpOverrides)
          if (!url) continue
          const updated = await (sessionId
            ? configure({ action: 'mcp', serverId: conn.serverId, url, enabled: true, mount: true }, { sessionId })
            : configure({ action: 'mcp', serverId: conn.serverId, url, enabled: true }))
            .catch(() => undefined)
          let refreshed = updated?.connections?.find(item => item.serverId === conn.serverId)
          if (!refreshed && updated?.status === 'partial' && updated.configurationSaved) {
            const reloaded = await configure({ action: 'list' }).catch(() => undefined)
            refreshed = reloaded?.connections?.find(item => item.serverId === conn.serverId)
          }
          if (refreshed) {
            matchedConnections = matchedConnections.map(item => (item.serverId === conn.serverId ? refreshed : item))
            if (needsAuthServerId === conn.serverId && !connectionNeedsRemoteAuth(refreshed)) {
              needsAuthServerId = undefined
            }
          }
        }
      }

      if (sessionId) {
        for (const serverId of serverIds) {
          const result = await configure({ action: 'mount', serverId, mount: true }, { sessionId })
          if (result.status !== 'completed') warning = '服务挂载未完成，请在会话中核对。'
        }
      }
    } catch {
      warning = '服务配置未完成，请在插件详情中核对。'
    }
  }

  warning ??= await bindServers([...serverIds], scope)

  return {
    ...(installationId ? { installationId } : {}),
    serverIds: [...serverIds],
    ...(warning && { warning }),
    ...(needsAuthServerId ? { needsAuthServerId } : {}),
  }
}

async function installAndAssemblePlugin(input: {
  readonly source: Exclude<PluginPackageSource, { kind: 'local' }>
  readonly pluginName?: string
  readonly catalogId: string
  readonly currentSessionId?: string | null
  readonly enableMcp?: boolean
  readonly scope: PluginInstallScope
  readonly mcpOverrides?: readonly PluginMarketplaceMcpOverride[]
}): Promise<
  | { readonly ok: true; readonly management: PluginManagementResult; readonly assembled: AssembledPluginResult }
  | { readonly ok: false; readonly message: string }
> {
  const response = await window.workbench.extensionsInstallFromSource(input.source, {
    catalogId: input.catalogId, ...(input.pluginName ? { plugin: input.pluginName } : {}),
  })
  if (!response.ok) {
    return { ok: false, message: response.error.message }
  }
  const installedPartially = response.value.status === 'partial' && Boolean(response.value.installation?.installationId)
  if (response.value.status !== 'completed' && !installedPartially) {
    return { ok: false, message: response.value.message ?? '插件安装未完成。' }
  }
  const assembled = await assembleInstalledPlugin({
    result: response.value,
    currentSessionId: input.currentSessionId,
    enableMcp: input.enableMcp,
    scope: input.scope,
    mcpOverrides: input.mcpOverrides,
  })
  return {
    ok: true,
    management: response.value,
    assembled: installedPartially && response.value.message
      ? { ...assembled, warning: response.value.message }
      : assembled,
  }
}

async function installHttpMcpDeclaration(input: {
  readonly decl: PluginMarketplaceMcpHttpDeclaration
  readonly callConfigure: (request: ServiceConfigurationRequest) => Promise<ServiceConfigurationResult>
  readonly sessionId?: string
}): Promise<CatalogMcpInstallResult> {
  const { decl, callConfigure, sessionId } = input
  const existing = await callConfigure({ action: 'list' }).catch(() => undefined)
  const request = createCatalogMcpRequest(decl, existing?.connections ?? [], { enabled: true, hasSession: Boolean(sessionId) })
  const saved = await callConfigure(request)
  const refreshed = !saved.connections && saved.status === 'partial' && saved.configurationSaved
    ? (await callConfigure({ action: 'list' }).catch(() => undefined))?.connections : undefined
  return resolveCatalogMcpSave(request, saved, refreshed)
}

/**
 * Installs any marketplace catalog entry:
 * - `mcp-http`: directly saves a standard Streamable HTTP MCP connection via `configureService`,
 * - `mcp-stdio`: installs a Host-verified standard stdio MCP declaration via `extensionsInstallCatalogMcp`,
 * - `github` / `https`: installs the upstream plugin bundle via `installAndAssemblePlugin`, plus any `companionMcp`.
 */
export async function installAndAssembleCatalogEntry(input: {
  readonly entry: PluginMarketplaceCatalogEntry
  readonly currentSessionId?: string | null
  readonly scope: PluginInstallScope
}): Promise<
  | { readonly ok: true; readonly assembled: AssembledPluginResult }
  | { readonly ok: false; readonly message: string }
> {
  const { entry, scope } = input
  const sessionId = scope.kind === 'session' ? input.currentSessionId?.trim() : undefined
  if (scope.kind === 'session' && !sessionId) return { ok: false, message: '请先选择要挂载的会话。' }
  const configure = typeof window.workbench?.configureService === 'function'
    ? window.workbench.configureService.bind(window.workbench)
    : undefined
  const callConfigure = configure
    ? (request: ServiceConfigurationRequest) => (sessionId ? configure(request, { sessionId }) : configure(request))
    : undefined

  if (entry.source.kind === 'mcp-http') {
    if (!callConfigure) {
      return { ok: false, message: 'MCP 服务配置通道尚未就绪。' }
    }
    const result = await installHttpMcpDeclaration({
      decl: entry.source,
      callConfigure,
      sessionId,
    })
    if (!result.ok) return result
    const serverIds = result.serverId ? [result.serverId] : []
    const warning = result.warning ?? await bindServers(serverIds, scope)
    return {
      ok: true,
      assembled: {
        serverIds,
        ...(warning && { warning }),
        ...(result.needsAuthServerId ? { needsAuthServerId: result.needsAuthServerId } : {}),
      },
    }
  }

  if (entry.source.kind === 'mcp-stdio') {
    if (typeof window.workbench?.extensionsInstallCatalogMcp !== 'function') {
      return { ok: false, message: '标准 MCP 安装通道尚未就绪。' }
    }
    const response = await window.workbench.extensionsInstallCatalogMcp(entry.id)
    if (!response.ok) {
      return { ok: false, message: response.error.message }
    }
    const installedPartially = response.value.status === 'partial' && Boolean(response.value.installation?.installationId)
    if (response.value.status !== 'completed' && !installedPartially) {
      return { ok: false, message: response.value.message ?? '插件安装未完成。' }
    }
    const assembled = await assembleInstalledPlugin({
      result: response.value,
      currentSessionId: input.currentSessionId,
      enableMcp: true,
      scope,
      mcpOverrides: entry.mcpOverrides,
    })
    return {
      ok: true,
      assembled: installedPartially && response.value.message
        ? { ...assembled, warning: response.value.message }
        : assembled,
    }
  }

  const outcome = await installAndAssemblePlugin({
    source: entry.source,
    catalogId: entry.id,
    pluginName: entry.pluginName,
    currentSessionId: input.currentSessionId,
    enableMcp: true,
    scope,
    mcpOverrides: entry.mcpOverrides,
  })
  if (!outcome.ok) return outcome

  const extraServerIds: string[] = []
  const warnings: string[] = outcome.assembled.warning ? [outcome.assembled.warning] : []
  let needsAuthServerId = outcome.assembled.needsAuthServerId
  if (entry.companionMcp?.length && scope.kind !== 'provider') {
    if (!callConfigure) {
      warnings.push('伴生 MCP 服务配置通道尚未就绪，可稍后在插件详情中重新配置。')
    } else {
      for (const decl of entry.companionMcp) {
        try {
          const extra = await installHttpMcpDeclaration({
            decl,
            callConfigure,
            sessionId,
          })
          if (extra.ok) {
            if (extra.warning) warnings.push(extra.warning)
            if (extra.serverId) extraServerIds.push(extra.serverId)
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
      const warning = await bindServers(extraServerIds, scope)
      if (warning) warnings.push(warning)
    }
  }

  return {
    ok: true,
    assembled: {
      ...(outcome.assembled.installationId ? { installationId: outcome.assembled.installationId } : {}),
      serverIds: [...new Set([...outcome.assembled.serverIds, ...extraServerIds])],
      ...(needsAuthServerId ? { needsAuthServerId } : {}),
      ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
    },
  }
}
