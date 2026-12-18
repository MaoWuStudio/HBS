// SPDX-License-Identifier: MPL-2.0
import type { StudioBridge } from './bridge'
import { el, svgIcon } from './dom'
import type { StudioProjectItem } from './types'

export interface ProjectCanvasActions {
  onCloseProject: () => void
  onToast: (message: string) => void
}

export class ProjectCanvasView {
  readonly root: HTMLElement
  private project: StudioProjectItem | null = null
  private panelOpen = true

  constructor(
    private readonly bridge: StudioBridge,
    private readonly actions: ProjectCanvasActions,
  ) {
    this.root = el('div', { className: 'hbs-view-pane', 'data-view': 'project', hidden: true })
  }

  getProject(): StudioProjectItem | null {
    return this.project
  }

  openProject(project: StudioProjectItem, panelOpen = true): void {
    this.project = project
    this.panelOpen = panelOpen
    this.render()
  }

  syncProject(project: StudioProjectItem, panelOpen: boolean): void {
    this.project = project
    this.panelOpen = panelOpen
    this.render()
  }

  clear(): void {
    this.project = null
    this.root.replaceChildren()
  }

  render(): void {
    if (!this.project) {
      this.root.replaceChildren()
      return
    }
    const project = this.project

    const backBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-icon-xs',
        'data-action': 'close-project',
        title: '返回工坊',
        'aria-label': '返回工坊',
      },
      svgIcon('chevronLeft', 13),
    )
    backBtn.onclick = () => this.actions.onCloseProject()

    const leftIsland = el(
      'div',
      { className: 'floating-island island-top-left' },
      backBtn,
    )

    const settingsBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-icon-xs',
        'data-action': 'edit-active-project-workspace',
        'aria-label': '工作区设置',
        title: '工作区设置',
      },
      svgIcon('sliders', 13),
    )
    settingsBtn.onclick = async () => {
      try {
        await this.bridge.workspaceSlots({ type: 'edit', id: project.id })
      } catch (err) {
        this.actions.onToast(err instanceof Error ? err.message : '打开工作区设置失败。')
      }
    }

    const panelToggleLabel = this.panelOpen ? '收起协作侧栏' : '展开协作侧栏'
    const panelBtn = el(
      'button',
      {
        type: 'button',
        className: this.panelOpen ? 'btn btn-icon-xs is-active' : 'btn btn-icon-xs',
        'data-action': 'toggle-project-panel',
        'aria-pressed': String(this.panelOpen),
        'aria-label': panelToggleLabel,
        title: panelToggleLabel,
      },
      svgIcon('sidebarRight', 13),
    )
    panelBtn.onclick = async () => {
      try {
        const snapshot = await this.bridge.workspaceSlots<{ panelOpen?: boolean }>({ type: 'toggle-panel' })
        if (typeof snapshot?.panelOpen === 'boolean') {
          this.panelOpen = snapshot.panelOpen
          this.render()
        }
      } catch (err) {
        this.actions.onToast(err instanceof Error ? err.message : '切换协作侧栏失败。')
      }
    }

    const rightIsland = el(
      'div',
      { className: 'floating-island island-top-right' },
      settingsBtn,
      panelBtn,
    )

    const canvas = el('div', {
      className: 'project-empty-canvas',
      'data-role': 'project-empty-canvas',
    })

    this.root.replaceChildren(leftIsland, rightIsland, canvas)
  }
}
