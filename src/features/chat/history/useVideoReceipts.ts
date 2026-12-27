// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState } from 'react'
import type { RecoveredVideoReceipt } from '@shared/chat/videoReceipts'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { readChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'

function expectedKind(call: ToolCall) {
  if (call.status === 'completed' || call.arguments?.delivery === 'file_only') return
  return call.name === 'generate_audio' ? 'audio' : call.name === 'generate_video' ? 'video' : call.name === 'generate_3d' ? 'scene' : undefined
}

/** Restore only the local presentation. Never append to or replay the model transcript. */
export function useVideoReceipts(sessionId: string | null, messages: readonly ChatMessage[], visible: boolean) {
  const [state, setState] = useState<{ sessionId: string; receipts: RecoveredVideoReceipt[] }>()
  const needsRecovery = useMemo(() => messages.some(message => message.toolCalls?.some(expectedKind)), [messages])
  useEffect(() => {
    const api = window.workbench
    if (!visible || !sessionId || !needsRecovery || !api?.videoReceipts) return
    let request = 0
    const read = () => {
      const current = ++request
      void api.videoReceipts(sessionId).then(receipts => {
        if (request === current) setState({ sessionId, receipts })
      }).catch(() => { /* Leave the original activity intact if recovery is unavailable. */ })
    }
    const unsubscribe = api.onVideoReceipt?.(id => { if (id === sessionId) read() })
    read()
    return () => { ++request; unsubscribe?.() }
  }, [visible, sessionId, needsRecovery])
  return useMemo(() => {
    if (!needsRecovery || !state || state.sessionId !== sessionId || !state.receipts.length) return messages
    return messages.map(message => {
      if (message.role !== 'assistant' || !message.toolCalls?.length) return message
      let changed = false
      const toolCalls = message.toolCalls.map(call => {
        const kind = expectedKind(call)
        if (!kind) return call
        const match = state.receipts.find(r => r.callId === call.id && r.messageIds.includes(message.id)
          && readChatArtifactDeliveryResult(r.delivery)?.artifact.kind === kind)
        if (!match) return call
        changed = true
        return { ...call, status: 'completed' as const, result: JSON.stringify(match.delivery) }
      })
      return changed ? { ...message, toolCalls } : message
    })
  }, [messages, needsRecovery, sessionId, state])
}
