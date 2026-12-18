// SPDX-License-Identifier: MPL-2.0
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronHarness = vi.hoisted(() => ({
  userDataPath: '',
  appPath: '',
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: vi.fn((name: string) => {
      if (name !== 'userData') throw new Error(`Unexpected Electron path: ${name}`)
      return electronHarness.userDataPath
    }),
    getAppPath: vi.fn(() => electronHarness.appPath),
  },
}).electronMock)

import { readMcpCredentialValue } from '../../persistence/mcp-credential-store'
import {
  loadOwnerWebSearchSecretStore,
  replaceOwnerWebSearchSecretStore,
} from '../../persistence/web-search-secret-store'
import {
  ProviderAuthStoreUnsupportedVersionError,
  listProviderOAuthCredentials,
  loadProviderApiKeySecretStore,
  loadProviderApiKeySecrets,
  loadProviderOAuthCredentials,
  migrateLegacyProviderApiKeySecrets,
  providerAuthStoreTestHooks,
  registerProviderCredentialOwnerListener,
  removeProviderOAuthCredentials,
  replaceProviderApiKeySecretStore,
  saveProviderApiKeySecrets,
  saveProviderOAuthCredentials,
} from './provider-auth-store'

describe('provider OAuth credential store', () => {
  let runDirectory = ''
  let authPath = ''
  const hardenAcl = vi.fn()

  beforeEach(() => {
    const testRoot = path.join(process.cwd(), '.tmp', 'test-artifacts')
    mkdirSync(testRoot, { recursive: true })
    runDirectory = mkdtempSync(path.join(testRoot, 'provider-auth-store-'))
    electronHarness.userDataPath = runDirectory
    electronHarness.appPath = process.cwd()
    authPath = path.join(runDirectory, 'auth.json')
    hardenAcl.mockReset()
    providerAuthStoreTestHooks.setAuthStorePath(authPath)
    providerAuthStoreTestHooks.setWindowsAclHardener(hardenAcl)
  })

  afterEach(() => {
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    rmSync(runDirectory, { recursive: true, force: true })
  })

  it('atomically preserves credentials from multiple providers', () => {
    saveProviderOAuthCredentials({
      provider: 'xai',
      access: 'xai-access',
      refresh: 'xai-refresh',
      expires: 123_456,
      credentialId: 'xai-credential',
    })
    saveProviderOAuthCredentials({
      provider: 'openai-codex',
      access: 'openai-access',
      refresh: 'openai-refresh',
      expires: 234_567,
      credentialId: 'openai-credential',
    })

    expect(loadProviderOAuthCredentials('xai')?.access).toBe('xai-access')
    expect(loadProviderOAuthCredentials('openai-codex')?.access).toBe('openai-access')
    expect(readdirSync(runDirectory).filter((name) => name.endsWith('.tmp'))).toEqual([])
    if (process.platform === 'win32') {
      expect(hardenAcl).toHaveBeenCalled()
      expect(hardenAcl.mock.calls.every(([target]) => path.dirname(target) === path.dirname(authPath) && target.endsWith('.tmp'))).toBe(true)
    }
  })

  it('notifies runtime owners on credential changes and removal, without treating token refresh as an account switch', () => {
    const changed = vi.fn()
    const detach = registerProviderCredentialOwnerListener(changed)
    const account = { provider: 'xai' as const, access: 'first', refresh: 'refresh', expires: 123_456, credentialId: 'account-a' }
    try {
      saveProviderOAuthCredentials(account)
      expect(changed).toHaveBeenCalledTimes(1)
      saveProviderOAuthCredentials({ ...account, access: 'refreshed', expires: 234_567 })
      expect(changed).toHaveBeenCalledTimes(1)
      saveProviderApiKeySecrets('deepseek', { key: 'first' })
      saveProviderApiKeySecrets('deepseek', { key: 'first' })
      expect(changed).toHaveBeenCalledTimes(2)
      saveProviderApiKeySecrets('deepseek', { key: 'replacement' })
      removeProviderOAuthCredentials('xai', 'account-a')
      expect(changed.mock.calls).toEqual([['xai'], ['deepseek'], ['deepseek'], ['xai']])
    } finally { detach() }
  })

  it('stores provider API keys in the owner-only credential file and preserves OAuth data', () => {
    saveProviderOAuthCredentials({
      provider: 'xai',
      access: 'oauth-access',
      refresh: 'oauth-refresh',
      expires: 123_456,
      credentialId: 'oauth-credential',
    })
    saveProviderApiKeySecrets('deepseek', {
      primary: 'deepseek-secret-1',
      fallback: 'deepseek-secret-2',
    })

    expect(loadProviderApiKeySecrets('deepseek')).toEqual({
      primary: 'deepseek-secret-1',
      fallback: 'deepseek-secret-2',
    })
    expect(loadProviderOAuthCredentials('xai')?.access).toBe('oauth-access')

    saveProviderOAuthCredentials({
      provider: 'openai-codex',
      access: 'codex-access',
      refresh: 'codex-refresh',
      expires: 234_567,
      credentialId: 'codex-credential',
    })
    expect(loadProviderApiKeySecrets('deepseek')).toEqual({
      primary: 'deepseek-secret-1',
      fallback: 'deepseek-secret-2',
    })
    if (process.platform === 'win32') {
      expect(hardenAcl.mock.calls.every(([target]) => path.dirname(target) === path.dirname(authPath) && target.endsWith('.tmp'))).toBe(true)
    }
  })

  it('retains multiple accounts and refreshes or removes only the specified identity', () => {
    const first = { provider: 'xai' as const, access: 'first', refresh: 'first-refresh', expires: 123_456, credentialId: 'first-id' }
    const second = { ...first, access: 'second', refresh: 'second-refresh', credentialId: 'second-id' }
    saveProviderOAuthCredentials(first)
    saveProviderOAuthCredentials(second)
    expect(listProviderOAuthCredentials('xai')).toEqual([first, second])
    expect(loadProviderOAuthCredentials('xai')).toEqual(first)
    saveProviderOAuthCredentials({ ...second, access: 'second-refreshed' })
    expect(loadProviderOAuthCredentials('xai', 'first-id')?.access).toBe('first')
    expect(loadProviderOAuthCredentials('xai', 'second-id')?.access).toBe('second-refreshed')
    removeProviderOAuthCredentials('xai', 'first-id')
    expect(loadProviderOAuthCredentials('xai', 'first-id')).toBeNull()
    expect(loadProviderOAuthCredentials('xai')?.credentialId).toBe('second-id')
    expect(loadProviderOAuthCredentials('xai', 'constructor')).toBeNull()
  })

  it('migrates v3 without losing keys, sibling namespaces, unknown providers or credential fields', () => {
    writeFileSync(authPath, JSON.stringify({
      schemaVersion: '2026-08-31.provider-auth.v3', futureRoot: { keep: true },
      providers: {
        xai: { provider: 'xai', credentialId: 'existing', access: 'old', refresh: 'refresh', expires: 123_456, futureCredential: { keep: true } },
        futureProvider: { keep: 'opaque' },
      }, apiKeys: { deepseek: { primary: 'api-secret' } },
    }))
    expect(loadProviderOAuthCredentials('xai', 'existing')?.access).toBe('old')
    saveProviderApiKeySecrets('deepseek', { primary: 'api-secret', backup: 'backup-secret' })
    const saved = JSON.parse(readFileSync(authPath, 'utf8'))
    expect(saved.futureRoot).toEqual({ keep: true })
    expect(saved.providers.futureProvider).toEqual({ keep: 'opaque' })
    expect(saved.providers.xai.accounts.existing.futureCredential).toEqual({ keep: true })
    expect(saved.apiKeys.deepseek).toEqual({ primary: 'api-secret', backup: 'backup-secret' })
  })

  it('preserves Web Search, OAuth, and provider API-key namespaces across sibling writes', () => {
    replaceOwnerWebSearchSecretStore([{
      scopeId: 'settings',
      providerId: 'brave',
      secretId: 'main-key',
      apiKey: 'brave-owner-secret',
      updatedAtMs: 1,
    }])
    saveProviderOAuthCredentials({
      provider: 'xai',
      access: 'oauth-access',
      refresh: 'oauth-refresh',
      expires: 123_456,
      credentialId: 'oauth-credential',
    })
    saveProviderApiKeySecrets('deepseek', { primary: 'provider-secret' })

    expect(loadOwnerWebSearchSecretStore()).toEqual([
      expect.objectContaining({ providerId: 'brave', apiKey: 'brave-owner-secret' }),
    ])
    replaceOwnerWebSearchSecretStore([{
      scopeId: 'settings',
      providerId: 'tavily',
      secretId: 'main-key',
      apiKey: 'tavily-owner-secret',
      updatedAtMs: 2,
    }])
    expect(loadProviderOAuthCredentials('xai')?.access).toBe('oauth-access')
    expect(loadProviderApiKeySecrets('deepseek')).toEqual({ primary: 'provider-secret' })
  })

  it('retains a damaged account, refuses its identity, and reads other credentials in the same file', () => {
    const healthy = { provider: 'xai' as const, access: 'sibling-access', refresh: 'refresh', expires: 123_456, credentialId: 'healthy' }
    const broken = { ...healthy, credentialId: 'broken', refresh: { future: 'keep' } }
    const other = { ...healthy, provider: 'openai-codex' as const, credentialId: 'other' }
    const mcp = { id: 'local-mcp', name: 'Fixture', value: 'synthetic-mcp' }
    const raw = {
      schemaVersion: '2026-10-05.provider-auth.v4',
      providers: {
        xai: { activeCredentialId: 'broken', accounts: { broken, healthy } },
        'openai-codex': { activeCredentialId: 'other', accounts: { other } },
      },
      apiKeys: { deepseek: { primary: 'synthetic-provider' } },
      mcpCredentials: [mcp],
    }
    const contents = JSON.stringify(raw)
    writeFileSync(authPath, contents)
    expect(loadProviderOAuthCredentials('xai')).toBeNull()
    expect(loadProviderOAuthCredentials('xai', 'healthy')).toEqual(healthy)
    expect(listProviderOAuthCredentials('xai')).toEqual([healthy])
    expect(loadProviderOAuthCredentials('openai-codex')).toEqual(other)
    expect(loadProviderApiKeySecrets('deepseek')).toEqual(raw.apiKeys.deepseek)
    expect(readMcpCredentialValue('local-mcp')).toBe(mcp.value)
    expect(readFileSync(authPath, 'utf8')).toBe(contents)
    expect(() => saveProviderOAuthCredentials({ ...healthy, credentialId: 'broken' })).toThrow('provider_credential_record_unavailable')
    saveProviderOAuthCredentials({ ...healthy, access: 'refreshed' })
    const saved = JSON.parse(readFileSync(authPath, 'utf8'))
    expect(saved.providers.xai).toEqual({ activeCredentialId: 'broken', accounts: { broken, healthy: { ...healthy, access: 'refreshed' } } })
    expect(saved.mcpCredentials).toEqual([mcp])
    expect(readdirSync(runDirectory).some(name => name.includes('.corrupt.'))).toBe(false)
  })

  it('keeps valid large key pools usable and preserves damaged or colliding values on unrelated writes', () => {
    const many = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`key-${index}`, `synthetic-${index}`]))
    const damaged = { futureValue: true }
    const raw = {
      schemaVersion: '2026-10-05.provider-auth.v4',
      providers: {},
      apiKeys: { deepseek: { ...many, damaged, collision: 'first', ' collision ': 'second' }, another: { regular: 'before' }, invalidPool: [damaged] },
    }
    writeFileSync(authPath, JSON.stringify(raw))
    expect(loadProviderApiKeySecrets('deepseek')).toEqual(many)
    expect(loadProviderApiKeySecrets('another')).toEqual({ regular: 'before' })
    expect(loadProviderApiKeySecrets('invalidPool')).toEqual({})
    replaceProviderApiKeySecretStore({ ...loadProviderApiKeySecretStore(), another: { regular: 'updated' } })
    expect(() => saveProviderApiKeySecrets('deepseek', { ...many, damaged: 'must-not-overwrite' })).toThrow('provider_credential_record_unavailable')
    expect(migrateLegacyProviderApiKeySecrets('deepseek', { damaged: 'retained-legacy', valid: 'migrated' })).toEqual({ ...many, valid: 'migrated' })
    const saved = JSON.parse(readFileSync(authPath, 'utf8'))
    expect(saved.apiKeys).toEqual({ ...raw.apiKeys, another: { regular: 'updated' }, deepseek: { ...raw.apiKeys.deepseek, valid: 'migrated' } })
    expect(saved.providerCredentialRecovery).toEqual([{ kind: 'api_key', providerId: 'deepseek', id: 'damaged', secret: 'retained-legacy' }])
  })

  it('isolates a malformed web search credential without moving the shared credential file', () => {
    saveProviderApiKeySecrets('deepseek', { healthy: 'synthetic-provider' })
    const raw = JSON.parse(readFileSync(authPath, 'utf8'))
    const healthy = { scopeId: 'settings', providerId: 'brave', secretId: 'healthy', apiKey: 'synthetic-search', updatedAtMs: 1 }
    const broken = { ...healthy, secretId: 'broken', apiKey: { future: true } }
    raw.webSearchSecrets = [healthy, broken]
    writeFileSync(authPath, JSON.stringify(raw))
    expect(loadOwnerWebSearchSecretStore()).toEqual([healthy])
    const updated = { ...healthy, apiKey: 'synthetic-replacement' }
    replaceOwnerWebSearchSecretStore([updated])
    expect(loadProviderApiKeySecrets('deepseek')).toEqual(raw.apiKeys.deepseek)
    expect(JSON.parse(readFileSync(authPath, 'utf8')).webSearchSecrets).toEqual([updated, broken])
    expect(readdirSync(runDirectory).some(name => name.includes('.corrupt.'))).toBe(false)
  })

  it('migrates legacy config keys without replacing credentials already in the key store', () => {
    saveProviderApiKeySecrets('deepseek', { primary: 'stored-secret' })
    expect(migrateLegacyProviderApiKeySecrets('deepseek', {
      primary: 'legacy-must-not-win',
      fallback: 'legacy-fallback',
    })).toEqual({
      primary: 'stored-secret',
      fallback: 'legacy-fallback',
    })
    expect(loadProviderApiKeySecrets('deepseek')).toEqual({
      primary: 'stored-secret',
      fallback: 'legacy-fallback',
    })
  })

  it('backs up malformed token bytes before recovering with an empty store', () => {
    writeFileSync(authPath, '{"providers":', 'utf8')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    expect(loadProviderOAuthCredentials('xai')).toBeNull()
    expect(existsSync(authPath)).toBe(false)
    const backup = readdirSync(runDirectory).find((name) => name.startsWith('auth.json.corrupt.'))
    expect(backup).toBeTruthy()
    expect(readFileSync(path.join(runDirectory, backup!), 'utf8')).toBe('{"providers":')

    saveProviderOAuthCredentials({
      provider: 'xai',
      access: 'new-access',
      refresh: 'new-refresh',
      expires: 456_789,
      credentialId: 'new-credential',
    })
    expect(loadProviderOAuthCredentials('xai')?.access).toBe('new-access')
    expect(existsSync(path.join(runDirectory, backup!))).toBe(true)
    warning.mockRestore()
  })

  it('persists one stable credential identity when loading a legacy record', () => {
    writeFileSync(authPath, JSON.stringify({
      schemaVersion: 'legacy',
      providers: {
        xai: {
          provider: 'xai',
          access: 'legacy-access',
          refresh: 'legacy-refresh',
          expires: 345_678,
        },
      },
    }), 'utf8')

    const first = loadProviderOAuthCredentials('xai')
    const persisted = JSON.parse(readFileSync(authPath, 'utf8')) as {
      providers: { xai: { activeCredentialId: string } }
    }
    const second = loadProviderOAuthCredentials('xai')

    expect(first?.credentialId).toBeTruthy()
    expect(persisted.providers.xai.activeCredentialId).toBe(first?.credentialId)
    expect(second?.credentialId).toBe(first?.credentialId)
  })

  it('rejects a future auth schema without changing its bytes', () => {
    const futureBytes = `${JSON.stringify({
      schemaVersion: '2027-01-01.provider-auth.v4',
      providers: {
        xai: {
          provider: 'xai',
          access: 'future-access',
          refresh: 'future-refresh',
          expires: 345_678,
          credentialId: 'future-credential',
          futureRefreshBinding: 'future-only',
        },
        futureProvider: {
          access: 'future-provider-access',
        },
      },
      apiKeys: {},
      futureField: { retention: 'future-only' },
    }, null, 2)}\n`
    writeFileSync(authPath, futureBytes, 'utf8')

    expect(() => loadProviderOAuthCredentials('xai'))
      .toThrowError(ProviderAuthStoreUnsupportedVersionError)
    expect(readFileSync(authPath, 'utf8')).toBe(futureBytes)
    expect(readdirSync(runDirectory).filter((name) => name.includes('.corrupt.'))).toEqual([])
  })

  it('backs up an empty credential store instead of silently accepting it', () => {
    const emptyBytes = ' \r\n\t'
    writeFileSync(authPath, emptyBytes, 'utf8')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    expect(loadProviderOAuthCredentials('xai')).toBeNull()
    expect(existsSync(authPath)).toBe(false)
    const backup = readdirSync(runDirectory).find((name) => name.startsWith('auth.json.corrupt.'))
    expect(backup).toBeTruthy()
    expect(readFileSync(path.join(runDirectory, backup!), 'utf8')).toBe(emptyBytes)

    warning.mockRestore()
  })
})

describe('Provider auth app-owned storage boundary', () => {
  const runDirectories: string[] = []

  beforeEach(() => {
    const runDirectory = mkdtempSync(path.join(tmpdir(), 'hbs-auth-storage-test-'))
    runDirectories.push(runDirectory)
    electronHarness.appPath = path.join(runDirectory, 'workspace')
    electronHarness.userDataPath = path.join(runDirectory, 'user-data')
    mkdirSync(electronHarness.appPath, { recursive: true })
    mkdirSync(electronHarness.userDataPath, { recursive: true })
    providerAuthStoreTestHooks.setAuthStorePath(undefined)
  })

  afterEach(() => {
    providerAuthStoreTestHooks.setAuthStorePath(undefined)
    for (const directory of runDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('does not read or copy a former workspace-local auth store', () => {
    const legacyConfigDirectory = path.join(electronHarness.appPath, '.config')
    mkdirSync(legacyConfigDirectory, { recursive: true })
    const legacyAuthPath = path.join(legacyConfigDirectory, 'auth.json')
    const legacyBytes = JSON.stringify({
      schemaVersion: '2026-08-09.provider-auth.v1',
      providers: { xai: { provider: 'xai', access: 'legacy-marker' } },
    })
    writeFileSync(legacyAuthPath, legacyBytes, 'utf8')

    expect(providerAuthStoreTestHooks.authStorePath()).toBe(
      path.join(electronHarness.userDataPath, '.config', 'auth.json'),
    )
    expect(loadProviderOAuthCredentials('xai')).toBeNull()
    expect(readFileSync(legacyAuthPath, 'utf8')).toBe(legacyBytes)
  })
})
