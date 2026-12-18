// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { createDecipheriv, createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Database as SqliteDatabase } from 'better-sqlite3'
import type {
  BrowserAccountInput,
  BrowserImportInspection,
  BrowserImportIssue,
  BrowserImportResult,
  BrowserImportSource,
  BrowserImportStoreStatus,
  BrowserImportStoreSummary,
  BrowserImportedCookieInput,
} from '@shared/browser/browserUserData'
import type { BrowserHistoryEntry } from '@shared/browser/browserLibrary'
import { parseCsvRecords } from '@shared/workspace/parseCsvRecords'
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import { browserAccountOrigin, type BrowserUserDataStore } from './browser-user-data-store'
import { redactSensitiveBrowserText } from '../sandbox/browser/browser-snapshot-redaction'

const execute = promisify(execFile)
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

function decodeBomText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2)).replace(/^\uFEFF/u, '')
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2)).replace(/^\uFEFF/u, '')
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/u, '')
}
const vendors = { chrome: ['Google', 'Chrome'], edge: ['Microsoft', 'Edge'] } as const
type Visit = Pick<BrowserHistoryEntry, 'url' | 'title' | 'visitedAt'>
const historyVisitsQuery = 'SELECT urls.url, urls.title, visits.visit_time AS time FROM visits JOIN urls ON urls.id = visits.url'
const loginDataQuery = 'SELECT origin_url, action_url, username_value, password_value, blacklisted_by_user FROM logins'
const cookiesBaseQuery = 'SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, has_expires FROM cookies'

const DPAPI_PREFIX = Buffer.from('DPAPI', 'ascii')
const V10_PREFIX = Buffer.from('v10', 'ascii')
const V20_PREFIX = Buffer.from('v20', 'ascii')

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return Buffer.alloc(0)
}

function hasPrefix(value: Buffer, prefix: Buffer): boolean {
  return value.length >= prefix.length && value.subarray(0, prefix.length).equals(prefix)
}

function decryptV10(blob: Buffer, masterKey: Buffer): Buffer | null {
  if (blob.length < 31 || !hasPrefix(blob, V10_PREFIX)) return null
  try {
    const iv = blob.subarray(3, 15)
    const ciphertext = blob.subarray(15, blob.length - 16)
    const tag = blob.subarray(blob.length - 16)
    const decipher = createDecipheriv('aes-256-gcm', masterKey, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    return null
  }
}

async function defaultUnwrapDpapiKey(payload: Buffer): Promise<Buffer | null> {
  if (process.platform !== 'win32' || !process.env.SystemRoot || payload.length === 0) return null
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    `$in = [Convert]::FromBase64String('${payload.toString('base64')}')`,
    '$out = [Security.Cryptography.ProtectedData]::Unprotect($in, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    'try { [Console]::Out.Write([Convert]::ToBase64String($out)) }',
    'finally { [Array]::Clear($out, 0, $out.Length) }',
  ].join('\n')
  try {
    const executable = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const { stdout } = await execute(
      executable,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true },
    )
    const trimmed = stdout.trim()
    if (!trimmed) return null
    const key = Buffer.from(trimmed, 'base64')
    if (key.length !== 32) {
      key.fill(0)
      return null
    }
    return key
  } catch {
    return null
  }
}

async function fileStamp(file: string) {
  try {
    const info = await lstat(file, { bigint: true })
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('browser_source_invalid')
    return [info.ino, info.size, info.mtimeNs].join(':')
  } catch (error) { if (object(error).code === 'ENOENT') return null; throw error }
}

function sourceLocked(error: unknown) {
  return error instanceof Error && error.message === 'browser_source_locked'
    || ['EBUSY', 'EPERM', 'EACCES', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_READONLY_ROLLBACK'].includes(String(object(error).code))
}

function addIssue(result: BrowserImportResult, issue: BrowserImportIssue) {
  if (!result.issues.includes(issue)) result.issues.push(issue)
}

interface DiscoveredProfile {
  directory: string
  encryptedKey?: string
  source: BrowserImportSource
}

export class BrowserImportInspector {
  constructor(private readonly local: string | undefined, private readonly temporary: string,
    private readonly unwrapDpapi: (payload: Buffer) => Promise<Buffer | null> = defaultUnwrapDpapiKey) {}

  protected async unwrapMasterKey(encryptedKey: string | undefined): Promise<Buffer | null> {
    if (!encryptedKey) return null
    let raw: Buffer
    try { raw = Buffer.from(encryptedKey, 'base64') } catch { return null }
    if (raw.length <= DPAPI_PREFIX.length || !hasPrefix(raw, DPAPI_PREFIX)) return null
    const unwrapped = await this.unwrapDpapi(raw.subarray(DPAPI_PREFIX.length))
    if (!unwrapped || unwrapped.length !== 32) {
      unwrapped?.fill(0)
      return null
    }
    return unwrapped
  }

  protected async profiles() {
    const profiles = new Map<string, DiscoveredProfile>()
    if (!this.local) return profiles
    for (const browser of ['chrome', 'edge'] as const) {
      try {
        const root = await realpath(path.join(this.local, ...vendors[browser], 'User Data'))
        const state: unknown = JSON.parse(decodeBomText(await readFile(path.join(root, 'Local State'))))
        const cache = object(object(object(state).profile).info_cache)
        const osCrypt = object(object(state).os_crypt)
        const appBound = typeof osCrypt.app_bound_encrypted_key === 'string'
        const encryptedKey = typeof osCrypt.encrypted_key === 'string' && osCrypt.encrypted_key.trim() ? osCrypt.encrypted_key.trim() : undefined
        for (const [folder, item] of Object.entries(cache)) {
          if (!folder || folder === '.' || folder === '..' || /[\\/:]/u.test(folder) || folder.includes('\0')) continue
          try {
            const directory = await realpath(path.join(root, folder))
            if (path.dirname(directory) !== root || !(await stat(directory)).isDirectory()) continue
            // A sharing violation still identifies a source that the user can retry.
            const files = await Promise.all(['History', 'Login Data', 'Network/Cookies'].map(name =>
              stat(path.join(directory, name)).then(value => value.isFile(), sourceLocked)))
            if (!files.some(Boolean)) continue
            const id = browser + ':' + folder, label = object(item).name
            profiles.set(id, {
              directory,
              encryptedKey,
              source: {
                id,
                browser,
                name: typeof label === 'string' && label.trim() ? label : folder,
                history: files[0],
                requiresElevationForAppBound: appBound,
              },
            })
          } catch { /* Other profiles remain available. */ }
        }
      } catch { /* Missing or unreadable vendor profile metadata is isolated. */ }
    }
    return profiles
  }

  async listImportSources() { return [...(await this.profiles()).values()].map(profile => profile.source) }

  protected async withDatabaseCopy<T>(profile: string, file: 'History' | 'Login Data' | 'Network/Cookies', read: (db: SqliteDatabase) => T): Promise<T | null> {
    const directory = path.dirname(path.join(profile, file)), name = path.basename(file)
    try {
      if (await realpath(directory) !== directory) throw new Error('browser_source_invalid')
    } catch (error) { if (object(error).code === 'ENOENT') return null; throw error }
    const files = [name, name + '-wal', name + '-journal']
    const stamps = () => Promise.all(files.map(item => fileStamp(path.join(directory, item))))
    const before = await stamps()
    if (!before[0]) return null
    await mkdir(this.temporary, { recursive: true, mode: 0o700 })
    const scratch = await mkdtemp(path.join(this.temporary, 'browser-import-'))
    try {
      for (const [i, item] of files.entries()) {
        if (!before[i]) continue
        const source = path.join(directory, item)
        try { await copyFile(source, path.join(scratch, item)) }
        catch (error) {
          // A browser checkpoint can retire the WAL between the stat and the copy.
          if (object(error).code === 'ENOENT' && await fileStamp(source) !== before[i]) throw new Error('browser_source_locked')
          throw error
        }
      }
      if (await realpath(directory) !== directory || (await stamps()).some((stamp, i) => stamp !== before[i])) throw new Error('browser_source_locked')
      const { default: Database } = await import('better-sqlite3')
      const db = new Database(path.join(scratch, name), { readonly: true, fileMustExist: true })
      try {
        db.pragma('trusted_schema = OFF')
        return read(db)
      } finally { db.close() }
    } finally { await rm(scratch, { recursive: true, force: true }) }
  }

  protected readPasswordsSnapshot(directory: string, masterKey: Buffer | null, collectPlaintext: boolean) {
    return this.withDatabaseCopy(directory, 'Login Data', db => {
      const accounts: BrowserAccountInput[] = []
      const seen = new Set<string>()
      let importable = 0
      let appBound = 0
      let skipped = 0
      let undecryptableV10 = 0
      for (const raw of db.prepare(loginDataQuery).safeIntegers().iterate()) {
        const row = object(raw)
        const blacklisted = typeof row.blacklisted_by_user === 'bigint' ? row.blacklisted_by_user !== 0n : Boolean(row.blacklisted_by_user)
        if (blacklisted) continue
        const pw = toBuffer(row.password_value)
        if (hasPrefix(pw, V20_PREFIX)) {
          appBound++
          continue
        }
        if (!hasPrefix(pw, V10_PREFIX)) {
          if (pw.length > 0) skipped++
          continue
        }
        if (!masterKey) {
          undecryptableV10++
          skipped++
          continue
        }
        const plain = decryptV10(pw, masterKey)
        if (!plain) {
          skipped++
          continue
        }
        let password = ''
        let validPassword = false
        try {
          const decoded = plain.toString('utf8')
          validPassword = decoded.trim().length > 0 && !decoded.includes('\0')
          if (collectPlaintext && validPassword) password = decoded
        } finally {
          plain.fill(0)
        }
        const username = typeof row.username_value === 'string' ? row.username_value : ''
        const rawOrigin = typeof row.origin_url === 'string' && row.origin_url.trim()
          ? row.origin_url
          : typeof row.action_url === 'string' ? row.action_url : ''
        if (!validPassword || !username.trim() || username.includes('\0')) {
          skipped++
          continue
        }
        let origin: string
        try {
          origin = browserAccountOrigin(rawOrigin)
        } catch {
          skipped++
          continue
        }
        const dedupeKey = `${origin}\0${username}`
        if (seen.has(dedupeKey)) {
          skipped++
          continue
        }
        seen.add(dedupeKey)
        importable++
        if (collectPlaintext) {
          accounts.push({ origin, username, password, site: '', alias: '' })
        }
      }
      return { accounts, importable, appBound, skipped, undecryptableV10 }
    })
  }

  protected readCookiesSnapshot(directory: string, masterKey: Buffer | null, collectPlaintext: boolean) {
    return this.withDatabaseCopy(directory, 'Network/Cookies', db => {
      let metaVersion = 0
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").pluck().get()) {
        const rawVersion: unknown = db.prepare("SELECT value FROM meta WHERE key = 'version'").pluck().get()
        const parsed = typeof rawVersion === 'number' || typeof rawVersion === 'bigint' || typeof rawVersion === 'string' ? Number(rawVersion) : 0
        if (Number.isFinite(parsed) && parsed > 0) metaVersion = parsed
      }
      const columns = db.pragma('table_info(cookies)')
      const hasTopFrameSiteKey = Array.isArray(columns) && columns.some(col => object(col).name === 'top_frame_site_key')
      const query = hasTopFrameSiteKey
        ? `${cookiesBaseQuery} WHERE top_frame_site_key = '' OR top_frame_site_key IS NULL`
        : cookiesBaseQuery
      const nowSeconds = Math.floor(Date.now() / 1000)
      const cookies: BrowserImportedCookieInput[] = []
      let importable = 0
      let appBound = 0
      let skipped = 0
      let undecryptableV10 = 0
      for (const raw of db.prepare(query).safeIntegers().iterate()) {
        const row = object(raw)
        const enc = toBuffer(row.encrypted_value)
        if (hasPrefix(enc, V20_PREFIX)) {
          appBound++
          continue
        }
        const hostKey = typeof row.host_key === 'string' ? row.host_key.trim() : ''
        const name = typeof row.name === 'string' ? row.name : ''
        let cookieValue: string | null = null
        if (hasPrefix(enc, V10_PREFIX)) {
          if (!masterKey) {
            undecryptableV10++
            skipped++
            continue
          }
          const plain = decryptV10(enc, masterKey)
          if (!plain) {
            skipped++
            continue
          }
          try {
            let slice = plain
            if (metaVersion >= 24 && plain.length >= 32) {
              const digest = createHash('sha256').update(hostKey, 'utf8').digest()
              if (plain.subarray(0, 32).equals(digest)) slice = plain.subarray(32)
            }
            cookieValue = slice.toString('utf8')
          } finally {
            plain.fill(0)
          }
        } else if (enc.length === 0 && typeof row.value === 'string' && row.value.length > 0) {
          cookieValue = row.value
        } else {
          if (enc.length > 0 || (typeof row.value === 'string' && row.value.length > 0)) skipped++
          continue
        }
        const hasExpires = typeof row.has_expires === 'bigint' ? row.has_expires !== 0n : Boolean(row.has_expires)
        let expiresAt: number | undefined
        if (hasExpires) {
          if (typeof row.expires_utc !== 'bigint') {
            skipped++
            continue
          }
          const unixSeconds = Math.floor(Number(row.expires_utc / 1000000n - 11644473600n))
          if (!Number.isFinite(unixSeconds) || unixSeconds <= nowSeconds) {
            skipped++
            continue
          }
          expiresAt = unixSeconds
        }
        const cleanHost = hostKey.replace(/^\.+/u, '')
        if (!cleanHost || !name || /[\r\n\0;]/u.test(name) || /[\r\n\0]/u.test(cookieValue)) {
          skipped++
          continue
        }
        const hostPrefix = name.startsWith('__Host-')
        const securePrefix = name.startsWith('__Secure-')
        const rawPath = typeof row.path === 'string' && row.path ? row.path : '/'
        if (hostPrefix && (hostKey.startsWith('.') || rawPath !== '/')) {
          skipped++
          continue
        }
        const normalizedPath = hostPrefix ? '/' : (rawPath.startsWith('/') ? rawPath : '/')
        const isSecure = typeof row.is_secure === 'bigint' ? row.is_secure !== 0n : Boolean(row.is_secure)
        const secure = isSecure || hostPrefix || securePrefix
        const sameSite = typeof row.samesite === 'bigint' ? Number(row.samesite) : typeof row.samesite === 'number' ? row.samesite : -1
        if (sameSite === 0 && !secure) {
          skipped++
          continue
        }
        try {
          const parsed = new URL(`${secure ? 'https' : 'http'}://${cleanHost}${normalizedPath}`)
          if (parsed.username || parsed.password) {
            skipped++
            continue
          }
        } catch {
          skipped++
          continue
        }
        importable++
        if (collectPlaintext) {
          cookies.push({
            hostKey,
            name,
            value: cookieValue,
            path: normalizedPath,
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            secure,
            httpOnly: typeof row.is_httponly === 'bigint' ? row.is_httponly !== 0n : Boolean(row.is_httponly),
            sameSite,
          })
        }
      }
      return { cookies, importable, appBound, skipped, undecryptableV10 }
    })
  }

  private async inspectPasswords(directory: string, masterKey: Buffer | null): Promise<BrowserImportStoreSummary> {
    try {
      const snapshot = await this.readPasswordsSnapshot(directory, masterKey, false)
      if (!snapshot) return { status: 'missing', importable: 0, appBound: 0 }
      return { status: 'ready', importable: snapshot.importable, appBound: snapshot.appBound }
    } catch (error) {
      return { status: sourceLocked(error) ? 'locked' : 'unreadable', importable: 0, appBound: 0 }
    }
  }

  private async inspectCookies(directory: string, masterKey: Buffer | null): Promise<BrowserImportStoreSummary> {
    try {
      const snapshot = await this.readCookiesSnapshot(directory, masterKey, false)
      if (!snapshot) return { status: 'missing', importable: 0, appBound: 0 }
      return { status: 'ready', importable: snapshot.importable, appBound: snapshot.appBound }
    } catch (error) {
      return { status: sourceLocked(error) ? 'locked' : 'unreadable', importable: 0, appBound: 0 }
    }
  }

  private async inspectHistory(directory: string): Promise<{ status: BrowserImportStoreStatus; records: number }> {
    try {
      const count = await this.withDatabaseCopy(directory, 'History', db => {
        const total: unknown = db.prepare(`SELECT count(*) FROM (${historyVisitsQuery})`).pluck().get()
        if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) throw new Error('browser_source_invalid')
        return total
      })
      return count === null ? { status: 'missing', records: 0 } : { status: 'ready', records: count }
    } catch (error) {
      return { status: sourceLocked(error) ? 'locked' : 'unreadable', records: 0 }
    }
  }

  async inspectImportSource(sourceId: string): Promise<BrowserImportInspection> {
    const profile = (await this.profiles()).get(sourceId)
    if (!profile) throw new Error('browser_import_source_missing')
    const masterKey = await this.unwrapMasterKey(profile.encryptedKey)
    try {
      const [passwords, cookies, history] = await Promise.all([
        this.inspectPasswords(profile.directory, masterKey),
        this.inspectCookies(profile.directory, masterKey),
        this.inspectHistory(profile.directory),
      ])
      return { passwords, cookies, history }
    } finally {
      masterKey?.fill(0)
    }
  }

}

export class BrowserDataImporter extends BrowserImportInspector {
  constructor(
    local: string | undefined,
    temporary: string,
    private readonly data: BrowserUserDataStore,
    private readonly mergeHistory: (rows: Visit[]) => number,
    private readonly pickCsv: () => Promise<string | undefined>,
    private readonly saveCookies: (cookies: readonly BrowserImportedCookieInput[]) => Promise<{ imported: number; skipped: number }> = async () => ({ imported: 0, skipped: 0 }),
    unwrapDpapi: (payload: Buffer) => Promise<Buffer | null> = defaultUnwrapDpapiKey,
  ) { super(local, temporary, unwrapDpapi) }

  private async importProfilePasswords(directory: string, masterKey: Buffer | null, result: BrowserImportResult) {
    const snapshot = await this.readPasswordsSnapshot(directory, masterKey, true)
    if (!snapshot) throw new Error('browser_import_source_missing')
    if (snapshot.appBound > 0) (result.appBoundSkipped ??= {}).passwords = snapshot.appBound
    if (snapshot.undecryptableV10 > 0) addIssue(result, 'browser_profile_credentials_unavailable')
    result.skipped += snapshot.skipped
    if (snapshot.accounts.length > 0) {
      const saved = await this.data.importAccounts(snapshot.accounts)
      result.passwords += saved.count
      result.skipped += saved.skipped
    }
  }

  private async importProfileCookies(directory: string, masterKey: Buffer | null, result: BrowserImportResult) {
    const snapshot = await this.readCookiesSnapshot(directory, masterKey, true)
    if (!snapshot) throw new Error('browser_import_source_missing')
    if (snapshot.appBound > 0) (result.appBoundSkipped ??= {}).cookies = snapshot.appBound
    if (snapshot.undecryptableV10 > 0) addIssue(result, 'browser_profile_credentials_unavailable')
    result.skipped += snapshot.skipped
    if (snapshot.cookies.length > 0) {
      const saved = await this.saveCookies(snapshot.cookies)
      result.cookies += saved.imported
      result.skipped += saved.skipped
    }
  }

  private async importHistory(directory: string, result: BrowserImportResult) {
    const rows = await this.withDatabaseCopy(directory, 'History', db => {
      const visits: Visit[] = []
      for (const raw of db.prepare(historyVisitsQuery).safeIntegers().iterate()) {
        const value = object(raw), url = projectWebSourceUrl(value.url)
        const visitedAt = typeof value.time === 'bigint' ? Number(value.time / 1000n - 11644473600000n) : NaN
        if (!url || !Number.isFinite(new Date(visitedAt).getTime())) { result.skipped++; continue }
        const title = typeof value.title === 'string' && value.title !== value.url ? redactSensitiveBrowserText(value.title).text : url
        visits.push({ url, title, visitedAt })
      }
      return visits
    })
    if (!rows) throw new Error('browser_import_source_missing')
    result.history = this.mergeHistory(rows)
    result.skipped += rows.length - result.history
  }

  async importBrowserData(payload: unknown): Promise<BrowserImportResult | null> {
    const input = object(payload)
    const cookiesFlag = input.cookies === null ? undefined : input.cookies
    if (typeof input.sourceId !== 'string' || typeof input.passwords !== 'boolean' || typeof input.history !== 'boolean'
      || cookiesFlag !== undefined && typeof cookiesFlag !== 'boolean'
      || !input.passwords && !input.history && !cookiesFlag || (input.history || cookiesFlag) && input.sourceId === 'csv') throw new Error('browser_import_invalid')
    const profile = input.sourceId === 'csv' ? undefined : (await this.profiles()).get(input.sourceId)
    if (input.sourceId !== 'csv' && !profile) throw new Error('browser_import_source_missing')
    const result: BrowserImportResult = { passwords: 0, cookies: 0, history: 0, skipped: 0, issues: [] }
    if (profile && (input.passwords || cookiesFlag)) {
      const masterKey = await this.unwrapMasterKey(profile.encryptedKey)
      try {
        if (input.passwords) {
          try { await this.importProfilePasswords(profile.directory, masterKey, result) }
          catch (error) {
            const locked = sourceLocked(error)
            ;(result.appBoundSkipped ??= {}).passwords = locked ? 'browser_source_locked' : 'browser_source_unreadable'
            addIssue(result, locked ? 'browser_source_locked' : 'browser_passwords_import_failed')
          }
        }
        if (cookiesFlag) {
          try { await this.importProfileCookies(profile.directory, masterKey, result) }
          catch (error) {
            const locked = sourceLocked(error)
            ;(result.appBoundSkipped ??= {}).cookies = locked ? 'browser_source_locked' : 'browser_source_unreadable'
            addIssue(result, locked ? 'browser_source_locked' : 'browser_cookies_import_failed')
          }
        }
      } finally {
        masterKey?.fill(0)
      }
    }
    if (input.passwords && !profile) {
      const file = await this.pickCsv()
      if (!file) return null
      try {
        const csv = decodeBomText(await readFile(file))
        const [header = [], ...rows] = parseCsvRecords(csv, () => { result.skipped++ })
        const names = header.map(name => name.trim().toLowerCase())
        const [url, username, password, site] = ['url', 'username', 'password', 'name'].map(name => names.indexOf(name))
        if (url < 0 || username < 0 || password < 0) throw new Error('browser_csv_headers_invalid')
        const saved = await this.data.importAccounts(rows.flatMap(cells => {
          if (cells.length !== header.length) { result.skipped++; return [] }
          return [{ origin: cells[url], username: cells[username], password: cells[password], site: cells[site] ?? '', alias: '' }]
        }))
        result.passwords = saved.count
        result.skipped += saved.skipped
      } catch { addIssue(result, 'browser_csv_import_failed') }
    }
    if (input.history && profile) {
      try { await this.importHistory(profile.directory, result) }
      catch (error) {
        addIssue(result, sourceLocked(error) ? 'browser_source_locked' : 'browser_history_import_failed')
      }
    }
    return result
  }
}
