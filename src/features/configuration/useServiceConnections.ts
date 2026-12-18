// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ServiceConfigurationRequest, ServiceConfigurationResult, ServiceConnectionSummary } from '@shared/contracts/serviceConnections'
import { useWorkbenchStore } from '@/store'

import { createConfigurationReadCache } from './configurationReadCache'
import { useAgentConfigurationRevision } from '@/features/agent/useAgentConfigurationRevision'

const serviceLists = createConfigurationReadCache<ServiceConfigurationResult>((host, invalidate) => {
  host.onServiceConnectionsChanged?.(invalidate)
  host.onExtensionsChanged?.(invalidate)
})

async function readServiceList(sessionId?: string | null, force = false) {
  const host = window.workbench
  const key = sessionId?.trim() ?? ''
  const result = await serviceLists.read(key, () => key
    ? host.configureService({ action: 'list' }, { sessionId: key })
    : host.configureService({ action: 'list' }), force)
  if (result.status !== 'completed' && serviceLists.peek(key) === result) serviceLists.invalidate(key)
  return result
}

export function useServiceConnections(active: boolean) {
  const currentSessionId = useWorkbenchStore(state => state.currentSessionId)
  const configurationRevision = useAgentConfigurationRevision()
  const key = currentSessionId?.trim() ?? ''
  const scopeRef = useRef(key)
  scopeRef.current = key
  const cached = serviceLists.peek(key)
  const [scope, setScope] = useState(key)
  const [connections, setConnections] = useState<ServiceConnectionSummary[]>(() => cached?.connections ?? [])
  const [loaded, setLoaded] = useState(() => Boolean(cached))
  const [error, setError] = useState<string | null>(null)
  const [connectionErrors, setConnectionErrors] = useState<Record<string, { message: string; kind?: string }>>({})
  const [busyKeys, setBusyKeys] = useState<readonly string[]>([])
  const epoch = useRef(0)
  const pendingKeys = useRef(new Set<string>())

  const invokeConfigure = useCallback((request: ServiceConfigurationRequest) => {
    const sessionId = currentSessionId?.trim()
    return sessionId
      ? window.workbench.configureService(request, { sessionId })
      : window.workbench.configureService(request)
  }, [currentSessionId])

  const refresh = useCallback(async (force = true) => {
    if (scopeRef.current !== key) return
    const request = ++epoch.current
    const result = await readServiceList(key, force)
    if (request !== epoch.current || scopeRef.current !== key) return
    setScope(key)
    if (result.status === 'completed' || result.status === 'partial') {
      const next = result.connections ?? []
      setConnections(next)
      setError(result.status === 'partial' ? result.message ?? '部分连接未能读取' : null)
      if (result.status === 'completed') {
        setConnectionErrors(current => Object.fromEntries(Object.entries(current).filter(([id]) => next.some(connection => connection.serverId === id))))
      }
    } else {
      setConnections([])
      setError(result.message ?? '读取连接失败')
    }
    setLoaded(true)
  }, [key])

  const clearConnectionError = useCallback((serverId: string) => {
    setConnectionErrors(current => {
      if (!(serverId in current)) return current
      const next = { ...current }
      delete next[serverId]
      return next
    })
  }, [])

  useEffect(() => {
    if (!active) return
    let alive = true
    const read = () => {
      void refresh(false).catch(failure => {
        if (alive) {
          setScope(key); setConnections(serviceLists.peek(key)?.connections ?? []); setLoaded(true)
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      })
    }
    read()
    const stop = window.workbench.onServiceConnectionsChanged(read)
    const stopExtensions = window.workbench.onExtensionsChanged(read)
    return () => {
      alive = false
      epoch.current++
      stop()
      stopExtensions()
    }
  }, [active, key, refresh, configurationRevision])

  const resolveRequestServerId = (request: ServiceConfigurationRequest): string | undefined => {
    if ('serverId' in request && typeof request.serverId === 'string') return request.serverId
    if (request.action === 'credential' && request.target.kind !== 'search') return request.target.serverId
    return undefined
  }

  const run = async (request: ServiceConfigurationRequest) => {
    const serverId = resolveRequestServerId(request)
    const lockKey = request.action === 'cancel_auth'
      ? `cancel_auth:${serverId ?? ''}`
      : serverId
        ? `server:${serverId}`
        : `action:${request.action}`
    if (pendingKeys.current.has(lockKey)) return
    pendingKeys.current.add(lockKey)
    setBusyKeys([...pendingKeys.current])
    setError(null)
    if (serverId && request.action !== 'cancel_auth') clearConnectionError(serverId)

    const reportFailure = (message: string, kind?: string) => {
      if (serverId) setConnectionErrors(current => ({ ...current, [serverId]: { message, kind } }))
      else setError(message)
    }

    try {
      const result = await invokeConfigure(request)
      if (result.status !== 'completed' && !(request.action === 'authenticate' && result.status === 'needs_input')) {
        reportFailure(result.message ?? result.authentication?.error ?? '操作未完成')
      } else {
        await refresh()
        const verification = result.verification
        if (verification && typeof verification === 'object' && 'ok' in verification && verification.ok === false) {
          const errors = 'errors' in verification && Array.isArray(verification.errors)
            ? verification.errors.filter((item): item is string => typeof item === 'string')
            : []
          const diagnostic = 'diagnostic' in verification ? verification.diagnostic : undefined
          const kind = diagnostic && typeof diagnostic === 'object' && 'kind' in diagnostic && typeof diagnostic.kind === 'string'
            ? diagnostic.kind
            : undefined
          reportFailure(errors.join('；') || result.message || '检查连接未通过', kind)
        }
      }
      return result
    } catch (failure) {
      reportFailure(failure instanceof Error ? failure.message : String(failure))
    } finally {
      pendingKeys.current.delete(lockKey)
      setBusyKeys([...pendingKeys.current])
    }
  }

  const isServerBusy = useCallback((serverId: string) => busyKeys.includes(`server:${serverId}`), [busyKeys])
  const busy = busyKeys.length > 0

  const scoped = scope === key
  return { connections: scoped ? connections : cached?.connections ?? [], loaded: scoped ? loaded : Boolean(cached),
    refresh, run, error: scoped ? error : null, connectionErrors, clearConnectionError, busy, isServerBusy }
}

interface SharedServiceConnectionsState {
  connections: readonly ServiceConnectionSummary[]
  loaded: boolean
  sessionId: string | null
  workbenchRef: unknown
  listeners: Set<() => void>
  stopServices?: () => void
  stopExtensions?: () => void
  epoch: number
}

const sharedState: SharedServiceConnectionsState = {
  connections: [],
  loaded: false,
  sessionId: null,
  workbenchRef: undefined,
  listeners: new Set(),
  epoch: 0,
}

function notifySharedListeners() {
  for (const listener of sharedState.listeners) listener()
}

async function refreshSharedServiceConnections(sessionId?: string | null, force = false): Promise<void> {
  const host = typeof window !== 'undefined' ? window.workbench : undefined
  if (!host || typeof host.configureService !== 'function') {
    sharedState.connections = []
    sharedState.loaded = true
    notifySharedListeners()
    return
  }
  const requestEpoch = ++sharedState.epoch
  const trimmedSessionId = sessionId?.trim() || undefined
  try {
    const result = await readServiceList(trimmedSessionId, force)
    if (requestEpoch !== sharedState.epoch) return
    if (result.status === 'completed' || result.status === 'partial') {
      sharedState.connections = result.connections ?? []
    }
    sharedState.loaded = true
    notifySharedListeners()
  } catch {
    if (requestEpoch !== sharedState.epoch) return
    sharedState.loaded = true
    notifySharedListeners()
  }
}

/**
 * Shared read-only subscription to MCP service connections for lightweight chat UI
 * (such as multiple `<plugin-card>` widgets in the same conversation) without duplicating IPC lists.
 */
export function useSharedServiceConnections(active: boolean) {
  const currentSessionId = useWorkbenchStore(state => state.currentSessionId)
  const [, setVersion] = useState(0)

  useEffect(() => {
    if (!active) return
    const host = typeof window !== 'undefined' ? window.workbench : undefined
    if (sharedState.workbenchRef !== host) {
      sharedState.stopServices?.()
      sharedState.stopExtensions?.()
      sharedState.stopServices = undefined
      sharedState.stopExtensions = undefined
      sharedState.connections = []
      sharedState.loaded = false
      sharedState.workbenchRef = host
      sharedState.epoch++
    }
    const listener = () => setVersion(v => v + 1)
    const wasEmpty = sharedState.listeners.size === 0
    sharedState.listeners.add(listener)

    const sessionChanged = sharedState.sessionId !== (currentSessionId ?? null)
    sharedState.sessionId = currentSessionId ?? null

    if (wasEmpty) {
      const reload = () => { void refreshSharedServiceConnections(sharedState.sessionId) }
      reload()
      sharedState.stopServices = host?.onServiceConnectionsChanged?.(reload)
      sharedState.stopExtensions = host?.onExtensionsChanged?.(reload)
    } else if (sessionChanged || !sharedState.loaded) {
      void refreshSharedServiceConnections(sharedState.sessionId)
    }

    return () => {
      sharedState.listeners.delete(listener)
      if (sharedState.listeners.size === 0) {
        sharedState.stopServices?.()
        sharedState.stopExtensions?.()
        sharedState.stopServices = undefined
        sharedState.stopExtensions = undefined
        sharedState.connections = []
        sharedState.loaded = false
        sharedState.epoch++
      }
    }
  }, [active, currentSessionId])

  const refresh = useCallback(
    () => refreshSharedServiceConnections(currentSessionId, true),
    [currentSessionId],
  )

  return {
    connections: sharedState.sessionId === (currentSessionId ?? null) ? sharedState.connections : serviceLists.peek(currentSessionId?.trim() ?? '')?.connections ?? [],
    loaded: sharedState.sessionId === (currentSessionId ?? null) && sharedState.loaded,
    refresh,
  }
}
