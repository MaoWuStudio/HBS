// SPDX-License-Identifier: Apache-2.0
export interface HbsTaskAuthority {
  readOnly?: boolean
  allowedTools?: readonly string[]
  allowedConnections?: readonly string[]
  allowedRepos?: readonly string[]
  allowedDomains?: readonly string[]
}
export interface HbsIntentSample {
  intentId?: string
  source: 'email' | 'github' | 'calendar' | 'browser_site'
  siteId?: string
  prompt?: string
}
export interface HbsIntentPreview {
  status: 'verified' | 'unavailable'
  checkedScope: string
  totalSampled: number
  wouldNotify: { title: string; summary: string; why: string }[]
  skipped: { count: number; categories: string[] }
  unavailableReason?: string
}
export interface HbsRunReceipt {
  triggerReason: string
  checkedScope: string
  evidenceSummary: string
  externalEffect: 'none' | 'draft_created' | 'executed'
  externalEffectDetail?: string
  /** Absent on legacy receipts. A connection is not a user acknowledgement. */
  delivery?: {
    runId: string
    text?: { id: string; state: 'pending' | 'sent' | 'failed' }
    call?: {
      state: 'not_attempted' | 'busy' | 'quiet' | 'ringing' | 'connected' | 'declined' | 'missed' | 'failed' | 'unknown'
      id?: string
      attemptedAt?: number
      resolvedAt?: number
      voicemail?: 'pending' | 'sent' | 'failed'
    }
  }
}
export interface HbsRunVerification {
  verificationStatus?: 'verified_changed' | 'verified_unchanged' | 'partial' | 'unavailable' | 'failed' | 'triggered'
  receipt?: HbsRunReceipt
}
export type HbsAutomationsRequest =
  | { type: 'automations:list' }
  | { type: 'automations:runs'; id: string }
  | {
      type: 'automations:create'
      requestId: string
      title: string
      at: string
      every_ms?: number
      intent: HbsIntentSample
      authority?: HbsTaskAuthority
    }
  | {
      type: 'automations:pause' | 'automations:resume' | 'automations:delete'
      id: string
      expected_revision: number
    }
  | { type: 'automations:dry-run'; intent: HbsIntentSample; authority?: HbsTaskAuthority }
export interface HbsProactiveResearch {
  enabled: boolean
  pollIntervalSec: number
  sources: Record<
    string,
    {
      enabled: boolean
      lastCheckedAt?: number | null
      status?: 'idle' | 'ok' | 'unavailable'
      lastError?: string | null
    }
  >
  quietHours?: { enabled: boolean; start: string; end: string; timeZone: string; timeZoneMode?: 'system' | 'fixed' }
  mutedMatterCount: number
}

export interface HbsAutomationTask {
  id: string
  title: string
  revision: number
  status: 'active' | 'paused' | 'delivered'
  nextRunAt: number
  intent: HbsIntentSample
  authority: HbsTaskAuthority
}
export interface HbsAutomationRun extends HbsRunVerification {
  id: string
  scheduledAt: number
  finishedAt: number
  preview: HbsIntentPreview
}
export type HbsAutomationsResponse =
  | HbsIntentPreview
  | HbsAutomationTask
  | { items: HbsAutomationTask[] }
  | { items: HbsAutomationRun[] }
  | { deleted: true; id: string }
export interface HbsIntentSuggestion {
  intentId: string
  source: HbsIntentSample['source']
  title: string
  checkedScope: string
  boundary: string
  siteId?: string
}
