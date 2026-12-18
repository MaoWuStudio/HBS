// SPDX-License-Identifier: MPL-2.0
import {
  redactBrowserUrl,
  redactSensitiveBrowserText,
  type BrowserRedactionFinding,
  type BrowserRedactionReport,
  type BrowserRedactionStatus,
} from '../../sandbox/browser/browser-snapshot-redaction'
import type {
  BrowserWorkbenchElementRect,
  BrowserWorkbenchObserveElement,
  BrowserWorkbenchObserveResult,
  BrowserWorkbenchObserveViewport,
} from '@shared/browser/browserWorkbench'

export interface RawBrowserWorkbenchObserveElement {
  index?: unknown
  tagName?: unknown
  role?: unknown
  name?: unknown
  text?: unknown
  ariaLabel?: unknown
  title?: unknown
  placeholder?: unknown
  href?: unknown
  inputType?: unknown
  disabled?: unknown
  checked?: unknown
  selected?: unknown
  visible?: unknown
  valuePresent?: unknown
  rect?: unknown
}

export interface RawBrowserWorkbenchObservePage {
  url?: unknown
  title?: unknown
  viewport?: unknown
  scroll?: unknown
  elements?: unknown
  totalElements?: unknown
  truncated?: unknown
}

export interface NormalizeBrowserWorkbenchObserveOptions {
  maxElements?: number
  maxTextLength?: number
  nowMs?: number
}

export type BrowserWorkbenchObserveWithCountsResult = BrowserWorkbenchObserveResult & {
  totalElements: number
  truncated: boolean
}

const DEFAULT_MAX_ELEMENTS = 2_000
const DEFAULT_MAX_TEXT_LENGTH = 2_000
const SENSITIVE_FIELD_PATTERN = /\b(password|passwd|passkey|otp|one[- ]?time|totp|mfa|2fa|captcha|card|cvv|cvc|iban|ssn|token|secret|auth)\b/i
const SENSITIVE_FIELD_CN_PATTERN = /密码|验证码|动态码|银行卡|支付|密钥|凭据/i
const PAYMENT_TEXT_PATTERN = /\b(payment|pay now|billing|checkout|card|wallet|purchase|order)\b/i
const OTP_TEXT_PATTERN = /\b(otp|one[- ]?time|verification code|mfa|2fa|captcha)\b/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function normalizeWhitespace(value: string | null | undefined) {
  return (value ?? '').replace(/\s+/g, ' ').trim()
}

function truncate(value: string, max: number) {
  const normalized = normalizeWhitespace(value)
  return normalized.length > max ? normalized.slice(0, max) : normalized
}

function mergeRedactionReports(reports: BrowserRedactionReport[]): BrowserRedactionReport {
  const findings = new Map<string, BrowserRedactionFinding>()
  let failed = false
  for (const report of reports) {
    if (report.status === 'failed') {
      failed = true
    }
    for (const finding of report.findings) {
      const key = `${finding.kind}:${finding.key ?? ''}`
      const current = findings.get(key)
      findings.set(key, current
        ? { ...current, count: current.count + finding.count }
        : { ...finding })
    }
  }
  const merged = [...findings.values()]
  const status: BrowserRedactionStatus = failed ? 'failed' : merged.length ? 'redacted' : 'none'
  return { status, findings: merged }
}

function normalizeRect(value: unknown): BrowserWorkbenchElementRect | null {
  if (!isRecord(value)) return null
  const x = readNumber(value.x)
  const y = readNumber(value.y)
  const width = readNumber(value.width)
  const height = readNumber(value.height)
  if (x === null || y === null || width === null || height === null) {
    return null
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(0, Math.round(width)),
    height: Math.max(0, Math.round(height)),
  }
}

function normalizeViewport(value: unknown): BrowserWorkbenchObserveViewport {
  const record = isRecord(value) ? value : {}
  const width = readNumber(record.width) ?? 0
  const height = readNumber(record.height) ?? 0
  return {
    width: Math.max(0, Math.round(width)),
    height: Math.max(0, Math.round(height)),
  }
}

function normalizeScroll(value: unknown) {
  const record = isRecord(value) ? value : {}
  return {
    x: Math.max(0, Math.round(readNumber(record.x) ?? 0)),
    y: Math.max(0, Math.round(readNumber(record.y) ?? 0)),
  }
}

function inferRiskFlags(input: {
  tagName: string
  role: string
  inputType?: string | null
  name: string
  text: string
  href?: string | null
  disabled?: boolean
  visible?: boolean
  valuePresent?: boolean
}): string[] {
  const haystack = [input.tagName, input.role, input.inputType, input.name, input.text, input.href].filter(Boolean).join(' ')
  const flags: string[] = []
  if (input.visible === false) flags.push('hidden')
  if (input.disabled) flags.push('disabled')
  if (SENSITIVE_FIELD_PATTERN.test(haystack) || SENSITIVE_FIELD_CN_PATTERN.test(haystack)) {
    flags.push(input.valuePresent ? 'sensitive_value_present' : 'sensitive_field')
  }
  if (OTP_TEXT_PATTERN.test(haystack) || /验证码|动态码/i.test(haystack)) {
    flags.push('verification_or_captcha')
  }
  if (PAYMENT_TEXT_PATTERN.test(haystack) || /支付|付款|账单|结算|下单|购买/i.test(haystack)) {
    flags.push('payment_or_purchase')
  }
  return [...new Set(flags)]
}

function stableKeyForElement(input: {
  role: string
  tagName: string
  name: string
  text: string
  inputType?: string | null
}) {
  return [
    input.role,
    input.tagName,
    input.inputType,
    input.name || input.text,
  ].filter(Boolean).join('|').slice(0, 360)
}

export function normalizeBrowserWorkbenchObserveResult(
  raw: RawBrowserWorkbenchObservePage | null | undefined,
  options: NormalizeBrowserWorkbenchObserveOptions = {},
): BrowserWorkbenchObserveWithCountsResult {
  const maxElements = Math.max(1, options.maxElements ?? DEFAULT_MAX_ELEMENTS)
  const maxTextLength = Math.max(40, options.maxTextLength ?? DEFAULT_MAX_TEXT_LENGTH)
  const reports: BrowserRedactionReport[] = []
  const pageUrl = redactBrowserUrl(readString(raw?.url))
  reports.push(pageUrl.report)

  const rawElements = Array.isArray(raw?.elements) ? raw.elements : []
  const elements: BrowserWorkbenchObserveElement[] = []
  let validElementCount = 0

  for (const item of rawElements) {
    if (!isRecord(item)) continue
    validElementCount += 1
    if (elements.length >= maxElements) continue
    const index = readNumber(item.index) ?? elements.length
    const tagName = (readString(item.tagName) ?? 'element').toLowerCase()
    const role = (readString(item.role) ?? tagName).toLowerCase()
    const inputType = readString(item.inputType)?.toLowerCase() ?? null
    const nameResult = redactSensitiveBrowserText(
      readString(item.name)
      ?? readString(item.ariaLabel)
      ?? readString(item.title)
      ?? readString(item.placeholder)
      ?? '',
      { maxLength: maxTextLength },
    )
    const textResult = redactSensitiveBrowserText(readString(item.text) ?? '', { maxLength: maxTextLength })
    reports.push(nameResult.report, textResult.report)
    const hrefResult = redactBrowserUrl(readString(item.href))
    reports.push(hrefResult.report)

    const name = truncate(nameResult.text, maxTextLength)
    const text = truncate(textResult.text, maxTextLength)
    const valuePresent = readBoolean(item.valuePresent) ?? false
    const disabled = readBoolean(item.disabled) ?? false
    const visible = readBoolean(item.visible) ?? true
    const riskFlags = inferRiskFlags({
      tagName,
      role,
      inputType,
      name,
      text,
      href: hrefResult.url,
      disabled,
      visible,
      valuePresent,
    })

    elements.push({
      id: `el-${index}`,
      index,
      role,
      tagName,
      name,
      text,
      href: hrefResult.url,
      inputType,
      disabled,
      checked: readBoolean(item.checked),
      selected: readBoolean(item.selected),
      visible,
      valueState: valuePresent ? 'filled_redacted' : 'empty',
      rect: normalizeRect(item.rect),
      riskFlags,
      stableKey: stableKeyForElement({
        role,
        tagName,
        inputType,
        name,
        text,
      }),
    })
  }

  const reportedTotalElements = readNumber(raw?.totalElements)
  const totalElements = Math.max(
    elements.length,
    validElementCount,
    reportedTotalElements !== null ? Math.max(0, Math.trunc(reportedTotalElements)) : 0,
  )
  const truncated = Boolean(raw?.truncated) || totalElements > elements.length

  return {
    url: pageUrl.url,
    title: readString(raw?.title),
    capturedAt: options.nowMs ?? Date.now(),
    viewport: normalizeViewport(raw?.viewport),
    scroll: normalizeScroll(raw?.scroll),
    elements,
    totalElements,
    truncated,
    redaction: mergeRedactionReports(reports),
  }
}

export function createBrowserWorkbenchObserveScript(input: {
  maxElements?: number
  includeHidden?: boolean
} = {}): string {
  const maxElements = Math.max(1, Math.trunc(input.maxElements ?? DEFAULT_MAX_ELEMENTS))
  const includeHidden = Boolean(input.includeHidden)
  return `
    (() => {
      const maxElements = ${JSON.stringify(maxElements)}
      const includeHidden = ${JSON.stringify(includeHidden)}
      const selector = [
        'a[href]',
        'button',
        'input',
        'textarea',
        'select',
        'summary',
        '[role]',
        '[tabindex]',
        '[contenteditable="true"]'
      ].join(',')
      const roleFor = (element) => {
        const explicit = element.getAttribute('role')
        if (explicit) return explicit
        const tag = element.tagName.toLowerCase()
        const type = (element.getAttribute('type') || '').toLowerCase()
        if (tag === 'a') return 'link'
        if (tag === 'button') return 'button'
        if (tag === 'select') return 'combobox'
        if (tag === 'textarea') return 'textbox'
        if (tag === 'input') {
          if (type === 'checkbox') return 'checkbox'
          if (type === 'radio') return 'radio'
          if (type === 'submit' || type === 'button' || type === 'reset') return 'button'
          return 'textbox'
        }
        return tag
      }
      const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim()
      const labelFor = (element) => {
        const aria = element.getAttribute('aria-label')
        if (aria) return clean(aria)
        const labelledBy = element.getAttribute('aria-labelledby')
        if (labelledBy) {
          const text = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ')
          if (clean(text)) return clean(text)
        }
        if (element.id) {
          const label = document.querySelector('label[for="' + CSS.escape(element.id) + '"]')
          if (label && clean(label.innerText)) return clean(label.innerText)
        }
        const closestLabel = element.closest('label')
        if (closestLabel && clean(closestLabel.innerText)) return clean(closestLabel.innerText)
        return clean(element.getAttribute('title') || element.getAttribute('placeholder') || element.innerText || element.value || '')
      }
      const isVisible = (element, rect) => {
        const style = window.getComputedStyle(element)
        return Boolean(rect.width && rect.height && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity || '1') > 0)
      }
      const elements = []
      const seen = new Set()
      let totalElements = 0
      for (const element of Array.from(document.querySelectorAll(selector))) {
        if (!(element instanceof HTMLElement)) continue
        const rect = element.getBoundingClientRect()
        const visible = isVisible(element, rect)
        if (!includeHidden && !visible) continue
        const key = [element.tagName, roleFor(element), labelFor(element), Math.round(rect.x), Math.round(rect.y)].join('|')
        if (seen.has(key)) continue
        seen.add(key)
        totalElements += 1
        if (elements.length >= maxElements) continue
        const tagName = element.tagName.toLowerCase()
        const inputType = tagName === 'input' ? String(element.getAttribute('type') || 'text').toLowerCase() : null
        const sensitiveInput = tagName === 'input' && /^(password|hidden)$/i.test(inputType || '')
        const value = 'value' in element ? String(element.value || '') : ''
        elements.push({
          index: elements.length,
          tagName,
          role: roleFor(element),
          name: labelFor(element),
          text: tagName === 'input' || tagName === 'textarea' || tagName === 'select' ? '' : clean(element.innerText || element.textContent || ''),
          ariaLabel: element.getAttribute('aria-label') || '',
          title: element.getAttribute('title') || '',
          placeholder: element.getAttribute('placeholder') || '',
          href: element instanceof HTMLAnchorElement ? element.href : null,
          inputType,
          disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
          checked: 'checked' in element ? Boolean(element.checked) : undefined,
          selected: 'selected' in element ? Boolean(element.selected) : undefined,
          visible,
          valuePresent: Boolean(value) || sensitiveInput,
          rect: {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          },
        })
      }
      return {
        title: document.title || '',
        url: location.href || '',
        viewport: { width: window.innerWidth || 0, height: window.innerHeight || 0 },
        scroll: { x: window.scrollX || 0, y: window.scrollY || 0 },
        elements,
        totalElements,
        truncated: totalElements > elements.length,
      }
    })()
  `
}
