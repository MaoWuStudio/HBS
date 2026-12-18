// SPDX-License-Identifier: MPL-2.0
import { safeStorage } from 'electron'
import { credentialPlatform } from '../host/platform-composition'
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { HbsBrowserAddress, HbsBrowserUserData, HbsWebsiteLoginPolicy } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserAccountInput, BrowserAddressInput, BrowserCardInput } from '@shared/browser/browserUserData'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { hardenOwnerOnlySecretFile } from '../persistence/owner-only-secret-store'

interface Account extends Omit<BrowserAccountInput, 'policy'> { id: string; password: string; updatedAt: string; policy?: unknown }
interface Card extends BrowserCardInput { id: string; number: string; cvv: string; updatedAt: string }
const COLLECTIONS = ['accounts', 'cards', 'addresses'] as const
type Collection = typeof COLLECTIONS[number]
type DamagedRows = ReadonlyArray<{ index: number; raw: unknown }> | 'unreadable'
interface Document {
  stored: Readonly<Record<string, unknown>>
  accounts: Account[]
  cards: Card[]
  addresses: HbsBrowserAddress[]
  damaged: Record<Collection, DamagedRows>
  defaultLoginPolicy: unknown
}
interface Protection { available(): boolean | Promise<boolean>; encrypt(text: string): Buffer | Promise<Buffer>; decrypt(bytes: Buffer): string | Promise<string> }
export interface BrowserSavedDataChange { accounts: string[]; defaultPolicy: boolean }
const protection: Protection = credentialPlatform.bindStorage(() => safeStorage)
const empty = () => readDocument({ schemaVersion: 1, accounts: [], cards: [], addresses: [], defaultLoginPolicy: { mode: 'ask', origins: [] } })
const ADDRESS_KEYS = ['alias', 'name', 'company', 'email', 'phone', 'country', 'region', 'city', 'district', 'line1', 'line2', 'postal'] as const
function record(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_saved_data_invalid'); return value as Record<string, unknown> }
function text(value: unknown, required = false): string { if (typeof value !== 'string' || value.includes('\0') || required && !value.trim()) throw new Error('browser_saved_data_invalid'); return value }
export function browserAccountOrigin(value: unknown): string {
  const url = new URL(text(value, true))
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('browser_account_origin_invalid')
  return url.origin
}
export function readWebsiteLoginPolicy(value: unknown): HbsWebsiteLoginPolicy {
  const input = record(value)
  if (typeof input.mode !== 'string' || !['user-only', 'ask', 'auto'].includes(input.mode) || !Array.isArray(input.origins)) throw new Error('browser_login_policy_invalid')
  const origins = [...new Set(input.origins.map(browserAccountOrigin))]
  if (input.expiresAt !== undefined && (typeof input.expiresAt !== 'string' || !Number.isFinite(Date.parse(input.expiresAt)))) throw new Error('browser_login_policy_invalid')
  for (const key of ['workspaceIds', 'sessionIds', 'actors']) if (input[key] !== undefined && (!Array.isArray(input[key]) || !(input[key] as unknown[]).every(item => typeof item === 'string' && item.trim()))) throw new Error('browser_login_policy_invalid')
  if (Array.isArray(input.actors) && input.actors.some(actor => actor !== 'main-agent' && actor !== 'agent-task')) throw new Error('browser_login_policy_invalid')
  return { ...input, mode: input.mode as HbsWebsiteLoginPolicy['mode'], origins, expiresAt: input.expiresAt ? String(input.expiresAt) : undefined } as HbsWebsiteLoginPolicy
}
function storedId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const id = (value as Record<string, unknown>).id
  return typeof id === 'string' && id.trim() && !id.includes('\0') ? id : undefined
}

function readRows<T>(value: unknown, decode: (row: Record<string, unknown>) => T): { rows: T[]; damaged: DamagedRows } {
  if (!Array.isArray(value)) return { rows: [], damaged: 'unreadable' }
  const claims = new Map<string, number>()
  for (const raw of value) {
    const id = storedId(raw)
    if (id) claims.set(id, (claims.get(id) ?? 0) + 1)
  }
  const rows: T[] = [], damaged: Array<{ index: number; raw: unknown }> = []
  for (const [index, raw] of value.entries()) {
    const id = storedId(raw)
    if (id && claims.get(id) === 1) {
      try { rows.push(decode(record(raw))); continue } catch { /* Preserve the unreadable record below. */ }
    }
    damaged.push({ index, raw })
  }
  return { rows, damaged }
}

function readDocument(value: unknown): Document {
  const data = record(value)
  if (data.schemaVersion !== 1) throw new Error('browser_saved_data_version_unsupported')
  const accounts = readRows(data.accounts, row => {
    for (const key of ['site', 'alias', 'username', 'password', 'updatedAt']) text(row[key])
    // Persisted origins must already be canonical before they can select credentials.
    if (browserAccountOrigin(row.origin) !== row.origin) throw new Error('browser_account_origin_invalid')
    return row as unknown as Account
  })
  const cards = readRows(data.cards, row => {
    for (const key of ['name', 'holder', 'number', 'expiry', 'cvv', 'billingAddressId', 'updatedAt']) text(row[key])
    if (typeof row.saveCvv !== 'boolean') throw new Error('browser_saved_data_invalid')
    return row as unknown as Card
  })
  const addresses = readRows(data.addresses, row => {
    for (const key of ['updatedAt', ...ADDRESS_KEYS]) text(row[key])
    return row as unknown as HbsBrowserAddress
  })
  return { stored: data, accounts: accounts.rows, cards: cards.rows, addresses: addresses.rows,
    damaged: { accounts: accounts.damaged, cards: cards.damaged, addresses: addresses.damaged }, defaultLoginPolicy: data.defaultLoginPolicy }
}

function writeDocument(data: Document): Record<string, unknown> {
  const stored = { ...data.stored, defaultLoginPolicy: data.defaultLoginPolicy }
  for (const collection of COLLECTIONS) {
    const damaged = data.damaged[collection]
    if (damaged === 'unreadable') continue
    const rows: unknown[] = [...data[collection]]
    for (const { index, raw } of damaged) rows.splice(index, 0, raw)
    Object.assign(stored, { [collection]: rows })
  }
  return stored
}

function requireRows(data: Document, collection: Collection, id?: string) {
  const damaged = data.damaged[collection]
  if (damaged === 'unreadable' || id !== undefined && damaged.some(row => storedId(row.raw) === id)) throw new Error('browser_saved_data_unavailable')
  return damaged
}

function loginPolicy(value: unknown, onUnavailable?: () => void): HbsWebsiteLoginPolicy {
  try {
    const raw = record(value)
    const policy = readWebsiteLoginPolicy(raw)
    // Persisted rules are written with canonical origins. A broader
    // interpretation of a damaged rule must not authorize a new login.
    if ((raw.origins as unknown[]).some(origin => browserAccountOrigin(origin) !== origin)) throw new Error('browser_login_policy_invalid')
    return policy
  } catch {
    // An unreadable account rule must never inherit a more permissive default.
    onUnavailable?.()
    return { mode: 'user-only', origins: [] }
  }
}

function matchingRow<T>(rows: readonly T[], matches: (row: T) => boolean, damaged: Exclude<DamagedRows, 'unreadable'>, damagedMatches: (row: Record<string, unknown>) => boolean): T | undefined {
  const matchesDamaged = damaged.some(({ raw }) => raw && typeof raw === 'object' && !Array.isArray(raw) && damagedMatches(raw as Record<string, unknown>))
  const matching = rows.filter(matches)
  if (matchesDamaged || matching.length > 1) throw new Error('browser_saved_data_unavailable')
  return matching[0]
}

function storeAccount(data: Document, value: unknown, importing = false) {
  const input = record(value), id = input.id === undefined ? undefined : text(input.id, true), origin = browserAccountOrigin(input.origin)
  const site = text(input.site), alias = text(input.alias), username = text(input.username, true)
  const password = input.password === undefined ? undefined : text(input.password, false), policy = input.policy === undefined ? undefined : readWebsiteLoginPolicy(input.policy)
  if (importing && !password) return null
  const damaged = requireRows(data, 'accounts', id)
  const matches = (row: { origin?: unknown; username?: unknown }) => {
    if (row.username !== username) return false
    try { return browserAccountOrigin(row.origin) === origin } catch { return false }
  }
  const previous = id ? data.accounts.find(row => row.id === id) : matchingRow(data.accounts, matches, damaged, matches)
  if (id && !previous) throw new Error('browser_saved_data_not_found')
  const resolvedPassword = password ?? previous?.password ?? ''
  if (importing && previous?.password === resolvedPassword) return null
  const saved = { ...previous, id: previous?.id ?? randomUUID(), origin, site: (importing && previous?.site) || site || new URL(origin).hostname, alias: (importing && previous?.alias) || alias || username, username, password: resolvedPassword, updatedAt: new Date().toISOString(), ...(policy ? { policy } : {}) }
  data.accounts = previous ? data.accounts.map(row => row.id === previous.id ? saved : row) : [...data.accounts, saved]
  return saved.id
}

/** OS-protected, atomic Host storage; models and browser packages receive only explicit projections. */
export class BrowserUserDataStore {
  private readonly listeners = new Set<(change: BrowserSavedDataChange) => void>()
  private tail: Promise<unknown> = Promise.resolve()
  constructor(private readonly filename = path.join(resolveAppStorageBaseDir(), '.config', 'browser-user-data.enc'), private readonly crypto: Protection = protection, private readonly harden: (filename: string) => void = hardenOwnerOnlySecretFile) {}
  subscribe(listener: (change: BrowserSavedDataChange) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  notifyImportComplete() { for (const listener of this.listeners) listener({accounts: [], defaultPolicy: false}) }
  private async read(): Promise<Document> {
    let bytes: Buffer
    try { bytes = await readFile(this.filename) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty(); throw error }
    let encryptionAvailable = false
    try { encryptionAvailable = await this.crypto.available() } catch { encryptionAvailable = false }
    if (!encryptionAvailable) throw new Error('browser_saved_data_encryption_unavailable')
    let decoded: string
    try { decoded = await this.crypto.decrypt(bytes) } catch { throw new Error('browser_saved_data_decryption_failed') }
    let value: unknown
    try { value = JSON.parse(decoded) } catch { throw new Error('browser_saved_data_invalid') }
    return readDocument(value)
  }
  private async write(data: Document): Promise<void> {
    let encryptionAvailable = false
    try { encryptionAvailable = await this.crypto.available() } catch { encryptionAvailable = false }
    if (!encryptionAvailable) throw new Error('browser_saved_data_encryption_unavailable')
    let bytes: Buffer
    try { bytes = await this.crypto.encrypt(JSON.stringify(writeDocument(data))) } catch { throw new Error('browser_saved_data_encryption_unavailable') }
    await mkdir(path.dirname(this.filename), { recursive: true })
    const staging = `${this.filename}.${randomUUID()}.tmp`
    try {
      const file = await open(staging, 'wx', 0o600)
      try { this.harden(staging); await file.writeFile(bytes); await file.sync() } finally { await file.close() }
      await rename(staging, this.filename)
    } finally { await rm(staging, { force: true }) }
  }
  private change<T>(operation: (data: Document) => T): Promise<T> {
    const next = this.tail.then(async () => {
      const data = await this.read(), previous = new Map(data.accounts.map(account => [account.id, JSON.stringify(account)])), previousPolicy = JSON.stringify(data.defaultLoginPolicy)
      const result = operation(data); await this.write(data)
      const current = new Map(data.accounts.map(account => [account.id, JSON.stringify(account)]))
      const change = { accounts: [...new Set([...previous.keys(), ...current.keys()])].filter(id => previous.get(id) !== current.get(id)), defaultPolicy: previousPolicy !== JSON.stringify(data.defaultLoginPolicy) }
      for (const listener of this.listeners) listener(change)
      return result
    })
    this.tail = next.catch(() => {})
    return next
  }
  async list(): Promise<HbsBrowserUserData> {
    await this.tail
    const data = await this.read()
    const unavailable = new Set<NonNullable<HbsBrowserUserData['unavailable']>[number]>(
      COLLECTIONS.filter(key => data.damaged[key].length > 0),
    )
    const defaultLoginPolicy = loginPolicy(data.defaultLoginPolicy, () => unavailable.add('defaultLoginPolicy'))
    const accounts = data.accounts.map(({ id, origin, site, alias, username, policy, updatedAt }) => ({
      id, origin, site, alias, username, updatedAt,
      ...(policy === undefined ? {} : { policy: loginPolicy(policy, () => unavailable.add('accounts')) }),
    }))
    return { accounts,
      cards: data.cards.map(({ id, name, holder, number, expiry, saveCvv, billingAddressId, updatedAt }) => ({ id, name, holder, last4: number.replace(/\s/gu, '').slice(-4), expiry, saveCvv, billingAddressId, updatedAt })),
      addresses: data.addresses.map(row => Object.fromEntries(['id', 'updatedAt', ...ADDRESS_KEYS].map(key => [key, row[key as keyof HbsBrowserAddress]])) as unknown as HbsBrowserAddress),
      defaultLoginPolicy, ...(unavailable.size ? { unavailable: [...unavailable] } : {}) }
  }
  async readEntry(kind: 'account' | 'card' | 'address', id: string): Promise<Account | Card | HbsBrowserAddress> {
    await this.tail
    const data = await this.read(), collection = kind === 'account' ? 'accounts' : kind === 'card' ? 'cards' : 'addresses'
    requireRows(data, collection, id)
    const row = data[collection].find(item => item.id === id)
    if (!row) throw new Error('browser_saved_data_not_found')
    return structuredClone('policy' in row ? { ...row, policy: loginPolicy(row.policy) } : row)
  }
  saveAccount(value: unknown): Promise<string> { return this.change(data => storeAccount(data, value)!) }
  importAccounts(values: readonly BrowserAccountInput[]) {
    return this.change(data => {
      const updated = new Set<string>()
      let skipped = 0
      const damaged = data.damaged.accounts
      if (damaged === 'unreadable') {
        return { count: 0, skipped: values.length }
      }
      const damagedKeys = new Set<string>()
      for (const { raw } of damaged) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const row = raw as Record<string, unknown>
        if (typeof row.username !== 'string') continue
        try {
          damagedKeys.add(`${browserAccountOrigin(row.origin)}\0${row.username}`)
        } catch {
          // Ignore malformed damaged origins that cannot match any canonical origin.
        }
      }
      const nextAccounts = [...data.accounts]
      const indexByKey = new Map<string, number | 'duplicate'>()
      for (let i = 0; i < nextAccounts.length; i++) {
        const key = `${nextAccounts[i].origin}\0${nextAccounts[i].username}`
        indexByKey.set(key, indexByKey.has(key) ? 'duplicate' : i)
      }
      for (const value of values) {
        try {
          const input = record(value)
          if (input.id !== undefined) {
            data.accounts = nextAccounts
            const id = storeAccount(data, value, true)
            nextAccounts.splice(0, nextAccounts.length, ...data.accounts)
            indexByKey.clear()
            for (let i = 0; i < nextAccounts.length; i++) {
              const rowKey = `${nextAccounts[i].origin}\0${nextAccounts[i].username}`
              indexByKey.set(rowKey, indexByKey.has(rowKey) ? 'duplicate' : i)
            }
            if (id) updated.add(id); else skipped++
            continue
          }
          const origin = browserAccountOrigin(input.origin)
          const site = text(input.site)
          const alias = text(input.alias)
          const username = text(input.username, true)
          const password = input.password === undefined ? undefined : text(input.password, false)
          const policy = input.policy === undefined ? undefined : readWebsiteLoginPolicy(input.policy)
          if (!password) {
            skipped++
            continue
          }
          const key = `${origin}\0${username}`
          const existing = indexByKey.get(key)
          if (damagedKeys.has(key) || existing === 'duplicate') {
            skipped++
            continue
          }
          const previous = existing === undefined ? undefined : nextAccounts[existing]
          if (previous?.password === password) {
            skipped++
            continue
          }
          const saved: Account = {
            ...previous,
            id: previous?.id ?? randomUUID(),
            origin,
            site: previous?.site || site || new URL(origin).hostname,
            alias: previous?.alias || alias || username,
            username,
            password,
            updatedAt: new Date().toISOString(),
            ...(policy ? { policy } : {}),
          }
          if (existing !== undefined) {
            nextAccounts[existing] = saved
          } else {
            indexByKey.set(key, nextAccounts.length)
            nextAccounts.push(saved)
          }
          updated.add(saved.id)
        } catch {
          skipped++
        }
      }
      data.accounts = nextAccounts
      return { count: updated.size, skipped }
    })
  }
  saveCard(value: unknown): Promise<string> {
    const input = record(value), id = input.id === undefined ? undefined : text(input.id, true)
    const name = text(input.name), holder = text(input.holder), expiry = text(input.expiry, true), billingAddressId = text(input.billingAddressId)
    if (typeof input.saveCvv !== 'boolean') throw new Error('browser_saved_card_invalid')
    const saveCvv = input.saveCvv
    const number = input.number === undefined ? undefined : text(input.number, true), cvv = input.cvv === undefined ? undefined : text(input.cvv)
    return this.change(data => {
      const damaged = requireRows(data, 'cards', id)
      const matches = (row: { number?: unknown }) => typeof row.number === 'string' && row.number.replace(/\s/gu, '') === number?.replace(/\s/gu, '')
      const previous = id ? data.cards.find(row => row.id === id) : number ? matchingRow(data.cards, matches, damaged, matches) : undefined
      if (id && !previous || !number && !previous?.number) throw new Error('browser_saved_card_number_required')
      if (billingAddressId && billingAddressId !== previous?.billingAddressId && !data.addresses.some(row => row.id === billingAddressId)) throw new Error('browser_billing_address_missing')
      const saved = { ...previous, id: previous?.id ?? randomUUID(), name: name || `银行卡 ···· ${(number ?? previous!.number).replace(/\s/gu, '').slice(-4)}`, holder, number: number ?? previous!.number, expiry, cvv: saveCvv ? cvv ?? previous?.cvv ?? '' : '', saveCvv, billingAddressId, updatedAt: new Date().toISOString() }
      data.cards = previous ? data.cards.map(row => row.id === previous.id ? saved : row) : [...data.cards, saved]
      return saved.id
    })
  }
  saveAddress(value: unknown): Promise<string> {
    const input = record(value), id = input.id === undefined ? undefined : text(input.id, true)
    const rawFields = Object.fromEntries(ADDRESS_KEYS.map(key => [key, text(input[key], false)])) as unknown as BrowserAddressInput
    const resolvedName = rawFields.name.trim() || rawFields.alias.trim()
    const resolvedAlias = rawFields.alias.trim() || resolvedName || rawFields.phone.trim()
    const hasContactOrLocation = Boolean(rawFields.line1.trim() || rawFields.phone.trim() || rawFields.email.trim())
    if (!resolvedAlias || !hasContactOrLocation) throw new Error('browser_saved_data_invalid')
    const fields: BrowserAddressInput = {
      ...rawFields,
      alias: resolvedAlias,
      name: resolvedName || resolvedAlias,
    }
    return this.change(data => {
      requireRows(data, 'addresses', id)
      const previous = id ? data.addresses.find(row => row.id === id) : undefined
      if (id && !previous) throw new Error('browser_saved_data_not_found')
      const saved = { ...previous, ...fields, id: id ?? randomUUID(), updatedAt: new Date().toISOString() }
      data.addresses = previous ? data.addresses.map(row => row.id === id ? saved : row) : [...data.addresses, saved]
      return saved.id
    })
  }
  async remove(kind: 'account' | 'card' | 'address', id: string): Promise<void> {
    await this.change(data => {
      const collection = kind === 'account' ? 'accounts' : kind === 'card' ? 'cards' : 'addresses'
      requireRows(data, collection, id)
      if (collection === 'accounts') data.accounts = data.accounts.filter(row => row.id !== id)
      else if (collection === 'cards') data.cards = data.cards.filter(row => row.id !== id)
      else data.addresses = data.addresses.filter(row => row.id !== id)
    })
  }
  async setDefaultPolicy(value: unknown): Promise<void> { const policy = readWebsiteLoginPolicy(value); await this.change(data => { data.defaultLoginPolicy = { ...policyFields(data.defaultLoginPolicy), ...policy } }) }
  async setAccountPolicy(id: string, value: unknown): Promise<void> { const policy = value === null ? null : readWebsiteLoginPolicy(value); await this.change(data => { requireRows(data, 'accounts', id); const row = data.accounts.find(row => row.id === id); if (!row) throw new Error('browser_saved_data_not_found'); if (policy) row.policy = { ...policyFields(row.policy), ...policy }; else delete row.policy }) }
}

function policyFields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const fields = value as Record<string, unknown>
  try { readWebsiteLoginPolicy(fields); return fields }
  catch {
    // Explicitly replacing a damaged policy keeps its unrelated future fields.
    return Object.fromEntries(Object.entries(fields).filter(([key]) => !['mode', 'origins', 'expiresAt', 'actors', 'workspaceIds', 'sessionIds'].includes(key)))
  }
}
