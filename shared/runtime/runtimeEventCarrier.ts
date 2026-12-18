// SPDX-License-Identifier: MPL-2.0
/** Minimal message shape used to rebuild durable runtime-event records. */
export interface RuntimeEventCarrierMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  timestamp: number
  meta?: Record<string, unknown>
}
