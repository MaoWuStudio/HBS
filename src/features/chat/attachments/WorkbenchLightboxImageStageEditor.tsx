// SPDX-License-Identifier: MPL-2.0
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from 'react'
import {
  IMAGE_ANNOTATION_COLORS,
  IMAGE_ANNOTATION_OP_NAMES,
  IMAGE_CROP_RATIOS,
  IMAGE_TEXT_DEFAULT_SIZE,
  IMAGE_TEXT_SIZES,
  drawImageCropOverlay,
  drawImageMarquee,
  drawImageOps,
  drawImageSelection,
  fixImageCropRatio,
  fullImageBox,
  hitImageOp,
  imageGauge,
  imageOpBounds,
  imageOpsInside,
  imagePinAnchorText,
  imageTextMeasurer,
  resolveImageOpColor,
  shiftImageOp,
  type ImageAnnotationOp,
  type ImageAnnotationTool,
  type ImageBox,
  type ImageCropRatio,
  type ImagePalette,
  type ImagePinAttachment,
  type ImageTextMeasure,
} from './imageAnnotationOps'
import { saveImageEdit } from './imageEditorSave'
import type { ImageEditRecord, ImageEditorSaveResult, ImageEditorSession } from '../composer/prototypeComposerImageEditor'
import type { PrototypeComposerDraft } from '../composer/prototypeComposerDraft'
import { WorkbenchAnnotation, type WorkbenchAnnotationInput } from '@/frontends/default/workbench/WorkbenchAnnotation'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import './WorkbenchMediaLightbox.css'

type MosaicMode = '涂抹' | '选区'
interface TextInput { x: number; y: number; s: number; v: string }
interface PinDraft { x: number; y: number; n: number; v: string; atts: readonly ImagePinAttachment[]; edit?: number }
interface EditState {
  tool: ImageAnnotationTool
  color: string
  lw: number
  tiS: number
  mz: MosaicMode
  ops: readonly ImageAnnotationOp[]
  past: readonly (readonly ImageAnnotationOp[])[]
  future: readonly (readonly ImageAnnotationOp[])[]
  crop: ImageBox | null
  mode: 'crop' | null
  cropD: ImageBox | null
  ratio: ImageCropRatio
  ti: TextInput | null
  pin: PinDraft | null
  sel: number | null
  ask: boolean
}
interface Live {
  op?: ImageAnnotationOp
  ops?: readonly ImageAnnotationOp[]
  box?: ImageBox
  cropD?: ImageBox
}
interface Pref {
  tool?: string
  color?: string
  mz?: string
  tiS?: number
  lw?: number
}

const PREF_KEY = 'hbs-img-edit-tool'
const readPref = (): Pref => {
  try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {} } catch { return {} }
}
const writePref = (patch: Pref) => {
  try { localStorage.setItem(PREF_KEY, JSON.stringify({ ...readPref(), ...patch })) } catch { /* ignore */ }
}
const cssVar = (name: string, fallback: string) => {
  try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback } catch { return fallback }
}

const PIN_ICON_PATH = 'M7 3h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-5.5L4 22l3-5a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4Z'
const pinCursor = (accent: string) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="${PIN_ICON_PATH}" fill="${accent}" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round" paint-order="stroke"/><g fill="#FFFFFF"><circle cx="8.5" cy="10" r="1.2"/><circle cx="12" cy="10" r="1.2"/><circle cx="15.5" cy="10" r="1.2"/></g></svg>`)}") 4 22, crosshair`

const DRAWABLE_TOOLS: readonly ImageAnnotationTool[] = [
  '选择',
  '箭头',
  '矩形',
  '椭圆',
  '画笔',
  '文字',
  '马赛克',
  '橡皮擦',
]
const STROKE_TOOLS: readonly ImageAnnotationTool[] = ['箭头', '矩形', '椭圆', '画笔']

const TOOL_ICONS: Readonly<Record<ImageAnnotationTool, readonly [string, string]>> = {
  选择: ['m4 4 7.07 17 2.51-7.39L21 11.07z', ''],
  箭头: ['M13 5h6v6', 'M19 5 5 19'],
  矩形: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', ''],
  椭圆: ['M12 2a10 10 0 1 0 .01 0z', ''],
  画笔: ['M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z', 'm15 5 4 4'],
  文字: ['M4 7V4h16v3', 'M9 20h6M12 4v16'],
  马赛克: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M12 3v18M3 12h18'],
  橡皮擦: ['m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21', 'M22 21H7M5 11l9 9'],
  裁剪: ['M6 2v14a2 2 0 0 0 2 2h14', 'M18 22V8a2 2 0 0 0-2-2H2'],
  评论: [PIN_ICON_PATH, ''],
}

const isPersistedMarkupTool = (value: unknown): value is ImageAnnotationTool =>
  typeof value === 'string' && DRAWABLE_TOOLS.includes(value as ImageAnnotationTool)
const isTextSize = (value: unknown): value is number => IMAGE_TEXT_SIZES.some(([, size]) => size === value)
const base64Bytes = (value: string) => Math.floor((value.length * 3) / 4) - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0)
const PIN_COMPOSE_WIDTH = 312

function parseDataImageUrl(url?: string): { readonly content: string; readonly mimeType: string } | null {
  if (!url) return null
  const match = /^data:(image\/[^;,]+);base64,(.+)$/su.exec(url)
  if (!match?.[1] || !match[2]) return null
  return { mimeType: match[1], content: match[2] }
}

function initialState(
  session: ImageEditorSession,
  knownDimensions?: { width: number; height: number } | null,
  pinsEnabled = true,
): EditState {
  const pref = readPref()
  const rawStartTool: ImageAnnotationTool = session.initialTool
    ?? (isPersistedMarkupTool(pref.tool) ? pref.tool : '箭头')
  const startTool: ImageAnnotationTool = !pinsEnabled && rawStartTool === '评论' ? '箭头' : rawStartTool
  const width = session.record?.width ?? knownDimensions?.width ?? 1280
  const height = session.record?.height ?? knownDimensions?.height ?? 800
  const initialCrop = session.record?.crop ?? null
  const ops = (session.record?.ops ?? []).filter((op) => op.t !== 'pin' || (pinsEnabled && session.pinNumbers.has(op.n)))
  return {
    tool: startTool,
    color: IMAGE_ANNOTATION_COLORS.some((color) => color[0] === pref.color) ? pref.color! : '#E5484D',
    lw: typeof pref.lw === 'number' && pref.lw >= 1 && pref.lw <= 8 ? pref.lw : 2,
    tiS: isTextSize(pref.tiS) ? pref.tiS : IMAGE_TEXT_DEFAULT_SIZE,
    mz: pref.mz === '涂抹' ? '涂抹' : '选区',
    ops,
    past: [],
    future: [],
    crop: initialCrop,
    mode: startTool === '裁剪' ? 'crop' : null,
    cropD: startTool === '裁剪' ? (initialCrop ? { ...initialCrop } : fullImageBox(width, height)) : null,
    ratio: '自由',
    ti: null,
    pin: null,
    sel: null,
    ask: false,
  }
}

export function installToolbarRovingFallback(toolbar: HTMLElement | null): (() => void) | undefined {
  if (!toolbar || typeof HTMLElement === 'undefined' || 'focusGroup' in HTMLElement.prototype) return undefined
  const getItems = () =>
    [...toolbar.querySelectorAll<HTMLButtonElement>('button')].filter(
      (btn) => !btn.disabled,
    )
  const syncInitial = () => {
    const items = getItems()
    if (!items.length) return
    const currentIdx = items.findIndex((b) => b.tabIndex === 0)
    const activeIdx = currentIdx >= 0 ? currentIdx : 0
    items.forEach((b, idx) => { b.tabIndex = idx === activeIdx ? 0 : -1 })
  }
  syncInitial()
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target
    if (!(target instanceof HTMLButtonElement)) return
    const items = getItems()
    if (items.includes(target)) {
      items.forEach((b) => { b.tabIndex = b === target ? 0 : -1 })
    }
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const items = getItems()
    if (!items.length) return
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    if (current < 0) return
    const rtl = getComputedStyle(toolbar).direction === 'rtl'
    let next = current
    if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = items.length - 1
    else {
      const step = event.key === 'ArrowRight' ? (rtl ? -1 : 1) : (rtl ? 1 : -1)
      next = (current + step + items.length) % items.length
    }
    event.preventDefault()
    items.forEach((b, idx) => { b.tabIndex = idx === next ? 0 : -1 })
    items[next]?.focus({ preventScroll: true })
  }
  toolbar.addEventListener('focusin', onFocusIn)
  toolbar.addEventListener('keydown', onKeyDown)
  return () => {
    toolbar.removeEventListener('focusin', onFocusIn)
    toolbar.removeEventListener('keydown', onKeyDown)
  }
}

export interface WorkbenchLightboxStageEditorHeaderState {
  readonly resolution: string
  readonly statusSummary: string
  readonly askReset: boolean
  readonly onAskReset: () => void
  readonly onConfirmReset: () => void
  readonly onCancelReset: () => void
}

export interface WorkbenchLightboxImageStageEditorProps {
  readonly session: ImageEditorSession
  readonly draft?: PrototypeComposerDraft
  readonly enablePins?: boolean
  readonly onSaveResult?: (result: ImageEditorSaveResult) => ImageEditRecord | null | undefined
  readonly stageBounds: { readonly width: number; readonly height: number }
  readonly preloadedImage?: HTMLImageElement | null
  readonly showLoadingPlaceholder?: boolean
  readonly initialPinNumberToOpen?: number
  readonly dockShellRef: RefObject<HTMLDivElement | null>
  readonly dockFree: boolean
  readonly dockPositionStyle?: CSSProperties
  readonly renderDockGrip: () => ReactNode
  readonly onStageReady?: () => void
  readonly onHeaderStateChange?: (state: WorkbenchLightboxStageEditorHeaderState) => void
  readonly onCommit: (record: ImageEditRecord | null) => void
  readonly onExit: () => void
}

const MAX_CANVAS_BACKING_SIDE = 8192

export function WorkbenchLightboxImageStageEditor({
  session,
  draft,
  enablePins,
  onSaveResult,
  stageBounds,
  preloadedImage = null,
  showLoadingPlaceholder = true,
  initialPinNumberToOpen,
  dockShellRef,
  dockFree,
  dockPositionStyle,
  renderDockGrip,
  onStageReady,
  onHeaderStateChange,
  onCommit,
  onExit,
}: WorkbenchLightboxImageStageEditorProps) {
  const uiText = usePrototypeText()
  const uiTextRef = useRef(uiText)
  uiTextRef.current = uiText
  const addToast = useWorkbenchStore((state) => state.addToast)
  const sliderId = useId()
  const notify = useCallback((message: string, type: 'info' | 'error' = 'info') => {
    addToast({ message, type })
  }, [addToast])

  const pinsEnabled = enablePins ?? Boolean(draft)
  const { attachment } = session
  const initialOriginal = session.record?.original
    ?? (attachment.content
      ? { content: attachment.content, mimeType: attachment.mimeType || 'image/png' }
      : parseDataImageUrl(attachment.preview))
    ?? { content: '', mimeType: attachment.mimeType || 'image/png' }

  const [resolvedOriginal, setResolvedOriginal] = useState(initialOriginal)
  const resolveOriginalRef = useRef(session.resolveOriginal)
  resolveOriginalRef.current = session.resolveOriginal

  const reusablePreviewImage = (
    preloadedImage
    && !session.record
    && Boolean(initialOriginal.content)
    && preloadedImage.complete
    && preloadedImage.naturalWidth > 0
    && preloadedImage.naturalHeight > 0
  ) ? preloadedImage : null

  const [base, setBase] = useState<HTMLImageElement | null>(() => reusablePreviewImage)
  const [ed, setEd] = useState<EditState>(() =>
    initialState(
      session,
      reusablePreviewImage
        ? { width: reusablePreviewImage.naturalWidth, height: reusablePreviewImage.naturalHeight }
        : null,
      pinsEnabled,
    ),
  )
  const [dpr, setDpr] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1,
  )
  const [cropHoverCursor, setCropHoverCursor] = useState<string>('crosshair')
  const [livePins, setLivePins] = useState<readonly ImageAnnotationOp[] | null>(null)

  const canvasWrapRef = useRef<HTMLDivElement | null>(null)
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const dockRef = useRef<HTMLDivElement | null>(null)
  const sliderRef = useRef<HTMLInputElement | null>(null)
  const textInput = useRef<HTMLInputElement | null>(null)
  const meter = useRef<CanvasRenderingContext2D | null | undefined>(undefined)
  const live = useRef<Live | null>(null)
  const hover = useRef<{ x: number; y: number } | null>(null)
  const hoverFrame = useRef(0)
  const signature = useRef<string | null>(null)
  const pixels = useRef<ImageData | null | undefined>(undefined)
  const edRef = useRef(ed)
  edRef.current = ed
  const baseRef = useRef(base)
  baseRef.current = base
  const paintRef = useRef<(force?: boolean) => void>(() => undefined)
  const exitRef = useRef(onExit)
  exitRef.current = onExit
  const onStageReadyRef = useRef(onStageReady)
  onStageReadyRef.current = onStageReady
  const notifiedReadyRef = useRef(false)
  const openedInitialPinRef = useRef(false)
  const pinDraggedRef = useRef(false)

  useEffect(() => {
    const syncDpr = () => {
      const next = Math.max(1, window.devicePixelRatio || 1)
      setDpr((cur) => (Math.abs(cur - next) < 0.001 ? cur : next))
    }
    window.addEventListener('resize', syncDpr)
    return () => window.removeEventListener('resize', syncDpr)
  }, [])

  useEffect(() => {
    if (reusablePreviewImage && baseRef.current === reusablePreviewImage) {
      return undefined
    }
    let cancelled = false
    if (!resolvedOriginal.content) {
      const resolver = resolveOriginalRef.current
      if (!resolver) {
        notify(uiTextRef.current('这张图读不出来，无法编辑。'), 'error')
        exitRef.current()
        return undefined
      }
      void resolver().then(
        (resolved) => {
          if (cancelled) return
          if (!resolved?.content) {
            notify(uiTextRef.current('这张图读不出来，无法编辑。'), 'error')
            exitRef.current()
            return
          }
          setResolvedOriginal({
            content: resolved.content,
            mimeType: resolved.mimeType || 'image/png',
          })
        },
        () => {
          if (!cancelled) {
            notify(uiTextRef.current('这张图读不出来，无法编辑。'), 'error')
            exitRef.current()
          }
        },
      )
      return () => { cancelled = true }
    }
    const image = new Image()
    const finishLoad = () => {
      if (cancelled) return
      pixels.current = undefined
      signature.current = null
      setBase(image)
      if (session.initialTool === '裁剪' && !session.record?.crop) {
        setEd((current) =>
          current.mode === 'crop'
            ? { ...current, cropD: fullImageBox(image.naturalWidth, image.naturalHeight) }
            : current,
        )
      }
    }
    image.onload = () => {
      if (typeof image.decode === 'function') {
        void image.decode().then(finishLoad, finishLoad)
      } else {
        finishLoad()
      }
    }
    image.onerror = () => {
      if (!cancelled) {
        notify(uiTextRef.current('这张图读不出来，无法编辑。'), 'error')
        exitRef.current()
      }
    }
    image.src = `data:${resolvedOriginal.mimeType};base64,${resolvedOriginal.content}`
    return () => { cancelled = true }
  }, [notify, resolvedOriginal.content, resolvedOriginal.mimeType, reusablePreviewImage, session.initialTool, session.record?.crop])

  // Open requested pin immediately when entering from a preview pin click
  useEffect(() => {
    if (!base || openedInitialPinRef.current || !initialPinNumberToOpen) return
    openedInitialPinRef.current = true
    const idx = edRef.current.ops.findIndex((op) => op.t === 'pin' && op.n === initialPinNumberToOpen)
    if (idx >= 0) {
      const op = edRef.current.ops[idx]
      if (op && op.t === 'pin') {
        setEd((current) => ({
          ...current,
          tool: '评论',
          sel: null,
          pin: { x: op.x, y: op.y, n: op.n, v: op.txt ?? '', atts: op.atts ?? [], edit: idx },
        }))
      }
    }
  }, [base, initialPinNumberToOpen])

  const bw = base?.naturalWidth ?? session.record?.width ?? 1280
  const bh = base?.naturalHeight ?? session.record?.height ?? 800
  const gauge = imageGauge(bw)
  const cropOf = useCallback((state: EditState) => state.crop ?? fullImageBox(bw, bh), [bw, bh])
  const cr = cropOf(ed)

  // Match WorkbenchMediaLightbox preview `fitScale` pixel-for-pixel (no extra stage shrink)
  const fit = Math.min(stageBounds.width / Math.max(1, cr.w), stageBounds.height / Math.max(1, cr.h), 1)
  const CW = Math.max(1, Math.round(cr.w * fit))
  const CH = Math.max(1, Math.round(cr.h * fit))
  const K = CW / Math.max(1, cr.w)
  const maxSafeDpr = Math.min(MAX_CANVAS_BACKING_SIDE / CW, MAX_CANVAS_BACKING_SIDE / CH)
  const effectiveDpr = Math.max(1, Math.min(dpr, 3, maxSafeDpr))
  const backingW = Math.max(1, Math.round(CW * effectiveDpr))
  const backingH = Math.max(1, Math.round(CH * effectiveDpr))

  const palette = (): ImagePalette => ({
    accent: cssVar('--accent', '#B0542F'),
    accentContrast: cssVar('--accent-contrast', '#FFFFFF'),
  })
  const apply = useCallback((patch: Partial<EditState>) => setEd((current) => ({ ...current, ...patch })), [])

  const measure = useCallback<ImageTextMeasure>((text, size) => {
    if (meter.current === undefined) {
      try { meter.current = document.createElement('canvas').getContext('2d') } catch { meter.current = null }
    }
    return imageTextMeasurer(meter.current)(text, size)
  }, [])
  const bounds = (op: ImageAnnotationOp) => imageOpBounds(op, gauge, measure)
  const hit = (ops: readonly ImageAnnotationOp[], x: number, y: number) => hitImageOp(ops, x, y, gauge, measure)

  const getPixels = () => {
    if (pixels.current !== undefined) return pixels.current
    const image = baseRef.current
    if (!image) return null
    try {
      const offscreen = document.createElement('canvas')
      offscreen.width = image.naturalWidth
      offscreen.height = image.naturalHeight
      const g = offscreen.getContext('2d')
      g?.drawImage(image, 0, 0)
      pixels.current = g?.getImageData(0, 0, offscreen.width, offscreen.height) ?? null
    } catch {
      pixels.current = null
    }
    return pixels.current
  }

  const paint = (force = false) => {
    const cv = canvas.current
    const state = edRef.current
    const image = baseRef.current
    if (!cv || !image) return
    const crop = cropOf(state)
    const current = live.current ?? {}
    const colors = palette()
    const sig = [
      JSON.stringify(state.ops),
      state.sel,
      state.mode,
      JSON.stringify(state.cropD),
      JSON.stringify(state.crop),
      JSON.stringify(state.pin),
      CW,
      CH,
      cv.width,
      cv.height,
      colors.accent,
    ].join('|')
    if (!force && sig === signature.current) {
      if (!notifiedReadyRef.current) {
        notifiedReadyRef.current = true
        onStageReadyRef.current?.()
      }
      return
    }
    signature.current = force ? null : sig
    const g = cv.getContext('2d')
    if (!g) {
      if (!notifiedReadyRef.current) {
        notifiedReadyRef.current = true
        onStageReadyRef.current?.()
      }
      return
    }
    const scaleX = cv.width / CW
    const scaleY = cv.height / CH
    const k = CW / Math.max(1, crop.w)
    g.setTransform(scaleX, 0, 0, scaleY, 0, 0)
    g.imageSmoothingEnabled = true
    g.imageSmoothingQuality = 'high'
    g.clearRect(0, 0, CW, CH)
    g.drawImage(image, crop.x, crop.y, crop.w, crop.h, 0, 0, CW, CH)
    const ops: readonly ImageAnnotationOp[] = current.ops ?? (current.op ? [...state.ops, current.op] : state.ops)
    // Stage pins render as crisp 28×28 DOM buttons above the canvas, so skip canvas pin circles here
    drawImageOps(
      g,
      ops,
      k,
      crop,
      gauge,
      colors,
      ops.some((op) => op.t === 'mosaic' || op.t === 'mzpen') ? getPixels() : null,
      { skipPins: true },
    )
    if (state.sel !== null && state.ops[state.sel] && state.ops[state.sel]!.t !== 'pin' && !current.op) {
      const box = bounds((current.ops ?? state.ops)[state.sel]!)
      drawImageSelection(g, { x: (box.x - crop.x) * k, y: (box.y - crop.y) * k, w: box.w * k, h: box.h * k }, colors.accent)
    }
    if (current.box) {
      drawImageMarquee(
        g,
        (current.box.x - crop.x) * k,
        (current.box.y - crop.y) * k,
        current.box.w * k,
        current.box.h * k,
        colors.accent,
        `${Math.round(current.box.w)} × ${Math.round(current.box.h)}`,
      )
    }
    const at = hover.current
    if (at && !current.op && !current.box && state.mode !== 'crop' && (state.tool === '马赛克' || state.tool === '画笔')) {
      const brushMosaic = state.tool === '马赛克' && state.mz === '涂抹'
      if (brushMosaic || state.tool === '画笔') {
        const radius = (brushMosaic ? state.lw * 5 * gauge : Math.max(2, (state.lw * gauge) / 2)) * k
        g.save()
        g.beginPath()
        g.arc((at.x - crop.x) * k, (at.y - crop.y) * k, radius, 0, Math.PI * 2)
        g.strokeStyle = '#FFFFFF'
        g.lineWidth = 2.5
        g.stroke()
        g.strokeStyle = brushMosaic ? colors.accent : resolveImageOpColor(state.color, colors)
        g.lineWidth = 1.2
        g.stroke()
        g.restore()
      }
    }
    const cropDraft = current.cropD ?? state.cropD
    if (state.mode === 'crop' && cropDraft) {
      const bx = (cropDraft.x - crop.x) * k
      const by = (cropDraft.y - crop.y) * k
      const bwidth = cropDraft.w * k
      const bheight = cropDraft.h * k
      drawImageCropOverlay(
        g,
        CW,
        CH,
        { x: bx, y: by, w: bwidth, h: bheight },
        colors.accent,
        `${Math.round(cropDraft.w)} × ${Math.round(cropDraft.h)}`,
      )
    }
    if (!notifiedReadyRef.current) {
      notifiedReadyRef.current = true
      onStageReadyRef.current?.()
    }
  }
  paintRef.current = paint
  useLayoutEffect(() => { paintRef.current() })
  const canvasRef = useCallback((element: HTMLCanvasElement | null) => {
    canvas.current = element
    if (element) {
      signature.current = null
      paintRef.current()
    }
  }, [])

  // Sync range slider CSS custom properties (`slider` guide fallback)
  const showStrokeSlider = ed.mode !== 'crop' && (STROKE_TOOLS.includes(ed.tool) || (ed.tool === '马赛克' && ed.mz === '涂抹'))
  useLayoutEffect(() => {
    const el = sliderRef.current
    if (!el) return
    el.style.setProperty('--attr-min', el.min || '1')
    el.style.setProperty('--attr-max', el.max || '8')
    el.style.setProperty('--control-value', String(ed.lw))
  }, [ed.lw, showStrokeSlider])

  // Install roving-tabindex fallback on toolbar when native focusGroup is absent
  useEffect(() => installToolbarRovingFallback(dockRef.current), [ed.mode, ed.tool, ed.past.length, ed.future.length])

  const point = (event: { clientX: number; clientY: number }, crop: ImageBox) => {
    const cv = canvas.current!
    const rect = cv.getBoundingClientRect()
    const cssW = rect.width > 0 ? rect.width : CW
    const cssH = rect.height > 0 ? rect.height : CH
    const kx = cssW / Math.max(1, crop.w)
    const ky = cssH / Math.max(1, crop.h)
    return { x: crop.x + (event.clientX - rect.left) / kx, y: crop.y + (event.clientY - rect.top) / ky, k: kx }
  }
  const remember = (tool: string, color: string, lw?: number) =>
    writePref({
      ...(isPersistedMarkupTool(tool) ? { tool } : {}),
      ...(color ? { color } : {}),
      ...(lw !== undefined ? { lw } : {}),
    })

  const focusText = () =>
    setTimeout(() => {
      const element = textInput.current
      if (!element) return
      element.focus({ preventScroll: true })
      const end = element.value.length
      try { element.setSelectionRange(end, end) } catch { /* ignore */ }
    }, 0)

  const hasTextInput = Boolean(ed.ti)
  useLayoutEffect(() => {
    if (!hasTextInput) return
    textInput.current?.focus({ preventScroll: true })
  }, [hasTextInput])

  const commitOps = useCallback((nextOps: readonly ImageAnnotationOp[], extra?: Partial<EditState>) => {
    setEd((current) => ({
      ...current,
      ...extra,
      ops: nextOps,
      past: [...current.past, current.ops],
      future: [],
    }))
  }, [])

  const commitText = () => {
    const state = edRef.current
    if (!state.ti) return
    const text = state.ti.v.trim()
    if (!text) {
      apply({ ti: null })
      return
    }
    commitOps(
      [...state.ops, { t: 'text', x: state.ti.x, y: state.ti.y, s: state.ti.s, txt: text, c: state.color }],
      { ti: null, sel: state.ops.length },
    )
  }

  const setTool = (tool: ImageAnnotationTool) => {
    if (!pinsEnabled && tool === '评论') return
    const state = edRef.current
    if (state.ti) commitText()
    const crop = cropOf(state)
    remember(tool, state.color)
    apply({
      tool,
      sel: null,
      ti: null,
      pin: null,
      ask: false,
      mode: tool === '裁剪' ? 'crop' : null,
      cropD: tool === '裁剪' ? { ...crop } : null,
    })
  }

  const setColor = (color: string) => {
    const state = edRef.current
    remember(state.tool, color)
    const selected = state.sel !== null && !state.ti ? state.ops[state.sel] : undefined
    if (selected && (selected.t === 'text' || selected.t === 'arrow' || selected.t === 'rect' || selected.t === 'oval' || selected.t === 'pen')) {
      commitOps(
        state.ops.map((op, index) => (index === state.sel ? { ...op, c: color } : op)),
        { color },
      )
    } else {
      apply({ color })
    }
    focusText()
  }

  const setStrokeWidth = (lw: number) => {
    const clamped = Math.max(1, Math.min(8, Math.round(lw)))
    const state = edRef.current
    remember(state.tool, state.color, clamped)
    const selected = state.sel !== null && !state.ti ? state.ops[state.sel] : undefined
    if (selected && (selected.t === 'arrow' || selected.t === 'rect' || selected.t === 'oval' || selected.t === 'pen' || selected.t === 'mzpen')) {
      commitOps(
        state.ops.map((op, index) => (index === state.sel && 'lw' in op ? { ...op, lw: clamped } : op)),
        { lw: clamped },
      )
    } else {
      apply({ lw: clamped })
    }
  }

  const setTextSize = (size: number) => {
    writePref({ tiS: size })
    const state = edRef.current
    if (state.ti) {
      apply({ tiS: size, ti: { ...state.ti, s: size } })
      focusText()
      return
    }
    const selected = state.sel !== null ? state.ops[state.sel] : undefined
    if (selected?.t === 'text') {
      commitOps(
        state.ops.map((op, index) => (index === state.sel ? { ...op, s: size } : op)),
        { tiS: size },
      )
      return
    }
    apply({ tiS: size })
  }

  const undo = useCallback(() => {
    const state = edRef.current
    if (!state.past.length) return
    const previous = state.past[state.past.length - 1]!
    apply({
      ops: previous,
      past: state.past.slice(0, -1),
      future: [...state.future, state.ops],
      sel: null,
      ti: null,
      pin: null,
    })
  }, [apply])

  const redo = useCallback(() => {
    const state = edRef.current
    if (!state.future.length) return
    const next = state.future[state.future.length - 1]!
    apply({
      ops: next,
      past: [...state.past, state.ops],
      future: state.future.slice(0, -1),
      sel: null,
      ti: null,
      pin: null,
    })
  }, [apply])

  const reset = useCallback(() => {
    apply({
      ops: [],
      past: [],
      future: [],
      crop: null,
      cropD: null,
      mode: null,
      sel: null,
      ti: null,
      pin: null,
      ask: false,
    })
    notify(uiText('已回到原图 · 标注全部丢掉'), 'info')
  }, [apply, notify, uiText])

  const removeSelected = useCallback(() => {
    const state = edRef.current
    if (state.sel === null || !state.ops[state.sel]) return
    commitOps(
      state.ops.filter((_op, index) => index !== state.sel),
      { sel: null },
    )
  }, [commitOps])

  const editText = (index: number) => {
    const state = edRef.current
    const op = state.ops[index]
    if (!op || op.t !== 'text') return
    apply({
      ops: state.ops.filter((_op, position) => position !== index),
      sel: null,
      ti: { x: op.x, y: op.y, s: op.s || IMAGE_TEXT_DEFAULT_SIZE, v: op.txt },
      tiS: op.s || IMAGE_TEXT_DEFAULT_SIZE,
      color: op.c || state.color,
    })
  }

  const applyCrop = useCallback(() => {
    const state = edRef.current
    if (!state.cropD) return
    const x = Math.min(Math.max(0, state.cropD.x), bw)
    const y = Math.min(Math.max(0, state.cropD.y), bh)
    const box = { x, y, w: Math.min(state.cropD.w, bw - x), h: Math.min(state.cropD.h, bh - y) }
    if (box.w < 24 || box.h < 24) {
      notify(uiText('裁剪框太小了'), 'info')
      return
    }
    const keep = imageOpsInside(state.ops, box, gauge, measure)
    const lost = state.ops.length - keep.length
    const pref = readPref()
    signature.current = null
    apply({
      crop: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) },
      cropD: null,
      mode: null,
      tool: isPersistedMarkupTool(pref.tool) ? pref.tool : '箭头',
      ops: keep,
      past: [],
      future: [],
      sel: null,
    })
    if (lost) notify(uiText('已裁剪 · {{count}} 处标注在框外，已丢掉', { count: lost }), 'info')
  }, [apply, bh, bw, gauge, measure, notify, uiText])

  const burn = (ops: readonly ImageAnnotationOp[], crop: ImageBox | null): string | null => {
    const image = baseRef.current
    if (!image) return null
    const box = crop ?? fullImageBox(bw, bh)
    const offscreen = document.createElement('canvas')
    offscreen.width = Math.max(1, Math.round(box.w))
    offscreen.height = Math.max(1, Math.round(box.h))
    const g = offscreen.getContext('2d')
    if (!g) return null
    g.drawImage(image, box.x, box.y, box.w, box.h, 0, 0, offscreen.width, offscreen.height)
    const minPinRadiusPx = Math.max(13 * gauge, Math.round(Math.min(box.w, box.h) * 0.02))
    drawImageOps(
      g,
      ops,
      1,
      box,
      gauge,
      palette(),
      ops.some((op) => op.t === 'mosaic' || op.t === 'mzpen') ? getPixels() : null,
      { skipPins: false, minPinRadiusPx },
    )
    const url = offscreen.toDataURL('image/png')
    return url.slice(url.indexOf(',') + 1)
  }

  const save = useCallback(() => {
    const state = edRef.current
    if (state.ti) {
      commitText()
      return
    }
    if (state.mode === 'crop') {
      applyCrop()
      return
    }
    const annotated = state.ops.length > 0 || state.crop !== null
    const burned = annotated ? burn(state.ops, state.crop) : null
    if (annotated && !burned) {
      notify(uiText('这张图读不出来，无法编辑。'), 'error')
      return
    }
    live.current = null
    const savePayload: ImageEditorSaveResult = {
      attachmentId: attachment.id,
      width: bw,
      height: bh,
      ops: state.ops,
      crop: state.crop,
      original: resolvedOriginal,
      burned,
    }
    const record = onSaveResult
      ? onSaveResult(savePayload)
      : draft
        ? saveImageEdit(draft, savePayload, uiText)
        : (annotated ? { original: resolvedOriginal, width: bw, height: bh, ops: state.ops, crop: state.crop } : null)
    if (record !== undefined) onCommit(record)
  }, [applyCrop, attachment.id, bh, bw, draft, notify, onCommit, onSaveResult, resolvedOriginal, uiText])

  const openPin = useCallback((index: number) => {
    const op = edRef.current.ops[index]
    if (!op || op.t !== 'pin') return
    apply({ sel: null, pin: { x: op.x, y: op.y, n: op.n, v: op.txt ?? '', atts: op.atts ?? [], edit: index } })
  }, [apply])

  const submitPin = (input: WorkbenchAnnotationInput) => {
    const state = edRef.current
    if (!state.pin) return
    const text = input.note.trim()
    const kept = state.pin.atts.filter((att) => !input.removeAttachmentIds.includes(att.id))
    const added: ImagePinAttachment[] = input.attachments.map((value) => ({
      id: crypto.randomUUID(),
      name: value.name,
      type: value.type,
      size: value.storedFile?.byteLength ?? base64Bytes(value.content),
      content: value.content,
      mimeType: value.mimeType ?? '',
      ...(value.type === 'image' ? { preview: `data:${value.mimeType || 'image/png'};base64,${value.content}` } : {}),
      ...(value.storedFile ? { storedFile: value.storedFile } : {}),
      ...(value.source ? { source: value.source } : {}),
    }))
    const atts = [...kept, ...added]
    if (!text && !atts.length) {
      apply({ pin: null })
      return
    }
    if (state.pin.edit !== undefined) {
      commitOps(
        state.ops.map((op, index) => (index === state.pin!.edit ? { ...op, txt: text, atts } : op)),
        { pin: null, sel: null },
      )
    } else {
      commitOps(
        [...state.ops, { t: 'pin', x: state.pin.x, y: state.pin.y, n: state.pin.n, txt: text, atts }],
        { pin: null, sel: null },
      )
    }
  }

  const deletePin = () => {
    const state = edRef.current
    if (!state.pin || state.pin.edit === undefined) return
    let n = 0
    const ops = state.ops
      .filter((_op, index) => index !== state.pin!.edit)
      .map((op) => (op.t === 'pin' ? { ...op, n: ++n } : op))
    commitOps(ops, { pin: null, sel: null })
  }

  const handlePinPointerDown = (event: ReactPointerEvent<HTMLButtonElement>, opIndex: number) => {
    if (event.button !== 0) return
    event.stopPropagation()
    const state = edRef.current
    const target = state.ops[opIndex]
    if (!target || target.t !== 'pin') return
    const crop = cropOf(state)
    const startClientX = event.clientX
    const startClientY = event.clientY
    const pointerId = event.pointerId
    const btn = event.currentTarget
    pinDraggedRef.current = false
    try { btn.setPointerCapture(pointerId) } catch { /* jsdom fallback */ }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      const dxPx = ev.clientX - startClientX
      const dyPx = ev.clientY - startClientY
      if (!pinDraggedRef.current && Math.hypot(dxPx, dyPx) < 3) return
      pinDraggedRef.current = true
      const nextX = Math.min(crop.x + crop.w, Math.max(crop.x, target.x + dxPx / K))
      const nextY = Math.min(crop.y + crop.h, Math.max(crop.y, target.y + dyPx / K))
      const nextOps = state.ops.map((op, idx) => (idx === opIndex ? { ...target, x: nextX, y: nextY } : op))
      setLivePins(nextOps)
    }

    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onEnd)
      document.removeEventListener('pointercancel', onEnd)
      try { if (btn.hasPointerCapture?.(pointerId)) btn.releasePointerCapture(pointerId) } catch { /* ignore */ }
      if (pinDraggedRef.current) {
        const dxPx = ev.clientX - startClientX
        const dyPx = ev.clientY - startClientY
        const nextX = Math.min(crop.x + crop.w, Math.max(crop.x, target.x + dxPx / K))
        const nextY = Math.min(crop.y + crop.h, Math.max(crop.y, target.y + dyPx / K))
        setLivePins(null)
        commitOps(
          state.ops.map((op, idx) => (idx === opIndex ? { ...target, x: nextX, y: nextY } : op)),
          { pin: null, sel: null },
        )
      } else {
        setLivePins(null)
      }
    }

    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onEnd)
    document.addEventListener('pointercancel', onEnd)
  }

  const down = (event: SyntheticEvent<HTMLElement>) => {
    const e = event.nativeEvent as MouseEvent
    const state = edRef.current
    if (!baseRef.current) return
    e.preventDefault()
    if (state.ti) {
      commitText()
      return
    }
    if (state.pin) {
      apply({ pin: null })
      return
    }
    const crop = cropOf(state)
    const P = point(e, crop)
    const clampX = (x: number) => Math.min(bw, Math.max(0, x))
    const clampY = (y: number) => Math.min(bh, Math.max(0, y))
    let move: (ev: MouseEvent) => void = () => undefined
    let up: (ev: MouseEvent) => void = () => undefined
    const done = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
    }

    // ── Crop mode: 8 generous handles + drag box + marquee new crop ──
    if (state.mode === 'crop') {
      const cd = state.cropD ?? { ...crop }
      const m = Math.min(20 / P.k, Math.max(8 / P.k, Math.min(cd.w, cd.h) * 0.32))
      const near = (a: number, b: number) => Math.abs(a - b) <= m
      const L = near(P.x, cd.x)
      const R = near(P.x, cd.x + cd.w)
      const T = near(P.y, cd.y)
      const B = near(P.y, cd.y + cd.h)
      const inside = P.x > cd.x && P.x < cd.x + cd.w && P.y > cd.y && P.y < cd.y + cd.h
      const grab = (L || R || T || B) && P.x >= cd.x - m && P.x <= cd.x + cd.w + m && P.y >= cd.y - m && P.y <= cd.y + cd.h + m
      if (grab) {
        move = (ev) => {
          const q = point(ev, crop)
          let x1 = cd.x, y1 = cd.y, x2 = cd.x + cd.w, y2 = cd.y + cd.h
          if (L) x1 = clampX(q.x)
          if (R) x2 = clampX(q.x)
          if (T) y1 = clampY(q.y)
          if (B) y2 = clampY(q.y)
          live.current = {
            cropD: fixImageCropRatio(
              { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) },
              state.ratio,
              null,
              null,
              bw,
              bh,
            ),
          }
          paint(true)
        }
      } else if (inside && cd.w && cd.h) {
        const ox = P.x - cd.x, oy = P.y - cd.y
        move = (ev) => {
          const q = point(ev, crop)
          live.current = {
            cropD: {
              x: Math.min(Math.max(0, bw - cd.w), Math.max(0, q.x - ox)),
              y: Math.min(Math.max(0, bh - cd.h), Math.max(0, q.y - oy)),
              w: Math.min(cd.w, bw),
              h: Math.min(cd.h, bh),
            },
          }
          paint(true)
        }
      } else {
        move = (ev) => {
          const q = point(ev, crop)
          live.current = {
            cropD: fixImageCropRatio(
              { x: Math.min(P.x, clampX(q.x)), y: Math.min(P.y, clampY(q.y)), w: Math.abs(clampX(q.x) - P.x), h: Math.abs(clampY(q.y) - P.y) },
              state.ratio,
              P.x,
              P.y,
              bw,
              bh,
            ),
          }
          paint(true)
        }
      }
      up = () => {
        done()
        const box = live.current?.cropD
        live.current = null
        if (box && box.w > 8 && box.h > 8) apply({ cropD: box })
        else paint(true)
      }
      document.addEventListener('mousemove', move)
      document.addEventListener('mouseup', up)
      return
    }

    // ── Eraser tool: click or drag across non-pin ops to erase ──
    if (state.tool === '橡皮擦') {
      const eraseAt = (x: number, y: number) => {
        setEd((current) => {
          const idx = hit(current.ops, x, y)
          if (idx < 0 || current.ops[idx]?.t === 'pin') return current
          return {
            ...current,
            ops: current.ops.filter((_op, i) => i !== idx),
            past: [...current.past, current.ops],
            future: [],
            sel: null,
          }
        })
      }
      eraseAt(P.x, P.y)
      move = (ev) => {
        const q = point(ev, crop)
        eraseAt(q.x, q.y)
      }
      up = () => done()
      document.addEventListener('mousemove', move)
      document.addEventListener('mouseup', up)
      return
    }

    const under = state.tool === '文字' || state.tool === '评论' ? hit(state.ops, P.x, P.y) : -1
    const underOp = under >= 0 ? state.ops[under] : undefined
    const mine = Boolean(underOp && ((state.tool === '文字' && underOp.t === 'text') || (state.tool === '评论' && underOp.t === 'pin')))
    if (mine && underOp!.t === 'text' && e.detail === 2) {
      editText(under)
      return
    }
    if (state.tool === '文字' && !mine) {
      apply({ ti: { x: P.x, y: P.y, s: state.tiS, v: '' }, sel: null })
      return
    }
    if (state.tool === '评论' && !mine) {
      const n = state.ops.reduce((max, op) => Math.max(max, op.t === 'pin' ? op.n : 0), 0) + 1
      apply({ pin: { x: P.x, y: P.y, n, v: '', atts: [] }, sel: null })
      return
    }

    // Hit-test existing ops (Select & Move, double-click text, click/drag pin or drawn op)
    const hitIndex = hit(state.ops, P.x, P.y)
    if (hitIndex >= 0) {
      const target = state.ops[hitIndex]!
      if (target.t === 'text' && e.detail === 2) {
        editText(hitIndex)
        return
      }
      let moved = false
      move = (ev) => {
        const q = point(ev, crop)
        const dx = q.x - P.x, dy = q.y - P.y
        if (!moved && Math.abs(dx) + Math.abs(dy) < 2 / P.k) return
        moved = true
        live.current = { ops: state.ops.map((op, index) => (index === hitIndex ? shiftImageOp(target, dx, dy) : op)) }
        paint(true)
      }
      up = () => {
        done()
        const current = live.current
        live.current = null
        if (current?.ops) commitOps(current.ops, { sel: target.t === 'pin' ? null : hitIndex })
        else if (target.t === 'pin') openPin(hitIndex)
        else apply({ sel: hitIndex })
      }
      document.addEventListener('mousemove', move)
      document.addEventListener('mouseup', up)
      return
    }

    if (state.tool === '选择') {
      apply({ sel: null })
      return
    }

    const tool = state.tool
    const make = (q: { x: number; y: number }, shift: boolean): ImageAnnotationOp | null => {
      if (tool === '箭头') return { t: 'arrow', x1: P.x, y1: P.y, x2: q.x, y2: q.y, c: state.color, lw: state.lw }
      let w = q.x - P.x, h = q.y - P.y
      if (shift && (tool === '矩形' || tool === '椭圆')) {
        const side = Math.max(Math.abs(w), Math.abs(h))
        w = (w < 0 ? -1 : 1) * side
        h = (h < 0 ? -1 : 1) * side
      }
      const box = { x: Math.min(P.x, P.x + w), y: Math.min(P.y, P.y + h), w: Math.abs(w), h: Math.abs(h) }
      if (tool === '矩形') return { t: 'rect', c: state.color, lw: state.lw, ...box }
      if (tool === '椭圆') return { t: 'oval', c: state.color, lw: state.lw, ...box }
      if (tool === '马赛克') return { t: 'mosaic', ...box }
      return null
    }

    const brush = tool === '画笔' ? 'pen' : tool === '马赛克' && state.mz === '涂抹' ? 'mzpen' : ''
    if (brush) {
      const pts: (readonly [number, number])[] = [[P.x, P.y]]
      const makeOp = (): ImageAnnotationOp =>
        brush === 'pen'
          ? { t: 'pen', pts: [...pts], c: state.color, lw: state.lw }
          : { t: 'mzpen', pts: [...pts], lw: state.lw }
      move = (ev) => {
        const q = point(ev, crop)
        pts.push([clampX(q.x), clampY(q.y)])
        live.current = { op: makeOp() }
        paint(true)
      }
      up = () => {
        done()
        live.current = null
        if (pts.length > 1 || brush === 'mzpen') commitOps([...state.ops, makeOp()], { sel: null })
        else paint(true)
      }
    } else {
      const marquee = tool === '马赛克'
      const at = (ev: MouseEvent) => {
        const q = point(ev, crop)
        return { x: clampX(q.x), y: clampY(q.y) }
      }
      move = (ev) => {
        const op = make(at(ev), ev.shiftKey)
        if (!op) return
        live.current = marquee && 'w' in op ? { box: { x: op.x, y: op.y, w: op.w, h: op.h } } : { op }
        paint(true)
      }
      up = (ev) => {
        done()
        const op = make(at(ev), ev.shiftKey)
        live.current = null
        const big = op && (op.t === 'arrow' ? Math.abs(op.x2 - op.x1) + Math.abs(op.y2 - op.y1) > 6 * gauge : 'w' in op && op.w > 4 * gauge && op.h > 4 * gauge)
        if (op && big) commitOps([...state.ops, op], { sel: null })
        else paint(true)
      }
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  const hoverMove = (event: SyntheticEvent<HTMLElement>) => {
    const state = edRef.current
    if (!baseRef.current) return
    if (state.mode === 'crop') {
      const crop = cropOf(state)
      const P = point(event.nativeEvent as MouseEvent, crop)
      const cd = state.cropD ?? crop
      const m = Math.min(20 / P.k, Math.max(8 / P.k, Math.min(cd.w, cd.h) * 0.32))
      const near = (a: number, b: number) => Math.abs(a - b) <= m
      const L = near(P.x, cd.x), R = near(P.x, cd.x + cd.w), T = near(P.y, cd.y), B = near(P.y, cd.y + cd.h)
      const inRange = P.x >= cd.x - m && P.x <= cd.x + cd.w + m && P.y >= cd.y - m && P.y <= cd.y + cd.h + m
      let nextCursor = 'crosshair'
      if (inRange && ((L && T) || (R && B))) nextCursor = 'nwse-resize'
      else if (inRange && ((R && T) || (L && B))) nextCursor = 'nesw-resize'
      else if (inRange && (T || B)) nextCursor = 'ns-resize'
      else if (inRange && (L || R)) nextCursor = 'ew-resize'
      else if (P.x > cd.x && P.x < cd.x + cd.w && P.y > cd.y && P.y < cd.y + cd.h) nextCursor = 'move'
      setCropHoverCursor((cur) => (cur === nextCursor ? cur : nextCursor))
      return
    }
    const brush = state.tool === '画笔' || (state.tool === '马赛克' && state.mz === '涂抹')
    if (!brush) {
      if (hover.current) {
        hover.current = null
        paint(true)
      }
      return
    }
    const P = point(event.nativeEvent as MouseEvent, cropOf(state))
    hover.current = { x: P.x, y: P.y }
    if (hoverFrame.current) return
    hoverFrame.current = requestAnimationFrame(() => {
      hoverFrame.current = 0
      paint(true)
    })
  }

  const hoverLeave = () => {
    if (hover.current) {
      hover.current = null
      paint(true)
    }
  }

  const keyRef = useRef<(event: KeyboardEvent) => void>(() => undefined)
  keyRef.current = (event) => {
    const target = event.target
    if (target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    // Let arrow keys on toolbar / grip handle operate natively without swallowing
    if (
      target instanceof HTMLElement
      && (target.closest('[role="toolbar"]') || target.classList.contains('hbs-media-dock__grip'))
      && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Tab'].includes(event.key)
    ) {
      return
    }
    const state = edRef.current
    const key = event.key.toLowerCase()
    const mod = event.ctrlKey || event.metaKey
    const swallow = () => {
      event.preventDefault()
      event.stopPropagation()
    }
    if (mod && key === 'z' && !event.shiftKey) { swallow(); undo(); return }
    if (mod && (key === 'y' || (key === 'z' && event.shiftKey))) { swallow(); redo(); return }
    if (key === 'escape') {
      swallow()
      if (state.pin) apply({ pin: null })
      else if (state.ti) apply({ ti: null })
      else if (state.mode === 'crop') apply({ mode: null, cropD: null, tool: '箭头' })
      else if (state.ask) apply({ ask: false })
      else onExit()
      return
    }
    if (key === 'enter') {
      // Do not intercept Enter when keyboard focus is on a button inside the dialog/toolbar
      if (target instanceof HTMLButtonElement) return
      swallow()
      if (state.mode === 'crop') applyCrop()
      else save()
      return
    }
    if ((key === 'delete' || key === 'backspace') && state.sel !== null && !state.ti && !state.pin) {
      swallow()
      removeSelected()
      return
    }
    if (mod || key.length > 1) event.stopPropagation()
  }

  useEffect(() => {
    const listener = (event: KeyboardEvent) => keyRef.current(event)
    document.addEventListener('keydown', listener, true)
    return () => {
      document.removeEventListener('keydown', listener, true)
      if (hoverFrame.current) cancelAnimationFrame(hoverFrame.current)
    }
  }, [])

  const resolution = `${Math.round(cr.w)} × ${Math.round(cr.h)}`
  const statusSummary = ed.ops.length
    ? uiText('已标注 {{count}} 处', { count: ed.ops.length })
    : uiText('还没有标注')

  const resetRef = useRef(reset)
  resetRef.current = reset
  const onHeaderStateChangeRef = useRef(onHeaderStateChange)
  onHeaderStateChangeRef.current = onHeaderStateChange

  useEffect(() => {
    onHeaderStateChangeRef.current?.({
      resolution,
      statusSummary,
      askReset: ed.ask,
      onAskReset: () => apply({ ask: true }),
      onConfirmReset: () => resetRef.current(),
      onCancelReset: () => apply({ ask: false }),
    })
  }, [apply, ed.ask, resolution, statusSummary])

  if (!base) {
    return showLoadingPlaceholder
      ? <div className="hbs-media-lightbox__state" role="status">{uiText('正在加载媒体预览…')}</div>
      : null
  }

  const colors = palette()
  const selected = ed.sel !== null ? ed.ops[ed.sel] : undefined
  const selectedBox = selected ? bounds(selected) : null

  const textSize = ed.ti?.s ?? ed.tiS
  const textPx = ed.ti ? Math.max(10, ed.ti.s * gauge * K) : 16
  const textHeight = Math.round(textPx * 1.25)
  let textWidth = Math.round(textPx * 1.1)
  if (ed.ti) {
    const width = measure(ed.ti.v, textPx) || ed.ti.v.length * textPx * 0.62
    const room = Math.max(40, CW - (ed.ti.x - cr.x) * K - 14)
    textWidth = Math.max(textWidth, Math.min(room, Math.round(width + textPx * 0.66)))
  }

  const displayedOps = livePins ?? ed.ops
  const pinOpsWithIndices = displayedOps.flatMap((op, idx) => (op.t === 'pin' ? [{ op, idx }] : []))
  const commentCount = pinOpsWithIndices.length

  // Compute stage-local clamped position for PinCompose so docked/contained panes never overflow or scroll
  let pinPopoverStyle: CSSProperties | undefined
  if (ed.pin) {
    const wrapEl = canvasWrapRef.current
    const stageEl = wrapEl?.parentElement ?? null
    const stageRect = stageEl?.getBoundingClientRect()
    const wrapRect = wrapEl?.getBoundingClientRect()
    const hasStageLayout = Boolean(stageRect && stageRect.width > 0 && stageRect.height > 0)
    const containerW = hasStageLayout ? stageRect!.width : Math.max(CW + 40, stageBounds.width + 40)
    const containerH = hasStageLayout ? stageRect!.height : Math.max(CH + 124, stageBounds.height + 124)
    const originLeft =
      hasStageLayout && wrapRect && wrapRect.width > 0
        ? wrapRect.left - stageRect!.left
        : (containerW - CW) / 2
    const originTop =
      hasStageLayout && wrapRect && wrapRect.height > 0
        ? wrapRect.top - stageRect!.top
        : (containerH - CH) / 2
    const pinX = originLeft + (ed.pin.x - cr.x) * K
    const pinY = originTop + (ed.pin.y - cr.y) * K
    const pad = 12
    const gap = 22
    const topSafe = 52
    const bottomSafe = 104
    const estHeight = 96
    const popWidth = Math.max(200, Math.min(PIN_COMPOSE_WIDTH, Math.round(containerW - pad * 2)))
    const maxLeft = Math.max(pad, Math.round(containerW - popWidth - pad))
    const maxTop = Math.max(topSafe, Math.round(containerH - bottomSafe - estHeight))

    let left: number
    let top: number
    if (pinX + gap + popWidth <= containerW - pad) {
      left = Math.max(pad, Math.round(pinX + gap))
      top = Math.max(topSafe, Math.min(maxTop, Math.round(pinY - 24)))
    } else if (pinX - gap - popWidth >= pad) {
      left = Math.min(maxLeft, Math.round(pinX - gap - popWidth))
      top = Math.max(topSafe, Math.min(maxTop, Math.round(pinY - 24)))
    } else {
      left = Math.max(pad, Math.min(maxLeft, Math.round(pinX - popWidth / 2)))
      top =
        pinY + gap + estHeight <= containerH - bottomSafe
          ? Math.max(topSafe, Math.round(pinY + gap))
          : Math.max(topSafe, Math.min(maxTop, Math.round(pinY - gap - estHeight)))
    }

    pinPopoverStyle = {
      position: 'absolute',
      left: `${left}px`,
      top: `${top}px`,
      width: `${popWidth}px`,
      maxWidth: `calc(100% - ${pad * 2}px)`,
      zIndex: 24,
    }
  }

  const stageCursor = ed.mode === 'crop'
    ? cropHoverCursor
    : ed.tool === '评论'
      ? pinCursor(colors.accent)
      : ed.tool === '文字'
        ? 'text'
        : ed.tool === '选择'
          ? 'default'
          : 'crosshair'

  const showColorsInSubbar = STROKE_TOOLS.includes(ed.tool) || ed.tool === '文字'

  return (
    <>
      {showStrokeSlider && (
        <div className="hbs-stage-slider-pill">
          <label htmlFor={sliderId} className="hbs-media-lightbox__sr-status">
            {uiText('粗细')}
          </label>
          <span className="hbs-stage-slider-pill__dot-wrap" aria-hidden="true">
            <span
              className="hbs-stage-slider-pill__dot"
              style={{
                width: `${Math.max(4, Math.min(16, ed.lw * 2 + 2))}px`,
                height: `${Math.max(4, Math.min(16, ed.lw * 2 + 2))}px`,
                background: ed.tool === '马赛克' ? 'var(--accent)' : (ed.color === 'accent' ? 'var(--accent)' : ed.color),
                border: ed.color === '#FFFFFF' ? '1px solid rgba(15,23,42,0.4)' : undefined,
              }}
            />
          </span>
          <div className="hbs-stage-slider-pill__track-box">
            <input
              ref={sliderRef}
              id={sliderId}
              type="range"
              className="hbs-stage-range"
              min={1}
              max={8}
              step={1}
              value={ed.lw}
              aria-valuetext={uiText('粗细 {{value}}', { value: ed.lw })}
              title={uiText('粗细 {{value}}', { value: ed.lw })}
              onChange={(event) => setStrokeWidth(Number(event.currentTarget.value))}
            />
          </div>
        </div>
      )}

      <div
        ref={canvasWrapRef}
        className="hbs-media-lightbox__canvas-wrap"
        style={{ width: `${CW}px`, height: `${CH}px` }}
      >
        <canvas
          ref={canvasRef}
          width={backingW}
          height={backingH}
          data-logical-width={CW}
          data-logical-height={CH}
          className="hbs-media-lightbox__canvas"
          style={{ width: `${CW}px`, height: `${CH}px`, cursor: stageCursor }}
          onMouseDown={down}
          onMouseMove={hoverMove}
          onMouseLeave={hoverLeave}
        />

        {/* Constant screen-size interactive DOM comment pins */}
        {ed.mode !== 'crop' && pinOpsWithIndices.map(({ op, idx }) => {
          if (op.t !== 'pin') return null
          const isEditingThis = ed.pin?.edit === idx
          const notePreview = op.txt?.trim() ?? ''
          const pinLabel = notePreview
            ? uiText('评论 #{{number}}：{{note}}', { number: op.n, note: notePreview })
            : uiText('评论 #{{number}}（点击编辑或拖动）', { number: op.n })
          return (
            <button
              key={`pin-${op.n}-${idx}`}
              type="button"
              className="hbs-stage-pin"
              data-pin-number={op.n}
              data-active={isEditingThis ? '1' : undefined}
              aria-label={pinLabel}
              data-hbs-tooltip={pinLabel}
              style={{
                left: `${(op.x - cr.x) * K}px`,
                top: `${(op.y - cr.y) * K}px`,
              }}
              onPointerDown={(event) => handlePinPointerDown(event, idx)}
              onClick={(event) => {
                event.stopPropagation()
                if (pinDraggedRef.current) {
                  pinDraggedRef.current = false
                  return
                }
                openPin(idx)
              }}
            >
              {op.n}
            </button>
          )
        })}

        {/* Pending uncommitted new pin indicator while typing in compose */}
        {ed.pin && ed.pin.edit === undefined && (
          <span
            aria-hidden="true"
            className="hbs-stage-pin"
            data-active="1"
            style={{
              left: `${(ed.pin.x - cr.x) * K}px`,
              top: `${(ed.pin.y - cr.y) * K}px`,
              pointerEvents: 'none',
            }}
          >
            {ed.pin.n}
          </span>
        )}

        {/* Selected shape/text floating action chip */}
        {Boolean(selected && selected.t !== 'pin' && !ed.ti && !ed.pin && ed.mode !== 'crop') && selectedBox && (
          <div
            className="hbs-media-lightbox__pill"
            style={{
              position: 'absolute',
              left: `${Math.round(Math.max(0, (selectedBox.x - cr.x) * K))}px`,
              top: `${Math.round(Math.max(4, (selectedBox.y - cr.y) * K - 36))}px`,
              padding: '2px 6px',
              gap: '4px',
              zIndex: 10,
            }}
          >
            <span className="hbs-media-lightbox__meta">{selected ? uiText(IMAGE_ANNOTATION_OP_NAMES[selected.t]) : ''}</span>
            {selected?.t === 'text' && (
              <button
                type="button"
                className="hbs-media-lightbox__btn"
                style={{ minBlockSize: '22px', padding: '0 6px', fontSize: '11px' }}
                onClick={() => {
                  if (edRef.current.sel !== null && edRef.current.ops[edRef.current.sel]?.t === 'text') {
                    editText(edRef.current.sel)
                  }
                }}
              >
                {uiText('改文字')}
              </button>
            )}
            <button
              type="button"
              className="hbs-media-lightbox__btn hbs-media-lightbox__btn--danger"
              style={{ minBlockSize: '22px', minInlineSize: '22px', padding: '0 4px' }}
              aria-label={uiText('删除')}
              data-hbs-tooltip={uiText('删除')}
              onClick={removeSelected}
            >
              <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                <path d="M3 6h18" />
                <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              </svg>
            </button>
          </div>
        )}

        {/* In-place WYSIWYG text annotation input */}
        {ed.ti && (
          <input
            ref={(element) => { textInput.current = element }}
            type="text"
            aria-label={uiText('标注文字')}
            value={ed.ti.v}
            onChange={(event: ChangeEvent<HTMLInputElement>) => {
              const value = event.currentTarget.value
              setEd((current) => (current.ti ? { ...current, ti: { ...current.ti, v: value } } : current))
            }}
            onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
              event.stopPropagation()
              if (event.key === 'Enter') {
                event.preventDefault()
                commitText()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                apply({ ti: null })
              }
            }}
            style={{
              position: 'absolute',
              left: `${Math.round((ed.ti.x - cr.x) * K - 4)}px`,
              top: `${Math.round((ed.ti.y - cr.y) * K - textPx * 0.125 - 2)}px`,
              width: `${textWidth}px`,
              height: `${textHeight}px`,
              fontSize: `${Math.round(textPx)}px`,
              fontWeight: 600,
              fontFamily: '"Inter","PingFang SC","Microsoft YaHei",sans-serif',
              color: ed.color === 'accent' ? 'var(--accent)' : ed.color,
              background: 'color-mix(in srgb, var(--surface-elevated) 84%, transparent)',
              border: '1.5px solid var(--accent)',
              borderRadius: '5px',
              padding: '0 4px',
              outline: 'none',
              zIndex: 12,
            }}
          />
        )}
      </div>

      {/* Viewport-clamped PinCompose popover */}
      {ed.pin && pinPopoverStyle && (
        <div
          data-screen-label="图片钉评论"
          style={pinPopoverStyle}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div style={{ position: 'relative' }}>
            <WorkbenchAnnotation
              key={`${ed.pin.n}:${ed.pin.edit ?? 'new'}`}
              mode="compose"
              quote={imagePinAnchorText(ed.pin, cr)}
              note={ed.pin.v}
              attachments={ed.pin.atts.map((att) => ({
                id: att.id,
                blobId: att.id,
                type: att.type,
                name: att.name,
                mimeType: att.mimeType,
                byteLength: att.size,
              }))}
              onSave={async (input) => submitPin(input)}
              onClose={() => apply({ pin: null })}
            />
            {ed.pin.edit !== undefined && (
              <button
                type="button"
                aria-label={uiText('删掉这条评论')}
                data-hbs-tooltip={uiText('删掉这条评论')}
                onClick={deletePin}
                className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon hbs-media-lightbox__btn--danger"
                style={{
                  position: 'absolute',
                  top: '6px',
                  right: '30px',
                  minInlineSize: '24px',
                  minBlockSize: '24px',
                  zIndex: 3,
                }}
              >
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 6h18" />
                  <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                </svg>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Draggable Floating Dock + Contextual Subbar */}
      <div
        ref={dockShellRef}
        className={`hbs-media-dock-shell${dockFree ? ' hbs-media-dock-shell--free' : ''}`}
        style={dockPositionStyle}
      >
        {/* Contextual secondary bar directly above the main floating dock */}
        <div data-screen-label="图片编辑器二级工具条" className="hbs-media-subbar">
          {ed.mode === 'crop' ? (
            <>
              <div role="radiogroup" aria-label={uiText('裁剪比例')} className="hbs-media-dock__group">
                {IMAGE_CROP_RATIOS.map((ratio) => (
                  <button
                    key={ratio}
                    type="button"
                    role="radio"
                    aria-checked={ed.ratio === ratio}
                    aria-pressed={ed.ratio === ratio}
                    className="hbs-media-lightbox__btn"
                    style={{ minBlockSize: '24px', padding: '0 8px', fontSize: '11.5px' }}
                    onClick={() => {
                      apply(
                        ed.cropD
                          ? { ratio, cropD: fixImageCropRatio(ed.cropD, ratio, null, null, bw, bh) }
                          : { ratio },
                      )
                    }}
                  >
                    {uiText(ratio)}
                  </button>
                ))}
              </div>
              <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />
              <span className="hbs-media-lightbox__meta">{uiText('Enter 确认裁剪 · Esc 退出裁剪态')}</span>
            </>
          ) : ed.tool === '评论' ? (
            <span>
              {commentCount > 0
                ? `${commentCount === 1 ? uiText('1 条评论') : uiText('{{count}} 条评论', { count: commentCount })} · ${uiText('点图上任意处钉一条评论 · 点已钉的编号可改')}`
                : uiText('点图上任意处钉一条评论 · 点已钉的编号可改')}
            </span>
          ) : (
            <>
              {ed.tool === '文字' && (
                <div role="radiogroup" aria-label={uiText('字号')} className="hbs-media-dock__group">
                  {IMAGE_TEXT_SIZES.map(([label, size]) => (
                    <button
                      key={label}
                      type="button"
                      role="radio"
                      aria-checked={textSize === size}
                      aria-pressed={textSize === size}
                      className="hbs-media-lightbox__btn"
                      style={{ minBlockSize: '24px', padding: '0 7px', fontSize: '11.5px' }}
                      onClick={() => setTextSize(size)}
                    >
                      {uiText(label)}
                    </button>
                  ))}
                </div>
              )}

              {ed.tool === '马赛克' && (
                <div role="radiogroup" aria-label={uiText('马赛克')} className="hbs-media-dock__group">
                  {(['涂抹', '选区'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={ed.mz === mode}
                      aria-pressed={ed.mz === mode}
                      className="hbs-media-lightbox__btn"
                      style={{ minBlockSize: '24px', padding: '0 8px', fontSize: '11.5px' }}
                      onClick={() => {
                        writePref({ mz: mode })
                        apply({ mz: mode, sel: null })
                      }}
                    >
                      {uiText(mode)}
                    </button>
                  ))}
                </div>
              )}

              {showColorsInSubbar && (
                <div role="radiogroup" aria-label={uiText('颜色')} className="hbs-media-dock__group" style={{ gap: '6px' }}>
                  {IMAGE_ANNOTATION_COLORS.map(([value, name]) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-label={uiText(name)}
                      data-hbs-tooltip={uiText(name)}
                      aria-checked={ed.color === value}
                      className="hbs-media-swatch"
                      style={{ background: value === 'accent' ? 'var(--accent)' : value }}
                      onClick={() => setColor(value)}
                    />
                  ))}
                </div>
              )}

              {ed.tool === '文字' && (
                <>
                  <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />
                  <span className="hbs-media-lightbox__meta">{uiText('点图上任意处写字 · 双击已落的文字可再编辑')}</span>
                </>
              )}
              {ed.tool === '马赛克' && (
                <>
                  <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />
                  <span className="hbs-media-lightbox__meta">{uiText('保存后不可恢复')}</span>
                </>
              )}
              {ed.tool === '橡皮擦' && (
                <span className="hbs-media-lightbox__meta">{uiText('橡皮擦')} · Delete</span>
              )}
              {ed.tool === '选择' && (
                <span className="hbs-media-lightbox__meta">{uiText('选择与移动')} · Delete</span>
              )}
            </>
          )}
        </div>

        {/* Main Draggable Floating Toolbar Pill */}
        <div
          ref={dockRef}
          role="toolbar"
          aria-label={uiText('编辑图片')}
          className="hbs-media-dock"
          {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
        >
          {(() => {
            const gripNode = renderDockGrip()
            if (gripNode === null || gripNode === undefined || gripNode === false) return null
            return (
              <>
                {gripNode}
                <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />
              </>
            )
          })()}

          {ed.mode === 'crop' ? (
            <div role="group" aria-label="crop-actions" className="hbs-media-dock__group">
              <button
                type="button"
                className="hbs-media-lightbox__btn hbs-media-lightbox__btn--primary"
                aria-label={uiText('确认裁剪')}
                data-hbs-tooltip={uiText('确认裁剪')} data-hbs-tooltip-shortcut="Enter"
                onClick={applyCrop}
              >
                {uiText('确认裁剪')}
              </button>
              <button
                type="button"
                className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                aria-label={uiText('退出裁剪态')}
                data-hbs-tooltip={uiText('退出裁剪态')} data-hbs-tooltip-shortcut="Esc"
                onClick={() => apply({ mode: null, cropD: null, tool: '箭头' })}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>
          ) : (
            <>
              <div role="group" aria-label="markup-tools" className="hbs-media-dock__group">
                {DRAWABLE_TOOLS.map((tool) => {
                  const label = tool === '选择' ? uiText('选择与移动') : uiText(tool)
                  return (
                    <button
                      key={tool}
                      type="button"
                      className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                      aria-label={tool === '选择' ? label : tool}
                      data-hbs-tooltip={label}
                      aria-pressed={ed.tool === tool}
                      onClick={() => setTool(tool)}
                    >
                      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                        <path d={TOOL_ICONS[tool][0]} />
                        {TOOL_ICONS[tool][1] ? <path d={TOOL_ICONS[tool][1]} /> : null}
                      </svg>
                    </button>
                  )
                })}
              </div>

              <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />

              <div role="group" aria-label="stage-modes" className="hbs-media-dock__group">
                {pinsEnabled && (
                  <button
                    type="button"
                    className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                    aria-label={uiText('评论')}
                    data-hbs-tooltip={uiText('评论 · 文字进批注，图上只留编号')}
                    aria-pressed={ed.tool === '评论'}
                    onClick={() => setTool('评论')}
                  >
                    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                      <path d={TOOL_ICONS.评论[0]} />
                    </svg>
                  </button>
                )}
                <button
                  type="button"
                  className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                  aria-label={uiText('裁剪')}
                  data-hbs-tooltip={uiText('裁剪')}
                  aria-pressed={false}
                  onClick={() => setTool('裁剪')}
                >
                  <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d={TOOL_ICONS.裁剪[0]} />
                    <path d={TOOL_ICONS.裁剪[1]} />
                  </svg>
                </button>
              </div>

              <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />

              <div role="group" aria-label="history-actions" className="hbs-media-dock__group">
                <button
                  type="button"
                  className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                  aria-label={uiText('撤销')}
                  data-hbs-tooltip={uiText('撤销')} data-hbs-tooltip-shortcut="Ctrl+Z"
                  aria-disabled={!ed.past.length ? 'true' : undefined}
                  onClick={() => { if (ed.past.length) undo() }}
                >
                  <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9 14 4 9l5-5" />
                    <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                  aria-label={uiText('重做')}
                  data-hbs-tooltip={uiText('重做')} data-hbs-tooltip-shortcut="Ctrl+Y"
                  aria-disabled={!ed.future.length ? 'true' : undefined}
                  onClick={() => { if (ed.future.length) redo() }}
                >
                  <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m15 14 5-5-5-5" />
                    <path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5 5.5 5.5 0 0 0 9.5 20H13" />
                  </svg>
                </button>
              </div>

              <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />

              <div role="group" aria-label="commit-actions" className="hbs-media-dock__group">
                <button
                  type="button"
                  className="hbs-media-lightbox__btn hbs-media-lightbox__btn--primary"
                  aria-label={uiText('保存')}
                  data-hbs-tooltip={uiText('保存')} data-hbs-tooltip-shortcut="Enter"
                  onClick={save}
                >
                  {uiText('保存')}
                </button>
                <button
                  type="button"
                  className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                  aria-label={uiText('退出编辑')}
                  data-hbs-tooltip={uiText('退出编辑')} data-hbs-tooltip-shortcut="Esc"
                  onClick={onExit}
                >
                  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M18 6 6 18" />
                    <path d="m6 6 12 12" />
                  </svg>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  )
}
