// SPDX-License-Identifier: MPL-2.0
export const SECRETARY_RING_TIMEOUT_MS = 60_000
export type SecretaryToneSlot = 'ringback' | 'ringtone'
export interface SecretaryTone {
  preset: 'classic' | 'gentle' | 'chime' | 'mute' | 'custom'
  url?: string
  hasUpload?: boolean
}
export function readSecretaryTone(value:unknown): SecretaryTone | undefined {
  if(!value || typeof value!=='object' || !('preset' in value))return
  const preset=value.preset
  if(preset!=='classic' && preset!=='gentle' && preset!=='chime' && preset!=='mute' && preset!=='custom')return
  return {preset,...('url' in value && typeof value.url==='string' && value.url.startsWith('hbs-media:')?{url:value.url}:{})}
}
export interface SecretaryCall {
  startedAt?: number
  ringtone?: SecretaryTone
  id: string
  sessionId: string
  name: string
  avatar: string
  voice: string
  reason: string
  openingMessage: string
  state: 'ringing' | 'connected' | 'declined' | 'missed'
  desktop: boolean
  language?: string
  sound: boolean
}
