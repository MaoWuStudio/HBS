// SPDX-License-Identifier: Apache-2.0
import type { HbsPluginJson } from './plugin.js'

/** Optional contribution of the current app document. Never grants file or desktop access. */
export type HbsRuntimeAction = 'inspect' | 'frame' | 'pause' | 'resume' | 'reset' | 'step' | 'seek'
  | 'speed' | 'input' | 'pick' | 'loadScene' | 'checkpoint' | 'restore' | 'cancel'

export interface HbsRuntimePresentation {
  readonly title: string
  readonly phase: 'ready' | 'running' | 'paused' | 'waiting' | 'failed' | 'settled'
  readonly actions: readonly HbsRuntimeAction[]
  readonly detail?: string
  readonly progress?: number
  /** Current local preview. Inline PNG, JPEG or WebP only. */
  readonly preview?: string
  readonly scenes?: readonly string[]
  readonly checkpoints?: readonly string[]
}

export interface HbsRuntimeCommand {
  readonly id: string
  readonly action: HbsRuntimeAction
  readonly args: Readonly<Record<string, HbsPluginJson>>
}

export type HbsRuntimePreviewRequest =
  | { type: 'runtime-preview:update'; value: HbsRuntimePresentation; destination?: 'main' | 'side' }
  | { type: 'runtime-preview:reply'; id: string; value?: HbsPluginJson; error?: string }
  | { type: 'runtime-preview:close' }

export interface HbsRuntimePreviewReceipt { readonly published: boolean }

export type HbsRuntimeHandlers = Partial<Record<HbsRuntimeAction,
  (args: HbsRuntimeCommand['args']) => HbsPluginJson | void | Promise<HbsPluginJson | void>>>

/** Provide the app's existing authenticated request/event transport. This helper has no global listeners. */
export interface HbsRuntimeTransport {
  request: (request: HbsRuntimePreviewRequest) => Promise<HbsRuntimePreviewReceipt>
  subscribe: (receive: (command: HbsRuntimeCommand) => void) => () => void
}

export async function registerRuntimePreview(
  transport: HbsRuntimeTransport,
  initial: Omit<HbsRuntimePresentation, 'actions'>,
  handlers: HbsRuntimeHandlers,
  destination: 'main' | 'side' = 'main',
) {
  let active = true
  const callbacks = { ...handlers }
  const actions = (Object.keys(callbacks) as HbsRuntimeAction[]).filter(key => typeof callbacks[key] === 'function')
  let state: HbsRuntimePresentation = { ...initial, actions }
  const send = () => transport.request({ type: 'runtime-preview:update', destination, value: state })
  const unsubscribe = transport.subscribe(command => {
    const callback = actions.includes(command.action) ? callbacks[command.action] : undefined
    if (!active || !callback) return
    void Promise.resolve().then(() => active ? callback(command.args) : undefined).then(
      value => active ? transport.request({ type: 'runtime-preview:reply', id: command.id, value: value ?? null }) : undefined,
      error => active ? transport.request({ type: 'runtime-preview:reply', id: command.id, error: String(error) }) : undefined,
    ).catch(() => { /* Closing an app also retires pending commands at the host. */ })
  })
  try {
    if (!(await send()).published) throw new Error('runtime_unavailable')
  } catch (error) {
    active = false
    unsubscribe()
    throw error
  }
  return {
    update(patch: Partial<Omit<HbsRuntimePresentation, 'actions'>>) {
      if (!active) throw new Error('runtime_retired')
      state = { ...state, ...patch, actions }
      return send()
    },
    async close() {
      if (!active) return
      active = false
      unsubscribe()
      await transport.request({ type: 'runtime-preview:close' })
    },
  }
}
