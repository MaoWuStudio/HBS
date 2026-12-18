// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import type { ProviderConfig } from '../ai/types'
import type { ProviderCredentialRouting } from '../ai/provider-manager-credential-routing'
import { readProviderRequestFailure } from './protocol/provider-request-failure'

/** In-memory only, scoped to this operation. An alias cannot erase a principal's Retry-After. */
function principal(config: ProviderConfig) {
  const oauth = config.oauthCredentials
  return createHash('sha256').update(JSON.stringify(oauth ? ['oauth', oauth.accountId ?? oauth.credentialId]
    : config.apiKey || config.authToken ? ['key', config.apiKey, config.authToken] : ['endpoint', config.baseUrl])).digest('hex')
}

export function guardAuxiliaryProvider(
  config: ProviderConfig, localOnly: boolean, current: () => boolean, holds = new Map<string, number>(),
): ProviderConfig {
  const accepts = (item: ProviderConfig) => current() && (!localOnly ||
    (!!item.localRuntime && !item.oauthCredentials && !item.protocolAdapterId && isLoopbackProviderEndpoint(item.baseUrl)))
  if (!accepts(config)) throw new Error('auxiliary_route_revoked')
  const pool = config.credentialRouting
  if (!pool) return localOnly ? { ...config, localOnly: true } : config
  let nextAt: number | undefined
  const guard = (select: ProviderCredentialRouting['select']) => (exclude: readonly string[]) => {
    nextAt = undefined
    const deny = new Set(exclude)
    while (current()) {
      const selected = select([...deny])
      if (!selected || deny.has(selected.credentialId) || !accepts(selected.config)) break
      const until = holds.get(principal(selected.config))
      if (until === undefined || until <= Date.now()) return localOnly ? { ...selected, config: { ...selected.config, localOnly: true } } : selected
      nextAt = Math.min(until, nextAt ?? until)
      deny.add(selected.credentialId)
    }
    return null
  }
  return { ...config, ...(localOnly && { localOnly: true }), credentialRouting: {
    ...pool, select: guard(pool.select),
    ...(pool.selectForLegacyContinuation && { selectForLegacyContinuation: guard(pool.selectForLegacyContinuation) }),
    unavailable: () => {
      const other = pool.unavailable?.().retryAt
      return { retryAt: nextAt === undefined ? other : Math.min(other ?? nextAt, nextAt) }
    },
    onFailure(selected, event) {
      const upstream = readProviderRequestFailure(event)
      if (event.retryAfterMs && (upstream?.kind === 'rate_limit' || upstream?.kind === 'billing')) {
        const key = principal(selected)
        holds.set(key, Math.max(holds.get(key) ?? 0, Date.now() + event.retryAfterMs))
      }
    },
  } }
}
