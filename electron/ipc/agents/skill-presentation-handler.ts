// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryEntry, AssetInventoryResult, AssetKind, SkillAsset } from '@shared/assets/assetContracts'
import { defaultSkillSlots, projectSkillEnablement, projectSkillPresentation, resolveEffectiveSkillEntries, skillOwner, SKILL_PRESENTATION_CHANNELS, type SkillPresentationMutation, type SkillPresentationState } from '@shared/assets/skillCatalog'
import { mutateSkillPresentationState, readSkillPresentationMutation, setSkillEnabledOverride } from '../../services/assets/skill-presentation-store'

interface InventoryScope { kinds?: AssetKind[]; workspacePath?: string | null; sessionId?: string | null }
interface SkillPresentationHandlerHost {
  /** Supplied by asset-handler's pinned-main-frame IPC adapter. */
  handle(channel: string, listener: (payload: unknown) => Promise<AssetInventoryResult>): unknown
  readInventory(scope: InventoryScope): Promise<AssetInventoryResult>
  changed(): void
}
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
function optionalSelector(value: unknown): string | null | undefined {
  if (value === null || value === undefined || typeof value === 'string') return value
  throw new Error('skill_presentation_scope_invalid')
}
function skills(inventory: AssetInventoryResult): AssetInventoryEntry<SkillAsset>[] {
  return inventory.assets.filter((entry): entry is AssetInventoryEntry<SkillAsset> => entry.kind === 'skill' && entry.asset.kind === 'skill')
}
function validateSelection(inventory: AssetInventoryResult, mutation: SkillPresentationMutation, state: SkillPresentationState): void {
  const snapshot = inventory.skillPresentation
  if (!snapshot) throw new Error('skill_presentation_catalog_unavailable')
  const entries = skills(inventory)
  if (mutation.action === 'set-skill' || mutation.action === 'reset-slots' || mutation.action === 'reset-skill' || mutation.action === 'set-enabled') {
    if (!entries.some((entry) => entry.asset.id === mutation.skillId)
      && !(mutation.action === 'reset-skill' && Object.hasOwn(state.skillOverrides, mutation.skillId))) throw new Error('skill_presentation_skill_not_found')
  }
  if (mutation.action === 'set-group' || mutation.action === 'reset-group') {
    if (!entries.some((entry) => skillOwner(entry).id === mutation.ownerId) && !snapshot.slots.some((slot) => slot.ownerId === mutation.ownerId)
      && !(mutation.action === 'reset-group' && Object.hasOwn(state.groupOverrides, mutation.ownerId))) throw new Error('skill_presentation_group_not_found')
  }
  if (mutation.action === 'set-skill' || mutation.action === 'set-group') {
    // Existing unavailable mounts remain editable/removable. Only live owners
    // may receive a new mount, including when the caller bypasses the picker.
    let previousSlots: string[]
    const effectiveEntries = resolveEffectiveSkillEntries(entries, state)
    if (mutation.action === 'set-skill') {
      previousSlots = effectiveEntries.find((entry) => entry.asset.id === mutation.skillId)!.asset.slots ?? []
    } else {
      const defaults = effectiveEntries.filter((entry) => skillOwner(entry).id === mutation.ownerId).map((entry) => entry.skillPresentation?.defaultSlots ?? defaultSkillSlots(entry.asset))
      const uniform = defaults.every((value) => JSON.stringify(value) === JSON.stringify(defaults[0]))
      const group = Object.hasOwn(state.groupOverrides, mutation.ownerId) ? state.groupOverrides[mutation.ownerId] : undefined
      previousSlots = group?.slots ?? (uniform ? defaults[0] ?? [] : [])
    }
    for (const id of mutation.slots ?? []) {
      if (previousSlots.includes(id)) continue
      const slot = snapshot.slots.find((candidate) => candidate.id === id)
      if (!slot) throw new Error('skill_presentation_slot_not_found')
      if (slot.dead) throw new Error('skill_presentation_slot_unavailable')
    }
    if (mutation.action === 'set-skill' && mutation.tags?.some((id) => !state.tags.some((tag) => tag.id === id && !tag.deleted))) throw new Error('skill_presentation_tag_not_found')
  }
}
function savedPresentation(inventory: AssetInventoryResult, state: SkillPresentationState, failure: unknown): AssetInventoryResult {
  return { ...inventory, skillPresentation: { state, slots: inventory.skillPresentation!.slots },
    assets: inventory.assets.map((entry) => {
      if (entry.kind !== 'skill' || entry.asset.kind !== 'skill') return entry
      const projected = projectSkillPresentation(entry as AssetInventoryEntry<SkillAsset>, state)
      return { ...projected, asset: { ...projected.asset, enabled: entry.asset.enabled } }
    }),
    errors: [...inventory.errors, { scope: 'profile', kind: 'skill', manifestPath: 'skill-presentation.json', message: `技能展示设置已保存；资产清单刷新失败，当前显示上次清单：${failure instanceof Error ? failure.message : String(failure)}` }],
  }
}
function savedEnablement(inventory: AssetInventoryResult, state: Awaited<ReturnType<typeof setSkillEnabledOverride>>, failure: unknown): AssetInventoryResult {
  return { ...inventory,
    assets: inventory.assets.map((entry) => entry.kind === 'skill' && entry.asset.kind === 'skill'
      ? projectSkillEnablement(entry as AssetInventoryEntry<SkillAsset>, state.invalidSkillIds.has(entry.asset.id) ? null : state)
      : entry),
    errors: [...inventory.errors, { scope: 'profile', kind: 'skill', manifestPath: 'skill-enablement.json', message: `技能启用状态已保存；资产清单刷新失败，当前显示上次清单：${failure instanceof Error ? failure.message : String(failure)}` }],
  }
}

export function registerSkillPresentationHandlers(host: SkillPresentationHandlerHost): void {
  host.handle(SKILL_PRESENTATION_CHANNELS.update, async (payload: unknown) => {
    if (!record(payload) || Object.keys(payload).some((key) => !['mutation', 'workspacePath', 'sessionId'].includes(key))) throw new Error('skill_presentation_request_invalid')
    const mutation = readSkillPresentationMutation(payload.mutation)
    const scope: InventoryScope = { kinds: ['skill'], workspacePath: optionalSelector(payload.workspacePath), sessionId: optionalSelector(payload.sessionId) }
    const inventory = await host.readInventory(scope)
    let fallback: (failure: unknown) => AssetInventoryResult
    if (mutation.action === 'set-enabled' || mutation.action === 'set-exposure') {
      const entry = skills(inventory).find(entry => entry.asset.id === mutation.skillId)
      if (!entry) throw new Error('skill_presentation_skill_not_found')
      const state = await setSkillEnabledOverride(mutation.skillId, mutation.action === 'set-enabled' ? mutation.enabled : {exposureMode: mutation.exposureMode, defaultEnabled: entry.skillPresentation?.defaultEnabled ?? entry.asset.enabled === true})
      fallback = (failure) => savedEnablement(inventory, state, failure)
    } else {
      const state = await mutateSkillPresentationState(mutation, (action, current) => validateSelection(inventory, action, current))
      fallback = (failure) => savedPresentation(inventory, state, failure)
    }
    try { host.changed() } catch (error) { console.warn('[skill-presentation] Settings saved, but change presentation failed:', error) }
    try { return await host.readInventory(scope) } catch (error) { return fallback(error) }
  })
}
