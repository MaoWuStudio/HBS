// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Root as HtmlRoot } from 'hast'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import {
  MARKDOWN_SECTION_MIN_BLOCKS,
  rehypeMarkdownSection,
  rehypeMarkdownSections,
  type MarkdownSectionCache,
} from '@/features/content/markdownSections'

const sectionRenderSpy = vi.hoisted(() => vi.fn())
const parsedSources = vi.hoisted(() => vi.fn())

vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-markdown')>()
  const Markdown = actual.default
  return {
    ...actual,
    default: (props: import('react').ComponentProps<typeof Markdown>) => {
      parsedSources(props.children)
      const sectionEntry = props.rehypePlugins?.find(
        (plugin): plugin is [typeof rehypeMarkdownSection, HtmlRoot] =>
          Array.isArray(plugin) && plugin[0] === rehypeMarkdownSection,
      )
      if (sectionEntry) {
        sectionRenderSpy(sectionEntry[1])
      }
      return <Markdown {...props} />
    },
  }
})

vi.mock('@/features/content/mermaidRenderer', () => ({ renderMermaidDiagram: vi.fn() }))

import { MarkdownContent } from './MarkdownContent'
import { MessagePresentationScope } from '@/features/chat/activity/messagePresentationState'
import { createStreamingMarkdownSectioner } from '@/features/content/streamingMarkdownSections'
import { renderMermaidDiagram } from '@/features/content/mermaidRenderer'

describe('MarkdownContent streaming section memoization', () => {
  it('resumes completed lines and recovers from late anchors and replacements', () => {
    const split = createStreamingMarkdownSectioner()
    const stable = ('a'.repeat(1400) + '\n\n').repeat(4)
    let text = ''
    for (const chunk of [stable.slice(0, 3500), stable.slice(3500), 'paragraph', '\n\nh', 'ReF ', ' = ', '"', '#target']) {
      text += chunk
      expect(split(text)).toEqual(createStreamingMarkdownSectioner()(text))
    }
    expect(split(text)).toBeNull()
    expect(split(stable + 'replacement')).toEqual(createStreamingMarkdownSectioner()(stable + 'replacement'))
  })

  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    sectionRenderSpy.mockClear()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([
    ['fenced code', '~~~xml\n<outer>\n\n' + 'code '.repeat(400) + '\n\n</outer>\n~~~'],
    ['math', '$$\na + b\n\n' + ' x'.repeat(900) + '\n\nc\n$$'],
    ['loose list', '1. first\n\n2. ' + 'item '.repeat(350) + '\n\n3. third'],
    ['html', '<details>\n\n<summary>more</summary>\n\n' + 'HTML '.repeat(400) + '\n\n</details>'],
    ['table', '| A | B |\n|---|---|\n| ' + 'cell '.repeat(350) + ' | value |'],
  ])('keeps the complete %s block in one streaming section', (_, block) => {
    const text = ('ordinary prose '.repeat(120) + '\n\n').repeat(4) + block + '\n\nFinal paragraph'
    const sections = createStreamingMarkdownSectioner()(text)!
    expect(sections.join('')).toBe(text)
    expect(sections.some(section => section.includes(block))).toBe(true)
  })

  it.each([
    ['$$E = mc^2$$', '$$'],
    ['```foo```', '```'],
  ])('keeps later fences intact after the inline expression %s', (inline, fence) => {
    const prefix = ('prose '.repeat(220) + '\n\n').repeat(4)
    const block = [fence, 'first '.repeat(200), '', 'second '.repeat(200), fence].join('\n')
    const text = prefix + inline + '\n\n' + block + '\n\nEnd'
    const split = createStreamingMarkdownSectioner()
    split(text.slice(0, text.indexOf(inline) + 4))
    const sections = split(text)!
    expect(sections.join('')).toBe(text)
    expect(sections.some(part => part.includes(block))).toBe(true)
  })

  it('keeps a completed long stream formatted with its open details and selected text', async () => {
    const postMessage = vi.fn()
    vi.stubGlobal('Worker', class { postMessage = postMessage })
    const values = new Map<string, unknown>()
    const text = Array.from({ length: 60 }, (_, i) => 'Paragraph ' + i + ': ' + 'content '.repeat(160)).join('\n\n')
      + '\n\n<details><summary>More</summary>Expanded</details>'
    expect(text.length).toBeGreaterThan(64 * 1024)
    const render = (completed: boolean) => act(async () => root.render(
      <MessagePresentationScope name="reply" values={values}><MarkdownContent text={text} cacheSyntax={completed} /></MessagePresentationScope>,
    ))
    await render(false)
    const details = container.querySelector('details')!
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')) })
    const selected = container.querySelector('p')!.firstChild!
    const range = document.createRange()
    range.setStart(selected, 0)
    range.setEnd(selected, 9)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    await render(true)
    expect(container.querySelector('[data-markdown-pending]')).toBeNull()
    expect(postMessage).not.toHaveBeenCalled()
    expect(container.querySelector('details')).toBe(details)
    expect(details.open).toBe(true)
    expect(selection.anchorNode).toBe(selected)
    expect(selection.toString()).toBe('Paragraph')

    await act(async () => root.render(null))
    await render(true)
    expect(container.querySelector('details')?.open).toBe(true)
  })

  it('parses only the growing tail of a long streaming chapter and restores whole-document references', async () => {
    const stable = Array.from({ length: 30 }, (_, index) => 'Chapter ' + index + ': ' + '正文'.repeat(250)).join('\n\n')
    const initial = stable + '\n\nTail [source][ref]'
    await act(async () => root.render(<MarkdownContent text={initial} cacheSyntax={false} />))
    const first = container.querySelector('p')
    parsedSources.mockClear()
    await act(async () => root.render(<MarkdownContent text={initial + '…'} cacheSyntax={false} />))
    expect(container.querySelector('p')).toBe(first)
    const reparsed = parsedSources.mock.calls.map(call => call[0]).filter(Boolean)
    expect(reparsed.length).toBe(1)
    expect(reparsed[0].length).toBeLessThan(2048)
    const final = initial + '\n\n[ref]: https://example.org'
    for (const cacheSyntax of [false, true]) {
      await act(async () => root.render(<MarkdownContent text={final} cacheSyntax={cacheSyntax} />))
      expect(container.querySelector('a')?.href).toBe('https://example.org/')
      expect(container.querySelectorAll('.hbs-markdown-content')).toHaveLength(1)
    }
  })

  it('reuses stable HAST Root references for completed preceding sections without structuredClone so memo(MarkdownSection) skips re-rendering them during streaming', async () => {
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
    const blocks = Array.from({ length: MARKDOWN_SECTION_MIN_BLOCKS + 2 }, (_, idx) => (
      `### 第 ${idx + 1} 节\n\n这是第 ${idx + 1} 段稳定正文，包含 [参考链接](https://example.com/${idx}) 与 \`inline_code_${idx}\`。`
    ))

    const initialStreamText = blocks.join('\n\n')
    const pass1Transform = (url: string) => `${url}?pass=1`
    const pass2Transform = (url: string) => `${url}?pass=2`
    await act(async () => {
      root.render(<MarkdownContent text={initialStreamText} urlTransform={pass1Transform} />)
    })
    expect(container.textContent).toContain('第 1 节')
    expect(container.textContent).toContain(`第 ${MARKDOWN_SECTION_MIN_BLOCKS + 2} 节`)

    expect(sectionRenderSpy).toHaveBeenCalledTimes(6)
    const firstPassSectionRoots = sectionRenderSpy.mock.calls.map(([tree]) => tree as HtmlRoot)
    expect(cloneSpy).not.toHaveBeenCalled()

    sectionRenderSpy.mockClear()

    const appendedStreamText = `${initialStreamText}继续流式追加尾部字符……`
    await act(async () => {
      root.render(<MarkdownContent text={appendedStreamText} urlTransform={pass1Transform} />)
    })

    expect(container.textContent).toContain('继续流式追加尾部字符……')
    expect(sectionRenderSpy).toHaveBeenCalledTimes(1)
    expect(sectionRenderSpy.mock.calls[0]![0]).not.toBe(firstPassSectionRoots[5])
    expect(cloneSpy).not.toHaveBeenCalled()

    await act(async () => {
      root.render(<MarkdownContent text={appendedStreamText} urlTransform={pass2Transform} />)
    })
    const firstLink = container.querySelector('a')
    expect(firstLink?.getAttribute('href')).toBe('https://example.com/0?pass=2')
  })

  it('preserves identical HAST Root object identity in MarkdownSectionCache for unchanged closed sections and invalidates when reference definitions arrive', () => {
    const cache: MarkdownSectionCache = { roots: [] }
    const parseWithCache = (markdown: string) => {
      const processor = unified()
        .use(remarkParse)
        .use(remarkRehype)
        .use(rehypeMarkdownSections, { cache })
      return processor.runSync(processor.parse(markdown)) as HtmlRoot
    }

    const prefix = [
      'Paragraph 1 with [deferred][ref].',
      'Paragraph 2.',
      'Paragraph 3.',
      'Paragraph 4.',
      'Paragraph 5.',
      'Paragraph 6.',
      'Paragraph 7 tail',
    ].join('\n\n')

    const tree1 = parseWithCache(prefix)
    const tree2 = parseWithCache(`${prefix} growing...`)

    const sec0Pass1 = (tree1.children[0] as { data?: { hbsMarkdownSection?: HtmlRoot } }).data?.hbsMarkdownSection
    const sec1Pass1 = (tree1.children[1] as { data?: { hbsMarkdownSection?: HtmlRoot } }).data?.hbsMarkdownSection
    const sec0Pass2 = (tree2.children[0] as { data?: { hbsMarkdownSection?: HtmlRoot } }).data?.hbsMarkdownSection
    const sec1Pass2 = (tree2.children[1] as { data?: { hbsMarkdownSection?: HtmlRoot } }).data?.hbsMarkdownSection

    expect(sec0Pass1).toBeDefined()
    expect(sec0Pass2).toBe(sec0Pass1)
    expect(sec1Pass2).toBe(sec1Pass1)

    const tree3 = parseWithCache(`${prefix} done.\n\n[ref]: https://example.com/resolved`)
    const sec0Pass3 = (tree3.children[0] as { data?: { hbsMarkdownSection?: HtmlRoot } }).data?.hbsMarkdownSection
    expect(sec0Pass3).not.toBe(sec0Pass1)
    expect(sec1Pass2).toBe((tree3.children[1] as { data?: { hbsMarkdownSection?: HtmlRoot } }).data?.hbsMarkdownSection)
  })
})

describe('MermaidBlock rendering inside MarkdownContent', () => {
  const engine = vi.mocked(renderMermaidDiagram)
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    engine.mockReset()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const render = async (text: string) => {
    await act(async () => root.render(<MarkdownContent text={'```mermaid\n' + text + '\n```'} />))
    await act(async () => vi.advanceTimersByTimeAsync(200))
  }

  it('renders a diagram and preserves its exact source for viewing and copying', async () => {
    engine.mockResolvedValue('<svg xmlns="http://www.w3.org/2000/svg"><text>开始</text></svg>')
    const copy = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    await render('flowchart LR\n A[开始] --> B[结束]')
    expect(container.querySelector('img')?.src).toContain('data:image/svg+xml')
    expect(container.querySelector('svg text')).toBeNull()
    expect(container.querySelector('details')?.textContent).toContain('A[开始] --> B[结束]')
    await act(async () => container.querySelector<HTMLButtonElement>('.hbs-mermaid__header .tool-call__copy-btn')!.click())
    expect(copy).toHaveBeenCalledWith('flowchart LR\n A[开始] --> B[结束]\n')
  })

  it('retains source and the actual parse error when a diagram is incomplete', async () => {
    engine.mockRejectedValue(new Error('Parse error on line 2'))
    await render('flowchart LR\n A -->')
    expect(container.querySelector('details')?.open).toBe(true)
    expect(container.querySelector('.hbs-mermaid__error')?.textContent).toBe('Parse error on line 2')
    expect(container.textContent).toContain('A -->')
  })

  it('ignores stale diagram results after a streamed update and cancels queued work on unmount', async () => {
    let oldResult!: (value: string) => void
    engine.mockImplementationOnce(() => new Promise(resolve => { oldResult = resolve })).mockResolvedValueOnce('<svg>new</svg>')
    await render('flowchart LR\n A --> B')
    await render('flowchart LR\n A --> C')
    await act(async () => oldResult('<svg>old</svg>'))
    expect(decodeURIComponent(container.querySelector('img')!.src)).toContain('<svg>new</svg>')
    await act(async () => root.render(<MarkdownContent text={'```mermaid\nflowchart LR\nA --> D\n```'} />))
    await act(async () => root.render(null))
    await act(async () => vi.advanceTimersByTimeAsync(200))
    expect(engine).toHaveBeenCalledTimes(2)
  })
})
