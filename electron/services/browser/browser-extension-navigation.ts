// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { WebContents, WebFrameMain } from 'electron'
import { object } from './browser-extension-packages'

interface DocumentInfo { id: string; url: string }
const documents = new WeakMap<WebFrameMain, DocumentInfo>()
const fragmentNavigations = new WeakMap<WebFrameMain, { url: string; hashChange: boolean }>()

export function recordFragmentNavigation(frame: WebFrameMain, url: unknown, hashChange: unknown) {
  if (typeof url === 'string' && typeof hashChange === 'boolean' && url.split('#')[0] === frame.url.split('#')[0]) fragmentNavigations.set(frame, { url, hashChange })
}

function documentFor(frame: WebFrameMain) {
  let document = documents.get(frame)
  if (!document) {
    document = { id: randomUUID(), url: frame.url }
    documents.set(frame, document)
  }
  return document
}
function frameId(frame: WebFrameMain) { return frame.parent ? frame.frameTreeNodeId : 0 }
export function frameInfo(frame: WebFrameMain) {
  const parent = frame.parent
  return {
    frameId: frameId(frame), parentFrameId: parent ? frameId(parent) : -1,
    documentId: documentFor(frame).id, ...(parent ? { parentDocumentId: documentFor(parent).id } : {}),
    frameType: parent ? 'sub_frame' : 'outermost_frame', documentLifecycle: 'active', url: frame.url,
  }
}

type Notify = (name: string, details: Record<string, unknown>) => void

export function navigationFrames(tab: WebContents | undefined, method: string, value: unknown) {
  const query = object(value)
  const frames = tab?.mainFrame?.framesInSubtree.filter(frame => !frame.detached && !frame.isDestroyed()) ?? []
  if (method === 'webNavigation.getAllFrames') return frames.map(frame => ({ ...frameInfo(frame), errorOccurred: false }))
  if (method !== 'webNavigation.getFrame') throw new Error('Unknown webNavigation method.')
  if (query.frameId === undefined && typeof query.documentId !== 'string' || query.frameId !== undefined && !Number.isSafeInteger(query.frameId)) throw new Error('Invalid frame selector.')
  const frame = frames.find(candidate => (query.frameId === undefined || frameId(candidate) === query.frameId) && (query.documentId === undefined || documentFor(candidate).id === query.documentId))
  return frame ? { ...frameInfo(frame), errorOccurred: false } : null
}

export function observeExtensionNavigation(tab: WebContents, notify: Notify, changed: (url: string, stage: 'start' | 'commit' | 'same-document') => void) {
  const tabId = tab.id
  const event = (name: string, frame: WebFrameMain, url = frame.url, extra: Record<string, unknown> = {}) => {
    if (!frame.detached && !frame.isDestroyed()) notify(`webNavigation.${name}`, { ...frameInfo(frame), url, processId: frame.processId, tabId, timeStamp: Date.now(), ...extra })
  }
  const resolveFrame = (main: boolean, processId: number, routingId: number) => main ? tab.mainFrame : tab.mainFrame.framesInSubtree.find(frame => !frame.detached && frame.processId === processId && frame.routingId === routingId)
  function started(details: Electron.WebContentsDidStartNavigationEventParams, url: string, sameDocument: boolean, main: boolean) {
    if (details.isSameDocument ?? sameDocument) return
    const target = details.url ?? url
    if (details.isMainFrame ?? main) changed(target, 'start')
    const frame = details.frame ?? ((details.isMainFrame ?? main) ? tab.mainFrame : undefined)
    if (frame && !frame.detached && !frame.isDestroyed()) {
      const { documentId: _previousDocument, ...info } = frameInfo(frame)
      notify('webNavigation.onBeforeNavigate', { ...info, url: target, processId: -1, tabId, timeStamp: Date.now() })
    }
  }
  function committed(_event: Electron.Event, url: string, _code: number, _status: string, main: boolean, process: number, routing: number) {
    if (main) changed(url, 'commit')
    const frame = resolveFrame(main, process, routing)
    if (!frame || frame.detached) return
    fragmentNavigations.delete(frame)
    documents.set(frame, { id: randomUUID(), url })
    event('onCommitted', frame, url, { transitionType: main ? 'link' : 'auto_subframe', transitionQualifiers: [] })
  }
  function inPage(_event: Electron.Event, url: string, main: boolean, process: number, routing: number) {
    if (main) changed(url, 'same-document')
    const frame = resolveFrame(main, process, routing)
    if (!frame || frame.detached) return
    const document = documentFor(frame)
    const hint = fragmentNavigations.get(frame)
    fragmentNavigations.delete(frame)
    const fragmentChange = hint?.url === url ? hint.hashChange : document.url !== url && document.url.split('#')[0] === url.split('#')[0]
    document.url = url
    event(fragmentChange ? 'onReferenceFragmentUpdated' : 'onHistoryStateUpdated', frame, url, { transitionType: 'link', transitionQualifiers: [] })
  }
  function finished(_event: Electron.Event, main: boolean, process: number, routing: number) {
    const frame = resolveFrame(main, process, routing)
    if (frame) event('onCompleted', frame)
  }
  function failed(_event: Electron.Event, code: number, description: string, url: string, main: boolean, process: number, routing: number) {
    const frame = resolveFrame(main, process, routing)
    if (frame) event('onErrorOccurred', frame, url, { error: description || String(code) })
  }
  const onReady = () => event('onDOMContentLoaded', tab.mainFrame)
  // Weak keys let Chromium collect removed subframes between tab navigations.
  const observed = new WeakMap<WebFrameMain, () => void>()
  function observe(frame: WebFrameMain) {
    if (!frame.parent || observed.has(frame)) return
    documentFor(frame)
    const ready = () => event('onDOMContentLoaded', frame)
    observed.set(frame, ready)
    frame.on('dom-ready', ready)
  }
  function created(_event: Electron.Event, details: Electron.FrameCreatedDetails) {
    if (details.frame) observe(details.frame)
  }
  for (const frame of tab.mainFrame.framesInSubtree) {
    documentFor(frame)
    observe(frame)
  }
  tab.on('did-start-navigation', started)
  tab.on('did-frame-navigate', committed)
  tab.on('did-navigate-in-page', inPage)
  tab.on('did-frame-finish-load', finished)
  tab.on('did-fail-load', failed)
  tab.on('frame-created', created)
  tab.on('dom-ready', onReady)
  return () => {
    if (!tab.isDestroyed()) {
      for (const frame of tab.mainFrame.framesInSubtree) {
        const ready = observed.get(frame)
        if (ready) frame.off('dom-ready', ready)
      }
    }
    tab.off('did-start-navigation', started)
    tab.off('did-frame-navigate', committed)
    tab.off('did-navigate-in-page', inPage)
    tab.off('did-frame-finish-load', finished)
    tab.off('did-fail-load', failed)
    tab.off('frame-created', created)
    tab.off('dom-ready', onReady)
  }
}
