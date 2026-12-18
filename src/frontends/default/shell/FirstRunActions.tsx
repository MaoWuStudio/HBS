// SPDX-License-Identifier: MPL-2.0
import { ChevronLeft } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'

export function FirstRunActions({ label, disabled, busy, onBack, onSkip }: {
  label: string
  disabled: boolean
  busy: boolean
  onBack: () => void
  onSkip?: () => void
}) {
  const { t } = useI18n()
  return <div className="first-run-actions">
    <button type="button" className="first-run-link first-run-actions__back" disabled={busy} onClick={onBack}>
      <ChevronLeft size={14} aria-hidden="true" />{t('welcome.back')}
    </button>
    <button type="submit" className="first-run-welcome__start" disabled={disabled || busy}>{label}</button>
    {onSkip && <button type="button" className="first-run-link first-run-actions__skip" disabled={busy} onClick={onSkip}>{t('welcome.later')}</button>}
  </div>
}
