// SPDX-License-Identifier: MPL-2.0
import { useCallback, useSyncExternalStore } from 'react'
import type { AgentTask, AgentTaskRequest, AgentTaskResponse, AgentTaskSnapshot } from '@shared/agents/agentTasks'
import { useWorkbenchStore } from '@/store'
import { isUserFacingSession } from '@/features/sessions/sessionVisibility'
import { observeTaskSnapshotRefresh } from './taskSnapshotRefresh'

interface View { readonly tasks: readonly AgentTask[]; readonly loading: boolean; readonly available: boolean; readonly error: string | null; readonly version: number }
interface Entry {
  readonly sessionId: string
  view: View
  readonly listeners: Set<() => void>
  clients: number
  epoch: number
  loading?: Promise<void>
  dirty: boolean
  pendingRequests: number
  refreshObserver?: ReturnType<typeof observeTaskSnapshotRefresh>
  stop?: () => void
}
const EMPTY: View = Object.freeze({ tasks: [], loading: false, available: false, error: null, version: 0 })
const entries = new Map<string, Entry>()
const supported = () => typeof window !== 'undefined' && typeof window.workbench?.agentTask === 'function'
function entryFor(sessionId: string): Entry {
  let entry = entries.get(sessionId)
  if (!entry) { entry = { sessionId, view: EMPTY, listeners: new Set(), clients: 0, epoch: 0, dirty: false, pendingRequests: 0 }; entries.set(sessionId, entry) }
  return entry
}
function publish(entry: Entry, patch: Partial<View>): void {
  if (Object.entries(patch).every(([key, value]) => entry.view[key as keyof View] === value)) return
  entry.view = { ...entry.view, ...patch, version: entry.view.version + 1 }
  for (const listener of entry.listeners) listener()
}
function apply(entry: Entry, snapshot: AgentTaskSnapshot): void {
  if (snapshot.sessionId !== entry.sessionId) throw new Error('agent_task_snapshot_session_mismatch')
  const previous = new Map(entry.view.tasks.map(task => [task.id, task]))
  const tasks = snapshot.tasks.map(task => {
    const retained = previous.get(task.id)
    return retained?.revision === task.revision ? retained : task
  })
  if (tasks.length === entry.view.tasks.length && tasks.every((task, index) => task === entry.view.tasks[index])
    && entry.view.available && !entry.view.loading && entry.view.error === null) return
  publish(entry, { tasks, available: true, loading: false, error: null })
}
function refresh(entry: Entry): Promise<void> {
  if (!supported()) return Promise.resolve()
  if (entry.pendingRequests > 0) { entry.dirty = true; return Promise.resolve() }
  if (entry.loading) { entry.dirty = true; return entry.loading }
  entry.refreshObserver?.cancel()
  entry.dirty = false
  const epoch = ++entry.epoch
  publish(entry, { available: true, loading: !entry.view.available })
  entry.loading = window.workbench.agentTask({ type: 'list', sessionId: entry.sessionId }).then(result => {
    if (entry.epoch !== epoch) return
    if (!result.ok) throw new Error(result.error)
    apply(entry, result.snapshot)
  }).catch(error => {
    if (entry.epoch === epoch) publish(entry, { loading: false, error: error instanceof Error ? error.message : String(error) })
  }).finally(() => {
    entry.loading = undefined
    if (entry.dirty && entry.clients > 0) entry.refreshObserver?.schedule()
  })
  return entry.loading
}
function attach(entry: Entry): () => void {
  entry.clients++
  if (entry.clients === 1 && supported()) {
    const observer = observeTaskSnapshotRefresh(() => refresh(entry))
    entry.refreshObserver = observer
    const unsubscribe = window.workbench.onAgentTaskChanged(event => {
      if (event.sessionId === entry.sessionId) observer.schedule()
    })
    entry.stop = () => { unsubscribe(); observer.stop(); entry.refreshObserver = undefined }
    observer.now()
  }
  return () => {
    entry.clients--
    if (entry.clients === 0) {
      entry.stop?.(); entry.stop = undefined; entry.epoch++
      if (entries.get(entry.sessionId) === entry) entries.delete(entry.sessionId)
    }
  }
}
export function useAgentTasks(sessionId: string | null | undefined, enabled = true): View & { refresh: () => Promise<void> } {
  const subscribe = useCallback((listener: () => void) => {
    if (!sessionId || !enabled) return () => {}
    const entry = entryFor(sessionId); entry.listeners.add(listener)
    const stop = attach(entry)
    return () => { entry.listeners.delete(listener); stop() }
  }, [sessionId, enabled])
  const read = useCallback(() => sessionId && enabled ? entryFor(sessionId).view : EMPTY, [sessionId, enabled])
  const view = useSyncExternalStore(subscribe, read, () => EMPTY)
  return { ...view, refresh: useCallback(() => sessionId ? refresh(entryFor(sessionId)) : Promise.resolve(), [sessionId]) }
}
/** Only identities observed in Host task snapshots or Main-marked session projections are admitted to task UI. */
export function isKnownAgentTaskSession(sessionId: string): boolean {
  const sessions = useWorkbenchStore.getState().sessions
  const publicIds = new Set(sessions.filter(isUserFacingSession).map(session => session.id))
  for (const entry of entries.values()) if (entry.view.tasks.some(task => task.childSessionId === sessionId && publicIds.has(task.rootSessionId))) return true
  const seen = new Set<string>()
  let current = sessions.find(session => session.id === sessionId)
  if (current?.sessionKind !== 'agent_task') return false
  while (current?.sessionKind === 'agent_task') {
    if (seen.has(current.id)) return false
    seen.add(current.id)
    current = sessions.find(session => session.id === current!.parentSessionId)
  }
  return Boolean(current && isUserFacingSession(current))
}
export async function requestAgentTask(request: AgentTaskRequest): Promise<AgentTaskResponse> {
  if (!supported()) return { ok: false, error: 'agent_task_unavailable' }
  const entry = entryFor(request.sessionId)
  // A control/read acknowledgement supersedes any older list request.
  if (entry.refreshObserver?.cancel()) entry.dirty = true
  entry.pendingRequests++
  const epoch = ++entry.epoch
  try {
    const response = await window.workbench.agentTask(request)
    if (entry.epoch === epoch) {
      if (response.ok) apply(entry, response.snapshot)
      else publish(entry, { loading: false, error: response.error })
    }
    return response
  } finally {
    entry.pendingRequests--
    if (entry.pendingRequests === 0 && entry.dirty && entry.clients > 0) entry.refreshObserver?.schedule()
  }
}
export interface AgentTaskSelection { readonly sessionId: string; readonly taskId?: string; readonly workflowId?: string }
let selected: AgentTaskSelection | null = null
let selectionRevision = 0
const selectionListeners = new Set<() => void>()
function notifySelection(): void {
  selectionRevision += 1
  for (const listener of selectionListeners) listener()
}
function openTaskSelection(selection: AgentTaskSelection): void {
  selected = selection
  notifySelection()
  useWorkbenchStore.getState().openWorkbenchSurface('tasks', { placement: 'docked' })
}
export function openAgentTask(task: Pick<AgentTask, 'id' | 'rootSessionId'>, workflowId?: string): void {
  openTaskSelection({ sessionId: task.rootSessionId, taskId: task.id, ...(workflowId ? { workflowId } : {}) })
}
export function openAgentTaskIndex(sessionId: string): void {
  openTaskSelection({ sessionId })
}
export function closeAgentTask(): void {
  selected = selected ? { sessionId: selected.sessionId } : null
  notifySelection()
}
export function openStageWorkflow(sessionId: string, workflowId: string): void {
  openTaskSelection({ sessionId, workflowId })
}
export function useAgentTaskSelection(): AgentTaskSelection | null {
  return useSyncExternalStore(useCallback(listener => { selectionListeners.add(listener); return () => { selectionListeners.delete(listener) } }, []), () => selected, () => null)
}
export function useAgentTaskSelectionRevision(): number {
  return useSyncExternalStore(useCallback(listener => { selectionListeners.add(listener); return () => { selectionListeners.delete(listener) } }, []), () => selectionRevision, () => 0)
}
