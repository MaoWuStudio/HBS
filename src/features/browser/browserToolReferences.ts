// SPDX-License-Identifier: MPL-2.0
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { browserPageKey, readBrowserPageTarget, type BrowserPageTarget } from '@shared/browser/browserPresentation'
import { isToolResultRecord, readCompletedToolData } from '@/features/chat/activity/toolResultReadback'
import { readToolCallBrowserDisplay } from '@shared/runtime/readback/toolCallDisplay'

/** References come from this call's retained result, never from whichever page is active now. */
export function browserToolTargets(call: ToolCall): BrowserPageTarget[] {
  const targets = new Map<string, BrowserPageTarget>()
  const add = (value: unknown) => { try { const target = readBrowserPageTarget(value); targets.set(browserPageKey(target), target) } catch { /* No inferred page identity. */ } }
  for (const target of readToolCallBrowserDisplay(call.displayJson)?.pages ?? []) add(target)
  const data = readCompletedToolData(call)?.data
  if (call.name === 'present_browser') add(data?.target)
  if (call.name === 'browser') {
    add(data?.target)
    const tabId = typeof data?.tabId === 'string' ? data.tabId : isToolResultRecord(data?.tab) && typeof data.tab.id === 'string' ? data.tab.id : undefined
    if (tabId) add({ engine: 'embedded', tabId })
  }
  const content = Array.isArray(data?.content) ? data.content : []
  const text = [call.result ?? '', ...content.flatMap(part => isToolResultRecord(part) && typeof part.text === 'string' ? [part.text] : [])]
  for (const value of text) for (const line of value.split('\n')) {
    const prefix = 'HBS page references (for present_browser): '
    if (!line.startsWith(prefix)) continue
    try { const refs: unknown = JSON.parse(line.slice(prefix.length)); if (Array.isArray(refs)) refs.forEach(add) } catch { /* Leave malformed output in the original result. */ }
  }
  return [...targets.values()]
}
