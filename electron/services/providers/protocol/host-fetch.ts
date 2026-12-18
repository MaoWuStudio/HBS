// SPDX-License-Identifier: MPL-2.0
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { net } from 'electron'

type MockAwareFetch = typeof fetch & {
  mock?: unknown
}

let cachedElectronNetFetch: typeof fetch | undefined
let cachedElectronNetFetchTarget: unknown

/**
 * Resolves the proxy-aware Electron `net.fetch` transport in the Main process,
 * while remaining compatible with Node-mode unit tests (`ELECTRON_RUN_AS_NODE=1`
 * and `vi.stubGlobal('fetch', ...)`).
 */
export function resolveProviderHostFetch(explicitFetch?: typeof fetch): typeof fetch {
  if (explicitFetch) {
    return explicitFetch
  }
  const globalFetch = globalThis.fetch as MockAwareFetch
  if (typeof globalFetch === 'function' && 'mock' in globalFetch) {
    return globalFetch
  }
  const electronNetFetch = (net as { fetch?: MockAwareFetch } | undefined)?.fetch
  if (typeof electronNetFetch === 'function') {
    if ('mock' in electronNetFetch) {
      return ((input, init) => electronNetFetch.call(net, input instanceof URL ? input.href : input, init)) as typeof fetch
    }
    if (cachedElectronNetFetchTarget !== electronNetFetch || !cachedElectronNetFetch) {
      cachedElectronNetFetchTarget = electronNetFetch
      cachedElectronNetFetch = ((input, init) => electronNetFetch.call(net, input instanceof URL ? input.href : input, init)) as typeof fetch
    }
    return cachedElectronNetFetch
  }
  return globalFetch
}

/** A loopback route never follows a redirect or submits a body to a different origin. */
export function restrictLoopbackFetch(endpoint: string | undefined, send: typeof fetch): typeof fetch {
  if (!endpoint || !isLoopbackProviderEndpoint(endpoint)) return send
  const origin = new URL(endpoint).origin
  return async (input, init) => {
    const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (target.origin !== origin || target.username || target.password) throw new Error('local_endpoint_changed')
    return send(input, { ...init, redirect: 'error' })
  }
}

/** SDK retries do not necessarily re-enter model admission. Check every transport attempt. */
export function modelRequestFetch(config: { baseUrl?: string; modelPolicyIssue?: () => string | undefined }, send: typeof fetch): typeof fetch {
  const transport = restrictLoopbackFetch(config.baseUrl, send)
  if (!config.modelPolicyIssue) return transport
  return async (url, init) => {
    const blocked = config.modelPolicyIssue?.()
    if (blocked) throw new Error(blocked)
    return transport(url, init)
  }
}
