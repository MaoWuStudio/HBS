// SPDX-License-Identifier: MPL-2.0
import { useMemo, useState } from 'react'
import { Folder, Plus, X } from 'lucide-react'
import { SearchField } from '@/components/ui/SearchField'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import type { ResolvedWorkspaceCollection } from './WorkspaceCollections'
import { workspaceHasSlot } from '@shared/workspace/workspaceCollections'

export function WorkspaceSlotAttachDialog({
  open,
  slotId,
  slotName,
  entries,
  busy,
  onAttach,
  onCreateNew,
  onClose,
}: {
  open: boolean
  slotId: string
  slotName: string
  entries: readonly ResolvedWorkspaceCollection[]
  busy: boolean
  onAttach: (entryId: string) => void
  onCreateNew: () => void
  onClose: () => void
}) {
  const uiText = usePrototypeText()
  const modal = usePrototypeModalFocus(open)
  const [query, setQuery] = useState('')

  const candidates = useMemo(() => {
    const q = query.trim().toLocaleLowerCase()
    return entries.filter((entry) => {
      if (workspaceHasSlot(entry, slotId)) return false
      if (!q) return true
      if (entry.name.toLocaleLowerCase().includes(q)) return true
      return entry.roots.some((root) => root.path.toLocaleLowerCase().includes(q))
    })
  }, [entries, query, slotId])

  if (!open) return null

  return (
    <>
      <div aria-hidden="true" onClick={onClose} className="hbs-workspaceeditor-backdrop" />
      <div
        ref={modal.rootRef}
        onKeyDownCapture={modal.onKeyDownCapture}
        onKeyDown={modal.onKeyDown}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={uiText('关联已有工作区')}
        data-hbs-modal="workspace-slot-attach"
        className="hbs-workspaceeditor-dialog hbs-workspaceattach-dialog"
      >
        <div className="hbs-workspaceeditor-header">
          <span className="hbs-workspaceeditor-title">
            {uiText('关联已有工作区到「{{name}}」', { name: slotName })}
          </span>
          <button
            ref={modal.closeRef}
            type="button"
            disabled={busy}
            aria-label={uiText('关闭')}
            data-hbs-tooltip={uiText('关闭')}
            onClick={onClose}
            className="hbs-workspaceeditor-close hbs-workspaceeditor-1"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="hbs-workspaceattach-body">
          <SearchField type="text" shellClassName="hbs-workspaceattach-search"
            value={query} onValueChange={setQuery}
            placeholder={uiText('搜索工作区名称或路径…')} aria-label={uiText('搜索工作区')} />

          <div className="hbs-workspaceattach-list">
            {candidates.length === 0 ? (
              <div className="hbs-workspaceattach-empty">
                {entries.every((entry) => workspaceHasSlot(entry, slotId))
                  ? uiText('所有已有工作区均已关联到此通道。')
                  : uiText('没有匹配的工作区。')}
              </div>
            ) : (
              candidates.map((entry) => {
                const pathText = entry.roots.map((root) => root.path).join(' · ')
                return (
                  <div
                    key={entry.id}
                    className="hbs-workspaceattach-row"
                    data-attach-workspace-id={entry.id}
                  >
                    <Folder size={16} aria-hidden="true" className="hbs-workspaceattach-row-icon" />
                    <div className="hbs-workspaceattach-row-info">
                      <div className="hbs-workspaceattach-row-name">
                        <span>{entry.name}</span>
                        {entry.roots.length > 1 && (
                          <span className="hbs-workspaceeditor-sidebar-tag">
                            {uiText('{{count}} 个目录', { count: entry.roots.length })}
                          </span>
                        )}
                      </div>
                      <div className="hbs-workspaceattach-row-path" title={pathText}>
                        {pathText || uiText('未配置目录')}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      className="hbs-workspaceeditor-btn hbs-workspaceeditor-btn-save hbs-workspaceeditor-5 hbs-workspaceattach-btn"
                      onClick={() => onAttach(entry.id)}
                    >
                      {uiText('关联')}
                    </button>
                  </div>
                )
              })
            )}
          </div>
        </div>

        <div className="hbs-workspaceeditor-footer hbs-workspaceattach-footer">
          <button
            type="button"
            disabled={busy}
            onClick={onCreateNew}
            className="hbs-workspaceeditor-btn hbs-workspaceeditor-btn-cancel hbs-workspaceeditor-4 hbs-workspaceattach-new"
          >
            <Plus size={14} aria-hidden="true" />
            <span>{uiText('新建工作区')}</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="hbs-workspaceeditor-btn hbs-workspaceeditor-btn-cancel hbs-workspaceeditor-4"
          >
            {uiText('关闭')}
          </button>
        </div>
      </div>
    </>
  )
}
