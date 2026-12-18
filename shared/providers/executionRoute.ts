// SPDX-License-Identifier: MPL-2.0
export type DirectModelBackendType = 'native_agent'
export type ExternalAgentBackendType = 'claude_code' | 'codex' | 'grok_build'
export type ExecutionBackendType = DirectModelBackendType | ExternalAgentBackendType

export type ExternalAgentTransport = 'claude_cli' | 'codex_app_server' | 'acp'

export interface DirectModelExecutionRoute {
  readonly kind: 'direct_model'
  readonly backendType: DirectModelBackendType
  readonly providerId: string
  readonly modelId?: string
  readonly authOwner: 'host'
}

export interface ExternalAgentExecutionRoute {
  readonly kind: 'external_agent'
  readonly backendType: ExternalAgentBackendType
  readonly runtimeId: ExternalAgentBackendType
  readonly transport: ExternalAgentTransport
  readonly modelId?: string
  readonly authOwner: 'runtime'
}

/**
 * Backend-owned compatibility/delegation route. External Agents are not valid
 * Renderer chat:send model transports and must enter through a separate Host API.
 */
export type ExecutionRoute = DirectModelExecutionRoute | ExternalAgentExecutionRoute

/**
 * HBS-HC-001 migration classification. External Agent products keep their
 * provider-native Harness as an explicit compatibility route; they must never
 * become a fallback owner for an HBS-native direct-model turn.
 */
export type HarnessCoreMigrationScope = 'core_required' | 'legacy_compatibility'

export function resolveHarnessCoreMigrationScope(
  route: ExecutionRoute,
): HarnessCoreMigrationScope {
  if (route.kind === 'external_agent') return 'legacy_compatibility'
  return 'core_required'
}

const EXTERNAL_AGENT_TRANSPORTS: Readonly<Record<ExternalAgentBackendType, ExternalAgentTransport>> = {
  claude_code: 'claude_cli',
  codex: 'codex_app_server',
  grok_build: 'acp',
}

export function isExternalAgentBackend(value: unknown): value is ExternalAgentBackendType {
  return value === 'claude_code' || value === 'codex' || value === 'grok_build'
}

export function isExecutionBackend(value: unknown): value is ExecutionBackendType {
  return value === 'native_agent' || isExternalAgentBackend(value)
}

export function resolveExecutionRoute(input: Readonly<{
  backendType?: string | null
  apiProvider?: string | null
  model?: string | null
}>): ExecutionRoute | null {
  const modelId = input.model?.trim() || undefined
  if (isExternalAgentBackend(input.backendType)) {
    return Object.freeze({
      kind: 'external_agent',
      backendType: input.backendType,
      runtimeId: input.backendType,
      transport: EXTERNAL_AGENT_TRANSPORTS[input.backendType],
      ...(modelId ? { modelId } : {}),
      authOwner: 'runtime',
    })
  }

  if (input.backendType !== 'native_agent') return null
  const providerId = input.apiProvider?.trim().toLowerCase()
  if (!providerId) return null
  return Object.freeze({
    kind: 'direct_model',
    backendType: 'native_agent',
    providerId,
    ...(modelId ? { modelId } : {}),
    authOwner: 'host',
  })
}

export function isSameExecutionRoute(left: ExecutionRoute, right: ExecutionRoute): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'direct_model' && right.kind === 'direct_model') {
    return left.providerId === right.providerId && left.modelId === right.modelId
  }
  if (left.kind === 'external_agent' && right.kind === 'external_agent') {
    return left.runtimeId === right.runtimeId
      && left.transport === right.transport
      && left.modelId === right.modelId
  }
  return false
}
