// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { promisify } from 'node:util'
import { BrowserWindow, net, shell } from 'electron'
import type Database from 'better-sqlite3'
import {
  assertOwnerSecretStoreEncrypted,
  readOwnerOnlySecretStoreDocument,
  updateOwnerOnlySecretStoreDocument,
} from '../persistence/owner-only-secret-store'
import {
  PRIMARY_EMAIL_ACCOUNT_ID,
  updateStoredEmailAccount,
  updateStoredGithubAccount,
} from '../secretary/secretary-work-accounts'
import { verifyGithubAccount } from '../secretary/secretary-github-client'
import { record, required } from '../secretary/secretary-store'

import { grantedCapabilities, requestedScopes, scopeList } from './connection-scopes'
import { redactConnectionText, redactConnectionValue } from './connection-redaction'

interface ConnectionOwner {
  installationId: string
  signal?: AbortSignal
  assertCurrent(): void
}
function mailSlotKey(accountId?: string) {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  return !clean || clean === PRIMARY_EMAIL_ACCOUNT_ID ? 'mail' : 'mail:' + clean
}
function accountKey(provider: Provider, owner?: ConnectionOwner, accountId?: string) {
  return owner
    ? JSON.stringify(['installation', owner.installationId, provider])
    : provider === 'github'
      ? 'githubAccount'
      : mailSlotKey(accountId)
}
export function allSecretaryMailOAuthEntries(): Array<{ slotKey: string; accountId: string; data: Record<string, unknown> }> {
  const group = readOwnerOnlySecretStoreDocument()[bucket]
  if (!record(group)) return []
  const entries: Array<{ slotKey: string; accountId: string; data: Record<string, unknown> }> = []
  for (const [key, value] of Object.entries(group)) {
    if ((key === 'mail' || key.startsWith('mail:')) && record(value) && typeof value.email === 'string') {
      entries.push({
        slotKey: key,
        accountId: key === 'mail' ? PRIMARY_EMAIL_ACCOUNT_ID : key.slice('mail:'.length),
        data: value,
      })
    }
  }
  return entries
}
function findSecretaryMailSlot(email: string, accountId?: string): { slotKey: string; data: Record<string, unknown> } | undefined {
  const lowered = email.trim().toLowerCase()
  if (accountId) {
    const slotKey = mailSlotKey(accountId)
    const direct = stored(slotKey)
    if (typeof direct.email === 'string' && (!lowered || direct.email.toLowerCase() === lowered)) {
      return { slotKey, data: direct }
    }
    if (accountId === PRIMARY_EMAIL_ACCOUNT_ID) {
      const legacy = stored('mail')
      if (typeof legacy.email === 'string' && (!lowered || legacy.email.toLowerCase() === lowered)) {
        return { slotKey: 'mail', data: legacy }
      }
    }
  }
  if (!lowered) return undefined
  for (const entry of allSecretaryMailOAuthEntries()) {
    if (String(entry.data.email).toLowerCase() === lowered) {
      return { slotKey: entry.slotKey, data: entry.data }
    }
  }
  return undefined
}
export function connectionEntry(provider: Provider, owner?: ConnectionOwner) {
  const data = stored(accountKey(provider, owner))
  return data.provider === provider ? data : {}
}
export function redactWorkValue<T>(value: T, extra: readonly unknown[] = []): T {
  const doc = readOwnerOnlySecretStoreDocument()
  const oauthGroup = record(doc[bucket]) ? doc[bucket] : undefined
  const oauthEntry = (key: string): Record<string, unknown> => {
    const entry = oauthGroup ? oauthGroup[key] : undefined
    return record(entry) ? entry : {}
  }
  const mailSecrets: unknown[] = []
  if (oauthGroup) {
    for (const [key, entry] of Object.entries(oauthGroup)) {
      if ((key === 'mail' || key.startsWith('mail:')) && record(entry)) {
        mailSecrets.push(entry.access, entry.refresh)
      }
    }
  }
  const work = record(doc.secretaryWorkAccounts) ? doc.secretaryWorkAccounts : undefined
  const workPasswords: unknown[] = []
  if (record(work?.emailPasswords)) {
    for (const pwd of Object.values(work.emailPasswords)) {
      if (typeof pwd === 'string' && pwd) workPasswords.push(pwd)
    }
  }
  return redactConnectionValue(value, [
    ...mailSecrets,
    typeof work?.githubToken === 'string' && work.githubToken ? work.githubToken : undefined,
    typeof work?.emailPassword === 'string' && work.emailPassword ? work.emailPassword : undefined,
    ...workPasswords,
    ...(['google', 'microsoft', 'github'] as const).map((p) => oauthEntry(p).clientSecret),
    ...extra,
  ])
}
export function redactAccountError(error: unknown, extra: readonly unknown[] = []) {
  const mailSecrets: unknown[] = []
  for (const entry of allSecretaryMailOAuthEntries()) {
    mailSecrets.push(entry.data.access, entry.data.refresh)
  }
  return redactConnectionText(error instanceof Error ? error.message : String(error), [
    ...mailSecrets,
    ...extra,
  ])
}
export function emailConnection(email: string, accountId?: string) {
  const found = findSecretaryMailSlot(email, accountId)
  if (!found) return undefined
  const { data } = found
  if (data.provider !== 'google' && data.provider !== 'microsoft') return undefined
  const provider = data.provider
  const grantedScopes =
    data.grantedScopes === undefined
      ? provider === 'google'
        ? ['https://mail.google.com/']
        : ['https://outlook.office.com/IMAP.AccessAsUser.All', 'https://outlook.office.com/SMTP.Send']
      : scopeList(data.grantedScopes)
  return {
    id: String(data.connectionId),
    ...(data.cli === true && { cliEmail: String(data.email) }),
    provider,
    grantedScopes,
    capabilities: grantedCapabilities(provider, grantedScopes),
  } as const
}
export async function openAccountAuthorization(url: string, openIn: unknown) {
  if (openIn === 'builtin') return openBuiltinAccountAuthorization(url)
  await shell.openExternal(url)
}
type Provider = 'google' | 'microsoft' | 'github'
type Opener = (url: string) => Promise<void>

const authorizationWindows = new Set<BrowserWindow>()
// OAuth codes in redirect URLs must never enter the workbench's durable browsing history.
export async function openBuiltinAccountAuthorization(url: string) {
  const window = new BrowserWindow({
    width: 680,
    height: 820,
    title: '工作账号授权',
    webPreferences: {
      partition: 'secretary-oauth-' + randomUUID(),
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
    },
  })
  authorizationWindows.add(window)
  window.once('closed', () => authorizationWindows.delete(window))
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  try {
    await window.loadURL(url)
  } catch (error) {
    if (!window.isDestroyed()) window.destroy()
    throw error
  }
}
const bucket = 'secretaryOAuth'
const cli = promisify(execFile)
function stored(key: string): Record<string, unknown> {
  const group = readOwnerOnlySecretStoreDocument()[bucket]
  const entry = record(group) ? group[key] : undefined
  return record(entry) ? entry : {}
}
function save(key: string, value: Record<string, unknown>) {
  assertOwnerSecretStoreEncrypted()
  updateOwnerOnlySecretStoreDocument((doc) => ({
    ...doc,
    [bucket]: { ...(record(doc[bucket]) ? doc[bucket] : {}), [key]: value },
  }))
}
function providerFor(value: unknown) {
  if (value !== 'google' && value !== 'microsoft') throw new Error('未知邮件 OAuth 服务。')
  return value
}
const desktopClients: Partial<Record<Provider, string>> = {}
export function configureDesktopClients(config: Partial<Record<Provider, string>>) {
  Object.assign(desktopClients, config)
}
function client(provider: Provider) {
  const custom = stored(provider)
  const fallback = process.env['HBS_' + provider.toUpperCase() + '_OAUTH_CLIENT_ID'] || desktopClients[provider]
  const id = (typeof custom.clientId === 'string' && custom.clientId) || fallback || ''
  return {
    id,
    secret: typeof custom.clientSecret === 'string' ? custom.clientSecret : '',
    tenant: custom.tenant === 'common' ? 'common' : 'consumers',
    source: custom.clientId ? ('custom' as const) : fallback ? ('builtin' as const) : ('none' as const),
  }
}
export function oauthClientStatuses() {
  const status = (p: Provider) => {
    const c = client(p)
    return { configured: !!c.id, source: c.source, ...(c.id && { clientIdHint: '…' + c.id.slice(-6) }) }
  }
  return { google: status('google'), microsoft: status('microsoft'), github: status('github') }
}
function endpoints(p: Provider, tenant: string) {
  if (p === 'google')
    return {
      authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
      token: 'https://oauth2.googleapis.com/token',
      scope: 'https://mail.google.com/ openid email profile',
    }
  if (p === 'github')
    return {
      authorize: 'https://github.com/login/oauth/authorize',
      token: 'https://github.com/login/oauth/access_token',
      scope: 'repo',
    }
  const base = 'https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/'
  return {
    authorize: base + 'authorize',
    token: base + 'token',
    scope:
      'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access openid email profile',
  }
}
async function exchange(url: string, params: Record<string, string>, allowPending = false) {
  const response = await net.fetch(url, {
    method: 'POST',
    redirect: 'error',
    credentials: 'omit',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  })
  const data: unknown = await response.json()
  if (
    !record(data) ||
    ((!response.ok || data.error) &&
      !(allowPending && ['authorization_pending', 'slow_down'].includes(String(data.error))))
  )
    throw new Error('授权服务未接受请求，请重新连接。')
  return data
}
const refreshes = new Map<string, Promise<string>>()
export function emailOAuthToken(
  email: string,
  preset: string,
  rejected?: string,
  readOnlySample = false,
  accountId?: string,
): Promise<string> {
  const found = findSecretaryMailSlot(email, accountId)
  return connectionToken(found?.slotKey ?? mailSlotKey(accountId), email, preset, rejected, readOnlySample)
}
export function installationWorkspace(
  provider: 'google' | 'microsoft',
  owner: ConnectionOwner,
  readOnlySample = false,
) {
  const key = accountKey(provider, owner),
    entry = stored(key)
  if (entry.provider !== provider || typeof entry.email !== 'string') return undefined
  const email = entry.email,
    id = entry.connectionId
  const assertCurrent = () => {
    owner.assertCurrent()
    if (stored(key).connectionId !== id) throw new Error('连接已更换。')
  }
  return {
    id: required(id),
    signal: owner.signal,
    assertCurrent,
    ...(entry.cli === true && { cliEmail: email }),
    provider,
    grantedScopes: scopeList(entry.grantedScopes),
    token: (rejected?: string) => {
      assertCurrent()
      return connectionToken(key, email, provider === 'google' ? 'gmail' : 'outlook', rejected, readOnlySample)
    },
  }
}
function connectionToken(
  account: string,
  email: string,
  preset: string,
  rejected?: string,
  readOnlySample = false,
): Promise<string> {
  const entry = stored(account)
  const provider = providerFor(entry.provider)
  if (entry.email !== email || preset !== (provider === 'google' ? 'gmail' : 'outlook'))
    throw new Error('邮箱账号已变化，请重新授权。')
  if (
    typeof entry.access === 'string' &&
    entry.access !== rejected &&
    Number(entry.expiresAt) > Date.now() + 30_000
  )
    return Promise.resolve(entry.access)
  if (readOnlySample) throw new Error('试查需要有效的登录会话。')
  const key = required(entry.connectionId)
  const current = refreshes.get(key)
  if (current) return current
  const refresh = async () => {
    const c = client(provider)
    if (entry.clientId !== c.id) throw new Error('OAuth 客户端已变化，请重新连接。')
    const data = await exchange(endpoints(provider, c.tenant).token, {
      client_id: c.id,
      ...(c.secret && { client_secret: c.secret }),
      grant_type: 'refresh_token',
      refresh_token: required(entry.refresh),
    })
    const latest = stored(account)
    if (latest.connectionId !== key || latest.generation !== entry.generation || client(provider).id !== c.id)
      throw new Error('邮箱授权已更换。')
    const access = required(data.access_token)
    save(account, {
      ...entry,
      access,
      ...(typeof data.scope === 'string' && { grantedScopes: scopeList(data.scope) }),
      refresh: data.refresh_token ?? entry.refresh,
      expiresAt: Date.now() + Number(data.expires_in) * 1000,
    })
    return access
  }
  const work = refresh().finally(() => refreshes.delete(key))
  refreshes.set(key, work)
  return work
}

async function probeCli() {
  try {
    const help = await cli('gh', ['auth', 'status', '--help'], { windowsHide: true })
    const readOnly = help.stdout.includes('--no-refresh') ? ['--no-refresh'] : []
    const result = await cli(
      'gh',
      [
        'auth',
        'status',
        ...readOnly,
        '--active',
        '--json',
        'hosts',
        '--jq',
        '.hosts | to_entries | map(.key as $host | .value[] | select(.active and .state == "success") | {host:$host,login:.login})',
      ],
      { windowsHide: true },
    )
    const data: unknown = JSON.parse(result.stdout)
    const entry =
      Array.isArray(data) &&
      data.find((row) => record(row) && typeof row.login === 'string' && typeof row.host === 'string')
    return entry
      ? { available: true, loggedIn: true, login: String(entry.login), host: String(entry.host) }
      : { available: true, loggedIn: false }
  } catch (error) {
    return { available: !(record(error) && error.code === 'ENOENT'), loggedIn: false }
  }
}
async function connectGithub(
  db: Database.Database,
  token: string,
  host = 'github.com',
  expectedLogin?: string,
  owner?: ConnectionOwner,
  grantedScopes: string[] = [],
  stillPending?: () => boolean,
) {
  assertOwnerSecretStoreEncrypted()
  if (!/^[a-z0-9.-]+$/iu.test(host)) throw new Error('GitHub 域名无效。')
  const apiBaseUrl = host === 'github.com' ? 'https://api.github.com' : 'https://' + host + '/api/v3'
  const check = () => {
    owner?.assertCurrent()
    if (stillPending && !stillPending()) throw new Error('授权已取消。')
  }
  const { login, grantedScopes: verifiedScopes } = await verifyGithubAccount(
    { apiBaseUrl, token, checkAccess: check }, owner?.signal,
  )
  if (expectedLogin && login !== expectedLogin) throw new Error('GitHub CLI 账号已切换。')
  check()
  if (owner)
    save(accountKey('github', owner), {
      provider: 'github',
      connectionId: randomUUID(),
      email: login,
      host,
      access: token,
      grantedScopes: verifiedScopes ?? grantedScopes,
    })
  else {
    updateStoredGithubAccount(db, { token, accountLogin: login, apiBaseUrl })
    save(accountKey('github'), {
      provider: 'github',
      connectionId: 'github',
      email: login,
      host,
      grantedScopes: verifiedScopes ?? grantedScopes,
    })
  }
  return { ok: true, login: redactConnectionText(login, [token]) }
}

const pending = new Map<string, { id: string; cancel(): void }>()
const devices = new Map<
  string,
  { code: string; clientId: string; next: number; interval: number; expires: number; busy: boolean }
>()
async function loopback(
  db: Database.Database,
  provider: Provider,
  open: Opener,
  changed: () => void,
  input: Record<string, unknown>,
  owner?: ConnectionOwner,
) {
  const c = client(provider),
    endpoint = endpoints(provider, c.tenant)
  const id = randomUUID(),
    state = randomBytes(32).toString('base64url'),
    verifier = randomBytes(48).toString('base64url'),
    nonce = randomBytes(24).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  let redirect = '',
    claimed = false
  if (!c.id) throw new Error('请先配置 OAuth Client ID。')
  const targetAccountId = !owner && typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : undefined
  const key = accountKey(provider, owner, targetAccountId)
  const prior = stored(key)
  const upgrade = input.action === 'upgrade_scopes'
  if (upgrade && (prior.provider !== provider || !prior.connectionId || !Array.isArray(input.capabilities)))
    throw new Error('原授权不可用。')
  const oauthScopes =
    provider === 'github'
      ? endpoint.scope
      : [
          ...new Set([
            ...requestedScopes(provider, input.capabilities),
            ...(upgrade ? scopeList(prior.grantedScopes) : []),
          ]),
        ].join(' ')
  pending.get(key)?.cancel()
  const server = createServer(async (req, res) => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(400).end()
      return
    }
    res.setHeader('Cache-Control', 'no-store')
    if (
      req.method !== 'GET' ||
      !redirect ||
      req.headers.host !== new URL(redirect).host ||
      url.pathname !== '/callback' ||
      url.searchParams.get('state') !== state ||
      claimed
    ) {
      res.writeHead(400).end()
      return
    }
    claimed = true
    try {
      const data = await exchange(endpoint.token, {
        client_id: c.id,
        ...(c.secret && { client_secret: c.secret }),
        code: required(url.searchParams.get('code')),
        redirect_uri: redirect,
        code_verifier: verifier,
        grant_type: 'authorization_code',
      })
      if (pending.get(key)?.id !== id || client(provider).id !== c.id) throw new Error('授权已取消。')
      owner?.assertCurrent()
      const access = required(data.access_token)
      if (provider === 'github')
        await connectGithub(
          db,
          access,
          'github.com',
          undefined,
          owner,
          scopeList(data.scope),
          () => pending.get(key)?.id === id,
        )
      else {
        // The ID token is obtained directly from the provider's authenticated token endpoint.
        const identity: unknown = JSON.parse(
          Buffer.from(required(data.id_token).split('.')[1] ?? '', 'base64url').toString('utf8'),
        )
        if (
          !record(identity) ||
          identity.aud !== c.id ||
          identity.nonce !== nonce ||
          typeof identity.exp !== 'number' ||
          identity.exp * 1000 <= Date.now() ||
          (provider === 'google'
            ? !['accounts.google.com', 'https://accounts.google.com'].includes(String(identity.iss))
            : !/^https:\/\/login\.microsoftonline\.com\/[a-f0-9-]+\/v2\.0$/iu.test(String(identity.iss)))
        )
          throw new Error('邮箱身份验证失败。')
        const email = required(identity.email ?? identity.preferred_username)
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) throw new Error('没有可用邮箱。')
        if (
          upgrade &&
          (email.toLowerCase() !== String(prior.email).toLowerCase() ||
            stored(key).connectionId !== prior.connectionId)
        )
          throw new Error('已绑定的账号发生变化。')
        const grantedScopes = scopeList(data.scope === undefined ? oauthScopes : data.scope)
        const tokenEntry = {
          email,
          provider,
          generation: id,
          connectionId: upgrade ? prior.connectionId : id,
          clientId: c.id,
          access,
          grantedScopes,
          refresh: required(data.refresh_token ?? (upgrade ? prior.refresh : undefined)),
          expiresAt: Date.now() + Number(data.expires_in) * 1000,
        }
        if (!owner) {
          const savedAccount = updateStoredEmailAccount(db, {
            ...(targetAccountId ? { accountId: targetAccountId } : {}),
            emailAddress: email,
            username: email,
            authType: 'oauth2',
            preset: provider === 'google' ? 'gmail' : 'outlook',
          })
          save(mailSlotKey(savedAccount.id), tokenEntry)
        } else {
          save(key, tokenEntry)
        }
      }
      changed()
      res.writeHead(200, { 'content-type': 'text/plain;charset=utf-8' }).end('账号已连接，可以关闭此页。')
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain;charset=utf-8' }).end('连接未完成，请回到秘书重新授权。')
    } finally {
      cancel()
    }
  })
  const timer = setTimeout(() => cancel(), 600_000)
  timer.unref()
  function cancel() {
    clearTimeout(timer)
    server.close()
    if (pending.get(key)?.id === id) pending.delete(key)
  }
  pending.set(key, { id, cancel })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string' || pending.get(key)?.id !== id)
      throw new Error('无法启动本地授权。')
    redirect = 'http://127.0.0.1:' + address.port + '/callback'
    const url = new URL(endpoint.authorize)
    url.search = new URLSearchParams({
      client_id: c.id,
      response_type: 'code',
      redirect_uri: redirect,
      scope: oauthScopes,
      ...(upgrade
        ? { login_hint: String(prior.email) }
        : typeof input.loginHint === 'string'
          ? { login_hint: input.loginHint }
          : {}),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      nonce,
      ...(provider === 'google' && { access_type: 'offline', include_granted_scopes: 'true', prompt: 'consent' }),
    }).toString()
    await open(url.href)
    return { ok: true, flowId: id }
  } catch (error) {
    cancel()
    throw error
  }
}

export function removeInstallationConnections(installationId: string) {
  const keys = (['google', 'microsoft', 'github'] as const).map((p) =>
    accountKey(p, { installationId, assertCurrent: () => {} }),
  )
  for (const key of keys) pending.get(key)?.cancel()
  const group = readOwnerOnlySecretStoreDocument()[bucket]
  if (!record(group) || !keys.some((key) => Object.hasOwn(group, key))) return
  updateOwnerOnlySecretStoreDocument((doc) => {
    const entries = record(doc[bucket]) ? { ...doc[bucket] } : {}
    for (const key of keys) delete entries[key]
    return { ...doc, [bucket]: entries }
  })
}
export function disconnectAccount(provider: Provider, owner?: ConnectionOwner, accountId?: string) {
  const key = accountKey(provider, owner, accountId)
  pending.get(key)?.cancel()
  owner?.assertCurrent()
  save(key, {})
}
export function disconnectSecretaryEmailOAuth(accountId: string, email?: string) {
  const slotKey = mailSlotKey(accountId)
  pending.get(slotKey)?.cancel()
  save(slotKey, {})
  if (email) {
    const lowered = email.trim().toLowerCase()
    for (const entry of allSecretaryMailOAuthEntries()) {
      if (entry.slotKey !== slotKey && String(entry.data.email).toLowerCase() === lowered) {
        pending.get(entry.slotKey)?.cancel()
        save(entry.slotKey, {})
      }
    }
  }
}
async function probeGoogleCli() {
  try {
    const { stdout } = await cli('gws', ['auth', 'status'], { windowsHide: true })
    const data: unknown = JSON.parse(stdout)
    if (!record(data)) throw new Error('invalid status')
    return {
      available: true,
      loggedIn: data.token_valid === true,
      ...(typeof data.user === 'string' && { login: data.user }),
    }
  } catch (error) {
    return { available: !(record(error) && error.code === 'ENOENT'), loggedIn: false }
  }
}
export async function accountOAuthRequest(
  db: Database.Database,
  raw: unknown,
  open: Opener,
  changed: () => void,
  owner?: ConnectionOwner,
) {
  if (!record(raw)) throw new Error('无效的授权请求。')
  const input = raw
  let action = input.action
  if (action === 'probe_cli' || action === 'connect_cli') {
    if (input.provider !== 'google' && input.provider !== 'github') throw new Error('不支持的 CLI。')
    if (action === 'connect_cli' && input.confirmed !== true) throw new Error('请先确认连接本机 CLI 账号。')
    if (input.provider === 'google') {
      const status = await probeGoogleCli()
      if (action === 'probe_cli') return status
      if (!status.loggedIn) throw new Error('Google Workspace CLI 尚未登录。')
      owner?.assertCurrent()
      assertOwnerSecretStoreEncrypted()
      const { googleCliAccount } = await import('./google-cli')
      const { email, scopes } = await googleCliAccount()
      owner?.assertCurrent()
      const targetAccountId = !owner && typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : undefined
      const cliEntry = {
        provider: 'google',
        email,
        cli: true,
        connectionId: randomUUID(),
        grantedScopes: scopes,
      }
      if (!owner) {
        const savedAccount = updateStoredEmailAccount(db, {
          ...(targetAccountId ? { accountId: targetAccountId } : {}),
          emailAddress: email,
          username: email,
          authType: 'oauth2',
          preset: 'gmail',
        })
        save(mailSlotKey(savedAccount.id), cliEntry)
      } else {
        save(accountKey('google', owner), cliEntry)
      }
      changed()
      return { ok: true, login: email }
    }
    action = action === 'probe_cli' ? 'probe_github_cli' : 'connect_github_cli'
  }
  if (action === 'cancel_oauth') {
    const provider = input.provider === 'github' ? 'github' : providerFor(input.provider)
    const targetAccountId = !owner && typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : undefined
    pending.get(accountKey(provider, owner, targetAccountId))?.cancel()
    return { ok: true }
  }
  if (action === 'probe_github_cli') return probeCli()
  if (action === 'cancel_email_oauth') {
    if (input.provider !== undefined) providerFor(input.provider)
    const targetAccountId = !owner && typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : undefined
    pending.get(accountKey(input.provider === 'microsoft' ? 'microsoft' : 'google', owner, targetAccountId))?.cancel()
    return { ok: true }
  }
  assertOwnerSecretStoreEncrypted()
  if (action === 'connect_github_cli') {
    if (input.confirmed !== true) throw new Error('请先确认连接本机 CLI 账号。')
    const account = await probeCli()
    if (!account.loggedIn || !account.host || !account.login) throw new Error('GitHub CLI 尚未登录。')
    let token: string
    try {
      token = (
        await cli('gh', ['auth', 'token', '--hostname', account.host, '--user', account.login], {
          windowsHide: true,
        })
      ).stdout.trim()
    } catch {
      throw new Error('无法读取已确认的 CLI 凭据。')
    }
    const result = await connectGithub(db, required(token), account.host, account.login, owner)
    changed()
    return result
  }
  const p =
    action === 'upgrade_scopes' || action === 'start_email_oauth' || action === 'save_email_oauth_client'
      ? providerFor(input.provider)
      : 'github'
  if (action === 'save_email_oauth_client' || action === 'save_github_oauth_client') {
    if (input.tenant !== undefined && input.tenant !== 'common' && input.tenant !== 'consumers')
      throw new Error('无效的 Microsoft 租户。')
    save(p, {
      clientId: required(input.clientId),
      clientSecret: input.clientSecret === undefined ? '' : required(input.clientSecret),
      tenant: input.tenant ?? 'consumers',
    })
    return { ok: true, oauthClients: oauthClientStatuses() }
  }
  const c = client(p)
  if (input.openIn !== undefined && input.openIn !== 'external' && input.openIn !== 'builtin')
    throw new Error('无效的授权浏览器。')
  if (
    action === 'start_github_oauth' &&
    input.flow !== undefined &&
    input.flow !== 'device' &&
    input.flow !== 'loopback'
  )
    throw new Error('无效的 GitHub 授权方式。')
  if (!c.id) throw new Error('请先配置 OAuth Client ID。')
  if (
    action === 'upgrade_scopes' ||
    action === 'start_email_oauth' ||
    (action === 'start_github_oauth' && input.flow === 'loopback')
  )
    return loopback(db, p, open, changed, input, owner)
  if (action === 'start_github_oauth') {
    const data = await exchange('https://github.com/login/device/code', { client_id: c.id, scope: 'repo' })
    const verificationUri = required(data.verification_uri),
      userCode = required(data.user_code),
      deviceFlowId = randomUUID()
    if (new URL(verificationUri).origin !== 'https://github.com') throw new Error('授权网址无效。')
    const interval = Number(data.interval ?? 5) * 1000,
      duration = Number(data.expires_in) * 1000
    if (!(interval > 0 && Number.isFinite(interval) && duration > 0 && Number.isFinite(duration)))
      throw new Error('授权期限无效。')
    devices.set(deviceFlowId, {
      code: required(data.device_code),
      clientId: c.id,
      next: Date.now() + interval,
      expires: Date.now() + duration,
      interval,
      busy: false,
    })
    setTimeout(() => devices.delete(deviceFlowId), duration).unref()
    await open(verificationUri)
    return { deviceFlowId, verificationUri, userCode, intervalSeconds: interval / 1000 }
  }
  if (action !== 'poll_github_oauth') throw new Error('未知的授权操作。')
  const id = required(input.deviceFlowId),
    flow = devices.get(id)
  if (!flow || flow.expires <= Date.now() || flow.clientId !== c.id) throw new Error('设备授权已过期。')
  if (flow.busy || Date.now() < flow.next) return { status: 'pending', intervalSeconds: flow.interval / 1000 }
  flow.busy = true
  flow.next = Date.now() + flow.interval
  try {
    const data = await exchange(
      endpoints('github', '').token,
      { client_id: c.id, device_code: flow.code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
      true,
    )
    if (data.error) {
      if (data.error === 'slow_down') flow.interval += 5000
      flow.next = Date.now() + flow.interval
      return { status: 'pending', intervalSeconds: flow.interval / 1000 }
    }
    const result = await connectGithub(db, required(data.access_token))
    devices.delete(id)
    changed()
    return { ...result, status: 'connected' }
  } finally {
    flow.busy = false
  }
}
