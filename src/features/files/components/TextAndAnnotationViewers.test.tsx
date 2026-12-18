// SPDX-License-Identifier: MPL-2.0
import { act, useState, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentAnnotationRecord } from '@shared/documents/documentAnnotations'
import type { FileAnnotationMutation, FileAnnotationSummary } from '@shared/workspace/fileAnnotations'
import type { WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { AnnotationComposer } from '@/components/content/AnnotationComposer'
import { receiveComposerInsertions } from '@/features/chat/composer/composerInsertion'
import { createWorkspaceFileResource } from '@/features/files/fileOpenRegistry'
import { resolveSessionFileWorkspaces } from '@/features/files/fileWorkspace'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { CodeViewer } from './CodeViewer'
import { FileInfoPanel } from './FileInfoPanel'
import { FileSelectionToolbar } from './FileSelectionToolbar'
import { DEFAULT_LARGE_TEXT_SEARCH_MAX_MATCHES, LargeTextFileViewer } from './LargeTextFileViewer'
import { SvgFileViewer } from './SvgFileViewer'
import { useFileAnnotations } from './useFileAnnotations'

describe('conversation file roots', () => {
  const main = { id: 'main', name: 'Project', path: 'F:/project', branch: 'main', isGitRepo: true }
  const reference = { id: 'ref', name: 'Reference', path: 'F:/reference', branch: 'main' }
  const unrelated = { id: 'other', name: 'DiffTest', path: 'F:/DiffTest', branch: 'main' }
  const session = { id: 'chat', title: 'Chat', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: { preferredWorkspaceId: main.id, preferredWorkspacePath: main.path, preferredWorkspaceCollectionId: 'project' } }
  const collections = [{ id: 'project', name: 'Project', workspaceIds: ['main', 'ref'] }]
  const state = { ...initialState, currentSessionId: session.id, sessions: [session], currentWorkspace: unrelated, workspaces: [main, reference, unrelated] }

  it('uses the associated group and excludes globally registered test workspaces', () => {
    expect(resolveSessionFileWorkspaces(state, collections)).toEqual([main, reference])
  })

  it('keeps a legacy single-root chat bound to its own workspace', () => {
    expect(resolveSessionFileWorkspaces({ ...state, sessions: [{ ...session, metadata: { preferredWorkspaceId: main.id } }] }, collections)).toEqual([main])
  })

  it('replaces the primary root with this session’s worktree and retains its associated directories', () => {
    const worktree = { ...main, id: 'worktree', path: 'F:/worktree', kind: 'worktree' as const, baseWorkspaceId: main.id, basePath: main.path, sessionId: session.id }
    expect(resolveSessionFileWorkspaces({ ...state, useWorktree: true, execEnvironment: 'local', sessionWorktrees: { chat: worktree } }, collections)).toEqual([worktree, reference])
  })

  it('uses a new chat’s selected group without inserting the global workspace', () => {
    expect(resolveSessionFileWorkspaces({ ...state, currentSessionId: null, sessions: [], preferredWorkspaceCollectionId: 'project' }, collections)).toEqual([main, reference])
  })
})

describe('File reading and reference modes', () => {
  const original = '# Reading\n\nAn original paragraph.\n\n```ts\nconst answer = 42\n```\n'
  function EditableViewer(props: Partial<ComponentProps<typeof CodeViewer>>) {
    const [content, setContent] = useState(original)
    return <CodeViewer filePath="docs/reading.md" fileKind="markdown" fileContent={content} workspacePath="F:/source" editable resourceKey="F:/source:docs/reading.md" onChange={(change) => setContent(change.content)} {...props} />
  }

  let root: Root, container: HTMLDivElement, stop: () => void
  const diff = vi.fn(), copy = vi.fn(), read = vi.fn(), inserted = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); useWorkbenchStore.setState(initialState)
    diff.mockReset().mockResolvedValue({ path: 'docs/reading.md', diffText: '', cacheKey: 'empty', lineCount: 0, isLargeDiff: false }); copy.mockReset().mockResolvedValue(undefined); read.mockReset(); inserted.mockReset()
    Object.defineProperty(window, 'workbench', { configurable: true, value: { getWorkspaceFileDiff: diff, readWorkspaceFile: read } })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container); stop = receiveComposerInsertions(inserted)
  })

  afterEach(() => { act(() => root.unmount()); container.remove(); stop(); useWorkbenchStore.setState(initialState); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  const render = (props: Partial<ComponentProps<typeof CodeViewer>> = {}) => act(async () => root.render(<MemoryRouter><EditableViewer {...props} /></MemoryRouter>))
  const click = (label: string) => act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === label || button.getAttribute('aria-label') === label)!.click())

  it('starts Markdown in preview and keeps the same source editor and draft through preview/diff switches', async () => {
    diff.mockResolvedValue({ path: 'docs/reading.md', diffText: 'diff --git a/docs/reading.md b/docs/reading.md\n--- a/docs/reading.md\n+++ b/docs/reading.md\n@@ -1 +1 @@\n-old line\n+new line\n', cacheKey: 'changed', lineCount: 6, isLargeDiff: false })
    await render()
    expect(container.querySelector('article h1')?.textContent).toBe('Reading'); expect(container.querySelector('textarea')).toBeNull()
    expect(container.querySelectorAll('.code-viewer__header')).toHaveLength(1)
    await click('源码')
    const editor = container.querySelector('textarea')!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '# Edited draft\n'); editor.dispatchEvent(new Event('input', { bubbles: true })) })
    await click('预览'); expect(container.querySelector('article h1')?.textContent).toBe('Edited draft')
    expect(container.querySelector('textarea')).toBe(editor)
    await click('切换文件变更'); expect(container.textContent).toContain('new line')
    expect(container.querySelectorAll('.code-viewer__header')).toHaveLength(1)
    await click('源码'); expect(container.querySelector('textarea')).toBe(editor); expect(editor.value).toBe('# Edited draft\n')
    await click('复制文件内容'); expect(copy).toHaveBeenCalledWith('# Edited draft\n')
    expect(diff).toHaveBeenCalledWith('F:/source', 'docs/reading.md', null)
  })

  it('shows no file-change toggle for an unchanged file and reads local Markdown images from its source workspace', async () => {
    read.mockResolvedValue({ mimeType: 'image/png', previewContentBase64: 'aGVsbG8=' })
    await render({ fileContent: '# Image\n\n![Figure](../assets/figure.png)\n\n![Remote](https://example.com/remote.png)' })
    expect(container.querySelector('[aria-label="切换文件变更"]')).toBeNull()
    expect(read).toHaveBeenCalledTimes(1); expect(read).toHaveBeenCalledWith('F:/source', 'assets/figure.png', undefined)
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=')
  })

  it('quotes the complete selected original against its own workspace and cancels the selection without sending', async () => {
    const complete = `  selected\r\n${'long '.repeat(3000)}\r\n`
    const done = vi.fn()
    await act(async () => root.render(<MemoryRouter><FileSelectionToolbar selection={{ text: complete, startLine: 4, endLine: 6, rect: { left: 10, right: 90, top: 10, bottom: 30 } }} workspacePath="F:/original" relativePath="docs/a.md" onComplete={done} /></MemoryRouter>))
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === '添加到对话')!.click())
    expect(inserted).toHaveBeenCalledWith({ kind: 'quote', quote: { sourceRole: 'user', scope: 'selection', text: complete, sourceLabel: 'a.md', source: { workspacePath: 'F:/original', relativePath: 'docs/a.md', startLine: 4, endLine: 6 } } })
    expect(done).toHaveBeenCalledOnce()
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(done).toHaveBeenCalledTimes(2); expect(inserted).toHaveBeenCalledOnce()
  })

  it('uses the target conversation skill catalog while retaining a foreign file selection source', async () => {
    const catalog = vi.fn(async () => ({ roots: { profileRoot: 'F:/profile', workspaceRoot: 'F:/chat/.hongbaoshu' }, errors: [], assets: [{ scope: 'workspace', kind: 'skill', manifestPath: 'F:/chat/.hongbaoshu/skills/review/skill.json', asset: { id: 'review', kind: 'skill', name: '审阅选区', enabled: true, slots: ['files.selection'], tags: [] } }] }))
    Object.defineProperty(window, 'workbench', { configurable: true, value: { listAssetManifests: catalog } })
    useWorkbenchStore.setState({ currentWorkspace: { id: 'chat-workspace', name: 'Chat workspace', path: 'F:/chat', branch: 'main' }, currentSessionId: null })
    await act(async () => root.render(<MemoryRouter><FileSelectionToolbar selection={{ text: '  Foreign original\r\n', rect: { left: 10, right: 90, top: 10, bottom: 30 } }} workspacePath="F:/original" relativePath="docs/a.md" onComplete={() => undefined} /></MemoryRouter>))
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="文件选区技能"]')!.click())
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('.skill-presentation-popup button')].find((button) => button.textContent === '审阅选区')!.click())
    expect(catalog).toHaveBeenCalledWith({ kinds: ['skill'], workspacePath: 'F:/chat', sessionId: null })
    expect(inserted.mock.calls.map(([item]) => item.kind)).toEqual(['quote', 'skill'])
    expect(inserted.mock.calls[0][0].quote).toMatchObject({ text: '  Foreign original\r\n', source: { workspacePath: 'F:/original', relativePath: 'docs/a.md' } })
    expect(inserted.mock.calls[1][0]).toEqual({ kind: 'skill', skillId: 'review', scope: 'workspace' })
    expect(useWorkbenchStore.getState().currentWorkspace?.path).toBe('F:/chat')
  })
})

describe('File annotation UI', () => {
  const selection = { text: '  原文\r\n    keep indentation\r\n', startLine: 3, endLine: 4, rect: { left: 12, right: 100, top: 30, bottom: 52 } }
  const annotation = (id = 'ann-a', note = '用户评论'): DocumentAnnotationRecord => ({ id, documentPath: 'notes/file.md', quote: selection.text, note, sourceLabel: 'file.md', selection: { startLine: 3, endLine: 4 }, agentMode: 'on-demand', visibility: 'visible', createdAt: '2026-09-07T12:00:00.000Z', updatedAt: '2026-09-07T12:00:00.000Z' })
  const summary = (record: DocumentAnnotationRecord): FileAnnotationSummary => ({ id: record.id, quotePreview: record.quote.slice(0, 80), notePreview: record.note.slice(0, 80), createdAt: record.createdAt, updatedAt: record.updatedAt, selection: record.selection, resolved: Boolean(record.resolved), attachmentCount: record.attachments?.length ?? 0, replyCount: record.replies?.length ?? 0 })

  function Harness(props: Partial<Parameters<typeof useFileAnnotations>[0]>) {
    const state = useFileAnnotations({ workspacePath: 'F:/original', relativePath: 'notes/file.md', operationContext: null, file: null, visible: true, ...props })
    return <div className="file-viewer-host">{state.headerActions}<button onClick={() => state.annotate?.(selection)}>选择并批注</button>{state.overlay}</div>
  }

  let container: HTMLDivElement
  let root: Root
  let stop: () => void
  const insert = vi.fn(), list = vi.fn(), read = vi.fn(), mutate = vi.fn(), readAttachment = vi.fn()
  const render = (props: ComponentProps<typeof Harness> = {}) => act(async () => root.render(<MemoryRouter><Harness {...props} /></MemoryRouter>))
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((item) => !item.closest('[hidden]') && (item.textContent === label || item.getAttribute('aria-label') === label))!
  const click = (label: string) => act(async () => button(label).click())
  const write = async (text: string) => act(async () => {
    const textarea = container.querySelector<HTMLTextAreaElement>('aside:not([hidden]) textarea')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, text)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkbenchStore.setState(initialState)
    list.mockReset().mockResolvedValue({ items: [], nextCursor: null }); read.mockReset().mockResolvedValue(annotation()); readAttachment.mockReset().mockResolvedValue({ type: 'image', name: 'proof.png', mimeType: 'image/png', content: 'aGVsbG8=' })
    mutate.mockReset().mockImplementation(async ({ mutation }: { mutation: FileAnnotationMutation }) => {
      const record = { ...annotation(), ...('note' in mutation ? { note: mutation.note } : {}), ...('quote' in mutation ? { quote: mutation.quote } : {}) }
      list.mockResolvedValue({ items: [summary(record)], nextCursor: null })
      return { annotation: mutation.action === 'delete' ? null : record, changedAnnotationId: record.id }
    })
    Object.defineProperty(window, 'workbench', { configurable: true, value: { listWorkspaceFileAnnotations: list, readWorkspaceFileAnnotation: read, mutateWorkspaceFileAnnotations: mutate, readWorkspaceFileAnnotationAttachment: readAttachment } })
    insert.mockReset(); stop = receiveComposerInsertions(insert, { scope: 'main', sessionId: initialState.currentSessionId })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(() => { act(() => root.unmount()); container.remove(); stop(); useWorkbenchStore.setState(initialState); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('keeps the selection and annotation exact, saves only on Enter, and inserts only on the separate Chat action', async () => {
    await render(); await click('选择并批注'); await write('  我的意见\r\n  preserve spacing  ')
    expect(mutate).not.toHaveBeenCalled(); expect(insert).not.toHaveBeenCalled()
    await act(async () => container.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(mutate).toHaveBeenCalledWith({ folderPath: 'F:/original', relativePath: 'notes/file.md', context: null, mutation: { action: 'create', quote: selection.text, note: '  我的意见\n  preserve spacing  ', sourceLabel: undefined, selection: { startLine: 3, endLine: 4 }, attachments: [] } })
    expect(insert).not.toHaveBeenCalled()
    await click('添加此批注到对话')
    expect(insert).toHaveBeenCalledWith({ kind: 'quote', quote: expect.objectContaining({ text: selection.text, annotation: { id: 'ann-a', note: '  我的意见\n  preserve spacing  ' }, source: { workspacePath: 'F:/original', relativePath: 'notes/file.md', startLine: 3, endLine: 4 } }) })
  })

  it('writes a note on a large PDF without capturing or attaching its original', async () => {
    const capture = vi.fn().mockRejectedValue(new Error('chat_user_turn_file_bytes_exceeded'))
    Object.assign(window.workbench, { captureChatFileAttachment: capture })
    await render({ relativePath: 'notes/large.pdf', file: {
      path: 'notes/large.pdf', absolutePath: 'F:/original/notes/large.pdf', kind: 'pdf', mimeType: 'application/pdf', extension: '.pdf',
      content: '', byteLength: 50 * 1024 * 1024, encoding: '', encodingConfidence: 'certain', encodingSource: 'empty',
      isText: false, isPreviewable: true, readMode: 'metadata', openKind: 'pdf',
    } })
    await click('文件批注')
    await click('批注此文件')
    await write('Review page 52')
    await click('保存批注')
    expect(capture).not.toHaveBeenCalled()
    expect(mutate).toHaveBeenCalledWith({
      folderPath: 'F:/original', relativePath: 'notes/large.pdf', context: null,
      mutation: { action: 'create', quote: '', note: 'Review page 52', sourceLabel: 'large.pdf', attachments: [] },
    })
  })

  it('discards a pasted image and unsaved comment on Escape without persistence or Chat insertion', async () => {
    await render(); await click('选择并批注'); await write('unsent comment')
    await act(async () => {
      const textarea = container.querySelector('textarea')!
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['original bytes'], 'proof.png', { type: 'image/png' })], getData: () => '' } })
      textarea.dispatchEvent(paste)
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(container.querySelector('.annotation-attachment')?.textContent).toContain('proof.png')
    await act(async () => container.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(container.querySelector('textarea')).toBeNull(); expect(mutate).not.toHaveBeenCalled(); expect(insert).not.toHaveBeenCalled()
  })

  it('retains unsaved drafts across files and prevents late source reads from opening on a different workspace', async () => {
    await render(); await click('选择并批注'); await write('A draft')
    await render({ workspacePath: 'F:/other' }); await click('选择并批注'); await write('B draft')
    await render()
    expect(container.querySelector<HTMLTextAreaElement>('aside:not([hidden]) textarea')!.value).toBe('A draft')
    await click('取消')
    let finish: (record: DocumentAnnotationRecord) => void = () => undefined
    read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await render({ requestedAnnotationId: 'ann-a', navigationToken: 1 })
    await render({ workspacePath: 'F:/other', requestedAnnotationId: undefined })
    await act(async () => finish(annotation()))
    expect(container.querySelector('aside:not([hidden]) .annotation-thread')).toBeNull()
    expect(container.querySelector<HTMLTextAreaElement>('aside:not([hidden]) textarea')!.value).toBe('B draft')
  })

  it('associates pasted, dropped and picked original files with the saved annotation', async () => {
    const stageOriginal = vi.fn(async (_target: unknown, file: File) => ({ id: file.name + '-draft', name: file.name, type: 'file', byteLength: file.size }))
    const draftCommand = vi.fn().mockResolvedValue(null)
    Object.assign(window.workbench, { stageWorkspaceFileAnnotationAttachment: stageOriginal, workspaceFileAnnotationAttachmentDraft: draftCommand })
    const picked = new File(['picked bytes'], 'picked.csv', { type: 'text/csv' })
    Object.defineProperty(picked, 'size', { value: 43 * 1024 * 1024 })
    await render(); await click('选择并批注'); await write('Comment with evidence')
    await act(async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['image bytes'], 'pasted.png', { type: 'image/png' })], getData: () => '' } })
      container.querySelector('textarea')!.dispatchEvent(paste)
      const drop = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(drop, 'dataTransfer', { value: { files: [new File(['drop bytes'], 'dropped.txt', { type: 'text/plain' })] } })
      container.querySelector('form')!.dispatchEvent(drop)
      const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!
      Object.defineProperty(picker, 'files', { configurable: true, value: [picked] })
      picker.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(mutate).not.toHaveBeenCalled()
    expect(stageOriginal).not.toHaveBeenCalled()
    await click('保存批注')
    const submitted = mutate.mock.calls[0][0].mutation
    expect(submitted.note).toBe('Comment with evidence')
    expect(submitted.attachments).toEqual([])
    expect(submitted.attachmentDraftIds).toEqual(['pasted.png-draft', 'dropped.txt-draft', 'picked.csv-draft'])
    expect(stageOriginal).toHaveBeenNthCalledWith(3, { folderPath: 'F:/original', relativePath: 'notes/file.md', context: null }, picked)
    expect(draftCommand.mock.calls.map(([command]) => command.action)).toEqual(['discard', 'discard', 'discard'])
    expect(insert).not.toHaveBeenCalled()
  })

  it('reports a missing return target without creating a replacement annotation', async () => {
    read.mockRejectedValue(new Error('file_annotation_not_found'))
    await render({ requestedAnnotationId: 'missing-annotation', navigationToken: 1 })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('找不到这条批注')
    expect(container.querySelector('.annotation-thread')).toBeNull(); expect(mutate).not.toHaveBeenCalled(); expect(insert).not.toHaveBeenCalled()
  })

  it('opens a returned annotation id and walks every summary page before staging original attachments once', async () => {
    const attachment = { id: 'image-1', blobId: 'a'.repeat(64), type: 'image' as const, name: 'proof.png', mimeType: 'image/png', byteLength: 5 }
    const a = { ...annotation('ann-a'), attachments: [attachment] }
    const b = { ...annotation('ann-b', 'Second comment'), attachments: [{ ...attachment, id: 'image-2' }] }
    list.mockImplementation(async ({ cursor }) => cursor ? { items: [summary(b)], nextCursor: null } : { items: [summary(a)], nextCursor: 'page-2' })
    read.mockImplementation(async ({ annotationId }) => annotationId === 'ann-a' ? a : b)
    await render({ requestedAnnotationId: 'ann-b', navigationToken: 1 })
    expect(read).toHaveBeenCalledWith({ folderPath: 'F:/original', relativePath: 'notes/file.md', context: null, annotationId: 'ann-b' })
    expect(container.textContent).toContain('Second comment')
    await click('汇总批注到对话')
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'page-2' }))
    expect(insert.mock.calls.map(([item]) => item.kind)).toEqual(['quote', 'quote', 'attachment'])
    expect(insert.mock.calls[2][0].attachment).toMatchObject({ content: 'aGVsbG8=', annotationIds: ['ann-a', 'ann-b'] })
    expect(mutate).not.toHaveBeenCalled()
  })

  it('publishes quotes immediately and keeps healthy attachments when another original cannot be read', async () => {
    const missing = { ...annotation(), attachments: [{ id: 'missing-file', blobId: 'a'.repeat(64), type: 'file' as const, name: 'missing.txt', byteLength: 5 }] }
    const healthy = { ...annotation('ann-b'), attachments: [{ id: 'healthy-file', blobId: 'b'.repeat(64), type: 'file' as const, name: 'healthy.txt', byteLength: 5 }] }
    let fail!: (error: Error) => void
    list.mockResolvedValue({ items: [summary(missing), summary(healthy)], nextCursor: null })
    read.mockImplementation(async ({ annotationId }) => annotationId === missing.id ? missing : healthy)
    readAttachment.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject })).mockResolvedValueOnce({ type: 'file', name: 'healthy.txt', content: 'aGVsbG8=' })
    await render(); await click('汇总批注到对话')
    expect(insert.mock.calls.map(([item]) => item.kind)).toEqual(['quote', 'quote'])
    await act(async () => fail(new Error('原始附件已不可读')))
    expect(insert.mock.calls.map(([item]) => item.kind)).toEqual(['quote', 'quote', 'attachment'])
    expect(insert.mock.calls[2][0]).toMatchObject({ attachment: { name: 'healthy.txt', annotationIds: ['ann-b'] } })
    expect(useWorkbenchStore.getState().toasts).toContainEqual(expect.objectContaining({ type: 'warning', message: expect.stringContaining('missing.txt：原始附件已不可读') }))
  })

  it('discloses skipped index rows without blocking later pages or staging healthy annotations', async () => {
    const valid = annotation('ann-b', 'Remaining annotation')
    list.mockImplementation(async ({ cursor }) => cursor ? { items: [summary(valid)], nextCursor: null, skippedEntries: 1 } : { items: [], nextCursor: 'remaining', skippedEntries: 2 })
    read.mockResolvedValue(valid)
    await render(); await click('文件批注')
    expect(container.querySelector('[role="status"]')?.textContent).toContain('2 项文件批注未能读取')
    await click('加载更多批注')
    expect(container.querySelector('[role="status"]')?.textContent).toContain('3 项文件批注未能读取')
    expect(container.textContent).toContain('Remaining annotation')
    await click('汇总批注到对话')
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'quote', quote: expect.objectContaining({ annotation: { id: 'ann-b', note: 'Remaining annotation' } }) }))
  })

  it('skips a hash-damaged body only in the bulk action and counts it with skipped indexes', async () => {
    const damaged = annotation('damaged', 'Unreadable body'), healthy = annotation('healthy', 'Readable body')
    list.mockResolvedValue({ items: [summary(damaged), summary(healthy)], nextCursor: null, skippedEntries: 1 })
    read.mockImplementation(async ({ annotationId }) => {
      if (annotationId === damaged.id) throw new Error("Error invoking remote method 'workspace:file-annotations:read': Error: file_annotation_body_changed")
      return healthy
    })
    await render({ requestedAnnotationId: damaged.id, navigationToken: 1 })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('批注原文已变化')
    expect(insert).not.toHaveBeenCalled()
    await click('汇总批注到对话')
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'quote', quote: expect.objectContaining({ annotation: { id: 'healthy', note: 'Readable body' } }) }))
    expect(useWorkbenchStore.getState().toasts).toContainEqual(expect.objectContaining({ type: 'warning', message: expect.stringContaining('2 项文件批注未能读取') }))
    expect(mutate).not.toHaveBeenCalled()
  })

  it('prefers local file capture over FileReader.readAsDataURL and accepts >40MB attachments when localAttachments is false', async () => {
    const captureSelectedChatFile = vi.fn(async (file: File) => ({
      type: 'file' as const,
      name: file.name,
      content: 'preview-head',
      mimeType: file.type,
      storedFile: { id: 'a'.repeat(32), byteLength: file.size, sha256: `sha256:${'b'.repeat(64)}` as const },
    }))
    Object.assign(window.workbench, { captureSelectedChatFile })
    const readAsDataURLSpy = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    const onSave = vi.fn().mockResolvedValue(undefined)
    const largeArchive = new File(['local'], 'dataset.zip', { type: 'application/zip' })
    Object.defineProperty(largeArchive, 'size', { value: 55 * 1024 * 1024 })

    await act(async () => {
      root.render(<AnnotationComposer initialNote="Attach 55MB archive" onSave={onSave} onCancel={() => undefined} />)
    })

    await act(async () => {
      const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!
      Object.defineProperty(picker, 'files', { configurable: true, value: [largeArchive] })
      picker.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(captureSelectedChatFile).toHaveBeenCalledWith(largeArchive)
    expect(readAsDataURLSpy).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')).toBeNull()

    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      note: 'Attach 55MB archive',
      attachments: [expect.objectContaining({
        name: 'dataset.zip',
        storedFile: expect.objectContaining({ byteLength: 55 * 1024 * 1024 }),
      })],
    }))
  })
})

describe('LargeTextFileViewer search match limit and wrap toggle', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('requests up to 10,000 matches by default instead of truncating at 100', async () => {
    const readWorkspaceTextWindow = vi.fn().mockResolvedValue({
      path: 'huge.log', absolutePath: 'F:/workspace/huge.log', content: 'line 1\nline 2', byteLength: 1024,
      windowByteLength: 13, extension: '.log', mimeType: 'text/plain', encoding: 'utf-8', encodingConfidence: 'certain',
      encodingSource: 'utf8', startLine: 1, endLine: 2, requestedStartLine: 1, maxLines: 1200, totalLines: 2,
      hasPrevious: false, hasNext: false,
    })
    const searchWorkspaceTextFile = vi.fn().mockResolvedValue({
      path: 'huge.log', absolutePath: 'F:/workspace/huge.log', query: 'ERROR', byteLength: 1024,
      extension: '.log', mimeType: 'text/plain', encoding: 'utf-8', encodingConfidence: 'certain', encodingSource: 'utf8',
      matches: [], maxMatches: DEFAULT_LARGE_TEXT_SEARCH_MAX_MATCHES, limited: false, totalLinesScanned: 2,
    })
    Object.defineProperty(window, 'workbench', { configurable: true, value: { readWorkspaceTextWindow, searchWorkspaceTextFile } })

    const file = createWorkspaceFileResource({
      path: 'huge.log', absolutePath: 'F:/workspace/huge.log', kind: 'text', mimeType: 'text/plain', extension: '.log',
      content: '', byteLength: 10 * 1024 * 1024, encoding: 'utf-8', encodingConfidence: 'certain', encodingSource: 'utf8',
      isText: true, isPreviewable: true, readMode: 'metadata',
    })

    await act(async () => {
      root.render(<I18nProvider><LargeTextFileViewer file={file} workspacePath="F:/workspace" /></I18nProvider>)
    })

    const searchInput = container.querySelector<HTMLInputElement>('.large-text-viewer__search-input')
    const searchForm = container.querySelector<HTMLFormElement>('.large-text-viewer__search-form')
    expect(searchInput).not.toBeNull()
    expect(searchForm).not.toBeNull()

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'ERROR')
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      searchForm!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(searchWorkspaceTextFile).toHaveBeenCalledWith('F:/workspace', 'huge.log', 'ERROR', { maxMatches: 10_000 })
  })

  it('defaults prose .txt files to wrapped and provides an accessible word-wrap toggle button', async () => {
    window.localStorage.clear()
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        readWorkspaceTextWindow: vi.fn().mockResolvedValue({
          path: 'novel.txt', absolutePath: 'F:/workspace/novel.txt', content: '第一章 长段落测试文本',
          byteLength: 10 * 1024 * 1024, windowByteLength: 30, extension: '.txt', mimeType: 'text/plain',
          encoding: 'utf-8', encodingConfidence: 'certain', encodingSource: 'utf8', startLine: 1, endLine: 1,
          requestedStartLine: 1, maxLines: 1200, totalLines: 1, hasPrevious: false, hasNext: false,
        }),
      },
    })

    const file = createWorkspaceFileResource({
      path: 'novel.txt', absolutePath: 'F:/workspace/novel.txt', kind: 'text', mimeType: 'text/plain', extension: '.txt',
      content: '', byteLength: 10 * 1024 * 1024, encoding: 'utf-8', encodingConfidence: 'certain', encodingSource: 'utf8',
      isText: true, isPreviewable: true, readMode: 'metadata',
    })

    await act(async () => {
      root.render(<I18nProvider><LargeTextFileViewer file={file} workspacePath="F:/workspace" /></I18nProvider>)
    })

    const wrapBtn = container.querySelector<HTMLButtonElement>('button[aria-pressed]')
    const codeRegion = container.querySelector<HTMLElement>('.large-text-viewer__code')
    expect(wrapBtn).not.toBeNull()
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('true')
    expect(codeRegion?.dataset.wrap).toBe('true')

    await act(async () => { wrapBtn!.click() })
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(codeRegion?.dataset.wrap).toBe('false')
  })
})

describe('FileInfoPanel and SvgFileViewer static preview presentation', () => {
  const opaquePreviewUrl = 'hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503'

  function createImageFile(overrides: Partial<WorkspaceFileResource> = {}): WorkspaceFileResource {
    return {
      path: 'asset.png', absolutePath: 'C:\\workspace\\asset.png', kind: 'image', mimeType: 'image/png',
      extension: '.png', content: '', byteLength: 1024, encoding: '', encodingConfidence: 'certain',
      encodingSource: 'empty', isText: false, isPreviewable: true, readMode: 'full', openKind: 'image',
      ...overrides,
    }
  }

  function createSvgFile(overrides: Partial<WorkspaceFileResource> = {}): WorkspaceFileResource {
    return {
      path: 'diagram.svg', absolutePath: 'C:\\workspace\\diagram.svg', kind: 'image', mimeType: 'image/svg+xml',
      extension: '.svg', content: '<svg xmlns="http://www.w3.org/2000/svg" />', byteLength: 48, encoding: 'utf-8',
      encodingConfidence: 'certain', encodingSource: 'utf8', isText: true, isPreviewable: true,
      previewUrl: opaquePreviewUrl, readMode: 'full', openKind: 'svg',
      ...overrides,
    }
  }

  it('reports the active opaque URL without also presenting legacy bytes as active', () => {
    const markup = renderToStaticMarkup(<FileInfoPanel file={createImageFile({ previewUrl: opaquePreviewUrl, previewContentBase64: 'AA==' })} fileKind="image" />)
    expect(markup).toContain('hbs-media://')
    expect(markup).not.toContain('内嵌 base64 载荷')
  })

  it('still reports a legacy embedded preview when it is the only source', () => {
    const markup = renderToStaticMarkup(<FileInfoPanel file={createImageFile({ previewContentBase64: 'AA==' })} fileKind="image" />)
    expect(markup).toContain('内嵌 base64 载荷')
    expect(markup).not.toContain('hbs-media://')
  })

  it('renders the Main-issued URL directly while retaining source for a full read', () => {
    const markup = renderToStaticMarkup(<SvgFileViewer file={createSvgFile()} />)
    expect(markup).toContain(`src="${opaquePreviewUrl}"`)
    expect(markup).toContain('>Source</button>')
  })

  it('does not expose an opaque preview capability as source for metadata-only SVGs', () => {
    const markup = renderToStaticMarkup(<SvgFileViewer file={createSvgFile({ content: '', readMode: 'metadata', fallbackReason: 'too-large' })} />)
    expect(markup).toContain(`src="${opaquePreviewUrl}"`)
    expect(markup).not.toContain('>Source</button>')
    expect(markup).not.toContain(`>${opaquePreviewUrl}<`)
  })
})
