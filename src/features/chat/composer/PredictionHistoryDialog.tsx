// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import { BookOpen, Copy, GitBranch, Pencil, Star, Trash2, X } from 'lucide-react'
import { useWorkbenchStore } from '@/store'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { PredictionBatch, PredictionChange, PredictionPage } from '@shared/agents/predictionHistory'
import type { ComposerInstructionPredictionController } from './useComposerInstructionPrediction'
import './PredictionHistoryDialog.css'

type Controller = ComposerInstructionPredictionController
type Target = NonNullable<Controller['history']>

export function PredictionHistoryDialog({ controller, target }: { controller: Controller; target: Target }) {
  const { sessionId, messageId, branch } = target
  const t = usePrototypeText()
  const dialog = useRef<HTMLDialogElement>(null)
  const [page, setPage] = useState<PredictionPage>({ batches: [] })
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, edit] = useState<{ id: string; text: string } | null>(null)
  const [confirm, ask] = useState<PredictionChange | null>(null)
  const [favorites, filter] = useState(false)
  const pending = useRef(false)
  const origin = useRef<HTMLButtonElement | null>(null)
  const favoriteButton = useRef<HTMLButtonElement>(null)
  const startDelete = (target: HTMLButtonElement, change: PredictionChange) => {
    origin.current = target
    setStatus('')
    ask(change)
  }
  useEffect(() => {
    if (confirm || !origin.current || busy) return
    const previous = origin.current
    origin.current = null
    const replacement = dialog.current?.querySelector<HTMLButtonElement>('[data-clear-history]')
    const next = previous.isConnected ? previous : replacement ?? favoriteButton.current
    next?.focus({ preventScroll: true })
  }, [confirm, busy])
  const close = () => {
    if (busy) return
    if (confirm) ask(null)
    else if (editing) edit(null)
    else controller.closeHistory()
  }
  useNativeDialog(dialog, { onDismiss: close })
  const load = useCallback(async (change?: PredictionChange, before?: number) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setStatus('')
    try {
      const result = await window.workbench.predictionHistory({
        sessionId, messageId, query: { before }, change,
      })
      if (change) {
        if (change.action !== 'favorite') controller.historyChanged()
        edit(null)
        ask(null)
      }
      setPage(old => before ? { ...result, batches: [...old.batches, ...result.batches] } : result)
    } catch {
      setStatus(t('预测历史不可用，请重新打开。'))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }, [sessionId, messageId])
  useEffect(() => { void load() }, [load])
  const choose = async (batch: PredictionBatch, id: string, text: string, mode: 'fork' | 'preview' | 'insert') => {
    if (pending.current || !text.trim()) return
    pending.current = true
    setBusy(true)
    try {
      if (mode === 'fork' && branch) {
        await branch(id, text)
        controller.closeHistory()
      } else if (!controller.insertHistory(batch, id, text, mode === 'preview')) {
        setStatus(t('当前输入器不可编辑，请稍后重试。'))
      }
    } catch {
      setStatus(t('暂时无法建立分支，原会话未改动。'))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const batches = favorites ? page.batches.map(batch => ({
    ...batch, candidates: batch.candidates.filter(candidate => candidate.favorite),
  })).filter(batch => batch.candidates.length) : page.batches
  const icon = (label: string, child: React.ReactNode, run: (event: React.MouseEvent<HTMLButtonElement>) => void) =>
    <button type="button" aria-label={label} data-hbs-tooltip={label} disabled={busy} onClick={run}>{child}</button>
  return <dialog ref={dialog} aria-label={t('预测历史')} className="hbs-prediction-history">
    <header>
      <strong>{t('预测历史')}</strong>
      {confirm ? <>
        <span className="hbs-history-question" role="alert">{t(confirm.action === 'clear' ? '清空本条回复的全部预测和收藏？' :
          confirm.action === 'delete_batch' ? '删除这批预测及其收藏？' : '删除这条预测？')}</span>
        <button autoFocus type="button" disabled={busy} onClick={() => ask(null)}>{t('取消')}</button>
        <button type="button" className="hbs-history-danger" disabled={busy} onClick={() => void load(confirm)}>
          {t(confirm.action === 'clear' ? '确认清空' : '确认删除')}
        </button>
      </> : <>
        {!!page.batches.length && <button type="button" data-clear-history="" disabled={busy}
          onClick={event => startDelete(event.currentTarget, { action: 'clear' })}>{t('清空本条历史')}</button>}
        <button type="button" ref={favoriteButton} aria-pressed={favorites} onClick={() => filter(!favorites)}>{t('只看收藏')}</button>
      </>}
      {icon(t('关闭预测历史'), <X size={16} />, close)}
    </header>
    {status && <div className="hbs-history-status" role="status">{status}</div>}
    <section aria-busy={busy} inert={!!confirm}>
      {!batches.length && <p>{busy ? t('正在读取…') : favorites ? t('本页暂无收藏') : t('此处没有保留的预测')}</p>}
      {batches.map(batch => <article key={batch.id} data-prediction-batch={batch.id}>
        <header>
          <time>{new Date(batch.createdAt).toLocaleString()}</time>
          <span>{batch.model}</span>
          {batch.direction && <span data-hbs-tooltip={batch.direction}>{t('换个思路')}</span>}
          {batch.mode === 'completion' && <span>{t('续写')}</span>}
          {typeof window.workbench?.readPredictionLedger === 'function' && icon(t('在上下文账本查看这次预测'), <BookOpen size={14} />, () => {
            controller.closeHistory()
            // A saved suffix appends its digest to keep bookmarks unique within a request.
            const predictionRequestId = batch.source === 'bookmark' && batch.mode === 'completion'
              ? batch.requestId.replace(/:[0-9a-f]{64}$/u, '') : batch.requestId
            useWorkbenchStore.getState().openLedgerDialog({ sessionId, predictionRequestId })
          })}
          <button type="button" disabled={busy} onClick={event => startDelete(event.currentTarget, { action: 'delete_batch', id: batch.id })}>{t('删除本批')}</button>
        </header>
        {batch.candidates.map(item => {
          const isEditing = editing?.id === item.id
          const text = isEditing ? editing.text : item.text
          return <div key={item.id} data-candidate={item.id}>
            {isEditing ? <textarea autoFocus value={text} aria-label={t('编辑候选副本')} onChange={event => edit({ id: item.id, text: event.target.value })} /> :
              <p>{text}</p>}
            <div role="group" aria-label={t('候选操作')}>
              {icon(t(item.favorite ? '取消收藏' : '收藏'), <Star size={14} fill={item.favorite ? 'currentColor' : 'none'} />,
                () => void load({ action: 'favorite', id: item.id, value: !item.favorite }))}
              {icon(t('复制候选'), <Copy size={14} />, () => { void navigator.clipboard.writeText(text).then(
                () => setStatus(t('已复制')), () => setStatus(t('复制失败'))) })}
              {icon(t(isEditing ? '放弃修改' : '编辑候选副本'), isEditing ? <X size={14} /> : <Pencil size={14} />,
                () => edit(isEditing ? null : { id: item.id, text }))}
              {icon(t('删除候选'), <Trash2 size={14} />, event => startDelete(event.currentTarget, { action: 'delete', id: item.id }))}
              {branch && <button type="button" disabled={busy || !text.trim()} onClick={() => void choose(batch, item.id, text, 'fork')}>
                <GitBranch size={13} />{t('从这里分叉')}</button>}
              <button type="button" disabled={busy || !text.trim()} onClick={() => void choose(batch, item.id, text, 'preview')}>
                {t(target.start === target.end ? '在光标处预览' : '预览替换选区')}</button>
              <button type="button" disabled={busy || !text.trim()} onClick={() => void choose(batch, item.id, text, 'insert')}>
                {t('插入草稿')}</button>
            </div>
          </div>
        })}
      </article>)}
      {page.before && <button type="button" disabled={busy} onClick={() => void load(undefined, page.before)}>{t('加载更早的预测')}</button>}
    </section>
  </dialog>
}
