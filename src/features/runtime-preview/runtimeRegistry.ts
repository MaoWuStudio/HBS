// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import type { HbsRuntimeCommand, HbsRuntimePresentation, HbsPluginJson } from '@hongbaoshu/frontend-api/plugin'
import { plain, parsePresentation, parseCommand, isJsonData, readRuntimeFrame, type RuntimeCommand, type RuntimeQuery } from '@shared/gen-ui/runtimePreview'

type Identity = {
  sessionId: string
  owner: 'plugin' | 'gen-ui'
  key: string
  label: string
  allowDraft?: boolean
  revision?: number
  messageId?: string
  scope?: 'main' | 'side'
}
export type RuntimeEntry = Identity & {
  id: string
  state: HbsRuntimePresentation
  tape: { recording: boolean; steps: RuntimeCommand[] }
  available: () => boolean
  run: (command: RuntimeCommand, signal?: AbortSignal) => Promise<HbsPluginJson>
}
let snapshot: readonly RuntimeEntry[] = []
const listeners = new Set<() => void>()
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } }
const read = () => snapshot
export function useRuntimeEntries() { return useSyncExternalStore(subscribe, read, read) }
/** Advertise only presence. Commands and frame data still go through queryRuntime. */
export function observeInspectableSessions(notify: (sessionIds: string[]) => void) {
  let previous = new Set<string>()
  const update = () => {
    const next = new Set(snapshot.filter(item => item.owner === 'gen-ui' && item.available()
      && item.state.actions.some(action => action === 'inspect' || action === 'frame' || action === 'pick'))
      .map(item => item.sessionId))
    if (next.size === previous.size && [...next].every(id => previous.has(id))) return
    previous = next
    notify([...next])
  }
  update()
  return subscribe(update)
}
export function useViewRuntime(key: string) {
  const match = () => snapshot.find(item => item.owner === 'gen-ui' && item.key === key)
  return useSyncExternalStore(subscribe, match, match)
}
function publish(next: readonly RuntimeEntry[]) {
  snapshot = next
  for (const f of listeners) f()
}

/** One channel per sandbox document. IDs are host-issued and requests die with the document. */
export function createRuntimePort(identity: Identity, send: (value: HbsRuntimeCommand) => void, available: () => boolean) {
  let id = crypto.randomUUID()
  // Recording follows this live document when the same iframe moves between slots.
  let tape: RuntimeEntry['tape'] = { recording: false, steps: [] }
  let state: HbsRuntimePresentation | undefined
  let inflight: { id: string; done: (result: unknown, error?: string) => void } | undefined
  function close() {
    inflight?.done(null, 'runtime_retired')
    if (state) publish(snapshot.filter(item => item.id !== id))
    state = undefined
    tape = { recording: false, steps: [] }
    id = crypto.randomUUID()
  }
  async function run(raw: RuntimeCommand, signal?: AbortSignal): Promise<HbsPluginJson> {
    signal?.throwIfAborted()
    const command = parseCommand(raw.action, raw.args)
    if (!available() || !state) throw new Error('runtime_unavailable')
    if (!state.actions.includes(command.action)) throw new Error('runtime_unsupported')
    if (inflight) throw new Error('runtime_busy')
    return new Promise((resolve,reject) => {
      const requestId = crypto.randomUUID()
      const abort = () => done(null, 'runtime_cancelled')
      function done(result: unknown, error?: string) {
        if (inflight?.id !== requestId) return
        inflight = undefined
        signal?.removeEventListener('abort', abort)
        if (error || !available()) { reject(new Error(error || 'runtime_retired')); return }
        try {
          if (!isJsonData(result)) throw new Error('runtime_result_invalid')
          if (command.action === 'frame') readRuntimeFrame(result)
          resolve(result)
        } catch (failure) { reject(failure) }
      }
      inflight = { id: requestId, done }
      signal?.addEventListener('abort', abort, { once: true })
      try { send({ id: requestId, ...command }) } catch { done(null, 'runtime_unavailable') }
    })
  }
  function receive(value: unknown) {
    if (!plain(value)) return false
    if (value.type === 'runtime-preview:close') { close(); return true }
    if (value.type === 'runtime-preview:update') {
      const next = parsePresentation(value.value)
      state = next
      const entry = { ...identity, state: next, id, run, available, tape }
      publish(snapshot.some(x => x.id === id) ? snapshot.map(x => x.id === id ? entry : x) : [...snapshot, entry])
      return true
    }
    if (value.type === 'runtime-preview:reply' && inflight && value.id === inflight.id) {
      inflight.done(value.value ?? null, typeof value.error === 'string' ? value.error : undefined)
      return true
    }
    return false
  }
  const refreshAvailability = () => { if (state) publish([...snapshot]) }
  return { close, receive, refreshAvailability }
}

/** Model actions target only a live, isolated GenUI instance within its originating session. */
export async function queryRuntime(query: RuntimeQuery, signal: AbortSignal) {
  signal.throwIfAborted()
  const instances = snapshot.filter(x => x.owner === 'gen-ui' && x.sessionId === query.sessionId && x.available())
  if (!query.target) return instances.map(({id, label, revision, state}) => ({
    target: id, title: label, revision, phase: state.phase, actions: state.actions, scenes: state.scenes ?? [], checkpoints: state.checkpoints ?? [],
  }))
  const runtime = instances.find(x => x.id === query.target)
  if (!runtime || !query.command) throw new Error('runtime_unavailable')
  return await runtime.run(query.command, signal)
}
