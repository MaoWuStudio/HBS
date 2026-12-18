// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { isJsonData, plain, runtimeChannels, type RuntimeQuery } from '@shared/gen-ui/runtimePreview'

type Pending = { finish: (value?: unknown, error?: string) => void }
const requests = new Map<string, Pending>()
let current: WebContents | undefined
let inspectableSessions = new Set<string>()

export function hasInspectableRuntime(sessionId: string) {
  return inspectableSessions.has(sessionId) && !!current && !current.isDestroyed()
}

function retire() {
  const previous = current
  current = undefined
  inspectableSessions.clear()
  previous?.off('destroyed', retire)
  previous?.off('render-process-gone', retire)
  previous?.off('did-navigate', retire)
  for (const request of requests.values()) request.finish(undefined, 'runtime_retired')
}

/** Only the pinned workbench renderer may subscribe or answer. No replay on renderer teardown. */
export function setRuntimeRenderer(sender: WebContents, active: unknown) {
  if (active === true) {
    if (sender === current) return
    retire()
    current = sender
    sender.once('destroyed', retire)
    sender.once('render-process-gone', retire)
    sender.once('did-navigate', retire)
  } else if (sender === current && active === false) retire()
  else if (sender === current && plain(active) && Array.isArray(active.sessionIds)
    && active.sessionIds.every(id => typeof id === 'string' && id.trim())) {
    inspectableSessions = new Set(active.sessionIds)
  }
}
export function acceptRuntimeReply(sender: WebContents, raw: unknown) {
  if (sender !== current || !plain(raw) || typeof raw.id !== 'string') return
  requests.get(raw.id)?.finish(raw.value, typeof raw.error === 'string' ? raw.error : undefined)
}

export async function requestRuntime(query: RuntimeQuery, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted()
  const sender = current
  if (!sender || sender.isDestroyed()) {
    if (!query.target) return []
    throw new Error('runtime_unavailable')
  }
  return new Promise((resolve, reject) => {
    const id = randomUUID()
    function abort() {
      finish(undefined, 'runtime_cancelled')
      if (current === sender && sender && !sender.isDestroyed()) {
        try { sender.send(runtimeChannels.abort, id) } catch { /* renderer already left */ }
      }
    }
    function finish(value?: unknown, error?: string) {
      if (!requests.delete(id)) return
      signal.removeEventListener('abort', abort)
      if (error) { reject(new Error(error)); return }
      try {
        if (!isJsonData(value)) throw new Error('runtime_result_invalid')
        resolve(value)
      } catch (failure) { reject(failure) }
    }
    requests.set(id, { finish })
    signal.addEventListener('abort', abort, { once: true })
    try { sender.send(runtimeChannels.request, { ...query, id }) }
    catch { finish(undefined, 'runtime_unavailable') }
  })
}
