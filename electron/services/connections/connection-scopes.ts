// SPDX-License-Identifier: MPL-2.0
import type { HbsConnectionCapability } from '@hongbaoshu/frontend-api/plugin'

const google = 'https://www.googleapis.com/auth/'
const scopes = {
  google: {
    'mail.read': google + 'gmail.readonly',
    'mail.send': google + 'gmail.send',
    'calendar.read': google + 'calendar.readonly',
    'calendar.write': google + 'calendar.events',
    'drive.read': google + 'drive.readonly',
    'contacts.read': google + 'contacts.readonly',
  },
  microsoft: {
    'mail.read': 'Mail.Read',
    'mail.send': 'Mail.Send',
    'calendar.read': 'Calendars.Read',
    'calendar.write': 'Calendars.ReadWrite',
    'drive.read': 'Files.Read',
    'contacts.read': 'Contacts.Read',
  },
} as const
export function requestedScopes(provider: keyof typeof scopes, raw: unknown) {
  const selected: unknown = raw === undefined ? ['mail.read', 'calendar.read', 'drive.read', 'contacts.read'] : raw
  if (
    !Array.isArray(selected) ||
    !selected.length ||
    !selected.every(
      (key): key is HbsConnectionCapability => typeof key === 'string' && Object.hasOwn(scopes[provider], key),
    )
  )
    throw new Error('未知的授权能力。')
  return [
    ...new Set([
      ...selected.map((key) => scopes[provider][key]),
      ...(provider === 'microsoft' ? ['offline_access'] : []),
      'openid',
      'email',
      'profile',
    ]),
  ]
}
export function grantedCapabilities(provider: keyof typeof scopes, granted: string[]) {
  const normalized = granted.map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//iu, '').toLowerCase())
  const broader: Partial<Record<HbsConnectionCapability, string[]>> = {
    'mail.read': [google + 'gmail.modify', 'mail.readwrite', 'https://outlook.office.com/imap.accessasuser.all'],
    'mail.send': [google + 'gmail.modify', google + 'gmail.compose'],
    'calendar.read': [
      google + 'calendar',
      google + 'calendar.events',
      google + 'calendar.events.readonly',
      'calendars.readwrite',
    ],
    'calendar.write': [google + 'calendar'],
    'drive.read': [google + 'drive', 'files.readwrite', 'files.read.all', 'files.readwrite.all'],
    'contacts.read': [google + 'contacts', 'contacts.readwrite'],
  }
  const grantedSet = new Set(granted)
  const normalizedSet = new Set(normalized)
  return (Object.keys(scopes[provider]) as HbsConnectionCapability[]).filter(
    (key) =>
      normalizedSet.has(scopes[provider][key].toLowerCase()) ||
      broader[key]?.some((s) => normalizedSet.has(s)) ||
      ((key === 'mail.read' || key === 'mail.send') && grantedSet.has('https://mail.google.com/')) ||
      (key === 'mail.send' && normalizedSet.has('https://outlook.office.com/smtp.send')),
  )
}
export function scopeList(raw: unknown): string[] {
  if (typeof raw === 'string') return [...new Set(raw.split(/[\s,]+/u).filter(Boolean))]
  return Array.isArray(raw) && raw.every((s) => typeof s === 'string') ? [...new Set<string>(raw)] : []
}
