// SPDX-License-Identifier: MPL-2.0
import { oauthOwner } from '@shared/providers/providerOAuth'
import { net } from 'electron'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { ProviderQuotaChannel, ProviderQuotaReadInput, ProviderQuotaReading, ProviderQuotaReason, ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import type { GoogleBillingService } from './google-billing-service'
import { loadConfig, getProviderApiKeyEntries } from '../../config/config-store'
import { loadProviderOAuthCredentials, listProviderOAuthCredentials } from '../auth/provider-auth-store'
import { createOpenAICodexOAuthFetch } from '../auth/openai-codex-oauth-fetch'
import { createXaiOAuthFetch } from '../auth/xai-oauth-fetch'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { bailianTokenPlanQuotaGroup } from '@shared/providers/capabilities/qwen'
import { readClaudeQuota, readClaudeQuotaCredentials, refreshClaudeQuotaCredentials } from './claude-subscription-usage'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { ProviderQuotaError, readCodexQuota, readDeepSeekQuota, readGrokQuota } from './provider-quota-adapters'
import { OpenAIBillingService } from './openai-billing-service'
import type { OpenAIBillingWebService } from './openai-billing-web-service'

interface QuotaObservation { reading: ProviderQuotaReading; observedAt: number; staleReason?: ProviderQuotaReason }
interface QuotaSource {
  id: string
  identity: string
  provider: string
  name: string
  credentialIds?: string[]
  source: ProviderQuotaChannel['source']
  billingUrl?: string
  recovery?: ProviderQuotaChannel['recovery']
  refreshIntervalMs?: number
  rateLimitKey?: string
  /** A separately captured Host observation; never part of the credential identity. */
  seedObservation?: QuotaObservation
  query: (signal?: AbortSignal) => Promise<ProviderQuotaReading | QuotaObservation>
}
interface QuotaEntry { provider: string; identity: string; controller: AbortController; result?: ProviderQuotaChannel; flight?: Promise<ProviderQuotaChannel> }
const REFRESH_MS = 60_000
const digest = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex')
const unavailable = (error: ProviderQuotaError) => async (): Promise<ProviderQuotaReading> => { throw error }
const claudeEnvironment = () => ({ ...process.env })
const refreshConfiguredClaude = () => refreshClaudeQuotaCredentials(claudeEnvironment(), path.join(resolveAppStorageBaseDir(), '.cache', 'quota-probes', 'claude'))

function officialOrigin(value: string | undefined, origin: string): boolean {
  try { const url = new URL(value ?? ''); return url.origin === origin && !url.username && !url.password } catch { return false }
}
function grokSubject(token: string): string | undefined {
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString())
    const subject = claims && typeof claims === 'object' ? (claims as Record<string, unknown>).sub : undefined
    return typeof subject === 'string' ? subject : undefined
  } catch { return undefined }
}

function configuredSources(googleBilling: Pick<GoogleBillingService, 'quotaSources'> | undefined, openaiBilling: OpenAIBillingService, now: number, openaiBalance?: Pick<OpenAIBillingWebService, 'quotaSources'>, selectedProvider?: string): QuotaSource[] {
  const transport = net.fetch.bind(net) as typeof fetch
  const sources: QuotaSource[] = []
  for (const [provider, config] of Object.entries(loadConfig(['providers']).providers)) {
    if (selectedProvider !== undefined && selectedProvider !== provider) continue
    const base = { provider, name: config.displayName || provider, source: 'none' as ProviderQuotaChannel['source'] }
    let endpoint: string | undefined
    try { endpoint = resolveProviderRouteBaseUrl(provider, config.baseUrl) }
    catch {
      sources.push({ ...base, id: provider, identity: 'invalid-endpoint', query: unavailable(new ProviderQuotaError('unsupported_endpoint', 'not_integrated')) })
      continue
    }
    if (config.authType === 'oauth') {
      const owner = oauthOwner(provider)
      if (!owner) continue
      let accounts: ReturnType<typeof listProviderOAuthCredentials>
      try { accounts = listProviderOAuthCredentials(owner) }
      catch {
        sources.push({ ...base, id: provider, identity: digest(provider, endpoint ?? '', 'oauth-store-unavailable'),
          query: unavailable(new ProviderQuotaError('credential_store_unavailable')) })
        continue
      }
      for (const credentials of accounts.length ? accounts : [null]) {
      const metadata = config.oauthAccounts?.find(item => item.id === credentials?.credentialId)
      const row: QuotaSource = { ...base, id: credentials ? `${provider}:oauth:${credentials.credentialId}` : provider, name: metadata?.name || credentials?.accountId || base.name, identity: digest(provider, endpoint ?? '', credentials?.credentialId ?? 'signed-out'), billingUrl: provider === 'openai-codex' ? 'https://chatgpt.com/codex/settings/usage' : 'https://grok.com/settings', query: unavailable(new ProviderQuotaError('sign_in_required', 'sign_in_required')) }
      if (credentials) {
        const origin = provider === 'openai-codex' ? 'https://chatgpt.com' : 'https://api.x.ai'
        if (!officialOrigin(endpoint, origin)) row.query = unavailable(new ProviderQuotaError('unsupported_endpoint', 'not_integrated'))
        else if (provider === 'openai-codex') {
          row.source = 'codex_usage'
          row.query = signal => readCodexQuota(createOpenAICodexOAuthFetch({ credentialId: credentials.credentialId }), signal)
        } else {
          row.source = 'grok_billing'
          row.query = async signal => {
            // Read the current access token for this login, not a cached token.
            const current = loadProviderOAuthCredentials('xai', credentials.credentialId)
            if (!current || current.credentialId !== credentials.credentialId) throw new ProviderQuotaError('credentials_changed', 'sign_in_required')
            return readGrokQuota(createXaiOAuthFetch({ credentialId: credentials.credentialId }), grokSubject(current.access), signal)
          }
        }
      }
      sources.push(row)
      }
      continue
    }
    // Check the actual endpoint before preset-specific billing, including an
    // OpenAI-compatible preset pointed at a Token Plan subscription.
    const keys: ReturnType<typeof getProviderApiKeyEntries> = []
    const groups = new Map<string, string[]>()
    for (const key of getProviderApiKeyEntries(config)) {
      if (key.enabled === false) continue
      const group = bailianTokenPlanQuotaGroup(config, key)
      if (!group) { keys.push(key); continue }
      const members = groups.get(group)
      if (members) members.push(key.id)
      else groups.set(group, [key.id])
    }
    for (const [group, credentialIds] of groups) {
      const identity = digest(provider, 'bailian-token-plan', group)
      sources.push({ ...base, id: `${provider}:token-plan:${identity}`, identity, credentialIds,
        name: `${base.name} · ${group}`, query: unavailable(new ProviderQuotaError('not_integrated', 'not_integrated')) })
    }
    if (provider === 'openai') { sources.push(...openaiBalance?.quotaSources() ?? [], ...openaiBilling.quotaSources(config, keys, now)); continue }
    if (provider === 'google' && googleBilling) {
      const accounts = googleBilling.quotaSources()
      sources.push(...accounts)
      const unbound = keys.filter(key => !accounts.some(account => account.credentialIds.includes(key.id)))
      if (unbound.length) sources.push({ ...base, id: 'google:unbound', credentialIds: unbound.map(key => key.id), identity: digest(endpoint ?? '', ...unbound.map(key => `${key.id}:${key.apiKey}`)), billingUrl: 'https://aistudio.google.com/billing', query: unavailable(new ProviderQuotaError('google_billing_not_connected', 'connection_required')) })
      continue
    }
    for (const key of keys) {
      const row: QuotaSource = { ...base, id: `${provider}:key:${key.id}`, identity: digest(provider, endpoint ?? '', key.id, key.apiKey), name: keys.length > 1 ? `${base.name} · ${key.name}` : base.name, query: unavailable(new ProviderQuotaError('not_integrated', 'not_integrated')) }
      if (provider === 'deepseek') {
        row.billingUrl = 'https://platform.deepseek.com/usage'
        if (officialOrigin(endpoint, 'https://api.deepseek.com')) { row.source = 'deepseek_balance'; row.query = signal => readDeepSeekQuota(transport, key.apiKey, signal) }
        else row.query = unavailable(new ProviderQuotaError('unsupported_endpoint', 'not_integrated'))
      } else if (provider === 'google') {
        row.billingUrl = 'https://aistudio.google.com/billing'
        row.query = unavailable(new ProviderQuotaError('google_billing_authorization', 'not_integrated'))
      }
      sources.push(row)
    }
  }
  if (selectedProvider !== undefined && selectedProvider !== 'claude-code') return sources
  const claude: QuotaSource = { provider: 'claude-code', id: 'claude-code', name: 'Claude Code', identity: 'signed-out', source: 'claude_oauth', billingUrl: 'https://claude.ai/settings/usage', query: unavailable(new ProviderQuotaError('sign_in_required', 'sign_in_required')) }
  try {
    const credentials = readClaudeQuotaCredentials(claudeEnvironment())
    if (credentials) { claude.identity = credentials.identity; claude.query = signal => readClaudeQuota(transport, credentials, Date.now(), signal); if (credentials.refreshable) claude.recovery = 'claude_cli_refresh' }
  } catch (error) {
    if (error instanceof ProviderQuotaError) { claude.identity = error.reason; claude.query = unavailable(error) }
    else { claude.identity = 'unavailable'; claude.query = unavailable(new ProviderQuotaError('credentials_invalid')) }
  }
  // Do not invent a configured channel when Claude has never been signed in.
  if (claude.identity !== 'signed-out') sources.push(claude)
  return sources
}

/** Main owns account observations. No credentials or provider error bodies leave it. */
export class ProviderQuotaService {
  private readonly entries = new Map<string, QuotaEntry>()
  private readonly listeners = new Set<(provider: string) => void>()
  private readonly rateLimits = new Map<string, number>()
  private readonly lifetime = new AbortController()
  private claudeRefreshFlight?: Promise<ProviderQuotaSnapshot>
  private readonly sources: (provider?: string) => QuotaSource[]
  constructor(sources: (() => QuotaSource[]) | undefined = undefined, private readonly now: () => number = Date.now, private readonly refreshClaudeLogin: () => Promise<void> = refreshConfiguredClaude, googleBilling?: Pick<GoogleBillingService, 'quotaSources'>, openaiBilling = new OpenAIBillingService(), openaiBalance?: Pick<OpenAIBillingWebService, 'quotaSources'>) { this.sources = sources ?? (provider => configuredSources(googleBilling, openaiBilling, this.now(), openaiBalance, provider)) }

  subscribe(listener: (provider: string) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  stop(): void {
    this.lifetime.abort()
    this.listeners.clear()
    this.rateLimits.clear()
    for (const id of this.entries.keys()) this.discard(id)
  }

  private discard(id: string): void {
    const entry = this.entries.get(id)
    this.entries.delete(id)
    entry?.controller.abort()
  }

  private entry(source: QuotaSource): QuotaEntry {
    this.lifetime.signal.throwIfAborted()
    let entry = this.entries.get(source.id)
    if (!entry || entry.identity !== source.identity) {
      this.discard(source.id)
      entry = { provider: source.provider, identity: source.identity, controller: new AbortController() }
      this.entries.set(source.id, entry)
    }
    return entry
  }
  private metadata(source: QuotaSource) {
    return { id: source.id, provider: source.provider, name: source.name, source: source.source, billingUrl: source.billingUrl, recovery: source.recovery,
      ...(source.credentialIds ? { credentialIds: [...source.credentialIds] } : {}) }
  }
  private observation(source: QuotaSource, entry: QuotaEntry): ProviderQuotaChannel | undefined {
    const seed = source.seedObservation, cached = entry.result
    const newer = seed && (!cached?.reading || cached.observedAt === undefined || seed.observedAt > cached.observedAt
      || seed.observedAt === cached.observedAt && (JSON.stringify(seed.reading) !== JSON.stringify(cached.reading)
        || Boolean(seed.staleReason && seed.staleReason !== cached.reason)))
    if (newer) entry.result = { ...this.metadata(source), status: seed.staleReason ? 'stale' : 'ready', reason: seed.staleReason,
      reading: seed.reading, observedAt: seed.observedAt, checkedAt: seed.observedAt, nextRefreshAt: seed.observedAt + REFRESH_MS }
    return entry.result ? { ...entry.result, ...this.metadata(source) } : undefined
  }

  private currentSources(provider?: string): QuotaSource[] {
    const configured = this.sources(provider)
    const sources = provider === undefined ? configured : configured.filter(source => source.provider === provider)
    const ids = new Set(sources.map(source => source.id))
    for (const [id, entry] of this.entries) {
      if ((provider === undefined || entry.provider === provider) && !ids.has(id)) this.discard(id)
    }
    return sources
  }

  /** Only return observations still owned by the currently configured credential material. */
  peek(provider: string): ProviderQuotaSnapshot {
    const channels = this.currentSources(provider).flatMap(source => {
      const result = this.observation(source, this.entry(source))
      return result ? [result] : []
    })
    return { generatedAt: this.now(), channels }
  }

  /** Bind a subscription to the current account material, even when an
   * existing credential slot is reused. Never expose that material to IPC. */
  peekUsageBalances(provider: string): ProviderQuotaSnapshot {
    const snapshot = this.peek(provider)
    return { ...snapshot, channels: snapshot.channels.flatMap(channel => {
      const entry = this.entries.get(channel.id)
      return entry ? [{ ...channel, id: digest(channel.id, entry.identity) }] : []
    }) }
  }

  async refreshClaude(): Promise<ProviderQuotaSnapshot> {
    this.lifetime.signal.throwIfAborted()
    if (this.claudeRefreshFlight) return this.claudeRefreshFlight
    const initialIdentity = this.sources().find(source => source.id === 'claude-code')?.identity
    this.claudeRefreshFlight = (async () => {
      let failure: ProviderQuotaError | undefined
      try { await this.refreshClaudeLogin(); this.discard('claude-code') }
      catch (error) { failure = error instanceof ProviderQuotaError ? error : new ProviderQuotaError('cli_refresh_failed', 'refresh_required') }
      const snapshot = await this.read()
      const entry = this.entries.get('claude-code')
      if (failure && entry && entry.identity === initialIdentity && entry.result && entry.result.status !== 'ready') {
        const failed = { ...entry.result, status: failure.status, reason: failure.reason, checkedAt: this.now() }
        entry.result = failed
        return { ...snapshot, channels: snapshot.channels.map(channel => channel.id === 'claude-code' ? failed : channel) }
      }
      return snapshot
    })()
    try { return await this.claudeRefreshFlight } finally { this.claudeRefreshFlight = undefined }
  }

  async read(input: ProviderQuotaReadInput = {}): Promise<ProviderQuotaSnapshot> {
    this.lifetime.signal.throwIfAborted()
    const sources = this.currentSources(input.provider)
    for (const [key, until] of this.rateLimits) if (until <= this.now()) this.rateLimits.delete(key)
    if (input.mode) {
      if (input.mode === 'background') for (const source of sources) {
        const cached = this.observation(source, this.entry(source))
        // Web billing is an observation of an upstream page, not a live balance
        // feed. This UI cadence does not extend the credential pool's freshness.
        const interval = source.refreshIntervalMs ?? (source.source === 'google_web' ? 5 * REFRESH_MS : REFRESH_MS)
        if (!input.force && cached && cached.checkedAt + interval > this.now()) continue
        void this.readSource(source, input.force === true).catch(() => undefined)
      }
      const channels = sources.flatMap((source): ProviderQuotaChannel[] => {
        const entry = this.entry(source), cached = this.observation(source, entry)
        if (cached) return [{ ...cached, refreshing: Boolean(entry.flight) }]
        return entry.flight ? [{ ...this.metadata(source), status: 'loading', checkedAt: this.now(), refreshing: true }] : []
      })
      return { generatedAt: this.now(), channels }
    }
    const channels = await Promise.all(sources.map(source => this.readSource(source, input.force === true)))
    this.lifetime.signal.throwIfAborted()
    const current = this.currentSources(input.provider)
    if (current.length !== sources.length || current.some((source, index) => source.id !== sources[index]?.id || source.identity !== sources[index]?.identity)) return this.read(input)
    // A page capture can finish while a quota query is pending. Its newer
    // measurement wins without changing ownership or recursively querying it.
    return { generatedAt: this.now(), channels: current.map((source, index) => this.observation(source, this.entry(source)) ?? channels[index]) }
  }

  private async readSource(source: QuotaSource, force: boolean): Promise<ProviderQuotaChannel> {
    const entry = this.entry(source)
    const cached = this.observation(source, entry)
    if (entry.flight) return entry.flight
    if (cached && cached.nextRefreshAt! > this.now() && (!force || cached.reason === 'rate_limited')) return { ...cached, name: source.name }
    const blockedUntil = source.rateLimitKey ? this.rateLimits.get(source.rateLimitKey) : undefined
    if (blockedUntil && blockedUntil > this.now()) {
      entry.result = { ...this.metadata(source), status: cached?.reading ? 'stale' : 'unavailable', reason: 'rate_limited', checkedAt: this.now(), nextRefreshAt: blockedUntil,
        ...(cached?.reading ? { reading: cached.reading, observedAt: cached.observedAt } : {}) }
      return entry.result
    }
    const owned = entry
    owned.flight = (async () => {
      const base = this.metadata(source)
      let result: ProviderQuotaChannel
      try {
        const observation = await source.query(owned.controller.signal), now = this.now()
        owned.controller.signal.throwIfAborted()
        const measured = 'reading' in observation ? observation : { reading: observation, observedAt: now, staleReason: undefined }
        result = { ...base, status: measured.staleReason ? 'stale' : 'ready', reason: measured.staleReason, reading: measured.reading, checkedAt: now, observedAt: measured.observedAt, nextRefreshAt: now + (source.refreshIntervalMs ?? REFRESH_MS) }
      } catch (error) {
        const failure = owned.controller.signal.aborted ? new ProviderQuotaError('credentials_changed')
          : error instanceof ProviderQuotaError ? error : new ProviderQuotaError('network')
        const keep = cached?.reading && ['network', 'rate_limited', 'upstream'].includes(failure.reason)
        const now = this.now()
        const nextRefreshAt = now + (failure.retryAfterMs ?? source.refreshIntervalMs ?? REFRESH_MS)
        if (failure.reason === 'rate_limited' && source.rateLimitKey) this.rateLimits.set(source.rateLimitKey, Math.max(this.rateLimits.get(source.rateLimitKey) ?? 0, nextRefreshAt))
        result = { ...base, status: keep ? 'stale' : failure.status, reason: failure.reason, checkedAt: now, nextRefreshAt, ...(keep ? { reading: cached.reading, observedAt: cached.observedAt } : {}) }
      }
      if (this.entries.get(source.id) === owned) owned.result = result
      return result
    })()
    try { return await owned.flight } finally {
      owned.flight = undefined
      if (this.entries.get(source.id) === owned) for (const listener of this.listeners) listener(source.provider)
    }
  }
}
