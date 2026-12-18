// SPDX-License-Identifier: MPL-2.0
import { useId, useRef, useState } from 'react'
import { CircleAlert, CircleStop, FileText } from 'lucide-react'
import { continueChatMessage } from '@/app/workbenchBridge'
import { DiagnosticExportButton } from '@/components/common/DiagnosticExportButton'
import { DetailCopyButton, DetailPopover } from '@/components/ui/DetailPopover'
import type { TurnErrorSummary } from '@/features/chat/activity/chatRenderParts'
import type { ProviderIncompletePresentation } from '@/features/chat/activity/providerActivityPresentation'
import { admitPendingRetry, beginPendingRetry, clearPendingRetry } from '@/features/chat/turn-control/pendingRetryProjection'
import { useI18n } from '@/i18n/I18nProvider'
import { useTurnNoticeText } from './useTurnNoticeText'
import './ProviderActivity.css'

interface NoticeProps {
  failure: TurnErrorSummary | ProviderIncompletePresentation
  sessionId?: string
  canRetry: boolean
  heading: string
  description?: string
  guidance?: string
  settings?: { provider?: string; tab: 'credentials' | 'quota'; label: string }
}

export function TurnFailureNotice(props: NoticeProps) {
  // Switching a message must also dismiss its popover and forget its local dispatch failure.
  const { failure, sessionId } = props
  const key = JSON.stringify([sessionId, failure.messageId, ...('source' in failure
    ? [failure.code, failure.occurredAt] : [failure.kind, failure.reason])])
  return <NoticeContent key={key} {...props} />
}

function NoticeContent({ failure, sessionId, canRetry, heading, description, guidance, settings }: NoticeProps) {
  const { t } = useI18n()
  const text = useTurnNoticeText()
  const [pending, setPending] = useState<'manual' | 'error_recover'>()
  const [retryFailure, setRetryFailure] = useState<string>()
  const busy = useRef(false)
  const fee = useId()
  const { messageId, retryCheckpointId, hasCompletedToolSteps } = failure
  const kind = 'source' in failure ? undefined : failure.kind ?? 'request'
  const stopped = kind === 'stopped'
  const code = 'source' in failure ? failure.code : failure.reason
  const canContinue = canRetry && !failure.continuationUnavailable && Boolean(sessionId && messageId)
  const retryVisible = canContinue && Boolean(retryCheckpointId)
  const resumeVisible = canContinue && (!retryCheckpointId || hasCompletedToolSteps)
  const retryError = retryFailure ?? failure.retryError
  const details = [...new Set([code, failure.message, retryError].filter(Boolean))].join('\n')
  const offerExport = !stopped && !('source' in failure && /_(?:cancelled|aborted)$/u.test(code))
  const Icon = stopped ? CircleStop : CircleAlert

  const retry = async (continuationReason: 'error_recover' | 'manual') => {
    if (busy.current || !canContinue || !sessionId || !messageId) return
    busy.current = true
    setPending(continuationReason)
    setRetryFailure(undefined)
    beginPendingRetry(sessionId, messageId)
    try {
      if (typeof window.workbench?.continueChat !== 'function') throw new Error(t('prototype.chat.searchRetryUnavailable'))
      await continueChatMessage(sessionId, messageId, { continuationReason, waitFor: 'admission' })
      admitPendingRetry(sessionId, messageId)
    } catch (reason) {
      clearPendingRetry(sessionId, messageId)
      setRetryFailure((reason instanceof Error ? reason.message : String(reason)) || t('prototype.chat.searchRetryUnavailable'))
    } finally {
      busy.current = false
      setPending(undefined)
    }
  }

  return <aside className="provider-incomplete" data-failure-kind={kind}>
    <div className="provider-incomplete__head">
      <div role={kind ? 'status' : 'alert'} data-error-source={'source' in failure ? failure.source : undefined}
        data-error-code={kind ? undefined : code}>
        <strong><Icon size={15} aria-hidden="true" />{heading}</strong>
        {description && <p>{description}</p>}
      </div>
      {(!stopped || retryError) && <DetailPopover title={t('prototype.chat.turnFailureDiagnostics')}
        label={<><FileText size={14} aria-hidden="true" />{text('诊断')}</>}>
        {guidance && <p className="provider-incomplete__guidance">{guidance}</p>}
        <pre className="provider-incomplete__reason">{details}</pre>
        <div className="provider-incomplete__tools">
          <DetailCopyButton text={details} label={text('复制原因')} />
          {offerExport && <DiagnosticExportButton target={{
            kind: 'turn', sessionId, messageId,
            ...('source' in failure && { httpStatus: Number(code.match(/_http_([45]\d\d)$/u)?.[1]) || undefined }),
          }} />}
        </div>
      </DetailPopover>}
    </div>
    {(settings || canContinue) && <div className="provider-incomplete__retry">
      {settings && <button type="button" data-hbs-tooltip={t('prototype.chat.openProviderSettings')} onClick={() => {
        const query = new URLSearchParams({ section: 'exec' })
        if (settings.provider) { query.set('provider', settings.provider); query.set('channelTab', settings.tab) }
        window.location.hash = `#/agent?${query}`
      }}>{settings.label}</button>}
      {resumeVisible && <button type="button" aria-describedby={fee} disabled={!!pending} onClick={() => void retry('manual')}
        data-hbs-tooltip={hasCompletedToolSteps ? text('保留已完成的步骤，继续本轮任务') : undefined}>
        {pending === 'manual' ? t('prototype.chat.searchRetryPending') : t('prototype.chat.continueInterrupted')}
      </button>}
      {retryVisible && <button type="button" aria-describedby={fee} disabled={!!pending} onClick={() => void retry('error_recover')}
        data-hbs-tooltip={text('从失败步骤重新请求模型')}>
        {t(pending === 'error_recover' ? 'prototype.chat.searchRetryPending' : 'prototype.chat.searchRetry')}
      </button>}
      {canContinue && <span id={fee}>{text('可能产生额外费用')}</span>}
    </div>}
    {retryError && <p className="provider-incomplete__retry-error" role="alert">{text('未能发起重试')}</p>}
  </aside>
}
