// SPDX-License-Identifier: MPL-2.0
import {
  tryNormalizeBrowserUrl,
  type NormalizedBrowserUrl,
} from './browser-url-normalization'

export type BrowserRedactionKind =
  | 'url_credentials'
  | 'url_query'
  | 'url_fragment'
  | 'jwt'
  | 'api_key'
  | 'token'
  | 'otp'
  | 'phone'
  | 'long_number'

export type BrowserRedactionStatus = 'none' | 'redacted' | 'failed'

export interface BrowserRedactionFinding {
  kind: BrowserRedactionKind
  count: number
  key?: string
}

export interface BrowserRedactionReport {
  status: BrowserRedactionStatus
  findings: BrowserRedactionFinding[]
}

export interface BrowserUrlRedactionResult {
  url: string | null
  report: BrowserRedactionReport
}

export interface BrowserTextRedactionResult {
  text: string
  report: BrowserRedactionReport
}

export interface BrowserSnapshotRedactionInput {
  url?: string | null
  title?: string | null
  text?: string | null
  maxTextLength?: number
}

export interface BrowserSnapshotRedactionResult {
  url: string | null
  title: string | null
  text: string
  report: BrowserRedactionReport
}

export const DEFAULT_SAFE_BROWSER_URL_QUERY_KEYS = new Set([
  'q',
  'query',
  'search',
  'page',
  'tab',
  'id',
  'issue',
  'pr',
  'pull',
  'lang',
  'locale',
])

const SENSITIVE_QUERY_KEY = /(?:token|auth|session|sid|jwt|key|secret|sig|signature|code|password|pass|otp|ticket|invite|sso|access|refresh)/i
const JWT_PATTERN = /\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{12,}\b/g
const API_KEY_PATTERN = /\b(?:sk|rk|pk|xox[baprs]|gh[pousr]|AIza)[A-Za-z0-9_-]{12,}\b/g
const TOKEN_ASSIGNMENT_PATTERN = /\b(?:access[_-]?token|refresh[_-]?token|api[_-]?key|auth[_-]?token|session[_-]?id|jwt|secret|signature)\s*[:=]\s*["']?[^\s"'&]{8,}/gi
const OTP_PATTERN = /\b(?:otp|one[- ]?time code|verification code|mfa code|2fa code|验证码|校验码|动态码|一次性代码)\s*[:：#-]?\s*\d{4,8}\b/gi
const PHONE_PATTERN = /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d[-\s]?\d{4}[-\s]?\d{4}(?!\d)/g
const LONG_NUMBER_PATTERN = /\b(?:\d[ -]?){13,19}\b/g

function mergeFindings(findings: BrowserRedactionFinding[]): BrowserRedactionFinding[] {
  const map = new Map<string, BrowserRedactionFinding>()
  for (const finding of findings) {
    const key = `${finding.kind}:${finding.key ?? ''}`
    const current = map.get(key)
    if (current) {
      current.count += finding.count
    } else {
      map.set(key, { ...finding })
    }
  }
  return [...map.values()]
}

function reportFor(findings: BrowserRedactionFinding[], failed = false): BrowserRedactionReport {
  if (failed) {
    return { status: 'failed', findings: mergeFindings(findings) }
  }
  const merged = mergeFindings(findings)
  return {
    status: merged.length ? 'redacted' : 'none',
    findings: merged,
  }
}

function addFinding(findings: BrowserRedactionFinding[], kind: BrowserRedactionKind, key?: string) {
  findings.push({ kind, count: 1, ...(key ? { key } : {}) })
}

function valueLooksSensitive(value: string): boolean {
  return JWT_PATTERN.test(value)
    || API_KEY_PATTERN.test(value)
    || TOKEN_ASSIGNMENT_PATTERN.test(value)
    || value.length > 48
}

function resetSensitivePatternState() {
  JWT_PATTERN.lastIndex = 0
  API_KEY_PATTERN.lastIndex = 0
  TOKEN_ASSIGNMENT_PATTERN.lastIndex = 0
}

export function redactBrowserUrl(
  rawUrl: string | NormalizedBrowserUrl | null | undefined,
  options: { safeQueryKeys?: Set<string> } = {},
): BrowserUrlRedactionResult {
  if (!rawUrl) {
    return { url: null, report: reportFor([]) }
  }
  const normalized = typeof rawUrl === 'string' ? tryNormalizeBrowserUrl(rawUrl) : rawUrl
  if (!normalized) {
    return { url: null, report: reportFor([], true) }
  }
  const findings: BrowserRedactionFinding[] = []
  try {
    const parsed = new URL(normalized.href)
    if (parsed.username || parsed.password) {
      parsed.username = ''
      parsed.password = ''
      addFinding(findings, 'url_credentials')
    }
    const safeKeys = options.safeQueryKeys ?? DEFAULT_SAFE_BROWSER_URL_QUERY_KEYS
    const safeParams = new URLSearchParams()
    for (const [key, value] of parsed.searchParams.entries()) {
      resetSensitivePatternState()
      if (!safeKeys.has(key.toLowerCase()) || SENSITIVE_QUERY_KEY.test(key) || valueLooksSensitive(value)) {
        safeParams.append(key, '[redacted]')
        addFinding(findings, 'url_query', key)
      } else {
        safeParams.append(key, value.slice(0, 160))
      }
    }
    parsed.search = safeParams.toString()
    if (parsed.hash) {
      parsed.hash = ''
      addFinding(findings, 'url_fragment')
    }
    return { url: parsed.href, report: reportFor(findings) }
  } catch {
    return { url: null, report: reportFor(findings, true) }
  }
}

function replacePattern(
  text: string,
  pattern: RegExp,
  kind: BrowserRedactionKind,
  replacement: string,
  findings: BrowserRedactionFinding[],
): string {
  let count = 0
  const next = text.replace(pattern, () => {
    count += 1
    return replacement
  })
  if (count > 0) {
    findings.push({ kind, count })
  }
  return next
}

export function redactSensitiveBrowserText(
  rawText: string | null | undefined,
  options: { maxLength?: number } = {},
): BrowserTextRedactionResult {
  const maxLength = options.maxLength ?? 20_000
  const findings: BrowserRedactionFinding[] = []
  let text = (rawText ?? '').replace(/\s+/g, ' ').trim()
  text = replacePattern(text, JWT_PATTERN, 'jwt', '[redacted.jwt]', findings)
  text = replacePattern(text, TOKEN_ASSIGNMENT_PATTERN, 'token', '[redacted.token]', findings)
  text = replacePattern(text, API_KEY_PATTERN, 'api_key', '[redacted.api_key]', findings)
  text = replacePattern(text, OTP_PATTERN, 'otp', '[redacted.otp]', findings)
  text = replacePattern(text, PHONE_PATTERN, 'phone', '[redacted.phone]', findings)
  text = replacePattern(text, LONG_NUMBER_PATTERN, 'long_number', '[redacted.number]', findings)
  return {
    text: text.slice(0, maxLength),
    report: reportFor(findings),
  }
}

export function redactBrowserSnapshot(input: BrowserSnapshotRedactionInput): BrowserSnapshotRedactionResult {
  const urlResult = redactBrowserUrl(input.url)
  const textResult = redactSensitiveBrowserText(input.text, { maxLength: input.maxTextLength })
  const findings = [
    ...urlResult.report.findings,
    ...textResult.report.findings,
  ]
  return {
    url: urlResult.url,
    title: input.title ?? null,
    text: textResult.text,
    report: reportFor(findings, urlResult.report.status === 'failed'),
  }
}
