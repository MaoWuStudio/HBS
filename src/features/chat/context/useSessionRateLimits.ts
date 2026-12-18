// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import type { ProviderRateSample, SessionRateLimits } from '@shared/providers/providerRateLimits'

type RateIdentity = Pick<ProviderRateSample, 'provider' | 'model' | 'endpointFingerprint' | 'credentialId'>
export function matchingSessionRateSample<T extends RateIdentity>(sample: T | undefined, route?: Partial<RateIdentity>) {
  return sample && route && sample.provider === route.provider && sample.model === route.model
    && (!route.endpointFingerprint || sample.endpointFingerprint === route.endpointFingerprint)
    && (!route.credentialId || sample.credentialId === route.credentialId) ? sample : undefined
}

/** Only the visible session reads the Host's local observations. No provider calls. */
export function useSessionRateLimits(sessionId?: string | null, model?: string) {
  const [state, setState] = useState<{ id: string; model?: string; snapshot: SessionRateLimits }>()
  useEffect(() => {
    if (!sessionId || !window.workbench?.readSessionRateLimits) {
      setState(undefined)
      return
    }
    let sequence = 0
    const read = async () => {
      const version = ++sequence
      try {
        const snapshot = model ? await window.workbench.readSessionRateLimits(sessionId, model) : await window.workbench.readSessionRateLimits(sessionId)
        if (sequence === version) setState({ id: sessionId, model, snapshot })
      } catch {
        if (sequence === version) setState(undefined)
      }
    }
    const stop = window.workbench.onSessionRateLimitsChanged?.(id => { if (id === sessionId) void read() })
    void read()
    return () => { ++sequence; stop?.() }
  }, [sessionId, model])
  return state?.id === sessionId && state?.model === model ? state?.snapshot : undefined
}
