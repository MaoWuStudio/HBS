// SPDX-License-Identifier: MPL-2.0
export type ProviderAdapterBaseProtocol = 'openai-compatible' | 'anthropic-messages'

export function isProviderAdapterBaseProtocol(value: unknown): value is ProviderAdapterBaseProtocol {
  return value === 'openai-compatible' || value === 'anthropic-messages'
}

/** Channel bindings identify a contribution within one installed package. */
export function isProviderAdapterIdPart(value: unknown): value is string {
  return typeof value === 'string' && /^[^:\s/\\\u0000-\u001f\u007f]+$/u.test(value)
}

export function normalizeProtocolAdapterId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value === 'string') {
    const id = value.trim()
    if (!id) return null
    const parts = id.split(':')
    if (parts.length === 2 && parts.every(isProviderAdapterIdPart)) return id
  }
  throw new Error('protocolAdapterId must identify a package and adapter as <packageId>:<adapterId>.')
}

export interface ProviderAdapterToolSchemaPolicy {
  readonly stripStrict?: boolean
  readonly stripDollarSchema?: boolean
  readonly stripAdditionalProperties?: boolean
}
