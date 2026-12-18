// SPDX-License-Identifier: MPL-2.0
import { t } from './i18n.ts'

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | boolean | number | null | undefined> | null,
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue
      if (key === 'className') node.className = String(value)
      else if (value === true) node.setAttribute(key, '')
      else node.setAttribute(key, String(value))
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    node.append(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

const ICONS: Record<string, string[]> = {
  clapperboard: [
    'M20.2 6 3 11l-.9-2.4c-.3-1.1.3-2.2 1.3-2.5l13.5-4c1.1-.3 2.2.3 2.5 1.3Z',
    'm6.2 5.3 3.1 3.9',
    'm12.4 3.4 3.1 4',
    'M3 11h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  ],
  back: ['m12 19-7-7 7-7', 'M19 12H5'],
  plus: ['M5 12h14', 'M12 5v14'],
  minus: ['M5 12h14'],
  close: ['M18 6 6 18', 'm6 6 12 12'],
  refresh: ['M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16', 'M8 16H3v5'],
  folder: ['M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm17 8-5-5-5 5', 'M12 3v12'],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5', 'M12 15V3'],
  play: ['M6 4l15 8-15 8V4Z'],
  pause: ['M6 4h4v16H6z', 'M14 4h4v16h-4z'],
  stepBack: ['M19 20 9 12l10-8v16Z', 'M5 19V5'],
  stepFwd: ['m5 4 10 8-10 8V4Z', 'M19 5v14'],
  sidebar: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z', 'M9 3v18'],
  sidebarRight: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z', 'M15 3v18'],
  sliders: ['M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3', 'M1 14h6', 'M9 8h6', 'M17 16h6'],
  check: ['M20 6 9 17l-5-5'],
  trash: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
  send: ['M12 19V5', 'm5 12 7-7 7 7'],
  cursor: ['M4 4l7.2 16.5 2.5-6.2 6.2-2.5L4 4Z'],
  cpu: ['M5 5h14v14H5z M9 9h6v6H9z', 'M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3'],
  highlighter: ['m9 11-6 6v3h9l3-3', 'm22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4'],
  audioLines: ['M2 10v3M6 6v11M10 3v18M14 8v7M18 5v13M22 10v3'],
  dualScreen: ['M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z', 'M6 12h12'],
  music: ['M9 18V5l12-2v13', 'M3 18a3 3 0 1 0 6 0a3 3 0 1 0-6 0M15 16a3 3 0 1 0 6 0a3 3 0 1 0-6 0'],
  wand: ['m3 18 15-15 3 3L6 21z M14 7l3 3', 'M5 4v5M3 6h5m11 8v5m-2-3h5'],
  scissors: ['M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M20 4 8.12 15.88', 'M14.47 14.48 20 20', 'M8.12 8.12 12 12'],
  pin: ['M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10Z', 'M12 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z'],
  sparkles: ['M12 3l1.7 4.3L18 9l-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7L12 3Z', 'M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z'],
  headphones: ['M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3'],
  volume: ['M11 5 6 9H2v6h4l5 4V5Z', 'M15.5 8.5a5 5 0 0 1 0 7', 'M19 5a10 10 0 0 1 0 14'],
  mute: ['M11 5 6 9H2v6h4l5 4V5Z', 'm22 9-6 6', 'm16 9 6 6'],
  globe: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z'],
  expand: ['M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7'],
  collapse: ['M4 14h6v6', 'M20 10h-6V4', 'M14 10l7-7', 'M3 21l7-7'],
  search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z', 'm21 21-4.3-4.3'],
  star: ['m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2Z'],
  undo: ['M3 7v6h6', 'M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13'],
  chevronDown: ['m6 9 6 6 6-6'],
  chevronRight: ['m9 18 6-6-6-6'],
  layers: ['m12 2 9 4.5-9 4.5-9-4.5L12 2Z', 'm3 12 9 4.5 9-4.5', 'm3 17.5 9 4.5 9-4.5'],
  chart: ['M3 3v18h18', 'm19 9-5 5-4-4-3 3'],
  quote: ['M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1Z', 'M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1Z'],
  film: ['M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z', 'M7 4v16', 'M17 4v16', 'M2 8h5', 'M2 12h20', 'M2 16h5', 'M17 8h5', 'M17 16h5'],
  mic: ['M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z', 'M19 10v2a7 7 0 0 1-14 0v-2', 'M12 19v3'],
  crop: ['M6 2v14a2 2 0 0 0 2 2h14', 'M18 22V8a2 2 0 0 0-2-2H2'],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  copy: ['M9 9h11v11H9z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'],
  camera: ['M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z', 'M12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'],
  chevronLeft: ['m15 18-6-6 6-6'],
  forward: ['m12 5 7 7-7 7', 'M5 12h14'],
  warning: ['m10.29 3.86-8.4 14.5A2 2 0 0 0 3.6 21h16.8a2 2 0 0 0 1.71-2.64l-8.4-14.5a2 2 0 0 0-3.42 0Z', 'M12 9v4', 'M12 17h.01'],
  subtitles: ['M3 5h18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z', 'M7 13h4', 'M13 13h4', 'M7 16h10'],
  board: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
  text: ['M4 6h16', 'M4 12h12', 'M4 18h14'],
}

export type IconName = keyof typeof ICONS

export function svgIcon(name: IconName, size = 14): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.6')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of ICONS[name] ?? []) {
    const path = document.createElementNS(ns, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

let sharedTipEl: HTMLDivElement | null = null
let sharedTipTimer: ReturnType<typeof setTimeout> | undefined
let sharedTipHideTimer: ReturnType<typeof setTimeout> | undefined
let sharedTipActiveTarget: HTMLElement | null = null
let tipHostInitialized = false

function ensureTooltipHost(): HTMLDivElement {
  if (!sharedTipEl) {
    const tip = document.createElement('div')
    tip.id = 'vs-hint-tooltip'
    tip.className = 'vs-tooltip'
    tip.setAttribute('popover', 'hint')
    tip.setAttribute('role', 'tooltip')
    // Detect browsers that downgrade popover="hint" to manual and handle dismissal safely.
    const hintSupported = 'popover' in tip && tip.popover === 'hint'
    if (!hintSupported && 'popover' in tip) {
      tip.setAttribute('popover', 'manual')
    }
    tip.addEventListener('pointerenter', () => {
      clearTimeout(sharedTipHideTimer)
    })
    tip.addEventListener('pointerleave', () => {
      scheduleHideTooltip(120)
    })
    document.body.append(tip)
    sharedTipEl = tip
  }
  if (!tipHostInitialized) {
    tipHostInitialized = true
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') hideTooltipNow()
    })
    document.addEventListener('scroll', () => hideTooltipNow(), true)
  }
  return sharedTipEl
}

function positionTooltipForTarget(tip: HTMLDivElement, target: HTMLElement): void {
  const rect = target.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  tip.style.left = '0px'
  tip.style.top = '0px'
  const tipRect = tip.getBoundingClientRect()
  const tipW = tipRect.width || 120
  const tipH = tipRect.height || 26
  let left = rect.left + rect.width / 2 - tipW / 2
  left = Math.max(8, Math.min(vw - tipW - 8, left))
  let top = rect.top - tipH - 6
  if (top < 8) top = Math.min(vh - tipH - 8, rect.bottom + 6)
  tip.style.left = `${Math.round(left)}px`
  tip.style.top = `${Math.round(top)}px`
}

export function hideTooltipNow(): void {
  clearTimeout(sharedTipTimer)
  clearTimeout(sharedTipHideTimer)
  sharedTipActiveTarget = null
  if (!sharedTipEl) return
  if (typeof sharedTipEl.hidePopover === 'function') {
    try {
      if (sharedTipEl.matches(':popover-open')) sharedTipEl.hidePopover()
    } catch {
      sharedTipEl.hidden = true
    }
  } else {
    sharedTipEl.hidden = true
  }
}

function scheduleHideTooltip(delayMs = 100): void {
  clearTimeout(sharedTipTimer)
  clearTimeout(sharedTipHideTimer)
  sharedTipHideTimer = setTimeout(() => hideTooltipNow(), delayMs)
}

function showTooltipFor(target: HTMLElement, text: string): void {
  if (!text.trim()) return
  const tip = ensureTooltipHost()
  sharedTipActiveTarget = target
  tip.textContent = text
  tip.hidden = false
  if (typeof tip.showPopover === 'function') {
    try {
      if (!tip.matches(':popover-open')) tip.showPopover()
    } catch {
      tip.hidden = false
    }
  }
  positionTooltipForTarget(tip, target)
}

/**
 * Attaches an accessible, WCAG 1.4.13 compliant hover/focus tooltip without
 * ever using the native HTML title attribute.
 */
export function bindTooltip<T extends HTMLElement>(target: T, text: string): T {
  const normalized = text.trim()
  if (!normalized) return target
  target.dataset.vsTip = normalized
  const accessibleName = (target.getAttribute('aria-label') || target.textContent || '').trim()
  if (!accessibleName) {
    target.setAttribute('aria-label', normalized)
  }
  const open = (delayMs: number) => {
    clearTimeout(sharedTipHideTimer)
    clearTimeout(sharedTipTimer)
    const tipText = target.dataset.vsTip ?? normalized
    const alreadyOpen = Boolean(sharedTipEl && typeof sharedTipEl.matches === 'function' && sharedTipEl.matches(':popover-open'))
    if (alreadyOpen || delayMs <= 0) {
      showTooltipFor(target, tipText)
      return
    }
    sharedTipTimer = setTimeout(() => {
      if (document.contains(target)) showTooltipFor(target, tipText)
    }, delayMs)
  }
  target.addEventListener('pointerenter', () => open(220))
  target.addEventListener('pointerleave', () => {
    if (sharedTipActiveTarget === target) scheduleHideTooltip(110)
    else clearTimeout(sharedTipTimer)
  })
  target.addEventListener('focus', () => open(120))
  target.addEventListener('blur', () => {
    if (sharedTipActiveTarget === target) hideTooltipNow()
  })
  target.addEventListener('pointerdown', () => hideTooltipNow())
  return target
}

export function openModalDialog(opts: {
  title: string
  body: Node | Node[]
  actions?: Node[]
  widthPx?: number
  onClose?: () => void
}): HTMLDialogElement {
  hideTooltipNow()
  const titleId = 'vs-dlg-' + Math.random().toString(36).slice(2, 9)
  const dialog = document.createElement('dialog')
  dialog.className = 'hbs-dialog'
  if (opts.widthPx) dialog.style.width = `min(${opts.widthPx}px, calc(100vw - 32px))`
  dialog.setAttribute('closedby', 'any')
  dialog.setAttribute('aria-labelledby', titleId)

  const closeBtn = bindTooltip(
    el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': t('关闭') }, svgIcon('close', 14)),
    t('关闭 (Esc)'),
  )
  closeBtn.onclick = () => dialog.close('cancel')

  dialog.append(
    el('div', { className: 'dialog-head' }, el('h1', { id: titleId }, opts.title), closeBtn),
    el('div', { className: 'dialog-body' }, ...(Array.isArray(opts.body) ? opts.body : [opts.body])),
    ...(opts.actions?.length ? [el('div', { className: 'dialog-foot' }, ...opts.actions)] : []),
  )

  if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
    let downOutside = false
    const isOutside = (e: MouseEvent) => {
      const rect = dialog.getBoundingClientRect()
      return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom
    }
    dialog.addEventListener('pointerdown', e => {
      downOutside = e.target === dialog && isOutside(e)
    })
    dialog.addEventListener('pointerup', e => {
      if (downOutside && e.target === dialog && isOutside(e)) dialog.close('backdrop')
    })
  }

  dialog.addEventListener('close', () => {
    dialog.returnValue = ''
    dialog.remove()
    opts.onClose?.()
  })

  document.body.append(dialog)
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
  return dialog
}

const CIRCLED_DIGITS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '⑪', '⑫', '⑬', '⑭', '⑮', '⑯', '⑰', '⑱', '⑲', '⑳']

export function circledNumber(n: number): string {
  return CIRCLED_DIGITS[n - 1] ?? `(${n})`
}

export function formatTimecodeUs(us: number, includeTenths = true): string {
  const sec = Math.max(0, us) / 1_000_000
  const mins = Math.floor(sec / 60)
  const rem = sec - mins * 60
  const mm = String(mins).padStart(2, '0')
  if (!includeTenths) {
    return `${mm}:${String(Math.floor(rem)).padStart(2, '0')}`
  }
  const whole = Math.floor(rem)
  const tenths = Math.floor((rem - whole) * 10)
  return `${mm}:${String(whole).padStart(2, '0')}.${tenths}`
}

export function formatDurationShortUs(us: number): string {
  const sec = Math.max(0, us) / 1_000_000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const mins = Math.floor(sec / 60)
  const rem = Math.round(sec - mins * 60)
  return t('{{mins}}分{{secs}}秒', { mins, secs: String(rem).padStart(2, '0') })
}

export function gridName(normX: number, normY: number): string {
  const col = normX < 0.34 ? 'left' : normX > 0.66 ? 'right' : 'center'
  const row = normY < 0.34 ? 'top' : normY > 0.66 ? 'bottom' : 'middle'
  if (col === 'center' && row === 'middle') return t('中央')
  if (col === 'center') return row === 'top' ? t('上中') : t('下中')
  if (row === 'middle') return col === 'left' ? t('左中') : t('右中')
  if (col === 'left' && row === 'top') return t('左上')
  if (col === 'left' && row === 'bottom') return t('左下')
  if (col === 'right' && row === 'top') return t('右上')
  return t('右下')
}
