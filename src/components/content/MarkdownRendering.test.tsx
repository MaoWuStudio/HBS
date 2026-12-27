// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PrototypeMarkdown } from '@/frontends/default/content/PrototypeMarkdown'
import { PrototypeUserBody } from '@/frontends/default/content/PrototypeUserBody'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { WorkbenchFileActionsProvider } from '@/frontends/default/workbench/WorkbenchFileActions'
import { ChatRichMarkdown } from '@/features/chat/components/ChatRichMarkdown'
import { MessagePresentationScope } from '@/features/chat/activity/messagePresentationState'
import { parseMarkdownSyntax } from '@/features/content/markdownParser'
import { I18nProvider } from '@/i18n/I18nProvider'
import { projectWebSource } from '@shared/runtime/readback/webSources'
import { webCitationContentFingerprint } from '@shared/providers/providerWebCitations'
import { CodeBlock } from './CodeBlock'
import { MarkdownContent } from './MarkdownContent'
import { MarkdownDiffBlock } from './MarkdownDiffBlock'

describe('Markdown rendering across surfaces', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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

  const surfaces = ['chat', 'thinking', 'file', 'shared', 'user'] as const
  async function render(source: string, surface: typeof surfaces[number] = 'chat') {
    const content = surface === 'shared' ? <ChatRichMarkdown text={source} /> : surface === 'user' ? <PrototypeUserBody text={source} />
      : <PrototypeMarkdown content={source} workspaceRoot="E:/fixture" {...(surface === 'file' ? { relativePath: 'docs/example.md' } : {})} inheritTypography={surface === 'thinking'} />
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><WorkbenchFileActionsProvider>{content}</WorkbenchFileActionsProvider></PrototypeUiProvider></MemoryRouter>))
  }

  it('reuses settled syntax across row remounts while applying current URL handling and replacement text', async () => {
    const values = new Map<string, unknown>()
    const source = '[Read][ref]\n\n[ref]: https://example.com/original'
    async function show(text: string, revision: string) {
      await act(async () => root.render(<MessagePresentationScope values={values} name="reply">
        <MarkdownContent text={text} cacheSyntax urlTransform={url => url + revision} />
      </MessagePresentationScope>))
    }
    await show(source, '#one')
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/original#one')
    const slot = values.get('["reply"]["markdown-syntax"]') as { current: { source: string } }
    const originalSyntax = slot.current
    expect(originalSyntax.source).toBe(source)
    await act(async () => root.render(null))
    await show(source, '#two')
    expect(slot.current).toBe(originalSyntax)
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/original#two')
    await show(source.replace('original', 'edited'), '#two')
    expect(slot.current).not.toBe(originalSyntax)
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/edited#two')
  })

  describe.each(surfaces)('%s common Markdown rendering', surface => {
    it('ends bare links at unmatched Chinese closing brackets while preserving explicit and Unicode URLs', async () => {
      await render('登录 **山西省政务服务网**（http://zwfw.shanxi.gov.cn/）或 **其他平台**。\n\n【www.example.com/】继续\n\nhttps://example.com/词条（说明）\n\nhttps://example.com/%EF%BC%89\n\n[https://example.com/目录）或](https://example.com/目录）或)\n\n<https://example.com/目录）或>\n\n`http://example.com/）原文`', surface)
      expect([...container.querySelectorAll('a')].map(node => decodeURI(node.getAttribute('href')!))).toEqual([
        'http://zwfw.shanxi.gov.cn/', 'http://www.example.com/', 'https://example.com/词条（说明）', 'https://example.com/）',
        'https://example.com/目录）或', 'https://example.com/目录）或',
      ])
      expect(container.textContent).toContain('（http://zwfw.shanxi.gov.cn/）或 其他平台。')
      expect(container.querySelector('code')?.textContent).toBe('http://example.com/）原文')
    })
    it('recognizes Chinese punctuation inside adjacent emphasis without rewriting escaped text', async () => {
      await render('提取并修正**【模块二：修炼境界】**（继续）。**《总纲》**和**《世界观》**直接梳理。\n\n`**代码原文**` 与 \\*\\*原文\\*\\*', surface)
      expect([...container.querySelectorAll('strong')].map(e => e.textContent)).toEqual(['【模块二：修炼境界】', '《总纲》', '《世界观》'])
      expect(container.querySelector('code')?.textContent).toBe('**代码原文**')
      expect(container.textContent).toContain('**原文**')
    })
    it('keeps inline code and currency intact alongside real math', async () => {
      await render("`print('step1. next')`\n\n价格 $5，另一个 $10。公式 $x^2$。`$literal$`", surface)
      expect([...container.querySelectorAll('code')].map(e => e.textContent)).toContain("print('step1. next')")
      expect(container.textContent).toContain('价格 $5，另一个 $10。')
      expect(container.querySelectorAll('.katex')).toHaveLength(1)
      expect(container.querySelector('annotation')?.textContent).toBe('x^2')
    })
    it('renders dollar, backslash, fenced and table math', async () => {
      await render('箭头 $\\rightarrow$，分式 \\(\\frac{1}{2}\\)。\n\n$$\n\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}\n$$\n\n\\[\\sum_{i=1}^n i\\]\n\n```math\n\\sqrt{x}\n```\n\n| 公式 |\n| --- |\n| $a_b$ |', surface)
      expect(container.querySelectorAll('.katex')).toHaveLength(6)
      expect(container.querySelector('td .katex')).not.toBeNull()
      expect(container.querySelectorAll('annotation')).toHaveLength(6)
    })
    it('keeps TeX links and external images untrusted alongside ordinary math', async () => {
      await render('公式 $\\frac{1}{2}$。链接 $\\href{https://example.invalid/math}{blocked}$。图片 $\\includegraphics{https://example.invalid/math.png}$。', surface)
      expect(container.querySelectorAll('.katex')).toHaveLength(3)
      expect(container.querySelector('annotation')?.textContent).toBe('\\frac{1}{2}')
      expect(container.querySelector('a')).toBeNull()
      expect(container.querySelector('img')).toBeNull()
    })
    it('preserves numbered lists and resolves footnote links inside their own surface', async () => {
      await render('3. 第三项\n4. 第四项\n\n正文[^one]\n\n[^one]: 注释内容。', surface)
      expect(container.querySelector('ol')?.start).toBe(3)
      const anchors = [...container.querySelectorAll<HTMLAnchorElement>('a[href*="fn"]')]
      expect(anchors).toHaveLength(2)
      for (const anchor of anchors) {
        const target = document.getElementById(decodeURIComponent(anchor.hash.slice(1)))
        expect(target).not.toBeNull()
        expect(container.contains(target)).toBe(true)
      }
    })
  })

  it('expands a large TeX macro argument without overflowing the stack', async () => {
    const formula = String.raw`\def\f#1{\def\g{#1}}\f{${'a'.repeat(160_000)}}x`
    await render(`$$\n${formula}\n$$`)
    expect(container.querySelector('.katex-html')?.textContent).toBe('x')
    expect(container.querySelector('annotation')?.textContent).toBe(formula)
  })

  it('reparses streamed syntax without discarding following text', async () => {
    await render('开始 **【模块')
    expect(container.textContent).toContain('模块')
    await render('开始 **【模块】**，公式 $\\frac{1}{')
    expect(container.querySelector('strong')?.textContent).toBe('【模块】')
    await render('开始 **【模块】**，公式 $\\frac{1}{2}$，结束。')
    expect(container.querySelectorAll('.katex')).toHaveLength(1)
    expect(container.textContent).toContain('结束。')
  })

  it('preserves H4 and scrolls to duplicate-safe local headings', async () => {
    await render('#### 标题\n\n[跳转](#标题)\n\n#### 标题')
    const headings = [...container.querySelectorAll('h4')]
    expect(headings).toHaveLength(2)
    expect(headings[0].id).not.toBe(headings[1].id)
    const scroll = vi.fn()
    headings[0].scrollIntoView = scroll
    await act(async () => container.querySelector<HTMLAnchorElement>('a')!.click())
    expect(scroll).toHaveBeenCalledOnce()
  })

  it('supports alerts, highlights and Chinese strikethrough while preserving code and HTML text', async () => {
    await render('> [!NOTE]\n> 一个提示\n\n这是==重点==，删除~~【旧规则】~~继续。\n\n`==literal==`\n\n<script>window.bad=true</script>')
    expect(container.querySelector('aside')?.textContent).toContain('一个提示')
    expect(container.querySelector('mark')?.textContent).toBe('重点')
    expect(container.querySelector('del')?.textContent).toBe('【旧规则】')
    expect(container.querySelector('code')?.textContent).toBe('==literal==')
    expect(container.querySelector('script')).toBeNull()
    expect(container.textContent).toContain('<script>window.bad=true</script>')
  })

  it('shows invalid or unfinished math as readable source and does not execute TeX links', async () => {
    await render('$$\n\\frac{1}{')
    expect(container.textContent).toContain('$$\n\\frac{1}{')
    await render('$\\frac{1}{$\n\n$\\notARealCommand{a}$\n\n$\\href{javascript:alert(1)}{bad}$\n\n$docs/readme.md$')
    expect(container.querySelector('.katex-error')).not.toBeNull()
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
    expect(container.querySelector('[data-hbs-ref]')).toBeNull()
    expect(container.textContent).toContain('notARealCommand')
  })

  it('highlights Python and displays structured diffs through both scene renderers', async () => {
    for (const surface of ['chat', 'shared'] as const) {
      await render('```python\ndef f():\n    # comment\n    return 1\n```\n\n```diff\n-old\n+new\n```', surface)
      expect(container.querySelector('.hljs-keyword')?.textContent).toBe('def')
      expect(container.querySelector('.hljs-comment')?.textContent).toBe('# comment')
      expect(container.querySelector('.message__diff-line--add')?.textContent).toContain('new')
      expect(container.querySelector('.message__diff-line--del')?.textContent).toContain('old')
    }
  })

  it('scopes identical footnotes to separate messages and copies the original block TeX', async () => {
    const source = '正文[^one]\n\n[^one]: 注释。\n\n$$\n\\frac{1}{2}\n$$'
    const copy = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><WorkbenchFileActionsProvider><PrototypeMarkdown content={source} /><PrototypeMarkdown content={source} /></WorkbenchFileActionsProvider></PrototypeUiProvider></MemoryRouter>))
    const ids = [...container.querySelectorAll('[id]')].map(e => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const scope of container.querySelectorAll('.hbs-markdown-content')) for (const link of scope.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
      expect(scope.contains(document.getElementById(link.hash.slice(1)))).toBe(true)
    }
    await act(async () => container.querySelector<HTMLButtonElement>('.hbs-math-block button')!.click())
    expect(copy).toHaveBeenCalledWith('\\frac{1}{2}')
  })

  it('renders display math on a single line and inside lists and blockquotes', async () => {
    await render('$$x^2$$\n\n> $$\n> \\sqrt{x}\n> $$\n\n- 公式\n\n  $$\n  \\frac{1}{2}\n  $$')
    expect(container.querySelectorAll('.katex-display')).toHaveLength(3)
    expect(container.querySelector('blockquote .katex-display')).not.toBeNull()
    expect(container.querySelector('li .katex-display')).not.toBeNull()
  })
})

describe('Markdown HTML and frontmatter rendering', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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

  const surfaces = ['chat', 'thinking', 'file', 'shared-file', 'user'] as const
  async function render(source: string, surface: typeof surfaces[number] = 'chat') {
    const content = surface === 'shared-file' ? <ChatRichMarkdown text={source} fileContext={{ workspacePath: 'E:/fixture', relativePath: 'docs/example.md' }} /> : surface === 'user' ? <PrototypeUserBody text={source} />
      : <PrototypeMarkdown content={source} workspaceRoot="E:/fixture" {...(surface === 'file' ? { relativePath: 'docs/example.md' } : {})} inheritTypography={surface === 'thinking'} />
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><WorkbenchFileActionsProvider>{content}</WorkbenchFileActionsProvider></PrototypeUiProvider></MemoryRouter>))
  }

  describe.each(surfaces)('%s HTML through the common Markdown owner', surface => {
    it('renders inline semantics and table breaks while preserving escaped examples and code', async () => {
      await render('| 内容 |\n| --- |\n| A<br>B<br/>C<br />D<BR>E |\n\nH<sub>2</sub>O x<sup>2</sup> <kbd>Ctrl</kbd> <mark>重点</mark> <u>下划线</u> <ins>新增</ins> <del>旧</del> <s>失效</s> <b>粗</b> <i>斜</i> <strong>粗体</strong> <em>斜体</em> <code>&lt;br&gt;</code>\n\n`<br>` \\<br> &lt;br&gt;\n\n```html\n<br><kbd>X</kbd>\n```', surface)
      expect(container.querySelectorAll('td br')).toHaveLength(4)
      for (const tag of ['sub', 'sup', 'kbd', 'mark', 'u', 'ins', 'del', 's', 'b', 'i', 'strong', 'em']) expect(container.querySelector(tag)).not.toBeNull()
      expect(container.querySelectorAll('br')).toHaveLength(4)
      expect([...container.querySelectorAll('code')].map(code => code.textContent)).toContain('<br>')
      expect(container.textContent).toContain('<br><kbd>X</kbd>')
    })

    it('hides closed comments only and preserves unfinished streaming content', async () => {
      await render('A<!-- note -->B\n\n<!-- internal\nmessage -->\n\n正文\n\n`<!-- visible -->`', surface)
      expect(container.textContent).toContain('AB')
      expect(container.textContent).not.toContain('internal')
      expect(container.textContent).toContain('<!-- visible -->')
      await render('前文\n\n<!-- unfinished\n\n后续正文', surface)
      expect(container.textContent).toContain('<!-- unfinished')
      expect(container.textContent).toContain('后续正文')
      await render('<div>块内<!-- unfinished\n\n后续正文', surface)
      expect(container.textContent).toContain('<!-- unfinished')
      expect(container.textContent).toContain('后续正文')
    })

    it('supports structure, scoped anchors and accessible merged tables', async () => {
      await render('<div><p>段落</p><hr><blockquote>引文</blockquote><ol start="3"><li>第三项</li></ol></div>\n\n<a name="目标"></a>\n\n[跳转](#目标)\n\n<table><caption>标题</caption><thead><tr><th id="head" colspan="2" scope="colgroup">合并</th></tr></thead><tbody><tr><td headers="head" rowspan="2">A<br>B</td><td>内容</td></tr><tr><td>后行</td></tr></tbody></table>', surface)
      expect(container.querySelector('blockquote')?.textContent).toBe('引文')
      expect(container.querySelector('ol')?.start).toBe(3)
      expect(container.querySelector('caption')?.textContent).toBe('标题')
      expect(container.querySelector('th')?.colSpan).toBe(2)
      expect(container.querySelector('td')?.rowSpan).toBe(2)
      expect(container.querySelector('td')?.headers).toBe(container.querySelector('th')?.id)
      const link = container.querySelector<HTMLAnchorElement>('a[href^="#"]')!
      const target = document.getElementById(decodeURIComponent(link.hash.slice(1)))!
      expect(container.contains(target)).toBe(true)
      const scroll = vi.fn(); target.scrollIntoView = scroll
      await act(async () => link.click())
      expect(scroll).toHaveBeenCalledOnce()
      expect(document.activeElement).toBe(target)
    })

    it('retains native details state when streamed Markdown grows and reveals nested anchor targets', async () => {
      const text = '<details open><summary>外层</summary>\n\n<details><summary>内层</summary>\n\n## 标题\n\n**粗体** $x^2$\n\n</details>\n\n</details>\n\n[跳转](#标题)'
      await render(text, surface)
      const outer = container.querySelector('details')!
      const inner = outer.querySelector('details')!
      expect(outer.open).toBe(true); expect(inner.open).toBe(false)
      await act(async () => { outer.open = false; outer.dispatchEvent(new Event('toggle')) })
      await render(`${text}\n\n继续输出`, surface)
      expect(container.querySelector('details')).toBe(outer)
      expect(outer.open).toBe(false)
      expect(container.querySelector('.katex')).not.toBeNull()
      await act(async () => container.querySelector<HTMLAnchorElement>('a[href^="#"]')!.click())
      expect(outer.open).toBe(true); expect(inner.open).toBe(true)
    })

    it('keeps active content, remote media and forged internal markers outside the rendering boundary', async () => {
      await render('<span data-hbs-source-citation="0" data-math-source="fake">plain</span><a data-hbs-ref=\'{"path":"secret.md","raw":"fake"}\' href="javascript:alert(1)" onclick="alert(1)">fake</a>\n\n<img src="https://tracker.example/pixel" onerror="alert(1)">\n\n<div style="position:fixed" class="hbs-markdown-alert">text</div>\n\n<script>window.bad=true</script>', surface)
      expect(container.querySelector('[data-hbs-ref],[data-hbs-source-citation],[data-math-source]')).toBeNull()
      expect(container.querySelector('[onclick],[onerror],script,iframe')).toBeNull()
      expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
      expect(container.querySelector('img')).toBeNull()
      expect(container.querySelector('[style*="fixed"]')).toBeNull()
      expect(container.textContent).toContain('<script>window.bad=true</script>')
    })
  })

  it('preserves image dimensions and captions through admitted media while user bubbles retain image links', async () => {
    const text = '<figure><img src="data:image/png;base64,AA==" width="80" height="40" title="说明" alt="sample"><figcaption>图注</figcaption></figure>'
    for (const surface of ['chat', 'file', 'shared-file'] as const) {
      await render(text, surface)
      expect(container.querySelector('img')?.getAttribute('width')).toBe('80')
      expect(container.querySelector('img')?.getAttribute('height')).toBe('40')
      expect(container.querySelector('figcaption')?.textContent).toBe('图注')
    }
    await render(text, 'user')
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('a')?.textContent).toBe('sample')
    await render('<img src="data:image/png;base64,AA==" width="-8" height="40px">')
    expect(container.querySelector('img')?.hasAttribute('width')).toBe(false)
    expect(container.querySelector('img')?.hasAttribute('height')).toBe(false)
  })

  it('keeps an unfinished details block readable and preserves its expansion as the closing tag arrives', async () => {
    const start = '<details><summary>更多</summary>\n\n**已经输出**'
    await render(start)
    const details = container.querySelector('details')!
    expect(details.textContent).toContain('已经输出')
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')) })
    await render(`${start}\n\n后续内容\n\n</details>`)
    expect(container.querySelector('details')).toBe(details)
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('后续内容')
  })

  it('reads HTML workspace images through the existing Host path and retains their dimensions', async () => {
    const read = vi.fn(async () => ({ mimeType: 'image/png', previewContentBase64: 'AA==' }))
    vi.stubGlobal('workbench', { readWorkspaceFile: read })
    await render('<img src="./figure.png" width="160" height="90" alt="figure">', 'shared-file')
    expect(read).toHaveBeenCalledWith('E:/fixture', 'docs/figure.png', undefined)
    expect(container.querySelector('img')?.getAttribute('width')).toBe('160')
    expect(container.querySelector('img')?.getAttribute('height')).toBe('90')
  })

  it.each(['chat', 'file', 'shared-file'] as const)('retains explicit anchors when a %s HTML link becomes a workspace reference', async surface => {
    await render('<a id="文件位置" href="README.md">说明</a>\n\n[回到文件](#文件位置)', surface)
    const jump = container.querySelector<HTMLAnchorElement>('a[href^="#"]')!
    const target = document.getElementById(decodeURIComponent(jump.hash.slice(1)))!
    expect(container.contains(target)).toBe(true)
    expect(target.textContent).toBe('说明')
    await act(async () => jump.click())
    expect(document.activeElement).toBe(target)
  })

  it.each(['chat', 'shared-file'] as const)('retains all preformatted HTML text and copies it through the existing %s code component', async surface => {
    const copy = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    await render('<pre>first<strong>middle</strong>last\n  indented</pre>\n\n<pre><code>one</code> between <code>two</code> after</pre>\n\n<pre><code class="language-python">def f():\n    return 1</code></pre>', surface)
    expect(container.textContent).toContain('firstmiddlelast')
    expect(container.textContent).toContain('one between two after')
    expect(container.querySelector('.hljs-keyword')?.textContent).toBe('def')
    const copyButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => /复制/u.test(button.getAttribute('aria-label') ?? ''))!
    await act(async () => copyButton.click())
    expect(copy).toHaveBeenCalledWith('firstmiddlelast\n  indented')
  })

  it('keeps source offsets for citations inside HTML without allowing author-supplied citation spans', async () => {
    const text = '<p>有<strong>证据</strong>的结论。</p>\n\n<span data-hbs-source-citation="0">fake</span>'
    const source = projectWebSource({ title: '实际来源', url: 'https://example.com/reference' })!
    const citations = { schemaVersion: 1 as const, contentLength: text.length, contentFingerprint: webCitationContentFingerprint(text), citations: [{ offset: text.indexOf('</p>'), source }] }
    await act(async () => root.render(<MemoryRouter><ChatRichMarkdown text={text} citations={citations} /></MemoryRouter>))
    expect(container.querySelectorAll('.chat-source--citation')).toHaveLength(1)
    expect(container.querySelector('p')?.textContent).toBe('有证据的结论。1')
    expect(container.querySelector('span:last-child')?.textContent).not.toBe('')
  })

  describe.each(['file', 'shared-file'] as const)('%s metadata presentation', surface => {
    it.each(['---\ntitle: 示例\ntags: [a, b]\n---', '---\r\ntitle: 示例\r\n---', '+++\ntitle = "示例"\nlarge = 9223372036854775807\n+++'])('shows complete metadata in a closed panel without changing following content: %s', async header => {
      const copy = vi.fn(async () => {})
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
      await render(`${header}\n\n# 正文`, surface)
      const metadata = container.querySelector<HTMLDetailsElement>('details.hbs-markdown-frontmatter')!
      expect(metadata).not.toBeNull(); expect(metadata.open).toBe(false)
      expect(metadata.querySelector('summary')?.textContent).toBe('文件元数据')
      for (const line of header.split(/\r?\n/u)) expect(metadata.textContent).toContain(line)
      const copyButton = [...metadata.querySelectorAll<HTMLElement>('button,[role="button"]')].find(button => /复制/u.test(button.getAttribute('aria-label') ?? button.getAttribute('data-hbs-tooltip') ?? ''))!
      expect(copyButton).toBeDefined()
      await act(async () => copyButton.click())
      expect(copy).toHaveBeenCalledWith(header)
      expect(container.querySelector('h1')?.textContent).toBe('正文')
    })
    it.each(['---\nordinary prose\n---', '---\ntitle: [broken\n---', '+++\ntitle = "broken\n+++', '---\ntitle: unfinished'])('does not hide ordinary separators or invalid/incomplete headers: %s', async text => {
      await render(`${text}\n\n正文`, surface)
      expect(container.querySelector('details.hbs-markdown-frontmatter')).toBeNull()
      expect(container.textContent).toContain('正文')
      expect(container.textContent).toContain(text.includes('ordinary') ? 'ordinary prose' : text.includes('unfinished') ? 'unfinished' : 'broken')
    })
  })

  it.each(['chat', 'thinking', 'user'] as const)('leaves metadata examples visible in %s', async surface => {
    await render('---\ntitle: 示例\n---\n\n正文', surface)
    expect(container.querySelector('details.hbs-markdown-frontmatter')).toBeNull()
    expect(container.textContent).toContain('title: 示例')
  })
})

describe('Markdown worker rendering', () => {
  interface Request { id: number; text: string; filePreview: boolean }
  class ParseWorker {
    static instance: ParseWorker
    requests: Request[] = []
    onmessage?: (event: MessageEvent<unknown>) => void
    onerror?: (event: ErrorEvent) => void
    onmessageerror?: () => void
    constructor() { ParseWorker.instance = this }
    postMessage(request: Request) { this.requests.push(request) }
    terminate() {}
    complete() {
      const request = this.requests.shift()!
      this.onmessage?.({ data: { id: request.id, tree: parseMarkdownSyntax(request.text, request.filePreview) } } as MessageEvent)
    }
  }

  let host: HTMLDivElement
  let root: Root
  const padding = '完整中文正文。'.repeat(10_000)

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('Worker', ParseWorker)
    host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  const render = (text: string, filePreview = false) => act(async () => root.render(<MarkdownContent text={text} filePreview={filePreview} />))

  it('uses the same Chinese autolink boundaries in the worker and retains citation source offsets', async () => {
    const sentence = '登录（http://zwfw.shanxi.gov.cn/）或其他平台。'
    const text = sentence + '\n\n' + padding
    await render(text)
    await act(async () => ParseWorker.instance.complete())
    expect(host.querySelector('a')?.getAttribute('href')).toBe('http://zwfw.shanxi.gov.cn/')
    expect(host.textContent).toContain(sentence)
    const paragraph = parseMarkdownSyntax(sentence, false).children[0]
    if (paragraph.type !== 'paragraph') throw new Error('Expected a paragraph')
    const link = paragraph.children.find(node => node.type === 'link')!
    const suffix = paragraph.children[paragraph.children.indexOf(link) + 1]
    expect(link.position?.end.offset).toBe(sentence.indexOf('）或'))
    expect(suffix.position?.start.offset).toBe(link.position?.end.offset)
  })

  it('keeps the full current source visible while parsing, ignores obsolete results and preserves Markdown transforms', async () => {
    const first = `# 旧标题\n\n${padding}`
    const second = `---\ntitle: 当前文档\n---\n\n# 新标题\n\n> [!NOTE]\n> 中文**【强调】**与==重点==。\n\n公式 $x^2$。\n\n末尾[^n]\n\n[^n]: 完整注释\n\n${padding}\n\n最后标记`
    await render(first)
    expect(host.querySelector('[data-markdown-pending]')?.textContent).toBe(first)
    await render(second, true)
    expect(host.querySelector('[data-markdown-pending]')?.textContent).toBe(second)
    expect(ParseWorker.instance.requests).toHaveLength(1)
    await act(async () => ParseWorker.instance.complete())
    expect(host.querySelector('h1')).toBeNull()
    expect(host.textContent).toContain('最后标记')
    await act(async () => ParseWorker.instance.complete())
    expect(host.querySelector('[data-markdown-pending]')).toBeNull()
    expect(host.querySelector('h1')?.textContent).toBe('新标题')
    expect(host.querySelector('details')?.textContent).toContain('当前文档')
    expect(host.querySelector('aside strong')?.textContent).toBe('【强调】')
    expect(host.querySelector('mark')?.textContent).toBe('重点')
    expect(host.querySelectorAll('.katex')).toHaveLength(1)
    for (const anchor of host.querySelectorAll<HTMLAnchorElement>('a[href*="fn"]')) expect(host.querySelector(`[id="${decodeURIComponent(anchor.hash.slice(1))}"]`)).not.toBeNull()
    await act(async () => root.render(<MarkdownContent text={second} filePreview components={{ p: ({ children }) => <p data-scene>{children}</p> }} />))
    expect(host.querySelector('details')?.textContent).toContain('当前文档')
    expect(host.querySelectorAll('aside')).toHaveLength(1)
    expect(host.querySelectorAll('[data-footnotes]')).toHaveLength(1)
  })

  it('keeps full-document references across render groups and preserves open details during a streamed update', async () => {
    const text = `[跳到末尾](#最后标题)与跨段注释[^end]\n\n<details><summary>保留展开</summary>完整说明</details>\n\n${Array.from({ length: 40 }, () => '## 相同标题\n\n段落\n\n').join('')}${padding}\n\n## 最后标题\n\n[^end]: 末尾完整注释`
    await render(text)
    await act(async () => ParseWorker.instance.complete())
    const details = host.querySelector('details')!
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')) })
    const headings = [...host.querySelectorAll('h2')].filter(node => node.textContent === '相同标题' || node.textContent === '最后标题')
    expect(new Set(headings.map(node => node.id)).size).toBe(41)
    expect(decodeURIComponent(host.querySelector('a')!.hash)).toBe(`#${headings.at(-1)!.id}`)
    const footnote = host.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')!
    expect(document.getElementById(decodeURIComponent(footnote.hash.slice(1)))?.textContent).toContain('末尾完整注释')
    await render(`${text}\n\n继续完整输出`)
    expect(host.querySelector('[data-markdown-pending]')?.textContent).toContain('继续完整输出')
    expect(details.style.display).not.toBe('none')
    await act(async () => ParseWorker.instance.complete())
    expect(host.querySelector('details')).toBe(details)
    expect(details.open).toBe(true)
    expect(host.textContent).toContain('继续完整输出')
  })

  it('falls back to the same complete sanitized Markdown when the worker fails', async () => {
    const text = `# 完整回退\n\n${padding}\n\n<script>window.injected=true</script>\n\n**末尾**`
    await render(text)
    await act(async () => ParseWorker.instance.onerror?.({ preventDefault() {} } as ErrorEvent))
    expect(host.querySelector('[data-markdown-pending]')).toBeNull()
    expect(host.querySelector('h1')?.textContent).toBe('完整回退')
    expect(host.querySelector('script')).toBeNull()
    expect(host.querySelector('strong')?.textContent).toBe('末尾')
  })
})

describe('CodeBlock interactions', () => {
  let container: HTMLDivElement
  let root: Root
  const writeText = vi.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    writeText.mockReset().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const click = async (button: Element) => { await act(async () => { (button as HTMLElement).click() }) }

  it('folds after 30 logical lines, expands and collapses while copying the complete source', async () => {
    const text = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
    const copied = vi.fn()
    act(() => root.render(<CodeBlock language="ts" text={text} onCopyResult={copied} />))
    expect(container.textContent).toContain('TypeScript')
    expect(container.querySelectorAll('.content-code-block__line')).toHaveLength(30)
    await click(container.querySelector('.content-code-block__fold')!)
    expect(container.querySelectorAll('.content-code-block__line')).toHaveLength(40)
    await click(container.querySelector('.content-code-block__fold')!)
    expect(container.querySelectorAll('.content-code-block__line')).toHaveLength(30)
    await click(container.querySelectorAll('.content-code-block__header button')[1])
    expect(writeText).toHaveBeenCalledWith(text)
    expect(copied).toHaveBeenCalledWith({ ok: true, lines: 40 })
    expect(container.querySelector('.content-code-block__header .lucide-check')).not.toBeNull()
  })

  it('shares code wrapping within one session, independently of plain text and other sessions', async () => {
    const scope = 'code-wrap-shared-test'
    const render = () => root.render(<>
      <CodeBlock text="a" language="ts" preferenceScope={scope} />
      <CodeBlock text="b" language="js" preferenceScope={scope} />
      <CodeBlock text="c" preferenceScope={scope} />
      <CodeBlock text="d" language="ts" preferenceScope="other-code-session" />
    </>)
    act(render)
    expect([...container.querySelectorAll('[data-wrap]')].map((node) => node.getAttribute('data-wrap'))).toEqual(['false', 'false', 'true', 'false'])
    await click(container.querySelector('.content-code-block__header button')!)
    expect([...container.querySelectorAll('[data-wrap]')].map((node) => node.getAttribute('data-wrap'))).toEqual(['true', 'true', 'true', 'false'])
    act(() => root.render(null))
    act(render)
    expect(container.querySelector('[data-wrap]')?.getAttribute('data-wrap')).toBe('true')
  })

  it('retains multiline highlighted spans and blank lines without an extra trailing line', () => {
    act(() => root.render(<CodeBlock language="ts" text={'/* first\n\nlast */\n'} highlighted={<span className="hljs-comment">{'/* first\n\nlast */\n'}</span>} />))
    expect(container.querySelectorAll('.content-code-block__line')).toHaveLength(3)
    expect(container.querySelectorAll('.hljs-comment')).toHaveLength(3)
    expect(container.textContent).toContain('last */')
  })

  it('keeps highlighted source exact through expand, collapse and wrap rerenders', async () => {
    const lines = Array.from({ length: 40 }, (_, index) => `const item${index + 1} = "value"`)
    act(() => root.render(<ChatRichMarkdown text={['```ts', ...lines, '```'].join('\n')} />))
    const displayed = () => [...container.querySelectorAll('.content-code-block__source')].map((element) => element.textContent)
    expect(displayed()).toEqual(lines.slice(0, 30))
    await click(container.querySelector('.content-code-block__fold')!)
    expect(displayed()).toEqual(lines)
    await click(container.querySelector('.content-code-block__header button')!)
    expect(displayed()).toEqual(lines)
    await click(container.querySelector('.content-code-block__fold')!)
    expect(displayed()).toEqual(lines.slice(0, 30))
  })

  it('reports clipboard failure and allows a later retry', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'))
    const copied = vi.fn()
    act(() => root.render(<CodeBlock text="copy me" onCopyResult={copied} />))
    const button = container.querySelectorAll('.content-code-block__header button')[1]
    await click(button)
    expect(copied).toHaveBeenLastCalledWith({ ok: false })
    expect(container.querySelector('[role="status"]')?.textContent).toMatch(/失败|failed/)
    await click(button)
    expect(copied).toHaveBeenLastCalledWith({ ok: true, lines: 1 })
  })

  it('does not report success for a stale copy failure after the code changes', async () => {
    let reject: (failure: Error) => void = () => {}
    writeText.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail }))
    const copied = vi.fn()
    act(() => root.render(<CodeBlock text="old code" onCopyResult={copied} />))
    await click(container.querySelectorAll('.content-code-block__header button')[1])
    act(() => root.render(<CodeBlock text="new code" onCopyResult={copied} />))
    await act(async () => reject(new Error('clipboard unavailable')))
    expect(copied).not.toHaveBeenCalled()
    expect(container.querySelector('.content-code-block__header .lucide-check')).toBeNull()
  })

  it('shows line numbers only with an owner-provided file header', () => {
    act(() => root.render(<CodeBlock language="ts" text={'a\nb'} fileHeader={<button>example.ts:50</button>} startLine={50} />))
    expect([...container.querySelectorAll('.content-code-block__number')].map((node) => node.textContent)).toEqual(['50', '51'])
    act(() => root.render(<CodeBlock language="ts" text="a" startLine={50} />))
    expect(container.querySelector('.content-code-block__number')).toBeNull()
  })
})

describe('MarkdownDiffBlock', () => {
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
    vi.unstubAllGlobals()
  })

  it('shows accurate full-diff +/- stats while collapsed and renders the complete >200-line >64KiB diff when expanded', () => {
    const paddedChunk = 'x'.repeat(280)
    const raw = [
      'diff --git a/src/example.ts b/src/example.ts',
      '--- a/src/example.ts',
      '+++ b/src/example.ts',
      '@@ -1,60 +1,220 @@',
      ...Array.from({ length: 60 }, (_, index) => `-old-${index}-${paddedChunk}`),
      ...Array.from({ length: 220 }, (_, index) => `+new-${index}-${paddedChunk}`),
    ].join('\n')

    expect(new TextEncoder().encode(raw).byteLength).toBeGreaterThan(64 * 1024)

    act(() => {
      root.render(
        <MemoryRouter>
          <I18nProvider>
            <MarkdownDiffBlock raw={raw} />
          </I18nProvider>
        </MemoryRouter>,
      )
    })

    expect(container.querySelector('.message__diff-stat--add')?.textContent).toBe('+220')
    expect(container.querySelector('.message__diff-stat--del')?.textContent).toBe('−60')
    expect(container.querySelectorAll('.message__diff-line')).toHaveLength(30)

    const toggleButton = container.querySelector<HTMLButtonElement>('.message__diff-more')
    expect(toggleButton).not.toBeNull()
    expect(toggleButton?.getAttribute('aria-expanded')).toBe('false')

    act(() => {
      toggleButton?.click()
    })

    expect(toggleButton?.getAttribute('aria-expanded')).toBe('true')
    const renderedLines = container.querySelectorAll('.message__diff-line')
    expect(renderedLines).toHaveLength(284)
    expect(renderedLines[renderedLines.length - 1]?.textContent).toContain(`new-219-${paddedChunk}`)
  })
})
