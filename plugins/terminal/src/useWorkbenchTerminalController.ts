// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import type { HbsTerminalState as TerminalWorkbenchState, HbsTerminalLaunchOptions } from '@hongbaoshu/frontend-api/plugin'
import { useTerminalEnvironment } from './environment'

const EMPTY_STATE: TerminalWorkbenchState = { enabled: true, revision: 0, sessions: [] }

export function useWorkbenchTerminalController({ visible = true }: { visible?: boolean } = {}) {
  const { client, workspacePath: cwd, sessionId, pinnedSessionId, contextReady = true, openRequestId, workspaceCollectionId } = useTerminalEnvironment()
  const [state, setState] = useState(EMPTY_STATE)
  const [selectedId, setSelected] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [launchOptions, setLaunchOptions] = useState<HbsTerminalLaunchOptions | null>(null)
  const openedRequest = useRef<string | undefined>(undefined)
  const [settledOpenRequest, setSettledOpenRequest] = useState<string | undefined>(undefined)
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())
  const pending = useRef(new Set<string>())
  const mounted = useRef(true)
  const clears = useRef(new Map<string, () => void>())
  const selections = useRef(new Map<string, () => string>())
  const lastBinding = useRef<string | null>(null)
  const available = Boolean(client)
  const loadOptions = async () => {
    try { const options = await client.request('getLaunchOptions', { workspaceCollectionId }); if (mounted.current) setLaunchOptions(options) }
    catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)) }
  }
  const accept = (next: TerminalWorkbenchState) => { if (mounted.current) setState((current) => next.revision >= current.revision ? next : current) }
  useEffect(() => {
    mounted.current = true
    if (!available) return
    const unsubscribe = client.subscribe(accept)
    void client.request('getState', {}).then(accept).catch((cause: unknown) => { if (mounted.current) setError(String(cause)) })
    return () => { mounted.current = false; unsubscribe() }
  }, [available, client])
  useEffect(() => {
    if (!available || !contextReady || !visible) return
    let current = true
    void client.request('getLaunchOptions', { workspaceCollectionId }).then(options => { if (current) setLaunchOptions(options) }).catch(cause => { if (current) setError(String(cause)) })
    return () => { current = false }
  }, [available, client, contextReady, cwd, sessionId, visible, workspaceCollectionId])
  useEffect(() => {
    if (!available || !contextReady || !visible || !openRequestId || openedRequest.current === openRequestId) return
    openedRequest.current = openRequestId
    setCreating(true); setError(null)
    void client.request('ensureOpened', { requestId: openRequestId, columns: 80, rows: 24 }).then(next => {
      accept(next)
      if (mounted.current && openedRequest.current === openRequestId) setSettledOpenRequest(openRequestId)
    })
      .catch(cause => { if (mounted.current && openedRequest.current === openRequestId) setError(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { if (mounted.current && openedRequest.current === openRequestId) setCreating(false) })
  }, [available, client, contextReady, visible, openRequestId])
  const current = pinnedSessionId
    ? state.sessions.find((session) => session.id === pinnedSessionId)
    : state.sessions.find((session) => session.id === (state.selectedId ?? selectedId)) ?? state.sessions[0]
  const selected = current?.id ?? ''
  const create = async (shellId?: string) => {
    if (!available || !state.enabled || pending.current.has('create')) return
    pending.current.add('create')
    setCreating(true)
    setError(null)
    try {
      const next = await client.request('create', { columns: 80, rows: 24, ...(shellId ? { shellId } : {}) })
      accept(next)
      if (mounted.current && openedRequest.current === openRequestId) setSettledOpenRequest(openRequestId)
      const session = next.sessions.at(-1)
      if (mounted.current && session) setSelected(session.id)
      return session
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { pending.current.delete('create'); if (mounted.current) setCreating(false) }
  }
  const action = async (run: () => Promise<TerminalWorkbenchState | void | string | null>, id = 'actions') => {
    if (pending.current.has(id)) return
    pending.current.add(id)
    setBusyIds(new Set(pending.current))
    setError(null)
    try {
      const next = await run()
      if (next && typeof next === 'object') accept(next)
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { pending.current.delete(id); if (mounted.current) setBusyIds(new Set(pending.current)) }
  }
  const bindingKey = (id: string) => JSON.stringify([sessionId ?? null, cwd ?? null, id])
  const select = (id: string) => {
    setSelected(id)
    const key = bindingKey(id)
    lastBinding.current = key
    void action(async () => {
      try { return await client.request('select', { id }) }
      catch (cause) { if (lastBinding.current === key) lastBinding.current = null; throw cause }
    }, id)
  }
  useEffect(() => {
    if (!visible || !contextReady || !available || !state.enabled || !selected || openRequestId && settledOpenRequest !== openRequestId) { lastBinding.current = null; return }
    const key = JSON.stringify([sessionId ?? null, cwd ?? null, selected])
    let active = true
    if (lastBinding.current !== key) {
      lastBinding.current = key
      void client.request('select', { id: selected }).then(next => {
        if (active && next) accept(next)
      }).catch((cause: unknown) => {
        if (!active) return
        if (lastBinding.current === key) lastBinding.current = null
        setError(cause instanceof Error ? cause.message : String(cause))
      })
    }
    return () => { active = false }
  }, [available, client, contextReady, cwd, selected, sessionId, state.enabled, visible, openRequestId, settledOpenRequest])
  const quote = (toAi: boolean) => {
    if (!current) return
    const selection = selections.current.get(current.id)?.()
    void action(() => client.request('quoteOutput', { id: current.id, ...(selection ? { selection } : {}), toAi }), current.id)
  }
  const changeDirectory = (directoryId: string) => current ? action(() => client.request('changeDirectory', { id: current.id, directoryId, workspaceCollectionId }), current.id) : Promise.resolve()
  return { client, state, selected, setSelected: select, current, error, setError, creating, busyIds, clears, selections, quote, available, cwd, create, action, launchOptions, loadOptions, changeDirectory }
}
