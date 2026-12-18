// SPDX-License-Identifier: MPL-2.0
import supported from './google-billing-account-domains.json'

// Exact Google-owned account origins from Google's public domain list, bundled for offline login.
// No wildcard for arbitrary suffixes or lookalike hostnames.
const accounts = new Set(supported.domains.map(domain => `https://accounts${domain}`))
const handoffPaths = new Set(['/SetSID', '/accounts/SetSID', '/CheckCookie', '/RotateCookies'])
const youtubeHandoff = (url: URL) => url.origin === 'https://accounts.youtube.com' && url.pathname === '/accounts/SetSID'

export function isGoogleBillingAccountPage(raw: string): boolean {
  try { const url = new URL(raw); return accounts.has(url.origin) || youtubeHandoff(url) } catch { return false }
}
export function isGoogleBillingSessionHandoff(raw: string): boolean {
  try { const url = new URL(raw); return accounts.has(url.origin) && handoffPaths.has(url.pathname) || youtubeHandoff(url) } catch { return false }
}
export function isGoogleBillingNavigationAllowed(raw: string): boolean {
  try { const url = new URL(raw); return url.origin === 'https://aistudio.google.com' || accounts.has(url.origin) || youtubeHandoff(url) } catch { return false }
}
