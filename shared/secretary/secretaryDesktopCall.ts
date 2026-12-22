// SPDX-License-Identifier: MPL-2.0
export type SecretaryDesktopAction = 'mic' | 'speaker' | 'video' | 'hangup' | 'settings' | 'reply'
export interface SecretaryDesktopCall {
  surface: string
  ink: string
  accent: string
  english: boolean
  name: string
  avatar: string
  status: string
  caption: string
  error: string
  settings: boolean
  settingsLabel: string
  voicemail: boolean
  muted: boolean
  speakerMuted: boolean
  level: number
  phase: string
  background: boolean
}
export function readDesktopCall(raw: unknown): SecretaryDesktopCall {
  if (!raw || typeof raw !== 'object') throw new Error('无效的通话状态。')
  const field = (key:string) => Object.getOwnPropertyDescriptor(raw,key)?.value as unknown
  const string = (key:string) => { const value=field(key); return typeof value === 'string' ? value : '' }
  const avatar=string('avatar'), level=field('level')
  const color=(key:string)=>{const value=string(key);return /^#[\da-f]{3,8}$/iu.test(value) || /^(?:rgb|hsl)a?\([\d.% ,/+-]+\)$/iu.test(value) ? value : ''}
  return { surface:color('surface'),ink:color('ink'),accent:color('accent'),english:field('english')===true,name:string('name'), avatar:/^data:image\/(?:png|jpeg|webp|svg\+xml);base64,/u.test(avatar) ? avatar : '',
    status:string('status'), caption:string('caption'), error:string('error'), settings:field('settings')===true,
    settingsLabel:string('settingsLabel'),
    voicemail:field('voicemail')===true, muted:field('muted')===true, speakerMuted:field('speakerMuted')===true,
    level:typeof level==='number' && Number.isFinite(level)? Math.min(1,Math.max(0,level)):0,
    phase:string('phase'),background:field('background')===true }
}
