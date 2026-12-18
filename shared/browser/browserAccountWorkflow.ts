// SPDX-License-Identifier: MPL-2.0
import type { HbsBrowserPageTarget } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserAccountInput, BrowserAddressInput, BrowserCardInput } from './browserUserData'

/** Trusted product UI only. Neither this API nor captured values are exposed to browser packages. */
export interface BrowserLoginCaller {
  sessionId: string; rootSessionId: string; turnId: string; callId: string; workspaceId: string
  actor: 'main-agent' | 'agent-task'; label: string
}
export interface BrowserLoginPrompt {
  id: string; caller: BrowserLoginCaller; origin: string; purpose: string
  phase: 'approval' | 'opening' | 'private' | 'failed'; accountId: string
  accounts: { id: string; alias: string }[]; target?: HbsBrowserPageTarget
  filled?: number; submitted?: boolean | 'unknown'; error?: string
}
export interface BrowserSaveOffer {
  id: string; target: HbsBrowserPageTarget; origin: string; kind: 'account' | 'card' | 'address'; update: boolean
  sessionId?: string | null; site?: string; preview?: string
}
export interface BrowserAccountWorkflowState { logins: BrowserLoginPrompt[]; offers: BrowserSaveOffer[] }
export type BrowserAccountWorkflowRequest =
  | { method: 'state' }
  | { method: 'approve'; id: string; accountId: string; submit: boolean }
  | { method: 'cancel' | 'finish' | 'dismissOffer'; id: string }
  | { method: 'readOffer'; id: string }
export type BrowserAccountWorkflowResponse =
  | BrowserAccountWorkflowState
  | { kind: 'account'; input: BrowserAccountInput }
  | { kind: 'card'; input: BrowserCardInput }
  | { kind: 'address'; input: BrowserAddressInput }
export interface BrowserPrivateFormCapture {
  kind: 'account' | 'card' | 'address'; origin: string; title: string; values: Record<string, string>
}
