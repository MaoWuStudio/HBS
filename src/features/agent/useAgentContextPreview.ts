// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState } from 'react'
import type { AgentContextPreview } from '@shared/agents/agentContextPreview'
import { createSessionExecutionRoute, readPreferredSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import type { WorkbenchState } from '@/app/workbenchStoreTypes'
import { getSessionParentSessionId, isUserFacingSession } from '@/features/sessions/sessionVisibility'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import { selectSessionById } from '@/store/sessionIndexSelectors'
import type { PrototypeAgentResources } from './prototypeAgentResources'
import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'

const previews = createConfigurationReadCache<AgentContextPreview>((host, invalidate) => {
  host.onSettingsChanged?.(invalidate)
  host.onMcpRuntimeUpdate?.(invalidate)
  host.onServiceConnectionsChanged?.(invalidate)
  host.onExtensionsChanged?.(invalidate)
  host.onSkillPresentationChanged?.(invalidate)
})

export interface AgentContextPreviewSceneSelection {
  readonly followMainChat?: boolean
  readonly extensionId?: string
  readonly slotId?: string
  readonly sessionProfileId?: string
}

function mainChat(state: WorkbenchState) {
  let session = selectSessionById(state, state.currentSessionId)
  const visited = new Set<string>()
  while (session && !visited.has(session.id)) {
    const parent = getSessionParentSessionId(session)
    if (!parent) return isUserFacingSession(session) ? session : undefined
    visited.add(session.id)
    session = selectSessionById(state, parent)
  }
  return undefined
}

function useMainChatModelId(follow: boolean) {
  const root = useWorkbenchStore(state => follow ? mainChat(state) : undefined)
  const selection = useWorkbenchStore(state => root && root.id === state.currentSessionId ? state.selectedModel : undefined)
  const models = useWorkbenchStore(state => root ? (state.modelCatalog.length ? state.modelCatalog : state.availableModels) : undefined)
  const backend = useWorkbenchStore(state => root && root.id === state.currentSessionId ? state.selectedBackendType : undefined)
  return useMemo(() => {
    if (!follow) return undefined
    if (!root || !models) return null
    const saved = readPreferredSessionExecutionRoute(root.metadata)
    const id = selection || saved?.selectionId || root.model
    if (!id) return null
    const option = resolveSelectedModelOption(models, id, backend ?? root.backendType)
    const route = option ? createSessionExecutionRoute({
      model: option.modelId, backendType: option.backendType, apiProvider: option.providerId,
    }) : createSessionExecutionRoute({ selectionId: id })
    return route?.selectionId ?? (saved && (saved.model === id || saved.selectionId === id) ? saved.selectionId : null)
  }, [follow, root, selection, models, backend])
}

/** Configuration previews never borrow a session's retained request or permissions. */
export function useAgentContextPreview(
  owner: PrototypeAgentResources,
  enabled: boolean,
  revision: number,
  scene?: AgentContextPreviewSceneSelection | null,
) {
  const [retry, setRetry] = useState(0)
  const profileId = owner.profile?.id ?? null
  const extensionId = scene?.extensionId
  const mainModelId = useMainChatModelId(enabled && scene?.followMainChat === true && !extensionId)
  const slotId = scene?.slotId
  const sessionProfileId = scene?.sessionProfileId
  const key = useMemo(
    () => ({
      profileId,
      mainModelId,
      workspacePath: owner.workspacePath,
      extensionId,
      slotId,
      sessionProfileId,
      revision,
      retry,
    }),
    [profileId, mainModelId, owner.workspacePath, extensionId, slotId, sessionProfileId, revision, retry],
  )
  const [result, setResult] = useState<{ key: typeof key; preview?: AgentContextPreview; error?: string } | null>(null)
  const scope = JSON.stringify([profileId, owner.workspacePath, extensionId, slotId, sessionProfileId, { mainModelId }])
  useEffect(() => {
    if (!enabled) return
    return previews.subscribeChanges(() => setRetry(value => value + 1))
  }, [enabled])
  useEffect(() => {
    const profileId = key.profileId
    if (!enabled || !profileId) return
    let active = true
    void previews.read(scope, () => window.workbench.getAgentContextPreview({
      profileId,
      ...(key.mainModelId !== undefined && { mainModelId: key.mainModelId }),
      workspacePath: key.workspacePath,
      ...(key.extensionId ? { extensionId: key.extensionId } : {}),
      ...(key.slotId ? { slotId: key.slotId } : {}),
      ...(key.sessionProfileId ? { sessionProfileId: key.sessionProfileId } : {}),
    }))
      .then(preview => { if (active) setResult({ key, preview }) })
      .catch(failure => { if (active) setResult({ key, error: failure instanceof Error ? failure.message : String(failure) }) })
    return () => { active = false }
  }, [enabled, key, scope])
  const current = enabled && result?.key === key ? result : null
  const warm = enabled && profileId && typeof window !== 'undefined' ? previews.peek(scope) : undefined
  return { preview: current?.preview ?? warm ?? null, error: current?.error, loading: enabled && Boolean(key.profileId) && !current && !warm,
    refresh: () => { previews.invalidate(scope); setRetry(value => value + 1) } }
}
