// SPDX-License-Identifier: MPL-2.0
/**
 * Main-only identity for transports that resolve rotating credentials lazily.
 * The stable owner may survive access/refresh token rotation, but not an
 * account switch. No secret material is retained by this boundary.
 */

const dynamicCredentialOwners = new WeakMap<Function, Readonly<{
  providerId: string
  credentialId: string
}>>()

function boundedIdentity(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized && normalized.length <= 512 && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : null
}

export function bindMainProviderDynamicCredentialOwner<T extends Function>(
  transport: T,
  input: Readonly<{ providerId: string; credentialId: string }>,
): T {
  const providerId = boundedIdentity(input.providerId)
  const credentialId = boundedIdentity(input.credentialId)
  if (!providerId || !credentialId) {
    throw new Error('Dynamic Provider credential owner identity is invalid.')
  }
  const existing = dynamicCredentialOwners.get(transport)
  if (
    existing
    && (existing.providerId !== providerId || existing.credentialId !== credentialId)
  ) {
    throw new Error('Dynamic Provider transport is already bound to another credential owner.')
  }
  if (!existing) {
    dynamicCredentialOwners.set(transport, Object.freeze({ providerId, credentialId }))
  }
  return transport
}

export function resolveMainProviderDynamicCredentialOwner(
  transport: unknown,
): Readonly<{ providerId: string; credentialId: string }> | null {
  return typeof transport === 'function'
    ? dynamicCredentialOwners.get(transport) ?? null
    : null
}
