// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useEffect, useSyncExternalStore, type PropsWithChildren } from 'react'
import type { HbsGitReviewClient } from '@hongbaoshu/frontend-api/plugin'
import { ENGLISH } from './translations'
import { ensurePluginLocaleLoaded, getPluginLocaleRevision, resolvePluginLocale, subscribePluginLocale, translatePluginText } from '../../shared/plugin-i18n'

import { PluginFileIconModeProvider, type FileIconMode } from '../../shared/FileTypeIcon'

export interface DiffAppContext {
  workspacePath?: string; workspaceName?: string; sessionId?: string; sessionTitle?: string
  visible?: boolean; expanded?: boolean; floating?: boolean; transitioning?: boolean
  sidebarWidth?: number; sidebarCollapsed?: boolean; sidebarPeek?: boolean
  focusSessionOnFileSelect?: boolean
  selectedPath?: string | null; startLine?: number; openedAt?: number; refreshToken?: number; codeWrap?: boolean
  sessionFocus?: { path?: string | null; startLine?: number }
  editedFiles?: readonly { path: string; messageId: string; toolName?: string }[]
}
export type DiffWorkbenchAction =
  | { type: 'open-file' | 'focus-file'; path: string; startLine?: number }
  | { type: 'focus-source'; messageId: string }
  | { type: 'set-code-wrap'; value: boolean }
  | { type: 'open-git'; anchor?: { left: number; top: number; width: number; height: number } }
  | { type: 'notify'; level: 'info' | 'warning' | 'error' | 'success'; message: string }
  | { type: 'sidebar-hold' | 'sidebar-release' }
export interface DiffEnvironment { client: HbsGitReviewClient; language: string; theme: string; fileIconMode: FileIconMode; context: DiffAppContext; action(input: DiffWorkbenchAction): Promise<unknown> }
const Environment = createContext<DiffEnvironment | null>(null)
export function DiffEnvironmentProvider({ value, children }: PropsWithChildren<{ value: DiffEnvironment }>) {
  return <Environment.Provider value={value}><PluginFileIconModeProvider value={value.fileIconMode}>{children}</PluginFileIconModeProvider></Environment.Provider>
}
export function useDiffEnvironment() {
  const value = useContext(Environment)
  if (!value) throw new Error('DiffEnvironmentProvider is required.')
  return value
}
export function usePrototypeText() {
  const { language } = useDiffEnvironment()
  const revision = useSyncExternalStore(subscribePluginLocale, getPluginLocaleRevision, getPluginLocaleRevision)
  useEffect(() => {
    void ensurePluginLocaleLoaded(resolvePluginLocale(language))
  }, [language])
  return useCallback((source: string, params?: Record<string, string | number>) => {
    void revision
    return translatePluginText(language, source, ENGLISH, params)
  }, [language, revision])
}
