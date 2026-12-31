// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ApiProviderConfig } from '../../config/provider-api-key-config'
import { getProviderApiKeyEntries } from '../../config/config-store'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { listProviderOAuthCredentials, loadProviderOAuthCredentials } from './provider-auth-store'
import { oauthOwner } from '@shared/providers/providerOAuth'
import { selectPoolCredential, type CredentialCandidate, type CredentialSelection } from '@shared/providers/providerCredentialPool'
import { findCredentialQuotaChannel, type ProviderQuotaChannel, type ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import { isUnreadableProviderRouteEndpoint, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'

interface QuotaReader {
  peek(provider: string): ProviderQuotaSnapshot
  read(input: { provider: string }): Promise<ProviderQuotaSnapshot>
}
let quotaReader: QuotaReader | undefined
export function registerCredentialPoolQuotaReader(reader: QuotaReader): () => void {
  quotaReader = reader
  return () => { if (quotaReader === reader) quotaReader = undefined }
}

interface BindingDocument extends Record<string, unknown> {
  version: 1
  bindings: Record<string, string>
  cursors: Record<string, string>
}
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const stringMap = (value: unknown): value is Record<string, string> => Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(item => typeof item === 'string'))

function quotaCandidate(row: ProviderQuotaChannel | undefined, now: number): Pick<CredentialCandidate, 'available' | 'remaining' | 'retryAt'> {
  if (!row || row.status !== 'ready' || (row.nextRefreshAt ?? 0) <= now || !row.reading) return { available: true }
  const reading = row.reading
  if (row.source === 'codex_usage' && reading.spendControlReached === true) {
    const spendWindow = reading.windows.find(window => window.id === 'codex:spend_control' && window.resetsAt !== undefined && window.resetsAt > now)
    return {
      available: false,
      remaining: { kind: 'percent', value: 0 },
      ...(spendWindow?.resetsAt === undefined ? {} : { retryAt: spendWindow.resetsAt }),
    }
  }
  const windows = reading.windows.filter(window => (window.resetsAt === undefined || window.resetsAt > now)
    && (row.source === 'codex_usage' ? window.id.startsWith('codex:') : row.source === 'grok_billing' && window.id === 'subscription'))
  if (windows.length) {
    const remaining = Math.max(0, Math.min(...windows.map(window => 100 - window.usedPercent)))
    if (remaining <= 0 && (reading.unlimitedCredits || reading.balances.some(balance => Number(balance.amount) > 0))) return { available: true }
    const exhausted = windows.filter(window => window.usedPercent >= 100)
    const retryAt = exhausted.length && exhausted.every(window => window.resetsAt !== undefined)
      ? Math.max(...exhausted.map(window => window.resetsAt!)) : undefined
    return { available: remaining > 0, remaining: { kind: 'percent', value: remaining }, ...(retryAt === undefined ? {} : { retryAt }) }
  }
  if (row.source === 'deepseek_balance' || row.source === 'google_web') {
    const balances = reading.balances.filter(balance => balance.currency && Number.isFinite(Number(balance.amount)))
    if (balances.length === 1) return { available: Number(balances[0].amount) > 0, remaining: { kind: 'balance', currency: balances[0].currency!, value: Number(balances[0].amount) } }
    if (balances.length) return { available: balances.some(balance => Number(balance.amount) > 0) }
  }
  return { available: true }
}

/** Stores non-secret assignment history only. Each model request obtains its own immutable credential snapshot. */
export class ProviderCredentialPoolService {
  private document?: BindingDocument
  private readonly fixedBindings = new Map<string, string>()
  constructor(private readonly storagePath?: string, private readonly now: () => number = Date.now) {}

  private get filePath(): string {
    return this.storagePath ?? path.join(resolveAppStorageBaseDir(), '.config', 'provider-credential-pools.json')
  }

  private backupCorruptFile(reason: string): BindingDocument {
    const source = this.filePath
    const backup = `${source}.corrupt.${this.now()}-${randomUUID().slice(0, 8)}`
    try {
      if (fs.existsSync(source)) {
        fs.renameSync(source, backup)
      }
    } catch {
      // Best-effort backup; never block credential selection on filesystem errors.
    }
    console.warn('[ProviderCredentialPoolService] Isolated corrupt pool state file:', reason)
    this.document = { version: 1, bindings: {}, cursors: {} }
    return this.document
  }

  private read(): BindingDocument {
    if (this.document) return this.document
    let rawText: string
    try {
      rawText = fs.readFileSync(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.document = { version: 1, bindings: {}, cursors: {} }
      return this.document
    }
    let raw: unknown
    try {
      raw = JSON.parse(rawText)
    } catch {
      return this.backupCorruptFile('invalid_json')
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return this.backupCorruptFile('provider_pool_bindings_invalid')
    }
    const value = raw as Record<string, unknown>
    if (value.version !== 1) {
      if (typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version > 1) {
        throw new Error('provider_pool_bindings_unsupported_version')
      }
      return this.backupCorruptFile('provider_pool_bindings_invalid_version')
    }
    if (!stringMap(value.bindings) || !stringMap(value.cursors)) {
      return this.backupCorruptFile('provider_pool_bindings_invalid')
    }
    this.document = { ...value, version: 1, bindings: value.bindings, cursors: value.cursors }
    return this.document
  }

  private save(document: BindingDocument): void {
    const destination = this.filePath
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    const temporary = `${destination}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(temporary, JSON.stringify(document), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      fs.renameSync(temporary, destination)
      this.document = document
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
  }

  select(provider: string, config: ApiProviderConfig, sessionId?: string, options: { exclude?: readonly string[] } = {}): CredentialSelection {
    if (config.keyRotationMode !== undefined && !['manual', 'failover', 'round_robin'].includes(config.keyRotationMode)) throw new Error('provider_credential_pool_strategy_unsupported')
    const unreadableChannel = isUnreadableProviderRouteEndpoint(config.baseUrl)
    if (unreadableChannel && config.authType === 'oauth') throw new Error('provider_endpoint_invalid')
    const scope = digest(provider, config.authType ?? 'api_key', unreadableChannel ? 'unreadable-provider-endpoint' : resolveProviderRouteBaseUrl(provider, config.baseUrl) ?? '')
    const mode = config.keyRotationMode ?? 'manual'
    const now = this.now()
    const quota = quotaReader?.peek(provider).channels ?? []
    void quotaReader?.read({ provider }).catch(() => undefined)
    let preferredId: string | undefined
    let candidates: CredentialCandidate[]
    const owner = oauthOwner(provider)
    if (config.authType === 'oauth' && owner) {
      const credentials = listProviderOAuthCredentials(owner)
      preferredId = config.activeOAuthCredentialId ?? loadProviderOAuthCredentials(owner)?.credentialId
      const metadata = config.oauthAccounts ?? []
      const ordered = [...metadata.map(item => credentials.find(account => account.credentialId === item.id)).filter(account => account !== undefined), ...credentials.filter(account => !metadata.some(item => item.id === account.credentialId))]
      candidates = ordered.map(account => ({ id: account.credentialId, enabled: metadata.find(item => item.id === account.credentialId)?.enabled !== false,
        ...quotaCandidate(findCredentialQuotaChannel(quota, provider, account.credentialId, 'oauth'), now) }))
    } else {
      const keys = getProviderApiKeyEntries(config)
      const canRoute = (key: typeof keys[number]) => !isUnreadableProviderRouteEndpoint(key.baseUrl)
        && (!unreadableChannel || (typeof key.baseUrl === 'string' && Boolean(key.baseUrl.trim())))
      preferredId = config.activeApiKeyId ?? keys.find(key => key.enabled !== false && canRoute(key))?.id ?? keys.find(key => key.enabled !== false)?.id
      candidates = keys.map(key => {
        const quotaState = quotaCandidate(findCredentialQuotaChannel(quota, provider, key.id, 'key'), now)
        return {
          id: key.id,
          enabled: key.enabled !== false,
          ...quotaState,
          available: quotaState.available && canRoute(key),
        }
      })
    }
    candidates = candidates.map(candidate => {
      return { ...candidate, available: candidate.available && !options.exclude?.includes(candidate.id) }
    })
    const binding = JSON.stringify([sessionId, scope])
    // Fixed selection is authoritative in provider settings and needs no extra disk write.
    const document = sessionId && mode !== 'manual' ? this.read() : undefined
    // Read-only admission prefers the configured credential while it is healthy.
    // Only a real session consumes a round-robin position or owns a binding.
    const previousId = sessionId ? this.fixedBindings.get(binding) ?? document?.bindings[binding] : preferredId
    const selected = selectPoolCredential({
      candidates, mode, preferredId, previousId, lastAllocatedId: document?.cursors[scope], settings: config.credentialPool,
    })
    if (sessionId && mode === 'manual' && selected.credentialId) this.fixedBindings.set(binding, selected.credentialId)
    if (document && selected.credentialId && document.bindings[binding] !== selected.credentialId) {
      this.save({ ...document, bindings: { ...document.bindings, [binding]: selected.credentialId }, cursors: { ...document.cursors, [scope]: selected.credentialId } })
    }
    if (document) this.fixedBindings.delete(binding)
    return selected
  }
}

let owner: ProviderCredentialPoolService | undefined
function currentOwner(): ProviderCredentialPoolService {
  return owner ??= new ProviderCredentialPoolService()
}
// Installed by the desktop catalog owner. The pool never imports discovery, adapters or the workbench.
type CatalogExclusions = (provider: string, channel: ApiProviderConfig) => readonly string[]
let catalogExclusions: CatalogExclusions | undefined
export function registerCatalogExclusions(read: CatalogExclusions) {
  catalogExclusions = read
  return () => { if (catalogExclusions === read) catalogExclusions = undefined }
}

export function selectProviderCredential(provider: string, config: ApiProviderConfig, sessionId?: string, options?: { exclude?: readonly string[] }): CredentialSelection {
  const skip = catalogExclusions?.(provider, config)
  return currentOwner().select(provider, config, sessionId, skip?.length
    ? { exclude: [...options?.exclude ?? [], ...skip] } : options)
}
