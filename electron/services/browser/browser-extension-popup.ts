// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow, screen, type Rectangle, type Session } from 'electron'

export function extensionResourceUrl(id: string, path: unknown): URL {
  if (typeof path !== 'string' || !path || /[\\\x00-\x1f]/u.test(path)) throw new Error('Invalid extension resource path.')
  const url = new URL(path, `chrome-extension://${id}/`)
  if (url.protocol !== 'chrome-extension:' || url.host !== id || url.username || url.password) throw new Error('The resource must belong to this extension.')
  return url
}

interface PopupHost {
  session: Session
  allowedUrl: (url: string) => boolean
  createTab: (details: { url: string }) => Promise<unknown>
}

/** Chromium action popups fit their contents between 25×25 and 800×600 DIP. */
export class BrowserExtensionPopup {
  readonly window: BrowserWindow
  readonly ready: Promise<void>
  constructor(host: PopupHost, readonly id: string, readonly tabId: number, parent: BrowserWindow, anchor: Rectangle, path: string) {
    const url = extensionResourceUrl(id, path)
    const popup = this.window = new BrowserWindow({
      parent, show: false, frame: false, width: 25, height: 25, resizable: false,
      minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
      webPreferences: { session: host.session, sandbox: true, nodeIntegration: false, contextIsolation: true, enablePreferredSizeMode: true },
    })
    const position = (size: Electron.Size) => {
      if (popup.isDestroyed() || parent.isDestroyed()) return
      const origin = parent.getContentBounds(), zoom = parent.webContents.getZoomFactor()
      const right = Math.round(origin.x + (anchor.x + anchor.width) * zoom), top = Math.round(origin.y + anchor.y * zoom)
      const bottom = Math.round(origin.y + (anchor.y + anchor.height) * zoom)
      const area = screen.getDisplayNearestPoint({ x: right, y: bottom }).workArea
      const width = Math.min(800, area.width, Math.max(25, Math.ceil(size.width)))
      const height = Math.min(600, area.height, Math.max(25, Math.ceil(size.height)))
      const x = Math.max(area.x, Math.min(right, area.x + area.width) - width)
      const y = Math.max(area.y, bottom + height <= area.y + area.height ? bottom : Math.min(top - height, area.y + area.height - height))
      popup.setBounds({ x, y, width, height })
    }
    const close = () => { if (!popup.isDestroyed()) popup.destroy() }
    parent.once('closed', close)
    popup.once('closed', () => parent.removeListener('closed', close))
    popup.on('blur', close)
    const contents = popup.webContents
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    contents.on('preferred-size-changed', (_event, size) => position(size))
    contents.setWindowOpenHandler(({ url: target }) => {
      if (host.allowedUrl(target)) void host.createTab({ url: target }).catch(console.error)
      return { action: 'deny' }
    })
    contents.on('will-navigate', event => {
      try { extensionResourceUrl(id, event.url) } catch { event.preventDefault() }
    })
    contents.on('will-redirect', event => {
      if (event.isMainFrame) try { extensionResourceUrl(id, event.url) } catch { event.preventDefault() }
    })
    position({ width: 25, height: 25 })
    this.ready = contents.loadURL(url.href).then(() => { if (!popup.isDestroyed()) popup.show() }, error => {
      if (!popup.isDestroyed()) { close(); throw error }
    })
  }
  close() { if (!this.window.isDestroyed()) this.window.destroy() }
}
