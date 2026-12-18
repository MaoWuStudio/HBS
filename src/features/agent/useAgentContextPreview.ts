// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState } from 'react'
import type { AgentContextPreview } from '@shared/agents/agentContextPreview'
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
  readonly extensionId?: string
  readonly slotId?: string
  readonly sessionProfileId?: string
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
  const slotId = scene?.slotId
  const sessionProfileId = scene?.sessionProfileId
  const key = useMemo(
    () => ({
      profileId,
      workspacePath: owner.workspacePath,
      extensionId,
      slotId,
      sessionProfileId,
      revision,
      retry,
    }),
    [profileId, owner.workspacePath, extensionId, slotId, sessionProfileId, revision, retry],
  )
  const [result, setResult] = useState<{ key: typeof key; preview?: AgentContextPreview; error?: string } | null>(null)
  const scope = JSON.stringify([profileId, owner.workspacePath, extensionId, slotId, sessionProfileId])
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
