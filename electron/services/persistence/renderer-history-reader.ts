// SPDX-License-Identifier: MPL-2.0
import type { HistoryRead, HistoryResult } from './renderer-history-read-model'
import { createSqliteReadClient } from './sqlite-worker'

export const rendererHistoryReader = createSqliteReadClient<HistoryRead, HistoryResult>('renderer-history-worker')
