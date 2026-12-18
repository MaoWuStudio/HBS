// SPDX-License-Identifier: MPL-2.0
import {
  RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION,
  createDefaultRuntimeWebSearchProviderConfigRegistry,
  evaluateRuntimeWebSearchProviderConfig,
  type RuntimeWebSearchKnownProviderId,
  type RuntimeWebSearchProviderConfig,
  type RuntimeWebSearchProviderConfigBlockDecision,
  type RuntimeWebSearchProviderConfigProjection,
  projectRuntimeWebSearchProviderConfig,
} from './runtime-web-search-provider-config'

export const RUNTIME_WEB_SEARCH_PROVIDER_SETTINGS_VERSION = '2026-06-15.runtime-web-search-provider-settings.v1' as const

export interface RuntimeWebSearchProviderSettings {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_PROVIDER_SETTINGS_VERSION
  activeProviderId: RuntimeWebSearchKnownProviderId
  providerConfigs: RuntimeWebSearchProviderConfig[]
}

export interface RuntimeWebSearchProviderSettingsProjection {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_PROVIDER_SETTINGS_VERSION
  activeProviderId: RuntimeWebSearchKnownProviderId
  providerCount: number
  enabledProviderIds: RuntimeWebSearchKnownProviderId[]
  providers: Array<Omit<RuntimeWebSearchProviderConfigProjection, 'apiKeyRef'>>
}

export interface RuntimeWebSearchProviderSettingsScope {
  sessionId?: string | null
  workspacePath?: string | null
}

export interface StoreRuntimeWebSearchProviderSettingsInput extends RuntimeWebSearchProviderSettingsScope {
  settings: unknown
}

export type RuntimeWebSearchProviderSettingsReasonCode =
  | RuntimeWebSearchProviderConfigBlockDecision['reasonCode']
  | 'web_search_provider_settings_scope_required'
  | 'web_search_provider_settings_invalid'

export type RuntimeWebSearchProviderSettingsDecision =
  | {
      status: 'allowed'
      settings: RuntimeWebSearchProviderSettings
    }
  | {
      status: 'blocked'
      reasonCode: RuntimeWebSearchProviderSettingsReasonCode
      safeSummary: string
      nextAllowedActions: string[]
    }

export type RuntimeWebSearchProviderSettingsStoreResult =
  | {
      ok: true
      settings: RuntimeWebSearchProviderSettings
    }
  | {
      ok: false
      reasonCode: RuntimeWebSearchProviderSettingsReasonCode
      safeSummary: string
      nextAllowedActions: string[]
    }

interface StoredRuntimeWebSearchProviderSettings {
  sessionId?: string
  workspacePath?: string
  settings: RuntimeWebSearchProviderSettings
  updatedAtMs: number
}

const webSearchProviderSettingsStore = new Map<string, StoredRuntimeWebSearchProviderSettings>()

export function resolveRuntimeWebSearchProviderSettings(
  input: unknown,
): RuntimeWebSearchProviderSettingsDecision {
  if (input === undefined || input === null) {
    return {
      status: 'allowed',
      settings: createDefaultRuntimeWebSearchProviderSettings(),
    }
  }
  if (!isRecord(input)) {
    return blockSettings(
      'web_search_provider_settings_invalid',
      'Web search provider settings must be a host-owned object.',
    )
  }

  const rawConfigs = Array.isArray(input.providerConfigs)
    ? input.providerConfigs
    : Array.isArray(input.providers)
      ? input.providers
      : []
  const mergedConfigs = new Map<RuntimeWebSearchKnownProviderId, RuntimeWebSearchProviderConfig>()
  for (const config of createDefaultRuntimeWebSearchProviderConfigRegistry()) {
    mergedConfigs.set(config.providerId, cloneConfig(config))
  }
  for (const rawConfig of rawConfigs) {
    if (!isRecord(rawConfig)) {
      return blockSettings(
        'web_search_provider_settings_invalid',
        'Web search provider settings must contain provider config objects only.',
      )
    }
    const decision = evaluateRuntimeWebSearchProviderConfig(rawConfig)
    if (decision.status === 'blocked') {
      return {
        status: 'blocked',
        reasonCode: decision.reasonCode,
        safeSummary: decision.safeSummary,
        nextAllowedActions: decision.nextAllowedActions,
      }
    }
    mergedConfigs.set(decision.config.providerId, cloneConfig(decision.config))
  }

  const providerConfigs = [...mergedConfigs.values()]
  const activeProviderId = normalizeActiveProviderId(input.activeProviderId ?? input.providerId, providerConfigs)
  if (!activeProviderId) {
    return blockSettings(
      'web_search_provider_config_provider_blocked',
      'Web search provider settings must select a known provider id.',
    )
  }

  return {
    status: 'allowed',
    settings: {
      schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_SETTINGS_VERSION,
      activeProviderId,
      providerConfigs,
    },
  }
}

export function createDefaultRuntimeWebSearchProviderSettings(): RuntimeWebSearchProviderSettings {
  return {
    schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_SETTINGS_VERSION,
    activeProviderId: 'disabled',
    providerConfigs: createDefaultRuntimeWebSearchProviderConfigRegistry(),
  }
}

export function isRuntimeWebSearchProviderEnabled(input: unknown): boolean {
  const decision = resolveRuntimeWebSearchProviderSettings(input)
  if (decision.status !== 'allowed' || decision.settings.activeProviderId === 'disabled') {
    return false
  }
  return decision.settings.providerConfigs.some((config) => (
    config.providerId === decision.settings.activeProviderId
    && config.status === 'enabled'
  ))
}

export function projectRuntimeWebSearchProviderSettings(
  settings: RuntimeWebSearchProviderSettings,
): RuntimeWebSearchProviderSettingsProjection {
  const providers = settings.providerConfigs.map((config) => {
    const projection = projectRuntimeWebSearchProviderConfig(config)
    return {
      schemaVersion: projection.schemaVersion,
      providerId: projection.providerId,
      displayName: projection.displayName,
      status: projection.status,
      hasApiKeyRef: projection.hasApiKeyRef,
      ...(projection.endpointHost ? { endpointHost: projection.endpointHost } : {}),
      ...(projection.region ? { region: projection.region } : {}),
      maxResults: projection.maxResults,
      audit: projection.audit,
    }
  })
  return {
    schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_SETTINGS_VERSION,
    activeProviderId: settings.activeProviderId,
    providerCount: providers.length,
    enabledProviderIds: settings.providerConfigs
      .filter((config) => config.status === 'enabled')
      .map((config) => config.providerId),
    providers,
  }
}

export function storeRuntimeWebSearchProviderSettingsForScope(
  input: StoreRuntimeWebSearchProviderSettingsInput,
): RuntimeWebSearchProviderSettingsStoreResult {
  const scope = normalizeScope(input)
  if (!scopeHasAnchor(scope)) {
    return settingsStoreFailure(
      'web_search_provider_settings_scope_required',
      'Web search provider settings require a sessionId or workspacePath scope.',
    )
  }
  const decision = resolveRuntimeWebSearchProviderSettings(input.settings)
  if (decision.status === 'blocked') {
    return settingsStoreFailure(decision.reasonCode, decision.safeSummary, decision.nextAllowedActions)
  }
  const stored: StoredRuntimeWebSearchProviderSettings = {
    ...scope,
    settings: cloneSettings(decision.settings),
    updatedAtMs: Date.now(),
  }
  webSearchProviderSettingsStore.set(scopeKey(scope), stored)
  return {
    ok: true,
    settings: cloneSettings(stored.settings),
  }
}

export function lookupRuntimeWebSearchProviderSettingsForScope(
  input: RuntimeWebSearchProviderSettingsScope,
): RuntimeWebSearchProviderSettings {
  const scope = normalizeScope(input)
  if (!scopeHasAnchor(scope)) {
    return createDefaultRuntimeWebSearchProviderSettings()
  }
  const matched = [...webSearchProviderSettingsStore.values()]
    .filter((entry) => settingsMatchScope(entry, scope))
    .sort((left, right) => settingsSpecificity(right) - settingsSpecificity(left) || right.updatedAtMs - left.updatedAtMs)
    .at(0)
  return matched ? cloneSettings(matched.settings) : createDefaultRuntimeWebSearchProviderSettings()
}

export function listRuntimeWebSearchProviderSettingsForScope(
  input: RuntimeWebSearchProviderSettingsScope,
): RuntimeWebSearchProviderSettings[] {
  const scope = normalizeScope(input)
  if (!scopeHasAnchor(scope)) return []
  return [...webSearchProviderSettingsStore.values()]
    .filter((entry) => settingsMatchScope(entry, scope))
    .sort((left, right) => settingsSpecificity(right) - settingsSpecificity(left) || right.updatedAtMs - left.updatedAtMs)
    .map((entry) => cloneSettings(entry.settings))
}

export function resetRuntimeWebSearchProviderSettingsForTests(): void {
  webSearchProviderSettingsStore.clear()
}

function normalizeActiveProviderId(
  value: unknown,
  providerConfigs: RuntimeWebSearchProviderConfig[],
): RuntimeWebSearchKnownProviderId | null {
  if (value === undefined) {
    return 'disabled'
  }
  if (typeof value !== 'string') {
    return null
  }
  const normalized = value.trim().toLowerCase()
  const matched = providerConfigs.find((config) => config.providerId === normalized)
  return matched ? matched.providerId : null
}

function normalizeScopeString(value: string | null | undefined) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeWorkspacePath(value: string | null | undefined) {
  const normalized = normalizeScopeString(value)
  if (!normalized) return undefined
  return normalized.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()
}

function normalizeScope(input: RuntimeWebSearchProviderSettingsScope) {
  return {
    sessionId: normalizeScopeString(input.sessionId),
    workspacePath: normalizeWorkspacePath(input.workspacePath),
  }
}

function scopeHasAnchor(scope: ReturnType<typeof normalizeScope>) {
  return Boolean(scope.sessionId || scope.workspacePath)
}

function scopeKey(input: { sessionId?: string; workspacePath?: string }) {
  return [input.sessionId ?? '', input.workspacePath ?? ''].join('\u001f')
}

function settingsMatchScope(
  entry: StoredRuntimeWebSearchProviderSettings,
  scope: ReturnType<typeof normalizeScope>,
) {
  if (!scopeHasAnchor(scope)) return false
  if (entry.sessionId && entry.sessionId !== scope.sessionId) return false
  if (entry.workspacePath && entry.workspacePath !== scope.workspacePath) return false
  return true
}

function settingsSpecificity(entry: StoredRuntimeWebSearchProviderSettings) {
  return (entry.sessionId ? 1 : 0) + (entry.workspacePath ? 1 : 0)
}

function settingsStoreFailure(
  reasonCode: RuntimeWebSearchProviderSettingsReasonCode,
  safeSummary: string,
  nextAllowedActions = defaultNextAllowedActions(),
): RuntimeWebSearchProviderSettingsStoreResult {
  return {
    ok: false,
    reasonCode,
    safeSummary,
    nextAllowedActions,
  }
}

function blockSettings(
  reasonCode: RuntimeWebSearchProviderSettingsReasonCode,
  safeSummary: string,
): Extract<RuntimeWebSearchProviderSettingsDecision, { status: 'blocked' }> {
  return {
    status: 'blocked',
    reasonCode,
    safeSummary,
    nextAllowedActions: defaultNextAllowedActions(),
  }
}

function defaultNextAllowedActions() {
  return [
    'Keep Web Search provider settings host-owned and disabled by default.',
    'Reference API keys by provider-scoped secret refs only.',
    'Do not expose provider settings, raw credentials, headers, cookies, or endpoints as tool arguments.',
  ]
}

function cloneSettings(settings: RuntimeWebSearchProviderSettings): RuntimeWebSearchProviderSettings {
  return {
    schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_SETTINGS_VERSION,
    activeProviderId: settings.activeProviderId,
    providerConfigs: settings.providerConfigs.map(cloneConfig),
  }
}

function cloneConfig(config: RuntimeWebSearchProviderConfig): RuntimeWebSearchProviderConfig {
  return JSON.parse(JSON.stringify(config)) as RuntimeWebSearchProviderConfig
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
