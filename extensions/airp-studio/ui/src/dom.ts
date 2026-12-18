// SPDX-License-Identifier: MPL-2.0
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

const ICONS = {
  gamepad: [
    'M6 11h4',
    'M8 9v4',
    'M15 12h.01',
    'M18 10h.01',
    'M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5Z',
  ],
  store: ['M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z', 'M3 6h18', 'M16 10a4 4 0 0 1-8 0'],
  folder: ['M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z'],
  library: ['M4 4h7v7H4Z', 'M13 4h7v7h-7Z', 'M4 13h7v7H4Z', 'M13 13h7v7h-7Z'],
  home: ['M3 10.5 12 3l9 7.5', 'M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5'],
  layers: ['M12 3 3.5 7.5 12 12l8.5-4.5L12 3Z', 'M3.5 12 12 16.5l8.5-4.5', 'M3.5 16.5 12 21l8.5-4.5'],
  play: ['m6 3 14 9-14 9Z'],
  stop: ['M6 6h12v12H6Z'],
  menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
  back: ['m12 19-7-7 7-7', 'M19 12H5'],
  chevronLeft: ['m15 18-6-6 6-6'],
  chevronRight: ['m9 18 6-6-6-6'],
  chevronDown: ['m6 9 6 6 6-6'],
  plus: ['M5 12h14', 'M12 5v14'],
  close: ['M18 6 6 18', 'm6 6 12 12'],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z', 'm20 20-3.8-3.8'],
  sidebar: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z', 'M9 3v18'],
  sidebarRight: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z', 'M15 3v18'],
  split: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z', 'M12 3v18'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm17 8-5-5-5 5', 'M12 3v12'],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5', 'M12 15V3'],
  hardDrive: ['M22 12H2', 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z'],
  star: ['m12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5-5.8-3-5.8 3 1.1-6.5L2.6 9.8l6.5-.9Z'],
  arrowUp: ['M12 19V5', 'm5 12 7-7 7 7'],
  copy: ['M8 8h12v12H8Z', 'M4 16H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v1'],
  save: ['M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z', 'M17 21v-8H7v8', 'M7 3v5h8'],
  clock: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z', 'M12 6v6l4 2'],
  smartphone: ['M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z', 'M12 18h.01'],
  trash: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
  check: ['M20 6 9 17l-5-5'],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'],
  message: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z'],
  map: ['M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3Z', 'M9 3v15', 'M15 6v15'],
  compass: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z', 'm16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36 6.36-2.12Z'],
  sliders: ['M20 7h-9', 'M14 17H5', 'M17 14a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z', 'M7 4a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z'],
  settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z'],
  info: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z', 'M12 16v-4', 'M12 8h.01'],
  more: ['M12 12h.01', 'M19 12h.01', 'M5 12h.01'],
  shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z', 'm9 12 2 2 4-4'],
  rotateCcw: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'],
  send: ['m22 2-7 20-4-9-9-4Z', 'M22 2 11 13'],
  user: ['M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2', 'M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z'],
  users: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'],
  hash: ['M4 9h16', 'M4 15h16', 'M10 3 8 21', 'M16 3l-2 18'],
  heart: ['M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z'],
  bookmark: ['m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z'],
  bell: ['M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9', 'M13.73 21a2 2 0 0 1-3.46 0'],
  mapPin: ['M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z', 'M12 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z'],
  packageBox: ['M16.5 9.4 7.55 4.24', 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z', 'M3.29 7 12 12l8.71-5', 'M12 22V12'],
  eye: ['M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z'],
} as const

export type IconName = keyof typeof ICONS

export function svgIcon(name: IconName, size = 14, filled = false): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', filled ? 'currentColor' : 'none')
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

/**
 * Design Q3c binary dual-state toggle:
 * - Current active segment collapses to icon-only (28px wide, --selected background)
 * - Inactive opposite segment displays icon + text label (revealing the target mode)
 */
export function renderDualToggle<T extends string>(opts: {
  ariaLabel: string
  active: T
  first: { id: T; icon: IconName; label: string }
  second: { id: T; icon: IconName; label: string }
  onChange: (next: T) => void
  className?: string
}): HTMLElement {
  const group = el('div', {
    className: opts.className ? `dual-toggle ${opts.className}` : 'dual-toggle',
    role: 'group',
    'aria-label': opts.ariaLabel,
  })
  for (const seg of [opts.first, opts.second]) {
    const isCurrent = opts.active === seg.id
    const tip = isCurrent ? `当前：${seg.label}` : `切到${seg.label}`
    const btn = el(
      'button',
      {
        type: 'button',
        className: isCurrent ? 'dual-seg is-current' : 'dual-seg is-other',
        'aria-pressed': String(isCurrent),
        'aria-label': tip,
        title: tip,
        'data-dual-id': seg.id,
      },
      svgIcon(seg.icon, 15),
      el('span', { className: 'dual-seg-label' }, seg.label),
    )
    btn.onclick = () => {
      if (!isCurrent) opts.onChange(seg.id)
    }
    group.append(btn)
  }
  return group
}

export interface AnchoredMenuItem {
  label?: string
  icon?: IconName
  hint?: string
  danger?: boolean
  divider?: boolean
  onSelect?: () => void
}

let activeFloatingMenuCleanup: (() => void) | null = null

export function closeAnchoredMenu(): void {
  activeFloatingMenuCleanup?.()
  activeFloatingMenuCleanup = null
}

export function openAnchoredMenu(opts: {
  anchor?: HTMLElement | null
  x?: number
  y?: number
  ariaLabel: string
  items: AnchoredMenuItem[]
}): void {
  closeAnchoredMenu()
  const menu = el('div', { className: 'floating-menu', role: 'menu', 'aria-label': opts.ariaLabel })
  const buttons: HTMLButtonElement[] = []

  for (const item of opts.items) {
    if (item.divider) {
      menu.append(el('hr', { className: 'menu-sep' }))
      continue
    }
    const row = el(
      'button',
      {
        type: 'button',
        className: item.danger ? 'popover-item is-danger' : 'popover-item',
        role: 'menuitem',
      },
      el(
        'span',
        { className: 'menu-item-lead' },
        item.icon ? svgIcon(item.icon, 13) : null,
        el('span', null, item.label ?? ''),
      ),
      item.hint ? el('span', { className: 'muted', style: 'font-size:11px;' }, item.hint) : null,
    )
    row.onclick = e => {
      e.stopPropagation()
      closeAnchoredMenu()
      item.onSelect?.()
    }
    buttons.push(row)
    menu.append(row)
  }

  document.body.append(menu)

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768
  const rect = opts.anchor ? opts.anchor.getBoundingClientRect() : null
  const rawLeft = opts.x ?? (rect ? rect.left : 16)
  const rawTop = opts.y ?? (rect ? rect.bottom + 4 : 44)
  const mw = Math.max(196, menu.offsetWidth || 204)
  const mh = Math.max(120, menu.offsetHeight || buttons.length * 32 + 16)
  const left = Math.max(8, Math.min(rawLeft, vw - mw - 8))
  const top = rawTop + mh > vh - 8 && rect ? Math.max(8, rect.top - mh - 4) : Math.max(8, Math.min(rawTop, vh - mh - 8))
  menu.style.left = `${Math.round(left)}px`
  menu.style.top = `${Math.round(top)}px`

  const onPointerDown = (e: Event) => {
    if (e.target instanceof Node && !menu.contains(e.target) && !(opts.anchor && opts.anchor.contains(e.target))) {
      closeAnchoredMenu()
    }
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      closeAnchoredMenu()
      opts.anchor?.focus()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!buttons.length) return
      e.preventDefault()
      const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next = e.key === 'ArrowDown' ? (idx + 1) % buttons.length : (idx <= 0 ? buttons.length - 1 : idx - 1)
      buttons[next]?.focus()
    }
  }

  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('keydown', onKeyDown, true)
  activeFloatingMenuCleanup = () => {
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('keydown', onKeyDown, true)
    menu.remove()
  }
}

export function openModalDialog(opts: {
  title: string
  subtitle?: string
  body: Node | Node[]
  actions?: Node[]
  wide?: boolean
  onClose?: () => void
}): HTMLDialogElement {
  closeAnchoredMenu()
  const titleId = 'dlg-' + Math.random().toString(36).slice(2, 9)
  const dialog = document.createElement('dialog')
  dialog.className = opts.wide ? 'hbs-dialog is-wide' : 'hbs-dialog'
  dialog.setAttribute('closedby', 'any')
  dialog.setAttribute('aria-labelledby', titleId)

  const closeBtn = el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': '关闭' }, svgIcon('close', 14))
  closeBtn.onclick = () => dialog.close('cancel')

  const head = el(
    'div',
    { className: 'dialog-head' },
    el(
      'div',
      { style: 'min-width:0;' },
      el('h1', { id: titleId }, opts.title),
      opts.subtitle ? el('div', { className: 'muted', style: 'font-size:11.5px;margin-top:2px;' }, opts.subtitle) : null,
    ),
    closeBtn,
  )
  const body = el('div', { className: 'dialog-body' }, ...(Array.isArray(opts.body) ? opts.body : [opts.body]))
  const foot = opts.actions?.length ? el('div', { className: 'dialog-foot' }, ...opts.actions) : null

  dialog.append(head, body)
  if (foot) dialog.append(foot)

  if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
    let downOutside = false
    const isOutside = (e: MouseEvent) => {
      const r = dialog.getBoundingClientRect()
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
    }
    dialog.addEventListener('pointerdown', e => { downOutside = isOutside(e) })
    dialog.addEventListener('pointerup', e => { if (downOutside && isOutside(e)) dialog.close('backdrop') })
  }

  dialog.addEventListener('close', () => {
    dialog.returnValue = ''
    dialog.remove()
    opts.onClose?.()
  })

  if (typeof dialog.close !== 'function') {
    dialog.close = () => {
      dialog.removeAttribute('open')
      dialog.remove()
      opts.onClose?.()
    }
  }

  document.body.append(dialog)
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
  return dialog
}

export function formatTime(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  try {
    return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(ms)
  } catch {
    return new Date(ms).toISOString().slice(0, 16)
  }
}

export function formatWorldClock(clock?: { at?: number; formatted?: string; light?: string; text?: string } | null): string {
  if (!clock) return '运行中'
  if (clock.formatted) return clock.light ? `${clock.formatted} · ${clock.light}` : clock.formatted
  if (clock.text) return clock.light ? `${clock.text} · ${clock.light}` : clock.text
  if (typeof clock.at === 'number' && Number.isFinite(clock.at)) {
    const d = new Date(clock.at)
    const hh = String(d.getUTCHours()).padStart(2, '0')
    const mm = String(d.getUTCMinutes()).padStart(2, '0')
    return clock.light ? `${hh}:${mm} · ${clock.light}` : `${hh}:${mm}`
  }
  return clock.light ?? '运行中'
}
