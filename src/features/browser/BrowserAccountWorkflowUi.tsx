// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CreditCard, Eye, EyeOff, KeyRound, MapPin, X } from 'lucide-react'
import { useBrowserServiceText as usePrototypeText } from './useBrowserServiceText'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useBrowserAccountUi } from './BrowserAccountWorkflowContext'
import { showBrowserPage } from './browserPresentationState'
import { browserUserServiceError } from '@shared/browser/browserUserServiceErrors'
import type { BrowserAccountWorkflowResponse, BrowserAccountWorkflowState, BrowserSaveOffer } from '@shared/browser/browserAccountWorkflow'
import type { BrowserUserDataRequest } from '@shared/browser/browserUserData'
import { useWorkbenchStore } from '@/store'
import './browserSettings.css'

const BrowserUserDataSettings = lazy(() => import('./BrowserUserDataSettings').then(module => ({ default: module.BrowserUserDataSettings })))
const ADDRESS_FIELDS = ['alias', 'name', 'company', 'email', 'phone', 'country', 'region', 'city', 'district', 'line1', 'line2', 'postal'] as const

type OfferPayload = Exclude<BrowserAccountWorkflowResponse, BrowserAccountWorkflowState>

function BrowserSaveOfferBubble({ offer, onDismiss }: { offer: BrowserSaveOffer; onDismiss: () => void }) {
  const text = usePrototypeText()
  const textRef = useRef(text)
  textRef.current = text
  const bubbleRef = useRef<HTMLElement | null>(null)
  const [loaded, setLoaded] = useState<OfferPayload | null>(null)
  const [draft, setDraft] = useState<Record<string, string | boolean>>({})
  const [showSecret, setShowSecret] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pos, setPos] = useState<{ top: number; right: number }>({ top: 52, right: 16 })

  useNativeSurfaceOverlay(true, () => [bubbleRef.current])

  useLayoutEffect(() => {
    const locate = () => {
      const surface = document.querySelector<HTMLElement>('[data-browser-surface], iframe[title*="浏览器"], iframe[title*="Browser"]')
      if (surface) {
        const rect = surface.getBoundingClientRect()
        if (rect.width > 120 && rect.height > 80) {
          setPos({
            top: Math.max(44, Math.round(rect.top + 40)),
            right: Math.max(12, Math.round(window.innerWidth - rect.right + 12)),
          })
          return
        }
      }
      setPos({ top: 52, right: 16 })
    }
    locate()
    window.addEventListener('resize', locate)
    return () => window.removeEventListener('resize', locate)
  }, [offer.id])

  useEffect(() => {
    let active = true
    setLoaded(null)
    setError('')
    setShowSecret(false)
    void window.workbench.browserAccountWorkflowRequest({ method: 'readOffer', id: offer.id })
      .then(value => {
        if (!active || !('kind' in value)) return
        setLoaded(value)
        setDraft(Object.fromEntries(Object.entries(value.input).filter(([, v]) => typeof v === 'string' || typeof v === 'boolean')))
      })
      .catch(err => {
        if (active) setError(textRef.current(browserUserServiceError(err)))
      })
    return () => { active = false }
  }, [offer.id])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onDismiss()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [busy, onDismiss])

  const field = (key: string) => typeof draft[key] === 'string' ? draft[key] as string : ''
  const setField = (key: string, value: string | boolean) => setDraft(current => ({ ...current, [key]: value }))

  const save = async () => {
    if (!loaded || busy) return
    setBusy(true)
    setError('')
    try {
      const id = typeof draft.id === 'string' ? draft.id : undefined
      let request: BrowserUserDataRequest
      if (loaded.kind === 'account') {
        request = {
          method: 'saveAccount',
          input: {
            id,
            origin: field('origin') || offer.origin,
            site: field('site'),
            alias: field('alias') || field('username'),
            username: field('username'),
            ...(field('password') ? { password: field('password') } : {}),
          },
        }
      } else if (loaded.kind === 'card') {
        request = {
          method: 'saveCard',
          input: {
            id,
            name: field('name'),
            holder: field('holder'),
            expiry: field('expiry'),
            billingAddressId: field('billingAddressId'),
            saveCvv: draft.saveCvv === true,
            ...(field('number') ? { number: field('number') } : {}),
            cvv: field('cvv'),
          },
        }
      } else {
        request = {
          method: 'saveAddress',
          input: {
            id,
            ...(Object.fromEntries(ADDRESS_FIELDS.map(key => [key, field(key)])) as Record<typeof ADDRESS_FIELDS[number], string>),
          },
        }
      }
      await window.workbench.browserUserDataRequest(request)
      useWorkbenchStore.getState().addToast({
        type: 'success',
        message: text(loaded.kind === 'account' ? '已保存网站账号' : loaded.kind === 'card' ? '已保存银行卡' : '已保存地址资料'),
      })
      onDismiss()
    } catch (err) {
      setError(text(browserUserServiceError(err)))
    } finally {
      setBusy(false)
    }
  }

  const title = offer.kind === 'account'
    ? (offer.update ? '更新网站账号' : '保存网站账号')
    : offer.kind === 'card'
      ? (offer.update ? '更新银行卡' : '保存银行卡')
      : (offer.update ? '更新地址' : '保存地址')

  let hostname = offer.site || offer.origin
  try { hostname = new URL(offer.origin).hostname } catch { /* Keep raw origin fallback. */ }

  return (
    <section
      ref={bubbleRef}
      role="dialog"
      aria-modal="false"
      aria-label={text(title)}
      className="hbs-browser-save-bubble"
      style={{ top: pos.top, right: pos.right }}
    >
      <header className="hbs-browser-save-bubble-head">
        <span className="hbs-browser-save-bubble-icon" aria-hidden="true">
          {offer.kind === 'account' ? <KeyRound size={14} /> : offer.kind === 'card' ? <CreditCard size={14} /> : <MapPin size={14} />}
        </span>
        <div className="hbs-browser-save-bubble-titles">
          <strong>{text(title)}</strong>
          <small>{hostname}</small>
        </div>
        <button type="button" className="hbs-browser-icon-btn" aria-label={text('关闭')} disabled={busy} onClick={onDismiss}>
          <X size={14} />
        </button>
      </header>

      {!loaded && !error && <p className="hbs-browser-save-bubble-note">{text('正在读取本次提交的资料…')}</p>}

      {loaded?.kind === 'account' && (
        <div className="hbs-browser-save-bubble-body">
          <div className="hbs-browser-save-summary">
            <div className="hbs-browser-save-summary-row">
              <span>{text('账号')}</span>
              <strong>{field('username')}</strong>
            </div>
            <div className="hbs-browser-save-summary-row">
              <span>{text('密码')}</span>
              <div className="hbs-browser-save-secret">
                <code>{showSecret ? field('password') : '••••••••'}</code>
                <button
                  type="button"
                  className="hbs-browser-icon-btn"
                  aria-pressed={showSecret}
                  aria-label={text(showSecret ? '隐藏' : '显示')}
                  onClick={() => setShowSecret(v => !v)}
                >
                  {showSecret ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
              </div>
            </div>
          </div>
          <details className="hbs-browser-save-details">
            <summary>{text('编辑详情')}</summary>
            <div className="hbs-browser-save-detail-fields">
              <label>{text('别名')}<input value={field('alias')} disabled={busy} onChange={e => setField('alias', e.target.value)} /></label>
              <label>{text('账号')}<input value={field('username')} spellCheck={false} autoCorrect="off" autoCapitalize="none" disabled={busy} onChange={e => setField('username', e.target.value)} /></label>
            </div>
          </details>
        </div>
      )}

      {loaded?.kind === 'card' && (
        <div className="hbs-browser-save-bubble-body">
          <div className="hbs-browser-save-summary">
            <div className="hbs-browser-save-summary-row">
              <span>{text('卡号')}</span>
              <strong>···· {field('number').replace(/\s/gu, '').slice(-4)}</strong>
            </div>
            <div className="hbs-browser-save-summary-row">
              <span>{text('有效期')}</span>
              <strong>{field('expiry')}</strong>
            </div>
          </div>
          {field('cvv') && (
            <label className="hbs-browser-settings-check">
              <input type="checkbox" checked={draft.saveCvv === true} disabled={busy} onChange={e => setField('saveCvv', e.target.checked)} />
              {text('保存安全码')}
            </label>
          )}
          <details className="hbs-browser-save-details">
            <summary>{text('编辑详情')}</summary>
            <div className="hbs-browser-save-detail-fields">
              <label>{text('卡片别名')}<input value={field('name')} placeholder={`···· ${field('number').replace(/\s/gu, '').slice(-4)}`} disabled={busy} onChange={e => setField('name', e.target.value)} /></label>
              <label>{text('持卡人')}<input value={field('holder')} disabled={busy} onChange={e => setField('holder', e.target.value)} /></label>
            </div>
          </details>
        </div>
      )}

      {loaded?.kind === 'address' && (
        <div className="hbs-browser-save-bubble-body">
          <div className="hbs-browser-save-summary">
            <div className="hbs-browser-save-summary-row">
              <span>{text('姓名')}</span>
              <strong>{[field('name'), field('phone')].filter(Boolean).join(' · ')}</strong>
            </div>
            <div className="hbs-browser-save-summary-row">
              <span>{text('地址行 1')}</span>
              <strong>{[field('city'), field('district'), field('line1')].filter(Boolean).join(' ')}</strong>
            </div>
          </div>
          <details className="hbs-browser-save-details">
            <summary>{text('编辑详情')}</summary>
            <div className="hbs-browser-save-detail-fields">
              <label>{text('别名')}<input value={field('alias')} disabled={busy} onChange={e => setField('alias', e.target.value)} /></label>
              <label>{text('地址行 1')}<input value={field('line1')} disabled={busy} onChange={e => setField('line1', e.target.value)} /></label>
            </div>
          </details>
        </div>
      )}

      {error && <p role="alert" className="hbs-browser-save-bubble-error">{error}</p>}

      <footer className="hbs-browser-save-bubble-foot">
        <button type="button" disabled={busy} onClick={onDismiss}>{text(loaded ? '暂不' : '关闭')}</button>
        {loaded && (
          <button type="button" className="is-primary" disabled={busy} onClick={() => { void save() }}>
            {text(busy ? '正在保存…' : '保存')}
          </button>
        )}
      </footer>
    </section>
  )
}

export function BrowserAccountWorkflowOverlay({ sessionId }: { sessionId: string | null }) {
  const accounts = useBrowserAccountUi(), text = usePrototypeText()
  const login = accounts?.state.logins.find(row => row.caller.rootSessionId === sessionId && row.phase === 'approval')
  const offer = accounts?.state.offers.find(row => row.sessionId === sessionId || !row.sessionId)
  const [accountId, setAccountId] = useState(''), [submit, setSubmit] = useState(true)
  useEffect(() => { setAccountId(login?.accountId ?? ''); setSubmit(true) }, [login?.id])
  useNativeSurfaceOverlay(Boolean(login))
  if (!accounts) return null
  if (login) {
    return (
      <section className="hbs-browser-settings">
        <div className="hbs-browser-settings-backdrop">
          <section role="dialog" aria-modal="true" aria-label={text('使用保存的账号登录')} className="hbs-browser-settings-dialog">
            <header><h3>{text('使用保存的账号登录')}</h3></header>
            <p>{login.caller.label}</p>
            <p>{login.origin}</p>
            <p>{login.purpose}</p>
            <div className="hbs-browser-settings-fields">
              <label>{text('选择账号')}<ThemedSelect value={accountId} disabled={accounts.busy} onChange={event => setAccountId(event.target.value)}>{login.accounts.map(row => <option value={row.id} key={row.id}>{row.alias}</option>)}</ThemedSelect></label>
              <label className="hbs-browser-settings-check"><input type="checkbox" checked={submit} disabled={accounts.busy} onChange={event => setSubmit(event.target.checked)} />{text('填入后提交登录表单')}</label>
            </div>
            {accounts.error && <p role="alert">{text(browserUserServiceError(accounts.error))}</p>}
            <footer>
              <span />
              <button type="button" disabled={accounts.busy} onClick={() => { void accounts.run({ method: 'cancel', id: login.id }) }}>{text('拒绝')}</button>
              <button type="button" className="is-primary" disabled={accounts.busy || !accountId} onClick={() => { void accounts.run({ method: 'approve', id: login.id, accountId, submit }) }}>{text('确认使用')}</button>
            </footer>
          </section>
        </div>
      </section>
    )
  }
  if (offer) {
    return <BrowserSaveOfferBubble offer={offer} onDismiss={() => { void accounts.run({ method: 'dismissOffer', id: offer.id }) }} />
  }
  return null
}

/** Avoid unused lazy import warning if referenced by tests; keep export parity. */
export { BrowserUserDataSettings }

/** In the original conversation's composer area, so viewing the private page stays interactive. */
export function BrowserLoginNotice({ sessionId, visible }: { sessionId: string | null; visible: boolean }) {
  const accounts = useBrowserAccountUi(), text = usePrototypeText(), [viewError, setViewError] = useState('')
  const login = accounts?.state.logins.find(row => row.caller.rootSessionId === sessionId && row.phase !== 'approval')
  if (!accounts || !login || !visible) return null
  return (
    <section className="hbs-browser-login-notice" aria-label={text('私有网站登录')}>
      <div>
        <strong>{text(login.phase === 'opening' ? '正在打开私有登录页面' : '等待你完成网站登录或验证')}</strong>
        <small>{login.origin} · {login.accounts.find(row => row.id === login.accountId)?.alias}</small>
      </div>
      <div className="hbs-browser-login-actions">
        {login.target && <button type="button" disabled={accounts.busy} onClick={() => { void showBrowserPage(login.target!).catch(error => setViewError(String(error))) }}>{text('查看登录页面')}</button>}
        {login.target && <button type="button" disabled={accounts.busy} onClick={() => { void accounts.run({ method: 'finish', id: login.id }) }}>{text('登录已完成，交回 AI')}</button>}
        <button type="button" disabled={accounts.busy} onClick={() => { void accounts.run({ method: 'cancel', id: login.id }) }}>{text('取消请求')}</button>
      </div>
      {(login.error || accounts.error || viewError) && <p role="alert">{text(browserUserServiceError(viewError || accounts.error || login.error))}</p>}
    </section>
  )
}
