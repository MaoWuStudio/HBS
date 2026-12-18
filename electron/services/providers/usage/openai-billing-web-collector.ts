// SPDX-License-Identifier: MPL-2.0
/** Runs without Host privileges. Read only visible billing/general DOM, never cookies,
 * localStorage, application stores or private API responses. Structure checked against
 * the OpenAI Platform billing overview and organization settings on 2026-11-09.
 */
export function collectOpenAIBillingPage() {
  const waiting = (reason: string) => ({ kind: 'waiting' as const, reason })
  if (location.origin !== 'https://platform.openai.com') return waiting('unrelated_origin')
  const visible = (element: Element) => Boolean(element.getClientRects().length) && !element.closest('[hidden], [aria-hidden="true"]') && getComputedStyle(element).visibility !== 'hidden'
  const text = (element: Element) => (element as HTMLElement).innerText?.trim() ?? ''
  const projects = new Set(Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]')).filter(visible).flatMap(link => {
    try { const url = new URL(link.href); const id = url.pathname.match(/^\/settings\/(proj_[\w-]+)(?:\/|$)/u)?.[1]; return url.origin === location.origin && id ? [id] : [] } catch { return [] }
  }))
  if (projects.size !== 1) return waiting(`project_count=${projects.size}`)
  const projectId = [...projects][0]
  if (location.pathname === '/settings/organization/general') {
    const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input')).filter(visible)
    const ids = inputs.filter(input => input.readOnly && /^org-[\w-]+$/u.test(input.value))
    if (ids.length !== 1) return waiting(`organization_count=${ids.length}`)
    const name = inputs.find(input => !input.readOnly && input.type === 'text')?.value.trim()
    return { kind: 'organization' as const, projectId, organizationId: ids[0].value, ...(name ? { organizationName: name } : {}) }
  }
  if (!/^\/settings\/organization\/billing(?:\/overview)?\/?$/u.test(location.pathname)) return waiting('not_billing_overview')
  const labels = Array.from(document.querySelectorAll('span, div, p')).filter(element => visible(element) && /^(?:API\s*)?(?:credit balance|信用余额|信用餘額|余额|餘額)$/iu.test(text(element)) && !Array.from(element.children).some(child => /credit balance|信用|余额|餘額/iu.test(text(child))))
  if (labels.length !== 1) return waiting(`balance_label_count=${labels.length}`)
  const usd = (raw: string) => {
    const match = raw.trim().match(/^(?:(?:US\$|\$|USD)\s*)?(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?:\s*(?:USD|美元|美金))?$/iu)
    return match && /\$|USD|美元|美金/iu.test(raw) ? match[1].replaceAll(',', '') : undefined
  }
  let container = labels[0].parentElement
  while (container && container !== document.body) {
    const amounts = Array.from(container.children).filter(element => visible(element) && !element.contains(labels[0])).map(element => usd(text(element))).filter((amount): amount is string => amount !== undefined)
    if (amounts.length > 1) return waiting(`balance_amount_count=${amounts.length}`)
    if (amounts.length === 1) {
      const expiry = Array.from(container.querySelectorAll('p')).filter(visible).map(text).find(value => /expir|到期/iu.test(value))
      const expiryAmount = expiry?.match(/(?:US\$|\$|USD\s*)(\d+(?:,\d{3})*(?:\.\d+)?)/iu)?.[1]?.replaceAll(',', '')
      let expiresOn: string | undefined
      const numeric = expiry?.match(/(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})/u)
      const english = expiry?.match(/(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(\d{4})/iu)
      if (numeric) expiresOn = `${numeric[1]}-${numeric[2].padStart(2, '0')}-${numeric[3].padStart(2, '0')}`
      else if (english) {
        const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(english[1].slice(0, 3).toLowerCase()) + 1
        expiresOn = `${english[3]}-${String(month).padStart(2, '0')}-${english[2].padStart(2, '0')}`
      }
      return { kind: 'balance' as const, projectId, currency: 'USD' as const, amount: amounts[0], ...(expiresOn ? { expiresOn } : {}), ...(expiryAmount ? { expiringAmount: expiryAmount } : {}) }
    }
    container = container.parentElement
  }
  return waiting('balance_amount_missing')
}
