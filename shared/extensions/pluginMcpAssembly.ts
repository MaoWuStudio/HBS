// SPDX-License-Identifier: MPL-2.0
import type { ServiceConfigurationRequest, ServiceConfigurationResult, ServiceConnectionSummary } from '../contracts/serviceConnections'
import { findConnectionForCatalogEntry, type PluginMarketplaceMcpHttpDeclaration, type PluginMarketplaceMcpOverride } from './pluginMarketplaceCatalog'

type HttpRequest = Extract<ServiceConfigurationRequest, { action: 'mcp' }>

export function createCatalogMcpRequest(
  source: PluginMarketplaceMcpHttpDeclaration,
  connections: readonly ServiceConnectionSummary[],
  options: { enabled: boolean; hasSession: boolean },
): HttpRequest {
  const existing = findConnectionForCatalogEntry({ source }, connections)
  const authentication = source.authentication?.type === 'header'
    && existing?.configuration.type === 'header' && existing.configuration.credentialId
    ? { ...source.authentication, credentialId: existing.configuration.credentialId }
    : source.authentication
  return {
    action: 'mcp',
    // A public URL projection can differ from the stored URL. Leave both owner fields untouched on update.
    ...(existing ? { serverId: existing.serverId } : { name: source.name, url: source.url }),
    ...(source.httpHeaders?.length && { httpHeaders: source.httpHeaders.map(({ key, value }) => ({ key, value })) }),
    ...(authentication && { authentication }),
    enabled: options.enabled,
    ...(options.hasSession && { mount: options.enabled }),
  }
}

export function connectionNeedsRemoteAuth(connection: Pick<ServiceConfigurationResult, 'authentication' | 'availability'>): boolean {
  const state = connection.authentication?.state
  return state === 'needs_auth' || state === 'insufficient_scope' || state === 'needs_client_configuration'
    || connection.availability?.state === 'needs_auth'
}

export function inspectionNeedsRemoteAuth(inspected: ServiceConfigurationResult | undefined, serverId: string): boolean {
  if (!inspected) return false
  const latest = inspected.connections?.find(item => item.serverId === serverId)
  return connectionNeedsRemoteAuth(inspected) || (latest !== undefined && connectionNeedsRemoteAuth(latest))
}

export function catalogMcpOverrideUrl(
  connection: ServiceConnectionSummary, overrides: readonly PluginMarketplaceMcpOverride[],
): string | undefined {
  if (connection.transport !== 'http') return undefined
  const override = overrides.find(({ serverKey }) => !serverKey
    || connection.serverId.toLowerCase().endsWith(':' + serverKey.toLowerCase())
    || connection.name.toLowerCase().includes(serverKey.toLowerCase()))
  return override?.url !== connection.url ? override?.url : undefined
}

export type CatalogMcpInstallResult =
  | { readonly ok: true; readonly serverId?: string; readonly needsAuthServerId?: string; readonly warning?: string }
  | { readonly ok: false; readonly message: string }

/** Concurrent saves can introduce other connections, even at the same URL. */
export function resolveCatalogMcpSave(
  request: HttpRequest, saved: ServiceConfigurationResult, refreshed?: readonly ServiceConnectionSummary[],
): CatalogMcpInstallResult {
  if (saved.status !== 'completed' && !(saved.status === 'partial' && saved.configurationSaved)) {
    return { ok: false, message: saved.message ?? 'MCP 服务配置未完成。' }
  }
  const id = saved.configuredMcpServerId
  const matched = id && (saved.connections ?? refreshed)?.find(connection => connection.serverId === id)
  if (!matched || matched.source !== 'profile' || matched.installationId || (matched.transport && matched.transport !== 'http')
    || (request.serverId && request.serverId !== id)) {
    return { ok: true, warning: '连接配置已保存，但未能确认对应的服务。请在服务连接中核对，尚未绑定到默认角色。' }
  }
  return { ok: true, serverId: id, ...(connectionNeedsRemoteAuth(matched) && { needsAuthServerId: id }) }
}
