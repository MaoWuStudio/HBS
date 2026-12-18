// SPDX-License-Identifier: MPL-2.0
import type { HbsDocumentsMethod, HbsDocumentsMethods } from '@hongbaoshu/frontend-api/experimental'

const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
const listeners = new Set<(event: Record<string, unknown>) => void>()
let readyValue: Record<string, unknown> | undefined
let environmentValue: Record<string, unknown> | undefined
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}
window.addEventListener('message', event => {
  if (event.source !== parent || !isPlainObject(event.data)) return
  const message = event.data
  if (message.channel === 'hbs:app-result' && typeof message.requestId === 'string') {
    const call = pending.get(message.requestId); pending.delete(message.requestId)
    if (!isPlainObject(message.result) || typeof message.result.ok !== 'boolean') {
      call?.reject(new Error('Invalid documents bridge result payload'))
    } else if (message.result.ok) {
      call?.resolve(message.result.value)
    } else {
      const errObj = isPlainObject(message.result.error) ? message.result.error : {}
      const errMessage = typeof errObj.message === 'string' && errObj.message ? errObj.message : 'Documents request failed'
      const errCode = typeof errObj.code === 'string' ? errObj.code : undefined
      call?.reject(Object.assign(new Error(errMessage), errCode ? { code: errCode } : {}))
    }
  }
  if (message.channel === 'hbs:app-ready') readyValue = message
  if (message.channel === 'hbs:ui-environment') environmentValue = message
  for (const listener of listeners) listener(message)
})
export function appRequest<T>(type: string, values: Record<string, unknown> = {}): Promise<T> {
  const requestId = crypto.randomUUID()
  return new Promise<T>((resolve, reject) => {
    pending.set(requestId, { resolve: value => resolve(value as T), reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...values }, '*')
  })
}
export function documents<M extends HbsDocumentsMethod>(method: M, input: HbsDocumentsMethods[M]['input']) {
  return appRequest<HbsDocumentsMethods[M]['output']>('documents:request', { request: { method, input } })
}
export function listen(listener: (event: Record<string, unknown>) => void) {
  listeners.add(listener)
  if (readyValue) queueMicrotask(() => listener(readyValue!))
  if (environmentValue) queueMicrotask(() => listener(environmentValue!))
  return () => { listeners.delete(listener) }
}
