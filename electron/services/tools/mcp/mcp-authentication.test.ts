// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createServer, type Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../permissions/session-security-instance', async () => (
  await import('../permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

import type { McpServerAsset } from '@shared/assets/assetContracts'
import { parseMcpRemoteAuthentication } from '@shared/contracts/serviceConnections'
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS } from '@shared/permissions/permissionApprovalSettings'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { browserActionEvidence } from '../../browser/browser-action-approval'
import type { McpOAuthGrant } from '../../persistence/mcp-oauth-store'
import { issueHbsApprovalReviewEvidenceFromMainSnapshot } from '../permissions/approval-review-turn-binding'
import { createHbsModelApprovalReviewer, type HbsApprovalReviewer, type HbsApprovalReviewerCompletionPort } from '../permissions/approval-reviewer'
import { resolveMainHbsWorkspaceBinding } from '../permissions/main-workspace-binding'
import { createHbsTurnPermissionState, resetTestHbsSessionSecurityInstances } from '../permissions/test-support/create-turn-permission-state'
import { createMcpAuthenticationBinding, McpAuthenticationService, type McpAuthenticationBinding } from './mcp-authentication'
import { installHbsMcpPermissionRequestHook } from './mcp-permission-request-hook'
import { sendElectronNetRequest } from './mcp-remote-http'
import { createRemoteMcpJsonRpcClient } from './mcp-remote-json-rpc-client'
import { HbsMcpStrictAutoReviewHost, requestHbsMcpToolApproval } from './mcp-strict-auto-review'
import {
  installHbsMcpToolApprovalPersistence,
  isHbsMcpToolApprovalRemembered,
  rememberHbsMcpToolApprovalForSession,
  rememberHbsMcpToolApprovalPersistently,
  revokeAllHbsMcpToolApprovalSessions,
} from './mcp-tool-approval-memory'
import {
  hbsMcpApprovalCanBeRemembered,
  hbsMcpToolRequiresApproval,
  resolveHbsMcpToolApprovalMode,
} from './mcp-tool-approval-policy'

describe('MCP authentication lifecycle through a real loopback callback', () => {
  const owners: McpAuthenticationService[] = []
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
  const issuer = 'https://auth.example.com', resource = 'https://service.example.com/mcp'
  const metadata = {
    issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
    response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
  }

  afterEach(() => {
    for (const owner of owners.splice(0)) owner.dispose()
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  function fixture(options: { loginTimeoutMs?: number } = { loginTimeoutMs: 5000 }) {
    const records = new Map<string, McpOAuthGrant>()
    const grant = vi.fn(async (_body: URLSearchParams) => json({ access_token: 'private-access-token', refresh_token: 'private-refresh-token', token_type: 'Bearer', expires_in: 3600 }))
    const fetchPort = vi.fn(async (url: URL, init?: RequestInit): Promise<Response> => {
      if (url.pathname.includes('oauth-protected-resource')) return json({ resource, authorization_servers: [issuer] })
      if (url.pathname.includes('oauth-authorization-server') || url.pathname.includes('openid-configuration')) return json(metadata)
      if (url.toString() === `${issuer}/token`) return grant(new URLSearchParams(String(init?.body)))
      return json({}, 404)
    })
    const owner = new McpAuthenticationService({
      fetchPort,
      store: { read: key => records.get(key), write: (key, value) => { records.set(key, structuredClone(value)) }, remove: key => { records.delete(key) } },
      ...options,
    })
    owners.push(owner)
    const binding: McpAuthenticationBinding = {
      key: 'connection-identity', serverId: 'exa', url: resource,
      authentication: { type: 'oauth', clientId: 'public-client' }, assertCurrent: vi.fn(),
    }
    return { owner, binding, grant, records, fetchPort }
  }

  async function callback(authorizationUrl: string, params: Record<string, string> = {}) {
    const authorization = new URL(authorizationUrl), url = new URL(authorization.searchParams.get('redirect_uri')!)
    url.searchParams.set('code', 'one-time-code'); url.searchParams.set('state', authorization.searchParams.get('state')!); url.searchParams.set('iss', issuer)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    return fetch(url)
  }

  it('enforces SDK loopback HTTP issuer exceptions while retaining HTTPS CIMD', () => {
    for (const hostname of ['localhost', 'dev.localhost', '127.0.0.1', '[::1]']) {
      const localIssuer = `http://${hostname}:9100`
      expect(parseMcpRemoteAuthentication({ type: 'oauth', clientId: 'local-client', issuer: localIssuer })).toMatchObject({ issuer: localIssuer })
      expect(() => parseMcpRemoteAuthentication({ type: 'oauth', clientMetadataUrl: `${localIssuer}/client.json` })).toThrow('mcp_oauth_url_invalid')
    }
    for (const disallowed of ['http://192.168.1.5:9100', 'http://127.0.0.2:9100', 'http://localhost.evil.test:9100']) {
      expect(() => parseMcpRemoteAuthentication({ type: 'oauth', clientId: 'local-client', issuer: disallowed })).toThrow('mcp_oauth_url_invalid')
    }
  })

  it('rejects invalid CIMD identifiers before URL normalization at save and login', async () => {
    const { owner, binding, grant } = fixture()
    for (const suffix of ['', '/', '/?document=client', '/./client.json', '/a/../client.json', '/%2e/client', '/a/.%2E/client', '/client#', '/client#fragment']) {
      const authentication = { type: 'oauth', clientMetadataUrl: `https://client.example.com${suffix}` } as const
      expect(() => parseMcpRemoteAuthentication(authentication)).toThrow('mcp_oauth_url_invalid')
      expect(await owner.start({ ...binding, authentication })).toMatchObject({ state: 'failed' })
    }
    for (const url of ['https://@client.example.com/app', 'https://user@client.example.com/app', 'https://client.example.com/a\\..\\client']) {
      expect(() => parseMcpRemoteAuthentication({ type: 'oauth', clientMetadataUrl: url })).toThrow('mcp_oauth_url_invalid')
    }
    expect(grant).not.toHaveBeenCalled()
  })

  it('preserves the exact CIMD client ID through authorization and code exchange, with pre-registration first', async () => {
    const clientMetadataUrl = 'https://Client.example.com:443/.well-known/app.json?next=/../docs'
    for (const clientId of [undefined, 'registered-client']) {
      const { owner, binding, grant } = fixture()
      const authentication = parseMcpRemoteAuthentication({ type: 'oauth', clientMetadataUrl, clientId })
      const started = await owner.start({ ...binding, authentication })
      expect(new URL(started.authorizationUrl!).searchParams.get('client_id')).toBe(clientId ?? clientMetadataUrl)
      expect((await callback(started.authorizationUrl!)).status).toBe(200)
      expect(grant.mock.calls[0]![0].get('client_id')).toBe(clientId ?? clientMetadataUrl)
    }
  })

  it('uses dynamic registration when the authorization server does not support CIMD', async () => {
    const { owner, binding, fetchPort, grant } = fixture()
    const authentication = parseMcpRemoteAuthentication({ type: 'oauth', clientMetadataUrl: 'https://client.example.com/app.json' })
    fetchPort.mockImplementation(async (url, init) => {
      if (url.pathname.includes('oauth-protected-resource')) return json({ resource, authorization_servers: [issuer] })
      if (url.pathname.includes('oauth-authorization-server')) return json({
        ...metadata, registration_endpoint: `${issuer}/register`, client_id_metadata_document_supported: false,
      })
      if (url.pathname === '/register') return json({ ...JSON.parse(String(init?.body)), client_id: 'registered' }, 201)
      if (url.pathname === '/token') return grant(new URLSearchParams(String(init?.body)))
      return json({}, 404)
    })
    const started = await owner.start({ ...binding, authentication })
    expect(new URL(started.authorizationUrl!).searchParams.get('client_id')).toBe('registered')
    expect((await callback(started.authorizationUrl!)).status).toBe(200)
    expect(grant.mock.calls[0]![0].get('client_id')).toBe('registered')
  })

  it.each(['same-origin', 'explicit-other-origin', 'unconfigured-other-origin', 'unconfigured-token-origin', 'unconfigured-private-token-origin'] as const)(
    'binds real loopback OAuth networking to configured origins: %s', async mode => {
      const servers: Server[] = []
      const requests: Array<{ origin: string; path: string; body: string; contentType?: string }> = []
      let localResource = '', localIssuer = '', tokenOrigin = ''
      const listen = async () => {
        let origin = ''
        const server = createServer(async (request, response) => {
          const chunks: Buffer[] = []
          for await (const chunk of request) chunks.push(Buffer.from(chunk))
          const body = Buffer.concat(chunks).toString()
          requests.push({ origin, path: request.url!, body, contentType: request.headers['content-type'] })
          const payload = request.url!.includes('oauth-protected-resource')
            ? { resource: localResource, authorization_servers: [localIssuer] }
            : request.url!.includes('oauth-authorization-server') || request.url!.includes('openid-configuration')
              ? { ...metadata, issuer: localIssuer, authorization_endpoint: `${localIssuer}/authorize`, token_endpoint: `${tokenOrigin}/token`, token_endpoint_auth_methods_supported: ['none', 'client_secret_post'] }
              : { access_token: 'loopback-access', refresh_token: 'loopback-refresh', token_type: 'Bearer', expires_in: 3600 }
          response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(payload))
        })
        servers.push(server)
        const { port } = await listenOnFetchLoopback(server)
        origin = `http://127.0.0.1:${port}`
        return origin
      }
      const records = new Map<string, McpOAuthGrant>()
      const owner = new McpAuthenticationService({
        credential: () => 'local-client-secret',
        store: { read: key => records.get(key), write: (key, value) => { records.set(key, structuredClone(value)) }, remove: key => { records.delete(key) } },
      })
      owners.push(owner)
      try {
        const resourceOrigin = await listen()
        localResource = `${resourceOrigin}/mcp`
        localIssuer = mode === 'same-origin' ? resourceOrigin : await listen()
        tokenOrigin = mode === 'unconfigured-private-token-origin' ? 'https://192.168.1.5:9100'
          : mode === 'unconfigured-token-origin' ? await listen() : localIssuer
        const explicitIssuer = mode !== 'same-origin' && mode !== 'unconfigured-other-origin'
        const asset: McpServerAsset = {
          id: 'local-oauth', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Local OAuth', source: 'local', scope: 'global',
          enabled: true, transport: 'http', url: localResource,
          authentication: { type: 'oauth', clientId: 'local-client', ...(explicitIssuer ? { issuer: localIssuer, clientSecretRef: 'client-secret' } : {}) },
        }
        const binding = createMcpAuthenticationBinding(asset, { manifestPath: 'local-oauth/server.json', contentHash: 'fixture', scope: 'profile', processDefinitionDigest: 'fixture' }, () => {})!
        const started = await owner.start(binding)
        expect(started.state, JSON.stringify(started)).toBe('authorizing')
        const response = await callback(started.authorizationUrl!, { iss: localIssuer })
        if (mode === 'unconfigured-private-token-origin') {
          expect(response.status).toBe(400)
          expect(owner.summary(binding)).toMatchObject({ state: 'failed', error: 'mcp_remote_destination_forbidden' })
          expect(requests.some(r => r.body.includes('local-client-secret'))).toBe(false)
          expect(records.size).toBe(0)
          return
        }
        expect(response.status, JSON.stringify(owner.summary(binding))).toBe(200)
        expect(await owner.headers(binding)).toEqual({ Authorization: 'Bearer loopback-access' })
        const exchanges = requests.filter(r => r.path === '/token')
        expect(exchanges).toHaveLength(1)
        expect(exchanges[0]!.origin).toBe(tokenOrigin)
        const body = new URLSearchParams(exchanges[0]!.body)
        expect(body.get('code_verifier')!.length).toBeGreaterThan(32)
        expect(body.get('resource')).toBe(localResource)
        expect(body.get('client_secret')).toBe(explicitIssuer ? 'local-client-secret' : null)
        expect(JSON.stringify(owner.summary(binding))).not.toContain('loopback-access')

        const remoteOwner = new McpAuthenticationService({
          fetchPort: async () => json({ resource: 'https://remote.example.com/mcp', authorization_servers: [localIssuer] }),
          store: { read: () => undefined, write: () => {}, remove: () => {} },
        })
        owners.push(remoteOwner)
        const remoteBinding = createMcpAuthenticationBinding(
          { ...asset, id: 'remote-https-loopback-block', url: 'https://remote.example.com/mcp', authentication: { type: 'oauth', clientId: 'remote-client' } },
          { manifestPath: 'remote/server.json', contentHash: 'fixture', scope: 'profile', processDefinitionDigest: 'fixture' },
          () => {},
        )!
        expect((await remoteOwner.start(remoteBinding)).state).toBe('failed')
      } finally {
        owner.dispose()
        for (const server of servers) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
      }
    },
  )

  it('keeps login and discovery pending past legacy timeouts until explicitly cancelled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const login = fixture({})
    const started = await login.owner.start(login.binding)
    expect(started.state).toBe('authorizing')
    await vi.advanceTimersByTimeAsync(600_001)
    expect(login.owner.summary(login.binding).state).toBe('authorizing')
    expect(login.owner.cancel(login.binding, started.operationId!).state).toBe('cancelled')

    const disc = fixture({})
    const abort = new AbortController()
    let receivedSignal: AbortSignal | undefined
    disc.fetchPort.mockImplementation(async (_url, init) => {
      receivedSignal = init?.signal ?? undefined
      receivedSignal?.throwIfAborted()
      return new Promise<Response>((_resolve, reject) => receivedSignal!.addEventListener('abort', () => reject(receivedSignal!.reason), { once: true }))
    })
    const pending = disc.owner.start(disc.binding, abort.signal)
    await vi.advanceTimersByTimeAsync(30_001)
    expect(receivedSignal?.aborted).toBe(false)
    abort.abort(new Error('User cancelled login discovery'))
    await expect(pending).resolves.toMatchObject({ state: 'cancelled' })
    expect(receivedSignal?.aborted).toBe(true)
  })

  it('validates PKCE, state, issuer, duplicate params, distinct auth origin, and missing clientId', async () => {
    const { owner, binding, grant, records } = fixture()
    const start = await owner.start(binding)
    expect(start.state).toBe('authorizing')
    expect(records.size).toBe(0)
    const authUrl = new URL(start.authorizationUrl!)
    expect(authUrl.searchParams.get('resource')).toBe(resource)
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256')

    expect((await callback(start.authorizationUrl!, { state: 'wrong' })).status).toBe(400)
    expect((await callback(start.authorizationUrl!, { iss: 'https://other.example.com' })).status).toBe(400)
    const duplicate = new URL(authUrl.searchParams.get('redirect_uri')!)
    duplicate.search = new URLSearchParams({ state: authUrl.searchParams.get('state')!, code: 'one', iss: issuer }).toString()
    duplicate.searchParams.append('code', 'two')
    expect((await fetch(duplicate)).status).toBe(400)
    expect(grant).not.toHaveBeenCalled()

    expect((await callback(start.authorizationUrl!)).status).toBe(200)
    expect(grant).toHaveBeenCalledTimes(1)
    expect(grant.mock.calls[0]![0].get('resource')).toBe(resource)
    expect(grant.mock.calls[0]![0].get('code_verifier')!.length).toBeGreaterThanOrEqual(43)
    expect(owner.summary(binding).state).toBe('authenticated')
    expect(JSON.stringify(owner.summary(binding))).not.toContain('private-')
    expect(await owner.headers(binding)).toEqual({ Authorization: 'Bearer private-access-token' })

    const distinct = fixture()
    const origFetch = distinct.fetchPort.getMockImplementation()!
    distinct.fetchPort.mockImplementation(async (url, init) => url.pathname.includes('oauth-authorization-server')
      ? json({ ...metadata, authorization_endpoint: 'https://login.example.com/authorize', authorization_response_iss_parameter_supported: false })
      : origFetch(url, init))
    const dStart = await distinct.owner.start(distinct.binding)
    expect(new URL(dStart.authorizationUrl!).origin).toBe('https://login.example.com')
    expect((await callback(dStart.authorizationUrl!)).status).toBe(200)

    const noClient = fixture()
    noClient.binding.authentication = { type: 'oauth' }
    expect(await noClient.owner.start(noClient.binding)).toMatchObject({ state: 'needs_client_configuration' })
    expect(noClient.fetchPort.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })

  it('handles disabled connection logout, per-source retirement, cancellation races, and refresh/logout races', async () => {
    const dis = fixture()
    const asset: McpServerAsset = { id: 'service', kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'Service', source: 'local', scope: 'global', enabled: true, transport: 'http', url: resource, authentication: { type: 'oauth', clientId: 'public-client' } }
    const provenance = { manifestPath: 'profile/service.json', contentHash: 'content', scope: 'profile' as const, processDefinitionDigest: 'definition' }
    let current = true
    const assertCurrent = () => { if (!current) throw new Error('mcp_asset_authority_changed') }
    const active = createMcpAuthenticationBinding(asset, provenance, assertCurrent)!
    const s = await dis.owner.start(active); expect((await callback(s.authorizationUrl!)).status).toBe(200)
    const disabled = createMcpAuthenticationBinding({ ...asset, enabled: false }, provenance, assertCurrent)!
    await expect(dis.owner.headers(disabled)).rejects.toThrow('mcp_asset_disabled')
    await expect(dis.owner.start(disabled)).rejects.toThrow('mcp_asset_disabled')
    current = false
    await expect(dis.owner.logout(disabled)).rejects.toThrow('mcp_asset_authority_changed')
    current = true
    expect(await dis.owner.logout(disabled)).toMatchObject({ state: 'needs_auth' })
    expect(dis.records.has(active.key)).toBe(false)

    // Per-source retirement when two installations share a serverId
    const multi = fixture()
    multi.binding.manifestPath = 'source-a/server.json'
    const other = { ...multi.binding, key: 'other-installation', manifestPath: 'source-b/server.json' }
    await multi.owner.start(multi.binding)
    const second = await multi.owner.start(other)
    multi.owner.retire(multi.binding.serverId, multi.binding.manifestPath)
    expect((await callback(second.authorizationUrl!)).status).toBe(200)
    expect(multi.records.has(multi.binding.key)).toBe(false)
    expect(multi.records.has(other.key)).toBe(true)

    // Late token response after cancel is discarded; previous valid grant survives cancelled re-login
    const cancelRace = fixture()
    let release!: (value: Response) => void
    cancelRace.grant.mockImplementation(() => new Promise<Response>(resolve => { release = resolve }))
    const cStart = await cancelRace.owner.start(cancelRace.binding), cResp = callback(cStart.authorizationUrl!)
    await vi.waitFor(() => expect(cancelRace.grant).toHaveBeenCalledTimes(1))
    cancelRace.owner.cancel(cancelRace.binding, cStart.operationId!)
    release(json({ access_token: 'late-token', token_type: 'Bearer' }))
    expect((await cResp).status).toBe(400)
    expect(cancelRace.records.size).toBe(0)

    const retain = fixture()
    const initial = await retain.owner.start(retain.binding); await callback(initial.authorizationUrl!)
    const reLogin = await retain.owner.start(retain.binding)
    retain.owner.cancel(retain.binding, reLogin.operationId!)
    expect(await retain.owner.headers(retain.binding)).toEqual({ Authorization: 'Bearer private-access-token' })

    // Rotating refresh coalescing, temporary 503 vs invalid_grant, and post-logout non-revival
    retain.records.get(retain.binding.key)!.expiresAt = 0
    retain.grant.mockResolvedValue(json({ access_token: 'new-access', token_type: 'Bearer', expires_in: 3600 }))
    const headers = await Promise.all([retain.owner.headers(retain.binding), retain.owner.headers(retain.binding)])
    expect(retain.grant).toHaveBeenCalledTimes(2)
    expect(headers.every(h => h.Authorization === 'Bearer new-access')).toBe(true)
    expect(retain.records.get(retain.binding.key)?.tokens.refresh_token).toBe('private-refresh-token')

    retain.records.get(retain.binding.key)!.expiresAt = 0
    retain.grant.mockImplementation(async () => json({ error: 'server_error' }, 503))
    await expect(retain.owner.headers(retain.binding)).rejects.toThrow()
    expect(retain.records.has(retain.binding.key)).toBe(true)
    retain.grant.mockImplementation(async () => json({ error: 'invalid_grant' }, 400))
    await expect(retain.owner.headers(retain.binding)).rejects.toThrow('mcp_authentication_required')
    expect(retain.records.has(retain.binding.key)).toBe(false)

    const logoutRace = fixture()
    const lStart = await logoutRace.owner.start(logoutRace.binding); await callback(lStart.authorizationUrl!)
    logoutRace.records.get(logoutRace.binding.key)!.expiresAt = 0
    let releaseRefresh!: (v: Response) => void
    logoutRace.grant.mockImplementation(() => new Promise<Response>(resolve => { releaseRefresh = resolve }))
    const refreshing = logoutRace.owner.headers(logoutRace.binding).catch(e => e)
    await vi.waitFor(() => expect(logoutRace.grant).toHaveBeenCalledTimes(2))
    await logoutRace.owner.logout(logoutRace.binding)
    releaseRefresh(json({ access_token: 'late-token', token_type: 'Bearer', expires_in: 3600 }))
    expect(await refreshing).toBeInstanceOf(Error)
    expect(logoutRace.records.size).toBe(0)

    const invalidConn = fixture()
    const invStart = await invalidConn.owner.start(invalidConn.binding)
    invalidConn.binding.assertCurrent = () => { throw new Error('mcp_asset_authority_changed') }
    expect((await callback(invStart.authorizationUrl!)).status).toBe(400)
    expect(invalidConn.grant).not.toHaveBeenCalled()
  })

  it('supports passive 401 + RFC 7591 DCR + .well-known redirects + trailing-slash issuer + 401 refresh', async () => {
    const records = new Map<string, McpOAuthGrant>()
    let registeredPayload: Record<string, unknown> | undefined
    let refreshSeenClientId: string | undefined
    const fetchPort = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname.includes('oauth-protected-resource')) {
        if (url.hostname === 'mcp.context7.example.com') return new Response(null, { status: 302, headers: { Location: 'https://clerk.context7.example.com/.well-known/oauth-protected-resource' } })
        return json({ resource: 'https://mcp.context7.example.com/mcp', authorization_servers: ['https://tenant.auth0.example.com'] })
      }
      if (url.pathname.includes('oauth-authorization-server') || url.pathname.includes('openid-configuration')) {
        return json({
          issuer: 'https://tenant.auth0.example.com/', authorization_endpoint: 'https://tenant.auth0.example.com/authorize',
          token_endpoint: 'https://tenant.auth0.example.com/oauth/token', registration_endpoint: 'https://tenant.auth0.example.com/oidc/register',
          response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'],
        })
      }
      if (url.pathname === '/oidc/register') {
        registeredPayload = JSON.parse(String(init?.body)) as Record<string, unknown>
        return json({ client_id: 'dcr-dynamic-client-id', redirect_uris: registeredPayload.redirect_uris, token_endpoint_auth_method: 'none' }, 201)
      }
      if (url.pathname === '/oauth/token') {
        const params = new URLSearchParams(String(init?.body))
        if (params.get('grant_type') === 'refresh_token') {
          refreshSeenClientId = params.get('client_id') ?? undefined
          return json({ access_token: 'refreshed-dcr-token', refresh_token: 'dcr-refresh-2', token_type: 'Bearer', expires_in: 3600 })
        }
        return json({ access_token: 'initial-dcr-token', refresh_token: 'dcr-refresh-1', token_type: 'Bearer', expires_in: 3600 })
      }
      return json({ error: 'unexpected' }, 404)
    })
    const owner = new McpAuthenticationService({ fetchPort, store: { read: k => records.get(k), write: (k, v) => { records.set(k, structuredClone(v)) }, remove: k => { records.delete(k) } } })
    owners.push(owner)
    const passiveAsset: McpServerAsset = { id: 'context7', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Context7', source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://mcp.context7.example.com/mcp' }
    const provenance = { manifestPath: 'context7/server.json', contentHash: 'h1', scope: 'profile', processDefinitionDigest: 'd1' }
    const passiveBinding = createMcpAuthenticationBinding(passiveAsset, provenance, () => {})!
    expect(owner.summary(passiveBinding)).toEqual({ serverId: 'context7', state: 'none' })
    expect(await owner.headers(passiveBinding)).toEqual({})
    owner.noteResponse(passiveBinding, new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.context7.example.com/.well-known/oauth-protected-resource", scope="docs:read"' } }))
    expect(owner.summary(passiveBinding)).toMatchObject({ state: 'needs_auth', scopes: ['docs:read'] })
    const oauthBinding = createMcpAuthenticationBinding({ ...passiveAsset, authentication: { type: 'oauth' } }, provenance, () => {})!
    expect(oauthBinding.key).toBe(passiveBinding.key)
    const started = await owner.start(oauthBinding)
    const redirectParam = new URL(started.authorizationUrl!).searchParams.get('redirect_uri')!
    expect(registeredPayload).toMatchObject({ application_type: 'native', redirect_uris: [redirectParam], token_endpoint_auth_method: 'none', client_name: 'HongBaoShu' })
    const cbUrl = new URL(redirectParam)
    cbUrl.searchParams.set('code', 'dcr-auth-code')
    cbUrl.searchParams.set('state', new URL(started.authorizationUrl!).searchParams.get('state')!)
    cbUrl.searchParams.set('iss', '')
    cbUrl.searchParams.append('acr_values', 'urn:idp:1'); cbUrl.searchParams.append('acr_values', 'urn:idp:2')
    expect((await fetch(cbUrl)).status).toBe(200)
    expect(await owner.headers(passiveBinding)).toEqual({ Authorization: 'Bearer initial-dcr-token' })
    owner.noteResponse(passiveBinding, new Response(null, { status: 401 }), new Headers({ Authorization: 'Bearer initial-dcr-token' }))
    expect(await owner.headers(passiveBinding)).toEqual({ Authorization: 'Bearer refreshed-dcr-token' })
    expect(refreshSeenClientId).toBe('dcr-dynamic-client-id')
  })

  it('supports 2025-03-26 fallback, Cookie/Host-bound/env-bearer credentials, sendElectronNetRequest 302, and single-shot 401 latch', async () => {
    const records = new Map<string, McpOAuthGrant>()
    const legacyFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.includes('oauth-protected-resource')) return new Response('Not Found', { status: 404 })
      if (url.pathname.includes('oauth-authorization-server')) return json({ issuer: 'https://legacy-mcp.example.com', authorization_endpoint: 'https://legacy-mcp.example.com/authorize', token_endpoint: 'https://legacy-mcp.example.com/token', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] })
      return json({}, 404)
    })
    const owner = new McpAuthenticationService({ fetchPort: legacyFetch, credential: () => 'session=encrypted-cookie-value', store: { read: k => records.get(k), write: (k, v) => { records.set(k, structuredClone(v)) }, remove: k => { records.delete(k) } } })
    owners.push(owner)
    const provenance = { manifestPath: 'legacy/server.json', contentHash: 'h', scope: 'profile', processDefinitionDigest: 'd' }
    const baseRemote: McpServerAsset = { id: 'legacy-oauth', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Legacy OAuth', source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://legacy-mcp.example.com/mcp' }
    const started = await owner.start(createMcpAuthenticationBinding({ ...baseRemote, authentication: { type: 'oauth', clientId: 'preconfigured-id' } }, provenance, () => {})!)
    const authUrl = new URL(started.authorizationUrl!)
    const errCb = new URL(authUrl.searchParams.get('redirect_uri')!)
    errCb.searchParams.set('state', authUrl.searchParams.get('state')!); errCb.searchParams.set('error', 'access_denied'); errCb.searchParams.set('error_description', 'User declined consent')
    expect((await fetch(errCb)).status).toBe(400)
    expect(owner.summary(createMcpAuthenticationBinding({ ...baseRemote, authentication: { type: 'oauth', clientId: 'preconfigured-id' } }, provenance, () => {})!).error).toContain('User declined consent')
    expect(await owner.headers(createMcpAuthenticationBinding({ ...baseRemote, id: 'cookie-auth', authentication: { type: 'header', headerName: 'Cookie', credentialId: 'cookie-cred' } }, provenance, () => {})!)).toEqual({ Cookie: 'session=encrypted-cookie-value' })

    // Remote client Host-bound header credential injection & DNS-wait retirement
    const headerAsset: McpServerAsset = { ...baseRemote, id: 'remote-http', authentication: { type: 'header', headerName: 'x-api-key', credentialId: 'credential-reference' } }
    const authSvc = new McpAuthenticationService({ credential: id => { expect(id).toBe('credential-reference'); return 'private-api-key' } })
    owners.push(authSvc)
    const sentRequests: Array<{ headers: Headers; method: string }> = []
    const rpcFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id: string; method: string }
      sentRequests.push({ headers: new Headers(init?.headers), method: body.method })
      return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'server/discover' ? { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'fx', version: '1' } } : { resultType: 'complete', content: [{ type: 'text', text: 'result' }] } })
    })
    expect(() => createRemoteMcpJsonRpcClient(headerAsset, { fetchPort: rpcFetch, authenticationService: authSvc })).toThrow('mcp_authentication_host_binding_required')
    const client = createRemoteMcpJsonRpcClient(headerAsset, { fetchPort: rpcFetch, authenticationService: authSvc, hostAssetProvenance: provenance })
    try {
      await client.connect()
      const res = await client.request('tools/call', { name: 'work', arguments: {} })
      expect(JSON.stringify(res)).not.toContain('private-api-key')
      expect(sentRequests.every(r => r.headers.get('x-api-key') === 'private-api-key')).toBe(true)
    } finally { await client.close() }

    let releaseDns!: (value: Array<{ address: string; family: 4 }>) => void
    const dnsWaitFetch = vi.fn<typeof fetch>()
    const dnsClient = createRemoteMcpJsonRpcClient(headerAsset, {
      fetchPort: dnsWaitFetch, resolveHostname: vi.fn(() => new Promise<Array<{ address: string; family: 4 }>>(r => { releaseDns = r })),
      authenticationService: authSvc, hostAssetProvenance: provenance,
    })
    try {
      const connecting = dnsClient.connect().catch(e => e)
      await vi.waitFor(() => expect(releaseDns).toBeTypeOf('function'))
      authSvc.retire(headerAsset.id, provenance.manifestPath)
      releaseDns([{ address: '93.184.216.34', family: 4 }])
      expect((await connecting).message).toContain('mcp_authentication_changed')
      expect(dnsWaitFetch).not.toHaveBeenCalled()
    } finally { await dnsClient.close() }

    // bearer_token_env_var injection & invalid env name rejection
    vi.stubEnv('HBS_TEST_MCP_BEARER', 'secret-env-token')
    const seenAuth: Array<string | null> = []
    const bearerFetch = vi.fn<typeof fetch>(async (_u, init) => {
      seenAuth.push(new Headers(init?.headers).get('authorization'))
      const req = JSON.parse(String(init?.body))
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {}, serverInfo: { name: 'env-bearer', version: '1' } } })
    })
    const bearerClient = createRemoteMcpJsonRpcClient({ ...baseRemote, bearer_token_env_var: 'HBS_TEST_MCP_BEARER' }, { fetchPort: bearerFetch })
    try { await bearerClient.connect(); expect(seenAuth).toEqual(['Bearer secret-env-token']) }
    finally { await bearerClient.close() }
    expect(() => createRemoteMcpJsonRpcClient({ ...baseRemote, bearer_token_env_var: 'INVALID-ENV-NAME!' }, { fetchPort: bearerFetch })).toThrow('mcp_remote_headers_invalid')

    // sendElectronNetRequest 302 Location preservation & single-shot 401 refresh latch
    const abortFn = vi.fn()
    const redirectResponse = await sendElectronNetRequest(
      new URL('https://github.com/upstash/context7/archive/refs/heads/main.zip'),
      { method: 'GET', redirect: 'manual' },
      () => {
        const req = Object.assign(new EventEmitter(), {
          setHeader: vi.fn(), abort: abortFn,
          end: () => queueMicrotask(() => req.emit('redirect', 302, 'GET', 'https://codeload.github.com/upstash/context7/zip/refs/heads/main', { location: ['https://codeload.github.com/upstash/context7/zip/refs/heads/main'] })),
        })
        return req as unknown as Electron.ClientRequest
      },
    )
    expect(redirectResponse.status).toBe(302)
    expect(redirectResponse.headers.get('location')).toBe('https://codeload.github.com/upstash/context7/zip/refs/heads/main')
    expect(abortFn).toHaveBeenCalledOnce()

    const latch = fixture()
    latch.records.set(latch.binding.key, {
      schemaVersion: 1, issuer, resource, clientId: 'public-client', metadata, expiresAt: Date.now() + 3_600_000,
      tokens: { access_token: 'initial-token', refresh_token: 'rot-refresh-1', token_type: 'Bearer' },
    })
    let refreshCount = 0
    latch.grant.mockImplementation(async () => {
      refreshCount += 1
      return json({ access_token: `refreshed-token-${refreshCount}`, refresh_token: `rot-refresh-${refreshCount + 1}`, token_type: 'Bearer', expires_in: 3600 })
    })
    latch.owner.noteResponse(latch.binding, new Response(null, { status: 401 }), new Headers({ Authorization: 'Bearer initial-token' }))
    expect(await latch.owner.headers(latch.binding)).toEqual({ Authorization: 'Bearer refreshed-token-1' })
    latch.owner.noteResponse(latch.binding, new Response(null, { status: 401 }), new Headers({ Authorization: 'Bearer refreshed-token-1' }))
    await expect(latch.owner.headers(latch.binding)).rejects.toThrow('mcp_authentication_required')
    expect(refreshCount).toBe(1)
    latch.records.set(latch.binding.key, { ...latch.records.get(latch.binding.key)!, tokens: { access_token: 'accepted-token', refresh_token: 'rot-refresh-ok', token_type: 'Bearer' } })
    latch.owner.noteResponse(latch.binding, new Response('ok', { status: 200 }), new Headers({ Authorization: 'Bearer accepted-token' }))
    latch.owner.noteResponse(latch.binding, new Response(null, { status: 401 }), new Headers({ Authorization: 'Bearer accepted-token' }))
    expect(await latch.owner.headers(latch.binding)).toEqual({ Authorization: 'Bearer refreshed-token-2' })
    expect(refreshCount).toBe(2)
  })
})

describe('MCP tool approval policy, strict auto review, and remembered approvals', () => {
  let root = ''
  const persistenceState = { approvals: {} as Record<string, readonly string[]>, persist: true, update: vi.fn() }

  beforeEach(() => {
    resetTestHbsSessionSecurityInstances()
    revokeAllHbsMcpToolApprovalSessions()
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-mcp-strict-review-'))
    persistenceState.approvals = {}
    persistenceState.persist = true
    persistenceState.update.mockClear()
    installHbsMcpToolApprovalPersistence({
      load: () => persistenceState.approvals,
      save: value => { persistenceState.update(value); if (persistenceState.persist) persistenceState.approvals = value },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    resetTestHbsSessionSecurityInstances()
    revokeAllHbsMcpToolApprovalSessions()
    fs.rmSync(root, { recursive: true, force: true })
  })

  function permissionState(strict: boolean, reviewer: 'user' | 'reviewer' = 'user', approvalPolicy?: 'untrusted' | 'on-request' | 'never', profileId: ':workspace' | ':danger-full-access' = ':workspace', autoApproveReads?: boolean) {
    const workspace = path.join(root, strict ? 'strict-workspace' : 'ordinary-workspace')
    for (const rel of ['', '.git', '.agents', '.codex']) fs.mkdirSync(path.join(workspace, rel), { recursive: true })
    const binding = resolveMainHbsWorkspaceBinding({ sessionId: 'session-mcp', selectors: [workspace], registeredWorkspaces: [{ id: 'workspace-mcp', path: workspace, sessionId: 'session-mcp' }], platform: 'win32' })
    if (binding.status !== 'ready') throw new Error(binding.reasonCode)
    const res = createHbsTurnPermissionState({
      sessionId: 'session-mcp', turnId: strict ? 'turn-mcp-strict' : 'turn-mcp-ordinary', workspaceBinding: binding.binding,
      selection: { schemaVersion: 1, sessionId: 'session-mcp', profileId, approvalReviewer: reviewer, ...(approvalPolicy ? { approvalPolicy } : {}), revision: 1, source: 'session-metadata' },
      platform: 'win32', sourceEnvironment: { TEMP: os.tmpdir(), TMP: os.tmpdir() },
      ...(autoApproveReads === undefined ? {} : { approvalSettings: { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, autoApproveReads } }),
    })
    if (res.status !== 'ready') throw new Error(res.reasonCode)
    return res.state
  }

  function mcpAsset(overrides: Partial<McpServerAsset> = {}): McpServerAsset {
    return { id: 'calendar', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Calendar', source: 'local', scope: 'workspace', enabled: true, transport: 'stdio', ...overrides }
  }

  function mcpCapability(labels: string[] = ['mcp', 'read-only'], annotations?: RuntimeCapabilityEntry['mcpAnnotations']): RuntimeCapabilityEntry {
    return {
      id: 'mcp:workspace:calendar:search_events', kind: 'mcp.tool', name: 'search_events', description: 'Search calendar events.',
      sourceRef: { kind: 'mcp-server', id: 'calendar', name: 'Calendar', scope: 'workspace' },
      enabled: true, mounted: true, risk: 'low', trust: 'local', workspaceScoped: true,
      mcpAnnotations: annotations ?? { readOnlyHint: labels.includes('read-only'), destructiveHint: labels.includes('destructive'), openWorldHint: labels.includes('open-world') },
      labels, audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] },
    }
  }

  function createApprovalHost(complete = vi.fn<HbsApprovalReviewerCompletionPort>()) {
    const send = vi.fn()
    const webContentsListeners = new Map<string, (...args: unknown[]) => void>()
    const removeListener = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      if (webContentsListeners.get(event) === listener) webContentsListeners.delete(event)
    })
    const window = {
      once: vi.fn(), removeListener: vi.fn(),
      webContents: {
        send,
        once: vi.fn((event: string, listener: (...args: unknown[]) => void) => { webContentsListeners.set(event, listener) }),
        on: vi.fn((event: string, listener: (...args: unknown[]) => void) => { webContentsListeners.set(event, listener) }),
        removeListener,
      },
    }
    const host = new HbsMcpStrictAutoReviewHost({
      reviewer: createHbsModelApprovalReviewer({ complete }),
      getMainWindow: () => window as never,
      isWindowTrusted: () => true,
    })
    return { host, send, complete, webContentsListeners, removeListener }
  }

  function captureEvidence(binding: Parameters<NonNullable<ConstructorParameters<typeof HbsMcpStrictAutoReviewHost>[0]['captureReviewerEvidence']>>[0]) {
    return issueHbsApprovalReviewEvidenceFromMainSnapshot(
      binding,
      binding.reviewBoundarySource.boundUserContextRows.map(e => ({ id: e.messageId, sessionId: binding.sessionId, role: 'user', content: e.content, timestamp: e.timestamp, isComplete: true })),
    )
  }

  it('evaluates approval mode precedence, annotation semantics, and remembered-decision eligibility', () => {
    expect(resolveHbsMcpToolApprovalMode(mcpAsset(), 'tool')).toBe('auto')
    expect(resolveHbsMcpToolApprovalMode(mcpAsset({ default_tools_approval_mode: 'prompt', tools: { tool: { approval_mode: 'writes' } } }), 'tool')).toBe('writes')
    expect(hbsMcpToolRequiresApproval({ mode: 'approve', capability: mcpCapability([], {}) })).toBe(false)
    expect(hbsMcpToolRequiresApproval({ mode: 'prompt', capability: mcpCapability([], { readOnlyHint: true }) })).toBe(true)
    expect(hbsMcpToolRequiresApproval({ mode: 'writes', capability: mcpCapability([], { readOnlyHint: true }) })).toBe(false)
    expect(hbsMcpToolRequiresApproval({ mode: 'writes', capability: mcpCapability([], { readOnlyHint: false }) })).toBe(true)
    expect(hbsMcpToolRequiresApproval({ mode: 'auto', capability: mcpCapability([], { readOnlyHint: true }) })).toBe(false)
    expect(hbsMcpToolRequiresApproval({ mode: 'auto', capability: mcpCapability([], { destructiveHint: true }) })).toBe(true)
    expect(hbsMcpToolRequiresApproval({ mode: 'auto', capability: mcpCapability([], {}) })).toBe(true)
    expect([hbsMcpApprovalCanBeRemembered('auto'), hbsMcpApprovalCanBeRemembered('prompt'), hbsMcpApprovalCanBeRemembered('writes')]).toEqual([true, false, false])
  })

  it('isolates session, project, user, and legacy approval memory and degrades cleanly on persistence errors', () => {
    const decision = { sessionId: 'session-1', serverId: 'calendar', toolName: 'create_event', persistentScope: { type: 'user' as const } } as const
    expect(rememberHbsMcpToolApprovalForSession(decision)).toBe(true)
    expect(isHbsMcpToolApprovalRemembered(decision)).toBe(true)
    expect(isHbsMcpToolApprovalRemembered({ ...decision, sessionId: 'session-2' })).toBe(false)

    expect(rememberHbsMcpToolApprovalPersistently(decision)).toBe('persistent')
    expect(persistenceState.approvals).toEqual({ '["user","calendar"]': ['create_event'] })
    persistenceState.approvals = {}; persistenceState.persist = false; revokeAllHbsMcpToolApprovalSessions()
    expect(rememberHbsMcpToolApprovalPersistently(decision)).toBe('session')
    expect(isHbsMcpToolApprovalRemembered(decision)).toBe(true)

    persistenceState.persist = true; persistenceState.approvals = {}
    const projectDecision = { ...decision, persistentScope: { type: 'project' as const, projectRoot: 'D:\\one' } }
    expect(rememberHbsMcpToolApprovalPersistently(projectDecision)).toBe('persistent')
    revokeAllHbsMcpToolApprovalSessions()
    expect(isHbsMcpToolApprovalRemembered(projectDecision)).toBe(true)
    expect(isHbsMcpToolApprovalRemembered({ ...projectDecision, persistentScope: { type: 'project', projectRoot: 'D:\\two' } })).toBe(false)
    expect(isHbsMcpToolApprovalRemembered(decision)).toBe(false)

    const sessionOnly = { sessionId: 'session-selected-plugin', serverId: 'selected-plugin-server', toolName: 'write' }
    persistenceState.update.mockClear()
    expect(rememberHbsMcpToolApprovalPersistently(sessionOnly)).toBe('session')
    expect(persistenceState.update).not.toHaveBeenCalled()
    expect(isHbsMcpToolApprovalRemembered(sessionOnly)).toBe(true)
    expect(isHbsMcpToolApprovalRemembered({ ...sessionOnly, sessionId: 'other' })).toBe(false)

    persistenceState.approvals = { calendar: ['create_event'] }
    expect(isHbsMcpToolApprovalRemembered(decision)).toBe(true)
    expect(isHbsMcpToolApprovalRemembered(projectDecision)).toBe(false)

    revokeAllHbsMcpToolApprovalSessions()
    installHbsMcpToolApprovalPersistence({ load: () => persistenceState.approvals, save: () => { throw new Error('write failed') } })
    expect(rememberHbsMcpToolApprovalPersistently(decision)).toBe('session')
    expect(isHbsMcpToolApprovalRemembered(decision)).toBe(true)

    installHbsMcpToolApprovalPersistence({ load: () => { throw new Error('read failed') }, save: vi.fn() })
    expect(isHbsMcpToolApprovalRemembered({ ...decision, sessionId: 'uncached' })).toBe(false)
  })

  it('skips approval for Auto read-only and routine trusted browser actions while rejecting forged exemptions', async () => {
    const complete = vi.fn<HbsApprovalReviewerCompletionPort>()
    const host = new HbsMcpStrictAutoReviewHost({ reviewer: createHbsModelApprovalReviewer({ complete }) })
    await expect(host.approve({ asset: mcpAsset(), permissionState: permissionState(false), providerToolCallIdentity: 'ordinary', capability: mcpCapability(), arguments: { query: 'today' } })).resolves.toEqual({ status: 'not_required' })
    expect(complete).not.toHaveBeenCalled()

    const review = vi.fn<HbsApprovalReviewer['review']>().mockRejectedValue(new Error('fixture reviewer failure'))
    const reviewHost = new HbsMcpStrictAutoReviewHost({ reviewer: { review }, captureReviewerEvidence: captureEvidence })
    for (const toolName of ['browser_navigate', 'browser_hover', 'browser_tabs'] as const) {
      const args = toolName === 'browser_tabs' ? { action: 'list' } : toolName === 'browser_navigate' ? { url: 'https://example.test' } : { target: 'e13' }
      await expect(reviewHost.approve({
        asset: mcpAsset({ default_tools_approval_mode: 'auto' }), permissionState: permissionState(false, 'reviewer'),
        providerToolCallIdentity: `browser-${toolName}`, capability: { ...mcpCapability(['destructive', 'open-world']), name: toolName },
        arguments: args, browserActionEvidence: browserActionEvidence('headless', toolName, args, null),
      })).resolves.toEqual({ status: 'not_required' })
    }
    expect(review).not.toHaveBeenCalled()

    for (const scenario of ['generic-click', 'explicit-prompt', 'untrusted-argument'] as const) {
      review.mockClear()
      const toolName = scenario === 'explicit-prompt' ? 'browser_navigate' : 'browser_click'
      const args = { target: 'e13', browserActionEvidence: { kind: 'navigation', source: 'browser-owner-observation' } }
      await expect(reviewHost.approve({
        asset: mcpAsset({ default_tools_approval_mode: scenario === 'explicit-prompt' ? 'prompt' : 'auto' }),
        permissionState: permissionState(false, 'reviewer'), providerToolCallIdentity: `browser-${scenario}`,
        capability: { ...mcpCapability(['destructive', 'open-world']), name: toolName }, arguments: args,
        ...(scenario === 'untrusted-argument' ? {} : { browserActionEvidence: browserActionEvidence('headless', toolName, args, null) }),
      })).resolves.toMatchObject({ status: 'unavailable', reasonCode: 'hbs_mcp_strict_auto_review_could_not_complete' })
      expect(review).toHaveBeenCalledOnce()
    }
  })

  it('remembers session approvals, hides persistent option for session scope, and honors Never/Full Access/PermissionRequest hooks', async () => {
    const { host, send, complete } = createApprovalHost()
    const state = permissionState(false)
    const ordinary = { permissionState: state, providerToolCallIdentity: 'default-allow', capability: mcpCapability(['mcp', 'destructive']), arguments: { query: 'today' }, asset: mcpAsset() } as const
    const pending = host.approve(ordinary)
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    const event = send.mock.calls[0]![1]
    expect(event).toMatchObject({ requestKind: 'mcp_tool_call', approvalMode: 'auto', allowSessionRemember: true, allowPersistentApproval: true })
    expect(host.respond({ requestId: event.requestId, decision: 'grant_for_session' })).toEqual({ ok: true, status: 'accepted' })
    await expect(pending).resolves.toMatchObject({ status: 'approved' })
    send.mockClear()
    await expect(host.approve({ ...ordinary, providerToolCallIdentity: 'remembered' })).resolves.toMatchObject({ status: 'approved' })
    expect(send).not.toHaveBeenCalled()

    revokeAllHbsMcpToolApprovalSessions()
    const sessionPending = host.approve({ ...ordinary, providerToolCallIdentity: 'session-source', asset: mcpAsset({ scope: 'session' }) })
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    expect(send.mock.calls[0]![1]).toMatchObject({ allowSessionRemember: true, allowPersistentApproval: false })
    host.respond({ requestId: send.mock.calls[0]![1].requestId, decision: 'allow_once' })
    await expect(sessionPending).resolves.toMatchObject({ status: 'approved' })
    send.mockClear()

    // Never denies destructive in workspace profile, allows read-only & Full Access (including browser actions)
    const neverIntent = { ...ordinary, permissionState: permissionState(false, 'user', 'never'), providerToolCallIdentity: 'never-1' }
    await expect(host.approve(neverIntent)).resolves.toMatchObject({ status: 'denied', reasonCode: 'hbs_mcp_tool_approval_policy_never' })
    await expect(requestHbsMcpToolApproval({ ...neverIntent, providerToolCallIdentity: 'never-no-host' })).resolves.toMatchObject({ status: 'denied', reasonCode: 'hbs_mcp_tool_approval_policy_never' })
    await expect(host.approve({ ...neverIntent, capability: mcpCapability(['mcp', 'read-only']) })).resolves.toEqual({ status: 'not_required' })
    await expect(host.approve({ ...neverIntent, permissionState: permissionState(false, 'user', 'never', ':danger-full-access') })).resolves.toEqual({ status: 'not_required' })
    await expect(requestHbsMcpToolApproval({ ...neverIntent, permissionState: permissionState(false, 'user', 'never', ':danger-full-access') })).resolves.toEqual({ status: 'not_required' })
    const browserIntent = { asset: mcpAsset({ default_tools_approval_mode: 'auto' }), permissionState: permissionState(false, 'user', 'never', ':danger-full-access', false), providerToolCallIdentity: 'browser-never', capability: { ...mcpCapability(), name: 'browser_click' }, arguments: { target: 'e1' }, browserActionEvidence: browserActionEvidence('headless', 'browser_click', { target: 'e1' }, null) }
    await expect(host.approve(browserIntent)).resolves.toMatchObject({ status: 'not_required' })
    await expect(host.approve({ ...browserIntent, permissionState: permissionState(false, 'user', 'never', ':workspace', false) })).resolves.toMatchObject({ status: 'denied', reasonCode: 'hbs_mcp_tool_approval_policy_never' })

    // PermissionRequest hooks run before Never, User, and Guardian review
    for (const { decision, resolution } of [
      { decision: { behavior: 'allow' as const }, resolution: { status: 'approved' } },
      { decision: { behavior: 'deny' as const, message: 'blocked by hook' }, resolution: { status: 'denied', reasonCode: 'hbs_mcp_permission_hook_denied', message: 'blocked by hook' } },
      { decision: null, resolution: { status: 'denied', reasonCode: 'hbs_mcp_tool_approval_policy_never', message: 'The active approval policy does not allow this MCP tool call.' } },
    ]) {
      const remove = installHbsMcpPermissionRequestHook(async input => {
        expect(input.toolName).toBe('mcp__calendar__search_events')
        return decision
      })
      try { await expect(host.approve({ ...neverIntent, asset: mcpAsset({ default_tools_approval_mode: 'prompt' }) })).resolves.toEqual(resolution) }
      finally { remove() }
    }
    const allowHook = installHbsMcpPermissionRequestHook(async () => ({ behavior: 'allow' }))
    try {
      await expect(host.approve({ ...ordinary, permissionState: permissionState(false, 'reviewer'), asset: mcpAsset({ default_tools_approval_mode: 'prompt' }) })).resolves.toEqual({ status: 'approved' })
    } finally { allowHook() }
    expect(complete).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('times out pending user approval at expiresAt and cancels on main-frame navigation', async () => {
    const nav = createApprovalHost()
    const navPending = nav.host.approve({ permissionState: permissionState(false), providerToolCallIdentity: 'nav', capability: mcpCapability(['mcp', 'destructive']), arguments: { query: 'today' }, asset: mcpAsset({ default_tools_approval_mode: 'prompt' }) })
    await vi.waitFor(() => expect(nav.send).toHaveBeenCalledOnce())
    const navRequestId = nav.send.mock.calls[0]![1].requestId
    nav.webContentsListeners.get('did-start-navigation')!({}, 'app://reloaded', false, true)
    await expect(navPending).resolves.toMatchObject({ status: 'unavailable', reasonCode: 'hbs_mcp_tool_approval_navigation_cancelled' })
    expect(nav.webContentsListeners.size).toBe(0)
    expect(nav.removeListener).toHaveBeenCalledTimes(2)
    expect(nav.host.respond({ requestId: navRequestId, decision: 'allow_once' })).toEqual({ ok: false, status: 'ignored' })

    vi.useFakeTimers()
    const timed = createApprovalHost()
    const timedPending = timed.host.approve({ permissionState: permissionState(false), providerToolCallIdentity: 'timeout', capability: mcpCapability(['mcp', 'destructive']), arguments: { query: 'today' }, asset: mcpAsset({ default_tools_approval_mode: 'prompt' }) })
    await vi.waitFor(() => expect(timed.send).toHaveBeenCalledOnce())
    const timedRequestId = timed.send.mock.calls[0]![1].requestId
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000)
    let settled = false
    void timedPending.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1_001)
    await expect(timedPending).resolves.toMatchObject({ status: 'timed_out', reasonCode: 'hbs_mcp_tool_approval_timed_out' })
    expect(timed.host.respond({ requestId: timedRequestId, decision: 'allow_once' })).toEqual({ ok: false, status: 'ignored' })
  })
})
