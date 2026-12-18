// SPDX-License-Identifier: MPL-2.0
export interface PopupAnchorRect {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

/** Geometry shared by independently built UI surfaces; all units are viewport pixels. */
export function placeAnchoredPopup(input: {
  anchor: PopupAnchorRect
  width: number
  height: number
  viewport: { left: number; top: number; width: number; height: number }
  align: 'start' | 'end'
  side: 'top' | 'bottom'
  maxHeight?: number
  gap?: number
  margin?: number
}) {
  const { anchor, viewport, align } = input
  const gap = input.gap ?? 4, margin = input.margin ?? 8
  const availableWidth = Math.max(0, viewport.width - margin * 2)
  const width = Math.min(input.width, availableWidth)
  const above = Math.max(0, anchor.top - viewport.top - margin - gap)
  const below = Math.max(0, viewport.top + viewport.height - margin - anchor.bottom - gap)
  const desiredHeight = Math.min(input.height, input.maxHeight ?? Infinity)
  const preferredSpace = input.side === 'top' ? above : below
  const otherSpace = input.side === 'top' ? below : above
  const side = desiredHeight > preferredSpace && otherSpace > preferredSpace
    ? input.side === 'top' ? 'bottom' : 'top' : input.side
  const maxHeight = Math.min(input.maxHeight ?? Infinity, Math.max(0, viewport.height - margin * 2), side === 'top' ? above : below)
  const height = Math.min(input.height, maxHeight)
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max))
  return {
    side,
    left: clamp(align === 'end' ? anchor.right - width : anchor.left, viewport.left + margin, viewport.left + viewport.width - margin - width),
    top: clamp(side === 'top' ? anchor.top - gap - height : anchor.bottom + gap, viewport.top + margin, viewport.top + viewport.height - margin - height),
    width,
    maxHeight,
  }
}
