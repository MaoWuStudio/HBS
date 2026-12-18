// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { readStoredMediaLocation, type ChatMediaLocation } from '@shared/chat/chatAttachmentSource'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import {
  getActiveStudioSurface, getStudioProjectState, openStudioSurface,
  resolveForegroundStudioSessionId, subscribeStudioProjectState,
} from '@/features/extensions/studioProjectSessionState'
import { useWorkbenchStore } from '@/store'
import { takeDeliveryPosition, type DeliveryPosition } from './deliveryPlayback'

/** A stored locator is only navigation. The host reopens the original in its session on each use. */
export function storedDeliveryHandle(sessionId: string, messageId: string, attachmentIndex: number, name: string, kind: 'video' | 'audio', revision: string) {
  const storedSource = { sessionId, messageId, attachmentIndex }
  const artifactId = 'attachment:' + attachmentIndex
  const identity = { sessionId, artifactId: JSON.stringify([messageId, artifactId]), source: null, revision }
  const key = JSON.stringify([sessionId, identity.artifactId, revision, kind])
  const load = async () => {
    const preview = await window.workbench.readChatStoredAttachmentPreview(storedSource)
    if (preview.kind !== kind || preview.revision !== revision || !parseWorkbenchMediaUrl(preview.url)) return null
    return { url: preview.url, identity }
  }
  return { kind, key, identity, artifactId, load, storedSource, name }
}

type SideSelection = {
  navigation: number
  delivery: ReturnType<typeof storedDeliveryHandle>
  position: DeliveryPosition
  scope: 'main' | 'side'
  readOnly: boolean
  owner: string
  project?: string
  selection: ReturnType<typeof useWorkbenchStore.getState>['filesWorksurface']
}
let current: SideSelection | null = null
let navigation = 0
let stopWatching: (() => void) | undefined
const listeners = new Set<() => void>()
const snapshot = () => current
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function publish(next: SideSelection | null) {
  stopWatching?.()
  stopWatching = undefined
  current = next
  if (next) {
    // Invalidate synchronously even if React batches a switch away and back, or the dock has unmounted.
    const reconcile = () => {
      if (current !== next) return
      const state = useWorkbenchStore.getState()
      if (next.owner !== activeOwner(next.scope) || next.selection !== state.filesWorksurface) publish(null)
    }
    const stopWorkbench = useWorkbenchStore.subscribe(reconcile)
    const stopStudio = subscribeStudioProjectState(reconcile)
    stopWatching = () => { stopWorkbench(); stopStudio() }
  }
  for (const listener of listeners) listener()
}

function activeOwner(scope: SideSelection['scope']) {
  const state = useWorkbenchStore.getState(), studio = getStudioProjectState()
  const project = studio.foregroundRouteActive && studio.activeProject
  if (project) {
    const id = project.collectionId
    if (!studio.dockOpen || getActiveStudioSurface(id, studio) !== 'files') return null
    return JSON.stringify([project.extensionId, project.slotId, id, resolveForegroundStudioSessionId(state.sessions, studio),
      studio.selectedSessionByProject[id], studio.draftModeByProject[id], studio.requestedFileByProject[id]?.token, studio.selectedFileRootByProject[id]])
  }
  const panel = state.workbenchPanel
  if (!panel.open || (panel.placement === 'expanded' ? panel.expandedSurface : panel.activeSurface) !== 'files') return null
  return JSON.stringify([state.currentSessionId, scope === 'side' ? panel.sessionId : null])
}

export function openStoredDeliverySide(delivery: SideSelection['delivery'], scope: SideSelection['scope'], readOnly: boolean, location?: ChatMediaLocation) {
  const studio = getStudioProjectState()
  const project = studio.foregroundRouteActive ? studio.activeProject?.collectionId : undefined
  const position = takeDeliveryPosition(delivery.identity, location)
  const state = useWorkbenchStore.getState()
  if (project) openStudioSurface(project, 'files')
  else state.openWorkbenchSurface('files', state.workbenchPanel.placement === 'expanded' ? { placement: 'expanded' } : undefined)
  const owner = activeOwner(scope)
  if (owner) publish({ navigation: ++navigation, delivery, position, scope, readOnly, project, owner, selection: useWorkbenchStore.getState().filesWorksurface })
}

export function openStoredMediaLocation(sessionId: string, messageId: string, name: string, value: ChatMediaLocation, scope: SideSelection['scope'], readOnly = false) {
  const location = readStoredMediaLocation(value)
  if (!sessionId || !messageId || !location) return
  const index = Number(location.artifactId.slice('attachment:'.length))
  openStoredDeliverySide(storedDeliveryHandle(sessionId, messageId, index, name, location.kind, location.revision), scope, readOnly, location)
}

/** The preview is local to an open Files tab. Do not replace an editor selection or persist a temporary URL. */
export function useStoredDeliverySide(visible: boolean, project?: string) {
  const request = useSyncExternalStore(subscribe, snapshot)
  const active = request && request.project === project ? request : null
  const mount = useRef(0)
  const close = () => { if (active && active === current) publish(null) }
  useLayoutEffect(() => {
    if (!active || active !== current) return
    if (!visible) { publish(null); return }
    const generation = ++mount.current
    return () => queueMicrotask(() => {
      if (generation === mount.current && current === active) publish(null)
    })
  }, [active, visible])
  return visible && active ? { ...active, close } : null
}
