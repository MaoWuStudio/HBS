// SPDX-License-Identifier: MPL-2.0
import { useCallback, useLayoutEffect, useRef } from 'react'
import { useWorkbenchUi, type Confirmation } from './workbenchUi'

/** Bind a decision to its initiating view and target, even while that view refreshes. */
export function useScopedConfirmation<State>(state: State) {
  const { confirm } = useWorkbenchUi()
  const latest = useRef(state)
  const pending = useRef<{ id: string; controller: AbortController; isCurrent: (next: State) => boolean } | null>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      pending.current?.controller.abort()
      pending.current = null
    }
  }, [])
  useLayoutEffect(() => {
    latest.current = state
    const active = pending.current
    if (active && !active.isCurrent(state)) active.controller.abort()
  })
  return useCallback(async (id: string, value: Omit<Confirmation, 'signal'>, isCurrent: (next: State) => boolean) => {
    if (!mounted.current || pending.current?.id === id || !isCurrent(latest.current)) return false
    pending.current?.controller.abort()
    const controller = new AbortController()
    pending.current = { id, controller, isCurrent }
    try {
      const accepted = await confirm({ ...value, signal: controller.signal })
      return accepted && !controller.signal.aborted && isCurrent(latest.current)
    } finally {
      if (pending.current?.controller === controller) pending.current = null
    }
  }, [confirm])
}
