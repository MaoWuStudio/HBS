// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import {
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverOAuthServerInfo,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  validateAuthorizationResponseIssuer,
  type AuthorizationServerMetadata,
  type FetchLike,
  type OAuthClientInformationMixed,
  type OAuthTokens,
} from '@modelcontextprotocol/client'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { assertMcpClientMetadataUrl, isMcpLoopbackHttpUrl, parseMcpRemoteAuthentication, type McpAuthenticationSummary, type McpRemoteAuthentication } from '@shared/contracts/serviceConnections'
import { hostMcpOAuthStore, type McpOAuthGrant, type McpOAuthStore } from '../../persistence/mcp-oauth-store'
import { readMcpCredentialValue } from '../../persistence/mcp-credential-store'
import { describeMcpFailure } from './mcp-diagnostics'
import type { HostMcpAssetProvenance } from './mcp-process-definition-authority'
import { createPinnedHttpFetch, defaultRemoteMcpDnsResolver, type FetchPort } from './mcp-remote-http'

const PROACTIVE_REFRESH_WINDOW_MS = 30_000
const DEFAULT_PRODUCTION_LOGIN_TIMEOUT_MS = 30 * 60 * 1000
const MAX_FALLBACK_PRM_SCOPES = 32
const MAX_FALLBACK_PRM_SCOPE_CHARS = 1024
const MAX_SAFE_DISCOVERY_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const CORE_CALLBACK_PARAMS = ['code', 'state', 'error', 'iss'] as const

export interface McpAuthenticationBinding {
  key: string
  manifestPath?: string
  serverId: string
  url: string
  authentication: McpRemoteAuthentication
  assertCurrent(options?: { allowDisabled?: boolean }): void
}

export function createMcpAuthenticationBinding(
  asset: Readonly<McpServerAsset>,
  provenance: HostMcpAssetProvenance | null | undefined,
  assertCurrent: () => void,
): McpAuthenticationBinding | undefined {
  const explicitAuth = asset.authentication !== undefined && asset.authentication.type !== 'none'
  if (explicitAuth) {
    if (asset.transport !== 'http' || !provenance) throw new Error('mcp_authentication_host_binding_required')
  } else if (asset.transport !== 'http' || !provenance) {
    return undefined
  }
  const url = new URL(asset.url ?? '')
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('mcp_remote_url_invalid')
  }
  const auth = asset.authentication ? parseMcpRemoteAuthentication(asset.authentication) : { type: 'none' as const }
  // Passive default HTTP bindings share the exact unparameterized OAuth key so
  // 401 challenges and DCR grants survive restart and seamless OAuth promotion,
  // while keeping every preconfigured clientId/issuer key 100% unchanged.
  const identity = auth.type === 'header'
    ? [provenance.manifestPath, asset.id, url.toString(), 'header', [auth.headerName, auth.credentialId, auth.prefix]]
    : [
        provenance.manifestPath,
        asset.id,
        url.toString(),
        'oauth',
        auth.type === 'oauth'
          ? [auth.clientId, auth.clientMetadataUrl, auth.clientSecretRef, auth.issuer]
          : [undefined, undefined, undefined, undefined],
      ]
  return {
    key: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    manifestPath: provenance.manifestPath,
    serverId: asset.id,
    url: url.toString(),
    authentication: auth,
    assertCurrent: (options) => {
      assertCurrent()
      if (!asset.enabled && !options?.allowDisabled) throw new Error('mcp_asset_disabled')
    },
  }
}

interface Login {
  id: string
  binding: McpAuthenticationBinding
  generation: number
  controller: AbortController
  listener: Server
  timer?: ReturnType<typeof setTimeout>
  consumed: boolean
}

interface Challenge {
  metadataUrl?: URL
  scopes?: string[]
}

const oauthCode = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined

function formatAuthenticationError(error: unknown): string {
  const code = oauthCode(error)
  const detail = describeMcpFailure(error).message.trim()
  if (
    code
    && ['invalid_grant', 'invalid_client', 'unauthorized_client', 'invalid_scope', 'access_denied', 'server_error', 'temporarily_unavailable'].includes(code)
  ) {
    return detail && !detail.includes(code) ? `mcp_oauth_${code}: ${detail}` : detail || `mcp_oauth_${code}`
  }
  return detail || 'mcp_authentication_failed'
}

function normalizePathTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
}

export function sameIssuerAllowingRootSlash(left: string, right: string): boolean {
  if (left === right) return true
  try {
    const leftUrl = new URL(left)
    const rightUrl = new URL(right)
    return leftUrl.origin === rightUrl.origin
      && normalizePathTrailingSlash(leftUrl.pathname) === normalizePathTrailingSlash(rightUrl.pathname)
      && !leftUrl.search
      && !rightUrl.search
      && !leftUrl.hash
      && !rightUrl.hash
  } catch {
    return false
  }
}

function isResourceMatchingUrl(requestedResource: URL, configuredResource: string): boolean {
  if (checkResourceAllowed({ requestedResource, configuredResource })) return true
  if (configuredResource.endsWith('/')) {
    const trimmed = configuredResource.slice(0, -1)
    if (trimmed && checkResourceAllowed({ requestedResource, configuredResource: trimmed })) return true
  }
  return false
}

/** One Host owns login, refresh and logout. Ordinary transport never starts an interactive flow. */
export class McpAuthenticationService {
  private readonly generations = new Map<string, number>()
  private readonly identities = new Map<string, { serverId: string; manifestPath?: string; credentialIds: string[] }>()
  private readonly states = new Map<string, McpAuthenticationSummary>()
  private readonly logins = new Map<string, Login>()
  private readonly refreshes = new Map<string, { serverId: string; controller: AbortController; promise: Promise<McpOAuthGrant> }>()
  private readonly challenges = new Map<string, Challenge>()
  private readonly refreshAttemptedAfter401 = new Set<string>()
  private readonly listeners = new Set<(serverId: string, state: McpAuthenticationSummary, binding: McpAuthenticationBinding) => void>()
  private readonly store: McpOAuthStore
  private readonly credential: (id: string) => string

  constructor(private readonly options: { store?: McpOAuthStore; fetchPort?: FetchPort; credential?: (id: string) => string; loginTimeoutMs?: number; now?: () => number } = {}) {
    this.store = options.store ?? hostMcpOAuthStore
    this.credential = options.credential ?? readMcpCredentialValue
  }

  subscribe(listener: (serverId: string, state: McpAuthenticationSummary, binding: McpAuthenticationBinding) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(binding: McpAuthenticationBinding, state: McpAuthenticationSummary) {
    this.states.set(binding.key, state)
    for (const listener of this.listeners) listener(binding.serverId, state, binding)
  }

  private generation(binding: McpAuthenticationBinding) {
    const auth = binding.authentication
    const id = auth.type === 'header' ? auth.credentialId : auth.type === 'oauth' ? auth.clientSecretRef : undefined
    this.identities.set(binding.key, { serverId: binding.serverId, manifestPath: binding.manifestPath, credentialIds: id ? [id] : [] })
    return this.generations.get(binding.key) ?? 0
  }

  revision(binding: McpAuthenticationBinding): number { return this.generation(binding) }
  assertRevision(binding: McpAuthenticationBinding, revision: number): void { this.current(binding, revision) }

  private current(binding: McpAuthenticationBinding, generation: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    binding.assertCurrent()
    if (this.generation(binding) !== generation) throw new Error('mcp_authentication_changed')
  }

  private now() { return this.options.now?.() ?? Date.now() }

  summary(binding: McpAuthenticationBinding): McpAuthenticationSummary {
    const state = this.states.get(binding.key)
    if (state) return { ...state }
    const auth = binding.authentication
    if (auth.type === 'header') {
      try {
        return { serverId: binding.serverId, state: auth.credentialId && this.credential(auth.credentialId) ? 'configured' : 'needs_auth' }
      } catch {
        return { serverId: binding.serverId, state: 'needs_auth', error: 'mcp_credential_not_found' }
      }
    }
    let grant: McpOAuthGrant | undefined
    try { grant = this.store.read(binding.key) } catch { grant = undefined }
    if (grant) {
      return {
        serverId: binding.serverId,
        state: 'authenticated',
        ...(grant.tokens.scope ? { scopes: grant.tokens.scope.split(' ') } : {}),
      }
    }
    if (auth.type === 'none') return { serverId: binding.serverId, state: 'none' }
    return { serverId: binding.serverId, state: 'needs_auth' }
  }

  private configuredEndpoints(binding: McpAuthenticationBinding): readonly URL[] {
    const issuer = binding.authentication.type === 'oauth' ? binding.authentication.issuer : undefined
    return [new URL(binding.url), ...(issuer ? [new URL(issuer)] : [])]
  }

  private allowsLoopbackEndpoint(binding: McpAuthenticationBinding, candidate: URL): boolean {
    if (!isMcpLoopbackHttpUrl(candidate)) return false
    const resourceUrl = new URL(binding.url)
    if (isMcpLoopbackHttpUrl(resourceUrl)) return true
    return this.configuredEndpoints(binding).some(endpoint => endpoint.origin === candidate.origin)
  }

  private assertAllowedOAuthEndpointUrl(binding: McpAuthenticationBinding, url: URL): void {
    if (
      (url.protocol !== 'https:' && !this.allowsLoopbackEndpoint(binding, url))
      || url.username
      || url.password
      || url.hash
    ) {
      throw new Error('mcp_oauth_endpoint_invalid')
    }
  }

  private fetch(
    binding: McpAuthenticationBinding,
    signal?: AbortSignal,
    options?: { followSafeGetRedirects?: boolean },
  ): FetchLike {
    const baseConfigured = this.configuredEndpoints(binding)
    return async (input, init) => {
      let currentUrl = new URL(String(input))
      this.assertAllowedOAuthEndpointUrl(binding, currentUrl)
      const combinedSignal = AbortSignal.any([
        ...(signal ? [signal] : []),
        ...(init?.signal ? [init.signal] : []),
      ])
      const method = (init?.method ?? 'GET').toUpperCase()
      const initHeaders = new Headers(init?.headers)
      const canFollowRedirects = options?.followSafeGetRedirects === true
        && method === 'GET'
        && !initHeaders.has('authorization')
        && !initHeaders.has('cookie')

      for (let hops = 0; ; hops++) {
        const effectiveConfigured = this.allowsLoopbackEndpoint(binding, currentUrl)
          && !baseConfigured.some(endpoint => endpoint.origin === currentUrl.origin)
          ? [...baseConfigured, currentUrl]
          : baseConfigured
        const fetchPort = this.options.fetchPort
          ?? createPinnedHttpFetch(defaultRemoteMcpDnsResolver, () => binding.assertCurrent(), effectiveConfigured)
        const response = await fetchPort(currentUrl, { ...init, redirect: 'manual', signal: combinedSignal })
        if (!canFollowRedirects || !REDIRECT_STATUSES.has(response.status)) {
          return response
        }
        const location = response.headers.get('location')
        if (!location) return response
        await response.body?.cancel().catch(() => undefined)
        if (hops >= MAX_SAFE_DISCOVERY_REDIRECTS) {
          throw new Error('mcp_oauth_redirect_limit_exceeded')
        }
        currentUrl = new URL(location, currentUrl)
        this.assertAllowedOAuthEndpointUrl(binding, currentUrl)
      }
    }
  }

  private async discover(binding: McpAuthenticationBinding, signal?: AbortSignal, fallbackMetadataUrl?: URL) {
    const discoveryFetch = this.fetch(binding, signal, { followSafeGetRedirects: true })
    const challengeMetadataUrl = this.challenges.get(binding.key)?.metadataUrl ?? fallbackMetadataUrl
    const info = await discoverOAuthServerInfo(binding.url, {
      fetchFn: discoveryFetch,
      resourceMetadataUrl: challengeMetadataUrl,
      skipIssuerMetadataValidation: true,
    })
    const auth = binding.authentication
    const configuredIssuer = auth.type === 'oauth' ? auth.issuer : undefined
    const advertisedServers = info.resourceMetadata?.authorization_servers
    if (advertisedServers?.length) {
      const requestedIssuer = configuredIssuer ?? info.authorizationServerUrl
      if (!advertisedServers.some(server => sameIssuerAllowingRootSlash(server, requestedIssuer))) {
        throw new Error('mcp_oauth_issuer_not_advertised')
      }
    } else if (!configuredIssuer && !info.authorizationServerMetadata) {
      throw new Error('mcp_oauth_resource_metadata_required')
    }
    const requestedIssuer = configuredIssuer ?? info.authorizationServerUrl
    const metadata = sameIssuerAllowingRootSlash(requestedIssuer, info.authorizationServerUrl) && info.authorizationServerMetadata
      ? info.authorizationServerMetadata
      : await discoverAuthorizationServerMetadata(requestedIssuer, {
          fetchFn: discoveryFetch,
          skipIssuerValidation: true,
        })
    if (
      !metadata
      || !sameIssuerAllowingRootSlash(metadata.issuer, requestedIssuer)
      || !metadata.authorization_endpoint
      || !metadata.token_endpoint
    ) {
      throw new Error('mcp_oauth_metadata_invalid')
    }
    const issuer = metadata.issuer
    for (const endpoint of [issuer, metadata.authorization_endpoint, metadata.token_endpoint]) {
      this.assertAllowedOAuthEndpointUrl(binding, new URL(endpoint))
    }
    const resource = info.resourceMetadata?.resource ?? binding.url
    if (!isResourceMatchingUrl(new URL(binding.url), resource)) {
      throw new Error('mcp_oauth_resource_mismatch')
    }
    const resourceScopesSupported = Array.isArray(info.resourceMetadata?.scopes_supported)
      ? info.resourceMetadata.scopes_supported.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined
    return {
      issuer,
      metadata,
      resource,
      hasResourceMetadata: info.resourceMetadata !== undefined,
      ...(resourceScopesSupported?.length ? { resourceScopesSupported } : {}),
      ...(challengeMetadataUrl ? { resourceMetadataUrl: challengeMetadataUrl.toString() } : {}),
    }
  }

  private configuredClientId(binding: McpAuthenticationBinding, metadata: AuthorizationServerMetadata): string | undefined {
    const auth = binding.authentication
    if (auth.type !== 'oauth') return undefined
    if (auth.clientId) return auth.clientId
    if (auth.clientMetadataUrl && metadata.client_id_metadata_document_supported === true) {
      assertMcpClientMetadataUrl(auth.clientMetadataUrl)
      return auth.clientMetadataUrl
    }
    return undefined
  }

  private async resolveLoginClient(
    binding: McpAuthenticationBinding,
    discovery: { issuer: string; metadata: AuthorizationServerMetadata },
    redirectUri: string,
    scopes: readonly string[],
    signal: AbortSignal,
  ): Promise<{ client: OAuthClientInformationMixed; dynamicClientSecret?: string; tokenEndpointAuthMethod?: string }> {
    const auth = binding.authentication
    if (auth.type === 'header') throw new Error('mcp_oauth_configuration_required')
    const staticId = this.configuredClientId(binding, discovery.metadata)
    if (staticId) {
      return {
        client: {
          client_id: staticId,
          ...(auth.type === 'oauth' && auth.clientSecretRef ? { client_secret: this.credential(auth.clientSecretRef) } : {}),
        },
      }
    }
    if (discovery.metadata.registration_endpoint) {
      this.assertAllowedOAuthEndpointUrl(binding, new URL(discovery.metadata.registration_endpoint))
      const registered = await registerClient(discovery.issuer, {
        metadata: discovery.metadata,
        clientMetadata: {
          application_type: 'native',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          client_name: 'HongBaoShu',
        },
        ...(scopes.length ? { scope: scopes.join(' ') } : {}),
        fetchFn: this.fetch(binding, signal),
      })
      const registeredAuthMethod = typeof registered.token_endpoint_auth_method === 'string' && registered.token_endpoint_auth_method.trim()
        ? registered.token_endpoint_auth_method.trim()
        : undefined
      return {
        client: {
          client_id: registered.client_id,
          ...(registered.client_secret ? { client_secret: registered.client_secret } : {}),
          ...(registeredAuthMethod ? { token_endpoint_auth_method: registeredAuthMethod } : {}),
        },
        ...(registered.client_secret ? { dynamicClientSecret: registered.client_secret } : {}),
        ...(registeredAuthMethod ? { tokenEndpointAuthMethod: registeredAuthMethod } : {}),
      }
    }
    throw new Error('mcp_oauth_client_configuration_required')
  }

  async clientCredentialIssuer(binding: McpAuthenticationBinding, signal?: AbortSignal): Promise<string> {
    binding.assertCurrent()
    const discovery = await this.discover(binding, signal)
    binding.assertCurrent(); signal?.throwIfAborted()
    return discovery.issuer
  }

  async start(binding: McpAuthenticationBinding, signal?: AbortSignal): Promise<McpAuthenticationSummary> {
    binding.assertCurrent(); signal?.throwIfAborted()
    if (binding.authentication.type === 'header') throw new Error('mcp_oauth_configuration_required')
    const existing = this.logins.get(binding.key)
    if (existing) return this.summary(binding)
    const generation = this.generation(binding) + 1
    const controller = new AbortController()
    const state = randomBytes(32).toString('base64url')
    this.generations.set(binding.key, generation)
    this.refreshes.get(binding.key)?.controller.abort()
    const id = randomUUID()
    const callbackPath = '/oauth/mcp/callback'
    const listener = createServer()
    const login: Login = { id, binding, generation, controller, listener, consumed: false }
    if (this.options.loginTimeoutMs !== undefined) {
      login.timer = setTimeout(() => this.cancel(binding, id), this.options.loginTimeoutMs)
      login.timer.unref?.()
    }
    this.logins.set(binding.key, login)
    const cancel = () => { this.cancel(binding, id) }
    signal?.addEventListener('abort', cancel, { once: true })
    this.publish(binding, { serverId: binding.serverId, state: 'authorizing', operationId: id })
    try {
      const discovery = await this.discover(binding, controller.signal)
      this.current(binding, generation, controller.signal)
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject)
        const port = binding.authentication.type === 'oauth' ? binding.authentication.callbackPort ?? 0 : 0
        listener.listen(port, '127.0.0.1', () => { listener.off('error', reject); resolve() })
      })
      const address = listener.address()
      if (!address || typeof address === 'string') throw new Error('mcp_oauth_callback_unavailable')
      const redirectUri = `http://127.0.0.1:${address.port}${callbackPath}`
      const challengedScopes = this.challenges.get(binding.key)?.scopes ?? []
      const configuredScopes = binding.authentication.type === 'oauth' ? binding.authentication.scopes ?? [] : []
      let previousGrantScopes: string[] = []
      if (challengedScopes.length) {
        try { previousGrantScopes = this.store.read(binding.key)?.tokens.scope?.split(' ') ?? [] } catch { previousGrantScopes = [] }
      }
      const explicitScopes = [...new Set([
        ...configuredScopes,
        ...challengedScopes,
        ...previousGrantScopes,
      ])]
      const fallbackPrmScopes = explicitScopes.length === 0 && discovery.resourceScopesSupported?.length
        ? (() => {
            const unique = [...new Set(discovery.resourceScopesSupported)]
            return unique.length <= MAX_FALLBACK_PRM_SCOPES && unique.join(' ').length <= MAX_FALLBACK_PRM_SCOPE_CHARS
              ? unique
              : []
          })()
        : []
      const scopes = explicitScopes.length > 0 ? explicitScopes : fallbackPrmScopes
      const { client, dynamicClientSecret, tokenEndpointAuthMethod } = await this.resolveLoginClient(
        binding,
        discovery,
        redirectUri,
        scopes,
        controller.signal,
      )
      this.current(binding, generation, controller.signal)
      const resourceParam = discovery.hasResourceMetadata ? discovery.resource : undefined
      const request = await startAuthorization(discovery.issuer, {
        metadata: discovery.metadata,
        clientInformation: client,
        redirectUrl: redirectUri,
        ...(resourceParam ? { resource: resourceParam } : {}),
        state,
        ...(scopes.length ? { scope: scopes.join(' ') } : {}),
      })
      this.current(binding, generation, controller.signal)
      listener.on('request', (incoming, outgoing) => {
        void (async () => {
          const reply = (status: number, body: string) => {
            outgoing.writeHead(status, {
              'Content-Type': 'text/plain; charset=utf-8',
              'Cache-Control': 'no-store',
              'Referrer-Policy': 'no-referrer',
            })
            outgoing.end(body)
          }
          try {
            const url = new URL(incoming.url ?? '', redirectUri)
            const allowedHosts = [`127.0.0.1:${address.port}`, `localhost:${address.port}`]
            if (incoming.method !== 'GET' || url.pathname !== callbackPath || !allowedHosts.includes(incoming.headers.host ?? '')) {
              reply(404, 'Not found')
              return
            }
            if (
              login.consumed
              || CORE_CALLBACK_PARAMS.some(key => url.searchParams.getAll(key).length > 1)
              || url.searchParams.get('state') !== state
            ) {
              reply(400, 'Invalid authorization callback')
              return
            }
            const iss = url.searchParams.get('iss') || undefined
            try {
              validateAuthorizationResponseIssuer({
                iss,
                expectedIssuer: discovery.issuer,
                issParameterSupported: discovery.metadata.authorization_response_iss_parameter_supported === true,
              })
            } catch {
              reply(400, 'Invalid authorization issuer')
              return
            }
            this.current(binding, generation, controller.signal)
            login.consumed = true
            const callbackError = url.searchParams.get('error')
            if (callbackError) {
              const description = url.searchParams.get('error_description')?.trim()
              throw new Error(description ? `mcp_oauth_${callbackError}: ${description}` : `mcp_oauth_${callbackError}`)
            }
            const code = url.searchParams.get('code')
            if (!code) throw new Error('mcp_oauth_code_missing')
            const tokens = await exchangeAuthorization(discovery.issuer, {
              metadata: discovery.metadata,
              clientInformation: client,
              authorizationCode: code,
              iss,
              codeVerifier: request.codeVerifier,
              redirectUri,
              ...(resourceParam ? { resource: resourceParam } : {}),
              fetchFn: this.fetch(binding, controller.signal),
            })
            this.current(binding, generation, controller.signal)
            this.save(binding, {
              issuer: discovery.issuer,
              metadata: discovery.metadata,
              resource: discovery.resource,
              ...(discovery.resourceMetadataUrl ? { resourceMetadataUrl: discovery.resourceMetadataUrl } : {}),
              ...(!discovery.hasResourceMetadata ? { omitResourceParameter: true } : {}),
              clientId: client.client_id,
              ...(dynamicClientSecret ? { clientSecret: dynamicClientSecret } : {}),
              ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
              tokens,
            }, { clear401RetryLatch: true })
            this.publish(binding, {
              serverId: binding.serverId,
              state: 'authenticated',
              operationId: id,
              scopes: tokens.scope?.split(' ') ?? scopes,
            })
            reply(200, '授权完成，可以返回鸿宝书。')
          } catch (error) {
            reply(400, '授权未完成，请返回鸿宝书查看连接状态。')
            if (this.generation(binding) === generation && !controller.signal.aborted) {
              this.publish(binding, {
                serverId: binding.serverId,
                state: 'failed',
                operationId: id,
                error: formatAuthenticationError(error),
              })
            }
          } finally {
            if (login.consumed) this.finish(login)
          }
        })()
      })
      const result: McpAuthenticationSummary = {
        serverId: binding.serverId,
        state: 'authorizing',
        operationId: id,
        authorizationUrl: request.authorizationUrl.toString(),
        scopes,
      }
      this.publish(binding, result)
      return result
    } catch (error) {
      this.finish(login)
      if (controller.signal.aborted || this.generation(binding) !== generation) return this.summary(binding)
      const formatted = formatAuthenticationError(error)
      const needsClientConfig = error instanceof Error && error.message === 'mcp_oauth_client_configuration_required'
      const result: McpAuthenticationSummary = {
        serverId: binding.serverId,
        state: needsClientConfig ? 'needs_client_configuration' : 'failed',
        error: formatted,
      }
      this.publish(binding, result)
      return result
    } finally {
      signal?.removeEventListener('abort', cancel)
    }
  }

  private save(
    binding: McpAuthenticationBinding,
    grant: Omit<McpOAuthGrant, 'schemaVersion'> & {
      tokens: OAuthTokens
      issuer: string
      resource: string
      clientId: string
      clientSecret?: string
      resourceMetadataUrl?: string
      metadata: AuthorizationServerMetadata
    },
    options?: { clear401RetryLatch?: boolean },
  ) {
    if (grant.tokens.token_type.toLowerCase() !== 'bearer') throw new Error('mcp_oauth_token_type_unsupported')
    if (options?.clear401RetryLatch) {
      this.refreshAttemptedAfter401.delete(binding.key)
    }
    const rawExpiresIn = grant.tokens.expires_in
    const expiresAt = typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
      ? this.now() + rawExpiresIn * 1000
      : undefined
    this.store.write(binding.key, {
      ...grant,
      schemaVersion: 1,
      ...(binding.manifestPath ? { bindingManifestPath: binding.manifestPath } : {}),
      bindingServerId: binding.serverId,
      expiresAt,
    })
  }

  private finish(login: Login) {
    clearTimeout(login.timer)
    if (login.listener.listening) login.listener.close()
    if (this.logins.get(login.binding.key) === login) this.logins.delete(login.binding.key)
  }

  cancel(binding: McpAuthenticationBinding, operationId: string): McpAuthenticationSummary {
    const login = this.logins.get(binding.key)
    if (!login || login.id !== operationId) return this.summary(binding)
    this.generations.set(binding.key, this.generation(binding) + 1)
    login.controller.abort()
    this.finish(login)
    const result: McpAuthenticationSummary = { serverId: binding.serverId, state: 'cancelled', operationId }
    this.publish(binding, result)
    return result
  }

  async logout(binding: McpAuthenticationBinding): Promise<McpAuthenticationSummary> {
    // Local revocation is available after disabling; source/identity authority still applies.
    binding.assertCurrent({ allowDisabled: true })
    const login = this.logins.get(binding.key)
    if (login) this.cancel(binding, login.id)
    this.generations.set(binding.key, this.generation(binding) + 1)
    this.refreshes.get(binding.key)?.controller.abort()
    this.refreshAttemptedAfter401.delete(binding.key)
    this.store.remove(binding.key)
    const result: McpAuthenticationSummary = { serverId: binding.serverId, state: 'needs_auth' }
    this.publish(binding, result)
    return result
  }

  noteResponse(binding: McpAuthenticationBinding, response: Response, sentHeaders?: Headers) {
    if (response.ok) {
      if (sentHeaders && this.refreshAttemptedAfter401.has(binding.key)) {
        try {
          const currentGrant = this.store.read(binding.key)
          if (currentGrant && `Bearer ${currentGrant.tokens.access_token}` === sentHeaders.get('authorization')) {
            this.refreshAttemptedAfter401.delete(binding.key)
          }
        } catch {
          // Ignore unreadable store during response observation.
        }
      }
      return
    }
    if (response.status !== 401 && response.status !== 403) return
    try { binding.assertCurrent() } catch { return }
    let currentGrant: McpOAuthGrant | undefined
    try { currentGrant = this.store.read(binding.key) } catch { currentGrant = undefined }
    if (sentHeaders && currentGrant) {
      if (`Bearer ${currentGrant.tokens.access_token}` !== sentHeaders.get('authorization')) return
    } else if (sentHeaders && binding.authentication.type === 'oauth' && sentHeaders.get('authorization') !== null) {
      return
    }
    const extracted = extractWWWAuthenticateParams(response)
    const challenge = response.headers.get('www-authenticate') ?? ''
    const metadataRaw = extracted.resourceMetadataUrl?.toString() ?? /resource_metadata="([^"]+)"/i.exec(challenge)?.[1]
    const scopeRaw = extracted.scope ?? /scope="([^"]+)"/i.exec(challenge)?.[1]
    const hasInsufficientScopeChallenge = extracted.error === 'insufficient_scope'
      || /(?:^|[\s,])error=(?:"insufficient_scope"|insufficient_scope)(?:$|[\s,;])/iu.test(challenge)
    let metadataUrl: URL | undefined
    try { if (metadataRaw) metadataUrl = new URL(metadataRaw) } catch { /* Discovery still tries well-known resource metadata. */ }
    if (
      response.status === 403
      && binding.authentication.type === 'none'
      && !currentGrant
      && !hasInsufficientScopeChallenge
      && !metadataUrl
      && !scopeRaw
    ) {
      return
    }
    const scopes = scopeRaw ? scopeRaw.split(/\s+/).filter(Boolean) : undefined
    const previousChallenge = this.challenges.get(binding.key)
    this.challenges.set(binding.key, {
      metadataUrl: metadataUrl ?? previousChallenge?.metadataUrl,
      ...(scopes?.length ? { scopes } : previousChallenge?.scopes ? { scopes: previousChallenge.scopes } : {}),
    })
    if (!this.logins.has(binding.key)) {
      this.publish(binding, {
        serverId: binding.serverId,
        state: response.status === 403 ? 'insufficient_scope' : 'needs_auth',
        ...(scopes?.length ? { scopes } : {}),
      })
    }
  }

  private assertGrantMatchesBinding(binding: McpAuthenticationBinding, grant: McpOAuthGrant): void {
    const auth = binding.authentication
    const configuredId = this.configuredClientId(binding, grant.metadata)
    if (
      !grant.clientId
      || (configuredId !== undefined && grant.clientId !== configuredId)
      || !sameIssuerAllowingRootSlash(grant.metadata.issuer, grant.issuer)
      || (auth.type === 'oauth' && auth.issuer !== undefined && !sameIssuerAllowingRootSlash(grant.issuer, auth.issuer))
      || !isResourceMatchingUrl(new URL(binding.url), grant.resource)
    ) {
      throw new Error('mcp_oauth_identity_changed')
    }
  }

  canRecoverFrom401(binding: McpAuthenticationBinding): boolean {
    if (binding.authentication.type === 'header') return false
    if (this.states.get(binding.key)?.state !== 'needs_auth') return false
    if (this.refreshes.has(binding.key)) return true
    if (this.refreshAttemptedAfter401.has(binding.key)) return false
    try {
      return Boolean(this.store.read(binding.key)?.tokens.refresh_token)
    } catch {
      return false
    }
  }

  async headers(binding: McpAuthenticationBinding, signal?: AbortSignal): Promise<Record<string, string>> {
    binding.assertCurrent(); signal?.throwIfAborted()
    const auth = binding.authentication
    if (auth.type === 'header') {
      if (!auth.credentialId) throw new Error('mcp_authentication_required')
      const value = (auth.prefix ?? '') + this.credential(auth.credentialId)
      if (
        !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(auth.headerName)
        || /[\r\n\0]/.test(value)
        || ['host', 'connection', 'content-length', 'transfer-encoding', 'proxy-authorization'].includes(auth.headerName.toLowerCase())
      ) {
        throw new Error('mcp_credential_header_invalid')
      }
      return { [auth.headerName]: value }
    }
    const currentState = this.states.get(binding.key)?.state
    if (currentState === 'insufficient_scope') throw new Error('mcp_authentication_required')
    let grant: McpOAuthGrant | undefined
    try {
      grant = this.store.read(binding.key)
    } catch (error) {
      if (auth.type !== 'none') throw error
      grant = undefined
    }
    let forceRefreshFrom401 = false
    if (currentState === 'needs_auth') {
      if (this.refreshes.has(binding.key)) {
        forceRefreshFrom401 = true
      } else if (grant?.tokens.refresh_token && !this.refreshAttemptedAfter401.has(binding.key)) {
        this.refreshAttemptedAfter401.add(binding.key)
        forceRefreshFrom401 = true
      } else {
        if (auth.type === 'none' && !grant) return {}
        throw new Error('mcp_authentication_required')
      }
    }
    if (!grant) return {}
    this.assertGrantMatchesBinding(binding, grant)
    const shouldRefreshByExpiry = grant.expiresAt !== undefined
      && grant.expiresAt - PROACTIVE_REFRESH_WINDOW_MS <= this.now()
    if (forceRefreshFrom401 || shouldRefreshByExpiry) {
      let pending = this.refreshes.get(binding.key)
      if (!pending) {
        const controller = new AbortController()
        const generation = this.generation(binding)
        const expected = grant
        const promise = this.refresh(binding, expected, generation, controller.signal).finally(() => {
          if (this.refreshes.get(binding.key)?.controller === controller) this.refreshes.delete(binding.key)
        })
        pending = { serverId: binding.serverId, controller, promise }
        this.refreshes.set(binding.key, pending)
      }
      grant = await waitFor(pending.promise, signal)
    }
    binding.assertCurrent(); signal?.throwIfAborted()
    return { Authorization: `Bearer ${grant.tokens.access_token}` }
  }

  private resolveGrantClient(binding: McpAuthenticationBinding, grant: McpOAuthGrant, metadata: AuthorizationServerMetadata): OAuthClientInformationMixed {
    const auth = binding.authentication
    const staticId = this.configuredClientId(binding, metadata)
    if (staticId) {
      return {
        client_id: staticId,
        ...(auth.type === 'oauth' && auth.clientSecretRef ? { client_secret: this.credential(auth.clientSecretRef) } : {}),
      }
    }
    return {
      client_id: grant.clientId,
      ...(grant.clientSecret ? { client_secret: grant.clientSecret } : {}),
      ...(grant.tokenEndpointAuthMethod ? { token_endpoint_auth_method: grant.tokenEndpointAuthMethod } : {}),
    }
  }

  private async refresh(binding: McpAuthenticationBinding, expected: McpOAuthGrant, generation: number, signal: AbortSignal): Promise<McpOAuthGrant> {
    try {
      if (!expected.tokens.refresh_token) throw new Error('mcp_authentication_required')
      this.assertGrantMatchesBinding(binding, expected)
      let issuer = expected.issuer
      let resource = expected.resource
      let omitResourceParameter = expected.omitResourceParameter === true
      let metadata = expected.metadata
      let resourceMetadataUrl = expected.resourceMetadataUrl
      for (const endpoint of [issuer, metadata.authorization_endpoint, metadata.token_endpoint]) {
        if (endpoint) this.assertAllowedOAuthEndpointUrl(binding, new URL(endpoint))
      }
      let client = this.resolveGrantClient(binding, expected, metadata)
      if (client.client_id !== expected.clientId) throw new Error('mcp_oauth_identity_changed')
      this.current(binding, generation, signal)
      let tokens: OAuthTokens
      try {
        tokens = await refreshAuthorization(issuer, {
          metadata,
          clientInformation: client,
          refreshToken: expected.tokens.refresh_token,
          ...(omitResourceParameter ? {} : { resource }),
          fetchFn: this.fetch(binding, signal),
        })
      } catch (firstError) {
        if (signal.aborted || oauthCode(firstError) === 'invalid_grant') throw firstError
        const persistedMetadataUrl = expected.resourceMetadataUrl ? new URL(expected.resourceMetadataUrl) : undefined
        const discovery = await this.discover(binding, signal, persistedMetadataUrl).catch(() => undefined)
        if (!discovery || discovery.metadata.token_endpoint === metadata.token_endpoint) throw firstError
        if (!sameIssuerAllowingRootSlash(discovery.issuer, expected.issuer) || !isResourceMatchingUrl(new URL(expected.resource), discovery.resource)) {
          throw new Error('mcp_oauth_identity_changed')
        }
        issuer = discovery.issuer
        resource = discovery.resource
        omitResourceParameter = !discovery.hasResourceMetadata
        metadata = discovery.metadata
        resourceMetadataUrl = discovery.resourceMetadataUrl ?? resourceMetadataUrl
        client = this.resolveGrantClient(binding, expected, metadata)
        if (client.client_id !== expected.clientId) throw new Error('mcp_oauth_identity_changed')
        this.current(binding, generation, signal)
        tokens = await refreshAuthorization(issuer, {
          metadata,
          clientInformation: client,
          refreshToken: expected.tokens.refresh_token,
          ...(omitResourceParameter ? {} : { resource }),
          fetchFn: this.fetch(binding, signal),
        })
      }
      this.current(binding, generation, signal)
      const nextTokens = { ...tokens, refresh_token: tokens.refresh_token ?? expected.tokens.refresh_token }
      this.save(binding, {
        issuer,
        resource,
        ...(omitResourceParameter ? { omitResourceParameter: true } : {}),
        metadata,
        clientId: client.client_id,
        ...(expected.clientSecret ? { clientSecret: expected.clientSecret } : {}),
        ...(expected.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: expected.tokenEndpointAuthMethod } : {}),
        ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
        tokens: nextTokens,
      })
      if (this.states.get(binding.key)?.state === 'needs_auth') {
        this.publish(binding, {
          serverId: binding.serverId,
          state: 'authenticated',
          ...(nextTokens.scope ? { scopes: nextTokens.scope.split(' ') } : {}),
        })
      }
      return this.store.read(binding.key)!
    } catch (error) {
      if (this.generation(binding) === generation && !signal.aborted && oauthCode(error) === 'invalid_grant') {
        this.store.remove(binding.key)
        this.publish(binding, { serverId: binding.serverId, state: 'needs_auth', error: 'mcp_oauth_grant_expired' })
      }
      if (
        this.generation(binding) === generation
        && !signal.aborted
        && error instanceof Error
        && error.message === 'mcp_oauth_identity_changed'
      ) {
        this.publish(binding, { serverId: binding.serverId, state: 'needs_auth', error: 'mcp_oauth_identity_changed' })
      }
      throw new Error(oauthCode(error) === 'invalid_grant' ? 'mcp_authentication_required' : formatAuthenticationError(error))
    }
  }

  /** Configuration retirement cancels in-flight grants without discarding an already saved login. */
  retire(serverId: string, manifestPath?: string) {
    const keys = new Set(
      [...this.identities]
        .filter(([, identity]) => identity.serverId === serverId && (manifestPath === undefined || identity.manifestPath === manifestPath))
        .map(([key]) => key),
    )
    for (const [key, login] of this.logins) if (keys.has(key)) { login.controller.abort(); this.finish(login) }
    for (const [key, refresh] of this.refreshes) if (keys.has(key)) refresh.controller.abort()
    for (const key of keys) {
      this.generations.set(key, (this.generations.get(key) ?? 0) + 1)
      this.states.delete(key)
      this.refreshAttemptedAfter401.delete(key)
    }
  }

  retireCredential(credentialId: string) {
    const affected = [...this.identities.values()].filter(identity => identity.credentialIds.includes(credentialId))
    for (const identity of affected) this.retire(identity.serverId, identity.manifestPath)
    return affected
  }

  dispose() {
    for (const login of this.logins.values()) { login.controller.abort(); this.finish(login) }
    for (const pending of this.refreshes.values()) pending.controller.abort()
    this.listeners.clear()
  }
}

async function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  signal.throwIfAborted()
  let remove = () => {}
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        const abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        remove = () => signal.removeEventListener('abort', abort)
      }),
    ])
  } finally {
    remove()
  }
}

export const mcpAuthentication = new McpAuthenticationService({ loginTimeoutMs: DEFAULT_PRODUCTION_LOGIN_TIMEOUT_MS })
