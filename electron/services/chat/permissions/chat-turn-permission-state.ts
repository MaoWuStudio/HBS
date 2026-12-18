// SPDX-License-Identifier: MPL-2.0
/** Main-owned construction boundary for one admitted chat turn's permission state. */
import { reconcileWorkspaceSearchScope } from '../../tools/workspace-files/workspace-search-snapshots'

import type { HbsShellEnvironmentPolicy } from '@shared/commands/shellEnvironmentPolicy'
import type { PermissionApprovalSettings } from '@shared/permissions/permissionApprovalSettings'
import type { HbsApprovalReviewTurnBinding } from '../../tools/permissions/approval-review-turn-binding'
import {
  createDefaultMainHbsLocalEnvironmentSelection,
  replaceMainHbsSessionEnvironmentAttachments,
  type HbsEnvironmentAttachmentStoreResult,
  type HbsStoredTurnEnvironmentSelectionInput,
} from '../../tools/permissions/environment-attachment-store'
import type { HbsMainWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import type { SessionPermissionProfileSelectionResolution } from '../../tools/permissions/session-permission-profile-state'
import type { HbsSessionSecurityInstanceSnapshot } from '../../tools/permissions/session-security-instance'
import type { HbsTrustedPermissionProfileCatalogSnapshot } from '../../tools/permissions/trusted-permission-profile-catalog'
import {
  createHbsTurnPermissionState,
  projectHbsDeferredTurnPermissionDescriptor,
  type HbsTurnPermissionPromptDescriptor,
  type HbsTurnPermissionState,
} from '../../tools/permissions/turn-permission-state'

export function resolveMainChatEnvironmentSelection(input: Readonly<{
  attachments: Readonly<HbsEnvironmentAttachmentStoreResult>
  persistedSelection?: Readonly<HbsStoredTurnEnvironmentSelectionInput>
  hostBoundWorkspacePath?: string
  currentWorkspaceRoots?: readonly string[]
}>): Readonly<{
  selection?: unknown
  defaultSelection?: Readonly<HbsStoredTurnEnvironmentSelectionInput>
}> {
  if (input.persistedSelection) {
    return Object.freeze({ selection: input.persistedSelection })
  }
  if (input.attachments.status === 'unavailable') {
    return Object.freeze({ selection: Object.freeze({}) })
  }
  if (
    input.attachments.selections.length !== 0
    || !input.hostBoundWorkspacePath
    || !input.currentWorkspaceRoots
  ) return Object.freeze({})
  const defaultSelection = createDefaultMainHbsLocalEnvironmentSelection({
    cwd: input.hostBoundWorkspacePath,
    workspaceRoots: input.currentWorkspaceRoots,
  })
  return Object.freeze({ selection: defaultSelection, defaultSelection })
}

/**
 * Ready local configuration needs no capability discovery before late Core
 * reviewer admission. Retained legacy roots no longer add a tool surface.
 */
export function isMainChatEnvironmentSelectionStaticForDeferredCore(
  selection: unknown,
): boolean {
  if (selection === undefined) return true
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return false
  const config = (selection as Record<string, unknown>).config
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false
  const state = (config as Record<string, unknown>).state
  return state === 'from_thread' || state === 'ready'
}

type ChatTurnPermissionInput = Readonly<{
  backendType?: string
  apiProviderConfigured: boolean
  hostWorkspaceBinding?: Readonly<HbsMainWorkspaceBinding>
  hostBoundWorkspacePath?: string
  admittedPermissionSelection?: SessionPermissionProfileSelectionResolution
  admittedPermissionCatalogSnapshot?: Readonly<HbsTrustedPermissionProfileCatalogSnapshot>
  admittedPermissionSessionSecurityInstance?: Readonly<HbsSessionSecurityInstanceSnapshot>
  environmentSelection?: unknown
  networkProxyFeatureEnabled?: boolean
  sandboxImplementation?: 'elevated' | 'unelevated'
  sandboxPrivateDesktop?: boolean
  allowLoginShell?: boolean
  shellEnvironmentPolicy?: Readonly<HbsShellEnvironmentPolicy>
  credentialBroker?: unknown
  approvalSettings?: Readonly<PermissionApprovalSettings>
  sessionId: string
  turnId: string
}>

// The descriptor and the actual grant must use the same admitted profile and environment.
// Only the grant may carry a review binding or invalidate search cursors.
function permissionInputs(input: ChatTurnPermissionInput) {
  if (
    !input.hostWorkspaceBinding
    || !input.hostBoundWorkspacePath
    || input.admittedPermissionSelection?.status !== 'ready'
    || !input.admittedPermissionCatalogSnapshot
    || !input.admittedPermissionSessionSecurityInstance
  ) {
    return undefined
  }
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    workspaceBinding: input.hostWorkspaceBinding,
    selection: input.admittedPermissionSelection.selection,
    ...(input.approvalSettings ? { approvalSettings: input.approvalSettings } : {}),
    sessionSecurityInstance: input.admittedPermissionSessionSecurityInstance,
    catalogSnapshot: input.admittedPermissionCatalogSnapshot,
    ...(input.environmentSelection ? { environmentSelection: input.environmentSelection } : {}),
    ...(input.networkProxyFeatureEnabled === undefined
      ? {}
      : { networkProxyFeatureEnabled: input.networkProxyFeatureEnabled }),
    ...(input.sandboxImplementation === undefined
      ? {}
      : { sandboxImplementation: input.sandboxImplementation }),
    ...(input.sandboxPrivateDesktop === undefined
      ? {}
      : { sandboxPrivateDesktop: input.sandboxPrivateDesktop }),
    ...(input.allowLoginShell === undefined
      ? {}
      : { allowLoginShell: input.allowLoginShell }),
    ...(input.shellEnvironmentPolicy === undefined
      ? {}
      : { shellEnvironmentPolicy: input.shellEnvironmentPolicy }),
    ...(input.credentialBroker === undefined
      ? {}
      : { credentialBroker: input.credentialBroker }),
  }
}

export function createMainChatTurnPermissionState(input: ChatTurnPermissionInput & Readonly<{
  approvalReviewTurnBinding?: Readonly<HbsApprovalReviewTurnBinding> | null
  modelId?: string
}>) {
  if (input.backendType !== 'native_agent' || !input.apiProviderConfigured) return undefined
  const admitted = permissionInputs(input)
  if (!admitted) {
    if (input.admittedPermissionSelection) reconcileWorkspaceSearchScope(input.sessionId)
    return undefined
  }
  const resolution = createHbsTurnPermissionState({
    ...admitted,
    ...(input.approvalReviewTurnBinding
      ? { approvalReviewBinding: input.approvalReviewTurnBinding }
      : {}),
  })
  if (resolution.status === 'ready') {
    reconcileWorkspaceSearchScope(input.sessionId, resolution.state)
  } else if (resolution.reasonCode !== 'hbs_permission_turn_reviewer_binding_invalid'
    && resolution.reasonCode !== 'hbs_permission_turn_reviewer_parent_invalid') {
    // Deferred reviewer evidence is turn-local. Losing the actual filesystem
    // environment retires previous cursors even if a later turn restores it.
    reconcileWorkspaceSearchScope(input.sessionId)
  }
  return resolution
}

export function projectMainChatDeferredTurnPermissionDescriptor(
  input: ChatTurnPermissionInput,
): Readonly<HbsTurnPermissionPromptDescriptor> | undefined {
  if (input.backendType !== 'native_agent' || !input.apiProviderConfigured) return undefined
  const admitted = permissionInputs(input)
  return admitted ? projectHbsDeferredTurnPermissionDescriptor(admitted) : undefined
}

export function recordDefaultChatEnvironment(
  sessionId: string,
  selection: Readonly<HbsStoredTurnEnvironmentSelectionInput>,
  state: Readonly<HbsTurnPermissionState>,
): void {
  const environment = state.environment
  replaceMainHbsSessionEnvironmentAttachments({
    sessionId,
    selections: [selection],
    threadConfig: {
      cwd: environment.cwd,
      workspaceRoots: environment.workspaceRoots,
      permissionProfile: environment.config.permissionProfile.permissionProfile,
      activePermissionProfile: environment.config.permissionProfile.activePermissionProfile,
      profileWorkspaceRoots: environment.config.permissionProfile.profileWorkspaceRoots,
      allowLoginShell: environment.config.allowLoginShell,
      ...(environment.config.shell ? { shell: environment.config.shell } : {}),
      selectedCapabilityRoots: environment.config.selectedCapabilityRoots,
      configuredNetworkProxyConfig: environment.config.configuredNetworkProxyConfig,
      networkProxyFeatureEnabled: environment.config.networkProxyFeatureEnabled,
      ...(environment.config.credentialBroker
        ? { credentialBroker: environment.config.credentialBroker }
        : {}),
    },
  })
}
