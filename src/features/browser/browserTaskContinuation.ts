// SPDX-License-Identifier: MPL-2.0
import type { BrowserControllerIdentity, BrowserPageTarget } from '@shared/browser/browserPresentation'
import { browserPageKey } from '@shared/browser/browserPresentation'
import type { BrowserWorkbenchState } from '@shared/browser/browserWorkbench'
import { isAgentExecutionActive } from '@shared/agents/agentTasks'
import { CHAT_USER_TURN_DRAFT_VERSION } from '@shared/chat/chatUserTurnDraft'
import { sendChatMessage } from '@/app/workbenchBridge'
import { translateActiveUiText } from '@/i18n/I18nProvider'
import { browserPageViews } from './browserPageState'

/** Capture whether the original owner is still waiting BEFORE releasing its browser gate. */
export async function prepareBrowserContinuation(owner: BrowserControllerIdentity | undefined, target: BrowserPageTarget): Promise<((state: BrowserWorkbenchState) => Promise<void>) | null> {
  if (!owner) return null
  const assertResumedOwner = (state: BrowserWorkbenchState) => {
    const resumed = browserPageViews(state).find(page => browserPageKey(page.target) === browserPageKey(target))?.control?.owner
    if (!resumed || resumed.sessionId !== owner.sessionId || resumed.turnId !== owner.turnId || resumed.callId !== owner.callId
      || resumed.rootSessionId !== owner.rootSessionId || resumed.taskId !== owner.taskId || resumed.executionId !== owner.executionId) throw new Error('browser_controller_changed')
  }
  if (owner.taskId && owner.rootSessionId) {
    const result = await window.workbench.agentTask({ type: 'detail', sessionId: owner.rootSessionId, taskId: owner.taskId })
    if (!result.ok) throw new Error(result.error)
    if (result.detail?.task.executions.some(execution => isAgentExecutionActive(execution.status))) return null
    return async (state) => {
      assertResumedOwner(state)
      const continued = await window.workbench.agentTask({ type: 'continue', sessionId: owner.rootSessionId!, taskId: owner.taskId!, requestId: crypto.randomUUID() })
      if (!continued.ok) throw new Error(continued.error)
    }
  }
  const current = await window.workbench.chatTurnControl({ type: 'read', sessionId: owner.sessionId })
  if (!current.ok) throw new Error(current.error)
  if (current.snapshot?.active) return null
  // A user pressed Resume after the prior response ended. This is a new, visible
  // user instruction through normal admission; it does not resume a paused Goal.
  const instruction = `继续之前的浏览器任务。人工接管已交还，请先重新观察页面，再决定下一步，不要重放旧点击。页面引用：${JSON.stringify(target)}`
  const userTurn = { version: CHAT_USER_TURN_DRAFT_VERSION, messageId: crypto.randomUUID(), displayContent: translateActiveUiText('继续浏览器任务') }
  return async (state) => {
    assertResumedOwner(state)
    await sendChatMessage(owner.sessionId, instruction, { backendType: 'native_agent', userTurn })
  }
}
