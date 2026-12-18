// SPDX-License-Identifier: MPL-2.0
import { useId, useRef, useState } from 'react'
import { ClipboardPaste, FileUp } from 'lucide-react'
import { resolveAutoChannelProtocolMode } from '@shared/providers/openaiProtocol'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { parseChannelImport, type ChannelImport } from './channelImport'
import './ChannelImportDialog.css'

export function ChannelImportDialog({ replace, onApply, onClose }: {
  replace: boolean
  onApply: (value: ChannelImport) => void
  onClose: () => void
}) {
  const { t } = useI18n(), text = usePrototypeText()
  const title = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const paste = useRef<HTMLButtonElement>(null)
  const revision = useRef(0)
  const [preview, setPreview] = useState<ChannelImport>()
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  useNativeDialog(dialog, { onDismiss: onClose, initialFocus: paste })

  const read = async (source: () => Promise<string>) => {
    const request = ++revision.current
    setReading(true)
    setPreview(undefined)
    setError('')
    try {
      const raw = await source()
      if (request !== revision.current || !dialog.current) return
      const result = parseChannelImport(raw)
      if ('value' in result) setPreview(result.value)
      else setError(t(`prototype.channel.import.${result.error}`))
    } catch {
      if (request === revision.current) setError(t('prototype.channel.import.readError'))
    } finally {
      if (request === revision.current) setReading(false)
    }
  }

  const protocolNames = {
    chat_completions: 'OpenAI Chat Completions', responses: 'OpenAI Responses',
    anthropic_messages: 'Anthropic Messages', google_generate_content: 'Google Gemini (generateContent)',
    by_model: t('prototype.channel.protocolByModel'),
  }
  return <dialog className="hbs-channel-import" ref={dialog} aria-labelledby={title}
    onPaste={event => {
      event.preventDefault()
      event.stopPropagation()
      const value = event.clipboardData.getData('text/plain')
      void read(async () => value)
    }}>
    <h3 id={title}>{t('prototype.channel.import.title')}</h3>
    <p>{t('prototype.channel.import.formats')}</p>
    <div className="hbs-channel__actions">
      <button type="button" className="hbs-channel__button" ref={paste} onClick={() => void read(() => navigator.clipboard.readText())}>
        <ClipboardPaste size={14} aria-hidden="true" />{t('prototype.channel.import.paste')}
      </button>
      <button type="button" className="hbs-channel__button" onClick={() => picker.current?.click()}>
        <FileUp size={14} aria-hidden="true" />{t('prototype.channel.import.file')}
      </button>
      <input hidden type="file" ref={picker} accept=".txt,.json,.toml,.env,text/plain,application/json" onChange={event => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (file) void read(() => file.text())
      }} />
    </div>
    <div aria-live="polite" aria-busy={reading}>
      {error && <p role="alert">{error}</p>}
      {preview && <>
        <dl>
          <dt>{text('渠道名称')}</dt><dd>{preview.name}</dd>
          <dt>{text('服务地址')}</dt><dd dir="ltr">{preview.baseUrl}</dd>
          <dt>{t('prototype.channel.protocol')}</dt>
          <dd>{preview.protocol === 'auto'
            ? t('prototype.channel.protocolAutoResolved', { protocol: protocolNames[resolveAutoChannelProtocolMode('custom', preview.baseUrl)] })
            : protocolNames[preview.protocol]}</dd>
          {preview.model && <><dt>{t('prototype.channel.import.model')}</dt><dd>{preview.model}</dd></>}
          <dt>{text('API 密钥')}</dt>
          <dd>{preview.apiKey ? '••••••••' : t('prototype.channel.import.noKey')}</dd>
        </dl>
        <p>{t(replace ? 'prototype.channel.import.replace' : 'prototype.channel.import.review')}</p>
      </>}
    </div>
    <footer className="hbs-channel__actions">
      <button type="button" className="hbs-channel__button" onClick={onClose}>{text('取消')}</button>
      <button type="button" className="hbs-channel__button hbs-channel__button--primary" disabled={!preview || reading}
        onClick={() => { if (preview) onApply(preview) }}>
        {t(replace ? 'prototype.channel.import.replaceDraft' : 'prototype.channel.import.apply')}
      </button>
    </footer>
  </dialog>
}
