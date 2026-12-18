// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProviderQuotaSnapshot } from '@shared/providers/providerQuota'

// Reuse presentation snapshots across page remounts, but never across a new
// preload bridge or a changed caller identity. Main still owns account validity.
const snapshots = new WeakMap<object, Map<string | undefined, { identity: unknown; snapshot: ProviderQuotaSnapshot }>>()
function cache() {
  const bridge = window.workbench
  let entries = snapshots.get(bridge)
  if (!entries) { entries = new Map(); snapshots.set(bridge, entries) }
  return entries
}

/** Active-page polling. Main owns caching, credentials and retry eligibility. */
export function useProviderQuotas(enabled: boolean, identity: unknown, provider?: string, initial: 'cached' | 'background' = 'background') {
  const sequence = useRef(0)
  const recovery = useRef<{ identity: unknown; provider?: string; request: number } | null>(null)
  const [state, setState] = useState<{ identity: unknown; provider?: string; snapshot: ProviderQuotaSnapshot | null; loading: boolean; failed: boolean; recovering: boolean }>(() => {
    const previous = cache().get(provider)
    return { identity, provider, snapshot: previous && previous.identity === identity ? previous.snapshot : null, loading: false, failed: false, recovering: false }
  })
  const run = useCallback(async (force: boolean, recover: boolean, refreshProvider = provider, cachedOnly = false) => {
    if (!enabled || document.visibilityState === 'hidden' || (recovery.current && recovery.current.identity === identity && recovery.current.provider === provider)) return
    const request = ++sequence.current
    if (recover) recovery.current = { identity, provider, request }
    setState(previous => ({ identity, provider, snapshot: previous.identity === identity && previous.provider === provider ? previous.snapshot : null, loading: true, failed: false, recovering: recover }))
    try {
      let snapshot = await (recover ? window.workbench.refreshClaudeQuotaCredentials() : window.workbench.readProviderQuotas({ force, mode: cachedOnly ? 'cached' : 'background', ...(refreshProvider === undefined ? {} : { provider: refreshProvider }) }))
      if (refreshProvider !== provider) snapshot = await window.workbench.readProviderQuotas({ mode: 'cached', ...(provider === undefined ? {} : { provider }) })
      if (request === sequence.current) {
        cache().set(provider, { identity, snapshot })
        setState({ identity, provider, snapshot, loading: false, failed: false, recovering: false })
      }
    } catch {
      if (request === sequence.current) setState(previous => ({ ...previous, loading: false, failed: true, recovering: false }))
    } finally { if (recovery.current?.request === request) recovery.current = null }
  }, [enabled, identity, provider])
  const refresh = useCallback((force = true) => run(force, false, provider, !force && initial === 'cached'), [run, provider, initial])
  const refreshProvider = useCallback((target: string) => run(true, false, target), [run])
  const refreshClaudeCredentials = useCallback(() => run(true, true), [run])
  useEffect(() => {
    if (!enabled) return
    void refresh(false)
    const stop = window.workbench.onProviderQuotasChanged?.(changedProvider => {
      if (provider === undefined || changedProvider === provider) void run(false, false, provider, true)
    })
    if (initial === 'cached') return () => { ++sequence.current; recovery.current = null; stop?.() }
    const foreground = () => { if (document.visibilityState !== 'hidden') void refresh(false) }
    const interval = window.setInterval(foreground, 60_000)
    window.addEventListener('focus', foreground)
    document.addEventListener('visibilitychange', foreground)
    return () => { ++sequence.current; recovery.current = null; stop?.(); window.clearInterval(interval); window.removeEventListener('focus', foreground); document.removeEventListener('visibilitychange', foreground) }
  }, [enabled, provider, refresh, run, initial])
  const current = enabled && state.identity === identity && state.provider === provider
  const snapshot = current ? state.snapshot : null
  const refreshingProviders = new Set(snapshot?.channels.filter(channel => channel.refreshing).map(channel => channel.provider))
  return { snapshot, loading: current && (state.recovering || (!snapshot && state.loading) || refreshingProviders.size > 0), failed: current && state.failed, recovering: current && state.recovering, refreshingProviders, refresh, refreshProvider, refreshClaudeCredentials }
}
