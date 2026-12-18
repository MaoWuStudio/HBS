// SPDX-License-Identifier: MPL-2.0

/** Display-only hint. Never substitute it for a credential in an update. */
export function maskProviderApiKey(value: string): string {
  const key = value.trim()
  // Structured credentials (e.g. service-account JSON) have no useful key edges.
  if (key.length <= 12 || key.startsWith('{') || key.startsWith('[')) return '••••••••'
  return `${key.slice(0, 6)}••••••••${key.slice(-4)}`
}
