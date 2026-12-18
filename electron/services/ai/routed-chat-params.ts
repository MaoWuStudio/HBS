// SPDX-License-Identifier: MPL-2.0
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import type { ChatParams, RoutedChatParams } from './types'

/**
 * Converts the shared provider payload into the discriminated Main dispatch
 * shape. A Direct Model route physically drops external-runtime settings.
 */
export function bindChatParamsToExecutionRoute(
  params: ChatParams,
  route: ExecutionRoute,
): RoutedChatParams {
  if (route.kind === 'direct_model') {
    const { externalAgentConfig: _externalAgentConfig, ...directParams } = params
    return {
      ...directParams,
      hostExecutionRoute: route,
    }
  }
  return {
    ...params,
    hostExecutionRoute: route,
  }
}
