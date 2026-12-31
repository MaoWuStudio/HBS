// SPDX-License-Identifier: MPL-2.0
import { primaryCatalog, projectCatalogSelection, referenceOnly } from '@shared/providers/catalogSelection'
import { matchesModelRule, type ProviderModelPolicy } from '@shared/providers/modelDirectory'
import { isAutomaticModalityPreset } from '@shared/providers/modelDefaults'
import { isGeminiTranscribe1Model, supportsVertexTranscribe1 } from '@shared/contracts/modalityRouting'
import { isOfficialMetaEndpoint, isRetiredMetaModel } from '@shared/providers/capabilities/meta'
import { describeSource, displayScope, kimiChannelRetirement, mergeDirectoryRows, sourceKey } from './directory-projection'
import {
  isRetiringModel,
  PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS,
  resolveProviderModelCatalogEnabledIds,
  resolveProviderModelCatalogSelectionMode,
  type ProviderConnectionTestResult,
  type ProviderModelCatalogSnapshot,
} from '@shared/providers/providerModelCatalog'
import type { ApiModelConfig, ModelEntry } from './model-fetcher'
import type { CodexCatalogVersionResolver } from './codex-catalog-version'
import { testGoogleVertexModel } from './google-vertex-models'

import type { ApiProviderConfig } from '../../config/provider-api-key-config'
import { buildProviderModelSources } from './provider-model-catalog-sources'
import { executableSources, selectCatalogSources } from './model-admission'
export { currentProviderModelCatalogService, installProviderModelCatalogService } from './model-admission'

export interface ProviderModelCatalogSource {
  config: ApiModelConfig
  scopePolicy?: { active?: string; pool: boolean }
  modelPolicy?: ProviderModelPolicy
  modelAllowlist?: string[]
  modelAllowlistMode?: 'implicit' | 'explicit'
  defaultModel?: string
  /** Used only to remove credential literals from transport errors. Never persisted. */
  secrets?: string[]
  error?: string
}

type Dependency = { id: string; kinds: NonNullable<ModelEntry['retainedBy']> }

export interface ProviderModelCatalogCacheRecord {
  dependencies?: Dependency[]
  models: ModelEntry[]
  updatedAt: number
  /** Actual catalog query version, separate from stable account/endpoint cache identity. */
  clientVersion?: string
  /** A migration baseline, not a rewritten Provider configuration. */
  initialModelIds?: string[]
  /** Selected IDs absent from a later successful refresh of this exact source. */
  removedIds?: string[]
  /** Only the release line survives removal. Never carry capabilities or access forward. */
  removedPresetLines?: Record<string, string>
  /** Read-only diagnostic for a recognizable snapshot with damaged entries. */
  unreadableEntries?: number
}

export interface ProviderModelCatalogStorage {
  read(key: string): ProviderModelCatalogCacheRecord | null
  write(key: string, record: ProviderModelCatalogCacheRecord): void
}

interface SourceState {
  record: ProviderModelCatalogCacheRecord | null
  checkedAt: number | null
  reason?: string
  attempted: boolean
  initialModelIds: string[]
  previousIds?: Set<string>
  dependencyIssue?: string
  pending?: Promise<void>
  pendingForce?: boolean
  forceRequested?: boolean
}

function safeFailure(error: unknown, sources: ProviderModelCatalogSource[]): string {
  let message = error instanceof Error ? error.message : 'Model discovery failed.'
  for (const source of sources) {
    const literals = [source.config.apiKey, source.config.baseUrl, ...(source.secrets ?? [])]
      .filter((value): value is string => Boolean(value)).sort((a, b) => b.length - a.length)
    for (const literal of literals) message = message.split(literal).join('[redacted]')
  }
  return message
    .replace(/\b(?:https?:\/\/)[^\s<>"']+/gi, '[endpoint]')
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
}

/** A key that omitted a model never participated in mergeDirectoryRows. Don't let
 * a partial listing advertise hosted capabilities across the whole credential pool. */
function catalogRow(model: ModelEntry, sourceCount: number, catalogDefaultEnabled: boolean): ModelEntry {
  const row = { ...model, catalogDefaultEnabled }
  const origins = model.origins ?? []
  const supplied = new Set(origins.filter(origin => origin.evidence !== 'reference' && origin.evidence !== 'observation')
    .map(origin => origin.scope))
  const partial = !sourceCount || (supplied.size || new Set(origins.map(origin => origin.scope)).size) < sourceCount
  if (partial) row.incompleteScope = true
  if (partial && row.arkWebSearch === true) delete row.arkWebSearch
  if (partial && row.codexReasoningEffortUpdates === true) delete row.codexReasoningEffortUpdates
  if (partial && model.provider === 'anthropic') {
    delete row.reasoningCapability
    row.anthropicTools = {
      webSearch: model.anthropicTools?.webSearch === false ? false : undefined,
      asyncTools: model.anthropicTools?.asyncTools === false ? false : undefined,
    }
  }
  return row
}

function directCatalog(provider: string, sources: ProviderModelCatalogSource[]) {
  return !!sources.length && sources.every(({ config }) => primaryCatalog(provider,
    config.capabilityRoute?.baseUrl ?? config.baseUrl, config.capabilityRoute?.protocolAdapterId))
}

function scopeCount(provider: string, sources: ProviderModelCatalogSource[]) {
  const regional = provider === 'google-vertex' ? sources.filter(s => supportsVertexTranscribe1(s.config.baseUrl)).length : sources.length
  return (id: string) => regional !== sources.length && isGeminiTranscribe1Model(id) ? regional : sources.length
}

function dynamicSelection(provider: string, sources: ProviderModelCatalogSource[], rows: Map<string, ModelEntry>) {
  const source = sources.find(item => !item.error && item.modelPolicy?.selection)
  if (!source?.modelPolicy || resolveProviderModelCatalogSelectionMode(source.modelAllowlist, source.modelAllowlistMode) === 'explicit') return
  return projectCatalogSelection(provider, [...rows.values()], source.modelPolicy, directCatalog(provider, sources), source.defaultModel)
}

/** One saved catalog owner. Draft requests never enter the saved-state maps or storage. */
export class ProviderModelCatalogService {
  private readonly states = new Map<string, SourceState>()
  private readonly baselines = new Map<string, { enabled: Set<string>; defaultModel?: string }>()
  private readonly providers = new Map<string, ProviderModelCatalogSource[]>()

  constructor(private readonly options: {
    fetchModels(provider: string, config: ApiModelConfig): Promise<ModelEntry[]>
    dependencies?(provider: string, ids: string[], sources: ProviderModelCatalogSource[]): Dependency[]
    projectModels?(provider: string, config: ApiModelConfig, models: ModelEntry[]): ModelEntry[]
    storage?: ProviderModelCatalogStorage
    codexVersions?: CodexCatalogVersionResolver
    now?: () => number
    onChanged?(snapshot: ProviderModelCatalogSnapshot): void
  }) {}

  private now() { return this.options.now?.() ?? Date.now() }

  private readRecord(provider: string, source: ProviderModelCatalogSource): ProviderModelCatalogCacheRecord | null {
    return this.options.storage?.read(sourceKey(provider, source)) ?? null
  }

  private state(provider: string, source: ProviderModelCatalogSource): SourceState {
    const key = sourceKey(provider, source)
    let state = this.states.get(key)
    if (!state) {
      let record: ProviderModelCatalogCacheRecord | null = null
      let reason: string | undefined
      try { record = this.readRecord(provider, source) } catch {
        reason = 'Saved model catalog could not be read.'
      }
      state = { record, checkedAt: record?.updatedAt ?? null, attempted: false, reason,
        initialModelIds: record?.initialModelIds ?? record?.models.map((model) => model.id) ?? [] }
      this.states.set(key, state)
    }
    return state
  }

  /** Prefer a healthy peer over a failed first read, without invalidating logins. */
  healthySources(provider: string, sources: ProviderModelCatalogSource[]) {
    const healthy = sources.filter(source => {
      const state = this.state(provider, source)
      return !state.reason || state.record
    })
    return healthy.length ? healthy : sources
  }

  /** Dispatch needs only this credential's row, before directory intersection. */
  sourceModel(provider: string, source: ProviderModelCatalogSource, id: string) {
    if (kimiChannelRetirement(provider, source, id, this.now())?.lifecycle === 'retired') return undefined
    if (provider === 'meta_muse' && isOfficialMetaEndpoint(source.config.baseUrl) && isRetiredMetaModel(id)) return undefined
    const record = this.state(provider, source).record
    if (!record || record.removedIds?.includes(id)) return undefined
    const model = record.models.find(row => row.id === id)
    if (!model) return undefined
    return this.options.projectModels?.(provider, source.config, [model])[0] ?? model
  }

  executableSnapshot(provider: string, settings: ApiProviderConfig) {
    const all = buildProviderModelSources(provider, settings)
    const sources = executableSources(provider, settings, all)
    return { ...this.snapshot(provider, all), sourceCount: sources.length,
      unsupportedRegion: provider === 'google-vertex' && !sources.some(s => supportsVertexTranscribe1(s.config.baseUrl)) }
  }

  snapshot(provider: string, sources: ProviderModelCatalogSource[], mode?: 'implicit' | 'explicit'): ProviderModelCatalogSnapshot {
    const states = sources.map((source) => this.state(provider, source))
    const policy = sources.find(source => source.scopePolicy)?.scopePolicy
    const effective = selectCatalogSources(provider, sources, policy, this)
    const active = new Set(effective)
    const required = scopeCount(provider, effective)
    const models = new Map<string, ModelEntry>()
    const inactive = new Map<string, ModelEntry>()
    const previous = new Set<string>()
    const retainedBy = new Map<string, Dependency['kinds']>()
    const enabledModelIds = new Set<string>()
    const defaults = new Set<string>()
    sources.forEach((source, index) => {
      const state = states[index]
      const record = state.record
      const saved = record?.models ?? []
      if (state.previousIds) for (const id of state.previousIds) previous.add(id)
      else for (const row of saved) if (!referenceOnly(row)) previous.add(row.id)
      const config = record?.clientVersion ? { ...source.config, clientVersion: record.clientVersion } : source.config
      const projected = this.options.projectModels?.(provider, config, saved) ?? saved
      const stale = !!state.reason || Boolean(record && this.now() - record.updatedAt >= PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS)
      const now = this.now()
      const rows = describeSource(provider, source, projected, record?.updatedAt ?? null, stale, state.reason, now)
      // An out-of-region source cannot retire a model on a compatible sibling.
      const excludeTranscribe = provider === 'google-vertex' && !supportsVertexTranscribe1(config.baseUrl)
      const eligible = (id: string) => !excludeTranscribe || !isGeminiTranscribe1Model(id)
      const missing = new Set(record?.removedIds?.filter(eligible))
      const retiring = new Set(rows.filter(row => isRetiringModel(row) || row.availability === 'removed').map(row => row.id))
      const base = [...state.initialModelIds.filter(id => eligible(id) && !retiring.has(id)), ...rows.filter(item => !missing.has(item.id)
        && item.catalogDefaultEnabled === true).map(item => item.id)]
      if (active.has(source)) for (const id of base) defaults.add(id)
      if (source.defaultModel) defaults.add(source.defaultModel)
      for (const row of rows) {
        if (missing.has(row.id)) continue
        if (!referenceOnly(row) && matchesModelRule(row, source.modelPolicy?.autoInclude)) base.push(row.id)
      }
      const retained = [...missing].map(id => ({
        id, provider, displayName: id, supportsThinking: false, availability: 'removed' as const, capabilities: [],
        ...kimiChannelRetirement(provider, source, id, now),
        ...(record?.removedPresetLines && Object.hasOwn(record.removedPresetLines, id)
          && { productLine: record.removedPresetLines[id] }),
        origins: [{ scope: displayScope(sourceKey(provider, source)), status: 'removed' as const, updatedAt: record?.updatedAt ?? null,
          evidence: 'metadata' as const, capabilities: [] }],
      }))
      mergeDirectoryRows(active.has(source) ? models : inactive, [...rows.filter(row => !missing.has(row.id)), ...retained])
      if (!active.has(source)) return
      for (const entry of record?.dependencies ?? []) retainedBy.set(entry.id, entry.kinds)
      const enabled = resolveProviderModelCatalogEnabledIds({
        models: [], configuredModelIds: source.modelAllowlist, modelAllowlistMode: source.modelAllowlistMode,
        previousEnabledModelIds: base, retainedModelIds: source.defaultModel ? [source.defaultModel] : [],
      })
      for (const id of enabled) enabledModelIds.add(id)
    })
    for (const [id, row] of models) models.set(id, catalogRow(row, required(id), enabledModelIds.has(id)))
    for (const [id, row] of inactive) if (!models.has(id)) models.set(id, catalogRow(row, 0, false))
    for (const [id, kinds] of retainedBy) {
      const row = models.get(id)
      if (row && !row.incompleteScope && !referenceOnly(row)) row.retainedBy = kinds
    }
    const selection = dynamicSelection(provider, effective, models)
    if (selection) {
      for (const id of selection.generated) {
        const row = models.get(id)
        if (row) delete row.retainedBy
      }
      enabledModelIds.clear()
      for (const id of selection.enabled) enabledModelIds.add(id)
    }
    const failures = states.flatMap((state) => {
      const diagnostic = state.record?.unreadableEntries ? 'Saved model catalog is partly unreadable.' : undefined
      const reasons = [diagnostic, state.reason, state.dependencyIssue].filter(Boolean).join(' ')
      return reasons ? [reasons] : []
    })
    const updated = states.flatMap((state) => state.record ? [state.record.updatedAt] : [])
    const checked = states.flatMap((state) => state.checkedAt === null ? [] : [state.checkedAt])
    const hasSnapshot = updated.length > 0
    const before = this.baselines.get(provider)
    const defaultModel = effective[0]?.defaultModel
    const changes = before && {
      added: [...enabledModelIds].filter(id => !before.enabled.has(id)),
      removed: [...before.enabled].filter(id => !enabledModelIds.has(id)),
      ...(defaultModel !== before.defaultModel && { previousDefault: before.defaultModel, defaultModel }),
    }
    const stale = states.some((state) => state.record && this.now() - state.record.updatedAt >= PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS)
    return {
      provider,
      direct: directCatalog(provider, effective),
      ...(changes && { changes }),
      models: [...models.values()].map(model => ({ ...model, catalogDefaultEnabled: enabledModelIds.has(model.id) })),
      ...(models.size && [...models.values()].every(model => model.catalogSource === 'official_reference') ? { source: 'official_reference' as const } : {}),
      enabledModelIds: [...enabledModelIds],
      ...(selection && { dynamicSelection: true }),
      defaultModelIds: selection ? [...selection.generated] : [...defaults],
      newModelIds: states.some(state => state.previousIds)
        ? [...models.values()].filter(row => !previous.has(row.id) && !referenceOnly(row) && row.availability === 'current').map(row => row.id) : [],
      selectionMode: mode ?? (sources.some((source) => resolveProviderModelCatalogSelectionMode(source.modelAllowlist, source.modelAllowlistMode) === 'explicit') ? 'explicit' : 'implicit'),
      updatedAt: updated.length ? Math.min(...updated) : null,
      checkedAt: checked.length ? Math.max(...checked) : null,
      status: failures.length ? (hasSnapshot ? 'stale' : 'error')
        : states.some((state) => state.pending) ? (hasSnapshot ? 'stale' : 'loading')
          : stale ? 'stale' : models.size ? 'ready' : 'empty',
      ...(failures.length ? { reason: `${failures.length}/${sources.length}: ${[...new Set(failures)].join('; ')}` } : {}),
    }
  }

  async read(provider: string, sources: ProviderModelCatalogSource[], options: {
    force?: boolean; draft?: boolean; modelAllowlistMode?: 'implicit' | 'explicit'; waitForRefresh?: boolean
    metadataRefresh?: Promise<boolean>
  } = {}): Promise<ProviderModelCatalogSnapshot> {
    if (options.draft) return this.preview(provider, sources, options.modelAllowlistMode, options.force, options.metadataRefresh)
    const last = this.providers.get(provider)
    this.providers.set(provider, sources)
    // Publish new metadata for the current sources even if discovery finished first.
    void options.metadataRefresh?.then(changed => {
      const current = this.providers.get(provider)
      if (changed && current) this.options.onChanged?.(this.snapshot(provider, current))
    }).catch(() => {})
    const work: Promise<void>[] = []
    let dependencies: Dependency[] | undefined
    let affected: Set<ProviderModelCatalogSource> | undefined
    for (const source of sources) {
      const state = this.state(provider, source)
      if (source.modelPolicy?.disabled && !options.force) continue
      if (options.force || !state.attempted || state.checkedAt === null
        || this.now() - state.checkedAt >= PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS) {
        if (!work.length && sources.some(s => this.state(provider, s).record)) {
          const before = this.snapshot(provider, sources)
          const enabled = new Set(before.enabledModelIds)
          this.baselines.set(provider, { enabled, defaultModel: (last ?? sources)[0]?.defaultModel })
          if (this.options.dependencies && before.dynamicSelection) {
            const ids = before.models.filter(row => enabled.has(row.id) && !row.incompleteScope &&
              row.availability !== 'removed' && !referenceOnly(row)).map(row => row.id)
            affected = new Set(selectCatalogSources(provider, sources, source.scopePolicy, this))
            for (const item of affected) this.state(provider, item).dependencyIssue = undefined
            if (ids.length) {
              try { dependencies = this.options.dependencies(provider, ids, sources).filter(d => enabled.has(d.id)) }
              catch {
                // Preserve the last confirmed bindings. Discovery and explicit revocations still take effect.
                for (const item of affected) this.state(provider, item).dependencyIssue = 'Could not check saved model dependencies.'
              }
            } else dependencies = []
          }
        }
        work.push(this.refresh(provider, source, state, options.force, affected?.has(source) ? dependencies : undefined))
      }
    }
    if (options.force && options.waitForRefresh !== false) await Promise.all(work)
    return this.snapshot(provider, sources, options.modelAllowlistMode)
  }

  private async fetchModels(provider: string, config: ApiModelConfig, force?: boolean, previousVersion?: string) {
    const versions = this.options.codexVersions
    if (provider !== 'openai-codex' || config.clientVersion || !versions) {
      return { models: await this.options.fetchModels(provider, config), clientVersion: config.clientVersion }
    }
    const { candidateVersion, fallbackVersion } = await versions.resolve({ force })
    const fallback = previousVersion ?? fallbackVersion
    try {
      const models = await this.options.fetchModels(provider, { ...config, clientVersion: candidateVersion })
      return { models, clientVersion: candidateVersion }
    } catch (candidateError) {
      if (candidateVersion === fallback) throw candidateError
      // This is a read-only directory retry; it neither switches accounts nor
      // changes the version/transport of a running inference request.
      try {
        const models = await this.options.fetchModels(provider, { ...config, clientVersion: fallback })
        return { models, clientVersion: fallback }
      } catch (fallbackError) {
        const message = (error: unknown) => error instanceof Error ? error.message : 'Model discovery failed.'
        throw new Error(`Codex catalog ${candidateVersion}: ${message(candidateError)}; previous ${fallback}: ${message(fallbackError)}`)
      }
    }
  }

  private refresh(provider: string, source: ProviderModelCatalogSource, state: SourceState, force?: boolean, dependencies?: Dependency[]): Promise<void> {
    if (state.pending) {
      // A completed local download may invalidate even an in-flight forced tag read.
      // Coalesce simultaneous completions into one fresh inventory after that read.
      if (force && source.config.ollamaCatalog) state.forceRequested = true
      if (force && !state.pendingForce && provider === 'openai-codex'
        && !source.config.clientVersion && this.options.codexVersions) state.forceRequested = true
      return state.pending
    }
    state.attempted = true
    state.pendingForce = force === true
    state.pending = Promise.resolve().then(async () => {
      try {
        do {
          state.pendingForce ||= state.forceRequested === true
          state.forceRequested = false
          try {
            if (source.error) throw new Error(source.error)
            const { models, clientVersion } = await this.fetchModels(provider, source.config, state.pendingForce, state.record?.clientVersion)
            if (provider === 'openai-codex' && !source.config.clientVersion && clientVersion) {
              this.options.codexVersions?.recordSuccess(clientVersion)
            }
            state.previousIds = state.record && !state.record.unreadableEntries
              ? new Set(state.record.models.filter(row => !referenceOnly(row)).map(item => item.id)) : undefined
            const currentIds = new Set(models.map(item => item.id))
            const retained = new Set([...source.modelAllowlist ?? [], ...source.modelPolicy?.selection?.pinned ?? [], source.defaultModel, ...state.initialModelIds])
            const previous = new Set([...state.record?.removedIds ?? [], ...state.record?.models.map(item => item.id) ?? []])
            const bindings = (dependencies ?? state.record?.dependencies ?? []).filter(d => previous.has(d.id))
            for (const binding of bindings) retained.add(binding.id)
            // Remember only actual executor presets seen on this exact credential and
            // endpoint. A returning ID always supplies its own fresh metadata.
            const removedPresetLines = new Map(Object.entries(state.record?.removedPresetLines ?? {}))
            for (const row of state.record?.models ?? []) {
              if (row.productLine && !referenceOnly(row) && isAutomaticModalityPreset(provider, row.id)) {
                removedPresetLines.set(row.id, row.productLine)
              }
            }
            for (const id of removedPresetLines.keys()) {
              if (currentIds.has(id) || !isAutomaticModalityPreset(provider, id)) removedPresetLines.delete(id)
              else retained.add(id)
            }
            const removedIds = [...previous].filter(id => retained.has(id) && !currentIds.has(id))
            state.record = { models, updatedAt: this.now(), initialModelIds: state.initialModelIds,
              ...(bindings.length && { dependencies: bindings }),
              ...(removedIds.length && { removedIds }),
              ...(removedPresetLines.size && { removedPresetLines: Object.fromEntries(removedPresetLines) }),
              ...(clientVersion ? { clientVersion } : {}) }
            state.reason = undefined
            try { this.options.storage?.write(sourceKey(provider, source), state.record) } catch {
              state.reason = 'Models refreshed, but the saved catalog could not be written.'
            }
          } catch (error) {
            state.reason = safeFailure(error, [source])
          }
          // Refreshes requested during discovery must see the updated source.
        } while (state.forceRequested)
      } finally {
        state.checkedAt = this.now()
        state.pending = undefined
        state.pendingForce = undefined
        state.forceRequested = undefined
        const current = this.providers.get(provider)
        if (current?.some((item) => sourceKey(provider, item) === sourceKey(provider, source))) {
          this.options.onChanged?.(this.snapshot(provider, current))
        }
      }
    })
    return state.pending
  }

  private async preview(provider: string, sources: ProviderModelCatalogSource[], mode?: 'implicit' | 'explicit', force?: boolean, metadataRefresh?: Promise<boolean>): Promise<ProviderModelCatalogSnapshot> {
    const metadataReady = metadataRefresh?.catch(() => false)
    const results = await Promise.allSettled(sources.map(async (source) => {
      if (source.error) throw new Error(source.error)
      let previousVersion: string | undefined
      if (provider === 'openai-codex' && !source.config.clientVersion) {
        try {
          previousVersion = (this.states.get(sourceKey(provider, source))?.record ?? this.readRecord(provider, source))?.clientVersion
        } catch { /* An unreadable optional snapshot must not block a connection test. */ }
      }
      const { models, clientVersion } = await this.fetchModels(provider, source.config, force, previousVersion)
      // Drafts are projected once in the response and have no saved snapshot to republish.
      await metadataReady
      const config = clientVersion ? { ...source.config, clientVersion } : source.config
      const projected = this.options.projectModels?.(provider, config, models) ?? models
      return describeSource(provider, source, projected, this.now(), false, undefined, this.now())
    }))
    const models = new Map<string, ModelEntry>()
    const reasons: string[] = []
    let succeeded = 0
    for (const result of results) {
      if (result.status === 'rejected') reasons.push(safeFailure(result.reason, sources))
      else {
        succeeded += 1
        mergeDirectoryRows(models, result.value)
      }
    }
    const checkedAt = this.now()
    const savedSources = this.providers.get(provider)
    const previousEnabledModelIds = savedSources ? this.snapshot(provider, savedSources).enabledModelIds ?? [] : []
    const required = scopeCount(provider, sources)
    for (const [id, row] of models) models.set(id, catalogRow(row, required(id), false))
    const selection = dynamicSelection(provider, sources, models)
    const enabledModelIds = selection?.enabled ?? [...new Set(sources.flatMap((source) => resolveProviderModelCatalogEnabledIds({
      models: [], configuredModelIds: source.modelAllowlist, modelAllowlistMode: source.modelAllowlistMode,
      previousEnabledModelIds, retainedModelIds: source.defaultModel ? [source.defaultModel] : [],
    })))]
    return {
      provider, direct: directCatalog(provider, sources),
      models: [...models.values()].map(model => ({ ...model, catalogDefaultEnabled: enabledModelIds.includes(model.id) })),
      ...(models.size && [...models.values()].every(model => model.catalogSource === 'official_reference') ? { source: 'official_reference' as const } : {}),
      ...(selection && { dynamicSelection: true, defaultModelIds: [...selection.generated] }),
      enabledModelIds, updatedAt: succeeded ? checkedAt : null, checkedAt, draft: true,
      selectionMode: mode ?? (sources.some((source) => resolveProviderModelCatalogSelectionMode(source.modelAllowlist, source.modelAllowlistMode) === 'explicit') ? 'explicit' : 'implicit'),
      status: reasons.length ? (succeeded ? 'stale' : 'error') : models.size ? 'ready' : 'empty',
      ...(reasons.length ? { reason: [...new Set(reasons)].join('; ') } : {}),
    }
  }

  async testConnection(provider: string, sources: ProviderModelCatalogSource[]): Promise<ProviderConnectionTestResult> {
    if (!sources.length) return { success: false, message: 'No enabled credential is configured.', checkedAt: this.now() }
    const referenceMessage = 'Official reference models loaded; credentials and model access have not been verified. Test a model call to verify this channel.'
    // A Cloud key only lists reference models. Merging those with a live service
    // account catalog would hide the fact that the key has never been tested.
    const isServiceAccount = (source: ProviderModelCatalogSource) => source.config.apiKey?.trim().startsWith('{')
    if (provider === 'google-vertex' && !sources.every(isServiceAccount)) {
      const checks = await Promise.allSettled(sources.map(async source => {
        const { config, defaultModel, error } = source
        if (error) throw new Error(error)
        if (!config.apiKey) throw new Error('No Vertex AI Cloud credential is configured.')
        if (isServiceAccount(source)) {
          const catalog = await this.preview(provider, [source])
          if (catalog.status === 'error') throw new Error(catalog.reason)
          return catalog.source === 'official_reference' ? referenceMessage : undefined
        }
        const verified = defaultModel && await testGoogleVertexModel(config.apiKey, config.baseUrl, defaultModel, config.request)
        return verified ? undefined : 'Choose a Vertex AI publisher model to verify this channel.'
      }))
      const checkedAt = this.now()
      const failures = new Set<string>()
      const unverified = new Set<string>()
      for (const check of checks) {
        if (check.status === 'rejected') failures.add(safeFailure(check.reason, sources))
        else if (check.value) unverified.add(check.value)
      }
      if (failures.size) return { success: false, message: [...failures].join('; '), checkedAt }
      if (unverified.size) return { success: false, status: 'not_verified', message: [...unverified].join('; '), checkedAt }
      return { success: true, message: 'CountTokens succeeded for the selected Vertex AI model.', checkedAt }
    }
    const preview = await this.preview(provider, sources)
    if (preview.source === 'official_reference') return {
      success: false, status: 'not_verified',
      message: referenceMessage,
      checkedAt: preview.checkedAt!,
    }
    return {
      success: preview.status !== 'error' && preview.status !== 'stale',
      message: preview.reason ?? (preview.models.length ? 'Model catalog was read.' : 'The model catalog is empty.'),
      checkedAt: preview.checkedAt!,
      ...(preview.status === 'ready' || preview.status === 'empty' ? { modelCount: preview.models.length } : {}),
    }
  }
}
