// SPDX-License-Identifier: MPL-2.0
import {
  SubmissionProbe,
  deferred,
  noop,
  originalEditDraft,
  useComposerHarness,
} from './test-support/composer-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ChatQueuedMessage, ChatTurnControlRequest, ChatTurnControlResult, ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import { emptyComposerDraftBody, type ComposerDraftRequest, type ComposerDraftResult } from '@shared/chat/chatComposerDraft'
import { createTranslator } from '@shared/i18n/core'
import { translateSourceText } from '@shared/i18n/sourceText'
import { useWorkbenchStore } from '@/store'
import { WorkbenchUiContext } from '@/components/ui/workbenchUi'
import { __resetVoicePersonalPreferencesForTests, hydrateVoicePersonalPreferencesFromHost } from '@/features/voice/voicePersonalPreferences'
import { getLiveVoiceRuntimeSnapshot, resetGlobalLiveVoiceForTesting } from '@/features/voice/liveVoiceController'
import type { PrototypeComposerOptions } from './prototypeComposerModel'
import { insertComposerReference } from './composerInsertion'
import { chatMessageEditComposer, readChatMessageEdit } from '../history/chatMessageEditing'

describe('PrototypeComposer — sending, queueing, editing, expansion, and dictation', () => {
  const h = useComposerHarness()

  describe('turn admission, queueing, draft recovery, and Main delegation', () => {
    it('retains first-send feedback after queue acknowledgement until authoritative activity arrives', async () => {
      const accepted = deferred<ChatTurnControlResult>()
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'queue' }
      const control = vi.fn((request: ChatTurnControlRequest) => (request.type === 'enqueue' ? accepted.promise : Promise.resolve({ ok: true as const, snapshot })))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.renderRaw(<SubmissionProbe onCommand={h.mocks.command} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={noop} />)
      await h.edit('First queued message')
      await h.key('Enter')
      expect(h.container.querySelector('[data-submitting]')?.getAttribute('data-submitting')).toBe('true')
      await act(async () => accepted.resolve({ ok: true, snapshot: { ...snapshot, revision: 1 } }))
      expect(useWorkbenchStore.getState().messages).toEqual([])
      expect(h.container.querySelector('[data-submitting]')?.getAttribute('data-submitting')).toBe('true')
      await act(async () => useWorkbenchStore.setState({ messages: [{ id: 'early-failure', role: 'assistant', content: '', isComplete: true, timestamp: 1 }] }))
      expect(h.container.querySelector('[data-submitting]')?.getAttribute('data-submitting')).toBe('false')
    })

    it('keeps submission feedback with the adopted session and preserves later typing on failure', async () => {
      useWorkbenchStore.setState({ currentSessionId: null })
      const prepared = deferred<string | null>()
      let sessionReady: ((id: string) => void) | undefined
      const ensure = vi.fn<NonNullable<PrototypeComposerOptions['ensureSessionBeforeSend']>>((input) => { sessionReady = input.onSessionReady; return prepared.promise })
      h.mocks.sendRich.mockRejectedValueOnce(new Error('admission failed'))
      await h.renderRaw(<SubmissionProbe onCommand={h.mocks.command} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={noop} ensureSessionBeforeSend={ensure} />)
      await h.edit('First message')
      const editor = h.input()
      await h.key('Enter')
      expect(ensure).toHaveBeenCalledOnce()
      expect(h.container.querySelector('[data-submitting]')?.getAttribute('data-submitting')).toBe('true')
      await act(async () => {
        sessionReady!(h.sessionId)
        useWorkbenchStore.setState({ currentSessionId: h.sessionId })
      })
      expect(h.container.querySelector('[data-submitting]')?.getAttribute('data-submitting')).toBe('true')
      await h.edit('New text while pending')
      await act(async () => useWorkbenchStore.setState({ currentSessionId: `${h.sessionId}-other` }))
      expect(h.container.querySelector('[data-submitting]')?.getAttribute('data-submitting')).toBe('false')
      await act(async () => useWorkbenchStore.setState({ currentSessionId: h.sessionId }))
      expect(h.container.querySelector('[data-submitting]')?.getAttribute('data-submitting')).toBe('true')
      await act(async () => prepared.resolve(h.sessionId))
      expect(h.container.querySelector('[data-submitting]')?.getAttribute('data-submitting')).toBe('false')
      expect(h.input()).toBe(editor)
      expect(h.input().value).toBe('New text while pending')
      expect(useWorkbenchStore.getState().messages).toEqual([])
      expect(h.mocks.sendRich).toHaveBeenCalledOnce()
    })

    it('allows the newly selected session to send while another session awaits admission', async () => {
      const other = `${h.sessionId}-other`
      const snapshot = (id: string): ChatTurnControlSnapshot => ({ version: 1, sessionId: id, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'queue' })
      const first = deferred<{ ok: true; snapshot: ChatTurnControlSnapshot }>()
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'enqueue' && request.sessionId === h.sessionId) return first.promise
        return { ok: true as const, snapshot: snapshot('sessionId' in request ? request.sessionId : other), defaultMode: 'queue' as const }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.edit('waiting in A')
      await h.key('Enter')
      expect(h.container.querySelector('[aria-label="停止生成"]')).not.toBeNull()
      await act(async () => useWorkbenchStore.setState({ currentSessionId: other }))
      expect(h.container.querySelector('[aria-label="停止生成"]')).toBeNull()
      await h.edit('send in B')
      await h.key('Enter')
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ type: 'enqueue', sessionId: other, send: expect.objectContaining({ content: 'send in B' }) }))
      await act(async () => first.resolve({ ok: true, snapshot: snapshot(h.sessionId) }))
    })

    it('returns to idle when the assistant finishes before the send admission arrives', async () => {
      const accepted = deferred<{ ok: true; value: { sessionId: string; messageId: string } }>()
      h.mocks.send.mockReturnValueOnce(accepted.promise)
      await h.render()
      await h.edit('hello')
      await h.key('Enter')
      await act(async () => useWorkbenchStore.setState({
        messages: [
          { id: 'user-fast', role: 'user', content: 'hello', timestamp: 1, isComplete: true },
          { id: 'assistant-fast', role: 'assistant', content: 'finished', timestamp: 2, isComplete: true },
        ],
      }))
      await act(async () => accepted.resolve({ ok: true, value: { sessionId: h.sessionId, messageId: 'user-fast' } }))
      expect(h.container.querySelector('[aria-label="停止生成"]')).toBeNull()
      expect(h.container.querySelector('[aria-label="发送"]')).not.toBeNull()
    })

    it('holds the active state from the click until the turn shows up, without double-admitting or erasing later edits', async () => {
      const pending = deferred<{ ok: true; value: { sessionId: string; messageId: string } }>()
      h.mocks.send.mockReturnValue(pending.promise)
      await h.render()
      await h.edit('admitted text')
      await h.click('发送')
      expect(h.container.querySelector('[aria-label="发送"]')).toBeNull()
      expect(h.container.querySelector('[aria-label="停止生成"]')).not.toBeNull()
      expect(h.mocks.send).toHaveBeenCalledTimes(1)
      await h.edit('new unsent text')
      await act(async () => pending.resolve({ ok: true, value: { sessionId: h.sessionId, messageId: 'accepted' } }))
      expect(h.input().value).toBe('new unsent text')
      expect(h.container.querySelector('[aria-label="停止生成"]')).not.toBeNull()
    })

    it('releases the active state as soon as the turn lands, so the composer never wedges on a silent turn', async () => {
      await h.render()
      await h.edit('admitted text')
      await h.click('发送')
      expect(h.container.querySelector('[aria-label="停止生成"]')).not.toBeNull()
      await act(async () => { useWorkbenchStore.setState({ messages: [{ id: 'failed-turn', role: 'assistant', content: '', timestamp: Date.now(), isComplete: true }] }) })
      expect(h.container.querySelector('[aria-label="停止生成"]')).toBeNull()
      expect(h.container.querySelector('[aria-label="发送"]')).not.toBeNull()
    })

    it('reuses the primary button for a running draft and clears it only after durable enqueue', async () => {
      h.conversationState.activity = 'in_progress'
      const accepted = deferred<ChatTurnControlResult>()
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: true, defaultMode: 'queue' }
      const control = vi.fn((request: ChatTurnControlRequest) => (request.type === 'enqueue' ? accepted.promise : Promise.resolve({ ok: true as const, snapshot })))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      expect(h.container.querySelector('[aria-label="停止生成"]')).not.toBeNull()
      expect(h.container.querySelector('[aria-label="prototype.chat.queueSubmit"]')).toBeNull()
      await h.edit('next instruction')
      expect(h.container.querySelector('[aria-label="停止生成"]')).toBeNull()
      expect(h.container.querySelector('[aria-label="prototype.chat.queueSubmit"]')).not.toBeNull()
      await h.key('Escape', { isComposing: true })
      expect(h.mocks.stop).not.toHaveBeenCalled()
      await h.key('Escape')
      expect(h.mocks.stop).toHaveBeenCalledOnce()
      expect(h.input().value).toBe('next instruction')
      await h.key('Enter')
      expect(h.input().value).toBe('next instruction')
      const queued = control.mock.calls.find(([request]) => request.type === 'enqueue')?.[0]
      expect(queued).toMatchObject({ type: 'enqueue', mode: 'queue', sessionId: h.sessionId, send: { userTurn: { displayContent: 'next instruction' } } })
      await act(async () => accepted.resolve({ ok: true, snapshot: { ...snapshot, revision: 1 } }))
      expect(h.input().value).toBe('')
      expect(h.container.querySelector('[aria-label="停止生成"]')).not.toBeNull()
      expect(h.container.querySelector('[aria-label="prototype.chat.queueSubmit"]')).toBeNull()
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(h.mocks.sendRich).not.toHaveBeenCalled()
    })

    it('names a rejected preview, keeps all draft items and avoids a generic queue retry warning', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'queue' }
      const error = '图片「logo.jpg」数据被截断，请重新获取完整文件。'
      const control = vi.fn(async (request: ChatTurnControlRequest) => request.type === 'enqueue'
        ? { ok: false as const, imageAttachmentIndex: 1, error } : { ok: true as const, snapshot })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.edit('Keep this draft')
      for (const name of ['drawing.jpg', 'logo.jpg']) {
        await act(async () => insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name, mimeType: 'image/jpeg', content: name === 'logo.jpg' ? 'YWJj' : 'ZGVm' } }))
      }
      await h.key('Enter')
      expect(h.input().value).toBe('Keep this draft')
      expect(h.container.querySelector('[role="alert"]')?.textContent).toContain(error)
      expect(h.container.querySelector('.hbs-queue-error')).toBeNull()
      await h.key('Enter')
      const calls = control.mock.calls.map(([command]) => command).filter(command => command.type === 'enqueue')
      expect(calls).toHaveLength(2)
      expect(calls[1]!.send.userTurn.attachments?.map(item => item.name)).toEqual(['drawing.jpg', 'logo.jpg'])
      expect(calls[1]!.send.requestId).not.toBe(calls[0]!.send.requestId)
    })

    it('reuses the same intent when retrying an uncertain enqueue response', async () => {
      h.conversationState.activity = 'in_progress'
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: true, defaultMode: 'queue' }
      let attempts = 0
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'enqueue' && ++attempts === 1) throw new Error('reply lost')
        return { ok: true as const, snapshot }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.edit('send once')
      const content = 'QUJD'.repeat(262144)
      await act(async () => insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: 'large.png', mimeType: 'image/png', content } }))
      const stringify = vi.spyOn(JSON, 'stringify')
      await h.key('Enter')
      expect(h.input().value).toBe('send once')
      const signatures = stringify.mock.calls.map(([input]) => input).filter((value) => value?.goalDraft === false && Array.isArray(value.files))
      expect(signatures.length).toBeGreaterThan(0)
      expect(signatures[0].files[0]).toMatchObject({ contentLength: content.length })
      expect(signatures[0].files[0]).not.toHaveProperty('content')
      stringify.mockRestore()
      await h.key('Enter')
      const submissions = control.mock.calls.map(([request]) => request).filter((request) => request.type === 'enqueue')
      expect(submissions).toHaveLength(2)
      expect(submissions[0]).toEqual(submissions[1])
      expect(h.input().value).toBe('')
    })

    it.each(['read', 'write', 'asset'] as const)('can send and retry the same request when draft recovery fails at %s', async (failure) => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'queue' }
      let attempts = 0
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'enqueue' && ++attempts === 1) throw new Error('reply lost')
        return { ok: true as const, snapshot }
      })
      const composerDraft = vi.fn(async (request: ComposerDraftRequest): Promise<ComposerDraftResult> => {
        if (request.type !== 'read' || failure === 'read') return { ok: false, error: 'composer_draft_unavailable' }
        const body = emptyComposerDraftBody()
        if (failure === 'asset') { body.text = 'recovered text'; body.attachments = ['missing-asset'] }
        return { ok: true, record: { ...request.key, revision: 1, updatedAt: 1, mutationId: 'stored', document: { version: 1, textRevision: 0, body } }, assets: [] }
      })
      Object.assign(window.workbench, { composerDraft, chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      if (failure === 'asset') expect(h.input().value).toBe('recovered text')
      await h.edit('keep this input')
      await h.key('Enter')
      expect(h.input().value).toBe('keep this input')
      await h.key('Enter')
      const submissions = control.mock.calls.map(([request]) => request).filter((request) => request.type === 'enqueue')
      expect(submissions).toHaveLength(2)
      expect(submissions[0]).toEqual(submissions[1])
      expect(h.input().value).toBe('')
      if (failure === 'read') expect(composerDraft.mock.calls.every(([request]) => request.type === 'read')).toBe(true)
      if (failure === 'asset') expect(composerDraft).toHaveBeenCalledWith(expect.objectContaining({ type: 'write', retainUnrecoveredRevision: true }))
    })

    it('returns a queued draft to the editor while retaining the existing unsent text and original file', async () => {
      const item: ChatQueuedMessage = {
        id: 'pending', mode: 'queue', status: 'queued', createdAt: 1,
        send: {
          sessionId: h.sessionId, requestId: 'pending', content: 'queued text', backendType: 'native_agent', thinkingTier: 'off',
          userTurn: { version: 1, messageId: 'pending-user', displayContent: 'queued text', attachments: [{ type: 'file', name: 'original.txt', content: 'YWJj' }] },
        },
      }
      let snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [item], pausedReason: 'user_stopped', active: false, defaultMode: 'queue' }
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'begin_edit') snapshot = { ...snapshot, revision: 1, queue: [{ ...item, status: 'editing', savedDraft: request.savedDraft }] }
        return { ok: true as const, snapshot }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.edit('unsent draft')
      await h.click('prototype.chat.editQueued')
      expect(h.input().value).toBe('queued text\n\nunsent draft')
      expect(h.container.textContent).toContain('original.txt')
      expect(control.mock.calls.map(([request]) => request.type)).toEqual(['read', 'begin_edit'])
      expect(control.mock.calls[1]?.[0]).toMatchObject({ savedDraft: { displayContent: 'unsent draft' } })
    })

    it.each([false, true])('sends a retained draft after its returned queue item was cancelled (live update: %s)', async (liveUpdate) => {
      const item: ChatQueuedMessage = {
        id: 'cancelled-edit', mode: 'queue', status: 'queued', createdAt: 1,
        send: {
          sessionId: h.sessionId, requestId: 'cancelled-edit', content: 'retained correction', backendType: 'native_agent', thinkingTier: 'off',
          userTurn: { version: 1, messageId: 'cancelled-user', displayContent: 'retained correction', attachments: [{ type: 'file', name: 'retained.txt', content: 'YWJj' }] },
        },
      }
      let snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [item], pausedReason: 'user_stopped', active: false, defaultMode: 'queue' }
      let changed: (value: ChatTurnControlSnapshot) => void = () => {}
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'begin_edit') snapshot = { ...snapshot, revision: 1, queue: [{ ...item, status: 'editing' }] }
        if (request.type === 'enqueue' && request.editId) return { ok: false as const, error: 'chat_turn_control_edit_changed' }
        return { ok: true as const, snapshot }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: (listener: typeof changed) => { changed = listener; return () => {} } })
      await h.render()
      await h.click('prototype.chat.editQueued')
      expect(h.input().value).toBe('retained correction')
      snapshot = { ...snapshot, revision: 2, queue: [] }
      if (liveUpdate) await act(async () => changed(snapshot))
      await h.key('Enter')
      if (!liveUpdate) {
        expect(h.input().value).toBe('retained correction')
        await h.key('Enter')
      }
      const submissions = control.mock.calls.map(([request]) => request).filter((request) => request.type === 'enqueue')
      expect(submissions.at(-1)).not.toHaveProperty('editId')
      expect(submissions.at(-1)).toMatchObject({ send: { userTurn: { displayContent: 'retained correction', attachments: [{ name: 'retained.txt', content: 'YWJj' }] } } })
      expect(h.input().value).toBe('')
    })

    it('retries a returned queue edit with the same identity after uncertain acceptance removes the edited item', async () => {
      const item: ChatQueuedMessage = {
        id: 'returned-edit', mode: 'queue', status: 'queued', createdAt: 1,
        send: {
          sessionId: h.sessionId, requestId: 'returned-edit', content: 'send this correction once', backendType: 'native_agent', thinkingTier: 'off',
          userTurn: { version: 1, messageId: 'returned-user', displayContent: 'send this correction once', attachments: [{ type: 'file', name: 'retained.txt', content: 'YWJj' }] },
        },
      }
      let snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [item], pausedReason: 'user_stopped', active: false, defaultMode: 'queue' }
      let changed: (value: ChatTurnControlSnapshot) => void = () => {}
      let attempts = 0
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'begin_edit') snapshot = { ...snapshot, revision: 1, queue: [{ ...item, status: 'editing' }] }
        if (request.type === 'enqueue' && ++attempts === 1) {
          snapshot = { ...snapshot, revision: 2, queue: [] }
          changed(snapshot)
          throw new Error('The Host accepted the edit but its IPC acknowledgement was lost.')
        }
        return { ok: true as const, snapshot }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: (listener: typeof changed) => { changed = listener; return () => {} } })
      await h.render()
      await h.click('prototype.chat.editQueued')
      await h.key('Enter')
      expect(h.input().value).toBe('send this correction once')
      await h.key('Enter')
      const submissions = control.mock.calls.map(([request]) => request).filter((request) => request.type === 'enqueue')
      expect(submissions).toHaveLength(2)
      expect(submissions[1]).toEqual(submissions[0])
      expect(h.input().value).toBe('')
    })

    it('delegates normal user turns to Main via userTurn without local store writes or legacy fields', async () => {
      const addMessageSpy = vi.fn(useWorkbenchStore.getState().addMessageToSession)
      useWorkbenchStore.setState({ addMessageToSession: addMessageSpy, messages: [] })

      await h.render()
      await act(async () => {
        insertComposerReference({ kind: 'quote', quote: { sourceRole: 'assistant', scope: 'selection', text: 'quoted passage' } })
      })
      await h.edit('Follow-up question')
      await h.click('发送')

      expect(h.mocks.sendRich).toHaveBeenCalledOnce()
      const [sentSessionId, sentContent, sentOptions] = h.mocks.sendRich.mock.calls[0] as [string, string, Record<string, unknown>]
      expect(sentSessionId).toBe(h.sessionId)
      expect(sentContent).toBe('Follow-up question')
      expect(sentOptions).toMatchObject({
        userTurn: {
          version: 1, messageId: expect.any(String), displayContent: 'Follow-up question',
          quotes: [expect.objectContaining({ sourceRole: 'assistant', scope: 'selection', text: 'quoted passage' })],
        },
      })
      expect(sentOptions).not.toHaveProperty('composerQuotes')
      expect(sentOptions).not.toHaveProperty('workflowIntent')
      expect(sentOptions).not.toHaveProperty('runtimeTaskNotificationAction')
      expect(addMessageSpy).not.toHaveBeenCalled()
      expect(useWorkbenchStore.getState().messages).toEqual([])

      const queuedSessionId = `${h.sessionId}-queued`
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: queuedSessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'queue' }
      const control = vi.fn(async (request: ChatTurnControlRequest): Promise<ChatTurnControlResult> => (
        request.type === 'preferences' ? { ok: true, defaultMode: 'queue' } : { ok: true, snapshot }
      ))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => noop })
      await act(async () => { useWorkbenchStore.setState({ currentSessionId: queuedSessionId, messages: [] }) })
      await h.render()
      await h.edit('Queued question')
      await h.click('发送')

      const enqueue = control.mock.calls
        .map(([request]) => request)
        .find((request): request is Extract<ChatTurnControlRequest, { type: 'enqueue' }> => request.type === 'enqueue')
      expect(enqueue).toBeDefined()
      expect(enqueue?.send).toMatchObject({
        sessionId: queuedSessionId, content: 'Queued question',
        userTurn: { version: 1, messageId: expect.any(String), displayContent: 'Queued question' },
      })
      expect(enqueue?.send).not.toHaveProperty('composerQuotes')
      expect(enqueue?.send).not.toHaveProperty('workflowIntent')
      expect(enqueue?.send).not.toHaveProperty('runtimeTaskNotificationAction')
      expect(addMessageSpy).not.toHaveBeenCalled()
      expect(useWorkbenchStore.getState().messages).toEqual([])
    })
  })

  describe('historical message editing, expanded editor, and Markdown formatting', () => {
    it.each(['/compact', '/压缩 保留原文'])('keeps %s literal when submitting an edited historical message', async (text) => {
      h.locale.translateKeys = true
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'steer' }
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true as const, snapshot }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      useWorkbenchStore.setState({ messages: [{ id: 'old-user', role: 'user', content: 'Original message', timestamp: 1 }] })
      await h.render()
      await act(async () => chatMessageEditComposer('main', h.sessionId)!.begin('old-user', originalEditDraft()))
      await h.edit(text)
      expect(h.input().value).toBe(text)
      expect(h.container.querySelector('.hbs-leading-command')).toBeNull()
      expect(h.container.querySelector('[data-screen-label="斜杠命令面板"]')).toBeNull()
      await h.key('Enter')
      const submission = control.mock.calls.map(([request]) => request).find((request) => request.type === 'enqueue')
      expect(submission).toMatchObject({ replaces: 'old-user', send: { userTurn: { displayContent: text } } })
      expect(submission?.send).not.toHaveProperty('commandAction')
      expect(h.mocks.compact).not.toHaveBeenCalled()
    })

    it('edits a sent message without touching history, sends it as a replacement and brings the displaced draft back', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: 'user_stopped', active: false, defaultMode: 'steer' }
      const accepted = deferred<ChatTurnControlResult>()
      const control = vi.fn((request: ChatTurnControlRequest) => (request.type === 'enqueue' ? accepted.promise : Promise.resolve({ ok: true as const, snapshot })))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      useWorkbenchStore.setState({ messages: [{ id: 'old-user', role: 'user', content: 'Original message', timestamp: 1 }] })
      await h.render()
      await h.edit('unsent draft')
      await act(async () => chatMessageEditComposer('main', h.sessionId)!.begin('old-user', originalEditDraft()))
      expect(h.input().value).toBe('Original message')
      expect(readChatMessageEdit('main', h.sessionId)).toMatchObject({ messageId: 'old-user', stash: { text: 'unsent draft' } })
      const pending = { rewindId: 'r', requestId: 'q', status: 'pending' as const, userMessageId: 'old-user', prefixAnchorMessageId: null, archivedTurnCount: 1, createdAt: 1, draft: { messageId: 'old-user', content: 'Historical original', attachments: [] } }
      await act(async () => useWorkbenchStore.setState({ messageHistoryBySession: { [h.sessionId]: { hasMore: false, loading: false, oldestMessageId: null, historyRevision: 2, rewindStatus: { pending, markers: [pending] } } } }))
      expect(h.input().value).toBe('Original message')
      await h.edit('Corrected message')
      await h.key('Enter')
      const queued = control.mock.calls.find(([request]) => request.type === 'enqueue')?.[0]
      expect(queued).toMatchObject({ type: 'enqueue', mode: 'queue', replaces: 'old-user', send: { userTurn: { displayContent: 'Corrected message', attachments: [{ name: 'kept.txt' }] } } })
      expect(queued).not.toHaveProperty('editId')
      await act(async () => accepted.resolve({ ok: true, snapshot }))
      expect(h.input().value).toBe('unsent draft')
      expect(readChatMessageEdit('main', h.sessionId)).toBeNull()
    })

    it('cancels an edit with Esc and keeps returning a queued draft unavailable meanwhile', async () => {
      const item: ChatQueuedMessage = {
        id: 'pending', mode: 'queue', status: 'queued', createdAt: 1,
        send: { sessionId: h.sessionId, requestId: 'pending', content: 'queued text', backendType: 'native_agent', thinkingTier: 'off', userTurn: { version: 1, messageId: 'pending-user', displayContent: 'queued text' } },
      }
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [item], pausedReason: 'user_stopped', active: false, defaultMode: 'queue' }
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true as const, snapshot }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.edit('unsent draft')
      await act(async () => chatMessageEditComposer('main', h.sessionId)!.begin('old-user', originalEditDraft()))
      const restore = h.container.querySelector<HTMLButtonElement>('.hbs-queue-row button[aria-label="prototype.chat.editQueued"]')!
      expect(restore.disabled).toBe(true)
      expect(restore.getAttribute('aria-description')).toBe('先完成或取消正在进行的编辑')
      expect(restore.dataset.hbsTooltip).toBe('先完成或取消正在进行的编辑')
      expect(restore.hasAttribute('title')).toBe(false)
      await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      await h.key('Escape')
      expect(h.input().value).toBe('unsent draft')
      expect(readChatMessageEdit('main', h.sessionId)).toBeNull()
      expect(control.mock.calls.map(([request]) => request.type)).not.toContain('begin_edit')
      expect(control.mock.calls.map(([request]) => request.type)).not.toContain('enqueue')
    })

    it('surfaces a stale-edit recovery action on the composer and converts current text into a normal new message without data loss', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: false, defaultMode: 'queue' }
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true as const, snapshot }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      useWorkbenchStore.setState({ messages: [{ id: 'old-user', role: 'user', content: 'Original message', timestamp: 1 }] })
      await h.render()
      await h.edit('stashed before edit')
      await act(async () => chatMessageEditComposer('main', h.sessionId)!.begin('old-user', originalEditDraft()))
      expect(h.container.querySelector('.hbs-edit-banner')?.textContent).toContain('编辑已发消息')

      await h.edit('Newly typed follow-up that must not be lost')
      await act(async () => {
        useWorkbenchStore.setState({
          messages: [
            { id: 'old-user', role: 'user', content: 'Original message', timestamp: 1 },
            { id: 'newer-user', role: 'user', content: 'Newer turn', timestamp: 2 },
          ],
        })
      })
      const banner = h.container.querySelector('.hbs-edit-banner')
      expect(banner?.getAttribute('data-stale')).toBe('true')
      expect(banner?.textContent).toContain('原消息已不是最后一条')
      const convertBtn = [...banner!.querySelectorAll('button')].find((btn) => btn.textContent?.includes('转为新消息'))!
      await act(async () => convertBtn.click())

      expect(readChatMessageEdit('main', h.sessionId)).toBeNull()
      expect(h.container.querySelector('.hbs-edit-banner')).toBeNull()
      expect(h.input().value).toBe('Newly typed follow-up that must not be lost')

      await h.key('Enter')
      const queued = control.mock.calls.find(([request]) => request.type === 'enqueue')?.[0]
      expect(queued).toMatchObject({ type: 'enqueue', send: { userTurn: { displayContent: 'Newly typed follow-up that must not be lost' } } })
      expect(queued).not.toHaveProperty('replaces')
    })

    it('closes detached menus when a retained composer becomes hidden without losing its draft', async () => {
      await h.render({ draftScope: 'side', visible: true })
      await h.edit('收起侧栏后保留的正文')
      const textarea = h.input()
      await h.click('模型与推理设置')
      expect(document.querySelector('[data-screen-label="模型选择器"]')).not.toBeNull()
      expect(h.container.querySelector('[data-native-visible]')?.getAttribute('data-native-visible')).toBe('false')
      await h.render({ draftScope: 'side', visible: false })
      expect(document.querySelector('[data-screen-label="模型选择器"]')).toBeNull()
      expect(h.container.querySelector('[data-native-visible]')?.getAttribute('data-native-visible')).toBe('true')
      await h.render({ draftScope: 'side', visible: true })
      expect(h.input()).toBe(textarea)
      expect(textarea.value).toBe('收起侧栏后保留的正文')
      expect(document.querySelector('[data-screen-label="模型选择器"]')).toBeNull()
    })

    it('sends the formatted textarea draft as plain Markdown and closes selection controls when hidden', async () => {
      await h.render()
      await h.edit('format these words')
      await act(async () => { h.input().focus(); h.input().setSelectionRange(7, 12); h.input().dispatchEvent(new Event('select', { bubbles: true })) })
      await h.key('b', { ctrlKey: true })
      expect(h.input().value).toBe('format **these** words')
      expect(document.querySelector('[role="toolbar"]')).not.toBeNull()
      await h.render({ visible: false })
      expect(document.querySelector('[role="toolbar"]')).toBeNull()
      await h.render({ visible: true })
      expect(h.input().value).toBe('format **these** words')
      await h.click('发送')
      expect(h.mocks.send).toHaveBeenCalledWith({ target: { kind: 'session', sessionId: h.sessionId }, text: 'format **these** words' })
    })

    it.each(['zh-CN', 'en-US'] as const)('keeps shortcut help in themed tips and the footer stable across editor modes (%s)', async (selectedLocale) => {
      h.locale.value = selectedLocale
      const text = (source: string) => translateSourceText(source, createTranslator(selectedLocale))
      const button = (label: string) => h.container.querySelector<HTMLButtonElement>(`[aria-label="${text(label)}"]`)!
      await h.render({ onMic: noop })
      await h.edit('Keep this draft while expanding and collapsing')
      const footer = h.container.querySelector('.hbs-composer-footer')!
      const compactFooter = footer.innerHTML
      expect(button('发送').dataset.hbsTooltip).toBe(text('发送'))
      expect(button('发送').dataset.hbsTooltipShortcut).toBe('Ctrl+Enter')
      expect(button('发送').hasAttribute('title')).toBe(false)
      expect(button('展开输入器').dataset.hbsTooltip).toBe(text('展开输入器'))
      expect(button('展开输入器').dataset.hbsTooltipShortcut).toBeUndefined()
      await h.click(text('展开输入器'))
      expect(button('收起输入器').dataset.hbsTooltip).toBe(text('收起输入器'))
      expect(button('收起输入器').dataset.hbsTooltipShortcut).toBe('Esc')
      expect(footer.innerHTML).toBe(compactFooter)
      await h.click(text('预览'))
      expect(button('收起输入器').dataset.hbsTooltip).toBe(text('收起输入器'))
      expect(button('收起输入器').dataset.hbsTooltipShortcut).toBeUndefined()
      expect(footer.innerHTML).toBe(compactFooter)
      await h.click(text('回到编辑'))
      await h.key('Escape')
      expect(button('展开输入器')).not.toBeNull()
      expect(h.input().value).toBe('Keep this draft while expanding and collapsing')
      expect(footer.innerHTML).toBe(compactFooter)
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it.each(['', 'short draft'])('collapses automatic expansion when removal or undo leaves a compact draft (%j)', async (remaining) => {
      await h.render()
      const textarea = h.input()
      Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => textarea.value.split('\n').length * 22 + 17 })
      await act(async () => textarea.focus())
      const footer = h.container.querySelector('.hbs-composer-footer')!
      const controls = [...footer.querySelectorAll('button')]
      await h.pasteText(Array(12).fill('Long pasted context').join('\n'))
      expect(h.container.querySelector('[aria-label="收起输入器"]')).not.toBeNull()
      await h.edit(Array(9).fill('Still long').join('\n'))
      expect(h.container.querySelector('[aria-label="收起输入器"]')).not.toBeNull()
      await h.edit(remaining)
      expect(h.container.querySelector('[aria-label="展开输入器"]')).not.toBeNull()
      expect(h.input()).toBe(textarea)
      expect(document.activeElement).toBe(textarea)
      expect(h.input().value).toBe(remaining)
      expect([...footer.querySelectorAll('button')]).toEqual(controls)
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('keeps manual expansion after clearing text, including a manual override of automatic expansion', async () => {
      await h.render()
      const textarea = h.input()
      Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => textarea.value.split('\n').length * 22 + 17 })
      await h.click('展开输入器')
      await h.pasteText(Array(12).fill('Long context in a manual editor').join('\n'))
      await h.edit('')
      expect(h.container.querySelector('[aria-label="收起输入器"]')).not.toBeNull()
      await h.click('收起输入器')
      await h.pasteText(Array(12).fill('Automatic expansion').join('\n'))
      expect(h.container.querySelector('[aria-label="收起输入器"]')).not.toBeNull()
      await h.click('收起输入器')
      await h.click('展开输入器')
      await h.edit('')
      expect(h.container.querySelector('[aria-label="收起输入器"]')).not.toBeNull()
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('uses the original expanded-editor keyboard contract and omits corner controls in a side conversation', async () => {
      await h.render()
      await h.edit('line one\nline two')
      await h.click('展开输入器')
      await h.key('Enter')
      expect(h.mocks.send).not.toHaveBeenCalled()
      await h.click('预览')
      expect(h.container.querySelector('[data-preview]')?.textContent).toBe('line one\nline two')
      expect(h.container.querySelector('textarea')).toBeNull()
      await h.click('回到编辑')
      await h.key('Enter', { ctrlKey: true })
      expect(h.mocks.send).toHaveBeenCalledWith({ target: { kind: 'session', sessionId: h.sessionId }, text: 'line one\nline two' })
      expect(h.input().value).toBe('')
      await h.render({ sessionId: 'side-session', draftScope: 'side' })
      expect(h.container.querySelector('[aria-label="展开输入器"]')).toBeNull()
    })
  })

  describe('voice dictation streaming, batch fallback, review, and cancellation', () => {
    const audio = { channelId: 'openai', model: 'gpt-realtime-2.1', fixedVoice: true, automaticVoice: true, video: false }
    const live = { channelId: 'openai', model: 'gpt-live-1.2', fixedVoice: false, automaticVoice: false, video: true, defaultVideo: true }
    const gemini = { ...live, channelId: 'google', model: 'gemini-live-1' }
    const mini = { ...audio, model: 'gpt-realtime-2.1-mini', fixedVoice: false, automaticVoice: false }
    const googleVoice = { ...audio, channelId: 'google', model: 'gemini-3.8-live' }
    const vertexVoice = { ...googleVoice, channelId: 'google-vertex' }
    const vertexVideo = { ...gemini, channelId: 'google-vertex' }
    it('remembers both states of the reply mode segmented switch across picker openings', async () => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: {}, live: { execution: 'openai' }, liveCallModels: [audio, live] } })
      try {
        await h.render()
        const open = () => h.click('实时语音通话')
        const screenChecked = () => h.container.querySelector('[role="radio"][aria-label="标注回复"]')?.getAttribute('aria-checked')
        const voiceChecked = () => h.container.querySelector('[role="radio"][aria-label="语音回复"]')?.getAttribute('aria-checked')
        await open()
        expect(h.container.querySelectorAll('.hbs-call-modes [role="radiogroup"][aria-label="回复方式"] [role="radio"]')).toHaveLength(2)
        expect(voiceChecked()).toBe('true')
        expect(screenChecked()).toBe('false')
        await h.click('标注回复')
        await open()
        expect(screenChecked()).toBeUndefined()
        await open()
        expect(screenChecked()).toBe('true')
        expect(voiceChecked()).toBe('false')
        await h.click('语音回复')
        await open()
        await open()
        expect(screenChecked()).toBe('false')
        expect(voiceChecked()).toBe('true')
        expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
      } finally { __resetVoicePersonalPreferencesForTests() }
    })

    it.each(['实时画面', '语音操控'])('keeps the reply mode switch separate from dialing %s', async name => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: {}, live: { execution: 'openai' }, liveCallModels: [audio, live] } })
      mic.startLiveVoiceCall.mockResolvedValue({ ok: true, callId: 'picker', provider: 'openai', model: name === '实时画面' ? live.model : audio.model })
      try {
        await h.render()
        await h.click('实时语音通话')
        const screenOption = h.container.querySelector('[role="radio"][aria-label="标注回复"]')!
        expect(screenOption.getAttribute('aria-checked')).toBe('false')
        await h.click('标注回复')
        expect(screenOption.getAttribute('aria-checked')).toBe('true')
        expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
        expect(mic.getUserMedia).not.toHaveBeenCalled()
        await h.click(name)
        expect(mic.startLiveVoiceCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          callChoice: name === '实时画面'
            ? { mode: 'video', channelId: 'openai', model: live.model, screenReplies: true }
            : { mode: 'audio', channelId: 'openai', model: audio.model, screenReplies: true },
        }))
        expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ active: true, muted: false, speakerMuted: true, screenReplies: true })
        if (name === '语音操控') expect(getLiveVoiceRuntimeSnapshot().videoPickerRequestNonce).toBe(0)
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it.each([
      { name: '语音操控', target: audio, other: live },
      { name: '实时画面', target: live, other: audio },
      { name: '实时画面', target: gemini, other: googleVoice },
      { name: '语音操控', target: googleVoice, other: gemini },
      { name: '实时画面', target: vertexVideo, other: vertexVoice },
      { name: '语音操控', target: vertexVoice, other: vertexVideo },
    ])('offers audio and video without replacing the editor and dials $target.model once', async ({ name, target, other }) => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      const google = target.channelId === 'google' || target.channelId === 'google-vertex'
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: {},
        live: { execution: google ? 'google' : 'openai', channelId: target.channelId, videoModel: target.video ? target.model : other.model },
        liveCallModels: [mini, { ...live, model: 'gpt-live-other', video: false }, target, other] } })
      mic.startLiveVoiceCall.mockResolvedValue({ ok: true, callId: 'call-1', provider: target.channelId, model: target.model })
      try {
        await h.render()
        const editor = h.input()
        await h.click('实时语音通话')
        expect(h.input()).toBe(editor)
        expect(h.container.querySelector('[aria-label="语音操控"] small')?.textContent).toBe(google ? 'Gemini 3.8 Live' : 'GPT-Realtime 2.1')
        expect(h.container.querySelector('[aria-label="实时画面"] small')?.textContent).toBe(google ? 'Gemini Live 1' : 'GPT-Live 1.2')
        await h.click('回复方式说明')
        expect(h.container.textContent).toContain('语音操控和实时画面都能选回复方式')
        expect(h.container.textContent).toContain('切换不会开启共享')
        expect(h.container.textContent).toContain('仍可用麦克风说话')
        expect(h.container.textContent).toContain('通话中可用按钮切换')
        expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
        expect(mic.getUserMedia).not.toHaveBeenCalled()
        await h.click(name)
        expect(mic.startLiveVoiceCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          sessionId: h.sessionId, callChoice: { mode: target.video ? 'video' : 'audio', channelId: target.channelId, model: target.model },
        }))
        expect(h.input()).toBe(editor)
        expect(h.container.querySelector('[aria-label="选择通话方式"]')).toBeNull()
        expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ active: true, status: 'listening', sessionId: h.sessionId })
        expect(h.container.querySelector('[data-voice-active="true"] textarea')).toBe(editor)
        await h.edit('通话时继续输入')
        expect(h.input().value).toBe('通话时继续输入')
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it.each([
      ['local-8000', 'openbmb/MiniCPM-o-4_5', '实时画面', true],
      ['local-8000', 'openbmb/MiniCPM-o-5_5', '实时画面', false],
      ['local-8000', 'openbmb/MiniCPM-o-5_5', '语音操控', true],
      ['qwen', 'qwen3.8-omni-flash-realtime', '实时画面', true],
      ['qwen', 'qwen3.8-omni-flash-realtime', '语音操控', false],
      ['doubao_voice', 'doubao-seed-realtime-1.0', '实时画面', false],
    ] as const)('dials one %s model %s in %s mode independently of screen replies (%s)', async (channelId, model, name, screenReplies) => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      const video = name === '实时画面'
      const sources = video ? [] : [{ kind: 'screen', id: 'screen:1:0', name: '主显示器', primary: true }]
      Object.assign(window.workbench, { liveVideoSources: vi.fn().mockResolvedValue(sources), liveVoiceMedia: vi.fn().mockResolvedValue({}) })
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: {}, live: { execution: channelId },
        liveCallModels: [{ channelId, model, fixedVoice: true, automaticVoice: false, video: true }] } })
      mic.startLiveVoiceCall.mockResolvedValue({ ok: true, callId: 'same-model', provider: channelId, channelId, model, videoAvailable: true })
      try {
        await h.render()
        await h.click('实时语音通话')
        for (const option of ['语音操控', '实时画面']) {
          const label = h.container.querySelector('[aria-label="' + option + '"] small')
          expect(label?.textContent).toBe(model.split('/').at(-1))
          expect(label?.getAttribute('data-hbs-tooltip')).toBe(model)
        }
        if (!video) expect(h.container.querySelector('.hbs-call-source-item[data-selected="true"]')).not.toBeNull()
        if (screenReplies) await h.click('标注回复')
        await h.click(name)
        expect(mic.startLiveVoiceCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          callChoice: { mode: video ? 'video' : 'audio', channelId, model, ...(screenReplies && { screenReplies }) },
        }))
        expect(mic.startLiveVoiceCall.mock.calls[0]![0]).not.toHaveProperty('initialVideoSource')
        expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({
          active: true, status: 'listening', screenReplies, videoPickerRequestNonce: video ? 1 : 0, videoSource: null, videoStream: null,
        })
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it.each([true, false])('refreshes the next picker after a local handshake (accepted: %s)', async accepted => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      const channelId = 'local-custom'
      const model = 'custom-duplex'
      const settings = (video: boolean) => ({ voice: { speechToText: {}, live: { execution: channelId },
        liveCallModels: [{ channelId, model, fixedVoice: true, automaticVoice: false, video }] } })
      mic.getModalitySettings.mockResolvedValue(settings(!accepted))
      mic.startLiveVoiceCall.mockResolvedValue(accepted
        ? { ok: true, callId: 'local', provider: channelId, channelId, model, videoAvailable: true }
        : { ok: false, channelId, reasonCode: 'live_voice_unsupported_model' })
      try {
        await h.render()
        await h.click('实时语音通话')
        mic.getModalitySettings.mockResolvedValue(settings(accepted))
        await h.click(accepted ? '语音通话' : '实时画面')
        await act(async () => resetGlobalLiveVoiceForTesting())
        await h.click('实时语音通话')
        expect(h.container.querySelectorAll('.hbs-call-choice')).toHaveLength(accepted ? 2 : 1)
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it('remembers screen vs window share target with right-side mini previews and dials Live view with the chosen source', async () => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      const sources = [
        { kind: 'screen' as const, id: 'screen:1:0', name: '主显示器 1', primary: true, thumbnailDataUrl: 'data:image/png;base64,SCREEN1' },
        { kind: 'window' as const, id: 'window:42:0', name: 'Edge · 靶场', thumbnailDataUrl: 'data:image/png;base64,WIN42' },
        { kind: 'window' as const, id: 'window:99:0', name: '画图 · 无标题', thumbnailDataUrl: 'data:image/png;base64,WIN99' },
      ]
      Object.assign(window.workbench, { liveVideoSources: vi.fn().mockResolvedValue(sources) })
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: {}, live: { execution: 'openai' }, liveCallModels: [audio, live] } })
      mic.startLiveVoiceCall.mockResolvedValue({ ok: true, callId: 'vid-direct', provider: 'openai', model: live.model })
      try {
        await h.render()
        await h.click('实时语音通话')
        await vi.waitFor(() => expect(h.container.querySelector('.hbs-call-source-item img')?.getAttribute('src')).toBe('data:image/png;base64,SCREEN1'))
        await h.click('指定窗口')
        await vi.waitFor(() => expect(h.container.querySelectorAll('.hbs-call-source-item')).toHaveLength(2))
        await h.click('画图 · 无标题')
        expect(h.container.querySelector('.hbs-call-source-item[data-selected="true"]')?.textContent).toContain('画图 · 无标题')
        // Close and reopen picker — remembered scope and window survive
        await h.click('实时语音通话')
        await h.click('实时语音通话')
        await vi.waitFor(() => expect(h.container.querySelector('.hbs-call-source-item[data-selected="true"]')?.textContent).toContain('画图 · 无标题'))
        await h.click('实时画面')
        expect(mic.startLiveVoiceCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          callChoice: { mode: 'video', channelId: 'openai', model: live.model },
          initialVideoSource: sources[2],
        }))
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it.each(['closed', 'replaced', 'refresh failed'] as const)('does not share another source when the remembered window is unavailable (%s)', async reason => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      const screen = { kind: 'screen', id: 'screen:1:0', name: '主显示器', primary: true }
      const target = { kind: 'window', id: 'window:42:0', name: '画图' }
      const refresh = deferred<void>()
      const previews = vi.fn().mockResolvedValue([]).mockResolvedValueOnce([screen, target]).mockImplementationOnce(async () => {
        await refresh.promise
        if (reason === 'refresh failed') throw new Error('enumeration failed')
        return reason === 'closed' ? [screen] : [screen, { ...target, id: 'window:99:0' }]
      })
      Object.assign(window.workbench, { liveVideoSources: previews, liveVoiceMedia: vi.fn().mockResolvedValue({}) })
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: {}, live: { execution: 'google' }, liveCallModels: [googleVoice, gemini] } })
      mic.startLiveVoiceCall.mockResolvedValue({ ok: true, callId: 'missing-window', provider: 'google', model: gemini.model, videoAvailable: true })
      try {
        await h.render()
        await h.click('实时语音通话')
        await h.click('指定窗口')
        await h.click('画图')
        await h.render()
        expect(previews).toHaveBeenCalledOnce()
        await h.key('Escape')
        await h.click('实时语音通话')
        expect(h.container.querySelector('.hbs-call-source-item[data-selected="true"]')?.textContent).toContain('画图')
        if (reason !== 'closed') {
          await h.click('实时画面')
          expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
        }
        await act(async () => refresh.resolve())
        if (reason === 'closed') {
          expect(h.container.querySelector('.hbs-call-source-empty')?.textContent).toContain('接通后请选择共享目标')
          await h.click('实时画面')
        }
        expect(mic.startLiveVoiceCall).toHaveBeenCalledOnce()
        expect(mic.startLiveVoiceCall.mock.calls[0]![0]).not.toHaveProperty('initialVideoSource')
        expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ videoPickerRequestNonce: 1, videoSource: null })
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it('awaits an in-flight preview enumeration on fast click and serves cached previews immediately on reopen', async () => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      const sources = [
        { kind: 'screen' as const, id: 'screen:1:0', name: '主显示器 1', primary: true, thumbnailDataUrl: 'data:image/png;base64,S1' },
      ]
      let resolveSources!: (list: typeof sources) => void
      const liveVideoSources = vi.fn(() => new Promise<typeof sources>(resolve => { resolveSources = resolve }))
      Object.assign(window.workbench, { liveVideoSources })
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: {}, live: { execution: 'openai' }, liveCallModels: [audio, live] } })
      mic.startLiveVoiceCall.mockResolvedValue({ ok: true, callId: 'fast-click', provider: 'openai', model: live.model })
      try {
        await h.render()
        await h.click('实时语音通话')
        // Fast-click Live view before desktopCapturer resolves
        await h.click('实时画面')
        expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
        await act(async () => { resolveSources(sources) })
        await vi.waitFor(() => expect(mic.startLiveVoiceCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          callChoice: { mode: 'video', channelId: 'openai', model: live.model },
          initialVideoSource: sources[0],
        })))
        await act(async () => resetGlobalLiveVoiceForTesting())
        // Reopen picker — SWR cache renders immediately even while background refresh is pending
        await h.click('实时语音通话')
        expect(h.container.querySelector('.hbs-call-source-item img')?.getAttribute('src')).toBe('data:image/png;base64,S1')
        await h.click('实时画面')
        await h.key('Escape')
        await act(async () => resolveSources(sources))
        expect(mic.startLiveVoiceCall).toHaveBeenCalledOnce()
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it('dismisses the help and picker separately, restores focus and closes on route changes', async () => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      const settings = (liveCallModels: typeof audio[]) => ({ voice: { speechToText: {}, live: { execution: 'openai' }, liveCallModels } })
      mic.getModalitySettings.mockResolvedValue(settings([audio, live]))
      try {
        await h.render()
        await h.click('实时语音通话')
        const snail = h.container.querySelector<HTMLButtonElement>('[aria-label="了解地爬"]')!
        expect(snail.getAttribute('aria-expanded')).toBe('false')
        await act(async () => { snail.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
        expect(h.container.querySelector('[role="tooltip"]')?.textContent).toContain('圈出按钮、画箭头、写提示')
        await act(async () => { snail.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })) })
        expect(h.container.querySelector('[role="tooltip"]')).toBeNull()
        await h.click('了解地爬')
        expect(h.container.querySelector('[role="tooltip"]')?.textContent).toContain('「语音操控」会在操作桌面时按需截图')
        expect(h.container.querySelector('[role="tooltip"]')?.textContent).toContain('选「实时画面」并共享屏幕或窗口后')
        expect(mic.getUserMedia).not.toHaveBeenCalled()
        await h.key('Escape')
        expect(snail.getAttribute('aria-expanded')).toBe('false')
        expect(snail.isConnected).toBe(true)
        await h.click('回复方式说明')
        await h.key('Escape')
        expect(h.container.querySelector('[aria-label="选择通话方式"]')).not.toBeNull()
        expect(h.container.textContent).not.toContain('仍可用麦克风说话')
        await h.key('Escape')
        expect(document.activeElement?.getAttribute('aria-label')).toBe('实时语音通话')
        await h.click('实时语音通话')
        mic.getModalitySettings.mockResolvedValue(settings([live]))
        await act(async () => hydrateVoicePersonalPreferencesFromHost(true))
        expect(h.container.querySelector('[aria-label="选择通话方式"]')).toBeNull()
        expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
      } finally { __resetVoicePersonalPreferencesForTests() }
    })

    it.each([
      ['qwen', 'qwen3.8-omni-flash-realtime'],
      ['doubao_voice', 'doubao-seed-realtime-1.0'],
      ['local-8000', 'local-duplex'],
    ])('keeps the reply mode switch inside the call popup for direct %s calls without overriding the route', async (channelId, model) => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      const mic = h.setupDictation()
      const settings = (execution: string) => ({ voice: { speechToText: {}, live: { execution }, liveCallModels: [audio, live] } })
      mic.getModalitySettings.mockResolvedValue(settings('openai'))
      mic.startLiveVoiceCall.mockResolvedValue({ ok: true, callId: 'direct', provider: channelId, model })
      const check = () => h.container.querySelector('[role="radio"][aria-label="标注回复"]')?.getAttribute('aria-checked')
      try {
        await h.render()
        expect(check()).toBeUndefined()
        await h.click('实时语音通话')
        await h.click('标注回复')
        mic.getModalitySettings.mockResolvedValue(settings(channelId))
        await act(async () => hydrateVoicePersonalPreferencesFromHost(true))
        expect(h.container.querySelector('[aria-label="选择通话方式"]')).toBeNull()
        expect(check()).toBeUndefined()
        await h.click('实时语音通话')
        expect(h.container.querySelector('[aria-label="选择通话方式"]')).not.toBeNull()
        expect(check()).toBe('true')
        await h.click('语音回复')
        expect(check()).toBe('false')
        mic.getModalitySettings.mockResolvedValue(settings('openai'))
        await act(async () => hydrateVoicePersonalPreferencesFromHost(true))
        expect(check()).toBeUndefined()
        await h.click('实时语音通话')
        expect(check()).toBe('false')
        mic.getModalitySettings.mockResolvedValue(settings(channelId))
        await act(async () => hydrateVoicePersonalPreferencesFromHost(true))
        expect(check()).toBeUndefined()
        await h.click('实时语音通话')
        await h.click('标注回复')
        expect(mic.getUserMedia).not.toHaveBeenCalled()
        expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
        await h.click('语音通话')
        expect(mic.startLiveVoiceCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ screenReplies: true }))
        const input = mic.startLiveVoiceCall.mock.calls[0]![0]
        expect(input).not.toHaveProperty('callChoice')
        expect(input).not.toHaveProperty('provider')
        expect(input).not.toHaveProperty('model')
        expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({
          screenReplies: true, speakerMuted: true, muted: false, videoPickerRequestNonce: 0, active: true,
        })
        expect(check()).toBeUndefined()
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it('can turn off a remembered screen reply inside the call popup before a direct call without accessing the microphone early', async () => {
      __resetVoicePersonalPreferencesForTests()
      h.locale.translateKeys = true
      window.localStorage.setItem('hbs.voice.screenReplies.v1', 'on')
      const mic = h.setupDictation()
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: {}, live: { execution: 'qwen' } } })
      mic.startLiveVoiceCall.mockResolvedValue({ ok: true, callId: 'direct-audio', provider: 'qwen', model: 'qwen3.8-omni-flash-realtime' })
      try {
        await h.render()
        expect(h.container.querySelector('[aria-label="标注回复"]')).toBeNull()
        await h.click('实时语音通话')
        expect(h.container.querySelector('[role="radio"][aria-label="标注回复"]')?.getAttribute('aria-checked')).toBe('true')
        await h.click('语音回复')
        expect(window.localStorage.getItem('hbs.voice.screenReplies.v1')).toBe('off')
        expect(mic.getUserMedia).not.toHaveBeenCalled()
        expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
        await h.click('语音通话')
        expect(mic.startLiveVoiceCall).toHaveBeenCalledOnce()
        expect(mic.startLiveVoiceCall.mock.calls[0]![0]).not.toHaveProperty('screenReplies')
        expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ active: true, screenReplies: false, speakerMuted: false })
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it.each([[audio, mini], [live, gemini], [audio, gemini], [audio, { ...live, video: false }]])(
      'offers a single-option call popup with reply mode switch for a single capability with %o and %o', async (first, second) => {
        __resetVoicePersonalPreferencesForTests()
        h.locale.translateKeys = true
        const mic = h.setupDictation()
        mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: {}, live: { execution: 'openai' }, liveCallModels: [first, second] } })
        mic.startLiveVoiceCall.mockResolvedValue({ ok: false, reasonCode: 'call_cancelled' })
        try {
          await h.render()
          expect(h.container.querySelector('[aria-label="标注回复"]')).toBeNull()
          await h.click('实时语音通话')
          expect(h.container.querySelector('[aria-label="选择通话方式"]')).not.toBeNull()
          expect(h.container.querySelectorAll('.hbs-call-modes .hbs-call-choice')).toHaveLength(1)
          expect(h.container.querySelector('.hbs-call-modes [role="radio"][aria-label="标注回复"]')).not.toBeNull()
          expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
          await h.click('语音通话')
          expect(mic.startLiveVoiceCall).toHaveBeenCalledOnce()
          expect(mic.startLiveVoiceCall.mock.calls[0]?.[0]).not.toHaveProperty('model')
          expect(mic.startLiveVoiceCall.mock.calls[0]?.[0]).not.toHaveProperty('callChoice')
          expect(mic.startLiveVoiceCall.mock.calls[0]?.[0]).not.toHaveProperty('screenReplies')
          expect(h.container.querySelector('[aria-label="选择通话方式"]')).toBeNull()
        } finally {
          await act(async () => resetGlobalLiveVoiceForTesting())
          __resetVoicePersonalPreferencesForTests()
        }
      })

    it('confirms only the current chat invitation and leaves devices untouched on decline', async () => {
      __resetVoicePersonalPreferencesForTests()
      const mic = h.setupDictation()
      let invite: ((action: import('@shared/live/liveIslandState').LiveIslandControlAction) => void) | undefined
      Object.assign(window.workbench, { onLiveIslandCommand: (cb: typeof invite) => { invite = cb; return () => { invite = undefined } } })
      mic.getModalitySettings.mockResolvedValue({ voice: { live: { execution: 'auto' }, automaticAvailability: { live: true } } })
      try {
        const confirm = vi.fn(async () => false)
        await h.renderRaw(<WorkbenchUiContext.Provider value={{ confirm, notify: vi.fn(), tip: vi.fn() }}>
          <SubmissionProbe onCommand={h.mocks.command} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={noop} />
        </WorkbenchUiContext.Provider>)
        expect(invite).toBeDefined()
        await act(async () => invite?.({ type: 'invite-call', sessionId: 'another' }))
        expect(confirm).not.toHaveBeenCalled()
        await act(async () => invite?.({ type: 'invite-call', sessionId: h.sessionId, request: { action: 'share_screen' } }))
        expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('屏幕') }))
        expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
        expect(mic.getUserMedia).not.toHaveBeenCalled()
      } finally { __resetVoicePersonalPreferencesForTests() }
    })

    it('only offers configured automatic voice routes and follows later channel changes', async () => {
      __resetVoicePersonalPreferencesForTests()
      const mic = h.setupDictation()
      const settings = (stt: boolean, live: boolean) => ({ voice: {
        speechToText: { execution: 'auto' }, live: { execution: 'auto' },
        automaticAvailability: { stt, tts: true, live },
      } })
      try {
        mic.getModalitySettings.mockResolvedValue(settings(true, false))
        await h.render()
        expect(h.container.querySelector('[aria-label="语音输入"]')).toBeTruthy()
        expect(h.container.querySelector('[aria-label="实时语音通话"]')).toBeNull()
        mic.getModalitySettings.mockResolvedValue(settings(false, true))
        await act(async () => hydrateVoicePersonalPreferencesFromHost(true))
        expect(h.container.querySelector('[aria-label="语音输入"]')).toBeNull()
        expect(h.container.querySelector('[aria-label="实时语音通话"]')).toBeTruthy()
        await act(async () => {
          useWorkbenchStore.setState({ selectedModel: 'api_openai::gpt-realtime-2.1' })
        })
        expect(h.container.querySelector('[aria-label="实时语音通话"]')).toBeNull()
        await act(async () => {
          useWorkbenchStore.setState({ selectedModel: 'native::model-a' })
        })
        expect(h.container.querySelector('[aria-label="实时语音通话"]')).toBeTruthy()
        mic.getModalitySettings.mockResolvedValue({ voice: {
          ...settings(true, true).voice,
          automaticByChannel: { 'channel-a': { stt: true, live: false }, openai: { stt: true, live: true } },
        } })
        await act(async () => hydrateVoicePersonalPreferencesFromHost(true))
        expect(h.container.querySelector('[aria-label="语音输入"]')).toBeTruthy()
        expect(h.container.querySelector('[aria-label="实时语音通话"]')).toBeNull()
        expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
      } finally { __resetVoicePersonalPreferencesForTests() }
    })

    it('keeps dictation revisions out of the true draft and cancels without a batch retry', async () => {
      const mic = h.setupDictation()
      await h.render()
      await h.edit('前缀：')
      await h.click('语音输入')
      expect(mic.startLiveVoiceCall).toHaveBeenCalledWith(expect.objectContaining({ mode: 'dictation', sessionId: h.sessionId }))
      await mic.pcm()
      await mic.transcript('初稿')
      await mic.transcript('听写')
      expect(h.input().value).toBe('前缀：')
      expect(mic.ghost()).toBe('听写')
      for (const label of ['取消录音', '结束录音并识别', '发送原始听写']) {
        const action = h.container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
        expect(action.dataset.hbsTooltip).toBe(label)
        expect(action.hasAttribute('title')).toBe(false)
      }
      await h.click('取消录音')
      expect(h.input().value).toBe('前缀：')
      expect(mic.ghost()).toBeUndefined()
      expect(mic.mockTrack.stop).toHaveBeenCalledOnce()
      expect(mic.stopLiveVoiceCall).toHaveBeenCalledWith({ callId: 'dict-call-1' })
      expect(mic.transcribeSpeech).not.toHaveBeenCalled()
    })

    it('queues the first PCM before settings, awaits late dictation completion and accepts only into a selected range', async () => {
      const mic = h.setupDictation()
      const settings = deferred<unknown>()
      const result = deferred<unknown>()
      mic.getModalitySettings.mockReturnValue(settings.promise)
      mic.finishDictation.mockReturnValue(result.promise)
      await h.render()
      await h.edit('请替换此处。')
      h.input().setSelectionRange(1, 5)
      await h.click('语音输入')
      await mic.pcm(0.1)
      await act(async () => settings.resolve({ voice: { speechToText: { effectiveStreaming: true } } }))
      await mic.pcm(0.2)
      expect(mic.sendLiveVoiceAudio).toHaveBeenCalledTimes(2)
      expect(mic.sendLiveVoiceAudio.mock.calls[0]![0].pcmBase64).not.toBe(mic.sendLiveVoiceAudio.mock.calls[1]![0].pcmBase64)
      await mic.transcript('提交')
      await h.click('结束录音并识别')
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 210)) })
      expect(mic.finishDictation).toHaveBeenCalledExactlyOnceWith({ callId: 'dict-call-1' })
      expect(h.input().value).toBe('请替换此处。')
      await act(async () => result.resolve({ status: 'complete', text: '先别提交' }))
      expect(mic.ghost()).toBe('先别提交')
      expect(h.input().value).toBe('请替换此处。')
      await h.key('Tab', { isComposing: true })
      expect(h.input().value).toBe('请替换此处。')
      await h.key('ArrowRight')
      expect(h.input().value).toBe('请先别提交。')
      expect(mic.ghost()).toBeUndefined()
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(mic.transcribeSpeech).not.toHaveBeenCalled()
    })

    it('prevents incomplete dictation and late callbacks from sending an existing or replacement draft', async () => {
      const mic = h.setupDictation()
      mic.finishDictation.mockResolvedValue({ status: 'unknown', text: '保留待确认' })
      await h.render()
      await h.edit('原来')
      await h.click('语音输入')
      await mic.pcm()
      await h.click('发送原始听写')
      expect(h.input().value).toBe('原来')
      expect(mic.ghost()).toBe('保留待确认')
      await h.key('Escape')
      expect(mic.ghost()).toBeUndefined()
      const pending = deferred<unknown>()
      mic.finishDictation.mockReturnValue(pending.promise)
      await h.click('语音输入')
      await mic.pcm()
      await h.click('发送原始听写')
      await h.click('取消录音')
      await h.edit('手动输入')
      await act(async () => pending.resolve({ status: 'complete', text: '迟到' }))
      expect(h.input().value).toBe('手动输入')
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(mic.transcribeSpeech).not.toHaveBeenCalled()
    })

    it('only sends the bound, complete raw dictation once after an explicit click', async () => {
      const mic = h.setupDictation()
      await h.render()
      await h.edit('确认')
      await h.click('语音输入')
      await mic.pcm()
      await h.click('发送原始听写')
      expect(h.mocks.send).toHaveBeenCalledExactlyOnceWith({ target: { kind: 'session', sessionId: h.sessionId }, text: '确认准确终稿' })
      expect(mic.transcribeSpeech).not.toHaveBeenCalled()
    })

    it.each(['/goal 目标', '/skill demo', '/compact', '/plugin'])('keeps batch dictation %s literal on acceptance and submission', async (text) => {
      const mic = h.setupDictation()
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: { effectiveStreaming: false } } })
      mic.transcribeSpeech.mockResolvedValue({ ok: true, text })
      await h.render()
      await h.click('语音输入')
      await mic.pcm()
      await h.click('结束录音并识别')
      expect(mic.ghost()).toBe(`\\${text}`)
      expect(h.input().value).toBe('')
      await h.key('Tab')
      expect(h.input().value).toBe(`\\${text}`)
      expect(h.mocks.send).not.toHaveBeenCalled()
      await h.key('Enter')
      expect(h.mocks.send).toHaveBeenCalledExactlyOnceWith({ target: { kind: 'session', sessionId: h.sessionId }, text: `\\${text}` })
      expect(h.mocks.command).not.toHaveBeenCalled()
      expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
    })

    it('ends a pending dictation wait explicitly, preserves interim text for manual acceptance, and ignores later completion', async () => {
      const mic = h.setupDictation()
      const pending = deferred<unknown>()
      mic.finishDictation.mockReturnValue(pending.promise)
      await h.render()
      await h.click('语音输入')
      await mic.pcm()
      await mic.transcript('不确定')
      await h.click('发送原始听写')
      await h.click('结束等待，保留已识别文字')
      await act(async () => pending.resolve({ status: 'complete', text: '晚到内容' }))
      expect(mic.ghost()).toBe('不确定')
      expect(h.container.textContent).toContain('未完成')
      expect(h.input().value).toBe('')
      expect(mic.stopLiveVoiceCall).toHaveBeenCalledOnce()
      await h.key('Tab')
      expect(h.input().value).toBe('不确定')
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('keeps pending dictation bound to one generation and one session, including late acquisition failure', async () => {
      const mic = h.setupDictation()
      const stale = deferred<void>()
      mic.startLiveVoiceCall.mockImplementationOnce(async () => {
        await stale.promise
        throw new Error('cancelled earlier capture')
      })
      await h.render()
      await h.click('语音输入')
      await h.click('取消录音')
      await h.click('语音输入')
      await act(async () => stale.resolve())
      await mic.pcm()
      await mic.transcript('还在录音')
      expect(mic.ghost()).toBe('还在录音')
      const result = deferred<unknown>()
      mic.finishDictation.mockReturnValue(result.promise)
      await h.click('发送原始听写')
      await h.render({ sessionId: `${h.sessionId}-other` })
      await h.edit('其他会话')
      await act(async () => result.resolve({ status: 'complete', text: '迟到' }))
      expect(mic.ghost()).toBeUndefined()
      expect(h.input().value).toBe('其他会话')
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('discards dictation work on edits and allows no empty result to arm a later send', async () => {
      const mic = h.setupDictation()
      await h.render()
      await h.click('语音输入')
      await mic.pcm()
      await mic.transcript('听写')
      await h.edit('用户的最新修改')
      expect(mic.ghost()).toBeUndefined()
      expect(mic.mockTrack.stop).toHaveBeenCalledOnce()
      mic.finishDictation.mockResolvedValue({ status: 'complete', text: '' })
      await h.click('语音输入')
      await mic.pcm()
      await h.click('发送原始听写')
      await h.edit('后续主动编辑')
      expect(h.input().value).toBe('后续主动编辑')
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('reviews only each newly stable dictation segment, retains original and ignores enhancement after acceptance', async () => {
      const mic = h.setupDictation()
      const result = deferred<unknown>()
      const reviewDictation = vi.fn().mockImplementation((request: { phase: string }) => (
        request.phase === 'stable' ? Promise.resolve({ status: 'reviewed', text: '稳态整理' }) : result.promise
      ))
      const cancelDictationReview = vi.fn()
      Object.assign(window.workbench, { reviewDictation, cancelDictationReview })
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: { effectiveStreaming: true, dictationPolicy: { realtime: true, mode: 'natural' } } } })
      await h.render()
      await h.click('语音输入')
      await mic.pcm()
      await mic.transcript('原文')
      expect(reviewDictation).not.toHaveBeenCalled()
      await mic.transcript('稳定段', true)
      await mic.transcript('稳定段', true)
      expect(reviewDictation).toHaveBeenCalledOnce()
      expect(mic.ghost()).toBe('稳态整理')
      await h.click('结束录音并识别')
      expect(mic.ghost()).toBe('准确终稿')
      expect(reviewDictation).toHaveBeenCalledTimes(2)
      await h.key('Tab')
      await act(async () => result.resolve({ status: 'reviewed', text: '过期整理' }))
      expect(cancelDictationReview).toHaveBeenCalledOnce()
      expect(mic.ghost()).toBeUndefined()
      expect(h.input().value).toBe('准确终稿')
    })

    it('releases a microphone permission granted after dictation cancellation without starting ASR', async () => {
      const mic = h.setupDictation()
      const late = deferred<unknown>()
      mic.getUserMedia.mockReturnValueOnce(late.promise)
      await h.render()
      await h.click('语音输入')
      await h.click('取消录音')
      await act(async () => late.resolve({ getTracks: () => [mic.mockTrack] }))
      expect(mic.mockTrack.stop).toHaveBeenCalledOnce()
      expect(mic.startLiveVoiceCall).not.toHaveBeenCalled()
      expect(mic.transcribeSpeech).not.toHaveBeenCalled()
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('rejects repeat sends on the same dictation and does not review explicit raw sends', async () => {
      const mic = h.setupDictation()
      const reviewDictation = vi.fn()
      Object.assign(window.workbench, { reviewDictation })
      await h.render()
      await h.click('语音输入')
      await mic.pcm()
      await act(async () => {
        const send = h.container.querySelector<HTMLButtonElement>('[aria-label="发送原始听写"]')!
        send.click()
        send.click()
      })
      expect(mic.finishDictation).toHaveBeenCalledOnce()
      expect(reviewDictation).not.toHaveBeenCalled()
      expect(h.mocks.send).toHaveBeenCalledOnce()
    })

    it('cancels just the in-flight batch dictation and never cancels a completed request', async () => {
      const mic = h.setupDictation()
      const pending = deferred<unknown>()
      const cancelTranscription = vi.fn()
      Object.assign(window.workbench, { cancelTranscription })
      mic.getModalitySettings.mockResolvedValue({ voice: { speechToText: { effectiveStreaming: false } } })
      mic.transcribeSpeech.mockReturnValueOnce(pending.promise)
      await h.render()
      await h.click('语音输入')
      await mic.pcm()
      await h.click('发送原始听写')
      await h.click('取消录音')
      const id = mic.transcribeSpeech.mock.calls[0]![0].transcriptionId
      expect(id).toBeTruthy()
      expect(cancelTranscription).toHaveBeenCalledExactlyOnceWith(id)
      await h.click('语音输入')
      await mic.pcm()
      await h.click('结束录音并识别')
      await act(async () => pending.resolve({ ok: true, text: '旧内容' }))
      expect(cancelTranscription).toHaveBeenCalledOnce()
      expect(mic.ghost()).toBe('批量终稿')
      expect(h.mocks.send).not.toHaveBeenCalled()
    })
  })
})
