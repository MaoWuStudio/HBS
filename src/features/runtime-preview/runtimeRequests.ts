// SPDX-License-Identifier: MPL-2.0
import { useEffect } from 'react'
import { observeInspectableSessions, queryRuntime } from './runtimeRegistry'

export function useRuntimeRequests() {
  useEffect(() => {
    const pending = new Map<string,AbortController>()
    const host = window.workbench
    const release = host?.onGenUiRuntimeRequest?.(request => {
      const { id } = request
      const controller = new AbortController()
      pending.set(id, controller)
      void queryRuntime(request, controller.signal)
        .then(value => ({ id, value }), error => ({ id, error: String(error) }))
        .then(result => {
          if (pending.delete(id)) return host.genUiRuntimeReply(result)
        }).catch(() => {})
    }, id => {
      pending.get(id)?.abort()
      pending.delete(id)
    })
    const unsubscribe = observeInspectableSessions(sessionIds => {
      void host?.genUiRuntimeSessions?.(sessionIds).catch(() => {})
    })
    return () => {
      unsubscribe()
      release?.()
      for (const controller of pending.values()) controller.abort()
      pending.clear()
    }
  }, [])
}
