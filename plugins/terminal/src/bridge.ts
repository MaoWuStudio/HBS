// SPDX-License-Identifier: MPL-2.0
import type { HbsTerminalClient, HbsTerminalMethod, HbsTerminalMethods, HbsTerminalOutputUpdate, HbsTerminalState } from '@hongbaoshu/frontend-api/plugin'

const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
const listeners = new Set<(state: HbsTerminalState) => void>()
const environmentListeners = new Set<(message: Record<string, unknown>) => void>()
const retained = new Map<string, Record<string, unknown>>()
let snapshot: HbsTerminalState | undefined
let resync: Promise<void> | undefined
function publish(state: HbsTerminalState) {
  if (snapshot && snapshot.revision > state.revision) return
  snapshot = state
  for (const listener of listeners) listener(state)
}
function acceptOutput(update: HbsTerminalOutputUpdate) {
  if (snapshot && update.revision <= snapshot.revision) return
  if (snapshot && snapshot.revision >= update.baseRevision) {
    const offsets = new Map(update.offsets)
    publish({ ...snapshot, revision: update.revision, sessions: snapshot.sessions.map(session => {
      const outputBytes = offsets.get(session.id)
      return outputBytes === undefined ? session : { ...session, outputBytes }
    }) })
  } else {
    const read = resync ??= terminalClient.request('getState', {}).then(publish).finally(() => { resync = undefined })
    void read.then(() => {
      if (!snapshot || snapshot.revision < update.revision) acceptOutput(update)
    }).catch(() => { /* A revoked document stops receiving updates. */ })
  }
}
window.addEventListener('message', event => {
  if (event.source !== parent || !event.data || typeof event.data !== 'object') return
  const message = event.data as Record<string, unknown>
  if (message.channel === 'hbs:app-result' && typeof message.requestId === 'string') {
    const call = pending.get(message.requestId); pending.delete(message.requestId)
    const result = message.result as { ok: boolean; value?: unknown; error?: { code: string; message: string } }
    if (result?.ok) call?.resolve(result.value)
    else call?.reject(Object.assign(new Error(result?.error?.message ?? 'Terminal request failed.'), { code: result?.error?.code }))
  }
  if (message.channel === 'hbs:workbench-changed' && message.capability === 'terminalV1' && message.value && typeof message.value === 'object') {
    const value = message.value as HbsTerminalState | HbsTerminalOutputUpdate
    if ('offsets' in value) acceptOutput(value)
    else publish(value)
  }
  if (message.channel === 'hbs:app-closing') {
    for (const call of pending.values()) call.reject(new Error('terminal_owner_closed'))
    pending.clear()
    parent.postMessage({ channel: 'hbs:app-close-result', requestId: message.requestId, pending: [] }, '*')
  }
  if (typeof message.channel === 'string' && ['hbs:app-ready', 'hbs:app-context', 'hbs:ui-environment'].includes(message.channel)) {
    retained.set(message.channel, message)
    for (const listener of environmentListeners) listener(message)
  }
})
export const terminalClient: HbsTerminalClient = {
  request<M extends HbsTerminalMethod>(method: M, input: HbsTerminalMethods[M]['input']) {
    const requestId = crypto.randomUUID()
    return new Promise<HbsTerminalMethods[M]['output']>((resolve, reject) => {
      pending.set(requestId, {
        resolve: value => {
          if (method === 'getState') {
            const state = value as HbsTerminalState
            if (!snapshot || state.revision >= snapshot.revision) snapshot = state
          }
          resolve(value as HbsTerminalMethods[M]['output'])
        },
        reject,
      })
      parent.postMessage({ channel: 'hbs:app', requestId, type: 'terminal:request', request: { method, input: method === 'getState' ? { ...input, outputEvents: 'offsets' } : input } }, '*')
    })
  },
  subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
}
export function listenEnvironment(listener: (message: Record<string, unknown>) => void) {
  environmentListeners.add(listener)
  for (const message of retained.values()) queueMicrotask(() => { if (environmentListeners.has(listener)) listener(message) })
  return () => { environmentListeners.delete(listener) }
}
export function openTerminalSettings() {
  const requestId = crypto.randomUUID()
  return new Promise<void>((resolve, reject) => {
    pending.set(requestId, { resolve: () => resolve(), reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type: 'workbench:action', action: { type: 'open-terminal-settings' } }, '*')
  })
}
