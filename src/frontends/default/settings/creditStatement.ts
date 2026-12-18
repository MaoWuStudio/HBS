// SPDX-License-Identifier: MPL-2.0
import type { PrototypeText } from '@/i18n/usePrototypeText'

export function downloadCreditFile(file: Blob, name: string) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(file)
  link.href = url
  link.download = name
  try { link.click() } finally { URL.revokeObjectURL(url) }
}

interface Statement {
  id: string
  name: string
  balance: string
  issued: string
  fields: readonly [string, string][]
  exportedAt: string
}

// Work entirely in a detached document. Account values, including IDs, are only ever text.
export function downloadStatement(statement: Statement, locale: string, text: PrototypeText) {
  const title = text('积分账单')
  const doc = document.implementation.createHTMLDocument(`HBS · ${title} · ${statement.name}`)
  doc.documentElement.lang = locale
  const charset = doc.createElement('meta')
  charset.setAttribute('charset', 'utf-8')
  doc.head.prepend(charset)
  const viewport = doc.createElement('meta')
  viewport.name = 'viewport'
  viewport.content = 'width=device-width, initial-scale=1'
  doc.head.append(viewport)
  const style = doc.createElement('style')
  style.textContent = `
    * { box-sizing: border-box }
    body { margin: 0; color: #27241f; background: #f6f4f0; font: 14px/1.55 system-ui, "Microsoft YaHei", sans-serif; font-variant-numeric: tabular-nums }
    main { max-width: 720px; margin: 5vh auto; background: white; padding: clamp(20px, 6vw, 50px); border-top: 4px solid #b0542f; overflow-wrap: anywhere }
    header, dl div { display: flex; justify-content: space-between; gap: 18px; align-items: baseline }
    header { color: #b0542f; font-size: 16px; font-weight: 650 }
    h1 { margin: 32px 0 16px; font-size: 23px; font-weight: 600 }
    section { padding: 16px 18px; background: #faf5f1; color: #934224; border-radius: 10px }
    strong { display: block; font-size: 28px; font-weight: 600 }
    small { color: #716b63; font-size: 14px; font-weight: 400 }
    dl { margin: 18px 0 28px }
    dl div { padding: 10px 0; border-bottom: 1px solid #ece8e1; break-inside: avoid }
    dt { flex: none; color: #716b63 }
    dd { margin: 0; text-align: end; unicode-bidi: isolate }
    footer { color: #716b63; font-size: 12px; line-height: 1.8; break-inside: avoid }
    @page { margin: 17mm; size: A4 }
    @media print { body { background: white; font-size: 11pt } main { margin: 0; padding: 8mm 0; max-width: none } section { print-color-adjust: exact } }
  `
  doc.head.append(style)
  const add = (parent: HTMLElement, tag: string, value?: string) => {
    const element = doc.createElement(tag)
    if (value !== undefined) element.textContent = value
    parent.append(element)
    return element
  }
  const main = add(doc.body, 'main')
  const header = add(main, 'header')
  add(header, 'span', 'HBS')
  add(header, 'span', title)
  add(main, 'h1', statement.name)
  const balance = add(main, 'section', text('剩余积分'))
  const amount = add(balance, 'strong', statement.balance)
  add(amount, 'small', ` / ${statement.issued}`)
  const details = add(main, 'dl')
  for (const [label, value] of statement.fields) {
    const pair = add(details, 'div')
    add(pair, 'dt', label)
    add(pair, 'dd', value)
  }
  const footer = add(main, 'footer')
  add(footer, 'div', `${text('导出时间')}  ${statement.exportedAt}`)
  add(footer, 'div', text('账单仅用于核对导出时的积分记录。'))
  const file = new Blob(['<!doctype html>\n', doc.documentElement.outerHTML], { type: 'text/html;charset=utf-8' })
  const safeId = statement.id.replace(/[^\p{L}\p{N}_.-]/gu, '_')
  downloadCreditFile(file, `hbs-statement-${safeId}.html`)
}
