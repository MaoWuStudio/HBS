// SPDX-License-Identifier: MPL-2.0
import type { WebContents, WebFrameMain } from 'electron'
import { EXTENSION_RESOURCE_SCHEME } from '@shared/extensions/extensionContracts'

function isExtensionDocument(url: string | undefined): boolean {
  if (!url) return false
  try { return new URL(url).protocol === `${EXTENSION_RESOURCE_SCHEME}:` } catch { return false }
}

/**
 * Guard only actual extension frames. A sandboxed iframe may otherwise navigate
 * itself to the network while retaining its WindowProxy in the parent bridge.
 */
export function installExtensionFrameNavigationGuard(
  webContents: WebContents,
  allowsNavigation: (sourceUrl: string, targetUrl: string) => boolean,
  onFocusedKeyDown?: (documentUrl: string, input: Electron.Input) => boolean,
  allowsChild?: (parentUrl: string, targetUrl: string) => boolean,
): { isCurrentDocument: (documentUrl: string) => boolean } {
  const bindings = new Map<number, string>()
  const frames = () => webContents.mainFrame.framesInSubtree
  const prune = () => {
    const currentIds = new Set(frames().map((frame) => frame.frameTreeNodeId))
    for (const id of bindings.keys()) if (!currentIds.has(id)) bindings.delete(id)
  }
  const capture = (frame: WebFrameMain | null | undefined, targetUrl?: string) => {
    if (!frame || frame === webContents.mainFrame || bindings.has(frame.frameTreeNodeId)) return
    const source = isExtensionDocument(frame.url) ? frame.url : targetUrl
    if (source && isExtensionDocument(source) && allowsNavigation(source, source)) bindings.set(frame.frameTreeNodeId, source)
  }
  webContents.on('did-start-navigation', (event) => {
    prune()
    capture(event.frame, event.url)
  })
  webContents.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame, processId, routingId) => {
    if (isMainFrame) return
    prune()
    capture(frames().find((frame) => frame.processId === processId && frame.routingId === routingId), url)
  })
  const guard = (event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>) => {
    const parent = event.frame?.parent
    if (parent && isExtensionDocument(parent.url) && !allowsChild?.(bindings.get(parent.frameTreeNodeId) ?? parent.url, event.url)) {
      event.preventDefault()
      return
    }
    if (parent && allowsChild?.(bindings.get(parent.frameTreeNodeId) ?? parent.url, event.url)) return
    capture(event.frame)
    const sourceUrl = event.frame ? bindings.get(event.frame.frameTreeNodeId) : undefined
    if (sourceUrl) {
      if (!allowsNavigation(sourceUrl, event.url)) event.preventDefault()
    } else if ((event.initiator && bindings.has(event.initiator.frameTreeNodeId)) || isExtensionDocument(event.initiator?.url)) {
      // Extension code cannot use another frame as a navigation escape route.
      event.preventDefault()
    }
  }
  webContents.on('will-frame-navigate', guard)
  webContents.on('will-redirect', guard)
  if (onFocusedKeyDown) webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isComposing || input.isAutoRepeat) return
    const frame = webContents.focusedFrame
    if (!frame || frame === webContents.mainFrame) return
    capture(frame)
    const source = bindings.get(frame.frameTreeNodeId)
    if (source && allowsNavigation(source, frame.url) && onFocusedKeyDown(source, input)) event.preventDefault()
  })
  webContents.once('destroyed', () => bindings.clear())
  return {
    isCurrentDocument: (documentUrl) => {
      if (webContents.isDestroyed()) return false
      prune()
      for (const frame of frames()) capture(frame)
      return frames().some((frame) => bindings.get(frame.frameTreeNodeId) === documentUrl && allowsNavigation(documentUrl, frame.url))
    },
  }
}
