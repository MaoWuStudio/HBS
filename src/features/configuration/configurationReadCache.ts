// SPDX-License-Identifier: MPL-2.0
type Bridge = Window['workbench']
type Revision = { value: number; listeners: Set<() => void> }

const revisions = new WeakMap<Bridge, Revision>()

function revisionFor(bridge: Bridge): Revision {
  let revision = revisions.get(bridge)
  if (!revision) {
    const state: Revision = { value: 0, listeners: new Set() }
    revisions.set(bridge, state)
    // Keep observing while editors are closed so a later mount sees the new generation.
    bridge.onAgentConfigurationChanged?.(() => {
      state.value++
      for (const listener of state.listeners) listener()
    })
    revision = state
  }
  return revision
}

export function subscribeConfigurationRevision(listener: () => void) {
  const bridge = window.workbench
  if (!bridge) return () => {}
  const { listeners } = revisionFor(bridge)
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getConfigurationRevision() {
  return revisions.get(window.workbench)?.value ?? 0
}

type Entry<T> = { snapshot?: { value: T }; revision?: number; result?: Promise<T> }

/** Each reader owns its value type and keys (including workspace or profile scope). */
export function createConfigurationReadCache<T>(observeChanges?: (bridge: Bridge, invalidate: () => void) => void) {
  const byBridge = new WeakMap<Bridge, Map<string, Entry<T>>>()
  const observers = new WeakMap<Bridge, Set<() => void>>()
  function markStale(entries: Map<string, Entry<T>>, key: string) {
    const entry = entries.get(key)
    if (entry) entry.revision = undefined
  }
  function entriesFor(bridge: Bridge) {
    let entries = byBridge.get(bridge)
    if (!entries) {
      entries = new Map()
      byBridge.set(bridge, entries)
      const scoped = entries
      observeChanges?.(bridge, () => {
        for (const key of scoped.keys()) markStale(scoped, key)
        for (const notify of observers.get(bridge) ?? []) notify()
      })
    }
    return entries
  }
  function entryFor(entries: Map<string, Entry<T>>, key: string) {
    let entry = entries.get(key)
    if (!entry) { entry = {}; entries.set(key, entry) }
    return entry
  }

  return {
    subscribeChanges(notify: () => void) {
      const bridge = window.workbench
      if (!bridge) return () => {}
      entriesFor(bridge)
      const listeners = observers.get(bridge) ?? new Set<() => void>()
      observers.set(bridge, listeners)
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    peek(key: string): T | undefined {
      return byBridge.get(window.workbench)?.get(key)?.snapshot?.value
    },
    read(key: string, load: () => Promise<T>, force = false): Promise<T> {
      const bridge = window.workbench
      if (!bridge) return load()
      const changes = revisionFor(bridge)
      const revision = changes.value
      const entries = entriesFor(bridge)
      const entry = entryFor(entries, key)
      if (!force && entry.revision === revision && entry.result) return entry.result
      // A reader may already be awaiting an older IPC when another editor saves
      // or refreshes. Both readers must observe the latest operation's outcome.
      const supersedingResult = () => {
        const latest = entries.get(key)?.result ?? entry.result
        return latest === pending ? undefined : latest
      }
      const retainSnapshot = () => {
        if (entry.snapshot) entries.set(key, { snapshot: entry.snapshot })
        else entries.delete(key)
      }
      const pending: Promise<T> = Promise.resolve().then(load).then(value => {
        const newer = supersedingResult()
        if (newer) return newer
        if (entry.revision === revision && changes.value === revision) entry.snapshot = { value }
        else retainSnapshot()
        return value
      }, (error: unknown) => {
        const newer = supersedingResult()
        if (newer) return newer
        retainSnapshot()
        throw error
      })
      entry.result = pending
      entry.revision = revision
      return pending
    },
    write(key: string, value: T) {
      const bridge = window.workbench
      if (!bridge) return
      const entry = entryFor(entriesFor(bridge), key)
      entry.snapshot = { value }
      entry.result = Promise.resolve(value)
      entry.revision = revisionFor(bridge).value
    },
    invalidate(key?: string) {
      const entries = byBridge.get(window.workbench)
      if (!entries) return
      if (key !== undefined) markStale(entries, key)
      else for (const entryKey of entries.keys()) markStale(entries, entryKey)
    },
  }
}
