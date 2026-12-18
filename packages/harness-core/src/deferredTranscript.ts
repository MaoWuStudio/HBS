// SPDX-License-Identifier: MPL-2.0
import { registerLazyJsonProjection, type JsonObject } from './json.js'
import type { HarnessNestedToolSource } from './nestedTools.js'
import type { HarnessContentPart, HarnessMessage, HarnessModelMessage, HarnessSessionSnapshot, HarnessToolCall } from './types.js'

/** Structural facts from a previously validated immutable message. */
export interface HarnessDeferredMessageShape extends Pick<HarnessMessage,
  'id' | 'role' | 'createdAt' | 'delivery' | 'modelVisibility' | 'toolResult'> {
  readonly keys: readonly (keyof HarnessMessage)[]
  readonly modelVisible: boolean
  readonly toolCalls?: readonly Pick<HarnessToolCall, 'id' | 'name' | 'async'>[]
  readonly nestedSource?: Readonly<HarnessNestedToolSource>
}

interface DeferredMessage {
  readonly shape: HarnessDeferredMessageShape
  readonly toolImageProjection?: readonly HarnessContentPart[]
  readonly read: () => HarnessMessage
}

const deferredMessages = new WeakMap<object, DeferredMessage>()

export function deferredMessage(value: unknown): DeferredMessage | undefined {
  return typeof value === 'object' && value !== null ? deferredMessages.get(value) : undefined
}

// Projection is synchronous. Never leave a turn's collector installed across an await.
let activeProjection: { previous: ReadonlyMap<object, HarnessMessage>; next: Map<object, HarnessMessage> } | undefined

export class DeferredProjectionLease {
  private retained = new Map<object, HarnessMessage>()
  private projections = new WeakMap<HarnessSessionSnapshot, WeakRef<readonly HarnessModelMessage[]>>()
  project(session: HarnessSessionSnapshot, project: () => readonly HarnessModelMessage[]): readonly HarnessModelMessage[] {
    const cached = this.projections.get(session)?.deref()
    if (cached) return cached
    const outer = activeProjection
    const next = new Map<object, HarnessMessage>()
    activeProjection = { previous: this.retained, next }
    try {
      const messages = project()
      this.projections.set(session, new WeakRef(messages))
      return messages
    } finally { this.retained = next; activeProjection = outer }
  }

  clear(): void {
    this.retained.clear()
    this.projections = new WeakMap()
  }
}

/** Internal constructor used after the session codec validates `shape` and wraps `load`. */
export function bindHarnessDeferredMessage(
  shape: HarnessDeferredMessageShape,
  load: () => HarnessMessage,
  toolImageProjection?: readonly HarnessContentPart[],
): HarnessMessage {
  let cached: WeakRef<HarnessMessage> | undefined
  const read = () => {
    const retained = activeProjection?.previous.get(message) ?? activeProjection?.next.get(message) ?? cached?.deref()
    if (retained) {
      activeProjection?.next.set(message, retained)
      return retained
    }
    const loaded = load()
    activeProjection?.next.set(message, loaded)
    cached = new WeakRef(loaded)
    return loaded
  }
  const message: Record<string, unknown> = {}
  for (const key of shape.keys) {
    const descriptor = key === 'id' || key === 'role' || key === 'createdAt'
      || key === 'delivery' || key === 'modelVisibility' || key === 'toolResult'
      ? { value: shape[key] }
      : { get: () => read()[key] }
    Object.defineProperty(message, key, { ...descriptor, enumerable: true })
  }
  registerLazyJsonProjection(message, () => read() as unknown as JsonObject)
  deferredMessages.set(message, { shape, read, ...(toolImageProjection ? { toolImageProjection } : {}) })
  return message as unknown as HarnessMessage
}
