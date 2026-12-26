// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserActionAuthorizer, BrowserAutomationHost } from '@shared/browser/browserControlPlugin'
import { resolveControlOverlayConfig } from '@shared/computer-use/controlOverlayTheme'

const browser = vi.hoisted(() => ({
  closed: false, sameElement: true, currentTarget: true,
  bridgesCreated: 0, bridgeOrder: [] as string[],
  element: { tag: 'button', role: '', text: 'Submit', inputType: 'submit', autocomplete: '', href: null, download: false, formAction: 'https://example.test/save', formMethod: 'post', editable: false },
  identity: null as object | null,
  notifyInteraction: () => {},
  wait: vi.fn(), click: vi.fn(), dialog: vi.fn(), dispose: vi.fn(), evaluate: vi.fn(), settle: vi.fn(),
  customPage: null as unknown,
}))

vi.mock('./browser-automation-bridge', () => ({
  BrowserTabBridge: class {
    private readonly id = ++browser.bridgesCreated
    private localClosed = false
    constructor(owner: { onInteraction?: () => void }) { browser.notifyInteraction = () => owner.onInteraction?.() }
    private readonly element = { evaluate: browser.evaluate, dispose: browser.dispose, click: browser.click }
    private readonly locator = { waitFor: browser.wait, elementHandle: async () => this.element, evaluate: async () => browser.sameElement }
    private readonly frame = { locator: () => this.locator, frameLocator: () => this.frame }
    hasCurrentTarget = async () => browser.currentTarget
    page = async () => {
      browser.bridgeOrder.push(`page:${this.id}`)
      return (browser.customPage ?? { locator: () => this.locator, frameLocator: () => this.frame }) as never
    }
    settleInteraction = browser.settle
    interaction = () => browser.identity ? { dialog: { type: 'confirm', message: 'Submit?' } } : {}
    interactionIdentity = () => browser.identity
    focus = async () => {}
    isClosed = () => this.localClosed
    close = async () => {
      browser.bridgeOrder.push(`close:${this.id}`)
      this.localClosed = true
      if (this.id === browser.bridgesCreated) browser.closed = true
    }
    handleDialog = browser.dialog
  },
}))

import { BrowserTabAutomation } from './browser-automation'
import { BrowserDebugger } from './browser-debugger'
import { BrowserPointerOverlay } from './browser-pointer-overlay'
import { TabTransport } from './browser-tab-bridge'

describe('BrowserTabAutomation approval, targeting and diagnostics', () => {
  function gate() {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
  }
  function automation(overrides: Partial<BrowserAutomationHost> = {}) {
    const owner: BrowserAutomationHost = {
      tabId: 'page', publicUrl: () => 'https://example.test/form', documentRevision: () => 1,
      assertCurrent: () => {}, stopInspection: async () => {}, keepAwake: () => () => {},
      activity: () => {}, capture: async () => '', createTransport: () => { throw new Error('mocked bridge') },
      ...overrides,
    }
    return new BrowserTabAutomation(owner)
  }
  const action = { action: 'click' as const, tabId: 'page', locator: { selector: 'button' } }

  beforeEach(() => {
    vi.useFakeTimers()
    browser.closed = false; browser.sameElement = true; browser.currentTarget = true
    browser.bridgesCreated = 0; browser.bridgeOrder = []
    browser.identity = null; browser.customPage = null
    browser.element.formAction = 'https://example.test/save'
    browser.element.text = 'Submit'
    browser.wait.mockReset().mockResolvedValue(undefined)
    browser.settle.mockReset().mockResolvedValue(undefined)
    browser.click.mockReset().mockResolvedValue(undefined)
    browser.dialog.mockReset().mockResolvedValue(undefined)
    browser.dispose.mockReset().mockResolvedValue(undefined)
    browser.evaluate.mockReset().mockImplementation(async script => script({
      tagName: browser.element.tag.toUpperCase(), textContent: browser.element.text, type: browser.element.inputType, isConnected: true,
      form: { action: browser.element.formAction, method: browser.element.formMethod }, closest: () => null,
      getAttribute: (name: string) => name === 'role' ? browser.element.role : name === 'autocomplete' ? browser.element.autocomplete : null,
      hasAttribute: (name: string) => name === 'download' && browser.element.download,
      get value() { throw new Error('Approval observation must not read a field value') },
    }))
  })
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

  it('keeps approval waiting outside the action deadline and dispatches only the approved target', async () => {
    const review = gate(), authorize = vi.fn<BrowserActionAuthorizer>(() => review.promise)
    const result = automation().run(action, () => {}, undefined, undefined, authorize)
    await vi.advanceTimersByTimeAsync(0)
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ tabId: 'page', documentRevision: 1, element: expect.objectContaining({ formMethod: 'post', text: 'Submit' }) }), expect.any(AbortSignal))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(browser.click).not.toHaveBeenCalled()
    browser.element.text = 'Submit (3 seconds)'
    review.resolve()
    await expect(result).resolves.toMatchObject({ ok: true, outcome: 'completed' })
    expect(browser.click).toHaveBeenCalledOnce()
  })

  it('returns a rejected approval as not started without dispatching input', async () => {
    const result = automation().run(action, () => {}, undefined, undefined, async () => { throw new Error('Approval unavailable') })
    await expect(result).resolves.toMatchObject({ ok: false, executed: false, outcome: 'not-started', error: expect.stringContaining('Approval unavailable') })
    expect(browser.click).not.toHaveBeenCalled()
  })

  it('pins the unique visible click candidate once and still rejects replacement during approval', async () => {
    const element = { evaluate: browser.evaluate, dispose: browser.dispose, click: browser.click }
    const locator = {
      count: vi.fn(), elementHandle: vi.fn(), elementHandles: vi.fn(async () => [element]),
      evaluate: vi.fn(async () => browser.sameElement),
    }
    browser.customPage = { locator: () => locator }
    const result = await automation().run(action, () => {}, undefined, undefined, async () => {
      browser.sameElement = false
    })
    expect(locator.elementHandles).toHaveBeenCalledOnce()
    expect(locator.elementHandle).not.toHaveBeenCalled()
    expect(locator.count).not.toHaveBeenCalled()
    expect(result).toMatchObject({ outcome: 'not-started', reasonCode: 'browser_action_target_changed' })
    expect(browser.click).not.toHaveBeenCalled()
    expect(element.dispose).toHaveBeenCalledOnce()
  })

  it.each(['label', 'semantics', 'identity', 'dialog'] as const)('rejects a changed %s after approval without acting', async kind => {
    const review = gate()
    if (kind === 'dialog') browser.identity = {}
    const request = kind === 'dialog' ? { tabId: 'page', action: 'handle_dialog' as const, accept: true } : action
    const result = automation().run(request, () => {}, undefined, undefined, () => review.promise)
    await vi.advanceTimersByTimeAsync(0)
    if (kind === 'label') browser.element.text = 'Cancel (3 seconds)'
    else if (kind === 'semantics') browser.element.formAction = 'https://other.test/send'
    else if (kind === 'identity') browser.sameElement = false
    else browser.identity = {}
    review.resolve()
    await expect(result).resolves.toMatchObject({ ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_action_target_changed' })
    expect(browser.click).not.toHaveBeenCalled()
    expect(browser.dialog).not.toHaveBeenCalled()
  })

  it('cancels a waiting reviewer and ignores its late approval', async () => {
    const review = gate(), controller = new AbortController(), authorize = vi.fn<BrowserActionAuthorizer>(() => review.promise)
    const result = automation().run(action, () => {}, controller.signal, undefined, authorize)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await expect(result).resolves.toMatchObject({ ok: false, outcome: 'not-started' })
    expect(authorize.mock.calls[0][1].aborted).toBe(true)
    review.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(browser.click).not.toHaveBeenCalled()
  })

  it('interrupts approval when a new dialog appears, without leaving a late action alive', async () => {
    const review = gate(), authorize = vi.fn<BrowserActionAuthorizer>(() => review.promise)
    const result = automation().run(action, () => {}, undefined, undefined, authorize)
    await vi.advanceTimersByTimeAsync(0)
    browser.identity = {}
    browser.notifyInteraction()
    await expect(result).resolves.toMatchObject({ ok: false, executed: false, outcome: 'not-started' })
    expect(authorize.mock.calls[0][1].aborted).toBe(true)
    review.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(browser.click).not.toHaveBeenCalled()
  })

  it('keeps an existing dialog pending while its response awaits approval', async () => {
    browser.identity = {}
    const review = gate(), authorize = vi.fn<BrowserActionAuthorizer>(() => review.promise)
    const result = automation().run({ tabId: 'page', action: 'handle_dialog', accept: true }, () => {}, undefined, undefined, authorize)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(browser.dialog).not.toHaveBeenCalled()
    expect(browser.closed).toBe(false)
    expect(authorize.mock.calls[0][1].aborted).toBe(false)
    review.resolve()
    await expect(result).resolves.toMatchObject({ ok: true, executed: true, outcome: 'completed' })
    expect(browser.dialog).toHaveBeenCalledWith(true, undefined)
  })

  it('returns a dialog opened by approved input as pending instead of cancelling it', async () => {
    const clicked = gate()
    browser.click.mockImplementation(() => { browser.identity = {}; browser.notifyInteraction(); return clicked.promise })
    const result = automation().run(action, () => {}, undefined, undefined, async () => {})
    await expect(result).resolves.toMatchObject({ ok: true, executed: true, outcome: 'pending', interaction: { dialog: { type: 'confirm' } } })
    expect(browser.closed).toBe(false)
    expect(browser.dialog).not.toHaveBeenCalled()
    clicked.resolve()
  })

  it('keeps an announced interaction pending until its details are ready, even if the input has returned', async () => {
    const details = gate()
    browser.settle.mockResolvedValueOnce(undefined).mockImplementation(() => details.promise)
    browser.click.mockImplementation(async () => { browser.notifyInteraction() })
    let settled = false
    const result = automation().run(action, () => {}, undefined, undefined, async () => {}).then(value => { settled = true; return value })
    await vi.advanceTimersByTimeAsync(0)
    expect(browser.click).toHaveBeenCalledOnce()
    expect(settled).toBe(false)
    details.resolve()
    await expect(result).resolves.toMatchObject({ ok: true, executed: true, outcome: 'pending' })
  })

  it('resumes only the remaining action time after locating and approval', async () => {
    const review = gate()
    browser.wait.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 5_000)))
    browser.click.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 26_000)))
    const result = automation().run(action, () => {}, undefined, undefined, () => review.promise)
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(browser.click).not.toHaveBeenCalled()
    review.resolve()
    await vi.advanceTimersByTimeAsync(25_000)
    await expect(result).resolves.toMatchObject({ ok: false, reasonCode: 'browser_automation_timeout' })
    expect(browser.click).toHaveBeenCalledWith({ timeout: 25_000, signal: expect.any(AbortSignal) })
  })

  it.each([true, false])('prepares and restores input for a nested frame or a hidden main frame (%s)', async framed => {
    const review = gate(), events: string[] = []
    const restore = vi.fn(() => { events.push('restore') })
    const prepareInput = vi.fn(async () => { events.push('prepare'); return restore })
    browser.click.mockImplementation(async () => { events.push('input') })
    const result = automation({ prepareInput, isInputSurfaceVisible: () => framed }).run({ ...action, locator: { frames: framed ? ['iframe', 'iframe'] : [], selector: 'button' } }, () => {}, undefined, undefined, () => review.promise)
    await vi.advanceTimersByTimeAsync(0)
    expect(prepareInput).not.toHaveBeenCalled()
    review.resolve()
    await expect(result).resolves.toMatchObject({ ok: true, outcome: 'completed' })
    expect(events).toEqual(['prepare', 'input', 'restore'])
    expect(browser.click).toHaveBeenCalledOnce()
    expect(restore).toHaveBeenCalledOnce()
  })

  it.each(['failure', 'cancellation'] as const)('restores a frame input surface on %s without replaying the input', async mode => {
    const input = gate(), controller = new AbortController(), restore = vi.fn(), releaseWake = vi.fn()
    browser.click.mockImplementation(() => mode === 'failure' ? Promise.reject(new Error('Native input failed')) : input.promise)
    const result = automation({ prepareInput: async () => restore, keepAwake: () => releaseWake })
      .run({ ...action, locator: { frames: ['iframe'], selector: 'button' } }, () => {}, controller.signal)
    await vi.advanceTimersByTimeAsync(0)
    if (mode === 'cancellation') controller.abort()
    await expect(result).resolves.toMatchObject({ ok: false, outcome: 'unknown' })
    expect(restore).toHaveBeenCalledOnce()
    input.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(browser.click).toHaveBeenCalledOnce()
    expect(releaseWake).toHaveBeenCalledOnce()
  })

  it('releases the wake lease even when restoring the native frame fails', async () => {
    const release = vi.fn()
    const runner = automation({
      keepAwake: () => release,
      prepareInput: async () => () => { throw new Error('Native frame closed') },
    })
    await expect(runner.run({ ...action, locator: { frames: ['iframe'], selector: 'button' } }, () => {}))
      .rejects.toThrow('Native frame closed')
    expect(release).toHaveBeenCalledOnce()
  })

  it('keeps the CDP bridge warm across pre-dispatch locator failures while closing on post-start failure', async () => {
    const runner = automation()
    browser.wait.mockRejectedValueOnce(new Error('strict mode violation: locator resolved to 2 elements'))
    const ambiguous = await runner.run(action, () => {})
    expect(ambiguous).toMatchObject({ ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_action_target_ambiguous' })
    expect(browser.closed).toBe(false)

    const succeeded = await runner.run(action, () => {})
    expect(succeeded).toMatchObject({ ok: true, executed: true, outcome: 'completed' })
    expect(browser.closed).toBe(false)

    browser.click.mockRejectedValueOnce(new Error('input failed after start'))
    const failedAfterStart = await runner.run(action, () => {})
    expect(failedAfterStart).toMatchObject({ ok: false, outcome: 'unknown' })
    expect(browser.closed).toBe(true)
  })

  it.each([
    ['click', 0, 'browser_action_target_unavailable'],
    ['double_click', 0, 'browser_action_target_unavailable'],
    ['click', 2, 'browser_action_target_ambiguous'],
  ] as const)('returns before approval or input for a default %s with %i visible matches', async (kind, count, reasonCode) => {
    const filter = vi.fn(() => ({ count: async () => count, waitFor: browser.wait }))
    browser.customPage = { locator: () => ({ filter }) }
    const authorize = vi.fn<BrowserActionAuthorizer>(async () => {})
    const result = await automation().run({ ...action, action: kind }, () => {}, undefined, undefined, authorize)
    expect(result).toMatchObject({ ok: false, executed: false, outcome: 'not-started', reasonCode })
    expect(filter).toHaveBeenCalledWith({ visible: true })
    expect(browser.wait).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
    expect(browser.click).not.toHaveBeenCalled()
    expect(browser.closed).toBe(false)
  })

  it.each([undefined, 0, 150])('clicks one visible target and waits for it only with explicit timeoutMs %s', async timeoutMs => {
    const visible = { count: async () => 1, waitFor: browser.wait, elementHandle: async () => null, click: browser.click }
    browser.customPage = { locator: () => ({ filter: () => visible }) }
    const result = await automation().run({ ...action, timeoutMs }, () => {})
    expect(result).toMatchObject({ ok: true, executed: true, outcome: 'completed' })
    if (timeoutMs === undefined) expect(browser.wait).not.toHaveBeenCalled()
    else expect(browser.wait).toHaveBeenCalledWith(expect.objectContaining({ state: 'visible', timeout: timeoutMs }))
    expect(browser.click).toHaveBeenCalledOnce()
  })

  it('filters wait locators to the first visible match when filter is supported', async () => {
    const firstWait = vi.fn().mockResolvedValue(undefined)
    const filtered = { first: vi.fn(() => ({ waitFor: firstWait })) }
    browser.customPage = { locator: () => ({ filter: vi.fn(() => filtered), waitFor: browser.wait }) }
    const authorize = vi.fn<BrowserActionAuthorizer>(async () => {})
    const result = await automation().run({ action: 'wait', tabId: 'page', locator: { selector: '.item' }, waitMs: 60 }, () => {}, undefined, undefined, authorize)
    expect(result).toMatchObject({ ok: true, executed: true, outcome: 'completed' })
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ element: null }), expect.any(AbortSignal))
    expect(filtered.first).toHaveBeenCalledOnce()
    expect(firstWait).toHaveBeenCalledWith(expect.objectContaining({ state: 'visible', timeout: 60 }))
    expect(browser.wait).not.toHaveBeenCalled()
  })

  it('checks visibility immediately for waitMs zero even with no operation deadline', async () => {
    const visible = { count: async () => 0, waitFor: browser.wait }
    browser.customPage = { locator: () => ({ filter: () => ({ first: () => visible }) }) }
    const result = await automation().run({ action: 'wait', locator: { selector: '.late' }, waitMs: 0, timeoutMs: 0 }, () => {})
    expect(result).toMatchObject({ ok: false, reasonCode: 'browser_action_target_unavailable', outcome: 'not-started' })
    expect(browser.wait).not.toHaveBeenCalled()
  })

  it('lets a timed page wait outlive the implicit deadline while retaining cancellation', async () => {
    const controller = new AbortController()
    const release = vi.fn()
    const result = automation({ keepAwake: () => release }).run(
      { action: 'wait', tabId: 'page', waitMs: 60_000 }, () => {}, controller.signal,
    )
    await vi.advanceTimersByTimeAsync(40_000)
    controller.abort()
    await expect(result).resolves.toMatchObject({ ok: false, reasonCode: 'browser_automation_cancelled' })
    expect(release).toHaveBeenCalledOnce()
  })

  it.each([undefined, 0, 10_000])('honors locator waitMs subject to an explicit overall budget %s', async timeoutMs => {
    const match = gate()
    browser.wait.mockReturnValue(match.promise)
    browser.customPage = { locator: () => ({ filter: () => ({ first: () => ({ waitFor: browser.wait }) }) }) }
    const result = automation().run({ action: 'wait', tabId: 'page', waitMs: 60_000, timeoutMs, locator: { selector: '.late' } }, () => {})
    await vi.advanceTimersByTimeAsync(45_000)
    expect(browser.wait).toHaveBeenCalledWith(expect.objectContaining({ timeout: 60_000 }))
    match.resolve()
    await expect(result).resolves.toMatchObject(timeoutMs ? { ok: false, reasonCode: 'browser_action_target_unavailable' } : { ok: true })
  })

  it('retains the default deadline for an unspecified locator wait', async () => {
    const match = gate()
    browser.wait.mockReturnValue(match.promise)
    browser.customPage = { locator: () => ({ filter: () => ({ first: () => ({ waitFor: browser.wait }) }) }) }
    const result = automation().run({ action: 'wait', tabId: 'page', locator: { selector: '.late' } }, () => {})
    await vi.advanceTimersByTimeAsync(30_000)
    match.resolve()
    await expect(result).resolves.toMatchObject({ ok: false, reasonCode: 'browser_action_target_unavailable' })
  })

  it.each([0, 2])('keeps a completed click when its postSnapshot matches %i elements', async count => {
    const button = { waitFor: browser.wait, click: browser.click, elementHandle: async () => null }
    browser.customPage = { locator: (selector: string) => selector === 'button' ? button : { count: async () => count } }
    const result = await automation().run({ ...action, postSnapshot: { selector: '.price' } }, () => {})
    expect(result).toMatchObject({ ok: true, executed: true, outcome: 'completed',
      postSnapshot: { reasonCode: count ? 'browser_action_target_ambiguous' : 'browser_action_target_unavailable' } })
    expect(browser.click).toHaveBeenCalledOnce()
  })

  it('diagnoses role mismatches when exact=false and synthesizes non-empty candidate summaries when ariaSnapshot is empty', async () => {
    const candidate = {
      ariaSnapshot: vi.fn(async () => '   '),
      evaluate: vi.fn(async (fn: (el: unknown) => string) => fn({
        closest: () => ({ tagName: 'DIV', getAttribute: (name: string) => name === 'role' ? 'tab' : null, textContent: '  密钥  ' }),
        tagName: 'SPAN', getAttribute: () => null, textContent: '密钥',
      })),
    }
    const emptyVisible = { filter: () => ({ count: async () => 0 }), count: async () => 0 }
    const textCandidates = { filter: () => ({ count: async () => 1, nth: () => candidate }) }
    browser.customPage = { getByRole: () => emptyVisible, getByLabel: () => emptyVisible, getByText: () => textCandidates, locator: () => ({}) }
    const result = await automation().run({ action: 'click', tabId: 'page', locator: { role: 'menuitem', name: '密钥', exact: false } }, () => {})
    expect(result).toMatchObject({
      ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_action_target_unavailable',
      locatorDiagnostics: { matchedBy: 'text', candidateCount: 1, candidates: ['- tab "密钥"'], truncated: false },
    })
    expect(browser.closed).toBe(false)
  })

  it('replaces a stale bridge across prerender/BFCache target swaps before closing the old lease and reports wait locator timeouts as not-started', async () => {
    const activities: string[] = []
    const runner = automation({ activity: (entry) => activities.push(`${entry.action}:${entry.status}`) })
    await expect(runner.run(action, () => {})).resolves.toMatchObject({ ok: true, outcome: 'completed' })
    expect(browser.bridgesCreated).toBe(1)

    browser.currentTarget = false
    const firstWait = vi.fn().mockResolvedValue(undefined)
    browser.customPage = { getByRole: () => ({ filter: () => ({ first: () => ({ waitFor: firstWait }) }) }), locator: () => ({}) }
    await expect(runner.run({ action: 'wait', tabId: 'page', locator: { role: 'heading', name: 'WebSocket' } }, () => {}))
      .resolves.toMatchObject({ ok: true, executed: true, outcome: 'completed' })
    expect(browser.bridgesCreated).toBe(2)
    expect(browser.bridgeOrder).toEqual(['page:1', 'page:2', 'close:1'])
    expect(browser.closed).toBe(false)

    browser.currentTarget = true
    firstWait.mockRejectedValueOnce(Object.assign(new Error('Locator wait timed out'), { name: 'TimeoutError' }))
    const timedOutWait = await runner.run({ action: 'wait', tabId: 'page', locator: { role: 'heading', name: 'Missing' }, timeoutMs: 150 }, () => {})
    expect(timedOutWait).toMatchObject({ ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_action_target_unavailable' })
    expect(activities.at(-1)).toBe('wait:failed')
    expect(browser.closed).toBe(false)
  })

  it('diagnoses default exact=true mismatches even when a hidden duplicate matches the exact name', async () => {
    const candidate = { ariaSnapshot: vi.fn(async () => '- heading "Gemini 2.5 Pro" [level=2]'), evaluate: vi.fn() }
    browser.customPage = {
      getByRole: (_role: string, opts?: { exact?: boolean }) => opts?.exact === false
        ? { filter: () => ({ count: async () => 1, nth: () => candidate }) }
        : { count: async () => 1, filter: () => ({ count: async () => 0 }) },
      getByLabel: () => ({ filter: () => ({ count: async () => 0 }), count: async () => 0 }),
      getByText: () => ({ filter: () => ({ count: async () => 0 }), count: async () => 0 }),
      locator: () => ({}),
    }
    const result = await automation().run({ action: 'click', tabId: 'page', locator: { role: 'heading', name: 'Gemini 2.5' } }, () => {})
    expect(result).toMatchObject({
      ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_action_target_unavailable',
      locatorDiagnostics: { matchedBy: 'role', candidateCount: 1, candidates: ['- heading "Gemini 2.5 Pro" [level=2]'], truncated: false },
    })
    expect(browser.closed).toBe(false)
  })

  it('dispatches a bubbling keyup event after fill during default type so keyup-driven filters react', async () => {
    const dispatchedEvents: Array<{ type: string; key: string; bubbles: boolean }> = []
    const fill = vi.fn(async () => {})
    class MockKeyboardEvent {
      readonly type: string; readonly key: string; readonly bubbles: boolean
      constructor(type: string, init?: { key?: string; bubbles?: boolean }) {
        this.type = type; this.key = init?.key ?? ''; this.bubbles = Boolean(init?.bubbles)
      }
    }
    const evaluate = vi.fn(async (fn: (el: unknown, arg?: string) => unknown, arg?: string) => fn({
      tagName: 'INPUT', type: 'text', value: 'Hydrogen', isConnected: true,
      ownerDocument: { defaultView: { KeyboardEvent: MockKeyboardEvent } },
      form: null, closest: () => null, getAttribute: () => null, hasAttribute: () => false,
      dispatchEvent: (event: MockKeyboardEvent) => { dispatchedEvents.push({ type: event.type, key: event.key, bubbles: event.bubbles }); return true },
    }, arg))
    const elementHandle = { fill, evaluate, dispose: browser.dispose }
    browser.customPage = { locator: () => ({ waitFor: browser.wait, elementHandle: async () => elementHandle, elementHandles: async () => [] }) }
    const result = await automation().run({ action: 'type', tabId: 'page', locator: { selector: 'input[placeholder="Ex. ium"]' }, text: 'Hydrogen' }, () => {})
    expect(result).toMatchObject({ ok: true, executed: true, outcome: 'completed' })
    expect(fill).toHaveBeenCalledWith('Hydrogen', expect.objectContaining({ timeout: 30_000 }))
    expect(dispatchedEvents).toEqual([{ type: 'keyup', key: 'n', bubbles: true }])
  })

  it('reports pre-dispatch invalid keys and pointer-interception errors as not-started while keeping the bridge warm', async () => {
    const runner = automation()
    browser.customPage = {
      keyboard: { press: vi.fn(async () => { throw new Error('keyboard.press: Unknown key: "Hydrogen"') }) },
      locator: () => ({
        waitFor: browser.wait,
        elementHandle: async () => ({
          click: vi.fn(async () => { throw new Error('elementHandle.click: Timeout 30000ms exceeded.\nCall log:\n  - <div class="cookie-banner">…</div> subtree intercepts pointer events') }),
          evaluate: browser.evaluate, dispose: browser.dispose,
        }),
      }),
    }
    const invalidKeyResult = await runner.run({ action: 'send_keys', tabId: 'page', keys: 'Hydrogen' }, () => {})
    expect(invalidKeyResult).toMatchObject({ ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_action_invalid_keys', error: expect.stringContaining('use type to enter text strings') })
    expect(browser.closed).toBe(false)

    const interceptedClick = await runner.run({ action: 'click', tabId: 'page', locator: { selector: 'button.covered' } }, () => {})
    expect(interceptedClick).toMatchObject({ ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_automation_failed', error: expect.stringContaining('No input was dispatched to the page.') })
    expect(browser.closed).toBe(false)
  })

  it('fails fast on scoped snapshot when no visible element matches instead of hanging in ariaSnapshot', async () => {
    const ariaSnapshot = vi.fn(async () => '- cell "Gemini 2.5 Pro"')
    browser.customPage = {
      getByText: (_text: string, opts?: { exact?: boolean }) => ({
        filter: () => opts?.exact === false
          ? { count: async () => 1, nth: () => ({ ariaSnapshot: vi.fn(async () => '- cell "Gemini 2.5 Pro"'), evaluate: vi.fn() }) }
          : { count: async () => 0, waitFor: vi.fn(), ariaSnapshot },
      }),
      locator: () => ({ count: async () => 0, ariaSnapshot }),
    }
    const runner = automation()
    const exactMismatch = await runner.run({ action: 'snapshot', tabId: 'page', locator: { text: '2.5 Pro', exact: true } }, () => {})
    expect(exactMismatch).toMatchObject({
      ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_action_target_unavailable',
      locatorDiagnostics: { matchedBy: 'text', candidateCount: 1, candidates: ['- cell "Gemini 2.5 Pro"'] },
    })
    expect(ariaSnapshot).not.toHaveBeenCalled()
    expect(browser.closed).toBe(false)

    const selectorMiss = await runner.run({ action: 'snapshot', tabId: 'page', locator: { selector: 'h2#missing-anchor' } }, () => {})
    expect(selectorMiss).toMatchObject({ ok: false, executed: false, outcome: 'not-started', reasonCode: 'browser_action_target_unavailable' })
    expect(ariaSnapshot).not.toHaveBeenCalled()
    expect(browser.closed).toBe(false)
  })

  it('retargets covered card thumbnails to their same-card clickable container before approval while never retargeting foreign overlays', async () => {
    interface MockCardNode {
      tagName: string; isConnected: boolean; parentElement: MockCardNode | null; children: MockCardNode[]
      textContent: string; type: string; href: string; isContentEditable: boolean; form: null; ownerDocument: unknown
      getAttribute: (name: string) => string | null; hasAttribute: (name: string) => boolean
      matches: (selector: string) => boolean; closest: (selector: string) => MockCardNode | null
      contains: (other: unknown) => boolean; scrollIntoView: ReturnType<typeof vi.fn>
      getBoundingClientRect: () => { left: number; top: number; width: number; height: number; right: number; bottom: number }
      _style: Record<string, string>
    }
    const createNode = (opts: { tag: string; rect: { left: number; top: number; width: number; height: number }; cursor?: string; position?: string; role?: string; href?: string; text?: string; parent?: MockCardNode | null }): MockCardNode => {
      const children: MockCardNode[] = []
      const node: MockCardNode = {
        tagName: opts.tag.toUpperCase(), isConnected: true, parentElement: opts.parent ?? null, children,
        textContent: opts.text ?? '', type: '', href: opts.href ?? '', isContentEditable: false, form: null, ownerDocument: null as unknown,
        getAttribute: (name: string) => name === 'role' ? (opts.role ?? null) : name === 'href' ? (opts.href ?? null) : null,
        hasAttribute: (name: string) => name === 'href' && Boolean(opts.href),
        matches: (selector: string) => selector.split(',').map((s) => s.trim()).some((part) => {
          if (part === 'a[href]') return opts.tag === 'a' && Boolean(opts.href)
          if (part === '[role="button"]') return opts.role === 'button'
          if (part === '[role="link"]') return opts.role === 'link'
          if (part === '[contenteditable="true"]' || part === '[tabindex]') return false
          return part === opts.tag
        }),
        closest(selector: string) {
          let cur: MockCardNode | null = node
          while (cur) { if (cur.matches(selector)) return cur; cur = cur.parentElement }
          return null
        },
        contains(other: unknown) {
          let cur = other as MockCardNode | null
          while (cur) { if (cur === node) return true; cur = cur.parentElement }
          return false
        },
        scrollIntoView: vi.fn(),
        getBoundingClientRect: () => ({ ...opts.rect, right: opts.rect.left + opts.rect.width, bottom: opts.rect.top + opts.rect.height }),
        _style: { cursor: opts.cursor ?? 'auto', position: opts.position ?? 'static', borderLeftWidth: '0px', borderRightWidth: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' },
      }
      if (opts.parent) opts.parent.children.push(node)
      return node
    }

    const docEl = createNode({ tag: 'html', rect: { left: 0, top: 0, width: 1000, height: 800 } })
    const body = createNode({ tag: 'body', rect: { left: 0, top: 0, width: 1000, height: 800 }, parent: docEl })
    const card = createNode({ tag: 'div', rect: { left: 100, top: 120, width: 220, height: 320 }, cursor: 'pointer', text: '《王血重燃》', parent: body })
    const coverWrap = createNode({ tag: 'div', rect: { left: 100, top: 120, width: 220, height: 240 }, parent: card })
    const thumbImg = createNode({ tag: 'img', rect: { left: 100, top: 120, width: 220, height: 240 }, parent: coverWrap })
    const maskOverlay = createNode({ tag: 'div', rect: { left: 100, top: 120, width: 220, height: 240 }, position: 'absolute', parent: card })
    const coveredButton = createNode({ tag: 'button', rect: { left: 400, top: 200, width: 120, height: 40 }, text: 'Submit', parent: body })
    const cookieBanner = createNode({ tag: 'div', rect: { left: 0, top: 180, width: 1000, height: 120 }, position: 'fixed', parent: body })

    const doc = {
      body, documentElement: docEl,
      defaultView: { innerWidth: 1000, innerHeight: 800, getComputedStyle: (el: { _style: Record<string, string> }) => el._style },
      elementFromPoint: (x: number, y: number) => (x >= 100 && x <= 320 && y >= 120 && y <= 360 ? maskOverlay : cookieBanner),
    }
    for (const node of [docEl, body, card, coverWrap, thumbImg, maskOverlay, coveredButton, cookieBanner]) node.ownerDocument = doc

    const cardClick = vi.fn().mockResolvedValue(undefined), rawImgClick = vi.fn().mockResolvedValue(undefined), btnClick = vi.fn().mockResolvedValue(undefined)
    const makeHandle = (domNode: MockCardNode, clickFn: ReturnType<typeof vi.fn>) => ({
      domNode, click: clickFn, dispose: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn(async (fn: (el: unknown, arg?: unknown) => unknown, arg?: unknown) => fn(domNode, arg)),
      evaluateHandle: vi.fn(async (fn: (el: unknown) => { target: MockCardNode | null; position: { x: number; y: number } | null }) => {
        const res = fn(domNode)
        return {
          dispose: vi.fn().mockResolvedValue(undefined),
          getProperty: async (prop: string) => prop === 'target'
            ? { asElement: () => (res.target === card ? cardHandle : null), dispose: vi.fn().mockResolvedValue(undefined) }
            : { jsonValue: async () => res.position, dispose: vi.fn().mockResolvedValue(undefined) },
        }
      }),
    })
    const cardHandle = makeHandle(card, cardClick), imgHandle = makeHandle(thumbImg, rawImgClick), btnHandle = makeHandle(coveredButton, btnClick)

    browser.customPage = {
      url: () => 'https://www.douyin.com/jingxuan',
      getByRole: () => ({ filter: () => ({ waitFor: browser.wait, count: async () => 1, elementHandle: async () => imgHandle, evaluate: async (fn: (el: unknown, arg: unknown) => unknown, arg: { domNode: unknown }) => fn(thumbImg, arg.domNode) }) }),
      locator: (sel: string) => ({
        filter: () => ({ waitFor: browser.wait, count: async () => 1, elementHandle: async () => btnHandle, evaluate: async (fn: (el: unknown, arg: unknown) => unknown, arg: { domNode: unknown }) => fn(coveredButton, arg.domNode) }),
        waitFor: browser.wait,
        evaluate: sel === 'body' ? async () => '0:0:0' : async (fn: (el: unknown, arg: unknown) => unknown, arg: { domNode: unknown }) => fn(coveredButton, arg.domNode),
      }),
    }

    const authorize = vi.fn<BrowserActionAuthorizer>(async () => {})
    const runner = automation({ publicUrl: () => 'https://www.douyin.com/jingxuan' })
    const cardResult = await runner.run({ action: 'click', tabId: 'page', locator: { role: 'img', name: '《王血重燃》' } }, () => {}, undefined, undefined, authorize)
    expect(cardResult).toMatchObject({ ok: true, executed: true, outcome: 'completed' })
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ element: expect.objectContaining({ tag: 'div' }) }), expect.any(AbortSignal))
    expect(cardClick).toHaveBeenCalledWith(expect.objectContaining({ position: { x: 110, y: 120 } }))
    expect(rawImgClick).not.toHaveBeenCalled()

    const buttonResult = await runner.run({ action: 'click', tabId: 'page', locator: { selector: 'button.covered' } }, () => {}, undefined, undefined, authorize)
    expect(buttonResult).toMatchObject({ ok: true, executed: true, outcome: 'completed' })
    expect(btnClick).toHaveBeenCalledWith(expect.not.objectContaining({ position: expect.anything() }))
  })
})

describe('per-tab debugger ownership, TabTransport and pointer overlay', () => {
  function fixture() {
    let attached = false, sequence = 0
    const debuggerPort = Object.assign(new EventEmitter(), {
      isAttached: () => attached,
      attach: vi.fn(() => { attached = true }),
      detach: vi.fn(() => { attached = false; debuggerPort.emit('detach', {}, 'target_closed') }),
      sendCommand: vi.fn(async (method: string, _params?: object, _sessionId?: string): Promise<unknown> => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'owned-page' } }
        if (method === 'Target.attachToTarget') return { sessionId: `lease-${++sequence}` }
        return {}
      }),
    })
    const owner = new BrowserDebugger({ debugger: debuggerPort, isDestroyed: () => false } as unknown as WebContents)
    return { owner, debuggerPort }
  }

  it.each([false, true])('keeps input ordered through repaint readiness and rejects a late input after close=%s', async closed => {
    const { owner, debuggerPort } = fixture()
    let ready!: () => void
    const repaint = new Promise<void>(resolve => { ready = resolve })
    const waitForInputSurface = vi.fn(() => repaint), onInput = vi.fn()
    const transport = new TabTransport({ tabId: 'tab', debugger: owner, assertCurrent() {}, validateNavigation() {},
      contents: { getTitle: () => '', getURL: () => 'https://example.test/' } as unknown as WebContents,
      waitForInputSurface, onInput })
    const replies = vi.fn()
    transport.onmessage = replies
    await transport.start()
    debuggerPort.sendCommand.mockClear()
    transport.send({ id: 1, sessionId: 'tab', method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed' } })
    transport.send({ id: 2, sessionId: 'tab', method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased' } })
    await vi.waitFor(() => expect(waitForInputSurface).toHaveBeenCalledOnce())
    expect(onInput).not.toHaveBeenCalled()
    expect(debuggerPort.sendCommand).not.toHaveBeenCalled()
    if (closed) await transport.close()
    ready()
    if (closed) {
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      expect(onInput).not.toHaveBeenCalled()
      expect(debuggerPort.sendCommand.mock.calls.some(([method]) => method.startsWith('Input.'))).toBe(false)
    } else {
      await vi.waitFor(() => expect(replies).toHaveBeenCalledTimes(2))
      expect(debuggerPort.sendCommand.mock.calls.map(([, params]) => params)).toEqual([{ type: 'mousePressed' }, { type: 'mouseReleased' }])
      expect(onInput).toHaveBeenCalledTimes(2)
      await transport.close()
    }
  })

  it('shares one native attachment, isolates consumer domains and routes only their own child sessions', async () => {
    const { owner, debuggerPort } = fixture()
    const automationMessage = vi.fn(), inspectorMessage = vi.fn()
    const [automation, inspector] = await Promise.all([owner.acquire(automationMessage), owner.acquire(inspectorMessage)])
    expect(debuggerPort.attach).toHaveBeenCalledOnce()
    expect(automation.id).not.toBe(inspector.id)
    debuggerPort.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'frame', targetInfo: { type: 'iframe' } }, automation.id)
    debuggerPort.emit('message', {}, 'Runtime.consoleAPICalled', { type: 'log' }, 'frame')
    expect(automationMessage).toHaveBeenLastCalledWith('Runtime.consoleAPICalled', { type: 'log' }, 'frame')
    expect(inspectorMessage).not.toHaveBeenCalled()
    debuggerPort.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'nested', targetInfo: { type: 'iframe' } }, 'frame')
    await automation.send('Runtime.enable', {}, 'nested')
    debuggerPort.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'frame' }, automation.id)
    await expect(automation.send('Runtime.enable', {}, 'nested')).rejects.toThrow('browser_debugger_session_closed')
    await expect(inspector.send('DOM.enable', {}, 'frame')).rejects.toThrow('browser_debugger_session_closed')
    await inspector.release()
    expect(debuggerPort.detach).not.toHaveBeenCalled()
    await automation.send('Runtime.enable')
    expect(debuggerPort.sendCommand).toHaveBeenLastCalledWith('Runtime.enable', undefined, automation.id)
    await automation.release()
    expect(debuggerPort.detach).toHaveBeenCalledOnce()
    expect(debuggerPort.listenerCount('message')).toBe(0)
  })

  it('rejects outstanding work on native detach and reconnects only on a new explicit acquisition', async () => {
    const { owner, debuggerPort } = fixture()
    const closed = vi.fn()
    const lease = await owner.acquire(undefined, closed)
    debuggerPort.sendCommand.mockImplementationOnce(() => new Promise(() => {}))
    const pending = lease.send('Page.captureScreenshot')
    debuggerPort.detach()
    await expect(pending).rejects.toThrow('browser_debugger_detached')
    expect(closed).toHaveBeenCalledOnce()
    await expect(lease.send('Input.insertText', { text: 'must not replay' })).rejects.toThrow('browser_debugger_session_closed')
    expect(debuggerPort.attach).toHaveBeenCalledTimes(1)
    const next = await owner.acquire()
    expect(debuggerPort.attach).toHaveBeenCalledTimes(2)
    await next.release()
  })

  it('revokes an acquisition awaiting native target discovery and respects externally attached debuggers', async () => {
    const { owner, debuggerPort } = fixture()
    let finish!: (value: unknown) => void
    debuggerPort.sendCommand.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const pending = owner.acquire()
    owner.dispose('browser_module_disabled')
    await expect(pending).rejects.toThrow('browser_module_disabled')
    finish({ targetInfo: { targetId: 'owned-page' } })
    await Promise.resolve()
    expect(debuggerPort.sendCommand).toHaveBeenCalledTimes(1)
    await expect(owner.acquire()).rejects.toThrow('browser_debugger_closed')

    const external = fixture()
    external.debuggerPort.attach()
    await expect(external.owner.acquire()).rejects.toThrow('browser_debugger_in_use')
    external.owner.dispose()
    expect(external.debuggerPort.detach).not.toHaveBeenCalled()
  })

  it('detects prerender or BFCache primary target swaps without detaching the shared WebContents attachment', async () => {
    const { owner, debuggerPort } = fixture()
    let activeTargetId = 'owned-page', leaseSeq = 0
    debuggerPort.sendCommand.mockImplementation(async (method: string) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: activeTargetId } }
      if (method === 'Target.attachToTarget') return { sessionId: `lease-${++leaseSeq}` }
      return {}
    })
    const transport = new TabTransport({
      tabId: 'tab', debugger: owner, assertCurrent() {}, validateNavigation() {},
      contents: { getTitle: () => '', getURL: () => 'https://example.test/' } as unknown as WebContents,
    })
    await transport.start()
    await expect(transport.hasCurrentTarget()).resolves.toBe(true)
    activeTargetId = 'prerender-activated-page'
    await expect(transport.hasCurrentTarget()).resolves.toBe(false)

    const replacement = await owner.acquire()
    await transport.close()
    expect(debuggerPort.attach).toHaveBeenCalledOnce()
    expect(debuggerPort.detach).not.toHaveBeenCalled()
    await expect(owner.isCurrentLease(replacement)).resolves.toBe(true)
    await replacement.release()
    expect(debuggerPort.detach).toHaveBeenCalledOnce()
  })

  it('renders Trusted-Types-safe breathing/shimmer overlay payloads and manages agent input windows', async () => {
    const evaluatedExpressions: string[] = []
    const fakeDebugger = {
      acquire: vi.fn(async () => ({
        targetId: 'page-target',
        send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } }
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 }
          if (method === 'Runtime.evaluate' && typeof params?.expression === 'string') evaluatedExpressions.push(params.expression)
          return {}
        }),
        release: vi.fn(async () => {}),
      })),
    }
    const initialConfig = resolveControlOverlayConfig({ enabled: true, lockInput: true, shieldStyle: 'warm-veil', overlayPreset: 'hbs-aurora' })
    const overlay = new BrowserPointerOverlay(fakeDebugger as unknown as ConstructorParameters<typeof BrowserPointerOverlay>[0], () => true, initialConfig, false)

    await overlay.show({ x: 120, y: 180, action: 'click', sequence: 1, documentRevision: 1 }, 1_500)
    expect(evaluatedExpressions.length).toBe(1)
    expect(evaluatedExpressions[0]).not.toMatch(/innerHTML|insertAdjacentHTML/)
    expect(evaluatedExpressions[0]).toContain('"shieldStyle":"warm-veil"')
    expect(evaluatedExpressions[0]).toContain('"grantAgentWindowMs":1500')
    expect(evaluatedExpressions[0]).not.toContain('requestAnimationFrame(() => requestAnimationFrame(')

    await overlay.notifyBlockedInput()
    expect(evaluatedExpressions.at(-1)).toContain('"kind":"hint"')

    const transparentConfig = resolveControlOverlayConfig({ enabled: true, lockInput: true, shieldStyle: 'transparent', overlayPreset: 'amber-pulse' })
    await overlay.syncOverlayState(transparentConfig, true)
    expect(evaluatedExpressions.at(-1)).toContain('"shieldStyle":"transparent"')
    expect(evaluatedExpressions.at(-1)).toContain('"userWaiting":true')

    await overlay.expireAgentInputWindow()
    expect(evaluatedExpressions.at(-1)).toContain('"kind":"agent_window"')
    await overlay.close()
  })
})
