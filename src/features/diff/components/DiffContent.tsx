// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Undo2,
  Minus,
  Plus,
  Sparkles,
  Send,
  ChevronRight,
  FileCode2,
  Loader2,
  RefreshCw,
} from 'lucide-react'
import { WorkbenchStatePanel } from '@/components/layout/WorkbenchStatePanel'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { useWorkbenchStore } from '@/store'
import {
  doesDiffHunkMatchFocus,
  doesDiffLineMatchFocus,
  getDiffHunkFocus,
  getDiffLineFocus,
  getParsedFileDiffFocus,
} from '@/features/diff/diffFocus'
import './DiffContent.css'
import {
  type DiffFocusRange,
  type ParsedFileDiff,
} from '@/features/diff/diffParser'

function PathBreadcrumb({ path }: { path: string }) {
  const parts = path.split('/')
  return (
    <div className="diff-content__breadcrumb">
      {parts.map((part, i) => (
        <span key={i} className="diff-content__breadcrumb-segment">
          {i > 0 && <ChevronRight size={12} className="diff-content__breadcrumb-sep" />}
          <span className={i === parts.length - 1 ? 'diff-content__breadcrumb-file' : ''}>
            {part}
          </span>
        </span>
      ))}
    </div>
  )
}

interface DiffContentProps {
  embedded?: boolean
  readOnly?: boolean
  review?: {
    state: 'staged' | 'unstaged'
    busy: boolean
    onAcceptHunk: (index: number) => void
    onDiscardHunk: (index: number) => void
    onUnstageHunk: (index: number) => void
  }
  selectedPath: string
  diffData?: ParsedFileDiff | null
  diffMeta?: {
    lineCount?: number
    isLargeDiff?: boolean
  } | null
  loading?: boolean
  error?: string | null
  focusRange?: DiffFocusRange | null
  onOpenFile?: (path: string, focus?: DiffFocusRange) => void
  onRetry?: (() => void) | null
  selectedFileMeta?: {
    status: 'added' | 'modified' | 'deleted'
    additions: number
    deletions: number
  } | null
}

type SelectedFileStatus = NonNullable<DiffContentProps['selectedFileMeta']>['status']

function getFileStatusLabel(
  status: SelectedFileStatus,
  t: ReturnType<typeof useI18n>['t'],
) {
  switch (status) {
    case 'added':
      return t('diffContent.status.added')
    case 'deleted':
      return t('diffContent.status.deleted')
    case 'modified':
    default:
      return t('diffContent.status.modified')
  }
}

export function DiffContent({
  embedded = false,
  readOnly = false,
  review,
  selectedPath,
  diffData = null,
  diffMeta = null,
  loading = false,
  error = null,
  focusRange = null,
  onOpenFile,
  onRetry = null,
  selectedFileMeta = null,
}: DiffContentProps) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const { copied, copy } = useCopyFeedback(diffData?.path ?? selectedPath)
  const [suggestionLine, setSuggestionLine] = useState<number | null>(null)
  const [suggestionText, setSuggestionText] = useState('')
  const [visibleHunkCount, setVisibleHunkCount] = useState(0)
  const [expandedLargeDiff, setExpandedLargeDiff] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const parsedDiff = diffData
  const showBlockingLoadingState = loading && !parsedDiff
  const fileFocus = parsedDiff ? getParsedFileDiffFocus(parsedDiff) : null
  const normalizedFocus = useMemo(() => {
    if (!focusRange || typeof focusRange.startLine !== 'number') {
      return null
    }

    const endLine = typeof focusRange.endLine === 'number' ? focusRange.endLine : focusRange.startLine
    return {
      startLine: Math.min(focusRange.startLine, endLine),
      endLine: Math.max(focusRange.startLine, endLine),
    }
  }, [focusRange])
  const totalRenderedLines = useMemo(
    () => parsedDiff
      ? parsedDiff.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
      : (diffMeta?.lineCount ?? 0),
    [diffMeta?.lineCount, parsedDiff],
  )
  const largeDiffMode = (diffMeta?.isLargeDiff ?? false) || totalRenderedLines > 600
  const hunkBatchSize = largeDiffMode ? 6 : Number.POSITIVE_INFINITY
  const initialHunkCount = largeDiffMode ? Math.min(8, parsedDiff?.hunks.length ?? 0) : (parsedDiff?.hunks.length ?? 0)

  const emptyState = useMemo(() => {
    if (showBlockingLoadingState) {
      return {
        icon: <Loader2 size={18} className="diff-content__state-spinner" />,
        title: t('diffContent.loadingTitle'),
        description: selectedPath || t('diffContent.loadingDescription'),
        tone: 'info' as const,
      }
    }

    if (!selectedPath) {
      return {
        icon: <FileCode2 size={18} />,
        title: t('diffContent.empty.selectTitle'),
        description: t('diffContent.empty.selectDescription'),
        tone: 'neutral' as const,
      }
    }

    if (!diffData) {
      return {
        icon: error ? <AlertTriangle size={18} /> : <FileCode2 size={18} />,
        title: error ? t('diffContent.empty.errorTitle') : t('diffContent.empty.noStructuredTitle'),
        description: error || t('diffContent.empty.noStructuredDescription'),
        tone: error ? ('error' as const) : ('warning' as const),
      }
    }

    return null
  }, [diffData, error, selectedPath, showBlockingLoadingState, t])

  useEffect(() => {
    if (!normalizedFocus || !scrollRef.current) {
      return
    }

    const target = scrollRef.current.querySelector<HTMLElement>('[data-focus-target="true"]')
    target?.scrollIntoView({
      block: 'center',
      inline: 'nearest',
      behavior: 'smooth',
    })
  }, [normalizedFocus, selectedPath])

  useEffect(() => {
    setExpandedLargeDiff(false)
    setVisibleHunkCount(initialHunkCount)
  }, [initialHunkCount, parsedDiff?.path])

  useEffect(() => {
    if (!largeDiffMode || expandedLargeDiff || !parsedDiff) {
      return
    }
    if (visibleHunkCount >= parsedDiff.hunks.length) {
      return
    }

    const timer = window.setTimeout(() => {
      setVisibleHunkCount((current) => Math.min(current + hunkBatchSize, parsedDiff.hunks.length))
    }, 40)

    return () => window.clearTimeout(timer)
  }, [expandedLargeDiff, hunkBatchSize, largeDiffMode, parsedDiff, visibleHunkCount])

  if (emptyState) {
    return (
      <div className="diff-content diff-content--empty">
        <div className="diff-content__state">
          <WorkbenchStatePanel
            icon={emptyState.icon}
            title={emptyState.title}
            description={emptyState.description}
            tone={emptyState.tone}
            actions={(
              <>
                {selectedPath && onOpenFile && (
                  <button type="button" className="diff-content__state-action" onClick={() => onOpenFile(selectedPath)}>
                    <ExternalLink size={14} />
                    <span>{t('diffContent.action.openInFiles')}</span>
                  </button>
                )}
                {error && onRetry && (
                  <button type="button" className="diff-content__state-action" onClick={onRetry}>
                    <RefreshCw size={14} />
                    <span>{t('diffContent.action.retry')}</span>
                  </button>
                )}
              </>
            )}
            footnote={selectedFileMeta
              ? `${getFileStatusLabel(selectedFileMeta.status, t)} / +${selectedFileMeta.additions} / -${selectedFileMeta.deletions}`
              : t('diffContent.footnote.recovery')}
          />
        </div>
      </div>
    )
  }

  const renderedDiff = parsedDiff as ParsedFileDiff
  const visibleHunks = expandedLargeDiff
    ? renderedDiff.hunks
    : renderedDiff.hunks.slice(0, Math.max(visibleHunkCount, initialHunkCount))
  const hiddenHunkCount = Math.max(renderedDiff.hunks.length - visibleHunks.length, 0)

  const handleSuggestClick = (lineNum: number) => {
    setSuggestionLine(lineNum)
    setSuggestionText('')
  }

  const handleSuggestionSend = () => {
    if (!suggestionText.trim()) return
    setSuggestionLine(null)
    setSuggestionText('')
  }

  const handleSuggestionKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSuggestionSend()
    }
    if (e.key === 'Escape') {
      setSuggestionLine(null)
    }
  }

  const handleCopyPath = () => {
    void copy(() => navigator.clipboard.writeText(renderedDiff.path)).catch(() => useWorkbenchStore.getState().addToast({ type: 'error', message: t('messageList.action.copyFailed') }))
  }

  return (
    <div className="diff-content">
      {!embedded && <div className="diff-content__file-header">
        <PathBreadcrumb path={renderedDiff.path} />
        <div className="diff-content__file-actions">
          <button
            type="button"
            className="diff-content__action-btn"
            data-hbs-tooltip={t(copied ? 'messageList.copied' : 'diffContent.action.copyPath')} data-copied={copied ? '' : undefined} aria-label={t(copied ? 'messageList.copied' : 'diffContent.action.copyPath')}
            onClick={handleCopyPath}
          >
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            <span>{t(copied ? 'messageList.copied' : 'diffContent.action.copyPath')}</span>
          </button>
          <button
            type="button"
            className="diff-content__action-btn"
            data-hbs-tooltip={t('diffContent.action.openFile')} aria-label={t('diffContent.action.openFile')}
            onClick={() => onOpenFile?.(selectedPath, fileFocus ?? undefined)}
          >
            <ExternalLink size={14} />
            <span>{t('diffContent.action.openFile')}</span>
          </button>
          {!readOnly && !review && <button type="button" className="diff-content__action-btn diff-content__action-btn--danger" data-hbs-tooltip={t('diffContent.action.revert')} aria-label={t('diffContent.action.revert')}>
            <Undo2 size={14} />
            <span>{t('diffContent.action.revert')}</span>
          </button>}
        </div>
      </div>}

      {normalizedFocus && (
        <div className="diff-content__focus-banner">
          <strong>{t('diffContent.focusBanner')}</strong>
          <span>
            L{normalizedFocus.startLine}
            {normalizedFocus.endLine !== normalizedFocus.startLine ? `-L${normalizedFocus.endLine}` : ''}
          </span>
        </div>
      )}

      {loading && parsedDiff && (
        <div className="diff-content__loading-strip">
          <Loader2 size={13} className="diff-content__state-spinner" />
          <span>{t('diffContent.loadingStrip')}</span>
        </div>
      )}

      {largeDiffMode && (
        <div className="diff-content__perf-banner">
          <span>{t('diffContent.perfBanner')}</span>
          {hiddenHunkCount > 0 && (
            <button
              type="button"
              className="diff-content__perf-action"
              onClick={() => setExpandedLargeDiff(true)}
            >
              {t('diffContent.loadAllHunks', { count: hiddenHunkCount })}
            </button>
          )}
        </div>
      )}

      <div ref={scrollRef} className="diff-content__scroll">
        {visibleHunks.map((hunk, hi) => {
          const hunkFocus = getDiffHunkFocus(hunk)
          const hunkMatched = doesDiffHunkMatchFocus(hunk, normalizedFocus)
          return (
            <div
              key={hi}
              className={`diff-content__hunk ${hunkMatched ? 'diff-content__hunk--focused' : ''}`}
              data-focus-target={hunkMatched ? 'true' : undefined}
            >
              <div className={`diff-content__hunk-header ${hunkMatched ? 'diff-content__hunk-header--focused' : ''}`}>
                <span>{hunk.header}</span>
                {review && <div className="diff-content__review-actions">
                  {review.state === 'staged'
                    ? <button type="button" disabled={review.busy} onClick={() => review.onUnstageHunk(hi)} data-hbs-tooltip={uiText('取消这个变更块的暂存，保留工作区文件')}>{uiText('撤销采纳')}</button>
                    : <>
                      <button type="button" disabled={review.busy} onClick={() => review.onAcceptHunk(hi)} data-hbs-tooltip={uiText('将这个变更块加入 Git 暂存区')}>{uiText('采纳')}</button>
                      <button type="button" disabled={review.busy} onClick={() => review.onDiscardHunk(hi)} data-hbs-tooltip={uiText('只丢弃这个未暂存的变更块')}>{uiText('丢弃')}</button>
                    </>}
                </div>}
                {hunkFocus && (
                  <button
                    type="button"
                    className="diff-content__hunk-action"
                    onClick={() => onOpenFile?.(selectedPath, hunkFocus)}
                  >
                    <ExternalLink size={12} />
                    <span>{t('diffContent.focusHunk')}</span>
                  </button>
                )}
              </div>
              {hunk.lines.map((line, li) => {
                const lineKey = `${hi}-${li}`
                const rightNum = line.rightNum
                const isAdd = line.type === 'add'
                const isDel = line.type === 'del'
                const showSuggestion = isAdd && suggestionLine === rightNum
                const lineFocus = getDiffLineFocus(line)
                const isLineFocusable = !!lineFocus
                const lineMatched = doesDiffLineMatchFocus(line, normalizedFocus)

                const handleOpenLine = () => {
                  if (!lineFocus) return
                  onOpenFile?.(selectedPath, lineFocus)
                }

                return (
                  <div key={lineKey}>
                    <div
                      className={`diff-content__line diff-content__line--${line.type} ${
                        isLineFocusable ? 'diff-content__line--focusable' : ''
                      } ${
                        lineMatched ? 'diff-content__line--focused' : ''
                      }`}
                      data-focus-target={lineMatched ? 'true' : undefined}
                      role={isLineFocusable ? 'button' : undefined}
                      tabIndex={isLineFocusable ? 0 : undefined}
                      data-hbs-tooltip={isLineFocusable ? t('diffContent.openPositionInFiles') : undefined}
                      onClick={isLineFocusable ? handleOpenLine : undefined}
                      onKeyDown={
                        isLineFocusable
                          ? (event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                handleOpenLine()
                              }
                            }
                          : undefined
                      }
                    >
                      <span className="diff-content__gutter diff-content__gutter--left">
                        {line.leftNum ?? ''}
                      </span>
                      <span className="diff-content__gutter diff-content__gutter--right">
                        {line.rightNum ?? ''}
                      </span>
                      <span className="diff-content__indicator">
                        {isDel && <Minus size={12} />}
                        {isAdd && <Plus size={12} />}
                      </span>
                      <span className="diff-content__code">
                        <code>{line.content}</code>
                      </span>
                      {(isLineFocusable || (isAdd && rightNum !== undefined)) && (
                        <span className="diff-content__line-actions">
                          {isLineFocusable && (
                            <button
                              type="button"
                              className="diff-content__jump-btn"
                              data-hbs-tooltip={t('diffContent.openPositionInFiles')} aria-label={t('diffContent.openPositionInFiles')}
                              onClick={(event) => {
                                event.stopPropagation()
                                handleOpenLine()
                              }}
                            >
                              <ExternalLink size={12} />
                            </button>
                          )}
                          {!readOnly && !review && isAdd && rightNum !== undefined && (
                            <button
                              type="button"
                              className="diff-content__suggest-btn"
                              data-hbs-tooltip={t('diffContent.suggestEdit')} aria-label={t('diffContent.suggestEdit')}
                              onClick={(event) => {
                                event.stopPropagation()
                                handleSuggestClick(rightNum)
                              }}
                            >
                              <Sparkles size={12} />
                            </button>
                          )}
                        </span>
                      )}
                    </div>

                    {showSuggestion && (
                      <div className="diff-content__suggestion">
                        <Sparkles size={14} className="diff-content__suggestion-icon" />
                        <input
                          type="text"
                          className="diff-content__suggestion-input"
                          placeholder={t('diffContent.suggestionPlaceholder')}
                          value={suggestionText}
                          onChange={(e) => setSuggestionText(e.target.value)}
                          onKeyDown={handleSuggestionKeyDown}
                          autoFocus
                        />
                        <button
                          className="diff-content__suggestion-send"
                          onClick={handleSuggestionSend}
                          disabled={!suggestionText.trim()}
                        >
                          <Send size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )
        })}
        {hiddenHunkCount > 0 && !expandedLargeDiff && (
          <div className="diff-content__more">
            <span>{t('diffContent.moreHidden', { count: hiddenHunkCount })}</span>
            <button
              type="button"
              className="diff-content__perf-action"
              onClick={() => setExpandedLargeDiff(true)}
            >
              {t('diffContent.loadMore')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
