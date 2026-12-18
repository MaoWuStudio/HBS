// SPDX-License-Identifier: MPL-2.0
import { useCallback, useState, useSyncExternalStore } from 'react'

type WrapKind = 'code' | 'text'
const preferences = new Map<string, Partial<Record<WrapKind, boolean>>>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Session presentation preferences; code/text remain independent and survive row virtualization. */
export function useCodeBlockWrapping(scope: string | undefined, kind: WrapKind) {
  const [local, setLocal] = useState<Partial<Record<WrapKind, boolean>>>({})
  const read = useCallback(() => scope ? preferences.get(scope)?.[kind] : undefined, [scope, kind])
  const shared = useSyncExternalStore(subscribe, read, read)
  const wrap = (scope ? shared : local[kind]) ?? (kind === 'text')
  const setWrap = (value: boolean) => {
    if (!scope) {
      setLocal((previous) => ({ ...previous, [kind]: value }))
      return
    }
    preferences.set(scope, { ...preferences.get(scope), [kind]: value })
    listeners.forEach((listener) => listener())
  }
  return [wrap, setWrap] as const
}
