// SPDX-License-Identifier: MPL-2.0
import { act, type ComponentProps, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chartObservation, parseHbsChart, renderRichBlock } from '@hongbaoshu/frontend-api/plugin'
import { ARTIFACT_DELIVERY_RESULT_TYPE, type ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import { webCitationContentFingerprint } from '@shared/providers/providerWebCitations'
import { withToolCallProgress } from '@shared/runtime/readback/toolCallDisplay'
import { projectWebSources } from '@shared/runtime/readback/webSources'
import { highlightCodeLines } from '@/components/content/codeHighlight'
import {
  resetHistoryImageReadbackCacheForTests,
  ToolCallImageOwnerContext,
} from '@/features/chat/attachments/historyImageReadback'
import {
  clearLiveImageGenerationPreview,
  setLiveImageGenerationPreview,
} from '@/features/chat/attachments/liveImageGenerationPreviews'
import { resetWorkspaceImagePreviewCacheForTests } from '@/features/chat/attachments/workspaceImagePreviewCache'
import { receiveComposerInsertions, type ComposerInsertion } from '@/features/chat/composer/composerInsertion'
import { renderChartSnapshot } from '@/features/content/chartRenderer'
import { renderMermaidDiagram } from '@/features/content/mermaidRenderer'
import { renderExtensionBlock } from '@/features/extensions/extensionRichContent'
import { getImageCanvasState, resetImageCanvasStateForTests } from '@/features/image-canvas/imageCanvasState'
import { I18nProvider, useI18n } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { sessionImagePreview } from '../chat/test-support/session-image-preview.fixture'
import { collectSearchableBlocks, findMatchesInBlocks } from '../shell/domTextFind'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { WorkbenchFileActionsProvider } from '../workbench/WorkbenchFileActions'
import { manualRoute } from './manualNavigation'
import { ManualPanel, ManualSidebar, PrototypeHelpPage } from './PrototypeHelpPage'
import { collectEntryImageGenerationItems, PrototypeImageGenerationList } from './PrototypeImageGeneration'
import { PrototypeMarkdown } from './PrototypeMarkdown'
import { PrototypeUserBody } from './PrototypeUserBody'

const highlightedText = vi.hoisted(() => vi.fn())
const mermaidEngine = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
  mermaidAPI: { getDiagramFromText: vi.fn(async () => ({ db: {} })) },
}))
vi.mock('mermaid', () => ({ default: mermaidEngine }))
vi.mock('@/components/content/codeHighlight', async (original) => {
  const actual = await original<typeof import('@/components/content/codeHighlight')>()
  return {
    ...actual,
    highlightCodeText: (...args: Parameters<typeof actual.highlightCodeText>) => {
      highlightedText(...args)
      return actual.highlightCodeText(...args)
    },
  }
})

describe('PrototypeMarkdown lifecycle and references', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    highlightedText.mockClear()
    useWorkbenchStore.setState(initialState)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
  })

  const renderMarkdown = async (content: string, props: Partial<ComponentProps<typeof PrototypeMarkdown>> = {}) => {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <PrototypeUiProvider>
            <WorkbenchFileActionsProvider>
              <PrototypeMarkdown content={content} workspaceRoot="F:/original" sessionId="message-owner" {...props} />
            </WorkbenchFileActionsProvider>
          </PrototypeUiProvider>
        </MemoryRouter>,
      ),
    )
  }

  it('keeps all expanded code searchable while mounting syntax only near the viewport', async () => {
    let intersect!: (entries: { target: Element; isIntersecting: boolean }[]) => void
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof intersect) { intersect = callback }
      observe() {}
      disconnect() {}
    })
    const send = vi.fn()
    const stop = vi.fn()
    let deliver!: (event: { data: ReturnType<typeof highlightCodeLines> }) => void
    vi.stubGlobal('Worker', class {
      postMessage = send
      terminate = stop
      set onmessage(callback: typeof deliver) { deliver = callback }
    })
    const source = ['/*', ...Array.from({ length: 480 }, (_, index) => 'text line ' + index), '*/', 'const last = 42;'].join('\n') + '\n'
    await renderMarkdown('```typescript\n' + source + '```')
    const fold = container.querySelector<HTMLElement>('.hbs-codeblock-4')!
    await act(async () => fold.click())
    expect(send).toHaveBeenCalledExactlyOnceWith({ text: source, language: 'typescript' })
    expect(highlightedText).toHaveBeenCalledOnce()
    const matches = () => findMatchesInBlocks(collectSearchableBlocks(container), 'text line 479', { matchCase: false, wholeWord: false, useRegex: false })
    expect(matches().ranges).toHaveLength(1)
    await act(async () => deliver({ data: highlightCodeLines(source, 'typescript') }))
    const regions = [...container.querySelectorAll('[data-code-region]')]
    expect(regions.length).toBeGreaterThan(3)
    expect(regions[0]!.querySelector('.hljs-comment')).toBeTruthy()
    expect(regions.at(-1)!.querySelector('.hljs-keyword')).toBeNull()
    await act(async () => intersect(regions.map((target, i) => ({ target, isIntersecting: i >= regions.length - 2 }))))
    expect(container.querySelectorAll('.hljs-comment').length).toBeLessThan(100)
    expect(regions.at(-2)!.querySelector('.hljs-comment')).toBeTruthy()
    expect(regions.at(-1)!.querySelector('.hljs-keyword')?.textContent).toBe('const')
    expect(matches().ranges).toHaveLength(1)
    await act(async () => fold.click())
    expect(container.textContent).not.toContain('text line 479')
    expect(stop).toHaveBeenCalled()
  })

  it('highlights the collapsed portion of a long reply while copying its complete source', async () => {
    const lines = Array.from({ length: 5400 }, (_, index) => `const item${index} = "Preserve the complete generated output";`)
    const body = lines.join('\n') + '\n'
    const copy = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    await renderMarkdown('```typescript\n' + body + '```')
    expect(highlightedText.mock.calls.map(([text]) => text)).toEqual([lines.slice(0, 30).join('\n')])
    expect(container.querySelector('.hljs-keyword')?.textContent).toBe('const')
    expect(container.textContent).toContain('展开全部 5400 行')
    expect(container.textContent).not.toContain('item5399')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="复制代码"]')!.click())
    expect(copy).toHaveBeenCalledExactlyOnceWith(body)
    await renderMarkdown('```typescript\n' + body + 'const finalItem = true;\n```')
    expect(highlightedText.mock.calls.at(-1)?.[0]).toBe(lines.slice(0, 30).join('\n'))
    expect(container.textContent).toContain('展开全部 5401 行')
  })

  it.each([
    ['typescript', '/* comment starts', 'comment content', 'comment ends */', 'hljs-comment'],
    ['python', 'description = """', 'string content', '"""', 'hljs-string'],
  ])('keeps multiline %s syntax across the fold and streams into the expanded source', async (language, start, middle, end, syntaxClass) => {
    const lines = [start, ...Array.from({ length: 38 }, (_, index) => index === 28 ? '' : `${middle} ${index}`), end]
    const source = lines.join('\n') + '\n'
    await renderMarkdown('```' + language + '\n' + source + '```')
    expect(container.querySelectorAll('.' + syntaxClass).length).toBeGreaterThan(20)
    expect(container.textContent).toContain(`${middle} 27`)
    expect(container.textContent).not.toContain(`${middle} 29`)
    const fold = container.querySelector<HTMLElement>('.hbs-codeblock-4')!
    await act(async () => fold.click())
    expect(highlightedText.mock.calls.at(-1)?.[0]).toBe(source)
    expect(container.textContent).toContain(`${middle} 37`)
    await renderMarkdown('```' + language + '\n' + source + 'final_value = 42\n```')
    expect(container.querySelector('.hbs-codeblock-4')).toBe(fold)
    expect(highlightedText.mock.calls.at(-1)?.[0]).toBe(source + 'final_value = 42\n')
    expect(container.textContent).toContain('final_value = 42')
    await act(async () => fold.click())
    expect(highlightedText.mock.calls.at(-1)?.[0]).toBe(lines.slice(0, 30).join('\n'))
    expect(container.textContent).not.toContain('final_value = 42')
  })

  it.each(['', 'text', 'unknown-hbs-language'])('preserves unhighlighted source for language %s', async (language) => {
    const source = 'const plain = "<not HTML>";\n\nlast line\n'
    await renderMarkdown('```' + language + '\n' + source + '```')
    expect(container.querySelector('[class^="hljs-"]')).toBeNull()
    expect(container.textContent).toContain('const plain = "<not HTML>";')
    expect(container.textContent).toContain('last line')
  })

  it('preserves sanitized structured pre content and its existing language highlighting', async () => {
    await renderMarkdown('<pre><strong>Bold</strong> <a href="https://example.test/">linked text</a></pre>\n\n<pre><code><strong>Nested bold</strong></code></pre>\n\n<pre><code class="language-typescript"><strong>const</strong> plain = true;</code></pre>')
    expect([...container.querySelectorAll('strong')].map((node) => node.textContent)).toEqual(['Bold', 'Nested bold'])
    expect(container.querySelector('a[href="https://example.test/"]')?.textContent).toBe('linked text')
    expect(container.textContent).toContain('const plain = true;')
    expect(container.querySelector('.hljs-keyword')?.textContent).toBe('const')
    expect(highlightedText).not.toHaveBeenCalled()
  })

  it('sends mobile book and document links through the Host address boundary', async () => {
    const openProductAddress = vi.fn(async () => true)
    const oldBridge = Object.getOwnPropertyDescriptor(window, 'workbench')
    Object.defineProperty(window, 'workbench', { configurable: true, value: { openProductAddress } })
    try {
      const book = 'hongbaoshu://book/fp-tide?ch=57&p=66'
      const doc = 'hongbaoshu://doc/tnote?block=c14-p2'
      await renderMarkdown(`[书中位置](${book})\n\n[文档位置](${doc})`)
      expect([...container.querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual([book, doc])
      for (const link of container.querySelectorAll('a')) await act(async () => link.click())
      expect(openProductAddress.mock.calls).toEqual([[book], [doc]])
    } finally {
      if (oldBridge) Object.defineProperty(window, 'workbench', oldBridge)
      else Reflect.deleteProperty(window, 'workbench')
    }
  })

  it('filters legacy offset-zero citations and binds citation markers strictly to exact text', async () => {
    const content = 'Kimi Code 已克隆完成。'
    const sources = projectWebSources(Array.from({ length: 21 }, (_, index) => ({ url: `https://source${index}.example/page`, title: `来源 ${index}` })))
    const citations = {
      schemaVersion: 1 as const,
      contentLength: content.length,
      contentFingerprint: webCitationContentFingerprint(content),
      citations: sources.map((source, index) => ({ source, offset: index === 20 ? content.length : 0 })),
    }
    await renderMarkdown(content, { citations })
    expect(container.querySelectorAll('sup [role="link"]')).toHaveLength(1)
    expect(container.querySelector('sup [role="link"]')?.getAttribute('aria-label')).toContain('来源 20')
    expect(container.querySelector('p')?.textContent?.startsWith(content)).toBe(true)

    await renderMarkdown(`${content}正文已变化`, { citations })
    expect(container.querySelector('sup')).toBeNull()
  })

  it('keeps expanded Markdown code mounted across locale switch and later streamed text', async () => {
    Object.defineProperty(window, 'workbench', { configurable: true, value: { getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {} } })
    const code = `\`\`\`ts\n${Array.from({ length: 35 }, (_, index) => `const line${index + 1} = '图片'`).join('\n')}\n\`\`\``
    const text = `${code}\n\n![](data:image/png;base64,AA==)\n\n![图片](data:image/png;base64,AA==)`
    function SwitchLanguage() {
      const { setLocalePreference } = useI18n()
      return <button onClick={() => { void setLocalePreference('en-US') }}>English</button>
    }
    await act(async () =>
      root.render(
        <MemoryRouter>
          <I18nProvider>
            <PrototypeUiProvider>
              <WorkbenchFileActionsProvider>
                <SwitchLanguage />
                <PrototypeMarkdown content={text} workspaceRoot="F:/original" sessionId="message-owner" />
              </WorkbenchFileActionsProvider>
            </PrototypeUiProvider>
          </I18nProvider>
        </MemoryRouter>,
      ),
    )
    const fold = [...container.querySelectorAll<HTMLElement>('[role="button"]')].find((element) => element.textContent?.includes('展开全部'))!
    await act(async () => fold.click())
    expect(container.textContent).toContain('line35')
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.textContent === 'English')!.click())
    expect([...container.querySelectorAll<HTMLElement>('[role="button"]')].find((element) => element.textContent === 'Collapse')).toBe(fold)
    expect(container.textContent).toContain('line35')
    expect(container.textContent).toContain("'图片'")
    expect([...container.querySelectorAll('img')].map((image) => image.alt)).toEqual(['Image', '图片'])

    await renderMarkdown(code)
    await act(async () => [...container.querySelectorAll<HTMLElement>('[role=button]')].find((button) => button.textContent?.includes('展开全部'))!.click())
    await renderMarkdown(`${code}\n\n继续说明。`)
    expect(container.textContent).toContain('line35')
    expect(container.textContent).toContain('收起')
  })

  it('opens a file and its context menu against the captured workspace after the active workspace changed', async () => {
    const original = { id: 'original', name: 'Original', path: 'F:/original', branch: 'main' }
    const other = { id: 'other', name: 'Other', path: 'F:/other', branch: 'main' }
    useWorkbenchStore.setState({ workspaces: [original, other], currentWorkspace: other, currentSessionId: 'other-session' })
    const metadata = vi.fn(async (_source: unknown) => ({ name: 'README.md', mimeType: 'text/markdown', byteLength: 5, isText: true }))
    const copy = vi.fn(async () => {})
    Object.defineProperty(window, 'workbench', { configurable: true, value: { getChatFileMetadata: metadata } })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    await renderMarkdown('[说明](README.md:3)')
    const link = container.querySelector<HTMLElement>('[role="link"]')!
    await act(async () => link.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })))
    expect(metadata.mock.calls[0]?.[0]).toMatchObject({ workspacePath: 'F:/original', relativePath: 'README.md' })
    expect(useWorkbenchStore.getState().filesWorksurface).toMatchObject({ workspacePath: 'F:/original', selectedPath: 'README.md', startLine: 3 })
    expect(useWorkbenchStore.getState().workbenchPanel.placement).toBe('expanded')
    expect(useWorkbenchStore.getState().currentSessionId).toBe('other-session')
    await act(async () => link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 120 })))
    const menu = document.querySelector('[data-screen-label="文件右键菜单"]')!
    expect(menu).not.toBeNull()
    await act(async () => [...menu.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('复制路径'))!.click())
    expect(copy).toHaveBeenCalledWith('README.md')
  })

  it('retains the image security boundary and opens inline images in the unified media lightbox', async () => {
    const largeInline = `data:image/png;base64,${'QUJD'.repeat(600_000)}`
    await renderMarkdown(`![remote](https://tracker.example/pixel)\n\n![local](/C:/secret.png)\n\n![unsafe-data](data:text/html;base64,AA==)\n\n![架构示意图](data:image/png;base64,AA==)\n\n![large-inline](${largeInline})\n\n![issued](hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503)`)
    const images = [...container.querySelectorAll('img')]
    expect(images.map((image) => image.getAttribute('src'))).toEqual([
      'data:image/png;base64,AA==',
      largeInline,
      'hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503',
    ])
    expect(container.innerHTML).not.toContain('tracker.example')
    expect(container.innerHTML).not.toContain('data:text/html')
    expect(container.textContent).toContain('remote')
    expect(container.textContent).toContain('unsafe-data')

    await act(async () => images[0]!.click())
    await act(async () => vi.dynamicImportSettled())
    const lightbox = document.querySelector('[data-screen-label="媒体预览"]')
    expect(lightbox).not.toBeNull()
    expect(lightbox?.textContent).toContain('架构示意图')
    expect(lightbox?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA==')
    await act(async () => lightbox!.querySelector<HTMLButtonElement>('[aria-label="关闭预览"]')!.click())
    expect(document.querySelector('[data-screen-label="媒体预览"]')).toBeNull()
  })
})

describe('PrototypeUserBody and PrototypeHelpPage', () => {
  let root: Root
  let container: HTMLDivElement

  function stubScrollHeight(value: number) {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => value })
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkbenchStore.setState(initialState)
    container = document.createElement('div')
    container.style.fontSize = '13.5px'
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
    useWorkbenchStore.setState(initialState)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const renderUserBody = async (text: string) => {
    await act(async () => root.render(<MemoryRouter><PrototypeUserBody text={text} fade="var(--bubble)" sessionId="owner" /></MemoryRouter>))
  }
  const viewport = () => container.querySelector('.prototype-user-body')!.parentElement!
  const toggle = () => container.querySelector<HTMLButtonElement>('.prototype-user-body-toggle')

  it('renders admitted formats in user bubble, degrades headings to bold, and skips folding on short text', async () => {
    stubScrollHeight(0)
    await renderUserBody('开头 **加粗** 与 `code`\n# 这不是标题\n- 一\n- 二\n\n| a | b |\n| --- | --- |\n| 1 | 2 |')
    expect(container.querySelector('strong')?.textContent).toBe('加粗')
    expect(container.querySelector('code')?.textContent).toBe('code')
    expect(container.querySelectorAll('li')).toHaveLength(2)
    expect(container.querySelector('.prototype-user-body__table table')).not.toBeNull()
    expect(container.querySelector('h1')).toBeNull()
    expect([...container.querySelectorAll('strong')].map((node) => node.textContent)).toContain('这不是标题')

    stubScrollHeight(100)
    await renderUserBody('一句话而已')
    expect(toggle()).toBeNull()
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull()
  })

  it('folds long user messages at half-line edge, expands on toggle, and reveals local anchors before focusing', async () => {
    stubScrollHeight(400)
    await renderUserBody(Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 行`).join('\n'))
    expect(toggle()?.textContent).toBe('展开全部')
    expect(parseFloat(viewport().style.maxHeight)).toBeCloseTo(248.0625)
    expect(container.querySelector<HTMLElement>('.prototype-user-body')!.style.maskImage).toContain('transparent 248.0625px')
    expect(toggle()?.parentElement?.style.justifyContent).toBe('flex-start')
    await act(async () => toggle()!.click())
    expect(toggle()?.textContent).toBe('收起')
    expect(viewport().style.maxHeight).toBe('none')
    expect(container.querySelector<HTMLElement>('.prototype-user-body')!.style.maskImage).toBe('')

    await renderUserBody('[跳转](#目标)\n\n正文\n\n## 目标')
    const link = container.querySelector<HTMLAnchorElement>('a')!
    const target = document.getElementById(decodeURIComponent(link.hash.slice(1)))!
    expect(target.tagName).toBe('P')
    expect(container.querySelector('h2')).toBeNull()
    const scroll = vi.fn(() => expect(viewport().style.maxHeight).toBe('none'))
    target.scrollIntoView = scroll
    await act(async () => link.click())
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(target)
    expect(scroll).toHaveBeenCalledOnce()
  })

  it('follows cross-page help headings, filters chapters, docks at reading position, and restores full reader', async () => {
    const home = { path: 'zh-CN/index.md', address: '', title: '使用说明', headings: [], searchText: '' }
    const start = { ...home, path: 'zh-CN/使用帮助/开始使用.md', title: '开始使用' }
    const article = { ...home, path: 'zh-CN/使用帮助/权限.md', title: '权限', headings: [{ title: '授权模式', level: 2 }] }
    const docs = new Map([
      [start.path, '# 开始使用\n\n[授权说明](权限.md#授权模式)'],
      [article.path, '# 权限\n\n## 授权模式\n\n[设置](hongbaoshu://settings/)\n\n[返回首页](../index.md)'],
    ])
    const openProductAddress = vi.fn()
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      openProductAddress,
      listManualCatalog: async () => ({ home, groups: [{ title: '使用帮助', articles: [start, article] }] }),
      readManual: async (address: string) => {
        const path = decodeURIComponent(address.slice('hongbaoshu://help/'.length))
        return { path, title: path === start.path ? start.title : article.title, content: docs.get(path) }
      },
    })
    const targets: string[] = []
    const previous = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function () { targets.push(this.textContent ?? '') }
    function Shell() {
      const location = useLocation()
      return (
        <>
          <output>{location.pathname}{location.search}{location.hash}</output>
          {location.pathname === '/help'
            ? <><ManualSidebar width={200} /><PrototypeHelpPage returnTo="/settings?section=about" /></>
            : <ManualPanel />}
        </>
      )
    }
    const click = async (selector: string) => {
      const target = container.querySelector<HTMLElement>(selector)
      expect(target, selector).toBeTruthy()
      await act(async () => target!.click())
    }
    try {
      await act(async () => root.render(<MemoryRouter initialEntries={[manualRoute(start.path)]}><I18nProvider><Shell /></I18nProvider></MemoryRouter>))
      expect(container.querySelector('aside [aria-current="page"]')?.textContent).toBe(start.title)
      const filter = container.querySelector<HTMLInputElement>('aside input[aria-label="筛选章节"]')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filter, '授权模式')
        filter.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(container.querySelector('aside')?.textContent).toContain(article.title)
      expect(container.querySelector('aside')?.textContent).not.toContain(start.title)
      await click('aside button[aria-label="清空输入"]')
      expect(document.activeElement).toBe(filter)
      expect(filter.value).toBe('')
      await click('article a')
      expect(decodeURIComponent(container.querySelector('output')!.textContent!)).toContain(article.path + '#授权模式')
      expect(targets).toContain('授权模式')
      expect(container.querySelector('article')?.textContent).not.toContain('返回首页')
      await click('button[aria-label="挂到右侧面板"]')
      expect(container.querySelector('output')?.textContent).toBe('/settings?section=about')
      expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ activeSurface: 'help', open: true, helpDocument: { path: article.path, anchor: '授权模式' } })
      expect(container.querySelector('select')?.value).toBe(article.path)
      await click('article a[href^="hongbaoshu:"]')
      expect(openProductAddress).toHaveBeenCalledWith('hongbaoshu://settings/')
      await click('button[aria-label="展开全页阅读"]')
      expect(decodeURIComponent(container.querySelector('output')!.textContent!)).toContain(article.path + '#授权模式')
    } finally {
      HTMLElement.prototype.scrollIntoView = previous
    }
  })
})

describe('PrototypeImageGeneration frameless gallery, hover canvas entry, and lightbox', () => {
  const sessionId = 'session-img-ux'
  const workspacePath = 'E:/TestWorkspace'
  const readFile = vi.fn()
  const captureAttachment = vi.fn()
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    readFile.mockReset()
    captureAttachment.mockReset()
    resetImageCanvasStateForTests()
    resetHistoryImageReadbackCacheForTests()
    resetWorkspaceImagePreviewCacheForTests()
    clearLiveImageGenerationPreview(sessionId, 'call-img-1')
    clearLiveImageGenerationPreview(sessionId, 'call-img-2')
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      readWorkspaceFile: readFile,
      captureChatFileAttachment: captureAttachment,
    })
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: sessionId,
      sessions: [{ id: sessionId, title: 'Image UX', workspacePath } as never],
      workspaces: [{ id: 'ws-1', name: 'TestWorkspace', path: workspacePath, kind: 'main', branch: 'main' }],
      sessionWorktrees: {},
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    resetImageCanvasStateForTests()
    resetHistoryImageReadbackCacheForTests()
    resetWorkspaceImagePreviewCacheForTests()
    clearLiveImageGenerationPreview(sessionId, 'call-img-1')
    clearLiveImageGenerationPreview(sessionId, 'call-img-2')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function renderNode(node: ReactNode) {
    await act(async () => {
      root.render(
        <I18nProvider>
          <PrototypeUiProvider>
            <WorkbenchFileActionsProvider>{node}</WorkbenchFileActionsProvider>
          </PrototypeUiProvider>
        </I18nProvider>,
      )
    })
  }

  async function click(element: Element | null) {
    expect(element).not.toBeNull()
    await act(async () => { ;(element as HTMLElement).click() })
    await act(async () => { await vi.dynamicImportSettled() })
  }

  const makeGenItem = (
    id: string,
    file: string,
    name: string,
    extra: { aspectRatio?: string; byteLength?: number; revision?: string; messageId?: string; includeResult?: boolean } = {},
  ) => {
    const artifact: ChatDeliveredArtifact = {
      id: `art-${id}`,
      kind: 'image',
      path: `${workspacePath}/${file}`,
      name,
      workspacePath,
      ...(extra.byteLength !== undefined ? { byteLength: extra.byteLength } : {}),
      ...(extra.revision ? { revision: extra.revision } : {}),
    }
    return {
      call: {
        id,
        name: GENERATE_IMAGE_TOOL_NAME,
        status: 'completed' as const,
        arguments: { aspectRatio: extra.aspectRatio ?? '3:4', title: name },
        ...(extra.includeResult
          ? { result: JSON.stringify({ ok: true, toolName: GENERATE_IMAGE_TOOL_NAME, data: { type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact } }) }
          : {}),
      },
      artifact,
      ...(extra.messageId ? { messageId: extra.messageId } : {}),
    }
  }

  it('shows a compact progress card during batch generation, then renders frameless gallery with hover canvas entry and lightbox', async () => {
    const samplePreview = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const finalPreviewA = 'hbs-media://preview/11111111-1111-4111-8111-111111111111'
    const finalPreviewB = 'hbs-media://preview/22222222-2222-4222-8222-222222222222'
    readFile.mockImplementation(async (_folder: string, relativePath: string) => ({
      previewUrl: relativePath.includes('modern') ? finalPreviewB : finalPreviewA,
      mimeType: 'image/png',
    }))
    captureAttachment.mockResolvedValue({ type: 'image', name: '顾清寒·现代装.png', mimeType: 'image/png', content: 'AA==' })

    const pendingItems = collectEntryImageGenerationItems(
      {
        type: 'activity-timeline',
        key: 'seg-1',
        items: [{
          type: 'tool-call',
          key: 'tc-1',
          toolCall: { id: 'call-img-1', name: GENERATE_IMAGE_TOOL_NAME, status: 'pending', arguments: {}, argumentsJson: '{"aspectRatio":"3:4","title":"顾清寒·修仙装","prompt":"青竹亭畔' },
        }],
      },
      new Map(),
    )
    expect(pendingItems).toHaveLength(1)
    await renderNode(<PrototypeImageGenerationList items={pendingItems} turnInFlight workspaceRoot={workspacePath} sessionId={sessionId} />)
    expect(container.textContent).toContain('正在构思画面描述')
    expect(container.querySelector('.hbs-img-gen-inflight')).not.toBeNull()
    expect(container.querySelector('.hbs-img-gen-gallery')).toBeNull()

    const itemA = makeGenItem('call-img-1', 'generated-images/xianxia.png', '顾清寒·修仙装', { byteLength: 49_152, includeResult: true })
    const itemB = makeGenItem('call-img-2', 'generated-images/modern.png', '顾清寒·现代装', { byteLength: 65_536, includeResult: true })
    const partialDisplayJson = withToolCallProgress(undefined, {
      kind: 'image_generation', phase: 'partial_image', partialImageIndex: 0, totalPartialImages: 2, previewDataUrl: samplePreview,
    })
    expect(partialDisplayJson).not.toContain('data:image/')
    await act(async () => { setLiveImageGenerationPreview(sessionId, 'call-img-2', samplePreview) })

    await renderNode(
      <PrototypeImageGenerationList
        items={[
          itemA,
          { call: { id: 'call-img-2', name: GENERATE_IMAGE_TOOL_NAME, status: 'running', arguments: { title: '顾清寒·现代装' }, displayJson: partialDisplayJson } },
        ]}
        turnInFlight
        workspaceRoot={workspacePath}
        sessionId={sessionId}
      />,
    )
    expect(container.querySelectorAll('.hbs-img-gen-inflight')).toHaveLength(1)
    expect(container.querySelector('.hbs-img-gen-gallery')).toBeNull()
    expect(container.textContent).toContain('正在刻画细节 (1/2)')
    expect(container.querySelector('.hbs-img-gen-inflight__pill')?.textContent).toBe('2 / 2')
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="暂停生图动画"]'))
    expect(container.querySelector('.hbs-img-gen-inflight')?.getAttribute('data-paused')).toBe('true')

    await renderNode(<PrototypeImageGenerationList items={[itemA, itemB]} workspaceRoot={workspacePath} sessionId={sessionId} />)
    expect(container.querySelector('.hbs-img-gen-inflight')).toBeNull()
    expect(container.querySelector('.hbs-img-gen-footer')).toBeNull()
    expect(container.querySelector('.hbs-img-gen-gallery')?.getAttribute('data-hbs-image-gen-count')).toBe('2')
    const stripButtons = container.querySelectorAll<HTMLButtonElement>('.hbs-img-gen-thumb-btn')
    expect(stripButtons).toHaveLength(2)
    expect(stripButtons[0]?.getAttribute('aria-selected')).toBe('true')

    const openBtn = container.querySelector<HTMLButtonElement>('button.hbs-img-gen-open-btn')
    expect(openBtn?.getAttribute('aria-label')).toContain('顾清寒·修仙装 · 1 / 2 · 48.0 KB')
    await click(stripButtons[1]!)
    expect(stripButtons[1]?.getAttribute('aria-selected')).toBe('true')
    expect(openBtn?.getAttribute('aria-label')).toContain('顾清寒·现代装 · 2 / 2 · 64.0 KB')
    expect(container.querySelector<HTMLImageElement>('img.hbs-img-gen-preview--final')?.getAttribute('src')).toBe(finalPreviewB)

    const insertions: ComposerInsertion[] = []
    const releaseComposer = receiveComposerInsertions((ins) => insertions.push(ins), { scope: 'main', sessionId })
    try {
      const canvasBtn = container.querySelector<HTMLButtonElement>('button.hbs-img-gen-canvas-btn')
      expect(canvasBtn?.textContent).toContain('画布')
      await click(canvasBtn)
      await act(async () => { await Promise.resolve() })
      expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ open: true, activeSurface: 'images' })
      expect(getImageCanvasState().viewMode).toBe('board')
      expect(insertions).toContainEqual(expect.objectContaining({ kind: 'canvas-selection' }))

      insertions.length = 0
      await click(openBtn)
      const lightbox = document.querySelector<HTMLDialogElement>('dialog.hbs-media-lightbox')!
      expect(lightbox).not.toBeNull()
      expect([...lightbox.querySelectorAll<HTMLButtonElement>('button')].some((b) => b.textContent === '在画布中打开')).toBe(true)
      await click([...lightbox.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '标注') ?? null)
      await act(async () => { await Promise.resolve() })
      expect(insertions).toEqual([expect.objectContaining({ kind: 'attachment', openImageEditor: { tool: undefined } })])
    } finally {
      releaseComposer()
    }
  })

  it('never calls scrollIntoView on mount and reuses cached workspace previews synchronously on remount', async () => {
    const scrollIntoViewSpy = vi.fn()
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy
    try {
      const previewA = 'hbs-media://preview/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const previewB = 'hbs-media://preview/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      readFile.mockImplementation(async (_folder: string, relativePath: string) => ({
        previewUrl: relativePath.includes('b.png') ? previewB : previewA,
        mimeType: 'image/png',
      }))
      const settledItems = [
        makeGenItem('call-1', 'generated-images/a.png', 'A.png'),
        makeGenItem('call-2', 'generated-images/b.png', 'B.png'),
      ]

      await renderNode(<PrototypeImageGenerationList items={settledItems} turnInFlight={false} workspaceRoot={workspacePath} sessionId={sessionId} />)
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()
      expect(readFile).toHaveBeenCalledTimes(2)
      expect(container.querySelector('.hbs-img-gen-preview--final')?.getAttribute('src')).toBe(previewA)

      await renderNode(<div />)
      expect(container.querySelector('.hbs-img-gen-preview--final')).toBeNull()

      await renderNode(<PrototypeImageGenerationList items={settledItems} turnInFlight={false} workspaceRoot={workspacePath} sessionId={sessionId} />)
      const remountedImg = container.querySelector<HTMLImageElement>('.hbs-img-gen-preview--final')
      expect(remountedImg?.getAttribute('src')).toBe(previewA)
      expect(remountedImg?.getAttribute('decoding')).toBe('async')
      expect(readFile).toHaveBeenCalledTimes(2)
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
    }
  })

  it('recovers deleted or overwritten outputs from session_image_blobs and respects ToolCallImageOwnerContext messageId', async () => {
    const digestA = 'a'.repeat(64)
    const digestB = 'b'.repeat(64)
    readFile.mockRejectedValue(new Error('ENOENT: temp patch cleaned up'))
    const imageA = sessionImagePreview(1, 't1_zh.png', 68, 0, digestA)
    const imageB = sessionImagePreview(2, 't2_zh.png', 68, 1, digestB)
    const readHistoryImagePreviews = vi.fn().mockResolvedValue([imageA, imageB])
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile: readFile, captureChatFileAttachment: captureAttachment, readHistoryImagePreviews })

    await renderNode(
      <PrototypeImageGenerationList
        items={[
          makeGenItem('call-del-1', 'tmp_crops/t1_zh.png', 't1_zh.png', { aspectRatio: '1:1', revision: digestA, messageId: 'assistant-gen-step' }),
          makeGenItem('call-del-2', 'tmp_crops/t2_zh.png', 't2_zh.png', { aspectRatio: '1:1', revision: digestB, messageId: 'assistant-gen-step' }),
        ]}
        turnInFlight={false}
        workspaceRoot={workspacePath}
        sessionId={sessionId}
      />,
    )
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(readHistoryImagePreviews).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.hbs-img-gen-preview--final')?.getAttribute('src')).toBe(imageA.thumbnailSrc)
    await click(container.querySelectorAll('.hbs-img-gen-thumb-btn')[1] ?? null)
    expect(container.querySelector('.hbs-img-gen-preview--final')?.getAttribute('src')).toBe(imageB.thumbnailSrc)

    // ToolCallImageOwnerContext messageId overrides coarse merged entry messageId & overwritten disk file falls back to stored snapshot
    resetHistoryImageReadbackCacheForTests()
    resetWorkspaceImagePreviewCacheForTests()
    const bytes1 = Buffer.from('first-generated-image-payload-alpha').byteLength
    const bytes2 = Buffer.from('second-generated-image-payload-beta-longer').byteLength
    const diskUrl3 = 'hbs-media://preview/33333333-3333-4333-8333-333333333333'
    readFile.mockImplementation(async (_folder: string, relativePath: string) => {
      if (relativePath.includes('still_on_disk')) return { previewUrl: diskUrl3, mimeType: 'image/png', byteLength: 99 }
      if (relativePath.includes('overwritten')) return { previewUrl: 'hbs-media://preview/99999999-9999-4999-8999-999999999999', mimeType: 'image/png', byteLength: 9_999 }
      throw new Error('ENOENT')
    })
    const first = sessionImagePreview(1, 'v7_raw.png', bytes1, 0, '1'.repeat(64))
    const second = sessionImagePreview(2, 'v6_raw.png', bytes2, 0, '2'.repeat(64))
    const overwritten = sessionImagePreview(3, 'overwritten.png', 40, 0, 'c'.repeat(64))
    const ownerReadback = vi.fn(async ({ messageId }: { messageId: string }) => {
      if (messageId === 'msg-step-2') return [second]
      if (messageId === 'msg-overwrite') return [overwritten]
      return [first]
    })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile: readFile, captureChatFileAttachment: captureAttachment, readHistoryImagePreviews: ownerReadback })

    const owners = new Map([
      ['call-step-1', { messageId: 'msg-step-1', imageCallOrdinal: 0 }],
      ['call-step-2', { messageId: 'msg-step-2', imageCallOrdinal: 0 }],
      ['call-step-3', { messageId: 'msg-step-1', imageCallOrdinal: 1 }],
      ['call-overwrite', { messageId: 'msg-overwrite', imageCallOrdinal: 0 }],
    ])
    await renderNode(
      <ToolCallImageOwnerContext.Provider value={owners}>
        <PrototypeImageGenerationList
          items={[
            makeGenItem('call-step-1', 'v7_raw.png', '沈霜华 v7_raw', { aspectRatio: '3:2', byteLength: bytes1, revision: 'f'.repeat(64), messageId: 'msg-step-1' }),
            makeGenItem('call-step-2', 'v6_raw.png', '顾清寒 v6_raw', { aspectRatio: '3:2', byteLength: bytes2, revision: 'e'.repeat(64), messageId: 'msg-step-1' }),
            makeGenItem('call-step-3', 'still_on_disk.png', '磁盘原图 v8_raw', { aspectRatio: '3:2', byteLength: 99, revision: 'd'.repeat(64), messageId: 'msg-step-1' }),
            makeGenItem('call-overwrite', 'overwritten.png', 'overwritten.png', { aspectRatio: '1:1', byteLength: 40, revision: 'c'.repeat(64), messageId: 'msg-overwrite' }),
          ]}
          turnInFlight={false}
          workspaceRoot={workspacePath}
          sessionId={sessionId}
        />
      </ToolCallImageOwnerContext.Provider>,
    )
    await vi.waitFor(() => {
      const thumbs = [...container.querySelectorAll<HTMLImageElement>('.hbs-img-gen-thumb-img')].map((img) => img.getAttribute('src'))
      expect(thumbs).toEqual([first.thumbnailSrc, second.thumbnailSrc, diskUrl3, overwritten.thumbnailSrc])
    })
  })

  it('never scrolls the filmstrip or lightbox rail on mouse clicks, while keyboard and stage nav align locally', async () => {
    const scrollIntoViewSpy = vi.fn()
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy
    try {
      readFile.mockImplementation(async (_folder: string, relativePath: string) => {
        const n = Number(/view-(\d+)\.png$/u.exec(relativePath)?.[1] ?? '1')
        return { previewUrl: `hbs-media://preview/11111111-1111-4111-8111-11111111110${n}`, mimeType: 'image/png' }
      })
      const settledItems = Array.from({ length: 6 }, (_, idx) =>
        makeGenItem(`call-scroll-${idx + 1}`, `generated-images/view-${idx + 1}.png`, `view-${idx + 1}.png`, { aspectRatio: '3:2' }),
      )

      await renderNode(<PrototypeImageGenerationList items={settledItems} turnInFlight={false} workspaceRoot={workspacePath} sessionId={sessionId} />)
      await vi.waitFor(() => expect(container.querySelector('.hbs-img-gen-preview--final')).not.toBeNull())

      const strip = container.querySelector<HTMLDivElement>('[data-hbs-image-gen-filmstrip]')!
      const buttons = [...strip.querySelectorAll<HTMLButtonElement>('.hbs-img-gen-thumb-btn')]
      const outerOffset = 280
      Object.defineProperty(strip, 'clientHeight', { configurable: true, value: 240 })
      Object.defineProperty(strip, 'scrollHeight', { configurable: true, value: 364 })
      Object.defineProperty(strip, 'offsetTop', { configurable: true, value: outerOffset })
      Object.defineProperty(strip, 'offsetParent', { configurable: true, value: container })
      buttons.forEach((btn, idx) => {
        Object.defineProperty(btn, 'offsetTop', { configurable: true, value: outerOffset + idx * 62 })
        Object.defineProperty(btn, 'offsetHeight', { configurable: true, value: 54 })
        Object.defineProperty(btn, 'offsetParent', { configurable: true, value: container })
      })
      strip.scrollTop = 0

      const mousedownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      await act(async () => { buttons[2]!.dispatchEvent(mousedownEvent); buttons[2]!.click() })
      expect(mousedownEvent.defaultPrevented).toBe(true)
      expect(buttons[2]!.getAttribute('aria-selected')).toBe('true')
      expect(strip.scrollTop).toBe(0)

      strip.scrollTop = 124
      await click(buttons[1]!)
      expect(strip.scrollTop).toBe(124)

      strip.scrollTop = 0
      await act(async () => { strip.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })) })
      expect(buttons[5]!.getAttribute('aria-selected')).toBe('true')
      expect(strip.scrollTop).toBe(124)
      await act(async () => { strip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })) })
      expect(buttons[0]!.getAttribute('aria-selected')).toBe('true')
      expect(strip.scrollTop).toBe(0)

      await click(container.querySelector<HTMLButtonElement>('button.hbs-img-gen-open-btn'))
      const lightbox = document.querySelector<HTMLDialogElement>('dialog.hbs-media-lightbox')!
      const rail = lightbox.querySelector<HTMLDivElement>('[data-hbs-media-rail]')!
      const railButtons = [...rail.querySelectorAll<HTMLButtonElement>('.hbs-media-lightbox__rail-item')]
      Object.defineProperty(rail, 'clientHeight', { configurable: true, value: 180 })
      Object.defineProperty(rail, 'scrollHeight', { configurable: true, value: 336 })
      railButtons.forEach((btn, idx) => {
        Object.defineProperty(btn, 'offsetTop', { configurable: true, value: idx * 56 })
        Object.defineProperty(btn, 'offsetHeight', { configurable: true, value: 48 })
        Object.defineProperty(btn, 'offsetParent', { configurable: true, value: rail })
      })
      rail.scrollTop = 0

      const railDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      await act(async () => { railButtons[4]!.dispatchEvent(railDown); railButtons[4]!.click() })
      expect(railDown.defaultPrevented).toBe(true)
      expect(rail.scrollTop).toBe(0)

      await click(lightbox.querySelector<HTMLButtonElement>('.hbs-media-lightbox__nav--next')!)
      expect(railButtons[5]!.getAttribute('aria-selected')).toBe('true')
      expect(rail.scrollTop).toBe(148)
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
    }
  })
})

describe('portable chart data', () => {
  const line = {
    type: 'line',
    title: 'Sample',
    x: [0, 1, 9],
    xUnit: 'min',
    unit: 'mm',
    series: [{ name: 'A', values: [-2.37, null, 0], low: [-3, null, -1], high: [-1, null, 1] }],
  }

  it('round-trips missing, zero and signed points without losing units or intervals', () => {
    const spec = parseHbsChart(JSON.stringify(line))
    expect(parseHbsChart(spec)).toEqual(spec)
    expect(chartObservation(spec, 0, 0)).toMatchObject({ value: -2.37, low: -3, high: -1, x: 0, unit: 'mm' })
    expect(chartObservation(spec, 1, 0)).toMatchObject({ value: null, x: 1 })
    expect(chartObservation(spec, 2, 0)).toMatchObject({ value: 0, x: 9, xUnit: 'min' })
    expect(() => chartObservation(spec, 3, 0)).toThrow()
  })

  it('ignores untrusted drawing options and allows repeated scatter coordinates', () => {
    const spec = parseHbsChart({
      type: 'scatter',
      x: [1, 1],
      series: [{ values: [2, 3], symbol: 'image://external' }],
      formatter: 'ignored',
      dataset: { source: 'https://example.invalid' },
    })
    expect(spec).not.toHaveProperty('formatter')
    expect(spec).not.toHaveProperty('dataset')
    expect(spec.series[0]).not.toHaveProperty('symbol')
    expect(chartObservation(spec, 1, 0).value).toBe(3)
  })

  it.each([
    { type: 'bar', x: [1, 2], series: [{ values: [1] }] },
    { type: 'line', x: [1, '2'], series: [{ values: [1, 4] }] },
    { type: 'line', x: [1, 2], series: [{ values: ['2', 4] }] },
    { type: 'line', x: [2, 1], series: [{ values: [4, 0] }] },
    { type: 'area', x: [1], series: [{ values: [Infinity] }] },
    { type: 'pie', x: ['a'], series: [{ values: [-3] }] },
    { type: 'donut', x: ['a'], series: [{ values: [0] }] },
    { type: 'percentBar', x: [1], series: [{ values: [0] }] },
    { type: 'boxplot', x: ['a'], series: [{ values: [[0, 1, 3, 2, 4]] }] },
    { type: 'histogram', x: [0, 1, 9], series: [{ values: [1, 2, 3] }] },
    { type: 'gauge', value: 120 },
    { type: 'level', value: 0, min: 1 },
    { type: 'line', x: [1], series: [{ values: [0], low: [1], high: [3] }] },
    { type: 'custom' },
  ])('rejects inconsistent $type input instead of coercing values', input => {
    expect(() => parseHbsChart(input)).toThrow()
  })

  it('retains actual bin edges and ordered box statistics', () => {
    const hist = parseHbsChart({ type: 'histogram', x: [0, 1, 9], series: [{ values: [3, 6] }] })
    expect(chartObservation(hist, 1, 0)).toMatchObject({ range: [1, 9], value: 6 })
    const box = parseHbsChart({ type: 'boxplot', x: ['a'], series: [{ values: [[-1, 0, 1, 2, 4]] }] })
    expect(chartObservation(box, 0, 0).value).toEqual([-1, 0, 1, 2, 4])
  })

  it('renders sparse boxes to an inert plugin image and preserves the source tuple', async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null)
    try {
      const source = JSON.stringify({
        type: 'boxplot',
        title: 'A < B',
        x: ['A', 'B', 'C'],
        series: [{ values: [null, [-1, 0, 1, 2, 4], null] }],
      })
      const image = await renderRichBlock(req => renderExtensionBlock(req.language, req.source), 'chart', source)
      expect(image.alt).toEqual('A < B')
      expect(decodeURIComponent(image.src)).toContain('<svg')
      const spec = parseHbsChart(source)
      renderChartSnapshot(spec)
      expect(spec.series[0].values).toEqual([null, [-1, 0, 1, 2, 4], null])
      await expect(
        renderRichBlock(async () => ({ mediaType: 'image/svg+xml', dataUrl: 'https://example.invalid', label: 'bad' }), 'chart', source),
      ).rejects.toThrow('Invalid rich block response')
    } finally { canvas.mockRestore() }
  })
})

describe('Mermaid rendering lifecycle', () => {
  it('keeps SVG dimensions and removes active markup before image presentation', async () => {
    mermaidEngine.render.mockResolvedValueOnce({ svg: '<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="0 0 640 240"><script>alert(1)</script><image href="https://example.com/tracker.png"/><foreignObject><div>html</div></foreignObject><text>Diagram</text></svg>' })
    const before = document.body.childElementCount
    const result = await renderMermaidDiagram('flowchart LR\n A --> B', false)
    expect(result).toContain('width="640"')
    expect(result).toContain('height="240"')
    expect(result).toContain('Diagram')
    expect(result).not.toMatch(/<script|<image|foreignObject|https:\/\//u)
    expect(document.body.childElementCount).toBe(before)
    expect(mermaidEngine.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ securityLevel: 'strict', htmlLabels: false, theme: 'default' }))
  })

  it('cleans up failed measurements and continues queued diagrams with the correct theme', async () => {
    mermaidEngine.render.mockRejectedValueOnce(new Error('parse failure')).mockResolvedValueOnce({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><text>Next</text></svg>' })
    const before = document.body.childElementCount
    const failed = renderMermaidDiagram('invalid', false)
    const next = renderMermaidDiagram('flowchart LR\n C --> D', true)
    await expect(failed).rejects.toThrow('parse failure')
    await expect(next).resolves.toContain('Next')
    expect(document.body.childElementCount).toBe(before)
    expect(mermaidEngine.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'dark' }))
  })

  it('rejects external diagram images before drawing can start network requests', async () => {
    mermaidEngine.mermaidAPI.getDiagramFromText.mockResolvedValueOnce({ db: { getData: () => ({ nodes: [{ img: 'https://example.invalid/track.png' }] }) } })
    const calls = mermaidEngine.render.mock.calls.length
    await expect(renderMermaidDiagram('flowchart LR\n A@{img: "https://example.invalid/track.png"}', false)).rejects.toThrow('external image loading')
    expect(mermaidEngine.render).toHaveBeenCalledTimes(calls)
  })

  it('keeps local SVG paint references while rejecting external CSS resources', async () => {
    mermaidEngine.mermaidAPI.getDiagramFromText.mockResolvedValueOnce({ db: { getData: () => ({ nodes: [{ styles: ["fill:url('#local')"] }] }) } })
    mermaidEngine.render.mockResolvedValueOnce({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>Local</text></svg>' })
    await expect(renderMermaidDiagram('local paint', false)).resolves.toContain('Local')
    mermaidEngine.mermaidAPI.getDiagramFromText.mockResolvedValueOnce({ db: { getData: () => ({ nodes: [{ styles: [String.raw`fill:u\72l('https://example.invalid/paint.svg')`] }] }) } })
    const calls = mermaidEngine.render.mock.calls.length
    await expect(renderMermaidDiagram('external paint', false)).rejects.toThrow('external resources')
    expect(mermaidEngine.render).toHaveBeenCalledTimes(calls)
  })
})
