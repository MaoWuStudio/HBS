// SPDX-License-Identifier: MPL-2.0
import { memo, startTransition, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { highlightCodeLines, type HighlightLine } from '@/components/content/codeHighlight'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { splitCodeLines } from '@/components/content/codeBlockLines'
import { useCodeBlockWrapping } from '@/features/content/codeBlockWrapping'
import { CodeBlockTemplate, type CodeBlockTemplateSlots } from '../templates/CodeBlockTemplate'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { PrototypeFileLink } from './PrototypeFileLink'
import { isCode, langName, tokenize } from './prototypeCodeTokens'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { TerminalCommandBoundary } from '@/features/terminal/TerminalCommandBoundary'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import type { MarkdownCodeBlockProps } from '@/components/content/MarkdownContent'

const regionLines = 48
type RowRenderer = Parameters<NonNullable<CodeBlockTemplateSlots['Rows']>>[0]
type CodeSource = { text: string; language: string; markdown: boolean; code: boolean; startLine?: number }

function useLongCodeSyntax({ text, language, markdown }: CodeSource) {
  const [syntax, setSyntax] = useState<{ text: string; language: string; lines: HighlightLine[] }>()
  useEffect(() => {
    if (!markdown) return
    let worker: Worker | undefined
    let cancelled = false
    const finish = (lines: HighlightLine[]) => {
      worker?.terminate()
      if (!cancelled) startTransition(() => setSyntax({ text, language, lines }))
    }
    // Hosts without module workers use the identical grammar and line representation.
    const local = () => { if (!cancelled) finish(highlightCodeLines(text, language)) }
    try {
      worker = new Worker(new URL('../../../components/content/codeHighlight.worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = ({ data }: MessageEvent<HighlightLine[]>) => finish(data)
      worker.onerror = event => { event.preventDefault(); local() }
      worker.onmessageerror = local
      worker.postMessage({ text, language })
    } catch { local() }
    return () => { cancelled = true; worker?.terminate() }
  }, [text, language, markdown])
  return markdown && syntax?.text === text && syntax.language === language ? syntax.lines : undefined
}

function highlightedLine(line: HighlightLine) {
  return line.map(({ text, classes }, index) => classes.reduceRight<ReactNode>(
    (child, name) => <span className={name} key={index}>{child}</span>, text,
  ))
}

function tokens(value: string | ReactNode[], code: boolean) {
  if (Array.isArray(value)) return [{ s: value.length ? value : ' ', c: 'var(--text-primary)' }]
  return code && value ? tokenize(value) : [{ s: value || ' ', c: 'var(--text-primary)' }]
}

function LongCodeRows({ source, renderRows }: { source: CodeSource; renderRows: RowRenderer }) {
  const syntax = useLongCodeSyntax(source)
  const root = useRef<HTMLDivElement>(null)
  const chunks = useMemo(() => {
    const lines = source.text.split('\n')
    if (source.text.endsWith('\n')) lines.pop()
    const groups: string[][] = []
    for (let i = 0; i < lines.length; i += regionLines) groups.push(lines.slice(i, i + regionLines))
    return groups
  }, [source.text])
  const [near, setNear] = useState(() => new Set([0]))
  useEffect(() => {
    if (!root.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      setNear(previous => {
        const next = new Set(previous)
        for (const entry of entries) {
          const index = Number((entry.target as HTMLElement).dataset.codeRegion)
          if (entry.isIntersecting) next.add(index)
          else next.delete(index)
        }
        return next
      })
    }, { rootMargin: '100% 0px' })
    for (const child of root.current.children) observer.observe(child)
    return () => observer.disconnect()
  }, [chunks.length])
  return <div ref={root}>{chunks.map((lines, index) => {
    const active = near.has(index) || typeof IntersectionObserver === 'undefined'
    return <CodeRegion key={index} lines={lines} index={index} source={source} renderRows={renderRows}
      active={active} syntax={active ? syntax : undefined} />
  })}</div>
}

const CodeRegion = memo(function CodeRegion({ source, lines, index, active, syntax, renderRows }: {
  source: CodeSource; lines: string[]; index: number; active: boolean; syntax?: HighlightLine[]; renderRows: RowRenderer
}) {
  const offset = index * regionLines
  const first = (source.startLine ?? 1) + offset
  // Keep real text in offscreen blocks for DOM Range search, selection and horizontal extent.
  const rows = active ? lines.map((value, i) => ({
    num: String(first + i),
    toks: tokens(syntax?.[offset + i] ? highlightedLine(syntax[offset + i]!) : value, source.code && !source.markdown),
  })) : [{
    num: lines.map((_, i) => first + i).join('\n'),
    toks: tokens(lines.map(value => value || ' ').join('\n'), false),
  }]
  return <div data-code-region={index}>{renderRows(rows)}</div>
})

export function PrototypeCodeBlock({ text, highlighted, highlight, language = '', path, startLine, workspaceRoot, preferenceScope }: { text: string; highlighted?: ReactNode; highlight?: MarkdownCodeBlockProps['highlight']; language?: string; path?: string; startLine?: number; workspaceRoot?: string; preferenceScope?: string }) {
  const uiText = usePrototypeText()
  const code = isCode(language) && !/^(txt|plaintext|plain)$/i.test(language)
  const [wrap, setWrap] = useCodeBlockWrapping(preferenceScope, code ? 'code' : 'text')
  const [expanded, setExpanded] = useMessagePresentationState('code-expanded', false)
  const { notify } = usePrototypeUi()
  const { copied, copy } = useCopyFeedback(text)
  const lineCount = useMemo(() => {
    let count = text.endsWith('\n') ? 0 : 1
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) count++
    return count
  }, [text])
  const over = lineCount > 30
  const windowed = expanded && lineCount > regionLines * 2 && (highlighted === undefined || Boolean(highlight))
  const source = useMemo(() => ({ text, language, code, markdown: Boolean(highlight), startLine }), [text, language, code, highlight, startLine])
  const shown = useMemo(() => {
    if (windowed) return []
    if (!highlight && highlighted === undefined && over && !expanded) return text.split('\n', 30)
    if (highlight) {
      const shownText = over && !expanded ? text.split('\n', 30).join('\n') : text
      return splitCodeLines(highlight(shownText, language)).slice(0, over && !expanded ? 30 : lineCount)
    }
    const result = highlighted === undefined ? text.split('\n') : splitCodeLines(highlighted)
    const lines = text.endsWith('\n') ? result.slice(0, -1) : result
    return over && !expanded ? lines.slice(0, 30) : lines
  }, [text, highlighted, highlight, language, lineCount, over, expanded, windowed])
  const rows = useMemo(() => shown.map((value, index) => ({ num: String((startLine ?? 1) + index), toks: tokens(value, code) })), [shown, code, startLine])
  return <TerminalCommandBoundary text={text} language={language} workspaceRoot={workspaceRoot} sessionId={preferenceScope} allowed={!path}>
    {({ runButton, runResult }) => <CodeBlockTemplate values={{
      hasPath: Boolean(path), noPath: !path, path, line: startLine, hasNums: Boolean(path), rows,
      langLabel: !language || language.toLowerCase() === 'text' ? uiText('纯文本') : langName(language),
      wrapOn: wrap, wrapOff: !wrap, toggleWrap: () => setWrap(!wrap),
      copied, copy: () => { void copy(() => navigator.clipboard.writeText(text)).catch(() => notify(uiText('复制失败，请重试。'), 'error')) },
      foldOn: over, foldLabel: expanded ? uiText('收起') : uiText('展开全部 {{count}} 行', { count: lineCount }),
      toggleFold: () => setExpanded(!expanded),
    }} slots={{
      Rows: windowed ? renderRows => <LongCodeRows source={source} renderRows={renderRows} /> : undefined,
      RunButton: runButton, RunResult: runResult,
      FileLink: () => path ? <PrototypeFileLink reference={{ path, raw: startLine ? path + ':' + startLine : path, line: startLine, workspacePath: workspaceRoot }} /> : null,
    }} />}
  </TerminalCommandBoundary>
}
