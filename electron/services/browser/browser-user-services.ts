// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_MCP_TOOL_TIMEOUT_MS } from '@shared/extensions/mcp'
import type { HbsBrowserAutofillSuggestions, HbsBrowserFillReceipt, HbsBrowserPageTarget, HbsBrowserSiteInfo, HbsBrowserTextSnapshot, HbsBrowserTranslationDisplayReceipt, HbsBrowserTranslationEngine } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserPageContentCommand } from '@shared/browser/browserPageContent'
import { BrowserUserDataStore, browserAccountOrigin } from './browser-user-data-store'
import { BrowserTranslationService, type BrowserTranslationModel } from './browser-translation-service'

interface Page { url: string; title: string; documentRevision: number; sessionId?: string | null }
export interface BrowserUserPagePort {
  page(target: HbsBrowserPageTarget): Page
  verifyIdentity?(): Promise<void>
  childFormOrigin?(target: HbsBrowserPageTarget): string | undefined
  content(target: HbsBrowserPageTarget, command: BrowserPageContentCommand, expectedRevision?: number, assertAuthorized?: () => void): Promise<unknown>
  siteInfo(target: HbsBrowserPageTarget): Promise<HbsBrowserSiteInfo>
  protect(target: HbsBrowserPageTarget): Promise<void>
  finish(target: HbsBrowserPageTarget): Promise<void>
}
const record = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_user_service_result_invalid'); return value as Record<string, unknown> }
const MULTI_LABEL_TLDS = new Set(['co.uk', 'org.uk', 'ac.uk', 'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'co.jp', 'ne.jp', 'or.jp', 'com.au', 'com.hk', 'com.tw'])

export function registrableSiteKey(origin: string): string | null {
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    const host = url.hostname.toLowerCase()
    if (host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/u.test(host) || host.includes(':')) return `${url.protocol}//${host}`
    const labels = host.split('.').filter(Boolean)
    if (labels.length < 2) return `${url.protocol}//${host}`
    const suffix2 = labels.slice(-2).join('.')
    const count = MULTI_LABEL_TLDS.has(suffix2) && labels.length >= 3 ? 3 : 2
    return `${url.protocol}//${labels.slice(-count).join('.')}`
  } catch {
    return null
  }
}

function paragraphs(value: unknown): HbsBrowserTextSnapshot['paragraphs'] {
  if (!Array.isArray(value) || value.some(item => {
    const p = record(item)
    return !['id','text','sourceHash'].every(key => typeof p[key] === 'string') || p.blockId !== undefined && typeof p.blockId !== 'string' || p.priority !== undefined && ![0,1,2,3].includes(p.priority as number)
  })) throw new Error('browser_translation_source_invalid')
  return value
}
export class BrowserUserServices {
  private readonly choices = new Map<string, symbol>()
  private readonly displays = new Map<string, { id: string; revision: number; url: string; nodeIds: Map<string, string>; recordIds: Map<string, string> }>()
  constructor(
    readonly data: BrowserUserDataStore,
    readonly translations: BrowserTranslationService,
    private readonly pages: BrowserUserPagePort,
    private readonly model: (settings: Awaited<ReturnType<BrowserTranslationService['settings']>>, context?: { sessionId?: string | null }) => Promise<BrowserTranslationModel>,
    private readonly localModel?: (snapshot: HbsBrowserTextSnapshot, targetLanguage: string) => Promise<BrowserTranslationModel> | BrowserTranslationModel,
  ) {}
  async suggestions(target: HbsBrowserPageTarget): Promise<HbsBrowserAutofillSuggestions> {
    const page = this.pages.page(target), origin = this.pages.childFormOrigin?.(target) ?? browserAccountOrigin(page.url)
    const raw = await this.pages.content(target, { action: 'forms' }, page.documentRevision)
    if (!Array.isArray(raw)) throw new Error('browser_autofill_forms_invalid')
    const forms = raw.map(value => {
      const row = record(value)
      if (typeof row.id !== 'string' || !['account', 'card', 'address'].includes(String(row.kind)) || row.origin !== origin || typeof row.destinationOrigin !== 'string' || !Array.isArray(row.fields) || !row.fields.every(field => typeof field === 'string') || typeof row.label !== 'string') throw new Error('browser_autofill_forms_invalid')
      return row as unknown as HbsBrowserAutofillSuggestions['forms'][number]
    })
    const data = await this.data.list()
    const language = await this.pages.content(target, { action: 'language' }, page.documentRevision)
    const siteKey = registrableSiteKey(origin)
    const accounts = data.accounts.filter(row => row.origin === origin)
    const relatedAccounts = !this.pages.childFormOrigin?.(target) && siteKey && forms.some(form => form.kind === 'account')
      ? data.accounts.filter(row => row.origin !== origin && registrableSiteKey(row.origin) === siteKey)
      : []
    return {
      origin,
      language: typeof language === 'string' ? language : '',
      documentRevision: page.documentRevision,
      forms,
      accounts,
      ...(relatedAccounts.length ? { relatedAccounts } : {}),
      cards: forms.some(form => form.kind === 'card') ? data.cards : [],
      addresses: forms.some(form => form.kind === 'address' || form.kind === 'card')
        ? data.addresses
        : forms.some(form => form.kind === 'account')
          ? data.addresses.filter(row => Boolean(row.phone.trim()))
          : [],
      fields: [...new Set(forms.map(row => row.kind === 'account' ? 'username' as const : row.kind))],
    }
  }
  async recognize(target: HbsBrowserPageTarget, kind: 'account' | 'card' | 'address', formId?: string) {
    const suggestions = await this.suggestions(target)
    const form = (formId ? suggestions.forms.find(item => item.id === formId && item.kind === kind) : undefined)
      ?? suggestions.forms.find(item => item.kind === kind && item.populated)
      ?? suggestions.forms.find(item => item.kind === kind)
    if (!form) throw new Error('browser_autofill_fields_unavailable')
    if (kind !== 'address') await this.pages.protect(target)
    const value = record(await this.pages.content(target, { action: 'readForm', formId: form.id, kind, includeHiddenUsername: true }, suggestions.documentRevision))
    if (value.origin !== suggestions.origin) throw new Error('browser_autofill_origin_changed')
    return value
  }
  async fill(
    target: HbsBrowserPageTarget,
    input: { documentRevision: number; formId: string; reference: { kind: 'account' | 'card' | 'address'; id: string }; allowRelatedOrigin?: boolean; addressMode?: 'billing' | 'shipping'; addressFormId?: string; billingAddressId?: string; shippingAddressId?: string; sameShipping?: boolean },
    assertAuthorized: () => void = () => {},
    authorizedAccountOrigin?: string,
  ): Promise<HbsBrowserFillReceipt> {
    assertAuthorized()
    const current = this.pages.page(target), childOrigin = this.pages.childFormOrigin?.(target), currentOrigin = childOrigin ?? browserAccountOrigin(current.url)
    if (current.documentRevision !== input.documentRevision) throw new Error('browser_document_changed')
    if (input.reference.kind !== 'address') await this.pages.verifyIdentity?.()
    assertAuthorized()
    const saved = await this.data.readEntry(input.reference.kind, input.reference.id)
    assertAuthorized()
    if (input.reference.kind === 'account') {
      const sameSiteAllowed = !childOrigin && input.allowRelatedOrigin === true && 'origin' in saved && Boolean(registrableSiteKey(saved.origin)) && registrableSiteKey(saved.origin) === registrableSiteKey(currentOrigin)
      if (!('origin' in saved) || saved.origin !== currentOrigin && (childOrigin || saved.origin !== authorizedAccountOrigin && !sameSiteAllowed)) throw new Error('browser_autofill_origin_changed')
      const suggestions = await this.suggestions(target), form = suggestions.forms.find(row => row.id === input.formId && row.kind === 'account')
      if (!form || suggestions.origin !== currentOrigin || form.destinationOrigin !== suggestions.origin) throw new Error('browser_login_destination_changed')
    }
    const billingId = input.reference.kind === 'card' ? input.billingAddressId ?? ('billingAddressId' in saved ? saved.billingAddressId : '') : ''
    const shippingId = input.sameShipping !== false ? billingId : input.shippingAddressId ?? ''
    const billing = billingId ? await this.data.readEntry('address', billingId) : undefined
    const shipping = shippingId ? shippingId === billingId ? billing : await this.data.readEntry('address', shippingId) : undefined
    assertAuthorized()
    await this.pages.protect(target)
    assertAuthorized()
    let values: Record<string, string>
    if ('password' in saved) values = saved.password ? { username: saved.username, password: saved.password } : { username: saved.username }
    else if ('number' in saved) {
      const [month = '', year = ''] = saved.expiry.split(/[/-]/u)
      values = { holder: saved.holder, number: saved.number, expiry: saved.expiry, month, year: year.length === 2 ? `20${year}` : year, ...(saved.saveCvv ? { cvv: saved.cvv } : {}) }
    } else values = Object.fromEntries(Object.entries(saved).filter(([key, value]) => !['id', 'updatedAt', 'alias'].includes(key) && typeof value === 'string')) as Record<string, string>
    const receipt = record(await this.pages.content(target, { action: 'fill', formId: input.formId, kind: input.reference.kind, expectedOrigin: currentOrigin, values, ...(input.addressMode ? { addressMode: input.addressMode } : {}) }, input.documentRevision, assertAuthorized))
    for (const [addressMode, address] of [['billing', billing], ['shipping', shipping]] as const) {
      if (!address) continue
      const addrValues = Object.fromEntries(Object.entries(address).filter(([key, value]) => !['id', 'updatedAt', 'alias'].includes(key) && typeof value === 'string')) as Record<string, string>
      const filled = record(await this.pages.content(target, { action: 'fill', kind: 'address', expectedOrigin: currentOrigin, formId: input.addressFormId ?? input.formId, values: addrValues, addressMode }, input.documentRevision, assertAuthorized))
      receipt.filled = Number(receipt.filled) + Number(filled.filled)
      receipt.fields = [...Array.isArray(receipt.fields) ? receipt.fields : [], ...Array.isArray(filled.fields) ? filled.fields.map(field => `${addressMode}.${field}`) : []]
    }
    if (typeof receipt.filled !== 'number' || !Array.isArray(receipt.fields) || !receipt.fields.every(field => typeof field === 'string')) throw new Error('browser_autofill_receipt_invalid')
    return { filled: receipt.filled, fields: receipt.fields, status: 'filled', documentRevision: input.documentRevision }
  }
  async text(target: HbsBrowserPageTarget): Promise<HbsBrowserTextSnapshot> {
    const page = this.pages.page(target), data = record(await this.pages.content(target, { action: 'text' }, page.documentRevision))
    if (typeof data.version !== 'string') throw new Error('browser_translation_source_invalid')
    return { ...page, version: data.version, language: typeof data.language === 'string' ? data.language : '', paragraphs: paragraphs(data.paragraphs) }
  }
  async prepareTranslation(target: HbsBrowserPageTarget, sourceLanguage: string) {
    if (!this.localModel || !sourceLanguage.trim()) return
    const settings = await this.translations.resolveSettings({})
    if (settings.engine !== 'local-nmt') return
    const snapshot = { ...this.pages.page(target), version: '', language: sourceLanguage, paragraphs: [] }
    const model = await this.localModel(snapshot, settings.language)
    await model.preload?.()
  }
  async translate(target: HbsBrowserPageTarget, input: { language?: string; instructions?: string; previousId?: string; engineOverride?: HbsBrowserTranslationEngine }) {
    const page = this.pages.page(target)
    const snapshot = await this.text(target), settings = await this.translations.resolveSettings(input)
    const targetLanguage = input.language?.trim() || settings.language
    const effectiveEngine: HbsBrowserTranslationEngine = input.engineOverride ?? settings.engine ?? (settings.provider ? 'ai-model' : 'local-nmt')
    const model = effectiveEngine === 'local-nmt' && this.localModel
      ? await this.localModel(snapshot, targetLanguage)
      : await (page.sessionId ? this.model(settings, { sessionId: page.sessionId }) : this.model(settings))
    const effectiveInstructions = effectiveEngine === 'local-nmt' && this.localModel ? '' : (input.instructions ?? settings.instructions)
    return this.translations.start(snapshot, model, { language: targetLanguage, instructions: effectiveInstructions, ...(input.previousId ? { previousId: input.previousId } : {}) })
  }
  async show(target: HbsBrowserPageTarget, id: string | null, assertAuthorized: () => void = () => {}): Promise<HbsBrowserTranslationDisplayReceipt | null> {
    const key = JSON.stringify(target), choice = Symbol()
    this.choices.set(key, choice)
    const current = () => {
      assertAuthorized()
      if (this.choices.get(key) !== choice) throw new Error('browser_translation_source_changed')
    }
    current()
    if (id === null) { this.displays.delete(key); await this.pages.content(target, { action: 'restore' }, undefined, assertAuthorized); return null }
    const initial = await this.translations.getSummary(id), { settings } = await this.translations.state()
    if (!initial || !(initial.status === 'completed' || initial.status === 'running')) throw new Error('browser_translation_not_ready')
    const source = await this.text(target)
    if (source.url !== initial.url) throw new Error('browser_translation_source_changed')
    const translated = await this.translations.getRecord(id)
    if (!translated || !(translated.status === 'completed' || translated.status === 'running')) throw new Error('browser_translation_not_ready')
    const candidates = new Map<string, typeof translated.paragraphs>()
    for (const row of translated.paragraphs) {
      const list = candidates.get(row.source)
      if (list) list.push(row); else candidates.set(row.source, [row])
    }
    const matched: { id: string; text: string; source: string }[] = []
    const nodeIds = new Map<string, string>(), recordIds = new Map<string, string>()
    const offsets = new Map<string, number>(), unmatchedIds: string[] = []
    for (const row of source.paragraphs) {
      const offset = offsets.get(row.text) ?? 0
      const match = candidates.get(row.text)?.[offset]
      if (!match) { unmatchedIds.push(row.id); continue }
      offsets.set(row.text, offset + 1)
      nodeIds.set(match.id,row.id)
      recordIds.set(row.id,match.id)
      if (match.translated || match.edited || translated.status === 'completed' && match.translated !== false) {
        matched.push({ id: row.id, text: match.text, source: row.text })
      }
    }
    if (matched.length === 0 && source.paragraphs.length > 0 && translated.status !== 'running') throw new Error('browser_translation_source_changed')
    current()
    await this.pages.content(target, { action: 'apply', partial: true, recordId: id, language: source.language, mode: settings.displayMode, hover: settings.hoverShowOriginal, paragraphs: matched, unmatchedIds }, source.documentRevision, current)
    current()
    this.displays.set(key, { id, revision: source.documentRevision, url: source.url, nodeIds, recordIds })
    return { applied: matched.length, total: source.paragraphs.length, unmatched: Math.max(0, source.paragraphs.length - matched.length) }
  }
  private isShown(target: HbsBrowserPageTarget, id: string, revision: number) {
    const display = this.displays.get(JSON.stringify(target)), page = this.pages.page(target)
    return display?.id === id && display.revision === revision && page.documentRevision === revision && display.url === page.url
  }
  async applyDelta(target: HbsBrowserPageTarget, id: string, revision: number, ids: string[], authorize: () => void) {
    if (!this.isShown(target, id, revision)) return null
    const rows = await this.translations.deltaForPage(id, this.pages.page(target).url, ids)
    if (!this.isShown(target, id, revision)) return null
    const display = this.displays.get(JSON.stringify(target))!
    const result = record(await this.pages.content(target, { action: 'applyDelta', recordId: id, paragraphs: rows.map(({ id, source, text }) => ({ id: display.nodeIds.get(id) ?? id, source, text })) }, revision, authorize))
    const applied = Number(result.applied) || 0
    return { applied, total: ids.length, unmatched: ids.length - applied }
  }
  async watchTranslation(target: HbsBrowserPageTarget, id: string, revision: number, authorize: () => void) {
    if (!this.isShown(target, id, revision)) return false
    // Renew an idle headless subscription before the existing MCP request lease expires.
    const heartbeat = target.engine === 'headless' ? { heartbeatMs: DEFAULT_MCP_TOOL_TIMEOUT_MS / 2 } : {}
    const value = await this.pages.content(target, { action: 'watchTranslation', recordId: id, ...heartbeat }, revision, authorize)
    authorize()
    if (!value || !this.isShown(target,id,revision)) return false
    const change = record(value)
    if (!Array.isArray(change.ids) || !change.ids.every(id => typeof id === 'string')) throw new Error('browser_translation_source_invalid')
    const display = this.displays.get(JSON.stringify(target))!
    this.translations.reprioritize(id, change.ids.map(key => display.recordIds.get(key) ?? key))
    const added = paragraphs(change.paragraphs)
    if (added.length) {
      const saved = await this.translations.getSummary(id)
      if (!saved || !['running','completed'].includes(saved.status)) return false
      const page = this.pages.page(target)
      const snapshot = { ...page, version: '', language: typeof change.language === 'string' ? change.language : '', paragraphs: added }
      const settings = await this.translations.resolveSettings({ language: saved.language, engineOverride: saved.engine })
      const model = saved.engine === 'local-nmt' && this.localModel
        ? await this.localModel(snapshot, saved.language)
        : await this.model({ ...settings, engine: saved.engine, provider: saved.provider, model: saved.model, skillId: saved.skillId, instructions: saved.instructions }, { sessionId: page.sessionId })
      authorize()
      if (this.isShown(target,id,revision)) await this.translations.append(id, snapshot, model)
    }
    return true
  }
  async finish(target: HbsBrowserPageTarget) { await this.pages.finish(target) }
  async protect(target: HbsBrowserPageTarget) { await this.pages.protect(target) }
  async privacy(target: HbsBrowserPageTarget) { const page = this.pages.page(target); return record(await this.pages.content(target, { action: 'privacy' }, page.documentRevision)) }
  async submitLogin(target: HbsBrowserPageTarget, formId: string, documentRevision: number, assertAuthorized: () => void) {
    assertAuthorized()
    const expectedOrigin = browserAccountOrigin(this.pages.page(target).url)
    return await this.pages.content(target, { action: 'submitLogin', formId, expectedOrigin }, documentRevision, assertAuthorized)
  }
  async siteInfo(target: HbsBrowserPageTarget) { return this.pages.siteInfo(target) }
}
