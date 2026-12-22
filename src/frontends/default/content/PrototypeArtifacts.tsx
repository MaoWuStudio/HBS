// SPDX-License-Identifier: MPL-2.0
import { contextMenuAnchor, isContextMenuKey } from '@/components/ui/ActionMenu'
import type { PopupAnchor } from '@/components/ui/AnchoredPopup'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type SyntheticEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { sceneFormat } from '@shared/workspace/scenePreview'
import { ScenePreview, type SceneViewState } from './ScenePreview'
import { MediaEditDialog } from './MediaEditDialog'
import type { PrototypeMessageBlock } from '../chat/prototypeMessageProjection'
import { MediaFilmstrip, SessionMediaIndex, useTurnMediaGallery } from './TurnMediaGallery'
import { focusOnPointerDownWithoutScroll } from '@/lib/localScrollAlignment'
import type { ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import {
  buildWorkspaceImageCacheKey,
  getCachedWorkspaceImagePreview,
  invalidateWorkspaceImagePreviewByKey,
  loadCachedWorkspaceImagePreview,
} from '@/features/chat/attachments/workspaceImagePreviewCache'
import { buildWorkspaceImageLightboxItem } from '@/features/chat/attachments/workspaceImageLightboxBridge'
import { classifyPlayableMediaKind, type PlayableMediaKind } from '@/features/chat/attachments/mediaClassification'
import type { WorkbenchMediaLightboxItem } from '@/features/chat/attachments/WorkbenchMediaLightbox'
import { formatMediaDuration, resolveInlinePreviewSource } from '@/features/files/components/fileViewerFormatting'
import { resolveRegisteredWorkspaceSystemPathRequest } from '@/features/workspace/workspaceSystemPathRequest'
import { useFileIconMode } from '@/features/content/fileIconPreferences'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { useWorkbenchStore } from '@/store'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { artifactFileContext, matchesDelivery, locationLabel, openDeliverySide, type DeliveryIdentity } from '@/features/chat/attachments/deliveryPlayback'
import { videoReview } from '@/features/chat/attachments/FrameReview'
import { DeliveryPlayer } from './DeliveryPlayer'
import { useGenerationAction } from './GenerationDetails'
import { ArtifactsTemplate, type ArtifactsTemplateValues } from '../templates/ArtifactsTemplate'
import '../templates/ArtifactsTemplate.css'
import { FileLinkTemplate } from '../templates/FileLinkTemplate'
import { useWorkbenchFileActions, WorkbenchFileActionLayer } from '../workbench/WorkbenchFileActions'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { PrototypeFileIcon } from './PrototypeFileIcon'
import { usePrototypeText, type PrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'

const ARTIFACT_CARD_WIDTH = 132
const ARTIFACT_CARD_GAP = 8
// 默认阅读宽度 760px 扣去左右各 24px 内边距后净宽 712px，单行稳定容纳 5 格（5×132 + 4×8 = 692px）。
const DEFAULT_SINGLE_ROW_SLOTS = 5

function resolveArtifactRowSlotCapacity(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return DEFAULT_SINGLE_ROW_SLOTS
  return Math.max(2, Math.floor((width + ARTIFACT_CARD_GAP) / (ARTIFACT_CARD_WIDTH + ARTIFACT_CARD_GAP)))
}

type ResolvedArtifactItem = {
  artifact: ChatDeliveredArtifact
  source: ChatAttachmentSource | null
  posterSource: ChatAttachmentSource | null
  mediaKind: PlayableMediaKind | null
  previewKey: string
  cacheKey: string
  posterCacheKey: string
}

function metadata(artifact: ChatDeliveredArtifact, uiText: PrototypeText) {
  if (artifact.kind === 'web') return new URL(artifact.path).host
  const delivery = artifact.generation?.kind === 'image' ? artifact.generation.result : undefined
  return [
    delivery?.partial && uiText('部分交付'),
    delivery?.files && delivery.expected && delivery.mimeType === 'application/zip' && delivery.files.length + ' / ' + delivery.expected,
    delivery?.recovered && uiText('已从本地恢复'),
    artifact.durationSec !== undefined ? formatMediaDuration(artifact.durationSec) : null,
    artifact.byteLength === undefined ? null : artifact.byteLength < 1024 ? `${artifact.byteLength} B` : `${(artifact.byteLength / 1024).toFixed(1)} KB`,
    artifact.lineCount === undefined ? null : artifact.lineCount === 1 ? uiText('1 行') : uiText('{{count}} 行', { count: artifact.lineCount }),
    artifact.markers && artifact.markers.length > 0 ? uiText('{{count}} 个标记', { count: artifact.markers.length }) : null,
  ].filter(Boolean).join(' · ')
}

function resolveArtifactItems(
  artifacts: readonly ChatDeliveredArtifact[],
  workspaceRoot: string | undefined,
  workspaces: readonly { path: string }[],
  worktrees: Record<string, { path: string }>,
): ResolvedArtifactItem[] {
  return artifacts.map((artifact) => {
    const capturedRoot = artifact.workspacePath || workspaceRoot
    const captured = capturedRoot ? resolveRegisteredWorkspaceSystemPathRequest([{ path: capturedRoot }], artifact.path) : null
    const target = artifact.kind === 'web' ? null : captured
      ?? resolveRegisteredWorkspaceSystemPathRequest([...workspaces, ...Object.values(worktrees)], artifact.path)
    const source: ChatAttachmentSource | null = target ? { workspacePath: target.folderPath, relativePath: target.relativePath } : null
    const posterCaptured = artifact.posterPath && capturedRoot
      ? resolveRegisteredWorkspaceSystemPathRequest([{ path: capturedRoot }], artifact.posterPath)
      : null
    const posterTarget = !artifact.posterPath
      ? null
      : posterCaptured ?? resolveRegisteredWorkspaceSystemPathRequest([...workspaces, ...Object.values(worktrees)], artifact.posterPath)
    const posterSource: ChatAttachmentSource | null = posterTarget
      ? { workspacePath: posterTarget.folderPath, relativePath: posterTarget.relativePath }
      : null
    const mediaKind: PlayableMediaKind | null = artifact.kind === 'web'
      ? null
      : artifact.kind === 'image'
        ? 'image'
        : artifact.kind === 'video'
          ? 'video'
          : artifact.kind === 'audio'
            ? 'audio'
            : classifyPlayableMediaKind({ name: artifact.name, mimeType: artifact.mimeType })
    const cacheKey = source && mediaKind === 'image'
      ? buildWorkspaceImageCacheKey(source.workspacePath, source.relativePath, artifact.revision)
      : ''
    const posterCacheKey = posterSource
      ? buildWorkspaceImageCacheKey(posterSource.workspacePath, posterSource.relativePath, artifact.posterRevision)
      : ''
    return {
      artifact,
      source,
      posterSource,
      mediaKind,
      previewKey: JSON.stringify([artifact.id, artifact.path, capturedRoot, artifact.revision]),
      cacheKey,
      posterCacheKey,
    }
  })
}

function menuTarget(sessionId?: string) {
  if (!sessionId) return undefined
  return { scope: (useWorkbenchStore.getState().currentSessionId === sessionId ? 'main' : 'side') as 'main' | 'side', sessionId }
}

async function inspectArtifactFile(item: ResolvedArtifactItem, sessionId?: string) {
  if (!item.source) return 'unregistered' as const
  if (!window.workbench?.getChatFileMetadata) return 'ready' as const
  try {
    const file = await window.workbench.getChatFileMetadata(item.source, artifactFileContext(item.source, sessionId) ?? undefined)
    if (!file) return 'missing' as const
    const deliveryRevision = item.artifact.revision
    if (file.revision && deliveryRevision && file.revision !== deliveryRevision) return 'changed' as const
    return 'ready' as const
  } catch {
    return 'unavailable' as const
  }
}

function useArtifactFileActions(sessionId?: string) {
  const { t } = useI18n()
  const files = useWorkbenchFileActions()
  const generation = useGenerationAction()
  const layer = useContext(WorkbenchFileActionLayer)
  const { confirm, notify } = usePrototypeUi()
  const openSelectedFile = async (item: ResolvedArtifactItem) => {
    const open = window.workbench?.openSelectedDeliveredFile
    if (!open) { notify(t('prototype.chat.artifactUnavailable', { path: item.artifact.path }), 'info'); return }
    try {
      const result = await open(item.artifact.path)
      if (!result.ok && result.message !== 'cancelled') {
        notify(t(result.message === 'selection-mismatch' ? 'prototype.chat.artifactPickMismatch'
          : result.message === 'path-not-found' ? 'prototype.chat.artifactMissing' : 'prototype.chat.artifactUnavailable', { path: item.artifact.path }), 'info')
      }
    } catch { notify(t('prototype.chat.artifactUnavailable', { path: item.artifact.path }), 'info') }
  }
  const ready = async (item: ResolvedArtifactItem, allowSelection: boolean) => {
    const status = await inspectArtifactFile(item, sessionId)
    if (status === 'ready') return status
    if (status === 'changed') {
      if (await confirm({
        title: t('prototype.chat.artifactChanged'),
        body: t('prototype.chat.artifactChangedDetail', { path: item.artifact.path }),
        label: t(allowSelection ? 'prototype.chat.artifactOpenCurrent' : 'prototype.chat.artifactUseCurrent'),
        ...(layer ? { zIndex: layer.menuZIndex + 2 } : {}),
      })) return status
    } else if (status === 'unregistered' && allowSelection) {
      await openSelectedFile(item)
    } else {
      notify(t(status === 'missing' ? 'prototype.chat.artifactMissing' : 'prototype.chat.artifactUnavailable', { path: item.artifact.path }), 'info')
    }
    return null
  }
  const open = async (item: ResolvedArtifactItem, preview?: () => boolean) => {
    if (item.artifact.kind === 'web') {
      await openPreferredBrowserLink({ url: item.artifact.path, sessionId }).catch((failure) => notify(String(failure), 'error'))
      return
    }
    const status = await ready(item, true)
    if (status && item.source && (status !== 'ready' || !preview?.())) files.openFile(item.source)
  }
  const menu = (item: ResolvedArtifactItem, anchor: PopupAnchor) => {
    const action = generation(item.artifact)
    if (item.source) files.openMenu(item.source, anchor, {
      target: menuTarget(sessionId),
      ...(action && { extra: [action] }),
      beforeAction: async () => Boolean(await ready(item, false)),
    })
  }
  return { open, menu, files, ready, generation }
}

export const ArtifactTurnContext = createContext<{
  sessionId?: string
  group: readonly ChatDeliveredArtifact[]
  scope: 'main' | 'side'
  readOnly: boolean
  visible: boolean
} | null>(null)

function isPlayer(item: ResolvedArtifactItem) {
  return item.mediaKind === 'video' || item.mediaKind === 'audio'
}

async function loadDeliveredMedia(item: ResolvedArtifactItem, sessionId?: string) {
  const source = item.source
  if (!source || !window.workbench?.readWorkspaceFile) return null
  const context = artifactFileContext(source, sessionId)
  const metadata = await window.workbench.getChatFileMetadata?.(source, context ?? undefined)
  if (typeof window.workbench.getChatFileMetadata === 'function' && !metadata) return null
  const revision = item.artifact.revision ?? metadata?.revision ?? ''
  if (revision && metadata && metadata.revision !== revision) return null
  const file = await window.workbench.readWorkspaceFile(source.workspacePath, source.relativePath, context)
  const url = resolveInlinePreviewSource(file)
  if (!url) return null
  const identity = { source, sessionId, artifactId: item.artifact.id, revision }
  if (metadata && !await matchesDelivery(identity)) return null
  return { url, identity }
}

function useMediaActions(sessionId: string | undefined, target: import('@/features/chat/composer/composerInsertion').ComposerInsertionTarget | undefined, readOnly: boolean,
  openFile: (source: ChatAttachmentSource) => void, previews?: Record<string, string>, posters?: Record<string,string>,
  handleArtifactPreviewError?: (entry: ResolvedArtifactItem) => void) {
  const { notify } = usePrototypeUi()
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const sceneViews = useMemo(() => new Map<string, SceneViewState>(), [sessionId])
  const viewFor = (item: ResolvedArtifactItem) => {
    const view = sceneViews.get(item.previewKey) ?? {}
    sceneViews.set(item.previewKey, view)
    return view
  }
  const validate = async (id: DeliveryIdentity) => {
    if (await matchesDelivery(id)) return true
    notify(t('prototype.chat.artifactPreviewExpired'), 'info')
    return false
  }
  const quote = (entry: ResolvedArtifactItem, id: DeliveryIdentity, startSec: number, endSec?: number) => {
    if (!id.source || !id.revision) { notify(t('prototype.chat.artifactPreviewExpired'), 'info'); return }
    const media = { artifactId: id.artifactId, revision: id.revision, kind: entry.mediaKind === 'video' ? 'video' as const : 'audio' as const, startSec, ...(endSec !== undefined ? { endSec } : {}) }
    insertComposerReference({ kind: 'quote', quote: {
      sourceRole: 'assistant', scope: 'selection', source: { ...id.source, media }, sourceLabel: entry.artifact.name,
      text: uiText('媒体定位 · {{file}} · {{time}}', { file: entry.artifact.name, time: locationLabel(media) }),
    } }, target)
  }
  const attachFrame = (item: ResolvedArtifactItem, png: string, at: number) => insertComposerReference({ kind: 'attachment', attachment: {
    type: 'image', mimeType: 'image/png', name: item.artifact.name + '-' + at.toFixed(3) + 's.png', content: png, preview: 'data:image/png;base64,' + png,
  } }, target)
  const openCopy = (item: ResolvedArtifactItem, relativePath: string) => {
    if (item.source) openFile({ workspacePath: item.source.workspacePath, relativePath })
  }
  const toGalleryItem = (entry: ResolvedArtifactItem): WorkbenchMediaLightboxItem => {
    const source = entry.source
    if (source && sceneFormat(entry.artifact.path) && !isPlayer(entry)) {
      const viewState = viewFor(entry)
      return {
        id: entry.previewKey, name: entry.artifact.name, kind: 'scene', workspaceSource: source,
        byteLength: entry.artifact.byteLength,
        posterUrl: viewState.thumbnail,
        renderScene: onThumbnail => <ScenePreview onThumbnail={onThumbnail} key={entry.previewKey} source={source} revision={entry.artifact.revision}
          viewState={viewState} surface="dialog" target={target ?? { scope: 'main', sessionId }}
          readOnly={readOnly} visible />,
      }
    }
    if (entry.mediaKind === 'image') {
      const img = buildWorkspaceImageLightboxItem({
        id: entry.previewKey,
        artifact: entry.artifact,
        source: entry.source,
        previewUrl: previews?.[entry.previewKey],
        onPreviewError: () => {
          handleArtifactPreviewError?.(entry)
          notify(t('prototype.chat.artifactPreviewExpired'), 'info')
        },
        composerTarget: target,
        onNotifyError: (msg) => notify(msg, 'error'),
      })
      if (img.src) return img
      return {
        ...img, validateDelivery: validate, loadDelivery: () => loadDeliveredMedia(entry, sessionId),
        onAnnotate: undefined, onQuoteToComposer: undefined, onOpenInCanvas: undefined,
      }
    }
    return {
      id: entry.previewKey,
      kind: entry.mediaKind === 'audio' ? 'audio' : 'video',
      name: entry.artifact.name,
      validateDelivery: validate,
      loadDelivery: () => loadDeliveredMedia(entry, sessionId),
      ...(!readOnly ? {
        onQuoteToComposer: (range, identity) => {
          if (identity && range) void validate(identity).then(ok => { if (ok) quote(entry, identity, range.startSec, range.endSec) })
        },
        reviewFrame: videoReview(entry.artifact.name, target),
        onCaptureFrame: (png, time) => attachFrame(entry, png, time),
        renderMediaEditor: typeof window.workbench?.editWorkspaceMediaCopy === 'function'
          ? props => <MediaEditDialog {...props} video={entry.mediaKind === 'video'} open={path => {
            props.dismissGallery()
            openCopy(entry, path)
          }} /> : undefined,
      } : {}),
      ...(posters?.[entry.previewKey] ? { posterUrl: posters[entry.previewKey] } : {}),
      ...(entry.artifact.durationSec !== undefined ? { durationSec: entry.artifact.durationSec } : {}),
      ...(entry.artifact.markers?.length ? { markers: entry.artifact.markers } : {}),
      mimeType: entry.artifact.mimeType,
      byteLength: entry.artifact.byteLength,
      workspaceSource: entry.source ?? undefined,
    }
  }
  return { toGalleryItem, viewFor, validate, quote, attachFrame, openCopy }
}

/** Index the loaded transcript on demand, independently of virtualized rows. */
export function SessionMediaProvider({ blocks, sessionId, scope, readOnly, children }: {
  blocks: readonly PrototypeMessageBlock[]; sessionId: string | null; scope: 'main' | 'side'; readOnly: boolean; children: ReactNode
}) {
  const { toGalleryItem } = useMediaActions(sessionId ?? undefined, { scope, sessionId: sessionId ?? undefined }, readOnly,
    source => useWorkbenchStore.getState().openWorkbenchSurface('files', { workspacePath: source.workspacePath, path: source.relativePath }))
  const current = useRef<() => WorkbenchMediaLightboxItem[]>(() => [])
  useLayoutEffect(() => {
    current.current = () => {
      const state = useWorkbenchStore.getState()
      const items = new Map<string,WorkbenchMediaLightboxItem>()
      for (const row of blocks) {
        if (row.block.kind !== 'reply') continue
        const entries = row.deliveries.length ? row.deliveries.flatMap(d => d.artifacts.map(artifact => ({
          ...artifact, workspacePath: artifact.workspacePath || row.bound.get(d.messageId),
        }))) : row.artifacts
        for (const entry of resolveArtifactItems(entries, row.bound.get(row.last.id), state.workspaces, state.sessionWorktrees)) {
          if (!entry.source || (!entry.mediaKind && !sceneFormat(entry.artifact.path))) continue
          items.set(entry.previewKey, toGalleryItem(entry))
        }
      }
      return [...items.values()]
    }
  })
  const getItems = useCallback(() => current.current(), [])
  return <SessionMediaIndex.Provider value={sessionId ? getItems : null}>{children}</SessionMediaIndex.Provider>
}

/** The delivery DC cards and full-list state, from actual settled deliver_artifact results. */
export function PrototypeArtifacts({ artifacts, workspaceRoot, sessionId }: { artifacts: readonly ChatDeliveredArtifact[]; workspaceRoot?: string; sessionId?: string }) {
  const uiText = usePrototypeText()
  const rowRef = useRef<HTMLDivElement>(null)
  const [slotCapacity, setSlotCapacity] = useState(DEFAULT_SINGLE_ROW_SLOTS)
  const [selectedVideo, setSelectedVideo] = useState<string>()
  const [selectedScene, setSelectedScene] = useState<string>()
  const [, refreshThumbnail] = useState(0)
  const [hov, setHov] = useState('')
  const [all, setAll] = useState<{ left: number; top: number; bottom: number } | null>(null)
  const [previewState, setPreviewState] = useState<{ key: string; urls: Record<string, string>; posters: Record<string, string> } | null>(null)
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const mode = useFileIconMode()
  const { tip, notify } = usePrototypeUi()
  const { t } = useI18n()
  const fileActions = useArtifactFileActions(sessionId)
  const turn = useContext(ArtifactTurnContext)
  const target = turn ? { scope: turn.scope, sessionId } : menuTarget(sessionId)
  const [copies, setCopies] = useState<ReadonlyMap<string, ChatDeliveredArtifact>>(() => new Map())
  const withCopy = useCallback((entry: ChatDeliveredArtifact) =>
    copies.get(JSON.stringify([sessionId, entry.id, entry.path, entry.revision])) ?? entry, [copies, sessionId])
  const resolved = useMemo(() => resolveArtifactItems(artifacts.map(withCopy), workspaceRoot, workspaces, worktrees), [artifacts, withCopy, workspaceRoot, workspaces, worktrees])
  const scenes = useMemo(() => resolved.filter(item => item.source && sceneFormat(item.artifact.path) && !isPlayer(item)), [resolved])
  const items = useMemo(() => resolved.filter(item => !isPlayer(item) && !scenes.includes(item)), [resolved, scenes])
  const group = turn?.group
  const overflow = items.length > slotCapacity
  const visible = useMemo(
    () => (overflow ? items.slice(0, Math.max(0, slotCapacity - 1)) : items),
    [items, overflow, slotCapacity],
  )
  const allOpen = Boolean(all) && overflow
  const previewItems = useMemo(() => [...visible, ...resolved.filter(item => isPlayer(item) || sceneFormat(item.artifact.path))]
    .filter(item => item.cacheKey || item.posterSource), [visible, resolved])
  // Streamed reply projections can recreate all arrays without changing any
  // file. Dropping a video poster even for one commit makes Chromium repaint it.
  const previewKey = useMemo(() => JSON.stringify([sessionId, previewItems.map(item => [
    item.previewKey, item.mediaKind, item.source, item.posterSource, item.artifact.posterRevision,
  ])]), [sessionId, previewItems])
  const previews = previewState?.key === previewKey ? previewState.urls : undefined
  const posters = previewState?.key === previewKey ? previewState.posters : undefined
  useLayoutEffect(() => {
    const element = rowRef.current
    if (!element) return
    const measureWidth = () => element.getBoundingClientRect().width || element.clientWidth
    const updateWidth = (width: number) => {
      if (width > 0) setSlotCapacity(resolveArtifactRowSlotCapacity(width))
    }
    updateWidth(measureWidth())
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      const nextWidth = entry?.contentRect?.width ?? entry?.borderBoxSize?.[0]?.inlineSize ?? measureWidth()
      updateWidth(nextWidth)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [artifacts.length])
  useNativeSurfaceOverlay(allOpen, () => Array.from(document.querySelectorAll('[data-screen-label="产出物全列表"]')))
  useEffect(() => {
    if (!allOpen) return
    const outside = (event: globalThis.MouseEvent) => {
      if (!(event.target instanceof Element)) { setAll(null); return }
      if (event.target.closest('[data-screen-label="产出物全列表"]')) return
      if (rowRef.current && event.target.closest('[data-hbs-artifacts-more]') && rowRef.current.contains(event.target)) return
      setAll(null)
    }
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('[data-screen-label="产出物全列表"]')) return
      setAll(null)
    }
    const key = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') setAll(null) }
    document.addEventListener('mousedown', outside, true)
    document.addEventListener('keydown', key, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', outside, true)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [allOpen])
  useEffect(() => {
    let stale = false
    if (!previewItems.length) { setPreviewState(null); return }
    setPreviewState({ key: previewKey, urls: {}, posters: {} })
    void Promise.all(previewItems.map(async (item) => {
      if (item.posterSource && item.posterCacheKey) {
        try {
          const loadedPoster = getCachedWorkspaceImagePreview(item.posterCacheKey) ?? await loadCachedWorkspaceImagePreview({
            workspacePath: item.posterSource.workspacePath,
            relativePath: item.posterSource.relativePath,
            revision: item.artifact.posterRevision,
            expectedFileRevision: /^[a-f0-9]{64}$/u.test(item.artifact.posterRevision ?? '') ? item.artifact.posterRevision : undefined,
            context: artifactFileContext(item.posterSource, sessionId),
          })
          if (loadedPoster?.src && !stale) {
            setPreviewState(previous => previous?.key === previewKey
              ? { ...previous, posters: { ...previous.posters, [item.previewKey]: loadedPoster.src } } : previous)
          }
        } catch { /* Keep video/audio card when poster preview cannot be read. */ }
      }
      if (!item.source || item.mediaKind !== 'image') return
      const status = await inspectArtifactFile(item, sessionId)
      if (stale || status !== 'ready') {
        if (!stale && item.cacheKey) invalidateWorkspaceImagePreviewByKey(item.cacheKey)
        return
      }
      const source = item.source
      try {
        if (item.mediaKind === 'image' && item.cacheKey) {
          const loaded = getCachedWorkspaceImagePreview(item.cacheKey) ?? await loadCachedWorkspaceImagePreview({
            workspacePath: source.workspacePath, relativePath: source.relativePath, revision: item.artifact.revision,
            expectedFileRevision: /^[a-f0-9]{64}$/u.test(item.artifact.revision ?? '') ? item.artifact.revision : undefined,
            context: artifactFileContext(source, sessionId),
          })
          if (loaded?.src && !stale) setPreviewState(previous => previous?.key === previewKey
            ? { ...previous, urls: { ...previous.urls, [item.previewKey]: loaded.src } } : previous)
          return
        }
      } catch { /* Keep the file card and its real open action when a preview cannot be read. */ }
    }))
    return () => { stale = true }
  }, [previewKey])
  const resolveItemPreview = (item: ResolvedArtifactItem): string | undefined =>
    previews?.[item.previewKey]
  const resolveItemPoster = (item: ResolvedArtifactItem): string | undefined =>
    posters?.[item.previewKey]
  const handleArtifactPreviewError = useCallback((entry: ResolvedArtifactItem) => {
    if (entry.cacheKey) invalidateWorkspaceImagePreviewByKey(entry.cacheKey)
    setPreviewState(previous => {
      if (!previous?.urls[entry.previewKey]) return previous
      const urls = { ...previous.urls }
      delete urls[entry.previewKey]
      return { ...previous, urls }
    })
  }, [])
  const { toGalleryItem, viewFor, validate, quote, attachFrame, openCopy } = useMediaActions(
    sessionId, target, !!turn?.readOnly, fileActions.files.openFile, previews, posters, handleArtifactPreviewError)
  const gallery = useTurnMediaGallery(includePeers => {
    const peers = includePeers && group ? resolveArtifactItems(group.map(withCopy), workspaceRoot, workspaces, worktrees) : []
    // The generated image gallery contributes its own history-backed images.
    return [...peers.filter(item => isPlayer(item) || sceneFormat(item.artifact.path)), ...resolved]
      .filter(item => item.source && (isPlayer(item) || sceneFormat(item.artifact.path) || item.mediaKind === 'image' && previews?.[item.previewKey]))
      .map(toGalleryItem)
  }, uiText('图片产出物预览'))
  const open = (item: ResolvedArtifactItem) => {
    setAll(null)
    void fileActions.open(item, () => gallery.open(item.previewKey))
  }
  const keyOpen = (event: KeyboardEvent<HTMLElement>, item: ResolvedArtifactItem) => {
    if (event.target !== event.currentTarget) return
    if (item.source && isContextMenuKey(event)) { event.preventDefault(); fileActions.menu(item, event.currentTarget) }
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(item) }
  }
  const cards: NonNullable<ArtifactsTemplateValues['cards']> = visible.map((item) => {
    const artifact = item.artifact, active = hov === artifact.id
    const info = metadata(artifact, uiText)
    return {
      path: artifact.path,
      aria: `${artifact.name}${info ? ` · ${info}` : ''}`,
      click: () => open(item),
      context: (event: MouseEvent<HTMLElement>) => {
        if (!item.source) return
        event.preventDefault()
        fileActions.menu(item, contextMenuAnchor(event, event.currentTarget))
      },
      keydown: (event: KeyboardEvent<HTMLElement>) => keyOpen(event, item),
      enter: () => setHov(artifact.id),
      leave: () => setHov(''),
      bd: active ? 'var(--border-strong)' : 'var(--border-subtle)',
      shadow: active ? 'var(--shadow-pop)' : 'none',
      isText: artifact.kind === 'md' || artifact.kind === 'doc',
      isImage: item.mediaKind === 'image',
      previewUrl: resolveItemPreview(item),
      previewError: () => handleArtifactPreviewError(item),
      isWeb: artifact.kind === 'web',
      isFile: artifact.kind === 'file',
      notWeb: artifact.kind !== 'web',
      name: artifact.name,
      meta: info,
      moreOn: active && Boolean(item.source),
      more: (event: SyntheticEvent<HTMLElement>) => {
        event.preventDefault()
        event.stopPropagation()
        if (item.source) void fileActions.menu(item, event.currentTarget)
      },
    }
  })
  const allHeight = Math.min(window.innerHeight - 16, items.length * 30 + 16)
  const values: ArtifactsTemplateValues = {
    mode,
    cards,
    plusOn: overflow,
    plusExpanded: allOpen,
    plusLabel: uiText('查看全部 {{count}} 项', { count: items.length }),
    plusAria: uiText('查看全部 {{count}} 个产出物', { count: items.length }),
    plusClick: (event) => {
      const rect = event.currentTarget.getBoundingClientRect()
      setAll((previous) => (previous && overflow ? null : rect))
    },
    allOn: allOpen,
    allLeft: all ? Math.max(8, Math.min(all.left, window.innerWidth - 312)) : 0,
    allTop: all ? Math.max(8, Math.min(all.bottom + 6, window.innerHeight - allHeight - 8)) : 0,
    allItems: items.map((item) => ({ path: item.artifact.path, notWeb: item.artifact.kind !== 'web', isWeb: item.artifact.kind === 'web', name: item.artifact.name, meta: metadata(item.artifact, uiText), open: () => open(item) })),
  }
  const slots = { FileIcon: (props: { path?: unknown; size?: unknown }) => <PrototypeFileIcon {...props} />, FileLink: (props: { path?: unknown; onOpen?: unknown }) => {
    const item = items.find((candidate) => candidate.artifact.path === props.path)
    if (!item) return null
    const tooltip = tip(item.artifact.path)
    return <FileLinkTemplate values={{ path: item.artifact.path, aria: item.artifact.name, label: item.artifact.name, fs: '11.5px', color: 'var(--text-secondary)', ico: 11, mode, click: () => { tooltip.leave(); open(item) }, context: (event: MouseEvent<HTMLElement>) => { if (!item.source) return; event.preventDefault(); tooltip.leave(); void fileActions.menu(item, contextMenuAnchor(event, event.currentTarget)) }, keydown: (event: KeyboardEvent<HTMLElement>) => keyOpen(event, item), tipEnter: tooltip.enter, tipLeave: tooltip.leave }} slots={{ FileIcon: (props) => <PrototypeFileIcon {...props} /> }} />
  } }
  if (!artifacts.length) return null
  const players = resolved.filter(isPlayer)
  const groupVideos = players.length > 1 && players.every(item => item.mediaKind === 'video')
  const sceneIndex = Math.max(0, scenes.findIndex(item => item.previewKey === selectedScene))
  const videoIndex = Math.max(0, players.findIndex(item => item.previewKey === selectedVideo))
  const filmstrip = (entries: ResolvedArtifactItem[], selected: number, isScene: boolean) =>
    <MediaFilmstrip label={isScene ? t('messageList.toolActivity.model3d') : uiText('视频')} selected={selected}>
      {entries.map((item, index) => {
        const poster = (isScene && viewFor(item).thumbnail) || resolveItemPoster(item)
        return <button key={item.previewKey} type="button" role="tab" className="hbs-img-gen-thumb-btn"
          aria-selected={selected === index} tabIndex={selected === index ? 0 : -1}
          aria-label={`${index + 1}. ${item.artifact.name}`} data-hbs-tooltip={isScene ? item.artifact.path : item.artifact.name}
          onMouseDown={focusOnPointerDownWithoutScroll}
          onClick={() => (isScene ? setSelectedScene : setSelectedVideo)(item.previewKey)} onDoubleClick={() => open(item)}
          onContextMenu={event => {
            if (!item.source) return
            event.preventDefault()
            fileActions.menu(item, contextMenuAnchor(event, event.currentTarget))
          }}
          onKeyDown={event => { if (item.source && isContextMenuKey(event)) { event.preventDefault(); fileActions.menu(item, event.currentTarget) } }}
        >
          {poster ? <img alt="" className="hbs-img-gen-thumb-img" loading="lazy" src={poster} />
            : <span className="hbs-img-gen-thumb-index" aria-hidden="true">{index + 1}</span>}
        </button>
      })}
    </MediaFilmstrip>
  const renderScene = (item: ResolvedArtifactItem) =>
    <ScenePreview key={JSON.stringify([sessionId, item.previewKey])} source={item.source!}
      revision={item.artifact.revision} target={target ?? { scope: 'main', sessionId }} visible={!gallery.active && (turn?.visible ?? true)}
      viewState={viewFor(item)} onExpand={() => gallery.open(item.previewKey)}
      onThumbnail={scenes.length > 1 ? () => refreshThumbnail(count => count + 1) : undefined}
      readOnly={turn?.readOnly} onSide={() => { void fileActions.open(item) }} onFiles={button => fileActions.menu(item, button)} />
  const renderPlayer = (item: ResolvedArtifactItem) => <DeliveryPlayer key={JSON.stringify([sessionId, item.previewKey])}
        generation={fileActions.generation(item.artifact)}
        video={item.mediaKind === 'video'} visible={turn?.visible ?? true}
        name={item.artifact.name} durationHint={item.artifact.durationSec} poster={resolveItemPoster(item)}
        load={() => loadDeliveredMedia(item, sessionId)} validate={validate}
        openEditedCopy={!turn?.readOnly && item.source && typeof window.workbench?.editWorkspaceMediaCopy === 'function'
          ? relativePath => openCopy(item, relativePath) : undefined}
        quote={turn?.readOnly ? undefined : (id, start, end) => quote(item, id, start, end)}
        reviewFrame={turn?.readOnly ? undefined : videoReview(item.artifact.name, target)}
        attach={turn?.readOnly ? undefined : (png, at) => attachFrame(item, png, at)}
        createCopy={item.source && typeof window.workbench?.transcodeWorkspaceMediaCompatibleCopy === 'function' ? async () => {
          const { artifact, source } = item
          if (!source || await fileActions.ready(item, false) !== 'ready') return
          const context = artifactFileContext(source, sessionId)
          const result = await window.workbench.transcodeWorkspaceMediaCompatibleCopy(source.workspacePath, source.relativePath, context ?? undefined)
          if (!result.ok || !result.outputRelativePath) throw new Error(result.message || t('codeViewer.toast.compatibleCopyUnavailable'))
          const copy = { ...source, relativePath: result.outputRelativePath }
          const meta = await window.workbench.getChatFileMetadata(copy, context ?? undefined)
          if (!meta?.revision) throw new Error(t('prototype.chat.artifactPreviewExpired'))
          const original = artifacts.find(entry => entry.id === artifact.id) ?? artifact
          const key = JSON.stringify([sessionId, original.id, original.path, original.revision])
          setCopies(previous => new Map(previous).set(key, {
            id: artifact.id, name: meta.name, revision: meta.revision, workspacePath: copy.workspacePath,
            path: copy.workspacePath.replace(/[\\/]$/u, '') + '/' + copy.relativePath,
            kind: item.mediaKind === 'video' ? 'video' : 'audio', byteLength: meta.byteLength,
            mimeType: meta.mimeType, markers: artifact.markers,
          }))
        } : undefined}
        expand={() => open(item)}
        openSide={id => {
          void fileActions.open(item, () => {
            if (!id?.source) return false
            openDeliverySide(id, () => fileActions.files.openFile(id.source))
            return true
          })
        }}
        fileAction={async action => {
          const source = item.source
          if (!source) { await fileActions.open(item); return }
          if (!await fileActions.ready(item, false)) return
          if (action !== 'reveal') await fileActions.files.external(source, action === 'default' ? undefined : action)
          else try {
            const result = await window.workbench.revealPathInSystem({ folderPath: source.workspacePath, relativePath: source.relativePath })
            if (!result.ok) notify(result.message || uiText('文件操作未完成。'), 'error')
          } catch (error) { notify(String(error), 'error') }
        }} />
  return <>
    <div ref={rowRef} style={{ width: '100%', minWidth: 0, display: 'grid', gap: 10 }}>
      {scenes.length > 1 ? <div className="hbs-img-gen-gallery" data-hbs-scene-gallery="">
        {renderScene(scenes[sceneIndex]!)}
        {filmstrip(scenes, sceneIndex, true)}
      </div> : scenes.map(renderScene)}
      {groupVideos ? <div className="hbs-img-gen-gallery" data-hbs-video-gallery="">
        {renderPlayer(players[videoIndex]!)}
        {filmstrip(players, videoIndex, false)}
      </div> : players.map(renderPlayer)}
      {items.length > 0 && <ArtifactsTemplate values={{ ...values, allOn: false }} slots={slots} />}
    </div>
    {allOpen && createPortal(<ArtifactsTemplate values={{ ...values, cards: [], plusOn: false }} slots={slots} />, document.body)}
    {gallery.viewer}
  </>
}

/** 一轮两处及以上就地交付时，回复底部「本轮 N 项交付」展开后的轻量全列表，不重复铺预览卡或二次折叠。 */
export function PrototypeArtifactList({ artifacts, workspaceRoot, sessionId }: { artifacts: readonly ChatDeliveredArtifact[]; workspaceRoot?: string; sessionId?: string }) {
  const uiText = usePrototypeText()
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const mode = useFileIconMode()
  const fileActions = useArtifactFileActions(sessionId)
  const { tip } = usePrototypeUi()
  const items = useMemo(() => resolveArtifactItems(artifacts, workspaceRoot, workspaces, worktrees), [artifacts, workspaceRoot, workspaces, worktrees])
  const open = (item: ResolvedArtifactItem) => { void fileActions.open(item) }
  const keyOpen = (event: KeyboardEvent<HTMLElement>, item: ResolvedArtifactItem) => {
    if (event.target !== event.currentTarget) return
    if (item.source && isContextMenuKey(event)) { event.preventDefault(); fileActions.menu(item, event.currentTarget) }
    else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      open(item)
    }
  }
  if (!items.length) return null
  return <>
    {items.map((item, index) => {
      const info = metadata(item.artifact, uiText)
      const tooltip = tip(item.artifact.path)
      return (
        <div
          key={`${item.artifact.id}:${index}`}
          onClick={(event) => {
            if (event.defaultPrevented) return
            if (event.target instanceof Element && event.target.closest('button, a, [role="link"]')) return
            tooltip.leave()
            open(item)
          }}
          className="hbs-artifacts-3"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            minHeight: '26px',
            padding: '0 8px',
            marginLeft: '-8px',
            borderRadius: '7px',
            cursor: 'pointer',
          }}
        >
          {item.artifact.kind !== 'web' ? (
            <div style={{ display: 'flex', minWidth: 0, maxWidth: '70%' }}>
              <FileLinkTemplate
                values={{
                  path: item.artifact.path,
                  aria: item.artifact.name,
                  label: item.artifact.name,
                  fs: '11.5px',
                  color: 'var(--text-secondary)',
                  ico: 11,
                  mode,
                  click: () => { tooltip.leave(); open(item) },
                  context: (event: MouseEvent<HTMLElement>) => {
                    if (!item.source) return
                    event.preventDefault()
                    tooltip.leave()
                    void fileActions.menu(
                      item,
                      contextMenuAnchor(event, event.currentTarget),
                    )
                  },
                  keydown: (event: KeyboardEvent<HTMLElement>) => keyOpen(event, item),
                  tipEnter: tooltip.enter,
                  tipLeave: tooltip.leave,
                }}
                slots={{ FileIcon: (props) => <PrototypeFileIcon {...props} /> }}
              />
            </div>
          ) : (
            <button
              type="button"
              onClick={() => { tooltip.leave(); open(item) }}
              onMouseEnter={tooltip.enter}
              onMouseLeave={tooltip.leave}
              className="hbs-artifacts-4"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
                minWidth: 0,
                maxWidth: '70%',
                padding: '1.5px 6px',
                borderRadius: '5px',
                background: 'var(--code-bg)',
                cursor: 'pointer',
              }}
            >
              <svg
                aria-hidden="true"
                width="11"
                height="11"
                viewBox="0 0 24 24"
                fill="none"
                stroke="var(--text-tertiary)"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ flex: 'none' }}
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M3 12h18" />
                <path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18" />
              </svg>
              <span
                style={{
                  minWidth: 0,
                  fontSize: '11.5px',
                  color: 'var(--text-secondary)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {item.artifact.name}
              </span>
            </button>
          )}
          <span
            style={{
              flex: '1',
              minWidth: 0,
              textAlign: 'right',
              fontSize: '11px',
              color: 'var(--text-faint)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {info}
          </span>
        </div>
      )
    })}
  </>
}
