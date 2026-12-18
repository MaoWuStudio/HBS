// SPDX-License-Identifier: MPL-2.0
import { useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import type { PredictionLearningReview } from '@shared/agents/predictionLearning'

const feedback = { accepted_exact: '原样采纳', accepted_edited: '修改采纳', dismissed: '明确拒绝' }
const sources = { typed: '手动输入', paste: '粘贴', voice: '语音', prediction: '预测保留', unknown: '来源未明' }

export function PredictionRecordsDialog({ name, review, records, onClose, onReason, busy, message }: {
  name: string
  review: PredictionLearningReview
  records: NonNullable<PredictionLearningReview['records']>
  onClose: () => void
  onReason: (id: string, reason: string) => Promise<boolean>
  busy: boolean
  message: string
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useNativeDialog(dialog, { onDismiss: onClose })
  const { profile, preview, batchSize } = review
  const [all, showAll] = useState(!batchSize)
  const rows = all ? records : records.filter(item => item.inBatch)
  const edited = rows.filter(item => item.feedback?.outcome === 'accepted_edited').length
  const dismissed = rows.filter(item => item.feedback?.outcome === 'dismissed').length
  const independent = rows.filter(item => !item.feedback).length
  return <dialog className="hbs-learning-review" ref={dialog} aria-label="记录与提炼预览">
    <header>
      <div><strong>记录与提炼预览</strong><small>{name}</small></div>
      <button type="button" aria-label="关闭预览" onClick={onClose}><X size={16} aria-hidden="true" /></button>
    </header>
    <section>
      {message && <p role="alert">{message}</p>}
      <div className="hbs-learning-counts">
        <span>待提炼<strong>{profile.pendingSignalCount}</strong></span>
        <span>本批选中<strong>{batchSize}</strong></span>
        <span>累计已提炼<strong>{profile.summarizedSignalCount ?? 0}</strong></span>
        <span>累计已丢弃<strong>{profile.discardedSignalCount ?? 0}</strong></span>
      </div>
      <small>本机保留最近 120 条。每批按时间顺序选取，受输入预算和 60 条上限约束。原样采纳不作为新样本。</small>
      {review.unavailable ? <p>{review.unavailable}</p> : <p>{review.target}
        {review.estimate !== undefined && ' · 预计输入 ' + review.estimate.toLocaleString() + ' Token'}</p>}
      {preview && <details>
        <summary>查看提炼提示词与原始输入</summary>
        <small>以下是应用隐私规则前的素材。预览不会调用模型。</small>
        <pre>{preview.systemPrompt + '\n\n' + preview.userPrompt}</pre>
      </details>}
      <div role="group" aria-label="记录范围">
        <button type="button" aria-pressed={!all} onClick={() => showAll(false)}>本批选中 · {batchSize}</button>
        <button type="button" aria-pressed={all} onClick={() => showAll(true)}>本机保留 · {records.length}</button>
      </div>
      <small role="status">{rows.length
        ? '自主输入 ' + independent + ' · 修改采纳 ' + edited + ' · 明确拒绝 ' + dismissed
        : all ? '本机尚无学习记录' : '暂无待提炼的样本'}</small>
      <ol key={String(all)}>{rows.map((record, index) => <li key={record.id ?? index}>
        <details>
          <summary>
            <small>{record.feedback ? feedback[record.feedback.outcome] : '自主输入'}{record.feedback?.partial && ' · 部分采纳'}
              {record.localOnly && ' · 仅本机'}{all && record.inBatch && ' · 本批选中'}</small>
            <span>{record.userMessage}</span>
          </summary>
          {record.previousAssistantSummary && <><small>上轮摘要</small><p>{record.previousAssistantSummary}</p></>}
          {record.feedback && <><small>预测建议</small><p>{record.feedback.suggestedText}</p></>}
          <small>实际发送</small><p>{record.userMessage}</p>
          {record.origins?.map(({ source, start, end }) => <div key={start}><small>{sources[source]}</small> {record.userMessage.slice(start, end)}</div>)}
          {record.feedback && record.id && <div className="hbs-learning-line">
            <input aria-label="纠偏原因" disabled={busy} placeholder="我为什么修改或拒绝这条建议" defaultValue={record.feedback.reason} />
            <button type="button" disabled={busy} onClick={event => {
              const reason = event.currentTarget.parentElement?.querySelector('input')?.value
              if (record.id && reason !== undefined) void onReason(record.id, reason)
            }}>保存原因</button>
          </div>}
        </details>
      </li>)}</ol>
    </section>
  </dialog>
}
