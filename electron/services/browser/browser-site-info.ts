// SPDX-License-Identifier: MPL-2.0
import { X509Certificate } from 'node:crypto'
import type { HbsBrowserSiteInfo } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserDebugger } from './browser-debugger'

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const safeUrl = (raw: string): URL | null => { if (!raw) return null; try { return new URL(raw) } catch { return null } }
/** Read actual Chromium connection state. HTTPS spelling alone never establishes certificate trust. */
export async function readBrowserSiteInfo(url: string, title: string, debuggerOwner: BrowserDebugger, assertCurrent: () => void): Promise<HbsBrowserSiteInfo> {
  const parsed = safeUrl(url)
  if (!parsed) return { url, title, origin: null, security: 'unknown' }
  const result: HbsBrowserSiteInfo = { url, title, origin: parsed.origin === 'null' ? null : parsed.origin, security: parsed.protocol === 'file:' ? 'local' : parsed.protocol === 'http:' ? 'insecure' : 'unknown' }
  if (parsed.protocol !== 'https:') return result
  const lease = await debuggerOwner.acquire((method, params) => {
    if (method !== 'Security.visibleSecurityStateChanged') return
    const state = record(params.visibleSecurityState), certificate = record(state.certificateSecurityState)
    result.security = state.securityState === 'secure' ? 'secure' : ['insecure', 'insecure-broken'].includes(String(state.securityState)) ? 'insecure' : 'unknown'
    if (typeof certificate.protocol === 'string') result.protocol = certificate.protocol
  })
  try {
    await lease.send('Security.enable')
    assertCurrent()
    const certificates = await lease.send('Network.getCertificate', { origin: parsed.origin })
    assertCurrent()
    if (Array.isArray(certificates.tableNames) && typeof certificates.tableNames[0] === 'string') {
      const certificate = new X509Certificate(Buffer.from(certificates.tableNames[0], 'base64'))
      result.certificate = { subject: certificate.subject, issuer: certificate.issuer, validFrom: certificate.validFrom, validTo: certificate.validTo, fingerprint: certificate.fingerprint256 }
    }
  } catch (error) { assertCurrent(); result.error = error instanceof Error ? error.message : 'browser_certificate_unavailable' }
  finally { await lease.release() }
  return result
}
