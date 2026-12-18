// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isOfficialOpenAIBillingEndpoint } from '@shared/providers/openaiBilling'
import { parseOpenAIWebBalanceObservation, type OpenAIWebBalanceObservation, type OpenAIWebBalanceRequest, type OpenAIWebBalanceState } from '@shared/providers/openaiBillingWeb'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { getProviderApiKeyEntries, loadConfig } from '../../config/config-store'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { replaceConfigDocumentAtomically } from '../../config/config-file-persistence'
import { OpenAIBillingWebBrowser } from './openai-billing-web-browser'
import type { DashboardBinding } from './dashboard-rate-types'
import type { ProviderQuotaReason } from '@shared/providers/providerQuota'

interface Key { id: string; identity: string }
interface RefreshPlan { nextAttemptAt: number; retryAt: number; failures: number; error?: string }
interface Connection { id: string; keyIdentity: string; organizationId?: string; projectId?: string; paused?: boolean; observation?: OpenAIWebBalanceObservation; refresh?: RefreshPlan }
interface Document { version: 1; connections: Record<string, unknown> }
interface Options {
  directory?: string; keys?: () => Key[]; now?: () => number; onChanged?: () => void
  browser?: Pick<OpenAIBillingWebBrowser, 'open' | 'refresh' | 'status' | 'close' | 'signOut' | 'stop'>
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
// Web pages are heavier than the Costs API. These intervals govern scheduling,
// not how long login, navigation or collection is allowed to take.
const REFRESH_INTERVAL = 15 * 60_000
const MANUAL_INTERVAL = 60_000
const needsInteraction = (error?: string) => ['openai_balance_sign_in_required', 'openai_balance_organization_changed', 'openai_balance_open_overview'].includes(error ?? '')
function decodeRefresh(value: unknown): RefreshPlan | undefined {
  if (value === undefined) return
  const row = record(value)
  const timestamp = (value: unknown): value is number => typeof value === 'number' && value >= 0 && Number.isFinite(new Date(value).getTime())
  if (!row || !timestamp(row.nextAttemptAt) || !timestamp(row.retryAt) || typeof row.failures !== 'number' || !Number.isSafeInteger(row.failures) || row.failures < 0
    || row.error !== undefined && typeof row.error !== 'string') throw new Error('openai_balance_store_unavailable')
  return { nextAttemptAt: row.nextAttemptAt, retryAt: row.retryAt, failures: row.failures, ...(typeof row.error === 'string' ? { error: row.error } : {}) }
}
function configuredKeys(): Key[] {
  const config = loadConfig(['providers']).providers.openai
  if (!config || config.authType === 'oauth') return []
  const endpoint = resolveProviderRouteBaseUrl('openai', config.baseUrl) ?? ''
  if (!isOfficialOpenAIBillingEndpoint(endpoint)) return []
  return getProviderApiKeyEntries(config).map(key => ({ id: key.id, identity: digest([key.id, key.apiKey, endpoint]) }))
}
function decodeConnection(value: unknown): Connection | undefined {
  if (value === undefined) return
  const row = record(value)
  if (!row || typeof row.id !== 'string' || !/^[a-f0-9-]{36}$/u.test(row.id) || typeof row.keyIdentity !== 'string'
    || row.organizationId !== undefined && (typeof row.organizationId !== 'string' || !/^org-[\w-]+$/u.test(row.organizationId))
    || row.paused !== undefined && typeof row.paused !== 'boolean') throw new Error('openai_balance_store_unavailable')
  return { id: row.id, keyIdentity: row.keyIdentity, ...(typeof row.organizationId === 'string' ? { organizationId: row.organizationId } : {}),
    ...(typeof row.projectId === 'string' && /^proj_[\w-]+$/u.test(row.projectId) ? { projectId: row.projectId } : {}),
    ...(typeof row.paused === 'boolean' ? { paused: row.paused } : {}), ...(row.observation === undefined ? {} : { observation: parseOpenAIWebBalanceObservation(row.observation) }), refresh: decodeRefresh(row.refresh),
  }
}

/** Web observations have their own identity and freshness, independent of Admin API costs. */
export class OpenAIBillingWebService {
  private readonly browser: NonNullable<Options['browser']>
  private readonly errors = new Map<string, string>()
  private readonly projectsToConfirm = new Set<string>()
  private readonly timer: ReturnType<typeof setInterval>
  private stopped = false
  constructor(private readonly options: Options = {}) {
    this.browser = options.browser ?? new OpenAIBillingWebBrowser(id => this.browserChanged(id), options.now)
    // This tick reads local metadata only; an eligible organization gets at most
    // one background navigation, even when several chat keys share its balance.
    this.timer = setInterval(() => { this.autoRefresh() }, 60_000)
    this.timer.unref?.()
  }
  private now() { return (this.options.now ?? Date.now)() }
  private get file() { return path.join(this.options.directory ?? path.join(resolveAppStorageBaseDir(), '.config'), 'openai-billing-web.json') }
  private key(keyId: string) {
    const key = (this.options.keys ?? configuredKeys)().find(key => key.id === keyId)
    if (!key) throw new Error('openai_balance_key_changed')
    return key
  }
  private read(): Document {
    let value: unknown
    try { value = JSON.parse(fs.readFileSync(this.file, 'utf8')) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, connections: {} }; throw new Error('openai_balance_store_unavailable') }
    const document = record(value), connections = record(document?.connections)
    if (document?.version !== 1 || !connections) throw new Error('openai_balance_store_unavailable')
    return { ...document, version: 1, connections }
  }
  private connection(document: Document, keyId: string) { return decodeConnection(Object.hasOwn(document.connections, keyId) ? document.connections[keyId] : undefined) }
  private save(keyId: string, update: (value: Connection | undefined) => Connection) {
    if (this.stopped) throw new Error('openai_balance_closed')
    const document = this.read(), raw = document.connections[keyId], next = update(this.connection(document, keyId))
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    replaceConfigDocumentAtomically(this.file, JSON.stringify({ ...document, connections: { ...document.connections, [keyId]: { ...record(raw), ...next } } }, null, 2))
  }
  private revision(key: Key, connection?: Connection) { return digest([key.identity, connection?.id, connection?.keyIdentity, connection?.organizationId, connection?.paused]) }
  private activeConnections() {
    const document = this.read()
    return (this.options.keys ?? configuredKeys)().flatMap(key => {
      try {
        const connection = this.connection(document, key.id)
        return connection && connection.keyIdentity === key.identity && connection.organizationId && !connection.paused ? [{ key, connection }] : []
      } catch { return [] }
    })
  }
  private plan(connection: Connection): RefreshPlan {
    return connection.refresh ?? { nextAttemptAt: (connection.observation?.observedAt ?? 0) + REFRESH_INTERVAL, retryAt: 0, failures: 0 }
  }
  private group(connection: Connection) {
    return this.activeConnections().filter(row => row.connection.id === connection.id || connection.organizationId && row.connection.organizationId === connection.organizationId)
  }
  dashboardBinding(keyId: string): DashboardBinding | undefined {
    if (this.stopped) return
    const key = this.key(keyId), document = this.read(), c = this.connection(document, keyId)
    if (!c?.organizationId || c.keyIdentity !== key.identity || c.paused || this.errors.has(c.id) || needsInteraction(c.refresh?.error)) return
    let projectId = c.projectId
    if (!projectId && c.observation?.organizationId === c.organizationId) {
      // Old versions copied the whole credit observation between keys in the same org.
      // A legacy singleton owns its own snapshot. For siblings confirm in their own partition.
      const shared = Object.entries(document.connections).some(([id, row]) => id !== keyId && record(row)?.organizationId === c.organizationId)
      if (!shared && record(document.connections[keyId])?.projectId === undefined) projectId = c.observation.projectId
      else if (!this.projectsToConfirm.has(keyId)) {
        this.projectsToConfirm.add(keyId)
        queueMicrotask(() => this.autoRefresh())
      }
    }
    return projectId ? { connectionId: c.id, organizationId: c.organizationId, projectId } : undefined
  }
  private autoRefresh() {
    if (this.stopped) return
    try {
      const rows = this.activeConnections().sort((a, b) => Number(this.projectsToConfirm.has(b.key.id)) - Number(this.projectsToConfirm.has(a.key.id))
        || this.plan(a.connection).nextAttemptAt - this.plan(b.connection).nextAttemptAt)
      // Stagger starts across organizations. A slow page only holds its own
      // organization, never the independent connections behind it in the queue.
      for (const { key, connection } of rows) {
        if (needsInteraction(this.plan(connection).error) || this.errors.has(connection.id)) continue
        const confirmProject = this.projectsToConfirm.has(key.id)
        if (this.group(connection).some(row => {
          const state = this.browser.status(row.connection.id)
          const plan = this.plan(row.connection)
          return state.reading || state.visible || (confirmProject && !plan.error ? plan.retryAt : plan.nextAttemptAt) > this.now()
        })) continue
        void this.refresh(key, connection, !confirmProject).catch(() => { /* Preserve an unreadable record; other organizations can still refresh. */ })
        break
      }
    } catch { /* A damaged store or configuration must not disrupt other services. */ }
  }
  private async refresh(key: Key, connection: Connection, automatic = false) {
    if (this.stopped) return
    const group = this.group(connection), now = this.now(), plan = this.plan(connection)
    if ([connection, ...group.map(row => row.connection)].some(row => this.browser.status(row.id).reading || this.plan(row).retryAt > now)) return
    if (automatic && (needsInteraction(plan.error) || plan.nextAttemptAt > now)) return
    this.save(key.id, current => {
      if (!current || this.revision(this.key(key.id), current) !== this.revision(key, connection)) throw new Error('openai_balance_settings_changed')
      return { ...current, paused: false, refresh: { nextAttemptAt: now + REFRESH_INTERVAL, retryAt: now + MANUAL_INTERVAL, failures: plan.failures } }
    })
    this.errors.delete(connection.id)
    try { await this.browser.refresh(connection.id, connection.organizationId) }
    catch { this.recordFailure(key.id, connection.id, 'openai_balance_page_unavailable') }
  }
  private recordFailure(keyId: string, id: string, error: string, retryAt = 0) {
    this.save(keyId, current => {
      if (!current || current.id !== id || current.paused) throw new Error('openai_balance_settings_changed')
      const plan = this.plan(current), failures = plan.error ? plan.failures : plan.failures + 1
      const nextAttemptAt = Math.max(plan.error ? plan.nextAttemptAt : this.now() + Math.min(REFRESH_INTERVAL * 2 ** Math.min(failures, 3), 2 * 60 * 60_000), retryAt)
      return { ...current, refresh: { failures, nextAttemptAt, retryAt: error === 'openai_balance_rate_limited' ? nextAttemptAt : Math.max(plan.retryAt, this.now() + MANUAL_INTERVAL), error } }
    })
    if (error === 'openai_balance_rate_limited') {
      const failed = this.connection(this.read(), keyId)!, plan = this.plan(failed)
      // Retain the organization's cooldown on each active association, so
      // disconnecting one local key cannot make its siblings retry early.
      for (const { key } of this.group(failed)) {
        if (key.id === keyId) continue
        this.save(key.id, current => {
          const previous = this.plan(current!)
          return { ...current!, refresh: {
            nextAttemptAt: Math.max(previous.nextAttemptAt, plan.nextAttemptAt), retryAt: Math.max(previous.retryAt, plan.retryAt),
            failures: Math.max(previous.failures, plan.failures), error: needsInteraction(previous.error) ? previous.error : error,
          } }
        })
      }
    }
  }
  snapshot(keyId: string): OpenAIWebBalanceState {
    const key = this.key(keyId)
    try {
      const connection = this.connection(this.read(), keyId), state = connection ? this.browser.status(connection.id) : undefined
      const matches = connection?.keyIdentity === key.identity, bound = matches && connection.organizationId
      const observation = connection?.observation
      const plan = connection ? this.plan(connection) : undefined
      const group = connection ? this.group(connection) : []
      const sharedLimit = group.find(row => row.connection.refresh?.error === 'openai_balance_rate_limited' && this.plan(row.connection).retryAt > this.now())
      const error = connection && !matches ? 'openai_balance_key_changed' : connection && !connection.paused ? this.errors.get(connection.id) ?? plan?.error ?? sharedLimit?.connection.refresh?.error : undefined
      const retryAt = group.reduce((time, row) => Math.max(time, this.plan(row.connection).retryAt), plan?.retryAt ?? 0)
      return { keyId, revision: this.revision(key, connection), connected: Boolean(bound && !connection?.paused), paused: connection?.paused === true,
        reading: !connection?.paused && state?.reading === true,
        ...(state?.diagnostic ? { diagnostic: state.diagnostic } : {}),
        error,
        ...(bound && !connection.paused && !needsInteraction(error) ? { nextRefreshAt: group.reduce((time, row) => Math.max(time, this.plan(row.connection).nextAttemptAt), plan!.nextAttemptAt) } : {}),
        ...(retryAt > this.now() ? { refreshAvailableAt: retryAt } : {}),
        ...(bound && observation?.organizationId === bound ? { observation } : matches && observation && !bound ? { candidate: observation } : {}),
      }
    } catch { return { keyId, revision: 'unavailable', connected: false, paused: false, reading: false, error: 'openai_balance_store_unavailable' } }
  }
  async command(request: OpenAIWebBalanceRequest): Promise<OpenAIWebBalanceState> {
    if (request.action === 'read') return this.snapshot(request.keyId)
    const key = this.key(request.keyId)
    let connection = this.connection(this.read(), key.id)
    if (request.revision !== this.revision(key, connection)) throw new Error('openai_balance_settings_changed')
    if (request.action === 'open') {
      if (connection?.keyIdentity === key.identity && [connection, ...this.group(connection).map(row => row.connection)].some(row => this.plan(row).error === 'openai_balance_rate_limited' && this.plan(row).retryAt > this.now())) return this.snapshot(key.id)
      const previous = connection
      connection = { ...connection, id: connection?.id ?? randomUUID(), keyIdentity: key.identity, paused: false,
        ...(connection?.keyIdentity !== key.identity ? { organizationId: undefined, projectId: undefined, observation: undefined, refresh: undefined } : {}),
      }
      this.save(key.id, () => connection!)
      this.errors.delete(connection.id)
      if (previous && previous.keyIdentity !== key.identity) this.browser.close(previous.id)
      await this.browser.open(connection.id, connection.organizationId)
    } else {
      if (!connection || connection.keyIdentity !== key.identity) throw new Error('openai_balance_key_changed')
      const owned = connection
      if (request.action === 'bind') {
        const status = this.browser.status(owned.id)
        if (!owned.observation || owned.observation.organizationId !== request.organizationId || status.reading || status.error || owned.refresh?.error || this.errors.has(owned.id)) throw new Error('openai_balance_organization_changed')
        this.save(key.id, () => ({ ...owned, organizationId: request.organizationId, projectId: owned.observation!.projectId, paused: false }))
      } else if (request.action === 'refresh') {
        await this.refresh(key, owned)
      } else {
        this.save(key.id, () => ({ ...owned, paused: true })); this.errors.delete(owned.id); this.projectsToConfirm.delete(key.id)
        if (request.action === 'sign_out') await this.browser.signOut(owned.id)
        else this.browser.close(owned.id)
      }
    }
    this.options.onChanged?.()
    return this.snapshot(key.id)
  }
  private browserChanged(id: string) {
    if (this.stopped) return
    try {
      const document = this.read()
      for (const keyId of Object.keys(document.connections)) {
        let connection: Connection | undefined
        try { connection = this.connection(document, keyId) } catch { continue }
        if (!connection || connection.id !== id || connection.paused) continue
        let key: Key
        try { key = this.key(keyId) } catch { this.browser.close(id); this.errors.set(id, 'openai_balance_key_changed'); break }
        const state = this.browser.status(id)
        if (key.identity !== connection.keyIdentity) { this.browser.close(id); this.errors.set(id, 'openai_balance_key_changed'); break }
        if (state.observation && !state.error && !state.reading) {
          const observation = parseOpenAIWebBalanceObservation(state.observation)
          if (connection.organizationId && observation.organizationId !== connection.organizationId) { this.recordFailure(keyId, id, 'openai_balance_organization_changed'); break }
          if (observation.observedAt <= (connection.observation?.observedAt ?? -1) && connection.projectId === observation.projectId) break
          this.save(keyId, current => {
            if (!current || current.id !== id || current.paused || current.keyIdentity !== key.identity) throw new Error('openai_balance_settings_changed')
            return { ...current, projectId: observation.projectId, observation, refresh: { failures: 0, nextAttemptAt: observation.observedAt + REFRESH_INTERVAL, retryAt: observation.observedAt + MANUAL_INTERVAL } }
          })
          this.errors.delete(id)
          this.projectsToConfirm.delete(keyId)
          // Credit belongs to the organization. Share a verified observation only
          // with active keys explicitly bound to that same organization.
          for (const other of this.group(connection)) {
            if (other.key.id === keyId || needsInteraction(this.plan(other.connection).error) || (other.connection.observation?.observedAt ?? 0) >= observation.observedAt) continue
            this.save(other.key.id, current => ({ ...current!, observation, refresh: { failures: 0, nextAttemptAt: observation.observedAt + REFRESH_INTERVAL, retryAt: observation.observedAt + MANUAL_INTERVAL } }))
          }
        } else if (!state.reading && state.error) {
          this.recordFailure(keyId, id, state.error, state.retryAt)
        }
        break
      }
    } catch { this.errors.set(id, 'openai_balance_store_unavailable') }
    this.options.onChanged?.()
  }
  quotaSources() {
    return (this.options.keys ?? configuredKeys)().flatMap(key => {
      let state: OpenAIWebBalanceState
      try { state = this.snapshot(key.id) } catch { return [] }
      const observation = state.observation
      if (!observation) return []
      const staleReason: ProviderQuotaReason | undefined = state.paused ? 'openai_balance_paused'
        : state.error === 'openai_balance_organization_changed' ? 'openai_balance_organization_changed'
        : state.error === 'openai_balance_sign_in_required' ? 'openai_balance_sign_in_required'
        : state.error ? 'openai_balance_unavailable' : undefined
      const measured = { reading: { balances: [{ id: 'openai_credit', currency: observation.currency, amount: observation.amount }], windows: [], sourceLabel: 'OpenAI Platform' }, observedAt: observation.observedAt, staleReason }
      return [{ provider: 'openai', id: `openai:web:${key.id}`, credentialIds: [key.id], source: 'openai_web' as const,
        name: observation.organizationName ?? observation.organizationId, identity: digest([state.revision, staleReason]), seedObservation: measured,
        // This source projects an already observed page; it never starts a network read.
        query: async () => measured,
      }]
    })
  }
  stop() { this.stopped = true; clearInterval(this.timer); this.browser.stop() }
}
