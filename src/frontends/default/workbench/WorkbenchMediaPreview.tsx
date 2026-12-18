// SPDX-License-Identifier: MPL-2.0
import { VideoFrameMark } from '@/features/chat/attachments/FrameReview'
import { useDeliverySide } from '@/features/chat/attachments/deliveryPlayback'
import { MediaEditDialog } from '../content/MediaEditDialog'
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
  type SyntheticEvent,
} from 'react'
import { decideMediaCompatibility } from '@shared/workspace/mediaCompatibility'
import { buildCompatibleMediaTranscodePlan } from '@shared/workspace/mediaTranscode'
import type {
  WorkspaceFileNode,
  WorkspaceFileOperationContext,
  WorkspaceFileResource,
  WorkspaceMediaDiagnostics,
} from '@shared/workspace/workspaceFiles'
import type { DocumentPreviewAction, DocumentPreviewHandle } from '@/features/files/components/DocumentPreviewControls'
import {
  formatBitrate,
  formatBytes,
  formatMediaDuration,
  formatSampleRate,
  resolveInlinePreviewSource,
} from '@/features/files/components/fileViewerFormatting'
import {
  MinimalMediaPlayerBar,
  type MinimalMediaMenuAction,
} from '@/features/files/components/MinimalMediaPlayerBar'
import { describeMediaPlaybackError, useWorkspaceMediaPlayback } from '@/features/files/components/useWorkspaceMediaPlayback'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { useWorkbenchFileActions } from './WorkbenchFileActions'
import { SiblingMediaPopover, useWorkspaceMediaSiblings } from './useWorkspaceMediaSiblings'
import './WorkbenchMediaPreview.css'

const PdfDocumentPreview = lazy(() =>
  import('@/features/files/components/PdfDocumentPreview').then((module) => ({
    default: module.PdfDocumentPreview,
  })),
)

const WorkbenchMediaLightbox = lazy(() =>
  import('@/features/chat/attachments/WorkbenchMediaLightbox').then((module) => ({
    default: module.WorkbenchMediaLightbox,
  })),
)

interface RuntimeMediaMeta {
  source: string | null
  durationSeconds: number | null
  width: number | null
  height: number | null
}

const NAV_IDLE_MS = 2200

/** Native content occupies the converted file body; preview URLs remain Main-issued. */
export function WorkbenchMediaPreview({
  file,
  workspacePath,
  operationContext,
  toolbarHost,
  previewRef,
  treeNodes,
  onSelectSibling,
  visible,
  onRefresh,
}: {
  file: WorkspaceFileResource
  workspacePath: string
  operationContext?: WorkspaceFileOperationContext | null
  toolbarHost?: HTMLElement | null
  previewRef?: Ref<DocumentPreviewHandle>
  treeNodes?: readonly WorkspaceFileNode[]
  onSelectSibling?: (path: string) => void
  visible?: boolean
  onRefresh?: () => void | Promise<void>
}) {
  const { t, runtimeLocale, locale } = useI18n()
  const uiText = usePrototypeText()
  const actions = useWorkbenchFileActions()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const openFileInWorksurface = useWorkbenchStore((state) => state.openFileInWorksurface)

  const playback = useWorkspaceMediaPlayback({ file, workspacePath, operationContext, onRetry: onRefresh })
  const source = playback.source
  const isPdf = file.kind === 'pdf'
  const isAudio = file.kind === 'audio'
  const isVideo = file.kind === 'video'
  const fileName = file.path.split(/[\\/]/u).pop() || file.path

  const [mediaEl, setMediaEl] = useState<HTMLMediaElement | null>(null)
  const delivery = useDeliverySide(mediaEl, workspacePath, file.path, visible)
  const [diagnostics, setDiagnostics] = useState<WorkspaceMediaDiagnostics | null>(null)
  const [probeRequested, setProbeRequested] = useState(false)
  const [capturedMeta, setCapturedMeta] = useState<RuntimeMediaMeta | null>(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [editing, setEditing] = useState<{ key: string; revision: string; url: string; duration: number }>()
  const editingKey = JSON.stringify([workspacePath, file.path, source, operationContext])
  const activeEdit = useRef(editingKey)
  activeEdit.current = editingKey
  useEffect(() => { setEditing(undefined) }, [editingKey, visible])
  const [transcoding, setTranscoding] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [extractingKeyframes, setExtractingKeyframes] = useState(false)
  const [navAwake, setNavAwake] = useState(false)
  const navIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastNavWakeAtRef = useRef(0)
  const pointerOverNavRef = useRef(false)
  const latestLightboxPathRef = useRef<string | null>(null)
  const probeRequestedRef = useRef(false)
  probeRequestedRef.current = probeRequested

  const siblings = useWorkspaceMediaSiblings({
    workspacePath,
    filePath: file.path,
    kind: isAudio ? 'audio' : 'video',
    treeNodes: isPdf ? undefined : treeNodes,
    operationContext,
    onSelectSibling,
  })

  useEffect(() => () => {
    if (navIdleTimerRef.current) clearTimeout(navIdleTimerRef.current)
  }, [])

  const wakeNav = useCallback(() => {
    const now = Date.now()
    if (navIdleTimerRef.current && now - lastNavWakeAtRef.current < 200) {
      return
    }
    lastNavWakeAtRef.current = now
    setNavAwake(true)
    if (navIdleTimerRef.current) clearTimeout(navIdleTimerRef.current)
    navIdleTimerRef.current = setTimeout(() => {
      navIdleTimerRef.current = null
      if (!pointerOverNavRef.current) setNavAwake(false)
    }, NAV_IDLE_MS)
  }, [])

  const sleepNav = useCallback(() => {
    pointerOverNavRef.current = false
    lastNavWakeAtRef.current = 0
    if (navIdleTimerRef.current) clearTimeout(navIdleTimerRef.current)
    navIdleTimerRef.current = null
    setNavAwake(false)
  }, [])

  useEffect(() => {
    setLightboxOpen(false)
    latestLightboxPathRef.current = null
    setDiagnostics(null)
    setProbeRequested(false)
  }, [file.path, workspacePath])

  const shouldProbeMedia = Boolean(
    !isPdf
    && visible
    && workspacePath
    && file.path
    && typeof window !== 'undefined'
    && typeof window.workbench?.probeWorkspaceMedia === 'function'
    && (playback.status === 'error' || probeRequested),
  )

  useEffect(() => {
    if (!shouldProbeMedia || !workspacePath || !file.path || !window.workbench?.probeWorkspaceMedia) {
      return
    }
    let cancelled = false
    const probe = operationContext
      ? window.workbench.probeWorkspaceMedia(workspacePath, file.path, operationContext)
      : window.workbench.probeWorkspaceMedia(workspacePath, file.path)
    void probe
      .then((result) => {
        if (!cancelled) setDiagnostics(result)
      })
      .catch(() => {
        if (!cancelled) setDiagnostics(null)
      })
    return () => {
      cancelled = true
    }
  }, [file.path, operationContext, shouldProbeMedia, workspacePath])

  const runtimeMeta = capturedMeta?.source === source ? capturedMeta : null
  const inlinePlaybackFailed = playback.status === 'error' && (playback.errorCode === 3 || playback.errorCode === 4)
  const compatibility = useMemo(() => {
    if (isPdf) return null
    return decideMediaCompatibility({
      openKind: isAudio ? 'audio' : 'video',
      extension: file.extension,
      mimeType: file.mimeType,
      diagnostics,
      inlinePlaybackFailed,
    })
  }, [diagnostics, file.extension, file.mimeType, inlinePlaybackFailed, isAudio, isPdf])

  const compatibleCopyPlan = compatibility?.transcodePlan ?? (!isPdf ? buildCompatibleMediaTranscodePlan(isAudio ? 'audio' : 'video') : null)
  const canCreateCompatibleCopy = Boolean(
    !isPdf
    && compatibility?.shouldCreateCompatibleCopy
    && workspacePath
    && compatibleCopyPlan
    && diagnostics?.ffmpegAvailable
    && (window.workbench?.ensureWorkspaceMediaCompatible || window.workbench?.transcodeWorkspaceMediaCompatibleCopy),
  )

  const handleCreateCompatibleCopy = useCallback(async () => {
    if (transcoding) return
    const workbench = window.workbench
    if (!workspacePath || !file.path || !compatibleCopyPlan || (!workbench?.ensureWorkspaceMediaCompatible && !workbench?.transcodeWorkspaceMediaCompatibleCopy)) {
      addToast({ message: t('codeViewer.toast.compatibleCopyUnavailable'), type: 'warning' })
      return
    }
    setTranscoding(true)
    try {
      let outputResult: { ok: boolean; outputRelativePath?: string; formatLabel?: string; message?: string } | null = null
      if (inlinePlaybackFailed && workbench.transcodeWorkspaceMediaCompatibleCopy) {
        outputResult = operationContext
          ? await workbench.transcodeWorkspaceMediaCompatibleCopy(workspacePath, file.path, operationContext)
          : await workbench.transcodeWorkspaceMediaCompatibleCopy(workspacePath, file.path)
      } else if (workbench.ensureWorkspaceMediaCompatible) {
        const res = operationContext
          ? await workbench.ensureWorkspaceMediaCompatible(workspacePath, file.path, false, operationContext)
          : await workbench.ensureWorkspaceMediaCompatible(workspacePath, file.path)
        outputResult = res.compatibleCopy ?? null
        if (res.diagnostics) setDiagnostics(res.diagnostics)
      } else if (workbench.transcodeWorkspaceMediaCompatibleCopy) {
        outputResult = operationContext
          ? await workbench.transcodeWorkspaceMediaCompatibleCopy(workspacePath, file.path, operationContext)
          : await workbench.transcodeWorkspaceMediaCompatibleCopy(workspacePath, file.path)
      }
      if (!outputResult?.ok || !outputResult.outputRelativePath) {
        addToast({
          message: t('codeViewer.toast.compatibleCopyFailed', {
            message: outputResult?.message || t('codeViewer.preview.media.error.generic'),
          }),
          type: 'error',
          duration: 5200,
        })
        return
      }
      addToast({
        message: t('codeViewer.toast.compatibleCopyCreated', {
          target: outputResult.outputRelativePath,
          format: outputResult.formatLabel ?? compatibleCopyPlan.label,
        }),
        type: 'success',
        duration: 4200,
      })
      openFileInWorksurface(outputResult.outputRelativePath, 'files')
    } catch (error) {
      addToast({
        message: t('codeViewer.toast.compatibleCopyFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
        duration: 5200,
      })
    } finally {
      setTranscoding(false)
    }
  }, [addToast, compatibleCopyPlan, file.path, inlinePlaybackFailed, openFileInWorksurface, operationContext, t, transcoding, workspacePath])

  const handleTranscribeMedia = useCallback(async () => {
    if (transcribing) return
    const workbench = window.workbench
    if (!workspacePath || !file.path || !workbench?.transcribeWorkspaceMedia) return
    setTranscribing(true)
    try {
      const result = operationContext
        ? await workbench.transcribeWorkspaceMedia(workspacePath, file.path, operationContext)
        : await workbench.transcribeWorkspaceMedia(workspacePath, file.path)
      if (!result.ok || !result.outputRelativePath) {
        addToast({
          message: result.toolAvailable === false
            ? t('codeViewer.toast.transcriptUnavailable')
            : t('codeViewer.toast.transcriptFailed', {
                message: result.message || t('codeViewer.preview.media.error.generic'),
              }),
          type: result.toolAvailable === false ? 'warning' : 'error',
          duration: 5200,
        })
        return
      }
      addToast({
        message: t('codeViewer.toast.transcriptCreated', { target: result.outputRelativePath }),
        type: 'success',
        duration: 4200,
      })
      openFileInWorksurface(result.outputRelativePath, 'files')
    } catch (error) {
      addToast({
        message: t('codeViewer.toast.transcriptFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
        duration: 5200,
      })
    } finally {
      setTranscribing(false)
    }
  }, [addToast, file.path, openFileInWorksurface, operationContext, t, transcribing, workspacePath])

  const handleExtractKeyframes = useCallback(async () => {
    if (extractingKeyframes) return
    const workbench = window.workbench
    if (!workspacePath || !file.path || !isVideo || !workbench?.extractWorkspaceKeyframes) return
    setExtractingKeyframes(true)
    try {
      const result = operationContext
        ? await workbench.extractWorkspaceKeyframes(workspacePath, file.path, 'scene', undefined, operationContext)
        : await workbench.extractWorkspaceKeyframes(workspacePath, file.path, 'scene')
      if (!result.ok || !result.outputRelativePath) {
        addToast({
          message: result.toolAvailable === false
            ? t('codeViewer.toast.keyframesUnavailable')
            : t('codeViewer.toast.keyframesFailed', {
                message: result.message || t('codeViewer.preview.media.error.generic'),
              }),
          type: result.toolAvailable === false ? 'warning' : 'error',
          duration: 5200,
        })
        return
      }
      addToast({
        message: t('codeViewer.toast.keyframesCreated', { target: result.outputRelativePath }),
        type: 'success',
        duration: 4200,
      })
      openFileInWorksurface(result.outputRelativePath, 'files')
    } catch (error) {
      addToast({
        message: t('codeViewer.toast.keyframesFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
        duration: 5200,
      })
    } finally {
      setExtractingKeyframes(false)
    }
  }, [addToast, extractingKeyframes, file.path, isVideo, openFileInWorksurface, operationContext, t, workspacePath])

  const extraMenuActions = useMemo<MinimalMediaMenuAction[]>(() => {
    const list: MinimalMediaMenuAction[] = []
    if ((isAudio || isVideo) && workspacePath && typeof window.workbench?.editWorkspaceMediaCopy === 'function') {
      list.push({
        label: (runtimeLocale ?? locale).startsWith('zh') ? '编辑副本' : 'Edit a copy',
        disabled: !mediaEl || !source,
        click: async () => {
          if (!mediaEl || !source || !Number.isFinite(mediaEl.duration)) return
          mediaEl.pause()
          try {
            const location = { workspacePath, relativePath: file.path }
            const meta = await window.workbench.getChatFileMetadata(location, operationContext ?? undefined)
            if (!meta?.revision || delivery && delivery.revision !== meta.revision) throw new Error('media_version_changed')
            const latest = await window.workbench.readWorkspaceFile(workspacePath, file.path, operationContext, false, meta.revision)
            const url = resolveInlinePreviewSource(latest)
            if (!url || latest.byteLength !== file.byteLength || latest.lastModifiedAt !== file.lastModifiedAt) throw new Error('media_version_changed')
            if (activeEdit.current === editingKey && mediaEl.isConnected) setEditing({ key: editingKey, revision: meta.revision, url, duration: mediaEl.duration })
          } catch { addToast({ type: 'error', message: uiText('预览已失效。请重新打开文件核对当前版本。') }) }
        },
      })
    }
    if (canCreateCompatibleCopy) {
      list.push({
        label: transcoding ? t('codeViewer.action.creatingCompatibleCopy') : t('codeViewer.action.createCompatibleCopy'),
        click: () => { void handleCreateCompatibleCopy() },
        disabled: transcoding,
      })
    }
    if (workspacePath && typeof window !== 'undefined' && typeof window.workbench?.transcribeWorkspaceMedia === 'function') {
      list.push({
        label: transcribing ? t('codeViewer.action.transcribingMedia') : t('codeViewer.action.transcribeMedia'),
        click: () => { void handleTranscribeMedia() },
        disabled: transcribing,
      })
    }
    if (isVideo && workspacePath && typeof window !== 'undefined' && typeof window.workbench?.extractWorkspaceKeyframes === 'function') {
      list.push({
        label: extractingKeyframes ? t('codeViewer.action.extractingKeyframes') : t('codeViewer.action.extractKeyframes'),
        click: () => { void handleExtractKeyframes() },
        disabled: extractingKeyframes,
      })
    }
    return list
  }, [
    canCreateCompatibleCopy,
    extractingKeyframes,
    handleCreateCompatibleCopy,
    handleExtractKeyframes,
    handleTranscribeMedia,
    isAudio, file, operationContext, editingKey, delivery, mediaEl, source, uiText, addToast, runtimeLocale, locale,
    isVideo,
    t,
    transcoding,
    transcribing,
    workspacePath,
  ])

  const width = runtimeMeta?.width ?? diagnostics?.video?.width ?? null
  const height = runtimeMeta?.height ?? diagnostics?.video?.height ?? null
  const duration = runtimeMeta?.durationSeconds ?? diagnostics?.durationSeconds ?? null
  const codecSummary = [
    diagnostics?.video?.codecLabel ?? diagnostics?.video?.codecName,
    diagnostics?.audio?.codecLabel ?? diagnostics?.audio?.codecName,
  ].filter(Boolean).join(' / ')
  const formatExt = file.extension.replace(/^\./u, '').trim().toUpperCase()
  const metaParts = [
    width && height ? `${width} × ${height}` : '',
    duration !== null ? formatMediaDuration(duration) : '',
    codecSummary || formatExt,
    isAudio && diagnostics?.audio?.sampleRate ? formatSampleRate(diagnostics.audio.sampleRate) : '',
    diagnostics?.bitRate ? formatBitrate(diagnostics.bitRate) : '',
    formatBytes(file.byteLength),
  ].filter((part) => Boolean(part) && part !== '--')

  const conciseAudioSub = [
    duration !== null ? formatMediaDuration(duration) : '',
    formatExt,
    formatBytes(file.byteLength),
  ].filter((part) => Boolean(part) && part !== '--').join(' · ')

  useImperativeHandle(
    isPdf ? undefined : previewRef,
    () => ({
      getActions(): DocumentPreviewAction[] {
        if (!probeRequestedRef.current) {
          queueMicrotask(() => setProbeRequested(true))
        }
        const list: DocumentPreviewAction[] = []
        if (metaParts.length > 0) {
          list.push({ label: metaParts.join(' · '), click: () => {}, disabled: true })
        }
        if (source) {
          list.push({ label: uiText('在灯箱中播放'), click: () => setLightboxOpen(true) })
        }
        for (const action of extraMenuActions) {
          list.push(action)
        }
        return list
      },
    }),
    [extraMenuActions, metaParts, source, uiText],
  )

  const bindMediaRef = useCallback((el: HTMLMediaElement | null) => {
    playback.events.ref(el)
    setMediaEl(el)
  }, [playback.events])

  const openLightbox = useCallback(() => {
    if (!delivery && mediaEl && !mediaEl.paused) {
      mediaEl.pause()
    }
    setLightboxOpen(true)
  }, [delivery, mediaEl])

  const handleCloseLightbox = useCallback(() => {
    setLightboxOpen(false)
    const finalPath = latestLightboxPathRef.current
    latestLightboxPathRef.current = null
    if (finalPath && finalPath.replace(/\\/gu, '/').toLowerCase() !== file.path.replace(/\\/gu, '/').toLowerCase()) {
      onSelectSibling?.(finalPath)
    }
  }, [file.path, onSelectSibling])

  const lightboxItems = useMemo(() => {
    if (!source || isPdf) return []
    const mediaKind: 'audio' | 'video' = isAudio ? 'audio' : 'video'
    const normalizedCurrent = file.path.replace(/\\/gu, '/').toLowerCase()
    const entries = siblings.hasMultiple
      ? siblings.siblings
      : [{ name: fileName, path: file.path, kind: mediaKind, mimeType: file.mimeType }]

    return entries.map((entry) => {
      const isCurrent = entry.path.replace(/\\/gu, '/').toLowerCase() === normalizedCurrent
      return {
        id: `workspace-media:${workspacePath}:${entry.path}`,
        kind: mediaKind,
        name: entry.name,
        ...(isCurrent ? { src: source, byteLength: file.byteLength, delivery } : {}),
        mimeType: isCurrent ? file.mimeType : entry.mimeType,
        workspaceSource: workspacePath ? { workspacePath, relativePath: entry.path } : undefined,
      }
    })
  }, [delivery, file.byteLength, file.mimeType, file.path, fileName, isAudio, isPdf, siblings.hasMultiple, siblings.siblings, source, workspacePath])

  const external = () => {
    void actions.external({ workspacePath, relativePath: file.path })
  }
  const openExternal = (
    <button type="button" onClick={external} className="hbs-media-preview__link">
      {t('codeViewer.action.openExternal')}
    </button>
  )
  if (!source) {
    return (
      <div role="status" className="hbs-media-preview__unavailable">
        <span>{t('codeViewer.preview.unavailable.description')}</span>
        {openExternal}
      </div>
    )
  }
  if (isPdf) {
    return (
      <Suspense fallback={null}>
        <PdfDocumentPreview
          ref={previewRef}
          source={source}
          documentKey={JSON.stringify([workspacePath, file.path, file.lastModifiedAt, file.byteLength])}
          title={file.path}
          toolbarHost={toolbarHost}
          visible={visible}
          onRefresh={onRefresh}
        />
      </Suspense>
    )
  }

  const handleLoadedMetadata = (event: SyntheticEvent<HTMLMediaElement>) => {
    playback.events.onLoadedMetadata(event)
    const media = event.currentTarget
    const video = media instanceof HTMLVideoElement ? media : null
    setCapturedMeta({
      source,
      durationSeconds: Number.isFinite(media.duration) && media.duration >= 0 ? media.duration : null,
      width: video && video.videoWidth > 0 ? video.videoWidth : null,
      height: video && video.videoHeight > 0 ? video.videoHeight : null,
    })
  }

  const togglePlay = () => {
    if (!mediaEl) return
    if (mediaEl.paused || mediaEl.ended) {
      void Promise.resolve(mediaEl.play()).catch(() => {})
    } else {
      mediaEl.pause()
    }
  }

  const handleContainerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'BUTTON' || target.closest('[role="menu"], .hbs-sibling-popover'))) {
      return
    }
    if (event.key === ' ' || event.key === 'k' || event.key === 'K') {
      event.preventDefault()
      togglePlay()
    } else if (event.altKey && event.key === 'ArrowLeft' && siblings.hasMultiple) {
      event.preventDefault()
      siblings.goPrev()
    } else if (event.altKey && event.key === 'ArrowRight' && siblings.hasMultiple) {
      event.preventDefault()
      siblings.goNext()
    } else if (event.key === '[' && siblings.hasMultiple) {
      event.preventDefault()
      siblings.goPrev()
    } else if (event.key === ']' && siblings.hasMultiple) {
      event.preventDefault()
      siblings.goNext()
    } else if (event.key === 'ArrowLeft' && mediaEl) {
      event.preventDefault()
      try { mediaEl.currentTime = Math.max(0, (mediaEl.currentTime || 0) - 5) } catch { /* ignore */ }
    } else if (event.key === 'ArrowRight' && mediaEl) {
      event.preventDefault()
      try {
        const cap = Number.isFinite(mediaEl.duration) ? mediaEl.duration : Infinity
        mediaEl.currentTime = Math.min(cap, (mediaEl.currentTime || 0) + 5)
      } catch { /* ignore */ }
    } else if ((event.key === 'm' || event.key === 'M') && mediaEl) {
      event.preventDefault()
      mediaEl.muted = !mediaEl.muted
    } else if ((event.key === 'f' || event.key === 'F') && isVideo) {
      event.preventDefault()
      openLightbox()
    }
  }

  return (
    <div
      className="hbs-media-preview"
      data-screen-label={isAudio ? 'Files 音频预览' : 'Files 视频预览'}
      tabIndex={0}
      onKeyDown={handleContainerKeyDown}
    >
      <div
        className="hbs-media-preview__stage"
        onPointerEnter={wakeNav}
        onPointerMove={wakeNav}
        onPointerLeave={sleepNav}
      >
        {isAudio ? (
          <div className="hbs-media-preview__audio-stage">
            <div className="hbs-media-preview__audio-badge" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 18V5l12-2v13" />
                <circle cx="6" cy="18" r="3" />
                <circle cx="18" cy="16" r="3" />
              </svg>
            </div>
            <div className="hbs-media-preview__audio-name" title={file.path}>
              {fileName}
            </div>
            {conciseAudioSub && (
              <div className="hbs-media-preview__audio-sub">
                {conciseAudioSub}
              </div>
            )}
            <audio
              key={playback.key}
              {...playback.events}
              ref={bindMediaRef}
              onLoadedMetadata={handleLoadedMetadata}
              preload="metadata"
              src={source}
              aria-label={file.path}
              style={{ display: 'none' }}
            />
          </div>
        ) : (
          <video
            key={playback.key}
            {...playback.events}
            ref={bindMediaRef}
            onLoadedMetadata={handleLoadedMetadata}
            preload="metadata"
            src={source}
            aria-label={file.path}
            className="hbs-media-preview__video"
            data-ready={playback.status === 'ready' ? '1' : '0'}
            onClick={togglePlay}
            onDoubleClick={openLightbox}
          />
        )}

        {isVideo && <VideoFrameMark media={mediaEl} />}
        {siblings.hasMultiple && (
          <>
            <button
              type="button"
              className="hbs-media-preview__nav hbs-media-preview__nav--prev"
              data-awake={navAwake ? '1' : '0'}
              aria-label={uiText('上一项')}
              data-hbs-tooltip={uiText('上一项')} data-hbs-tooltip-shortcut="["
              onPointerEnter={() => { pointerOverNavRef.current = true; setNavAwake(true) }}
              onPointerLeave={() => { pointerOverNavRef.current = false; wakeNav() }}
              onClick={siblings.goPrev}
            >
              <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m15 18-6-6 6-6" />
              </svg>
            </button>
            <button
              type="button"
              className="hbs-media-preview__nav hbs-media-preview__nav--next"
              data-awake={navAwake ? '1' : '0'}
              aria-label={uiText('下一项')}
              data-hbs-tooltip={uiText('下一项')} data-hbs-tooltip-shortcut="]"
              onPointerEnter={() => { pointerOverNavRef.current = true; setNavAwake(true) }}
              onPointerLeave={() => { pointerOverNavRef.current = false; wakeNav() }}
              onClick={siblings.goNext}
            >
              <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m9 18 6-6-6-6" />
              </svg>
            </button>
          </>
        )}

        {playback.isRenewing && (
          <div role="status" className="hbs-media-preview__toast">
            {t('codeViewer.preview.media.loading.title')}
          </div>
        )}

        {playback.status === 'error' && (
          <div role="alert" className="hbs-media-preview__error">
            <span>{playback.accessError || describeMediaPlaybackError(t, playback.errorCode)}</span>
            <div className="hbs-media-preview__error-actions">
              <button type="button" onClick={playback.retry} className="hbs-media-preview__link">
                {t('codeViewer.action.retry')}
              </button>
              {canCreateCompatibleCopy && (
                <button
                  type="button"
                  aria-disabled={transcoding ? 'true' : undefined}
                  onClick={() => { void handleCreateCompatibleCopy() }}
                  className="hbs-media-preview__link"
                >
                  {transcoding ? t('codeViewer.action.creatingCompatibleCopy') : t('codeViewer.action.createCompatibleCopy')}
                </button>
              )}
              {openExternal}
            </div>
          </div>
        )}
      </div>

      {editing?.key === editingKey && visible !== false && <MediaEditDialog
        identity={{ source: { workspacePath, relativePath: file.path }, artifactId: file.path, revision: editing.revision }}
        operationContext={operationContext} url={editing.url} duration={editing.duration} video={isVideo}
        close={() => setEditing(undefined)}
        open={relativePath => actions.openFile({ workspacePath, relativePath })} />}
      <MinimalMediaPlayerBar
        mediaElement={mediaEl}
        mediaKey={playback.key}
        kind={isAudio ? 'audio' : 'video'}
        variant="docked"
        durationHint={diagnostics?.durationSeconds ?? null}
        mediaSummary={metaParts.join(' · ')}
        extraMenuActions={extraMenuActions}
        onMenuOpen={() => setProbeRequested(true)}
        siblings={siblings.hasMultiple ? {
          count: siblings.siblings.length,
          currentIndex: siblings.currentIndex,
          onPrev: siblings.goPrev,
          onNext: siblings.goNext,
          renderPopover: (close) => (
            <SiblingMediaPopover
              items={siblings.siblings}
              currentIndex={siblings.currentIndex}
              workspacePath={workspacePath}
              operationContext={operationContext}
              onSelect={siblings.goTo}
              onClose={close}
            />
          ),
        } : null}
        onExpand={openLightbox}
        expandLabel={uiText('在灯箱中播放')}
      />

      {lightboxOpen && lightboxItems.length > 0 && (
        <Suspense fallback={null}>
          <WorkbenchMediaLightbox
            items={lightboxItems}
            initialIndex={siblings.hasMultiple ? siblings.currentIndex : 0}
            screenLabel={isAudio ? uiText('音频预览') : uiText('视频预览')}
            hideOpenInWorkbench
            onActiveItemChange={(item) => {
              latestLightboxPathRef.current = item.workspaceSource?.relativePath ?? null
            }}
            onClose={handleCloseLightbox}
          />
        </Suspense>
      )}
    </div>
  )
}
