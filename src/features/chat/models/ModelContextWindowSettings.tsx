// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, RefreshCw, X } from 'lucide-react'
import { useHbsFrontendClient, type HbsContextPolicySnapshot } from '@hongbaoshu/frontend-api/experimental'
import { GROK_5_BETA, isOfficialXaiEndpoint } from '@shared/providers/capabilities/xai'
import { contextWindowPresets, type ContextWindowOverride, type ModelContextWindowOptions } from '@shared/providers/contextWindowOverrides'
import type { ModelOption } from '@/store'
import { refreshAvailableModels } from '@/app/workbenchBridge'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { contextWindowCount, modelContextKey, modelWindowLimit } from './modelContextWindowPresentation'
import './ModelContextWindowSettings.css'

interface ContextPageProps {
  model: ModelOption
  options: ModelContextWindowOptions | null
  sessionId: string | null
  generating: boolean
  maxHeight: number
  onBack: () => void
  children?: ReactNode
}

function WindowBudget({ model, sessionId, revision }: Pick<ContextPageProps, 'model' | 'sessionId'> & { revision: number }) {
  const text = usePrototypeText()
  const capability = useHbsFrontendClient().capabilities.contextPolicyV1
  const [policy, setPolicy] = useState<HbsContextPolicySnapshot | null>()
  useEffect(() => {
    if (!capability) return
    let sequence = 0
    const read = async () => {
      const request = ++sequence
      try {
        const result = await capability.read({ target: sessionId ? { kind: 'session', sessionId } : { kind: 'draft' }, modelId: model.id })
        if (request === sequence) setPolicy(result.ok ? result.value : null)
      } catch { if (request === sequence) setPolicy(null) }
    }
    void read()
    const unsubscribe = capability.subscribe(event => { if (!sessionId || event.sessionId === sessionId) void read() })
    const unwatch = window.workbench.onAgentConfigurationChanged?.(() => { setPolicy(undefined); void read() })
    return () => { ++sequence; unsubscribe(); unwatch?.() }
  }, [capability, model, sessionId, revision])

  const budget = policy?.effectiveInputBudgetTokens
  const capacity = policy?.modelCapacityTokens
  const sessionBudget = policy?.inputBudgetTokens != null && budget != null && (capacity == null || budget < capacity)
  const disabled = policy?.automaticCompaction === false && budget != null
  return <>
    <dl className="hbs-model-context-metrics" aria-live="polite">
      <div><dt>{text('下轮输入上限')}{sessionBudget && ` · ${text('会话预算')}`}</dt><dd><TokenCount tokens={budget} /></dd></div>
      {sessionBudget && <div><dt>{text('模型可用')}</dt><dd><TokenCount tokens={capacity} /></dd></div>}
      <div><dt>{text('自动压缩')}</dt><dd>{disabled ? text('已关闭') : <TokenCount tokens={policy?.autoCompactTriggerTokens} />}</dd></div>
    </dl>
    {policy === null && <p role="alert">{text('上下文设置暂不可用，请重试。')}</p>}
  </>
}

function TokenCount({ tokens }: { tokens: number | null | undefined }) {
  const { languageTag } = useI18n()
  if (tokens == null) return <>—</>
  const exact = `${tokens.toLocaleString(languageTag)} Token`
  return <span tabIndex={0} data-hbs-tooltip={exact} aria-description={exact}>{contextWindowCount(tokens)}</span>
}

function WindowLimit({ options, busy, save }: {
  options: ModelContextWindowOptions
  busy: boolean
  save: (selection: ContextWindowOverride | null) => Promise<boolean>
}) {
  const text = usePrototypeText()
  const { languageTag } = useI18n()
  const { maximumTokens, selection } = options
  const limit = modelWindowLimit(options)
  const selected = typeof selection === 'number' ? selection : selection?.mode === 'custom' ? selection.tokens : undefined
  const presets = contextWindowPresets(maximumTokens)
  const [draft, setDraft] = useState<string | null>(null)
  const [invalid, setInvalid] = useState('')
  const selectedChoice = useRef<HTMLButtonElement>(null)
  const custom = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const editing = draft !== null
  const fixed = typeof selection === 'object' && selection.mode === 'custom'
  const activePreset = fixed && presets.includes(selection.tokens)
  useEffect(() => { if (editing) input.current?.select() }, [editing])
  const discard = () => {
    const previous = selectedChoice.current ?? custom.current
    setDraft(null); setInvalid('')
    previous?.focus()
  }
  const apply = async () => {
    if (busy) return
    const tokens = Number(draft)
    if (!Number.isSafeInteger(tokens) || tokens <= 0) {
      setInvalid(text('请输入正整数窗口大小。'))
    } else if (maximumTokens !== undefined && tokens > maximumTokens) {
      setInvalid(text('窗口大小不能超过 {{maximum}} Token。', { maximum: maximumTokens.toLocaleString(languageTag) }))
    } else if (await save({ mode: 'custom', tokens })) {
      if (input.current?.form?.contains(document.activeElement)) custom.current?.focus()
      setDraft(null); setInvalid('')
      return
    }
    if (input.current?.form?.contains(document.activeElement)) input.current.focus()
  }
  const choice = (label: string, tokens: number | undefined, selectionValue: ContextWindowOverride | null, active: boolean, hint?: string) => {
    const description = [hint, tokens !== undefined ? `${tokens.toLocaleString(languageTag)} Token` : null].filter(Boolean).join(' · ')
    return <button key={label} ref={active ? selectedChoice : undefined} type="button" aria-pressed={!editing && active} aria-disabled={busy}
      aria-description={description} data-hbs-tooltip={description} onClick={() => {
        if (busy) return
        setInvalid(''); setDraft(null)
        if (!active) void save(selectionValue)
      }}>
      {label}
      {hint && tokens !== undefined && tokens !== limit && <small>{contextWindowCount(tokens)}</small>}
    </button>
  }
  return <>
    <div className="hbs-model-context-label"><strong>{text('窗口上限')}</strong><span>{text('此渠道的当前模型')}</span>
      <strong><TokenCount tokens={limit} /></strong>
    </div>
    <div role="group" aria-label={text('窗口上限')} className="hbs-model-context-choices">
      {choice(text('默认'), options.longContextThresholdTokens ?? options.defaultTokens ?? options.defaultEffectiveTokens,
        null, selection === undefined, options.longContextThresholdTokens ? text('按标准计价范围设置') : text('跟随模型默认值'))}
      {maximumTokens !== undefined && choice(text('最大'), maximumTokens, { mode: 'maximum' },
        typeof selection === 'object' && selection.mode === 'maximum', text('跟随模型最大值'))}
      {presets.map(tokens => choice(contextWindowCount(tokens), tokens, { mode: 'custom', tokens }, activePreset && selected === tokens))}
      <button ref={custom} type="button" aria-pressed={editing || selected !== undefined && !activePreset} aria-disabled={busy}
        onClick={() => {
          if (busy) return
          if (editing) { input.current?.focus(); return }
          setDraft(String(selected ?? limit ?? ''))
        }}>{text('自定义')}</button>
    </div>
    {editing && <form noValidate onSubmit={event => { event.preventDefault(); void apply() }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (event.key === 'Escape') {
          event.preventDefault(); event.stopPropagation()
          if (!busy) discard()
        } else if (event.key === 'Enter' && event.target === input.current) {
          event.preventDefault(); void apply()
        }
      }}>
      <input ref={input} autoFocus aria-label={text('自定义窗口 Token 数')} aria-invalid={Boolean(invalid)} type="number"
        required min="1" max={maximumTokens} step="1" value={draft} readOnly={busy}
        onChange={event => { setDraft(event.target.value); setInvalid('') }} />
      <span>Token</span>
      <button type="submit" aria-disabled={busy}>{text('应用')}</button>
      <button type="button" aria-label={text('取消输入')} disabled={busy} onClick={discard}>
        <X size={15} aria-hidden="true" />
      </button>
    </form>}
    {invalid && <p role="alert">{invalid}</p>}
    {maximumTokens === undefined && typeof selection === 'object' && selection.mode === 'maximum' &&
      <p>{text('已选择最大，模型暂未报告上限。')}</p>}
    {fixed && maximumTokens !== undefined && selection.tokens > maximumTokens && <p>{text('实际容量按模型报告的最大窗口计算。')}</p>}
    {typeof selection === 'number' && <p>{text('已保留原有的自定义可用容量。')}</p>}
  </>
}

function ContextPage({ model, options, sessionId, generating, maxHeight, onBack, children }: ContextPageProps) {
  const text = usePrototypeText()
  const [busy, setBusy] = useState<'refresh' | 'save' | null>(null)
  const [error, setError] = useState('')
  const [refreshed, setRefreshed] = useState(false)
  const [revision, setRevision] = useState(0)
  const alive = useRef(true)
  const pending = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const save = async (selection: ContextWindowOverride | null) => {
    if (pending.current || !model.providerId || !model.endpointFingerprint) return false
    pending.current = true; setBusy('save'); setError('')
    let committed = false
    try {
      const version = model.contextWindowIdentity?.modelVersion ?? model.modelVersion
      await window.workbench.updateConfig({ provider: model.providerId, contextWindowOverride: {
        endpointFingerprint: model.endpointFingerprint, model: model.modelId, ...(version ? { modelVersion: version } : {}), value: selection,
      } })
      committed = true
      await refreshAvailableModels(false)
      if (alive.current) setRevision(current => current + 1)
    } catch (failure) {
      if (alive.current) setError(committed ? '设置已保存，请刷新模型信息以更新显示。' : failure instanceof Error && failure.message.includes('context_window_endpoint_changed')
        ? '渠道地址已变化，请重新打开上下文设置。' : '上下文设置未保存，请重试。')
    } finally { pending.current = false; if (alive.current) setBusy(null) }
    return committed
  }
  const refresh = async () => {
    if (pending.current || !model.providerId) return
    pending.current = true; setBusy('refresh'); setError(''); setRefreshed(false)
    try {
      const catalog = await window.workbench.readProviderModelCatalog({ provider: model.providerId, force: true })
      if (!alive.current) return
      await refreshAvailableModels(false)
      if (!alive.current) return
      setRevision(current => current + 1)
      if (catalog.status === 'error' || catalog.reason) setError('模型信息暂时刷新失败。')
      else setRefreshed(true)
    } catch { if (alive.current) setError('模型信息暂时刷新失败。') }
    finally { pending.current = false; if (alive.current) setBusy(null) }
  }

  return <div className="hbs-model-context-page" style={{ maxHeight }}>
    <header>
      <button type="button" autoFocus onClick={onBack} aria-label={text('返回')}>
        <ChevronLeft size={16} aria-hidden="true" />
      </button>
      <strong>{text('上下文')}</strong>
      <span data-hbs-tooltip={model.name}>{model.name}</span>
      {model.providerId && <button type="button" className="hbs-model-context-refresh" aria-disabled={Boolean(busy)}
        aria-label={text('刷新模型信息')} data-hbs-tooltip={text('刷新模型信息')} aria-busy={busy === 'refresh'} onClick={() => { void refresh() }}>
        <RefreshCw size={15} aria-hidden="true" />
      </button>}
    </header>
    <div className="hbs-model-context-body">
      {options && <section className="hbs-model-context" aria-label={text('上下文设置')} aria-busy={Boolean(busy)}>
        <WindowLimit options={options} busy={Boolean(busy)} save={save} />
        <WindowBudget model={model} sessionId={sessionId} revision={revision} />
        {model.modelId === GROK_5_BETA.id && (model.providerId === 'xai' || model.providerId === 'xai_api')
          && model.sourceKind === 'api' && model.endpointFingerprint && isOfficialXaiEndpoint(undefined, model.endpointFingerprint)
          && <p>{text('Beta 期间，输入、缓存输入和输出每百万 Token 的价格分别为 {{standard}} 美元。单次输入达到 256K 时，整次请求分别按 {{long}} 美元计费。', {
            standard: '1 / 0.10 / 3', long: '2 / 0.20 / 6',
          })}</p>}
        {options.longContextThresholdTokens && <p>{text('单次输入超过 {{limit}} 后，整次请求按长上下文费率计费。', {
          limit: contextWindowCount(options.longContextThresholdTokens),
        })}</p>}
        {generating && <p>{text('已保存的设置从下一轮生效，当前回答继续使用原预算。')}</p>}
        {error && <p role="alert">{text(error)}</p>}
      </section>}
      {children}
      {!options && error && <p role="alert">{text(error)}</p>}
      <span className="hbs-sr-only" role="status">{refreshed && text('已刷新模型信息')}</span>
    </div>
  </div>
}

export function ModelContextWindowSettings(props: ContextPageProps) {
  const { model, sessionId } = props
  return <ContextPage key={`${sessionId}:${modelContextKey(model)}`} {...props} />
}
