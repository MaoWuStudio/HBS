// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { useGlobalDragReset } from '@/lib/useGlobalDragReset'
import { hasComposerDropPayload } from './composerDropPayload'
import type { PrototypeComposerProps } from './prototypeComposerTypes'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const noop = () => undefined

function computeComposerBigHeight(colH: number, chrome: number, outer: number) {
  const high = Math.max(120, colH - 200 - chrome - outer)
  return colH ? Math.max(120, Math.min(Math.max(220, Math.round(colH * 0.6) - chrome), high)) : 300
}

/** Direct hook port of the r41 input component's local state and renderVals(). */
export function usePrototypeComposerViewModel<PreviewBlock>(props: PrototypeComposerProps<PreviewBlock>) {
  const uiText = usePrototypeText()
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const plusRef = useRef<HTMLButtonElement>(null)
  const chipRowRef = useRef<HTMLDivElement>(null)
  const ownTextareaRef = useRef<HTMLTextAreaElement>(null)
  const taRef = props.textareaRef ?? ownTextareaRef
  const [chipOver, setChipOver] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [localDrag, setLocalDrag] = useState(false)
  const [localDragAnnotate, setLocalDragAnnotate] = useState(false)
  const [metrics, setMetrics] = useState({ colH: 0, chrome: 0, outer: 0 })
  const metricsRef = useRef(metrics)
  metricsRef.current = metrics
  const chipFrame = useRef<number | null>(null)
  const columnFrame = useRef<number | null>(null)
  const chipSignature = useRef('')
  const inputWidth = useRef(0)
  const autoExpansion = useRef<{ pendingValue: string | null } | null>(null)
  const onBigRef = useRef(props.onBig)
  onBigRef.current = props.onBig
  const canExpand = Boolean(props.onBig)
  const nativeFieldSizing = typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content')
    && typeof ResizeObserver !== 'undefined'
  const closePlus = props.onPlusClose
  const signature = (props.caps?.chips ?? []).map((chip) => `${chip.id}:${chip.label}`).join('|') + `#${props.caps?.total ?? 0}`

  const measureColumn = useCallback(() => {
    const root = rootRef.current
    const scroller = props.messageScrollRef?.current
      ?? root?.closest('[data-surface="chat"]')?.querySelector<HTMLElement>('[data-hbs-msgscroll]')
      ?? root?.closest('.conversation-stream')?.querySelector<HTMLElement>('[data-hbs-msgscroll]')
      ?? document.querySelector<HTMLElement>('[data-hbs-msgscroll]')
    const height = scroller?.parentElement?.clientHeight ?? 0
    const textarea = taRef.current
    if (!root) return
    const automatic = props.big && canExpand && !props.preview ? autoExpansion.current : null
    if (textarea && automatic) {
      const scrollTop = textarea.scrollTop
      textarea.style.height = 'auto'
      textarea.style.minHeight = '0px'
      textarea.style.maxHeight = 'none'
      const contentHeight = textarea.scrollHeight
      const probeRootHeight = root.getBoundingClientRect().height
      const liveChrome = Math.max(0, Math.round(probeRootHeight - textarea.getBoundingClientRect().height)) || metricsRef.current.chrome
      const liveColH = height || metricsRef.current.colH
      const liveOuter = height && scroller
        ? Math.max(0, Math.round(height - scroller.clientHeight - probeRootHeight))
        : metricsRef.current.outer
      const liveBigHeight = computeComposerBigHeight(liveColH, liveChrome, liveOuter)
      textarea.style.minHeight = '46px'
      if (automatic.pendingValue !== textarea.value) {
        automatic.pendingValue = null
        if (contentHeight <= 180) {
          autoExpansion.current = null
          textarea.style.maxHeight = '180px'
          textarea.style.height = `${Math.min(180, Math.max(46, contentHeight))}px`
          textarea.scrollTop = scrollTop
          onBigRef.current?.(false)
        } else {
          textarea.style.maxHeight = `${liveBigHeight}px`
          textarea.style.height = `${Math.min(liveBigHeight, Math.max(46, contentHeight))}px`
          textarea.scrollTop = scrollTop
        }
      } else {
        textarea.style.maxHeight = `${liveBigHeight}px`
        textarea.style.height = `${Math.min(liveBigHeight, Math.max(46, contentHeight))}px`
        textarea.scrollTop = scrollTop
      }
    } else if (textarea && !(props.big && canExpand)) {
      textarea.style.height = 'auto'
      if (!nativeFieldSizing) textarea.style.height = `${Math.min(180, Math.max(46, textarea.scrollHeight))}px`
    }
    const rootHeight = root.getBoundingClientRect().height
    const chrome = textarea ? Math.max(0, Math.round(rootHeight - textarea.getBoundingClientRect().height)) : undefined
    const outer = height && scroller ? Math.max(0, Math.round(height - scroller.clientHeight - rootHeight)) : undefined
    setMetrics((current) => {
      const next = {
        colH: height || current.colH,
        chrome: chrome !== undefined && Math.abs(chrome - current.chrome) > 2 ? chrome : current.chrome,
        outer: outer !== undefined && Math.abs(outer - current.outer) > 2 ? outer : current.outer,
      }
      return next.colH === current.colH && next.chrome === current.chrome && next.outer === current.outer ? current : next
    })
  }, [props.messageScrollRef, props.big, canExpand, props.preview, taRef, nativeFieldSizing])

  useEffect(() => { if (!props.big) autoExpansion.current = null }, [props.big])

  // Native compact fields grow and shrink with wrapping. The existing
  // ResizeObserver updates chrome metrics only when the box actually changes.
  const measuredValue = nativeFieldSizing && !props.big ? undefined : props.value
  useLayoutEffect(() => {
    measureColumn()
    const width = rootRef.current?.clientWidth ?? 0
    if (chipSignature.current !== signature || inputWidth.current !== width) {
      chipSignature.current = signature
      inputWidth.current = width
      setChipOver(false)
      if (chipFrame.current !== null) cancelAnimationFrame(chipFrame.current)
      chipFrame.current = requestAnimationFrame(() => { chipFrame.current = null; if (chipRowRef.current) setChipOver(chipRowRef.current.scrollHeight > 55) })
    } else if (chipRowRef.current) setChipOver(chipRowRef.current.scrollHeight > 55)
  }, [measureColumn, measuredValue, props.caps?.on, signature])

  useEffect(() => {
    const measure = () => {
      if (columnFrame.current !== null) cancelAnimationFrame(columnFrame.current)
      columnFrame.current = requestAnimationFrame(() => {
        columnFrame.current = null
        measureColumn()
        if (rootRef.current?.clientWidth !== inputWidth.current) {
          inputWidth.current = rootRef.current?.clientWidth ?? 0
          setChipOver(false)
          if (chipFrame.current !== null) cancelAnimationFrame(chipFrame.current)
          chipFrame.current = requestAnimationFrame(() => { chipFrame.current = null; if (chipRowRef.current) setChipOver(chipRowRef.current.scrollHeight > 55) })
        }
      })
    }
    window.addEventListener('resize', measure)
    document.fonts?.addEventListener('loadingdone', measure)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    if (rootRef.current) observer?.observe(rootRef.current)
    const column = props.messageScrollRef?.current?.parentElement ?? rootRef.current?.closest('[data-surface="chat"]')
    if (column) observer?.observe(column)
    // Theme font tokens can change wrapping without changing the already-sized textarea.
    const theme = typeof MutationObserver === 'undefined' ? null : new MutationObserver(measure)
    theme?.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-theme-preset'] })
    return () => { window.removeEventListener('resize', measure); document.fonts?.removeEventListener('loadingdone', measure); observer?.disconnect(); theme?.disconnect() }
  }, [measureColumn, props.messageScrollRef])

  useEffect(() => {
    if (!props.plus?.open) return
    const pointer = (event: globalThis.MouseEvent) => {
      if (event.target instanceof Node && (menuRef.current?.contains(event.target) || plusRef.current?.contains(event.target))) return
      closePlus()
    }
    const key = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape' && !event.isComposing && event.keyCode!==229 && !(event.target instanceof Element && event.target.closest('.extension-quick-menu'))) closePlus() }
    document.addEventListener('mousedown', pointer, true)
    document.addEventListener('keydown', key, true)
    return () => { document.removeEventListener('mousedown', pointer, true); document.removeEventListener('keydown', key, true) }
  }, [closePlus, props.plus?.open])

  useEffect(() => () => {
    if (chipFrame.current !== null) cancelAnimationFrame(chipFrame.current)
    if (columnFrame.current !== null) cancelAnimationFrame(columnFrame.current)
  }, [])

  const big = Boolean(props.big && props.onBig)
  const preview = big && Boolean(props.preview)
  const fixedBig = big && (preview || !autoExpansion.current)
  const bigHeight = computeComposerBigHeight(metrics.colH, metrics.chrome, metrics.outer)
  // 贴角按钮悬停才出：光标落在输入器里不算，否则一进会话它就常驻在角上。
  const cornerShow = Boolean(props.onBig) && (big || hovered || props.value.split('\n').length >= 4)
  const chips = (props.chips ?? []).map((chip) => {
    const hasRing = Boolean(chip.ring || chip.ringSegments?.length)
    return { ...chip, label: chip.label ?? '', p1: chip.p1 ?? '', p2: chip.p2 ?? '', ring: chip.ring ?? '', hasLabel: Boolean(chip.label), hasIcon: Boolean(chip.p1 && !hasRing), hasRing, expanded: Boolean(chip.expanded), color: chip.color ?? 'var(--text-secondary)', bg: chip.bg ?? (chip.expanded ? 'var(--hover)' : 'transparent'), padX: hasRing && !chip.label ? '7px' : '9px', click: (event: MouseEvent<HTMLElement>) => props.onChip(chip.id, event) }
  })
  // W3：悬停不再出预览卡——管理动作只有「点胶囊 = 开清单」一个入口；＋ 菜单「截图」仍直入编辑器
  const capChips = props.caps?.chips ?? []
  const hasContent = props.canSend ?? Boolean(props.value.trim() || props.caps?.chips.length)
  const sendDisabled = !hasContent || Boolean(props.blocked || props.sending || props.sendUnavailableReason)
  const runningSend = Boolean(props.allowRunningSend && !sendDisabled)
  const selfDragRef = useRef(false)
  const resetLocalDrag = useCallback(() => {
    selfDragRef.current = false
    setLocalDrag(false)
    setLocalDragAnnotate(false)
  }, [])
  const resetAllDrag = useCallback(() => {
    resetLocalDrag()
    props.onExternalDragReset?.()
  }, [props.onExternalDragReset, resetLocalDrag])
  useGlobalDragReset(localDrag, resetLocalDrag)

  const dragActive = !props.blocked && Boolean(localDrag || props.externalDragActive)
  const dragDirect = !props.blocked && Boolean(localDrag)
  const dragAnnotate = dragActive && Boolean(localDrag ? localDragAnnotate : props.externalDragAnnotate)
  const acceptDrag = (event: DragEvent<HTMLElement>, allowUriList = true) => {
    if (selfDragRef.current || props.blocked || !hasComposerDropPayload(event.dataTransfer, { allowUriList })) return false
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    setLocalDrag(true)
    setLocalDragAnnotate(Boolean(event.shiftKey))
    return true
  }
  const handleDropPayload = (dataTransfer: DataTransfer | null | undefined, annotateImage: boolean): boolean => {
    if (!dataTransfer || props.blocked) return false
    if (props.onDropDataTransfer) return props.onDropDataTransfer(dataTransfer, { annotateImage })
    if (dataTransfer.files?.length) {
      props.onFiles({ files: dataTransfer.files, from: '拖入' })
      return true
    }
    return false
  }
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (props.onPaste) { props.onPaste(event); return }
    const html = event.clipboardData?.getData('text/html')
    if (html && props.onPasteClipboardBundle?.(html)) {
      event.preventDefault()
      return
    }
    const files = event.clipboardData.files
    if (files.length) { event.preventDefault(); props.onFiles({ files, from: '粘贴' }); return }
    const pastedText = event.clipboardData.getData('text')
    if (
      pastedText
      && props.onPasteLongText?.(pastedText, {
        start: event.currentTarget.selectionStart ?? event.currentTarget.value.length,
        end: event.currentTarget.selectionEnd ?? event.currentTarget.value.length,
      })
    ) {
      event.preventDefault()
      return
    }
    if (!big && props.onBig && pastedText.split('\n').length >= 8) {
      // paste precedes text insertion; wait for the new value before measuring for automatic collapse.
      autoExpansion.current = { pendingValue: event.currentTarget.value }
      props.onBig(true)
    }
  }
  const boxPaste = (event: ClipboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || props.blocked) return
    if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return
    const html = event.clipboardData?.getData('text/html')
    if (html && props.onPasteClipboardBundle?.(html)) {
      event.preventDefault()
      return
    }
    const files = event.clipboardData?.files
    if (files?.length) { event.preventDefault(); props.onFiles({ files, from: '粘贴' }) }
  }
  const drop = (event: DragEvent<HTMLTextAreaElement>) => {
    const wasSelfDrag = selfDragRef.current
    resetAllDrag()
    if (wasSelfDrag) return
    if (props.onDrop) { props.onDrop(event); return }
    if (handleDropPayload(event.dataTransfer, Boolean(event.shiftKey))) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  const boxDragStart = () => {
    selfDragRef.current = true
  }
  const boxDragEnd = () => {
    resetAllDrag()
  }
  const boxDragEnter = (event: DragEvent<HTMLElement>) => {
    if (selfDragRef.current) return
    acceptDrag(event, true)
  }
  const boxDragOver = (event: DragEvent<HTMLElement>) => {
    if (selfDragRef.current) {
      event.stopPropagation()
      return
    }
    // Let valid drags bubble to `.hbs-conversation-column` so the ambient column scrim stays active.
    acceptDrag(event, !(event.target instanceof HTMLTextAreaElement))
  }
  const boxDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
      setLocalDrag(false)
      setLocalDragAnnotate(false)
    }
  }
  const boxDrop = (event: DragEvent<HTMLElement>) => {
    const wasSelfDrag = selfDragRef.current
    resetAllDrag()
    if (wasSelfDrag) return
    if (handleDropPayload(event.dataTransfer, Boolean(event.shiftKey))) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  return {
    rootRef, menuRef, plusRef, chipRowRef, taRef,
    cornerOn: Boolean(props.onBig), bigOn: big, bigOff: !big, bigLabel: big ? uiText('收起输入器') : uiText('展开输入器'), onBigClick: () => { autoExpansion.current = null; props.onBig?.(!big) },
    prevOn: preview, prevOff: !preview, prevLabel: preview ? uiText('回到编辑') : uiText('预览'),
    onPrevClick: () => { props.onPreview?.(!preview); if (preview) requestAnimationFrame(() => { const textarea = taRef.current; textarea?.focus(); textarea?.setSelectionRange(textarea.value.length, textarea.value.length) }) },
    cornerOp: cornerShow ? 1 : 0, cornerPE: cornerShow ? 'auto' : 'none', taOn: !preview, previewOn: preview,
    taH: fixedBig ? `${bigHeight}px` : 'auto', taMinH: fixedBig ? `${bigHeight}px` : '46px', taMaxH: big ? `${bigHeight}px` : '180px', taPadR: '16px',
    previewBlocks: props.previewBlocks ?? [], prevEmpty: !props.previewBlocks?.length, prevHas: Boolean(props.previewBlocks?.length), onToastFn: props.onToast ?? noop,
    boxEnter: () => setHovered(true), boxLeave: () => setHovered(false),
    boxDragStart, boxDragEnd, boxDragEnter, boxDragOver, boxDragLeave, boxDrop, boxPaste,
    dragActive, dragDirect, dragAnnotate,
    dragTitle: dragAnnotate ? uiText('松开图片并进入标注编辑器') : uiText('松开添加到会话附件区'),
    dragHint: dragAnnotate ? uiText('释放后将自动打开图片标注') : uiText('支持文件、文件夹、图片与应用内引用 · 按住 Shift 拖入图片可直接标注'),
    boxBorder: dragDirect ? 'var(--accent)' : dragActive ? 'color-mix(in srgb, var(--accent) 72%, var(--border-strong))' : props.focused ? 'var(--border-strong)' : 'var(--border-subtle)',
    boxShadow: dragDirect ? '0 8px 26px color-mix(in srgb, var(--accent) 18%, transparent), 0 0 0 3px var(--accent-soft)' : dragActive ? '0 6px 20px color-mix(in srgb, var(--accent) 10%, transparent), 0 0 0 2px var(--accent-soft)' : props.focused ? '0 4px 18px rgba(33, 31, 28, 0.05), 0 0 0 3px color-mix(in srgb, var(--accent) 7%, transparent)' : 'none',
    leadingCommandPill: props.leadingCommandPill, value: props.value, placeholder: props.placeholder ?? '', blocked: Boolean(props.blocked),
    onInput: props.onInput, onKey: (event: KeyboardEvent<HTMLTextAreaElement>) => { if (props.plus?.open) { closePlus(); if (event.key === 'Escape') { event.preventDefault(); return } }; props.onKey?.(event) }, onFocus: props.onFocus ?? noop, onBlur: props.onBlur ?? noop,
    onPasteFn: paste, onDragOverFn: (event: DragEvent<HTMLTextAreaElement>) => { if (selfDragRef.current) { event.stopPropagation(); return } acceptDrag(event, false) }, onDropFn: drop,
    slashOn: Boolean(props.slash?.on), slashRows: props.slash?.rows ?? [], slashNoHit: Boolean(props.slash?.noHit), slashHasSkills: Boolean(props.slash?.hasSkills), slashSkills: props.slash?.skillRows ?? [],
    capsOn: Boolean(props.caps?.on), capChips, capAll: props.caps?.allChip, capsCollapsed: chipOver, capsSpread: !chipOver,
    capListOn: Boolean(props.caps?.listOn), capListTitle: props.caps?.listTitle ?? '', capListCopyLabel: props.caps?.listCopyLabel, capListCopyAll: props.caps?.listCopyAll, capListSecs: props.caps?.listSecs ?? [], capListMulti: Boolean(props.caps?.listMulti), capListClose: props.caps?.close ?? noop,
    leftChips: chips.filter((chip) => chip.side === 'left'), rightChips: chips.filter((chip) => chip.side === 'right'),
    plusOpen: Boolean(props.plus?.open), plusBg: props.plus?.open ? 'var(--selected)' : 'transparent', onPlus: props.onPlus,
    plRoot: props.plus?.root !== false && !props.plus?.drilled, plDrilled: Boolean(props.plus?.drilled), plTitle: props.plus?.title ?? '', plTag: props.plus?.tag ?? '', plBack: props.plus?.back ?? noop,
    plusAdds: props.plus?.adds ?? [], plusExts: props.plus?.exts ?? [], plusHasExts: Boolean(props.plus?.exts.length), plItems: props.plus?.items ?? [],
    showMic: props.showMic !== false, micState: props.micState ?? 'idle', micLevels: props.micLevels ?? [], onMic: props.onMic ?? noop, onMicCancel: props.onMicCancel ?? noop, onMicSend: props.onMicSend ?? noop, showLiveCall: Boolean(props.showLiveCall), onLiveCall: props.onLiveCall ?? noop, hasContent, iconMode: props.iconMode ?? '', generating: Boolean(props.generating && !runningSend), notGenerating: !props.generating || runningSend,
    sendLabel: props.sendLabel ?? uiText('发送'), sendDisabled, sendUnavailableReason: props.sendUnavailableReason,
    queueSend: Boolean(props.queueSend),
    onSend: props.onSend, onStop: props.onStop, sendBg: sendDisabled ? 'var(--disabled)' : 'var(--composer-send-bg, var(--accent))', sendHoverBg: sendDisabled ? 'var(--disabled)' : 'var(--composer-send-hover, var(--accent-hover))', sendShadow: sendDisabled ? 'none' : 'var(--composer-send-shadow, 0 3px 10px var(--composer-send-glow, var(--accent-glow)))',
  }
}

export type PrototypeComposerViewModel<PreviewBlock = Readonly<Record<string, unknown>>> = ReturnType<typeof usePrototypeComposerViewModel<PreviewBlock>>
