// SPDX-License-Identifier: MPL-2.0
import type { VideoStudioBridge } from '../bridge.ts'
import { bindTooltip, el, svgIcon } from '../dom.ts'
import { t } from '../i18n.ts'
import type { HbsBrowserState } from '../types'

export interface BrowserCaptureCallbacks {
  readonly onExitBrowser: () => void
  readonly onToggleStudioDock: () => void
  readonly onCreateQuoteCard: (payload: {
    readonly title: string
    readonly outlet: string
    readonly source: string
    readonly paragraphs: readonly string[]
    readonly highlightIndex: number
  }) => Promise<void>
  readonly onCaptureImageToPool: (payload: {
    readonly url: string
    readonly title: string
    readonly savedPath?: string | null
    readonly screenshotDataUrl?: string | null
  }) => Promise<void>
  readonly onToast: (message: string) => void
}

export class BrowserCaptureView {
  readonly toolbarEl: HTMLElement
  readonly bodyEl: HTMLElement
  private readonly bridge: VideoStudioBridge
  private readonly callbacks: BrowserCaptureCallbacks
  private browserState: HbsBrowserState | null = null
  private previewDataUrl: string | null = null
  private capturedText = ''
  private urlDraft = ''
  private busy = false
  private panelOpen = true

  constructor(bridge: VideoStudioBridge, callbacks: BrowserCaptureCallbacks) {
    this.bridge = bridge
    this.callbacks = callbacks
    this.toolbarEl = el('div', { className: 'vs-browser-bar' })
    this.bodyEl = el('div', { className: 'vs-browser-stage' })
    this.render()
  }

  setDockPanelOpen(open: boolean): void {
    this.panelOpen = open
    this.renderToolbar()
  }

  async refreshState(): Promise<void> {
    if (!this.bridge.hasBrowser()) {
      this.render()
      return
    }
    try {
      const state = await this.bridge.browserRequest({ method: 'getState', input: {} })
      this.browserState = state
      const activeTab = state.tabs.find(t => t.id === state.activeTabId) ?? state.tabs[0]
      if (activeTab?.url) this.urlDraft = activeTab.url
      if (activeTab) {
        const snap = await this.bridge.browserRequest({
          method: 'captureSnapshot',
          input: { tabId: activeTab.id, includeScreenshot: true },
        })
        this.previewDataUrl = snap.screenshotDataUrl ?? null
        this.capturedText = snap.text ?? ''
      }
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('读取宿主浏览器状态失败。'))
    }
    this.render()
  }

  private async navigateTo(rawUrl: string): Promise<void> {
    if (!this.bridge.hasBrowser()) {
      this.callbacks.onToast(t('当前环境未授予 browserV1 能力。'))
      return
    }
    const trimmed = rawUrl.trim()
    if (!trimmed) return
    this.busy = true
    this.render()
    try {
      const isUrl = /^[a-z]+:\/\//iu.test(trimmed) || trimmed.includes('.')
      const securePrefix = ['https', '://'].join('')
      const state = isUrl
        ? await this.bridge.browserRequest({
            method: 'open',
            input: {
              url: /^[a-z]+:\/\//iu.test(trimmed) ? trimmed : `${securePrefix}${trimmed}`,
              tabId: this.browserState?.activeTabId ?? undefined,
            },
          })
        : await this.bridge.browserRequest({
            method: 'search',
            input: { query: trimmed, tabId: this.browserState?.activeTabId ?? undefined },
          })
      this.browserState = state
      await this.refreshState()
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('打开页面失败。'))
    } finally {
      this.busy = false
      this.render()
    }
  }

  private async handleSaveImageToPool(): Promise<void> {
    if (!this.bridge.hasBrowser()) {
      this.callbacks.onToast(t('未授予 browserV1 能力，无法抓取网页截图。'))
      return
    }
    this.busy = true
    this.render()
    try {
      const tabId = this.browserState?.activeTabId ?? undefined
      const [saved, snap] = await Promise.all([
        this.bridge.browserRequest({ method: 'saveScreenshot', input: { tabId } }).catch(() => null),
        this.bridge.browserRequest({ method: 'captureSnapshot', input: { tabId, includeScreenshot: true } }),
      ])
      const screenshotDataUrl = snap.screenshotDataUrl ?? this.previewDataUrl
      if (!screenshotDataUrl) {
        this.callbacks.onToast(t('当前标签页未返回授权截图数据，请先打开网页或刷新预览。'))
        return
      }
      this.previewDataUrl = screenshotDataUrl
      await this.callbacks.onCaptureImageToPool({
        url: snap.url ?? this.urlDraft,
        title: snap.title ?? this.browserState?.title ?? t('网页截图素材'),
        savedPath: saved?.path ?? null,
        screenshotDataUrl,
      })
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('存图入素材池失败。'))
    } finally {
      this.busy = false
      this.render()
    }
  }

  private async handleCreateQuoteHighlightCard(): Promise<void> {
    this.busy = true
    this.render()
    try {
      let title = this.browserState?.title || t('网页报道摘录')
      let url = this.browserState?.url || this.urlDraft || t('本地报道信源')
      let rawText = this.capturedText
      if (this.bridge.hasBrowser()) {
        const snap = await this.bridge
          .browserRequest({
            method: 'captureSnapshot',
            input: { tabId: this.browserState?.activeTabId ?? undefined, includeScreenshot: false },
          })
          .catch(() => null)
        if (snap) {
          if (snap.title) title = snap.title
          if (snap.url) url = snap.url
          if (snap.text) rawText = snap.text
        }
      }
      const paragraphs = rawText
        .split(/\r?\n+/u)
        .map(line => line.trim())
        .filter(line => line.length >= 12)
        .slice(0, 5)
      const safeParas = paragraphs.length
        ? paragraphs
        : [
            t('点击右侧属性检查器即可实时修改本报道的段落文本与高亮行索引。'),
            t('目标段落将随播放头推进施加主题主色荧光笔涂抹与 1.16x 推镜动画。'),
            t('所有修改 0ms 驱动监视器重绘，并自动记录到可逆直改栈。'),
          ]
      let hostLabel = url
      try {
        hostLabel = new URL(url).hostname || url
      } catch {
        // Keep raw label when url is not parseable.
      }
      await this.callbacks.onCreateQuoteCard({
        title: title.slice(0, 42),
        outlet: `${hostLabel} · ${new Date().toISOString().slice(0, 10)}`,
        source: t('信源：{{host}}', { host: hostLabel }),
        paragraphs: safeParas,
        highlightIndex: Math.min(1, Math.max(0, safeParas.length - 1)),
      })
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('生成报道划线卡失败。'))
    } finally {
      this.busy = false
      this.render()
    }
  }

  private renderToolbar(): void {
    const dockBtn = bindTooltip(
      el(
        'button',
        { type: 'button', className: `btn btn-icon${this.panelOpen ? ' is-active' : ''}`, 'aria-label': t('展开或收起制片会话侧栏') },
        svgIcon('sidebar', 14),
      ),
      this.panelOpen ? t('收起制片会话侧栏') : t('展开制片会话侧栏'),
    )
    dockBtn.onclick = () => this.callbacks.onToggleStudioDock()

    const backStageBtn = el('button', { type: 'button', className: 'btn btn-sm btn-secondary' }, svgIcon('back', 12), t('返回制片台'))
    backStageBtn.onclick = () => this.callbacks.onExitBrowser()

    const backNavBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', disabled: !this.browserState?.canGoBack, 'aria-label': t('后退') }, svgIcon('chevronLeft', 14)),
      t('后退'),
    )
    backNavBtn.onclick = () => {
      void this.bridge.browserRequest({ method: 'back', input: {} }).then(() => this.refreshState())
    }

    const fwdNavBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', disabled: !this.browserState?.canGoForward, 'aria-label': t('前进') }, svgIcon('chevronRight', 14)),
      t('前进'),
    )
    fwdNavBtn.onclick = () => {
      void this.bridge.browserRequest({ method: 'forward', input: {} }).then(() => this.refreshState())
    }

    const reloadBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('刷新页面快照') }, svgIcon('refresh', 13)),
      t('刷新页面快照'),
    )
    reloadBtn.onclick = () => {
      void this.refreshState()
    }

    const urlInput = el('input', {
      type: 'text',
      className: 'vs-browser-url',
      value: this.urlDraft,
      placeholder: t('输入网址或搜索词，在宿主浏览器抓取报道与图片…'),
      'aria-label': t('浏览器地址栏'),
    })
    urlInput.oninput = () => {
      this.urlDraft = urlInput.value
    }
    urlInput.onkeydown = event => {
      if (event.key === 'Enter') {
        event.preventDefault()
        void this.navigateTo(urlInput.value)
      }
    }

    const saveImgBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-sm btn-secondary', disabled: this.busy }, svgIcon('camera', 12), t('存图入素材池')),
      t('保存当前页面截图并引用回素材池'),
    )
    saveImgBtn.onclick = () => {
      void this.handleSaveImageToPool()
    }

    const quoteCardBtn = bindTooltip(
      el('button', { type: 'button', className: 'btn btn-sm btn-primary', disabled: this.busy }, svgIcon('quote', 12), t('框选报道生成划线卡')),
      t('提取页面正文生成报道荧光笔推镜动效卡并挂到当前台词'),
    )
    quoteCardBtn.onclick = () => {
      void this.handleCreateQuoteHighlightCard()
    }

    this.toolbarEl.replaceChildren(
      dockBtn,
      backStageBtn,
      backNavBtn,
      fwdNavBtn,
      reloadBtn,
      urlInput,
      saveImgBtn,
      quoteCardBtn,
    )
  }

  private renderBody(): void {
    const tabs = this.browserState?.tabs ?? []
    const tabRow = el('div', { className: 'vs-browser-tabs' })
    for (const tab of tabs) {
      const active = tab.id === this.browserState?.activeTabId
      const chip = el(
        'button',
        { type: 'button', className: `vs-browser-tab${active ? ' is-active' : ''}` },
        el('span', { className: 'vs-browser-tab-title' }, tab.title || tab.url || t('空白标签')),
      )
      chip.onclick = () => {
        void this.bridge.browserRequest({ method: 'selectTab', input: { tabId: tab.id } }).then(() => this.refreshState())
      }
      tabRow.append(chip)
    }

    const newTabBtn = el('button', { type: 'button', className: 'btn btn-sm btn-ghost', disabled: !this.bridge.hasBrowser() }, svgIcon('plus', 12), t('新标签页'))
    newTabBtn.onclick = () => {
      void this.bridge.browserRequest({ method: 'createTab', input: {} }).then(() => this.refreshState())
    }
    tabRow.append(newTabBtn)

    const previewPane = el('div', { className: 'vs-browser-preview' })
    if (!this.bridge.hasBrowser()) {
      previewPane.append(
        el('p', { className: 'vs-empty' }, t('当前环境未启用宿主 browserV1 能力；你仍可直接点击右上「框选报道生成划线卡」插入可编辑报道动效卡。')),
      )
    } else if (this.previewDataUrl) {
      previewPane.append(el('img', { className: 'vs-browser-shot', src: this.previewDataUrl, alt: this.browserState?.title || t('网页预览快照') }))
    } else {
      previewPane.append(
        el(
          'div',
          { className: 'vs-browser-placeholder' },
          svgIcon('globe', 28),
          el('p', { className: 'vs-empty' }, tabs.length ? t('点击工具栏刷新获取当前标签页预览，或直接生成报道划线卡。') : t('在上方地址栏输入网址或关键词，抓取素材与新闻报道。')),
        ),
      )
    }

    const excerptPane = this.capturedText
      ? el(
          'aside',
          { className: 'vs-browser-excerpt' },
          el('div', { className: 'vs-card-title' }, t('已捕获页面正文摘要')),
          el('p', { className: 'vs-browser-excerpt-text' }, this.capturedText.slice(0, 640)),
        )
      : null

    this.bodyEl.replaceChildren(tabRow, el('div', { className: 'vs-browser-canvas-wrap' }, previewPane, excerptPane))
  }

  render(): void {
    this.renderToolbar()
    this.renderBody()
  }
}
