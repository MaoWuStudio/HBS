// SPDX-License-Identifier: MPL-2.0
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'
type Translate = (key: TranslationKey, params?: TranslationParams) => string

export function settingsMessageText(message: string, t: Translate): string {
  if (message.includes('settings_preference_value_unsupported')) return t('settings.change.unsupportedPreference')
  if (message.includes('settings_undo_conflict')) return t('settings.change.conflict')
  if (message.includes('settings_changed_since_review')) return t('settings.change.changedDuringReview')
  if (message.includes('settings_renderer_')) return t('settings.change.disconnected')
  if (message.includes('settings_change_missing') || message.includes('settings_change_record_')) return t('settings.change.unavailableRecord')
  if (message.includes('settings_user_rejected') || message.includes('settings_cancelled')) return t('settings.change.cancelled')
  if (message.includes('config_store_write_failed')) return t('settings.change.writeFailed')
  if (message.includes('settings_saved_application_failed')) return t('settings.change.savedRefreshFailed')
  return message
}
