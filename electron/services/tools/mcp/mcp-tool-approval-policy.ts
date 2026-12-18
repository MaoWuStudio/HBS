// SPDX-License-Identifier: MPL-2.0
import type {
  McpServerAsset,
  McpToolApprovalMode,
} from '@shared/assets/assetContracts'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'

const MODES = new Set<McpToolApprovalMode>(['auto', 'prompt', 'writes', 'approve'])

function mode(value: unknown): McpToolApprovalMode | undefined {
  return typeof value === 'string' && MODES.has(value as McpToolApprovalMode)
    ? value as McpToolApprovalMode
    : undefined
}

/** Stable AppToolApproval defaults to Auto when no server/tool override is configured. */
export function resolveHbsMcpToolApprovalMode(
  asset: Readonly<McpServerAsset>,
  toolName: string,
): McpToolApprovalMode {
  const tool = asset.tools?.[toolName]
  return mode(tool?.approval_mode)
    ?? mode(tool?.approvalMode)
    ?? mode(asset.default_tools_approval_mode)
    ?? mode(asset.defaultToolsApprovalMode)
    ?? 'auto'
}

export function hbsMcpToolRequiresApproval(input: Readonly<{
  mode: McpToolApprovalMode
  capability: Readonly<RuntimeCapabilityEntry>
}>): boolean {
  const annotations = input.capability.mcpAnnotations
  if (input.mode === 'approve') return false
  if (input.mode === 'prompt') return true
  if (input.mode === 'writes') return annotations?.readOnlyHint !== true
  if (annotations?.destructiveHint === true) return true
  if (annotations?.readOnlyHint === true) return false
  return (annotations?.destructiveHint ?? true)
    || (annotations?.openWorldHint ?? true)
}

export function hbsMcpApprovalCanBeRemembered(mode: McpToolApprovalMode): boolean {
  return mode === 'auto'
}
