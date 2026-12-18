// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useState } from 'react'
import type { ChatAttachmentSource, ChatMediaLocation } from '@shared/chat/chatAttachmentSource'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { useWorkbenchStore } from '@/store'
import { formatMediaDuration } from '@/features/files/components/fileViewerFormatting'

type WorkspaceDeliveryIdentity = {
  source: ChatAttachmentSource
  sessionId?: string | null
  artifactId: string
  revision: string
}

/** Retained chat attachments share playback coordination, never a workspace file authority. */
export type DeliveryIdentity = WorkspaceDeliveryIdentity | {
  source: null
  sessionId: string
  artifactId: string
  revision: string
}

export function artifactFileContext(source: ChatAttachmentSource, sessionId?: string) {
  const state = useWorkbenchStore.getState()
  const session = state.sessions.find(item => item.id === sessionId)
  const normalize = (value: string) => value.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
  const workspace = [...state.workspaces, ...Object.values(state.sessionWorktrees)]
    .find(candidate => normalize(candidate.path) === normalize(source.workspacePath))
  return buildWorkspaceFileOperationContext({ session, sessionId, workspace, workspaceRoot: source.workspacePath, source: 'chat', actor: 'user' })
}

export async function matchesDelivery(id: DeliveryIdentity) {
  if (!id.source) return false
  if (!window.workbench?.getChatFileMetadata) return true
  const meta = await window.workbench.getChatFileMetadata(id.source, artifactFileContext(id.source, id.sessionId ?? undefined) ?? undefined).catch(() => null)
  return Boolean(meta && (meta.revision ?? '') === id.revision)
}

export function mediaTime(seconds: number, fine = false) {
  const value = fine ? Math.round(seconds * 1000) / 1000 : seconds
  const time = (formatMediaDuration(value) ?? '00:00').replace(/^0/u, '')
  return fine ? time + (value % 1).toFixed(3).slice(1).replace(/0{1,2}$/u, '') : time
}

export function locationLabel(media: ChatMediaLocation) {
  return mediaTime(media.startSec, true) + (media.endSec === undefined ? '' : ' – ' + mediaTime(media.endSec, true))
}

const pathKey = (source: ChatAttachmentSource) => JSON.stringify([source.workspacePath, source.relativePath].map(path => path.replace(/\\/gu, '/')))
const identityKey = (id: DeliveryIdentity) => JSON.stringify([id.source && pathKey(id.source), id.sessionId, id.artifactId, id.revision])
export type DeliveryPosition = {
  time: number; muted: boolean; playing: boolean; end?: number
  volume?: number; playbackRate?: number; loop?: boolean; region?: ChatMediaLocation['region']
}

export function captureDeliveryFrame(video: HTMLVideoElement) {
  if (video.readyState < 2 || video.seeking || !video.videoWidth || !video.videoHeight) throw new Error('frame_unavailable')
  const canvas = document.createElement('canvas')
  canvas.width = video.videoWidth
  canvas.height = video.videoHeight
  const context = canvas.getContext('2d')
  if (!context) throw new Error('frame_unavailable')
  context.drawImage(video, 0, 0)
  const png = canvas.toDataURL('image/png').split(',')[1]
  if (!png) throw new Error('frame_unavailable')
  return png
}
type Position = DeliveryPosition
const frameMarks = new WeakMap<HTMLMediaElement, Pick<Position,'time'|'region'>>()
export function watchFrameMark(el: HTMLMediaElement, render: (region?: ChatMediaLocation['region']) => void) {
  const sync = () => {
    const mark = frameMarks.get(el)
    if (mark && (!el.paused || Math.abs(mark.time - el.currentTime) > .001)) frameMarks.delete(el)
    render(frameMarks.get(el)?.region)
  }
  const events = ['hbs-frame-mark', 'play', 'seeking', 'emptied']
  for (const name of events) el.addEventListener(name, sync)
  sync()
  return () => { for (const name of events) el.removeEventListener(name, sync) }
}
type Player = { element: HTMLMediaElement; surface: 'chat' | 'lightbox' | 'side'; key: string; end?: number; resumeLoop?: boolean; restore?: Position }
const players = new Set<Player>()
let current: Player | undefined

function position(player: Player): Position {
  const el = player.element
  return player.restore ? { ...player.restore } : {
    time: el.currentTime, muted: el.muted, playing: !el.paused && !el.ended, end: player.end,
    region: frameMarks.get(el)?.region, volume: el.volume, playbackRate: el.playbackRate, loop: player.resumeLoop || el.loop,
  }
}

function pause(player: Player) {
  if (player.restore) player.restore.playing = false
  if (!player.element.paused) player.element.pause()
}

function activate(player: Player) {
  if (current && current !== player) pause(current)
  current = player
}

function restoreSettings(el: HTMLMediaElement, state: Position) {
  el.muted = state.muted
  if (state.volume !== undefined) el.volume = state.volume
  if (state.playbackRate !== undefined) el.playbackRate = state.playbackRate
  if (state.loop !== undefined) el.loop = state.loop
}

function setPlaybackEnd(player: Player, end?: number) {
  const el = player.element
  if (end === undefined && player.resumeLoop) {
    el.loop = true
    player.resumeLoop = false
  } else if (end !== undefined && el.loop) {
    // Native loop would skip the stop event if the range ends at the end of the file.
    player.resumeLoop = true
    el.loop = false
  }
  player.end = end
}

function restore(player: Player, state: Position) {
  activate(player)
  const el = player.element
  setPlaybackEnd(player)
  restoreSettings(el, state)
  setPlaybackEnd(player, state.end)
  if (el.readyState < 1) { player.restore = state; return }
  player.restore = undefined
  el.currentTime = state.time
  if (state.region) frameMarks.set(el, { time: state.time, region: state.region })
  else frameMarks.delete(el)
  el.dispatchEvent(new Event('hbs-frame-mark'))
  if (state.playing) void el.play().catch(() => {})
  else pause(player)
}

/** Only live surfaces participate. Mounting history or re-entering the viewport never starts playback. */
export function useDeliveryPlayback(element: HTMLMediaElement | null, id: DeliveryIdentity | undefined, surface: Player['surface'], initial?: DeliveryPosition) {
  const key = id && identityKey(id)
  useLayoutEffect(() => {
    if (!element || !key) return
    const player: Player = { element, surface, key }
    players.add(player)
    let frame = 0
    const checkEnd = () => {
      if (player.end !== undefined && element.currentTime >= player.end) {
        const end = player.end
        pause(player)
        setPlaybackEnd(player)
        element.currentTime = end
      }
    }
    const tick = () => {
      checkEnd()
      if (player.end !== undefined && !element.paused) frame = requestAnimationFrame(tick)
    }
    const onPlay = () => {
      if (element.paused) return
      activate(player)
      cancelAnimationFrame(frame)
      if (player.end !== undefined) tick()
    }
    const onReady = () => { if (player.restore) restore(player, player.restore) }
    element.addEventListener('loadedmetadata', onReady)
    element.addEventListener('play', onPlay)
    element.addEventListener('timeupdate', checkEnd)
    if (surface === 'lightbox') {
      const from = current?.key === key ? current : [...players].find(other => other !== player && other.key === key)
      if (from) restore(player, position(from))
    } else if (surface === 'side' && initial) {
      restore(player, initial)
    } else if (surface === 'side' && sideRequest && identityKey(sideRequest.id) === key) {
      const state = sideRequest.state
      sideRequest = undefined
      restore(player, state)
    }
    return () => {
      players.delete(player)
      const state = position(player)
      frameMarks.delete(element)
      pause(player)
      cancelAnimationFrame(frame)
      element.removeEventListener('loadedmetadata', onReady)
      element.removeEventListener('play', onPlay)
      element.removeEventListener('timeupdate', checkEnd)
      if (current !== player) return
      current = undefined
      const back = [...players].reverse().find(other => other.key === key)
      if (back && surface !== 'chat') restore(back, { ...state, playing: surface === 'lightbox' && state.playing && !sideRequest })
    }
  }, [element, key, surface, initial])
}

export function playDelivery(element: HTMLMediaElement, clip?: { startSec: number; endSec: number }) {
  const player = [...players].find(candidate => candidate.element === element)
  if (player) {
    if (!clip && current && current.key === player.key && current !== player) {
      const state = position(current)
      element.currentTime = state.time
      restoreSettings(element, state)
    }
    activate(player)
    setPlaybackEnd(player, clip?.endSec)
  }
  if (clip) {
    element.currentTime = clip.startSec
  }
  return element.play()
}

export function seekDelivery(element: HTMLMediaElement, time: number) {
  const player = [...players].find(candidate => candidate.element === element)
  if (player) { activate(player); setPlaybackEnd(player) }
  if (element.currentTime !== time) element.currentTime = time
}

// A single explicit navigation, consumed once by Files after it has resolved the same version.
type SideRequest = { id: WorkspaceDeliveryIdentity; state: Position; owner: string | null }
let sideRequest: SideRequest | undefined
const listeners = new Set<() => void>()

export function takeDeliveryPosition(id: DeliveryIdentity, location?: ChatMediaLocation) {
  const key = identityKey(id)
  const from = current?.key === key ? current : [...players].find(player => player.key === key)
  const state = from ? position(from) : { time: 0, playing: false, muted: false }
  if (from) pause(from)
  if (location) Object.assign(state, { time: location.startSec, region: location.region, end: location.endSec, playing: location.endSec !== undefined })
  return state
}

export function openDeliverySide(id: WorkspaceDeliveryIdentity, open: () => void, location?: ChatMediaLocation) {
  const state = takeDeliveryPosition(id, location)
  sideRequest = { id, state, owner: useWorkbenchStore.getState().currentSessionId }
  open()
  const request = sideRequest
  const selection = useWorkbenchStore.getState().filesWorksurface
  const unsubscribe = useWorkbenchStore.subscribe(state => {
    if (sideRequest === request && (state.currentSessionId !== request.owner || state.filesWorksurface !== selection
      || !state.workbenchPanel.open || state.workbenchPanel.activeSurface !== 'files')) sideRequest = undefined
    if (sideRequest !== request) unsubscribe()
  })
  for (const notify of listeners) notify()
}

export function useDeliverySide(element: HTMLMediaElement | null, workspacePath: string, relativePath: string, visible = true) {
  const [binding, setBinding] = useState<{ element: HTMLMediaElement; id: WorkspaceDeliveryIdentity; owner: string | null }>()
  const owner = useWorkbenchStore(state => state.currentSessionId)
  useEffect(() => {
    if (!element || !visible) return
    let live = true
    const receive = async () => {
      const request = sideRequest
      if (!request || pathKey(request.id.source) !== pathKey({ workspacePath, relativePath })) return
      if (owner !== request.owner) { sideRequest = undefined; return }
      const valid = await matchesDelivery(request.id)
      if (!live || sideRequest !== request) return
      if (!valid) { sideRequest = undefined; return }
      const existing = [...players].find(player => player.element === element && player.key === identityKey(request.id))
      if (existing) { sideRequest = undefined; restore(existing, request.state) }
      else setBinding({ element, id: request.id, owner })
    }
    listeners.add(receive)
    void receive()
    return () => { live = false; listeners.delete(receive) }
  }, [element, owner, relativePath, visible, workspacePath])
  const id = visible && binding && binding.element === element && binding.owner === owner
    && pathKey(binding.id.source) === pathKey({ workspacePath, relativePath }) ? binding.id : undefined
  useDeliveryPlayback(element, id, 'side')
  return id
}

export async function replayDelivery(source: ChatAttachmentSource, location: ChatMediaLocation, sessionId?: string | null) {
  const id = { source, sessionId, artifactId: location.artifactId, revision: location.revision }
  const owner = useWorkbenchStore.getState().currentSessionId
  if (!window.workbench?.getChatFileMetadata || !await matchesDelivery(id)) return false
  if (owner !== useWorkbenchStore.getState().currentSessionId) return false
  const player = [...players].find(candidate => candidate.key === identityKey(id) && candidate.surface === 'chat')
  if (!player) {
    openDeliverySide(id, () => useWorkbenchStore.getState().openWorkbenchSurface('files', {
      workspacePath: id.source.workspacePath, path: id.source.relativePath,
    }), location)
    return true
  }
  pause(player)
  player.element.scrollIntoView({ block: 'nearest' })
  restore(player, { time: location.startSec, region: location.region, muted: player.element.muted, end: location.endSec, playing: location.endSec !== undefined })
  return true
}
