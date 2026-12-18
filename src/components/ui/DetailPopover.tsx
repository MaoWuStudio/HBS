// SPDX-License-Identifier: MPL-2.0
import { useId, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { AnchoredPopup } from './AnchoredPopup'
import { CopyButton } from './CopyButton'
import './DetailPopover.css'

interface DetailPopoverProps {
  title: string
  label: ReactNode
  triggerClassName?: string
  triggerLabel?: string
  children: ReactNode
}

/** Keep details inside their owner (including native dialogs), out of the layout flow. */
export function DetailPopover({ title, label, triggerClassName, triggerLabel, children }: DetailPopoverProps) {
  const { t } = useI18n()
  const id = useId()
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const close = () => {
    setAnchor(null)
    if (anchor?.isConnected) anchor.focus({ preventScroll: true })
  }
  return <>
    <button type="button" className={`hbs-detail-trigger ${triggerClassName ?? ''}`} aria-label={triggerLabel}
      aria-haspopup="dialog" aria-expanded={!!anchor} aria-controls={anchor ? id : undefined}
      onClick={event => {
        event.stopPropagation()
        setAnchor(anchor ? null : event.currentTarget)
      }}>{label}</button>
    {anchor && <AnchoredPopup id={id} className="hbs-detail-popover" role="dialog" aria-label={title}
      anchor={anchor} align="end" style={{ width: 380 }} initialFocus=".hbs-detail-close"
      onDismiss={() => setAnchor(null)} onEscape={close} onClick={event => event.stopPropagation()}>
      <div className="hbs-detail-heading">
        <b>{title}</b>
        <button type="button" className="hbs-detail-icon hbs-detail-close" aria-label={t('toast.close')} onClick={close}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <div className="hbs-detail-content">{children}</div>
    </AnchoredPopup>}
  </>
}

export function DetailCopyButton({ text, label }: { text: string; label: string }) {
  return <CopyButton text={text} label={label} className="hbs-detail-icon" />
}
