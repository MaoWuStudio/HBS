// SPDX-License-Identifier: MPL-2.0

import type { Rectangle } from 'electron'

// Electron supplies workArea in device-independent pixels, excluding the taskbar.
// Only a missing OS scale affects the frame. The user's page zoom never resizes it.
export function fitMainWindow(area: Rectangle, previous?: Rectangle, scale = 1, previousScale = scale) {
  const minWidth = Math.min(Math.round(900 * scale), area.width)
  const minHeight = Math.min(Math.round(600 * scale), area.height)
  const ratio = scale / previousScale
  const width = Math.min(area.width, Math.max(minWidth, Math.round(previous ? previous.width * ratio : 1280 * scale)))
  const height = Math.min(area.height, Math.max(minHeight, Math.round(previous ? previous.height * ratio : 800 * scale)))
  const x = previous?.x ?? area.x + Math.floor((area.width - width) / 2)
  const y = previous?.y ?? area.y + Math.floor((area.height - height) / 2)
  return {
    minWidth, minHeight, width, height,
    x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
  }
}
