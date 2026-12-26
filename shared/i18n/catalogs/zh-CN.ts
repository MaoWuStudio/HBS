// SPDX-License-Identifier: MPL-2.0
import { ZH_CN_TOOL_MANAGEMENT_MESSAGES } from './toolManagementMessages'
import { ZH_CN_GIT_SYNC_MESSAGES } from './gitSyncMessages'
import { ZH_CN_TOOL_PRESENTATION_MESSAGES } from './toolPresentationMessages'
import { ZH_CN_FOUNDATION_MESSAGES } from './zh-CN-foundation'
import { ZH_CN_LATE_MESSAGES } from './zh-CN-late'
import { ZH_CN_SESSION_MESSAGES } from './zh-CN-session'
import { ZH_CN_WORKSPACE_MESSAGES } from './zh-CN-workspace'
import { ZH_CN_PROTOTYPE_MESSAGES } from './zh-CN-prototype'
import { ZH_CN_PROTOTYPE_CHAT_MESSAGES } from './zh-CN-prototype-chat'
import { ZH_CN_PROTOTYPE_WORKBENCH_DATA_MESSAGES } from './zh-CN-prototype-workbench-data'
import { ZH_CN_PROTOTYPE_MODEL_MESSAGES } from './zh-CN-prototype-models'
import { ZH_CN_SETTINGS_MESSAGES } from './settingsMessages'
import { ZH_CN_PROJECT_MEMORY_MESSAGES } from './projectMemoryMessages'
import { ZH_CN_COMPOSER_COMMAND_MESSAGES } from './composerCommandMessages'
import { ZH_CN_UI_BACKFILL_MESSAGES } from './uiBackfillMessages'
import { ZH_CN_MARKETPLACE_CATALOG_MESSAGES } from './marketplaceCatalogMessages'
import { pickI18n122Messages } from './i18n122Messages'

/** Partial locale catalog assembled in the original insertion order. */
export const ZH_CN_MESSAGES: Record<string, string> = Object.assign(
  {},
  ZH_CN_GIT_SYNC_MESSAGES,
  ZH_CN_FOUNDATION_MESSAGES,
  ZH_CN_WORKSPACE_MESSAGES,
  ZH_CN_SESSION_MESSAGES,
  ZH_CN_PROTOTYPE_MESSAGES,
  ZH_CN_PROTOTYPE_CHAT_MESSAGES,
  ZH_CN_PROTOTYPE_WORKBENCH_DATA_MESSAGES,
  ZH_CN_PROTOTYPE_MODEL_MESSAGES,
  ZH_CN_SETTINGS_MESSAGES,
  ZH_CN_PROJECT_MEMORY_MESSAGES,
  ZH_CN_COMPOSER_COMMAND_MESSAGES,
  ZH_CN_TOOL_PRESENTATION_MESSAGES,
  ZH_CN_TOOL_MANAGEMENT_MESSAGES,
  ZH_CN_UI_BACKFILL_MESSAGES,
  ZH_CN_MARKETPLACE_CATALOG_MESSAGES,
  pickI18n122Messages('zh-CN'),
  ZH_CN_LATE_MESSAGES,
)
