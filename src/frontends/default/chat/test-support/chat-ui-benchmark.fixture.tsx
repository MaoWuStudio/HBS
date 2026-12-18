// SPDX-License-Identifier: MPL-2.0
import { createRoot } from 'react-dom/client'
import { useEffect } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { HbsFrontendProvider } from '@hongbaoshu/frontend-api/experimental'
import { initialState, useWorkbenchStore } from '@/store'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { ThemeProvider, useTheme } from '@/theme/ThemeProvider'
import { PrototypeChat } from '@/frontends/default/chat/PrototypeChat'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { WorkspaceCollectionsProvider } from '@/frontends/default/shell/WorkspaceCollections'
import { WorkbenchFileActionsProvider } from '@/frontends/default/workbench/WorkbenchFileActions'
import { NativeSurfaceVisibilityProvider } from '@/features/workbench/nativeSurfaceVisibility'
import { benchmarkClient, benchmarkDraftHostStats, installBenchmarkHost } from './chat-ui-benchmark-host.fixture'
import '@/styles/variables.css'
import '@/frontends/default/prototype.css'

const noop = () => undefined
let setBenchmarkTheme: (theme: 'light' | 'dark') => Promise<void> = async () => { throw new Error('Theme is not mounted') }
function BenchmarkThemeControl() {
  const theme = useTheme()
  useEffect(() => { setBenchmarkTheme = theme.setThemePreset }, [theme.setThemePreset])
  return null
}
installBenchmarkHost()
const root = createRoot(document.getElementById('root')!)
const frames = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
type WorkCounts = Record<string, number>
let workCounts: WorkCounts = {}
Object.assign(globalThis, { __hbsBenchmarkWork: (name: string) => { workCounts[name] = (workCounts[name] ?? 0) + 1 } })
const samples: { action: string; eventToTwoFramesMs: number; dispatchMs: number; work: WorkCounts }[] = []
let pending: { action: string; event: 'input' | 'click' } | null = null
let sampleDone: Promise<void> = Promise.resolve()
let completeSample: () => void = noop
let roundCount = 0
let frameGaps: number[] = []
let previousFrame = 0
let observing = false
let longTasks: { startTime: number; duration: number }[] = []

if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
  new PerformanceObserver(list => {
    if (observing) longTasks.push(...list.getEntries().map(({ startTime, duration }) => ({ startTime, duration })))
  }).observe({ type: 'longtask', buffered: false })
}
function frame(timestamp: number) {
  if (observing && previousFrame) frameGaps.push(timestamp - previousFrame)
  previousFrame = timestamp
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)

function beginMeasurement(action: string, start: number, initialWork: WorkCounts) {
  queueMicrotask(() => {
    const dispatchMs = performance.now() - start
    void frames().then(() => {
      const work = Object.fromEntries(Object.entries(workCounts).map(([name, value]) => [name, value - (initialWork[name] ?? 0)]))
      samples.push({ action, eventToTwoFramesMs: performance.now() - start, dispatchMs, work })
      completeSample()
    })
  })
}
for (const eventName of ['input', 'click'] as const) {
  const starts = new WeakMap<Event, { action: string; start: number; work: WorkCounts }>()
  document.addEventListener(eventName, event => {
    if (!pending || pending.event !== eventName) return
    const { action } = pending
    pending = null
    starts.set(event, { action, start: performance.now(), work: { ...workCounts } })
  }, true)
  document.addEventListener(eventName, event => {
    const measured = starts.get(event)
    if (measured) beginMeasurement(measured.action, measured.start, measured.work)
  })
}

export function createBenchmarkMessages(rounds: number): ChatMessage[] {
  const started = Date.now() - rounds * 2000
  return Array.from({ length: rounds }, (_, index) => [
    { id: `user-${index}`, role: 'user' as const, content: `第 ${index + 1} 轮：请检查这一处实现，保留原有交互并解释变化。`, timestamp: started + index * 2000, historySequence: index * 2 + 1, isComplete: true },
    { id: `assistant-${index}`, role: 'assistant' as const, content: `第 ${index + 1} 轮检查结果：保留原文、引用和选择行为。\n\n- 确认输入与历史各自的状态归属。\n- 记录实际验证结果。\n\n\`\`\`typescript\nconst revision = ${index};\nconst next = { ...state, revision };\n\`\`\`\n\n| 项目 | 状态 |\n| --- | --- |\n| 输入 | 已验证 |\n| 历史 | 可继续读取 |\n\n这段合成正文只用于界面性能测量，不访问真实会话。`, timestamp: started + index * 2000 + 1, historySequence: index * 2 + 2, isComplete: true },
  ]).flat()
}

const api = {
  async mount(rounds: number) {
    root.render(null)
    await frames()
    benchmarkDraftHostStats.reads = 0; benchmarkDraftHostStats.writes = 0; benchmarkDraftHostStats.serializedBytes = 0
    roundCount = rounds
    const messages = createBenchmarkMessages(rounds)
    const sessionId = `benchmark-${rounds}`
    useWorkbenchStore.setState({ ...initialState, currentSessionId: sessionId, connectionStatus: 'connected',
      sessions: [{ id: sessionId, title: '合成长会话性能基准', createdAt: 1, updatedAt: 1, messageCount: messages.length }],
      messages, messagesBySession: { [sessionId]: messages }, messageHistoryBySession: { [sessionId]: { hasMore: false, loading: false, oldestMessageId: messages[0]?.id ?? null, historyRevision: 1 } },
      selectedModel: 'native::benchmark-model', selectedBackendType: 'native_agent', availableModels: [{ id: 'native::benchmark-model', name: 'Benchmark model', modelId: 'benchmark-model', provider: 'openai', providerId: 'fixture', channelName: 'Local fixture', channelType: 'api', backendType: 'native_agent', available: true }],
    })
    root.render(<MemoryRouter><HbsFrontendProvider client={benchmarkClient}><NativeSurfaceVisibilityProvider visible><ThemeProvider><BenchmarkThemeControl /><PrototypeUiProvider><WorkspaceCollectionsProvider><WorkbenchFileActionsProvider>
      <div style={{ height: '100%', display: 'flex', minHeight: 0 }}><PrototypeChat visible onQuickOpen={noop} onSessionMenu={noop} onWorkspaceMenu={noop} onComposerOptions={noop} /></div>
    </WorkbenchFileActionsProvider></WorkspaceCollectionsProvider></PrototypeUiProvider></ThemeProvider></NativeSurfaceVisibilityProvider></HbsFrontendProvider></MemoryRouter>)
    await frames()
    await new Promise(resolve => setTimeout(resolve, 250))
    await frames()
    return api.snapshot()
  },
  arm(action: string, event: 'input' | 'click') {
    sampleDone = new Promise(resolve => { completeSample = resolve })
    pending = { action, event }
  },
  waitSample: () => sampleDone,
  async theme(value: 'light' | 'dark') { await setBenchmarkTheme(value); await api.settleViewport() },
  async settleViewport() { for (let index = 0; index < 6; index++) await frames() },
  viewport(messageId?: string) {
    const scroll = document.querySelector<HTMLElement>('[data-hbs-msgscroll]')!
    const bounds = scroll.getBoundingClientRect()
    const rows = [...scroll.querySelectorAll<HTMLElement>('[data-message-id]')]
    const target = messageId ? rows.find(row => row.dataset.messageId === messageId) : rows.find(row => {
      const rect = row.getBoundingClientRect()
      return rect.bottom > bounds.top + 1 && rect.top < bounds.bottom - 1
    })
    return { scrollTop: scroll.scrollTop, bottomGap: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
      messageId: target?.dataset.messageId ?? null, offset: target ? target.getBoundingClientRect().top - bounds.top : null,
      mountedRows: document.querySelectorAll('[data-hbs-turn],[data-hbs-reply]').length, mountedIds: rows.map(row => row.dataset.messageId) }
  },
  async scrollTop() {
    document.querySelector<HTMLElement>('[data-hbs-msgscroll]')!.scrollTop = 0
    await api.settleViewport()
  },
  async jump(messageId: string) {
    useWorkbenchStore.getState().setChatMessageFocus({ messageId, source: 'chat' })
    await api.settleViewport()
  },
  async prepend() {
    const prefix = createBenchmarkMessages(8).map((message, index) => ({ ...message, id: `earlier-${message.id}`, historySequence: index - 16 }))
    useWorkbenchStore.setState(state => {
      const messages = [...prefix, ...state.messages]
      return { messages, messagesBySession: { ...state.messagesBySession, [state.currentSessionId!]: messages } }
    })
    await api.settleViewport()
  },
  async makeLongCode(messageId: string) {
    useWorkbenchStore.setState(state => {
      const messages = state.messages.map(message => message.id === messageId ? { ...message, content: `\`\`\`typescript\n${Array.from({ length: 80 }, (_, index) => `const value${index} = ${index};`).join('\n')}\n\`\`\`` } : message)
      return { messages, messagesBySession: { ...state.messagesBySession, [state.currentSessionId!]: messages } }
    })
    await api.settleViewport()
  },
  async stream() {
    sampleDone = new Promise(resolve => { completeSample = resolve })
    const start = performance.now()
    const initialWork = { ...workCounts }
    useWorkbenchStore.setState(state => {
      const messages = state.messages.slice()
      const last = messages.at(-1)!
      messages[messages.length - 1] = { ...last, content: `${last.content}\n流式追加。`, isComplete: false }
      return { messages, messagesBySession: { ...state.messagesBySession, [state.currentSessionId!]: messages } }
    })
    beginMeasurement('stream', start, initialWork)
    await sampleDone
  },
  startObserving() { samples.length = 0; frameGaps = []; longTasks = []; workCounts = {}; previousFrame = 0; observing = true },
  async stopObserving() { await frames(); observing = false; return { samples: [...samples], frameGaps, longTasks, snapshot: api.snapshot() } },
  snapshot() {
    return { rounds: roundCount, historyMessages: useWorkbenchStore.getState().messages.length,
      messageRows: document.querySelectorAll('[data-hbs-turn],[data-hbs-reply]').length,
      elements: document.querySelectorAll('*').length,
      draft: document.querySelector('textarea')?.value ?? null,
      sourceCharacters: useWorkbenchStore.getState().messages.reduce((total, message) => total + message.content.length, 0),
      draftHost: { ...benchmarkDraftHostStats },
      work: { ...workCounts },
      heapBytes: (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null,
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
    }
  },
}
Object.assign(window, { chatUiBenchmark: api })
