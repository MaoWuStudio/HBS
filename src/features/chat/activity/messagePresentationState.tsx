// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'

type PresentationValues = Map<string, unknown>
interface PresentationScope { values: PresentationValues; path: string }
const Context = createContext<PresentationScope | null>(null)

/** A view owns these ephemeral values; unmounting an offscreen row does not reset its disclosures. */
export function MessagePresentationScope({ values, name, children }: { values?: PresentationValues; name: string; children: ReactNode }) {
  const parent = useContext(Context)
  const scope = useMemo(() => {
    const store = values ?? parent?.values
    return store ? { values: store, path: `${values ? '' : parent?.path ?? ''}${JSON.stringify([name])}` } : null
  }, [values, parent, name])
  return <Context.Provider value={scope}>{children}</Context.Provider>
}

/** A virtualized row keeps cached presentation work only while its scope belongs to the view. */
export function useMessagePresentationSlot<T>(name: string, enabled: boolean) {
  const scope = useContext(Context)
  return useMemo(() => {
    if (!scope || !enabled) return undefined
    const key = scope.path + JSON.stringify([name])
    const existing = scope.values.get(key) as { current?: T } | undefined
    if (existing) return existing
    const slot: { current?: T } = {}
    scope.values.set(key, slot)
    return slot
  }, [scope, name, enabled])
}

/** The ordinary component state remains local when rendered outside a conversation view. */
export function useMessagePresentationState<T>(name: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const scope = useContext(Context)
  const key = scope ? `${scope.path}${JSON.stringify([name])}` : ''
  const [value, setValue] = useState<T>(() => scope?.values.has(key) ? scope.values.get(key) as T : typeof initial === 'function' ? (initial as () => T)() : initial)
  const set: Dispatch<SetStateAction<T>> = useCallback(next => setValue(previous => {
    const resolved = typeof next === 'function' ? (next as (value: T) => T)(previous) : next
    scope?.values.set(key, resolved)
    return resolved
  }), [key, scope])
  return [value, set]
}
