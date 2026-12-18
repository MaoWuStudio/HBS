// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GoogleBillingRequest, GoogleBillingState } from '@shared/providers/googleBilling'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { BillingDiagnostics } from './BillingDiagnostics'

export function GoogleBillingConnection({ onClose }: { onClose: () => void }) {
  const uiText = usePrototypeText(), { locale } = useI18n(), focus = usePrototypeModalFocus(true)
  const [state, setState] = useState<GoogleBillingState | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [readFailed, setReadFailed] = useState(false)
  const [accountId, setAccountId] = useState(''), [keyIds, setKeyIds] = useState<string[]>([])
  const mounted = useRef(true), pending = useRef(false), initializedKeys = useRef(false)
  const revision = useRef(0)
  const errorConnection = useRef<string | null>(null)
  const run = useCallback(async (request: GoogleBillingRequest) => {
    if (pending.current) return
    revision.current += 1; pending.current = true; setBusy(true); setError('')
    errorConnection.current = null
    setReadFailed(false)
    try {
      const next = await window.workbench.googleBilling(request)
      if (!mounted.current) return
      setState(next); setError(next.error ?? '')
      errorConnection.current = next.error && 'connectionId' in request ? request.connectionId : null
    } catch { if (mounted.current) setError('google_billing_unavailable') }
    finally { pending.current = false; if (mounted.current) setBusy(false) }
  }, [])
  useEffect(() => {
    mounted.current = true
    let current = true
    let readingRevision: number | undefined
    const read = async () => {
      if (pending.current || readingRevision === revision.current) return
      const requestedRevision = revision.current
      readingRevision = requestedRevision
      const isCurrent = () => current && !pending.current && requestedRevision === revision.current
      try {
        const next = await window.workbench.googleBilling({ action: 'read' })
        if (isCurrent()) {
          setState(next)
          setReadFailed(false)
          const recovered = next.connections.find(connection => connection.id === errorConnection.current)
          if (recovered?.connected && !recovered.error) { setError(next.error ?? ''); errorConnection.current = null }
        }
      }
      catch { if (isCurrent()) setReadFailed(true) }
      finally { if (readingRevision === requestedRevision) readingRevision = undefined }
    }
    void read(); const timer = window.setInterval(() => { void read() }, 2000)
    return () => { current = false; mounted.current = false; window.clearInterval(timer) }
  }, [])
  useEffect(() => {
    if (!state) return
    if (!state.accounts.some(account => account.id === accountId)) setAccountId(state.accounts[0]?.id ?? '')
    if (!initializedKeys.current && state.keys.length) { initializedKeys.current = true; setKeyIds([state.keys[0].id]) }
  }, [state, accountId])
  const account = state?.accounts.find(item => item.id === accountId)
  const connected = account?.observations.filter(observation => state?.connections.some(connection => connection.id === observation.connectionId && connection.connected)).sort((a, b) => b.observedAt - a.observedAt)[0]
  const observation = connected ?? account?.observations.slice().sort((a, b) => b.observedAt - a.observedAt)[0]
  const openConnection = (connection: GoogleBillingState['connections'][number]) => {
    const observedAccount = state?.accounts.find(item => item.id === accountId && item.observations.some(value => value.connectionId === connection.id))
      ?? state?.accounts.find(item => item.observations.some(value => value.connectionId === connection.id))
    void run({ action: connection.kind === 'extension' ? 'reconnect' : 'open_embedded', connectionId: connection.id, ...(observedAccount ? { accountId: observedAccount.id } : {}) })
  }
  const explanation = (reason: string) => {
    if (reason === 'google_billing_navigation_blocked') return uiText('登录窗口的跳转被 HBS 拦截，请查看诊断详情。')
    if (reason === 'google_billing_browser_unresponsive') return uiText('登录页面暂时没有响应，请打开窗口检查或重试。')
    if (reason === 'google_billing_page_load_failed') return uiText('登录或账单页面加载失败，请打开窗口检查或重试。')
    if (reason === 'google_billing_embedded_login_blocked') return uiText('Google 未接受内置网页登录，请在网页中选择其他验证方式或稍后重试。')
    if (reason === 'google_billing_sign_in_required') return uiText('请打开账单页面完成 Google 登录，再读取账户。')
    if (reason === 'google_billing_browser_closed') return uiText('账务窗口已关闭，请重新打开窗口。')
    if (reason === 'google_billing_reconnect_required') return uiText('旧账务连接需要在 HBS 中重新登录，上次余额与密钥关联已保留。')
    if (reason === 'google_billing_paused') return uiText('已断开账务读取，上次余额与密钥关联已保留；重新连接后可刷新。')
    if (reason === 'google_billing_account_mismatch' || reason === 'google_billing_account_unobserved') return uiText('页面账户尚未确认，请重新读取账户后再关联。')
    if (reason === 'google_billing_key_changed') return uiText('密钥配置已变化，请重新选择需要关联的密钥。')
    if (reason.startsWith('google_billing_store_')) return uiText('账务连接记录无法更新，原有记录已保留。请查看诊断详情。')
    return uiText('暂时无法读取账单，请检查页面是否加载完成及连接状态。')
  }
  const failure = error || state?.error || (readFailed ? 'google_billing_unavailable' : '')
  const duplicate = errorConnection.current && state?.connections.some(item => item.id === errorConnection.current && item.error === failure)
  const previous = !connected || Boolean(readFailed || state?.connections.some(entry => entry.id === connected.connectionId && entry.error)
    || failure && errorConnection.current === connected.connectionId)
  const disconnectHint = uiText('断开读取不会退出 Google 登录；退出当前网页登录不会清除上次余额与密钥关联。')
  const time = (value: number) => new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(value)
  return createPortal(<div className="hbs-google-billing-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <style>{`.hbs-google-billing-backdrop{position:fixed;inset:0;z-index:240;background:#0005;display:flex;align-items:center;justify-content:center;padding:24px}.hbs-google-billing-dialog{width:620px;max-width:100%;max-height:calc(100vh - 48px);overflow:auto;background:var(--surface-elevated);color:var(--text-primary);border:1px solid var(--border-subtle);border-radius:14px;padding:22px;box-shadow:var(--shadow-pop);font-size:13px}.hbs-google-billing-dialog h2{font-size:17px;margin:0}.hbs-google-billing-dialog h3{font-size:13px;font-weight:600;margin:22px 0 8px}.hbs-google-billing-dialog p{color:var(--text-tertiary);line-height:1.6;margin:8px 0 14px}.hbs-google-billing-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.hbs-google-billing-dialog button{border:1px solid var(--border-subtle);border-radius:6px;padding:5px 9px;cursor:pointer;color:var(--text-secondary);background:transparent;font:inherit}.hbs-google-billing-dialog button:hover{background:var(--hover)}.hbs-google-billing-dialog button:disabled{opacity:.45;cursor:default}.hbs-google-billing-dialog .primary{background:var(--accent);color:var(--accent-contrast);border-color:transparent}.hbs-google-billing-dialog input[type=text],.hbs-google-billing-dialog select{width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid var(--border-subtle);border-radius:6px;color:var(--text-primary);background:var(--surface-2);font:inherit}.hbs-google-billing-connection{padding:11px 0;border-bottom:1px solid var(--border-subtle)}.hbs-google-billing-connection small{color:var(--text-tertiary);font-size:11px}.hbs-google-billing-dialog label{display:block;margin:8px 0}.hbs-google-billing-error{color:color-mix(in srgb,var(--danger) 65%,var(--text-primary));margin-top:12px}html:not([data-hbs-theme="eink"]) .hbs-google-billing-dialog{--text-tertiary:var(--text-secondary)}[data-hbs-theme="paper"] .hbs-google-billing-dialog .primary:enabled{background:color-mix(in srgb,var(--accent-hover) 90%,var(--text-primary))}@media(max-width:540px){.hbs-google-billing-backdrop{padding:12px}}`}</style>
    <div ref={focus.rootRef} onKeyDownCapture={focus.onKeyDownCapture} onKeyDown={focus.onKeyDown} className="hbs-google-billing-dialog" role="dialog" aria-modal="true" aria-labelledby="google-billing-title" tabIndex={-1}>
      <div className="hbs-google-billing-actions" style={{ justifyContent: 'space-between' }}><h2 id="google-billing-title">{uiText('Google 账务连接')}</h2><button ref={focus.closeRef} onClick={onClose} aria-label={uiText('关闭')}>×</button></div>
      <div className="hbs-google-billing-actions"><button className="primary" disabled={busy} onClick={() => { void run({ action: 'create_embedded' }) }}>{uiText('在 HBS 中连接 Google 账户')}</button></div>
      <h3>{uiText('Google 账号')}</h3>
      {!state ? <p>{uiText('正在读取…')}</p> : !state.connections.length ? <p>{uiText('尚未连接账单。')}</p> : state.connections.map(connection => <div key={connection.id} className="hbs-google-billing-connection">
        <div className="hbs-google-billing-actions" style={{ justifyContent: 'space-between' }}><span>{connection.kind === 'extension' ? uiText('旧账务连接') : connection.name} <small>· {connection.kind === 'extension' ? uiText('需重新连接') : connection.paused ? uiText('已断开读取') : connection.connected ? uiText('已连接') : uiText('待读取')}</small></span><div className="hbs-google-billing-actions">
          <button disabled={busy} onClick={() => openConnection(connection)}>{uiText(connection.kind === 'extension' ? '在 HBS 中重新连接' : connection.paused ? '重新连接' : '打开窗口')}</button>
          {connection.kind === 'embedded' && !connection.paused && <button disabled={busy} onClick={() => { void run({ action: 'capture', connectionId: connection.id }) }}>{uiText('读取账户')}</button>}
          {connection.kind === 'embedded' && !connection.paused && <button disabled={busy} data-hbs-tooltip={disconnectHint} aria-description={disconnectHint}
            onClick={() => { void run({ action: 'disconnect', connectionId: connection.id }) }}>{uiText('断开读取')}</button>}
          {connection.kind === 'embedded' && <button disabled={busy} data-hbs-tooltip={disconnectHint} aria-description={disconnectHint}
            onClick={() => { void run({ action: 'sign_out', connectionId: connection.id }) }}>{uiText('退出当前网页登录')}</button>}
        </div></div>
        {connection.error && <div className="hbs-google-billing-error hbs-billing-status">
          <span role="status">{explanation(connection.error)}</span>
          <BillingDiagnostics error={connection.error} diagnostic={connection.diagnostic}
            observed={observation?.connectionId === connection.id ? time(observation.observedAt) : undefined} />
        </div>}
      </div>)}
      {Boolean(state?.accounts.length || state?.keys.some(key => key.accountId)) && <>{Boolean(state!.accounts.length) && <label>{uiText('账务账户')}<ThemedSelect aria-label={uiText('选择 Google 账务账户')} value={accountId} onChange={event => setAccountId(event.target.value)}>{state!.accounts.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}</ThemedSelect></label>}
        {observation && <div className="hbs-google-billing-connection hbs-google-billing-actions" style={{ justifyContent: 'space-between' }}><div><small>{uiText(previous ? '上次读数' : '可用余额')}</small><div style={{ fontSize: 27, fontWeight: 600, margin: '5px 0' }}>{observation.currency} {observation.amount}</div><small>{uiText('上次更新 {{time}}', { time: time(observation.observedAt) })}</small></div><button disabled={busy || !connected} onClick={() => { if (connected) void run({ action: 'capture', connectionId: connected.connectionId, accountId }) }}>{uiText('刷新账务')}</button></div>}
        <h3>{uiText('关联 API 密钥')}<FieldInfo label={uiText('账务账户')} hint={uiText('同一账务账户的余额只计一次。')} /></h3>
        {state!.keys.map(key => <div key={key.id} className="hbs-google-billing-actions" style={{ justifyContent: 'space-between' }}><label><input type="checkbox" checked={keyIds.includes(key.id)} onChange={event => setKeyIds(current => event.target.checked ? [...current, key.id] : current.filter(id => id !== key.id))} /> {key.name} <small>{key.accountId ? `· ${key.accountId}` : ''}</small></label>{key.accountId && <button disabled={busy} onClick={() => { void run({ action: 'unbind', keyId: key.id }) }}>{uiText('取消关联')}</button>}</div>)}
        {!state!.keys.length && <p>{uiText('请先在模型与渠道中配置 Gemini API Key。')}</p>}
        {connected?.projectId && <p>{uiText('速率限制项目 · {{project}}', { project: connected.projectId })}</p>}
        <button className="primary" disabled={busy || !keyIds.length || !connected} onClick={() => { if (connected) void run({ action: 'bind', keyIds, accountId, connectionId: connected.connectionId, ...(connected.projectId ? { projectId: connected.projectId } : {}) }) }}>{uiText('关联所选密钥')}</button>
      </>}
      {busy && <p role="status">{uiText('正在连接或读取账单…')}</p>}
      {failure && !duplicate && <div className="hbs-google-billing-error hbs-billing-status">
        <span role="status">{explanation(failure)}</span>
        <BillingDiagnostics error={failure} />
      </div>}
    </div>
  </div>, document.body)
}
