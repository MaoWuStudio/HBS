// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Folder, FolderPlus, Pin, Plus } from 'lucide-react'
import { ActionMenu } from '@/components/ui/ActionMenu'
import { usePrototypeText } from '@/i18n/usePrototypeText'

export interface WorkspaceEditorSidebarItem {
  readonly id: string
  readonly name: string
  readonly pinned?: boolean
  readonly rootCount: number
  readonly unassigned?: boolean
  readonly tooltip?: string
}

export function WorkspaceEditorSidebar({
  items,
  activeId,
  creating,
  creatingName,
  dirty,
  busy,
  onSelect,
  onCreate,
}: {
  items: readonly WorkspaceEditorSidebarItem[]
  activeId?: string
  creating: boolean
  creatingName: string
  dirty: boolean
  busy: boolean
  onSelect: (id: string) => void
  onCreate: () => void
}) {
  const uiText = usePrototypeText()
  const activeRef = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const currentName = creating ? creatingName.trim() || uiText('新建工作区') : items.find(item => item.id === activeId)?.name

  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId, creating])

  return (
    <>
      <div className="hbs-workspaceeditor-sidebar-head">
        <span className="hbs-workspaceeditor-sidebar-heading">
          <span>{uiText('工作区')}</span>
          <span className="hbs-workspaceeditor-sidebar-count">{items.length}</span>
        </span>
        <button type="button" className="hbs-workspaceeditor-picker" aria-haspopup="menu" aria-expanded={!!anchor}
          aria-label={uiText('工作区') + ' · ' + (currentName ?? '')} disabled={busy || !items.length}
          onClick={event => setAnchor(anchor ? null : event.currentTarget)}>
          <Folder size={15} aria-hidden="true" />
          <span className="hbs-workspaceeditor-sidebar-name">{currentName ?? uiText('工作区')}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        {anchor && <ActionMenu name={uiText('工作区列表')} screenLabel="工作区列表" anchor={anchor} zIndex={140}
          onDismiss={() => setAnchor(null)}
          items={items.map(item => ({
            label: item.name, checked: activeId === item.id, selection: 'single', click: () => onSelect(item.id),
          }))} />}
        <button
          type="button"
          className="hbs-workspaceeditor-sidebar-add"
          aria-label={uiText('新建工作区')}
          data-hbs-tooltip={uiText('新建工作区')}
          aria-pressed={creating}
          disabled={busy}
          onClick={onCreate}
        >
          <Plus size={15} aria-hidden="true" />
        </button>
      </div>
      <nav className="hbs-workspaceeditor-sidebar-nav" aria-label={uiText('工作区列表')}>
        <ul className="hbs-workspaceeditor-sidebar-list">
          {creating && (
            <li>
              <button
                ref={activeRef}
                type="button"
                className="hbs-workspaceeditor-sidebar-item"
                data-active="1"
                aria-current="page"
                disabled={busy}
                onClick={onCreate}
              >
                <FolderPlus size={15} className="hbs-workspaceeditor-sidebar-icon" aria-hidden="true" />
                <span className="hbs-workspaceeditor-sidebar-name">
                  {creatingName.trim() || uiText('未命名工作区')}
                </span>
                <span className="hbs-workspaceeditor-sidebar-tag">{uiText('新建')}</span>
              </button>
            </li>
          )}
          {items.map((item) => {
            const active = !creating && item.id === activeId
            return (
              <li key={item.id}>
                <button
                  ref={active ? activeRef : undefined}
                  type="button"
                  className="hbs-workspaceeditor-sidebar-item"
                  data-active={active ? '1' : undefined}
                  data-workspace-sidebar-id={item.id}
                  aria-current={active ? 'page' : undefined}
                  data-hbs-tooltip={item.tooltip ?? item.name}
                  disabled={busy}
                  onClick={() => onSelect(item.id)}
                >
                  <Folder size={15} className="hbs-workspaceeditor-sidebar-icon" aria-hidden="true" />
                  <span className="hbs-workspaceeditor-sidebar-name">{item.name}</span>
                  {active && dirty && (
                    <span
                      className="hbs-workspaceeditor-sidebar-dirty"
                      aria-hidden="true"
                    />
                  )}
                  {item.unassigned && (
                    <span className="hbs-workspaceeditor-sidebar-muted-tag">{uiText('未分配')}</span>
                  )}
                  {item.pinned && (
                    <Pin size={11} className="hbs-workspaceeditor-sidebar-pin" aria-hidden="true" />
                  )}
                  {item.rootCount > 1 && (
                    <span className="hbs-workspaceeditor-sidebar-roots">{item.rootCount}</span>
                  )}
                </button>
              </li>
            )
          })}
          {!creating && items.length === 0 && (
            <li className="hbs-workspaceeditor-sidebar-empty">{uiText('暂无工作区')}</li>
          )}
        </ul>
      </nav>
    </>
  )
}
