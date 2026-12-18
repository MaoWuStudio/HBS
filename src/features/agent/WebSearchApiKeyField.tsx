// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Eye, EyeOff } from 'lucide-react'
import type { WebSearchProviderId } from '@shared/chat/workbenchProtocol'
import { useI18n } from '@/i18n/I18nProvider'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import './WebSearchApiKeyField.css'

export function WebSearchApiKeyField({ providerId, configured, value, disabled, onChange }: {
  providerId: WebSearchProviderId
  configured: boolean | null
  value: string
  disabled?: boolean
  onChange: (value: string) => void
}) {
  const { t } = useI18n()
  const { copied, copy } = useCopyFeedback(`${providerId}:${value}`)
  const [visible, setVisible] = useState(false)
  const [savedValue, setSavedValue] = useState('')
  const [reading, setReading] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const generation = useRef(0)
  useEffect(() => () => { generation.current += 1 }, [])

  const canRead = (Boolean(value.trim()) || configured !== false) && providerId !== 'disabled'
  const perform = async (action: 'show' | 'copy') => {
    if (action === 'show' && visible) {
      generation.current += 1
      setVisible(false)
      setSavedValue('')
      setFeedback(null)
      return
    }
    const version = ++generation.current
    setFeedback(null)
    setReading(true)
    try {
      const key = value.trim() || savedValue || (providerId !== 'disabled'
        ? await window.workbench.readWebSearchApiKey(providerId)
        : null)
      if (generation.current !== version) return
      if (!key) {
        setFeedback(t('settings.webSearchKeyUnavailable'))
        return
      }
      if (action === 'copy') {
        await copy(() => navigator.clipboard.writeText(key))
      } else {
        if (!value.trim()) setSavedValue(key)
        setVisible(true)
      }
    } catch {
      if (generation.current === version) setFeedback(t(action === 'copy'
        ? 'apiConfig.toast.keyCopyFailed' : 'settings.webSearchKeyReadFailed'))
    } finally {
      if (generation.current === version) setReading(false)
    }
  }

  return <span className="hbs-web-search-key">
    <span className="hbs-web-search-key__controls">
      <input
        aria-label={t('apiConfig.apiKeyLabel')}
        type={visible ? 'text' : 'password'}
        autoComplete="off" spellCheck={false} disabled={disabled}
        value={value || (visible ? savedValue : '')}
        placeholder={configured ? '••••••••' : t('settings.webSearchKeyPlaceholder')}
        onChange={(event) => {
          generation.current += 1
          setReading(false)
          setSavedValue('')
          setFeedback(null)
          onChange(event.target.value)
        }}
      />
      <button type="button" disabled={disabled || reading || !canRead}
        aria-label={t(visible ? 'apiConfig.hideApiKey' : 'apiConfig.showApiKey')}
        aria-pressed={visible} onClick={() => { void perform('show') }}>
        {visible ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
      <button type="button" disabled={disabled || reading || !canRead}
        aria-label={t(copied ? 'messageList.copied' : 'apiConfig.copyKey')} data-hbs-tooltip={t(copied ? 'messageList.copied' : 'apiConfig.copyKey')} data-copied={copied ? '' : undefined} onClick={() => { void perform('copy') }}>
        {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
      </button>
    </span>
    {feedback && <span role="status" className="hbs-web-search-key__feedback">{feedback}</span>}
  </span>
}
