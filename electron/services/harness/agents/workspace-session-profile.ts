// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import {
  EXTENSION_ASSISTANT_APP_METADATA_KEY,
  readSessionExtensionAssistantApp,
  type ExtensionAssistantAppSelection,
} from '@shared/extensions/extensionAssistantApp'
import { BUILTIN_CHAT_WORKSPACE_SLOT_ID, effectiveWorkspaceSlots, parseWorkspaceCollection, readWorkspaceSlotSelection, workspaceHasSlot,
  type WorkspaceCollection, type WorkspaceSlotSelection } from '@shared/workspace/workspaceCollections'
import type { AppConfig } from '../../config/config-store'
import { getExtensionManager } from '../../extensions/extension-manager-instance'
import { managedResources, pluginSurfaces, readAgentInstallations } from '../../workspace/agent-surfaces'
import { readCapabilityRules, readCapabilityScopes, readSurfaceScopes, resolveCapabilityPolicy } from '@shared/workspace/capabilityPolicy'

function collectionEntries(raw: unknown, report: (message: string) => void): WorkspaceCollection[] {
  if (!raw || typeof raw !== 'object' || !('schemaVersion' in raw) || raw.schemaVersion !== 1 || !('collections' in raw) || !Array.isArray(raw.collections)) return []
  return raw.collections.flatMap((item, index) => {
    try { return [parseWorkspaceCollection(item)] }
    catch (error) { report(`workspaceCollections.collections[${index}]: ${String(error)}`); return [] }
  })
}

/** A stored selector identifies a channel. The current registered collection and installation own its defaults. */
type SceneSettings = Pick<AppConfig, 'appearance' | 'workspaces' | 'workspaceCollections'>

/** Match the sidebar's standalone roots, including before the first collection edit. */
export function capabilityCollections(config: Pick<SceneSettings, 'workspaceCollections' | 'workspaces'>): WorkspaceCollection[] {
  const saved = collectionEntries(config.workspaceCollections, () => {})
  const assigned = new Set(saved.flatMap(entry => [entry.id, ...entry.workspaceIds]))
  const roots = Array.isArray(config.workspaces) ? config.workspaces : []
  return saved.concat(roots.flatMap(root => root && root.kind !== 'worktree' && !root.sessionId &&
    typeof root.id === 'string' && typeof root.name === 'string' && !assigned.has(root.id)
    ? [{ id: root.id, name: root.name, workspaceIds: [root.id] }] : []))
}

/** Select by collection identity first. A directory shared by multiple collections
 * cannot decide which local policy belongs to an older session. */
export function resolveSessionCapabilityPolicy(config: SceneSettings & Pick<AppConfig, 'capabilityRules' | 'capabilityScopes' | 'capabilitySurfaceScopes'>,
  metadata: Record<string, unknown>, workspacePath: string | null, surface: string, globalOnly: boolean | { collectionId?: string } = false) {
  const global = readCapabilityRules(config.capabilityRules)
  const requested = typeof globalOnly === 'object' ? globalOnly.collectionId : metadata.preferredWorkspaceCollectionId
  const collections = capabilityCollections(config)
  const matching = collections.filter(c => c.id === requested)
  if (!globalOnly && typeof requested !== 'string' && workspacePath) {
    const ids = new Set((config.workspaces ?? []).filter(w => w && typeof w.path === 'string' && path.relative(w.path, workspacePath) === '')
      .flatMap(w => [w.id, w.baseWorkspaceId]))
    matching.push(...collections.filter(c => c.workspaceIds.some(id => ids.has(id))))
  }
  const collection = matching.length === 1 ? matching[0] : undefined
  // Deny before projection, including direct reads and future work surfaces.
  for (const { kind, id, collectionIds } of readCapabilityScopes(config.capabilityScopes)) {
    if (!collection || !collectionIds.includes(collection.id)) global.push({ kind, id, surface, enabled: false })
  }
  for (const { kind, id, surfaceIds } of readSurfaceScopes(config.capabilitySurfaceScopes)) {
    if (!surfaceIds.includes(surface)) global.push({ kind, id, surface, enabled: false })
  }
  const installs = readAgentInstallations()
  for (const { kind, id, availability, extensionId } of managedResources(installs)) {
    if (availability !== 'plugin') continue
    const owner = installs.find(i => i.id === extensionId)
    if (!owner || !pluginSurfaces(owner).includes(surface)) global.push({ kind, id, surface, enabled: false })
  }
  const local = globalOnly ? [] : readCapabilityRules(collection?.capabilityRules)
  return resolveCapabilityPolicy(global, local, surface)
}
export function resolveWorkspaceScene(config: SceneSettings, metadata: Record<string, unknown>, workspacePath: string | null,
  draft: WorkspaceSlotSelection | undefined, report: (message: string) => void,
  draftAssistantApp?: ExtensionAssistantAppSelection) {
  try { return readWorkspaceScene(config, metadata, workspacePath, draft, report, draftAssistantApp) }
  catch (error) { report(String(error)); return undefined }
}

function readWorkspaceScene(config: SceneSettings, metadata: Record<string, unknown>, workspacePath: string | null,
  draft: WorkspaceSlotSelection | undefined, report: (message: string) => void,
  draftAssistantApp?: ExtensionAssistantAppSelection) {
  if (config.appearance?.customizationSafeMode) return undefined
  const assistantApp = draftAssistantApp ?? readSessionExtensionAssistantApp(metadata)
  if (metadata[EXTENSION_ASSISTANT_APP_METADATA_KEY] !== undefined && !assistantApp) return undefined
  if (assistantApp) {
    return getExtensionManager().resolveAssistantAppSessionProfile(assistantApp)
  }
  let selection = draft ?? readWorkspaceSlotSelection(metadata.workspaceSlot)
  if (metadata.workspaceSlot !== undefined && !selection) return undefined
  const collectionId = metadata.preferredWorkspaceCollectionId
  if (!selection && typeof collectionId !== 'string') return undefined
  if (workspacePath) {
    const roots = (Array.isArray(config.workspaces) ? config.workspaces : []).filter(root => root && typeof root.path === 'string' && path.relative(root.path, workspacePath) === '')
    const ids = new Set(roots.flatMap(root => [root.id, root.baseWorkspaceId]))
    const matches = collectionEntries(config.workspaceCollections, report).filter(collection =>
      (typeof collectionId !== 'string' || collection.id === collectionId) && collection.workspaceIds.some(id => ids.has(id)))
    if (selection) {
      const { slotId } = selection
      if (!matches.some(collection => workspaceHasSlot(collection, slotId))) return undefined
    } else if (matches.length === 1) {
      // Older project sessions only stored the collection. A multi-channel collection is ambiguous.
      const slots = effectiveWorkspaceSlots(matches[0])
      if (slots.length === 1 && slots[0] !== BUILTIN_CHAT_WORKSPACE_SLOT_ID) {
        const owners = getExtensionManager().readWorkbenchInstallations().filter(item => item.installed && item.enabled
          && item.manifest.contributes.workspaceSlots?.some(slot => slot.id === slots[0]))
        if (owners.length === 1) selection = { extensionId: owners[0]!.id, slotId: slots[0]! }
      }
    }
  } else if (!draft) return undefined
  return selection && getExtensionManager().resolveWorkspaceSessionProfile(selection)
}
