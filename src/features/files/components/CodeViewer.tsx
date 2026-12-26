// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { Check, Code2, Copy, Eye, MessageSquarePlus } from 'lucide-react'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import type { WorkspaceFileDiff } from '@shared/workspace/workspaceFileDiff'
import { useWorkbenchStore } from '@/store'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { useBuiltinModuleEnabled } from '@/features/extensions/BuiltinModuleRegistry'
import { parseUnifiedDiff } from '@/features/diff/diffParser'
import type { FileTextSelection } from '@/features/files/fileTextSelection'
import type { FileAnnotationSummary } from '@shared/workspace/fileAnnotations'
import { locateFileAnnotationMarkers } from '@/features/files/fileAnnotationAnchors'
import { DiffContent } from '@/features/diff/components/DiffContent'
import { FileMarkdownPreview } from './FileMarkdownPreview'
import { FileSelectionToolbar } from './FileSelectionToolbar'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { FileViewerFrame, type FileViewerMetaItem } from './FileViewerFrame'
import { formatEncodingLabel, formatFileModifiedAt, inferTextLanguageLabel } from './fileViewerFormatting'
import {
  countMonacoTextLines,
  MonacoCodePane,
  type MonacoCodePaneController,
} from './MonacoCodePane'
import './CodeViewer.css'

type TextWorkspaceFileKind = 'text' | 'markdown'

interface CodeViewerProps {
  resourceKey?: string
  workspacePath?: string | null
  operationContext?: WorkspaceFileOperationContext | null
  filePath: string
  fileKind?: TextWorkspaceFileKind | null
  fileContent: string
  fileEncoding?: string | null
  lastModifiedAt?: number | null
  editable?: boolean
  initialMode?: 'preview' | 'source'
  dirty?: boolean
  onChange?: ((payload: { resourceKey: string; filePath: string; content: string }) => void) | null
  onUndoAvailabilityChange?: ((payload: { resourceKey: string; filePath: string; canUndo: boolean }) => void) | null
  onControllerReady?: ((controller: MonacoCodePaneController | null) => void) | null
  headerActions?: ReactNode
  contextMetaItems?: FileViewerMetaItem[]
  loading?: boolean
  visible?: boolean
  onAnnotate?: (selection: FileTextSelection) => void
  annotations?: readonly FileAnnotationSummary[]
  onOpenAnnotation?: (id: string) => void
  focusDescriptor?: {
    title: string
    summary: string
    tone?: 'runtime' | 'diff' | 'chat' | 'files' | 'neutral'
  } | null
  highlightRange?: {
    startLine?: number
    endLine?: number
  }
}

function inferHighlightLanguage(filePath: string, fileKind: TextWorkspaceFileKind) {
  if (fileKind === 'markdown') {
    return 'markdown'
  }

  const extension = filePath.split('.').pop()?.toLowerCase() ?? ''
  const byExtension: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    json: 'json',
    css: 'css',
    scss: 'scss',
    html: 'xml',
    cs: 'csharp',
    py: 'python',
    go: 'go',
    rs: 'rust',
    java: 'java',
    cpp: 'cpp',
    c: 'c',
    h: 'cpp',
    yml: 'yaml',
    yaml: 'yaml',
    xml: 'xml',
    sh: 'bash',
    ps1: 'powershell',
    sql: 'sql',
    md: 'markdown',
    txt: 'plaintext',
  }

  return byExtension[extension] ?? 'plaintext'
}

export function CodeViewer({
  resourceKey,
  workspacePath = null,
  operationContext = null,
  filePath,
  fileKind = 'text',
  fileContent,
  fileEncoding = null,
  lastModifiedAt = null,
  editable = false,
  initialMode,
  dirty = false,
  onChange = null,
  onUndoAvailabilityChange = null,
  onControllerReady = null,
  headerActions = null,
  contextMetaItems = [],
  loading = false,
  visible = true,
  onAnnotate,
  annotations = [],
  onOpenAnnotation,
  focusDescriptor = null,
  highlightRange,
}: CodeViewerProps) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const navigate = useNavigate()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const { copied, copy } = useCopyFeedback(fileContent)
  const diffEnabled = useBuiltinModuleEnabled('diff')
  const activeResourceKey = resourceKey || `${workspacePath ?? ''}:${filePath}`
  const activeResource = useRef(activeResourceKey)
  activeResource.current = activeResourceKey
  const isMarkdown = fileKind === 'markdown'
  const annotationMarkers = useMemo(() => locateFileAnnotationMarkers(fileContent, annotations), [fileContent, annotations])
  type ViewMode = 'preview' | 'source' | 'changes'
  const defaultMode = initialMode ?? (isMarkdown && !highlightRange?.startLine ? 'preview' : 'source')
  const [view, setView] = useState<{ key: string; mode: ViewMode; previous: 'preview' | 'source' }>({ key: activeResourceKey, mode: defaultMode, previous: defaultMode })
  const [selection, setSelection] = useState<FileTextSelection | null>(null)
  const [localHighlight, setLocalHighlight] = useState<{ key: string; startLine: number; endLine: number } | null>(null)
  const activeHighlight = localHighlight?.key === activeResourceKey ? localHighlight : highlightRange
  const [diff, setDiff] = useState<WorkspaceFileDiff | null>(null)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffRevision, setDiffRevision] = useState(0)
  const [attaching, setAttaching] = useState(false)
  const fileContext = useMemo(() => ({ workspacePath: workspacePath ?? '', relativePath: filePath, operationContext }), [workspacePath, filePath, operationContext])
  const parsedDiff = useMemo(() => diff ? parseUnifiedDiff(filePath, diff.diffText) : null, [diff, filePath])
  const diffCounts = useMemo(() => parsedDiff?.hunks.flatMap((hunk) => hunk.lines).reduce((counts, line) => ({ additions: counts.additions + Number(line.type === 'add'), deletions: counts.deletions + Number(line.type === 'del') }), { additions: 0, deletions: 0 }) ?? { additions: 0, deletions: 0 }, [parsedDiff])
  const hasDiff = diffEnabled && diffCounts.additions + diffCounts.deletions > 0
  const savedMode = view.key === activeResourceKey ? view.mode : defaultMode
  const mode = savedMode === 'changes' && !hasDiff ? view.key === activeResourceKey ? view.previous : defaultMode : savedMode
  const editorVisited = useRef(false)
  if (mode === 'source') editorVisited.current = true
  const setMode = (next: ViewMode) => {
    setSelection(null)
    setView({ key: activeResourceKey, mode: next, previous: next === 'changes' ? mode === 'preview' ? 'preview' : 'source' : next })
  }
  useEffect(() => {
    setSelection(null)
    setLocalHighlight(null)
    if (highlightRange?.startLine) setView({ key: activeResourceKey, mode: 'source', previous: 'source' })
  }, [activeResourceKey, highlightRange?.startLine, highlightRange?.endLine])
  useEffect(() => {
    let cancelled = false
    setDiff(null); setDiffError(null)
    if (!visible || !workspacePath || !diffEnabled || !window.workbench?.getWorkspaceFileDiff) { setDiffLoading(false); return }
    setDiffLoading(true)
    void window.workbench.getWorkspaceFileDiff(workspacePath, filePath, operationContext).then((next) => {
      if (!cancelled) setDiff(next)
    }).catch((failure) => {
      const message = failure instanceof Error ? failure.message : String(failure)
      if (!cancelled && !message.includes('当前工作区不是 Git 仓库')) setDiffError(message)
    }).finally(() => { if (!cancelled) setDiffLoading(false) })
    return () => { cancelled = true }
  }, [workspacePath, filePath, lastModifiedAt, operationContext, diffEnabled, diffRevision, visible])
  const quoteSelection = (selected: FileTextSelection) => {
    if (!workspacePath) return
    insertComposerReference({ kind: 'quote', quote: { sourceRole: 'user', scope: 'selection', text: selected.text, sourceLabel: `${filePath.split('/').pop() || filePath}${dirty ? '（未保存草稿）' : ''}`,
      source: { workspacePath, relativePath: filePath, ...(selected.startLine ? { startLine: selected.startLine, endLine: selected.endLine ?? selected.startLine } : {}) } } })
    setSelection(null)
    navigate('/chat')
  }
  const attachFile = async () => {
    if (!workspacePath) return
    if (selection) { quoteSelection(selection); return }
    if (dirty) { quoteSelection({ text: fileContent, rect: { left: 0, right: 0, top: 0, bottom: 0 } }); return }
    const owner = activeResourceKey
    const sessionId = useWorkbenchStore.getState().currentSessionId
    setAttaching(true)
    try {
      if (!window.workbench?.captureChatFileAttachment) throw new Error('当前环境无法附加文件。')
      const attachment = await window.workbench.captureChatFileAttachment({ workspacePath, relativePath: filePath }, operationContext ?? undefined, true)
      insertComposerReference({ kind: 'attachment', attachment }, { scope: 'main', sessionId })
      if (activeResource.current === owner && useWorkbenchStore.getState().currentSessionId === sessionId) navigate('/chat')
    } catch (failure) { addToast({ type: 'error', message: failure instanceof Error ? failure.message : '文件未能附加，请重试。' }) }
    finally { setAttaching(false) }
  }
  const fileLanguageLabel = useMemo(() => inferTextLanguageLabel(filePath, fileKind ?? 'text'), [fileKind, filePath])
  const highlightLanguage = useMemo(() => inferHighlightLanguage(filePath, fileKind ?? 'text'), [fileKind, filePath])
  const fileEncodingLabel = useMemo(() => formatEncodingLabel(fileEncoding), [fileEncoding])
  const fileModifiedLabel = useMemo(() => formatFileModifiedAt(lastModifiedAt), [lastModifiedAt])
  const statusBarItems = useMemo<FileViewerMetaItem[]>(
    () => [
      ...contextMetaItems,
      ...(diffError ? [{ key: 'diff-read-error', content: <button type="button" className="file-view-diff-notice" data-hbs-tooltip={diffError} onClick={() => setDiffRevision((value) => value + 1)}>{uiText('变更未读 · 重试')}</button> }] : []),
      { key: 'modified', content: fileModifiedLabel, align: 'right' },
      { key: 'encoding', content: fileEncodingLabel, align: 'right' },
      { key: 'language', content: fileLanguageLabel, align: 'right' },
    ],
    [contextMetaItems, fileEncodingLabel, fileLanguageLabel, fileModifiedLabel, diffError],
  )
  const normalizedHighlightRange = useMemo(() => {
    if (typeof activeHighlight?.startLine !== 'number') {
      return null
    }
    const lineCount = countMonacoTextLines(fileContent)
    const safeStart = Math.max(1, Math.min(lineCount, activeHighlight.startLine))
    const requestedEnd = typeof activeHighlight.endLine === 'number'
      ? activeHighlight.endLine
      : activeHighlight.startLine
    const safeEnd = Math.max(safeStart, Math.min(lineCount, requestedEnd))
    return {
      startLine: safeStart,
      endLine: safeEnd,
    }
  }, [fileContent, activeHighlight?.endLine, activeHighlight?.startLine])

  const focusBanner = (focusDescriptor || normalizedHighlightRange) ? (
    <div
      className={`code-viewer__focus-banner ${
        focusDescriptor?.tone ? `code-viewer__focus-banner--${focusDescriptor.tone}` : ''
      }`}
    >
      <strong>{focusDescriptor?.title ?? t('codeViewer.focus.current')}</strong>
      <span>
        {focusDescriptor?.summary ?? (
          normalizedHighlightRange && normalizedHighlightRange.endLine !== normalizedHighlightRange.startLine
            ? t('codeViewer.focus.lineRange', {
                start: normalizedHighlightRange.startLine,
                end: normalizedHighlightRange.endLine,
              })
            : t('codeViewer.focus.line', { start: normalizedHighlightRange?.startLine ?? 1 })
        )}
      </span>
    </div>
  ) : null

  return (
    <FileViewerFrame
      filePath={filePath}
      dirty={dirty}
      tabs={[]}
      activeTab={mode}
      onTabChange={setMode}
      metaItems={[]}
      headerMetaItems={[]}
      headerActions={<>
        {isMarkdown && <div className="file-view-modes">
          <div className="file-view-modes__wide"><button type="button" aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>{uiText('预览')}</button><button type="button" aria-pressed={mode === 'source'} onClick={() => setMode('source')}>{uiText('源码')}</button></div>
          <button type="button" className="file-view-modes__narrow" aria-label={mode === 'source' ? uiText('切到预览') : uiText('切到源码')} onClick={() => setMode(mode === 'source' ? 'preview' : 'source')}>{mode === 'source' ? <Eye size={14} /> : <Code2 size={14} />}</button>
        </div>}
        {hasDiff && <button type="button" className="file-view-change-toggle" aria-label={uiText('切换文件变更')} aria-pressed={mode === 'changes'} data-hbs-tooltip={uiText('查看此文件在磁盘上的变更')} onClick={() => setMode(mode === 'changes' ? view.previous : 'changes')}><span className="file-view-change-toggle__label">{uiText('变更')}</span><span className="file-view-change-toggle__add">+{diffCounts.additions}</span><span className="file-view-change-toggle__del">−{diffCounts.deletions}</span></button>}
        <button type="button" className="file-view-icon-button" aria-label={copied ? t('messageList.copied') : uiText('复制文件内容')} data-hbs-tooltip={copied ? t('messageList.copied') : uiText('复制文件内容')} data-copied={copied ? '' : undefined} onClick={() => { void copy(() => navigator.clipboard.writeText(fileContent)).catch(() => addToast({ type: 'error', message: uiText('复制失败，请重试。') })) }}>{copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button>
        <button type="button" className="file-view-icon-button" aria-label={selection ? uiText('添加选区到对话') : dirty ? uiText('添加未保存草稿到对话') : uiText('添加文件到对话')} data-hbs-tooltip={selection ? uiText('添加选区到对话') : dirty ? uiText('添加未保存草稿到对话') : uiText('添加文件到对话')} disabled={!workspacePath || attaching} onClick={() => { void attachFile() }}><MessageSquarePlus size={14} /></button>
        {headerActions}
      </>}
      statusBarItems={statusBarItems}
      loading={loading}
      focusBanner={focusBanner}
    >
      {mode === 'preview' && <FileMarkdownPreview content={fileContent} fileContext={fileContext} onSelection={setSelection} annotations={annotations} onOpenAnnotation={onOpenAnnotation} />}
      {mode === 'changes' && <DiffContent embedded readOnly selectedPath={filePath} diffData={parsedDiff} diffMeta={diff} loading={diffLoading} onOpenFile={(_path, focus) => { setMode('source'); if (focus) setLocalHighlight({ key: activeResourceKey, ...focus }) }} />}
      {editorVisited.current && <div className="file-view-source" hidden={mode !== 'source'}><MonacoCodePane
        resourceKey={activeResourceKey}
        filePath={filePath}
        content={fileContent}
        editable={editable}
        onChange={onChange}
        onUndoAvailabilityChange={onUndoAvailabilityChange}
        onControllerReady={onControllerReady}
        language={highlightLanguage}
        highlightRange={normalizedHighlightRange ?? undefined}
        loading={loading}
        onSelectionChange={(next) => setSelection(next && next.resourceKey !== undefined && next.resourceKey !== activeResourceKey ? null : next)}
        annotationMarkers={annotationMarkers}
        onOpenAnnotation={onOpenAnnotation}
      /></div>}
      <FileSelectionToolbar selection={selection && dirty ? { ...selection, sourceLabel: `${filePath.split('/').pop() || filePath}（未保存草稿）` } : selection} workspacePath={workspacePath} relativePath={filePath} visible={visible} onComplete={() => setSelection(null)} onAnnotate={onAnnotate} />
    </FileViewerFrame>
  )
}
