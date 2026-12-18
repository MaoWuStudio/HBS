// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow, Session } from 'electron'
import { isHostPinnedAppUrl, type HostPinnedAppLocation } from '../ipc/runtime/host-pinned-app-trust'
import { resolveIssuedSessionImage } from '../services/workspace/media/session-image-preview-capability'

/** Chromium omits Origin on file-page fetches and sends file:// for CORS images.
 * Supply the pinned document's origin only after verifying the actual requesting frame. */
export function installSessionImageRequestOrigin(
  session: Session, getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation, origin: string,
) {
  session.webRequest.onBeforeSendHeaders({ urls: ['hbs-media://preview/*'] }, (details, reply) => {
    if (!resolveIssuedSessionImage(details.url)) { reply({}); return }
    const win = getWindow()
    const frame = details.frame
    const headers = details.requestHeaders
    const supplied = Object.entries(headers).find(([name]) => name.toLowerCase() === 'origin')?.[1]
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || details.webContentsId !== win.webContents.id
      || !frame || frame !== win.webContents.mainFrame || !isHostPinnedAppUrl(frame.url, location)
      || (supplied !== undefined && supplied !== origin)) { reply({ cancel: true }); return }
    reply({ requestHeaders: supplied ? headers : { ...headers, Origin: origin } })
  })
}
