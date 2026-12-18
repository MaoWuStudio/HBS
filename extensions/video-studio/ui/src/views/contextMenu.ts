// SPDX-License-Identifier: MPL-2.0
import { el, hideTooltipNow } from '../dom.ts'
import { t } from '../i18n.ts'

export type ContextMenuDomain =
  | 'pool'
  | 'words'
  | 'board'
  | 'boardGen'
  | 'boardSlot'
  | 'layer'
  | 'clip'
  | 'seam'
  | 'ruler'
  | 'blank'

export interface ContextMenuItemDef {
  readonly id: string
  readonly label: string
  readonly shortcut?: string
  readonly kind?: 'default' | 'ai' | 'danger'
  readonly disabled?: boolean
  readonly dividerBefore?: boolean
  readonly onSelect: () => void
}

export interface ContextMenuOpenRequest {
  readonly domain: ContextMenuDomain
  readonly clientX: number
  readonly clientY: number
  readonly heading?: string
  readonly items: readonly ContextMenuItemDef[]
}

export class StudioContextMenu {
  private readonly anchorEl: HTMLSpanElement
  private readonly popoverEl: HTMLDivElement
  private isOpen = false

  constructor() {
    this.anchorEl = el('span', { className: 'vs-menu-anchor', 'aria-hidden': 'true' })
    this.popoverEl = el('div', {
      id: 'vs-root-context-menu',
      className: 'vs-ctx-menu',
      popover: 'auto',
      role: 'menu',
      'aria-label': t('上下文操作菜单'),
    })
    document.body.append(this.anchorEl, this.popoverEl)

    this.popoverEl.addEventListener('toggle', event => {
      const next = (event as ToggleEvent).newState
      this.isOpen = next === 'open'
      if (this.isOpen) {
        const firstBtn = this.popoverEl.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
        firstBtn?.focus()
      }
    })

    this.popoverEl.addEventListener('keydown', event => {
      const buttons = [...this.popoverEl.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')]
      if (!buttons.length) return
      const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        buttons[(idx + 1 + buttons.length) % buttons.length]?.focus()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        buttons[(idx - 1 + buttons.length) % buttons.length]?.focus()
      } else if (event.key === 'Home') {
        event.preventDefault()
        buttons[0]?.focus()
      } else if (event.key === 'End') {
        event.preventDefault()
        buttons[buttons.length - 1]?.focus()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        this.close()
      }
    })

    document.addEventListener('pointerdown', event => {
      if (!this.isOpen) return
      if (!this.popoverEl.contains(event.target as Node)) {
        this.close()
      }
    })
  }

  open(request: ContextMenuOpenRequest): void {
    if (!request.items.length) return
    hideTooltipNow()
    this.popoverEl.setAttribute('aria-label', t('上下文操作菜单'))
    this.popoverEl.replaceChildren()
    this.popoverEl.dataset.domain = request.domain

    if (request.heading) {
      this.popoverEl.append(el('div', { className: 'vs-ctx-head' }, request.heading))
    }

    for (const item of request.items) {
      if (item.dividerBefore) {
        this.popoverEl.append(el('div', { className: 'vs-ctx-divider', role: 'separator' }))
      }
      const btn = el(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          className: `vs-ctx-item${item.kind === 'danger' ? ' is-danger' : item.kind === 'ai' ? ' is-ai' : ''}`,
          disabled: Boolean(item.disabled),
        },
        el('span', { className: 'vs-ctx-label' }, item.label),
        item.shortcut ? el('span', { className: 'vs-ctx-kbd mono' }, item.shortcut) : null,
      )
      btn.onclick = () => {
        this.close()
        item.onSelect()
      }
      this.popoverEl.append(btn)
    }

    this.anchorEl.style.left = `${Math.round(request.clientX)}px`
    this.anchorEl.style.top = `${Math.round(request.clientY)}px`

    // Show via native Popover API with source anchor when available, and apply JS overflow flip fallback.
    if (typeof this.popoverEl.showPopover === 'function') {
      try {
        if (this.popoverEl.matches(':popover-open')) this.popoverEl.hidePopover()
        ;(this.popoverEl as HTMLElement & { showPopover(opts?: { source?: HTMLElement }): void }).showPopover({
          source: this.anchorEl,
        })
      } catch {
        this.popoverEl.hidden = false
      }
    } else {
      this.popoverEl.hidden = false
    }
    this.isOpen = true

    if (!CSS.supports('position-area: block-end')) {
      this.positionFallback(request.clientX, request.clientY)
    } else {
      // Ensure viewport clamping even if anchor positioning places near edge
      requestAnimationFrame(() => {
        const rect = this.popoverEl.getBoundingClientRect()
        if (rect.right > window.innerWidth - 8 || rect.bottom > window.innerHeight - 8 || rect.left < 8 || rect.top < 8) {
          this.positionFallback(request.clientX, request.clientY)
        }
      })
    }
  }

  private positionFallback(clientX: number, clientY: number): void {
    const rect = this.popoverEl.getBoundingClientRect()
    const w = rect.width || 210
    const h = rect.height || 180
    const left = clientX + w > window.innerWidth - 8 ? Math.max(8, clientX - w) : Math.max(8, clientX)
    const top = clientY + h > window.innerHeight - 8 ? Math.max(8, clientY - h) : Math.max(8, clientY)
    this.popoverEl.style.position = 'fixed'
    this.popoverEl.style.inset = 'auto'
    this.popoverEl.style.margin = '0'
    this.popoverEl.style.left = `${Math.round(left)}px`
    this.popoverEl.style.top = `${Math.round(top)}px`
  }

  close(): void {
    if (!this.isOpen) return
    this.isOpen = false
    if (typeof this.popoverEl.hidePopover === 'function') {
      try {
        if (this.popoverEl.matches(':popover-open')) this.popoverEl.hidePopover()
      } catch {
        this.popoverEl.hidden = true
      }
    } else {
      this.popoverEl.hidden = true
    }
  }

  refreshLocale(): void {
    this.popoverEl.setAttribute('aria-label', t('上下文操作菜单'))
  }

  destroy(): void {
    this.close()
    this.anchorEl.remove()
    this.popoverEl.remove()
  }
}

export function buildDomainMenuLabels(domain: ContextMenuDomain): string {
  switch (domain) {
    case 'pool':
      return t('素材池')
    case 'words':
      return t('逐字稿选词')
    case 'board':
      return t('故事板镜头')
    case 'boardGen':
      return t('AI 生成任务')
    case 'boardSlot':
      return t('待补画面槽')
    case 'layer':
      return t('监视器画面层')
    case 'clip':
      return t('时间轴片段')
    case 'seam':
      return t('切口接缝')
    case 'ruler':
      return t('时间轴标尺')
    case 'blank':
      return t('画布舞台')
  }
}
