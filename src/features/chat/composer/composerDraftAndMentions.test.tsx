// SPDX-License-Identifier: MPL-2.0
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComposerDraftAsset, ComposerDraftRecord, ComposerDraftRequest, ComposerDraftResult } from '@shared/chat/chatComposerDraft'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import type { TerminalQuoteEvent } from '@shared/terminal/terminalWorkbench'
import type { WorkspaceDirectoryPage, WorkspaceFileChangeBatch, WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import { initialState, useWorkbenchStore, type ModelOption } from '@/store'
import { useComposerDraftPersistence } from './composerDraftPersistence'
import { receiveComposerInsertions } from './composerInsertion'
import { ComposerInsertionBridge } from './ComposerInsertionBridge'
import type { PrototypeComposerProps } from './prototypeComposerTypes'
import { usePrototypeComposerViewModel } from './prototypeComposerViewModel'
import { ensureMainConversationDraft, usePrototypeSessionDraft } from './prototypeSessionDraft'
import { useComposerWorkspaceMentions } from './useComposerWorkspaceMentions'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('useComposerDraftPersistence and ComposerInsertionBridge', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['serialized', 'opaque'] as const)('restores a Goal draft with a %s signature while retaining submission identity and attachments', async signatureKind => {
    const previousAttachments = useWorkbenchStore.getState().pendingAttachments
    useWorkbenchStore.setState({ pendingAttachments: [] })
    const key = { scope: 'main' as const, sessionId: `goal-draft-${signatureKind}` }
    const body = { text: '/goal Complete the work', quotes: [], attachments: ['file'], expandedQuotes: {} }
    const request = {
      type: 'goal_create', sessionId: key.sessionId, goalId: 'original-goal',
      send: {
        sessionId: key.sessionId, requestId: 'original-request', content: 'Complete the work', backendType: 'native_agent', thinkingTier: 'off',
        userTurn: { version: 1, messageId: 'original-user', displayContent: 'Complete the work', attachments: [{ type: 'file', name: 'kept.txt', mimeType: 'text/plain', content: 'aGk=' }] },
      },
    }
    const signature = signatureKind === 'serialized' ? JSON.stringify({ content: 'Complete the work', goalDraft: true, files: [{ name: 'kept.txt', contentLength: 4 }] }) : 'opaque-signature'
    let assets: ComposerDraftAsset[] = [
      { id: 'file', kind: 'attachment', json: JSON.stringify({ id: 'original-file', name: 'kept.txt', type: 'file', mimeType: 'text/plain', size: 2, content: 'aGk=' }) },
      { id: 'pending', kind: 'submission', json: JSON.stringify({ signature, request }) },
    ]
    let record: ComposerDraftRecord = {
      ...key, revision: 1, mutationId: 'old', updatedAt: 1,
      document: { version: 1, textRevision: 0, body, submission: { textRevision: 0, requestId: 'original-request', messageId: 'original-user', requestAssetId: 'pending', body } },
    }
    const bridge = vi.fn(async (input: ComposerDraftRequest): Promise<ComposerDraftResult> => {
      if (input.type === 'write') {
        record = { ...record, revision: record.revision + 1, mutationId: input.mutationId, document: input.document }
        assets = [...assets.filter(asset => !input.assets.some(next => next.id === asset.id)), ...input.assets]
      }
      return { ok: true, record, assets }
    })
    let owner!: ReturnType<typeof useComposerDraftPersistence>
    function Probe() { owner = useComposerDraftPersistence(key.scope, key.sessionId); return null }
    const container = document.createElement('div'), root = createRoot(container)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { composerDraft: bridge })
    try {
      await act(async () => root.render(<Probe />))
      expect(owner.state.loaded).toBe(true)
      expect(owner.state.error).toBeNull()
      expect(owner.state).not.toHaveProperty('goalBudget')
      expect(owner.state.draft).toMatchObject({ text: body.text, attachments: [{ name: 'kept.txt', content: 'aGk=' }] })
      const pending = owner.current().submission!
      expect(pending.request).toEqual(request)
      if (signatureKind === 'serialized') expect(JSON.parse(pending.signature)).toEqual({ content: 'Complete the work', goalDraft: true, files: [{ name: 'kept.txt', contentLength: 4 }] })
      else expect(pending.signature).toBe(signature)
      await act(async () => owner.prepareSubmission(pending))
      expect(record.document).not.toHaveProperty('goalBudget')
      expect(record.document.submission).toMatchObject({ requestId: 'original-request', messageId: 'original-user' })
      const persisted = assets.find(asset => asset.id === record.document.submission!.requestAssetId)!
      expect(persisted.json).not.toContain('aGk=')
      expect(JSON.parse(persisted.json).request.send.userTurn.attachments[0]).toMatchObject({ draftContentAssetId: 'file' })
      const restoredKey = { ...key, sessionId: key.sessionId + '-restored' }
      function Restored() { owner = useComposerDraftPersistence(restoredKey.scope, restoredKey.sessionId); return null }
      await act(async () => root.render(<Restored />))
      expect(owner.state.submission?.request).toEqual(request)
    } finally {
      await act(async () => root.unmount())
      useWorkbenchStore.setState({ pendingAttachments: previousAttachments })
    }
  })

  it('recovers from composer_draft_conflict by refreshing expectedRevision and clearing pendingWrite', async () => {
    vi.useFakeTimers()
    const key = { scope: 'main' as const, sessionId: 'conflict-recovery-session' }
    let serverRecord: ComposerDraftRecord = {
      ...key, revision: 1, mutationId: 'initial', updatedAt: 1,
      document: { version: 1, textRevision: 0, body: { text: '', quotes: [], attachments: [], expandedQuotes: {} }, edit: { messageId: 'old-msg', stash: null } },
    }
    let injectedConflict = false
    const bridge = vi.fn(async (input: ComposerDraftRequest): Promise<ComposerDraftResult> => {
      if (input.type === 'read') return { ok: true, record: serverRecord, assets: [] }
      if (input.type === 'write') {
        if (!injectedConflict) {
          injectedConflict = true
          serverRecord = { ...serverRecord, revision: 5, mutationId: 'concurrent-server-settle', document: { version: 1, textRevision: 1, body: { text: '', quotes: [], attachments: [], expandedQuotes: {} } } }
          return { ok: false, error: 'composer_draft_conflict', record: serverRecord }
        }
        expect(input.expectedRevision).toBe(5)
        serverRecord = { ...serverRecord, revision: serverRecord.revision + 1, mutationId: input.mutationId, document: input.document }
        return { ok: true, record: serverRecord, assets: [] }
      }
      return { ok: false, error: 'unsupported' }
    })
    let owner!: ReturnType<typeof useComposerDraftPersistence>
    function Probe() { owner = useComposerDraftPersistence(key.scope, key.sessionId); return null }
    const container = document.createElement('div'), root = createRoot(container)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { composerDraft: bridge })
    try {
      await act(async () => root.render(<Probe />))
      expect(owner.state.loaded).toBe(true)
      await act(async () => {
        owner.detachEdit()
        owner.setDraft(current => ({ ...current, text: 'fresh message after conflict' }))
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(300) })
      expect(owner.state.error).toBeNull()
      expect(serverRecord.revision).toBe(6)
      expect(serverRecord.document.edit).toBeUndefined()
      expect(serverRecord.document.body.text).toBe('fresh message after conflict')
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('routes Host terminal quotes to the captured session and preserves exact legacy selection events', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    let quote!: (event: TerminalQuoteEvent) => void
    const unsubscribe = vi.fn()
    vi.stubGlobal('workbench', { onTerminalWorkbenchQuote: (listener: typeof quote) => { quote = listener; return unsubscribe } })
    const container = document.createElement('div'), root = createRoot(container), target = vi.fn(), other = vi.fn()
    const stop = receiveComposerInsertions(target, { scope: 'main', sessionId: 'target' }), stopOther = receiveComposerInsertions(other)
    try {
      act(() => root.render(<ComposerInsertionBridge />))
      quote({ sessionId: 'target', toAi: true, reference: { id: 'ref', terminalId: 'terminal', title: '终端 1', command: 'echo test', text: 'test', address: 'hongbaoshu://terminal-output/ref', totalCharacters: 4, previewOnly: false } })
      expect(other).not.toHaveBeenCalled()
      expect(target).toHaveBeenCalledWith(expect.objectContaining({ kind: 'quote', defaultText: expect.any(String), quote: expect.objectContaining({ text: expect.stringContaining('hongbaoshu://terminal-output/ref') }) }))

      const text = `  selected original\r\n${'indented content  '.repeat(1000)}\r\n`
      window.dispatchEvent(new CustomEvent('hbs:chat-composer-quote', { detail: { quote: { sourceMessageId: 'message-1', sourceRole: 'assistant', isSelection: true, text } } }))
      expect(other).toHaveBeenCalledWith({ kind: 'quote', quote: { text, sourceRole: 'assistant', scope: 'selection', sourceMessageId: 'message-1' } })
    } finally { act(() => root.unmount()); stop(); stopOther() }
    expect(unsubscribe).toHaveBeenCalledOnce()
  })
})

describe('usePrototypeSessionDraft', () => {
  let controller: ReturnType<typeof usePrototypeSessionDraft>
  let container: HTMLDivElement
  let root: Root
  const realSetSession = useWorkbenchStore.getState().setSession
  const create = vi.fn<Window['workbench']['createSession']>()
  const finalize = vi.fn<Window['workbench']['finalizeSessionDraft']>()
  const abort = vi.fn<Window['workbench']['abortProvisionalSession']>()
  const promoteTerminal = vi.fn<(sessionId: string) => Promise<void>>()

  function Probe() { controller = usePrototypeSessionDraft(); return null }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    create.mockReset(); finalize.mockReset(); abort.mockReset(); promoteTerminal.mockReset()
    promoteTerminal.mockResolvedValue(undefined)
    create.mockImplementation(async (input) => ({ id: 'owned-draft', title: input.title, createdAt: 1, updatedAt: 1, metadata: input.initialMetadata ?? null, provisional: true, provisionalOwnerToken: 'owner-token' }))
    finalize.mockImplementation(async (input) => ({ sessionId: input.sessionId, title: input.title, updatedAt: 2, taskDescription: input.taskDescription, metadata: create.mock.calls.at(-1)?.[0].initialMetadata ?? null }))
    abort.mockResolvedValue({ aborted: true, reason: 'aborted' })
    vi.stubGlobal('workbench', { createSession: create, finalizeSessionDraft: finalize, abortProvisionalSession: abort, terminalWorkbenchPromoteDraft: promoteTerminal })
    const workspace = { id: 'workspace', name: 'Workspace', path: 'F:/workspace', branch: 'main' }
    useWorkbenchStore.setState({ ...initialState, currentSessionId: null, sessions: [], currentWorkspace: workspace, workspaces: [workspace], preferredWorkspaceCollectionId: 'collection-a', setSession: (id) => useWorkbenchStore.setState({ currentSessionId: id }) })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(<Probe />))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useWorkbenchStore.setState({ ...initialState, setSession: realSetSession })
    vi.unstubAllGlobals()
  })

  it('captures workspace/collection, keeps selected channel for shared model IDs, and announces adoption while finalizing', async () => {
    await act(async () => { expect(await controller.ensureSessionBeforeSend({ content: 'Full first turn', now: 2 })).toBe('owned-draft') })
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ provisional: true, initialMetadata: expect.objectContaining({ preferredWorkspaceId: 'workspace', preferredWorkspacePath: 'F:/workspace', preferredWorkspaceCollectionId: 'collection-a' }) }))
    expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'owned-draft', provisionalOwnerToken: 'owner-token', taskDescription: 'Full first turn' }))
    expect(useWorkbenchStore.getState().sessions[0]?.metadata?.preferredWorkspaceCollectionId).toBe('collection-a')

    const selected: ModelOption = {
      id: 'api_channel-b::shared-model', modelId: 'shared-model', name: 'Shared Model on B', provider: 'Provider',
      providerId: 'channel-b', channelName: 'Channel B', channelType: 'api', backendType: 'native_agent', available: true,
    }
    useWorkbenchStore.setState({
      currentSessionId: null, sessions: [], setSession: realSetSession,
      selectedModel: selected.id, selectedBackendType: selected.backendType,
      availableModels: [{ ...selected, id: 'api_channel-a::shared-model', providerId: 'channel-a', channelName: 'Channel A' }, selected],
    })
    const onSessionReady = vi.fn(() => useWorkbenchStore.getState().selectedModel)
    await act(async () => { await controller.ensureSessionBeforeSend({ content: 'First message', now: 2, onSessionReady }) })
    expect(onSessionReady).toHaveReturnedWith(selected.id)
    expect(useWorkbenchStore.getState().sessions[0]?.metadata).toMatchObject({ preferredModelId: selected.id, preferredApiProvider: selected.providerId })

    useWorkbenchStore.setState({ currentSessionId: null, sessions: [], setSession: (id) => useWorkbenchStore.setState({ currentSessionId: id }) })
    const pending = deferred<Awaited<ReturnType<Window['workbench']['finalizeSessionDraft']>>>()
    finalize.mockReturnValueOnce(pending.promise)
    const ready = vi.fn(), accepted = vi.fn()
    const operation = controller.ensureSessionBeforeSend({ content: 'First message', now: 2, onSessionReady: ready }).then(accepted)
    await vi.waitFor(() => expect(ready).toHaveBeenCalledExactlyOnceWith('owned-draft'))
    expect(useWorkbenchStore.getState().currentSessionId).toBe('owned-draft')
    expect(accepted).not.toHaveBeenCalled()
    await act(async () => { pending.resolve({ sessionId: 'owned-draft', title: 'First message', updatedAt: 2, metadata: {} }); await operation })
    expect(accepted).toHaveBeenCalledExactlyOnceWith('owned-draft')
  })

  it.each([
    ['ASCII', 'a'.repeat(33000)],
    ['Chinese', '中'.repeat(22000)],
    ['Unicode beyond the former body limit', '😀'.repeat(1_048_577)],
  ])('uses compact metadata for %s with a cold or precreated draft', async (_name, content) => {
    for (const precreated of [false, true]) {
      useWorkbenchStore.setState({ currentSessionId: null, sessions: [] })
      create.mockClear(); finalize.mockClear()
      if (precreated) await ensureMainConversationDraft(text => text)
      await act(async () => { await controller.ensureSessionBeforeSend({ content, now: 2 }) })
      expect(create.mock.calls[0]![0].initialMetadata?.taskDescription).toBe(precreated ? undefined : content.slice(0, 80))
      expect(finalize.mock.calls[0]![0].taskDescription).toBe(content.slice(0, 80))
      await act(async () => { await controller.ensureSessionBeforeSend({ content, now: 3 }) })
      expect(create).toHaveBeenCalledOnce()
      expect(finalize).toHaveBeenCalledOnce()
    }
  })

  it.each([0, 2])('continues a populated session despite a stale draft token and index count %i', async messageCount => {
    const id = await ensureMainConversationDraft(text => text)
    const draft = useWorkbenchStore.getState().sessions[0]!
    const messages = [
      { id: 'first', role: 'user' as const, content: '你是谁', timestamp: 2, isComplete: true },
      { id: 'reply', role: 'assistant' as const, content: '我是鸿宝书里的助手。', timestamp: 3, isComplete: true },
    ]
    useWorkbenchStore.setState({
      messages, messagesBySession: { [id]: messages },
      sessions: [{ ...draft, title: '询问助手身份', messageCount,
        metadata: { ...draft.metadata, [PROVISIONAL_SESSION_METADATA_KEY]: draft.provisionalDraft } }],
    })
    finalize.mockRejectedValue(new Error('finalize_session_draft_adopted'))
    expect(controller.isPendingDraftSession(id)).toBe(false)
    // A callback captured by the previous render must also re-check the live state.
    expect(await controller.ensureSessionBeforeSend({ content: '先帮我看看工作区里有什么文件吧', now: 4 })).toBe(id)
    expect(create).toHaveBeenCalledOnce()
    expect(finalize).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().messages).toBe(messages)
    expect(useWorkbenchStore.getState().sessions[0]?.title).toBe('询问助手身份')
  })

  it('waits for terminal promotion, aborts on session/collection switches, shares concurrent precreation, and keeps manual titles', async () => {
    const migrated = deferred<void>()
    promoteTerminal.mockReturnValueOnce(migrated.promise)
    const order: string[] = []
    const firstModelRead = vi.fn((sessionId: string) => { order.push('model-read'); expect(sessionId).toBe('owned-draft') })
    const firstSend = controller.ensureSessionBeforeSend({ content: '看看刚才终端的报错', now: 2 }).then(firstModelRead)
    await vi.waitFor(() => expect(promoteTerminal).toHaveBeenCalledExactlyOnceWith('owned-draft'))
    expect(firstModelRead).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()
    await act(async () => { order.push('binding-ready'); migrated.resolve(); await firstSend })
    expect(order).toEqual(['binding-ready', 'model-read'])

    useWorkbenchStore.setState({ currentSessionId: null, sessions: [] })
    promoteTerminal.mockClear()
    const pendingAbandoned = deferred<Awaited<ReturnType<Window['workbench']['createSession']>>>()
    create.mockReturnValueOnce(pendingAbandoned.promise)
    const abandonedOp = controller.ensureSessionBeforeSend({ content: 'Old draft', now: 2 })
    const checkedAbandoned = expect(abandonedOp).rejects.toThrow('会话或工作区已切换')
    await act(async () => {
      useWorkbenchStore.setState({ currentSessionId: 'another-conversation' })
      pendingAbandoned.resolve({ id: 'abandoned-draft', title: 'Old', createdAt: 1, updatedAt: 1, metadata: null, provisional: true, provisionalOwnerToken: 'old-owner' })
      await checkedAbandoned
    })
    expect(promoteTerminal).not.toHaveBeenCalled()

    useWorkbenchStore.setState({ currentSessionId: null, sessions: [], preferredWorkspaceCollectionId: 'collection-a' })
    finalize.mockClear(); abort.mockClear()
    const pendingCollection = deferred<Awaited<ReturnType<Window['workbench']['createSession']>>>()
    create.mockReturnValueOnce(pendingCollection.promise)
    const collectionOp = controller.ensureSessionBeforeSend({ content: 'Do not bind to the old collection', now: 2 })
    const checkedCollection = expect(collectionOp).rejects.toThrow('会话或工作区已切换')
    await act(async () => {
      useWorkbenchStore.setState({ preferredWorkspaceCollectionId: 'collection-b' })
      pendingCollection.resolve({ id: 'old-collection-draft', title: 'Old', createdAt: 1, updatedAt: 1, metadata: create.mock.calls.at(-1)?.[0].initialMetadata ?? null, provisional: true, provisionalOwnerToken: 'old-owner' })
      await checkedCollection
    })
    expect(abort).toHaveBeenCalledWith({ sessionId: 'old-collection-draft', ownerToken: 'old-owner' })
    expect(finalize).not.toHaveBeenCalled()

    useWorkbenchStore.setState({ currentSessionId: null, sessions: [] })
    create.mockClear(); finalize.mockClear(); abort.mockClear()
    const pendingShared = deferred<Awaited<ReturnType<Window['workbench']['createSession']>>>()
    create.mockReturnValueOnce(pendingShared.promise)
    const prepare = ensureMainConversationDraft((text) => text)
    const send = controller.ensureSessionBeforeSend({ content: 'The actual first message', now: 2 })
    await act(async () => {
      pendingShared.resolve({ id: 'shared-draft', title: 'New', createdAt: 1, updatedAt: 1, metadata: create.mock.calls[0]![0].initialMetadata ?? null, provisional: true, provisionalOwnerToken: 'shared-owner' })
      expect(await prepare).toBe('shared-draft')
      expect(await send).toBe('shared-draft')
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'shared-draft', provisionalOwnerToken: 'shared-owner', title: 'The actual first message', taskDescription: 'The actual first message' }))
    expect(abort).not.toHaveBeenCalled()

    useWorkbenchStore.setState({ currentSessionId: null, sessions: [] })
    finalize.mockClear()
    expect(await ensureMainConversationDraft((text) => text)).toBe('owned-draft')
    useWorkbenchStore.setState((state) => ({ sessions: state.sessions.map((entry) => (entry.id === 'owned-draft' ? { ...entry, title: '手写会话标题' } : entry)) }))
    await act(async () => { expect(await controller.ensureSessionBeforeSend({ content: '帮我检查一下整个工作区下的仓库状态', now: 3 })).toBe('owned-draft') })
    expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'owned-draft', title: '手写会话标题', taskDescription: '帮我检查一下整个工作区下的仓库状态' }))
  })
})

describe('usePrototypeComposerViewModel and useComposerWorkspaceMentions', () => {
  const noop = () => undefined
  const base: PrototypeComposerProps = { value: '', onInput: noop, onSend: noop, onStop: noop, onPlus: noop, onPlusClose: noop, onChip: noop, onFiles: noop }

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([false, true])('keeps compact typing and stream updates in the correct sizing path (native field sizing: %s)', async nativeSizing => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('CSS', { ...globalThis.CSS, supports: () => nativeSizing })
    const callbacks: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callbacks.push(callback); return callbacks.length })
    vi.stubGlobal('cancelAnimationFrame', noop)
    let resize: ResizeObserverCallback | undefined
    vi.stubGlobal('ResizeObserver', class { constructor(callback: ResizeObserverCallback) { resize = callback } observe() {} disconnect() {} })
    const measure = vi.fn(() => 120)
    const container = document.createElement('div'); document.body.append(container)
    const root = createRoot(container)
    function Fixture(props: Partial<PrototypeComposerProps>) {
      const model = usePrototypeComposerViewModel({ ...base, ...props })
      return <div ref={model.rootRef}><textarea ref={node => { model.taRef.current = node; if (node) Object.defineProperty(node, 'scrollHeight', { configurable: true, get: measure }) }} value={model.value} onChange={noop} /></div>
    }
    try {
      await act(async () => root.render(<Fixture />))
      expect(measure).toHaveBeenCalledTimes(nativeSizing ? 0 : 1)
      measure.mockClear()
      await act(async () => root.render(<Fixture generating />))
      expect(measure).not.toHaveBeenCalled()
      await act(async () => root.render(<Fixture generating value="new draft" />))
      expect(measure).toHaveBeenCalledTimes(nativeSizing ? 0 : 1)
      measure.mockClear()
      await act(async () => { resize?.([], {} as ResizeObserver); while (callbacks.length) callbacks.shift()!(0) })
      expect(measure).toHaveBeenCalledTimes(nativeSizing ? 0 : 1)
      expect(container.querySelector('textarea')?.style.height).toBe(nativeSizing ? 'auto' : '120px')
    } finally { await act(async () => root.unmount()); container.remove() }
  })

  it('fits pasted multi-line prompts to content height while keeping manual expansion full-height', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    container.setAttribute('data-surface', 'chat')
    const column = document.createElement('div')
    Object.defineProperty(column, 'clientHeight', { configurable: true, value: 800 })
    const scroller = document.createElement('div')
    scroller.setAttribute('data-hbs-msgscroll', '')
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 })
    column.append(scroller)
    const host = document.createElement('div')
    column.append(host); container.append(column); document.body.append(container)
    const root = createRoot(host)
    function Fixture() {
      const [value, setValue] = useState('')
      const [big, setBig] = useState(false)
      const [preview, setPreview] = useState(false)
      const model = usePrototypeComposerViewModel({ ...base, value, big, preview, onBig: setBig, onPreview: setPreview, onInput: (event) => setValue(event.currentTarget.value) })
      return (
        <div ref={model.rootRef} data-big={String(model.bigOn)} data-ta-min-h={model.taMinH} data-ta-max-h={model.taMaxH}>
          <button type="button" data-toggle-big onClick={model.onBigClick} />
          <button type="button" data-toggle-preview onClick={model.onPrevClick} />
          {model.taOn && <textarea ref={(node) => { model.taRef.current = node; if (node) Object.defineProperty(node, 'scrollHeight', { configurable: true, get: () => node.value.split('\n').length * 22 + 17 }) }} value={model.value} onPaste={model.onPasteFn} onChange={model.onInput} style={{ height: model.taH, minHeight: model.taMinH, maxHeight: model.taMaxH }} />}
          {model.previewOn && <div data-preview-pane style={{ height: model.taMinH }} />}
        </div>
      )
    }
    try {
      await act(async () => root.render(<Fixture />))
      const textarea = host.querySelector('textarea')!
      const tenLines = Array(10).fill('pasted line').join('\n')
      await act(async () => {
        const event = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: () => tenLines } })
        textarea.dispatchEvent(event)
      })
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, tenLines)
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const wrapper = host.firstElementChild as HTMLElement
      expect(wrapper.dataset).toMatchObject({ big: 'true', taMinH: '46px', taMaxH: '480px' })
      expect(textarea.style.height).toBe('237px')
      await act(async () => host.querySelector<HTMLButtonElement>('[data-toggle-preview]')!.click())
      expect(host.querySelector<HTMLElement>('[data-preview-pane]')?.style.height).toBe('480px')
      await act(async () => host.querySelector<HTMLButtonElement>('[data-toggle-preview]')!.click())
      expect(host.querySelector('textarea')?.style.height).toBe('237px')
      await act(async () => {
        const ta = host.querySelector('textarea')!
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, Array(30).fill('long line').join('\n'))
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(host.querySelector('textarea')?.style.height).toBe('480px')
      await act(async () => host.querySelector<HTMLButtonElement>('[data-toggle-big]')!.click())
      await act(async () => {
        const ta = host.querySelector('textarea')!
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, 'short line')
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => host.querySelector<HTMLButtonElement>('[data-toggle-big]')!.click())
      expect(host.querySelector('textarea')?.style.height).toBe('480px')
      expect(host.querySelector('textarea')?.style.minHeight).toBe('480px')
    } finally { await act(async () => root.unmount()); container.remove() }
  })

  it.each([true, false])('reuses completed mention membership only with recursive watch coverage (%s) and refreshes on renames', async recursive => {
    let name = 'old.md', listener: ((event: WorkspaceFileChangeBatch) => void) | undefined
    const list = vi.fn(async () => ({ nodes: [{ name, path: name, isFolder: false }], nextCursor: null }))
    const unwatch = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', {
      listWorkspaceDirectoryPage: list, unwatchWorkspaceFiles: unwatch,
      watchWorkspaceFiles: async () => ({ workspacePath: 'workspace', recursive }),
      onWorkspaceFileChanged: (fn: typeof listener) => { listener = fn; return () => { listener = undefined } },
    })
    const host = document.createElement('div'), root = createRoot(host)
    function View({ opened }: { opened: boolean }) {
      const result = useComposerWorkspaceMentions({ active: opened, workspace: { path: 'workspace', id: 'main' }, sessionId: null, token: opened ? { start: 0, end: 1, query: '' } : null })
      return <>{result.matches.map(item => item.name).join(',')}</>
    }
    const mount = (opened: boolean) => act(async () => root.render(<View opened={opened} />))
    const notify = (eventType: 'change' | 'rename') => listener?.({ workspacePath: 'workspace', createdAt: new Date(0).toISOString(), events: [{ eventType, path: name, parentPath: '', workspacePath: 'workspace', exists: true, kind: 'file', timestamp: 0 }] })
    try {
      await mount(true); await mount(false); await mount(true)
      expect(host.textContent).toBe('old.md')
      const warmed = list.mock.calls.length
      await mount(false); await act(async () => notify('change')); await mount(true)
      expect(list.mock.calls.length).toBe(warmed + (recursive ? 0 : 1))
      await mount(false); name = 'new.md'; await act(async () => notify('rename')); await mount(true)
      expect(host.textContent).toBe('new.md')
      name = 'newer.md'; await act(async () => notify('rename'))
      expect(host.textContent).toBe('newer.md')
    } finally { await act(async () => root.unmount()) }
    expect(unwatch).toHaveBeenCalledTimes(1)
  })

  it('binds workspace mention watches and pages to the selected worktree and discards late results after switching', async () => {
    const worktree = { path: 'F:/private/worktree', id: 'tree-id', kind: 'worktree' as const }
    const main = { path: 'F:/project', id: 'main-id', kind: 'main' as const }
    const page = (name: string, nextCursor: string | null = null): WorkspaceDirectoryPage => ({ nodes: [{ name, path: name, isFolder: false }], nextCursor })
    let finishOld!: (value: WorkspaceDirectoryPage) => void
    const delayed = new Promise<WorkspaceDirectoryPage>(resolve => { finishOld = resolve })
    const watch = vi.fn(async () => ({ recursive: true })), unwatch = vi.fn(async () => {}), closePage = vi.fn(async () => {})
    const list = vi.fn(async (path: string, _relativePath: string, cursor: string | null, context: WorkspaceFileOperationContext) => {
      if (path === main.path) return page('main.md')
      if (context.workspaceId !== worktree.id || context.workspaceRoot !== worktree.path || !context.sessionId) throw new Error('workspace_selector_not_registered')
      if (context.sessionId === 'first') return cursor ? delayed : page('first.md', 'next')
      return page('second.md')
    })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { listWorkspaceDirectoryPage: list, watchWorkspaceFiles: watch, unwatchWorkspaceFiles: unwatch, closeWorkspaceDirectoryPage: closePage, onWorkspaceFileChanged: () => () => {} })
    const host = document.createElement('div'), root = createRoot(host)
    function View({ workspace, sessionId }: { workspace: typeof main | typeof worktree; sessionId: string }) {
      const result = useComposerWorkspaceMentions({ active: true, workspace, sessionId, token: { start: 0, end: 1, query: '' } })
      return <>{result.matches.map(item => item.name).join(',')}</>
    }
    try {
      await act(async () => root.render(<View workspace={worktree} sessionId="first" />))
      const first = { workspaceId: worktree.id, workspaceRoot: worktree.path, sessionId: 'first', actor: 'user', source: 'chat', workContext: null }
      expect(host.textContent).toBe('first.md')
      expect(watch).toHaveBeenCalledWith(worktree.path, first, expect.any(String))
      expect(list).toHaveBeenCalledWith(worktree.path, '', 'next', first)
      await act(async () => root.render(<View workspace={worktree} sessionId="second" />))
      expect(unwatch).toHaveBeenCalledWith(worktree.path, first, expect.any(String))
      expect(closePage).toHaveBeenCalledWith('next')
      expect(host.textContent).toBe('second.md')
      await act(async () => root.render(<View workspace={main} sessionId="second" />))
      await act(async () => finishOld(page('stale.md')))
      expect(host.textContent).toBe('main.md')
      expect(watch).toHaveBeenCalledWith(main.path, expect.objectContaining({ workspaceId: main.id, workspaceRoot: main.path, sessionId: null }), expect.any(String))
    } finally { await act(async () => root.unmount()) }
  })
})
