// SPDX-License-Identifier: MPL-2.0
import type { GenUiWorkbenchSurface, WorkbenchPanelPlacement } from '@/app/workbenchStoreTypes'
import type { ChatDeliveredUiArtifact } from '@shared/chat/chatUiArtifactDelivery'
import { useWorkbenchStore } from '@/store'

export function genUiInstanceKey(
  sessionId: string | null | undefined,
  artifactId: string,
  revision: number,
): string {
  return `${sessionId ?? 'draft'}::${artifactId}@${revision}`
}

export function genUiSurfaceKey(instanceKey: string): GenUiWorkbenchSurface {
  return `gen-ui:${instanceKey}`
}

export function isGenUiWorkbenchSurface(surface: string | null | undefined): surface is GenUiWorkbenchSurface {
  return surface?.startsWith('gen-ui:') === true
}

export function openGenUiWorkbenchView(
  artifact: ChatDeliveredUiArtifact,
  sessionId: string | null,
  messageId?: string,
  placement: WorkbenchPanelPlacement = 'docked',
): GenUiWorkbenchSurface {
  const instanceKey = genUiInstanceKey(sessionId, artifact.artifactId, artifact.revision)
  const surface = genUiSurfaceKey(instanceKey)
  useWorkbenchStore.getState().openWorkbenchSurface(surface, {
    placement,
    genUiView: {
      instanceKey,
      sessionId,
      ...(messageId ? { messageId } : {}),
      artifact,
    },
  })
  return surface
}

export function closeGenUiWorkbenchView(instanceKey: string): void {
  const surface = genUiSurfaceKey(instanceKey)
  useWorkbenchStore.getState().closeWorkbenchSurface(surface)
}
