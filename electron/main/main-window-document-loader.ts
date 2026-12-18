// SPDX-License-Identifier: MPL-2.0
export type MainWindowDocumentTarget = Readonly<
  | { kind: 'url'; value: string }
  | { kind: 'file'; value: string }
>

export interface MainWindowDocumentLoader {
  isDestroyed(): boolean
  loadURL(url: string): Promise<unknown>
  loadFile(filePath: string): Promise<unknown>
}

export type MainWindowDocumentLoadResult =
  | Readonly<{ status: 'loaded' }>
  | Readonly<{ status: 'fallback_loaded' }>
  | Readonly<{ status: 'window_destroyed' }>
  | Readonly<{ status: 'fallback_failed' }>

export async function loadMainWindowDocument(input: Readonly<{
  window: MainWindowDocumentLoader
  target: MainWindowDocumentTarget
  fallbackUrl: string
  onLoadFailure?: (error: unknown) => void
}>): Promise<MainWindowDocumentLoadResult> {
  if (input.window.isDestroyed()) return Object.freeze({ status: 'window_destroyed' })

  try {
    if (input.target.kind === 'url') {
      await input.window.loadURL(input.target.value)
    } else {
      await input.window.loadFile(input.target.value)
    }
    return Object.freeze({ status: 'loaded' })
  } catch (error) {
    try {
      input.onLoadFailure?.(error)
    } catch {
      // Diagnostics must never prevent the visible fallback from loading.
    }
  }

  if (input.window.isDestroyed()) return Object.freeze({ status: 'window_destroyed' })
  try {
    await input.window.loadURL(input.fallbackUrl)
    return Object.freeze({ status: 'fallback_loaded' })
  } catch {
    if (input.window.isDestroyed()) return Object.freeze({ status: 'window_destroyed' })
    return Object.freeze({ status: 'fallback_failed' })
  }
}

/** A second crash during startup needs an explicit retry to avoid a reload loop. */
export function createMainWindowRendererRecovery(input: {
  canRecover(): boolean
  reload(): void
  confirmRetry(): Promise<boolean>
  quit(): void
}) {
  let lastReloadAt = -Infinity
  let prompting = false
  return async (reason: string): Promise<void> => {
    if (reason === 'clean-exit' || !input.canRecover() || prompting) return
    if (Date.now() - lastReloadAt < 60_000) {
      prompting = true
      try {
        const retry = await input.confirmRetry()
        if (!input.canRecover()) return
        if (!retry) {
          input.quit()
          return
        }
      } finally {
        prompting = false
      }
    }
    lastReloadAt = Date.now()
    input.reload()
  }
}
