// SPDX-License-Identifier: MPL-2.0
/** 快速打开器默认在窗口正中，用户拖动后保留手动位置。 */

const STORAGE_KEY = 'hbs-quick-open-position'

/** Nominal dimensions for clamping a saved drag position; default centering uses CSS and the actual card size. */
export const QUICK_OPEN_CARD = { width: 560, height: 366 } as const
/** 贴边留白，和母版 maxWidth: calc(100vw - 48px) 是同一套余量（左右各 24，这里按 8 收紧到可拖极限）。 */
const MARGIN = 8

/** 面板中间 vs 窗口中间——记忆也按这两档分开存，否则在停靠态拖一下，全屏态的「暂定居中」就被顶掉了。 */
export type QuickOpenAnchorKind = 'panel' | 'window'
export interface QuickOpenPoint { x: number; y: number }
export interface QuickOpenRect { left: number; top: number; width: number; height: number }
export interface QuickOpenViewport { width: number; height: number }

/** 卡片实际渲染出来的宽度：母版的 maxWidth 会在窄窗口里把 560 压下去，夹取范围得跟着它走。 */
function cardWidth(viewport: QuickOpenViewport) {
  return Math.min(QUICK_OPEN_CARD.width, Math.max(0, viewport.width - 48))
}

/** 夹回可视区。纵向按标称高留位；窗口矮到放不下时上限退化成 MARGIN，卡片下缘溢出但表头始终在，抓得住。 */
export function clampQuickOpenPoint(point: QuickOpenPoint, viewport: QuickOpenViewport): QuickOpenPoint {
  const maxLeft = Math.max(MARGIN, viewport.width - cardWidth(viewport) - MARGIN)
  const maxTop = Math.max(MARGIN, viewport.height - QUICK_OPEN_CARD.height - MARGIN)
  return {
    x: Math.round(Math.max(MARGIN, Math.min(point.x, maxLeft))),
    y: Math.round(Math.max(MARGIN, Math.min(point.y, maxTop))),
  }
}

/** Global search stays centered on the window regardless of which work panel is open. */
export function resolveQuickOpenAnchor(): { kind: QuickOpenAnchorKind; rect: QuickOpenRect } {
  return { kind: 'window', rect: { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight } }
}

function isPoint(value: unknown): value is QuickOpenPoint {
  return typeof value === 'object' && value !== null
    && Number.isFinite((value as QuickOpenPoint).x) && Number.isFinite((value as QuickOpenPoint).y)
}

function readAll(): Partial<Record<QuickOpenAnchorKind, QuickOpenPoint>> {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null')
    if (typeof raw !== 'object' || raw === null) return {}
    const stored = raw as Record<string, unknown>
    const result: Partial<Record<QuickOpenAnchorKind, QuickOpenPoint>> = {}
    for (const kind of ['panel', 'window'] as const) if (isPoint(stored[kind])) result[kind] = { x: stored[kind].x, y: stored[kind].y }
    return result
  } catch { return {} }
}

export function readQuickOpenPoint(kind: QuickOpenAnchorKind): QuickOpenPoint | null {
  return readAll()[kind] ?? null
}

export function writeQuickOpenPoint(kind: QuickOpenAnchorKind, point: QuickOpenPoint) {
  try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readAll(), [kind]: point })) } catch { /* 隐私模式下写不进去就只是这次不记，别把拖拽本身弄挂。 */ }
}
