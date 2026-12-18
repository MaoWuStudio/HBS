// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import type { ChatAttachmentSource, ChatFileMetadata } from '@shared/chat/chatAttachmentSource'
import type { WorkspaceFileDiff } from '@shared/workspace/workspaceFileDiff'
import type { WorkspaceTextDiff } from '@shared/workspace/workspaceTextDiff'
import { useWorkbenchStore } from '@/store'
import { insertComposerReference, type ComposerInsertionTarget } from '@/features/chat/composer/composerInsertion'
import { parseUnifiedDiff } from '@/features/diff/diffParser'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { formatBytes } from '@/features/files/components/fileViewerFormatting'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { ActionMenu } from '@/components/ui/ActionMenu'
import type { PopupAnchor } from '@/components/ui/AnchoredPopup'
import { FileHoverTemplate } from '../templates/FileHoverTemplate'
import { FileSnapshotTemplate } from '../templates/FileSnapshotTemplate'
import { usePrototypeText } from '@/i18n/usePrototypeText'

export async function readWorkbenchFileText(source: ChatAttachmentSource) {
  const file = await window.workbench.readWorkspaceFile(source.workspacePath, source.relativePath)
  if (!file.isText) {
    const value = await window.workbench.readWorkspaceOfficePreview(source.workspacePath, source.relativePath, { requestId: crypto.randomUUID(), mode: 'text' })
    if (value.kind !== 'text') throw new Error('该文件没有可复制的文本内容。')
    return value.text
  }
  if (source.startLine || file.readMode === 'metadata') {
    const chunks: string[] = []
    let line = source.startLine ?? 1
    const end = source.endLine ?? (source.startLine ? source.startLine : Infinity)
    while (line <= end) {
      const page = await window.workbench.readWorkspaceTextWindow(source.workspacePath, source.relativePath, { startLine: line, maxLines: Math.min(1200, end - line + 1) })
      chunks.push(page.content)
      if (!page.hasNext || page.endLine >= end) break
      if (page.endLine < line) throw new Error('文件读取没有继续前进，请重试。')
      line = page.endLine + 1
    }
    return chunks.join('\n')
  }
  return file.content
}

/** `extra` 只有文件行那颗 ⋯ 会传：视图偏好（自动换行等）不该出现在胶囊和文件树行的同一个源驱动菜单里。 */
interface FileMenuOptions {
  header?: boolean
  target?: ComposerInsertionTarget
  extra?: readonly { label: string; click: () => void; disabled?: boolean; checked?: boolean }[]
  zIndex?: number
  beforeAction?: () => Promise<boolean>
}
interface FileHoverOptions {
  readonly frozenDiff?: WorkspaceTextDiff
}

interface FileActions {
  openMenu: (source: ChatAttachmentSource, anchor: PopupAnchor, options?: FileMenuOptions) => void
  hover: (source: ChatAttachmentSource, event: SyntheticEvent<HTMLElement>, options?: FileHoverOptions) => void
  leave: () => void
  openFile: (source: ChatAttachmentSource, expanded?: boolean) => void
  attach: (source: ChatAttachmentSource, target?: ComposerInsertionTarget) => Promise<boolean>
  copy: (source: ChatAttachmentSource) => Promise<void>
  external: (source: ChatAttachmentSource, action?: 'open-editor' | 'open-with' | 'save-as') => Promise<void>
}
const Context = (import.meta.hot?.data.context as ReturnType<typeof createContext<FileActions | null>> | undefined)
  ?? createContext<FileActions | null>(null)
if (import.meta.hot) import.meta.hot.data.context = Context
export const WorkbenchFileActionLayer = createContext<{ menuZIndex: number; onOpenFile: () => void } | null>(null)
export function useWorkbenchFileActions() {
  const actions = useWorkbenchFileActionsOptional()
  if (!actions) throw new Error('WorkbenchFileActionsProvider is required')
  return actions
}
export function useWorkbenchFileActionsOptional() {
  const actions = useContext(Context)
  const layer = useContext(WorkbenchFileActionLayer)
  return useMemo((): FileActions | null => !actions || !layer ? actions : {
    ...actions,
    openFile(source, expanded) { actions.openFile(source, expanded); layer.onOpenFile() },
    openMenu(source, anchor, options) { actions.openMenu(source, anchor, { ...options, zIndex: layer.menuZIndex }) },
  }, [actions, layer])
}

/** File capsules, file tree rows and file headers share the same source-driven menu. */
export function WorkbenchFileActionsProvider({ children }: PropsWithChildren) {
  const uiText = usePrototypeText()
  const [menu, setMenu] = useState<{ source: ChatAttachmentSource; anchor: PopupAnchor; options: FileMenuOptions } | null>(null)
  const [hover, setHover] = useState<{ source: ChatAttachmentSource; left: number; top: number; metadata?: ChatFileMetadata; lines?: string[]; diff?: WorkspaceFileDiff; frozenDiff?: WorkspaceTextDiff; error?: string } | null>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverRevision = useRef(0)
  const hoverAnchor = useRef<HTMLElement | null>(null)
  const notify = (message: string, type: 'success' | 'error' | 'info' = 'info') => useWorkbenchStore.getState().addToast({ message, type })
  const leave = useCallback(() => {
    hoverRevision.current += 1
    if (hoverTimer.current) clearTimeout(hoverTimer.current)
    hoverTimer.current = null
    hoverAnchor.current = null
    setHover(null)
  }, [])
  useNativeSurfaceOverlay(Boolean(hover), () => Array.from(document.querySelectorAll('[data-screen-label="文件悬停卡"],[data-screen-label="变更快照浮窗"]')))
  useEffect(() => {
    // Navigation can replace a hovered link without dispatching mouseleave.
    // Cover both the delay and the in-flight read, including clicks through the passive card.
    const dismiss = () => { if (hoverAnchor.current) leave() }
    const outside = (event: Event) => {
      const anchor = hoverAnchor.current
      if (anchor && (!anchor.isConnected || !(event.target instanceof Node) || !anchor.contains(event.target))) leave()
    }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') dismiss() }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('click', dismiss, true)
    document.addEventListener('mousemove', outside, true)
    document.addEventListener('focusin', outside, true)
    document.addEventListener('scroll', dismiss, true)
    document.addEventListener('keydown', key, true)
    window.addEventListener('blur', dismiss)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('click', dismiss, true)
      document.removeEventListener('mousemove', outside, true)
      document.removeEventListener('focusin', outside, true)
      document.removeEventListener('scroll', dismiss, true)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('resize', dismiss)
      hoverRevision.current += 1
      hoverAnchor.current = null
      if (hoverTimer.current) clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
  }, [leave])
  const actions: FileActions = {
    leave,
    openMenu: (source, anchor, options = {}) => {
      leave()
      setMenu({ source, options, anchor })
    },
    hover: (source, event, options) => {
      leave()
      const revision = hoverRevision.current
      const anchor = event.currentTarget
      hoverAnchor.current = anchor
      const stillHovered = () => {
        if (hoverRevision.current !== revision) return false
        if (!anchor.isConnected) { leave(); return false }
        return true
      }
      const rect = anchor.getBoundingClientRect()
      const location = { source, left: Math.max(8, Math.min(rect.left, window.innerWidth - 340)), top: rect.bottom + 220 < window.innerHeight ? rect.bottom + 6 : Math.max(8, rect.top - 210) }
      hoverTimer.current = setTimeout(() => {
        hoverTimer.current = null
        if (!stillHovered()) return
        if (options?.frozenDiff && options.frozenDiff.lines.length > 0) {
          setHover({ ...location, frozenDiff: options.frozenDiff })
          return
        }
        if (!source.workspacePath || !window.workbench?.getChatFileMetadata) return
        setHover(location)
        void window.workbench.getChatFileMetadata(source).then(async (metadata) => {
          if (!stillHovered()) return
          if (!metadata) throw new Error(uiText('找不到该文件，原始来源路径已保留。'))
          const [text, diff] = await Promise.allSettled([
            metadata.isText ? window.workbench.readWorkspaceTextWindow(source.workspacePath, source.relativePath, { startLine: source.startLine ?? 1, maxLines: 4 }) : Promise.resolve(null),
            window.workbench.getWorkspaceFileDiff(source.workspacePath, source.relativePath),
          ])
          if (!stillHovered()) return
          setHover({ ...location, metadata, lines: text.status === 'fulfilled' ? text.value?.content.split(/\r?\n/u) : undefined, diff: diff.status === 'fulfilled' ? diff.value : undefined })
        }).catch((failure) => { if (stillHovered()) setHover({ ...location, error: String(failure) }) })
      }, 260)
    },
    openFile: (source, expanded = false) => { leave(); setMenu(null); useWorkbenchStore.getState().openWorkbenchSurface('files', { path: source.relativePath, workspacePath: source.workspacePath, startLine: source.startLine, endLine: source.endLine, ...(expanded ? { placement: 'expanded' } : {}) }) },
    attach: async (source, target) => {
      const destination = target ?? { scope: 'main' as const, sessionId: useWorkbenchStore.getState().currentSessionId }
      try {
        if (source.startLine) insertComposerReference({ kind: 'quote', quote: { text: await readWorkbenchFileText(source), sourceRole: 'user', scope: 'selection', sourceLabel: source.relativePath.split(/[\\/]/u).pop(), source } }, destination)
        else insertComposerReference({ kind: 'attachment', attachment: await window.workbench.captureChatFileAttachment(source, undefined, true) }, destination)
        leave()
        return true
      } catch (failure) { notify(failure instanceof Error ? failure.message : String(failure), 'error'); return false }
    },
    copy: async (source) => { try { await navigator.clipboard.writeText(await readWorkbenchFileText(source)) } catch (failure) { notify(String(failure), 'error') } },
    external: async (source, action) => {
      try {
        const request = { folderPath: source.workspacePath, relativePath: source.relativePath }
        const result = action ? await window.workbench.workspaceUserFileAction({ ...request, action }) : await window.workbench.openPathInSystem(request)
        if (!result.ok) throw new Error(result.message || uiText('文件操作未完成。'))
        leave()
      } catch (failure) { notify(failure instanceof Error ? failure.message : String(failure), 'error') }
    },
  }
  const run = (action: () => unknown | Promise<unknown>) => () => {
    void Promise.resolve().then(async () => {
      if (!menu?.options.beforeAction || await menu.options.beforeAction()) await action()
    }).catch((failure) => notify(String(failure), 'error'))
  }
  const items = menu ? [
    ...(!menu.options.header ? [{ label: uiText('加入会话上下文'), click: run(async () => {
      if (!await actions.attach(menu.source, menu.options.target)) return
      const target = menu.options.target
      const visible = target?.scope === 'side'
        ? [...document.querySelectorAll<HTMLElement>('[data-hbs-live-conversation]')].some(column => column.dataset.hbsLiveConversation === target.sessionId)
        : document.querySelector('[data-hbs-live-main-composer]')
      if (!visible) notify(uiText('已加入会话草稿'), 'success')
    }) }] : []),
    { label: uiText('复制路径'), click: run(async () => { await navigator.clipboard.writeText(menu.source.relativePath) }) },
    ...(!menu.options.header ? [{ label: uiText('复制文件内容'), click: run(() => actions.copy(menu.source)) }] : []),
    ...(menu.options.extra?.length ? [{ sep: true, label: '' }, ...menu.options.extra.map((item) => ({ label: item.label, disabled: item.disabled, checked: item.checked, click: item.click }))] : []),
    { sep: true, label: '' }, { label: uiText('在 VS Code 中打开'), click: run(() => actions.external(menu.source, 'open-editor')) }, { label: uiText('打开方式…'), click: run(() => actions.external(menu.source, 'open-with')) }, { label: uiText('另存为…'), click: run(() => actions.external(menu.source, 'save-as')) },
    { sep: true, label: '' }, { label: uiText('打开所在文件夹'), click: run(async () => { const relative = menu.source.relativePath.replace(/\\/gu, '/'); const parent = relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '.'; const result = await window.workbench.openPathInSystem({ folderPath: menu.source.workspacePath, relativePath: parent }); if (!result.ok) throw new Error(result.message) }) },
    { label: uiText('在资源管理器中显示'), click: run(async () => { const result = await window.workbench.revealPathInSystem({ folderPath: menu.source.workspacePath, relativePath: menu.source.relativePath }); if (!result.ok) throw new Error(result.message) }) },
  ] : []
  const frozen = hover?.frozenDiff
  const parsed = !frozen && hover?.diff?.diffText ? parseUnifiedDiff(hover.source.relativePath, hover.diff.diffText) : null
  const lines = parsed?.hunks.flatMap((hunk) => hunk.lines) ?? []
  const added = lines.filter((line) => line.type === 'add').length
  const removed = lines.filter((line) => line.type === 'del').length
  const iconSlot = (value: { path?: unknown; size?: unknown }) => <FileTypeIcon path={typeof value.path === 'string' ? value.path : ''} size={typeof value.size === 'number' ? value.size : Number(value.size) || 14} />
  return <Context.Provider value={actions}>{children}{createPortal(<>
    {menu && <ActionMenu anchor={menu.anchor} name={menu.source.relativePath.split(/[\\/]/u).pop() || menu.source.relativePath}
      screenLabel="文件右键菜单" heading zIndex={menu.options.zIndex} onDismiss={() => setMenu(null)} items={items} />}
    {hover && !menu && (frozen ? <FileSnapshotTemplate values={{ fsnapLeft: Math.min(hover.left, window.innerWidth - 568), fsnapTop: hover.top, fsnapPath: hover.source.relativePath, fsnapAdd: `+${frozen.additions}`, fsnapDel: `−${frozen.deletions}`, fsnapLines: frozen.lines.slice(0, 18).map((line) => ({ num: line.type === 'remove' ? line.oldLineNumber : (line.newLineNumber ?? line.oldLineNumber), bg: line.type === 'add' ? 'var(--success-soft)' : line.type === 'remove' ? 'var(--danger-soft)' : 'transparent', c: line.type === 'add' ? 'var(--success)' : line.type === 'remove' ? 'var(--danger)' : 'var(--text-primary)', sign: line.type === 'add' ? '+' : line.type === 'remove' ? '−' : '', text: line.content })) }} slots={{ FileIcon: iconSlot }} />
      : parsed ? <FileSnapshotTemplate values={{ fsnapLeft: Math.min(hover.left, window.innerWidth - 568), fsnapTop: hover.top, fsnapPath: hover.source.relativePath, fsnapAdd: `+${added}`, fsnapDel: `−${removed}`, fsnapLines: lines.map((line) => ({ num: line.rightNum ?? line.leftNum, bg: line.type === 'add' ? 'var(--success-soft)' : line.type === 'del' ? 'var(--danger-soft)' : 'transparent', c: line.type === 'add' ? 'var(--success)' : line.type === 'del' ? 'var(--danger)' : 'var(--text-primary)', sign: line.type === 'add' ? '+' : line.type === 'del' ? '−' : '', text: line.content })) }} slots={{ FileIcon: iconSlot }} />
        : <FileHoverTemplate values={{ fhovLeft: hover.left, fhovTop: hover.top, fhovName: hover.metadata?.name ?? hover.source.relativePath.split(/[\\/]/u).pop(), fhovPath: hover.source.relativePath, fhovMeta: hover.error || (hover.metadata ? `${hover.metadata.mimeType} · ${formatBytes(hover.metadata.byteLength)}` : uiText('正在读取…')), fhovLines: hover.lines, fhovHasStat: false, fhovHint: uiText('右键查看文件操作') }} slots={{ FileIcon: iconSlot }} />)}
  </>, document.body)}</Context.Provider>
}
