// SPDX-License-Identifier: MPL-2.0
import type { VideoStudioBridge } from '../bridge.ts'
import { bindTooltip, el, openModalDialog, svgIcon } from '../dom.ts'
import { getVideoStudioLocale, t } from '../i18n.ts'
import {
  RECIPE_CATEGORIES,
  RECIPE_LIBRARY,
  STUDIO_RECIPES,
  filterSubjectsByKind,
  getRecipeById,
  isFromDesignSubject,
  planTtsVoiceReference,
  stageConsentedVoiceReferenceMedia,
  type StudioRecipePreset,
} from '../state.ts'
import type {
  HbsModalityCapabilitiesSnapshot,
  HbsPluginFileLease,
  HbsWorkspaceSlotProjectItem,
  HbsWorkspaceSlotsSnapshot,
  StudioSubject,
  VideoProjectSummary,
} from '../types'

type LibraryTab = 'projects' | 'subjects' | 'recipes'

const CHANNEL_KINDS = ['stt', 'tts', 'video'] as const
type ChannelKind = (typeof CHANNEL_KINDS)[number]

function subjectKindLabel(kind: StudioSubject['kind']): string {
  switch (kind) {
    case 'ds':
      return t('设计系统')
    case 'char':
      return t('角色')
    case 'brand':
      return t('品牌')
    case 'voice':
      return t('声纹')
  }
}

function promptHintForCategory(category: StudioRecipePreset['category']): string {
  switch (category) {
    case 'talking':
      return t('拖入录屏或口播原片，描述你想清理的废话、节奏或视觉包装…')
    case 'knowledge':
      return t('拖入报道、文稿或配音，描述要讲的观点和需要的画面…')
    case 'live':
      return t('拖入直播或表演录像，描述想剪的高光片段与竖屏构图…')
    case 'drama':
      return t('引用角色主体或实拍片段，描述分镜、续写或转场…')
  }
}

function channelLabel(kind: ChannelKind): string {
  switch (kind) {
    case 'stt':
      return t('语音转写')
    case 'tts':
      return t('声纹配音')
    case 'video':
      return t('视频生成')
  }
}

function button(label: string, className: string, ...children: Array<Node | string>): HTMLButtonElement {
  return el('button', { type: 'button', className, 'aria-label': label }, ...children)
}

function segmented<T extends string>(
  label: string, options: Record<T, string>, current: T, choose: (value: T) => void,
): HTMLElement {
  const group = el('div', { className: 'vs-segments', role: 'group', 'aria-label': label })
  for (const value of Object.keys(options) as T[]) {
    const item = button(options[value], 'vs-segment', options[value])
    item.setAttribute('aria-pressed', String(value === current))
    item.id = `vs-segment-${value}`
    item.onclick = () => choose(value)
    group.append(item)
  }
  return group
}

export interface HomeViewCallbacks {
  readonly onCreateAndOpenProject: (opts: {
    readonly title: string
    readonly recipeId: string
    readonly prompt: string
    readonly subjectIds: readonly string[]
    readonly leases: readonly HbsPluginFileLease[]
    readonly slotItem?: HbsWorkspaceSlotProjectItem
  }) => Promise<void>
  readonly onOpenProject: (projectId: string, slotItem?: HbsWorkspaceSlotProjectItem) => Promise<void>
  readonly onRefresh: () => Promise<void>
  readonly onToast: (message: string) => void
}

export class VideoHomeView {
  readonly root: HTMLElement
  private readonly bridge: VideoStudioBridge
  private readonly callbacks: HomeViewCallbacks

  private projects: readonly VideoProjectSummary[] = []
  private workspaceSlots: HbsWorkspaceSlotsSnapshot | null = null
  private subjects: readonly StudioSubject[] = []
  private pendingLeases: HbsPluginFileLease[] = []
  private selectedRecipeId = STUDIO_RECIPES[0]!.id
  private selectedSubjectIds: string[] = []
  private recipeCategory: 'all' | StudioRecipePreset['category'] = 'all'
  private recipesExpanded = true
  private libraryTab: LibraryTab = 'projects'
  private searchQuery = ''
  private channels: HbsModalityCapabilitiesSnapshot | null = null
  private onlyStarred = false
  private starredIds = new Set<string>()
  private promptValue = ''
  private titleValue = ''
  private busy = false
  private dropActive = false
  private auditionAudio: HTMLAudioElement | null = null
  private voiceRefMediaCache = new Map<string, string>()

  constructor(bridge: VideoStudioBridge, callbacks: HomeViewCallbacks) {
    this.bridge = bridge
    this.callbacks = callbacks
    this.root = el('div', { className: 'vs-scroll vs-home' })
    this.loadStars()
    this.render()
  }

  private loadStars(): void {
    try {
      const raw = localStorage.getItem('hbs.video-studio.starred-projects')
      if (!raw) return
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string') this.starredIds.add(item)
        }
      }
    } catch {
      // Ignore unavailable storage in restricted sandbox contexts.
    }
  }

  private saveStars(): void {
    try {
      localStorage.setItem('hbs.video-studio.starred-projects', JSON.stringify([...this.starredIds]))
    } catch {
      // Ignore storage write errors.
    }
  }

  updateData(opts: {
    projects?: readonly VideoProjectSummary[]
    channels?: HbsModalityCapabilitiesSnapshot | null
    workspaceSlots?: HbsWorkspaceSlotsSnapshot | null
    subjects?: readonly StudioSubject[]
    fileLeases?: readonly HbsPluginFileLease[]
  }): void {
    if (opts.projects !== undefined) this.projects = opts.projects
    if (opts.channels !== undefined) this.channels = opts.channels
    if (opts.workspaceSlots !== undefined) this.workspaceSlots = opts.workspaceSlots
    if (opts.subjects !== undefined) this.subjects = opts.subjects
    if (opts.fileLeases !== undefined) {
      const merged = [...this.pendingLeases]
      for (const lease of opts.fileLeases) {
        if (!merged.some(item => item.leaseId === lease.leaseId)) merged.push(lease)
      }
      this.pendingLeases = merged
    }
    this.render()
  }

  onEnvironmentChanged(): void {
    this.render()
  }

  handleDroppedLeases(leases: readonly HbsPluginFileLease[]): void {
    this.dropActive = false
    const existing = new Set(this.pendingLeases.map(item => item.leaseId))
    for (const lease of leases) {
      if (!existing.has(lease.leaseId)) this.pendingLeases.push(lease)
    }
    this.callbacks.onToast(t('已挂入 {{count}} 个零拷贝媒体租约，点击「开始制作」即可入库。', { count: leases.length }))
    this.render()
  }

  setDropActive(active: boolean): void {
    if (this.dropActive === active) return
    this.dropActive = active
    this.root.querySelector('.vs-hero-card')?.classList.toggle('is-drop-active', active)
  }

  private async handlePickFiles(): Promise<void> {
    if (!this.bridge.hasFileLeases()) {
      this.callbacks.onToast(t('当前环境未授予 fileLeasesV1 能力。'))
      return
    }
    try {
      const picked = await this.bridge.pickMediaFiles({ multiSelections: true })
      if (!picked.length) return
      for (const lease of picked) {
        if (!this.pendingLeases.some(item => item.leaseId === lease.leaseId)) {
          this.pendingLeases.push(lease)
        }
      }
      this.callbacks.onToast(t('已选择 {{count}} 个本地素材（零 Base64 拷贝）', { count: picked.length }))
      this.render()
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : String(error))
    }
  }

  private async auditionVoiceSubject(subject: Extract<StudioSubject, { kind: 'voice' }>): Promise<void> {
    if (!this.bridge.hasModality('tts')) {
      this.callbacks.onToast(t('当前宿主尚未启用 TTS 多模态能力，无法试听声纹。'))
      return
    }
    const voicePlan = planTtsVoiceReference(subject.voiceProfileId, [subject])
    if (voicePlan.mode !== 'consented_reference') {
      this.callbacks.onToast(
        voicePlan.mode === 'blocked_unconsented'
          ? voicePlan.reason
          : t('声纹「{{name}}」尚未完成授权校验，已阻止试听。', { name: subject.name }),
      )
      return
    }
    try {
      this.callbacks.onToast(t('正在合成「{{name}}」3 秒声纹样本…', { name: subject.name }))
      const slotProjectId =
        this.workspaceSlots?.activeProjectId
        ?? this.workspaceSlots?.items[0]?.id
        ?? this.projects[0]?.projectId
        ?? null
      const referenceMediaFile = await stageConsentedVoiceReferenceMedia({
        deps: {
          hasWorkspaceSlots: () => this.bridge.hasWorkspaceSlots(),
          resolveSlotAssetUrl: input => this.bridge.resolveSlotAssetUrl(input),
          storePluginMedia: input => this.bridge.storePluginMedia(input),
        },
        slotProjectId,
        subject: voicePlan.subject,
        slotRelativePaths: voicePlan.slotRelativePaths,
        cache: this.voiceRefMediaCache,
      })
      const res = await this.bridge.runTts({
        voiceProfileId: subject.voiceProfileId,
        referenceMediaFile,
        referenceText: voicePlan.referenceText,
        text: voicePlan.referenceText.slice(0, 32) || t('你好，这是鸿宝书视频工作坊的声纹试听样本。'),
        styleHint: subject.styles[0],
      })
      if (this.auditionAudio) {
        this.auditionAudio.pause()
        this.auditionAudio = null
      }
      const audio = new Audio(res.mediaUrl)
      this.auditionAudio = audio
      await audio.play()
      this.callbacks.onToast(
        t('正在试听声纹「{{name}}」（{{seconds}}s）', {
          name: subject.name,
          seconds: Math.round((res.durationMs ?? 3000) / 1000),
        }),
      )
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : t('声纹试听失败。'))
    }
  }

  private openSubjectPickerModal(): void {
    let activeKind: 'all' | 'ds' | 'char' | 'brand' | 'voice' = 'all'
    let query = ''
    const tempSelected = new Set(this.selectedSubjectIds)

    const bodyRoot = el('div', { className: 'vs-subject-modal' })
    const renderBody = () => {
      const kinds: Array<{ id: typeof activeKind; label: string }> = [
        { id: 'all', label: t('全部') },
        { id: 'ds', label: t('设计系统') },
        { id: 'char', label: t('角色') },
        { id: 'brand', label: t('品牌') },
        { id: 'voice', label: t('声纹') },
      ]

      const tabList = el('div', {
        className: 'vs-tablist',
        role: 'tablist',
        'aria-label': t('主体与声纹分类'),
      })
      for (const tab of kinds) {
        const selected = tab.id === activeKind
        const btn = el(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'vs-tab',
            'aria-selected': selected ? 'true' : 'false',
          },
          tab.label,
        )
        btn.onclick = () => {
          activeKind = tab.id
          renderBody()
        }
        tabList.append(btn)
      }

      const searchInput = el('input', {
        type: 'search',
        className: 'vs-input',
        placeholder: t('筛选工作区 .hbs/subjects/ 主体或声纹…'),
        value: query,
        'aria-label': t('搜索主体与声纹'),
      })
      searchInput.oninput = () => {
        query = searchInput.value
        renderBody()
        bodyRoot.querySelector<HTMLInputElement>('input')?.focus()
      }

      const filtered = filterSubjectsByKind(this.subjects, activeKind, query)
      const list = el('div', { className: 'vs-subject-grid' })

      if (filtered.length === 0) {
        list.append(
          el(
            'p',
            { className: 'vs-empty' },
            this.subjects.length === 0
              ? t('当前工作区 .hbs/subjects/ 下暂无主体包。先关联本地目录或在 Design 插件导出主体即可自动识别。')
              : t('没有匹配当前筛选条件的主体或声纹。'),
          ),
        )
      } else {
        for (const subject of filtered) {
          const checked = tempSelected.has(subject.id)
          const fromDesign = isFromDesignSubject(subject)
          const swatch = el('span', { className: 'vs-subject-swatch' })
          if (subject.c1) swatch.style.background = subject.c1

          const badges: HTMLElement[] = [el('span', { className: 'pill' }, subject.kind.toUpperCase())]
          if (fromDesign) {
            badges.push(el('span', { className: 'pill pill-accent' }, t('来自 Design')))
          }
          if (subject.kind === 'voice') {
            badges.push(
              el(
                'span',
                { className: subject.consentVerified ? 'pill pill-success' : 'pill pill-warning' },
                subject.consentVerified ? t('已授权') : t('待授权'),
              ),
            )
          }

          const cardActions: HTMLElement[] = []
          if (subject.kind === 'voice') {
            const auditionBtn = bindTooltip(
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn-sm btn-secondary',
                  disabled: !subject.consentVerified,
                },
                svgIcon('play', 11),
                t('试听 3 秒'),
              ),
              subject.consentVerified ? t('调用宿主 TTS 真实试听 3 秒声纹样本') : t('需先完成授权校验'),
            )
            auditionBtn.onclick = event => {
              event.stopPropagation()
              void this.auditionVoiceSubject(subject)
            }
            cardActions.push(auditionBtn)
          }

          const card = el(
            'div',
            {
              className: `vs-subject-card${checked ? ' is-selected' : ''}`,
              role: 'button',
              tabIndex: 0,
            },
            el(
              'div',
              { className: 'vs-subject-card-head' },
              swatch,
              el('span', { className: 'vs-subject-name' }, subject.name),
              ...badges,
            ),
            subject.summary ? el('p', { className: 'vs-subject-summary' }, subject.summary) : null,
            cardActions.length ? el('div', { className: 'vs-subject-actions' }, ...cardActions) : null,
          )
          const toggle = () => {
            if (tempSelected.has(subject.id)) tempSelected.delete(subject.id)
            else tempSelected.add(subject.id)
            renderBody()
          }
          card.onclick = toggle
          card.onkeydown = event => {
            if (event.target === card && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault()
              toggle()
            }
          }
          list.append(card)
        }
      }

      bodyRoot.replaceChildren(el('div', { className: 'vs-subject-bar' }, tabList, searchInput), list)
    }

    renderBody()

    const cancelBtn = el('button', { type: 'button', className: 'btn btn-secondary' }, t('取消'))
    const confirmBtn = el('button', { type: 'button', className: 'btn btn-primary' }, t('应用已选主体'))
    const dlg = openModalDialog({
      title: t('主体与声纹库（.hbs/subjects/）'),
      body: bodyRoot,
      widthPx: 640,
      actions: [cancelBtn, confirmBtn],
    })
    cancelBtn.onclick = () => dlg.close('cancel')
    confirmBtn.onclick = () => {
      this.selectedSubjectIds = [...tempSelected]
      dlg.close('confirm')
      this.render()
    }
  }

  private async handleSubmitCreate(slotItem?: HbsWorkspaceSlotProjectItem): Promise<void> {
    if (this.busy) return
    this.busy = true
    this.render()
    try {
      const recipe = getRecipeById(this.selectedRecipeId)
      const fallbackTitle = slotItem?.name || this.titleValue.trim() || `${t(recipe.title)} · ${new Date().toLocaleDateString(getVideoStudioLocale())}`
      const prompt = this.promptValue.trim() || t(recipe.starterPrompt)
      const leases = [...this.pendingLeases]
      this.pendingLeases = []
      await this.callbacks.onCreateAndOpenProject({
        title: fallbackTitle,
        recipeId: recipe.id,
        prompt,
        subjectIds: [...this.selectedSubjectIds],
        leases,
        ...(slotItem ? { slotItem } : {}),
      })
    } finally {
      this.busy = false
      this.render()
    }
  }

  private async handleAttachWorkspaceSlot(): Promise<void> {
    if (!this.bridge.hasWorkspaceSlots()) return
    try {
      await this.bridge.workspaceSlots({ type: 'open-attach-picker' })
      await this.callbacks.onRefresh()
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : String(error))
    }
  }

  private async handleCreateWorkspaceSlot(): Promise<void> {
    if (!this.bridge.hasWorkspaceSlots()) return
    try {
      await this.bridge.workspaceSlots({ type: 'create' })
      await this.callbacks.onRefresh()
    } catch (error) {
      this.callbacks.onToast(error instanceof Error ? error.message : String(error))
    }
  }

  private renderHeroCard(): HTMLElement {
    const recipe = getRecipeById(this.selectedRecipeId)
    const prompt = el('textarea', {
      id: 'vs-home-prompt', className: 'vs-hero-textarea', rows: 2,
      placeholder: promptHintForCategory(recipe.category), 'aria-label': t('描述要剪的视频'),
    })
    prompt.value = this.promptValue
    prompt.oninput = () => { this.promptValue = prompt.value }

    const add = bindTooltip(button(t('添加素材或设置项目名称'), 'vs-icon-control', svgIcon('plus')), t('添加素材或设置项目名称'))
    const importMedia = button(t('导入原片或录音'), 'vs-pop-action', svgIcon('upload'), t('导入原片或录音'))
    importMedia.disabled = !this.bridge.hasFileLeases()
    const name = el('input', {
      id: 'vs-home-name', className: 'vs-input', type: 'text', value: this.titleValue,
      placeholder: t('默认使用配方名称'),
    })
    name.oninput = () => { this.titleValue = name.value }
    const addPanel = el('div', { id: 'vs-home-add', className: 'vs-home-popup', popover: 'auto' },
      importMedia, el('label', { className: 'vs-name-field' }, t('项目名称'), name))
    add.popoverTargetElement = addPanel
    importMedia.onclick = () => {
      addPanel.hidePopover()
      void this.handlePickFiles()
    }

    const selected = this.subjects.find(item => item.id === this.selectedSubjectIds[0])
    const thumbnail = el('span', { className: 'vs-subject-thumb', 'data-kind': selected?.kind ?? 'empty', 'aria-hidden': 'true' })
    if (selected?.kind === 'ds') {
      const primary = el('i')
      const secondary = el('i')
      if (selected.c1) primary.style.backgroundColor = selected.c1
      if (selected.c2) secondary.style.backgroundColor = selected.c2
      thumbnail.append(primary, secondary)
    } else if (selected) {
      thumbnail.append(svgIcon(selected.kind === 'voice' ? 'audioLines' : 'layers'))
      if (selected.c1) thumbnail.style.color = selected.c1
    }
    if (selected && selected.kind !== 'voice' && this.subjects.some(item =>
      item.kind === 'voice' && this.selectedSubjectIds.includes(item.id))) {
      thumbnail.append(el('span', { className: 'vs-voice-badge' }, svgIcon('audioLines', 10)))
    }
    const subjectName = selected?.name || this.selectedSubjectIds[0] || t('选择主体')
    const more = this.selectedSubjectIds.length > 1 ? ` +${this.selectedSubjectIds.length - 1}` : ''
    const subject = button(t('选择主体与声纹'), 'vs-composer-chip', thumbnail,
      el('span', { className: 'vs-chip-copy' }, el('small', null, t('主体 ▾')), el('span', null, subjectName + more)))
    subject.id = 'vs-home-subject'
    subject.onclick = () => this.openSubjectPickerModal()
    const chooseRecipe = button(t('选择配方'), 'vs-composer-chip',
      el('span', { className: 'vs-chip-copy' }, el('small', null, t('配方 ▾')),
        el('span', null, `${t(RECIPE_CATEGORIES[recipe.category])} · ${t(recipe.title)}`)))
    chooseRecipe.onclick = () => {
      this.recipesExpanded = true
      this.recipeCategory = 'all'
      this.render()
      const inGrid = this.root.querySelector<HTMLButtonElement>('.vs-recipe-card[aria-pressed="true"]')
      if (inGrid) inGrid.focus()
      else this.root.querySelector<HTMLButtonElement>('.vs-recipe-card')?.focus()
    }

    const start = bindTooltip(button(t('开始制作'), 'vs-start', svgIcon('send', 16)), t('开始制作'))
    start.disabled = this.busy || !this.bridge.ready
    start.onclick = () => { void this.handleSubmitCreate() }
    const chips = el('div', { className: 'vs-hero-chips' })
    for (const lease of this.pendingLeases) {
      const remove = button(t('移除 {{name}}', { name: lease.name }), 'vs-chip-x', '×')
      remove.onclick = () => {
        this.pendingLeases = this.pendingLeases.filter(item => item.leaseId !== lease.leaseId)
        this.render()
      }
      chips.append(el('span', { className: 'pill' }, svgIcon('film', 11), lease.name, remove))
    }
    return el('section', { className: `vs-hero-card${this.dropActive ? ' is-drop-active' : ''}` },
      prompt, this.pendingLeases.length ? chips : null,
      el('div', { className: 'vs-composer-tools' }, add, addPanel, subject, chooseRecipe, this.renderChannels(), start))
  }

  private renderChannels(): HTMLElement {
    const available = CHANNEL_KINDS.filter(kind => this.bridge.hasModality(kind) && this.channels?.[kind])
    const summary = available.length ? available.map(kind => channelLabel(kind)).join(' · ') : t('多模态通道')
    const trigger = button(t('查看多模态通道'), 'vs-channel-chip',
      el('i', { className: 'vs-channel-dot', 'data-ready': String(available.length > 0) }),
      el('span', null, summary), svgIcon('chevronDown', 11))
    const panel = el('div', { id: 'vs-home-channels', className: 'vs-home-popup', popover: 'auto' },
      el('small', null, t('多模态通道')))
    for (const kind of CHANNEL_KINDS) {
      const status = !this.bridge.ready ? t('等待宿主连接') : !this.bridge.hasModality(kind) ? t('未授权')
        : !this.channels ? t('状态未知') : this.channels[kind] ? t('已就绪') : t('未配置')
      panel.append(el('div', { className: 'vs-channel-row' }, channelLabel(kind), el('span', null, status)))
    }
    trigger.popoverTargetElement = panel
    return el('div', { className: 'vs-channel-control' }, trigger, panel)
  }

  private selectRecipe(recipe: StudioRecipePreset): void {
    this.selectedRecipeId = recipe.id
    this.render()
  }

  private renderRecipesSection(): HTMLElement {
    const toggle = button(t('选择配方模板'), 'vs-recipe-toggle',
      svgIcon(this.recipesExpanded ? 'chevronDown' : 'chevronRight', 11), t('选择配方模板'))
    toggle.id = 'vs-recipe-toggle'
    toggle.setAttribute('aria-expanded', String(this.recipesExpanded))
    toggle.onclick = () => {
      this.recipesExpanded = !this.recipesExpanded
      this.render()
    }
    const bar = el('div', { className: 'vs-library-bar' }, toggle)
    const section = el('section', { className: 'vs-recipes', 'aria-label': t('选择配方模板') }, bar)
    if (!this.recipesExpanded) return section
    const categoryOptions: Record<'all' | StudioRecipePreset['category'], string> = {
      all: t('全部'),
      talking: t(RECIPE_CATEGORIES.talking),
      knowledge: t(RECIPE_CATEGORIES.knowledge),
      live: t(RECIPE_CATEGORIES.live),
      drama: t(RECIPE_CATEGORIES.drama),
    }
    bar.append(segmented(t('配方分类'), categoryOptions, this.recipeCategory, value => {
      this.recipeCategory = value
      this.render()
    }))
    const grid = el('div', { className: 'vs-recipe-grid' })
    for (const recipe of STUDIO_RECIPES) {
      if (this.recipeCategory !== 'all' && recipe.category !== this.recipeCategory) continue
      const titleText = t(recipe.title)
      const categoryText = t(RECIPE_CATEGORIES[recipe.category])
      const summaryText = t(recipe.summary)
      const card = button(titleText, 'vs-recipe-card',
        el('span', { className: 'vs-recipe-head' },
          el('span', { className: 'vs-recipe-icon' }, svgIcon(recipe.icon, 17)),
          el('span', { className: 'vs-chip-copy' }, el('small', null, categoryText),
            el('span', null, titleText))),
        el('span', { className: 'vs-recipe-desc' }, summaryText))
      card.id = `vs-recipe-${recipe.id}`
      card.setAttribute('aria-pressed', String(recipe.id === this.selectedRecipeId))
      card.onclick = () => this.selectRecipe(recipe)
      grid.append(card)
    }
    section.append(grid)
    return section
  }

  private renderLibrarySection(): HTMLElement {
    const tabs = segmented(t('工作区列表'), { projects: t('项目'), subjects: t('主体与声纹库'), recipes: t('配方模板') },
      this.libraryTab, value => {
        this.libraryTab = value
        this.searchQuery = ''
        this.render()
      })
    const bar = el('div', { className: 'vs-library-bar' }, tabs)
    if (this.libraryTab === 'projects') {
      const attach = button(t('关联工作区'), 'vs-text-control', t('关联工作区'))
      attach.disabled = !this.bridge.hasWorkspaceSlots()
      attach.onclick = () => { void this.handleAttachWorkspaceSlot() }
      bar.append(attach)
    } else if (this.libraryTab === 'subjects') {
      const manage = button(t('选择主体与声纹'), 'vs-text-control', t('选择主体'))
      manage.onclick = () => this.openSubjectPickerModal()
      bar.append(manage)
    }
    const search = el('input', {
      type: 'search', id: 'vs-library-search', className: 'vs-input vs-library-search',
      placeholder: t('搜索'), 'aria-label': t('搜索当前列表'), value: this.searchQuery,
    })
    const results = el('div', { className: 'vs-project-table' })
    const refreshResults = () => {
      if (this.libraryTab === 'projects') this.renderProjectRows(results)
      else this.renderLibraryItems(results)
    }
    search.oninput = () => {
      this.searchQuery = search.value
      refreshResults()
    }
    bar.append(search)
    if (this.libraryTab === 'projects') {
      const starred = bindTooltip(button(t('只看收藏'), 'vs-icon-control vs-star', svgIcon('star', 13)), t('只看收藏'))
      starred.id = 'vs-favorite-filter'
      starred.setAttribute('aria-pressed', String(this.onlyStarred))
      starred.onclick = () => {
        this.onlyStarred = !this.onlyStarred
        starred.setAttribute('aria-pressed', String(this.onlyStarred))
        refreshResults()
      }
      bar.append(starred)
    }
    refreshResults()
    return el('section', { className: 'vs-library', 'aria-label': t('项目与工作区') }, bar, results)
  }

  private renderLibraryItems(container: HTMLElement): void {
    const isSubject = this.libraryTab === 'subjects'
    const q = this.searchQuery.trim().toLowerCase()
    const rows: HTMLElement[] = []
    const item = (id: string, title: string, summary: string, kind: string, icon: string, selected: boolean) => {
      const row = button(title, 'vs-catalog-row', el('span', { className: 'vs-recipe-icon' }, svgIcon(icon, 17)),
        el('span', { className: 'vs-catalog-copy' }, el('span', null, title), el('small', null, summary)),
        el('small', null, kind), selected ? svgIcon('check') : '')
      row.id = `vs-catalog-${id}`
      row.setAttribute('aria-pressed', String(selected))
      rows.push(row)
      return row
    }
    if (isSubject) {
      for (const sub of filterSubjectsByKind(this.subjects, 'all', q)) {
        const selected = this.selectedSubjectIds.includes(sub.id)
        const row = item(sub.id, sub.name, sub.summary ?? '', subjectKindLabel(sub.kind),
          sub.kind === 'voice' ? 'audioLines' : 'layers', selected)
        row.onclick = () => {
          this.selectedSubjectIds = selected ? this.selectedSubjectIds.filter(id => id !== sub.id) : [...this.selectedSubjectIds, sub.id]
          this.render()
        }
      }
    } else {
      for (const recipe of RECIPE_LIBRARY) {
        const titleText = t(recipe.title)
        const summaryText = t(recipe.summary)
        const kind = t(RECIPE_CATEGORIES[recipe.category])
        if (
          q
          && ![titleText, summaryText, kind, recipe.title, recipe.summary, RECIPE_CATEGORIES[recipe.category]].some(text =>
            text.toLowerCase().includes(q),
          )
        ) continue
        item(recipe.id, titleText, summaryText, kind, recipe.icon, this.selectedRecipeId === recipe.id)
          .onclick = () => this.selectRecipe(recipe)
      }
    }
    const empty = isSubject && !q ? t('暂无主体或声纹。关联含主体包的工作区后即可选择。') : t('没有匹配的结果。')
    container.replaceChildren(...(rows.length ? rows : [el('p', { className: 'vs-home-empty' }, empty)]))
  }

  private renderProjectRows(container: HTMLElement): void {
    const slots = this.workspaceSlots?.items ?? []
    const projects = new Map(this.projects.map(project => [project.projectId, project]))
    const slotMap = new Map(slots.map(slot => [slot.id, slot]))
    const ids = [...new Set([...projects.keys(), ...slotMap.keys()])]
      .sort((a, b) => (projects.get(b)?.updatedAt ?? 0) - (projects.get(a)?.updatedAt ?? 0))
    const header = el('div', { className: 'vs-project-header' }, el('span'), el('span', null, t('名称')),
      el('span', { className: 'vs-project-path' }, t('路径')), el('span', { className: 'vs-project-time' }, t('最近更新 ↓')))
    container.replaceChildren(header)
    let shown = 0
    const q = this.searchQuery.trim().toLowerCase()
    for (const id of ids) {
      const project = projects.get(id)
      const slot = slotMap.get(id)
      const title = project?.title || slot?.name || id
      const path = slot?.primaryPathLabel || slot?.pathSummary || (slot ? t('已关联工作区') : t('插件独立存储'))
      const favorite = this.starredIds.has(id)
      if ((this.onlyStarred && !favorite) || (q && ![title, path].some(str => str.toLowerCase().includes(q)))) continue
      shown++
      const stamp = project?.updatedAt
      const date = stamp ? new Date(stamp).toLocaleDateString(getVideoStudioLocale(), { month: 'short', day: 'numeric' }) : '—'
      const nameLine = el('span', { className: 'vs-project-title-line' }, el('span', null, title))
      if (slot) nameLine.append(el('small', { className: 'vs-project-origin' }, t('已关联')))
      const preview = el('span', { className: 'vs-track-thumb', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'))
      const open = button(project ? t('打开 {{title}}', { title }) : t('挂载并初始化 {{title}}', { title }), 'vs-project-open', preview,
        el('span', { className: 'vs-project-name' }, nameLine,
          el('small', null, project ? t('项目修订 {{revision}}', { revision: project.revision }) : t('待初始化'))),
        el('span', { className: 'vs-project-path mono' }, path), el('span', { className: 'vs-project-time' }, date))
      open.onclick = () => {
        if (project) void this.callbacks.onOpenProject(id, slot).catch(error => this.callbacks.onToast(String(error)))
        else if (slot) void this.handleSubmitCreate(slot)
      }
      const starLabel = favorite ? t('取消收藏') : t('收藏项目')
      const star = bindTooltip(button(starLabel, 'vs-icon-control vs-star', svgIcon('star', 13)), starLabel)
      star.id = `vs-project-star-${id}`
      star.setAttribute('aria-pressed', String(favorite))
      star.onclick = () => {
        if (favorite) this.starredIds.delete(id)
        else this.starredIds.add(id)
        this.saveStars()
        this.render()
      }
      container.append(el('div', { className: 'vs-project-row' }, open, star))
    }
    if (!shown) container.append(el('p', { className: 'vs-home-empty' },
      ids.length ? t('没有符合筛选条件的项目。') : t('暂无项目。输入剪辑需求开始制作，或关联已有工作区。')))
    const create = button(t('新建工作区'), 'vs-text-control', t('新建工作区'))
    create.disabled = !this.bridge.hasWorkspaceSlots()
    create.onclick = () => { void this.handleCreateWorkspaceSlot() }
    container.append(el('div', { className: 'vs-table-foot' }, t('{{count}} 个项目', { count: ids.length }), create))
  }

  render(): void {
    const active = document.activeElement
    const focusId = active instanceof HTMLElement && this.root.contains(active) ? active.id : ''
    const popupId = this.root.querySelector(':popover-open')?.id
    const selection = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
      ? [active.selectionStart, active.selectionEnd] as const : null
    this.root.replaceChildren(el('div', { className: 'vs-home-container' },
      el('h1', { className: 'vs-hero-heading' }, t('这次剪什么？')),
      this.renderHeroCard(), this.renderRecipesSection(), this.renderLibrarySection()))
    if (popupId) document.getElementById(popupId)?.showPopover()
    const next = focusId ? document.getElementById(focusId) : null
    next?.focus({ preventScroll: true })
    if (selection && (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement)) {
      next.setSelectionRange(...selection)
    }
  }
}
