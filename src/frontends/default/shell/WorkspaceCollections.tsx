// SPDX-License-Identifier: MPL-2.0
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import { hasDroppedFiles, useGlobalDragReset } from '@/lib/useGlobalDragReset'
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type DragEvent, type PropsWithChildren } from 'react'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { createPortal } from 'react-dom'
import { useInRouterContext, useNavigate } from 'react-router-dom'
import {
  BUILTIN_CHAT_WORKSPACE_SLOT_ID,
  effectiveWorkspaceSlots,
  workspaceSlotsOf,
  type WorkspaceCollection,
  type WorkspaceCollectionRootChoice,
  type WorkspaceCollectionsSnapshot,
  type WorkspaceSlot,
} from '@shared/workspace/workspaceCollections'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { workspaceContextTargetKey, type WorkspaceContextSummarySnapshot } from '@shared/workspace/workspaceContextSummary'
import { useWorkbenchStore, type Workspace } from '@/store'
import { setConfigurationScope } from '@/features/configuration/configurationScope'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { WorkspaceEditorTemplate, type WorkspaceEditorTab } from '@/frontends/default/templates/WorkspaceEditorTemplate'
import { usePrototypeUi } from '@/frontends/default/shell/PrototypeUi'
import { useI18n } from '@/i18n/I18nProvider'
import { normalizePathKey } from '@/features/workspace/workspaceDisplayNames'
import { removeWorkspaceAcrossSurfaces } from '@/features/workspace/workspaceSurfaceSync'
import type { ProjectMemoryStatus } from '@shared/workspace/projectMemory'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { WorkspaceMemorySettings, type WorkspaceMemoryTarget } from './WorkspaceMemorySettings'
import { WorkspacePredictionEntry } from '../settings/ScopedPredictionSettings'
import { ProjectMemoryDocument } from './ProjectMemoryDocument'
import { WorkspaceGitTrustSettings } from './WorkspaceGitTrustSettings'
import { WorkspaceEditorSidebar, type WorkspaceEditorSidebarItem } from './WorkspaceEditorSidebar'
import { WorkspaceSlotsSettings } from './WorkspaceSlotsSettings'
import { WorkspaceSlotAttachDialog } from './WorkspaceSlotAttachDialog'
import { resolveEffectiveFolderMemoryTokens, WorkspaceContextSummarySection } from './WorkspaceContextSummarySection'
import { readCapabilityRules, type CapabilityKind, type CapabilityRule } from '@shared/workspace/capabilityPolicy'
import { useWorkspaceCapabilityCatalog, WorkspaceCapabilityPanel, WorkspaceOpeningSkills } from './WorkspaceCapabilities'

export interface ResolvedWorkspaceCollection extends WorkspaceCollection {
  roots: Workspace[]
  explicit: boolean
}

export interface WorkspaceEditorOpenOptions {
  memorySessionId?: string
  defaultSlots?: readonly string[]
  defaultProjectMemoryEnabled?: boolean
  onSaved?: (savedId: string) => void
}

export interface WorkspaceSlotAttachOptions {
  slotId: string
  slotName: string
  onAttached?: (collectionId: string) => void
  onCreated?: (collectionId: string) => void
}

interface Collections {
  entries: ResolvedWorkspaceCollection[]
  availableSlots: readonly WorkspaceSlot[]
  open: (collection?: ResolvedWorkspaceCollection | string, options?: WorkspaceEditorOpenOptions) => void
  openSlotAttach: (options: WorkspaceSlotAttachOptions) => void
  setEntrySlots: (id: string, slots: readonly string[]) => Promise<void>
  detachSlot: (id: string, slotId: string) => Promise<void>
  openMemory: (source: ChatAttachmentSource) => Promise<void>
  togglePin: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
}
const Context = (import.meta.hot?.data.context as ReturnType<typeof createContext<Collections | null>> | undefined)
  ?? createContext<Collections | null>(null)
if (import.meta.hot) import.meta.hot.data.context = Context
const EMPTY_COLLECTION_SESSIONS: ReturnType<typeof useWorkbenchStore.getState>['sessions'] = []
type EditorRoot = { key: string; path?: string; choice: WorkspaceCollectionRootChoice; memoryError?: string }
type EditorDraft = {
  editId: string
  id?: string
  name: string
  roots: EditorRoot[]
  slots: string[]
  defaultSlots: string[]
  defaultProjectMemoryEnabled?: boolean
  onSaved?: (savedId: string) => void
  memoryChanges: Record<string, boolean>
  memoryTargetKey?: string
  initialRules: CapabilityRule[]
  capabilityRules: CapabilityRule[]
  includeSkillIds: string[]
}
type Destination = { action: 'close' } | { action: 'new' } | { action: 'select'; id: string }

function WorkspaceDraftDecision({ name, canSave, decide }: {
  name: string
  canSave: boolean
  decide: (choice: 'save' | 'discard' | 'stay') => void
}) {
  const uiText = useAgentToolsText()
  const title = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const stay = useRef<HTMLButtonElement>(null)
  useNativeDialog(dialog, { onDismiss: () => decide('stay'), initialFocus: stay })
  return <dialog ref={dialog} className="hbs-workspaceeditor-choice" aria-labelledby={title}>
    <strong id={title}>{uiText('保留对「{{name}}」的修改？', { name: name.trim() || uiText('未命名工作区') })}</strong>
    <div className="hbs-workspaceeditor-footer">
      <button ref={stay} type="button" className="hbs-workspaceeditor-btn hbs-workspaceeditor-btn-cancel hbs-workspaceeditor-4" onClick={() => decide('stay')}>{uiText('继续编辑')}</button>
      <button type="button" className="hbs-workspaceeditor-btn hbs-workspaceeditor-btn-cancel hbs-workspaceeditor-4 discard" onClick={() => decide('discard')}>{uiText('放弃修改')}</button>
      <button type="button" className="hbs-workspaceeditor-btn hbs-workspaceeditor-btn-save hbs-workspaceeditor-5" disabled={!canSave} onClick={() => decide('save')}>{uiText('保存')}</button>
    </div>
  </dialog>
}

function startTabs(active: WorkspaceEditorTab = 'general', surface = 'chat') {
  return { active, visited: new Set<WorkspaceEditorTab>([active]), surface, workspaceId: undefined as string | undefined }
}

function sameRules(a: CapabilityRule[], b: CapabilityRule[]) {
  if (a === b) return true
  if (a.length !== b.length) return false
  const key = ({ kind, id, surface, enabled, timing }: CapabilityRule) => JSON.stringify([kind, id, surface, enabled, timing])
  return sameStringSet(a.map(key), b.map(key))
}

export function useWorkspaceCollections() {
  const value = useContext(Context)
  if (!value) throw new Error('WorkspaceCollectionsProvider is required')
  return value
}

export function useWorkspaceCollectionsOptional() {
  return useContext(Context)
}

function RouterSafeNavigateTrigger({ onReady }: { onReady: (navigate: (to: string) => void) => void }) {
  const navigate = useNavigate()
  useEffect(() => { onReady(to => navigate(to)) }, [navigate, onReady])
  return null
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const rightSet = new Set(right)
  return left.every((item) => rightSet.has(item))
}

const buildEditorDraft = (
  editId: string,
  selected?: ResolvedWorkspaceCollection,
  options?: WorkspaceEditorOpenOptions,
): EditorDraft => {
  const defaultSlots = options?.defaultSlots
    ? [...new Set(options.defaultSlots.map((id) => id.trim()).filter(Boolean))]
    : [BUILTIN_CHAT_WORKSPACE_SLOT_ID]
  const initialRules = readCapabilityRules(selected?.capabilityRules)
  return {
    editId,
    initialRules, capabilityRules: initialRules, includeSkillIds: [],
    ...(selected ? { id: selected.id } : {}),
    name: selected?.name ?? '',
    roots: selected?.workspaceIds.map((id) => ({
      key: `registered:${id}`,
      choice: { workspaceId: id },
      path: selected.roots.find((root) => root.id === id)?.path,
    })) ?? [],
    slots: selected ? effectiveWorkspaceSlots(selected) : [...defaultSlots],
    defaultSlots,
    ...(options?.defaultProjectMemoryEnabled ? { defaultProjectMemoryEnabled: true } : {}),
    ...(options?.onSaved ? { onSaved: options.onSaved } : {}),
    memoryChanges: {},
    ...(options?.memorySessionId ? { memoryTargetKey: `worktree:${options.memorySessionId}` } : {}),
  }
}

const WorkspaceSkillEditor = lazy(() => import('./WorkspaceSkillEditor'))

export function WorkspaceCollectionsProvider({ children }: PropsWithChildren) {
  const uiText = useAgentToolsText()
  const { t } = useI18n()
  const ui = usePrototypeUi()
  const inRouter = useInRouterContext()
  const routerNavigate = useRef<((to: string) => void) | null>(null)
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const sessionWorktrees = useWorkbenchStore(state => state.sessionWorktrees)
  const { extensions } = useInstalledExtensions()
  const availableSlots = useMemo(() => workspaceSlotsOf(extensions), [extensions])
  const [snapshot, setSnapshot] = useState<WorkspaceCollectionsSnapshot>({ schemaVersion: 1, collections: [] })
  const [draft, setDraft] = useState<EditorDraft | null>(null)
  const [tabs, setTabs] = useState(() => startTabs())
  const [decision, setDecision] = useState<{ original: EditorDraft; destination: Destination } | null>(null)
  const [attachDialog, setAttachDialog] = useState<WorkspaceSlotAttachOptions | null>(null)
  const [contextSummary, setContextSummary] = useState<WorkspaceContextSummarySnapshot | null>(null)
  const sessions = useWorkbenchStore(state => draft?.roots.length ? state.sessions : EMPTY_COLLECTION_SESSIONS)
  const [busy, setBusy] = useState(false)
  const [dropActive, setDropActive] = useState(false)
  const clearDropActive = useCallback(() => setDropActive(false), [])
  useGlobalDragReset(dropActive, clearDropActive)
  useEffect(() => {
    if (!draft || busy) setDropActive(false)
  }, [busy, draft])
  const [memoryDocument, setMemoryDocument] = useState<ProjectMemoryStatus | null>(null)
  const [skillEditor, setSkillEditor] = useState<{ collectionId: string; path: string | null; file?: File }>()
  const memoryOpenRevision = useRef(0)
  const pending = useRef(false)
  const mounted = useRef(true)
  const snapshotRevision = useRef(0)
  const applySnapshot = useCallback((value: WorkspaceCollectionsSnapshot) => { snapshotRevision.current += 1; setSnapshot(value) }, [])
  const currentDraft = useRef(draft)
  currentDraft.current = draft
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const value = currentDraft.current
      if (value) void window.workbench.cancelWorkspaceCollectionEdit({ editId: value.editId }).catch((error) => console.warn('[Workspace collections] Editor cleanup failed:', error))
    }
  }, [])
  useNativeSurfaceOverlay(Boolean(draft || memoryDocument || attachDialog))
  useEffect(() => {
    let active = true
    const revision = snapshotRevision.current
    void window.workbench.readWorkspaceCollections().then((value) => { if (active && snapshotRevision.current === revision) applySnapshot(value) }).catch((error) => { if (active && snapshotRevision.current === revision) ui.notify(String(error), 'error') })
    const stop = window.workbench.onWorkspaceCollectionsChanged((value) => { if (active) applySnapshot(value) })
    return () => { active = false; stop() }
  }, [applySnapshot, ui])
  const entries = useMemo<ResolvedWorkspaceCollection[]>(() => {
    const configured = snapshot.collections.map((entry) => ({ ...entry, explicit: true, roots: entry.workspaceIds.flatMap((id) => workspaces.filter((workspace) => workspace.id === id)) }))
    const assigned = new Set(configured.flatMap((entry) => entry.workspaceIds))
    return [...configured, ...workspaces.filter((workspace) => workspace.kind !== 'worktree' && !assigned.has(workspace.id)).map((workspace) => ({ id: workspace.id, name: workspace.name, workspaceIds: [workspace.id], roots: [workspace], explicit: false }))].sort((a, b) => Number(Boolean('pinned' in b && b.pinned)) - Number(Boolean('pinned' in a && a.pinned)))
  }, [snapshot, workspaces])
  const run = useCallback(async (operation: () => Promise<void>) => {
    if (pending.current) return
    pending.current = true; setBusy(true)
    try { await operation() } catch (error) { if (mounted.current) ui.notify(error instanceof Error ? error.message : String(error), 'error') }
    finally { pending.current = false; if (mounted.current) setBusy(false) }
  }, [ui])
  const open = useCallback((entry?: ResolvedWorkspaceCollection | string, options?: WorkspaceEditorOpenOptions) => {
    memoryOpenRevision.current += 1
    setAttachDialog(null)
    const selected = typeof entry === 'string' ? entries.find((candidate) => candidate.id === entry || candidate.workspaceIds.includes(entry)) : entry
    void run(async () => {
      const { editId } = await window.workbench.beginWorkspaceCollectionEdit()
      if (!mounted.current) { await window.workbench.cancelWorkspaceCollectionEdit({ editId }); return }
      const value = buildEditorDraft(editId, selected, options)
      currentDraft.current = value; setContextSummary(null); setTabs(startTabs()); setDraft(value)
    })
  }, [entries, run])
  const openSlotAttach = useCallback((options: WorkspaceSlotAttachOptions) => {
    setAttachDialog(options)
  }, [])
  const cancel = useCallback(() => {
    if (pending.current) return
    const value = currentDraft.current
    currentDraft.current = null; setDraft(null)
    if (value) void window.workbench.cancelWorkspaceCollectionEdit({ editId: value.editId }).catch((error) => console.warn('[Workspace collections] Editor cleanup failed:', error))
  }, [])
  const add = () => run(async () => {
    const original = currentDraft.current
    if (!original) return
    const root = await window.workbench.selectWorkspaceCollectionPath({ editId: original.editId })
    if (!root || !mounted.current || currentDraft.current?.editId !== original.editId) return
    const resolvedMemoryEnabled = root.projectMemoryEnabled !== undefined
      ? root.projectMemoryEnabled
      : original.defaultProjectMemoryEnabled
        ? true
        : undefined
    setDraft((value) => value && !value.roots.some((entry) => entry.path === root.path) ? { ...value, name: value.name || root.name, roots: [...value.roots, { key: `selection:${root.selectionId}`, path: root.path, memoryError: root.projectMemoryError, choice: { selectionId: root.selectionId, ...(resolvedMemoryEnabled !== undefined ? { projectMemoryEnabled: resolvedMemoryEnabled } : {}) } }] } : value)
  })
  const addDroppedFiles = (files: readonly File[]) => run(async () => {
    const original = currentDraft.current
    if (!original || !window.workbench.registerDroppedWorkspaceCollectionPath) return
    let added = 0
    for (const file of files) {
      const root = await window.workbench.registerDroppedWorkspaceCollectionPath({ editId: original.editId, file })
      if (!root || !mounted.current || currentDraft.current?.editId !== original.editId) continue
      added += 1
      const resolvedMemoryEnabled = root.projectMemoryEnabled !== undefined
        ? root.projectMemoryEnabled
        : original.defaultProjectMemoryEnabled
          ? true
          : undefined
      setDraft((value) => value && !value.roots.some((entry) => entry.path === root.path)
        ? {
            ...value,
            name: value.name || root.name,
            roots: [
              ...value.roots,
              {
                key: `selection:${root.selectionId}`,
                path: root.path,
                memoryError: root.projectMemoryError,
                choice: {
                  selectionId: root.selectionId,
                  ...(resolvedMemoryEnabled !== undefined ? { projectMemoryEnabled: resolvedMemoryEnabled } : {}),
                },
              },
            ],
          }
        : value)
    }
    if (added === 0 && mounted.current) {
      ui.notify(uiText('请拖入本地文件夹以添加工作区路径。'), 'error')
    }
  })
  const draftRoots = draft?.roots
  const memoryTargets = useMemo<WorkspaceMemoryTarget[]>(() => {
    if (!draftRoots?.length) return []
    return draftRoots.flatMap(root => {
      const workspaceId = 'workspaceId' in root.choice ? root.choice.workspaceId : undefined
      const workspace = workspaces.find(value => value.id === workspaceId)
      return [
        { key: root.key, label: workspace ? t('projectMemory.mainRoot', { name: workspace.name }) : root.path?.split(/[\\/]/u).at(-1) ?? t('projectMemory.directory'), path: root.path, selector: workspace ? { workspaceId: workspace.id } : undefined, initialEnabled: 'selectionId' in root.choice ? root.choice.projectMemoryEnabled : undefined, initialError: root.memoryError },
        ...Object.entries(sessionWorktrees).filter(([, tree]) => workspace && tree.kind === 'worktree' && (tree.baseWorkspaceId === workspace.id || tree.id === workspace.id || normalizePathKey(tree.basePath ?? '') === normalizePathKey(workspace.path)))
          .map(([sessionId, tree]) => ({ key: `worktree:${sessionId}`, label: t('projectMemory.worktree', { name: sessions.find(session => session.id === sessionId)?.title ?? tree.name }), path: tree.path, selector: { workspaceId: workspace!.id, sessionId } })),
      ]
    })
  }, [draftRoots, sessionWorktrees, sessions, t, workspaces])
  const catalogRoots = memoryTargets.flatMap(target => target.selector && !target.selector.sessionId
    ? [{ id: target.selector.workspaceId, name: target.label }] : [])
  const workspaceId = catalogRoots.find(root => root.id === tabs.workspaceId)?.id ?? catalogRoots[0]?.id
  const catalog = useWorkspaceCapabilityCatalog({
    editId: draft?.editId, collectionId: draft?.id, workspaceId, surface: tabs.surface,
  }, tabs.active === 'general' ? undefined : tabs.active === 'context' ? 'skill' : tabs.active)
  const rulesChanged = Boolean(draft && !sameRules(draft.initialRules, draft.capabilityRules))
  const save = (destination?: Destination) => run(async () => {
    const original = currentDraft.current
    if (!original) return
    if (!original.name.trim()) throw new Error(uiText("请填写工作区名称。"))
    const worktreeMemory = memoryTargets.flatMap(target => target.selector?.sessionId && original.memoryChanges[target.key] !== undefined
      ? [{ workspaceId: target.selector.workspaceId, sessionId: target.selector.sessionId, enabled: original.memoryChanges[target.key] }] : [])
    const value = await window.workbench.commitWorkspaceCollectionEdit({ editId: original.editId, ...(original.id ? { id: original.id } : {}), name: original.name,
      roots: original.roots.map(root => ({ ...root.choice, ...(original.memoryChanges[root.key] !== undefined ? { projectMemoryEnabled: original.memoryChanges[root.key] } : {}) })),
      slots: original.slots,
      ...(rulesChanged ? { capabilityRules: original.capabilityRules } : {}),
      ...(original.includeSkillIds.length ? { includeSkillIds: original.includeSkillIds } : {}),
      ...(worktreeMemory.length ? { worktreeMemory } : {}),
    })
    const state = useWorkbenchStore.getState()
    state.setWorkspaces(value.workspaces.map((workspace) => ({ ...state.workspaces.find((existing) => existing.id === workspace.id && existing.path === workspace.path), ...workspace })))
    if (!mounted.current) return
    applySnapshot(value.snapshot)
    const savedId = original.id ?? value.snapshot.collections.at(-1)?.id
    if (currentDraft.current?.editId !== original.editId) return
    currentDraft.current = null; setDraft(null)
    if (savedId && original.onSaved) {
      original.onSaved(savedId)
    }
    if (destination && destination.action !== 'close') {
      const selected = destination.action === 'select' ? entries.find(entry => entry.id === destination.id) : undefined
      if (destination.action === 'select' && !selected) return
      await beginNextDraft(selected)
    }
  })
  const setEntrySlots = useCallback(async (id: string, slots: readonly string[]) => {
    const entry = entries.find((candidate) => candidate.id === id || candidate.workspaceIds.includes(id))
    if (!entry) return
    const nextSlots = [...new Set(slots.map((slot) => slot.trim()).filter(Boolean))]
    const nextSnapshot = await window.workbench.saveWorkspaceCollection({
      id: entry.id,
      name: entry.name,
      workspaceIds: entry.workspaceIds,
      ...(entry.pinned !== undefined ? { pinned: entry.pinned } : {}),
      slots: nextSlots,
    })
    applySnapshot(nextSnapshot)
  }, [applySnapshot, entries])
  const detachSlot = useCallback(async (id: string, slotId: string) => {
    const entry = entries.find((candidate) => candidate.id === id || candidate.workspaceIds.includes(id))
    if (!entry) return
    const nextSlots = effectiveWorkspaceSlots(entry).filter((item) => item !== slotId)
    await setEntrySlots(entry.id, nextSlots)
  }, [entries, setEntrySlots])
  const togglePin = useCallback(async (id: string) => {
    const entry = entries.find((candidate) => candidate.id === id)
    if (!entry) return
    applySnapshot(await window.workbench.saveWorkspaceCollection({ id: entry.id, name: entry.name, workspaceIds: entry.workspaceIds, pinned: !entry.pinned, ...(entry.slots !== undefined ? { slots: entry.slots } : {}) }))
  }, [applySnapshot, entries])
  const remove = useCallback(async (id: string) => {
    const entry = entries.find((candidate) => candidate.id === id)
    if (!entry) return
    if (window.workbench.deleteWorkspaceCollection) {
      const deleted = await window.workbench.deleteWorkspaceCollection({ id: entry.id })
      const state = useWorkbenchStore.getState()
      const nextWorkspaces: Workspace[] = deleted.workspaces.map((workspace) => ({
        ...state.workspaces.find((existing) => existing.id === workspace.id && existing.path === workspace.path),
        ...workspace,
      }))
      const currentRemoved = Boolean(
        state.currentWorkspace
        && !nextWorkspaces.some((workspace) => workspace.id === state.currentWorkspace?.id),
      )
      if (currentRemoved) {
        let nextCurrent: Workspace | null = null
        for (const candidate of nextWorkspaces) {
          try {
            const activated = await window.workbench.activateWorkspace?.(candidate.id)
            if (activated && activated.id === candidate.id) {
              nextCurrent = { ...candidate, ...activated, id: candidate.id }
              break
            }
          } catch {
            // Try next candidate workspace.
          }
        }
        if (!nextCurrent) {
          await window.workbench.activateWorkspace?.(null).catch(() => null)
        }
        state.setWorkspaces(nextWorkspaces)
        state.setCurrentWorkspace(nextCurrent, { persistSessionPreference: false })
      } else {
        state.setWorkspaces(nextWorkspaces)
      }
      if (state.preferredWorkspaceCollectionId === entry.id) {
        state.setPreferredWorkspaceCollectionId(null)
      }
      if (
        state.filesWorksurface.workspacePath
        && entry.roots.some((root) => normalizePathKey(root.path) === normalizePathKey(state.filesWorksurface.workspacePath ?? ''))
      ) {
        useWorkbenchStore.setState({ filesWorksurface: { selectedPath: null } })
      }
      applySnapshot(deleted.snapshot)
    } else {
      for (const workspaceId of entry.workspaceIds) {
        await removeWorkspaceAcrossSurfaces(workspaceId, { persistSessionPreference: false })
      }
    }
    const { updateSidebarOrganization } = await import('./sidebarOrganization')
    try {
      const projectKey = `project:${entry.id}`
      updateSidebarOrganization((current) => ({
        ...current,
        collapsed: current.collapsed.filter((key) => key !== projectKey),
        placements: Object.fromEntries(
          Object.entries(current.placements).filter(([itemKey, dest]) => itemKey !== projectKey && dest !== projectKey),
        ),
        order: Object.fromEntries(
          Object.entries(current.order)
            .filter(([containerKey]) => containerKey !== projectKey)
            .map(([containerKey, list]) => [containerKey, list.filter((itemKey) => itemKey !== projectKey)]),
        ),
        ...(current.hiddenProjects ? { hiddenProjects: current.hiddenProjects.filter((hiddenId) => hiddenId !== entry.id) } : {}),
      }))
    } catch {
      // Unreadable saved sidebar organization is intentionally left untouched.
    }
  }, [applySnapshot, entries])
  const openMemory = useCallback(async (source: ChatAttachmentSource) => {
    const request = ++memoryOpenRevision.current
    const targetPath = normalizePathKey(source.workspacePath)
    const worktree = Object.entries(sessionWorktrees).find(([, tree]) => normalizePathKey(tree.path) === targetPath)
    const workspace = workspaces.find(value => value.kind !== 'worktree' && normalizePathKey(value.path) === targetPath)
    const selector = worktree ? { workspaceId: worktree[1].baseWorkspaceId ?? worktree[1].id, sessionId: worktree[0] } : workspace ? { workspaceId: workspace.id } : null
    if (!selector) throw new Error(t('projectMemory.targetUnavailable'))
    const status = await window.workbench.readProjectMemory(selector)
    if (status.status !== 'ready' && status.status !== 'missing') throw new Error(status.reason ?? t(`projectMemory.${status.status}`))
    if (mounted.current && request === memoryOpenRevision.current) setMemoryDocument(status)
  }, [sessionWorktrees, t, workspaces])
  const value = useMemo(
    () => ({ entries, availableSlots, open, openSlotAttach, setEntrySlots, detachSlot, openMemory, togglePin, remove }),
    [entries, availableSlots, open, openSlotAttach, setEntrySlots, detachSlot, openMemory, togglePin, remove],
  )
  const selectedSettingsTarget = memoryTargets.find(target => target.key === draft?.memoryTargetKey) ?? (!draft?.memoryTargetKey ? memoryTargets[0] : undefined)
  const selectedMemoryBadge = useMemo(() => {
    if (!draft || !selectedSettingsTarget?.selector || !contextSummary) return undefined
    const summaryKey = workspaceContextTargetKey(selectedSettingsTarget.selector)
    const folder = contextSummary.folders.find(item => item.key === summaryKey && !item.error)
    if (!folder) return undefined
    const resolved = resolveEffectiveFolderMemoryTokens(folder, selectedSettingsTarget.key, draft.memoryChanges)
    if (!resolved.enabled && resolved.storedTokens > 0) {
      return uiText('已停用 · 保留 ~{{tokens}} tok', { tokens: resolved.storedTokens.toLocaleString() })
    }
    return `~${resolved.activeTokens.toLocaleString()} tok`
  }, [contextSummary, draft, selectedSettingsTarget, uiText])
  const draftDirty = useMemo(() => {
    if (!draft?.id) return true
    const saved = entries.find(entry => entry.id === draft.id)
    if (!saved) return true
    return saved.name !== draft.name
      || draft.includeSkillIds.length > 0
      || rulesChanged
      || !sameStringSet(effectiveWorkspaceSlots(saved), draft.slots)
      || Object.keys(draft.memoryChanges).length > 0
      || saved.workspaceIds.length !== draft.roots.length
      || draft.roots.some((root, idx) => !('workspaceId' in root.choice) || root.choice.workspaceId !== saved.workspaceIds[idx])
  }, [draft, entries, rulesChanged])
  const hasUnsavedChanges = useMemo(() => {
    if (!draft) return false
    if (!draft.id) {
      return Boolean(
        draft.name.trim()
        || draft.includeSkillIds.length > 0
        || rulesChanged
        || draft.roots.length > 0
        || Object.keys(draft.memoryChanges).length > 0
        || !sameStringSet(draft.slots, draft.defaultSlots),
      )
    }
    return draftDirty
  }, [draft, draftDirty, rulesChanged])
  const showDraft = (editId: string, selected?: ResolvedWorkspaceCollection) => {
    const next = buildEditorDraft(editId, selected)
    currentDraft.current = next
    setContextSummary(null)
    setTabs(startTabs(selected ? tabs.active : 'general', tabs.surface))
    setDraft(next)
  }
  const beginNextDraft = async (selected?: ResolvedWorkspaceCollection) => {
    const { editId } = await window.workbench.beginWorkspaceCollectionEdit()
    if (!mounted.current) { await window.workbench.cancelWorkspaceCollectionEdit({ editId }); return }
    showDraft(editId, selected)
  }
  const switchDraft = (destination: Destination, discard = false) => {
    const original = currentDraft.current
    if (!original || pending.current) return
    const selected = destination.action === 'select' ? entries.find(entry => entry.id === destination.id) : undefined
    if (destination.action === 'select' && (!selected || selected.id === original.id)) return
    if (destination.action === 'new' && !original.id) return
    if (!discard && hasUnsavedChanges) {
      setDecision({ original, destination })
      return
    }
    if (destination.action === 'close') { cancel(); return }
    const hasPendingSelections = original.roots.some((root) => 'selectionId' in root.choice)
    if (!hasPendingSelections) {
      showDraft(original.editId, selected)
      return
    }
    void run(async () => {
      await window.workbench.cancelWorkspaceCollectionEdit({ editId: original.editId }).catch((error) => console.warn('[Workspace collections] Editor cleanup failed:', error))
      await beginNextDraft(selected)
    })
  }
  const sidebarItems = useMemo<WorkspaceEditorSidebarItem[]>(() => entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    pinned: Boolean('pinned' in entry && entry.pinned),
    rootCount: entry.workspaceIds.length,
    unassigned: effectiveWorkspaceSlots(entry).length === 0,
    tooltip: entry.roots.length > 0 ? `${entry.name}\n${entry.roots.map((root) => root.path).join('\n')}` : entry.name,
  })), [entries])
  const handlePreviewInAgent = draft?.id && !draftDirty && inRouter ? () => {
    const scopeId = draft.id!
    cancel()
    setConfigurationScope(scopeId)
    routerNavigate.current?.('/agent?section=context')
  } : undefined
  const capabilityProps = { catalog, roots: catalogRoots, workspaceId, surface: tabs.surface, rules: draft?.capabilityRules ?? [] }
  const capabilityPanel = (kind: CapabilityKind) => tabs.visited.has(kind) && <WorkspaceCapabilityPanel
    {...capabilityProps} kind={kind} busy={busy}
    skillActions={kind === 'skill' && draft ? {
      included: draft.includeSkillIds,
      create: draft.id && inRouter ? file => setSkillEditor({ collectionId: draft.id!,
        path: workspaces.find(item => item.id === workspaceId)?.path ?? null, file }) : undefined,
      change: includeSkillIds => setDraft(current => current ? { ...current, includeSkillIds } : current),
    } : undefined}
    selectSurface={surface => setTabs(previous => ({ ...previous, surface }))}
    selectRoot={id => setTabs(previous => ({ ...previous, workspaceId: id }))}
    change={capabilityRules => setDraft(current => current === draft && current ? { ...current, capabilityRules } : current)}
  />
  return <Context.Provider value={value}>{inRouter && <RouterSafeNavigateTrigger onReady={nav => { routerNavigate.current = nav }} />}{children}{draft && createPortal(<>
  {/* Unmount the native dialog before the underlying editor to restore focus in order. */}
  {decision && decision.original === draft && <WorkspaceDraftDecision name={draft.name} canSave={Boolean(draft.name.trim())} decide={choice => {
    setDecision(null)
    if (decision.original !== currentDraft.current || pending.current) return
    if (choice === 'discard') switchDraft(decision.destination, true)
    if (choice === 'save') void save(decision.destination)
  }} />}
  <WorkspaceEditorTemplate key={JSON.stringify([draft.editId, draft.id])} values={{
    wsEditOpen: !memoryDocument && !skillEditor, wsEditBusy: busy, wsEditTitle: uiText(draft.id ? '工作区设置' : '新建工作区'), wsEditName: draft.name, wsEditNamePh: uiText('工作区名称'),
    wsEditTab: tabs.active, wsEditTabChange: active => setTabs(previous => ({ ...previous, active, visited: new Set(previous.visited).add(active) })),
    wsEditDirty: hasUnsavedChanges, wsEditSaveDisabled: !hasUnsavedChanges || !draft.name.trim(),
    wsEditNameInput: (event) => { if (event.currentTarget instanceof HTMLInputElement) { const name = event.currentTarget.value; setDraft((previous) => previous ? { ...previous, name } : null) } },
    wsEditRows: draft.roots.map((root) => ({ p: root.path ?? ('workspaceId' in root.choice ? uiText('路径已不在注册表中（{{id}}）', { id: root.choice.workspaceId }) : ''), remove: () => setDraft((previous) => previous ? { ...previous, memoryTargetKey: undefined, roots: previous.roots.filter((entry) => entry.key !== root.key) } : null) })),
    wsEditEmpty: !draft.roots.length, wsEditAdd: () => { void add() },
    wsEditDragActive: dropActive && !busy,
    wsEditDragOver: (event: DragEvent<HTMLElement>) => {
      if (busy || !hasDroppedFiles(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      setDropActive(true)
    },
    wsEditDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        setDropActive(false)
      }
    },
    wsEditDrop: (event: DragEvent<HTMLElement>) => {
      setDropActive(false)
      if (busy) return
      const files = Array.from(event.dataTransfer?.files ?? [])
      if (!files.length) return
      event.preventDefault()
      event.stopPropagation()
      void addDroppedFiles(files)
    },
    wsEditDropFiles: (files) => { void addDroppedFiles(files) }, wsEditCancel: () => switchDraft({ action: 'close' }),
    wsEditSave: () => { void save() }, wsEditSaveLabel: busy ? t('workspaceSettings.saving') : draft.id ? uiText('保存') : t('workspaceSettings.create'),
  }} slots={{
    Sidebar: (
      <WorkspaceEditorSidebar
        items={sidebarItems}
        activeId={draft.id}
        creating={!draft.id}
        creatingName={draft.name}
        dirty={hasUnsavedChanges}
        busy={busy}
        onSelect={id => switchDraft({ action: 'select', id })}
        onCreate={() => switchDraft({ action: 'new' })}
      />
    ),
    Settings: (
      <>
        <WorkspaceSlotsSettings
          slots={availableSlots}
          selectedIds={draft.slots}
          busy={busy}
          onChange={(nextSlots) => setDraft((previous) => previous ? { ...previous, slots: nextSlots } : null)}
        />
        {draft.roots.length > 0 && (
          <>
            <WorkspaceMemorySettings targets={memoryTargets} selectedKey={draft.memoryTargetKey} changes={draft.memoryChanges} tokenBadge={selectedMemoryBadge} busy={busy}
              onSelect={memoryTargetKey => setDraft(previous => previous ? { ...previous, memoryTargetKey } : null)}
              onChange={(key, enabled) => setDraft(previous => {
                if (!previous) return null
                const memoryChanges = { ...previous.memoryChanges }
                if (enabled === undefined) delete memoryChanges[key]
                else memoryChanges[key] = enabled
                return { ...previous, memoryChanges }
              })} onOpen={status => { memoryOpenRevision.current += 1; setMemoryDocument(status) }} />
            {selectedSettingsTarget?.selector && <WorkspacePredictionEntry key={selectedSettingsTarget.key}
              workspacePath={selectedSettingsTarget.path} sessionId={selectedSettingsTarget.selector.sessionId}
              name={selectedSettingsTarget.label} busy={busy} />}
            <WorkspaceGitTrustSettings workspaceId={!selectedSettingsTarget?.selector?.sessionId ? selectedSettingsTarget?.selector?.workspaceId : undefined} disabled={busy} />
          </>
        )}
      </>
    ),
    Panels: {
      context: tabs.visited.has('context') && <WorkspaceContextSummarySection targets={memoryTargets}
        memoryChanges={draft.memoryChanges} busy={busy} onPreviewInAgent={handlePreviewInAgent} onSummaryLoaded={setContextSummary}>
        {typeof window.workbench?.readWorkspaceCapabilities === 'function' && <WorkspaceOpeningSkills {...capabilityProps} />}
      </WorkspaceContextSummarySection>,
      tool: capabilityPanel('tool'), skill: capabilityPanel('skill'), mcp: capabilityPanel('mcp'),
    },
  }} />
  </>, document.body)}{attachDialog && createPortal(
    <WorkspaceSlotAttachDialog
      open
      slotId={attachDialog.slotId}
      slotName={attachDialog.slotName}
      entries={entries}
      busy={busy}
      onClose={() => setAttachDialog(null)}
      onAttach={(entryId) => {
        const currentDialog = attachDialog
        const entry = entries.find((candidate) => candidate.id === entryId)
        if (!entry) return
        void run(async () => {
          const nextSlots = [...new Set([...effectiveWorkspaceSlots(entry), currentDialog.slotId])]
          await setEntrySlots(entry.id, nextSlots)
          if (mounted.current) {
            setAttachDialog(null)
            currentDialog.onAttached?.(entry.id)
          }
        })
      }}
      onCreateNew={() => {
        const currentDialog = attachDialog
        setAttachDialog(null)
        open(undefined, {
          defaultSlots: [currentDialog.slotId],
          defaultProjectMemoryEnabled: true,
          onSaved: currentDialog.onCreated,
        })
      }}
    />,
    document.body,
  )}{skillEditor && createPortal(<Suspense fallback={<div role="status">{uiText('加载中…')}</div>}>
    <WorkspaceSkillEditor {...skillEditor} finish={() => { setSkillEditor(undefined); catalog.retry() }} />
  </Suspense>, document.body)}
  {memoryDocument && createPortal(<ProjectMemoryDocument key={JSON.stringify([memoryDocument.workspaceId, memoryDocument.sessionId, memoryDocument.workspacePath])} status={memoryDocument} onClose={() => { memoryOpenRevision.current += 1; setMemoryDocument(null) }} />, document.body)}</Context.Provider>
}
