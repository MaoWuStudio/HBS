// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS, isPermissionApprovalSettingsPatch, projectPermissionApprovalSettings,
  type PermissionApprovalSettingsResult, type PermissionApprovalSettingsPatch } from '@shared/permissions/permissionApprovalSettings'
import { loadConfig, updateConfig, type AppConfig } from './config-store'

type SettingsConfig = Pick<AppConfig, 'permissionApprovalSettings' | 'workspacePermissionDefaults' | 'workspaces'>
const fields = ['reviewerModel', 'autoApproveReads', 'autoApproveWorkspaceWrites', 'commandExecution'] as const
function rawSettings(config: SettingsConfig, workspaceId?: string): unknown {
  const override = workspaceId && Object.hasOwn(config.workspacePermissionDefaults ?? {}, workspaceId)
    ? config.workspacePermissionDefaults?.[workspaceId]?.permissionApprovalSettings : undefined
  if (!projectPermissionApprovalSettings(config.permissionApprovalSettings) || !projectPermissionApprovalSettings(override)) return null
  return override === undefined ? config.permissionApprovalSettings : { ...(config.permissionApprovalSettings as object), ...(override as object) }
}
export function resolvePermissionApprovalSettings(config: SettingsConfig, workspaceId?: string, honorReadPreference = false) {
  const settings = projectPermissionApprovalSettings(rawSettings(config, workspaceId), honorReadPreference)
  if (!settings) throw new Error('permission_approval_settings_invalid')
  return settings
}
export function readPermissionApprovalSettings(workspaceId?: string, config: AppConfig = loadConfig()): PermissionApprovalSettingsResult {
  const workspace = workspaceId ? config.workspaces?.find(row => row.id === workspaceId) : undefined
  if (workspaceId && !workspace) return { ok: false, reason: 'invalid_scope' }
  const settings = projectPermissionApprovalSettings(rawSettings(config, workspaceId))
  if (!settings) return { ok: false, reason: 'invalid_settings' }
  const overridden = Boolean(workspaceId && Object.hasOwn(config.workspacePermissionDefaults ?? {}, workspaceId)
    && fields.some(key => Object.hasOwn((config.workspacePermissionDefaults?.[workspaceId]?.permissionApprovalSettings ?? {}) as object, key)))
  const revision = createHash('sha256').update(JSON.stringify({ workspaceId, path: workspace?.path,
    raw: rawSettings(config, workspaceId), overridden })).digest('hex')
  return { ok: true, settings, revision, overridden, ...(workspace ? { workspacePath: workspace.path } : {}) }
}
export function updatePermissionApprovalSettings(raw: unknown): PermissionApprovalSettingsResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'invalid_settings' }
  const input = raw as Record<string, unknown>
  if (Object.keys(input).some(key => !['workspaceId', 'expectedRevision', 'expectedWorkspacePath', 'patch'].includes(key))
    || (input.workspaceId !== undefined && (typeof input.workspaceId !== 'string' || !input.workspaceId))
    || typeof input.expectedRevision !== 'string' || (input.patch !== null && !isPermissionApprovalSettingsPatch(input.patch))) return { ok: false, reason: 'invalid_settings' }
  const workspaceId = input.workspaceId as string | undefined
  const config = loadConfig(), current = readPermissionApprovalSettings(workspaceId, config)
  if (!current.ok) return current
  if (current.revision !== input.expectedRevision || current.workspacePath !== input.expectedWorkspacePath) return { ok: false, reason: 'changed' }
  const previous = input.patch === null
    ? workspaceId ? config.workspacePermissionDefaults?.[workspaceId]?.permissionApprovalSettings : config.permissionApprovalSettings
    : rawSettings(config, workspaceId)
  const next: Record<string, unknown> = { ...(previous as object ?? DEFAULT_PERMISSION_APPROVAL_SETTINGS), ...(input.patch as PermissionApprovalSettingsPatch ?? {}) }
  if (input.patch === null) {
    for (const key of fields) delete next[key]
  }
  next.schemaVersion = 1
  try {
    if (workspaceId) {
      const overrides = { ...config.workspacePermissionDefaults }, entry = { ...overrides[workspaceId] }
      if (Object.keys(next).length === 1) delete entry.permissionApprovalSettings
      else entry.permissionApprovalSettings = next
      if (Object.keys(entry).length) Object.defineProperty(overrides, workspaceId, { value: entry, enumerable: true, configurable: true, writable: true })
      else delete overrides[workspaceId]
      updateConfig({ workspacePermissionDefaults: overrides })
    } else updateConfig({ permissionApprovalSettings: Object.keys(next).length === 1 ? undefined : next })
    return readPermissionApprovalSettings(workspaceId)
  } catch { return { ok: false, reason: 'save_failed' } }
}
