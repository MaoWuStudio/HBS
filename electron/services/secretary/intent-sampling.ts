// SPDX-License-Identifier: MPL-2.0
import type {
  HbsConnectionProvider,
  HbsIntentPreview,
  HbsIntentSample,
  HbsTaskAuthority,
} from '@hongbaoshu/frontend-api/plugin'
import { readCalendar } from '../connections/calendar-drive'
import {
  connectionEntry,
  emailConnection,
  installationWorkspace,
  redactWorkValue,
} from '../connections/account-oauth'
import { searchRestMail, syncRestMail } from '../connections/rest-mail'
import { browserSites, inspectSiteSession } from './secretary-sites'
import { listRecentInboxMessages, syncInboxMessages } from './secretary-email-client'
import { pollRepoOpenPulls } from './secretary-github-client'
import { skipMail } from './mail-search'
import {
  PRIMARY_EMAIL_ACCOUNT_ID,
  readEmailWorkPassword,
  readGithubWorkToken,
  readStoredEmailAccounts,
  readStoredGithubAccount,
} from './secretary-work-accounts'
import { resolveEmailConfig, resolveGithubConfig, watchedGithubRepo, workspaceAccount } from './secretary-work-service'
import { record, required, type SecretaryStore } from './secretary-store'
import { assertTaskRead } from './task-authority'

export interface SampleOwner {
  installationId: string
  signal?: AbortSignal
  assertCurrent(): void
  providers: readonly HbsConnectionProvider[]
  browserAccess?: boolean
}
export interface Candidate {
  matterKey: string
  revision: string
  suppressionRevision?: string
  title: string
  summary: string
  why: string
  deadline?: number
}
export function readIntent(raw: unknown): HbsIntentSample {
  if (
    !record(raw) ||
    (raw.source !== 'email' &&
      raw.source !== 'calendar' &&
      raw.source !== 'github' &&
      raw.source !== 'browser_site')
  )
    throw new Error('未知的巡检来源。')
  return {
    source: raw.source,
    ...(raw.siteId !== undefined && { siteId: required(raw.siteId) }),
    ...(raw.prompt !== undefined && { prompt: required(raw.prompt) }),
    ...(raw.intentId !== undefined && { intentId: required(raw.intentId) }),
  }
}
const labels = {
  email: '工作邮箱收件箱',
  github: '托管仓库的开放 PR',
  calendar: '未来七天的主日历',
  browser_site: '内置浏览器站点登录状态',
}
export async function intentSuggestions(store: SecretaryStore) {
  const emails = readStoredEmailAccounts(store.db),
    github = readStoredGithubAccount(store.db)
  const connected = emails.some((email) => email.authType === 'oauth2' ? !!emailConnection(email.emailAddress, email.id) : !!readEmailWorkPassword(email.id))
  const items: {
    intentId: string
    source: HbsIntentSample['source']
    title: string
    checkedScope: string
    boundary: string
    siteId?: string
  }[] = []
  const add = (source: HbsIntentSample['source'], title: string, siteId?: string) =>
    items.push({
      intentId: siteId ?? source,
      source,
      title,
      checkedScope: labels[source],
      boundary: '有相关变化时提醒，仅查看资料。',
      ...(siteId && { siteId }),
    })
  if (connected) add('email', '帮我留意需要处理的邮件')
  if (readGithubWorkToken() && github.repos.length) add('github', '帮我跟进托管仓库的新 PR')
  if (emails.some((email) => emailConnection(email.emailAddress, email.id)?.capabilities.includes('calendar.read')))
    add('calendar', '每日日程冲突与会前提醒')
  const sites = await browserSites(store, { action: 'list' }, async () => {})
  if ('items' in sites)
    for (const site of sites.items ?? [])
      if (site.hasSessionCookies) add('browser_site', '检查' + site.name + '登录状态', site.id)
  return { items }
}
export async function sampleIntent(
  store: Pick<SecretaryStore, 'db'>,
  intent: HbsIntentSample,
  authority: HbsTaskAuthority,
  owner?: SampleOwner,
  previous?: Record<string, unknown>,
) {
  const { source } = intent,
    checkedScope = labels[source],
    candidates: Candidate[] = [],
    cursor: Record<string, unknown> = {}
  const secrets = () =>
    owner
      ? (['google', 'microsoft', 'github'] as const)
          .filter((p) => owner.providers.includes(p))
          .flatMap((p) => {
            const entry = connectionEntry(p, owner)
            return [entry.access, entry.refresh]
          })
      : []
  let skipped = 0
  const categories: string[] = []
  try {
    owner?.assertCurrent()
    if (source === 'browser_site') {
      const siteId = required(intent.siteId)
      if (
        (owner && !owner.browserAccess) ||
        (authority.allowedTools && !authority.allowedTools.includes('browser')) ||
        (authority.allowedConnections && !authority.allowedConnections.includes(siteId))
      )
        throw new Error('站点未授权。')
      const site = await inspectSiteSession(store, siteId, authority.allowedDomains)
      if (!site.hasSessionCookies) throw new Error('站点需登录。')
      candidates.push({
        matterKey: site.id,
        revision: 'signed-in',
        title: site.name,
        summary: '已检测到登录会话。',
        why: '核对所选站点的登录状态。',
      })
    } else if (source === 'github') {
      const binding = owner ? connectionEntry('github', owner) : undefined
      if (owner && (!owner.providers.includes('github') || !binding?.access)) throw new Error('未连接 GitHub。')
      const config = binding
        ? {
            token: required(binding.access),
            checkAccess() {
              owner?.assertCurrent()
              if (owner && connectionEntry('github', owner).connectionId !== binding.connectionId) throw new Error('连接已更换。')
            },
            apiBaseUrl:
              binding.host === 'github.com'
                ? 'https://api.github.com'
                : 'https://' + required(binding.host) + '/api/v3',
          }
        : resolveGithubConfig(store.db)
      const repos = owner
        ? (authority.allowedRepos ?? [])
        : readStoredGithubAccount(store.db).repos.filter((repo) => !authority.allowedRepos || authority.allowedRepos.includes(repo))
      if (!repos.length) throw new Error('未选择托管仓库。')
      for (const repo of repos) {
        const client = owner ? config : watchedGithubRepo(store.db,config,repo)
        assertTaskRead(
          authority,
          'secretary_github',
          'list_prs',
          String(binding?.connectionId ?? 'github'),
          [new URL(config.apiBaseUrl).hostname],
          repo,
        )
        const prior = previous?.[repo]
        const page = await pollRepoOpenPulls(client, repo, typeof prior === 'string' ? prior : undefined, owner?.signal)
        cursor[repo] = page.etag ?? prior ?? null
        for (const pr of page.pulls.filter((pr) => !pr.draft))
          candidates.push({
            matterKey: repo + '#' + pr.number,
            revision: pr.headSha,
            title: pr.title,
            summary: repo + ' #' + pr.number,
            why: '所选仓库中有待审查的变更。',
          })
      }
      if (owner && connectionEntry('github', owner).connectionId !== binding?.connectionId) throw new Error('连接已更换。')
    } else {
      const connection = owner
        ? (['google', 'microsoft'] as const)
            .filter((p) => owner.providers.includes(p))
            .map((p) => installationWorkspace(p, owner, previous === undefined))
            .find((c) => c && (!authority.allowedConnections || authority.allowedConnections.includes(c.id)))
        : undefined
      if (owner && !connection) throw new Error('该插件尚未连接授权账号。')
      if (source === 'calendar') {
        const secretaryClient = owner ? undefined : workspaceAccount(store.db, previous === undefined, 'calendar.read')
        const client = owner ? connection : secretaryClient
        const id = connection?.id ?? secretaryClient?.connectionId ?? 'email'
        assertTaskRead(authority, 'secretary_calendar', 'list_events', id, [
          client?.provider === 'google' ? 'www.googleapis.com' : 'graph.microsoft.com',
        ])
        const now = Date.now()
        const old = previous?.[id]
        const incremental = previous
          ? {
              since: record(old) && typeof old.since === 'string' ? old.since : undefined,
              delta:
                record(old) &&
                typeof old.delta === 'string' &&
                typeof old.until === 'string' &&
                Date.parse(old.until) > now
                  ? old.delta
                  : undefined,
            }
          : undefined
        const page = await readCalendar(
          client,
          {
            action: 'list_events',
            timeMin: new Date(now).toISOString(),
            timeMax: new Date(now + 7 * 86400000).toISOString(),
          },
          incremental,
        )
        if (!('events' in page) || !page.events) throw new Error(page.reason ?? '无法核对日程。')
        if (page.cursor) cursor[id] = page.cursor
        for (const e of page.events)
          if (e.status !== 'cancelled')
            candidates.push({
              matterKey: id + ':' + e.id,
              revision: [e.start, e.end, e.status, e.title].join(' '),
              title: e.title,
              summary: e.start + ' – ' + e.end,
              deadline: Date.parse(e.start),
              why: '所选日历中有即将开始的日程。',
            })
        if (owner && connection && connectionEntry(connection.provider, owner).connectionId !== id) throw new Error('连接已更换。')
      } else if (owner) {
        const rest = connection!
        const id = rest.id
        assertTaskRead(authority, 'secretary_email', 'search_messages', id, [
          rest.provider === 'google' ? 'gmail.googleapis.com' : 'graph.microsoft.com',
        ])
        let messages
        if (previous) {
          const delta = await syncRestMail(rest, typeof previous[id] === 'string' ? previous[id] : null, false)
          cursor[id] = delta.cursor
          messages = delta.messages
        } else {
          messages = await searchRestMail(rest, { limit: 10 })
        }
        for (const m of messages) {
          if (skipMail(m.from, m.subject)) {
            skipped++
            continue
          }
          const thread = m.subject.replace(/^(?:(?:re|fw|fwd|回复|转发)\s*[:：]\s*)+/iu, '').trim()
          candidates.push({
            matterKey: JSON.stringify([id, m.from.toLowerCase(), thread]),
            suppressionRevision: thread,
            revision: m.date,
            title: m.subject,
            summary: m.from,
            why: '已连接邮箱中的来信。',
          })
        }
        if (skipped) categories.push('营销或安全验证邮件')
        if (connectionEntry(rest.provider, owner).connectionId !== id) throw new Error('连接已更换。')
      } else {
        const storedAccounts = readStoredEmailAccounts(store.db)
        const targetAccounts = storedAccounts.filter((acc) => acc.enabled)
        const accountsToSample = targetAccounts.length ? targetAccounts : storedAccounts.slice(0, 1)
        if (!accountsToSample.length) throw new Error('尚未配置秘书工作邮箱。')
        let succeeded = 0
        let firstError: unknown
        for (const account of accountsToSample) {
          try {
            const binding = account.authType === 'oauth2' ? emailConnection(account.emailAddress, account.id) : undefined
            const connId = binding?.id ?? (account.id === PRIMARY_EMAIL_ACCOUNT_ID ? 'email' : 'email:' + account.id)
            const config = resolveEmailConfig(store.db, { accountId: account.id, readOnlySample: previous === undefined })
            const rest = config.rest
            assertTaskRead(authority, 'secretary_email', 'search_messages', connId, [
              rest ? (rest.provider === 'google' ? 'gmail.googleapis.com' : 'graph.microsoft.com') : account.imapHost,
            ])
            const cursorKey = binding?.id ?? (account.id === PRIMARY_EMAIL_ACCOUNT_ID ? 'email' : 'email:' + account.id)
            let messages
            if (previous && rest) {
              const delta = await syncRestMail(rest, typeof previous[cursorKey] === 'string' ? previous[cursorKey] : null, false)
              cursor[cursorKey] = delta.cursor
              messages = delta.messages
            } else if (previous) {
              const prior = previous[cursorKey],
                delta = await syncInboxMessages(
                  config,
                  record(prior) ? { uidValidity: Number(prior.uidValidity), lastUid: Number(prior.lastUid) } : null,
                )
              cursor[cursorKey] = { uidValidity: delta.uidValidity, lastUid: delta.lastUid }
              messages = delta.messages
            } else {
              messages = rest
                ? await searchRestMail(rest, { limit: 10 })
                : await listRecentInboxMessages(config, { limit: 10 })
            }
            succeeded++
            for (const m of messages) {
              if (skipMail(m.from, m.subject)) {
                skipped++
                continue
              }
              const thread = m.subject.replace(/^(?:(?:re|fw|fwd|回复|转发)\s*[:：]\s*)+/iu, '').trim()
              candidates.push({
                matterKey: JSON.stringify([connId, m.from.toLowerCase(), thread]),
                suppressionRevision: thread,
                revision: m.date,
                title: m.subject,
                summary: account.label ? `[${account.label}] ${m.from}` : m.from,
                why: '已连接邮箱中的来信。',
              })
            }
          } catch (accountError) {
            if (firstError === undefined) firstError = accountError
          }
        }
        if (succeeded === 0 && firstError !== undefined) throw firstError
        if (skipped) categories.push('营销或安全验证邮件')
      }
    }
    owner?.assertCurrent()
    const preview: HbsIntentPreview = {
      status: 'verified',
      checkedScope,
      totalSampled: candidates.length + skipped,
      wouldNotify: candidates.map(({ title, summary, why }) => ({ title, summary, why })),
      skipped: { count: skipped, categories },
    }
    const extra = secrets()
    return { preview: redactWorkValue(preview, extra), candidates: redactWorkValue(candidates, extra), cursor }
  } catch (error) {
    const preview: HbsIntentPreview = {
      status: 'unavailable',
      checkedScope,
      totalSampled: 0,
      wouldNotify: [],
      skipped: { count: 0, categories: [] },
      unavailableReason: '服务不可用。',
    }
    try {
      if (error instanceof Error) preview.unavailableReason = redactWorkValue(error.message, secrets())
    } catch {
      /* Keep the generic reason if the credential store is unavailable. */
    }
    return { preview, candidates: [], cursor: previous ?? {} }
  }
}
