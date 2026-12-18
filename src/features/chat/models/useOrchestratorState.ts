// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  DEFAULT_ORCHESTRATOR_SETTINGS,
  normalizeOrchestratorSettings,
  normalizeSessionOrchestratorConfig,
  readSessionOrchestratorConfig,
  resolveDefaultOrchestratorModelSlot,
  SESSION_ORCHESTRATOR_METADATA_KEY,
  type OrchestratorModelSlot,
  type OrchestratorSettings,
  type OrchestratorSettingsUpdate,
  type SessionOrchestratorConfig,
} from '@shared/agents/orchestratorSettings'
import { useWorkbenchStore } from '@/store'
import { hydrateSessionIndexEntryMetadata } from '@/store/sessionIndexMetadataHydration'
import { persistRendererSessionMetadataPatch } from '@/store/sessionMetadataPatch'
import type { RendererSafeSessionMetadataValue } from '@shared/chat/sessionHostCommands'
import { createConfigurationReadCache, getConfigurationRevision, subscribeConfigurationRevision } from '@/features/configuration/configurationReadCache'
import { useModelSelectorPreferences } from './modelSelectorPreferences'
import {
  listSelectableOrchestratorModels,
  toOrchestratorModelCandidates,
} from './orchestratorModelCatalog'

const DRAFT_STORAGE_KEY = 'hbs-orchestrator-draft.v1'
const DRAFT_CHANGE_EVENT = 'hbs:orchestrator-draft-changed'

const DEFAULT_DRAFT: SessionOrchestratorConfig = Object.freeze({
  version: 1,
  enabled: false,
  orchestratorModel: null,
})

let cachedDraftRaw: string | null | undefined
let cachedDraftSnapshot: SessionOrchestratorConfig = DEFAULT_DRAFT

function toSafeMetadataSlot(
  slot: OrchestratorModelSlot | null | undefined,
): RendererSafeSessionMetadataValue {
  if (!slot) return null
  return {
    provider: slot.provider,
    model: slot.model,
    ...(slot.thinkingTier !== undefined ? { thinkingTier: slot.thinkingTier } : {}),
    ...(slot.speedTier !== undefined ? { speedTier: slot.speedTier } : {}),
  }
}

export function serializeSessionOrchestratorConfig(
  config: SessionOrchestratorConfig,
): RendererSafeSessionMetadataValue {
  return {
    version: 1,
    enabled: config.enabled,
    orchestratorModel: toSafeMetadataSlot(config.orchestratorModel),
  }
}

export function readDraftOrchestratorConfig(): SessionOrchestratorConfig {
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(DRAFT_STORAGE_KEY)
  } catch {
    return cachedDraftSnapshot
  }
  if (raw === cachedDraftRaw) return cachedDraftSnapshot
  cachedDraftRaw = raw
  if (!raw) {
    cachedDraftSnapshot = DEFAULT_DRAFT
    return cachedDraftSnapshot
  }
  try {
    cachedDraftSnapshot = normalizeSessionOrchestratorConfig(JSON.parse(raw)) ?? DEFAULT_DRAFT
  } catch {
    cachedDraftSnapshot = DEFAULT_DRAFT
  }
  return cachedDraftSnapshot
}

export function updateDraftOrchestratorConfig(next: SessionOrchestratorConfig): void {
  const normalized = normalizeSessionOrchestratorConfig(next) ?? DEFAULT_DRAFT
  cachedDraftSnapshot = normalized
  try {
    const encoded = JSON.stringify(normalized)
    window.localStorage.setItem(DRAFT_STORAGE_KEY, encoded)
    cachedDraftRaw = encoded
  } catch {
    cachedDraftRaw = undefined
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(DRAFT_CHANGE_EVENT))
  }
}

export function buildDraftSessionOrchestratorMetadata(): Record<string, RendererSafeSessionMetadataValue> {
  const draft = readDraftOrchestratorConfig()
  if (!draft.enabled && !draft.orchestratorModel) return {}
  return {
    [SESSION_ORCHESTRATOR_METADATA_KEY]: serializeSessionOrchestratorConfig(draft),
  }
}

function subscribeDraft(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === DRAFT_STORAGE_KEY) listener()
  }
  window.addEventListener(DRAFT_CHANGE_EVENT, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(DRAFT_CHANGE_EVENT, listener)
    window.removeEventListener('storage', onStorage)
  }
}

function useDraftOrchestratorConfig(): SessionOrchestratorConfig {
  return useSyncExternalStore(
    subscribeDraft,
    readDraftOrchestratorConfig,
    () => DEFAULT_DRAFT,
  )
}

let localGlobalSettings = DEFAULT_ORCHESTRATOR_SETTINGS
const globalListeners = new Set<() => void>()
const globalRead = createConfigurationReadCache<OrchestratorSettings>((host) => {
  host.onOrchestratorSettingsChanged?.(next => {
    if (window.workbench === host) publishGlobalSettings(next)
  })
})

function readGlobalSettings() {
  return typeof window === 'undefined' || !window.workbench
    ? localGlobalSettings
    : globalRead.peek('settings') ?? DEFAULT_ORCHESTRATOR_SETTINGS
}

function publishGlobalSettings(next: OrchestratorSettings) {
  const normalized = normalizeOrchestratorSettings(next)
  if (typeof window !== 'undefined' && window.workbench) globalRead.write('settings', normalized)
  else localGlobalSettings = normalized
  for (const listener of globalListeners) listener()
}

const inactiveSubscription = () => () => {}

function subscribeGlobalSettings(listener: () => void): () => void {
  globalListeners.add(listener)
  return () => {
    globalListeners.delete(listener)
  }
}

export function useGlobalOrchestratorSettings(active = true) {
  const settings = useSyncExternalStore(
    active ? subscribeGlobalSettings : inactiveSubscription,
    readGlobalSettings,
    () => DEFAULT_ORCHESTRATOR_SETTINGS,
  )
  const revision = useSyncExternalStore(active ? subscribeConfigurationRevision : inactiveSubscription, getConfigurationRevision, () => 0)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!active) return
    const workbench = typeof window !== 'undefined' ? window.workbench : undefined
    if (typeof workbench?.getOrchestratorSettings !== 'function') {
      publishGlobalSettings(DEFAULT_ORCHESTRATOR_SETTINGS)
      return
    }
    let alive = true
    const previous = globalRead.peek('settings')
    setLoading(!previous)
    void globalRead.read('settings', async () => normalizeOrchestratorSettings(await workbench.getOrchestratorSettings()),
      !workbench.onOrchestratorSettingsChanged).then(loaded => {
      if (!alive) return
      if (loaded !== previous && globalRead.peek('settings') === loaded) {
        for (const listener of globalListeners) listener()
      }
      setError(null)
    }).catch(failure => {
      if (alive) setError(failure instanceof Error ? failure.message : String(failure))
    }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [active, revision])

  const update = useCallback(async (patch: OrchestratorSettingsUpdate) => {
    const workbench = typeof window !== 'undefined' ? window.workbench : undefined
    if (typeof workbench?.setOrchestratorSettings !== 'function') {
      publishGlobalSettings({
        version: 1,
        orchestratorModel: Object.prototype.hasOwnProperty.call(patch, 'orchestratorModel')
          ? (patch.orchestratorModel ?? null)
          : (readGlobalSettings().orchestratorModel ?? null),
        executorModel: Object.prototype.hasOwnProperty.call(patch, 'executorModel')
          ? (patch.executorModel ?? null)
          : (readGlobalSettings().executorModel ?? null),
      })
      return
    }
    setSaving(true)
    try {
      const saved = await workbench.setOrchestratorSettings(patch)
      publishGlobalSettings(saved)
      setError(null)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSaving(false)
    }
  }, [])

  return { settings, loading, saving, error, update }
}

export function useResolvedGlobalOrchestratorSlots(settings: Readonly<OrchestratorSettings>) {
  const availableModels = useWorkbenchStore((state) => state.availableModels)
  const selectedModel = useWorkbenchStore((state) => state.selectedModel)
  const selectorPrefs = useModelSelectorPreferences()

  const selectableModels = useMemo(
    () => listSelectableOrchestratorModels(availableModels, selectorPrefs.channelOrder),
    [availableModels, selectorPrefs.channelOrder],
  )
  const candidates = useMemo(
    () => toOrchestratorModelCandidates(selectableModels),
    [selectableModels],
  )
  const selectedFallback = useMemo(() => {
    const matched = selectableModels.find(
      (model) => model.id === selectedModel || model.modelId === selectedModel,
    )
    if (!matched?.providerId) return undefined
    return { provider: matched.providerId, model: matched.modelId }
  }, [selectableModels, selectedModel])

  const resolvedOrchestratorSlot = useMemo(
    () => settings.orchestratorModel
      ?? resolveDefaultOrchestratorModelSlot('orchestrator', candidates, selectedFallback),
    [candidates, selectedFallback, settings.orchestratorModel],
  )
  const resolvedExecutorSlot = useMemo(
    () => settings.executorModel
      ?? resolveDefaultOrchestratorModelSlot('executor', candidates, selectedFallback),
    [candidates, selectedFallback, settings.executorModel],
  )

  return {
    selectableModels,
    resolvedOrchestratorSlot,
    resolvedExecutorSlot,
  }
}

export function useSessionOrchestratorState(sessionId: string | null, enabled = true) {
  const { settings: globalSettings } = useGlobalOrchestratorSettings(enabled)
  const {
    selectableModels,
    resolvedOrchestratorSlot: resolvedGlobalOrchestratorSlot,
    resolvedExecutorSlot: resolvedGlobalExecutorSlot,
  } = useResolvedGlobalOrchestratorSlots(globalSettings)
  const draftConfig = useDraftOrchestratorConfig()
  const session = useWorkbenchStore((state) => (
    sessionId ? state.sessions.find((item) => item.id === sessionId) ?? null : null
  ))
  const [optimisticBySession, setOptimisticBySession] = useState<
    Readonly<{ sessionId: string; config: SessionOrchestratorConfig }> | null
  >(null)
  const writeSequenceRef = useRef(0)

  useEffect(() => {
    setOptimisticBySession(null)
  }, [sessionId])

  const persistedSessionConfig = sessionId
    ? readSessionOrchestratorConfig(session?.metadata)
    : null

  const activeConfig: SessionOrchestratorConfig = sessionId
    ? (optimisticBySession?.sessionId === sessionId
        ? optimisticBySession.config
        : persistedSessionConfig ?? DEFAULT_DRAFT)
    : draftConfig

  const persistSessionConfig = useCallback((next: SessionOrchestratorConfig) => {
    const normalized = normalizeSessionOrchestratorConfig(next) ?? DEFAULT_DRAFT
    if (!sessionId) {
      updateDraftOrchestratorConfig(normalized)
      return
    }
    setOptimisticBySession({ sessionId, config: normalized })
    const seq = ++writeSequenceRef.current
    const workbench = typeof window !== 'undefined' ? window.workbench : undefined
    const existingMeta = useWorkbenchStore.getState().sessions.find((item) => item.id === sessionId)?.metadata ?? {}
    const nextMeta = {
      ...existingMeta,
      [SESSION_ORCHESTRATOR_METADATA_KEY]: serializeSessionOrchestratorConfig(normalized),
    }
    useWorkbenchStore.setState((state) => ({
      sessions: state.sessions.map((item) => (
        item.id === sessionId ? hydrateSessionIndexEntryMetadata(item, nextMeta, 'patch') : item
      )),
    }))
    if (typeof workbench?.patchSessionState !== 'function') return
    void (async () => {
      try {
        const previous = typeof workbench.getSessionMetadata === 'function'
          ? (await workbench.getSessionMetadata(sessionId) ?? existingMeta)
          : existingMeta
        const result = await persistRendererSessionMetadataPatch({
          sessionId,
          previous,
          next: {
            ...previous,
            [SESSION_ORCHESTRATOR_METADATA_KEY]: serializeSessionOrchestratorConfig(normalized),
          },
        })
        if (result && seq === writeSequenceRef.current) {
          useWorkbenchStore.setState((state) => ({
            sessions: state.sessions.map((item) => (
              item.id === sessionId ? hydrateSessionIndexEntryMetadata(item, result.metadata, 'patch') : item
            )),
          }))
        }
      } catch {
        // Keep optimistic UI state only when host patch succeeds; revert on failure if still current.
        if (seq === writeSequenceRef.current) {
          setOptimisticBySession(null)
        }
      }
    })()
  }, [sessionId])

  const enable = useCallback(() => {
    persistSessionConfig({
      version: 1,
      enabled: true,
      orchestratorModel: activeConfig.orchestratorModel ?? null,
    })
    const workbench = typeof window !== 'undefined' ? window.workbench : undefined
    if (typeof workbench?.setOrchestratorSettings === 'function') {
      const seedPatch: OrchestratorSettingsUpdate = {
        ...(!globalSettings.orchestratorModel && resolvedGlobalOrchestratorSlot
          ? { orchestratorModel: resolvedGlobalOrchestratorSlot }
          : {}),
        ...(!globalSettings.executorModel && resolvedGlobalExecutorSlot
          ? { executorModel: resolvedGlobalExecutorSlot }
          : {}),
      }
      if (Object.keys(seedPatch).length > 0) {
        void workbench.setOrchestratorSettings(seedPatch)
          .then((saved) => publishGlobalSettings(saved))
          .catch(() => {})
      }
    }
  }, [
    activeConfig.orchestratorModel,
    globalSettings.executorModel,
    globalSettings.orchestratorModel,
    persistSessionConfig,
    resolvedGlobalExecutorSlot,
    resolvedGlobalOrchestratorSlot,
  ])

  const disable = useCallback(() => {
    if (!activeConfig.enabled) return
    persistSessionConfig({
      version: 1,
      enabled: false,
      orchestratorModel: activeConfig.orchestratorModel ?? null,
    })
  }, [activeConfig.enabled, activeConfig.orchestratorModel, persistSessionConfig])

  const setSessionOverride = useCallback((slot: OrchestratorModelSlot | null) => {
    persistSessionConfig({
      version: 1,
      enabled: activeConfig.enabled,
      orchestratorModel: slot,
    })
  }, [activeConfig.enabled, persistSessionConfig])

  const effectiveOrchestratorSlot = activeConfig.orchestratorModel ?? resolvedGlobalOrchestratorSlot ?? null
  const effectiveExecutorSlot = resolvedGlobalExecutorSlot ?? null

  return {
    enabled: activeConfig.enabled,
    sessionOverride: activeConfig.orchestratorModel ?? null,
    selectableModels,
    resolvedGlobalOrchestratorSlot,
    resolvedGlobalExecutorSlot,
    effectiveOrchestratorSlot,
    effectiveExecutorSlot,
    globalSettings,
    enable,
    disable,
    setSessionOverride,
  }
}
