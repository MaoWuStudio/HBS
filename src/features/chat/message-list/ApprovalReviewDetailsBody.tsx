// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import type { HbsApprovalReviewDiagnostics, HbsApprovalReviewDisplay } from '@shared/permissions/approvalReview'
import { DetailPopover } from '@/components/ui/DetailPopover'
import UsageDetails, { useApprovalReviewText } from './ApprovalReviewUsageDetails'

const stages = { preparing: '审批准备', sampling: '审批采样', investigating: '只读调查', finalizing: '审批收尾' } as const

function Diagnostics({ diagnostics }: { diagnostics: HbsApprovalReviewDiagnostics }) {
  const uiText = useApprovalReviewText()
  const duration = (milliseconds: number) => uiText('{{seconds}} 秒', { seconds: (milliseconds / 1000).toFixed(1) })
  const elapsed = duration(diagnostics.elapsedMs)
  const model = diagnostics.model ?? diagnostics.provider
  const title = uiText('审批诊断')
  return <dl className="hbs-review-metrics" aria-label={title}>
    <div><dt>{uiText('审批模型')}</dt><dd data-hbs-tooltip={model}>{model}</dd></div>
    <div>
      <dt>{uiText('审批耗时')}</dt>
      <dd>
        <DetailPopover title={title} triggerLabel={uiText('审批耗时') + ' · ' + elapsed} triggerClassName="hbs-review-elapsed" label={elapsed}>
          <dl className="hbs-review-breakdown">
            <div><dt>{uiText('审批模型')}</dt><dd>{model}</dd></div>
            <div><dt>{uiText('供应商')}</dt><dd>{diagnostics.provider}</dd></div>
            <div><dt>{uiText('推理档位')}</dt><dd>{diagnostics.reasoningEffort}</dd></div>
            <div><dt>{uiText('审批耗时')}</dt><dd>{elapsed}</dd></div>
            {(Object.keys(stages) as (keyof typeof stages)[]).map(stage =>
              <div className="hbs-review-subtotal" key={stage}><dt>{uiText(stages[stage])}</dt><dd>{duration(diagnostics.stageMs[stage])}</dd></div>)}
            <div><dt>{uiText('首个模型输出')}</dt><dd>{diagnostics.firstResponseMs === undefined ? uiText('尚未观察到模型输出') : duration(diagnostics.firstResponseMs)}</dd></div>
            <div><dt>{uiText('模型步骤')}</dt><dd>{diagnostics.modelSteps}</dd></div>
            <div><dt>{uiText('私有工具调用')}</dt><dd>{diagnostics.toolCalls}</dd></div>
          </dl>
        </DetailPopover>
      </dd>
    </div>
    <div><dt>{uiText('审批尝试')}</dt><dd>{diagnostics.attempt}</dd></div>
  </dl>
}

export default function ApprovalReviewDetailsBody({ review }: { review: HbsApprovalReviewDisplay }) {
  const uiText = useApprovalReviewText()
  const [full, setFull] = useState(false), [overflow, setOverflow] = useState(false)
  const reason = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = reason.current
    if (!element || full) return
    const measure = () => setOverflow(element.scrollHeight > element.clientHeight + 1)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(element)
    window.addEventListener('resize', measure)
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
  }, [review.rationale, full])
  return <div className="hbs-review-body">
    {review.rationale && <div>
      <div ref={reason} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', ...(!full ? { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 4, overflow: 'hidden' } as const : {}) }}>{review.rationale}</div>
      {!full && overflow && <button type="button" onClick={() => setFull(true)} style={{ color: 'var(--text-tertiary)' }}>{uiText('展开全文')}</button>}
    </div>}
    {review.state === 'incomplete' && <div>{uiText(review.incomplete === 'timed_out' ? '超时不代表这条操作有风险。' : review.incomplete === 'aborted' ? '被取消不代表这条操作有风险。' : '出错不代表这条操作有风险。')}</div>}
    {review.diagnostics && <Diagnostics diagnostics={review.diagnostics} />}
    <UsageDetails review={review} />
  </div>
}
