// SPDX-License-Identifier: MPL-2.0
import { useCallback, useSyncExternalStore } from 'react'
import type { StageWorkflow, StageWorkflowRequest, StageWorkflowResponse, StageWorkflowSnapshot } from '@shared/workflows/stageWorkflows'
import { observeTaskSnapshotRefresh } from './taskSnapshotRefresh'

interface View { readonly workflows: readonly StageWorkflow[]; readonly loading: boolean; readonly available: boolean; readonly error: string | null; readonly version: number }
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
const EMPTY: View = Object.freeze({ workflows: [], loading: false, available: false, error: null, version: 0 })
const entries = new Map<string, Entry>()
const supported = () => typeof window !== 'undefined' && typeof window.workbench?.stageWorkflow === 'function'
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
function apply(entry: Entry, snapshot: StageWorkflowSnapshot): void {
  if (snapshot.sessionId !== entry.sessionId) throw new Error('stage_workflow_snapshot_session_mismatch')
  const previous = new Map(entry.view.workflows.map(workflow => [workflow.id, workflow]))
  const incoming = snapshot.workflows.map(workflow => {
    const retained = previous.get(workflow.id)
    return retained?.revision === workflow.revision ? retained : workflow
  })
  const workflows = incoming.length === entry.view.workflows.length && incoming.every((workflow, index) => workflow === entry.view.workflows[index])
    ? entry.view.workflows : incoming
  publish(entry, { workflows, available: true, loading: false, error: null })
}
function refresh(entry: Entry): Promise<void> {
  if (!supported()) return Promise.resolve()
  if (entry.pendingRequests > 0) { entry.dirty = true; return Promise.resolve() }
  if (entry.loading) { entry.dirty = true; return entry.loading }
  entry.refreshObserver?.cancel()
  entry.dirty = false
  const epoch = ++entry.epoch
  publish(entry, { available: true, loading: !entry.view.available })
  entry.loading = window.workbench.stageWorkflow({ type: 'list', sessionId: entry.sessionId }).then(result => {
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
    const unsubscribe = window.workbench.onStageWorkflowChanged(event => {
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
export function useStageWorkflows(sessionId: string | null | undefined, enabled = true): View & { refresh: () => Promise<void> } {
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
export async function requestStageWorkflow(request: StageWorkflowRequest): Promise<StageWorkflowResponse> {
  if (!supported()) return { ok: false, error: 'stage_workflow_unavailable' }
  const entry = entryFor(request.sessionId), epoch = ++entry.epoch
  if (entry.refreshObserver?.cancel()) entry.dirty = true
  entry.pendingRequests++
  try {
    const response = await window.workbench.stageWorkflow(request)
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
