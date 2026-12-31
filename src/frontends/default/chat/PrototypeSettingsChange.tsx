// SPDX-License-Identifier: MPL-2.0
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import type { HbsApprovalReviewDisplay } from '@shared/permissions/approvalReview'
import { ApprovalReviewDetails, approvalReviewSummaryLabel } from '@/features/chat/message-list/ApprovalReviewDetails'
import { usePermissionUiText } from '@/i18n/usePermissionUiText'
import { settingsMessageText } from '@/features/configuration/settingsChangeMessages'
import { BUILTIN_SETTINGS } from '@shared/settings/settingsRegistry'
import { useNavigate } from 'react-router-dom'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { parseHongbaoshuShellAddress as parseHongbaoshuAddress } from '@shared/links/codec'
import { useI18n } from '@/i18n/I18nProvider'
import { useSettingsChange } from '@/features/configuration/useSettingsChange'
import { settingChangeLabel, settingValueText, settingsOperationTitle } from '@/features/configuration/settingsChangePresentation'
import { ActivityStepTemplate } from '../templates/ActivityStepTemplate'
import { PROTOTYPE_ICONS } from '../prototypePresentation'

const actionStyle = { color: 'var(--accent)', fontSize: 12, padding: '2px 4px', whiteSpace: 'nowrap' } as const
const label = (key: string) => Object.hasOwn(BUILTIN_SETTINGS, key) ? BUILTIN_SETTINGS[key as keyof typeof BUILTIN_SETTINGS].label : key

export function SettingsChangeActions({ call, sessionId }: { call: ToolCall; sessionId?: string }) {
  const { t } = useI18n(), navigate = useNavigate()
  const state = useSettingsChange(call, sessionId)
  if (!state.result) return null
  return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} onClick={(event) => event.stopPropagation()}>
    {state.canUndo && <button type="button" style={actionStyle} disabled={state.busy} title={state.error ? settingsMessageText(state.error, t) : state.result.changes.map((change) => settingChangeLabel(change, t)).join(' · ')} onClick={() => { void state.undo() }}>{t('settings.change.undo')}</button>}
    {state.result.status === 'undone' && <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{t('settings.change.undone')}</span>}
    {state.result.links?.map((link) => <button type="button" key={link.key} style={actionStyle} onClick={() => {
      const address = parseHongbaoshuAddress(link.address)
      if (address?.kind === 'settings' && address.section) navigate(`/settings?section=${encodeURIComponent(address.section)}${address.key ? `#${encodeURIComponent(address.key)}` : ''}`)
    }}>{t('settings.change.open')}</button>)}
    {state.error && <span role="alert" style={{ color: 'var(--danger)', fontSize: 12 }}>{settingsMessageText(state.error, t)}</span>}
  </span>
}

export function PrototypeSettingsChangeStep({ call, sessionId, review, showActionsWhenCollapsed = true }: { call: ToolCall; sessionId?: string; review?: HbsApprovalReviewDisplay; showActionsWhenCollapsed?: boolean }) {
  const { t } = useI18n(), state = useSettingsChange(call, sessionId)
  const [open, setOpen] = useMessagePresentationState('settings-change', false)
  const uiText = usePermissionUiText()
  const running = call.status === 'pending' || call.status === 'running'
  const title = state.result ? settingsOperationTitle(state.result, t) : t(call.status === 'failed' ? 'settings.change.failed' : Array.isArray(call.arguments?.changes) && call.arguments.changes.length ? 'settings.change.running' : 'settings.change.reading')
  return <div>
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <div style={{ flex: 1, minWidth: 0 }}><ActivityStepTemplate values={{
        stepIcon1: PROTOTYPE_ICONS.settings[0], stepIcon2: PROTOTYPE_ICONS.settings[1], stepText: title, stepMeta: review ? approvalReviewSummaryLabel(review, uiText, open) : undefined, stepSweepOn: running,
        stepExpandable: review?.state !== 'judging' && Boolean(state.result || review), stepOpen: open && review?.state !== 'judging', stepRot: open ? '90deg' : '0deg', stepClick: () => setOpen(value => !value),
      }} slots={{ Body: <>{review && review.state !== 'judging' && <ApprovalReviewDetails key={review.requestId} review={review} />}{state.result ? <div style={{ fontSize: 12, color: 'var(--text-secondary)', padding: '4px 0 8px', whiteSpace: 'pre-wrap' }}>
        {state.result.changes.map((change) => <div key={change.key} style={{ marginBottom: 8 }}>
          <strong>{settingChangeLabel(change, t)}</strong>
          <div>{t('settings.change.before')}: {settingValueText(change.key, change.before, t, change.beforeLabel)}</div>
          <div>{t('settings.change.after')}: {settingValueText(change.key, change.after, t, change.afterLabel)}</div>
        </div>)}
        {state.result.values.map((entry) => <div key={entry.key}>{settingChangeLabel({ key: entry.key, label: label(entry.key) }, t)}: {settingValueText(entry.key, entry.value, t)}</div>)}
        {state.result.units.map((unit) => <div key={unit.id}>
          {unit.keys.map((key) => settingChangeLabel({ key, label: label(key) }, t)).join(' · ')}: {t(unit.undoState === 'restored' ? 'settings.change.undone' : unit.persistence === 'committed' ? 'settings.change.persisted' : unit.persistence === 'unknown' ? 'settings.change.uncertain' : 'settings.change.notStarted')}
          {unit.application === 'failed' ? ` · ${t('settings.change.applyFailed')}` : ''}
          {unit.error ? ` · ${settingsMessageText(unit.error, t)}` : ''}
        </div>)}
        {state.result.message && <p role={state.result.status === 'failed' || state.result.status === 'partial' ? 'alert' : undefined}>{settingsMessageText(state.result.message, t)}</p>}
      </div> : undefined}</> }} /></div>
      {(showActionsWhenCollapsed || open) && <SettingsChangeActions call={call} sessionId={sessionId} />}
    </div>
  </div>
}
