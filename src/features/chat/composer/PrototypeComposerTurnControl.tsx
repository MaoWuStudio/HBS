// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useRef, useState } from 'react'
import { ArrowUp, ChevronsDownUp, CornerDownRight, List, Pencil, Trash2, Undo2 } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { useSessionConversationInterruptions } from '@/frontend-runtime/SessionConversationRuntime'
import { useInterruptionPresentation } from '../turn-control/interruptionPresentation'
import { isVoiceDelegatedQueuedMessage, requiresSeparateChatTurn, type ChatGoal, type ChatGoalActionRequest, type ChatQueuedMessage } from '@shared/chat/chatTurnControl'
import type { ChatTurnControlModel } from '../turn-control/useChatTurnControl'
import { collectInStreamProjectedQueueItems } from './pendingUserTurnProjection'
import './PrototypeComposerTurnControl.css'

function GoalControls({ goal, control }: { goal: ChatGoal; control: ChatTurnControlModel }) {
  const { t } = useI18n()
  const { confirm, notify } = useWorkbenchUi()
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const summaryButton = useRef<HTMLButtonElement>(null)
  const pending = useRef(false)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const restoreCancelFocus = useRef(false)
  const current = useRef(goal)
  const live = useRef(true)
  current.current = goal
  const [now, setNow] = useState(Date.now())
  const interruptions = useSessionConversationInterruptions(goal.sessionId)
  const target = goal.waitReason === 'approval' ? interruptions.approvals.current
    : goal.waitReason === 'question' ? interruptions.clarifications.current : null
  const presentation = useInterruptionPresentation(target?.id ?? null)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  useEffect(() => {
    if (!busy && !control.pending && restoreCancelFocus.current) {
      restoreCancelFocus.current = false
      cancelButton.current?.focus()
    }
  }, [busy, control.pending])
  useEffect(() => {
    if (goal.runningSince === undefined) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [goal.runningSince])
  const labels = { running: 'prototype.chat.goalRunning', waiting: 'prototype.chat.goalWaiting', paused: 'prototype.chat.goalPaused',
    achieved: 'prototype.chat.goalAchieved', ended: 'prototype.chat.goalEnded' } as const
  const terminal = goal.status === 'achieved' || goal.status === 'ended'
  const act = async (action: ChatGoalActionRequest['action']) => {
    if (pending.current || control.pending) return
    pending.current = true; setBusy(true)
    if (action === 'end') restoreCancelFocus.current = true
    try {
      if (action === 'end' && !await confirm({ title: t('prototype.chat.goalCancelConfirm'), body: t('prototype.chat.goalCancelConsequence'), label: t('prototype.chat.goalCancel') })) return
      if (!live.current || current.current.id !== goal.id || current.current.intentRevision !== goal.intentRevision) return
      await control.request({ type: 'goal_action', sessionId: goal.sessionId, goalId: goal.id, action, expectedIntentRevision: goal.intentRevision })
    } catch { notify(t('prototype.chat.goalActionFailed'), 'error') }
    finally { pending.current = false; setBusy(false) }
  }
  const elapsed = goal.elapsedMs + (goal.runningSince === undefined ? 0 : Math.max(0, now - goal.runningSince))
  const seconds = Math.floor(elapsed / 1000)
  const time = goal.workCount === 0 ? '—' : `${goal.durationIncomplete ? '≥ ' : ''}${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}`
  const locating = goal.status === 'waiting' && (goal.waitReason === 'approval' || goal.waitReason === 'question')
  const pausing = goal.status === 'running' || goal.status === 'waiting' && goal.waitReason === 'children'
  const primary = t(locating ? 'prototype.chat.goalLocateInteraction' : pausing ? 'prototype.chat.goalPause' : 'prototype.chat.goalResume')
  if (terminal) return null
  return <div className="hbs-goal" data-screen-label="目标条" data-state={goal.status} role="group" aria-label={t(labels[goal.status])} aria-busy={control.pending || busy} onKeyDown={event => {
    if (event.key === 'Escape' && expanded) { event.stopPropagation(); setExpanded(false); summaryButton.current?.focus() }
  }}>
    <div className="hbs-goal-row">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><circle cx="12" cy="12" r="9"/>{goal.status === 'waiting' ? <path d="M12 6v6l4 2"/> : <><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/></>}</svg>
      <button type="button" ref={summaryButton} className="hbs-goal-summary" aria-expanded={expanded} aria-controls={detailsId} aria-label={t(expanded ? 'prototype.chat.goalCollapse' : 'prototype.chat.goalExpand')} onClick={() => setExpanded(value => !value)}>
        <span className="hbs-goal-title">{goal.text}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d={expanded ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6'}/></svg>
      </button>
      <span className="hbs-goal-time">{time}</span>
      <button type="button" className="hbs-goal-icon" disabled={control.pending || busy || locating && !target} aria-label={primary}
        data-hbs-tooltip={pausing ? t('prototype.chat.goalPauseHint') : primary} onClick={() => {
          if (locating && target) {
            presentation.expand([...(interruptions.clarifications.pending ?? []).map(item => item.id), ...interruptions.approvals.current ? [interruptions.approvals.current.id] : []])
          } else if (!locating) void act(pausing ? 'pause' : 'resume')
        }}>
        <svg viewBox="0 0 24 24" aria-hidden="true">{locating ? <path d="M14 4h6v6m0-6L10 14M10 4H4v16h16v-6"/> : pausing ? <path d="M8 5v14M16 5v14"/> : <path d="m8 4 12 8-12 8z"/>}</svg>
      </button>
      <button type="button" ref={cancelButton} className="hbs-goal-icon hbs-goal-cancel" disabled={control.pending || busy} aria-label={t('prototype.chat.goalCancel')}
        data-hbs-tooltip={t('prototype.chat.goalCancel')} onClick={() => { void act('end') }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
      </button>
    </div>
    {expanded && <div id={detailsId} className="hbs-goal-details" role="region" aria-label={t('prototype.chat.goalDetails')} tabIndex={0}>
      <div>{goal.text}</div>
      {goal.completionCriteria && <div className="hbs-goal-criteria"><strong>{t('prototype.chat.goalCriteria')}</strong><div>{goal.completionCriteria}</div></div>}
    </div>}
  </div>
}

export function PrototypeComposerTurnControl({ control, onEdit, queueEditId, onReturnQueueEdit, editLocked = false, editingMessageId = null, editingStale = false, onCancelEdit, onDetachEdit }: {
  control: ChatTurnControlModel
  onEdit: (item: ChatQueuedMessage) => Promise<void>
  queueEditId?: string
  onReturnQueueEdit?: (item: ChatQueuedMessage) => Promise<void>
  /** W18：输入器正被一条已发消息的编辑占着，「返回编辑」不可用 */
  editLocked?: boolean
  editingMessageId?: string | null
  editingStale?: boolean
  onCancelEdit?: () => void
  onDetachEdit?: () => void
}) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const [expanded, setExpanded] = useState(false)
  const snapshot = control.snapshot
  const hasQueueEdit = snapshot?.queue.some(item => item.status === 'editing')
  const activeQueueEditId = snapshot?.queue.find(item => item.id === queueEditId && item.status === 'editing')?.id
  const projectedIds = new Set(collectInStreamProjectedQueueItems(snapshot).map(item => item.id))
  const queue = snapshot?.queue.filter(item => !projectedIds.has(item.id) && !isVoiceDelegatedQueuedMessage(item)) ?? []
  const isolated = snapshot?.isolatedQueue ?? []
  const visibleGoal = snapshot?.goal && snapshot.goal.status !== 'achieved' && snapshot.goal.status !== 'ended' ? snapshot.goal : null
  useEffect(() => { setExpanded(false) }, [snapshot?.sessionId])
  const steering = snapshot?.steering
  const steeringLabel = steering?.status === 'failed' ? uiText('引导未应用，输入已保留')
    : steering?.status === 'unknown' ? uiText('引导状态尚未确认，输入已保留且未重发') : null
  const receipt = steeringLabel || control.acceptedMessageId ? <div className="hbs-queue-receipt" role="status" title={steering?.message}>{steeringLabel ?? t('prototype.chat.queueAccepted')}</div> : null
  const hasQueueSurface = Boolean(queue.length || isolated.length || visibleGoal || snapshot?.goalsUnavailable || control.error)
  if (!hasQueueSurface && !editingMessageId) return receipt
  const act = (type: 'cancel' | 'queue' | 'steer' | 'send_now', item: ChatQueuedMessage) => {
    if (!snapshot) return
    void control.request({ type, sessionId: snapshot.sessionId, itemId: item.id, expectedRevision: snapshot.revision })
  }
  const pausedKey = snapshot?.pausedReason === 'restarted' ? 'prototype.chat.queueRestarted'
    : snapshot?.pausedReason === 'send_failed' ? 'prototype.chat.queueFailed'
      : snapshot?.pausedReason === 'session_changed' ? 'prototype.chat.queueSessionChanged'
        : snapshot?.pausedReason === 'user_stopped' ? 'prototype.chat.queueStopped' : 'prototype.chat.queuePaused'
  return <><div className="hbs-composer-turn-control" data-screen-label={hasQueueSurface ? '会话待发送队列' : '消息编辑状态'}>
    {editingMessageId && <div className="hbs-queue-head hbs-edit-banner" data-stale={editingStale ? 'true' : undefined} role="status">
      <span>{uiText(editingStale ? '原消息已不是最后一条，无法直接替换' : '编辑已发消息 · 发送后将替换该轮对话')}</span>
      {editingStale && onDetachEdit && <button type="button" className="hbs-edit-banner-primary" onClick={onDetachEdit}>{uiText('转为新消息')}</button>}
      {onCancelEdit && <button type="button" onClick={onCancelEdit}>{uiText('取消编辑')}</button>}
    </div>}
    {visibleGoal && <GoalControls key={visibleGoal.id} goal={visibleGoal} control={control} />}
    {snapshot?.goalsUnavailable && <div className="hbs-queue-error" role="status">{uiText('目标记录无法读取，原数据已保留')}</div>}
    {snapshot && isolated.map(item => <div className="hbs-queue-row" key={item.id}>
      <span className="hbs-queue-preview" title={item.content}>{item.content || uiText('待发送消息')}</span>
      <span className="hbs-queue-error" role="status">{uiText('记录无法读取，原内容已保留')}</span>
      <button type="button" disabled={control.pending} onClick={() => { void control.request({ type: 'cancel', sessionId: snapshot.sessionId, itemId: item.id, expectedRevision: snapshot.revision }) }}>{t('prototype.chat.queueCancel')}</button>
    </div>)}
    {snapshot && queue.length > 0 && <>
      {snapshot.pausedReason && <div className="hbs-queue-head" role="status">
        <span>{t(pausedKey)}</span>
        <button type="button" disabled={control.pending} onClick={() => { void control.request({ type: 'resume', sessionId: snapshot.sessionId, expectedRevision: snapshot.revision }) }}>{t('prototype.chat.queueResume')}</button>
      </div>}
      <div className="hbs-queue-list" data-expanded={expanded}>
        {(expanded ? queue : queue.slice(0, 4)).map(item => {
          const editing = item.status === 'editing'
          const receiving = item.status === 'receiving'
          const compact = item.send.commandAction === 'compact'
          const separate = requiresSeparateChatTurn(item.send)
          const canDemoteSteer = snapshot.active && !snapshot.pausedReason && item.mode === 'steer' && !separate && !editing && !receiving
          const canReturnEdit = editing && activeQueueEditId === item.id && Boolean(onReturnQueueEdit)
          const locked = editLocked || Boolean(activeQueueEditId && activeQueueEditId !== item.id) || Boolean(hasQueueEdit && !editing)
          const sendBlocked = editing || receiving || snapshot.active && (Boolean(item.replaces) || separate)
          const sendLabel = canReturnEdit ? t('prototype.chat.queueReturnEdit')
            : receiving ? t('prototype.chat.queueReceiving') : editing ? t('prototype.chat.queueBackToEditor')
            : canDemoteSteer ? uiText('改为本轮结束后发送')
            : snapshot.active && compact ? t('prototype.chat.compactAfterTurn') : snapshot.active && item.replaces ? t('prototype.chat.replaceAfterTurn')
            : snapshot.active && separate ? t('prototype.chat.sendAfterTurn')
            : compact ? t('prototype.chat.compactNow') : t(snapshot.active ? 'prototype.chat.queueGuideNow' : 'prototype.chat.queueSendNow')
          const editLabel = locked ? uiText('先完成或取消正在进行的编辑') : t('prototype.chat.editQueued')
          const cancelLabel = t('prototype.chat.queueCancel')
          const Icon = compact ? ChevronsDownUp : item.mode === 'steer' ? CornerDownRight : List
          const SendIcon = canReturnEdit ? Undo2 : canDemoteSteer ? List : snapshot.active ? CornerDownRight : ArrowUp
          const preview = compact ? item.send.userTurn.displayContent.slice('/compact'.length).trim() : item.send.userTurn.displayContent || t('prototype.chat.queueAttachments', { count: item.send.userTurn.attachments?.length ?? 0 })
          return <div className="hbs-queue-row" key={item.id}>
            <Icon size={14} aria-hidden="true" />
            {compact && <span className="hbs-queue-command">{uiText('压缩上下文')}</span>}
            <span className="hbs-queue-preview" title={preview}>{preview}</span>
            <button type="button" className="hbs-queue-icon" disabled={control.pending || sendBlocked && !canReturnEdit} aria-label={sendLabel} data-hbs-tooltip={sendLabel} onClick={() => {
              if (canReturnEdit) void onReturnQueueEdit?.(item)
              else act(canDemoteSteer ? 'queue' : 'send_now', item)
            }}><SendIcon /></button>
            <button type="button" className="hbs-queue-icon" disabled={control.pending || receiving || locked} aria-label={t('prototype.chat.editQueued')} aria-description={locked ? editLabel : undefined} data-hbs-tooltip={editLabel} onClick={() => void onEdit(item)}><Pencil /></button>
            <button type="button" className="hbs-queue-icon hbs-queue-cancel" disabled={control.pending || receiving} aria-label={cancelLabel} data-hbs-tooltip={cancelLabel} onClick={() => act('cancel', item)}><Trash2 /></button>
          </div>
        })}
      </div>
      {queue.length > 4 && <button className="hbs-queue-expand" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{t(expanded ? 'prototype.chat.queueCollapse' : 'prototype.chat.queueExpand', { count: queue.length - 4 })}</button>}
    </>}
    {control.error && <div className="hbs-queue-error" role="status">{t(control.error === 'chat_goal_stop_unconfirmed' ? 'prototype.chat.goalStopUnconfirmed'
      : control.error === 'chat_goal_already_active' ? 'prototype.chat.goalAlreadyActive'
      : control.error === 'chat_goal_source_missing' ? 'prototype.chat.goalSourceMissing'
      : control.error === 'chat_goal_changed' || control.error === 'chat_goal_already_ended' ? 'prototype.chat.goalChanged'
      : control.error.startsWith('chat_goal_') ? 'prototype.chat.goalActionFailed'
      : control.error === 'chat_turn_control_conflict' ? 'prototype.chat.queueChanged'
      : control.error === 'chat_turn_control_already_receiving' ? 'prototype.chat.queueAlreadyReceiving'
        : control.error === 'chat_turn_control_request_cancelled' ? 'prototype.chat.queueRequestCancelled'
          : control.error === 'chat_turn_control_history_changed' ? 'prototype.chat.queueHistoryChanged'
            : control.error === 'chat_turn_control_edit_changed' ? 'prototype.chat.queueEditChanged' : 'prototype.chat.queueActionFailed')}</div>}
  </div>
    {receipt}
  </>
}
