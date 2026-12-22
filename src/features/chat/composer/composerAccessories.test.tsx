// SPDX-License-Identifier: MPL-2.0
import { act, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatGoal, ChatQueuedMessage } from '@shared/chat/chatTurnControl'
import type { ComposerMcpQuery, ComposerMcpResult } from '@shared/extensions/composerMcp'
import { WorkbenchUiContext } from '@/components/ui/workbenchUi'
import { NativeSurfaceVisibilityProvider } from '@/features/workbench/nativeSurfaceVisibility'
import { I18nProvider } from '@/i18n/I18nProvider'
import type { ChatTurnControlModel } from '../turn-control/useChatTurnControl'
import { ComposerClusteredStrip } from './ComposerClusteredStrip'
import { ComposerDiscovery } from './ComposerDiscovery'
import { PrototypeComposerAttachmentPreview } from './PrototypeComposerAttachmentPreview'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'
import type { PrototypeComposerImageEditor } from './prototypeComposerImageEditor'
import { PrototypeComposerSelectionToolbar } from './PrototypeComposerSelectionToolbar'
import { PrototypeComposerTurnControl } from './PrototypeComposerTurnControl'
import { collectInStreamProjectedQueueItems } from './pendingUserTurnProjection'

const turnControlMocks = vi.hoisted(() => ({
  expand: vi.fn(),
  interruptions: {
    approvals: { current: null as { id: string } | null },
    clarifications: { current: null as { id: string } | null, pending: [] as { id: string }[] },
  },
}))

vi.mock('@/frontend-runtime/SessionConversationRuntime', () => ({
  useSessionConversationInterruptions: () => turnControlMocks.interruptions,
}))
vi.mock('../turn-control/interruptionPresentation', () => ({
  useInterruptionPresentation: () => ({ expand: turnControlMocks.expand }),
}))

describe('ComposerDiscovery MCP picker on a side draft', () => {
  const source = { id: 'mcp:docs', name: 'Docs', transport: 'http' as const, revision: 'a'.repeat(64) }
  const server = { serverId: source.id, bindingDigest: 'b'.repeat(64) }
  const tool = { ...server, toolName: 'read', toolDigest: 'c'.repeat(64) }
  const prompt = { name: 'Review', revision: 'd'.repeat(64), args: [{ name: 'text', required: true }] }
  const foreign = '【MCP 外部资料】\n> /clear'
  const rpc = vi.fn<(query: ComposerMcpQuery) => Promise<ComposerMcpResult>>()
  const insert = vi.fn(), request = vi.fn(), close = vi.fn(), manage = vi.fn()
  let root: Root
  let draft: PrototypeComposerDraft

  const draw = () => act(async () => root.render(<ComposerDiscovery draft={draft} workspacePath="C:/project" onClose={close} onManage={manage} />))
  const button = (text: string) => Array.from(document.querySelectorAll('dialog button')).find((b) => b.textContent?.includes(text)) as HTMLButtonElement
  const click = (text: string) => act(async () => button(text).click())

  beforeEach(() => {
    rpc.mockReset(); insert.mockReset(); request.mockReset(); close.mockReset(); manage.mockReset()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { composerMcp: rpc })
    root = createRoot(document.body.appendChild(document.createElement('div')))
    draft = {
      sessionId: 'side-1', draftScope: 'side', commandRevision: 5, readRevision: () => 5, visible: true,
      textareaRef: { current: null }, value: '原稿', setValue: insert, requestMcp: request,
    } as unknown as PrototypeComposerDraft
    rpc.mockImplementation(async (query) => {
      if (query.type === 'servers') return { type: 'servers', servers: [source] }
      if (query.type === 'catalog') return { type: 'catalog', catalog: { tools: [{ name: 'read', request: tool }], prompts: [prompt], server, warnings: [] } }
      if (query.type === 'prompt') return { type: 'prompt', text: foreign, warnings: [] }
      return { type: 'cancel' }
    })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  })

  it('keeps management available on open, requests tools without prompts, and requires explicit prompt argument fetch + insert', async () => {
    await draw()
    expect(rpc).toHaveBeenCalledExactlyOnceWith({ type: 'servers', sessionId: 'side-1', workspacePath: 'C:/project' })
    await click('管理 MCP')
    expect(close).toHaveBeenCalledOnce()
    expect(manage).toHaveBeenCalledOnce()
    expect(insert).not.toHaveBeenCalled()

    await click('Docs')
    await click('本轮使用')
    expect(request).toHaveBeenCalledExactlyOnceWith(tool)
    expect(rpc.mock.calls.map(([op]) => op.type)).toEqual(['servers', 'catalog'])

    request.mockClear()
    await click('Review')
    expect(button('获取模板').disabled).toBe(true)
    const field = document.querySelector('dialog textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '  $1 原文')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('获取模板')
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'prompt', args: { text: '  $1 原文' }, name: 'Review' }))
    expect(insert).not.toHaveBeenCalled()
    await click('插入草稿')
    expect(insert).toHaveBeenCalledExactlyOnceWith('原稿\n\n' + foreign)
    expect(request).not.toHaveBeenCalled()
  })

  it('cancels a pending MCP operation on revision change even if the stale RPC completes late', async () => {
    await draw()
    let release!: (reply: ComposerMcpResult) => void
    rpc.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    await click('Docs')
    const op = rpc.mock.calls.at(-1)![0]
    draft = { ...draft, commandRevision: 6 }
    await draw()
    expect(rpc).toHaveBeenLastCalledWith({ type: 'cancel', operationId: 'operationId' in op ? op.operationId : '' })
    await act(async () => release({ type: 'prompt', text: '旧内容', warnings: [] }))
    expect(close).toHaveBeenCalledOnce()
    expect(insert).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('旧内容')
  })
})

describe('PrototypeComposerAttachmentPreview and ComposerClusteredStrip', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', openPathInSystem: vi.fn().mockResolvedValue({ ok: true }) })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('navigates across videos and images in the lightbox with playback error fallback, and keeps strip scrollLeft locked on click', async () => {
    const draft = {
      attachments: [
        { id: 'vid-1', type: 'file', name: 'demo.mp4', mimeType: 'video/mp4', content: 'AAAA', size: 6_900_000, source: { workspacePath: 'F:/workspace', relativePath: 'demo.mp4' } },
        { id: 'img-1', type: 'image', name: 'shot.png', mimeType: 'image/png', content: 'iVBORw0KGgo=', preview: 'data:image/png;base64,iVBORw0KGgo=', size: 120_000 },
      ],
      quotes: [],
      removeAttachment: vi.fn(),
    } as unknown as PrototypeComposerDraft
    const imageEditor = { annotated: () => false, open: vi.fn(), getSessionFor: () => null, commitFor: vi.fn() } as unknown as PrototypeComposerImageEditor

    await act(async () => root.render(
      <I18nProvider>
        <NativeSurfaceVisibilityProvider visible>
          <PrototypeComposerAttachmentPreview target={{ kind: 'attachment', attachmentId: 'vid-1' }} draft={draft} imageEditor={imageEditor} workspacePath="F:/workspace" onClose={vi.fn()} />
        </NativeSurfaceVisibilityProvider>
      </I18nProvider>,
    ))
    const video = document.querySelector<HTMLVideoElement>('dialog.hbs-media-lightbox video')!
    expect(video.hasAttribute('controls')).toBe(false)
    expect(document.querySelector('dialog.hbs-media-lightbox .hbs-minimal-player--floating')).not.toBeNull()
    expect(document.body.textContent).toContain('1 / 2')

    await act(async () => video.dispatchEvent(new Event('error')))
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('暂不支持内置直接播放')
    const external = document.querySelector('dialog.hbs-media-lightbox button[aria-label="用系统默认应用打开"]')
    expect(external?.getAttribute('data-hbs-tooltip')).toBe('用系统默认应用打开')
    expect(external?.hasAttribute('title')).toBe(false)

    const nextBtn = document.querySelector<HTMLButtonElement>('dialog.hbs-media-lightbox button[aria-label="下一项"]')!
    expect(nextBtn.dataset.hbsTooltipShortcut).toBe('→')
    await act(async () => nextBtn.click())
    expect(document.querySelector('dialog.hbs-media-lightbox img.hbs-media-lightbox__image')).not.toBeNull()
    expect(document.body.textContent).toContain('2 / 2')

    const scrollIntoViewSpy = vi.fn()
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy
    const onPrimaryClick = vi.fn()
    try {
      await act(async () => root.render(
        <I18nProvider>
          <ComposerClusteredStrip
            clusters={[{
              kind: 'img', summaryLabel: '图片', summaryTitle: '图片', iconP1: 'M3 5h18',
              copyAllLabel: '复制全部图片', removeGroupLabel: '移除全部图片', onCopyAll: vi.fn(), onRemoveAll: vi.fn(),
              items: Array.from({ length: 5 }, (_, idx) => ({
                id: `img-${idx + 1}`, kind: 'img' as const, name: `shot-${idx + 1}.png`,
                previewUrl: `data:image/png;base64,iVBOR${idx}`, removeLabel: `移除 shot-${idx + 1}.png`,
                onPrimaryClick, onRemove: vi.fn(),
              })),
            }]}
            iconMode="color"
            onReorderClusterItems={vi.fn()}
            onOpenContextMenu={vi.fn()}
          />
        </I18nProvider>,
      ))
      const scroller = container.querySelector<HTMLDivElement>('.hbs-composer-strip__scroller')!
      const cards = [...scroller.querySelectorAll<HTMLButtonElement>('.hbs-cluster-img-card')]
      expect(cards).toHaveLength(5)
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 180 })
      Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 420 })
      cards.forEach((card, idx) => {
        Object.defineProperty(card, 'offsetLeft', { configurable: true, value: idx * 80 })
        Object.defineProperty(card, 'offsetWidth', { configurable: true, value: 72 })
        Object.defineProperty(card, 'offsetParent', { configurable: true, value: scroller })
      })
      scroller.scrollLeft = 0
      const mousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      await act(async () => { cards[3]!.dispatchEvent(mousedown); cards[3]!.click() })
      expect(mousedown.defaultPrevented).toBe(true)
      expect(onPrimaryClick).toHaveBeenCalledTimes(1)
      expect(scroller.scrollLeft).toBe(0)
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    } finally { HTMLElement.prototype.scrollIntoView = origScrollIntoView }
  })
})

describe('PrototypeComposerSelectionToolbar', () => {
  let root: Root
  let container: HTMLDivElement

  function Editor({ id, enabled = true, initial = '中文 words' }: { id: string; enabled?: boolean; initial?: string }) {
    const [value, setValue] = useState(initial)
    const ref = useRef<HTMLTextAreaElement>(null)
    return <>
      <textarea aria-label={id} ref={ref} value={value} onChange={e => setValue(e.target.value)} />
      <output data-value={id}>{value}</output>
      <PrototypeComposerSelectionToolbar textareaRef={ref} value={value} setValue={setValue} enabled={enabled} />
    </>
  }

  const input = (id = 'main') => container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${id}"]`)!
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.hbs-composer-format button')].find(b => b.getAttribute('aria-label') === label || b.textContent === label)!
  const select = (start: number, end: number, id = 'main') => act(async () => { input(id).focus(); input(id).setSelectionRange(start, end); input(id).dispatchEvent(new Event('select', { bubbles: true })) })
  const key = async (name: string, shiftKey = false, id = 'main') => {
    const event = new KeyboardEvent('keydown', { key: name, ctrlKey: true, shiftKey, bubbles: true, cancelable: true })
    await act(async () => { input(id).dispatchEvent(event) })
    return event
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(HTMLTextAreaElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 100, right: 400, top: 300, bottom: 500, width: 300, height: 200, x: 100, y: 300, toJSON() {} })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('formats selections with local undo/redo, respects IME/collapsed/disabled guards, edits links, and anchors above selection', async () => {
    await act(async () => root.render(<NativeSurfaceVisibilityProvider visible><Editor id="main" /></NativeSurfaceVisibilityProvider>))
    expect(document.querySelector('[role="toolbar"]')).toBeNull()
    await select(3, 8)
    expect(button('粗体').dataset).toMatchObject({ hbsTooltip: '粗体', hbsTooltipShortcut: 'Ctrl+B' })
    expect(button('粗体').hasAttribute('title')).toBe(false)
    await act(async () => button('粗体').click())
    expect(input().value).toBe('中文 **words**')
    expect(input().value.slice(input().selectionStart, input().selectionEnd)).toBe('words')
    await key('z'); expect(input().value).toBe('中文 words')
    await key('Z', true); expect(input().value).toBe('中文 **words**')
    await act(async () => { input().value += '!'; input().dispatchEvent(new Event('input', { bubbles: true })) })
    expect((await key('z')).defaultPrevented).toBe(false)

    await select(2, 2); expect((await key('b')).defaultPrevented).toBe(false)
    await select(3, 8)
    await act(async () => input().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
    expect(document.querySelector('[role="toolbar"]')).toBeNull()
    expect((await key('b')).defaultPrevented).toBe(false)
    await act(async () => input().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
    await act(async () => root.render(<NativeSurfaceVisibilityProvider visible><Editor id="main" enabled={false} /></NativeSurfaceVisibilityProvider>))
    expect(document.querySelector('[role="toolbar"]')).toBeNull()
    expect((await key('b')).defaultPrevented).toBe(false)

    await act(async () => root.render(<NativeSurfaceVisibilityProvider visible><Editor key="link" id="link" initial="Read [docs](https://example.com) now" /></NativeSurfaceVisibilityProvider>))
    await select(6, 10, 'link'); await key('k', false, 'link')
    const url = document.querySelector<HTMLInputElement>('.hbs-composer-link-form label:last-of-type input')!
    expect(url.value).toBe('https://example.com')
    expect(document.activeElement).toBe(url)
    await act(async () => button('移除链接').click())
    expect(input('link').value).toBe('Read docs now')

    const box = (width: number, height: number) => ({ left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON() {} })
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLDivElement) {
      return this.classList.contains('hbs-composer-format') ? box(200, this.querySelector('.hbs-composer-format-menu') ? 216 : 34) : box(0, 0)
    })
    await act(async () => root.render(<NativeSurfaceVisibilityProvider visible><Editor key="main-anchor" id="main" /><Editor key="side-anchor" id="side" initial="side draft" /></NativeSurfaceVisibilityProvider>))
    await select(3, 8)
    const toolbar = () => document.querySelector<HTMLElement>('.hbs-composer-format')!
    expect(toolbar().style.top).toBe('258px')
    expect(toolbar().className).toContain('hbs-composer-format--above')
    await act(async () => button('正文').click())
    expect(toolbar().style.top).toBe('76px')
    await act(async () => button('标题 2').click())
    expect(input().value).toBe('## 中文 words')
    await select(0, 4, 'side'); await key('i', false, 'side')
    expect(input('side').value).toBe('*side* draft')
    expect(input().value).toBe('## 中文 words')
    await act(async () => input('side').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(document.querySelector('[role="toolbar"]')).toBeNull()

    vi.spyOn(HTMLTextAreaElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 100, right: 400, top: 4, bottom: 200, width: 300, height: 196, x: 100, y: 4, toJSON() {} })
    await select(2, 7)
    expect(toolbar().style.top).toBe('12px')
  })
})

describe('PrototypeComposerTurnControl pending messages and goals accessory', () => {
  let container: HTMLDivElement
  let root: Root
  const request = vi.fn(), edit = vi.fn(), confirm = vi.fn(), notify = vi.fn()
  const item = (id: number): ChatQueuedMessage => ({
    id: `q${id}`, mode: 'queue', status: 'queued', createdAt: id,
    send: { sessionId: 's', requestId: `q${id}`, content: `消息 ${id}`, backendType: 'native_agent', thinkingTier: 'off', userTurn: { version: 1, messageId: `u${id}`, displayContent: `消息 ${id}` } },
  })
  const model = (count = 1): ChatTurnControlModel => ({
    available: true, pending: false, error: null, acceptedMessageId: null, defaultMode: 'queue', request,
    snapshot: { version: 1, sessionId: 's', revision: 7, pausedReason: null, active: true, defaultMode: 'queue', queue: Array.from({ length: count }, (_, index) => item(index)) },
  })
  const goal = (status: ChatGoal['status']): ChatGoal => ({
    id: 'g', sessionId: 's', sourceMessageId: 'u', text: '完成目标', status, createdAt: 1, updatedAt: 2, intentRevision: 3,
    knownTokens: null, usageIncomplete: false, elapsedMs: 0, durationIncomplete: false, workCount: 0, activeWorkCount: 0, dismissed: false,
  })
  const render = (control: ChatTurnControlModel) => act(async () => root.render(
    <WorkbenchUiContext.Provider value={{ confirm, notify, tip: vi.fn() }}>
      <PrototypeComposerTurnControl control={control} onEdit={edit} />
    </WorkbenchUiContext.Provider>,
  ))
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === label || btn.getAttribute('aria-label') === label)!

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    request.mockReset().mockResolvedValue({ ok: true })
    edit.mockReset().mockResolvedValue(undefined)
    confirm.mockReset().mockResolvedValue(true)
    notify.mockReset()
    turnControlMocks.expand.mockReset()
    turnControlMocks.interruptions.approvals.current = null
    turnControlMocks.interruptions.clarifications.current = null
    turnControlMocks.interruptions.clarifications.pending = []
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it('handles isolated queue records, immediate deliveries, steering receipts, queue expansion, and direct inline actions', async () => {
    const isolated = model()
    isolated.snapshot = { ...isolated.snapshot!, isolatedQueue: [{ id: 'isolated', content: '保留的输入', reason: 'send' }] }
    await render(isolated)
    expect(container.textContent).toContain('保留的输入')
    expect(container.textContent).toContain('记录无法读取，原内容已保留')
    await act(async () => container.querySelector<HTMLButtonElement>('.hbs-queue-row button')!.click())
    expect(request).toHaveBeenLastCalledWith({ type: 'cancel', sessionId: 's', itemId: 'isolated', expectedRevision: 7 })
    await render({ ...isolated, snapshot: { ...isolated.snapshot!, queue: [], isolatedQueue: [], goalsUnavailable: true } })
    expect(container.textContent).toContain('目标记录无法读取，原数据已保留')

    const immediate = model()
    immediate.snapshot = { ...immediate.snapshot!, queue: [{ ...item(0), delivery: 'immediate' }] }
    await render(immediate)
    expect(container.textContent).toBe('')
    const voiceDelegated = model()
    voiceDelegated.snapshot = {
      ...voiceDelegated.snapshot!,
      queue: [
        { ...item(0), id: 'voice-delegate-1', delivery: 'immediate', voiceDelegated: true, send: { ...item(0).send, requestId: 'voice-delegate-1', userTurn: { ...item(0).send.userTurn, messageId: 'voice-user-1' } } },
        { ...item(1), id: 'voice-delegate-2', mode: 'queue', send: { ...item(1).send, requestId: 'voice-delegate-2', userTurn: { ...item(1).send.userTurn, messageId: 'voice-user-2' } } },
      ],
    }
    expect(collectInStreamProjectedQueueItems(voiceDelegated.snapshot)).toEqual([])
    await render(voiceDelegated)
    expect(container.textContent).toBe('')
    expect(container.querySelector('[data-screen-label="会话待发送队列"]')).toBeNull()
    immediate.acceptedMessageId = 'guide'
    await render(immediate)
    expect(container.querySelector('[role="status"]')?.textContent).toContain('引导已接收')
    expect(container.querySelector('[data-screen-label="会话待发送队列"]')).toBeNull()

    await render(model(0)); expect(container.textContent).toBe('')
    await render(model(8)); expect(container.querySelectorAll('.hbs-queue-row')).toHaveLength(4)
    await act(async () => button('展开其余 4 条').click())
    expect(container.querySelectorAll('.hbs-queue-row')).toHaveLength(8)

    const astra = model()
    astra.snapshot = { ...astra.snapshot!, queue: [{ ...item(0), send: { ...item(0).send, astra: { media: { kind: 'audio', name: 'test.wav', index: 0 } } } }] }
    await render(astra)
    expect(button('消息将在当前回合结束后单独发送').disabled).toBe(true)
    expect(button('取回输入框编辑').disabled).toBe(false)
    astra.snapshot = { ...astra.snapshot, active: false }
    await render(astra)
    expect(button('立即发送').disabled).toBe(false)

    await render(model())
    await act(async () => button('立即引导当前回合').click())
    expect(request).toHaveBeenLastCalledWith({ type: 'send_now', sessionId: 's', itemId: 'q0', expectedRevision: 7 })
    await act(async () => button('取回输入框编辑').click())
    expect(edit).toHaveBeenCalledWith(item(0))
    await act(async () => button('取消排队').click())
    expect(request).toHaveBeenLastCalledWith({ type: 'cancel', sessionId: 's', itemId: 'q0', expectedRevision: 7 })

    const paused = model(); paused.snapshot = { ...paused.snapshot!, pausedReason: 'user_stopped', active: false }
    await render(paused)
    expect(container.textContent).toContain('你停止了当前响应，队列已暂停')
    await act(async () => button('继续队列').click())
    expect(request).toHaveBeenLastCalledWith({ type: 'resume', sessionId: 's', expectedRevision: 7 })

    const mixedSteer = model(0)
    mixedSteer.snapshot = {
      ...mixedSteer.snapshot!, active: true, pausedReason: null, steering: { inputIds: ['steer-live'], status: 'accepted' },
      queue: [
        { ...item(0), id: 'steer-live', mode: 'steer', status: 'queued' },
        { ...item(1), id: 'queue-next', mode: 'queue', status: 'queued' },
        { ...item(2), id: 'compact-1', mode: 'queue', status: 'queued', send: { ...item(2).send, commandAction: 'compact', userTurn: { version: 1, messageId: 'u-compact', displayContent: '/compact' } } },
        { ...item(3), id: 'steer-held', mode: 'steer', status: 'queued' },
      ],
    }
    await render(mixedSteer)
    expect(container.textContent).not.toContain('消息 0')
    expect(container.querySelectorAll('.hbs-queue-row')).toHaveLength(3)
    await act(async () => button('改为本轮结束后发送').click())
    expect(request).toHaveBeenLastCalledWith({ type: 'queue', sessionId: 's', itemId: 'steer-held', expectedRevision: 7 })
  })

  it('controls goal pause/resume/cancel/disclosure states, pending interruption focus, and unconfirmed stop errors', async () => {
    for (const status of ['running', 'waiting', 'paused'] as const) {
      const control = model(0); control.snapshot = { ...control.snapshot!, goal: goal(status) }
      await render(control)
      expect(container.querySelector('progress')).toBeNull()
      expect(container.textContent).not.toContain('预算')
      expect([...container.querySelectorAll('.hbs-goal-row button')].map(btn => btn.getAttribute('aria-label')))
        .toEqual(['展开目标', status === 'running' ? '暂停目标' : '继续目标', '取消目标'])
      const primary = button(status === 'running' ? '暂停目标' : '继续目标')
      expect(primary.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
      await act(async () => primary.click())
      expect(request).toHaveBeenLastCalledWith({ type: 'goal_action', sessionId: 's', goalId: 'g', expectedIntentRevision: 3, action: status === 'running' ? 'pause' : 'resume' })
    }

    for (const terminal of ['achieved', 'ended'] as const) {
      const control = model(0); control.snapshot = { ...control.snapshot!, goal: goal(terminal) }
      await render(control)
      expect(container.querySelector('.hbs-composer-turn-control')).toBeNull()
    }

    const emptyWait = model(0); emptyWait.snapshot = { ...emptyWait.snapshot!, goal: { ...goal('waiting'), waitReason: 'empty_response' } }
    await render(emptyWait)
    await act(async () => button('继续目标').click())
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'goal_action', action: 'resume' }))

    request.mockClear()
    const childWait = model(0); childWait.snapshot = { ...childWait.snapshot!, goal: { ...goal('waiting'), waitReason: 'children' } }
    await render(childWait)
    expect(button('继续目标')).toBeUndefined()
    expect(button('暂停目标')).toBeDefined()

    const indep = model(2); indep.snapshot = { ...indep.snapshot!, pausedReason: 'user_stopped', goal: { ...goal('paused'), knownTokens: 10, usageIncomplete: true } }
    await render(indep)
    await act(async () => button('继续目标').click())
    expect(request.mock.lastCall?.[0].type).toBe('goal_action')
    await act(async () => button('继续队列').click())
    expect(request.mock.lastCall?.[0].type).toBe('resume')

    const text = '很长的目标\n'.repeat(100)
    const disclose = model(0); disclose.snapshot = { ...disclose.snapshot!, goal: { ...goal('running'), text, completionCriteria: '所有结果验证通过' } }
    await render(disclose)
    const summary = button('展开目标')
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    await act(async () => summary.click())
    const details = container.querySelector<HTMLElement>('.hbs-goal-details')!
    expect(details.id).toBe(summary.getAttribute('aria-controls'))
    expect(details.textContent).toBe(`${text}完成条件所有结果验证通过`)
    await act(async () => button('暂停目标').click())
    expect(container.querySelector('.hbs-goal-details')).not.toBeNull()
    details.focus()
    await act(async () => details.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(container.querySelector('.hbs-goal-details')).toBeNull()
    expect(document.activeElement).toBe(summary)

    await act(async () => button('展开目标').click())
    disclose.snapshot = { ...disclose.snapshot!, goal: { ...goal('running'), id: 'another-goal' } }
    await render(disclose)
    expect(container.querySelector('.hbs-goal-details')).toBeNull()

    for (const reason of ['approval', 'question'] as const) {
      request.mockClear()
      turnControlMocks.expand.mockClear()
      turnControlMocks.interruptions.approvals.current = null
      turnControlMocks.interruptions.clarifications.current = null
      turnControlMocks.interruptions.clarifications.pending = []
      const target = { id: `pending-${reason}` }
      if (reason === 'approval') turnControlMocks.interruptions.approvals.current = target
      else { turnControlMocks.interruptions.clarifications.current = target; turnControlMocks.interruptions.clarifications.pending = [target] }
      const waiting = model(0); waiting.snapshot = { ...waiting.snapshot!, goal: { ...goal('waiting'), waitReason: reason } }
      await render(waiting)
      await act(async () => button('定位待处理操作').click())
      expect(turnControlMocks.expand).toHaveBeenCalledWith([target.id])
      expect(request).not.toHaveBeenCalled()
    }

    const unconfirmed = model(0); unconfirmed.error = 'chat_goal_stop_unconfirmed'
    await render(unconfirmed)
    expect(container.querySelector('[role="status"]')?.textContent).toBe('目标已停止推进，但部分后台执行的停止尚未确认，请在后台任务中检查。')
  })

  it('confirms goal cancellation explicitly and guards against declines, duplicate clicks, revision bumps, or disappearing goals', async () => {
    const cancelable = model(0); cancelable.snapshot = { ...cancelable.snapshot!, goal: { ...goal('running'), knownTokens: 100 } }
    await render(cancelable)
    expect(container.textContent).not.toContain('tokens')
    await act(async () => button('取消目标').click())
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ body: '目标将结束。聊天记录、目标历史和已生成文件会保留。' }))
    expect(request).toHaveBeenLastCalledWith({ type: 'goal_action', sessionId: 's', goalId: 'g', expectedIntentRevision: 3, action: 'end' })

    request.mockClear(); confirm.mockReset()
    let resolveConfirm!: (value: boolean) => void
    confirm.mockImplementation(() => new Promise<boolean>(done => { resolveConfirm = done }))
    await render(cancelable)
    const cancelBtn = button('取消目标')
    await act(async () => { cancelBtn.click(); cancelBtn.click() })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(cancelBtn.disabled).toBe(true)
    await act(async () => resolveConfirm(false))
    expect(request).not.toHaveBeenCalled()
    expect(cancelBtn.disabled).toBe(false)

    await act(async () => button('取消目标').click())
    cancelable.snapshot = { ...cancelable.snapshot!, goal: { ...goal('paused'), intentRevision: 4 } }
    await render(cancelable)
    await act(async () => resolveConfirm(true))
    expect(request).not.toHaveBeenCalled()

    await act(async () => button('取消目标').click())
    cancelable.snapshot = { ...cancelable.snapshot!, goal: null }
    await render(cancelable)
    await act(async () => resolveConfirm(true))
    expect(request).not.toHaveBeenCalled()
  })
})
