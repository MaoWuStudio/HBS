// SPDX-License-Identifier: MPL-2.0
import type { ProviderMessageMetadata } from '@shared/providers/messageMetadata'

export const HBS_CORE_TOOL_SURFACE_DIAGNOSTIC_SOURCE = 'hbs_core_tool_surface'

export type ChatCoreToolAuthorityAdmissionErrorCode =
  | 'chat_core_tool_model_unavailable'
  | 'chat_core_tool_permission_profile_unavailable'
  | 'chat_core_tool_workspace_identity_unavailable'
  | 'chat_core_tool_environment_unavailable'
  | 'chat_core_tool_execution_context_unavailable'

export type ChatCoreToolSurfaceAuthorityDecision =
  | Readonly<{ status: 'available' }>
  | Readonly<{
      status: 'model_only'
      reasonCode: string
      metadata: ProviderMessageMetadata
    }>
  | Readonly<{
      status: 'rejected'
      reasonCode: string
      errorCode: ChatCoreToolAuthorityAdmissionErrorCode
    }>

export function resolveChatCoreToolAuthorityFailureReasonCode(input: Readonly<{
  hasRawHarnessCoreToolModel: boolean
  workspaceBindingReady: boolean
  permissionSelection?: Readonly<{ status: string; reasonCode?: string }>
  permissionCatalogReady: boolean
  sessionSecurityInstanceReady: boolean
  turnPermissionResolution?: Readonly<{ status: string; reasonCode?: string }>
  executionContextReady: boolean
}>): string | undefined {
  if (!input.hasRawHarnessCoreToolModel) return 'chat_core_tool_model_unavailable'
  if (!input.workspaceBindingReady) return 'hbs_permission_turn_workspace_invalid'
  if (input.permissionSelection?.status !== 'ready') {
    return input.permissionSelection?.reasonCode ?? 'hbs_permission_session_profile_invalid'
  }
  if (!input.permissionCatalogReady) return 'hbs_permission_profile_catalog_unavailable'
  if (!input.sessionSecurityInstanceReady) return 'hbs_permission_turn_session_instance_changed'
  if (input.turnPermissionResolution?.status !== 'ready') {
    return input.turnPermissionResolution?.reasonCode ?? 'hbs_permission_turn_profile_snapshot_invalid'
  }
  if (!input.executionContextReady) return 'chat_workspace_execution_context_unavailable'
  return undefined
}

export function classifyChatCoreToolAuthorityAdmissionError(
  reasonCode: string,
): ChatCoreToolAuthorityAdmissionErrorCode {
  if (reasonCode === 'chat_core_tool_model_unavailable') return reasonCode
  if (reasonCode.includes('environment')) return 'chat_core_tool_environment_unavailable'
  if (reasonCode.includes('execution_context')) {
    return 'chat_core_tool_execution_context_unavailable'
  }
  if (reasonCode.includes('workspace') || reasonCode.includes('session_instance')) {
    return 'chat_core_tool_workspace_identity_unavailable'
  }
  return 'chat_core_tool_permission_profile_unavailable'
}

export function resolveChatCoreToolSurfaceAuthorityDecision(input: Readonly<{
  requestedWorkspaceToolNames: readonly string[]
  requestedAllowedToolsSource?: string
  authorityFailureReasonCode?: string
}>): ChatCoreToolSurfaceAuthorityDecision {
  const reasonCode = input.authorityFailureReasonCode?.trim()
  if (!reasonCode || input.requestedWorkspaceToolNames.length === 0) {
    return Object.freeze({ status: 'available' })
  }
  if (input.requestedAllowedToolsSource === 'explicit-caller') {
    return Object.freeze({
      status: 'rejected',
      reasonCode,
      errorCode: classifyChatCoreToolAuthorityAdmissionError(reasonCode),
    })
  }
  return Object.freeze({
    status: 'model_only',
    reasonCode,
    metadata: Object.freeze({
      providerStats: Object.freeze({
        source: HBS_CORE_TOOL_SURFACE_DIAGNOSTIC_SOURCE,
        status: 'warning',
        runtimeStatus: 'model_only',
        toolSurfaceStatus: 'model_only',
        summary: 'HBS tools are unavailable for this turn; the model response will continue without tools.',
        reasonCode,
      }),
    }),
  })
}
