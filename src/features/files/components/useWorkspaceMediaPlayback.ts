// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react'
import type { useI18n } from '@/i18n/I18nProvider'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { resolveInlinePreviewSource } from './fileViewerFormatting'

type Translate = ReturnType<typeof useI18n>['t']
type PlaybackPosition = { time: number; playing: boolean }
type PlaybackOwner = {
  element: HTMLMediaElement | null
  active: boolean
  renewing: boolean
  attemptedRecovery: boolean
  version: Pick<WorkspaceFileResource, 'byteLength' | 'lastModifiedAt'>
  position: PlaybackPosition
  restore?: PlaybackPosition
  recoveryStartTime: number
}
type PlaybackState = {
  owner: PlaybackOwner
  source: string | null
  reload: number
  status: 'loading' | 'ready' | 'error'
  errorCode: number | null
  accessError?: string
}

export function describeMediaPlaybackError(t: Translate, code: number | null): string {
  switch (code) {
    case 1: return t('codeViewer.preview.media.error.aborted')
    case 2: return t('codeViewer.preview.media.error.network')
    case 3: return t('codeViewer.preview.media.error.decode')
    case 4: return t('codeViewer.preview.media.error.unsupported')
    default: return t('codeViewer.preview.media.error.generic')
  }
}

export function useWorkspaceMediaPlayback({ file, workspacePath, operationContext, onRetry }: {
  file: WorkspaceFileResource
  workspacePath?: string | null
  operationContext?: WorkspaceFileOperationContext | null
  onRetry?: (() => void | Promise<void>) | null
}) {
  const baseSource = resolveInlinePreviewSource(file)
  const authorityScope = JSON.stringify(operationContext ?? null)
  const owner = useMemo<PlaybackOwner>(() => ({
    element: null, active: true, renewing: false, attemptedRecovery: false,
    version: { byteLength: file.byteLength, lastModifiedAt: file.lastModifiedAt },
    position: { time: 0, playing: false }, recoveryStartTime: 0,
  }), [baseSource, workspacePath, file.path, file.lastModifiedAt, file.byteLength, authorityScope])
  const currentOwner = useRef(owner)
  currentOwner.current = owner
  useEffect(() => {
    owner.active = true
    return () => { owner.active = false }
  }, [owner])
  const initial: PlaybackState = { owner, source: baseSource, reload: 0, status: baseSource ? 'loading' : 'error', errorCode: null }
  const [playback, setPlayback] = useState(initial)
  const current = playback.owner === owner ? playback : initial
  const isCurrent = () => owner.active && currentOwner.current === owner
  const update = (patch: Partial<PlaybackState>) => {
    if (isCurrent()) setPlayback(previous => ({ ...(previous.owner === owner ? previous : initial), ...patch }))
  }
  const setElement = useCallback((media: HTMLMediaElement | null) => { owner.element = media }, [owner])
  const isCurrentEvent = (event: SyntheticEvent<HTMLMediaElement>) => isCurrent() && event.currentTarget === owner.element
  const capturePosition = (): PlaybackPosition => {
    const media = owner.element
    if (!media) return owner.restore ?? owner.position
    // An invalid source can reset the element before emitting its error.
    const time = Number.isFinite(media.currentTime) && (media.currentTime > 0 || media.readyState > 0)
      ? media.currentTime : owner.position.time
    return { time, playing: !media.ended && (!media.paused || owner.position.playing) }
  }
  const canRenew = Boolean(typeof window !== 'undefined' && current.source && parseWorkbenchMediaUrl(current.source) && workspacePath && file.path && window.workbench?.readWorkspaceFile)
  const renew = async () => {
    if (owner.renewing || !workspacePath) return
    owner.renewing = true
    owner.attemptedRecovery = true
    owner.restore = capturePosition()
    update({ status: 'loading', errorCode: null, accessError: undefined })
    try {
      const next = await window.workbench.readWorkspaceFile(workspacePath, file.path, operationContext)
      if (!isCurrent()) return
      const source = resolveInlinePreviewSource(next)
      if (!source || !parseWorkbenchMediaUrl(source) || source === current.source) {
        update({ status: 'error', errorCode: 2 })
        return
      }
      if (next.byteLength !== owner.version.byteLength || next.lastModifiedAt !== owner.version.lastModifiedAt) {
        owner.restore = undefined
        owner.position = { time: 0, playing: false }
        owner.version = { byteLength: next.byteLength, lastModifiedAt: next.lastModifiedAt }
      }
      owner.recoveryStartTime = owner.restore?.time ?? 0
      owner.element = null
      update({ source, reload: current.reload + 1, status: 'loading' })
    } catch (error) {
      update({ status: 'error', errorCode: 2, accessError: error instanceof Error ? error.message : String(error) })
    } finally {
      owner.renewing = false
    }
  }
  const markReady = (event: SyntheticEvent<HTMLMediaElement>) => {
    if (isCurrentEvent(event) && !owner.renewing) update({ status: 'ready', errorCode: null, accessError: undefined })
  }
  const onLoadedMetadata = (event: SyntheticEvent<HTMLMediaElement>) => {
    if (!isCurrentEvent(event) || owner.renewing) return
    const media = event.currentTarget
    const resume = owner.restore
    owner.restore = undefined
    if (resume) {
      const time = Number.isFinite(media.duration) ? Math.min(resume.time, media.duration) : resume.time
      try { media.currentTime = time } catch { /* The native player may not support seeking. */ }
      owner.recoveryStartTime = media.currentTime
      owner.position = { time: media.currentTime, playing: false }
      if (resume.playing) void media.play().catch(() => {})
    }
    markReady(event)
  }
  const onError = (event: SyntheticEvent<HTMLMediaElement>) => {
    if (!isCurrentEvent(event) || owner.renewing) return
    const errorCode = event.currentTarget.error?.code ?? null
    // Chromium can report an expired URL as either network or unsupported
    // source. A genuine decode error doesn't need a different capability.
    if (canRenew && !owner.attemptedRecovery && (errorCode === 2 || errorCode === 4 || errorCode === null)) {
      void renew()
      return
    }
    owner.restore = capturePosition()
    update({ status: 'error', errorCode })
  }
  return {
    source: current.source,
    status: current.status,
    errorCode: current.errorCode,
    accessError: current.accessError,
    key: `${current.source ?? 'missing'}::${current.reload}`,
    isRenewing: owner.renewing,
    retry: () => {
      if (owner.renewing) return
      if (canRenew) { void renew(); return }
      if (onRetry) {
        void Promise.resolve().then(onRetry).catch(error => update({ status: 'error', errorCode: 2, accessError: error instanceof Error ? error.message : String(error) }))
        return
      }
      owner.restore = capturePosition()
      update({ reload: current.reload + 1, status: 'loading', errorCode: null, accessError: undefined })
    },
    events: {
      ref: setElement,
      onLoadStart: (event: SyntheticEvent<HTMLMediaElement>) => {
        if (isCurrentEvent(event) && !owner.renewing) update({ status: 'loading', errorCode: null, accessError: undefined })
      },
      onLoadedMetadata,
      onLoadedData: markReady,
      onCanPlay: markReady,
      onPlaying: markReady,
      onPlay: (event: SyntheticEvent<HTMLMediaElement>) => {
        if (isCurrentEvent(event)) owner.position.playing = true
      },
      onPause: (event: SyntheticEvent<HTMLMediaElement>) => {
        if (isCurrentEvent(event) && !event.currentTarget.error) owner.position.playing = false
      },
      onEnded: (event: SyntheticEvent<HTMLMediaElement>) => {
        if (isCurrentEvent(event)) owner.position.playing = false
      },
      onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) => {
        if (!isCurrentEvent(event) || owner.renewing) return
        const media = event.currentTarget
        if (!Number.isFinite(media.currentTime)) return
        owner.position.time = media.currentTime
        // A renewed source that fails again before advancing doesn't get
        // another automatic request. Progress permits a later expiry recovery.
        if (!media.paused && !media.seeking && media.currentTime > owner.recoveryStartTime) owner.attemptedRecovery = false
      },
      onError,
    },
  }
}
