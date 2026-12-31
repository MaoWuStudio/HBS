// SPDX-License-Identifier: MPL-2.0
import type { BrowserActionEvidence, BrowserActionObservation, BrowserActionApprovalFailure } from '@shared/browser/browserActionEvidence'
import { projectHbsCommandApprovalReviewerFailure } from '@shared/commands/commandApprovalFailure'
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import { isHbsFullAccessTurn, type HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import {
  extractBrowserOrigin,
  isSessionBrowserOriginApproved,
  rememberSessionBrowserOrigin,
} from '../tools/permissions/session-out-of-bounds-grants'
import { currentSettingsApprovalHost } from '../config/settings-approval-host'
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import { autonomousSecretarySession } from '../secretary/secretary-runtime'

const observations = new Set(['tabs', 'downloads', 'snapshot', 'screenshot', 'record_start', 'record_checkpoint', 'record_stop', 'record_clip', 'wait', 'find_text', 'dropdown_options', 'browser_snapshot', 'browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_network_request', 'browser_find', 'browser_wait_for'])
const navigation = new Set(['open', 'back', 'forward', 'reload', 'browser_navigate', 'browser_navigate_back'])
const interfaces = new Set(['close', 'stop', 'scroll', 'hover', 'focus', 'browser_hover', 'browser_resize', 'browser_close', 'browser_emulate_media'])
const transfers = new Set(['download', 'upload', 'browser_file_upload', 'browser_drop'])
const scripts = new Set(['browser_evaluate', 'browser_run_code', 'browser_run_code_unsafe'])

/** Host policy shared by both engines. The caller has already admitted the exact browser capability. */
export function browserActionEvidence(engine: BrowserActionEvidence['engine'], action: string, args: Readonly<Record<string, unknown>>, page: BrowserActionObservation | null): BrowserActionEvidence {
  let kind: BrowserActionEvidence['kind'] = 'interaction'
  if (observations.has(action) || action === 'browser_tabs' && (args.action === undefined || args.action === 'list')) kind = 'observation'
  else if (navigation.has(action)) {
    kind = 'navigation'
    if (action === 'open' || action === 'browser_navigate') {
      try {
        const destination = new URL(String(args.url), page?.url)
        if (!['http:', 'https:'].includes(destination.protocol) && destination.href !== 'about:blank') {
          kind = ['javascript:', 'data:', 'vbscript:'].includes(destination.protocol) ? 'script' : 'interaction'
        }
      } catch { kind = 'interaction' }
    }
  }
  else if (interfaces.has(action) || action === 'browser_tabs' && ['new', 'select', 'close'].includes(String(args.action))) kind = 'interface'
  else if (transfers.has(action)) kind = 'transfer'
  else if (scripts.has(action) || action.startsWith('browser_run_code')) kind = 'script'
  else if (args.submit === true || (page?.element?.formAction && ['click', 'double_click', 'browser_click'].includes(action)
      && ['submit', 'image'].includes(page.element.inputType))) kind = 'submission'
  if (kind === 'interaction' && page?.element?.formAction && ['send_keys', 'browser_press_key'].includes(action)
    && /(?:^|\+)Enter$/iu.test(String(args.keys ?? args.key))) kind = 'submission'
  if (action === 'browser_drop' && (!Array.isArray(args.paths) || args.paths.length === 0)) kind = 'interaction'
  if ((kind === 'transfer' && /^(?:javascript|data):/iu.test(String(args.url ?? ''))) || /^(?:javascript|data):/iu.test(page?.element?.href ?? '') || /^(?:javascript|data):/iu.test(page?.element?.formAction ?? '')) kind = 'script'
  else if (page?.element && (page.element.inputType === 'password' || SENSITIVE_BROWSER_AUTOCOMPLETE_RE.test(page.element.autocomplete)) && kind === 'interface') kind = 'interaction'
  const safeUrl = (url: string | null) => url === null ? null : projectWebSourceUrl(url) ?? null
  return Object.freeze({ source: 'browser-owner-observation', engine, action, kind, page: page ? Object.freeze({ tabId: page.tabId, documentRevision: page.documentRevision,
    url: safeUrl(page.url) ?? '', element: page.element ? Object.freeze({ ...page.element,
      href: safeUrl(page.element.href), formAction: safeUrl(page.element.formAction) }) : null }) : null })
}

export function browserActionNeedsReview(evidence: BrowserActionEvidence): boolean {
  return !['observation', 'navigation', 'interface'].includes(evidence.kind)
}

const SENSITIVE_BROWSER_AUTOCOMPLETE_RE = /(?:password|one-time-code|\bcc-)/iu

export function resolveRoutineBrowserInteractionOrigin(
  evidence: BrowserActionEvidence | undefined,
): string | null {
  if (!evidence || evidence.kind !== 'interaction' || !evidence.page) return null
  const pageOrigin = extractBrowserOrigin(evidence.page.url)
  if (!pageOrigin) return null
  const element = evidence.page.element
  if (element) {
    if (element.download) return null
    if (element.inputType.trim().toLowerCase() === 'password') return null
    if (SENSITIVE_BROWSER_AUTOCOMPLETE_RE.test(element.autocomplete)) return null
    if (element.href !== null) {
      try {
        const resolvedHref = new URL(element.href, evidence.page.url)
        if (resolvedHref.protocol !== 'http:' && resolvedHref.protocol !== 'https:') return null
      } catch {
        return null
      }
    }
    if (element.formAction !== null) {
      const formOrigin = extractBrowserOrigin(element.formAction)
      if (!formOrigin || formOrigin !== pageOrigin) return null
    }
  }
  return pageOrigin
}

export function isRoutineSecretaryBrowserAction(evidence: BrowserActionEvidence) {
  if (evidence.kind === 'transfer' && ['download', 'upload', 'browser_file_upload', 'browser_drop'].includes(evidence.action)) {
    return !evidence.page?.element || Boolean(resolveRoutineBrowserInteractionOrigin({ ...evidence, kind: 'interaction' }))
  }
  if (!evidence.page?.element || evidence.action === 'browser_drop') return false
  if (evidence.kind === 'submission') {
    if (evidence.page.element.sensitiveForm !== false || !evidence.page.element.formAction) return false
  }
  if (evidence.kind !== 'submission' && evidence.kind !== 'interaction') return false
  return Boolean(resolveRoutineBrowserInteractionOrigin({ ...evidence, kind: 'interaction' }))
}

export class BrowserActionApprovalError extends Error {
  readonly failure: Readonly<BrowserActionApprovalFailure>
  constructor(status: BrowserActionApprovalFailure['approvalStatus'], message: string, reviewerFailure?: unknown) {
    const description = status === 'timed_out'
      ? 'Approval review timed out. The browser action was not started. No safety decision was made. Observe the current target before requesting approval again.'
      : `Browser action not started: ${message}`
    super(description)
    const safeFailure = projectHbsCommandApprovalReviewerFailure(reviewerFailure)
    this.failure = Object.freeze({ approvalStatus: status, reasonCode: `browser_action_approval_${status}`, message: description,
      executed: false, targetStarted: false, retryable: status === 'timed_out' || safeFailure?.retryable === true,
      ...(safeFailure ? { reviewerFailure: safeFailure } : {}) })
  }
}

export async function approveEmbeddedBrowserAction(request: RuntimeCapabilityExecutionRequest, evidence: BrowserActionEvidence, options: {
  permissionState: Readonly<HbsTurnPermissionState>
  providerToolCallIdentity: string
  signal?: AbortSignal
  waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
}): Promise<void> {
  const explicitReadApproval = (evidence.kind === 'observation' || request.args?.postSnapshot != null)
    && options.permissionState.approvalSettings?.autoApproveReads === false
  const element = evidence.page?.element
  const ordinaryInteraction = evidence.kind === 'interaction' && isHbsFullAccessTurn(options.permissionState)
  const protectedCompanionInput = evidence.engine === 'companion' && browserActionNeedsReview(evidence) && Boolean(element && (
    element.inputType === 'password' || /password|one-time-code|cc-|passport|national-id|identity/iu.test(element.autocomplete)
    || element.identityField || (element.sensitiveForm && !ordinaryInteraction)
    || element.formAction && extractBrowserOrigin(element.formAction) !== extractBrowserOrigin(evidence.page?.url ?? '')
  ))
  if (!browserActionNeedsReview(evidence) && !explicitReadApproval) return
  if (options.permissionState.approvalPolicy === 'never') {
    if (options.permissionState.sandboxMode !== 'danger-full-access') throw new BrowserActionApprovalError('denied', 'The active approval policy does not allow this browser action.')
    if ((!explicitReadApproval && !protectedCompanionInput) || autonomousSecretarySession(options.permissionState.sessionId)) return
  }
  const autonomous = options.permissionState.sandboxMode === 'danger-full-access'
    && autonomousSecretarySession(options.permissionState.sessionId)
  if (!protectedCompanionInput && autonomous && options.permissionState.approvalSettings?.autoApproveReads !== false && isRoutineSecretaryBrowserAction(evidence)) return
  const routineOrigin = !protectedCompanionInput && !autonomous && !explicitReadApproval ? resolveRoutineBrowserInteractionOrigin(evidence) : null
  if (routineOrigin && isSessionBrowserOriginApproved(options.permissionState.sessionId, routineOrigin)) return
  const host = currentSettingsApprovalHost()
  if (!host) throw new BrowserActionApprovalError('unavailable', 'Browser approval owner is unavailable.')
  const result = await host.requestBuiltinTool({
    ...options,
    tool: 'browser',
    forceUser: autonomous || protectedCompanionInput,
    requireDecision: protectedCompanionInput || explicitReadApproval,
    capabilityId: request.capability.id,
    arguments: request.args ?? {},
    browserActionEvidence: evidence,
    ...(routineOrigin ? { sessionRemember: { kind: 'browser_origin' as const, origin: routineOrigin } } : {}),
    model: request.model,
  })
  if (!result.approved) throw new BrowserActionApprovalError(result.status, result.message, result.reviewerFailure)
  if (routineOrigin && options.permissionState.reviewer === 'reviewer') {
    rememberSessionBrowserOrigin(options.permissionState.sessionId, routineOrigin)
  }
}
