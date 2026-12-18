// SPDX-License-Identifier: MPL-2.0
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ChatAttachment } from '@shared/chat/workbenchMessageProtocol'
import { officePreviewKind, type ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { parseCsvRecords } from '@shared/workspace/parseCsvRecords'
import { classifyDelimitedAttachment, type DelimitedAttachmentKind } from './mediaClassification'
import { ownsDialogKey, useNativeDialog } from '@/components/ui/useNativeDialog'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { ChatAttachmentFilePreview } from '@/features/chat/components/ChatAttachmentFilePreview'
import type { DocumentPreviewAction, DocumentPreviewHandle } from '@/features/files/components/DocumentPreviewControls'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { formatBytes } from '@/features/files/components/fileViewerFormatting'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { installToolbarRovingFallback } from './WorkbenchLightboxImageStageEditor'
import './WorkbenchFilePreviewDialog.css'

const LazyMarkdownContent = lazy(() =>
  import('@/components/content/MarkdownContent').then((module) => ({
    default: module.MarkdownContent,
  })),
)

export interface WorkbenchFilePreviewItem {
  readonly id: string
  readonly name: string
  readonly attachment: ChatAttachment
  readonly previewSource?: ChatAttachmentPreviewSource
  readonly byteLength?: number
  readonly statusBadge?: string
  readonly workspaceSource?: ChatAttachmentSource
  readonly onOpenWorkspaceSource?: () => void
  readonly onExpandPastedText?: () => void
  readonly onRemove?: () => void
  readonly onQuoteToComposer?: () => void
}

export interface WorkbenchFilePreviewDialogProps {
  readonly items: readonly WorkbenchFilePreviewItem[]
  readonly initialIndex?: number
  readonly screenLabel?: string
  readonly overlayZIndex?: number
  readonly onClose: () => void
}

const TEXT_ATTACHMENT_EXT_RE = /\.(?:txt|md|markdown|mdx|csv|tsv|json|jsonc|jsonl|[cm]?[jt]sx?|py|rs|go|java|kt|c|cpp|h|hpp|cs|rb|php|swift|css|scss|less|html?|xml|svg|ya?ml|toml|ini|cfg|conf|env|sh|bash|zsh|ps1|bat|cmd|sql|graphql|log|diff|patch)$/iu
const TEXT_ATTACHMENT_MIME_RE = /^(?:text\/|application\/(?:json|ld\+json|javascript|ecmascript|typescript|xml|yaml|x-yaml|toml|sql|x-sh)|image\/svg\+xml)/iu

const EXT_TO_HIGHLIGHT_LANG: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  jsonl: 'json',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  c: 'c',
  cpp: 'cpp',
  h: 'c',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  conf: 'ini',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  bat: 'dos',
  cmd: 'dos',
  sql: 'sql',
  graphql: 'graphql',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  diff: 'diff',
  patch: 'diff',
}

const MAX_HIGHLIGHT_CHARS = 120_000
const MAX_HIGHLIGHT_LINES = 2500
const INITIAL_DELIMITED_ROWS = 500

function parseTsvRecords(content: string): string[][] {
  return content
    .replace(/\r\n/gu, '\n')
    .replace(/\r/gu, '\n')
    .split('\n')
    .filter((line, index, all) => !(index === all.length - 1 && line === ''))
    .map((line) => line.split('\t'))
}

export function decodePreviewableAttachmentText(attachment: ChatAttachment): string | null {
  if (
    attachment.storedFile
    || attachment.content === undefined
    || (!TEXT_ATTACHMENT_MIME_RE.test(attachment.mimeType ?? '') && !TEXT_ATTACHMENT_EXT_RE.test(attachment.name))
  ) {
    return null
  }
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.fromBase64(attachment.content),
    )
    if (decoded.includes('\u0000')) return null
    return decoded
  } catch {
    return null
  }
}

function inferAttachmentByteLength(attachment: ChatAttachment, explicit?: number): number | undefined {
  if (explicit !== undefined && explicit >= 0) return explicit
  if (attachment.storedFile?.byteLength !== undefined) return attachment.storedFile.byteLength
  if (!attachment.content) return undefined
  const pad = attachment.content.endsWith('==') ? 2 : attachment.content.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((attachment.content.length * 3) / 4) - pad)
}

function fileExtensionOf(name: string): string {
  return name.toLowerCase().match(/\.([a-z0-9]+)$/u)?.[1] ?? ''
}

function isMarkdownAttachment(name: string, mimeType?: string): boolean {
  const ext = fileExtensionOf(name)
  const mime = (mimeType ?? '').toLowerCase().split(';')[0]!.trim()
  return ext === 'md' || ext === 'markdown' || ext === 'mdx' || mime === 'text/markdown'
}

function isJsonAttachment(name: string, mimeType?: string): boolean {
  const ext = fileExtensionOf(name)
  const mime = (mimeType ?? '').toLowerCase().split(';')[0]!.trim()
  return ext === 'json' || mime === 'application/json' || mime === 'application/ld+json'
}

function isStructuredCodeExtension(name: string, mimeType?: string): boolean {
  const ext = fileExtensionOf(name)
  if (ext && ext in EXT_TO_HIGHLIGHT_LANG && ext !== 'md' && ext !== 'markdown' && ext !== 'mdx') {
    return true
  }
  return /^(?:application\/(?:json|ld\+json|javascript|ecmascript|typescript|xml|yaml|x-yaml|toml|sql)|image\/svg\+xml)/iu.test(mimeType ?? '')
}

function safeAttachmentMarkdownUrlTransform(url: string, key: string): string {
  if (key === 'src') {
    return /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,/iu.test(url) ? url : ''
  }
  const trimmed = url.trim()
  if (/^(?:javascript|vbscript|data|file):/iu.test(trimmed)) return ''
  return url
}

const CODE_KEYWORDS = new Set([
  'import', 'from', 'export', 'interface', 'type', 'const', 'let', 'var', 'function',
  'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'break', 'continue',
  'new', 'await', 'async', 'default', 'extends', 'implements', 'class', 'try', 'catch', 'finally', 'throw',
  'void', 'null', 'undefined', 'true', 'false', 'string', 'number', 'boolean', 'as',
  'def', 'elif', 'None', 'True', 'False', 'fn', 'pub', 'struct', 'enum', 'impl', 'match', 'mut',
  'package', 'func', 'select', 'where', 'join', 'insert', 'update', 'delete',
])

interface CodeToken {
  readonly s: string
  readonly c: string
}

function tokenizeCodeLine(line: string, lang: string): readonly CodeToken[] {
  if (!line) return [{ s: ' ', c: 'var(--text-primary)' }]
  const out: CodeToken[] = []
  let buf = ''
  const flush = () => {
    if (buf) {
      out.push({ s: buf, c: 'var(--text-primary)' })
      buf = ''
    }
  }
  let i = 0
  const isJsonLang = lang === 'json'
  while (i < line.length) {
    if (!isJsonLang && (line.slice(i, i + 2) === '//' || ((lang === 'python' || lang === 'bash' || lang === 'yaml' || lang === 'ini' || lang === 'powershell') && line[i] === '#'))) {
      flush()
      out.push({ s: line.slice(i), c: 'var(--text-faint)' })
      return out
    }
    const ch = line[i]!
    if (ch === '"' || (!isJsonLang && (ch === "'" || ch === '`'))) {
      flush()
      let j = i + 1
      while (j < line.length) {
        if (line[j] === '\\') { j += 2; continue }
        if (line[j] === ch) break
        j += 1
      }
      const tokenStr = line.slice(i, Math.min(j + 1, line.length))
      let after = j + 1
      while (after < line.length && (line[after] === ' ' || line[after] === '\t')) after += 1
      const isJsonKey = isJsonLang && line[after] === ':'
      out.push({ s: tokenStr, c: isJsonKey ? 'var(--accent)' : 'var(--success)' })
      i = j + 1
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j]!)) j += 1
      const word = line.slice(i, j)
      flush()
      if (CODE_KEYWORDS.has(word)) out.push({ s: word, c: 'var(--accent)' })
      else if (/^[A-Z]/.test(word)) out.push({ s: word, c: 'var(--warning-text)' })
      else out.push({ s: word, c: 'var(--text-primary)' })
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i
      while (j < line.length && /[0-9._xXa-fA-FeE+-]/.test(line[j]!)) j += 1
      flush()
      out.push({ s: line.slice(i, j), c: 'var(--warning-text)' })
      i = j
      continue
    }
    buf += ch
    i += 1
  }
  flush()
  return out
}

function installMenuFocusFallback(group: HTMLElement | null): (() => void) | undefined {
  if (!group || typeof HTMLElement === 'undefined' || 'focusGroup' in HTMLElement.prototype) return undefined
  group.setAttribute('role', 'menu')
  const buttons = [...group.querySelectorAll<HTMLButtonElement>('button:not([role])')]
  buttons.forEach((btn) => btn.setAttribute('role', 'menuitem'))
  const onKeyDown = (event: KeyboardEvent) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = [...group.querySelectorAll<HTMLButtonElement>('button')].filter(
      (item) => !item.disabled && item.getAttribute('aria-disabled') !== 'true',
    )
    if (!items.length) return
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : current < 0
          ? 0
          : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
    event.preventDefault()
    event.stopImmediatePropagation()
    items[next]?.focus({ preventScroll: true })
  }
  group.addEventListener('keydown', onKeyDown, true)
  return () => group.removeEventListener('keydown', onKeyDown, true)
}

function AttachmentCodeStage({
  text,
  language,
  wrapLines,
  truncated = false,
  truncatedLabel,
}: {
  text: string
  language: string
  wrapLines: boolean
  truncated?: boolean
  truncatedLabel: string
}) {
  const normalized = useMemo(() => text.replace(/\r\n/gu, '\n'), [text])
  const plainLines = useMemo(() => {
    const split = normalized.split('\n')
    return split.length > 1 && split.at(-1) === '' ? split.slice(0, -1) : split
  }, [normalized])

  const canHighlight = Boolean(
    language
    && normalized.length <= MAX_HIGHLIGHT_CHARS
    && plainLines.length <= MAX_HIGHLIGHT_LINES,
  )

  return (
    <>
      <div className="hbs-file-preview-dialog__code-scroll">
        <div className="hbs-file-preview-dialog__code-table" data-wrap={wrapLines ? '1' : '0'}>
          {plainLines.map((row, idx) => (
            <div key={idx} className="hbs-file-preview-dialog__code-row">
              <span className="hbs-file-preview-dialog__code-gutter" aria-hidden="true">
                {idx + 1}
              </span>
              <span className="hbs-file-preview-dialog__code-cell">
                {canHighlight
                  ? tokenizeCodeLine(row, language).map((tok, tIdx) => (
                      <span key={tIdx} style={{ color: tok.c }}>{tok.s}</span>
                    ))
                  : (row === '' ? ' ' : row)}
              </span>
            </div>
          ))}
        </div>
      </div>
      {truncated && (
        <div role="status" className="hbs-file-preview-dialog__footer-note">
          {truncatedLabel}
        </div>
      )}
    </>
  )
}

function AttachmentDelimitedTableStage({
  text,
  kind,
  truncated = false,
  truncatedLabel,
}: {
  text: string
  kind: DelimitedAttachmentKind
  truncated?: boolean
  truncatedLabel: string
}) {
  const uiText = usePrototypeText()
  const [rowLimit, setRowLimit] = useState(INITIAL_DELIMITED_ROWS)

  useEffect(() => {
    setRowLimit(INITIAL_DELIMITED_ROWS)
  }, [text, kind])

  const parsed = useMemo(() => {
    const rows = kind === 'tsv' ? parseTsvRecords(text) : parseCsvRecords(text)
    const rawHeaders = rows[0] ?? []
    const bodyRows = rows.slice(1)
    const columnCount = rows.reduce((max, row) => Math.max(max, row.length), rawHeaders.length)
    const headers = Array.from({ length: columnCount }, (_, idx) => (
      idx < rawHeaders.length && rawHeaders[idx] !== '' ? rawHeaders[idx]! : `Column ${idx + 1}`
    ))
    return { headers, bodyRows, columnCount }
  }, [kind, text])

  const visibleRows = parsed.bodyRows.slice(0, rowLimit)
  const remaining = parsed.bodyRows.length - visibleRows.length

  if (parsed.columnCount === 0) {
    return (
      <div role="status" className="hbs-file-preview-dialog__empty">
        {uiText('表格为空')}
      </div>
    )
  }

  return (
    <div className="hbs-file-preview-dialog__table-stage">
      <div className="hbs-file-preview-dialog__table-bar">
        <span>
          {kind === 'tsv' ? 'TSV' : 'CSV'} · {uiText('{{rows}} 行 × {{columns}} 列', { rows: parsed.bodyRows.length, columns: parsed.columnCount })}
        </span>
      </div>
      <div className="hbs-file-preview-dialog__table-wrap" tabIndex={0}>
        <table className="hbs-file-preview-dialog__table">
          <thead>
            <tr>
              <th className="hbs-file-preview-dialog__table-rownum" scope="col">#</th>
              {parsed.headers.map((header, idx) => (
                <th key={`h-${idx}`} scope="col" title={header}>{header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rowIdx) => (
              <tr key={`r-${rowIdx}`}>
                <td className="hbs-file-preview-dialog__table-rownum">{rowIdx + 1}</td>
                {parsed.headers.map((_, colIdx) => {
                  const value = row[colIdx] ?? ''
                  return (
                    <td key={`c-${colIdx}`} title={value}>{value}</td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {remaining > 0 && (
        <div className="hbs-file-preview-dialog__table-more">
          <button
            type="button"
            className="hbs-file-preview-dialog__btn hbs-file-preview-dialog__btn--accent"
            onClick={() => setRowLimit((cur) => cur + INITIAL_DELIMITED_ROWS)}
          >
            {uiText('显示更多行（剩余 {{count}} 行）', { count: remaining })}
          </button>
        </div>
      )}
      {truncated && (
        <div role="status" className="hbs-file-preview-dialog__footer-note">
          {truncatedLabel}
        </div>
      )}
    </div>
  )
}

export function WorkbenchFilePreviewDialog({
  items,
  initialIndex = 0,
  screenLabel,
  overlayZIndex,
  onClose,
}: WorkbenchFilePreviewDialogProps) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const moreTriggerId = useId()
  const titleId = useId()

  const dialogRef = useRef<HTMLDialogElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const menuGroupRef = useRef<HTMLDivElement>(null)
  const previewActionsRef = useRef<DocumentPreviewHandle>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null)
  const [index, setIndex] = useState(() => Math.max(0, Math.min(initialIndex, Math.max(0, items.length - 1))))
  const [storedTextInfo, setStoredTextInfo] = useState<{ itemId: string; text: string; truncated: boolean } | null>(null)
  const [docViewMode, setDocViewMode] = useState<'render' | 'source'>('render')
  const [jsonFormatted, setJsonFormatted] = useState(false)
  const [wrapOverride, setWrapOverride] = useState<{ itemId: string; value: boolean } | null>(null)
  const [copied, setCopied] = useState(false)
  const [saving, setSaving] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [srAnnouncement, setSrAnnouncement] = useState('')
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (items.length === 0) {
      onCloseRef.current()
      return
    }
    setIndex((current) => Math.max(0, Math.min(current, items.length - 1)))
  }, [items.length])

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  const activeItem = items[Math.max(0, Math.min(index, items.length - 1))]

  useEffect(() => {
    setDocViewMode('render')
    setJsonFormatted(false)
    setCopied(false)
    setMenuOpen(false)
  }, [activeItem?.id])

  useNativeSurfaceOverlay(true, () => (dialogRef.current ? [dialogRef.current] : []))

  useNativeDialog(dialogRef, {
    onDismiss: () => onCloseRef.current(),
    canDismiss: reason => reason !== 'cancel' || !dialogRef.current?.querySelector('.document-preview-info, .pdf-document-find'),
    fallbackFocus: closeBtnRef,
  })

  const goPrev = useCallback(() => {
    if (items.length <= 1) return
    setIndex((current) => (current - 1 + items.length) % items.length)
  }, [items.length])

  const goNext = useCallback(() => {
    if (items.length <= 1) return
    setIndex((current) => (current + 1) % items.length)
  }, [items.length])

  // Keyboard navigation across multiple files (`←` / `→`) + Escape fallback for non-showModal jsdom
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!ownsDialogKey(dialogRef.current, event)) return
      if (event.key === 'Escape') {
        const dialog = dialogRef.current
        if (dialog?.querySelector('.document-preview-info, .pdf-document-find')) return
        if (document.querySelector('[data-anchored-popup]')) return
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (items.length <= 1 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      const target = event.target
      if (
        target instanceof HTMLElement
        && (
          target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.tagName === 'SELECT'
          || target.isContentEditable
          || target.closest('[role="toolbar"], [role="menu"], [role="grid"], [role="tablist"], [data-anchored-popup]')
        )
      ) {
        return
      }
      const sel = window.getSelection?.()
      if (sel && !sel.isCollapsed) return
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'ArrowLeft') goPrev()
      else goNext()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [goNext, goPrev, items.length])

  const inlineText = useMemo(
    () => (activeItem ? decodePreviewableAttachmentText(activeItem.attachment) : null),
    [activeItem],
  )
  const activeStoredText = activeItem && storedTextInfo?.itemId === activeItem.id ? storedTextInfo : null
  const activeRawText = inlineText ?? activeStoredText?.text ?? null

  const isMarkdown = activeItem ? isMarkdownAttachment(activeItem.name, activeItem.attachment.mimeType) : false
  const delimitedKind = activeItem ? classifyDelimitedAttachment(activeItem.name, activeItem.attachment.mimeType) : null
  const isJson = activeItem ? isJsonAttachment(activeItem.name, activeItem.attachment.mimeType) : false
  const isStructuredCode = activeItem ? isStructuredCodeExtension(activeItem.name, activeItem.attachment.mimeType) : false
  const highlightLang = useMemo(() => {
    if (!activeItem) return ''
    const ext = fileExtensionOf(activeItem.name)
    return EXT_TO_HIGHLIGHT_LANG[ext] ?? (isJson ? 'json' : '')
  }, [activeItem, isJson])

  const prettyJson = useMemo(() => {
    if (!isJson || activeRawText === null || activeRawText.length > 2_000_000) return null
    try {
      const formatted = `${JSON.stringify(JSON.parse(activeRawText), null, 2)}\n`
      return formatted.trim() !== activeRawText.trim() ? formatted : null
    } catch {
      return null
    }
  }, [activeRawText, isJson])

  const displayedText = jsonFormatted && prettyJson ? prettyJson : activeRawText
  const defaultWrap = !isStructuredCode || ((isMarkdown || Boolean(delimitedKind)) && docViewMode === 'source')
  const wrapLines = activeItem && wrapOverride?.itemId === activeItem.id ? wrapOverride.value : defaultWrap

  const lineCount = useMemo(() => {
    if (displayedText === null) return null
    const normalized = displayedText.replace(/\r\n/gu, '\n')
    return Math.max(1, normalized.split('\n').length - Number(normalized.endsWith('\n')))
  }, [displayedText])

  // Install roving-tabindex fallback on header toolbar when native focusGroup is absent
  useEffect(
    () => installToolbarRovingFallback(toolbarRef.current),
    [activeItem?.id, activeRawText, docViewMode, prettyJson],
  )

  // Install menu keyboard fallback when overflow popup is open
  useLayoutEffect(() => {
    if (!menuOpen) return undefined
    return installMenuFocusFallback(menuGroupRef.current)
  }, [menuOpen])

  if (!activeItem) return null

  const { attachment } = activeItem
  const useInlineDelimitedStage = Boolean(delimitedKind && inlineText !== null)
  const officeKind = useInlineDelimitedStage ? undefined : officePreviewKind(activeItem.name)
  const isPdf = (attachment.mimeType ?? '').toLowerCase().includes('application/pdf') || /\.pdf$/iu.test(activeItem.name)
  const isNotebook = /\.ipynb$/iu.test(activeItem.name)
  const hasDocumentActions = Boolean(officeKind || isPdf)
  const byteLength = inferAttachmentByteLength(attachment, activeItem.byteLength)

  const canSave = Boolean(
    (attachment.storedFile && activeItem.previewSource && typeof window.workbench?.saveChatStoredAttachment === 'function')
    || (attachment.content !== undefined && (typeof window.workbench?.exportChatAttachments === 'function' || typeof Blob !== 'undefined')),
  )
  const canOpenWorkspace = Boolean(activeItem.workspaceSource || activeItem.onOpenWorkspaceSource)
  const canOpenInSystem = Boolean(activeItem.workspaceSource && typeof window.workbench?.openPathInSystem === 'function')
  const hasOverflowMenu = Boolean(hasDocumentActions || canOpenInSystem || activeItem.onQuoteToComposer || activeItem.onRemove)

  const hasStructuredRender = Boolean(isMarkdown || delimitedKind)
  const showRenderSwitch = Boolean(hasStructuredRender && activeRawText !== null && !officeKind && !isNotebook)
  const showCodeControls = Boolean(activeRawText !== null && !officeKind && !isNotebook && (!hasStructuredRender || docViewMode === 'source'))

  const handleCopyText = async () => {
    if (displayedText === null) return
    try {
      await navigator.clipboard.writeText(displayedText)
      setCopied(true)
      setSrAnnouncement(uiText('已复制'))
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setSrAnnouncement(uiText('复制失败，请重试。'))
      addToast({ type: 'error', message: uiText('复制失败，请重试。') })
    }
  }

  const handleSave = async () => {
    if (saving) return
    setSaving(true)
    try {
      if (attachment.storedFile && activeItem.previewSource && typeof window.workbench?.saveChatStoredAttachment === 'function') {
        const saved = await window.workbench.saveChatStoredAttachment(activeItem.previewSource)
        if (saved) {
          setSrAnnouncement(uiText('已保存附件'))
          addToast({ type: 'success', message: uiText('已保存附件') })
        }
        return
      }
      if (attachment.content !== undefined && typeof window.workbench?.exportChatAttachments === 'function') {
        const saved = await window.workbench.exportChatAttachments([
          { kind: 'base64', name: activeItem.name, base64Content: attachment.content },
        ])
        if (saved) {
          setSrAnnouncement(uiText('已保存附件'))
          addToast({ type: 'success', message: uiText('已保存附件') })
        }
        return
      }
      if (attachment.content !== undefined) {
        const bytes = Uint8Array.fromBase64(attachment.content)
        const url = URL.createObjectURL(new Blob([bytes], { type: attachment.mimeType || 'application/octet-stream' }))
        const link = document.createElement('a')
        link.href = url
        link.download = activeItem.name || 'attachment'
        document.body.append(link)
        link.click()
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 500)
        setSrAnnouncement(uiText('已保存附件'))
      }
    } catch (error) {
      setSrAnnouncement(uiText('保存附件失败'))
      addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    } finally {
      setSaving(false)
    }
  }

  const handleOpenWorkspace = () => {
    if (activeItem.onOpenWorkspaceSource) {
      activeItem.onOpenWorkspaceSource()
      return
    }
    const ws = activeItem.workspaceSource
    if (!ws) return
    onClose()
    useWorkbenchStore.getState().openWorkbenchSurface('files', {
      path: ws.relativePath,
      workspacePath: ws.workspacePath,
      startLine: ws.startLine,
      endLine: ws.endLine,
    })
  }

  const handleOpenInSystem = () => {
    const ws = activeItem.workspaceSource
    if (!ws || typeof window.workbench?.openPathInSystem !== 'function') return
    void window.workbench.openPathInSystem({
      folderPath: ws.workspacePath,
      relativePath: ws.relativePath,
    }).then((result) => {
      if (!result.ok) addToast({ type: 'error', message: result.message || uiText('文件操作未完成。') })
    }).catch((error: unknown) => {
      addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    })
  }

  const handleMarkdownClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as Element | null)?.closest?.('a[href]')
    if (anchor instanceof HTMLAnchorElement && /^https?:/iu.test(anchor.href)) {
      event.preventDefault()
      event.stopPropagation()
      void openPreferredBrowserLink({ url: anchor.href }).catch((error: unknown) => {
        addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      })
    }
  }

  const renderRichTextStage = (text: string, truncated: boolean) => {
    if (delimitedKind && docViewMode === 'render') {
      return (
        <AttachmentDelimitedTableStage
          text={text}
          kind={delimitedKind}
          truncated={truncated}
          truncatedLabel={t('chatHistory.storedAttachmentPreviewTruncated')}
        />
      )
    }
    if (isMarkdown && docViewMode === 'render') {
      return (
        <>
          <div className="hbs-file-preview-dialog__markdown-scroll" onClick={handleMarkdownClick}>
            <div className="hbs-file-preview-dialog__markdown-inner">
              <Suspense
                fallback={
                  <AttachmentCodeStage
                    text={text}
                    language="markdown"
                    wrapLines
                    truncated={false}
                    truncatedLabel=""
                  />
                }
              >
                <LazyMarkdownContent
                  text={text}
                  filePreview
                  urlTransform={safeAttachmentMarkdownUrlTransform}
                />
              </Suspense>
            </div>
          </div>
          {truncated && (
            <div role="status" className="hbs-file-preview-dialog__footer-note">
              {t('chatHistory.storedAttachmentPreviewTruncated')}
            </div>
          )}
        </>
      )
    }
    return (
      <AttachmentCodeStage
        text={jsonFormatted && prettyJson ? prettyJson : text}
        language={highlightLang}
        wrapLines={wrapLines}
        truncated={truncated}
        truncatedLabel={t('chatHistory.storedAttachmentPreviewTruncated')}
      />
    )
  }

  const metaParts = [
    byteLength !== undefined ? formatBytes(byteLength) : '',
    lineCount !== null && !officeKind && !isPdf && !isNotebook
      ? (lineCount === 1 ? uiText('1 行') : uiText('{{count}} 行', { count: lineCount }))
      : '',
  ].filter(Boolean)

  const dynamicDocActions: readonly DocumentPreviewAction[] = menuOpen
    ? (previewActionsRef.current?.getActions() ?? [])
    : []

  return createPortal(
    <dialog
      ref={dialogRef}
      className="hbs-file-preview-dialog"
      {...({ closedby: 'any' } as Record<string, unknown>)}
      data-screen-label={screenLabel ?? uiText('文件预览')}
      aria-labelledby={activeItem.name ? titleId : undefined}
      aria-label={activeItem.name || uiText('文件预览')}
      style={overlayZIndex ? { zIndex: overlayZIndex } : undefined}
    >
      <p role="status" className="hbs-file-preview-dialog__sr-status">
        {srAnnouncement}
      </p>

      <header className="hbs-file-preview-dialog__header">
        <div className="hbs-file-preview-dialog__identity">
          <FileTypeIcon path={activeItem.name} size={16} />
          <h2 id={titleId} className="hbs-file-preview-dialog__title" title={activeItem.name}>
            {activeItem.name}
          </h2>
          {metaParts.length > 0 && (
            <span className="hbs-file-preview-dialog__meta">{metaParts.join(' · ')}</span>
          )}
          {activeItem.statusBadge && (
            <span className="hbs-file-preview-dialog__badge">{activeItem.statusBadge}</span>
          )}
          {items.length > 1 && (
            <div className="hbs-file-preview-dialog__pager" role="group" aria-label={uiText('文件预览')}>
              <button
                type="button"
                className="hbs-file-preview-dialog__btn hbs-file-preview-dialog__btn--compact hbs-file-preview-dialog__btn--icon"
                onClick={goPrev}
                data-hbs-tooltip={uiText('上一个文件')} data-hbs-tooltip-shortcut="←"
                aria-label={uiText('上一个文件')}
              >
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m15 18-6-6 6-6" />
                </svg>
              </button>
              <span className="hbs-file-preview-dialog__pager-count">
                {uiText('附件 {{current}} / {{total}}', { current: index + 1, total: items.length })}
              </span>
              <button
                type="button"
                className="hbs-file-preview-dialog__btn hbs-file-preview-dialog__btn--compact hbs-file-preview-dialog__btn--icon"
                onClick={goNext}
                data-hbs-tooltip={uiText('下一个文件')} data-hbs-tooltip-shortcut="→"
                aria-label={uiText('下一个文件')}
              >
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m9 18 6-6-6-6" />
                </svg>
              </button>
            </div>
          )}
        </div>

        <div
          ref={toolbarRef}
          role="toolbar"
          aria-label={uiText('文件预览操作')}
          className="hbs-file-preview-dialog__toolbar"
          {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
        >
          {/* Portaled PDF / Office view & zoom controls land directly here with zero duplicate filename row */}
          <div ref={setToolbarHost} className="hbs-file-preview-dialog__portal-slot" />

          {showRenderSwitch && (
            <div role="group" aria-label={uiText('渲染')} className="hbs-file-preview-dialog__segmented">
              <button
                type="button"
                className="hbs-file-preview-dialog__btn hbs-file-preview-dialog__btn--compact"
                aria-pressed={docViewMode === 'render'}
                onClick={() => setDocViewMode('render')}
              >
                {uiText('渲染')}
              </button>
              <button
                type="button"
                className="hbs-file-preview-dialog__btn hbs-file-preview-dialog__btn--compact"
                aria-pressed={docViewMode === 'source'}
                onClick={() => setDocViewMode('source')}
              >
                {uiText('源码')}
              </button>
            </div>
          )}

          {showCodeControls && (
            <div role="group" aria-label={uiText('自动换行')} className="hbs-file-preview-dialog__group">
              {prettyJson && (
                <button
                  type="button"
                  className="hbs-file-preview-dialog__btn"
                  aria-pressed={jsonFormatted}
                  onClick={() => setJsonFormatted((cur) => !cur)}
                  data-hbs-tooltip={uiText('格式化')}
                >
                  <span>{uiText('格式化')}</span>
                </button>
              )}
              <button
                type="button"
                className="hbs-file-preview-dialog__btn"
                aria-pressed={wrapLines}
                aria-label={uiText('自动换行')}
                data-hbs-tooltip={uiText('自动换行')}
                onClick={() => setWrapOverride({ itemId: activeItem.id, value: !wrapLines })}
              >
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 6h18" />
                  <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
                  <polyline points="16 16 14 18 16 20" />
                  <path d="M3 18h7" />
                </svg>
                <span>{uiText('自动换行')}</span>
              </button>
            </div>
          )}

          {activeItem.onExpandPastedText && (
            <button
              type="button"
              className="hbs-file-preview-dialog__btn hbs-file-preview-dialog__btn--accent"
              onClick={() => {
                const expand = activeItem.onExpandPastedText
                onClose()
                expand?.()
              }}
            >
              <span>{uiText('在文本框中显示')}</span>
            </button>
          )}

          {displayedText !== null && !officeKind && !isNotebook && (
            <button
              type="button"
              className="hbs-file-preview-dialog__btn"
              aria-label={uiText('复制代码')}
              data-hbs-tooltip={uiText('复制代码')}
              onClick={() => { void handleCopyText() }}
            >
              {copied ? (
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--success, currentColor)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="9" y="9" width="13" height="13" rx="2" />
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                </svg>
              )}
              <span>{uiText(copied ? '已复制' : '复制')}</span>
            </button>
          )}

          {canSave && (
            <button
              type="button"
              className="hbs-file-preview-dialog__btn"
              aria-disabled={saving ? 'true' : undefined}
              data-hbs-tooltip={uiText('另存为')}
              aria-label={uiText('另存为')}
              onClick={() => { if (!saving) void handleSave() }}
            >
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
              <span>{uiText('另存为')}</span>
            </button>
          )}

          {canOpenWorkspace && (
            <button
              type="button"
              className="hbs-file-preview-dialog__btn"
              data-hbs-tooltip={uiText('在侧面板中打开')}
              aria-label={uiText('在侧面板中打开')}
              onClick={handleOpenWorkspace}
            >
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <line x1="15" y1="3" x2="15" y2="21" />
              </svg>
              <span>{uiText('在侧面板中打开')}</span>
            </button>
          )}

          {hasOverflowMenu && (
            <span className="hbs-file-preview-dialog__menu-anchor">
              <button
                ref={moreBtnRef}
                id={moreTriggerId}
                type="button"
                className="hbs-file-preview-dialog__btn hbs-file-preview-dialog__btn--icon"
                aria-label={uiText('更多预览操作')}
                data-hbs-tooltip={uiText('更多预览操作')}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((cur) => !cur)}
              >
                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                  <circle cx="5" cy="12" r="1.75" />
                  <circle cx="12" cy="12" r="1.75" />
                  <circle cx="19" cy="12" r="1.75" />
                </svg>
              </button>
              {menuOpen && (
                <AnchoredPopup
                  align="end"
                  side="bottom"
                  initialFocus="button:not(:disabled)"
                  className="hbs-file-preview-dialog__menu-popup"
                  onDismiss={() => setMenuOpen(false)}
                >
                  <div
                    ref={menuGroupRef}
                    className="hbs-file-preview-dialog__menu-list"
                    aria-labelledby={moreTriggerId}
                    {...({ focusgroup: 'menu nomemory' } as Record<string, unknown>)}
                  >
                    {dynamicDocActions.map((action, idx) => (
                      <button
                        key={`doc-${idx}`}
                        type="button"
                        disabled={action.disabled}
                        onClick={() => {
                          setMenuOpen(false)
                          action.click()
                        }}
                      >
                        <span>{action.label}</span>
                      </button>
                    ))}
                    {dynamicDocActions.length > 0 && (canOpenInSystem || activeItem.onQuoteToComposer || activeItem.onRemove) && (
                      <hr className="hbs-file-preview-dialog__menu-sep" />
                    )}
                    {canOpenInSystem && (
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false)
                          handleOpenInSystem()
                        }}
                      >
                        <span>{uiText('外部打开')}</span>
                      </button>
                    )}
                    {activeItem.onQuoteToComposer && (
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false)
                          activeItem.onQuoteToComposer?.()
                          onClose()
                        }}
                      >
                        <span>{uiText('添加到输入器')}</span>
                      </button>
                    )}
                    {activeItem.onRemove && (
                      <button
                        type="button"
                        data-danger="1"
                        onClick={() => {
                          setMenuOpen(false)
                          activeItem.onRemove?.()
                        }}
                      >
                        <span>{uiText('从附件移除')}</span>
                      </button>
                    )}
                  </div>
                </AnchoredPopup>
              )}
            </span>
          )}

          <span className="hbs-file-preview-dialog__sep" role="separator" aria-orientation="vertical" />

          <button
            ref={closeBtnRef}
            type="button"
            className="hbs-file-preview-dialog__btn hbs-file-preview-dialog__btn--icon"
            onClick={onClose}
            data-hbs-tooltip={uiText('关闭')} data-hbs-tooltip-shortcut="Esc"
            aria-label={uiText('关闭')}
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
      </header>

      <div className="hbs-file-preview-dialog__stage">
        {useInlineDelimitedStage && inlineText !== null ? (
          renderRichTextStage(inlineText, false)
        ) : (
          <ChatAttachmentFilePreview
            key={activeItem.id}
            attachment={attachment}
            source={activeItem.previewSource}
            toolbarHost={toolbarHost}
            previewActionsRef={previewActionsRef}
            hideInlineActions
            fillViewport
            onOpenWorkspaceSource={canOpenWorkspace ? handleOpenWorkspace : undefined}
            onResolvedStoredText={(info) => {
              setStoredTextInfo((cur) => {
                if (!info) return cur?.itemId === activeItem.id ? null : cur
                if (cur?.itemId === activeItem.id && cur.text === info.text && cur.truncated === info.truncated) return cur
                return { itemId: activeItem.id, text: info.text, truncated: info.truncated }
              })
            }}
            renderStoredText={({ text, truncated }) => renderRichTextStage(text, truncated)}
          >
            {inlineText !== null ? (
              renderRichTextStage(inlineText, false)
            ) : (
              <div role="status" className="hbs-file-preview-dialog__empty">
                {attachment.content === undefined && !attachment.storedFile && !attachment.preview
                  ? uiText('附件内容不可用，请重新添加。')
                  : uiText('此类型没有文本预览。')}
              </div>
            )}
          </ChatAttachmentFilePreview>
        )}
      </div>
    </dialog>,
    document.body,
  )
}
