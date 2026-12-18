// SPDX-License-Identifier: MPL-2.0
import type { ImageBox } from './imageAnnotationOps'
import { IMAGE_PIN_ANNOTATION_PREFIX } from './imagePinQuotes'

/**
 * 钉评论的坐标 → 文案：只有编辑器与它的保存路径用，和 imagePinQuotes 分开放，
 * 输入器 / 已发附件的常驻闭包就不用带上这几段。
 */
export const fullImageBox = (width: number, height: number): ImageBox => ({ x: 0, y: 0, w: width, h: height })
export const imagePinAnnotationId = (attachmentId: string, n: number) => `${IMAGE_PIN_ANNOTATION_PREFIX}${attachmentId}:${n}`

/** §V2 pos：相对当前裁剪窗口的 0–1 归一化坐标。 */
export function imagePinPosition(pin: { readonly x: number; readonly y: number }, crop: ImageBox): { x: number; y: number } {
  return { x: Math.min(1, Math.max(0, (pin.x - crop.x) / crop.w)), y: Math.min(1, Math.max(0, (pin.y - crop.y) / crop.h)) }
}

const NINE_GRID = [['左上', '上', '右上'], ['左', '中', '右'], ['左下', '下', '右下']] as const

/** §V2 at 的写法：九宫格 + 百分比（既给抽屉看，也是模型收到的锚点描述）。 */
export function imagePinAnchorText(pin: { readonly x: number; readonly y: number; readonly n: number }, crop: ImageBox): string {
  const position = imagePinPosition(pin, crop)
  const column = position.x < 0.34 ? 0 : position.x < 0.67 ? 1 : 2
  const row = position.y < 0.34 ? 0 : position.y < 0.67 ? 1 : 2
  return `#${pin.n} · ${NINE_GRID[row][column]} · ${Math.round(position.x * 100)}%, ${Math.round(position.y * 100)}%`
}
