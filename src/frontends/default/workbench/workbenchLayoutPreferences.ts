// SPDX-License-Identifier: MPL-2.0
export const DEFAULT_WORKBENCH_SIDEBAR_WIDTH = 292
export const DEFAULT_WORKBENCH_DOCK_WIDTH = 420
export const DEFAULT_BROWSER_WORKBENCH_DOCK_WIDTH = 560
export const DEFAULT_WORKBENCH_DOCK_HEIGHT = 280
export const MIN_WORKBENCH_DOCK_HEIGHT = 180

export function resolveDefaultWorkbenchDockWidth(activeSurface?: string | null): number {
  if (activeSurface === 'browser' || (typeof activeSurface === 'string' && activeSurface.startsWith('browser-page:'))) {
    return DEFAULT_BROWSER_WORKBENCH_DOCK_WIDTH
  }
  return DEFAULT_WORKBENCH_DOCK_WIDTH
}
const STORAGE_KEY = 'hbs.workbench.width-intents.v1'
type WidthAxis = 'sidebar' | 'dock' | 'dockHeight'
interface WidthIntents { sidebar?: number; dock?: number; dockHeight?: number }

function load(): Record<string, unknown> {
  const text = localStorage.getItem(STORAGE_KEY)
  if (!text) return { schemaVersion: 1 }
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('schemaVersion' in value) || value.schemaVersion !== 1) throw new Error('workbench_width_intents_unsupported')
  return value as Record<string, unknown>
}
export function readWorkbenchWidthIntents(): WidthIntents {
  try {
    const value = load()
    return Object.fromEntries((['sidebar', 'dock', 'dockHeight'] as const).flatMap((axis) => typeof value[axis] === 'number' && Number.isFinite(value[axis]) && value[axis] > 0 ? [[axis, value[axis]]] : []))
  } catch { return {} }
}

/** Only direct drag/reset actions call this; fitted viewport widths never do. */
export function writeWorkbenchWidthIntent(axis: WidthAxis, value?: number): boolean {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) return false
  try {
    const current = load()
    if (value === undefined) delete current[axis]
    else current[axis] = value
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current))
    return true
  } catch { return false }
}
