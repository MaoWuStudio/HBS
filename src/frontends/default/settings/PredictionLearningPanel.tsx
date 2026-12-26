// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import type { useInstructionPredictionState } from '@/features/chat/composer/useInstructionPredictionState'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import { predictionSettingsForScope } from '@shared/agents/predictionPolicy'
import type { InstructionPredictionSummarizeRequest } from '@shared/agents/instructionPrediction'
import type { PredictionLearningKind, PredictionLearningReview, PredictionLearningRequest, PredictionLearningDeletion } from '@shared/agents/predictionLearning'
import { useSettingsDraft } from './settingsSectionDrafts'
import { usePredictionTargets } from './usePredictionTargets'
import { PredictionRecordsDialog } from './PredictionRecordsDialog'
import './PredictionLearningPanel.css'

type Prediction = ReturnType<typeof useInstructionPredictionState>
type Binding = InstructionPredictionSummarizeRequest & { kind: PredictionLearningKind }
const actions = {
  profile: ['清空画像', '将清空画像并停止用旧记录纠偏和提炼。旧记录仍保留在本机。'],
  records: ['删除学习记录', '将删除本机学习记录和提炼进度，保留已有画像。'],
  all: ['清空两者', '将同时删除本机学习记录、提炼进度和画像。'],
} as const
const failure = (value: unknown) => value instanceof Error ? value.message : String(value)

export function predictionLearningPanel(prediction: Prediction) {
  return typeof window.workbench?.reviewPredictionLearning === 'function'
    ? <LearningPanel prediction={prediction} />
    : <GlobalProfile prediction={prediction} />
}

function LearningPanel({ prediction }: { prediction: Prediction }) {
  const uiText = usePrototypeText()
  const { settings } = prediction.state
  const { sessionId, workspacePath, names } = usePredictionTargets()
  const model = useWorkbenchStore(state => resolveSelectedModelOption(state.availableModels, state.selectedModel, state.selectedBackendType))
  const policy = predictionSettingsForScope(settings, workspacePath, sessionId)
  const [kind, selectView] = useState<PredictionLearningKind>('global')
  const available = (key: string) => key === 'global' || (key === 'session' ? !!sessionId : !!workspacePath)
  const binding = useMemo(() => ({
    kind, sessionId: kind === 'global' ? null : sessionId, workspacePath: kind === 'global' ? null : workspacePath,
    fallbackModel: model?.available && model.providerId
      ? { provider: model.providerId, model: model.modelId, backendType: model.backendType } : null,
  }), [kind, sessionId, workspacePath, model])
  return <section className="hbs-learning" aria-label={uiText('管理预测画像')}>
    <div className="hbs-learning-line">
      <label>{uiText('查看画像')}
        <ThemedSelect aria-label={uiText('查看画像')} aria-description={uiText('切换查看对象不会改变学习目标')} value={kind}
          data-hbs-tooltip={kind === 'workspace' ? workspacePath : names[kind]} onChange={event => selectView(event.target.value as PredictionLearningKind)}>
          {Object.entries(names).map(([key, label]) => <option key={key} value={key} disabled={!available(key)}>{label}</option>)}
        </ThemedSelect>
      </label>
      <small>{policy.learningEnabled ? uiText('学习目标 · {{name}}', { name: names[policy.profileScope] }) : uiText('已停止学习')}</small>
    </div>
    <small>{uiText('辅助预测 · {{scopes}}', { scopes: policy.readScopes.map(key => names[key]).join(' + ') || uiText('未使用画像') })}</small>
    {available(kind) ? <LearningEditor key={JSON.stringify(binding)} binding={binding} settings={settings} name={names[kind]} />
      : <small role="status">{uiText('原对象已不可用，请重新选择。')}</small>}
  </section>
}

export function LearningEditor({ binding: target, settings, name }: { binding: Binding; settings: Prediction['state']['settings']; name: string }) {
  const uiText = usePrototypeText()
  const [rebuild, setRebuild] = useState(false)
  const binding = useMemo(() => rebuild ? { ...target, rebuild: true } : target, [target, rebuild])
  const [review, setReview] = useState<PredictionLearningReview>()
  const [message, setMessage] = useState('')
  const [pending, setPending] = useState<PredictionLearningRequest['action']>()
  const busy = pending !== undefined
  const sequence = useRef(0)
  const settingsKey = JSON.stringify(settings)
  const running = useRef(false)
  const submit = useCallback(async (request: PredictionLearningRequest) => {
    const requestId = ++sequence.current
    running.current = true
    setPending(request.action)
    setMessage('')
    try {
      const next = await window.workbench.reviewPredictionLearning(request)
      if (requestId !== sequence.current) return false
      setReview(next)
      if (request.action === 'summarize') setRebuild(false)
      return true
    } catch (error) {
      if (requestId === sequence.current) setMessage(failure(error))
      return false
    } finally {
      if (requestId === sequence.current) {
        running.current = false
        setPending(undefined)
      }
    }
  }, [])
  const refresh = useCallback(() => { void submit({ ...binding, action: 'inspect' }) }, [binding, submit])
  useEffect(() => {
    refresh()
    return () => { ++sequence.current }
  }, [refresh, settingsKey])
  useEffect(() => window.workbench.onInstructionPredictionChanged?.(snapshot => {
    if (!running.current && (snapshot.scope ?? 'global') === review?.scope) refresh()
  }), [review?.scope, refresh])
  return <>
    {review && <LearningDetails key={review.scope} {...{ binding, review, submit, busy, name, setRebuild }} />}
    {review?.records && <PredictionRecordsDialog name={name} review={review} records={review.records}
      busy={busy} message={message} onReason={(id, reason) => submit({ ...binding, action: 'reason', id, reason, version: review.version })}
      onClose={() => setReview({ ...review, records: undefined, preview: undefined })} />}
    {message && <div role="alert" className="hbs-learning-line">{message}<button type="button" onClick={refresh}>{uiText('重新读取')}</button></div>}
    {pending === 'summarize' && <small role="status">{uiText('正在提炼当前样本…')}</small>}
    {!review && busy && <small role="status">{uiText('正在读取本机记录…')}</small>}
  </>
}

function LearningDetails({ binding, review, busy, submit, name, setRebuild }: {
  name: string
  binding: Binding
  review: PredictionLearningReview
  busy: boolean
  submit: (request: PredictionLearningRequest) => Promise<boolean>
  setRebuild: (yes: boolean) => void
}) {
  const uiText = usePrototypeText()
  const { version, profile } = review
  const [draft, edit] = useSettingsDraft<{ content: string; version: string } | null>('prediction.' + review.scope, null)
  const [part, setPart] = useState<PredictionLearningDeletion>('profile')
  const confirm = useScopedConfirmation({ version, part, busy })
  const clear = async () => {
    if (!await confirm(part, {
      title: uiText(actions[part][0]) + ' · ' + name,
      body: uiText(actions[part][1]) + ' ' + uiText('用量统计和项目记忆不受影响。操作无法撤销。'),
      tone: 'danger', label: uiText(actions[part][0]),
    }, current => !current.busy && current.version === version && part === current.part)) return
    await submit({ ...binding, action: 'clear', part, version })
  }
  const save = async () => {
    if (!draft || !draft.content.trim()) return
    if (await submit({ ...binding, action: 'save', content: draft.content, version: draft.version })) edit(null)
  }
  return <>
    <div className="hbs-learning-line">
      <small>{uiText('本机保留 {{total}} 条 · 待提炼 {{pending}} 条', { total: profile.totalSignalCount, pending: profile.pendingSignalCount })}</small>
      <button type="button" aria-disabled={busy} onClick={() => { if (!busy) void submit({ ...binding, action: 'details' }) }}
        aria-haspopup="dialog">{uiText('记录与提炼预览')}</button>
    </div>
    {!review.active && <small>{uiText('当前只查看和编辑这份画像。要切换学习目标，请在「策略与提示词」中设置「生效画像」。')}</small>}
    <textarea aria-label={uiText('个人输入风格画像')} placeholder={uiText('例如，讨论方案时先比较取舍，再确认验证方法')} value={draft?.content ?? profile.content}
      readOnly={busy} maxLength={8000} onChange={event => edit({ content: event.target.value, version: draft?.version ?? version })} />
    {draft ? <div className="hbs-learning-line">
      <small role="status">{draft.version !== version ? uiText('记录已有变化，请保留需要的内容后重新编辑。')
        : !draft.content.trim() ? uiText('如需清空，请取消编辑后选择清空画像。') : uiText('更改尚未保存')}</small>
      <div><button type="button" disabled={busy} onClick={() => edit(null)}>{uiText('取消编辑')}</button>
        <button type="button" className="primary" disabled={busy || draft.version !== version || !draft.content.trim()} onClick={() => void save()}>{uiText('保存画像')}</button></div>
    </div> : <>
      {review.active && profile.totalSignalCount > 0 && <div className="hbs-learning-line">
        <label>{uiText('提炼方式')}<ThemedSelect aria-label={uiText('提炼方式')} disabled={busy} value={binding.rebuild ? 'rebuild' : 'increment'}
          onChange={event => setRebuild(event.target.value === 'rebuild')}>
          <option value="increment">{uiText('原画像与新增记录')}</option><option value="rebuild">{uiText('从保留记录重新提炼')}</option>
        </ThemedSelect></label>
        {binding.rebuild && <small>{uiText('忽略原画像，从有效记录首批开始，剩余记录保留待提炼。')}</small>}
      </div>}
      {review.active && (review.batchSize > 0 || profile.pendingSignalCount > 0) && <div className="hbs-learning-line">
        <small>{review.target}
          {review.estimate !== undefined && <span className="hbs-learning-estimate">{uiText('本批 {{count}} 条 · 估算输入 {{estimate}} Token', { count: review.batchSize, estimate: review.estimate })}</span>}
          {review.unavailable && <span className="hbs-learning-estimate">{review.unavailable}</span>}
        </small>
        <button type="button" className="primary" disabled={busy || !!review.unavailable || !review.batchSize}
          onClick={() => void submit({ ...binding, action: 'summarize', version })}>{uiText('立即提炼')}</button>
      </div>}
      <div className="hbs-learning-line">
        <small>{profile.localOnly && `${uiText('仅本机')} · `}{profile.updatedAt ? uiText('画像更新于 {{time}}', { time: new Date(profile.updatedAt).toLocaleString() }) : uiText('尚未生成画像')}</small>
        <div>{profile.canRestore && <button type="button" disabled={busy}
          onClick={() => void submit({ ...binding, action: 'restore', version })}>{uiText('恢复上一版')}</button>}
        <ThemedSelect aria-label={uiText('清理范围')} value={part} onChange={event => setPart(event.target.value as PredictionLearningDeletion)}>
          {Object.entries(actions).map(([value, [label]]) => <option key={value} value={value}>{uiText(label)}</option>)}
        </ThemedSelect>
        <button type="button" className="danger" disabled={busy || (!profile.content && !profile.totalSignalCount)} onClick={() => void clear()}>{uiText('清理…')}</button></div>
      </div>
    </>}
  </>
}

/** Older hosts expose only the original, global save and distillation channels. */
function GlobalProfile({ prediction }: { prediction: Prediction }) {
  const uiText = usePrototypeText()
  const { profile } = prediction.state
  const [draft, edit] = useState<string>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  async function update(content?: string) {
    setBusy(true)
    setMessage('')
    try {
      if (content === undefined) {
        const result = await prediction.summarizeProfile()
        if (!result.ok) throw new Error(result.message)
      } else await prediction.saveProfile(content)
      edit(undefined)
    } catch (error) { setMessage(failure(error)) } finally { setBusy(false) }
  }
  return <div className="hbs-learning">
    <div className="hbs-learning-line"><small>{uiText('已累积 {{count}} 条交互样本', { count: profile.pendingSignalCount })}</small>
      <button type="button" disabled={busy} onClick={() => void update()}>{uiText('立即提炼')}</button></div>
    <textarea aria-label={uiText('个人输入风格画像')} value={draft ?? profile.content} readOnly={busy}
      onChange={event => edit(event.target.value)} onBlur={() => { if (draft?.trim()) void update(draft) }} />
    {message && <div role="alert">{message}</div>}
  </div>
}
