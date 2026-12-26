// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useEffect, useRef, useState, type PropsWithChildren, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { DEFAULT_BUILTIN_MODULES, type BuiltinModuleId, type BuiltinModulesSnapshot } from '@shared/extensions/builtinModules'
import { useWorkbenchStore } from '@/store'
import { usePrototypeText } from '@/i18n/usePrototypeText'

interface BuiltinModuleRegistryValue {
  snapshot: BuiltinModulesSnapshot
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  setEnabled: (moduleId: BuiltinModuleId, enabled: boolean) => Promise<void>
}
const Registry = createContext<BuiltinModuleRegistryValue>({ snapshot: DEFAULT_BUILTIN_MODULES, loading: false, error: null, refresh: async () => {}, setEnabled: async () => { throw new Error('请在桌面应用中管理内建模块。') } })

export function BuiltinModuleRegistryProvider({ children }: PropsWithChildren) {
  const uiText = usePrototypeText()
  const snapshot = useWorkbenchStore((state) => state.builtinModules)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  const apply = useCallback((next: BuiltinModulesSnapshot) => {
    useWorkbenchStore.setState({ builtinModules: next })
    setError(null); setLoading(false)
  }, [])
  const refresh = useCallback(async () => {
    const epoch = ++generation.current
    const read = window.workbench?.builtinModulesRead
    if (!read) { setLoading(false); setError(uiText('请在桌面应用中管理内建模块。')); return }
    try {
      const result = await read()
      if (epoch !== generation.current) return
      if (result.ok) apply(result.value)
      else setError(result.error.message)
    } catch (failure) { if (epoch === generation.current) setError(failure instanceof Error ? failure.message : uiText('内建模块设置读取失败，请重试。')) }
    finally { if (epoch === generation.current) setLoading(false) }
  }, [apply, uiText])
  const setEnabled = useCallback(async (moduleId: BuiltinModuleId, enabled: boolean) => {
    const write = window.workbench?.builtinModulesSetEnabled
    if (!write) throw new Error(uiText('请在桌面应用中管理内建模块。'))
    const epoch = ++generation.current
    const result = await write({ moduleId, enabled })
    if (!result.ok) throw new Error(result.error.message)
    if (epoch === generation.current) apply(result.value)
  }, [apply, uiText])
  useEffect(() => {
    const unsubscribe = window.workbench?.onBuiltinModulesChanged?.((next) => { generation.current += 1; apply(next) })
    void refresh()
    return () => { generation.current += 1; unsubscribe?.() }
  }, [apply, refresh])
  return <Registry.Provider value={{ snapshot, loading, error, refresh, setEnabled }}>{children}</Registry.Provider>
}

export function useBuiltinModules() { return useContext(Registry) }
export function useBuiltinModuleEnabled(moduleId: BuiltinModuleId): boolean { return useBuiltinModules().snapshot.modules[moduleId] }

export function BuiltinModuleViewGuard({ moduleId, children }: { moduleId: BuiltinModuleId; children: (visible: boolean) => ReactNode }) {
  const uiText = usePrototypeText()
  const enabled = useBuiltinModuleEnabled(moduleId)
  const visited = useRef(enabled)
  if (enabled) visited.current = true
  return <div className="builtin-module-route">
    {visited.current && <div className="builtin-module-route__content" hidden={!enabled}>{children(enabled)}</div>}
    {!enabled && <div className="extension-empty"><p>{uiText('此内建模块已停用，已有页面状态已保留。')}</p><Link to="/plugins?tab=installed">{uiText('管理内建模块')}</Link></div>}
  </div>
}
