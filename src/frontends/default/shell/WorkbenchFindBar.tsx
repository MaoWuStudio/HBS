// SPDX-License-Identifier: MPL-2.0
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { useWorkbenchCommand } from '@/features/commands/workbenchCommands'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import {
  applyFindHighlights,
  clearFindHighlights,
  collectSearchableBlocks,
  findMatchesInBlocks,
  pickNearestMatchIndex,
  readSelectedSingleLineTextWithin,
  scrollRangeIntoContainerView,
  type SearchableTextBlock,
} from './domTextFind'
import './WorkbenchFindBar.css'

export interface WorkbenchFindBarProps {
  readonly open: boolean
  readonly active?: boolean
  readonly focusTicket: number
  readonly containerRef: RefObject<HTMLElement | null>
  readonly scopeKey?: string | null
  readonly onClose: () => void
}

export function useSurfaceFindShortcut(enabled: boolean, onOpen: () => void): void {
  const onOpenRef = useRef(onOpen)
  onOpenRef.current = onOpen
  useWorkbenchCommand('find.open', () => onOpenRef.current(), enabled)

  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'f') {
        return
      }
      if (
        event.target instanceof Element
        && event.target.closest('.monaco-editor, .xterm, [data-pdf-preview]')
      ) {
        return
      }
      event.preventDefault()
      onOpenRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled])
}

function MatchCaseIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.1 12L4.9 4.5H6.1L8.9 12H7.7L7.05 10.1H3.95L3.3 12H2.1ZM4.3 9.1H6.7L5.5 5.65L4.3 9.1Z" fill="currentColor" />
      <path d="M11.85 12.1C10.75 12.1 10 11.5 10 10.55C10 9.55 10.85 9.05 12.35 9.05H13.4V8.75C13.4 8.05 12.95 7.65 12.15 7.65C11.5 7.65 11.05 7.9 10.9 8.35H9.85C10.05 7.35 10.9 6.75 12.2 6.75C13.6 6.75 14.45 7.45 14.45 8.75V12H13.45V11.25C13.1 11.8 12.55 12.1 11.85 12.1ZM12.05 11.25C12.85 11.25 13.4 10.75 13.4 10V9.8H12.45C11.45 9.8 11.05 10.05 11.05 10.55C11.05 11 11.45 11.25 12.05 11.25Z" fill="currentColor" />
    </svg>
  )
}

function WholeWordIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4.2 10.2C3.3 10.2 2.7 9.7 2.7 8.9C2.7 8.05 3.4 7.65 4.65 7.65H5.5V7.4C5.5 6.85 5.15 6.5 4.5 6.5C3.95 6.5 3.6 6.7 3.45 7.05H2.6C2.75 6.25 3.45 5.75 4.55 5.75C5.7 5.75 6.35 6.35 6.35 7.4V10.1H5.55V9.5C5.25 9.95 4.8 10.2 4.2 10.2ZM4.4 9.5C5.05 9.5 5.5 9.1 5.5 8.45V8.25H4.7C3.9 8.25 3.55 8.45 3.55 8.9C3.55 9.25 3.9 9.5 4.4 9.5Z" fill="currentColor" />
      <path d="M7.9 3.9H8.8V6.45C9.1 5.95 9.65 5.7 10.3 5.7C11.45 5.7 12.25 6.6 12.25 7.95C12.25 9.3 11.45 10.2 10.3 10.2C9.6 10.2 9.1 9.95 8.75 9.45V10.1H7.9V3.9ZM10.05 9.4C10.85 9.4 11.35 8.85 11.35 7.95C11.35 7.05 10.85 6.5 10.05 6.5C9.25 6.5 8.75 7.05 8.75 7.95C8.75 8.85 9.25 9.4 10.05 9.4Z" fill="currentColor" />
      <path d="M1.75 11.25V13H14.25V11.25" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function RegexIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3.2 3.5H1.9V12.5H3.2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M12.8 3.5H14.1V12.5H12.8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="5.2" cy="10.2" r="1.05" fill="currentColor" />
      <path d="M9.6 4.9V9.3M7.7 6L11.5 8.2M11.5 6L7.7 8.2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

function useRovingToolbarFallback(toolbarRef: RefObject<HTMLElement | null>, enabled: boolean) {
  useEffect(() => {
    const bar = toolbarRef.current
    if (!enabled || !bar || (typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype)) return
    const buttons = () => Array.from(bar.querySelectorAll<HTMLButtonElement>('button'))
    const items = buttons()
    items.forEach((button, index) => {
      button.tabIndex = index === 0 ? 0 : -1
    })
    const onFocusIn = (event: FocusEvent) => {
      const list = buttons()
      if (event.target instanceof HTMLButtonElement && list.includes(event.target)) {
        list.forEach((item) => {
          item.tabIndex = item === event.target ? 0 : -1
        })
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const list = buttons()
      if (!list.length || !(event.target instanceof HTMLButtonElement)) return
      const currentIndex = list.indexOf(event.target)
      if (currentIndex < 0) return
      const rtl = getComputedStyle(bar).direction === 'rtl'
      let nextIndex = -1
      if (event.key === 'ArrowRight') nextIndex = (currentIndex + (rtl ? -1 : 1) + list.length) % list.length
      else if (event.key === 'ArrowLeft') nextIndex = (currentIndex + (rtl ? 1 : -1) + list.length) % list.length
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = list.length - 1
      if (nextIndex >= 0) {
        event.preventDefault()
        list.forEach((item, index) => {
          item.tabIndex = index === nextIndex ? 0 : -1
        })
        list[nextIndex]?.focus()
      }
    }
    bar.addEventListener('focusin', onFocusIn)
    bar.addEventListener('keydown', onKeyDown)
    return () => {
      bar.removeEventListener('focusin', onFocusIn)
      bar.removeEventListener('keydown', onKeyDown)
    }
  }, [enabled, toolbarRef])
}

export function WorkbenchFindBar({
  open,
  active = true,
  focusTicket,
  containerRef,
  scopeKey,
  onClose,
}: WorkbenchFindBarProps) {
  const uiText = usePrototypeText()
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const optionsToolbarRef = useRef<HTMLDivElement>(null)
  const navToolbarRef = useRef<HTMLDivElement>(null)
  const lastCompositionEndAtRef = useRef<number | null>(null)
  const cachedBlocksRef = useRef<SearchableTextBlock[] | null>(null)
  const rangesRef = useRef<readonly Range[]>([])
  const activeIndexRef = useRef(-1)

  const [query, setQuery] = useState('')
  const [matchCase, setMatchCase] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [useRegex, setUseRegex] = useState(false)
  const [matchCount, setMatchCount] = useState(0)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [regexError, setRegexError] = useState(false)
  const [domRevision, setDomRevision] = useState(0)

  const effectiveActive = open && active
  useRovingToolbarFallback(optionsToolbarRef, effectiveActive)
  useRovingToolbarFallback(navToolbarRef, effectiveActive)

  // Focus & prefill from active text selection when opened or re-invoked via Alt+F / Ctrl+F.
  useLayoutEffect(() => {
    if (!effectiveActive) return
    const selected = readSelectedSingleLineTextWithin(containerRef.current)
    if (selected) {
      setQuery(selected)
    }
    const input = inputRef.current
    if (input) {
      input.focus({ preventScroll: true })
      input.select()
    }
  }, [effectiveActive, focusTicket, containerRef])

  // Watch DOM mutations inside the searchable container so streaming messages update matches live.
  useEffect(() => {
    cachedBlocksRef.current = null
    if (!effectiveActive) return
    const container = containerRef.current
    if (!container || typeof MutationObserver === 'undefined') return
    let frameId: number | null = null
    const observer = new MutationObserver(() => {
      cachedBlocksRef.current = null
      if (frameId !== null) return
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        setDomRevision((rev) => rev + 1)
      })
    })
    observer.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['open', 'hidden', 'style'],
    })
    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId)
      observer.disconnect()
    }
  }, [effectiveActive, scopeKey, containerRef])

  const prevCriteriaRef = useRef<{
    query: string
    matchCase: boolean
    wholeWord: boolean
    useRegex: boolean
    scopeKey: string | null | undefined
  } | null>(null)

  // Recompute matches when query, options, scope, or DOM changes.
  useLayoutEffect(() => {
    if (!effectiveActive) {
      rangesRef.current = []
      activeIndexRef.current = -1
      clearFindHighlights()
      return
    }
    const container = containerRef.current
    if (!container || !query) {
      rangesRef.current = []
      activeIndexRef.current = -1
      setMatchCount(0)
      setActiveIndex(-1)
      setRegexError(false)
      clearFindHighlights()
      prevCriteriaRef.current = { query, matchCase, wholeWord, useRegex, scopeKey }
      return
    }

    const blocks = cachedBlocksRef.current ?? collectSearchableBlocks(container)
    cachedBlocksRef.current = blocks

    const result = findMatchesInBlocks(blocks, query, { matchCase, wholeWord, useRegex })
    rangesRef.current = result.ranges
    setRegexError(result.regexError)
    setMatchCount(result.ranges.length)

    const prevCriteria = prevCriteriaRef.current
    const criteriaChanged = !prevCriteria
      || prevCriteria.query !== query
      || prevCriteria.matchCase !== matchCase
      || prevCriteria.wholeWord !== wholeWord
      || prevCriteria.useRegex !== useRegex
      || prevCriteria.scopeKey !== scopeKey
    prevCriteriaRef.current = { query, matchCase, wholeWord, useRegex, scopeKey }

    let nextIndex = activeIndexRef.current
    if (result.ranges.length === 0) {
      nextIndex = -1
    } else if (criteriaChanged || nextIndex < 0 || nextIndex >= result.ranges.length) {
      nextIndex = pickNearestMatchIndex(result.ranges, container)
      if (criteriaChanged && result.ranges[nextIndex]) {
        scrollRangeIntoContainerView(result.ranges[nextIndex]!, container)
      }
    }

    activeIndexRef.current = nextIndex
    setActiveIndex(nextIndex)
    applyFindHighlights(result.ranges, nextIndex)
  }, [effectiveActive, query, matchCase, wholeWord, useRegex, scopeKey, domRevision, containerRef])

  useEffect(() => () => clearFindHighlights(), [])

  const stepMatch = useCallback((delta: 1 | -1) => {
    const ranges = rangesRef.current
    if (ranges.length === 0) return
    const current = activeIndexRef.current
    const nextIndex = current < 0
      ? 0
      : (current + delta + ranges.length) % ranges.length
    activeIndexRef.current = nextIndex
    setActiveIndex(nextIndex)
    applyFindHighlights(ranges, nextIndex)
    const target = ranges[nextIndex]
    if (target) {
      scrollRangeIntoContainerView(target, containerRef.current)
    }
  }, [containerRef])

  // Support F3 / Shift+F3 anywhere while Find Bar is open.
  useEffect(() => {
    if (!effectiveActive) return
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === 'F3' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault()
        stepMatch(event.shiftKey ? -1 : 1)
      }
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [effectiveActive, stepMatch])

  const handleBarKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const lower = event.key.toLowerCase()
      if (lower === 'c') {
        event.preventDefault()
        setMatchCase((prev) => !prev)
        return
      }
      if (lower === 'w') {
        event.preventDefault()
        setWholeWord((prev) => !prev)
        return
      }
      if (lower === 'r') {
        event.preventDefault()
        setUseRegex((prev) => !prev)
      }
    }
  }

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      const nativeEvent = event.nativeEvent
      if (nativeEvent.isComposing || event.keyCode === 229) return
      if (
        lastCompositionEndAtRef.current !== null
        && Math.abs(nativeEvent.timeStamp - lastCompositionEndAtRef.current) < 50
      ) {
        return
      }
      stepMatch(event.shiftKey ? -1 : 1)
    }
  }

  if (!open) return null

  const hasQuery = query.length > 0
  const noMatches = hasQuery && !regexError && matchCount === 0
  const statusText = regexError
    ? uiText('正则无效')
    : !hasQuery
      ? ''
      : matchCount === 0
        ? uiText('无结果')
        : uiText('{{current}} / {{total}}', { current: activeIndex + 1, total: matchCount })

  const navDisabled = !hasQuery || regexError || matchCount === 0

  return (
    <div
      className="hbs-find-bar-row"
      data-hbs-find-bar="1"
      data-hbs-find-ignore="1"
      data-hbs-find-match-count={matchCount}
      data-hbs-find-active-index={activeIndex}
      onKeyDown={handleBarKeyDown}
    >
      <div className="hbs-find-bar" role="search" aria-label={uiText('页内查找')}>
        <div className="hbs-find-input-pill" data-invalid={regexError ? 'true' : undefined}>
          <label htmlFor={inputId} className="hbs-sr-only">
            {uiText('查找')}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            className="hbs-find-input"
            value={query}
            placeholder={uiText('查找')}
            aria-invalid={regexError || undefined}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onCompositionEnd={(event) => {
              lastCompositionEndAtRef.current = event.nativeEvent.timeStamp
            }}
            onKeyDown={handleInputKeyDown}
          />
          <div
            ref={optionsToolbarRef}
            role="toolbar"
            aria-label={uiText('查找选项')}
            className="hbs-find-toolbar"
            {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
          >
            <button
              type="button"
              className="hbs-find-btn"
              aria-label={uiText('区分大小写')}
              aria-pressed={matchCase}
              data-hbs-tooltip={uiText('区分大小写')}
              data-hbs-tooltip-shortcut="Alt+C"
              onClick={() => setMatchCase((prev) => !prev)}
            >
              <MatchCaseIcon />
            </button>
            <button
              type="button"
              className="hbs-find-btn"
              aria-label={uiText('全字匹配')}
              aria-pressed={wholeWord}
              data-hbs-tooltip={uiText('全字匹配')}
              data-hbs-tooltip-shortcut="Alt+W"
              onClick={() => setWholeWord((prev) => !prev)}
            >
              <WholeWordIcon />
            </button>
            <button
              type="button"
              className="hbs-find-btn"
              aria-label={uiText('使用正则表达式')}
              aria-pressed={useRegex}
              data-hbs-tooltip={uiText('使用正则表达式')}
              data-hbs-tooltip-shortcut="Alt+R"
              onClick={() => setUseRegex((prev) => !prev)}
            >
              <RegexIcon />
            </button>
          </div>
        </div>

        {statusText !== '' && (
          <span
            className="hbs-find-count"
            data-empty={noMatches ? 'true' : undefined}
            data-error={regexError ? 'true' : undefined}
          >
            {statusText}
          </span>
        )}

        <div
          ref={navToolbarRef}
          role="toolbar"
          aria-label={uiText('页内查找')}
          className="hbs-find-toolbar"
          {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
        >
          <button
            type="button"
            className="hbs-find-btn hbs-find-nav-btn"
            aria-label={uiText('上一个匹配项')}
            aria-disabled={navDisabled ? 'true' : undefined}
            data-hbs-tooltip={uiText('上一个匹配项')}
            data-hbs-tooltip-shortcut="Shift+Enter"
            onClick={() => {
              if (!navDisabled) stepMatch(-1)
            }}
          >
            <ChevronUp size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="hbs-find-btn hbs-find-nav-btn"
            aria-label={uiText('下一个匹配项')}
            aria-disabled={navDisabled ? 'true' : undefined}
            data-hbs-tooltip={uiText('下一个匹配项')}
            data-hbs-tooltip-shortcut="Enter"
            onClick={() => {
              if (!navDisabled) stepMatch(1)
            }}
          >
            <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="hbs-find-btn hbs-find-nav-btn"
            aria-label={uiText('关闭查找')}
            data-hbs-tooltip={uiText('关闭查找')}
            data-hbs-tooltip-shortcut="Esc"
            onClick={onClose}
          >
            <X size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>
      <p role="status" aria-live="polite" className="hbs-sr-only">
        {statusText}
      </p>
    </div>
  )
}
