// SPDX-License-Identifier: MPL-2.0
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { fullImageBox, type ImageAnnotationTool } from '@/features/chat/attachments/imageAnnotationOps'
import {
  installToolbarRovingFallback,
  type WorkbenchLightboxStageEditorHeaderState,
} from '@/features/chat/attachments/WorkbenchLightboxImageStageEditor'
import '@/features/chat/attachments/WorkbenchMediaLightbox.css'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { useComposerDraftPersistence } from '@/features/chat/composer/composerDraftPersistence'
import type { PrototypeComposerDraft } from '@/features/chat/composer/prototypeComposerDraft'
import { usePrototypeComposerImageEditor } from '@/features/chat/composer/prototypeComposerImageEditor'
import type { ChatComposerDraft, ComposerQuote } from '@/features/chat/history/useChatHistoryRewindDraft'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import {
  computeEraseStrokesBounds,
  drawEraseMaskStrokes,
  type EraseBrushStroke,
} from './imageEraseMaskOverlay'
import {
  resolveImageCanvasAttachmentPayload,
  syncCanvasAssetsToComposerDraft,
  toCanvasSelectionAttachmentId,
  type ImageCanvasAsset,
  type ImageCanvasBackdropTone,
} from './imageCanvasState'

const LazyStageEditor = lazy(() =>
  import('@/features/chat/attachments/WorkbenchLightboxImageStageEditor').then((module) => ({
    default: module.WorkbenchLightboxImageStageEditor,
  })),
)

const MIN_FOCUS_SCALE = 0.1
const MAX_FOCUS_SCALE = 5

function clampScale(value: number): number {
  return Math.min(MAX_FOCUS_SCALE, Math.max(MIN_FOCUS_SCALE, value))
}

const AI_RESIZE_PRESETS: readonly { readonly ratio: string; readonly label: string }[] = [
  { ratio: '16:9', label: 'AI 扩展为 16:9 横屏' },
  { ratio: '9:16', label: 'AI 扩展为 9:16 竖屏' },
  { ratio: '1:1', label: 'AI 调整为 1:1 方图' },
  { ratio: '4:3', label: 'AI 调整为 4:3 画幅' },
  { ratio: '3:2', label: 'AI 调整为 3:2 画幅' },
]

export interface WorkbenchImageFocusEditorProps {
  readonly asset: ImageCanvasAsset
  readonly previewUrl?: string | undefined
  readonly sessionId: string | null
  readonly backdropTone: ImageCanvasBackdropTone
  readonly zoomOverride: number | null
  readonly onZoomChange: (zoom: number | null) => void
  readonly onEffectivePercentChange?: (percent: number) => void
  readonly initialToolRequest?: { readonly tool: ImageAnnotationTool; readonly nonce: number } | null
}

export function WorkbenchImageFocusEditor({
  asset,
  previewUrl,
  sessionId,
  backdropTone,
  zoomOverride,
  onZoomChange,
  onEffectivePercentChange,
  initialToolRequest,
}: WorkbenchImageFocusEditorProps) {
  const uiText = usePrototypeText()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const brushRangeId = useId()
  const resizeTriggerId = useId()
  const stageRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const eraseCanvasRef = useRef<HTMLCanvasElement>(null)
  const dockShellRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const resizeMenuRef = useRef<HTMLDivElement>(null)

  const draftDurable = useComposerDraftPersistence('main', sessionId)
  const replaceAttachments = useCallback(
    (next: ChatComposerDraft['attachments']) =>
      draftDurable.setDraft((current) => ({ ...current, attachments: next })),
    [draftDurable.setDraft],
  )
  const setQuotes = useCallback(
    (next: ComposerQuote[] | ((current: ComposerQuote[]) => ComposerQuote[])) =>
      draftDurable.setDraft((current) => ({
        ...current,
        quotes: typeof next === 'function' ? next(current.quotes) : next,
      })),
    [draftDurable.setDraft],
  )
  const draft = useMemo(
    () =>
      ({
        sessionId,
        visible: true,
        attachments: draftDurable.state.draft.attachments,
        quotes: draftDurable.state.draft.quotes,
        addToast,
        replaceAttachments,
        setQuotes,
      }) as unknown as PrototypeComposerDraft,
    [
      addToast,
      draftDurable.state.draft.attachments,
      draftDurable.state.draft.quotes,
      replaceAttachments,
      sessionId,
      setQuotes,
    ],
  )
  const imageEditor = usePrototypeComposerImageEditor(draft)

  const [stageBounds, setStageBounds] = useState<{ width: number; height: number }>({
    width: 640,
    height: 480,
  })
  const [naturalSize, setNaturalSize] = useState<{ key: string; width: number; height: number } | null>(null)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const panRef = useRef<{ pointerId: number; startX: number; startY: number; baseX: number; baseY: number } | null>(null)

  // Inline stage editor state (`标注` / `添加评论` / `裁剪`)
  const [inlineEdit, setInlineEdit] = useState<{
    attachmentId: string
    tool?: ImageAnnotationTool
    pinNumber?: number
    nonce: number
  } | null>(null)
  const [, setEditorHeader] = useState<WorkbenchLightboxStageEditorHeaderState | null>(null)

  // Inline Erase Brush state (`擦除`)
  const [eraseActive, setEraseActive] = useState(false)
  const [eraseRadius, setEraseRadius] = useState(28)
  const [eraseStrokes, setEraseStrokes] = useState<readonly EraseBrushStroke[]>([])
  const activeStrokeRef = useRef<{ pointerId: number; points: [number, number][] } | null>(null)

  // Resize menu state (`调整大小`)
  const [resizeMenuOpen, setResizeMenuOpen] = useState(false)

  // Reset per-asset state when switching focused asset
  useEffect(() => {
    setPan({ x: 0, y: 0 })
    setInlineEdit(null)
    setEraseActive(false)
    setEraseStrokes([])
    setResizeMenuOpen(false)
  }, [asset.key])

  useLayoutEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => {
      const rect = el.getBoundingClientRect()
      const safeW = Math.max(200, Math.round(rect.width - 40))
      const safeH = Math.max(160, Math.round(rect.height - 124))
      setStageBounds((prev) => (prev.width === safeW && prev.height === safeH ? prev : { width: safeW, height: safeH }))
    }
    measure()
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(measure)
      ro.observe(el)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  useEffect(() => {
    return installToolbarRovingFallback(toolbarRef.current)
  }, [eraseActive, inlineEdit])

  useEffect(() => {
    if (!resizeMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        event.target instanceof Element
        && (resizeMenuRef.current?.contains(event.target) || event.target.closest(`[id="${resizeTriggerId}"]`))
      ) {
        return
      }
      setResizeMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setResizeMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [resizeMenuOpen, resizeTriggerId])

  const stagedAttachmentId = toCanvasSelectionAttachmentId(asset.key)
  const stagedAttachment = useMemo(
    () => draftDurable.state.draft.attachments.find((item) => item.id === stagedAttachmentId) ?? null,
    [draftDurable.state.draft.attachments, stagedAttachmentId],
  )
  const previewEditSession = !inlineEdit && stagedAttachment
    ? imageEditor.getSessionFor(stagedAttachment.id)
    : null
  const previewPins = previewEditSession?.record
    ? previewEditSession.record.ops.filter((op) => op.t === 'pin' && previewEditSession.pinNumbers.has(op.n))
    : []
  const previewCropBox = previewEditSession?.record
    ? (previewEditSession.record.crop ?? fullImageBox(previewEditSession.record.width, previewEditSession.record.height))
    : null
  const effectivePreviewUrl =
    previewEditSession?.record && stagedAttachment?.preview ? stagedAttachment.preview : previewUrl
  const naturalSizeKey = `${asset.key}:${effectivePreviewUrl ?? ''}`

  const dims = naturalSize && naturalSize.key === naturalSizeKey ? naturalSize : null
  const fitScale = dims
    ? Math.min(1, stageBounds.width / Math.max(1, dims.width), stageBounds.height / Math.max(1, dims.height))
    : 1
  const effectiveScale = zoomOverride !== null ? clampScale(zoomOverride) : fitScale
  const displayWidth = dims ? Math.max(1, Math.round(dims.width * effectiveScale)) : Math.round(stageBounds.width * 0.78)
  const displayHeight = dims
    ? Math.max(1, Math.round(dims.height * effectiveScale))
    : Math.round(displayWidth / Math.max(0.5, asset.aspectRatioHint))

  useEffect(() => {
    onEffectivePercentChange?.(Math.round(effectiveScale * 100))
  }, [effectiveScale, onEffectivePercentChange])

  // Redraw erase mask strokes onto overlay canvas
  useEffect(() => {
    if (!eraseActive || !eraseCanvasRef.current || !dims) return
    const ctx = eraseCanvasRef.current.getContext('2d')
    if (!ctx) return
    drawEraseMaskStrokes(ctx, eraseStrokes, displayWidth, displayHeight, dims.width, dims.height)
  }, [dims, displayHeight, displayWidth, eraseActive, eraseStrokes])

  const ensureStagedAttachmentId = useCallback(async (): Promise<string | null> => {
    const targetId = toCanvasSelectionAttachmentId(asset.key)
    const existing = draftDurable.current().draft.attachments.find((item) => item.id === targetId)
    if (existing) return existing.id
    const payload = await resolveImageCanvasAttachmentPayload(asset, previewUrl)
    if (!payload) {
      addToast({ type: 'error', message: uiText('无法载入图片到对话草稿：{{name}}', { name: asset.title }) })
      return null
    }
    const { canvasSelectionId, ...rest } = payload
    const mimeType = rest.mimeType ?? 'image/png'
    const preview = rest.preview ?? (rest.content ? `data:${mimeType};base64,${rest.content}` : undefined)
    const size = rest.content
      ? Math.max(0, Math.floor((rest.content.length * 3) / 4) - (rest.content.endsWith('==') ? 2 : rest.content.endsWith('=') ? 1 : 0))
      : 0
    draftDurable.setDraft((current) => {
      if (current.attachments.some((item) => item.id === canvasSelectionId)) return current
      return {
        ...current,
        attachments: [
          ...current.attachments,
          {
            ...rest,
            id: canvasSelectionId,
            mimeType,
            size,
            ...(preview ? { preview } : {}),
          },
        ],
      }
    })
    return targetId
  }, [addToast, asset, draftDurable, previewUrl, uiText])

  const openInlineStageEditor = useCallback(
    async (tool?: ImageAnnotationTool, pinNumber?: number) => {
      setEraseActive(false)
      setResizeMenuOpen(false)
      setPan({ x: 0, y: 0 })
      onZoomChange(null)
      const attachmentId = await ensureStagedAttachmentId()
      if (!attachmentId) return
      setInlineEdit((prev) => ({
        attachmentId,
        tool,
        pinNumber,
        nonce: (prev?.nonce ?? 0) + 1,
      }))
    },
    [ensureStagedAttachmentId, onZoomChange],
  )

  const lastHandledNonceRef = useRef<number | null>(null)
  useEffect(() => {
    if (!initialToolRequest || initialToolRequest.nonce === lastHandledNonceRef.current) return
    lastHandledNonceRef.current = initialToolRequest.nonce
    void openInlineStageEditor(initialToolRequest.tool)
  }, [initialToolRequest, openInlineStageEditor])

  const handleRemoveBackground = async () => {
    setResizeMenuOpen(false)
    setEraseActive(false)
    await syncCanvasAssetsToComposerDraft({
      assets: [asset],
      previews: previewUrl ? { [asset.key]: previewUrl } : {},
      sessionId,
      scope: 'main',
    })
    insertComposerReference(
      {
        kind: 'quote',
        quote: {
          sourceRole: 'assistant',
          sourceLabel: asset.artifact.name || asset.title,
          scope: 'selection',
          text: uiText('移除背景 · 透明通道 (PNG)'),
          annotation: {
            id: `canvas-bg:${asset.key}`,
            note: uiText('请移除这张图片的背景，仅保留主体并输出透明背景 PNG（background: transparent），保持主体边缘与细节不变。'),
          },
        },
        defaultText: uiText('请将这张图片移除背景并输出为透明背景 PNG。'),
      },
      { scope: 'main', sessionId },
    )
    addToast({ type: 'info', message: uiText('已将去背任务放入对话输入框，确认后可直接发送。') })
  }

  const handleAiResizePreset = async (ratio: string, label: string) => {
    setResizeMenuOpen(false)
    setEraseActive(false)
    await syncCanvasAssetsToComposerDraft({
      assets: [asset],
      previews: previewUrl ? { [asset.key]: previewUrl } : {},
      sessionId,
      scope: 'main',
    })
    insertComposerReference(
      {
        kind: 'quote',
        quote: {
          sourceRole: 'assistant',
          sourceLabel: asset.artifact.name || asset.title,
          scope: 'selection',
          text: `${uiText('调整画幅')} · ${ratio}`,
          annotation: {
            id: `canvas-resize:${asset.key}`,
            note: uiText('请基于原图调整为 {{ratio}} 画幅构图，自然延展边缘环境并严格保持人物/主体外观一致。', { ratio }),
          },
        },
        defaultText: uiText('请将这张图片调整为 {{ratio}} 画幅构图，自然延伸背景并保持主体不变。', { ratio }),
      },
      { scope: 'main', sessionId },
    )
    addToast({ type: 'info', message: uiText('已准备「{{label}}」，可在输入框补充说明后发送。', { label: uiText(label) }) })
  }

  const handleConfirmErase = async () => {
    if (!dims || eraseStrokes.length === 0) {
      setEraseActive(false)
      return
    }
    const summary = computeEraseStrokesBounds(eraseStrokes, dims.width, dims.height)
    if (!summary) {
      setEraseActive(false)
      return
    }
    await syncCanvasAssetsToComposerDraft({
      assets: [asset],
      previews: previewUrl ? { [asset.key]: previewUrl } : {},
      sessionId,
      scope: 'main',
    })
    insertComposerReference(
      {
        kind: 'quote',
        quote: {
          sourceRole: 'assistant',
          sourceLabel: asset.artifact.name || asset.title,
          scope: 'selection',
          text: summary.anchorText,
          annotation: {
            id: `canvas-erase:${asset.key}`,
            note: uiText('请擦除该选区内的元素，并根据周围环境光影与纹理自然补全背景，保持其余主体与细节不变。'),
          },
        },
        defaultText: uiText('请擦除所选区域内的元素并自然补全背景，保持其余部分不变。'),
      },
      { scope: 'main', sessionId },
    )
    setEraseActive(false)
    setEraseStrokes([])
    addToast({ type: 'info', message: uiText('已将擦除选区放入对话输入框，可补充具体描述后发送。') })
  }

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (inlineEdit) return
    event.preventDefault()
    const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14
    const nextScale = clampScale(effectiveScale * factor)
    if (Math.abs(nextScale - effectiveScale) < 0.001) return
    const rect = event.currentTarget.getBoundingClientRect()
    const cursorX = event.clientX - (rect.left + rect.width / 2)
    const cursorY = event.clientY - (rect.top + rect.height / 2)
    const ratio = nextScale / effectiveScale
    setPan((prev) => ({
      x: cursorX - (cursorX - prev.x) * ratio,
      y: cursorY - (cursorY - prev.y) * ratio,
    }))
    onZoomChange(nextScale)
  }

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (inlineEdit || eraseActive) return
    if (event.button !== 0 && event.button !== 1) return
    if ((event.target as HTMLElement).closest('button, input, [role="toolbar"], [role="menu"]')) return
    event.currentTarget.setPointerCapture(event.pointerId)
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseX: pan.x,
      baseY: pan.y,
    }
    setPanning(true)
  }

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = panRef.current
    if (!active || active.pointerId !== event.pointerId) return
    setPan({
      x: active.baseX + (event.clientX - active.startX),
      y: active.baseY + (event.clientY - active.startY),
    })
  }

  const handleStagePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (panRef.current?.pointerId !== event.pointerId) return
    panRef.current = null
    setPanning(false)
  }

  const toNaturalPoint = (event: ReactPointerEvent<HTMLCanvasElement>): [number, number] | null => {
    if (!dims) return null
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const nx = ((event.clientX - rect.left) / rect.width) * dims.width
    const ny = ((event.clientY - rect.top) / rect.height) * dims.height
    return [Math.max(0, Math.min(dims.width, nx)), Math.max(0, Math.min(dims.height, ny))]
  }

  const handleErasePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return
    const pt = toNaturalPoint(event)
    if (!pt) return
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    activeStrokeRef.current = { pointerId: event.pointerId, points: [pt] }
    setEraseStrokes((prev) => [...prev, { points: [pt], radius: eraseRadius }])
  }

  const handleErasePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const current = activeStrokeRef.current
    if (!current || current.pointerId !== event.pointerId) return
    const pt = toNaturalPoint(event)
    if (!pt) return
    current.points.push(pt)
    const ptsCopy = [...current.points]
    setEraseStrokes((prev) => {
      if (!prev.length) return [{ points: ptsCopy, radius: eraseRadius }]
      return [...prev.slice(0, -1), { points: ptsCopy, radius: eraseRadius }]
    })
  }

  const handleErasePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activeStrokeRef.current?.pointerId !== event.pointerId) return
    activeStrokeRef.current = null
  }

  const resolvedBackdrop: 'checker' | 'light' | 'dark' =
    backdropTone === 'auto' ? (asset.transparentHint ? 'checker' : 'light') : backdropTone

  const activeEditSession = inlineEdit
    ? imageEditor.getSessionFor(inlineEdit.attachmentId, inlineEdit.tool)
    : null

  return (
    <div
      ref={stageRef}
      className={`hbs-img-canvas-focus hbs-img-canvas-focus--${resolvedBackdrop}`}
      data-hbs-canvas-focus={asset.key}
      onWheel={handleWheel}
      onPointerDown={handleStagePointerDown}
      onPointerMove={handleStagePointerMove}
      onPointerUp={handleStagePointerUp}
      onPointerCancel={handleStagePointerUp}
      style={{ cursor: inlineEdit ? 'default' : eraseActive ? 'crosshair' : panning ? 'grabbing' : 'grab' }}
    >
      {inlineEdit && activeEditSession ? (
        <Suspense fallback={<div className="hbs-img-canvas-loading" role="status">{uiText('正在载入画布精修器…')}</div>}>
          <LazyStageEditor
            key={`${inlineEdit.attachmentId}:${inlineEdit.nonce}`}
            session={activeEditSession}
            draft={draft}
            stageBounds={stageBounds}
            preloadedImage={
              !activeEditSession.record && imgRef.current?.complete && imgRef.current.naturalWidth > 0
                ? imgRef.current
                : null
            }
            initialPinNumberToOpen={inlineEdit.pinNumber}
            dockShellRef={dockShellRef}
            dockFree={false}
            renderDockGrip={() => null}
            onHeaderStateChange={setEditorHeader}
            onCommit={(record) => {
              imageEditor.commitFor(inlineEdit.attachmentId, record)
              setInlineEdit(null)
              addToast({ type: 'info', message: uiText('已将图片标注更新到对话输入框。') })
            }}
            onExit={() => {
              setInlineEdit(null)
            }}
          />
        </Suspense>
      ) : effectivePreviewUrl ? (
        <div
          className="hbs-img-canvas-focus__frame"
          style={{
            width: `${displayWidth}px`,
            height: `${displayHeight}px`,
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
          }}
        >
          <img
            ref={imgRef}
            src={effectivePreviewUrl}
            alt={asset.title}
            width={displayWidth}
            height={displayHeight}
            draggable={false}
            className="hbs-img-canvas-focus__img"
            onDoubleClick={() => {
              setPan({ x: 0, y: 0 })
              onZoomChange(zoomOverride === null ? 1 : null)
            }}
            onLoad={(event) => {
              const img = event.currentTarget
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setNaturalSize({ key: naturalSizeKey, width: img.naturalWidth, height: img.naturalHeight })
              }
            }}
          />
          {!eraseActive && previewCropBox && previewCropBox.w > 0 && previewCropBox.h > 0 && previewPins.map((op) => {
            if (op.t !== 'pin') return null
            const pctX = ((op.x - previewCropBox.x) / previewCropBox.w) * 100
            const pctY = ((op.y - previewCropBox.y) / previewCropBox.h) * 100
            const notePreview = op.txt?.trim() ?? ''
            const pinLabel = notePreview
              ? uiText('评论 #{{number}}：{{note}}', { number: op.n, note: notePreview })
              : uiText('评论 #{{number}}（点击编辑或拖动）', { number: op.n })
            return (
              <button
                key={`focus-pin-${op.n}`}
                type="button"
                className="hbs-stage-pin"
                data-pin-number={op.n}
                aria-label={pinLabel}
                data-hbs-tooltip={pinLabel}
                style={{ left: `${pctX}%`, top: `${pctY}%` }}
                onClick={(event) => {
                  event.stopPropagation()
                  void openInlineStageEditor('评论', op.n)
                }}
              >
                {op.n}
              </button>
            )
          })}
          {eraseActive && (
            <canvas
              ref={eraseCanvasRef}
              width={displayWidth}
              height={displayHeight}
              className="hbs-img-canvas-focus__erase-layer"
              aria-label={uiText('涂抹要擦除的区域')}
              onPointerDown={handleErasePointerDown}
              onPointerMove={handleErasePointerMove}
              onPointerUp={handleErasePointerUp}
              onPointerCancel={handleErasePointerUp}
            />
          )}
        </div>
      ) : (
        <div className="hbs-img-canvas-loading" role="status">
          {uiText('正在加载图片预览…')}
        </div>
      )}

      {/* Bottom Floating Tool Island (Focus View) */}
      {!inlineEdit && (
        <div ref={dockShellRef} className="hbs-img-canvas-dock-wrap">
          {eraseActive ? (
            <div
              ref={toolbarRef}
              role="toolbar"
              aria-label={uiText('擦除选区工具栏')}
              className="hbs-img-canvas-island hbs-img-canvas-island--tools"
              {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
            >
              <label htmlFor={brushRangeId} className="hbs-img-canvas-erase-label">
                {uiText('画笔')}
              </label>
              <input
                id={brushRangeId}
                type="range"
                min={8}
                max={96}
                step={4}
                value={eraseRadius}
                onChange={(e) => setEraseRadius(Number(e.target.value))}
                className="hbs-img-canvas-erase-slider"
              />
              <span role="separator" aria-orientation="vertical" className="hbs-img-canvas-sep" />
              <button
                type="button"
                className="hbs-img-canvas-btn"
                aria-disabled={eraseStrokes.length === 0 ? 'true' : undefined}
                onClick={() => {
                  if (eraseStrokes.length > 0) setEraseStrokes((prev) => prev.slice(0, -1))
                }}
              >
                {uiText('撤销')}
              </button>
              <button
                type="button"
                className="hbs-img-canvas-btn"
                aria-disabled={eraseStrokes.length === 0 ? 'true' : undefined}
                onClick={() => {
                  if (eraseStrokes.length > 0) setEraseStrokes([])
                }}
              >
                {uiText('清空')}
              </button>
              <button
                type="button"
                className="hbs-img-canvas-btn"
                onClick={() => {
                  setEraseActive(false)
                  setEraseStrokes([])
                }}
              >
                {uiText('取消')}
              </button>
              <button
                type="button"
                className="hbs-img-canvas-btn hbs-img-canvas-btn--primary"
                aria-disabled={eraseStrokes.length === 0 ? 'true' : undefined}
                onClick={() => {
                  if (eraseStrokes.length > 0) void handleConfirmErase()
                }}
              >
                {uiText('确认擦除选区')}
              </button>
            </div>
          ) : (
            <div
              ref={toolbarRef}
              role="toolbar"
              aria-label={uiText('单图精修操作')}
              className="hbs-img-canvas-island hbs-img-canvas-island--tools"
              {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
            >
              <button
                type="button"
                className="hbs-img-canvas-btn"
                onClick={() => void openInlineStageEditor()}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                  <path d="m15 5 4 4" />
                </svg>
                <span>{uiText('标注')}</span>
              </button>

              <button
                type="button"
                className="hbs-img-canvas-btn"
                onClick={() => void openInlineStageEditor('评论')}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M7 3h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-5.5L4 22l3-5a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4Z" />
                </svg>
                <span>{uiText('添加评论')}</span>
              </button>

              <button
                type="button"
                className="hbs-img-canvas-btn"
                onClick={() => void handleRemoveBackground()}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="3" width="18" height="18" rx="3" />
                  <path d="M3 9h18M9 3v18" strokeDasharray="2 2" />
                </svg>
                <span>{uiText('移除背景')}</span>
              </button>

              <button
                type="button"
                className="hbs-img-canvas-btn"
                aria-pressed={eraseActive}
                onClick={() => {
                  setResizeMenuOpen(false)
                  setEraseActive((prev) => !prev)
                }}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
                  <path d="M22 21H7M5 11l9 9" />
                </svg>
                <span>{uiText('擦除')}</span>
              </button>

              <div className="hbs-img-canvas-menu-anchor">
                <button
                  id={resizeTriggerId}
                  type="button"
                  className="hbs-img-canvas-btn"
                  aria-haspopup="menu"
                  aria-expanded={resizeMenuOpen}
                  onClick={() => setResizeMenuOpen((prev) => !prev)}
                >
                  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                  </svg>
                  <span>{uiText('调整大小')}</span>
                </button>

                {resizeMenuOpen && (
                  <div
                    ref={resizeMenuRef}
                    role="menu"
                    aria-labelledby={resizeTriggerId}
                    className="hbs-img-canvas-popup hbs-img-canvas-popup--up"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="hbs-img-canvas-popup__item"
                      onClick={() => void openInlineStageEditor('裁剪')}
                    >
                      <span>{uiText('本地裁剪画布…')}</span>
                    </button>
                    <hr className="hbs-img-canvas-popup__hr" />
                    {AI_RESIZE_PRESETS.map((preset) => (
                      <button
                        key={preset.ratio}
                        type="button"
                        role="menuitem"
                        className="hbs-img-canvas-popup__item"
                        onClick={() => void handleAiResizePreset(preset.ratio, preset.label)}
                      >
                        <span>{uiText(preset.label)}</span>
                        <span className="hbs-img-canvas-popup__hint" aria-hidden="true">{preset.ratio}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
