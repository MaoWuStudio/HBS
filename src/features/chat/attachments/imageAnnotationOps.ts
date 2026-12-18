// SPDX-License-Identifier: MPL-2.0
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'

/**
 * 图片标注的操作模型（母版 §V1 / §V2 imgBBox / imgHit / imgShift / imgRatioFix / imgDrawOps 的直接搬运）。
 * 坐标一律按原图像素记，缩放只是显示；ops 是操作序列，撤销 = 出栈重画，重置 = 清空。
 * 这里没有 React、没有 DOM 查询：画布上下文由调用方传进来，纯函数才好测。
 */
export type ImagePoint = readonly [number, number]
export type ImageAnnotationOp =
  | { readonly t: 'arrow'; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly c: string; readonly lw: number }
  | { readonly t: 'rect' | 'oval'; readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly c: string; readonly lw: number }
  | { readonly t: 'pen'; readonly pts: readonly ImagePoint[]; readonly c: string; readonly lw: number }
  | { readonly t: 'text'; readonly x: number; readonly y: number; readonly s: number; readonly txt: string; readonly c: string }
  | { readonly t: 'mosaic'; readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  | { readonly t: 'mzpen'; readonly pts: readonly ImagePoint[]; readonly lw: number }
  | { readonly t: 'pin'; readonly x: number; readonly y: number; readonly n: number; readonly txt?: string; readonly atts?: readonly ImagePinAttachment[] }
/**
 * §W3 钉评论带的附件：跟着 pin op 走（删钉子 / 撤销 / 裁掉一起没），保存时才进草稿并挂 annotationIds。
 * 只一层：它本身是普通文件 / 图片，不进图片胶囊、没有「编辑图片」入口、不能再带批注。
 */
export interface ImagePinAttachment { readonly id: string; readonly name: string; readonly type: 'image' | 'file'; readonly size: number; readonly content: string; readonly mimeType: string; readonly preview?: string; readonly storedFile?: ChatStoredFile; readonly source?: ChatUserTurnDraftAttachment['source'] }
export interface ImageBox { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
export type ImageCropRatio = '自由' | '1:1' | '16:9' | '4:3'
export interface ImagePalette { readonly accent: string; readonly accentContrast: string }
/** 文字命中框按实测宽（母版 W3 用 measureText）：给不出宽度就返回 0，退回估法 */
export type ImageTextMeasure = (text: string, fontSize: number) => number

export const IMAGE_ANNOTATION_TOOLS = ['选择', '箭头', '矩形', '椭圆', '画笔', '文字', '马赛克', '橡皮擦', '裁剪', '评论'] as const
export type ImageAnnotationTool = (typeof IMAGE_ANNOTATION_TOOLS)[number]
export const IMAGE_ANNOTATION_COLORS: readonly (readonly [string, string])[] = [['#E5484D', '红'], ['#F5A524', '橙'], ['#2EA043', '绿'], ['accent', '蓝'], ['#111111', '黑'], ['#FFFFFF', '白']]
export const IMAGE_CROP_RATIOS: readonly ImageCropRatio[] = ['自由', '1:1', '16:9', '4:3']
/** 字号三档（小 / 中 / 大 = 12 / 16 / 22 × gauge，母版 W3），默认中 */
export const IMAGE_TEXT_SIZES: readonly (readonly [string, number])[] = [['小', 12], ['中', 16], ['大', 22]]
export const IMAGE_TEXT_DEFAULT_SIZE = 16
export const IMAGE_TEXT_FONT = '"Inter","Segoe UI","PingFang SC","Microsoft YaHei UI","Microsoft YaHei","Segoe UI Emoji","Segoe UI Symbol",sans-serif'
function resolveCanvasTextFont(): string {
  if (typeof document === 'undefined') return IMAGE_TEXT_FONT
  try {
    return getComputedStyle(document.documentElement).getPropertyValue('--font-family').trim() || IMAGE_TEXT_FONT
  } catch {
    return IMAGE_TEXT_FONT
  }
}
export const IMAGE_ANNOTATION_OP_NAMES: Readonly<Record<ImageAnnotationOp['t'], string>> = { arrow: '箭头', rect: '矩形', oval: '椭圆', pen: '画笔', text: '文字', mosaic: '马赛克', mzpen: '涂抹打码', pin: '评论' }

// 钉评论坐标 → 文案那几段（fullImageBox / imagePinPosition / imagePinAnchorText）住在 imagePinAnchors 里，
// 和这里一样只随编辑器懒加载；输入器的常驻闭包只带 imagePinQuotes 的几个判断。
export { fullImageBox, imagePinAnchorText, imagePinPosition } from './imagePinAnchors'

/** 线宽、箭头头、手柄等按原图宽度放大：640 宽算 1，1280 宽算 2，否则高分屏截图上 2px 的线细得看不见。 */
export const imageGauge = (width: number) => Math.max(1, Math.round(width / 640))
export const resolveImageOpColor = (color: string | undefined, palette: ImagePalette) => color === 'accent' ? palette.accent : color || '#E5484D'

/** 用画布上下文量文字宽（按原图像素设字号）；没有上下文就给 0，让命中框退回估法 */
export const imageTextMeasurer = (g: CanvasRenderingContext2D | null | undefined): ImageTextMeasure => (text, fontSize) => {
  if (!g) return 0
  g.save()
  g.font = `600 ${fontSize}px ${resolveCanvasTextFont()}`
  const width = g.measureText(text).width
  g.restore()
  return width
}

export function imageOpBounds(op: ImageAnnotationOp, gauge: number, measure?: ImageTextMeasure): ImageBox {
  if (op.t === 'arrow') return { x: Math.min(op.x1, op.x2), y: Math.min(op.y1, op.y2), w: Math.abs(op.x2 - op.x1), h: Math.abs(op.y2 - op.y1) }
  if (op.t === 'pen' || op.t === 'mzpen') {
    const points = op.pts.length ? op.pts : [[0, 0] as const]
    const margin = op.t === 'mzpen' ? op.lw * 5 * gauge : 0
    const xs = points.map((point) => point[0]), ys = points.map((point) => point[1])
    const minX = Math.min(...xs), minY = Math.min(...ys)
    return { x: minX - margin, y: minY - margin, w: Math.max(...xs) - minX + margin * 2, h: Math.max(...ys) - minY + margin * 2 }
  }
  if (op.t === 'text') {
    // 命中框按实测宽：中文一个字≈一个字号宽，「字数 × 0.62」那套拉丁口径只给到实际的六成
    const size = (op.s || IMAGE_TEXT_DEFAULT_SIZE) * gauge
    const width = measure?.(op.txt, size) || op.txt.length * size * 0.62
    return { x: op.x, y: op.y, w: Math.max(size, width), h: size * 1.25 }
  }
  if (op.t === 'pin') { const radius = 9 * gauge; return { x: op.x - radius, y: op.y - radius, w: radius * 2, h: radius * 2 } }
  return { x: op.x, y: op.y, w: op.w, h: op.h }
}

/** 从最上层往下找：后画的盖在前画的上面，命中也该先轮到它。 */
export function hitImageOp(ops: readonly ImageAnnotationOp[], x: number, y: number, gauge: number, measure?: ImageTextMeasure): number {
  const margin = 5 * gauge
  for (let index = ops.length - 1; index >= 0; index -= 1) {
    const box = imageOpBounds(ops[index], gauge, measure)
    if (x >= box.x - margin && x <= box.x + box.w + margin && y >= box.y - margin && y <= box.y + box.h + margin) return index
  }
  return -1
}

export function shiftImageOp(op: ImageAnnotationOp, dx: number, dy: number): ImageAnnotationOp {
  if (op.t === 'arrow') return { ...op, x1: op.x1 + dx, y1: op.y1 + dy, x2: op.x2 + dx, y2: op.y2 + dy }
  if (op.t === 'pen' || op.t === 'mzpen') return { ...op, pts: op.pts.map((point) => [point[0] + dx, point[1] + dy] as const) }
  return { ...op, x: op.x + dx, y: op.y + dy }
}

/** 比例锁 + 夹在图内：锁了比例就必须同时保证框不比图大，否则会裁出一个 1422×800 的框。 */
export function fixImageCropRatio(box: ImageBox, ratio: ImageCropRatio, anchorX: number | null, anchorY: number | null, width: number, height: number): ImageBox {
  let w = Math.abs(box.w), h = Math.abs(box.h)
  if (ratio !== '自由') {
    const r = ratio === '1:1' ? 1 : ratio === '4:3' ? 4 / 3 : 16 / 9
    if (w / r > h) h = w / r; else w = h * r
    if (width && w > width) { w = width; h = w / r }
    if (height && h > height) { h = height; w = h * r }
  }
  if (width) w = Math.min(w, width)
  if (height) h = Math.min(h, height)
  let x = anchorX !== null && box.x < anchorX ? anchorX - w : box.x
  let y = anchorY !== null && box.y < anchorY ? anchorY - h : box.y
  if (width) x = Math.min(Math.max(0, x), Math.max(0, width - w))
  if (height) y = Math.min(Math.max(0, y), Math.max(0, height - h))
  return { x, y, w, h }
}

/** 裁剪后框外的标注丢掉（坐标本来就按原图记，框内的自然跟着平移）。 */
export function imageOpsInside(ops: readonly ImageAnnotationOp[], crop: ImageBox, gauge: number, measure?: ImageTextMeasure): ImageAnnotationOp[] {
  return ops.filter((op) => {
    const box = imageOpBounds(op, gauge, measure)
    return box.x + box.w > crop.x && box.x < crop.x + crop.w && box.y + box.h > crop.y && box.y < crop.y + crop.h
  })
}

export function imageBlockAverage(pixels: ImageData | null, x: number, y: number, block: number): string {
  if (!pixels) return '#9AA0AC'
  let r = 0, g = 0, b = 0, n = 0
  const step = Math.max(1, Math.round(block / 4))
  for (let row = y; row < y + block; row += step) for (let column = x; column < x + block; column += step) {
    if (column < 0 || row < 0 || column >= pixels.width || row >= pixels.height) continue
    const offset = (Math.floor(row) * pixels.width + Math.floor(column)) * 4
    r += pixels.data[offset]; g += pixels.data[offset + 1]; b += pixels.data[offset + 2]; n += 1
  }
  return n ? `rgb(${Math.round(r / n)},${Math.round(g / n)},${Math.round(b / n)})` : '#9AA0AC'
}

export interface DrawImageOpsOptions {
  readonly skipPins?: boolean
  readonly minPinRadiusPx?: number
}

/** 一次把 ops 画到 g 上：k = 显示缩放，crop = 当前裁剪窗口（原图像素），pixels = 原图像素（只有马赛克用）。 */
export function drawImageOps(
  g: CanvasRenderingContext2D,
  ops: readonly ImageAnnotationOp[],
  k: number,
  crop: ImageBox,
  gauge: number,
  palette: ImagePalette,
  pixels: ImageData | null,
  options?: DrawImageOpsOptions,
) {
  const TEXT_FONT = resolveCanvasTextFont()
  const X = (x: number) => (x - crop.x) * k, Y = (y: number) => (y - crop.y) * k
  for (const op of ops) {
    if (op.t === 'pin' && options?.skipPins) continue
    g.save()
    g.lineCap = 'round'; g.lineJoin = 'round'
    const color = resolveImageOpColor('c' in op ? op.c : undefined, palette)
    g.strokeStyle = color; g.fillStyle = color
    g.lineWidth = Math.max(1, ('lw' in op ? op.lw : 2) * gauge * k)
    if (op.t === 'arrow') {
      const angle = Math.atan2(op.y2 - op.y1, op.x2 - op.x1)
      const head = Math.max(6, 10 * gauge * k) * (op.lw >= 4 ? 1.25 : 1)
      const endX = X(op.x2), endY = Y(op.y2)
      g.beginPath(); g.moveTo(X(op.x1), Y(op.y1))
      g.lineTo(endX - Math.cos(angle) * head * 0.9, endY - Math.sin(angle) * head * 0.9); g.stroke()
      g.beginPath(); g.moveTo(endX, endY)
      g.lineTo(endX - Math.cos(angle - 0.42) * head * 1.45, endY - Math.sin(angle - 0.42) * head * 1.45)
      g.lineTo(endX - Math.cos(angle + 0.42) * head * 1.45, endY - Math.sin(angle + 0.42) * head * 1.45)
      g.closePath(); g.fill()
    } else if (op.t === 'rect') {
      g.strokeRect(X(op.x), Y(op.y), op.w * k, op.h * k)
    } else if (op.t === 'oval') {
      g.beginPath()
      g.ellipse(X(op.x) + op.w * k / 2, Y(op.y) + op.h * k / 2, Math.abs(op.w * k / 2), Math.abs(op.h * k / 2), 0, 0, Math.PI * 2)
      g.stroke()
    } else if (op.t === 'pen') {
      if (op.pts.length) {
        g.beginPath(); g.moveTo(X(op.pts[0][0]), Y(op.pts[0][1]))
        for (let index = 1; index < op.pts.length; index += 1) g.lineTo(X(op.pts[index][0]), Y(op.pts[index][1]))
        g.stroke()
      }
    } else if (op.t === 'text') {
      const size = Math.max(9, (op.s || IMAGE_TEXT_DEFAULT_SIZE) * gauge * k)
      g.font = `600 ${size}px ${TEXT_FONT}`
      g.textBaseline = 'top'
      // 白描边 / 深描边：深底浅底都读得出来
      g.lineWidth = Math.max(1.5, size * 0.13)
      g.strokeStyle = color.toUpperCase() === '#FFFFFF' ? 'rgba(15,23,42,0.85)' : '#FFFFFF'
      g.strokeText(op.txt, X(op.x), Y(op.y))
      g.fillStyle = color; g.fillText(op.txt, X(op.x), Y(op.y))
    } else if (op.t === 'mosaic') {
      const block = 10 * gauge
      g.beginPath(); g.rect(X(op.x), Y(op.y), op.w * k, op.h * k); g.clip()
      for (let row = Math.floor(op.y / block) * block; row < op.y + op.h; row += block)
        for (let column = Math.floor(op.x / block) * block; column < op.x + op.w; column += block) {
          g.fillStyle = imageBlockAverage(pixels, column, row, block)
          g.fillRect(X(column), Y(row), block * k + 1, block * k + 1)
        }
    } else if (op.t === 'mzpen') {
      // 涂抹打码：笔走过的块就地像素化（同一块只算一次，不然重复采样很贵）
      const block = 10 * gauge, radius = op.lw * 5 * gauge, seen = new Set<string>()
      for (const point of op.pts) {
        for (let row = Math.floor((point[1] - radius) / block) * block; row <= point[1] + radius; row += block)
          for (let column = Math.floor((point[0] - radius) / block) * block; column <= point[0] + radius; column += block) {
            const key = `${column},${row}`
            if (seen.has(key)) continue
            seen.add(key)
            g.fillStyle = imageBlockAverage(pixels, column, row, block)
            g.fillRect(X(column), Y(row), block * k + 1, block * k + 1)
          }
      }
    } else if (op.t === 'pin') {
      // §V2 评论：图上只留编号，文字走批注胶囊。白环 + accent 实心 + 白字：压在任何底图上都读得出，缩放不走形
      const radius = Math.max(options?.minPinRadiusPx ?? 0, 9 * gauge * k)
      const cx = X(op.x), cy = Y(op.y)
      g.beginPath(); g.arc(cx, cy, radius, 0, Math.PI * 2)
      g.fillStyle = palette.accent; g.fill()
      g.lineWidth = Math.max(1.6, radius * 0.18); g.strokeStyle = '#FFFFFF'; g.stroke()
      g.font = `700 ${Math.max(9, Math.round(radius * 1.12))}px ${TEXT_FONT}`
      g.textAlign = 'center'; g.textBaseline = 'middle'
      g.fillStyle = palette.accentContrast
      g.fillText(String(op.n || 1), cx, cy + 0.5)
    }
    g.restore()
  }
}

/** 选中框本体（白 2px + accent 1px 实线，同 QQ）+ 四角手柄：只有四颗手柄时看不出「这是个可再点的东西」 */
export function drawImageSelection(g: CanvasRenderingContext2D, box: ImageBox, accent: string) {
  const frame = { x: box.x - 2, y: box.y - 2, w: box.w + 4, h: box.h + 4 }
  g.save()
  g.setLineDash([])
  g.lineWidth = 2; g.strokeStyle = 'rgba(255,255,255,0.9)'
  g.strokeRect(frame.x, frame.y, frame.w, frame.h)
  g.lineWidth = 1; g.strokeStyle = accent
  g.strokeRect(frame.x, frame.y, frame.w, frame.h)
  g.restore()
  drawImageHandles(g, frame, 6, false, accent)
}

export function drawImageHandles(g: CanvasRenderingContext2D, box: ImageBox, size: number, all: boolean, accent: string) {
  const points: readonly (readonly [number, number])[] = all
    ? [[box.x, box.y], [box.x + box.w / 2, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h / 2], [box.x + box.w, box.y + box.h / 2], [box.x, box.y + box.h], [box.x + box.w / 2, box.y + box.h], [box.x + box.w, box.y + box.h]]
    : [[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h]]
  for (const point of points) {
    g.beginPath(); g.rect(point[0] - size / 2, point[1] - size / 2, size, size)
    g.fillStyle = '#FFFFFF'; g.fill()
    g.strokeStyle = accent; g.lineWidth = 1.4; g.stroke()
  }
}

export function drawImageBadge(g: CanvasRenderingContext2D, x: number, y: number, label: string) {
  g.save()
  g.font = '600 11px "JetBrains Mono",Consolas,monospace'
  g.textBaseline = 'middle'; g.textAlign = 'left'
  const width = g.measureText(label).width + 12, up = y >= 22
  const left = Math.max(2, x), top = up ? y - 20 : y + 4
  g.fillStyle = 'rgba(15,23,42,0.78)'
  g.beginPath(); g.rect(left, top, width, 16); g.fill()
  g.fillStyle = '#FFFFFF'; g.fillText(label, left + 6, top + 8.5)
  g.restore()
}

/** 虚线选区框（白 + accent 双描边，任何底色上都看得见）+ 尺寸读数 */
export function drawImageMarquee(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, accent: string, label?: string) {
  g.save()
  g.lineWidth = 2; g.strokeStyle = 'rgba(255,255,255,0.9)'; g.setLineDash([])
  g.strokeRect(x, y, w, h)
  g.lineWidth = 1.2; g.strokeStyle = accent; g.setLineDash([5, 4])
  g.strokeRect(x, y, w, h)
  g.restore()
  if (label) drawImageBadge(g, x, y, label)
}

/** 高对比 L 型四角 + 四边中点手柄 + 九宫格三分线裁剪遮罩 */
export function drawImageCropOverlay(
  g: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  box: ImageBox,
  accent: string,
  label: string,
) {
  const { x: bx, y: by, w: bw, h: bh } = box
  g.save()
  g.fillStyle = 'rgba(8, 12, 20, 0.54)'
  g.fillRect(0, 0, canvasWidth, by)
  g.fillRect(0, by + bh, canvasWidth, canvasHeight - by - bh)
  g.fillRect(0, by, bx, bh)
  g.fillRect(bx + bw, by, canvasWidth - bx - bw, bh)

  // 九宫格三分辅助细线
  if (bw >= 48 && bh >= 48) {
    g.strokeStyle = 'rgba(255, 255, 255, 0.28)'
    g.lineWidth = 1
    g.beginPath()
    g.moveTo(bx + bw / 3, by); g.lineTo(bx + bw / 3, by + bh)
    g.moveTo(bx + (bw * 2) / 3, by); g.lineTo(bx + (bw * 2) / 3, by + bh)
    g.moveTo(bx, by + bh / 3); g.lineTo(bx + bw, by + bh / 3)
    g.moveTo(bx, by + (bh * 2) / 3); g.lineTo(bx + bw, by + (bh * 2) / 3)
    g.stroke()
  }

  // 主裁剪边框
  g.strokeStyle = 'rgba(255, 255, 255, 0.92)'
  g.lineWidth = 1.5
  g.strokeRect(bx + 0.5, by + 0.5, Math.max(0, bw - 1), Math.max(0, bh - 1))

  // 四角 L 型加粗手柄 + 四边中条手柄
  const arm = Math.min(18, Math.max(10, Math.min(bw, bh) * 0.22))
  const edgeLen = Math.min(18, Math.max(8, Math.min(bw, bh) * 0.18))
  const strokeBracket = (width: number, color: string) => {
    g.strokeStyle = color
    g.lineWidth = width
    g.lineCap = 'round'
    g.lineJoin = 'round'
    g.beginPath()
    // Top-left
    g.moveTo(bx, by + arm); g.lineTo(bx, by); g.lineTo(bx + arm, by)
    // Top-right
    g.moveTo(bx + bw - arm, by); g.lineTo(bx + bw, by); g.lineTo(bx + bw, by + arm)
    // Bottom-left
    g.moveTo(bx, by + bh - arm); g.lineTo(bx, by + bh); g.lineTo(bx + arm, by + bh)
    // Bottom-right
    g.moveTo(bx + bw - arm, by + bh); g.lineTo(bx + bw, by + bh); g.lineTo(bx + bw, by + bh - arm)
    // Top / Bottom / Left / Right midbars
    if (bw >= 72) {
      g.moveTo(bx + bw / 2 - edgeLen / 2, by); g.lineTo(bx + bw / 2 + edgeLen / 2, by)
      g.moveTo(bx + bw / 2 - edgeLen / 2, by + bh); g.lineTo(bx + bw / 2 + edgeLen / 2, by + bh)
    }
    if (bh >= 72) {
      g.moveTo(bx, by + bh / 2 - edgeLen / 2); g.lineTo(bx, by + bh / 2 + edgeLen / 2)
      g.moveTo(bx + bw, by + bh / 2 - edgeLen / 2); g.lineTo(bx + bw, by + bh / 2 + edgeLen / 2)
    }
    g.stroke()
  }
  strokeBracket(5, 'rgba(255, 255, 255, 0.95)')
  strokeBracket(2.6, accent)
  g.restore()

  drawImageBadge(g, bx, by, label)
}
