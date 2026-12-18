// SPDX-License-Identifier: MPL-2.0
import type { HbsPluginWorkspaceSlot, HbsSessionBuiltinToolsPolicy } from '@hongbaoshu/frontend-api/plugin'
import { resolveBuiltinToolLogicalName } from '../tools/builtinToolWireNames'
import type { CapabilityRule } from './capabilityPolicy'

export const BUILTIN_CHAT_WORKSPACE_SLOT_ID = 'builtin.chat' as const

export type WorkspaceSlotContribution = HbsPluginWorkspaceSlot

export interface WorkspaceSlotSelection {
  extensionId: string
  slotId: string
}

export function readWorkspaceSlotSelection(value: unknown): WorkspaceSlotSelection | undefined {
  if (!value || typeof value !== 'object' || !('extensionId' in value) || !('slotId' in value)) return undefined
  if (typeof value.extensionId !== 'string' || !value.extensionId.trim() || typeof value.slotId !== 'string' || !value.slotId.trim()) return undefined
  return { extensionId: value.extensionId.trim(), slotId: value.slotId.trim() }
}

export interface WorkspaceSlot extends WorkspaceSlotContribution {
  readonly ownerId: string
  readonly ownerName: string
  readonly extensionId?: string
  readonly packageId?: string
  readonly dead: boolean
}

export const BUILTIN_WORKSPACE_SLOTS: readonly WorkspaceSlot[] = [
  {
    id: BUILTIN_CHAT_WORKSPACE_SLOT_ID,
    name: '主对话',
    description: '在主对话侧栏与工作区选择器中显示。',
    ownerId: BUILTIN_CHAT_WORKSPACE_SLOT_ID,
    ownerName: '主对话',
    dead: false,
  },
]

export function workspaceSlotsOf(
  extensions: readonly {
    readonly id: string
    readonly packageId: string
    readonly name: string
    readonly enabled: boolean
    readonly contributes: {
      readonly workspaceSlots?: readonly WorkspaceSlotContribution[]
    }
  }[],
): WorkspaceSlot[] {
  return [
    ...BUILTIN_WORKSPACE_SLOTS,
    ...extensions.flatMap((extension) =>
      (extension.contributes.workspaceSlots ?? []).map((slot) => ({
        ...slot,
        ownerId: `extension:${extension.packageId}`,
        ownerName: extension.name,
        extensionId: extension.id,
        packageId: extension.packageId,
        dead: !extension.enabled,
      })),
    ),
  ]
}

export function effectiveWorkspaceSlots(
  entry: { readonly slots?: readonly string[] } | null | undefined,
): string[] {
  if (!entry || entry.slots === undefined) {
    return [BUILTIN_CHAT_WORKSPACE_SLOT_ID]
  }
  return [...new Set(entry.slots.map((slot) => slot.trim()).filter(Boolean))]
}

export function sceneAllowsBuiltin(policy: HbsSessionBuiltinToolsPolicy | undefined, name: string): boolean {
  if (!policy || policy.mode === 'inherit') return true
  if (policy.mode === 'none') return false
  const listed = policy.tools?.some(tool => resolveBuiltinToolLogicalName(tool) === resolveBuiltinToolLogicalName(name)) ?? false
  return policy.mode === 'allowlist' ? listed : !listed
}

export function workspaceHasSlot(
  entry: { readonly slots?: readonly string[] } | null | undefined,
  slotId: string,
): boolean {
  return effectiveWorkspaceSlots(entry).includes(slotId)
}

/** A named workspace groups Main-registered directory identities in display order. */
export interface WorkspaceCollection {
  capabilityRules?: CapabilityRule[]
  id: string
  name: string
  workspaceIds: string[]
  pinned?: boolean
  /** Display channel IDs where this workspace is surfaced. Omitted means legacy default ['builtin.chat']. */
  slots?: string[]
}

export interface WorkspaceCollectionsSnapshot {
  schemaVersion: 1
  collections: WorkspaceCollection[]
}

export interface WorkspaceCollectionUpdate {
  id?: string
  name: string
  workspaceIds: string[]
  pinned?: boolean
  slots?: string[]
}

export type WorkspaceCollectionRootChoice = ({ workspaceId: string } | { selectionId: string }) & { projectMemoryEnabled?: boolean }
export interface WorkspaceCollectionEditCommit {
  capabilityRules?: CapabilityRule[]
  includeSkillIds?: string[]
  editId: string
  id?: string
  name: string
  roots: WorkspaceCollectionRootChoice[]
  pinned?: boolean
  slots?: string[]
  worktreeMemory?: { workspaceId: string; sessionId: string; enabled: boolean }[]
}
export interface WorkspaceCollectionPathChoice { selectionId: string; path: string; name: string; projectMemoryEnabled?: boolean; projectMemoryError?: string }
export interface WorkspaceCollectionEditResult { snapshot: WorkspaceCollectionsSnapshot; workspaces: RegisteredWorkspaceDirectory[] }
export interface WorkspaceCollectionDeleteResult { snapshot: WorkspaceCollectionsSnapshot; workspaces: RegisteredWorkspaceDirectory[] }
export interface WorkspaceCollectionEditApi {
  beginWorkspaceCollectionEdit(): Promise<{ editId: string }>
  selectWorkspaceCollectionPath(input: { editId: string }): Promise<WorkspaceCollectionPathChoice | null>
  registerDroppedWorkspaceCollectionPath?(input: { editId: string; file: File }): Promise<WorkspaceCollectionPathChoice | null>
  cancelWorkspaceCollectionEdit(input: { editId: string }): Promise<void>
  commitWorkspaceCollectionEdit(input: WorkspaceCollectionEditCommit): Promise<WorkspaceCollectionEditResult>
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('workspace_collections_invalid')
  return value as Record<string, unknown>
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error('workspace_collection_value_invalid')
  return value.trim()
}

export function parseWorkspaceCollection(value: unknown): WorkspaceCollection {
  const entry = record(value)
  if (!Array.isArray(entry.workspaceIds)) throw new Error('workspace_collection_roots_invalid')
  if (entry.pinned !== undefined && typeof entry.pinned !== 'boolean') throw new Error('workspace_collection_pin_invalid')
  let slots: string[] | undefined
  if (entry.slots !== undefined) {
    if (!Array.isArray(entry.slots)) throw new Error('workspace_collection_slots_invalid')
    slots = [...new Set(entry.slots.map(identifier))]
  }
  return {
    ...entry,
    id: identifier(entry.id),
    name: identifier(entry.name),
    workspaceIds: entry.workspaceIds.map(identifier),
    ...(slots !== undefined ? { slots } : {}),
  }
}

/** Retains future fields in a known version; a future schema cannot be silently replaced. */
export function parseWorkspaceCollectionsSnapshot(value: unknown): WorkspaceCollectionsSnapshot {
  if (value === undefined) return { schemaVersion: 1, collections: [] }
  const snapshot = record(value)
  if (snapshot.schemaVersion !== 1) throw new Error('workspace_collections_version_unsupported')
  if (!Array.isArray(snapshot.collections)) throw new Error('workspace_collections_invalid')
  const collections = snapshot.collections.map(parseWorkspaceCollection)
  if (new Set(collections.map((entry) => entry.id)).size !== collections.length) throw new Error('workspace_collection_id_ambiguous')
  return { ...snapshot, schemaVersion: 1, collections }
}

export interface RegisteredWorkspaceDirectory {
  id: string
  name: string
  path: string
  branch: string
  kind?: 'main' | 'worktree'
  basePath?: string
  baseWorkspaceId?: string | null
  sessionId?: string | null
  isGitRepo?: boolean
  hasChanges?: boolean
  changedFiles?: number
  stagedFiles?: number
  ahead?: number
  behind?: number
  workspaceAvailability?: 'available' | 'offline'
  workspaceUnavailableReason?: 'workspace_path_unavailable'
  gitStatusError?: string
}

export const WORKSPACE_COLLECTION_CHANNELS = {
  read: 'workspace:collections:read',
  save: 'workspace:collections:save',
  delete: 'workspace:collections:delete',
  changed: 'workspace:collections:changed',
  beginEdit: 'workspace:collections:begin-edit',
  selectPath: 'workspace:collections:select-path',
  registerDroppedPath: 'workspace:collections:register-dropped-path',
  cancelEdit: 'workspace:collections:cancel-edit',
  commitEdit: 'workspace:collections:commit-edit',
} as const
