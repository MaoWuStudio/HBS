// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { LiveVideoRequest } from '@shared/live/liveIslandState'
import type { WebContents } from 'electron'

interface VoiceActivation {
  token: string
  request: LiveVideoRequest
  exactSource?: { kind: 'screen' | 'window'; id: string }
  trustedUserClick?: boolean
  expires: number
}

// Consuming a token starts capture selection. Its revocation must still reach
// in-flight source lookups and Electron callbacks after the token is gone.
const activeRequest = new WeakMap<WebContents, {
  callId: string
  controller: AbortController
  activation?: VoiceActivation
}>()
const documents = new WeakMap<WebContents, AbortController>()

export function liveDocumentSignal(owner: WebContents): AbortSignal {
  let page = documents.get(owner)
  if (!page) {
    page = new AbortController()
    documents.set(owner, page)
  }
  return page.signal
}

/** WebContents survives reloads. Only a new top-level document replaces the media owner. */
export function bindLiveMediaWindow(owner: WebContents, onLost: () => void) {
  const invalidate = () => {
    const page = documents.get(owner)
    documents.delete(owner)
    clearVideoGrant(owner)
    page?.abort()
    onLost()
  }
  const navigate = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (event.isMainFrame && !event.isSameDocument) invalidate()
  }
  const close = () => {
    owner.off('did-start-navigation', navigate)
    owner.off('render-process-gone', invalidate)
    owner.off('destroyed', close)
    invalidate()
  }
  owner.on('did-start-navigation', navigate)
  owner.on('render-process-gone', invalidate)
  owner.once('destroyed', close)
}

function clearVideoGrant(owner: WebContents, callId?: string) {
  const current = activeRequest.get(owner)
  if (!callId || pendingVideoGrant.get(owner)?.callId === callId) pendingVideoGrant.delete(owner)
  if (!current || callId && current.callId !== callId) return
  activeRequest.delete(owner)
  current.controller.abort()
}

function replaceSelection(owner: WebContents, callId: string, activation?: VoiceActivation) {
  clearVideoGrant(owner)
  const controller = new AbortController()
  activeRequest.set(owner, { callId, controller, activation })
  return controller.signal
}

export function beginManualVideo(owner: WebContents, callId: string) {
  return replaceSelection(owner, callId)
}

export function armVoiceVideo(owner: WebContents, callId: string, request?: LiveVideoRequest) {
  if (!request) {
    clearVideoGrant(owner, callId)
    return
  }
  const token = randomUUID()
  replaceSelection(owner, callId, { token, request, expires: Date.now() + 10_000 })
  return token
}

export function armTrustedInitialVideo(
  owner: WebContents,
  callId: string,
  source: { kind: 'screen' | 'window'; id: string },
) {
  const token = randomUUID()
  replaceSelection(owner, callId, {
    token,
    request: source.kind === 'screen' ? { action: 'share_screen' } : { action: 'share_window' },
    exactSource: { kind: source.kind, id: source.id },
    trustedUserClick: true,
    expires: Date.now() + 20_000,
  })
  return token
}

export function takeVoiceVideo(owner: WebContents, callId: string, token: unknown) {
  const current = activeRequest.get(owner)
  if (!current?.activation || current.activation.token !== token || current.callId !== callId) return
  const entry = current.activation
  delete current.activation
  if (Date.now() < entry.expires) return { ...entry, signal: current.controller.signal }
}

// A trusted click or verified voice activation arms one source for one active call. Other main-window
// and embedded frame requests retain the normal microphone-only policy.
export const pendingVideoGrant = new WeakMap<WebContents, {
  callId: string
  videoOnly?: boolean
  desktopFallback?: boolean
  voiceToken?: string
  kind: string
  id: string
  check: () => void
}>()

export function allowLiveCamera(contents: WebContents, consume: boolean) {
  const grant = pendingVideoGrant.get(contents)
  if (!grant || (grant.kind !== 'camera' && !grant.desktopFallback)) return false
  if (consume) pendingVideoGrant.delete(contents)
  try { grant.check(); return true } catch { return false }
}

export function allowLiveDisplayCapture(contents: WebContents) {
  const grant = pendingVideoGrant.get(contents)
  if (!grant || grant.kind === 'camera' || grant.desktopFallback) return false
  try { grant.check(); return true } catch { return false }
}

export function armSettingsCameraPreviewGrant(contents: WebContents) {
  pendingVideoGrant.set(contents, {
    callId: 'voice-settings-preview',
    kind: 'camera',
    id: 'settings',
    check: () => {},
  })
}
