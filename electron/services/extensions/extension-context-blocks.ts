// SPDX-License-Identifier: MPL-2.0
import type { HbsExtensionContextBlock } from '@hongbaoshu/frontend-api/plugin'
import { isExtensionRecord } from './extension-manifest'

export function decodeExtensionContextBlocks(value: unknown, visibleOnly = false): HbsExtensionContextBlock[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('Invalid contextBlocks.')
  return value.map(block => {
    if (!isExtensionRecord(block) || typeof block.id !== 'string' || !block.id.trim() || typeof block.title !== 'string' || !block.title.trim()
      || visibleOnly && block.visibility !== 'user'
      || typeof block.content !== 'string' || block.placement !== undefined && block.placement !== 'runtime-context' && block.placement !== 'user-turn-tail') {
      throw new Error('Invalid extension context block.')
    }
    return { id: block.id, title: block.title, content: block.content, placement: block.placement ?? 'user-turn-tail' }
  })
}
