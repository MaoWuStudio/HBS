// SPDX-License-Identifier: MPL-2.0
import type { ProviderRecoveryState } from '@shared/providers/providerRecovery'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { useI18n } from '@/i18n/I18nProvider'

export function RetryReason({ recovery }: { recovery?: ProviderRecoveryState | null }) {
  const { t } = useI18n()
  const hint = [...new Set([recovery?.code?.trim(), recovery?.message?.trim()].filter(Boolean))].join(' · ')
  return hint ? <span className="prototype-retry-reason">
    <FieldInfo label={t('prototype.chat.activityRetryReason')} hint={hint} />
  </span> : null
}
