// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { PredictionEnvironment, ReviewMedia } from '@shared/agents/predictionFacts'
import { relatedCommands } from '@shared/commands/predictionCommands'
import type { PrototypeComposerModel } from './prototypeComposerModel'
import { openHandoffDialog } from '../context/handoffDialog'
import './PredictionReview.css'

const ignored = new Map<string, string>()

function ReviewDialog({ model, info, close }: { model: PrototypeComposerModel; info: PredictionEnvironment; close(): void }) {
  const { draft, prediction } = model
  const dialog = useRef<HTMLDialogElement>(null)
  const t = usePrototypeText()
  const [media, setMedia] = useState<ReviewMedia>()
  const [whole, setWhole] = useState(false)
  const [start, setStart] = useState('0')
  const [end, setEnd] = useState('')
  const source = info.media?.find(item => item.id === media?.id)
  const clip = !!source && source.kind !== 'image'
  const valid = !media || !!source && (whole || !clip || (!!start && Number(start) >= 0 && Number(end) > Number(start)))
  useNativeDialog(dialog, { onDismiss: close })
  return createPortal(<dialog className="prediction-review" ref={dialog} aria-label={t('本次预测资料')}>
    <header><strong>{t('本次预测资料')}</strong><button type="button" aria-label={t('关闭')} onClick={close}>×</button></header>
    {info.unavailable && <section role="status">{info.unavailable}</section>}
    {!info.unavailable && <section>
      {info.target && <p>{info.target}</p>}
      {info.mediaUnavailable && <p role="status">{info.mediaUnavailable}</p>}
      {!source && <p>{t('查找本会话相关摘录，附上交接和工作区摘要。')}</p>}
      {!!info.media?.length && <label>{t('本次附件')}
        <ThemedSelect value={source?.id ?? ''} onChange={event => {
          const item = info.media?.find(candidate => candidate.id === event.target.value)
          setMedia(item ? { id: item.id, version: item.version, whole: item.kind === 'image', binding: info.binding } : undefined)
          setWhole(false); setStart('0'); setEnd('')
        }}>
          <option value="">{t('相关记录与交接')}</option>
          {info.media.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </ThemedSelect>
      </label>}
      {clip && <>
        <label><input type="checkbox" checked={whole} onChange={event => setWhole(event.target.checked)}/>{t('允许发送完整原文件')}</label>
        {!whole && <div className="prediction-review-actions"><label>{t('开始秒数')}<input type="number" min="0" step="any" value={start} onChange={e => setStart(e.target.value)}/></label>
          <label>{t('结束秒数')}<input type="number" min="0" step="any" value={end} onChange={e => setEnd(e.target.value)}/></label></div>}
      </>}
      {source && <p>{clip ? whole ? t('向预测渠道发送完整文件') : t('只发送本机截取的片段，不支持时停止') : t('向预测渠道发送所选原图')}</p>}
    </section>}
    <footer><button type="button" onClick={close}>{t('关闭')}</button>
      {!info.unavailable && <button type="button" className="primary" disabled={!valid || prediction.loading || draft.generating || model.values.blocked}
        onClick={() => {
          const selection = media && clip ? { ...media, whole, ...whole ? {} : { start: Number(start), end: Number(end) } } : media
          close()
          draft.textareaRef.current?.focus()
          void prediction.triggerReview(selection)
        }}>{t('使用模型额度预测')}</button>}</footer>
  </dialog>, document.body)
}

export function usePredictionReview(model: PrototypeComposerModel) {
  const t = usePrototypeText()
  const { draft, prediction } = model
  const { sessionId, currentModel, contextBudget: budget } = draft
  const [snapshot, setSnapshot] = useState<{ for: string; info: PredictionEnvironment }>()
  const [opened, setOpened] = useState<string>()
  const [dismissed, dismiss] = useState<string>()
  const visible = draft.visible && !!sessionId && prediction.available && prediction.hasMessages && !draft.preview
    && !draft.generating && !draft.hydrating && !draft.editingMessageId && !draft.queueEditId
  const modelId = currentModel?.modelId
  const tokens = budget?.estimatedProviderPromptTokens
  const capacity = budget?.contextWindowStatus === 'known' ? budget.contextWindowTokens : undefined
  const id = JSON.stringify([sessionId, draft.draftScope, modelId, currentModel?.providerId, currentModel?.backendType,
    draft.commandRevision, tokens, capacity, draft.readMessages().at(-1)?.id, prediction.environmentRevision])
  const open = visible && opened === id
  const info = snapshot?.for === id ? snapshot.info : undefined
  const inspect = () => { model.close(); setOpened(id) }
  useEffect(() => {
    if (!open) setOpened(undefined)
    if (!visible || !sessionId || !window.workbench?.readPredictionEnvironment) return
    let active = true
    // Background reminders only inspect an idle, empty composer. Explicit inspection includes draft estimates.
    if (draft.value && !open) return
    void window.workbench.readPredictionEnvironment({
      sessionId, requestId: 'local-preview', trigger: 'manual', draftText: '', ...(open && { review: 'deep' }),
      fallbackModel: { model: modelId, provider: currentModel?.providerId, backendType: currentModel?.backendType },
      ...(modelId && capacity && tokens !== undefined && { estimate: { model: modelId, capacity, tokens } }),
    }).then(value => { if (active) setSnapshot({ for: id, info: value }) })
      .catch(() => { if (active) setSnapshot({ for: id, info: { facts: [], unavailable: t('当前无法读取预测依据') } }) })
    return () => { active = false }
  }, [visible, open, id, draft.value, sessionId, modelId, currentModel?.providerId, currentModel?.backendType, capacity, tokens, t])
  const hint = visible && !draft.value && !prediction.ghostVisible && !prediction.loading && info?.reason && info.key &&
    dismissed !== info.key && ignored.get(sessionId!) !== info.key
  const entries = visible && model.plus.open ? relatedCommands(model.commands.directory.query(), draft.value) : []
  return {
    menu: visible && typeof window.workbench?.readPredictionEnvironment === 'function' && <>
      {entries.map(item => <button key={item.id} type="button" className="hbs-action-item" role="menuitem" onClick={() => {
        if (model.commands.directory.resolve(item.id)?.revision !== item.revision) return
        model.close()
        model.commands.dispatch(item.id)
      }}>{t('建议')} · {item.label}</button>)}
      <button type="button" className="hbs-action-item" role="menuitem" onClick={inspect}>{t('本次预测资料')}</button>
    </>,
    content: <>
      {hint && <div className="prediction-review-hint" role="status">
        <button type="button" onClick={() => sessionId && openHandoffDialog(sessionId)}>{info.reason} · {t('查看交接建议')}</button>
        <button type="button" aria-label={t('忽略提醒')} onClick={() => {
          ignored.set(sessionId!, info.key!); dismiss(info.key)
        }}>×</button>
      </div>}
      {open && info && <ReviewDialog model={model} info={info} close={() => setOpened(undefined)}/>}
    </>,
  }
}
