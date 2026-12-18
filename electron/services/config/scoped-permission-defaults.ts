// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { HBS_PERMISSION_MODE_DEFINITIONS, type HbsPermissionModeId } from '@shared/permissions/permissionProfiles'
import { parseWorkspaceCollectionsSnapshot } from '@shared/workspace/workspaceCollections'
import type { AppConfig } from './config-store'

export type ScopedPermissionDefaults = Pick<AppConfig, 'newSessionPermissionMode' | 'newSessionPermissionProfileId' | 'newSessionApprovalPolicy' | 'newSessionApprovalReviewer'>
export const SCOPED_PERMISSION_DEFAULT_KEYS = ['newSessionPermissionMode', 'newSessionPermissionProfileId', 'newSessionApprovalPolicy', 'newSessionApprovalReviewer'] as const
export function hasScopedPermissionDefaults(config: Pick<AppConfig, 'workspacePermissionDefaults'>, workspaceId?: string): boolean {
  const entry = workspaceId && config.workspacePermissionDefaults && Object.hasOwn(config.workspacePermissionDefaults, workspaceId) ? config.workspacePermissionDefaults[workspaceId] : undefined
  return Boolean(entry && SCOPED_PERMISSION_DEFAULT_KEYS.some((key) => entry[key] !== undefined))
}
function resolveGlobalPermissionDefaults(config: ScopedPermissionDefaults): ScopedPermissionDefaults {
  const baseMode = config.newSessionPermissionMode ?? 'request'
  const baseFallback = config.newSessionPermissionProfileId === undefined || config.newSessionPermissionProfileId === ':read-only'
    ? permissionModeDefaults(baseMode)
    : undefined
  return {
    newSessionPermissionMode: config.newSessionPermissionMode ?? baseFallback?.newSessionPermissionMode,
    newSessionPermissionProfileId: (config.newSessionPermissionProfileId === ':read-only' ? undefined : config.newSessionPermissionProfileId) ?? baseFallback?.newSessionPermissionProfileId,
    newSessionApprovalPolicy: config.newSessionApprovalPolicy ?? baseFallback?.newSessionApprovalPolicy,
    newSessionApprovalReviewer: config.newSessionApprovalReviewer ?? baseFallback?.newSessionApprovalReviewer,
  }
}
export function resolveScopedPermissionDefaults(config: ScopedPermissionDefaults & Pick<AppConfig, 'workspacePermissionDefaults'>, workspaceId?: string): ScopedPermissionDefaults {
  const globalDefaults = resolveGlobalPermissionDefaults(config)
  if (!hasScopedPermissionDefaults(config, workspaceId)) {
    return globalDefaults
  }
  const override = config.workspacePermissionDefaults![workspaceId!]!
  const overrideProfileId = override.newSessionPermissionProfileId === ':read-only' ? undefined : override.newSessionPermissionProfileId
  const modeFallback = overrideProfileId === undefined && override.newSessionPermissionMode !== undefined
    ? permissionModeDefaults(override.newSessionPermissionMode)
    : undefined
  return {
    newSessionPermissionMode: override.newSessionPermissionMode ?? modeFallback?.newSessionPermissionMode ?? globalDefaults.newSessionPermissionMode,
    newSessionPermissionProfileId: overrideProfileId ?? modeFallback?.newSessionPermissionProfileId ?? globalDefaults.newSessionPermissionProfileId,
    newSessionApprovalPolicy: override.newSessionApprovalPolicy ?? modeFallback?.newSessionApprovalPolicy ?? globalDefaults.newSessionApprovalPolicy,
    newSessionApprovalReviewer: override.newSessionApprovalReviewer ?? modeFallback?.newSessionApprovalReviewer ?? globalDefaults.newSessionApprovalReviewer,
  }
}
export function digestScopedPermissionDefaults(config: ScopedPermissionDefaults & Pick<AppConfig, 'workspacePermissionDefaults'>, workspaceId?: string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(JSON.stringify({ workspaceId: workspaceId ?? null, defaults: resolveScopedPermissionDefaults(config, workspaceId), overridden: hasScopedPermissionDefaults(config, workspaceId) })).digest('hex')}`
}
export function permissionModeDefaults(modeId: HbsPermissionModeId): ScopedPermissionDefaults {
  const mode = HBS_PERMISSION_MODE_DEFINITIONS[modeId]
  return { newSessionPermissionMode: modeId, newSessionPermissionProfileId: mode.profileId, newSessionApprovalPolicy: mode.approvalPolicy, newSessionApprovalReviewer: mode.reviewer }
}
export function permissionDefaultsWorkspaceId(
  config: Pick<AppConfig, 'workspaces'> & Partial<Pick<AppConfig, 'workspaceCollections'>>,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): string | undefined {
  const collectionId = typeof metadata?.preferredWorkspaceCollectionId === 'string'
    ? metadata.preferredWorkspaceCollectionId.trim()
    : ''
  if (collectionId) {
    try {
      const collections = parseWorkspaceCollectionsSnapshot(config.workspaceCollections).collections.filter((collection) => collection.id === collectionId)
      const primaryId = collections.length === 1 ? collections[0]!.workspaceIds[0] : undefined
      return primaryId && config.workspaces?.some((workspace) => workspace.id === primaryId) ? primaryId : undefined
    } catch {
      return undefined
    }
  }
  const id = metadata?.preferredWorkspaceId
  return typeof id === 'string' && config.workspaces?.some((workspace) => workspace.id === id) ? id : undefined
}
