// SPDX-License-Identifier: MPL-2.0
import type { HbsBrowserAddress, HbsBrowserUserData, HbsSavedBrowserCard, HbsSavedWebsiteAccount, HbsWebsiteLoginPolicy } from '@hongbaoshu/frontend-api/plugin'

export interface BrowserAccountInput { id?: string; origin: string; site: string; alias: string; username: string; password?: string; policy?: HbsWebsiteLoginPolicy }
export interface BrowserCardInput { id?: string; name: string; holder: string; number?: string; expiry: string; cvv?: string; saveCvv: boolean; billingAddressId: string }
export type BrowserAddressInput = Omit<HbsBrowserAddress, 'id' | 'updatedAt'> & { id?: string }
export interface BrowserImportSource { id: string; browser: 'chrome' | 'edge'; name: string; history: boolean; requiresElevationForAppBound: boolean }
export type BrowserAppBoundCount = number | 'browser_source_locked' | 'browser_source_unreadable'
export type BrowserImportStoreStatus = 'ready' | 'locked' | 'missing' | 'unreadable'
export interface BrowserImportStoreSummary { status: BrowserImportStoreStatus; importable: number; appBound: number }
export interface BrowserImportInspection {
  passwords: BrowserImportStoreSummary
  cookies: BrowserImportStoreSummary
  history: { status: BrowserImportStoreStatus; records: number }
}
export interface BrowserImportedCookieInput {
  hostKey: string
  name: string
  value: string
  path: string
  expiresAt?: number
  secure: boolean
  httpOnly: boolean
  sameSite: number
}
export type BrowserImportIssue =
  | 'browser_source_locked'
  | 'browser_passwords_import_failed'
  | 'browser_cookies_import_failed'
  | 'browser_history_import_failed'
  | 'browser_csv_import_failed'
  | 'browser_profile_credentials_unavailable'
export interface BrowserImportResult {
  passwords: number; cookies: number; history: number; skipped: number
  appBoundSkipped?: Partial<Record<'passwords' | 'cookies', BrowserAppBoundCount>>
  issues: BrowserImportIssue[]
}
export type BrowserUserDataRequest =
  | { method: 'listImportSources' }
  | { method: 'inspectImportSource'; sourceId: string }
  | { method: 'importBrowserData'; sourceId: string; passwords: boolean; history: boolean; cookies?: boolean }
  | { method: 'list' | 'osAuthStatus' | 'verifyIdentity' }
  | { method: 'read'; kind: 'account' | 'card' | 'address'; id: string }
  | { method: 'saveAccount'; input: BrowserAccountInput }
  | { method: 'saveCard'; input: BrowserCardInput }
  | { method: 'saveAddress'; input: BrowserAddressInput }
  | { method: 'remove'; kind: 'account' | 'card' | 'address'; id: string }
  | { method: 'setDefaultPolicy'; policy: HbsWebsiteLoginPolicy }
  | { method: 'setAccountPolicy'; id: string; policy: HbsWebsiteLoginPolicy | null }
  | { method: 'recognize'; target: import('@hongbaoshu/frontend-api/plugin').HbsBrowserPageTarget; kind: 'account' | 'card' | 'address' }
export type BrowserUserDataResponse = { sources: BrowserImportSource[] } | { inspection: BrowserImportInspection } | { imported: BrowserImportResult | null } | { osAuthConfigured: boolean; windows: boolean } | (HbsBrowserUserData & { savedId?: string }) | BrowserAccountInput | BrowserCardInput | BrowserAddressInput
export type { HbsBrowserUserData, HbsSavedWebsiteAccount, HbsSavedBrowserCard }
export type BrowserTranslationManagementRequest =
  | { method: 'state' | 'options' | 'clearFailed' | 'languagePacks' | 'importLanguagePack' }
  | { method: 'settings'; settings: import('@hongbaoshu/frontend-api/plugin').HbsBrowserTranslationSettings }
  | { method: 'getRecord' | 'cancel' | 'remove'; id: string }
  | { method: 'edit'; id: string; paragraphId: string; text: string }
  | { method: 'installLanguagePack'; code: string; direction: 'inbound' | 'bidirectional' }
  | { method: 'cancelLanguagePack'; code: string }
  | { method: 'removeLanguagePack'; code: string }
  | { method: 'setLanguagePackMirror'; mirror: string; customMirrorUrl?: string }

export type BrowserTranslationManagementResponse =
  | import('@hongbaoshu/frontend-api/plugin').HbsBrowserTranslationRecord
  | import('@hongbaoshu/frontend-api/plugin').HbsBrowserTranslationState
  | import('@hongbaoshu/frontend-api/plugin').HbsBrowserTranslationOptions
  | import('@hongbaoshu/frontend-api/plugin').HbsBrowserLanguagePacksState
  | { importedModelIds: readonly string[]; snapshot: import('@hongbaoshu/frontend-api/plugin').HbsBrowserLanguagePacksState }
  | null
