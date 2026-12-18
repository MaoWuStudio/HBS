// SPDX-License-Identifier: MPL-2.0
import { useInterruptionPresentation } from '@/features/chat/turn-control/interruptionPresentation'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { AssistantMessageTemplate } from '../templates/AssistantMessageTemplate'
import type { PendingInterruption } from './PrototypeInterruptionTimeline'
import './PrototypeInterruptionCapsule.css'

export function PrototypeInterruptionCapsuleContent({ request, peers = [], standalone = false }: { request: PendingInterruption; peers?: readonly string[]; standalone?: boolean }) {
  const uiText = usePrototypeText()
  const { draft, expand } = useInterruptionPresentation(request.id, request.initiallyCollapsed)
  if (!draft.collapsed) return null
  const hasDraft = Object.values(draft.answers).some(answer => answer.optionIds.length || answer.otherText.length) || draft.approvalSelection !== undefined
  const status = uiText(request.kind === 'approval' ? '待审批' : '待回答')
  const capsule = <button type="button" className="prototype-interruption-capsule" data-hbs-interruption-capsule={request.id} data-kind={request.kind}
    aria-expanded={false} title={`${status} · ${request.title}`} onClick={() => expand(peers)}>
    <span className="prototype-interruption-capsule__dot" aria-hidden="true" />
    <small>{status}</small><span>{request.title}</span>{hasDraft && <small>{uiText('草稿已保留')}</small>}
    <span aria-hidden="true">›</span>
  </button>
  return standalone ? <AssistantMessageTemplate values={{ replyId: `interruption:${request.id}` }} slots={{ Body: capsule }} /> : capsule
}
