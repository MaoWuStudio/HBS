// SPDX-License-Identifier: MPL-2.0
import { parseRuntimeUrl } from '../runtimeUrl'

const credentialName = /^(?:(?:[a-z0-9]+[_-])*(?:token|secret|password|passwd|auth|authorization|session(?:[_-]?id)?|cookie|credentials?|(?:api|access|private|secret)[_-]?key)|code|authorization[_-]?code)$/i
const credentialValue = /(?:bearer\s+[a-z0-9._~+/-]+=*|sk-[a-z0-9]{10,}|gh[pousr]_[a-z0-9_]{20,}|akia[0-9a-z]{16}|-----begin [a-z ]*private key-----)/i

function decoded(value: string) {
  try { return decodeURIComponent(value.replace(/\+/g, ' ')) } catch { return value }
}

function containsCredential(part: string) {
  const value = decoded(part)
  if (credentialValue.test(value)) return true
  return value.split(/[?&#;]/).some((entry) => {
    const separator = entry.indexOf('=')
    if (separator < 0) return false
    const name = entry.slice(0, separator).replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    return credentialName.test(name)
  })
}

/** Preserve usable public locators; only credential-bearing query/fragment data is hidden. */
export function projectWebSourceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const url = parseRuntimeUrl(value)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined
  const hiddenCredentials = Boolean(url.username || url.password)
  const search = hiddenCredentials || containsCredential(url.search) ? '?[redacted]' : url.search
  const hash = containsCredential(url.hash) ? '#[redacted]' : url.hash
  return `${url.protocol}//${url.host}${url.pathname || '/'}${search}${hash}`
}

/** Older records may contain placeholders instead of the requested page's real locator. */
export function isRedactedWebSourceUrl(value: string): boolean {
  const url = parseRuntimeUrl(value)
  return Boolean(url && (decoded(url.search.slice(1)) === '[redacted]' || decoded(url.hash.slice(1)) === '[redacted]'))
}
