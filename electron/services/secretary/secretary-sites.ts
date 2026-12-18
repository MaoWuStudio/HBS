// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { session } from 'electron'
import { getDomain } from 'tldts'
import type { HbsAssistantBrowserSite, HbsAssistantEmailProvider } from '@hongbaoshu/frontend-api/plugin'
import { BROWSER_PARTITION } from '../browser/browser-workbench-service'
import { currentBrowserCompanion } from '../browser/companion/companion-service'
import { EMAIL_PROVIDER_PRESETS } from './secretary-work-accounts'
import { record, required, type SecretaryStore } from './secretary-store'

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
  return {domain,...settings,settingsUrl:entry[1],
    ...(['aliyun.com','sina.com','feishu.cn'].includes(domain) && {instructions:domain === 'feishu.cn' ? '在桌面飞书的设置 → 邮箱 → 第三方邮箱客户端登录中生成专用密码。' :
      domain === 'sina.com' ? '登录网页邮箱，进入设置 → 客户端 POP/IMAP/SMTP，启用服务后生成授权码。' : '登录网页邮箱，在设置 → 账户与安全中启用三方客户端密码。'}),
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
  const cookies=session.fromPartition(BROWSER_PARTITION).cookies
  const allowSubdomain = Boolean(getDomain(domain, { allowPrivateDomains: true }))
  const nowSec = Date.now() / 1000
  return (await cookies.get({domain})).filter(cookie => cookieMatchesDomain(cookie, domain, allowSubdomain, nowSec))
}
export async function browserSessionAvailable(domain:string) {
  return (await matchingCookies(domain)).some(cookie => cookie.session || SESSION_COOKIE_NAME_RE.test(cookie.name))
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
export async function browserSites(store:SecretaryStore,input:Record<string,unknown>,open:(url:string)=>Promise<void>) {
  if (input.action === 'inspect_import_sources') return (await import('../browser/browser-import-summary')).inspectBrowserImportSources(input)
  const {db}=store,sites=registeredSites(store)
  if (input.action==='add_custom') {
    const url = new URL(required(input.url))
    if (!['https:','http:'].includes(url.protocol) || url.password || url.username) throw new Error('请输入完整的站点网址。')
    const id=randomUUID()
    db.exec('CREATE TABLE IF NOT EXISTS secretary_browser_sites(id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL)')
    db.prepare('INSERT INTO secretary_browser_sites VALUES(?,?,?)').run(id,typeof input.name==='string' && input.name.trim() || url.hostname,url.href)
    return {ok:true,id}
  }
  const cookies = session.fromPartition(BROWSER_PARTITION).cookies
  const matching = (domain:string) => matchingCookies(domain)
  if (input.action==='list') {
    const existing = inFlightSiteLists.get(store)
    if (existing) return existing
    const pending = (async () => {
      const [allCookies, hosts] = await Promise.all([cookies.get({}), companionTabHosts()])
      const nowSec = Date.now() / 1000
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
    for (const cookie of await matching(site.domain)) await cookies.remove((cookie.secure?'https://':'http://')+cookie.domain!.replace(/^\./u,'')+(cookie.path || '/'),cookie.name)
  } else if (input.action==='remove_custom' && site.custom) db.prepare('DELETE FROM secretary_browser_sites WHERE id=?').run(site.id)
  else throw new Error('无效的站点操作。')
  return {ok:true}
}
