// SPDX-License-Identifier: MPL-2.0
import { digest, noop, useComposerHarness } from './test-support/composer-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ChatQueuedMessage, ChatTurnControlRequest, ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import { mediaReadImplementationKey } from '@shared/tools/mediaRead'
import { RUNTIME_PROMPT_IMAGE_MAX_COUNT } from '@shared/runtime/context/runtimePromptImage'
import { useWorkbenchStore } from '@/store'
import { NativeSurfaceVisibilityProvider } from '@/features/workbench/nativeSurfaceVisibility'
import { ChatSurfaceTemplate } from '@/frontends/default/templates/ChatSurfaceTemplate'
import { ThemeContext, type ThemeContextValue } from '@/theme/ThemeProvider'
import { PrototypeComposer } from './PrototypeComposer'
import { useConversationColumnDrop } from './useConversationColumnDrop'
import { insertComposerReference, updateComposerAnnotation } from './composerInsertion'
import { applyComposerAnnotation } from './composerAnnotationDraft'
import { clearComposerClipboardBundlesForTest } from './composerAttachmentOperations'

describe('PrototypeComposer — attachments, media review, drag-and-drop, and tray layout', () => {
  const h = useComposerHarness()

  describe('attachment budgets, annotations, references, and side-session isolation', () => {
    it('accepts inline files and images up to 50 MiB and rejects a further attachment above the 50 MiB total', async () => {
      const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader, blob: Blob) {
        Object.defineProperty(this, 'result', { configurable: true, value: `data:${blob.type};base64,c2FtcGxl` })
        this.dispatchEvent(new Event('load'))
      })
      await h.render()
      const files = [
        new File(['file'], 'large.txt', { type: 'text/plain' }),
        new File(['image'], 'large.png', { type: 'image/png' }),
        new File(['extra'], 'ten-mib.txt', { type: 'text/plain' }),
        new File(['x'], 'overflow.txt', { type: 'text/plain' }),
      ]
      Object.defineProperty(files[0]!, 'size', { value: 20 * 1024 * 1024 })
      Object.defineProperty(files[1]!, 'size', { value: 20 * 1024 * 1024 })
      Object.defineProperty(files[2]!, 'size', { value: 10 * 1024 * 1024 })
      await act(async () => {
        const picker = h.container.querySelector<HTMLInputElement>('input[type="file"]')!
        Object.defineProperty(picker, 'files', { configurable: true, value: files })
        picker.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(read).toHaveBeenCalledTimes(3)
      expect(useWorkbenchStore.getState().pendingAttachments.map((attachment) => attachment.name)).toEqual(['large.txt', 'large.png', 'ten-mib.txt'])
      expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toBe('chatInput.attachmentBatchLimit')
    })

    it('keeps a selected image beyond the inline budget as a Host-retained original', async () => {
      const file = new File(['image'], 'full-size.png', { type: 'image/png' })
      Object.defineProperty(file, 'size', { value: 24 * 1024 * 1024 })
      const storedFile = { id: 'a'.repeat(32), byteLength: file.size, sha256: `sha256:${'b'.repeat(64)}` }
      const captureSelectedChatFile = vi.fn(async () => ({ type: 'file', name: file.name, mimeType: file.type, content: '', storedFile }))
      Object.assign(window.workbench, { captureSelectedChatFile })
      await h.render()
      await act(async () => {
        const picker = h.container.querySelector<HTMLInputElement>('input[type="file"]')!
        Object.defineProperty(picker, 'files', { configurable: true, value: [file] })
        picker.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(captureSelectedChatFile).toHaveBeenCalledExactlyOnceWith(file)
      expect(useWorkbenchStore.getState().pendingAttachments).toMatchObject([{ name: file.name, type: 'file', storedFile }])
      expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toBe('chatInput.imageRetainedAsFile')
    })

    it('adds terminal references to the draft, supplying an instruction only when empty and never sends automatically', async () => {
      await h.render()
      const insertion = {
        kind: 'quote' as const,
        quote: { sourceRole: 'user' as const, scope: 'selection' as const, sourceLabel: '终端 1', text: 'ANSWER_y\nhongbaoshu://terminal-output/reference' },
        defaultText: '请分析终端输出。',
      }
      await act(async () => { insertComposerReference(insertion, { scope: 'main', sessionId: h.sessionId }) })
      expect(h.input().value).toBe('请分析终端输出。')
      await h.edit('保留这段已有文字')
      await act(async () => { insertComposerReference(insertion, { scope: 'main', sessionId: h.sessionId }) })
      expect(h.input().value).toBe('保留这段已有文字')
      expect(h.container.querySelector('[role="group"][aria-label="2 个选区"]')).not.toBeNull()
      expect(h.container.textContent).toContain('终端 1')
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(h.mocks.sendRich).not.toHaveBeenCalled()
    })

    it('groups annotations and real image previews, removes only the chosen group and sends untouched rich originals', async () => {
      await h.render()
      const quote = {
        sourceRole: 'user' as const, scope: 'selection' as const, text: '  line one\r\n\tline two\r\n',
        source: { workspacePath: 'F:/workspace', relativePath: 'source.ts', startLine: 1, endLine: 2 },
        annotation: { id: 'note-a', note: '  review this\r\n' },
      }
      await act(async () => {
        insertComposerReference({ kind: 'quote', quote })
        insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: 'note.png', content: 'AA==', mimeType: 'image/png', annotationIds: ['note-a'] } })
        insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: 'photo.png', content: 'AA==', mimeType: 'image/png' } })
        insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'original.txt', content: 'aGk=', mimeType: 'text/plain' } })
      })
      expect(h.container.textContent).toContain('1 条批注')
      expect(h.container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA==')
      await h.click('移除图片')
      expect(useWorkbenchStore.getState().pendingAttachments.map((item) => item.name)).toEqual(['note.png', 'original.txt'])
      await h.click('发送')
      expect(h.mocks.sendRich).toHaveBeenCalledWith(h.sessionId, '', expect.objectContaining({
        userTurn: expect.objectContaining({
          quotes: [quote],
          attachments: [
            expect.objectContaining({ name: 'note.png', content: 'AA==', annotationIds: ['note-a'] }),
            expect.objectContaining({ name: 'original.txt', content: 'aGk=' }),
          ],
        }),
      }))
      expect(h.container.querySelector('[data-screen-label="会话附件区"]')).toBeNull()
    })

    it('updates a bound annotation once and does not resurrect it after draft removal or send', async () => {
      await h.render()
      const quote = { sourceRole: 'user' as const, scope: 'selection' as const, text: '选中的网页内容', source: { kind: 'web' as const, url: 'https://example.test/page' }, annotation: { id: 'browser-note', note: '初稿' } }
      const file = { type: 'file' as const, name: 'note.txt', content: 'aGk=', mimeType: 'text/plain', annotationIds: ['browser-note'] }
      await act(async () => insertComposerReference({ kind: 'annotation', quote, attachments: [file], mode: 'attach' }))
      await act(async () => updateComposerAnnotation({ ...quote, annotation: { ...quote.annotation, note: '修改后的批注' } }, [file]))
      expect(h.container.textContent).toContain('1 条批注')
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(1)
      await h.click('发送')
      expect(h.mocks.sendRich).toHaveBeenCalledWith(h.sessionId, '', expect.objectContaining({
        userTurn: expect.objectContaining({
          quotes: [expect.objectContaining({ annotation: { id: 'browser-note', note: '修改后的批注' } })],
          attachments: [expect.objectContaining(file)],
        }),
      }))
      await act(async () => updateComposerAnnotation(quote, [file]))
      expect(h.container.querySelector('[data-screen-label="会话附件区"]')).toBeNull()
      await act(async () => insertComposerReference({ kind: 'annotation', quote, attachments: [file], mode: 'attach' }))
      await h.click('移除批注')
      await act(async () => updateComposerAnnotation(quote, [file]))
      expect(useWorkbenchStore.getState().pendingAttachments).toEqual([])
      expect(h.container.querySelector('[data-screen-label="会话附件区"]')).toBeNull()
    })

    it('keeps distinct storedFile-backed annotation attachments and their byteLength across updates', async () => {
      await h.render()
      const quote = { sourceRole: 'user' as const, scope: 'selection' as const, text: '选中的网页内容', source: { kind: 'web' as const, url: 'https://example.test/page' }, annotation: { id: 'stored-note', note: '初稿' } }
      const storedA = { id: 'a'.repeat(32), byteLength: 4096, sha256: digest('1') }
      const storedB = { id: 'b'.repeat(32), byteLength: 8192, sha256: digest('2') }
      const fileA = { type: 'file' as const, name: 'capture.bin', content: '', mimeType: 'application/octet-stream', storedFile: storedA }
      const fileB = { type: 'file' as const, name: 'capture.bin', content: '', mimeType: 'application/octet-stream', storedFile: storedB }
      await act(async () => insertComposerReference({ kind: 'annotation', quote, attachments: [fileA], mode: 'attach' }))
      const initial = useWorkbenchStore.getState().pendingAttachments
      expect(initial).toMatchObject([{ name: 'capture.bin', size: 4096, storedFile: storedA, annotationIds: ['stored-note'] }])
      await act(async () => updateComposerAnnotation({ ...quote, annotation: { id: 'stored-note', note: '新增同名原件' } }, [fileA, fileB]))
      const updated = useWorkbenchStore.getState().pendingAttachments
      expect(updated).toMatchObject([
        { id: initial[0]!.id, name: 'capture.bin', size: 4096, storedFile: storedA },
        { name: 'capture.bin', size: 8192, storedFile: storedB },
      ])
      expect(updated[1]!.id).not.toBe(initial[0]!.id)
      const afterRemoval = applyComposerAnnotation(
        [{ ...quote, id: 'quote-1', isSelection: true, createdAt: 1, sourceAnnotationAttachments: [fileA] }],
        [],
        { kind: 'annotation', quote, attachments: [fileA, fileB], mode: 'update' },
      )
      expect(afterRemoval?.attachments).toMatchObject([{ name: 'capture.bin', size: 8192, storedFile: storedB }])
    })

    it('keeps one draft media delivery per retained version, allowing same-name revisions', async () => {
      await h.render()
      await act(async () => {
        for (const [id, version] of [['a', '1'], ['b', '1'], ['c', '2']]) {
          insertComposerReference({
            kind: 'attachment',
            attachment: {
              type: 'file', name: 'video.mp4', content: '', mimeType: 'video/mp4',
              storedFile: { id: id.repeat(32), mediaDelivery: 'video', byteLength: 24, sha256: digest(version) },
            },
          })
        }
      })
      expect(useWorkbenchStore.getState().pendingAttachments.map((item) => item.storedFile?.sha256)).toEqual([digest('1'), digest('2')])
    })

    it('keeps a retained attachment location in the draft tag and sends its version without bytes', async () => {
      await h.render()
      const quote = {
        sourceRole: 'user' as const, scope: 'selection' as const, sourceMessageId: 'delivered', sourceLabel: 'cut.wav',
        text: 'Review the cut', media: { artifactId: 'attachment:1', revision: digest('e'), kind: 'audio' as const, startSec: 1.25, endSec: 2.5 },
      }
      await act(async () => insertComposerReference({ kind: 'quote', quote }))
      expect(h.container.querySelector('[data-media-location="true"]')?.textContent).toContain('1.25')
      await h.click('发送')
      expect(h.mocks.sendRich).toHaveBeenCalledWith(h.sessionId, '', expect.objectContaining({ userTurn: expect.objectContaining({ quotes: [quote] }) }))
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(0)
    })

    it('rejects over-budget inline attachment insertions with a warning toast while admitting storedFile originals', async () => {
      await h.render()
      await act(async () => {
        for (let index = 0; index < RUNTIME_PROMPT_IMAGE_MAX_COUNT; index += 1) {
          insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: `img-${index}.png`, content: 'AA==', mimeType: 'image/png' } })
        }
      })
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(RUNTIME_PROMPT_IMAGE_MAX_COUNT)
      await act(async () => {
        insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: 'overflow.png', content: 'AA==', mimeType: 'image/png' } })
      })
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(RUNTIME_PROMPT_IMAGE_MAX_COUNT)
      expect(useWorkbenchStore.getState().toasts.at(-1)).toMatchObject({ type: 'warning', message: 'chatInput.imageBatchLimit' })
      const storedVideo = { id: 'c'.repeat(32), byteLength: 50 * 1024 * 1024, sha256: digest('3') }
      await act(async () => {
        insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'video.mp4', content: '', mimeType: 'video/mp4', storedFile: storedVideo } })
      })
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(RUNTIME_PROMPT_IMAGE_MAX_COUNT + 1)
      expect(useWorkbenchStore.getState().pendingAttachments.at(-1)).toMatchObject({ name: 'video.mp4', size: 50 * 1024 * 1024, storedFile: storedVideo })
    })

    it('routes a reference to its explicit side session and restores independent side drafts after switching', async () => {
      const sideId = `${h.sessionId}-side`
      const draw = (id: string) => h.renderRaw(
        <>
          <section data-owner="main"><PrototypeComposer onCommand={h.mocks.command} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={noop} /></section>
          <section data-owner="side"><PrototypeComposer draftScope="side" sessionId={id} onCommand={h.mocks.command} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={noop} /></section>
        </>,
      )
      await draw(sideId)
      await act(async () => {
        insertComposerReference({ kind: 'text', text: 'main draft' })
        insertComposerReference({ kind: 'text', text: 'side draft' }, { scope: 'side', sessionId: sideId })
        insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'side.txt', content: 'aGk=', mimeType: 'text/plain' } }, { scope: 'side', sessionId: sideId })
      })
      expect(h.container.querySelector<HTMLTextAreaElement>('[data-owner="main"] textarea')?.value).toBe('main draft')
      expect(h.container.querySelector<HTMLTextAreaElement>('[data-owner="side"] textarea')?.value).toBe('side draft')
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(0)
      await draw(`${sideId}-other`)
      expect(h.container.querySelector<HTMLTextAreaElement>('[data-owner="side"] textarea')?.value).toBe('')
      await act(async () => insertComposerReference({ kind: 'text', text: 'queued for first side' }, { scope: 'side', sessionId: sideId }))
      await draw(sideId)
      expect(h.container.querySelector<HTMLTextAreaElement>('[data-owner="side"] textarea')?.value).toBe('side draft\nqueued for first side')
      await h.click('发送', h.container.querySelector('[data-owner="side"]')!)
      expect(h.mocks.sendRich).toHaveBeenCalledWith(sideId, 'side draft\nqueued for first side', expect.objectContaining({
        userTurn: expect.objectContaining({ attachments: [expect.objectContaining({ name: 'side.txt', content: 'aGk=' })] }),
      }))
      expect(h.container.querySelector<HTMLTextAreaElement>('[data-owner="main"] textarea')?.value).toBe('main draft')
    })

    it('does not attach a completed file read to a newly selected session', async () => {
      const readers: FileReader[] = []
      vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) { readers.push(this) })
      await h.render()
      await act(async () => {
        const file = h.container.querySelector<HTMLInputElement>('input[type="file"]')!
        Object.defineProperty(file, 'files', { configurable: true, value: [new File(['original'], 'earlier.txt', { type: 'text/plain' })] })
        file.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => useWorkbenchStore.setState({ currentSessionId: `${h.sessionId}-new` }))
      await act(async () => {
        Object.defineProperty(readers[0], 'result', { configurable: true, value: 'data:text/plain;base64,b3JpZ2luYWw=' })
        readers[0].dispatchEvent(new Event('load'))
      })
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(0)
      expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toContain('会话已切换')
    })
  })

  describe('Astra media review intervals and audio opt-in', () => {
    it('selects a review interval in the existing attachment menu and keeps it with the file', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: true, defaultMode: 'steer' }
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true as const, snapshot }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      const option = useWorkbenchStore.getState().availableModels[0]!
      useWorkbenchStore.setState({ availableModels: [{ ...option, modelId: 'gpt-6.3-astra', serviceTierRoute: 'responses' }] })
      await h.render({ generating: true })
      const attach = (name: string) => insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name, content: 'YWJj', mimeType: 'video/mp4' } })
      await act(async () => { attach('film.mp4') })
      const menu = () => document.querySelector<HTMLElement>('[data-screen-label="输入器附件右键菜单"]')!
      const action = (label: string) => [...menu().querySelectorAll('button')].find((button) => button.textContent === label)!
      const show = () => act(async () => {
        h.container.querySelector<HTMLElement>('.hbs-cluster-brick[title^="film.mp4"]')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 200 }))
      })
      await show()
      await act(async () => action('按转写关键词复核').click())
      expect(menu().querySelector('input')).toBe(document.activeElement)
      await act(async () => action('返回').click())
      await act(async () => action('按时间段复核').click())
      const field = menu().querySelector('input')!
      const fill = (value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await fill('6-4')
      expect(action('应用').disabled).toBe(true)
      await fill('1-2.5, 4-8')
      await act(async () => action('应用').click())
      expect(menu()).toBeNull()
      await act(async () => { attach('other.mp4') })
      await show()
      expect(action('取消复核')).toBeDefined()
      await act(async () => action('后移一位').click())
      await h.edit('review')
      await h.key('Enter')
      expect(control).toHaveBeenCalledWith(expect.objectContaining({
        type: 'enqueue',
        send: expect.objectContaining({ astra: { media: { kind: 'video', index: 1, name: 'film.mp4', intervals: [{ start: 1, end: 2.5 }, { start: 4, end: 8 }] } } }),
      }))
    })

    it.each([true, false])('shows manual Astra review according to the provider implementation even when media_read is off (%s)', async (enabled) => {
      const profiles = normalizeAgentProfiles([{ id: 'review', name: 'Review', defaultForChat: true, tools: { media_read: false, [mediaReadImplementationKey('openai')]: enabled } }])
      Object.assign(window.workbench, { loadAgentProfiles: vi.fn(async () => profiles), getSessionMetadata: vi.fn(async () => ({})) })
      const option = useWorkbenchStore.getState().availableModels[0]!
      useWorkbenchStore.setState({ availableModels: [{ ...option, modelId: 'gpt-6.3-astra', serviceTierRoute: 'responses' }] })
      await h.render()
      await act(async () => { insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'example.wav', content: 'YWJj', mimeType: 'audio/wav' } }) })
      await act(async () => {
        h.container.querySelector<HTMLElement>('.hbs-cluster-brick[title^="example.wav"]')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      })
      const menu = document.querySelector<HTMLElement>('[data-screen-label="输入器附件右键菜单"]')!
      expect(menu.textContent?.includes('下轮由 OpenAI 复核整段音频')).toBe(enabled)
      if (!enabled) expect(menu.querySelector('button:disabled')?.textContent).toContain('prototype.chat.mediaReviewDisabled')
    })

    it('does not silently send a manually scoped review as a normal request after the channel is disabled', async () => {
      const listeners = new Set<() => void>()
      let enabled = true
      Object.assign(window.workbench, {
        loadAgentProfiles: vi.fn(async () => normalizeAgentProfiles([{ id: 'review', name: 'Review', defaultForChat: true, tools: { [mediaReadImplementationKey('openai')]: enabled } }])),
        getSessionMetadata: vi.fn(async () => ({})),
        onAgentConfigurationChanged: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      })
      const option = useWorkbenchStore.getState().availableModels[0]!
      useWorkbenchStore.setState({ availableModels: [{ ...option, modelId: 'gpt-6.3-astra', serviceTierRoute: 'responses' }] })
      await h.render()
      await act(async () => { insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'test.wav', content: 'YWJj', mimeType: 'audio/wav' } }) })
      const show = () => act(async () => {
        h.container.querySelector<HTMLElement>('.hbs-cluster-brick[title^="test.wav"]')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      })
      const actions = () => [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="输入器附件右键菜单"] button')]
      await show()
      await act(async () => { actions().find((button) => button.textContent === '下轮由 OpenAI 复核整段音频')!.click() })
      enabled = false
      await act(async () => { for (const listener of listeners) listener() })
      await h.edit('review')
      await h.key('Enter')
      expect(h.mocks.sendRich).not.toHaveBeenCalled()
      expect(h.mocks.send).not.toHaveBeenCalled()
      await show()
      expect(actions().find((button) => button.textContent === '取消复核')?.disabled).toBe(false)
      expect(actions().find((button) => button.textContent === 'prototype.chat.mediaReviewDisabled')?.disabled).toBe(true)
    })

    it.each(['send', 'return'])('preserves the correct Astra selection on queue edit and %s', async (action) => {
      const option = useWorkbenchStore.getState().availableModels[0]!
      useWorkbenchStore.setState({ availableModels: [{ ...option, modelId: 'gpt-6.3-astra', serviceTierRoute: 'responses' }] })
      const astra = { persistent: 'start', media: { kind: 'video', index: 1, name: 'film.mp4', intervals: [{ start: 1, end: 2 }] } } as const
      const item: ChatQueuedMessage = {
        id: 'q-review', mode: 'queue', status: 'queued', createdAt: 1,
        send: {
          sessionId: h.sessionId, requestId: 'q-review', content: 'review', backendType: 'native_agent', model: 'gpt-6.3-astra', thinkingTier: 'off', astra,
          userTurn: {
            version: 1, messageId: 'review-user', displayContent: 'review',
            attachments: [
              { type: 'file', name: 'film.mp4', content: 'YWJj', mimeType: 'video/mp4' },
              { type: 'file', name: 'film.mp4', content: 'ZGVm', mimeType: 'video/mp4' },
            ],
          },
        },
      }
      let snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [item], pausedReason: 'user_stopped', active: false, defaultMode: 'steer' }
      const control = vi.fn(async (request: ChatTurnControlRequest) => {
        if (request.type === 'begin_edit') snapshot = { ...snapshot, revision: 1, queue: [{ ...item, status: 'editing', savedDraft: request.savedDraft }] }
        if (request.type === 'queue') snapshot = { ...snapshot, revision: 2, queue: [item] }
        return { ok: true as const, snapshot }
      })
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      if (action === 'return') {
        await act(async () => { insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'before.wav', content: 'YWJj', mimeType: 'audio/wav' } }) })
        const brick = h.container.querySelector<HTMLElement>('.hbs-cluster-brick[title^="before.wav"]')!
        await act(async () => { brick.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
        const actions = [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="输入器附件右键菜单"] button')]
        await act(async () => actions.find((button) => button.textContent === '下轮由 OpenAI 复核整段音频')!.click())
      }
      await h.click('prototype.chat.editQueued')
      expect(h.input().value).toBe('review')
      expect(h.container.textContent).toContain('片段复核')
      if (action === 'return') {
        await h.click('prototype.chat.queueReturnEdit')
        expect(h.container.textContent).toContain('整段音频复核')
        expect(h.container.textContent).not.toContain('片段复核')
        return
      }
      await h.edit('review the ending')
      await h.key('Enter')
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'enqueue', editId: item.id, mode: 'queue', send: expect.objectContaining({ astra, content: 'review the ending' }),
      }))
    })

    it('lets the user opt in to whole audio only through the selected attachment and undo it', async () => {
      const option = useWorkbenchStore.getState().availableModels[0]!
      useWorkbenchStore.setState({ availableModels: [{ ...option, modelId: 'gpt-6.3-astra', serviceTierRoute: 'responses' }] })
      await h.render()
      await act(async () => { insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'audio.wav', content: 'YWJj', mimeType: 'audio/wav' } }) })
      const brick = () => h.container.querySelector<HTMLElement>('.hbs-cluster-brick[title^="audio.wav"]')!
      const choose = async (label: string) => {
        await act(async () => { brick().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
        const buttons = document.querySelectorAll<HTMLButtonElement>('[data-screen-label="输入器附件右键菜单"] button')
        await act(async () => [...buttons].find((button) => button.textContent === label)!.click())
      }
      expect(brick().textContent).not.toContain('整段音频复核')
      await choose('下轮由 OpenAI 复核整段音频')
      expect(brick().textContent).toContain('整段音频复核')
      await choose('取消复核')
      expect(brick().textContent).not.toContain('整段音频复核')
    })
  })

  describe('drag-and-drop overlays, clustered tray, long pastes, and reordering', () => {
    it('activates container snap overlay across preview mode, supports folder quote drops, and handles internal reference drops', async () => {
      const captureSelectedChatDirectory = vi.fn().mockResolvedValue({
        text: '[目录: F:\\SampleProject\\src]\n- index.ts\n- App.tsx',
        source: { kind: 'workspace', workspaceId: 'ws-main', workspaceName: 'HBS', workspacePath: 'F:/SampleProject', relativePath: 'src' },
      })
      const captureSelectedChatFile = vi.fn().mockRejectedValue(new Error('chat_attachment_source_invalid'))
      Object.assign(window.workbench, { captureSelectedChatFile, captureSelectedChatDirectory })

      await h.render()
      await h.edit('# 标题预览')
      await h.click('展开输入器')
      const previewBtn = h.container.querySelector<HTMLButtonElement>('button[aria-label="预览"]')
      expect(previewBtn).not.toBeNull()
      await act(async () => previewBtn!.click())
      expect(h.container.querySelector('textarea')).toBeNull()

      const composerCard = h.container.querySelector<HTMLElement>('.hbs-composer')!
      await act(async () => {
        const enterEvent = new Event('dragenter', { bubbles: true, cancelable: true })
        Object.defineProperty(enterEvent, 'shiftKey', { value: true })
        Object.defineProperty(enterEvent, 'dataTransfer', { value: { types: ['Files'], files: [], items: [] } })
        composerCard.dispatchEvent(enterEvent)
      })
      expect(composerCard.getAttribute('data-drag-active')).toBe('1')
      expect(composerCard.querySelector('[data-hbs-composer-dropzone]')).not.toBeNull()
      expect(composerCard.querySelector('[data-hbs-composer-dropzone-annotate]')).not.toBeNull()

      const folderHandle = new File([], 'src', { type: '' })
      await act(async () => {
        const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(dropEvent, 'shiftKey', { value: false })
        Object.defineProperty(dropEvent, 'dataTransfer', { value: { types: ['Files'], files: [folderHandle], getData: () => '' } })
        composerCard.dispatchEvent(dropEvent)
      })

      await vi.waitFor(() => { expect(captureSelectedChatDirectory).toHaveBeenCalledWith(folderHandle) })
      expect(composerCard.querySelector('[data-hbs-composer-dropzone]')).toBeNull()
      expect(h.container.textContent).toContain('src')
      expect(h.container.querySelector('[aria-label="移除选区"]')).not.toBeNull()

      const refPayload = JSON.stringify([{
        kind: 'quote',
        quote: {
          sourceRole: 'user', scope: 'selection', text: '来自文件树的引用摘要',
          source: { kind: 'workspace', workspaceName: 'HBS', workspacePath: 'F:/SampleProject', relativePath: 'README.md' },
        },
      }])
      await act(async () => {
        const dropRefEvent = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(dropRefEvent, 'dataTransfer', {
          value: { types: ['application/x-hbs-composer-reference'], files: [], getData: (mime: string) => (mime === 'application/x-hbs-composer-reference' ? refPayload : '') },
        })
        composerCard.dispatchEvent(dropRefEvent)
      })
      expect(h.container.querySelector('[role="group"][aria-label="2 个选区"]')).not.toBeNull()
      expect(h.container.textContent).toContain('README.md')
    })

    it('shows progressive column scrim + composer dropzone and immediately clears both when dropping directly onto the composer or cancelling drag', async () => {
      const captureSelectedChatFile = vi.fn().mockResolvedValue({ type: 'file', name: 'spec.md', mimeType: 'text/markdown', content: 'IyBTcGVj' })
      Object.assign(window.workbench, { captureSelectedChatFile })

      function ColumnHarness() {
        const columnDrop = useConversationColumnDrop(true)
        return (
          <NativeSurfaceVisibilityProvider visible>
            <ChatSurfaceTemplate
              values={{
                chatSurfaceDisplay: 'flex',
                isChat: true,
                columnDragActive: columnDrop.dragActive,
                columnDragEnter: columnDrop.columnDragProps.onDragEnter,
                columnDragOver: columnDrop.columnDragProps.onDragOver,
                columnDragLeave: columnDrop.columnDragProps.onDragLeave,
                columnDrop: columnDrop.columnDragProps.onDrop,
              }}
              slots={{
                Messages: <div data-test-stream="1">历史会话消息</div>,
                Composer: () => (
                  <PrototypeComposer
                    onCommand={h.mocks.command}
                    onOpenPermissions={noop}
                    onOpenLedger={noop}
                    onOpenSource={noop}
                    externalDragActive={columnDrop.dragActive}
                    externalDragAnnotate={columnDrop.dragAnnotate}
                    onExternalDragReset={columnDrop.clearDrag}
                    onDropReady={columnDrop.registerDropHandler}
                  />
                ),
              }}
            />
          </NativeSurfaceVisibilityProvider>
        )
      }

      await h.renderRaw(<ColumnHarness />)
      const stream = h.container.querySelector<HTMLElement>('[data-test-stream="1"]')!
      const composerCard = h.container.querySelector<HTMLElement>('.hbs-composer')!
      const textarea = h.container.querySelector<HTMLTextAreaElement>('textarea')!

      await act(async () => {
        const overStream = new Event('dragover', { bubbles: true, cancelable: true })
        Object.defineProperty(overStream, 'dataTransfer', { value: { types: ['Files'], files: [], dropEffect: 'none' } })
        stream.dispatchEvent(overStream)
      })
      expect(h.container.querySelector('[data-hbs-conversation-drop-scrim="1"]')).not.toBeNull()
      expect(h.container.querySelector('[data-hbs-conversation-drop-frame="1"]')).not.toBeNull()
      expect(composerCard.querySelector('[data-hbs-composer-dropzone="1"]')).not.toBeNull()
      expect(composerCard.querySelector('[data-hbs-composer-dropzone-direct="1"]')).toBeNull()

      await act(async () => {
        const overComposer = new Event('dragover', { bubbles: true, cancelable: true })
        Object.defineProperty(overComposer, 'dataTransfer', { value: { types: ['Files'], files: [], dropEffect: 'none' } })
        composerCard.dispatchEvent(overComposer)
      })
      expect(h.container.querySelector('[data-hbs-conversation-drop-scrim="1"]')).not.toBeNull()
      expect(composerCard.querySelector('[data-hbs-composer-dropzone-direct="1"]')).not.toBeNull()

      const droppedFile = new File(['# Spec'], 'spec.md', { type: 'text/markdown' })
      await act(async () => {
        const dropOnTextarea = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(dropOnTextarea, 'shiftKey', { value: false })
        Object.defineProperty(dropOnTextarea, 'dataTransfer', { value: { types: ['Files'], files: [droppedFile], getData: () => '' } })
        textarea.dispatchEvent(dropOnTextarea)
      })

      expect(composerCard.querySelector('[data-hbs-composer-dropzone]')).toBeNull()
      expect(h.container.querySelector('[data-hbs-conversation-drop-scrim]')).toBeNull()
      expect(composerCard.getAttribute('data-drag-active')).toBeNull()
      await vi.waitFor(() => {
        expect(captureSelectedChatFile).toHaveBeenCalledWith(droppedFile)
        expect(h.container.textContent).toContain('spec.md')
      })

      await act(async () => {
        const overAgain = new Event('dragover', { bubbles: true, cancelable: true })
        Object.defineProperty(overAgain, 'dataTransfer', { value: { types: ['Files'], files: [], dropEffect: 'none' } })
        composerCard.dispatchEvent(overAgain)
      })
      expect(composerCard.querySelector('[data-hbs-composer-dropzone]')).not.toBeNull()
      expect(h.container.querySelector('[data-hbs-conversation-drop-scrim="1"]')).not.toBeNull()

      await act(async () => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 0 })) })
      expect(composerCard.querySelector('[data-hbs-composer-dropzone]')).toBeNull()
      expect(h.container.querySelector('[data-hbs-conversation-drop-scrim]')).toBeNull()
    })

    it('clusters 15 screenshots into an indexed image tray, supports keyboard and context-menu reordering, and sends in exact reordered sequence', async () => {
      clearComposerClipboardBundlesForTest()
      const copyChatAttachmentsToClipboard = vi.fn().mockResolvedValue({ ok: true })
      const exportChatAttachments = vi.fn().mockResolvedValue({ savedCount: 15, targetPath: 'F:/exports' })
      Object.assign(window.workbench, { copyChatAttachmentsToClipboard, exportChatAttachments })

      await h.render()
      await act(async () => {
        for (let index = 1; index <= 14; index += 1) {
          insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: `shot-${index}.png`, content: 'AA==', mimeType: 'image/png' } })
        }
        insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: 'hbs-missed.png', content: 'AA==', mimeType: 'image/png' } })
      })

      const tray = h.container.querySelector<HTMLElement>('[role="group"][aria-label="15 张图片"]')
      expect(tray).not.toBeNull()
      expect(tray?.querySelectorAll('.hbs-cluster-img-card')).toHaveLength(15)
      expect(h.container.querySelector('[aria-label="第 15 张 · hbs-missed.png"]')).not.toBeNull()

      const missedBtn = h.container.querySelector<HTMLButtonElement>('[aria-label="第 15 张 · hbs-missed.png"]')!
      await act(async () => { missedBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 200 })) })
      const ctxMenu = document.querySelector<HTMLElement>('[data-screen-label="输入器附件右键菜单"]')!
      const moveFirst = [...ctxMenu.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('移到最前'))!
      await act(async () => { moveFirst.click() })
      expect(useWorkbenchStore.getState().pendingAttachments[0]?.name).toBe('hbs-missed.png')

      const nowFirstBtn = h.container.querySelector<HTMLButtonElement>('[aria-label="第 1 张 · hbs-missed.png"]')!
      await act(async () => { nowFirstBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true })) })
      expect(useWorkbenchStore.getState().pendingAttachments.slice(0, 3).map((item) => item.name)).toEqual(['shot-1.png', 'hbs-missed.png', 'shot-2.png'])

      const copyAllBtn = h.container.querySelector<HTMLButtonElement>('[aria-label="复制全部图片"]')!
      await act(async () => { copyAllBtn.click() })
      expect(copyChatAttachmentsToClipboard).toHaveBeenCalledTimes(1)
      const copiedHtml = copyChatAttachmentsToClipboard.mock.calls[0]?.[0]?.html as string
      expect(copiedHtml).toContain('data-hbs-clipboard-bundle=')

      await act(async () => { tray!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 200 })) })
      const saveAllBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="输入器附件右键菜单"] button')].find((b) => b.textContent?.includes('全部另存为'))!
      await act(async () => { saveAllBtn.click() })
      expect(exportChatAttachments).toHaveBeenCalledTimes(1)
      expect(exportChatAttachments.mock.calls[0]?.[0]).toHaveLength(15)

      await h.click('发送')
      const sentNames = (h.mocks.sendRich.mock.calls[0]?.[2]?.userTurn?.attachments as Array<{ name: string }>).map((a) => a.name)
      expect(sentNames.slice(0, 3)).toEqual(['shot-1.png', 'hbs-missed.png', 'shot-2.png'])
      expect(sentNames).toHaveLength(15)

      const textarea = h.input()
      await act(async () => {
        const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(pasteEvent, 'clipboardData', { value: { files: [], getData: (type: string) => (type === 'text/html' ? copiedHtml : '') } })
        textarea.dispatchEvent(pasteEvent)
      })
      expect(useWorkbenchStore.getState().pendingAttachments.slice(0, 3).map((item) => item.name)).toEqual(['shot-1.png', 'hbs-missed.png', 'shot-2.png'])
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(15)
    })

    it('collapses long multi-line pastes into a pasted-text card with Show in text box, while skipping expanded or fenced code pastes', async () => {
      await h.render()
      const textarea = h.input()
      const longSnippet = Array.from({ length: 16 }, (_, idx) => (idx === 0 ? 'Ran git status check on repo' : `line ${idx + 1}: output ok`)).join('\n')

      await act(async () => {
        const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(pasteEvent, 'clipboardData', { value: { files: [], getData: (type: string) => (type === 'text' ? longSnippet : '') } })
        textarea.dispatchEvent(pasteEvent)
        expect(pasteEvent.defaultPrevented).toBe(true)
      })

      expect(textarea.value).toBe('')
      expect(h.container.textContent).toContain('Ran git status check on repo')
      expect(h.container.textContent).toContain('16 行')
      const showInTextboxBtn = [...h.container.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.includes('在文本框中显示'))!
      expect(showInTextboxBtn).toBeDefined()

      await h.edit('请帮我分析这段日志：\n')
      await act(async () => {
        textarea.focus()
        textarea.setSelectionRange(textarea.value.length, textarea.value.length)
        showInTextboxBtn.click()
      })
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(0)
      expect(textarea.value).toBe(`请帮我分析这段日志：\n${longSnippet}`)

      await h.edit('```ts\n')
      await act(async () => {
        textarea.focus()
        textarea.setSelectionRange(textarea.value.length, textarea.value.length)
        const fencedPaste = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(fencedPaste, 'clipboardData', { value: { files: [], getData: (type: string) => (type === 'text' ? longSnippet : '') } })
        textarea.dispatchEvent(fencedPaste)
        expect(fencedPaste.defaultPrevented).toBe(false)
      })
      expect(useWorkbenchStore.getState().pendingAttachments).toHaveLength(0)
    })

    it('supports classic collapsed capsule mode with batch copy and Alt+ArrowUp/Down drawer reordering', async () => {
      const collapsedTheme = { composerAttachmentLayout: 'collapsed', pasteLongTextAsAttachment: true, smartPunctuation: false } as unknown as ThemeContextValue

      await h.renderRaw(
        <ThemeContext.Provider value={collapsedTheme}>
          <NativeSurfaceVisibilityProvider visible>
            <PrototypeComposer onCommand={h.mocks.command} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={noop} />
          </NativeSurfaceVisibilityProvider>
        </ThemeContext.Provider>,
      )
      await act(async () => {
        insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'first.ts', content: 'YWJj', mimeType: 'text/plain' } })
        insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: 'second.ts', content: 'ZGVm', mimeType: 'text/plain' } })
      })

      expect(h.container.querySelector('[data-hbs-attachment-layout="clustered"]')).toBeNull()
      expect(h.container.textContent).toContain('2 个文件')
      expect(h.container.querySelector('[aria-label="复制全部文件"]')).not.toBeNull()

      const chipBtn = h.container.querySelector<HTMLButtonElement>('[title="文件 · 拖入或添加到会话"]')!
      await act(async () => { chipBtn.click() })
      const close = h.container.querySelector<HTMLButtonElement>('[aria-label="关闭清单"]')!
      expect(close.dataset.hbsTooltip).toBe('关闭清单')
      expect(close.hasAttribute('title')).toBe(false)

      const rows = h.container.querySelectorAll<HTMLElement>('[data-cap-row-id] [role="button"]')
      expect(rows).toHaveLength(2)
      await act(async () => { rows[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true })) })
      expect(useWorkbenchStore.getState().pendingAttachments.map((item) => item.name)).toEqual(['second.ts', 'first.ts'])
    })

    it('reorders clustered items via pointer midpoint drag and cancels in-flight drags on Escape', async () => {
      await h.render()
      await act(async () => {
        insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: 'a.png', content: 'AA==', mimeType: 'image/png' } })
        insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: 'b.png', content: 'AA==', mimeType: 'image/png' } })
        insertComposerReference({ kind: 'attachment', attachment: { type: 'image', name: 'c.png', content: 'AA==', mimeType: 'image/png' } })
      })

      const itemNodes = [...h.container.querySelectorAll<HTMLElement>('.hbs-cluster-tray__items > .hbs-cluster-item')]
      expect(itemNodes).toHaveLength(3)
      itemNodes.forEach((node, idx) => {
        vi.spyOn(node, 'getBoundingClientRect').mockImplementation(() => {
          const shift = node.dataset.lifted === '1'
            ? Number.parseFloat((node.style as unknown as { translate?: string }).translate ?? '0') || 0
            : 0
          return new DOMRect(20 + idx * 50 + shift, 100, 44, 44)
        })
      })

      await act(async () => {
        itemNodes[2]!.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, button: 0, clientX: 130, clientY: 120, bubbles: true }))
        itemNodes[2]!.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, clientX: 55, clientY: 120, bubbles: true }))
      })
      expect(h.container.querySelector('.hbs-composer-drop-marker')).not.toBeNull()
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      expect(h.container.querySelector('.hbs-composer-drop-marker')).toBeNull()
      expect(useWorkbenchStore.getState().pendingAttachments.map((item) => item.name)).toEqual(['a.png', 'b.png', 'c.png'])

      await act(async () => {
        itemNodes[2]!.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 8, button: 0, clientX: 130, clientY: 120, bubbles: true }))
        itemNodes[2]!.dispatchEvent(new PointerEvent('pointermove', { pointerId: 8, clientX: 15, clientY: 120, bubbles: true }))
        itemNodes[2]!.dispatchEvent(new PointerEvent('pointerup', { pointerId: 8, clientX: 15, clientY: 120, bubbles: true }))
      })
      expect(useWorkbenchStore.getState().pendingAttachments.map((item) => item.name)).toEqual(['c.png', 'a.png', 'b.png'])
    })
  })
})
