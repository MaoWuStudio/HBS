// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { HbsFrontendProvider } from '@hongbaoshu/frontend-api/experimental'
import { initialState, useWorkbenchStore } from '@/store'
import { useWorkbenchBridge } from '@/hooks/useWorkbenchBridge'
import { workbenchConnection, projectRendererChatResponseMessage } from '@/app/ipcConnection'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { ThemeProvider } from '@/theme/ThemeProvider'
import { PrototypeChat } from '@/frontends/default/chat/PrototypeChat'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { WorkspaceCollectionsProvider } from '@/frontends/default/shell/WorkspaceCollections'
import { WorkbenchFileActionsProvider } from '@/frontends/default/workbench/WorkbenchFileActions'
import { NativeSurfaceVisibilityProvider } from '@/features/workbench/nativeSurfaceVisibility'
import { ExtensionRegistryProvider } from '@/features/extensions/ExtensionRegistry'
import { usePrototypeWorkbench } from '@/frontends/default/workbench/usePrototypeWorkbench'
import { openAgentTask } from '@/features/agent/useAgentTasks'
import { concurrencyClient, fixtureWorkspace, fixtureHistory, fixtureTasks, setFixtureTasks, installConcurrencyHost, resetHostCounts, hostSnapshot, publishTaskChanges } from './workbench-concurrency-host.fixture'
import '@/styles/variables.css'
import '@/frontends/default/prototype.css'
import '@/frontends/default/shell/SidebarMotion.css'

const noop = () => undefined
const frames = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
installConcurrencyHost()
// Feed typed protocol messages at the existing transport's callback. Startup,
// Provider transport and database hydration are outside this renderer benchmark.
workbenchConnection.connect = noop
workbenchConnection.disconnect = noop
useWorkbenchStore.setState({ hydrateSessionIndex: async () => undefined })
const root = createRoot(document.getElementById('root')!)
let work: Record<string, number> = {}, notifications = 0, flushMs = 0
let bodyStyleReads = 0, environmentMessages = 0
const computedStyle = window.getComputedStyle.bind(window)
window.getComputedStyle = (element, pseudoElement) => { if (element === document.body) bodyStyleReads++; return computedStyle(element, pseudoElement) }
window.addEventListener('message', event => { if (event.data?.fixtureEnvironmentReceived === true && [...document.querySelectorAll('iframe')].some(frame => frame.contentWindow === event.source)) environmentMessages++ })
function count(name: string) { work[name] = (work[name] ?? 0) + 1 }
Object.assign(globalThis, {
  __hbsBenchmarkWork(name: string, tailId?: string) {
    count(name)
    if (tailId?.startsWith('child-')) count('childProjection')
  },
  __hbsBenchmarkSpan(name: string, duration: number) {
    count(name)
    flushMs += duration
  },
})
useWorkbenchStore.subscribe(() => { notifications++ })
let pending: { action: string; type: 'input' | 'click' } | null = null
let done = Promise.resolve()
let complete: () => void = noop
let observing = false, frameGaps: number[] = [], previousFrame = 0
let longTasks: { startTime: number; duration: number }[] = []
type Sample = { action: string; dispatchMs: number; eventToTwoFramesMs: number; notifications: number; work: Record<string, number> }
const samples: Sample[] = []
if (PerformanceObserver.supportedEntryTypes.includes('longtask')) new PerformanceObserver(list => { if (observing) longTasks.push(...list.getEntries().map(({ startTime, duration }) => ({ startTime, duration }))) }).observe({ type: 'longtask' })
function frame(at: number) { if (observing && previousFrame) frameGaps.push(at - previousFrame); previousFrame = at; requestAnimationFrame(frame) }
requestAnimationFrame(frame)
function begin(action: string, start: number, before: Record<string, number>, beforeNotifications: number) {
  queueMicrotask(() => { const dispatchMs = performance.now() - start; void frames().then(() => {
    samples.push({ action, dispatchMs, eventToTwoFramesMs: performance.now() - start, notifications: notifications - beforeNotifications, work: Object.fromEntries(Object.entries(work).map(([key, value]) => [key, value - (before[key] ?? 0)])) }); complete()
  }) })
}
for (const type of ['input', 'click'] as const) {
  const starts = new WeakMap<Event, { action: string; start: number; work: Record<string, number>; notifications: number }>()
  document.addEventListener(type, event => { if (pending?.type === type) { starts.set(event, { action: pending.action, start: performance.now(), work: { ...work }, notifications }); pending = null } }, true)
  document.addEventListener(type, event => { const item = starts.get(event); if (item) begin(item.action, item.start, item.work, item.notifications) })
}
function messagesFor(session: string, rounds: number): ChatMessage[] {
  const started = Date.now() - rounds * 2000
  return Array.from({ length: rounds }, (_, i) => [
    { id: `${session}-u${i}`, role: 'user' as const, content: `第 ${i + 1} 轮：检查并发工作，保留历史与输入。`, timestamp: started + i * 2000, historySequence: i * 2 + 1, isComplete: true },
    { id: `${session}-a${i}`, role: 'assistant' as const, content: `第 ${i + 1} 轮结果。\n\n- 保留会话内容。\n- 测量真实组件。\n\n\`\`\`ts\nconst revision = ${i};\n\`\`\`\n\n| 检查 | 状态 |\n| --- | --- |\n| 并发 | 进行中 |`, timestamp: started + i * 2000 + 1, historySequence: i * 2 + 2, isComplete: i !== rounds - 1 },
  ]).flat()
}
function Fixture() {
  useWorkbenchBridge()
  const [sidebarWidth, setSidebarWidth] = useState(220)
  const [composer, setComposer] = useState<Parameters<typeof usePrototypeWorkbench>[0]['composerOptions']>()
  const pane = usePrototypeWorkbench({ sidebarWidth, setSidebarWidth, onQuickOpen: noop, composerOptions: composer })
  useEffect(() => { document.documentElement.dataset.fixtureMounted = '1'; return () => { delete document.documentElement.dataset.fixtureMounted } }, [])
  return <><div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
    <nav style={{ width: 46, flex: 'none', background: 'var(--surface-2)' }} aria-label="合成操作轨">
      {['session', 'files', 'tasks'].map(surface => <button key={surface} onClick={() => useWorkbenchStore.getState().openWorkbenchSurface(surface as 'session', { placement: 'docked' })}>{surface}</button>)}
    </nav><section style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }} data-fixture-main>
      <PrototypeChat visible={!pane.expanded} onQuickOpen={noop} onSessionMenu={noop} onWorkspaceMenu={noop} onComposerOptions={setComposer} />
    </section>{pane.dock}{pane.expanded}</div>{pane.floating}</>
}
let config = { rounds: 128, background: 1, tabs: 0 }, sequence = 0
let traffic: ReturnType<typeof setInterval> | undefined
let injectedEvents = 0, injectedCharacters = 0
function emit(sessionId: string, content: string, complete: boolean) {
  const messages = useWorkbenchStore.getState().messagesBySession[sessionId] ?? []
  const tail = messages.at(-1)
  if (!tail) throw new Error(`Missing fixture tail for ${sessionId}`)
  injectedEvents++; injectedCharacters += content.length
  const history = fixtureHistory.get(sessionId)
  const last = history?.at(-1)
  if (!history || last?.id !== tail.id) throw new Error(`Unexpected target for ${sessionId}`)
  history[history.length - 1] = { ...last, content: last.content + content, isComplete: complete }
  workbenchConnection.onMessage?.(projectRendererChatResponseMessage({ type: 'response', sessionId, continuationMessageId: tail.id, content, isComplete: complete, timestamp: Date.now() }))
}
// The real bridge paces active and background sessions independently. Observe
// the committed tails, including punctuation and any earlier deltas, before
// measuring the next batch. The original history arrays belong to the store.
function waitForStream(sessionIds: string[]) {
  const targets = sessionIds.map(id => ({ id, expected: fixtureHistory.get(id)!.at(-1)! }))
  return new Promise<void>((resolve, reject) => {
    const watchdog = window.setTimeout(() => {
      unsubscribe()
      const state = useWorkbenchStore.getState()
      reject(new Error('Stream did not settle: ' + JSON.stringify(targets.map(({ id, expected }) => {
        const actual = state.messagesBySession[id]?.at(-1)
        return { id, message: actual?.id, expected: expected.content.length, length: actual?.content.length, complete: actual?.isComplete }
      }))))
    }, 30_000)
    const check = () => {
      const { messagesBySession } = useWorkbenchStore.getState()
      if (targets.every(({ id, expected }) => {
        const tail = messagesBySession[id]?.at(-1)
        return tail?.id === expected.id && tail.content === expected.content && tail.isComplete === expected.isComplete
      })) {
        window.clearTimeout(watchdog)
        unsubscribe()
        resolve()
      }
    }
    const unsubscribe = useWorkbenchStore.subscribe(check)
    check()
  })
}
const api = {
  async mount(next: typeof config, empty = false) {
    clearInterval(traffic)
    root.render(null); await frames(); await pause(80)
    config = next; sequence = 0; fixtureHistory.clear()
    const ids = empty ? [] : ['main-0', 'main-1', ...Array.from({ length: next.background }, (_, i) => `child-${i}`)]
    const histories = Object.fromEntries(ids.map(id => {
      const messages = messagesFor(id, next.rounds)
      // A live assistant tail is renderer-only until the durable commit.
      // Giving it a history sequence permits legitimate cache eviction on completion.
      delete messages[messages.length - 1].historySequence
      fixtureHistory.set(id, messages.slice())
      return [id, messages]
    }))
    setFixtureTasks(ids.filter(id => id.startsWith('child')).map((id, index) => ({ id: `task-${index}`, rootSessionId: 'main-0', parentSessionId: 'main-0', parentTurnId: 'turn-0', spawnCallId: `spawn-${index}`, childSessionId: id, title: `合成子任务 ${index}`, prompt: '检查合成任务', provider: 'fixture', createdAt: 1, updatedAt: 1, revision: 1, queuePaused: false, executions: [{ id: `execution-${index}`, requestId: `request-${index}`, prompt: '检查合成任务', status: 'running', createdAt: 1, startedAt: Date.now() }] })))
    const sessions = ids.map(id => ({ id, title: id, createdAt: 1, updatedAt: 1, messageCount: histories[id].length, workspacePath: fixtureWorkspace.path }))
    useWorkbenchStore.setState({ ...initialState, hydrateSessionIndex: async () => undefined, currentSessionId: empty ? null : 'main-0', connectionStatus: 'connected', currentWorkspace: fixtureWorkspace, workspaces: [fixtureWorkspace], sessions,
      messages: histories['main-0'] ?? [], messagesBySession: histories,
      messageHistoryBySession: Object.fromEntries(ids.map(id => [id, { hasMore: false, loading: false, oldestMessageId: histories[id][0].id, historyRevision: 1 }])),
      selectedModel: 'native::benchmark-model', selectedBackendType: 'native_agent', availableModels: [{ id: 'native::benchmark-model', name: 'Benchmark model', modelId: 'benchmark-model', provider: 'openai', providerId: 'fixture', channelName: 'Local fixture', channelType: 'api', backendType: 'native_agent', available: true }],
      workbenchPanel: empty ? initialState.workbenchPanel : { ...initialState.workbenchPanel, open: true, activeSurface: 'session', sessionId: 'child-0', tabs: ['session', 'files', 'tasks'], dockWidth: 440 },
    })
    root.render(<MemoryRouter><HbsFrontendProvider client={concurrencyClient}><NativeSurfaceVisibilityProvider visible><ThemeProvider><PrototypeUiProvider><WorkspaceCollectionsProvider><WorkbenchFileActionsProvider><ExtensionRegistryProvider><Fixture /></ExtensionRegistryProvider></WorkbenchFileActionsProvider></WorkspaceCollectionsProvider></PrototypeUiProvider></ThemeProvider></NativeSurfaceVisibilityProvider></HbsFrontendProvider></MemoryRouter>)
    if (empty) {
      await frames()
      return api.snapshot()
    }
    await pause(400); await frames()
    await api.openTabs(next.tabs)
    await api.panel('session')
    resetHostCounts(); work = {}; notifications = 0
    return api.snapshot()
  },
  arm(action: string, type: 'input' | 'click') { done = new Promise<void>(resolve => { complete = resolve }); pending = { action, type } },
  waitSample: () => done,
  start() { samples.length = 0; work = {}; notifications = 0; longTasks = []; frameGaps = []; previousFrame = 0; observing = true; resetHostCounts() },
  async stop() { await frames(); observing = false; return { samples: [...samples], frameGaps, longTasks, snapshot: api.snapshot() } },
  async stream() {
    sequence++; const start = performance.now(), before = { ...work }, beforeNotifications = notifications, beforeFlushMs = flushMs
    const sessionIds = ['main-0', ...Array.from({ length: config.background }, (_, i) => `child-${i}`)]
    for (const id of sessionIds) emit(id, ` 更新${sequence}。`, false)
    const injectionMs = performance.now() - start
    await waitForStream(sessionIds)
    await frames()
    samples.push({ action: 'stream-batch', dispatchMs: injectionMs + flushMs - beforeFlushMs, eventToTwoFramesMs: performance.now() - start, notifications: notifications - beforeNotifications, work: Object.fromEntries(Object.entries(work).map(([key, value]) => [key, value - (before[key] ?? 0)])) })
  },
  startTraffic() {
    clearInterval(traffic)
    traffic = setInterval(() => { sequence++; for (const id of ['main-0', ...Array.from({ length: config.background }, (_, i) => `child-${i}`)]) emit(id, ` 持续${sequence}。`, false) }, 20)
  },
  async stopTraffic() {
    clearInterval(traffic)
    traffic = undefined
    await waitForStream(['main-0', ...Array.from({ length: config.background }, (_, i) => `child-${i}`)])
    await frames()
  },
  async burst() {
    const start = performance.now(), before = { ...work }, beforeNotifications = notifications
    for (let i = 0; i < config.background; i++) emit(`child-${i}`, `\n\n${'非流式完整结果。'.repeat(1000)}`, true)
    await waitForStream(Array.from({ length: config.background }, (_, i) => `child-${i}`))
    done = new Promise<void>(resolve => { complete = resolve }); begin('completion-burst', start, before, beforeNotifications); await done
  },
  async nonStreaming() {
    // The preceding terminal burst ended each stream. New complete responses use
    // messageId without continuationMessageId, exercising the non-stream branch.
    const start = performance.now(), before = { ...work }, beforeNotifications = notifications
    const ids: { sessionId: string; messageId: string; content: string }[] = []
    for (let index = 0; index < config.background; index++) {
      const sessionId = `child-${index}`, messageId = `${sessionId}-nonstream-${++sequence}`
      const content = `非流式独立回答 ${sequence}。\n\n${'完整结果一次抵达。'.repeat(1000)}`
      const history = fixtureHistory.get(sessionId) ?? []
      fixtureHistory.set(sessionId, [...history, { id: messageId, role: 'assistant', content, timestamp: Date.now(), historySequence: history.length + 1, isComplete: true }])
      ids.push({ sessionId, messageId, content })
      injectedEvents++; injectedCharacters += content.length
      workbenchConnection.onMessage?.(projectRendererChatResponseMessage({ type: 'response', sessionId, messageId, content, isComplete: true, timestamp: Date.now() }))
    }
    done = new Promise<void>(resolve => { complete = resolve }); begin('non-stream-response', start, before, beforeNotifications); await done
    const state = useWorkbenchStore.getState()
    if (!ids.every(({ sessionId, messageId, content }) => state.messagesBySession[sessionId]?.some(message => message.id === messageId && message.content === content))) throw new Error('A non-stream response was lost or truncated')
  },
  async panel(surface: 'session' | 'files' | 'tasks') { useWorkbenchStore.getState().openWorkbenchSurface(surface, { placement: 'docked' }); await pause(100); await frames() },
  async hidden(value: boolean) { useWorkbenchStore.getState().setWorkbenchPanelOpen(!value); await frames() },
  async switchSession(index: number) { const start = performance.now(), before = { ...work }, beforeNotifications = notifications; await useWorkbenchStore.getState().switchSession(`main-${index % 2}`); done = new Promise<void>(resolve => { complete = resolve }); begin('session-switch', start, before, beforeNotifications); await done },
  async coldSwitch(index: number) {
    const id = `main-${index % 2}`
    if (useWorkbenchStore.getState().currentSessionId === id) { await useWorkbenchStore.getState().switchSession(`main-${(index + 1) % 2}`); await frames() }
    // Explicitly simulate a cache eviction without changing the fixture's durable
    // history; this measures the existing reload/render path, not a new policy.
    useWorkbenchStore.setState(state => ({ messagesBySession: Object.fromEntries(Object.entries(state.messagesBySession).filter(([key]) => key !== id)), messageHistoryBySession: Object.fromEntries(Object.entries(state.messageHistoryBySession).filter(([key]) => key !== id)) }))
    const start = performance.now(), before = { ...work }, beforeNotifications = notifications
    await useWorkbenchStore.getState().switchSession(id)
    done = new Promise<void>(resolve => { complete = resolve }); begin('cold-session-switch', start, before, beforeNotifications); await done
    if (!useWorkbenchStore.getState().messages.length) throw new Error('Cold session did not restore its first history page')
  },
  async openTabs(count: number) {
    for (let index = 0; index < count; index++) useWorkbenchStore.getState().openWorkbenchSurface(`extension:fixture-${index}`, { extensionView: { instanceId: `fixture-${index}`, extensionId: 'concurrency-fixture', appId: 'preview', title: `预览 ${index}`, sessionId: 'main-0', workspaceId: fixtureWorkspace.id } })
    await pause(250); await frames()
  },
  async closeTabs() { for (const surface of [...useWorkbenchStore.getState().workbenchPanel.tabs]) if (surface.startsWith('extension:')) useWorkbenchStore.getState().closeWorkbenchSurface(surface); await pause(100); await frames() },
  async file(index: number) { useWorkbenchStore.getState().openWorkbenchSurface('files', { path: `fixture-${index % 15}.md`, workspacePath: fixtureWorkspace.path, placement: 'docked' }); await pause(100); await frames() },
  async task() { openAgentTask(fixtureTasks[0]); await pause(100); await frames() },
  taskGeometry() {
    const scroll = document.querySelector<HTMLElement>('[data-screen-label="子任务记录"]')
    const transcript = scroll?.querySelector<HTMLElement>('.hbs-agent-transcript')
    const viewport = transcript?.querySelector<HTMLElement>('[data-hbs-message-viewport]')
    const rect = (node: Element | null | undefined) => { if (!node) return null; const value = node.getBoundingClientRect(); return { x: value.x, y: value.y, width: value.width, height: value.height, top: value.top, bottom: value.bottom, left: value.left, right: value.right } }
    const bounds = rect(scroll)
    const rows = [...scroll?.querySelectorAll<HTMLElement>('[data-hbs-message-block]') ?? []].map(node => {
      let visibleAncestors = true
      for (let ancestor: HTMLElement | null = node; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor)
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) visibleAncestors = false
      }
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), textRects = []
      for (let text = walker.nextNode(); text && textRects.length < 12; text = walker.nextNode()) {
        if (!text.textContent?.trim()) continue
        const range = document.createRange(); range.selectNodeContents(text)
        for (const item of range.getClientRects()) if (bounds && item.width > 0 && item.height > 0 && item.top < bounds.bottom && item.bottom > bounds.top && item.left < bounds.right && item.right > bounds.left) {
          textRects.push({ text: text.textContent.slice(0, 80), x: item.x, y: item.y, width: item.width, height: item.height })
        }
      }
      return { id: node.dataset.hbsMessageBlock, rect: rect(node)!, text: node.innerText.slice(0, 100), visibleAncestors, visibleTextRects: textRects }
    })
    const intersecting = rows.filter(row => bounds && row.rect.width > 0 && row.rect.height > 0 && row.rect.top < bounds.bottom && row.rect.bottom > bounds.top && row.rect.left < bounds.right && row.rect.right > bounds.left)
    return { scroller: bounds, transcript: rect(transcript), viewport: rect(viewport), scrollTop: scroll?.scrollTop, scrollHeight: scroll?.scrollHeight, rows, intersecting, spacers: [...viewport?.querySelectorAll<HTMLElement>('[aria-hidden="true"]') ?? []].map(node => ({ height: node.style.height, rect: rect(node) })) }
  },
  async taskChanges() { const start = performance.now(), before = { ...work }, beforeNotifications = notifications; publishTaskChanges(); const dispatchMs = performance.now() - start; await pause(100); await frames(); samples.push({ action: 'task-changes', dispatchMs, eventToTwoFramesMs: performance.now() - start, notifications: notifications - beforeNotifications, work: Object.fromEntries(Object.entries(work).map(([key, value]) => [key, value - (before[key] ?? 0)])) }) },
  async environment(changeTheme: boolean) {
    await frames(); const reads = bodyStyleReads, messages = environmentMessages
    if (changeTheme) document.documentElement.style.setProperty('--accent', document.documentElement.style.getPropertyValue('--accent') === '#2580c0' ? '#8a50b0' : '#2580c0')
    else document.body.dataset.fixtureMutation = String(Date.now())
    await pause(70); await frames()
    return { changeTheme, bodyStyleReads: bodyStyleReads - reads, environmentMessages: environmentMessages - messages, frames: document.querySelectorAll('iframe').length }
  },
  async largeBurst() {
    await api.switchSession(0); await api.hidden(true)
    const content = `\n\n\`\`\`typescript\n${'const example = "Preserve the complete generated output and measure parsing/layout without truncation";\n'.repeat(5400)}\`\`\``
    const beforeLength = useWorkbenchStore.getState().messages.at(-1)!.content.length
    const start = performance.now(), before = { ...work }, beforeNotifications = notifications
    emit('main-0', content, true)
    done = new Promise<void>(resolve => { complete = resolve }); begin('large-final-result', start, before, beforeNotifications); await done
    const actual = useWorkbenchStore.getState().messages.at(-1)!.content
    if (actual.length !== beforeLength + content.length || !actual.endsWith(content)) throw new Error('Large result was truncated')
    return { appendedCharacters: content.length, actualCharacters: actual.length, sample: samples.at(-1), snapshot: api.snapshot() }
  },
  async settle() { await pause(120); await frames() },
  snapshot() {
    const state = useWorkbenchStore.getState()
    return { config, notifications, injectedEvents, injectedCharacters, work: { ...work }, host: hostSnapshot(), currentSessionId: state.currentSessionId,
      cachedMessages: Object.fromEntries(Object.entries(state.messagesBySession).map(([id, rows]) => [id, rows.length])),
      sourceCharacters: Object.values(state.messagesBySession).reduce((sum, rows) => sum + rows.reduce((n, row) => n + row.content.length, 0), 0),
      messageRows: document.querySelectorAll('[data-hbs-turn],[data-hbs-reply]').length, elements: document.querySelectorAll('*').length,
      frames: document.querySelectorAll('iframe').length, surfaces: document.querySelectorAll('[data-workbench-persistent-surface]').length,
      drafts: [...document.querySelectorAll('textarea')].map(item => item.value), heapBytes: (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null,
    }
  },
}
Object.assign(window, { workbenchConcurrency: api })
