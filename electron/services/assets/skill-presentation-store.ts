// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { SkillEnablementState, SkillPresentationMutation, SkillPresentationOverride, SkillPresentationState, SkillTag } from '@shared/assets/skillCatalog'
import { defaultSkillPresentationState } from '@shared/assets/skillCatalog'
import { readConfigDocument, writeConfigDocumentAtomically } from '../config/config-file-persistence'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'

interface StoredTag extends SkillTag { [key: string]: unknown }
interface StoredOverride extends SkillPresentationOverride { [key: string]: unknown }
interface StoredState {
  schemaVersion: 1
  tags: unknown
  skillOverrides: unknown
  groupOverrides: unknown
  [key: string]: unknown
}
interface StoredEnablement { schemaVersion: 1; skills: Record<string, unknown>; [key: string]: unknown }
interface ProjectedEnablement extends SkillEnablementState { invalidSkillIds: ReadonlySet<string> }
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
function nonempty(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('skill_presentation_value_invalid')
  return value
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('skill_presentation_list_invalid')
  return [...new Set(value.map(nonempty))]
}
function documentPath(): string { return path.join(resolveAppStorageBaseDir(), 'skill-presentation.json') }
function readState(filename: string): StoredState {
  const document = readConfigDocument(filename)
  if (document.status === 'absent') return { ...defaultSkillPresentationState() }
  if (document.status !== 'valid') throw new Error('skill_presentation_storage_invalid')
  const state = document.parsed
  if (state.schemaVersion !== 1) throw new Error('skill_presentation_storage_incompatible')
  // Keep the original objects, including unknown future fields, for partial writes.
  return state as unknown as StoredState
}

function storedStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim())
}
function validOverride(value: unknown, skill: boolean): value is StoredOverride {
  return record(value) && (value.slots === undefined || storedStrings(value.slots))
    && (!skill || value.tags === undefined || storedStrings(value.tags))
}
function projectPresentation(state: StoredState): { projected: SkillPresentationState; incomplete: boolean } {
  let incomplete = !Array.isArray(state.tags) || !record(state.skillOverrides) || !record(state.groupOverrides)
  const rawTags: unknown[] = Array.isArray(state.tags) ? state.tags : []
  const claims = new Map<string, number>()
  for (const tag of rawTags) if (record(tag) && typeof tag.id === 'string') claims.set(tag.id, (claims.get(tag.id) ?? 0) + 1)
  const tags = rawTags.filter((tag): tag is StoredTag => record(tag) && typeof tag.id === 'string' && !!tag.id.trim() && claims.get(tag.id) === 1
    && typeof tag.name === 'string' && !!tag.name.trim() && (tag.deleted === undefined || typeof tag.deleted === 'boolean')
    && (tag.sourceNames === undefined || storedStrings(tag.sourceNames)))
  incomplete ||= tags.length !== rawTags.length
  const overrides = (value: unknown, skill: boolean) => Object.fromEntries(Object.entries(record(value) ? value : {}).flatMap(([id, entry]) => {
    if (!id.trim() || !validOverride(entry, skill)) { incomplete = true; return [] }
    if (!skill) return [[id, entry]]
    const { enabled: _legacyUnknownEnabled, ...presentation } = entry
    return [[id, presentation]]
  }))
  const projected = { schemaVersion: 1 as const, tags, skillOverrides: overrides(state.skillOverrides, true), groupOverrides: overrides(state.groupOverrides, false) }
  return { projected, incomplete }
}
function persist(filename: string, state: StoredState): void {
  writeConfigDocumentAtomically({ configPath: filename, backupPath: `${filename}.bak`, contents: `${JSON.stringify(state, null, 2)}\n` })
}
export function readSkillPresentationMutation(raw: unknown): SkillPresentationMutation {
  if (!record(raw)) throw new Error('skill_presentation_request_invalid')
  const keys = raw.action === 'set-skill' ? ['action', 'skillId', 'slots', 'tags']
    : raw.action === 'set-exposure' ? ['action', 'skillId', 'exposureMode']
    : raw.action === 'set-enabled' ? ['action', 'skillId', 'enabled']
    : raw.action === 'reset-skill' || raw.action === 'reset-slots' ? ['action', 'skillId']
      : raw.action === 'set-group' ? ['action', 'ownerId', 'slots']
        : raw.action === 'reset-group' ? ['action', 'ownerId']
          : raw.action === 'create-tag' ? ['action', 'name']
            : raw.action === 'rename-tag' ? ['action', 'tagId', 'name']
              : raw.action === 'delete-tag' ? ['action', 'tagId'] : null
  if (!keys || Object.keys(raw).some((key) => !keys.includes(key))) throw new Error('skill_presentation_request_invalid')
  switch (raw.action) {
    case 'set-exposure':
      if (raw.exposureMode !== 'global' && raw.exposureMode !== 'explicit-only') throw new Error('skill_presentation_value_invalid')
      return { action:raw.action, skillId:nonempty(raw.skillId), exposureMode:raw.exposureMode }
    case 'set-enabled':
      if (typeof raw.enabled !== 'boolean') throw new Error('skill_presentation_value_invalid')
      return { action: raw.action, skillId: nonempty(raw.skillId), enabled: raw.enabled }
    case 'set-skill':
      if (raw.slots === undefined && raw.tags === undefined) throw new Error('skill_presentation_request_invalid')
      return { action: raw.action, skillId: nonempty(raw.skillId), ...(raw.slots !== undefined ? { slots: strings(raw.slots) } : {}), ...(raw.tags !== undefined ? { tags: strings(raw.tags) } : {}) }
    case 'reset-slots': case 'reset-skill': return { action: raw.action, skillId: nonempty(raw.skillId) }
    case 'set-group': return { action: raw.action, ownerId: nonempty(raw.ownerId), slots: strings(raw.slots) }
    case 'reset-group': return { action: raw.action, ownerId: nonempty(raw.ownerId) }
    case 'create-tag': return { action: raw.action, name: nonempty(raw.name).trim() }
    case 'rename-tag': return { action: raw.action, tagId: nonempty(raw.tagId), name: nonempty(raw.name).trim() }
    case 'delete-tag': return { action: raw.action, tagId: nonempty(raw.tagId) }
    default: throw new Error('skill_presentation_request_invalid')
  }
}
function writableOverrides(value: unknown, id: string, skill: boolean) {
  if (!record(value)) throw new Error('skill_presentation_storage_invalid')
  const previous = Object.hasOwn(value, id) ? value[id] : undefined
  if (previous !== undefined && !validOverride(previous, skill)) throw new Error('skill_presentation_override_invalid')
  return { previous, overrides: value }
}
function resetKnownOverride(overrides: Record<string, unknown>, previous: StoredOverride | undefined, id: string, keys: readonly ('slots' | 'tags')[]): Record<string, unknown> {
  const next = { ...overrides }
  if (!previous) return next
  const retained = { ...previous }
  for (const key of keys) delete retained[key]
  if (Object.keys(retained).length) next[id] = retained
  else delete next[id]
  return next
}

function enablementPath(): string { return path.join(resolveAppStorageBaseDir(), 'skill-enablement.json') }
function readEnablement(filename: string): StoredEnablement {
  const document = readConfigDocument(filename)
  if (document.status === 'absent') return { schemaVersion: 1, skills: {} }
  if (document.status !== 'valid') throw new Error('skill_enablement_storage_invalid')
  const state = document.parsed
  if (state.schemaVersion !== 1) throw new Error('skill_enablement_storage_incompatible')
  if (!record(state.skills)) throw new Error('skill_enablement_storage_invalid')
  return state as unknown as StoredEnablement
}
function isEnablementEntry(value: unknown): value is { enabled: boolean; [key: string]: unknown } {
  return record(value) && typeof value.enabled === 'boolean' && (value.exposureMode === undefined || value.exposureMode === 'global' || value.exposureMode === 'explicit-only')
}
function projectEnablement(state: StoredEnablement): ProjectedEnablement {
  const invalidSkillIds = new Set<string>()
  const skills = Object.fromEntries(Object.entries(state.skills).map(([id, entry]) => {
    if (id.trim() && isEnablementEntry(entry)) return [id, entry]
    invalidSkillIds.add(id)
    return [id, { enabled: false }]
  }))
  return { schemaVersion: 1, skills, invalidSkillIds }
}
/** Availability has its own failure domain; broken display preferences cannot revive skills. */
export async function readSkillEnablementState(): Promise<ProjectedEnablement> { return projectEnablement(readEnablement(enablementPath())) }
export async function setSkillEnabledOverride(skillId: string, setting: boolean | { exposureMode: 'global' | 'explicit-only'; defaultEnabled: boolean }, expected?: { value: { enabled: boolean } | undefined }): Promise<ProjectedEnablement> {
  const filename = enablementPath()
  const current = readEnablement(filename)
  const previous = Object.hasOwn(current.skills, skillId) ? current.skills[skillId] : undefined
  if (previous !== undefined && !isEnablementEntry(previous)) throw new Error('skill_enablement_entry_invalid')
  if (expected && JSON.stringify(previous) !== JSON.stringify(expected.value)) throw new Error('skill_enablement_changed_since_review')
  const patch = typeof setting === 'boolean' ? { enabled:setting } : { enabled:previous?.enabled ?? setting.defaultEnabled, exposureMode:setting.exposureMode }
  const next = { ...current, skills: { ...current.skills, [skillId]: { ...previous, ...patch } } }
  writeConfigDocumentAtomically({ configPath: filename, backupPath: `${filename}.bak`, contents: `${JSON.stringify(next, null, 2)}\n` })
  return projectEnablement(next)
}

/** User presentation metadata, independent of skill originals, installation, and tool permission. */
export async function readSkillPresentationState(manifestTagNames: readonly string[] = [], report?: (message: string) => void): Promise<SkillPresentationState> {
  const filename = documentPath()
  const state = readState(filename)
  const { projected, incomplete } = projectPresentation(state)
  if (incomplete) report?.('部分技能展示设置无法读取，原始记录已保留。')
  if (Array.isArray(state.tags)) {
    // Reserve source names even when a tag cannot be shown, so an incomplete
    // tombstone cannot turn back into a live tag through discovery.
    const names = new Set(state.tags.flatMap(tag => record(tag) && Array.isArray(tag.sourceNames) ? tag.sourceNames : []))
    const added = [...new Set(manifestTagNames)].filter(name => name.trim() && !names.has(name)).map(name => ({ id: randomUUID(), name, sourceNames: [name] }))
    if (added.length) {
      try { persist(filename, { ...state, tags: [...state.tags, ...added] }) }
      catch (error) { report?.(`技能来源标签未登记：${String(error)}`); return projected }
      return { ...projected, tags: [...projected.tags, ...added] }
    }
  }
  return projected
}

export async function mutateSkillPresentationState(
  raw: unknown,
  validate?: (mutation: SkillPresentationMutation, current: SkillPresentationState) => void,
): Promise<SkillPresentationState> {
  const action = readSkillPresentationMutation(raw)
  if (action.action === 'set-enabled' || action.action === 'set-exposure') throw new Error('skill_enablement_owner_required')
  const filename = documentPath()
  const current = readState(filename)
  const { projected } = projectPresentation(current)
  validate?.(action, projected)
  let next = current
  if (action.action === 'set-skill') {
    const { previous, overrides } = writableOverrides(current.skillOverrides, action.skillId, true)
    next = { ...current, skillOverrides: { ...overrides, [action.skillId]: { ...previous, ...(action.slots !== undefined ? { slots: action.slots } : {}), ...(action.tags !== undefined ? { tags: action.tags } : {}) } } }
  } else if (action.action === 'reset-skill' || action.action === 'reset-slots') {
    const { previous, overrides } = writableOverrides(current.skillOverrides, action.skillId, true)
    next = { ...current, skillOverrides: resetKnownOverride(overrides, previous, action.skillId, action.action === 'reset-slots' ? ['slots'] : ['slots', 'tags']) }
  } else if (action.action === 'set-group') {
    const { previous, overrides } = writableOverrides(current.groupOverrides, action.ownerId, false)
    next = { ...current, groupOverrides: { ...overrides, [action.ownerId]: { ...previous, slots: action.slots } } }
  } else if (action.action === 'reset-group') {
    const { previous, overrides } = writableOverrides(current.groupOverrides, action.ownerId, false)
    next = { ...current, groupOverrides: resetKnownOverride(overrides, previous, action.ownerId, ['slots']) }
  } else {
    if (!Array.isArray(current.tags)) throw new Error('skill_presentation_storage_invalid')
    if (action.action === 'create-tag') next = { ...current, tags: [...current.tags, { id: randomUUID(), name: action.name }] }
    else {
      const tag = projected.tags.find((entry) => entry.id === action.tagId && !entry.deleted)
      if (!tag) throw new Error('skill_presentation_tag_not_found')
      next = { ...current, tags: current.tags.map((entry: unknown) => entry !== tag ? entry : action.action === 'rename-tag' ? { ...tag, name: action.name } : { ...tag, deleted: true }) }
    }
  }
  persist(filename, next)
  return projectPresentation(next).projected
}
