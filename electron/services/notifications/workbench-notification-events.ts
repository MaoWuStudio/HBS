// SPDX-License-Identifier: MPL-2.0
import { finishHumanDecision } from '../tools/permissions/protected-input-interlock'
import type { BrowserWindow } from 'electron'
import type { WorkbenchNotificationKind } from '@shared/contracts/workbenchNotifications'

export interface WorkbenchAttentionEvent { window: BrowserWindow; kind: WorkbenchNotificationKind; sessionId: string; id: string; assistantMessageId?: string }
const listeners = new Set<(event: WorkbenchAttentionEvent) => void>()
/** Presentation observation only; notification failure cannot settle or authorize the task. */
export function publishWorkbenchAttention(event: WorkbenchAttentionEvent): void {
  for (const listener of listeners) { try { listener(event) } catch (error) { console.error('[notifications] Could not present task attention:', error) } }
}
export function subscribeWorkbenchAttention(listener: (event: WorkbenchAttentionEvent) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export interface SubagentCompletionEvent { sessionId: string; id: string }
const subagentListeners = new Set<(event: SubagentCompletionEvent) => void>()
/** Runtime-owned completion facts; a branch relationship or model text is not a completion event. */
export function publishSubagentCompletion(event: SubagentCompletionEvent): void {
  for (const listener of subagentListeners) { try { listener(event) } catch (error) { console.error('[notifications] Could not present subagent completion:', error) } }
}
export function subscribeSubagentCompletion(listener: (event: SubagentCompletionEvent) => void): () => void {
  subagentListeners.add(listener)
  return () => { subagentListeners.delete(listener) }
}

const settled = new Set<(id: string) => void>()
export function settleWorkbenchDecision(id: string) {
  finishHumanDecision(id)
  for (const listener of settled) { try { listener(id) } catch (error) { console.error('[notifications] Decision observer:', error) } }
}
export function onWorkbenchDecisionSettled(listener: (id: string) => void) {
  settled.add(listener)
  return () => settled.delete(listener)
}
