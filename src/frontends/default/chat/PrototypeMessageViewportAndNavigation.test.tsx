// SPDX-License-Identifier: MPL-2.0
import { act, useMemo, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { beginMessageArrayUpdate } from '@shared/chat/messageArrayUpdate'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { LIVE_VOICE_CALL_TURN_METADATA_KEY } from '@shared/contracts/modalityRouting'
import { MessagePresentationScope, useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import { resetSessionNavigationOutlineCacheForTests, seedSessionNavigationOutlineForTests } from '@/features/chat/history/sessionNavigationOutlineStore'
import { updateChatNavigationRailPreferences } from '@/features/content/navigationRailPreferences'
import { initialState, useWorkbenchStore } from '@/store'
import { buildReplyTimeline } from '@/features/chat/activity/chatReplyTimeline'
import { projectPrototypeMessages } from './prototypeMessageProjection'
import { usePrototypeMessageNavigation } from './PrototypeMessageNavigation'
import { usePrototypeMessageViewport, type PrototypeMessageScrollControls } from './usePrototypeMessageViewport'

const ui = vi.hoisted(() => ({ notify: vi.fn(), tip: () => ({ enter: () => {}, leave: () => {} }) }))
vi.mock('../shell/PrototypeUi', () => ({ usePrototypeUi: () => ui }))

describe('projectPrototypeMessages', () => {
  const message = (id: string, role: ChatMessage['role'], content = id): ChatMessage => ({ id, role, content, timestamp: 1, isComplete: true })
  const voiceMessage = (id: string, role: 'user' | 'assistant', callId: string, turnIndex: number, content = id, syntheticUserPlaceholder?: boolean): ChatMessage => ({
    id, role, content, timestamp: 1000 + turnIndex * 100, isComplete: true,
    meta: {
      [LIVE_VOICE_CALL_TURN_METADATA_KEY]: {
        schemaVersion: 1, callId, turnIndex, callStartedAt: 1000,
        ...(syntheticUserPlaceholder ? { syntheticUserPlaceholder: true } : { channelBadge: 'OpenAI Realtime · gpt-realtime-2.1 · marin' }),
      },
    },
  })
  const ordinary = () => false

  it('incrementally projects tail streaming updates, capability inserts, summary refreshes, and boundary splits', () => {
    const earlier = Array.from({ length: 120 }, (_, i): ChatMessage => ({
      ...message(`a-${i}`, 'assistant', i === 0 ? 'same text' : ''),
      toolCalls: [{ id: `c-${i}`, name: 'exec_command', arguments: {}, status: 'completed', result: 'done' }],
    }))
    const tail = { ...message('tail', 'assistant', 'same text'), isComplete: false }
    const rows = [message('u', 'user'), ...earlier, tail]
    const boundary = vi.fn(ordinary), options = { boundaryAnchors: new Set<string>() }
    const first = projectPrototypeMessages(rows, boundary, undefined, options)
    expect(boundary).toHaveBeenCalledTimes(rows.length)
    boundary.mockClear()
    const batch = beginMessageArrayUpdate(rows)
    batch.replace(rows.length - 1, { ...tail, content: 'same text continued' })
    const updated = batch.finish()
    const streamed = projectPrototypeMessages(updated, boundary, first, options)
    expect(boundary).toHaveBeenCalledTimes(1)
    expect(streamed.blocks[0]).toBe(first.blocks[0])
    expect(streamed.blockByMessageId).toBe(first.blockByMessageId)
    expect(streamed.blocks[1]?.deliveries).toBe(first.blocks[1]?.deliveries)
    expect(streamed).toEqual(projectPrototypeMessages(updated, ordinary))

    // Capability segment inserted between text runs forces recheck
    const capTail = { ...message('tail', 'assistant', 'ab'), isComplete: false, segments: [{ type: 'text' as const, content: 'ab' }] }
    const capRows = [message('u', 'user'), message('middle', 'assistant'), capTail]
    const capFirst = projectPrototypeMessages(capRows, boundary, undefined, options)
    const capUpdate = beginMessageArrayUpdate(capRows)
    capUpdate.replace(2, { ...capTail, segments: [{ type: 'text', content: 'a' }, { type: 'runtime-capability', itemId: 'new-capability' }, { type: 'text', content: 'b' }] })
    const capChanged = capUpdate.finish()
    boundary.mockClear()
    const capProjected = projectPrototypeMessages(capChanged, boundary, capFirst, options)
    expect(boundary.mock.calls.length).toBeGreaterThan(1)
    expect(capProjected).toEqual(projectPrototypeMessages(capChanged, ordinary))

    // Summary refresh, middle edits, and boundary anchor split
    let split = false
    const splitBoundary = vi.fn((m: ChatMessage) => m.id === 'middle' && split)
    const emptyRows = [message('u', 'user'), message('middle', 'assistant', ''), { ...message('tail', 'assistant', ''), isComplete: false }]
    const apply = (before: ChatMessage[], index: number, content: string) => {
      const b = beginMessageArrayUpdate(before); b.replace(index, { ...before[index]!, content }); return b.finish()
    }
    const s1 = projectPrototypeMessages(emptyRows, splitBoundary, undefined, options)
    const started = apply(emptyRows, 2, 'a')
    splitBoundary.mockClear()
    const s2 = projectPrototypeMessages(started, splitBoundary, s1, options)
    expect(splitBoundary.mock.calls.length).toBeGreaterThan(1)
    const continued = apply(started, 2, 'ab')
    splitBoundary.mockClear()
    const s3 = projectPrototypeMessages(continued, splitBoundary, s2, options)
    expect(splitBoundary).toHaveBeenCalledTimes(1)
    expect(s3.blocks[0]?.summary).toBe('ab'); expect(s2.blocks[0]?.summary).toBe('a')
    const changed = apply(continued, 1, 'earlier')
    const s4 = projectPrototypeMessages(changed, splitBoundary, s3, options)
    expect(s4.blocks[0]?.summary).toBe('earlier')
    split = true
    const s5 = projectPrototypeMessages(apply(changed, 2, 'abc'), splitBoundary, s4, { boundaryAnchors: new Set(['middle']) })
    expect(s5.blocks.map((b) => b.messageIds)).toEqual([['u'], ['middle'], ['tail']])
  })

  it('hides internal voice delegations, reuses settled replies across prepend, and preserves live-to-stored reply anchors', () => {
    const internalUser = { ...message('v', 'user'), meta: { hbsVoiceDelegatedTurnV1: { internal: true, schemaVersion: 1 } } }
    expect([...projectPrototypeMessages([internalUser, message('receipt', 'assistant')], ordinary).blockByMessageId.keys()]).toEqual(['receipt'])

    const history = [message('u1', 'user'), message('a1', 'assistant'), message('u2', 'user'), message('a2', 'assistant')]
    const first = projectPrototypeMessages(history, ordinary)
    const streamed = [...history.slice(0, -1), { ...history[3], content: 'continued', isComplete: false }]
    const second = projectPrototypeMessages(streamed, ordinary, first)
    expect(second.blocks[1]).toBe(first.blocks[1])
    expect(second.blockByMessageId).toBe(first.blockByMessageId)
    expect(second.blocks[2].summary).toBe('continued')
    const prepended = projectPrototypeMessages([message('u0', 'user'), message('a0', 'assistant'), ...streamed], ordinary, second)
    expect(prepended.blocks.map((r) => r.messageIds[0])).toEqual(['u0', 'a0', 'u1', 'a1', 'u2', 'a2'])
    expect(prepended.blocks[3]).toBe(second.blocks[1])
    expect(prepended.blockByMessageId.get('a2')).toBe(5)

    // Preserves reply anchor when one live bubble becomes multiple stored samples
    const user = message('question', 'user')
    const live = projectPrototypeMessages([user, { ...message('live', 'assistant'), isComplete: false }], ordinary)
    const stored = [user, message('first-sample', 'assistant'), message('next-sample', 'assistant'), message('boundary', 'system'), message('after', 'assistant')]
    const settled = projectPrototypeMessages(stored, ordinary, live)
    expect(settled.blocks[1]!.id).toBe(live.blocks[1]!.id)
    expect(settled.blocks[3]!.id).not.toBe(live.blocks[1]!.id)
    expect([...settled.blockByMessageId]).toEqual([['question', 0], ['first-sample', 1], ['next-sample', 1], ['boundary', 2], ['after', 3]])
    expect(projectPrototypeMessages(stored.slice(1), ordinary).blocks[0]!.id).toBe('first-sample')

    // Cross-iteration replies and explicit boundaries
    const multi = [message('u', 'user'), message('a1', 'assistant'), message('a2', 'assistant'), message('a3', 'assistant')]
    const joined = projectPrototypeMessages(multi, ordinary)
    expect(joined.blocks.map((r) => r.messageIds)).toEqual([['u'], ['a1', 'a2', 'a3']])
    const split = projectPrototypeMessages(multi, (r) => r.id === 'a2', joined)
    expect(split.blocks.map((r) => r.messageIds)).toEqual([['u'], ['a1', 'a2'], ['a3']])
    expect(split.blockByMessageId.get('a3')).toBe(2)
  })

  it('keeps a single activity timeline across hidden voice requests and leaves the underlying text intact', () => {
    const meta = { hbsVoiceDelegatedTurnV1: { schemaVersion: 1, internal: true, callId: 'live' } }
    const tool = (id: string): ChatMessage => ({ ...message(id, 'assistant', '口播结论'), meta,
      toolCalls: [{ name: 'observe', id, arguments: {}, status: 'completed' }] })
    const rows = [
      { ...message('voice-user-1', 'user'), meta }, tool('one'),
      { ...message('voice-user-2', 'user'), meta }, tool('two'),
      { ...message('empty', 'assistant', '仅口播'), meta },
      { ...message('delivery', 'assistant', '完整交付'), meta: {
        hbsVoiceDelegatedTurnV1: { ...meta.hbsVoiceDelegatedTurnV1, deliverToChat: true } } },
      voiceMessage('live-user-1', 'user', 'live', 0), voiceMessage('live-assistant-1', 'assistant', 'live', 0),
    ]
    const result = projectPrototypeMessages(rows, ordinary, undefined, { voiceTranscriptMode: 'card' })
    expect(result.blocks.map(row => row.block.kind)).toEqual(['reply', 'voice-call'])
    const reply = result.blocks[0]!.block
    if (reply.kind !== 'reply') throw new Error('missing reply')
    expect(reply.members.map(item => [item.id, item.content])).toEqual([['one', ''], ['two', ''], ['delivery', '完整交付']])
    expect(buildReplyTimeline(reply.members).map(item => item.part.type)).toEqual(['activity-timeline', 'text'])
    expect(rows[1]!.content).toBe('口播结论')
    const previous = [voiceMessage('u-prev', 'user', 'previous', 0), voiceMessage('a-prev', 'assistant', 'previous', 0)]
    const error = { ...message('err', 'assistant'), meta: { ...meta, turnError: { code: 'failed', message: '操作未完成' } } }
    const later = projectPrototypeMessages([...previous, rows[0]!, error, ...rows.slice(1, 4)], ordinary, undefined, { voiceTranscriptMode: 'card' })
    expect(later.blocks.map(row => row.block.kind)).toEqual(['voice-call', 'reply'])
    const last = later.blocks.at(-1)!.block
    if (last.kind !== 'reply') throw new Error('missing activities')
    expect(buildReplyTimeline(last.members).map(item => item.part.type)).toEqual(['turn-error', 'activity-timeline'])
  })

  it('coalesces Live Voice turns into one card at call end, hides active calls mid-flight, and expands in bubbles mode', () => {
    const history: ChatMessage[] = [
      voiceMessage('vu0', 'user', 'call-alpha', 0, '嗨，能听见吗？'), voiceMessage('va0', 'assistant', 'call-alpha', 0, '听得很清楚！'),
      voiceMessage('vu1', 'user', 'call-alpha', 1, '现在几点了？'), voiceMessage('va1', 'assistant', 'call-alpha', 1, '现在是下午三点。'),
      message('du1', 'user', '帮我重构 auth.ts'), message('da1', 'assistant', '已完成 auth.ts 重构并通过单测。'),
      voiceMessage('vu2', 'user', 'call-alpha', 2, '太好了，谢谢！'), voiceMessage('va2', 'assistant', 'call-alpha', 2, '不客气！'),
      voiceMessage('vu3', 'user', 'call-alpha', 3, '（实时语音播报）', true), voiceMessage('va3', 'assistant', 'call-alpha', 3, '所有检查均已通过。', true),
    ]
    const whileActive = projectPrototypeMessages(history, ordinary, undefined, { voiceTranscriptMode: 'card', activeVoiceCallId: 'call-alpha' })
    expect(whileActive.blocks.map((b) => [b.block.kind, b.messageIds[0]])).toEqual([['user', 'du1'], ['reply', 'da1']])

    const cardMode = projectPrototypeMessages(history, ordinary, whileActive, { voiceTranscriptMode: 'card', activeVoiceCallId: null })
    expect(cardMode.blocks.map((b) => b.block.kind)).toEqual(['user', 'reply', 'voice-call'])
    const callCard = cardMode.blocks[2]!.block
    expect(callCard.kind).toBe('voice-call')
    if (callCard.kind === 'voice-call') {
      expect(callCard.callId).toBe('call-alpha')
      expect(callCard.turns).toHaveLength(4)
      expect(callCard.turns[3]?.userMessage).toBeUndefined()
      expect(callCard.turns[3]?.assistantMessages.map((m) => m.id)).toEqual(['va3'])
      expect(callCard.messages.map((m) => m.id)).toEqual(['vu0', 'va0', 'vu1', 'va1', 'vu2', 'va2', 'vu3', 'va3'])
    }
    expect(cardMode.blockByMessageId.get('va3')).toBe(2)

    const bubblesMode = projectPrototypeMessages(history, ordinary, cardMode, { voiceTranscriptMode: 'bubbles' })
    expect(bubblesMode.blocks.map((b) => b.block.kind)).toEqual(['user', 'reply', 'user', 'reply', 'user', 'reply', 'user', 'reply', 'reply'])
  })
})

describe('usePrototypeMessageViewport', () => {
  const rows = (from: number, count: number): ChatMessage[] => Array.from({ length: count }, (_, i) => ({ id: `m-${from + i}`, role: 'user', content: `Row ${from + i}`, timestamp: from + i }))
  type Controller = ReturnType<typeof usePrototypeMessageViewport>
  let controller: Controller, controls: { current: PrototypeMessageScrollControls | null }, scrolledUp = false
  let root: Root, container: HTMLDivElement
  const originalScrollTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop')
  const observers = new Set<{ targets: Set<Element>; callback: ResizeObserverCallback }>()
  const positions = new WeakMap<Element, number>()

  function Row({ id }: { id: string }) {
    const [expanded, setExpanded] = useMessagePresentationState('expanded', false)
    return <div data-message-id={id} style={{ height: expanded ? 300 : 100 }}><button aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>{id}</button><span>{expanded ? 'Expanded details' : 'Collapsed'}</span></div>
  }
  function Harness({ messages, session = 'main', visible = true, readOnly = false, heading = false, prepareForScroll = false, historyWindow }: { messages: ChatMessage[]; session?: string; visible?: boolean; readOnly?: boolean; heading?: boolean; prepareForScroll?: boolean; historyWindow?: Parameters<typeof usePrototypeMessageViewport>[0]['historyWindow'] }) {
    const projection = projectPrototypeMessages(messages, () => false)
    const { blocks } = projection
    const localControls = useRef<PrototypeMessageScrollControls | null>(null)
    controls = localControls
    const viewport = usePrototypeMessageViewport({ sessionId: session, projection, visible, readOnly, virtualizeReadOnly: readOnly, prepareForScroll, scrollControlsRef: localControls, onScrolledUpChange: (up) => { scrolledUp = up }, historyWindow })
    controller = viewport
    let previous = 0
    return <div data-hbs-msgscroll="1">{heading && <div data-task-heading style={{ height: 200 }}>Task heading</div>}<div ref={viewport.root}>{viewport.indexes.map((index) => {
      const row = blocks[index], gap = viewport.offsets[index] - viewport.offsets[previous]; previous = index + 1
      return <div key={row.id} data-window-entry="">{gap > 0 && <div data-spacer="" style={{ height: gap }} />}<div data-hbs-message-block={row.id} ref={(node) => viewport.mount(row.id, node)}><MessagePresentationScope values={viewport.presentation} name={row.id}>{row.block.kind === 'reply' ? row.block.members.map((m) => <MessagePresentationScope key={m.id} name={m.id}><Row id={m.id} /></MessagePresentationScope>) : <Row id={row.id} />}</MessagePresentationScope></div></div>
    })}<div data-spacer="" style={{ height: viewport.offsets[blocks.length] - viewport.offsets[previous] }} /></div></div>
  }

  const height = (node: Element): number => {
    if (node.matches('[data-hbs-msgscroll]')) return 320
    if (node instanceof HTMLElement && node.style.height) return parseFloat(node.style.height)
    return [...node.children].reduce((t, c) => t + height(c), 0)
  }
  const offset = (node: Element): number => {
    if (node.matches('[data-hbs-msgscroll]')) return 0
    let result = 0
    for (let s = node.previousElementSibling; s; s = s.previousElementSibling) result += height(s)
    if (node.parentElement && !node.parentElement.matches('[data-hbs-msgscroll]')) result += offset(node.parentElement)
    return result
  }
  const measure = async () => { await act(async () => { for (const obs of observers) obs.callback([...obs.targets].map((target) => ({ target, borderBoxSize: [{ blockSize: height(target), inlineSize: 720 }] })) as unknown as ResizeObserverEntry[], {} as ResizeObserver) }) }
  const draw = async (messages: ChatMessage[], session = 'main', visible = true) => { await act(async () => root.render(<Harness messages={messages} session={session} visible={visible} />)); await measure(); await measure() }
  const reveal = async (id: string) => { let pending!: Promise<HTMLElement | null>; await act(async () => { pending = controller.reveal(id) }); await act(async () => { expect(await pending).not.toBeNull() }) }
  const scrollTo = async (top: number) => { const scroll = container.querySelector<HTMLElement>('[data-hbs-msgscroll]')!; await act(async () => { scroll.scrollTop = top; scroll.dispatchEvent(new Event('scroll')) }); await act(async () => new Promise((r) => setTimeout(r, 1))); await measure(); await measure(); await measure(); return scroll }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    scrolledUp = false
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0))
    vi.stubGlobal('cancelAnimationFrame', clearTimeout)
    vi.stubGlobal('ResizeObserver', class {
      targets = new Set<Element>()
      constructor(readonly callback: ResizeObserverCallback) { observers.add(this) }
      observe(t: Element) { this.targets.add(t) }
      unobserve(t: Element) { this.targets.delete(t) }
      disconnect() { observers.delete(this); this.targets.clear() }
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.matches('[data-hbs-msgscroll]') ? 320 : height(this) })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.matches('[data-hbs-msgscroll]') ? [...this.children].reduce((s, c) => s + height(c), 0) : height(this) })
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get() { return Math.min(positions.get(this) ?? 0, Math.max(0, this.scrollHeight - this.clientHeight)) }, set(v: number) { positions.set(this, Math.max(0, v)) } })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = this.closest<HTMLElement>('[data-hbs-msgscroll]'), top = this === scroll ? 0 : offset(this) - (scroll?.scrollTop ?? 0), size = height(this)
      return { top, bottom: top + size, left: 0, right: 720, width: 720, height: size, x: 0, y: top, toJSON: () => ({}) }
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove(); observers.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals()
    if (originalScrollTop) Object.defineProperty(HTMLElement.prototype, 'scrollTop', originalScrollTop)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTop')
  })

  it('preserves live reply screen offset on stored ID replacement and prepares idle batches with bounded jumps', async () => {
    const q = rows(10, 1)[0]!, live: ChatMessage = { id: 'live-reply', role: 'assistant', content: 'Reading', timestamp: 11, isComplete: false }
    await draw([q, live])
    const liveMember = container.querySelector<HTMLElement>('[data-message-id="live-reply"]')!
    liveMember.style.height = '1600px'; await measure(); await measure()
    const scroll = await scrollTo(400), block = liveMember.closest('[data-hbs-message-block]')!, before = block.getBoundingClientRect().top
    expect(scrolledUp).toBe(true)
    const stored = Array.from({ length: 16 }, (_, i) => ({ ...live, id: `stored-${i}`, isComplete: true }))
    await draw([...rows(0, 2), q, ...stored])
    expect(container.querySelector('[data-message-id="stored-0"]')!.closest('[data-hbs-message-block]')).toBe(block)
    expect(block.getBoundingClientRect().top).toBeCloseTo(before); expect(scroll.scrollTop).toBeCloseTo(600); expect(scrolledUp).toBe(true)

    // Idle pre-mounting stays bounded and cancels on session switch
    const idle = new Map<number, () => void>(); let handle = 0
    vi.stubGlobal('requestIdleCallback', (cb: () => void) => { idle.set(++handle, cb); return handle })
    vi.stubGlobal('cancelIdleCallback', (id: number) => idle.delete(id))
    const many = rows(0, 1000)
    await act(async () => root.render(<Harness messages={many} session="idle-test" prepareForScroll />)); await measure()
    const count = () => container.querySelectorAll('[data-message-id]').length
    const initial = count(); expect(initial).toBeLessThan(30)
    for (let i = 0; idle.size && i < 24; i++) {
      const [id, cb] = [...idle.entries()][0]; idle.delete(id)
      const prev = count(); await act(async () => cb()); await measure()
      expect(count() - prev).toBeLessThanOrEqual(8)
    }
    expect(idle.size).toBe(0); expect(count()).toBeGreaterThan(initial); expect(count()).toBeLessThanOrEqual(initial + 8)
    await reveal('m-300'); expect(container.querySelector('[data-message-id="m-300"]')).not.toBeNull(); expect(container.querySelector('[data-message-id="m-975"]')).toBeNull()
    await draw(many, 'different', false); expect(idle.size).toBe(0)
  })

  it('pauses reading decoration across wheel notches and preserves native scroll motion on suffix updates', async () => {
    const messages = rows(0, 80)
    await draw(messages)
    const scroll = container.querySelector<HTMLElement>('[data-hbs-msgscroll]')!
    const moving = () => scroll.hasAttribute('data-hbs-reading-scroll')
    const move = () => { scroll.scrollTop -= 80; scroll.dispatchEvent(new Event('scroll')) }
    vi.useFakeTimers()
    try {
      scroll.dispatchEvent(new Event('scroll')); expect(moving()).toBe(false)
      await act(async () => { move(); await vi.advanceTimersByTimeAsync(100); move() })
      await act(async () => { await vi.advanceTimersByTimeAsync(100) }); expect(moving()).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(100) }); expect(moving()).toBe(false)
      await act(async () => move()); expect(moving()).toBe(true)
      await draw(messages, 'main', false); expect(moving()).toBe(false)
    } finally { vi.useRealTimers() }

    await draw(messages, 'suffix')
    const suffixScroll = container.querySelector<HTMLElement>('[data-hbs-msgscroll]')!
    await act(async () => { suffixScroll.scrollTop -= 240; suffixScroll.dispatchEvent(new Event('scroll')); await new Promise((r) => setTimeout(r, 3)) })
    expect(scrolledUp).toBe(true)
    suffixScroll.scrollTop -= 20; const liveTop = suffixScroll.scrollTop
    await draw([...messages, ...rows(80, 1)], 'suffix')
    expect(suffixScroll.scrollTop).toBeCloseTo(liveTop)
  })

  it('uses last physical wheel direction, honors explicit scrollToLatest over queued scroll, and keeps anchor on prepend/tail-clamp', async () => {
    await draw(rows(0, 200)); await act(async () => new Promise((r) => setTimeout(r, 5)))
    const scroll = container.querySelector<HTMLElement>('[data-hbs-msgscroll]')!
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb))
    const geometry = vi.mocked(HTMLElement.prototype.getBoundingClientRect); geometry.mockClear()
    const tail = scroll.scrollTop
    await act(async () => {
      for (const top of [tail - 30, tail - 55, tail - 78, tail - 20]) { scroll.scrollTop = top; scroll.dispatchEvent(new Event('scroll')) }
      expect(geometry).not.toHaveBeenCalled(); expect(frames).toHaveLength(1)
      frames.shift()!(0); expect(geometry).toHaveBeenCalledTimes(2)
    })
    expect(scrolledUp).toBe(false)
    await act(async () => {
      for (const top of [tail - 10, tail - 60, tail - 30, tail - 40]) { scroll.scrollTop = top; scroll.dispatchEvent(new Event('scroll')) }
      frames.shift()!(1)
    })
    expect(scrolledUp).toBe(false)
    await draw([...rows(0, 200), ...rows(200, 1)]); expect(scroll.scrollTop).toBeCloseTo(tail - 40)
    await draw([...rows(0, 200), ...rows(200, 2)]); expect(scrolledUp).toBe(true)

    // Explicit return to tail cancels queued user scroll
    await act(async () => {
      scroll.scrollTop = 500; scroll.dispatchEvent(new Event('scroll'))
      controls.current!.scrollToLatest()
      for (const cb of frames.splice(0)) cb(2)
    })
    expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeLessThan(1); expect(scrolledUp).toBe(false)

    // Upward scroll stays distinct from same-frame tail clamp
    const button = container.querySelector<HTMLButtonElement>('[data-message-id="m-201"] button')!
    await act(async () => button.click()); await measure(); await measure()
    const expanded = scroll.scrollHeight - scroll.clientHeight
    expect(scroll.scrollTop).toBe(expanded)
    await act(async () => { scroll.scrollTop = expanded - 200; scroll.dispatchEvent(new Event('scroll')); button.click() })
    await act(async () => { for (const cb of frames.splice(0)) cb(3) })
    expect(scrolledUp).toBe(false)
    await draw([...rows(0, 200), ...rows(200, 4)])
    expect(scroll.scrollTop).toBe(expanded - 200); expect(scrolledUp).toBe(true)
  })

  it('keeps reading anchor when older page commits during a queued scroll frame and preserves edge-load requests', async () => {
    const later = rows(100, 100)
    await draw(later)
    const scroll = await scrollTo(2500); await act(async () => new Promise((r) => setTimeout(r, 5)))
    const selector = '[data-message-id="m-122"]', anchor = container.querySelector<HTMLElement>(selector)!
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb))
    let expected = 0
    await act(async () => {
      scroll.scrollTop += 24; scroll.dispatchEvent(new Event('scroll'))
      expected = anchor.getBoundingClientRect().top
      root.render(<Harness messages={[...rows(36, 64), ...later]} />)
    })
    for (let i = 0; i < 3; i++) { await act(async () => { for (const cb of frames.splice(0)) cb(i) }); await measure() }
    expect(container.querySelector<HTMLElement>(selector)?.getBoundingClientRect().top).toBeCloseTo(expected)

    // Queued user edge scroll survives programmatic layout scroll; short tail clamp does not trigger loadEdge
    const loadEdge = vi.fn(async () => true)
    const historyWindow = { detached: false, hasOlder: true, hasNewer: false, rememberAnchor: vi.fn(), loadEdge, returnToLatest: vi.fn() }
    const msgs = rows(0, 20)
    await act(async () => root.render(<Harness messages={msgs} session="edge" historyWindow={historyWindow} />)); await measure(); await measure()
    await act(async () => {
      scroll.scrollTop = 80; scroll.dispatchEvent(new Event('scroll'))
      root.render(<Harness messages={[...msgs, ...rows(20, 1)]} session="edge" historyWindow={historyWindow} />)
      scroll.dispatchEvent(new Event('scroll'))
    })
    await act(async () => { for (const cb of frames.splice(0)) cb(4) })
    expect(loadEdge).toHaveBeenCalledOnce(); expect(loadEdge).toHaveBeenCalledWith('older', expect.any(String), expect.any(Function))

    loadEdge.mockClear()
    await act(async () => root.render(<Harness messages={rows(0, 3)} session="short" historyWindow={historyWindow} />)); await measure(); await measure()
    const tailBtn = container.querySelector<HTMLButtonElement>('[data-message-id="m-2"] button')!
    await act(async () => tailBtn.click()); await measure(); await measure()
    await act(async () => { for (const cb of frames.splice(0)) cb(5) }); expect(scroll.scrollTop).toBe(180)
    await act(async () => { tailBtn.click(); scroll.dispatchEvent(new Event('scroll')) })
    await act(async () => { for (const cb of frames.splice(0)) cb(6) })
    expect(scroll.scrollTop).toBe(0); expect(scrolledUp).toBe(false); expect(loadEdge).not.toHaveBeenCalled()
  })

  it('handles small upward scrolls, tail collapse following, synchronous upward compensation, and smooth return interruption', async () => {
    const messages = rows(0, 200)
    await draw(messages)
    const scroll = container.querySelector<HTMLElement>('[data-hbs-msgscroll]')!
    const tailRow = container.querySelector<HTMLElement>('[data-message-id="m-199"]')!, tailOffset = tailRow.getBoundingClientRect().top
    for (let i = 1; i <= 4; i++) {
      await act(async () => scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -24, bubbles: true })))
      await scrollTo(scroll.scrollTop - 24)
      expect(scrolledUp).toBe(i >= 3)
      expect(tailRow.getBoundingClientRect().top).toBeCloseTo(tailOffset + i * 24)
      if (i === 1) {
        await draw([...messages, ...rows(200, 1)]); await act(async () => scroll.dispatchEvent(new Event('scroll'))); await measure()
        expect(tailRow.getBoundingClientRect().top).toBeCloseTo(tailOffset + 24); expect(scrolledUp).toBe(false)
      }
    }
    await scrollTo(scroll.scrollHeight); expect(scrolledUp).toBe(false)
    await draw([...messages, ...rows(200, 3)]); expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeLessThan(1)

    // Collapsing content at tail keeps following
    const btn = container.querySelector<HTMLButtonElement>('[data-message-id="m-202"] button')!
    await act(async () => btn.click()); await measure(); await measure()
    await act(async () => { scroll.dispatchEvent(new Event('scroll')); btn.click(); scroll.dispatchEvent(new Event('scroll')) })
    expect(scrolledUp).toBe(false); await measure(); await measure()
    await draw([...messages, ...rows(200, 4)]); expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeLessThan(1)

    // Synchronous pre-paint upward compensation before ResizeObserver
    const targetAnchor = container.querySelector<HTMLElement>('[data-message-id="m-200"]')!, beforeTop = targetAnchor.getBoundingClientRect().top
    await act(async () => { scroll.scrollTop -= 180; scroll.dispatchEvent(new Event('scroll')) })
    await act(async () => new Promise((r) => setTimeout(r, 2)))
    expect(targetAnchor.getBoundingClientRect().top).toBeCloseTo(beforeTop + 180, 0)

    // Smooth return interrupted by keyboard/pointer (ignoring composing composer keys)
    for (const intent of ['keyboard', 'pointer'] as const) {
      await scrollTo(scroll.scrollHeight - scroll.clientHeight - 1400)
      const originId = container.querySelector<HTMLElement>('[data-message-id]')?.dataset.messageId
      const nativeScroll = vi.fn((opts: ScrollToOptions) => { if (opts.behavior !== 'smooth') scroll.scrollTop = opts.top ?? scroll.scrollTop })
      Object.defineProperty(scroll, 'scrollTo', { configurable: true, value: nativeScroll })
      await act(async () => controls.current!.scrollToLatest())
      expect(nativeScroll).toHaveBeenLastCalledWith({ top: scroll.scrollHeight, behavior: 'smooth' })
      expect(container.querySelector(`[data-message-id="${originId}"]`)).not.toBeNull()
      expect(container.querySelector('[data-message-id="m-203"]')).not.toBeNull()
      const input = document.createElement('textarea'); scroll.append(input)
      await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', isComposing: true, bubbles: true })))
      expect(nativeScroll).toHaveBeenCalledOnce()
      const top = scroll.scrollTop
      await act(async () => {
        if (intent === 'keyboard') scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }))
        else scroll.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
        scroll.dispatchEvent(new Event('scrollend'))
      })
      expect(nativeScroll).toHaveBeenLastCalledWith({ top, behavior: 'auto' })
      expect(scroll.scrollTop).toBe(top); input.remove()
    }
  })

  it('pre-mounts tail on long-distance glide, restores detached tail presentation, and preserves evicted expansion & merged-reply reveal', async () => {
    await draw(rows(0, 200))
    const scroll = await scrollTo(2500)
    expect(container.querySelector('[data-message-id="m-199"]')).toBeNull()
    const nativeScroll = vi.fn((opts: ScrollToOptions) => { if (opts.behavior !== 'smooth') scroll.scrollTop = opts.top ?? scroll.scrollTop })
    Object.defineProperty(scroll, 'scrollTo', { configurable: true, value: nativeScroll })
    vi.useFakeTimers()
    try {
      await act(async () => controls.current!.scrollToLatest())
      expect(container.querySelector('[data-message-id="m-199"]')).not.toBeNull()
      expect(container.querySelector('[data-message-id="m-80"]')).toBeNull()
      const gap = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop
      expect(gap).toBeGreaterThanOrEqual(72); expect(gap).toBeLessThanOrEqual(220)
      await act(async () => { await vi.advanceTimersByTimeAsync(200) })
      expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeLessThan(1); expect(scrolledUp).toBe(false)
    } finally { vi.useRealTimers() }

    // Detached history paging preserves live tail presentation state
    const tail = rows(900, 64), olderPage = rows(100, 192)
    let currentMessages = tail
    const historyWindow = {
      detached: false, hasOlder: true, hasNewer: false, rememberAnchor: vi.fn(), loadEdge: vi.fn(async () => true),
      returnToLatest: vi.fn(() => { historyWindow.detached = false; historyWindow.hasNewer = false; currentMessages = tail; root.render(<Harness messages={currentMessages} session="detach" historyWindow={historyWindow} />) }),
    }
    await act(async () => root.render(<Harness messages={currentMessages} session="detach" historyWindow={historyWindow} />)); await measure(); await measure()
    const tailBtn = container.querySelector<HTMLButtonElement>('[data-message-id="m-963"] button')!
    await act(async () => tailBtn.click()); await measure(); expect(tailBtn.getAttribute('aria-expanded')).toBe('true')
    historyWindow.detached = true; historyWindow.hasNewer = true; currentMessages = olderPage
    await act(async () => root.render(<Harness messages={currentMessages} session="detach" historyWindow={historyWindow} />)); await measure()
    expect(container.querySelector('[data-message-id="m-963"]')).toBeNull()
    await act(async () => controls.current!.scrollToLatest())
    expect(historyWindow.returnToLatest).toHaveBeenCalledOnce()
    expect(container.querySelector<HTMLButtonElement>('[data-message-id="m-963"] button')?.getAttribute('aria-expanded')).toBe('true')

    // Merged-reply reveal stays anchored when earlier member grows + evicted expansion restores
    const reply: ChatMessage[] = Array.from({ length: 6 }, (_, i) => ({ id: `a-${i}`, role: 'assistant', content: `Reply ${i}`, timestamp: i, isComplete: true }))
    await draw([...rows(0, 100), ...reply, ...rows(100, 100)], 'merged')
    await reveal('a-4'); await measure(); await measure()
    const target = container.querySelector<HTMLElement>('[data-message-id="a-4"]')!
    expect(target.getBoundingClientRect().top).toBeCloseTo(20)
    await act(async () => container.querySelector<HTMLButtonElement>('[data-message-id="a-0"] button')!.click()); await measure(); await measure()
    expect(target.getBoundingClientRect().top).toBeCloseTo(20)

    await draw(rows(0, 1000), 'evict')
    expect(container.querySelectorAll('[data-message-id]').length).toBeLessThan(30)
    await reveal('m-300'); await measure()
    await act(async () => container.querySelector<HTMLButtonElement>('[data-message-id="m-300"] button')!.click()); await measure()
    await act(async () => controls.current!.scrollToLatest()); await measure()
    expect(container.querySelector('[data-message-id="m-300"]')).toBeNull()
    await reveal('m-300'); await measure()
    expect(container.querySelector('[data-message-id="m-300"] button')?.getAttribute('aria-expanded')).toBe('true')
  })

  it('windows read-only transcripts, preserves selection/resize anchors across hidden views, and applies jump-button hysteresis & session reset', async () => {
    const drawReader = async (msgs: ChatMessage[]) => { await act(async () => root.render(<Harness messages={msgs} session="readonly" readOnly heading />)); await measure(); await measure() }
    const readerMsgs = rows(100, 1000)
    await drawReader(readerMsgs)
    const scroll = container.querySelector<HTMLElement>('[data-hbs-msgscroll]')!
    expect(container.querySelectorAll('[data-message-id]').length).toBeLessThan(30); expect(scroll.scrollTop).toBe(0)
    await drawReader([...readerMsgs, ...rows(1100, 1)]); expect(scroll.scrollTop).toBe(0)
    await reveal('m-500'); await measure(); await measure()
    const anchor = container.querySelector<HTMLElement>('[data-message-id="m-500"]')!, before = anchor.getBoundingClientRect().top
    const selection = window.getSelection()!, range = document.createRange()
    range.selectNodeContents(anchor.querySelector('span')!); selection.removeAllRanges(); selection.addRange(range)
    await act(async () => document.dispatchEvent(new Event('selectionchange')))
    const selectedText = selection.toString()
    await drawReader([...rows(0, 100), ...readerMsgs])
    expect(anchor.isConnected).toBe(true); expect(anchor.getBoundingClientRect().top).toBeCloseTo(before); expect(selection.toString()).toBe(selectedText)
    await act(async () => anchor.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })))
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true })))
    expect(selection.toString()).toContain('m-0'); expect(selection.toString()).toContain('m-1099')
    await act(async () => { selection.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')) }); await measure()

    // Live hidden preservation + session switch reset
    const liveMsgs = rows(100, 100)
    await draw(liveMsgs, 'preserve')
    await scrollTo(2500)
    const liveAnchor = container.querySelector<HTMLElement>('[data-message-id="m-122"]')!, liveBefore = liveAnchor.getBoundingClientRect().top
    await act(async () => container.querySelector<HTMLButtonElement>('[data-message-id="m-118"] button')!.click()); await measure()
    expect(liveAnchor.getBoundingClientRect().top).toBeCloseTo(liveBefore)
    const top = scroll.scrollTop, [observer] = observers
    await draw(liveMsgs, 'preserve', false); expect(observers.has(observer)).toBe(true)
    await draw(liveMsgs, 'preserve', true); expect(scroll.scrollTop).toBeCloseTo(top)
    // Switching to an unvisited session starts at latest, while returning to a visited session restores its scroll & disclosures
    await draw(rows(0, 100), 'other'); expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeLessThan(1)
    await draw(liveMsgs, 'preserve')
    expect(scroll.scrollTop).toBeCloseTo(top)
    expect(container.querySelector<HTMLButtonElement>('[data-message-id="m-118"] button')?.getAttribute('aria-expanded')).toBe('true')

    // Jump-to-bottom hysteresis, short conversation self-heal, streaming below scrolled reader, and long->short reset
    await draw(rows(0, 4), 'short-no-btn'); await scrollTo(0); expect(scrolledUp).toBe(false)
    let viewportHeight = 600
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, get: () => viewportHeight })
    await draw(rows(0, 40), 'tall'); await measure()
    const maxTop = () => scroll.scrollHeight - scroll.clientHeight
    await scrollTo(maxTop() - 240); expect(scrolledUp).toBe(false)
    await scrollTo(maxTop() - 300); expect(scrolledUp).toBe(true)
    await scrollTo(maxTop() - 120); expect(scrolledUp).toBe(true)
    await scrollTo(maxTop() - 40); expect(scrolledUp).toBe(false)

    viewportHeight = 320
    const short3 = rows(0, 3)
    await draw(short3, 'short-collapse')
    const tailBtn = container.querySelector<HTMLButtonElement>('[data-message-id="m-2"] button')!
    await act(async () => tailBtn.click()); await measure(); await measure()
    await scrollTo(0); expect(scrolledUp).toBe(true)
    await act(async () => tailBtn.click()); await measure()
    expect(scrolledUp).toBe(false)
    await draw([...short3, ...rows(3, 5)], 'short-collapse'); expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeLessThan(1)

    await draw(rows(0, 5), 'short-grow'); await scrollTo(0); expect(scrolledUp).toBe(true)
    viewportHeight = 600; await measure(); expect(scrolledUp).toBe(false)

    viewportHeight = 320
    const streamMsgs = rows(0, 40)
    await draw(streamMsgs, 'stream-below')
    await scrollTo(maxTop() - 80); expect(scrolledUp).toBe(false)
    const anchoredTop = scroll.scrollTop
    await draw([...streamMsgs, ...rows(40, 2)], 'stream-below')
    expect(scroll.scrollTop).toBeCloseTo(anchoredTop); expect(scrolledUp).toBe(true)

    await draw(rows(0, 2), 'short-after-long')
    await act(async () => { scroll.scrollTop = 0; scroll.dispatchEvent(new Event('scroll')) })
    await act(async () => new Promise((r) => setTimeout(r, 2)))
    expect(scrolledUp).toBe(false)
    await draw(rows(0, 8), 'short-after-long'); expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeLessThan(1)
  })
})

describe('PrototypeMessageNavigation rail (capsules & full-session fisheye)', () => {
  const messages = (count: number, start = 0): ChatMessage[] => Array.from({ length: count }, (_, i) => ({ id: `turn-${start + i}`, role: 'user', content: `Turn ${start + i}`, timestamp: start + i }))
  const bounds = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

  function Fixture({ source, sessionId = 'main', visible = true, active = 0 }: { source: ChatMessage[]; sessionId?: string; visible?: boolean; active?: number }) {
    const anchor = useRef<HTMLSpanElement>(null)
    const blocks = useMemo(() => projectPrototypeMessages(source, () => false).blocks, [source])
    const viewport = {
      top: active * 200, version: 0,
      messageOffset: (id: string) => { const idx = source.findIndex((m) => m.id === id); return idx >= 0 ? idx * 200 : undefined },
      reveal: async (id: string) => anchor.current?.parentElement?.querySelector<HTMLElement>(`[data-message-id="${id}"]`) ?? null,
    } as ReturnType<typeof usePrototypeMessageViewport>
    const nav = usePrototypeMessageNavigation({ anchor, sessionId, visible, readOnly: false, compact: false, blocks, viewport })
    return <div data-hbs-msgscroll="test"><div><span ref={anchor} />{source.map((m, i) => <div key={m.id} data-hbs-message-block={m.id} data-message-id={m.id} data-index={i}>{m.content}</div>)}</div>{nav.rail}</div>
  }

  let root: Root, container: HTMLDivElement
  const originalLoad = useWorkbenchStore.getState().loadOlderMessagesForSession
  const positions = new WeakMap<HTMLElement, number>()

  beforeEach(() => {
    window.localStorage.clear(); resetSessionNavigationOutlineCacheForTests(); ui.notify.mockReset()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? 600 : Number.parseFloat(this.style.height) || 0 })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? 900 : Number.parseFloat(this.style.width) || 0 })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? 60000 : (this.firstElementChild as HTMLElement | null)?.clientHeight ?? 0 })
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return positions.get(this) ?? 0 })
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, top) { positions.set(this, Math.max(0, Math.min(top, Math.max(0, this.scrollHeight - this.clientHeight)))) })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const nav = this.closest<HTMLElement>('[data-screen-label="消息节点"]')
      if (nav) return bounds(Number.parseFloat(nav.style.left) || 0, Number.parseFloat(nav.style.top) || 0, this.clientWidth, this.clientHeight)
      if (this.hasAttribute('data-hbs-msgscroll')) return bounds(100, 40, 900, 600)
      const top = 40 + Number(this.dataset.index ?? 0) * 200 - (this.closest<HTMLElement>('[data-hbs-msgscroll]')?.scrollTop ?? 0)
      return bounds(220, top, 660, 150)
    })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', loadOlderMessagesForSession: originalLoad })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove(); resetSessionNavigationOutlineCacheForTests()
    useWorkbenchStore.setState({ loadOlderMessagesForSession: originalLoad }); vi.restoreAllMocks(); vi.unstubAllGlobals()
  })

  const box = () => document.querySelector<HTMLElement>('[data-hbs-nav-scroll]')!
  const scroll = () => container.querySelector<HTMLElement>('[data-hbs-msgscroll]')!
  const draw = async (source: ChatMessage[], active = 0, sessionId = 'main', visible = true) => { await act(async () => root.render(<Fixture {...{ source, active, sessionId, visible }} />)) }
  const wheel = async (deltaY: number, deltaMode = 0) => { const e = new WheelEvent('wheel', { deltaY, deltaMode, bubbles: true, cancelable: true }); await act(async () => box().dispatchEvent(e)); return e }
  const key = async (node: Element, k: string) => { await act(async () => node.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))); await act(async () => new Promise((r) => setTimeout(r, 5))) }

  it('caches rail geometry during scroll, compresses long sessions into capsules, and opens turn/capsule jump cards', async () => {
    const history = messages(40)
    await draw(history); await act(async () => new Promise((r) => setTimeout(r, 5)))
    const rectSpy = vi.mocked(HTMLElement.prototype.getBoundingClientRect); rectSpy.mockClear()
    await draw([...history.slice(0, -1), { ...history.at(-1)!, content: 'updated excerpt' }])
    await act(async () => { scroll().dispatchEvent(new Event('scroll')) })
    expect(rectSpy.mock.contexts).not.toContain(scroll())
    await act(async () => { scroll().dispatchEvent(new Event('scrollend')); await new Promise((r) => setTimeout(r, 5)) })
    expect(rectSpy.mock.contexts).toContain(scroll())

    const t0 = Date.UTC(2026, 10, 17, 12, 5, 0)
    const longConv: ChatMessage[] = []
    for (let i = 0; i < 40; i += 1) {
      const start = t0 + (i >= 20 ? 45 * 60_000 : 0) + i * 120_000
      longConv.push({ id: `u-${i}`, role: 'user', content: `提问内容 #${i + 1}`, timestamp: start }, { id: `a-${i}`, role: 'assistant', content: `助手详细解答 #${i + 1}`, timestamp: start + 15_000, isComplete: true })
    }
    await draw(longConv, 78)
    expect(document.querySelector<HTMLElement>('[data-screen-label="消息节点"]')?.dataset.hbsNavStyle).toBe('capsules')
    const capsules = box().querySelectorAll<HTMLButtonElement>('[data-hbs-nav-kind="capsule"]')
    const dots = box().querySelectorAll<HTMLButtonElement>('[data-hbs-nav-kind="dot"]')
    expect(capsules.length).toBeGreaterThanOrEqual(2); expect(dots.length).toBeGreaterThanOrEqual(4)

    await act(async () => { [...dots].at(-1)!.focus() })
    expect(box().style.background).toBe('none')
    const turnCard = document.querySelector<HTMLElement>('[data-hbs-nav-card="turn"]')!
    expect(turnCard.textContent).toContain('40 / 40'); expect(turnCard.textContent).toContain('提问内容 #40'); expect(turnCard.textContent).toContain('助手详细解答 #40')
    await act(async () => { turnCard.querySelector<HTMLButtonElement>('[data-hbs-nav-jump-reply="a-39"]')!.click(); await new Promise((r) => setTimeout(r, 10)) })
    expect(container.querySelector('[data-message-id="a-39"]')?.getAttribute('data-hbs-flash')).toBe('1')

    await act(async () => { capsules[0]!.click() })
    const capsuleCard = document.querySelector<HTMLElement>('[data-hbs-nav-card="capsule"]')!
    const targetRow = capsuleCard.querySelector<HTMLButtonElement>('[data-hbs-capsule-turn="u-3"]')!
    expect(targetRow.textContent).toContain('提问内容 #4')
    await act(async () => { targetRow.click(); await new Promise((r) => setTimeout(r, 10)) })
    expect(container.querySelector('[data-message-id="u-3"]')?.getAttribute('data-hbs-flash')).toBe('1')
  })

  it('uses full-session outline without duplicate ticks and batches missing history pages on early jump', async () => {
    updateChatNavigationRailPreferences({ style: 'fisheye' })
    seedSessionNavigationOutlineForTests({
      sessionId: 'main', historyRevision: 3,
      turns: Array.from({ length: 50 }, (_, i) => ({ id: `turn-${i}`, timestamp: 1_760_000_000_000 + i * 60_000, endTimestamp: 1_760_000_000_000 + i * 60_000 + 5_000, promptExcerpt: `Turn ${i}`, replyExcerpt: `Reply ${i}` })),
    })
    useWorkbenchStore.setState({ messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'turn-40', historyRevision: 3 } } })
    await draw(messages(10, 40), 9); expect(box().querySelectorAll('button[data-hbs-nav-kind="tick"]')).toHaveLength(50)
    await draw(messages(30, 20), 29); expect(box().querySelectorAll('button[data-hbs-nav-kind="tick"]')).toHaveLength(50)

    const loadMessagePage = vi.fn(async ({ beforeMessageId }: { beforeMessageId?: string | null }) => beforeMessageId === 'turn-40'
      ? { messages: messages(20, 20).map((m) => ({ ...m, isComplete: true })), hasMore: true, historyRevision: 5, firstHistorySequence: 21, lastHistorySequence: 40 }
      : { messages: messages(20, 0).map((m) => ({ ...m, isComplete: true })), hasMore: false, historyRevision: 5, firstHistorySequence: 1, lastHistorySequence: 20 })
    vi.stubGlobal('workbench', { loadMessagePage })
    const initialTail = messages(10, 40)
    await act(async () => {
      useWorkbenchStore.setState({ currentSessionId: 'main', messages: initialTail, messagesBySession: { main: initialTail }, messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'turn-40', historyRevision: 5 } } })
      expect(await useWorkbenchStore.getState().loadMessagesThroughTargetForSession('main', 'turn-3')).toBe('loaded')
    })
    expect(loadMessagePage).toHaveBeenCalledTimes(2); expect(useWorkbenchStore.getState().messages).toHaveLength(50); expect(useWorkbenchStore.getState().messages[0]?.id).toBe('turn-0')
  })

  it('renders fisheye hover stretch, windowed wheel scrolling, redraw anchor preservation, and keyboard traversal', async () => {
    updateChatNavigationRailPreferences({ style: 'fisheye' })
    await draw([
      { id: 'u-0', role: 'user', content: 'First', timestamp: 1 }, { id: 'a-0', role: 'assistant', content: '# Detailed reply\nBody', timestamp: 2, isComplete: true },
      { id: 'u-1', role: 'user', content: 'Second', timestamp: 3 }, { id: 'a-1', role: 'assistant', content: 'Answer 2', timestamp: 4, isComplete: true },
      { id: 'u-2', role: 'user', content: 'Third', timestamp: 5 }, { id: 'a-2', role: 'assistant', content: 'Answer 3', timestamp: 6, isComplete: true },
    ], 0)
    const ticks = [...box().querySelectorAll<HTMLButtonElement>('[data-hbs-nav-kind="tick"]')]
    expect(ticks.map((t) => Number.parseFloat((t.firstElementChild as HTMLElement).style.width))).toEqual([9, 9, 9])
    const navTop = Number.parseFloat(document.querySelector<HTMLElement>('[data-screen-label="消息节点"]')!.style.top)
    await act(async () => { box().dispatchEvent(new MouseEvent('mousemove', { clientY: navTop + 12.5, bubbles: true })); await new Promise((r) => setTimeout(r, 5)) })
    expect(Number.parseFloat((ticks[0]!.firstElementChild as HTMLElement).style.width)).toBe(20)
    expect(document.querySelector('[data-hbs-nav-card="turn"]')?.textContent).toContain('Detailed reply')

    await act(async () => root.render(null))
    await draw(messages(220), 219)
    expect(box().querySelectorAll('button').length).toBeLessThan(220)
    expect(box().dataset.moreAbove).toBe('true'); expect(box().dataset.moreBelow).toBeUndefined()
    const before = scroll().scrollTop
    expect((await wheel(-120)).defaultPrevented).toBe(true)
    expect(box().dataset.moreBelow).toBe('true')
    await wheel(-100000); expect(box().scrollTop).toBe(0); expect(box().querySelector('[data-hbs-turn-nav="turn-0"]')).not.toBeNull()
    await wheel(100000); expect(box().querySelector('[data-hbs-turn-nav="turn-219"]')).not.toBeNull(); expect(scroll().scrollTop).toBe(before)

    await act(async () => root.render(null))
    const source = messages(160, 100)
    await draw(source, 159); await wheel(-200)
    const railBefore = box().scrollTop, anchorTop = Number.parseFloat(box().querySelector<HTMLElement>('[data-hbs-turn-nav="turn-200"]')!.style.top) - railBefore
    await draw([...source], 159); expect(box().scrollTop).toBe(railBefore)
    await draw([...messages(20, 80), ...source], 179)
    expect(Number.parseFloat(box().querySelector<HTMLElement>('[data-hbs-turn-nav="turn-200"]')!.style.top) - box().scrollTop).toBeCloseTo(anchorTop)

    await act(async () => root.render(null))
    await draw(messages(180), 0)
    const kbBefore = scroll().scrollTop
    await key(box().querySelector('button')!, 'End'); expect(document.activeElement?.getAttribute('data-hbs-turn-nav')).toBe('turn-179')
    await key(document.activeElement!, 'Home'); expect(document.activeElement?.getAttribute('data-hbs-turn-nav')).toBe('turn-0')
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
    expect(document.activeElement?.getAttribute('data-hbs-turn-nav')).toBe('turn-1'); expect(scroll().scrollTop).toBe(kbBefore)
    await act(async () => (document.activeElement as HTMLElement).click()); expect(scroll().scrollTop).toBe(180)
  })

  it('deduplicates upward history paging, retries after failure, and ignores stale session errors', async () => {
    updateChatNavigationRailPreferences({ style: 'fisheye' })
    let finish!: (value: 'loaded') => void
    const load = vi.fn(() => new Promise<'loaded'>((r) => { finish = r }))
    useWorkbenchStore.setState({ messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'turn-100' } }, loadOlderMessagesForSession: load })
    await draw(messages(4, 100))
    expect(box().dataset.moreAbove).toBe('true'); expect(load).not.toHaveBeenCalled()
    await wheel(-30); await wheel(-30); expect(load).toHaveBeenCalledExactlyOnceWith('main')
    await act(async () => { useWorkbenchStore.setState({ messageHistoryBySession: { main: { hasMore: false, loading: false, oldestMessageId: 'turn-80' } } }); finish('loaded') })
    await draw(messages(24, 80)); await wheel(-10000); expect(box().dataset.moreAbove).toBeUndefined(); expect(load).toHaveBeenCalledTimes(1)

    const failLoad = vi.fn().mockResolvedValue('unavailable')
    await act(async () => useWorkbenchStore.setState({ messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'turn-10' } }, loadOlderMessagesForSession: failLoad }))
    await draw(messages(4, 10)); await wheel(-20)
    expect(ui.notify).toHaveBeenCalledWith('暂时无法加载更早的消息，请稍后重试。', 'info')
    await wheel(-20); expect(failLoad).toHaveBeenCalledTimes(2)

    ui.notify.mockReset()
    let finishLate!: (value: 'unavailable') => void
    await act(async () => useWorkbenchStore.setState({ messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'turn-100' } }, loadOlderMessagesForSession: vi.fn(() => new Promise<'unavailable'>((r) => { finishLate = r })) }))
    await draw(messages(4, 100)); await wheel(-20)
    await draw(messages(4), 0, 'other')
    await act(async () => finishLate('unavailable'))
    expect(ui.notify).not.toHaveBeenCalled(); expect(box().scrollTop).toBe(0)
  })

  it('mirrors the rail on the right and respects reduced motion and visibility', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    updateChatNavigationRailPreferences({ show: 'always', side: 'right', style: 'fisheye' })
    await draw(messages(4))
    const tick = box().querySelector<HTMLElement>('button')!
    expect(tick.style.justifyContent).toBe('flex-end')
    expect(tick.firstElementChild?.getAttribute('style')).toContain('transition: none')
    expect(box().style.maskImage).toBe('none')
    await draw(messages(4), 0, 'main', false)
    expect(document.querySelector('[data-hbs-nav-scroll]')).toBeNull()
  })
})
