// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { HbsBrowserPageTarget, HbsWebsiteLoginPolicy } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserAccountWorkflowResponse, BrowserAccountWorkflowState, BrowserLoginCaller, BrowserLoginPrompt, BrowserPrivateFormCapture, BrowserSaveOffer } from '@shared/browser/browserAccountWorkflow'
import type { BrowserAccountInput, BrowserAddressInput, BrowserCardInput } from '@shared/browser/browserUserData'
import { browserAccountOrigin } from './browser-user-data-store'
import type { BrowserUserServices } from './browser-user-services'

interface Page { url: string; documentRevision: number; title?: string; sessionId?: string | null }
export interface BrowserAccountWorkflowPages {
  page(target: HbsBrowserPageTarget): Page
  createPrivate(target: HbsBrowserPageTarget): Promise<HbsBrowserPageTarget>
  handback(target: HbsBrowserPageTarget, caller: BrowserLoginCaller): Promise<void>
  hasPage(target: HbsBrowserPageTarget): boolean
}
interface Login {
  prompt: BrowserLoginPrompt; source: HbsBrowserPageTarget; sourceRevision: number
  assertCurrent: () => void; signal?: AbortSignal; cancel: () => void; submit: boolean
  policy?: string; accountVersion?: string; inherited?: boolean; resolve: (result: unknown) => void
}
type OfferEntry =
  | { kind: 'account'; summary: BrowserSaveOffer; input: BrowserAccountInput; ready: boolean }
  | { kind: 'card'; summary: BrowserSaveOffer; input: BrowserCardInput; ready: boolean }
  | { kind: 'address'; summary: BrowserSaveOffer; input: BrowserAddressInput; ready: boolean }

let installed: (() => BrowserAccountWorkflow) | undefined
export function installBrowserAccountWorkflow(resolve: () => BrowserAccountWorkflow) { installed = resolve }
export function getBrowserAccountWorkflow() { if (!installed) throw new Error('browser_account_service_unavailable'); return installed() }
const failure = (error: unknown) => error instanceof Error && /^browser_[a-z_]+$/u.test(error.message) ? error.message : 'browser_private_login_failed'
const ADDRESS_KEYS = ['alias', 'name', 'company', 'email', 'phone', 'country', 'region', 'city', 'district', 'line1', 'line2', 'postal'] as const

function looksLikePhone(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || /@/u.test(trimmed) || /[a-z]/iu.test(trimmed)) return false
  const digits = trimmed.replace(/\D/g, '')
  return digits.length >= 7 && digits.length <= 20 && /^[\d\s+\-().]+$/u.test(trimmed)
}

function hasValidAddressPayload(values: Record<string, string | undefined>): boolean {
  const line1 = (values.line1 ?? '').trim()
  const rawPhone = (values.phone ?? '').trim()
  const phone = looksLikePhone(rawPhone) ? rawPhone : ''
  const name = (values.name ?? '').trim()
  const email = (values.email ?? '').trim()
  const geoCount = (['region', 'city', 'district', 'postal'] as const).filter(key => Boolean((values[key] ?? '').trim())).length
  return Boolean(line1) || geoCount >= 2 || (Boolean(name) && Boolean(phone || email))
}

function permits(policy: HbsWebsiteLoginPolicy, origin: string, accountOrigin: string, caller: BrowserLoginCaller, accountRule = false) {
  return (origin === accountOrigin || accountRule && policy.origins.includes(origin))
    && (!policy.origins.length || policy.origins.includes(origin))
    && (!policy.expiresAt || Date.parse(policy.expiresAt) > Date.now())
    && (!policy.actors?.length || policy.actors.includes(caller.actor))
    && (!policy.workspaceIds?.length || policy.workspaceIds.includes(caller.workspaceId))
    && (!policy.sessionIds?.length || policy.sessionIds.includes(caller.sessionId))
}

/** The Host owns approvals, transient captures and private-page handback. No secret is a tool result. */
export class BrowserAccountWorkflow {
  private readonly logins = new Map<string, Login>()
  private readonly offers = new Map<string, OfferEntry>()
  private readonly listeners = new Set<() => void>()
  private readonly stopData: () => void
  private reconcileAgain = false
  private reconciling = false
  constructor(private readonly services: BrowserUserServices, private readonly pages: BrowserAccountWorkflowPages) {
    this.stopData = services.data.subscribe(change => {
      for (const login of this.logins.values()) if (change.accounts.includes(login.prompt.accountId) || change.defaultPolicy && login.inherited) this.settle(login, { status: 'revoked', authenticated: false })
    })
  }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private publish() { for (const listener of this.listeners) listener() }
  state(): BrowserAccountWorkflowState {
    for (const login of this.logins.values()) { try { login.assertCurrent(); if (login.prompt.target && !this.pages.hasPage(login.prompt.target)) throw new Error('browser_original_page_closed') } catch { this.settle(login, { status: 'withdrawn', authenticated: false }) } }
    for (const [id, offer] of this.offers) if (!this.pages.hasPage(offer.summary.target)) this.offers.delete(id)
    return { logins: [...this.logins.values()].map(login => structuredClone(login.prompt)), offers: [...this.offers.values()].filter(offer => offer.ready).map(offer => structuredClone(offer.summary)) }
  }
  async reconcileOffers() {
    if (this.reconciling) { this.reconcileAgain = true; return }
    this.reconciling = true
    try { for (const offer of this.offers.values()) if (!offer.ready && this.pages.hasPage(offer.summary.target)) {
      const privacy = await this.services.privacy(offer.summary.target).catch(() => undefined)
      if ((offer.kind === 'account' ? privacy?.hasPasswordOrCardForm ?? privacy?.hasSensitiveForm : privacy?.hasSensitiveForm) === false && ![...this.logins.values()].some(login => JSON.stringify(login.prompt.target) === JSON.stringify(offer.summary.target))) { offer.ready = true; this.publish() }
    } } finally {
      this.reconciling = false
      if (this.reconcileAgain) { this.reconcileAgain = false; await this.reconcileOffers() }
    }
  }
  private settle(login: Login, result: unknown) { if (!this.logins.delete(login.prompt.id)) return; login.signal?.removeEventListener('abort', login.cancel); if (login.prompt.target && !(result && typeof result === 'object' && 'status' in result && result.status === 'returned')) void this.services.protect(login.prompt.target).catch(() => {}); login.resolve(result); this.publish() }
  private require(id: string) { const login = this.logins.get(id); if (!login) throw new Error('browser_login_request_withdrawn'); login.assertCurrent(); return login }
  private async authorizedAccount(login: Login) {
    login.assertCurrent(); login.signal?.throwIfAborted()
    const data = await this.services.data.list(), account = data.accounts.find(row => row.id === login.prompt.accountId)
    if (!account) throw new Error('browser_saved_data_not_found')
    const policy = account.policy ?? data.defaultLoginPolicy
    if (policy.mode === 'user-only' || !permits(policy, login.prompt.origin, account.origin, login.prompt.caller, Boolean(account.policy))) throw new Error('browser_login_policy_denied')
    if (login.policy && (login.policy !== JSON.stringify(policy) || login.accountVersion !== account.updatedAt)) throw new Error('browser_login_authorization_revoked')
    login.assertCurrent()
    return { account, policy }
  }
  async hint(target: HbsBrowserPageTarget, caller: BrowserLoginCaller) {
    const suggestions = await this.services.suggestions(target)
    if (!suggestions.forms.some(form => form.kind === 'account' && form.login && form.destinationOrigin === suggestions.origin)) return undefined
    const data = await this.services.data.list()
    const accounts = data.accounts.filter(account => { const policy = account.policy ?? data.defaultLoginPolicy; return policy.mode !== 'user-only' && permits(policy, suggestions.origin, account.origin, caller, Boolean(account.policy)) }).map(account => ({ reference: account.id, alias: account.alias === account.username ? `${account.site} · ${account.id.slice(0, 8)}` : account.alias }))
    if (!accounts.length) return undefined
    return { origin: suggestions.origin, target, observedAt: new Date().toISOString(), documentRevision: suggestions.documentRevision, requiresLogin: 'page-offers-sign-in', accounts, nextAction: { tool: 'browser', action: 'request_login' }, note: 'A sign-in form is visible. This does not prove the current session expired. Use only if this task needs authentication.' }
  }
  async request(input: { target: HbsBrowserPageTarget; accountId: string; purpose: string; caller: BrowserLoginCaller; assertCurrent: () => void; signal?: AbortSignal }) {
    input.assertCurrent(); input.signal?.throwIfAborted()
    const source = this.pages.page(input.target), origin = browserAccountOrigin(source.url), data = await this.services.data.list()
    input.assertCurrent()
    const choices = data.accounts.filter(account => { const policy = account.policy ?? data.defaultLoginPolicy; return policy.mode !== 'user-only' && permits(policy, origin, account.origin, input.caller, Boolean(account.policy)) })
    if (!choices.some(account => account.id === input.accountId)) throw new Error('browser_login_policy_denied')
    if ([...this.logins.values()].some(login => JSON.stringify(login.source) === JSON.stringify(input.target))) throw new Error('browser_login_request_already_pending')
    let resolve!: (result: unknown) => void
    const result = new Promise<unknown>(done => { resolve = done })
    const login: Login = { prompt: { id: randomUUID(), caller: input.caller, origin, purpose: input.purpose, phase: 'approval', accountId: input.accountId, accounts: choices.map(({ id, alias }) => ({ id, alias })) }, source: input.target, sourceRevision: source.documentRevision, assertCurrent: input.assertCurrent, signal: input.signal, resolve, submit: true, inherited: !choices.find(account => account.id === input.accountId)?.policy, cancel: () => { this.settle(login, { status: 'cancelled', authenticated: false }) } }
    this.logins.set(login.prompt.id, login); input.signal?.addEventListener('abort', login.cancel, { once: true }); this.publish()
    if (input.signal?.aborted) login.cancel()
    else if ((choices.find(account => account.id === input.accountId)?.policy ?? data.defaultLoginPolicy).mode === 'auto') void this.approve(login.prompt.id, input.accountId, true).catch(error => this.failed(login, error))
    return await result
  }
  async approve(id: string, accountId: string, submit: boolean) {
    const login = this.require(id)
    if (login.prompt.phase !== 'approval' || !login.prompt.accounts.some(account => account.id === accountId)) throw new Error('browser_login_approval_invalid')
    login.prompt.accountId = accountId; login.submit = submit
    const { account, policy } = await this.authorizedAccount(login)
    const source = this.pages.page(login.source)
    if (source.documentRevision !== login.sourceRevision || browserAccountOrigin(source.url) !== login.prompt.origin) throw new Error('browser_document_changed')
    login.policy = JSON.stringify(policy); login.accountVersion = account.updatedAt; login.inherited = !account.policy; login.prompt.phase = 'opening'; this.publish()
    try {
      const target = await this.pages.createPrivate(login.source)
      login.prompt.target = target; login.assertCurrent()
      if (!this.logins.has(id)) return
      await this.authorizedAccount(login)
      const suggestions = await this.services.suggestions(target), form = suggestions.forms.find(row => row.kind === 'account' && row.destinationOrigin === suggestions.origin)
      if (!form || suggestions.origin !== login.prompt.origin) throw new Error('browser_login_destination_changed')
      const filled = await this.services.fill(target, { documentRevision: suggestions.documentRevision, formId: form.id, reference: { kind: 'account', id: accountId } }, () => { login.assertCurrent(); if (!this.logins.has(id)) throw new Error('browser_login_authorization_revoked') }, account.origin)
      login.prompt.filled = filled.filled; login.prompt.phase = 'private'; this.publish()
      if (submit) {
        await this.authorizedAccount(login)
        try { const receipt = await this.services.submitLogin(target, form.id, suggestions.documentRevision, () => { login.assertCurrent(); if (!this.logins.has(id)) throw new Error('browser_login_authorization_revoked') }) as { submitted?: boolean }; login.prompt.submitted = receipt.submitted === true }
        catch (error) { login.prompt.submitted = failure(error) === 'browser_login_submit_needs_user' || failure(error) === 'browser_login_destination_changed' ? false : 'unknown'; login.prompt.error = 'browser_login_submit_needs_user' }
        this.publish()
      }
    } catch (error) { this.failed(login, error); throw new Error(failure(error)) }
  }
  private failed(login: Login, error: unknown) { if (this.logins.has(login.prompt.id)) { login.prompt.phase = 'failed'; login.prompt.error = failure(error); this.publish() } }
  async finish(id: string) {
    const login = this.require(id), target = login.prompt.target
    if (!target || !['private', 'failed'].includes(login.prompt.phase)) throw new Error('browser_login_not_ready')
    await this.authorizedAccount(login)
    const page = this.pages.page(target)
    const { account, policy } = await this.authorizedAccount(login)
    if (!permits(policy, browserAccountOrigin(page.url), account.origin, login.prompt.caller, Boolean(account.policy))) throw new Error('browser_login_business_origin_not_authorized')
    try {
      await this.services.finish(target); login.assertCurrent()
      await this.authorizedAccount(login)
      if (!this.logins.has(id)) throw new Error('browser_login_request_withdrawn')
      await this.pages.handback(target, login.prompt.caller); login.assertCurrent()
      await this.authorizedAccount(login)
      if (!this.logins.has(id)) throw new Error('browser_login_request_withdrawn')
      this.settle(login, { status: 'returned', authenticated: 'user-confirmed', target, filled: login.prompt.filled ?? 0, submitted: login.prompt.submitted ?? false, observationRequired: true })
    } catch (error) { await this.services.protect(target).catch(() => {}); throw error }
  }
  cancel(id: string) { const login = this.require(id); this.settle(login, { status: 'rejected-or-cancelled', authenticated: false }) }
  async offerFromPage(target: HbsBrowserPageTarget, kind: 'account' | 'card' | 'address', formId?: string) {
    const page = this.pages.page(target), origin = browserAccountOrigin(page.url)
    const raw = await this.services.recognize(target, kind, formId)
    const values = Object.fromEntries(Object.entries(raw).filter(([key, value]) => key !== 'origin' && typeof value === 'string')) as Record<string, string>
    if (kind === 'account' && !values.username?.trim()) throw new Error('browser_saved_account_password_required')
    if (kind === 'card' && !values.number) throw new Error('browser_saved_card_number_required')
    if (kind === 'address' && !hasValidAddressPayload(values)) throw new Error('browser_saved_data_invalid')
    await this.offer(target, { kind, origin, title: page.title ?? '', values }, true)
  }
  async offer(target: HbsBrowserPageTarget, capture: BrowserPrivateFormCapture, forceReady = false) {
    if (!this.pages.hasPage(target) || !/^https?:/u.test(capture.origin)) return
    const data = await this.services.data.list()
    const hostname = new URL(capture.origin).hostname
    const id = randomUUID()
    let entry: OfferEntry
    if (capture.kind === 'account') {
      const username = (capture.values.username ?? '').trim()
      const password = capture.values.password ?? ''
      if (!username) return
      const account = data.accounts.find(account => account.origin === capture.origin && account.username === username)
      const previous = account ? await this.services.data.readEntry('account', account.id) : undefined
      if (!forceReady && previous && 'password' in previous && (!password || previous.password === password)) return
      const previousId = account?.id
      const resolvedPassword = password || (previous && 'password' in previous ? previous.password : '')
      const input: BrowserAccountInput = { ...(account ? { id: account.id } : {}), origin: capture.origin, site: (account?.site ?? capture.title) || hostname, alias: account?.alias ?? username, username, password: resolvedPassword }
      entry = { kind: 'account', summary: { id, target, origin: capture.origin, site: input.site || hostname, kind: 'account', update: Boolean(previousId), sessionId: this.pages.page(target).sessionId }, input, ready: forceReady || !password }
    } else if (capture.kind === 'card') {
      const expiry = capture.values.expiry || (capture.values.month && capture.values.year ? `${capture.values.month}/${capture.values.year}` : '')
      if (!capture.values.number || (!expiry && !forceReady)) return
      const cards = await Promise.all(data.cards.map(card => this.services.data.readEntry('card', card.id)))
      const previous = cards.find(card => 'number' in card && card.number.replace(/\s/gu, '') === capture.values.number.replace(/\s/gu, ''))
      const previousId = previous?.id
      const input: BrowserCardInput = { ...(previousId ? { id: previousId } : {}), name: previous && 'number' in previous ? previous.name : '', holder: capture.values.holder ?? (previous && 'number' in previous ? previous.holder : ''), number: capture.values.number, expiry: expiry || (previous && 'number' in previous ? previous.expiry : '12/99'), cvv: capture.values.cvv ?? '', saveCvv: previous && 'number' in previous ? previous.saveCvv : false, billingAddressId: previous && 'number' in previous ? previous.billingAddressId : '' }
      if (!forceReady && previous && 'number' in previous && previous.holder === input.holder && previous.expiry === input.expiry && (!previous.saveCvv || previous.cvv === input.cvv)) return
      entry = { kind: 'card', summary: { id, target, origin: capture.origin, site: hostname, kind: 'card', update: Boolean(previousId), sessionId: this.pages.page(target).sessionId }, input, ready: true }
    } else {
      const line1 = (capture.values.line1 ?? '').trim(), rawPhone = (capture.values.phone ?? '').trim(), rawName = (capture.values.name ?? '').trim(), email = (capture.values.email ?? '').trim()
      const phone = looksLikePhone(rawPhone) ? rawPhone : ''
      if (!hasValidAddressPayload(capture.values)) return
      const name = rawName || phone || line1 || (capture.values.city ?? '').trim()
      const previous = data.addresses.find(row => (line1
        ? row.line1.trim() === line1 && row.name.trim() === name
        : phone
          ? row.phone.trim() === phone && (!rawName || row.name.trim() === rawName)
          : Boolean(email) && row.email.trim() === email && (!rawName || row.name.trim() === rawName)))
      const sanitizedValues = rawPhone && !phone ? { ...capture.values, phone: '' } : capture.values
      const fields = Object.fromEntries(ADDRESS_KEYS.map(key => [key, sanitizedValues[key] ?? (previous ? previous[key] : key === 'country' ? '中国大陆' : key === 'alias' || key === 'name' ? name : '')])) as unknown as BrowserAddressInput
      if (!fields.name.trim()) fields.name = name
      if (!fields.alias.trim()) fields.alias = fields.name
      if (!fields.country.trim()) fields.country = '中国大陆'
      if (!forceReady && previous && ADDRESS_KEYS.every(key => previous[key] === fields[key])) return
      entry = { kind: 'address', summary: { id, target, origin: capture.origin, site: hostname, kind: 'address', update: Boolean(previous?.id), sessionId: this.pages.page(target).sessionId }, input: { ...(previous?.id ? { id: previous.id } : {}), ...fields }, ready: true }
    }
    if (!this.pages.hasPage(target)) return
    for (const [existingId, offer] of this.offers) if (JSON.stringify(offer.summary.target) === JSON.stringify(target) && offer.summary.kind === capture.kind && offer.summary.origin === capture.origin) this.offers.delete(existingId)
    this.offers.set(id, entry); this.publish(); await this.reconcileOffers()
  }
  readOffer(id: string): Exclude<BrowserAccountWorkflowResponse, BrowserAccountWorkflowState> {
    const offer = this.offers.get(id)
    if (!offer || !this.pages.hasPage(offer.summary.target)) throw new Error('browser_save_offer_expired')
    if (offer.kind === 'account') return structuredClone({ kind: 'account', input: offer.input })
    if (offer.kind === 'card') return structuredClone({ kind: 'card', input: offer.input })
    return structuredClone({ kind: 'address', input: offer.input })
  }
  dismissOffer(id: string) { this.offers.delete(id); this.publish() }
  close() { this.stopData(); for (const login of [...this.logins.values()]) this.settle(login, { status: 'withdrawn', authenticated: false }); this.offers.clear() }
}
