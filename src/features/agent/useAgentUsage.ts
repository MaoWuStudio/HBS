// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { agentUsageQueryKey, type AgentUsageApi, type AgentUsageReadInput, type AgentUsageSnapshot } from '@shared/agents/agentUsage'

interface UsageEntry {
  query: AgentUsageReadInput
  state: { snapshot: AgentUsageSnapshot | null; error: string | null }
  pending?: Promise<void>
  listeners: Set<() => void>
}

// The host and the presentation cache use the same compound key. Retain a
// workspace overview across remounts but release drilldowns and session links.
const snapshots = new WeakMap<AgentUsageApi, Map<string, UsageEntry>>()
function entryFor(bridge: AgentUsageApi, query: AgentUsageReadInput) {
  let entries = snapshots.get(bridge)
  if (!entries) { entries = new Map(); snapshots.set(bridge, entries) }
  const key = agentUsageQueryKey(query)
  let entry = entries.get(key)
  if (!entry) { entry = { query, state: { snapshot: null, error: null }, listeners: new Set() }; entries.set(key, entry) }
  return entry
}

function read(entry: UsageEntry, bridge: AgentUsageApi): Promise<void> {
  if (entry.pending) return entry.pending
  const request = bridge.readAgentUsage(entry.query).then(snapshot => {
    if (entry.pending === request) entry.state = { snapshot, error: null }
  }).catch(failure => {
    // Do not keep an old deep link active when the host cannot revalidate it.
    if (entry.pending === request) entry.state = {
      snapshot: entry.query.date || entry.query.rootRunId || entry.query.since !== undefined ? null : entry.state.snapshot,
      error: failure instanceof Error ? failure.message : String(failure),
    }
  }).finally(() => {
    if (entry.pending !== request) return
    entry.pending = undefined
    entry.listeners.forEach(listener => listener())
  })
  entry.pending = request
  return request
}

export async function clearAgentUsage(bridge: AgentUsageApi) {
  await bridge.clearAgentUsage()
  // Clear all scopes for the current profile including hidden and in-flight
  // reads. An old completion cannot repopulate the state or cancel a new read.
  for (const entry of snapshots.get(bridge)?.values() ?? []) {
    entry.pending = undefined
    entry.state = { snapshot: null, error: null }
    entry.listeners.forEach(listener => listener())
    if (entry.listeners.size) void read(entry, bridge)
  }
}

export function useAgentUsage(query: AgentUsageReadInput, enabled: boolean) {
  const bridge = window.workbench
  const entry = useMemo(() => entryFor(bridge, query), [bridge, query])
  const subscribe = useCallback((listener: () => void) => {
    if (!enabled) return () => {}
    const key = agentUsageQueryKey(entry.query)
    const entries = snapshots.get(bridge)!
    entries.set(key, entry)
    entry.listeners.add(listener)
    return () => {
      entry.listeners.delete(listener)
      if (!entry.listeners.size && entries.get(key) === entry && key !== agentUsageQueryKey({ workspacePath: entry.query.workspacePath })) entries.delete(key)
    }
  }, [bridge, entry, enabled])
  const state = useSyncExternalStore(subscribe, () => entry.state)
  const refresh = useCallback(() => {
    if (!enabled || document.visibilityState === 'hidden') return
    return read(entry, bridge)
  }, [enabled, entry, bridge])
  useEffect(() => {
    if (!enabled) return
    void refresh()
    const foreground = () => { void refresh() }
    const interval = window.setInterval(foreground, 60_000)
    const stop = entry.query.date || entry.query.rootRunId || (entry.query.since !== undefined && !entry.query.summaryOnly)
      ? undefined : bridge.onUsageRulesChanged?.(foreground)
    window.addEventListener('focus', foreground)
    document.addEventListener('visibilitychange', foreground)
    return () => {
      stop?.()
      window.clearInterval(interval)
      window.removeEventListener('focus', foreground)
      document.removeEventListener('visibilitychange', foreground)
    }
  }, [enabled, refresh, bridge, entry])
  return { ...state, refresh }
}
