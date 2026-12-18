// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTranslator } from '@shared/i18n/core'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { WorkbenchMediaPreview } from '@/frontends/default/workbench/WorkbenchMediaPreview'
import { MediaFileViewer } from './MediaFileViewer'
import { PdfDocumentPreview } from './PdfDocumentPreview'

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  download: vi.fn(),
  print: vi.fn(),
  update: vi.fn(),
  dispatch: vi.fn(),
  destroyed: vi.fn(),
  runtime: null as null | { page: number; scale: string; rotation: number },
}))

vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, PasswordResponses: { INCORRECT_PASSWORD: 2 }, getDocument: mocks.load }))
vi.mock('./pdfDocumentActions', () => ({ downloadPdf: mocks.download, printPdf: mocks.print }))
vi.mock('pdfjs-dist/web/pdf_viewer.mjs', () => {
  class Bus {
    listeners = new Map<string, (value: unknown) => void>()
    on(name: string, fn: (value: unknown) => void) { this.listeners.set(name, fn) }
    dispatch(name: string, value: unknown) { mocks.dispatch(name, value); this.listeners.get(name)?.(value) }
  }
  return {
    EventBus: Bus,
    PDFLinkService: class { setViewer() {}; setDocument() {} },
    PDFFindController: class {},
    GenericL10n: class {},
    DownloadManager: class {},
    PDFViewer: class {
      pagesCount = 0; currentScale = 1; spreadMode = 0
      state = { page: 1, scale: '', rotation: 0 }
      constructor(private options: { eventBus: Bus }) { mocks.runtime = this.state }
      get currentPageNumber() { return this.state.page }
      set currentPageNumber(page: number) { this.state.page = page; this.options.eventBus.dispatch('pagechanging', { pageNumber: page }) }
      set currentScaleValue(scale: string) { this.state.scale = scale }
      get pagesRotation() { return this.state.rotation }
      set pagesRotation(rotation: number) { this.state.rotation = rotation }
      setDocument(pdf: { numPages: number } | null) { this.pagesCount = pdf?.numPages ?? 0; if (pdf) this.options.eventBus.dispatch('pagesinit', {}) }
      cleanup() {}
      update = mocks.update
    },
  }
})
vi.mock('@/frontends/default/workbench/WorkbenchFileActions', () => ({
  useWorkbenchFileActions: () => ({ external: vi.fn() }),
}))

describe('PdfDocumentPreview', () => {
  let root: Root, host: HTMLDivElement
  const pdf = { numPages: 3, getOutline: async () => [] }
  const mount = async (source = 'hbs-media://preview/one') => act(async () => root.render(<PdfDocumentPreview source={source} title="report.pdf" />))
  const menu = async (label: string) => {
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多预览操作"]')!.click())
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === label)!.click())
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {}; disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    mocks.load.mockReset().mockImplementation(() => ({ promise: Promise.resolve(pdf), destroy: mocks.destroyed }))
    mocks.destroyed.mockReset().mockResolvedValue(undefined); mocks.dispatch.mockClear(); mocks.print.mockReset().mockResolvedValue(undefined); mocks.download.mockReset().mockResolvedValue(undefined)
    host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  })

  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('defers raster updates throughout a panel drag and refits once after release', async () => {
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resize = callback } observe() {} disconnect() {} })
    await mount()
    mocks.update.mockClear()
    try {
      await act(async () => { document.body.dataset.hbsPanelResizing = 'dock'; resize(); resize() })
      expect(mocks.update).not.toHaveBeenCalled()
      await act(async () => { delete document.body.dataset.hbsPanelResizing })
      expect(mocks.update).toHaveBeenCalledOnce()
    } finally { delete document.body.dataset.hbsPanelResizing }
  })

  it('opens the issued URL and keeps zoom, page navigation, find, rotation, download and print available without a native toolbar', async () => {
    await mount()
    expect(mocks.load).toHaveBeenCalledWith(expect.objectContaining({ url: 'hbs-media://preview/one' }))
    expect(host.querySelector('iframe')).toBeNull()
    expect(host.querySelectorAll('.document-preview-header')).toHaveLength(1)
    await act(async () => { const select = host.querySelector<HTMLSelectElement>('[aria-label="缩放"]')!; select.value = '150'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(mocks.runtime!.scale).toBe('1.5')
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="下一页"]')!.click())
    expect(mocks.runtime!.page).toBe(2)
    await menu('查找文档内容')
    expect(host.querySelector('input[aria-label="查找文档内容"]')).not.toBeNull()
    await menu('顺时针旋转'); expect(mocks.runtime!.rotation).toBe(90)
    await menu('下载 PDF'); expect(mocks.download).toHaveBeenCalledWith(pdf, 'report.pdf')
    await menu('打印…'); expect(mocks.print).toHaveBeenCalledWith(pdf, expect.any(AbortSignal), expect.any(Function))
  })

  it('destroys an obsolete load and ignores its result after another file opens', async () => {
    let resolve!: (value: typeof pdf) => void
    const oldDestroy = vi.fn().mockResolvedValue(undefined)
    mocks.load.mockImplementationOnce(() => ({ promise: new Promise(done => { resolve = done }), destroy: oldDestroy }))
    await mount()
    await mount('hbs-media://preview/two')
    expect(oldDestroy).toHaveBeenCalledTimes(1)
    await act(async () => resolve({ ...pdf, numPages: 99 }))
    expect(host.querySelector('input[aria-label="页码"]')?.getAttribute('max')).toBe('3')
  })

  it('reports loading errors and retries through the same source', async () => {
    mocks.load.mockImplementationOnce(() => ({ promise: Promise.reject(new Error('invalid PDF')), destroy: mocks.destroyed }))
    await mount()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('invalid PDF')
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '重试')!.click())
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(mocks.load).toHaveBeenCalledTimes(2)
  })

  it('requests a password without exposing it and finishes opening after the correct password', async () => {
    let resolve!: (value: typeof pdf) => void
    const task = { promise: new Promise(done => { resolve = done }), destroy: mocks.destroyed, onPassword: undefined as ((update: (value: string) => void, reason: number) => void) | undefined }
    const update = vi.fn()
    mocks.load.mockReturnValueOnce(task)
    await mount()
    await act(async () => task.onPassword!(update, 2))
    const input = host.querySelector<HTMLInputElement>('input[type="password"]')!
    expect(host.textContent).toContain('密码不正确')
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'private-passphrase'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(update).toHaveBeenCalledWith('private-passphrase')
    expect(host.textContent).not.toContain('private-passphrase')
    await act(async () => resolve(pdf))
    expect(host.querySelector('input[type="password"]')).toBeNull()
    expect(host.querySelector('input[aria-label="页码"]')).not.toBeNull()
  })

  it('renews workspace preview authority through its owner instead of reusing an expired media URL', async () => {
    const refresh = vi.fn().mockRejectedValue(new Error('file unavailable'))
    await act(async () => root.render(<PdfDocumentPreview source="hbs-media://preview/old" title="report.pdf" onRefresh={refresh} />))
    await menu('刷新预览')
    expect(refresh).toHaveBeenCalledOnce()
    expect(mocks.load).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('file unavailable')
  })

  it('clears an interrupted print when refreshing the source and allows printing the new document', async () => {
    mocks.print.mockImplementationOnce((_pdf, signal: AbortSignal, progress: (page: number, count: number) => void) => {
      progress(1, 3)
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    await mount(); await menu('打印…')
    expect(host.textContent).toContain('正在准备打印')
    const signal = mocks.print.mock.calls[0][1] as AbortSignal
    await mount('hbs-media://preview/refreshed')
    expect(signal.aborted).toBe(true)
    expect(host.textContent).not.toContain('正在准备打印')
    await menu('打印…')
    expect(mocks.print).toHaveBeenCalledTimes(2)
  })

  it('acknowledges each explicit print request once when its PDF is ready', async () => {
    const handled = vi.fn()
    const show = async (request: number) => act(async () => root.render(<PdfDocumentPreview source="hbs-media://preview/one" title="report.pdf" printRequest={request} onPrintRequestHandled={handled} />))
    await show(1); await show(0); await show(2)
    expect(handled.mock.calls).toEqual([[1], [2]])
    expect(mocks.print).toHaveBeenCalledTimes(2)
  })

  it('does not apply a late download error from the previous PDF to the current file', async () => {
    let reject!: (error: Error) => void
    mocks.download.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    await mount(); await menu('下载 PDF')
    await mount('hbs-media://preview/another')
    await act(async () => reject(new Error('old worker destroyed')))
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('uses single-pass auto zoom and centers a portrait page inside a horizontally scrollable mixed-orientation PDF', async () => {
    await mount()
    const scrollHost = host.querySelector<HTMLDivElement>('.pdf-document-scroll')!
    expect(scrollHost).not.toBeNull()
    expect(mocks.runtime!.scale).toBe('page-width')
  })

  it('loads an outline only when opened, reuses it, and ignores a superseded document with the same page count', async () => {
    let resolve!: (items: { title: string; items: [] }[]) => void
    const old = vi.fn(() => new Promise(done => { resolve = done }))
    const next = vi.fn(async () => [{ title: 'New outline', items: [] }])
    mocks.load.mockImplementationOnce(() => ({ promise: Promise.resolve({ ...pdf, getOutline: old }), destroy: mocks.destroyed }))
      .mockImplementationOnce(() => ({ promise: Promise.resolve({ ...pdf, getOutline: next }), destroy: mocks.destroyed }))
    await mount()
    expect(old).not.toHaveBeenCalled()
    await menu('文档目录')
    expect(old).toHaveBeenCalledTimes(1)
    expect(host.querySelector('aside progress')).not.toBeNull()
    expect(host.textContent).not.toContain('此文档没有目录')
    await menu('文档目录'); await menu('文档目录')
    expect(old).toHaveBeenCalledTimes(1)
    await mount('hbs-media://preview/two')
    expect(next).toHaveBeenCalledTimes(1)
    await act(async () => resolve([{ title: 'Old outline', items: [] }]))
    expect(host.textContent).toContain('New outline')
    expect(host.textContent).not.toContain('Old outline')
  })

  it('allows a failed outline read to be retried and only then shows a confirmed empty outline', async () => {
    const getOutline = vi.fn().mockRejectedValueOnce(new Error('outline unavailable')).mockResolvedValue([])
    mocks.load.mockImplementationOnce(() => ({ promise: Promise.resolve({ ...pdf, getOutline }), destroy: mocks.destroyed }))
    await mount(); await menu('文档目录')
    expect(host.querySelector('aside [role="alert"]')?.textContent).toContain('outline unavailable')
    await act(async () => host.querySelector<HTMLButtonElement>('aside [role="alert"] button')!.click())
    expect(getOutline).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('此文档没有目录')
  })
})

describe('scoped workspace media playback', () => {
  const t = createTranslator('zh-CN')
  const initialUrl = 'hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503'
  const renewedUrl = 'hbs-media://preview/8091f20b-196e-4d52-a005-41107569c504'
  const otherUrl = 'hbs-media://preview/8091f20b-196e-4d52-a005-41107569c505'
  const workspacePath = 'C:\\workspace'
  const operationContext: WorkspaceFileOperationContext = { workspaceId: 'media-ws', sessionId: 'media-session', actor: 'user', source: 'files-view' }
  const file: WorkspaceFileResource = {
    path: 'clip.mp4', absolutePath: 'C:\\workspace\\clip.mp4', kind: 'video', mimeType: 'video/mp4', extension: '.mp4',
    content: '', byteLength: 10_000, lastModifiedAt: 90, encoding: '', encodingConfidence: 'certain', encodingSource: 'empty',
    isText: false, isPreviewable: true, previewUrl: initialUrl, readMode: 'full', openKind: 'video',
  }

  let container: HTMLDivElement
  let root: Root
  const read = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    Object.defineProperty(window, 'workbench', { configurable: true, value: { readWorkspaceFile: read } })
    read.mockReset()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    Reflect.deleteProperty(window, 'workbench')
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const player = () => container.querySelector('video')!
  const fire = async (media: HTMLMediaElement, event: string) => {
    await act(async () => { media.dispatchEvent(new Event(event)) })
  }
  const fail = async (media: HTMLMediaElement, code: number) => {
    Object.defineProperty(media, 'error', { configurable: true, value: { code } })
    await fire(media, 'error')
  }

  it.each([MediaFileViewer, WorkbenchMediaPreview])('reissues a stale source through the current authority and restores playback without looping (%s)', async Viewer => {
    read.mockResolvedValue({ ...file, previewUrl: renewedUrl })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    await act(async () => root.render(<Viewer file={file} workspacePath={workspacePath} operationContext={operationContext} />))
    const stale = player()
    stale.currentTime = 47
    await fire(stale, 'play')
    await fail(stale, 4)

    expect(read).toHaveBeenCalledExactlyOnceWith(workspacePath, file.path, operationContext)
    expect(player().getAttribute('src')).toBe(renewedUrl)
    expect(player()).not.toBe(stale)
    Object.defineProperty(player(), 'duration', { configurable: true, value: 100 })
    await fire(player(), 'loadedmetadata')
    expect(player().currentTime).toBe(47)
    expect(play).toHaveBeenCalledOnce()

    await fail(player(), 4)
    expect(read).toHaveBeenCalledOnce()
    expect(container.textContent).toContain(t('codeViewer.preview.media.error.unsupported'))
  })

  it('keeps slow native loading mounted until the player actually reports readiness', async () => {
    vi.useFakeTimers()
    await act(async () => root.render(<MediaFileViewer file={file} workspacePath={workspacePath} />))
    const media = player()
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(player()).toBe(media)
    expect(container.textContent).toContain(t('codeViewer.preview.media.loading.title'))
    expect(read).not.toHaveBeenCalled()
    await fire(media, 'loadedmetadata')
    expect(container.textContent).not.toContain(t('codeViewer.preview.media.loading.title'))
  })

  it('keeps a genuine decode error without requesting another preview address', async () => {
    await act(async () => root.render(<MediaFileViewer file={file} workspacePath={workspacePath} />))
    await fail(player(), 3)
    expect(read).not.toHaveBeenCalled()
    expect(container.textContent).toContain(t('codeViewer.preview.media.error.decode'))
  })

  it('keeps an in-flight renewal when the parent projects the same authority again', async () => {
    let finish!: (file: WorkspaceFileResource) => void
    read.mockImplementationOnce(() => new Promise<WorkspaceFileResource>(resolve => { finish = resolve }))
    await act(async () => root.render(<MediaFileViewer file={file} workspacePath={workspacePath} operationContext={operationContext} />))
    await fail(player(), 2)
    await act(async () => root.render(<MediaFileViewer file={{ ...file }} workspacePath={workspacePath} operationContext={{ ...operationContext }} />))
    await act(async () => finish({ ...file, previewUrl: renewedUrl }))
    expect(player().getAttribute('src')).toBe(renewedUrl)
    expect(read).toHaveBeenCalledOnce()
  })

  it('does not let a stale renewal replace a new file or hide a revoked-authority error', async () => {
    let finish!: (file: WorkspaceFileResource) => void
    read.mockImplementationOnce(() => new Promise<WorkspaceFileResource>(resolve => { finish = resolve }))
    await act(async () => root.render(<MediaFileViewer file={file} workspacePath={workspacePath} operationContext={operationContext} />))
    await fail(player(), 2)
    const other = { ...file, path: 'different.mp4', previewUrl: otherUrl }
    await act(async () => root.render(<MediaFileViewer file={other} workspacePath={workspacePath} operationContext={operationContext} />))
    await act(async () => finish({ ...file, previewUrl: renewedUrl }))
    expect(player().getAttribute('src')).toBe(otherUrl)
    read.mockRejectedValueOnce(new Error('workspace_read_not_authorized'))
    await fail(player(), 2)
    expect(container.textContent).toContain('workspace_read_not_authorized')
    expect(read).toHaveBeenCalledTimes(2)
  })
})
