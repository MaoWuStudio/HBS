// SPDX-License-Identifier: MPL-2.0
import { browserPageKey, type BrowserControlState, type BrowserPageTarget } from './browserPresentation'
import type { BrowserWorkbenchState } from './browserWorkbench'

/** A chat preview belongs to one live controller on one document. A page link alone never qualifies. */
export function browserActivityDocument(state: Partial<BrowserWorkbenchState> | null, target: BrowserPageTarget) {
  if (!state?.enabled) return null
  let control: BrowserControlState | undefined
  let revision: number | undefined
  if (target.engine === 'headless') {
    const session = state.controlSessions?.find(item => item.sessionId === target.sessionId && item.connectionId === target.connectionId)
    const tab = session?.tabs.find(item => item.id === target.tabId)
    if (!session?.connected || !session.capabilities?.live || !session.capabilities.stablePages
      || !tab || tab.privatePage || !(session.controlledTabId ? session.controlledTabId === tab.id : tab.active)) return null
    control = session.control
    revision = tab.documentRevision
  } else if (target.engine === 'companion') {
    const tab = state.companion?.profiles.find(item => item.profileId === target.profileId)?.tabs.find(item => item.target.tabId === target.tabId)
    if (!tab || tab.phase !== 'running' && tab.phase !== 'ended') return null
    if (tab.phase === 'ended' && tab.control?.phase !== 'ended') return null
    control = tab.control
    revision = tab.documentRevision
  } else {
    const tab = state.tabs?.find(item => item.id === target.tabId)
    if (!tab || tab.privatePage || tab.loading) return null
    control = tab.control
    revision = tab.documentRevision
  }
  if (!control || control.phase === 'human' || control.observationRequired
    || revision === undefined || !Number.isSafeInteger(revision)) return null
  const { sessionId, turnId, callId, taskId, executionId } = control.owner
  const key = JSON.stringify([browserPageKey(target), sessionId, turnId, callId, taskId, executionId, control.revision, revision])
  const documentKey = JSON.stringify([browserPageKey(target), sessionId, turnId, callId, taskId, executionId, revision])
  return { key, revision, documentKey, phase: control.phase }
}

/** Frozen previews never grant permission for a fresh capture. */
export function browserActivityFrame(state: Partial<BrowserWorkbenchState> | null, target: BrowserPageTarget) {
  const doc = browserActivityDocument(state, target)
  return doc && (doc.phase === 'running' || doc.phase === 'waiting') ? { key: doc.key, revision: doc.revision } : null
}
