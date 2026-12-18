// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { CircleAlert } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import './ChannelInfoTooltip.css'

export function ChannelInfoTooltip({ label, content, wide = false }: {
  label: string
  content: ReactNode
  wide?: boolean
}) {
  const [pinned, setPinned] = useState(false)
  const [hovered, setHovered] = useState(false)
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const popoverId = useId()
  const open = pinned || hovered

  useEffect(() => {
    if (!pinned) return
    const handlePointerDown = (event: PointerEvent) => {
      if (wrapRef.current?.contains(event.target as Node | null)) return
      setPinned(false)
      setHovered(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPinned(false)
        setHovered(false)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [pinned])

  return <span
    ref={wrapRef}
    className="hbs-info-tip"
    onPointerEnter={() => setHovered(true)}
    onPointerLeave={() => setHovered(false)}
    onMouseEnter={() => setHovered(true)}
    onMouseLeave={() => setHovered(false)}
  >
    <button
      type="button"
      className="hbs-info-tip__trigger"
      aria-label={label}
      aria-expanded={open}
      aria-controls={open ? popoverId : undefined}
      aria-describedby={open ? popoverId : undefined}
      onFocus={() => setHovered(true)}
      onBlur={(event) => {
        if (!wrapRef.current?.contains(event.relatedTarget as Node | null)) {
          setHovered(false)
        }
      }}
      onClick={() => setPinned((prev) => {
        const next = !prev
        if (!next) setHovered(false)
        return next
      })}
    >
      <CircleAlert size={13} aria-hidden="true" />
    </button>
    {open && <span
      id={popoverId}
      role="tooltip"
      className={wide ? 'hbs-info-tip__popover hbs-info-tip__popover--wide' : 'hbs-info-tip__popover'}
    >
      {content}
    </span>}
  </span>
}

export function ApiProtocolInfoTooltip() {
  const { t } = useI18n()
  return (
    <ChannelInfoTooltip
      label={t('prototype.channel.protocolInfoLabel')}
      wide
      content={
        <div className="hbs-channel__protocol-guide">
          <p><strong>Chat Completions</strong>：{t('prototype.channel.protocolInfoChatCompletions')}</p>
          <p><strong>Responses</strong>：{t('prototype.channel.protocolInfoResponses')}</p>
          <p><strong>{t('prototype.channel.protocolByModel')}</strong>：{t('prototype.channel.protocolInfoByModel')}</p>
          <p className="hbs-channel__protocol-title">{t('prototype.channel.protocolInfoAllowlistTitle')}</p>
          <ul>
            <li>{t('prototype.channel.protocolInfoAllowlistOpenAI')}</li>
            <li>{t('prototype.channel.protocolInfoAllowlistDeepSeek')}</li>
            <li>{t('prototype.channel.protocolInfoAllowlistQwen')}</li>
            <li>{t('prototype.channel.protocolInfoAllowlistMoonshot')}</li>
            <li>{t('prototype.channel.protocolInfoAllowlistZhipu')}</li>
          </ul>
          <p className="hbs-channel__protocol-note">{t('prototype.channel.protocolInfoAllowlistNote')}</p>
          <p className="hbs-channel__protocol-note">{t('prototype.channel.protocolInfoModelOverride')}</p>
        </div>
      }
    />
  )
}
