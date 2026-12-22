// SPDX-License-Identifier: MPL-2.0
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppUpdateSnapshotDto } from '@shared/app/appUpdates'
import type { AppShutdownSnapshot } from '@shared/app/appShutdown'
import type { AssetDocumentResourceApi, AssetDocumentSource } from '@shared/assets/assetDocumentResources'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { renderMermaidDiagram } from '@/features/content/mermaidRenderer'
import { ActivityBarTemplate } from '@/frontends/default/templates/ActivityBarTemplate'
import { I18nProvider } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { ConfigurationMarkdownDocument } from './ConfigurationMarkdownDocument'
import { useAppUpdateShellSignals, useAppUpdates, useUpdateActivityBar } from './useAppUpdates'
import { AppShutdownDialog } from './AppShutdownDialog'

vi.mock('@/features/content/mermaidRenderer', () => ({ renderMermaidDiagram: vi.fn() }))
vi.mock('@/features/browser/browserWorkbenchBridge', () => ({ openPreferredBrowserLink: vi.fn().mockResolvedValue(undefined) }))

describe('configuration Markdown document', () => {
  let container: HTMLDivElement
  let root: Root
  let current: string
  const changed = vi.fn()
  const readResource = vi.fn<AssetDocumentResourceApi['readAssetDocumentResource']>()
  const openResource = vi.fn<AssetDocumentResourceApi['openAssetDocumentLink']>()

  function Document({ initial, readOnly = false, documentKey = 'fixture', source }: { initial: string; readOnly?: boolean; documentKey?: string; source?: AssetDocumentSource }) {
    const [markdown, setMarkdown] = useState(initial)
    current = markdown
    return <ConfigurationMarkdownDocument markdown={markdown} readOnly={readOnly} documentKey={documentKey} source={source}
      onMarkdownChange={value => { changed(value); setMarkdown(value) }} />
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    changed.mockClear()
    readResource.mockReset().mockResolvedValue({ fileName: 'image.png', mimeType: 'image/png', previewContentBase64: 'aGVsbG8=' })
    openResource.mockReset().mockResolvedValue(undefined)
    vi.stubGlobal('workbench', { readAssetDocumentResource: readResource, openAssetDocumentLink: openResource })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const render = async (initial: string, readOnly = false, source?: AssetDocumentSource) => act(async () => root.render(<Document initial={initial} readOnly={readOnly} source={source} />))
  async function click(label: string) {
    const button = [...container.querySelectorAll<HTMLElement>('button, .configuration-markdown-document__block-body')].find(node => node.getAttribute('aria-label') === label || node.textContent === label)
    expect(button, label).toBeDefined()
    await act(async () => button!.click())
  }
  async function input(value: string) {
    const textarea = container.querySelector('textarea')!
    expect(textarea).not.toBeNull()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, value)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    return textarea
  }

  it.each([
    ['python', '```python\nfrom docx.oxml import OxmlElement\n\n# comment\n\tprint("ok")\n```'],
    ['text', '```text\n  **literal**\n\nnext\n```'],
    ['', '```\n# literal heading\n```'],
    ['unknown-language', '~~~unknown-language\n- literal\n\n> literal\n~~~'],
    ['python', '````python\n```\n# literal comment\n````'],
    ['python', '```python\n# incomplete fence\n\n  print(1)'],
  ])('renders a complete %s block and offers its complete original source for editing', async (language, source) => {
    await render(source)
    expect(container.querySelectorAll('pre')).toHaveLength(1)
    expect(container.querySelector('pre code')?.className).toBe(language ? `language-${language}` : '')
    expect(container.querySelectorAll('[aria-label="编辑代码块"]')).toHaveLength(1)
    expect(container.querySelector('[aria-label="编辑标题"]')).toBeNull()
    expect(changed).not.toHaveBeenCalled()
    await click('编辑代码块')
    expect(container.querySelector('textarea')?.value).toBe(source)
    await click('完成编辑')
    expect(current).toBe(source)
    expect(changed).not.toHaveBeenCalled()
  })

  it('renders document-wide references, footnotes, lists, math, alerts and safe HTML together', async () => {
    await render('#### **【标题】**\n\n`code` ~~旧~~ ==重点== [引用][ref] 正文[^a]\n\n3. 第三项\n4. 第四项\n   - [x] 完成\n\n| 内容 | 公式 |\n| --- | --- |\n| **值** | $x^2$ |\n\n> [!NOTE]\n> 提示\n\n<details><summary>更多</summary><kbd>Ctrl</kbd></details>\n\n<script>window.bad=true</script>\n\n[ref]: https://example.com\n\n[^a]: 脚注', true)
    expect(container.querySelector('h4 strong')?.textContent).toBe('【标题】')
    expect(container.querySelector('code')?.textContent).toBe('code')
    expect(container.querySelector('del')?.textContent).toBe('旧')
    expect(container.querySelector('mark')?.textContent).toBe('重点')
    expect(container.querySelector('a[href="https://example.com"]')).not.toBeNull()
    expect(container.querySelector('ol')?.start).toBe(3)
    expect(container.querySelector<HTMLInputElement>('.task-list-item input')?.checked).toBe(true)
    expect(container.querySelector('td strong')?.textContent).toBe('值')
    expect(container.querySelector('.katex')).not.toBeNull()
    expect(container.querySelector('aside')?.textContent).toContain('提示')
    expect(container.querySelector('details kbd')?.textContent).toBe('Ctrl')
    expect(container.querySelector('script')).toBeNull()
    const footnote = container.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')!
    expect(container.querySelector(footnote.hash)?.textContent).toContain('脚注')
    expect(container.querySelector('textarea,[aria-label="编辑段落"]')).toBeNull()
    expect(changed).not.toHaveBeenCalled()
  })

  it('preserves neighboring syntax and mixed line endings while editing, finishing and cancelling', async () => {
    const source = '\r\n# Title\r\n\r\nBefore\r\n\r\n```python\r\n\tprint("old")\n# comment\r\n```\r\n\r\n:::unknown  \r\n'
    await render(source)
    await click('编辑代码块')
    const editor = container.querySelector('textarea')!
    const value = editor.value.replace('old', 'new')
    await input(value)
    expect(container.querySelector('textarea')).toBe(editor)
    expect(document.activeElement).toBe(editor)
    expect(current).toBe(source.replace('old', 'new'))
    await click('完成编辑')
    expect(container.querySelector('pre')?.textContent).toContain('new')
    await click('编辑代码块')
    await input(container.querySelector('textarea')!.value.replace('new', 'cancelled'))
    await click('取消编辑')
    expect(current).toBe(source.replace('old', 'new'))
    expect(container.querySelector('pre')?.textContent).not.toContain('cancelled')
  })

  it('keeps typing stable across newly inserted Markdown blocks and permits an empty replacement', async () => {
    await render('Before\n\nAfter')
    await click('编辑段落')
    const editor = await input('First\n\nSecond\n\n```text\nthird\n```')
    expect(container.querySelector('textarea')).toBe(editor)
    expect(current).toBe('First\n\nSecond\n\n```text\nthird\n```\n\nAfter')
    await input('')
    expect(container.querySelector('textarea')).toBe(editor)
    await click('完成编辑')
    expect(current).toBe('\n\nAfter')
    expect(container.querySelector('p')?.textContent).toBe('After')
  })

  it('allows complete-source editing of definitions and restores the original on Escape', async () => {
    const source = '\r\n[ref]: https://example.com\r\n\r\n[^a]: Footnote\r\n'
    await render(source)
    await click('编辑源码')
    expect(container.querySelector('textarea')?.value).toBe(source.replace(/\r\n/gu, '\n'))
    const editor = await input('Full **replacement**\n')
    expect(current).toBe('Full **replacement**\r\n')
    await act(async () => editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(current).toBe(source)
    expect(container.querySelector('textarea')).toBeNull()
  })

  it('keeps complete source copying and wrapping available for folded long code', async () => {
    const code = Array.from({ length: 35 }, (_, index) => `  line ${index}`).join('\n') + '\n'
    const copy = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    await render('```text\n' + code + '```', true)
    expect(container.querySelectorAll('.content-code-block__line')).toHaveLength(30)
    await act(async () => container.querySelector<HTMLButtonElement>('.content-code-block__header button:last-child')!.click())
    expect(copy).toHaveBeenCalledWith(code)
    await act(async () => container.querySelector<HTMLButtonElement>('.content-code-block__fold')!.click())
    expect(container.querySelectorAll('.content-code-block__line')).toHaveLength(35)
    const wrap = container.querySelector<HTMLButtonElement>('.content-code-block__header button[aria-pressed]')!
    const before = wrap.getAttribute('aria-pressed')
    await act(async () => wrap.click())
    expect(wrap.getAttribute('aria-pressed')).not.toBe(before)
    expect(changed).not.toHaveBeenCalled()
  })

  it('shares Mermaid rendering with retained source and visible parse failures', async () => {
    vi.useFakeTimers()
    vi.mocked(renderMermaidDiagram).mockRejectedValue(new Error('Parse error on line 2'))
    await render('```mermaid\nflowchart LR\n A -->\n```', true)
    await act(async () => vi.advanceTimersByTimeAsync(200))
    expect(container.querySelector('.hbs-mermaid details')?.getAttribute('open')).not.toBeNull()
    expect(container.querySelector('.hbs-mermaid__error')?.textContent).toBe('Parse error on line 2')
    expect(container.querySelector('.hbs-mermaid details')?.textContent).toContain('A -->')
    expect(changed).not.toHaveBeenCalled()
  })

  it('opens external links through the existing browser owner and leaves local anchors scoped', async () => {
    await render('[Web](https://example.com)\n\n# Target\n\n[Local](#target)', true)
    await act(async () => container.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')!.click())
    expect(openPreferredBrowserLink).toHaveBeenCalledWith({ url: 'https://example.com' })
    const heading = container.querySelector('h1')!
    const scroll = vi.fn(); heading.scrollIntoView = scroll
    await act(async () => container.querySelector<HTMLAnchorElement>('a[href^="#"]')!.click())
    expect(scroll).toHaveBeenCalledOnce()
  })

  it('retains product and mail links without treating them as relative files', async () => {
    const openProductAddress = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('workbench', { openProductAddress })
    const address = 'hongbaoshu://help/tool-guides/example'
    await render(`[Help](${address}) [Mail](mailto:person@example.com) [Phone](tel:12345)`, true)
    await act(async () => container.querySelector<HTMLAnchorElement>('a[href^="hongbaoshu:"]')!.click())
    expect(openProductAddress).toHaveBeenCalledWith(address)
    expect(container.querySelector('a[href^="mailto:"]')?.getAttribute('target')).toBe('_blank')
    expect(container.querySelector('a[href^="tel:"]')?.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it('renders admitted images without turning remote or unresolved images into browser requests', async () => {
    const inline = 'data:image/png;base64,aGVsbG8='
    const source = `![inline](${inline}) ![remote](https://example.com/image.png) ![relative](./image.png)`
    await render(source, true)
    expect(container.querySelectorAll('img')).toHaveLength(1)
    expect(container.querySelector('img')?.getAttribute('src')).toBe(inline)
    expect([...container.querySelectorAll('[role="img"]')].map(node => node.getAttribute('aria-label'))).toEqual(['remote', 'relative'])
    expect(changed).not.toHaveBeenCalled()
    expect(current).toBe(source)
  })

  it('reads relative Markdown and HTML images through their selected asset identity with dimensions and exact URI intact', async () => {
    const source: AssetDocumentSource = { kind: 'skill', id: 'extension:docs:word', scope: 'system', installationId: 'installed-docs' }
    const href = 'assets/图%20片.png?version=1#thumbnail'
    await render(`![示例](${href})\n\n<img src="${href}" alt="HTML" width="320" height="180">`, true, source)
    expect(readResource).toHaveBeenCalledTimes(2)
    expect(readResource).toHaveBeenCalledWith({ source, href })
    const images = container.querySelectorAll('img')
    expect(images).toHaveLength(2)
    for (const image of images) expect(image.getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=')
    expect(images[1].getAttribute('width')).toBe('320')
    expect(images[1].getAttribute('height')).toBe('180')
    expect(changed).not.toHaveBeenCalled()
  })

  it('preserves a Host image snapshot larger than the untrusted inline-media budget and supports its image MIME', async () => {
    const previewContentBase64 = 'YWFh'.repeat(600_000)
    readResource.mockResolvedValue({ fileName: 'full.avif', mimeType: 'image/avif', previewContentBase64 })
    await render('![Full](images/full.avif)', true, { kind: 'prompt-module', id: 'module', scope: 'profile' })
    expect(container.querySelector('img')?.getAttribute('src')).toBe(`data:image/avif;base64,${previewContentBase64}`)
    expect(changed).not.toHaveBeenCalled()
  })

  it('ignores obsolete image callbacks after source, href and document changes and after unmount', async () => {
    const pending: Array<(value: Awaited<ReturnType<AssetDocumentResourceApi['readAssetDocumentResource']>>) => void> = []
    readResource.mockImplementation(() => new Promise(resolve => pending.push(resolve)))
    const first: AssetDocumentSource = { kind: 'skill', id: 'same-id', scope: 'system', installationId: 'first-installation' }
    const second: AssetDocumentSource = { ...first, installationId: 'second-installation' }
    const show = (source: AssetDocumentSource, href: string, documentKey = 'fixture') => act(async () => root.render(<ConfigurationMarkdownDocument markdown={`![Image](${href})`} readOnly documentKey={documentKey} source={source} onMarkdownChange={changed} />))
    await show(first, 'same.png')
    expect(container.querySelector('[role="img"]')?.getAttribute('aria-busy')).toBe('true')
    await show(second, 'same.png')
    await act(async () => pending[0]({ fileName: 'old.png', mimeType: 'image/png', previewContentBase64: 'b2xk' }))
    expect(container.querySelector('img')).toBeNull()
    await act(async () => pending[1]({ fileName: 'new.png', mimeType: 'image/png', previewContentBase64: 'bmV3' }))
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,bmV3')
    await show(second, 'second.png')
    expect(container.querySelector('img')).toBeNull()
    await show(second, 'second.png', 'new-document')
    await act(async () => pending[2]({ fileName: 'replaced.png', mimeType: 'image/png', previewContentBase64: 'b2xk' }))
    expect(container.querySelector('img')).toBeNull()
    await act(async () => pending[3]({ fileName: 'current.png', mimeType: 'image/png', previewContentBase64: 'bmV3' }))
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,bmV3')
    await show(first, 'third.png', 'new-document')
    await act(async () => root.render(null))
    await act(async () => pending[4]({ fileName: 'late.png', mimeType: 'image/png', previewContentBase64: 'bGF0ZQ==' }))
    expect(container.childElementCount).toBe(0)
  })

  it('shows actual relative-image failures and clears them when the source changes', async () => {
    readResource.mockRejectedValueOnce(new Error('资源已经移除。'))
    const source: AssetDocumentSource = { kind: 'skill', id: 'missing', scope: 'profile' }
    await render('![Image](assets/image.png)', true, source)
    expect(container.querySelector('[role="img"]')?.textContent).toContain('资源已经移除。')
    await act(async () => root.render(<ConfigurationMarkdownDocument markdown="![Image](assets/image.png)" readOnly documentKey="fixture" source={{ ...source, id: 'available' }} onMarkdownChange={changed} />))
    expect(container.textContent).not.toContain('资源已经移除。')
    expect(container.querySelector('img')).not.toBeNull()
    await act(async () => container.querySelector('img')!.dispatchEvent(new Event('error')))
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('图片无法显示。')
  })

  it('opens relative links through the selected asset without guessing the active workspace and reports Host failures', async () => {
    const source: AssetDocumentSource = { kind: 'prompt-module', id: 'module', scope: 'workspace', workspacePath: 'F:/source-workspace', sessionId: 'source-session' }
    const href = 'references/文%20档.md?mode=read#section'
    const toast = vi.spyOn(useWorkbenchStore.getState(), 'addToast')
    await render(`[Reference](${href})`, true, source)
    await act(async () => container.querySelector('a')!.click())
    expect(openResource).toHaveBeenCalledWith({ source, href: 'references/%E6%96%87%20%E6%A1%A3.md?mode=read#section' })
    openResource.mockRejectedValueOnce(new Error('源文件已经移除。'))
    await act(async () => container.querySelector('a')!.click())
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: '源文件已经移除。' })
    expect(changed).not.toHaveBeenCalled()
  })

  it('leaves source-less relative images and links visibly unavailable without reading any active workspace', async () => {
    const toast = vi.spyOn(useWorkbenchStore.getState(), 'addToast')
    await render('![Image](assets/image.png)\n\n[Reference](reference.md)', true)
    expect(container.textContent).toContain('无法确定图片的来源目录。')
    expect(container.querySelector('img')).toBeNull()
    await act(async () => container.querySelector('a')!.click())
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: '无法确定链接的来源目录。' })
    expect(readResource).not.toHaveBeenCalled()
    expect(openResource).not.toHaveBeenCalled()
  })

  it('keeps new documents editable and resets local editing state across document/read-only changes', async () => {
    await render('')
    expect(container.querySelector('textarea')).not.toBeNull()
    await input('New content')
    await click('完成编辑')
    expect(current).toBe('New content')
    await click('编辑段落')
    await act(async () => root.render(<ConfigurationMarkdownDocument markdown="# Other" readOnly={false} documentKey="other" onMarkdownChange={changed} />))
    expect(container.querySelector('textarea')).toBeNull()
    expect(container.querySelector('h1')?.textContent).toBe('Other')
    await click('编辑标题')
    await act(async () => root.render(<ConfigurationMarkdownDocument markdown="# Other" readOnly documentKey="other" onMarkdownChange={changed} />))
    expect(container.querySelector('textarea,[aria-label="编辑标题"]')).toBeNull()
  })

  it('edits a heading in place, preserving its prefix and respecting Chinese composition', async () => {
    await render('## 标题\r\n\r\n正文 **强调**')
    const heading = container.querySelector<HTMLElement>('[aria-label="编辑标题"]')!
    await act(async () => heading.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(container.querySelector('textarea')?.value).toBe('标题')
    const editor = await input('新标题')
    expect(current).toBe('## 新标题\r\n\r\n正文 **强调**')
    await act(async () => editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })))
    expect(container.querySelector('textarea')).toBe(editor)
    await click('完成编辑')
    expect(container.querySelector('h2')?.textContent).toBe('新标题')
    expect(container.querySelector('strong')?.textContent).toBe('强调')
  })

  it('inserts an inline paragraph after a block and cancels an empty insertion without changing the original', async () => {
    const original = '# First\r\n\r\nLast'
    await render(original)
    await click('添加段落')
    const editor = await input('Middle\n\n第二段')
    expect(container.querySelector('textarea')).toBe(editor)
    expect(editor.closest('[data-block-start]')?.getAttribute('data-block-start')).toBe('0')
    await click('完成编辑')
    expect(current.indexOf('Middle')).toBeGreaterThan(current.indexOf('First'))
    expect(current.indexOf('Middle')).toBeLessThan(current.indexOf('Last'))
    expect(current).toContain('Middle\r\n\r\n第二段')
    const saved = current
    await click('添加段落')
    await click('取消编辑')
    expect(current).toBe(saved)
  })

  it('moves complete blocks using keyboard-accessible handles without changing code or reference definitions', async () => {
    const original = 'First\r\n\r\n```text\r\n# literal\n```\n\nLast\n\n[ref]: https://example.com\n'
    await render(original)
    await click('块操作')
    const menu = container.querySelector<HTMLElement>('[role="menu"]')!
    expect(document.activeElement).toBe(menu.querySelector('button'))
    await act(async () => menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })))
    expect(document.activeElement?.textContent).toBe('下移')
    await click('下移')
    expect(current).toBe('```text\r\n# literal\n```\r\n\r\nFirst\n\nLast\n\n[ref]: https://example.com\n')
    expect(container.querySelector('pre')?.textContent).toContain('# literal')
  })
})

describe('useAppUpdates & ActivityBarTemplate update projection', () => {
  function ActivityBarHarness() {
    const uiText = usePrototypeText()
    const updates = useAppUpdates()
    useAppUpdateShellSignals(updates, uiText)
    const bar = useUpdateActivityBar(updates, uiText)
    return <>
      <ActivityBarTemplate values={{ ...bar, goHelp: () => {} }} />
      <AppShutdownDialog updates={updates} />
    </>
  }

  const originalWorkbench = window.workbench
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useWorkbenchStore.setState({ toasts: [] })
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      writable: true,
      value: originalWorkbench,
    })
  })

  async function renderShutdown(initial: Partial<AppShutdownSnapshot> = {}) {
    let change: ((state: AppShutdownSnapshot) => void) | undefined
    let current: AppShutdownSnapshot = {
      phase: 'confirm', intent: 'update', taskCount: 2, approvals: 1, revision: 1, updateReady: true,
      ...initial,
    }
    const action = vi.fn(async () => current)
    Object.defineProperty(window, 'workbench', {
      configurable: true, writable: true,
      value: {
        ...originalWorkbench, getLocalePreference: async () => 'zh-CN',
        getAppUpdateState: async () => ({ currentVersion: '1', status: current.updateReady ? 'downloaded' : 'unsupported' }),
        getAppShutdownState: async () => current,
        onAppShutdownStateChanged: (cb: typeof change) => { change = cb; return () => { change = undefined } },
        appShutdownAction: action,
      },
    })
    await act(async () => { root.render(<I18nProvider><ActivityBarHarness /></I18nProvider>) })
    return {
      action,
      emit: async (patch: Partial<AppShutdownSnapshot>) => {
        current = { ...current, revision: current.revision + 1, ...patch }
        await act(async () => { change?.(current) })
      },
    }
  }

  const dialog = () => container.querySelector<HTMLDialogElement>('dialog.hbs-shutdown')
  const button = (label: string) => Array.from(container.querySelectorAll('button')).find(
    item => item.textContent === label || item.getAttribute('aria-label') === label,
  )!
  const click = async (label: string) => { await act(async () => { button(label).click() }) }

  it('uses a split action only for active work and scopes immediate consent to the displayed revision', async () => {
    const { action, emit } = await renderShutdown()
    expect(document.activeElement).toBe(button('取消'))
    expect(dialog()?.textContent).toContain('2 项任务未结束，1 项等你审批。')
    expect(button('任务完成后更新')).toBeDefined()
    await click('选择更新时间')
    expect(dialog()?.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toBe('任务完成后更新')
    await click('立即更新')
    expect(action).not.toHaveBeenCalled()
    expect(dialog()?.textContent).toContain('立即更新会中断 2 项任务。')
    expect(document.activeElement).toBe(button('选择更新时间'))
    await emit({ taskCount: 3, approvals: 0 })
    expect(dialog()?.textContent).not.toContain('会中断')
    await act(async () => { button('任务完成后更新').click(); button('任务完成后更新').click() })
    expect(action).toHaveBeenCalledExactlyOnceWith('after-tasks', 2)
    await emit({ phase: 'waiting' })
    expect(dialog()).toBeNull()
    expect(container.querySelector('.hbs-update-popup')?.textContent).toContain('等待 3 项任务结束')
    await click('更改')
    expect(action).toHaveBeenLastCalledWith('change', 3)
    await emit({ phase: 'confirm', taskCount: 0 })
    expect(button('选择更新时间')).toBeUndefined()
    await click('立即更新')
    expect(action).toHaveBeenLastCalledWith('now', 4)
  })

  it('offers revocation for a pending quit even if the updater is unavailable, without reopening on each task change', async () => {
    const { action, emit } = await renderShutdown({ intent: 'quit', phase: 'waiting', updateReady: false })
    expect(container.textContent).toContain('已安排任务完成后退出')
    expect(container.textContent).toContain('剩余 2 项任务，1 项等待审批')
    await click('收起')
    await emit({ taskCount: 1, approvals: 0 })
    expect(container.querySelector('.hbs-update-popup')).toBeNull()
    await click('已安排任务完成后退出 · 等待 1 项任务结束')
    await click('撤销安排')
    expect(action).toHaveBeenCalledExactlyOnceWith('cancel', 2)
    await emit({ phase: 'idle' })
    expect(container.querySelector('.hbs-update-icon')).toBeNull()
  })

  it('dismisses only the timing menu on Escape and never reports fake installer progress', async () => {
    const { action, emit } = await renderShutdown({ intent: 'quit' })
    expect(dialog()?.textContent).toContain('退出前会复查版本')
    await click('选择退出时间')
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(dialog()?.querySelector('[role=menu]')).toBeNull()
    expect(action).not.toHaveBeenCalled()
    await click('选择退出时间')
    await click('立即退出')
    expect(action).not.toHaveBeenCalled()
    await click('立即退出')
    expect(action).toHaveBeenLastCalledWith('now', 1)
    for (const phase of ['saving', 'preparing'] as const) {
      await emit({ phase })
      expect(dialog()?.querySelector('[role="progressbar"]')?.hasAttribute('aria-valuenow')).toBe(false)
      expect(dialog()?.querySelector('button')).toBeNull()
      await act(async () => { dialog()?.dispatchEvent(new Event('cancel', { cancelable: true })) })
      expect(action).toHaveBeenCalledTimes(1)
    }
  })

  it('allows cancelling the check and skipping an update only on ordinary quit', async () => {
    const { action, emit } = await renderShutdown({ phase: 'checking' })
    expect(dialog()?.textContent).toContain('正在连接发布源检查新版本')
    expect(button('跳过更新并退出')).toBeUndefined()
    expect(button('立即更新')).toBeUndefined()
    await click('取消')
    expect(action).toHaveBeenLastCalledWith('cancel', 1)
    await emit({ intent: 'quit' })
    await click('跳过更新并退出')
    expect(action).toHaveBeenLastCalledWith('now', 2)
  })

  it('allows explicit discard only for an ordinary quit with a failed draft checkpoint', async () => {
    const { action, emit } = await renderShutdown({ phase: 'failed', draftFailed: true, error: '没有写入权限' })
    expect(dialog()?.textContent).toContain('没有写入权限')
    expect(dialog()?.querySelector('.hbs-shutdown-discard')).toBeNull()
    await click('重试保存')
    expect(action).toHaveBeenLastCalledWith('retry', 1)
    await emit({ intent: 'quit', draftFailed: false, error: '任务读取失败' })
    expect(dialog()?.querySelector('.hbs-shutdown-discard')).toBeNull()
    await emit({ draftFailed: true, error: '草稿保存失败' })
    await click('放弃未保存的输入并退出')
    expect(action).toHaveBeenLastCalledWith('discard', 3)
    await emit({ revision: 1, phase: 'idle' })
    expect(dialog()?.textContent).toContain('草稿保存失败')
    await click('返回应用')
    expect(action).toHaveBeenLastCalledWith('cancel', 3)
  })

  it('computes ring strokeDasharray and transitions from downloading popover to ready restart button', async () => {
    let pushState: ((snapshot: AppUpdateSnapshotDto) => void) | undefined
    const restartAndInstallAppUpdate = vi.fn(async (): Promise<AppUpdateSnapshotDto> => ({
      currentVersion: '0.1.0',
      status: 'installing',
      availableVersion: '2.4.0',
    }))

    Object.defineProperty(window, 'workbench', {
      configurable: true,
      writable: true,
      value: {
        ...originalWorkbench,
        getLocalePreference: vi.fn(async () => 'zh-CN' as const),
        getAppUpdateState: vi.fn(async (): Promise<AppUpdateSnapshotDto> => ({
          currentVersion: '0.1.0',
          status: 'downloading',
          availableVersion: '2.4.0',
          transfer: 'differential',
          progress: {
            percent: 62,
            transferredBytes: 62,
            totalBytes: 100,
            bytesPerSecond: 10,
          },
        })),
        onAppUpdateStateChanged: vi.fn((cb: (snapshot: AppUpdateSnapshotDto) => void) => {
          pushState = cb
          return () => { pushState = undefined }
        }),
        restartAndInstallAppUpdate,
      },
    })

    await act(async () => {
      root.render(
        <I18nProvider>
          <ActivityBarHarness />
        </I18nProvider>,
      )
    })

    const updateBtn = container.querySelector('button[aria-label="正在下载 2.4.0 · 62%"]') as HTMLButtonElement | null
    const helpBtn = container.querySelector('button[aria-label="帮助与说明"]') as HTMLButtonElement | null
    const settingsBtn = container.querySelector('button[aria-label="设置"]') as HTMLButtonElement | null
    expect(updateBtn).not.toBeNull()
    expect(helpBtn).not.toBeNull()
    expect(settingsBtn).not.toBeNull()
    expect(Boolean(updateBtn && helpBtn && (updateBtn.compareDocumentPosition(helpBtn) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true)
    expect(Boolean(helpBtn && settingsBtn && (helpBtn.compareDocumentPosition(settingsBtn) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true)
    expect(updateBtn?.getAttribute('aria-expanded')).toBe('false')
    const progressCircle = container.querySelector('circle[stroke="var(--accent)"]')
    expect(progressCircle?.getAttribute('stroke-dasharray')).toBe('35.06 56.55')

    await act(async () => {
      updateBtn?.click()
    })
    expect(updateBtn?.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('正在下载 2.4.0')
    expect(container.textContent).toContain('增量下载 · 62 B / 100 B')
    expect(container.textContent).not.toContain('后台下载，不影响当前会话')
    const progressBar = container.querySelector('[role="progressbar"]')
    expect(progressBar?.getAttribute('aria-valuenow')).toBe('62')

    await act(async () => {
      pushState?.({
        currentVersion: '0.1.0',
        status: 'downloading',
        availableVersion: '2.4.0',
        progress: { percent: 0, transferredBytes: 23, totalBytes: 0, bytesPerSecond: 1 },
      })
    })
    expect(container.querySelector('[role="progressbar"]')).toBeNull()
    expect(updateBtn?.getAttribute('aria-label')).toBe('正在下载 2.4.0')

    await act(async () => {
      pushState?.({
        currentVersion: '0.1.0', availableVersion: '2.4.0', status: 'downloading', preparing: true, transfer: 'fallback',
        progress: { percent: 100, transferredBytes: 100, totalBytes: 100, bytesPerSecond: 0 },
      })
    })
    expect(container.textContent).toContain('正在准备更新…')
    expect(container.textContent).toContain('增量不可用，已转为完整下载 · 100 B')
    expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toBe('增量不可用，已转为完整下载')
    expect(container.textContent).not.toContain('重启并更新')
    expect(container.querySelector('[role="progressbar"]')).toBeNull()

    await act(async () => {
      pushState?.({
        currentVersion: '0.1.0',
        status: 'downloaded',
        availableVersion: '2.4.0',
        progress: { percent: 100, transferredBytes: 100, totalBytes: 100, bytesPerSecond: 0 },
      })
    })

    expect(container.textContent).toContain('2.4.0 已就绪')
    expect(container.textContent).not.toContain('原样恢复')

    const restartBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === '重启并更新',
    )
    expect(restartBtn).toBeDefined()
    await act(async () => {
      restartBtn?.click()
    })
    expect(restartAndInstallAppUpdate).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(updateBtn)
  })

  it('forwards browser online events and shows a one-time ready toast with restart action per version', async () => {
    let pushState: ((snapshot: AppUpdateSnapshotDto) => void) | undefined
    const notifyAppUpdateNetworkOnline = vi.fn(async (): Promise<AppUpdateSnapshotDto> => ({
      currentVersion: '0.1.0',
      status: 'checking',
    }))
    const restartAndInstallAppUpdate = vi.fn(async (): Promise<AppUpdateSnapshotDto> => ({
      currentVersion: '0.1.0',
      status: 'installing',
      availableVersion: '2.5.0',
    }))

    Object.defineProperty(window, 'workbench', {
      configurable: true,
      writable: true,
      value: {
        ...originalWorkbench,
        getLocalePreference: vi.fn(async () => 'zh-CN' as const),
        getAppUpdateState: vi.fn(async (): Promise<AppUpdateSnapshotDto> => ({
          currentVersion: '0.1.0',
          status: 'idle',
        })),
        onAppUpdateStateChanged: vi.fn((cb: (snapshot: AppUpdateSnapshotDto) => void) => {
          pushState = cb
          return () => { pushState = undefined }
        }),
        notifyAppUpdateNetworkOnline,
        restartAndInstallAppUpdate,
      },
    })

    await act(async () => {
      root.render(
        <I18nProvider>
          <ActivityBarHarness />
        </I18nProvider>,
      )
    })

    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    expect(notifyAppUpdateNetworkOnline).toHaveBeenCalledOnce()

    await act(async () => {
      pushState?.({
        currentVersion: '0.1.0',
        status: 'downloaded',
        availableVersion: '2.5.0',
      })
    })
    expect(useWorkbenchStore.getState().toasts).toHaveLength(1)
    const toast = useWorkbenchStore.getState().toasts[0]
    expect(toast?.message).toBe('新版本 2.5.0 已就绪')
    expect(toast?.action?.label).toBe('重启并更新')

    await act(async () => {
      pushState?.({
        currentVersion: '0.1.0',
        status: 'downloaded',
        availableVersion: '2.5.0',
      })
    })
    expect(useWorkbenchStore.getState().toasts).toHaveLength(1)

    await act(async () => {
      await toast?.action?.onClick()
    })
    expect(restartAndInstallAppUpdate).toHaveBeenCalledOnce()
  })
})
