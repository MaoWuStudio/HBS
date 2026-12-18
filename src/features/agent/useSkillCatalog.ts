// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AssetInventoryEntry, AssetInventoryResult, SkillAsset } from '@shared/assets/assetContracts'
import { METHOD_ASSETS_UPDATED_EVENT, resolveEffectiveSkillEntries, type SkillPresentationMutation } from '@shared/assets/skillCatalog'
import { getBuiltinWritingSkillAssetEntries } from '@shared/assets/builtinWritingSkills'
import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'

const observedWindows = new WeakSet<Window>()
const skillReads = createConfigurationReadCache<AssetInventoryResult>((host, invalidate) => {
  host.onSkillPresentationChanged?.(invalidate)
  host.onExtensionsChanged?.(invalidate)
  if (!observedWindows.has(window)) {
    observedWindows.add(window)
    window.addEventListener(METHOD_ASSETS_UPDATED_EVENT, () => skillReads.invalidate())
  }
})

/** Views consume the Host asset directory; this hook holds only its current UI projection. */
export function useSkillCatalog({ workspacePath = null, sessionId, enabled = true }: { workspacePath?: string | null; sessionId?: string | null; enabled?: boolean } = {}) {
  const key = JSON.stringify([workspacePath, sessionId])
  const currentKey = useRef(key); currentKey.current = key
  const generation = useRef(0)
  const [stored, setStored] = useState<{ key: string; inventory: AssetInventoryResult } | null>(() => {
    const inventory = enabled && typeof window !== 'undefined' ? skillReads.peek(key) : undefined
    return inventory ? { key, inventory } : null
  })
  const [error, setError] = useState<{ key: string; message: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const scope = useMemo(() => ({ workspacePath, ...(sessionId ? { sessionId } : {}) }), [workspacePath, sessionId])
  const accept = useCallback((inventory: AssetInventoryResult) => {
    setStored({ key, inventory })
    setError(inventory.errors.length ? { key, message: inventory.errors.map((item) => item.message).join('\n') } : null)
  }, [key])
  const read = useCallback(async (force: boolean) => {
    const epoch = ++generation.current
    if (!window.workbench?.listAssetManifests) { setError({ key, message: '当前环境无法读取技能目录。' }); setLoading(false); return null }
    setLoading(true)
    try {
      const inventory = await skillReads.read(key, () => window.workbench.listAssetManifests({ kinds: ['skill'], ...scope }), force)
      if (inventory.errors.length) skillReads.invalidate(key)
      if (epoch === generation.current && currentKey.current === key) accept(inventory)
      return inventory
    } catch (failure) {
      if (epoch === generation.current && currentKey.current === key) setError({ key, message: failure instanceof Error ? failure.message : '技能目录读取失败。' })
      return null
    } finally { if (epoch === generation.current) setLoading(false) }
  }, [accept, key, scope])
  const refresh = useCallback(() => read(true), [read])
  useEffect(() => {
    if (!enabled) return
    void read(false)
    const unsubscribe = skillReads.subscribeChanges(() => { void read(false) })
    const changed = (event: Event) => {
      const target = (event as CustomEvent<{ workspacePath?: string | null }>).detail?.workspacePath
      if (target === undefined || target === workspacePath) void refresh()
    }
    window.addEventListener(METHOD_ASSETS_UPDATED_EVENT, changed)
    return () => { generation.current += 1; unsubscribe(); window.removeEventListener(METHOD_ASSETS_UPDATED_EVENT, changed) }
  }, [enabled, refresh, read, workspacePath])
  const update = useCallback(async (mutation: SkillPresentationMutation) => {
    if (!window.workbench?.updateSkillPresentation) throw new Error('当前环境无法保存技能标签或挂载。')
    setSaving(true)
    try {
      const inventory = await window.workbench.updateSkillPresentation({ ...scope, mutation })
      skillReads.write(key, inventory)
      if (inventory.errors.length) skillReads.invalidate(key)
      if (currentKey.current === key) {
        generation.current += 1
        accept(inventory)
        setLoading(false)
      }
      return inventory
    } catch (failure) { if (currentKey.current === key) setError({ key, message: failure instanceof Error ? failure.message : '技能配置保存失败。' }); throw failure }
    finally { setSaving(false) }
  }, [accept, key, scope])
  const inventory = stored?.key === key ? stored.inventory : null
  const entries = useMemo(() => {
    const read = inventory?.assets.filter((entry): entry is AssetInventoryEntry<SkillAsset> => entry.kind === 'skill' && entry.asset.kind === 'skill') ?? []
    return inventory?.skillPresentation ? read : [...getBuiltinWritingSkillAssetEntries(), ...read]
  }, [inventory])
  const effective = useMemo(() => resolveEffectiveSkillEntries(entries), [entries])
  return { inventory, entries, effective, presentation: inventory?.skillPresentation ?? null, loading, saving, error: error?.key === key ? error.message : null, refresh, update }
}
