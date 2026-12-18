// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useEffect, useSyncExternalStore, type PropsWithChildren } from 'react'
import type { HbsTerminalClient } from '@hongbaoshu/frontend-api/plugin'
import { ENGLISH } from './translations'
import { ensurePluginLocaleLoaded, getPluginLocaleRevision, resolvePluginLocale, subscribePluginLocale, translatePluginText } from '../../shared/plugin-i18n'

export interface TerminalEnvironment { client: HbsTerminalClient; language: string; workspacePath?: string | null; sessionId?: string | null; pinnedSessionId?: string | null; contextReady?: boolean; openRequestId?: string; workspaceCollectionId?: string | null; openSettings?: () => void | Promise<void> }
const Environment = createContext<TerminalEnvironment | null>(null)
export function TerminalEnvironmentProvider({ value, children }: PropsWithChildren<{ value: TerminalEnvironment }>) {
  return <Environment.Provider value={value}>{children}</Environment.Provider>
}
export function useTerminalEnvironment() {
  const value = useContext(Environment)
  if (!value) throw new Error('TerminalEnvironmentProvider is required.')
  return value
}
export function usePrototypeText() {
  const { language } = useTerminalEnvironment()
  const revision = useSyncExternalStore(subscribePluginLocale, getPluginLocaleRevision, getPluginLocaleRevision)
  useEffect(() => {
    void ensurePluginLocaleLoaded(resolvePluginLocale(language))
  }, [language])
  return useCallback((source: string, params?: Record<string, string | number>) => {
    void revision
    return translatePluginText(language, source, ENGLISH, params)
  }, [language, revision])
}
