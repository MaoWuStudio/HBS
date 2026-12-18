// SPDX-License-Identifier: MPL-2.0

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ExtensionRemoteUpdateCheckResult,
  ExtensionRemoteUpdatesSnapshot,
} from '@shared/extensions/extensionContracts'

export interface UseExtensionRemoteUpdatesResult {
  readonly snapshot: ExtensionRemoteUpdatesSnapshot | null
  readonly updatesById: Readonly<Record<string, ExtensionRemoteUpdateCheckResult>>
  readonly availableCount: number
  readonly checking: boolean
  readonly lastCheckedAt: number | null
  readonly checkAll: () => Promise<ExtensionRemoteUpdatesSnapshot | null>
}

export function useExtensionRemoteUpdates(): UseExtensionRemoteUpdatesResult {
  const [snapshot, setSnapshot] = useState<ExtensionRemoteUpdatesSnapshot | null>(null)

  const revision = useRef(0)
  useEffect(() => {
    let active = true
    const host = window.workbench
    const reading = revision.current
    const read = host?.extensionsRemoteUpdatesRead
    if (typeof read === 'function') {
      void read()
        .then(result => {
          if (active && reading === revision.current && result.ok) setSnapshot(result.value)
        })
        .catch(() => undefined)
    }
    const unsubscribe = host?.onExtensionsRemoteUpdatesChanged?.(next => {
      revision.current++
      if (active) setSnapshot(next)
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  const checkAll = useCallback(async (): Promise<ExtensionRemoteUpdatesSnapshot | null> => {
    const fn = window.workbench?.extensionsRemoteUpdatesCheckAll
    if (typeof fn !== 'function') return snapshot
    const checking = revision.current
    try {
      const result = await fn()
      if (result.ok) {
        if (checking === revision.current) setSnapshot(result.value)
        return result.value
      }
      return null
    } catch {
      return null
    }
  }, [snapshot])

  const updatesById = useMemo(() => {
    const record: Record<string, ExtensionRemoteUpdateCheckResult> = {}
    for (const item of snapshot?.updates ?? []) {
      record[item.extensionId] = item
    }
    return record
  }, [snapshot?.updates])

  const availableCount = useMemo(
    () => (snapshot?.updates ?? []).filter(item => item.status === 'update-available').length,
    [snapshot?.updates],
  )

  return {
    snapshot,
    updatesById,
    availableCount,
    checking: snapshot?.checking ?? false,
    lastCheckedAt: snapshot?.lastCheckedAt ?? null,
    checkAll,
  }
}
