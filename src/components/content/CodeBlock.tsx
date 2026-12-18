// SPDX-License-Identifier: MPL-2.0
import { useMemo, useState, type ReactNode } from 'react'
import { splitCodeLines } from './codeBlockLines'
import { Check, Copy, WrapText } from 'lucide-react'
import { useCodeBlockWrapping } from '@/features/content/codeBlockWrapping'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { useI18n } from '@/i18n/I18nProvider'
import './CodeBlock.css'

const languageNames: Record<string, string> = { ts: 'TypeScript', tsx: 'TSX', js: 'JavaScript', jsx: 'JSX' }

/** Shared read-only fenced code/plain text surface. File headers are supplied only by known file owners. */
export function CodeBlock({ text, language = '', highlighted, preferenceScope, fileHeader, startLine, onCopyResult, runButton, runResult }: {
  text: string
  language?: string
  highlighted?: ReactNode
  preferenceScope?: string
  fileHeader?: ReactNode
  startLine?: number
  runButton?: ReactNode
  runResult?: ReactNode
  onCopyResult?: (result: { ok: true; lines: number } | { ok: false }) => void
}) {
  const { t } = useI18n()
  const plain = !language || /^(?:text|txt|plaintext|plain)$/i.test(language)
  const [wrap, setWrap] = useCodeBlockWrapping(preferenceScope, plain ? 'text' : 'code')
  const [expanded, setExpanded] = useState(false)
  const { copied, copy: copyWithFeedback } = useCopyFeedback(text)
  const [copyFailed, setCopyFailed] = useState(false)
  const lines = useMemo(() => {
    const rows = splitCodeLines(highlighted ?? text)
    // Markdown fence content has one terminating newline, which is not an additional displayed line.
    return text.endsWith('\n') && rows.length > 1 ? rows.slice(0, -1) : rows
  }, [highlighted, text])
  const foldable = lines.length > 30
  const visible = foldable && !expanded ? lines.slice(0, 30) : lines
  const copy = async () => {
    try {
      setCopyFailed(false)
      if (!await copyWithFeedback(() => navigator.clipboard.writeText(text))) return
      onCopyResult?.({ ok: true, lines: lines.length })
    } catch {
      setCopyFailed(true)
      onCopyResult?.({ ok: false })
    }
  }

  return (
    <div className="content-code-block" data-wrap={wrap} data-hbs-code-block={plain ? 'text' : 'code'}>
      <div className="content-code-block__header">
        <span className="content-code-block__label">{fileHeader ?? (plain ? t('content.code.plainText') : languageNames[language] ?? language)}</span>
        {runButton}
        <button type="button" aria-label={t('content.code.wrap')} data-hbs-tooltip={t('content.code.wrap')} aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={14} /></button>
        <button type="button" aria-label={t(copied ? 'messageList.copied' : 'content.code.copy')} data-hbs-tooltip={t(copied ? 'messageList.copied' : 'content.code.copy')} data-copied={copied ? 'silent' : undefined} onClick={() => { void copy() }}>{copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button>
      </div>
      <pre className="content-code-block__body"><code className={language ? `language-${language}` : undefined}>{visible.map((line, index) => (
        <span className="content-code-block__line" key={index}>
          {fileHeader && startLine !== undefined ? <span className="content-code-block__number" aria-hidden="true">{startLine + index}</span> : null}
          <span className="content-code-block__source">{line.length ? line : ' '}</span>
        </span>
      ))}</code></pre>
      {foldable ? <button type="button" className="content-code-block__fold" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? t('content.code.collapse') : t('content.code.expand', { count: lines.length })}</button> : null}
      <span className="content-code-block__status" role="status">{copied ? t('content.code.copied', { count: lines.length }) : copyFailed ? t('content.code.copyFailed') : ''}</span>
      {runResult}
    </div>
  )
}
