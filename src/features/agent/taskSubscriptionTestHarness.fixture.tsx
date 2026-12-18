// SPDX-License-Identifier: MPL-2.0
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { expect, vi } from 'vitest'
import { initialState, useWorkbenchStore } from '@/store'

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  return {
    promise: new Promise<T>((done) => { resolve = done }),
    resolve: (value: T) => resolve(value),
  }
}

export interface TaskSubscriptionHarness<TResponse, TEvent> {
  readonly api: ReturnType<typeof vi.fn>
  readonly unsubscribe: ReturnType<typeof vi.fn>
  readonly listeners: Set<(event: TEvent) => void>
  readonly container: HTMLDivElement
  render: (node: ReactNode) => Promise<void>
  paint: () => Promise<void>
  emit: (event: TEvent) => Promise<void>
  deferred: () => Deferred<TResponse>
  cleanup: () => Promise<void>
}

export function createTaskSubscriptionHarness<TResponse, TEvent>(options: {
  apiKey: string
  subscribeKey: string
}): TaskSubscriptionHarness<TResponse, TEvent> {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const listeners = new Set<(event: TEvent) => void>()
  const api = vi.fn()
  const unsubscribe = vi.fn()
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0

  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback)
    return frameId
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  vi.stubGlobal('workbench', {
    [options.apiKey]: api,
    [options.subscribeKey]: (listener: (event: TEvent) => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        unsubscribe()
      }
    },
  })
  useWorkbenchStore.setState({
    ...initialState,
    sessions: [
      { id: 'a', title: 'A', createdAt: 1, updatedAt: 1, messageCount: 0 },
      { id: 'b', title: 'B', createdAt: 1, updatedAt: 1, messageCount: 0 },
    ],
    currentSessionId: 'a',
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root: Root = createRoot(container)

  return {
    api,
    unsubscribe,
    listeners,
    container,
    render: (node: ReactNode) => act(async () => root.render(node)),
    paint: () => act(async () => {
      const pending = [...frames.values()]
      frames.clear()
      pending.forEach((callback) => callback(0))
    }),
    emit: (event: TEvent) => act(async () => {
      for (const listener of listeners) listener(event)
    }),
    deferred: () => createDeferred<TResponse>(),
    cleanup: async () => {
      await act(async () => root.unmount())
      container.remove()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    },
  }
}

export async function expectSharedSingleSessionRead<TResponse, TEvent>(options: {
  harness: TaskSubscriptionHarness<TResponse, TEvent>
  renderProbe: (sessionId: string) => ReactNode
  response: TResponse
  onLoaded?: () => void
}) {
  const { harness, renderProbe, response, onLoaded } = options
  const pending = harness.deferred()
  harness.api.mockReturnValueOnce(pending.promise)
  await harness.render(<>{renderProbe('a')}{renderProbe('a')}</>)
  expect(harness.api).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve(response))
  expect(harness.container.textContent).toBe('a:Alphaa:Alpha')
  onLoaded?.()
  expect(harness.listeners.size).toBe(1)
  await harness.render(renderProbe('a'))
  expect(harness.listeners.size).toBe(1)
}

export async function expectLatePreviousSessionDiscarded<TResponse, TEvent>(options: {
  harness: TaskSubscriptionHarness<TResponse, TEvent>
  renderProbe: (sessionId: string) => ReactNode
  staleResponse: TResponse
  activeResponse: TResponse
  onSettled?: () => void
}) {
  const { harness, renderProbe, staleResponse, activeResponse, onSettled } = options
  const a = harness.deferred()
  const b = harness.deferred()
  harness.api.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
  await harness.render(renderProbe('a'))
  await harness.render(renderProbe('b'))
  await act(async () => b.resolve(activeResponse))
  await act(async () => a.resolve(staleResponse))
  expect(harness.container.textContent).toBe('b:Beta')
  onSettled?.()
}
