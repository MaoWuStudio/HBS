// SPDX-License-Identifier: Apache-2.0
export type HbsFollowUpDelivery = 'record' | 'digest' | 'message' | 'call'
export interface HbsFollowUpPolicy {
  delivery: HbsFollowUpDelivery
  digestTime: string
  /** The resolved IANA zone. Older policies with a saved zone use fixed time. */
  timeZone: string
  timeZoneMode?: 'system' | 'fixed'
  quietHours?: { enabled: boolean; start: string; end: string }
}
export interface HbsFollowUpMatter {
  id: string
  version: number
  title: string
  goal: string
  next: string
  progress: string
  finishWhen: string
  timeZone: string
  status: 'active' | 'waiting_user' | 'waiting_external' | 'paused' | 'completed' | 'cancelled'
  delivery?: HbsFollowUpDelivery
  dueAt?: number
  muted?: boolean
  snoozeUntil?: number
  createdAt: number
  updatedAt: number
  sessionIds: string[]
  routineIds: string[]
  calendar?: {
    title: string
    start: string
    end: string
    timeZone: string
    minutesBefore?: number
    checkedAt?: number
    state: 'verified' | 'unavailable' | 'cancelled' | 'removed'
    reason?: string
  }
}
export interface HbsFollowUpEvent {
  id: string
  matterId?: string
  matterIds: string[]
  at: number
  title: string
  body: string
  source: 'calendar' | 'reminder' | 'handoff' | 'usage' | 'chat' | 'routine' | 'user' | 'mail' | 'discovery'
  state: 'recorded' | 'pending' | 'sent' | 'ignored' | 'expired'
  reason?: string
  callState?: string
  dueAt?: number
  muted?: boolean
  label?: string
  sessionId?: string
}
export interface HbsFollowUpSnapshot {
  matters: HbsFollowUpMatter[]
  events: HbsFollowUpEvent[]
  policy: HbsFollowUpPolicy
  opened?: { matterId?: string; sessionId?: string; usageId?: string; messageId?: string }
}
export interface HbsFollowUpAction {
  action:
    | 'list'
    | 'create'
    | 'update'
    | 'cancel'
    | 'complete'
    | 'pause'
    | 'resume'
    | 'forget'
    | 'mute'
    | 'unmute'
    | 'snooze'
    | 'ignore'
    | 'stop'
    | 'open'
    | 'policy'
    | 'associate'
    | 'check'
  id?: string
  version?: number
  requestId?: string
  title?: string
  goal?: string
  progress?: string
  finishWhen?: string
  next?: string
  dueAt?: number | null
  timeZone?: string
  status?: 'active' | 'waiting_user' | 'waiting_external'
  delivery?: HbsFollowUpDelivery | null
  digestTime?: string
  /** Only for policy changes. Supplying just timeZone keeps legacy fixed-zone semantics. */
  timeZoneMode?: 'system' | 'fixed'
  until?: number
  eventId?: string
  matterId?: string
  routineId?: string
  sessionId?: string
  calendarId?: string
  minutesBefore?: number | null
}
