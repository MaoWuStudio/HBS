// SPDX-License-Identifier: MPL-2.0
import type { HbsBrowserActivityPreview } from '@hongbaoshu/frontend-api/plugin'
import { browserActivityDocument, browserActivityFrame } from '@shared/browser/browserActivityFrame'
import { browserPageKey, type BrowserControlState, type BrowserPageTarget } from '@shared/browser/browserPresentation'
import type { BrowserControlActivity } from '@shared/browser/browserControlPlugin'
import type { BrowserWorkbenchState } from '@shared/browser/browserWorkbench'

/** Only live page controllers have a card identity. It expires on document, operation or owner changes. */
export function browserActivityPreviews(state: BrowserWorkbenchState): HbsBrowserActivityPreview[] {
  const result: HbsBrowserActivityPreview[] = []
  if (!state.enabled) return result
  function add(
    target: BrowserPageTarget,
    page: { title: string | null; documentRevision?: number; privatePage?: boolean },
    control: BrowserControlState | undefined,
    handoff: boolean,
    activity?: BrowserControlActivity,
    error?: string | null,
  ) {
    if (!control || page.privatePage) return
    const { sessionId, rootSessionId, turnId, callId, taskId, executionId } = control.owner
    const id = JSON.stringify([browserPageKey(target),sessionId,rootSessionId,turnId,callId,taskId,executionId,
      control.revision,control.phase,page.documentRevision])
    const doc = browserActivityDocument(state,target)
    result.push({
      id, sessionId, target, phase: control.phase, title: page.title || '',
      ...(activity?.action && { action: activity.action }),
      ...(activity?.status === 'failed' && { failure: activity.error || error || 'browser_action_failed' }),
      ...(doc && { documentKey: doc.documentKey }),
      canPreview: control.phase === 'running' && Boolean(browserActivityFrame(state,target)),
      canControl: handoff && control.phase !== 'ended' && control.phase !== 'pausing',
    })
  }
  for (const tab of state.tabs) {
    add({ engine:'embedded',tabId:tab.id },tab,tab.control,true,tab.automation,tab.lastError)
  }
  for (const session of state.controlSessions ?? []) {
    if (!session.connected || !session.connectionId || !session.capabilities?.stablePages) continue
    const tab = session.tabs.find(item => session.controlledTabId ? session.controlledTabId===item.id : item.active)
    if (tab) add({engine:'headless',sessionId:session.sessionId,connectionId:session.connectionId,tabId:tab.id},
      tab,session.control,session.capabilities.handoff,session.activity)
  }
  for (const profile of state.companion?.profiles ?? []) {
    for (const tab of profile.tabs) add(tab.target,tab,tab.control,true)
  }
  return result
}
