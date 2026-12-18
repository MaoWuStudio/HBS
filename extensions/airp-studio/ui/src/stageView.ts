// SPDX-License-Identifier: MPL-2.0
import type { StudioBridge } from './bridge'
import { DeviceDock } from './deviceDock'
import { el, formatTime, formatWorldClock, openAnchoredMenu, openModalDialog, svgIcon } from './dom'
import type { CheckpointRow, StageSnapshot, WorldMapData } from './types'

export interface StageViewCallbacks {
  onBackToPortal: () => void
  onExitWork: () => void
  onMutated: () => Promise<void>
  onToast: (message: string) => void
}

export interface StageHeaderOptions {
  title: string
  skipTitle?: boolean
}

export class StageView {
  readonly root: HTMLElement
  private worldId: string | null = null
  private screen: 'title' | 'play' = 'title'
  private snapshot: StageSnapshot | null = null
  private mapData: WorldMapData = { nodes: [], edges: [] }
  private intentKind: 'say' | 'act' = 'say'
  private pendingMode = false
  private selectedObjectName: string | null = null
  private composerText = ''
  private headerOpts: StageHeaderOptions = {
    title: '舞台',
  }
  private readonly deviceDock: DeviceDock

  constructor(
    private readonly bridge: StudioBridge,
    private readonly callbacks: StageViewCallbacks,
  ) {
    this.root = el('div', { className: 'stage-shell', 'data-view': 'stage' })
    this.deviceDock = new DeviceDock(bridge, {
      onWorldMutated: async () => {
        await this.reload()
        await this.callbacks.onMutated()
      },
      onToast: msg => this.callbacks.onToast(msg),
    })
  }

  getWorldId(): string | null {
    return this.worldId
  }

  setHeaderOptions(opts: StageHeaderOptions): void {
    this.headerOpts = opts
    if (this.worldId) this.render()
  }

  reset(): void {
    this.worldId = null
    this.screen = 'title'
    this.snapshot = null
    this.mapData = { nodes: [], edges: [] }
    this.composerText = ''
    this.selectedObjectName = null
    this.deviceDock.setMode('minimized')
    this.root.replaceChildren()
  }

  async openWorld(worldId: string, opts: StageHeaderOptions): Promise<void> {
    const changed = this.worldId !== worldId
    this.worldId = worldId
    this.headerOpts = opts
    if (changed) {
      this.screen = opts.skipTitle ? 'play' : 'title'
      this.composerText = ''
      this.selectedObjectName = null
      this.deviceDock.setMode('minimized')
    } else if (opts.skipTitle) {
      this.screen = 'play'
    }
    await this.reload()
  }

  async reload(): Promise<void> {
    if (!this.worldId) return
    const worldId = this.worldId
    try {
      const [snap, map] = await Promise.all([
        this.bridge.stage<StageSnapshot>('snapshot', worldId),
        this.bridge.stage<WorldMapData>('map', worldId),
      ])
      if (this.worldId !== worldId) return
      this.snapshot = snap
      this.mapData = map ?? { nodes: [], edges: [] }
      this.deviceDock.update(worldId, snap.devices ?? [])
      this.render()
    } catch (err) {
      this.callbacks.onToast(err instanceof Error ? err.message : '载入舞台失败。')
    }
  }

  private async submitIntent(): Promise<void> {
    if (!this.worldId) return
    const text = this.composerText.trim()
    if (!text) return
    const payload: Record<string, unknown> = {
      kind: this.intentKind,
      text,
      ...(this.selectedObjectName ? { object: this.selectedObjectName, effect: 'use' } : {}),
    }
    try {
      this.composerText = ''
      if (this.pendingMode) {
        await this.bridge.stage('declareIntent', this.worldId, payload)
        this.callbacks.onToast('已声明意图，点击「统一结算」后同步结算。')
      } else {
        await this.bridge.stage('act', this.worldId, payload)
      }
      await this.reload()
      await this.callbacks.onMutated()
    } catch (err) {
      this.callbacks.onToast(err instanceof Error ? err.message : '提交动作失败。')
    }
  }

  private openEditLineDialog(messageId: string, currentText: string): void {
    if (!this.worldId) return
    const worldId = this.worldId
    const area = el('textarea', { className: 'field-textarea', rows: 4 })
    area.value = currentText
    const cancel = el('button', { type: 'button', className: 'btn btn-ghost' }, '取消')
    const save = el('button', { type: 'button', className: 'btn btn-primary' }, '保存修改')
    const dlg = openModalDialog({
      title: '编辑叙事内容',
      body: [area],
      actions: [cancel, save],
    })
    cancel.onclick = () => dlg.close()
    save.onclick = async () => {
      const next = area.value.trim()
      if (!next) return
      try {
        await this.bridge.stage('edit', worldId, { messageId, text: next })
        dlg.close()
        await this.reload()
        await this.callbacks.onMutated()
      } catch (err) {
        this.callbacks.onToast(err instanceof Error ? err.message : '修改失败。')
      }
    }
  }

  private async openSavesDialog(allowCreate: boolean): Promise<void> {
    if (!this.worldId) return
    const worldId = this.worldId
    let rows: CheckpointRow[] = []
    try {
      const raw = await this.bridge.library<CheckpointRow[]>('listCheckpoints', { worldId })
      rows = (Array.isArray(raw) ? raw : []).filter(cp => !cp.slot.startsWith('__'))
    } catch {
      rows = []
    }

    const listEl = el('div', { style: 'display:flex;flex-direction:column;gap:8px;' })
    const renderRows = (items: CheckpointRow[], dlg: HTMLDialogElement) => {
      listEl.replaceChildren()
      if (!items.length) {
        listEl.append(el('div', { className: 'muted', style: 'padding:16px 0;text-align:center;font-size:12px;' }, '暂无存档记录。'))
        return
      }
      for (const cp of items) {
        const loadBtn = el('button', { type: 'button', className: 'btn btn-soft btn-xs' }, '读取')
        loadBtn.onclick = async () => {
          try {
            await this.bridge.library('restoreSaveCheckpoint', { worldId, slot: cp.slot })
            dlg.close()
            this.screen = 'play'
            this.callbacks.onToast(`已读取存档「${cp.slot}」。`)
            await this.reload()
            await this.callbacks.onMutated()
          } catch (err) {
            this.callbacks.onToast(err instanceof Error ? err.message : '读取存档失败。')
          }
        }
        listEl.append(
          el('div', { className: 'list-row' },
            svgIcon('save', 14),
            el('div', { style: 'flex:1;min-width:0;' },
              el('div', { style: 'font-weight:500;font-size:12.5px;' }, cp.slot),
              el('div', { className: 'muted', style: 'font-size:11px;' }, formatTime(cp.at)),
            ),
            loadBtn,
          ),
        )
      }
    }

    const bodyNodes: HTMLElement[] = []
    const slotInput = el('input', { className: 'field-input', placeholder: '输入存档名称（留空按时间命名）', 'aria-label': '存档名称' })
    const createBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm' }, svgIcon('save', 13), '保存进度')
    if (allowCreate) {
      bodyNodes.push(el('div', { style: 'display:flex;gap:8px;align-items:center;' }, slotInput, createBtn))
    }
    bodyNodes.push(listEl)

    const closeBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, '关闭')
    const dlg = openModalDialog({
      title: allowCreate ? '存档与读取' : '读取存档',
      body: bodyNodes,
      actions: [closeBtn],
    })
    closeBtn.onclick = () => dlg.close()
    renderRows(rows, dlg)

    createBtn.onclick = async () => {
      const slot = slotInput.value.trim() || ('save-' + new Date().toISOString().slice(11, 19).replaceAll(':', ''))
      try {
        await this.bridge.library('createSaveCheckpoint', { worldId, slot })
        slotInput.value = ''
        this.callbacks.onToast(`已保存进度「${slot}」。`)
        const raw = await this.bridge.library<CheckpointRow[]>('listCheckpoints', { worldId })
        rows = (Array.isArray(raw) ? raw : []).filter(cp => !cp.slot.startsWith('__'))
        renderRows(rows, dlg)
      } catch (err) {
        this.callbacks.onToast(err instanceof Error ? err.message : '保存失败。')
      }
    }
  }

  private openSettingsDialog(): void {
    const closeBtn = el('button', { type: 'button', className: 'btn btn-primary' }, '完成')
    const snap = this.snapshot
    const dlg = openModalDialog({
      title: '运行设置',
      body: [
        el('div', { className: 'list-row' },
          el('span', { style: 'flex:1;' }, '当前时间'),
          el('span', { className: 'muted' }, formatWorldClock(snap?.clock)),
        ),
        el('div', { className: 'list-row' },
          el('span', { style: 'flex:1;' }, '当前场景'),
          el('span', { className: 'muted' }, snap?.node?.name ?? '未定位'),
        ),
      ],
      actions: [closeBtn],
    })
    closeBtn.onclick = () => dlg.close()
  }

  private renderTitleScreen(): HTMLElement {
    const snap = this.snapshot
    const hasProgress = (snap?.lines?.length ?? 0) > 0

    const backBtn = el(
      'button',
      { type: 'button', className: 'btn btn-ghost btn-xs', 'aria-label': '暂离回仓库' },
      svgIcon('chevronLeft', 13),
      '暂离',
    )
    backBtn.onclick = () => this.callbacks.onBackToPortal()

    const topCloseBtn = el(
      'button',
      { type: 'button', className: 'btn btn-ghost btn-xs', 'aria-label': '关闭运行' },
      svgIcon('close', 12),
      '关闭',
    )
    topCloseBtn.onclick = () => this.callbacks.onExitWork()

    const enterBtn = el(
      'button',
      { type: 'button', className: 'btn btn-primary btn-lg', 'data-action': 'enter-stage-play', style: 'width:100%;' },
      svgIcon('play', 14, true),
      hasProgress ? '继续' : '开始',
    )
    enterBtn.onclick = () => {
      this.screen = 'play'
      this.render()
    }

    const loadBtn = el(
      'button',
      { type: 'button', className: 'btn btn-secondary', 'data-action': 'open-stage-saves', style: 'width:100%;' },
      svgIcon('save', 14),
      '读取存档',
    )
    loadBtn.onclick = () => void this.openSavesDialog(false)

    const settingsBtn = el(
      'button',
      { type: 'button', className: 'btn btn-secondary', style: 'width:100%;' },
      svgIcon('settings', 14),
      '设置',
    )
    settingsBtn.onclick = () => this.openSettingsDialog()

    const exitBtn = el(
      'button',
      { type: 'button', className: 'btn btn-ghost', 'data-action': 'exit-work', style: 'width:100%;' },
      svgIcon('stop', 13),
      '退出',
    )
    exitBtn.onclick = () => this.callbacks.onExitWork()

    return el(
      'div',
      { className: 'stage-title-screen', 'data-stage-screen': 'title' },
      el('div', { className: 'floating-island island-top-left' }, backBtn),
      el('div', { className: 'floating-island island-top-right' }, topCloseBtn),
      el('div', { className: 'stage-title-card' },
        el('h1', { className: 'stage-title-heading' }, this.headerOpts.title),
        el('div', { className: 'stage-title-actions' }, enterBtn, loadBtn, settingsBtn, exitBtn),
      ),
    )
  }

  private renderFloatingIslands(): HTMLElement[] {
    const snap = this.snapshot
    const islands: HTMLElement[] = []

    const left = el('div', { className: 'floating-island island-top-left' })
    const menuBtn = el(
      'button',
      { type: 'button', className: 'btn btn-ghost btn-xs', 'data-action': 'open-stage-menu', 'aria-haspopup': 'menu', 'aria-label': '系统菜单' },
      svgIcon('menu', 13),
      '菜单',
    )
    menuBtn.onclick = () => {
      openAnchoredMenu({
        anchor: menuBtn,
        ariaLabel: '运行菜单',
        items: [
          { label: '保存进度', icon: 'save', onSelect: () => void this.openSavesDialog(true) },
          { label: '读取存档', icon: 'hardDrive', onSelect: () => void this.openSavesDialog(false) },
          { label: '设置', icon: 'settings', onSelect: () => this.openSettingsDialog() },
          { label: '返回首页', icon: 'home', onSelect: () => { this.screen = 'title'; this.render() } },
          { divider: true },
          { label: '暂离回仓库', icon: 'chevronLeft', onSelect: () => this.callbacks.onBackToPortal() },
          { label: '退出并关闭', icon: 'stop', danger: true, onSelect: () => this.callbacks.onExitWork() },
        ],
      })
    }

    left.append(
      menuBtn,
      el('span', { className: 'island-sep' }),
      el('span', { style: 'padding:0 6px;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;font-size:12px;' }, this.headerOpts.title),
    )
    islands.push(left)

    const right = el('div', { className: 'floating-island island-top-right' })
    const clockBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs', title: '推进 15 分钟' }, svgIcon('clock', 12), formatWorldClock(snap?.clock))
    clockBtn.onclick = async () => {
      if (!this.worldId) return
      await this.bridge.stage('advanceClock', this.worldId, { milliseconds: 15 * 60 * 1000 })
      await this.reload()
      await this.callbacks.onMutated()
    }
    right.append(clockBtn)

    const devCount = (snap?.devices ?? []).length
    if (devCount > 0) {
      const phoneBtn = el(
        'button',
        {
          type: 'button',
          className: this.deviceDock.getMode() !== 'minimized' ? 'btn btn-soft btn-xs' : 'btn btn-ghost btn-xs',
          'data-action': 'open-device-dock',
          title: '随身设备',
          'aria-label': '切换随身设备',
        },
        svgIcon('smartphone', 12),
        `设备 (${devCount})`,
      )
      phoneBtn.onclick = () => {
        this.deviceDock.toggleOpen()
        this.render()
      }
      right.append(el('span', { className: 'island-sep' }), phoneBtn)
    }

    const exitBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs', 'data-action': 'exit-work', title: '退出并关闭', 'aria-label': '退出并关闭' }, svgIcon('close', 12), '退出')
    exitBtn.onclick = () => this.callbacks.onExitWork()
    right.append(el('span', { className: 'island-sep' }), exitBtn)

    islands.push(right)
    return islands
  }

  private renderNarrativePane(): HTMLElement {
    const snap = this.snapshot
    const col = el('div', { className: 'stage-main-col' })
    const scroll = el('div', { className: 'stage-narrative-scroll' })
    const inner = el('div', { className: 'stage-narrative-inner' })

    if (!snap) {
      inner.append(el('div', { className: 'empty-state' }, '正在载入场景…'))
      scroll.append(inner)
      col.append(scroll)
      return col
    }

    if (snap.position?.inTransit) {
      const pct = Math.round(Math.max(0, Math.min(1, Number(snap.position.progress ?? 0))) * 100)
      const destName = this.mapData.nodes.find(n => n.id === snap.position?.destination)?.name ?? snap.position.destination ?? '目的地'
      const arriveBtn = el('button', { type: 'button', className: 'btn btn-primary btn-xs' }, '推进时间抵达')
      arriveBtn.onclick = async () => {
        if (!this.worldId) return
        const remain = Math.max(60_000, Number(snap.position?.etaMs ?? 600_000) + 1000)
        await this.bridge.stage('advanceClock', this.worldId, { milliseconds: remain })
        await this.reload()
        await this.callbacks.onMutated()
      }
      inner.append(
        el('div', { className: 'stage-transit-banner' },
          svgIcon('compass', 15),
          el('span', { style: 'font-size:12.5px;font-weight:500;' }, `正在前往「${destName}」(${pct}%)`),
          el('div', { className: 'stage-progress-track' }, el('div', { className: 'stage-progress-fill', style: `width:${pct}%;` })),
          arriveBtn,
        ),
      )
    }

    const present = snap.present ?? []
    const affordances = snap.affordances ?? []
    const observations = snap.observations ?? []

    const actorsRow = el('div', { className: 'stage-chips-row' })
    for (const p of present) {
      const isSelf = p.id === (snap.actor ?? 'self')
      const chip = el('button', { type: 'button', className: 'stage-entity-chip', title: isSelf ? '当前角色' : '点击互动或绑定' },
        svgIcon('user', 11),
        p.nickname + (isSelf ? '（我）' : ''),
      )
      chip.onclick = async () => {
        if (!isSelf && this.worldId) {
          await this.bridge.stage('requestTurn', this.worldId, { target: p.id })
          this.callbacks.onToast(`已提醒「${p.nickname}」留意当前现场。`)
          await this.callbacks.onMutated()
        }
      }
      actorsRow.append(chip)
    }

    const objectsRow = el('div', { className: 'stage-chips-row' })
    for (const objName of affordances) {
      const holder = snap.objectStates?.[objName]?.holder
      const selected = this.selectedObjectName === objName
      const chip = el(
        'button',
        {
          type: 'button',
          className: selected ? 'pill pill-accent' : 'pill',
          'aria-pressed': String(selected),
        },
        objName + (holder ? `（${holder} 持有）` : ''),
      )
      chip.onclick = () => {
        this.selectedObjectName = selected ? null : objName
        this.intentKind = 'act'
        this.render()
      }
      objectsRow.append(chip)
    }

    inner.append(
      el('section', { className: 'stage-scene-card' },
        el('div', { className: 'stage-scene-head' },
          el('div', { style: 'display:flex;align-items:center;gap:8px;' },
            svgIcon('mapPin', 15),
            el('span', { className: 'stage-scene-title' }, snap.node?.name ?? '当前场景'),
            snap.clock?.light ? el('span', { className: 'pill' }, snap.clock.light) : null,
          ),
        ),
        present.length ? el('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, el('span', { className: 'muted', style: 'font-size:11px;' }, '在场：'), actorsRow) : null,
        affordances.length ? el('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, el('span', { className: 'muted', style: 'font-size:11px;' }, '物件：'), objectsRow) : null,
        observations.length
          ? el('div', { style: 'display:flex;flex-direction:column;gap:4px;padding-top:4px;border-top:1px solid var(--border-subtle);' },
              ...observations.map(obs => el('div', { style: 'font-size:12px;color:var(--text-secondary);' }, obs)),
            )
          : null,
      ),
    )

    const lines = snap.lines ?? []
    const feed = el('div', { className: 'stage-feed' })
    if (!lines.length) {
      feed.append(
        el('div', { className: 'stage-scene-card muted', style: 'font-size:12.5px;text-align:center;padding:24px 16px;' },
          '在下方输入发言或行动。'),
      )
    } else {
      for (const line of lines) {
        const isSelf = line.actor === (snap.actor ?? 'self')
        const actorName = present.find(p => p.id === line.actor)?.nickname ?? line.actor
        const actions = el('div', { className: 'narrative-actions' })
        if (isSelf) {
          const editBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, '编辑')
          editBtn.onclick = () => this.openEditLineDialog(line.id, line.text)
          const rewindBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, '回退')
          rewindBtn.onclick = async () => {
            if (!this.worldId) return
            await this.bridge.stage('rewind', this.worldId, { messageId: line.id })
            await this.reload()
            await this.callbacks.onMutated()
          }
          actions.append(editBtn, rewindBtn)
        } else {
          const swipeBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, '重掷')
          swipeBtn.onclick = async () => {
            if (!this.worldId) return
            await this.bridge.stage('swipe', this.worldId, { messageId: line.id })
            await this.reload()
            await this.callbacks.onMutated()
          }
          actions.append(swipeBtn)
        }

        feed.append(
          el('article', { className: isSelf ? 'narrative-card is-self' : 'narrative-card' },
            el('div', { className: 'narrative-card-head' },
              el('span', null, `${actorName} · ${line.kind === 'act' ? '行动' : '发言'}`),
              actions,
            ),
            el('div', { className: 'narrative-card-text' }, line.text),
          ),
        )
      }
    }
    inner.append(feed)
    scroll.append(inner)

    const suggestRow = el('div', { className: 'stage-suggest-row' })
    const neighbors = this.mapData.edges
      .filter(e => e.src === snap.node?.id || e.dst === snap.node?.id)
      .map(e => (e.src === snap.node?.id ? e.dst : e.src))
      .slice(0, 3)
    for (const nid of neighbors) {
      const target = this.mapData.nodes.find(n => n.id === nid)
      if (!target) continue
      const moveChip = el('button', { type: 'button', className: 'suggest-chip' }, `前往 ${target.name}`)
      moveChip.onclick = async () => {
        if (!this.worldId) return
        await this.bridge.stage('move', this.worldId, { destination: target.id })
        this.callbacks.onToast(`已出发前往「${target.name}」。`)
        await this.reload()
        await this.callbacks.onMutated()
      }
      suggestRow.append(moveChip)
    }
    if (affordances[0]) {
      const objChip = el('button', { type: 'button', className: 'suggest-chip' }, `查看 ${affordances[0]}`)
      objChip.onclick = () => {
        this.intentKind = 'act'
        this.selectedObjectName = affordances[0]
        this.composerText = `查看「${affordances[0]}」。`
        this.render()
      }
      suggestRow.append(objChip)
    }

    const kindSeg = el('div', { className: 'seg-group' })
    for (const [k, label] of [['say', '发言'], ['act', '行动']] as const) {
      const b = el('button', { type: 'button', className: 'seg-btn', style: 'height:22px;font-size:11px;', 'aria-pressed': String(this.intentKind === k) }, label)
      b.onclick = () => { this.intentKind = k; this.render() }
      kindSeg.append(b)
    }

    const pendingBtn = el(
      'button',
      { type: 'button', className: this.pendingMode ? 'btn btn-soft btn-xs' : 'btn btn-ghost btn-xs', 'aria-pressed': String(this.pendingMode) },
      this.pendingMode ? '预声明：开' : '预声明意图',
    )
    pendingBtn.onclick = () => { this.pendingMode = !this.pendingMode; this.render() }

    const settleBtn = this.pendingMode
      ? el('button', { type: 'button', className: 'btn btn-secondary btn-xs' }, '统一结算')
      : null
    if (settleBtn) {
      settleBtn.onclick = async () => {
        if (!this.worldId) return
        try {
          await this.bridge.stage('settle', this.worldId, {})
          await this.reload()
          await this.callbacks.onMutated()
        } catch (err) {
          this.callbacks.onToast(err instanceof Error ? err.message : '当前没有待结算意图。')
        }
      }
    }

    const input = el('textarea', {
      className: 'composer-input',
      placeholder: this.intentKind === 'say' ? '输入发言内容…（Enter 发送，Shift+Enter 换行）' : '描述行动内容…',
      'aria-label': '现场输入',
    })
    input.value = this.composerText
    input.oninput = () => { this.composerText = input.value }
    input.onkeydown = e => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        void this.submitIntent()
      }
    }

    const sendBtn = el('button', { type: 'button', className: 'send-circle', 'aria-label': '发送' }, svgIcon('arrowUp', 14))
    sendBtn.onclick = () => void this.submitIntent()

    const composerDock = el(
      'div',
      { className: 'stage-composer-dock' },
      el('div', { className: 'stage-composer-shell' },
        suggestRow.childNodes.length ? suggestRow : null,
        this.selectedObjectName
          ? el('div', { className: 'chip-bar' },
              el('span', { className: 'ctx-chip' }, `物件：${this.selectedObjectName}`,
                (() => {
                  const rm = el('button', { type: 'button', 'aria-label': '取消关联物件' }, svgIcon('close', 11))
                  rm.onclick = () => { this.selectedObjectName = null; this.render() }
                  return rm
                })(),
              ),
            )
          : null,
        input,
        el('div', { className: 'composer-foot' },
          el('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, kindSeg, pendingBtn, settleBtn),
          sendBtn,
        ),
      ),
    )

    col.append(scroll, composerDock)
    return col
  }

  render(): void {
    if (this.screen === 'title') {
      this.deviceDock.setMode('minimized')
      this.root.replaceChildren(this.renderTitleScreen())
      return
    }

    const islands = this.renderFloatingIslands()
    const body = this.renderNarrativePane()
    const stageMain = el('div', { className: 'stage-main-col' }, ...islands, body)

    if (!this.deviceDock.root.hidden && this.deviceDock.getMode() === 'docked') {
      this.root.replaceChildren(stageMain, this.deviceDock.root)
    } else {
      stageMain.append(this.deviceDock.root)
      this.root.replaceChildren(stageMain)
    }
  }
}
