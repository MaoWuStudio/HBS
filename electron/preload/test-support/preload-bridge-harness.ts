// SPDX-License-Identifier: MPL-2.0
import { vi } from 'vitest'
import type { WorkbenchApi } from '../../preload'

export type PreloadRendererListener = (event: object, ...args: unknown[]) => void

export interface PreloadBridgeHarness {
  readonly api: WorkbenchApi
  readonly exposed: Map<string, unknown>
  readonly invoke: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>
  readonly send: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>
  readonly on: ReturnType<typeof vi.fn<(channel: string, listener: PreloadRendererListener) => void>>
  readonly removeListener: ReturnType<typeof vi.fn<(channel: string, listener: PreloadRendererListener) => void>>
  readonly listeners: Map<string, PreloadRendererListener[]>
  emit: (channel: string, ...args: unknown[]) => void
  getListeners: (channel: string) => readonly PreloadRendererListener[]
}

export async function loadPreloadBridge(): Promise<PreloadBridgeHarness> {
  vi.resetModules()

  const exposed = new Map<string, unknown>()
  const listeners = new Map<string, PreloadRendererListener[]>()
  const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined)
  const send = vi.fn<(...args: unknown[]) => void>()
  const on = vi.fn((channel: string, listener: PreloadRendererListener) => {
    const registered = listeners.get(channel) ?? []
    registered.push(listener)
    listeners.set(channel, registered)
  })
  const removeListener = vi.fn((channel: string, listener: PreloadRendererListener) => {
    const registered = listeners.get(channel)
    if (!registered) return
    listeners.set(channel, registered.filter((candidate) => candidate !== listener))
  })

  vi.doMock('electron', () => ({
    contextBridge: {
      exposeInMainWorld: vi.fn((name: string, api: unknown) => {
        exposed.set(name, api)
      }),
    },
    ipcRenderer: {
      invoke,
      send,
      on,
      removeListener,
    },
    webUtils: {
      getPathForFile: vi.fn(() => ''),
    },
  }))

  await import('../../preload')

  const workbench = exposed.get('workbench')
  if (!workbench || typeof workbench !== 'object') {
    throw new Error('workbench preload bridge was not exposed')
  }

  return {
    api: workbench as WorkbenchApi,
    exposed,
    invoke,
    send,
    on,
    removeListener,
    listeners,
    emit(channel: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(channel) ?? [])]) {
        listener(Object.freeze({ kind: 'ipc-renderer-event' }), ...args)
      }
    },
    getListeners(channel: string) {
      return listeners.get(channel) ?? []
    },
  }
}
