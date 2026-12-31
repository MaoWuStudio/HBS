// SPDX-License-Identifier: MPL-2.0
import { act, memo } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatAttachment, ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { ensureLocaleMessagesLoaded } from '@shared/i18n/core'
import type { HbsApprovalReviewDisplay } from '@shared/permissions/approvalReview'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { webCitationContentFingerprint } from '@shared/providers/providerWebCitations'
import { extractFrozenDisplayFields, summarizeRuntimeCapabilityOutput } from '@shared/runtime/capabilities/runtimeCapabilityTraceProjection'
import { projectWebSource } from '@shared/runtime/readback/webSources'
import type { ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { buildWorkspaceTextDiff } from '@shared/workspace/workspaceTextDiff'
import type { ProviderIncompletePresentation } from '@/features/chat/activity/providerActivityPresentation'
import { collectTurnEditedFiles, createTurnEditedFilesSelector } from '@/features/chat/attachments/editedFilesProjection'
import { resetTimelineThumbnailCacheForTests, TimelineImage } from '@/features/chat/attachments/TimelineImage'
import { createConversationContext } from '@/features/chat/context/conversationContext'
import { ApprovalReviewProvider, useApprovalReviewLookup } from '@/features/chat/message-list/ApprovalReviewContext'
import { ApprovalReviewStep } from '@/features/chat/message-list/ApprovalReviewDetails'
import ApprovalReviewUsageDetails from '@/features/chat/message-list/ApprovalReviewUsageDetails'
import { ImagePreparationNotice } from '@/features/chat/message-list/ImagePreparationNotice'
import { BuiltinModuleRegistryProvider } from '@/features/extensions/BuiltinModuleRegistry'
import { PrototypeEditedFiles } from '@/frontends/default/chat/PrototypeEditedFiles'
import { WorkbenchFileActionsProvider } from '@/frontends/default/workbench/WorkbenchFileActions'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { ChatAttachmentFilePreview } from './ChatAttachmentFilePreview'
import { ChatRichMarkdown } from './ChatRichMarkdown'
import { ChatSourceRows, ChatSourcesBar, SiteIcon } from './ChatSources'
import { ProviderIncompleteNotice } from './ProviderIncompleteNotice'
import { TurnErrorNotice } from './TurnErrorNotice'

const mocks = vi.hoisted(() => ({
  continueChatMessage: vi.fn(),
}))

vi.mock('@/app/workbenchBridge', async (original) => ({
  ...await original<typeof import('@/app/workbenchBridge')>(),
  continueChatMessage: mocks.continueChatMessage,
}))

vi.mock('../../files/components/OfficeFileViewer', () => ({
  OfficeFileViewer: ({ file, attachmentSource }: { file: { path: string }; attachmentSource: ChatAttachmentPreviewSource }) => (
    <div data-office-path={file.path} data-attachment={JSON.stringify(attachmentSource)} />
  ),
}))

describe('ChatAttachmentFilePreview and TimelineImage', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    resetTimelineThumbnailCacheForTests()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    resetTimelineThumbnailCacheForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['.xlsm', '.ods', '.tsv', '.csv', '.docm', '.pptm'])('routes %s attachments to OfficeFileViewer with source identity', async (extension) => {
    const source = { sessionId: 'session', messageId: 'message', attachmentIndex: 2 }
    const attachment = { name: `attachment${extension}`, mimeType: 'application/octet-stream', content: 'AA==' } as ChatAttachment
    await act(async () => root.render(<ChatAttachmentFilePreview attachment={attachment} source={source}><div data-fallback /></ChatAttachmentFilePreview>))
    expect(container.querySelector('[data-office-path]')?.getAttribute('data-office-path')).toBe(attachment.name)
    expect(container.querySelector('[data-attachment]')?.getAttribute('data-attachment')).toBe(JSON.stringify(source))
    expect(container.querySelector('[data-fallback]')).toBeNull()
  })

  it('previews stored text, Jupyter notebooks, ZIP manifests, videos, and direct hbs-media images', async () => {
    const readChatStoredAttachmentPreview = vi.fn()
      .mockResolvedValueOnce({ kind: 'text', text: 'preview from Host', truncated: true })
      .mockResolvedValueOnce({ kind: 'archive', totalEntries: 2, truncated: false, entries: [{ path: 'src/', byteLength: 0, directory: true }, { path: 'src/index.ts', byteLength: 2048, directory: false }] })
      .mockResolvedValueOnce({ kind: 'video', url: 'hbs-media://preview/12345678-1234-4123-8123-123456789abc', mimeType: 'video/mp4' })
    const saveChatStoredAttachment = vi.fn().mockResolvedValue(null)
    const onOpenWorkspaceSource = vi.fn()
    vi.stubGlobal('workbench', { readChatStoredAttachmentPreview, saveChatStoredAttachment })
    const source = { sessionId: 'session', messageId: 'message', attachmentIndex: 2 }
    const storedFile = { id: 'a'.repeat(32), byteLength: 300_000, sha256: `sha256:${'b'.repeat(64)}` as const }

    await act(async () => root.render(<ChatAttachmentFilePreview attachment={{ type: 'file', name: 'note.txt', content: '', storedFile }} source={source}><div data-fallback /></ChatAttachmentFilePreview>))
    expect(container.querySelector('pre')?.textContent).toBe('preview from Host')
    expect(readChatStoredAttachmentPreview).toHaveBeenCalledWith(source)
    await act(async () => container.querySelector('button')?.click())
    expect(saveChatStoredAttachment).toHaveBeenCalledWith(source)

    const notebook = JSON.stringify({
      nbformat: 4,
      cells: [
        { cell_type: 'markdown', source: ['# Analysis Summary\n', 'Key metrics verified.'] },
        { cell_type: 'code', execution_count: 2, source: ['print(6 * 7)'], outputs: [{ output_type: 'stream', text: ['42\n'] }] },
      ],
    })
    await act(async () => root.render(<ChatAttachmentFilePreview attachment={{ type: 'file', name: 'demo.ipynb', mimeType: 'application/x-ipynb+json', content: btoa(notebook) }}><div data-fallback /></ChatAttachmentFilePreview>))
    expect(container.textContent).toContain('# Analysis Summary')
    expect(container.textContent).toContain('In [2]')
    expect(container.textContent).toContain('42')
    expect(container.querySelector('[data-fallback]')).toBeNull()

    await act(async () => root.render(
      <ChatAttachmentFilePreview attachment={{ type: 'file', name: 'bundle.zip', content: '', storedFile, source: { workspacePath: 'F:/ws', relativePath: 'bundle.zip' } }} source={source} onOpenWorkspaceSource={onOpenWorkspaceSource}>
        <div data-fallback />
      </ChatAttachmentFilePreview>,
    ))
    expect(container.textContent).toContain('src/index.ts')
    expect(container.textContent).toContain('2.0 KB')
    const buttons = [...container.querySelectorAll('button')]
    expect(buttons).toHaveLength(2)
    await act(async () => buttons[1]!.click())
    expect(onOpenWorkspaceSource).toHaveBeenCalledOnce()

    await act(async () => root.render(<ChatAttachmentFilePreview attachment={{ type: 'file', name: 'clip.mp4', mimeType: 'video/mp4', content: '', storedFile }} source={source}><div data-fallback /></ChatAttachmentFilePreview>))
    const video = container.querySelector('video')
    expect(video?.getAttribute('src')).toBe('hbs-media://preview/12345678-1234-4123-8123-123456789abc')
    expect(video?.getAttribute('width')).toBe('800')
    expect(video?.getAttribute('height')).toBe('450')

    await act(async () => root.render(<ChatAttachmentFilePreview attachment={{ type: 'image', name: '测试.png', mimeType: 'image/png', preview: 'hbs-media://preview/87654321-4321-4321-8321-abcdef123456' }}><div data-fallback /></ChatAttachmentFilePreview>))
    expect(container.querySelector('img')?.getAttribute('src')).toBe('hbs-media://preview/87654321-4321-4321-8321-abcdef123456')
    expect(container.querySelector('[data-fallback]')).toBeNull()
  })

  it('coalesces TimelineImage thumbnails across mounts and preserves multi-frame animated images natively', async () => {
    let animated = false
    const closeBitmap = vi.fn()
    const resize = vi.fn().mockResolvedValue({ width: 640, height: 320, close: closeBitmap })
    const blob = new Blob(['original'], { type: 'image/png' })
    Object.defineProperty(blob, 'stream', { value: () => new ReadableStream() })
    const fetchImage = vi.fn().mockResolvedValue({ ok: true, blob: async () => blob })
    vi.stubGlobal('IntersectionObserver', undefined)
    vi.stubGlobal('ImageDecoder', class {
      static async isTypeSupported() { return true }
      tracks = { ready: Promise.resolve(), selectedTrack: { animated } }
      close() {}
    })
    vi.stubGlobal('Image', class {
      naturalWidth = 3200
      naturalHeight = 1600
      onload?: () => void
      set src(_url: string) { queueMicrotask(() => this.onload?.()) }
      removeAttribute() {}
    })
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return { drawImage() {} } }
      async convertToBlob() { return new Blob(['thumbnail'], { type: 'image/png' }) }
    })
    vi.stubGlobal('createImageBitmap', resize)
    vi.stubGlobal('fetch', fetchImage)
    let issued = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:preview-${++issued}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const owner = {}
    const src = 'hbs-media://preview/11111111-1111-4111-8111-111111111111'
    const draw = (currentOwner = owner) => act(async () => root.render(<><TimelineImage owner={currentOwner} src={src} /><TimelineImage owner={currentOwner} src={src} /></>))
    await draw()
    expect(fetchImage).toHaveBeenCalledOnce()
    expect(resize).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), { resizeWidth: 640, resizeHeight: 320, resizeQuality: 'high' })
    expect(closeBitmap).toHaveBeenCalledOnce()
    expect([...container.querySelectorAll('img')].map(node => node.getAttribute('src'))).toEqual(['blob:preview-2', 'blob:preview-2'])
    // Streaming may rebuild the ToolCall without changing its image or crop.
    await draw({ ...owner })
    expect([...container.querySelectorAll('img')].map(node => node.getAttribute('src'))).toEqual(['blob:preview-2', 'blob:preview-2'])
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(fetchImage).toHaveBeenCalledOnce()
    await act(async () => root.render(null))
    // Shared warm LRU keeps the ref-counted object URL alive across unmounts until eviction/reset.
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
    await draw()
    expect([...container.querySelectorAll('img')].map(node => node.getAttribute('src'))).toEqual(['blob:preview-2', 'blob:preview-2'])
    expect(fetchImage).toHaveBeenCalledOnce()
    expect(resize).toHaveBeenCalledOnce()
    await act(async () => root.render(null))
    resetTimelineThumbnailCacheForTests()
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)

    animated = true
    resize.mockClear()
    const gifSrc = 'data:image/gif;base64,AA=='
    await act(async () => root.render(<TimelineImage owner={{}} src={gifSrc} />))
    expect(container.querySelector('img')?.getAttribute('src')).toBe(gifSrc)
    expect(resize).not.toHaveBeenCalled()
  })

  it('retains decoded TimelineImage thumbnails in shared LRU across new owners and suppresses alt while pending', async () => {
    let resolveBlob!: (blob: Blob) => void
    const pendingBlob = new Promise<Blob>(resolve => { resolveBlob = resolve })
    const closeBitmap = vi.fn()
    const resize = vi.fn().mockResolvedValue({ width: 640, height: 320, close: closeBitmap })
    const fetchImage = vi.fn().mockResolvedValue({ ok: true, blob: () => pendingBlob })
    vi.stubGlobal('IntersectionObserver', undefined)
    vi.stubGlobal('ImageDecoder', class {
      static async isTypeSupported() { return true }
      tracks = { ready: Promise.resolve(), selectedTrack: { animated: false } }
      close() {}
    })
    vi.stubGlobal('Image', class {
      naturalWidth = 2400
      naturalHeight = 1200
      onload?: () => void
      set src(_url: string) { queueMicrotask(() => this.onload?.()) }
      removeAttribute() {}
    })
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return { drawImage() {} } }
      async convertToBlob() { return new Blob(['thumb-bytes'], { type: 'image/png' }) }
    })
    vi.stubGlobal('createImageBitmap', resize)
    vi.stubGlobal('fetch', fetchImage)
    let issued = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:lru-${++issued}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const src = 'hbs-media://preview/22222222-2222-4222-8222-222222222222'
    await act(async () => root.render(<TimelineImage owner={{ id: 'first' }} src={src} alt="cal_feet_ruler.png" />))
    const pendingImg = container.querySelector('img')
    expect(pendingImg?.getAttribute('data-hbs-thumbnail-pending')).toBe('1')
    expect(pendingImg?.getAttribute('alt')).toBe('')
    expect(pendingImg?.style.opacity).toBe('0')

    await act(async () => {
      const sourceBlob = new Blob(['source-bytes'], { type: 'image/png' })
      Object.defineProperty(sourceBlob, 'stream', { value: () => new ReadableStream() })
      resolveBlob(sourceBlob)
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(container.querySelector('img')?.getAttribute('data-hbs-thumbnail-pending')).toBeNull())
    expect(container.querySelector('img')?.getAttribute('alt')).toBe('cal_feet_ruler.png')
    expect(fetchImage).toHaveBeenCalledTimes(1)
    expect(resize).toHaveBeenCalledTimes(1)

    // Unmount and remount with a brand-new owner identity: must hit shared LRU without re-fetching or resizing.
    await act(async () => root.render(null))
    await act(async () => root.render(<TimelineImage owner={{ id: 'brand-new-owner' }} src={src} alt="cal_feet_ruler.png" />))
    expect(fetchImage).toHaveBeenCalledTimes(1)
    expect(resize).toHaveBeenCalledTimes(1)
    expect(container.querySelector('img')?.getAttribute('data-hbs-thumbnail-pending')).toBeNull()
    expect(container.querySelector('img')?.getAttribute('src')).toMatch(/^blob:lru-/)
  })
})

describe('Turn edited-file summary and PrototypeEditedFiles', () => {
  const workspace = { id: 'original', name: 'Original', path: 'F:/original', branch: 'main' }
  const user = (id: string): ChatMessage => ({ id, role: 'user', content: 'Edit', timestamp: 1, capturedContext: createConversationContext({ surface: 'full-chat', workspace }) })
  const reply = (id: string, calls: ToolCall[] = []): ChatMessage => ({ id, role: 'assistant', content: 'Done', timestamp: 2, toolCalls: calls })
  const output = (path: string, before = 'before', after = 'after\nnew') => ({ ok: true, toolName: 'file_edit', data: { path, editDiff: buildWorkspaceTextDiff(before, after) } })
  const call = (id: string, result: unknown, name = 'file_edit'): ToolCall => ({ id, name, status: 'completed', arguments: {}, result: JSON.stringify(result) })

  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkbenchStore.setState({ ...initialState, currentWorkspace: { ...workspace, id: 'current', path: 'F:/current' } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useWorkbenchStore.setState(initialState)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('aggregates completed edits, stays stable across streaming text, deduplicates runtime mirrors, and reads frozen displayJson', () => {
    const result = collectTurnEditedFiles([
      user('u1'), reply('a1', [call('edit-a', output('src/a.ts'))]),
      reply('a2', [call('edit-again', { status: 'completed', content: [{ type: 'text', text: JSON.stringify(output('src/a.ts')) }] }), call('new', output('src/new.ts', '', 'file'), 'file_write')]),
      user('u2'), { ...reply('a3', [call('failed', { ok: false, data: output('bad.ts').data }), call('read', output('read.ts'), 'file_read')]), content: JSON.stringify(output('body.ts')) },
    ])
    expect([...result.keys()]).toEqual(['a2'])
    expect(result.get('a2')).toEqual([
      { path: 'src/a.ts', workspacePath: workspace.path, additions: 4, deletions: 2, toolName: 'file_edit' },
      { path: 'src/new.ts', workspacePath: workspace.path, additions: 1, deletions: 0, toolName: 'file_write' },
    ])

    const select = createTurnEditedFilesSelector()
    const question = user('u1')
    const first = reply('a1', [call('edit', output('src/one.ts'))])
    const initial = select([question, first])
    const streaming = { ...first, content: 'More text', thinking: 'reasoning', isComplete: false }
    expect(select([question, streaming])).toBe(initial)
    const updated = select([question, { ...streaming, toolCalls: [...first.toolCalls!, call('second', output('src/two.ts'))] }])
    expect(updated.get('a1')?.map(file => file.path)).toEqual(['src/one.ts', 'src/two.ts'])
    expect(updated).not.toBe(initial)
    expect(select([question]).size).toBe(0)

    const raw = output('src/a.ts')
    const providerToolCallRef = { schemaVersion: 1 as const, authority: 'host-provider-transcript' as const, protocol: 'openai-responses' as const, transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 1, toolCallId: 'same-tool' }
    const mirrored = { ...reply('a1', [{ ...call('same-tool', raw), providerToolCallRef }]), meta: { runtimeCapabilityChain: { items: [{ id: 'runtime-a', capabilityId: 'workspace', capabilityName: 'file_edit', status: 'completed', ok: true, providerToolCallRef, outputSummary: { ...summarizeRuntimeCapabilityOutput(raw), ...extractFrozenDisplayFields(raw) } }] } } }
    expect(collectTurnEditedFiles([user('u1'), mirrored]).get('a1')).toEqual([{ path: 'src/a.ts', workspacePath: workspace.path, additions: 2, deletions: 1, toolName: 'file_edit' }])

    const partialRuntime = { ...reply('a1', [call('a', raw), call('b', output('src/b.ts'))]), meta: { runtimeCapabilityChain: { items: [{ id: 'old-runtime', capabilityId: 'workspace', capabilityName: 'file_edit', status: 'completed', ok: true, outputSummary: { ...summarizeRuntimeCapabilityOutput(raw), ...extractFrozenDisplayFields(raw) } }] } } }
    expect(collectTurnEditedFiles([user('u1'), partialRuntime]).get('a1')).toEqual([{ path: 'src/a.ts', workspacePath: workspace.path, toolName: 'file_edit' }, { path: 'src/b.ts', workspacePath: workspace.path, additions: 2, deletions: 1, toolName: 'file_edit' }])

    const diagnostic: ChatMessage = { id: 'system-edit', role: 'system', content: 'Runtime capability', timestamp: 2, meta: { runtimeCapabilityExecution: { id: 'runtime-edit', capabilityId: 'workspace', capabilityName: 'file_edit', status: 'completed', ok: true, outputSummary: { ...summarizeRuntimeCapabilityOutput(raw), ...extractFrozenDisplayFields(raw) }, providerToolCallRef } } }
    expect([...collectTurnEditedFiles([user('u1'), diagnostic, reply('a1', [{ ...call('same-tool', raw), providerToolCallRef }]), { ...reply('empty'), content: '' }], new Set(['a1']))])
      .toEqual([['a1', [{ path: 'src/a.ts', workspacePath: workspace.path, additions: 2, deletions: 1, toolName: 'file_edit' }]]])

    const frozenDiff = buildWorkspaceTextDiff('line1\n', 'line1\nline2\nline3\n')
    const coreEditCall: ToolCall = {
      id: 'core-edit-1', name: 'edit', status: 'completed', arguments: { path: 'docs/lore.md' },
      result: JSON.stringify({ ok: true, status: 'completed', capabilityName: 'edit', data: { ok: true, toolName: 'edit', data: { path: 'docs/lore.md', writeSummary: { workspaceFile: 'docs/lore.md' } } } }),
      displayJson: JSON.stringify({ fileChange: { path: 'docs/lore.md', frozenDiff } }),
    }
    expect(collectTurnEditedFiles([user('u1'), reply('a1', [coreEditCall])], undefined, { includeDiffSnapshots: true }).get('a1'))
      .toEqual([{ path: 'docs/lore.md', workspacePath: workspace.path, additions: 2, deletions: 0, toolName: 'file_edit', frozenDiffs: [frozenDiff] }])

    const uncappedLegacyDiff = {
      lines: [...Array.from({ length: 134 }, (_, idx) => ({ id: `${idx}-c`, type: 'context' as const, content: 'ctx', oldLineNumber: idx + 1, newLineNumber: idx + 1 })), { id: '134-r', type: 'remove' as const, content: 'old', oldLineNumber: 135 }, { id: '135-a', type: 'add' as const, content: 'new', newLineNumber: 135 }],
      additions: 1, deletions: 1, truncated: true,
    }
    const cappedLegacyDiff = {
      lines: Array.from({ length: 210 }, (_, idx) => ({ id: `${idx}-c`, type: 'context' as const, content: 'ctx', oldLineNumber: idx + 1, newLineNumber: idx + 1 })),
      additions: 8, deletions: 8, truncated: true,
    }
    const legacyFiles = collectTurnEditedFiles([user('u1'), reply('a1', [call('edit-uncapped', { ok: true, toolName: 'file_edit', data: { path: 'docs/00b.md', editDiff: uncappedLegacyDiff } }), call('edit-capped', { ok: true, toolName: 'file_edit', data: { path: 'docs/v3_6_00.md', editDiff: cappedLegacyDiff } })])]).get('a1')!
    expect(legacyFiles[0]).toMatchObject({ path: 'docs/00b.md', additions: 1, deletions: 1 })
    expect(legacyFiles[1]).toEqual({ path: 'docs/v3_6_00.md', workspacePath: workspace.path, toolName: 'file_edit' })
  })

  it('renders PrototypeEditedFiles with hover snapshots, inline diffs, Diff panel navigation, and >210-line totals', async () => {
    vi.useFakeTimers()
    const files = collectTurnEditedFiles(
      [user('u1'), reply('a1', [call('edit-ctx', output('src/components/ContextBar.tsx', 'const label = name;\n', 'const label = useMemo(() => name, [name]);\nreturn <div />;\n')), call('edit-vars', output('src/styles/variables.css', '--gap: 4px;\n', '--gap: 8px;\n'))])],
      undefined,
      { includeDiffSnapshots: true },
    ).get('a1')!
    await act(async () => root.render(<MemoryRouter><BuiltinModuleRegistryProvider><WorkbenchFileActionsProvider><PrototypeEditedFiles files={files} workspaceRoot={workspace.path} /></WorkbenchFileActionsProvider></BuiltinModuleRegistryProvider></MemoryRouter>))

    const summaryBtn = container.querySelector<HTMLButtonElement>('.hbs-edited-files__summary')!
    expect(summaryBtn.textContent).toContain('已编辑 2 个文件')
    expect(summaryBtn.textContent).toContain('+3')
    expect(summaryBtn.textContent).toContain('−2')
    const reviewBtn = container.querySelector<HTMLButtonElement>('.hbs-edited-files__review')!

    await act(async () => summaryBtn.click())
    const firstRowBar = container.querySelector<HTMLElement>('[data-edited-file-path="src/components/ContextBar.tsx"] .hbs-edited-files__row-bar')!
    expect(firstRowBar.querySelector('.hbs-edited-files__name')?.textContent).toBe('ContextBar.tsx')
    expect(firstRowBar.querySelector('.hbs-edited-files__dir')?.textContent).toBe('src/components')

    await act(async () => { firstRowBar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); vi.advanceTimersByTime(300) })
    const snapshotPopup = document.body.querySelector('[data-screen-label="变更快照浮窗"]')
    expect(snapshotPopup?.textContent).toContain('useMemo')

    await act(async () => firstRowBar.querySelector<HTMLButtonElement>('.hbs-edited-files__row-trigger')!.click())
    expect(document.body.querySelector('[data-screen-label="变更快照浮窗"]')).toBeNull()
    expect(container.querySelector('.hbs-inline-diff')?.textContent).toContain('const label = useMemo(() => name, [name]);')

    await act(async () => firstRowBar.querySelector<HTMLButtonElement>('.hbs-edited-files__jump')!.click())
    expect(useWorkbenchStore.getState().diffWorksurface).toMatchObject({ selectedPath: 'src/components/ContextBar.tsx', workspacePath: workspace.path })

    useWorkbenchStore.setState({ diffWorksurface: initialState.diffWorksurface })
    await act(async () => reviewBtn.click())
    expect(useWorkbenchStore.getState().diffWorksurface).toMatchObject({ selectedPath: 'src/components/ContextBar.tsx', workspacePath: workspace.path })

    const longBefore = Array.from({ length: 480 }, (_, index) => `para-${index + 1}`).join('\n')
    const longAfter = Array.from({ length: 480 }, (_, index) => (index === 25 || index === 420 ? `para-${index + 1}-updated` : `para-${index + 1}`)).join('\n')
    const longDiff = buildWorkspaceTextDiff(longBefore, longAfter)
    expect(longDiff).toMatchObject({ truncated: false, additions: 2, deletions: 2 })
    const mixedFiles = collectTurnEditedFiles([user('u1'), reply('a1', [call('edit-long', { ok: true, toolName: 'file_edit', data: { path: 'docs/codex.md', editDiff: longDiff } }), call('edit-huge', { ok: true, toolName: 'file_edit', data: { path: 'docs/huge.md', editDiff: { tooLarge: true } } })])]).get('a1')!
    await act(async () => root.render(<MemoryRouter><BuiltinModuleRegistryProvider><PrototypeEditedFiles files={mixedFiles} workspaceRoot={workspace.path} /></BuiltinModuleRegistryProvider></MemoryRouter>))
    expect(container.querySelector('.hbs-edited-files__summary')?.textContent).toMatch(/已编辑 2 个文件.*\+2.*−2/s)
  })
})

describe('ChatRichMarkdown, ChatSources, and notices', () => {
  let container: HTMLDivElement
  let root: Root
  const metadata = vi.fn()
  const sources = Array.from({ length: 8 }, (_, index) => projectWebSource({ title: `Page ${index}`, url: `https://site${index}.example/page?q=reading#part`, snippet: `Excerpt ${index}` })!)

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'source-session', currentWorkspace: { id: 'project', name: 'Project', path: 'F:/project', branch: 'main' } })
    metadata.mockReset().mockResolvedValue({ name: 'file' })
    mocks.continueChatMessage.mockReset().mockResolvedValue({ ok: true } as never)
    vi.stubGlobal('workbench', { getChatFileMetadata: metadata, continueChat: vi.fn() })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useWorkbenchStore.setState(initialState)
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const mount = (node: React.ReactNode) => act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>))

  it('enforces ChatRichMarkdown image/link boundaries and deferred code highlighting', () => {
    const blocked = renderToStaticMarkup(<ChatRichMarkdown text={['![remote tracker](https://attacker.example/track.png)', '![local secret](/C:/Users/example/secret.png)', '![relative file](../../outside-workspace.png)'].join('\n\n')} />)
    expect(blocked).not.toContain('<img')
    expect(blocked).not.toContain('attacker.example')
    expect(blocked).toContain('remote tracker')

    const allowed = renderToStaticMarkup(<ChatRichMarkdown text={['![inline](data:image/png;base64,AA==)', '![issued](hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503)'].join('\n\n')} />)
    expect(allowed).toContain('src="data:image/png;base64,AA=="')
    expect(allowed).toContain('src="hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503"')
    expect(allowed.match(/<img/g)).toHaveLength(2)

    const fenced = '```ts\nconst answer = 42\n```'
    const streaming = renderToStaticMarkup(<ChatRichMarkdown text={fenced} highlightCode={false} />)
    expect(streaming).toContain('language-ts')
    expect(streaming).not.toContain('hljs-keyword')
    expect(renderToStaticMarkup(<ChatRichMarkdown text={fenced} />)).toContain('hljs-keyword')

    const links = renderToStaticMarkup(<ChatRichMarkdown fileContext={{ workspacePath: 'F:/original', relativePath: 'docs/guides/start.md' }} text={'[同目录](next.md:3) [上层](../overview.md#L4-L8) [外网](https://example.com/docs)'} />)
    expect(links).toContain('data-hbs-file="docs/guides/next.md"')
    expect(links).toContain('data-hbs-file="docs/overview.md"')
    expect(links).toContain('data-hbs-line="4-8"')
    expect(links).toContain('href="https://example.com/docs"')
    expect(links).not.toContain('data-hbs-file="docs/guides/https:')

    const aliases = renderToStaticMarkup(<ChatRichMarkdown text={'[折叠逻辑](src/MessageList.tsx:42-58) [说明](README.md:3)'} />)
    expect(aliases).toContain('data-hbs-file="src/MessageList.tsx"')
    expect(aliases).toContain('data-hbs-line="42-58"')
    expect(aliases).toContain('data-hbs-file="README.md"')

    const unconfirmed = renderToStaticMarkup(<ChatRichMarkdown text={'`README.md` `ChatMessage` `src/missing.ts`'} />)
    expect(unconfirmed).not.toContain('data-hbs-file=')
    expect(unconfirmed.match(/message__inline-code/g)).toHaveLength(3)
  })

  it('renders ChatSources chips, limit hints, local icons, delayed citation popovers, and confirmed file links', async () => {
    await mount(<ChatSourcesBar sources={sources} />)
    expect(container.querySelectorAll('.chat-source--chip')).toHaveLength(6)
    expect(container.querySelector('.chat-source--more')?.textContent).toBe('+2')
    await act(async () => container.querySelector<HTMLButtonElement>('.chat-source--more')!.click())
    expect(document.querySelectorAll('.chat-source--row')).toHaveLength(8)
    await act(async () => document.querySelectorAll<HTMLButtonElement>('.chat-source--row')[7]!.click())
    expect(document.querySelector('.chat-source-popover')).toBeNull()

    await mount(<ChatSourceRows sources={sources.slice(0, 5)} requestedMaxResults={8} effectiveMaxResults={5} />)
    expect(container.querySelector('.chat-source-limits')?.textContent).toBe('请求上限 8 条，已按搜索设置调整为 5 条')

    const hidden = projectWebSource({ url: 'https://example.org/?token=secret', title: 'Private locator' })!
    await mount(<><SiteIcon domain="example.com" favicon="https://tracker.example/icon.png" /><SiteIcon domain="local.example" favicon="data:image/png;base64,AA==" /><ChatSourcesBar sources={[hidden]} /></>)
    expect(container.querySelectorAll('img')).toHaveLength(1)
    await act(async () => container.querySelector('img')!.dispatchEvent(new Event('error')))
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.chat-source--chip')?.disabled).toBe(true)

    const text = 'A **verified** claim.\n\n[An ordinary link](https://plain.example/)'
    const citations = { schemaVersion: 1 as const, contentLength: text.length, contentFingerprint: webCitationContentFingerprint(text), citations: [{ offset: 'A **verified** claim.'.length, source: sources[0] }] }
    await mount(<ChatRichMarkdown text={text} citations={citations} />)
    const badge = container.querySelector<HTMLButtonElement>('.chat-source--citation')!
    expect(container.querySelector('p')?.textContent).toBe('A verified claim.1')
    vi.useFakeTimers()
    await act(async () => badge.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
    await act(async () => vi.advanceTimersByTime(299))
    expect(document.querySelector('.chat-source-popover')).toBeNull()
    await act(async () => vi.advanceTimersByTime(1))
    expect(document.querySelector('.chat-source-popover')?.textContent).toContain('Excerpt 0')
    await act(async () => { badge.focus(); badge.click() })
    await act(async () => vi.advanceTimersByTime(500))
    expect(document.querySelector('.chat-source-popover')).toBeNull()
    await mount(<ChatRichMarkdown text="Different text" citations={citations} />)
    expect(container.querySelector('.chat-source--citation')).toBeNull()

    const repeated = 'First. Second.\n\n`<span data-hbs-source-citation="0">fake</span>`'
    const repeatedCitations = { schemaVersion: 1 as const, contentLength: repeated.length, contentFingerprint: webCitationContentFingerprint(repeated), citations: [{ offset: 6, source: { ...sources[0], snippet: 'Evidence for first claim' } }, { offset: 14, source: { ...sources[0], snippet: 'Evidence for second claim' } }] }
    await mount(<ChatRichMarkdown text={repeated} citations={repeatedCitations} />)
    const badges = container.querySelectorAll<HTMLButtonElement>('.chat-source--citation')
    expect([...badges].map((item) => item.textContent)).toEqual(['1', '1'])
    await act(async () => badges[0]!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
    await act(async () => vi.advanceTimersByTime(300))
    expect(document.querySelector('.chat-source-popover')?.textContent).toContain('Evidence for first claim')
    expect(document.querySelector('.chat-source-popover')?.textContent).not.toContain('Evidence for second claim')
    expect(container.querySelector('code')?.textContent).toBe('<span data-hbs-source-citation="0">fake</span>')
    vi.useRealTimers()

    metadata.mockImplementation(async (source) => (source.relativePath === 'missing.ts' ? null : {}))
    await mount(<ChatRichMarkdown text={'`README.md` `missing.ts` `ChatMessage`'} />)
    expect(container.querySelectorAll('[data-hbs-file]')).toHaveLength(1)
    expect(container.querySelector('[data-hbs-file]')?.getAttribute('data-hbs-file')).toBe('README.md')
  })

  it('keeps diagnostics out of live regions, restores focus and handles incomplete turn recovery', async () => {
    const request: ProviderIncompletePresentation = { messageId: 'answer', kind: 'request', reason: 'provider_activity_interrupted', message: '[connection_reset] request disconnected', retryCheckpointId: 'checkpoint' }
    const action = () => container.querySelector<HTMLButtonElement>('.provider-incomplete__retry button')
    const diagnostic = () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!
    await act(async () => root.render(<ProviderIncompleteNotice incomplete={request} sessionId="session" canRetry />))
    expect(container.querySelector('strong')?.textContent).toBe('连接中断，回复未完成')
    expect(container.textContent).not.toContain('connection_reset')
    expect(container.textContent).toContain('可能产生额外费用')
    await act(async () => diagnostic().click())
    expect(container.querySelector('[role="dialog"] pre')?.textContent).toContain('connection_reset')
    expect(container.querySelector('[role="status"]')?.textContent).not.toContain('connection_reset')
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })))
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(diagnostic())

    for (const [message, headline] of [
      ['[google_http_429] Quota limit', '渠道暂时限流'],
      ['[provider_rpm_http_429] RPM', '每分钟请求数（RPM）已达上限'],
      ['[openai_compatible_http_401] credentials expired', '渠道身份验证失败'],
      ['Protocol reported [google_http_429] for another step', '模型请求未完成'],
    ]) {
      await act(async () => root.render(<ProviderIncompleteNotice incomplete={{ ...request, message }} sessionId="session" canRetry />))
      expect(container.querySelector('strong')?.textContent).toBe(headline)
      expect(action()?.textContent).toBe('重试本次请求')
    }

    await act(async () => root.render(<ProviderIncompleteNotice incomplete={{ ...request, kind: 'persistence', reason: 'terminal_assistant_metadata_failed' }} sessionId="session" canRetry />))
    expect(container.textContent).toContain('这一轮的记录未完整保存')
    expect(container.textContent).toContain('重新生成无法补存记录')
    expect(action()).toBeNull()

    await act(async () => root.render(<ProviderIncompleteNotice incomplete={{ kind: 'stopped', messageId: 'stop', reason: 'user_stopped' }} sessionId="session" canRetry />))
    expect(container.querySelector('[role="status"]')?.textContent).toBe('回复已停止')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(diagnostic()).toBeNull()
    expect(action()?.textContent).toBe('从中断处继续')

    let rejectRetry!: (error: Error) => void
    mocks.continueChatMessage.mockImplementationOnce(() => new Promise((_, fail) => { rejectRetry = fail }))
    await act(async () => root.render(<ProviderIncompleteNotice incomplete={request} sessionId="session" canRetry />))
    const retryBtn = action()!
    await act(async () => { retryBtn.click(); retryBtn.click() })
    expect(mocks.continueChatMessage).toHaveBeenCalledExactlyOnceWith('session', 'answer', { continuationReason: 'error_recover', waitFor: 'admission' })
    expect(retryBtn.disabled).toBe(true)
    await act(async () => rejectRetry(new Error('checkpoint no longer current')))
    expect(retryBtn.disabled).toBe(false)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('未能发起重试')
    expect(container.textContent).not.toContain('checkpoint no longer current')
    await act(async () => diagnostic().click())
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('checkpoint no longer current')

    await act(async () => root.render(<ProviderIncompleteNotice incomplete={request} sessionId="session" canRetry={false} />))
    expect(action()).toBeNull()
    await act(async () => root.render(<ProviderIncompleteNotice incomplete={{ ...request, retryCheckpointId: undefined }} sessionId="session" canRetry />))
    expect(action()?.textContent).toBe('从中断处继续')
    await act(async () => action()!.click())
    expect(mocks.continueChatMessage).toHaveBeenLastCalledWith('session', 'answer', { continuationReason: 'manual', waitFor: 'admission' })

    await act(async () => root.render(<ProviderIncompleteNotice incomplete={{ ...request, retryError: 'A provider dispatch is already active for this session.' }} sessionId="session" canRetry />))
    expect(action()?.textContent).toBe('重试本次请求')
    await act(async () => root.render(<ProviderIncompleteNotice incomplete={{ ...request, retryError: 'No longer current', continuationUnavailable: true }} sessionId="session" canRetry />))
    expect(action()).toBeNull()
  })

  it('retains original diagnostics for historical permissions and gates recovery by checkpoint and turn state', async () => {
    for (const prefix of ['hbs', 'codex']) {
      const reason = `${prefix}_permission_turn_durable_user_mismatch`
      await act(async () => root.render(<TurnErrorNotice key={prefix} error={{ source: 'bridge', code: 'ai_error', message: reason, occurredAt: 1 }} />))
      expect(container.textContent).toContain('本轮消息与已保存的记录不一致')
      expect(container.textContent).not.toContain(reason)
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
      expect(container.querySelector('[role="dialog"] pre')?.textContent).toBe(`ai_error\n${reason}`)
      expect(container.querySelector('[role="alert"]')?.textContent).not.toContain(reason)
    }
    expect(renderToStaticMarkup(<TurnErrorNotice error={{ source: 'bridge', code: 'hbs_command_approval_reviewer_denied', message: 'hbs_command_approval_reviewer_denied', occurredAt: 1 }} />)).toContain('当前操作未获批准')
    expect(renderToStaticMarkup(<TurnErrorNotice error={{ source: 'bridge', code: 'hbs_approval_reviewer_provider_failed', message: 'hbs_approval_reviewer_provider_failed', occurredAt: 1 }} />)).toContain('本轮自动审批未能完成')
    expect(renderToStaticMarkup(<TurnErrorNotice error={{ source: 'bridge', code: 'hbs_permission_profile_revision_conflict', message: 'hbs_permission_profile_revision_conflict', occurredAt: 1 }} />)).toContain('权限或工作区状态已变化')
    const plain = renderToStaticMarkup(<TurnErrorNotice error={{ source: 'bridge', code: 'provider_failed', message: 'Account quota exhausted', occurredAt: 1 }} />)
    expect(plain).toContain('<p>Account quota exhausted</p>')
    expect(plain).not.toContain('<details')
    const auth401 = renderToStaticMarkup(<TurnErrorNotice error={{ source: 'bridge', code: 'openai_compatible_http_401', message: '401 credentials expired', occurredAt: 1, messageId: 'answer' }} sessionId="session" canRetry />)
    expect(auth401).toContain('渠道身份验证失败')
    expect(auth401).toContain('检查凭据')
    expect(auth401).not.toContain('重试本次请求')
    const retryable = renderToStaticMarkup(<TurnErrorNotice error={{ source: 'bridge', code: 'openai_stream_early_eof', message: 'EOF', occurredAt: 1, messageId: 'a1', retryCheckpointId: 'cp', hasCompletedToolSteps: true }} sessionId="session-1" canRetry />)
    expect(retryable).toContain('重试本次请求')
    expect(retryable).toContain('从中断处继续')
    expect(retryable.indexOf('从中断处继续')).toBeLessThan(retryable.indexOf('重试本次请求'))
    expect(retryable.match(/可能产生额外费用/g)).toHaveLength(1)
    const unavailable = renderToStaticMarkup(<TurnErrorNotice error={{ source: 'bridge', code: 'chat_continuation_unavailable', message: 'gone', occurredAt: 1, messageId: 'e1' }} sessionId="session-1" canRetry />)
    expect(unavailable).not.toContain('重试本次请求')
    const retryFailed = renderToStaticMarkup(<TurnErrorNotice error={{ source: 'bridge', code: 'openai_stream_early_eof', message: 'EOF', occurredAt: 1, messageId: 'a1', retryError: 'busy', continuationUnavailable: true }} sessionId="session-1" canRetry />)
    expect(retryFailed).not.toContain('从中断处继续')
    expect(retryFailed).toContain('未能发起重试')
  })

  it('keeps image preparation metadata and the originals-retained notice', () => {
    const imagePreparation = { source: 'hbs', originalsRetained: true, count: 2, originalBytes: 40_000_000, sentBytes: 5_000_000 }
    const normalized = normalizeProviderMessageMetadata({ imagePreparation })
    expect(normalized?.imagePreparation).toEqual(imagePreparation)
    const imageMarkup = renderToStaticMarkup(<ImagePreparationNotice value={normalized?.imagePreparation} />)
    expect(imageMarkup).toContain('2 张图片')
    expect(imageMarkup).toContain('原图已保留')
    expect(renderToStaticMarkup(<ImagePreparationNotice value={undefined} />)).toBe('')
    expect(renderToStaticMarkup(<ImagePreparationNotice value={{ count: 1 }} />)).toBe('')
  })
})

describe('ApprovalReviewDetails, usage breakdown, and subscriber stability', () => {
  let container: HTMLDivElement
  let root: Root
  const review: HbsApprovalReviewDisplay = {
    requestId: 'review-1', state: 'incomplete', incomplete: 'timed_out', rationale: '',
    diagnostics: {
      provider: 'xai', model: 'grok-4.7', reasoningEffort: 'low', attempt: 2, stage: 'sampling',
      elapsedMs: 90_000, stageMs: { preparing: 200, sampling: 89_000, investigating: 800, finalizing: 0 }, modelSteps: 3, toolCalls: 1,
    },
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const action = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!
  const dismiss = async () => act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  const detail = (name: string) => [...container.querySelectorAll('[role="dialog"] dt')]
    .find(node => node.textContent === name)?.nextElementSibling?.textContent

  it('keeps review stages behind the elapsed time and updates open details in both locales', async () => {
    await ensureLocaleMessagesLoaded('en-US')
    let onSettingsChanged: ((event: { values: { localePreference: string } }) => void) | undefined
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      onSettingsChanged: (listener: typeof onSettingsChanged) => { onSettingsChanged = listener; return () => {} },
    })

    await act(async () => root.render(<I18nProvider><ApprovalReviewStep review={review} title="Read page" /></I18nProvider>))
    expect(container.querySelector('dl')).toBeNull()
    expect(container.textContent).not.toContain('grok-4.7')
    await act(async () => (container.querySelector('[role="button"]') as HTMLElement).click())
    await vi.waitFor(async () => {
      await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)) })
      expect(container.querySelector('dl')).not.toBeNull()
    })
    const details = container.querySelector('dl')!
    expect(details.getAttribute('aria-label')).toBe('审批诊断')
    expect([...details.querySelectorAll('dt')].map(node => node.textContent)).toEqual(['审批模型', '审批耗时', '审批尝试'])
    expect(details.textContent).toContain('90.0 秒')
    expect(details.textContent).not.toContain('尚未观察到模型输出')
    const elapsed = action('审批耗时 · 90.0 秒')
    await act(async () => elapsed.click())
    expect(detail('审批采样')).toBe('89.0 秒')
    expect(detail('审批收尾')).toBe('0.0 秒')
    expect(detail('私有工具调用')).toBe('1')
    expect(detail('模型步骤')).toBe('3')
    expect(details.textContent).toContain('尚未观察到模型输出')

    await act(async () => onSettingsChanged?.({ values: { localePreference: 'en-US' } }))
    expect(detail('Model sampling')).toBe('89.0 s')
    expect(container.textContent).toContain('No model output observed')
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/u)
    await dismiss()
    expect(document.activeElement).toBe(elapsed)
    expect([...details.querySelectorAll('dt')].map(node => node.textContent)).toEqual(['Model', 'Elapsed', 'Attempts'])
    expect(container.querySelector('[role="button"]')?.getAttribute('aria-expanded')).toBe('true')
  })

  const withUsage: HbsApprovalReviewDisplay = {
    ...review, state: 'allowed', requestId: 'abcd-approval-review-ef01',
    diagnostics: {
      ...review.diagnostics!,
      modelUsage: [
        { modelRequestId: 'sample-1', attempt: 1, provider: 'xai', model: 'grok-4.7', phase: 'sampling', final: false, tokens: { inputTokens: 100, cachedInputTokens: 80 } },
        { modelRequestId: 'sample-1', attempt: 1, provider: 'xai', model: 'grok-4.7', phase: 'sampling', final: true, tokens: { inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 40, totalTokens: 150 } },
        { modelRequestId: 'sample-2', attempt: 2, provider: 'xai', model: 'grok-4.7', phase: 'finalizing', final: true, tokens: { inputTokens: 200, cachedInputTokens: 180, outputTokens: 30, reasoningOutputTokens: 20, totalTokens: 230 } },
      ],
    },
  }
  const event = { sessionId: 'session', revision: 2, review: withUsage, providerToolCallRef: { schemaVersion: 1 as const, authority: 'host-provider-transcript' as const, protocol: 'openai-compatible' as const, transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 1, toolCallId: 'call-1' } }

  it('opens reconciled totals and individual model requests, with separate copy actions for both IDs', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const getApprovalReviews = vi.fn().mockResolvedValue([event, event])
    vi.stubGlobal('workbench', { getApprovalReviews })
    await act(async () => root.render(<ApprovalReviewProvider sessionId="session" messages={[]} live={false}><ApprovalReviewUsageDetails review={withUsage} /></ApprovalReviewProvider>))
    expect(getApprovalReviews).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('380 Token')
    expect(container.textContent).toContain('本会话审批合计 · 380 Token')
    expect(container.textContent).not.toContain('缓存写入')
    expect(container.textContent).not.toContain(withUsage.requestId)
    await act(async () => action('复制审批请求 ID').click())
    expect(writeText).toHaveBeenLastCalledWith(withUsage.requestId)
    await act(async () => action('审批请求 ID · abcd…ef01').click())
    expect(container.querySelector('[role="dialog"] code')?.textContent).toBe(withUsage.requestId)
    await dismiss()

    const requests = action('模型请求明细（2）')
    await act(async () => requests.click())
    expect(detail('缓存输入')).toBe('260')
    expect(detail('缓存写入')).toBe('未知')
    expect(detail('推理输出')).toBe('60')
    expect(detail('总用量')).toBe('380')
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="选择模型请求"]')!
    expect([...select.options].map(item => item.value)).toEqual(['', 'sample-1', 'sample-2'])
    for (const [id, cached] of [['sample-1', '80'], ['sample-2', '180']]) {
      await act(async () => {
        select.value = id
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(detail('缓存输入')).toBe(cached)
      expect(container.querySelector('[role="dialog"] code')?.textContent).toBe(id)
      await act(async () => action('复制模型请求 ID').click())
      expect(writeText).toHaveBeenLastCalledWith(id)
    }
    await dismiss()
    expect(document.activeElement).toBe(requests)
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(getApprovalReviews).toHaveBeenCalledOnce()
  })

  it('keeps unknown, partial and zero approval token reports distinct', async () => {
    vi.stubGlobal('workbench', undefined)
    await act(async () => root.render(<ApprovalReviewUsageDetails review={review} />))
    expect(container.textContent).toContain('用量未报告')
    expect(container.textContent).not.toContain('次请求')
    await act(async () => root.render(<ApprovalReviewUsageDetails review={{ ...review, diagnostics: { ...review.diagnostics!, modelUsage: [{ modelRequestId: 'partial', attempt: 1, provider: 'xai', phase: 'sampling', tokens: { inputTokens: 30 }, final: false }] } }} />))
    expect(container.textContent).toContain('总用量未报告')
    await act(async () => action('模型请求明细（1）').click())
    expect(container.querySelector('select')).toBeNull()
    expect(detail('输入')).toBe('30（已报告部分）')
    expect(detail('输出')).toBe('未知')
    expect(detail('总用量')).toBe('未知')
    await dismiss()
    const zero = { modelRequestId: 'zero', attempt: 1, provider: 'xai', phase: 'sampling' as const, tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, final: true }
    await act(async () => root.render(<ApprovalReviewUsageDetails review={{ ...review, diagnostics: { ...review.diagnostics!, modelUsage: [zero] } }} />))
    expect(container.textContent).toContain('0 Token')
    expect(container.textContent).not.toContain('已报告部分')
    await act(async () => root.render(<ApprovalReviewUsageDetails review={{ ...review, diagnostics: { ...review.diagnostics!, modelUsage: [zero, { ...zero, modelRequestId: 'missing', tokens: {} }] } }} />))
    expect(container.textContent).toContain('0 Token（已报告部分）')
  })

  it('keeps historical lookups stable during unrelated activity', async () => {
    vi.stubGlobal('workbench', undefined)
    const observed = vi.fn()
    const HistoryCard = memo(function HistoryCard() { observed(useApprovalReviewLookup()); return null })
    const meta = { hbsApprovalReviews: [{ ...event, review }] }
    const draw = (content: string) => act(async () => root.render(<ApprovalReviewProvider sessionId="session" live={false} messages={[{ id: 'assistant', role: 'assistant', timestamp: 1, content, meta }]}><HistoryCard /></ApprovalReviewProvider>))
    await draw('')
    const lookup = observed.mock.calls[0]![0]
    expect(lookup({ id: 'call-1', providerToolCallRef: event.providerToolCallRef })?.requestId).toBe(review.requestId)
    for (let i = 1; i <= 10; i++) await draw('x'.repeat(i))
    expect(observed.mock.calls.map(call => call[0])).toEqual([lookup])
    await act(async () => root.render(<ApprovalReviewProvider sessionId="session" live={false} messages={[{ id: 'assistant', role: 'assistant', timestamp: 1, content: '', meta: { hbsApprovalReviews: [] } }]}><HistoryCard /></ApprovalReviewProvider>))
    expect(observed).toHaveBeenCalledTimes(2)
    expect(observed.mock.lastCall![0]({ id: 'call-1', providerToolCallRef: event.providerToolCallRef })).toBeUndefined()
  })
})
