// SPDX-License-Identifier: MPL-2.0
import { isExecutionBackend, isExternalAgentBackend } from '../providers/executionRoute'

export const SESSION_EXECUTION_ROUTE_METADATA_KEY = 'sessionExecutionRouteV1'

export const SESSION_EXECUTION_ROUTE_AUTHORITY_METADATA_KEYS = Object.freeze([
  SESSION_EXECUTION_ROUTE_METADATA_KEY,
  'lastExecutionBackendType',
  'lastExecutionApiProvider',
  'lastExecutionModel',
  'lastExecutionPreferredModelId',
  'lastExecutionModelLabel',
  'lastExecutionProviderLabel',
] as const)

export interface SessionExecutionRouteV1 {
  version: 1
  backendType: string
  model: string
  selectionId: string
  apiProvider?: string
}

type RouteInput = {
  backendType?: unknown
  apiProvider?: unknown
  model?: unknown
  selectionId?: unknown
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function parseSelectionId(value: unknown): {
  backendType?: string
  apiProvider?: string
  model?: string
} {
  const selectionId = optionalString(value)
  if (!selectionId) return {}

  const nativeMatch = selectionId.match(/^api_([^:]+)::(.+)$/)
  if (nativeMatch) {
    return {
      backendType: 'native_agent',
      apiProvider: nativeMatch[1],
      model: nativeMatch[2],
    }
  }

  const backendMatch = selectionId.match(/^([^:]+)::(.+)$/)
  if (backendMatch) {
    return {
      backendType: backendMatch[1],
      model: backendMatch[2],
    }
  }

  return { model: selectionId }
}

function buildSelectionId(input: {
  backendType: string
  apiProvider?: string
  model: string
}): string {
  if (input.backendType === 'native_agent' && input.apiProvider) {
    return `api_${input.apiProvider}::${input.model}`
  }
  if (isExternalAgentBackend(input.backendType)) {
    return `${input.backendType}::${input.model}`
  }
  return input.model
}

export function createSessionExecutionRoute(input: RouteInput): SessionExecutionRouteV1 | null {
  const parsedSelection = parseSelectionId(input.selectionId ?? input.model)
  const backendType = optionalString(input.backendType) ?? parsedSelection.backendType
  const apiProvider = optionalString(input.apiProvider) ?? parsedSelection.apiProvider
  const rawModel = optionalString(input.model)
  const parsedModel = parseSelectionId(rawModel)
  const model = parsedModel.model ?? parsedSelection.model

  if (!isExecutionBackend(backendType) || !model) return null
  if (backendType === 'native_agent' && !apiProvider) return null
  if (parsedSelection.backendType && parsedSelection.backendType !== backendType) return null
  if (parsedSelection.apiProvider && apiProvider && parsedSelection.apiProvider !== apiProvider) return null
  if (parsedSelection.model && parsedSelection.model !== model) return null

  const route = {
    version: 1 as const,
    backendType,
    model,
    selectionId: buildSelectionId({ backendType, apiProvider, model }),
    ...(apiProvider ? { apiProvider } : {}),
  }
  return route
}

function readAtomicRoute(metadata: Record<string, unknown>): SessionExecutionRouteV1 | null {
  const value = metadata[SESSION_EXECUTION_ROUTE_METADATA_KEY]
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as Record<string, unknown>
  if (candidate.version !== 1) return null
  return createSessionExecutionRoute({
    backendType: candidate.backendType,
    apiProvider: candidate.apiProvider,
    model: candidate.model,
    selectionId: candidate.selectionId,
  })
}

export function readSessionExecutionRoute(
  metadata: Record<string, unknown> | null | undefined,
): SessionExecutionRouteV1 | null {
  if (!metadata) return null
  const atomic = readAtomicRoute(metadata)
  if (atomic) return atomic

  const lastExecution = createSessionExecutionRoute({
    backendType: metadata.lastExecutionBackendType,
    apiProvider: metadata.lastExecutionApiProvider,
    model: metadata.lastExecutionModel ?? metadata.lastExecutionPreferredModelId,
    selectionId: metadata.lastExecutionPreferredModelId,
  })
  if (lastExecution) return lastExecution

  const preferred = createSessionExecutionRoute({
    backendType: metadata.preferredBackendType,
    apiProvider: metadata.preferredApiProvider,
    model: metadata.preferredModelId,
    selectionId: metadata.preferredModelId,
  })
  if (preferred) return preferred

  return createSessionExecutionRoute({
    backendType: metadata.backendType,
    apiProvider: metadata.apiProvider,
    model: metadata.model,
    selectionId: metadata.model,
  })
}

/** Automatic media routes follow the channel selected in the composer, including unsent drafts.
 * Keep external backends distinct from paid API channels. */
export function sessionModalityChannel(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  active?: string | null,
  fallback?: string | null,
): string | undefined {
  const route = readPreferredSessionExecutionRoute(metadata)
  const stored = metadata?.[SESSION_EXECUTION_ROUTE_METADATA_KEY]
  const provider = optionalString(active) ?? route?.apiProvider ?? route?.backendType
    ?? optionalString(metadata?.preferredApiProvider)
    ?? optionalString(stored && typeof stored === 'object' && 'apiProvider' in stored && stored.apiProvider)
    ?? optionalString(metadata?.apiProvider) ?? optionalString(fallback)
  return provider === 'openai-responses' ? 'openai' : provider
}

export function readPreferredSessionExecutionRoute(
  metadata: Record<string, unknown> | null | undefined,
): SessionExecutionRouteV1 | null {
  if (!metadata) return null
  const existingRoute = readSessionExecutionRoute(metadata)
  return resolveSessionExecutionRoute({
    existingRoute,
    backendType: metadata.preferredBackendType,
    apiProvider: metadata.preferredApiProvider,
    model: metadata.preferredModelId,
    selectionId: metadata.preferredModelId,
  }) ?? existingRoute
}

/**
 * Resolves an explicit selection without inventing a provider. An existing
 * route may fill omitted fields only when every supplied identity field still
 * matches that exact persisted tuple.
 */
export function resolveSessionExecutionRoute(input: RouteInput & {
  existingRoute?: SessionExecutionRouteV1 | null
}): SessionExecutionRouteV1 | null {
  const direct = createSessionExecutionRoute(input)
  if (direct) return direct

  const existing = input.existingRoute
  if (!existing || !isExecutionBackend(existing.backendType)) return null
  const parsedSelection = parseSelectionId(input.selectionId ?? input.model)
  const requestedBackend = optionalString(input.backendType) ?? parsedSelection.backendType
  const requestedProvider = optionalString(input.apiProvider) ?? parsedSelection.apiProvider
  const requestedModel = parseSelectionId(optionalString(input.model)).model ?? parsedSelection.model

  if (requestedBackend && requestedBackend !== existing.backendType) return null
  if (requestedProvider && requestedProvider !== existing.apiProvider) return null
  if (requestedModel && requestedModel !== existing.model) return null
  return existing
}

export function writeSessionExecutionRouteMetadata(
  existingMetadata: Record<string, unknown> | null | undefined,
  route: SessionExecutionRouteV1,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...(existingMetadata ?? {}),
    [SESSION_EXECUTION_ROUTE_METADATA_KEY]: route,
    preferredBackendType: route.backendType,
    preferredModelId: route.selectionId,
    lastExecutionBackendType: route.backendType,
    lastExecutionModel: route.model,
    lastExecutionPreferredModelId: route.selectionId,
  }
  if (route.apiProvider) {
    next.preferredApiProvider = route.apiProvider
    next.lastExecutionApiProvider = route.apiProvider
  } else {
    delete next.preferredApiProvider
    delete next.lastExecutionApiProvider
  }
  return next
}

export function stripSessionExecutionRouteAuthorityMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) }
  for (const key of SESSION_EXECUTION_ROUTE_AUTHORITY_METADATA_KEYS) {
    delete next[key]
  }
  return next
}
