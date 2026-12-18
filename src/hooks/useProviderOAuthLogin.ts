// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProviderOAuthDeviceCodeNotice, ProviderOAuthLoginMethod, ProviderOAuthLoginResult } from '@shared/providers/providerOAuth'

/** Owns one settings surface's sign-in attempt and its transient authorization code. */
export function useProviderOAuthLogin(provider: string) {
  const [pending, setPending] = useState(false)
  const [method, setMethod] = useState<ProviderOAuthLoginMethod>('browser')
  const [deviceCode, setDeviceCode] = useState<ProviderOAuthDeviceCodeNotice | null>(null)
  const [error, setError] = useState('')
  const [callbackUnavailable, setCallbackUnavailable] = useState(false)
  const [status, setStatus] = useState<'cancelled' | 'expired' | null>(null)
  const active = useRef<{ provider: 'openai-codex' | 'xai'; operationId: string } | null>(null)
  const revision = useRef(0)

  const stop = useCallback(() => {
    const attempt = active.current
    active.current = null
    ++revision.current
    if (attempt) void window.workbench.cancelProviderOAuthLogin(attempt.provider, attempt.operationId).catch(() => {})
  }, [])
  const cancel = useCallback(() => {
    stop(); setPending(false); setDeviceCode(null); setError(''); setCallbackUnavailable(false); setStatus('cancelled')
  }, [stop])

  useEffect(() => {
    setPending(false); setDeviceCode(null); setError(''); setCallbackUnavailable(false); setStatus(null)
    const unsubscribe = window.workbench?.onProviderOAuthDeviceCode?.(notice => {
      const attempt = active.current
      if (attempt && notice.provider === attempt.provider && notice.operationId === attempt.operationId) setDeviceCode(notice)
    })
    return () => { unsubscribe?.(); stop() }
  }, [provider, stop])

  useEffect(() => {
    if (!pending || deviceCode?.expiresAt === undefined) return
    const expire = () => { stop(); setPending(false); setDeviceCode(null); setStatus('expired') }
    const timer = window.setTimeout(expire, Math.max(0, deviceCode.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [deviceCode, pending, stop])

  const login = useCallback(async (requestedMethod: ProviderOAuthLoginMethod = 'browser'): Promise<{ result: ProviderOAuthLoginResult; isCurrent: () => boolean } | undefined> => {
    if (provider !== 'openai-codex' && provider !== 'xai') return
    stop()
    const current = revision.current
    const isCurrent = () => revision.current === current
    const operationId = crypto.randomUUID()
    active.current = { provider, operationId }
    setPending(true); setMethod(provider === 'xai' ? 'device_code' : requestedMethod); setDeviceCode(null); setError(''); setCallbackUnavailable(false); setStatus(null)
    try {
      const result = await window.workbench.loginProviderOAuth(provider, { operationId, ...(provider === 'openai-codex' ? { method: requestedMethod } : {}) })
      if (!isCurrent()) return
      if (result.cancelled) { setStatus('cancelled'); return }
      if (!result.success) { setError(result.message); setCallbackUnavailable(result.errorCode === 'callback_unavailable'); return }
      return { result, isCurrent }
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      if (isCurrent()) { active.current = null; setPending(false); setDeviceCode(null) }
    }
  }, [provider, stop])

  return { pending, method, deviceCode, error, callbackUnavailable, status, login, cancel }
}
