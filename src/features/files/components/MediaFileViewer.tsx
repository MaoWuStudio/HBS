// SPDX-License-Identifier: MPL-2.0
import { AlertTriangle, Loader2 } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode, type SyntheticEvent } from 'react'
import { WorkbenchStatePanel } from '@/components/layout/WorkbenchStatePanel'
import { useI18n } from '@/i18n/I18nProvider'
import { resolveMediaPlaybackSupport, type MediaPlaybackSupport } from '@shared/assets/mediaPlaybackSupport'
import { decideMediaCompatibility } from '@shared/workspace/mediaCompatibility'
import { useWorkbenchStore } from '@/store'
import { buildCompatibleMediaTranscodePlan } from '@shared/workspace/mediaTranscode'
import type {
  WorkspaceMediaCompatibilityAction,
  WorkspaceMediaCompatibilityResult,
  WorkspaceFileOperationContext,
  WorkspaceFileResource,
  WorkspaceMediaDiagnostics,
  WorkspaceMediaTranscodePlan,
} from '@shared/workspace/workspaceFiles'
import { FileInfoPanel, type FileInfoPanelRow } from './FileInfoPanel'
import { FileViewerFrame, type FileViewerMetaItem } from './FileViewerFrame'
import {
  formatBitrate,
  formatBytes,
  formatFrameRate,
  formatMediaDuration,
  formatSampleRate,
} from './fileViewerFormatting'
import { describeMediaPlaybackError, useWorkspaceMediaPlayback } from './useWorkspaceMediaPlayback'

type MediaViewerTab = 'preview' | 'info'
type MediaPreviewState = 'loading' | 'ready' | 'error'
type Translate = ReturnType<typeof useI18n>['t']

interface MediaRuntimeMetadata {
  durationSeconds: number | null
  width: number | null
  height: number | null
}
const emptyRuntimeMetadata: MediaRuntimeMetadata = { durationSeconds: null, width: null, height: null }

interface MediaFileViewerProps {
  file: WorkspaceFileResource
  workspacePath?: string | null
  operationContext?: WorkspaceFileOperationContext | null
  loading?: boolean
  onRetry?: (() => void) | null
  onOpenInSystem?: (() => void) | null
  onCompatibleCopyCreated?: ((relativePath: string) => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
}

function resolveSupportLevelLabel(t: Translate, support: MediaPlaybackSupport) {
  switch (support.level) {
    case 'native':
      return t('codeViewer.preview.media.level.native')
    case 'caution':
      return t('codeViewer.preview.media.level.caution')
    case 'system':
    default:
      return t('codeViewer.preview.media.level.system')
  }
}

function resolveCompatibilityActionLabel(
  t: Translate,
  action: WorkspaceMediaCompatibilityAction,
  targetLabel?: string | null,
) {
  switch (action) {
    case 'create-compatible-copy':
      return t('codeViewer.info.compatibilityAction.createCompatibleCopy', {
        target: targetLabel ?? t('codeViewer.info.compatibilityAction.fallbackTarget'),
      })
    case 'open-in-system':
      return t('codeViewer.info.compatibilityAction.openInSystem')
    case 'keep-original':
    default:
      return t('codeViewer.info.compatibilityAction.keepOriginal')
  }
}

function resolveSupportBanner(
  t: Translate,
  support: MediaPlaybackSupport,
  recommendedAction: WorkspaceMediaCompatibilityAction,
  targetLabel?: string | null,
) {
  if (recommendedAction === 'create-compatible-copy') {
    return {
      title: t('codeViewer.preview.media.support.transcode.title', {
        target: targetLabel ?? t('codeViewer.info.compatibilityAction.fallbackTarget'),
      }),
      description: t('codeViewer.preview.media.support.transcode.description'),
    }
  }

  switch (support.level) {
    case 'caution':
      return {
        title: t('codeViewer.preview.media.support.caution.title', { format: support.formatLabel }),
        description: t('codeViewer.preview.media.support.caution.description'),
      }
    case 'system':
      return {
        title: t('codeViewer.preview.media.support.system.title', { format: support.formatLabel }),
        description: t('codeViewer.preview.media.support.system.description'),
      }
    default:
      return null
  }
}

function resolveFailureMessage(
  t: Translate,
  support: MediaPlaybackSupport,
  errorCode: number | null,
  accessError?: string,
) {
  return {
    title: t('codeViewer.preview.media.error.title'),
    description: accessError || describeMediaPlaybackError(t, errorCode),
    footnote: errorCode === 2 || (support.level === 'native' && errorCode !== 4)
      ? undefined
      : t('codeViewer.preview.media.transcodeHint'),
  }
}

function resolvePreviewStateLabel(t: Translate, previewState: MediaPreviewState) {
  switch (previewState) {
    case 'ready':
      return t('codeViewer.info.mediaRuntimeStatus.ready')
    case 'error':
      return t('codeViewer.info.mediaRuntimeStatus.error')
    case 'loading':
    default:
      return t('codeViewer.info.mediaRuntimeStatus.loading')
  }
}

function resolveMediaInspectorLabel(
  t: Translate,
  diagnostics: WorkspaceMediaDiagnostics | null,
  diagnosticsLoading: boolean,
) {
  if (diagnosticsLoading) {
    return t('codeViewer.info.mediaInspectorStatus.loading')
  }
  if (diagnostics?.source === 'ffprobe') {
    return t('codeViewer.info.mediaInspectorStatus.ffprobe')
  }
  return t('codeViewer.info.mediaInspectorStatus.runtime')
}

function resolveCompatibleCopyStatusLabel(
  t: Translate,
  plan: WorkspaceMediaTranscodePlan | null,
  ffmpegAvailable: boolean,
) {
  if (!plan) {
    return null
  }
  if (ffmpegAvailable) {
    return `${plan.label} · ${plan.description}`
  }
  return t('codeViewer.info.compatibleCopyUnavailable', { target: plan.label })
}

export function MediaFileViewer({
  file,
  workspacePath = null,
  operationContext = null,
  loading = false,
  onRetry = null,
  onOpenInSystem = null,
  onCompatibleCopyCreated = null,
  statusBarItems = [],
  headerActions = null,
}: MediaFileViewerProps) {
  const { t } = useI18n()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const openFileInWorksurface = useWorkbenchStore((state) => state.openFileInWorksurface)
  const [tab, setTab] = useState<MediaViewerTab>('preview')
  const playback = useWorkspaceMediaPlayback({ file, workspacePath, operationContext, onRetry })
  const { status: previewState, errorCode: mediaErrorCode, source: previewSource } = playback
  const [diagnostics, setDiagnostics] = useState<WorkspaceMediaDiagnostics | null>(null)
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false)
  const [transcoding, setTranscoding] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [extractingKeyframes, setExtractingKeyframes] = useState(false)
  const [capturedMetadata, setCapturedMetadata] = useState<(MediaRuntimeMetadata & { source: string | null }) | null>(null)
  const runtimeMetadata = capturedMetadata?.source === previewSource ? capturedMetadata : emptyRuntimeMetadata
  const support = useMemo(() => resolveMediaPlaybackSupport(file), [file])
  const fileKindLabel = file.openKind === 'audio' ? 'Audio' : 'Video'
  const localCompatibleCopyPlan = useMemo(
    () => buildCompatibleMediaTranscodePlan(file.openKind),
    [file.openKind],
  )
  const inlinePlaybackFailed = previewState === 'error' && (mediaErrorCode === 3 || mediaErrorCode === 4)
  const compatibilityDecision = useMemo(() => decideMediaCompatibility({
    openKind: file.openKind === 'audio' ? 'audio' : 'video',
    extension: file.extension,
    mimeType: file.mimeType,
    diagnostics,
    inlinePlaybackFailed,
  }), [diagnostics, file.extension, file.mimeType, file.openKind, inlinePlaybackFailed])
  const compatibleCopyPlan = compatibilityDecision.transcodePlan ?? localCompatibleCopyPlan
  const ffmpegAvailable = diagnostics?.ffmpegAvailable ?? false
  const compatibilityActionLabel = resolveCompatibilityActionLabel(t, compatibilityDecision.recommendedAction, compatibleCopyPlan?.label)
  const shouldSuggestCompatibleCopy = compatibilityDecision.shouldCreateCompatibleCopy
  const supportBanner = useMemo(
    () => resolveSupportBanner(t, support, compatibilityDecision.recommendedAction, compatibleCopyPlan?.label),
    [compatibilityDecision.recommendedAction, compatibleCopyPlan?.label, support, t],
  )
  const compatibleCopyStatus = resolveCompatibleCopyStatusLabel(t, compatibleCopyPlan, ffmpegAvailable)
  const showCompatibleCopyAction = Boolean(
    shouldSuggestCompatibleCopy
    && workspacePath
    && compatibleCopyPlan
    && ffmpegAvailable
    && (window.workbench?.ensureWorkspaceMediaCompatible || window.workbench?.transcodeWorkspaceMediaCompatibleCopy),
  )
  const showTranscriptAction = Boolean(
    workspacePath
    && file.path
    && window.workbench?.transcribeWorkspaceMedia,
  )
  const showKeyframeAction = Boolean(
    file.openKind === 'video'
    && workspacePath
    && file.path
    && window.workbench?.extractWorkspaceKeyframes,
  )

  useEffect(() => {
    let cancelled = false
    const workbench = window.workbench

    if (!workspacePath || !file.path || !workbench?.probeWorkspaceMedia) {
      setDiagnostics(null)
      setDiagnosticsLoading(false)
      return () => {
        cancelled = true
      }
    }

    setDiagnosticsLoading(true)
    const probe = operationContext
      ? workbench.probeWorkspaceMedia(workspacePath, file.path, operationContext)
      : workbench.probeWorkspaceMedia(workspacePath, file.path)
    void probe
      .then((result) => {
        if (!cancelled) {
          setDiagnostics(result)
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setDiagnostics({
            source: 'runtime',
            ffprobeAvailable: false,
            ffmpegAvailable: false,
            transcodePlan: localCompatibleCopyPlan,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })
      .finally(() => {
        if (!cancelled) {
          setDiagnosticsLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [file.path, localCompatibleCopyPlan, operationContext, workspacePath])

  const captureRuntimeMetadata = (event: SyntheticEvent<HTMLMediaElement>) => {
    playback.events.onLoadedMetadata(event)
    const media = event.currentTarget
    const videoElement = media instanceof HTMLVideoElement ? media : null
    setCapturedMetadata({
      source: previewSource,
      durationSeconds: Number.isFinite(media.duration) && media.duration >= 0 ? media.duration : null,
      width: videoElement && Number.isFinite(videoElement.videoWidth) && videoElement.videoWidth > 0 ? videoElement.videoWidth : null,
      height: videoElement && Number.isFinite(videoElement.videoHeight) && videoElement.videoHeight > 0 ? videoElement.videoHeight : null,
    })
  }

  const handleCreateCompatibleCopy = async () => {
    const workbench = window.workbench
    if (
      !workspacePath
      || !file.path
      || !compatibleCopyPlan
      || (!workbench?.ensureWorkspaceMediaCompatible && !workbench?.transcodeWorkspaceMediaCompatibleCopy)
    ) {
      addToast({ message: t('codeViewer.toast.compatibleCopyUnavailable'), type: 'warning' })
      return
    }

    setTranscoding(true)
    try {
      let compatibleResult: WorkspaceMediaCompatibilityResult | null = null
      let outputResult = null as null | { ok: boolean; outputRelativePath?: string; formatLabel?: string; message?: string }

      if (inlinePlaybackFailed && workbench.transcodeWorkspaceMediaCompatibleCopy) {
        outputResult = operationContext
          ? await workbench.transcodeWorkspaceMediaCompatibleCopy(workspacePath, file.path, operationContext)
          : await workbench.transcodeWorkspaceMediaCompatibleCopy(workspacePath, file.path)
      } else if (workbench.ensureWorkspaceMediaCompatible) {
        compatibleResult = operationContext
          ? await workbench.ensureWorkspaceMediaCompatible(workspacePath, file.path, false, operationContext)
          : await workbench.ensureWorkspaceMediaCompatible(workspacePath, file.path)
        outputResult = compatibleResult.compatibleCopy ?? null
        if (compatibleResult.diagnostics) {
          setDiagnostics(compatibleResult.diagnostics)
        }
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
      onCompatibleCopyCreated?.(outputResult.outputRelativePath)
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
  }

  const handleTranscribeMedia = async () => {
    const workbench = window.workbench
    if (!workspacePath || !file.path || !workbench?.transcribeWorkspaceMedia) {
      addToast({ message: t('codeViewer.toast.transcriptUnavailable'), type: 'warning' })
      return
    }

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
        message: t('codeViewer.toast.transcriptCreated', {
          target: result.outputRelativePath,
        }),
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
  }

  const handleExtractKeyframes = async () => {
    const workbench = window.workbench
    if (!workspacePath || !file.path || file.openKind !== 'video' || !workbench?.extractWorkspaceKeyframes) {
      addToast({ message: t('codeViewer.toast.keyframesUnavailable'), type: 'warning' })
      return
    }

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
        message: t('codeViewer.toast.keyframesCreated', {
          target: result.outputRelativePath,
          count: result.frameCount ?? 0,
        }),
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
  }

  const failureMessage = previewState === 'error'
    ? resolveFailureMessage(t, support, mediaErrorCode, playback.accessError)
    : null
  const infoRows = useMemo<FileInfoPanelRow[]>(() => {
    const rows: FileInfoPanelRow[] = [
      {
        key: 'media-format',
        label: t('codeViewer.info.mediaFormat'),
        value: support.formatLabel,
      },
      {
        key: 'media-support',
        label: t('codeViewer.info.mediaSupport'),
        value: resolveSupportLevelLabel(t, support),
      },
      {
        key: 'media-compatibility-recommendation',
        label: t('codeViewer.info.compatibilityRecommendation'),
        value: compatibilityActionLabel,
      },
      {
        key: 'media-runtime-status',
        label: t('codeViewer.info.mediaRuntime'),
        value: resolvePreviewStateLabel(t, previewState),
      },
      {
        key: 'media-inspector',
        label: t('codeViewer.info.mediaInspector'),
        value: resolveMediaInspectorLabel(t, diagnostics, diagnosticsLoading),
      },
    ]

    const formattedDuration = formatMediaDuration(runtimeMetadata.durationSeconds)
    if (formattedDuration) {
      rows.push({
        key: 'media-duration',
        label: t('codeViewer.info.duration'),
        value: formattedDuration,
      })
    }

    if (file.openKind === 'video' && runtimeMetadata.width && runtimeMetadata.height) {
      rows.push({
        key: 'media-resolution',
        label: t('codeViewer.info.resolution'),
        value: `${runtimeMetadata.width} × ${runtimeMetadata.height}`,
      })
    }

    if (diagnostics?.containerDetail) {
      rows.push({
        key: 'media-container-detail',
        label: t('codeViewer.info.containerDetail'),
        value: diagnostics.containerDetail,
      })
    }

    if (diagnostics?.video?.codecLabel) {
      rows.push({
        key: 'media-video-codec',
        label: t('codeViewer.info.videoCodec'),
        value: diagnostics.video.codecLabel,
      })
    }

    if (diagnostics?.audio?.codecLabel) {
      rows.push({
        key: 'media-audio-codec',
        label: t('codeViewer.info.audioCodec'),
        value: diagnostics.audio.codecLabel,
      })
    }

    const formattedFrameRate = formatFrameRate(diagnostics?.video?.frameRate)
    if (formattedFrameRate) {
      rows.push({
        key: 'media-frame-rate',
        label: t('codeViewer.info.frameRate'),
        value: formattedFrameRate,
      })
    }

    const formattedVideoBitRate = formatBitrate(diagnostics?.video?.bitRate)
    if (formattedVideoBitRate) {
      rows.push({
        key: 'media-video-bitrate',
        label: t('codeViewer.info.videoBitRate'),
        value: formattedVideoBitRate,
      })
    }

    const formattedAudioBitRate = formatBitrate(diagnostics?.audio?.bitRate)
    if (formattedAudioBitRate) {
      rows.push({
        key: 'media-audio-bitrate',
        label: t('codeViewer.info.audioBitRate'),
        value: formattedAudioBitRate,
      })
    }

    const formattedSampleRate = formatSampleRate(diagnostics?.audio?.sampleRate)
    if (formattedSampleRate) {
      rows.push({
        key: 'media-sample-rate',
        label: t('codeViewer.info.sampleRate'),
        value: formattedSampleRate,
      })
    }

    if (typeof diagnostics?.audio?.channels === 'number' && diagnostics.audio.channels > 0) {
      rows.push({
        key: 'media-channels',
        label: t('codeViewer.info.channels'),
        value: diagnostics.audio.channelLayout
          ? `${diagnostics.audio.channels} ch (${diagnostics.audio.channelLayout})`
          : `${diagnostics.audio.channels} ch`,
      })
    }

    if (compatibleCopyStatus) {
      rows.push({
        key: 'media-compatible-copy',
        label: t('codeViewer.info.compatibleCopy'),
        value: compatibleCopyStatus,
      })
    }

    return rows
  }, [
    compatibleCopyStatus,
    compatibilityActionLabel,
    diagnostics,
    diagnosticsLoading,
    file.openKind,
    previewState,
    runtimeMetadata.durationSeconds,
    runtimeMetadata.height,
    runtimeMetadata.width,
    support,
    t,
  ])

  const toolbarActions = (onOpenInSystem || showTranscriptAction || showKeyframeAction || showCompatibleCopyAction) ? (
    <div className="code-viewer__state-actions">
      {onOpenInSystem ? (
        <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
          <span>{t('codeViewer.action.openExternal')}</span>
        </button>
      ) : null}
      {showTranscriptAction ? (
        <button type="button" className="code-viewer__state-action" onClick={() => void handleTranscribeMedia()} disabled={transcribing}>
          <span>{transcribing ? t('codeViewer.action.transcribingMedia') : t('codeViewer.action.transcribeMedia')}</span>
        </button>
      ) : null}
      {showKeyframeAction ? (
        <button type="button" className="code-viewer__state-action" onClick={() => void handleExtractKeyframes()} disabled={extractingKeyframes}>
          <span>{extractingKeyframes ? t('codeViewer.action.extractingKeyframes') : t('codeViewer.action.extractKeyframes')}</span>
        </button>
      ) : null}
      {showCompatibleCopyAction ? (
        <button type="button" className="code-viewer__state-action" onClick={() => void handleCreateCompatibleCopy()} disabled={transcoding}>
          <span>{transcoding ? t('codeViewer.action.creatingCompatibleCopy') : t('codeViewer.action.createCompatibleCopy')}</span>
        </button>
      ) : null}
    </div>
  ) : null

  return (
    <FileViewerFrame
      filePath={file.path}
      headerActions={headerActions}
      tabs={[
        { key: 'preview', label: 'Preview' },
        { key: 'info', label: 'Info' },
      ]}
      activeTab={tab}
      onTabChange={setTab}
      metaItems={[
        { key: 'mime', content: file.mimeType },
        { key: 'size', content: formatBytes(file.byteLength) },
        { key: 'kind', content: fileKindLabel },
        { key: 'support', content: resolveSupportLevelLabel(t, support) },
      ]}
      actions={toolbarActions}
      focusBanner={supportBanner ? (
        <div className="code-viewer__focus-banner code-viewer__focus-banner--warning">
          <span>
            <strong>{supportBanner.title}</strong>
            {' '}
            {supportBanner.description}
          </span>
        </div>
      ) : null}
      statusBarItems={statusBarItems}
      loading={loading}
    >
      {tab === 'info' ? (
        <FileInfoPanel
          file={file}
          fileKind={file.openKind}
          workspacePath={workspacePath}
          onOpenInSystem={onOpenInSystem}
          extraRows={infoRows}
        />
      ) : previewSource ? (
        <div className="code-viewer__preview-shell code-viewer__preview-shell--centered">
          <div className="code-viewer__media-stack">
            {previewState === 'loading' ? (
              <div className="code-viewer__media-note code-viewer__media-note--info">
                <Loader2 size={15} className="code-viewer__state-spinner" />
                <div className="code-viewer__media-note-copy">
                  <strong>{t('codeViewer.preview.media.loading.title')}</strong>
                  <span>{t('codeViewer.preview.media.loading.description', { format: support.formatLabel })}</span>
                </div>
                <button type="button" className="code-viewer__state-action" onClick={playback.retry} disabled={playback.isRenewing}>
                  {t('codeViewer.action.retry')}
                </button>
              </div>
            ) : null}

            {failureMessage ? (
              <WorkbenchStatePanel
                icon={<AlertTriangle size={18} />}
                title={failureMessage.title}
                description={failureMessage.description}
                tone="warning"
                actions={(
                  <div className="code-viewer__state-actions">
                    <button type="button" className="code-viewer__state-action" onClick={playback.retry}>
                      <span>{t('codeViewer.action.retry')}</span>
                    </button>
                    {onOpenInSystem ? (
                      <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
                        <span>{t('codeViewer.action.openExternal')}</span>
                      </button>
                    ) : null}
                    {showTranscriptAction ? (
                      <button
                        type="button"
                        className="code-viewer__state-action"
                        onClick={() => void handleTranscribeMedia()}
                        disabled={transcribing}
                      >
                        <span>{transcribing ? t('codeViewer.action.transcribingMedia') : t('codeViewer.action.transcribeMedia')}</span>
                      </button>
                    ) : null}
                    {showKeyframeAction ? (
                      <button
                        type="button"
                        className="code-viewer__state-action"
                        onClick={() => void handleExtractKeyframes()}
                        disabled={extractingKeyframes}
                      >
                        <span>{extractingKeyframes ? t('codeViewer.action.extractingKeyframes') : t('codeViewer.action.extractKeyframes')}</span>
                      </button>
                    ) : null}
                    {showCompatibleCopyAction ? (
                      <button
                        type="button"
                        className="code-viewer__state-action"
                        onClick={() => void handleCreateCompatibleCopy()}
                        disabled={transcoding}
                      >
                        <span>{transcoding ? t('codeViewer.action.creatingCompatibleCopy') : t('codeViewer.action.createCompatibleCopy')}</span>
                      </button>
                    ) : null}
                  </div>
                )}
                footnote={failureMessage.footnote}
              />
            ) : file.openKind === 'audio' ? (
              <audio
                key={playback.key}
                {...playback.events}
                className="code-viewer__media-player"
                controls
                preload="metadata"
                src={previewSource}
                onLoadedMetadata={captureRuntimeMetadata}
              >
                {t('codeViewer.preview.audioFallback')}
              </audio>
            ) : (
              <video
                key={playback.key}
                {...playback.events}
                className="code-viewer__video-preview"
                controls
                preload="metadata"
                src={previewSource}
                onLoadedMetadata={captureRuntimeMetadata}
              />
            )}
          </div>
        </div>
      ) : (
        <div className="code-viewer__preview-shell">
          <WorkbenchStatePanel
            icon={<AlertTriangle size={18} />}
            title={t('codeViewer.preview.unavailable.title')}
            description={t('codeViewer.preview.unavailable.description')}
            tone="warning"
          />
        </div>
      )}
    </FileViewerFrame>
  )
}
