// SPDX-License-Identifier: MPL-2.0
import { normalizeProviderImagePreparationMetadata } from '@shared/providers/messageMetadata'
import { useI18n } from '@/i18n/I18nProvider'

export function ImagePreparationNotice({ value }: { value: unknown }) {
  const { t } = useI18n()
  const prepared = normalizeProviderImagePreparationMetadata(value)
  if (!prepared) return null
  return <p role="note" style={{ color: 'var(--text-tertiary)', fontSize: '12px', margin: '8px 0' }}>
    {t('messageList.imagesPrepared', { count: prepared.count })}
  </p>
}
