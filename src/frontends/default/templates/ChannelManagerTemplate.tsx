// SPDX-License-Identifier: MPL-2.0
import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowLeft, ImagePlus, Pencil, X } from 'lucide-react'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { providerReferenceIcon } from '@/features/content/referenceIconAssets'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import './ChannelManagerTemplate.css'

export type ChannelManagerTab = 'info' | 'credentials' | 'catalog' | 'quota'
const tabs: [ChannelManagerTab, string][] = [['info', '渠道信息'], ['credentials', '身份与凭据'], ['catalog', '模型目录'], ['quota', '额度与账务']]

/** Maintained React layout of the r55c channel manager. */
export function ChannelManagerTemplate({ provider, title, subtitle, tab, onTab, onClose, onBack, customIcon, onPickIcon, onResetIcon, iconDisabled, headerAction, headerStatus, children, footer }: {
  provider: string; title: string; subtitle: string; tab: ChannelManagerTab
  onTab: (tab: ChannelManagerTab) => void; onClose: () => void; onBack?: () => void
  customIcon?: string | null; onPickIcon?: (file: File) => void; onResetIcon?: () => void; iconDisabled?: boolean
  headerAction?: ReactNode; headerStatus?: string; children: ReactNode; footer?: ReactNode
}) {
  const text = usePrototypeText()
  const modal = usePrototypeModalFocus(true)
  const offsets = useRef(new Map<string, number>())
  const iconInputRef = useRef<HTMLInputElement>(null)
  const page = onBack ? 'detail' : tab
  const hasBuiltinIcon = Boolean(providerReferenceIcon(provider))
  const hasCustomIcon = Boolean(customIcon)
  const fallbackChar = Array.from(title.trim())[0]
  useLayoutEffect(() => {
    const root = modal.rootRef.current
    if (!root) return
    // Center once per viewport. Later content changes can only grow downwards.
    const center = () => {
      root.style.removeProperty('--channel-top')
      const height = root.getBoundingClientRect().height
      root.style.setProperty('--channel-top', `${(window.innerHeight - height) / 2}px`)
    }
    center()
    window.addEventListener('resize', center)
    return () => window.removeEventListener('resize', center)
  }, [modal.rootRef])
  const bodyRef = useCallback((body: HTMLDivElement | null) => {
    if (!body || page === 'detail') return
    body.scrollTop = offsets.current.get(page) ?? 0
    return () => { offsets.current.set(page, body.scrollTop) }
  }, [page])
  const onTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = tabs.findIndex(([id]) => id === tab)
    if (currentIndex < 0) return
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabs.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex < 0) return
    event.preventDefault()
    const [nextId] = tabs[nextIndex]
    onTab(nextId)
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    const nextButton = buttons[nextIndex]
    nextButton?.focus()
    nextButton?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }
  return <>
    <div className="hbs-channel-backdrop" aria-hidden="true" onClick={onClose} />
    <div className="hbs-channel hbs-channel--manager" role="dialog" aria-modal="true" aria-label={text('渠道管理')} data-screen-label="渠道管理" ref={modal.rootRef} tabIndex={-1} onKeyDown={modal.onKeyDown} onKeyDownCapture={modal.onKeyDownCapture}>
      <header className="hbs-channel__header">
        {onBack && <button type="button" className="hbs-channel__icon" aria-label={text('返回渠道管理')} onClick={onBack}><ArrowLeft size={14} /></button>}
        {onPickIcon ? <span className="hbs-channel__mark-wrap">
          <button type="button" className="hbs-channel__mark hbs-channel__mark--editable" data-has-custom-icon={hasCustomIcon || undefined} disabled={iconDisabled}
            aria-label={text(hasCustomIcon ? '更换渠道图标' : '上传渠道图标')}
            data-hbs-tooltip={text(hasCustomIcon ? '点击更换渠道图标' : '点击替换渠道图标')}
            onClick={() => iconInputRef.current?.click()}>
            {hasCustomIcon || hasBuiltinIcon
              ? <ProviderIcon provider={provider} customIcon={customIcon} variant="color" size={hasCustomIcon ? 26 : 20} />
              : <ImagePlus size={14} aria-hidden="true" className="hbs-channel__mark-empty" />}
            <span className="hbs-channel__mark-hover" aria-hidden="true"><Pencil size={11} /></span>
          </button>
          {hasCustomIcon && onResetIcon && <button type="button" className="hbs-channel__mark-reset" disabled={iconDisabled}
            aria-label={text('恢复默认图标')} data-hbs-tooltip={text('恢复默认图标')} onClick={onResetIcon}><X size={9} aria-hidden="true" /></button>}
        </span> : <span className="hbs-channel__mark"><ProviderIcon provider={provider} customIcon={customIcon} variant="color" size={hasCustomIcon ? 26 : 20} fallback={fallbackChar} /></span>}
        <div className="hbs-channel__heading">
          <strong>{title}</strong>
          {headerStatus ? <span role="status" data-hbs-tooltip={headerStatus}>{headerStatus}</span> : <span>{subtitle}</span>}
        </div>
        {!onBack && headerAction}
        <button type="button" className="hbs-channel__icon" aria-label={text('关闭')} onClick={onClose} ref={modal.closeRef}><X size={14} /></button>
      </header>
      {!onBack && <div className="hbs-channel__tabs" role="tablist" aria-label={text('渠道管理')} onKeyDown={onTabListKeyDown}>
        {tabs.map(([id, label]) => <button key={id} id={`channel-tab-${id}`} type="button" role="tab" aria-controls="channel-panel" tabIndex={tab === id ? 0 : -1} aria-selected={tab === id} onClick={() => onTab(id)}>{text(label)}</button>)}
      </div>}
      <div className="hbs-channel__body" ref={bodyRef} key={page} id="channel-panel" role={onBack ? undefined : 'tabpanel'} aria-labelledby={onBack ? undefined : `channel-tab-${tab}`}>{children}</div>
      {footer && <footer className="hbs-channel__footer">{footer}</footer>}
      {onPickIcon && <input ref={iconInputRef} className="hbs-channel__file-input" type="file" accept="image/*" tabIndex={-1} aria-hidden="true" disabled={iconDisabled}
        onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) onPickIcon(file)
        }} />}
    </div>
  </>
}
