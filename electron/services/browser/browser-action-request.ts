// SPDX-License-Identifier: MPL-2.0
import type { BrowserRecordingOptions, BrowserWorkbenchActionRequest, BrowserWorkbenchActionTarget, BrowserWorkbenchLocator, BrowserWorkbenchPrimitiveAction } from '@shared/browser/browserWorkbench'

function record(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_request_invalid')
  return value as Record<string, unknown>
}
function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('browser_request_invalid')
  return value
}
function identifier(value: unknown): string | null | undefined { return value === null ? null : optionalString(value) }
function requiredString(value: unknown): string {
  const result = optionalString(value)
  if (!result) throw new Error('browser_request_invalid')
  return result
}
function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('browser_request_invalid')
  return value
}
function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new Error('browser_request_invalid')
  return value
}
function primitiveAction(value: unknown): BrowserWorkbenchPrimitiveAction {
  if (value === 'record_start' || value === 'record_checkpoint' || value === 'record_stop' || value === 'record_clip') return value
  if (value === 'upload' || value === 'handle_dialog') return value
  if (value === 'snapshot' || value === 'screenshot' || value === 'double_click' || value === 'wait' || value === 'scroll' || value === 'find_text' || value === 'focus' || value === 'hover' || value === 'click' || value === 'type' || value === 'clear' || value === 'select' || value === 'checkbox' || value === 'send_keys' || value === 'dropdown_options') return value
  throw new Error('browser_action_invalid')
}
function actionLocator(value: unknown): BrowserWorkbenchLocator | undefined {
  if (value === undefined || value === null) return undefined
  const input = record(value)
  if (input.frames != null && (!Array.isArray(input.frames) || !input.frames.every((frame) => typeof frame === 'string' && frame.length > 0))) throw new Error('browser_locator_frames_invalid')
  const frames = input.frames == null ? undefined : input.frames as string[]
  if (['role', 'label', 'text', 'selector'].filter((key) => input[key] != null).length !== 1) throw new Error('browser_locator_invalid')
  const exact = optionalBoolean(input.exact)
  if (input.role != null) return { role: requiredString(input.role), name: optionalString(input.name), exact, frames }
  if (input.label != null) return { label: requiredString(input.label), exact, frames }
  if (input.text != null) return { text: requiredString(input.text), exact, frames }
  return { selector: requiredString(input.selector), frames }
}
function recordingOptions(input: Record<string, unknown>): BrowserRecordingOptions {
  const { action, durationMs, maxDurationMs, quality, audio, muteOutput } = input
  if (action !== 'record_start' && action !== 'record_checkpoint' && action !== 'record_clip' && action !== 'record_stop') return {}
  if ((durationMs !== undefined && (action !== 'record_clip' || typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 60000))
    || (maxDurationMs !== undefined && ((action !== 'record_start' && action !== 'record_checkpoint') || typeof maxDurationMs !== 'number' || !Number.isInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > 120000))
    || (quality !== undefined && (action === 'record_checkpoint' || (quality !== 'low' && quality !== 'medium' && quality !== 'high')))
    || (audio !== undefined && (action === 'record_checkpoint' || (audio !== 'none' && audio !== 'tab')))
    || (muteOutput !== undefined && (action === 'record_checkpoint' || typeof muteOutput !== 'boolean'))
    || ((action === 'record_stop' || action === 'record_checkpoint') && input.locator != null)) throw new Error('browser_recording_options_invalid')
  return { durationMs, maxDurationMs, quality, audio, muteOutput }
}

export function parseBrowserActionRequest(value: unknown): BrowserWorkbenchActionRequest {
  const input = record(value)
  const timeoutMs = optionalNumber(input.timeoutMs), waitMs = optionalNumber(input.waitMs)
  if (timeoutMs !== undefined && timeoutMs < 0 || waitMs !== undefined && waitMs < 0) throw new Error('browser_action_duration_invalid')
  const scroll = input.scroll == null ? undefined : record(input.scroll)
  const files = input.files == null ? undefined : (() => {
    if (!Array.isArray(input.files)) throw new Error('browser_upload_files_invalid')
    return input.files.map((raw) => {
      const file = record(raw)
      const content = optionalString(file.content)
      if (content === undefined || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) throw new Error('browser_upload_content_invalid')
      return { name: requiredString(file.name), mimeType: optionalString(file.mimeType) ?? 'application/octet-stream', content }
    })
  })()
  if (scroll?.mode != null && scroll.mode !== 'by' && scroll.mode !== 'to') throw new Error('browser_action_scroll_invalid')
  return {
    ...recordingOptions(input),
    action: primitiveAction(input.action), tabId: optionalString(input.tabId), locator: actionLocator(input.locator), target: actionTarget(input.target),
    postSnapshot: actionLocator(input.postSnapshot),
    timeoutMs, waitMs, text: optionalString(input.text), value: optionalString(input.value), keys: optionalString(input.keys), checked: optionalBoolean(input.checked), replace: optionalBoolean(input.replace),
    files, accept: optionalBoolean(input.accept), promptText: optionalString(input.promptText),
    ...(scroll ? { scroll: { mode: scroll.mode == null ? undefined : scroll.mode as 'by' | 'to', x: optionalNumber(scroll.x), y: optionalNumber(scroll.y) } } : {}),
  }
}
function actionTarget(value: unknown): BrowserWorkbenchActionTarget | null {
  if (value === undefined || value === null) return null
  const input = record(value)
  const index = optionalNumber(input.index)
  if (index === undefined) throw new Error('browser_request_invalid')
  const riskFlags = input.riskFlags == null ? undefined : input.riskFlags
  if (riskFlags !== undefined && (!Array.isArray(riskFlags) || !riskFlags.every((flag): flag is string => typeof flag === 'string'))) throw new Error('browser_request_invalid')
  return { index, stableKey: identifier(input.stableKey), role: identifier(input.role), tagName: identifier(input.tagName), name: identifier(input.name), text: identifier(input.text), href: identifier(input.href), inputType: identifier(input.inputType), ...(riskFlags ? { riskFlags } : {}) }
}
