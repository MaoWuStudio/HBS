// SPDX-License-Identifier: MPL-2.0
import type { DirectoryCapability, DirectoryOrigin } from './modelDirectory'
import type { ContextWindowCapabilityIdentity, ContextWindowSource, ContextWindowStatus } from './modelCapabilities'
import type { ProviderStructuredToolsCapabilityProjection } from './providerStructuredToolsCapability'
import type { ModelReasoningCapability } from '../runtime/reasoningRuntime'
import type { ModelContextWindowOptions } from './contextWindowOverrides'
import { isOpenAIProtocolPreference, type OpenAIProtocolPreference } from './openaiProtocol'

/** Discovery is advisory: absence from this catalog never disables an explicit model ID. */
export interface ProviderCatalogModel {
  /** Native Ollama remote alias. A loopback server may forward its inference to the cloud. */
  ollamaCloud?: boolean
  catalogHints?: import('./catalogHints').CatalogHints
  declaredThinking?: boolean
  id: string
  displayName: string
  /** Optional display alias used by catalog consumers accepting id/name entries. */
  name?: string
  supportsThinking: boolean
  provider: string
  contextWindow?: number
  maxOutputTokens?: number
  advertisedContextWindow?: number
  autoCompactTriggerTokens?: number
  contextWindowOptions?: ModelContextWindowOptions
  contextWindowSource?: ContextWindowSource
  contextWindowStatus?: ContextWindowStatus
  contextWindowIdentity?: ContextWindowCapabilityIdentity
  contextWindowCatalogIdentity?: string
  productLine?: string
  baseModelId?: string
  modelVersion?: string
  /** ISO date or timestamp (from provider API `created`/`created_at` or maintained catalog `release_date`). */
  releaseDate?: string
  /** Claude uses lifecycle as the authority even when a scheduled retirement is overdue. */
  lifecycle?: 'active' | 'deprecated' | 'retired'
  arkWebSearch?: boolean
  /** Independent of the selectable effort levels. Omitted on older Codex catalogs. */
  codexReasoningEffortUpdates?: boolean
  anthropicTools?: Readonly<{ webSearch?: boolean; asyncTools?: boolean }>
  /** ISO calendar date. Null explicitly means no announced shutdown. */
  shutdownDate?: string | null
  compactionCompatibilityId?: string
  reasoningCapability?: ModelReasoningCapability
  structuredToolsCapability?: ProviderStructuredToolsCapabilityProjection
  inputModalities?: readonly string[]
  outputModalities?: readonly string[]
  supportedGenerationMethods?: readonly string[]
  /** Per-operation statements from the account catalog, before host protocol checks. */
  declaredOperations?: Partial<Record<DirectoryCapability, boolean>>
  capabilities?: readonly DirectoryCapability[]
  aliases?: readonly string[]
  availability?: 'current' | 'stale' | 'removed'
  origins?: readonly DirectoryOrigin[]
  incompleteScope?: boolean
  retainedBy?: ('session' | 'profile' | 'task' | 'plugin' | 'route')[]
  /** Legacy implicit selection, frozen before refresh; discovery never opts new IDs in. */
  catalogDefaultEnabled?: boolean
  /** A published model reference is advisory and does not verify credentials or account access. */
  catalogSource?: 'official_reference'
  catalogSourceUrl?: string
  catalogReviewedAt?: string
}

export function isRetiringModel(model: Pick<ProviderCatalogModel, 'shutdownDate' | 'lifecycle'>): boolean {
  return model.lifecycle === undefined ? Boolean(model.shutdownDate) : model.lifecycle === 'deprecated'
}

export interface ProviderModelCatalogRequest {
  provider: string
  force?: boolean
  cachedOnly?: boolean
  /** Project a pending selection over already stored, enabled credentials only. */
  scopePreview?: { ids: string[]; active?: string; pool: boolean }
  draft?: {
    openaiProtocol?: OpenAIProtocolPreference
    baseUrl?: string
    apiKey?: string
    keyId?: string
    oauthCredentialId?: string
  }
}

export interface ProviderModelCatalogSnapshot {
  provider: string
  models: ProviderCatalogModel[]
  updatedAt: number | null
  checkedAt: number | null
  status: 'ready' | 'stale' | 'error' | 'loading' | 'empty'
  reason?: string
  draft?: boolean
  /** Effective saved selection, including retained IDs absent from the remote catalog. */
  enabledModelIds?: string[]
  defaultModelIds?: string[]
  newModelIds?: string[]
  direct?: boolean
  changes?: { added: string[]; removed: string[]; previousDefault?: string; defaultModel?: string }
  /** Dynamic snapshots replace earlier results without unioning old UI selections. */
  dynamicSelection?: boolean
  selectionMode?: 'explicit' | 'implicit'
  source?: 'provider_api' | 'official_reference'
}

export function resolveProviderModelCatalogEnabledIds(input: {
  models: readonly { id: string; catalogDefaultEnabled?: boolean }[]
  configuredModelIds?: readonly string[]
  modelAllowlistMode?: 'implicit' | 'explicit'
  previousEnabledModelIds?: readonly string[]
  retainedModelIds?: readonly string[]
}): string[] {
  if (resolveProviderModelCatalogSelectionMode(input.configuredModelIds, input.modelAllowlistMode) === 'explicit') {
    return [...new Set(input.configuredModelIds ?? [])]
  }
  return [...new Set([
    ...(input.previousEnabledModelIds ?? input.models.filter((model) => model.catalogDefaultEnabled !== false).map((model) => model.id)),
    ...input.models.filter((model) => model.catalogDefaultEnabled === true).map((model) => model.id),
    ...(input.retainedModelIds ?? []),
  ])]
}

/** An absent flag preserves existing nonempty-list selection and empty-list defaults. */
export function resolveProviderModelCatalogSelectionMode(
  configuredModelIds?: readonly string[],
  mode?: 'implicit' | 'explicit',
): 'implicit' | 'explicit' {
  return mode ?? (configuredModelIds?.length ? 'explicit' : 'implicit')
}

export interface ProviderConnectionTestResult {
  success: boolean
  status?: 'not_verified'
  message: string
  checkedAt: number
  modelCount?: number
}

export const PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000
export const PROVIDER_MODEL_CATALOG_CHANNELS = {
  read: 'models:read-provider-catalog',
  test: 'models:test-provider-connection',
  governance: 'models:capability-governance',
  changed: 'models:provider-catalog-changed',
  updated: 'models:catalog-updated',
} as const

export interface ProviderModelCatalogApi {
  governProviderModel(input: import('./providerModelGovernance').ModelGovernanceRequest): Promise<import('./providerModelGovernance').ModelCapabilitySnapshot>
  readProviderModelCatalog(input: ProviderModelCatalogRequest): Promise<ProviderModelCatalogSnapshot>
  testProviderConnection(input: ProviderModelCatalogRequest): Promise<ProviderConnectionTestResult>
  onProviderModelCatalogChanged(listener: (snapshot: ProviderModelCatalogSnapshot) => void): () => void
  onModelCatalogUpdated(listener: () => void): () => void
}

export function parseProviderModelCatalogRequest(value: unknown): ProviderModelCatalogRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid model catalog request.')
  const record = value as Record<string, unknown>
  if (typeof record.provider !== 'string' || !record.provider.trim()) throw new Error('A provider is required.')
  if (record.force !== undefined && typeof record.force !== 'boolean') throw new Error('Invalid catalog refresh option.')
  if (record.cachedOnly !== undefined && typeof record.cachedOnly !== 'boolean') throw new Error('Invalid catalog read option.')
  if (record.cachedOnly && (record.draft !== undefined || record.force)) throw new Error('Cannot refresh a saved-only catalog request.')
  const request: ProviderModelCatalogRequest = { provider: record.provider.trim() }
  if (record.cachedOnly) request.cachedOnly = true
  if (record.scopePreview !== undefined) {
    const draft = record.scopePreview
    if (!request.cachedOnly || !draft || typeof draft !== 'object' || Array.isArray(draft)
      || !('ids' in draft) || !Array.isArray(draft.ids) || !draft.ids.every((id: unknown) => typeof id === 'string')
      || !('pool' in draft) || typeof draft.pool !== 'boolean'
      || 'active' in draft && draft.active !== undefined && typeof draft.active !== 'string') throw new Error('Invalid credential preview.')
    request.scopePreview = { ids: draft.ids, pool: draft.pool,
      ...('active' in draft && typeof draft.active === 'string' && { active: draft.active }) }
  }
  if (typeof record.force === 'boolean') request.force = record.force
  if (record.draft !== undefined) {
    if (!record.draft || typeof record.draft !== 'object' || Array.isArray(record.draft)) throw new Error('Invalid catalog draft.')
    const draft = record.draft as Record<string, unknown>
    request.draft = {}
    if (draft.openaiProtocol !== undefined) {
      if (!isOpenAIProtocolPreference(draft.openaiProtocol)) throw new Error('Invalid catalog protocol.')
      request.draft.openaiProtocol = draft.openaiProtocol
    }
    for (const key of ['baseUrl', 'apiKey', 'keyId', 'oauthCredentialId'] as const) {
      if (draft[key] === undefined) continue
      if (typeof draft[key] !== 'string') throw new Error('Invalid catalog draft field.')
      request.draft[key] = draft[key]
    }
  }
  return request
}
