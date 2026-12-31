// SPDX-License-Identifier: MPL-2.0
import { setTimeout as delay } from 'node:timers/promises'
import type { ComputerUseToolName } from '@shared/computer-use/computerUseTools'
import type { ExecuteComputerUseToolOutput as Output } from './computer-use-service'
import { parseCompactObserveElements } from './computer-use-program-data'

type Args = Record<string, unknown>
type Dispatch = (name: ComputerUseToolName, args: Args, signal?: AbortSignal) => Promise<Output>
const record = (x: unknown): x is Args => !!x && typeof x === 'object' && !Array.isArray(x)
const vertical = (x: unknown) => Array.isArray(x) && x.length === 2 && x[0] === 0 && Number.isSafeInteger(x[1]) && x[1] !== 0

export type ScrollControl = 'faster' | 'slower' | 'reverse' | 'up' | 'down' | 'stop' | 'step-up' | 'step-down' | 'step-back'
const rates = ['slow', 'normal', 'fast'] as const

// Supported desktop browser executables eligible for human-verification handoff detection.
const SUPPORTED_BROWSER_EXE_PATTERN = /^(?:msedge|chrome|firefox|brave|vivaldi|opera)(?:\.exe)?$/iu
// Known browser chrome UIA automation IDs for the URL address bar (Chromium/Edge view_1017, Firefox urlbar-input, Edge addressEditBox).
const BROWSER_ADDRESS_BAR_AUTOMATION_ID_PATTERN = /^(?:view_1017|urlbar-input|addressEditBox)$/iu
// Only HTTP(S) web documents participate in browser human-verification tracking.
const HTTP_URL_SCHEME_PATTERN = /^https?:\/\//iu
// Sensitive credential or OTP field labels that disqualify a page from automated handoff continuation.
const BROWSER_SECRET_FIELD_NAME_PATTERN = /^(?:password|one-time (?:code|password)|密码|短信验证码|动态口令)$/iu
// Document titles indicating an active human-verification challenge frame.
const HUMAN_VERIFICATION_CHALLENGE_TITLE_PATTERN = /^(?:human verification|verify (?:you are|you're) human|人机验证|人工验证挑战|真人验证)$/iu
// Challenge prompts or instructions shown in verification widgets or child documents.
const HUMAN_VERIFICATION_INSTRUCTION_PATTERN = /(?:press\s*(?:&|and)\s*hold|verify (?:you are|you're) (?:a )?human|确认您是人类|长按.{0,12}验证)/iu
// UIA control roles and multilingual hints that identify an interactive search field on a usable page.
const USABLE_SEARCH_INPUT_ROLE_PATTERN = /^(?:edit|combobox|searchbox)$/u
const USABLE_SEARCH_INPUT_HINT_PATTERN = /search|搜索|搜尋|查找|探す|検索|buscar|suchen|recherch/iu

/** Only a repeatable, unmodified wheel gesture is admitted. Never replay a batch or a dynamic target. */
export function validScroll(args: Args) {
  return args.action === 'scroll' && (args.scroll_mode === 'continuous' || args.scroll_mode === 'to_edge')
    && typeof args.window_id === 'string' && !!args.window_id.trim() && !/^(monitor|portal):/i.test(args.window_id)
    && (args.scroll_speed === undefined || rates.some(v => v === args.scroll_speed))
    && (args.scroll_delta === undefined || vertical(args.scroll_delta))
    && ['target', 'target_ref', 'batch', 'crop_id', 'modifiers', 'post_visual_region', 'post_observe_ref', 'keys',
      'submit', 'hold_ms', 'text', 'annotations', 'wait_ms'].every(k => args[k] === undefined)
}

export function foregroundWindow(data: Args) {
  const matches = Array.isArray(data.windows) ? data.windows.filter(record).filter(w => w.foreground === true) : []
  const win = matches.length === 1 ? matches[0] : undefined
  return win && !win.minimized && !win.hung && !win.cloaked && typeof win.window_id === 'string'
    && typeof win.pid === 'number' && win.pid > 0 ? win : undefined
}

export function windowKey(win: Args) {
  return JSON.stringify([win.window_id, win.pid, win.exe_name, win.class_name, win.title, !!win.elevated])
}

// Include the physical placement in approvals for actions measured on an image.
export function windowFrameKey(win: Args) {
  return JSON.stringify([windowKey(win), win.bounds_px, win.dpi])
}

function evidence(data: Args, image?: string) {
  const text = typeof data.elements_text === 'string' ? data.elements_text.replace(/@[^\s:]+:(\d+)/gu, '@$1').trim() : ''
  return image || text || undefined
}

/** Observe within the requested wait budget. Intermediate snapshots stay local. */
export async function waitForDesktop(name: 'observe' | 'window_manage', args: Args, condition: string, ms: number,
  dispatch: Dispatch, signal: AbortSignal, image: () => string | undefined) {
  const deadline = performance.now() + ms
  let previous: string | undefined
  for (;;) {
    signal.throwIfAborted()
    const result = await dispatch(name, args)
    if (!result.ok) return result
    try {
      signal.throwIfAborted()
      const data = result.data
      const sample = evidence(data, image())
      const present = name === 'window_manage'
        ? Array.isArray(data.windows) && data.windows.length > 0
        : typeof data.element_count === 'number' ? data.element_count > 0
          : typeof data.elements_text === 'string' && /@(?:[^\s:]+:)?\d+\b/u.test(data.elements_text)
      const absent = !present && !data.truncated && !data.next_cursor && !data.has_image
        && (name === 'window_manage' ? Array.isArray(data.windows) : data.element_count === 0)
      const matched = condition === 'stable' ? !!sample && previous === sample
        : condition === 'appears' ? present : absent
      previous = sample
      const remaining = deadline - performance.now()
      if (matched || remaining <= 0) {
        signal.throwIfAborted()
        data.wait_result = matched ? 'matched' : 'unconfirmed'
        return result
      }
      await delay(Math.min(remaining, 160), undefined, { signal })
    } catch (error) {
      result.imageSidecar?.dispose()
      throw error
    }
    result.imageSidecar?.dispose()
  }
}

// A human check can live in a child document. The browser title and URL
// may stay identical throughout. Never use a page's prose alone as a signal.
export function browserPage(data: Args) {
  if (data.is_host_workbench || data.surface_used === 'popup' || !data.snapshot_id
    || typeof data.exe_name !== 'string' || !SUPPORTED_BROWSER_EXE_PATTERN.test(data.exe_name)) return
  const items = parseCompactObserveElements(data.elements_text)
  const root = items.findIndex(item => item.role === 'document')
  if (root < 0) return
  const chrome = items.slice(0, root)
  const address = chrome.find(item => item.role === 'edit'
    && BROWSER_ADDRESS_BAR_AUTOMATION_ID_PATTERN.test(item.automation_id ?? ''))
  if (!address?.value || !HTTP_URL_SCHEME_PATTERN.test(address.value)) return
  const tabs = items.filter(item => item.role === 'tab_item')
  const tab = tabs.findIndex(item => item.flags?.includes('selected'))
  const end = items.findIndex((item, index) => index > root && (item.role === 'tab_list' || item.role === 'tab_item'))
  const page = items.slice(root, end < 0 ? undefined : end)
  const secret = page.some(item => item.flags?.includes('password') || item.flags?.includes('secure')
    || BROWSER_SECRET_FIELD_NAME_PATTERN.test(item.name))
  if (secret) return
  const challenge = page.some(item => item.role === 'document' &&
    HUMAN_VERIFICATION_CHALLENGE_TITLE_PATTERN.test(item.name.trim()))
  const instruction = page.some(item => HUMAN_VERIFICATION_INSTRUCTION_PATTERN.test(
    item.role === 'document' ? item.value ?? '' : item.name))
  const usable = page.some(item => USABLE_SEARCH_INPUT_ROLE_PATTERN.test(item.role)
    && USABLE_SEARCH_INPUT_HINT_PATTERN.test((item.automation_id ?? '') + ' ' + item.name))
    || page.some(item => item.role === 'link') && page.some(item => item.role === 'button')
  const loading = page.length === 1 || page.some(item => item.role === 'progressbar')
  return { address: address.value, tab, exe: data.exe_name.toLowerCase(), challenge, instruction, usable, loading }
}

/** Keep the original read open while the user owns input. Only a fresh,
 * usable page can replace the challenge. No actions or synthetic user turns. */
export async function waitForBrowserPage(
  initial: NonNullable<ReturnType<typeof browserPage>>, windowId: string, pid: number | undefined,
  dispatch: Dispatch, signal: AbortSignal, check: () => void, monitorId?: string,
): Promise<Output> {
  const interrupted = (): Output => ({
    ok: false, errorCode: 'USER_INTERRUPTED', errorMessage: '原验证页面已变化或无法确认，请停止操作，等待用户指示。',
    data: { status: 'error', error_code: 'USER_INTERRUPTED', delivery: 'not_delivered', retry: 'unsafe' },
  })
  for (;;) {
    await delay(600, undefined, { signal })
    check()
    const list = await dispatch('window_manage', { op: 'list', query: windowId })
    check()
    const win = list.ok && foregroundWindow(list.data)
    if (!win || win.window_id !== windowId || win.elevated || win.is_host_workbench || win.isHostWorkbench
      || monitorId && win.visible_monitor_id !== monitorId
      || String(win.exe_name).toLowerCase() !== initial.exe || pid !== undefined && win.pid !== pid) return interrupted()
    pid ??= Number(win.pid)
    const read = await dispatch('observe', { window_id: windowId, mode: 'skeleton', skip_ocr: true, force_vision: false })
    let retained = false
    try {
      check()
      const page = read.ok && read.data.window_id === windowId && browserPage(read.data)
      if (!page || page.exe !== initial.exe || page.address !== initial.address || page.tab !== initial.tab) return interrupted()
      if (page.challenge || page.instruction || !page.usable && page.loading) continue
      if (!page.usable) return interrupted()
      retained = true
      return read
    } finally {
      if (!retained) read.imageSidecar?.dispose()
    }
  }
}

/** One request owns the existing desktop queue slot throughout the gesture. */
export class DesktopScroll {
  private speed: number
  private direction: number
  private stopped = false
  private singleStep = false
  private revision = 0
  private wake = new AbortController()
  private step = new AbortController()

  constructor(args: Args) {
    this.speed = args.scroll_speed === 'slow' ? 0 : args.scroll_speed === 'fast' ? 2 : 1
    this.direction = Array.isArray(args.scroll_delta) && args.scroll_delta[1] > 0 ? 1 : -1
  }

  get title() { return ['缓慢滚动', '正在滚动', '快速滚动'][this.speed]! }

  pause() {
    this.revision++
    this.step.abort()
    this.wake.abort()
  }

  control(command: ScrollControl) {
    if (this.stopped) return false
    if (command === 'stop') {
      this.stopped = true
      this.pause()
      return true
    }
    if (command === 'slower') this.speed = Math.max(0, this.speed - 1)
    else if (command === 'faster') this.speed = Math.min(2, this.speed + 1)
    else {
      this.singleStep = command.startsWith('step-')
      this.direction = command === 'reverse' || command === 'step-back' ? -this.direction : command === 'up' || command === 'step-up' ? 1 : -1
    }
    this.revision++
    this.wake.abort()
    return true
  }

  async run(args: Args, dispatch: Dispatch, signal: AbortSignal, hooks: {
    ready: () => Promise<void>
    current: () => boolean
    epoch: () => number | undefined
    image: () => string | undefined
    expectedWindow?: string | undefined
  }): Promise<Output> {
    const { scroll_mode: mode, scroll_speed: _speed, ...base } = args
    let owner = hooks.expectedWindow
    let steps = 0
    let previous: string | number | undefined
    let unchangedSince = 0
    let observedRevision = -1
    let inFlight = false
    let snapshot = base.snapshot_id
    const receipt = (reason: string, ok = true): Output => ({
      ok, ...(!ok && { errorCode: 'ERR_SCROLL_INTERRUPTED', errorMessage: reason }),
      data: { status: ok ? 'ok' : 'error', scroll: mode, completed_steps: steps, reason,
        retry: 'unsafe', reached_edge: reason === 'edge', observation_required: true,
        ...(inFlight && { sideEffectUnknown: true, delivery: 'delivered_unverified' }),
        ...(reason === 'edge' && { edge: this.direction > 0 ? 'top' : 'bottom' }),
        ...(!ok && { targetStarted: steps > 0, retryable: false }) },
    })
    while (!this.stopped) {
      signal.throwIfAborted()
      await hooks.ready()
      if (this.stopped) break
      if (!hooks.current()) return receipt('target_changed', false)
      if (observedRevision !== this.revision) {
        previous = undefined
        unchangedSince = 0
        observedRevision = this.revision
      }
      const refresh = this.step.signal.aborted
      if (refresh) this.step = new AbortController()
      this.wake = new AbortController()
      const step = this.step.signal
      const active = () => !step.aborted && !signal.aborted && hooks.current()
      try {
        const list = await dispatch('window_manage', { op: 'list', query: base.window_id }, step)
        const win = list.ok && foregroundWindow(list.data)
        if (!win || win.window_id !== base.window_id || (owner && owner !== windowKey(win))) return receipt('target_changed', false)
        owner = windowKey(win)
        if (!active()) continue
        if (refresh || hooks.epoch() === undefined && !snapshot) {
          const checked = await dispatch('observe', { window_id: base.window_id }, step)
          checked.imageSidecar?.dispose()
          if (!checked.ok || !checked.data.snapshot_id) return receipt('recheck_failed', false)
          snapshot = checked.data.snapshot_id
        }
        if (!active()) continue
        const started = performance.now()
        const epoch = hooks.epoch()
        inFlight = true
        const result = await dispatch('act', {
          ...base, ...(snapshot ? { snapshot_id: snapshot } : {}),
          ...(epoch === undefined && !base.point && { point: [500, 500] }),
          ...(epoch !== undefined && { control_epoch: epoch, _foreground_only: true }),
          scroll_delta: [0, this.direction * [1, 3, 7][this.speed]!],
          auto_observe: epoch === undefined ? 'skeleton' : 'none',
        }, step)
        inFlight = false
        result.imageSidecar?.dispose()
        if (!active()) continue
        if (!result.ok) return { ok: false, ...(result.errorCode && { errorCode: result.errorCode }),
          ...(result.errorMessage && { errorMessage: result.errorMessage }), data: { ...result.data,
            ...(steps > 0 && { retry: 'unsafe', retryable: false, targetStarted: true }),
            completed_steps: steps, observation_required: true } }
        steps++
        const feedback = record(result.data.feedback) ? result.data.feedback : {}
        if (feedback.title_changed || feedback.window_alive === false || Number(feedback.active_popup_count) > 0) {
          return receipt('window_changed', false)
        }
        if (observedRevision === this.revision && this.singleStep) return receipt('step_completed')
        const percent = feedback.vertical_scroll_percent
        const measured = typeof percent === 'number' && percent >= 0 && percent <= 100
        let sample: string | number | undefined = measured ? percent : undefined
        let post = record(result.data.post_observation) ? result.data.post_observation : undefined
        if (!measured && !post) {
          const check = await dispatch('observe', { window_id: base.window_id, mode: 'skeleton' }, step)
          check.imageSidecar?.dispose()
          if (!check.ok) return receipt('observation_unavailable', false)
          post = check.data
        }
        if (post?.snapshot_id) snapshot = post.snapshot_id
        sample ??= post && evidence(post, hooks.image())
        if (!active() || observedRevision !== this.revision) continue
        if (sample === undefined) return receipt('progress_unknown', false)
        if (sample !== previous) unchangedSince = performance.now()
        else if (performance.now() - unchangedSince >= 1500) {
          // Loading pages and static views can look alike. Only native position confirms an edge.
          const edge = measured && percent === (this.direction > 0 ? 0 : 100)
          return receipt(edge ? 'edge' : 'no_progress', edge)
        }
        previous = sample
        const interval = [650, 330, 120][this.speed]!
        await delay(Math.max(0, interval - (performance.now() - started)), undefined,
          { signal: AbortSignal.any([signal, this.wake.signal]) })
      } catch (error) {
        if (signal.aborted || (!step.aborted && !this.wake.signal.aborted)) throw error
        if (!step.aborted && !(error instanceof Error && error.name === 'AbortError')) throw error
      }
    }
    return receipt('stopped')
  }
}
