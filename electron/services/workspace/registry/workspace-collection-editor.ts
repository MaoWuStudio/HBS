// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BrowserWindow } from 'electron'
import type { RegisteredWorkspaceDirectory, WorkspaceCollectionEditResult, WorkspaceCollectionPathChoice } from '@shared/workspace/workspaceCollections'
import { loadConfig, updateConfig } from '../../config/config-store'
import { prepareWorkspaceCollectionUpdate, readWorkspaceCollections } from './workspace-collections'
import { capabilityIdentifier, readCapabilityRules, replaceCapabilityRules } from '@shared/workspace/capabilityPolicy'
import { updateCapabilityScopes } from '../capability-scopes'
import type { MainWorkspaceDirectorySelection, WorkspaceEntry, WorkspaceRegistryService } from './workspace-registry-service'
import { prepareProjectMemoryPreferences, readProjectMemoryEnabled } from '../project-memory-preferences'
import { resolveCurrentMainProvisionedSessionWorktreeBinding, resolveMainWorkspaceConfigurationId } from '../../tools/permissions/session-workspace-root-selection'

interface Editor { id: string; selections: Map<string, MainWorkspaceDirectorySelection> }
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('workspace_collection_edit_invalid')
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !keys.includes(key))) throw new Error('workspace_collection_edit_field_unknown')
  return record
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error('workspace_collection_edit_value_invalid')
  return value.trim()
}

/** A native selection belongs to one open editor. Only Save changes durable configuration. */
export class WorkspaceCollectionEditor {
  private readonly editors = new Map<number, Editor>()
  constructor(private readonly registry: Pick<WorkspaceRegistryService, 'selectDirectoryForRegistration' | 'loadWorkspaces'> & Partial<Pick<WorkspaceRegistryService, 'inspectDirectoryPathForRegistration'>>) {}
  begin(ownerId: number): { editId: string } {
    const editor: Editor = { id: randomUUID(), selections: new Map() }
    this.editors.set(ownerId, editor)
    return { editId: editor.id }
  }
  closeOwner(ownerId: number): void { this.editors.delete(ownerId) }
  cancel(ownerId: number, input: unknown): void {
    const request = object(input, ['editId']), editId = text(request.editId)
    if (this.editors.get(ownerId)?.id === editId) this.editors.delete(ownerId)
  }
  private editor(ownerId: number, editId: unknown): Editor {
    const current = this.editors.get(ownerId)
    if (!current || current.id !== text(editId)) throw new Error('workspace_collection_edit_unavailable')
    return current
  }
  async selectPath(ownerId: number, input: unknown, parentWindow: BrowserWindow | null): Promise<WorkspaceCollectionPathChoice | null> {
    const request = object(input, ['editId']), editor = this.editor(ownerId, request.editId)
    const selected = await this.registry.selectDirectoryForRegistration(parentWindow)
    return this.recordSelectedPath(ownerId, editor, selected)
  }
  async registerDroppedPath(ownerId: number, input: unknown): Promise<WorkspaceCollectionPathChoice | null> {
    const request = object(input, ['editId', 'path']), editor = this.editor(ownerId, request.editId)
    if (!this.registry.inspectDirectoryPathForRegistration) return null
    const selected = await this.registry.inspectDirectoryPathForRegistration(text(request.path))
    return this.recordSelectedPath(ownerId, editor, selected)
  }
  private recordSelectedPath(
    ownerId: number,
    editor: Editor,
    selected: MainWorkspaceDirectorySelection | null,
  ): WorkspaceCollectionPathChoice | null {
    if (!selected || this.editors.get(ownerId) !== editor) return null
    const selectionId = randomUUID()
    editor.selections.set(selectionId, selected)
    const choice = { selectionId, path: selected.directory.path, name: selected.directory.repoName || path.basename(selected.directory.path) }
    try { return { ...choice, projectMemoryEnabled: readProjectMemoryEnabled(selected.directory.path, loadConfig().projectMemoryPreferences) } }
    catch (error) { return { ...choice, projectMemoryError: error instanceof Error ? error.message : String(error) } }
  }
  commit(ownerId: number, input: unknown): WorkspaceCollectionEditResult {
    const request = object(input, ['editId', 'id', 'name', 'roots', 'pinned', 'slots', 'worktreeMemory', 'capabilityRules', 'includeSkillIds']), editor = this.editor(ownerId, request.editId)
    if (!Array.isArray(request.roots)) throw new Error('workspace_collection_roots_invalid')
    const current = loadConfig(), workspaces = [...this.registry.loadWorkspaces()]
    const additions: WorkspaceEntry[] = [], projections = new Map<string, Partial<RegisteredWorkspaceDirectory>>()
    const selections = new Set<MainWorkspaceDirectorySelection>(), workspaceIds: string[] = []
    const memoryChanges: { root: string; enabled: boolean }[] = []
    for (const root of request.roots) {
      const choice = object(root, ['workspaceId', 'selectionId', 'projectMemoryEnabled'])
      if ((choice.workspaceId === undefined) === (choice.selectionId === undefined)) throw new Error('workspace_collection_root_choice_invalid')
      if (choice.projectMemoryEnabled !== undefined && typeof choice.projectMemoryEnabled !== 'boolean') throw new Error('project_memory_enabled_invalid')
      let workspaceId: string
      if (choice.workspaceId !== undefined) workspaceId = text(choice.workspaceId)
      else {
        const selected = editor.selections.get(text(choice.selectionId))
        if (!selected) throw new Error('workspace_collection_path_selection_unavailable')
        const workspace = selected.resolveRegistration(workspaces, { preserveExisting: true })
        if (!workspaces.some((entry) => entry.id === workspace.id)) { workspaces.push(workspace); additions.push(workspace) }
        const status = selected.directory
        projections.set(workspace.id, { isGitRepo: status.isGitRepo, hasChanges: status.hasChanges, changedFiles: status.changedFiles, stagedFiles: status.stagedFiles, ahead: status.ahead, behind: status.behind, workspaceAvailability: 'available', workspaceUnavailableReason: undefined, gitStatusError: status.gitStatusError })
        workspaceId = workspace.id; selections.add(selected)
      }
      if (!workspaceIds.includes(workspaceId)) workspaceIds.push(workspaceId)
      if (typeof choice.projectMemoryEnabled === 'boolean') {
        const workspace = workspaces.find(value => value.id === workspaceId)
        if (!workspace || workspace.sessionId) throw new Error('workspace_collection_root_not_registered')
        memoryChanges.push({ root: workspace.path, enabled: choice.projectMemoryEnabled })
      }
    }
    const snapshot = prepareWorkspaceCollectionUpdate({
      ...(request.id !== undefined ? { id: request.id } : {}), name: request.name, workspaceIds,
      ...(request.pinned !== undefined ? { pinned: request.pinned } : {}),
      ...(request.slots !== undefined ? { slots: request.slots } : {}),
    }, workspaces, readWorkspaceCollections(current.workspaceCollections))
    const scopePatch: Pick<typeof current, 'capabilityScopes'> = {}
    if (request.includeSkillIds !== undefined) {
      if (!Array.isArray(request.includeSkillIds) || !request.includeSkillIds.every(capabilityIdentifier)) throw new Error('capability_scope_invalid')
      const id = snapshot.collections.at(-1)!.id
      scopePatch.capabilityScopes = updateCapabilityScopes(current.capabilityScopes, 'skill', request.includeSkillIds, [id], new Set([id]), true)
    }
    if (request.capabilityRules !== undefined) {
      const rules = readCapabilityRules(request.capabilityRules, true)
      // The registry appends the new/edited collection. Do not let display-only edits
      // or a local exception replace a global rule.
      const target = snapshot.collections.at(-1)!
      Object.assign(target, { capabilityRules: replaceCapabilityRules(target.capabilityRules, rules, () => true) })
    }
    if (request.worktreeMemory !== undefined) {
      if (!Array.isArray(request.worktreeMemory)) throw new Error('project_memory_request_invalid')
      for (const value of request.worktreeMemory) {
        const row = object(value, ['workspaceId', 'sessionId', 'enabled'])
        const workspaceId = text(row.workspaceId), sessionId = text(row.sessionId)
        const binding = resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId)
        if (!workspaceIds.includes(workspaceId) || !binding || resolveMainWorkspaceConfigurationId(binding) !== workspaceId) throw new Error('project_memory_worktree_selector_not_bound')
        if (typeof row.enabled !== 'boolean') throw new Error('project_memory_enabled_invalid')
        memoryChanges.push({ root: binding.canonicalPath, enabled: row.enabled })
      }
    }
    const projectMemoryPreferences = memoryChanges.length ? prepareProjectMemoryPreferences(current.projectMemoryPreferences, memoryChanges) : undefined
    for (const selected of selections) selected.assertCurrent()
    // Registration, collection and memory preferences share one atomic config write.
    updateConfig({ ...scopePatch, ...(additions.length ? { workspaces: [...(current.workspaces ?? []), ...additions] } : {}), workspaceCollections: snapshot, ...(projectMemoryPreferences ? { projectMemoryPreferences } : {}) })
    this.editors.delete(ownerId)
    return { snapshot, workspaces: workspaces.map((workspace) => ({ ...workspace, ...projections.get(workspace.id) })) }
  }
}
