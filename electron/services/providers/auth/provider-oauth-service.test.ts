// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UNREADABLE_PROVIDER_ROUTE_ENDPOINT } from '@shared/providers/providerDefaults'
import type { ProviderQuotaChannel } from '@shared/providers/providerQuota'
import { resolveMainProviderDynamicCredentialOwner } from '../../ai/provider-credential-owner'
import type { ApiProviderConfig } from '../../config/provider-api-key-config'
import type { ProviderOAuthCredentials } from './provider-oauth'

const harness = vi.hoisted(() => ({
  poolMode: false,
  poolCredentials: [] as { provider: 'openai-codex'; credentialId: string; access: string }[],
  stored: null as ProviderOAuthCredentials | null,
  accounts: new Map<string, ProviderOAuthCredentials>(),
  save: vi.fn((credentials: ProviderOAuthCredentials) => {
    if (harness.accounts.size) harness.accounts.set(credentials.credentialId, credentials)
    else harness.stored = credentials
  }),
  refreshXai: vi.fn(),
  loginXai: vi.fn(),
  loginOpenAI: vi.fn(),
  refreshOpenAI: vi.fn(),
  jwtExpiring: vi.fn(() => false),
  fetchResolveOverrideActive: false,
  resolve: vi.fn(),
  netFetch: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: { getVersion: () => '0.1.0-test' },
  net: { fetch: harness.netFetch },
}).electronMock)

vi.mock('../../config/config-store', () => ({
  getProviderApiKeyEntries: (config: ApiProviderConfig) => config.apiKeys ?? [],
}))

vi.mock('./provider-auth-store', () => ({
  loadProviderOAuthCredentials: vi.fn((_provider: string, credentialId?: string) => {
    if (harness.poolMode) return harness.poolCredentials[0] ?? null
    return harness.accounts.size
      ? harness.accounts.get(credentialId ?? harness.stored?.credentialId ?? '') ?? null
      : harness.stored
  }),
  saveProviderOAuthCredentials: harness.save,
  listProviderOAuthCredentials: () => (
    harness.poolMode ? harness.poolCredentials : [...harness.accounts.values()]
  ),
}))

vi.mock('./openai-codex-oauth', () => ({
  loginOpenAICodexOAuth: harness.loginOpenAI,
  refreshOpenAICodexOAuthCredentials: harness.refreshOpenAI,
  shouldRefreshOpenAICodexCredentials: vi.fn(() => false),
}))

vi.mock('./xai-oauth', async importOriginal => ({
  ...await importOriginal<typeof import('./xai-oauth')>(),
  loginXaiOAuth: harness.loginXai,
  refreshXaiOAuthCredentials: harness.refreshXai,
  XAI_ACCESS_TOKEN_REFRESH_SKEW_MS: 120_000,
  xaiAccessTokenIsExpiring: harness.jwtExpiring,
}))

vi.mock('./provider-oauth-service', async importOriginal => {
  const actual = await importOriginal<typeof import('./provider-oauth-service')>()
  return {
    ...actual,
    resolveProviderOAuthCredentials: (...args: Parameters<typeof actual.resolveProviderOAuthCredentials>) => (
      harness.fetchResolveOverrideActive
        ? harness.resolve(...args)
        : actual.resolveProviderOAuthCredentials(...args)
    ),
  }
})

import { createOpenAICodexOAuthFetch } from './openai-codex-oauth-fetch'
import { ProviderCredentialPoolService, registerCredentialPoolQuotaReader } from './provider-credential-pool-service'
import {
  clearProviderOAuthRefreshFlightsForTest,
  loginProviderOAuth,
  resolveProviderOAuthCredentials,
} from './provider-oauth-service'
import { createXaiOAuthFetch } from './xai-oauth-fetch'

describe('provider OAuth refresh service', () => {
  function xaiCredentials(overrides: Partial<ProviderOAuthCredentials> = {}): ProviderOAuthCredentials {
    return {
      provider: 'xai',
      access: 'old-access',
      refresh: 'old-refresh',
      expires: Date.now() - 1,
      credentialId: 'credential-1',
      ...overrides,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    clearProviderOAuthRefreshFlightsForTest()
    harness.poolMode = false
    harness.fetchResolveOverrideActive = false
    harness.stored = xaiCredentials()
    harness.accounts.clear()
    harness.jwtExpiring.mockReturnValue(false)
    harness.refreshXai.mockImplementation(async (credentials: ProviderOAuthCredentials) => ({
      ...credentials,
      access: 'new-access',
      expires: Date.now() + 3_600_000,
    }))
  })

  it('does not persist a login after cancellation or an obsolete approved configuration', async () => {
    const controller = new AbortController()
    harness.loginXai.mockImplementationOnce(async () => { controller.abort(new Error('cancelled')); return xaiCredentials() })
    await expect(loginProviderOAuth('xai', { signal: controller.signal })).rejects.toThrow('cancelled')
    expect(harness.save).not.toHaveBeenCalled()
    harness.loginXai.mockResolvedValueOnce(xaiCredentials())
    await expect(loginProviderOAuth('xai', { beforeCommit: () => { throw new Error('changed') } })).rejects.toThrow('changed')
    expect(harness.save).not.toHaveBeenCalled()
  })

  it('forwards device sign-in options and reauthorizes the same OpenAI principal without removing other accounts', async () => {
    const access = (sub: string) => `header.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.signature`
    const first = xaiCredentials({ provider: 'openai-codex', credentialId: 'first', accountId: 'workspace-a', access: access('subject-a') })
    const other = { ...first, credentialId: 'other', access: access('subject-b') }
    harness.accounts.set('first', first); harness.accounts.set('other', other)
    harness.loginOpenAI.mockResolvedValueOnce({ ...first, credentialId: 'device-login', refresh: 'device-refresh' })
    const options = { method: 'device_code' as const, onDeviceCode: vi.fn() }
    await expect(loginProviderOAuth('openai-codex', options)).resolves.toMatchObject({ credentialId: 'first', refresh: 'device-refresh' })
    expect(harness.loginOpenAI).toHaveBeenCalledExactlyOnceWith(options)
    expect([...harness.accounts.keys()]).toEqual(['first', 'other'])
    expect(harness.accounts.get('other')).toEqual(other)
  })

  it('never persists a completed OpenAI device sign-in after its caller has cancelled', async () => {
    const controller = new AbortController()
    harness.loginOpenAI.mockImplementationOnce(async () => {
      controller.abort(new Error('cancelled'))
      return xaiCredentials({ provider: 'openai-codex' })
    })
    await expect(loginProviderOAuth('openai-codex', { method: 'device_code', signal: controller.signal })).rejects.toThrow('cancelled')
    expect(harness.save).not.toHaveBeenCalled()
  })

  it('singleflights concurrent refreshes per provider', async () => {
    let completeRefresh!: (credentials: ProviderOAuthCredentials) => void
    harness.refreshXai.mockImplementationOnce(() => new Promise<ProviderOAuthCredentials>((resolve) => {
      completeRefresh = resolve
    }))

    const first = resolveProviderOAuthCredentials('xai')
    const second = resolveProviderOAuthCredentials('xai')
    expect(harness.refreshXai).toHaveBeenCalledOnce()

    completeRefresh(xaiCredentials({
      access: 'new-access',
      expires: Date.now() + 3_600_000,
    }))
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult?.access).toBe('new-access')
    expect(secondResult?.access).toBe('new-access')
    expect(harness.save).toHaveBeenCalledOnce()
  })

  it('refreshes two accounts independently while coalescing requests for the same account', async () => {
    const first = xaiCredentials({ credentialId: 'first', access: 'first-token' })
    const second = xaiCredentials({ credentialId: 'second', access: 'second-token' })
    harness.accounts.set(first.credentialId, first)
    harness.accounts.set(second.credentialId, second)
    harness.refreshXai.mockImplementation(async (credentials: ProviderOAuthCredentials) => ({ ...credentials, access: `${credentials.access}-refreshed`, expires: Date.now() + 3_600_000 }))
    const values = await Promise.all([
      resolveProviderOAuthCredentials('xai', { credentialId: 'first' }),
      resolveProviderOAuthCredentials('xai', { credentialId: 'second' }),
      resolveProviderOAuthCredentials('xai', { credentialId: 'first' }),
    ])
    expect(harness.refreshXai).toHaveBeenCalledTimes(2)
    expect(values.map(value => value?.access)).toEqual(['first-token-refreshed', 'second-token-refreshed', 'first-token-refreshed'])
    expect(harness.accounts.get('first')?.access).toBe('first-token-refreshed')
    expect(harness.accounts.get('second')?.access).toBe('second-token-refreshed')
  })

  it('reauthorizes a known principal in place while preserving a different account', async () => {
    const token = (sub: string) => `header.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.signature`
    const first = xaiCredentials({ credentialId: 'first', access: token('subject-a') })
    const second = xaiCredentials({ credentialId: 'second', access: token('subject-b') })
    harness.accounts.set('first', first)
    harness.accounts.set('second', second)
    harness.loginXai.mockResolvedValue({ ...first, credentialId: 'new-login-id', refresh: 'new-refresh' })
    expect(await loginProviderOAuth('xai')).toMatchObject({ credentialId: 'first', refresh: 'new-refresh' })
    expect([...harness.accounts.keys()]).toEqual(['first', 'second'])
    expect(harness.accounts.get('second')).toEqual(second)
  })

  it('clears a rejected refresh flight so the same provider can retry', async () => {
    harness.refreshXai.mockRejectedValueOnce(new Error('temporary refresh failure'))

    await expect(resolveProviderOAuthCredentials('xai')).rejects.toThrow('temporary refresh failure')
    expect(harness.refreshXai).toHaveBeenCalledOnce()

    await expect(resolveProviderOAuthCredentials('xai')).resolves.toMatchObject({
      access: 'new-access',
    })
    expect(harness.refreshXai).toHaveBeenCalledTimes(2)
  })

  it('uses JWT exp timing even when the stored deadline is still distant', async () => {
    harness.stored = xaiCredentials({ expires: Date.now() + 3_600_000 })
    harness.jwtExpiring.mockReturnValueOnce(true)

    await resolveProviderOAuthCredentials('xai')

    expect(harness.refreshXai).toHaveBeenCalledOnce()
  })

  it('does not overwrite a newer login that wins while refresh is in flight', async () => {
    let completeRefresh!: (credentials: ProviderOAuthCredentials) => void
    harness.refreshXai.mockImplementationOnce(() => new Promise<ProviderOAuthCredentials>((resolve) => {
      completeRefresh = resolve
    }))
    const resolving = resolveProviderOAuthCredentials('xai')
    harness.stored = xaiCredentials({
      access: 'replacement-login',
      credentialId: 'credential-2',
      expires: Date.now() + 3_600_000,
    })
    completeRefresh(xaiCredentials({ access: 'stale-refresh-result' }))

    await expect(resolving).rejects.toThrow('sign-in changed')
    expect(harness.save).not.toHaveBeenCalled()
    expect(harness.stored.access).toBe('replacement-login')
  })

  it('reuses a token another request already refreshed instead of replaying its refresh token', async () => {
    harness.stored = xaiCredentials({
      access: 'already-refreshed',
      expires: Date.now() + 3_600_000,
    })
    const updated = vi.fn()

    const result = await resolveProviderOAuthCredentials('xai', {
      forceRefresh: true,
      expectedAccess: 'stale-request-token',
      onUpdated: updated,
    })

    expect(result?.access).toBe('already-refreshed')
    expect(harness.refreshXai).not.toHaveBeenCalled()
    expect(updated).toHaveBeenCalledWith(harness.stored)
  })

  it('still refreshes when expectedAccess differs if the stored token has already expired', async () => {
    harness.stored = xaiCredentials({
      access: 'rotated-but-now-expired',
      expires: Date.now() - 10_000,
    })
    const updated = vi.fn()

    const result = await resolveProviderOAuthCredentials('xai', {
      forceRefresh: true,
      expectedAccess: 'even-older-request-token',
      onUpdated: updated,
    })

    expect(harness.refreshXai).toHaveBeenCalledOnce()
    expect(result?.access).toBe('new-access')
    expect(updated).toHaveBeenCalledWith(expect.objectContaining({ access: 'new-access' }))
  })

  it('persists refresh-only OpenAI Codex token rotations without losing the new refresh_token', async () => {
    const initial = xaiCredentials({
      provider: 'openai-codex',
      credentialId: 'codex-cred-1',
      accountId: 'workspace-a',
      access: 'unchanged-access',
      refresh: 'old-refresh',
      expires: Date.now() + 3_600_000,
    })
    harness.stored = initial
    harness.refreshOpenAI.mockResolvedValueOnce({
      ...initial,
      refresh: 'rotated-refresh-only',
    })

    const result = await resolveProviderOAuthCredentials('openai-codex', { forceRefresh: true })
    expect(result).toMatchObject({
      credentialId: 'codex-cred-1',
      accountId: 'workspace-a',
      access: 'unchanged-access',
      refresh: 'rotated-refresh-only',
    })
    expect(harness.save).toHaveBeenCalledWith(expect.objectContaining({
      refresh: 'rotated-refresh-only',
      accountId: 'workspace-a',
    }))
  })

  it('saves a rotated refresh_token first and rejects when the retained access_token or its JWT exp is already expired', async () => {
    const expiredAt = Date.now() - 60_000
    const expiredInitial = xaiCredentials({
      provider: 'openai-codex',
      credentialId: 'codex-cred-expired',
      accountId: 'workspace-a',
      access: 'expired-access',
      refresh: 'old-refresh',
      expires: expiredAt,
    })
    harness.stored = expiredInitial
    harness.refreshOpenAI.mockResolvedValueOnce({
      ...expiredInitial,
      refresh: 'rotated-refresh-only',
      expires: expiredAt,
    })
    const updated = vi.fn()

    await expect(resolveProviderOAuthCredentials('openai-codex', {
      forceRefresh: true,
      onUpdated: updated,
    })).rejects.toThrow('did not return a usable access token')

    expect(harness.save).toHaveBeenCalledWith(expect.objectContaining({
      credentialId: 'codex-cred-expired',
      accountId: 'workspace-a',
      access: 'expired-access',
      refresh: 'rotated-refresh-only',
      expires: expiredAt,
    }))
    expect(harness.stored).toMatchObject({
      access: 'expired-access',
      refresh: 'rotated-refresh-only',
      expires: expiredAt,
    })
    expect(updated).not.toHaveBeenCalled()

    const expiredJwt = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 30 })).toString('base64url')}.sig`
    const jwtInitial = xaiCredentials({
      provider: 'openai-codex',
      credentialId: 'codex-cred-expired-jwt',
      accountId: 'workspace-a',
      access: expiredJwt,
      refresh: 'old-refresh',
      expires: Date.now() + 3_600_000,
    })
    harness.stored = jwtInitial
    harness.refreshOpenAI.mockResolvedValueOnce({
      ...jwtInitial,
      refresh: 'rotated-refresh-after-jwt-exp',
    })

    await expect(resolveProviderOAuthCredentials('openai-codex', {
      forceRefresh: true,
      onUpdated: updated,
    })).rejects.toThrow('did not return a usable access token')

    expect(harness.save).toHaveBeenCalledWith(expect.objectContaining({
      refresh: 'rotated-refresh-after-jwt-exp',
    }))
    expect(updated).not.toHaveBeenCalled()
  })
})

describe('OpenAI Codex OAuth fetch', () => {
  function credentials(access: string, accountId = 'account-1'): ProviderOAuthCredentials {
    return {
      provider: 'openai-codex',
      access,
      refresh: 'refresh-token',
      expires: Date.now() + 3_600_000,
      credentialId: 'credential',
      accountId,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    harness.fetchResolveOverrideActive = true
    harness.resolve.mockReset()
    harness.netFetch.mockReset()
  })

  afterEach(() => {
    harness.fetchResolveOverrideActive = false
  })

  it('refuses an account change before sending an account-scoped read', async () => {
    harness.resolve.mockResolvedValue({ ...credentials('new-token'), credentialId: 'new-login' })
    const baseFetch = vi.fn<typeof fetch>()
    await expect(createOpenAICodexOAuthFetch({ credentialId: 'original-login', fetch: baseFetch })('https://chatgpt.com/backend-api/wham/usage')).rejects.toThrow('owner changed')
    expect(baseFetch).not.toHaveBeenCalled()
  })

  it('does not replay a quota request under an account that replaced the refreshing login', async () => {
    harness.resolve.mockResolvedValueOnce(credentials('old-token')).mockResolvedValueOnce({ ...credentials('new-token'), credentialId: 'replacement' })
    const baseFetch = vi.fn<typeof fetch>(async () => new Response('', { status: 401 }))
    await expect(createOpenAICodexOAuthFetch({ credentialId: 'credential', fetch: baseFetch })('https://chatgpt.com/backend-api/wham/usage')).rejects.toThrow('owner changed')
    expect(baseFetch).toHaveBeenCalledOnce()
  })

  it('uses Electron networking for account-scoped requests by default', async () => {
    harness.resolve.mockResolvedValue(credentials('host-token'))
    harness.netFetch.mockResolvedValue(new Response(null, { status: 200 }))
    await createOpenAICodexOAuthFetch({ credentialId: 'credential' })('https://chatgpt.com/backend-api/codex/models')
    expect(harness.netFetch).toHaveBeenCalledOnce()
    const request: Request = harness.netFetch.mock.calls[0][0]
    expect(request.headers.get('authorization')).toBe('Bearer host-token')
    expect(request.headers.get('chatgpt-account-id')).toBe('account-1')
  })

  it('adds the Codex bearer/account headers and refreshes exactly once after 401', async () => {
    harness.resolve
      .mockResolvedValueOnce(credentials('stale-token'))
      .mockResolvedValueOnce(credentials('fresh-token', 'account-2'))
    const attempts: Request[] = []
    const baseFetch = vi.fn(async (request: RequestInfo | URL) => {
      const prepared = request as Request
      attempts.push(prepared)
      return new Response('', { status: attempts.length === 1 ? 401 : 200 })
    })
    const sourceHeaders = new Headers({
      authorization: 'Bearer stale-caller-token',
      'chatgpt-account-id': 'stale-caller-account',
    })
    const fetch = createOpenAICodexOAuthFetch({ fetch: baseFetch as typeof globalThis.fetch })

    const response = await fetch('https://chatgpt.com/backend-api/codex/models', {
      headers: sourceHeaders,
    })

    expect(response.status).toBe(200)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(attempts[0]?.headers.get('authorization')).toBe('Bearer stale-token')
    expect(attempts[0]?.headers.get('chatgpt-account-id')).toBe('account-1')
    expect(attempts[1]?.headers.get('authorization')).toBe('Bearer fresh-token')
    expect(attempts[1]?.headers.get('chatgpt-account-id')).toBe('account-2')
    expect(sourceHeaders.get('authorization')).toBe('Bearer stale-caller-token')
    expect(sourceHeaders.get('chatgpt-account-id')).toBe('stale-caller-account')
    expect(harness.resolve.mock.calls[1]?.[1]).toMatchObject({
      forceRefresh: true,
      expectedAccess: 'stale-token',
    })
  })

  it('does not refresh again when the replay is also unauthorized', async () => {
    harness.resolve
      .mockResolvedValueOnce(credentials('stale-token'))
      .mockResolvedValueOnce(credentials('fresh-token'))
    const baseFetch = vi.fn(async () => new Response('', { status: 401 }))
    const fetch = createOpenAICodexOAuthFetch({ fetch: baseFetch as typeof globalThis.fetch })

    const response = await fetch('https://chatgpt.com/backend-api/codex/models')

    expect(response.status).toBe(401)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(harness.resolve).toHaveBeenCalledTimes(2)
  })
})

describe('xAI OAuth fetch', () => {
  function credentials(access: string, credentialId = 'credential'): ProviderOAuthCredentials {
    return {
      provider: 'xai',
      access,
      refresh: 'refresh-token',
      expires: Date.now() + 3_600_000,
      credentialId,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    harness.fetchResolveOverrideActive = true
    harness.resolve.mockReset()
    harness.netFetch.mockReset()
  })

  afterEach(() => {
    harness.fetchResolveOverrideActive = false
  })

  it('injects a fresh bearer and performs exactly one refresh/retry after 401', async () => {
    harness.resolve
      .mockResolvedValueOnce(credentials('stale-token'))
      .mockResolvedValueOnce(credentials('fresh-token'))
    const attempts: Request[] = []
    const baseFetch = vi.fn(async (request: RequestInfo | URL) => {
      const prepared = request as Request
      attempts.push(prepared)
      return new Response('', { status: attempts.length === 1 ? 401 : 200 })
    })
    const sourceHeaders = new Headers({ authorization: 'Bearer sdk-dummy' })
    const fetch = createXaiOAuthFetch({ fetch: baseFetch as typeof globalThis.fetch })

    const response = await fetch('https://api.x.ai/v1/responses', {
      method: 'POST',
      headers: sourceHeaders,
      body: '{"model":"grok-4.5"}',
    })

    expect(response.status).toBe(200)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(attempts[0]?.headers.get('authorization')).toBe('Bearer stale-token')
    expect(attempts[1]?.headers.get('authorization')).toBe('Bearer fresh-token')
    expect(attempts[1]?.headers.get('user-agent')).toBe('HongBaoShu/0.1.0-test')
    expect(sourceHeaders.get('authorization')).toBe('Bearer sdk-dummy')
    expect(harness.resolve.mock.calls[1]?.[1]).toMatchObject({
      forceRefresh: true,
      expectedAccess: 'stale-token',
    })
  })

  it('does not enter a second refresh loop when the retried request is also unauthorized', async () => {
    harness.resolve
      .mockResolvedValueOnce(credentials('stale-token'))
      .mockResolvedValueOnce(credentials('fresh-token'))
    const baseFetch = vi.fn(async () => new Response('', { status: 401 }))
    const fetch = createXaiOAuthFetch({ fetch: baseFetch as typeof globalThis.fetch })

    const response = await fetch('https://api.x.ai/v1/responses')

    expect(response.status).toBe(401)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(harness.resolve).toHaveBeenCalledTimes(2)
  })

  it('allows token rotation only while the admitted credential owner stays exact', async () => {
    harness.resolve
      .mockResolvedValueOnce(credentials('stale-token'))
      .mockResolvedValueOnce(credentials('fresh-token'))
    const baseFetch = vi.fn(async () => new Response('', { status: 401 }))
    const fetch = createXaiOAuthFetch({
      fetch: baseFetch as typeof globalThis.fetch,
      credentialId: 'credential',
    })

    expect(resolveMainProviderDynamicCredentialOwner(fetch)).toEqual({
      providerId: 'xai',
      credentialId: 'credential',
    })

    await fetch('https://api.x.ai/v1/responses')

    expect(baseFetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    { label: 'account switch', resolved: credentials('other-token', 'other-account') },
    { label: 'logout', resolved: null },
  ])('fails closed before transport on $label', async ({ resolved }) => {
    harness.resolve.mockResolvedValueOnce(resolved)
    const baseFetch = vi.fn(async () => new Response('', { status: 200 }))
    const fetch = createXaiOAuthFetch({
      fetch: baseFetch as typeof globalThis.fetch,
      credentialId: 'credential',
    })

    await expect(fetch('https://api.x.ai/v1/responses')).rejects.toThrow(
      resolved ? 'owner changed' : 'not signed in',
    )
    expect(baseFetch).not.toHaveBeenCalled()
  })

  it('fails closed when a 401 refresh crosses to another account', async () => {
    harness.resolve
      .mockResolvedValueOnce(credentials('stale-token'))
      .mockResolvedValueOnce(credentials('other-token', 'other-account'))
    const baseFetch = vi.fn(async () => new Response('', { status: 401 }))
    const fetch = createXaiOAuthFetch({
      fetch: baseFetch as typeof globalThis.fetch,
      credentialId: 'credential',
    })

    await expect(fetch('https://api.x.ai/v1/responses')).rejects.toThrow('owner changed')
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })
})

describe('Host credential pool ownership', () => {
  let directory: string
  let dispose: (() => void) | undefined

  beforeEach(() => {
    fs.mkdirSync(path.join(process.cwd(), '.tmp/test-artifacts'), { recursive: true })
    directory = fs.mkdtempSync(path.join(process.cwd(), '.tmp/test-artifacts/credential-pool-'))
    harness.poolMode = true
    harness.poolCredentials = []
  })

  afterEach(() => {
    dispose?.()
    dispose = undefined
    harness.poolMode = false
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const config = (): ApiProviderConfig => ({
    keyRotationMode: 'round_robin',
    activeApiKeyId: 'a',
    apiKeys: [{ id: 'a', name: 'A', apiKey: 'private-a' }, { id: 'b', name: 'B', apiKey: 'private-b' }],
  })
  const quota = (id: string, value: string): ProviderQuotaChannel => ({
    id: `deepseek:key:${id}`,
    provider: 'deepseek',
    name: id,
    source: 'deepseek_balance',
    status: 'ready',
    checkedAt: 10,
    nextRefreshAt: 1000,
    reading: { windows: [], balances: [{ id: 'CNY', currency: 'CNY', amount: value }] },
  })

  it('persists sticky assignments across owner recreation without persisting credentials', () => {
    const file = path.join(directory, 'bindings.json')
    const first = new ProviderCredentialPoolService(file)
    expect(first.select('deepseek', config(), 'session-a').credentialId).toBe('a')
    expect(first.select('deepseek', config(), 'session-b').credentialId).toBe('b')
    const restored = new ProviderCredentialPoolService(file)
    expect(restored.select('deepseek', config(), 'session-a').credentialId).toBe('a')
    expect(fs.readFileSync(file, 'utf8')).not.toContain('private-')
  })

  it('previews, rotates and restores only independently routed keys when the channel endpoint is unreadable', () => {
    const file = path.join(directory, 'bindings.json'), owner = new ProviderCredentialPoolService(file)
    const channel: ApiProviderConfig = {
      baseUrl: UNREADABLE_PROVIDER_ROUTE_ENDPOINT,
      activeApiKeyId: 'inherited',
      keyRotationMode: 'round_robin',
      apiKeys: [
        { id: 'inherited', name: 'Inherited', apiKey: 'fixture-a' },
        { id: 'b', name: 'B', apiKey: 'fixture-b', baseUrl: 'https://b.example/v1' },
        { id: 'c', name: 'C', apiKey: 'fixture-c', baseUrl: 'https://c.example/v1' },
      ],
    }
    expect(owner.select('custom', channel).credentialId).toBe('b')
    expect(fs.existsSync(file)).toBe(false)
    expect(owner.select('custom', channel, 'one').credentialId).toBe('b')
    expect(owner.select('custom', channel, 'two').credentialId).toBe('c')
    expect(new ProviderCredentialPoolService(file).select('custom', channel, 'two')).toMatchObject({ credentialId: 'c', reason: 'sticky' })
    expect(owner.select('custom', channel, 'one', { exclude: ['b', 'c'] }).credentialId).toBeUndefined()
    expect(owner.select('custom', { ...channel, keyRotationMode: 'manual' }, 'fixed').credentialId).toBeUndefined()
    expect(owner.select('custom', { ...channel, keyRotationMode: 'manual', activeApiKeyId: 'c' }, 'fixed').credentialId).toBe('c')
  })

  it('changes only the next assignment when a current reading drops below the configured threshold', () => {
    let rows = [quota('a', '10'), quota('b', '30')]
    dispose = registerCredentialPoolQuotaReader({ peek: () => ({ generatedAt: 10, channels: rows }), read: async () => ({ generatedAt: 10, channels: rows }) })
    const owner = new ProviderCredentialPoolService(path.join(directory, 'bindings.json'), () => 100)
    const settings = { ...config(), credentialPool: { balanceThresholds: { CNY: 5 } } }
    const admitted = owner.select('deepseek', settings, 'session')
    rows = [quota('a', '4'), quota('b', '30')]
    expect(admitted.credentialId).toBe('a')
    expect(owner.select('deepseek', settings, 'session')).toMatchObject({ credentialId: 'b', reason: 'low_quota' })
  })

  it('keeps a funded DeepSeek identity selectable when its first currency has a zero balance', () => {
    const row = quota('a', '90.10')
    row.reading!.balances.unshift({ id: 'USD', currency: 'USD', amount: '0.00' })
    dispose = registerCredentialPoolQuotaReader({ peek: () => ({ generatedAt: 10, channels: [row] }), read: async () => ({ generatedAt: 10, channels: [row] }) })
    const owner = new ProviderCredentialPoolService(path.join(directory, 'bindings.json'), () => 100)
    const settings: ApiProviderConfig = { ...config(), keyRotationMode: 'manual', apiKeys: [config().apiKeys![0]] }
    expect(owner.select('deepseek', settings, 'session').credentialId).toBe('a')
    row.reading!.balances.reverse()
    expect(owner.select('deepseek', settings, 'session').credentialId).toBe('a')
    row.reading!.balances.forEach(balance => { balance.amount = '0.00' })
    expect(owner.select('deepseek', settings, 'session').credentialId).toBeUndefined()
  })

  it('applies one explicitly associated Google balance to every bound key without using another provider or paused key', () => {
    const account = (id: string, credentialIds: string[], amount: string): ProviderQuotaChannel => ({
      id: `google:billing:${id}`,
      provider: 'google',
      name: 'Same display name',
      credentialIds,
      source: 'google_web',
      status: 'ready',
      checkedAt: 10,
      observedAt: 10,
      nextRefreshAt: 1000,
      reading: { windows: [], balances: [{ id: 'prepaid', currency: 'USD', amount }] },
    })
    const shared = account('shared', ['a', 'b'], '4')
    const rows = [{ ...account('foreign', ['a', 'b', 'c'], '0'), provider: 'other' }, shared, account('separate', ['c'], '25')]
    dispose = registerCredentialPoolQuotaReader({ peek: () => ({ generatedAt: 10, channels: rows }), read: async () => ({ generatedAt: 10, channels: rows }) })
    const owner = new ProviderCredentialPoolService(path.join(directory, 'bindings.json'), () => 100)
    const settings: ApiProviderConfig = {
      ...config(),
      keyRotationMode: 'failover',
      credentialPool: { balanceThresholds: { USD: 5 } },
      apiKeys: [...config().apiKeys!, { id: 'c', name: 'C', apiKey: 'private-c' }],
    }
    expect(owner.select('google', settings, 'new-session').credentialId).toBe('c')
    shared.reading!.balances[0].amount = '0'
    expect(owner.select('google', settings, 'next-session').credentialId).toBe('c')
    expect(owner.select('google', { ...settings, apiKeys: settings.apiKeys!.map(key => ({ ...key, enabled: key.id !== 'c' })) }, 'paused').credentialId).toBeUndefined()
  })

  it('keeps manual revalidation and replacement credentials available without request-failure cooldown state', () => {
    const owner = new ProviderCredentialPoolService(path.join(directory, 'bindings.json'), () => 100)
    const settings = { ...config(), keyRotationMode: 'failover' as const }
    expect(owner.select('deepseek', settings, 'session').credentialId).toBe('a')
    expect(owner.select('deepseek', settings, 'other').credentialId).toBe('a')
    const replaced = { ...settings, apiKeys: [{ id: 'a', name: 'A', apiKey: 'replacement' }, settings.apiKeys![1]] }
    expect(owner.select('deepseek', replaced, 'replacement-session')).toMatchObject({ credentialId: 'a' })
    expect(owner.select('deepseek', settings, 'new-session').credentialId).toBe('a')
  })

  it('returns the actual exhausted quota reset and keeps fixed selection authoritative', () => {
    harness.poolCredentials = [{ provider: 'openai-codex', credentialId: 'account', access: 'secret' }]
    const rows: ProviderQuotaChannel[] = [{ id: 'openai-codex:oauth:account', provider: 'openai-codex', name: 'Account', source: 'codex_usage', status: 'ready', checkedAt: 1, nextRefreshAt: 1000, reading: { balances: [], windows: [{ id: 'codex:primary_window', usedPercent: 100, resetsAt: 700 }, { id: 'codex:secondary_window', usedPercent: 100, resetsAt: 900 }] } }]
    dispose = registerCredentialPoolQuotaReader({ peek: () => ({ generatedAt: 10, channels: rows }), read: async () => ({ generatedAt: 10, channels: rows }) })
    const owner = new ProviderCredentialPoolService(path.join(directory, 'bindings.json'), () => 100)
    expect(owner.select('openai-codex', { authType: 'oauth', keyRotationMode: 'manual' }, 'session')).toMatchObject({ reason: 'unavailable', retryAt: 900 })
  })

  it('ignores code-review exhaustion and stale quota for ordinary Codex conversation selection', () => {
    harness.poolCredentials = [{ provider: 'openai-codex', credentialId: 'account', access: 'secret' }]
    const rows: ProviderQuotaChannel[] = [{ id: 'openai-codex:oauth:account', provider: 'openai-codex', name: 'Account', source: 'codex_usage', status: 'ready', checkedAt: 1, nextRefreshAt: 1000, reading: { balances: [], windows: [{ id: 'code_review:primary_window', usedPercent: 100 }, { id: 'codex:primary_window', usedPercent: 20 }] } }]
    dispose = registerCredentialPoolQuotaReader({ peek: () => ({ generatedAt: 1, channels: rows }), read: async () => ({ generatedAt: 1, channels: rows }) })
    const owner = new ProviderCredentialPoolService(path.join(directory, 'bindings.json'), () => 100)
    expect(owner.select('openai-codex', { authType: 'oauth' }, 'session').credentialId).toBe('account')
    rows[0] = { ...rows[0], status: 'stale', reading: { balances: [], windows: [{ id: 'codex:primary_window', usedPercent: 100 }] } }
    expect(owner.select('openai-codex', { authType: 'oauth' }, 'session').credentialId).toBe('account')
  })

  it('treats enterprise spend_control reached as unavailable for Codex credential selection', () => {
    harness.poolCredentials = [
      { provider: 'openai-codex', credentialId: 'capped', access: 'secret-1' },
      { provider: 'openai-codex', credentialId: 'healthy', access: 'secret-2' },
    ]
    const rows: ProviderQuotaChannel[] = [
      {
        id: 'openai-codex:oauth:capped',
        provider: 'openai-codex',
        name: 'Enterprise Capped',
        source: 'codex_usage',
        status: 'ready',
        checkedAt: 1,
        nextRefreshAt: 1000,
        reading: { balances: [], windows: [], plan: 'enterprise_cbp_usage_based', spendControlReached: true },
      },
      {
        id: 'openai-codex:oauth:healthy',
        provider: 'openai-codex',
        name: 'Healthy',
        source: 'codex_usage',
        status: 'ready',
        checkedAt: 1,
        nextRefreshAt: 1000,
        reading: { balances: [], windows: [{ id: 'codex:primary_window', usedPercent: 15 }] },
      },
    ]
    dispose = registerCredentialPoolQuotaReader({ peek: () => ({ generatedAt: 1, channels: rows }), read: async () => ({ generatedAt: 1, channels: rows }) })
    const owner = new ProviderCredentialPoolService(path.join(directory, 'bindings.json'), () => 100)
    expect(owner.select('openai-codex', { authType: 'oauth', keyRotationMode: 'failover' }, 'session')).toMatchObject({ credentialId: 'healthy' })
    expect(owner.select('openai-codex', { authType: 'oauth', keyRotationMode: 'manual', oauthAccountId: 'capped' }, 'manual-session')).toMatchObject({ reason: 'unavailable' })
  })

  it('preserves and refuses a future assignment schema rather than resetting it', () => {
    const file = path.join(directory, 'bindings.json'), bytes = '{"version":99,"future":"preserve"}'
    fs.writeFileSync(file, bytes)
    expect(() => new ProviderCredentialPoolService(file).select('deepseek', config(), 'session')).toThrow('unsupported_version')
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes)
  })

  it('keeps legacy fixed selection independent of an unused future routing ledger', () => {
    const file = path.join(directory, 'bindings.json'), bytes = '{"version":99,"future":"preserve"}'
    fs.writeFileSync(file, bytes)
    expect(new ProviderCredentialPoolService(file).select('deepseek', { ...config(), keyRotationMode: 'manual', activeApiKeyId: 'b' }, 'fixed-session').credentialId).toBe('b')
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes)
  })

  it('keeps a live fixed assignment sticky when switching to automatic allocation', () => {
    const owner = new ProviderCredentialPoolService(path.join(directory, 'bindings.json'))
    expect(owner.select('deepseek', { ...config(), keyRotationMode: 'manual', activeApiKeyId: 'b' }, 'session').credentialId).toBe('b')
    expect(owner.select('deepseek', config(), 'session')).toMatchObject({ credentialId: 'b', reason: 'sticky' })
  })

  it('does not use OpenAI costs as remaining credit or a low-balance signal', () => {
    const rows: ProviderQuotaChannel[] = [{
      id: 'openai:key:a',
      provider: 'openai',
      name: 'A',
      source: 'openai_costs',
      status: 'ready',
      checkedAt: 1,
      nextRefreshAt: 1000,
      reading: { balances: [], windows: [], costs: { startTime: 0, endTime: 100, scope: 'organization', amounts: [{ currency: 'USD', amount: '0' }] } },
    }]
    dispose = registerCredentialPoolQuotaReader({ peek: () => ({ generatedAt: 10, channels: rows }), read: async () => ({ generatedAt: 10, channels: rows }) })
    const owner = new ProviderCredentialPoolService(path.join(directory, 'bindings.json'), () => 100)
    const settings: ApiProviderConfig = { ...config(), keyRotationMode: 'manual', credentialPool: { lowQuotaAvoidance: true, balanceThresholds: { USD: 5 } } }
    expect(owner.select('openai', settings, 'session').credentialId).toBe('a')
    rows[0].reading!.costs!.amounts[0].amount = '10000'
    expect(owner.select('openai', settings, 'session').credentialId).toBe('a')
    rows[0] = { ...rows[0], status: 'authorization_required', reading: undefined, reason: 'openai_billing_authorization' }
    expect(owner.select('openai', settings, 'session').credentialId).toBe('a')
  })
})
