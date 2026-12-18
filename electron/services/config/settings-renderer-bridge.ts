// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { BrowserWindow } from 'electron'
import { SETTINGS_RENDERER_REQUEST_CHANNEL, isSettingValue, type SettingsRendererRequest, type SettingsRendererResponse } from '@shared/settings/settingsOperations'

export class SettingsRendererFailure extends Error {
  constructor(message: string, readonly effectState: 'not_started' | 'unknown') { super(message) }
}

interface Pending {
  window: BrowserWindow
  request: SettingsRendererRequest
  resolve: (response: SettingsRendererResponse) => void
  reject: (error: Error) => void
  detach: () => void
}

/** Only the trusted main frame owns these localStorage preferences. It never receives arbitrary JavaScript. */
export class SettingsRendererBridge {
  private readyWindow: BrowserWindow | null = null
  private detachReady?: () => void
  private readonly pending = new Map<string, Pending>()
  constructor(private readonly getMainWindow: () => BrowserWindow | null, private readonly isWindowTrusted: (window: BrowserWindow) => boolean) {}

  setReady(window: BrowserWindow, ready: boolean): void {
    if (window !== this.getMainWindow() || window.isDestroyed() || !this.isWindowTrusted(window)) return
    this.detachReady?.()
    this.readyWindow = ready ? window : null
    if (!ready) { this.cancelAll(); return }
    const invalidate = () => { this.readyWindow = null; this.detachReady?.(); this.cancelAll() }
    const navigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => { if (mainFrame && !inPlace) invalidate() }
    const contents = window.webContents
    window.once('closed', invalidate); contents.once('destroyed', invalidate); contents.on('did-start-navigation', navigation)
    this.detachReady = () => {
      window.removeListener('closed', invalidate); contents.removeListener('destroyed', invalidate); contents.removeListener('did-start-navigation', navigation)
      this.detachReady = undefined
    }
  }

  async request(input: Omit<SettingsRendererRequest, 'requestId'>, signal?: AbortSignal): Promise<SettingsRendererResponse> {
    const window = this.getMainWindow()
    if (signal?.aborted) throw new SettingsRendererFailure('settings_cancelled', 'not_started')
    if (!window || this.readyWindow !== window || window.isDestroyed() || window.webContents.isDestroyed() || !this.isWindowTrusted(window)) {
      throw new SettingsRendererFailure('settings_renderer_unavailable', 'not_started')
    }
    const contents = window.webContents
    const request: SettingsRendererRequest = { ...input, requestId: randomUUID() }
    return await new Promise((resolve, reject) => {
      const cancel = () => this.fail(request.requestId, 'settings_renderer_response_lost')
      const navigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => { if (mainFrame && !inPlace) { this.readyWindow = null; cancel() } }
      const detach = () => {
        signal?.removeEventListener('abort', cancel)
        window.removeListener('closed', cancel)
        contents.removeListener('destroyed', cancel)
        contents.removeListener('did-start-navigation', navigation)
      }
      this.pending.set(request.requestId, { window, request, resolve, reject, detach })
      signal?.addEventListener('abort', cancel, { once: true })
      window.once('closed', cancel); contents.once('destroyed', cancel); contents.on('did-start-navigation', navigation)
      try { contents.send(SETTINGS_RENDERER_REQUEST_CHANNEL, request) }
      catch { this.fail(request.requestId, 'settings_renderer_send_failed') }
    })
  }

  respond(window: BrowserWindow, value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const response = value as Record<string, unknown>
    if (typeof response.requestId !== 'string') return false
    const pending = this.pending.get(response.requestId)
    if (!pending || pending.window !== window || window !== this.getMainWindow() || !this.isWindowTrusted(window)) return false
    if (typeof response.ok !== 'boolean' || !response.values || typeof response.values !== 'object' || Array.isArray(response.values)
        || !isSettingValue(response.values) || !['not_started', 'committed', 'unknown'].includes(String(response.effectState))
        || response.error !== undefined && typeof response.error !== 'string'
        || response.ok && pending.request.write && response.effectState !== 'committed'
        || Object.keys(response.values).some((key) => !pending.request.keys.includes(key))
        || response.ok && pending.request.keys.some((key) => !Object.hasOwn(response.values as object, key))) {
      this.fail(response.requestId, 'settings_renderer_response_invalid')
      return false
    }
    this.pending.delete(response.requestId); pending.detach()
    pending.resolve(response as unknown as SettingsRendererResponse)
    return true
  }

  cancelAll(): void { for (const id of [...this.pending.keys()]) this.fail(id, 'settings_renderer_unavailable') }
  private fail(id: string, message: string): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id); pending.detach()
    pending.reject(new SettingsRendererFailure(message, pending.request.write ? 'unknown' : 'not_started'))
  }
}
