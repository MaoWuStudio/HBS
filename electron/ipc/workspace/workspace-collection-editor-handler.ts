// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron'
import { WORKSPACE_COLLECTION_CHANNELS } from '@shared/workspace/workspaceCollections'
import { CAPABILITY_CHANNELS } from '@shared/workspace/capabilityPolicy'
import { SKILL_PRESENTATION_CHANNELS } from '@shared/assets/skillCatalog'
import { WorkspaceCollectionEditor } from '../../services/workspace/registry/workspace-collection-editor'
import type { WorkspaceRegistryService } from '../../services/workspace/registry/workspace-registry-service'

export function registerWorkspaceCollectionEditorHandlers(host: {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown): unknown
  registry: Pick<WorkspaceRegistryService, 'selectDirectoryForRegistration' | 'loadWorkspaces'> & Partial<Pick<WorkspaceRegistryService, 'inspectDirectoryPathForRegistration'>>
  windowGetter: () => BrowserWindow | null
}) {
  const editor = new WorkspaceCollectionEditor(host.registry), watched = new WeakSet<WebContents>()
  const watch = (sender: WebContents) => {
    if (watched.has(sender)) return
    watched.add(sender)
    const close = () => editor.closeOwner(sender.id)
    sender.once('destroyed', close); sender.on('render-process-gone', close); sender.on('did-navigate', close)
  }
  host.handle(WORKSPACE_COLLECTION_CHANNELS.beginEdit, (event) => { watch(event.sender); return editor.begin(event.sender.id) })
  const capabilities = () => import('../../services/workspace/capability-catalog')
  host.handle(CAPABILITY_CHANNELS.read, async () => (await capabilities()).readCapabilitySettings())
  host.handle(CAPABILITY_CHANNELS.save, async (event, input: unknown) => {
    const saved = (await capabilities()).saveCapabilitySettings(input)
    event.sender.send(SKILL_PRESENTATION_CHANNELS.changed)
    return saved
  })
  host.handle(CAPABILITY_CHANNELS.catalog, async (_event, input: unknown) => (await capabilities()).readWorkspaceCapabilities(input))
  host.handle(WORKSPACE_COLLECTION_CHANNELS.selectPath, (event, input) => editor.selectPath(event.sender.id, input, host.windowGetter()))
  host.handle(WORKSPACE_COLLECTION_CHANNELS.registerDroppedPath, (event, input) => editor.registerDroppedPath(event.sender.id, input))
  host.handle(WORKSPACE_COLLECTION_CHANNELS.cancelEdit, (event, input) => editor.cancel(event.sender.id, input))
  host.handle(WORKSPACE_COLLECTION_CHANNELS.commitEdit, (event, input) => {
    const result = editor.commit(event.sender.id, input)
    event.sender.send(WORKSPACE_COLLECTION_CHANNELS.changed, result.snapshot)
    if (input && typeof input === 'object' && 'includeSkillIds' in input) event.sender.send(SKILL_PRESENTATION_CHANNELS.changed)
    return result
  })
}
