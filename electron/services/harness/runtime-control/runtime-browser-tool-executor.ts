// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { RuntimeCapabilityExecutionRequest, RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import { consumeHbsBaselineToolExecutionGrant } from '../../tools/permissions/baseline-tool-execution-grant'
import { revalidateHbsTurnPermissionStateFilesystem } from '../../tools/permissions/turn-permission-state'
import { evaluateHbsTurnFilesystemPathAccess } from '../../tools/permissions/turn-filesystem-access'
import { isCurrentMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { withCheckedHostReadableFile } from '../../sandbox/filesystem/host-authorized-file-read'
import { getWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { createWorkspaceFileCodec } from '../../workspace/files/workspace-file-codec'
import { createProviderImageSidecar } from '../../providers/assets/provider-image-sidecar'
import { browserCompanion, currentBrowserCompanion } from '../../browser/companion/companion-service'
import { getBrowserWorkbenchHost } from '../../browser/browser-workbench-service'
import { ensureBrowserControlPlugin } from '../../browser/browser-control-plugin'
import { approveEmbeddedBrowserAction, browserActionEvidence, BrowserActionApprovalError } from '../../browser/browser-action-approval'
import type { BrowserActionApprovalFailure } from '@shared/browser/browserActionEvidence'
import { parseBrowserActionRequest } from '../../browser/browser-action-request'
import { readBrowserPageTarget } from '@shared/browser/browserPresentation'
import { getDb, getSessionById } from '../../persistence/database/app-database'
import { readAgentTaskSessionRelation } from '../../persistence/database/agent-task-store'
import { browserControllerIdentity } from '../../browser/browser-controller-identity'
import { getBrowserAccountWorkflow } from '../../browser/browser-account-workflow'
import { getBrowserControlToolDefinition } from '../../browser/browser-control-plugin'
import type { BrowserLoginCaller } from '@shared/browser/browserAccountWorkflow'
import type { RuntimeCapabilityExecutionOptions } from './runtime-capability-executor'

const BROWSER_TOOL_ARGUMENT_REQUIRED = 'browser_tool_argument_required'

class MissingBrowserToolArgument extends Error {
  constructor(readonly argumentName: string) {
    super(`Provide a non-empty ${argumentName}.`)
  }
}

function requiredString(value: unknown, argumentName: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new MissingBrowserToolArgument(argumentName)
  return value
}

const uploadCodec = createWorkspaceFileCodec({ resolveWorkspacePath: () => { throw new Error('Browser uploads use the checked Host file descriptor.') } })

/** Provider-neutral admission: the provider cannot forge tab or filesystem authority. */
export async function executeHostBrowserTool(request: RuntimeCapabilityExecutionRequest, options: RuntimeCapabilityExecutionOptions): Promise<RuntimeCapabilityExecutionResult> {
  const startedAt = new Date().toISOString()
  const toolName = request.capability.name === 'present_browser' ? 'present_browser' : 'browser'
  const settle = (status: RuntimeCapabilityExecutionResult['status'], data: unknown, error?: string): RuntimeCapabilityExecutionResult => {
    const completedAt = new Date().toISOString()
    const ok = status === 'completed'
    const actionData = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : undefined
    const observation = typeof actionData?.action === 'string' && browserActionEvidence('embedded', actionData.action, request.args ?? {}, null).kind === 'observation'
    const uncertain = actionData?.outcome === 'unknown' && !observation
    const targetUnavailable = status === 'failed' && ['browser_action_target_unavailable', 'browser_action_target_ambiguous', 'browser_action_locator_failed', 'browser_action_target_outside_viewport'].includes(String(actionData?.reasonCode))
    const missingArgument = actionData?.reasonCode === BROWSER_TOOL_ARGUMENT_REQUIRED && typeof actionData.argumentName === 'string' ? actionData.argumentName : undefined
    const invalidAction = status === 'failed' && actionData?.outcome === 'not-started' && (missingArgument !== undefined
      || /^browser_(?:action_[a-z_]+_(?:required|invalid)|(?:request|locator|locator_frames)_invalid|dialog_not_found|file_chooser_not_found)$/.test(String(actionData.reasonCode)))
    const argumentCorrection = missingArgument === 'tabId'
      ? 'Use a tabId returned by browser open or tabs and retry the corrected call.'
      : missingArgument ? `Provide a non-empty ${missingArgument} and retry the corrected call.`
      : invalidAction && actionData?.reasonCode === 'browser_locator_invalid'
        ? 'No action started. Specify exactly one of role, label, text or selector in each locator. Omit postSnapshot if no region read is needed.'
      : invalidAction && actionData?.reasonCode === 'browser_locator_frames_invalid'
        ? 'No action started. Use non-empty iframe selectors in frames, outermost first. Omit frames for the main document.'
      : actionData?.reasonCode === 'browser_action_target_outside_viewport' ? 'The element is outside the viewport. Scroll it into view before taking a scoped screenshot.' : undefined
    const observationFailed = status === 'failed' && observation && ['browser_automation_timeout', 'browser_automation_failed', 'browser_automation_interrupted'].includes(String(actionData?.reasonCode))
    const targetNotStarted = (actionData?.outcome === 'not-started' || observation) && actionData?.executed === false
    return {
      ok, status, capabilityId: request.capability.id, capabilityName: request.capability.name, startedAt, completedAt, durationMs: Date.parse(completedAt) - Date.parse(startedAt),
      output: { ok, toolName, data: targetNotStarted ? { ...actionData, targetStarted: false } : data }, ...(error ? { error } : {}), dispatch: { target: 'runtime-host', handler: 'host-browser-tool', command: toolName },
      ...(uncertain ? { recoveryPolicy: createRuntimeRecoveryPolicy({ code: 'browser_action_outcome_unknown', kind: 'tool_precondition_failed', scope: 'runtime', severity: 'warning', retryable: false, action: 'observe_browser_state', title: 'Browser action outcome unknown', summary: 'Observe the current page before continuing.', modelInstruction: 'Do not replay this action. Use browser tabs or snapshot to observe the current state before a distinct follow-up.', userMessage: '浏览器操作已中断，需要重新查看页面确认结果。' }) }
        : targetUnavailable || observationFailed || invalidAction ? { recoveryPolicy: createRuntimeRecoveryPolicy({
          code: String(actionData!.reasonCode), kind: 'tool_precondition_failed', scope: 'runtime', severity: 'warning', retryable: true,
          action: 'observe_browser_state', title: invalidAction ? 'Browser action could not start' : targetUnavailable ? 'Browser target could not be resolved' : 'Browser observation failed',
          summary: argumentCorrection ?? (invalidAction ? 'The action was not started. Correct its arguments or interaction state.' : targetUnavailable ? 'No input was dispatched. Observe the page and correct the locator.' : 'The read-only observation did not complete.'),
          modelInstruction: argumentCorrection ?? (invalidAction ? 'The action was not started. Use the returned reason to correct the arguments or observe the current dialog/file chooser before continuing.' : targetUnavailable ? 'No input was dispatched. Read a fresh snapshot, use the reported role and a unique visible target, then retry the corrected action. Other task work may continue.' : 'This read-only observation failed; it does not imply an unknown click or submission. Retry a fresh observation or inspect the page another way.'),
          userMessage: invalidAction ? '操作尚未开始，可按具体原因修正参数或重新观察页面。' : targetUnavailable ? '未找到唯一可见目标，尚未输入；可重新观察后修正定位。' : '页面观察未完成，可重新读取页面。',
        }) } : {}),
      auditEvents: [{ id: `browser-tool-${randomUUID()}`, capabilityId: request.capability.id, capabilityName: toolName, phase: ok ? 'tool.completed' : status === 'blocked' ? 'gate.blocked' : 'tool.failed', severity: ok ? 'info' : 'warn', timestamp: completedAt, ...(error ? { reason: error } : {}) }],
    }
  }
  const permissionState = options.permissionState, context = options.executionContext
  const canonical = createBuiltinCapability(toolName)
  if (!permissionState || !context || !options.baselineGrant || !options.providerToolCallIdentity
      || request.capability.name !== toolName || request.capability.id !== canonical.id || request.capability.kind !== 'builtin.tool'
      || !request.capability.enabled || !request.capability.mounted || !request.capability.audit.executable
      || !isCurrentMainWorkspaceToolExecutionContext(context) || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
      || context.sessionId !== request.sessionId || permissionState.sessionId !== request.sessionId || context.workspaceId !== permissionState.workspaceId
      || !consumeHbsBaselineToolExecutionGrant({ grant: options.baselineGrant, permissionState, providerToolCallIdentity: options.providerToolCallIdentity, capabilityId: request.capability.id, args: request.args })) {
    return settle('blocked', { reasonCode: 'browser_tool_authority_unavailable' }, 'browser_tool_authority_unavailable')
  }
  const sessionId = permissionState.sessionId
  const assertCurrent = () => {
    options.signal?.throwIfAborted()
    if (!isCurrentMainWorkspaceToolExecutionContext(context) || !revalidateHbsTurnPermissionStateFilesystem(permissionState)) throw new Error('browser_tool_authority_expired')
  }
  let completeControl: ((observed: boolean) => void) | undefined
  let observed = false
  try {
    assertCurrent()
    if (!await ensureBrowserControlPlugin()) throw new Error('browser_control_plugin_not_installed_or_enabled')
    assertCurrent()
    const browser = getBrowserWorkbenchHost()
    if (!browser.getState().enabled) throw new Error('browser_module_disabled')
    const args = request.args ?? {}
    if (toolName === 'present_browser') {
      const target = readBrowserPageTarget(args.target)
      if (args.presentation !== undefined && args.presentation !== 'silent' && args.presentation !== 'reveal' || args.follow !== undefined && typeof args.follow !== 'boolean' || args.label !== undefined && typeof args.label !== 'string') throw new Error('browser_presentation_invalid')
      const targetSessionId = target.engine === 'companion' ? sessionId : target.engine === 'embedded' ? browser.getState().tabs.find(tab => tab.id === target.tabId)?.sessionId : target.sessionId
      if (browser.hasPage(target)) {
        let owner = targetSessionId
        const visited = new Set<string>()
        while (owner && owner !== sessionId && !visited.has(owner)) { visited.add(owner); owner = readAgentTaskSessionRelation(getDb(), owner)?.parentSessionId }
        if (owner !== sessionId) throw new Error('browser_page_out_of_scope')
      }
      const receipt = await browser.presentPage({ sessionId, target, presentation: args.presentation === 'reveal' ? 'reveal' : 'silent', follow: args.follow === true, ...(typeof args.label === 'string' ? { label: args.label } : {}) }, options.signal)
      assertCurrent()
      return settle('completed', receipt)
    }
    const action = requiredString(args.action, 'action')
    const tabs = () => browser.getState().tabs.filter((tab) => tab.sessionId === sessionId)
    const identity = browserControllerIdentity(sessionId, permissionState.turnId, options.providerToolCallIdentity)
    const caller: BrowserLoginCaller = { ...identity, rootSessionId: identity.rootSessionId ?? sessionId, actor: identity.taskId ? 'agent-task' : 'main-agent', workspaceId: permissionState.workspaceId ?? '', label: getSessionById(sessionId)?.title || sessionId }
    const approvalOptions = { permissionState, providerToolCallIdentity: options.providerToolCallIdentity, signal: options.signal }
    const target = args.target && typeof args.target === 'object' && 'engine' in args.target ? readBrowserPageTarget(args.target) : undefined
    if (args.profileId !== undefined && (typeof args.profileId !== 'string' || !args.profileId.trim() || action !== 'open' || target || args.tabId !== undefined)) throw new Error('browser_page_target_invalid')
    if (target && args.tabId !== undefined && target.tabId !== args.tabId) throw new Error('browser_page_target_invalid')
    if (action.startsWith('record_') && args.target !== undefined && target?.engine !== 'embedded') {
      throw new Error('browser_recording_requires_embedded_tab')
    }
    const companionTarget = target?.engine === 'companion' ? target : undefined
    if (action === 'tabs') {
      await approveEmbeddedBrowserAction(request, browserActionEvidence('embedded', action, args, null), approvalOptions)
      assertCurrent()
      return settle('completed', { companionTabs: currentBrowserCompanion()?.state().profiles.flatMap(profile => profile.tabs) ?? [], tabs: tabs().map(tab => tab.privatePage ? { id: tab.id, privatePage: true, url: tab.url ? new URL(tab.url).origin : null, sessionId: tab.sessionId, workspaceId: tab.workspaceId } : tab) })
    }
    if (action === 'login_options' || action === 'request_login') {
      const target = readBrowserPageTarget(args.target ?? { engine: 'embedded', tabId: requiredString(args.tabId, 'tabId') })
      if (target.engine === 'companion') throw new Error('browser_private_service_unavailable')
      const assertLogin = () => { assertCurrent(); if (!getBrowserControlToolDefinition('browser') || !browser.getState().enabled) throw new Error('browser_control_plugin_not_installed_or_enabled'); const owned = target.engine === 'embedded' ? tabs().some(tab => tab.id === target.tabId) : target.sessionId === sessionId && browser.hasPage(target); if (!owned) throw new Error('browser_page_out_of_scope') }
      assertLogin()
      const accounts = getBrowserAccountWorkflow()
      if (action === 'login_options') { const hint = await accounts.hint(target, caller); assertLogin(); return settle('completed', { authenticationHint: hint ?? null }) }
      const result = await accounts.request({ target, accountId: requiredString(args.accountId, 'accountId'), purpose: typeof args.purpose === 'string' ? args.purpose : '', caller, assertCurrent: assertLogin, signal: options.signal })
      return settle('completed', result)
    }
    if (typeof args.profileId === 'string') {
      await approveEmbeddedBrowserAction(request, browserActionEvidence('companion', 'open', args, null), approvalOptions)
      assertCurrent()
      return settle('completed', await browserCompanion().create(args.profileId, requiredString(args.url, 'url')))
    }
    if (companionTarget && ['open','back','forward','reload','close','stop'].includes(action)) {
      const service = browserCompanion(), tab = service.tab(companionTarget)
      if (!tab || tab.phase === 'human' || tab.phase === 'paused') throw new Error('browser_user_takeover')
      if (tab.control?.observationRequired && action !== 'stop') throw new Error('browser_observation_required')
      await approveEmbeddedBrowserAction(request, browserActionEvidence('companion', action, args, { tabId: tab.target.tabId, documentRevision: tab.documentRevision, url: tab.url, element: null }), approvalOptions)
      assertCurrent()
      if (service.tab(companionTarget) !== tab) throw new Error('browser_action_target_changed')
      if (action === 'close' || action === 'stop') await service.control(companionTarget, action === 'close' ? 'close' : 'finish')
      else await service.navigate(companionTarget, action, args.url, assertCurrent)
      return settle('completed', { target: companionTarget })
    }
    if (companionTarget && ['downloads','download_control','download'].includes(action)) throw new Error('browser_download_out_of_scope')
    if (target?.engine === 'headless') throw new Error('browser_page_out_of_scope')
    if (action === 'downloads') {
      await approveEmbeddedBrowserAction(request, browserActionEvidence('embedded', action, args, null), approvalOptions)
      assertCurrent()
      return settle('completed', browser.listDownloads(args.tabId === undefined ? undefined : requiredString(args.tabId, 'tabId'), sessionId))
    }
    if (action === 'download_control') {
      const id = requiredString(args.downloadId, 'downloadId')
      if (!browser.listDownloads(undefined, sessionId).downloads.some((entry) => entry.id === id)) throw new Error('browser_download_out_of_scope')
      if (args.downloadAction !== 'cancel' && args.downloadAction !== 'pause' && args.downloadAction !== 'resume') throw new Error('browser_download_action_invalid')
      return settle('completed', browser.controlDownload(id, args.downloadAction))
    }
    if (action === 'open' && args.tabId === undefined && !target) {
      await browser.waitForSessionControl(sessionId, options.signal)
      const tab = await browser.createSessionTab({ url: requiredString(args.url, 'url'), sessionId, workspaceId: context.workspaceId ?? '' }, options.signal,
        browserControllerIdentity(sessionId, permissionState.turnId, options.providerToolCallIdentity))
      assertCurrent()
      return settle(tab.lastError ? 'failed' : 'completed', { tab }, tab.lastError ?? undefined)
    }
    const tabId = target?.tabId ?? requiredString(args.tabId, 'tabId')
    const assertTab = () => { assertCurrent(); if (companionTarget ? !browserCompanion().tab(companionTarget) : !tabs().some((tab) => tab.id === tabId)) throw new Error('browser_tab_out_of_scope') }
    assertTab()
    if (!companionTarget) await browser.waitForSessionControl(sessionId, options.signal)
    assertTab()
    if (companionTarget) {
      completeControl = observed => { if (observed) currentBrowserCompanion()?.completeObservation(companionTarget, identity.callId) }
    } else {
      browser.beginControl(tabId, identity, action === 'snapshot' || action === 'screenshot' || action === 'stop')
      completeControl = observed => browser.completeControl(tabId, identity.callId, observed)
    }
    if (action === 'open') {
      await browser.open({ tabId, url: requiredString(args.url, 'url') }, options.signal); assertTab()
      const tab = tabs().find((tab) => tab.id === tabId)!
      return settle(tab.lastError ? 'failed' : 'completed', { tab }, tab.lastError ?? undefined)
    }
    if (action === 'close') { browser.closeTab(tabId); return settle('completed', { tabId, closed: true }) }
    if (action === 'stop') { await browser.controlPage(tabId, 'finish'); return settle('completed', { tabId, stopped: true }) }
    if (action === 'back' || action === 'forward' || action === 'reload') {
      if (!browser.tryNavigate(action, tabId)) {
        return settle('failed', { tabId, action, executed: false, outcome: 'not-started', reasonCode: 'browser_navigation_unavailable' }, 'browser_navigation_unavailable')
      }
      return settle('completed', { tabId, action, executed: true })
    }
    if (action === 'download') {
      const url = requiredString(args.url, 'url')
      const tab = tabs().find(tab => tab.id === tabId)!
      const approvalController = new AbortController()
      const abortApproval = () => approvalController.abort(options.signal?.reason)
      options.signal?.addEventListener('abort', abortApproval, { once: true })
      if (options.signal?.aborted) abortApproval()
      const changed = () => {
        const current = tabs().find(tab => tab.id === tabId)
        return !current || current.documentRevision !== tab.documentRevision || current.url !== tab.url
          || current.control?.revision !== tab.control?.revision || current.control?.owner.callId !== tab.control?.owner.callId
          || current.control?.phase !== 'running'
      }
      const unsubscribe = browser.subscribeState(() => { if (changed()) approvalController.abort(new Error('browser_action_target_changed')) })
      try {
        await approveEmbeddedBrowserAction(request, browserActionEvidence('embedded', action, args, { tabId, documentRevision: tab.documentRevision ?? 0, url: tab.url ?? '', element: null }), { ...approvalOptions, signal: approvalController.signal })
      } catch (error) {
        if (approvalController.signal.aborted && !options.signal?.aborted) return settle('failed', { reasonCode: 'browser_action_target_changed', executed: false, targetStarted: false, outcome: 'not-started' }, 'browser_action_target_changed')
        throw error
      } finally {
        unsubscribe()
        options.signal?.removeEventListener('abort', abortApproval)
      }
      assertTab()
      if (approvalController.signal.aborted || changed()) return settle('failed', { reasonCode: 'browser_action_target_changed', executed: false, targetStarted: false, outcome: 'not-started' }, 'browser_action_target_changed')
      browser.downloadUrl(tabId, url); return settle('completed', { tabId, started: true, ...browser.listDownloads(tabId, sessionId) })
    }
    let input: ReturnType<typeof parseBrowserActionRequest>
    try { input = parseBrowserActionRequest({ ...args, tabId, target: target ? undefined : args.target, files: undefined }) }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return settle('failed', { action, reasonCode: message, error: message, executed: false, outcome: 'not-started' }, message)
    }
    if (action === 'upload') {
      if (!Array.isArray(args.files) || !args.files.every((file): file is string => typeof file === 'string' && file.length > 0)) throw new Error('browser_upload_paths_required')
      const authority = getWorkspaceFilesystemAuthorityPort()
      input.files = args.files.map((filename) => {
        const target = authority.resolvePathWithinToolExecutionContext(context, filename, 'read')
        return withCheckedHostReadableFile({ context, target,
          validateResolvedPath: (resolved) => {
            assertCurrent()
            const decision = evaluateHbsTurnFilesystemPathAccess({ permissionState, operation: 'read', canonicalPath: resolved.absolutePath })
            if (decision.decision !== 'allow') throw new Error(decision.reasonCode)
          },
          read: ({ descriptor, resolvedPath }) => {
            const bytes = fs.readFileSync(descriptor)
            return { name: path.basename(resolvedPath.absolutePath), mimeType: uploadCodec.detectMimeType(resolvedPath.absolutePath, bytes.subarray(0, 512)), content: bytes.toString('base64') }
          },
        })
      })
    }
    assertTab()
    let approvalFailure: BrowserActionApprovalFailure | undefined
    const authorize: import('@shared/browser/browserControlPlugin').BrowserActionAuthorizer = async (observation, signal) => {
      try {
        assertTab()
        await approveEmbeddedBrowserAction(request, browserActionEvidence(companionTarget ? 'companion' : 'embedded', action, args, observation), { ...approvalOptions, signal })
        assertTab()
      } catch (error) {
        if (error instanceof BrowserActionApprovalError) approvalFailure = error.failure
        throw error
      }
    }
    const result = companionTarget
      ? await browserCompanion().perform(companionTarget, input, assertTab, authorize, identity, options.signal)
      : await browser.performAction(input, options.signal, assertTab, authorize)
    if (approvalFailure && result.outcome === 'not-started') return settle(approvalFailure.approvalStatus === 'denied' ? 'blocked' : 'failed', { ...result, ...approvalFailure }, approvalFailure.message)
    if (result.ok && !companionTarget && result.recording) {
      assertTab()
      return settle('completed', { action, tabId, ...result.recording })
    }
    if (result.screenshotDataUrl) {
      const { screenshotDataUrl, ...metadata } = result
      if (!options.onProviderMediaReady) return settle('failed', { ...metadata, imageAvailable: false }, 'browser_provider_image_sink_unavailable')
      const image = createProviderImageSidecar(Buffer.from(screenshotDataUrl.slice(screenshotDataUrl.indexOf(',') + 1), 'base64'))
      try { assertCurrent(); options.onProviderMediaReady(image) } catch (error) { image.dispose(); throw error }
      observed = result.ok && action === 'screenshot'
      return settle('completed', { ...metadata, imageAvailable: true, mimeType: image.mediaType, byteLength: image.byteLength, width: image.width, height: image.height })
    }
    let authenticationHint: unknown
    if (!companionTarget && result.ok && action === 'snapshot') try { authenticationHint = await getBrowserAccountWorkflow().hint({ engine: 'embedded', tabId }, caller) } catch { /* A missing/locked account vault does not disable ordinary browsing. */ }
    assertTab()
    observed = result.ok && action === 'snapshot' && result.snapshot !== undefined
    return settle(result.ok ? 'completed' : 'failed', authenticationHint ? { ...result, authenticationHint } : result, result.reasonCode)
  } catch (error) {
    if (error instanceof BrowserActionApprovalError) return settle(error.failure.approvalStatus === 'denied' ? 'blocked' : 'failed', { ...error.failure, outcome: 'not-started' }, error.failure.message)
    if (error instanceof MissingBrowserToolArgument) return settle('failed', {
      reasonCode: BROWSER_TOOL_ARGUMENT_REQUIRED, error: error.message, argumentName: error.argumentName, outcome: 'not-started', executed: false,
    }, BROWSER_TOOL_ARGUMENT_REQUIRED)
    const message = error instanceof Error ? error.message : String(error)
    const reason = options.signal?.aborted ? 'browser_tool_cancelled' : /^[a-z][a-z0-9_]+$/.test(message) ? message : 'browser_tool_failed'
    return settle('failed', { reasonCode: reason, error: message }, reason)
  } finally {
    completeControl?.(observed)
  }
}
