// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { AlertTriangle, Check, Download, Loader2 } from 'lucide-react'
import type { DiagnosticTarget } from '@shared/contracts/diagnostics'
import { detectAppLocale, normalizeLocale, translate } from '@shared/i18n/core'
import './DiagnosticExportButton.css'

// The root error fallback can render outside both the workbench and i18n providers.
export function DiagnosticExportButton({ target, settings = false }: { target: DiagnosticTarget; settings?: boolean }) {
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  if (typeof window === 'undefined' || typeof window.workbench?.exportDiagnostics !== 'function') return null
  const locale = normalizeLocale(document.documentElement.lang) ?? detectAppLocale(navigator.languages ?? [navigator.language])
  const hint = translate(locale, target.kind === 'recent' ? 'diagnostics.export' : 'diagnostics.thisError')
  const caption = translate(locale, state === 'failed' ? 'diagnostics.failed'
    : state === 'saving' ? 'diagnostics.saving' : state === 'saved' ? 'diagnostics.saved'
      : settings ? 'diagnostics.export' : 'diagnostics.short')
  const Icon = state === 'saving' ? Loader2 : state === 'saved' ? Check : settings ? Download : AlertTriangle
  const save = async () => {
    if (state === 'saving') return
    setState('saving')
    try {
      const result = await window.workbench.exportDiagnostics(target)
      setState(result === 'cancelled' ? 'idle' : result)
    } catch { setState('failed') }
  }
  return <button type="button" className={settings ? 'hbs-storage-btn hbs-diagnostic-export' : 'hbs-diagnostic-export'}
    disabled={state === 'saving'} title={hint} aria-label={hint} data-state={state}
    onClick={event => { event.stopPropagation(); void save() }}>
    <Icon size={15} aria-hidden="true" />
    <span aria-live="polite">{caption}</span>
  </button>
}
