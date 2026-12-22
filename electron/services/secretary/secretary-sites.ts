// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { session } from 'electron'
import { getDomain } from 'tldts'
import type { HbsAssistantBrowserSite, HbsAssistantEmailProvider } from '@hongbaoshu/frontend-api/plugin'
import { BROWSER_PARTITION } from '../browser/browser-workbench-service'
import { currentBrowserCompanion } from '../browser/companion/companion-service'
import { EMAIL_PROVIDER_PRESETS } from './secretary-work-accounts'
import { record, required, type SecretaryStore } from './secretary-store'

const EMAIL_PROVIDER_INSTRUCTIONS: Readonly<Record<string, string>> = {
  'qq.com': '登录网页版 QQ 邮箱 → 设置 → 账号与安全 → 安全设置 → 开启「POP3/IMAP/SMTP服务」，验证后生成 16 位授权码粘贴至下方。',
  'foxmail.com': '登录网页版 QQ 邮箱 → 设置 → 账号与安全 → 安全设置 → 开启「POP3/IMAP/SMTP服务」，验证后生成 16 位授权码粘贴至下方。',
  '163.com': '登录网易网页邮箱 → 设置 → POP3/SMTP/IMAP → 开启「IMAP/SMTP服务」，新增授权密码后粘贴至下方。',
  '126.com': '登录网易网页邮箱 → 设置 → POP3/SMTP/IMAP → 开启「IMAP/SMTP服务」，新增授权密码后粘贴至下方。',
  'yeah.net': '登录网易网页邮箱 → 设置 → POP3/SMTP/IMAP → 开启「IMAP/SMTP服务」，新增授权密码后粘贴至下方。',
  'gmail.com': '无需配置 OAuth：开启 Google 两步验证后，在官方「应用专用密码」页创建 16 位密码粘贴至下方即可直连收发。',
  'outlook.com': '进入 Microsoft 账户安全高级选项，开启两步验证后创建「应用密码」粘贴至下方即可直连。',
  'hotmail.com': '进入 Microsoft 账户安全高级选项，开启两步验证后创建「应用密码」粘贴至下方即可直连。',
  'live.com': '进入 Microsoft 账户安全高级选项，开启两步验证后创建「应用密码」粘贴至下方即可直连。',
  'exmail.qq.com': '登录腾讯企业邮网页版 → 设置 → 客户端设置 → 开启 IMAP/SMTP 并生成客户端专用密码。',
  'icloud.com': '登录 Apple 账户管理页 → 登录和安全 → App 专用密码，生成后粘贴至下方。',
  'feishu.cn': '在桌面飞书的设置 → 邮箱 → 第三方邮箱客户端登录中生成专用密码。',
  'sina.com': '登录网页邮箱，进入设置 → 客户端 POP/IMAP/SMTP，启用服务后生成授权码。',
  'aliyun.com': '登录网页邮箱，在设置 → 账户与安全中启用三方客户端密码。',
}

export function resolveEmailProvider(emailAddress:string): HbsAssistantEmailProvider | null {
  const address = /^[^\s@]+@([^\s@]+)$/u.exec(emailAddress.trim())
  if (!address) throw new Error('请输入有效的邮箱地址。')
  const domain = address[1]!.toLowerCase()
  const entries: Record<string,[keyof typeof EMAIL_PROVIDER_PRESETS | null,string]> = {
    'qq.com':['qq','https://wx.mail.qq.com/account#/security'], 'foxmail.com':['qq','https://wx.mail.qq.com/account#/security'],
    'exmail.qq.com':['exmail_qq','https://exmail.qq.com/'], 'feishu.cn':['feishu','https://www.feishu.cn/hc/zh-CN/articles/902478147400'],
    'gmail.com':['gmail','https://myaccount.google.com/apppasswords'],
    'icloud.com':[null,'https://account.apple.com/account/manage'], 'aliyun.com':[null,'https://mail.aliyun.com/'],
    'sina.com':[null,'https://mail.sina.com.cn/'],
  }
  for (const key of ['163.com','126.com','yeah.net']) entries[key]=[null,'https://mail.'+key+'/#module=options.OptionsModule%7C%7B%22type%22%3A%22Option_Smtp%22%7D']
  for (const key of ['outlook.com','hotmail.com','live.com']) entries[key]=['outlook','https://account.live.com/proofs/manage/additional']
  const entry = entries[domain]
  if (!entry) return null
  const host = domain === 'icloud.com' ? 'mail.me.com' : domain
  const settings = entry[0] ? EMAIL_PROVIDER_PRESETS[entry[0]] : {imapHost:'imap.'+host,imapPort:993,imapTls:true,smtpHost:'smtp.'+host,smtpPort:domain==='icloud.com'?587:465,smtpTls:domain!=='icloud.com'}
  const instructions = EMAIL_PROVIDER_INSTRUCTIONS[domain]
  return {domain,...settings,settingsUrl:entry[1],
    ...(instructions ? { instructions } : {}),
    recommendedAuth:entry[0]==='gmail'||entry[0]==='outlook'?'oauth2':'app_password'}
}
const presets = [
  ['github','GitHub','github.com','https://github.com/login'],
  ['google','Google / Gmail','google.com','https://accounts.google.com/'],
  ['microsoft','Microsoft / Outlook','live.com','https://login.live.com/'],
  ['qq','QQ 邮箱','mail.qq.com','https://mail.qq.com/'],
  ['netease','网易邮箱','163.com','https://mail.163.com/'],
  ['feishu','飞书','feishu.cn','https://www.feishu.cn/'],
  ['bilibili','Bilibili','bilibili.com','https://passport.bilibili.com/login'],
  ['douyin','抖音创作者中心','douyin.com','https://creator.douyin.com/'],
  ['xiaohongshu','小红书','xiaohongshu.com','https://www.xiaohongshu.com/'],
  ['notion','Notion','notion.so','https://www.notion.so/login'],
  ['x','X','x.com','https://x.com/i/flow/login'],
] as const
const SESSION_COOKIE_NAME_RE = /session|auth|token|sid|user_session|sessdata|mspssl/iu
const inFlightSiteLists = new WeakMap<SecretaryStore, Promise<{ items: HbsAssistantBrowserSite[] }>>()
const cachedCookieDomains = new Set<string>()
let cookieObserverAttached = false
let cookieRefreshTimer: ReturnType<typeof setTimeout> | undefined

function browserSessionCookies(): Electron.Cookies | null {
  try {
    return session?.fromPartition?.(BROWSER_PARTITION)?.cookies ?? null
  } catch {
    return null
  }
}

function updateCookieDomainCacheFromCookies(cookies: readonly Electron.Cookie[], sites: readonly { domain: string }[]): void {
  const nowSec = Date.now() / 1000
  for (const site of sites) {
    if (domainHasSessionCookies(cookies, site.domain, nowSec)) cachedCookieDomains.add(site.domain)
    else cachedCookieDomains.delete(site.domain)
  }
}

function ensureCookieCacheObserver(store: Pick<SecretaryStore, 'db'>): void {
  if (cookieObserverAttached) return
  const cookies = browserSessionCookies()
  if (!cookies || typeof cookies.on !== 'function') return
  cookieObserverAttached = true
  cookies.on('changed', () => {
    if (cookieRefreshTimer) clearTimeout(cookieRefreshTimer)
    cookieRefreshTimer = setTimeout(() => {
      cookieRefreshTimer = undefined
      void cookies.get({}).then(all => {
        if (!store.db.open) return
        updateCookieDomainCacheFromCookies(all, registeredSites(store))
      }).catch(() => {})
    }, 300)
    cookieRefreshTimer.unref?.()
  })
}

export function readActiveBrowserSiteConnections(store: Pick<SecretaryStore, 'db'>): Array<{
  id: string
  name: string
  domain: string
  via: 'builtin' | 'companion' | 'builtin+companion'
}> {
  ensureCookieCacheObserver(store)
  const sites = registeredSites(store)
  const hosts = companionTabHosts()
  const out: Array<{ id: string; name: string; domain: string; via: 'builtin' | 'companion' | 'builtin+companion' }> = []
  for (const site of sites) {
    const hasCookie = cachedCookieDomains.has(site.domain)
    const hasCompanion = domainHasCompanionTab(hosts, site.domain)
    if (!hasCookie && !hasCompanion) continue
    out.push({
      id: site.id,
      name: site.name,
      domain: site.domain,
      via: hasCookie && hasCompanion ? 'builtin+companion' : hasCompanion ? 'companion' : 'builtin',
    })
  }
  return out
}

export function resetBrowserSiteCacheForTest(): void {
  cachedCookieDomains.clear()
  if (cookieRefreshTimer) {
    clearTimeout(cookieRefreshTimer)
    cookieRefreshTimer = undefined
  }
}

function cookieMatchesDomain(cookie: Electron.Cookie, domain: string, allowSubdomain: boolean, nowSec: number) {
  const host = cookie.domain?.replace(/^\./u, '')
  return Boolean(host && (host === domain || (allowSubdomain && host.endsWith('.' + domain))) && (!cookie.expirationDate || cookie.expirationDate > nowSec))
}
function domainHasSessionCookies(cookies: readonly Electron.Cookie[], domain: string, nowSec: number) {
  const allowSubdomain = Boolean(getDomain(domain, { allowPrivateDomains: true }))
  return cookies.some(cookie => cookieMatchesDomain(cookie, domain, allowSubdomain, nowSec)
    && (cookie.session || SESSION_COOKIE_NAME_RE.test(cookie.name)))
}
async function matchingCookies(domain:string) {
  const cookies = browserSessionCookies()
  if (!cookies) return []
  const allowSubdomain = Boolean(getDomain(domain, { allowPrivateDomains: true }))
  const nowSec = Date.now() / 1000
  return (await cookies.get({domain})).filter(cookie => cookieMatchesDomain(cookie, domain, allowSubdomain, nowSec))
}
export async function browserSessionAvailable(domain:string) {
  const available = (await matchingCookies(domain)).some(cookie => cookie.session || SESSION_COOKIE_NAME_RE.test(cookie.name))
  if (available) cachedCookieDomains.add(domain)
  else cachedCookieDomains.delete(domain)
  return available
}
function registeredSites(store:Pick<SecretaryStore,'db'>) {
  const {db} = store
  const hasSites=db.prepare("SELECT 1 FROM sqlite_master WHERE name='secretary_browser_sites'").get()
  const sites:Omit<HbsAssistantBrowserSite,'hasSessionCookies'>[] = presets.map(([id,name,domain,loginUrl]) => ({id,name,domain,loginUrl,url:loginUrl}))
  for (const row of hasSites?db.prepare('SELECT * FROM secretary_browser_sites ORDER BY rowid').all():[]) {
    if (record(row) && typeof row.id === 'string' && typeof row.name === 'string' && typeof row.url === 'string') {
      const url = new URL(row.url)
      sites.push({id:row.id,name:row.name,url:url.href,loginUrl:url.href,domain:getDomain(url.hostname,{allowPrivateDomains:true}) ?? url.hostname,custom:true})
    }
  }
  return sites
}
function companionTabHosts() {
  const hosts: string[] = []
  for (const profile of currentBrowserCompanion()?.state().profiles ?? []) {
    for (const tab of profile.tabs) {
      try { hosts.push(new URL(tab.url).hostname) } catch { /* ignore malformed tab URLs */ }
    }
  }
  return hosts
}
function domainHasCompanionTab(hosts: readonly string[], domain: string) {
  return hosts.some(host => host === domain || host.endsWith('.' + domain))
}
async function sitePresence(domain: string) {
  const [hosts, hasSessionCookies] = await Promise.all([companionTabHosts(), browserSessionAvailable(domain)])
  return { hasSessionCookies, companionTabAvailable: domainHasCompanionTab(hosts, domain) }
}
export async function inspectSiteSession(store:Pick<SecretaryStore,'db'>,id:string,domains?:readonly string[]) {
  const site=registeredSites(store).find(s=>s.id===id)
  if(!site || domains && !domains.some(domain=>domain.toLowerCase()===site.domain.toLowerCase()))throw new Error('站点未授权。')
  return {...site,...await sitePresence(site.domain)}
}
export async function setupSecretaryBrowserSite(
  store: SecretaryStore,
  input: { siteId?: string; url?: string; name?: string; openLogin?: boolean },
  open: (url: string) => Promise<void>,
): Promise<{ site: HbsAssistantBrowserSite; created: boolean; openedLogin: boolean }> {
  const sites = registeredSites(store)
  const rawSiteId = typeof input.siteId === 'string' ? input.siteId.trim().toLowerCase() : ''
  const rawUrl = typeof input.url === 'string' ? input.url.trim() : ''
  let matched = rawSiteId
    ? sites.find(item => item.id.toLowerCase() === rawSiteId || item.domain.toLowerCase() === rawSiteId || item.name.toLowerCase() === rawSiteId)
    : undefined
  let created = false
  if (!matched) {
    if (!rawUrl) throw new Error('请提供已知站点标识 siteId，或提供完整的 HTTP/HTTPS 网址 url。')
    const parsed = new URL(/^https?:\/\//iu.test(rawUrl) ? rawUrl : 'https://' + rawUrl)
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.password || parsed.username) {
      throw new Error('请输入完整的 HTTP/HTTPS 站点网址。')
    }
    const targetDomain = (getDomain(parsed.hostname, { allowPrivateDomains: true }) ?? parsed.hostname).toLowerCase()
    matched = sites.find(item => item.domain.toLowerCase() === targetDomain)
    if (!matched) {
      const id = randomUUID()
      const displayName = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : parsed.hostname
      store.db.exec('CREATE TABLE IF NOT EXISTS secretary_browser_sites(id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL)')
      store.db.prepare('INSERT INTO secretary_browser_sites VALUES(?,?,?)').run(id, displayName, parsed.href)
      matched = { id, name: displayName, url: parsed.href, loginUrl: parsed.href, domain: targetDomain, custom: true }
      created = true
    }
  }
  const presence = await sitePresence(matched.domain)
  const site: HbsAssistantBrowserSite = { ...matched, ...presence }
  const shouldOpen = input.openLogin === true || (input.openLogin !== false && !presence.hasSessionCookies && !presence.companionTabAvailable)
  let openedLogin = false
  if (shouldOpen) {
    await open(site.loginUrl)
    openedLogin = true
  }
  return { site, created, openedLogin }
}

export async function browserSites(store:SecretaryStore,input:Record<string,unknown>,open:(url:string)=>Promise<void>) {
  if (input.action === 'inspect_import_sources') return (await import('../browser/browser-import-summary')).inspectBrowserImportSources(input)
  ensureCookieCacheObserver(store)
  const {db}=store,sites=registeredSites(store)
  if (input.action==='add_custom') {
    const url = new URL(required(input.url))
    if (!['https:','http:'].includes(url.protocol) || url.password || url.username) throw new Error('请输入完整的站点网址。')
    const id=randomUUID()
    db.exec('CREATE TABLE IF NOT EXISTS secretary_browser_sites(id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL)')
    db.prepare('INSERT INTO secretary_browser_sites VALUES(?,?,?)').run(id,typeof input.name==='string' && input.name.trim() || url.hostname,url.href)
    return {ok:true,id}
  }
  const cookies = browserSessionCookies()
  const matching = (domain:string) => matchingCookies(domain)
  if (input.action==='list') {
    const existing = inFlightSiteLists.get(store)
    if (existing) return existing
    const pending = (async () => {
      const [allCookies, hosts] = await Promise.all([cookies ? cookies.get({}) : Promise.resolve([]), companionTabHosts()])
      const nowSec = Date.now() / 1000
      updateCookieDomainCacheFromCookies(allCookies, sites)
      return {
        items: sites.map(site => ({
          ...site,
          hasSessionCookies: domainHasSessionCookies(allCookies, site.domain, nowSec),
          companionTabAvailable: domainHasCompanionTab(hosts, site.domain),
        })),
      }
    })().finally(() => {
      if (inFlightSiteLists.get(store) === pending) inFlightSiteLists.delete(store)
    })
    inFlightSiteLists.set(store, pending)
    return pending
  }
  const site = sites.find(item => item.id === input.id)
  if (!site) throw new Error('站点不存在。')
  if (input.action==='open_login') await open(site.loginUrl)
  else if (input.action==='clear_site') {
    if (cookies) {
      for (const cookie of await matching(site.domain)) await cookies.remove((cookie.secure?'https://':'http://')+cookie.domain!.replace(/^\./u,'')+(cookie.path || '/'),cookie.name)
    }
    cachedCookieDomains.delete(site.domain)
  } else if (input.action==='remove_custom' && site.custom) {
    db.prepare('DELETE FROM secretary_browser_sites WHERE id=?').run(site.id)
    cachedCookieDomains.delete(site.domain)
  }
  else throw new Error('无效的站点操作。')
  return {ok:true}
}
