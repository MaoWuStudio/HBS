// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { parseMcpRemoteAuthentication, type McpRemoteAuthentication } from '@shared/contracts/serviceConnections'
import { readOwnerOnlySecretStoreDocument, updateOwnerOnlySecretStoreDocument } from '../../persistence/owner-only-secret-store'

export interface HostMcpServerOverride {
  enabled?: boolean
  url?: string
  httpHeaders?: Record<string, string>
  plainEnv?: Record<string, string>
  envCredentialRefs?: Record<string, string>
}

function key(manifestPath: string, asset: Readonly<McpServerAsset>) {
  return createHash('sha256').update(JSON.stringify([manifestPath, asset.id, asset.url])).digest('hex')
}

function overrideKey(manifestPath: string, serverId: string) {
  return createHash('sha256').update(JSON.stringify([manifestPath, serverId])).digest('hex')
}

function configurations(document: Record<string, unknown>): Record<string, unknown> {
  const value = document.mcpAuthenticationConfigurations
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('mcp_authentication_configuration_store_invalid')
  return value as Record<string, unknown>
}

function serverOverrides(document: Record<string, unknown>): Record<string, unknown> {
  const value = document.mcpServerOverrides
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function isStringMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.values(value).every(entry => typeof entry === 'string')
}

export function readHostMcpServerOverride(manifestPath: string, serverId: string): HostMcpServerOverride | undefined {
  let raw: unknown
  try {
    raw = serverOverrides(readOwnerOnlySecretStoreDocument())[overrideKey(manifestPath, serverId)]
  } catch {
    return undefined
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const parsed: HostMcpServerOverride = {}
  if (typeof record.enabled === 'boolean') parsed.enabled = record.enabled
  if (typeof record.url === 'string' && record.url.trim()) parsed.url = record.url
  if (isStringMap(record.httpHeaders)) parsed.httpHeaders = { ...record.httpHeaders }
  if (isStringMap(record.plainEnv)) parsed.plainEnv = { ...record.plainEnv }
  if (isStringMap(record.envCredentialRefs)) parsed.envCredentialRefs = { ...record.envCredentialRefs }
  return Object.keys(parsed).length > 0 ? parsed : undefined
}

export function saveHostMcpServerOverride(
  manifestPath: string,
  serverId: string,
  patch: Partial<HostMcpServerOverride>,
): void {
  const targetKey = overrideKey(manifestPath, serverId)
  updateOwnerOnlySecretStoreDocument((current) => {
    const map = { ...serverOverrides(current) }
    const existing = map[targetKey]
    const base = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {}
    const next: Record<string, unknown> = { ...base, ...patch }
    for (const [field, value] of Object.entries(next)) {
      if (value === undefined) delete next[field]
    }
    if (Object.keys(next).length === 0) delete map[targetKey]
    else map[targetKey] = next
    return { ...current, mcpServerOverrides: map }
  })
}

export function removeHostMcpServerOverride(manifestPath: string, serverId: string): void {
  const targetKey = overrideKey(manifestPath, serverId)
  updateOwnerOnlySecretStoreDocument((current) => {
    const next = { ...serverOverrides(current) }
    delete next[targetKey]
    return { ...current, mcpServerOverrides: next }
  })
}

export function applyHostMcpServerOverride(
  manifestPath: string,
  asset: McpServerAsset,
): { asset: McpServerAsset; override?: HostMcpServerOverride } {
  const override = readHostMcpServerOverride(manifestPath, asset.id)
  if (!override) return { asset }
  const next: McpServerAsset = { ...asset }
  if (override.enabled !== undefined) next.enabled = override.enabled
  if (next.transport === 'http') {
    if (override.url !== undefined) next.url = override.url
    if (override.httpHeaders !== undefined) {
      next.httpHeaders = { ...(next.http_headers ?? next.httpHeaders ?? {}), ...override.httpHeaders }
      delete next.http_headers
    }
  } else if (next.transport === 'stdio') {
    if (override.plainEnv) {
      next.plainEnv = { ...next.plainEnv, ...override.plainEnv }
      if (next.env) {
        next.env = { ...next.env }
        for (const envName of Object.keys(override.plainEnv)) delete next.env[envName]
      }
    }
    if (override.envCredentialRefs) {
      next.envCredentialRefs = { ...next.envCredentialRefs, ...override.envCredentialRefs }
      if (next.env) next.env = { ...next.env }
      if (next.plainEnv) next.plainEnv = { ...next.plainEnv }
      for (const envName of Object.keys(override.envCredentialRefs)) {
        if (next.env) delete next.env[envName]
        if (next.plainEnv) delete next.plainEnv[envName]
      }
    }
  }
  return { asset: next, override }
}

/** Host overrides keep plugin packages immutable and bind credentials to their exact source and URL. */
export function readMcpAuthenticationConfiguration(manifestPath: string, asset: Readonly<McpServerAsset>): McpRemoteAuthentication | undefined {
  const saved = configurations(readOwnerOnlySecretStoreDocument())[key(manifestPath, asset)]
  const value = saved ?? asset.authentication
  if (value === undefined || value === null) return undefined
  const parsed = parseMcpRemoteAuthentication(value)
  if (saved === undefined && (parsed.type === 'header' && parsed.credentialId || parsed.type === 'oauth' && parsed.clientSecretRef)) {
    throw new Error('mcp_credential_binding_requires_host_configuration')
  }
  return parsed
}

export function saveMcpAuthenticationConfiguration(manifestPath: string, asset: Readonly<McpServerAsset>, value: unknown): void {
  const config = parseMcpRemoteAuthentication(value)
  updateOwnerOnlySecretStoreDocument(current => ({
    ...current,
    mcpAuthenticationConfigurations: { ...configurations(current), [key(manifestPath, asset)]: config },
  }))
}

/** Presence only; plugin lifecycle UI must not expose the saved credentials. */
export function hasMcpAuthenticationConfiguration(manifestPath: string, asset: Readonly<McpServerAsset>): boolean {
  return Object.hasOwn(configurations(readOwnerOnlySecretStoreDocument()), key(manifestPath, asset))
}

export function removeMcpAuthenticationConfiguration(manifestPath: string, asset: Readonly<McpServerAsset>): void {
  updateOwnerOnlySecretStoreDocument(current => {
    const next = { ...configurations(current) }
    delete next[key(manifestPath, asset)]
    return { ...current, mcpAuthenticationConfigurations: next }
  })
}
