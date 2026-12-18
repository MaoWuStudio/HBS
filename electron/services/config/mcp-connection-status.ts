// SPDX-License-Identifier: MPL-2.0
import type { McpServerAsset } from '@shared/assets/assetContracts'
import type { McpAvailability } from '@shared/contracts/mcpAvailability'
import type { McpServerInspectionResult } from '@shared/extensions/mcp'
import type { McpAuthenticationSummary } from '@shared/contracts/serviceConnections'

export interface McpConnectionObservationContext {
  selectedMcpServerIds?: readonly string[]
  /** Taken from the final admitted tool surface, never from package metadata. */
  admittedMcpTools?: readonly { serverId: string; name: string; bindingDigest: string }[]
}

/** The same state vocabulary is used by connection management and plugin verification. */
export function projectMcpConnectionAvailability(input: {
  asset: McpServerAsset; authentication: McpAuthenticationSummary; selected?: boolean
  context: McpConnectionObservationContext; bindingDigest?: string; failure?: string; inspection?: McpServerInspectionResult
}): McpAvailability {
  const { asset, authentication, context, inspection } = input
  const toolNames = context.admittedMcpTools?.filter(tool => tool.serverId === asset.id && tool.bindingDigest === input.bindingDigest).map(tool => tool.name) ?? []
  const selection = input.selected === undefined ? 'unknown' : input.selected ? 'selected' : 'not_selected'
  const admission = context.admittedMcpTools === undefined ? 'unknown' : toolNames.length ? 'admitted' : 'not_admitted'
  let state: McpAvailability['state'] = 'check_required', dependencies: McpAvailability['dependencies'] = input.bindingDigest && (inspection?.ok || toolNames.length) ? 'ready' : 'unknown'
  const reasonCodes: string[] = []
  const failure = input.failure
  if (failure) {
    reasonCodes.push(failure)
    if (/mcp_(?:cwd_not_found|process_artifact_not_found|external_command_not_found|trusted_runtime_(?:not_found|unknown|unavailable)|node_runtime_trust_required|node_script_argument_required|plugin_executable_not_supported_by_host_runtime|launch_contract_migration_required)/.test(failure)) {
      dependencies = 'missing'; state = 'missing_dependency'
    } else if (/credential.*(?:missing|not_found|required)/.test(failure)) state = 'needs_auth'
    else if (/unsupported|trust_required/.test(failure)) state = 'unsupported'
    else state = 'blocked'
  } else if (inspection && !inspection.ok) {
    if (/Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/u.test(inspection.stderr ?? '')) {
      state = 'missing_dependency'; dependencies = 'missing'; reasonCodes.push('mcp_module_dependency_missing')
    } else {
      state = inspection.diagnostic?.kind === 'unsupported-version' ? 'unsupported' : inspection.diagnostic?.kind === 'needs-auth' ? 'needs_auth' : 'failed'
      reasonCodes.push(inspection.diagnostic?.kind ?? inspection.status)
    }
  } else if (['needs_auth', 'needs_client_configuration', 'authorizing', 'insufficient_scope'].includes(authentication.state)) {
    state = 'needs_auth'; reasonCodes.push(authentication.state)
  } else if (authentication.state === 'failed') { state = 'failed'; reasonCodes.push(authentication.error ?? 'mcp_authentication_failed') }
  else if (toolNames.length) state = 'executable'
  else if (selection === 'not_selected' || admission === 'not_admitted') { state = 'not_mounted'; reasonCodes.push(selection === 'not_selected' ? 'mcp_not_selected' : 'mcp_not_admitted_this_turn') }
  if (!asset.enabled) { state = 'disabled'; reasonCodes.unshift('mcp_asset_disabled') }
  return { state, dependencies, selection, admission, toolNames, reasonCodes, ...(inspection ? { checkedAt: inspection.startedAt } : {}) }
}
