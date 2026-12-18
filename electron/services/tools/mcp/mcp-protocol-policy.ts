// SPDX-License-Identifier: MPL-2.0
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { MCP_PROTOCOL_VERSION, type McpProtocolPolicy } from '@shared/extensions/mcp'
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/client'

/** Retained developer configuration is diagnostic only; every service defaults to automatic negotiation. */
export function bindMcpProtocolPolicy(asset: McpServerAsset, raw: unknown): McpServerAsset {
  if (raw !== undefined) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('mcp_protocol_policy_invalid')
    const value: unknown = Object.hasOwn(raw, asset.id) ? (raw as Record<string, unknown>)[asset.id] : undefined
    if (value !== undefined && value !== 'auto' && value !== 'legacy' && value !== MCP_PROTOCOL_VERSION
      && !(typeof value === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(value))) {
      throw new Error(`mcp_protocol_policy_unsupported: unrecognized policy for ${asset.id}; HBS now negotiates MCP versions automatically`)
    }
  }
  return asset
}

export function resolveMcpProtocolPolicy(_asset: Readonly<McpServerAsset>): McpProtocolPolicy {
  return 'auto'
}
