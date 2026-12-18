// SPDX-License-Identifier: MPL-2.0
export const GOOGLE_BILLING_CHANNEL = 'provider:google-billing' as const
export type GoogleBillingTransport = 'embedded' | 'extension'
export interface GoogleBillingCapture { accountId: string; projectId?: string; balanceText: string; locale: string }
export interface GoogleBillingObservation { accountId: string; projectId?: string; currency: string; amount: string; observedAt: number; connectionId: string }
/** Extension records are retained only for recovery through the built-in browser. */
export interface GoogleBillingConnection { id: string; kind: GoogleBillingTransport; name: string; connected: boolean; paused?: boolean; reconnectRequired?: boolean; error?: string; diagnostic?: string }
export interface GoogleBillingState {
  connections: GoogleBillingConnection[]
  accounts: Array<{ id: string; observations: GoogleBillingObservation[] }>
  keys: Array<{ id: string; name: string; accountId?: string; preferredConnectionId?: string; projectId?: string }>
  error?: string
}
export type GoogleBillingRequest = { action: 'read' } | { action: 'create_embedded' }
  | { action: 'capture' | 'open_embedded' | 'reconnect'; connectionId: string; accountId?: string }
  | { action: 'disconnect' | 'sign_out'; connectionId: string }
  | { action: 'bind'; keyIds: string[]; accountId: string; connectionId: string; projectId?: string }
  | { action: 'unbind'; keyId: string }

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('google_billing_input_invalid')
  return value as Record<string, unknown>
}
const string = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim()) throw new Error('google_billing_input_invalid')
  return value
}
export const GOOGLE_BILLING_PROJECT_ID_PATTERN = /^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]*$/u

export function isValidGoogleBillingProjectId(value: string): boolean {
  return GOOGLE_BILLING_PROJECT_ID_PATTERN.test(value)
}

export function googleBillingAccountId(value: unknown): string {
  const id = string(value)
  if (!/^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$/u.test(id)) throw new Error('google_billing_account_invalid')
  return id
}
export function googleBillingUrl(accountId?: string, projectId?: string): string {
  return 'https://aistudio.google.com/billing' + (accountId ? `?billing=${encodeURIComponent(googleBillingAccountId(accountId))}${projectId ? `&project=${encodeURIComponent(projectId)}` : ''}` : '')
}
export function parseGoogleBillingRequest(value: unknown): GoogleBillingRequest {
  const input = record(value), action = input.action
  let result: GoogleBillingRequest
  if (action === 'read' || action === 'create_embedded') result = { action }
  else if (action === 'capture' || action === 'open_embedded' || action === 'reconnect') result = { action, connectionId: string(input.connectionId), ...(input.accountId === undefined ? {} : { accountId: googleBillingAccountId(input.accountId) }) }
  else if (action === 'disconnect' || action === 'sign_out') result = { action, connectionId: string(input.connectionId) }
  else if (action === 'unbind') result = { action, keyId: string(input.keyId) }
  else if (action === 'bind') {
    if (!Array.isArray(input.keyIds) || !input.keyIds.length) throw new Error('google_billing_input_invalid')
    result = { action, keyIds: input.keyIds.map(string), accountId: googleBillingAccountId(input.accountId), connectionId: string(input.connectionId),
      ...(input.projectId !== undefined ? { projectId: string(input.projectId) } : {}) }
  } else throw new Error('google_billing_input_invalid')
  if (Object.keys(input).some(key => !Object.prototype.hasOwnProperty.call(result, key))) throw new Error('google_billing_input_invalid')
  return result
}

/** Currency must be explicit. A bare "$" or "¥" is ambiguous and is never guessed. */
export function parseGoogleBillingCapture(value: unknown): Omit<GoogleBillingObservation, 'connectionId' | 'observedAt'> {
  const input = record(value), accountId = googleBillingAccountId(input.accountId), raw = string(input.balanceText).trim()
  const locale = string(input.locale), projectId = input.projectId === undefined ? undefined : string(input.projectId)
  if (projectId && !isValidGoogleBillingProjectId(projectId)) throw new Error('google_billing_input_invalid')
  const prefixes: Record<string, string> = { 'US$': 'USD', 'CA$': 'CAD', 'AU$': 'AUD', 'A$': 'AUD', 'NZ$': 'NZD', 'HK$': 'HKD', 'SG$': 'SGD', 'CN¥': 'CNY', 'JP¥': 'JPY', '€': 'EUR', '£': 'GBP', '₹': 'INR', '₩': 'KRW' }
  const symbol = Object.keys(prefixes).find(prefix => raw.includes(prefix))
  const code = raw.match(/(?:^|\s)([A-Z]{3})(?=\s|[-−\d]|$)/u)?.[1]
  const currency = symbol ? prefixes[symbol] : code
  if (!currency) throw new Error('google_billing_currency_unknown')
  let numeric = raw.replace(symbol ?? code!, '').trim().replace(/−/gu, '-')
  let parts: Intl.NumberFormatPart[]
  try { parts = new Intl.NumberFormat(locale).formatToParts(12345.6) } catch { throw new Error('google_billing_input_invalid') }
  const group = parts.find(part => part.type === 'group')?.value, decimal = parts.find(part => part.type === 'decimal')?.value
  if (group && numeric.includes(group)) {
    const [integer, fraction] = decimal ? numeric.split(decimal) : [numeric]
    if (fraction?.includes(group)) throw new Error('google_billing_amount_invalid')
    const groups = integer.replace(/^-/, '').split(group)
    const sample = new Intl.NumberFormat(locale).formatToParts(123456789).filter(part => part.type === 'integer').map(part => part.value.length)
    const secondary = sample.at(-2) ?? 3
    if (groups.at(-1)?.length !== 3 || groups.slice(1, -1).some(value => value.length !== secondary) || !groups[0].length || groups[0].length > secondary) throw new Error('google_billing_amount_invalid')
    numeric = numeric.split(group).join('')
  }
  numeric = numeric.replace(/[\s\u00a0\u202f]/gu, '')
  if (decimal && decimal !== '.') numeric = numeric.replace(decimal, '.')
  if (!/^-?\d+(?:\.\d+)?$/u.test(numeric)) throw new Error('google_billing_amount_invalid')
  return { accountId, ...(projectId ? { projectId } : {}), currency, amount: numeric }
}

/** The top page and payment frame must identify the same account, including during navigation. */
export function mergeGoogleBillingFrames(values: unknown): GoogleBillingCapture {
  if (!Array.isArray(values)) throw new Error('google_billing_page_changed')
  const frames = values.filter(value => value && typeof value === 'object') as Record<string, unknown>[]
  const pages = frames.filter(frame => frame.kind === 'billing' && frame.accountId)
  const balances = frames.filter(frame => frame.kind === 'balance')
  if (pages.length !== 1 || balances.length !== 1) throw new Error('google_billing_page_not_ready')
  const page = pages[0], balance = balances[0]
  if (googleBillingAccountId(page.accountId) !== googleBillingAccountId(balance.accountId)) throw new Error('google_billing_account_mismatch')
  const capture = { accountId: googleBillingAccountId(page.accountId), ...(page.projectId ? { projectId: string(page.projectId) } : {}), balanceText: string(balance.balanceText), locale: string(balance.locale) }
  parseGoogleBillingCapture(capture)
  return capture
}
