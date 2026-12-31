// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { ModelEntry } from './model-fetcher'
import type { ProviderModelCatalogCacheRecord, ProviderModelCatalogStorage } from './provider-model-catalog'
import { directoryCapabilities } from '@shared/providers/modelDirectory'
import { parseContextWindowOverride } from '@shared/providers/contextWindowOverrides'

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function knownKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).every((key) => value[key] === undefined || keys.includes(key))
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/** Cache v1 stores discovery metadata, before Host capability/endpoint projections. */
function isModel(value: unknown): value is ModelEntry {
  if (!record(value) || !knownKeys(value, [
    'id', 'displayName', 'supportsThinking', 'declaredThinking', 'provider', 'contextWindow', 'advertisedContextWindow',
    'autoCompactTriggerTokens', 'contextWindowSource', 'contextWindowStatus', 'productLine', 'baseModelId', 'modelVersion',
    'releaseDate', 'shutdownDate', 'lifecycle', 'arkWebSearch', 'anthropicTools', 'compactionCompatibilityId', 'reasoningCapability', 'inputModalities', 'contextWindowOptions',
    'outputModalities', 'supportedGenerationMethods', 'aliases', 'capabilities', 'declaredOperations',
    'catalogSource', 'catalogSourceUrl', 'catalogReviewedAt', 'maxOutputTokens', 'ollamaCloud', 'codexReasoningEffortUpdates',
  ])) return false
  if (typeof value.id !== 'string' || !value.id || typeof value.displayName !== 'string'
    || typeof value.provider !== 'string' || typeof value.supportsThinking !== 'boolean') return false
  for (const key of ['contextWindow', 'advertisedContextWindow', 'autoCompactTriggerTokens', 'maxOutputTokens']) {
    if (isPresent(value[key]) && (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] <= 0)) return false
  }
  for (const key of ['productLine', 'baseModelId', 'modelVersion', 'releaseDate', 'compactionCompatibilityId']) {
    if (isPresent(value[key]) && typeof value[key] !== 'string') return false
  }
  for (const key of ['outputModalities', 'aliases', 'supportedGenerationMethods']) {
    if (isPresent(value[key]) && !strings(value[key])) return false
  }
  if (value.capabilities !== undefined && (!strings(value.capabilities) ||
    !value.capabilities.every(id => directoryCapabilities.some(capability => id === capability)))) return false
  if (value.declaredOperations !== undefined && (!record(value.declaredOperations)
    || !Object.entries(value.declaredOperations).every(([key, flag]) =>
      directoryCapabilities.some(kind => kind === key) && typeof flag === 'boolean'))) return false
  if (value.lifecycle !== undefined && !['active', 'deprecated', 'retired'].some(stage => stage === value.lifecycle)) return false
  if (value.arkWebSearch !== undefined && typeof value.arkWebSearch !== 'boolean') return false
  if (value.codexReasoningEffortUpdates !== undefined && typeof value.codexReasoningEffortUpdates !== 'boolean') return false
  if (value.ollamaCloud !== undefined && typeof value.ollamaCloud !== 'boolean') return false
  if (value.anthropicTools !== undefined && (!record(value.anthropicTools)
    || !knownKeys(value.anthropicTools, ['webSearch', 'asyncTools'])
    || !Object.values(value.anthropicTools).every(flag => flag === undefined || typeof flag === 'boolean'))) return false
  if (value.shutdownDate != null && typeof value.shutdownDate !== 'string') return false
  if (isPresent(value.declaredThinking) && typeof value.declaredThinking !== 'boolean') return false
  if (isPresent(value.inputModalities) && !strings(value.inputModalities)) return false
  if (isPresent(value.catalogSource) && value.catalogSource !== 'official_reference') return false
  for (const key of ['catalogSourceUrl', 'catalogReviewedAt']) {
    if (isPresent(value[key]) && typeof value[key] !== 'string') return false
  }
  if (isPresent(value.contextWindowOptions)) {
    const options = value.contextWindowOptions
    if (!record(options) || !knownKeys(options, ['defaultTokens', 'defaultEffectiveTokens', 'maximumTokens', 'defaultAutoCompactTriggerTokens', 'defaultSource', 'selection'])) return false
    for (const key of ['defaultTokens', 'defaultEffectiveTokens', 'maximumTokens', 'defaultAutoCompactTriggerTokens']) {
      if (isPresent(options[key]) && (typeof options[key] !== 'number' || !Number.isSafeInteger(options[key]) || options[key] <= 0)) return false
    }
    if (isPresent(options.selection) && parseContextWindowOverride(options.selection) === undefined) return false
    if (isPresent(options.defaultSource) && !['provider_metadata', 'provider_catalog', 'maintained_catalog', 'provider_overflow_observation', 'user_override'].includes(String(options.defaultSource))) return false
  }
  if (isPresent(value.contextWindowSource)
    && !['provider_metadata', 'provider_catalog', 'user_override', 'maintained_catalog'].includes(String(value.contextWindowSource))) return false
  if (isPresent(value.contextWindowStatus) && !['known', 'unknown'].includes(String(value.contextWindowStatus))) return false
  const reasoning = value.reasoningCapability
  if (isPresent(reasoning)) {
    if (!record(reasoning) || !knownKeys(reasoning, ['source', 'supportedTiers', 'codexReasoningLevelByTier', 'maxBudgetTokens', 'supportsReasoningSummary',
      'anthropicOffMode', 'anthropicThinkingType', 'anthropicEffort', 'xaiAllowsOff'])
      || reasoning.source !== 'provider_metadata' || !strings(reasoning.supportedTiers)
      || !reasoning.supportedTiers.every((tier) => ['low', 'mid', 'high', 'xhigh', 'max'].includes(tier))) return false
    if (reasoning.anthropicOffMode !== undefined && !['disabled', 'between_tools', 'unsupported'].some(mode => mode === reasoning.anthropicOffMode)) return false
    if (reasoning.anthropicThinkingType !== undefined && !['adaptive', 'enabled'].some(mode => mode === reasoning.anthropicThinkingType)) return false
    if (reasoning.anthropicEffort !== undefined && typeof reasoning.anthropicEffort !== 'boolean') return false
    if (reasoning.xaiAllowsOff !== undefined && typeof reasoning.xaiAllowsOff !== 'boolean') return false
    if (isPresent(reasoning.maxBudgetTokens) && (typeof reasoning.maxBudgetTokens !== 'number' || !Number.isFinite(reasoning.maxBudgetTokens))) return false
    if (isPresent(reasoning.supportsReasoningSummary) && typeof reasoning.supportsReasoningSummary !== 'boolean') return false
    if (isPresent(reasoning.codexReasoningLevelByTier)) {
      if (!record(reasoning.codexReasoningLevelByTier) || !knownKeys(reasoning.codexReasoningLevelByTier, ['low', 'mid', 'high', 'xhigh', 'max'])
        || !Object.values(reasoning.codexReasoningLevelByTier).every((level) => level === undefined || ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(level)))) return false
    }
  }
  return true
}

function dependencies(value: unknown): value is NonNullable<ProviderModelCatalogCacheRecord['dependencies']> {
  return Array.isArray(value) && value.every(row => record(row) && typeof row.id === 'string'
    && strings(row.kinds) && row.kinds.every(kind => ['session', 'profile', 'task', 'plugin', 'route'].includes(kind)))
}

function parseCache(value: unknown): ProviderModelCatalogCacheRecord {
  if (!record(value) || value.version !== 1 || !knownKeys(value, ['version', 'models', 'updatedAt', 'initialModelIds', 'removedIds', 'removedPresetLines', 'clientVersion', 'dependencies'])
    || typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt) || value.updatedAt < 0
    || (value.clientVersion !== undefined && (typeof value.clientVersion !== 'string' || !value.clientVersion.trim()))
    || (value.dependencies !== undefined && !dependencies(value.dependencies))
    || (value.removedIds !== undefined && !strings(value.removedIds))
    || (value.initialModelIds !== undefined && !Array.isArray(value.initialModelIds))
    || !Array.isArray(value.models)) {
    throw new Error('Unrecognized provider catalog cache; preserving the original file.')
  }
  const entries: unknown[] = value.models
  const models = entries.filter(isModel)
  const removed = new Set(value.removedIds)
  const lines = record(value.removedPresetLines) ? Object.entries(value.removedPresetLines) : []
  const validLines = lines.filter((entry): entry is [string, string] =>
    typeof entry[1] === 'string' && !!entry[1].trim() && removed.has(entry[0]))
  const validModelIds = new Set(models.map(model => model.id))
  const invalidModelIds = new Set(entries.flatMap(entry => record(entry) && typeof entry.id === 'string'
    && !validModelIds.has(entry.id) ? [entry.id] : []))
  const savedIds: unknown[] | undefined = Array.isArray(value.initialModelIds) ? value.initialModelIds : undefined
  const initialModelIds = savedIds?.filter((id): id is string => typeof id === 'string' && id.length > 0 && !invalidModelIds.has(id))
  const unreadableEntries = entries.length - models.length + (savedIds?.filter(id => typeof id !== 'string' || !id).length ?? 0)
    + lines.length - validLines.length + Number(value.removedPresetLines !== undefined && !record(value.removedPresetLines))
  return { models, updatedAt: value.updatedAt,
    ...(validLines.length && { removedPresetLines: Object.fromEntries(validLines) }),
    ...(dependencies(value.dependencies) && { dependencies: value.dependencies }),
    ...(strings(value.removedIds) && { removedIds: value.removedIds }),
    ...(typeof value.clientVersion === 'string' ? { clientVersion: value.clientVersion } : {}),
    ...(initialModelIds ? { initialModelIds } : {}),
    ...(unreadableEntries ? { unreadableEntries } : {}) }
}

/** Each opaque identity has its own atomically replaced snapshot; no endpoint or credential is stored. */
export class FileProviderModelCatalogStorage implements ProviderModelCatalogStorage {
  constructor(private readonly directory: string) {}

  private file(key: string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid catalog cache identity.')
    return path.join(this.directory, `${key}.v1.json`)
  }

  read(key: string): ProviderModelCatalogCacheRecord | null {
    const file = this.file(key)
    if (!existsSync(file)) return null
    return parseCache(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')) as unknown)
  }

  write(key: string, snapshot: ProviderModelCatalogCacheRecord): void {
    const file = this.file(key)
    const value = { version: 1, ...snapshot }
    if (parseCache(value).unreadableEntries) throw new Error('Cannot save an invalid provider catalog snapshot.')
    if (existsSync(file)) {
      const raw = readFileSync(file)
      // An unrecognized format still cannot be replaced. Keep the original
      // bytes of a recognizable but partially damaged snapshot before refresh.
      if (parseCache(JSON.parse(raw.toString('utf8')) as unknown).unreadableEntries) {
        const digest = createHash('sha256').update(raw).digest('hex')
        const retained = `${file}.${digest}.unreadable`
        try { writeFileSync(retained, raw, { mode: 0o600, flag: 'wx', flush: true }) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !readFileSync(retained).equals(raw)) throw error
        }
      }
    }
    mkdirSync(this.directory, { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      renameSync(temp, file)
    } finally {
      rmSync(temp, { force: true })
    }
  }
}
