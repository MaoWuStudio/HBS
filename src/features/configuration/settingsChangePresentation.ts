// SPDX-License-Identifier: MPL-2.0
import type { SettingChange, SettingValue, SettingsOperationResult } from '@shared/settings/settingsOperations'
import { translateSourceText } from '@shared/i18n/sourceText'
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'

type Translate = (key: TranslationKey, params?: TranslationParams) => string
const linkedLabels: Record<string, TranslationKey> = {
  'appearance.extensionTheme': 'settings.change.extensionTheme',
  'windowBehavior.minimizeToTray': 'settings.change.tray',
  'windowBehavior.reopenEntryPoint': 'settings.change.reopen',
}
export function settingChangeLabel(change: Pick<SettingChange, 'key' | 'label'>, t: Translate): string {
  return linkedLabels[change.key] ? t(linkedLabels[change.key]) : translateSourceText(change.label, t)
}
export function settingValueText(_key: string, value: SettingValue, t: Translate, displayLabel?: string): string {
  if (typeof displayLabel === 'string') return translateSourceText(displayLabel, t)
  if (value === null) return t('settings.change.unset')
  if (typeof value === 'boolean') return t(value ? 'settings.change.on' : 'settings.change.off')
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value)
}

export function settingsOperationTitle(result: SettingsOperationResult, t: Translate): string {
  if (result.status === 'undone') return t('settings.change.undone')
  if (result.action === 'undo') return t('settings.change.undoIncomplete')
  if (result.status === 'read') return t('settings.change.read')
  if (result.status === 'cancelled') return t('settings.change.cancelled')
  if (result.status === 'blocked' || result.status === 'no_change') return t('settings.change.unchanged')
  if (result.status === 'failed') return t('settings.change.failed')
  if (result.status === 'partial') return t(result.units.length && result.units.every((unit) => unit.persistence === 'committed') ? 'settings.change.savedRefreshFailed' : 'settings.change.partial')
  const first = result.changes[0]
  if (!first) return t('settings.change.saved')
  const value = (typeof first.afterLabel === 'string' ? translateSourceText(first.afterLabel, t) : first.after === null ? t('settings.change.unset') : typeof first.after === 'boolean' ? t(first.after ? 'settings.change.on' : 'settings.change.off') : typeof first.after === 'object' ? JSON.stringify(first.after) : String(first.after)).replace(/\s+/g, ' ')
  return `${t('settings.change.saved')} · ${translateSourceText(first.label, t)} ${value.length > 40 ? `${value.slice(0, 39)}…` : value}${result.changes.length > 1 ? ' …' : ''}`
}
