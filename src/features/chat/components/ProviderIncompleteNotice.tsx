// SPDX-License-Identifier: MPL-2.0
import type { ProviderIncompletePresentation } from '@/features/chat/activity/providerActivityPresentation'
import { useI18n } from '@/i18n/I18nProvider'
import { providerCorrection } from './providerCorrection'
import { TurnFailureNotice } from './TurnFailureNotice'
import { useTurnNoticeText } from './useTurnNoticeText'

export function ProviderIncompleteNotice({ incomplete, sessionId, canRetry = false }: {
  incomplete: ProviderIncompletePresentation
  sessionId?: string
  canRetry?: boolean
}) {
  const { t } = useI18n()
  const text = useTurnNoticeText()
  const kind = incomplete.kind ?? 'request'
  const props = { failure: incomplete, sessionId, canRetry }
  if (kind === 'stopped') return <TurnFailureNotice {...props} heading={t('prototype.chat.responseStopped')} />
  if (kind === 'persistence') {
    return <TurnFailureNotice {...props} canRetry={false} heading={t('prototype.chat.turnRecordIncomplete')}
      description={text('回复仍可复制。重新生成无法补存记录。')} guidance={t('prototype.chat.turnRecordIncompleteDetail')} />
  }
  if (kind === 'search') return <TurnFailureNotice {...props} heading={t('prototype.chat.searchIncomplete')} guidance={t('prototype.chat.searchIncompleteRetained')} />
  if (incomplete.reason === 'provider_activity_interrupted' && incomplete.message === 'The process stopped before the Provider request completed.') {
    return <TurnFailureNotice {...props} heading={t('prototype.chat.processInterrupted')} description={t('prototype.chat.processInterruptedDetail')} />
  }
  // Core prefixes an interrupted provider activity with [errorCode]. Use it only
  // for display, never to infer retry eligibility or a channel to navigate to.
  const code = incomplete.reason === 'provider_activity_interrupted'
    ? incomplete.message?.match(/^\[([a-z0-9_]+)\](?:\s|$)/u)?.[1] : undefined
  if (code === 'connection_reset' || code?.endsWith('_stream_early_eof')) {
    return <TurnFailureNotice {...props} heading={text('连接中断，回复未完成')} guidance={t('prototype.chat.requestIncompleteRetained')} />
  }
  const correction = code && /_http_(401|429)$/u.test(code) && providerCorrection({ code })
  if (correction) return <TurnFailureNotice {...props} heading={text(correction.heading)} guidance={t(correction.hint)} />
  return <TurnFailureNotice {...props} heading={t('prototype.chat.requestIncomplete')} guidance={t('prototype.chat.requestIncompleteRetained')} />
}
