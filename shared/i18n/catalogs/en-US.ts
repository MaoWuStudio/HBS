// SPDX-License-Identifier: MPL-2.0
import { EN_US_TOOL_MANAGEMENT_MESSAGES } from './toolManagementMessages'
import { EN_US_GIT_SYNC_MESSAGES } from './gitSyncMessages'
import { EN_US_TOOL_PRESENTATION_MESSAGES } from './toolPresentationMessages'
import { EN_US_FOUNDATION_MESSAGES } from './en-US-foundation'
import { EN_US_SESSION_MESSAGES } from './en-US-session'
import { EN_US_PROTOTYPE_MESSAGES } from './en-US-prototype'
import { EN_US_PROTOTYPE_CHAT_MESSAGES } from './en-US-prototype-chat'
import { EN_US_PROTOTYPE_WORKBENCH_DATA_MESSAGES } from './en-US-prototype-workbench-data'
import { EN_US_PROTOTYPE_MODEL_MESSAGES } from './en-US-prototype-models'
import { EN_US_WORKSPACE_MESSAGES } from './en-US-workspace'
import { EN_US_SETTINGS_MESSAGES } from './settingsMessages'
import { EN_US_PROJECT_MEMORY_MESSAGES } from './projectMemoryMessages'
import { EN_US_COMPOSER_COMMAND_MESSAGES } from './composerCommandMessages'
import { EN_US_UI_BACKFILL_MESSAGES } from './uiBackfillMessages'
import { EN_US_MARKETPLACE_CATALOG_MESSAGES } from './marketplaceCatalogMessages'
import { pickI18n122Messages, type I18n122MessageKey } from './i18n122Messages'

const EN_US_TYPED_MESSAGES = {
  ...EN_US_GIT_SYNC_MESSAGES,
  ...EN_US_FOUNDATION_MESSAGES,
  ...EN_US_WORKSPACE_MESSAGES,
  ...EN_US_SESSION_MESSAGES,
  ...EN_US_PROTOTYPE_MESSAGES,
  ...EN_US_PROTOTYPE_CHAT_MESSAGES,
  ...EN_US_PROTOTYPE_WORKBENCH_DATA_MESSAGES,
  ...EN_US_PROTOTYPE_MODEL_MESSAGES,
  ...EN_US_SETTINGS_MESSAGES,
  ...EN_US_PROJECT_MEMORY_MESSAGES,
  ...EN_US_COMPOSER_COMMAND_MESSAGES,
  ...EN_US_TOOL_PRESENTATION_MESSAGES,
  ...EN_US_TOOL_MANAGEMENT_MESSAGES,
}

export type TranslationKey = keyof typeof EN_US_TYPED_MESSAGES | I18n122MessageKey

/** Public catalog assembled in the original insertion order. */
export const EN_US_MESSAGES: Readonly<Record<TranslationKey, string>> & Readonly<Record<string, string>> = Object.assign(
  {},
  EN_US_TYPED_MESSAGES,
  EN_US_UI_BACKFILL_MESSAGES,
  EN_US_MARKETPLACE_CATALOG_MESSAGES,
  pickI18n122Messages('en-US'),
)
