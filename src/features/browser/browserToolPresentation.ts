// SPDX-License-Identifier: MPL-2.0
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { type BrowserControllerIdentity } from '@shared/browser/browserPresentation'
import { readToolCallBrowserDisplay } from '@shared/runtime/readback/toolCallDisplay'

export const isBrowserTool = (name: string, displayJson?: string) => name === 'browser' || name === 'present_browser' || /(?:^|__)browser_[a-z_]+$/.test(name) || Boolean(readToolCallBrowserDisplay(displayJson))
export const browserToolAction = (call: ToolCall) => readToolCallBrowserDisplay(call.displayJson)?.action ?? call.name
export function browserControllerMatchesCall(owner: Pick<BrowserControllerIdentity, 'sessionId' | 'turnId' | 'callId'> | undefined, call: ToolCall): boolean {
  if (!owner) return false
  const ids = [call.id, call.providerToolCallRef?.toolCallId]
  if (ids.includes(owner.callId)) return true
  const prefix = 'hbs-harness-tool-invocation:v1:'
  if (!owner.callId.startsWith(prefix)) return false
  try { const parts: unknown = JSON.parse(owner.callId.slice(prefix.length)); return Array.isArray(parts) && parts.length === 5 && parts[0] === owner.sessionId && parts[1] === owner.turnId && typeof parts[3] === 'string' && ids.includes(parts[3]) } catch { return false }
}
