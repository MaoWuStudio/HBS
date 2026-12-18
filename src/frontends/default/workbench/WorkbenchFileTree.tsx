// SPDX-License-Identifier: MPL-2.0
import { isContextMenuKey } from '@/components/ui/ActionMenu'
import { SearchField } from '@/components/ui/SearchField'
import { useCallback, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { Check, ChevronDown, ChevronRight, Folder, FolderInput, MoreHorizontal, Plus } from 'lucide-react'
import {
  HBS_FILESYSTEM_PATHS_MIME,
  LEGACY_FILE_EXPLORER_PATHS_MIME,
  writeComposerDropReferences,
} from '@/features/chat/composer/composerDropPayload'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useGlobalDragReset } from '@/lib/useGlobalDragReset'
import type { FileTreeTemplateValues } from '../templates/FileTreeTemplate'
import './WorkbenchFileTree.css'

interface Props {
  values: FileTreeTemplateValues
  workspace: string
  workspacePath?: string
  menuOpen: boolean
  onToggleMenu: () => void
  choices: readonly { name: string; path: string; active: boolean; pick: () => void }[]
  onNewFile: () => void
  onImportExternal?: () => void
  onDropExternalFiles?: (files: readonly File[], targetParentPath: string) => void
  onMoveOrCopyEntry?: (sourcePath: string, targetParentPath: string, copy: boolean) => void
  filter?: string
  onFilterChange?: (value: string) => void
  filterNotice?: string
  onContextMenu: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void
}

function parentFolderOf(entryPath: string): string {
  const normalized = entryPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(0, idx) : ''
}

function joinNativePath(root: string, relativePath: string): string {
  const sep = root.includes('\\') ? '\\' : '/'
  const cleanRoot = root.replace(/[\\/]+$/u, '')
  const cleanRel = relativePath.replace(/^[\\/]+/u, '').replace(/[\\/]/gu, sep)
  return cleanRel ? `${cleanRoot}${sep}${cleanRel}` : cleanRoot
}

/** A compact navigator that stays inside the file surface in every placement. */
export function WorkbenchFileTree({
  values,
  workspace,
  workspacePath,
  menuOpen,
  onToggleMenu,
  choices,
  onNewFile,
  onImportExternal,
  onDropExternalFiles,
  onMoveOrCopyEntry,
  filter = '',
  onFilterChange,
  filterNotice,
  onContextMenu,
}: Props) {
  const uiText = usePrototypeText()
  const [draggedPath, setDraggedPath] = useState<string | null>(null)
  const [dropTargetFolder, setDropTargetFolder] = useState<string | null>(null)
  const resetDrag = useCallback(() => {
    setDraggedPath(null)
    setDropTargetFolder(null)
  }, [])
  useGlobalDragReset(dropTargetFolder !== null || draggedPath !== null, resetDrag)

  const activate = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault(); event.currentTarget.click()
    }
  }

  const startDrag = (event: DragEvent<HTMLElement>, entryPath: string, isFolder: boolean) => {
    const cleanPath = entryPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')
    if (!cleanPath) return
    setDraggedPath(cleanPath)
    event.dataTransfer.effectAllowed = 'copyMove'
    if (workspacePath) {
      writeComposerDropReferences(event.dataTransfer, [
        { kind: 'workspace-entry', workspacePath, relativePath: cleanPath, isFolder },
      ])
      event.dataTransfer.setData(
        LEGACY_FILE_EXPLORER_PATHS_MIME,
        JSON.stringify({ workspaceKey: workspacePath, paths: [cleanPath] }),
      )
      event.dataTransfer.setData(
        HBS_FILESYSTEM_PATHS_MIME,
        JSON.stringify([joinNativePath(workspacePath, cleanPath)]),
      )
    }
    event.dataTransfer.setData('text/plain', cleanPath)
  }

  const canDropAt = (event: DragEvent<HTMLElement>, targetFolder: string): 'internal' | 'external' | null => {
    const types = Array.from(event.dataTransfer?.types ?? [])
    if (draggedPath && types.includes(LEGACY_FILE_EXPLORER_PATHS_MIME)) {
      if (!onMoveOrCopyEntry) return null
      if (targetFolder === draggedPath || (targetFolder && targetFolder.startsWith(`${draggedPath}/`))) {
        return null
      }
      const wantsCopy = event.ctrlKey || event.altKey || event.metaKey
      if (!wantsCopy && parentFolderOf(draggedPath) === targetFolder) {
        return null
      }
      return 'internal'
    }
    if (onDropExternalFiles && (types.includes('Files') || (event.dataTransfer?.files?.length ?? 0) > 0)) {
      return 'external'
    }
    return null
  }

  const handleDragOverTarget = (event: DragEvent<HTMLElement>, targetFolder: string) => {
    const mode = canDropAt(event, targetFolder)
    if (!mode) {
      const types = Array.from(event.dataTransfer?.types ?? [])
      if (draggedPath || types.includes(LEGACY_FILE_EXPLORER_PATHS_MIME)) {
        event.stopPropagation()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
        setDropTargetFolder(null)
      }
      return
    }
    event.preventDefault()
    event.stopPropagation()
    const wantsCopy = mode === 'external' || event.ctrlKey || event.altKey || event.metaKey
    event.dataTransfer.dropEffect = wantsCopy ? 'copy' : 'move'
    setDropTargetFolder(targetFolder)
  }

  const handleDropAtTarget = (event: DragEvent<HTMLElement>, targetFolder: string) => {
    const currentDragged = draggedPath
    resetDrag()
    const rawInternal = event.dataTransfer?.getData(LEGACY_FILE_EXPLORER_PATHS_MIME)
    if (rawInternal) {
      event.stopPropagation()
      if (onMoveOrCopyEntry) {
        try {
          const parsed = JSON.parse(rawInternal) as { workspaceKey?: unknown; paths?: unknown }
          if (parsed.workspaceKey === workspacePath && Array.isArray(parsed.paths) && typeof parsed.paths[0] === 'string') {
            const sourcePath = parsed.paths[0].replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')
            const wantsCopy = event.ctrlKey || event.altKey || event.metaKey
            if (
              sourcePath
              && targetFolder !== sourcePath
              && !(targetFolder && targetFolder.startsWith(`${sourcePath}/`))
              && (wantsCopy || parentFolderOf(sourcePath) !== targetFolder)
            ) {
              event.preventDefault()
              onMoveOrCopyEntry(sourcePath, targetFolder, wantsCopy)
              return
            }
          }
        } catch {
          // Ignore malformed internal payload.
        }
      }
      return
    }
    if (currentDragged) {
      event.stopPropagation()
      return
    }
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length && onDropExternalFiles) {
      event.preventDefault()
      event.stopPropagation()
      onDropExternalFiles(files, targetFolder)
    }
  }

  return <div className="workbench-file-tree" data-workbench-workspace-picker>
    <div className="workbench-file-tree-header">
      <button type="button" className="workbench-file-tree-workspace" aria-label={uiText('切换文件目录')} aria-haspopup={choices.length > 1 ? 'menu' : undefined} aria-expanded={choices.length > 1 ? menuOpen : undefined} disabled={choices.length < 2} onClick={onToggleMenu} title={choices.find((choice) => choice.active)?.path ?? workspace}>
        <Folder size={13} /><span>{workspace}</span>{choices.length > 1 && <ChevronDown size={12} />}
      </button>
      {onImportExternal && (
        <button type="button" aria-label={uiText('导入外部文件或目录')} data-hbs-tooltip={uiText('导入外部文件或目录')} onClick={onImportExternal}>
          <FolderInput size={13} />
        </button>
      )}
      <button type="button" aria-label={uiText('新建文件')} data-hbs-tooltip={uiText('新建文件')} onClick={onNewFile}><Plus size={13} /></button>
      {menuOpen && choices.length > 1 && <div className="workbench-file-tree-workspaces" role="menu" aria-label={uiText('切换文件目录')}>
        {choices.map((choice) => <button key={choice.path} type="button" role="menuitemradio" aria-checked={choice.active} onClick={choice.pick} title={choice.path}><Folder size={13} /><span>{choice.name}</span>{choice.active && <Check size={12} />}</button>)}
      </div>}
    </div>
    <SearchField type="text" shellClassName="workbench-file-tree-filter" aria-label={uiText('筛选文件')} placeholder={uiText('筛选文件…')}
      value={filter} onValueChange={value => onFilterChange?.(value)} onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); onFilterChange?.('') }
      }} />
    <div
      className="workbench-file-tree-list"
      data-workbench-scroll
      data-drop-target={dropTargetFolder !== null ? (dropTargetFolder || '.') : undefined}
      onContextMenu={onContextMenu}
      onKeyDown={event => { if (isContextMenuKey(event)) onContextMenu(event) }}
      onDragOver={(event) => handleDragOverTarget(event, '')}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setDropTargetFolder(null)
        }
      }}
      onDrop={(event) => handleDropAtTarget(event, '')}
      aria-label={uiText('工作区文件')}
      style={dropTargetFolder === '' ? { outline: '1.5px dashed var(--accent)', outlineOffset: '-2px', borderRadius: '6px' } : undefined}
    >
      {dropTargetFolder !== null && (
        <div className="workbench-file-tree-notice" role="status" style={{ color: 'var(--accent)', fontWeight: 500 }}>
          {dropTargetFolder
            ? uiText('松开放入 {{folder}}', { folder: dropTargetFolder })
            : uiText('松开放入工作区根目录')}
        </div>
      )}
      {filterNotice && <div className="workbench-file-tree-notice" role="status">{filterNotice}</div>}
      {Boolean(values.pinnedList?.length) && <>
        <div className="workbench-file-tree-label">{uiText('已固定')}</div>
        {values.pinnedList?.map((item) => {
          const itemPath = String(item.path)
          return <button key={itemPath} type="button" draggable={Boolean(workspacePath && itemPath)} onDragStart={(event) => startDrag(event, itemPath, false)} onDragEnd={() => { setDraggedPath(null); setDropTargetFolder(null) }} className="workbench-file-tree-row" aria-label={itemPath} title={itemPath} onClick={item.click} style={{ background: item.bg } as CSSProperties}>
            <FileTypeIcon path={itemPath} size={13} /><span style={{ color: item.color } as CSSProperties}>{item.label}</span>
          </button>
        })}
        <div className="workbench-file-tree-label">{uiText('工作区文件')}</div>
      </>}
      {values.nodeList?.map((node) => {
        const nodePath = String(node.path)
        const isFolder = Boolean(node.isFolder)
        const targetFolder = isFolder ? nodePath : parentFolderOf(nodePath)
        const isHighlightedFolder = isFolder && dropTargetFolder === nodePath
        const canDragRow = Boolean(workspacePath && nodePath && typeof node.name === 'string')
        return <div
          key={nodePath}
          className="workbench-file-tree-row"
          role="button"
          tabIndex={0}
          draggable={canDragRow}
          onDragStart={canDragRow ? (event) => startDrag(event, nodePath, isFolder) : undefined}
          onDragEnd={() => { setDraggedPath(null); setDropTargetFolder(null) }}
          onDragOver={(event) => handleDragOverTarget(event, targetFolder)}
          onDrop={(event) => handleDropAtTarget(event, targetFolder)}
          aria-label={nodePath}
          aria-expanded={isFolder ? node.rot === '90deg' : undefined}
          title={nodePath}
          onClick={node.click}
          onKeyDown={activate}
          style={{
            paddingLeft: node.indent,
            background: isHighlightedFolder ? 'var(--accent-soft)' : node.bg,
            outline: isHighlightedFolder ? '1px dashed var(--accent)' : undefined,
          } as CSSProperties}
        >
          {isFolder ? <ChevronRight size={13} style={{ transform: `rotate(${node.rot})` }} /> : <FileTypeIcon path={nodePath} size={13} />}
          <span style={{ color: node.color, fontWeight: node.weight } as CSSProperties}>{node.name}</span>
          {node.hasBadge && <span className="workbench-file-tree-badge" aria-label={String(node.badgeTitle)} style={{ color: node.badgeColor } as CSSProperties}>{node.badge}</span>}
          {node.more && <button type="button" className="workbench-file-tree-more" aria-label={uiText('更多操作')} onClick={node.more}><MoreHorizontal size={13} /></button>}
        </div>
      })}
    </div>
  </div>
}
