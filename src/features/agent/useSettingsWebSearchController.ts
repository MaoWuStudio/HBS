// SPDX-License-Identifier: MPL-2.0
import { isStandardWebSearchProvider } from '@shared/contracts/webSearch'
import { useCallback, useMemo, useRef, useState } from 'react'
import { WEB_SEARCH_MAX_RESULTS } from '@shared/tools/webSearchLimits'

import type {
  WebSearchConnectionTestDto,
  WebSearchSettingsDto,
  WebSearchSettingsUpdatePayload,
} from '@shared/chat/workbenchProtocol'
import { useI18n } from '@/i18n/I18nProvider'
import { useSectionDraft, useSectionDraftRef } from '@/features/configuration/sectionDrafts'

type WebSearchProviderId = WebSearchSettingsDto['activeProviderId']

export interface SettingsWebSearchController {
  applySettings: (settings: WebSearchSettingsDto | null) => void
  receiveSettings: (settings: WebSearchSettingsDto) => void
  settings: WebSearchSettingsDto | null
  settingsRevision: number
  providerId: WebSearchProviderId
  maxResults: number
  apiKeyDraft: string
  clearApiKey: boolean
  saving: boolean
  testing: boolean
  error: string | null
  testResult: WebSearchConnectionTestDto | null
  testError: string | null
  selectProvider: (providerId: WebSearchProviderId) => void
  changeApiKey: (apiKey: string) => void
  changeMaxResults: (maxResults: number) => void
  setClearApiKey: (clearApiKey: boolean) => void
  save: () => Promise<void>
  testConnection: () => Promise<void>
  /** The selected provider has key / count edits that Host has not seen. */
  providerDirty: boolean
  /** Writes only the selected provider; the active fallback stays whatever it was. */
  saveProvider: () => Promise<boolean>
  /** Deletes the key and disables the provider; clears the fallback if it pointed here. */
  removeProvider: () => Promise<boolean>
}

export function useSettingsWebSearchController(): SettingsWebSearchController {
  const { t } = useI18n()
  const [settings, setSettings] = useSectionDraft<WebSearchSettingsDto | null>('search.settings', null)
  const [settingsRevision, setSettingsRevision] = useState(0)
  const [providerId, setProviderId] = useSectionDraft<WebSearchProviderId>('search.provider', 'disabled')
  const [maxResults, setMaxResults] = useSectionDraft('search.maxResults', WEB_SEARCH_MAX_RESULTS)
  const [apiKeyDraft, setApiKeyDraft] = useSectionDraft('search.apiKey', '')
  const [clearApiKey, setClearApiKeyState] = useSectionDraft('search.clearKey', false)
  const [saving, setSaving] = useSectionDraft('search.saving', false)
  const editing = useSectionDraftRef('search.editing', false)
  const [testing, setTesting] = useState(false)
  const testRevision = useRef(0)
  const [error, setError] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<WebSearchConnectionTestDto | null>(null)
  const [testError, setTestError] = useState<string | null>(null)

  const applySettings = useCallback((nextSettings: WebSearchSettingsDto | null) => {
    editing.current = false
    testRevision.current += 1
    setTesting(false)
    setSettings(nextSettings)
    setSettingsRevision((revision) => revision + 1)
    const activeProviderId = nextSettings?.activeProviderId ?? 'disabled'
    const activeProvider = nextSettings?.providers.find((provider) => provider.providerId === activeProviderId && isStandardWebSearchProvider(provider.providerId))
      ?? nextSettings?.providers.find((provider) => provider.providerId === 'brave')
      ?? nextSettings?.providers[0]
    setProviderId(activeProvider?.providerId ?? 'disabled')
    setMaxResults(activeProvider?.maxResults ?? WEB_SEARCH_MAX_RESULTS)
    setApiKeyDraft('')
    setClearApiKeyState(false)
    setTestResult(null)
    setTestError(null)
  }, [editing, setSettings, setProviderId, setMaxResults, setApiKeyDraft, setClearApiKeyState])

  const receiveSettings = useCallback((next: WebSearchSettingsDto) => {
    if (editing.current) setSettings(next)
    else applySettings(next)
  }, [applySettings, editing, setSettings])

  const selectedProvider = useMemo(
    () => settings?.providers.find((provider) => provider.providerId === providerId)
      ?? settings?.providers.find((provider) => provider.providerId === 'disabled')
      ?? null,
    [providerId, settings],
  )
  const providerDirty = Boolean(
    settings
    && (
      maxResults !== (selectedProvider?.maxResults ?? WEB_SEARCH_MAX_RESULTS)
      || apiKeyDraft.trim()
      || clearApiKey
    ),
  )

  const resetTestState = useCallback(() => {
    testRevision.current += 1
    setTesting(false)
    setTestResult(null)
    setTestError(null)
  }, [])

  const selectProvider = useCallback((nextProviderId: WebSearchProviderId) => {
    editing.current = true
    setProviderId(nextProviderId)
    setApiKeyDraft('')
    const provider = settings?.providers.find((entry) => entry.providerId === nextProviderId)
    setMaxResults(provider?.maxResults ?? WEB_SEARCH_MAX_RESULTS)
    setClearApiKeyState(false)
    resetTestState()
  }, [resetTestState, settings])

  const changeApiKey = useCallback((apiKey: string) => {
    editing.current = true
    setApiKeyDraft(apiKey)
    setClearApiKeyState(false)
    resetTestState()
  }, [resetTestState])

  const changeMaxResults = useCallback((nextMaxResults: number) => {
    editing.current = true
    setMaxResults(Math.max(1, Math.min(WEB_SEARCH_MAX_RESULTS, Math.trunc(nextMaxResults) || WEB_SEARCH_MAX_RESULTS)))
    resetTestState()
  }, [resetTestState])

  const setClearApiKey = useCallback((shouldClearApiKey: boolean) => {
    editing.current = true
    setClearApiKeyState(shouldClearApiKey)
    if (shouldClearApiKey) {
      setApiKeyDraft('')
    }
    resetTestState()
  }, [resetTestState])

  const save = useCallback(async () => {
    if (!window.workbench?.setWebSearchSettings) {
      setError(t('settings.webSearchUnavailable'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const providerStatus = providerId === 'disabled' ? 'disabled' : 'enabled'
      const nextSettings = await window.workbench.setWebSearchSettings({
        activeProviderId: providerId,
        providers: providerId === 'disabled'
          ? [{ providerId: 'brave', status: 'disabled', maxResults }]
          : [{
              providerId,
              status: providerStatus,
              maxResults,
              ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
              ...(clearApiKey ? { clearApiKey: true } : {}),
            }],
      })
      applySettings(nextSettings)
    } catch (saveError) {
      const message = saveError instanceof Error ? saveError.message : String(saveError)
      setError(message)
    } finally {
      setSaving(false)
    }
  }, [apiKeyDraft, applySettings, clearApiKey, maxResults, providerId, t])

  const testConnection = useCallback(async () => {
    if (!window.workbench?.testWebSearchConnection) {
      setTestError(t('settings.webSearchTestUnavailable'))
      return
    }
    if (providerDirty) {
      setTestError(t('settings.webSearchTestSaveFirst'))
      return
    }
    const revision = ++testRevision.current
    setTesting(true)
    setTestError(null)
    setTestResult(null)
    try {
      const result = await window.workbench.testWebSearchConnection({ providerId })
      if (revision !== testRevision.current) return
      setTestResult(result)
    } catch (failure) {
      if (revision !== testRevision.current) return
      const rawMessage = failure instanceof Error ? failure.message.trim() : String(failure ?? '').trim()
      setTestError(rawMessage || t('settings.webSearchTestFailedSafe'))
    } finally {
      if (revision === testRevision.current) setTesting(false)
    }
  }, [providerDirty, providerId, t])

  const writeProvider = useCallback(async (payload: WebSearchSettingsUpdatePayload) => {
    if (!window.workbench?.setWebSearchSettings) {
      setError(t('settings.webSearchUnavailable'))
      return false
    }
    setSaving(true)
    setError(null)
    try {
      const nextSettings = await window.workbench.setWebSearchSettings(payload)
      applySettings(nextSettings)
      // The dialog keeps editing the same provider; only the fallback card moves the active one.
      const saved = nextSettings.providers.find((provider) => provider.providerId === providerId)
      setProviderId(providerId)
      setMaxResults(saved?.maxResults ?? WEB_SEARCH_MAX_RESULTS)
      return true
    } catch (saveError) {
      const message = saveError instanceof Error ? saveError.message : String(saveError)
      setError(message)
      return false
    } finally {
      setSaving(false)
    }
  }, [applySettings, providerId, t])

  const saveProvider = useCallback(() => {
    if (providerId === 'disabled') return Promise.resolve(false)
    return writeProvider({
      providers: [{
        providerId,
        status: clearApiKey ? 'disabled' : 'enabled',
        maxResults,
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        ...(clearApiKey ? { clearApiKey: true } : {}),
      }],
    })
  }, [apiKeyDraft, clearApiKey, maxResults, providerId, writeProvider])

  const removeProvider = useCallback(() => {
    if (providerId === 'disabled') return Promise.resolve(false)
    return writeProvider({
      ...(settings?.activeProviderId === providerId ? { activeProviderId: 'disabled' } : {}),
      providers: [{ providerId, status: 'disabled', clearApiKey: true }],
    })
  }, [providerId, settings?.activeProviderId, writeProvider])

  return {
    applySettings,
    receiveSettings,
    settings,
    settingsRevision,
    providerId,
    maxResults,
    apiKeyDraft,
    clearApiKey,
    saving,
    testing,
    error,
    testResult,
    testError,
    selectProvider,
    changeApiKey,
    changeMaxResults,
    setClearApiKey,
    save,
    testConnection,
    providerDirty,
    saveProvider,
    removeProvider,
  }
}
