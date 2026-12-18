// SPDX-License-Identifier: MPL-2.0
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { isApprovalBuiltinToolName } from '@shared/permissions/permissionApprovalSettings'
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import { currentSettingsApprovalHost } from '../../config/settings-approval-host'
import { extractWebFetchDomain, isSessionWebFetchDomainApproved } from './session-out-of-bounds-grants'
import { isHbsFullAccessTurn, revalidateHbsTurnPermissionStateAuthority, type HbsTurnPermissionState } from './turn-permission-state'

/**
 * Three-mode builtin tool gate:
 * - Full Access: never prompt.
 * - Web Search (`web_search`): everyday keyword lookup, always allowed without prompting.
 * - Web Fetch (`web_fetch`): outbound URL fetch; runs Reviewer AI in Approve-for-me mode,
 *   and prompts the user (with per-session domain grant) in Request mode.
 */
export async function approveBuiltinToolIfRequired(request: RuntimeCapabilityExecutionRequest, options: {
  permissionState: Readonly<HbsTurnPermissionState>
  providerToolCallIdentity: string
  signal?: AbortSignal
  waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
}): Promise<void> {
  const tool = request.capability.name, state = options.permissionState
  if (isHbsFullAccessTurn(state)) return
  if (request.capability.kind === 'mcp.tool' || tool === 'browser' || isComputerUseToolName(tool) || !isApprovalBuiltinToolName(tool)) return
  if (tool !== 'web_fetch') return
  if (
    (state.approvalPolicy !== 'on-request' && state.approvalPolicy !== 'untrusted')
    || state.grantPolicy !== 'baseline-and-on-request'
    || state.granularApprovalPolicy?.granular.sandbox_approval === false
  ) {
    throw new Error('builtin_tool_approval_denied')
  }
  const domain = extractWebFetchDomain(request.args?.url)
  if (domain && isSessionWebFetchDomainApproved(state.sessionId, domain)) return
  const host = currentSettingsApprovalHost()
  if (!host) return
  const result = await host.requestBuiltinTool({
    ...options,
    tool,
    capabilityId: request.capability.id,
    arguments: request.args ?? {},
    ...(domain ? { sessionRemember: { kind: 'domain', domain } } : {}),
    model: request.model,
  })
  if (!result.approved) throw new Error(`builtin_tool_approval_${result.status}`)
  if (options.signal?.aborted || !revalidateHbsTurnPermissionStateAuthority(state)) throw new Error('builtin_tool_approval_cancelled')
}
