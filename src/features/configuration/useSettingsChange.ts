// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState } from 'react'
import { parseToolResultRecord } from '@/features/chat/message-list/toolCallPresentation'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { readSettingsOperationResult, type SettingsOperationResult } from '@shared/settings/settingsOperations'

export function useSettingsChange(call: ToolCall, sessionId?: string) {
  const initial = useMemo(() => readSettingsOperationResult(parseToolResultRecord(call)), [call])
  const [current, setCurrent] = useState<SettingsOperationResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const changeId = initial?.changeId
  const ownerSessionId = initial?.sessionId ?? sessionId
  useEffect(() => {
    setCurrent(null); setError(''); setConfirmed(false)
    if (!changeId || !ownerSessionId) return
    let active = true, revision = 0
    const stop = window.workbench?.onSettingsChangeUpdated?.((event) => {
      if (event.changeId !== changeId || event.sessionId !== ownerSessionId) return
      revision += 1
      const next = readSettingsOperationResult(event.result)
      if (active && next) {
        if (!next.changes.length && (next.status === 'blocked' || next.status === 'failed')) setError(next.message ?? 'settings_change_missing')
        else { setCurrent(next); setConfirmed(true) }
      }
    })
    const requestedRevision = revision
    void window.workbench?.getSettingsChange?.({ changeId, sessionId: ownerSessionId }).then((reply) => {
      if (!active || revision !== requestedRevision) return
      const next = readSettingsOperationResult(reply)
      if (next?.status === 'failed' && !next.changes.length) setError(next.message ?? 'settings_change_missing')
      else if (next) { setCurrent(next); setConfirmed(true) }
    }).catch((failure) => { if (active) setError(failure instanceof Error ? failure.message : String(failure)) })
    return () => { active = false; stop?.() }
  }, [changeId, ownerSessionId])
  const undo = async () => {
    if (!changeId || !ownerSessionId || busy || !confirmed) return
    setBusy(true); setError('')
    try {
      const next = await window.workbench.undoSettingsChange({ changeId, sessionId: ownerSessionId })
      if (next.changes.length || next.status === 'undone') setCurrent(next)
      if (next.message) setError(next.message)
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }
  return { result: current ?? initial, busy, error, undo, canUndo: Boolean(confirmed && ownerSessionId && (current ?? initial)?.changeId) }
}
