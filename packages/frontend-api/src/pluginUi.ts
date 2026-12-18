// SPDX-License-Identifier: Apache-2.0
/** Optional, document-local UI. No React import or cross-frame DOM access. */
export type HbsPluginUiModule = 'controls' | 'calendar' | 'prediction'
export interface HbsPredictionView {
  /** Empty mount above the editor. Inline for an existing status row or floating over the conversation. */
  mount: HTMLElement
  floating?: boolean
  text: string
  start: number
  end: number
  index: number
  count: number
  labels: Record<'accept' | 'dismiss' | 'previous' | 'next' | 'collapse' | 'resume' | 'return' | 'preview' | 'more', string>
  cycle(step: -1 | 1): void
  accept(): void
  dismiss(): void
  actions?: Partial<Record<'history' | 'bookmark' | 'reroll', { label: string; run(): void }>>
}
export type HbsPluginUi = Readonly<{
  version: 1
  modules: readonly HbsPluginUiModule[]
  services: readonly ('confirm' | 'notify' | 'model-picker' | 'command-picker')[]
}>
export type HbsPluginUiRequest =
  | import('./commandPicker.js').HbsCommandPickerRequest
  | import('./modelPicker.js').HbsModelPickerRequest
  | { type: 'ui:confirm'; title: string; body: string; label?: string; tone?: 'primary' | 'danger' }
  | { type: 'ui:notify'; message: string; tone?: 'info' | 'success' | 'warning' | 'error' }

export interface HbsPluginUiModules {
  prediction: {
    mountPrediction(input: HTMLTextAreaElement, view: HbsPredictionView): () => void
    /** Local preview only. Returns the current suffix and compatible indices without touching the real draft. */
    matchPredictionDraft?(base: string, value: string, choices: readonly string[], selected: number, continuation: boolean): {
      suffix: string
      indices: number[]
    } | null
  }
  controls: {
    enhanceSearch(input: HTMLInputElement, options: { clearLabel: string }): () => void
    enhanceSelect(select: HTMLSelectElement, options?: { searchLabel: string; emptyLabel: string }): () => void
  }
  calendar: {
    /** timeZone resolves the time-only picker’s Now shortcut. Stored values remain local clock strings. */
    enhanceDateField(input: HTMLInputElement, options?: { end?: HTMLInputElement; locale?: string; timeZone?: () => string | undefined }): () => void
  }
}

const pending = new Map<HbsPluginUiModule, Promise<HbsPluginUiModules[HbsPluginUiModule]>>()

/** Load only the requested v1 bundle from the active document's Host. Call after app-ready. */
export async function loadPluginUi<K extends HbsPluginUiModule>(
  ui: HbsPluginUi | undefined, name: K, importModule: (hostUrl: string) => Promise<unknown>,
): Promise<HbsPluginUiModules[K]> {
  if (ui?.version !== 1 || (name !== 'controls' && name !== 'calendar' && name !== 'prediction') || !ui.modules.includes(name)) {
    throw new Error('This Host does not provide the requested UI module.')
  }
  const prior = pending.get(name)
  if (prior) return prior as Promise<HbsPluginUiModules[K]>
  const root = new URL('/__hbs-ui/v1/', document.baseURI)
  if (root.protocol !== 'hbs-extension:') throw new Error('UI modules require an installed plugin document.')
  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = new URL(name + '.css', root).href
  const css = new Promise<void>((resolve, reject) => {
    style.onload = () => resolve()
    style.onerror = () => reject(new Error('Unable to load Host UI styles.'))
  })
  const href = new URL(name + '.mjs', root).href
  const module = Promise.all([css, Promise.resolve().then(() => importModule(href))]).then(([, api]) => {
    if (!api || typeof api !== 'object' || (name === 'prediction'
      ? !('mountPrediction' in api) || typeof api.mountPrediction !== 'function'
      : name === 'calendar'
      ? !('enhanceDateField' in api) || typeof api.enhanceDateField !== 'function'
      : !('enhanceSearch' in api) || typeof api.enhanceSearch !== 'function'
        || !('enhanceSelect' in api) || typeof api.enhanceSelect !== 'function')) {
      throw new Error('Invalid Host UI module.')
    }
    return api as HbsPluginUiModules[K]
  }).catch((error: unknown) => {
    style.remove()
    pending.delete(name)
    throw error
  })
  pending.set(name, module)
  document.head.append(style)
  return module
}
