// SPDX-License-Identifier: MPL-2.0
import { useI18n } from '@/i18n/I18nProvider'
import type { ChatGoal } from '@shared/chat/chatTurnControl'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import { useRef, useState } from 'react'
import type { ChatTurnControlResult } from '@shared/chat/chatTurnControl'

/** Durable result annotation; hiding the composer bar never removes this record. */
export function PrototypeGoalHistory({ goal, onMarkAchieved, pending = false }: {
  goal: ChatGoal; onMarkAchieved?: () => Promise<ChatTurnControlResult>; pending?: boolean
}) {
  const { t } = useI18n()
  const [open, setOpen] = useMessagePresentationState(`goal:${goal.id}`, false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const applying = useRef(false)
  const terminal = goal.status === 'achieved' || goal.status === 'ended'
  const labels = { running: 'prototype.chat.goalRunning', waiting: 'prototype.chat.goalWaiting', paused: 'prototype.chat.goalPaused', achieved: 'prototype.chat.goalAchieved', ended: 'prototype.chat.goalEnded' } as const
  const seconds = Math.floor(goal.elapsedMs / 1000)
  const elapsed = goal.workCount ? `${goal.durationIncomplete ? '≥ ' : ''}${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}` : '—'
  return <details data-goal-history={goal.id} open={open} onToggle={event => setOpen(event.currentTarget.open)} style={{ margin: '7px 0 16px', color: 'var(--text-faint)', fontSize: 12 }}>
    <summary style={{ cursor: 'pointer', overflowWrap: 'anywhere' }}>
      {t(labels[goal.status])} · {elapsed}
    </summary>
    <div style={{ marginTop: 7, color: 'var(--text-secondary)', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
      <div>{goal.text}</div>
      {goal.completionCriteria && <p>{t('prototype.chat.goalCriteria')}：{goal.completionCriteria}</p>}
      {(goal.result || goal.progress) && <p>{goal.result ?? goal.progress}</p>}
      <button type="button" aria-label={t('prototype.chat.goalInformation')} data-hbs-tooltip={`${t('prototype.chat.goalKnownUsage')}：${goal.knownTokens === null ? '—' : goal.knownTokens.toLocaleString()} tokens\n${t(goal.usageIncomplete ? 'prototype.chat.goalUsageIncomplete' : 'prototype.chat.goalUsageScope')}`} style={{ color: 'var(--text-tertiary)', display: 'inline-flex', verticalAlign: 'middle', padding: 3 }}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/></svg>
      </button>
      {!terminal && onMarkAchieved && <button type="button" disabled={pending || busy} onClick={() => {
        if (applying.current || pending) return
        applying.current = true; setBusy(true); setError(false)
        void onMarkAchieved().then(result => { if (!result.ok) setError(true) }, () => setError(true)).finally(() => { applying.current = false; setBusy(false) })
      }} style={{ color: 'var(--text-secondary)', fontSize: 12 }}>{t('prototype.chat.goalMarkAchieved')}</button>}
      {error && <p role="alert">{t('prototype.chat.goalActionFailed')}</p>}
    </div>
  </details>
}
