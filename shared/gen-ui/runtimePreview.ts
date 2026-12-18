// SPDX-License-Identifier: MPL-2.0
import type { HbsPluginJson, HbsRuntimeAction, HbsRuntimePresentation } from '@hongbaoshu/frontend-api/plugin'

export const runtimeToolNames = ['inspect_runtime','control_runtime'] as const
export type RuntimeToolName = typeof runtimeToolNames[number]
export const runtimeActions = ['inspect','frame','pause','resume','reset','step','seek','speed','input','pick','loadScene','checkpoint','restore','cancel'] as const satisfies readonly HbsRuntimeAction[]
export const runtimePhases = ['ready','running','paused','waiting','failed','settled'] as const
export const runtimeChannels = { ready: 'gen-ui:runtime-ready', request: 'gen-ui:runtime-request', reply: 'gen-ui:runtime-reply', abort: 'gen-ui:runtime-abort' } as const
export type RuntimeCommand = { action: HbsRuntimeAction; args: Readonly<Record<string,HbsPluginJson>> }
export type RuntimeQuery = { sessionId: string; target?: string; command?: RuntimeCommand }
export type RuntimeEnvelope = RuntimeQuery & { id: string }

export function plain(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return (proto === Object.prototype || proto === null) && Object.values(Object.getOwnPropertyDescriptors(value)).every(d => 'value' in d)
}
export function isJsonData(value: unknown, ancestors = new Set<object>()): value is HbsPluginJson {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (!Array.isArray(value) && !plain(value)) return false
  if (ancestors.has(value)) return false
  ancestors.add(value)
  const ok = Object.values(Object.getOwnPropertyDescriptors(value)).every(d => 'value' in d && isJsonData(d.value, ancestors))
  ancestors.delete(value)
  return ok
}
export function runtimeImage(value: unknown): value is string {
  return typeof value === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]+={0,2}$/u.test(value)
}
/** When supplied, state describes the same instant as the pixels, not a second observation. */
export function readRuntimeFrame(value: unknown) {
  if (runtimeImage(value)) return { image: value }
  if (!plain(value) || !runtimeImage(value.image)
    || (value.state !== undefined && !isJsonData(value.state))
    || (value.checkpoint !== undefined && typeof value.checkpoint !== 'string')) throw new Error('runtime_frame_invalid')
  return { image: value.image, ...(value.state !== undefined && { state: value.state }),
    ...(value.checkpoint && { checkpoint: value.checkpoint }) }
}
export function parsePresentation(value: unknown): HbsRuntimePresentation {
  const validList = (list: unknown): list is string[] => Array.isArray(list) && list.every(v => typeof v === 'string' && v.trim())
  if (!plain(value) || typeof value.title !== 'string' || !value.title.trim() ||
    !runtimePhases.some(v => v === value.phase) || !validList(value.actions) ||
    !value.actions.every(name => runtimeActions.some(v => name === v)) ||
    (value.preview !== undefined && !runtimeImage(value.preview)) ||
    (value.progress !== undefined && !(typeof value.progress === 'number' && value.progress >= 0 && value.progress <= 1)) ||
    (value.detail !== undefined && typeof value.detail !== 'string') ||
    (value.scenes !== undefined && !validList(value.scenes)) ||
    (value.checkpoints !== undefined && !validList(value.checkpoints))) throw new Error('runtime_presentation_invalid')
  return {
    title: value.title, phase: value.phase as HbsRuntimePresentation['phase'], actions: [...new Set(value.actions)] as HbsRuntimeAction[],
    ...(value.preview && { preview: value.preview }), ...(value.detail && { detail: value.detail }),
    ...(value.progress !== undefined && { progress: value.progress }),
    ...(value.scenes && { scenes: [...value.scenes] }), ...(value.checkpoints && { checkpoints: [...value.checkpoints] }),
  }
}

export function parseCommand(action: unknown, args: unknown = {}): RuntimeCommand {
  const name = runtimeActions.find(v => v === action)
  if (!name || !plain(args) || !isJsonData(args)) throw new Error('runtime_command_invalid')
  if (name === 'step' && args.frames !== undefined && (typeof args.frames !== 'number' || !Number.isSafeInteger(args.frames) || args.frames < 1)
    || name === 'seek' && !(typeof args.seconds === 'number' && args.seconds >= 0)
    || name === 'speed' && !(typeof args.rate === 'number' && args.rate > 0)
    || ['loadScene','checkpoint','restore'].includes(name) && !(typeof args.name === 'string' && args.name.trim())
    || name === 'pick' && ![args.x, args.y].every(v => typeof v === 'number' && v >= 0 && v <= 1)) throw new Error('runtime_arguments_invalid')
  return { action: name, args }
}
