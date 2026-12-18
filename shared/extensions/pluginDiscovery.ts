// SPDX-License-Identifier: MPL-2.0
export type DiscoveryMode = 'query' | 'suggest' | 'dynamic'
export interface DiscoveryRule {
  readonly id: string
  readonly aliases: readonly string[]
  readonly exclude: readonly string[]
  readonly ignore: boolean
}

export interface PluginDiscoveryPreferences {
  readonly mode: DiscoveryMode
  readonly marketplace: boolean
  readonly autoSync: boolean
  readonly reduceRepeats: boolean
  readonly rules: readonly DiscoveryRule[]
  readonly surfaces: Readonly<Record<string, DiscoveryMode>>
}

function isMode(value: unknown): value is DiscoveryMode {
  return value === 'suggest' || value === 'query' || value === 'dynamic'
}
const textList = (value: unknown): string[] | undefined => Array.isArray(value)
  && value.every(item => typeof item === 'string' && item.trim()) ? [...new Set<string>(value.map(item => item.trim()))] : undefined

/** Settings documents survive future fields. IPC edits validate all of the known fields before a write. */
export function readDiscoveryPreferences(raw: unknown, strict = false): PluginDiscoveryPreferences {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const rules: DiscoveryRule[] = []
  if (Array.isArray(record.rules)) for (const item of record.rules as unknown[]) {
    if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string' || !item.id.trim()
      || !('aliases' in item) || !('exclude' in item) || !('ignore' in item) || typeof item.ignore !== 'boolean') continue
    const aliases = textList(item.aliases), exclude = textList(item.exclude)
    if (aliases && exclude) rules.push({ id: item.id.trim(), aliases, exclude, ignore: item.ignore })
  }
  const surfaces = record.surfaces && typeof record.surfaces === 'object' && !Array.isArray(record.surfaces)
    ? Object.entries(record.surfaces) : undefined
  const validSurfaces = (surfaces ?? []).filter((entry): entry is [string, DiscoveryMode] => Boolean(entry[0]) && isMode(entry[1]))
  if (strict && (!isMode(record.mode) || typeof record.marketplace !== 'boolean' || typeof record.autoSync !== 'boolean'
    || typeof record.reduceRepeats !== 'boolean' || !Array.isArray(record.rules) || rules.length !== record.rules.length
    || new Set(rules.map(item => item.id)).size !== rules.length || surfaces?.length !== validSurfaces.length)) {
    throw new Error('invalid_discovery_preferences')
  }
  return { mode: isMode(record.mode) ? record.mode : 'suggest', autoSync: record.autoSync !== false, marketplace: record.marketplace !== false,
    reduceRepeats: record.reduceRepeats !== false, rules, surfaces: Object.fromEntries(validSurfaces) }
}

export function discoverySurface(scene?: { extensionId: string; slotId?: string; appId?: string }): string {
  return scene ? JSON.stringify([scene.extensionId, scene.appId ? 'app' : 'slot', scene.appId ?? scene.slotId]) : 'chat'
}
