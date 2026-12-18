// SPDX-License-Identifier: MPL-2.0
import {
  createHarnessCore as createBaseHarnessCore,
  createInMemoryHarnessStorage,
  type CreateHarnessCoreOptions,
  type HarnessCore,
  type HarnessEvent,
  type HarnessMessage,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelMessage,
  type HarnessModelRequest,
  type HarnessRuntimeServices,
  type HarnessSessionSnapshot,
  type HarnessStorage,
} from '../../src/index.js'
import { APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR } from './inputTokenEstimatorFixture.js'

export const text = (value: string) => ({ type: 'text' as const, text: value })

export function createApproxHarnessCore(options: Readonly<CreateHarnessCoreOptions>): HarnessCore {
  return createBaseHarnessCore({
    inputTokenEstimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
    ...options,
  })
}

export function contentText(
  message: Pick<HarnessMessage | HarnessModelMessage, 'content'>,
): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

export async function collectEvents(
  events: AsyncIterable<HarnessEvent>,
  observed: HarnessEvent[] = [],
): Promise<HarnessEvent[]> {
  for await (const event of events) observed.push(event)
  return observed
}

export function eventTypes(events: readonly HarnessEvent[]): HarnessEvent['type'][] {
  return events.map((event) => event.type)
}

export async function nextEvent(iterator: AsyncIterator<HarnessEvent>): Promise<HarnessEvent> {
  const next = await iterator.next()
  if (next.done) throw new Error('Harness event stream ended unexpectedly.')
  return next.value
}

export async function returnIterator(
  iterator: AsyncIterator<HarnessEvent>,
): Promise<IteratorResult<HarnessEvent>> {
  if (!iterator.return) throw new Error('Harness event iterator has no return method.')
  return iterator.return()
}

export interface Deferred<T = void> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

export async function within<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(
      `Operation did not settle within ${milliseconds}ms.`,
    )), milliseconds)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function providerAbortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

export function asIterable(
  iterator: AsyncIterator<HarnessModelEvent>,
): AsyncIterable<HarnessModelEvent> {
  return { [Symbol.asyncIterator]: () => iterator }
}

export function eventIterable(
  events: readonly HarnessModelEvent[],
): AsyncIterable<HarnessModelEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event
    },
  }
}

export function deterministicRuntimeServices(options?: Readonly<{
  prefix?: string
  startTimestamp?: number
  sleeps?: number[]
}>): HarnessRuntimeServices {
  let now = options?.startTimestamp ?? 1_000
  const ids = { runtime: 0, message: 0, turn: 0, compaction: 0 }
  const prefix = options?.prefix
  return {
    now: () => {
      now += 1
      return now
    },
    createId: (kind) => {
      ids[kind] += 1
      return prefix ? `${prefix}-${kind}-${ids[kind]}` : `${kind}-${ids[kind]}`
    },
    sleep: async (milliseconds, signal) => {
      options?.sleeps?.push(milliseconds)
      if (signal.aborted) {
        throw providerAbortError('sleep cancelled')
      }
    },
  }
}

export function scriptedModel(
  scripts: readonly (readonly HarnessModelEvent[])[],
): Readonly<{ model: HarnessModel; requests: HarnessModelRequest[] }> {
  const requests: HarnessModelRequest[] = []
  return {
    requests,
    model: {
      async *stream(request) {
        const script = scripts[requests.length]
        requests.push(request)
        if (!script) throw new Error(`Unexpected model request ${requests.length}.`)
        for (const event of script) yield event
      },
    },
  }
}

export function textModel(outputs: readonly string[]): Readonly<{
  model: HarnessModel
  requests: HarnessModelRequest[]
}> {
  const requests: HarnessModelRequest[] = []
  const model: HarnessModel = {
    async *stream(request): AsyncIterable<HarnessModelEvent> {
      const output = outputs[requests.length]
      requests.push(request)
      if (output === undefined) throw new Error('Unexpected normal model request.')
      yield { type: 'text_delta', delta: output }
      yield { type: 'done', finishReason: 'stop' }
    },
  }
  return { model, requests }
}

export class RecordingStorage implements HarnessStorage {
  readonly delegate = createInMemoryHarnessStorage()
  readonly saves: Array<Readonly<{
    snapshot: HarnessSessionSnapshot
    expectedRevision: number | null
  }>> = []

  async load(sessionId: string): Promise<HarnessSessionSnapshot | null> {
    return this.delegate.load(sessionId)
  }

  async save(snapshot: HarnessSessionSnapshot, expectedRevision: number | null): Promise<void> {
    this.saves.push({ snapshot, expectedRevision })
    await this.delegate.save(snapshot, expectedRevision)
  }

  async delete(sessionId: string, expectedRevision: number): Promise<void> {
    await this.delegate.delete(sessionId, expectedRevision)
  }

  async list(): Promise<readonly HarnessSessionSnapshot[]> {
    return this.delegate.list()
  }
}

export class FailNextSaveStorage implements HarnessStorage {
  private readonly delegate = createInMemoryHarnessStorage()
  private failNext = false

  failNextSave(): void {
    this.failNext = true
  }

  async load(sessionId: string): Promise<HarnessSessionSnapshot | null> {
    return this.delegate.load(sessionId)
  }

  async save(snapshot: HarnessSessionSnapshot, expectedRevision: number | null): Promise<void> {
    if (this.failNext) {
      this.failNext = false
      throw new Error('injected storage write failure')
    }
    await this.delegate.save(snapshot, expectedRevision)
  }

  async delete(sessionId: string, expectedRevision: number): Promise<void> {
    await this.delegate.delete(sessionId, expectedRevision)
  }

  async list(): Promise<readonly HarnessSessionSnapshot[]> {
    return this.delegate.list()
  }
}

export function persistedMessage(
  id: string,
  role: HarnessMessage['role'],
  value: string,
  extra: Partial<HarnessMessage> = {},
): HarnessMessage {
  return Object.freeze({
    id,
    role,
    content: Object.freeze([text(value)]),
    createdAt: Number(id.replace(/\D/g, '')) || 1,
    ...extra,
  })
}

export function persistedSession(
  id: string,
  messages: readonly HarnessMessage[],
  contextCheckpoints: HarnessSessionSnapshot['contextCheckpoints'] = [],
  turns: HarnessSessionSnapshot['turns'] = [],
): HarnessSessionSnapshot {
  return Object.freeze({
    schemaVersion: 1,
    id,
    revision: 0,
    createdAt: 1,
    updatedAt: 1,
    messages: Object.freeze([...messages]),
    turns: Object.freeze([...turns]),
    contextCheckpoints: Object.freeze([...contextCheckpoints]),
  })
}

export function requireSession(
  session: HarnessSessionSnapshot | null,
): HarnessSessionSnapshot {
  if (!session) throw new Error('Expected a persisted session.')
  return session
}
