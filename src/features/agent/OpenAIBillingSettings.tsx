// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Info } from 'lucide-react'
import { OPENAI_ADMIN_KEYS_URL, type OpenAIBillingRequest, type OpenAIBillingSettings as Settings } from '@shared/providers/openaiBilling'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { discardBillingConfirmation, removeBillingConfirmation } from './openaiBillingConfirmations'

export type BillingDraftState = { dirty: boolean; busy: boolean }

export function OpenAIBillingSettings({ keyId, name, onDraftChange, onSaved }: {
  keyId: string; name: string; onDraftChange: (state: BillingDraftState | null) => void; onSaved: () => void
}) {
  const text = usePrototypeText()
  const [saved, setSaved] = useState<Settings>()
  const [adminKey, setAdminKey] = useState(''), [projectId, setProjectId] = useState(''), [apiKeyId, setApiKeyId] = useState('')
  const [scope, setScope] = useState('organization'), [busy, setBusy] = useState(false), [error, setError] = useState(''), [reload, setReload] = useState(0)
  const mounted = useRef(false), pending = useRef(false)
  const scopedProject = scope === 'project' || scope === 'api_key' ? projectId.trim() : ''
  const scopedKey = scope === 'api_key' ? apiKeyId.trim() : ''
  const dirty = Boolean(saved && (adminKey || scopedProject !== (saved.projectId ?? '') || scopedKey !== (saved.apiKeyId ?? '')))
  // A new edit invalidates an outstanding discard even if the form was already dirty.
  // Only publish flags and object identity to the parent, never the credential itself.
  const draft = useMemo(() => ({ dirty, busy }), [dirty, busy, keyId, saved, adminKey, scope, projectId, apiKeyId])
  useLayoutEffect(() => {
    onDraftChange({ dirty: draft.dirty, busy: draft.busy && pending.current })
    return () => onDraftChange(null)
  }, [draft, onDraftChange])
  const owner = { keyId, name, saved, draft }
  const confirm = useScopedConfirmation(owner)
  const isCurrent = (latest: typeof owner) =>
    latest.keyId === keyId && latest.name === name && latest.draft === draft && latest.saved === saved && !latest.draft.busy && !pending.current
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    let current = true
    setBusy(true); setError('')
    void window.workbench.openaiBilling({ action: 'read', keyId }).then(result => {
      if (!current) return
      setSaved(result); setAdminKey(''); setProjectId(result.projectId ?? ''); setApiKeyId(result.apiKeyId ?? '')
      setScope(result.apiKeyId ? 'api_key' : result.projectId ? 'project' : 'organization')
    }).catch(() => { if (current) setError(text('无法读取账务设置，原有授权已保留。')) }).finally(() => { if (current) setBusy(false) })
    return () => { current = false }
  }, [keyId, reload, text])
  const run = async (request: OpenAIBillingRequest) => {
    if (pending.current) return
    pending.current = true; setBusy(true); setError('')
    try {
      await window.workbench.openaiBilling(request)
      if (mounted.current) { setAdminKey(''); onSaved() }
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error && /openai_billing_(settings|key)_changed/u.test(failure.message)
        ? text('密钥或账务设置已变化，请重新载入后再保存。') : text('账务设置保存失败，原有授权已保留。'))
    } finally { pending.current = false; if (mounted.current) setBusy(false) }
  }
  const reloadSettings = async () => {
    if (busy || pending.current) return
    if (dirty && !await confirm('reload', discardBillingConfirmation(text, name), isCurrent)) return
    setSaved(undefined)
    setReload(value => value + 1)
  }
  const remove = async () => {
    if (busy || pending.current || !saved?.configured || saved.keyId !== keyId) return
    if (!await confirm('remove', removeBillingConfirmation(text, name), isCurrent)) return
    await run({ action: 'remove', keyId, revision: saved.revision })
  }
  return <div className="hbs-channel__section hbs-channel__billing-settings">
    <div className="hbs-channel__section-head"><h3>{text('OpenAI 账务授权')}</h3><button type="button" className="hbs-channel__icon" aria-label={text('账务查询说明')} data-hbs-tooltip={text('Admin API key 仅用于查询官方费用，保存在本机凭据库中。费用按 UTC 月份统计，以 OpenAI 最终账单为准。')}><Info size={15} aria-hidden="true" /></button></div>
    {error && <div role="alert" className="hbs-channel__notice hbs-channel__notice--error">{error}</div>}
    {error && <button type="button" className="hbs-channel__link" disabled={busy} onClick={() => { void reloadSettings() }}>{text('重新载入')}</button>}
    {!saved && busy && <span role="status" className="hbs-channel__caption">{text('正在读取账务设置…')}</span>}
    {saved && <fieldset disabled={busy} className="hbs-channel__billing-fields">
      {saved.bindingChanged && <div role="status" className="hbs-channel__notice">{text('聊天密钥已更换，请确认账务范围并重新保存授权。')}</div>}
      <label className="hbs-channel__field"><span>Admin API key</span><input type="password" aria-label="Admin API key" autoComplete="off" spellCheck={false} value={adminKey} placeholder={text(saved.configured ? '留空保留已有账务密钥' : '输入 Admin API key')} onChange={event => setAdminKey(event.target.value)} /></label>
      <label className="hbs-channel__field"><span>{text('统计范围')}</span><ThemedSelect aria-label={text('统计范围')} value={scope} onChange={event => setScope(event.target.value)}><option value="organization">{text('整个组织')}</option><option value="project">{text('指定项目')}</option><option value="api_key">{text('指定 API key')}</option></ThemedSelect></label>
      {scope !== 'organization' && <label className="hbs-channel__field"><span>{text(scope === 'project' ? '项目 ID' : '项目 ID（可选）')}</span><input aria-label={text('项目 ID')} placeholder="proj_…" spellCheck={false} value={projectId} onChange={event => setProjectId(event.target.value)} /></label>}
      {scope === 'api_key' && <label className="hbs-channel__field"><span>API key ID</span><input aria-label="API key ID" placeholder="key_…" spellCheck={false} value={apiKeyId} onChange={event => setApiKeyId(event.target.value)} /></label>}
      <div className="hbs-channel__actions"><button type="button" className="hbs-channel__button hbs-channel__button--primary" disabled={!saved.configured && !adminKey.trim() || scope === 'project' && !scopedProject || scope === 'api_key' && !scopedKey} onClick={() => { void run({ action: 'save', keyId, revision: saved.revision, ...(adminKey.trim() ? { adminKey: adminKey.trim() } : {}), ...(scopedProject ? { projectId: scopedProject } : {}), ...(scopedKey ? { apiKeyId: scopedKey } : {}) }) }}>{text(busy ? '正在保存…' : '保存并查询')}</button>
        <button type="button" className="hbs-channel__link" onClick={() => { void window.workbench.browserWorkbenchOpenExternalLink({ url: OPENAI_ADMIN_KEYS_URL }) }}>{text('获取 Admin API key ↗')}</button>
        {saved.configured && <button type="button" className="hbs-channel__link" onClick={() => { void remove() }}>{text('移除账务授权')}</button>}
      </div>
    </fieldset>}
  </div>
}
