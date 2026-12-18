// SPDX-License-Identifier: Apache-2.0
/** User-facing browser services. Secrets are handled by the trusted Host UI, never model tools. */
export interface HbsBrowserSiteInfo {
  url: string
  origin: string | null
  title: string
  security: 'secure' | 'insecure' | 'unknown' | 'local'
  protocol?: string
  certificate?: { subject: string; issuer: string; validFrom: string; validTo: string; fingerprint: string }
  error?: string
}
export interface HbsSavedWebsiteAccount {
  id: string; origin: string; site: string; alias: string; username: string; updatedAt: string
  policy?: HbsWebsiteLoginPolicy
}
export interface HbsWebsiteLoginPolicy {
  mode: 'user-only' | 'ask' | 'auto'
  origins: string[]
  expiresAt?: string
  actors?: ('main-agent' | 'agent-task')[]
  workspaceIds?: string[]
  sessionIds?: string[]
}
export interface HbsSavedBrowserCard {
  id: string; name: string; holder: string; last4: string; expiry: string; saveCvv: boolean; billingAddressId: string; updatedAt: string
}
export interface HbsBrowserAddress {
  id: string; alias: string; name: string; company: string; email: string; phone: string; country: string
  region: string; city: string; district: string; line1: string; line2: string; postal: string; updatedAt: string
}
export interface HbsBrowserUserData {
  accounts: HbsSavedWebsiteAccount[]; cards: HbsSavedBrowserCard[]; addresses: HbsBrowserAddress[]
  defaultLoginPolicy: HbsWebsiteLoginPolicy
  /** Collections or login rules with unreadable saved data retained by the Host. */
  unavailable?: ('accounts' | 'cards' | 'addresses' | 'defaultLoginPolicy')[]
}
export type HbsBrowserSavedDataReference = { kind: 'account' | 'card' | 'address'; id: string }
export interface HbsBrowserAutofillSuggestions {
  language: string
  forms: { id: string; kind: 'account' | 'card' | 'address'; fields: string[]; origin: string; destinationOrigin: string; label: string; login?: boolean; hasNewPassword?: boolean; populated?: boolean }[]
  origin: string; documentRevision: number; accounts: HbsSavedWebsiteAccount[]; relatedAccounts?: HbsSavedWebsiteAccount[]; cards: HbsSavedBrowserCard[]
  addresses: HbsBrowserAddress[]; fields: ('username' | 'password' | 'card' | 'billing' | 'shipping' | 'address')[]
}
export interface HbsBrowserFillReceipt {
  filled: number; fields: string[]; status: 'filled' | 'needs-user'; documentRevision: number
}
export type HbsBrowserTranslationEngine = 'local-nmt' | 'ai-model'
export type HbsBrowserTranslationBackend = 'native-sidecar' | 'wasm-worker' | 'ai-model'
export interface HbsBrowserTranslationSettings {
  engine?: HbsBrowserTranslationEngine
  displayMode?: 'replace' | 'bilingual'
  hoverShowOriginal?: boolean
  language: string; provider?: string; model?: string; skillId?: string; instructions: string
  automaticOrigins: string[]; automaticLanguages: string[]; autoTranslateNonSystemLanguage?: boolean; autoApplyCached?: boolean
}
export interface HbsBrowserTextParagraph { id: string; text: string; sourceHash: string; blockId?: string; priority?: 0 | 1 | 2 | 3; mainContent?: boolean }
export interface HbsBrowserTranslationDisplayReceipt { applied: number; total: number; unmatched: number }
export interface HbsBrowserTextSnapshot {
  url: string; title: string; documentRevision: number; version: string; language: string; paragraphs: HbsBrowserTextParagraph[]
}
export interface HbsBrowserTranslationRecord {
  id: string; url: string; title: string; sourceVersion: string; language: string; instructions: string; createdAt: string
  status: 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
  completed: number; total: number; error?: string; engine?: HbsBrowserTranslationEngine; provider?: string; model?: string; skillId?: string
  backend?: HbsBrowserTranslationBackend; previousId?: string; usage?: { inputTokens: number; outputTokens: number }
  paragraphs: { id: string; source: string; sourceHash: string; text: string; translated?: boolean; edited?: boolean }[]
}
export type HbsBrowserTranslationSummary = Omit<HbsBrowserTranslationRecord, 'paragraphs'>
export interface HbsBrowserTranslationDelta {
  id: string; url: string; completed: number; total: number; status: HbsBrowserTranslationRecord['status']
  backend?: HbsBrowserTranslationBackend
  deltaParagraphs: HbsBrowserTranslationRecord['paragraphs']
}
export interface HbsBrowserTranslationState {
  readonly settingsIssue?: string
  readonly systemDisplayLanguage?: string
  records: HbsBrowserTranslationSummary[]; settings: HbsBrowserTranslationSettings
}
export interface HbsBrowserTranslationOptions { providers: { id: string; label: string; model: string }[]; skills: { id: string; name: string }[] }
export type HbsBrowserLanguagePackDirection = 'none' | 'inbound' | 'outbound' | 'bidirectional'
export interface HbsBrowserLanguagePackProgress {
  transferredBytes: number
  totalBytes: number
  percent: number
  targetDirection: 'inbound' | 'bidirectional'
}
export interface HbsBrowserLanguagePackInfo {
  code: string
  label: string
  nativeLabel: string
  bundled: boolean
  installedDirection: HbsBrowserLanguagePackDirection
  inboundBytes: number
  outboundBytes: number
  bidirectionalBytes: number
  status: 'installed' | 'available' | 'downloading' | 'failed'
  progress?: HbsBrowserLanguagePackProgress
  error?: string
}
export interface HbsBrowserLanguagePacksState {
  runtimeReady: boolean
  mirror: string
  customMirrorUrl?: string
  mirrors: readonly { id: string; label: string; baseUrl: string }[]
  packs: readonly HbsBrowserLanguagePackInfo[]
}
