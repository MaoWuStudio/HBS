// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'

interface AdaptiveMinimapProps {
  contentVersion: string
  lineCount: number
  readLine: (lineNumber: number) => string
  visibleStartLine: number
  visibleEndLine: number
  themePreset?: string
  themeTokenOverrides?: Readonly<Record<string, string>>
  resetVersion?: number
  width?: number
  onNavigateToLine?: ((lineNumber: number) => void) | null
}

interface MinimapLineVisual {
  isBlank: boolean
  text: string
  tone: 'default' | 'comment' | 'keyword' | 'string'
}

interface MinimapViewportMetrics {
  height: number
  top: number
}

const MAX_MINIMAP_COLUMNS = 160
const MINIMAP_SIDE_PADDING = 6
const MINIMAP_TRACK_PADDING = 6
const MINIMAP_MIN_VIEWPORT_HEIGHT = 26
const MINIMAP_TEXT_RENDER_LINE_HEIGHT = 6.75
const MINIMAP_DEFAULT_VISIBLE_LINES = 220
const MINIMAP_MIN_VISIBLE_LINES = 48
const MINIMAP_MAX_VISIBLE_LINES = 440
const MINIMAP_ZOOM_STEP = 1.26
const MINIMAP_MIN_VISIBLE_COLUMNS = 28
const MINIMAP_WIDTH_ZOOM_STEP = 1.08
const MINIMAP_MAX_ZOOM_WIDTH_SCALE = 1.72

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function expandTabs(line: string) {
  return line.replaceAll('\t', '  ')
}

function classifyLineTone(trimmedLine: string): MinimapLineVisual['tone'] {
  if (/^(\/\/|#|\/\*|\*|--|<!--)/.test(trimmedLine)) {
    return 'comment'
  }

  if (/^(import|export|const|let|var|function|class|return|if|else|switch|case|for|while|async|await|type|interface|enum|public|private|protected|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|package|func|struct|impl|fn)\b/i.test(trimmedLine)) {
    return 'keyword'
  }

  if (/^["'`]/.test(trimmedLine)) {
    return 'string'
  }

  return 'default'
}

export function createAdaptiveMinimapLineVisual(line: string): MinimapLineVisual {
  const text = expandTabs(line)
    .slice(0, MAX_MINIMAP_COLUMNS)
    .replace(/\s+$/u, '')
  return {
    isBlank: text.length === 0,
    text,
    tone: classifyLineTone(text.trimStart()),
  }
}

function resolveCssColor(property: string, fallback: string) {
  if (typeof document === 'undefined') {
    return fallback
  }

  const value = getComputedStyle(document.documentElement).getPropertyValue(property).trim()
  return value || fallback
}

function resolveFontFamily() {
  if (typeof document === 'undefined') {
    return 'monospace'
  }

  return getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'monospace'
}

function resolveMinimapPalette() {
  return {
    background: resolveCssColor('--file-viewer-code-bg', '#10151f'),
    defaultFill: resolveCssColor('--file-viewer-code-token-default', '#8ea0bb'),
    commentFill: resolveCssColor('--file-viewer-code-token-comment', '#7d889b'),
    keywordFill: resolveCssColor('--file-viewer-code-token-keyword', '#63a0ff'),
    stringFill: resolveCssColor('--file-viewer-code-token-string', '#48b979'),
  }
}

function resolveToneFill(tone: MinimapLineVisual['tone'], palette: ReturnType<typeof resolveMinimapPalette>) {
  if (tone === 'comment') {
    return palette.commentFill
  }
  if (tone === 'keyword') {
    return palette.keywordFill
  }
  if (tone === 'string') {
    return palette.stringFill
  }
  return palette.defaultFill
}

export function resolveAdaptiveMinimapWindow(
  lineCount: number,
  visibleStartLine: number,
  visibleEndLine: number,
  maxVisibleLines = MINIMAP_DEFAULT_VISIBLE_LINES,
  preferredCenterLine?: number,
  preferredWindowStartLine?: number,
) {
  const safeLineCount = Math.max(1, Math.floor(lineCount))
  const windowLineCount = Math.min(safeLineCount, Math.max(1, Math.floor(maxVisibleLines)))
  const safeVisibleStart = clamp(visibleStartLine, 1, safeLineCount)
  const safeVisibleEnd = clamp(Math.max(safeVisibleStart, visibleEndLine), safeVisibleStart, safeLineCount)
  if (typeof preferredWindowStartLine === 'number') {
    const windowStartLine = clamp(
      Math.round(preferredWindowStartLine),
      1,
      Math.max(1, safeLineCount - windowLineCount + 1),
    )
    const windowEndLine = Math.min(safeLineCount, windowStartLine + windowLineCount - 1)
    return {
      safeLineCount,
      windowEndLine,
      windowLineCount,
      windowStartLine,
    }
  }

  const visibleCenterLine = clamp(
    typeof preferredCenterLine === 'number' ? Math.round(preferredCenterLine) : Math.round((safeVisibleStart + safeVisibleEnd) / 2),
    1,
    safeLineCount,
  )
  const unclampedStartLine = visibleCenterLine - Math.floor(windowLineCount / 2)
  const windowStartLine = clamp(unclampedStartLine, 1, Math.max(1, safeLineCount - windowLineCount + 1))
  const windowEndLine = Math.min(safeLineCount, windowStartLine + windowLineCount - 1)

  return {
    safeLineCount,
    windowEndLine,
    windowLineCount,
    windowStartLine,
  }
}

export function resolveAdaptiveMinimapVisibleLineBudget(zoomLevel: number) {
  const scaledBudget = MINIMAP_DEFAULT_VISIBLE_LINES / Math.pow(MINIMAP_ZOOM_STEP, zoomLevel)
  return clamp(Math.round(scaledBudget), MINIMAP_MIN_VISIBLE_LINES, MINIMAP_MAX_VISIBLE_LINES)
}

export function resolveAdaptiveMinimapVisibleColumnBudget(maxColumns: number, zoomLevel: number) {
  const scaledBudget = maxColumns / Math.pow(MINIMAP_ZOOM_STEP, zoomLevel * 0.82)
  return clamp(Math.round(scaledBudget), MINIMAP_MIN_VISIBLE_COLUMNS, maxColumns)
}

export function resolveAdaptiveMinimapZoomWidth(baseWidth: number, zoomLevel: number) {
  if (zoomLevel <= 0) {
    return baseWidth
  }

  const scaledWidth = baseWidth * Math.pow(MINIMAP_WIDTH_ZOOM_STEP, zoomLevel)
  return Math.round(clamp(scaledWidth, baseWidth, baseWidth * MINIMAP_MAX_ZOOM_WIDTH_SCALE))
}

export function resolveAdaptiveMinimapLayout(
  lineCount: number,
  trackHeight: number,
  visibleStartLine = 1,
  visibleEndLine = 1,
  maxVisibleLines = MINIMAP_DEFAULT_VISIBLE_LINES,
  preferredCenterLine?: number,
  preferredWindowStartLine?: number,
) {
  const availableHeight = Math.max(1, trackHeight - MINIMAP_TRACK_PADDING * 2)
  const window = resolveAdaptiveMinimapWindow(
    lineCount,
    visibleStartLine,
    visibleEndLine,
    maxVisibleLines,
    preferredCenterLine,
    preferredWindowStartLine,
  )
  // A short file occupies only its actual miniature rows, instead of stretching
  // those rows and their glyphs across the entire editor height.
  const lineBandHeight = availableHeight / Math.max(window.windowLineCount, maxVisibleLines)
  const drawableHeight = lineBandHeight * window.windowLineCount

  return {
    drawableHeight,
    lineBandHeight,
    safeLineCount: window.safeLineCount,
    trackPadding: MINIMAP_TRACK_PADDING,
    windowEndLine: window.windowEndLine,
    windowLineCount: window.windowLineCount,
    windowStartLine: window.windowStartLine,
  }
}

export function resolveAdaptiveMinimapTextVisibleLineBudget(
  trackHeight: number,
  requestedVisibleLines: number,
) {
  const drawableHeight = Math.max(1, trackHeight - MINIMAP_TRACK_PADDING * 2)
  const maxTextVisibleLines = Math.max(1, Math.floor(drawableHeight / MINIMAP_TEXT_RENDER_LINE_HEIGHT))
  return Math.max(1, Math.min(requestedVisibleLines, maxTextVisibleLines))
}

function resolveViewportMetrics(
  windowStartLine: number,
  visibleStartLine: number,
  visibleEndLine: number,
  drawableHeight: number,
  windowLineCount: number,
): MinimapViewportMetrics {
  const bandHeight = drawableHeight / Math.max(1, windowLineCount)
  const relativeStartLine = Math.max(0, visibleStartLine - windowStartLine)
  const lineSpan = Math.max(1, visibleEndLine - visibleStartLine + 1)
  const top = relativeStartLine * bandHeight
  const height = clamp(lineSpan * bandHeight, MINIMAP_MIN_VIEWPORT_HEIGHT, Math.max(MINIMAP_MIN_VIEWPORT_HEIGHT, drawableHeight - top))

  return {
    top,
    height,
  }
}

function getPointerOffsetY(element: HTMLElement, clientY: number) {
  const rect = element.getBoundingClientRect()
  return clamp(clientY - rect.top - MINIMAP_TRACK_PADDING, 0, Math.max(0, rect.height - MINIMAP_TRACK_PADDING * 2))
}

function resolveLineFromPointer(
  pointerOffsetY: number,
  drawableHeight: number,
  windowStartLine: number,
  windowLineCount: number,
  safeLineCount: number,
) {
  const ratio = drawableHeight <= 0 ? 0 : clamp(pointerOffsetY / drawableHeight, 0, 0.999999)
  const relativeLine = Math.floor(ratio * Math.max(1, windowLineCount))
  return clamp(windowStartLine + relativeLine, 1, safeLineCount)
}

export function AdaptiveMinimap({
  contentVersion,
  lineCount,
  readLine,
  visibleStartLine,
  visibleEndLine,
  themePreset = 'light',
  themeTokenOverrides,
  resetVersion = 0,
  width,
  onNavigateToLine = null,
}: AdaptiveMinimapProps) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const dragStateRef = useRef<{ pointerId: number; lineOffset: number } | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  const [trackSize, setTrackSize] = useState({ width: 0, height: 0 })
  const [zoomLevel, setZoomLevel] = useState(0)
  const [windowStartLine, setWindowStartLine] = useState<number | null>(null)
  const effectiveWidth = useMemo(
    () => resolveAdaptiveMinimapZoomWidth(width ?? 124, zoomLevel),
    [width, zoomLevel],
  )
  const visibleLineBudget = useMemo(
    () => resolveAdaptiveMinimapVisibleLineBudget(zoomLevel),
    [zoomLevel],
  )
  const textVisibleLineBudget = useMemo(
    () => resolveAdaptiveMinimapTextVisibleLineBudget(trackSize.height, visibleLineBudget),
    [trackSize.height, visibleLineBudget],
  )
  const layout = useMemo(
    () => resolveAdaptiveMinimapLayout(
      lineCount,
      trackSize.height,
      visibleStartLine,
      visibleEndLine,
      textVisibleLineBudget,
      undefined,
      windowStartLine ?? undefined,
    ),
    [lineCount, textVisibleLineBudget, trackSize.height, visibleEndLine, visibleStartLine, windowStartLine],
  )
  const viewport = useMemo(
    () => resolveViewportMetrics(
      layout.windowStartLine,
      visibleStartLine,
      visibleEndLine,
      layout.drawableHeight,
      layout.windowLineCount,
    ),
    [layout.drawableHeight, layout.windowLineCount, layout.windowStartLine, visibleEndLine, visibleStartLine],
  )

  useEffect(() => {
    setZoomLevel(0)
    setWindowStartLine(null)
  }, [resetVersion])

  useEffect(() => {
    const root = rootRef.current
    if (!root) {
      return
    }

    const updateTrackSize = () => {
      setTrackSize((current) => {
        const next = {
          width: root.clientWidth,
          height: root.clientHeight,
        }

        if (current.width === next.width && current.height === next.height) {
          return current
        }
        return next
      })
    }

    updateTrackSize()

    if (typeof ResizeObserver === 'undefined') {
      return
    }

    const observer = new ResizeObserver(() => {
      updateTrackSize()
    })

    observer.observe(root)
    return () => {
      observer.disconnect()
    }
  }, [])

  useEffect(() => {
    setWindowStartLine((current) => {
      const effectiveVisibleLineBudget = resolveAdaptiveMinimapTextVisibleLineBudget(trackSize.height, visibleLineBudget)
      const autoWindow = resolveAdaptiveMinimapWindow(lineCount, visibleStartLine, visibleEndLine, effectiveVisibleLineBudget)
      if (current === null) {
        return autoWindow.windowStartLine
      }

      const currentWindow = resolveAdaptiveMinimapWindow(
        lineCount,
        visibleStartLine,
        visibleEndLine,
        effectiveVisibleLineBudget,
        undefined,
        current,
      )
      const margin = Math.max(8, Math.floor(currentWindow.windowLineCount * 0.16))
      const isViewportNearTopEdge = visibleStartLine < currentWindow.windowStartLine + margin
      const isViewportNearBottomEdge = visibleEndLine > currentWindow.windowEndLine - margin
      if (isViewportNearTopEdge || isViewportNearBottomEdge) {
        return autoWindow.windowStartLine
      }
      return currentWindow.windowStartLine
    })
  }, [lineCount, trackSize.height, visibleEndLine, visibleLineBudget, visibleStartLine])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || trackSize.width <= 0 || trackSize.height <= 0) {
      return
    }

    let cancelled = false
    const draw = () => {
      if (cancelled) return
      const devicePixelRatio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1
      canvas.width = Math.max(1, Math.floor(trackSize.width * devicePixelRatio))
      canvas.height = Math.max(1, Math.floor(trackSize.height * devicePixelRatio))
      canvas.style.width = `${trackSize.width}px`
      canvas.style.height = `${trackSize.height}px`

      let context: CanvasRenderingContext2D | null = null
      try {
        context = canvas.getContext('2d')
      } catch {
        context = null
      }

      if (!context) return

      context.setTransform(1, 0, 0, 1, 0, 0)
      context.scale(devicePixelRatio, devicePixelRatio)
      context.clearRect(0, 0, trackSize.width, trackSize.height)

      const palette = resolveMinimapPalette()
      const usableWidth = Math.max(1, trackSize.width - MINIMAP_SIDE_PADDING * 2)
      const lineBandHeight = layout.lineBandHeight

      context.fillStyle = palette.background
      context.fillRect(0, 0, trackSize.width, trackSize.height)

      context.textBaseline = 'middle'
      context.textAlign = 'left'
      context.imageSmoothingEnabled = false

      for (let absoluteLine = layout.windowStartLine; absoluteLine <= layout.windowEndLine; absoluteLine += 1) {
        const line = createAdaptiveMinimapLineVisual(readLine(absoluteLine))
        if (line.isBlank) continue

        const index = absoluteLine - layout.windowStartLine
        const bandTop = MINIMAP_TRACK_PADDING + index * lineBandHeight
        const bandBottom = MINIMAP_TRACK_PADDING + (index + 1) * lineBandHeight
        const lineHeight = Math.max(1, bandBottom - bandTop)
        const toneFill = resolveToneFill(line.tone, palette)
        const fontSize = Math.max(7, Math.floor(clamp(lineHeight * 0.8, 7, 22)))
        const textY = Math.round(bandTop + lineHeight / 2)
        context.save()
        context.beginPath()
        context.rect(MINIMAP_SIDE_PADDING, bandTop, usableWidth, lineHeight)
        context.clip()
        context.font = `${fontSize}px ${resolveFontFamily()}`
        context.fillStyle = toneFill
        context.globalAlpha = line.tone === 'comment' ? 0.72 : themePreset === 'dark' ? 0.96 : 0.9
        context.fillText(line.text, MINIMAP_SIDE_PADDING, textY)
        context.restore()
        context.globalAlpha = 1
      }
    }

    if (typeof window === 'undefined') {
      draw()
      return () => {
        cancelled = true
      }
    }

    // Monaco's parent effect applies the new model in the same commit. Drawing
    // on the next frame prevents a content-version update from sampling the
    // previous model while still keeping the projection bounded to this window.
    const frame = window.requestAnimationFrame(draw)
    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
    }
  }, [contentVersion, layout, readLine, themePreset, themeTokenOverrides, trackSize.height, trackSize.width])

  const navigateToPointerPosition = (pointerOffsetY: number, lineOffset: number) => {
    if (!onNavigateToLine) {
      return
    }

    const targetLine = resolveLineFromPointer(
      pointerOffsetY,
      layout.drawableHeight,
      layout.windowStartLine,
      layout.windowLineCount,
      layout.safeLineCount,
    )
    const nextStartLine = clamp(targetLine - lineOffset, 1, layout.safeLineCount)
    onNavigateToLine(nextStartLine)
  }

  return (
    <div
      ref={rootRef}
      className={`code-viewer__adaptive-minimap${isDragging ? ' code-viewer__adaptive-minimap--dragging' : ''}`}
      aria-label="Code minimap"
      onWheel={(event) => {
        if (!event.ctrlKey) {
          return
        }

        event.preventDefault()
        const root = rootRef.current
        if (!root) {
          return
        }

        const pointerOffsetY = getPointerOffsetY(root, event.clientY)
        const pointerLine = resolveLineFromPointer(
          pointerOffsetY,
          layout.drawableHeight,
          layout.windowStartLine,
          layout.windowLineCount,
          layout.safeLineCount,
        )

        setZoomLevel((current) => {
          const next = event.deltaY < 0 ? current + 1 : current - 1
          const clamped = clamp(next, -4, 8)
          const nextVisibleLineBudget = resolveAdaptiveMinimapTextVisibleLineBudget(
            trackSize.height,
            resolveAdaptiveMinimapVisibleLineBudget(clamped),
          )
          const nextWindowLineCount = Math.min(lineCount, nextVisibleLineBudget)
          const pointerRatio = layout.drawableHeight <= 0
            ? 0.5
            : clamp(pointerOffsetY / layout.drawableHeight, 0, 0.999999)
          const preferredWindowStartLine = Math.round(pointerLine - pointerRatio * nextWindowLineCount)
          setWindowStartLine(clamp(
            preferredWindowStartLine,
            1,
            Math.max(1, lineCount - nextWindowLineCount + 1),
          ))
          return clamped
        })
      }}
      onPointerDown={(event) => {
        const root = rootRef.current
        if (!root) {
          return
        }
        event.preventDefault()

        const pointerOffsetY = getPointerOffsetY(root, event.clientY)
        const pointerLine = resolveLineFromPointer(
          pointerOffsetY,
          layout.drawableHeight,
          layout.windowStartLine,
          layout.windowLineCount,
          layout.safeLineCount,
        )
        const isInsideViewport = pointerOffsetY >= viewport.top && pointerOffsetY <= viewport.top + viewport.height
        const lineOffset = isInsideViewport
          ? pointerLine - visibleStartLine
          : Math.floor((visibleEndLine - visibleStartLine + 1) / 2)

        dragStateRef.current = {
          pointerId: event.pointerId,
          lineOffset: Math.max(0, lineOffset),
        }
        setIsDragging(true)

        if (typeof root.setPointerCapture === 'function') {
          root.setPointerCapture(event.pointerId)
        }

        navigateToPointerPosition(pointerOffsetY, Math.max(0, lineOffset))
      }}
      onPointerMove={(event) => {
        const dragState = dragStateRef.current
        const root = rootRef.current
        if (!dragState || !root || dragState.pointerId !== event.pointerId) {
          return
        }
        event.preventDefault()
        navigateToPointerPosition(getPointerOffsetY(root, event.clientY), dragState.lineOffset)
      }}
      onPointerUp={(event) => {
        const root = rootRef.current
        if (dragStateRef.current?.pointerId !== event.pointerId) {
          return
        }

        dragStateRef.current = null
        setIsDragging(false)
        if (root && typeof root.releasePointerCapture === 'function' && root.hasPointerCapture?.(event.pointerId)) {
          root.releasePointerCapture(event.pointerId)
        }
      }}
      onPointerCancel={() => {
        dragStateRef.current = null
        setIsDragging(false)
      }}
      onLostPointerCapture={() => {
        dragStateRef.current = null
        setIsDragging(false)
      }}
      onPointerLeave={() => {
        if (!dragStateRef.current) {
          setWindowStartLine((current) => current)
        }
      }}
      style={typeof width === 'number'
        ? {
            width: `${effectiveWidth}px`,
            minWidth: `${effectiveWidth}px`,
          }
        : undefined}
    >
      <canvas
        ref={canvasRef}
        className="code-viewer__adaptive-minimap-canvas"
        aria-hidden="true"
      />
      <div
        className="code-viewer__adaptive-minimap-viewport"
        style={{
          top: `${MINIMAP_TRACK_PADDING + viewport.top}px`,
          height: `${viewport.height}px`,
        }}
      />
    </div>
  )
}
