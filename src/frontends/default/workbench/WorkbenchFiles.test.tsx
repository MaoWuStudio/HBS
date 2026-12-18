// SPDX-License-Identifier: MPL-2.0
import { act, useState, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceOfficePreview } from '@shared/workspace/officeFilePreview'
import type { WorkspaceFileNode, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { resetWorkspaceImagePreviewCacheForTests } from '@/features/chat/attachments/workspaceImagePreviewCache'
import { WorkbenchMediaLightbox } from '@/features/chat/attachments/WorkbenchMediaLightbox'
import { openWorkspaceSourceEditor } from '@/features/files/fileEditorNavigation'
import type { FilesDraftStorage } from '@/features/files/filesDraftStorage'
import type { FileTextSelection } from '@/features/files/fileTextSelection'
import { NativeSurfaceVisibilityProvider } from '@/features/workbench/nativeSurfaceVisibility'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import type { FileTreeTemplateValues } from '../templates/FileTreeTemplate'
import { setCodeViewWrap, setProseViewWrap, useCodeViewWrap, useFileTextViewWrap } from './codeViewWrap'
import { usePrototypeWorkbench } from './usePrototypeWorkbench'
import { useWorkbenchFileAnnotations } from './useWorkbenchFileAnnotations'
import type { useWorkbenchFilesModel } from './useWorkbenchFilesModel'
import { useWorkbenchOfficePreview } from './useWorkbenchOfficePreview'
import { classifyWorkspaceMediaSiblingKind, useWorkspaceMediaSiblings } from './useWorkspaceMediaSiblings'
import { WorkbenchFileActionsProvider } from './WorkbenchFileActions'
import { WorkbenchFileOverlays } from './WorkbenchFileOverlays'
import { WorkbenchFileTree } from './WorkbenchFileTree'

const draftBackup = vi.hoisted(() => ({ owner: undefined as FilesDraftStorage | undefined, write: vi.fn() }))

vi.mock('@/features/files/filesDraftStorage', async (original) => {
  const actual = await original<typeof import('@/features/files/filesDraftStorage')>()
  return {
    ...actual,
    useFilesDraftStorage: () => {
      const owner = (draftBackup.owner ??= new actual.FilesDraftStorage({ read: async () => ({}), write: draftBackup.write }))
      return { ...useSyncExternalStore(owner.subscribe, owner.snapshot), update: owner.update, canLeaveDraft: owner.canLeaveDraft }
    },
  }
})
vi.mock('@/features/files/components/DocxFilePreview', () => ({ DocxFilePreview: () => <div data-docx-preview /> }))
vi.mock('@/features/files/components/PdfDocumentPreview', () => ({ PdfDocumentPreview: ({ source }: { source: string }) => <div data-pdf-source={source} /> }))
vi.mock('@hongbaoshu/frontend-api/experimental', async (original) => ({ ...await original<typeof import('@hongbaoshu/frontend-api/experimental')>(), useHbsWorkspaceRegistrationActionsV1: () => null }))
vi.mock('./useWorkbenchGitModel', () => ({ useWorkbenchGitModel: () => ({ values: {}, review: { error: null, notice: null }, diffCount: 0, gitFiles: [], gitWorkspacePath: 'F:/workspace' }) }))
vi.mock('./useWorkbenchSyntaxTokens', () => ({ useWorkbenchSyntaxTokens: (text: string) => text.split('\n').map((s) => [{ s, c: 'var(--text-primary)' }]) }))
vi.mock('@/features/chat/turn-control/useChatRuntimeTaskController', () => ({ useChatRuntimeTaskController: () => ({ runtimeTaskCenterPanelTasks: [], runtimeTaskCenterOutputStateByTaskKey: {} }) }))

describe('WorkbenchFilesFlow', () => {
  const quickOpen = vi.fn()
  const collections = [{ id: 'project', name: 'Project', workspaceIds: ['ws', 'reference'] }]
  function Harness() {
    const [sidebarWidth, setSidebarWidth] = useState(252)
    const wb = usePrototypeWorkbench({ sidebarWidth, setSidebarWidth, onQuickOpen: quickOpen, workspaceCollections: collections })
    return (
      <>
        <aside>会话侧栏</aside>
        <main>当前对话</main>
        <button onClick={() => useWorkbenchStore.getState().setWorkbenchPanelOpen(true)}>工作面板</button>
        <button onClick={() => useWorkbenchStore.getState().openWorkbenchSurface('files', { path: 'src/needle.txt', workspacePath: 'F:/workspace' })}>对话中的文件</button>
        {wb.dock}{wb.sidebar}{wb.expanded}{wb.floating}
      </>
    )
  }

  let container: HTMLDivElement, root: Root
  const read = vi.fn(), directory = vi.fn(), pages = vi.fn()
  const nodes = (path: string) =>
    path === 'src'
      ? [{ name: 'needle.txt', path: 'src/needle.txt', isFolder: false }]
      : [{ name: 'src', path: 'src', isFolder: true }, { name: 'README.txt', path: 'README.txt', isFolder: false }]

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(performance.now()), 0))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
    draftBackup.owner = undefined
    draftBackup.write.mockReset().mockRejectedValue(new Error('draft storage unavailable'))
    window.localStorage.clear()
    setCodeViewWrap(false)
    setProseViewWrap(true)
    quickOpen.mockClear(); read.mockReset(); directory.mockReset(); pages.mockReset()
    read.mockImplementation(async (_workspace: string, path: string) => ({ path, content: `hello from ${path}`, kind: 'text', isText: true, readMode: 'full', mimeType: 'text/plain', extension: 'txt', encoding: 'utf-8', byteLength: 50 }))
    directory.mockImplementation(async (_workspace: string, path: string) => nodes(path))
    pages.mockImplementation(async (_workspace: string, path: string) => ({ nodes: nodes(path), nextCursor: null }))
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', listWorkspaceDirectory: directory, listWorkspaceDirectoryPage: pages, readWorkspaceFile: read, getWorkspaceFileDiff: async () => ({ diffText: '' }) })
    const workspace = { id: 'ws', name: 'Workspace', path: 'F:/workspace', branch: 'main' }
    useWorkbenchStore.setState({ ...initialState, currentWorkspace: workspace, workspaces: [workspace], sessionFocus: { path: 'README.txt' } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(<MemoryRouter><I18nProvider><NativeSurfaceVisibilityProvider visible><PrototypeUiProvider><WorkbenchFileActionsProvider><Harness /></WorkbenchFileActionsProvider></PrototypeUiProvider></NativeSurfaceVisibilityProvider></I18nProvider></MemoryRouter>))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    resetWorkspaceImagePreviewCacheForTests()
    useWorkbenchStore.setState(initialState)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function click(label: string) {
    const button = [...container.querySelectorAll<HTMLElement>('button,[role="button"]')].find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)
    expect(button, label).toBeDefined()
    await act(async () => { button!.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    await act(async () => vi.dynamicImportSettled())
  }
  async function openFiles() { await click('工作面板'); await click('文件') }
  const rowButtons = (row: HTMLElement | null) => [...(row?.querySelectorAll('button') ?? [])].map((b) => b.getAttribute('aria-label') ?? b.textContent)

  it('opens the navigator and empty preview without searching or choosing an arbitrary file', async () => {
    await openFiles()
    await vi.waitFor(() => expect(container.querySelector('[aria-label="README.txt"]')).not.toBeNull())
    expect(quickOpen).not.toHaveBeenCalled()
    expect(container.textContent).toContain('打开的文件会显示在这里')
    expect(read).not.toHaveBeenCalled()

    const idle = container.querySelector<HTMLElement>('[data-screen-label="工作面 文件行"]')
    expect(idle?.style.height).toBe('32px')
    expect(rowButtons(idle)).toEqual(['文件树', 'F:/workspace', '快速打开（Ctrl+P）'])
    expect(idle?.querySelector('svg[width="16"]')).not.toBeNull()
    expect(idle?.querySelector('[data-hbs-file-icon]')).toBeNull()
    expect(useWorkbenchStore.getState().workbenchPanel.placement).toBe('docked')

    await click('README.txt')
    await vi.waitFor(() => expect(container.textContent).toContain('hello from README.txt'))
    const opened = container.querySelector<HTMLElement>('[data-screen-label="工作面 文件行"]')
    expect(opened?.style.height).toBe('32px')
    expect(rowButtons(opened)).toEqual(['文件树', 'README.txt', '自动换行', '快速打开（Ctrl+P）', '加入会话上下文', '复制内容', '使用系统默认应用打开', '更多'])
    const wrapBtn = opened?.querySelector<HTMLButtonElement>('button[aria-label="自动换行"]')
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('true')
    await click('自动换行')
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(opened?.querySelector<HTMLElement>('[data-hbs-file-icon]')?.style.width).toBe('16px')
    expect(container.querySelector('[aria-label="筛选文件"]')).not.toBeNull()
    expect(container.querySelector('aside')?.textContent).toBe('会话侧栏')
    expect(container.querySelector('main')?.textContent).toBe('当前对话')
    await click('放大为全页'); await click('收回工作面板')
    expect(container.textContent).toContain('hello from README.txt')
  })

  it('opens hidden project memory in the real writable editor without switching the current chat', async () => {
    const primary = useWorkbenchStore.getState().currentWorkspace!
    const other = { id: 'other', name: 'Other project', path: 'F:/other', branch: 'main' }
    const metadata = { preferredWorkspaceId: primary.id, preferredWorkspacePath: primary.path }
    await act(async () => useWorkbenchStore.setState({ workspaces: [primary, other], currentSessionId: 'chat', sessions: [{ id: 'chat', title: 'Chat', createdAt: 1, updatedAt: 1, messageCount: 0, metadata }] }))
    read.mockImplementation(async (_workspace: string, path: string) => ({ path, content: '# Saved memory\n', kind: 'text', isText: true, readMode: 'full', mimeType: 'text/markdown', extension: '.md', encoding: 'utf-8', byteLength: 15, lastModifiedAt: 100 }))
    const write = vi.fn(async (_workspace: string, path: string, content: string) => ({ path, content, kind: 'text', isText: true, readMode: 'full', encoding: 'utf-8', lastModifiedAt: 101 }))
    Object.assign(window.workbench, { writeWorkspaceFile: write })
    await act(async () => expect(await openWorkspaceSourceEditor({ workspacePath: other.path, relativePath: '.hongbaoshu/memory/MEMORY.md' })).toBe(true))
    await act(async () => vi.dynamicImportSettled())
    await vi.waitFor(() => expect(container.querySelector('textarea')).not.toBeNull())
    const input = container.querySelector('textarea')!
    expect(input.readOnly).toBe(false)
    expect(input.value).toBe('# Saved memory\n')
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '# Corrected memory\n'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await click('保存文件')
    expect(write).toHaveBeenCalledWith(other.path, '.hongbaoshu/memory/MEMORY.md', '# Corrected memory\n', 100, expect.objectContaining({ workspaceId: other.id, actor: 'user', sessionId: null }))
    expect(useWorkbenchStore.getState().currentWorkspace).toBe(primary)
    expect(useWorkbenchStore.getState().currentSessionId).toBe('chat')
    expect(useWorkbenchStore.getState().sessions[0].metadata).toBe(metadata)

    const remove = vi.fn(async (_workspace: string, path: string) => ({ path, kind: 'file' }))
    Object.assign(window.workbench, { deleteWorkspaceEntry: remove })
    directory.mockResolvedValue([]); pages.mockResolvedValue({ nodes: [], nextCursor: null })
    await click('移至回收站')
    const dialog = document.querySelector<HTMLElement>('[data-screen-label="二次确认"]')!
    expect(dialog.textContent).toContain('.hongbaoshu/memory/MEMORY.md')
    expect(dialog.querySelector('[data-confirm-action="confirm"]')?.textContent).toBe('移至回收站')
    expect(remove).not.toHaveBeenCalled()
    await act(async () => dialog.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!.click())
    expect(remove).toHaveBeenCalledWith(other.path, '.hongbaoshu/memory/MEMORY.md', false, expect.objectContaining({ workspaceId: other.id, sessionId: null, actor: 'user' }))
    expect(remove).toHaveBeenCalledOnce()
    expect(useWorkbenchStore.getState().filesWorksurface.selectedPath).toBe('')
  })

  it('keeps a failed explicit editor target visible instead of opening an unrelated fallback file', async () => {
    read.mockRejectedValue(new Error('ENOENT: memory file was removed'))
    await act(async () => { await openWorkspaceSourceEditor({ workspacePath: 'F:/workspace', relativePath: '.hongbaoshu/memory/MEMORY.md' }) })
    await act(async () => vi.dynamicImportSettled())
    await vi.waitFor(() => expect(container.textContent).toContain('ENOENT: memory file was removed'))
    expect(useWorkbenchStore.getState().filesWorksurface.selectedPath).toBe('.hongbaoshu/memory/MEMORY.md')
    expect(read.mock.calls.every(([, path]) => path === '.hongbaoshu/memory/MEMORY.md')).toBe(true)
  })

  it('keeps a volatile draft in view when neither the file nor its recovery record can be saved', async () => {
    read.mockImplementation(async (_workspace: string, path: string) => ({ path, content: 'original', kind: 'text', isText: true, readMode: 'full', encoding: 'utf-8', byteLength: 8, lastModifiedAt: 100 }))
    const write = vi.fn().mockRejectedValue(new Error('workspace_file_changed')), remove = vi.fn()
    Object.assign(window.workbench, { writeWorkspaceFile: write, deleteWorkspaceEntry: remove })
    await act(async () => { await openWorkspaceSourceEditor({ workspacePath: 'F:/workspace', relativePath: '.hongbaoshu/memory/MEMORY.md' }) })
    await act(async () => vi.dynamicImportSettled())
    await vi.waitFor(() => expect(container.querySelector('textarea')).not.toBeNull())
    const input = container.querySelector('textarea')!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'unsaved correction'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => expect(await openWorkspaceSourceEditor({ workspacePath: 'F:/workspace', relativePath: 'README.txt' })).toBe(false))
    expect(input.value).toBe('unsaved correction')
    expect(useWorkbenchStore.getState().filesWorksurface.selectedPath).toBe('.hongbaoshu/memory/MEMORY.md')
    expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toContain('workspace_file_changed')
    await click('移至回收站')
    const cancel = document.querySelector<HTMLButtonElement>('[data-confirm-action="cancel"]')!
    expect(document.activeElement).toBe(cancel)
    await act(async () => cancel.click())
    expect(document.querySelector('[data-confirm-action]')).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    expect(input.value).toBe('unsaved correction')
  })

  it('opens another file after a save conflict and restores the backed-up draft when reopened', async () => {
    draftBackup.write.mockResolvedValue(undefined)
    read.mockImplementation(async (_workspace: string, path: string) => ({ path, content: `original ${path}`, kind: 'text', isText: true, readMode: 'full', encoding: 'utf-8', byteLength: 15, lastModifiedAt: 100 }))
    const write = vi.fn().mockRejectedValue(new Error('workspace_file_changed'))
    Object.assign(window.workbench, { writeWorkspaceFile: write })
    const source = { workspacePath: 'F:/workspace', relativePath: '.hongbaoshu/memory/MEMORY.md' }
    await act(async () => { await openWorkspaceSourceEditor(source) })
    await act(async () => vi.dynamicImportSettled())
    await vi.waitFor(() => expect(container.querySelector('textarea')).not.toBeNull())
    const input = container.querySelector('textarea')!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'recover this edit'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => expect(await openWorkspaceSourceEditor({ ...source, relativePath: 'README.txt' })).toBe(true))
    expect(useWorkbenchStore.getState().filesWorksurface.selectedPath).toBe('README.txt')
    expect(write).toHaveBeenCalledWith(source.workspacePath, source.relativePath, 'recover this edit', 100, expect.any(Object))
    expect(draftBackup.write.mock.calls.some(([changes]) => [...changes.values()].includes('recover this edit'))).toBe(true)

    await act(async () => expect(await openWorkspaceSourceEditor(source)).toBe(true))
    await vi.waitFor(() => expect(container.querySelector('textarea')?.value).toBe('recover this edit'))
  })

  it('opens an explicit nested conversation file in the panel on the first visit', async () => {
    await click('对话中的文件')
    await vi.waitFor(() => expect(container.textContent).toContain('hello from src/needle.txt'))
    expect(useWorkbenchStore.getState().workbenchPanel.placement).toBe('docked')
  })

  it('opens an Office document with system association, explicit VS Code menu choice, and layout view switching', async () => {
    directory.mockResolvedValue([{ name: 'word.docx', path: 'word.docx', isFolder: false }])
    pages.mockResolvedValue({ nodes: [{ name: 'word.docx', path: 'word.docx', isFolder: false }], nextCursor: null })
    const openSystem = vi.fn().mockResolvedValue({ ok: true }), explicit = vi.fn().mockResolvedValue({ ok: true })
    const layout = vi.fn().mockResolvedValue({ previewUrl: 'hbs-media://preview/layout', sourceHash: 'current', engine: { id: 'libreoffice', name: 'LibreOffice', available: true }, cached: false })
    Object.assign(window.workbench, {
      openPathInSystem: openSystem, workspaceUserFileAction: explicit, readWorkspaceOfficeLayout: layout,
      readWorkspaceOfficePreview: vi.fn().mockResolvedValue({ kind: 'document', revision: 'word', text: 'Word 文档', nodes: [{ type: 'element', tag: 'p', children: [{ type: 'text', text: 'Word 文档' }] }], warnings: [] }),
      cancelWorkspaceOfficePreview: vi.fn().mockResolvedValue(undefined),
    })
    read.mockResolvedValue({ path: 'word.docx', content: '', kind: 'binary', isText: false, readMode: 'metadata', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extension: '.docx', byteLength: 123 })
    await openFiles()
    await vi.waitFor(() => expect(container.querySelector('[aria-label="word.docx"]')).not.toBeNull())
    await click('word.docx')
    await vi.waitFor(() => expect(container.textContent).toContain('Word 文档'))
    const row = container.querySelector('[data-screen-label="工作面 文件行"]')!
    expect(row.querySelectorAll('select')).toHaveLength(2)
    expect(container.querySelectorAll('.document-preview-header')).toHaveLength(0)
    expect(container.querySelector('[data-docx-preview]')).not.toBeNull()
    expect(layout).not.toHaveBeenCalled()

    await click('使用系统默认应用打开')
    expect(openSystem).toHaveBeenCalledWith({ folderPath: 'F:/workspace', relativePath: 'word.docx' })
    expect(explicit).not.toHaveBeenCalled()
    await click('更多')
    const code = [...document.querySelectorAll<HTMLElement>('[role="menuitem"],button')].find((item) => item.textContent?.trim() === '在 VS Code 中打开')
    expect(code).toBeDefined()
    await act(async () => code!.click())
    expect(explicit).toHaveBeenCalledWith({ folderPath: 'F:/workspace', relativePath: 'word.docx', action: 'open-editor' })

    await act(async () => { const select = row.querySelector<HTMLSelectElement>('select[aria-label="查看方式"]')!; select.value = 'print'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    await vi.waitFor(() => expect(container.querySelector('[data-pdf-source]')?.getAttribute('data-pdf-source')).toContain('hbs-media://preview/layout'))
    expect(layout).toHaveBeenCalledWith('F:/workspace', 'word.docx', expect.objectContaining({ refresh: false }), expect.anything())
    expect(container.querySelector('[aria-label="使用系统默认应用打开"]')).not.toBeNull()
    expect(container.textContent).toContain('Word 文档')
  })

  it('filters files inside unopened directories and opens a match without a search dialog', async () => {
    await openFiles()
    const input = container.querySelector<HTMLInputElement>('[aria-label="筛选文件"]')!
    expect(input).not.toBeNull()
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'needle'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await vi.waitFor(() => expect(container.querySelector('[aria-label="src/needle.txt"]')).not.toBeNull())
    expect(container.querySelector('[aria-label="README.txt"]')).toBeNull()
    await click('src/needle.txt')
    await vi.waitFor(() => expect(container.textContent).toContain('hello from src/needle.txt'))
    expect(quickOpen).not.toHaveBeenCalled()
  })

  it('lists only this conversation’s roots and switches the file view without changing the chat, global workspace or Diff', async () => {
    const primary = useWorkbenchStore.getState().currentWorkspace!
    const reference = { id: 'reference', name: 'References', path: 'F:/reference', branch: 'main' }
    const unrelated = { id: 'diff-test', name: 'DiffTest', path: 'F:/other', branch: 'main' }
    const metadata = { preferredWorkspaceId: primary.id, preferredWorkspacePath: primary.path, preferredWorkspaceCollectionId: 'project' }
    await act(async () => useWorkbenchStore.setState({ currentWorkspace: unrelated, workspaces: [primary, reference, unrelated], currentSessionId: 'chat', sessions: [{ id: 'chat', title: 'Chat', createdAt: 1, updatedAt: 1, messageCount: 0, metadata }] }))
    directory.mockImplementation(async (workspace: string, path: string) => workspace === reference.path ? [{ name: 'reference.txt', path: 'reference.txt', isFolder: false }] : nodes(path))
    const diff = useWorkbenchStore.getState().diffWorksurface
    await openFiles()
    await click('README.txt')
    await vi.waitFor(() => expect(container.textContent).toContain('hello from README.txt'))
    await click('切换文件目录')
    expect([...container.querySelectorAll('[role="menuitemradio"]')].map((row) => row.textContent)).toEqual(['Workspace', 'References'])
    await click('References')
    await vi.waitFor(() => expect(container.querySelector('[aria-label="reference.txt"]')).not.toBeNull())
    expect(container.textContent).not.toContain('hello from README.txt')
    expect(useWorkbenchStore.getState().currentWorkspace).toBe(unrelated)
    expect(useWorkbenchStore.getState().currentSessionId).toBe('chat')
    expect(useWorkbenchStore.getState().sessions[0].metadata).toBe(metadata)
    expect(useWorkbenchStore.getState().diffWorksurface).toBe(diff)
    await click('reference.txt')
    expect(read).toHaveBeenCalledWith(reference.path, 'reference.txt', expect.anything())
    await act(async () => useWorkbenchStore.setState({ currentSessionId: 'other-chat', sessions: [{ id: 'other-chat', title: 'Other chat', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: { preferredWorkspaceId: unrelated.id, preferredWorkspacePath: unrelated.path } }] }))
    await vi.waitFor(() => expect(container.querySelector<HTMLInputElement>('[aria-label="筛选文件"]')).not.toBeNull())
    expect(container.querySelector<HTMLButtonElement>('[aria-label="切换文件目录"]')?.disabled).toBe(true)
    expect(container.textContent).not.toContain('hello from reference.txt')
    expect(read.mock.calls.some(([workspace, path]) => workspace === unrelated.path && path === 'reference.txt')).toBe(false)
  })

  it('resizes the tree, stops on release or blur, preserves width across placements and resets on double click', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-workbench-files-body') ? 600 : 0 })
    await openFiles()
    const handle = container.querySelector<HTMLElement>('[data-hbs-resize-handle="file-tree"]')!
    const pane = container.querySelector<HTMLElement>('[data-workbench-file-tree-pane]')!
    const initial = Number.parseFloat(pane.style.width)
    await act(async () => { handle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 200, bubbles: true })); window.dispatchEvent(new MouseEvent('mousemove', { clientX: 280 })) })
    expect(Number.parseFloat(pane.style.width)).toBe(initial + 80)
    await act(async () => { window.dispatchEvent(new MouseEvent('mouseup')); window.dispatchEvent(new MouseEvent('mousemove', { clientX: 380 })) })
    expect(Number.parseFloat(pane.style.width)).toBe(initial + 80)
    expect(document.body.dataset.hbsPanelResizing).toBeUndefined()
    await click('放大为全页'); await click('收回工作面板')
    expect(container.querySelector('[data-workbench-file-tree-pane]')).toBe(pane)
    expect(Number.parseFloat(pane.style.width)).toBe(initial + 80)
    await act(async () => { handle.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 200, bubbles: true })); window.dispatchEvent(new MouseEvent('mousemove', { clientX: 9999 })); window.dispatchEvent(new Event('blur')); window.dispatchEvent(new MouseEvent('mousemove', { clientX: 100 })) })
    expect(Number.parseFloat(pane.style.width)).toBeLessThan(600)
    expect(document.body.style.cursor).toBe('')
    await act(async () => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(Number.parseFloat(pane.style.width)).toBe(initial)
  })

  it('renders clean image stage with hover HUD & sibling flipping, custom minimal video/audio bar, and header-free CSV/ZIP previews', async () => {
    const fileEntries = ['app.ts', 'img_10.png', 'img_2.png', 'icon.svg', 'clip_2.mp4', 'clip_1.mp4', 'song.m4a', 'data.csv', 'pack.zip'].map((name) => ({ name, path: name, isFolder: false }))
    directory.mockResolvedValue(fileEntries)
    pages.mockResolvedValue({ nodes: fileEntries, nextCursor: null })
    const previewFiles: Record<string, Record<string, unknown>> = {
      'app.ts': { content: 'export const x = 1', kind: 'text', isText: true, readMode: 'full', mimeType: 'text/typescript', extension: '.ts', encoding: 'utf-8', byteLength: 18 },
      'img_2.png': { content: '', kind: 'image', isText: false, readMode: 'full', isPreviewable: true, previewUrl: 'hbs-media://preview/11111111-1111-4111-8111-111111111111', mimeType: 'image/png', extension: '.png', encoding: '', byteLength: 1536000 },
      'img_10.png': { content: '', kind: 'image', isText: false, readMode: 'full', isPreviewable: true, previewUrl: 'hbs-media://preview/55555555-5555-4555-8555-555555555555', mimeType: 'image/png', extension: '.png', encoding: '', byteLength: 2048000 },
      'icon.svg': { content: '<svg><circle r="5" /></svg>', kind: 'image', isText: true, readMode: 'full', isPreviewable: true, previewUrl: 'hbs-media://preview/22222222-2222-4222-8222-222222222222', mimeType: 'image/svg+xml', extension: '.svg', encoding: 'utf-8', byteLength: 27 },
      'clip_1.mp4': { content: '', kind: 'video', isText: false, readMode: 'full', isPreviewable: true, previewUrl: 'hbs-media://preview/33333333-3333-4333-8333-333333333333', mimeType: 'video/mp4', extension: '.mp4', encoding: '', byteLength: 6900000 },
      'clip_2.mp4': { content: '', kind: 'video', isText: false, readMode: 'full', isPreviewable: true, previewUrl: 'hbs-media://preview/66666666-6666-4666-8666-666666666666', mimeType: 'video/mp4', extension: '.mp4', encoding: '', byteLength: 7100000 },
      'song.m4a': { content: '', kind: 'audio', isText: false, readMode: 'full', isPreviewable: true, previewUrl: 'hbs-media://preview/44444444-4444-4444-8444-444444444444', mimeType: 'audio/mp4', extension: '.m4a', encoding: '', byteLength: 3200000 },
      'data.csv': { content: 'Name,Score\nAlice,98\nBob,87\n', kind: 'text', isText: true, readMode: 'full', mimeType: 'text/csv', extension: '.csv', encoding: 'utf-8', byteLength: 27 },
      'pack.zip': { content: '', kind: 'binary', isText: false, readMode: 'metadata', isPreviewable: true, mimeType: 'application/zip', extension: '.zip', encoding: '', byteLength: 4096, zipArchive: { entries: [{ path: 'src/index.ts', byteLength: 512, directory: false }], totalEntries: 1, truncated: false } },
    }
    read.mockImplementation(async (_workspace: string, filePath: string) => ({ path: filePath, ...previewFiles[filePath] }))
    const probeMedia = vi.fn().mockResolvedValue({ source: 'ffprobe', ffmpegAvailable: true })
    Object.assign(window.workbench, { probeWorkspaceMedia: probeMedia })

    await openFiles()
    await vi.waitFor(() => expect(container.querySelector('[aria-label="app.ts"]')).not.toBeNull())
    const dirCallsAfterOpen = directory.mock.calls.length

    await click('app.ts')
    await vi.waitFor(() => expect(container.textContent).toContain('export const x = 1'))
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="自动换行"]')?.getAttribute('aria-pressed')).toBe('false')
    expect(directory.mock.calls.length).toBe(dirCallsAfterOpen)

    await click('img_2.png')
    await vi.waitFor(() => expect(container.querySelector('[data-screen-label="Files 图片舞台"]')).not.toBeNull())
    expect(container.querySelector('.hbs-img-preview__bar')).toBeNull()
    expect(container.querySelector('[data-screen-label="Files 图片舞台"] img')?.getAttribute('src')).toBe('hbs-media://preview/11111111-1111-4111-8111-111111111111')
    expect(container.querySelector('button[aria-label="大图与标注"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="同目录图片导航"]')?.textContent).toBe('2 / 3')

    await click('更多')
    expect([...document.querySelectorAll<HTMLElement>('[role="menuitem"],button')].some((item) => item.textContent?.includes('切换背景底色'))).toBe(true)

    await click('下一张')
    await vi.waitFor(() => expect(container.querySelector('[data-screen-label="Files 图片舞台"] img')?.getAttribute('src')).toBe('hbs-media://preview/55555555-5555-4555-8555-555555555555'))
    expect(directory.mock.calls.length).toBe(dirCallsAfterOpen)

    await click('icon.svg')
    await vi.waitFor(() => expect(container.querySelector('[data-screen-label="Files 图片舞台"] img')?.getAttribute('src')).toBe('hbs-media://preview/22222222-2222-4222-8222-222222222222'))
    expect(container.querySelector('[data-file-line]')).toBeNull()
    await click('切到源码')
    await vi.waitFor(() => expect(container.querySelector('[data-file-line]')).not.toBeNull())
    expect(container.querySelector('[data-screen-label="Files 图片舞台"]')).toBeNull()

    await click('clip_1.mp4')
    await vi.waitFor(() => expect(container.querySelector('[data-screen-label="Files 视频预览"] video')).not.toBeNull())
    expect(container.querySelector<HTMLVideoElement>('[data-screen-label="Files 视频预览"] video')!.hasAttribute('controls')).toBe(false)
    expect(container.querySelector('[data-screen-label="Files 视频预览"] .hbs-minimal-player--docked')).not.toBeNull()
    expect(container.querySelector('input[type="range"][aria-label="播放进度"]')).not.toBeNull()
    expect(container.querySelector('.hbs-minimal-player__volume-pop input[type="range"][aria-label="音量"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="同目录媒体导航"]')?.textContent).toBe('1 / 2')
    expect(read.mock.calls.filter(([, p]) => p === 'clip_1.mp4')).toHaveLength(1)
    expect(probeMedia).not.toHaveBeenCalled()
    await click('下一项')
    await vi.waitFor(() => expect(container.querySelector<HTMLVideoElement>('[data-screen-label="Files 视频预览"] video')?.getAttribute('src')).toBe('hbs-media://preview/66666666-6666-4666-8666-666666666666'))
    expect(read.mock.calls.filter(([, p]) => p === 'clip_2.mp4')).toHaveLength(1)
    expect(directory.mock.calls.length).toBe(dirCallsAfterOpen)
    expect(probeMedia).not.toHaveBeenCalled()
    await click('播放选项')
    await vi.waitFor(() => expect(container.querySelector('.hbs-minimal-player__menu[role="menu"]')).not.toBeNull())
    await vi.waitFor(() => expect(probeMedia).toHaveBeenCalledWith('F:/workspace', 'clip_2.mp4', expect.anything()))

    await click('song.m4a')
    await vi.waitFor(() => expect(container.querySelector('[data-screen-label="Files 音频预览"] audio')).not.toBeNull())
    expect(container.querySelector<HTMLAudioElement>('[data-screen-label="Files 音频预览"] audio')?.hasAttribute('controls')).toBe(false)

    await click('data.csv')
    await vi.waitFor(() => expect(container.querySelector('[data-screen-label="Files 表格预览"] table')).not.toBeNull())
    expect(container.querySelector('.hbs-struct-preview__meta')).toBeNull()
    expect(container.querySelector('th[scope="col"]')).not.toBeNull()
    expect(container.textContent).toContain('Alice')
    await click('切到源码')
    await vi.waitFor(() => expect(container.querySelector('[data-file-line]')).not.toBeNull())

    await click('pack.zip')
    await vi.waitFor(() => expect(container.querySelector('[data-screen-label="Files 压缩包预览"]')).not.toBeNull())
    expect(container.textContent).toContain('src/index.ts')
    expect(container.textContent).not.toContain('该文件类型无法预览')
  })
})

describe('WorkbenchFileTree', () => {
  let container: HTMLDivElement, root: Root
  const toggle = vi.fn(), select = vi.fn(), more = vi.fn(), workspace = vi.fn(), create = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'en-US', setLocalePreference: async () => {} })
    vi.clearAllMocks()
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  async function render(values: FileTreeTemplateValues, menuOpen = false) {
    await act(async () => root.render(
      <I18nProvider>
        <WorkbenchFileTree values={values} workspace="用户工作区" menuOpen={menuOpen} onToggleMenu={toggle}
          choices={[{ name: '用户工作区', path: 'F:/main', active: true, pick: vi.fn() }, { name: '关联目录', path: 'F:/reference', active: false, pick: workspace }]}
          onNewFile={create} onContextMenu={vi.fn()} />
      </I18nProvider>,
    ))
  }

  it('omits empty sections, renders typed file icons, and preserves file/folder/context actions', async () => {
    await render({ nodeList: [{ path: 'src', name: 'src', isFolder: true, rot: '0deg', click: toggle }, { path: 'src/a.ts', name: 'a.ts', isFile: true, click: select, more: (event) => { event.stopPropagation(); more() } }], pinnedList: [] })
    expect(container.querySelector('.workbench-file-tree-label')).toBeNull()
    expect(container.querySelector<HTMLElement>('[aria-label="src/a.ts"] [data-hbs-file-icon]')?.dataset.hbsFileIcon).toBe('typescript')
    expect(container.querySelector('[aria-label="src"] [data-hbs-file-icon]')).toBeNull()
    await act(async () => container.querySelector<HTMLElement>('[aria-label="src"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(toggle).toHaveBeenCalledOnce()
    await act(async () => container.querySelector<HTMLElement>('[aria-label="src/a.ts"]')!.click())
    expect(select).toHaveBeenCalledOnce()
    await act(async () => container.querySelector<HTMLButtonElement>('.workbench-file-tree-more')!.click())
    expect(more).toHaveBeenCalledOnce()
    expect(select).toHaveBeenCalledOnce()
  })

  it('shows directory choices with a check and renders typed icons for pinned files', async () => {
    await render({ pinnedList: [{ path: 'a.ts', label: 'a.ts', click: select }] }, true)
    expect(container.querySelector('[role="menu"]')?.textContent).toBe('用户工作区关联目录')
    expect(container.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toBe('用户工作区')
    expect(container.querySelector<HTMLElement>('[aria-label="a.ts"] [data-hbs-file-icon]')?.dataset.hbsFileIcon).toBe('typescript')
    await act(async () => container.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="false"]')!.click())
    expect(workspace).toHaveBeenCalledOnce()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="a.ts"]')!.click())
    expect(select).toHaveBeenCalledOnce()
  })

  it('emits cross-panel drag payloads, handles external file drops, and routes internal move/copy drops', async () => {
    const onDropExternalFiles = vi.fn(), onMoveOrCopyEntry = vi.fn()
    await act(async () => root.render(
      <I18nProvider>
        <WorkbenchFileTree
          values={{ nodeList: [{ path: 'src', name: 'src', isFolder: true, rot: '0deg', click: toggle }, { path: 'a.ts', name: 'a.ts', isFile: true, click: select }], pinnedList: [] }}
          workspace="用户工作区" workspacePath="F:/main" menuOpen={false} onToggleMenu={toggle}
          choices={[{ name: '用户工作区', path: 'F:/main', active: true, pick: vi.fn() }]}
          onNewFile={create} onContextMenu={vi.fn()} onDropExternalFiles={onDropExternalFiles} onMoveOrCopyEntry={onMoveOrCopyEntry} />
      </I18nProvider>,
    ))
    const fileRow = container.querySelector<HTMLElement>('[aria-label="a.ts"]')!
    const folderRow = container.querySelector<HTMLElement>('[aria-label="src"]')!
    expect(fileRow.draggable).toBe(true)

    const payloadMap = new Map<string, string>()
    await act(async () => {
      const dragStart = new Event('dragstart', { bubbles: true, cancelable: true })
      Object.defineProperty(dragStart, 'dataTransfer', { value: { effectAllowed: 'none', setData: (mime: string, val: string) => payloadMap.set(mime, val) } })
      fileRow.dispatchEvent(dragStart)
    })
    expect(payloadMap.get('application/x-hbs-composer-reference')).toContain('"relativePath":"a.ts"')
    expect(payloadMap.get('application/x-hbs-filesystem-paths')).toContain('F:/main/a.ts')
    expect(payloadMap.get('application/x-hongbaoshu-file-paths')).toContain('"a.ts"')

    await act(async () => {
      const dropInternal = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperties(dropInternal, { altKey: { value: false }, ctrlKey: { value: false }, metaKey: { value: false },
        dataTransfer: { value: { types: ['application/x-hongbaoshu-file-paths'], files: [], getData: (mime: string) => payloadMap.get(mime) ?? '' } } })
      folderRow.dispatchEvent(dropInternal)
    })
    expect(onMoveOrCopyEntry).toHaveBeenCalledWith('a.ts', 'src', false)

    const extFile = new File(['hello'], 'notes.md', { type: 'text/markdown' })
    await act(async () => {
      const dropExternal = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(dropExternal, 'dataTransfer', { value: { types: ['Files'], files: [extFile], getData: () => '' } })
      folderRow.dispatchEvent(dropExternal)
    })
    expect(onDropExternalFiles).toHaveBeenCalledWith([extFile], 'src')
  })

  it('prevents invalid nested folder drags from bubbling up to highlight or move into the workspace root', async () => {
    const onMoveOrCopyEntry = vi.fn()
    await act(async () => root.render(
      <I18nProvider>
        <WorkbenchFileTree
          values={{
            nodeList: [
              { path: 'packages', name: 'packages', isFolder: true, rot: '90deg', click: toggle },
              { path: 'packages/foo', name: 'foo', isFolder: true, rot: '90deg', click: toggle },
              { path: 'packages/foo/bar', name: 'bar', isFolder: true, rot: '0deg', click: toggle },
              { path: 'docs', name: 'docs', isFolder: true, rot: '0deg', click: toggle },
            ],
            pinnedList: [],
          }}
          workspace="用户工作区" workspacePath="F:/main" menuOpen={false} onToggleMenu={toggle}
          choices={[{ name: '用户工作区', path: 'F:/main', active: true, pick: vi.fn() }]}
          onNewFile={create} onContextMenu={vi.fn()} onMoveOrCopyEntry={onMoveOrCopyEntry} />
      </I18nProvider>,
    ))
    const fooRow = container.querySelector<HTMLElement>('[aria-label="packages/foo"]')!
    const barRow = container.querySelector<HTMLElement>('[aria-label="packages/foo/bar"]')!
    const docsRow = container.querySelector<HTMLElement>('[aria-label="docs"]')!
    const treeList = container.querySelector<HTMLElement>('.workbench-file-tree-list')!
    const payloadMap = new Map<string, string>()

    await act(async () => {
      const dragStart = new Event('dragstart', { bubbles: true, cancelable: true })
      Object.defineProperty(dragStart, 'dataTransfer', { value: { effectAllowed: 'none', setData: (mime: string, val: string) => payloadMap.set(mime, val) } })
      fooRow.dispatchEvent(dragStart)
    })
    await act(async () => {
      const overDocs = new Event('dragover', { bubbles: true, cancelable: true })
      Object.defineProperty(overDocs, 'dataTransfer', { value: { types: ['application/x-hongbaoshu-file-paths'], files: [], dropEffect: 'none' } })
      docsRow.dispatchEvent(overDocs)
    })
    expect(treeList.getAttribute('data-drop-target')).toBe('docs')

    await act(async () => {
      const overChild = new Event('dragover', { bubbles: true, cancelable: true })
      Object.defineProperty(overChild, 'dataTransfer', { value: { types: ['application/x-hongbaoshu-file-paths'], files: [], dropEffect: 'move' } })
      barRow.dispatchEvent(overChild)
    })
    expect(treeList.getAttribute('data-drop-target')).toBeNull()

    await act(async () => {
      const dropChild = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(dropChild, 'dataTransfer', { value: { types: ['application/x-hongbaoshu-file-paths'], files: [], getData: (mime: string) => payloadMap.get(mime) ?? '' } })
      barRow.dispatchEvent(dropChild)
    })
    expect(onMoveOrCopyEntry).not.toHaveBeenCalled()
  })
})

describe('WorkbenchFileOverlays', () => {
  let root: Root, container: HTMLDivElement, cleared = 0
  const quote = '命令壳：Windows PowerShell 5.1.26100.9444'
  const rect = { left: 40, right: 320, top: 60, bottom: 84 }

  function Harness({ file = null }: { file?: WorkspaceFileResource | null }) {
    const annotations = useWorkbenchFileAnnotations({ workspacePath: 'F:/space', relativePath: file?.path ?? 'notes/report.md', operationContext: null, file, visible: true })
    const [selected, setSelected] = useState<FileTextSelection | null>({ text: quote, rect })
    const model = { annotations, selected, office: { data: null }, addSelection: async () => {}, clearSelection: () => { cleared += 1; setSelected(null) } } as unknown as ReturnType<typeof useWorkbenchFilesModel>
    return (
      <>
        <button type="button" onClick={annotations.openList}>文件批注列表</button>
        <button type="button" onClick={() => setSelected({ text: '另一段正文', rect: { ...rect, top: 200, bottom: 224 } })}>另选一段</button>
        <WorkbenchFileOverlays model={model} visible />
      </>
    )
  }

  const composer = () => document.querySelector<HTMLInputElement>('input[aria-label="添加批注"]')
  const annotateButton = () => [...document.querySelectorAll('button')].find((b) => b.textContent === '批注')
  const press = async (target: EventTarget) => { await act(async () => { target.dispatchEvent(new MouseEvent('click', { bubbles: true })) }) }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    cleared = 0
    Object.defineProperty(window, 'workbench', { configurable: true, value: {
      getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {},
      listWorkspaceFileAnnotations: async () => ({ items: [], nextCursor: null }), readWorkspaceFileAnnotation: async () => null,
    } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(<I18nProvider><Harness /></I18nProvider>))
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  it('keeps the next-page action visible when the first index page contains only damaged entries', async () => {
    const list = vi.fn(async ({ cursor }) => cursor
      ? { items: [{ id: 'healthy', quotePreview: 'source', notePreview: '保留的批注', createdAt: '', updatedAt: '', resolved: false, attachmentCount: 0, replyCount: 0 }], nextCursor: null }
      : { items: [], nextCursor: 'continue', skippedEntries: 4 })
    Object.assign(window.workbench, { listWorkspaceFileAnnotations: list })
    await act(async () => root.render(<I18nProvider><Harness key="partial" /></I18nProvider>))
    await press([...document.querySelectorAll('button')].find((b) => b.textContent === '文件批注列表')!)
    expect(document.body.textContent).toContain('4 项文件批注未能读取')
    await press([...document.querySelectorAll('button')].find((b) => b.textContent === '加载更多批注')!)
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'continue' }))
    expect(document.body.textContent).toContain('保留的批注')
    expect(document.body.textContent).toContain('4 项文件批注未能读取')
  })

  it('opens a note on a large video without loading the whole original first', async () => {
    const capture = vi.fn().mockRejectedValue(new Error('chat_user_turn_file_bytes_exceeded'))
    Object.assign(window.workbench, { captureChatFileAttachment: capture })
    await act(async () => root.render(<I18nProvider><Harness file={{
      path: 'clip.mp4', absolutePath: 'F:/space/clip.mp4', kind: 'video', mimeType: 'video/mp4', extension: '.mp4',
      content: '', byteLength: 100 * 1024 * 1024, encoding: '', encodingConfidence: 'certain', encodingSource: 'empty',
      isText: false, isPreviewable: true, readMode: 'metadata', openKind: 'video',
    }} /></I18nProvider>))
    await press([...document.querySelectorAll('button')].find((b) => b.textContent === '文件批注列表')!)
    await press([...document.querySelectorAll('button')].find((b) => b.textContent === '批注此文件')!)
    expect(composer()).not.toBeNull()
    expect(capture).not.toHaveBeenCalled()
  })

  it('dismisses the annotation draft only on fresh outside clicks while keeping selection and ignoring stale/inside clicks', async () => {
    await act(async () => annotateButton()!.click())
    expect(composer()).not.toBeNull()
    expect(annotateButton()).toBeUndefined()

    // Stale click predating card mount and clicks inside card keep the draft open
    await act(async () => {
      const stale = new MouseEvent('click', { bubbles: true })
      Object.defineProperty(stale, 'timeStamp', { value: 0 })
      document.body.dispatchEvent(stale)
    })
    expect(composer()).not.toBeNull()
    await press(composer()!)
    expect(composer()).not.toBeNull()

    // Mousedown alone does not dismiss; mouseup/click outside dismisses without clearing selection
    await act(async () => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(composer()).not.toBeNull()
    await press(document.body)
    expect(composer()).toBeNull()
    expect(cleared).toBe(0)
    expect(annotateButton()).toBeDefined()

    // Fresh selection raises its own bubble once the draft is gone
    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === '另选一段')!.click())
    expect(annotateButton()).toBeDefined()
    expect(composer()).toBeNull()
  })
})

describe('useWorkbenchOfficePreview', () => {
  const file = (path: string) => ({ path, extension: 'xlsx', lastModifiedAt: 1, byteLength: 200 } as WorkspaceFileResource)
  const sheet = (revision: string, sheetIndex = 0): WorkspaceOfficePreview => ({
    kind: 'sheet', revision, sheetIndex, sheets: [{ index: 0, name: revision, rowCount: 150, columnCount: 2 }], rowOffset: 0, columnOffset: 0, rowCount: 1, columnCount: 1, cells: [],
  })

  beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true) })
  afterEach(() => { vi.unstubAllGlobals() })

  it('keeps Office page and revision state inside the selected file and ignores an older pending parser response', async () => {
    let finishOld!: (value: WorkspaceOfficePreview) => void, finishNew!: (value: WorkspaceOfficePreview) => void
    const read = vi.fn().mockResolvedValueOnce(sheet('first')).mockImplementationOnce(() => new Promise((r) => { finishOld = r })).mockImplementationOnce(() => new Promise((r) => { finishNew = r }))
    const openWorkbookPreview = vi.fn().mockResolvedValueOnce('first-book').mockResolvedValueOnce('second-book')
    const closeWorkbookPreview = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(window, 'workbench', { configurable: true, value: { openWorkbookPreview, closeWorkbookPreview, readWorkspaceOfficePreview: read, cancelWorkspaceOfficePreview: vi.fn().mockResolvedValue(undefined) } })
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host)
    function View({ name }: { name: string }) {
      const preview = useWorkbenchOfficePreview({ file: file(name), workspacePath: 'F:/office', context: null, visible: true })
      return <><div data-preview>{preview.data?.revision ?? 'empty'}</div><button type="button" onClick={() => preview.setPage({ sheetIndex: 1, rowOffset: 100, columnOffset: 20 })}>下一页</button></>
    }
    try {
      await act(async () => root.render(<View name="first.xlsx" />))
      expect(host.querySelector('[data-preview]')?.textContent).toBe('first')
      await act(async () => host.querySelector('button')!.click())
      expect(read.mock.calls[0][2].workbookId).toBe('first-book')
      expect(read.mock.calls[1][2]).toMatchObject({ workbookId: 'first-book', expectedRevision: 'first', sheetIndex: 1, rowOffset: 100 })
      await act(async () => root.render(<View name="second.xlsx" />))
      expect(host.querySelector('[data-preview]')?.textContent).toBe('empty')
      expect(closeWorkbookPreview).toHaveBeenCalledWith('first-book')
      expect(read.mock.calls[2][2]).toMatchObject({ workbookId: 'second-book', sheetIndex: 0, rowOffset: 0, columnOffset: 0 })
      expect(read.mock.calls[2][2]).not.toHaveProperty('expectedRevision')
      await act(async () => finishOld(sheet('stale-old-response')))
      expect(host.querySelector('[data-preview]')?.textContent).toBe('empty')
      await act(async () => finishNew(sheet('second')))
      expect(host.querySelector('[data-preview]')?.textContent).toBe('second')
    } finally { await act(async () => root.unmount()); host.remove() }
    expect(closeWorkbookPreview).toHaveBeenCalledWith('second-book')
  })

  it('refreshes the same path from the first page without binding the new read to an obsolete revision', async () => {
    const read = vi.fn().mockResolvedValueOnce(sheet('old')).mockResolvedValueOnce(sheet('new'))
    Object.defineProperty(window, 'workbench', { configurable: true, value: { readWorkspaceOfficePreview: read, cancelWorkspaceOfficePreview: vi.fn().mockResolvedValue(undefined) } })
    const root = createRoot(document.createElement('div'))
    let preview!: ReturnType<typeof useWorkbenchOfficePreview>
    function View() { preview = useWorkbenchOfficePreview({ file: file('same.xlsx'), workspacePath: 'F:/office', context: null, visible: true }); return null }
    try {
      await act(async () => root.render(<View />))
      await act(async () => preview.reload())
      expect(read.mock.calls[1][2]).not.toHaveProperty('expectedRevision')
      expect(preview.data?.revision).toBe('new')
    } finally { await act(async () => root.unmount()) }
  })

  it.each(['report.docm', 'slides.pptm', 'budget.xlsm', 'budget.ods', 'data.tsv'])('opens %s through the shared Host reader and preserves its full-text projection', async (name) => {
    const text = 'Before\n[Image description: Revenue doubled]\nAfter'
    const doc: WorkspaceOfficePreview = { kind: 'document', revision: 'read', text, nodes: [], warnings: [] }
    const preview = name.endsWith('.docm') ? doc : name.endsWith('.pptm') ? { kind: 'slides' as const, revision: 'read', aspectRatio: 16 / 9, slides: [] } : sheet('read')
    const read = vi.fn().mockImplementation(async (_root, _path, options: { mode?: string }) => options.mode === 'text' ? { kind: 'text', text, revision: 'read' } : preview)
    Object.defineProperty(window, 'workbench', { configurable: true, value: { readWorkspaceOfficePreview: read, cancelWorkspaceOfficePreview: vi.fn().mockResolvedValue(undefined) } })
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host)
    let result = ''
    function View() {
      const value = useWorkbenchOfficePreview({ file: file(name), workspacePath: 'F:/office', context: null, visible: true })
      return <><div data-kind>{value.data?.kind}</div><button onClick={async () => { result = await value.fullText() }}>Read full text</button></>
    }
    try {
      await act(async () => root.render(<View />))
      expect(read).toHaveBeenCalledWith('F:/office', name, expect.objectContaining({ requestId: expect.any(String), rowOffset: 0 }), null)
      expect(host.querySelector('[data-kind]')?.textContent).toBe(preview.kind)
      await act(async () => host.querySelector('button')!.click())
      expect(result).toBe(text)
      if (preview.kind === 'document') expect(read).toHaveBeenCalledTimes(1)
      else expect(read.mock.calls.at(-1)?.[2]).toMatchObject({ mode: 'text', expectedRevision: 'read' })
    } finally { await act(async () => root.unmount()); host.remove() }
  })
})

describe('codeViewWrap shared preferences', () => {
  let root: Root, container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.clear()
    setCodeViewWrap(false)
    setProseViewWrap(true)
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('syncs code wrap across consumers, persists prose vs code independently, and survives storage write failures', async () => {
    let toggleProse: ((next: boolean) => void) | undefined
    let toggleCode: ((next: boolean) => void) | undefined
    function Probe({ tag, path }: { tag: string; path?: string }) {
      const shared = useCodeViewWrap()
      const fileWrap = useFileTextViewWrap(path ?? 'index.ts')
      if (path === 'novel.txt') toggleProse = fileWrap[1]
      if (path === 'index.ts') toggleCode = fileWrap[1]
      return <output data-probe={tag}>{path ? String(fileWrap[0]) : String(shared)}</output>
    }
    await act(async () => root.render(<><Probe tag="files" /><Probe tag="diff" /><Probe tag="prose" path="novel.txt" /><Probe tag="code" path="index.ts" /></>))
    const read = () => [...container.querySelectorAll('output')].map((node) => node.textContent)
    expect(read()).toEqual(['false', 'false', 'true', 'false'])

    await act(async () => setCodeViewWrap(true))
    expect(read()).toEqual(['true', 'true', 'true', 'true'])
    expect(window.localStorage.getItem('hbs-code-wrap')).toBe('1')

    await act(async () => toggleProse?.(false))
    expect(read()).toEqual(['true', 'true', 'false', 'true'])
    expect(window.localStorage.getItem('hbs-prose-wrap')).toBe('0')

    const storageSpy = vi.spyOn(Object.getPrototypeOf(window.localStorage), 'setItem').mockImplementation(() => { throw new Error('denied') })
    await act(async () => toggleCode?.(false))
    expect(read()).toEqual(['false', 'false', 'false', 'false'])
    storageSpy.mockRestore()
  })
})

describe('useWorkspaceMediaSiblings & workspace Lightbox lazy resolution', () => {
  let container: HTMLDivElement, root: Root

  function SiblingHarness({ workspacePath, filePath, kind, treeNodes, onSelectSibling }: {
    workspacePath: string; filePath: string; kind: 'image' | 'video' | 'audio' | 'scene'
    treeNodes?: readonly WorkspaceFileNode[]; onSelectSibling?: (path: string) => void
  }) {
    const result = useWorkspaceMediaSiblings({ workspacePath, filePath, kind, treeNodes, onSelectSibling })
    return (
      <div>
        <span data-testid="list">{result.siblings.map((item) => item.path).join(',')}</span>
        <span data-testid="index">{result.currentIndex}</span>
        <span data-testid="multi">{String(result.hasMultiple)}</span>
        <button type="button" onClick={result.goPrev}>prev</button>
        <button type="button" onClick={result.goNext}>next</button>
      </div>
    )
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', openPathInSystem: vi.fn().mockResolvedValue({ ok: true }), readWorkspaceFile: vi.fn(), listWorkspaceDirectory: vi.fn() })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('classifies media sibling kinds and cycles same-directory siblings in natural numeric order', async () => {
    expect(classifyWorkspaceMediaSiblingKind('shots/10.png')).toBe('image')
    expect(classifyWorkspaceMediaSiblingKind('icon.svg')).toBe('image')
    expect(classifyWorkspaceMediaSiblingKind('clips/---_3 (1).mp4')).toBe('video')
    expect(classifyWorkspaceMediaSiblingKind('clips/legacy.rmvb')).toBe('video')
    expect(classifyWorkspaceMediaSiblingKind('audio/track.m4a')).toBe('audio')
    for (const ext of ['GLB', 'gltf', 'obj', 'STL', 'ply']) expect(classifyWorkspaceMediaSiblingKind(`models/1.${ext}`)).toBe('scene')
    expect(classifyWorkspaceMediaSiblingKind('notes.json')).toBeNull()
    expect(classifyWorkspaceMediaSiblingKind('doc.docx')).toBeNull()

    const onSelectScene = vi.fn()
    const sceneNodes = ['shot10.obj', 'shot2.glb', 'shot1.ply', 'shot1.bin', 'shot2.jpeg'].map((path) => ({ path, name: path, isFolder: false }))
    await act(async () => root.render(<SiblingHarness workspacePath="F:/workspace" filePath="shot2.glb" kind="scene" treeNodes={sceneNodes} onSelectSibling={onSelectScene} />))
    expect(container.querySelector('[data-testid="list"]')?.textContent).toBe('shot1.ply,shot2.glb,shot10.obj')
    await act(async () => { container.querySelectorAll('button')[1].click() })
    expect(onSelectScene).toHaveBeenCalledWith('shot10.obj')

    const onSelectImage = vi.fn()
    const treeNodes: WorkspaceFileNode[] = [{
      name: 'shots', path: 'shots', isFolder: true,
      children: [
        { name: '10.png', path: 'shots/10.png', isFolder: false }, { name: '2.png', path: 'shots/2.png', isFolder: false },
        { name: '1_1.png', path: 'shots/1_1.png', isFolder: false }, { name: '1.png', path: 'shots/1.png', isFolder: false },
        { name: 'meta.json', path: 'shots/meta.json', isFolder: false }, { name: 'clip.mp4', path: 'shots/clip.mp4', isFolder: false },
        { name: 'nested', path: 'shots/nested', isFolder: true, children: [{ name: '0.png', path: 'shots/nested/0.png', isFolder: false }] },
      ],
    }]
    await act(async () => root.render(<SiblingHarness workspacePath="F:/workspace" filePath="shots/2.png" kind="image" treeNodes={treeNodes} onSelectSibling={onSelectImage} />))
    expect(container.querySelector('[data-testid="list"]')?.textContent).toBe('shots/1.png,shots/1_1.png,shots/2.png,shots/10.png')
    expect(container.querySelector('[data-testid="index"]')?.textContent).toBe('2')
    expect(container.querySelector('[data-testid="multi"]')?.textContent).toBe('true')
    expect(window.workbench.listWorkspaceDirectory).not.toHaveBeenCalled()
    const buttons = [...container.querySelectorAll('button')]
    await act(async () => { buttons[1]!.click() })
    expect(onSelectImage).toHaveBeenCalledWith('shots/10.png')
    await act(async () => { buttons[0]!.click() })
    expect(onSelectImage).toHaveBeenCalledWith('shots/1_1.png')
  })

  it('previews chapters on one seek bar and keeps playback and controls in the same fullscreen stage', async () => {
    const onClose = vi.fn()
    await act(async () => root.render(
      <I18nProvider><NativeSurfaceVisibilityProvider visible>
        <WorkbenchMediaLightbox items={[{
          id: 'clip', kind: 'video', name: 'clip.mp4', src: 'blob:movie',
          markers: [{ timeSec: 4, label: '第二章' }, { timeSec: 12, label: '片尾' }],
        }]} onClose={onClose} />
      </NativeSurfaceVisibilityProvider></I18nProvider>,
    ))
    const stage = document.querySelector<HTMLElement>('.hbs-media-lightbox__stage')!
    const video = stage.querySelector('video')!
    Object.defineProperties(video, { duration: { value: 15 }, currentTime: { value: 2, writable: true } })
    await act(async () => video.dispatchEvent(new Event('loadedmetadata')))
    const range = stage.querySelector<HTMLInputElement>('input[aria-label="播放进度"]')!
    expect(range.max).toBe('15')
    vi.spyOn(range, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 310, 30))
    await act(async () => range.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 88 })))
    expect(stage.querySelector('.hbs-media-scrub__hint')?.textContent).toContain('0:04 · 第二章')
    expect(stage.querySelector('.hbs-media-scrub__hint video')?.getAttribute('src')).toBe('blob:movie')
    expect(stage.querySelector('.hbs-media-scrub__hint video')).not.toBe(video)
    expect(video.currentTime).toBe(2)
    await act(async () => range.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(video.currentTime).toBeCloseTo(2.1)
    await act(async () => range.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 88, altKey: true })))
    expect(video.currentTime).toBeCloseTo(4.15)
    expect(range.valueAsNumber).toBeCloseTo(4.15)
    await act(async () => range.dispatchEvent(new MouseEvent('pointerup', { bubbles: true })))
    const play = vi.spyOn(video, 'play').mockResolvedValue()
    await act(async () => stage.querySelector<HTMLButtonElement>('button[aria-label="0:12 片尾"]')!.click())
    expect(video.currentTime).toBe(12)
    expect(play).toHaveBeenCalledOnce()
    const toggle = (el: HTMLElement | null) => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: el })
      document.dispatchEvent(new Event('fullscreenchange'))
    }
    const exit = vi.fn(async () => toggle(null))
    Object.defineProperty(stage, 'requestFullscreen', { value: async () => toggle(stage) })
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit })
    try {
      await act(async () => stage.querySelector<HTMLButtonElement>('button[aria-label="全屏"]')!.click())
      expect(document.fullscreenElement).toBe(stage)
      expect(stage.querySelector('button[aria-label="退出全屏"]')).not.toBeNull()
      await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      expect(exit).toHaveBeenCalledOnce()
      expect(onClose).not.toHaveBeenCalled()
      expect(stage.querySelector('video')).toBe(video)
      expect(video.currentTime).toBe(12)
    } finally {
      Reflect.deleteProperty(document, 'fullscreenElement')
      Reflect.deleteProperty(document, 'exitFullscreen')
    }
  })

  it('omits duplicate bottom dock and sidebar-open button for workspace videos and lazily resolves sibling video URLs in Lightbox', async () => {
    const readWorkspaceFile = vi.fn().mockResolvedValue({
      path: 'clips/2.mp4', content: '', kind: 'video', isText: false, readMode: 'full', isPreviewable: true,
      previewUrl: 'hbs-media://preview/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', mimeType: 'video/mp4', extension: '.mp4', encoding: '', byteLength: 4_200_000,
    })
    Object.assign(window.workbench, { readWorkspaceFile })
    const onActiveItemChange = vi.fn()

    await act(async () => root.render(
      <I18nProvider>
        <NativeSurfaceVisibilityProvider visible>
          <WorkbenchMediaLightbox
            items={[
              { id: 'vid-1', kind: 'video', name: '1.mp4', src: 'hbs-media://preview/11111111-1111-4111-8111-111111111111', byteLength: 2_000_000, workspaceSource: { workspacePath: 'F:/workspace', relativePath: 'clips/1.mp4' } },
              { id: 'vid-2', kind: 'video', name: '2.mp4', workspaceSource: { workspacePath: 'F:/workspace', relativePath: 'clips/2.mp4' } },
            ]}
            initialIndex={0} hideOpenInWorkbench onActiveItemChange={onActiveItemChange} onClose={vi.fn()} />
        </NativeSurfaceVisibilityProvider>
      </I18nProvider>,
    ))

    expect(document.querySelector('dialog.hbs-media-lightbox .hbs-media-dock-shell')).toBeNull()
    expect(document.querySelector('dialog.hbs-media-lightbox button[aria-label="在侧面板中打开"]')).toBeNull()
    const video1 = document.querySelector<HTMLVideoElement>('dialog.hbs-media-lightbox video')
    expect(video1).not.toBeNull()
    const pause = vi.spyOn(video1!, 'pause').mockImplementation(() => {})
    expect(video1?.hasAttribute('controls')).toBe(false)
    expect(document.querySelector('dialog.hbs-media-lightbox .hbs-minimal-player--floating')).not.toBeNull()
    expect(document.querySelector('dialog.hbs-media-lightbox input[type="range"][aria-label="播放进度"]')).not.toBeNull()

    await act(async () => { document.querySelector<HTMLButtonElement>('dialog.hbs-media-lightbox button[aria-label="下一项"]')!.click() })
    expect(pause).toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(readWorkspaceFile).toHaveBeenCalledWith('F:/workspace', 'clips/2.mp4')
      expect(document.querySelector<HTMLVideoElement>('dialog.hbs-media-lightbox video')?.getAttribute('src')).toBe('hbs-media://preview/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    })
    expect(onActiveItemChange).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'vid-2' }), 1)
  })
})
