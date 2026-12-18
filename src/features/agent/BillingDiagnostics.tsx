// SPDX-License-Identifier: MPL-2.0
import { useRef, useState } from 'react'
import { X } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { ChannelCopy } from './ChannelFeedback'
import './billingDiagnostics.css'

// Display only the browser adapters' technical fields. Never copy URL paths, page text,
// credentials, account labels, organization IDs or arbitrary error strings.
function diagnosticFields(value?: string) {
  return (value ?? '').split(/[;|]/u).map(field => field.trim()).flatMap(field => {
    const match = /^(blocked_origin|origin)=(.+)$/u.exec(field)
    if (match) {
      if (/^(?:invalid_url|unknown|blank_or_non_web|null)$/u.test(match[2])) return [field]
      try {
        const url = new URL(match[2])
        return ['http:', 'https:'].includes(url.protocol) ? [match[1] + '=' + url.origin] : []
      } catch { return [] }
    }
    if (/^(?:http=\d{3}|net_error=-?\d+|resource=[a-zA-Z]+|renderer_exit=[a-z-]+|ERR_[A-Z_]+)$/u.test(field)) return [field]
    if (/^(?:(?:project|organization|balance_label|balance_amount)_count=\d+|TypeError|ReferenceError|SyntaxError)$/u.test(field)) return [field]
    return ['renderer_unresponsive', 'page_read_timeout', 'network_error', 'page_script_error', 'unrelated_origin',
      'not_billing_overview', 'balance_amount_missing'].includes(field) ? [field] : []
  })
}

export function BillingDiagnostics({ error, diagnostic, observed }: { error?: string; diagnostic?: string; observed?: string }) {
  const text = usePrototypeText()
  const [expanded, setExpanded] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const code = error && /^(?:google_billing|openai_balance)_[a-z_]+$/u.test(error) ? error : null
  const fields = diagnosticFields(diagnostic)
  if (!code && !fields.length) return null
  const lines = [code, ...new Set(fields), observed && text('上次更新 {{time}}', { time: observed })].filter(Boolean).join('\n')
  return <div className="hbs-billing-diagnostics">
    <button type="button" className="hbs-channel__link" ref={trigger} aria-haspopup="dialog"
      aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{text('诊断详情')}</button>
    {expanded && <AnchoredPopup align="end" role="dialog" className="hbs-billing-inspector"
      style={{ width: 345 }} aria-label={text('诊断详情')} onDismiss={() => setExpanded(false)} initialFocus="button[data-close]">
      <header>
        <strong>{text('诊断详情')}</strong>
        <ChannelCopy label={text('复制错误详情')} value={lines} />
        <button type="button" data-close className="hbs-channel__icon" aria-label={text('关闭')}
          onClick={() => { setExpanded(false); trigger.current?.focus() }}><X size={14} aria-hidden="true" /></button>
      </header>
      <code>{lines}</code>
    </AnchoredPopup>}
  </div>
}
