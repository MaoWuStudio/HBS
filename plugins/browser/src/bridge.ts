// SPDX-License-Identifier: MPL-2.0
import type { HbsBrowserClient, HbsBrowserEvent, HbsBrowserMethod, HbsBrowserMethods } from '@hongbaoshu/frontend-api/plugin'

const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
const listeners = new Set<(event: HbsBrowserEvent) => void>()
const environmentListeners = new Set<(message: Record<string, unknown>) => void>()
const retained = new Map<string, Record<string, unknown>>()
window.addEventListener('message', event => {
  if (event.source !== parent || !event.data || typeof event.data !== 'object') return
  const message = event.data as Record<string, unknown>
  if (message.channel === 'hbs:app-result' && typeof message.requestId === 'string') {
    const call = pending.get(message.requestId); pending.delete(message.requestId)
    const result = message.result as { ok: boolean; value?: unknown; error?: { code: string; message: string } }
    if (result?.ok) call?.resolve(result.value)
    else call?.reject(Object.assign(new Error(result?.error?.message ?? 'Browser request failed.'), { code: result?.error?.code }))
  }
  if (message.channel === 'hbs:workbench-changed' && message.capability === 'browserV1') {
    for (const listener of listeners) listener(message.value as HbsBrowserEvent)
  }
  if (message.channel === 'hbs:app-closing') {
    for (const call of pending.values()) call.reject(new Error('browser_owner_closed'))
    pending.clear()
    parent.postMessage({ channel: 'hbs:app-close-result', requestId: message.requestId, pending: [] }, '*')
  }
  if (typeof message.channel === 'string' && ['hbs:app-ready', 'hbs:app-context', 'hbs:ui-environment'].includes(message.channel)) {
    retained.set(message.channel, message)
    for (const listener of environmentListeners) listener(message)
  }
})
export function appRequest<T>(type: string, values: object): Promise<T> {
  const requestId = crypto.randomUUID()
  return new Promise<T>((resolve, reject) => {
    pending.set(requestId, { resolve: value => resolve(value as T), reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...values }, '*')
  })
}
export const browserClient: HbsBrowserClient = {
  request<M extends HbsBrowserMethod>(method: M, input: HbsBrowserMethods[M]['input']) {
    return appRequest<HbsBrowserMethods[M]['output']>('browser:request', { request: { method, input } })
  },
  subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
}
export function listenEnvironment(listener: (message: Record<string, unknown>) => void) {
  environmentListeners.add(listener)
  for (const message of retained.values()) queueMicrotask(() => { if (environmentListeners.has(listener)) listener(message) })
  return () => { environmentListeners.delete(listener) }
}
export function notify(input: { type: 'success' | 'error' | 'info'; message: string }) {
  void appRequest('workbench:action', { action: { type: 'notify', level: input.type, message: input.message } }).catch(() => {})
}
export function attachReference(input: { tabId: string; captureId?: string; annotationIds?: string[] }) {
  return appRequest('browser:attach-reference', { input, destination: 'main' })
}
