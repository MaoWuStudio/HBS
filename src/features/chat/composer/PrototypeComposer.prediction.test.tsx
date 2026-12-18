// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import { usePrototypeSessionDraft } from './prototypeSessionDraft'
import { openPredictionHistory, invalidatePredictionHistory } from './predictionHistoryActions'
import { insertComposerReference } from './composerInsertion'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
  type InstructionPredictionRequest,
  type InstructionPredictionSignalInput,
} from '@shared/agents/instructionPrediction'

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  sendRich: vi.fn(),
  select: vi.fn(),
  stop: vi.fn(),
  command: vi.fn(),
  predict: vi.fn(),
  cancelPredict: vi.fn(async () => true),
  recordSignal: vi.fn(),
}))

vi.mock('@/app/workbenchBridge', async (original) => ({
  ...await original<typeof import('@/app/workbenchBridge')>(),
  sendChatMessage: mocks.sendRich,
}))

vi.mock('@/i18n/I18nProvider', async () => {
  const { createTranslator } = await import('@shared/i18n/core')
  const t = createTranslator('zh-CN')
  return { useI18n: () => ({ locale: 'zh-CN' as const, t }) }
})

vi.mock('@hongbaoshu/frontend-api/experimental', async () => {
  const { useWorkbenchStore } = await import('@/store')
  return {
    useHbsFrontendClient: () => ({ capabilities: {}, conversation: { subscribe: useWorkbenchStore.subscribe, getSnapshot: () => ({ sessionId: useWorkbenchStore.getState().currentSessionId, activity: 'idle' }) } }),
    useHbsConversation: () => ({ sessionId: useWorkbenchStore((state) => state.currentSessionId), activity: 'idle' as const, items: [] }),
    useHbsConversationActions: () => ({ send: mocks.send, stop: mocks.stop }),
    useHbsModels: () => ({
      selectedModelId: 'native::gemini-flash',
      items: [{ id: 'native::gemini-flash', name: 'Gemini Flash', source: { id: 'google', name: 'Google' } }],
    }),
    useHbsModelActions: () => ({ select: mocks.select }),
  }
})

import { initialState, useWorkbenchStore } from '@/store'
import { WorkbenchCommandsProvider } from '@/features/commands/workbenchCommands'
import { NativeSurfaceVisibilityProvider } from '@/features/workbench/nativeSurfaceVisibility'
import { armOnboardingCoachmarks } from '@/features/workbench/onboardingCoachmarks'
import { PrototypeComposer } from './PrototypeComposer'

describe('PrototypeComposer instruction prediction & draft completion', () => {
  let container: HTMLDivElement
  let root: Root
  let sessionId: string
  let counter = 0

  beforeEach(() => {
    sessionId = 'pred-session-' + ++counter
    window.localStorage.clear()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 0))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))

    mocks.send.mockReset().mockResolvedValue({ ok: true, value: { sessionId, messageId: 'accepted' } })
    mocks.sendRich.mockReset().mockResolvedValue(undefined)
    mocks.predict.mockReset()
    mocks.cancelPredict.mockReset().mockResolvedValue(true)
    mocks.recordSignal.mockReset().mockResolvedValue({
      settings: DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
      profile: { content: '', updatedAt: null, pendingSignalCount: 1, totalSignalCount: 1 },
    })

    const permissionSelection = {
      schemaVersion: 1,
      sessionId,
      profileId: ':workspace',
      approvalPolicy: 'on-request',
      approvalReviewer: 'user',
      modeId: 'request',
      revision: 1,
      source: 'session-metadata',
    }
    vi.stubGlobal('workbench', {
      getHbsSessionPermissionProfile: vi.fn(async () => ({
        ok: true,
        selection: permissionSelection,
        catalogDigest: `sha256:${'a'.repeat(64)}`,
        catalogGeneration: 1,
        profiles: [],
      })),
      getHbsDefaultPermissionProfile: vi.fn(async () => ({
        ok: true,
        selection: permissionSelection,
        catalogDigest: `sha256:${'a'.repeat(64)}`,
        catalogGeneration: 1,
        profiles: [],
      })),
      listAssetManifests: vi.fn(async () => ({
        roots: { profileRoot: 'F:/profile', workspaceRoot: null },
        assets: [],
        errors: [],
      })),
      readProviderQuotas: vi.fn(async () => ({ generatedAt: 1, channels: [] })),
      getInstructionPredictionState: vi.fn(async () => ({
        settings: DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
        profile: { content: '', updatedAt: null, pendingSignalCount: 0, totalSignalCount: 0 },
      })),
      onInstructionPredictionChanged: vi.fn(() => () => {}),
      predictInstruction: mocks.predict,
      cancelInstructionPrediction: mocks.cancelPredict,
      recordInstructionPredictionSignal: mocks.recordSignal,
    })

    useWorkbenchStore.setState({
      ...initialState,
      connectionStatus: 'connected',
      currentSessionId: sessionId,
      selectedBackendType: 'native_agent',
      selectedModel: 'native::gemini-flash',
      availableModels: [{
        id: 'native::gemini-flash',
        name: 'Gemini 2.5 Flash',
        modelId: 'gemini-2.5-flash',
        provider: 'google',
        providerId: 'google',
        channelName: 'Google',
        channelType: 'api',
        backendType: 'native_agent',
        available: true,
      }],
      sessions: [{
        id: sessionId,
        title: '预测测试',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messageCount: 2,
      }],
      messages: [
        { id: 'u1', role: 'user', content: '把记忆移出工作区', timestamp: Date.now() - 2000, isComplete: true },
        { id: 'a1', role: 'assistant', content: '已完成全部迁移并通过定向单测。', timestamp: Date.now() - 1000, isComplete: true },
      ],
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function mountComposer(visible = true, id = sessionId, draftScope: 'main' | 'side' = 'main', generating?: boolean) {
    await act(async () => {
      root.render(
        <NativeSurfaceVisibilityProvider visible>
          <WorkbenchCommandsProvider>
            <PrototypeComposer
              sessionId={id}
              visible={visible}
              draftScope={draftScope}
              generating={generating}
              onCommand={mocks.command}
              onOpenPermissions={() => {}}
              onOpenLedger={() => {}}
              onOpenSource={() => {}}
            />
          </WorkbenchCommandsProvider>
        </NativeSurfaceVisibilityProvider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
  }

  const historic = {
    id: 'first', requestId: 'local-only', anchorId: 'a1', createdAt: 2, mode: 'next_turn' as const, model: 'local',
    source: 'manual', candidates: [{ id: 'item', text: '可编辑建议', favorite: true }], restorable: true,
  }

  it('restores local history without sampling or persisting text and immediately forgets a cleared suggestion', async () => {
    const read = vi.fn(async () => ({ batches: [historic] }))
    vi.stubGlobal('workbench', { ...window.workbench, predictionHistory: read })
    await mountComposer()
    const el = container.querySelector('textarea')!
    expect(container.querySelector('[data-composer-prediction-ghost]')?.textContent).toBe('可编辑建议')
    expect(el.value).toBe('')
    expect(mocks.predict).not.toHaveBeenCalled()
    expect(mocks.recordSignal).not.toHaveBeenCalled()
    await act(async () => invalidatePredictionHistory(sessionId))
    expect(container.querySelector('[data-composer-prediction-ghost]')).toBeNull()
    expect(mocks.recordSignal).not.toHaveBeenCalled()
  })

  it('keeps a restored candidate outside the textarea layout and folds without discarding or sampling', async () => {
    Object.assign(window.workbench, { predictionHistory: async () => ({ batches: [historic] }) })
    await mountComposer()
    expect(container.querySelector('[aria-label="预测依据与复核"]')).toBeNull()
    expect(container.querySelector('.hbs-composer-editor .hbs-predict-toolbar')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="收起预览"]')!.click())
    expect(container.querySelector<HTMLElement>('[data-composer-prediction-ghost]')?.hidden).toBe(true)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="展开候选"]')!.click())
    expect(container.querySelector<HTMLElement>('[data-composer-prediction-ghost]')?.hidden).toBe(false)
    expect(mocks.predict).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('moves clearing into the history header, keeps favorites and requires an explicit scoped confirmation', async () => {
    const read = vi.fn(async (request: { change?: { action: string } }) =>
      ({ batches: request.change?.action === 'clear' ? [] : [historic] }))
    vi.stubGlobal('workbench', { ...window.workbench, predictionHistory: read })
    await mountComposer()
    await act(async () => { openPredictionHistory(sessionId, 'main', { messageId: 'a1' }) })
    const dialog = document.querySelector<HTMLDialogElement>('dialog.hbs-prediction-history')!
    const header = dialog.querySelector('header')!
    const button = (text: string) => [...header.querySelectorAll('button')].find(node => node.textContent === text)!
    expect(dialog.querySelector('footer')).toBeNull()
    expect(header.textContent).toContain('清空本条历史只看收藏')
    await act(async () => button('只看收藏').click())
    await act(async () => button('清空本条历史').click())
    expect(header.textContent).toContain('全部预测和收藏')
    await act(async () => button('取消').click())
    expect(button('只看收藏').getAttribute('aria-pressed')).toBe('true')
    expect(read.mock.calls.some(([item]) => item.change)).toBe(false)
    await act(async () => button('清空本条历史').click())
    await act(async () => button('确认清空').click())
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId, messageId: 'a1', change: { action: 'clear' } }))
    expect(header.querySelector('[data-clear-history]')).toBeNull()
    expect(mocks.predict).not.toHaveBeenCalled()
  })

  it('previews a history candidate at the original selection without changing the real draft, then accepts once', async () => {
    const read = vi.fn(async () => ({ batches: [{ ...historic, restorable: false }] }))
    vi.stubGlobal('workbench', { ...window.workbench, predictionHistory: read })
    await mountComposer()
    const el = container.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, '先看看这里吧')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    el.setSelectionRange(1, 5)
    await act(async () => {
      expect(openPredictionHistory(sessionId, 'side', { messageId: 'a1' })).toBe(false)
      expect(openPredictionHistory(sessionId, 'main', { messageId: 'a1' })).toBe(true)
    })
    const preview = [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(b => b.textContent === '预览替换选区')
    await act(async () => preview!.click())
    expect(el.value).toBe('先看看这里吧')
    expect(container.querySelector('[data-composer-prediction-ghost]')?.textContent).toBe('先可编辑建议吧')
    await act(async () => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    expect(el.value).toBe('先可编辑建议吧')
    expect(mocks.predict).not.toHaveBeenCalled()
    expect(mocks.recordSignal).not.toHaveBeenCalled()
  })

  it('keeps a reroll alive while hiding the previous result and deduplicates using only this batch', async () => {
    const response = { status: 'ok', mode: 'next_turn', candidates: ['旧候选'] }
    let finish!: (value: unknown) => void
    mocks.predict.mockResolvedValueOnce(response).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await mountComposer()
    await act(async () => container.querySelector<HTMLButtonElement>('[data-composer-predict-trigger]')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="换个思路"]')!.click())
    expect(mocks.predict.mock.calls[1]?.[0]).toMatchObject({ excludeCandidates: ['旧候选'], trigger: 'manual' })
    await act(async () => finish({ ...response, candidates: ['新候选'] }))
    expect(container.querySelector('[data-composer-prediction-ghost]')?.textContent).toBe('新候选')
  })

  it.each(['/predict','／predict 继续整理','/预测 整理', '/predict 先看\n仓库'])('consumes only the explicit prediction prefix once: %s',async value=>{
    mocks.predict.mockImplementation(async (req: InstructionPredictionRequest)=>({status:'ok',requestId:req.requestId,mode:'next_turn',candidates:['/predict']}))
    await mountComposer()
    const el=container.querySelector('textarea')!
    el.focus()
    await act(async()=>{
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(el,value)
      el.dispatchEvent(new Event('input',{bubbles:true}))
    })
    const key=(key:string)=>act(async()=>{el.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}))})
    await key('Enter')
    expect(mocks.predict).toHaveBeenCalledTimes(1)
    expect(mocks.predict.mock.calls[0][0].draftText).toBe(value.replace(/^[/／](predict|预测) ?/u,''))
    await key('Tab')
    await key('Enter')
    expect(mocks.predict).toHaveBeenCalledTimes(1)
  })

  it('does not teach the typing profile from unclassified text restored by native redo', async () => {
    await mountComposer()
    const textarea = container.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, '重新出现的听写')
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'historyRedo' }))
    })
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    expect(mocks.recordSignal).not.toHaveBeenCalled()
  })

  it('triggers multi-candidate ghost prediction via hotkey/button, cycles 1/3 -> 2/3, accepts on Tab, and records accepted_edited feedback on send', async () => {
    mocks.predict.mockImplementation(async (req: InstructionPredictionRequest) => ({
      status: 'ok',
      requestId: req.requestId,
      mode: 'next_turn',
      candidates: [
        '还有什么没做？列个表给我',
        '审查一下当前的 git diff',
        '把这批修改直接提交',
      ],
      modelUsed: { provider: 'google', model: 'gemini-2.5-flash' },
    }))

    await mountComposer()
    const textarea = container.querySelector('textarea')!
    const triggerBtn = container.querySelector<HTMLButtonElement>('[data-composer-predict-trigger]')!
    expect(triggerBtn).toBeTruthy()
    expect(triggerBtn.hasAttribute('title')).toBe(false)
    expect(triggerBtn.dataset.hbsTooltip).toBe(triggerBtn.getAttribute('aria-label'))
    expect(triggerBtn.dataset.hbsTooltipShortcut).toBe('Ctrl+J')

    await act(async () => {
      triggerBtn.click()
    })

    expect(mocks.predict).toHaveBeenCalledTimes(1)
    expect(mocks.predict.mock.calls[0]?.[0]).toMatchObject({
      sessionId,
      draftText: '',
      trigger: 'manual',
    })

    const ghost = container.querySelector('[data-composer-prediction-ghost]')
    expect(ghost?.textContent).toBe('还有什么没做？列个表给我')
    expect(textarea.getAttribute('placeholder')).toBe('')
    expect(container.textContent).toContain('1/3')

    const next = container.querySelector<HTMLButtonElement>('[aria-label="下一条预测候选"]')!
    expect(next.dataset.hbsTooltip).toBe('下一条预测候选')
    expect(next.dataset.hbsTooltipShortcut).toBe('Alt+]')
    expect(next.hasAttribute('title')).toBe(false)

    // Cycle to 2nd candidate with Alt+]
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: ']', altKey: true, bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('[data-composer-prediction-ghost]')?.textContent).toBe('审查一下当前的 git diff')
    expect(container.textContent).toContain('2/3')

    // Accept on Tab
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(textarea.value).toBe('审查一下当前的 git diff')
    expect(container.querySelector('[data-composer-prediction-ghost]')).toBeNull()

    // User tweaks the accepted suggestion before sending -> golden accepted_edited signal!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, '审查一下当前的 git diff，没问题就提交')
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
    })
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(mocks.recordSignal).toHaveBeenCalledTimes(1)
    const recorded: InstructionPredictionSignalInput = mocks.recordSignal.mock.calls[0]![0]
    expect(recorded).toMatchObject({
      sessionId,
      userMessage: '审查一下当前的 git diff，没问题就提交',
      feedback: {
        outcome: 'accepted_edited',
        suggestedText: '审查一下当前的 git diff',
      },
    })
  })

  it('retains a long inline completion during focus loss and caret movement, without changing the draft', async () => {
    let finish!: (reply: unknown) => void
    mocks.predict.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await mountComposer()
    const textarea = container.querySelector('textarea')!
    const trigger = container.querySelector<HTMLButtonElement>('[data-composer-predict-trigger]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, '先看')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { trigger.click() })
    const candidate = '当前工作区和文件状态。'.repeat(30)
    const outside = document.createElement('textarea')
    container.append(outside)
    await act(async () => {
      outside.focus()
      window.dispatchEvent(new Event('blur'))
      finish({ status: 'ok', mode: 'completion', candidates: [candidate] })
    })
    expect(document.activeElement).toBe(outside)
    const mirror = container.querySelector<HTMLElement>('[data-composer-prediction-ghost]')!
    expect(mirror.parentElement).toBe(textarea.parentElement)
    expect(mirror.textContent).toBe('先看' + candidate)
    expect(container.querySelector('.hbs-predict-toolbar')?.textContent).not.toContain(candidate)
    expect(textarea.value).toBe('先看')
    textarea.setSelectionRange(0, 0)
    textarea.dispatchEvent(new Event('selectionchange'))
    expect(mirror.hidden).toBe(true)
    textarea.setSelectionRange(2, 2)
    textarea.dispatchEvent(new Event('selectionchange'))
    expect(mirror.hidden).toBe(false)
    expect(mocks.predict).toHaveBeenCalledOnce()
    expect(mocks.recordSignal).not.toHaveBeenCalled()
    outside.remove()
  })

  it('does not move a selection, hides a late suggestion during composition and resumes on IME cancel', async () => {
    let finish!: (reply: unknown) => void
    mocks.predict.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    await mountComposer()
    const textarea = container.querySelector('textarea')!
    const trigger = container.querySelector<HTMLButtonElement>('[data-composer-predict-trigger]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, '先看这个')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    textarea.setSelectionRange(1, 3)
    await act(async () => { trigger.click() })
    expect(mocks.predict).not.toHaveBeenCalled()
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 3])
    textarea.setSelectionRange(4, 4)
    await act(async () => { trigger.click() })
    expect(mocks.predict).toHaveBeenCalledOnce()
    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      finish({ status: 'ok', mode: 'completion', candidates: ['旧建议'] })
    })
    expect(mocks.cancelPredict).not.toHaveBeenCalled()
    expect(textarea.value).toBe('先看这个')
    expect(container.querySelector('[data-composer-prediction-ghost]')).toBeNull()
    await act(async () => { textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })) })
    expect(container.querySelector('[data-composer-prediction-ghost]')?.textContent).toBe('先看这个旧建议')
    expect(mocks.predict).toHaveBeenCalledOnce()
  })

  function previewControls() {
    const el = container.querySelector('textarea')!
    return {
      el,
      ghost: () => container.querySelector('[data-composer-prediction-ghost]')?.textContent,
      trigger: async () => act(async () => container.querySelector<HTMLButtonElement>('[data-composer-predict-trigger]')!.click()),
      edit: async (text: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text)
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
      }),
      key: async (key: string, extra: KeyboardEventInit = {}) => act(async () => {
        el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }))
      }),
    }
  }

  it('sends an accepted follow-up once to the existing conversation despite stale draft metadata', async () => {
    const text = '先帮我看看工作区里有什么文件吧'
    const finalizeSessionDraft = vi.fn().mockRejectedValue(new Error('finalize_session_draft_adopted'))
    Object.assign(window.workbench, { finalizeSessionDraft })
    mocks.predict.mockResolvedValueOnce({ status: 'ok', mode: 'next_turn', candidates: [text] })
    const { sessions, messages } = useWorkbenchStore.getState()
    useWorkbenchStore.setState({ sessions: [{ ...sessions[0]!, metadata: {
      [PROVISIONAL_SESSION_METADATA_KEY]: { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'old', createdAt: 1 },
    } }] })
    function MainComposer() {
      const draft = usePrototypeSessionDraft()
      return <PrototypeComposer sessionId={sessionId}
        prepareSessionBeforeSend={draft.isPendingDraftSession(sessionId) ? draft.ensureSessionBeforeSend : undefined}
        onCommand={mocks.command} onOpenPermissions={() => {}} onOpenLedger={() => {}} onOpenSource={() => {}} />
    }
    await act(async () => root.render(<NativeSurfaceVisibilityProvider visible>
      <WorkbenchCommandsProvider><MainComposer /></WorkbenchCommandsProvider>
    </NativeSurfaceVisibilityProvider>))
    const { el, trigger, key } = previewControls()
    await trigger()
    await key('Tab')
    expect(el.value).toBe(text)
    expect(mocks.send).not.toHaveBeenCalled()
    await key('Enter')
    expect(finalizeSessionDraft).not.toHaveBeenCalled()
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ target: { kind: 'session', sessionId }, text })
    expect(mocks.sendRich).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().messages).toBe(messages)
  })

  it('retains an in-flight reply and the selected index across page visibility and reversible edits', async () => {
    let finish!: (result: unknown) => void
    mocks.predict.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const usage = vi.fn(async () => {})
    Object.assign(window.workbench, { recordPredictionUsage: usage })
    await mountComposer()
    const { trigger, ghost, edit, key } = previewControls()
    await trigger()
    await mountComposer(false)
    await act(async () => finish({ status: 'ok', mode: 'next_turn', candidates: ['一', '二号'] }))
    expect(ghost()).toBeUndefined()
    expect(usage).not.toHaveBeenCalled()
    await mountComposer()
    await key(']', { altKey: true })
    await edit('二')
    expect(ghost()).toBeUndefined()
    await edit('')
    await mountComposer(false)
    await mountComposer()
    expect(ghost()).toBe('二号')
    expect(usage.mock.calls.map((call: unknown[]) => call[1])).toEqual(['shown', 'switched'])
    await key('Escape')
    await edit('二')
    await edit('')
    expect(ghost()).toBeUndefined()
    expect(mocks.predict).toHaveBeenCalledOnce()
    expect(mocks.cancelPredict).not.toHaveBeenCalled()
  })

  it('keeps automatic replies quiet while typing, then matches locally after a partial acceptance', async () => {
    Object.assign(window.workbench, { getInstructionPredictionState: async () => ({
      settings: { ...DEFAULT_INSTRUCTION_PREDICTION_SETTINGS, autoTriggerAfterTurn: true },
      profile: { content: '', updatedAt: null, pendingSignalCount: 0, totalSignalCount: 0 },
    }) })
    mocks.predict.mockResolvedValue({ status: 'ok', mode: 'next_turn', candidates: ['请帮我检查草稿是否保存'] })
    await mountComposer(true, sessionId, 'main', true)
    await mountComposer(true, sessionId, 'main', false)
    const { edit, key, ghost, el } = previewControls()
    expect(mocks.predict).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'auto_after_turn' }))
    await edit('请')
    expect(ghost()).toBeUndefined()
    await edit('')
    expect(ghost()).toBe('请帮我检查草稿是否保存')
    await key('ArrowRight', { ctrlKey: true })
    expect(el.value).toBe('请帮我检')
    await edit('请帮我检查草稿')
    expect(ghost()).toBe('请帮我检查草稿是否保存')
    await key('Tab')
    expect(el.value).toBe('请帮我检查草稿是否保存')
    expect(mocks.predict).toHaveBeenCalledOnce()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('filters compatible continuations locally, inserts only the suffix and preserves typed attribution', async () => {
    mocks.predict.mockResolvedValueOnce({ status: 'ok', mode: 'completion', candidates: ['检查草稿', '保留原文', '检查状态'] })
    await mountComposer()
    const { trigger, ghost, edit, key, el } = previewControls()
    await edit('先')
    await trigger()
    await edit('先检')
    expect(ghost()).toBe('先检查草稿')
    expect(container.textContent).toContain('1/2')
    await key(']', { altKey: true })
    expect(ghost()).toBe('先检查状态')
    await edit('先核对')
    expect(ghost()).toBeUndefined()
    await edit('先检查')
    expect(ghost()).toBe('先检查状态')
    await key('Tab')
    expect(el.value).toBe('先检查状态')
    expect(ghost()).toBeUndefined()
    await key('Enter')
    expect(mocks.recordSignal).toHaveBeenCalledWith(expect.objectContaining({
      feedback: expect.objectContaining({ insertionStart: 3, insertedText: '状态', suggestedText: '检查状态' }),
      origins: [{ start: 0, end: 3, source: 'typed' }, { start: 3, end: 5, source: 'prediction' }],
    }))
    expect(mocks.predict).toHaveBeenCalledOnce()
  })

  it('isolates session and side previews, restores only with the original answer and declines a new anchor', async () => {
    mocks.predict.mockResolvedValue({ status: 'ok', mode: 'next_turn', candidates: ['原会话的建议'] })
    await mountComposer()
    const { trigger, ghost } = previewControls()
    await trigger()
    await mountComposer(true, sessionId, 'side')
    expect(ghost()).toBeUndefined()
    await mountComposer(true, 'another')
    expect(ghost()).toBeUndefined()
    await mountComposer()
    expect(ghost()).toBe('原会话的建议')
    await mountComposer(false)
    await act(async () => useWorkbenchStore.setState({
      messages: [{ role: 'assistant', id: 'new', timestamp: 50, content: '新的回复', isComplete: true }],
    }))
    await mountComposer()
    expect(ghost()).toBeUndefined()
    expect(mocks.predict).toHaveBeenCalledOnce()
  })

  it('retires a candidate after a material change or an answer edited under the same message id', async () => {
    mocks.predict.mockResolvedValue({ status: 'ok', mode: 'next_turn', candidates: ['旧建议'] })
    await mountComposer()
    const { trigger, ghost } = previewControls()
    await trigger()
    await act(async () => { insertComposerReference({ kind: 'quote', quote: { text: '引用', sourceRole: 'assistant', scope: 'selection' } }) })
    expect(ghost()).toBeUndefined()
    await trigger()
    expect(ghost()).toBe('旧建议')
    await act(async () => {
      insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'proof.txt', content: 'YWJjZA==', mimeType: 'text/plain' } })
    })
    expect(ghost()).toBeUndefined()
    await trigger()
    await act(async () => useWorkbenchStore.setState(state => ({
      messages: state.messages.map(message => message.id === 'a1' ? { ...message, content: '已修改' } : message),
    })))
    expect(ghost()).toBeUndefined()
  })

  it('retires hidden suggestions when history is invalidated, including pending requests', async () => {
    let finish!: (result: unknown) => void
    mocks.predict.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await mountComposer()
    const { trigger, ghost } = previewControls()
    await trigger()
    await mountComposer(false)
    await act(async () => invalidatePredictionHistory(sessionId))
    expect(mocks.cancelPredict).toHaveBeenCalledOnce()
    await act(async () => finish({ status: 'ok', mode: 'next_turn', candidates: ['已失效'] }))
    await mountComposer()
    expect(ghost()).toBeUndefined()
  })

  it('cycles only compatible suffixes after partial acceptance and keeps the draft editable', async () => {
    mocks.predict.mockResolvedValue({ status: 'ok', mode: 'next_turn', candidates: ['先核实一下预算。', '先核实一下缓存。', '现在开工。'] })
    await mountComposer()
    const textarea = container.querySelector('textarea')!
    const press = async (key: string, extra: KeyboardEventInit = {}) => act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }))
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-composer-predict-trigger]')!.click() })
    await press('ArrowRight', { ctrlKey: true })
    expect(textarea.value).toBe('先核实一')
    await press(']', { altKey: true })
    expect(container.querySelector('[data-composer-prediction-ghost]')?.textContent).toBe('先核实一下缓存。')
    await press('Tab')
    expect(textarea.value).toBe('先核实一下缓存。')
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('completes partial drafts via Ctrl+J shortcut, supports partial/full ArrowRight accept, and dismisses cleanly on Escape without hijacking IME composition', async () => {
    mocks.predict.mockImplementation(async (req: InstructionPredictionRequest) => ({
      status: 'ok',
      requestId: req.requestId,
      mode: 'completion',
      candidates: ['方案 A 和方案 B 展开对比一下'],
      modelUsed: { provider: 'google', model: 'gemini-2.5-flash' },
    }))

    await mountComposer()
    const textarea = container.querySelector('textarea')!
    const triggerBtn = container.querySelector<HTMLButtonElement>('[data-composer-predict-trigger]')!
    // Prediction trigger sits directly in the single-row footer, never inside .hbs-composer-extra-controls
    expect(triggerBtn.closest('.hbs-composer-extra-controls')).toBeNull()

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, '把搁置的')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)

    // Trigger via Ctrl+J
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true, cancelable: true }))
    })

    expect(mocks.predict).toHaveBeenCalledWith(expect.objectContaining({
      draftText: '把搁置的',
      trigger: 'manual',
    }))
    expect(container.querySelector('[data-composer-prediction-ghost]')?.textContent).toBe('把搁置的方案 A 和方案 B 展开对比一下')

    // IME composing Tab must NOT accept ghost text prematurely
    await act(async () => {
      const imeTab = new KeyboardEvent('keydown', { key: 'Tab', isComposing: true, bubbles: true, cancelable: true })
      textarea.dispatchEvent(imeTab)
    })
    expect(textarea.value).toBe('把搁置的')
    expect(container.querySelector('[data-composer-prediction-ghost]')).not.toBeNull()

    // Escape dismisses ghost text while preserving user's partial draft
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(textarea.value).toBe('把搁置的')
    expect(container.querySelector('[data-composer-prediction-ghost]')).toBeNull()

    // Clear draft before unmount so the shared in-memory session draft buffer resets
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, '')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
  })

  it('recalls sent session history on ArrowUp/ArrowDown without bleeding into prediction, and triggers prediction on empty ArrowDown with ArrowRight accept', async () => {
    useWorkbenchStore.setState({
      messages: [
        { id: 'u1', role: 'user', content: '第一条指令\n第二行补充', timestamp: Date.now() - 3000, isComplete: true },
        { id: 'a1', role: 'assistant', content: '收到。', timestamp: Date.now() - 2500, isComplete: true },
        { id: 'u2', role: 'user', content: '最近一条已发消息', timestamp: Date.now() - 2000, isComplete: true },
        { id: 'a2', role: 'assistant', content: '处理完毕。', timestamp: Date.now() - 1000, isComplete: true },
      ],
    })
    mocks.predict.mockImplementation(async (req: InstructionPredictionRequest) => ({
      status: 'ok',
      requestId: req.requestId,
      mode: 'next_turn',
      candidates: ['运行定向测试验证改动'],
      modelUsed: { provider: 'google', model: 'gemini-2.5-flash' },
    }))

    await mountComposer()
    const textarea = container.querySelector('textarea')!
    textarea.focus()

    // ArrowUp recalls newest user message, then older multiline user message
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(textarea.value).toBe('最近一条已发消息')

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(textarea.value).toBe('第一条指令\n第二行补充')

    // ArrowDown on last line advances back to newer message, then stops at empty input without triggering prediction yet
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(textarea.value).toBe('最近一条已发消息')

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(textarea.value).toBe('')
    expect(mocks.predict).not.toHaveBeenCalled()

    // Now on empty input, pressing ArrowDown triggers instruction prediction
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(mocks.predict).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-composer-prediction-ghost]')?.textContent).toBe('运行定向测试验证改动')

    // Ctrl+ArrowRight partially accepts a chunk, then ArrowRight accepts the remainder
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(textarea.value).toBe('运行定向')
    expect(container.querySelector('[data-composer-prediction-ghost]')?.textContent).toBe('运行定向测试验证改动')

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(textarea.value).toBe('运行定向测试验证改动')
    expect(container.querySelector('[data-composer-prediction-ghost]')).toBeNull()
  })

  it('disables prompt prediction button and shortcuts when the conversation has no messages', async () => {
    useWorkbenchStore.setState({
      currentSessionId: null,
      sessions: [],
      messages: [],
    })

    await act(async () => {
      root.render(
        <NativeSurfaceVisibilityProvider visible>
          <WorkbenchCommandsProvider>
            <PrototypeComposer
              sessionId={null}
              onCommand={mocks.command}
              onOpenPermissions={() => {}}
              onOpenLedger={() => {}}
              onOpenSource={() => {}}
            />
          </WorkbenchCommandsProvider>
        </NativeSurfaceVisibilityProvider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    const textarea = container.querySelector('textarea')!
    const triggerBtn = container.querySelector<HTMLButtonElement>('[data-composer-predict-trigger]')!
    expect(triggerBtn.disabled).toBe(true)
    expect(triggerBtn.dataset.emptyConversation).toBe('true')
    expect(triggerBtn.getAttribute('aria-label')).toBe('发送第一条消息后即可使用提示词预测')
    expect(triggerBtn.dataset.hbsTooltip).toBe('发送第一条消息后即可使用提示词预测')
    expect(triggerBtn.dataset.hbsTooltipShortcut).toBeUndefined()

    await act(async () => {
      triggerBtn.click()
      textarea.focus()
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true, cancelable: true }))
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })

    expect(mocks.predict).not.toHaveBeenCalled()
  })

  it('shows the prompt prediction coachmark after the first sent message and dismisses it when clicked', async () => {
    armOnboardingCoachmarks({ reset: true })
    useWorkbenchStore.setState({
      currentSessionId: sessionId,
      sessions: [{ id: sessionId, title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0 }],
      messages: [],
    })
    mocks.predict.mockImplementation(async (req: InstructionPredictionRequest) => ({
      status: 'ok',
      requestId: req.requestId,
      mode: 'next_turn',
      candidates: ['继续展开说明一下'],
      modelUsed: { provider: 'google', model: 'gemini-2.5-flash' },
    }))

    await mountComposer()
    expect(document.querySelector('[data-onboarding-coachmark="prompt-prediction"]')).toBeNull()

    const textarea = container.querySelector('textarea')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, '你好')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    // Simulate the first turn settling into the conversation store.
    await act(async () => {
      useWorkbenchStore.setState({
        messages: [
          { id: 'u-first', role: 'user', content: '你好', timestamp: Date.now() - 100, isComplete: true },
          { id: 'a-first', role: 'assistant', content: '你好，我在。', timestamp: Date.now(), isComplete: true },
        ],
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    const coachmark = document.querySelector('[data-onboarding-coachmark="prompt-prediction"]')
    expect(coachmark?.textContent).toContain('试试点击这里，使用提示词预测功能')

    const triggerBtn = container.querySelector<HTMLButtonElement>('[data-composer-predict-trigger]')!
    expect(triggerBtn.disabled).toBe(false)
    await act(async () => {
      triggerBtn.click()
    })

    expect(document.querySelector('[data-onboarding-coachmark="prompt-prediction"]')).toBeNull()
    expect(mocks.predict).toHaveBeenCalledTimes(1)
  })
})
