// SPDX-License-Identifier: MPL-2.0
import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { googleBillingAccountId, googleBillingUrl, isValidGoogleBillingProjectId, parseGoogleBillingCapture, type GoogleBillingObservation, type GoogleBillingRequest, type GoogleBillingState, type GoogleBillingTransport } from '@shared/providers/googleBilling'
import type { ProviderQuotaReading, ProviderQuotaReason } from '@shared/providers/providerQuota'
import { loadConfig, getProviderApiKeyEntries } from '../../config/config-store'
import { replaceConfigDocumentAtomically } from '../../config/config-file-persistence'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { GoogleBillingBrowser } from './google-billing-browser'
import { ProviderQuotaError } from './provider-quota-adapters'

interface Key { id: string; name: string; identity: string }
interface Connection { id: string; kind: GoogleBillingTransport; name: string; tokenHash?: string; disabled?: boolean }
interface Binding { keyId: string; keyIdentity: string; accountId: string; connectionId: string; projectId?: string }
interface Document { version: 3; port?: number; connections: Connection[]; observations: GoogleBillingObservation[]; bindings: Binding[] }
interface Options {
  directory?: string
  assetsDirectory?: string
  keys?: () => Key[]
  now?: () => number
  browser?: Pick<GoogleBillingBrowser, 'open' | 'capture' | 'status' | 'close' | 'signOut' | 'stop'>
  onChanged?: () => void
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const empty = (): Document => ({ version: 3, connections: [], observations: [], bindings: [] })
const code = (error: unknown) => error instanceof Error && /^google_billing_[a-z_]+$/u.test(error.message) ? error.message : 'google_billing_unavailable'
function configuredKeys(): Key[] {
  const config = loadConfig(['providers']).providers.google
  if (!config) return []
  return getProviderApiKeyEntries(config).filter(key => key.enabled !== false).map(key => ({ id: key.id, name: key.name, identity: digest(`${key.id}\0${key.apiKey}\0${config.baseUrl ?? ''}`) }))
}
function decodeDocument(raw: unknown): Document {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('google_billing_store_invalid')
  const value = raw as Record<string, unknown>
  if (value.version !== 1 && value.version !== 2 && value.version !== 3 || Object.keys(value).some(key => value[key] !== undefined && !['version', 'port', 'connections', 'observations', 'bindings'].includes(key))) throw new Error('google_billing_store_version_unsupported')
  if (!Array.isArray(value.connections) || !Array.isArray(value.observations) || !Array.isArray(value.bindings)) throw new Error('google_billing_store_invalid')
  if (value.port !== undefined && value.port !== null && (!Number.isInteger(value.port) || Number(value.port) < 1 || Number(value.port) > 65535)) throw new Error('google_billing_store_invalid')
  for (const item of value.connections) {
    if (!item || typeof item !== 'object' || Object.keys(item).some(key => (item as Record<string, unknown>)[key] !== undefined && !['id', 'kind', 'name', 'tokenHash', ...(value.version !== 1 ? ['disabled'] : [])].includes(key)) || !/^[a-f\d-]{36}$/u.test(item.id) || !['embedded', 'extension'].includes(item.kind) || typeof item.name !== 'string' || item.kind === 'extension' && !/^[a-f\d]{64}$/u.test(item.tokenHash) || item.disabled !== undefined && item.disabled !== null && typeof item.disabled !== 'boolean') throw new Error('google_billing_store_invalid')
  }
  for (const item of value.observations) {
    if (!item || typeof item !== 'object' || Object.keys(item).some(key => (item as Record<string, unknown>)[key] !== undefined && !['accountId', 'projectId', 'currency', 'amount', 'observedAt', 'connectionId'].includes(key))) throw new Error('google_billing_store_invalid')
    googleBillingAccountId(item.accountId)
    if (typeof item.currency !== 'string' || !/^[A-Z]{3}$/u.test(item.currency) || typeof item.amount !== 'string' || !/^-?\d+(?:\.\d+)?$/u.test(item.amount) || !Number.isFinite(item.observedAt) || typeof item.connectionId !== 'string' || item.projectId !== undefined && item.projectId !== null && (typeof item.projectId !== 'string' || !isValidGoogleBillingProjectId(item.projectId))) throw new Error('google_billing_store_invalid')
  }
  for (const item of value.bindings) {
    if (!item || typeof item !== 'object' || Object.keys(item).some(key => (item as Record<string, unknown>)[key] !== undefined && !['keyId', 'keyIdentity', 'accountId', 'connectionId', ...(value.version === 3 ? ['projectId'] : [])].includes(key)) || !['keyId', 'keyIdentity', 'connectionId'].every(key => typeof item[key] === 'string' && item[key])
      || item.projectId !== undefined && (typeof item.projectId !== 'string' || !isValidGoogleBillingProjectId(item.projectId))) throw new Error('google_billing_store_invalid')
    googleBillingAccountId(item.accountId)
  }
  const doc = { ...value, version: 3 } as unknown as Document
  if (value.version !== 3) {
    for (const binding of doc.bindings) {
      const observed = doc.observations.filter(o => o.accountId === binding.accountId)
      const scoped = observed.find(o => o.connectionId === binding.connectionId)
      if (scoped?.projectId && observed.every(o => o.projectId === scoped.projectId)
        && doc.bindings.filter(b => b.accountId === binding.accountId).length === 1) binding.projectId = scoped.projectId
    }
  }
  return doc
}

/** The built-in browser owns live reads; historical observations and key ownership survive disconnection. */
export class GoogleBillingService {
  private document = empty()
  private raw: string | undefined
  private storeError?: string
  private stopped = false
  private readonly directory: string
  private readonly file: string
  private readonly assetsDirectory: string
  private readonly keys: () => Key[]
  private readonly now: () => number
  private readonly browser: NonNullable<Options['browser']>
  private readonly errors = new Map<string, string>()
  private readonly reconnecting = new Set<string>()
  private readonly lifecycle = new Map<string, number>()
  private readonly embeddedReady = new Set<string>()
  private readonly embeddedReads = new Map<string, Promise<void>>()
  private readonly flights = new Map<string, Promise<{ reading: ProviderQuotaReading; observedAt: number; staleReason?: ProviderQuotaReason }>>()
  constructor(private readonly options: Options = {}) {
    this.directory = options.directory ?? path.join(resolveAppStorageBaseDir(), '.config')
    this.file = path.join(this.directory, 'google-billing.json')
    this.assetsDirectory = options.assetsDirectory ?? path.join(app.getAppPath(), app.isPackaged ? 'dist' : 'public', 'google-billing')
    this.keys = options.keys ?? configuredKeys; this.now = options.now ?? Date.now
    try { this.raw = fs.readFileSync(this.file, 'utf8'); this.document = decodeDocument(JSON.parse(this.raw) as unknown) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.storeError = error instanceof SyntaxError ? 'google_billing_store_invalid' : code(error) }
    this.browser = options.browser ?? new GoogleBillingBrowser(() => fs.readFileSync(path.join(this.assetsDirectory, 'collector.js'), 'utf8'), id => this.embeddedPageReady(id))
  }

  private assertWritable() { if (this.storeError) throw new Error(this.storeError); if (this.stopped) throw new Error('google_billing_closed') }
  private save(next: Document) {
    this.assertWritable()
    let current: string | undefined
    try { current = fs.readFileSync(this.file, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('google_billing_store_invalid') }
    if (current !== this.raw) throw new Error('google_billing_store_changed')
    fs.mkdirSync(this.directory, { recursive: true })
    const raw = JSON.stringify(next, null, 2)
    replaceConfigDocumentAtomically(this.file, raw)
    this.document = next; this.raw = raw
    this.options.onChanged?.()
  }
  snapshot(): GoogleBillingState {
    const keys = this.keys(), accounts = [...new Set(this.document.observations.map(observation => observation.accountId))]
    return {
      connections: this.document.connections.map(connection => {
        const browser = connection.kind === 'embedded' ? this.browser.status(connection.id) : {}
        return { id: connection.id, name: connection.name, kind: connection.kind, connected: connection.kind === 'embedded' && !connection.disabled && this.embeddedReady.has(connection.id) && !browser.error, paused: connection.disabled === true, reconnectRequired: connection.kind === 'extension', error: browser.error ?? this.errors.get(connection.id), ...(browser.diagnostic ? { diagnostic: browser.diagnostic } : {}) }
      }),
      accounts: accounts.map(id => ({ id, observations: this.document.observations.filter(observation => observation.accountId === id).map(observation => ({ ...observation })) })),
      keys: keys.map(key => { const binding = this.document.bindings.find(binding => binding.keyId === key.id && binding.keyIdentity === key.identity); return { id: key.id, name: key.name, ...(binding ? { accountId: binding.accountId, preferredConnectionId: binding.connectionId, projectId: binding.projectId } : {}) } }),
      ...(this.storeError ? { error: this.storeError } : {}),
    }
  }

  async command(request: GoogleBillingRequest): Promise<GoogleBillingState> {
    try {
      if (request.action === 'read') return this.snapshot()
      this.assertWritable()
      if (request.action === 'create_embedded') {
        const id = randomUUID()
        this.save({ ...this.document, connections: [...this.document.connections, { id, kind: 'embedded', name: `Google 账号 ${this.document.connections.length + 1}` }] })
        try { await this.browser.open(id) } catch (error) { this.errors.set(id, code(error)); throw error }
      } else if (request.action === 'bind') {
        const observation = this.document.observations.find(item => item.accountId === request.accountId && item.connectionId === request.connectionId)
        if (!observation || request.projectId !== undefined && request.projectId !== observation.projectId || !this.snapshot().connections.some(connection => connection.id === request.connectionId && connection.connected)) throw new Error('google_billing_account_unobserved')
        const keys = this.keys(), selected = request.keyIds.map(id => keys.find(key => key.id === id))
        if (selected.some(key => !key)) throw new Error('google_billing_key_changed')
        const bindings = this.document.bindings.filter(binding => !request.keyIds.includes(binding.keyId)).map(binding =>
          binding.accountId === request.accountId && (!binding.projectId || binding.projectId === observation.projectId)
            ? { ...binding, connectionId: request.connectionId } : binding)
        for (const key of selected) if (key) bindings.push({ keyId: key.id, keyIdentity: key.identity, accountId: request.accountId, connectionId: request.connectionId, projectId: observation.projectId })
        this.save({ ...this.document, bindings })
      } else if (request.action === 'unbind') this.save({ ...this.document, bindings: this.document.bindings.filter(binding => binding.keyId !== request.keyId) })
      else {
        const connection = this.document.connections.find(connection => connection.id === request.connectionId)
        if (!connection) throw new Error('google_billing_connection_missing')
        if (request.action === 'capture') await this.capture(connection, request.accountId)
        else if (request.action === 'open_embedded' || request.action === 'reconnect') {
          if (request.action === 'open_embedded' && connection.kind !== 'embedded') throw new Error('google_billing_input_invalid')
          this.lifecycle.set(connection.id, (this.lifecycle.get(connection.id) ?? 0) + 1)
          this.embeddedReads.delete(connection.id)
          this.errors.delete(connection.id)
          if (connection.kind === 'extension') this.reconnecting.add(connection.id)
          if (connection.disabled) this.save({ ...this.document, connections: this.document.connections.map(item => item.id === connection.id ? { ...item, disabled: false } : item) })
          const previous = this.document.observations.filter(item => item.connectionId === connection.id).at(-1)
          const accountId = request.accountId ?? previous?.accountId
          await this.browser.open(connection.id, true, accountId, previous && previous.accountId === accountId ? previous.projectId : undefined)
        } else {
          if (request.action === 'sign_out' && connection.kind !== 'embedded') throw new Error('google_billing_input_invalid')
          // Stop reads before awaiting logout; balances, account ownership and cookies have separate lifecycles.
          this.save({ ...this.document, connections: this.document.connections.map(item => item.id === connection.id ? { ...item, disabled: true } : item) })
          this.lifecycle.set(connection.id, (this.lifecycle.get(connection.id) ?? 0) + 1)
          this.embeddedReads.delete(connection.id)
          this.reconnecting.delete(connection.id); this.embeddedReady.delete(connection.id); this.errors.delete(connection.id)
          if (request.action === 'sign_out') await this.browser.signOut(connection.id)
          else this.browser.close(connection.id)
        }
      }
      return this.snapshot()
    } catch (error) { return { ...this.snapshot(), error: code(error) } }
  }

  private embeddedPageReady(id: string): void {
    const connection = this.document.connections.find(item => item.id === id && !item.disabled && (item.kind === 'embedded' || this.reconnecting.has(id)))
    if (!connection || this.stopped || this.embeddedReads.has(id)) return
    // Observe the loaded page; reloading here would interrupt the user and recursively trigger this callback.
    const read = this.capture(connection, undefined, undefined, false).then(() => {}, () => {})
    this.embeddedReads.set(id, read)
    void read.then(() => { if (this.embeddedReads.get(id) === read) this.embeddedReads.delete(id) })
  }

  private async capture(connection: Connection, accountId?: string, projectId?: string, refresh = true): Promise<GoogleBillingObservation[]> {
    const epoch = this.lifecycle.get(connection.id) ?? 0
    try {
      if (connection.disabled) throw new Error('google_billing_paused')
      if (connection.kind === 'extension' && !this.reconnecting.has(connection.id)) throw new Error('google_billing_reconnect_required')
      const result = await this.browser.capture(connection.id, accountId, projectId, refresh)
      const observations = [{ ...parseGoogleBillingCapture(result), connectionId: connection.id, observedAt: this.now() }]
      if (accountId && observations.some(observation => observation.accountId !== accountId)) throw new Error('google_billing_account_mismatch')
      if (this.stopped || (this.lifecycle.get(connection.id) ?? 0) !== epoch || !this.document.connections.some(item => item.id === connection.id && !item.disabled)) throw new Error('google_billing_connection_missing')
      const priorAccounts = new Set([
        ...this.document.observations.filter(item => item.connectionId === connection.id).map(item => item.accountId),
        ...this.document.bindings.filter(item => item.connectionId === connection.id).map(item => item.accountId),
      ])
      if (connection.kind === 'extension' && priorAccounts.size && observations.some(observation => !priorAccounts.has(observation.accountId))) throw new Error('google_billing_account_mismatch')
      const ids = new Set(observations.map(observation => observation.accountId))
      const unique = [...new Map(observations.map(observation => [observation.accountId, observation])).values()]
      // A verified matching account can recover legacy key associations, never a different account's bindings.
      const bindings = this.document.bindings.map(binding => {
        const source = this.document.connections.find(item => item.id === binding.connectionId)
        return ids.has(binding.accountId) && (!source || source.kind === 'extension') ? { ...binding, connectionId: connection.id } : binding
      })
      this.save({ ...this.document, bindings,
        connections: this.document.connections.map(item => item.id === connection.id ? { ...item, kind: 'embedded', ...(item.name === 'Edge / Chrome' ? { name: 'Google 账号' } : {}) } : item),
        observations: [...this.document.observations.filter(observation => observation.connectionId !== connection.id || !ids.has(observation.accountId)), ...unique] })
      this.reconnecting.delete(connection.id); this.errors.delete(connection.id); this.embeddedReady.add(connection.id)
      return unique
    } catch (error) {
      if (!this.stopped && (this.lifecycle.get(connection.id) ?? 0) === epoch) {
        const reason = code(error), changed = this.errors.get(connection.id) !== reason
        this.errors.set(connection.id, reason); this.embeddedReady.delete(connection.id)
        if (changed) this.options.onChanged?.()
      }
      throw error
    }
  }

  dashboardBinding(keyId: string) {
    if (this.storeError || this.stopped) return
    const key = this.keys().find(item => item.id === keyId)
    const binding = key && this.document.bindings.find(item => item.keyId === keyId && item.keyIdentity === key.identity)
    if (!binding?.projectId || !this.document.connections.some(c => c.id === binding.connectionId && c.kind === 'embedded' && !c.disabled)) return
    return { organizationId: binding.accountId, projectId: binding.projectId, connectionId: binding.connectionId }
  }
  private latestObservation(accountId: string): GoogleBillingObservation | undefined {
    return this.document.observations.filter(item => item.accountId === accountId).reverse().sort((a, b) => b.observedAt - a.observedAt)[0]
  }
  private quotaObservation(observation: GoogleBillingObservation) {
    const connection = this.document.connections.find(item => item.id === observation.connectionId)
    const reading: ProviderQuotaReading = { balances: [{ id: 'prepaid', currency: observation.currency, amount: observation.amount }], windows: [], sourceLabel: connection?.name }
    const staleReason: ProviderQuotaReason | undefined = connection?.kind === 'extension' ? 'google_billing_reconnect_required'
      : connection?.disabled ? 'google_billing_paused' : !connection || this.errors.has(observation.connectionId) ? 'google_billing_unavailable' : undefined
    return { reading, observedAt: observation.observedAt, ...(staleReason ? { staleReason } : {}) }
  }
  quotaSources() {
    const keys = this.keys(), bindings = this.document.bindings.filter(binding => keys.some(key => key.id === binding.keyId && key.identity === binding.keyIdentity))
    const accountIds = [...new Set(bindings.map(binding => binding.accountId))]
    const sources = accountIds.map(accountId => {
      const members = bindings.filter(binding => binding.accountId === accountId)
      const observation = this.latestObservation(accountId)
      return { id: `google:billing:${accountId}`, provider: 'google', name: accountIds.length > 1 ? `Gemini · ${accountId}` : 'Gemini API', source: 'google_web' as const,
        credentialIds: [...new Set(members.map(binding => binding.keyId))],
        // Ownership stays stable when a new page capture updates only the reading.
        identity: digest(JSON.stringify(members)), billingUrl: googleBillingUrl(accountId),
        ...(observation ? { seedObservation: this.quotaObservation(observation) } : {}),
        query: () => this.readAccount(accountId, members.at(-1)!.connectionId),
      }
    })
    return sources
  }
  hasUnboundKeys(): boolean { return this.keys().some(key => !this.document.bindings.some(binding => binding.keyId === key.id && binding.keyIdentity === key.identity)) }
  private async readAccount(accountId: string, preferred: string) {
    const existing = this.flights.get(accountId)
    if (existing) return existing
    const flight = (async () => {
      const previous = this.latestObservation(accountId)
      const candidates = this.document.connections.filter(connection => connection.kind === 'embedded' && !connection.disabled && (connection.id === preferred || this.document.observations.some(item => item.accountId === accountId && item.connectionId === connection.id))).sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred))
      let failure = 'google_billing_connection_missing'
      for (const connection of candidates) {
        try {
          const observation = (await this.capture(connection, accountId, previous?.projectId))[0]
          return this.quotaObservation(observation)
        } catch (error) { failure = code(error) }
      }
      if (previous) { const retained = this.quotaObservation(previous); return { ...retained, staleReason: retained.staleReason ?? 'google_billing_unavailable' as const } }
      throw new ProviderQuotaError(failure === 'google_billing_sign_in_required' ? 'google_billing_sign_in_required' : 'google_billing_unavailable')
    })()
    this.flights.set(accountId, flight)
    try { return await flight } finally { this.flights.delete(accountId) }
  }
  stop(): void { this.stopped = true; this.browser.stop() }
}
