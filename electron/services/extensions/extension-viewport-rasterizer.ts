// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { isJsonObject } from '@shared/providers/providerContinuationJson'

function extent(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid viewport extent.')
  return Math.max(120, Math.min(2560, Math.round(value)))
}
export async function rasterizeExtensionViewport(url: string, raw: Record<string, unknown>, environment: unknown,
  resource: (request: Request) => Promise<Response>, signal: AbortSignal) {
  const width = extent(raw.width), height = extent(raw.height)
  const scale = raw.deviceScaleFactor ?? 1, timeout = raw.timeoutMs ?? 8000
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0 || scale > 4
    || typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 1) throw new Error('Invalid snapshot settings.')
  if (raw.context !== undefined && !isJsonObject(raw.context)) throw new Error('Invalid snapshot context.')
  const { BrowserWindow } = await import('electron')
  signal.throwIfAborted()
  const win = new BrowserWindow({ width, height, useContentSize: true, show: false, frame: false, webPreferences: {
    offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, backgroundThrottling: false,
    partition: 'hbs-snap-' + randomUUID(),
  } })
  const wc = win.webContents, session = wc.session
  const root = new URL(url)
  let stage = 'loading document'
  let timer: ReturnType<typeof setTimeout> | undefined
  const destroy = () => { if (!win.isDestroyed()) win.destroy() }
  signal.addEventListener('abort', destroy, { once: true })
  try {
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    session.protocol.handle('hbs-extension', resource)
    session.webRequest.onBeforeRequest((details, respond) => {
      const target = new URL(details.url)
      respond({ cancel: !(target.protocol === 'hbs-extension:' && target.host === root.host || target.protocol === 'data:' || target.protocol === 'blob:') })
    })
    session.setPermissionCheckHandler(() => false)
    session.setPermissionRequestHandler((_wc, _permission, respond) => respond(false))
    session.on('will-download', event => event.preventDefault())
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', event => event.preventDefault())
    wc.on('will-attach-webview', event => event.preventDefault())
    const capture = async () => {
      await win.loadURL(url)
      if (scale !== 1) {
        stage = 'applying viewport scale'
        wc.debugger.attach()
        await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false })
      }
      const messages = [{ ...(isJsonObject(environment) ? environment : {}), channel: 'hbs:ui-environment' },
        { channel: 'hbs:app-context', context: { ...raw.context as Record<string, unknown>, snapshotMode: true } }]
      stage = 'waiting for document readiness'
      await wc.executeJavaScript(`(async () => {
        for (const message of ${JSON.stringify(messages)}) window.postMessage(message, '*')
        await new Promise(r => setTimeout(r, 32))
        await document.fonts.ready
        while (document.documentElement.dataset.hbsSnapshotReady === 'false') await new Promise(r => setTimeout(r, 16))
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      })()`)
      stage = 'capturing compositor frame'
      const image = await new Promise<Electron.NativeImage>((resolve, reject) => {
        wc.once('destroyed', () => reject(new Error('Snapshot closed.')))
        const paint = (_event: Electron.Event, _dirty: Electron.Rectangle, frame: Electron.NativeImage) => {
          if (!frame.isEmpty()) { wc.removeListener('paint', paint); resolve(frame) }
        }
        wc.on('paint', paint)
        wc.invalidate()
      })
      signal.throwIfAborted()
      const pixelWidth = Math.round(width * scale), pixelHeight = Math.round(height * scale)
      return { bytes: image.resize({ width: pixelWidth, height: pixelHeight }).toPNG(), width: pixelWidth, height: pixelHeight }
    }
    return await Promise.race([capture(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Snapshot timed out while ' + stage + '.')), timeout) })])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', destroy)
    session.protocol.unhandle('hbs-extension')
    destroy()
  }
}
