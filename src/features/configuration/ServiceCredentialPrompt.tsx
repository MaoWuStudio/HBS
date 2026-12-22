// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import type { ServiceCredentialPrompt as Prompt } from '@shared/contracts/serviceConnections'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { useAssistantHubHostState } from '@/features/extensions/assistantHubSessionState'
import './serviceConnections.css'

export function ServiceCredentialPrompt() {
  const [prompts, setPrompts] = useState<Prompt[]>([])
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const prompt = prompts[0], text = usePrototypeText()
  const assistantHubHost = useAssistantHubHostState()
  const modal = usePrototypeModalFocus(Boolean(prompt))
  useNativeSurfaceOverlay(Boolean(prompt), () => [modal.rootRef.current])
  useEffect(() => {
    const stopPrompt = window.workbench?.onServiceCredentialPrompt?.(next => setPrompts(current => [...current.filter(item => item.requestId !== next.requestId), next]))
    const stopClosed = window.workbench?.onServiceCredentialClosed?.(id => setPrompts(current => current.filter(item => item.requestId !== id)))
    window.workbench?.setServiceCredentialReady?.(true)
    return () => { window.workbench?.setServiceCredentialReady?.(false); stopPrompt?.(); stopClosed?.() }
  }, [])
  useEffect(() => { setValue(''); setBusy(false) }, [prompt?.requestId])
  if (!prompt) return null
  const isBrowserLogin = prompt.mode === 'browser_login'
  const composerBounds = assistantHubHost.composerViewportBounds
  const anchorStyle = composerBounds && (prompt.secretarySessionId || assistantHubHost.activeContactSessionId)
    ? { left: composerBounds.left, width: composerBounds.width, bottom: composerBounds.bottom + 12 }
    : undefined
  const reply = async (cancelled = false) => {
    setBusy(true)
    try {
      const payload = cancelled
        ? { requestId: prompt.requestId, cancelled: true as const }
        : isBrowserLogin
          ? { requestId: prompt.requestId, confirmed: true as const }
          : { requestId: prompt.requestId, value }
      if (await window.workbench.respondServiceCredential(payload)) {
        setValue(''); setPrompts(current => current.filter(item => item.requestId !== prompt.requestId))
      }
    } finally { setBusy(false) }
  }
  const openGuide = async (target: 'builtin' | 'external') => {
    if (!prompt.guideUrl) return
    setBusy(true)
    try {
      await window.workbench.respondServiceCredential({ requestId: prompt.requestId, openGuide: target })
    } finally { setBusy(false) }
  }
  return <div
    className={`hbs-service-floating-anchor hbs-service-secret${anchorStyle ? ' is-docked-composer' : ' is-centered-bottom'}`}
    style={anchorStyle}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); void reply(true) } }}
  >
    <div
      className="hbs-service-dialog hbs-service-secret-dialog is-floating-card"
      ref={modal.rootRef}
      onKeyDownCapture={modal.onKeyDownCapture}
      onKeyDown={modal.onKeyDown}
      tabIndex={-1}
      role="dialog"
      aria-label={text(prompt.title)}
    >
      <form onSubmit={event => { event.preventDefault(); void reply() }}>
        <div className="hbs-service-secret-head">
          <h2>{text(prompt.title)}</h2>
          <p className="hbs-service-destination">{prompt.destination}</p>
        </div>
        {prompt.instructions && <p className="hbs-service-instructions">{prompt.instructions}</p>}
        {prompt.guideUrl && <div className="hbs-service-guide-actions">
          {prompt.secretarySessionId ? <>
            <button type="button" className="hbs-service-guide-btn is-accent" disabled={busy} onClick={() => { void openGuide('builtin') }}>{prompt.guideLabel || 'Open in browser'}</button>
            <button type="button" className="hbs-service-guide-btn" disabled={busy} onClick={() => { void openGuide('external') }}>{prompt.externalGuideLabel || 'Open externally'}</button>
          </> : <button type="button" className="hbs-service-guide-btn is-accent" disabled={busy} onClick={() => { void openGuide('external') }}>{prompt.guideLabel || prompt.externalGuideLabel || 'Open link'}</button>}
        </div>}
        <p className="hbs-service-hint">{prompt.hint ?? text('密钥直接交给应用保存，不会发送到模型或写入聊天记录。')}</p>
        {!isBrowserLogin && <label>{prompt.secretLabel ?? text('密钥')}<input autoFocus type="password" autoComplete="off" spellCheck={false} placeholder={prompt.placeholder} value={value} onChange={event => setValue(event.target.value)} disabled={busy} /></label>}
        <div className="hbs-service-actions">
          <button type="button" ref={modal.closeRef} onClick={() => { void reply(true) }} disabled={busy}>{text('取消')}</button>
          <button type="submit" className="is-primary" disabled={busy || (!isBrowserLogin && !value)}>{prompt.submitLabel ?? text('保存')}</button>
        </div>
      </form>
    </div>
  </div>
}
