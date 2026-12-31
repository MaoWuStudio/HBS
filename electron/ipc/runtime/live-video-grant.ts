// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { LiveVideoRequest } from '@shared/live/liveIslandState'
import type { WebContents } from 'electron'

interface VoiceActivation {
  callId: string
  generation: symbol
  token: string
  request: LiveVideoRequest
  exactSource?: { kind: 'screen' | 'window'; id: string }
  trustedUserClick?: boolean
  expires: number
}

const activations = new WeakMap<WebContents, VoiceActivation>()
const activeRequest = new WeakMap<WebContents, symbol>()

export function currentVoiceVideo(owner: WebContents, generation: symbol) {
  return activeRequest.get(owner) === generation
}

export function armVoiceVideo(owner: WebContents, callId: string, request?: LiveVideoRequest) {
  activations.delete(owner)
  activeRequest.delete(owner)
  pendingVideoGrant.delete(owner)
  if (!request) return
  const token = randomUUID()
  const generation = Symbol()
  activeRequest.set(owner, generation)
  activations.set(owner, { callId, token, generation, request, expires: Date.now() + 10_000 })
  return token
}

export function armTrustedInitialVideo(
  owner: WebContents,
  callId: string,
  source: { kind: 'screen' | 'window'; id: string },
) {
  activations.delete(owner)
  activeRequest.delete(owner)
  pendingVideoGrant.delete(owner)
  const token = randomUUID()
  const generation = Symbol()
  activeRequest.set(owner, generation)
  activations.set(owner, {
    callId,
    token,
    generation,
    request: source.kind === 'screen' ? { action: 'share_screen' } : { action: 'share_window' },
    exactSource: { kind: source.kind, id: source.id },
    trustedUserClick: true,
    expires: Date.now() + 20_000,
  })
  return token
}

export function takeVoiceVideo(owner: WebContents, callId: string, token: unknown) {
  const entry = activations.get(owner)
  if (!entry || entry.token !== token || entry.callId !== callId) return
  activations.delete(owner)
  if (Date.now() < entry.expires) return entry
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
