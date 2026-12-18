// SPDX-License-Identifier: MPL-2.0
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatAttachment, ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY } from '@shared/chat/chatUserTurnDraft'
import { readWebCitationsForContent, webCitationContentFingerprint } from '@shared/providers/providerWebCitations'
import { projectWebSources } from '@shared/runtime/readback/webSources'

const mocks = vi.hoisted(() => ({ openWeb: vi.fn(), readFile: vi.fn(), copy: vi.fn(), renderDocx: vi.fn() }))
const locale = vi.hoisted(() => ({ value: 'zh-CN' as 'zh-CN' | 'en-US' }))
vi.mock('@/features/browser/browserWorkbenchBridge', () => ({ openBrowserWorkbench: mocks.openWeb, openPreferredBrowserLink: mocks.openWeb }))
vi.mock('docx-preview', () => ({ renderAsync: mocks.renderDocx, defaultOptions: { h: (text: string) => document.createTextNode(text) } }))
vi.mock('@/i18n/I18nProvider', async () => { const { createTranslator } = await import('@shared/i18n/core'); const zh = (key: string) => key, en = createTranslator('en-US'); return { useI18n: () => ({ locale: locale.value, t: locale.value === 'zh-CN' ? zh : en }) } })

import { receiveComposerInsertions, type ComposerInsertion } from '@/features/chat/composer/composerInsertion'
import { readChatReferenceSource } from '@shared/chat/chatReferenceSource'
import { initialState, useWorkbenchStore } from '@/store'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { WorkbenchFileActionLayer, WorkbenchFileActionsProvider } from '../workbench/WorkbenchFileActions'
import { PrototypeSentAttachments } from './PrototypeSentAttachments'
import { StoredDeliverySide } from './SentMediaDeliveries'
import { TurnMediaGallery } from './TurnMediaGallery'
import { projectPrototypeMessages } from '../chat/prototypeMessageProjection'
import { ArtifactTurnContext, SessionMediaProvider, PrototypeArtifactList, PrototypeArtifacts } from './PrototypeArtifacts'
import { PrototypeSource, PrototypeSourceStack, PrototypeSources } from './PrototypeSources'
import { PrototypeCitation } from './PrototypeCitation'
import { PrototypeCodeBlock } from './PrototypeCodeBlock'
import { GoogleSearchSuggestions } from './GoogleSearchSuggestions'
import { PrototypeMessageJumpContext } from '../chat/PrototypeMessageNavigation'
import { sessionImagePreview } from '../chat/test-support/session-image-preview.fixture'
import { readComposerDropReferences, readComposerHistoryImage } from '@/features/chat/composer/composerDropPayload'

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done }); return { promise, resolve } }
const picture = (name: string): ChatAttachment => ({ type: 'image', name, content: 'AA==', mimeType: 'image/png' })
const message = (attachments: ChatAttachment[] = [], quotes: unknown[] = []): ChatMessage => ({ id: 'user-msg', role: 'user', content: 'Sent', timestamp: 1, attachments, meta: { [CHAT_USER_TURN_QUOTES_METADATA_KEY]: { schemaVersion: 1, quotes } } })

describe('converted sent attachments, deliveries and web sources', () => {
  let container: HTMLDivElement, root: Root
  beforeEach(() => {
    locale.value = 'zh-CN'
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    Object.values(mocks).forEach((mock) => mock.mockReset())
    mocks.openWeb.mockResolvedValue({})
    mocks.copy.mockResolvedValue(undefined)
    mocks.readFile.mockResolvedValue({ previewUrl: 'hbs-media://preview/12345678-1234-4123-8123-123456789abc', mimeType: 'image/png' })
    vi.stubGlobal('workbench', { readWorkspaceFile: mocks.readFile })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: mocks.copy } })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', currentWorkspace: { id: 'other', name: 'Other', path: 'F:/other', kind: 'main', branch: 'main' }, workspaces: [{ id: 'original', name: 'Original', path: 'F:/original', kind: 'main', branch: 'main' }] })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
  async function render(node: ReactNode) { await act(async () => root.render(<PrototypeUiProvider><WorkbenchFileActionsProvider>{node}</WorkbenchFileActionsProvider></PrototypeUiProvider>)) }
  async function click(element: Element | null) { expect(element).not.toBeNull(); await act(async () => (element as HTMLElement).click()); await act(async () => vi.dynamicImportSettled()) }
  const button = (text: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.textContent === text) ?? null

  it('keeps a source label without a navigation target as text', async () => {
    await render(<PrototypeSentAttachments sessionId="side" message={message([], [{ text: 'Quoted text', scope: 'selection', sourceRole: 'assistant', sourceLabel: 'Original source' }])} />)
    expect(container.textContent).toContain('来自 Original source')
    expect(button('来自 Original source', container)).toBeNull()
    expect(useWorkbenchStore.getState().toasts).toEqual([])
  })

  it('preserves the conversation owner jump for recorded message sources', async () => {
    const jump = vi.fn()
    await render(<PrototypeMessageJumpContext.Provider value={jump}><PrototypeSentAttachments sessionId="side" message={message([], [{ text: 'Quoted text', scope: 'selection', sourceRole: 'assistant', sourceLabel: 'Original source', sourceMessageId: 'older-message' }])} /></PrototypeMessageJumpContext.Provider>)
    await click(button('来自 Original source', container))
    expect(jump).toHaveBeenCalledWith('older-message')
    expect(useWorkbenchStore.getState().toasts).toEqual([])
  })

  it('translates open attachment readback controls while retaining source names, quotes, notes and original bytes', async () => {
    const original = '  纯文本\r\n来源：用户原文\r\n'
    const originalBytes = btoa(unescape(encodeURIComponent(original)))
    const sent = message([{ type: 'file', name: '纯文本.txt', content: originalBytes, mimeType: 'text/plain', annotationIds: ['annotation'] }], [{ text: '思考摘要', scope: 'selection', sourceRole: 'user', sourceLabel: '来源', annotation: { id: 'annotation', note: '已复制' } }])
    const draw = () => render(<PrototypeSentAttachments sessionId="side" message={sent} />)
    await draw()
    await click(button('1 条批注 · 来源', container))
    const dialog = document.querySelector('[data-screen-label="编辑浮层"]')!
    locale.value = 'en-US'
    await draw()
    expect(document.querySelector('[aria-label="1 annotation · 来源"]')).toBe(dialog)
    expect(dialog.textContent).toContain('Original as sent')
    expect(dialog.textContent).toContain('思考摘要')
    expect(dialog.textContent).toContain('已复制')
    expect(dialog.textContent).toContain('纯文本.txt')
    await click(dialog.querySelector('[aria-label="Copy code"]'))
    expect(mocks.copy).toHaveBeenCalledWith(original)
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(sent.attachments?.[0].content).toBe(originalBytes)
  })

  it('translates source, citation and artifact labels without renaming user content or collapsing expanded code', async () => {
    const sources = projectWebSources(Array.from({ length: 7 }, (_, index) => ({ url: `https://source-${index}.example.com/page`, title: index === 0 ? '来源' : `文档 ${index}`, snippet: '已复制' })))
    const artifacts: ChatDeliveredArtifact[] = [{ id: 'image', kind: 'image', name: '图片', path: 'F:/original/image.png', workspacePath: 'F:/original' }, { id: 'document', kind: 'md', name: '纯文本', path: 'F:/original/document.md', workspacePath: 'F:/original', lineCount: 2, previewText: '来源' }]
    const code = Array.from({ length: 40 }, (_, index) => `原始第 ${index + 1} 行`).join('\n')
    const draw = () => render(<><PrototypeSources sources={sources} /><PrototypeCitation source={sources[0]} number={1} /><PrototypeArtifacts artifacts={artifacts} sessionId="side" /><PrototypeCodeBlock text={code} /></>)
    await draw()
    await click([...container.querySelectorAll('[role="button"]')].find((element) => element.textContent === '展开全部 40 行') ?? null)
    expect(container.textContent).toContain('原始第 40 行')
    locale.value = 'en-US'
    await draw()
    expect(container.querySelector('[aria-label="View all 7 sources"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Source 1: 来源"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="纯文本 · 2 lines"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="图片"]')).not.toBeNull()
    expect(container.textContent).toContain('Plain text')
    expect(container.textContent).toContain('原始第 40 行')
    expect([...container.querySelectorAll('[role="button"]')].some((element) => element.textContent === 'Collapse')).toBe(true)
    expect(mocks.readFile).toHaveBeenCalledOnce()
    await click(container.querySelector('[aria-label="View all 7 sources"]'))
    const sourceDialog = document.querySelector('[aria-label="All sources"]')!
    expect(sourceDialog.textContent).toContain('来源')
    expect(sourceDialog.textContent).toContain('已复制')
  })

  it('opens every image beyond the four-tile preview and never renders untrusted image URLs', async () => {
    await render(<PrototypeSentAttachments sessionId="side" message={message([...Array.from({ length: 6 }, (_, index) => picture(`image-${index}.png`)), { type: 'image', name: 'unsafe.svg', preview: 'https://private.local/secret.svg', content: 'AA==', mimeType: 'image/svg+xml' }])} />)
    expect(container.querySelectorAll('img')).toHaveLength(4)
    expect(container.querySelector('[src^="http"]')).toBeNull()
    await click(container.querySelector('[aria-label="预览图片 image-3.png"]'))
    const list = document.querySelector('[data-screen-label="已发附件全列表"]')!
    expect(list.querySelectorAll('button')).toHaveLength(6)
    await click(button('image-5.png', list))
    const preview = document.querySelector('[data-screen-label="已发图片预览"]')!
    expect(preview.textContent).toContain('image-5.png')
    expect(preview.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA==')
    expect(document.querySelector('[data-screen-label="已发附件全列表"]')).toBeNull()
    await click(button('unsafe.svg', container))
    expect(document.body.textContent).toContain('此类型没有文本预览。')
  })

  it('renders the history thumbnail, opens the original and reads verified bytes only on explicit transfer', async () => {
    const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    const image = sessionImagePreview(1, 'history.png', 3, 0, digest)
    const loadMessagePage = vi.fn()
    vi.stubGlobal('workbench', { readHistoryImagePreviews: vi.fn().mockResolvedValue([image]), loadMessagePage })
    const fetch = vi.fn(async () => new Response('abc'))
    vi.stubGlobal('fetch', fetch)
    await render(<PrototypeSentAttachments sessionId="main" message={message([{ type: 'image', name: image.name, mimeType: image.mimeType, imageReadbackDigest: digest }])} />)
    const thumbnail = container.querySelector<HTMLImageElement>('img')!
    expect(thumbnail.src).toBe(image.thumbnailSrc)
    expect(thumbnail.crossOrigin).toBe('anonymous')
    expect(thumbnail.getAttribute('decoding')).toBe('async')

    const fields = new Map<string, string>()
    const transfer = { setData: (name: string, value: string) => fields.set(name, value), getData: (name: string) => fields.get(name) ?? '' } as unknown as DataTransfer
    const drag = Object.assign(new Event('dragstart', { bubbles: true }), { dataTransfer: transfer })
    thumbnail.closest('button')!.dispatchEvent(drag)
    const [reference] = readComposerDropReferences(transfer)
    if (reference?.kind !== 'history-image') throw new Error('Missing original image reference')
    await click(thumbnail.closest('button'))
    expect(document.querySelector<HTMLImageElement>('.hbs-media-lightbox__image')?.src).toBe(image.src)
    expect(loadMessagePage).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect((await readComposerHistoryImage(reference)).content).toBe('YWJj')
    expect(fetch).toHaveBeenCalledWith(image.src, expect.anything())
    fetch.mockImplementationOnce(async () => new Response('changed'))
    await expect(readComposerHistoryImage(reference)).rejects.toThrow('图片已更改')
  })

  it('opens an uploaded Word original through its session/message/index identity instead of the text fallback', async () => {
    const original = Uint8Array.from([0x50, 0x4b, 3, 4, 0, 0x80, 0xff])
    const content = btoa(String.fromCharCode(...original))
    const read = vi.fn().mockResolvedValueOnce({ kind: 'docx', revision: 'original', content })
      .mockResolvedValue({ kind: 'document', revision: 'original', text: '发送时标题', nodes: [{ type: 'element', tag: 'h1', children: [{ type: 'text', text: '发送时标题' }] }], warnings: [] })
    const readWorkspace = vi.fn()
    const cancel = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('workbench', { readChatAttachmentOfficePreview: read, readWorkspaceOfficePreview: readWorkspace, cancelWorkspaceOfficePreview: cancel, readWorkspaceFile: mocks.readFile })
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    // jsdom does not load srcdoc. Populate the real frame document before its load effect.
    const frameDocument = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument')!.get!
    vi.spyOn(HTMLIFrameElement.prototype, 'contentDocument', 'get').mockImplementation(function (this: HTMLIFrameElement) {
      const value = frameDocument.call(this) as Document | null
      if (value && this.srcdoc && !value.getElementById('pages')) value.documentElement.innerHTML = new DOMParser().parseFromString(this.srcdoc, 'text/html').documentElement.innerHTML
      return value
    })
    mocks.renderDocx.mockImplementation(async (_bytes: Uint8Array, target: HTMLElement) => { target.textContent = '发送时版式' })
    const sent = message([picture('picture.png'), { type: 'file', name: 'word-v1.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', content }])
    await render(<MemoryRouter><PrototypeSentAttachments sessionId="original-session" message={sent} /></MemoryRouter>)
    await click(button('word-v1.docx', container))
    await vi.waitFor(async () => {
      await act(async () => vi.dynamicImportSettled())
      expect(document.querySelector('[data-screen-label="已发文件预览"] iframe')).not.toBeNull()
    })
    const dialog = document.querySelector('[data-screen-label="已发文件预览"]')!
    // Unified header hosts the view switcher via toolbarHost without rendering a second `.document-preview-header`
    expect(dialog.querySelector('.document-preview-header')).toBeNull()
    expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="查看方式"]')?.value).toBe('layout')
    const frame = dialog.querySelector<HTMLIFrameElement>('iframe')!
    await act(async () => frame.dispatchEvent(new Event('load')))
    await act(async () => vi.dynamicImportSettled())
    const source = { sessionId: 'original-session', messageId: 'user-msg', attachmentIndex: 1 }
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenNthCalledWith(1, source, { requestId: expect.any(String), mode: 'docx' })
    expect(mocks.renderDocx).toHaveBeenCalledTimes(1)
    expect(mocks.renderDocx.mock.calls[0][0]).toEqual(original)
    expect(frame.contentDocument!.getElementById('pages')?.firstElementChild).toBe(mocks.renderDocx.mock.calls[0][1])
    expect(frame.contentDocument!.getElementById('pages')?.textContent).toBe('发送时版式')
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin')
    expect(frame.srcdoc).toContain("default-src 'none'")
    await act(async () => { const select = dialog.querySelector<HTMLSelectElement>('select[aria-label="查看方式"]')!; select.value = 'content'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenNthCalledWith(2, source, expect.objectContaining({ requestId: expect.any(String), rowLimit: 100 }))
    expect(cancel).toHaveBeenCalledWith(read.mock.calls[0][1].requestId)
    expect(document.querySelector('h1')?.textContent).toBe('发送时标题')
    expect(document.body.textContent).not.toContain('此类型没有文本预览')
    expect(readWorkspace).not.toHaveBeenCalled()
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(sent.attachments?.[1].content).toBe(content)
  })

  it('keeps exact quoted text, expands by keyboard and jumps to the recorded source without changing the main conversation', async () => {
    const original = '  first\r\n\tsecond\r\n  third'
    await render(<PrototypeSentAttachments sessionId="side" message={message([], [{ text: original, scope: 'selection', sourceRole: 'user', source: { workspacePath: 'F:/original', relativePath: 'src/a.ts', startLine: 10, endLine: 12 } }])} />)
    const quote = container.querySelector<HTMLElement>('[data-hbs-cap="quote:0"]')!
    expect(quote.firstElementChild?.textContent).toBe(original)
    expect(quote.getAttribute('aria-expanded')).toBe('false')
    await act(async () => quote.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })))
    expect(quote.getAttribute('aria-expanded')).toBe('true')
    await click(button('来自 src/a.ts', quote))
    expect(useWorkbenchStore.getState().filesWorksurface).toMatchObject({ workspacePath: 'F:/original', selectedPath: 'src/a.ts', startLine: 10, endLine: 12 })
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main')
    expect(quote.getAttribute('aria-expanded')).toBe('true')
  })

  it('shows grouped annotations with their frozen notes and associated images, then returns to the captured annotation', async () => {
    const source = { workspacePath: 'F:/original', relativePath: 'document.md', startLine: 7, endLine: 9 }
    const original = '  old original\r\n\tsecond line'
    await render(<PrototypeSentAttachments sessionId="side" message={message([{ ...picture('note.png'), annotationIds: ['annotation-a'] }], [
      { text: original, scope: 'selection', sourceRole: 'user', source, annotation: { id: 'annotation-a', note: '  review\r\nthis  ' } },
      { text: 'another quote', scope: 'selection', sourceRole: 'user', source, annotation: { id: 'annotation-b', note: 'Second note' } },
    ])} />)
    expect(container.querySelector('img')).toBeNull()
    await click(button('2 条批注 · document.md', container))
    const readback = document.querySelector('[data-screen-label="编辑浮层"]')!
    expect(readback.textContent).toContain(original)
    expect(readback.textContent).toContain('  review\r\nthis  ')
    expect(readback.textContent).toContain('another quote')
    expect(readback.querySelector('img')?.getAttribute('alt')).toBe('note.png')
    await click(readback.querySelector('[aria-label="预览图片 note.png"]'))
    expect((document.querySelector('[data-screen-label="已发图片预览"]') as HTMLElement).style.zIndex).toBe('130')
    await click(button('来自 document.md', readback))
    expect(useWorkbenchStore.getState().filesWorksurface).toMatchObject({ annotationId: 'annotation-a', workspacePath: 'F:/original', selectedPath: 'document.md' })
    expect(document.querySelector('[data-screen-label="编辑浮层"]')).toBeNull()
  })

  it('renders image pin comments as quote rows under the burned image instead of an annotation chip', async () => {
    // §W3 钉评论自己带的附件：不成芯片、不进缩略图条，挂在那一行下面（只一层），点开走发送时原文
    await render(<PrototypeSentAttachments sessionId="side" message={message([picture('shot.png'), { type: 'file', name: 'ref.txt', content: btoa('hello'), mimeType: 'text/plain', annotationIds: ['ia-attachment-1:1'] }], [
      { text: '#1 · 左上 · 8%, 13%', scope: 'selection', sourceRole: 'user', sourceLabel: 'shot.png', annotation: { id: 'ia-attachment-1:1', note: '标题栏这里' } },
      { text: '#2 · 右下 · 81%, 88%', scope: 'selection', sourceRole: 'user', sourceLabel: 'shot.png', annotation: { id: 'ia-attachment-1:2', note: '按钮太小' } },
      { text: '普通批注', scope: 'selection', sourceRole: 'user', sourceLabel: '来源', annotation: { id: 'note-1', note: '照旧成芯片' } },
    ])} />)
    expect(container.querySelector('img')?.getAttribute('alt')).toBe('shot.png')
    expect(button('2 条批注 · shot.png', container)).toBeNull()
    expect(button('1 条批注 · 来源', container)).not.toBeNull()
    expect(button('ref.txt', container)).toBeNull()
    const rows = [...container.querySelectorAll('[data-hbs-cap^="quote:"]')].map((row) => row.textContent)
    expect(rows).toEqual(['#1 · 左上 · 标题栏这里', '#2 · 右下 · 按钮太小'])
    const chips = [...container.querySelectorAll('[aria-label^="附件 "]')].map((chip) => chip.getAttribute('aria-label'))
    expect(chips).toEqual(['附件 1 · ref.txt'])
    await click(container.querySelector('[aria-label="附件 1 · ref.txt"]'))
    const dialog = document.querySelector('[data-screen-label="已发文件预览"]')!
    expect(dialog.getAttribute('aria-label')).toBe('ref.txt')
    expect(dialog.textContent).toContain('hello')
  })

  it('displays all lines of a frozen attachment and copies the exact raw bytes', async () => {
    const text = Array.from({ length: 45 }, (_, index) => `  line ${index}\t`).join('\r\n') + '\r\n'
    await render(<PrototypeSentAttachments sessionId="side" message={message([{ type: 'file', name: 'frozen.txt', content: btoa(text), mimeType: 'text/plain' }])} />)
    await click(button('frozen.txt', container))
    const dialog = document.querySelector('[data-screen-label="已发文件预览"]')!
    expect(dialog.textContent).toContain('line 44')
    await click(dialog.querySelector('[aria-label="复制代码"]'))
    expect(mocks.copy).toHaveBeenCalledWith(text)
    expect(mocks.readFile).not.toHaveBeenCalled()
  })

  it('opens all delivered files in the captured workspace and reads real images with a session-bound Host request', async () => {
    const artifacts: ChatDeliveredArtifact[] = Array.from({ length: 7 }, (_, index) => ({ id: `artifact-${index}`, kind: index === 0 ? 'image' : 'md', path: `F:/original/out-${index}.${index === 0 ? 'png' : 'md'}`, workspacePath: 'F:/original', name: `Result ${index}`, previewText: 'actual preview', byteLength: 1450, lineCount: index === 0 ? undefined : 5 }))
    await render(<PrototypeArtifacts artifacts={artifacts} workspaceRoot="F:/other" sessionId="side" />)
    expect(mocks.readFile).toHaveBeenCalledWith('F:/original', 'out-0.png', expect.objectContaining({ sessionId: 'side', workspaceRoot: 'F:/original', source: 'chat' }))
    expect(container.querySelector('img')?.getAttribute('src')).toBe('hbs-media://preview/12345678-1234-4123-8123-123456789abc')
    // 文档竖卡不再铺开正文微缩预览，而是显示文件类型徽标 + 标题 + 元数据
    expect(container.textContent).not.toContain('actual preview')
    expect(container.textContent).toContain('MD')
    const more = container.querySelector<HTMLButtonElement>('[aria-label="查看全部 7 个产出物"]')!
    expect(more.textContent).toBe('查看全部 7 项')
    expect(more.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    await click(more)
    const list = document.querySelector('[data-screen-label="产出物全列表"]')!
    expect(list.querySelectorAll('[role="link"]')).toHaveLength(7)
    await click(list.querySelector('[aria-label="Result 6"]'))
    expect(useWorkbenchStore.getState().filesWorksurface).toMatchObject({ workspacePath: 'F:/original', selectedPath: 'out-6.md' })
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main')
    expect(document.querySelector('[data-screen-label="产出物全列表"]')).toBeNull()
  })

  it('uses the file’s registered workspace and asks before opening a newer version', async () => {
    locale.value = 'en-US'
    const metadata = vi.fn().mockResolvedValue({ revision: 'replacement' })
    vi.stubGlobal('workbench', { getChatFileMetadata: metadata })
    const artifact: ChatDeliveredArtifact = {
      id: 'receipt', kind: 'md', path: 'F:/original/summary.md', workspacePath: 'F:/other', name: 'Summary', revision: 'delivery',
    }
    await render(<PrototypeArtifactList artifacts={[artifact]} sessionId="side" />)
    await click(container.querySelector('[aria-label="Summary"]'))
    expect(metadata).toHaveBeenCalledWith({ workspacePath: 'F:/original', relativePath: 'summary.md' },
      expect.objectContaining({ workspaceRoot: 'F:/original', sessionId: 'side' }))
    expect(useWorkbenchStore.getState().filesWorksurface.selectedPath).not.toBe('summary.md')
    await click(button('Open current version'))
    expect(useWorkbenchStore.getState().filesWorksurface).toMatchObject({ workspacePath: 'F:/original', selectedPath: 'summary.md' })
  })

  it('uses the native exact-file selection for a delivery outside registered workspaces', async () => {
    const openSelectedDeliveredFile = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('workbench', { openSelectedDeliveredFile })
    await render(<PrototypeArtifactList sessionId="side" artifacts={[
      { id: 'external', kind: 'md', path: 'F:/outside/report.md', workspacePath: 'F:/original', name: 'External report' },
    ]} />)
    await click(container.querySelector('[aria-label="External report"]'))
    expect(openSelectedDeliveredFile).toHaveBeenCalledExactlyOnceWith('F:/outside/report.md')
  })

  it('keeps delivery menus above the history modal and reveals the file surface on open', async () => {
    const onOpenFile = vi.fn()
    await render(<WorkbenchFileActionLayer.Provider value={{ menuZIndex: 136, onOpenFile }}>
      <PrototypeArtifactList sessionId="side" artifacts={[
        { id: 'archived', kind: 'md', path: 'F:/original/archived.md', workspacePath: 'F:/original', name: 'Archived report' },
      ]} />
    </WorkbenchFileActionLayer.Provider>)
    const link = container.querySelector('[aria-label="Archived report"]')
    await act(async () => { link?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
    expect(document.querySelector<HTMLElement>('[role="menu"]')?.style.zIndex).toBe('136')
    await click(link)
    expect(onOpenFile).toHaveBeenCalledOnce()
    expect(useWorkbenchStore.getState().filesWorksurface.selectedPath).toBe('archived.md')
  })

  it('adapts single-row artifact card count to container width without wrapping and translates View-all copy', async () => {
    let resizeCallback: ((entries: Array<{ contentRect: { width: number } }>) => void) | null = null
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) { resizeCallback = cb }
      observe() {}
      disconnect() { resizeCallback = null }
    })
    const artifacts: ChatDeliveredArtifact[] = Array.from({ length: 7 }, (_, index) => ({
      id: `doc-${index}`,
      kind: index === 1 ? 'web' : 'md',
      path: index === 1 ? 'https://demo.example.com/spec' : `F:/original/provider-hosted-tools-design-${index}.md`,
      workspacePath: index === 1 ? undefined : 'F:/original',
      name: index === 1 ? 'Spec Preview' : `provider-hosted-tools-design-${index}.md`,
      byteLength: 13004,
    }))
    const draw = () => render(<PrototypeArtifacts artifacts={artifacts} workspaceRoot="F:/original" sessionId="side" />)
    await draw()

    // 默认 712px 净宽容纳 5 格：4 张卡片 + 1 个「查看全部 7 项」
    expect(container.querySelectorAll('[role="button"][data-hbs-file]')).toHaveLength(4)
    expect(container.querySelector('button.hbs-artifacts-2')?.textContent).toBe('查看全部 7 项')
    expect(container.textContent).toContain('WEB')

    // 窄屏笔记本列宽 580px：自动收为 4 格（3 张卡片 +「查看全部 7 项」），绝不折第二行
    await act(async () => { resizeCallback?.([{ contentRect: { width: 580 } }]) })
    expect(container.querySelectorAll('[role="button"][data-hbs-file]')).toHaveLength(3)
    expect(container.querySelector('button.hbs-artifacts-2')?.textContent).toBe('查看全部 7 项')

    // 侧边窄栏 320px：自动收为 2 格（1 张卡片 +「查看全部 7 项」）
    await act(async () => { resizeCallback?.([{ contentRect: { width: 320 } }]) })
    expect(container.querySelectorAll('[role="button"][data-hbs-file]')).toHaveLength(1)
    expect(container.querySelector('button.hbs-artifacts-2')?.textContent).toBe('查看全部 7 项')

    // 切到英文：按钮文案与无障碍标签同步翻译
    locale.value = 'en-US'
    await draw()
    expect(container.querySelector('button.hbs-artifacts-2')?.textContent).toBe('View all 7 items')
    expect(container.querySelector('[aria-label="View all 7 artifacts"]')).not.toBeNull()

    // 超宽容器 1050px：7 张卡片可单行全摆下，自动隐藏「查看全部」按钮
    await act(async () => { resizeCallback?.([{ contentRect: { width: 1050 } }]) })
    expect(container.querySelectorAll('[role="button"][data-hbs-file]')).toHaveLength(7)
    expect(container.querySelector('button.hbs-artifacts-2')).toBeNull()
  })

  it('does not reuse a previous artifact preview after the artifact revision changes', async () => {
    const first = deferred<{ previewUrl: string }>()
    mocks.readFile.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ previewUrl: 'data:image/png;base64,AQ==' })
    const artifact: ChatDeliveredArtifact = { id: 'image', kind: 'image', path: 'F:/original/out.png', name: 'Image', workspacePath: 'F:/original', revision: 'v1' }
    await render(<PrototypeArtifacts artifacts={[artifact]} sessionId="side" />)
    await render(<PrototypeArtifacts artifacts={[{ ...artifact, revision: 'v2' }]} sessionId="side" />)
    await act(async () => first.resolve({ previewUrl: 'data:image/png;base64,AA==' }))
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AQ==')
  })

  it('renders lightweight turn-summary artifact rows without reading image previews and wires file context menus to the owning session', async () => {
    const { receiveComposerInsertions } = await import('@/features/chat/composer/composerInsertion')
    const capture = vi.fn().mockResolvedValue({ type: 'file', name: 'summary.md', content: 'AA==', mimeType: 'text/markdown' })
    vi.stubGlobal('workbench', { readWorkspaceFile: mocks.readFile, captureChatFileAttachment: capture })
    const sideInsertions: unknown[] = []
    const release = receiveComposerInsertions((insertion) => sideInsertions.push(insertion), { scope: 'side', sessionId: 'side' })
    const artifacts: ChatDeliveredArtifact[] = [
      { id: 'img', kind: 'image', path: 'F:/original/chart.png', workspacePath: 'F:/original', name: 'chart.png', byteLength: 2048 },
      { id: 'doc', kind: 'md', path: 'F:/original/summary.md', workspacePath: 'F:/original', name: 'summary.md', lineCount: 2 },
      { id: 'web', kind: 'web', path: 'https://demo.example.com/view', name: 'Demo Page' },
    ]
    locale.value = 'en-US'
    await render(<PrototypeArtifactList artifacts={artifacts} workspaceRoot="F:/other" sessionId="side" />)
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(container.querySelectorAll('.hbs-artifacts-3')).toHaveLength(3)
    expect(container.textContent).toContain('2.0 KB')
    expect(container.textContent).toContain('2 lines')
    expect(container.textContent).toContain('demo.example.com')

    locale.value = 'zh-CN'
    await render(<PrototypeArtifactList artifacts={artifacts} workspaceRoot="F:/other" sessionId="side" />)
    const link = container.querySelector('[aria-label="summary.md"]')!
    await act(async () => { link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60 })) })
    const menu = document.body.querySelector('[data-screen-label="文件右键菜单"]')!
    await click(button('加入会话上下文', menu))
    expect(capture).toHaveBeenCalledWith({ workspacePath: 'F:/original', relativePath: 'summary.md' }, undefined, true)
    expect(sideInsertions).toEqual([{ kind: 'attachment', attachment: { type: 'file', name: 'summary.md', content: 'AA==', mimeType: 'text/markdown' } }])
    release()
  })

  it('retains every source, uses supplied favicon fallback, and opens a selected source in the owning session', async () => {
    const sources = projectWebSources(Array.from({ length: 8 }, (_, index) => ({ url: `https://docs-${index}.example.com/page`, title: `Source ${index}`, favicon: index === 0 ? 'data:image/png;base64,AA==' : 'https://remote.example/favicon.png' })))
    await render(<PrototypeSources sources={sources} sessionId="side" />)
    expect(container.querySelectorAll('img')).toHaveLength(1)
    await act(async () => container.querySelector('img')!.dispatchEvent(new Event('error')))
    expect(container.querySelectorAll('img')).toHaveLength(0)
    expect(container.textContent).toContain('D')
    await click(container.querySelector('[aria-label="查看全部 8 个来源"]'))
    const dialog = document.querySelector('[aria-label="全部来源"]')!
    expect(dialog.textContent).toContain('Source 7')
    await click(dialog.querySelector('[aria-label="Source 7 · docs-7.example.com"]'))
    expect(mocks.openWeb).toHaveBeenCalledWith({ url: 'https://docs-7.example.com/page', sessionId: 'side' })
    expect(document.querySelector('[aria-label="全部来源"]')).toBeNull()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main')
  })

  it('短行尾部的堆叠：Host 取回的图标画成图，取不到的才退回首字母', async () => {
    const sources = projectWebSources([
      { url: 'https://a.example.com/x', title: 'A', favicon: 'data:image/png;base64,AA==' },
      { url: 'https://b.example.com/x', title: 'B', favicon: 'data:image/x-icon;base64,AA==' },
      { url: 'https://c.example.com/x', title: 'C' },
      { url: 'https://d.example.com/x', title: 'D' },
    ])
    await render(<PrototypeSourceStack sources={sources} sessionId="side" />)
    expect(container.querySelectorAll('img')).toHaveLength(2)
    expect(container.textContent).toContain('+1')
    await click(container.querySelector('[aria-label="查看 4 个来源"]'))
    expect(document.querySelector('[aria-label="全部来源"]')!.textContent).toContain('d.example.com')
  })

  it('keeps redacted sources visible without opening them or fetching icons', async () => {
    await render(<PrototypeSource source={{ id: 'redacted', title: 'Saved source', url: 'https://private.local/redacted', domain: 'private.local', favicon: 'https://private.local/favicon.png', openable: false }} sessionId="side" form="row" />)
    await click(container.querySelector('[aria-label="Saved source · private.local"]'))
    expect(mocks.openWeb).not.toHaveBeenCalled()
    expect(container.querySelector('img')).toBeNull()
    expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toContain('已脱敏')
  })

  it('navigates across sent images, adjusts zoom, quotes into the owning composer, and plays sent videos in the lightbox', async () => {
    const { receiveComposerInsertions } = await import('@/features/chat/composer/composerInsertion')
    const insertions: unknown[] = []
    const release = receiveComposerInsertions((insertion) => insertions.push(insertion), { scope: 'side', sessionId: 'side' })
    try {
      await render(
        <PrototypeSentAttachments
          sessionId="side"
          message={message([
            picture('first.png'),
            picture('second.png'),
            { type: 'file', name: 'demo.mp4', content: 'AA==', mimeType: 'video/mp4' },
          ])}
        />,
      )
      await click(container.querySelector('[aria-label="预览图片 first.png"]'))
      const lightbox = () => document.querySelector('[data-screen-label="已发图片预览"]')
      expect(lightbox()?.textContent).toContain('first.png')
      expect(lightbox()?.textContent).toContain('1 / 3')
      expect(lightbox()?.querySelector('[aria-label="切换 100% 与适应窗口"]')?.textContent).toBe('100%')
      await click(lightbox()!.querySelector('[aria-label="放大"]'))
      expect(lightbox()?.querySelector('[aria-label="切换 100% 与适应窗口"]')?.textContent).toBe('125%')
      await click(lightbox()!.querySelector('[aria-label="下一项"]'))
      expect(lightbox()?.textContent).toContain('second.png')
      expect(lightbox()?.textContent).toContain('2 / 3')
      await click(button('添加到输入器', lightbox()!))
      expect(insertions).toEqual([{ kind: 'attachment', attachment: expect.objectContaining({ name: 'second.png', type: 'image' }) }])
      expect(lightbox()).toBeNull()

      await click(container.querySelector('[aria-label="预览视频 demo.mp4"]'))
      const videoBox = document.querySelector('[data-screen-label="已发图片预览"]')
      expect(videoBox).not.toBeNull()
      expect(videoBox?.textContent).toContain('3 / 3')
      expect(videoBox?.querySelector('video')?.getAttribute('src')).toBe('data:video/mp4;base64,AA==')
      await click(videoBox!.querySelector('[aria-label="关闭预览"]'))
      expect(lightbox()).toBeNull()
    } finally {
      release()
    }
  })

  it('switches across multiple sent snapshot files in the unified dialog while routing pure workspace references to the right sidebar', async () => {
    await render(
      <PrototypeSentAttachments
        sessionId="side"
        message={message([
          { type: 'file', name: 'snapshot-a.json', content: btoa('{"a":1}'), mimeType: 'application/json' },
          { type: 'file', name: 'snapshot-b.txt', content: btoa('second file'), mimeType: 'text/plain' },
          { type: 'file', name: 'workspace-ref.ts', source: { workspacePath: 'F:/original', relativePath: 'src/workspace-ref.ts', startLine: 3, endLine: 8 } },
        ])}
      />,
    )
    await click(button('snapshot-a.json', container))
    const fileDialog = () => document.querySelector<HTMLElement>('[data-screen-label="已发文件预览"]')
    expect(fileDialog()?.textContent).toContain('snapshot-a.json')
    expect(fileDialog()?.textContent).toContain('发送时原文')
    expect(fileDialog()?.textContent).toContain('1 / 2')

    await click(fileDialog()!.querySelector('[aria-label="下一个文件"]'))
    expect(fileDialog()?.textContent).toContain('snapshot-b.txt')
    expect(fileDialog()?.textContent).toContain('2 / 2')
    expect(fileDialog()?.textContent).toContain('second file')

    await click(fileDialog()!.querySelector('[aria-label="关闭"]'))
    expect(fileDialog()).toBeNull()

    await click(button('workspace-ref.ts', container))
    expect(fileDialog()).toBeNull()
    expect(useWorkbenchStore.getState().filesWorksurface).toMatchObject({
      workspacePath: 'F:/original',
      selectedPath: 'src/workspace-ref.ts',
      startLine: 3,
      endLine: 8,
    })
  })

  it.each(['main', 'side'] as const)('plays in place and routes versioned time references only to the %s draft', async scope => {
    const received: ComposerInsertion[] = []
    const release = receiveComposerInsertions(value => received.push(value), { scope, sessionId: scope })
    const metadata = vi.fn().mockResolvedValue({ revision: 'rev' })
    vi.stubGlobal('workbench', { getChatFileMetadata: metadata, readWorkspaceFile: mocks.readFile })
    const url = 'hbs-media://preview/12345678-1234-4123-8123-123456789abc'
    mocks.readFile.mockResolvedValue({ previewUrl: url, mimeType: 'video/mp4', byteLength: 2048 })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const target = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)
    try {
      await render(<PrototypeArtifacts artifacts={[{
        id: 'movie', kind: 'video', name: 'show.mp4', path: 'F:/original/show.mp4',
        workspacePath: 'F:/original', revision: 'rev', durationSec: 8,
      }]} sessionId={scope} />)
      const video = container.querySelector('video')!
      expect(video.src).toBe(url)
      expect(play).not.toHaveBeenCalled()
      await click(target('播放视频'))
      expect(play).toHaveBeenCalledOnce()
      expect(document.querySelector('dialog')).toBeNull()
      video.currentTime = 1.25
      await click(target('引用到草稿'))
      expect(pause).toHaveBeenCalled()
      await click(button('选取片段'))
      expect((target('片段起点') as HTMLInputElement).valueAsNumber).toBe(1.25)
      await click(target('取消选段'))
      expect(received).toHaveLength(0)
      await click(target('引用到草稿'))
      await click(button('选取片段'))
      await click(target('将片段加入草稿'))
      expect(received).toHaveLength(1)
      const item = received[0]
      if (item.kind !== 'quote') throw Error('Expected a media location only')
      const source = item.quote.source
      expect(source).toMatchObject({ workspacePath: 'F:/original', relativePath: 'show.mp4',
        media: { artifactId: 'movie', revision: 'rev', kind: 'video', startSec: 1.25, endSec: 3.25 } })
      expect(readChatReferenceSource(structuredClone(source))).toEqual(source)
      expect(JSON.stringify(item)).not.toContain('base64')
      expect(JSON.stringify(item)).not.toContain('hbs-media:')
      metadata.mockResolvedValue({ revision: 'replaced' })
      await click(target('播放视频'))
      expect(play).toHaveBeenCalledOnce()
      expect(target('播放视频')).toBeNull()
      expect(button('打开文件')).not.toBeNull()
    } finally { release() }
  })

  it('renders scene files as collapsible previews and keeps ordinary file actions on failure', async () => {
    const readWorkspaceScene = vi.fn().mockRejectedValue(new Error('scene_version_changed'))
    vi.stubGlobal('workbench', { readWorkspaceScene })
    await render(<PrototypeArtifacts artifacts={[{ id: 'view', name: 'part.glb', kind: 'scene',
      path: 'F:/original/part.glb', workspacePath: 'F:/original', revision: 'rev' }]} sessionId="main" />)
    await act(async () => { await vi.dynamicImportSettled() })
    expect(readWorkspaceScene).toHaveBeenCalledWith('F:/original', 'part.glb', expect.anything(), 'rev')
    expect(container.querySelector('.hbs-scene [role=alert]')?.textContent).toContain('失效')
    await click(container.querySelector('.hbs-scene [aria-label="收起"]'))
    expect(container.querySelector('.hbs-scene-mount')).toBeNull()
    expect(container.querySelector('.hbs-scene [aria-label="文件操作"]')).not.toBeNull()
  })

  it('passes the selected interval and the verified source revision to the non-destructive editor', async () => {
    const url = 'hbs-media://preview/12345678-1234-4123-8123-123456789abc'
    const revision = 'a'.repeat(64)
    const edit = vi.fn().mockResolvedValue({ ok: true, outputRelativePath: 'out.edited.wav' })
    vi.stubGlobal('workbench', { getChatFileMetadata: vi.fn().mockResolvedValue({ revision }),
      editWorkspaceMediaCopy: edit, readWorkspaceFile: vi.fn().mockResolvedValue({ kind: 'audio', previewUrl: url }) })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const dialog = HTMLDialogElement.prototype
    const show = dialog.showModal, close = dialog.close
    dialog.showModal = vi.fn()
    dialog.close = vi.fn()
    try {
      await render(<PrototypeArtifacts artifacts={[{ id: 'track', name: 'out.wav', kind: 'audio', path: 'F:/original/out.wav',
        workspacePath: 'F:/original', revision, durationSec: 5 }]} sessionId="main" />)
      container.querySelector('audio')!.currentTime = 1.25
      await click(container.querySelector('[aria-label="引用到草稿"]'))
      await click(button('选取片段'))
      await click(container.querySelector('[aria-label="编辑副本"]'))
      const exporter = button('导出 WAV', document.querySelector('.hbs-edit-copy fieldset')!)
      expect(exporter?.textContent).toContain('WAV')
      await click(exporter)
      expect(edit).toHaveBeenCalledWith('F:/original', 'out.wav', { revision, startSec: 1.25, endSec: 3.25, action: 'trim' },
        expect.any(String), expect.anything())
      expect(document.querySelector('.hbs-edit-result')?.textContent).toContain('out.edited.wav')
      await click(document.querySelector('.hbs-edit-copy [aria-label="关闭"]'))
    } finally { dialog.showModal = show; dialog.close = close }
  })

  it('browses the current reply across separate deliveries without treating a 3D scene as a video or loading a different turn', async () => {
    const scene: ChatDeliveredArtifact = { id: 'view', name: 'part.glb', kind: 'scene',
      path: 'F:/original/part.glb', workspacePath: 'F:/original', revision: 'rev' }
    const movie: ChatDeliveredArtifact = { id: 'movie', name: 'cut.mp4', kind: 'video',
      path: 'F:/original/cut.mp4', workspacePath: 'F:/original', revision: 'rev' }
    const track: ChatDeliveredArtifact = { id: 'track', name: 'out.wav', kind: 'audio',
      path: 'F:/original/out.wav', workspacePath: 'F:/original', revision: 'rev' }
    const readWorkspaceScene = vi.fn().mockRejectedValue(new Error('scene_version_changed'))
    vi.stubGlobal('workbench', { readWorkspaceScene, readWorkspaceFile: mocks.readFile, getChatFileMetadata: vi.fn().mockResolvedValue({ revision: 'rev' }) })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    await render(<>
      <TurnMediaGallery visible readOnly>
        <ArtifactTurnContext.Provider value={{ visible: true, scope: 'main', readOnly: true, group: [movie, scene, track] }}>
          <PrototypeArtifacts artifacts={[movie]} sessionId="main" />
          <PrototypeArtifacts artifacts={[scene]} sessionId="main" />
          <PrototypeArtifacts artifacts={[track]} sessionId="main" />
        </ArtifactTurnContext.Provider>
      </TurnMediaGallery>
      <TurnMediaGallery visible readOnly={false}>
        <PrototypeArtifacts artifacts={[{ ...track, id: 'else', path: 'F:/original/unrelated.wav', name: 'unrelated.wav' }]} sessionId="main" />
      </TurnMediaGallery>
    </>)
    await click(container.querySelector('[aria-label="cut.mp4"] [aria-label="放大预览"]'))
    const gallery = document.querySelector('.hbs-media-lightbox')!
    expect(gallery.querySelectorAll('[role=tab]')).toHaveLength(3)
    expect(gallery.querySelector('[aria-label="截取当前帧"]')).toBeNull()
    expect(gallery.querySelector('[aria-label="时间区间引用"]')).toBeNull()
    await click(gallery.querySelector('[aria-label="下一项"]'))
    expect(gallery.querySelector('.hbs-scene [role=alert]')?.textContent).toContain('失效')
    expect(gallery.querySelector('video')).toBeNull()
    expect(mocks.readFile.mock.calls.every(args => args[1] !== 'part.glb')).toBe(true)
    await click(gallery.querySelector('[aria-label="下一项"]'))
    expect(gallery.querySelector('audio')).toBeTruthy()
    expect(gallery.textContent).toContain('out.wav')
    await click(gallery.querySelector('[aria-label="关闭预览"]'))
  })

  it('indexes cross-turn media on demand, including offscreen deliveries, and compares two items', async () => {
    const original: ChatDeliveredArtifact = { id:'film1', name:'shot.wav', kind:'audio', path:'F:/original/shot.wav', workspacePath:'F:/original' }
    const older: ChatDeliveredArtifact = { id:'film0', name:'earlier.wav', kind:'audio', path:'F:/original/earlier.wav', workspacePath:'F:/original' }
    const assistant = (artifact: ChatDeliveredArtifact): ChatMessage => ({
      id: artifact.id, role:'assistant', content:'Done', isComplete:true, timestamp:1,
      toolCalls:[{id:'tool-'+artifact.id,name:'deliver_artifact',arguments:{path:artifact.path},status:'completed',
        result:JSON.stringify({ ok:true, toolName:'deliver_artifact',data:{type:'hbs.artifact_delivery',schemaVersion:1,artifact} })}],
    })
    const blocks = projectPrototypeMessages([message([]),assistant(older), { ...message([]),id:'u2' },assistant(original)], () => false).blocks
    vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(() => {})
    await render(<SessionMediaProvider blocks={blocks} sessionId="main" scope="main" readOnly={false}>
      <TurnMediaGallery visible readOnly={false}><PrototypeArtifacts artifacts={[original]} sessionId="main" /></TurnMediaGallery>
    </SessionMediaProvider>)
    await click(container.querySelector('[aria-label="放大预览"]'))
    const gallery = document.querySelector('.hbs-media-lightbox')!
    expect(gallery.querySelectorAll('[role=tab]')).toHaveLength(0)
    expect(mocks.readFile.mock.calls.some(args => args[1] === 'earlier.wav')).toBe(false)
    await click(gallery.querySelector('[aria-label="会话媒体（已加载的交付物）"]'))
    expect(gallery.querySelectorAll('[role=tab]')).toHaveLength(2)
    expect(gallery.getAttribute('aria-label')).toBe('shot.wav')
    await click(gallery.querySelector('[aria-label="设为对照项"]'))
    await click(gallery.querySelector('[aria-label="上一项"]'))
    expect(gallery.getAttribute('aria-label')).toBe('earlier.wav')
    const modal = HTMLDialogElement.prototype
    const show = modal.showModal, close = modal.close
    modal.showModal = function () { this.setAttribute('open', '') }
    modal.close = function () { this.removeAttribute('open') }
    try {
      await click(gallery.querySelector('[aria-label="并排对照"]'))
      const comparison = document.querySelector('.hbs-comparison')!
      const tracks = comparison.querySelectorAll('audio')
      expect(tracks).toHaveLength(2)
      expect(tracks[0].muted).toBe(true)
      expect(tracks[1].muted).toBe(false)
      await click(comparison.querySelector('[aria-label="试听 shot.wav"]'))
      expect(tracks[0].muted).toBe(false)
      expect(tracks[1].muted).toBe(true)
      await click(comparison.querySelector('[aria-label="关闭"]'))
    } finally { modal.showModal = show; modal.close = close }
    await click(gallery.querySelector('[aria-label="切换对照项"]'))
    expect(gallery.getAttribute('aria-label')).toBe('shot.wav')
    await click(gallery.querySelector('[aria-label="回到本轮"]'))
    expect(gallery.querySelectorAll('[role=tab]')).toHaveLength(0)
  })

  it('retains playback controls, replays a selection and sends precise edits from the viewer to the verified copy operation', async () => {
    const revision = 'f'.repeat(64)
    const edit = vi.fn().mockResolvedValue({ ok: true, outputRelativePath: 'out.edited.wav' })
    vi.stubGlobal('workbench', { getChatFileMetadata: vi.fn().mockResolvedValue({ revision }),
      readWorkspaceFile: mocks.readFile, editWorkspaceMediaCopy: edit })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const dialog = HTMLDialogElement.prototype
    const show = dialog.showModal, close = dialog.close
    dialog.showModal = function () { this.setAttribute('open', '') }
    dialog.close = function () { this.removeAttribute('open') }
    try {
      await render(<PrototypeArtifacts artifacts={[{ id: 'track', name: 'out.wav', kind: 'audio', path: 'F:/original/out.wav',
        workspacePath: 'F:/original', revision, durationSec: 90 }]} sessionId="main" />)
      const inline = container.querySelector('audio')!
      inline.loop = true
      inline.volume = .35
      inline.playbackRate = 1.5
      inline.currentTime = 1.2
      await click(container.querySelector('[aria-label="放大预览"]'))
      const viewer = document.querySelector('.hbs-media-lightbox')!
      const audio = viewer.querySelector('audio')!
      Object.defineProperty(audio, 'readyState', { value: 2 })
      Object.defineProperty(audio, 'duration', { value: 90 })
      await act(async () => { audio.dispatchEvent(new Event('loadedmetadata')) })
      expect(audio.playbackRate).toBe(1.5)
      expect(audio.volume).toBeCloseTo(.35)
      expect(audio.currentTime).toBe(1.2)
      await click(button('标记起点', viewer))
      audio.currentTime = 68
      await click(button('标记终点', viewer))
      await click(viewer.querySelector('[aria-label="试听片段"]'))
      expect(play).toHaveBeenCalledOnce()
      expect(audio.currentTime).toBe(1.2)
      expect(audio.loop).toBe(false)
      audio.currentTime = 68.08
      await act(async () => { audio.dispatchEvent(new Event('timeupdate')) })
      expect(audio.currentTime).toBe(68)
      expect(audio.loop).toBe(true)
      await click(viewer.querySelector('[aria-label="编辑副本"]'))
      const editor = document.querySelector('.hbs-edit-copy')!
      const start = editor.querySelector<HTMLInputElement>('[aria-label="起点时间"]')!
      const submit = button('导出 WAV', editor)!
      expect(start.value).toBe('0:01.2')
      const type = async (value: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(start, value)
          start.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await act(async () => { start.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
      }
      await type('0:72')
      expect(submit.disabled).toBe(true)
      await type('1:02.125')
      expect(submit.disabled).toBe(false)
      await click(submit)
      expect(edit).toHaveBeenCalledWith('F:/original', 'out.wav', { revision, startSec: 62.125, endSec: 68, action: 'trim' }, expect.any(String), expect.anything())
      await click(editor.querySelector('[aria-label="关闭"]'))
      expect(viewer.isConnected).toBe(true)
      await click(viewer.querySelector('[aria-label="关闭预览"]'))
    } finally { dialog.showModal = show; dialog.close = close }
  })

  it('replays a sent workspace clip at its timecode and refuses a newer file at the same path', async () => {
    const getChatFileMetadata = vi.fn().mockResolvedValue({ revision: 'old' })
    vi.stubGlobal('workbench', { getChatFileMetadata, readWorkspaceFile: mocks.readFile })
    mocks.readFile.mockResolvedValue({ previewUrl: 'hbs-media://preview/12345678-1234-4123-8123-123456789abc', mimeType: 'video/mp4' })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const source = { workspacePath: 'F:/original', relativePath: 'film.mp4',
      media: { artifactId: 'movie', revision: 'old', kind: 'video', startSec: 1.5, endSec: 3 } }
    const history = message([], [{ text: 'clip', scope: 'selection', sourceRole: 'assistant', source }])
    await render(<>
      <PrototypeArtifacts sessionId="main" artifacts={[{ id: 'movie', kind: 'video', name: 'film.mp4',
        path: 'F:/original/film.mp4', workspacePath: source.workspacePath, revision: 'old', durationSec: 8 }]} />
      <PrototypeSentAttachments sessionId="main" message={history} />
    </>)
    const video = container.querySelector('video')!
    video.scrollIntoView = vi.fn()
    Object.defineProperty(video, 'readyState', { value: 1 })
    await click(button('来自 film.mp4', container))
    expect(video.currentTime).toBe(1.5)
    expect(play).toHaveBeenCalledOnce()
    video.currentTime = 3.2
    await act(async () => { video.dispatchEvent(new Event('timeupdate')) })
    expect(video.currentTime).toBe(3)
    getChatFileMetadata.mockClear().mockResolvedValue({ revision: 'new' })
    await click(button('来自 film.mp4', container))
    expect(getChatFileMetadata).toHaveBeenCalledOnce()
    expect(play).toHaveBeenCalledOnce()
    expect(useWorkbenchStore.getState().filesWorksurface.selectedPath).not.toBe('film.mp4')
  })

  it('rejects invalid media ranges and keeps the media menu keyboard-accessible', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const source = { workspacePath: 'F:/original', relativePath: 'track.wav' }
    const media = { revision: 'rev', artifactId: 'a', startSec: 1.2, kind: 'audio' }
    for (const endSec of [1, 1.2, Infinity, NaN, '2']) expect(readChatReferenceSource({ ...source, media: { ...media, endSec } })).toBeNull()
    const workspaceUserFileAction = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('workbench', { workspaceUserFileAction, readWorkspaceFile: mocks.readFile })
    await render(<PrototypeArtifacts artifacts={[{ id: 'a', name: 'track.wav', kind: 'audio', path: 'F:/original/track.wav', revision: 'rev', durationSec: 3 }]} sessionId="main" />)
    const more = container.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!
    const key = async (key: string) => act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    more.focus()
    await key('ContextMenu')
    expect(container.querySelector('[role="menu"]')?.textContent).toContain('track.wav')
    expect(button('截取当前帧')).toBeNull()
    await key('ArrowDown')
    expect(document.activeElement?.textContent).toBe('选取片段')
    await key('Escape')
    expect(document.activeElement).toBe(more)
    await click(more)
    await click(button('另存为…'))
    expect(workspaceUserFileAction).toHaveBeenCalledWith({ action: 'save-as', folderPath: 'F:/original', relativePath: 'track.wav' })
  })

  it.each(['video', 'audio'] as const)('plays a verified retained %s delivery, quotes the message and only saves through its owner', async kind => {
    const source = { sessionId: 'side', messageId: 'user-msg', attachmentIndex: 1 }
    const storedFile = { id: 'a'.repeat(32), sha256: `sha256:${'b'.repeat(64)}` as const, byteLength: 80, mediaDelivery: kind }
    const mimeType = kind === 'video' ? 'video/mp4' : 'audio/wav'
    const name = kind === 'video' ? 'cut.mp4' : 'track.wav'
    const url = 'hbs-media://preview/12345678-1234-4123-8123-123456789abc'
    const read = vi.fn().mockResolvedValue({ kind, url, mimeType, revision: storedFile.sha256 })
    const save = vi.fn().mockResolvedValue(null)
    vi.stubGlobal('workbench', { readChatStoredAttachmentPreview: read, saveChatStoredAttachment: save })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const received: ComposerInsertion[] = []
    const release = receiveComposerInsertions(item => received.push(item), { scope: 'side', sessionId: 'side' })
    const target = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)
    try {
      const sent = message([{ type: 'file', name: 'ordinary.wav', content: 'AA==', mimeType: 'audio/wav' }, { type: 'file', name, mimeType, storedFile }])
      await render(<PrototypeSentAttachments sessionId="side" message={sent} />)
      expect(container.querySelectorAll('.hbs-delivery')).toHaveLength(1)
      expect(read).toHaveBeenCalledExactlyOnceWith(source)
      const media = container.querySelector(kind)!
      expect(media.src).toBe(url)
      expect(target('侧栏打开')).not.toBeNull()
      expect(play).not.toHaveBeenCalled()
      await click(target('播放'))
      expect(play).toHaveBeenCalledOnce()
      media.currentTime = 1.25
      await click(target('引用到草稿'))
      await click(container.querySelector('[role="menuitem"]'))
      expect(received).toEqual([{ kind: 'quote', quote: { scope: 'selection', sourceRole: 'user', sourceMessageId: source.messageId, sourceLabel: name,
        media: { kind, artifactId: 'attachment:1', revision: storedFile.sha256, startSec: 1.25 }, text: expect.stringContaining('1.25') } }])
      await click(target('更多操作'))
      expect(button('在文件夹中显示')).toBeNull()
      expect(button('用默认播放器打开')).toBeNull()
      await click(button('另存为…'))
      expect(save).toHaveBeenCalledExactlyOnceWith(source)
      await click(target('放大预览'))
      expect(document.querySelector<HTMLMediaElement>('.hbs-media-lightbox ' + kind)?.src).toBe(url)
      expect(read.mock.calls.every(([input]) => JSON.stringify(input) === JSON.stringify(source))).toBe(true)
    } finally { release() }
  })

  it('reopens the exact retained version from a card and history, preserving the editor and clearing the side player on tab changes', async () => {
    const revision = `sha256:${'e'.repeat(64)}` as const
    const url = 'hbs-media://preview/12345678-1234-4123-8123-123456789abc'
    const read = vi.fn().mockResolvedValue({ kind: 'audio', url, revision })
    vi.stubGlobal('workbench', { readChatStoredAttachmentPreview: read })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const name = 'cut.wav'
    const sent = message([{ type: 'file', name, mimeType: 'audio/wav', storedFile: { id: 'a'.repeat(32), byteLength: 20, sha256: revision, mediaDelivery: 'audio' } }])
    const quote = { scope: 'selection', sourceRole: 'user', sourceMessageId: sent.id, sourceLabel: name,
      media: { kind: 'audio', artifactId: 'attachment:0', revision, startSec: 1.75, endSec: 4 }, text: 'Listen again' }
    const history = { ...message([], [quote]), id: 'reply' }
    const draw = (visible: boolean) => render(<>
      <PrototypeSentAttachments sessionId="main" message={sent} />
      <PrototypeSentAttachments sessionId="main" message={history} />
      <StoredDeliverySide visible={visible}><textarea defaultValue="unsaved" /></StoredDeliverySide>
    </>)
    const side = () => container.querySelector<HTMLAudioElement>('[data-stored-delivery-side] audio')
    await draw(true)
    const editor = container.querySelector('textarea')!
    await click(container.querySelector('[aria-label="侧栏打开"]'))
    expect(side()?.src).toBe(url)
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe('files')
    await draw(false)
    expect(side()).toBeNull()
    await draw(true)
    expect(side()).toBeNull()
    expect(container.querySelector('textarea')).toBe(editor)
    await click(button('来自 ' + name, container))
    expect(side()?.src).toBe(url)
    const player = side()!
    Object.defineProperty(player, 'readyState', { value: 1 })
    await act(async () => { player.dispatchEvent(new Event('loadedmetadata')) })
    expect(player.currentTime).toBe(1.75)
    expect(read).toHaveBeenLastCalledWith({ sessionId: 'main', messageId: 'user-msg', attachmentIndex: 0 })
    read.mockResolvedValue({ kind: 'audio', url, revision: 'replaced' })
    await click(button('来自 ' + name, container))
    expect(side()).toBeNull()
    expect(container.querySelector('[data-stored-delivery-side] [role="alert"]')).not.toBeNull()
    await act(async () => { useWorkbenchStore.setState({ currentSessionId: 'other' }) })
    expect(container.querySelector('[data-stored-delivery-side]')).toBeNull()
  })

  it('refuses stale, cross-session and untrusted previews without reusing a previous delivery URL', async () => {
    const sha256 = `sha256:${'a'.repeat(64)}` as const
    const url = 'hbs-media://preview/12345678-1234-4123-8123-123456789abc'
    const preview = { kind: 'video', url, revision: sha256 }
    const read = vi.fn().mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, revision: 'different' })
      .mockResolvedValueOnce({ ...preview, kind: 'audio' }).mockResolvedValueOnce({ ...preview, url: 'https://untrusted.test/video.mp4' })
      .mockRejectedValue(new Error('revoked'))
    vi.stubGlobal('workbench', { readChatStoredAttachmentPreview: read })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const sent = message([{ type: 'file', name: 'cut.mp4', mimeType: 'video/mp4', storedFile: { id: 'a'.repeat(32), byteLength: 20, sha256, mediaDelivery: 'video' } }])
    await render(<PrototypeSentAttachments sessionId="main" message={sent} />)
    expect(container.querySelector('video')?.src).toBe(url)
    await click(container.querySelector('[aria-label="播放视频"]'))
    expect(play).not.toHaveBeenCalled()
    expect(container.querySelector('video')).toBeNull()
    for (const sessionId of ['foreign', 'untrusted', 'revoked']) {
      await render(<PrototypeSentAttachments sessionId={sessionId} message={sent} />)
      expect(read).toHaveBeenLastCalledWith({ sessionId, messageId: sent.id, attachmentIndex: 0 })
      expect(container.querySelector('[role="alert"]')).toBeTruthy()
      expect(container.querySelector('video, audio, [src^="http"]')).toBeNull()
    }
  })

  it('invalidates stored playback on side-session changes, studio changes and unmount even when returning to the same tab', async () => {
    const { enterStudioProject, setStudioForegroundRouteActive, selectStudioProjectSession, resetStudioProjectStateForTests } = await import('@/features/extensions/studioProjectSessionState')
    const { openStoredMediaLocation } = await import('@/features/chat/attachments/storedMediaDelivery')
    const media = { artifactId: 'attachment:0', revision: 'sha256:' + 'c'.repeat(64), startSec: 0, kind: 'audio' as const }
    const read = vi.fn().mockResolvedValue({ kind: 'audio', url: 'hbs-media://preview/12345678-1234-4123-8123-123456789abc', revision: media.revision })
    vi.stubGlobal('workbench', { readChatStoredAttachmentPreview: read })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const draw = (project?: string) => render(<StoredDeliverySide visible project={project}>Files</StoredDeliverySide>)
    const side = () => container.querySelector('[data-stored-delivery-side] audio')
    const open = () => act(async () => openStoredMediaLocation('side', 'message', 'demo.wav', media, 'side'))
    const select = (sessionId: string) => useWorkbenchStore.setState(state => ({ workbenchPanel: { ...state.workbenchPanel, sessionId } }))
    const studio = (collectionId: string) => enterStudioProject({ extensionId: 'studio', slotId: 'work', collectionId })
    try {
      select('side')
      await draw()
      await open()
      expect(side()).not.toBeNull()
      await act(async () => { select('another'); select('side') })
      expect(side()).toBeNull()
      await act(async () => { studio('first'); setStudioForegroundRouteActive(true); selectStudioProjectSession('first', 'side') })
      await draw('first')
      await open()
      expect(side()).not.toBeNull()
      await act(async () => { selectStudioProjectSession('first', 'other'); selectStudioProjectSession('first', 'side') })
      expect(side()).toBeNull()
      await open()
      await act(async () => { studio('second'); studio('first') })
      expect(side()).toBeNull()
      await open()
      expect(side()).not.toBeNull()
      await render(null)
      await draw('first')
      expect(side()).toBeNull()
    } finally { resetStudioProjectStateForTests() }
  })

  it('renders sent audio chips, CSV table previews, and delivered video/audio artifacts in unified overlays', async () => {
    await render(
      <PrototypeSentAttachments
        sessionId="side"
        message={message([
          { type: 'file', name: 'voice-note.mp3', content: 'AA==', mimeType: 'audio/mpeg' },
          { type: 'file', name: 'scores.csv', content: btoa('team,points\nred,12\nblue,19\n'), mimeType: 'text/csv' },
        ])}
      />,
    )
    expect(container.textContent).toContain('音频')
    await click(button('voice-note.mp3', container))
    const audioBox = document.querySelector('[data-screen-label="已发图片预览"]')
    expect(audioBox?.querySelector('audio')?.getAttribute('src')).toBe('data:audio/mpeg;base64,AA==')
    await click(audioBox!.querySelector('[aria-label="关闭预览"]'))

    await click(button('scores.csv', container))
    const csvDialog = document.querySelector<HTMLElement>('[data-screen-label="已发文件预览"]')
    expect(csvDialog?.querySelector('table')?.textContent).toContain('blue')
    await click(button('源码', csvDialog!))
    expect(csvDialog?.querySelector('table')).toBeNull()
    expect(csvDialog?.textContent).toContain('team,points')
    await click(csvDialog!.querySelector('[aria-label="关闭"]'))

    mocks.readFile.mockResolvedValue({ previewUrl: 'hbs-media://preview/12345678-1234-4123-8123-123456789abc', mimeType: 'video/mp4', byteLength: 2048 })
    const mediaArtifacts: ChatDeliveredArtifact[] = [
      { id: 'vid', kind: 'file', name: 'render.mp4', path: 'F:/original/render.mp4', workspacePath: 'F:/original', byteLength: 2048 },
      { id: 'aud', kind: 'file', name: 'track.wav', path: 'F:/original/track.wav', workspacePath: 'F:/original', byteLength: 1024 },
    ]
    await render(<PrototypeArtifacts artifacts={mediaArtifacts} sessionId="side" />)
    expect(container.querySelector('video')?.getAttribute('src')).toBe('hbs-media://preview/12345678-1234-4123-8123-123456789abc')
    await click(container.querySelector('[aria-label="render.mp4"] [aria-label="放大预览"]'))
    const artifactLightbox = document.querySelector('[data-screen-label="媒体预览"]')
    expect(artifactLightbox?.querySelector('video')).not.toBeNull()
    expect(artifactLightbox?.textContent).toContain('1 / 2')
    await click(artifactLightbox!.querySelector('[aria-label="关闭预览"]'))
  })

  it('binds Google search suggestions to exact content, isolates provider HTML/CSS, and forwards only HTTPS clicks', async () => {
    const content = '答案'
    const metadata = {
      schemaVersion: 1,
      contentFingerprint: webCitationContentFingerprint(content),
      contentLength: content.length,
      citations: [],
      googleSearchSuggestions: [null, {}, ' ', '<div>Google</div>', '<div>Google</div>'],
    }
    expect(readWebCitationsForContent(metadata, content)?.googleSearchSuggestions).toEqual(['<div>Google</div>'])
    expect(readWebCitationsForContent(metadata, '其他')).toBeUndefined()

    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    const html = `<style>.chip{color:red}</style><div><script>bad()</script><iframe></iframe>
      <a class="chip" target="_top" onclick="bad()" href="https://www.google.com/search?q=gemini"><span>Gemini</span></a>
      <a href="javascript:alert(1)">script</a><a href="file:///local">local</a>
      <a href="https://user@example.org/">credentials</a></div>`
    await render(<GoogleSearchSuggestions html={html} sessionId="test" />)
    const frame = container.querySelector('iframe')!
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin')
    expect(frame.srcdoc).toContain("default-src 'none'")
    expect(frame.srcdoc).not.toContain('bad()')
    await act(async () => frame.dispatchEvent(new Event('load')))
    const body = frame.contentDocument!.body
    expect(body.querySelector('style')?.textContent).toContain('.chip')
    expect(body.querySelector('script, iframe, [onclick], [target]')).toBeNull()
    expect(body.querySelectorAll('a[href]')).toHaveLength(1)
    expect(container.querySelector('.chip')).toBeNull()
    body.querySelector('span')!.click()
    expect(mocks.openWeb).toHaveBeenCalledWith({ url: 'https://www.google.com/search?q=gemini', sessionId: 'test' })
  })
})
