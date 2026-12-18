// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSectionDraft, useSectionDraftRef } from '@/features/configuration/sectionDrafts'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import type { AssetInventoryEntry, AssetInventoryResult, PromptModuleAsset } from '@shared/assets/assetContracts'
import type { UserProfile } from '@shared/agents/userProfile'
import { useAgentConfigurationRevision } from './useAgentConfigurationRevision'
import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'

const profilesCache = createConfigurationReadCache<AgentProfile[]>()
const inventoryCache = createConfigurationReadCache<AssetInventoryResult>((bridge, invalidate) => {
  bridge.onExtensionsChanged?.(invalidate)
})
const userProfileCache = createConfigurationReadCache<UserProfile>((bridge, invalidate) => {
  bridge.onUserProfileChanged?.(invalidate)
})

export function prototypeInputValue(event: React.SyntheticEvent<HTMLElement>): string {
  return event.currentTarget instanceof HTMLInputElement || event.currentTarget instanceof HTMLTextAreaElement || event.currentTarget instanceof HTMLSelectElement ? event.currentTarget.value : event.currentTarget.textContent ?? ''
}

export function downloadAgentJson(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a'); link.href = url; link.download = name.replace(/[\\/:*?"<>|]/g, '-'); link.click(); URL.revokeObjectURL(url)
}

export function usePrototypeAgentResources(
  workspacePath: string | null,
  includePersonaAssets: boolean,
  selectedId: string | null,
  setSelectedId: React.Dispatch<React.SetStateAction<string | null>>,
) {
  const configurationRevision = useAgentConfigurationRevision()
  const inventoryKey = JSON.stringify(workspacePath)
  const [profiles, setProfiles] = useSectionDraft('resources.profiles', () => profilesCache.peek('profiles') ?? [])
  const [userProfile, setUserProfile] = useState(() => includePersonaAssets ? userProfileCache.peek('userProfile') : undefined)
  const [inventory, setInventory] = useState(() => includePersonaAssets ? inventoryCache.peek(inventoryKey) ?? null : null)
  const [error, setError] = useState<string | null>(null)
  const [readErrors, setReadErrors] = useState<Partial<Record<'profiles' | 'assets' | 'userProfile', string>>>({})
  const [loading, setLoading] = useState(() => !profilesCache.peek('profiles') || includePersonaAssets && !inventoryCache.peek(inventoryKey))
  const [saving, setSaving] = useSectionDraft('resources.saving', false)
  const pending = useSectionDraftRef('resources.pending', false)
  const generation = useRef(0)
  const profileWrites = useSectionDraftRef('resources.writes', 0)
  const inventoryWorkspace = useRef(workspacePath)
  const publishProfiles = useCallback((next: AgentProfile[]) => {
    setProfiles(next)
    setSelectedId((id) => id && next.some((profile) => profile.id === id) ? id : null)
  }, [setSelectedId])
  const acceptProfiles = useCallback((next: AgentProfile[]) => {
    profileWrites.current++
    profilesCache.write('profiles', next)
    publishProfiles(next)
  }, [publishProfiles])
  const read = useCallback(async (force: boolean) => {
    const epoch = ++generation.current
    const writeRevision = profileWrites.current
    setLoading(!profilesCache.peek('profiles') || includePersonaAssets && !inventoryCache.peek(inventoryKey))
    if (inventoryWorkspace.current !== workspacePath) {
      inventoryWorkspace.current = workspacePath
      setInventory((current) =>
        current
          ? {
              ...current,
              roots: { ...current.roots, workspaceRoot: workspacePath },
              assets: current.assets.filter((entry) => entry.scope !== 'workspace'),
            }
          : null,
      )
    }
    const report = (key: keyof typeof readErrors, message?: string) => {
      if (epoch === generation.current) setReadErrors(current => ({ ...current, [key]: message }))
    }
    const assetsTask = (async () => {
      if (!includePersonaAssets) return
      try {
        const next = await inventoryCache.read(inventoryKey, () => window.workbench.listAssetManifests({ kinds: ['prompt-module', 'prompt-pack'], workspacePath }), force)
        if (epoch !== generation.current) return
        setInventory(next)
        report('assets', next.errors.map(item => item.message).join('\n') || undefined)
      } catch (failure) { report('assets', failure instanceof Error ? failure.message : String(failure)) }
    })()
    if (includePersonaAssets) void (async () => {
      try {
        const next = await userProfileCache.read('userProfile', () => window.workbench.getUserProfile(), force)
        if (epoch !== generation.current) return
        setUserProfile(next)
        report('userProfile')
      } catch (failure) { report('userProfile', failure instanceof Error ? failure.message : String(failure)) }
    })()
    const profilesTask = (async () => {
      try {
        const next = await profilesCache.read('profiles', () => window.workbench.loadAgentProfiles(), force)
        if (epoch !== generation.current || writeRevision !== profileWrites.current) return
        publishProfiles(next)
        report('profiles')
      } catch (failure) { if (writeRevision === profileWrites.current) report('profiles', failure instanceof Error ? failure.message : String(failure)) }
    })()
    try {
      await Promise.allSettled([assetsTask, profilesTask])
    } finally { if (epoch === generation.current) setLoading(false) }
  }, [includePersonaAssets, inventoryKey, publishProfiles, workspacePath])
  const refresh = useCallback(() => read(true), [read])
  useEffect(() => {
    void read(false)
    return () => { generation.current += 1 }
  }, [read, configurationRevision])
  useEffect(() => {
    if (!includePersonaAssets) return
    return window.workbench.onUserProfileChanged(profile => {
      userProfileCache.write('userProfile', profile)
      setUserProfile(profile)
    })
  }, [includePersonaAssets])
  const saveProfiles = useCallback(async (next: AgentProfile[]) => {
    if (pending.current) return false
    pending.current = true; setSaving(true)
    try { const saved = await window.workbench.saveAgentProfiles(next); acceptProfiles(saved); setError(null); return true }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); return false }
    finally { pending.current = false; setSaving(false) }
  }, [acceptProfiles])
  const profile = profiles.find((item) => item.id === selectedId) ?? profiles.find((item) => item.defaultForChat) ?? profiles[0] ?? null
  const updateProfile = (update: (profile: AgentProfile) => AgentProfile) => profile ? saveProfiles(profiles.map((item) => item.id === profile.id ? update(item) : item)) : Promise.resolve(false)
  const modules = useMemo(() => includePersonaAssets
    ? inventory?.assets.filter((entry): entry is AssetInventoryEntry<PromptModuleAsset> => entry.asset.kind === 'prompt-module') ?? []
    : [], [includePersonaAssets, inventory])
  const run = async (action: () => Promise<unknown>) => {
    try { await action(); setError(null) } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
  }
  return { profiles, profile, selectedId, setSelectedId, inventory, inventoryReady: inventory !== null, modules, userProfile, error: error ?? (Object.values(readErrors).filter(Boolean).join('\n') || null), setError, loading, saving, refresh, saveProfiles, acceptProfiles, updateProfile, run, workspacePath }
}
export type PrototypeAgentResources = ReturnType<typeof usePrototypeAgentResources>
