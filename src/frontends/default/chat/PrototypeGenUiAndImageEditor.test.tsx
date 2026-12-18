// SPDX-License-Identifier: MPL-2.0
import { StrictMode, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatDeliveredUiArtifact } from '@shared/chat/chatUiArtifactDelivery'
import { GEN_UI_KIT_JS } from '@shared/gen-ui/genUiKitAssets'

const editorMocks = vi.hoisted(() => ({
  send: vi.fn(),
  sendRich: vi.fn(),
  select: vi.fn(),
  stop: vi.fn(),
  command: vi.fn(),
  catalog: vi.fn(),
  readPermission: vi.fn(),
  permission: vi.fn(),
}))

vi.mock('@/app/workbenchBridge', async (original) => ({
  ...await original<typeof import('@/app/workbenchBridge')>(),
  sendChatMessage: editorMocks.sendRich,
}))
vi.mock('@hongbaoshu/frontend-api/experimental', async () => {
  const { useWorkbenchStore } = await import('@/store')
  return {
    useHbsFrontendClient: () => ({
      capabilities: {},
      conversation: {
        subscribe: useWorkbenchStore.subscribe,
        getSnapshot: () => ({ sessionId: useWorkbenchStore.getState().currentSessionId, activity: 'idle' }),
      },
    }),
    useHbsConversation: () => ({ sessionId: useWorkbenchStore((state) => state.currentSessionId), activity: 'idle', items: [] }),
    useHbsConversationActions: () => ({ send: editorMocks.send, stop: editorMocks.stop }),
    useHbsModels: () => ({ selectedModelId: 'native::model-a', items: [{ id: 'native::model-a', name: 'Model A', source: { id: 'channel-a', name: 'Provider A' } }] }),
    useHbsModelActions: () => ({ select: editorMocks.select }),
  }
})

import { insertComposerReference, receiveComposerInsertions, type ComposerInsertion } from '@/features/chat/composer/composerInsertion'
import { PrototypeComposer } from '@/features/chat/composer/PrototypeComposer'
import { clearGenUiInstancesForTests, GenUiInstanceHost, GenUiSlot, GenUiWorkbenchView } from '@/features/gen-ui/GenUiInstanceHost'
import { genUiInstanceKey, genUiSurfaceKey } from '@/features/gen-ui/genUiWorkbenchViews'
import { NativeSurfaceVisibilityProvider } from '@/features/workbench/nativeSurfaceVisibility'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { ThemeProvider } from '@/theme/ThemeProvider'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { PrototypeGenUiCards } from './PrototypeGenUiCards'

describe('PrototypeGenUiCards and GenUiInstanceHost', () => {
  const SAMPLE_ARTIFACT: ChatDeliveredUiArtifact = {
    artifactId: 'ui-sim-1', revision: 1, bundleDigest: 'b'.repeat(64), entry: 'index.html',
    title: '定投收益模拟器', summaryText: '年化 6%，15 年期末总资产 87.2 万', preferredLayout: 'inline',
  }

  let container: HTMLDivElement
  let root: Root
  const originalPanel = useWorkbenchStore.getState().workbenchPanel
  const originalWorkbench = (window as { workbench?: unknown }).workbench

  const stubGenUiWorkbench = (token: string, extra: Record<string, unknown> = {}) => {
    ;(window as { workbench?: unknown }).workbench = {
      getLocalePreference: async () => 'zh-CN',
      genUiOpenDocument: vi.fn(async () => ({ ok: true, value: { bundleAvailable: true, token, url: `hbs-gen-ui://${token}/index.html` } })),
      genUiReadState: vi.fn(async () => ({ ok: true, value: { uiState: null, modelSummary: null, updatedAt: null } })),
      ...extra,
    }
  }
  const fromIframe = (iframe: HTMLIFrameElement, data: Record<string, unknown>) => {
    window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: iframe.contentWindow, data }))
  }
  const flushAsync = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
    clearGenUiInstancesForTests()
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: 'sess-ui-1',
      workbenchPanel: { ...originalPanel, open: false, tabs: [], activeSurface: null, genUiViews: {} },
    })
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    clearGenUiInstancesForTests()
    container.remove()
    useWorkbenchStore.setState({ ...initialState, workbenchPanel: originalPanel })
    ;(window as { workbench?: unknown }).workbench = originalWorkbench
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('preserves the exact host DOM node across inline and right workbench panel and bridges resize/state/draft/runtime actions', async () => {
    const writeState = vi.fn(async () => ({ ok: true as const, value: { uiState: { rate: 8 }, modelSummary: '年化 8%', updatedAt: 10 } }))
    stubGenUiWorkbench('utesttoken1', {
      genUiReadState: vi.fn(async () => ({ ok: true, value: { uiState: { rate: 6 }, modelSummary: '初始摘要', updatedAt: 1 } })),
      genUiWriteState: writeState,
    })

    const receivedInsertions: ComposerInsertion[] = []
    const releaseComposer = receiveComposerInsertions((item) => receivedInsertions.push(item), { scope: 'main', sessionId: 'sess-ui-1' })
    const instanceKey = genUiInstanceKey('sess-ui-1', SAMPLE_ARTIFACT.artifactId, SAMPLE_ARTIFACT.revision)
    const surface = genUiSurfaceKey(instanceKey)

    const renderScene = () => {
      const panel = useWorkbenchStore.getState().workbenchPanel
      const panelView = panel.genUiViews?.[surface]
      return (
        <I18nProvider><ThemeProvider><GenUiInstanceHost />
          <div data-testid="inline-area"><PrototypeGenUiCards artifacts={[SAMPLE_ARTIFACT]} sessionId="sess-ui-1" messageId="msg-1" /></div>
          {panel.open && panelView && <div data-testid="panel-area" style={{ height: 500 }}><GenUiWorkbenchView instance={panelView} /></div>}
        </ThemeProvider></I18nProvider>
      )
    }

    await act(async () => root.render(renderScene()))
    await flushAsync()

    const inlineHostNode = container.querySelector<HTMLDivElement>(`[data-gen-ui-instance="${instanceKey}"]`)!
    const iframeBefore = inlineHostNode.querySelector('iframe')!
    expect(iframeBefore.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframeBefore.getAttribute('src')).toBe('hbs-gen-ui://utesttoken1/index.html')

    await act(async () => {
      fromIframe(iframeBefore, { channel: 'hbs:gen-ui', type: 'ui:ready' })
      fromIframe(iframeBefore, { channel: 'hbs:gen-ui', type: 'ui:resize', height: 420 })
      fromIframe(iframeBefore, { channel: 'hbs:gen-ui', type: 'ui:set-state', uiState: { rate: 8 }, modelSummary: '年化 8%，总额 112 万' })
      fromIframe(iframeBefore, { channel: 'hbs:gen-ui', type: 'ui:draft-action', mode: 'fill_prompt', summaryText: '年化 8%，总额 112 万', promptText: '按 8% 年化分析最大回撤影响' })
    })
    expect(inlineHostNode.style.height).toBe('420px')
    expect(writeState).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-ui-1', artifactId: 'ui-sim-1', revision: 1, uiState: { rate: 8 }, modelSummary: '年化 8%，总额 112 万' }))
    expect(receivedInsertions).toEqual([expect.objectContaining({ kind: 'quote', defaultText: '按 8% 年化分析最大回撤影响' })])

    await act(async () => { fromIframe(iframeBefore, { channel: 'hbs:gen-ui', type: 'runtime-preview:update', value: { title: 'Demo', phase: 'running', actions: ['pause', 'inspect'] } }) })
    const pauseBtn = container.querySelector<HTMLButtonElement>('[aria-label="暂停运行"]')!
    expect(pauseBtn).toBeTruthy()
    expect(container.querySelector('[aria-label="前进一步"]')).toBeNull()
    const post = vi.spyOn(iframeBefore.contentWindow!, 'postMessage')
    await act(async () => pauseBtn.click())
    const command = post.mock.calls.find(([raw]) => raw.channel === 'hbs:runtime-command')?.[0].value
    expect(command).toMatchObject({ action: 'pause' })
    await act(async () => { fromIframe(iframeBefore, { channel: 'hbs:gen-ui', type: 'runtime-preview:reply', id: command.id, value: null }) })

    // Chromeless inline -> expand to workbench panel keeps exact same host DOM node & shows header banner
    const card = container.querySelector<HTMLElement>('.hbs-gen-ui-card')!
    expect(card.getAttribute('data-hbs-card-state')).toBe('inline')
    expect(card.querySelector('.hbs-gen-ui-card-header')).toBeNull()
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="在工作面展开"]')!.click() })
    await act(async () => root.render(renderScene()))

    expect(card.getAttribute('data-hbs-card-state')).toBe('docked')
    expect(card.querySelector('.hbs-gen-ui-card-header')).not.toBeNull()
    expect(card.querySelector('.hbs-gen-ui-card-docked-banner')).not.toBeNull()
    const panelArea = container.querySelector('[data-testid="panel-area"]')!
    expect(panelArea.querySelector<HTMLDivElement>(`[data-gen-ui-instance="${instanceKey}"]`)).toBe(inlineHostNode)
    expect(panelArea.querySelector('[aria-label="运行状态"]')).not.toBeNull()

    const returnBtn = [...panelArea.querySelectorAll('button')].find((b) => b.textContent?.includes('收回对话'))!
    await act(async () => returnBtn.click())
    await act(async () => root.render(renderScene()))
    expect(container.querySelector('[data-testid="inline-area"]')!.querySelector(`[data-gen-ui-instance="${instanceKey}"]`)).toBe(inlineHostNode)
    releaseComposer()
  })

  it('gracefully degrades to summaryText when the CAS bundle is unavailable offline', async () => {
    ;(window as { workbench?: unknown }).workbench = {
      getLocalePreference: async () => 'zh-CN',
      genUiOpenDocument: vi.fn(async () => ({ ok: true, value: { bundleAvailable: false } })),
      genUiReadState: vi.fn(async () => ({ ok: true, value: { uiState: null, modelSummary: null, updatedAt: null } })),
    }
    await act(async () => root.render(<I18nProvider><ThemeProvider><GenUiInstanceHost /><PrototypeGenUiCards artifacts={[SAMPLE_ARTIFACT]} sessionId="sess-ui-1" /></ThemeProvider></I18nProvider>))
    await flushAsync()
    expect(container.textContent).toContain('年化 6%，15 年期末总资产 87.2 万')
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('speaks standard MCP Apps JSON-RPC 2.0 over postMessage and preserves single-instance keep-alive on ui/request-display-mode', async () => {
    const mcpArtifact: ChatDeliveredUiArtifact = {
      artifactId: 'ui-mcp-board-1', revision: 1, bundleDigest: 'c'.repeat(64), entry: 'index.html',
      title: 'Excalidraw · render_board', summaryText: 'Rendered architecture diagram', preferredLayout: 'inline', bridgeProtocol: 'mcp-apps',
      mcpApp: { serverId: 'excalidraw', serverName: 'Excalidraw', toolName: 'render_board', resourceUri: 'ui://excalidraw/board', prefersBorder: false, heightHint: 340, permissions: ['clipboardWrite'] },
    }
    const writeState = vi.fn(async () => ({ ok: true as const, value: { uiState: null, modelSummary: 'Selected: Core', updatedAt: 20 } }))
    const mcpCallTool = vi.fn(async () => ({ ok: true as const, value: { content: [{ type: 'text', text: 'saved' }], structuredContent: { saved: true } } }))
    stubGenUiWorkbench('umcptoken1', {
      genUiReadState: vi.fn(async () => ({ ok: true, value: { uiState: { zoom: 1.5 }, modelSummary: null, updatedAt: 2 } })),
      genUiWriteState: writeState,
      genUiMcpReadInitialFeed: vi.fn(async () => ({ ok: true, value: { toolName: 'render_board', arguments: { nodes: 3 }, result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { nodes: 3 } } } })),
      genUiMcpCallTool: mcpCallTool,
    })

    const receivedInsertions: ComposerInsertion[] = []
    const releaseComposer = receiveComposerInsertions((item) => receivedInsertions.push(item), { scope: 'main', sessionId: 'sess-ui-1' })
    const instanceKey = genUiInstanceKey('sess-ui-1', mcpArtifact.artifactId, mcpArtifact.revision)
    const surface = genUiSurfaceKey(instanceKey)

    const renderScene = () => {
      const panel = useWorkbenchStore.getState().workbenchPanel
      const panelView = panel.genUiViews?.[surface]
      return (
        <I18nProvider><ThemeProvider><GenUiInstanceHost />
          <div data-testid="inline-area"><PrototypeGenUiCards artifacts={[mcpArtifact]} sessionId="sess-ui-1" messageId="msg-mcp-1" /></div>
          {panel.open && panelView && <div data-testid="panel-area" style={{ height: 500 }}><GenUiWorkbenchView instance={panelView} /></div>}
        </ThemeProvider></I18nProvider>
      )
    }

    await act(async () => root.render(renderScene()))
    await flushAsync()

    const hostNode = container.querySelector<HTMLDivElement>(`[data-gen-ui-instance="${instanceKey}"]`)!
    const iframe = hostNode.querySelector('iframe')!
    expect(iframe.getAttribute('allow')).toBe('clipboard-write')
    expect(hostNode.style.height).toBe('340px')

    const outboundMessages: Record<string, unknown>[] = []
    vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation((msg: unknown) => { outboundMessages.push(msg as Record<string, unknown>) })

    await act(async () => {
      fromIframe(iframe, { jsonrpc: '2.0', id: 'init-1', method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'board', version: '1.0.0' }, appCapabilities: {} } })
      await Promise.resolve()
    })
    expect(outboundMessages).toContainEqual(expect.objectContaining({ jsonrpc: '2.0', id: 'init-1', result: expect.objectContaining({ protocolVersion: '2026-01-26', hostContext: expect.objectContaining({ displayMode: 'inline', 'hbs/widgetState': { zoom: 1.5 } }) }) }))

    await act(async () => { fromIframe(iframe, { jsonrpc: '2.0', method: 'ui/notifications/initialized' }); await Promise.resolve() })
    expect(outboundMessages).toContainEqual({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { nodes: 3 } } })
    expect(outboundMessages).toContainEqual({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text: 'ok' }], structuredContent: { nodes: 3 } } })

    await act(async () => {
      fromIframe(iframe, { jsonrpc: '2.0', id: 'call-1', method: 'tools/call', params: { name: 'save_scene', arguments: { id: 's1' } } })
      fromIframe(iframe, { jsonrpc: '2.0', id: 'ctx-1', method: 'ui/update-model-context', params: { content: [{ type: 'text', text: 'Selected node: Gateway' }] } })
      fromIframe(iframe, { jsonrpc: '2.0', id: 'msg-1', method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: '请帮我检查当前白板拓扑的单点故障' }] } })
      fromIframe(iframe, { jsonrpc: '2.0', id: 'mode-1', method: 'ui/request-display-mode', params: { mode: 'fullscreen' } })
      await Promise.resolve(); await Promise.resolve()
    })
    expect(mcpCallTool).toHaveBeenCalledWith({ sessionId: 'sess-ui-1', artifactId: 'ui-mcp-board-1', revision: 1, name: 'save_scene', arguments: { id: 's1' } })
    expect(writeState).toHaveBeenCalledWith(expect.objectContaining({ modelSummary: 'Selected node: Gateway' }))
    expect(receivedInsertions).toEqual([expect.objectContaining({ kind: 'quote', defaultText: '请帮我检查当前白板拓扑的单点故障' })])

    await act(async () => root.render(renderScene()))
    expect(container.querySelector('[data-testid="panel-area"]')!.querySelector(`[data-gen-ui-instance="${instanceKey}"]`)).toBe(hostNode)
    releaseComposer()
  })

  it('returns the live host node to the visible inline card when the workbench panel is collapsed or a background side session is parked', async () => {
    stubGenUiWorkbench('ukeepalive1')
    const instanceKey = genUiInstanceKey('sess-ui-1', SAMPLE_ARTIFACT.artifactId, SAMPLE_ARTIFACT.revision)
    const surface = genUiSurfaceKey(instanceKey)

    const renderScene = () => {
      const panel = useWorkbenchStore.getState().workbenchPanel
      const panelView = panel.genUiViews?.[surface]
      return (
        <I18nProvider><ThemeProvider><GenUiInstanceHost />
          <div data-testid="main-inline-area" data-hbs-msgscroll="1">
            <PrototypeGenUiCards artifacts={[SAMPLE_ARTIFACT]} sessionId="sess-ui-1" messageId="msg-1" surfaceVisible surfacePriority={1} />
          </div>
          <div data-testid="parked-side-session" data-workbench-parking="true" inert>
            <PrototypeGenUiCards artifacts={[SAMPLE_ARTIFACT]} sessionId="sess-ui-1" messageId="msg-1" surfaceVisible={false} surfacePriority={0} />
          </div>
          {panel.tabs.includes(surface) && panelView && (
            <div data-testid="persistent-panel-host" inert={!panel.open || undefined} data-closed={!panel.open ? 'true' : undefined}>
              <GenUiWorkbenchView instance={panelView} />
            </div>
          )}
        </ThemeProvider></I18nProvider>
      )
    }

    const unsub = useWorkbenchStore.subscribe(() => { root.render(renderScene()) })
    try {
      await act(async () => root.render(renderScene()))
      await flushAsync()
      const mainInlineArea = container.querySelector('[data-testid="main-inline-area"]')!
      const parkedSideArea = container.querySelector('[data-testid="parked-side-session"]')!
      const hostNode = mainInlineArea.querySelector<HTMLDivElement>(`[data-gen-ui-instance="${instanceKey}"]`)!
      expect(hostNode).not.toBeNull()
      expect(parkedSideArea.querySelector(`[data-gen-ui-instance="${instanceKey}"]`)).toBeNull()

      await act(async () => { mainInlineArea.querySelector<HTMLButtonElement>('button[aria-label="在工作面展开"]')!.click() })
      const panelHost = container.querySelector('[data-testid="persistent-panel-host"]')!
      expect(panelHost.querySelector(`[data-gen-ui-instance="${instanceKey}"]`)).toBe(hostNode)

      await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(false))
      expect(mainInlineArea.querySelector(`[data-gen-ui-instance="${instanceKey}"]`)).toBe(hostNode)

      await act(async () => useWorkbenchStore.getState().setWorkbenchPanelOpen(true))
      expect(panelHost.querySelector(`[data-gen-ui-instance="${instanceKey}"]`)).toBe(hostNode)
    } finally { unsub() }
  })

  it('renders wide desktop stages at 1:1 native sharpness, accepts pre-ready resize heights, and scales down only on horizontal overflow', async () => {
    stubGenUiWorkbench('ustagescale1')
    const wideArtifact: ChatDeliveredUiArtifact = { ...SAMPLE_ARTIFACT, artifactId: 'ui-routing-dashboard-1', preferredLayout: 'wide', title: '多模型 API 路由与配额风控面板' }
    const instanceKey = genUiInstanceKey('sess-ui-1', wideArtifact.artifactId, wideArtifact.revision)
    const surface = genUiSurfaceKey(instanceKey)

    const renderScene = () => {
      const panel = useWorkbenchStore.getState().workbenchPanel
      const panelView = panel.genUiViews?.[surface]
      return (
        <I18nProvider><ThemeProvider><GenUiInstanceHost />
          <div data-testid="wide-inline-area"><PrototypeGenUiCards artifacts={[wideArtifact]} sessionId="sess-ui-1" messageId="msg-stage-1" /></div>
          {panel.open && panelView && <div data-testid="wide-panel-area" style={{ height: 600 }}><GenUiWorkbenchView instance={panelView} /></div>}
        </ThemeProvider></I18nProvider>
      )
    }

    await act(async () => root.render(renderScene()))
    await flushAsync()

    const card = container.querySelector<HTMLElement>(`[data-hbs-gen-ui-artifact="${wideArtifact.artifactId}"]`)
    const inlineSlot = container.querySelector<HTMLDivElement>('[data-gen-ui-slot="inline"]')!
    const hostNode = container.querySelector<HTMLDivElement>(`[data-gen-ui-instance="${instanceKey}"]`)!
    const iframe = hostNode.querySelector('iframe')!
    expect(card?.getAttribute('data-hbs-preferred-layout')).toBe('wide')
    expect(hostNode.style.height).toBe('460px')

    Object.defineProperty(inlineSlot, 'clientWidth', { configurable: true, value: 930 })
    vi.spyOn(inlineSlot, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 930, 460))

    await act(async () => {
      fromIframe(iframe, { channel: 'hbs:gen-ui', type: 'ui:resize', height: 1120 })
      fromIframe(iframe, { channel: 'hbs:gen-ui', type: 'ui:ready' })
    })
    expect(hostNode.style.width).toBe('100%')
    expect(hostNode.style.height).toBe('1120px')
    expect(hostNode.style.transform).toBe('')
    expect(inlineSlot.style.height).toBe('1120px')
    expect(iframe.getAttribute('scrolling')).toBe('no')

    await act(async () => { fromIframe(iframe, { channel: 'hbs:gen-ui', type: 'ui:resize', height: 1120, width: 1240 }) })
    expect(hostNode.style.width).toBe('1240px')
    expect(hostNode.style.transform).toBe('scale(0.75)')
    expect(inlineSlot.style.height).toBe('840px')

    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="在工作面展开"]')!.click() })
    await act(async () => root.render(renderScene()))
    expect(hostNode.style.width).toBe('100%')
    expect(hostNode.style.height).toBe('100%')
    expect(hostNode.style.transform).toBe('')
    expect(iframe.getAttribute('scrolling')).toBe('auto')
  })

  it('injects bottom .hbs-carousel controls, syncs variants via keyboard/API, and caps open <dialog> height floor at 560px', async () => {
    const frame = document.createElement('iframe'); container.appendChild(frame)
    const childWin = frame.contentWindow! as Window & typeof globalThis & { hbsUi?: { getVariant: () => string | null; setVariant: (name: string) => void; onVariantChange: (fn: (detail: { variant: string; index: number; count: number }) => void) => () => void; reportHeight: () => void } }
    const childDoc = frame.contentDocument!
    childDoc.body.innerHTML = '<div id="root"><div class="hbs-carousel" aria-label="面板布局方案"><section data-variant="紧凑主从表格"><div class="hbs-mockup-shell">表格内容</div></section><section data-variant="渠道健康度矩阵"><div class="hbs-mockup-shell">矩阵内容</div></section></div><dialog id="confirm-dlg">二次确认</dialog></div>'
    childDoc.body.dataset.hbsReactEntry = 'true'

    const postedMessages: Array<Record<string, unknown>> = []
    const syncRaf = (cb: FrameRequestCallback) => { cb(0); return 1 }
    const sandboxWindow: Record<string, unknown> = {
      document: childDoc, parent: { postMessage: (msg: Record<string, unknown>) => postedMessages.push(msg) },
      innerWidth: 960, innerHeight: 640, getComputedStyle: childWin.getComputedStyle.bind(childWin),
      addEventListener: childWin.addEventListener.bind(childWin), removeEventListener: childWin.removeEventListener.bind(childWin),
      requestAnimationFrame: syncRaf,
    }
    sandboxWindow.window = sandboxWindow
    const runKit = new Function('window', 'document', 'requestAnimationFrame', GEN_UI_KIT_JS) as (win: unknown, doc: Document, raf: typeof syncRaf) => void
    runKit(sandboxWindow, childDoc, syncRaf)
    const hbsUi = sandboxWindow.hbsUi as NonNullable<typeof childWin.hbsUi>

    const carouselRoot = childDoc.querySelector<HTMLElement>('.hbs-carousel')!
    const sections = carouselRoot.querySelectorAll<HTMLElement>('[data-variant]')
    const nav = carouselRoot.querySelector<HTMLElement>('.hbs-carousel-nav')!
    expect(hbsUi.getVariant()).toBe('紧凑主从表格')
    expect(sections[0].hidden).toBe(false); expect(sections[1].hidden).toBe(true)
    expect(nav.querySelector('.hbs-carousel-count')?.textContent).toBe('1 / 2')

    const observedVariants: string[] = [], domEvents: string[] = []
    hbsUi.onVariantChange(({ variant }) => observedVariants.push(variant))
    carouselRoot.addEventListener('hbs:variantchange', (event) => domEvents.push((event as CustomEvent<{ variant: string }>).detail.variant))

    nav.querySelector<HTMLButtonElement>('button[aria-label="下一套方案"]')!.click()
    expect(hbsUi.getVariant()).toBe('渠道健康度矩阵')
    expect(nav.querySelector('.hbs-carousel-count')?.textContent).toBe('2 / 2')
    expect(observedVariants).toEqual(['渠道健康度矩阵']); expect(domEvents).toEqual(['渠道健康度矩阵'])

    const picker = nav.querySelector<HTMLDetailsElement>('.hbs-carousel-picker')!
    const summary = nav.querySelector<HTMLElement>('.hbs-carousel-summary')!
    picker.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(picker.open).toBe(true)
    picker.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(picker.open).toBe(false); expect(childDoc.activeElement).toBe(summary)

    hbsUi.setVariant('紧凑主从表格')
    expect(hbsUi.getVariant()).toBe('紧凑主从表格')

    const rootEl = childDoc.getElementById('root')!
    Object.defineProperty(rootEl, 'scrollHeight', { configurable: true, value: 260 })
    const dlg = childDoc.getElementById('confirm-dlg')!
    dlg.setAttribute('open', '')
    Object.defineProperty(dlg, 'scrollHeight', { configurable: true, value: 1200 })
    postedMessages.length = 0
    hbsUi.reportHeight()
    expect(postedMessages.find((m) => m.type === 'ui:resize')).toEqual({ channel: 'hbs:gen-ui', type: 'ui:resize', height: 560 })
  })

  it('routes panel GenUiSlot draft and close requests to custom host callbacks instead of main chat composer', async () => {
    ;(window as { workbench?: unknown }).workbench = {
      getLocalePreference: async () => 'zh-CN',
      genUiOpenDocument: vi.fn(async ({ bundleDigest }: { bundleDigest: string }) => ({ ok: true, value: { bundleAvailable: true, token: `u${bundleDigest.slice(0, 16)}`, url: `hbs-gen-ui://u${bundleDigest.slice(0, 16)}/index.html` } })),
      genUiReadState: vi.fn(async () => ({ ok: true, value: { uiState: null, modelSummary: null, updatedAt: null } })),
      genUiMcpReadInitialFeed: vi.fn(async () => ({ ok: true, value: null })),
    }
    const receivedInsertions: ComposerInsertion[] = []
    const stopInsertions = receiveComposerInsertions((item) => receivedInsertions.push(item), { scope: 'main', sessionId: 'sess-ui-1' })
    const onNativeDraft = vi.fn(), onMcpDraft = vi.fn(), onMcpClose = vi.fn()
    const mcpArtifact: ChatDeliveredUiArtifact = {
      artifactId: 'ui-mcp-panel', revision: 1, bundleDigest: 'c'.repeat(64), entry: 'index.html',
      title: 'MCP 交互应用', summaryText: '初始状态', preferredLayout: 'inline', bridgeProtocol: 'mcp-apps',
      mcpApp: { serverId: 'srv-1', serverName: 'Demo MCP', toolName: 'demo_view', resourceUri: 'ui://demo/view' },
    }
    try {
      await act(async () => root.render(
        <I18nProvider><ThemeProvider><GenUiInstanceHost />
          <div data-testid="native-overlay"><GenUiSlot sessionId="sess-ui-1" messageId="msg-native" artifact={SAMPLE_ARTIFACT} mode="panel" active priority={10} onDraftAction={onNativeDraft} /></div>
          <div data-testid="mcp-overlay"><GenUiSlot sessionId="sess-ui-1" messageId="msg-mcp" artifact={mcpArtifact} mode="panel" active priority={10} onDraftAction={onMcpDraft} onRequestClose={onMcpClose} /></div>
        </ThemeProvider></I18nProvider>,
      ))
      await flushAsync()

      const nativeIframe = container.querySelector<HTMLIFrameElement>('[data-testid="native-overlay"] iframe')!
      await act(async () => {
        fromIframe(nativeIframe, { channel: 'hbs:gen-ui', type: 'ui:ready' })
        fromIframe(nativeIframe, { channel: 'hbs:gen-ui', type: 'ui:draft-action', mode: 'fill_prompt', summaryText: '年化 9%', promptText: '按年化 9% 重新测算', label: '定投收益模拟器' })
      })
      expect(onNativeDraft).toHaveBeenCalledWith({ mode: 'fill_prompt', summaryText: '年化 9%', promptText: '按年化 9% 重新测算', label: '定投收益模拟器' })
      expect(receivedInsertions).toHaveLength(0)

      const mcpIframe = container.querySelector<HTMLIFrameElement>('[data-testid="mcp-overlay"] iframe')!
      await act(async () => {
        fromIframe(mcpIframe, { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'demo', version: '1.0' } } })
        await Promise.resolve()
        fromIframe(mcpIframe, { jsonrpc: '2.0', id: 2, method: 'ui/message', params: { content: [{ type: 'text', text: '把当前筛选条件带回秘书对话' }] } })
        fromIframe(mcpIframe, { jsonrpc: '2.0', id: 3, method: 'ui/request-display-mode', params: { mode: 'inline' } })
        await Promise.resolve()
      })
      expect(onMcpDraft).toHaveBeenCalledWith({ mode: 'fill_prompt', summaryText: '把当前筛选条件带回秘书对话', promptText: '把当前筛选条件带回秘书对话' })
      expect(onMcpClose).toHaveBeenCalledTimes(1)
      expect(receivedInsertions).toHaveLength(0)
    } finally { stopInsertions() }
  })
})

describe('PrototypeImageEditor on the converted composer', () => {
  const noop = () => undefined
  let sequence = 0
  class FakeImage { naturalWidth = 1280; naturalHeight = 800; onload: (() => void) | null = null; onerror: (() => void) | null = null; set src(_value: string) { setTimeout(() => this.onload?.(), 0) } }

  let container: HTMLDivElement, root: Root, sessionId: string
  const drawn: string[] = []

  beforeEach(() => {
    sessionId = `image-editor-${++sequence}`
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 0))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
    vi.stubGlobal('Image', FakeImage)
    drawn.length = 0
    const context = new Proxy({}, {
      get: (_target, key) => key === 'measureText' ? () => ({ width: 10 }) : key === 'getImageData' ? () => ({ width: 1, height: 1, data: new Uint8ClampedArray(4) }) : (...args: unknown[]) => { drawn.push(`${String(key)}:${args.length}`) },
      set: () => true,
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => context as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => 'data:image/png;base64,QUJD')
    Object.values(editorMocks).forEach((mock) => mock.mockReset())
    editorMocks.send.mockResolvedValue({ ok: true, value: { sessionId, messageId: 'accepted' } })
    editorMocks.sendRich.mockResolvedValue(undefined)
    editorMocks.catalog.mockResolvedValue({ roots: { profileRoot: 'F:/profile', workspaceRoot: null }, assets: [], errors: [] })
    const selection = { schemaVersion: 1, sessionId, profileId: ':workspace', approvalPolicy: 'on-request', approvalReviewer: 'user', modeId: 'request', revision: 1, source: 'session-metadata' }
    editorMocks.readPermission.mockResolvedValue({ ok: true, selection, catalogDigest: 'sha256:a', catalogGeneration: 1, profiles: [] })
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {},
      getHbsSessionPermissionProfile: editorMocks.readPermission, getHbsDefaultPermissionProfile: editorMocks.readPermission,
      requestHbsSessionPermissionProfileChange: editorMocks.permission, setHbsDefaultPermissionProfile: noop, listAssetManifests: editorMocks.catalog,
    })
    localStorage.clear()
    useWorkbenchStore.setState({
      ...initialState, currentSessionId: sessionId, connectionStatus: 'connected',
      selectedModel: 'native::model-a', selectedBackendType: 'native_agent',
      availableModels: [{ id: 'native::model-a', name: 'Model A', modelId: 'model-a', provider: 'openai', providerId: 'channel-a', channelName: 'Provider A', channelType: 'api', backendType: 'native_agent', available: true }],
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)) })
  async function waitFor<T>(probe: () => T | null | undefined): Promise<T> {
    for (let round = 0; round < 80; round += 1) { const value = probe(); if (value) return value; await tick() }
    throw new Error('timed out waiting')
  }
  async function render() {
    await act(async () => root.render(
      <I18nProvider><PrototypeUiProvider><NativeSurfaceVisibilityProvider visible>
        <PrototypeComposer onCommand={editorMocks.command} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={noop} />
      </NativeSurfaceVisibilityProvider></PrototypeUiProvider></I18nProvider>,
    ))
  }
  async function click(selector: string, scope: ParentNode = document) {
    const element = scope.querySelector<HTMLElement>(selector)
    expect(element, selector).not.toBeNull()
    await act(async () => element!.click()); await tick()
  }
  const button = (text: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent === text) ?? null
  const dialog = () => document.querySelector<HTMLElement>('[data-screen-label="图片编辑器"]')
  const canvas = () => dialog()!.querySelector('canvas')!
  async function drag(x1: number, y1: number, x2: number, y2: number) {
    await act(async () => {
      canvas().dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x1, clientY: y1 }))
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: x2, clientY: y2 }))
      document.dispatchEvent(new MouseEvent('mouseup', { clientX: x2, clientY: y2 }))
    })
    await tick()
  }
  async function key(value: string, init: KeyboardEventInit = {}) {
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...init })) })
    await tick()
  }
  async function seedImage() {
    await act(async () => { insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: 'shot.png', content: 'AA==', mimeType: 'image/png' } }) })
    await tick()
  }
  async function openFromDrawer() {
    await click('[aria-label="编辑"]', container)
    await waitFor(() => dialog()?.querySelector('canvas'))
    expect(container.querySelector('[aria-label="关闭清单"]')).toBeNull()
  }
  const typeInto = async (input: HTMLInputElement, value: string) => {
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
  }
  const enter = async (input: HTMLInputElement) => {
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) }); await tick()
  }
  const status = () => dialog()!.textContent ?? ''
  const attachment = () => useWorkbenchStore.getState().pendingAttachments[0]
  const lastToast = () => useWorkbenchStore.getState().toasts.at(-1)?.message

  it('burns arrows and pins into the attachment, turns pins into anchored annotations, and reset restores the original', async () => {
    await render(); await seedImage()
    expect(container.querySelector('[aria-label="编辑图片"]')).toBeNull()
    await openFromDrawer()
    expect(status()).toContain('1280 × 800'); expect(status()).toContain('还没有标注')
    await drag(10, 10, 100, 100)
    expect(status()).toContain('已标注 1 处')
    await click('[aria-label="评论"]', dialog()!)
    await drag(200, 200, 200, 200)
    const input = document.querySelector<HTMLInputElement>('[data-screen-label="图片钉评论"] input[aria-label="添加批注"]')!
    await typeInto(input, '看这里'); await enter(input)
    expect(document.querySelector('[data-screen-label="图片钉评论"]')).toBeNull()
    expect(status()).toContain('已标注 2 处')
    await click('[aria-label="保存"]', dialog()!)
    expect(dialog()).toBeNull()
    expect(attachment()).toMatchObject({ name: 'shot.png', content: 'QUJD', mimeType: 'image/png', preview: 'data:image/png;base64,QUJD', size: 3 })
    expect(lastToast()).toBeUndefined()
    expect(drawn.some((call) => call.startsWith('arc:'))).toBe(true)
    expect(container.textContent).toContain('1 条批注')
    await click('[title="批注"]', container)
    expect(container.textContent).toContain('批注 · shot.png')
    expect(container.textContent).toMatch(/#1 · (左上|上|左|中) · \d+%, \d+%/u)
    expect(container.textContent).toContain('看这里')
    await click('[aria-label="关闭清单"]', container)
    await openFromDrawer()
    expect(status()).toContain('已标注 2 处')
    await act(async () => button('重置', dialog()!)!.click())
    expect(status()).toContain('丢掉全部标注？')
    await act(async () => button('确认', dialog()!)!.click())
    expect(status()).toContain('还没有标注')
    expect(lastToast()).toBe('已回到原图 · 标注全部丢掉')
    await click('[aria-label="保存"]', dialog()!)
    expect(attachment()).toMatchObject({ content: 'AA==', mimeType: 'image/png', size: 1 })
    expect(container.textContent).not.toContain('1 条批注')
  })

  it('crops with the ratio lock and keeps the drawing that stays inside the box', async () => {
    await render(); await seedImage(); await openFromDrawer()
    await drag(10, 10, 60, 60); await drag(400, 400, 600, 500)
    expect(status()).toContain('已标注 2 处')
    await click('[aria-label="裁剪"]', dialog()!)
    expect(dialog()!.querySelector('[aria-label="确认裁剪"]')).not.toBeNull()
    await act(async () => button('16:9', dialog()!)!.click())
    const scale = canvas().width / 1280
    await drag(canvas().width, Math.round(720 * scale), 300, 200)
    await key('Enter')
    const height = 200 / scale
    expect(status()).toContain(`${Math.round(height * 16 / 9)} × ${Math.round(height)} · 已标注 1 处`)
    expect(lastToast()).toBe('已裁剪 · 1 处标注在框外，已丢掉')
    await key('Escape')
    expect(dialog()).toBeNull(); expect(attachment()).toMatchObject({ content: 'AA==' })
  })

  it('keeps the card height across tools, writes text in place with three sizes, and re-opens it on double-click', async () => {
    await render(); await seedImage(); await openFromDrawer()
    const height = dialog()!.style.height
    const bar = () => dialog()!.querySelector<HTMLElement>('[data-screen-label="图片编辑器二级工具条"]')!
    await click('[aria-label="评论"]', dialog()!)
    expect(dialog()!.style.height).toBe(height)
    expect(bar().textContent).toContain('点图上任意处钉一条评论')
    expect(bar().querySelector('[aria-label="颜色"]')).toBeNull()
    await click('[aria-label="文字"]', dialog()!)
    expect(dialog()!.style.height).toBe(height)
    expect(bar().querySelector('[role="radiogroup"][aria-label="字号"]')).not.toBeNull()
    await drag(100, 100, 100, 100)
    const input = dialog()!.querySelector<HTMLInputElement>('input[aria-label="标注文字"]')!
    await typeInto(input, '测试')
    await act(async () => button('大', dialog()!)!.click()); await tick()
    expect(input.style.fontSize).toBe(`${Math.round(Math.max(10, 22 * 2 * (canvas().width / 1280)))}px`)
    await enter(input)
    expect(status()).toContain('已标注 1 处')
    expect(button('改文字', dialog()!)).not.toBeNull()
    await act(async () => { canvas().dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 104, clientY: 104, detail: 2 })) })
    await tick()
    const again = dialog()!.querySelector<HTMLInputElement>('input[aria-label="标注文字"]')!
    expect(again.value).toBe('测试'); expect(status()).toContain('还没有标注')
    await enter(again)
    expect(status()).toContain('已标注 1 处')
    expect(JSON.parse(localStorage.getItem('hbs-img-edit-tool')!)).toMatchObject({ tool: '文字', tiS: 22 })
  })

  it('carries pin attachments into the draft with annotationIds, preserves multi-file batches, and deletes them with the pin', async () => {
    await render(); await seedImage(); await openFromDrawer()
    await click('[aria-label="评论"]', dialog()!); await drag(200, 200, 200, 200)
    const compose = () => document.querySelector<HTMLElement>('[data-screen-label="图片钉评论"]')
    expect(compose()!.querySelector('[aria-label="删掉这条评论"]')).toBeNull()
    const picker = compose()!.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(picker, 'files', { configurable: true, value: [new File(['hello'], 'ref.txt', { type: 'text/plain' })] })
    await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })) })
    await waitFor(() => compose()?.textContent?.includes('ref.txt') ? true : null)
    const note = compose()!.querySelector<HTMLInputElement>('input[aria-label="添加批注"]')!
    await typeInto(note, '看这里'); await enter(note)
    await click('[aria-label="保存"]', dialog()!)
    const imageId = attachment().id
    const pending = useWorkbenchStore.getState().pendingAttachments
    expect(pending).toHaveLength(2)
    expect(pending[1]).toMatchObject({ name: 'ref.txt', type: 'file', content: 'aGVsbG8=', mimeType: 'text/plain', size: 5, annotationIds: [`ia-${imageId}:1`] })
    expect(container.textContent).toContain('1 条批注'); expect(container.textContent).not.toContain('1 个文件')
    await click('[title="批注"]', container)
    expect(container.querySelector('[data-sc-name="鸿宝书 文件图标"]')).not.toBeNull()
    await click('[aria-label="关闭清单"]', container)

    await openFromDrawer(); await drag(200, 200, 200, 200)
    expect(compose()!.querySelector<HTMLInputElement>('input[aria-label="添加批注"]')!.value).toBe('看这里')
    expect(compose()!.textContent).toContain('ref.txt')
    await click('[aria-label="删掉这条评论"]', compose()!)
    await click('[aria-label="保存"]', dialog()!)
    expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(1)

    // Batch of 32 pin attachments preserved
    await openFromDrawer(); await click('[aria-label="评论"]', dialog()!); await drag(200, 200, 200, 200)
    const batchPicker = compose()!.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(batchPicker, 'files', { configurable: true, value: Array.from({ length: 32 }, (_, i) => new File(['safe'], `ref-${i}.txt`, { type: 'text/plain' })) })
    await act(async () => { batchPicker.dispatchEvent(new Event('change', { bubbles: true })) })
    await waitFor(() => compose()?.textContent?.includes('ref-31.txt'))
    await enter(compose()!.querySelector<HTMLInputElement>('input[aria-label="添加批注"]')!)
    await click('[aria-label="保存"]', dialog()!)
    expect(useWorkbenchStore.getState().pendingAttachments.map((item) => item.name)).toEqual(['shot.png', ...Array.from({ length: 32 }, (_, i) => `ref-${i}.txt`)])
  })

  it('opens the editor for ＋ menu picks, supports stroke slider/eraser/dock handle, and leaves pasted images closed', async () => {
    await render()
    await click('[aria-label="添加到这条消息"]', container)
    await act(async () => button('截图或图片')!.click())
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(picker, 'files', { configurable: true, value: [new File([new Uint8Array([137, 80, 78, 71])], 'capture.png', { type: 'image/png' })] })
    await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })) })
    await waitFor(() => dialog()?.querySelector('canvas'))
    expect(attachment()).toMatchObject({ name: 'capture.png' })

    // Stroke slider, eraser with undo restore, and keyboard-draggable floating toolbar handle
    const slider = dialog()!.querySelector<HTMLInputElement>('input[type="range"].hbs-stage-range')!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '5'); slider.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(slider.value).toBe('5')
    await drag(20, 20, 140, 140)
    expect(status()).toContain('已标注 1 处')
    await click('[aria-label="橡皮擦"]', dialog()!)
    await drag(80, 80, 82, 82)
    expect(status()).toContain('还没有标注')
    await key('z', { ctrlKey: true })
    expect(status()).toContain('已标注 1 处')
    const grip = dialog()!.querySelector<HTMLButtonElement>('button.hbs-media-dock__grip')!
    grip.focus()
    await act(async () => { grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) })
    expect(dialog()!.querySelector('.hbs-media-dock-shell--free')).not.toBeNull()
    await act(async () => grip.click())
    expect(dialog()!.querySelector('.hbs-media-dock-shell--free')).toBeNull()

    await key('Escape')
    expect(dialog()).toBeNull()
    await seedImage()
    expect(dialog()).toBeNull()
    expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(2)
  })

  it('edits pending images in-place inside the media lightbox with HiDPI canvas and interactive DOM pins', async () => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 })
    await render(); await seedImage()

    // In-place lightbox preview -> HiDPI edit -> interactive DOM pin -> Escape stack
    await click('[aria-label="shot.png"]', container)
    const lightbox = () => document.querySelector<HTMLElement>('[data-screen-label="待发媒体预览"]')
    await waitFor(() => lightbox())
    const previewImg = lightbox()!.querySelector<HTMLImageElement>('img.hbs-media-lightbox__image')!
    Object.defineProperties(previewImg, { naturalWidth: { configurable: true, value: 1280 }, naturalHeight: { configurable: true, value: 800 }, complete: { configurable: true, value: true } })
    await act(async () => previewImg.dispatchEvent(new Event('load')))
    const previewCssWidth = previewImg.style.width, previewCssHeight = previewImg.style.height

    await act(async () => button('添加评论', lightbox()!)!.click())
    const stageCanvas = await waitFor(() => lightbox()?.querySelector<HTMLCanvasElement>('canvas.hbs-media-lightbox__canvas'))
    expect(dialog()).toBeNull()
    expect(lightbox()?.getAttribute('data-stage-mode')).toBe('edit')
    expect(stageCanvas.style.width).toBe(previewCssWidth)
    expect(stageCanvas.style.height).toBe(previewCssHeight)
    expect(stageCanvas.width).toBe(Number(stageCanvas.getAttribute('data-logical-width')) * 2)
    expect(stageCanvas.height).toBe(Number(stageCanvas.getAttribute('data-logical-height')) * 2)

    await act(async () => { stageCanvas.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 160, clientY: 160 })); document.dispatchEvent(new MouseEvent('mouseup', { clientX: 160, clientY: 160 })) })
    await tick()
    const pinInput = document.querySelector<HTMLInputElement>('[data-screen-label="图片钉评论"] input[aria-label="添加批注"]')!
    await typeInto(pinInput, '原地批注'); await enter(pinInput)
    await click('[aria-label="保存"]', lightbox()!)
    expect(lightbox()?.getAttribute('data-stage-mode')).toBe('preview')
    const previewPinBtn = lightbox()?.querySelector<HTMLButtonElement>('button.hbs-stage-pin[data-pin-number="1"]')!
    await act(async () => previewPinBtn.click())
    await waitFor(() => document.querySelector('[data-screen-label="图片钉评论"]'))
    expect(document.querySelector<HTMLInputElement>('[data-screen-label="图片钉评论"] input[aria-label="添加批注"]')?.value).toBe('原地批注')
    await key('Escape'); expect(document.querySelector('[data-screen-label="图片钉评论"]')).toBeNull()
    await key('Escape'); expect(lightbox()?.getAttribute('data-stage-mode')).toBe('preview')
    await key('Escape'); expect(lightbox()).toBeNull()
  })

  it('previews composer file attachments with JSON formatting, arrow navigation, and StrictMode async dialog.close() safety', async () => {
    const inputClickSpy = vi.spyOn(HTMLInputElement.prototype, 'click')
    const originalShowModal = HTMLDialogElement.prototype.showModal
    const originalClose = HTMLDialogElement.prototype.close
    HTMLDialogElement.prototype.showModal = function mockShowModal() { this.setAttribute('open', '') }
    HTMLDialogElement.prototype.close = function mockClose() { this.removeAttribute('open'); setTimeout(() => this.dispatchEvent(new Event('close')), 0) }
    try {
      await act(async () => root.render(
        <StrictMode><I18nProvider><PrototypeUiProvider><NativeSurfaceVisibilityProvider visible>
          <PrototypeComposer onCommand={editorMocks.command} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={noop} />
        </NativeSurfaceVisibilityProvider></PrototypeUiProvider></I18nProvider></StrictMode>,
      ))
      await act(async () => {
        insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'first-config.json', content: btoa('{"service":"hbs","port":8080}'), mimeType: 'application/json' } })
        insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'second-readme.md', content: btoa('# Welcome\n\nBody copy.\n'), mimeType: 'text/markdown' } })
      })
      await tick()
      inputClickSpy.mockClear()

      const fileDialog = () => document.querySelector<HTMLElement>('[data-screen-label="待发文件预览"]')
      const brick = [...container.querySelectorAll<HTMLElement>('.hbs-cluster-brick')].find((el) => el.textContent?.includes('first-config'))!
      await act(async () => brick.click())
      await waitFor(() => fileDialog())
      await tick()
      expect(fileDialog()?.hasAttribute('open')).toBe(true)
      expect(fileDialog()?.textContent).toContain('first-config.json')
      expect(fileDialog()?.textContent).toContain('1 / 2')
      expect(fileDialog()?.textContent).not.toContain('发送时原文')
      expect(inputClickSpy).not.toHaveBeenCalled()

      const formatBtn = button('格式化', fileDialog()!)!
      await act(async () => formatBtn.click())
      expect(formatBtn.getAttribute('aria-pressed')).toBe('true')
      expect(fileDialog()?.querySelectorAll('.hbs-file-preview-dialog__code-row').length).toBeGreaterThanOrEqual(4)

      await key('ArrowRight')
      expect(fileDialog()?.textContent).toContain('second-readme.md')
      await act(async () => button('源码', fileDialog()!)!.click())
      expect(fileDialog()?.textContent).toContain('# Welcome')
      await key('ArrowLeft')
      expect(fileDialog()?.textContent).toContain('first-config.json')

      await click('[aria-label="关闭"]', fileDialog()!)
      expect(fileDialog()).toBeNull()

      await act(async () => { brick.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 240 })) })
      await tick()
      const ctxMenu = document.querySelector<HTMLElement>('[data-screen-label="输入器附件右键菜单"]')!
      await act(async () => [...ctxMenu.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.includes('预览'))!.click())
      await waitFor(() => fileDialog())
      await tick()
      expect(fileDialog()?.textContent).toContain('first-config.json')
    } finally {
      HTMLDialogElement.prototype.showModal = originalShowModal
      HTMLDialogElement.prototype.close = originalClose
    }
  })
})
