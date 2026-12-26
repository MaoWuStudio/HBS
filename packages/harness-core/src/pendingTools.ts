// SPDX-License-Identifier: MPL-2.0
import type { HarnessMessage, HarnessModelEvent, HarnessToolCall, HarnessToolResult, JsonObject } from './types.js'
import type { HarnessModelTurnLease, HarnessToolLoop } from './toolLoop.js'
import { deferredMessage } from './deferredTranscript.js'
import { createLinkedAbortController, HarnessAbortError } from './runtimeServices.js'

export type PendingToolEvent =
  | Readonly<{ type: 'tool_progress'; callId: string; progress: JsonObject; modelTurn: number; parentCallId?: string }>
  | Readonly<{ type: 'tools_waiting'; callIds: readonly string[] }>
  | Readonly<{ type: 'assistant_message'; text: string }>
  | Readonly<{ type: 'tool_call'; call: HarnessToolCall; parentCallId: string; modelTurn: number }>
  | Readonly<{ type: 'tool_result'; call: HarnessToolCall; result: HarnessToolResult; executed: boolean; parentCallId?: string; modelTurn: number }>

/** Execution can overlap sampling; only the runtime consuming this queue writes history. */
interface ReadyEvent { event: PendingToolEvent; next?: ReadyEvent }

export class PendingTools {
  private first: ReadyEvent | undefined
  private last: ReadyEvent | undefined
  private readonly progressByTurn = new Map<number, Map<string, ReadyEvent>>()
  private readonly active = new Map<string, boolean>()
  private blockingCalls = 0
  private sampledAsyncIds: string[] = []
  private canHoldWait = false
  private readonly asyncCalls = new Map<string, () => HarnessToolCall>()
  private readonly batches = new Set<Promise<unknown>>()
  private readonly listeners = new Set<() => void>()
  private failure: unknown
  private inputRevision = 0
  private pendingInput = false
  private readonly acknowledgements = new Map<PendingToolEvent, { resolve: () => void; reject: (error: unknown) => void }>()

  get pendingIds(): readonly string[] { return [...this.active.keys()] }
  get hasBlocking(): boolean { return this.blockingCalls > 0 }
  get hasReady(): boolean { return this.first !== undefined || this.failure !== undefined }
  get running(): boolean { return this.batches.size > 0 }

  notify = (): void => { for (const listener of this.listeners) listener() }
  steer = (): void => { this.inputRevision++; this.pendingInput = true; this.notify() }
  inputPresented(): void { this.pendingInput = false }

  snapshotPendingCalls(): void {
    this.sampledAsyncIds = [...this.active].filter(([, async]) => async).map(([id]) => id)
  }

  private enqueue(event: PendingToolEvent): ReadyEvent {
    const item: ReadyEvent = { event }
    if (this.last) this.last.next = item
    else this.first = item
    this.last = item
    return item
  }

  reportProgress(event: Extract<PendingToolEvent, { type: 'tool_progress' }>): void {
    let calls = this.progressByTurn.get(event.modelTurn)
    if (!calls) {
      calls = new Map()
      this.progressByTurn.set(event.modelTurn, calls)
    }
    const item = calls.get(event.callId)
    if (item) item.event = event
    else calls.set(event.callId, this.enqueue(event))
    this.notify()
  }

  retainHistory(messages: readonly HarnessMessage[]): void {
    for (const message of messages) {
      const deferred = deferredMessage(message)
      for (const [index, call] of (deferred ? deferred.shape.toolCalls : message.toolCalls)?.entries() ?? []) {
        if (call.async) this.asyncCalls.set(call.id, () => message.toolCalls![index]!)
      }
    }
  }

  push(event: Exclude<PendingToolEvent, { type: 'tool_progress' }>): Promise<void> {
    const committed = new Promise<void>((resolve, reject) => this.acknowledgements.set(event, { resolve, reject }))
    this.enqueue(event); this.notify()
    return committed
  }

  acknowledge(event: PendingToolEvent, error?: unknown): void {
    const receipt = this.acknowledgements.get(event)
    this.acknowledgements.delete(event)
    if (error) receipt?.reject(error)
    else receipt?.resolve()
  }

  abandon(error: unknown): void {
    for (const receipt of this.acknowledgements.values()) receipt.reject(error)
    this.acknowledgements.clear()
  }

  shift(): PendingToolEvent | undefined {
    const item = this.first
    if (item) {
      this.first = item.next
      if (!this.first) this.last = undefined
      const event = item.event
      if (event.type === 'tool_progress') {
        const calls = this.progressByTurn.get(event.modelTurn)!
        calls.delete(event.callId)
        if (calls.size === 0) this.progressByTurn.delete(event.modelTurn)
      }
      return event
    }
    if (this.failure) {
      const failure = this.failure
      this.failure = undefined
      throw failure
    }
    return undefined
  }

  start(loop: HarnessToolLoop, lease: HarnessModelTurnLease, calls: readonly HarnessToolCall[], serverWorkPending = false,
    namedOverlap?: ReadonlySet<string>): void {
    this.canHoldWait = calls.length === 1 && !serverWorkPending
    for (const call of calls) {
      if (this.active.has(call.id)) throw new Error(`Tool call ${call.id} is already pending.`)
      const handle = call.arguments?.task_handle
      const overlap = call.async === true && (!namedOverlap?.has(call.name) || (typeof handle === 'string' && !!handle.trim()))
      this.active.set(call.id, overlap)
      if (!overlap) this.blockingCalls++
      if (call.async) this.asyncCalls.set(call.id, () => call)
    }
    const batch = loop.acceptToolCalls(lease, calls, async settlement => {
      await this.push({ type: 'tool_result', ...settlement, modelTurn: lease.modelTurn })
      if (this.active.get(settlement.call.id) === false) this.blockingCalls--
      this.active.delete(settlement.call.id)
      this.notify()
    })
    this.batches.add(batch)
    void batch.then(() => { this.batches.delete(batch); this.notify() }, error => {
      this.batches.delete(batch); this.failure = error; this.notify()
    })
  }

  async waitForTools(handles: readonly string[] | undefined, signal: AbortSignal,
    options?: Readonly<{ until: 'first'; timeoutSeconds?: number }>,
  ): Promise<Readonly<{ status: 'completed' | 'interrupted'; callIds: readonly string[] }>> {
    const inputRevision = this.inputRevision
    let ids: string[]
    if (handles) {
      const requested = new Set(handles)
      const matches = new Map<string, string | null>()
      if (requested.size) {
        for (const read of this.asyncCalls.values()) {
          const call = read()
          const handle = call.arguments?.task_handle
          if (typeof handle === 'string' && requested.has(handle)) matches.set(handle, matches.has(handle) ? null : call.id)
        }
      }
      ids = handles.map(handle => {
        const id = matches.get(handle)
        if (id == null) throw new Error(`Task handle ${JSON.stringify(handle)} is unknown or ambiguous. Use a unique handle from an earlier async tool call.`)
        return id
      })
    } else if (options?.until === 'first') {
      ids = this.sampledAsyncIds
    } else {
      ids = Array.from(this.asyncCalls.keys()).filter(id => this.active.has(id))
    }
    if (new Set(ids).size !== ids.length) throw new Error('Task handles must be distinct.')
    const first = options?.until === 'first'
    const waiting = () => first ? ids.length > 0 && ids.every(id => this.active.has(id)) : ids.some(id => this.active.has(id))
    if (!waiting()) return { status: 'completed', callIds: ids }
    if (this.pendingInput || (first && !this.canHoldWait)) return { status: 'interrupted', callIds: ids }
    const deadline = options?.timeoutSeconds === undefined ? undefined : Date.now() + options.timeoutSeconds * 1000
    await this.push({ type: 'tools_waiting', callIds: ids })
    while (waiting()) {
      if (signal.aborted) throw new DOMException('Tool wait cancelled.', 'AbortError')
      if (this.inputRevision !== inputRevision || (deadline !== undefined && Date.now() >= deadline)) {
        return { status: 'interrupted', callIds: ids }
      }
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); unsubscribe(); signal.removeEventListener('abort', finish); resolve() }
        const timer = deadline === undefined ? undefined : setTimeout(finish, Math.min(2_147_483_647, deadline - Date.now()))
        const unsubscribe = this.subscribe(finish)
        signal.addEventListener('abort', finish, { once: true })
      })
    }
    return { status: 'completed', callIds: ids }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async wait(signal?: AbortSignal): Promise<void> {
    if (this.hasReady || this.failure || signal?.aborted) return
    await new Promise<void>(resolve => {
      const finish = () => { unsubscribe(); signal?.removeEventListener('abort', finish); resolve() }
      const unsubscribe = this.subscribe(finish)
      signal?.addEventListener('abort', finish, { once: true })
      if (signal?.aborted) finish()
    })
  }

  async *during(
    openStream: (signal: AbortSignal) => AsyncIterable<HarnessModelEvent>,
    parentSignal: AbortSignal,
    checkpointAt: () => number | undefined,
  ): AsyncGenerator<
    { kind: 'model'; event: HarnessModelEvent } | { kind: 'tool'; event: PendingToolEvent } | { kind: 'checkpoint' }
  > {
    const sample = createLinkedAbortController([parentSignal])
    const iterator = openStream(sample.controller.signal)[Symbol.asyncIterator]()
    // A tool event may suspend the consumer while a model read is outstanding.
    // Observe its rejection immediately, including during iterator shutdown.
    const read = () => iterator.next().then(value => ({ value }), (error: unknown) => ({ error }))
    let next = read()
    const closeRead = async () => {
      sample.controller.abort()
      await iterator.return?.()
      const result = await next
      if ('error' in result && !(result.error instanceof HarnessAbortError)) throw result.error
    }
    let finished = false
    try {
      while (true) {
        let wake!: () => void
        const notification = new Promise<'tools'>(resolve => { wake = () => resolve('tools') })
        const unsubscribe = this.subscribe(wake)
        try {
          let event: PendingToolEvent | undefined
          while ((event = this.shift())) yield { kind: 'tool', event }
          const deadline = checkpointAt()
          let timer: ReturnType<typeof setTimeout> | undefined
          const result = await (deadline === undefined
            ? Promise.race([next, notification])
            : Promise.race([next, notification, new Promise<'checkpoint'>(resolve => {
                timer = setTimeout(() => resolve('checkpoint'), Math.max(0, deadline - Date.now()))
              })])).finally(() => { if (timer !== undefined) clearTimeout(timer) })
          if (result === 'tools') continue
          if (result === 'checkpoint') { yield { kind: 'checkpoint' }; continue }
          if ('error' in result) throw result.error
          if (result.value.done) { finished = true; return }
          yield { kind: 'model', event: result.value.value }
          next = read()
        } finally { unsubscribe() }
      }
    } finally {
      try {
        if (!finished) await closeRead()
      } finally { sample.dispose() }
    }
  }
}
