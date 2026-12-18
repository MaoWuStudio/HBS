// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { WorkbenchUiContext, type WorkbenchUi } from '@/components/ui/workbenchUi'
import { createWorkspaceFileResource } from '@/features/files/fileOpenRegistry'
import { useFilesViewMutationController, type FilesViewMutationController } from '@/features/files/FilesViewMutationController'
import type { FilesViewWorkspaceController } from '@/features/files/FilesViewWorkspaceController'
import { CsvFileViewer } from './CsvFileViewer'
import { DocxFilePreview } from './DocxFilePreview'
import { downloadPdf, printPdf } from './pdfDocumentActions'
import { StructuredDataFileViewer } from './StructuredDataFileViewer'

const docxRender = vi.hoisted(() => vi.fn(async (bytes: Uint8Array, target: HTMLElement) => { target.textContent = new TextDecoder().decode(bytes) }))
const docxLinks = vi.hoisted(() => ({ open: vi.fn(), toast: vi.fn() }))

vi.mock('./MonacoCodePane', () => ({
  MonacoCodePane: ({ content, language }: { content: string; language?: string }) => (
    <pre data-source data-language={language}>{content}</pre>
  ),
}))
vi.mock('docx-preview', () => ({ renderAsync: docxRender, defaultOptions: { h: (text: string) => document.createTextNode(text) } }))
vi.mock('@/features/browser/browserWorkbenchBridge', () => ({ openPreferredBrowserLink: docxLinks.open }))
vi.mock('pdfjs-dist', () => ({ AnnotationMode: { ENABLE_STORAGE: 3 } }))
vi.mock('@/store', () => ({
  useWorkbenchStore: Object.assign(
    () => false,
    { getState: () => ({ addToast: docxLinks.toast }) },
  ),
}))

describe('CSV file preview records', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  function render(content: string) {
    const file = createWorkspaceFileResource({ path: 'records.csv', absolutePath: 'F:/records.csv', kind: 'text', mimeType: 'text/csv', extension: '.csv', content, byteLength: Buffer.byteLength(content), encoding: 'utf-8', encodingConfidence: 'high', encodingSource: 'utf8', isText: true, isPreviewable: true, readMode: 'full' })
    act(() => root.render(<CsvFileViewer file={file} />))
    return file
  }
  const body = () => [...container.querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent))

  it.each(['\n', '\r\n', '\r'])('keeps a quoted %j inside its cell across record boundaries', (newline) => {
    const content = `name,note,empty\r\nA,"first${newline}second",\r\nB,"say ""hello"", then leave",\r\n`
    const file = render(content)
    expect(body()).toEqual([['A', `first${newline}second`, ''], ['B', 'say "hello", then leave', '']])
    expect([...container.querySelectorAll('th')].map(cell => cell.textContent)).toEqual(['name', 'note', 'empty'])
    act(() => [...container.querySelectorAll('button')].find(button => button.textContent === 'Source')!.click())
    expect(container.querySelector('[data-source]')?.textContent).toBe(content)
    expect(file.content).toBe(content)
  })

  it('keeps quoted empty records, significant spaces and numeric source text', () => {
    render('id,note\n\n00123,"  padded  "\n9007199254740993,""\n"",""\n')
    expect(body()).toEqual([['00123', '  padded  '], ['9007199254740993', ''], ['', '']])
  })

  it('keeps multiline headers and a final record without a line ending', () => {
    render('"first\nname",last\nAlice,Smith')
    expect(container.querySelector('th')?.textContent).toBe('first\nname')
    expect(body()).toEqual([['Alice', 'Smith']])
  })

  it('preserves ragged rows that have more columns than the header row with synthesized Column N headers', () => {
    render('id,name\n1,Alice,extra-a,extra-b\n2,Bob,only-one-extra\n')
    const headers = [...container.querySelectorAll('th')]
    expect(headers.map(cell => cell.textContent)).toEqual(['id', 'name', 'Column 3', 'Column 4'])
    expect(headers.every(cell => cell.getAttribute('scope') === 'col')).toBe(true)
    expect(body()).toEqual([
      ['1', 'Alice', 'extra-a', 'extra-b'],
      ['2', 'Bob', 'only-one-extra', ''],
    ])
  })
})

describe('structured file preview fidelity', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  function render(content: string, extension = 'json') {
    const file = createWorkspaceFileResource({ path: `data.${extension}`, absolutePath: `F:/data.${extension}`, kind: 'text', mimeType: `application/${extension}`, extension: `.${extension}`, content, byteLength: Buffer.byteLength(content), encoding: 'utf-8', encodingConfidence: 'high', encodingSource: 'utf8', isText: true, isPreviewable: true, readMode: 'full' })
    act(() => root.render(<StructuredDataFileViewer file={file} />))
    return file
  }
  const displayed = () => container.querySelector('pre')?.textContent

  it('formats JSON without changing precise numbers, duplicate keys, key order or escapes', () => {
    const content = '{"id":9007199254740993,"huge":1e400,"tiny":1e-400,"negative":-0,"decimal":1.2300,"label":"\\u4e2d,\\\"[]{}","key":1,"key":2,"2":true,"1":null}'
    const file = render(content)
    expect(displayed()).toBe([
      '{', '  "id": 9007199254740993,', '  "huge": 1e400,', '  "tiny": 1e-400,', '  "negative": -0,',
      '  "decimal": 1.2300,', '  "label": "\\u4e2d,\\\"[]{}",', '  "key": 1,', '  "key": 2,', '  "2": true,', '  "1": null', '}',
    ].join('\n'))
    act(() => [...container.querySelectorAll('button')].find(button => button.textContent === 'Source')!.click())
    expect(displayed()).toBe(content)
    expect(file.content).toBe(content)
  })

  it('formats nested collections and empty values without changing string whitespace', () => {
    render('{"items":[{},[],{"value":"  spaced  "}],"tail":[]}')
    expect(displayed()).toBe('{\n  "items": [\n    {},\n    [],\n    {\n      "value": "  spaced  "\n    }\n  ],\n  "tail": []\n}')
  })

  it.each(['1e400', '" a \\n b "', 'true', 'null', '{}', '[]'])('preserves a top-level JSON value %s', content => {
    render(content)
    expect(displayed()).toBe(content)
  })

  it.each(['{"unfinished":', '{"trailing":1,}', '{/* comment */"value":1}'])('keeps malformed or extended JSON source unchanged', content => {
    render(content)
    expect(displayed()).toBe(content)
  })

  it.each([
    '<root xml:space="preserve"><v>  left  </v><v><![CDATA[a < b > c]]></v></root>',
    '<root>Hello <b>world</b> !<value attr="a > b">one</value><!-- comment > text --></root>',
    '<?xml version="1.0"?>\r\n<root>\r\n\t<value>  text  </value>\r\n</root>',
  ])('preserves XML character data, markup and original whitespace', content => {
    render(content, 'xml')
    expect(container.querySelector('pre')?.getAttribute('data-language')).toBe('xml')
    expect(displayed()).toBe(content)
  })
})

describe('DocxFilePreview', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    docxLinks.open.mockReset().mockResolvedValue(undefined)
  })
  afterEach(() => { Reflect.deleteProperty(window, 'workbench'); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  const file = (modified: number) => createWorkspaceFileResource({ path: 'report.docx', absolutePath: 'F:/workspace/report.docx', extension: '.docx', kind: 'binary', mimeType: 'application/octet-stream', content: '', byteLength: 200, lastModifiedAt: modified, isText: false, isPreviewable: false, encoding: '', encodingConfidence: 'certain', encodingSource: 'empty', readMode: 'metadata' })

  it('reads authorized bytes, ignores an obsolete render, cancels hidden readers and uses retained attachment identity on reopen', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    const host = document.createElement('div'); document.body.append(host)
    const root = createRoot(host), cancel = vi.fn().mockResolvedValue(undefined)
    let old!: (value: unknown) => void
    const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { old = resolve }))
      .mockResolvedValue({ kind: 'docx', content: btoa('new document'), revision: 'new' })
    const attached = vi.fn().mockResolvedValue({ kind: 'docx', content: btoa('retained original'), revision: 'attachment' })
    Object.defineProperty(window, 'workbench', { configurable: true, value: { readWorkspaceOfficePreview: read, readChatAttachmentOfficePreview: attached, cancelWorkspaceOfficePreview: cancel } })
    const source = { sessionId: 'session', messageId: 'message', attachmentIndex: 0 }
    const show = (modified: number, visible = true, attachment = false) => act(async () => root.render(<DocxFilePreview file={file(modified)} workspacePath="F:/workspace" generation={0} visible={visible} attachmentSource={attachment ? source : undefined} />))
    try {
      await show(1)
      const frame = host.querySelector('iframe')!
      frame.contentDocument!.body.innerHTML = '<div id="styles"></div><main id="pages"></main>'
      await act(async () => frame.dispatchEvent(new Event('load')))
      await show(2)
      expect(read).toHaveBeenCalledWith('F:/workspace', 'report.docx', expect.objectContaining({ mode: 'docx' }), undefined)
      const first = read.mock.calls[0][2].requestId
      await show(3)
      expect(cancel).toHaveBeenCalledWith(first)
      expect(frame.contentDocument!.getElementById('pages')!.textContent).toBe('new document')
      await act(async () => old({ kind: 'docx', content: btoa('old document'), revision: 'old' }))
      expect(frame.contentDocument!.getElementById('pages')!.textContent).toBe('new document')
      await show(3, false)
      const reads = read.mock.calls.length
      await show(3, true, true)
      expect(attached).toHaveBeenCalledWith(source, expect.objectContaining({ mode: 'docx' }))
      expect(read).toHaveBeenCalledTimes(reads)
      expect(frame.contentDocument!.getElementById('pages')!.textContent).toBe('retained original')
      expect(frame.getAttribute('sandbox')).toBe('allow-same-origin')
      expect(frame.srcdoc).toContain("default-src 'none'")
    } finally { act(() => root.unmount()); host.remove() }
  })

  it('opens styled hyperlinks, follows local bookmarks and reports browser failures without navigating the preview', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    const host = document.createElement('div'); document.body.append(host)
    const root = createRoot(host)
    const read = vi.fn().mockResolvedValue({ kind: 'docx', content: btoa('links'), revision: 'links' })
    Object.defineProperty(window, 'workbench', { configurable: true, value: { readWorkspaceOfficePreview: read, cancelWorkspaceOfficePreview: vi.fn().mockResolvedValue(undefined) } })
    docxRender.mockImplementationOnce(async (_bytes, target) => {
      target.innerHTML = '<a href="https://www.koodoreader.com/en" style="color:red"><span>红色链接</span></a><a href="http://example.com/blue" style="color:blue"><em>蓝色链接</em></a><a href="#section%3Aone">书签</a><span id="section:one">目标</span><a href="javascript:alert(1)">脚本</a><a href="file:///C:/private.txt">文件</a>'
    })
    const show = (visible = true) => act(async () => root.render(<DocxFilePreview file={file(1)} workspacePath="F:/workspace" generation={0} visible={visible} />))
    try {
      await show()
      const frame = host.querySelector('iframe')!, doc = frame.contentDocument!
      doc.body.innerHTML = '<div id="styles"></div><main id="pages"></main>'
      await act(async () => frame.dispatchEvent(new Event('load')))
      await show(false); await show()
      const anchors = [...doc.querySelectorAll('a')]
      const activate = async (element: Element, type = 'click', button = 0) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, button })
        await act(async () => { element.dispatchEvent(event) })
        expect(event.defaultPrevented).toBe(true)
      }
      await activate(anchors[0].querySelector('span')!)
      await activate(anchors[1].querySelector('em')!)
      expect(docxLinks.open.mock.calls).toEqual([[{ url: 'https://www.koodoreader.com/en' }], [{ url: 'http://example.com/blue' }]])
      await activate(anchors[0], 'auxclick', 1)
      expect(docxLinks.open).toHaveBeenCalledTimes(3)
      const scroll = vi.fn()
      doc.getElementById('section:one')!.scrollIntoView = scroll
      await activate(anchors[2])
      expect(scroll).toHaveBeenCalledOnce()
      await activate(anchors[3]); await activate(anchors[4])
      expect(docxLinks.open).toHaveBeenCalledTimes(3)
      docxLinks.open.mockRejectedValueOnce(new Error('浏览器未能打开链接'))
      await activate(anchors[1])
      expect(docxLinks.toast).toHaveBeenCalledWith({ type: 'error', message: '浏览器未能打开链接' })
      expect(frame.hidden).toBe(false)
      expect(frame.contentDocument).toBe(doc)
      expect(frame.getAttribute('sandbox')).toBe('allow-same-origin')
      await show(false); await show()
      await activate(anchors[0])
      expect(docxLinks.open).toHaveBeenCalledTimes(5)
      expect(read).toHaveBeenCalledOnce()
    } finally { act(() => root.unmount()); host.remove() }
  })
})

describe('pdfDocumentActions', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

  it('downloads original bytes until form values change, then saves those values into the download', async () => {
    vi.useFakeTimers()
    const bytes = Uint8Array.of(37, 80, 68, 70), saved = Uint8Array.of(37, 80, 68, 70, 1)
    const getData = vi.fn().mockResolvedValue(bytes), saveDocument = vi.fn().mockResolvedValue(saved)
    const file = { annotationStorage: { size: 0 }, getData, saveDocument } as unknown as PDFDocumentProxy
    const create = vi.fn().mockReturnValue('blob:download'), revoke = vi.fn()
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
    const clicked: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.download) })
    await downloadPdf(file, 'docs/reports/report.docx')
    expect(getData).toHaveBeenCalledOnce(); expect(saveDocument).not.toHaveBeenCalled()
    expect(create.mock.calls[0][0].size).toBe(bytes.length)
    Object.defineProperty(file.annotationStorage, 'size', { value: 1 })
    await downloadPdf(file, 'docs\\reports\\report.pdf')
    expect(saveDocument).toHaveBeenCalledOnce()
    expect(create.mock.calls[1][0].size).toBe(saved.length)
    expect(clicked).toEqual(['report.pdf', 'report.pdf'])
    await vi.runAllTimersAsync()
    expect(revoke).toHaveBeenCalledTimes(2)
  })

  it('downloads the precise byte range returned by the PDF save API', async () => {
    vi.useFakeTimers()
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:test'), revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const bytes = Uint8Array.of(4, 5, 6, 7).subarray(1, 3)
    const saveDocument = vi.fn().mockResolvedValue(bytes)
    await downloadPdf({ annotationStorage: { size: 1 }, saveDocument } as unknown as PDFDocumentProxy, 'folder/x.pdf')
    const [blob] = createObjectURL.mock.calls[0]!
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(Uint8Array.of(5, 6))
    vi.runAllTimers()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test')
  })

  it('prints every page in order and shares named paper rules only for matching dimensions', async () => {
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:print', revokeObjectURL })
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob(['png'])))
    const sizes = [[300, 400], [400, 300], [300, 400], [300, 400]]
    const render = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
    const pdf = { numPages: sizes.length, annotationStorage: { print: {} }, getPage: async (number: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: sizes[number - 1]![0]! * scale, height: sizes[number - 1]![1]! * scale }), render,
    }) } as unknown as PDFDocumentProxy
    let printed = false
    await printPdf(pdf, new AbortController().signal, number => {
      if (number !== 1) return
      const frame = document.querySelector('iframe')!, child = frame.contentWindow as Window & typeof globalThis
      Object.defineProperty(child.HTMLImageElement.prototype, 'decode', { configurable: true, value: () => Promise.resolve() })
      child.focus = () => {}
      child.print = () => {
        const imgs = [...child.document.images]
        expect(imgs.map(img => [img.style.width, img.style.height])).toEqual(sizes.map(([w, h]) => [w + 'pt', h + 'pt']))
        expect(new Set(imgs.map(img => img.style.page)).size).toBe(2)
        expect(imgs[0]!.style.page).toBe(imgs[2]!.style.page)
        expect(child.document.querySelector('style')!.textContent!.match(/@page /gu)).toHaveLength(2)
        child.dispatchEvent(new child.Event('afterprint'))
        printed = true
      }
    })
    expect(printed).toBe(true)
    expect(render).toHaveBeenCalledTimes(4)
    expect(revokeObjectURL).toHaveBeenCalledTimes(4)
    expect(document.querySelector('iframe')).toBeNull()
  })
})

describe('FilesViewMutationController', () => {
  let root: Root | undefined
  let node: HTMLDivElement | undefined
  let controller: FilesViewMutationController
  let previousWorkbench: Window['workbench']

  beforeEach(() => {
    previousWorkbench = window.workbench
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    root = undefined
    node?.remove()
    node = undefined
    Object.defineProperty(window, 'workbench', { configurable: true, writable: true, value: previousWorkbench })
    vi.unstubAllGlobals()
  })

  async function fixture(visible = false) {
    const batch = vi.fn<NonNullable<Window['workbench']>['batchProcessWorkspaceFiles']>()
    const remove = vi.fn().mockResolvedValue({ path: 'docs/notes.txt', kind: 'file' })
    const ui = { confirm: vi.fn<WorkbenchUi['confirm']>().mockResolvedValue(false), notify: vi.fn(), tip: vi.fn() }
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      writable: true,
      value: { batchProcessWorkspaceFiles: batch, deleteWorkspaceEntry: remove } as unknown as Window['workbench'],
    })
    const workspace = {
      activeWorkspacePath: 'F:/workspace', batchTargets: ['source.png', 'missing.png'],
      activeWorkspace: { id: 'fixture', path: 'F:/workspace' },
      filesDraftOwnerScope: 'owner-a', workspaceFileOperationContext: { workspaceId: 'fixture', actor: 'user' },
      loadFileEditorPreferences: vi.fn(), loadFileExplorerExpandedPaths: vi.fn(), loadFileExplorerPinnedPaths: vi.fn(),
      loadFileRecoveryItems: vi.fn(), refreshDirectory: vi.fn().mockResolvedValue([]), notifyPathReferenceRisk: vi.fn(),
      setUnsavedDrafts: vi.fn(), setFileBaselineContents: vi.fn(), setUndoAvailabilityByPath: vi.fn(),
      setFileData: vi.fn(), setFileError: vi.fn(), monacoControllerRef: { current: null }, pinnedFilePaths: [],
      runWorkspacePathOperationJob: vi.fn().mockResolvedValue({ path: 'docs', kind: 'folder' }),
      persistFileExplorerExpandedPaths: vi.fn(), expandedFolderPaths: [], pushFileOperationHistory: vi.fn(),
      selectedFile: 'docs/notes.txt', currentFileResource: { path: 'docs/notes.txt', lastModifiedAt: 123 },
      fileTree: [{ name: 'notes.txt', path: 'docs/notes.txt', isFolder: false }, { name: 'docs', path: 'docs', isFolder: true }],
      availableOpenStrategies: [], revealedPathAttemptsRef: { current: new Set<string>() },
      addToast: vi.fn(), setBatchProcessing: vi.fn(), loadFileTree: vi.fn().mockResolvedValue([]),
      loadPathAncestors: vi.fn().mockResolvedValue([]), loadFileContent: vi.fn().mockResolvedValue(undefined),
      setSelectedFile: vi.fn(), setSessionFocus: vi.fn(), openFileInWorksurface: vi.fn(),
      sessionFocus: { path: null }, filesWorksurface: { selectedPath: 'docs/notes.txt', editor: true },
      t: (key: string, values?: unknown) => `${key}:${JSON.stringify(values ?? {})}`,
    }
    function Harness({ shown }: { shown: boolean }) {
      controller = useFilesViewMutationController({ ...workspace } as unknown as FilesViewWorkspaceController, { visible: shown, keyboardShortcuts: false })
      return null
    }
    node = document.createElement('div')
    document.body.appendChild(node)
    root = createRoot(node)
    const render = (shown = visible) => act(async () => {
      root!.render(<WorkbenchUiContext.Provider value={ui}><Harness shown={shown} /></WorkbenchUiContext.Provider>)
    })
    await render()
    return { batch, workspace, render, remove, confirm: ui.confirm }
  }

  it('keeps the existing recycle, permanent and grouped folder deletion routes', async () => {
    const { workspace, remove, confirm } = await fixture(true)
    await controller.handleDeleteEntry('docs/notes.txt')
    expect(remove).not.toHaveBeenCalled()
    expect(confirm.mock.lastCall?.[0]).toMatchObject({
      body: expect.stringContaining('confirmRecycleDelete:{"name":"docs/notes.txt"}'),
      label: expect.stringContaining('files.sourceEditor.delete'), tone: 'danger',
    })
    confirm.mockResolvedValueOnce(true)
    await controller.handleDeleteEntry('docs/notes.txt', true)
    expect(confirm.mock.lastCall?.[0]).toMatchObject({
      body: expect.stringContaining('confirmPermanentDelete:{"name":"docs/notes.txt"}'),
      label: expect.stringContaining('trashCenter.permanentDelete'), tone: 'danger',
    })
    expect(remove).toHaveBeenCalledExactlyOnceWith('F:/workspace', 'docs/notes.txt', true, workspace.workspaceFileOperationContext)
    await controller.handleDeleteEntry('docs', false, { skipConfirm: true, operationGroupId: 'group' })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(workspace.runWorkspacePathOperationJob).toHaveBeenCalledExactlyOnceWith({
      folderPath: 'F:/workspace', operation: 'delete', relativePath: 'docs', permanent: false,
      context: { ...workspace.workspaceFileOperationContext, operationGroupId: 'group' },
    })
  })

  it.each(['workspace', 'owner', 'selection', 'target', 'revision', 'hide'])('invalidates a delete decision on %s change', async change => {
    const { workspace, remove, confirm, render } = await fixture(true)
    let resolve!: (answer: boolean) => void
    confirm.mockReturnValueOnce(new Promise<boolean>(done => { resolve = done }))
    const pending = controller.handleDeleteEntry('docs/notes.txt', true)
    if (change === 'workspace') workspace.activeWorkspacePath = 'F:/other'
    if (change === 'owner') workspace.filesDraftOwnerScope = 'owner-b'
    if (change === 'selection') workspace.selectedFile = 'docs'
    if (change === 'target') workspace.fileTree = []
    if (change === 'revision') workspace.currentFileResource = { ...workspace.currentFileResource, lastModifiedAt: 456 }
    await render(change !== 'hide')
    expect(confirm.mock.lastCall?.[0].signal?.aborted).toBe(true)
    resolve(true)
    await pending
    expect(remove).not.toHaveBeenCalled()
    expect(workspace.runWorkspacePathOperationJob).not.toHaveBeenCalled()
    expect(workspace.setUnsavedDrafts).not.toHaveBeenCalled()
  })

  it('rechecks a single target once and suppresses repeated deletion while the bridge is busy', async () => {
    const { workspace, remove, confirm } = await fixture(true)
    let accept!: (answer: boolean) => void, finish!: () => void
    confirm.mockReturnValueOnce(new Promise<boolean>(done => { accept = done }))
    remove.mockReturnValueOnce(new Promise<void>(done => { finish = done }))
    const pending = controller.handleDeleteEntry('docs/notes.txt')
    await controller.handleDeleteEntry('docs/notes.txt')
    expect(confirm).toHaveBeenCalledOnce()
    accept(true)
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce())
    await controller.handleDeleteEntry('docs/notes.txt')
    expect(confirm).toHaveBeenCalledOnce()
    finish()
    await pending
    expect(remove).toHaveBeenCalledOnce()
    expect(workspace.pushFileOperationHistory).toHaveBeenCalledOnce()
  })

  it('announces committed batch counts before directory refresh and does not relabel an ancestor-read failure as processing failure', async () => {
    const { batch, workspace } = await fixture()
    batch.mockResolvedValue({ ok: false, operation: 'extract-ocr', total: 2, succeeded: 1, failed: 1, skipped: 0, items: [
      { sourcePath: 'source.png', operation: 'extract-ocr', ok: true, outputRelativePath: 'outputs/text.txt' },
      { sourcePath: 'missing.png', operation: 'extract-ocr', ok: false, message: 'missing' },
    ] })
    let release!: () => void
    workspace.loadFileTree.mockImplementation(() => new Promise<void>(resolve => { release = resolve }))
    workspace.loadPathAncestors.mockRejectedValue(new Error('directory unavailable'))
    const pending = controller.handleBatchProcessTargets('extract-ocr')
    await act(async () => { await Promise.resolve() })
    const earlyNotices = workspace.addToast.mock.calls.map(([notice]) => notice.message)
    release()
    await act(async () => { await pending })
    expect(earlyNotices).toEqual([expect.stringContaining('filesView.batch.completed:')])
    const notices = workspace.addToast.mock.calls.map(([notice]) => notice.message)
    expect(notices.filter(message => message.startsWith('filesView.batch.completed:'))).toHaveLength(1)
    expect(notices[0]).toContain('"succeeded":1,"failed":1')
    expect(notices).toContainEqual(expect.stringContaining('filesView.loadFileTreeFallback:'))
    expect(notices.some(message => message.startsWith('filesView.batch.failed:'))).toBe(false)
    expect(batch).toHaveBeenCalledOnce()
    expect(workspace.openFileInWorksurface).toHaveBeenCalledWith('outputs/text.txt', 'files')
    expect(workspace.loadFileContent).toHaveBeenCalledWith('F:/workspace', 'outputs/text.txt')
    expect(workspace.setBatchProcessing).toHaveBeenLastCalledWith(false)
  })

  it('reports an actual batch rejection as failed without opening a result or refreshing the tree', async () => {
    const { batch, workspace } = await fixture()
    batch.mockRejectedValue(new Error('permission denied'))
    await act(async () => { await controller.handleBatchProcessTargets('extract-ocr') })
    expect(workspace.addToast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('filesView.batch.failed:'), type: 'error' }))
    expect(workspace.loadFileTree).not.toHaveBeenCalled()
    expect(workspace.openFileInWorksurface).not.toHaveBeenCalled()
    expect(workspace.setBatchProcessing).toHaveBeenLastCalledWith(false)
  })
})
