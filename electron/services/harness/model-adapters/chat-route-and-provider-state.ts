// SPDX-License-Identifier: MPL-2.0
import { readReasoningTier, type ReasoningTier } from '@shared/runtime/reasoningRuntime'
import {
  readSessionExecutionRoute,
  resolveSessionExecutionRoute,
  writeSessionExecutionRouteMetadata,
} from '@shared/runtime/sessionExecutionRoute'
import {
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
} from '@shared/providers/providerSessionStateMetadata'

export {
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
} from '@shared/providers/providerSessionStateMetadata'

export interface ChatRouteProviderSessionState {
  provider: string
  backendType?: string
  model?: string
  resumeToken: string
  runtimeHomePath?: string
  runtimeIsolationMode?: 'temporary' | 'session_scoped' | 'native_user_runtime' | 'provider_persistence_disabled'
  runtimeOwnerSessionId?: string
  workspacePath?: string
  systemPromptFingerprint?: string
  updatedAt?: string
}

export function normalizeResponseModelMeta(params: {
  backendType?: string
  apiProvider?: string
  model?: string
  modelLabel?: string
  providerLabel?: string
}) {
  return {
    backendType: params.backendType ?? null,
    model: params.model,
    modelLabel: params.modelLabel ?? params.model,
    providerLabel: params.providerLabel,
  }
}

export function buildSessionExecutionRouteMetadata(params: {
  existingMetadata?: Record<string, unknown> | null
  backendType?: string
  apiProvider?: string
  model?: string
  modelLabel?: string
  providerLabel?: string
  thinkingTier?: string
  preservePreferredThinkingTier?: boolean
}): Record<string, unknown> | null {
  const existingRoute = readSessionExecutionRoute(params.existingMetadata)
  const route = resolveSessionExecutionRoute({
    existingRoute,
    backendType: params.backendType,
    apiProvider: params.apiProvider,
    model: params.model,
    selectionId: params.model,
  })
  if (!route && !params.modelLabel && !params.providerLabel && !params.thinkingTier) {
    return null
  }

  const nextMetadata = route
    ? writeSessionExecutionRouteMetadata(params.existingMetadata, route)
    : { ...(params.existingMetadata ?? {}) }
  return {
    ...nextMetadata,
    ...(params.modelLabel ? { preferredModelLabel: params.modelLabel } : {}),
    ...(params.providerLabel ? { preferredProviderLabel: params.providerLabel } : {}),
    ...(params.modelLabel ? { lastExecutionModelLabel: params.modelLabel } : {}),
    ...(params.providerLabel ? { lastExecutionProviderLabel: params.providerLabel } : {}),
    ...(params.thinkingTier ? { lastExecutionThinkingTier: params.thinkingTier } : {}),
    ...(params.thinkingTier && !params.preservePreferredThinkingTier ? { preferredThinkingTier: params.thinkingTier } : {}),
  }
}

export function hydrateSessionExecutionRoute<T extends {
  backendType?: string
  apiProvider?: string
  model?: string
  thinkingTier?: ReasoningTier
}>(
  params: T,
  metadata: Record<string, unknown> | null | undefined,
): T {
  const existingRoute = readSessionExecutionRoute(metadata)
  const route = resolveSessionExecutionRoute({
    existingRoute,
    backendType: params.backendType,
    apiProvider: params.apiProvider,
    model: params.model,
    selectionId: params.model,
  })
  if (!route) return params
  const inheritedTier = params.thinkingTier === undefined && existingRoute?.selectionId === route.selectionId
    ? readReasoningTier(metadata?.preferredThinkingTier) : undefined
  return {
    ...params,
    ...(inheritedTier === undefined ? {} : { thinkingTier: inheritedTier }),
    backendType: route.backendType,
    model: route.model,
    ...(route.apiProvider ? { apiProvider: route.apiProvider } : {}),
  }
}

function optionalString(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function normalizeRuntimeIsolationMode(value: unknown): ChatRouteProviderSessionState['runtimeIsolationMode'] | undefined {
  return value === 'temporary'
    || value === 'session_scoped'
    || value === 'native_user_runtime'
    || value === 'provider_persistence_disabled'
    ? value
    : undefined
}

export function normalizeProviderSessionStateFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): ChatRouteProviderSessionState | null {
  const state = metadata?.[PROVIDER_RUNTIME_STATE_KEY] ?? metadata?.[PROVIDER_SESSION_STATE_KEY]
  if (!state || typeof state !== 'object') {
    return null
  }

  const candidate = state as Record<string, unknown>
  if (typeof candidate.provider !== 'string' || typeof candidate.resumeToken !== 'string') {
    return null
  }

  return {
    provider: candidate.provider,
    resumeToken: candidate.resumeToken,
    backendType: optionalString(candidate.backendType),
    model: optionalString(candidate.model),
    runtimeHomePath: optionalString(candidate.runtimeHomePath),
    runtimeIsolationMode: normalizeRuntimeIsolationMode(candidate.runtimeIsolationMode),
    runtimeOwnerSessionId: optionalString(candidate.runtimeOwnerSessionId),
    workspacePath: optionalString(candidate.workspacePath),
    systemPromptFingerprint: optionalString(candidate.systemPromptFingerprint),
    updatedAt: optionalString(candidate.updatedAt),
  }
}

export function buildProviderSessionStateMetadata(params: {
  existingMetadata?: Record<string, unknown> | null
  sessionId: string
  state: ChatRouteProviderSessionState | null
  nowIso?: string
}): Record<string, unknown> {
  const nextMetadata: Record<string, unknown> = { ...(params.existingMetadata ?? {}) }

  if (params.state) {
    const now = params.nowIso ?? new Date().toISOString()
    nextMetadata[PROVIDER_RUNTIME_STATE_KEY] = {
      ...params.state,
      runtimeOwnerSessionId: params.state.runtimeOwnerSessionId ?? params.sessionId,
      updatedAt: params.state.updatedAt ?? now,
      version: 1,
    }
    nextMetadata[PROVIDER_SESSION_STATE_KEY] = {
      provider: params.state.provider,
      backendType: params.state.backendType,
      model: params.state.model,
      resumeToken: params.state.resumeToken,
      systemPromptFingerprint: params.state.systemPromptFingerprint,
    }
  } else {
    delete nextMetadata[PROVIDER_RUNTIME_STATE_KEY]
    delete nextMetadata[PROVIDER_SESSION_STATE_KEY]
  }

  return nextMetadata
}
