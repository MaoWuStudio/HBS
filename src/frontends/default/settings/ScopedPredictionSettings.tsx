// SPDX-License-Identifier: MPL-2.0
import { useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { invalidatePredictionHistory } from '@/features/chat/composer/predictionHistoryActions'
import { useInstructionPredictionState } from '@/features/chat/composer/useInstructionPredictionState'
import { SectionDraftContext, usePageDrafts } from '@/features/configuration/sectionDrafts'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import { predictionSettingsForScope, predictionWorkspaceKey, type PredictionPolicy } from '@shared/agents/predictionPolicy'
import { LearningEditor } from './PredictionLearningPanel'
import { PredictionInputs } from './PredictionInputs'
import { ConversationModelSettings, ConversationRoutePreview } from './ConversationModelSettings'

interface Target {
  kind: 'workspace' | 'session'
  sessionId?: string
  workspacePath?: string
  name: string
}

export function WorkspacePredictionEntry({ workspacePath, name, sessionId, busy }: Omit<Target, 'kind'> & { busy: boolean }) {
  const uiText = usePrototypeText()
  const [open, setOpen] = useState(false)
  if (!workspacePath || typeof window.workbench?.reviewPredictionLearning !== 'function') return null
  return <div className="hbs-profile-entry">
    <span>{uiText('预测与压缩')}</span>
    <button type="button" disabled={busy} aria-haspopup="dialog" data-hbs-tooltip={workspacePath}
      onClick={() => setOpen(true)}>{uiText('模型与预测设置')}</button>
    {open && <ScopedPredictionSettings kind="workspace" {...{ sessionId, name, workspacePath }} onClose={() => setOpen(false)} />}
  </div>
}

export function ScopedPredictionSettings({ kind, name, sessionId, workspacePath, onClose }: Target & { onClose(): void }) {
  const uiText = usePrototypeText()
  const dialog = useRef<HTMLDialogElement>(null)
  const drafts = usePageDrafts('settings')
  const { state: { settings }, updateSettings, loaded } = useInstructionPredictionState()
  const model = useWorkbenchStore(state => resolveSelectedModelOption(state.availableModels, state.selectedModel, state.selectedBackendType))
  const binding = useMemo(() => ({ kind, sessionId, workspacePath,
    fallbackModel: model?.available && model.providerId
      ? { provider: model.providerId, model: model.modelId, backendType: model.backendType } : null,
  }), [kind, sessionId, workspacePath, model])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const key = kind === 'session' && sessionId ? 'session:' + sessionId : predictionWorkspaceKey(workspacePath)
  const layer = settings.overrides?.[key] ?? {}
  const effective = predictionSettingsForScope(settings, workspacePath, kind === 'session' ? sessionId : null)
  const labels = { global: '个人通用', workspace: '项目专属', session: '会话专属' }
  const source = layer.profileEnabled === false ? 'off' : layer.profileScope ?? ''
  useNativeDialog(dialog, { onDismiss: onClose })
  const confirm = useScopedConfirmation({ key, settings, busy })
  const clearHistory = async () => {
    if (kind !== 'session' || !sessionId || !await confirm('history', {
      title: uiText('清空预测历史') + ' · ' + name, label: uiText('清空预测历史'), tone: 'danger',
      body: uiText('将删除本会话的全部预测记录和收藏，不影响实际消息、画像、学习记录或用量。清空后无法恢复。'),
    }, live => !live.busy && live.key === key && live.settings === settings)) return
    setBusy(true)
    setError('')
    try {
      await window.workbench.predictionHistory({ sessionId, change: { action: 'clear' } })
      invalidatePredictionHistory(sessionId)
      setStatus(uiText('已清空本会话的预测记录和收藏。'))
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  const update = async (patch: PredictionPolicy) => {
    setError('')
    setStatus('')
    setBusy(true)
    try {
      // Recheck the selected workspace/worktree before changing its policy. Never fall back to global.
      await window.workbench.reviewPredictionLearning({ ...binding, action: 'inspect' })
      const next = { ...layer, ...patch }
      for (const field of Object.keys(next) as (keyof PredictionPolicy)[]) if (next[field] === undefined) delete next[field]
      const overrides = { ...settings.overrides }
      if (Object.keys(next).length) overrides[key] = next
      else delete overrides[key]
      await updateSettings({ overrides, expectedSettings: settings })
      return true
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return false }
    finally { setBusy(false) }
  }
  return <dialog className="hbs-learning-review hbs-scoped-profile" ref={dialog} aria-label={uiText('预测与压缩')}>
    <header>
      <div><strong>{uiText('预测与压缩')}</strong><small title={workspacePath}>{name}</small></div>
      <button type="button" aria-label={uiText('关闭')} onClick={onClose}><X size={16} /></button>
    </header>
    <section>
      <ConversationModelSettings key={key} scopeKey={key} disabled={!loaded || busy || !key}
        workspacePath={workspacePath} sessionId={sessionId}
        beforeSave={() => window.workbench.reviewPredictionLearning({ ...binding, action: 'inspect' })}
        renderPreview={kind === 'workspace' ? snapshot => <ConversationRoutePreview snapshot={snapshot} workspacePath={workspacePath} /> : undefined} />
      <div className="hbs-pred-body"><fieldset disabled={!loaded || busy || !key}>
        <PredictionInputs key={key} effective={effective} policy={layer} change={update} scoped />
      </fieldset></div>
      <div className="hbs-learning">
        <div className="hbs-learning-line">
          <label>{uiText('使用画像')}<ThemedSelect aria-label={uiText('使用画像')} value={source} disabled={!key || !loaded || busy}
            onChange={event => {
              const value = event.target.value
              void update({ profileScope: value === kind ? kind : value === 'off' ? layer.profileScope : undefined,
                profileEnabled: value === 'off' ? false : value === kind || layer.learningEnabled === false ? true : undefined,
                includePersonalStyle: value === 'off' ? layer.includePersonalStyle : value === kind || undefined })
            }}>
            <option value="">{uiText('继承')}</option>
            {source && source !== kind && source !== 'off' && <option value={source}>{uiText(labels[source])}</option>}
            <option value={kind}>{uiText(labels[kind])}</option><option value="off">{uiText('关闭')}</option>
          </ThemedSelect></label>
          <label>{uiText('采集样本')}<ThemedSelect aria-label={uiText('采集样本')} disabled={!key || !loaded || busy}
            value={layer.learningEnabled === undefined ? '' : layer.learningEnabled ? 'on' : 'off'}
            onChange={event => void update({ learningEnabled: event.target.value ? event.target.value === 'on' : undefined,
              profileEnabled: layer.profileEnabled ?? effective.profileEnabled })}>
            <option value="">{uiText('继承')}</option><option value="on">{uiText('开启')}</option><option value="off">{uiText('关闭')}</option>
          </ThemedSelect></label>
        </div>
        <small className="hbs-profile-state" role="status">
          <span>{uiText('辅助预测 · {{scopes}}', { scopes: effective.readScopes.map(v => uiText(labels[v])).join(' + ') || uiText('关闭') })}</span>
          <span>{uiText('学习目标 · {{name}}', { name: effective.learningEnabled ? uiText(labels[effective.profileScope]) : uiText('关闭') })}</span>
          <span>{uiText('选项即时保存')}</span>
        </small>
        {error && <small role="alert">{error}</small>}
      </div>
      <SectionDraftContext.Provider value={drafts}>
        <div className="hbs-learning"><LearningEditor key={JSON.stringify(binding)} {...{ binding, settings, name }} /></div>
      </SectionDraftContext.Provider>
      {kind === 'session' && sessionId && <div className="hbs-learning">
        <div className="hbs-learning-line">
          <label>{uiText('预测历史')}<ThemedSelect aria-label={uiText('预测历史')} disabled={!loaded || busy}
            value={layer.historyEnabled === undefined ? '' : layer.historyEnabled ? 'on' : 'off'}
            onChange={event => void update({ historyEnabled: event.target.value ? event.target.value === 'on' : undefined })}>
            <option value="">{uiText('继承')}</option><option value="on">{uiText('开启')}</option><option value="off">{uiText('关闭')}</option>
          </ThemedSelect></label>
          <button type="button" className="danger" disabled={busy || !loaded} onClick={() => void clearHistory()}>{uiText('清空预测和收藏…')}</button>
        </div>
        <small role="status">{status || (effective.historyEnabled ? uiText('本机保存下一轮建议') : uiText('当前范围已关闭历史记录'))}</small>
      </div>}
    </section>
  </dialog>
}
