// SPDX-License-Identifier: MPL-2.0
import { app, shell, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { SERVICE_CONNECTION_CHANNELS, type ServiceCredentialPrompt } from '@shared/contracts/serviceConnections'
import { ServiceConfigurationService, installServiceConfigurationService } from '../config/service-configuration'
import { deleteHostAssetManifest, readHostAssetInventory, writeHostAssetManifest } from '../assets/host-asset-inventory'
import { isHostPinnedAppUrl, type HostPinnedAppLocation } from './host-pinned-app-location'
import { mcpAuthentication } from '../tools/mcp/mcp-authentication'
import { closeMcpServerSessionConnections } from '../tools/mcp/mcp-session-connections'
import { invalidateMcpDiscoveryInspectionCache } from '../tools/mcp/mcp-discovery-inspection-cache'
import { invalidateAllSessionRuntimeAssetInventories } from '../harness/agents/agent-runtime-assembly'

export function installHostServiceConfiguration(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation | null) {
  const pending = new Map<string, { window: BrowserWindow; contents: Electron.WebContents; prompt: Omit<ServiceCredentialPrompt, 'requestId'>; resolve: (value?: string) => void; detach: () => void }>()
  let readyWindow: BrowserWindow | null = null
  let detachReady = () => {}
  const trustedWindow = () => {
    const window = getWindow()
    if (!window || window.isDestroyed() || window.webContents.isDestroyed() || !isHostPinnedAppUrl(window.webContents.getURL(), location)) throw new Error('service_configuration_window_unavailable')
    return window
  }
  const changed = () => { try { trustedWindow().webContents.send(SERVICE_CONNECTION_CHANNELS.changed) } catch { /* Saved state remains readable after reopening the window. */ } }
  const finish = (requestId: string, value?: string) => {
    const entry = pending.get(requestId)
    if (!entry) return false
    pending.delete(requestId); entry.detach(); entry.resolve(value)
    if (!entry.window.isDestroyed() && !entry.contents.isDestroyed()) entry.contents.send(SERVICE_CONNECTION_CHANNELS.credentialClosed, requestId)
    return true
  }
  const service = new ServiceConfigurationService({
    inventory: readHostAssetInventory,
    writeAsset: (input, guard) => writeHostAssetManifest(input, getWindow, guard),
    deleteAsset: async (input, guard) => deleteHostAssetManifest(input, guard),
    changed,
    openAuthorization: async url => { await shell.openExternal(url) },
    credential: (prompt, signal) => {
      const window = trustedWindow(), requestId = randomUUID()
      if (readyWindow !== window) throw new Error('service_credential_input_unavailable')
      signal?.throwIfAborted()
      const contents = window.webContents
      return new Promise<string | undefined>(resolve => {
        const cancel = () => { finish(requestId) }
        const navigation = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
          if (details.isMainFrame && !details.isSameDocument) cancel()
        }
        const detach = () => {
          signal?.removeEventListener('abort', cancel)
          contents.removeListener('destroyed', cancel)
          contents.removeListener('did-start-navigation', navigation)
        }
        pending.set(requestId, { window, contents, prompt, resolve, detach })
        signal?.addEventListener('abort', cancel, { once: true })
        contents.once('destroyed', cancel)
        contents.on('did-start-navigation', navigation)
        contents.send(SERVICE_CONNECTION_CHANNELS.credentialPrompt, { ...prompt, requestId } satisfies ServiceCredentialPrompt)
      })
    },
  })
  const release = installServiceConfigurationService(service)
  const unsubscribe = mcpAuthentication.subscribe((serverId, state, binding) => {
    // A 401 reported by discovery must not abort that same discovery through its cache.
    if (state.state === 'authenticated') {
      service.clearCheckCache(serverId)
      invalidateMcpDiscoveryInspectionCache(serverId)
      invalidateAllSessionRuntimeAssetInventories()
    } else if (['cancelled', 'failed', 'needs_client_configuration', 'needs_auth', 'none'].includes(state.state)) {
      service.clearCheckCache(serverId)
    }
    changed()
    if (['authenticated', 'authorizing', 'cancelled', 'failed', 'needs_client_configuration'].includes(state.state)) {
      void closeMcpServerSessionConnections(serverId, binding.manifestPath).catch(() => { /* Authority is rechecked on the next call. */ })
    }
  })
  app.once('will-quit', () => { detachReady(); for (const id of pending.keys()) finish(id); unsubscribe(); release(); mcpAuthentication.dispose() })
  const setReady = (ready: unknown) => {
    detachReady(); readyWindow = ready === true ? trustedWindow() : null
    const window = readyWindow
    const revoke = () => {
      detachReady(); detachReady = () => {}; readyWindow = null
      for (const [id, entry] of pending) if (entry.window === window) finish(id)
    }
    if (window) {
      // Hash routes and embedded documents leave the main-frame input surface mounted.
      const navigation = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
        if (details.isMainFrame && !details.isSameDocument) revoke()
      }
      // BrowserWindow.webContents can already throw during the destroyed event.
      const contents = window.webContents
      contents.on('did-start-navigation', navigation)
      contents.once('destroyed', revoke)
      detachReady = () => {
        contents.removeListener('did-start-navigation', navigation)
        contents.removeListener('destroyed', revoke)
      }
    } else { for (const id of pending.keys()) finish(id); detachReady = () => {} }
  }
  function reply(input: { requestId?: unknown; value?: unknown; cancelled?: unknown; confirmed?: unknown; openGuide?: unknown }): boolean | Promise<boolean> {
    if (typeof input.requestId !== 'string') return false
    const entry = pending.get(input.requestId)
    if (!entry || entry.window !== getWindow()) return false
    if (input.openGuide === 'builtin' || input.openGuide === 'external') {
      const rawUrl = entry.prompt.guideUrl?.trim()
      if (!rawUrl) return false
      let parsed: URL
      try { parsed = new URL(rawUrl) } catch { return false }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
      const target = input.openGuide
      return (async () => {
        if (target === 'builtin' && entry.prompt.secretarySessionId) {
          try {
            const { openSecretaryBrowserGuide } = await import('../secretary/secretary-runtime')
            await openSecretaryBrowserGuide(entry.prompt.secretarySessionId, parsed.href)
            return true
          } catch {
            await shell.openExternal(parsed.href)
            return true
          }
        }
        await shell.openExternal(parsed.href)
        return true
      })()
    }
    if (input.cancelled === true) return finish(input.requestId)
    if (entry.prompt.mode === 'browser_login') {
      return input.confirmed === true ? finish(input.requestId, '__BROWSER_CONFIRMED__') : false
    }
    return typeof input.value === 'string' && input.value.length > 0 ? finish(input.requestId, input.value) : false
  }
  return { service, trustedWindow, reply, setReady }
}
