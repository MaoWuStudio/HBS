// SPDX-License-Identifier: MPL-2.0
import type { BackgroundStore } from './background-store'

export const running = new Map<string, { db: BackgroundStore; binding: string; controller: AbortController }>()
export const waiting = new Map<string, { db: BackgroundStore; binding: string; timer: NodeJS.Timeout }>()

export function stop(id: string) {
  clearTimeout(waiting.get(id)?.timer)
  waiting.delete(id)
  running.get(id)?.controller.abort()
  running.delete(id)
}

export function abortBinding(db: BackgroundStore, binding?: string) {
  for (const [id, entry] of [...running, ...waiting]) {
    if (entry.db === db && (binding === undefined || entry.binding === binding)) stop(id)
  }
}
