// SPDX-License-Identifier: MPL-2.0
import type { StudioBridge } from './bridge'
import { el } from './dom'
import { StageView } from './stageView'
import type { LibraryInfo } from './types'

export interface StudioViewActions {
  onBackToHub: (targetTab: 'library' | 'studio') => void
  onExitWork: () => void
  onToast: (message: string) => void
}

export class StudioView {
  readonly root: HTMLElement
  private readonly stageView: StageView
  private worldId: string | null = null
  private info: LibraryInfo = { templates: [], worlds: [], activeWorldId: null, quickActions: [] }

  constructor(
    bridge: StudioBridge,
    private readonly actions: StudioViewActions,
  ) {
    this.root = el('div', { className: 'hbs-view-pane', 'data-view': 'work', hidden: true })
    this.stageView = new StageView(bridge, {
      onBackToPortal: () => this.actions.onBackToHub('library'),
      onExitWork: () => this.actions.onExitWork(),
      onMutated: async () => undefined,
      onToast: msg => this.actions.onToast(msg),
    })
    this.root.append(this.stageView.root)
  }

  getWorldId(): string | null {
    return this.worldId
  }

  closeWorld(): void {
    this.worldId = null
    this.stageView.reset()
  }

  updateLibrary(info: LibraryInfo): void {
    this.info = info
    if (this.worldId) {
      const world = info.worlds.find(w => w.id === this.worldId)
      if (world) {
        this.stageView.setHeaderOptions({ title: world.title })
      }
    }
  }

  async openWorld(worldId: string, info: LibraryInfo): Promise<void> {
    this.worldId = worldId
    this.info = info
    const title = info.worlds.find(w => w.id === worldId)?.title ?? '未命名作品'
    await this.stageView.openWorld(worldId, { title })
  }

  async reloadAll(): Promise<void> {
    if (!this.worldId) return
    await this.stageView.reload()
  }
}
