// SPDX-License-Identifier: MPL-2.0
import type { HbsGitReviewClient, HbsGitReviewMethods } from '@hongbaoshu/frontend-api/plugin'
import type { DiffWorkbenchAction } from './environment'

const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
const listeners = new Set<(message: Record<string, unknown>) => void>()
const retained = new Map<string, Record<string, unknown>>()
window.addEventListener('message', event => {
  if (event.source !== parent || !event.data || typeof event.data !== 'object') return
  const message = event.data as Record<string, unknown>
  if (message.channel === 'hbs:app-result' && typeof message.requestId === 'string') {
    const call = pending.get(message.requestId); pending.delete(message.requestId)
    const result = message.result as { ok: boolean; value?: unknown; error?: { code: string; message: string } }
    if (result?.ok) call?.resolve(result.value)
    else call?.reject(Object.assign(new Error(result?.error?.message ?? 'Git request failed.'), { code: result?.error?.code }))
  }
  if (message.channel === 'hbs:app-closing') {
    for (const call of pending.values()) call.reject(new Error('git_review_owner_closed'))
    pending.clear()
    parent.postMessage({ channel: 'hbs:app-close-result', requestId: message.requestId, pending: [] }, '*')
  }
  if (typeof message.channel === 'string' && ['hbs:app-ready', 'hbs:app-context', 'hbs:ui-environment'].includes(message.channel)) {
    retained.set(message.channel, message)
    for (const listener of listeners) listener(message)
  }
})
function request(type: string, fields: object): Promise<unknown> {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...fields }, '*')
  })
}
export const gitReviewClient: HbsGitReviewClient = {
  request<M extends keyof HbsGitReviewMethods>(method: M, input: HbsGitReviewMethods[M]['input']) {
    return request('git-review:request', { request: { method, input } }) as Promise<HbsGitReviewMethods[M]['output']>
  },
}
export const workbenchAction = (action: DiffWorkbenchAction) => request('workbench:action', { action })
export function listenEnvironment(listener: (message: Record<string, unknown>) => void) {
  listeners.add(listener)
  for (const message of retained.values()) queueMicrotask(() => { if (listeners.has(listener)) listener(message) })
  return () => { listeners.delete(listener) }
}
