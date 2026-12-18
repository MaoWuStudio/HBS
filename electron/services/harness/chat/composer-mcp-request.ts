// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { ComposerMcpTurnRequest } from '@shared/extensions/composerMcp'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { EffectiveCapabilityPolicy } from '@shared/workspace/capabilityPolicy'
import { isSessionToolSelected, mcpToolPreferenceKey } from '@shared/tools/toolConfiguration'
import { hostMcpToolBindingIdentity } from '../mcp/mcp-host-asset-registry'
import {
  isDiscoveredHbsMcpCapability,
  projectDiscoveredHbsMcpCapability,
  sessionAllowsMcpTool,
  snapshotHbsMcpTools,
  type SessionMcpToolRestriction,
} from './hbs-harness-mcp-tools'

/** Same projection for direct chat and the one-turn picker. No additional tool is granted. */
export function selectDirectMcp(
  entries: RuntimeCapabilityEntry[],
  session?: {
    mcpToolRestriction?: SessionMcpToolRestriction
    capabilityPolicy?: EffectiveCapabilityPolicy
    toolPreferences?: Readonly<Record<string, boolean>>
  } | null,
) {
  return entries
    .filter(entry => !session?.capabilityPolicy?.mcpDisabled.includes(entry.sourceRef.id))
    .filter((entry) => sessionAllowsMcpTool(entry, session?.mcpToolRestriction))
    .filter((entry) => isSessionToolSelected(mcpToolPreferenceKey(entry.sourceRef.id, entry.name), session?.toolPreferences))
    .map(projectDiscoveredHbsMcpCapability)
    .filter((entry) => isSessionToolSelected(entry.name, session?.toolPreferences))
}

export function composerToolRequests(capabilities: readonly RuntimeCapabilityEntry[]): ComposerMcpTurnRequest[] {
  return snapshotHbsMcpTools(capabilities).map(({ binding, executionCapability: raw }) => ({
    serverId: binding.asset.id,
    bindingDigest: hostMcpToolBindingIdentity(binding),
    toolName: raw.name,
    toolDigest: createHash('sha256')
      .update(JSON.stringify([raw.id, raw.description, raw.risk, raw.inputSchema, raw.mcpAnnotations]))
      .digest('hex'),
  }))
}

/** Re-check the *compiled*, executable tool set. A restored queue cannot select a replacement. */
export function hasRequestedMcp(
  request: ComposerMcpTurnRequest,
  entries: readonly RuntimeCapabilityEntry[],
  allowed: readonly string[],
) {
  try {
    const selected = entries.filter(
      (entry) => entry.sourceRef.id === request.serverId && allowed.includes(entry.name) && isDiscoveredHbsMcpCapability(entry),
    )
    const current = composerToolRequests(selected).filter(
      (item) => item.bindingDigest === request.bindingDigest && (!request.toolName || item.toolName === request.toolName),
    )
    return request.toolName ? current.length === 1 && current[0]?.toolDigest === request.toolDigest : current.length > 0
  } catch {
    return false
  }
}
