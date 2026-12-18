// SPDX-License-Identifier: MPL-2.0
import { ChevronDown, ChevronUp, Loader2, Search, WrapText } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useI18n } from '@/i18n/I18nProvider'
import { useFileTextViewWrap } from '@/features/workbench/codeViewWrap'
import type {
  WorkspaceFileOperationContext,
  WorkspaceFileResource,
  WorkspaceTextFileWindow,
  WorkspaceTextSearchMatch,
  WorkspaceTextSearchResult,
} from '@shared/workspace/workspaceFiles'
import { FileViewerFrame, type FileViewerMetaItem } from './FileViewerFrame'
import { formatBytes, formatEncodingLabel, formatFileModifiedAt } from './fileViewerFormatting'
import './CodeViewer.css'

const DEFAULT_WINDOW_LINES = 1200
const SEARCH_CONTEXT_LINES = 20
export const DEFAULT_LARGE_TEXT_SEARCH_MAX_MATCHES = 10_000

interface LargeTextFileViewerProps {
  file: WorkspaceFileResource
  workspacePath?: string | null
  operationContext?: WorkspaceFileOperationContext | null
  loading?: boolean
  maxMatches?: number
  onOpenInSystem?: (() => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
}

function getWindowLines(windowData: WorkspaceTextFileWindow | null) {
  if (!windowData?.content) {
    return []
  }
  return windowData.content.split('\n')
}

function renderLineText(line: string, lineNumber: number, activeMatch: WorkspaceTextSearchMatch | null) {
  if (!activeMatch || activeMatch.lineNumber !== lineNumber) {
    return line || ' '
  }

  const start = Math.max(0, Math.min(line.length, activeMatch.matchStart))
  const end = Math.max(start, Math.min(line.length, activeMatch.matchEnd))
  return (
    <>
      {line.slice(0, start)}
      <mark className="large-text-viewer__match">{line.slice(start, end) || ' '}</mark>
      {line.slice(end) || ' '}
    </>
  )
}

export function LargeTextFileViewer({
  file,
  workspacePath = null,
  operationContext = null,
  loading = false,
  maxMatches = DEFAULT_LARGE_TEXT_SEARCH_MAX_MATCHES,
  onOpenInSystem = null,
  statusBarItems = [],
  headerActions = null,
}: LargeTextFileViewerProps) {
  const { t } = useI18n()
  const [wrapLines, setWrapLines] = useFileTextViewWrap(file.path)
  const [windowData, setWindowData] = useState<WorkspaceTextFileWindow | null>(null)
  const [windowLoading, setWindowLoading] = useState(false)
  const [windowError, setWindowError] = useState<string | null>(null)
  const [lineInput, setLineInput] = useState('1')
  const [query, setQuery] = useState('')
  const [searchResult, setSearchResult] = useState<WorkspaceTextSearchResult | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [activeMatchIndex, setActiveMatchIndex] = useState(0)
  const requestIdRef = useRef(0)

  const loadWindow = useCallback(async (startLine: number) => {
    const workbench = window.workbench
    if (!workspacePath || !workbench?.readWorkspaceTextWindow) {
      setWindowError(t('largeText.error.unavailable'))
      return
    }

    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    setWindowLoading(true)
    setWindowError(null)

    try {
      const windowOptions = {
        startLine,
        maxLines: DEFAULT_WINDOW_LINES,
      }
      const result = operationContext
        ? await workbench.readWorkspaceTextWindow(workspacePath, file.path, windowOptions, operationContext)
        : await workbench.readWorkspaceTextWindow(workspacePath, file.path, windowOptions)
      if (requestIdRef.current !== requestId) {
        return
      }
      setWindowData(result)
      setLineInput(String(result.startLine))
    } catch (error) {
      if (requestIdRef.current !== requestId) {
        return
      }
      setWindowError(error instanceof Error ? error.message : String(error))
    } finally {
      if (requestIdRef.current === requestId) {
        setWindowLoading(false)
      }
    }
  }, [file.path, operationContext, t, workspacePath])

  useEffect(() => {
    setWindowData(null)
    setSearchResult(null)
    setSearchError(null)
    setActiveMatchIndex(0)
    void loadWindow(1)
  }, [loadWindow])

  const activeMatch = useMemo(
    () => searchResult?.matches[activeMatchIndex] ?? null,
    [activeMatchIndex, searchResult?.matches],
  )

  const jumpToLine = useCallback((lineNumber: number) => {
    const safeLine = Math.max(1, Math.trunc(lineNumber))
    void loadWindow(safeLine)
  }, [loadWindow])

  const jumpToMatch = useCallback((matchIndex: number) => {
    const matches = searchResult?.matches ?? []
    if (matches.length === 0) {
      return
    }
    const nextIndex = ((matchIndex % matches.length) + matches.length) % matches.length
    const match = matches[nextIndex]
    setActiveMatchIndex(nextIndex)
    void loadWindow(Math.max(1, match.lineNumber - SEARCH_CONTEXT_LINES))
  }, [loadWindow, searchResult?.matches])

  const runSearch = useCallback(async () => {
    const normalizedQuery = query.trim()
    const workbench = window.workbench
    if (!normalizedQuery) {
      setSearchResult(null)
      setSearchError(null)
      setActiveMatchIndex(0)
      return
    }
    if (!workspacePath || !workbench?.searchWorkspaceTextFile) {
      setSearchError(t('largeText.error.unavailable'))
      return
    }

    setSearchLoading(true)
    setSearchError(null)
    try {
      const searchOptions = {
        maxMatches,
      }
      const result = operationContext
        ? await workbench.searchWorkspaceTextFile(workspacePath, file.path, normalizedQuery, searchOptions, operationContext)
        : await workbench.searchWorkspaceTextFile(workspacePath, file.path, normalizedQuery, searchOptions)
      setSearchResult(result)
      setActiveMatchIndex(0)
      if (result.matches.length > 0) {
        void loadWindow(Math.max(1, result.matches[0].lineNumber - SEARCH_CONTEXT_LINES))
      }
    } catch (error) {
      setSearchError(error instanceof Error ? error.message : String(error))
    } finally {
      setSearchLoading(false)
    }
  }, [file.path, loadWindow, maxMatches, operationContext, query, t, workspacePath])

  const lines = getWindowLines(windowData)
  const statusItems = useMemo<FileViewerMetaItem[]>(() => [
    ...statusBarItems,
    {
      key: 'large-text-range',
      content: windowData
        ? t('largeText.status.range', {
            start: windowData.startLine,
            end: windowData.endLine,
            total: windowData.totalLines,
          })
        : t('largeText.status.windowed'),
    },
    { key: 'large-text-size', content: formatBytes(file.byteLength), align: 'right' },
    { key: 'large-text-encoding', content: formatEncodingLabel(file.encoding), align: 'right' },
    { key: 'large-text-modified', content: formatFileModifiedAt(file.lastModifiedAt), align: 'right' },
  ], [file.byteLength, file.encoding, file.lastModifiedAt, statusBarItems, t, windowData])

  const actions = (
    <div className="large-text-viewer__actions">
      <button
        type="button"
        className="code-viewer__state-action"
        disabled={windowLoading || !windowData?.hasPrevious}
        onClick={() => jumpToLine(Math.max(1, (windowData?.startLine ?? 1) - DEFAULT_WINDOW_LINES))}
      >
        <ChevronUp size={14} />
        <span>{t('largeText.action.previous')}</span>
      </button>
      <form
        className="large-text-viewer__line-form"
        onSubmit={(event) => {
          event.preventDefault()
          jumpToLine(Number(lineInput))
        }}
      >
        <input
          className="large-text-viewer__line-input"
          value={lineInput}
          onChange={(event) => setLineInput(event.target.value)}
          aria-label={t('largeText.lineInput.label')}
        />
        <button type="submit" className="code-viewer__state-action" disabled={windowLoading}>
          <span>{t('largeText.action.go')}</span>
        </button>
      </form>
      <button
        type="button"
        className="code-viewer__state-action"
        disabled={windowLoading || !windowData?.hasNext}
        onClick={() => jumpToLine((windowData?.endLine ?? 0) + 1)}
      >
        <ChevronDown size={14} />
        <span>{t('largeText.action.next')}</span>
      </button>
      <form
        className="large-text-viewer__search-form"
        onSubmit={(event) => {
          event.preventDefault()
          void runSearch()
        }}
      >
        <Search size={14} />
        <input
          className="large-text-viewer__search-input"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label={t('largeText.search.label')}
        />
        <button type="submit" className="code-viewer__state-action" disabled={searchLoading}>
          {searchLoading ? <Loader2 size={14} className="code-viewer__state-spinner" /> : null}
          <span>{t('largeText.action.search')}</span>
        </button>
      </form>
      {searchResult && searchResult.matches.length > 0 ? (
        <div className="large-text-viewer__search-nav">
          <button
            type="button"
            className="code-viewer__state-action"
            onClick={() => jumpToMatch(activeMatchIndex - 1)}
          >
            <ChevronUp size={14} />
          </button>
          <span className="large-text-viewer__search-count">
            {t('largeText.search.count', {
              current: activeMatchIndex + 1,
              total: searchResult.matches.length,
            })}
          </span>
          <button
            type="button"
            className="code-viewer__state-action"
            onClick={() => jumpToMatch(activeMatchIndex + 1)}
          >
            <ChevronDown size={14} />
          </button>
        </div>
      ) : null}
      <button
        type="button"
        className="code-viewer__state-action"
        aria-label={t('content.code.wrap')}
        aria-pressed={wrapLines}
        data-hbs-tooltip={t('content.code.wrap')}
        onClick={() => setWrapLines(!wrapLines)}
      >
        <WrapText size={14} aria-hidden="true" />
        <span>{t('content.code.wrap')}</span>
      </button>
    </div>
  )

  const focusBanner = (
    <div className="code-viewer__focus-banner code-viewer__focus-banner--files">
      <strong>{t('largeText.banner.title')}</strong>
      <span>{t('largeText.banner.description', { size: formatBytes(file.maxReadableBytes) })}</span>
    </div>
  )

  return (
    <FileViewerFrame
      filePath={file.path}
      tabs={[{ key: 'window', label: t('largeText.tab.window') }]}
      activeTab="window"
      onTabChange={() => undefined}
      metaItems={[]}
      headerActions={headerActions}
      statusBarItems={statusItems}
      loading={loading || windowLoading}
      actions={(
        <>
          {actions}
          {onOpenInSystem ? (
            <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
              <span>{t('codeViewer.action.openExternal')}</span>
            </button>
          ) : null}
        </>
      )}
      focusBanner={focusBanner}
    >
      <div className="large-text-viewer">
        {windowError ? <div className="large-text-viewer__error">{windowError}</div> : null}
        {searchError ? <div className="large-text-viewer__error">{searchError}</div> : null}
        {searchResult && searchResult.matches.length === 0 ? (
          <div className="large-text-viewer__notice">{t('largeText.search.empty')}</div>
        ) : null}
        {searchResult?.limited ? (
          <div className="large-text-viewer__notice">{t('largeText.search.limited', { count: searchResult.maxMatches })}</div>
        ) : null}
        <div className="large-text-viewer__code" data-wrap={wrapLines ? 'true' : 'false'} role="textbox" aria-readonly="true">
          {lines.length > 0 ? lines.map((line, index) => {
            const lineNumber = (windowData?.startLine ?? 1) + index
            const active = activeMatch?.lineNumber === lineNumber
            return (
              <div
                key={`${lineNumber}-${index}`}
                className={`large-text-viewer__line ${active ? 'large-text-viewer__line--active' : ''}`}
              >
                <span className="large-text-viewer__gutter">{lineNumber}</span>
                <pre className="large-text-viewer__text">{renderLineText(line, lineNumber, activeMatch)}</pre>
              </div>
            )
          }) : (
            <div className="large-text-viewer__empty">{windowLoading ? t('largeText.loading') : t('largeText.empty')}</div>
          )}
        </div>
      </div>
    </FileViewerFrame>
  )
}
