// SPDX-License-Identifier: MPL-2.0
import { t } from '../i18n.ts'

export type FancyCaptionStyleId = 'variety' | 'doc' | 'ktv' | 'speaker' | 'gold' | 'clear'

export interface CaptionWordTiming {
  readonly wordId: string
  readonly text: string
  readonly outputStartUs: number
  readonly outputEndUs: number
}

export interface CaptionCueInput {
  readonly cueId: string
  readonly clipId: string
  readonly wordIds: readonly string[]
  readonly outputStartUs: number
  readonly outputEndUs: number
  readonly text: string
  readonly words: readonly CaptionWordTiming[]
  readonly styleId: string
  readonly speakerId?: string
}

export interface CaptionStrokeSpec {
  readonly color: string
  readonly widthRatio: number
}

export interface FancyCaptionStyleSpec {
  readonly id: FancyCaptionStyleId
  readonly name: string
  readonly isVip: false
  readonly fontWeight: number
  readonly sizeScale: number
  readonly textColor: string
  readonly activeWordColor: 'brand' | 'gold' | 'ink'
  readonly strokes: readonly CaptionStrokeSpec[]
  readonly backgroundColor?: string
  readonly leftAccentBar?: boolean
  readonly underlineActive?: boolean
  readonly ktvBounce?: boolean
  readonly speakerColored?: boolean
  readonly shadowColor?: string
}

export interface CaptionRenderOptions {
  readonly styleId?: string
  readonly brandPrimaryColor?: string
  readonly baseFontSizePx?: number
  readonly fontScale?: number
  readonly bottomSafeAreaPercent?: number
  readonly fontFamily?: string
  readonly maxWidthRatio?: number
}

export interface CaptionTokenSpan {
  readonly text: string
  readonly wordId?: string
  readonly startChar: number
  readonly endChar: number
  readonly isActive: boolean
  readonly isPast: boolean
  readonly progress: number
  readonly color: string
  readonly scale: number
  readonly offsetYRatio: number
  readonly underline: boolean
}

export interface ResolvedCaptionState {
  readonly cue: CaptionCueInput
  readonly style: FancyCaptionStyleSpec
  readonly brandPrimaryColor: string
  readonly speakerColor?: string
  readonly activeWordId: string | null
  readonly activeWordIndex: number
  readonly spans: readonly CaptionTokenSpan[]
  readonly fontSizePx: number
  readonly bottomSafeAreaRatio: number
  readonly maxWidthRatio: number
}

// Matches jianying-exporter/src/builders/textSegmentBuilder.ts 1:1
const SPEAKER_PALETTE: readonly string[] = [
  '#FFDE4D', // [1, 0.87, 0.3]
  '#66E6FF', // [0.4, 0.9, 1]
  '#FFA6DB', // [1, 0.65, 0.86]
  '#A6FFA8', // [0.65, 1, 0.66]
]

const GOLD_HEX = '#FFD138' // [1, 0.82, 0.22]
const WHITE_HEX = '#FFFFFF'
const BLACK_HEX = '#000000'
const DARK_INK_HEX = '#141414'
const DEFAULT_BRAND_PRIMARY = '#B0542F'
const DEFAULT_FONT_FAMILY =
  '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, -apple-system, sans-serif'

/**
 * 6 non-VIP local caption presets aligned 1:1 with backend `nonVipPresets.ts`
 * and design reference `FONTS`.
 */
export const FANCY_CAPTION_PRESETS: Readonly<Record<FancyCaptionStyleId, FancyCaptionStyleSpec>> = Object.freeze({
  variety: {
    id: 'variety',
    name: '综艺黄白双描边',
    isVip: false,
    fontWeight: 800,
    sizeScale: 1.45,
    textColor: WHITE_HEX,
    activeWordColor: 'gold',
    strokes: [
      { color: BLACK_HEX, widthRatio: 0.22 },
      { color: WHITE_HEX, widthRatio: 0.095 },
    ],
    shadowColor: 'rgba(255, 209, 56, 0.45)',
  },
  doc: {
    id: 'doc',
    name: '纪录片极简白底条',
    isVip: false,
    fontWeight: 500,
    sizeScale: 1.0,
    textColor: DARK_INK_HEX,
    activeWordColor: 'ink',
    strokes: [],
    backgroundColor: 'rgba(255, 255, 255, 0.92)',
    underlineActive: true,
  },
  ktv: {
    id: 'ktv',
    name: 'KTV 弹跳高亮',
    isVip: false,
    fontWeight: 800,
    sizeScale: 1.5,
    textColor: WHITE_HEX,
    activeWordColor: 'brand',
    strokes: [{ color: BLACK_HEX, widthRatio: 0.14 }],
    ktvBounce: true,
    shadowColor: 'rgba(0, 0, 0, 0.45)',
  },
  speaker: {
    id: 'speaker',
    name: '说话人分色',
    isVip: false,
    fontWeight: 600,
    sizeScale: 1.05,
    textColor: WHITE_HEX,
    activeWordColor: 'brand',
    strokes: [{ color: BLACK_HEX, widthRatio: 0.1 }],
    backgroundColor: 'rgba(20, 20, 20, 0.72)',
    speakerColored: true,
  },
  gold: {
    id: 'gold',
    name: '暗金财经',
    isVip: false,
    fontWeight: 600,
    sizeScale: 1.05,
    textColor: GOLD_HEX,
    activeWordColor: 'brand',
    strokes: [],
    backgroundColor: 'rgba(33, 29, 22, 0.88)', // #211D16
    leftAccentBar: true,
  },
  clear: {
    id: 'clear',
    name: '透明无框',
    isVip: false,
    fontWeight: 600,
    sizeScale: 1.08,
    textColor: WHITE_HEX,
    activeWordColor: 'brand',
    strokes: [],
    shadowColor: 'rgba(0, 0, 0, 0.85)',
  },
})

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

export function normalizeCaptionStyleId(styleId: string | undefined): FancyCaptionStyleId {
  if (styleId && Object.hasOwn(FANCY_CAPTION_PRESETS, styleId)) {
    return styleId as FancyCaptionStyleId
  }
  return 'clear'
}

/**
 * Deterministic speaker color hash identical to backend `textSegmentBuilder.ts`.
 */
export function resolveSpeakerColor(speakerId: string): string {
  let hash = 0
  for (const char of speakerId) {
    hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) >>> 0
  }
  return SPEAKER_PALETTE[hash % SPEAKER_PALETTE.length] ?? WHITE_HEX
}

function sanitizeColorToken(raw: string | undefined, fallback: string): string {
  const value = raw?.trim()
  if (!value) return fallback
  if (/^#(?:[a-f\d]{3}|[a-f\d]{6}|[a-f\d]{8})$/iu.test(value)) return value
  if (/^(?:rgb|rgba|hsl|hsla)\([^;{}<>\\]+\)$/iu.test(value)) return value
  return fallback
}

export function findActiveCaptionCue(
  subtitles: readonly CaptionCueInput[],
  playheadUs: number,
): CaptionCueInput | null {
  if (!Number.isFinite(playheadUs) || subtitles.length === 0) return null
  for (const cue of subtitles) {
    if (!cue.text || cue.outputEndUs <= cue.outputStartUs) continue
    if (playheadUs >= cue.outputStartUs && playheadUs < cue.outputEndUs) {
      return cue
    }
  }
  return null
}

/**
 * Resolves the active cue, word highlight spans, KTV bounce transforms, speaker color,
 * and normalized font metrics for a given `playheadUs`.
 */
export function resolveActiveCaptionState(
  subtitles: readonly CaptionCueInput[],
  playheadUs: number,
  frameHeight = 1080,
  options?: CaptionRenderOptions,
): ResolvedCaptionState | null {
  const cue = findActiveCaptionCue(subtitles, playheadUs)
  if (!cue) return null

  const styleId = normalizeCaptionStyleId(options?.styleId ?? cue.styleId)
  const style = FANCY_CAPTION_PRESETS[styleId]
  const brandPrimaryColor = sanitizeColorToken(options?.brandPrimaryColor, DEFAULT_BRAND_PRIMARY)
  const speakerColor = style.speakerColored && cue.speakerId ? resolveSpeakerColor(cue.speakerId) : undefined
  const baseTextColor = speakerColor ?? style.textColor

  const activeColor =
    style.activeWordColor === 'gold'
      ? GOLD_HEX
      : style.activeWordColor === 'ink'
        ? DARK_INK_HEX
        : brandPrimaryColor

  const spans: CaptionTokenSpan[] = []
  let activeWordId: string | null = null
  let activeWordIndex = -1
  let cursor = 0

  for (let i = 0; i < cue.words.length; i += 1) {
    const word = cue.words[i]!
    if (!word.text) continue
    const foundIndex = cue.text.indexOf(word.text, cursor)
    if (foundIndex < 0) continue

    if (foundIndex > cursor) {
      spans.push({
        text: cue.text.slice(cursor, foundIndex),
        startChar: cursor,
        endChar: foundIndex,
        isActive: false,
        isPast: playheadUs >= word.outputStartUs,
        progress: playheadUs >= word.outputStartUs ? 1 : 0,
        color: baseTextColor,
        scale: 1,
        offsetYRatio: 0,
        underline: false,
      })
    }

    const endChar = foundIndex + word.text.length
    const isActive = playheadUs >= word.outputStartUs && playheadUs < word.outputEndUs
    const isPast = playheadUs >= word.outputEndUs
    const duration = Math.max(1, word.outputEndUs - word.outputStartUs)
    const progress = isPast ? 1 : isActive ? clamp((playheadUs - word.outputStartUs) / duration, 0, 1) : 0

    if (isActive && activeWordId === null) {
      activeWordId = word.wordId
      activeWordIndex = i
    }

    // KTV bounce peaks quickly at word onset and settles smoothly.
    const bounceWave = style.ktvBounce && isActive ? Math.sin(Math.min(1, progress * 1.6) * Math.PI) : 0
    const scale = style.ktvBounce && isActive ? 1 + 0.12 * (0.5 + 0.5 * bounceWave) : 1
    const offsetYRatio = style.ktvBounce && isActive ? -0.14 * (0.65 + 0.35 * bounceWave) : 0

    spans.push({
      text: word.text,
      wordId: word.wordId,
      startChar: foundIndex,
      endChar,
      isActive,
      isPast,
      progress,
      color: isActive ? activeColor : baseTextColor,
      scale,
      offsetYRatio,
      underline: Boolean(style.underlineActive && isActive),
    })
    cursor = endChar
  }

  if (cursor < cue.text.length) {
    spans.push({
      text: cue.text.slice(cursor),
      startChar: cursor,
      endChar: cue.text.length,
      isActive: false,
      isPast: false,
      progress: 0,
      color: baseTextColor,
      scale: 1,
      offsetYRatio: 0,
      underline: false,
    })
  }

  if (spans.length === 0) {
    spans.push({
      text: cue.text,
      startChar: 0,
      endChar: cue.text.length,
      isActive: false,
      isPast: false,
      progress: 0,
      color: baseTextColor,
      scale: 1,
      offsetYRatio: 0,
      underline: false,
    })
  }

  const normalizedHeight = Math.max(180, frameHeight)
  const basePx = options?.baseFontSizePx ?? Math.max(14, Math.round(normalizedHeight * 0.036))
  const fontScale = clamp(options?.fontScale ?? 1, 0.5, 2.5)
  const fontSizePx = Math.max(12, Math.round(basePx * style.sizeScale * fontScale))
  const bottomSafeAreaRatio = clamp(options?.bottomSafeAreaPercent ?? 14, 4, 40) / 100
  const maxWidthRatio = clamp(options?.maxWidthRatio ?? 0.9, 0.4, 0.96)

  return {
    cue,
    style,
    brandPrimaryColor,
    ...(speakerColor ? { speakerColor } : {}),
    activeWordId,
    activeWordIndex,
    spans,
    fontSizePx,
    bottomSafeAreaRatio,
    maxWidthRatio,
  }
}

interface MeasuredLine {
  readonly spans: readonly (CaptionTokenSpan & { readonly width: number })[]
  readonly width: number
}

function wrapCaptionSpans(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  spans: readonly CaptionTokenSpan[],
  maxLineWidth: number,
): readonly MeasuredLine[] {
  const lines: MeasuredLine[] = []
  let current: Array<CaptionTokenSpan & { readonly width: number }> = []
  let currentWidth = 0

  for (const span of spans) {
    const measured = ctx.measureText(span.text).width * span.scale
    if (current.length > 0 && currentWidth + measured > maxLineWidth) {
      lines.push({ spans: current, width: currentWidth })
      current = []
      currentWidth = 0
    }
    current.push({ ...span, width: measured })
    currentWidth += measured
  }
  if (current.length > 0) {
    lines.push({ spans: current, width: currentWidth })
  }
  return lines
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

/**
 * Renders the resolved fancy caption directly onto a Canvas2D / OffscreenCanvas2D context.
 */
export function renderFancyCaption(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  state: ResolvedCaptionState,
  options?: Pick<CaptionRenderOptions, 'fontFamily'>,
): void {
  const fontFamily = options?.fontFamily ?? DEFAULT_FONT_FAMILY
  const { style, fontSizePx } = state
  const lineHeight = Math.round(fontSizePx * 1.32)
  const maxLineWidth = Math.max(80, canvasWidth * state.maxWidthRatio)

  ctx.save()
  ctx.font = `${style.fontWeight} ${fontSizePx}px ${fontFamily}`
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  const lines = wrapCaptionSpans(ctx, state.spans, maxLineWidth)
  if (lines.length === 0) {
    ctx.restore()
    return
  }

  const blockWidth = lines.reduce((acc, line) => Math.max(acc, line.width), 0)
  const blockHeight = lines.length * lineHeight
  const padX = style.backgroundColor ? Math.round(fontSizePx * 0.55) : 0
  const padY = style.backgroundColor ? Math.round(fontSizePx * 0.24) : 0
  const totalBoxHeight = blockHeight + padY * 2
  const bottomEdge = canvasHeight * (1 - state.bottomSafeAreaRatio)
  const boxTop = Math.max(8, bottomEdge - totalBoxHeight)
  const boxLeft = (canvasWidth - (blockWidth + padX * 2)) / 2

  if (style.backgroundColor) {
    ctx.save()
    ctx.fillStyle = style.backgroundColor
    const radius = style.leftAccentBar ? Math.round(fontSizePx * 0.14) : Math.round(fontSizePx * 0.24)
    drawRoundedRect(ctx, boxLeft, boxTop, blockWidth + padX * 2, totalBoxHeight, radius)
    ctx.fill()

    if (style.leftAccentBar) {
      const barWidth = Math.max(3, Math.round(fontSizePx * 0.12))
      ctx.fillStyle = state.brandPrimaryColor
      ctx.fillRect(boxLeft, boxTop, barWidth, totalBoxHeight)
    }
    ctx.restore()
  }

  lines.forEach((line, lineIdx) => {
    let x = (canvasWidth - line.width) / 2
    const centerY = boxTop + padY + lineIdx * lineHeight + lineHeight / 2

    for (const span of line.spans) {
      const spanCenterX = x + span.width / 2
      const spanCenterY = centerY + span.offsetYRatio * fontSizePx

      ctx.save()
      ctx.translate(spanCenterX, spanCenterY)
      if (Math.abs(span.scale - 1) > 0.001) {
        ctx.scale(span.scale, span.scale)
      }
      const drawX = -span.width / (2 * span.scale)

      if (style.shadowColor) {
        ctx.shadowColor = style.shadowColor
        ctx.shadowBlur = Math.max(2, Math.round(fontSizePx * 0.12))
        ctx.shadowOffsetX = 0
        ctx.shadowOffsetY = Math.max(1, Math.round(fontSizePx * 0.05))
      }

      // Outer-to-inner strokes (e.g. variety yellow/white/black double outline)
      for (const stroke of style.strokes) {
        ctx.strokeStyle = stroke.color
        ctx.lineWidth = Math.max(1, fontSizePx * stroke.widthRatio)
        ctx.strokeText(span.text, drawX, 0)
      }

      ctx.fillStyle = span.color
      ctx.fillText(span.text, drawX, 0)

      if (span.underline) {
        const underlineY = fontSizePx * 0.52
        ctx.fillStyle = span.color
        ctx.fillRect(drawX, underlineY, span.width / span.scale, Math.max(2, Math.round(fontSizePx * 0.08)))
      }

      ctx.restore()
      x += span.width
    }
  })

  ctx.restore()
}

export interface FancyCaptionRenderer {
  renderToContext(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    canvasWidth: number,
    canvasHeight: number,
    subtitles: readonly CaptionCueInput[],
    playheadUs: number,
    options?: CaptionRenderOptions,
  ): ResolvedCaptionState | null
  renderLayer(
    width: number,
    height: number,
    subtitles: readonly CaptionCueInput[],
    playheadUs: number,
    options?: CaptionRenderOptions,
  ): { readonly canvas: HTMLCanvasElement | OffscreenCanvas; readonly state: ResolvedCaptionState | null }
  dispose(): void
}

export function createFancyCaptionRenderer(): FancyCaptionRenderer {
  let layerCanvas: HTMLCanvasElement | OffscreenCanvas | null = null
  let layerCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null

  function ensureLayer(width: number, height: number) {
    const w = Math.max(2, Math.floor(width))
    const h = Math.max(2, Math.floor(height))
    if (!layerCanvas) {
      layerCanvas =
        typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(w, h)
          : Object.assign(document.createElement('canvas'), { width: w, height: h })
      layerCtx = layerCanvas.getContext('2d') as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D
        | null
    } else if (layerCanvas.width !== w || layerCanvas.height !== h) {
      layerCanvas.width = w
      layerCanvas.height = h
    }
    if (!layerCtx) throw new Error(t('无法初始化字幕画布上下文'))
    return { canvas: layerCanvas, ctx: layerCtx }
  }

  return {
    renderToContext(ctx, canvasWidth, canvasHeight, subtitles, playheadUs, options) {
      const state = resolveActiveCaptionState(subtitles, playheadUs, canvasHeight, options)
      if (!state) return null
      renderFancyCaption(ctx, canvasWidth, canvasHeight, state, options)
      return state
    },
    renderLayer(width, height, subtitles, playheadUs, options) {
      const { canvas, ctx } = ensureLayer(width, height)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      const state = resolveActiveCaptionState(subtitles, playheadUs, canvas.height, options)
      if (state) {
        renderFancyCaption(ctx, canvas.width, canvas.height, state, options)
      }
      return { canvas, state }
    },
    dispose() {
      layerCanvas = null
      layerCtx = null
    },
  }
}
