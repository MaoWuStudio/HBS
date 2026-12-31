// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, type ReactNode } from 'react'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import type { HbsApprovalReviewDisplay } from '@shared/permissions/approvalReview'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import { usePermissionUiText as usePrototypeText } from '@/i18n/usePermissionUiText'
import { ActivityStepTemplate } from '@/frontends/default/templates/ActivityStepTemplate'
import { PROTOTYPE_ICONS } from '@/frontends/default/prototypePresentation'
import { readMessageApprovalReviews, useApprovalReviewLookup } from './ApprovalReviewContext'

const ReviewBody = lazy(() => import('./ApprovalReviewDetailsBody'))

export function approvalReviewLabel(review: HbsApprovalReviewDisplay, uiText: PrototypeText): string {
  return uiText(({ judging: '批准代理正在判断', allowed: '批准代理已放行', denied: '批准代理没有放行 · 未执行', incomplete: '批准代理没能完成判断 · 未执行' } as const)[review.state])
}

export function approvalReviewSummaryLabel(review: HbsApprovalReviewDisplay, uiText: PrototypeText, expanded = false): string | undefined {
  if (review.state === 'allowed' && !expanded) return undefined
  return approvalReviewLabel(review, uiText)
}

export function ApprovalReviewDetails({ review }: { review: HbsApprovalReviewDisplay }) {
  return <Suspense fallback={null}><ReviewBody review={review} /></Suspense>
}

export function ApprovalReviewStep({ review, title, mono, prefix, icon = 'command', children }: { review: HbsApprovalReviewDisplay; title: string; mono?: string; prefix?: string; icon?: keyof typeof PROTOTYPE_ICONS; children?: ReactNode }) {
  const uiText = usePrototypeText()
  const [open, setOpen] = useMessagePresentationState(`review:${review.requestId}`, false)
  const judging = review.state === 'judging'
  const metaText = [prefix, approvalReviewSummaryLabel(review, uiText, open)].filter(Boolean).join(' · ') || undefined
  return <ActivityStepTemplate values={{ stepText: title, stepMono: mono, stepMonoOn: Boolean(mono), stepLabelFlex: mono ? 'none' : '1 1 0', stepMeta: metaText, stepIcon1: PROTOTYPE_ICONS[icon][0], stepIcon2: PROTOTYPE_ICONS[icon][1], stepSweepOn: judging, stepExpandable: !judging, stepOpen: open && !judging, stepRot: open ? '90deg' : '0deg', stepClick: () => setOpen(value => !value) }} slots={{ Body: !judging && <><ApprovalReviewDetails key={review.requestId} review={review} />{children}</> }} />
}

export function ApprovalReviewStop({ messages }: { messages: readonly ChatMessage[] }) {
  const uiText = usePrototypeText(), lookup = useApprovalReviewLookup()
  const reviews = new Map<string, HbsApprovalReviewDisplay>()
  for (const message of messages) {
    for (const event of readMessageApprovalReviews(message)) reviews.set(event.review.requestId, event.review)
    for (const call of message.toolCalls ?? []) { const review = lookup(call); if (review) reviews.set(review.requestId, review) }
  }
  const stopped = [...reviews.values()].find(review => review.circuit)
  if (!stopped) return null
  return <div role="status" aria-label={uiText('批准代理停止说明')} style={{ margin: '8px 0', fontSize: 12, lineHeight: 1.7, color: 'var(--text-secondary)' }}>
    {uiText(stopped.circuit === 'consecutive_denials' ? '这一轮已停止：批准代理连续 3 次没有放行。' : '这一轮已停止：批准代理多次没有放行。')}
  </div>
}
