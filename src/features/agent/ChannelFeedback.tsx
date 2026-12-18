// SPDX-License-Identifier: MPL-2.0
import type { ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import type { ProviderConnectionTestResult } from '@shared/providers/providerModelCatalog'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { channelDiagnosis } from './channelDiagnosis'

export function ChannelCopy({ value, label }: { value: string; label: string }) {
  const { t } = useI18n()
  const { copy, copied } = useCopyFeedback(value)
  const name = copied ? t('messageList.copied') : label
  return <button className="hbs-channel__icon" type="button" aria-label={name} data-hbs-tooltip={name}
    onClick={() => {
      void copy(() => navigator.clipboard.writeText(value))
        .catch(() => useWorkbenchStore.getState().addToast({ message: t('messageList.action.copyFailed'), type: 'error' }))
    }}>
    {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
  </button>
}

export function ChannelError({ message, children }: { message: string; children?: ReactNode }) {
  const text = usePrototypeText()
  return <div className="hbs-channel__notice hbs-channel__notice--error">
    <div className="hbs-channel__feedback">
      <span role="alert" tabIndex={0}>{message}</span>
      <ChannelCopy value={message} label={text('复制错误详情')} />
    </div>
    <ChannelAdvice message={message}>{children}</ChannelAdvice>
  </div>
}

export function ChannelAdvice({ message, children }: { message: string; children?: ReactNode }) {
  const { t } = useI18n()
  const advice = channelDiagnosis(message)
  if (!advice) return null
  return <div className="hbs-channel__actions" role="status">
    <span>{t(`prototype.channel.diagnosis.${advice}`)}</span>
    {children}
  </div>
}

export function ChannelTestButton({ testing, result, disabled, onTest }: {
  testing: boolean; result: ProviderConnectionTestResult | null; disabled: boolean; onTest: () => void
}) {
  const { t } = useI18n()
  const text = usePrototypeText()
  const outcome = testing ? 'testing' : !result ? undefined : result.status === 'not_verified' ? 'unverified'
    : !result.success ? 'failure' : result.modelCount === 0 ? 'empty' : 'success'
  const label = outcome === 'success' && result?.modelCount !== undefined ? 'catalog' : outcome
  return <button type="button" className="hbs-channel__button hbs-channel__test" aria-live="polite" aria-busy={testing}
    data-outcome={outcome} aria-description={result?.message} data-hbs-tooltip={result?.message}
    disabled={disabled || testing} onClick={onTest}>
    {outcome === 'success' && <Check size={14} aria-hidden="true" />}
    {!label ? text('测试连接') : label === 'failure' ? text('重试连接') : t(`prototype.channel.connection.${label}`)}
  </button>
}

export function ConnectionFailure({ result, onCredentials, onEndpoint }: {
  result: ProviderConnectionTestResult | null; onCredentials?: () => void; onEndpoint?: () => void
}) {
  const { t } = useI18n()
  const text = usePrototypeText()
  if (!result) return null
  if (result.status === 'not_verified' || (result.success && result.modelCount === 0)) {
    return <div role="status" className="hbs-channel__notice">
      {t(result.status === 'not_verified' ? 'prototype.channel.diagnosis.reference' : 'prototype.channel.diagnosis.empty')}
    </div>
  }
  if (result.success) return null
  const advice = channelDiagnosis(result.message)
  const endpoint = advice === 'address' || advice === 'path' || advice === 'dns' || advice === 'catalog' || advice === 'refused'
  const credentials = advice === 'auth' || advice === 'permission' || advice === 'missing'
  return <ChannelError message={result.message || t('prototype.channel.connection.failure')}>
    {endpoint && onEndpoint && <button className="hbs-channel__link" type="button" onClick={onEndpoint}>{text('检查服务地址')}</button>}
    {credentials && onCredentials && <button className="hbs-channel__link" type="button" onClick={onCredentials}>{text('检查凭据')}</button>}
  </ChannelError>
}
