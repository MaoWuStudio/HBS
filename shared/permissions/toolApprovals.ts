// SPDX-License-Identifier: MPL-2.0
import type { SettingChange } from '../settings/settingsOperations'
import type { FileOperationPreview } from '../workspace/fileBatchOperations'
import type { HbsPermissionProfileId } from './permissionProfiles'
import type { ApprovalBuiltinToolName } from './permissionApprovalSettings'

export const IMAGE_TRANSFER_PERMISSIONS = 'permissions:image-transfers' as const
export interface ImageTransferPermission {
  readonly id: string
  readonly source: string
  readonly destination: string
  readonly purpose: string
  readonly created: number
}

export function readImageTransferPermission(raw: unknown): ImageTransferPermission | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const { id, source, destination, purpose, created } = raw as Record<string, unknown>
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id) || typeof source !== 'string' || !source
    || typeof destination !== 'string' || !destination || typeof purpose !== 'string' || !purpose
    || typeof created !== 'number' || !Number.isSafeInteger(created)) return
  return { id, source, destination, purpose, created }
}

export const HBS_TOOL_APPROVAL_REQUESTED_CHANNEL = 'tool-approval:requested' as const
export const HBS_TOOL_APPROVAL_RESOLVED_CHANNEL = 'tool-approval:resolved' as const
export const HBS_TOOL_APPROVAL_RESPOND_CHANNEL = 'tool-approval:respond' as const

export type HbsToolApprovalDecision =
  | 'allow_once'
  | 'grant_for_session'
  | 'allow_always'
  | 'reject'

interface HbsToolApprovalRequestedCommon {
  readonly schemaVersion: 2
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: string
  readonly principalKind: 'root-agent'
  readonly principalId: 'root-agent:main'
  readonly toolName: 'run_command'
  readonly command: string
  readonly canonicalWorkdir: string
  readonly workdirOutsideWorkspace: boolean
  readonly justification: string
  readonly activeProfileId: HbsPermissionProfileId
  /** Main-issued Environment identity for this exact approval request. */
  readonly environmentId?: string
  /** Digest of the concrete Environment PermissionProfile snapshot. */
  readonly environmentProfileDigest?: `sha256:${string}`
  /** Present for Main-owned independent-review requests; binds the request to admitted user context. */
  readonly authorizationContextDigest?: `sha256:${string}`
  readonly proposedExecPolicyAmendment?: readonly string[]
  readonly expiresAt: string
}

type HbsSandboxToolApprovalRequestedEvent =
  Readonly<HbsToolApprovalRequestedCommon & {
      readonly requestKind: 'full_access'
      readonly requestedProfileId: ':danger-full-access'
      readonly requestedFilesystemPermission?: never
    }>
  | Readonly<HbsToolApprovalRequestedCommon & {
      readonly requestKind: 'exec_policy'
      readonly requestedFilesystemPermission?: never
      readonly requestedProfileId?: never
    }>

export interface HbsMcpToolApprovalRequestedEvent {
  readonly schemaVersion: 2
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: string
  readonly principalKind: 'root-agent'
  readonly principalId: 'root-agent:main'
  readonly toolName: 'mcp_tool_call'
  readonly requestKind: 'mcp_tool_call'
  readonly serverId: string
  readonly serverName: string
  readonly mcpToolName: string
  readonly toolDescription?: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly annotations: Readonly<{
    readonly destructiveHint?: boolean
    readonly openWorldHint?: boolean
    readonly readOnlyHint?: boolean
  }>
  readonly approvalMode: 'auto' | 'prompt' | 'writes'
  readonly allowSessionRemember: boolean
  readonly allowPersistentApproval: boolean
  readonly expiresAt: string
}

export type HbsNetworkApprovalProtocol =
  | 'http'
  | 'https'
  | 'socks5_tcp'
  | 'socks5_udp'

export type HbsToolApprovalRequestedEvent =
  HbsSandboxToolApprovalRequestedEvent
  | Readonly<HbsSettingsApprovalRequestedEvent>
  | Readonly<HbsSessionHistoryApprovalRequestedEvent>
  | Readonly<Omit<HbsSessionHistoryApprovalRequestedEvent, 'requestKind' | 'toolName' | 'workspaces'> & {
      requestKind: 'image_transfer'
      toolName: 'transfer_image'
      source: string
      destination: string
      purpose: string
    }>
  | Readonly<HbsFileOperationsApprovalRequestedEvent>
  | Readonly<HbsMcpToolApprovalRequestedEvent>
  | Readonly<HbsBuiltinToolApprovalRequestedEvent>

export type HbsBuiltinApprovalSessionRememberKind = 'domain' | 'directory' | 'window'

export interface HbsBuiltinToolApprovalRequestedEvent {
  readonly schemaVersion: 2
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: string
  readonly principalKind: 'root-agent'
  readonly principalId: 'root-agent:main'
  readonly toolName: ApprovalBuiltinToolName
  readonly requestKind: 'builtin_tool'
  readonly arguments: Readonly<Record<string, unknown>>
  readonly allowSessionRemember?: boolean
  readonly sessionRememberKind?: HbsBuiltinApprovalSessionRememberKind
  readonly sessionRememberTarget?: string
  readonly expiresAt: string
}

export interface HbsSettingsApprovalRequestedEvent {
  readonly schemaVersion: 2
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: string
  readonly principalKind: 'root-agent'
  readonly principalId: 'root-agent:main'
  readonly toolName: 'update_settings'
  readonly requestKind: 'settings_change'
  readonly changes: readonly SettingChange[]
  readonly expiresAt: string
}

export interface HbsSessionHistoryApprovalRequestedEvent {
  readonly schemaVersion: 2
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: string
  readonly principalKind: 'root-agent'
  readonly principalId: 'root-agent:main'
  readonly toolName: 'read_session_history'
  readonly requestKind: 'session_history_read'
  readonly workspaces: readonly string[]
  readonly expiresAt: string
}
export interface HbsFileOperationsApprovalRequestedEvent {
  readonly schemaVersion: 2
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: string
  readonly principalKind: 'root-agent'
  readonly principalId: 'root-agent:main'
  readonly toolName: 'file_move' | 'file_delete'
  readonly requestKind: 'file_operations'
  readonly items: readonly FileOperationPreview[]
  readonly expiresAt: string
}

export type HbsToolApprovalResolutionStatus =
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'aborted'
  | 'unavailable'

export interface HbsToolApprovalResolvedEvent {
  readonly schemaVersion: 1
  readonly requestId: string
  readonly sessionId: string
  readonly status: HbsToolApprovalResolutionStatus
  readonly reasonCode: string
}

export interface RespondHbsToolApprovalInput {
  readonly requestId: string
  readonly decision: HbsToolApprovalDecision
}

export type RespondHbsToolApprovalResult = Readonly<{
  ok: boolean
  status: 'accepted' | 'ignored'
  reasonCode?: string
}>
