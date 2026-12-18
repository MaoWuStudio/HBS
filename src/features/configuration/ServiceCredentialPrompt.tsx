// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import type { ServiceCredentialPrompt as Prompt } from '@shared/contracts/serviceConnections'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import './serviceConnections.css'

export function ServiceCredentialPrompt() {
  const [prompts, setPrompts] = useState<Prompt[]>([])
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const prompt = prompts[0], text = usePrototypeText()
  const modal = usePrototypeModalFocus(Boolean(prompt))
  useNativeSurfaceOverlay(Boolean(prompt))
  useEffect(() => {
    const stopPrompt = window.workbench?.onServiceCredentialPrompt?.(next => setPrompts(current => [...current.filter(item => item.requestId !== next.requestId), next]))
    const stopClosed = window.workbench?.onServiceCredentialClosed?.(id => setPrompts(current => current.filter(item => item.requestId !== id)))
    window.workbench?.setServiceCredentialReady?.(true)
    return () => { window.workbench?.setServiceCredentialReady?.(false); stopPrompt?.(); stopClosed?.() }
  }, [])
  useEffect(() => { setValue(''); setBusy(false) }, [prompt?.requestId])
  if (!prompt) return null
  const reply = async (cancelled = false) => {
    setBusy(true)
    try {
      if (await window.workbench.respondServiceCredential({ requestId: prompt.requestId, ...(cancelled ? { cancelled: true } : { value }) })) {
        setValue(''); setPrompts(current => current.filter(item => item.requestId !== prompt.requestId))
      }
    } finally { setBusy(false) }
  }
  return <div className="hbs-service-backdrop hbs-service-secret" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); void reply(true) } }}>
    <div className="hbs-service-dialog hbs-service-secret-dialog" ref={modal.rootRef} onKeyDownCapture={modal.onKeyDownCapture} onKeyDown={modal.onKeyDown} tabIndex={-1} role="dialog" aria-modal="true" aria-label={text(prompt.title)}><form onSubmit={event => { event.preventDefault(); void reply() }}>
      <h2>{text(prompt.title)}</h2><p>{prompt.destination}</p>
      <p className="hbs-service-hint">{text('密钥直接交给应用保存，不会发送到模型或写入聊天记录。')}</p>
      <label>{text('密钥')}<input autoFocus type="password" autoComplete="off" spellCheck={false} value={value} onChange={event => setValue(event.target.value)} disabled={busy} /></label>
      <div className="hbs-service-actions"><button type="button" ref={modal.closeRef} onClick={() => { void reply(true) }} disabled={busy}>{text('取消')}</button><button type="submit" disabled={busy || !value}>{text('保存')}</button></div>
    </form></div>
  </div>
}
