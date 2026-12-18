// SPDX-License-Identifier: MPL-2.0
import { FileViewerHost } from '@/features/files/components/FileViewerHost'
import type { FilesViewWorkspaceController } from '@/features/files/FilesViewWorkspaceController'
import type { FilesViewMutationController } from '@/features/files/FilesViewMutationController'
import { useI18n } from '@/i18n/I18nProvider'
import { Save, Trash2 } from 'lucide-react'

/** The existing editor and file controller own drafts, version conflicts and recycling. */
export function WorkbenchSourceEditor({ controller, mutations, visible }: { controller: FilesViewWorkspaceController; mutations: FilesViewMutationController; visible: boolean }) {
  const { t } = useI18n()
  return <div data-workbench-source-editor style={{ display: 'flex', flex: 1, minWidth: 0, minHeight: 0, height: '100%' }} onKeyDown={event => {
    if (visible && !event.altKey && !event.shiftKey && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault(); event.stopPropagation()
      if (!controller.fileLoading) void controller.handleSaveCurrentFile()
    }
  }}>
    <FileViewerHost resourceKey={controller.currentDraftKey} workspacePath={controller.activeWorkspacePath} operationContext={controller.workspaceFileOperationContext}
      filePath={controller.selectedFile} file={controller.currentFileResource} strategy={controller.activeOpenStrategy} loading={controller.fileLoading} visible={visible}
      error={controller.fileError} onRetry={() => { void controller.loadFileContent(controller.activeWorkspacePath, controller.selectedFile) }} initialTextMode="source"
      editable={controller.currentFileEditable} dirty={controller.currentFileDirty} onChange={controller.handleDraftChange}
      onControllerReady={value => { controller.monacoControllerRef.current = value }}
      onUndoAvailabilityChange={({ resourceKey, filePath, canUndo }) => { if (resourceKey === controller.currentDraftKey) controller.setUndoAvailabilityByPath(previous => ({ ...previous, [filePath]: canUndo })) }}
      viewerStatusItems={controller.viewerStatusItems}
      viewerHeaderActions={<>
        <button type="button" className="file-view-icon-button" aria-label={t('files.sourceEditor.save')} data-hbs-tooltip={t('files.sourceEditor.save')} disabled={controller.fileLoading || !controller.currentFileEditable || !controller.currentFileDirty} onClick={() => { void controller.handleSaveCurrentFile() }}><Save size={14} /></button>
        <button type="button" className="file-view-icon-button" aria-label={t('files.sourceEditor.delete')} data-hbs-tooltip={t('files.sourceEditor.delete')} disabled={controller.fileLoading || !controller.currentFileResource} onClick={() => { void mutations.handleDeleteEntry(controller.selectedFile) }}><Trash2 size={14} /></button>
      </>} />
  </div>
}
