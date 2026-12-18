// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { APPROVAL_USAGE_UI_MESSAGES } from '@shared/i18n/catalogs/approvalUsageUiMessages'
import type { HbsApprovalReviewDisplay } from '@shared/permissions/approvalReview'
import { APPROVAL_TOKEN_FIELDS, summarizeApprovalUsage, type ApprovalTokenField } from '@shared/permissions/approvalReviewUsage'
import { DetailCopyButton, DetailPopover } from '@/components/ui/DetailPopover'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { usePermissionUiText } from '@/i18n/usePermissionUiText'
import { useSessionApprovalReviews } from './ApprovalReviewContext'
import './ApprovalReviewDetails.css'

const labels: Record<ApprovalTokenField, string> = { inputTokens: '输入', cachedInputTokens: '缓存输入', cacheWriteInputTokens: '缓存写入', outputTokens: '输出', reasoningOutputTokens: '推理输出', totalTokens: '总用量' }
const sources = new Map<string, readonly [string, string]>(Object.values(APPROVAL_USAGE_UI_MESSAGES).map(pair => [pair[1], pair]))
type Summary = ReturnType<typeof summarizeApprovalUsage>

export function useApprovalReviewText() {
  return usePermissionUiText(sources)
}

function RequestBreakdown({ summary }: { summary: Summary }) {
  const uiText = useApprovalReviewText()
  const [selected, setSelected] = useState('')
  const samples = summary.samples
  const sample = samples.length === 1 ? samples[0] : samples.find(item => item.modelRequestId === selected)
  const { tokens, complete, incompleteRequests } = sample && samples.length > 1 ? summarizeApprovalUsage([sample]) : summary
  const requestLabel = (item: Summary['samples'][number]) =>
    uiText('第 {{count}} 次尝试', { count: item.attempt }) + ' · ' + uiText(item.phase === 'finalizing' ? '审批收尾' : '审批采样')
  return <div className="hbs-review-requests">
    {samples.length === 1 ? <strong>{requestLabel(samples[0])}</strong> :
      <ThemedSelect aria-label={uiText('选择模型请求')} value={sample?.modelRequestId ?? ''} onChange={event => setSelected(event.target.value)}>
        <option value="">{uiText('合计')}</option>
        {samples.map((item, index) => <option key={item.modelRequestId} value={item.modelRequestId}>{index + 1} · {requestLabel(item)}</option>)}
      </ThemedSelect>}
    {sample && <div>{[sample.provider, sample.model].filter(Boolean).join(' · ')}</div>}
    {incompleteRequests > 0 && <div className="hbs-review-incomplete">{uiText('用量不完整 · {{count}}', {
      count: incompleteRequests === 1 ? uiText('1 次请求') : uiText('{{count}} 次请求', { count: incompleteRequests }),
    })}</div>}
    <dl className="hbs-review-breakdown">
      {APPROVAL_TOKEN_FIELDS.map(field => {
        const value = tokens[field]
        const nested = field === 'cachedInputTokens' || field === 'cacheWriteInputTokens' || field === 'reasoningOutputTokens'
        return <div key={field} className={nested ? 'hbs-review-subtotal' : undefined}>
          <dt>{uiText(labels[field])}</dt>
          <dd>{value === undefined ? uiText('未知') : complete[field] ? value.toLocaleString() : uiText('{{count}}（已报告部分）', { count: value.toLocaleString() })}</dd>
        </div>
      })}
    </dl>
    {sample && <div className="hbs-review-reference">
      <span>{uiText('模型请求 ID')}</span>
      <code>{sample.modelRequestId}</code>
      <DetailCopyButton text={sample.modelRequestId} label={uiText('复制模型请求 ID')} />
    </div>}
  </div>
}

export default function ApprovalReviewUsageDetails({ review }: { review: HbsApprovalReviewDisplay }) {
  const uiText = useApprovalReviewText()
  const session = useSessionApprovalReviews()
  // Session aggregation is detail-only; collapsed activity rows do not scan usage.
  const sessionReviews = new Map<string, HbsApprovalReviewDisplay>()
  for (const event of session?.events.values() ?? []) sessionReviews.set(event.review.requestId, event.review)
  for (const call of session?.calls ?? []) {
    const review = session!.lookup(call)
    if (review && !sessionReviews.has(review.requestId)) sessionReviews.set(review.requestId, review)
  }
  const summary = summarizeApprovalUsage(review.diagnostics?.modelUsage ?? [])
  const sessionSummary = summarizeApprovalUsage([...sessionReviews.values()].flatMap(item => item.diagnostics?.modelUsage ?? []))
  const sessionKnown = session?.complete && [...sessionReviews.values()].every(item => item.diagnostics?.modelUsage !== undefined)
  const total = (usage: Summary, known = true) => {
    const count = usage.tokens.totalTokens
    if (count === undefined) return uiText(usage.requestCount ? '总用量未报告' : '用量未报告')
    const text = count === 1 ? uiText('1 Token') : uiText('{{count}} Token', { count: count.toLocaleString() })
    return known && usage.complete.totalTokens ? text : uiText('{{count}}（已报告部分）', { count: text })
  }
  const { requestId } = review
  const shortId = requestId.length > 12 ? requestId.slice(0, 4) + '…' + requestId.slice(-4) : requestId
  const copyId = uiText('复制审批请求 ID')
  const requestTitle = uiText('模型请求明细（{{count}}）', { count: summary.requestCount })
  return <section aria-label={uiText('审批 token 用量')} className="hbs-review-usage">
    <div className="hbs-review-summary">
      <div>
        <strong>{total(summary)}</strong>
        {summary.requestCount > 0 && <DetailPopover title={requestTitle} triggerLabel={requestTitle} triggerClassName="hbs-review-count"
          label={<>{summary.requestCount === 1 ? uiText('1 次请求') : uiText('{{count}} 次请求', { count: summary.requestCount })}<ChevronRight size={13} aria-hidden="true" /></>}>
          <RequestBreakdown summary={summary} />
        </DetailPopover>}
      </div>
      <div>
        <DetailPopover title={uiText('审批请求 ID')} triggerLabel={uiText('审批请求 ID') + ' · ' + shortId}
          triggerClassName="hbs-review-id" label={uiText('审批 ID') + ' · ' + shortId}>
          <div className="hbs-review-reference">
            <code>{requestId}</code>
            <DetailCopyButton text={requestId} label={copyId} />
          </div>
        </DetailPopover>
        <DetailCopyButton text={requestId} label={copyId} />
      </div>
    </div>
    {sessionReviews.size > 0 && <div>{uiText('本会话审批合计')} · {total(sessionSummary, sessionKnown === true)}</div>}
  </section>
}
