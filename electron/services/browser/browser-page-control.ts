// SPDX-License-Identifier: MPL-2.0
import { browserCompanion } from './companion/companion-service'
import type { BrowserPageFrame, BrowserPageTarget, BrowserPageInput } from '@shared/browser/browserPresentation'
import { browserPageKey } from '@shared/browser/browserPresentation'
import { browserActivityFrame } from '@shared/browser/browserActivityFrame'
import { requestExistingMcpSessionExtension } from '../tools/mcp/mcp-session-connections'
import { listBrowserControlActivities, setBrowserControlActivity } from './browser-control-activity'
import { browserControlOwnsMcp } from './browser-control-plugin'
import { observeHeadless } from './headless-browser-activity'
import type { BrowserWorkbenchService } from './browser-workbench-service'
import type { BrowserPageContentCommand } from '@shared/browser/browserPageContent'

const frames = new Map<string, { image: BrowserPageFrame; activityKey?: string }>()
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
export function readBrowserPageInput(value: unknown): BrowserPageInput {
  const input = record(value)
  const finite = (key: string) => { if (typeof input[key] !== 'number' || !Number.isFinite(input[key])) throw new Error('browser_input_invalid'); return input[key] }
  if (input.type === 'click' || input.type === 'move') {
    const point = { x: finite('x'), y: finite('y') }
    if (input.type === 'move') return { type: 'move', ...point }
    if (input.button !== undefined && input.button !== 'left' && input.button !== 'middle' && input.button !== 'right' || input.clickCount !== undefined && input.clickCount !== 1 && input.clickCount !== 2) throw new Error('browser_input_invalid')
    return { type: 'click', ...point, ...(input.button ? { button: input.button } : {}), ...(input.clickCount ? { clickCount: input.clickCount } : {}) }
  }
  if (input.type === 'scroll') return { type: 'scroll', deltaX: finite('deltaX'), deltaY: finite('deltaY') }
  if (input.type === 'text' && typeof input.text === 'string') return { type: 'text', text: input.text }
  if (input.type === 'key' && typeof input.key === 'string') return { type: 'key', key: input.key }
  if (input.type === 'navigate' && typeof input.url === 'string') return { type: 'navigate', url: input.url }
  if (input.type === 'back' || input.type === 'forward' || input.type === 'reload') return { type: input.type }
  throw new Error('browser_input_invalid')
}

async function headlessRequest(target: Extract<BrowserPageTarget, { engine: 'headless' }>, params: Record<string, unknown>, assertCurrent: () => void, signal?: AbortSignal) {
  const previous = listBrowserControlActivities().find(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId)
  if (!previous?.connected || !previous.serverId || !browserControlOwnsMcp(previous.serverId) || !previous.tabs.some(tab => tab.id === target.tabId)) throw new Error('browser_original_page_closed')
  const result = record(await requestExistingMcpSessionExtension({ sessionId: target.sessionId, serverId: previous.serverId, connectionId: target.connectionId, method: 'hbs/browser', params: { ...params, tabId: target.tabId }, assertCurrent, signal }))
  assertCurrent()
  const latest = listBrowserControlActivities().find(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId)
  if (!latest?.connected) throw new Error('browser_original_page_closed')
  const observed = observeHeadless({ sessionId: target.sessionId, connectionId: target.connectionId, serverId: previous.serverId, toolName: latest.activity.action, phase: 'completed', at: Date.now(), result: { _meta: { 'hbs.browser': result } } }, latest)
  // Reading the viewport must neither settle an in-flight action nor resume a paused controller.
  const control = (params.operation === 'frame' || latest.control?.phase === 'ended') && observed.control?.phase === 'waiting' ? latest.control : observed.control
  if (JSON.stringify([latest.tabs, latest.capabilities, latest.control?.phase, latest.controlledTabId]) !== JSON.stringify([observed.tabs, observed.capabilities, control?.phase, observed.controlledTabId])) setBrowserControlActivity({ ...observed, control, activity: latest.activity })
  return { result, control }
}

export async function controlBrowserPage(browser: BrowserWorkbenchService, target: BrowserPageTarget, action: 'pause' | 'takeover' | 'resume' | 'finish' | 'close', assertCurrent: () => void, signal?: AbortSignal) {
  assertCurrent()
  if (!browser.getState().enabled) throw new Error('browser_module_disabled')
  if (target.engine === 'companion') { await browserCompanion().control(target, action); assertCurrent(); return browser.getState() }
  if (target.engine === 'embedded') return action === 'close' ? browser.closeTab(target.tabId) : browser.controlPage(target.tabId, action, () => {
    signal?.throwIfAborted()
    assertCurrent()
  })
  const previous = listBrowserControlActivities().find(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId)
  if (!previous?.capabilities?.handoff && action !== 'close') throw new Error('browser_handoff_unavailable')
  if (previous?.control && ['pause', 'takeover', 'finish', 'close'].includes(action)) setBrowserControlActivity({ ...previous, control: { ...previous.control, phase: 'pausing' } })
  try {
    await headlessRequest(target, { operation: action === 'close' ? 'close' : 'control', ...(action !== 'close' ? { action } : {}) }, assertCurrent, signal)
    if (action === 'close') frames.delete(browserPageKey(target))
  } catch (error) {
    // A cancelled transport is not evidence that the browser ignored the handoff.
    // Reconcile from the same live backend when possible; never restart it.
    if (!signal?.aborted) await headlessRequest(target, { operation: 'state' }, assertCurrent, signal).catch(() => {})
    throw error
  }
  return browser.getState()
}

/** User-service adapter for the same retained page; it never clones a headless page into Electron. */
export async function browserUserPageRequest(target: Exclude<BrowserPageTarget, { engine: 'embedded' }>, operation: 'content' | 'siteInfo' | 'finishPrivate' | 'createPrivateLogin' | 'privateOffer', assertCurrent: () => void, command?: BrowserPageContentCommand, documentRevision?: number, signal?: AbortSignal) {
  if (target.engine !== 'headless') throw new Error('browser_private_service_unavailable')
  const { result } = await headlessRequest(target, { operation, ...(command ? { command } : {}), ...(documentRevision === undefined ? {} : { documentRevision }) }, assertCurrent, signal)
  return result.value
}

export async function readBrowserPageFrame(target: BrowserPageTarget, assertCurrent: () => void, signal?: AbortSignal): Promise<BrowserPageFrame | null> {
  assertCurrent()
  if (target.engine === 'companion') return browserCompanion().frame(target, assertCurrent, signal)
  if (target.engine !== 'headless') return null
  return readHeadlessFrame(target, assertCurrent, true, signal)
}

async function readHeadlessFrame(target: Extract<BrowserPageTarget, { engine: 'headless' }>, assertCurrent: () => void, retain: boolean, signal?: AbortSignal): Promise<BrowserPageFrame | null> {
  const session = listBrowserControlActivities().find(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId)
  if (!session?.connected || !session.capabilities?.live) return retain ? frames.get(browserPageKey(target))?.image ?? null : null
  const { result, control } = await headlessRequest(target, { operation: 'frame' }, assertCurrent, signal)
  const raw = record(result.frame)
  if (typeof raw.dataUrl !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(raw.dataUrl)
    || !['capturedAt', 'width', 'height', 'documentRevision'].every(key => typeof raw[key] === 'number' && Number.isFinite(raw[key])) || Number(raw.width) <= 0 || Number(raw.height) <= 0) throw new Error('browser_page_frame_invalid')
  const frame: BrowserPageFrame = { target, dataUrl: raw.dataUrl, capturedAt: Number(raw.capturedAt), width: Number(raw.width), height: Number(raw.height), documentRevision: Number(raw.documentRevision) }
  const pointer = record(raw.pointer)
  if (control && ['running', 'waiting'].includes(control.phase) && ['x', 'y', 'sequence', 'documentRevision'].every(key => typeof pointer[key] === 'number' && Number.isFinite(pointer[key]))
    && (pointer.action === 'move' || pointer.action === 'click' || pointer.action === 'double_click') && pointer.documentRevision === frame.documentRevision) frame.pointer = { x: Number(pointer.x), y: Number(pointer.y), sequence: Number(pointer.sequence), documentRevision: Number(pointer.documentRevision), action: pointer.action }
  if (retain) {
    const activityKey = browserActivityFrame({ enabled: true, controlSessions: [session] }, target)?.key
    frames.set(browserPageKey(target), { image: frame, activityKey })
  }
  return frame
}

/** Unlike a user-opened surface the transcript may only show the current, public, controlled document. */
export async function readBrowserActivityFrame(browser: Pick<BrowserWorkbenchService, 'getState' | 'capturePageFrame'>, target: BrowserPageTarget, activityKey: string): Promise<BrowserPageFrame | null> {
  const current = () => browserActivityFrame(browser.getState(), target)
  const expected = current()
  if (expected?.key !== activityKey) return null
  const assertCurrent = () => { if (current()?.key !== activityKey) throw new Error('browser_snapshot_page_changed') }
  let frame: BrowserPageFrame | null
  if (target.engine === 'embedded') frame = await browser.capturePageFrame(target.tabId)
  else if (target.engine === 'companion') frame = await browserCompanion().activityFrame(target)
  else {
    // Consume the workbench viewer's newest matching frame once; otherwise keep the same live page updated.
    const cached = frames.get(browserPageKey(target))
    if (cached?.activityKey === activityKey) {
      frame = cached.image
      cached.activityKey = undefined
    } else frame = await readHeadlessFrame(target, assertCurrent, false)
  }
  return frame && frame.documentRevision === expected.revision && current()?.key === activityKey ? frame : null
}

export async function sendBrowserPageInput(browser: BrowserWorkbenchService, target: BrowserPageTarget, documentRevision: number, input: BrowserPageInput, assertCurrent: () => void, signal?: AbortSignal): Promise<void> {
  assertCurrent()
  if (!Number.isSafeInteger(documentRevision) || documentRevision < 0) throw new Error('browser_input_invalid')
  if (target.engine === 'embedded') {
    signal?.throwIfAborted()
    await browser.sendUserPageInput(target.tabId, documentRevision, input)
    assertCurrent()
    return
  }
  if (target.engine !== 'headless') throw new Error('browser_input_invalid')
  const session = listBrowserControlActivities().find(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId)
  if (!session?.capabilities?.input || session.control?.phase !== 'human') throw new Error('browser_page_not_in_user_control')
  await headlessRequest(target, { operation: 'input', documentRevision, input }, assertCurrent, signal)
}
