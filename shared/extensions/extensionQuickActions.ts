// SPDX-License-Identifier: MPL-2.0
import type { HbsPluginCommand, HbsPluginQuickAction } from '@hongbaoshu/frontend-api/plugin'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export function readSurfaceCommand(raw: unknown): HbsPluginCommand | undefined {
  if (!record(raw)) return
  if (raw.type === 'insert-draft' && typeof raw.text === 'string') return { type: raw.type, text: raw.text }
  if (typeof raw.appId !== 'string' || !raw.appId.trim()) return
  if (raw.type === 'open-app') {
    const params = raw.params
    if (params !== undefined && (!record(params) || Object.values(params).some(v => typeof v !== 'string'))) return
    return { type: raw.type, appId: raw.appId, ...(params ? { params: Object.fromEntries(Object.entries(params).map(([key, value]) => [key, String(value)])) } : {}) }
  }
  if (raw.type === 'open-popover') {
    const { width, height } = raw
    if (width !== undefined && (typeof width !== 'number' || !Number.isFinite(width))) return
    if (height !== undefined && (typeof height !== 'number' || !Number.isFinite(height))) return
    return { type: raw.type, appId: raw.appId, ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) }
  }
}

export function readQuickActions(input: unknown): HbsPluginQuickAction[] {
  const actions = new Map<string, HbsPluginQuickAction>()
  for (const item of Array.isArray(input) ? input : []) {
    if (!record(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.label !== 'string' || !item.label.trim()) continue
    const { tone, description, badge } = item
    if (tone !== undefined && tone !== 'neutral' && tone !== 'accent' && tone !== 'success' && tone !== 'warning') continue
    if (description !== undefined && typeof description !== 'string' || badge !== undefined && typeof badge !== 'string') continue
    const command = readSurfaceCommand(item.command)
    if (command) actions.set(item.id, { id: item.id, label: item.label, command, ...(tone ? { tone } : {}), ...(description ? { description } : {}), ...(badge ? { badge } : {}) })
  }
  return [...actions.values()]
}
