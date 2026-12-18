// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Pencil, Trash2 } from 'lucide-react'
import type { OpenAIBillingSettings } from '@shared/providers/openaiBilling'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { removeBillingConfirmation } from './openaiBillingConfirmations'

export function OpenAIBillingCredentialActions({ keyId, name, enabled, onEdit, onChanged }: {
  keyId: string; name: string; enabled: boolean; onEdit: () => void; onChanged: () => void
}) {
  const text = usePrototypeText(), [settings, setSettings] = useState<OpenAIBillingSettings>(), [busy, setBusy] = useState(false)
  const pending = useRef(false), sequence = useRef(0)
  const confirm = useScopedConfirmation({ keyId, name, enabled, settings, busy })
  const { copied, copy } = useCopyFeedback(`${keyId}:${settings?.revision ?? ''}`)
  useEffect(() => {
    if (!enabled) { setSettings(undefined); return }
    const read = async () => {
      const request = ++sequence.current
      try {
        const result = await window.workbench.openaiBilling({ action: 'read', keyId })
        if (request === sequence.current) setSettings(result)
      } catch {
        if (request === sequence.current) setSettings(undefined)
      }
    }
    void read()
    const stop = window.workbench.onProviderQuotasChanged?.(provider => { if (provider === 'openai') void read() })
    return () => { ++sequence.current; stop?.() }
  }, [keyId, enabled])
  const fail = () => useWorkbenchStore.getState().addToast({ type: 'error', message: text('账务密钥操作失败，请重新载入后重试。') })
  const copyKey = () => {
    if (!settings?.configured) return
    void copy(async () => { await window.workbench.openaiBilling({ action: 'copy', keyId, revision: settings.revision }) }).catch(fail)
  }
  const remove = async () => {
    if (!enabled || pending.current || !settings?.configured || settings.keyId !== keyId) return
    const ok = await confirm('remove', removeBillingConfirmation(text, name), latest =>
      latest.keyId === keyId && latest.name === name && latest.enabled && !latest.busy && !pending.current
      && latest.settings?.keyId === keyId && latest.settings.configured && latest.settings.revision === settings.revision)
    if (!ok) return
    pending.current = true; setBusy(true)
    try {
      const result = await window.workbench.openaiBilling({ action: 'remove', keyId, revision: settings.revision })
      // A balance refresh started before removal must not reinstate the old revision.
      ++sequence.current
      setSettings(result)
      onChanged()
    }
    catch { fail() }
    finally { pending.current = false; setBusy(false) }
  }
  const editLabel = text('编辑账务密钥'), copyLabel = text(copied ? '已复制账务密钥' : '复制账务密钥'), deleteLabel = text('删除账务密钥')
  return <div className="hbs-channel__section-head">
    <div><h3>{name}</h3>{enabled && settings?.maskedKey && <div className="hbs-channel__caption">Admin API key · {settings.maskedKey}</div>}</div>
    <div className="hbs-channel__key-actions">
      <button type="button" className="hbs-channel__icon" disabled={!enabled || busy} aria-label={`${editLabel} · ${name}`} data-hbs-tooltip={editLabel} onClick={onEdit}><Pencil size={15} aria-hidden="true" /></button>
      <button type="button" className="hbs-channel__icon" disabled={!enabled || busy || !settings?.configured} aria-label={`${copyLabel} · ${name}`} data-hbs-tooltip={copyLabel} data-copied={copied ? '' : undefined} onClick={copyKey}>{copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}</button>
      <button type="button" className="hbs-channel__icon hbs-channel__icon--danger" disabled={!enabled || busy || !settings?.configured} aria-label={`${deleteLabel} · ${name}`} data-hbs-tooltip={deleteLabel} onClick={() => { void remove() }}><Trash2 size={15} aria-hidden="true" /></button>
    </div>
  </div>
}
