// SPDX-License-Identifier: MPL-2.0
import { readDraft, readBatch } from './proposal-draft'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  HbsAssistantEmailAccountPublic,
  HbsAssistantEmailDecisionMode,
  HbsAssistantEmailPreset,
  HbsAssistantGithubAccountPublic,
  HbsAssistantWorkAccountsSnapshot,
  HbsAssistantWorkDecisionMode,
  HbsAssistantWorkProposal,
} from '@hongbaoshu/frontend-api/plugin'
import {
  assertOwnerSecretStoreEncrypted,
  readOwnerOnlySecretStoreDocument,
  updateOwnerOnlySecretStoreDocument,
} from '../persistence/owner-only-secret-store'
import { record, required } from './secretary-store'

const SECRET_BUCKET_KEY = 'secretaryWorkAccounts'
const CONTROL_CHAR_RE = /[\0-\x08\x0B\x0C\x0E-\x1F\x7F]/u
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u

export const EMAIL_PROVIDER_PRESETS: Readonly<Record<Exclude<HbsAssistantEmailPreset, 'custom'>, {
  readonly imapHost: string
  readonly imapPort: number
  readonly imapTls: boolean
  readonly smtpHost: string
  readonly smtpPort: number
  readonly smtpTls: boolean
}>> = Object.freeze({
  gmail: { imapHost: 'imap.gmail.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.gmail.com', smtpPort: 465, smtpTls: true },
  outlook: { imapHost: 'outlook.office365.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.office365.com', smtpPort: 587, smtpTls: false },
  qq: { imapHost: 'imap.qq.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.qq.com', smtpPort: 465, smtpTls: true },
  '163': { imapHost: 'imap.163.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.163.com', smtpPort: 465, smtpTls: true },
  feishu: { imapHost: 'imap.feishu.cn', imapPort: 993, imapTls: true, smtpHost: 'smtp.feishu.cn', smtpPort: 465, smtpTls: true },
  exmail_qq: { imapHost: 'imap.exmail.qq.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.exmail.qq.com', smtpPort: 465, smtpTls: true },
})

export interface StoredGithubWorkAccount {
  enabled: boolean
  apiBaseUrl: string
  accountLogin: string
  repos: string[]
  pollIntervalSec: number
  decisionMode: HbsAssistantWorkDecisionMode
  instructions: string
  lastCheckedAt: number | null
  lastError: string | null
}

export interface StoredEmailWorkAccount {
  id: string
  label: string
  authType: 'password' | 'oauth2'
  enabled: boolean
  preset: HbsAssistantEmailPreset
  emailAddress: string
  displayName: string
  username: string
  imapHost: string
  imapPort: number
  imapTls: boolean
  smtpHost: string
  smtpPort: number
  smtpTls: boolean
  pollIntervalSec: number
  decisionMode: HbsAssistantEmailDecisionMode
  allowDirectSend: boolean
  instructions: string
  lastCheckedAt: number | null
  lastError: string | null
}

interface StoredWorkSecrets {
  githubTokenOrigin?: string
  githubToken?: string
  emailPassword?: string
  emailPasswords?: Record<string, string>
}

export const PRIMARY_EMAIL_ACCOUNT_ID = 'primary' as const

const defaultGithubAccount: StoredGithubWorkAccount = {
  enabled: false,
  apiBaseUrl: 'https://api.github.com',
  accountLogin: '',
  repos: [],
  pollIntervalSec: 120,
  decisionMode: 'confirm',
  instructions: '',
  lastCheckedAt: null,
  lastError: null,
}

const defaultEmailAccount: StoredEmailWorkAccount = {
  id: PRIMARY_EMAIL_ACCOUNT_ID,
  label: '',
  authType: 'password',
  enabled: false,
  preset: 'gmail',
  emailAddress: '',
  displayName: '',
  username: '',
  imapHost: EMAIL_PROVIDER_PRESETS.gmail.imapHost,
  imapPort: EMAIL_PROVIDER_PRESETS.gmail.imapPort,
  imapTls: EMAIL_PROVIDER_PRESETS.gmail.imapTls,
  smtpHost: EMAIL_PROVIDER_PRESETS.gmail.smtpHost,
  smtpPort: EMAIL_PROVIDER_PRESETS.gmail.smtpPort,
  smtpTls: EMAIL_PROVIDER_PRESETS.gmail.smtpTls,
  pollIntervalSec: 60,
  decisionMode: 'confirm',
  allowDirectSend: true,
  instructions: '',
  lastCheckedAt: null,
  lastError: null,
}

function readWorkSecrets(): StoredWorkSecrets {
  const doc = readOwnerOnlySecretStoreDocument()
  const raw = doc[SECRET_BUCKET_KEY]
  if (!record(raw)) return {}
  const emailPasswords: Record<string, string> = {}
  if (record(raw.emailPasswords)) {
    for (const [key, value] of Object.entries(raw.emailPasswords)) {
      if (typeof value === 'string' && value) emailPasswords[key] = value
    }
  }
  return {
    ...(typeof raw.githubTokenOrigin === 'string' ? {githubTokenOrigin:raw.githubTokenOrigin} : {}),
    ...(typeof raw.githubToken === 'string' && raw.githubToken ? { githubToken: raw.githubToken } : {}),
    ...(typeof raw.emailPassword === 'string' && raw.emailPassword ? { emailPassword: raw.emailPassword } : {}),
    ...(Object.keys(emailPasswords).length ? { emailPasswords } : {}),
  }
}

export function readGithubWorkToken(apiBaseUrl?:string): string | null {
  const secrets=readWorkSecrets()
  if (apiBaseUrl && secrets.githubTokenOrigin && secrets.githubTokenOrigin !== new URL(apiBaseUrl).origin) return null
  return secrets.githubToken ?? null
}

export function readAllEmailWorkPasswords(): Record<string, string> {
  const secrets = readWorkSecrets()
  const out: Record<string, string> = { ...(secrets.emailPasswords ?? {}) }
  if (secrets.emailPassword && !out[PRIMARY_EMAIL_ACCOUNT_ID]) {
    out[PRIMARY_EMAIL_ACCOUNT_ID] = secrets.emailPassword
  }
  return out
}

export function readEmailWorkPassword(accountId: string = PRIMARY_EMAIL_ACCOUNT_ID): string | null {
  return readAllEmailWorkPasswords()[accountId] ?? null
}

function saveWorkAccountSecret(slot: 'githubToken' | 'emailPassword', value: string | null, origin?:string): void {
  if (value !== null) {
    const trimmed = value.trim()
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) throw new Error('凭据格式无效。')
    value = trimmed
  }
  assertOwnerSecretStoreEncrypted()
  updateOwnerOnlySecretStoreDocument((current) => {
    const prior = record(current[SECRET_BUCKET_KEY]) ? { ...current[SECRET_BUCKET_KEY] } : {}
    if (slot === 'githubToken') { if (origin && value) prior.githubTokenOrigin=origin; else delete prior.githubTokenOrigin }
    if (value === null) delete prior[slot]
    else prior[slot] = value
    return {
      ...current,
      [SECRET_BUCKET_KEY]: prior,
    }
  })
}

export function saveEmailWorkPassword(accountId: string, value: string | null): void {
  const safeId = accountId.trim() || PRIMARY_EMAIL_ACCOUNT_ID
  if (value !== null) {
    const trimmed = value.trim()
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) throw new Error('凭据格式无效。')
    value = trimmed
  }
  assertOwnerSecretStoreEncrypted()
  updateOwnerOnlySecretStoreDocument((current) => {
    const prior = record(current[SECRET_BUCKET_KEY]) ? { ...current[SECRET_BUCKET_KEY] } : {}
    const passwords: Record<string, string> = {}
    if (record(prior.emailPasswords)) {
      for (const [key, item] of Object.entries(prior.emailPasswords)) {
        if (typeof item === 'string' && item) passwords[key] = item
      }
    }
    if (typeof prior.emailPassword === 'string' && prior.emailPassword && !passwords[PRIMARY_EMAIL_ACCOUNT_ID]) {
      passwords[PRIMARY_EMAIL_ACCOUNT_ID] = prior.emailPassword
    }
    if (value === null) delete passwords[safeId]
    else passwords[safeId] = value
    if (safeId === PRIMARY_EMAIL_ACCOUNT_ID) delete prior.emailPassword
    if (Object.keys(passwords).length) prior.emailPasswords = passwords
    else delete prior.emailPasswords
    return {
      ...current,
      [SECRET_BUCKET_KEY]: prior,
    }
  })
}

export function parseDecisionMode(value: unknown, fallback: HbsAssistantWorkDecisionMode): HbsAssistantWorkDecisionMode {
  if (value === undefined) return fallback
  if (value !== 'confirm' && value !== 'autonomous') throw new Error('无效的决策方式，仅支持 confirm 或 autonomous。')
  return value
}

export function parseEmailDecisionMode(value: unknown, fallback: HbsAssistantEmailDecisionMode): HbsAssistantEmailDecisionMode {
  if (value === undefined) return fallback
  if (value !== 'read_only' && value !== 'confirm' && value !== 'autonomous') {
    throw new Error('无效的邮箱权限档位，仅支持 read_only、confirm 或 autonomous。')
  }
  return value
}

export function normalizeRepoList(value: unknown): string[] {
  const items = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\r\n,;]+/u)
      : null
  if (!items) throw new Error('仓库列表格式无效。')
  const normalized = new Set<string>()
  for (const raw of items) {
    if (typeof raw !== 'string') throw new Error('仓库名称须为文本。')
    const cleaned = raw.trim().replace(/^https?:\/\/github\.com\//iu, '').replace(/\.git$/iu, '').replace(/^\/+|\/+$/gu, '')
    if (!cleaned) continue
    const parts = cleaned.split('/')
    const slug = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : cleaned
    if (!REPO_SLUG_RE.test(slug) || slug.includes('..')) throw new Error(`仓库标识无效：${cleaned}（请使用 owner/repo 格式）`)
    normalized.add(slug)
  }
  return [...normalized]
}

export function normalizeGithubApiUrl(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback
  if (typeof raw !== 'string' || !raw.trim()) return 'https://api.github.com'
  let parsed: URL
  try { parsed = new URL(raw.trim()) } catch { throw new Error('GitHub API 地址无效。') }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('GitHub API 地址必须使用不带内联凭据的 HTTPS URL。')
  }
  return parsed.href.replace(/\/+$/u, '')
}

export function normalizePort(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === '') return fallback
  const port = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${label}端口无效（1–65535）。`)
  return port
}

export function normalizeHost(value: unknown, fallback: string, label: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new Error(`${label}地址无效。`)
  const host = value.trim()
  if (host && (CONTROL_CHAR_RE.test(host) || /[\s/@:]/u.test(host))) throw new Error(`${label}主机名格式无效。`)
  return host
}

function normalizePollInterval(value: unknown, fallback: number, minSec = 30): number {
  if (value === undefined || value === '') return fallback
  const sec = typeof value === 'number' ? Math.round(value) : Math.round(Number(value))
  if (!Number.isFinite(sec) || sec < minSec) throw new Error(`检查间隔不能低于 ${minSec} 秒。`)
  return sec
}

export function readStoredGithubAccount(db: Database.Database): StoredGithubWorkAccount {
  const row = db.prepare("SELECT document FROM secretary_work_accounts WHERE kind='github'").get() as { document: string } | undefined
  if (!row) return { ...defaultGithubAccount }
  try {
    const parsed: unknown = JSON.parse(row.document)
    if (!record(parsed)) return { ...defaultGithubAccount }
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : false,
      apiBaseUrl: typeof parsed.apiBaseUrl === 'string' && parsed.apiBaseUrl ? parsed.apiBaseUrl : defaultGithubAccount.apiBaseUrl,
      accountLogin: typeof parsed.accountLogin === 'string' ? parsed.accountLogin : '',
      repos: Array.isArray(parsed.repos) ? parsed.repos.filter((item): item is string => typeof item === 'string' && REPO_SLUG_RE.test(item)) : [],
      pollIntervalSec: typeof parsed.pollIntervalSec === 'number' && parsed.pollIntervalSec >= 30 ? parsed.pollIntervalSec : defaultGithubAccount.pollIntervalSec,
      decisionMode: parsed.decisionMode === 'autonomous' ? 'autonomous' : 'confirm',
      instructions: typeof parsed.instructions === 'string' ? parsed.instructions : '',
      lastCheckedAt: typeof parsed.lastCheckedAt === 'number' ? parsed.lastCheckedAt : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
    }
  } catch {
    return { ...defaultGithubAccount }
  }
}

function normalizeStoredEmailAccountRecord(parsed: Record<string, unknown>, fallbackId: string): StoredEmailWorkAccount {
  const preset: HbsAssistantEmailPreset = parsed.preset === 'gmail' || parsed.preset === 'outlook' || parsed.preset === 'qq'
    || parsed.preset === '163' || parsed.preset === 'feishu' || parsed.preset === 'exmail_qq' || parsed.preset === 'custom'
    ? parsed.preset
    : 'gmail'
  const decisionMode: HbsAssistantEmailDecisionMode = parsed.decisionMode === 'read_only'
    ? 'read_only'
    : parsed.decisionMode === 'autonomous'
      ? 'autonomous'
      : 'confirm'
  const id = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : fallbackId
  return {
    id,
    label: typeof parsed.label === 'string' ? parsed.label.trim().slice(0, 40) : '',
    enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : false,
    preset,
    authType: parsed.authType === 'oauth2' ? 'oauth2' : 'password',
    emailAddress: typeof parsed.emailAddress === 'string' ? parsed.emailAddress : '',
    displayName: typeof parsed.displayName === 'string' ? parsed.displayName : '',
    username: typeof parsed.username === 'string' ? parsed.username : '',
    imapHost: typeof parsed.imapHost === 'string' ? parsed.imapHost : defaultEmailAccount.imapHost,
    imapPort: typeof parsed.imapPort === 'number' ? parsed.imapPort : defaultEmailAccount.imapPort,
    imapTls: typeof parsed.imapTls === 'boolean' ? parsed.imapTls : true,
    smtpHost: typeof parsed.smtpHost === 'string' ? parsed.smtpHost : defaultEmailAccount.smtpHost,
    smtpPort: typeof parsed.smtpPort === 'number' ? parsed.smtpPort : defaultEmailAccount.smtpPort,
    smtpTls: typeof parsed.smtpTls === 'boolean' ? parsed.smtpTls : true,
    pollIntervalSec: typeof parsed.pollIntervalSec === 'number' && parsed.pollIntervalSec >= 30 ? parsed.pollIntervalSec : defaultEmailAccount.pollIntervalSec,
    decisionMode,
    allowDirectSend: typeof parsed.allowDirectSend === 'boolean' ? parsed.allowDirectSend : true,
    instructions: typeof parsed.instructions === 'string' ? parsed.instructions : '',
    lastCheckedAt: typeof parsed.lastCheckedAt === 'number' ? parsed.lastCheckedAt : null,
    lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
  }
}

function writeStoredEmailAccounts(db: Database.Database, accounts: readonly StoredEmailWorkAccount[]): void {
  const primary = accounts[0]
  const payload = primary
    ? { ...primary, version: 2, accounts }
    : { ...defaultEmailAccount, version: 2, accounts: [] }
  db.prepare("INSERT OR REPLACE INTO secretary_work_accounts(kind, document) VALUES('email', ?)").run(JSON.stringify(payload))
}

export function readStoredEmailAccounts(db: Database.Database): StoredEmailWorkAccount[] {
  const row = db.prepare("SELECT document FROM secretary_work_accounts WHERE kind='email'").get() as { document: string } | undefined
  if (!row) return []
  try {
    const parsed: unknown = JSON.parse(row.document)
    if (!record(parsed)) return []
    if (Array.isArray(parsed.accounts)) {
      const seen = new Set<string>()
      const accounts: StoredEmailWorkAccount[] = []
      for (let i = 0; i < parsed.accounts.length; i++) {
        const entry = parsed.accounts[i]
        if (!record(entry)) continue
        const normalized = normalizeStoredEmailAccountRecord(entry, i === 0 ? PRIMARY_EMAIL_ACCOUNT_ID : `mail-${i + 1}`)
        if (seen.has(normalized.id)) continue
        seen.add(normalized.id)
        accounts.push(normalized)
      }
      return accounts
    }
    const legacy = normalizeStoredEmailAccountRecord(parsed, PRIMARY_EMAIL_ACCOUNT_ID)
    const configured = Boolean(
      legacy.emailAddress || legacy.enabled || legacy.authType === 'oauth2' || legacy.lastCheckedAt !== null || readEmailWorkPassword(PRIMARY_EMAIL_ACCOUNT_ID),
    )
    return configured ? [legacy] : []
  } catch {
    return []
  }
}

export function readStoredEmailAccount(db: Database.Database, accountId?: string): StoredEmailWorkAccount {
  const accounts = readStoredEmailAccounts(db)
  if (accountId !== undefined) {
    const found = accounts.find(item => item.id === accountId)
    return found ?? { ...defaultEmailAccount, id: accountId.trim() || PRIMARY_EMAIL_ACCOUNT_ID }
  }
  return accounts.find(item => item.enabled) ?? accounts[0] ?? { ...defaultEmailAccount }
}

export function updateStoredGithubAccount(db: Database.Database, input: Record<string, unknown>): StoredGithubWorkAccount {
  const current = readStoredGithubAccount(db)
  const apiBaseUrl = normalizeGithubApiUrl(input.apiBaseUrl, current.apiBaseUrl)
  if (new URL(apiBaseUrl).origin !== new URL(current.apiBaseUrl).origin && readGithubWorkToken() && !input.token && input.clearToken !== true) throw new Error('更换 GitHub 主机时请重新连接该主机的账号。')
  if (input.clearToken === true) saveWorkAccountSecret('githubToken', null)
  else if (typeof input.token === 'string' && input.token.trim()) saveWorkAccountSecret('githubToken', input.token,new URL(apiBaseUrl).origin)
  const next: StoredGithubWorkAccount = {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
    apiBaseUrl,
    accountLogin: typeof input.accountLogin === 'string' ? input.accountLogin.trim() : input.clearToken === true ? '' : current.accountLogin,
    repos: input.repos !== undefined ? normalizeRepoList(input.repos) : current.repos,
    pollIntervalSec: normalizePollInterval(input.pollIntervalSec, current.pollIntervalSec, 30),
    decisionMode: parseDecisionMode(input.decisionMode, current.decisionMode),
    instructions: typeof input.instructions === 'string' ? input.instructions.trim() : current.instructions,
    lastCheckedAt: current.lastCheckedAt,
    lastError: null,
  }
  if (next.enabled && !readGithubWorkToken(next.apiBaseUrl)) {
    throw new Error('启用 GitHub 动态巡检前请先填写专属账号 Token。')
  }
  db.prepare("INSERT OR REPLACE INTO secretary_work_accounts(kind, document) VALUES('github', ?)").run(JSON.stringify(next))
  return next
}

export function updateStoredEmailAccount(db: Database.Database, input: Record<string, unknown>): StoredEmailWorkAccount {
  const accounts = readStoredEmailAccounts(db)
  const rawEmail = typeof input.emailAddress === 'string' ? input.emailAddress.trim() : undefined
  const requestedId = typeof input.accountId === 'string' && input.accountId.trim()
    ? input.accountId.trim()
    : typeof input.id === 'string' && input.id.trim()
      ? input.id.trim()
      : undefined
  const existingByEmail = rawEmail
    ? accounts.find(item => item.emailAddress && item.emailAddress.toLowerCase() === rawEmail.toLowerCase())
    : undefined
  const targetId = requestedId ?? existingByEmail?.id ?? accounts[0]?.id ?? PRIMARY_EMAIL_ACCOUNT_ID
  const existingIndex = accounts.findIndex(item => item.id === targetId)
  const current = existingIndex >= 0 ? accounts[existingIndex]! : { ...defaultEmailAccount, id: targetId }

  if (input.clearPassword === true) saveEmailWorkPassword(targetId, null)
  else if (typeof input.password === 'string' && input.password.trim()) saveEmailWorkPassword(targetId, input.password)
  const presetInput = input.preset
  if (presetInput !== undefined && presetInput !== 'gmail' && presetInput !== 'outlook' && presetInput !== 'qq'
      && presetInput !== '163' && presetInput !== 'feishu' && presetInput !== 'exmail_qq' && presetInput !== 'custom') {
    throw new Error('无效的邮箱服务商预设。')
  }
  const preset: HbsAssistantEmailPreset = (presetInput as HbsAssistantEmailPreset | undefined) ?? current.preset
  const defaults = preset !== 'custom' ? EMAIL_PROVIDER_PRESETS[preset] : undefined
  const emailAddress = rawEmail !== undefined ? rawEmail : current.emailAddress
  if (emailAddress && (CONTROL_CHAR_RE.test(emailAddress) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(emailAddress))) {
    throw new Error('请输入有效的邮箱地址。')
  }
  if (emailAddress && accounts.some(item => item.id !== targetId && item.emailAddress.toLowerCase() === emailAddress.toLowerCase())) {
    throw new Error('该邮箱地址已存在，请直接编辑对应邮箱账号。')
  }
  const decisionMode = parseEmailDecisionMode(input.decisionMode, current.decisionMode)
  const next: StoredEmailWorkAccount = {
    id: targetId,
    label: typeof input.label === 'string' ? input.label.trim().slice(0, 40) : current.label,
    authType: input.authType === 'oauth2' ? 'oauth2' : input.password || input.clearPassword || input.authType === 'password' ? 'password' : current.authType,
    enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
    preset,
    emailAddress,
    displayName: typeof input.displayName === 'string' ? input.displayName.trim() : current.displayName,
    username: typeof input.username === 'string' ? input.username.trim() : current.username,
    imapHost: normalizeHost(input.imapHost ?? defaults?.imapHost, current.imapHost, 'IMAP '),
    imapPort: normalizePort(input.imapPort ?? defaults?.imapPort, current.imapPort, 'IMAP '),
    imapTls: typeof input.imapTls === 'boolean' ? input.imapTls : (defaults?.imapTls ?? current.imapTls),
    smtpHost: normalizeHost(input.smtpHost ?? defaults?.smtpHost, current.smtpHost, 'SMTP '),
    smtpPort: normalizePort(input.smtpPort ?? defaults?.smtpPort, current.smtpPort, 'SMTP '),
    smtpTls: typeof input.smtpTls === 'boolean' ? input.smtpTls : (defaults?.smtpTls ?? current.smtpTls),
    pollIntervalSec: normalizePollInterval(input.pollIntervalSec, current.pollIntervalSec, 30),
    decisionMode,
    allowDirectSend: typeof input.allowDirectSend === 'boolean' ? input.allowDirectSend : current.allowDirectSend,
    instructions: typeof input.instructions === 'string' ? input.instructions.trim() : current.instructions,
    lastCheckedAt: current.lastCheckedAt,
    lastError: null,
  }
  if (next.enabled) {
    if (!next.emailAddress || !next.imapHost || (next.decisionMode !== 'read_only' && !next.smtpHost)) {
      throw new Error('启用工作邮箱前请填写完整的邮箱地址与服务器配置。')
    }
    if (next.authType === 'password' && !readEmailWorkPassword(targetId)) {
      throw new Error('启用工作邮箱前请先填写邮箱授权码或应用专用密码。')
    }
  }
  const updated = existingIndex >= 0
    ? accounts.map((item, idx) => (idx === existingIndex ? next : item))
    : [...accounts, next]
  writeStoredEmailAccounts(db, updated)
  return next
}

export function deleteStoredEmailAccount(db: Database.Database, accountId: string): StoredEmailWorkAccount | null {
  const safeId = required(accountId)
  const accounts = readStoredEmailAccounts(db)
  const target = accounts.find(item => item.id === safeId) ?? null
  if (!target) return null
  const remaining = accounts.filter(item => item.id !== safeId)
  writeStoredEmailAccounts(db, remaining)
  saveEmailWorkPassword(safeId, null)
  db.prepare('DELETE FROM secretary_work_cursors WHERE scope=?').run(`email:inbox:${safeId}`)
  if (safeId === PRIMARY_EMAIL_ACCOUNT_ID) {
    db.prepare('DELETE FROM secretary_work_cursors WHERE scope=?').run('email:inbox')
  }
  return target
}

export function patchEmailAccountRuntimeStatus(
  db: Database.Database,
  accountId: string,
  patch: { lastCheckedAt?: number; lastError?: string | null },
): void {
  const accounts = readStoredEmailAccounts(db)
  const idx = accounts.findIndex(item => item.id === accountId)
  if (idx < 0) return
  const current = accounts[idx]!
  const next: StoredEmailWorkAccount = {
    ...current,
    ...(patch.lastCheckedAt !== undefined ? { lastCheckedAt: patch.lastCheckedAt } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
  }
  const updated = accounts.map((item, i) => (i === idx ? next : item))
  writeStoredEmailAccounts(db, updated)
}

export function patchWorkAccountRuntimeStatus(
  db: Database.Database,
  kind: 'github' | 'email',
  patch: { lastCheckedAt?: number; lastError?: string | null; accountLogin?: string },
  accountId?: string,
): void {
  if (kind === 'github') {
    const current = readStoredGithubAccount(db)
    const next: StoredGithubWorkAccount = {
      ...current,
      ...(patch.lastCheckedAt !== undefined ? { lastCheckedAt: patch.lastCheckedAt } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      ...(patch.accountLogin !== undefined ? { accountLogin: patch.accountLogin } : {}),
    }
    db.prepare("INSERT OR REPLACE INTO secretary_work_accounts(kind, document) VALUES('github', ?)").run(JSON.stringify(next))
  } else {
    const targetId = accountId ?? readStoredEmailAccount(db).id
    patchEmailAccountRuntimeStatus(db, targetId, patch)
  }
}

function toPublicEmailAccount(
  email: StoredEmailWorkAccount,
  passwords: Readonly<Record<string, string>>,
  idleConnected: boolean,
): HbsAssistantEmailAccountPublic {
  return {
    id: email.id,
    label: email.label,
    enabled: email.enabled,
    authType: email.authType,
    hasPassword: Boolean(passwords[email.id]),
    preset: email.preset,
    emailAddress: email.emailAddress,
    displayName: email.displayName,
    username: email.username,
    imapHost: email.imapHost,
    imapPort: email.imapPort,
    imapTls: email.imapTls,
    smtpHost: email.smtpHost,
    smtpPort: email.smtpPort,
    smtpTls: email.smtpTls,
    pollIntervalSec: email.pollIntervalSec,
    decisionMode: email.decisionMode,
    allowDirectSend: email.allowDirectSend,
    instructions: email.instructions,
    idleConnected,
    lastCheckedAt: email.lastCheckedAt,
    lastError: email.lastError,
  }
}

export function projectWorkAccountsSnapshot(
  db: Database.Database,
  options: {
    emailIdleConnected?: boolean
    emailIdleAccountIds?: ReadonlySet<string>
    oauthClients: HbsAssistantWorkAccountsSnapshot['oauthClients']
  },
): HbsAssistantWorkAccountsSnapshot {
  const secrets = readWorkSecrets()
  const passwords = readAllEmailWorkPasswords()
  const github = readStoredGithubAccount(db)
  const storedEmails = readStoredEmailAccounts(db)
  const pendingCount = Number(
    db.prepare("SELECT COUNT(*) FROM secretary_work_proposals WHERE status='pending'").pluck().get() ?? 0,
  )
  const githubPublic: HbsAssistantGithubAccountPublic = {
    enabled: github.enabled,
    hasToken: Boolean(secrets.githubToken),
    tokenHint: secrets.githubToken ? '已配置' : null,
    apiBaseUrl: github.apiBaseUrl,
    accountLogin: github.accountLogin || null,
    repos: github.repos,
    pollIntervalSec: github.pollIntervalSec,
    decisionMode: github.decisionMode,
    instructions: github.instructions,
    lastCheckedAt: github.lastCheckedAt,
    lastError: github.lastError,
  }
  const emailsPublic = storedEmails.map(acc =>
    toPublicEmailAccount(
      acc,
      passwords,
      options.emailIdleAccountIds ? options.emailIdleAccountIds.has(acc.id) : (options.emailIdleConnected ?? false),
    ),
  )
  const primaryEmail = emailsPublic[0] ?? toPublicEmailAccount({ ...defaultEmailAccount }, passwords, false)
  return {
    oauthClients: options.oauthClients,
    github: githubPublic,
    email: primaryEmail,
    emails: emailsPublic,
    pendingProposalCount: pendingCount,
  }
}

export function readWorkCursor(db: Database.Database, scope: string): string | null {
  const value = db.prepare('SELECT cursor FROM secretary_work_cursors WHERE scope=?').pluck().get(scope)
  return typeof value === 'string' ? value : null
}

export function writeWorkCursor(db: Database.Database, scope: string, cursor: string): void {
  db.prepare('INSERT OR REPLACE INTO secretary_work_cursors(scope, cursor, updatedAt) VALUES(?, ?, ?)').run(scope, cursor, Date.now())
}

export interface StoredWorkProposalRow {
  id: string
  channel: HbsAssistantWorkProposal['channel']
  kind: HbsAssistantWorkProposal['kind']
  status: HbsAssistantWorkProposal['status']
  decisionMode: HbsAssistantEmailDecisionMode
  sourceSession: string
  sourceTurn: string
  sourceCall: string
  targetSession: string
  messageId: string | null
  dedupeKey: string | null
  title: string
  summary: string
  recommendedAction: string
  payload: string
  outcomeText: string | null
  createdAt: number
  resolvedAt: number | null
}

export function toPublicProposal(row: StoredWorkProposalRow): HbsAssistantWorkProposal {
  let parsed: Record<string, unknown> = {}
  try {
    const raw: unknown = JSON.parse(row.payload)
    if (record(raw)) parsed = raw
  } catch { /* ignore malformed payload */ }
  return {
    id: row.id,
    channel: row.channel,
    kind: row.kind,
    ...(parsed.editableDraft !== undefined && {editableDraft:readDraft(parsed.editableDraft)}),
    ...(parsed.batchItems !== undefined && {batchItems:readBatch(parsed.batchItems)}),
    ...(Array.isArray(parsed.selectedItemIds) && parsed.selectedItemIds.every(id=>typeof id === 'string') && {selectedItemIds:parsed.selectedItemIds}),
    ...(parsed.requiresScopeUpgrade === true && {requiresScopeUpgrade:true}),
    status: row.status,
    decisionMode: row.decisionMode,
    title: row.title,
    summary: row.summary,
    recommendedAction: row.recommendedAction as HbsAssistantWorkProposal['recommendedAction'],
    ...(row.outcomeText ? { outcomeText: row.outcomeText } : {}),
    createdAt: row.createdAt,
    ...(row.resolvedAt ? { resolvedAt: row.resolvedAt } : {}),
    ...(row.channel === 'github'
      ? {
          github: {
            repo: String(parsed.repo ?? ''),
            pullNumber: Number(parsed.pullNumber ?? 0),
            ...(typeof parsed.headSha === 'string' && parsed.headSha ? { headSha: parsed.headSha } : {}),
            ...(typeof parsed.htmlUrl === 'string' && parsed.htmlUrl ? { htmlUrl: parsed.htmlUrl } : {}),
            ...(typeof parsed.mergeMethod === 'string' ? { mergeMethod: parsed.mergeMethod as 'merge' | 'squash' | 'rebase' } : {}),
            ...(typeof parsed.commentBody === 'string' && parsed.commentBody ? { commentBody: parsed.commentBody } : {}),
          },
        }
      : row.channel !== 'email' ? { actionLabel:String(parsed.actionLabel ?? '') } : {
          email: {
            ...(typeof parsed.accountId === 'string' && parsed.accountId ? { accountId: parsed.accountId } : {}),
            ...(typeof parsed.accountLabel === 'string' && parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
            ...(typeof parsed.sender === 'string' && parsed.sender ? { accountEmail: parsed.sender } : {}),
            uid: typeof parsed.uid==='string' ? parsed.uid : Number(parsed.uid ?? 0),
            from: String(parsed.from ?? ''),
            replyTo: String(parsed.replyTo ?? parsed.from ?? ''),
            subject: String(parsed.subject ?? ''),
            ...(typeof parsed.draftBody === 'string' && parsed.draftBody ? { draftBody: parsed.draftBody } : {}),
          },
        }),
  }
}

export function createOrReplaceWorkProposal(
  db: Database.Database,
  input: {
    id?: string
    channel: HbsAssistantWorkProposal['channel']
    kind: HbsAssistantWorkProposal['kind']
    status: 'pending' | 'executed' | 'dismissed' | 'failed'
    decisionMode: HbsAssistantEmailDecisionMode
    sourceSession: string
    sourceTurn: string
    sourceCall: string
    targetSession: string
    messageId?: string | null
    dedupeKey?: string | null
    title: string
    summary: string
    recommendedAction: string
    payload: Record<string, unknown>
    outcomeText?: string | null
  },
): HbsAssistantWorkProposal {
  const existing = db.prepare(
    'SELECT * FROM secretary_work_proposals WHERE sourceSession=? AND sourceTurn=? AND sourceCall=?',
  ).get(input.sourceSession, input.sourceTurn, input.sourceCall) as StoredWorkProposalRow | undefined
  if (existing) return toPublicProposal(existing)
  const id = input.id ?? randomUUID()
  const now = Date.now()
  if (input.dedupeKey) {
    db.prepare(
      "UPDATE secretary_work_proposals SET status='dismissed', outcomeText='已被更新的审查取代', resolvedAt=? WHERE channel=? AND dedupeKey=? AND status='pending'",
    ).run(now, input.channel, input.dedupeKey)
  }
  const row: StoredWorkProposalRow = {
    id,
    channel: input.channel,
    kind: input.kind,
    status: input.status,
    decisionMode: input.decisionMode,
    sourceSession: input.sourceSession,
    sourceTurn: input.sourceTurn,
    sourceCall: input.sourceCall,
    targetSession: input.targetSession,
    messageId: input.messageId ?? null,
    dedupeKey: input.dedupeKey ?? null,
    title: required(input.title),
    summary: required(input.summary),
    recommendedAction: required(input.recommendedAction),
    payload: JSON.stringify(input.payload),
    outcomeText: input.outcomeText ?? null,
    createdAt: now,
    resolvedAt: input.status === 'pending' ? null : now,
  }
  db.prepare(`
    INSERT INTO secretary_work_proposals(
      id, channel, kind, status, decisionMode, sourceSession, sourceTurn, sourceCall,
      targetSession, messageId, dedupeKey, title, summary, recommendedAction, payload, outcomeText, createdAt, resolvedAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id, row.channel, row.kind, row.status, row.decisionMode, row.sourceSession, row.sourceTurn, row.sourceCall,
    row.targetSession, row.messageId, row.dedupeKey, row.title, row.summary, row.recommendedAction, row.payload,
    row.outcomeText, row.createdAt, row.resolvedAt,
  )
  return toPublicProposal(row)
}
