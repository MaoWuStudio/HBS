// SPDX-License-Identifier: MPL-2.0
import { ChevronLeft, SlidersHorizontal, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { useI18n } from '@/i18n/I18nProvider'
import { adjustableCapabilities, modelProbeItems, type ModelCapabilityOverrides, type ModelCapabilitySnapshot,
  type ModelGovernanceRequest, type ModelProbe, type ModelProbePolicy } from '@shared/providers/providerModelGovernance'
import { RUNTIME_PROMPT_IMAGE_MEDIA_TYPES } from '@shared/runtime/context/runtimePromptImage'
import '@/frontends/default/templates/ChannelManagerTemplate.css'
import './ModelCapabilityDialog.css'
import { ChannelAdvice } from './ChannelFeedback'

const labels = {
  updated: ['已更新', 'Updated'],
  'image/png': ['图片输入 · PNG', 'Image input · PNG'], 'image/jpeg': ['图片输入 · JPEG', 'Image input · JPEG'],
  'audio/wav': ['音频输入 · WAV', 'Audio input · WAV'], 'video/mp4': ['视频输入 · MP4', 'Video input · MP4'],
  image: ['图片输入', 'Image input'], audio: ['原生音频输入', 'Native audio'], video: ['原生视频输入', 'Native video'],
  tools: ['工具调用', 'Tool calls'], strictJson: ['原生严格 JSON', 'Native strict JSON'], inference: ['基础推理', 'Inference'],
  contextWindow: ['上下文窗口', 'Context window'], supported: ['允许尝试', 'Allow'], unsupported: ['关闭', 'Off'],
  unknown: ['未知', 'Unknown'], manual: ['手动测试', 'Manual test'], automatic: ['自动验证', 'Automatic test'],
  observed: ['运行观察', 'Observed'], verified: ['验证通过', 'Verified'], accepted: ['已接受', 'Accepted'],
  rejected: ['明确拒绝', 'Rejected'], inconclusive: ['未能确认', 'Inconclusive'], temporary: ['临时异常', 'Temporary issue'],
  cancelled: ['已取消', 'Cancelled'], unconfirmed: ['未得到预期结果', 'Expected result missing'],
  receipt_mismatch: ['回执未被消费', 'Receipt not consumed'], request_failed: ['请求失败', 'Request failed'],
  usage_budget: ['自动验证额度不足', 'Automatic test budget reached'], local_only: ['仅限本机', 'Local only'],
  target_changed: ['请重新核对目标', 'Review the changed target'], unavailable: ['当前不可用', 'Unavailable'],
  provider_credentials_unavailable: ['缺少可用凭据', 'No available credential'],
  provider_capability_disabled: ['已关闭或格式受限', 'Disabled or format restricted'],
  provider_protocol_support_required: ['当前协议需要适配', 'Protocol support required'],
  provider_changed_since_review: ['配置已变更，请重新打开详情', 'Configuration changed. Reopen the details.'],
  provider_test_out_of_scope: ['目标不符合本机限制', 'Outside the local scope'],
  provider_test_in_progress: ['正在验证', 'Test in progress'], format_rejected: ['格式不支持', 'Format rejected'],
  tools_rejected: ['工具声明不支持', 'Tool declarations rejected'], context_overflow: ['超出窗口', 'Context exceeded'],
  protocol: ['协议', 'Protocol'], official_reference: ['官方参考', 'Official reference'],
  user_override: ['手动设置', 'Manual'], provider_metadata: ['供应商元数据', 'Provider metadata'],
  provider_catalog: ['供应商目录', 'Provider catalog'], maintained_catalog: ['维护目录', 'Maintained catalog'],
  authentication: ['凭据失效', 'Authentication failed'], billing: ['余额不足', 'Billing issue'], rate_limit: ['请求限流', 'Rate limited'],
  request: ['请求异常', 'Request error'], transient: ['临时异常', 'Temporary issue'],
} as const

type Change = ModelGovernanceRequest extends infer Request ? Request extends { action: string }
  ? Omit<Request, 'provider' | 'model' | 'keyId' | 'revision'> : never : never

function policyDraft(policy?: ModelProbePolicy) {
  return {
    enabled: !!policy, item: policy?.item ?? 'tools', trigger: policy?.trigger ?? 'changed',
    localOnly: policy?.localOnly ?? true, limit: String(policy?.requests ?? ''),
  }
}

interface ModelTarget {
  provider: string
  model: string
  members: { id: string; name: string; enabled: boolean }[]
}

const invalid = (value: number) => !Number.isSafeInteger(value) || value <= 0

// Both entry points edit one inspected target and use the same revision-bound commands.
function useModelSettings({ provider, model, members }: ModelTarget) {
  const { locale } = useI18n()
  const english = locale === 'en-US'
  const t = (zh: string, en: string) => english ? en : zh
  const label = (id: string) => Object.hasOwn(labels, id) ? labels[id as keyof typeof labels][english ? 1 : 0] : id
  const triggerLabel = (trigger: ModelProbePolicy['trigger']) => trigger === 'added' ? t('仅新启用', 'Newly enabled only') : t('启用或相关设置变更', 'Enabled or settings changed')
  const [keyId, setKeyId] = useState('')
  const [snapshot, setSnapshot] = useState<ModelCapabilitySnapshot>()
  const [draft, setDraft] = useState<ModelCapabilityOverrides>({})
  const [windowSize, setWindowSize] = useState('')
  const [item, setItem] = useState<ModelProbe>('tools')
  const [plan, setPlan] = useState(() => policyDraft())
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const dirty = snapshot && (JSON.stringify(draft) !== JSON.stringify(snapshot.overrides) || windowSize !== String(snapshot.contextOverride ?? ''))
  const policy = snapshot?.policy
  const policyEdited = !!snapshot && (plan.enabled !== !!policy || plan.enabled && (
    String(policy?.requests ?? '') !== plan.limit || policy?.localOnly !== plan.localOnly
    || policy?.item !== plan.item || policy?.trigger !== plan.trigger))
  const confirm = useScopedConfirmation({ snapshot, draft, busy, item, windowSize, plan, provider, model, keyId })
  const ask = (action: string, title: string, body: string, choice: string) => confirm(action, {
    title, body, label: choice, tone: action === 'clear' || action === 'close' ? 'danger' : 'primary',
  }, next => next.snapshot === snapshot && next.busy === busy && next.draft === draft && next.windowSize === windowSize
    && next.item === item && next.plan === plan && next.provider === provider && next.model === model && next.keyId === keyId)
  const apply = (result: ModelCapabilitySnapshot, reset: boolean) => {
    setSnapshot(result)
    setDraft(result.overrides)
    setWindowSize(String(result.contextOverride ?? ''))
    if (reset || !policyEdited) setPlan(policyDraft(result.policy))
  }
  const dismiss = async (onClose: () => void) => {
    if (busy) return
    if (dirty || policyEdited) {
      if (!await ask('close', t('未保存的修改', 'Unsaved changes'), t('放弃本次修改？', 'Discard these changes?'), t('放弃', 'Discard'))) return
      if (snapshot) apply(snapshot, true)
    }
    onClose()
  }
  const describe = (reason: unknown) => label(Object.keys(labels).find(key => String(reason).includes(key) && key.startsWith('provider_')) ?? 'unavailable')
  useEffect(() => {
    let attached = true
    setSnapshot(undefined)
    setItem('tools')
    setError('')
    setStatus('')
    void window.workbench.governProviderModel({ provider, model, keyId: keyId || undefined, action: 'inspect' }).then(result => {
      if (attached) apply(result, true)
    }, cause => { if (attached) setError(describe(cause)) })
    return () => { attached = false }
  }, [provider, model, keyId, reload])
  const change = async (command: Change) => {
    if (!snapshot || busy && command.action !== 'stop') return
    const target = { provider, model, keyId: keyId || snapshot.account, revision: snapshot.revision }
    if (command.action === 'stop') {
      await window.workbench.governProviderModel({ ...target, action: 'stop' }).then(result => setSnapshot(result), reason => setError(describe(reason)))
      return
    }
    if (command.action === 'clear' && !await ask('clear', t('清理能力记录', 'Clear capability history'),
      t('删除当前目标的测试与运行记录，用量统计保留。', 'Delete test and observation records for this target. Usage remains.'), t('清理', 'Clear'))) return
    const targetName = [provider, model, snapshot.endpoint, members.find(member => member.id === target.keyId)?.name].filter(Boolean)
    if (command.action === 'verify' && !await ask(command.action, t('确认测试目标', 'Confirm test target'),
      [...targetName, label(command.item), t('使用合成样本，可能产生费用。', 'Synthetic samples may incur charges.')].join(' · '),
      t('确认', 'Confirm'))) return
    if (command.action === 'schedule' && command.policy && !await ask(command.action, t('确认自动验证', 'Confirm automatic tests'),
      [...targetName, label(command.policy.item), triggerLabel(command.policy.trigger),
        command.policy.localOnly ? label('local_only') : t('允许外部请求', 'External requests allowed'),
        t('可能计费，已用 / 累计上限 ', 'Charges may apply. Used / limit ') + snapshot.spent + ' / ' + command.policy.requests].join(' · '),
      t('确认启用', 'Enable'))) return
    setBusy(command.action)
    setError('')
    setStatus('')
    try {
      const next = await window.workbench.governProviderModel({ ...target, ...command })
      apply(next, command.action === 'schedule')
      const result = next.evidence.find(entry => entry.item === item && entry.source === 'manual')
      setStatus(command.action === 'verify' ? result?.status ?? 'inconclusive' : 'updated')
    } catch (reason) { setError(describe(reason)) }
    finally { setBusy(undefined) }
  }
  useEffect(() => {
    if (!snapshot?.testing || busy || dirty) return
    let attached = true
    const refresh = setTimeout(() => {
      void window.workbench.governProviderModel({ provider, model, keyId: keyId || snapshot.account, action: 'inspect' })
        .then(result => { if (attached) setSnapshot(result) }, cause => { if (attached) setError(describe(cause)) })
    }, 700)
    return () => { attached = false; clearTimeout(refresh) }
  }, [snapshot, busy, dirty, provider, model, keyId])
  const active = !!busy || !!snapshot?.testing
  const refresh = () => snapshot ? void change({ action: 'inspect' }) : setReload(count => count + 1)
  const selectCredential = (next: string) => {
    if (next === keyId || active || dirty || policyEdited) return
    setSnapshot(undefined)
    setKeyId(next)
  }
  return { provider, model, members, locale, t, label, triggerLabel, keyId, selectCredential, snapshot, draft, setDraft,
    windowSize, setWindowSize, item, setItem, plan, setPlan, busy, error, status, dirty, policyEdited, active, dismiss, change, refresh }
}

type Editor = ReturnType<typeof useModelSettings>

function ModelCredential({ editor }: { editor: Editor }) {
  const { members, t, keyId, snapshot, active, dirty, policyEdited, selectCredential, error } = editor
  return <>
    {members.length > 0 && <label className="hbs-channel__field">{t('凭据', 'Credential')}
      <ThemedSelect aria-label={t('凭据', 'Credential')} value={keyId || snapshot?.account || ''} disabled={active || !!dirty || policyEdited} onChange={event => selectCredential(event.target.value)}>
        <option value="">{t('当前选择', 'Current selection')}</option>
        {members.map(entry => <option key={entry.id} value={entry.id} disabled={!entry.enabled}>{entry.name}</option>)}
      </ThemedSelect></label>}
    {!snapshot && !error && <p role="status">{t('正在读取…', 'Loading…')}</p>}
  </>
}

function ModelProbePlan({ editor, focusRef }: { editor: Editor; focusRef?: RefObject<HTMLButtonElement | null> }) {
  const { snapshot, plan, setPlan, label, t, triggerLabel, busy, active, policyEdited, dirty, change } = editor
  if (!snapshot) return null
  const policy = snapshot.policy
  const requiresLocal = plan.localOnly && !snapshot.local
  const reserve = plan.item === 'tools' ? 2 : 1
  const planInvalid = invalid(Number(plan.limit))
  return <section className="hbs-model-plan">
    <div className="hbs-model-plan__head">
      <strong>{label('automatic')}</strong>
      {policy && <span>{t('已用', 'Used')} {snapshot.spent} / {policy.requests}</span>}
      <button type="button" role="switch" className="hbs-channel__switch" aria-label={label('automatic')} ref={focusRef}
        aria-checked={plan.enabled} disabled={!!busy} onClick={() => setPlan({ ...plan, enabled: !plan.enabled })} />
    </div>
    {plan.enabled && <>
      <div className="hbs-model-plan__fields">
        <label>{t('验证项目', 'Test item')}
          <ThemedSelect aria-label={t('自动验证项目', 'Automatic test item')} disabled={active} value={plan.item}
            onChange={event => setPlan({ ...plan, item: event.target.value as ModelProbe })}>
            {modelProbeItems.map(id => <option key={id} value={id}>{label(id)}</option>)}
          </ThemedSelect>
        </label>
        <label>{t('触发条件', 'Trigger')}
          <ThemedSelect aria-label={t('触发条件', 'Trigger')} disabled={active} value={plan.trigger}
            onChange={event => setPlan({ ...plan, trigger: event.target.value as ModelProbePolicy['trigger'] })}>
            <option value="changed">{triggerLabel('changed')}</option>
            <option value="added">{triggerLabel('added')}</option>
          </ThemedSelect>
        </label>
        <label>{t('累计请求上限', 'Request limit')}
          <input type="number" min={1} step={1} aria-label={t('累计请求上限', 'Request limit')} value={plan.limit}
            disabled={active} onChange={event => setPlan({ ...plan, limit: event.target.value })} />
        </label>
        <label>{label('local_only')}
          <button className="hbs-channel__switch" type="button" role="switch" aria-label={label('local_only')}
            aria-checked={plan.localOnly} disabled={active} onClick={() => setPlan({ ...plan, localOnly: !plan.localOnly })} />
        </label>
      </div>
      {!policyEdited && snapshot.blocked && <div role="status" className="hbs-model-charge">{label(snapshot.blocked)}</div>}
    </>}
    {policyEdited && <div className="hbs-model-plan__actions">
      <span className="hbs-model-charge" role="status">
        {!plan.enabled ? t('计划仍在生效。关闭后将移除计划和累计计数。', 'Still active. Disabling removes this plan and its usage counter.')
          : requiresLocal ? t('当前目标使用外部服务，需关闭「仅限本机」。', 'External target. Turn off Local only to enable.')
          : planInvalid ? t('累计请求上限应为正整数。', 'Enter a positive whole number.')
          : Number(plan.limit) - snapshot.spent < reserve ? label('usage_budget')
          : t('保存渠道变更时按条件验证，可能计费。', 'Matching saved channel changes may trigger billable tests.')}
        {plan.enabled && !requiresLocal && !planInvalid && reserve === 2 && t(' 工具调用需预留 2 次请求。', ' Tool tests require two requests in reserve.')}
        {dirty && t(' 请先保存能力设置。', ' Save capability changes first.')}
      </span>
      <button type="button" className="hbs-channel__link" disabled={!!busy} onClick={() => setPlan(policyDraft(policy))}>{t('取消', 'Cancel')}</button>
      <button type="button" className="hbs-channel__button hbs-channel__button--primary"
        disabled={!!busy || !!dirty || plan.enabled && (active || planInvalid || requiresLocal)}
        onClick={() => void change({ action: 'schedule', policy: plan.enabled
          ? { item: plan.item, trigger: plan.trigger, requests: Number(plan.limit), localOnly: plan.localOnly } : null })}>
        {!plan.enabled ? t('关闭自动验证', 'Disable automatic tests') : policy ? t('保存变更', 'Save changes') : t('保存并启用', 'Save and enable')}
      </button>
    </div>}
  </section>
}

function ModelSettingsStatus({ editor }: { editor: Editor }) {
  const { busy, status, policyEdited, dirty, error, snapshot, t, label, refresh } = editor
  if (!(busy || status && !policyEdited || dirty || error || snapshot?.testing)) return null
  return <footer className="hbs-channel__footer">
    <span role={error ? 'alert' : 'status'}>{error || (busy || snapshot?.testing ? t('处理中…', 'Working…') : dirty ? t('未保存的修改', 'Unsaved changes') : label(status))}</span>
    <button type="button" className="hbs-channel__link" disabled={!!busy || !!dirty} onClick={refresh}>{t('刷新', 'Refresh')}</button>
  </footer>
}

export function ModelCapabilityDialog(props: ModelTarget & { onClose(): void }) {
  const editor = useModelSettings(props)
  return <ModelCapabilityView editor={editor} onClose={props.onClose} />
}

function ModelCapabilityView({ editor, onClose }: { editor: Editor; onClose(): void }) {
  const { locale, t, label, model, provider, busy, snapshot, draft, setDraft, windowSize, setWindowSize, active, change, item, setItem, dirty, dismiss } = editor
  const modal = usePrototypeModalFocus(true)
  useEffect(() => {
    const root = modal.rootRef.current
    if (root && document.activeElement === document.body) root.focus({ preventScroll: true })
  }, [busy, snapshot])
  const full = draft.mediaTypes ?? RUNTIME_PROMPT_IMAGE_MEDIA_TYPES
  return <>
    <div className="hbs-channel-backdrop hbs-model-overlay" onClick={() => void dismiss(onClose)} />
    <div className="hbs-channel hbs-model-detail" role="dialog" aria-modal="true" aria-label={t('模型能力', 'Model capabilities')}
      tabIndex={-1} ref={modal.rootRef} onKeyDown={modal.onKeyDown} onKeyDownCapture={modal.onKeyDownCapture}>
      <header className="hbs-channel__header">
        <div className="hbs-channel__heading"><strong data-hbs-tooltip={model}>{model}</strong><span>{[provider, snapshot?.protocol, snapshot?.endpoint,
          snapshot && (snapshot.local ? t('本机', 'Local') : t('外部', 'External'))].filter(Boolean).join(' · ')}</span></div>
        <button type="button" ref={modal.closeRef} className="hbs-channel__icon" aria-label={t('关闭模型能力', 'Close model capabilities')}
          disabled={!!busy} onClick={() => void dismiss(onClose)}><X size={14} /></button>
      </header>
      <div className="hbs-channel__body">
        <ModelCredential editor={editor} />
        {snapshot && <>
          <div className="hbs-model-grid">
            <strong>{t('能力', 'Capability')}</strong><strong>{t('自动判断', 'Detected')}</strong>
            <strong>{t('手动设置', 'Override')}</strong><strong>{t('已生效', 'Effective')}</strong>
            {adjustableCapabilities.map(key => <div className="hbs-model-row" key={key}>
              <span>{label(key)}</span><span>{snapshot.automatic[key] === 'unknown' ? '—' : label(snapshot.automatic[key])}
                {snapshot.sources[key] !== 'unknown' && <small>{label(snapshot.sources[key])}</small>}</span>
              <ThemedSelect aria-label={label(key)} disabled={active} value={draft[key] ?? ''} onChange={event => {
                const next = { ...draft }
                if (event.target.value === 'supported' || event.target.value === 'unsupported') next[key] = event.target.value
                else delete next[key]
                setDraft(next)
              }}>
                <option value="">{t('自动', 'Auto')}</option>
                <option value="supported">{label('supported')}</option>
                <option value="unsupported">{label('unsupported')}</option>
                {draft[key] === 'unknown' && <option value="unknown">{label('unknown')}</option>}
              </ThemedSelect>
              <span>{snapshot.effective[key] === 'unsupported' && snapshot.overrides[key] === 'supported'
                ? t('需适配', 'Adapter needed') : key === 'strictJson' && snapshot.effective[key] !== 'supported'
                  ? t('提示与校验', 'Prompt + validation') : snapshot.effective[key] === 'unknown'
                    && snapshot.evidence.some(row => row.item === key && row.status === 'verified' && !row.expired)
                    ? t('已实测', 'Verified') : snapshot.effective[key] === 'unknown' ? '—' : label(snapshot.effective[key])}</span>
            </div>)}
          </div>
          <div className="hbs-model-line">
            <span>{t('图片原始格式', 'Original formats')}</span>
            {RUNTIME_PROMPT_IMAGE_MEDIA_TYPES.map(type => <label key={type}><input type="checkbox" disabled={active || draft.image === 'unsupported'}
              checked={full.includes(type)} onChange={event => {
                const mediaTypes = RUNTIME_PROMPT_IMAGE_MEDIA_TYPES.filter(value => value === type ? event.target.checked : full.includes(value))
                setDraft({ ...draft, mediaTypes: mediaTypes.length === RUNTIME_PROMPT_IMAGE_MEDIA_TYPES.length ? undefined : mediaTypes })
              }} />{type.slice(6).toUpperCase()}</label>)}
          </div>
          <div className="hbs-model-line">
            <label>{t('含图请求上限（字节）', 'Image request limit (bytes)')}
              <input type="number" min={1} disabled={active} placeholder={t('自动', 'Auto')} value={draft.imageRequestMaxBytes ?? ''}
                onChange={event => setDraft({ ...draft, imageRequestMaxBytes: event.target.value ? event.target.valueAsNumber : undefined })} /></label>
            <label>{label('contextWindow')}<input type="number" min={1} disabled={active} value={windowSize}
              placeholder={t('自动', 'Auto')} onChange={event => setWindowSize(event.target.value)} /></label>
          </div>
          <div className="hbs-channel__caption">{t('有效窗口', 'Effective window')} · {snapshot.contextWindow?.toLocaleString() ?? '—'}
            {snapshot.contextSource !== 'unknown' && ' · ' + label(snapshot.contextSource)}</div>
          <div className="hbs-model-line">
            <button type="button" className="hbs-channel__button" disabled={active} onClick={() => { setDraft({}); setWindowSize('') }}>{t('全部恢复自动', 'Reset to auto')}</button>
            <button type="button" className="hbs-channel__button hbs-channel__button--primary" disabled={active || !dirty || !!windowSize && invalid(Number(windowSize)) || draft.imageRequestMaxBytes !== undefined && invalid(draft.imageRequestMaxBytes)}
              onClick={() => void change({ action: 'save', overrides: draft,
                contextWindow: windowSize === String(snapshot.contextOverride ?? '') ? undefined : windowSize ? Number(windowSize) : null })}>{t('保存能力设置', 'Save capabilities')}</button>
          </div>
          <section>
            <strong>{t('实测与运行记录', 'Tests and observations')}</strong>
            <div className="hbs-model-line">
              <ThemedSelect aria-label={t('测试项目', 'Test item')} disabled={active} value={item} onChange={event => setItem(event.target.value as ModelProbe)}>
                {modelProbeItems.map(id => <option key={id} value={id}>{label(id)}</option>)}
              </ThemedSelect>
              <button type="button" className="hbs-channel__button" disabled={active || !!dirty} onClick={() => void change({ action: 'verify', item })}>{t('单项实测', 'Run test')}</button>
              <span className="hbs-model-charge">{t('可能计费', 'Charges may apply')}</span>
              {(busy === 'verify' || snapshot.testing) && <button type="button" className="hbs-channel__button" onClick={() => void change({ action: 'stop' })}>{t('停止', 'Stop')}</button>}
              <span>{label('observed')}</span><button type="button" role="switch" className="hbs-channel__switch" aria-label={label('observed')}
                disabled={active || !!dirty} aria-checked={snapshot.observing} onClick={() => void change({ action: 'observe', enabled: !snapshot.observing })} />
              <button type="button" className="hbs-channel__link" disabled={active || !!dirty || !snapshot.evidence.length} onClick={() => void change({ action: 'clear' })}>{t('清理记录', 'Clear history')}</button>
            </div>
            {!snapshot.evidence.length && <div className="hbs-channel__caption">{t('暂无记录', 'No observations yet')}</div>}
            {snapshot.evidence.map(row => <div key={row.source + row.item}>
              <p className="hbs-channel__caption">{[
                label(row.source), label(row.item.replace(':input', t(' 输入', ' input'))), label(row.status), row.reason && label(row.reason),
                row.expired && t('已过期', 'Expired'), new Date(row.observedAt).toLocaleString(locale),
              ].filter(Boolean).join(' · ')}</p>
              {!row.expired && row.reason && <ChannelAdvice message={row.reason} />}
            </div>)}
          </section>
          <ModelProbePlan editor={editor} />
        </>}
      </div>
      <ModelSettingsStatus editor={editor} />
    </div>
  </>
}

export function UsageModelVerification(props: ModelTarget & {
  channelName: string
  closeRef: RefObject<HTMLButtonElement | null>
  onBack(): void
}) {
  const editor = useModelSettings(props)
  const { snapshot, t, dismiss, busy, policyEdited } = editor
  const [expanded, setExpanded] = useState(false)
  const switchRef = useRef<HTMLButtonElement>(null)
  const settingsRef = useRef<HTMLButtonElement>(null)
  const ready = !!snapshot
  const { closeRef } = props
  const fullLabel = t('模型能力与实测', 'Model capabilities and tests')

  useLayoutEffect(() => {
    if (!expanded) (settingsRef.current?.disabled ? closeRef.current : settingsRef.current)?.focus({ preventScroll: true })
  }, [expanded, closeRef])
  useLayoutEffect(() => {
    // Only hand off the initial Back focus if the user has not moved to the credential picker.
    if (!expanded && !busy && (document.activeElement === document.body || ready && document.activeElement === closeRef.current)) {
      (switchRef.current ?? closeRef.current)?.focus({ preventScroll: true })
    }
  }, [expanded, busy, ready, policyEdited, closeRef])

  return <>
    <div className="hbs-usage-bar" inert={expanded}>
      <button type="button" className="hbs-usage-btn" aria-label={t('返回用量提醒与预算', 'Back to usage alerts and budgets')}
        ref={closeRef} disabled={!!busy} onClick={() => void dismiss(props.onBack)}><ChevronLeft size={16} /></button>
      <strong>{t('验证与限额', 'Tests and limits')}</strong>
      {snapshot && <span>{snapshot.local ? t('本机', 'Local') : t('外部服务', 'External service')}</span>}
    </div>
    <div className="hbs-usage-content hbs-usage-editor hbs-usage-verification" inert={expanded}>
      <div className="hbs-usage-bar">
        <strong>{props.channelName} · {props.model}</strong>
        <button type="button" className="hbs-usage-btn" ref={settingsRef} aria-label={fullLabel} data-hbs-tooltip={fullLabel}
          disabled={!!busy || policyEdited || !snapshot} onClick={() => setExpanded(true)}><SlidersHorizontal size={16} /></button>
      </div>
      <ModelCredential editor={editor} />
      <ModelProbePlan editor={editor} focusRef={switchRef} />
      <ModelSettingsStatus editor={editor} />
    </div>
    {expanded && <ModelCapabilityView editor={editor} onClose={() => setExpanded(false)} />}
  </>
}
