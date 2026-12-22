// SPDX-License-Identifier: MPL-2.0
import { allowLiveCamera, allowLiveDisplayCapture } from './live-video-grant'
import type {
  BrowserWindow,
  IpcMainInvokeEvent,
  Session,
  WebContents,
} from 'electron'

import { isHostPinnedAppUrl, type HostPinnedAppLocation } from '../../services/host/host-pinned-app-location'

export { createHostPinnedAppLocation, isHostPinnedAppUrl, type HostPinnedAppLocation } from '../../services/host/host-pinned-app-location'

export function installHostPagePermissions(session:Session, getWindow:()=>BrowserWindow|null, location:HostPinnedAppLocation) {
  session.setPermissionCheckHandler((contents,permission,origin,details)=>{
    if (!contents || contents!==getWindow()?.webContents) return false
    const documentUrl=details.requestingUrl || (origin==='file://' && details.isMainFrame ? contents.getURL() : origin)
    if (details.isMainFrame && isHostPinnedAppUrl(documentUrl, location)
      && ((permission === 'media' && details.mediaType === 'video') || String(permission) === 'videoCapture')
      && allowLiveCamera(contents, false)) return true
    if (details.isMainFrame && isHostPinnedAppUrl(documentUrl, location)
      && permission === 'display-capture'
      && allowLiveDisplayCapture(contents)) return true
    return allowsHostPagePermission(location,documentUrl,permission,'check',details)
  })
  session.setPermissionRequestHandler((contents,permission,callback,details)=>{
    if (contents === getWindow()?.webContents && details.isMainFrame && isHostPinnedAppUrl(details.requestingUrl, location)
      && permission === 'media' && 'mediaTypes' in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'video'
      && allowLiveCamera(contents, true)) { callback(true); return }
    if (contents === getWindow()?.webContents && details.isMainFrame && isHostPinnedAppUrl(details.requestingUrl, location)
      && permission === 'display-capture'
      && allowLiveDisplayCapture(contents)) { callback(true); return }
    callback(contents===getWindow()?.webContents && allowsHostPagePermission(location,details.requestingUrl,permission,'request',details))
  })
}

export function allowsHostPagePermission(
  location: HostPinnedAppLocation, url: string, permission: string, phase: 'check' | 'request',
  details: { isMainFrame?: boolean; mediaType?: string; mediaTypes?: readonly string[] },
) {
  if (details.isMainFrame !== true || !isHostPinnedAppUrl(url, location)) return false
  if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen') return true
  if (phase === 'check') return permission === 'audioCapture' || permission === 'media' && (!details.mediaType || details.mediaType === 'audio')
  return permission === 'media' && Array.isArray(details.mediaTypes) && details.mediaTypes.length > 0 && details.mediaTypes.every(type => type === 'audio')
}

export function shouldOpenExternalFromHostPinnedApp(input: {
  targetUrl: unknown
  senderUrl: unknown
  senderMainFrameUrl: unknown
  location: HostPinnedAppLocation | null | undefined
}): boolean {
  if (
    !isHostPinnedAppUrl(input.senderUrl, input.location)
    || !isHostPinnedAppUrl(input.senderMainFrameUrl, input.location)
    || typeof input.targetUrl !== 'string'
    || !input.targetUrl
    || isHostPinnedAppUrl(input.targetUrl, input.location)
  ) {
    return false
  }

  try {
    const protocol = new URL(input.targetUrl).protocol
    return protocol === 'http:'
      || protocol === 'https:'
      || protocol === 'mailto:'
      || protocol === 'tel:'
  } catch {
    return false
  }
}

/**
 * Privileged renderer IPC is accepted only from the current Main window's
 * top-level frame while that frame is still displaying the Host-pinned app.
 * The sender identity check alone is insufficient because a top-level remote
 * navigation keeps the same WebContents and preload bridge.
 */
export function assertHostPinnedMainFrame(
  event: IpcMainInvokeEvent,
  windowGetter: (() => BrowserWindow | null) | undefined,
  location: HostPinnedAppLocation | null | undefined,
  errorCode = 'runtime_privileged_ipc_sender_untrusted',
): void {
  const win = windowGetter?.() ?? null
  const webContents = win?.webContents
  const senderFrame = event?.senderFrame
  if (
    !win
    || win.isDestroyed()
    || !webContents
    || webContents.isDestroyed()
    || event.sender !== webContents
    || !senderFrame
    || senderFrame !== webContents.mainFrame
    || !isHostPinnedAppUrl(senderFrame.url, location)
    || !isHostPinnedAppUrl(webContents.mainFrame.url, location)
    || !isHostPinnedAppUrl(webContents.getURL(), location)
  ) {
    throw new Error(errorCode)
  }
}

/**
 * Stops renderer-initiated top-level navigation and server redirects before a
 * remote document can inherit the Main window's preload bridge. Programmatic
 * Host loadURL/loadFile calls do not emit will-navigate.
 */
export function installHostPinnedTopLevelNavigationGuard(
  webContents: WebContents,
  location: HostPinnedAppLocation,
): void {
  webContents.on('will-navigate', (event, url) => {
    if (!isHostPinnedAppUrl(url, location)) event.preventDefault()
  })
  webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    if (isMainFrame && !isHostPinnedAppUrl(url, location)) event.preventDefault()
  })
}
