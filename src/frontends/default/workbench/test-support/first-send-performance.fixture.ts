// SPDX-License-Identifier: MPL-2.0
import './workbench-concurrency.fixture'
import { useWorkbenchStore } from '@/store'
import { workbenchConnection } from '@/app/ipcConnection'
import type { ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'

type HostSpan = { name: string; start: number; duration: number }
type Host = { invoke(method: string, input?: unknown): Promise<unknown>; onEvent(callback: (event: { kind: string; value: unknown }) => void): () => void }
const host = (window as unknown as { firstSendHost: Host }).firstSendHost
const existing = (window as unknown as { workbenchConcurrency: { mount(input: { rounds: number; background: number; tabs: number }, empty: boolean): Promise<unknown> } }).workbenchConcurrency
const listeners = new Set<(snapshot: ChatTurnControlSnapshot) => void>()
const errors: string[] = []
let ipcSpans: { name: string; start: number; duration: number }[] = []
async function invokePort(method: string, input: unknown) {
  const at = performance.now()
  const name = input && typeof input === 'object' && 'type' in input && typeof input.type === 'string' ? `${method}:${input.type}` : method
  try { return await host.invoke(method, input) }
  finally { ipcSpans.push({ name, start: at, duration: performance.now() - at }) }
}
host.onEvent(event => {
  if (event.kind === 'queue') for (const listener of listeners) listener(event.value as ChatTurnControlSnapshot)
  else if (event.kind === 'protocol') workbenchConnection.onMessage?.(event.value as never)
  else if (event.kind === 'error') errors.push(String(event.value))
})
Object.assign(window.workbench!, {
  listChatSkillManifests: (request: unknown) => invokePort('listChatSkillManifests', request),
  composerDraft: (request: unknown) => invokePort('composerDraft', request),
  createSession: (request: unknown) => invokePort('createSession', request),
  finalizeSessionDraft: (request: unknown) => invokePort('finalizeSessionDraft', request),
  terminalWorkbenchPromoteDraft: (sessionId: string) => invokePort('terminalWorkbenchPromoteDraft', sessionId),
  chatTurnControl: (request: unknown) => invokePort('chatTurnControl', request),
  onChatTurnControlChanged: (listener: (snapshot: ChatTurnControlSnapshot) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
})
const frames = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
let start: number | null = null, armed = false
let marks: Record<string, number> = {}
let snapshots: { time: number; feedback: boolean; conversation: boolean; optimistic: boolean; messages: number }[] = []
document.addEventListener('keydown', event => {
  if (!armed || event.key !== 'Enter') return
  armed = false; start = performance.now(); marks = {}; snapshots = []
}, true)
function observe() {
  if (start !== null) {
    const container = document.querySelector('[data-fixture-main]')
    const feedback = Boolean(container?.querySelector('button[aria-label="停止生成"]'))
    const conversation = Boolean(container?.querySelector('.hbs-conversation-messages'))
    const optimistic = Boolean(container?.querySelector('[data-hbs-optimistic-turn="1"]'))
    const messages = useWorkbenchStore.getState().messages.length
    const elapsed = performance.now() - start
    if (feedback && marks.feedback === undefined) marks.feedback = elapsed
    if (conversation && marks.conversation === undefined) marks.conversation = elapsed
    if (messages && marks.userMessage === undefined) marks.userMessage = elapsed
    if (useWorkbenchStore.getState().messages.some(message => message.role === 'assistant' && message.isComplete) && marks.completed === undefined) marks.completed = elapsed
    snapshots.push({ time: elapsed, feedback, conversation, optimistic, messages })
  }
  requestAnimationFrame(observe)
}
requestAnimationFrame(observe)
Object.assign(window, { firstSendPerformance: {
  async prepare(hold = false) {
    start = null; errors.length = 0
    marks = {}
    snapshots = []
    await existing.mount({ rounds: 0, background: 0, tabs: 0 }, true)
    await frames()
    await host.invoke('reset', hold)
    ipcSpans = []
    armed = true
  },
  async result() {
    await frames()
    const snapshot = await host.invoke('snapshot') as { spans: HostSpan[]; active: number; timeOrigin: number }
    const model = snapshot.spans.find(span => span.name === 'firstModel')
    if (start === null || !model) throw new Error('Missing Enter or first model request')
    // Compare monotonic timestamps across Electron processes without waiting for the next frame.
    marks.firstModel = (snapshot.timeOrigin - performance.timeOrigin) + model.start - start
    const pressed = start
    const { currentSessionId, messages } = useWorkbenchStore.getState()
    const value = {
      marks: { ...marks }, snapshots: [...snapshots], errors: [...errors], host: snapshot,
      ipc: ipcSpans.map(span => ({ ...span, start: span.start - pressed })),
      state: {
        sessionId: currentSessionId,
        messages: messages.map(({ id, role, content, isComplete }) => ({ id, role, content, isComplete })),
        draft: document.querySelector<HTMLTextAreaElement>('[data-fixture-main] textarea')?.value,
      },
    }
    start = null
    return value
  },
  release: () => host.invoke('release'),
  ready: () => snapshots.some(row => row.feedback && row.optimistic) || errors.length > 0,
  completed: () => marks.completed !== undefined || errors.length > 0,
} })
