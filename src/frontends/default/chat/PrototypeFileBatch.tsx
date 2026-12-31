// SPDX-License-Identifier: MPL-2.0
import type { HbsApprovalReviewDisplay } from '@shared/permissions/approvalReview'
import { ApprovalReviewDetails, approvalReviewSummaryLabel } from '@/features/chat/message-list/ApprovalReviewDetails'
import { usePermissionUiText } from '@/i18n/usePermissionUiText'
import { useEffect, useMemo, useState } from 'react'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { readFileBatchResult, type FileBatchResult } from '@shared/workspace/fileBatchOperations'
import { parseToolResultRecord } from '@/features/chat/message-list/toolCallPresentation'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { fileBatchTitle } from '@/features/chat/message-list/fileBatchPresentation'
import { useI18n } from '@/i18n/I18nProvider'
import { ActivityStepTemplate } from '../templates/ActivityStepTemplate'
import { PROTOTYPE_ICONS } from '../prototypePresentation'
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'

function messageText(value: string, t: (key: TranslationKey, params?: TranslationParams) => string): string {
  if (value.includes('file_move_destination_exists')) return t('files.batch.destinationExists')
  if (value.includes('file_batch_undo_conflict')) return t('files.batch.undoConflict')
  if (value.includes('file_batch_changed_since_review')) return t('files.batch.changedDuringReview')
  if (value.includes('file_batch_workspace_changed') || value.includes('file_batch_record_missing')) return t('files.batch.restoreUnavailable')
  return value
}

function useFileBatch(call: ToolCall) {
  const original = useMemo(() => readFileBatchResult(parseToolResultRecord(call)), [call])
  const [current, setCurrent] = useState<FileBatchResult | null>(null), [ready, setReady] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const id = original?.changeId, sessionId = original?.sessionId
  useEffect(() => {
    setCurrent(null); setReady(false); setError('')
    if (!id || !sessionId) return
    let active = true, revision = 0
    const accept = (raw: unknown) => { const next = readFileBatchResult(raw); if (active && next) { setCurrent(next); setReady(true) } }
    const stop = window.workbench?.onFileBatchChanged?.((event) => { if (event.changeId === id && event.sessionId === sessionId) { revision += 1; accept(event.result) } })
    void window.workbench?.readFileBatch?.({ changeId: id, sessionId }).then((next) => { if (revision === 0) accept(next) }).catch((failure) => { if (active) setError(String(failure)) })
    return () => { active = false; stop?.() }
  }, [id, sessionId])
  const undo = async () => {
    if (!ready || !id || !sessionId || busy) return
    setBusy(true); setError('')
    try { setCurrent(await window.workbench.undoFileBatch({ changeId: id, sessionId })) }
    catch (failure) { setError(String(failure)) }
    finally { setBusy(false) }
  }
  const result = current ?? original
  return { result, error, busy, undo, canUndo: ready && Boolean(result?.changeId) }
}
export function FileBatchActions({ call }: { call: ToolCall }) {
  const state = useFileBatch(call), { t } = useI18n()
  return state.canUndo ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }} onClick={(event) => event.stopPropagation()}><button type="button" disabled={state.busy} onClick={() => { void state.undo() }} style={{ fontSize: 12, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{t('settings.change.undo')}</button>{state.error && <span role="alert">{messageText(state.error, t)}</span>}</span> : null
}
export function PrototypeFileBatchStep({ call, review, showActionsWhenCollapsed = true }: { call: ToolCall; review?: HbsApprovalReviewDisplay; showActionsWhenCollapsed?: boolean }) {
  const state = useFileBatch(call), { t } = useI18n(), [open, setOpen] = useMessagePresentationState('file-batch', false)
  const uiText = usePermissionUiText()
  const running = call.status === 'pending' || call.status === 'running'
  const icon = resolveBuiltinToolLogicalName(call.name) === 'file_move' ? PROTOTYPE_ICONS.edit : PROTOTYPE_ICONS.trash
  const title = state.result ? fileBatchTitle(state.result, t) : t(running ? 'files.batch.running' : 'files.batch.failed')
  return <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
    <div style={{ flex: 1, minWidth: 0 }}><ActivityStepTemplate values={{ stepIcon1: icon[0], stepIcon2: icon[1], stepText: title, stepMeta: review ? approvalReviewSummaryLabel(review, uiText, open) : undefined, stepSweepOn: running, stepExpandable: review?.state !== 'judging' && Boolean(state.result || review), stepOpen: open && review?.state !== 'judging', stepRot: open ? '90deg' : '0deg', stepClick: () => setOpen(value => !value) }} slots={{ Body: <>{review && review.state !== 'judging' && <ApprovalReviewDetails key={review.requestId} review={review} />}{state.result ? <div style={{ fontSize: 12, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'var(--text-secondary)' }}>
      {state.result.items.map((item, index) => <p key={index}>{item.path}{item.destinationPath ? ` → ${item.destinationPath}` : ''} · {t(item.state === 'completed' ? 'files.batch.completed' : item.state === 'restored' ? 'files.batch.undone' : item.state === 'unknown' ? 'files.batch.unknown' : item.state === 'failed' ? 'files.batch.failed' : 'files.batch.pending')}{item.error ? ` · ${messageText(item.error, t)}` : ''}</p>)}
      {state.result.trash && <p>{t('files.batch.systemTrash')}</p>}
      {state.result.message && <p role="alert">{messageText(state.result.message, t)}</p>}
    </div> : undefined}</> }} /></div>
    {(showActionsWhenCollapsed || open) && <FileBatchActions call={call} />}
  </div>
}
