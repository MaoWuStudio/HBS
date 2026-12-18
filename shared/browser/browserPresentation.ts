// SPDX-License-Identifier: MPL-2.0
/** Page identity is independent from its URL, title, visible tab and controller. */
export type BrowserPageTarget =
  | { engine: 'companion'; profileId: string; tabId: string }
  | { engine: 'embedded'; tabId: string }
  | { engine: 'headless'; sessionId: string; connectionId: string; tabId: string }

export interface BrowserControllerIdentity {
  sessionId: string
  turnId: string
  callId: string
  rootSessionId?: string
  taskId?: string
  executionId?: string
}

export interface BrowserControlState {
  phase: 'running' | 'waiting' | 'pausing' | 'paused' | 'human' | 'ended'
  owner: BrowserControllerIdentity
  revision: number
  /** Resumption requires a new observation of the page the user may have changed. */
  observationRequired?: boolean
}

export interface BrowserPointerState {
  /** Viewport cursor position, including a stationary control cursor; never an input target. */
  x: number
  y: number
  sequence: number
  documentRevision: number
  action: 'move' | 'click' | 'double_click'
}

export interface BrowserPresentationRequest {
  id: string
  sessionId: string
  target: BrowserPageTarget
  presentation: 'silent' | 'reveal'
  follow: boolean
  label?: string
}

export interface BrowserPresentationReceipt {
  requestId: string
  target: BrowserPageTarget
  requestedPresentation: 'silent' | 'reveal'
  effectivePresentation: 'silent' | 'reveal'
  follow: boolean
  reason: 'displayed' | 'registered' | 'deferred_by_user' | 'deferred_background_session' | 'target_unavailable'
}

export interface BrowserPageFrame {
  target: BrowserPageTarget
  dataUrl: string
  capturedAt: number
  width: number
  height: number
  documentRevision: number
  /** Embedded frame placement in window CSS coordinates; the app shell maps it into its iframe. */
  presentation?: { x: number; y: number; width: number; height: number }
  pointer?: BrowserPointerState
}

export type BrowserPageInput =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'middle' | 'right'; clickCount?: 1 | 2 }
  | { type: 'move'; x: number; y: number }
  | { type: 'scroll'; deltaX: number; deltaY: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: string }
  | { type: 'navigate'; url: string }
  | { type: 'back' | 'forward' | 'reload' }

export function browserPageKey(target: BrowserPageTarget): string {
  if (target.engine === 'companion') return `companion:${JSON.stringify([target.profileId, target.tabId])}`
  return target.engine === 'embedded' ? `embedded:${target.tabId}` : `headless:${JSON.stringify([target.sessionId, target.connectionId, target.tabId])}`
}

export function readBrowserPresentationReason(value: unknown): BrowserPresentationReceipt['reason'] {
  if (value === 'displayed' || value === 'registered' || value === 'deferred_by_user' || value === 'deferred_background_session' || value === 'target_unavailable') return value
  throw new Error('browser_presentation_receipt_invalid')
}

export function readBrowserPresentationReceipt(value: unknown): BrowserPresentationReceipt | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const receipt = value as Record<string, unknown>
  if (typeof receipt.requestId !== 'string' || !receipt.requestId || typeof receipt.follow !== 'boolean'
    || receipt.requestedPresentation !== 'silent' && receipt.requestedPresentation !== 'reveal'
    || receipt.effectivePresentation !== 'silent' && receipt.effectivePresentation !== 'reveal') return undefined
  try {
    const reason = readBrowserPresentationReason(receipt.reason), target = readBrowserPageTarget(receipt.target)
    if ((receipt.effectivePresentation === 'reveal') !== (reason === 'displayed')) return undefined
    return { requestId: receipt.requestId, target, requestedPresentation: receipt.requestedPresentation, effectivePresentation: receipt.effectivePresentation, follow: receipt.follow, reason }
  } catch { return undefined }
}

/** Protocol boundary, not URL inference. Empty or cross-engine identities are rejected. */
export function readBrowserPageTarget(value: unknown): BrowserPageTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_page_target_invalid')
  const target = value as Record<string, unknown>
  const text = (key: string) => { const entry = target[key]; if (typeof entry !== 'string' || !entry.trim() || entry.includes('\0')) throw new Error('browser_page_target_invalid'); return entry }
  const fields = target.engine === 'companion' ? ['profileId'] : target.engine === 'headless' ? ['sessionId', 'connectionId'] : []
  if (Object.keys(target).some(key => !['engine', 'tabId', ...fields].includes(key))) throw new Error('browser_page_target_invalid')
  if (target.engine === 'companion') return { engine: 'companion', profileId: text('profileId'), tabId: text('tabId') }
  if (target.engine === 'embedded') return { engine: 'embedded', tabId: text('tabId') }
  if (target.engine === 'headless') return { engine: 'headless', sessionId: text('sessionId'), connectionId: text('connectionId'), tabId: text('tabId') }
  throw new Error('browser_page_target_invalid')
}
