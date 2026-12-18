// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState } from 'react'
import type { AssetInventoryEntry, SkillAsset } from '@shared/assets/assetContracts'
import { resolveEffectiveSkillEntries } from '@shared/assets/skillCatalog'

/** A rebuildable view of the existing Host asset inventory; never a second registry. */
export function useChatSkillCatalog({ active, workspacePath, sessionId }: { active: boolean; workspacePath: string | null; sessionId?: string | null }) {
  const [revision, setRevision] = useState(0)
  const key = `${workspacePath ?? ''}\n${sessionId ?? ''}`
  const [state, setState] = useState<{ key: string | null; entries: AssetInventoryEntry<SkillAsset>[]; loading: boolean; error: string | null }>({ key: null, entries: [], loading: false, error: null })
  useEffect(() => {
    if (!active) return
    const refresh = () => setRevision((value) => value + 1)
    const releaseSkills = window.workbench?.onSkillPresentationChanged?.(refresh)
    const releaseExtensions = window.workbench?.onExtensionsChanged?.(refresh)
    const releaseWorkspaces = window.workbench?.onWorkspaceCollectionsChanged?.(refresh)
    return () => { releaseSkills?.(); releaseExtensions?.(); releaseWorkspaces?.() }
  }, [active])
  useEffect(() => {
    if (!active) return
    let disposed = false
    setState({ key, entries: [], loading: true, error: null })
    const load = async () => {
      try {
        const host = window.workbench
        if (!host?.listChatSkillManifests && !host?.listAssetManifests) throw new Error('当前环境无法读取技能清单。')
        // Only a legacy bridge lacks this method. A failed scope check must not expose the management inventory.
        const inventory = host.listChatSkillManifests
          ? await host.listChatSkillManifests({ workspacePath, sessionId })
          : await host.listAssetManifests({ kinds: ['skill'], workspacePath, sessionId })
        const entries = resolveEffectiveSkillEntries(inventory.assets.filter((entry): entry is AssetInventoryEntry<SkillAsset> => entry.kind === 'skill' && entry.asset.kind === 'skill'))
        if (!disposed) setState({ key, entries, loading: false, error: inventory.errors.length ? inventory.errors.map((error) => error.message).join('\n') : null })
      } catch (error) {
        if (!disposed) setState({ key, entries: [], loading: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    void load()
    return () => { disposed = true }
  }, [active, workspacePath, sessionId, key, revision])
  const entries = state.key === key ? state.entries : []
  const selectable = useMemo(()=>entries.filter(entry => entry.asset.enabled && !entry.availabilityError),[entries])
  return {
    entries, selectable, mounted: selectable.filter(entry => entry.asset.slots?.includes('chat.composer')),
    loading: active && (state.key !== key || state.loading),
    error: state.key === key ? state.error : null,
    retry: () => setRevision((value) => value + 1),
  }
}
