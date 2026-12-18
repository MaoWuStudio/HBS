// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Bold, Check, ChevronDown, Italic, Link2 } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { editComposerLink, formatComposerParagraphs, readComposerBlockType, readComposerInlineLink, toggleComposerEmphasis, type ComposerBlockType, type ComposerMarkdownEdit, type ComposerTextSelection } from './composerMarkdownEditing'
import './PrototypeComposerSelectionToolbar.css'

interface Props {
  textareaRef: RefObject<HTMLTextAreaElement | null>
  value: string
  setValue: (value: string) => void
  enabled: boolean
}
interface Selection extends ComposerTextSelection { value: string; left: number; right: number; top: number; bottom: number; width: number }
interface LocalEdit { before: string; after: string; beforeSelection: ComposerTextSelection; afterSelection: ComposerTextSelection }

// 浮层与选区之间的间距，以及浮层与视口边缘的安全边距。
const GAP = 8, MARGIN = 8

function selectedPosition(input: HTMLTextAreaElement, start: number, end: number) {
  const rect = input.getBoundingClientRect(), css = getComputedStyle(input)
  const mirror = document.createElement('div')
  Object.assign(mirror.style, { position: 'fixed', visibility: 'hidden', pointerEvents: 'none', left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, boxSizing: 'border-box', whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
    font: css.font, letterSpacing: css.letterSpacing, lineHeight: css.lineHeight, padding: css.padding, border: css.border, tabSize: css.tabSize,
  })
  const first = document.createElement('span'), last = document.createElement('span')
  first.textContent = last.textContent = '\u200b'
  mirror.append(document.createTextNode(input.value.slice(0, start)), first, document.createTextNode(input.value.slice(start, end)), last, document.createTextNode(input.value.slice(end)))
  document.body.append(mirror)
  const firstRect = first.getBoundingClientRect(), lastRect = last.getBoundingClientRect()
  mirror.remove()
  // 镜像不随输入框滚动，减去 scrollTop 才是视口坐标；再收敛到输入框可见范围，
  // 选区滚出视野时浮层贴着输入框边缘，不会飘到无关位置。
  const top = Math.min(Math.max(firstRect.top - input.scrollTop, rect.top), rect.bottom)
  const bottom = Math.max(Math.min(lastRect.bottom - input.scrollTop, rect.bottom), rect.top)
  return { left: firstRect.left - input.scrollLeft, right: Math.min(rect.right, window.innerWidth - MARGIN), top, bottom, width: Math.min(280, rect.width) }
}

export function PrototypeComposerSelectionToolbar(props: Props) {
  const { t } = useI18n()
  const latest = useRef(props); latest.current = props
  const root = useRef<HTMLDivElement>(null)
  const composing = useRef(false), editing = useRef(false), dismissed = useRef(false)
  const undo = useRef<LocalEdit[]>([]), redo = useRef<LocalEdit[]>([])
  const [selection, setSelection] = useState<Selection>()
  const selected = useRef(selection); selected.current = selection
  const [menu, setMenu] = useState(false)
  const [placement, setPlacement] = useState<{ left: number; top: number; maxHeight: number; above: boolean }>()
  const [link, setLink] = useState<{ label: string; url: string; existing: boolean }>()
  const linkInput = useRef<HTMLInputElement>(null)
  const close = () => { dismissed.current = true; setSelection(undefined); setMenu(false); setLink(undefined) }
  const read = () => {
    const input = latest.current.textareaRef.current
    if (!input || !latest.current.enabled || input.disabled || composing.current || dismissed.current) { setSelection(undefined); return }
    if (document.activeElement !== input) {
      if (!root.current?.contains(document.activeElement)) { setSelection(undefined); setMenu(false); setLink(undefined) }
      return
    }
    const start = input.selectionStart, end = input.selectionEnd
    if (start === end) { setSelection(undefined); setMenu(false); setLink(undefined); return }
    setSelection({ start, end, value: input.value, ...selectedPosition(input, start, end) })
  }
  const apply = (operation: ComposerMarkdownEdit) => {
    const input = latest.current.textareaRef.current, current = selected.current
    if (!input || !current || current.value !== input.value || composing.current || !latest.current.enabled) { close(); return }
    const before = input.value, scrollTop = input.scrollTop
    editing.current = true
    input.focus({ preventScroll: true }); input.setSelectionRange(operation.replaceStart, operation.replaceEnd)
    let native = false
    // Chromium's insertText transaction preserves native typing/undo history.
    // Direct value changes below are a guarded fallback for hosts without it.
    try { native = typeof document.execCommand === 'function' && document.execCommand('insertText', false, operation.replacement) && input.value === operation.value } catch { /* Use a local format transaction. */ }
    if (!native) {
      input.value = operation.value
      undo.current.push({ before, after: operation.value, beforeSelection: current, afterSelection: operation })
      redo.current = []
    }
    // Input event delivery differs by engine; React's value already matches the
    // DOM on the native path, so this sync does not replace its undo buffer.
    latest.current.setValue(operation.value)
    input.setSelectionRange(operation.start, operation.end)
    input.scrollTop = scrollTop
    editing.current = false; dismissed.current = false
    setMenu(false); setLink(undefined); read()
  }
  const openLink = () => {
    const input = latest.current.textareaRef.current, current = selected.current
    if (!input || !current || current.value !== input.value) return
    const existing = readComposerInlineLink(input.value, current)
    setMenu(false); setLink({ label: existing?.label ?? input.value.slice(current.start, current.end), url: existing?.url ?? '', existing: Boolean(existing) })
  }
  const actions = useRef({ apply, openLink, close, read }); actions.current = { apply, openLink, close, read }
  useNativeSurfaceOverlay(props.enabled && Boolean(selection), () => [root.current, ...Array.from(root.current?.children ?? [])])
  useEffect(() => {
    const input = props.textareaRef.current
    if (!input) return
    const select = () => { if (!editing.current) actions.current.read() }
    const interact = () => { dismissed.current = false; select() }
    const compositionStart = () => { composing.current = true; actions.current.close() }
    const compositionEnd = () => { composing.current = false; dismissed.current = false; select() }
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || composing.current || !latest.current.enabled || input.disabled) return
      if (event.key === 'Escape' && selected.current) { event.preventDefault(); event.stopPropagation(); actions.current.close(); return }
      const modifier = event.ctrlKey || event.metaKey
      const name = event.key.toLowerCase()
      if (modifier && !event.altKey && (name === 'z' || name === 'y' && !event.shiftKey)) {
        const forward = name === 'y' || event.shiftKey, source = forward ? redo : undo, target = forward ? undo : redo
        const item = source.current.at(-1)
        if (item && input.value === (forward ? item.before : item.after)) {
          event.preventDefault(); event.stopPropagation(); source.current.pop(); target.current.push(item)
          const value = forward ? item.after : item.before, range = forward ? item.afterSelection : item.beforeSelection
          input.value = value; latest.current.setValue(value); input.setSelectionRange(range.start, range.end); dismissed.current = false; select()
        }
        return
      }
      dismissed.current = false
      if (!modifier || event.altKey || event.shiftKey || input.selectionStart === input.selectionEnd || !['b', 'i', 'k'].includes(name)) return
      event.preventDefault(); event.stopPropagation()
      const range = { start: input.selectionStart, end: input.selectionEnd, value: input.value, ...selectedPosition(input, input.selectionStart, input.selectionEnd) }
      selected.current = range; setSelection(range)
      if (name === 'k') actions.current.openLink()
      else actions.current.apply(toggleComposerEmphasis(input.value, range, name === 'b' ? 'bold' : 'italic'))
    }
    input.addEventListener('keydown', key, true)
    input.addEventListener('select', select); input.addEventListener('input', interact); input.addEventListener('pointerup', interact)
    input.addEventListener('compositionstart', compositionStart); input.addEventListener('compositionend', compositionEnd)
    document.addEventListener('selectionchange', select); document.addEventListener('focusin', select)
    document.addEventListener('scroll', select, true); window.addEventListener('resize', select)
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(select); resize?.observe(input)
    return () => {
      resize?.disconnect(); input.removeEventListener('keydown', key, true)
      input.removeEventListener('select', select); input.removeEventListener('input', interact); input.removeEventListener('pointerup', interact)
      input.removeEventListener('compositionstart', compositionStart); input.removeEventListener('compositionend', compositionEnd)
      document.removeEventListener('selectionchange', select); document.removeEventListener('focusin', select)
      document.removeEventListener('scroll', select, true); window.removeEventListener('resize', select)
    }
  }, [props.textareaRef, props.enabled])
  useLayoutEffect(() => { if (!props.enabled || (selection && selection.value !== props.value)) close(); else read() }, [props.enabled, props.value])
  // 浮层优先落在选区上方，允许越出输入框盖住上方界面；先量出真实尺寸再定位，
  // 只有上方确实塞不下才翻到选区下方，避免压住正在编辑的文字。
  useLayoutEffect(() => {
    const node = root.current
    if (!selection || !node) return
    const box = node.getBoundingClientRect()
    const roomAbove = selection.top - GAP - MARGIN, roomBelow = window.innerHeight - MARGIN - GAP - selection.bottom
    const above = box.height <= roomAbove || roomAbove >= roomBelow
    const maxHeight = Math.max(120, above ? roomAbove : roomBelow), height = Math.min(box.height, maxHeight)
    const next = { left: Math.max(MARGIN, Math.min(selection.left, selection.right - box.width)),
      top: Math.max(MARGIN, Math.min(above ? selection.top - GAP - height : selection.bottom + GAP, window.innerHeight - MARGIN - height)), maxHeight, above }
    setPlacement((current) => current && current.left === next.left && current.top === next.top && current.maxHeight === next.maxHeight && current.above === next.above ? current : next)
  }, [selection, menu, link])
  useEffect(() => { if (link) linkInput.current?.focus() }, [Boolean(link)])
  if (!selection || !props.enabled) return null
  const labels = { text: t('prototype.chat.formatText'), h1: t('prototype.chat.formatHeading1'), h2: t('prototype.chat.formatHeading2'), h3: t('prototype.chat.formatHeading3'), ordered: t('prototype.chat.formatOrdered'), unordered: t('prototype.chat.formatUnordered') }
  const type = readComposerBlockType(selection.value, selection)
  // 浮层在上方时整体贴着选区底边生长：菜单/链接表单朝上展开，工具条本身不跟着跳走。
  return createPortal(<div ref={root} className={`hbs-composer-format${placement?.above ? ' hbs-composer-format--above' : ''}`} style={{ left: placement?.left ?? selection.left, top: placement?.top ?? selection.top, maxWidth: selection.width, maxHeight: placement?.maxHeight, visibility: placement ? undefined : 'hidden' }}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); props.textareaRef.current?.focus({ preventScroll: true }) } }}
    onMouseDown={(event) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault() }}>
    <div className="hbs-composer-format-bar" role="toolbar" aria-label={t('prototype.chat.formatSelection')}>
      <button type="button" aria-label={t('prototype.chat.formatLink')} data-hbs-tooltip={t('prototype.chat.formatLink')} data-hbs-tooltip-shortcut="Ctrl+K" onClick={openLink}><Link2 size={14}/></button>
      <button type="button" aria-label={t('prototype.chat.formatBold')} data-hbs-tooltip={t('prototype.chat.formatBold')} data-hbs-tooltip-shortcut="Ctrl+B" onClick={() => apply(toggleComposerEmphasis(selection.value, selection, 'bold'))}><Bold size={14}/></button>
      <button type="button" aria-label={t('prototype.chat.formatItalic')} data-hbs-tooltip={t('prototype.chat.formatItalic')} data-hbs-tooltip-shortcut="Ctrl+I" onClick={() => apply(toggleComposerEmphasis(selection.value, selection, 'italic'))}><Italic size={14}/></button>
      <button type="button" aria-haspopup="menu" aria-expanded={menu} onClick={() => { setLink(undefined); setMenu(!menu) }}>{type === 'mixed' ? t('prototype.chat.formatType') : labels[type]}<ChevronDown size={12}/></button>
    </div>
    {menu && <div className="hbs-composer-format-menu" role="menu">{(Object.keys(labels) as ComposerBlockType[]).map((kind) => <button type="button" role="menuitemradio" aria-checked={kind === type} key={kind} onClick={() => apply(formatComposerParagraphs(selection.value, selection, kind))}>{labels[kind]}{kind === type && <Check size={13}/>}</button>)}</div>}
    {link && <form className="hbs-composer-link-form" onSubmit={(event) => { event.preventDefault(); if (link.url.trim()) apply(editComposerLink(selection.value, selection, link.label, link.url)) }}>
      <label>{t('prototype.chat.formatLinkText')}<input value={link.label} onChange={e=>setLink({...link,label:e.target.value})}/></label>
      <label>{t('prototype.chat.formatLinkUrl')}<input ref={linkInput} value={link.url} onChange={e=>setLink({...link,url:e.target.value})}/></label>
      <div>{link.existing && <button type="button" onClick={()=>apply(editComposerLink(selection.value,selection,link.label,null))}>{t('prototype.chat.formatRemoveLink')}</button>}<span/>
        <button type="button" onClick={()=>{setLink(undefined);props.textareaRef.current?.focus({preventScroll:true})}}>{t('prototype.chat.formatCancel')}</button>
        <button type="submit" disabled={!link.url.trim()}>{t('prototype.chat.formatApply')}</button></div>
    </form>}
  </div>, document.body)
}
