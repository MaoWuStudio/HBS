// SPDX-License-Identifier: MPL-2.0
import { UI_BACKFILL_MESSAGES_A } from './uiBackfillMessagesA'
import { UI_BACKFILL_MESSAGES_B } from './uiBackfillMessagesB'
import { UI_BACKFILL_MESSAGES_C } from './uiBackfillMessagesC'
import { UI_BACKFILL_MESSAGES_D } from './uiBackfillMessagesD'
import { UI_BACKFILL_MESSAGES_E } from './uiBackfillMessagesE'
import { UI_BACKFILL_MESSAGES_F } from './uiBackfillMessagesF'

const messages: Readonly<Record<string, readonly [string, string]>> = Object.assign(
  {},
  UI_BACKFILL_MESSAGES_A,
  UI_BACKFILL_MESSAGES_B,
  UI_BACKFILL_MESSAGES_C,
  UI_BACKFILL_MESSAGES_D,
  UI_BACKFILL_MESSAGES_E,
  UI_BACKFILL_MESSAGES_F,
)

function language(index: 0 | 1): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(messages).map(([key, value]) => [key, value[index]]),
  )
}

export const EN_US_UI_BACKFILL_MESSAGES = language(0)
export const ZH_CN_UI_BACKFILL_MESSAGES = language(1)
