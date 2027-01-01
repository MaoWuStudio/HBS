// SPDX-License-Identifier: MPL-2.0
import { diagnosticKey } from '../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../harness/runtime-events/diagnostic-journal'
import type { LiveDelegationReceipts } from './live-delegation-receipts'
import type { ActiveLiveSession, LiveVoiceSessionAgentBridge, LiveVoiceSessionUpdate } from './live-session-contracts'
import { summarizeScreenReplyCheckpoint } from './live-session-utils'

interface UpdateBindings {
  readonly sessionId: string | undefined
  readonly transport: ActiveLiveSession
  readonly bridge: LiveVoiceSessionAgentBridge | undefined
  readonly canRecall: boolean
  readonly delegations: LiveDelegationReceipts
  current(): boolean
  screenCheckpoint(): boolean
  showReply(summary: string): void
}

/** A provider connection and its Host subscription share one set of delegation receipts. */
export function createLiveSessionUpdates(bindings: UpdateBindings) {
  const { sessionId, bridge, delegations, transport, canRecall } = bindings
  const { callId } = transport
  const accepts = (update: LiveVoiceSessionUpdate) => bindings.current()
    && (update.callId === undefined || update.callId === callId)
    && (!update.reference || update.reference.callId === callId)

  function push(update: LiveVoiceSessionUpdate) {
    if (!accepts(update) || !delegations.observe(update)) return
    if (sessionId && canRecall && update.kind === 'progress' && update.priority && update.triggerVoiceResponse
      && bridge?.captureFinding) {
      const reportedAt = update.reportedAt ?? Date.now()
      const receipt = bridge.captureFinding(sessionId, callId, reportedAt)
      if (receipt) {
        if (!receipt.canReadFinding()) return
        update = { ...update, ...receipt, reportedAt }
      }
    }
    delegations.forward(update, () => {
      if (!bindings.current()) return
      if (bindings.screenCheckpoint() && update.triggerVoiceResponse && update.summary.trim() && update.kind !== 'progress') {
        bindings.showReply(summarizeScreenReplyCheckpoint(update.summary))
      }
      transport.pushSessionUpdate(update)
    })
  }

  function subscribe() {
    if (!sessionId || !bridge || !bindings.current()) return
    try {
      const status = bridge.getInitialTaskStatus?.(sessionId, callId)
      if (status && status !== 'idle') transport.emit({ type: 'delegation_status', callId, sessionId, status })
    } catch {
      // Initial status is optional. A failed read must not prevent subsequent updates.
    }
    if (!bindings.current()) return
    try {
      const detach = bridge.subscribeSessionUpdates?.(sessionId, update => {
        if (!accepts(update)) return
        if (update.kind === 'completed' || update.kind === 'failed' || update.kind === 'cancelled') {
          recordDiagnostic({ kind: 'voice_delegation', session: diagnosticKey(sessionId), call: diagnosticKey(callId),
            voiceStage: 'result', state: update.kind, request: update.requestId && diagnosticKey(update.requestId),
            referenceChars: update.reference?.callId === callId ? update.reference.text.length : 0 })
        }
        push(update)
      }, canRecall ? callId : undefined)
      // A synchronous update can end the call before subscribe returns.
      if (bindings.current()) return detach
      detach?.()
    } catch {
      // Opening the voice channel does not require background progress.
    }
  }

  return { push, subscribe }
}
