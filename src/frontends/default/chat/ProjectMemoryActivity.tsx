// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { normalizeProjectMemoryState } from '@shared/workspace/projectMemory'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { useWorkspaceCollections } from '../shell/WorkspaceCollections'
import { useI18n } from '@/i18n/I18nProvider'
import { ActivityTemplate } from '../templates/ActivityTemplate'
import { PROTOTYPE_ICONS } from '../prototypePresentation'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'

export function ProjectMemoryFileLink({ source }: { source: ChatAttachmentSource }) {
  const { t } = useI18n()
  const { openMemory } = useWorkspaceCollections()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const open = async () => {
    if (pending) return
    setPending(true); setError('')
    try { await openMemory(source) }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setPending(false) }
  }
  return <div style={{ marginTop: 6, overflowWrap: 'anywhere' }}>
    <button type="button" disabled={pending} onClick={() => { void open() }} style={{ border: 0, padding: 0, color: 'var(--accent)', background: 'transparent', cursor: 'pointer', font: 'inherit' }}>{t('projectMemory.currentFile')}</button>
    {error && <div role="status" style={{ color: 'var(--danger)' }}>{error}</div>}
  </div>
}

/** Automatic context stays quiet on success; an unavailable snapshot remains visible. */
export function ProjectMemoryActivity({ value }: { value: unknown }) {
  const { t } = useI18n()
  const [open, setOpen] = useMessagePresentationState('project-memory', false)
  const memory = normalizeProjectMemoryState(value)
  if (!memory || memory.status !== 'unavailable') return null
  const icon = PROTOTYPE_ICONS.memory
  return <div data-project-memory-state={memory.status}><ActivityTemplate values={{
    runAggText: t('projectMemory.activity.failedRead'),
    activityIcon1: icon[0], activityIcon2: icon[1], runAggOpen: open, runAggRot: open ? '90deg' : '0deg',
    toggleRunAgg: () => setOpen(current => !current),
  }} slots={{ Body: <div style={{ padding: '4px 0 8px 18px', fontSize: '12.5px', color: 'var(--text-tertiary)', overflowWrap: 'anywhere' }}>
    <div>{memory.workspacePath}</div><div>{memory.relativePath}</div>
    {memory.sourceVersion && <div>{t('projectMemory.sourceVersion')} · {memory.sourceVersion}</div>}
    {memory.reason && <div role="status">{memory.reason}</div>}
    <ProjectMemoryFileLink source={{ workspacePath: memory.workspacePath, relativePath: memory.relativePath }} />
  </div> }} /></div>
}
