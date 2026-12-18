// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import type { HbsModelView } from '@hongbaoshu/frontend-api/experimental'
import { DEFAULT_MODEL_SELECTOR } from '@shared/settings/appearancePreferences'
import { isModelSpeedTier, type ModelSpeedTier } from '@shared/providers/openaiServiceTier'
import type { ModelOption } from '@/app/workbenchStoreTypes'
import { resolveEffectiveModelSpeedTier, resolveModelSpeedCapability } from './modelSpeedTier'

export type ModelSelectorChannelLayout = 'row' | 'bar'
export type ModelSelectorChannelBarSide = 'top' | 'left' | 'right'

export interface ModelSelectorAppearancePreferences {
  readonly channelLayout: ModelSelectorChannelLayout
  readonly channelBarSide: ModelSelectorChannelBarSide
}

export interface ModelSelectorPreferences extends ModelSelectorAppearancePreferences {
  readonly channelOrder: readonly string[]
  readonly lastModelByChannel: Readonly<Record<string, string>>
  readonly speedByModel: Readonly<Record<string, ModelSpeedTier>>
}

const STORAGE_KEY = 'hbs-model-selector.v1'
const CHANGE_EVENT = 'hbs:model-selector-preferences'

const DEFAULTS: ModelSelectorPreferences = Object.freeze({
  channelLayout: DEFAULT_MODEL_SELECTOR.channelLayout,
  channelBarSide: DEFAULT_MODEL_SELECTOR.channelBarSide,
  channelOrder: Object.freeze([]),
  lastModelByChannel: Object.freeze({}),
  speedByModel: Object.freeze({}),
})

let lastRaw: string | null | undefined
let snapshot: ModelSelectorPreferences = DEFAULTS

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
)

function parseStringRecord(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return DEFAULTS.lastModelByChannel
  const entries: Array<[string, string]> = []
  for (const [key, entry] of Object.entries(value)) {
    if (key.trim() && typeof entry === 'string' && entry.trim()) {
      entries.push([key, entry])
    }
  }
  return Object.freeze(Object.fromEntries(entries))
}

function parseSpeedRecord(value: unknown): Readonly<Record<string, ModelSpeedTier>> {
  if (!isRecord(value)) return DEFAULTS.speedByModel
  const entries: Array<[string, ModelSpeedTier]> = []
  for (const [key, entry] of Object.entries(value)) {
    if (key.trim() && isModelSpeedTier(entry) && entry !== 'standard') {
      entries.push([key, entry])
    }
  }
  return Object.freeze(Object.fromEntries(entries))
}

function parseChannelOrder(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return DEFAULTS.channelOrder
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim() && !seen.has(item)) {
      seen.add(item)
      result.push(item)
    }
  }
  return Object.freeze(result)
}

export function readModelSelectorPreferences(
  strict = false,
  field?: keyof ModelSelectorAppearancePreferences,
): ModelSelectorPreferences {
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(STORAGE_KEY)
  } catch (error) {
    if (strict) throw error
    return DEFAULTS
  }
  if (!strict && raw === lastRaw) return snapshot

  let parsed: unknown
  try {
    parsed = JSON.parse(raw ?? '{}')
  } catch (error) {
    if (strict) throw error
    parsed = null
  }
  if (strict && (!isRecord(parsed) || (parsed.appearance !== undefined && !isRecord(parsed.appearance)))) {
    throw new Error('模型选择器配置无法读取，原配置已保留。')
  }

  const root = isRecord(parsed) ? parsed : {}
  const appearance = isRecord(root.appearance) ? root.appearance : {}

  if (
    strict
    && (
      ((field === undefined || field === 'channelLayout')
        && appearance.channelLayout !== undefined
        && !['row', 'bar'].includes(String(appearance.channelLayout)))
      || ((field === undefined || field === 'channelBarSide')
        && appearance.channelBarSide !== undefined
        && !['top', 'left', 'right'].includes(String(appearance.channelBarSide)))
    )
  ) {
    throw new Error('settings_preference_value_unsupported')
  }

  const next: ModelSelectorPreferences = Object.freeze({
    channelLayout: appearance.channelLayout === 'bar' ? 'bar' : DEFAULTS.channelLayout,
    channelBarSide: appearance.channelBarSide === 'left' || appearance.channelBarSide === 'right'
      ? appearance.channelBarSide
      : DEFAULTS.channelBarSide,
    channelOrder: parseChannelOrder(root.channelOrder),
    lastModelByChannel: parseStringRecord(root.lastModelByChannel),
    speedByModel: parseSpeedRecord(root.speedByModel),
  })
  lastRaw = raw
  snapshot = next
  return next
}

function readWritableRoot(): Record<string, unknown> | null {
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    // Preserve unreadable user storage without overwriting it.
    return null
  }
}

function writeRoot(next: Record<string, unknown>, strict = false): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    window.dispatchEvent(new Event(CHANGE_EVENT))
  } catch (error) {
    if (strict) throw error
  }
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) onChange()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener(CHANGE_EVENT, onChange)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(CHANGE_EVENT, onChange)
  }
}

export function useModelSelectorPreferences(): ModelSelectorPreferences {
  return useSyncExternalStore(subscribe, () => readModelSelectorPreferences(false), () => DEFAULTS)
}

export function readChatModelSpeedTier(model: ModelOption | undefined): ModelSpeedTier | undefined {
  if (!model?.serviceTierRoute) return undefined
  const capability = resolveModelSpeedCapability(model.modelId, model.serviceTierRoute)
  return capability.supported ? resolveEffectiveModelSpeedTier(readModelSelectorPreferences().speedByModel[model.id], capability) : undefined
}

export function updateModelSelectorAppearance(patch: Partial<ModelSelectorAppearancePreferences>): void {
  const raw = window.localStorage.getItem(STORAGE_KEY)
  const parsed: unknown = JSON.parse(raw ?? '{}')
  if (!isRecord(parsed) || (parsed.appearance !== undefined && !isRecord(parsed.appearance))) {
    throw new Error('模型选择器配置无法读取，原配置已保留。')
  }
  const appearance = isRecord(parsed.appearance) ? parsed.appearance : {}
  writeRoot({ ...parsed, appearance: { ...appearance, ...patch } }, true)
}

export function recordChannelModelSelection(channelId: string, modelId: string): void {
  const normalizedChannel = channelId.trim()
  const normalizedModel = modelId.trim()
  if (!normalizedChannel || !normalizedModel) return
  const current = readModelSelectorPreferences(false)
  if (current.lastModelByChannel[normalizedChannel] === normalizedModel) return
  const root = readWritableRoot()
  if (!root) return
  const existing = isRecord(root.lastModelByChannel) ? root.lastModelByChannel : {}
  writeRoot({
    ...root,
    lastModelByChannel: {
      ...existing,
      [normalizedChannel]: normalizedModel,
    },
  })
}

/**
 * Reorders visible channel IDs while retaining any currently disconnected
 * channel IDs that were previously saved by the user.
 */
export function updateModelChannelOrder(orderedVisibleIds: readonly string[]): void {
  const visible = parseChannelOrder(orderedVisibleIds)
  if (visible.length === 0) return
  const current = readModelSelectorPreferences(false)
  const visibleSet = new Set(visible)
  const retainedDisconnected = current.channelOrder.filter((id) => !visibleSet.has(id))
  const merged = [...visible, ...retainedDisconnected]
  if (
    merged.length === current.channelOrder.length
    && merged.every((id, index) => current.channelOrder[index] === id)
  ) {
    return
  }
  const root = readWritableRoot()
  if (!root) return
  writeRoot({ ...root, channelOrder: merged })
}

export function updateModelSpeedPreference(modelId: string, tier: ModelSpeedTier): void {
  const key = modelId.trim()
  if (!key) return
  const current = readModelSelectorPreferences(false)
  const currentTier = current.speedByModel[key] ?? 'standard'
  if (currentTier === tier) return
  const root = readWritableRoot()
  if (!root) return
  const existing = isRecord(root.speedByModel) ? { ...root.speedByModel } : {}
  if (tier === 'standard') {
    delete existing[key]
  } else {
    existing[key] = tier
  }
  writeRoot({ ...root, speedByModel: existing })
}

export function orderModelSources<T extends { readonly id: string }>(
  sources: readonly T[],
  channelOrder: readonly string[],
): T[] {
  if (sources.length <= 1 || channelOrder.length === 0) return [...sources]
  const rank = new Map<string, number>()
  channelOrder.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index)
  })
  return [...sources].sort((left, right) => {
    const leftRank = rank.get(left.id)
    const rightRank = rank.get(right.id)
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank
    if (leftRank !== undefined) return -1
    if (rightRank !== undefined) return 1
    return 0
  })
}

export function orderChannelModels<T extends Pick<HbsModelView, 'id' | 'favorite' | 'source'>>(
  models: readonly T[], channel: string, selected?: string | null, recent?: string,
) {
  const rank = (entry: T) => entry.id === selected ? 0 : entry.favorite ? 1 : entry.id === recent ? 2 : 3
  return models.filter(entry => entry.source.id === channel).sort((left, right) => rank(left) - rank(right))
}

export function resolveChannelTargetModel(
  models: readonly HbsModelView[],
  channelId: string,
  lastModelByChannel: Readonly<Record<string, string>>,
): HbsModelView | undefined {
  const channelModels = models.filter((model) => model.source.id === channelId)
  if (channelModels.length === 0) return undefined
  const rememberedId = lastModelByChannel[channelId]
  if (rememberedId) {
    const remembered = channelModels.find((model) => model.id === rememberedId)
    if (remembered) return remembered
  }
  // Fallback: default catalog allowlist order projected into models.items.
  return channelModels.find(model => model.favorite) ?? channelModels[0]
}
