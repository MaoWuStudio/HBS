// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { FieldInfo } from '@/components/ui/FieldInfo'
import type { ProjectMemorySelector, ProjectMemoryStatus } from '@shared/workspace/projectMemory'
import { useI18n } from '@/i18n/I18nProvider'
import './WorkspaceMemorySettings.css'

export interface WorkspaceMemoryTarget {
  key: string
  label: string
  path?: string
  selector?: ProjectMemorySelector
  initialEnabled?: boolean
  initialError?: string
}

/** Settings remain a workspace draft until Save; opening a document is a separate action. */
export function WorkspaceMemorySettings({ targets, selectedKey, changes, tokenBadge, busy, onChange, onSelect, onOpen }: {
  targets: readonly WorkspaceMemoryTarget[]
  selectedKey?: string
  changes: Readonly<Record<string, boolean>>
  tokenBadge?: string
  busy: boolean
  onChange: (key: string, enabled: boolean | undefined) => void
  onSelect: (key: string) => void
  onOpen: (status: ProjectMemoryStatus) => void
}) {
  const { t } = useI18n()
  const target = targets.find(value => value.key === selectedKey) ?? (!selectedKey ? targets[0] : undefined)
  const [state, setState] = useState<{ key: string; status?: ProjectMemoryStatus; error?: string }>()
  const [refresh, setRefresh] = useState(0)
  const [opening, setOpening] = useState(false)
  const active = useRef(true)
  const pending = useRef(false)
  const current = useRef(target?.key); current.current = target?.key
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  const workspaceId = target?.selector?.workspaceId, sessionId = target?.selector?.sessionId
  const key = target?.key
  useEffect(() => {
    let valid = true
    setState(undefined)
    if (workspaceId && key) void window.workbench.readProjectMemory({ workspaceId, ...(sessionId ? { sessionId } : {}) })
      .then(status => { if (valid) setState({ key, status }) }, error => { if (valid) setState({ key, error: String(error) }) })
    return () => { valid = false }
  }, [workspaceId, sessionId, key, refresh])
  const result = state?.key === key ? state : undefined
  const saved = result?.status?.enabled ?? target?.initialEnabled
  const enabled = target ? changes[target.key] ?? saved : undefined
  const error = result?.error ?? result?.status?.reason ?? target?.initialError
  const open = async () => {
    if (!target?.selector || pending.current || busy) return
    pending.current = true; setOpening(true)
    try {
      const status = await window.workbench.readProjectMemory(target.selector)
      if (!active.current || current.current !== target.key) return
      setState({ key: target.key, status })
      if (status.status === 'ready' || status.status === 'missing') onOpen(status)
    } catch (failure) { if (active.current && current.current === target.key) setState({ key: target.key, error: String(failure) }) }
    finally { pending.current = false; if (active.current) setOpening(false) }
  }
  const tooltipPath = result?.status?.storagePath
  return <section className="workspace-memory-settings" aria-label={t('projectMemory.title')}>
    {(targets.length > 1 || !target) && <ThemedSelect aria-label={t('projectMemory.directory')} value={target?.key ?? selectedKey} disabled={busy || opening} onChange={event => onSelect(event.target.value)}>
      {!target && <option value={selectedKey}>{t('projectMemory.targetUnavailable')}</option>}
      {targets.map(value => <option key={value.key} value={value.key}>{value.label}</option>)}
    </ThemedSelect>}
    <div className="workspace-memory-setting-row">
      <div className="workspace-memory-setting-label"><span>{t('projectMemory.title')}</span>
        {tokenBadge && <span className="workspace-memory-tokens">{tokenBadge}</span>}
        <FieldInfo label={t('projectMemory.details')} hint={`${t('projectMemory.timing')}${tooltipPath ? `\n${tooltipPath}` : ''}`} />
        <button type="button" className="workspace-memory-open" disabled={busy || opening || !target?.selector || !result?.status || result.status.status === 'unavailable'}
          data-hbs-tooltip={!target?.selector ? t('projectMemory.saveFirst') : undefined} aria-description={!target?.selector ? t('projectMemory.saveFirst') : undefined} onClick={() => { void open() }}>{t(result?.status?.status === 'missing' ? 'projectMemory.add' : 'projectMemory.manage')}</button>
      </div>
      <button type="button" className="workspace-memory-switch" role="switch" aria-label={t('projectMemory.enabled')} aria-checked={enabled ?? false} disabled={busy || opening || enabled === undefined}
        onClick={() => { if (target && enabled !== undefined) onChange(target.key, saved === !enabled ? undefined : !enabled) }}><span /></button>
    </div>
    {(!target || error) && <div className="workspace-memory-error" role="alert"><span>{error || t('projectMemory.targetUnavailable')}</span>{target?.selector && <button type="button" aria-label={t('projectMemory.refresh')} disabled={busy || opening} onClick={() => { setState(undefined); setRefresh(value => value + 1) }}><RefreshCw size={14} /></button>}</div>}
  </section>
}
