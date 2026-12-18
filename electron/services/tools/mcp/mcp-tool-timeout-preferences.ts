// SPDX-License-Identifier: MPL-2.0
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { isValidMcpOperationTimeoutMs, resolveMcpToolTimeoutMs } from '@shared/extensions/mcp'
import { loadConfig, updateConfig } from '../../config/config-store'

function key(manifestPath: string, serverId: string): string {
  return JSON.stringify([manifestPath, serverId])
}

function preferences(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('mcp_tool_timeout_preferences_invalid')
  return value as Record<string, unknown>
}

export function readMcpToolTimeoutPreference(manifestPath: string, serverId: string): number | undefined {
  try {
    const value = preferences(loadConfig(['mcpToolTimeoutOverrides']).mcpToolTimeoutOverrides)[key(manifestPath, serverId)]
    return isValidMcpOperationTimeoutMs(value) ? value : undefined
  } catch {
    // An unreadable optional preference cannot prevent an otherwise valid call.
    return undefined
  }
}

export function saveMcpToolTimeoutPreference(manifestPath: string, serverId: string, timeoutMs: number | null): void {
  if (timeoutMs !== null && !isValidMcpOperationTimeoutMs(timeoutMs)) throw new Error('mcp_tool_timeout_invalid')
  updateConfig(current => {
    const next = { ...preferences(current.mcpToolTimeoutOverrides) }
    const id = key(manifestPath, serverId)
    if (timeoutMs === null) delete next[id]
    else next[id] = timeoutMs
    return { mcpToolTimeoutOverrides: next }
  })
}

export function resolveHostMcpToolTimeoutMs(asset: Pick<McpServerAsset, 'id' | 'toolTimeoutMs'>, override?: number, manifestPath?: string): number {
  return resolveMcpToolTimeoutMs(asset, override ?? (manifestPath ? readMcpToolTimeoutPreference(manifestPath, asset.id) : undefined))
}
