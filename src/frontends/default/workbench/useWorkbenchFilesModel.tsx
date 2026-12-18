// SPDX-License-Identifier: MPL-2.0
import { contextMenuAnchor } from '@/components/ui/ActionMenu'
import { sceneFormat } from '@shared/workspace/scenePreview'
import { useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react'
import type { WorkspaceTextFileWindow, WorkspaceFileNode, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import type { WorkspaceFileDiff } from '@shared/workspace/workspaceFileDiff'
import type { WorkspaceGitReviewFile } from '@shared/workspace/workspaceGitReview'
import { officeColumnLabel, officeRangeLabel } from '@shared/workspace/officeFilePreview'
import { useWorkbenchStore, type Workspace } from '@/store'
import { useFilesViewWorkspaceController } from '@/features/files/FilesViewWorkspaceController'
import { useFilesViewMutationController } from '@/features/files/FilesViewMutationController'
import { parseUnifiedDiff } from '@/features/diff/diffParser'
import { locateFileAnnotationMarkers } from '@/features/files/fileAnnotationAnchors'
import type { FileTextSelection } from '@/features/files/fileTextSelection'
import { insertComposerReference, type ComposerInsertionTarget } from '@/features/chat/composer/composerInsertion'
import { formatBytes } from '@/features/files/components/fileViewerFormatting'
import type { FileTreeTemplateValues } from '../templates/FileTreeTemplate'
import type { WorkbenchDockTemplateValues } from '../templates/WorkbenchDockTemplate'
import type { FilesPageTemplateValues } from '../templates/FilesPageTemplate'
import type { PrototypeTooltip } from '../shell/PrototypeUi'
import { useWorkbenchFileActions, readWorkbenchFileText } from './WorkbenchFileActions'
import { useFileTextViewWrap, codeViewWrapValues } from './codeViewWrap'
import type { WorkbenchStructuredPreviewKind } from './WorkbenchStructuredPreview'
import { classifyWorkspaceMediaSiblingKind } from './useWorkspaceMediaSiblings'
import { useWorkbenchFileAnnotations } from './useWorkbenchFileAnnotations'
import { useWorkbenchOfficePreview } from './useWorkbenchOfficePreview'
import type { DocumentPreviewHandle } from '@/features/files/components/DocumentPreviewControls'
import { useWorkbenchSyntaxTokens } from './useWorkbenchSyntaxTokens'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { normalizePathKey } from '@/features/workspace/workspaceDisplayNames'
import { scanQuickOpenFiles } from '@/features/workspace/quickOpenFileSearch'
import { registerFileEditorNavigation, openWorkspaceSourceEditor } from '@/features/files/fileEditorNavigation'
import { resolveFileWorkspace } from '@/features/files/fileWorkspace'

export function useWorkbenchFilesModel({ visible, width, expanded, ensureSideSession, tooltip, gitFiles = [], gitWorkspacePath, browseWorkspace }: {
  visible: boolean; width: number; expanded: boolean; ensureSideSession: () => Promise<string | null>; tooltip: PrototypeTooltip; gitFiles?: readonly Pick<WorkspaceGitReviewFile, 'path' | 'status'>[]; gitWorkspacePath?: string; browseWorkspace?: Workspace | null
}) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const controller = useFilesViewWorkspaceController({ embedded: true, browseWorkspace })
  const mutations = useFilesViewMutationController(controller, { visible, keyboardShortcuts: false })
  const actions = useWorkbenchFileActions()
  const workspacePath = controller.activeWorkspacePath
  const workspaceGitFiles = gitWorkspacePath && normalizePathKey(gitWorkspacePath) === normalizePathKey(workspacePath) ? gitFiles : []
  const path = controller.selectedFile
  const editorNavigationPending = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => registerFileEditorNavigation(async source => {
    if (editorNavigationPending.current) return false
    editorNavigationPending.current = true
    const before = useWorkbenchStore.getState().filesWorksurface
    try {
      if (!resolveFileWorkspace(useWorkbenchStore.getState(), source.workspacePath)) throw new Error(t('files.sourceEditor.unavailable'))
      const sameFile = normalizePathKey(source.workspacePath) === normalizePathKey(workspacePath) && source.relativePath === path
      if (!sameFile && !await controller.handleBeforeWorkspaceChange()) return false
      if (!mounted.current) return false
      const state = useWorkbenchStore.getState()
      if (state.filesWorksurface.selectedPath !== before.selectedPath || state.filesWorksurface.workspacePath !== before.workspacePath) return false
      if (!resolveFileWorkspace(state, source.workspacePath)) throw new Error(t('files.sourceEditor.unavailable'))
      state.openWorkbenchSurface('files', { path: source.relativePath, workspacePath: source.workspacePath, editor: true, placement: 'expanded' })
      return true
    } finally { editorNavigationPending.current = false }
  }), [controller.handleBeforeWorkspaceChange, path, t, workspacePath])
  const resource = controller.currentFileResource
  const exactFile = resource?.path.replace(/\\/gu, '/') === path.replace(/\\/gu, '/') ? resource : null
  const lastSettledMediaRef = useRef<{ workspacePath: string; file: WorkspaceFileResource } | null>(null)
  if (!workspacePath || !path) {
    lastSettledMediaRef.current = null
  } else if (exactFile) {
    if (exactFile.kind === 'image' || exactFile.kind === 'video' || exactFile.kind === 'audio') {
      lastSettledMediaRef.current = { workspacePath, file: exactFile }
    } else {
      lastSettledMediaRef.current = null
    }
  }
  const targetMediaKind = path && !/\.svg$/iu.test(path) ? classifyWorkspaceMediaSiblingKind(path) : null
  const retainedMediaFile = (
    exactFile === null
    && Boolean(path)
    && controller.fileLoading
    && !controller.fileError
    && lastSettledMediaRef.current?.workspacePath === workspacePath
    && targetMediaKind !== null
    && lastSettledMediaRef.current.file.kind === targetMediaKind
  ) ? lastSettledMediaRef.current.file : null
  const file = exactFile ?? retainedMediaFile
  const key = `${workspacePath}\n${path}\n${file?.lastModifiedAt ?? ''}\n${file?.byteLength ?? ''}`
  const currentKey = useRef(key)
  currentKey.current = key
  const [treeOpen, setTreeOpen] = useState(() => {
    try {
      return window.localStorage.getItem('hbs-panel-tree') !== '0'
    } catch {
      return true
    }
  })
  useEffect(() => { if (visible && !path) setTreeOpen(true) }, [visible, path])
  const [treeFilter, setTreeFilter] = useState('')
  const [filteredFiles, setFilteredFiles] = useState<WorkspaceFileNode[]>([])
  const [treeRenderLimit, setTreeRenderLimit] = useState(300)
  const [filterBusy, setFilterBusy] = useState(false)
  const [filterError, setFilterError] = useState('')
  const [unreadablePaths, setUnreadablePaths] = useState<string[]>([])
  const filtering = Boolean(treeFilter.trim())
  useEffect(() => { setTreeFilter(''); setTreeRenderLimit(300) }, [workspacePath])
  useEffect(() => { setTreeRenderLimit(300) }, [treeFilter])
  useEffect(() => {
    setFilteredFiles([]); setFilterBusy(false); setFilterError(''); setUnreadablePaths([])
    if (!visible || !filtering || !workspacePath) return
    const abort = new AbortController()
    const accumulated: WorkspaceFileNode[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    const flushAccumulated = () => {
      flushTimer = null
      if (!abort.signal.aborted) setFilteredFiles(accumulated.slice())
    }
    setFilterBusy(true)
    void scanQuickOpenFiles({ signal: abort.signal,
      closePage: window.workbench.closeWorkspaceDirectoryPage,
      readPage: (relativePath, cursor) => window.workbench.listWorkspaceDirectoryPage(workspacePath, relativePath, cursor, controller.workspaceFileOperationContext ?? undefined),
      onFiles: (batch) => {
        if (!batch.length) return
        const wasEmpty = accumulated.length === 0
        for (const item of batch) accumulated.push(item)
        if (wasEmpty) {
          flushAccumulated()
        } else if (flushTimer === null) {
          flushTimer = setTimeout(flushAccumulated, 120)
        }
      },
    }).then((paths) => {
      if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null }
      if (!abort.signal.aborted) { setFilteredFiles(accumulated); setUnreadablePaths(paths) }
    })
      .catch((failure) => {
        if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null }
        if (!abort.signal.aborted) {
          if (accumulated.length > 0) setFilteredFiles(accumulated)
          setFilterError(String(failure))
        }
      })
      .finally(() => { if (!abort.signal.aborted) setFilterBusy(false) })
    return () => {
      if (flushTimer !== null) clearTimeout(flushTimer)
      abort.abort()
    }
  }, [visible, filtering, workspacePath, controller.workspaceFileOperationContext])
  const [codeWrap, setFileWrap] = useFileTextViewWrap(path)
  const [markdownMode, setMarkdownMode] = useState<'render' | 'source'>('render')
  const [markdownFull, setMarkdownFull] = useState<{ key: string; text: string } | null>(null)
  const [showDiff, setShowDiff] = useState(false)
  const [fileDiff, setFileDiff] = useState<{ key: string; value: WorkspaceFileDiff } | null>(null)
  const [textWindow, setTextWindow] = useState<{ key: string; value: WorkspaceTextFileWindow } | null>(null)
  const [reading, setReading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [selectionState, setSelectionState] = useState<{ key: string; value: FileTextSelection } | null>(null)
  const selection = selectionState?.key === key ? selectionState.value : null
  const setSelection = (value: FileTextSelection | null) => setSelectionState(value ? { key, value } : null)
  const [creatingFile, setCreatingFile] = useState<{ parent: string; name: string } | null>(null)
  const [selectedDirectory, setSelectedDirectory] = useState<string | null>(null)
  useEffect(() => setSelectedDirectory(null), [workspacePath])
  const [creatingBusy, setCreatingBusy] = useState(false)
  const readEpoch = useRef(0)
  const codeRoot = useRef<HTMLDivElement>(null)
  const documentPreview = useRef<DocumentPreviewHandle>(null)
  const [previewControlsHost, setPreviewControlsHost] = useState<HTMLSpanElement | null>(null)
  const sheetViewport = useRef<HTMLDivElement>(null)
  const location = { workspacePath, relativePath: path }
  const isCsvFile = Boolean(file?.isText && /\.csv$/iu.test(path))
  const office = useWorkbenchOfficePreview({ file: isCsvFile ? null : file, workspacePath, context: controller.workspaceFileOperationContext, visible })
  const annotations = useWorkbenchFileAnnotations({ workspacePath, relativePath: path, operationContext: controller.workspaceFileOperationContext, file, visible, requestedAnnotationId: controller.filesWorksurface.annotationId, navigationToken: controller.filesWorksurface.openedAt })
  const page = textWindow?.key === key ? textWindow.value : null
  const content = page?.content ?? file?.content ?? ''
  const isMarkdown = /\.(?:md|mdx|markdown|mdown|mkd)$/iu.test(path)
  const isSvg = Boolean(file && (file.mimeType === 'image/svg+xml' || /\.svg$/iu.test(path)))
  const isDelimited = isCsvFile
  const isNotebook = Boolean(file?.isText && /\.ipynb$/iu.test(path))
  const isZipArchive = Boolean(file?.zipArchive)
  const isOffice = office.isOffice
  const markdownContent = markdownFull?.key === key ? markdownFull.text : file?.content ?? ''
  const markdownRendered = Boolean(isMarkdown && markdownMode === 'render' && (file?.readMode !== 'metadata' || markdownFull?.key === key))
  const svgRendered = Boolean(isSvg && (markdownMode === 'render' || !file?.isText))
  const structuredKind: WorkbenchStructuredPreviewKind | null = isZipArchive
    ? 'zip'
    : (!office.isOffice && markdownMode === 'render' && file?.readMode !== 'metadata'
        ? (isDelimited ? 'delimited' : isNotebook ? 'notebook' : null)
        : null)
  const isImage = Boolean(file?.kind === 'image' && (!isSvg || svgRendered))
  const isScene = Boolean(file && sceneFormat(file.path) && (!file.isText || markdownMode === 'render'))
  const supportsPreviewToggle = Boolean(file?.isText && sceneFormat(file.path) || isMarkdown || (isSvg && file?.isText) || isDelimited || isNotebook)
  const previewRendered = Boolean(isScene || markdownRendered || svgRendered || (structuredKind !== null && structuredKind !== 'zip'))
  const isCode = Boolean(!isScene && file?.isText && !markdownRendered && !svgRendered && !structuredKind && !office.isOffice)
  const codeTokens = useWorkbenchSyntaxTokens(content, path, visible && isCode && !showDiff && !controller.filesWorksurface.editor)
  const selected = office.selection ?? selection
  const fileCopy = useCopyFeedback(`${key}\n${selected?.text ?? content}`)
  const lines = content.split(/\r?\n/u)
  const firstLine = page?.startLine ?? 1
  const lineCount = page?.totalLines ?? lines.length
  const liveAnnotations = annotations.summaries.filter((annotation) => !annotation.resolved)
  const markers = useMemo(() => file?.readMode === 'metadata'
    ? liveAnnotations.flatMap((annotation, index) => annotation.selection && annotation.selection.startLine >= firstLine && annotation.selection.startLine < firstLine + lines.length ? [{ id: annotation.id, line: annotation.selection.startLine, number: index + 1 }] : [])
    : locateFileAnnotationMarkers(content, liveAnnotations), [content, annotations.summaries, file?.readMode, firstLine, lines.length])
  const currentDiff = fileDiff?.key === key ? fileDiff.value : null
  const diffLines = useMemo(() => currentDiff ? parseUnifiedDiff(path, currentDiff.diffText)?.hunks.flatMap((hunk) => hunk.lines) ?? [] : [], [currentDiff, path])
  const additions = diffLines.filter((line) => line.type === 'add').length
  const deletions = diffLines.filter((line) => line.type === 'del').length
  const hasDiff = Boolean(currentDiff?.diffText)

  const loadWindow = async (startLine: number) => {
    if (!workspacePath || !path) return
    const epoch = ++readEpoch.current
    setReading(true); setPreviewError(null)
    try {
      const value = await window.workbench.readWorkspaceTextWindow(workspacePath, path, { startLine, maxLines: 1200 }, controller.workspaceFileOperationContext)
      if (currentKey.current === key && epoch === readEpoch.current) { setTextWindow({ key, value }); setSelection(null) }
    } catch (failure) { if (currentKey.current === key && epoch === readEpoch.current) setPreviewError(String(failure)) }
    finally { if (currentKey.current === key && epoch === readEpoch.current) setReading(false) }
  }
  useEffect(() => {
    setTextWindow(null); setSelection(null); setShowDiff(false); setPreviewError(null); setMarkdownFull(null); setCreatingFile(null)
    setMarkdownMode(file?.readMode === 'metadata' && !(file?.mimeType === 'image/svg+xml' || /\.svg$/iu.test(path)) ? 'source' : 'render')
    return () => { readEpoch.current += 1 }
  }, [key])
  useEffect(() => {
    if (visible && file?.isText && file.readMode === 'metadata') void loadWindow(Math.max(1, (controller.filesWorksurface.startLine ?? 1) - 5))
  }, [visible, key, file?.isText, file?.readMode, controller.filesWorksurface.openedAt])
  useEffect(() => {
    if (!visible || !workspacePath || !path || !exactFile?.isText) {
      setFileDiff(null)
      return
    }
    let disposed = false
    void window.workbench.getWorkspaceFileDiff(workspacePath, path, controller.workspaceFileOperationContext).then((value) => { if (!disposed) setFileDiff({ key, value }) }).catch(() => { if (!disposed) setFileDiff(null) })
    return () => { disposed = true }
  }, [visible, key, workspacePath, path, exactFile?.isText, controller.workspaceFileOperationContext])
  const notify = (message: string, type: 'success' | 'error' | 'info' = 'info') => controller.addToast({ message, type })
  const destination = async (): Promise<ComposerInsertionTarget | undefined> => {
    if (!expanded) return undefined
    const sessionId = await ensureSideSession()
    if (!sessionId) return undefined
    return { scope: 'side', sessionId }
  }
  const finishInsert = (target: ComposerInsertionTarget | undefined) => {
    setSelection(null); office.clearSelection()
    if (target?.scope === 'side') useWorkbenchStore.getState().openWorkbenchSurface('session')
    else if (!document.querySelector('[data-hbs-live-main-composer]')) notify(uiText('已加入会话草稿'), 'success')
  }
  const addSelection = async () => {
    if (!selected?.text || !workspacePath || !path) return
    const target = await destination()
    if (expanded && !target) return
    insertComposerReference({ kind: 'quote', quote: { sourceRole: 'user', scope: 'selection', text: selected.text,
      sourceLabel: selected.sourceLabel ?? (controller.currentFileDirty ? uiText('{{name}}（未保存草稿）', { name: path.split(/[\\/]/u).pop() || path }) : path.split(/[\\/]/u).pop() || path),
      source: { ...location, ...(selected.startLine ? { startLine: selected.startLine, endLine: selected.endLine ?? selected.startLine } : {}) },
    } }, target)
    finishInsert(target)
  }
  const addFile = async () => {
    if (!file || !workspacePath) return
    const target = await destination()
    if (expanded && !target) return
    if (controller.currentFileDirty) insertComposerReference({ kind: 'quote', quote: { sourceRole: 'user', scope: 'selection', text: file.content, sourceLabel: uiText('{{name}}（未保存草稿）', { name: path.split(/[\\/]/u).pop() || path }), source: location } }, target)
    else if (!await actions.attach(location, target)) return
    finishInsert(target)
  }
  const sendAnnotations = async () => {
    const mainSessionId = useWorkbenchStore.getState().currentSessionId
    const target = expanded ? await destination() : { scope: 'main', sessionId: mainSessionId } as const
    if (!target) return
    const state = useWorkbenchStore.getState()
    const existingAttachments = target.scope === 'main' && target.sessionId === state.currentSessionId ? state.pendingAttachments : undefined
    let insertedQuotes = false
    await annotations.captureReferences(insertions => {
      for (const insertion of insertions) insertComposerReference(insertion, target)
      if (!insertedQuotes) { insertedQuotes = true; finishInsert(target) }
    }, existingAttachments)
  }
  const copy = async () => {
    try {
      await fileCopy.copy(async () => {
        const value = selected?.text ?? (office.data ? await office.fullText() : controller.currentFileDirty ? file?.content ?? '' : await readWorkbenchFileText(location))
        await navigator.clipboard.writeText(value)
      })
    } catch (failure) { notify(String(failure), 'error') }
  }
  const toggleMarkdown = async () => {
    if (markdownMode === 'render') { setMarkdownMode('source'); return }
    if (isMarkdown && file?.readMode === 'metadata' && markdownFull?.key !== key) {
      setReading(true)
      try { const text = await readWorkbenchFileText(location); if (currentKey.current === key) setMarkdownFull({ key, text }) }
      catch (failure) { if (currentKey.current === key) { setPreviewError(String(failure)); return } }
      finally { if (currentKey.current === key) setReading(false) }
    }
    if (currentKey.current === key) setMarkdownMode('render')
  }
  const captureSelection = (event: SyntheticEvent<HTMLElement>) => {
    const range = window.getSelection()
    if (!range || range.isCollapsed || !range.rangeCount || !event.currentTarget.contains(range.anchorNode) || !event.currentTarget.contains(range.focusNode)) { setSelection(null); return }
    const text = range.toString()
    if (!text.trim()) { setSelection(null); return }
    const first = range.anchorNode instanceof Element ? range.anchorNode : range.anchorNode?.parentElement
    const last = range.focusNode instanceof Element ? range.focusNode : range.focusNode?.parentElement
    const a = Number(first?.closest<HTMLElement>('[data-file-line]')?.dataset.fileLine)
    const b = Number(last?.closest<HTMLElement>('[data-file-line]')?.dataset.fileLine)
    const rectangle = range.getRangeAt(0).getBoundingClientRect()
    setSelection({ text, sourceLabel: path.split(/[\\/]/u).pop(), ...(a && b ? { startLine: Math.min(a, b), endLine: Math.max(a, b) } : {}), rect: { left: rectangle.left, right: rectangle.right, top: rectangle.top, bottom: rectangle.bottom } })
  }
  const selectFile = (selectedPath: string) => {
    setSelectedDirectory(null)
    controller.setSelectedFile(selectedPath)
    controller.setSessionFocus({ path: selectedPath, source: 'files' })
    controller.openFileInWorksurface(selectedPath, 'files')
    void controller.loadFileContent(workspacePath, selectedPath)
  }
  const allNodes = new Map<string, WorkspaceFileNode>()
  const collect = (nodes: readonly WorkspaceFileNode[]) => { for (const node of nodes) { allNodes.set(node.path, node); if (node.children) collect(node.children) } }
  collect(controller.worksurfaceTree)
  useEffect(() => {
    if (!visible || !workspacePath) return
    for (const folderPath of controller.expandedFolderPaths) {
      const folder = allNodes.get(folderPath)
      if (folder?.isFolder && folder.children === undefined) void controller.loadFolderChildren(folderPath, { workspacePath })
    }
  }, [visible, workspacePath, controller.worksurfaceTree, controller.expandedFolderPaths, controller.loadFolderChildren])
  const startNewFile = () => { const node = allNodes.get(path); const parent = selectedDirectory ?? (node?.isFolder ? path : path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''); setCreatingFile({ parent, name: '' }); setTreeOpen(true); if (parent && !controller.expandedFolderPaths.includes(parent)) void controller.persistFileExplorerExpandedPaths(workspacePath, [...controller.expandedFolderPaths, parent]) }
  const importExternalFromPicker = async () => {
    if (!workspacePath) return
    const node = allNodes.get(path)
    const targetParent = selectedDirectory ?? (node?.isFolder ? path : path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
    let selectedToken: Awaited<ReturnType<NonNullable<Window['workbench']['selectWorkspaceExternalImportSource']>>> | undefined
    try {
      selectedToken = await window.workbench?.selectWorkspaceExternalImportSource?.()
    } catch (failure) {
      const msg = failure instanceof Error ? failure.message : String(failure)
      if (!/cancel/iu.test(msg)) notify(msg, 'error')
      return
    }
    if (!selectedToken) return
    try {
      await mutations.handleImportExternalEntry({ name: selectedToken.name, sourceToken: selectedToken.token }, targetParent)
    } catch {
      // Error toast already emitted by handleImportExternalEntry.
    }
  }
  const dropExternalFiles = async (droppedFiles: readonly File[], targetParentPath: string) => {
    if (!workspacePath || !droppedFiles.length) return
    for (const droppedFile of droppedFiles) {
      let registered: Awaited<ReturnType<NonNullable<Window['workbench']['registerDroppedFileImportSource']>>> | undefined
      try {
        registered = await window.workbench?.registerDroppedFileImportSource?.(droppedFile)
      } catch (failure) {
        notify(failure instanceof Error ? failure.message : String(failure), 'error')
        continue
      }
      if (!registered) {
        notify(uiText('无法获取外部文件本地路径：{{name}}', { name: droppedFile.name }), 'error')
        continue
      }
      try {
        await mutations.handleImportExternalEntry({ name: registered.name, sourceToken: registered.token }, targetParentPath)
      } catch {
        // Error toast already emitted by handleImportExternalEntry; isolate per-item failure.
      }
    }
  }
  const moveOrCopyTreeEntry = (sourcePath: string, targetParentPath: string, copy: boolean) => {
    if (!workspacePath) return
    if (copy) {
      void mutations.handleCopyEntry(sourcePath, targetParentPath).catch(() => {
        // Error toast already emitted by handleCopyEntry.
      })
    } else {
      void mutations.handleMoveEntry(sourcePath, targetParentPath).catch(() => {
        // Error toast already emitted by handleMoveEntry.
      })
    }
  }
  const createFile = async () => {
    if (!creatingFile?.name.trim() || creatingBusy) return
    setCreatingBusy(true)
    try { await mutations.handleCreateEntry('file', [creatingFile.parent, creatingFile.name.trim()].filter(Boolean).join('/')); setCreatingFile(null) }
    catch (failure) { notify(String(failure), 'error') }
    finally { setCreatingBusy(false) }
  }
  const editor = creatingFile && <input aria-label={uiText('新文件名称')} value={creatingFile.name} autoFocus disabled={creatingBusy} onChange={(event) => setCreatingFile((current) => current ? { ...current, name: event.target.value } : null)} onKeyDown={(event) => { event.stopPropagation(); if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void createFile() }; if (event.key === 'Escape') setCreatingFile(null) }} style={{ width: '100%', height: 22, padding: '0 4px', border: '1px solid var(--focus-border)', borderRadius: 4, font: 'inherit', background: 'var(--surface-1)', color: 'var(--text-primary)' }} />
  const fullNodeList: NonNullable<FileTreeTemplateValues['nodeList']>[number][] = []
  const newRow = (depth: number) => ({ path: `${creatingFile?.parent}/`, name: editor, isFile: true, isFolder: false, indent: 8 + depth * 16, bg: 'var(--selected)', color: 'var(--text-primary)', weight: 400 })
  const visit = (nodes: readonly WorkspaceFileNode[], depth: number) => { for (const node of nodes) {
    const on = (selectedDirectory ?? path) === node.path, open = controller.expandedFolderPaths.includes(node.path)
    const change = workspaceGitFiles.find((file) => file.path === node.path)
    fullNodeList.push({ path: node.path, name: node.name, isFolder: node.isFolder, isFile: !node.isFolder, indent: 8 + depth * 16, bg: on ? 'var(--selected)' : 'transparent', weight: on ? 500 : 400, color: on ? 'var(--text-primary)' : 'var(--text-secondary)', rot: open ? '90deg' : '0deg',
      hasBadge: Boolean(change), badge: change?.status === 'added' ? 'A' : change?.status === 'deleted' ? 'D' : 'M', badgeTitle: change?.status === 'added' ? t('prototype.workbenchData.added') : change?.status === 'deleted' ? t('prototype.workbenchData.deleted') : uiText('已修改'), badgeColor: change?.status === 'added' ? 'var(--success)' : change?.status === 'deleted' ? 'var(--danger)' : 'var(--warning-text)', badgeBg: change?.status === 'added' ? 'var(--success-soft)' : change?.status === 'deleted' ? 'var(--danger-soft)' : 'var(--warning-soft)',
      click: () => { if (node.isFolder) { setSelectedDirectory(node.path); void controller.persistFileExplorerExpandedPaths(workspacePath, open ? controller.expandedFolderPaths.filter((value) => value !== node.path) : [...controller.expandedFolderPaths, node.path]); if (!open) void controller.loadFolderChildren(node.path) } else selectFile(node.path) },
      more: (event) => { event.stopPropagation(); actions.openMenu({ workspacePath, relativePath: node.path }, event.currentTarget) },
    })
    if (node.isFolder && open) { if (creatingFile?.parent === node.path) fullNodeList.push(newRow(depth + 1)); if (node.children) visit(node.children, depth + 1) }
  } }
  if (creatingFile && !creatingFile.parent) fullNodeList.push(newRow(0))
  visit(filtering ? filteredFiles.filter((node) => node.path.toLocaleLowerCase().includes(treeFilter.trim().toLocaleLowerCase())).map((node) => ({ ...node, name: node.path })) : controller.worksurfaceTree, 0)
  const nodeList: NonNullable<FileTreeTemplateValues['nodeList']>[number][] = fullNodeList.length > treeRenderLimit
    ? [
        ...fullNodeList.slice(0, treeRenderLimit),
        {
          path: '__load_more_tree_items__',
          name: uiText('显示更多条目（已显示 {{shown}} / {{total}}）', { shown: treeRenderLimit, total: fullNodeList.length }),
          isFolder: false,
          isFile: true,
          indent: 8,
          bg: 'transparent',
          weight: 400,
          color: 'var(--accent)',
          click: () => setTreeRenderLimit((limit) => limit + 300),
        },
      ]
    : fullNodeList
  const treeValues = (compact: boolean): FileTreeTemplateValues => ({ pad: compact ? '0 6px 8px 6px' : '0 10px 8px 10px', rowH: compact ? '26px' : '28px', fs: compact ? '12px' : '12.5px', count: uiText('已载入 {{count}}', { count: [...allNodes.values()].filter((node) => !node.isFolder).length }), nodeList,
    pinnedList: controller.pinnedFilePaths.filter((item) => !filtering || item.toLocaleLowerCase().includes(treeFilter.trim().toLocaleLowerCase())).map((item) => ({ path: item, label: item.split(/[\\/]/u).pop(), bg: path === item ? 'var(--selected)' : 'transparent', weight: path === item ? 500 : 400, color: 'var(--text-primary)', click: () => selectFile(item) })),
  })
  const codeLines: NonNullable<FilesPageTemplateValues['codeLines']>[number][] = codeTokens.map((tokens, index) => {
    const number = firstLine + index
    const marker = markers.find((item) => item.line === number)
    const highlighted = Boolean(selected?.startLine && number >= selected.startLine && number <= (selected.endLine ?? selected.startLine))
    return { num: number, code: true, fold: false, numColor: highlighted ? 'var(--accent)' : 'var(--text-faint)', bg: highlighted ? 'var(--accent-soft)' : 'transparent', bar: highlighted ? 'var(--accent)' : 'transparent', tokens,
      bubble: Boolean(selected?.endLine === number || selected?.startLine === number && selected.endLine === undefined), annoBadge: Boolean(marker), annoNo: marker?.number, annoTip: marker ? uiText('第 {{count}} 条批注', { count: marker.number }) : '', annoOpen: () => { if (marker) void annotations.open(marker.id) }, annoComposeOn: false, annoThreadOn: false,
    }
  })
  if (page?.hasPrevious) codeLines.unshift({ fold: true, code: false, text: uiText('读取前面的内容 · 第 {{line}} 行起', { line: Math.max(1, page.startLine - 1200) }), click: () => { void loadWindow(Math.max(1, page.startLine - 1200)) } })
  if (page?.hasNext) codeLines.push({ fold: true, code: false, text: reading ? uiText('正在读取…') : uiText('继续读取 · 第 {{line}} 行起', { line: page.endLine + 1 }), click: () => { if (!reading) void loadWindow(page.endLine + 1) } })
  const sheet = office.data?.kind === 'sheet' ? office.data : null
  const sheetInfo = sheet?.sheets[sheet.sheetIndex]
  const range = office.range
  const sheetColumns = sheet ? Array.from({ length: sheet.columnCount }, (_, index) => ({ w: '120px', name: officeColumnLabel(sheet.columnOffset + index) })) : []
  const sheetRows = sheet ? Array.from({ length: sheet.rowCount }, (_, rowIndex) => ({ num: sheet.rowOffset + rowIndex + 1, cells: Array.from({ length: sheet.columnCount }, (_, columnIndex) => {
    const row = sheet.rowOffset + rowIndex, column = sheet.columnOffset + columnIndex
    const cell = office.cells.get(`${row}:${column}`)
    const selected = Boolean(range && row >= range.startRow && row <= range.endRow && column >= range.startColumn && column <= range.endColumn)
    return { text: cell?.text ?? '', w: '120px', justify: cell?.numeric ? 'flex-end' : 'flex-start', bg: selected ? 'var(--accent-soft)' : row === 0 ? 'var(--surface-2)' : 'var(--surface-1)', ring: selected ? 'inset 0 0 0 1px var(--accent)' : 'none', font: cell?.numeric ? "'JetBrains Mono','Cascadia Code',Consolas,monospace" : 'inherit', weight: row === 0 ? 500 : 400, badge: false,
      click: (event: SyntheticEvent<HTMLElement>) => office.selectCell(row, column, (event.nativeEvent as MouseEvent).shiftKey, event.currentTarget),
    }
  }) })) : []
  const selectedLineCount = selected?.startLine ? (selected.endLine ?? selected.startLine) - selected.startLine + 1 : selected?.text.split(/\r?\n/u).length ?? 0
  const setPanelTree = () => setTreeOpen((value) => {
    try {
      window.localStorage.setItem('hbs-panel-tree', value ? '0' : '1')
    } catch {
      // Ignore storage quota/security errors while updating panel tree toggle in memory.
    }
    return !value
  })
  // 空态（没打开文件）那一段面包屑：工作区绝对路径。灰一档表示它不是当前文件，
  // 点一下把文件树打开（和文件面包屑同一个动作）；full 会成为 title，窄面板里被省略时悬停还能看到全路径。
  const rootCrumb = { name: workspacePath || uiText('选择工作区'), full: workspacePath, sep: false, flexRule: '0 1 auto', minW: 0, color: 'var(--text-tertiary)', weight: 400, cursor: 'pointer', click: () => setTreeOpen(true) }
  const fileError = controller.fileError || controller.treeError || previewError || office.error
  const lineLabel = (count: number) => count === 1 ? uiText('1 行') : uiText('{{count}} 行', { count })
  const fileMetadata = fileError || (reading ? uiText('正在读取…') : `${lineLabel(lineCount)} · ${file?.encoding || '—'} · ${formatBytes(file?.byteLength)}`)
  const values: WorkbenchDockTemplateValues & FilesPageTemplateValues = {
    crumbPath: path, panelCrumb: width < 380 ? path.split(/[\\/]/u).pop() ?? '' : path, showFolderIcon: Boolean(path),
    // 行里固定控件大约吃掉 300px，剩给路径的不到 260px 时逐段排不开（段被压成 0 宽、分隔线却还在，会变成「////useWorkbenc」），
    // 所以窄时只产出末段：结构不变、只是数据短，切形态时兄弟节点不位移。
    // 没打开文件时这条行也在，顶的是工作区根路径：以前整行不挂，开文件时凭空多出 32px 把底下全部往下顶（PROMPT-W7轮）。
    crumbs: path ? (width < 560 ? path.split('/').filter(Boolean).slice(-1) : path.split('/').filter(Boolean)).map((name, index, all) => ({ name, full: path, sep: index < all.length - 1, flexRule: '0 1 auto', minW: 0, color: index === all.length - 1 ? 'var(--text-primary)' : 'var(--text-tertiary)', weight: index === all.length - 1 ? 500 : 400, cursor: 'pointer', click: () => setTreeOpen(true) })) : [rootCrumb],
    // 外部编辑器 / ⋯ 这两颗靠它收掉：空态没有作用对象，留着只是两颗点了没反应的钮。
    fileToolsOn: Boolean(path),
    pfTreeOn: treeOpen, pfBodyOn: true, pfTreeFlex: 'none', pfTreeW: '192px', pfTreeBd: '1px solid var(--border-subtle)', pfTreeColor: treeOpen ? 'var(--text-primary)' : 'var(--text-tertiary)', pfTreeBg: treeOpen ? 'var(--selected)' : 'transparent', pfTreeToggle: setPanelTree, tipFileTree: tooltip(uiText('文件树')),
    isMarkdownFile: supportsPreviewToggle, isMdRender: markdownRendered, mdBtnShowCode: previewRendered, mdIsSource: Boolean(supportsPreviewToggle && !previewRendered), mdToggle: () => { void toggleMarkdown() }, mdToggleLabel: previewRendered ? uiText('切到源码') : uiText('切到预览'),
    pfWrapToggleOn: Boolean((isCode && !showDiff) || (hasDiff && showDiff)), toggleFileWrap: () => setFileWrap(!codeWrap),
    pfHasDiff: hasDiff, pfDiffOn: hasDiff && showDiff, pfDiff: hasDiff && showDiff, pfDiffToggle: () => setShowDiff((value) => !value), pfDiffLabel: uiText('变更 +{{added}} −{{removed}}', { added: additions, removed: deletions }), pfDiffColor: showDiff ? 'var(--text-primary)' : 'var(--text-tertiary)', pfDiffWeight: showDiff ? 500 : 400, pfDiffBg: showDiff ? 'var(--selected)' : 'transparent', pfWide: width >= 380, pfAdd: `+${additions}`, pfDel: `−${deletions}`, pfPreviewDisplay: showDiff ? 'none' : 'block', pfDiffMeta: uiText('工作树变更 · {{path}}', { path }), pfDiffLines: diffLines.map((line) => ({ num: line.rightNum ?? line.leftNum, text: line.content, bg: line.type === 'add' ? 'var(--success-soft)' : line.type === 'del' ? 'var(--danger-soft)' : 'transparent', sign: line.type === 'add' ? '+' : line.type === 'del' ? '−' : '', c: line.type === 'add' ? 'var(--success)' : line.type === 'del' ? 'var(--danger)' : 'var(--text-primary)' })),
    fileGoDiff: () => useWorkbenchStore.getState().openWorkbenchSurface('diff', { path, workspacePath, placement: 'expanded' }), fileCopyOn: Boolean(file?.isText || sheet || office.data?.kind === 'document'), fileCopied: fileCopy.copied, fileCtxOn: Boolean(file), copyFileContent: () => { void copy() }, addFileToCtx: () => { void addFile() }, tipFileCtx: tooltip(uiText('加入会话上下文')), tipFileMore: tooltip(uiText('更多文件操作')),
    // 「自动换行」只在文件行那一次 ⋯ 里追加：胶囊、文件树行走的是同一个源驱动菜单，视图偏好不该混进去。
    moreFileActions: (event) => { if (path) actions.openMenu(location, event.currentTarget, { header: true, extra: [...(controller.currentFileEditable || controller.activeOpenStrategy?.viewerId === 'large-text' ? [{ label: t('files.sourceEditor.edit'), click: () => { void openWorkspaceSourceEditor(location).catch(failure => notify(String(failure), 'error')) } }] : []), ...(documentPreview.current?.getActions() ?? []), ...(isCode || hasDiff ? [{ label: uiText('自动换行'), checked: codeWrap, click: () => setFileWrap(!codeWrap) }] : [])] }) }, openExternal: () => { void actions.external(location) }, openWithSystem: () => { void actions.external(location) }, toolBtnDisplay: 'flex',
    fileDirty: controller.currentFileDirty, fileDirtyLabel: uiText('未保存草稿'),
    // 行号槽几何两态共用一份：以前停靠是硬编码 34+8、全页是 40 + 一个失效的 `0 8px 0 0`
    // （四值简写填进 paddingRight 是非法 CSS，浏览器直接丢弃，所以全页的行号是贴着正文的），
    // 两边差 8~10px 横向位移。现在 42 + 8 + 8 = 52，正好等于 metaIndent，选区浮条也和代码文字对齐。
    isCodeState: isCode, codeLines, fileMetaText: controller.currentFileDirty ? uiText('{{meta}} · 未保存草稿', { meta: fileMetadata }) : fileMetadata, metaIndent: '52px', gutterWidth: '42px', gutterPad: '8px', codeIndentPad: '8px', ...codeViewWrapValues(codeWrap), wideCode: width >= 480, bubbleTop: 'calc(100% + 6px)', bubbleBottom: 'auto', selBarLabel: selected?.startLine ? `L${selected.startLine}–L${selected.endLine ?? selected.startLine} · ${lineLabel(selectedLineCount)}` : lineLabel(selectedLineCount), selCountLabel: lineLabel(selectedLineCount), selBtnText: uiText('加入会话'), annoBtnText: uiText('批注'), addSelToCtx: () => { void addSelection() }, askSelToAI: () => { void addSelection() }, codeAnnoOpen: () => { if (selected) annotations.annotate(selected) },
    fileAnnoCtaOn: Boolean(liveAnnotations.length || annotations.nextCursor), fileAnnoCtaLabel: uiText('发送文件批注到会话'), fileAnnoCtaText: liveAnnotations.length === 1 && !annotations.nextCursor ? uiText('1 条批注') : uiText('{{count}} 条批注', { count: `${liveAnnotations.length}${annotations.nextCursor ? '+' : ''}` }), fileAnnoSend: () => { void sendAnnotations() },
    filesDocScroll: markdownRendered ? '1' : undefined, mdDocTitle: path.split(/[\\/]/u).pop(), mdMetaText: `${file?.encoding || ''} · ${formatBytes(file?.byteLength)}`, docEditW: '720px', docFontFamily: 'inherit', docZoom: 1,
    isOfficeState: isOffice, isSheetState: Boolean(sheet), xlsMeta: sheetInfo && sheet ? uiText('{{name}} · {{rows}} 行 × {{columns}} 列 · 当前 {{start}}–{{end}} 行 · 只读预览', { name: sheetInfo.name, rows: sheetInfo.rowCount, columns: sheetInfo.columnCount, start: sheet.rowOffset + 1, end: sheet.rowOffset + sheet.rowCount }) : '', xlsAddrText: range ? officeRangeLabel(range) : uiText('选择单元格 · Shift 连选'), xlsClear: () => { office.clearSelection(); setSelection(null) }, xlsCols: sheetColumns, xlsGrid: sheetRows, xlsSelOn: Boolean(range), xlsSelLabel: range ? officeRangeLabel(range) : '', xlsQuote: () => { void addSelection() }, xlsAnno: () => { if (selected) annotations.annotate(selected) }, xlsAnnoOn: false, xlsThreadOn: false,
    xlsSheets: sheet ? [...sheet.sheets.map((item) => ({ name: item.name, bg: item.index === sheet.sheetIndex ? 'var(--selected)' : 'transparent', color: item.index === sheet.sheetIndex ? 'var(--text-primary)' : 'var(--text-tertiary)', weight: item.index === sheet.sheetIndex ? 500 : 400, click: () => { if (!office.busy) office.setPage({ sheetIndex: item.index, rowOffset: 0, columnOffset: 0 }) } })),
      ...(sheet.rowOffset > 0 ? [{ name: uiText('行 ←'), bg: 'transparent', color: 'var(--text-secondary)', weight: 400, click: () => { if (!office.busy) office.setPage({ ...office.page, rowOffset: Math.max(0, sheet.rowOffset - 100) }) } }] : []),
      ...(sheetInfo && sheet.rowOffset + sheet.rowCount < sheetInfo.rowCount ? [{ name: uiText('行 →'), bg: 'transparent', color: 'var(--text-secondary)', weight: 400, click: () => { if (!office.busy) office.setPage({ ...office.page, rowOffset: sheet.rowOffset + sheet.rowCount }) } }] : []),
      ...(sheet.columnOffset > 0 ? [{ name: uiText('列 ←'), bg: 'transparent', color: 'var(--text-secondary)', weight: 400, click: () => { if (!office.busy) office.setPage({ ...office.page, columnOffset: Math.max(0, sheet.columnOffset - 20) }) } }] : []),
      ...(sheetInfo && sheet.columnOffset + sheet.columnCount < sheetInfo.columnCount ? [{ name: uiText('列 →'), bg: 'transparent', color: 'var(--text-secondary)', weight: 400, click: () => { if (!office.busy) office.setPage({ ...office.page, columnOffset: sheet.columnOffset + sheet.columnCount }) } }] : []),
    ] : [],
    isDocxState: office.data?.kind === 'document', docxTitle: path.split(/[\\/]/u).pop(), docxMeta: uiText('只读预览 · {{size}}', { size: formatBytes(file?.byteLength) }), isPptState: office.data?.kind === 'slides', pptMeta: office.data?.kind === 'slides' ? uiText('{{count}} 页 · 只读预览', { count: office.data.slides.length }) : '', pptSlides: office.data?.kind === 'slides' ? office.data.slides.map((slide) => ({ no: slide.index + 1, title: slide.title, click: () => office.setExpandedSlide(office.expandedSlide === slide.index ? null : slide.index) })) : [],
    isImageState: Boolean(isImage), imageMeta: file ? [{ k: uiText('格式'), v: file.mimeType }, { k: uiText('大小'), v: formatBytes(file.byteLength) }, { k: uiText('路径'), v: path }] : [], isBinaryState: Boolean(!isScene && file && !isZipArchive && file.kind !== 'pdf' && file.kind !== 'audio' && file.kind !== 'video' && !isCode && !markdownRendered && !structuredKind && !isImage && !isOffice && (!office.isOffice || office.error)), binaryMeta: fileError || (file ? `${file.mimeType} · ${formatBytes(file.byteLength)}` : ''),
    isFileEmpty: !file, brandLight: false, brandDark: false, fileEmptyTitle: fileError ? uiText('无法读取文件') : controller.fileLoading || reading || office.busy || office.isOffice && !office.data ? uiText('正在读取文件…') : uiText('打开的文件会显示在这里'), fileEmptySub: fileError || uiText('从文件树选择文件，或点击对话中的文件路径'),
  }
  const filterNotice = filterError || (unreadablePaths.length ? t('prototype.ui.workspaceFileSearchPartial', { count: unreadablePaths.length, path: unreadablePaths[0] }) : '')
    || (filterBusy ? uiText('正在读取工作区文件…') : filtering && !nodeList.length ? uiText('没有匹配的结果') : '')
  return { controller, isScene, mutations, values, treeValues, treeFilter, setTreeFilter, filterNotice, file, path, workspacePath, office, annotations, selected, markdownContent, isMarkdown: markdownRendered, structuredKind, codeRoot, sheetViewport, captureSelection, startNewFile, importExternalFromPicker, dropExternalFiles, moveOrCopyTreeEntry, selectFile, addSelection, sendAnnotations, copy, clearSelection: () => { setSelection(null); office.clearSelection() },
    documentPreview, previewControlsHost, setPreviewControlsHost,
    treeContextMenu: (event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>) => {
      const row = (event.target as Element).closest<HTMLElement>('.workbench-file-tree-row[aria-label]')
      const path = row?.getAttribute('aria-label')
      if (!row || !path) return
      event.preventDefault()
      event.stopPropagation()
      const trigger = (event.target as Element).closest<HTMLElement>('button') ?? row
      actions.openMenu({ workspacePath, relativePath: path }, 'clientX' in event ? contextMenuAnchor(event, trigger) : trigger)
    },
  }
}
