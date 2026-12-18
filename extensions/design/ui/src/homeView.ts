// SPDX-License-Identifier: MPL-2.0
import type { DesignBridge } from './bridge'
import { el, openModalDialog, svgIcon } from './dom'
import type {
  ArtifactKind,
  DesignCatalog,
  DesignProject,
  DesignSubject,
  DesignWorkspaceSlotItem,
  DesignWorkspaceSlotsSnapshot,
  SubjectKind,
} from './types'

export interface DesignHomeActions {
  onOpenProject: (projectId: string) => void
  onOpenWorkspaceProject?: (slotItem: DesignWorkspaceSlotItem) => void
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}

const ARTIFACT_KINDS: Array<{ id: ArtifactKind; label: string; placeholder: string; backend: string }> = [
  { id: 'ui', label: '界面', placeholder: '描述你想设计的界面布局、交互流程或插件工作面…', backend: '模型 · 实时代码原型' },
  { id: 'img', label: '平面', placeholder: '描述要生成的图标、空状态插画或品牌视觉资产…', backend: '生成后端 · 图像通道' },
  { id: 'vid', label: '视频', placeholder: '描述界面过渡动效、组件展开节奏或演示分镜…', backend: '生成后端 · 动效通道' },
  { id: 'pres', label: '演示与文档', placeholder: '描述设计规范页、令牌对照表或评审演示结构…', backend: '模型 · 规范文档' },
]

const LIVE_HBS_TOKENS = [
  { name: '--app-bg', label: '窗口底' },
  { name: '--surface-1', label: '主内容面' },
  { name: '--surface-2', label: '嵌入面' },
  { name: '--text-primary', label: '主文本' },
  { name: '--border-subtle', label: '浅边框' },
  { name: '--accent', label: '主题强调' },
]

export class DesignHomeView {
  readonly root: HTMLElement
  private catalog: DesignCatalog = { projects: [], subjects: [], templates: [], quickActions: [] }
  private workspaceSlots: DesignWorkspaceSlotsSnapshot | null = null
  private promptText = ''
  private artifactKind: ArtifactKind = 'ui'
  private selectedTemplateId = 'ui-desktop'
  private selectedSubjectIds: string[] = ['hbs-ds']
  private tplExpanded = true
  private listTab: 'proj' | 'subj' | 'tpl' = 'proj'
  private search = ''
  private favOnly = false

  constructor(
    private readonly bridge: DesignBridge,
    private readonly actions: DesignHomeActions,
  ) {
    this.root = el('div', { className: 'dg-pane', 'data-view': 'home' })
  }

  setListTab(tab: 'proj' | 'subj' | 'tpl'): void {
    this.listTab = tab
    this.render()
  }

  update(catalog: DesignCatalog): void {
    this.catalog = catalog
    if (!this.selectedSubjectIds.length && catalog.subjects[0]) {
      this.selectedSubjectIds = [catalog.subjects[0].id]
    }
    this.render()
  }

  updateWorkspaceSlots(snapshot: DesignWorkspaceSlotsSnapshot): void {
    this.workspaceSlots = snapshot
    this.render()
  }

  private openSubjectPicker(mode: 'pick' | 'view', initialFocusId?: string): void {
    let multi = this.selectedSubjectIds.length > 1
    let draft = [...this.selectedSubjectIds]
    let kindFilter: 'all' | SubjectKind = 'all'
    let focusId = initialFocusId ?? draft[0] ?? this.catalog.subjects[0]?.id ?? ''

    const container = el('div', { style: 'display:flex;flex-direction:column;gap:12px;' })
    const renderBody = () => {
      const seg = el('div', { className: 'seg-group' })
      for (const [k, label] of [['all', '全部'], ['ds', '设计系统'], ['char', '角色'], ['brand', '品牌']] as const) {
        const b = el('button', { type: 'button', className: 'seg-btn', 'aria-pressed': String(kindFilter === k) }, label)
        b.onclick = () => { kindFilter = k; renderBody() }
        seg.append(b)
      }

      const multiBtn = el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        'aria-pressed': String(multi),
      }, multi ? '多选模式：开' : '单选模式')
      multiBtn.onclick = () => {
        multi = !multi
        if (!multi && draft.length > 1) draft = draft.includes(focusId) ? [focusId] : draft.slice(0, 1)
        renderBody()
      }

      const list = this.catalog.subjects.filter(s => kindFilter === 'all' || s.kind === kindFilter)
      const focused: DesignSubject | undefined = list.find(s => s.id === focusId) ?? list[0]
      if (focused) focusId = focused.id

      const leftCol = el('div', { style: 'display:flex;flex-direction:column;gap:4px;border-right:1px solid var(--border-subtle);padding-right:10px;' })
      for (const s of list) {
        const checked = draft.includes(s.id)
        const row = el('button', {
          type: 'button',
          className: 'popover-item',
          style: s.id === focusId ? 'background:var(--selected);' : undefined,
        },
        el('div', { style: 'display:flex;align-items:center;gap:8px;min-width:0;' },
          el('span', { className: 'swatch-dot', style: `background:${s.c1};` }),
          el('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, s.name),
        ),
        mode === 'pick' && checked ? svgIcon('check', 13) : null)
        row.onclick = () => {
          focusId = s.id
          if (mode === 'pick') {
            if (!multi) draft = [s.id]
            else draft = checked ? draft.filter(id => id !== s.id) : [...draft, s.id]
          }
          renderBody()
        }
        leftCol.append(row)
      }

      const rightCol = el('div', { style: 'display:flex;flex-direction:column;gap:10px;' })
      if (focused) {
        const swatches = focused.id === 'hbs-ds'
          ? LIVE_HBS_TOKENS.map(t => el('div', { className: 'swatch-card' },
              el('span', { className: 'swatch-dot', style: `background:var(${t.name});` }),
              el('div', null, el('div', null, t.label), el('div', { className: 'mono muted' }, t.name)),
            ))
          : [
              el('div', { className: 'swatch-card' }, el('span', { className: 'swatch-dot', style: `background:${focused.c1};` }), el('span', null, `主色 ${focused.c1}`)),
              el('div', { className: 'swatch-card' }, el('span', { className: 'swatch-dot', style: `background:${focused.c2};` }), el('span', null, `底色 ${focused.c2}`)),
            ]

        rightCol.append(
          el('div', { style: 'font-size:14px;font-weight:600;' }, focused.name),
          el('div', { className: 'muted', style: 'font-size:12px;' }, `${focused.source} · ${focused.summary}`),
          el('div', { className: 'swatch-grid' }, ...swatches),
        )
      }

      container.replaceChildren(
        el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;' }, seg, mode === 'pick' ? multiBtn : null),
        el('div', { className: 'subj-modal-grid' }, leftCol, rightCol),
      )
    }
    renderBody()

    const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, mode === 'pick' ? '取消' : '关闭')
    const doneBtn = mode === 'pick' ? el('button', { type: 'button', className: 'btn btn-primary' }, '完成') : null
    const dlg = openModalDialog({
      title: mode === 'pick' ? '选择主体' : '主体库详情',
      body: container,
      actions: doneBtn ? [cancelBtn, doneBtn] : [cancelBtn],
    })
    cancelBtn.onclick = () => dlg.close()
    if (doneBtn) {
      doneBtn.onclick = () => {
        this.selectedSubjectIds = draft.slice()
        dlg.close()
        this.render()
      }
    }
  }

  private openNewSubjectDialog(): void {
    const nameInput = el('input', { className: 'field-input', placeholder: '例如：赛博深色令牌 / 角色形象卡', autofocus: true })
    const kindSelect = el('select', { className: 'field-select' },
      el('option', { value: 'ds' }, '设计系统'),
      el('option', { value: 'char' }, '角色主体'),
      el('option', { value: 'brand' }, '品牌资产'),
    )
    const c1Input = el('input', { className: 'field-input mono', value: '#B0542F' })
    const c2Input = el('input', { className: 'field-input mono', value: '#F8F7F4' })
    const summaryInput = el('input', { className: 'field-input', placeholder: '简短说明适用场景' })

    const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, '取消')
    const saveBtn = el('button', { type: 'button', className: 'btn btn-primary' }, '创建主体包')
    const dlg = openModalDialog({
      title: '新建主体包',
      body: [
        el('label', { className: 'field-label' }, '主体名称', nameInput),
        el('label', { className: 'field-label' }, '主体类型', kindSelect),
        el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:10px;' },
          el('label', { className: 'field-label' }, '主色 HEX', c1Input),
          el('label', { className: 'field-label' }, '底色 HEX', c2Input),
        ),
        el('label', { className: 'field-label' }, '说明', summaryInput),
      ],
      actions: [cancelBtn, saveBtn],
    })
    cancelBtn.onclick = () => dlg.close()
    saveBtn.onclick = async () => {
      const name = nameInput.value.trim()
      if (!name) return
      try {
        await this.bridge.workspace('createSubject', {
          name,
          kind: kindSelect.value,
          c1: c1Input.value.trim(),
          c2: c2Input.value.trim(),
          summary: summaryInput.value.trim(),
        })
        dlg.close()
        this.actions.onToast(`已创建主体包「${name}」。`)
        await this.actions.onRefresh()
      } catch (err) {
        this.actions.onToast(err instanceof Error ? err.message : '创建失败。')
      }
    }
  }

  private openAdoptDialog(): void {
    const nameInput = el('input', { className: 'field-input', placeholder: '例如：鸿宝书前端工作台', autofocus: true })
    const pathInput = el('input', { className: 'field-input mono', placeholder: 'src/frontends/default' })
    const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, '取消')
    const submitBtn = el('button', { type: 'button', className: 'btn btn-primary' }, '接入项目')
    const dlg = openModalDialog({
      title: '接入工作区前端',
      body: [
        el('label', { className: 'field-label' }, '项目名称', nameInput),
        el('label', { className: 'field-label' }, '代码目录路径', pathInput),
      ],
      actions: [cancelBtn, submitBtn],
    })
    cancelBtn.onclick = () => dlg.close()
    submitBtn.onclick = async () => {
      const name = nameInput.value.trim()
      if (!name) return
      try {
        const res = await this.bridge.workspace<{ projectId: string }>('createProject', {
          name,
          kind: 'adopted',
          artifactKind: 'ui',
          templateId: 'ui-desktop',
          pathHint: pathInput.value.trim() || 'src/',
          summary: '已接入本地代码目录进行画布联调',
          subjectIds: this.selectedSubjectIds,
        })
        dlg.close()
        await this.actions.onRefresh()
        this.actions.onOpenProject(res.projectId)
      } catch (err) {
        this.actions.onToast(err instanceof Error ? err.message : '接入失败。')
      }
    }
  }

  private openDeleteProjectDialog(proj: DesignProject): void {
    const cancelBtn = el('button', { type: 'button', className: 'btn btn-secondary', autofocus: true }, '保留')
    const delBtn = el('button', { type: 'button', className: 'btn btn-danger' }, '确认删除')
    const dlg = openModalDialog({
      title: `删除「${proj.name}」？`,
      body: el('p', { style: 'margin:0;font-size:12.5px;color:var(--text-secondary);' }, `将移除项目「${proj.name}」的全部画板与意图批注记录，此操作不可撤销。`),
      actions: [cancelBtn, delBtn],
    })
    cancelBtn.onclick = () => dlg.close()
    delBtn.onclick = async () => {
      await this.bridge.workspace('deleteProject', { projectId: proj.id })
      dlg.close()
      this.actions.onToast(`已删除「${proj.name}」。`)
      await this.actions.onRefresh()
    }
  }

  private async startFromPrompt(): Promise<void> {
    const text = this.promptText.trim()
    const tpl = this.catalog.templates.find(t => t.id === this.selectedTemplateId)
    const name = text ? text.slice(0, 24) : (tpl?.name ?? '新设计草稿')
    try {
      const res = await this.bridge.workspace<{ projectId: string }>('createProject', {
        name,
        kind: 'draft',
        artifactKind: this.artifactKind,
        templateId: this.selectedTemplateId,
        summary: text || tpl?.desc || '新建设计草稿',
        subjectIds: this.selectedSubjectIds,
      })
      this.promptText = ''
      await this.actions.onRefresh()
      this.actions.onOpenProject(res.projectId)
    } catch (err) {
      this.actions.onToast(err instanceof Error ? err.message : '创建项目失败。')
    }
  }

  render(): void {
    const kindDef = ARTIFACT_KINDS.find(k => k.id === this.artifactKind) ?? ARTIFACT_KINDS[0]
    const kindTemplates = this.catalog.templates.filter(t => t.kind === this.artifactKind)
    const currentTpl = kindTemplates.find(t => t.id === this.selectedTemplateId) ?? kindTemplates[0]
    if (currentTpl) this.selectedTemplateId = currentTpl.id

    const firstSubj = this.catalog.subjects.find(s => s.id === this.selectedSubjectIds[0])
    const subjLabel = !this.selectedSubjectIds.length
      ? '未选择'
      : this.selectedSubjectIds.length === 1
        ? (firstSubj?.name ?? '主体')
        : `${firstSubj?.name ?? '主体'} +${this.selectedSubjectIds.length - 1}`

    const promptInput = el('textarea', {
      className: 'dg-prompt-input',
      rows: 2,
      placeholder: kindDef.placeholder,
      'aria-label': '描述设计目标',
    })
    promptInput.value = this.promptText
    promptInput.oninput = () => { this.promptText = promptInput.value }
    promptInput.onkeydown = e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        void this.startFromPrompt()
      }
    }

    const subjChip = el('button', { type: 'button', className: 'dg-chip', 'aria-label': '选择主体' },
      el('span', { className: 'dg-chip-swatch' },
        el('span', { style: `background:${firstSubj?.c1 ?? 'var(--accent)'};` }),
        el('span', { style: `width:66%;background:${firstSubj?.c2 ?? 'var(--border-strong)'};` }),
      ),
      el('span', { className: 'dg-chip-meta' },
        el('span', { className: 'dg-chip-k' }, '主体'),
        el('span', { className: 'dg-chip-v' }, subjLabel),
      ),
    )
    subjChip.onclick = () => this.openSubjectPicker('pick')

    const tplChip = el('button', { type: 'button', className: 'dg-chip', 'aria-label': '选择模板' },
      el('span', { className: 'dg-chip-meta' },
        el('span', { className: 'dg-chip-k' }, '模板'),
        el('span', { className: 'dg-chip-v' }, `${kindDef.label} · ${currentTpl?.name ?? '空白画板'}`),
      ),
    )
    tplChip.onclick = () => { this.tplExpanded = true; this.render() }

    const sendBtn = el('button', { type: 'button', className: 'dg-send', 'aria-label': '开始创建设计项目' }, svgIcon('arrowUp', 15))
    sendBtn.onclick = () => void this.startFromPrompt()

    const promptCard = el('section', { className: 'dg-prompt-card' },
      promptInput,
      el('div', { className: 'dg-prompt-bar' },
        subjChip,
        tplChip,
        el('div', { style: 'flex:1;' }),
        el('span', { className: 'pill mono' }, kindDef.backend),
        sendBtn,
      ),
    )

    const tplToggle = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' },
      svgIcon(this.tplExpanded ? 'chevronDown' : 'chevronRight', 12),
      '选择模板',
    )
    tplToggle.onclick = () => { this.tplExpanded = !this.tplExpanded; this.render() }

    const kindTabs = el('div', { className: 'seg-group', role: 'tablist', 'aria-label': '产物类型' })
    for (const k of ARTIFACT_KINDS) {
      const b = el('button', { type: 'button', className: 'seg-btn', role: 'tab', 'aria-selected': String(this.artifactKind === k.id) }, k.label)
      b.onclick = () => {
        this.artifactKind = k.id
        const first = this.catalog.templates.find(t => t.kind === k.id)
        if (first) this.selectedTemplateId = first.id
        this.render()
      }
      kindTabs.append(b)
    }

    const tplGrid = el('div', { className: 'dg-tpl-grid' })
    for (const t of kindTemplates) {
      const cell = el('button', { type: 'button', className: 'dg-tpl-cell', 'aria-pressed': String(t.id === this.selectedTemplateId) },
        el('span', { className: 'dg-tpl-icon' }, svgIcon(t.kind === 'ui' ? 'frame' : 'grid', 20)),
        el('span', { style: 'font-size:11.5px;' }, t.name),
      )
      cell.onclick = () => { this.selectedTemplateId = t.id; this.render() }
      tplGrid.append(cell)
    }

    const tplSection = el('section', null,
      el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;' }, tplToggle, this.tplExpanded ? kindTabs : null),
      this.tplExpanded ? tplGrid : null,
    )

    const listSeg = el('div', { className: 'seg-group', role: 'tablist', 'aria-label': '设计工作区视图' })
    for (const [id, label] of [['proj', '项目'], ['subj', '主体库'], ['tpl', '模板']] as const) {
      const b = el('button', { type: 'button', className: 'seg-btn', role: 'tab', 'aria-selected': String(this.listTab === id) }, label)
      b.onclick = () => { this.listTab = id; this.render() }
      listSeg.append(b)
    }

    const searchInput = el('input', {
      className: 'field-input',
      style: 'width:150px;height:26px;font-size:12px;',
      value: this.search,
      placeholder: '搜索…',
      'aria-label': '搜索项目与主体',
    })
    searchInput.oninput = () => { this.search = searchInput.value; this.render() }

    const adoptBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, '接入工作区前端')
    adoptBtn.onclick = () => this.openAdoptDialog()

    const createSlotBtn = this.bridge.hasWorkspaceSlots()
      ? el('button', { type: 'button', className: 'btn btn-secondary btn-sm', 'data-action': 'create-design-workspace' }, svgIcon('plus', 12), '新建设计工作区')
      : null
    if (createSlotBtn) {
      createSlotBtn.onclick = async () => {
        try {
          await this.bridge.workspaceSlots({ type: 'create' })
        } catch (err) {
          this.actions.onToast(err instanceof Error ? err.message : '新建设计工作区失败。')
        }
      }
    }

    const attachSlotBtn = this.bridge.hasWorkspaceSlots()
      ? el('button', { type: 'button', className: 'btn btn-ghost btn-sm', 'data-action': 'attach-design-workspace' }, svgIcon('folder', 12), '关联工作区')
      : null
    if (attachSlotBtn) {
      attachSlotBtn.onclick = async () => {
        try {
          await this.bridge.workspaceSlots({ type: 'open-attach-picker' })
        } catch (err) {
          this.actions.onToast(err instanceof Error ? err.message : '关联工作区失败。')
        }
      }
    }

    const newSubjBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, '新建主体包…')
    newSubjBtn.onclick = () => this.openNewSubjectDialog()

    const favBtn = el('button', {
      type: 'button',
      className: 'btn btn-icon',
      'aria-label': '只看收藏',
      'aria-pressed': String(this.favOnly),
      style: this.favOnly ? 'color:var(--warning);background:var(--selected);' : undefined,
    }, svgIcon('star', 13))
    favBtn.onclick = () => { this.favOnly = !this.favOnly; this.render() }

    const listToolbar = el('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' },
      listSeg,
      el('div', { style: 'flex:1;' }),
      this.listTab === 'proj' ? createSlotBtn : null,
      this.listTab === 'proj' ? attachSlotBtn : null,
      this.listTab === 'proj' ? adoptBtn : null,
      this.listTab === 'subj' ? newSubjBtn : null,
      searchInput,
      this.listTab === 'proj' ? favBtn : null,
    )

    const q = this.search.trim().toLowerCase()
    const slotItems = (this.workspaceSlots?.items ?? []).filter(item =>
      !q || item.name.toLowerCase().includes(q) || item.pathSummary.toLowerCase().includes(q),
    )
    const slotSection = this.listTab === 'proj' && slotItems.length > 0
      ? el('div', { className: 'dg-slot-list', 'data-role': 'design-workspace-slots' },
          ...slotItems.map(item => {
            const editBtn = el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': `工作区设置 ${item.name}`, title: '工作区设置' }, svgIcon('sliders', 13))
            editBtn.onclick = async e => {
              e.stopPropagation()
              try {
                await this.bridge.workspaceSlots({ type: 'edit', id: item.id })
              } catch (err) {
                this.actions.onToast(err instanceof Error ? err.message : '打开工作区设置失败。')
              }
            }
            const openBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm', 'data-action': 'enter-design-workspace' }, '进入协作')
            openBtn.onclick = e => {
              e.stopPropagation()
              this.actions.onOpenWorkspaceProject?.(item)
            }
            const card = el('div', { className: 'dg-slot-card', role: 'button', tabindex: 0, 'data-workspace-slot-id': item.id },
              el('span', { className: 'dg-slot-ico' }, svgIcon('folder', 15)),
              el('div', { style: 'flex:1;min-width:0;' },
                el('div', { style: 'display:flex;align-items:center;gap:6px;' },
                  el('span', { style: 'font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, item.name),
                  el('span', { className: 'pill pill-accent' }, '设计 · 画布'),
                  item.rootCount > 1 ? el('span', { className: 'pill' }, `${item.rootCount} 个目录`) : null,
                ),
                el('div', { className: 'mono muted', style: 'font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, item.pathSummary || '未配置目录'),
              ),
              el('div', { style: 'display:flex;align-items:center;gap:4px;' }, editBtn, openBtn),
            )
            card.onclick = () => this.actions.onOpenWorkspaceProject?.(item)
            card.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.actions.onOpenWorkspaceProject?.(item) } }
            return card
          }),
        )
      : null

    const table = el('div', { className: 'dg-table' })

    if (this.listTab === 'proj') {
      table.append(el('div', { className: 'dg-table-head' }, el('span', null, ''), el('span', null, '名称'), el('span', null, '路径 / 摘要'), el('span', null, '类型'), el('span', null, '')))
      const rows = this.catalog.projects.filter(p => {
        if (this.favOnly && !p.starred) return false
        if (q && !p.name.toLowerCase().includes(q) && !p.summary.toLowerCase().includes(q)) return false
        return true
      })
      for (const p of rows) {
        const star = el('button', {
          type: 'button',
          className: 'btn btn-icon',
          'aria-label': p.starred ? `取消收藏 ${p.name}` : `收藏 ${p.name}`,
          style: p.starred ? 'color:var(--warning);' : undefined,
        }, svgIcon('star', 13))
        star.onclick = async e => {
          e.stopPropagation()
          await this.bridge.workspace('toggleStar', { projectId: p.id })
          await this.actions.onRefresh()
        }
        const del = el('button', { type: 'button', className: 'btn btn-icon btn-danger', 'aria-label': `删除 ${p.name}` }, svgIcon('trash', 13))
        del.onclick = e => { e.stopPropagation(); this.openDeleteProjectDialog(p) }

        const row = el('div', { className: 'dg-table-row', role: 'button', tabindex: 0, style: 'cursor:pointer;' },
          el('span', { className: 'dg-chip-swatch' },
            el('span', { style: `background:${p.kind === 'adopted' ? 'var(--accent)' : 'var(--border-strong)'};` }),
            el('span', { style: 'width:60%;background:var(--border-subtle);' }),
          ),
          el('div', { style: 'min-width:0;' },
            el('div', { style: 'font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, p.name),
            el('div', { className: 'muted', style: 'font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, p.summary),
          ),
          el('span', { className: 'mono muted', style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, p.pathHint),
          el('span', { className: p.kind === 'adopted' ? 'pill pill-accent' : 'pill' }, p.kind === 'adopted' ? '接入' : '草稿'),
          el('div', { style: 'display:flex;gap:2px;justify-content:flex-end;' }, star, del),
        )
        row.onclick = () => this.actions.onOpenProject(p.id)
        row.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.actions.onOpenProject(p.id) } }
        table.append(row)
      }
    } else if (this.listTab === 'subj') {
      table.append(el('div', { className: 'dg-table-head' }, el('span', null, ''), el('span', null, '主体名称'), el('span', null, '说明'), el('span', null, '分类'), el('span', null, '')))
      for (const s of this.catalog.subjects.filter(x => !q || x.name.toLowerCase().includes(q))) {
        const viewBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, '查看')
        viewBtn.onclick = () => this.openSubjectPicker('view', s.id)
        table.append(
          el('div', { className: 'dg-table-row' },
            el('span', { className: 'swatch-dot', style: `background:${s.c1};width:24px;height:24px;` }),
            el('span', { style: 'font-weight:500;' }, s.name),
            el('span', { className: 'muted', style: 'font-size:11.5px;' }, s.summary),
            el('span', { className: 'pill' }, s.kind === 'ds' ? '设计系统' : s.kind === 'char' ? '角色' : '品牌'),
            viewBtn,
          ),
        )
      }
    } else {
      table.append(el('div', { className: 'dg-table-head' }, el('span', null, ''), el('span', null, '模板名称'), el('span', null, '适用说明'), el('span', null, '产物'), el('span', null, '')))
      for (const t of this.catalog.templates.filter(x => !q || x.name.toLowerCase().includes(q))) {
        const useBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, '选用')
        useBtn.onclick = () => {
          this.artifactKind = t.kind
          this.selectedTemplateId = t.id
          this.tplExpanded = true
          this.render()
        }
        table.append(
          el('div', { className: 'dg-table-row' },
            svgIcon('frame', 16),
            el('span', { style: 'font-weight:500;' }, t.name),
            el('span', { className: 'muted', style: 'font-size:11.5px;' }, t.desc),
            el('span', { className: 'pill' }, ARTIFACT_KINDS.find(k => k.id === t.kind)?.label ?? t.kind),
            useBtn,
          ),
        )
      }
    }

    const inner = el('div', { className: 'dg-home-inner' },
      el('h1', { className: 'dg-hero-title' }, '这次做什么？'),
      promptCard,
      tplSection,
      el('section', { style: 'display:flex;flex-direction:column;gap:10px;margin-top:8px;' }, listToolbar, slotSection, table),
    )

    this.root.replaceChildren(el('div', { className: 'dg-home-scroll' }, inner))
  }
}
