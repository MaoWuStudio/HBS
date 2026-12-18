// SPDX-License-Identifier: MPL-2.0
import { createLegacyApprovalController, type LegacyApprovalController } from '@/frontend-runtime/legacyApprovalController'
import { createLegacyHbsFrontendRuntime, type LegacyFrontendState, type LegacyHbsFrontendRuntime } from '@/frontend-runtime/legacyFrontendClient'
import { SessionConversationRuntimeProvider } from '@/frontend-runtime/SessionConversationRuntime'
import { anchorInterruption, forgetInterruptionPresentation } from '@/features/chat/turn-control/interruptionPresentation'
import { captureInterruptionAnchor } from '@/features/chat/turn-control/interruptionTimeline'
import { admitPendingRetry, beginPendingRetry, resetAllPendingRetries } from '@/features/chat/turn-control/pendingRetryProjection'
import { initialState, useWorkbenchStore } from '@/store'
import { HbsFrontendProvider, type HbsApprovalView, type HbsClarificationView } from '@hongbaoshu/frontend-api/experimental'
import type { SessionHistoryRewindArchivePage, SessionHistoryRewindArchivePageRequest, SessionHistoryRewindResult } from '@shared/chat/chatHistoryRewind'
import type { ChatGoal } from '@shared/chat/chatTurnControl'
import type { RendererHistoryMessage } from '@shared/chat/rendererMessagePage'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { createTranslator } from '@shared/i18n/core'
import type { HbsToolApprovalRequestedEvent, HbsToolApprovalResolvedEvent, RespondHbsToolApprovalResult } from '@shared/permissions/toolApprovals'
import type { ClarificationRequest } from '@shared/tools/clarification'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { PrototypeEditVersions } from './PrototypeEditVersions'
import { PrototypeGoalHistory } from './PrototypeGoalHistory'
import { Approval } from './PrototypeInterruptionCards'
import { PrototypeApprovalFallback, PrototypeInterruptions } from './PrototypeInterruptions'
import { PrototypeInterruptionCapsule } from './PrototypeInterruptionTimeline'
import { PrototypeMessageStream } from './PrototypeMessageStream'
import { PrototypeRunStatus, type RunStatusTasks } from './PrototypeRunStatus'

const harness = vi.hoisted(() => ({
  themePreset: 'light' as 'light' | 'dark',
  locale: 'zh-CN' as 'zh-CN' | 'en-US',
  overrideInterruptions: false,
  approval: null as HbsApprovalView | null,
  clarification: null as HbsClarificationView | null,
  goalJump: null as ((id: string) => void) | null,
}))

vi.mock('@/theme/ThemeProvider', () => ({
  useTheme: () => ({ resolvedThemePreset: harness.themePreset }),
  useThemeOptional: () => undefined,
}))
vi.mock('@/components/brand/ProductActivityLogo', () => ({
  ProductActivityLogo: ({ active, variant, size }: { active: boolean; variant: string; size: number }) => (
    <span data-logo-active={active} data-logo-variant={variant} data-logo-size={size} />
  ),
}))
vi.mock('@/i18n/I18nProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/i18n/I18nProvider')>()
  const { createTranslator: buildTranslator } = await import('@shared/i18n/core')
  return { ...actual, useI18n: () => ({ locale: harness.locale, t: buildTranslator(harness.locale), setLocale: () => {} }) }
})
vi.mock('@/frontend-runtime/SessionConversationRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/frontend-runtime/SessionConversationRuntime')>()
  return {
    ...actual,
    useSessionConversationInterruptions: (...args: Parameters<typeof actual.useSessionConversationInterruptions>) => harness.overrideInterruptions
      ? { approvals: { current: harness.approval }, clarifications: { current: harness.clarification } }
      : actual.useSessionConversationInterruptions(...args),
  }
})
vi.mock('./PrototypeMessageNavigation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PrototypeMessageNavigation')>()
  return { ...actual, usePrototypeMessageJump: () => harness.goalJump ?? actual.usePrototypeMessageJump() }
})

function mcp(requestId = 'mcp-request', sessionId = 'main'): HbsToolApprovalRequestedEvent {
  return { schemaVersion: 2, requestId, sessionId, turnId: 'turn', principalKind: 'root-agent', principalId: 'root-agent:main', toolName: 'mcp_tool_call', requestKind: 'mcp_tool_call', serverId: 'server', serverName: 'Real server', mcpToolName: 'write_document', arguments: { text: 'Actual arguments' }, annotations: { destructiveHint: true }, approvalMode: 'prompt', allowSessionRemember: true, allowPersistentApproval: true, expiresAt: '2099-01-01T00:00:00Z' }
}

function question(id: string, multiSelect = false): ClarificationRequest {
  return { id, responseRequestId: `host-${id}`, source: 'clarify', questions: [
    { key: 'first', title: 'First', prompt: 'Optional first question', options: [{ id: 'first-a', label: 'First A' }, { id: 'first-b', label: 'First B' }], multiSelect: false, allowOther: false },
    { key: 'second', title: 'Second', prompt: 'Choose a second answer', options: [{ id: 'second-a', label: 'Second A' }, { id: 'second-b', label: 'Second B' }], multiSelect, allowOther: true },
  ] }
}

describe('prototype interruption public-capability interaction', () => {
  let root: Root, container: HTMLDivElement, controller: LegacyApprovalController, runtime: LegacyHbsFrontendRuntime, release: () => void
  let nextOpaqueId = 0
  const requested = new Set<(event: HbsToolApprovalRequestedEvent) => void>()
  const resolved = new Set<(event: HbsToolApprovalResolvedEvent) => void>()
  const respondApproval = vi.fn<(_input: unknown) => Promise<RespondHbsToolApprovalResult>>()
  const respondQuestion = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    harness.themePreset = 'light'; harness.locale = 'zh-CN'; harness.overrideInterruptions = false; harness.goalJump = null
    requested.clear(); resolved.clear()
    respondApproval.mockReset().mockResolvedValue({ ok: true, status: 'accepted' })
    respondQuestion.mockReset().mockResolvedValue({ ok: true, status: 'submitted' })
    vi.stubGlobal('workbench', { respondClarificationRequest: respondQuestion })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', sessions: ['main', 'side'].map((id) => ({ id, title: id, createdAt: 1, updatedAt: 1, messageCount: 1 })) })
    const host = { onHbsToolApprovalRequested: (listener: (event: HbsToolApprovalRequestedEvent) => void) => { requested.add(listener); return () => requested.delete(listener) }, onHbsToolApprovalResolved: (listener: (event: HbsToolApprovalResolvedEvent) => void) => { resolved.add(listener); return () => resolved.delete(listener) }, respondHbsToolApproval: respondApproval }
    controller = createLegacyApprovalController({ host, getActivePublicSessionId: () => 'main', isPublicSessionId: (id) => id === 'main' || id === 'side', translator: createTranslator('zh-CN'), createOpaqueId: () => `opaque-${++nextOpaqueId}`,
      onRequested: (view) => { const state = useWorkbenchStore.getState(); anchorInterruption(view.id, captureInterruptionAnchor(view.sessionId === state.currentSessionId ? state.messages : state.messagesBySession[view.sessionId] ?? []), false) }, onResolved: forgetInterruptionPresentation })
    const state: LegacyFrontendState = { connectionStatus: 'connected', reconnectAttempt: 0, currentSessionId: 'main', sessions: [{ id: 'main', title: 'Main', createdAt: 1, lastActivityAt: 1, messageCount: 0, archived: false }], conversation: { sessionId: 'main', items: [], activity: 'idle' }, currentWorkspace: null, workspaces: [] }
    runtime = createLegacyHbsFrontendRuntime({ state: { getState: () => state, subscribe: () => () => {} }, connection: { reconnect: () => {} }, host, workspace: { resolveAvailable: async (workspace) => workspace, activate: async ({ workspace }) => ({ committed: true, workspace }) }, session: { beginDraft: async () => 'started', activate: async () => 'activated' }, conversation: { send: async () => ({ status: 'admitted', receipt: { sessionId: 'main', messageId: 'sent' } }), stop: async () => 'stopped' }, approval: controller })
    release = runtime.attach()
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); release(); container.remove(); useWorkbenchStore.setState(initialState); vi.unstubAllGlobals(); vi.useRealTimers() })

  const mount = async (show = true, side = false) => { await act(async () => root.render(<HbsFrontendProvider client={runtime.client}><SessionConversationRuntimeProvider approval={controller}><input aria-label="Other editor" /><PrototypeInterruptions sessionId="main" visible={show} />{side && <PrototypeInterruptions sessionId="side" />}<PrototypeApprovalFallback visibleSessionIds={show ? ['main', ...(side ? ['side'] : [])] : []} /></SessionConversationRuntimeProvider></HbsFrontendProvider>)); await act(async () => { await vi.dynamicImportSettled() }) }
  const emit = async (event: HbsToolApprovalRequestedEvent) => { await act(async () => { for (const listener of requested) listener(event) }); await act(async () => { await vi.dynamicImportSettled() }) }
  const settle = async (requestId: string, sessionId = 'main') => { await act(async () => { for (const listener of resolved) listener({ schemaVersion: 1, requestId, sessionId, status: 'rejected', reasonCode: 'user_rejected' }) }) }
  const approval = () => document.querySelector<HTMLDivElement>('[data-hbs-interruption="approval"]')!
  const clarification = () => document.querySelector<HTMLDivElement>('[data-hbs-interruption="clarification"]')!
  const click = async (element: HTMLElement) => { await act(async () => element.click()) }
  const key = async (element: HTMLElement, value: string, options: KeyboardEventInit = {}) => { const event = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options }); await act(async () => element.dispatchEvent(event)); return event }
  const edit = async (input: HTMLInputElement | HTMLTextAreaElement, text: string) => { await act(async () => { Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(input, text); input.dispatchEvent(new Event('input', { bubbles: true })) }) }
  const clock = () => vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const idle = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms) }) }
  const startCard = async (kind: 'approval' | 'clarification', id: string) => {
    if (kind === 'clarification') { const request = question(id); request.questions.shift(); useWorkbenchStore.getState().enqueuePendingUserQuestion('main', request) }
    await mount()
    if (kind === 'approval') await emit(mcp(id))
    return kind === 'approval' ? approval() : clarification()
  }

  it('orders approval slots, preserves remembered grants, guards fallback/rejection-only requests, and scopes keyboard focus', async () => {
    await mount(); await emit(mcp())
    const card = approval(), view = controller.capability.getSnapshot().current!
    expect(view.choices.map((c) => c.tone)).toEqual(['neutral', 'neutral', 'danger', 'primary'])
    expect(card.querySelector('[data-hbs-approval-secondary]')?.getAttribute('aria-label')).toBe(view.choices[2].label)
    expect(card.querySelector('[data-hbs-approval-primary]')?.getAttribute('aria-label')).toBe(view.choices[3].label)
    expect(document.activeElement).not.toBe(card)
    await click(card.querySelector('[data-hbs-approval-more]')!)
    expect([...card.querySelectorAll('[data-hbs-approval-more-choice]')].map((el) => el.textContent)).toEqual(view.choices.slice(0, 2).map((c) => c.label))
    await click(card.querySelector('[data-hbs-approval-secondary]')!)
    expect(respondApproval).toHaveBeenCalledExactlyOnceWith({ requestId: 'mcp-request', decision: 'reject' })
    expect([...card.querySelectorAll<HTMLButtonElement>('button')].every((b) => b.disabled)).toBe(true)
    expect(card.querySelector('[aria-keyshortcuts]')).toBeNull()

    // Fallback when hidden + ignores repeated Enter after acceptance
    respondApproval.mockClear(); await settle('mcp-request')
    await mount(false); await emit(mcp('fallback-req'))
    expect(approval().closest('.prototype-approval-fallback')).not.toBeNull()
    approval().focus(); await key(approval(), 'Enter'); await key(approval(), 'Enter')
    expect(respondApproval).toHaveBeenCalledExactlyOnceWith({ requestId: 'fallback-req', decision: 'allow_once' })

    // Rejection-only request does not manufacture a primary grant
    respondApproval.mockClear(); await settle('fallback-req')
    const cycle: Record<string, unknown> = {}; cycle.self = cycle
    const raw = mcp('reject-only')
    if (raw.requestKind !== 'mcp_tool_call') throw new Error('Wrong fixture')
    await mount(); await emit({ ...raw, arguments: cycle })
    expect(approval().querySelector('[data-hbs-approval-primary]')).toBeNull()
    expect(approval().querySelector('[data-hbs-approval-more]')).toBeNull()
    approval().focus(); await key(approval(), 'Enter')
    expect(respondApproval).not.toHaveBeenCalled()
    await click(approval().querySelector('[data-hbs-approval-secondary]')!)
    expect(respondApproval).toHaveBeenCalledExactlyOnceWith({ requestId: 'reject-only', decision: 'reject' })
  })

  it('uses scoped Enter/Escape and menu focus without taking focus or deciding from another editor or upper dialog', async () => {
    await mount()
    const editor = container.querySelector<HTMLInputElement>('[aria-label="Other editor"]')!
    editor.focus(); await emit(mcp())
    const card = approval()
    expect(document.activeElement).toBe(editor)
    await key(editor, 'Enter'); await key(editor, 'Escape'); await key(document.body, 'Enter')
    expect(respondApproval).not.toHaveBeenCalled()
    card.focus()
    const upper = document.createElement('div'); upper.setAttribute('role', 'dialog'); upper.setAttribute('aria-modal', 'true'); upper.style.zIndex = '500'; document.body.append(upper)
    expect((await key(card, 'Enter')).defaultPrevented).toBe(true)
    const primary = card.querySelector<HTMLButtonElement>('[data-hbs-approval-primary]')!
    primary.focus()
    expect((await key(primary, 'Enter')).defaultPrevented).toBe(true)
    expect((await key(primary, ' ')).defaultPrevented).toBe(true)
    await key(card, 'Escape'); expect(respondApproval).not.toHaveBeenCalled()
    upper.remove()
    await key(card, 'Enter', { isComposing: true }); await key(card, 'Enter', { ctrlKey: true }); await key(card, 'Enter', { repeat: true })
    expect(respondApproval).not.toHaveBeenCalled()
    const more = card.querySelector<HTMLButtonElement>('[data-hbs-approval-more]')!
    more.focus(); await key(more, 'ArrowDown')
    const choices = [...card.querySelectorAll<HTMLButtonElement>('[data-hbs-approval-more-choice]')]
    expect(document.activeElement).toBe(choices[0])
    await key(choices[0], 'ArrowDown'); expect(document.activeElement).toBe(choices[1])
    await key(choices[1], 'Escape')
    expect(card.querySelector('[data-hbs-approval-more-choice]')).toBeNull(); expect(document.activeElement).toBe(more)
    await key(more, 'Escape')
    expect(respondApproval).not.toHaveBeenCalled(); expect(approval()).toBeNull()
    await act(async () => { await vi.dynamicImportSettled() })
    expect(document.activeElement).toBe(container.querySelector('[data-hbs-interruption-capsule]'))
    await click(container.querySelector('[data-hbs-interruption-capsule]')!)
    await click(approval().querySelector('[data-hbs-approval-secondary]')!)
    expect(respondApproval).toHaveBeenCalledExactlyOnceWith({ requestId: 'mcp-request', decision: 'reject' })
    await settle('mcp-request')
    expect(document.activeElement).not.toBe(approval())
  })

  it('covers only the bound composer for approvals, keeps its draft, and stops without granting or rejecting', async () => {
    const stop = vi.fn(async () => { for (const listener of resolved) listener({ schemaVersion: 1, requestId: 'mcp-request', sessionId: 'main', status: 'aborted', reasonCode: 'user_stopped' }) })
    await act(async () => root.render(<HbsFrontendProvider client={runtime.client}><SessionConversationRuntimeProvider approval={controller}>
      <PrototypeInterruptions sessionId="main" onStop={stop}><textarea aria-label="Main draft" defaultValue="保留的正文" /></PrototypeInterruptions>
      <PrototypeInterruptions sessionId="side"><textarea aria-label="Side draft" defaultValue="独立侧会话" /></PrototypeInterruptions>
    </SessionConversationRuntimeProvider></HbsFrontendProvider>))
    const main = container.querySelector<HTMLTextAreaElement>('[aria-label="Main draft"]')!
    const side = container.querySelector<HTMLTextAreaElement>('[aria-label="Side draft"]')!
    expect(main.closest('[inert]')).toBeNull()
    await emit(mcp())
    expect(main.closest('[inert]')).not.toBeNull(); expect(side.closest('[inert]')).toBeNull()
    expect(approval().parentElement?.getAttribute('data-kind')).toBe('approval')
    approval().focus()
    await click(approval().querySelector<HTMLButtonElement>('[aria-label="停止回复"]')!)
    expect(stop).toHaveBeenCalledOnce(); expect(respondApproval).not.toHaveBeenCalled()
    expect(document.querySelector('[data-hbs-interruption="approval"]')).toBeNull()
    expect(main.closest('[inert]')).toBeNull(); expect(main.value).toBe('保留的正文'); expect(document.activeElement).toBe(main)
    await act(async () => useWorkbenchStore.getState().enqueuePendingUserQuestion('main', question('composer-question')))
    expect(clarification().closest('.prototype-interruptions')?.getAttribute('data-kind')).toBe('clarification')
    expect(main.closest('[inert]')).toBeNull()
  })

  it('renders long questions, handles multi-step/side-session answers, preserves multi-select and free-text drafts, and locks while submitting', async () => {
    const longReq = question('long-question'); longReq.questions.splice(1)
    const fullText = '完整内容🌏\n'.repeat(200) + '结尾'
    Object.assign(longReq.questions[0], { title: fullText, prompt: fullText })
    longReq.questions[0].options[0] = { id: 'first-a', label: fullText, description: fullText }
    useWorkbenchStore.getState().enqueuePendingUserQuestion('main', longReq)
    await mount()
    expect(clarification().textContent).toContain(fullText)
    clarification().focus(); await key(clarification(), '1'); await key(clarification(), 'Enter')
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith({ requestId: 'host-long-question', status: 'submitted', answers: { first: { optionIds: ['first-a'] } } })

    // Side session unanswered earlier question + option + exact multiline custom text
    respondQuestion.mockClear()
    await act(async () => useWorkbenchStore.getState().enqueuePendingUserQuestion('side', question('side-question')))
    await mount(true, true)
    clarification().focus()
    expect([...clarification().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('下一题'))?.disabled).toBe(false)
    await key(clarification(), 'Enter')
    expect(clarification().textContent).toContain('Choose a second answer')
    await key(clarification(), '2')
    const options = [...clarification().querySelectorAll<HTMLButtonElement>('[data-hbs-question-option]')]
    expect(options[1].getAttribute('aria-checked')).toBe('true')
    const input = clarification().querySelector<HTMLTextAreaElement>('[data-hbs-question-other]')!
    const otherText = '  开头\n' + '完整需求和多行内容🌏\n'.repeat(3_000) + '\n结尾  '
    expect(input.tagName).toBe('TEXTAREA'); expect(input.hasAttribute('maxlength')).toBe(false)
    input.focus(); await edit(input, otherText)
    expect((await key(input, 'Enter', { shiftKey: true })).defaultPrevented).toBe(false)
    await key(input, '1'); expect(options[1].getAttribute('aria-checked')).toBe('true')
    await key(input, 'Enter')
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith({ requestId: 'host-side-question', status: 'submitted', answers: { second: { optionIds: ['second-b'], otherText } } })
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main'); expect(clarification()).toBeNull()

    // Multi-select keyboard choices + scoped Escape + skip
    respondQuestion.mockClear()
    const multiReq = question('multi', true); multiReq.questions.shift()
    await act(async () => useWorkbenchStore.getState().enqueuePendingUserQuestion('main', multiReq))
    await mount()
    clarification().focus(); await key(clarification(), '1'); await key(document.activeElement as HTMLElement, '2')
    const multiOpts = [...clarification().querySelectorAll<HTMLButtonElement>('[data-hbs-question-option]')]
    expect(multiOpts.map((o) => o.getAttribute('aria-checked'))).toEqual(['true', 'true'])
    await key(multiOpts[1], 'ArrowUp'); expect(document.activeElement).toBe(multiOpts[0])
    const editor = container.querySelector<HTMLInputElement>('[aria-label="Other editor"]')!
    editor.focus(); await key(editor, 'Escape'); expect(respondQuestion).not.toHaveBeenCalled()
    clarification().focus(); await key(clarification(), 'Escape'); expect(clarification()).toBeNull()
    await click(container.querySelector('.prototype-interruption-capsule[data-kind="clarification"]')!)
    expect([...clarification().querySelectorAll('[data-hbs-question-option]')].map((o) => o.getAttribute('aria-checked'))).toEqual(['true', 'true'])
    await click([...clarification().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '跳过')!)
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith({ requestId: 'host-multi', status: 'skipped' })
  })

  it('retains free-text drafts through collapse/remount, answers later questions by identity, and locks while Host accepts', async () => {
    const request = question('async-free'); request.async = true; request.questions.shift(); request.questions[0].options = []
    useWorkbenchStore.getState().enqueuePendingUserQuestion('main', request)
    useWorkbenchStore.getState().enqueuePendingUserQuestion('main', { ...question('async-next'), async: true })
    await mount()
    expect(container.querySelectorAll('.prototype-interruption-capsule[data-kind="clarification"]')).toHaveLength(1)
    const input = clarification().querySelector<HTMLTextAreaElement>('[aria-label="你的答案"]')!
    input.focus(); await edit(input, '面向工程师，保留代码示例'); await key(input, 'Escape')
    expect(container.querySelectorAll('.prototype-interruption-capsule[data-kind="clarification"]')).toHaveLength(2)
    await mount(false); await mount(true)
    await click(container.querySelector('.prototype-interruption-capsule[data-kind="clarification"]')!)
    const restored = clarification().querySelector<HTMLTextAreaElement>('[aria-label="你的答案"]')!
    expect(restored.value).toBe('面向工程师，保留代码示例')
    restored.focus(); await key(restored, 'Enter')
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith({ requestId: 'host-async-free', status: 'submitted', answers: { second: { optionIds: [], otherText: '面向工程师，保留代码示例' } } })

    // Answer later pending question by identity while retaining earlier question
    respondQuestion.mockClear()
    const first = question('earlier'), later = question('later'); later.questions.shift()
    await act(async () => {
      useWorkbenchStore.setState({ pendingUserQuestionQueue: initialState.pendingUserQuestionQueue })
      useWorkbenchStore.getState().enqueuePendingUserQuestion('main', first)
      useWorkbenchStore.getState().enqueuePendingUserQuestion('main', later)
    })
    await mount()
    await click(container.querySelector('.prototype-interruption-capsule[data-kind="clarification"]')!)
    const laterCard = [...container.querySelectorAll<HTMLDivElement>('[data-hbs-interruption="clarification"]')].at(-1)!
    laterCard.focus(); await key(laterCard, '1'); laterCard.focus(); await key(laterCard, 'Enter')
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith({ requestId: 'host-later', status: 'submitted', answers: { second: { optionIds: ['second-a'] } } })
    await click(container.querySelector('[data-hbs-interruption-capsule]')!)
    expect(clarification().textContent).toContain('Optional first question')

    // Disable editing & duplicate shortcuts while Host accepts
    respondQuestion.mockClear()
    let acknowledge!: (value: { ok: true; status: string }) => void
    respondQuestion.mockImplementation(() => new Promise((resolve) => { acknowledge = resolve }))
    const pendingReq = question('pending'); pendingReq.questions.shift()
    await act(async () => {
      useWorkbenchStore.setState({ pendingUserQuestionQueue: initialState.pendingUserQuestionQueue })
      useWorkbenchStore.getState().enqueuePendingUserQuestion('main', pendingReq)
    })
    await mount()
    const card = clarification(), pendingInput = card.querySelector<HTMLInputElement>('[data-hbs-question-other]')!
    pendingInput.focus(); await edit(pendingInput, 'Answer being sent'); await key(pendingInput, 'Enter')
    expect(pendingInput.disabled).toBe(true); expect(card.getAttribute('aria-busy')).toBe('true')
    expect([...card.querySelectorAll<HTMLButtonElement>('button')].every((b) => b.disabled)).toBe(true)
    expect(card.querySelector('[aria-keyshortcuts="Enter"]')).toBeNull()
    await key(pendingInput, 'Enter'); await key(pendingInput, 'Escape')
    expect(respondQuestion).toHaveBeenCalledOnce()
    await act(async () => acknowledge({ ok: true, status: 'submitted' }))
    expect(clarification()).toBeNull()
  })

  it.each(['approval', 'clarification'] as const)('counts down idle %s cards, protects hover/focus, and collapses at 60s without deciding', async (kind) => {
    clock()
    const card = await startCard(kind, `timed-${kind}`)
    await idle(29_000); expect(container.querySelector('.prototype-interruption-countdown')).toBeNull()
    await idle(1000); expect(container.textContent).toContain('30 秒后收起')
    await act(async () => card.dispatchEvent(new Event('pointerenter')))
    expect(container.querySelector('.prototype-interruption-countdown')).toBeNull()
    await idle(120_000); expect(card.isConnected).toBe(true)
    await act(async () => card.dispatchEvent(new Event('pointerleave')))
    await idle(59_000); expect(container.textContent).toContain('1 秒后收起')
    await idle(1000); expect(container.querySelector(`[data-hbs-interruption="${kind}"]`)).toBeNull()
    const capsule = container.querySelector<HTMLButtonElement>('[data-hbs-interruption-capsule]')!
    expect(document.activeElement).not.toBe(capsule)
    expect(respondQuestion).not.toHaveBeenCalled(); expect(respondApproval).not.toHaveBeenCalled()
    await click(capsule)
    const reopened = container.querySelector<HTMLDivElement>(`[data-hbs-interruption="${kind}"]`)!
    expect(document.activeElement).toBe(reopened)
    await idle(120_000); expect(reopened.isConnected).toBe(true)
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Other editor"]')!.focus())
    await idle(30_000); expect(container.textContent).toContain('30 秒后收起')
  })

  it('protects free-text/IME/choice drafts and submission errors from auto-collapse', async () => {
    clock()
    const request = question('free-idle'); request.questions.shift(); request.questions[0].options = []
    useWorkbenchStore.getState().enqueuePendingUserQuestion('main', request)
    await mount()
    const card = clarification(), input = card.querySelector<HTMLTextAreaElement>('textarea')!
    expect(card.querySelector('[role="radiogroup"]')).toBeNull()
    input.focus(); await edit(input, '第一行\n第二行')
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Other editor"]')!.focus())
    await idle(120_000); expect(card.isConnected).toBe(true)
    await edit(input, '')
    await act(async () => input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
    await idle(120_000); expect(card.isConnected).toBe(true)
    await act(async () => input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
    await idle(60_000); expect(card.isConnected).toBe(false)

    // Option draft on earlier step + failed question skip keeps alert visible
    await act(async () => {
      useWorkbenchStore.setState({ pendingUserQuestionQueue: initialState.pendingUserQuestionQueue })
      useWorkbenchStore.getState().enqueuePendingUserQuestion('main', question('choice-idle'))
    })
    await mount()
    clarification().focus(); await key(clarification(), '1'); clarification().focus(); await key(clarification(), 'Enter')
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Other editor"]')!.focus())
    await idle(120_000); expect(clarification().textContent).toContain('Choose a second answer')
    respondQuestion.mockRejectedValueOnce(new Error('Question delivery failed'))
    await click([...clarification().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '跳过')!)
    await idle(120_000); expect(clarification().querySelector('[role="alert"]')).not.toBeNull()

    // Failed approval stays visible and awaiting
    const approvalCard = await startCard('approval', 'failed-approval')
    respondApproval.mockRejectedValueOnce(new Error('Approval delivery failed'))
    await click(approvalCard.querySelector('[data-hbs-approval-primary]')!)
    await idle(120_000)
    expect(approval().querySelector('[role="alert"]')).not.toBeNull()
    expect(controller.capability.getSnapshot().current?.phase).toBe('awaiting')
  })

  it('retains approval checklist drafts through collapse/remount and allows rejection with zero checklist items selected', async () => {
    clock()
    const choose = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const view: HbsApprovalView = {
      id: 'checklist-draft', sessionId: 'main', phase: 'awaiting', appearanceHint: 'other',
      title: 'Select files', description: 'Choose files to update', subject: { label: 'Files', text: 'Two files', format: 'text' }, details: [], warnings: [],
      checklist: { minimumSelected: 1, maximumSelected: 2, items: [{ id: 'one', label: 'First file', selectedByDefault: false }, { id: 'two', label: 'Second file', selectedByDefault: false }] },
      choices: [{ id: 'deny', label: 'Reject', tone: 'danger', selection: 'none' }, { id: 'grant', label: 'Approve selected', tone: 'primary', selection: 'required' }],
    }
    const show = async (visible: boolean) => { await act(async () => root.render(visible ? <><Approval approval={view} choose={choose} /><PrototypeInterruptionCapsule request={{ id: view.id, kind: 'approval', title: view.title, initiallyCollapsed: false }} /><input aria-label="Elsewhere" /></> : null)) }
    await show(true)
    expect(approval().querySelector<HTMLButtonElement>('[data-hbs-approval-primary]')!.disabled).toBe(true)
    await click(approval().querySelector<HTMLButtonElement>('[data-hbs-approval-secondary]')!)
    expect(choose).toHaveBeenCalledExactlyOnceWith({ approvalId: view.id, choiceId: 'deny' })
    choose.mockClear()

    await click(approval().querySelector<HTMLInputElement>('input')!)
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Elsewhere"]')!.focus())
    await idle(120_000); expect(approval()).not.toBeNull()
    await click(approval().querySelector('[aria-label="收起，稍后审批"]')!)
    await show(false); await show(true)
    await click(container.querySelector('[data-hbs-interruption-capsule]')!)
    expect(approval().querySelector<HTMLInputElement>('input')!.checked).toBe(true)
    expect(choose).not.toHaveBeenCalled()
    await click(approval().querySelector('[data-hbs-approval-primary]')!)
    expect(choose).toHaveBeenCalledExactlyOnceWith({ approvalId: view.id, choiceId: 'grant', selectedItemIds: ['one'] })
  })

  it('anchors question and approval capsules in the live stream and retains background-session arrival positions', async () => {
    clock()
    const first: ChatMessage = { id: 'first-tool', role: 'assistant', content: 'Before question', timestamp: 1, toolCalls: [{ id: 'ask-call', name: 'ask_user_question', arguments: {}, status: 'running' }], isComplete: false }
    useWorkbenchStore.setState({ messages: [first] })
    const request = question('timeline-question'); request.questions.shift(); request.questions[0].options = []
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><HbsFrontendProvider client={runtime.client}><SessionConversationRuntimeProvider approval={controller}>
      <PrototypeMessageStream sessionId="main" />
      <PrototypeInterruptions sessionId="main"><textarea aria-label="Continue working" /></PrototypeInterruptions>
    </SessionConversationRuntimeProvider></HbsFrontendProvider></PrototypeUiProvider></MemoryRouter>))
    await act(async () => { useWorkbenchStore.getState().enqueuePendingUserQuestion('main', request); await vi.dynamicImportSettled() })
    await idle(60_000)
    expect(container.querySelector<HTMLButtonElement>('[data-hbs-interruption-capsule][data-kind="clarification"]')?.closest('[data-hbs-reply-member]')?.getAttribute('data-hbs-reply-member')).toBe('first-tool')

    const second: ChatMessage = { id: 'second-tool', role: 'assistant', content: 'After question', timestamp: 2, toolCalls: [{ id: 'approval-call', name: 'write_document', arguments: {}, status: 'running' }], isComplete: false }
    await act(async () => useWorkbenchStore.setState({ messages: [first, second] }))
    await emit(mcp('timeline-approval'))
    await act(async () => useWorkbenchStore.setState({ messages: [first, second, { id: 'last', role: 'assistant', content: 'Work continues', timestamp: 3, isComplete: false }] }))
    await idle(60_000)
    const capsules = [...container.querySelectorAll<HTMLButtonElement>('[data-hbs-interruption-capsule]')]
    expect(capsules.map((c) => [c.dataset.kind, c.closest('[data-hbs-reply-member]')?.getAttribute('data-hbs-reply-member')])).toEqual([['clarification', 'first-tool'], ['approval', 'second-tool']])
    expect(container.querySelector('.prototype-interruption-fallback-capsules')).toBeNull()
    const following = container.querySelector('[data-hbs-reply-member="last"]')!
    expect(capsules.every((c) => Boolean(c.compareDocumentPosition(following) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true)
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Continue working"]')!.closest('[inert]')).toBeNull()
    await click(capsules[1]); expect(approval()).not.toBeNull()
    await click(capsules[0]); expect(approval()).toBeNull()
    const input = clarification().querySelector<HTMLTextAreaElement>('textarea')!
    expect(document.activeElement).toBe(input); await edit(input, 'Keep this answer')
    await click(container.querySelector('[data-hbs-interruption-capsule][data-kind="approval"]')!)
    await click(approval().querySelector('[data-hbs-approval-secondary]')!); await settle('timeline-approval')
    await click(container.querySelector('[data-hbs-interruption-capsule][data-kind="clarification"]')!)
    expect(clarification().querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('Keep this answer')
    expect(respondApproval).toHaveBeenCalledExactlyOnceWith({ requestId: 'timeline-approval', decision: 'reject' })

    // Background-session arrivals before stream mount retain original anchor position
    const bgFirst: ChatMessage = { id: 'background-before', role: 'assistant', content: 'Original activity', timestamp: 1, isComplete: false }
    const bgLater: ChatMessage = { id: 'background-after', role: 'assistant', content: 'Later independent work', timestamp: 2, isComplete: false }
    useWorkbenchStore.setState({ messagesBySession: { side: [bgFirst] } })
    await mount(false)
    await act(async () => useWorkbenchStore.getState().enqueuePendingUserQuestion('side', question('background-question')))
    await emit(mcp('background-approval', 'side'))
    await act(async () => useWorkbenchStore.setState({ messagesBySession: { side: [bgFirst, bgLater] } }))
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><HbsFrontendProvider client={runtime.client}><SessionConversationRuntimeProvider approval={controller}>
      <PrototypeMessageStream sessionId="side" />
      <PrototypeInterruptions sessionId="side"><textarea aria-label="Side composer" /></PrototypeInterruptions>
    </SessionConversationRuntimeProvider></HbsFrontendProvider></PrototypeUiProvider></MemoryRouter>))
    await act(async () => { await vi.dynamicImportSettled() })
    await idle(60_000); await idle(60_000)
    const bgCapsules = [...container.querySelectorAll('[data-hbs-interruption-capsule]')]
    expect(bgCapsules).toHaveLength(2)
    expect(bgCapsules.every((c) => c.closest('[data-hbs-reply-member]')?.getAttribute('data-hbs-reply-member') === bgFirst.id)).toBe(true)
  })
})

describe('PrototypeRunStatus', () => {
  let container: HTMLDivElement, root: Root
  const user: ChatMessage = { id: 'user', role: 'user', content: 'Work', timestamp: 10_000 }
  const assistant: ChatMessage = { id: 'assistant', role: 'assistant', content: '', timestamp: 11_000, isComplete: false }
  const label = () => container.querySelector('[role="status"]')?.textContent

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers(); vi.setSystemTime(75_000)
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    harness.themePreset = 'dark'; harness.locale = 'zh-CN'; harness.overrideInterruptions = true
    harness.approval = null; harness.clarification = null; harness.goalJump = null
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { harness.overrideInterruptions = false; await act(async () => root.unmount()); resetAllPendingRetries(); container.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  async function render(messages: readonly ChatMessage[], running = true, taskActivity?: RunStatusTasks) {
    await act(async () => root.render(<PrototypeRunStatus sessionId="session" messages={messages} running={running} taskActivity={taskActivity} />))
  }

  it('leaves reasoning headlines to the activity row and keeps the footer status and counters', async () => {
    const thinking = '**Analyzing recent audio file test**\n\nChecking the recording.'
    await render([user, { ...assistant, segments: [{ type: 'thinking', content: thinking }], meta: { providerStats: { outputTokens: 32 } } }])
    expect(label()).toBe('正在思考…')
    expect(container.querySelector('.prototype-run-duration')?.textContent).toBe('1:05')
    expect(container.querySelector('.prototype-run-tokens')?.textContent).toBe('32 tokens')
    harness.locale = 'en-US'
    await render([user, { ...assistant, thinking }])
    expect(label()).toBe('Thinking…')
  })

  it('tracks elapsed time, tool/activity labels across locales, catalog unwrapping, and still completion mark', async () => {
    await render([user, { ...assistant, segments: [{ type: 'thinking', content: 'Thinking' }] }])
    expect(label()).toBe('正在思考…'); expect(container.textContent).toContain('1:05')
    await act(async () => vi.advanceTimersByTime(1000)); expect(container.textContent).toContain('1:06')
    expect(container.querySelector('[data-logo-variant]')?.getAttribute('data-logo-variant')).toBe('inverse')

    await render([user]); expect(label()).toBe('正在准备请求…')
    await render([user, assistant]); expect(label()).toBe('等待模型响应…')
    const search = { kind: 'file_search', phase: 'scanning', visitedEntries: 4300, scannedFiles: 4200, readBytes: 0, matchCount: 0, elapsedMs: 2000 }
    await render([user, { ...assistant, toolCalls: [{ name: 'grep', id: 'a', status: 'running', arguments: { pattern: 'very_specific_regex_token' }, displayJson: JSON.stringify({ searchProgress: search }) }] }])
    expect(label()).toBe('正在搜索内容 · 已扫 4200 个文件')
    await render([user, { ...assistant, toolCalls: [{ name: 'skills_read', id: 'a', status: 'pending', arguments: {}, argumentsJson: '{"id":"extension:skill.4549",' }] }])
    expect(label()).toBe('正在准备读取技能')
    await render([user, { ...assistant, toolCalls: [{ name: 'skills_read', id: 'a', status: 'running', arguments: { id: 'extension:skill.4549' } }] }])
    expect(label()).toBe('正在读取技能')
    const mcpInfo = { serverId: 'index', serverName: 'Codegraph', toolName: 'codegraph_explore' }
    await render([user, { ...assistant, toolCalls: [{ name: 'mcp_' + 'b'.repeat(32), id: 'm', status: 'pending', arguments: {}, displayJson: JSON.stringify({ mcp: mcpInfo }) }] }])
    expect(label()).toBe('正在调用外部工具')
    await render([user, { ...assistant, toolCalls: [{ name: 'generate_image', id: 'i', status: 'running', arguments: {}, displayJson: JSON.stringify({ imageGenerationProgress: { kind: 'image_generation', phase: 'partial_image', partialImageIndex: 1, totalPartialImages: 3 } }) }] }])
    expect(label()).toBe('正在刻画细节 (2/3)')
    await render([user, { ...assistant, toolCalls: [{ name: 'edit', id: 'ed', status: 'pending', arguments: {}, argumentsJson: '{"file_path":"src/a.ts",' }] }])
    expect(label()).toBe('正在生成编辑内容')
    await render([user, { ...assistant, toolCalls: [{ name: 'edit', id: 'ed', status: 'running', arguments: { file_path: 'src/a.ts' } }] }])
    expect(label()).toBe('正在编辑文件')
    await render([user, { ...assistant, toolCalls: [{ name: 'access_tool_catalog', id: 'atc-img', status: 'pending', arguments: {}, argumentsJson: '{"name":"view_image","arguments_json":"{\\"path\\":\\"a.png' }] }])
    expect(label()).toBe('正在查看图像')
    await render([user, { ...assistant, toolCalls: [{ name: 'access_tool_catalog', id: 'atc-gen', status: 'pending', arguments: {}, argumentsJson: '{"name":"generate_image","arguments_json":"{\\"prompt\\":\\"xianxia' }] }])
    expect(label()).toBe('正在构思画面描述')
    await render([user, { ...assistant, toolCalls: [{ name: 'access_tool_catalog', id: 'atc-query', status: 'running', arguments: { query: 'image' } }] }])
    expect(label()).not.toBe('正在读取文件'); expect(label()).toContain('工具目录')
    await render([user, { ...assistant, meta: { runtimeCapabilityChain: { items: [{ id: 'cap2', capabilityId: 'fs', capabilityName: 'file_read', status: 'running', ok: true, outputSummary: { path: 'src/deep/file.ts' } }] } } }])
    expect(label()).toBe('正在读取文件')
    await render([user, { ...assistant, segments: [{ type: 'text', content: '\n' }] }])
    expect(label()).toBe('正在回复…')
    await render([user, { ...assistant, meta: { providerActivities: [{ id: 'a', provider: 'openai', protocol: 'openai-responses', tool: 'web_search', declared: true, status: 'running' }] } }])
    expect(label()).toBe('正在搜索 · OpenAI')
    await render([user, { ...assistant, meta: { providerStats: { source: 'hbs-context-compaction', phase: 'compacting', status: 'running' } } }])
    expect(label()).toBe('正在压缩上下文…')

    harness.locale = 'en-US'
    await render([user, { ...assistant, toolCalls: [{ name: 'exec_command', id: 'cmd', status: 'running', arguments: { command: 'git status' } }] }])
    expect(label()).toBe('Running command')

    const mark = container.querySelector('[data-logo-active]')
    await render([user, { ...assistant, isComplete: true }], false)
    expect(container.querySelector('[data-logo-active]')).toBe(mark)
    expect(mark?.getAttribute('data-logo-active')).toBe('false'); expect(mark?.getAttribute('data-logo-size')).toBe('20')
    expect(label()).toBeUndefined(); expect(container.textContent).toBe(''); expect(vi.getTimerCount()).toBe(0)
  })

  it('prioritizes browser takeover, safety buffering, network waits, turn-control tool waits, and post-tool analysis', async () => {
    const { acceptBrowserPageState } = await import('@/features/browser/browserPageState')
    const { getBrowserWorkbenchState } = await import('@/features/browser/browserWorkbenchBridge')
    await render([user, { ...assistant, meta: { providerSafetyBuffering: true } }])
    expect(label()).toBe('正在等待响应缓冲…')
    await render([user, { ...assistant, meta: { providerRecovery: { status: 'waiting', attempt: 4, code: 'network_unreachable' } } }])
    expect(label()).toBe('网络不可达，等待网络恢复…')

    const reviewCall = { id: 'review', status: 'running' as const, name: 'exec_command', arguments: { command: 'git status' }, displayJson: JSON.stringify({ approvalReview: { requestId: 'r', state: 'judging', rationale: '' } }) }
    await render([user, { ...assistant, toolCalls: [reviewCall], meta: { providerStats: { source: 'hbs-context-compaction', status: 'running' }, providerRecovery: { status: 'retrying', attempt: 2 } } }])
    expect(label()).toBe('正在进行安全评估…')
    const base = await getBrowserWorkbenchState()
    const setBrowser = async (phase: 'paused' | 'human' | 'pausing', sessionId: string) => {
      await act(async () => acceptBrowserPageState({ ...base, revision: 1, enabled: true, tabs: [{ id: 'tab', title: 'Page', url: 'about:blank', sessionId, control: { phase, revision: 1, owner: { turnId: 'turn', callId: 'review', sessionId } } } as typeof base.tabs[number]] }))
    }
    await setBrowser('human', 'other'); expect(label()).toBe('正在进行安全评估…')
    await setBrowser('human', 'session'); expect(label()).toBe('等待你完成页面操作')
    expect(container.querySelector('[data-logo-active]')?.getAttribute('data-logo-active')).toBe('false')
    await setBrowser('pausing', 'session'); expect(label()).toBe('浏览器任务已暂停')
    await act(async () => acceptBrowserPageState({ ...base, revision: 2, enabled: true, tabs: [] }))

    // Turn-control tool wait on a completed step
    vi.stubGlobal('workbench', { chatTurnControl: async () => ({ ok: true, snapshot: { sessionId: 'session', revision: 1, waitingForTools: ['waiting'] } }), onChatTurnControlChanged: () => () => {} })
    await render([user, { ...assistant, id: 'step', isComplete: true, toolCalls: [{ id: 'waiting', name: 'run_tool_script', arguments: {}, status: 'completed' }] }, assistant])
    expect(label()).toBe('正在运行工具编排脚本')

    // Analysis after tool finishes while awaiting next-hop tokens
    vi.stubGlobal('workbench', {})
    const hop1: ChatMessage = { ...assistant, content: '读取配置。', toolCalls: [{ id: 'tool-1', name: 'file_read', arguments: { path: 'config.json' }, status: 'completed', result: '{}' }], segments: [{ type: 'text', content: '读取配置。' }, { type: 'tool', toolCallId: 'tool-1' }] }
    await render([user, hop1], true); expect(label()).toBe('正在分析工具结果…')
    await render([user, { ...hop1, thinking: '分析', segments: [...hop1.segments!, { type: 'thinking', content: '分析' }] }], true); expect(label()).toBe('正在思考…')
    await render([user, { ...hop1, content: '读取配置。正常。', segments: [...hop1.segments!, { type: 'text', content: '正常。' }] }], true); expect(label()).toBe('正在回复…')
  })

  it('manages token estimates vs provider counts, active/settled background tasks, interruptions, and retry countdown/reset', async () => {
    await render([user, { ...assistant, content: '理论实践' }])
    expect(container.querySelector('.prototype-run-tokens')?.textContent).toBe('4 tokens')
    expect(container.querySelector('.prototype-run-tokens')?.getAttribute('data-hbs-tooltip')).toContain('估算')
    await render([user, { ...assistant, content: '理论实践', meta: { providerStats: { outputTokens: 2, totalTokens: 10000 } } }])
    expect(container.querySelector('.prototype-run-tokens')?.textContent).toBe('2 tokens')
    expect(container.querySelector('.prototype-run-tokens')?.getAttribute('data-hbs-tooltip')).toContain('服务商报告')

    // Settled failures hide idle mark unless active background task remains; settled tasks are excluded
    const failed = { ...assistant, isComplete: true, meta: { turnOutcome: { status: 'incomplete' as const, reason: 'max_tokens', retryable: true } } }
    await render([user, failed], false); expect(container.querySelector('[data-hbs-run-status]')).toBeNull()
    const onOpen = vi.fn()
    const activeTask: RunStatusTasks = { sessionId: 'session', onOpen, tasks: [{ key: 'task', taskId: 'task', source: 'provider_neutral_command', status: 'backgrounded', section: 'active', authority: 'live', displayLabel: 'node script', canCancel: true, canMoveToBackground: false, canReadOutput: true }] }
    await render([user, { ...assistant, content: '理论实践', isComplete: true }], false, activeTask)
    expect(container.querySelector('.prototype-run-tasks')?.textContent).toBe('1 项任务运行中')
    expect(container.querySelector('[role="status"]')).toBeNull(); expect(container.querySelector('.prototype-run-duration')).toBeNull(); expect(vi.getTimerCount()).toBe(0)
    await act(async () => container.querySelector('button')!.click()); expect(onOpen).toHaveBeenCalledOnce()
    await render([user, assistant], true, { ...activeTask, tasks: [{ ...activeTask.tasks[0], status: 'blocked', section: 'attention' }] })
    expect(container.querySelector('.prototype-run-tasks')).toBeNull()
    await render([user, assistant], true, { ...activeTask, sessionId: 'other' })
    expect(container.querySelector('button')).toBeNull()

    // Pending confirmation/clarification freezes mark until applying
    harness.approval = { id: 'approval', sessionId: 'session', phase: 'awaiting', appearanceHint: 'command', title: 'Confirm', description: 'Run?', subject: { label: 'Command', text: 'read', format: 'code' }, details: [], warnings: [], choices: [] }
    await render([user, assistant], false); expect(label()).toBe('等待你的确认'); expect(container.querySelector('[data-logo-active]')?.getAttribute('data-logo-active')).toBe('false')
    harness.approval = { ...harness.approval, phase: 'applying' }
    await render([user, assistant]); expect(container.querySelector('[data-logo-active]')?.getAttribute('data-logo-active')).toBe('true')
    harness.approval = null; harness.clarification = { id: 'q', sessionId: 'session', questions: [] }; harness.locale = 'en-US'
    await render([user, assistant]); expect(label()).toBe('Waiting for your reply')
    harness.clarification = null; harness.locale = 'zh-CN'

    // Upstream retry countdown, progress phases, and stale recovery isolation
    const waiting: ChatMessage = { ...assistant, content: '已读取文件。', meta: { providerRecovery: { status: 'waiting', attempt: 1, retryAt: 80_000, code: '429', message: 'Resource exhausted.' } } }
    await render([user, waiting]); expect(label()).toBe('服务限流 · 5 秒后重试 · 第 1 次')
    const reason = container.querySelector<HTMLButtonElement>('[aria-label="查看重试原因"]')!
    expect(container.textContent).not.toContain('Resource exhausted')
    await act(async () => reason.focus())
    expect(container.querySelector('[role="tooltip"]')?.textContent).toBe('429 · Resource exhausted.')
    await act(async () => { reason.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(container.querySelector('[role="tooltip"]')).toBeNull()
    harness.clarification = { id: 'question', sessionId: 'session', questions: [] }
    await render([user, waiting])
    expect(container.querySelector('[aria-label="查看重试原因"]')).toBeNull()
    harness.clarification = null
    await render([user, waiting])
    await act(async () => vi.advanceTimersByTime(5_000)); expect(label()).toBe('服务限流 · 等待重试 · 第 1 次')
    await render([user, { ...assistant, meta: { providerRecovery: { status: 'connected', attempt: 1, turnSequence: 1 } } }]); expect(label()).toBe('等待模型响应…')
    await render([user, { ...assistant, meta: { providerSafetyBuffering: true, providerRecovery: { status: 'connected', attempt: 1, turnSequence: 1 } } }]); expect(label()).toBe('正在等待响应缓冲…')
    await render([user, { ...waiting, meta: { providerRecovery: { status: 'sent', attempt: 2, turnSequence: 1 } } }]); expect(label()).toBe('请求已发出 · 第 2 次尝试')
    await render([user, { ...waiting, meta: { providerRecovery: { status: 'connected', attempt: 2, turnSequence: 1 } } }]); expect(label()).toBe('已连接，等待模型响应 · 第 2 次尝试')
    await render([user, waiting], false); expect(label()).toBeUndefined(); expect(vi.getTimerCount()).toBe(0)
    await render([user, { ...assistant, isComplete: true, toolCalls: [{ id: 'draft', name: 'edit', arguments: {}, status: 'pending' }] }], false); expect(label()).toBeUndefined()

    // Pending retry resets elapsed duration to 0:00 instead of inheriting old turn age
    vi.setSystemTime(2_246_000)
    const oldUser: ChatMessage = { id: 'u-old', role: 'user', content: '继续', timestamp: 1_000 }
    const failedTail: ChatMessage = { id: 'a-failed', role: 'assistant', content: '', timestamp: 2_200_000, isComplete: true, meta: { turnOutcome: { status: 'incomplete', reason: 'provider_activity_interrupted', retryable: true }, providerStats: { outputTokens: 5400 }, retryCheckpointId: 'checkpoint-429' } }
    act(() => beginPendingRetry('session', 'a-failed', 2_246_000))
    await render([oldUser, failedTail], false)
    expect(label()).toBe('正在重试…'); expect(container.querySelector('.prototype-run-duration')?.textContent).toBe('0:00'); expect(container.querySelector('.prototype-run-tokens')).toBeNull()
    act(() => admitPendingRetry('session', 'a-failed'))
    await act(async () => vi.advanceTimersByTime(5_000))
    await render([oldUser, failedTail], false)
    expect(label()).toBe('正在准备请求…'); expect(container.querySelector('.prototype-run-duration')?.textContent).toBe('0:05')
    await act(async () => vi.advanceTimersByTime(10_000))
    await render([oldUser, failedTail, { ...assistant, id: 'a-retry-live', timestamp: 2_261_000, content: '继续生成中', meta: { retryOf: 'checkpoint-429' } }], true)
    expect(label()).toBe('正在回复…'); expect(container.querySelector('.prototype-run-duration')?.textContent).toBe('0:15')
    expect(container.querySelector('.prototype-run-tokens')?.textContent).toBe('5 tokens')
  })
})

describe('PrototypeGoalHistory & PrototypeEditVersions', () => {
  let container: HTMLDivElement, root: Root
  const jump = vi.fn()
  const goal: ChatGoal = { id: 'g', sessionId: 's', sourceMessageId: 'u', text: '完成并验证', status: 'achieved', createdAt: 1, updatedAt: 2, intentRevision: 1, knownTokens: null, usageIncomplete: true, elapsedMs: 1200, durationIncomplete: false, workCount: 1, activeWorkCount: 0, dismissed: true, result: '验证通过' }

  type ArchivePage = SessionHistoryRewindResult<SessionHistoryRewindArchivePage>
  const loadPage = vi.fn<(input: SessionHistoryRewindArchivePageRequest) => Promise<ArchivePage>>()
  const makePage = (ordinal: number, hasMore: boolean): ArchivePage => ({
    ok: true,
    value: {
      sessionId: 'session-1', rewindId: 'rewind-1',
      messagePage: { messages: [{ id: `message-${ordinal}`, role: 'user', content: `archived-${ordinal}`, timestamp: 1, isComplete: true } as RendererHistoryMessage], hasMore, historyRevision: 1, firstHistorySequence: ordinal, lastHistorySequence: ordinal },
    },
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    harness.themePreset = 'light'; harness.locale = 'zh-CN'; harness.overrideInterruptions = false
    jump.mockReset(); harness.goalJump = jump; loadPage.mockReset()
    vi.stubGlobal('workbench', { loadSessionHistoryRewindArchivePage: loadPage })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { harness.goalJump = null; await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  it('renders durable goal history, blocks duplicate manual achievement clicks, and surfaces rejection errors', async () => {
    await act(async () => root.render(<PrototypeGoalHistory goal={goal} />))
    expect(container.querySelector('summary')?.textContent).toBe('目标已达成 · 1s')
    expect(container.querySelector('details')?.open).toBe(false)
    expect(container.textContent).toContain('验证通过')
    expect(container.querySelector('[aria-label="目标信息"]')?.getAttribute('data-hbs-tooltip')).toContain('— tokens')
    await act(async () => container.querySelector('summary')!.click())
    expect(container.querySelector('details')?.open).toBe(true); expect(jump).not.toHaveBeenCalled()
    await act(async () => root.render(<PrototypeGoalHistory goal={{ ...goal, status: 'ended', result: undefined }} />))
    expect(container.querySelector('summary')?.textContent).toBe('目标已结束 · 1s')
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === '定位目标消息')).toBe(false)

    let resolve!: (value: { ok: true }) => void
    const mark = vi.fn(() => new Promise<{ ok: true }>((done) => { resolve = done }))
    await act(async () => root.render(<PrototypeGoalHistory goal={{ ...goal, status: 'paused' }} onMarkAchieved={mark} />))
    const btn = [...container.querySelectorAll('button')].find((b) => b.textContent === '标记目标已达成')!
    await act(async () => { btn.click(); btn.click() })
    expect(mark).toHaveBeenCalledTimes(1); expect(btn.disabled).toBe(true)
    await act(async () => resolve({ ok: true })); expect(btn.disabled).toBe(false)

    const rejectMark = vi.fn(async () => ({ ok: false as const, error: 'chat_goal_changed' }))
    await act(async () => root.render(<PrototypeGoalHistory goal={{ ...goal, status: 'running' }} onMarkAchieved={rejectMark} />))
    await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === '标记目标已达成')!.click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('目标操作未完成')
    expect(container.textContent).toContain('完成并验证')
  })

  it('paginates archived edit versions past 50 pages, stops on close, and guards repeated cursors', async () => {
    let renderedIds: string[] = []
    const renderArchive = (key: string) => act(async () => root.render(
      <PrototypeUiProvider>
        <PrototypeEditVersions key={key} sessionId="session-1" versions={[{ rewindId: 'rewind-1', userMessageId: 'message-1', prefixAnchorMessageId: null, archivedTurnCount: 51, createdAt: 1, status: 'committed', committedMessageId: 'replacement' }]} onClose={() => {}} renderMessages={(messages) => {
          renderedIds = messages.map((m) => m.id)
          return <div data-archive-ready="true">{messages.map((m) => <span key={m.id}>{m.id}</span>)}</div>
        }} />
      </PrototypeUiProvider>,
    ))

    let calls = 0
    loadPage.mockImplementation(async () => {
      calls += 1
      const result = makePage(52 - calls, calls < 51)
      const overlap = makePage(53 - calls, true)
      if (calls > 1 && result.ok && overlap.ok) result.value.messagePage.messages.push(...overlap.value.messagePage.messages)
      return result
    })
    await renderArchive('all-51')
    expect(loadPage).toHaveBeenCalledTimes(51)
    expect(loadPage.mock.calls[1]?.[0].beforeMessageId).toBe('message-51')
    expect(loadPage.mock.calls[50]?.[0].beforeMessageId).toBe('message-2')
    expect(renderedIds).toEqual(Array.from({ length: 51 }, (_, i) => `message-${i + 1}`))

    // Stops requesting pages after close
    loadPage.mockReset(); renderedIds = []
    let resolveFirst!: (value: ArchivePage) => void
    loadPage.mockReturnValueOnce(new Promise<ArchivePage>((r) => { resolveFirst = r })).mockResolvedValue(makePage(1, false))
    await renderArchive('close-early')
    await act(async () => root.render(null))
    await act(async () => resolveFirst(makePage(2, true)))
    expect(loadPage).toHaveBeenCalledTimes(1); expect(renderedIds).toEqual([])

    // Repeated cursor surfaces alert instead of partial archive
    loadPage.mockReset()
    loadPage.mockResolvedValueOnce(makePage(3, true)).mockResolvedValueOnce(makePage(2, true)).mockResolvedValueOnce(makePage(3, true)).mockResolvedValue(makePage(1, false))
    await renderArchive('repeated-cursor')
    expect(loadPage).toHaveBeenCalledTimes(3)
    expect(document.querySelector('[role="alert"]')).not.toBeNull()
    expect(document.querySelector('[data-archive-ready]')).toBeNull()
  })
})
