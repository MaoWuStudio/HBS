// SPDX-License-Identifier: MPL-2.0
export const PROXY_ENVIRONMENT_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const
const proxyKeys = new Set<string>(PROXY_ENVIRONMENT_KEYS)

export function isProxyEnvironmentKey(key: string): boolean {
  return proxyKeys.has(key.toUpperCase())
}

/** Only credential-free proxy endpoints cross the child process boundary. */
export function inheritedEnvironmentValue(key: string, value: string): string | undefined {
  if (!isProxyEnvironmentKey(key) || !value.includes('@')) return value
  if (key.toUpperCase() === 'NO_PROXY') return undefined
  try {
    const url = new URL(value.includes('://') ? value : `http://${value}`)
    if (!url.username && !url.password) return value
  } catch { /* An ambiguous authority may also contain credentials. */ }
  return undefined
}
