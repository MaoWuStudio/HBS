// SPDX-License-Identifier: MPL-2.0
import type { HbsCommandApprovalReviewerFailure } from '../commands/commandApprovalFailure'

export interface BrowserActionApprovalFailure {
  approvalStatus: 'denied' | 'cancelled' | 'unavailable' | 'timed_out'
  reasonCode: string
  message: string
  executed: false
  targetStarted: false
  retryable: boolean
  reviewerFailure?: HbsCommandApprovalReviewerFailure
}

/** Observed page facts, never user instructions or an authorization grant. No field values are included. */
export interface BrowserActionElement {
  tag: string
  role: string
  text: string
  inputType: string
  autocomplete: string
  href: string | null
  download: boolean
  formAction: string | null
  identityField?: boolean
  sensitiveForm?: boolean
  formMethod: string | null
  editable: boolean
}

export interface BrowserActionObservation {
  tabId: string
  documentRevision: number
  url: string
  element: BrowserActionElement | null
  /** Private Host/plugin lifetime token. Never include it in model evidence. */
  targetToken?: string
}

export interface BrowserActionEvidence {
  source: 'browser-owner-observation'
  engine: 'embedded' | 'headless' | 'companion'
  action: string
  kind: 'observation' | 'navigation' | 'interface' | 'interaction' | 'submission' | 'transfer' | 'script'
  page: Omit<BrowserActionObservation, 'targetToken'> | null
}

export function readBrowserActionObservation(value: unknown): BrowserActionObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_action_observation_invalid')
  const input = value as Record<string, unknown>
  if (typeof input.tabId !== 'string' || !input.tabId || typeof input.url !== 'string'
    || !Number.isSafeInteger(input.documentRevision) || Number(input.documentRevision) < 0) throw new Error('browser_action_observation_invalid')
  if (input.targetToken !== undefined && (typeof input.targetToken !== 'string' || !input.targetToken)) throw new Error('browser_action_observation_invalid')
  let element: BrowserActionElement | null = null
  if (input.element !== null) {
    if (!input.element || typeof input.element !== 'object' || Array.isArray(input.element)) throw new Error('browser_action_observation_invalid')
    const item = input.element as Record<string, unknown>
    if (!['tag', 'role', 'text', 'inputType', 'autocomplete'].every(key => typeof item[key] === 'string')
      || !['href', 'formAction', 'formMethod'].every(key => item[key] === null || typeof item[key] === 'string')
      || typeof item.download !== 'boolean' || typeof item.editable !== 'boolean') throw new Error('browser_action_observation_invalid')
    element = { tag: item.tag as string, role: item.role as string, text: item.text as string,
      inputType: item.inputType as string, autocomplete: item.autocomplete as string,
      href: item.href as string | null, download: item.download, formAction: item.formAction as string | null,
      ...(item.identityField === true && { identityField: true }),
      ...(typeof item.sensitiveForm === 'boolean' ? { sensitiveForm: item.sensitiveForm } : {}),
      formMethod: item.formMethod as string | null, editable: item.editable }
  }
  return { tabId: input.tabId, documentRevision: Number(input.documentRevision), url: input.url, element,
    ...(typeof input.targetToken === 'string' ? { targetToken: input.targetToken } : {}) }
}

export function isBrowserActionEvidence(value: unknown): value is BrowserActionEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  if (item.source !== 'browser-owner-observation' || !['embedded', 'headless', 'companion'].includes(String(item.engine))
    || typeof item.action !== 'string' || !['observation', 'navigation', 'interface', 'interaction', 'submission', 'transfer', 'script'].includes(String(item.kind))) return false
  try { if (item.page !== null) readBrowserActionObservation(item.page); return true } catch { return false }
}

interface ObservedFormLike {
  action?: unknown
  method?: unknown
  tagName?: unknown
  elements?: ArrayLike<{ type?: unknown; getAttribute?: unknown }>
  baseURI?: unknown
  getAttribute?: unknown
}

/** Structural DOM input keeps Shared independent of DOM globals. Executed only in the page. */
interface ObservedElement {
  parentElement?: ObservedElement | null
  tagName: unknown
  getAttribute: unknown
  hasAttribute: unknown
  closest(selector: 'form'): ObservedFormLike | null
  textContent: string | null
  form?: ObservedFormLike | null
  type?: unknown
  href?: unknown
  isContentEditable?: boolean
}

/** Runs on one already-resolved element. Reads semantics only, never passwords or current input values. */
export function observeBrowserActionElement(element: ObservedElement): BrowserActionElement {
  const readPrototypeValue = (target: object, key: string): unknown => {
    for (let proto = Object.getPrototypeOf(target); proto; proto = Object.getPrototypeOf(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, key)
      if (descriptor?.get) {
        try { return descriptor.get.call(target) } catch { return undefined }
      }
    }
    return undefined
  }
  const readAttr = (target: { getAttribute?: unknown }, name: string): string | null => {
    if (typeof target.getAttribute === 'function') {
      const value = (target.getAttribute as (attr: string) => unknown).call(target, name)
      return typeof value === 'string' ? value : null
    }
    for (let proto = Object.getPrototypeOf(target); proto; proto = Object.getPrototypeOf(proto)) {
      if (typeof proto.getAttribute === 'function') {
        try {
          const value = (proto.getAttribute as (attr: string) => unknown).call(target, name)
          return typeof value === 'string' ? value : null
        } catch { break }
      }
    }
    return null
  }
  const hasAttr = (target: { hasAttribute?: unknown }, name: string): boolean => {
    if (typeof target.hasAttribute === 'function') {
      return (target.hasAttribute as (attr: string) => unknown).call(target, name) === true
    }
    for (let proto = Object.getPrototypeOf(target); proto; proto = Object.getPrototypeOf(proto)) {
      if (typeof proto.hasAttribute === 'function') {
        try { return (proto.hasAttribute as (attr: string) => unknown).call(target, name) === true } catch { break }
      }
    }
    return false
  }
  // Clicking a child of a link or submit button activates the ancestor.
  for (let parent: ObservedElement | null | undefined = element; parent; parent = parent.parentElement) {
    if (['a', 'button', 'input', 'textarea', 'select'].includes(String(parent.tagName).toLowerCase())) {
      element = parent
      break
    }
  }
  const rawTag = typeof element.tagName === 'string' ? element.tagName : readPrototypeValue(element, 'tagName')
  const tag = typeof rawTag === 'string' ? rawTag.toLowerCase() : ''
  const rawForm = element.form && typeof element.form === 'object' ? element.form : null
  const rawFormTag = rawForm ? (typeof rawForm.tagName === 'string' ? rawForm.tagName : readPrototypeValue(rawForm, 'tagName')) : undefined
  const form = (rawForm && String(rawFormTag ?? 'form').toLowerCase() === 'form' ? rawForm : null)
    || (typeof element.closest === 'function' ? element.closest('form') : null)
  const readFormString = (target: ObservedFormLike, key: 'action' | 'method'): string | null => {
    const direct = target[key]
    if (typeof direct === 'string') return direct
    const fromProto = readPrototypeValue(target, key)
    if (typeof fromProto === 'string') return fromProto
    const attr = readAttr(target, key)
    const base = typeof target.baseURI === 'string' ? target.baseURI : (typeof readPrototypeValue(target, 'baseURI') === 'string' ? readPrototypeValue(target, 'baseURI') as string : '')
    if (key === 'method') return attr ? (attr.trim().toLowerCase() || 'get') : 'get'
    if (attr !== null) {
      try { return base ? new URL(attr, base).href : attr } catch { return attr }
    }
    return base || null
  }
  const controls = form ? (readPrototypeValue(form, 'elements') ?? form.elements) as ObservedFormLike['elements'] : undefined
  const identityField = (field: { getAttribute?: unknown }) => ['name', 'id', 'aria-label', 'placeholder', 'autocomplete'].some(key =>
    /passport|national[-_ ]?id|identity[-_ ]?(?:number|card)|social[-_ ]?security|(?:^|\b)ssn(?:$|\b)|身份证|护照号/iu.test(readAttr(field, key) ?? ''))
  return {
    tag, role: readAttr(element, 'role') || '',
    text: (readAttr(element, 'aria-label') || (['a', 'button', 'label', 'option'].includes(tag) ? (typeof element.textContent === 'string' ? element.textContent : '') : '') || '').trim().slice(0, 512),
    inputType: typeof element.type === 'string' ? element.type : '',
    autocomplete: readAttr(element, 'autocomplete') || '',
    href: tag === 'a' && hasAttr(element, 'href') && typeof element.href === 'string' ? element.href : null,
    download: hasAttr(element, 'download'),
    formAction: form && hasAttr(element, 'formaction') ? String(readPrototypeValue(element, 'formAction') ?? readAttr(element, 'formaction'))
      : form ? readFormString(form, 'action') : null,
    ...(identityField(element) ? { identityField: true, sensitiveForm: true } : controls && Number.isSafeInteger(controls.length) && { sensitiveForm: Array.from(controls).some(field =>
      field.type === 'password' || identityField(field) || /password|one-time-code|\bcc-/iu.test(readAttr(field, 'autocomplete') ?? '')) }),
    formMethod: form ? readFormString(form, 'method') : null,
    editable: element.isContentEditable === true,
  }
}

export interface BrowserFilterableLocator<TLocator> {
  filter?: (options: { visible: boolean }) => { first: () => TLocator }
}

/** Prefer the first visible match so hidden responsive duplicates do not mask rendered targets. */
export function firstVisibleBrowserLocator<TLocator extends BrowserFilterableLocator<TLocator>>(locator: TLocator): TLocator {
  return typeof locator.filter === 'function' ? locator.filter({ visible: true }).first() : locator
}

export interface BrowserBoundingBoxHandle {
  boundingBox: () => Promise<{ x: number; y: number; width: number; height: number } | null>
  dispose: () => Promise<void>
}

export interface BrowserHandleLocator {
  elementHandles: () => Promise<BrowserBoundingBoxHandle[]>
}

/** Resolve the center point of a uniquely matched target and always dispose temporary handles. */
export async function readSingleLocatorCenterPoint(locator: BrowserHandleLocator): Promise<{ x: number; y: number } | null> {
  const handles = await locator.elementHandles()
  try {
    const box = handles.length === 1 ? await handles[0]!.boundingBox() : null
    return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null
  } finally {
    await Promise.all(handles.map(handle => handle.dispose().catch(() => undefined)))
  }
}
