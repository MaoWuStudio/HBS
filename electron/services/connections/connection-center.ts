// SPDX-License-Identifier: MPL-2.0
import type { HbsConnectionProvider, HbsConnectionSummary } from '@hongbaoshu/frontend-api/plugin'
import type Database from 'better-sqlite3'
import { required, record } from '../secretary/secretary-store'
import { browserSessionAvailable } from '../secretary/secretary-sites'
import { currentServiceConfigurationService } from '../config/service-configuration'
import {
  readStoredEmailAccount,
  readEmailWorkPassword,
  readGithubWorkToken,
  readStoredGithubAccount,
  updateStoredEmailAccount,
  updateStoredGithubAccount,
} from '../secretary/secretary-work-accounts'
import { reconcileSecretaryWorkWatchers } from '../secretary/secretary-work-service'
import { recheckAuxiliaryRuns } from '../config/auxiliary-routing-settings'
import { accountOAuthRequest, connectionEntry, disconnectAccount, openAccountAuthorization } from './account-oauth'
import { scopeList, grantedCapabilities } from './connection-scopes'
import { redactConnectionText, redactConnectionValue } from './connection-redaction'

interface Owner {
  installationId: string
  bundledSecretary?: boolean
  assertCurrent(): void
}
const providers = ['google', 'microsoft', 'github'] as const
export async function connectionRequest(
  db: Database.Database,
  owner: Owner,
  access: 'read' | 'read-write',
  filter: readonly HbsConnectionProvider[] | undefined,
  raw: unknown,
) {
  if (!record(raw)) throw new Error('连接请求无效。')
  owner.assertCurrent()
  const permits = (p: HbsConnectionProvider) => !filter || filter.includes(p)
  const namespace = owner.bundledSecretary ? undefined : owner
  const accounts = providers
    .filter(permits)
    .map((provider) => ({ provider, data: connectionEntry(provider, namespace) }))
  if (owner.bundledSecretary && permits('github') && readGithubWorkToken()) {
    const github = readStoredGithubAccount(db)
    const entry = accounts.find((a) => a.provider === 'github')!
    entry.data = {
      ...entry.data,
      provider: 'github',
      connectionId: 'github',
      email: github.accountLogin || 'GitHub',
      host: new URL(github.apiBaseUrl).hostname.replace(/^api\./u, ''),
    }
  }
  const passwordMail =
    owner.bundledSecretary &&
    permits('email') &&
    readStoredEmailAccount(db).authType === 'password' &&
    !!readEmailWorkPassword()
      ? readStoredEmailAccount(db)
      : undefined
  if (raw.type === 'connections:list') {
    const connections: HbsConnectionSummary[] = []
    for (const { provider, data } of accounts) {
      if (typeof data.connectionId !== 'string' || typeof data.email !== 'string') continue
      const grantedScopes = scopeList(data.grantedScopes)
      const domain =
        provider === 'google'
          ? 'google.com'
          : provider === 'microsoft'
            ? 'live.com'
            : String(data.host ?? 'github.com')
      connections.push({
        id: data.connectionId,
        provider,
        label: redactConnectionText(data.email, [data.access, data.refresh]),
        grantedScopes,
        capabilities: provider === 'github' ? [] : grantedCapabilities(provider, grantedScopes),
        browserSessionAvailable: await browserSessionAvailable(domain),
      })
    }
    if (passwordMail)
      connections.push({
        id: 'email',
        provider: 'email',
        label: passwordMail.emailAddress,
        grantedScopes: [],
        capabilities: ['mail.read', 'mail.send'],
        browserSessionAvailable: await browserSessionAvailable(passwordMail.emailAddress.split('@')[1]!),
      })
    if (permits('mcp')) {
      const items = await currentServiceConfigurationService()?.connections({
        sessionId: '',
        invocationId: 'connections:list',
        assertCurrent: owner.assertCurrent,
        approve: async () => {
          throw new Error('只读请求。')
        },
      })
      for (const item of items ?? [])
        if (
          item.transport === 'http' &&
          item.authentication.state === 'authenticated' &&
          item.configuration.type === 'oauth' &&
          (!item.installationId || item.installationId === owner.installationId)
        ) {
          connections.push({
            id: 'mcp:' + item.serverId,
            provider: 'mcp',
            label: item.name,
            capabilities: [],
            grantedScopes: item.authentication.scopes ?? [],
            browserSessionAvailable: await browserSessionAvailable(new URL(item.url).hostname),
          })
        }
    }
    owner.assertCurrent()
    return redactConnectionValue(
      { connections },
      accounts.flatMap(({ data }) => [data.access, data.refresh]),
    )
  }
  if (raw.type !== 'connections:probe-cli' && access !== 'read-write') throw new Error('需要连接读写权限。')
  if (raw.type === 'connections:disconnect' && raw.connectionId === 'email' && passwordMail) {
    updateStoredEmailAccount(db, { clearPassword: true, enabled: false })
    recheckAuxiliaryRuns()
    reconcileSecretaryWorkWatchers()
    return { ok: true }
  }
  const byId = raw.type === 'connections:disconnect' || raw.type === 'connections:upgrade-scopes'
  const p = byId
    ? accounts.find(({ data }) => data.connectionId === required(raw.connectionId))?.provider
    : raw.provider
  if ((p !== 'google' && p !== 'microsoft' && p !== 'github') || !permits(p)) throw new Error('未授权的连接。')
  if (raw.type === 'connections:disconnect') {
    disconnectAccount(p, namespace)
    recheckAuxiliaryRuns()
    if (owner.bundledSecretary) {
      if (p === 'github') updateStoredGithubAccount(db, { clearToken: true, enabled: false })
      else updateStoredEmailAccount(db, { authType: 'password', clearPassword: true, enabled: false })
      reconcileSecretaryWorkWatchers()
    }
    return { ok: true }
  }
  const action =
    raw.type === 'connections:probe-cli'
      ? 'probe_cli'
      : raw.type === 'connections:connect-cli'
        ? 'connect_cli'
        : raw.type === 'connections:start-oauth'
          ? p === 'github'
            ? 'start_github_oauth'
            : 'start_email_oauth'
          : raw.type === 'connections:upgrade-scopes'
            ? 'upgrade_scopes'
            : raw.type === 'connections:cancel-oauth'
              ? 'cancel_oauth'
              : undefined
  if (!action || (action === 'upgrade_scopes' && p === 'github')) throw new Error('未知连接动作。')
  if (action === 'connect_cli' && raw.confirmed === true && !owner.bundledSecretary) {
    const { dialog } = await import('electron')
    const consent = await dialog.showMessageBox({
      type: 'question',
      message: '允许此插件连接本机 CLI 账号？',
      detail: owner.installationId + ' · ' + p,
      buttons: ['取消', '连接'],
      defaultId: 0,
      cancelId: 0,
    })
    if (consent.response !== 1) throw new Error('用户已取消连接。')
    owner.assertCurrent()
  }
  return accountOAuthRequest(
    db,
    {
      action,
      provider: p,
      openIn: raw.openIn,
      capabilities: raw.capabilities,
      confirmed: raw.confirmed,
      flow: 'loopback',
    },
    (url) => openAccountAuthorization(url, raw.openIn),
    () => {
      if (owner.bundledSecretary) reconcileSecretaryWorkWatchers()
    },
    namespace,
  )
}
