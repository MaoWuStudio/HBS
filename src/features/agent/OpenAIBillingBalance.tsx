// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, RefreshCw, Unplug } from 'lucide-react'
import type { OpenAIWebBalanceRequest, OpenAIWebBalanceState } from '@shared/providers/openaiBillingWeb'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { BillingDiagnostics } from './BillingDiagnostics'

export function OpenAIBillingBalance({ keyId, name, enabled }: { keyId: string; name: string; enabled: boolean }) {
  const text = usePrototypeText(), { locale } = useI18n()
  const [state, setState] = useState<OpenAIWebBalanceState>(), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [now, setNow] = useState(Date.now)
  const mounted = useRef(false), pending = useRef(false), sequence = useRef(0)
  const confirm = useScopedConfirmation({ keyId, name, enabled, state, busy })
  const read = useCallback(async () => {
    const request = ++sequence.current
    try { const result = await window.workbench.openaiBillingWeb({ action: 'read', keyId }); if (mounted.current && request === sequence.current) { setState(result); setError('') } }
    catch { if (mounted.current && request === sequence.current) setError('openai_balance_unavailable') }
  }, [keyId])
  useEffect(() => {
    mounted.current = true
    if (enabled) void read()
    const stop = window.workbench.onProviderQuotasChanged?.(provider => { if (enabled && provider === 'openai') void read() })
    return () => { mounted.current = false; ++sequence.current; stop?.() }
  }, [enabled, read])
  useEffect(() => {
    const retryAt = state?.refreshAvailableAt
    // Only wakes the local button. No metadata poll or network read is needed.
    let timer: number | undefined
    const wake = () => {
      const current = Date.now(); setNow(current)
      if (retryAt && retryAt > current) timer = window.setTimeout(wake, Math.min(retryAt - current, 2_147_483_647))
    }
    wake()
    return () => window.clearTimeout(timer)
  }, [state?.refreshAvailableAt])
  const run = async (action: Exclude<OpenAIWebBalanceRequest['action'], 'read'>) => {
    if (!enabled || !state || state.keyId !== keyId || pending.current) return
    if (action === 'disconnect' || action === 'sign_out') {
      const disconnect = action === 'disconnect'
      const label = text(disconnect ? '断开余额读取' : '退出网页登录')
      const ok = await confirm(action, {
        title: `${text('API 信用余额')} · ${name}`,
        body: text(disconnect ? '断开余额读取？网页登录和上次余额会保留。' : '退出此账单窗口的 OpenAI 登录？上次余额与组织关联会保留。'),
        label, tone: 'danger',
      }, latest => latest.keyId === keyId && latest.name === name && latest.enabled && !latest.busy && !pending.current
        && latest.state?.keyId === keyId && latest.state.revision === state.revision
        && latest.state.connected === state.connected && latest.state.paused === state.paused
        && latest.state.observation?.organizationId === state.observation?.organizationId)
      if (!ok) return
    }
    const request: OpenAIWebBalanceRequest = action === 'bind'
      ? { action, keyId, revision: state.revision, organizationId: state.candidate!.organizationId }
      : { action, keyId, revision: state.revision }
    pending.current = true; setBusy(true); setError('')
    const current = ++sequence.current
    try { const result = await window.workbench.openaiBillingWeb(request); if (mounted.current && current === sequence.current) setState(result) }
    catch { if (mounted.current) setError('openai_balance_unavailable') }
    finally { pending.current = false; if (mounted.current) { setBusy(false); void read() } }
  }
  const explanation = (code?: string) => {
    if (code === 'openai_balance_sign_in_required') return text('请在账单窗口完成 OpenAI 登录。')
    if (code === 'openai_balance_organization_changed') return text('网页组织与已关联组织不一致，上次余额已保留。请切回对应组织。')
    if (code === 'openai_balance_key_changed') return text('聊天密钥已变化，请重新连接并确认余额所属组织。')
    if (code === 'openai_balance_open_overview') return text('请在账单窗口打开组织的账单概览。')
    if (code === 'openai_balance_rate_limited' && state?.nextRefreshAt) return text('网页暂时限流，保留上次余额；{{time}} 后自动重试。', { time: stamp(state.nextRefreshAt) })
    if (code) return text('网页余额暂时无法读取，上次数据已保留。请检查账单窗口。')
    return ''
  }
  const observed = enabled ? state?.observation : undefined, candidate = enabled ? state?.candidate : undefined
  const stamp = (value: number) => new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(value)
  const issue = enabled ? error || state?.error : undefined
  const notice = explanation(issue)
  const previous = Boolean(observed && (notice || state?.paused))
  const showWindowLink = Boolean(notice && !candidate && observed)
  const coolingDown = Boolean(state?.refreshAvailableAt && state.refreshAvailableAt > now)
  const refreshHint = coolingDown ? text('{{time}} 后可刷新信用余额', { time: stamp(state!.refreshAvailableAt!) })
    : state?.connected ? text('刷新信用余额；后台每 15 分钟自动更新') : text('刷新信用余额')
  const renderAmount = (observation: NonNullable<OpenAIWebBalanceState['observation']>) => <>
    <div className="hbs-channel__metric"><span>{text('API 信用余额')}{previous && observation === observed && ' · ' + text('上次读数')}</span><strong>${observation.amount}</strong></div>
    {observation.expiresOn && <div className="hbs-channel__caption">{text('下笔到期：{{amount}} · {{date}}', { amount: observation.expiringAmount ? `$${observation.expiringAmount}` : '—', date: observation.expiresOn })}</div>}
    <div className="hbs-channel__caption">{[observation.organizationName, observation.organizationId, text('网页读取 {{time}}', { time: stamp(observation.observedAt) })].filter(Boolean).join(' · ')}</div>
  </>
  return <div className="hbs-channel__balance">
    {observed ? renderAmount(observed) : !candidate && <div className="hbs-channel__metric"><span>{text('API 信用余额')}</span><button type="button" className="hbs-channel__link" disabled={!enabled || busy || !state} onClick={() => { void run('open') }}>{text('连接余额')}</button></div>}
    {candidate && <div className="hbs-channel__card">{renderAmount(candidate)}<div className="hbs-channel__actions"><button type="button" className="hbs-channel__button hbs-channel__button--primary" disabled={busy || state?.reading || Boolean(state?.error)} onClick={() => { void run('bind') }}>{text('关联此组织余额')}</button><button type="button" className="hbs-channel__link" disabled={busy} onClick={() => { void run('open') }}>{text('打开账单窗口')}</button></div></div>}
    {enabled && (notice || state?.reading || state?.paused) && <div className="hbs-billing-status">
      <span role="status">{notice || text(state?.reading ? '正在读取账单页面…' : '余额读取已断开，显示上次数据。')}</span>
      {(notice || state?.reading) && <BillingDiagnostics error={issue} diagnostic={state?.diagnostic}
        observed={observed && stamp(observed.observedAt)} />}
    </div>}
    {enabled && error && !state && <button type="button" className="hbs-channel__link" onClick={() => { void read() }}>{text('重试')}</button>}
    {(observed || state?.reading || notice) && <div className="hbs-channel__actions">
      <button type="button" className="hbs-channel__icon" disabled={!enabled || busy || state?.reading || !state || coolingDown} aria-label={text('刷新信用余额')} data-hbs-tooltip={refreshHint} onClick={() => { void run('refresh') }}><RefreshCw size={15} aria-hidden="true" /></button>
      {!candidate && observed && <button type="button" className={showWindowLink ? 'hbs-channel__link' : 'hbs-channel__icon'}
        disabled={!enabled || busy || !state} aria-label={text('打开账单窗口')} data-hbs-tooltip={showWindowLink ? undefined : text('打开账单窗口')}
        onClick={() => { void run('open') }}>{showWindowLink ? text('打开账单窗口') : <ExternalLink size={15} aria-hidden="true" />}</button>}
      <button type="button" className="hbs-channel__icon" disabled={!enabled || busy || !state || state.paused} aria-label={text('断开余额读取')} data-hbs-tooltip={text('断开余额读取')} onClick={() => { void run('disconnect') }}><Unplug size={15} aria-hidden="true" /></button>
      {state?.paused && <button type="button" className="hbs-channel__link" disabled={!enabled || busy} onClick={() => { void run('sign_out') }}>{text('退出网页登录')}</button>}
    </div>}
  </div>
}
