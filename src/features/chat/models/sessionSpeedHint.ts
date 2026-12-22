// SPDX-License-Identifier: MPL-2.0
import { createSessionExecutionRoute, readPreferredSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { useWorkbenchStore } from '@/store'
import { readChatModelSpeedTier } from './modelSelectorPreferences'

/** Resolve both identities. A raw model name alone may match several channels. */
export function sessionSpeedHint(sessionId: string) {
  const { sessions, availableModels } = useWorkbenchStore.getState()
  const metadata = sessions.find(session => session.id === sessionId)?.metadata
  const route = createSessionExecutionRoute({ backendType: 'native_agent', apiProvider: metadata?.preferredApiProvider,
    model: metadata?.preferredModelId }) ?? readPreferredSessionExecutionRoute(metadata)
  if (!route?.apiProvider) return
  const model = availableModels.find(item => item.providerId === route.apiProvider
    && (item.id === route.selectionId || item.modelId === route.model))
  const speedTier = readChatModelSpeedTier(model)
  if (speedTier) return { apiProvider: route.apiProvider, model: route.model, speedTier }
}
