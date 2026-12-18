// SPDX-License-Identifier: MPL-2.0
import type { StudioBridge } from './bridge'
import { closeAnchoredMenu, el, formatTime, openAnchoredMenu, openModalDialog, svgIcon } from './dom'
import type { HubTabId, LibraryInfo, StudioProjectItem, TemplateSummary, WorldInstance } from './types'

export interface HubActions {
  onOpenWork: (worldId: string) => void
  onOpenProject: (project: StudioProjectItem) => void
  onResumeRunning: () => void
  onStopRunning: () => void
  onRefresh: () => Promise<void>
  onRefreshProjects: () => Promise<void>
  onToast: (message: string) => void
}

export class HubView {
  readonly root: HTMLElement
  private readonly portalCapsule: HTMLElement
  private readonly portalButtons = new Map<HubTabId, HTMLButtonElement>()
  private readonly bodyHost: HTMLElement
  private activeTab: HubTabId = 'library'
  private storeSearch = ''
  private storeDetailId: string | null = null
  private repoSearch = ''
  private repoCollapsed = false
  private selectedWorldId: string | null = null
  private runningWorldId: string | null = null
  private info: LibraryInfo = { templates: [], worlds: [], activeWorldId: null, quickActions: [] }
  private projects: StudioProjectItem[] = []

  constructor(
    private readonly bridge: StudioBridge,
    private readonly actions: HubActions,
  ) {
    this.root = el('div', { className: 'hbs-view-pane', 'data-view': 'hub' })
    this.portalCapsule = this.buildPortalCapsule()
    this.bodyHost = el('div', { className: 'hub-body-host' })
    this.root.append(this.portalCapsule, this.bodyHost)
  }

  private buildPortalCapsule(): HTMLElement {
    const capsule = el('div', {
      className: 'portal-capsule portal-capsule-fixed',
      role: 'tablist',
      'aria-label': '主导航',
    })
    const tabs: Array<{ id: HubTabId; label: string; icon: 'store' | 'library' | 'edit' }> = [
      { id: 'store', label: '商店', icon: 'store' },
      { id: 'library', label: '仓库', icon: 'library' },
      { id: 'studio', label: '工坊', icon: 'edit' },
    ]
    for (const item of tabs) {
      const btn = el(
        'button',
        {
          type: 'button',
          className: 'portal-seg',
          role: 'tab',
          id: `portal-tab-${item.id}`,
          'aria-selected': String(this.activeTab === item.id),
        },
        svgIcon(item.icon, 13),
        el('span', null, item.label),
      )
      btn.onclick = () => {
        closeAnchoredMenu()
        const changed = this.activeTab !== item.id
        this.activeTab = item.id
        if (item.id !== 'store') this.storeDetailId = null
        this.render()
        if (changed && item.id === 'studio') {
          void this.actions.onRefreshProjects()
        }
      }
      this.portalButtons.set(item.id, btn)
      capsule.append(btn)
    }
    return capsule
  }

  private syncPortalSelection(): void {
    for (const [id, btn] of this.portalButtons) {
      btn.setAttribute('aria-selected', String(this.activeTab === id))
    }
  }

  setTab(tab: HubTabId): void {
    this.activeTab = tab
    if (tab !== 'store') this.storeDetailId = null
    this.render()
  }

  setRunningWorld(worldId: string | null): void {
    if (this.runningWorldId === worldId) return
    this.runningWorldId = worldId
    if (!this.root.hidden) this.render()
  }

  updateProjects(projects: StudioProjectItem[]): void {
    this.projects = projects
    if (this.activeTab === 'studio' && !this.root.hidden) {
      this.render()
    }
  }

  update(info: LibraryInfo, preferredWorldId?: string | null): void {
    this.info = info
    const candidate = preferredWorldId ?? this.selectedWorldId ?? info.activeWorldId ?? info.worlds[0]?.id ?? null
    this.selectedWorldId = info.worlds.some(w => w.id === candidate) ? candidate : (info.worlds[0]?.id ?? null)
    this.render()
  }

  private async acquireTemplate(template: TemplateSummary): Promise<void> {
    try {
      const created = await this.bridge.library<{ worldId: string }>('create', { templateId: template.id })
      this.selectedWorldId = created.worldId
      this.actions.onToast(`已将「${template.title}」加入仓库。`)
      await this.actions.onRefresh()
      this.activeTab = 'library'
      this.storeDetailId = null
      this.render()
    } catch (err) {
      this.actions.onToast(err instanceof Error ? err.message : '获取失败。')
    }
  }

  private renderRunningGroup(): HTMLElement | null {
    if (!this.runningWorldId) return null
    const world = this.info.worlds.find(w => w.id === this.runningWorldId)
    if (!world) return null

    const resumeBtn = el(
      'button',
      { type: 'button', className: 'live-running-pill', 'aria-label': `返回正在运行的 ${world.title}` },
      el('span', { className: 'live-dot' }),
      el('span', null, `运行中：${world.title}`),
    )
    resumeBtn.onclick = () => this.actions.onResumeRunning()

    const stopBtn = el(
      'button',
      { type: 'button', className: 'btn btn-ghost btn-xs', 'data-action': 'stop-running', title: '关闭运行实例', 'aria-label': '关闭运行实例' },
      svgIcon('close', 12),
      '关闭',
    )
    stopBtn.onclick = () => this.actions.onStopRunning()

    return el('div', { className: 'running-group' }, resumeBtn, stopBtn, el('span', { className: 'island-sep' }))
  }

  private openImportDialog(): void {
    const textarea = el('textarea', {
      className: 'field-textarea mono',
      rows: 7,
      placeholder: '粘贴本地包 JSON，或选择 .json 文件…',
      'aria-label': '包 JSON 内容',
    })
    const fileInput = el('input', { type: 'file', accept: '.json,application/json', hidden: true })
    fileInput.onchange = async () => {
      const file = fileInput.files?.[0]
      if (!file) return
      textarea.value = await file.text()
    }
    const pickBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm' }, svgIcon('upload', 13), '选择文件')
    pickBtn.onclick = () => fileInput.click()

    const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, '取消')
    const submitBtn = el('button', { type: 'button', className: 'btn btn-primary' }, '导入')

    const dlg = openModalDialog({
      title: '导入本地包',
      body: [
        el('div', { style: 'display:flex;align-items:center;justify-content:flex-end;gap:8px;' }, pickBtn, fileInput),
        textarea,
      ],
      actions: [cancelBtn, submitBtn],
    })
    cancelBtn.onclick = () => dlg.close()
    submitBtn.onclick = async () => {
      const raw = textarea.value.trim()
      if (!raw) {
        this.actions.onToast('请先选择或粘贴包 JSON。')
        return
      }
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const imported = await this.bridge.library<{ templateId: string; title: string }>('import', { cartridge: parsed })
        dlg.close()
        this.actions.onToast(`已导入「${imported.title}」。`)
        await this.actions.onRefresh()
      } catch (err) {
        this.actions.onToast(err instanceof Error ? err.message : '导入失败。')
      }
    }
  }

  private async openCreateProject(): Promise<void> {
    try {
      await this.bridge.workspaceSlots({ type: 'create' })
    } catch (err) {
      this.actions.onToast(err instanceof Error ? err.message : '打开新建工作区弹窗失败。')
    }
  }

  private async openAttachExistingWorkspace(): Promise<void> {
    try {
      await this.bridge.workspaceSlots({ type: 'open-attach-picker' })
    } catch (err) {
      this.actions.onToast(err instanceof Error ? err.message : '打开工作区关联弹窗失败。')
    }
  }

  private async enterProject(project: StudioProjectItem): Promise<void> {
    try {
      const entered = await this.bridge.workspaceSlots<StudioProjectItem>({
        type: 'enter',
        id: project.id,
      })
      this.actions.onOpenProject(entered ?? project)
    } catch (err) {
      this.actions.onToast(err instanceof Error ? err.message : '打开项目失败。')
    }
  }

  private openDetachProjectDialog(project: StudioProjectItem): void {
    const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, '取消')
    const confirmBtn = el('button', { type: 'button', className: 'btn btn-danger', 'data-action': 'confirm-detach-project' }, '移出工坊列表')
    const dlg = openModalDialog({
      title: `移出「${project.name}」`,
      subtitle: '仅取消此工作区的「游戏 · 工坊」显示通道，不会删除工作区本身或磁盘上的任何文件。',
      body: [el('div', { className: 'mono muted', style: 'font-size:11.5px;word-break:break-all;' }, project.pathSummary || '未配置目录')],
      actions: [cancelBtn, confirmBtn],
    })
    cancelBtn.onclick = () => dlg.close()
    confirmBtn.onclick = async () => {
      try {
        await this.bridge.workspaceSlots({ type: 'detach', id: project.id })
        dlg.close()
        this.projects = this.projects.filter(p => p.id !== project.id)
        this.actions.onToast(`已将「${project.name}」移出工坊项目列表。`)
        this.render()
      } catch (err) {
        this.actions.onToast(err instanceof Error ? err.message : '移出失败。')
      }
    }
  }

  private openRenameDialog(world: WorldInstance): void {
    const inp = el('input', { className: 'field-input', value: world.title, 'aria-label': '新名称', autofocus: true })
    const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, '取消')
    const saveBtn = el('button', { type: 'button', className: 'btn btn-primary' }, '保存')
    const dlg = openModalDialog({
      title: '重命名',
      body: [el('label', { className: 'field-label' }, '名称', inp)],
      actions: [cancelBtn, saveBtn],
    })
    cancelBtn.onclick = () => dlg.close()
    saveBtn.onclick = async () => {
      const next = inp.value.trim()
      if (!next) return
      try {
        await this.bridge.library('rename', { worldId: world.id, title: next })
        dlg.close()
        this.actions.onToast(`已重命名为「${next}」。`)
        await this.actions.onRefresh()
      } catch (err) {
        this.actions.onToast(err instanceof Error ? err.message : '重命名失败。')
      }
    }
  }

  private openDeleteDialog(world: WorldInstance): void {
    const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, '取消')
    const confirmBtn = el('button', { type: 'button', className: 'btn btn-danger' }, '确认移除')
    const dlg = openModalDialog({
      title: `移除「${world.title}」`,
      subtitle: '将从本机移除该实例及其关联数据。',
      body: [],
      actions: [cancelBtn, confirmBtn],
    })
    cancelBtn.onclick = () => dlg.close()
    confirmBtn.onclick = async () => {
      try {
        if (this.runningWorldId === world.id) {
          this.actions.onStopRunning()
        }
        await this.bridge.library('delete', { worldId: world.id })
        dlg.close()
        this.actions.onToast(`已移除「${world.title}」。`)
        await this.actions.onRefresh()
      } catch (err) {
        this.actions.onToast(err instanceof Error ? err.message : '移除失败。')
      }
    }
  }

  private async openExportDialog(world: WorldInstance): Promise<void> {
    try {
      await this.bridge.stage('setDeveloperMode', world.id, { enabled: true })
      const pack = await this.bridge.library<Record<string, unknown>>('export', { worldId: world.id })
      const jsonText = JSON.stringify(pack, null, 2)
      const area = el('textarea', { className: 'field-textarea mono', rows: 9, readonly: true })
      area.value = jsonText
      const copyBtn = el('button', { type: 'button', className: 'btn btn-secondary' }, svgIcon('copy', 13), '复制 JSON')
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(jsonText)
          this.actions.onToast('已复制到剪贴板。')
        } catch {
          area.select()
          this.actions.onToast('已全选，可手动复制。')
        }
      }
      const dlBtn = el('button', { type: 'button', className: 'btn btn-primary' }, svgIcon('download', 13), '下载 .json')
      dlBtn.onclick = () => {
        const blob = new Blob([jsonText], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const a = el('a', { href: url, download: `${world.title}.hbs-pack.json` })
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      const closeBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, '关闭')
      const dlg = openModalDialog({
        title: `导出「${world.title}」`,
        body: [area],
        actions: [closeBtn, copyBtn, dlBtn],
      })
      closeBtn.onclick = () => dlg.close()
    } catch (err) {
      this.actions.onToast(err instanceof Error ? err.message : '导出失败。')
    }
  }

  private openWorldContextMenu(world: WorldInstance, opts: { anchor?: HTMLElement; x?: number; y?: number }): void {
    const isRunning = this.runningWorldId === world.id
    openAnchoredMenu({
      ...opts,
      ariaLabel: `${world.title} 操作菜单`,
      items: [
        isRunning
          ? { label: '返回画面', icon: 'play', onSelect: () => this.actions.onResumeRunning() }
          : { label: '启动', icon: 'play', onSelect: () => this.actions.onOpenWork(world.id) },
        ...(isRunning ? [{ label: '关闭运行', icon: 'stop' as const, onSelect: () => this.actions.onStopRunning() }] : []),
        { divider: true },
        { label: '重命名', icon: 'edit', onSelect: () => this.openRenameDialog(world) },
        { label: '导出备份', icon: 'download', onSelect: () => void this.openExportDialog(world) },
        { divider: true },
        { label: '移除', icon: 'trash', danger: true, onSelect: () => this.openDeleteDialog(world) },
      ],
    })
  }

  /* ═══════════════════════════════════════════════════════════════
   * STORE TAB (Minimal Clean Layout Skeleton Only)
   * ═══════════════════════════════════════════════════════════════ */
  private renderStore(): HTMLElement {
    const surface = el('div', { className: 'hub-full-surface', role: 'tabpanel', 'aria-labelledby': 'portal-tab-store' })

    const searchInput = el('input', {
      value: this.storeSearch,
      placeholder: '搜索…',
      'aria-label': '搜索商店',
      'data-keep-focus': 'store-search',
    })
    searchInput.oninput = () => {
      this.storeSearch = searchInput.value
      this.storeDetailId = null
      this.render()
    }

    const importBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, svgIcon('upload', 12), '导入包')
    importBtn.onclick = () => this.openImportDialog()

    const rightIsland = el(
      'div',
      { className: 'floating-island island-top-right' },
      this.renderRunningGroup(),
      el('div', { className: 'search-box', style: 'width:168px;height:24px;' }, svgIcon('search', 12), searchInput),
      importBtn,
    )

    const scroll = el('div', { className: 'hub-scroll' })
    const wrap = el('div', { className: 'hub-container' })
    const templates = this.info.templates

    if (this.storeDetailId) {
      const target = templates.find(t => t.id === this.storeDetailId)
      if (target) {
        wrap.append(this.renderStoreDetail(target))
      } else {
        this.storeDetailId = null
        wrap.append(...this.renderStoreHome(templates))
      }
    } else {
      wrap.append(...this.renderStoreHome(templates))
    }

    scroll.append(wrap)
    surface.append(rightIsland, scroll)
    return surface
  }

  private renderStoreHome(templates: TemplateSummary[]): HTMLElement[] {
    const q = this.storeSearch.trim().toLowerCase()
    const filtered = q
      ? templates.filter(t => `${t.title} ${t.description}`.toLowerCase().includes(q))
      : templates

    if (!filtered.length) {
      return [
        el('div', { className: 'empty-state clean-placeholder-frame' },
          el('div', { className: 'card-title' }, '暂无匹配条目'),
        ),
      ]
    }

    const nodes: HTMLElement[] = []
    const lead = filtered[0]
    const leadOwned = this.info.worlds.find(w => w.template === lead.id)

    const heroVisual = el('div', { className: 'store-hero-visual placeholder-cover' },
      el('div', { className: 'placeholder-cover-label' }, lead.title),
    )
    heroVisual.onclick = () => {
      this.storeDetailId = lead.id
      this.render()
    }

    const heroAction = leadOwned
      ? el('button', { type: 'button', className: 'btn btn-primary btn-sm' }, '打开仓库')
      : el('button', { type: 'button', className: 'btn btn-primary btn-sm' }, '获取入库')
    heroAction.onclick = () => {
      if (leadOwned) {
        this.selectedWorldId = leadOwned.id
        this.activeTab = 'library'
        this.render()
      } else {
        void this.acquireTemplate(lead)
      }
    }

    const heroDetailBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm' }, '查看详情')
    heroDetailBtn.onclick = () => {
      this.storeDetailId = lead.id
      this.render()
    }

    const heroPanel = el(
      'div',
      { className: 'store-hero-panel' },
      el('div', { className: 'store-hero-title-row' },
        el('h3', { className: 'store-hero-title' }, lead.title),
        leadOwned ? el('span', { className: 'pill pill-success' }, '已在仓库') : el('span', { className: 'pill' }, '占位模板'),
      ),
      el('div', { className: 'card-desc' }, lead.description),
      el('div', { className: 'hub-spacer' }),
      el('div', { className: 'card-actions' }, heroAction, heroDetailBtn),
    )

    nodes.push(el('section', { className: 'store-hero-frame' }, heroVisual, heroPanel))

    const grid = el('div', { className: 'store-poster-grid' })
    for (const t of filtered) {
      const owned = this.info.worlds.find(w => w.template === t.id)
      const cta = owned
        ? el('button', { type: 'button', className: 'btn btn-soft btn-xs' }, '打开仓库')
        : el('button', { type: 'button', className: 'btn btn-soft btn-xs' }, '获取入库')
      cta.onclick = e => {
        e.stopPropagation()
        if (owned) {
          this.selectedWorldId = owned.id
          this.activeTab = 'library'
          this.render()
        } else {
          void this.acquireTemplate(t)
        }
      }

      const card = el(
        'article',
        { className: 'poster-card' },
        el('div', { className: 'poster-card-banner placeholder-cover' },
          owned ? el('span', { className: 'pill pill-success', style: 'align-self:flex-end;' }, '已在仓库') : null,
        ),
        el('div', { className: 'poster-card-body' },
          el('span', { className: 'card-title' }, t.title),
          el('div', { className: 'card-desc' }, t.description),
          el('div', { className: 'card-actions' }, cta),
        ),
      )
      card.onclick = () => {
        this.storeDetailId = t.id
        this.render()
      }
      grid.append(card)
    }

    nodes.push(grid)
    return nodes
  }

  private renderStoreDetail(template: TemplateSummary): HTMLElement {
    const owned = this.info.worlds.find(w => w.template === template.id)
    const backBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, svgIcon('chevronLeft', 14), '返回商店')
    backBtn.onclick = () => {
      this.storeDetailId = null
      this.render()
    }

    const actionBtn = owned
      ? el('button', { type: 'button', className: 'btn btn-primary' }, '在仓库中打开')
      : el('button', { type: 'button', className: 'btn btn-primary' }, '获取并加入仓库')
    actionBtn.onclick = () => {
      if (owned) {
        this.selectedWorldId = owned.id
        this.activeTab = 'library'
        this.storeDetailId = null
        this.render()
      } else {
        void this.acquireTemplate(template)
      }
    }

    return el(
      'div',
      { style: 'display:flex;flex-direction:column;gap:16px;' },
      el('div', { style: 'display:flex;align-items:center;gap:8px;' }, backBtn),
      el('div', { className: 'detail-grid' },
        el('div', { style: 'display:flex;flex-direction:column;gap:14px;' },
          el('div', { className: 'detail-hero-box placeholder-cover' },
            el('div', { className: 'placeholder-cover-label' }, template.title),
          ),
          el('section', { className: 'section-card' },
            el('div', { className: 'section-card-head' }, '简介'),
            el('div', { className: 'section-card-body' },
              el('div', { className: 'muted', style: 'font-size:12.5px;line-height:1.65;' }, template.description),
            ),
          ),
        ),
        el('div', { className: 'detail-sticky-col' },
          el('section', { className: 'section-card' },
            el('div', { className: 'section-card-head' }, template.title),
            el('div', { className: 'section-card-body' },
              el('div', { className: 'meta-kv-grid' },
                el('span', { className: 'muted' }, '标识'),
                el('span', { className: 'mono' }, template.id),
                el('span', { className: 'muted' }, '状态'),
                el('span', null, owned ? '已在本地仓库' : '未入库'),
              ),
              actionBtn,
            ),
          ),
        ),
      ),
    )
  }

  /* ═══════════════════════════════════════════════════════════════
   * REPOSITORY TAB (Clean Launcher & Local Library Skeleton)
   * ═══════════════════════════════════════════════════════════════ */
  private renderRepository(): HTMLElement {
    const split = el('div', { className: 'repo-split', role: 'tabpanel', 'aria-labelledby': 'portal-tab-library' })

    const sidebar = el('aside', { className: this.repoCollapsed ? 'repo-sidebar collapsed' : 'repo-sidebar' })
    const collapseBtn = el('button', { type: 'button', className: 'btn btn-icon', style: 'width:26px;height:26px;', title: '收起侧栏', 'aria-label': '收起侧栏' }, svgIcon('sidebar', 14))
    collapseBtn.onclick = () => { this.repoCollapsed = true; this.render() }

    const searchInput = el('input', {
      value: this.repoSearch,
      placeholder: '搜索仓库…',
      'aria-label': '搜索仓库',
      'data-keep-focus': 'repo-search',
    })
    searchInput.oninput = () => { this.repoSearch = searchInput.value; this.render() }

    sidebar.append(
      el('div', { className: 'repo-sidebar-head' },
        el('div', { className: 'repo-nav-row' }, collapseBtn),
        el('div', { className: 'search-box' }, svgIcon('search', 12), searchInput),
      ),
    )

    const list = el('div', { className: 'repo-list' })
    const q = this.repoSearch.trim().toLowerCase()
    const visible = this.info.worlds.filter(w => !q || w.title.toLowerCase().includes(q))

    if (!visible.length) {
      list.append(el('div', { className: 'muted', style: 'padding:18px 10px;text-align:center;font-size:12px;' }, '暂无条目'))
    } else {
      for (const w of visible) {
        const isCurrent = this.selectedWorldId === w.id
        const isRunning = this.runningWorldId === w.id
        const moreBtn = el('button', { type: 'button', className: 'repo-item-more', 'aria-label': `${w.title} 操作` }, svgIcon('more', 13))
        moreBtn.onclick = e => {
          e.stopPropagation()
          this.openWorldContextMenu(w, { anchor: moreBtn })
        }

        const item = el(
          'button',
          { type: 'button', className: 'repo-item', 'aria-current': String(isCurrent) },
          el('div', { className: 'repo-item-emblem neutral-emblem' }, w.title.slice(0, 1)),
          el('div', { className: 'repo-item-info' },
            el('div', { className: 'repo-item-name' }, w.title),
            el('div', { className: 'repo-item-sub' }, isRunning ? '运行中' : formatTime(w.createdAt)),
          ),
          isRunning ? el('span', { className: 'live-dot' }) : null,
          moreBtn,
        )
        item.onclick = () => {
          this.selectedWorldId = w.id
          this.render()
        }
        item.oncontextmenu = e => {
          e.preventDefault()
          this.openWorldContextMenu(w, { x: e.clientX, y: e.clientY })
        }
        list.append(item)
      }
    }
    sidebar.append(list)

    const main = el('div', { className: 'repo-main' })

    if (this.repoCollapsed) {
      const expandBtn = el('button', { type: 'button', className: 'btn btn-icon', style: 'width:24px;height:24px;', title: '展开侧栏', 'aria-label': '展开侧栏' }, svgIcon('sidebar', 14))
      expandBtn.onclick = () => { this.repoCollapsed = false; this.render() }
      main.append(el('div', { className: 'floating-island repo-expand-island' }, expandBtn))
    }

    const importBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, svgIcon('upload', 12), '导入包')
    importBtn.onclick = () => this.openImportDialog()
    main.append(el('div', { className: 'floating-island island-top-right' }, this.renderRunningGroup(), importBtn))

    const selected = this.info.worlds.find(w => w.id === this.selectedWorldId) ?? this.info.worlds[0] ?? null
    if (!selected) {
      const toStoreBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm' }, '前往商店')
      toStoreBtn.onclick = () => { this.activeTab = 'store'; this.render() }
      const impEmptyBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm' }, '导入本地包')
      impEmptyBtn.onclick = () => this.openImportDialog()
      main.append(
        el('div', { className: 'repo-clean-wrap' },
          el('div', { className: 'empty-state clean-placeholder-frame' },
            svgIcon('library', 26),
            el('div', { className: 'card-title' }, '仓库暂无内容'),
            el('div', { style: 'display:flex;gap:8px;' }, toStoreBtn, impEmptyBtn),
          ),
        ),
      )
    } else {
      main.append(this.renderRepositoryDetail(selected))
    }

    split.append(sidebar, main)
    return split
  }

  private renderRepositoryDetail(selected: WorldInstance): HTMLElement {
    const isRunning = this.runningWorldId === selected.id

    const primaryActions: HTMLElement[] = []
    if (isRunning) {
      const resumeBtn = el('button', { type: 'button', className: 'btn btn-primary btn-lg', 'data-action': 'resume-play' }, svgIcon('play', 14, true), '返回画面')
      resumeBtn.onclick = () => this.actions.onResumeRunning()
      const stopBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-lg', 'data-action': 'stop-play' }, svgIcon('stop', 13, true), '关闭')
      stopBtn.onclick = () => this.actions.onStopRunning()
      primaryActions.push(resumeBtn, stopBtn)
    } else {
      const startBtn = el('button', { type: 'button', className: 'btn btn-primary btn-lg', 'data-action': 'start-play' }, svgIcon('play', 14, true), '启动')
      startBtn.onclick = () => this.actions.onOpenWork(selected.id)
      primaryActions.push(startBtn)
    }

    const renameBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, '重命名')
    renameBtn.onclick = () => this.openRenameDialog(selected)

    const exportBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, svgIcon('download', 13), '导出备份')
    exportBtn.onclick = () => void this.openExportDialog(selected)

    const delBtn = el('button', { type: 'button', className: 'btn btn-danger btn-sm' }, svgIcon('trash', 13), '移除')
    delBtn.onclick = () => this.openDeleteDialog(selected)

    return el(
      'div',
      { className: 'repo-clean-wrap' },
      el('div', { className: 'repo-clean-header placeholder-cover' },
        el('div', { className: 'repo-clean-header-content' },
          el('h1', { className: 'repo-clean-title' }, selected.title),
          el('div', { style: 'display:flex;align-items:center;gap:8px;' },
            el('span', { className: isRunning ? 'pill pill-success' : 'pill' }, isRunning ? '运行中' : '未运行'),
            el('span', { className: 'muted', style: 'font-size:12px;' }, `创建于 ${formatTime(selected.createdAt)}`),
          ),
        ),
      ),
      el('div', { className: 'repo-action-bar' },
        ...primaryActions,
        el('div', { className: 'hub-spacer' }),
        renameBtn,
        exportBtn,
        delBtn,
      ),
    )
  }

  /* ═══════════════════════════════════════════════════════════════
   * CREATION TAB (Host Workspace Slot Channel: airp-studio.authoring)
   * ═══════════════════════════════════════════════════════════════ */
  private renderCreationHub(): HTMLElement {
    const surface = el('div', { className: 'hub-full-surface', role: 'tabpanel', 'aria-labelledby': 'portal-tab-studio' })

    const attachBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs', 'data-action': 'attach-existing-workspace' }, svgIcon('folder', 12), '关联已有工作区')
    attachBtn.onclick = () => void this.openAttachExistingWorkspace()
    const newBtn = el('button', { type: 'button', className: 'btn btn-primary btn-xs', 'data-action': 'create-studio-project' }, svgIcon('plus', 12), '新建项目')
    newBtn.onclick = () => void this.openCreateProject()

    const rightIsland = el('div', { className: 'floating-island island-top-right' }, this.renderRunningGroup(), attachBtn, newBtn)

    const scroll = el('div', { className: 'hub-scroll' })
    const wrap = el('div', { className: 'hub-container' })

    wrap.append(el('h2', { style: 'margin:0;font-size:16px;font-weight:600;' }, '创作项目'))

    if (!this.projects.length) {
      const startBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm', 'data-action': 'create-studio-project' }, svgIcon('plus', 13), '新建项目')
      startBtn.onclick = () => void this.openCreateProject()
      const openBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm', 'data-action': 'attach-existing-workspace' }, svgIcon('folder', 13), '关联已有工作区')
      openBtn.onclick = () => void this.openAttachExistingWorkspace()
      wrap.append(
        el('div', { className: 'empty-state clean-placeholder-frame' },
          svgIcon('folder', 26),
          el('div', { className: 'card-title' }, '暂无创作项目'),
          el('div', { style: 'display:flex;gap:8px;' }, startBtn, openBtn),
        ),
      )
    } else {
      const list = el('div', { style: 'display:flex;flex-direction:column;gap:10px;' })
      for (const project of this.projects) {
        const openBtn = el('button', { type: 'button', className: 'btn btn-soft btn-sm', 'data-action': 'enter-project' }, svgIcon('edit', 13), '进入创作')
        openBtn.onclick = () => void this.enterProject(project)

        const settingsBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm', 'data-action': 'edit-project-workspace' }, svgIcon('settings', 13), '工作区设置')
        settingsBtn.onclick = async () => {
          try {
            await this.bridge.workspaceSlots({ type: 'edit', id: project.id })
          } catch (err) {
            this.actions.onToast(err instanceof Error ? err.message : '打开工作区设置失败。')
          }
        }

        const dirBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm', 'data-action': 'reveal-project-dir' }, svgIcon('folder', 13), '打开目录')
        dirBtn.onclick = async () => {
          try {
            await this.bridge.workspaceSlots({ type: 'reveal-in-system', id: project.id })
          } catch (err) {
            this.actions.onToast(err instanceof Error ? err.message : '打开目录失败。')
          }
        }

        const detachBtn = el('button', { type: 'button', className: 'btn btn-danger btn-sm', 'data-action': 'detach-project-slot' }, svgIcon('trash', 13), '移出列表')
        detachBtn.onclick = () => this.openDetachProjectDialog(project)

        list.append(
          el('article', { className: 'project-card', 'data-project-id': project.id },
            el('div', { className: 'repo-item-emblem neutral-emblem', style: 'width:36px;height:36px;border-radius:9px;font-size:14px;' }, project.name.slice(0, 1)),
            el('div', { style: 'flex:1;min-width:0;' },
              el('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' },
                el('span', { className: 'card-title' }, project.name),
                project.rootCount > 1 ? el('span', { className: 'pill' }, `${project.rootCount} 个目录`) : null,
                project.available === false ? el('span', { className: 'pill pill-warning' }, '目录不可用') : null,
              ),
              el('div', { className: 'project-path-line mono muted', title: project.pathSummary }, project.pathSummary || '未配置目录'),
            ),
            el('div', { style: 'display:flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap;' }, openBtn, settingsBtn, dirBtn, detachBtn),
          ),
        )
      }
      wrap.append(list)
    }

    scroll.append(wrap)
    surface.append(rightIsland, scroll)
    return surface
  }

  render(): void {
    const activeEl = document.activeElement as HTMLInputElement | null
    const focusKey = activeEl?.getAttribute?.('data-keep-focus')
    const selStart = focusKey ? activeEl?.selectionStart ?? null : null
    const selEnd = focusKey ? activeEl?.selectionEnd ?? null : null

    this.syncPortalSelection()
    const body = this.activeTab === 'store'
      ? this.renderStore()
      : this.activeTab === 'library'
        ? this.renderRepository()
        : this.renderCreationHub()
    this.bodyHost.replaceChildren(body)

    if (focusKey) {
      const restored = this.bodyHost.querySelector<HTMLInputElement>(`[data-keep-focus="${focusKey}"]`)
      if (restored) {
        restored.focus()
        if (selStart !== null && selEnd !== null && typeof restored.setSelectionRange === 'function') {
          restored.setSelectionRange(selStart, selEnd)
        }
      }
    }
  }
}
