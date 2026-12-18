// SPDX-License-Identifier: MPL-2.0
import { isSameExecutionRoute, type ExecutionRoute } from '@shared/providers/executionRoute'

import type { ChatChunk, RoutedChatParams } from './types'

export type ProviderManagerBoundaryErrorKind =
  | 'provider_unavailable'
  | 'external_agent_workspace_binding_required'
  | 'provider_execution_route_mismatch'
  | 'provider_execution_route_config_mismatch'
  | 'legacy_direct_model_dispatch_forbidden'
  | 'provider_dispatch_snapshot_rejected'

function frozenBoundaryError(chunk: ChatChunk): ChatChunk {
  return Object.freeze(chunk)
}

const BOUNDARY_ERRORS = Object.freeze({
  provider_unavailable: frozenBoundaryError({
    type: 'error',
    content: '没有可用的 AI Provider',
  }),
  external_agent_workspace_binding_required: frozenBoundaryError({
    type: 'error',
    code: 'external_agent_workspace_binding_required',
    content: 'External agent execution requires a current exact Main-issued workspace binding.',
  }),
  provider_execution_route_mismatch: frozenBoundaryError({
    type: 'error',
    code: 'provider_execution_route_mismatch',
    content: '主进程执行路由与已配置 Provider 不一致；请求已在 Provider 调用前终止。',
  }),
  provider_execution_route_config_mismatch: frozenBoundaryError({
    type: 'error',
    code: 'provider_execution_route_config_mismatch',
    content: '外部 Agent 配置与主进程执行路由不一致；请求已在 Provider 调用前终止。',
  }),
  legacy_direct_model_dispatch_forbidden: frozenBoundaryError({
    type: 'error',
    code: 'legacy_direct_model_dispatch_forbidden',
    content: 'Ordinary direct-model turns must dispatch through Harness Core; legacy Provider dispatch was rejected before Provider invocation.',
  }),
  provider_dispatch_snapshot_rejected: frozenBoundaryError({
    type: 'error',
    code: 'provider_dispatch_snapshot_rejected',
    content: 'Provider 调度快照校验失败；本次请求已在调用 Provider 前终止，且没有执行任何工具或能力。',
  }),
} satisfies Record<ProviderManagerBoundaryErrorKind, ChatChunk>)

export function providerManagerBoundaryError(
  kind: ProviderManagerBoundaryErrorKind,
): ChatChunk {
  return BOUNDARY_ERRORS[kind]
}

export async function* createProviderManagerBoundaryErrorStream(
  kind: ProviderManagerBoundaryErrorKind,
): AsyncGenerator<ChatChunk> {
  yield providerManagerBoundaryError(kind)
}

export function routedChatBoundaryError(
  params: Readonly<RoutedChatParams>,
  configuredRoute?: ExecutionRoute | null,
): ProviderManagerBoundaryErrorKind | undefined {
  if (params.hostExecutionRoute.kind === 'direct_model' && params.externalAgentConfig) {
    return 'provider_execution_route_config_mismatch'
  }
  if (
    params.hostExecutionRoute.kind === 'external_agent'
    && params.externalAgentConfig
    && params.externalAgentConfig.runtimeId !== params.hostExecutionRoute.runtimeId
  ) {
    return 'provider_execution_route_config_mismatch'
  }
  if (
    params.hostExecutionRoute.kind === 'external_agent'
    && params.externalAgentConfig?.model
    && params.hostExecutionRoute.modelId
    && params.externalAgentConfig.model !== params.hostExecutionRoute.modelId
  ) {
    return 'provider_execution_route_config_mismatch'
  }
  if (!configuredRoute || !isSameExecutionRoute(params.hostExecutionRoute, configuredRoute)) {
    return 'provider_execution_route_mismatch'
  }
  return undefined
}
