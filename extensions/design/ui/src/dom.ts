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

const ICONS: Record<string, string[]> = {
  pen: ['m12 19 7-7 3 3-7 7-3-3Z', 'm18 13-1.5-7.5L2 2l3.5 14.5L13 18l5-5Z', 'm2 2 7.586 7.586'],
  back: ['m12 19-7-7 7-7', 'M19 12H5'],
  plus: ['M5 12h14', 'M12 5v14'],
  close: ['M18 6 6 18', 'm6 6 12 12'],
  chevronDown: ['m6 9 6 6 6-6'],
  chevronRight: ['m9 18 6-6-6-6'],
  arrowUp: ['M12 19V5', 'm5 12 7-7 7 7'],
  star: ['m12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5-5.8-3-5.8 3 1.1-6.5L2.6 9.8l6.5-.9Z'],
  sidebar: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z', 'M9 3v18'],
  sidebarRight: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z', 'M15 3v18'],
  grid: ['M3 3h7v7H3Z', 'M14 3h7v7h-7Z', 'M14 14h7v7h-7Z', 'M3 14h7v7H3Z'],
  frame: ['M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5Z', 'M4 9h16'],
  trash: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
  check: ['M20 6 9 17l-5-5'],
  pin: ['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1V4H8v2h1v4.76Z'],
  camera: ['M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z', 'M12 10a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z'],
  folder: ['M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z'],
  sliders: ['M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3', 'M1 14h6', 'M9 8h6', 'M17 16h6'],
}

export function svgIcon(name: keyof typeof ICONS, size = 14): SVGSVGElement {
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
    const p = document.createElementNS(ns, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

export function openModalDialog(opts: {
  title: string
  body: Node | Node[]
  actions?: Node[]
  onClose?: () => void
}): HTMLDialogElement {
  const titleId = 'dg-dlg-' + Math.random().toString(36).slice(2, 9)
  const dialog = document.createElement('dialog')
  dialog.className = 'hbs-dialog'
  dialog.setAttribute('closedby', 'any')
  dialog.setAttribute('aria-labelledby', titleId)

  const closeBtn = el('button', { type: 'button', className: 'btn btn-icon', 'aria-label': '关闭' }, svgIcon('close', 14))
  closeBtn.onclick = () => dialog.close('cancel')

  dialog.append(
    el('div', { className: 'dialog-head' }, el('h1', { id: titleId }, opts.title), closeBtn),
    el('div', { className: 'dialog-body' }, ...(Array.isArray(opts.body) ? opts.body : [opts.body])),
    ...(opts.actions?.length ? [el('div', { className: 'dialog-foot' }, ...opts.actions)] : []),
  )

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

  document.body.append(dialog)
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
  return dialog
}
