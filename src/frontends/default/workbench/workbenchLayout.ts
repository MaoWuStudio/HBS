// SPDX-License-Identifier: MPL-2.0
import type { WorkbenchPanelBounds } from '@/app/workbenchStoreTypes'
import { DEFAULT_WORKBENCH_DOCK_WIDTH, DEFAULT_WORKBENCH_SIDEBAR_WIDTH } from './workbenchLayoutPreferences'

export const MIN_WORKBENCH_CHAT_WIDTH = 240
export const MIN_WORKBENCH_PANEL_WIDTH = 240

/** Fit actual column minima instead of imposing a percentage cap on the dock. */
export function fitWorkbenchLayout(input: {
  winW: number; sbW: number; dockW: number; collapsed: boolean; docked: boolean; prefer: 'sb' | 'dock' | null
}) {
  const winW = input.winW || 1280
  const available = winW - 46 - (input.collapsed ? 0 : 10) - (input.docked ? 1 : 0)
  let sbW = Math.min(Math.max(200, input.sbW || DEFAULT_WORKBENCH_SIDEBAR_WIDTH), Math.max(200, Math.round(winW * 0.45)))
  let dockW = Math.min(Math.max(MIN_WORKBENCH_PANEL_WIDTH, input.dockW || DEFAULT_WORKBENCH_DOCK_WIDTH), Math.max(MIN_WORKBENCH_PANEL_WIDTH, available - MIN_WORKBENCH_CHAT_WIDTH - (input.collapsed ? 0 : 200)))
  let over = (input.collapsed ? 0 : sbW) + (input.docked ? dockW : 0) + MIN_WORKBENCH_CHAT_WIDTH - available
  if (over > 0) {
    const squeeze = (value: number, minimum: number) => {
      const amount = Math.min(over, Math.max(0, value - minimum))
      over -= amount
      return value - amount
    }
    if (input.prefer === 'sb') {
      if (input.docked) dockW = squeeze(dockW, MIN_WORKBENCH_PANEL_WIDTH)
      if (!input.collapsed) sbW = squeeze(sbW, 200)
    } else if (input.prefer === 'dock') {
      if (!input.collapsed) sbW = squeeze(sbW, 200)
      if (input.docked) dockW = squeeze(dockW, MIN_WORKBENCH_PANEL_WIDTH)
    } else {
      const sidebarRoom = input.collapsed ? 0 : sbW - 200
      const dockRoom = input.docked ? dockW - MIN_WORKBENCH_PANEL_WIDTH : 0
      const room = sidebarRoom + dockRoom
      if (room > 0) {
        const amount = Math.min(over, room)
        const sidebarAmount = input.collapsed ? 0 : Math.round(amount * sidebarRoom / room)
        if (!input.collapsed) sbW -= sidebarAmount
        if (input.docked) dockW -= amount - sidebarAmount
      }
    }
  }
  return { sbW, dockW }
}

export function fitWorkbenchFloatingBounds(bounds: WorkbenchPanelBounds, viewportWidth: number, viewportHeight: number): WorkbenchPanelBounds {
  const width = Math.min(Math.max(MIN_WORKBENCH_PANEL_WIDTH, bounds.width), Math.max(MIN_WORKBENCH_PANEL_WIDTH, viewportWidth - 16))
  const height = Math.min(Math.max(320, bounds.height), Math.max(320, viewportHeight - 16))
  const x = Math.min(Math.max(8, bounds.x), Math.max(8, viewportWidth - width - 8))
  const y = Math.min(Math.max(8, bounds.y), Math.max(8, viewportHeight - height - 8))
  return { width: Math.round(width), height: Math.round(height), x: Math.round(x), y: Math.round(y) }
}
