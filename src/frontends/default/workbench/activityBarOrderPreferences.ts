// SPDX-License-Identifier: MPL-2.0

import { useCallback, useEffect, useState } from 'react'

export const ACTIVITY_BAR_ORDER_STORAGE_KEY = 'hbs.workbench.activity-bar-order.v1'
const ACTIVITY_BAR_ORDER_CHANGED_EVENT = 'hbs:activity-bar-order-changed'

function dedupeIds(rawIds: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of rawIds) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function loadOrderRecord(): { schemaVersion: 1; order: string[] } {
  if (typeof localStorage === 'undefined') return { schemaVersion: 1, order: [] }
  const text = localStorage.getItem(ACTIVITY_BAR_ORDER_STORAGE_KEY)
  if (!text) return { schemaVersion: 1, order: [] }
  const parsed: unknown = JSON.parse(text)
  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || !('schemaVersion' in parsed)
    || parsed.schemaVersion !== 1
  ) {
    throw new Error('activity_bar_order_unsupported')
  }
  const rawOrder = 'order' in parsed && Array.isArray(parsed.order) ? parsed.order : []
  return { schemaVersion: 1, order: dedupeIds(rawOrder) }
}

export function readActivityBarOrder(): string[] {
  try {
    return loadOrderRecord().order
  } catch {
    return []
  }
}

export function writeActivityBarOrder(order?: readonly string[]): boolean {
  if (typeof localStorage === 'undefined') return false
  try {
    const cleaned = order ? dedupeIds(order) : []
    if (cleaned.length === 0) {
      localStorage.removeItem(ACTIVITY_BAR_ORDER_STORAGE_KEY)
    } else {
      localStorage.setItem(
        ACTIVITY_BAR_ORDER_STORAGE_KEY,
        JSON.stringify({ schemaVersion: 1, order: cleaned }),
      )
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(ACTIVITY_BAR_ORDER_CHANGED_EVENT))
    }
    return true
  } catch {
    return false
  }
}

export {orderedItems as resolveOrderedActivityBarItems} from '@shared/commands/commandLayout'

export function mergeActivityBarOrderUpdate(
  savedOrder: readonly string[],
  visibleOrderedIds: readonly string[],
): string[] {
  const cleanVisible = dedupeIds(visibleOrderedIds)
  const base = dedupeIds([...savedOrder, ...cleanVisible])
  if (cleanVisible.length === 0) return base
  const visibleSet = new Set(cleanVisible)
  let cursor = 0
  return base.map((id) => {
    if (!visibleSet.has(id)) return id
    const next = cleanVisible[cursor]
    cursor += 1
    return next ?? id
  })
}

export function useActivityBarOrder() {
  const [order, setOrder] = useState<string[]>(() => readActivityBarOrder())

  useEffect(() => {
    const sync = () => setOrder(readActivityBarOrder())
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === ACTIVITY_BAR_ORDER_STORAGE_KEY) sync()
    }
    window.addEventListener(ACTIVITY_BAR_ORDER_CHANGED_EVENT, sync)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(ACTIVITY_BAR_ORDER_CHANGED_EVENT, sync)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  const commitVisibleOrder = useCallback((visibleOrderedIds: string[]) => {
    const next = mergeActivityBarOrderUpdate(readActivityBarOrder(), visibleOrderedIds)
    setOrder(next)
    writeActivityBarOrder(next)
  }, [])

  const resetOrder = useCallback(() => {
    setOrder([])
    writeActivityBarOrder(undefined)
  }, [])

  return { order, commitVisibleOrder, resetOrder }
}
