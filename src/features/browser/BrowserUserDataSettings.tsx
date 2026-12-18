// SPDX-License-Identifier: MPL-2.0
import { SearchField } from '@/components/ui/SearchField'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { enhanceDateField } from '@/components/ui/portable/calendar'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, Eye, EyeOff, Plus, X } from 'lucide-react'
import { useLocation } from 'react-router-dom'
import type { HbsBrowserAddress, HbsBrowserUserData, HbsWebsiteLoginPolicy } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserUserDataRequest } from '@shared/browser/browserUserData'
import { readBrowserPageTarget } from '@shared/browser/browserPresentation'
import { useBrowserServiceText as usePrototypeText } from './useBrowserServiceText'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { browserUserServiceError, isBrowserOsAuthCanceled } from '@shared/browser/browserUserServiceErrors'
import { BrowserImportDialog } from './BrowserImportDialog'
import './browserSettings.css'

type Kind = 'account' | 'card' | 'address'
type Draft = Record<string, string | boolean>
const ADDRESS_FIELDS = ['alias', 'name', 'company', 'email', 'phone', 'country', 'region', 'city', 'district', 'line1', 'line2', 'postal'] as const
const LABELS: Record<string, string> = { alias: '别名', origin: '网站地址', site: '网站名称', username: '账号', password: '密码', name: '姓名', company: '公司', email: '邮箱', phone: '电话', country: '国家/地区', region: '省/州', city: '城市', district: '区县', line1: '地址行 1', line2: '地址行 2', postal: '邮编', holder: '持卡人', number: '卡号', expiry: '有效期', cvv: '安全码' }
const IDENTIFIER_FIELDS = new Set(['origin', 'username', 'email', 'phone', 'number', 'expiry', 'cvv', 'postal'])

const blank = (kind: Kind): Draft => kind === 'account' ? { origin: '', site: '', alias: '', username: '', password: '' } : kind === 'card' ? { name: '', holder: '', number: '', expiry: '', cvv: '', saveCvv: false, billingAddressId: '' } : Object.fromEntries(ADDRESS_FIELDS.map(key => [key, key === 'country' ? '中国大陆' : '']))

const bindExpiry = (input: HTMLInputElement | null) => input ? enhanceDateField(input) : undefined

function localDateTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}T${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function normalizeOriginField(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : trimmed
  } catch {
    return trimmed
  }
}

export function BrowserUserDataSettings({ offerId, onOfferClosed }: { offerId?: string; onOfferClosed?: () => void } = {}) {
  const text = usePrototypeText(), location = useLocation()
  const textRef = useRef(text)
  textRef.current = text
  const [data, setData] = useState<HbsBrowserUserData | null>(null), [tab, setTab] = useState<Kind | 'policy'>('account'), [query, setQuery] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [requireAuth, setRequireAuth] = useState<boolean>()
  const [helloMissing, setHelloMissing] = useState(false)
  const [editor, setEditor] = useState<{ kind: Kind; draft: Draft } | null>(null), [eye, setEye] = useState(false)
  const [returnCard, setReturnCard] = useState<Draft | null>(null), [fallbackTarget, setFallbackTarget] = useState<ReturnType<typeof readBrowserPageTarget>>()
  const [remove, setRemove] = useState<{ kind: Kind; id: string; label: string } | null>(null)
  const [policy, setPolicy] = useState<{ id: string | null; mode: HbsWebsiteLoginPolicy['mode']; origins: string; expiresAt: string; inherit: boolean; actors: ('main-agent' | 'agent-task')[]; workspaceIds: string; sessionIds: string } | null>(null)

  useNativeSurfaceOverlay(Boolean(editor || remove || policy || offerId))

  let target: ReturnType<typeof readBrowserPageTarget> | undefined
  try { const raw = new URLSearchParams(location.search).get('page'); if (raw) target = readBrowserPageTarget(JSON.parse(raw)) } catch { /* Invalid navigation context never becomes page authority. */ }
  target ??= fallbackTarget

  const refresh = useCallback(async () => {
    const value = await window.workbench.browserUserDataRequest({ method: 'list' })
    if ('accounts' in value) setData(value)
  }, [])

  useEffect(() => {
    let active = true
    void window.workbench.browserWorkbenchGetPreferences?.().then(async prefs => {
      if (!active) return
      setRequireAuth(prefs.requireOsAuthForAutofill)
      const status = await window.workbench.browserUserDataRequest({ method: 'osAuthStatus' })
      if (active && 'osAuthConfigured' in status) setHelloMissing(status.windows && !status.osAuthConfigured)
    }).catch(err => { if (active) setError(textRef.current(browserUserServiceError(err))) })
    void refresh().catch(err => { if (active) setError(textRef.current(browserUserServiceError(err))) })
    void window.workbench.browserWorkbenchGetState?.().then(value => { if (active && value.activeTabId) setFallbackTarget({ engine: 'embedded', tabId: value.activeTabId }) }).catch(() => {})
    return () => { active = false }
  }, [refresh])

  useEffect(() => {
    if (!offerId) return
    let active = true
    setEditor(null); setError(''); setEye(false)
    void window.workbench.browserAccountWorkflowRequest({ method: 'readOffer', id: offerId })
      .then(value => {
        if (active && 'kind' in value) {
          setEditor({ kind: value.kind, draft: Object.fromEntries(Object.entries(value.input).filter(([, v]) => typeof v === 'string' || typeof v === 'boolean')) })
        }
      })
      .catch(err => { if (active) setError(textRef.current(browserUserServiceError(err))) })
    return () => { active = false }
  }, [offerId])

  const run = async (operation: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await operation(); await refresh() }
    catch (err) { if (!isBrowserOsAuthCanceled(err)) setError(text(browserUserServiceError(err))) }
    finally { setBusy(false) }
  }

  const edit = (kind: Kind, id?: string) => {
    setEye(false)
    if (!id) { setEditor({ kind, draft: blank(kind) }); return }
    void run(async () => {
      const value = await window.workbench.browserUserDataRequest({ method: 'read', kind, id })
      setEditor({ kind, draft: Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v === 'string' || typeof v === 'boolean')) })
    })
  }

  const save = () => run(async () => {
    if (!editor) return
    const row = editor.draft, id = typeof row.id === 'string' ? row.id : undefined
    const field = (key: string) => typeof row[key] === 'string' ? row[key] as string : ''
    let request: BrowserUserDataRequest
    if (editor.kind === 'account') {
      request = {
        method: 'saveAccount',
        input: {
          id,
          origin: normalizeOriginField(field('origin')),
          site: field('site'),
          alias: field('alias'),
          username: field('username'),
          ...(field('password') ? { password: field('password') } : {}),
        },
      }
    } else if (editor.kind === 'card') {
      request = {
        method: 'saveCard',
        input: {
          id,
          name: field('name'),
          holder: field('holder'),
          expiry: field('expiry'),
          billingAddressId: field('billingAddressId'),
          saveCvv: row.saveCvv === true,
          ...(field('number') ? { number: field('number') } : {}),
          cvv: field('cvv'),
        },
      }
    } else {
      request = {
        method: 'saveAddress',
        input: { id, ...Object.fromEntries(ADDRESS_FIELDS.map(key => [key, field(key)])) } as Omit<HbsBrowserAddress, 'id' | 'updatedAt'> & { id?: string },
      }
    }
    const result = await window.workbench.browserUserDataRequest(request)
    if (editor.kind === 'address' && returnCard && 'accounts' in result) {
      setEditor({ kind: 'card', draft: { ...returnCard, billingAddressId: result.savedId ?? returnCard.billingAddressId } })
      setReturnCard(null)
    } else {
      setEditor(null)
      if (offerId) onOfferClosed?.()
    }
  })

  const recognize = () => run(async () => {
    if (!target || !editor) return
    const value = await window.workbench.browserUserDataRequest({ method: 'recognize', target, kind: editor.kind })
    const fields = Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v === 'string'))
    setEditor(current => current ? { ...current, draft: { ...current.draft, ...fields } } : current)
  })

  const change = (key: string, value: string | boolean) => setEditor(current => current ? { ...current, draft: { ...current.draft, [key]: value } } : current)
  const closeEditor = () => { if (returnCard) { setEditor({ kind: 'card', draft: returnCard }); setReturnCard(null) } else { setEditor(null); if (offerId) onOfferClosed?.() } }

  const openPolicy = (id: string | null) => {
    const account = data?.accounts.find(row => row.id === id)
    const current = account?.policy ?? data?.defaultLoginPolicy ?? { mode: 'ask' as const, origins: [] }
    setPolicy({
      id,
      mode: current.mode,
      origins: current.origins.join('\n'),
      expiresAt: current.expiresAt ?? '',
      inherit: Boolean(id && !account?.policy),
      actors: current.actors ?? [],
      workspaceIds: current.workspaceIds?.join('\n') ?? '',
      sessionIds: current.sessionIds?.join('\n') ?? '',
    })
  }

  const savePolicy = () => run(async () => {
    if (!policy) return
    const value = {
      mode: policy.mode,
      actors: policy.actors,
      workspaceIds: policy.workspaceIds.split(/\r?\n/u).map(row => row.trim()).filter(Boolean),
      sessionIds: policy.sessionIds.split(/\r?\n/u).map(row => row.trim()).filter(Boolean),
      origins: policy.origins.split(/\r?\n/u).map(row => normalizeOriginField(row)).filter(Boolean),
      ...(policy.expiresAt ? { expiresAt: policy.expiresAt } : {}),
    }
    await window.workbench.browserUserDataRequest(policy.id ? { method: 'setAccountPolicy', id: policy.id, policy: policy.inherit ? null : value } : { method: 'setDefaultPolicy', policy: value })
    setPolicy(null)
  })

  const matches = (value: string) => value.toLocaleLowerCase().includes(query.toLocaleLowerCase())
  const buttons = (kind: Kind, id: string, label: string) => (
    <div className="hbs-browser-library-actions">
      <button type="button" className="hbs-browser-outline-btn" disabled={busy} onClick={() => edit(kind, id)}>{text('编辑')}</button>
      <details className="hbs-browser-settings-more">
        <summary aria-label={text('更多操作')}>···</summary>
        <div>
          {kind === 'account' && <button type="button" onClick={() => openPolicy(id)}>{text('登录规则')}</button>}
          <button type="button" disabled={busy} onClick={() => setRemove({ kind, id, label })}>{text('删除')}</button>
        </div>
      </details>
    </div>
  )

  return (
    <section className="hbs-browser-settings-shell" data-offer-mode={offerId || undefined}>
      {importOpen && <BrowserImportDialog onClose={() => setImportOpen(false)} onImported={() => void refresh().catch(err => setError(text(browserUserServiceError(err))))} />}
      <header className="hbs-browser-settings-topbar">
        <h2>{text('账号与自动填充')}</h2>
      </header>

      <div className="hbs-browser-settings">
        <nav className="hbs-browser-segmented-nav" aria-label={text('保存的资料类型')}>
          {([
            ['account', '账号'],
            ['card', '银行卡'],
            ['address', '地址与联系信息'],
            ['policy', 'AI 登录规则'],
          ] as const).map(([kind, label]) => (
            <button key={kind} type="button" aria-pressed={tab === kind} onClick={() => { setTab(kind); setQuery('') }}>
              {text(label)}
            </button>
          ))}
        </nav>

        {tab !== 'address' && requireAuth !== undefined && (
          <div className="hbs-browser-settings-list">
            <div className="hbs-browser-settings-row">
              <div>
                <strong>{text('填充或查看密码前验证身份')}</strong>
                {helloMissing && <small>{text('当前系统未启用 Windows Hello，已使用本机加密存储直接保护')}</small>}
              </div>
              <button type="button" role="switch" className="hbs-browser-switch" aria-label={text('填充或查看密码前验证身份')} aria-checked={requireAuth} disabled={busy}
                onClick={() => void run(async () => setRequireAuth((await window.workbench.browserWorkbenchSetPreferences({ requireOsAuthForAutofill: !requireAuth })).requireOsAuthForAutofill))} />
            </div>
          </div>
        )}
        {tab !== 'policy' && (
          <div role="search" className="hbs-browser-settings-bar">
            <SearchField
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="none"
              aria-label={text('搜索保存的资料')}
              placeholder={text('搜索网站、别名或资料')}
              value={query}
              onValueChange={setQuery}
            />
            {tab === 'account' && <button type="button" className="hbs-browser-outline-btn" disabled={busy} onClick={() => setImportOpen(true)}><Download size={14} />{text('从浏览器导入')}</button>}
            <button type="button" className="is-primary" disabled={busy} onClick={() => edit(tab)}>
              <Plus size={13} aria-hidden="true" />
              {text(tab === 'account' ? '添加账号' : tab === 'card' ? '添加银行卡' : '添加地址')}
            </button>
          </div>
        )}

        <div className="hbs-browser-settings-list">
          {tab === 'account' && data?.accounts.filter(row => matches(`${row.site} ${row.origin} ${row.alias} ${row.username}`)).map(row => (
            <div className="hbs-browser-settings-row" key={row.id}>
              <div>
                <strong>{row.site} · {row.alias}</strong>
                <small>{row.origin} · {row.username}</small>
                {row.policy && <small>{text('单独规则')}</small>}
              </div>
              {buttons('account', row.id, row.alias)}
            </div>
          ))}
          {tab === 'card' && data?.cards.filter(row => matches(`${row.name} ${row.last4} ${row.holder}`)).map(row => (
            <div className="hbs-browser-settings-row" key={row.id}>
              <div>
                <strong>{row.name} ···· {row.last4}</strong>
                <small>{[row.holder, row.expiry].filter(Boolean).join(' · ')}</small>
                {row.billingAddressId && <small>{text('账单地址')}：{data.addresses.find(address => address.id === row.billingAddressId)?.alias ?? text('地址资料已删除')}</small>}
              </div>
              {buttons('card', row.id, row.name)}
            </div>
          ))}
          {tab === 'address' && data?.addresses.filter(row => matches(`${row.alias} ${row.name} ${row.line1} ${row.email} ${row.phone}`)).map(row => (
            <div className="hbs-browser-settings-row" key={row.id}>
              <div>
                <strong>{[row.alias, row.name].filter((item, index, arr) => Boolean(item) && arr.indexOf(item) === index).join(' · ')}</strong>
                {Boolean(row.country || row.region || row.city || row.line1 || row.line2) && (
                  <small>{[row.country, row.region, row.city, row.line1, row.line2].filter(Boolean).join(' · ')}</small>
                )}
                {(row.phone || row.email) && <small>{[row.phone, row.email].filter(Boolean).join(' · ')}</small>}
              </div>
              {buttons('address', row.id, row.alias)}
            </div>
          ))}
          {tab === 'policy' && (
            <div className="hbs-browser-settings-row">
              <div>
                <strong>{text('默认 AI 登录规则')}</strong>
                <small>{text(({ 'user-only': '仅本人使用', ask: '每次询问', auto: '按规则自动使用' })[data?.defaultLoginPolicy.mode ?? 'ask'])}</small>
              </div>
              <button type="button" className="hbs-browser-outline-btn" onClick={() => openPolicy(null)}>{text('编辑')}</button>
            </div>
          )}
          {data && tab !== 'policy' && !(tab === 'account' ? data.accounts : tab === 'card' ? data.cards : data.addresses).length && (
            <p className="hbs-browser-settings-empty">{text('尚未保存资料')}</p>
          )}
        </div>

        {Boolean(data?.unavailable?.length) && <p role="status">{text('部分资料或登录规则无法读取，原数据已保留。')}</p>}
        {error && !editor && !offerId && <p role="alert" className="hbs-browser-settings-error">{error}</p>}
      </div>

      {offerId && !editor && (
        <div className="hbs-browser-settings-backdrop">
          <section className="hbs-browser-settings-dialog" role="dialog" aria-label={text('保存网站资料')}>
            <header><h3>{text('保存网站资料')}</h3></header>
            <p role={error ? 'alert' : undefined}>{error || text('正在读取本次提交的资料…')}</p>
            <footer><span /><button type="button" onClick={onOfferClosed}>{text('关闭')}</button></footer>
          </section>
        </div>
      )}

      {editor && (
        <div className="hbs-browser-settings-backdrop" onKeyDown={event => { if (event.key === 'Escape' && !busy) closeEditor() }}>
          <form
            className="hbs-browser-settings-dialog"
            aria-label={text(editor.kind === 'account' ? '编辑网站账号' : editor.kind === 'card' ? '编辑银行卡' : '编辑地址与联系信息')}
            onSubmit={event => { event.preventDefault(); void save() }}
          >
            <header>
              <h3>
                {text(offerId
                  ? editor.kind === 'account'
                    ? editor.draft.id ? '更新网站账号' : '保存网站账号'
                    : editor.kind === 'card'
                      ? editor.draft.id ? '更新银行卡' : '保存银行卡'
                      : editor.draft.id ? '更新地址' : '保存地址'
                  : editor.kind === 'account' ? '网站账号' : editor.kind === 'card' ? '银行卡' : '地址与联系信息')}
              </h3>
              <button type="button" className="hbs-browser-icon-btn" aria-label={text('关闭')} disabled={busy} onClick={closeEditor}><X size={14} /></button>
            </header>
            <div className="hbs-browser-settings-fields">
              {(editor.kind === 'account' ? ['site', 'alias', 'origin', 'username', 'password'] : editor.kind === 'card' ? ['name', 'number', 'holder', 'expiry', 'cvv'] : ADDRESS_FIELDS).map(key => {
                const maskedSecret = ['password', 'number'].includes(key)
                const isNumericCode = key === 'cvv' || key === 'number' || key === 'postal'
                const isIdentifier = IDENTIFIER_FIELDS.has(key)
                const fieldLabel = text(editor.kind === 'card' && key === 'name' ? '卡片别名' : LABELS[key])
                const inputType = maskedSecret && !eye
                  ? 'password'
                  : key === 'phone'
                    ? 'tel'
                    : key === 'email'
                      ? 'email'
                      : 'text'
                return (
                  <label key={key}>
                    {fieldLabel}
                    <div className="hbs-browser-secret-field">
                      <input
                        aria-label={fieldLabel}
                        value={String(editor.draft[key] ?? '')}
                        type={inputType}
                        inputMode={isNumericCode ? 'numeric' : key === 'phone' ? 'tel' : undefined}
                        placeholder={editor.kind === 'account' && key === 'password' ? text('验证码登录可留空') : undefined}
                        autoComplete="off"
                        spellCheck={isIdentifier ? false : undefined}
                        autoCorrect={isIdentifier ? 'off' : undefined}
                        autoCapitalize={isIdentifier ? 'none' : undefined}
                        disabled={busy}
                        onChange={event => change(key, event.target.value)}
                      />
                      {maskedSecret && (
                        <button
                          type="button"
                          aria-pressed={eye}
                          aria-label={text(eye ? '隐藏' : '显示')}
                          onClick={() => { if (eye || !editor.draft.id) setEye(!eye); else void run(async () => { await window.workbench.browserUserDataRequest({ method: 'verifyIdentity' }); setEye(true) }) }}
                        >
                          {eye ? <EyeOff size={13} /> : <Eye size={13} />}
                        </button>
                      )}
                    </div>
                  </label>
                )
              })}
              {editor.kind === 'card' && (
                <>
                  <label className="hbs-browser-settings-check">
                    <input type="checkbox" checked={editor.draft.saveCvv === true} onChange={event => change('saveCvv', event.target.checked)} />
                    {text('保存安全码')}
                  </label>
                  <label>
                    {text('账单地址')}
                    <ThemedSelect aria-label={text('账单地址')} value={String(editor.draft.billingAddressId ?? '')} onChange={event => change('billingAddressId', event.target.value)}>
                      <option value="">{text('不关联地址')}</option>
                      {data?.addresses.map(row => <option value={row.id} key={row.id}>{row.alias} · {row.name}</option>)}
                    </ThemedSelect>
                  </label>
                  <button type="button" className="hbs-browser-outline-btn" onClick={() => { setReturnCard(editor.draft); setEditor({ kind: 'address', draft: blank('address') }) }}>
                    {text('添加账单地址')}
                  </button>
                </>
              )}
            </div>
            {error && <p role="alert" className="hbs-browser-settings-error">{error}</p>}
            <footer>
              {target && !offerId && <button type="button" className="hbs-browser-outline-btn" disabled={busy} onClick={() => { void recognize() }}>{text('从当前页面识别')}</button>}
              <span />
              <button type="button" disabled={busy} onClick={closeEditor}>{text('取消')}</button>
              <button type="submit" className="is-primary" disabled={busy}>{text(busy ? '正在保存…' : '保存')}</button>
            </footer>
          </form>
        </div>
      )}

      {remove && (
        <div className="hbs-browser-settings-backdrop">
          <section className="hbs-browser-settings-dialog" role="dialog" aria-label={text('删除保存的资料')}>
            <header><h3>{text('删除保存的资料')}</h3></header>
            <p>{remove.label}</p>
            <p>{text('只移除 HBS 保存的资料，网站登录和绑卡保持不变。')}</p>
            <footer>
              <span />
              <button type="button" disabled={busy} onClick={() => setRemove(null)}>{text('取消')}</button>
              <button type="button" disabled={busy} onClick={() => { void run(async () => { await window.workbench.browserUserDataRequest({ method: 'remove', kind: remove.kind, id: remove.id }); setRemove(null) }) }}>{text('删除')}</button>
            </footer>
          </section>
        </div>
      )}

      {policy && (
        <div className="hbs-browser-settings-backdrop">
          <section className="hbs-browser-settings-dialog" role="dialog" aria-label={text('AI 登录规则')}>
            <header><h3>{text('AI 登录规则')}</h3></header>
            <div className="hbs-browser-settings-fields">
              {policy.id && <label className="hbs-browser-settings-check"><input type="checkbox" checked={policy.inherit} onChange={event => setPolicy({ ...policy, inherit: event.target.checked })} />{text('继承默认规则')}</label>}
              <label>{text('使用方式')}<ThemedSelect disabled={policy.inherit} value={policy.mode} onChange={event => setPolicy({ ...policy, mode: event.target.value as HbsWebsiteLoginPolicy['mode'] })}><option value="user-only">{text('仅本人使用')}</option><option value="ask">{text('每次询问')}</option><option value="auto">{text('按规则自动使用')}</option></ThemedSelect></label>
              <label>{text('使用主体')}<ThemedSelect disabled={policy.inherit} value={policy.actors.length === 1 ? policy.actors[0] : ''} onChange={event => setPolicy({ ...policy, actors: event.target.value ? [event.target.value as 'main-agent' | 'agent-task'] : [] })}><option value="">{text('主智能体与子任务')}</option><option value="main-agent">{text('主智能体')}</option><option value="agent-task">{text('子任务')}</option></ThemedSelect></label>
              <label>{text('允许工作区 ID，每行一个')}<textarea disabled={policy.inherit} value={policy.workspaceIds} onChange={event => setPolicy({ ...policy, workspaceIds: event.target.value })} /></label>
              <label>{text('允许会话 ID，每行一个')}<textarea disabled={policy.inherit} value={policy.sessionIds} onChange={event => setPolicy({ ...policy, sessionIds: event.target.value })} /></label>
              <label>{text('允许来源，每行一个')}<textarea disabled={policy.inherit} value={policy.origins} onChange={event => setPolicy({ ...policy, origins: event.target.value })} /></label>
              <label>{text('授权到期时间，可留空')}<input ref={bindExpiry} disabled={policy.inherit} type="datetime-local" value={policy.expiresAt ? localDateTime(policy.expiresAt) : ''} onChange={event => setPolicy({ ...policy, expiresAt: event.target.value ? new Date(event.target.value).toISOString() : '' })} /></label>
              <p style={{ gridColumn: '1 / -1' }}>{text('来源留空只用于账号所属网站；工作区、会话和到期时间留空表示不限制对应范围。')}</p>
            </div>
            {error && <p role="alert">{error}</p>}
            <footer>
              <span />
              <button type="button" disabled={busy} onClick={() => setPolicy(null)}>{text('取消')}</button>
              <button type="button" className="is-primary" disabled={busy} onClick={() => { void savePolicy() }}>{text('保存')}</button>
            </footer>
          </section>
        </div>
      )}
    </section>
  )
}
