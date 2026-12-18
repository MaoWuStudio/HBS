// SPDX-License-Identifier: MPL-2.0
import { contextMenuAnchor, isContextMenuKey } from '@/components/ui/ActionMenu'
import { useContext, useEffect, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { HBS_FILESYSTEM_PATHS_MIME, writeComposerDropReferences } from '@/features/chat/composer/composerDropPayload'
import { probeChatFileReference, useChatFileOpener } from '@/features/chat/attachments/useChatFileOpener'
import { resolveWorkspaceReference, type ChatFileReference } from '@/features/chat/activity/chatRichContent'
import { ChatReferenceWorkspaceContext } from '@/features/chat/attachments/chatReferenceWorkspace'
import { useFileIconMode } from '@/features/content/fileIconPreferences'
import { FileLinkTemplate } from '../templates/FileLinkTemplate'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { PrototypeFileIcon } from './PrototypeFileIcon'
import { useWorkbenchFileActions } from '../workbench/WorkbenchFileActions'
import { useWorkbenchStore } from '@/store'

export function PrototypeFileLink({ reference, label, variant }: { reference: ChatFileReference; label?: string; variant?: 'code' }) {
  const openFile = useChatFileOpener()
  const workspaceRoot = useContext(ChatReferenceWorkspaceContext)
  const currentWorkspaceRoot = useWorkbenchStore((state) => state.currentWorkspace?.path)
  const files = useWorkbenchFileActions()
  const mode = useFileIconMode()
  const { tip } = usePrototypeUi()
  const line = reference.line ? `${reference.line}${reference.endLine && reference.endLine !== reference.line ? `-${reference.endLine}` : ''}` : ''
  const full = `${reference.path}${line ? `:${line}` : ''}`
  const scoped = reference.workspacePath || !workspaceRoot ? reference : { ...reference, workspacePath: workspaceRoot }
  const resolved = resolveWorkspaceReference(scoped.path)
  const root = scoped.workspacePath ?? currentWorkspaceRoot
  const source = resolved.ok && root ? { workspacePath: root, relativePath: resolved.relativePath, startLine: reference.line, endLine: reference.endLine } : null
  const identity = `${root ?? ''}\n${reference.path}`
  const [confirmed, setConfirmed] = useState<string | null>(null)
  useEffect(() => {
    if (!reference.implicit || !root || !resolved.ok) return
    let active = true
    void probeChatFileReference(root, resolved.relativePath).then((result) => { if (active) setConfirmed(result === 'exists' ? identity : null) })
    return () => { active = false }
  }, [identity, reference.implicit, root, resolved.ok, resolved.ok ? resolved.relativePath : null])
  const open = (event: MouseEvent<HTMLElement>) => { event.preventDefault(); if (event.button === 0 || event.button === 1) { files.leave(); void openFile(scoped, event.ctrlKey || event.metaKey || event.button === 1) } }
  const tooltip = tip(full)
  const dragStart = source ? (event: DragEvent<HTMLElement>) => {
    event.dataTransfer.effectAllowed = 'copy'
    writeComposerDropReferences(event.dataTransfer, [
      { kind: 'workspace-entry', workspacePath: source.workspacePath, relativePath: source.relativePath },
    ])
    const sep = source.workspacePath.includes('\\') ? '\\' : '/'
    const absPath = `${source.workspacePath.replace(/[\\/]+$/u, '')}${sep}${source.relativePath.replace(/^[\\/]+/u, '').replace(/[\\/]/gu, sep)}`
    event.dataTransfer.setData(HBS_FILESYSTEM_PATHS_MIME, JSON.stringify([absPath]))
    event.dataTransfer.setData('text/plain', full)
  } : undefined
  if (reference.implicit && confirmed !== identity) return variant === 'code' ? <code>{reference.raw}</code> : <>{reference.raw}</>
  return <FileLinkTemplate values={{ path: reference.path, line, aria: full, draggable: Boolean(source), dragStart, label: label ?? reference.raw ?? full, fs: '12.5px', color: 'var(--text-secondary)', ico: 14, mode, click: open, aux: open, context: (event: MouseEvent<HTMLElement>) => { if (!source) return; event.preventDefault(); files.openMenu(source, contextMenuAnchor(event, event.currentTarget)) }, keydown: (event: KeyboardEvent<HTMLElement>) => { if (source && isContextMenuKey(event)) { event.preventDefault(); files.openMenu(source, event.currentTarget) } else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); files.leave(); void openFile(scoped, event.ctrlKey || event.metaKey) } }, tipEnter: source ? (event) => files.hover(source, event) : tooltip.enter, tipLeave: () => { files.leave(); tooltip.leave() } }} slots={{ FileIcon: (props) => <PrototypeFileIcon {...props} /> }} />
}
