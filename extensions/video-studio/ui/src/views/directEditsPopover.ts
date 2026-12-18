// SPDX-License-Identifier: MPL-2.0
import { bindTooltip, el, svgIcon } from '../dom.ts'
import { t } from '../i18n.ts'
import type { StudioDirectEdit } from '../types'

export interface DirectEditsPopoverCallbacks {
  readonly onUndoOne: (edit: StudioDirectEdit) => void
  readonly onUndoAll: () => void
  readonly onUndoLatest: () => void
}

export class DirectEditsPopover {
  private readonly popoverEl: HTMLDivElement
  private readonly callbacks: DirectEditsPopoverCallbacks
  private edits: readonly StudioDirectEdit[] = []
  private isOpen = false

  constructor(callbacks: DirectEditsPopoverCallbacks) {
    this.callbacks = callbacks
    this.popoverEl = el('div', {
      id: 'vs-direct-edits-popover',
      className: 'vs-edits-pop',
      popover: 'auto',
      role: 'dialog',
      'aria-label': t('直改记录栈'),
    })
    document.body.append(this.popoverEl)
    this.popoverEl.addEventListener('toggle', event => {
      this.isOpen = (event as ToggleEvent).newState === 'open'
    })
  }

  update(edits: readonly StudioDirectEdit[]): void {
    this.edits = edits
    this.popoverEl.setAttribute('aria-label', t('直改记录栈'))
    if (this.isOpen) this.renderContent()
  }

  refreshLocale(): void {
    this.popoverEl.setAttribute('aria-label', t('直改记录栈'))
    if (this.isOpen) this.renderContent()
  }

  toggle(anchor: HTMLElement): void {
    if (this.isOpen) {
      this.close()
      return
    }
    this.renderContent()
    const rect = anchor.getBoundingClientRect()
    this.popoverEl.style.position = 'fixed'
    this.popoverEl.style.inset = 'auto'
    this.popoverEl.style.margin = '0'
    const popW = 320
    const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.right - popW))
    const top = Math.min(window.innerHeight - 280, rect.bottom + 6)
    this.popoverEl.style.left = `${Math.round(left)}px`
    this.popoverEl.style.top = `${Math.round(top)}px`

    if (typeof this.popoverEl.showPopover === 'function') {
      try {
        this.popoverEl.showPopover()
      } catch {
        this.popoverEl.hidden = false
      }
    } else {
      this.popoverEl.hidden = false
    }
    this.isOpen = true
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

  private renderContent(): void {
    this.popoverEl.setAttribute('aria-label', t('直改记录栈'))
    const undoLatestBtn = bindTooltip(
      el(
        'button',
        { type: 'button', className: 'btn btn-sm btn-ghost', disabled: this.edits.length === 0 },
        svgIcon('undo', 12),
        t('撤销最近'),
      ),
      t('撤销最近一条直改 (Ctrl+Z)'),
    )
    undoLatestBtn.onclick = () => this.callbacks.onUndoLatest()

    const undoAllBtn = el(
      'button',
      { type: 'button', className: 'btn btn-sm btn-danger', disabled: this.edits.length === 0 },
      t('全部撤销'),
    )
    undoAllBtn.onclick = () => {
      this.close()
      this.callbacks.onUndoAll()
    }

    const head = el(
      'div',
      { className: 'vs-edits-head' },
      el('div', { className: 'vs-edits-title' }, t('可逆直改记录（{{count}}）', { count: this.edits.length })),
      el('div', { className: 'vs-edits-actions' }, undoLatestBtn, undoAllBtn),
    )

    const list = el('div', { className: 'vs-edits-list' })
    if (this.edits.length === 0) {
      list.append(
        el('p', { className: 'vs-empty vs-edits-empty' }, t('暂无未提交的直改。调色、运镜、分割线和动效卡参数修改会自动入栈，支持单条中间项撤销。')),
      )
    } else {
      const reversed = [...this.edits].reverse()
      for (const edit of reversed) {
        const undoBtn = bindTooltip(
          el('button', { type: 'button', className: 'btn btn-sm btn-ghost' }, t('撤销')),
          t('撤销此项并自动重接后续前值链'),
        )
        undoBtn.onclick = () => this.callbacks.onUndoOne(edit)

        list.append(
          el(
            'div',
            { className: 'vs-edit-row' },
            el(
              'div',
              { className: 'vs-edit-meta' },
              el(
                'div',
                { className: 'vs-edit-top' },
                el('span', { className: 'vs-edit-target' }, edit.targetLabel),
                edit.timecodeLabel ? el('span', { className: 'mono muted' }, edit.timecodeLabel) : null,
              ),
              el(
                'div',
                { className: 'vs-edit-diff mono' },
                el('span', { className: 'vs-edit-from' }, edit.fromLabel),
                el('span', { className: 'muted' }, ' -> '),
                el('span', { className: 'vs-edit-to' }, edit.toLabel),
              ),
            ),
            undoBtn,
          ),
        )
      }
    }

    this.popoverEl.replaceChildren(
      head,
      list,
      el('div', { className: 'vs-edits-foot muted' }, t('所有直改均 0ms 驱动监视器并保留，AI 导演不会静默覆盖。')),
    )
  }

  destroy(): void {
    this.close()
    this.popoverEl.remove()
  }
}
