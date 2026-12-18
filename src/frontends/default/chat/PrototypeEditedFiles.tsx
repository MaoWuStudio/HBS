// SPDX-License-Identifier: MPL-2.0
import { contextMenuAnchor, isContextMenuKey } from '@/components/ui/ActionMenu'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { ChatEditedFile } from '@/features/chat/attachments/editedFilesProjection'
import { MessagePresentationScope, useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import { useBuiltinModuleEnabled } from '@/features/extensions/BuiltinModuleRegistry'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { useWorkbenchFileActionsOptional } from '../workbench/WorkbenchFileActions'
import { mergeFrozenDiffsForPreview, PrototypeInlineDiffView } from './PrototypeInlineDiffView'
import './PrototypeEditedFiles.css'

function splitEditedFilePath(rawPath: string): { fileName: string; dirPath: string } {
  const normalized = rawPath.replace(/\\/gu, '/')
  const slashIndex = normalized.lastIndexOf('/')
  if (slashIndex <= 0) {
    return { fileName: normalized, dirPath: '' }
  }
  return {
    fileName: normalized.slice(slashIndex + 1),
    dirPath: normalized.slice(0, slashIndex),
  }
}

function EditedFileRow({
  file,
  workspaceRoot,
  diffEnabled,
}: {
  readonly file: ChatEditedFile
  readonly workspaceRoot?: string
  readonly diffEnabled: boolean
}) {
  const uiText = usePrototypeText()
  const fileActions = useWorkbenchFileActionsOptional()
  const [inlineOpen, setInlineOpen] = useMessagePresentationState('inline-diff', false)
  const effectiveWorkspace = file.workspacePath ?? workspaceRoot
  const source = effectiveWorkspace
    ? { workspacePath: effectiveWorkspace, relativePath: file.path }
    : undefined
  const mergedSnapshot = mergeFrozenDiffsForPreview(file.frozenDiffs)
  const countsKnown = file.additions !== undefined && file.deletions !== undefined
  const { fileName, dirPath } = splitEditedFilePath(file.path)

  const openDiffSurface = () => {
    fileActions?.leave()
    if (diffEnabled) {
      useWorkbenchStore.getState().openWorkbenchSurface('diff', {
        path: file.path,
        workspacePath: effectiveWorkspace,
      })
    } else if (effectiveWorkspace) {
      useWorkbenchStore.getState().openWorkbenchSurface('files', {
        path: file.path,
        workspacePath: effectiveWorkspace,
      })
    }
  }

  const handleMouseEnter = (event: ReactMouseEvent<HTMLElement>) => {
    if (inlineOpen || !fileActions) return
    if (source || mergedSnapshot) {
      fileActions.hover(
        source ?? { workspacePath: effectiveWorkspace ?? '', relativePath: file.path },
        event,
        mergedSnapshot ? { frozenDiff: mergedSnapshot } : undefined,
      )
    }
  }

  const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (!source || !fileActions) return
    event.preventDefault()
    event.stopPropagation()
    const trigger = event.currentTarget.querySelector<HTMLButtonElement>('.hbs-edited-files__row-trigger')
    fileActions.openMenu(source, contextMenuAnchor(event, trigger ?? event.currentTarget))
  }

  return (
    <div
      className="hbs-edited-files__item"
      data-open={inlineOpen ? '1' : undefined}
      data-edited-file-path={file.path}
      onContextMenu={handleContextMenu}
    >
      <div
        className="hbs-edited-files__row-bar"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={() => fileActions?.leave()}
      >
        <button
          type="button"
          className="hbs-edited-files__row-trigger"
          onKeyDown={event => {
            if (source && fileActions && isContextMenuKey(event)) {
              event.preventDefault()
              fileActions.openMenu(source, event.currentTarget)
            }
          }}
          aria-expanded={inlineOpen}
          onClick={() => {
            fileActions?.leave()
            setInlineOpen((prev) => !prev)
          }}
        >
          <FileTypeIcon path={file.path} size={14} />
          <span className="hbs-edited-files__name" title={file.path}>
            {fileName}
          </span>
          {dirPath && (
            <span className="hbs-edited-files__dir" title={file.path}>
              {dirPath}
            </span>
          )}
          {countsKnown && (
            <span className="hbs-edited-files__stats">
              <span className="hbs-edited-files__add">+{file.additions}</span>
              <span className="hbs-edited-files__del">−{file.deletions}</span>
            </span>
          )}
        </button>

        {(diffEnabled || Boolean(effectiveWorkspace)) && (
          <button
            type="button"
            className="hbs-edited-files__jump"
            data-hbs-tooltip={uiText(diffEnabled ? '在差异面板中查看' : '在文件面板中打开')}
            aria-label={`${uiText(diffEnabled ? '在差异面板中查看' : '在文件面板中打开')} · ${file.path}`}
            onClick={(event) => {
              event.stopPropagation()
              openDiffSurface()
            }}
          >
            <svg
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1="15" y1="3" x2="15" y2="21" />
            </svg>
          </button>
        )}
      </div>

      {inlineOpen && (
        <PrototypeInlineDiffView
          diffs={file.frozenDiffs}
          diffTooLarge={file.diffTooLarge}
          canOpenDiffSurface={diffEnabled || Boolean(effectiveWorkspace)}
          onOpenDiffSurface={openDiffSurface}
        />
      )}
    </div>
  )
}

export function PrototypeEditedFiles({
  files,
  workspaceRoot,
}: {
  readonly files: readonly ChatEditedFile[]
  readonly workspaceRoot?: string
}) {
  const uiText = usePrototypeText()
  const diffEnabled = useBuiltinModuleEnabled('diff')
  const [expanded, setExpanded] = useMessagePresentationState('edited-files-open', false)

  if (files.length === 0) return null

  const countsKnown = files.some((file) => file.additions !== undefined && file.deletions !== undefined)
  const totalAdditions = countsKnown ? files.reduce((sum, file) => sum + (file.additions ?? 0), 0) : 0
  const totalDeletions = countsKnown ? files.reduce((sum, file) => sum + (file.deletions ?? 0), 0) : 0
  const summaryLabel = files.length === 1
    ? uiText('已编辑 1 个文件')
    : uiText('已编辑 {{count}} 个文件', { count: files.length })

  const primaryFile = files[0]!
  const primaryWorkspace = primaryFile.workspacePath ?? workspaceRoot
  const canOpenReview = diffEnabled || Boolean(primaryWorkspace)
  const reviewLabel = uiText(diffEnabled ? '查看变更' : '在文件面板中打开')

  const openPrimaryReviewSurface = () => {
    if (diffEnabled) {
      useWorkbenchStore.getState().openWorkbenchSurface('diff', {
        path: primaryFile.path,
        workspacePath: primaryWorkspace,
      })
    } else if (primaryWorkspace) {
      useWorkbenchStore.getState().openWorkbenchSurface('files', {
        path: primaryFile.path,
        workspacePath: primaryWorkspace,
      })
    }
  }

  return (
    <div
      className="hbs-edited-files"
      role="group"
      aria-label={uiText('本轮已编辑文件')}
      data-hbs-edited-files=""
      data-expanded={expanded ? '1' : undefined}
    >
      <div className="hbs-edited-files__header">
        <button
          type="button"
          className="hbs-edited-files__summary"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="hbs-edited-files__summary-label">{summaryLabel}</span>
          {countsKnown && (
            <span className="hbs-edited-files__stats">
              <span className="hbs-edited-files__add">+{totalAdditions}</span>
              <span className="hbs-edited-files__del">−{totalDeletions}</span>
            </span>
          )}
          <svg
            aria-hidden="true"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="hbs-edited-files__chevron"
          >
            <path d="m9 18 6-6-6-6" />
          </svg>
        </button>

        {canOpenReview && (
          <button
            type="button"
            className="hbs-edited-files__review"
            aria-label={`${reviewLabel} · ${summaryLabel}`}
            onClick={openPrimaryReviewSurface}
          >
            <svg
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <path d="M14 2v6h6" />
              <path d="M9 14h6" />
              <path d="M12 11v6" />
            </svg>
            <span>{reviewLabel}</span>
          </button>
        )}
      </div>

      {expanded && (
        <div className="hbs-edited-files__list">
          {files.map((file) => (
            <MessagePresentationScope
              key={`${file.workspacePath ?? ''}:${file.path}`}
              name={`file:${file.workspacePath ?? ''}:${file.path}`}
            >
              <EditedFileRow
                file={file}
                workspaceRoot={workspaceRoot}
                diffEnabled={diffEnabled}
              />
            </MessagePresentationScope>
          ))}
        </div>
      )}
    </div>
  )
}
