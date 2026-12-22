// SPDX-License-Identifier: MPL-2.0
/** User preferences for HBS-owned operations; never an execution permission grant. */
export interface PermissionApprovalSettings {
  readonly schemaVersion: 1
  readonly reviewerModel: Readonly<{ providerId: string; modelId: string }> | null
  readonly autoApproveReads: boolean
  readonly autoApproveWorkspaceWrites: boolean
  /** default preserves the existing permission-mode/exec-policy behavior. */
  readonly commandExecution: 'default' | 'ask' | 'allowlist' | 'auto'
}

export const DEFAULT_PERMISSION_APPROVAL_SETTINGS: Readonly<PermissionApprovalSettings> = Object.freeze({
  schemaVersion: 1, reviewerModel: null, autoApproveReads: true,
  autoApproveWorkspaceWrites: true, commandExecution: 'default',
})
export type PermissionApprovalSettingsPatch = Partial<Omit<PermissionApprovalSettings, 'schemaVersion'>>
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const identifier = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value === value.trim() && !/[\0\r\n]/u.test(value)
export function isPermissionApprovalSettingsPatch(value: unknown): value is PermissionApprovalSettingsPatch {
  if (!record(value) || Object.keys(value).some(key => !['reviewerModel', 'autoApproveReads', 'autoApproveWorkspaceWrites', 'commandExecution'].includes(key))) return false
  if (Object.hasOwn(value, 'reviewerModel') && value.reviewerModel !== null && (!record(value.reviewerModel)
    || Object.keys(value.reviewerModel).some(key => key !== 'providerId' && key !== 'modelId')
    || !identifier(value.reviewerModel.providerId) || !identifier(value.reviewerModel.modelId))) return false
  for (const key of ['autoApproveReads', 'autoApproveWorkspaceWrites']) if (Object.hasOwn(value, key) && typeof value[key] !== 'boolean') return false
  return !Object.hasOwn(value, 'commandExecution') || typeof value.commandExecution === 'string' && ['default', 'ask', 'allowlist', 'auto'].includes(value.commandExecution)
}
export function projectPermissionApprovalSettings(value: unknown, honorReadPreference = false): Readonly<PermissionApprovalSettings> | null {
  if (value === undefined) return DEFAULT_PERMISSION_APPROVAL_SETTINGS
  if (!record(value) || value.schemaVersion !== 1) return null
  const patch = Object.fromEntries(['reviewerModel', 'autoApproveReads', 'autoApproveWorkspaceWrites', 'commandExecution']
    .filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))
  if (record(patch.reviewerModel)) patch.reviewerModel = { providerId: patch.reviewerModel.providerId, modelId: patch.reviewerModel.modelId }
  if (!isPermissionApprovalSettingsPatch(patch)) return null
  // Ordinary modes use the unified policy. A secretary can additionally honor an explicit read opt-out.
  return Object.freeze({
    ...DEFAULT_PERMISSION_APPROVAL_SETTINGS,
    ...(honorReadPreference && patch.autoApproveReads === false && { autoApproveReads: false }),
    reviewerModel: patch.reviewerModel ? Object.freeze({ ...patch.reviewerModel }) : null,
  })
}
export type PermissionApprovalSettingsResult = Readonly<{
  ok: true
  settings: Readonly<PermissionApprovalSettings>
  revision: string
  overridden: boolean
  workspacePath?: string
}> | Readonly<{ ok: false; reason: 'invalid_settings' | 'invalid_scope' | 'changed' | 'save_failed' }>
export interface UpdatePermissionApprovalSettingsInput {
  readonly workspaceId?: string
  readonly expectedRevision: string
  readonly expectedWorkspacePath?: string
  /** null restores the global defaults or workspace inheritance. */
  readonly patch: PermissionApprovalSettingsPatch | null
}
import { isComputerUseToolName, type ComputerUseToolName } from '../computer-use/computerUseTools'

export const PERMISSION_APPROVAL_SETTINGS_GET = 'permission-approval-settings:get'
export const PERMISSION_APPROVAL_SETTINGS_UPDATE = 'permission-approval-settings:update'

export const APPROVAL_READ_TOOLS = ['file_read', 'view_image', 'media_read', 'extract_keyframes', 'list_files', 'glob_files', 'search_files', 'web_search', 'web_fetch'] as const
export const APPROVAL_WRITE_TOOLS = ['file_write', 'file_edit'] as const
export type ApprovalBuiltinToolName = typeof APPROVAL_READ_TOOLS[number] | typeof APPROVAL_WRITE_TOOLS[number] | 'browser' | ComputerUseToolName
export function isApprovalBuiltinToolName(value: unknown): value is ApprovalBuiltinToolName {
  return value === 'browser' || isComputerUseToolName(value) || [...APPROVAL_READ_TOOLS, ...APPROVAL_WRITE_TOOLS].some(name => name === value)
}
