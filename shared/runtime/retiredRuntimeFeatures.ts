// SPDX-License-Identifier: MPL-2.0
/** Legacy data is retained for migration; none of these values enables a runtime feature. */
export function wasRetiredNetworkProxyEnabled(value: unknown): boolean {
  return value === true || Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (value as Record<string, unknown>).enabled === true)
}
