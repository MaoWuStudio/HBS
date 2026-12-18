// SPDX-License-Identifier: MPL-2.0
import { useId, useState } from 'react'
import { Check } from 'lucide-react'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import type { ProjectMemoryFileActionKind, ProjectMemoryStatus } from '@shared/workspace/projectMemory'
import type { WorkspaceSystemPathResult } from '@shared/workspace/workspaceSystemPath'
import type { PopupAnchor } from '@/components/ui/AnchoredPopup'
import { ActionMenu, contextMenuAnchor, isContextMenuKey } from '@/components/ui/ActionMenu'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeUi } from './PrototypeUi'

export function ProjectMemoryFileButton({ status, absolutePath, exists = true, context, dirty, reloadDisabled, onReload }: {
  status: ProjectMemoryStatus
  absolutePath: string
  exists?: boolean
  context: WorkspaceFileOperationContext | null
  dirty: boolean
  reloadDisabled: boolean
  onReload: () => void
}) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const { copied, copy: copyWithFeedback } = useCopyFeedback(absolutePath)
  const [anchor, setAnchor] = useState<PopupAnchor | null>(null)
  const menuId = useId()
  const request = { folderPath: status.workspacePath, relativePath: status.relativePath, context }
  const selector = {
    workspaceId: status.workspaceId,
    ...(status.sessionId ? { sessionId: status.sessionId } : {}),
  }
  const copy = async () => {
    try { await copyWithFeedback(() => navigator.clipboard.writeText(absolutePath)) }
    catch (failure) { ui.notify(String(failure), 'error') }
  }
  const run = async (action: () => Promise<WorkspaceSystemPathResult>) => {
    try {
      const result = await action()
      if (!result.ok) throw new Error(result.message || uiText('文件操作未完成。'))
    } catch (failure) { ui.notify(failure instanceof Error ? failure.message : String(failure), 'error') }
  }
  const runMemoryAction = (kind: ProjectMemoryFileActionKind, fallback: () => Promise<WorkspaceSystemPathResult>) => run(() => {
    if (typeof window.workbench.projectMemoryFileAction === 'function') {
      return window.workbench.projectMemoryFileAction({ ...selector, action: kind })
    }
    return fallback()
  })
  return <div className="project-memory-file">
    <button type="button" className="project-memory-file-name" aria-haspopup="menu" aria-expanded={!!anchor} aria-controls={anchor ? menuId : undefined}
      data-hbs-tooltip={copied ? uiText('已复制路径') : `${absolutePath}\n${t('projectMemory.fileActionsHint')}`} aria-label={copied ? uiText('已复制路径') : 'MEMORY.md'} data-copied={copied ? '' : undefined} onClick={() => { setAnchor(null); void copy() }}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setAnchor(contextMenuAnchor(event, event.currentTarget)) }}
      onKeyDown={event => {
        if (isContextMenuKey(event) || event.key === 'ArrowDown') {
          event.preventDefault(); event.stopPropagation(); setAnchor(event.currentTarget)
        }
      }}>
      MEMORY.md
      {copied && <Check size={12} aria-hidden="true" />}
    </button>
    {anchor && <ActionMenu id={menuId} name="MEMORY.md" screenLabel="项目记忆文件菜单"
      anchor={anchor} onDismiss={() => setAnchor(null)}
      notice={dirty ? t('projectMemory.externalSavedVersion') : undefined}
      items={[
        { label: t('projectMemory.copyFullPath'), click: copy },
        { sep: true, label: uiText('在 VS Code 中打开'), disabled: !exists,
          click: () => runMemoryAction('open-editor', () => window.workbench.workspaceUserFileAction({ ...request, action: 'open-editor' })) },
        { label: t('projectMemory.openDefault'), disabled: !exists,
          click: () => runMemoryAction('open-default', () => window.workbench.openPathInSystem(request)) },
        { label: uiText('打开方式…'), disabled: !exists,
          click: () => runMemoryAction('open-with', () => window.workbench.workspaceUserFileAction({ ...request, action: 'open-with' })) },
        { sep: true, label: uiText('在资源管理器中显示'), disabled: !exists,
          click: () => runMemoryAction('reveal', () => window.workbench.revealPathInSystem(request)) },
        { label: uiText('打开所在文件夹'), disabled: !exists && !status.storagePath,
          click: () => runMemoryAction('open-folder', () => window.workbench.openPathInSystem({ ...request, relativePath: status.relativePath.slice(0, status.relativePath.lastIndexOf('/')) })) },
        { sep: true, label: t('projectMemory.reload'), disabled: reloadDisabled, click: onReload },
      ]} />}
  </div>
}
