// SPDX-License-Identifier: MPL-2.0
import type {
  HbsWorkspaceSlotProjectItem,
  HbsWorkspaceSlotsAction,
  HbsWorkspaceSlotsSnapshot,
} from '@hongbaoshu/frontend-api/plugin'
import type { ExtensionAppDocument, ExtensionResult, InstalledExtension } from '@shared/extensions/extensionContracts'
import { workspaceHasSlot } from '@shared/workspace/workspaceCollections'
import type {
  ResolvedWorkspaceCollection,
  WorkspaceEditorOpenOptions,
  WorkspaceSlotAttachOptions,
} from '@/frontends/default/shell/WorkspaceCollections'
import {
  closeStudioProject,
  enterStudioProject,
  getStudioProjectState,
  toggleStudioDock,
} from './studioProjectSessionState'

export interface WorkspaceSlotsHostBridge {
  readonly entries: readonly ResolvedWorkspaceCollection[]
  openEditor(entry?: ResolvedWorkspaceCollection | string, options?: WorkspaceEditorOpenOptions): void
  openSlotAttach(options: WorkspaceSlotAttachOptions): void
  detachSlot(id: string, slotId: string): Promise<void>
}

export function isWorkspaceFileAction(action: unknown): boolean {
  return isActionObject(action) && typeof action.type === 'string'
    && ['list-dir', 'stat', 'read-text', 'write-text', 'import-file-lease', 'mkdir', 'delete-path', 'resolve-asset-url'].includes(action.type)
}

const MUTATING_ACTIONS = new Set<HbsWorkspaceSlotsAction['type']>([
  'create',
  'edit',
  'open-attach-picker',
  'detach',
  'enter',
  'close',
  'reveal-in-system',
  'toggle-panel',
])

export function resolveOwnedWorkspaceSlot(
  extension: InstalledExtension | undefined,
  requestedSlotId?: unknown,
): { readonly id: string; readonly name: string } | null {
  const declared = extension?.contributes.workspaceSlots ?? []
  if (declared.length === 0) return null
  if (typeof requestedSlotId === 'string' && requestedSlotId.trim()) {
    const match = declared.find((slot) => slot.id === requestedSlotId.trim())
    return match ? { id: match.id, name: match.name } : null
  }
  if (declared.length === 1) {
    return { id: declared[0]!.id, name: declared[0]!.name }
  }
  return null
}

function projectItemFromEntry(entry: ResolvedWorkspaceCollection): HbsWorkspaceSlotProjectItem {
  const paths = entry.roots.map((root) => root.path).filter(Boolean)
  const available = entry.roots.length > 0 && entry.roots.every((root) => root.workspaceAvailability !== 'offline')
  return {
    id: entry.id,
    name: entry.name,
    rootCount: entry.roots.length,
    primaryPathLabel: paths[0] ?? '',
    pathSummary: paths.join(' · '),
    available,
    pinned: Boolean(entry.pinned),
  }
}

export function buildWorkspaceSlotsSnapshot(
  extensionId: string,
  slotId: string,
  entries: readonly ResolvedWorkspaceCollection[],
): HbsWorkspaceSlotsSnapshot {
  const items = entries
    .filter((entry) => workspaceHasSlot(entry, slotId))
    .map(projectItemFromEntry)
  const studio = getStudioProjectState()
  const activeMatches = Boolean(
    studio.activeProject
    && studio.activeProject.extensionId === extensionId
    && studio.activeProject.slotId === slotId
    && items.some((item) => item.id === studio.activeProject?.collectionId),
  )
  return {
    slotId,
    activeProjectId: activeMatches ? studio.activeProject!.collectionId : null,
    panelOpen: activeMatches ? studio.dockOpen : false,
    items,
  }
}

function isActionObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && typeof (value as { type?: unknown }).type === 'string'
}

export async function performWorkspaceSlotsRequest(
  document: ExtensionAppDocument,
  extension: InstalledExtension | undefined,
  rawAction: unknown,
  hostBridge: WorkspaceSlotsHostBridge | null,
  assertCurrent: () => void,
): Promise<ExtensionResult<HbsWorkspaceSlotsSnapshot | HbsWorkspaceSlotProjectItem | null>> {
  const access = document.capabilities?.workspaceSlotsV1
  if (!access) {
    return { ok: false, error: { code: 'unavailable', message: 'workspaceSlotsV1 capability is not granted.' } }
  }
  if (!isActionObject(rawAction)) {
    return { ok: false, error: { code: 'unavailable', message: 'workspaceSlotsV1 action is invalid.' } }
  }
  if (!hostBridge) {
    return { ok: false, error: { code: 'unavailable', message: 'Workspace collections host is unavailable.' } }
  }

  const actionType = rawAction.type as HbsWorkspaceSlotsAction['type']
  if (MUTATING_ACTIONS.has(actionType) && access !== 'read-write') {
    return { ok: false, error: { code: 'unavailable', message: 'workspaceSlotsV1 write access is required.' } }
  }

  const slot = resolveOwnedWorkspaceSlot(extension, rawAction.slotId)
  if (!slot) {
    return { ok: false, error: { code: 'unavailable', message: 'Requested workspace slot is not owned by this extension.' } }
  }

  const ownedEntries = hostBridge.entries.filter((entry) => workspaceHasSlot(entry, slot.id))
  const findOwnedEntry = (id: unknown): ResolvedWorkspaceCollection | null => {
    if (typeof id !== 'string' || !id.trim()) return null
    return ownedEntries.find((entry) => entry.id === id.trim() || entry.workspaceIds.includes(id.trim())) ?? null
  }

  if (actionType === 'list') {
    return { ok: true, value: buildWorkspaceSlotsSnapshot(document.extensionId, slot.id, hostBridge.entries) }
  }

  if (actionType === 'create') {
    hostBridge.openEditor(undefined, {
      defaultSlots: [slot.id],
      defaultProjectMemoryEnabled: true,
      onSaved: (savedId) => {
        enterStudioProject({
          extensionId: document.extensionId,
          slotId: slot.id,
          collectionId: savedId,
        })
      },
    })
    return { ok: true, value: buildWorkspaceSlotsSnapshot(document.extensionId, slot.id, hostBridge.entries) }
  }

  if (actionType === 'open-attach-picker') {
    hostBridge.openSlotAttach({
      slotId: slot.id,
      slotName: slot.name,
      onCreated: (savedId) => {
        enterStudioProject({
          extensionId: document.extensionId,
          slotId: slot.id,
          collectionId: savedId,
        })
      },
    })
    return { ok: true, value: buildWorkspaceSlotsSnapshot(document.extensionId, slot.id, hostBridge.entries) }
  }

  if (actionType === 'edit') {
    const entry = findOwnedEntry(rawAction.id)
    if (!entry) {
      return { ok: false, error: { code: 'not_found', message: 'Workspace is not mounted in this slot.' } }
    }
    hostBridge.openEditor(entry)
    return { ok: true, value: projectItemFromEntry(entry) }
  }

  if (actionType === 'detach') {
    const entry = findOwnedEntry(rawAction.id)
    if (!entry) {
      return { ok: false, error: { code: 'not_found', message: 'Workspace is not mounted in this slot.' } }
    }
    const studio = getStudioProjectState()
    if (studio.activeProject?.extensionId === document.extensionId && studio.activeProject?.collectionId === entry.id) {
      closeStudioProject()
    }
    await hostBridge.detachSlot(entry.id, slot.id)
    assertCurrent()
    return { ok: true, value: null }
  }

  if (actionType === 'enter') {
    const entry = findOwnedEntry(rawAction.id)
    if (!entry) {
      return { ok: false, error: { code: 'not_found', message: 'Workspace is not mounted in this slot.' } }
    }
    enterStudioProject({
      extensionId: document.extensionId,
      slotId: slot.id,
      collectionId: entry.id,
    })
    return { ok: true, value: projectItemFromEntry(entry) }
  }

  if (actionType === 'close') {
    const studio = getStudioProjectState()
    if (studio.activeProject?.extensionId === document.extensionId) {
      closeStudioProject()
    }
    return { ok: true, value: null }
  }

  if (actionType === 'reveal-in-system') {
    const entry = findOwnedEntry(rawAction.id)
    const primary = entry?.roots[0]
    if (!primary?.path) {
      return { ok: false, error: { code: 'not_found', message: 'Workspace root directory is unavailable.' } }
    }
    const result = await window.workbench?.openPathInSystem?.({
      folderPath: primary.path,
      relativePath: '.',
    })
    assertCurrent()
    if (result && !result.ok) {
      return { ok: false, error: { code: 'unavailable', message: result.message || '打开项目目录失败。' } }
    }
    return { ok: true, value: null }
  }

  if (actionType === 'toggle-panel') {
    const studio = getStudioProjectState()
    if (studio.activeProject?.extensionId === document.extensionId) {
      toggleStudioDock()
    }
    return { ok: true, value: buildWorkspaceSlotsSnapshot(document.extensionId, slot.id, hostBridge.entries) }
  }

  return { ok: false, error: { code: 'unavailable', message: 'Unsupported workspaceSlotsV1 action.' } }
}
