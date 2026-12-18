// SPDX-License-Identifier: Apache-2.0
export type HbsConnectionProvider = 'google' | 'microsoft' | 'github' | 'email' | 'mcp'
export type HbsConnectionCapability =
  | 'mail.read'
  | 'mail.send'
  | 'calendar.read'
  | 'calendar.write'
  | 'drive.read'
  | 'contacts.read'
export interface HbsConnectionSummary {
  id: string
  provider: HbsConnectionProvider
  label: string
  grantedScopes: string[]
  capabilities: HbsConnectionCapability[]
  browserSessionAvailable: boolean
}
type OAuthProvider = 'google' | 'microsoft' | 'github'
export type HbsConnectionsRequest =
  | { type: 'connections:list' }
  | { type: 'connections:probe-cli'; provider: 'google' | 'github' }
  | { type: 'connections:connect-cli'; provider: 'google' | 'github'; confirmed: true }
  | {
      type: 'connections:start-oauth'
      provider: OAuthProvider
      capabilities?: readonly HbsConnectionCapability[]
      openIn?: 'external' | 'builtin'
    }
  | {
      type: 'connections:upgrade-scopes'
      connectionId: string
      capabilities: readonly HbsConnectionCapability[]
      openIn?: 'external' | 'builtin'
    }
  | { type: 'connections:cancel-oauth'; provider: OAuthProvider }
  | { type: 'connections:disconnect'; connectionId: string }
export type HbsConnectionsResponse =
  | { connections: HbsConnectionSummary[] }
  | { ok: true; flowId?: string; login?: string }
  | { available: boolean; loggedIn: boolean; login?: string; host?: string }
