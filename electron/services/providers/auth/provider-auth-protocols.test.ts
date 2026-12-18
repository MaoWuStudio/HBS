// SPDX-License-Identifier: MPL-2.0
import { createHash, verify } from 'node:crypto'
import { get, type Server } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { googleVertexBaseUrl, resolveProviderCredentialRouteBaseUrl } from '@shared/providers/googleVertex'
import { UNREADABLE_PROVIDER_ROUTE_ENDPOINT } from '@shared/providers/providerDefaults'

const fixture = vi.hoisted(() => ({
  interceptHttp: false,
  fetch: vi.fn<typeof fetch>(),
  listen: vi.fn(),
  open: vi.fn(async (_url: string) => {}),
  quit: undefined as (() => void) | undefined,
  remove: vi.fn(),
  server: undefined as Server | undefined,
  portError: undefined as string | undefined,
  serversCreated: 0,
  storedCredentials: null as import('./provider-oauth').ProviderOAuthCredentials | null,
}))

vi.mock('node:http', async importOriginal => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) => {
      if (!fixture.interceptHttp) return actual.createServer(...args)
      fixture.serversCreated++
      const server = actual.createServer(...args)
      fixture.server = server
      const listen = server.listen.bind(server)
      server.listen = ((port: number, host: string, callback: () => void) => {
        fixture.listen(port, host)
        if (fixture.portError) {
          queueMicrotask(() => server.emit('error', Object.assign(new Error('callback port unavailable'), { code: fixture.portError })))
          return server
        }
        return listen(0, '127.0.0.1', callback)
      }) as Server['listen']
      return server
    },
  }
})

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  shell: { openExternal: fixture.open },
  net: { fetch: fixture.fetch },
  app: {
    getVersion: () => '0.1.0-test',
    once: (_name: string, listener: () => void) => { fixture.quit = listener },
    removeListener: fixture.remove,
  },
}).electronMock)

vi.mock('./provider-auth-store', () => ({
  loadProviderOAuthCredentials: vi.fn(() => fixture.storedCredentials),
  listProviderOAuthCredentials: vi.fn(() => fixture.storedCredentials ? [fixture.storedCredentials] : []),
  saveProviderOAuthCredentials: vi.fn((value: import('./provider-oauth').ProviderOAuthCredentials) => {
    fixture.storedCredentials = value
  }),
}))

vi.mock('node:timers/promises', { spy: true })

import { parseMaintainedModelCatalog } from '../catalog/maintained-model-catalog'
import { ModelFetcher } from '../catalog/model-fetcher'
import { ProviderModelCatalogService } from '../catalog/provider-model-catalog'
import { transportError } from '../google-generate-content/harness-response'
import { transportError as chatTransportError } from '../openai-compatible/harness-response'
import { APIConnectionError } from 'openai/core/error'
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { createGoogleVertexFetch, mintGoogleVertexAuthHeaders } from './google-vertex-auth'
import {
  loginOpenAICodexOAuth,
  refreshOpenAICodexOAuthCredentials,
  shouldRefreshOpenAICodexCredentials,
} from './openai-codex-oauth'
import { createOpenAICodexOAuthFetch } from './openai-codex-oauth-fetch'
import { clearProviderOAuthRefreshFlightsForTest } from './provider-oauth-service'
import { googleServiceAccountFixture as account } from './test-support/google-service-account'
import {
  XAI_OAUTH_CLIENT_ID,
  XAI_OAUTH_SCOPE,
  pollXaiDeviceCode,
  refreshXaiOAuthCredentials,
  requestXaiDeviceCode,
  xaiAccessTokenIsExpiring,
} from './xai-oauth'

describe('OpenAI Codex OAuth', () => {
  const jwtWithClaims = (claims: Record<string, unknown>) =>
    `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`
  const token = jwtWithClaims({ 'https://api.openai.com/auth': { chatgpt_account_id: 'account' } })
  const credentials = {
    provider: 'openai-codex' as const,
    credentialId: 'preserved-owner',
    accountId: 'account',
    access: token,
    refresh: 'fixture-refresh',
    expires: Date.now() + 3_600_000,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    clearProviderOAuthRefreshFlightsForTest()
    fixture.interceptHttp = true
    fixture.portError = undefined
    fixture.fetch.mockReset()
    fixture.serversCreated = 0
    fixture.server = undefined
    fixture.storedCredentials = null
  })

  afterEach(() => {
    fixture.interceptHttp = false
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it.each([
    [400, 'invalid_grant', 401],
    [400, { code: 'refresh_token_reused' }, 401],
    [400, 'invalid_request', 400],
    [503, 'temporarily_unavailable', 503],
  ] as const)('classifies refresh HTTP %i %j without exposing the raw response', async (status, error, expected) => {
    fixture.fetch.mockResolvedValueOnce(Response.json({ error, detail: 'private upstream body' }, { status }))
    await expect(refreshOpenAICodexOAuthCredentials(credentials, true)).rejects.toMatchObject({
      status: expected,
      message: expect.not.stringContaining('private upstream body'),
    })
  })

  it('exposes the browser authorization URL and closes the pending callback on caller cancellation', async () => {
    const controller = new AbortController()
    fixture.open.mockImplementationOnce(async () => { controller.abort(new Error('user_cancelled')) })
    const onAuthorizationUrl = vi.fn()
    await expect(loginOpenAICodexOAuth({ signal: controller.signal, onAuthorizationUrl })).rejects.toThrow('user_cancelled')
    expect(onAuthorizationUrl).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('https://auth.openai.com/oauth/authorize?'))
    expect(fixture.fetch).not.toHaveBeenCalled()
    expect(fixture.server?.listening).toBe(false)
  })

  it('keeps unexpired credentials local and uses the native refresh protocol only when requested', async () => {
    const fetchFixture = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('https://auth.openai.com/oauth/token')
      const body = Object.fromEntries(new URLSearchParams(await new Request(url, init).text()))
      expect(body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'fixture-refresh', client_id: 'app_EMoamEEZ73f0CkXaXp7hrann' })
      return Response.json({ access_token: token, refresh_token: 'rotated-fixture', expires_in: 3600 })
    })
    fixture.fetch.mockImplementation(fetchFixture)
    expect(await refreshOpenAICodexOAuthCredentials(credentials)).toBe(credentials)
    expect(fetchFixture).not.toHaveBeenCalled()
    expect(await refreshOpenAICodexOAuthCredentials(credentials, true)).toMatchObject({
      credentialId: 'preserved-owner', accountId: 'account', access: token, refresh: 'rotated-fixture',
    })
    expect(fetchFixture).toHaveBeenCalledTimes(1)
  })

  it('reads the UTF-8 account claim from expiring credentials without browser globals', async () => {
    vi.stubGlobal('atob', undefined)
    const accountId = '订阅账户🌐'
    const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64url')
    fixture.fetch.mockResolvedValueOnce(Response.json({ access_token: `e30.${payload}.fixture`, refresh_token: 'new-refresh', expires_in: 3600 }))
    await expect(refreshOpenAICodexOAuthCredentials({ ...credentials, accountId: undefined, expires: Date.now() })).resolves.toMatchObject({
      accountId, credentialId: credentials.credentialId, refresh: 'new-refresh',
    })
    fixture.fetch.mockResolvedValueOnce(Response.json({ access_token: 'e30.e30.fixture', refresh_token: 'another-refresh', expires_in: 3600 }))
    await expect(refreshOpenAICodexOAuthCredentials({ ...credentials, accountId: undefined }, true)).rejects.toThrow('extract accountId')
  })

  it('merges OAuth refresh fields independently, preserves bound workspace accountId, and retains refresh-only rotations', async () => {
    const expSeconds = Math.floor(Date.now() / 1000) + 1800
    const accessWithExpOnly = jwtWithClaims({ sub: 'user-1', exp: expSeconds })
    const accessWithDifferentAccount = jwtWithClaims({
      sub: 'user-1',
      exp: expSeconds,
      'https://api.openai.com/auth': { chatgpt_account_id: 'other-workspace' },
    })
    const idTokenWithAccount = jwtWithClaims({ 'https://api.openai.com/auth': { chatgpt_account_id: 'id-token-account' } })

    fixture.fetch.mockResolvedValueOnce(Response.json({ access_token: accessWithExpOnly }))
    await expect(refreshOpenAICodexOAuthCredentials(credentials, true)).resolves.toEqual({
      provider: 'openai-codex',
      credentialId: 'preserved-owner',
      accountId: 'account',
      access: accessWithExpOnly,
      refresh: 'fixture-refresh',
      expires: expSeconds * 1000,
    })

    fixture.fetch.mockResolvedValueOnce(Response.json({ access_token: accessWithExpOnly, id_token: idTokenWithAccount }))
    await expect(refreshOpenAICodexOAuthCredentials(credentials, true)).resolves.toMatchObject({
      accountId: 'account',
      access: accessWithExpOnly,
      refresh: 'fixture-refresh',
      expires: expSeconds * 1000,
    })
    fixture.fetch.mockResolvedValueOnce(Response.json({ access_token: accessWithDifferentAccount, refresh_token: 'rotated-keep-workspace' }))
    await expect(refreshOpenAICodexOAuthCredentials(credentials, true)).resolves.toMatchObject({
      accountId: 'account',
      access: accessWithDifferentAccount,
      refresh: 'rotated-keep-workspace',
      expires: expSeconds * 1000,
    })

    fixture.fetch.mockResolvedValueOnce(Response.json({ access_token: accessWithExpOnly, id_token: idTokenWithAccount }))
    await expect(refreshOpenAICodexOAuthCredentials({ ...credentials, accountId: undefined }, true)).resolves.toMatchObject({
      accountId: 'id-token-account',
      refresh: 'fixture-refresh',
      expires: expSeconds * 1000,
    })

    fixture.fetch.mockResolvedValueOnce(Response.json({ refresh_token: 'refresh-only-rotated' }))
    await expect(refreshOpenAICodexOAuthCredentials(credentials, true)).resolves.toEqual({
      provider: 'openai-codex',
      credentialId: 'preserved-owner',
      accountId: 'account',
      access: token,
      refresh: 'refresh-only-rotated',
      expires: credentials.expires,
    })

    const expiredAt = Date.now() - 60_000
    const expiredWithoutJwtExp = { ...credentials, access: token, expires: expiredAt }
    fixture.fetch.mockResolvedValueOnce(Response.json({ refresh_token: 'refresh-only-with-expires-in', expires_in: 3600 }))
    const rotatedExpired = await refreshOpenAICodexOAuthCredentials(expiredWithoutJwtExp, true)
    expect(rotatedExpired).toEqual({
      provider: 'openai-codex',
      credentialId: 'preserved-owner',
      accountId: 'account',
      access: token,
      refresh: 'refresh-only-with-expires-in',
      expires: expiredAt,
    })
    expect(shouldRefreshOpenAICodexCredentials(rotatedExpired)).toBe(true)

    fixture.fetch.mockResolvedValueOnce(Response.json({}))
    await expect(refreshOpenAICodexOAuthCredentials(credentials, true)).rejects.toThrow('missing fields')
    fixture.fetch.mockResolvedValueOnce(Response.json({ access_token: token }))
    await expect(refreshOpenAICodexOAuthCredentials(credentials, true)).rejects.toThrow('missing fields')

    const expiringSoonAccess = jwtWithClaims({ exp: Math.floor(Date.now() / 1000) + 30 })
    expect(shouldRefreshOpenAICodexCredentials({ ...credentials, access: expiringSoonAccess, expires: Date.now() + 3_600_000 })).toBe(true)
  })

  it('persists refresh-only rotation on expired credentials through HTTP fetch without sending the expired access token', async () => {
    const expiredAt = Date.now() - 60_000
    fixture.storedCredentials = {
      provider: 'openai-codex',
      credentialId: 'http-expired-owner',
      accountId: 'workspace-a',
      access: token,
      refresh: 'rt-1',
      expires: expiredAt,
    }
    const freshAccess = jwtWithClaims({
      sub: 'user-1',
      exp: Math.floor(Date.now() / 1000) + 3600,
      'https://api.openai.com/auth': { chatgpt_account_id: 'other-workspace' },
    })
    const seenRefreshTokens: string[] = []
    fixture.fetch.mockImplementation(async (url, init) => {
      const body = Object.fromEntries(new URLSearchParams(await new Request(url, init).text()))
      seenRefreshTokens.push(body.refresh_token ?? '')
      if (seenRefreshTokens.length === 1) {
        return Response.json({ refresh_token: 'rt-2', expires_in: 3600 })
      }
      return Response.json({ access_token: freshAccess, refresh_token: 'rt-3', expires_in: 3600 })
    })
    const businessFetch = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }))
    const authedFetch = createOpenAICodexOAuthFetch({
      credentialId: 'http-expired-owner',
      fetch: businessFetch,
    })

    await expect(authedFetch('https://chatgpt.com/backend-api/codex/models'))
      .rejects.toThrow('did not return a usable access token')
    expect(businessFetch).not.toHaveBeenCalled()
    expect(fixture.storedCredentials).toMatchObject({
      credentialId: 'http-expired-owner',
      accountId: 'workspace-a',
      access: token,
      refresh: 'rt-2',
      expires: expiredAt,
    })

    const response = await authedFetch('https://chatgpt.com/backend-api/codex/models')
    expect(response.status).toBe(200)
    expect(seenRefreshTokens).toEqual(['rt-1', 'rt-2'])
    expect(businessFetch).toHaveBeenCalledOnce()
    const request = businessFetch.mock.calls[0]?.[0] as Request
    expect(request.headers.get('authorization')).toBe(`Bearer ${freshAccess}`)
    expect(request.headers.get('chatgpt-account-id')).toBe('workspace-a')
    expect(fixture.storedCredentials).toMatchObject({
      credentialId: 'http-expired-owner',
      accountId: 'workspace-a',
      access: freshAccess,
      refresh: 'rt-3',
    })
  })

  it('extracts accountId from id_token and expiration from JWT exp during initial login while still requiring refresh_token', async () => {
    const expSeconds = Math.floor(Date.now() / 1000) + 2400
    const accessOnlyExp = jwtWithClaims({ sub: 'user-2', exp: expSeconds })
    const idTokenOnlyAccount = jwtWithClaims({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-from-id-token' } })
    fixture.fetch
      .mockResolvedValueOnce(Response.json({ device_auth_id: 'device-1', user_code: 'CODE-1', interval: '0' }))
      .mockResolvedValueOnce(Response.json({ authorization_code: 'auth-code-1', code_verifier: 'verifier-1' }))
      .mockResolvedValueOnce(Response.json({
        access_token: accessOnlyExp,
        id_token: idTokenOnlyAccount,
        refresh_token: 'initial-refresh',
      }))

    await expect(loginOpenAICodexOAuth({ method: 'device_code' })).resolves.toMatchObject({
      provider: 'openai-codex',
      access: accessOnlyExp,
      refresh: 'initial-refresh',
      expires: expSeconds * 1000,
      accountId: 'acct-from-id-token',
    })

    fixture.fetch
      .mockResolvedValueOnce(Response.json({ device_auth_id: 'device-2', user_code: 'CODE-2', interval: '0' }))
      .mockResolvedValueOnce(Response.json({ authorization_code: 'auth-code-2', code_verifier: 'verifier-2' }))
      .mockResolvedValueOnce(Response.json({ access_token: accessOnlyExp, id_token: idTokenOnlyAccount }))
    await expect(loginOpenAICodexOAuth({ method: 'device_code' })).rejects.toThrow('missing fields')

    fixture.fetch
      .mockResolvedValueOnce(Response.json({ device_auth_id: 'device-3', user_code: 'CODE-3', interval: '0' }))
      .mockResolvedValueOnce(Response.json({ authorization_code: 'auth-code-3', code_verifier: 'verifier-3' }))
      .mockResolvedValueOnce(Response.json({ access_token: accessOnlyExp, refresh_token: 'rt-3' }))
    await expect(loginOpenAICodexOAuth({ method: 'device_code' })).rejects.toThrow('extract accountId')
  })

  it('binds the loopback callback and exchanges the state-checked browser code with the matching S256 verifier', async () => {
    const opened = new Promise<string>(resolve => {
      fixture.open.mockImplementationOnce(async url => resolve(url))
    })
    const login = loginOpenAICodexOAuth()
    const url = new URL(await opened)
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/oauth/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code', client_id: 'app_EMoamEEZ73f0CkXaXp7hrann', redirect_uri: 'http://localhost:1455/auth/callback',
      scope: 'openid profile email offline_access', code_challenge_method: 'S256',
      state: expect.stringMatching(/^[a-f0-9]{32}$/u), code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true', originator: 'HBS',
    })
    expect(fixture.listen).toHaveBeenCalledExactlyOnceWith(1455, '127.0.0.1')
    const address = fixture.server!.address()
    if (!address || typeof address === 'string') throw new Error('Expected fixture listener')
    const callback = (state: string) => new Promise<number>((resolve, reject) => {
      get(`http://127.0.0.1:${address.port}/auth/callback?state=${state}&code=fixture-code`, response => {
        response.resume()
        response.on('end', () => resolve(response.statusCode!))
      }).on('error', reject)
    })
    expect(await callback('wrong-state')).toBe(400)
    expect(fixture.fetch).not.toHaveBeenCalled()
    const started = Date.now()
    fixture.fetch.mockImplementationOnce(async (endpoint, init) => {
      expect(String(endpoint)).toBe('https://auth.openai.com/oauth/token')
      expect(init?.method).toBe('POST')
      expect(new Headers(init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded')
      const body = new URLSearchParams(String(init?.body))
      expect(Object.fromEntries(body)).toEqual({
        grant_type: 'authorization_code', client_id: 'app_EMoamEEZ73f0CkXaXp7hrann', code: 'fixture-code',
        redirect_uri: 'http://localhost:1455/auth/callback', code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      })
      expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(url.searchParams.get('code_challenge'))
      return Response.json({ access_token: token, refresh_token: 'browser-refresh', expires_in: 3600 })
    })
    expect(await callback(url.searchParams.get('state')!)).toBe(200)
    const result = await login
    expect(result).toMatchObject({ provider: 'openai-codex', accountId: 'account', access: token, refresh: 'browser-refresh' })
    expect(result.expires).toBeGreaterThanOrEqual(started + 3_600_000)
    expect(result.credentialId).not.toBe('preserved-owner')
    expect(fixture.open).toHaveBeenCalledExactlyOnceWith(url.href)
    expect(fixture.remove).toHaveBeenCalledWith('will-quit', expect.any(Function))
    expect(fixture.server?.listening).toBe(false)
  })

  it('cancels the pending browser callback when the application closes', async () => {
    fixture.open.mockImplementationOnce(async () => { fixture.quit?.() })
    await expect(loginOpenAICodexOAuth()).rejects.toThrow('Application is closing')
    expect(fixture.server?.listening).toBe(false)
    expect(fixture.remove).toHaveBeenCalledTimes(1)
  })

  it('completes the maintained device protocol while the callback port is inaccessible', async () => {
    fixture.portError = 'EACCES'
    const onDeviceCode = vi.fn(), onAuthorizationUrl = vi.fn()
    let polls = 0
    const started = Date.now()
    const fetchFixture = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(init?.method).toBe('POST')
      if (String(url) === 'https://auth.openai.com/api/accounts/deviceauth/usercode') {
        expect(JSON.parse(String(init?.body))).toEqual({ client_id: 'app_EMoamEEZ73f0CkXaXp7hrann' })
        return Response.json({ device_auth_id: 'fixture-device', user_code: 'ABCD-EFGH', interval: '0' })
      }
      if (String(url) === 'https://auth.openai.com/api/accounts/deviceauth/token') {
        expect(JSON.parse(String(init?.body))).toEqual({ device_auth_id: 'fixture-device', user_code: 'ABCD-EFGH' })
        return ++polls === 1 ? new Response(null, { status: 403 }) : Response.json({ authorization_code: 'fixture-code', code_verifier: 'fixture-verifier' })
      }
      expect(String(url)).toBe('https://auth.openai.com/oauth/token')
      expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toMatchObject({
        grant_type: 'authorization_code', code: 'fixture-code', code_verifier: 'fixture-verifier', redirect_uri: 'https://auth.openai.com/deviceauth/callback',
      })
      return Response.json({ access_token: token, refresh_token: 'device-refresh', expires_in: 3600 })
    })
    fixture.fetch.mockImplementation(fetchFixture)
    await expect(loginOpenAICodexOAuth({ method: 'device_code', onDeviceCode, onAuthorizationUrl })).resolves.toMatchObject({ provider: 'openai-codex', accountId: 'account', refresh: 'device-refresh' })
    expect(fixture.serversCreated).toBe(0)
    expect(polls).toBe(2)
    expect(onDeviceCode).toHaveBeenCalledExactlyOnceWith({ provider: 'openai-codex', userCode: 'ABCD-EFGH', verificationUri: 'https://auth.openai.com/codex/device', expiresAt: expect.any(Number) })
    expect(onDeviceCode.mock.calls[0][0].expiresAt).toBeGreaterThanOrEqual(started + 900_000)
    expect(onAuthorizationUrl).toHaveBeenCalledExactlyOnceWith('https://auth.openai.com/codex/device')
    expect(fixture.open).toHaveBeenCalledExactlyOnceWith('https://auth.openai.com/codex/device')
  })

  it('keeps polling pending responses and increases the interval after slow_down', async () => {
    fixture.fetch
      .mockResolvedValueOnce(Response.json({ device_auth_id: 'device', user_code: 'CODE', interval: '2' }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'deviceauth_authorization_pending' } }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: 'slow_down' }, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ authorization_code: 'code', code_verifier: 'verifier' }))
      .mockResolvedValueOnce(Response.json({ access_token: token, refresh_token: 'new-refresh', expires_in: 3600 }))
    for (let index = 0; index < 4; index++) vi.mocked(delay).mockResolvedValueOnce(undefined)
    await expect(loginOpenAICodexOAuth({ method: 'device_code' })).resolves.toMatchObject({ refresh: 'new-refresh' })
    expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([2000, 2000, 7000, 7000])
    expect(fixture.fetch).toHaveBeenCalledTimes(7)
  })

  it.each(['caller', 'application'] as const)('stops a pending device authorization on %s cancellation', async source => {
    const controller = new AbortController()
    let polls = 0
    fixture.fetch.mockImplementation(async url => {
      if (String(url).endsWith('/deviceauth/usercode')) return Response.json({ device_auth_id: 'fixture-device', user_code: 'ABCD-EFGH', interval: 1 })
      polls++
      queueMicrotask(() => source === 'caller' ? controller.abort(new Error('user_cancelled')) : fixture.quit?.())
      return new Response(null, { status: 403 })
    })
    await expect(loginOpenAICodexOAuth({ method: 'device_code', signal: controller.signal })).rejects.toThrow(/cancelled/i)
    expect(polls).toBe(1)
    expect(fixture.serversCreated).toBe(0)
    expect(fixture.remove).toHaveBeenCalledTimes(1)
  })

  it('reports the maintained device-code expiration without returning credentials', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const started = Date.now()
    fixture.fetch.mockImplementation(async url => {
      if (String(url).endsWith('/deviceauth/usercode')) return Response.json({ device_auth_id: 'fixture-device', user_code: 'ABCD-EFGH', interval: 1 })
      vi.setSystemTime(started + 900_001)
      return new Response(null, { status: 403 })
    })
    await expect(loginOpenAICodexOAuth({ method: 'device_code' })).rejects.toThrow('Device flow timed out')
    expect(fixture.serversCreated).toBe(0)
  })

  it('surfaces server-declared expiry without polling or exchanging the expired code again', async () => {
    fixture.fetch
      .mockResolvedValueOnce(Response.json({ device_auth_id: 'device', user_code: 'EXPIRED', interval: 1 }))
      .mockResolvedValueOnce(Response.json({ error: 'expired_token' }, { status: 400 }))
    await expect(loginOpenAICodexOAuth({ method: 'device_code' })).rejects.toThrow('expired_token')
    expect(fixture.fetch).toHaveBeenCalledTimes(2)
    expect(delay).not.toHaveBeenCalled()
  })

  it('does not return a late token response after caller cancellation', async () => {
    const controller = new AbortController()
    fixture.fetch.mockImplementation(async url => {
      if (String(url).endsWith('/deviceauth/usercode')) return Response.json({ device_auth_id: 'fixture-device', user_code: 'ABCD-EFGH', interval: 1 })
      if (String(url).endsWith('/deviceauth/token')) return Response.json({ authorization_code: 'fixture-code', code_verifier: 'fixture-verifier' })
      controller.abort(new Error('user_cancelled'))
      return Response.json({ access_token: token, refresh_token: 'late-refresh', expires_in: 3600 })
    })
    await expect(loginOpenAICodexOAuth({ method: 'device_code', signal: controller.signal })).rejects.toThrow('user_cancelled')
  })

  it('keeps device authorization usable when the local browser cannot launch', async () => {
    fixture.open.mockRejectedValueOnce(new Error('No browser is available'))
    const onDeviceCode = vi.fn()
    fixture.fetch.mockImplementation(async url => {
      if (String(url).endsWith('/deviceauth/usercode')) return Response.json({ device_auth_id: 'fixture-device', user_code: 'ABCD-EFGH', interval: 1 })
      if (String(url).endsWith('/deviceauth/token')) return Response.json({ authorization_code: 'fixture-code', code_verifier: 'fixture-verifier' })
      return Response.json({ access_token: token, refresh_token: 'remote-authorization', expires_in: 3600 })
    })
    await expect(loginOpenAICodexOAuth({ method: 'device_code', onDeviceCode })).resolves.toMatchObject({ refresh: 'remote-authorization' })
    expect(onDeviceCode).toHaveBeenCalledOnce()
    expect(fixture.serversCreated).toBe(0)
  })

  it('preserves an unavailable device-code protocol error without starting browser authorization', async () => {
    fixture.fetch.mockImplementation(async () => new Response(null, { status: 404 }))
    await expect(loginOpenAICodexOAuth({ method: 'device_code' })).rejects.toThrow('device code login is not enabled')
    expect(fixture.serversCreated).toBe(0)
    expect(fixture.open).not.toHaveBeenCalled()
  })

  it('invalidates a replaced device sign-in even if its provider ignores cancellation', async () => {
    let complete!: (response: Response) => void
    fixture.fetch.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    const first = loginOpenAICodexOAuth({ method: 'device_code' })
    const rejected = expect(first).rejects.toThrow('Replaced by a new ChatGPT sign-in')
    fixture.fetch
      .mockResolvedValueOnce(Response.json({ device_auth_id: 'next-device', user_code: 'NEXT', interval: 1 }))
      .mockResolvedValueOnce(Response.json({ authorization_code: 'next-code', code_verifier: 'next-verifier' }))
      .mockResolvedValueOnce(Response.json({ access_token: token, refresh_token: 'next-refresh', expires_in: 3600 }))
    await expect(loginOpenAICodexOAuth({ method: 'device_code' })).resolves.toMatchObject({ provider: 'openai-codex', refresh: 'next-refresh' })
    complete(Response.json({ device_auth_id: 'old-device', user_code: 'OLD', interval: 1 }))
    await rejected
  })

  it('accepts device-code usercode alias and omitted interval with RFC default polling delay', async () => {
    const onDeviceCode = vi.fn()
    fixture.fetch
      .mockResolvedValueOnce(Response.json({ device_auth_id: 'alias-device', usercode: 'ALIAS-CODE' }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: 'slow_down' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ authorization_code: 'alias-auth', code_verifier: 'alias-verifier' }))
      .mockResolvedValueOnce(Response.json({ access_token: token, refresh_token: 'alias-refresh', expires_in: 3600 }))
    vi.mocked(delay).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)

    await expect(loginOpenAICodexOAuth({ method: 'device_code', onDeviceCode })).resolves.toMatchObject({
      provider: 'openai-codex', accountId: 'account', refresh: 'alias-refresh',
    })
    expect(onDeviceCode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: 'openai-codex', userCode: 'ALIAS-CODE', verificationUri: 'https://auth.openai.com/codex/device',
    }))
    expect(JSON.parse(String(fixture.fetch.mock.calls[1]?.[1]?.body))).toEqual({
      device_auth_id: 'alias-device', user_code: 'ALIAS-CODE',
    })
    expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([5000, 10000])
  })

  it.each(['', 'bad', -1])('rejects invalid explicit device-code interval (%j)', async badInterval => {
    fixture.fetch.mockResolvedValueOnce(Response.json({ device_auth_id: 'bad-device', user_code: 'BAD-CODE', interval: badInterval }))
    await expect(loginOpenAICodexOAuth({ method: 'device_code' })).rejects.toThrow('Invalid OpenAI Codex device code interval')
  })

  it.each(['EADDRINUSE', 'EACCES'])('reports %s as an unavailable browser callback without automatically changing login method', async code => {
    fixture.portError = code
    await expect(loginOpenAICodexOAuth()).rejects.toMatchObject({ code, errorCode: 'callback_unavailable', message: 'callback port unavailable' })
    expect(fixture.fetch).not.toHaveBeenCalled()
    expect(fixture.open).not.toHaveBeenCalled()
    expect(fixture.remove).toHaveBeenCalledTimes(1)
  })
})

describe('xAI OAuth reference alignment', () => {
  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }

  function jwt(claims: Record<string, unknown>): string {
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
    return `header.${payload}.signature`
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('cancels pending device polling without another token request', async () => {
    const controller = new AbortController()
    const fetch = vi.fn(async () => jsonResponse({ error: 'authorization_pending' }, 400))
    const sleep = vi.fn(async () => { controller.abort(new Error('cancelled')); await new Promise(() => {}) })
    const polling = pollXaiDeviceCode({ device_code: 'device', user_code: 'user', verification_uri: 'https://auth.x.ai/activate', expires_in: 300, interval: 5 }, { fetch, sleep, signal: controller.signal })
    await expect(polling).rejects.toThrow('cancelled')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('requests RFC 8628 device authorization with the exact six reference scopes', async () => {
    const fetch = vi.fn(async () => jsonResponse({
      device_code: 'device',
      user_code: 'ABCD-EFGH',
      verification_uri: 'https://auth.x.ai/activate',
      expires_in: 300,
      interval: 5,
    }))

    await requestXaiDeviceCode({ fetch: fetch as typeof globalThis.fetch })

    expect(fetch).toHaveBeenCalledOnce()
    const calls = fetch.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit?]>
    const [url, init] = calls[0]!
    expect(url).toBe('https://auth.x.ai/oauth2/device/code')
    const body = new URLSearchParams(String(init?.body))
    expect(body.get('client_id')).toBe(XAI_OAUTH_CLIENT_ID)
    expect(body.get('scope')).toBe(XAI_OAUTH_SCOPE)
    expect(body.get('scope')?.split(' ')).toEqual([
      'openid',
      'profile',
      'email',
      'offline_access',
      'grok-cli:access',
      'api:access',
    ])
  })

  it('polls immediately, keeps the interval for pending, and adds five seconds on slow_down', async () => {
    let now = 10_000
    const sleeps: number[] = []
    const fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'authorization_pending' }, 400))
      .mockResolvedValueOnce(jsonResponse({ error: 'slow_down' }, 400))
      .mockResolvedValueOnce(jsonResponse({
        access_token: 'access',
        refresh_token: 'refresh',
      }))

    const result = await pollXaiDeviceCode({
      device_code: 'device',
      user_code: 'code',
      verification_uri: 'https://auth.x.ai/activate',
      expires_in: 60,
      interval: 2,
    }, {
      fetch: fetch as typeof globalThis.fetch,
      now: () => now,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds)
        now += milliseconds
      },
    })

    expect(result.access_token).toBe('access')
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(sleeps).toEqual([5_000, 10_000])
  })

  it('preserves a non-rotated refresh token and the stable credential identity', async () => {
    const credentials = {
      provider: 'xai' as const,
      access: 'old-access',
      refresh: 'old-refresh',
      expires: 1,
      credentialId: 'stable-credential',
      accountId: 'user@example.com',
    }
    const refreshed = await refreshXaiOAuthCredentials(credentials, {
      now: () => 50_000,
      fetch: vi.fn(async () => jsonResponse({
        access_token: 'new-access',
        expires_in: 30,
      })) as unknown as typeof globalThis.fetch,
    })

    expect(refreshed).toEqual({
      ...credentials,
      access: 'new-access',
      refresh: 'old-refresh',
      expires: 80_000,
    })
  })

  it('uses JWT exp only for 120-second proactive refresh timing', () => {
    const now = 1_000_000
    expect(xaiAccessTokenIsExpiring(jwt({ exp: (now + 119_000) / 1_000 }), 120_000, now)).toBe(true)
    expect(xaiAccessTokenIsExpiring(jwt({ exp: (now + 121_000) / 1_000 }), 120_000, now)).toBe(false)
    expect(xaiAccessTokenIsExpiring('opaque-token', 120_000, now)).toBe(false)
    expect(xaiAccessTokenIsExpiring(jwt({ exp: 'not-a-number' }), 120_000, now)).toBe(false)
  })
})

describe('Vertex Cloud authentication at the transport boundary', () => {
  const baseUrl = googleVertexBaseUrl('hbs-test')

  afterEach(() => vi.unstubAllGlobals())

  it('keeps an explicitly saved regional hostname on its original origin', async () => {
    const old = 'https://eu-aiplatform.googleapis.com/v1/projects/test/locations/eu/endpoints/openapi'
    const transport = vi.fn<typeof fetch>(async () => Response.json({}))
    const url = old + '/chat/completions'
    await createGoogleVertexFetch('key', old, transport)(url, { method: 'POST', body: '{}' })
    expect(transport.mock.calls[0]![0]).toBe(url)
  })

  it('rejects mismatched and lookalike multi-region hosts before using the credential', () => {
    const eu = 'https://aiplatform.eu.rep.googleapis.com/v1/projects/test/locations/eu/endpoints/openapi'
    for (const bad of [eu.replace('/eu/', '/us/'), eu.replace('.eu.', '.global.').replace('/eu/', '/global/'),
      eu.replace('googleapis.com', 'googleapis.com.example'), eu.replace('https:', 'http:')]) {
      expect(() => createGoogleVertexFetch('key', bad, vi.fn())).toThrow('google_vertex_endpoint_invalid')
    }
  })

  it('forwards the original multimodal body and signal and binds the URL before waiting for OAuth', async () => {
    const target = new URL(baseUrl + '/chat/completions')
    const body = new Blob(['A'.repeat(5 * 1024 * 1024)])
    const controller = new AbortController()
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'access', expires_in: 3600 })
      expect(input).toBe(baseUrl + '/chat/completions')
      expect(init?.body).toBe(body)
      expect(init?.signal).toBe(controller.signal)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer access')
      return Response.json({})
    })
    const call = createGoogleVertexFetch(account.json, baseUrl, transport)(target, { method: 'POST', body, signal: controller.signal })
    target.hostname = 'changed.example'
    await call
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('uses a service-account-bound API key only on the selected Vertex destination, without an OpenAI bearer', async () => {
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      expect(request.url).toBe(`${baseUrl}/chat/completions`)
      expect(request.headers.get('Authorization')).toBeNull()
      expect(request.headers.get('x-goog-api-key')).toBe('fixture-bound-cloud-key')
      return Response.json({ choices: [] })
    })
    const authenticated = createGoogleVertexFetch('fixture-bound-cloud-key', baseUrl, transport)
    await authenticated(`${baseUrl}/chat/completions`, { headers: { Authorization: 'Bearer hbs-placeholder' } })
    await expect(authenticated('https://example.com/chat/completions')).rejects.toThrow('google_vertex_credential_destination_invalid')
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('exchanges a signed assertion, preserves the model request, and refreshes expiring tokens', async () => {
    let now = 1_800_000_000_000
    const tokens: Request[] = [], modelRequests: Request[] = []
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      if (request.url === 'https://oauth2.googleapis.com/token') {
        tokens.push(request.clone())
        return Response.json({ access_token: `access-${tokens.length}`, expires_in: 3600 })
      }
      modelRequests.push(request.clone())
      return Response.json({ choices: [] })
    })
    const authenticated = createGoogleVertexFetch(account.json, baseUrl, transport, () => now)
    const call = () => authenticated(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer hbs-placeholder', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: [{ role: 'user', content: 'Hello' }] }),
    })
    await Promise.all([call(), call()])
    now += 3_500_000
    await call()
    expect(tokens).toHaveLength(1)
    now += 50_000
    await call()
    expect(tokens).toHaveLength(2)
    const form = new URLSearchParams(await tokens[0].text())
    const [header, payload, signature] = form.get('assertion')!.split('.')
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'fixture-key' })
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toMatchObject({
      iss: 'runner@hbs-test.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    })
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), account.publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
    expect(modelRequests.map(request => request.headers.get('Authorization'))).toEqual(['Bearer access-1', 'Bearer access-1', 'Bearer access-1', 'Bearer access-2'])
    expect(await modelRequests[0].json()).toMatchObject({ model: 'google/gemini-3.8-flash', messages: [{ role: 'user', content: 'Hello' }] })
    expect(modelRequests.every(request => request.redirect === 'error')).toBe(true)
  })

  it('supplies each Host observer the actual inference credentials after minting, never the exchange, and retains cache isolation', async () => {
    const target = baseUrl + '/chat/completions'
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'minted-fixture-value', expires_in: 3600 })
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer minted-fixture-value')
      return Response.json({ choices: [] })
    })
    const authenticated = createGoogleVertexFetch(account.json, baseUrl, transport)
    const first = vi.fn((headers: Headers) => {
      expect(headers.get('authorization')).toBe('Bearer minted-fixture-value')
      headers.set('authorization', 'observer copy')
    })
    const second = vi.fn()
    await Promise.all([authenticated(target, { method: 'POST' }, first), authenticated(target, { method: 'POST' }, second)])
    expect(first).toHaveBeenCalledOnce(); expect(second).toHaveBeenCalledOnce()
    expect(second.mock.calls[0][0].get('authorization')).toBe('Bearer minted-fixture-value')
    expect(transport).toHaveBeenCalledTimes(3)
    expect(transport.mock.calls.every(args => args.length === 2)).toBe(true)
  })

  it('rejects an AI Studio/relay endpoint and untrusted token URI before transmitting credentials', async () => {
    const transport = vi.fn<typeof fetch>()
    expect(() => createGoogleVertexFetch(account.json, 'https://generativelanguage.googleapis.com/v1beta/openai', transport)).toThrow('google_vertex_endpoint_invalid')
    const forged = JSON.stringify({ ...JSON.parse(account.json), token_uri: 'https://example.com/token' })
    expect(() => createGoogleVertexFetch(forged, baseUrl, transport)).toThrow('google_vertex_service_account_json_invalid')
    const authenticated = createGoogleVertexFetch(account.json, baseUrl, transport)
    await expect(authenticated('https://example.com/chat/completions')).rejects.toThrow('google_vertex_credential_destination_invalid')
    expect(transport).not.toHaveBeenCalled()
  })

  it.each([
    { status: 400, kind: 'request', retryable: false, retryAfterMs: undefined },
    { status: 401, kind: 'authentication', retryable: false, retryAfterMs: undefined },
    { status: 403, kind: 'request', retryable: false, retryAfterMs: undefined },
    { status: 429, kind: 'rate_limit', retryable: true, retryAfterMs: 12_000 },
    { status: 503, kind: 'transient', retryable: true, retryAfterMs: 750 },
  ])('preserves OAuth HTTP $status evidence without leaking credentials or sending a model request', async ({ status, kind, retryable, retryAfterMs }) => {
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('https://oauth2.googleapis.com/token')
      const headers = new Headers({ 'x-private': 'fixture-secret' })
      if (status === 429) headers.set('Retry-After', '12')
      if (status === 503) headers.set('retry-after-ms', '750')
      return Response.json({
        error: status === 400 ? 'invalid_grant' : 'unsafe detail',
        error_description: `${account.json} ${init?.body}`,
        access_token: 'fixture-secret',
      }, { status, headers })
    })
    const authenticated = createGoogleVertexFetch(account.json, baseUrl, transport)
    const url = baseUrl.replace('/endpoints/openapi', '/publishers/google/models/gemini-4-argon:generateContent')
    const error = await authenticated(url, { method: 'POST', body: '{}' }).catch((cause: unknown) => cause)
    expect(transport).toHaveBeenCalledOnce()
    if (!(error instanceof Error)) throw new Error('Expected a Vertex OAuth failure')
    const wait = retryAfterMs === undefined ? {} : { retryAfterMs }
    expect({ ...error }).toEqual({ status, ...wait })
    const event = transportError(error, false, { apiKey: account.json })
    expect(event).toEqual({
      type: 'error', code: `google_http_${status}`, retryable, ...wait,
      message: `Google Cloud authentication ${status}${status === 400 ? ' invalid_grant' : ''}`,
    })
    expect(readProviderRequestFailure(event)).toEqual({ status, kind, ...wait })
    const wrapped = new APIConnectionError({ cause: error })
    const chat = chatTransportError(wrapped, { provider: 'google-vertex', apiKey: account.json, baseUrl })
    expect(chat).toMatchObject({ type: 'error', retryable, ...wait })
    expect(readProviderRequestFailure(chat)).toEqual({ status, kind, ...wait })
    expect(readProviderRequestFailure(chatTransportError(wrapped, { provider: 'openai', apiKey: 'fixture' }))).toBeUndefined()
  })

  it('lets a token exchange complete without installing a transport deadline', async () => {
    let finishExchange!: (response: Response) => void
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      if (request.url === 'https://oauth2.googleapis.com/token') {
        expect(request.redirect).toBe('error')
        return new Promise<Response>(resolve => { finishExchange = resolve })
      }
      expect(request.headers.get('Authorization')).toBe('Bearer observed-access')
      return Response.json({ choices: [] })
    })
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    try {
      const authenticated = createGoogleVertexFetch(account.json, baseUrl, transport)
      const running = authenticated(`${baseUrl}/chat/completions`)
      expect(timeout).not.toHaveBeenCalled()
      expect(transport).toHaveBeenCalledOnce()
      finishExchange(Response.json({ access_token: 'observed-access', expires_in: 3600 }))
      await expect(running).resolves.toMatchObject({ ok: true })
      expect(transport).toHaveBeenCalledTimes(2)
    } finally { timeout.mockRestore() }
  })

  it('honors an explicit caller deadline while reading the token response body', async () => {
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      expect(request.url).toBe('https://oauth2.googleapis.com/token')
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const abort = () => controller.error(request.signal.reason)
          if (request.signal.aborted) abort()
          else request.signal.addEventListener('abort', abort, { once: true })
        },
      }))
    })
    const authenticated = createGoogleVertexFetch(account.json, baseUrl, transport)
    const signal = AbortSignal.timeout(50)
    await expect(authenticated(`${baseUrl}/chat/completions`, { signal })).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(transport).toHaveBeenCalledOnce()
  })

  it('honors cancellation during token acquisition and permits a later independent request', async () => {
    let started!: () => void
    const pending = new Promise<void>(resolve => { started = resolve })
    let exchange = 0
    const modelRequest = vi.fn()
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      if (request.url === 'https://oauth2.googleapis.com/token') {
        if (++exchange === 1) return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
          started()
        })
        return Response.json({ access_token: 'new-access', expires_in: 3600 })
      }
      modelRequest()
      return Response.json({ choices: [] })
    })
    const authenticated = createGoogleVertexFetch(account.json, baseUrl, transport)
    const controller = new AbortController()
    const stopped = authenticated(`${baseUrl}/chat/completions`, { signal: controller.signal })
    const rejection = expect(stopped).rejects.toThrow('stop fixture')
    await pending
    controller.abort(new Error('stop fixture'))
    await rejection
    expect(modelRequest).not.toHaveBeenCalled()
    await authenticated(`${baseUrl}/chat/completions`)
    expect(modelRequest).toHaveBeenCalledTimes(1)
  })

  it('reuses a minted OAuth token across separate Vertex fetchers and mintGoogleVertexAuthHeaders sharing a host transport', async () => {
    let tokenExchanges = 0
    const quotaAccountJson = JSON.stringify({
      ...(JSON.parse(account.json) as Record<string, unknown>),
      quota_project_id: 'hbs-shared-quota',
    })
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      if (request.url === 'https://oauth2.googleapis.com/token') {
        tokenExchanges += 1
        return Response.json({ access_token: `shared-access-${tokenExchanges}`, expires_in: 3600 })
      }
      expect(request.headers.get('Authorization')).toBe('Bearer shared-access-1')
      expect(request.headers.get('x-goog-user-project')).toBe('hbs-shared-quota')
      return Response.json({ choices: [] })
    })

    const sessionOne = createGoogleVertexFetch(quotaAccountJson, baseUrl, transport)
    const sessionTwo = createGoogleVertexFetch(quotaAccountJson, baseUrl, transport)
    await sessionOne(`${baseUrl}/chat/completions`, { method: 'POST', body: '{}' })
    await sessionTwo(`${baseUrl}/chat/completions`, { method: 'POST', body: '{}' })
    const minted = await mintGoogleVertexAuthHeaders(quotaAccountJson, baseUrl, transport)

    expect(tokenExchanges).toBe(1)
    expect(minted).toEqual({
      headers: {
        Authorization: 'Bearer shared-access-1',
        'x-goog-user-project': 'hbs-shared-quota',
      },
      projectId: 'hbs-test',
      location: 'global',
    })
  })

  it('discovers paginated Vertex models through the public catalog entry, filters non-chat/legacy models, and forwards quota_project_id', async () => {
    const requests: Request[] = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      if (request.url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'catalog-access', expires_in: 3600 })
      requests.push(request)
      const page = new URL(request.url).searchParams.get('pageToken')
      return Response.json(page ? {
        publisherModels: [
          { name: 'publishers/google/models/gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
          { name: 'publishers/google/models/gemini-3.8-flash-tts', displayName: 'Gemini TTS' },
        ],
      } : {
        publisherModels: [
          { name: 'publishers/google/models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' },
          { name: 'publishers/google/models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash' },
        ],
        nextPageToken: 'second-page',
      })
    }))
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({
      'google-vertex': {
        models: {
          'gemini-4-hydrogen': { id: 'gemini-4-hydrogen', limit: { context: 1_048_576 }, modalities: { input: ['text', 'image'] } },
        },
      },
    }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 1 })
    const fetcher = new ModelFetcher({ maintainedCatalog: { get: async () => snapshot, peek: () => snapshot } })
    const quotaAccountJson = JSON.stringify({
      ...(JSON.parse(account.json) as Record<string, unknown>),
      quota_project_id: 'hbs-quota-project',
    })
    const config = { apiKey: quotaAccountJson, baseUrl }
    const models = await fetcher.fetchProviderCatalog('google-vertex', config)
    expect(models.map(model => ({ id: model.id, supportsThinking: model.supportsThinking }))).toEqual([
      { id: 'google/gemini-4-hydrogen', supportsThinking: true },
      { id: 'google/gemini-3.8-flash', supportsThinking: true },
      { id: 'google/gemini-4-carbon', supportsThinking: true },
    ])
    expect(requests.every(request => request.headers.get('Authorization') === 'Bearer catalog-access')).toBe(true)
    expect(requests.every(request => request.headers.get('x-goog-user-project') === 'hbs-quota-project')).toBe(true)
    expect(requests.map(request => new URL(request.url).pathname)).toEqual(['/v1beta1/publishers/google/models', '/v1beta1/publishers/google/models'])
    expect(fetcher.projectProviderCatalog('google-vertex', config, models)[0]).toMatchObject({ advertisedContextWindow: 1_048_576, contextWindowStatus: 'known', inputModalities: ['audio', 'image', 'pdf', 'text', 'video'] })
    expect(fetcher.projectProviderCatalog('google-vertex', { ...config, baseUrl: 'https://relay.example.com/v1' }, models)[0]).not.toHaveProperty('advertisedContextWindow')
  })

  it('lists reference models independently and verifies a bound Cloud key against the selected model', async () => {
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      expect(request.url).toBe('https://aiplatform.googleapis.com/v1/projects/hbs-test/locations/global/publishers/google/models/gemini-4-argon:countTokens')
      expect(request.headers.get('x-goog-api-key')).toBe('fixture-bound-key')
      expect(request.headers.get('Authorization')).toBeNull()
      expect(await request.json()).toMatchObject({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }] })
      return Response.json({ totalTokens: 1 })
    })
    vi.stubGlobal('fetch', transport)
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const catalog = new ProviderModelCatalogService({ fetchModels: (provider, config) => fetcher.fetchProviderCatalog(provider, config) })
    const config = { apiKey: 'fixture-bound-key', baseUrl }
    const models = await fetcher.fetchProviderCatalog('google-vertex', config)
    expect(models.map(model => model.id)).toContain('google/gemini-4-argon')
    expect(models.every(model => model.catalogSource === 'official_reference')).toBe(true)
    await expect(catalog.testConnection('google-vertex', [{ config }])).resolves.toMatchObject({ success: false, status: 'not_verified' })
    expect(transport).not.toHaveBeenCalled()
    const sources = [{ config, defaultModel: 'google/gemini-4-argon' }]
    await expect(catalog.testConnection('google-vertex', sources)).resolves.toMatchObject({ success: true })
    expect(transport).toHaveBeenCalledTimes(1)
    transport.mockResolvedValueOnce(Response.json({ error: { message: 'Key disabled' } }, { status: 403 }))
    await expect(catalog.testConnection('google-vertex', sources)).resolves.toMatchObject({ success: false, message: 'Vertex AI countTokens 403: Key disabled' })
    await expect(catalog.read('google-vertex', sources, { force: true })).resolves.toMatchObject({ status: 'ready', source: 'official_reference' })
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('allows Vertex native :generateContent, :streamGenerateContent?alt=sse, and v1beta1 /interactions while rejecting unexpected paths or queries', async () => {
    const seenUrls: string[] = []
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      seenUrls.push(request.url)
      return Response.json({ candidates: [] })
    })
    const authenticated = createGoogleVertexFetch('fixture-bound-cloud-key', baseUrl, transport)
    const modelPrefix = 'https://aiplatform.googleapis.com/v1/projects/hbs-test/locations/global/publishers/google/models/gemini-4-hydrogen'
    const betaModelPrefix = 'https://aiplatform.googleapis.com/v1beta1/projects/hbs-test/locations/global/publishers/google/models/gemini-4-hydrogen'
    const interactionsUrl = 'https://aiplatform.googleapis.com/v1beta1/projects/hbs-test/locations/global/interactions'
    await authenticated(`${modelPrefix}:generateContent`, { method: 'POST', body: '{}' })
    await authenticated(`${modelPrefix}:streamGenerateContent?alt=sse`, { method: 'POST', body: '{}' })
    await authenticated(`${betaModelPrefix}:generateContent`, { method: 'POST', body: '{}' })
    await authenticated(`${betaModelPrefix}:streamGenerateContent?alt=sse`, { method: 'POST', body: '{}' })
    await authenticated(`${betaModelPrefix}:countTokens`, { method: 'POST', body: '{}' })
    await authenticated(interactionsUrl, { method: 'POST', body: '{}' })
    await authenticated(interactionsUrl + '/v1_abc-123')
    for (const invalid of ['/', '/id/extra', '/id%2Fchild', '/id#fragment', '/id?key=bad']) {
      await expect(authenticated(interactionsUrl + invalid)).rejects.toThrow('google_vertex_credential_destination_invalid')
    }
    await expect(authenticated(interactionsUrl.replace('hbs-test', 'other') + '/v1_abc')).rejects.toThrow('google_vertex_credential_destination_invalid')
    await expect(authenticated(interactionsUrl + '/v1_abc', { method: 'POST' })).rejects.toThrow('google_vertex_credential_destination_invalid')
    await expect(authenticated(`${modelPrefix}:streamGenerateContent?alt=json`, { method: 'POST', body: '{}' }))
      .rejects.toThrow('google_vertex_credential_destination_invalid')
    await expect(authenticated(`${modelPrefix}:generateContent`, { method: 'GET' }))
      .rejects.toThrow('google_vertex_credential_destination_invalid')
    await expect(authenticated(`${interactionsUrl}?alt=json`, { method: 'POST', body: '{}' }))
      .rejects.toThrow('google_vertex_credential_destination_invalid')
    await expect(authenticated(interactionsUrl, { method: 'GET' }))
      .rejects.toThrow('google_vertex_credential_destination_invalid')
    await expect(authenticated(`${interactionsUrl}/int_123?stream=true&last_event_id=evt_42`, { method: 'GET' }))
      .rejects.toThrow('google_vertex_credential_destination_invalid')
    await expect(authenticated('https://aiplatform.googleapis.com/v1beta1/projects/other-project/locations/global/interactions', { method: 'POST', body: '{}' }))
      .rejects.toThrow('google_vertex_credential_destination_invalid')
    expect(seenUrls).toEqual([
      `${modelPrefix}:generateContent`,
      `${modelPrefix}:streamGenerateContent?alt=sse`,
      `${betaModelPrefix}:generateContent`,
      `${betaModelPrefix}:streamGenerateContent?alt=sse`,
      `${betaModelPrefix}:countTokens`,
      interactionsUrl,
      interactionsUrl + '/v1_abc-123',
    ])
  })

  it('binds Vertex video submission and polling to the credential project, location and native model path', async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('fixture-bound-cloud-key')
      expect(init?.redirect).toBe('error')
      return Response.json({})
    })
    const authenticated = createGoogleVertexFetch('fixture-bound-cloud-key', baseUrl, transport)
    const model = baseUrl.replace('/endpoints/openapi', '/publishers/google/models/veo-3.1-generate-001')
    const submit = model + ':predictLongRunning'
    const query = model + ':fetchPredictOperation'
    for (const url of [submit, query]) await authenticated(url, { method: 'POST' })
    for (const url of [
      submit + '?target=other', query + '#other', query.replace('hbs-test', 'other'),
      submit.replace('global', 'us-east1'), submit.replace('google/models', 'anthropic/models'),
      model + '/other:predictLongRunning', model + '%2Fother:fetchPredictOperation', model + ':predict',
    ]) {
      await expect(authenticated(url, { method: 'POST' })).rejects.toThrow('google_vertex_credential_destination_invalid')
    }
    await expect(authenticated(query)).rejects.toThrow('google_vertex_credential_destination_invalid')
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('allows Vertex Anthropic :rawPredict, :streamRawPredict, and count-tokens:rawPredict while rejecting invalid methods or queries', async () => {
    const seenRequests: { url: string; body?: unknown }[] = []
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      const text = await request.text()
      seenRequests.push({ url: request.url, ...(text ? { body: JSON.parse(text) } : {}) })
      return Response.json({ input_tokens: 3 })
    })
    vi.stubGlobal('fetch', transport)
    const authenticated = createGoogleVertexFetch('fixture-bound-cloud-key', baseUrl, transport)
    const anthropicPrefix = 'https://aiplatform.googleapis.com/v1/projects/hbs-test/locations/global/publishers/anthropic/models'
    await authenticated(`${anthropicPrefix}/claude-sonnet-4-6%40default:rawPredict`, { method: 'POST', body: '{}' })
    await authenticated(`${anthropicPrefix}/claude-sonnet-4-6%40default:streamRawPredict`, { method: 'POST', body: '{}' })
    await authenticated(`${anthropicPrefix}/count-tokens:rawPredict`, { method: 'POST', body: '{}' })
    await expect(authenticated(`${anthropicPrefix}/claude-sonnet-4-6%40default:streamRawPredict?alt=sse`, { method: 'POST', body: '{}' }))
      .rejects.toThrow('google_vertex_credential_destination_invalid')
    await expect(authenticated(`${anthropicPrefix}/claude-sonnet-4-6%40default:rawPredict`, { method: 'GET' }))
      .rejects.toThrow('google_vertex_credential_destination_invalid')

    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const catalog = new ProviderModelCatalogService({ fetchModels: (provider, config) => fetcher.fetchProviderCatalog(provider, config) })
    await expect(catalog.testConnection('google-vertex', [{
      config: { apiKey: 'fixture-bound-cloud-key', baseUrl },
      defaultModel: 'anthropic/claude-sonnet-4-6@default',
    }])).resolves.toMatchObject({ success: true })

    expect(seenRequests.map(entry => entry.url)).toEqual([
      `${anthropicPrefix}/claude-sonnet-4-6%40default:rawPredict`,
      `${anthropicPrefix}/claude-sonnet-4-6%40default:streamRawPredict`,
      `${anthropicPrefix}/count-tokens:rawPredict`,
      `${anthropicPrefix}/count-tokens:rawPredict`,
    ])
    expect(seenRequests.at(-1)?.body).toEqual({
      anthropic_version: 'vertex-2023-10-16',
      model: 'claude-sonnet-4-6@default',
      messages: [{ role: 'user', content: 'ping' }],
    })
  })

  it('resolves per-credential Vertex endpoints across explicit bindings, multi-key SA derivation, and single-key overrides', () => {
    const otherAccount = JSON.stringify({
      ...JSON.parse(account.json),
      project_id: 'example-channel-two',
      client_email: 'test-client@example-channel-two.iam.gserviceaccount.com',
    })
    const regionalChannel = googleVertexBaseUrl('example-channel-one', 'europe-west4')
    const explicitKeyEndpoint = googleVertexBaseUrl('explicit-cloud-project', 'us-central1')

    expect(resolveProviderCredentialRouteBaseUrl({
      provider: 'google-vertex',
      channelBaseUrl: regionalChannel,
      credential: { apiKey: otherAccount, baseUrl: explicitKeyEndpoint },
      credentialCount: 2,
    })).toBe(explicitKeyEndpoint)

    expect(resolveProviderCredentialRouteBaseUrl({
      provider: 'google-vertex',
      channelBaseUrl: regionalChannel,
      credential: { apiKey: otherAccount },
      credentialCount: 2,
    })).toBe(googleVertexBaseUrl('example-channel-two', 'europe-west4'))

    expect(resolveProviderCredentialRouteBaseUrl({
      provider: 'google-vertex',
      channelBaseUrl: regionalChannel,
      credential: { apiKey: otherAccount },
      credentialCount: 1,
    })).toBe(regionalChannel)

    expect(resolveProviderCredentialRouteBaseUrl({
      provider: 'google-vertex',
      channelBaseUrl: '',
      credential: { apiKey: otherAccount },
      credentialCount: 1,
    })).toBe(googleVertexBaseUrl('example-channel-two'))

    expect(resolveProviderCredentialRouteBaseUrl({
      provider: 'google-vertex',
      channelBaseUrl: regionalChannel,
      credential: { apiKey: 'AIzaSy-cloud-key', serviceAccountProjectId: 'stale-project' },
      credentialCount: 2,
    })).toBe(regionalChannel)

    expect(() => resolveProviderCredentialRouteBaseUrl({
      provider: 'google-vertex',
      channelBaseUrl: regionalChannel,
      credential: { apiKey: 'AIzaSy-cloud-key', baseUrl: UNREADABLE_PROVIDER_ROUTE_ENDPOINT },
      credentialCount: 2,
    })).toThrow('provider_endpoint_invalid')
  })
})
