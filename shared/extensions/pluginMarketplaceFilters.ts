// SPDX-License-Identifier: MPL-2.0

export const PLUGIN_MARKETPLACE_SHELF_IDS = [
  'featured', 'coding-dev-tools', 'creative', 'cloud-hosting', 'productivity-collab',
  'appearance-themes', 'workbench-apps', 'prompts-personas', 'channels-automation',
] as const
export type PluginMarketplaceShelfId = typeof PLUGIN_MARKETPLACE_SHELF_IDS[number]

export const PLUGIN_MARKETPLACE_CAPABILITY_FILTERS = ['mcp', 'skill', 'tool', 'app', 'theme', 'language', 'prompt', 'provider', 'hook'] as const
export type PluginMarketplaceCapabilityFilter = typeof PLUGIN_MARKETPLACE_CAPABILITY_FILTERS[number]

export type PluginMarketplaceAuthMode = 'none' | 'oauth' | 'local-app' | 'api-key'

/** Discovery hints supplied by a publisher. Never proof of permission, support or compatibility. */
export interface MarketplaceContractSummary {
  readonly id: string
  readonly version: string
  readonly aliases?: readonly string[]
  readonly inputs?: readonly string[]
  readonly outputs?: readonly string[]
  readonly features?: readonly string[]
  readonly platforms?: readonly string[]
  readonly execution?: readonly string[]
  readonly authentication?: readonly string[]
  readonly dependencies?: readonly string[]
}

export type PluginInstallScope =
  | { kind: 'install' | 'session' | 'provider' | 'global' }
  | { kind: 'profile'; profileId: string }
  | { kind: 'surface'; surfaceId: string }

export function readPluginInstallScope(value: unknown): PluginInstallScope {
  if (value && typeof value === 'object' && 'kind' in value) {
    const { kind } = value
    const keys = Object.keys(value)
    if (keys.length === 1 && (kind === 'install' || kind === 'session' || kind === 'global' || kind === 'provider')) return { kind }
    if (keys.length === 2 && kind === 'profile' && 'profileId' in value && typeof value.profileId === 'string' && value.profileId.trim()) {
      return { kind, profileId: value.profileId.trim() }
    }
    if (keys.length === 2 && kind === 'surface' && 'surfaceId' in value && typeof value.surfaceId === 'string' && value.surfaceId.trim()) {
      return { kind, surfaceId: value.surfaceId.trim() }
    }
  }
  throw new Error('plugin_install_scope_invalid')
}

export function isPluginMarketplaceShelfId(value: string): value is PluginMarketplaceShelfId {
  return PLUGIN_MARKETPLACE_SHELF_IDS.some(id => id === value)
}

export function normalizePluginMarketplaceCapabilityFilter(
  value: unknown,
): PluginMarketplaceCapabilityFilter | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === 'skills') return 'skill'
  if (normalized === 'tools' || normalized === '工具') return 'tool'
  if (normalized === 'apps' || normalized === '应用') return 'app'
  if (['language-pack', 'languages', '语言包'].includes(normalized)) return 'language'
  if (['prompts', 'personas', '提示词'].includes(normalized)) return 'prompt'
  if (['providers', '渠道适配'].includes(normalized)) return 'provider'
  if (['hooks', '钩子'].includes(normalized)) return 'hook'
  if (['themes', '主题', 'skin', 'skins', '皮肤'].includes(normalized)) return 'theme'
  return PLUGIN_MARKETPLACE_CAPABILITY_FILTERS.find(filter => filter === normalized)
}
