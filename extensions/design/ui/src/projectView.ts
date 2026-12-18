// SPDX-License-Identifier: MPL-2.0
import type { DesignBridge } from './bridge'
import { el, svgIcon } from './dom'
import type {
  ArtboardElement,
  DesignArtboard,
  DesignCatalog,
  DesignWorkspaceSlotsSnapshot,
  IntentVerb,
  ProjectDetail,
} from './types'

export interface DesignProjectActions {
  onBackHome: () => void
  onSwitchProject: (projectId: string) => void
  onToast: (message: string) => void
}

const VERB_LABELS: Record<IntentVerb, string> = {
  move: '移动',
  change: '改成',
  add: '新增',
  delete: '删除',
  note: '备注',
}

export class DesignProjectView {
  readonly root: HTMLElement
  private catalog: DesignCatalog = { projects: [], subjects: [], templates: [], quickActions: [] }
  private workspaceSlots: DesignWorkspaceSlotsSnapshot | null = null
  private detail: ProjectDetail | null = null
  private inspectorOpen = false
  private projMenuOpen = false
  private viewMode: 'boards' | 'page' = 'boards'
  private tool: 'select' | 'annotate' | 'edit' = 'select'
  private zoom = 100
  private scenePinned = false
  private activeBoardId: string | null = null
  private selectedElementId: string | null = null
  private noteDraftText = ''
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private isIdle = false

  constructor(
    private readonly bridge: DesignBridge,
    private readonly actions: DesignProjectActions,
  ) {
    this.root = el('div', { className: 'dg-pane', 'data-view': 'project', hidden: true })
  }

  getProjectId(): string | null {
    return this.detail?.project.id ?? null
  }

  updateCatalog(catalog: DesignCatalog): void {
    this.catalog = catalog
  }

  updateWorkspaceSlots(snapshot: DesignWorkspaceSlotsSnapshot): void {
    this.workspaceSlots = snapshot
    if (this.detail) this.render()
  }

  async openProject(projectId: string, catalog: DesignCatalog): Promise<void> {
    this.catalog = catalog
    const detail = await this.bridge.workspace<ProjectDetail>('openProject', { projectId })
    const changed = this.detail?.project.id !== projectId
    this.detail = detail
    if (changed) {
      this.viewMode = 'boards'
      this.activeBoardId = detail.artboards[0]?.id ?? null
      this.selectedElementId = null
      this.noteDraftText = ''
    } else if (!detail.artboards.some(b => b.id === this.activeBoardId)) {
      this.activeBoardId = detail.artboards[0]?.id ?? null
    }
    this.render()
  }

  async reload(): Promise<void> {
    const id = this.detail?.project.id
    if (!id) return
    await this.openProject(id, this.catalog)
  }

  private bumpIdle(host: HTMLElement): void {
    clearTimeout(this.idleTimer)
    if (this.isIdle) {
      this.isIdle = false
      host.classList.remove('is-idle')
    }
    this.idleTimer = setTimeout(() => {
      this.isIdle = true
      host.classList.add('is-idle')
    }, 2400)
  }

  private async appendIntent(board: DesignArtboard, elem: ArtboardElement, verb: IntentVerb): Promise<void> {
    if (!this.detail) return
    const next = await this.bridge.workspace<ProjectDetail>('addIntentNote', {
      projectId: this.detail.project.id,
      boardId: board.id,
      elementId: elem.id,
      elementLabel: elem.label,
      verb,
      note: `${VERB_LABELS[verb]}「${elem.label}」`,
      sourceHint: elem.sourceHint,
    })
    this.detail = next
    this.actions.onToast(`已将「${elem.label} · ${VERB_LABELS[verb]}」加入会话胶囊。`)
    this.render()
  }

  private async sendIntentCapsules(): Promise<void> {
    if (!this.detail) return
    const text = this.noteDraftText.trim()
    const notes = this.detail.intentNotes
    if (!text && !notes.length) return
    const prefix = notes.map(n => `[#${n.seq} ${n.elementLabel} · ${VERB_LABELS[n.verb]} · ${n.sourceHint}]`).join('\n')
    const combined = [prefix, text].filter(Boolean).join('\n')

    if (this.bridge.hasConversationDrafts()) {
      try {
        await this.bridge.insertDraftText(combined, 'side')
        this.noteDraftText = ''
        if (notes.length) {
          this.detail = await this.bridge.workspace<ProjectDetail>('clearIntentNotes', { projectId: this.detail.project.id })
        }
        this.actions.onToast('已将设计批注送入右侧协作会话。')
        this.render()
        return
      } catch (err) {
        this.actions.onToast(err instanceof Error ? err.message : '送入右侧协作会话失败。')
      }
    }

    try {
      await this.bridge.request('agent-runtime:run-turn', {
        request: {
          sessionKey: `design:${this.detail.project.id}`,
          title: `设计会话 · ${this.detail.project.name}`,
          roleInstructions: '你是界面与视觉设计协作者，根据编号画板批注与设计令牌完成修改。',
          promptModules: ['design-authoring'],
          inputText: combined,
          mcpServers: ['design'],
        },
      })
      this.noteDraftText = ''
      if (notes.length) {
        this.detail = await this.bridge.workspace<ProjectDetail>('clearIntentNotes', { projectId: this.detail.project.id })
      }
      this.actions.onToast('已将设计批注提交给隔离设计智能体。')
    } catch {
      this.actions.onToast('已暂存设计批注；可关联工作区并在右侧协作侧栏继续推进。')
    }
    this.render()
  }

  private renderIntentTray(): HTMLElement | null {
    const detail = this.detail
    if (!detail || detail.intentNotes.length === 0) return null

    const capsules = el('div', { className: 'intent-capsules' })
    for (const note of detail.intentNotes) {
      const rm = el('button', { type: 'button', 'aria-label': `移除批注 #${note.seq}` }, svgIcon('close', 11))
      rm.onclick = async () => {
        this.detail = await this.bridge.workspace<ProjectDetail>('clearIntentNotes', { projectId: detail.project.id, noteId: note.id })
        this.render()
      }
      capsules.append(el('span', { className: 'intent-pill' }, `#${note.seq} ${note.elementLabel} · ${VERB_LABELS[note.verb]}`, rm))
    }

    const noteInput = el('input', {
      type: 'text',
      className: 'field-input dg-intent-note-input',
      value: this.noteDraftText,
      placeholder: '补充修改要求（可选）…',
      'aria-label': '补充设计修改说明',
    })
    noteInput.oninput = () => { this.noteDraftText = noteInput.value }
    noteInput.onkeydown = e => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void this.sendIntentCapsules()
      }
    }

    const sendBtn = el('button', {
      type: 'button',
      className: 'btn btn-primary btn-sm',
      'data-action': 'send-intent-to-session',
    }, svgIcon('arrowUp', 13), '送入协作会话')
    sendBtn.onclick = () => void this.sendIntentCapsules()

    return el('div', { className: 'dg-intent-tray', 'data-role': 'design-intent-tray' },
      capsules,
      el('div', { className: 'dg-intent-tray-actions' }, noteInput, sendBtn),
    )
  }

  private renderBoardElement(board: DesignArtboard, elem: ArtboardElement): HTMLElement {
    const isSel = this.activeBoardId === board.id && this.selectedElementId === elem.id
    const node = el('button', {
      type: 'button',
      className: 'dg-el-node',
      'data-selected': String(isSel),
      style: `background:${elem.tokenBg};color:${elem.tokenText};border-radius:${elem.radius}px;padding:${elem.padding}px;`,
    },
    el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:3px;' },
      el('span', { style: 'font-size:11px;opacity:0.75;' }, elem.label),
      el('span', { className: 'mono', style: 'font-size:10px;opacity:0.6;' }, elem.sourceHint),
    ),
    el('div', { style: 'font-size:12.5px;font-weight:500;' }, elem.text))

    node.onclick = e => {
      e.stopPropagation()
      this.activeBoardId = board.id
      this.selectedElementId = elem.id
      if (this.tool === 'annotate') {
        void this.appendIntent(board, elem, 'note')
      } else {
        this.render()
      }
    }
    return node
  }

  private renderCanvas(): HTMLElement {
    const detail = this.detail!
    const host = el('main', { className: `dg-canvas-host${this.isIdle ? ' is-idle' : ''}` })
    host.onmousemove = () => this.bumpIdle(host)

    const activeBoard = detail.artboards.find(b => b.id === this.activeBoardId) ?? detail.artboards[0]
    const selectedElem = activeBoard?.elements.find(e => e.id === this.selectedElementId) ?? null

    // Island 1: Navigation Island (never fades)
    const backBtn = el('button', { type: 'button', className: 'back-morph', 'aria-label': '返回设计首页', title: '返回设计首页' },
      el('span', { className: 'ic-brand', style: 'display:flex;' }, svgIcon('pen', 14)),
      el('span', { className: 'ic-arrow', style: 'display:flex;' }, svgIcon('back', 14)),
    )
    backBtn.onclick = () => this.actions.onBackHome()

    const projBtn = el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-sm',
      style: 'max-width:156px;padding:0 6px;',
      'aria-haspopup': 'menu',
      'aria-expanded': String(this.projMenuOpen),
    },
    el('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;' }, detail.project.name),
    svgIcon('chevronDown', 12))
    projBtn.onclick = () => { this.projMenuOpen = !this.projMenuOpen; this.render() }

    const navIsland = el('div', { className: 'dg-island dg-island-nav' },
      backBtn,
      projBtn,
      el('span', { className: detail.project.kind === 'adopted' ? 'pill pill-accent' : 'pill' }, detail.project.kind === 'adopted' ? '接入' : '草稿'),
    )

    if (this.projMenuOpen) {
      const menu = el('div', { className: 'popover-menu', role: 'menu', style: 'left:8px;top:40px;' })
      for (const p of this.catalog.projects) {
        const item = el('button', { type: 'button', className: 'popover-item', role: 'menuitem' },
          el('span', null, p.name),
          p.id === detail.project.id ? svgIcon('check', 13) : null,
        )
        item.onclick = () => { this.projMenuOpen = false; this.actions.onSwitchProject(p.id) }
        menu.append(item)
      }
      navIsland.append(menu)
    }

    const modeSeg = el('div', { className: 'seg-group' })
    const boardsBtn = el('button', { type: 'button', className: 'seg-btn', 'aria-pressed': String(this.viewMode === 'boards') }, '画板')
    boardsBtn.onclick = () => { this.viewMode = 'boards'; this.render() }
    const pageBtn = el('button', { type: 'button', className: 'seg-btn', 'aria-pressed': String(this.viewMode === 'page') }, '页面')
    pageBtn.onclick = () => { this.viewMode = 'page'; this.render() }
    modeSeg.append(boardsBtn, pageBtn)
    navIsland.append(modeSeg)

    // Island 2: Scene Island (page mode)
    let sceneIsland: HTMLElement | null = null
    if (this.viewMode === 'page' && activeBoard) {
      const vpSelect = el('select', { className: 'field-select', style: 'height:24px;padding:0 6px;font-size:11.5px;width:auto;' })
      for (const vp of ['适应画布', '1280×800', '1024×640', '390×844']) {
        const opt = el('option', { value: vp }, vp)
        if (vp === activeBoard.viewport) opt.selected = true
        vpSelect.append(opt)
      }
      vpSelect.onchange = async () => {
        this.detail = await this.bridge.workspace<ProjectDetail>('upsertArtboard', {
          projectId: detail.project.id,
          boardId: activeBoard.id,
          title: activeBoard.title,
          viewport: vpSelect.value,
          stateName: activeBoard.stateName,
          elements: activeBoard.elements,
          directEdits: activeBoard.directEdits,
        })
        this.render()
      }
      const stateSeg = el('div', { className: 'seg-group' })
      for (const st of ['默认', '空状态', '交互态']) {
        const b = el('button', { type: 'button', className: 'seg-btn', style: 'height:22px;padding:0 7px;font-size:11px;', 'aria-pressed': String(activeBoard.stateName === st) }, st)
        b.onclick = async () => {
          this.detail = await this.bridge.workspace<ProjectDetail>('upsertArtboard', {
            projectId: detail.project.id,
            boardId: activeBoard.id,
            title: activeBoard.title,
            viewport: activeBoard.viewport,
            stateName: st,
            elements: activeBoard.elements,
            directEdits: activeBoard.directEdits,
          })
          this.render()
        }
        stateSeg.append(b)
      }
      const pinBtn = el('button', {
        type: 'button',
        className: 'btn btn-icon',
        'aria-label': this.scenePinned ? '取消钉住场景岛' : '钉住场景岛',
        'aria-pressed': String(this.scenePinned),
        style: this.scenePinned ? 'color:var(--accent);background:var(--accent-soft);' : undefined,
      }, svgIcon('pin', 13))
      pinBtn.onclick = () => { this.scenePinned = !this.scenePinned; this.render() }

      sceneIsland = el('div', { className: 'dg-island dg-island-scene', 'data-pinned': String(this.scenePinned) }, vpSelect, stateSeg, pinBtn)
    }

    // Island 3: View Island
    const zoomBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm mono' }, `${this.zoom}%`)
    zoomBtn.onclick = () => { this.zoom = this.zoom === 100 ? 85 : this.zoom === 85 ? 115 : 100; this.render() }
    const addBoardBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, svgIcon('plus', 13), '画板')
    addBoardBtn.onclick = async () => {
      this.detail = await this.bridge.workspace<ProjectDetail>('upsertArtboard', {
        projectId: detail.project.id,
        title: `新画板 ${detail.artboards.length + 1}`,
        viewport: '1280×800',
        stateName: '默认',
      })
      this.render()
    }
    const inspBtn = el('button', {
      type: 'button',
      className: 'btn btn-icon',
      'aria-label': this.inspectorOpen ? '关闭检查器' : '打开检查器',
      title: this.inspectorOpen ? '关闭检查器' : '打开检查器',
      style: this.inspectorOpen ? 'color:var(--accent);background:var(--accent-soft);' : undefined,
    }, svgIcon('sliders', 14))
    inspBtn.onclick = () => { this.inspectorOpen = !this.inspectorOpen; this.render() }

    const activeSlotId = this.workspaceSlots?.activeProjectId ?? null
    const dockOpen = Boolean(activeSlotId && this.workspaceSlots?.panelOpen)
    const wsBtn = this.bridge.hasWorkspaceSlots()
      ? el('button', {
          type: 'button',
          className: 'btn btn-icon',
          'data-action': 'design-workspace-slot',
          'aria-label': activeSlotId ? '工作区设置' : '关联协作工作区',
          title: activeSlotId ? '工作区设置' : '关联协作工作区',
        }, svgIcon('folder', 14))
      : null
    if (wsBtn) {
      wsBtn.onclick = async () => {
        try {
          if (activeSlotId) await this.bridge.workspaceSlots({ type: 'edit', id: activeSlotId })
          else await this.bridge.workspaceSlots({ type: 'open-attach-picker' })
        } catch (err) {
          this.actions.onToast(err instanceof Error ? err.message : '打开工作区设置失败。')
        }
      }
    }

    const panelBtn = this.bridge.hasWorkspaceSlots()
      ? el('button', {
          type: 'button',
          className: 'btn btn-icon',
          'data-action': 'toggle-design-panel',
          'aria-pressed': String(dockOpen),
          'aria-label': dockOpen ? '收起协作侧栏' : '展开协作侧栏',
          title: dockOpen ? '收起协作侧栏' : '展开协作侧栏',
          style: dockOpen ? 'color:var(--accent);background:var(--accent-soft);' : undefined,
        }, svgIcon('sidebarRight', 14))
      : null
    if (panelBtn) {
      panelBtn.onclick = async () => {
        try {
          if (activeSlotId) {
            const next = await this.bridge.workspaceSlots<DesignWorkspaceSlotsSnapshot>({ type: 'toggle-panel' })
            if (next && Array.isArray(next.items)) this.updateWorkspaceSlots(next)
          } else {
            await this.bridge.workspaceSlots({ type: 'open-attach-picker' })
          }
        } catch (err) {
          this.actions.onToast(err instanceof Error ? err.message : '切换协作侧栏失败。')
        }
      }
    }

    const viewIsland = el('div', { className: 'dg-island dg-island-view' }, zoomBtn, addBoardBtn, inspBtn, wsBtn, panelBtn)

    // Island 4: Tool Island
    const toolIsland = el('div', { className: 'dg-island dg-island-tool', 'data-tool': this.tool })
    for (const [id, label] of [['select', '选择'], ['annotate', '批注'], ['edit', '编辑']] as const) {
      const b = el('button', { type: 'button', className: 'seg-btn', 'aria-pressed': String(this.tool === id) }, label)
      b.onclick = () => { this.tool = id; this.render() }
      toolIsland.append(b)
    }

    const scroll = el('div', { className: `dg-canvas-scroll${this.viewMode === 'boards' ? ' mode-boards' : ''}` })

    // Q3g Floating Selection Intent Bar
    if (activeBoard && selectedElem) {
      const intentBar = el('div', { className: 'dg-intent-bar' }, el('span', { className: 'pill pill-accent' }, selectedElem.label))
      for (const verb of ['move', 'change', 'add', 'delete', 'note'] as const) {
        const b = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, VERB_LABELS[verb])
        b.onclick = () => void this.appendIntent(activeBoard, selectedElem, verb)
        intentBar.append(b)
      }
      const openProp = el('button', { type: 'button', className: 'btn btn-secondary btn-sm' }, '属性')
      openProp.onclick = () => { this.inspectorOpen = true; this.render() }
      intentBar.append(openProp)
      scroll.append(intentBar)
    }

    if (this.viewMode === 'boards') {
      const grid = el('div', { className: 'dg-boards-grid', style: `transform:scale(${this.zoom / 100});` })
      for (const board of detail.artboards) {
        const card = el('article', {
          className: 'dg-board-card',
          'data-selected': String(board.id === this.activeBoardId),
        },
        el('div', { className: 'dg-board-head' },
          el('span', null, board.title),
          el('span', { className: 'muted mono' }, `${board.viewport} · ${board.stateName}`),
        ),
        el('div', { className: 'dg-board-body' }, ...board.elements.map(e => this.renderBoardElement(board, e))))
        card.onclick = () => { this.activeBoardId = board.id; this.selectedElementId = null; this.render() }
        card.ondblclick = () => { this.activeBoardId = board.id; this.viewMode = 'page'; this.render() }
        grid.append(card)
      }
      scroll.append(grid)
    } else if (activeBoard) {
      const maxWidth = activeBoard.viewport === '390×844' ? '390px' : activeBoard.viewport === '1024×640' ? '760px' : '920px'
      const single = el('article', {
        className: 'dg-board-card',
        style: `max-width:${maxWidth};margin:14px auto;transform:scale(${this.zoom / 100});transform-origin:top center;`,
      },
      el('div', { className: 'dg-board-head' },
        el('span', null, `${activeBoard.title}（${activeBoard.stateName}）`),
        el('span', { className: 'mono muted' }, activeBoard.viewport),
      ),
      el('div', { className: 'dg-board-body' },
        activeBoard.stateName === '空状态'
          ? el('div', { className: 'muted', style: 'padding:44px 16px;text-align:center;' }, '空状态预览：首屏仅保留核心引导与唯一主动作。')
          : el('div', { style: 'display:flex;flex-direction:column;gap:10px;' }, ...activeBoard.elements.map(e => this.renderBoardElement(activeBoard, e))),
      ))
      scroll.append(single)
    }

    const intentTray = this.renderIntentTray()
    host.append(navIsland)
    if (sceneIsland) host.append(sceneIsland)
    host.append(viewIsland, scroll, toolIsland)
    if (intentTray) host.append(intentTray)
    return host
  }

  private renderInspector(): HTMLElement {
    const pane = el('aside', { className: `dg-inspector${this.inspectorOpen ? '' : ' collapsed'}` })
    const detail = this.detail
    if (!detail) return pane
    const board = detail.artboards.find(b => b.id === this.activeBoardId) ?? detail.artboards[0]
    const elem = board?.elements.find(e => e.id === this.selectedElementId) ?? board?.elements[0]

    const closeBtn = el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': '关闭检查器' }, svgIcon('close', 13))
    closeBtn.onclick = () => { this.inspectorOpen = false; this.render() }

    const body = el('div', { className: 'dg-inspector-body' })
    if (board && elem) {
      const textInput = el('input', { className: 'field-input', value: elem.text })
      const bgSelect = el('select', { className: 'field-select mono' })
      for (const tok of ['var(--surface-1)', 'var(--surface-2)', 'var(--accent)', 'var(--accent-soft)']) {
        const opt = el('option', { value: tok }, tok)
        if (tok === elem.tokenBg) opt.selected = true
        bgSelect.append(opt)
      }
      const radiusInput = el('input', { className: 'field-input', type: 'number', min: 0, max: 32, value: String(elem.radius) })
      const padInput = el('input', { className: 'field-input', type: 'number', min: 0, max: 40, value: String(elem.padding) })

      const applyBtn = el('button', { type: 'button', className: 'btn btn-primary' }, '应用直改')
      applyBtn.onclick = async () => {
        const nextElements = board.elements.map(item =>
          item.id === elem.id
            ? {
                ...item,
                text: textInput.value,
                tokenBg: bgSelect.value,
                tokenText: bgSelect.value === 'var(--accent)' ? 'var(--accent-contrast)' : 'var(--text-primary)',
                radius: Math.max(0, Number(radiusInput.value) || 0),
                padding: Math.max(0, Number(padInput.value) || 0),
              }
            : item,
        )
        this.detail = await this.bridge.workspace<ProjectDetail>('upsertArtboard', {
          projectId: detail.project.id,
          boardId: board.id,
          title: board.title,
          viewport: board.viewport,
          stateName: board.stateName,
          elements: nextElements,
          directEdits: board.directEdits + 1,
        })
        this.actions.onToast(`已更新「${elem.label}」（累计 ${board.directEdits + 1} 处直改）。`)
        this.render()
      }

      body.append(
        el('div', { className: 'mono muted' }, elem.sourceHint),
        el('label', { className: 'field-label' }, '文案内容', textInput),
        el('label', { className: 'field-label' }, '背景语义令牌', bgSelect),
        el('label', { className: 'field-label' }, '圆角 (px)', radiusInput),
        el('label', { className: 'field-label' }, '内边距 (px)', padInput),
        applyBtn,
      )
    } else {
      body.append(el('span', { className: 'muted' }, '在画板中点选一个元素以检查或调整令牌。'))
    }

    pane.append(el('div', { className: 'dg-inspector-head' }, el('span', null, '检查器'), closeBtn), body)
    return pane
  }

  render(): void {
    if (!this.detail) {
      this.root.replaceChildren()
      return
    }
    this.root.replaceChildren(
      el('div', { className: 'dg-proj-layout' },
        this.renderCanvas(),
        this.renderInspector(),
      ),
    )
  }
}
