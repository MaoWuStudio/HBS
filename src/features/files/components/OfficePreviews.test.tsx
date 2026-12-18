// SPDX-License-Identifier: MPL-2.0
import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceOfficePreview, WorkspaceOfficePreviewOptions } from '@shared/workspace/officeFilePreview'
import type { OfficeLayoutPreview } from '@shared/workspace/officeLayoutPreview'
import type { WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { receiveComposerInsertions } from '@/features/chat/composer/composerInsertion'
import { createWorkspaceFileResource } from '@/features/files/fileOpenRegistry'
import { NativeSurfaceVisibilityProvider, useNativeSurfaceVisible } from '@/features/workbench/nativeSurfaceVisibility'
import { initialState, useWorkbenchStore } from '@/store'
import type { DocumentPreviewHandle } from './DocumentPreviewControls'
import { ImageFileViewer } from './ImageFileViewer'
import { MediaFileViewer } from './MediaFileViewer'
import { OfficeFileViewer } from './OfficeFileViewer'
import { OfficePreviewSwitcher } from './OfficePreviewSwitcher'
import { PdfFileViewer } from './PdfFileViewer'

const printed = vi.hoisted(() => vi.fn())
vi.mock('./DocxFilePreview', () => ({ DocxFilePreview: () => <div data-docx-preview /> }))
vi.mock('./PdfDocumentPreview', async () => {
  const { useImperativeHandle, useEffect } = await import('react')
  const { DocumentPreviewControls } = await import('./DocumentPreviewControls')
  return {
    PdfDocumentPreview: (props: import('./PdfDocumentPreview').PdfDocumentPreviewProps) => {
      const getActions = () => [...props.extraActions?.() ?? [], { label: '刷新预览', click: () => { void props.onRefresh?.() } }]
      useImperativeHandle(props.ref, () => ({ getActions }))
      useEffect(() => { if (props.printRequest) { printed(props.printRequest); props.onPrintRequestHandled?.(props.printRequest) } }, [props.printRequest])
      return <div data-pdf-source={props.source} data-print-request={props.printRequest ?? 0}><DocumentPreviewControls title={props.title} toolbarHost={props.toolbarHost} getActions={getActions}>{props.controls}</DocumentPreviewControls></div>
    },
  }
})

describe('readonly Office file viewers', () => {
  const file = (name = 'budget.xlsx') => createWorkspaceFileResource({ path: name, absolutePath: `F:/office/${name}`, extension: name.slice(name.lastIndexOf('.')), kind: 'binary', mimeType: 'application/octet-stream', content: '', byteLength: 6 * 1024 * 1024, isText: false, isPreviewable: false, encoding: '', encodingConfidence: 'certain', encodingSource: 'empty', readMode: 'metadata', fallbackReason: 'too-large' })
  const sheet = (sheetIndex = 0): WorkspaceOfficePreview => ({ kind: 'sheet', revision: 'revision-1', sheetIndex, sheets: [{ index: 0, name: '预算', rowCount: 3, columnCount: 3 }, { index: 1, name: '按会话', rowCount: 1, columnCount: 1 }], rowOffset: 0, columnOffset: 0, rowCount: sheetIndex ? 1 : 3, columnCount: sheetIndex ? 1 : 3, cells: sheetIndex ? [{ row: 0, column: 0, address: 'A1', text: '会话一', numeric: false }] : [{ row: 0, column: 0, address: 'A1', text: '项目', numeric: false }, { row: 1, column: 1, address: 'B2', text: '2140', numeric: true }, { row: 1, column: 2, address: 'C2', text: '5.6%', numeric: true }, { row: 2, column: 1, address: 'B3', text: '38240', numeric: true }, { row: 2, column: 2, address: 'C3', text: '50.0%', numeric: true }] })
  function NativeProbe() { return <output data-native-visible={useNativeSurfaceVisible()} /> }

  let root: Root
  let container: HTMLDivElement
  let stopReceiving: () => void
  const read = vi.fn()
  const cancel = vi.fn()
  const clipboard = vi.fn()
  const inserted = vi.fn()
  const openExternal = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkbenchStore.setState(initialState)
    read.mockReset().mockImplementation(async (_folder: string, _path: string, options: WorkspaceOfficePreviewOptions) => options.mode === 'text' ? { kind: 'text', text: '2140\t5.6%\n38240\t50.0%', selectionLabel: '预算!B2:C3', revision: 'revision-1' } : sheet(options.sheetIndex))
    cancel.mockReset().mockResolvedValue(undefined)
    clipboard.mockReset().mockResolvedValue(undefined)
    inserted.mockReset(); openExternal.mockReset()
    Object.defineProperty(window, 'workbench', { configurable: true, value: { readWorkspaceOfficePreview: read, readWorkspaceOfficeLayout: vi.fn().mockResolvedValue({ previewUrl: 'about:blank' }), cancelWorkspaceOfficePreview: cancel } })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboard } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    stopReceiving = receiveComposerInsertions(inserted)
  })

  afterEach(() => { act(() => root.unmount()); container.remove(); stopReceiving(); useWorkbenchStore.setState(initialState); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  const mount = async (name?: string) => {
    await act(async () => root.render(<MemoryRouter><OfficeFileViewer file={file(name)} resourceKey={`resource:${name ?? 'budget.xlsx'}`} workspacePath="F:/office" onOpenInSystem={openExternal} /></MemoryRouter>))
    if (name?.endsWith('.docx') || name?.endsWith('.pptx')) await act(async () => { const select = container.querySelector<HTMLSelectElement>('select[aria-label="查看方式"]')!; select.value = 'content'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  }

  it('selects a real rectangular cell range, copies its Host TSV and quotes it through the shared composer insertion owner', async () => {
    await mount()
    expect(container.querySelectorAll('[role="gridcell"]')).toHaveLength(9)
    await act(async () => container.querySelector<HTMLElement>('[data-office-cell="B2"]')!.click())
    await act(async () => container.querySelector('[data-office-cell="C3"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })))
    expect(container.querySelectorAll('[aria-selected="true"][role="gridcell"]')).toHaveLength(4)
    expect(container.textContent).toContain('B2:C3')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多预览操作"]')!.click())
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === '复制内容')!.click())
    expect(read).toHaveBeenLastCalledWith('F:/office', 'budget.xlsx', expect.objectContaining({ mode: 'text', sheetIndex: 0, expectedRevision: 'revision-1', range: { startRow: 1, startColumn: 1, endRow: 2, endColumn: 2 } }), null)
    expect(clipboard).toHaveBeenCalledWith('2140\t5.6%\n38240\t50.0%')
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')].find((button) => button.textContent === '添加到对话')!.click())
    expect(inserted).toHaveBeenCalledWith({ kind: 'quote', quote: { sourceRole: 'user', scope: 'selection', text: '2140\t5.6%\n38240\t50.0%', sourceLabel: 'budget.xlsx · 预算!B2:C3', source: { workspacePath: 'F:/office', relativePath: 'budget.xlsx' } } })
    expect(useWorkbenchStore.getState().messages).toEqual([])
  })

  it('switches actual worksheets and cancels an obsolete read when the file changes', async () => {
    await mount()
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((button) => button.textContent === '按会话')!.click())
    expect(container.querySelector('[data-office-cell="A1"]')?.textContent).toBe('会话一')
    let resolveOld!: (value: WorkspaceOfficePreview) => void
    read.mockImplementationOnce(() => new Promise<WorkspaceOfficePreview>((resolve) => { resolveOld = resolve })).mockResolvedValueOnce({ kind: 'document', revision: 'new', text: 'Current document', nodes: [{ type: 'element', tag: 'p', children: [{ type: 'text', text: 'Current document' }] }], warnings: [] })
    await mount('old.xlsx')
    const oldId = read.mock.calls.at(-1)![2].requestId
    await mount('current.docx')
    await act(async () => resolveOld(sheet()))
    expect(cancel).toHaveBeenCalledWith(oldId)
    expect(container.textContent).toContain('Current document')
    expect(container.querySelector('[role="grid"]')).toBeNull()
  })

  it('removes selection overlays and cancels an unfinished read when the Office tab is hidden', async () => {
    const show = async (visible: boolean) => act(async () => root.render(<MemoryRouter><NativeSurfaceVisibilityProvider visible><OfficeFileViewer file={file()} workspacePath="F:/office" visible={visible} /><NativeProbe /></NativeSurfaceVisibilityProvider></MemoryRouter>))
    await show(true)
    await act(async () => container.querySelector<HTMLElement>('[data-office-cell="B2"]')!.click())
    expect(document.querySelector('[aria-label="文件选区操作"]')).not.toBeNull()
    expect(container.querySelector('output')?.getAttribute('data-native-visible')).toBe('false')
    await show(false)
    expect(document.querySelector('[aria-label="文件选区操作"]')).toBeNull()
    expect(container.querySelector('output')?.getAttribute('data-native-visible')).toBe('true')
    read.mockImplementationOnce(() => new Promise(() => undefined))
    await show(true)
    const pendingId = [...read.mock.calls].reverse().find((call) => call[2].mode !== 'text')![2].requestId
    await show(false)
    expect(cancel).toHaveBeenCalledWith(pendingId)
  })

  it('renders semantic Word blocks without active markup and shows actual presentation pages', async () => {
    read.mockResolvedValueOnce({ kind: 'document', revision: 'doc', text: 'Document heading\nParagraph', nodes: [{ type: 'element', tag: 'h2', children: [{ type: 'text', text: 'Document heading' }] }, { type: 'element', tag: 'p', children: [{ type: 'text', text: '<script>must remain text</script>' }] }, { type: 'element', tag: 'table', children: [{ type: 'element', tag: 'tr', children: [{ type: 'element', tag: 'td', children: [{ type: 'text', text: 'Cell' }] }] }] }], warnings: [] })
    await mount('document.docx')
    expect(container.querySelector('h2')?.textContent).toBe('Document heading')
    expect(container.querySelector('script, iframe')).toBeNull()
    expect(container.querySelector('tbody td')?.textContent).toBe('Cell')
    read.mockResolvedValue({ kind: 'slides', revision: 'slides', aspectRatio: 16 / 9, slides: [{ index: 0, title: 'First actual slide', paragraphs: ['First actual slide', 'Its retained text'] }, { index: 1, title: 'Second actual slide', paragraphs: ['Second actual slide'] }] })
    await mount('slides.pptx')
    expect(container.querySelectorAll('.office-slide')).toHaveLength(2)
    expect(container.querySelector('[aria-label="复制内容"]')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('.office-slide')!.click())
    expect(container.querySelector('.office-slide__text')?.textContent).toContain('Its retained text')
  })

  it('copies the Host document text including marked source image descriptions without presenting placeholders as prose', async () => {
    const text = 'Before\n[Image description: Revenue doubled]\nAfter'
    read.mockImplementation(async (_folder: string, _path: string, options: WorkspaceOfficePreviewOptions) => options.mode === 'text'
      ? { kind: 'text', revision: 'doc', text }
      : { kind: 'document', revision: 'doc', text, nodes: [{ type: 'element', tag: 'img', alt: 'Revenue doubled', children: [] }, { type: 'element', tag: 'img', alt: 'Embedded image unavailable', children: [] }], warnings: ['Image unavailable'] })
    await mount('images.docx')
    expect(container.textContent).toContain('Revenue doubled')
    expect(container.textContent).toContain('Image unavailable')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多预览操作"]')!.click())
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === '复制内容')!.click())
    expect(clipboard).toHaveBeenCalledWith(text)
  })
})

describe('OfficePreviewSwitcher', () => {
  let root: Root, container: HTMLDivElement
  const read = vi.fn(), attachment = vi.fn(), cancel = vi.fn()
  const file = (modified = 1, name = 'report.docx') => createWorkspaceFileResource({ path: name, absolutePath: `F:/workspace/${name}`, extension: name.slice(name.lastIndexOf('.')), kind: 'binary', mimeType: 'application/octet-stream', content: '', byteLength: 30000, lastModifiedAt: modified, isText: false, isPreviewable: false, encoding: '', encodingConfidence: 'certain', encodingSource: 'empty', readMode: 'metadata' })
  const result = (key = 'one'): OfficeLayoutPreview => ({ previewUrl: `hbs-media://preview/${key}`, sourceHash: key, engine: { id: 'libreoffice', name: 'LibreOffice', available: true }, cached: false })
  const show = async (visible = true, modified = 1, source?: { sessionId: string; messageId: string; attachmentIndex: number }, name?: string) => act(async () => root.render(
    <OfficePreviewSwitcher file={file(modified, name)} workspacePath="F:/workspace" attachmentSource={source} visible={visible}
      content={active => <div data-content-visible={active}>可选择的完整内容</div>} />,
  ))
  const view = async (value: string) => act(async () => {
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="查看方式"]')!
    select.value = value; select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const action = async (label: string) => {
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多预览操作"]')!.click())
    await act(async () => {
      const button = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(element => element.textContent === label)
      expect(button).toBeDefined(); button!.click()
    })
  }

  beforeEach(() => {
    printed.mockClear()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    read.mockReset().mockResolvedValue(result()); attachment.mockReset().mockResolvedValue(result('attachment')); cancel.mockReset().mockResolvedValue(undefined)
    Object.defineProperty(window, 'workbench', { configurable: true, value: { readWorkspaceOfficeLayout: read, readChatAttachmentOfficeLayout: attachment, cancelWorkspaceOfficePreview: cancel } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('keeps one file row, opens Word directly and retains content plus print preview in the view menu', async () => {
    await show()
    expect(container.querySelector('[data-docx-preview]')).not.toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(container.querySelectorAll('.document-preview-header')).toHaveLength(1)
    expect(container.querySelector('.office-preview-switcher__note')).toBeNull()
    await view('print')
    expect(container.querySelector('[data-pdf-source]')?.getAttribute('data-pdf-source')).toContain('/one')
    await view('content')
    expect(container.querySelector('[data-content-visible]')?.getAttribute('data-content-visible')).toBe('true')
    await view('print')
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('refreshes normally, reconverts only explicitly, and never carries Word refresh into print', async () => {
    await show()
    await action('刷新预览')
    expect(read).not.toHaveBeenCalled()
    await view('print')
    expect(read.mock.calls.at(-1)![2]).toMatchObject({ refresh: false })
    await action('刷新预览')
    expect(read.mock.calls.at(-1)![2]).toMatchObject({ refresh: false })
    await action('重新转换预览')
    expect(read.mock.calls.at(-1)![2]).toMatchObject({ refresh: true })
  })

  it('explains a converter bootstrap failure with the original diagnostic in details', async () => {
    read.mockRejectedValueOnce(new Error('RuntimeCommandBrokerClientError: runtime_command_broker_bootstrap_invalid'))
    await show(true, 1, undefined, 'slides.pptx')
    const alert = container.querySelector('[role=alert]')!
    expect(alert.querySelector('.office-preview-switcher__state-title')?.textContent).toContain('无法启动文档转换组件')
    expect(alert.querySelectorAll('details')).toHaveLength(1)
    expect(alert.querySelector('.office-preview-switcher__diagnostics code')?.textContent).toContain('runtime_command_broker_bootstrap_invalid')
  })

  it('updates changed files, cancels obsolete requests and ignores old completions', async () => {
    let resolveOld!: (value: OfficeLayoutPreview) => void
    read.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve })).mockResolvedValueOnce(result('new'))
    await show(); await view('print')
    const id = read.mock.calls[0][2].requestId
    await show(true, 2)
    expect(cancel).toHaveBeenCalledWith(id)
    expect(container.querySelector('[data-pdf-source]')?.getAttribute('data-pdf-source')).toContain('/new')
    await act(async () => resolveOld(result('old')))
    expect(container.querySelector('[data-pdf-source]')?.getAttribute('data-pdf-source')).toContain('/new')
  })

  it('cancels immediately and resumes with a cacheable request after hide and reopen', async () => {
    read.mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValueOnce(result('reopened'))
    await show(); await view('print')
    const id = read.mock.calls[0][2].requestId
    await action('取消')
    expect(cancel).toHaveBeenCalledWith(id)
    expect(container.textContent).toContain('已取消预览')
    await show(false); await show(true)
    expect(read.mock.calls.at(-1)![2]).toMatchObject({ refresh: false })
    expect(container.querySelector('[data-pdf-source]')?.getAttribute('data-pdf-source')).toContain('/reopened')
  })

  it('uses retained attachment identity and preserves the table after conversion failure', async () => {
    const source = { sessionId: 'session', messageId: 'message', attachmentIndex: 0 }
    attachment.mockRejectedValueOnce(new Error('文档渲染组件下载失败'))
    await show(true, 1, source, 'budget.xlsx'); await view('layout')
    expect(attachment).toHaveBeenCalledWith(source, expect.objectContaining({ requestId: expect.any(String) }))
    expect(read).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('下载失败')
    await view('content')
    expect(container.querySelector('[data-content-visible]')?.getAttribute('data-content-visible')).toBe('true')
  })

  it.each(['budget.xlsm', 'budget.ods', 'data.tsv'])('opens %s in content without requesting an unsupported or unnecessary layout', async (name) => {
    await show(true, 1, undefined, name)
    expect(container.querySelector('[data-content-visible]')?.getAttribute('data-content-visible')).toBe('true')
    expect(read).not.toHaveBeenCalled()
    if (name.endsWith('.xlsm')) {
      await view('layout')
      expect(read).toHaveBeenCalledWith('F:/workspace', name, expect.objectContaining({ requestId: expect.any(String) }), undefined)
    } else expect(container.querySelector('select[aria-label="查看方式"]')).toBeNull()
  })

  it('retains Word-family layout and content choices for DOCM', async () => {
    await show(true, 1, undefined, 'report.docm')
    expect(container.querySelector('[data-docx-preview]')).not.toBeNull()
    expect(read).not.toHaveBeenCalled()
    await view('content')
    expect(container.querySelector('[data-content-visible]')?.getAttribute('data-content-visible')).toBe('true')
  })

  it('keeps PPTM content available after its default presentation layout fails', async () => {
    read.mockRejectedValueOnce(new Error('Layout unavailable'))
    await show(true, 1, undefined, 'slides.pptm')
    expect(read).toHaveBeenCalledWith('F:/workspace', 'slides.pptm', expect.any(Object), undefined)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Layout unavailable')
    await view('content')
    expect(container.querySelector('[data-content-visible]')?.getAttribute('data-content-visible')).toBe('true')
  })

  it('portals controls into the existing file row and supplies its more menu without a second toolbar', async () => {
    const host = document.createElement('span'); container.before(host)
    const handle = createRef<DocumentPreviewHandle>()
    try {
      await act(async () => root.render(<OfficePreviewSwitcher ref={handle} file={file()} workspacePath="F:/workspace" toolbarHost={host} content={() => null} />))
      expect(container.querySelector('select')).toBeNull()
      expect(host.querySelectorAll('select')).toHaveLength(2)
      expect(container.querySelector('.document-preview-header')).toBeNull()
      expect(handle.current!.getActions().map(item => item.label)).toContain('打印…')
      expect(handle.current!.getActions().map(item => item.label)).toContain('刷新预览')
    } finally { host.remove() }
  })

  it('does not print later after the user cancels print preparation and reopens print preview', async () => {
    read.mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValueOnce(result('reopened'))
    await show(); await action('打印…'); await action('取消')
    await view('layout'); await view('print')
    expect(container.querySelector('[data-pdf-source]')?.getAttribute('data-print-request')).toBe('0')
    expect(printed).not.toHaveBeenCalled()
  })

  it('does not replay a completed print after conversion fails and the preview is retried', async () => {
    await show(); await action('打印…')
    expect(printed).toHaveBeenCalledTimes(1)
    read.mockRejectedValueOnce(new Error('conversion failed')).mockResolvedValueOnce(result('retried'))
    await action('刷新预览')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('conversion failed')
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '重试')!.click())
    expect(printed).toHaveBeenCalledTimes(1)
    await view('layout'); await action('打印…')
    expect(printed.mock.calls).toEqual([[1], [2]])
  })

  it('offers one-click switch to content overview while PPTX layout conversion is still loading', async () => {
    read.mockImplementationOnce(() => new Promise(() => undefined))
    await show(true, 1, undefined, 'deck.pptx')
    expect(container.textContent).toContain('正在生成版式预览…')
    const quickContentBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === '先看内容速览')
    expect(quickContentBtn).toBeDefined()
    await act(async () => quickContentBtn!.click())
    expect(container.querySelector('[data-content-visible]')?.getAttribute('data-content-visible')).toBe('true')
  })
})

describe('opaque media preview viewers', () => {
  const opaquePreviewUrl = 'hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503'

  function createFile(overrides: Partial<WorkspaceFileResource>): WorkspaceFileResource {
    return {
      path: 'asset.png', absolutePath: 'C:\\workspace\\asset.png', kind: 'image', mimeType: 'image/png',
      extension: '.png', content: '', byteLength: 1024, encoding: '', encodingConfidence: 'certain',
      encodingSource: 'empty', isText: false, isPreviewable: true, previewUrl: opaquePreviewUrl,
      readMode: 'full', openKind: 'image',
      ...overrides,
    }
  }

  beforeEach(() => {
    vi.stubGlobal('window', { workbench: undefined })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('passes the opaque URL directly to the image element', () => {
    const markup = renderToStaticMarkup(<ImageFileViewer file={createFile({})} />)
    expect(markup).toContain(`src="${opaquePreviewUrl}"`)
  })

  it('passes the issued URL to the shared PDF renderer without adding a native toolbar', async () => {
    const element = <PdfFileViewer file={createFile({ path: 'document.pdf', absolutePath: 'C:\\workspace\\document.pdf', kind: 'pdf', mimeType: 'application/pdf', extension: '.pdf', openKind: 'pdf' })} />
    renderToStaticMarkup(element)
    await vi.dynamicImportSettled()
    const markup = renderToStaticMarkup(element)
    expect(markup).toContain(`data-pdf-source="${opaquePreviewUrl}"`)
    expect(markup).not.toContain('<iframe')
  })

  it.each([
    [{ path: 'track.mp3', absolutePath: 'C:\\workspace\\track.mp3', kind: 'audio' as const, mimeType: 'audio/mpeg', extension: '.mp3', openKind: 'audio' as const }, 'audio'],
    [{ path: 'clip.mp4', absolutePath: 'C:\\workspace\\clip.mp4', kind: 'video' as const, mimeType: 'video/mp4', extension: '.mp4', openKind: 'video' as const }, 'video'],
  ])('passes the opaque URL directly to the %s player', (overrides, elementName) => {
    const markup = renderToStaticMarkup(<MediaFileViewer file={createFile(overrides)} />)
    expect(markup).toContain(`<${elementName}`)
    expect(markup).toContain(`src="${opaquePreviewUrl}"`)
  })
})
