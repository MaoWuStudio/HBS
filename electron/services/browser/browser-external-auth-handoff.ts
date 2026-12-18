// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import type { BrowserImportedCookieInput } from '@shared/browser/browserUserData'
import { secureDirectory } from './companion/companion-paths'

export type ExternalAuthBrowserKind = 'chrome' | 'edge'

export interface ExternalAuthBrowserBinary {
  readonly kind: ExternalAuthBrowserKind
  readonly executablePath: string
}

export interface ExternalAuthOriginLocalStorage {
  readonly origin: string
  readonly entries: ReadonlyArray<readonly [string, string]>
}

export interface ExternalAuthHandoffRunnerInput {
  readonly currentUrl: string | null
  readonly authReferrerUrl: string | null
  readonly relatedHosts?: readonly string[]
}

export interface ExternalAuthHandoffResult {
  readonly status: 'synced' | 'no_cookies' | 'cancelled'
  readonly targetHost: string
  readonly returnUrl: string
  readonly importedCookies: number
  readonly skippedCookies: number
  readonly browser: ExternalAuthBrowserKind
}

interface CdpCookie {
  readonly name?: unknown
  readonly value?: unknown
  readonly domain?: unknown
  readonly path?: unknown
  readonly expires?: unknown
  readonly httpOnly?: unknown
  readonly secure?: unknown
  readonly session?: unknown
  readonly sameSite?: unknown
  readonly partitionKey?: unknown
}

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'com.hk',
  'com.tw',
  'org.tw',
  'co.jp',
  'ne.jp',
  'or.jp',
  'go.jp',
  'com.au',
  'net.au',
  'org.au',
  'com.br',
  'co.kr',
  'com.sg',
  'co.nz',
  'co.in',
  'com.mx',
  'github.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'web.app',
  'firebaseapp.com',
  'appspot.com',
  'herokuapp.com',
  'azurewebsites.net',
  'amazonaws.com',
  'cloudfront.net',
])

const RESTRICTED_IDP_EXACT_HOSTS = new Set([
  'accounts.google.com',
  'appleid.apple.com',
  'idmsa.apple.com',
])

const GOOGLE_ACCOUNT_EXTRA_SITES = new Set([
  'google.com',
  'gmail.com',
  'youtube.com',
  'youtu.be',
  'blogger.com',
])

const GOOGLE_REGIONAL_SITE_RE = /^google\.(?:co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/iu

const APPLE_ACCOUNT_SITES = new Set([
  'apple.com',
  'icloud.com',
])

const OAUTH_BOUNCE_PATH_RE = new RegExp(
  [
    /\/(?:sessions\/social|oauth2?|social|sso|federated)\/[^/]*\/?(?:initiate|start|authorize|authorization|redirect|callback)(?:\/|$)/i.source,
    /\/__\/auth\/handler(?:\/|$)/i.source,
    /\/(?:api\/)?(?:users\/)?(?:auth|oauth2?|social|sso|federated|login|signin|sign-in|connect)\/(?:(?:signin|login|callback|authorization|v\d+\/authorize)\/)?(?:google|google[-_]?oauth2?|apple|apple[-_]?oauth2?)(?:\/|$)/i.source,
    /\/users\/auth\/[^/]+(?:\/|$)/i.source,
    /\/accounts\/(?:google|apple)\/(?:login|signin)(?:\/|$)/i.source,
    /\/loginWith(?:Google|Apple)(?:\/|$)/i.source,
    /\/(?:oauth2?|sso)[-_]?(?:callback|redirect|initiate|start)(?:\/|$)/i.source,
    /\/auth\/v\d+\/authorize(?:\/|$)/i.source,
  ].join('|'),
  'iu',
)

const AUTH_BROKER_HOST_PREFIX_RE = /^(?:auth|login|signin|sign-in|sso|id|identity|account|accounts|oauth|oauth2|passport|idp|federation|iam)\./iu
const AUTH_BROKER_SAAS_SUFFIXES = [
  '.auth0.com',
  '.supabase.co',
  '.firebaseapp.com',
  '.clerk.accounts.dev',
  '.amazoncognito.com',
  '.okta.com',
  '.oktapreview.com',
  '.b2clogin.com',
  '.onelogin.com',
  '.logto.app',
  '.workos.com',
  '.kinde.com',
  '.descope.com',
  '.stytch.com',
  '.frontegg.com',
] as const
const EPHEMERAL_OAUTH_QUERY_KEYS = ['state', 'nonce', 'code_challenge', 'auth0Client', 'client_id', 'redirect_uri', 'response_type'] as const
const LOGIN_PATH_RE = /(?:^|\/)(?:login|log-in|log_in|signin|sign-in|sign_in|sessions\/new)(?:\/|$)/iu

const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000
const HISTORY_CLOCK_SKEW_GRACE_MS = 2_000
const BLANK_HTML_BASE64 = Buffer.from('<!doctype html><html></html>', 'utf8').toString('base64')

const HEADLESS_CONNECT_TIMEOUT_MS = 12_000
const HEADLESS_RPC_TIMEOUT_MS = 6_000
const POST_EXIT_SETTLE_DELAY_MS = 180
const FALLBACK_KILL_DELAY_MS = 2_000

function isIpOrLocalhost(host: string): boolean {
  return host === 'localhost'
    || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)
    || host.includes(':')
}

export function resolveRegistrableSiteDomain(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/^\.+|\.+$/gu, '')
  if (!clean || isIpOrLocalhost(clean)) return clean
  const parts = clean.split('.').filter(Boolean)
  if (parts.length <= 2) return clean
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`
  }
  return lastTwo
}

export function isGoogleAccountPropertyHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\.+|\.+$/gu, '')
  if (!clean) return false
  const site = resolveRegistrableSiteDomain(clean)
  return GOOGLE_ACCOUNT_EXTRA_SITES.has(site) || GOOGLE_REGIONAL_SITE_RE.test(site)
}

function isAppleAccountPropertyHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\.+|\.+$/gu, '')
  if (!clean) return false
  return APPLE_ACCOUNT_SITES.has(resolveRegistrableSiteDomain(clean))
}

function isGoogleComDomain(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\.+|\.+$/gu, '')
  if (!clean) return false
  const site = resolveRegistrableSiteDomain(clean)
  return site === 'google.com' || GOOGLE_REGIONAL_SITE_RE.test(site)
}

export function isSearchEngineResultUrl(raw: string | null | undefined): boolean {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname.toLowerCase()
    if ((host === 'www.bing.com' || host === 'bing.com' || host === 'cn.bing.com') && path === '/search') return true
    if (isGoogleComDomain(host) && (path === '/search' || path === '/url')) return true
    if ((host === 'www.baidu.com' || host === 'baidu.com') && (path === '/s' || path === '/link')) return true
    if ((host === 'duckduckgo.com' || host === 'www.duckduckgo.com') && Boolean(parsed.searchParams.get('q'))) return true
    if (host.endsWith('.search.yahoo.com') && path.startsWith('/search')) return true
    return false
  } catch {
    return false
  }
}

function hasEphemeralOAuthQuery(parsed: URL): boolean {
  if (parsed.searchParams.has('code_challenge') || parsed.searchParams.has('auth0Client')) return true
  let count = 0
  for (const key of EPHEMERAL_OAUTH_QUERY_KEYS) {
    if (parsed.searchParams.get(key)) count++
  }
  if (count >= 2) return true
  if (
    parsed.searchParams.get('state')
    && (LOGIN_PATH_RE.test(parsed.pathname) || /\/(?:u|auth|oauth2?|login|signin|sign-in|sso)\//iu.test(parsed.pathname))
  ) {
    return true
  }
  return false
}

export function isOAuthBounceUrl(raw: string | null | undefined): boolean {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    if (OAUTH_BOUNCE_PATH_RE.test(parsed.pathname)) return true
    if (/\/(?:v\d+\/)?authorize(?:\/|$)/iu.test(parsed.pathname)) {
      return ['client_id', 'redirect_uri', 'provider', 'connection', 'response_type']
        .some(key => Boolean(parsed.searchParams.get(key)))
    }
    return false
  } catch {
    return false
  }
}

export function isAuthBrokerUrl(raw: string | null | undefined): boolean {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (RESTRICTED_IDP_EXACT_HOSTS.has(host)) return false
    if (isOAuthBounceUrl(raw)) return true
    if (AUTH_BROKER_SAAS_SUFFIXES.some(suffix => host.endsWith(suffix))) return true
    if (AUTH_BROKER_HOST_PREFIX_RE.test(host)) return true
    if (hasEphemeralOAuthQuery(parsed)) return true
    return false
  } catch {
    return false
  }
}

function parseSafeHttpUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

interface ExtractedIdpTarget {
  readonly kind: 'oauth-relying-party' | 'continue-target' | 'direct-idp'
  readonly url: URL
  readonly provider: 'google' | 'apple'
}

function extractIdpTargetFromUrl(idpUrl: URL, depth = 0): ExtractedIdpTarget | null {
  const host = idpUrl.hostname.toLowerCase()
  if (!RESTRICTED_IDP_EXACT_HOSTS.has(host)) return null
  const provider: 'google' | 'apple' = host === 'accounts.google.com' ? 'google' : 'apple'

  for (const key of ['redirect_uri', 'origin']) {
    const candidate = parseSafeHttpUrl(idpUrl.searchParams.get(key))
    if (candidate && !RESTRICTED_IDP_EXACT_HOSTS.has(candidate.hostname.toLowerCase())) {
      return { kind: 'oauth-relying-party', url: candidate, provider }
    }
  }

  for (const key of ['continue', 'return_to']) {
    const candidate = parseSafeHttpUrl(idpUrl.searchParams.get(key))
    if (!candidate) continue
    if (RESTRICTED_IDP_EXACT_HOSTS.has(candidate.hostname.toLowerCase())) {
      if (depth < 3) {
        const nested = extractIdpTargetFromUrl(candidate, depth + 1)
        if (nested && nested.kind !== 'direct-idp') {
          return nested
        }
      }
      continue
    }
    return { kind: 'continue-target', url: candidate, provider }
  }

  return {
    kind: 'direct-idp',
    url: new URL(provider === 'google' ? 'https://accounts.google.com/' : 'https://appleid.apple.com/'),
    provider,
  }
}

function extractSameOriginReturnUrl(source: URL): string | null {
  for (const key of ['return_to', 'redirect_to', 'next', 'continue', 'redirect', 'from']) {
    const raw = source.searchParams.get(key)
    if (!raw) continue
    try {
      const candidate = raw.startsWith('/') ? new URL(raw, source.origin) : new URL(raw)
      if ((candidate.protocol === 'https:' || candidate.protocol === 'http:')
        && candidate.origin === source.origin
        && !candidate.username
        && !candidate.password
        && !isOAuthBounceUrl(candidate.href)) {
        return candidate.href
      }
    } catch {
      // Ignore malformed return query parameters.
    }
  }
  return null
}

/**
 * Resolves the external browser launch URL and post-sync return URL for an embedded tab.
 * Supports third-party relying-party sites, cross-domain OAuth flows, Google/Apple properties,
 * and direct Google/Apple account sign-in pages.
 */
export function resolveExternalAuthHandoffUrls(input: {
  readonly currentUrl: string | null | undefined
  readonly authReferrerUrl: string | null | undefined
}): { readonly launchUrl: string; readonly returnUrl: string; readonly targetHost: string } {
  const rawCandidate = input.authReferrerUrl || input.currentUrl
  if (!rawCandidate) {
    throw new Error('请先在内置浏览器打开需要登录的网站，再点击外部 Chrome 登录。')
  }

  const parsedCurrent = parseSafeHttpUrl(input.currentUrl)
  const parsedReferrer = parseSafeHttpUrl(input.authReferrerUrl)
  if (!parsedReferrer && !parsedCurrent) {
    let invalidSyntax = false
    try {
      new URL(rawCandidate)
    } catch {
      invalidSyntax = true
    }
    throw new Error(
      invalidSyntax
        ? '当前页面地址无效，无法发起外部 Chrome 登录。'
        : '仅支持对 HTTP/HTTPS 网页发起外部 Chrome 登录。',
    )
  }

  const idpTarget = parsedCurrent ? extractIdpTargetFromUrl(parsedCurrent) : null
  const usableReferrer = parsedReferrer
    && !RESTRICTED_IDP_EXACT_HOSTS.has(parsedReferrer.hostname.toLowerCase())
    && !isSearchEngineResultUrl(parsedReferrer.href)
    ? parsedReferrer
    : null

  let targetParsed: URL | null = null
  if (usableReferrer) {
    if (
      idpTarget?.kind === 'continue-target'
      && isGoogleAccountPropertyHost(idpTarget.url.hostname)
      && (
        !isGoogleAccountPropertyHost(usableReferrer.hostname)
        || (usableReferrer.hostname.toLowerCase() === 'gmail.com' && idpTarget.url.hostname.toLowerCase() === 'mail.google.com')
      )
    ) {
      targetParsed = idpTarget.url
    } else {
      targetParsed = usableReferrer
    }
  } else if (idpTarget) {
    if (idpTarget.kind === 'direct-idp') {
      return idpTarget.provider === 'google'
        ? {
            launchUrl: 'https://accounts.google.com/',
            returnUrl: 'https://myaccount.google.com/',
            targetHost: 'accounts.google.com',
          }
        : {
            launchUrl: 'https://appleid.apple.com/',
            returnUrl: 'https://account.apple.com/',
            targetHost: 'appleid.apple.com',
          }
    }
    if (idpTarget.kind === 'oauth-relying-party') {
      const targetOrigin = `${idpTarget.url.origin}/`
      return {
        launchUrl: targetOrigin,
        returnUrl: targetOrigin,
        targetHost: idpTarget.url.hostname.toLowerCase(),
      }
    }
    targetParsed = idpTarget.url
  } else {
    targetParsed = parsedCurrent!
  }

  const targetHost = targetParsed.hostname.toLowerCase()
  const sameOriginReturn = extractSameOriginReturnUrl(targetParsed)
  const bounceOrEphemeral = isOAuthBounceUrl(targetParsed.href) || hasEphemeralOAuthQuery(targetParsed)
  const returnUrl = sameOriginReturn
    ?? (bounceOrEphemeral || LOGIN_PATH_RE.test(targetParsed.pathname)
      ? `${targetParsed.origin}/`
      : targetParsed.href)

  let launchUrl: string
  if (idpTarget?.provider === 'google' && isGoogleComDomain(targetHost) && !RESTRICTED_IDP_EXACT_HOSTS.has(targetHost)) {
    // Launch clean ServiceLogin without HBS-session-bound dsh/ifkv params so Chrome prompts or redirects straight to the Google service.
    launchUrl = `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(returnUrl)}`
  } else if (bounceOrEphemeral) {
    launchUrl = sameOriginReturn ?? `${targetParsed.origin}/`
  } else {
    launchUrl = targetParsed.href
  }

  return { launchUrl, returnUrl, targetHost }
}

/**
 * Target-site cookie filter.
 * - For third-party sites: imports ONLY cookies belonging to the target site (never Google/Apple IDP cookies).
 * - For Google properties (google.com, accounts.google.com, gmail.com, youtube.com, etc.): includes Google account session cookies.
 * - For Apple properties (apple.com, appleid.apple.com, icloud.com): includes Apple account session cookies.
 */
export function matchesExternalAuthTargetDomain(cookieDomain: string, targetHostname: string): boolean {
  const cookieHost = cookieDomain.trim().toLowerCase().replace(/^\.+|\.+$/gu, '')
  const targetHost = targetHostname.trim().toLowerCase().replace(/^\.+|\.+$/gu, '')
  if (!cookieHost || !targetHost) return false

  const targetIsGoogle = isGoogleAccountPropertyHost(targetHost)
  const targetIsApple = isAppleAccountPropertyHost(targetHost)

  if (cookieHost === 'accounts.google.com') {
    return targetIsGoogle
  }
  if (cookieHost === 'appleid.apple.com' || cookieHost === 'idmsa.apple.com') {
    return targetIsApple
  }
  if (!targetIsGoogle && isGoogleComDomain(cookieHost)) {
    return false
  }
  if (!targetIsApple && isAppleAccountPropertyHost(cookieHost)) {
    return false
  }
  if (targetIsGoogle && isGoogleComDomain(cookieHost)) {
    return true
  }
  if (targetIsApple && isAppleAccountPropertyHost(cookieHost)) {
    return true
  }
  if (isIpOrLocalhost(targetHost) || isIpOrLocalhost(cookieHost)) {
    return cookieHost === targetHost
  }

  const targetSite = resolveRegistrableSiteDomain(targetHost)
  // Reject cookies scoped directly to a public suffix (e.g. ".com" or ".github.io").
  if (cookieHost === targetSite) return true
  if (cookieHost.endsWith(`.${targetSite}`)) return true
  return false
}

export function mapCdpCookiesForTarget(
  rawCookies: readonly CdpCookie[],
  targetHostname: string | readonly string[],
): BrowserImportedCookieInput[] {
  const targets = Array.isArray(targetHostname) ? targetHostname : [targetHostname]
  const normalizedTargets = [...new Set(targets.map(host => host.trim().toLowerCase()).filter(Boolean))]
  if (normalizedTargets.length === 0) return []
  const mapped: BrowserImportedCookieInput[] = []
  for (const cookie of rawCookies) {
    if (typeof cookie.domain !== 'string' || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') {
      continue
    }
    // Skip CHIPS third-party partitioned cookies so embedded iframe cookies cannot clobber top-level session cookies.
    if (cookie.partitionKey !== undefined && cookie.partitionKey !== null && cookie.partitionKey !== '') {
      continue
    }
    const domain = cookie.domain
    if (!normalizedTargets.some(target => matchesExternalAuthTargetDomain(domain, target))) {
      continue
    }
    const sameSiteRaw = typeof cookie.sameSite === 'string' ? cookie.sameSite.toLowerCase() : ''
    const sameSite = sameSiteRaw === 'none'
      ? 0
      : sameSiteRaw === 'lax'
        ? 1
        : sameSiteRaw === 'strict'
          ? 2
          : -1
    const isSession = cookie.session === true
    const expiresAt = !isSession && typeof cookie.expires === 'number' && Number.isFinite(cookie.expires) && cookie.expires > 0
      ? cookie.expires
      : undefined
    mapped.push({
      hostKey: cookie.domain,
      name: cookie.name,
      value: cookie.value,
      path: typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/',
      secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true,
      sameSite,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    })
  }
  return mapped
}

export function detectExternalAuthBrowser(
  platform: NodeJS.Platform = process.platform,
  exists: (filePath: string) => boolean = fs.existsSync,
  env: NodeJS.ProcessEnv = process.env,
): ExternalAuthBrowserBinary | null {
  const candidates: ExternalAuthBrowserBinary[] = []
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localAppData = env.LOCALAPPDATA || ''
    for (const dir of [programFiles, programFilesX86, localAppData].filter(Boolean)) {
      candidates.push({ kind: 'chrome', executablePath: path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe') })
    }
    for (const dir of [programFilesX86, programFiles, localAppData].filter(Boolean)) {
      candidates.push({ kind: 'edge', executablePath: path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe') })
    }
  } else if (platform === 'darwin') {
    candidates.push(
      { kind: 'chrome', executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { kind: 'edge', executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
    )
  } else {
    candidates.push(
      { kind: 'chrome', executablePath: '/usr/bin/google-chrome-stable' },
      { kind: 'chrome', executablePath: '/usr/bin/google-chrome' },
      { kind: 'edge', executablePath: '/usr/bin/microsoft-edge' },
      { kind: 'chrome', executablePath: '/usr/bin/chromium' },
      { kind: 'chrome', executablePath: '/usr/bin/chromium-browser' },
    )
  }

  for (const candidate of candidates) {
    if (exists(candidate.executablePath)) {
      return candidate
    }
  }
  return null
}

function ensureAuthProfileInitialized(profileDir: string): void {
  secureDirectory(profileDir)
  const defaultDir = path.join(profileDir, 'Default')
  fs.mkdirSync(defaultDir, { recursive: true })
  const prefsPath = path.join(defaultDir, 'Preferences')
  if (!fs.existsSync(prefsPath)) {
    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        session: { restore_on_startup: 1 },
        background_mode: { enabled: false },
      }),
      'utf8',
    )
  }
}

function waitForProcessExit(proc: ChildProcess, signal?: AbortSignal): Promise<{ aborted: boolean }> {
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ aborted: true })
    }
    proc.once('error', error => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })
    proc.once('exit', () => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ aborted: false })
    })
    if (signal?.aborted) {
      onAbort()
    } else {
      signal?.addEventListener('abort', onAbort, { once: true })
    }
  })
}

async function readChromeSessionVisitedUrls(profileDir: string, sinceUnixMs: number): Promise<string[]> {
  const defaultDir = path.join(profileDir, 'Default')
  const historyFile = path.join(defaultDir, 'History')
  if (!fs.existsSync(historyFile)) return []

  const scratch = await mkdtemp(path.join(os.tmpdir(), 'hbs-auth-history-'))
  try {
    const files = ['History', 'History-wal', 'History-shm', 'History-journal']
    for (const file of files) {
      const source = path.join(defaultDir, file)
      if (!fs.existsSync(source)) continue
      try {
        await copyFile(source, path.join(scratch, file))
      } catch {
        if (file === 'History') return []
      }
    }
    const { default: Database } = await import('better-sqlite3')
    const db = new Database(path.join(scratch, 'History'), { readonly: true, fileMustExist: true })
    try {
      db.pragma('trusted_schema = OFF')
      const thresholdUs = BigInt(Math.max(0, Math.floor(sinceUnixMs - HISTORY_CLOCK_SKEW_GRACE_MS)) + CHROME_EPOCH_OFFSET_MS) * 1000n
      const rows = db.prepare(
        'SELECT urls.url AS url, visits.transition AS transition FROM visits JOIN urls ON urls.id = visits.url WHERE visits.visit_time >= ? ORDER BY visits.visit_time ASC',
      ).all(thresholdUs) as Array<{ url?: unknown; transition?: unknown }>
      const urls: string[] = []
      for (const row of rows) {
        if (typeof row.url !== 'string') continue
        const coreTransition = typeof row.transition === 'number' ? (row.transition & 0xff) : 0
        // Ignore AUTO_SUBFRAME (3) and MANUAL_SUBFRAME (4) visits.
        if (coreTransition === 3 || coreTransition === 4) continue
        const parsed = parseSafeHttpUrl(row.url)
        if (parsed) urls.push(parsed.href)
      }
      return urls
    } finally {
      db.close()
    }
  } catch {
    return []
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
}

interface HeadlessAuthProfileSnapshot {
  readonly cookies: CdpCookie[]
  readonly localStorage: ExternalAuthOriginLocalStorage[]
}

async function readProfileAuthDataViaHeadlessBrowser(
  browser: ExternalAuthBrowserBinary,
  profileDir: string,
  localStorageOrigins: readonly string[],
  signal?: AbortSignal,
): Promise<HeadlessAuthProfileSnapshot> {
  signal?.throwIfAborted()
  const proc = spawn(
    browser.executablePath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-mode',
      'about:blank',
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    },
  )

  return await new Promise<HeadlessAuthProfileSnapshot>((resolve, reject) => {
    let stderr = ''
    let settled = false
    let ws: WebSocket | null = null
    let wsStarted = false
    let exitKillTimer: ReturnType<typeof setTimeout> | undefined

    const terminateProc = (graceful: boolean) => {
      if (proc.exitCode !== null || proc.killed) return
      if (!graceful) {
        try { proc.kill() } catch { /* ignore */ }
        return
      }
      exitKillTimer ??= setTimeout(() => {
        if (proc.exitCode === null && !proc.killed) {
          try { proc.kill() } catch { /* ignore */ }
        }
      }, FALLBACK_KILL_DELAY_MS)
      exitKillTimer.unref?.()
    }

    const cleanup = () => {
      clearTimeout(connectTimer)
      if (rpcTimer) clearTimeout(rpcTimer)
      signal?.removeEventListener('abort', onAbort)
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.close() } catch { /* ignore */ }
      }
    }

    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      terminateProc(false)
      reject(error)
    }

    const succeed = (snapshot: HeadlessAuthProfileSnapshot) => {
      if (settled) return
      settled = true
      cleanup()
      terminateProc(true)
      resolve(snapshot)
    }

    const onAbort = () => fail(new Error('外部登录同步已取消。'))
    signal?.addEventListener('abort', onAbort, { once: true })

    let rpcTimer: ReturnType<typeof setTimeout> | undefined
    const connectTimer = setTimeout(() => {
      fail(new Error('后台读取登录状态超时，请确认外部浏览器窗口已完全关闭后重试。'))
    }, HEADLESS_CONNECT_TIMEOUT_MS)
    connectTimer.unref?.()

    proc.once('error', error => fail(error))
    proc.once('exit', code => {
      if (exitKillTimer) clearTimeout(exitKillTimer)
      if (!settled) {
        fail(new Error(`后台读取登录状态失败（浏览器提前退出，code=${code ?? 'unknown'}）。请确认外部登录窗口已完全关闭。`))
      }
    })

    const connectWebSocket = (wsUrl: string) => {
      if (wsStarted || settled) return
      wsStarted = true
      clearTimeout(connectTimer)
      rpcTimer = setTimeout(() => {
        fail(new Error('读取外部登录 Cookie 超时。'))
      }, HEADLESS_RPC_TIMEOUT_MS)
      rpcTimer.unref?.()

      const socket = new WebSocket(wsUrl)
      ws = socket
      let nextId = 1
      const pendingRpc = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
      const eventListeners = new Set<(message: { method?: unknown; params?: unknown; sessionId?: unknown }) => void>()

      const sendRpc = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> =>
        new Promise((res, rej) => {
          if (settled || socket.readyState !== WebSocket.OPEN) {
            rej(new Error('CDP channel closed'))
            return
          }
          const id = nextId++
          pendingRpc.set(id, { resolve: res, reject: rej })
          try {
            socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
          } catch (error) {
            pendingRpc.delete(id)
            rej(error instanceof Error ? error : new Error(String(error)))
          }
        })

      const probeOriginLocalStorage = async (origin: string): Promise<ExternalAuthOriginLocalStorage | null> => {
        const probeUrl = `${origin}/__hbs_storage_probe__`
        let targetId: string | undefined
        let onEvent: ((message: { method?: unknown; params?: unknown; sessionId?: unknown }) => void) | undefined
        try {
          const created = await sendRpc('Target.createTarget', { url: 'about:blank' })
          if (typeof created.targetId !== 'string' || !created.targetId) return null
          targetId = created.targetId
          const attached = await sendRpc('Target.attachToTarget', { targetId, flatten: true })
          const sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : ''
          if (!sessionId) return null

          let resolveLoad!: () => void
          let rejectLoad!: (error: Error) => void
          const loadDone = new Promise<void>((res, rej) => { resolveLoad = res; rejectLoad = rej })
          onEvent = (message) => {
            if (message.sessionId !== sessionId) return
            if (message.method === 'Fetch.requestPaused') {
              const params = message.params as { requestId?: unknown; request?: { url?: unknown } } | undefined
              const requestId = typeof params?.requestId === 'string' ? params.requestId : ''
              if (!requestId) return
              if (params?.request?.url === probeUrl) {
                void sendRpc('Fetch.fulfillRequest', {
                  requestId,
                  responseCode: 200,
                  responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
                  body: BLANK_HTML_BASE64,
                }, sessionId).catch(error => rejectLoad(error instanceof Error ? error : new Error(String(error))))
              } else {
                void sendRpc('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId).catch(() => {})
              }
            } else if (message.method === 'Page.loadEventFired' || message.method === 'Page.frameStoppedLoading') {
              resolveLoad()
            }
          }
          eventListeners.add(onEvent)

          await sendRpc('Network.enable', {}, sessionId)
          await sendRpc('Network.setBypassServiceWorker', { bypass: true }, sessionId)
          await sendRpc('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId)
          await sendRpc('Page.enable', {}, sessionId)
          const navResult = await sendRpc('Page.navigate', { url: probeUrl }, sessionId)
          if (typeof navResult.errorText === 'string' && navResult.errorText) return null
          await loadDone

          const evalResult = await sendRpc('Runtime.evaluate', {
            expression: '(() => { try { return JSON.stringify(Object.entries(window.localStorage)); } catch { return "[]"; } })()',
            returnByValue: true,
          }, sessionId)
          const rawValue = (evalResult.result as { value?: unknown } | undefined)?.value
          if (typeof rawValue !== 'string') return null
          const parsed: unknown = JSON.parse(rawValue)
          if (!Array.isArray(parsed)) return null
          const entries: Array<readonly [string, string]> = []
          for (const item of parsed) {
            if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string' && typeof item[1] === 'string') {
              entries.push([item[0], item[1]])
            }
          }
          return entries.length > 0 ? { origin, entries } : null
        } catch {
          return null
        } finally {
          if (onEvent) eventListeners.delete(onEvent)
          if (targetId) {
            await sendRpc('Target.closeTarget', { targetId }).catch(() => {})
          }
        }
      }

      socket.addEventListener('message', event => {
        if (settled) return
        let payload: unknown
        try {
          payload = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
        } catch {
          return
        }
        if (!payload || typeof payload !== 'object') return
        const record = payload as { id?: unknown; result?: unknown; error?: { message?: string }; method?: unknown; params?: unknown; sessionId?: unknown }
        if (typeof record.id === 'number') {
          const pending = pendingRpc.get(record.id)
          if (!pending) return
          pendingRpc.delete(record.id)
          if (record.error) {
            pending.reject(new Error(record.error.message || '读取外部登录状态失败。'))
          } else {
            pending.resolve((record.result && typeof record.result === 'object' ? record.result : {}) as Record<string, unknown>)
          }
          return
        }
        if (typeof record.method === 'string') {
          for (const listener of eventListeners) {
            listener(record)
          }
        }
      })

      socket.addEventListener('open', () => {
        void (async () => {
          try {
            const cookieResult = await sendRpc('Storage.getCookies', {})
            const cookies = Array.isArray(cookieResult.cookies) ? (cookieResult.cookies as CdpCookie[]) : []
            const localStorage: ExternalAuthOriginLocalStorage[] = []
            for (const origin of localStorageOrigins) {
              if (settled) break
              const entry = await probeOriginLocalStorage(origin)
              if (entry) localStorage.push(entry)
            }
            try {
              socket.send(JSON.stringify({ id: nextId++, method: 'Browser.close', params: {} }))
            } catch { /* ignore */ }
            succeed({ cookies, localStorage })
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)))
          }
        })()
      })

      socket.addEventListener('error', () => {
        if (!settled) fail(new Error('无法连接到后台 Cookie 读取通道。'))
      })
    }

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (wsStarted || settled) return
      stderr += chunk.toString('utf8')
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/u.exec(stderr)
      if (match?.[1]) {
        connectWebSocket(match[1])
      }
    })
  })
}

export interface BrowserExternalAuthHandoffDependencies {
  readonly detectBrowser?: () => ExternalAuthBrowserBinary | null
  readonly profileBaseDir?: string
  readonly launchInteractiveBrowser?: (browser: ExternalAuthBrowserBinary, profileDir: string, url: string, signal?: AbortSignal) => Promise<{ aborted: boolean }>
  readonly readProfileCookies?: (browser: ExternalAuthBrowserBinary, profileDir: string, signal?: AbortSignal) => Promise<CdpCookie[]>
  readonly readProfileLocalStorage?: (browser: ExternalAuthBrowserBinary, profileDir: string, origins: readonly string[], signal?: AbortSignal) => Promise<ExternalAuthOriginLocalStorage[]>
  readonly readSessionVisitedUrls?: (profileDir: string, sinceUnixMs: number) => Promise<string[]>
  readonly settleDelayMs?: number
}

function collectExtraHostsFromIdpUrl(raw: string | null | undefined): string[] {
  const parsed = parseSafeHttpUrl(raw)
  if (!parsed) return []
  const extracted = extractIdpTargetFromUrl(parsed)
  if (!extracted || extracted.kind === 'direct-idp') return []
  return [extracted.url.hostname.toLowerCase()]
}

function selectPostSessionReturnUrl(input: {
  readonly initialLaunchUrl: string
  readonly initialReturnUrl: string
  readonly initialTargetHost: string
  readonly visitedUrls: readonly string[]
  readonly validateUrl: (url: string) => string
}): { readonly returnUrl: string; readonly targetHost: string } {
  const initialParsed = parseSafeHttpUrl(input.initialReturnUrl)
  const initialLaunchParsed = parseSafeHttpUrl(input.initialLaunchUrl)
  const initialReturnSite = initialParsed ? resolveRegistrableSiteDomain(initialParsed.hostname) : ''
  const initialIsGoogle = isGoogleAccountPropertyHost(input.initialTargetHost)
  const initialIsApple = isAppleAccountPropertyHost(input.initialTargetHost)
  const targetIsIdpOrAlias = RESTRICTED_IDP_EXACT_HOSTS.has(input.initialTargetHost)
    || input.initialTargetHost === 'gmail.com'
    || isAuthBrokerUrl(input.initialReturnUrl)
  const startedFromLoginToRoot = Boolean(
    initialLaunchParsed
    && LOGIN_PATH_RE.test(initialLaunchParsed.pathname)
    && initialParsed
    && initialParsed.pathname === '/'
    && !initialParsed.search,
  )

  let lastMeaningful: URL | null = null
  for (let i = input.visitedUrls.length - 1; i >= 0; i--) {
    const candidate = parseSafeHttpUrl(input.visitedUrls[i])
    if (!candidate) continue
    const host = candidate.hostname.toLowerCase()
    if (RESTRICTED_IDP_EXACT_HOSTS.has(host)) continue
    if (!initialIsGoogle && isGoogleAccountPropertyHost(host)) continue
    if (!initialIsApple && isAppleAccountPropertyHost(host)) continue
    if (isOAuthBounceUrl(candidate.href) || hasEphemeralOAuthQuery(candidate)) continue
    if (LOGIN_PATH_RE.test(candidate.pathname)) continue
    if (isSearchEngineResultUrl(candidate.href)) continue
    lastMeaningful = candidate
    break
  }

  if (!lastMeaningful) {
    return { returnUrl: input.initialReturnUrl, targetHost: input.initialTargetHost }
  }

  const candidateHost = lastMeaningful.hostname.toLowerCase()
  const candidateSite = resolveRegistrableSiteDomain(candidateHost)
  const shouldAdopt = targetIsIdpOrAlias
    || (startedFromLoginToRoot && candidateSite === initialReturnSite)
    || (Boolean(initialReturnSite) && candidateSite !== initialReturnSite && !isAuthBrokerUrl(lastMeaningful.href))

  if (!shouldAdopt) {
    return { returnUrl: input.initialReturnUrl, targetHost: input.initialTargetHost }
  }

  try {
    const validated = input.validateUrl(lastMeaningful.href)
    return { returnUrl: validated, targetHost: candidateHost }
  } catch {
    return { returnUrl: input.initialReturnUrl, targetHost: input.initialTargetHost }
  }
}

/**
 * Coordinates Scheme A external clean-browser authentication handoff:
 * 1. Launches an unmodified official Chrome/Edge window (NO debug/automation flags) on a dedicated HBS auth profile.
 * 2. Waits for the user to finish Google/Apple sign-in and close that window.
 * 3. Discovers all relying-party / auth-broker domains traversed in that session, reads matching cookies
 *    (and target origin localStorage for SPA apps) via the same browser binary, and imports them into HBS.
 */
export class BrowserExternalAuthHandoffService {
  private activeHandoff = false

  constructor(private readonly deps: BrowserExternalAuthHandoffDependencies = {}) {}

  async run(input: {
    readonly currentUrl: string | null | undefined
    readonly authReferrerUrl: string | null | undefined
    readonly relatedHosts?: readonly string[]
    readonly validateUrl: (url: string) => string
    readonly importCookies: (cookies: readonly BrowserImportedCookieInput[]) => Promise<{ imported: number; skipped: number }>
    readonly importLocalStorage?: (origins: readonly ExternalAuthOriginLocalStorage[]) => Promise<number> | number
    readonly signal?: AbortSignal
  }): Promise<ExternalAuthHandoffResult> {
    if (this.activeHandoff) {
      throw new Error('已有一个外部 Chrome 登录窗口正在等待完成，请先在已打开的窗口完成登录并关闭它。')
    }

    const browser = (this.deps.detectBrowser ?? (() => detectExternalAuthBrowser()))()
    if (!browser) {
      throw new Error('本机未检测到 Google Chrome 或 Microsoft Edge，请先安装后再使用外部弹窗登录。')
    }

    const urls = resolveExternalAuthHandoffUrls({
      currentUrl: input.currentUrl,
      authReferrerUrl: input.authReferrerUrl,
    })
    const validatedLaunchUrl = input.validateUrl(urls.launchUrl)
    const validatedReturnUrl = input.validateUrl(urls.returnUrl)

    const baseDir = this.deps.profileBaseDir
      ?? path.join(app.getPath('userData'), 'browser-external-auth-profile')
    const profileDir = path.join(baseDir, browser.kind)
    ensureAuthProfileInitialized(profileDir)

    this.activeHandoff = true
    try {
      const handoffStartedAt = Date.now()
      const interactive = this.deps.launchInteractiveBrowser
        ? await this.deps.launchInteractiveBrowser(browser, profileDir, validatedLaunchUrl, input.signal)
        : await (async () => {
            const proc = spawn(
              browser.executablePath,
              [
                `--user-data-dir=${profileDir}`,
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-background-mode',
                '--new-window',
                validatedLaunchUrl,
              ],
              {
                stdio: 'ignore',
                windowsHide: false,
              },
            )
            return await waitForProcessExit(proc, input.signal)
          })()

      if (interactive.aborted || input.signal?.aborted) {
        return {
          status: 'cancelled',
          targetHost: urls.targetHost,
          returnUrl: validatedReturnUrl,
          importedCookies: 0,
          skippedCookies: 0,
          browser: browser.kind,
        }
      }

      const settleDelayMs = this.deps.settleDelayMs ?? POST_EXIT_SETTLE_DELAY_MS
      if (settleDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, settleDelayMs))
      }
      if (input.signal?.aborted) {
        return {
          status: 'cancelled',
          targetHost: urls.targetHost,
          returnUrl: validatedReturnUrl,
          importedCookies: 0,
          skippedCookies: 0,
          browser: browser.kind,
        }
      }

      const visitedUrls = this.deps.readSessionVisitedUrls
        ? await this.deps.readSessionVisitedUrls(profileDir, handoffStartedAt)
        : (this.deps.launchInteractiveBrowser ? [] : await readChromeSessionVisitedUrls(profileDir, handoffStartedAt))

      const finalTarget = selectPostSessionReturnUrl({
        initialLaunchUrl: validatedLaunchUrl,
        initialReturnUrl: validatedReturnUrl,
        initialTargetHost: urls.targetHost,
        visitedUrls,
        validateUrl: input.validateUrl,
      })

      const primaryIsGoogle = isGoogleAccountPropertyHost(urls.targetHost)
      const primaryIsApple = isAppleAccountPropertyHost(urls.targetHost)

      const visitedHosts: string[] = []
      for (const visited of visitedUrls) {
        const parsed = parseSafeHttpUrl(visited)
        if (!parsed) continue
        const host = parsed.hostname.toLowerCase()
        if (RESTRICTED_IDP_EXACT_HOSTS.has(host)) continue
        if (!primaryIsGoogle && isGoogleAccountPropertyHost(host)) continue
        if (!primaryIsApple && isAppleAccountPropertyHost(host)) continue
        visitedHosts.push(host)
      }

      const effectiveTargetHosts = [...new Set([
        urls.targetHost,
        finalTarget.targetHost,
        ...(input.relatedHosts ?? []).map(host => host.trim().toLowerCase()).filter(Boolean),
        ...collectExtraHostsFromIdpUrl(input.currentUrl),
        ...visitedHosts,
      ])]

      const localStorageOrigins = input.importLocalStorage
        ? [...new Set(
            [finalTarget.returnUrl, validatedReturnUrl, validatedLaunchUrl]
              .map(url => parseSafeHttpUrl(url))
              .filter((parsed): parsed is URL => parsed !== null && !RESTRICTED_IDP_EXACT_HOSTS.has(parsed.hostname.toLowerCase()))
              .map(parsed => parsed.origin),
          )]
        : []

      let rawCookies: CdpCookie[]
      let syncedLocalStorage: ExternalAuthOriginLocalStorage[] = []
      if (this.deps.readProfileCookies) {
        rawCookies = await this.deps.readProfileCookies(browser, profileDir, input.signal)
        if (this.deps.readProfileLocalStorage && localStorageOrigins.length > 0) {
          syncedLocalStorage = await this.deps.readProfileLocalStorage(browser, profileDir, localStorageOrigins, input.signal)
        }
      } else {
        let snapshot: HeadlessAuthProfileSnapshot
        try {
          snapshot = await readProfileAuthDataViaHeadlessBrowser(browser, profileDir, localStorageOrigins, input.signal)
        } catch (firstError) {
          if (input.signal?.aborted) throw firstError
          // Windows profile/SQLite locks can linger briefly right after interactive Chrome exits.
          await new Promise(resolve => setTimeout(resolve, 400))
          if (input.signal?.aborted) throw firstError
          snapshot = await readProfileAuthDataViaHeadlessBrowser(browser, profileDir, localStorageOrigins, input.signal)
        }
        rawCookies = snapshot.cookies
        syncedLocalStorage = snapshot.localStorage
      }

      const scopedCookies = mapCdpCookiesForTarget(rawCookies, effectiveTargetHosts)
      const imported = scopedCookies.length > 0
        ? await input.importCookies(scopedCookies)
        : { imported: 0, skipped: 0 }

      let importedLocalStorage = 0
      if (syncedLocalStorage.length > 0 && input.importLocalStorage) {
        try {
          importedLocalStorage = await input.importLocalStorage(syncedLocalStorage)
        } catch {
          // Best-effort localStorage sync must never fail cookie sync.
        }
      }

      if (imported.imported === 0 && importedLocalStorage === 0) {
        return {
          status: 'no_cookies',
          targetHost: finalTarget.targetHost,
          returnUrl: finalTarget.returnUrl,
          importedCookies: 0,
          skippedCookies: imported.skipped,
          browser: browser.kind,
        }
      }

      return {
        status: 'synced',
        targetHost: finalTarget.targetHost,
        returnUrl: finalTarget.returnUrl,
        importedCookies: imported.imported,
        skippedCookies: imported.skipped,
        browser: browser.kind,
      }
    } finally {
      this.activeHandoff = false
    }
  }
}
