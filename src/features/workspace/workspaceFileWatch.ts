// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileChangeBatch, WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'

type WatchBridge = Pick<Window['workbench'], 'watchWorkspaceFiles' | 'unwatchWorkspaceFiles' | 'onWorkspaceFileChanged'>
type WatchEntry = {
  listeners: Map<symbol, (batch: WorkspaceFileChangeBatch) => void>
  ready: Promise<unknown>
  unsubscribe: () => void
  watchId: string
  stop: () => Promise<unknown>
}
const registries = new WeakMap<WatchBridge, Map<string, WatchEntry>>()

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, canonical(child)]))
  return value
}

/** Files, Documents and Diff share only the same workspace and authorization context. */
export function acquireWorkspaceFileWatch(input: {
  bridge: WatchBridge
  folderPath: string
  context: WorkspaceFileOperationContext | null
  onChange: (batch: WorkspaceFileChangeBatch) => void
}): { ready: Promise<unknown>; release: () => void } {
  const { bridge, folderPath, context, onChange } = input
  let registry = registries.get(bridge)
  if (!registry) { registry = new Map(); registries.set(bridge, registry) }
  // source/toolCallId/operationGroupId describe provenance, not read authority.
  const key = JSON.stringify(canonical([folderPath, context?.sessionId ?? null, context?.workspaceId ?? null, context?.workspaceRoot ?? null, context?.actor ?? 'user', context?.workContext ?? null]))
  let entry = registry.get(key)
  if (!entry) {
    const listeners = new Map<symbol, (batch: WorkspaceFileChangeBatch) => void>()
    const watchId = crypto.randomUUID()
    const unsubscribe = bridge.onWorkspaceFileChanged((batch) => {
      if (batch.watchId ? batch.watchId !== watchId : batch.workspacePath !== folderPath) return
      for (const listener of listeners.values()) listener(batch)
    })
    entry = { listeners, watchId, unsubscribe, ready: Promise.resolve().then(() => bridge.watchWorkspaceFiles(folderPath, context, watchId)), stop: () => bridge.unwatchWorkspaceFiles(folderPath, context, watchId) }
    registry.set(key, entry)
  }
  const consumer = Symbol('workspace-file-watch-consumer')
  entry.listeners.set(consumer, onChange)
  const ownedEntry = entry
  let released = false
  return {
    ready: entry.ready,
    release: () => {
      if (released) return
      released = true
      ownedEntry.listeners.delete(consumer)
      if (ownedEntry.listeners.size) return
      if (registry.get(key) === ownedEntry) registry.delete(key)
      ownedEntry.unsubscribe()
      void ownedEntry.ready.then(() => ownedEntry.stop()).catch(() => {})
    },
  }
}
