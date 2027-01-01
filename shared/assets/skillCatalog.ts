// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryEntry, AssetInventoryResult, SkillAsset } from './assetContracts'
import type { InstalledExtension } from '../extensions/extensionContracts'

export interface SkillSlotContribution { id: string; name: string; kind: 'ui' | 'agent'; description?: string }
export interface SkillSlot extends SkillSlotContribution { ownerId: string; ownerName: string; extensionId?: string; dead: boolean }
export interface SkillTag { id: string; name: string; sourceNames?: string[]; deleted?: boolean }
export interface SkillPresentationOverride { slots?: string[]; tags?: string[] }
export type SkillExposureMode = 'global' | 'explicit-only'
const lookupSkills = new Set(['hbs-plugin-author', 'hbs-local-model-author', 'extension:context7:context7-mcp'])

/** Defaults belong to the installed skill, never to a same-named workspace copy. */
export function defaultSkillTiming(entry: AssetInventoryEntry<SkillAsset>) {
  if (entry.asset.exposureMode === 'explicit-only') return 'manual'
  if (entry.scope === 'system' && !entry.asset.exposureMode && lookupSkills.has(entry.asset.id)) return 'lookup'
  return 'start'
}

export function allowsSkillDiscovery(entry: AssetInventoryEntry<SkillAsset>) {
  const fields = entry.asset.metadata?.frontmatter
  return entry.asset.metadata?.allowImplicitInvocation !== false
    && !(fields && typeof fields === 'object' && (fields as Record<string, unknown>)['disable-model-invocation'] === true)
}
export interface SkillEnablementState { schemaVersion: 1; skills: Record<string, { enabled: boolean; exposureMode?: SkillExposureMode }> }
export interface SkillPresentationState {
  schemaVersion: 1
  tags: SkillTag[]
  skillOverrides: Record<string, SkillPresentationOverride>
  groupOverrides: Record<string, Pick<SkillPresentationOverride, 'slots'>>
}
export interface SkillPresentationSnapshot { state: SkillPresentationState; slots: SkillSlot[] }
export interface SkillPresentationProjection { exposureMode?: SkillExposureMode; defaultSlots: string[]; defaultTags: string[]; defaultEnabled?: boolean; enabled?: boolean; slots: string[]; tags: string[]; tagIds: string[]; overridden: boolean }
export type SkillPresentationMutation =
  | { action: 'set-skill'; skillId: string; slots?: string[]; tags?: string[] }
  | { action: 'set-exposure'; skillId: string; exposureMode: SkillExposureMode }
  | { action: 'set-enabled'; skillId: string; enabled: boolean }
  | { action: 'reset-skill'; skillId: string }
  | { action: 'reset-slots'; skillId: string }
  | { action: 'set-group'; ownerId: string; slots: string[] }
  | { action: 'reset-group'; ownerId: string }
  | { action: 'create-tag'; name: string }
  | { action: 'rename-tag'; tagId: string; name: string }
  | { action: 'delete-tag'; tagId: string }
export const SKILL_PRESENTATION_CHANNELS = { update: 'assets:skill-presentation:update', changed: 'assets:skill-presentation:changed' } as const
export const METHOD_ASSETS_UPDATED_EVENT = 'hbs:method-assets-updated'
export interface SkillPresentationApi {
  updateSkillPresentation(input: { mutation: SkillPresentationMutation; workspacePath?: string | null; sessionId?: string | null }): Promise<AssetInventoryResult>
  onSkillPresentationChanged(listener: () => void): () => void
}

/** Only current product consumers register built-in slots. Retained page code is not an owner. */
const BUILTIN_SLOT_CONTRIBUTIONS: readonly { ownerId: string; ownerName: string; slots: readonly SkillSlotContribution[] }[] = [
  { ownerId: 'builtin.chat', ownerName: '会话', slots: [{ id: 'chat.composer', name: '输入器', kind: 'ui', description: '在输入器的技能菜单中显示。' }] },
  { ownerId: 'builtin.files', ownerName: '文件', slots: [{ id: 'files.selection', name: '选区', kind: 'ui', description: '把文件选区与技能一起带到对话输入器。' }] },
]

export function skillSlotsOf(extensions: readonly Pick<InstalledExtension, 'id' | 'packageId' | 'name' | 'enabled' | 'contributes'>[]): SkillSlot[] {
  return [
    ...BUILTIN_SLOT_CONTRIBUTIONS.flatMap((owner) => owner.slots.map((slot) => ({ ...slot, ownerId: owner.ownerId, ownerName: owner.ownerName, dead: false }))),
    ...extensions.flatMap((extension) => (extension.contributes.skillSlots ?? []).map((slot) => ({ ...slot, ownerId: `extension:${extension.packageId}`, ownerName: extension.name, extensionId: extension.id, dead: !extension.enabled }))),
  ]
}

export function defaultSkillPresentationState(): SkillPresentationState {
  return { schemaVersion: 1, tags: ['写作', '编码', '协作', '流程'].map((name) => ({ id: `manifest:${name}`, name, sourceNames: [name] })), skillOverrides: {}, groupOverrides: {} }
}

export function skillOwner(entry: AssetInventoryEntry<SkillAsset>): { id: string; name: string; extensionId?: string } {
  const metadata = entry.asset.metadata
  if (typeof metadata?.extensionPackageId === 'string' && typeof metadata.extensionName === 'string') return { id: `extension:${metadata.extensionPackageId}`, name: metadata.extensionName, ...(typeof metadata.extensionId === 'string' ? { extensionId: metadata.extensionId } : {}) }
  const owner = metadata?.skillOwner
  if (owner && typeof owner === 'object' && !Array.isArray(owner) && 'id' in owner && typeof owner.id === 'string' && 'name' in owner && typeof owner.name === 'string') return { id: owner.id, name: owner.name }
  if (entry.scope === 'system') return { id: 'builtin', name: '内置' }
  return entry.asset.source === 'imported' || entry.asset.source === 'community' ? { id: 'imported', name: '第三方' } : { id: 'self', name: '自建' }
}

export function defaultSkillSlots(asset: SkillAsset): string[] {
  // Missing metadata does not activate a product surface. Explicit old mounts
  // remain intact and can be resolved when their owning extension is installed.
  return asset.slots ?? []
}

/** Count enabled skills against registered, enabled owners without rewriting saved mounts. */
export function summarizeSkillMounts(entries: readonly AssetInventoryEntry<SkillAsset>[], slots: readonly SkillSlot[]) {
  const activeSlots = slots.filter(slot => !slot.dead)
  const counts = new Map(activeSlots.map(slot => [slot.id, 0]))
  let unmounted = 0, unavailable = 0
  for (const { asset } of entries) {
    if (!asset.enabled) continue
    if (!asset.slots?.length) { unmounted++; continue }
    let missing = false
    for (const id of new Set(asset.slots)) {
      const count = counts.get(id)
      if (count === undefined) missing = true
      else counts.set(id, count + 1)
    }
    if (missing) unavailable++
  }
  return {
    slots: activeSlots.map(slot => ({ slot, count: counts.get(slot.id)! })).filter(entry => entry.count > 0),
    unmounted, unavailable,
  }
}

export function effectiveSkillPresentation(entry: AssetInventoryEntry<SkillAsset>, state?: SkillPresentationState): { slots: string[]; tags: string[]; tagIds: string[]; overridden: boolean; enabled: boolean; exposureMode: SkillExposureMode } {
  const exposureMode: SkillExposureMode = entry.skillPresentation?.exposureMode ?? entry.asset.exposureMode ?? 'global'
  if (!state && entry.skillPresentation) return { ...entry.skillPresentation, exposureMode, enabled: entry.skillPresentation.enabled ?? entry.asset.enabled === true }
  const override = state && Object.hasOwn(state.skillOverrides, entry.asset.id) ? state.skillOverrides[entry.asset.id] : undefined
  const owner = skillOwner(entry).id
  const group = state && Object.hasOwn(state.groupOverrides, owner) ? state.groupOverrides[owner] : undefined
  const slots = override?.slots ?? group?.slots ?? entry.skillPresentation?.defaultSlots ?? defaultSkillSlots(entry.asset)
  const defaults = entry.skillPresentation?.defaultTags ?? entry.asset.tags ?? []
  const tagIds = override?.tags ?? defaults.flatMap((name) => state ? state.tags.filter((tag) => tag.sourceNames?.includes(name)).map((tag) => tag.id) : [`manifest:${name}`])
  const tags = state ? tagIds.flatMap((id) => { const tag = state.tags.find((item) => item.id === id && !item.deleted); return tag ? [tag.name] : [] }) : defaults
  const enabled = entry.asset.enabled === true
  return { enabled, exposureMode, slots: [...new Set(slots)], tags: [...new Set(tags)], tagIds: [...new Set(tagIds.filter((id) => !state || state.tags.some((tag) => tag.id === id && !tag.deleted)))], overridden: Boolean(override && (Object.hasOwn(override, 'slots') || Object.hasOwn(override, 'tags'))) }
}

/** Scope override resolution happens before enabled filtering: disabled overrides never revive a lower layer. */
export function resolveEffectiveSkillEntries(entries: readonly AssetInventoryEntry<SkillAsset>[], presentation?: SkillPresentationState): AssetInventoryEntry<SkillAsset>[] {
  const rank = { system: 0, profile: 1, workspace: 2 }
  const chosen = new Map<string, AssetInventoryEntry<SkillAsset>>()
  for (const entry of entries) {
    const previous = chosen.get(entry.asset.id)
    if (!previous || rank[entry.scope] >= rank[previous.scope]) chosen.set(entry.asset.id, entry)
  }
  return [...chosen.values()].map((entry) => projectSkillPresentation(entry, presentation))
}

export function projectSkillPresentation(entry: AssetInventoryEntry<SkillAsset>, presentation?: SkillPresentationState): AssetInventoryEntry<SkillAsset> {
  const effective = effectiveSkillPresentation(entry, presentation)
  return { ...entry, skillPresentation: { ...effective, exposureMode: entry.asset.exposureMode ?? 'global', defaultSlots: entry.skillPresentation?.defaultSlots ?? defaultSkillSlots(entry.asset), defaultTags: entry.skillPresentation?.defaultTags ?? entry.asset.tags ?? [], defaultEnabled: entry.skillPresentation?.defaultEnabled ?? entry.asset.enabled === true }, asset: { ...entry.asset, enabled: effective.enabled, slots: effective.slots, tags: effective.tags } }
}

/** User enablement is independent of display metadata; an inactive bundle cannot be revived by it. */
export function projectSkillEnablement(entry: AssetInventoryEntry<SkillAsset>, state: SkillEnablementState | null): AssetInventoryEntry<SkillAsset> {
  const defaultEnabled = entry.skillPresentation?.defaultEnabled ?? entry.asset.enabled === true
  const override = state && Object.hasOwn(state.skills, entry.asset.id) ? state.skills[entry.asset.id] : undefined
  // A saved global choice opts into initial disclosure. An enablement toggle alone keeps the default.
  const exposureMode = override?.exposureMode ?? entry.asset.exposureMode
  const enabled = entry.asset.metadata?.extensionEnabled !== false && (override?.enabled ?? defaultEnabled)
  const { availabilityError: _previousAvailabilityError, ...available } = entry
  const display = effectiveSkillPresentation(entry)
  return {
    ...available,
    skillPresentation: { ...display, defaultSlots: entry.skillPresentation?.defaultSlots ?? defaultSkillSlots(entry.asset), defaultTags: entry.skillPresentation?.defaultTags ?? entry.asset.tags ?? [], defaultEnabled, enabled, exposureMode },
    asset: { ...entry.asset, enabled, exposureMode },
  }
}
