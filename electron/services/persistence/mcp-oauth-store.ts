// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { AuthorizationServerMetadata, OAuthTokens } from '@modelcontextprotocol/client'
import { readOwnerOnlySecretStoreDocument, updateOwnerOnlySecretStoreDocument } from './owner-only-secret-store'

export interface McpOAuthGrant extends Record<string, unknown> {
  schemaVersion: 1
  issuer: string
  resource: string
  clientId: string
  clientSecret?: string
  tokenEndpointAuthMethod?: string
  omitResourceParameter?: boolean
  resourceMetadataUrl?: string
  metadata: AuthorizationServerMetadata
  tokens: OAuthTokens
  expiresAt?: number
  bindingManifestPath?: string
  bindingServerId?: string
}
export interface McpOAuthStore {
  read(key: string): McpOAuthGrant | undefined
  write(key: string, grant: McpOAuthGrant): void
  remove(key: string): void
}
function records(document: Record<string, unknown>): Record<string, unknown> {
  const value = document.mcpOAuth
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('mcp_oauth_store_invalid')
  return value as Record<string, unknown>
}

function passiveOAuthKey(manifestPath: string, serverId: string, rawUrl: string): string | null {
  try {
    const normalized = new URL(rawUrl).toString()
    return createHash('sha256')
      .update(JSON.stringify([manifestPath, serverId, normalized, 'oauth', [undefined, undefined, undefined, undefined]]))
      .digest('hex')
  } catch {
    return null
  }
}

function findMatchingOAuthKeys(
  map: Record<string, unknown>,
  manifestPath: string,
  serverId: string,
  candidateUrls: readonly string[] = [],
  extraKeys: readonly string[] = [],
): string[] {
  const matched = new Set<string>()
  for (const key of extraKeys) {
    if (Object.hasOwn(map, key)) matched.add(key)
  }
  for (const url of candidateUrls) {
    const derived = passiveOAuthKey(manifestPath, serverId, url)
    if (derived && Object.hasOwn(map, derived)) matched.add(derived)
  }
  for (const [key, value] of Object.entries(map)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const row = value as Partial<McpOAuthGrant>
    if (row.bindingManifestPath === manifestPath && row.bindingServerId === serverId) {
      matched.add(key)
    }
  }
  return [...matched]
}

export function hasHostMcpOAuthGrantsForServer(
  manifestPath: string,
  serverId: string,
  candidateUrls: readonly string[] = [],
  extraKeys: readonly string[] = [],
): boolean {
  try {
    const map = records(readOwnerOnlySecretStoreDocument())
    return findMatchingOAuthKeys(map, manifestPath, serverId, candidateUrls, extraKeys).length > 0
  } catch {
    return false
  }
}

export function removeHostMcpOAuthGrantsForServer(
  manifestPath: string,
  serverId: string,
  candidateUrls: readonly string[] = [],
  extraKeys: readonly string[] = [],
): boolean {
  let removed = false
  updateOwnerOnlySecretStoreDocument(current => {
    const next = { ...records(current) }
    const keys = findMatchingOAuthKeys(next, manifestPath, serverId, candidateUrls, extraKeys)
    if (keys.length === 0) return current
    for (const key of keys) {
      delete next[key]
      removed = true
    }
    return { ...current, mcpOAuth: next }
  })
  return removed
}
export const hostMcpOAuthStore: McpOAuthStore = {
  read(key) {
    const value = records(readOwnerOnlySecretStoreDocument())[key]
    if (value === undefined) return undefined
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('mcp_oauth_record_invalid')
    const row = value as Partial<McpOAuthGrant>
    if (
      row.schemaVersion !== 1
      || typeof row.issuer !== 'string'
      || typeof row.resource !== 'string'
      || typeof row.clientId !== 'string'
      || (row.clientSecret !== undefined && typeof row.clientSecret !== 'string')
      || (row.tokenEndpointAuthMethod !== undefined && typeof row.tokenEndpointAuthMethod !== 'string')
      || (row.omitResourceParameter !== undefined && typeof row.omitResourceParameter !== 'boolean')
      || (row.resourceMetadataUrl !== undefined && typeof row.resourceMetadataUrl !== 'string')
      || !row.metadata || typeof row.metadata !== 'object'
      || !row.tokens || typeof row.tokens.access_token !== 'string'
      || typeof row.tokens.token_type !== 'string'
      || (row.expiresAt !== undefined && (typeof row.expiresAt !== 'number' || !Number.isFinite(row.expiresAt)))
    ) {
      throw new Error('mcp_oauth_record_invalid')
    }
    return row as McpOAuthGrant
  },
  write(key, grant) {
    // Preserve other services and future fields; never replace an unreadable store.
    let previous: McpOAuthGrant | undefined
    try {
      previous = this.read(key)
    } catch (error) {
      if (error instanceof Error && error.message === 'mcp_oauth_store_invalid') throw error
    }
    const merged: Record<string, unknown> = { ...previous, ...grant }
    if (grant.clientSecret === undefined) delete merged.clientSecret
    if (grant.tokenEndpointAuthMethod === undefined) delete merged.tokenEndpointAuthMethod
    if (grant.omitResourceParameter === undefined) delete merged.omitResourceParameter
    if (grant.resourceMetadataUrl === undefined) delete merged.resourceMetadataUrl
    if (grant.expiresAt === undefined) delete merged.expiresAt
    updateOwnerOnlySecretStoreDocument(current => ({ ...current, mcpOAuth: { ...records(current), [key]: merged } }))
  },
  remove(key) {
    updateOwnerOnlySecretStoreDocument(current => {
      const next = { ...records(current) }; delete next[key]
      return { ...current, mcpOAuth: next }
    })
  },
}
