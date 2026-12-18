// SPDX-License-Identifier: MPL-2.0
import { app, type BrowserWindow } from 'electron'
import { APPROVAL_REVIEW_CHANGED_CHANNEL } from '@shared/permissions/approvalReview'
import { detectAppLocale, isAppLocale } from '@shared/i18n/core'
import { installApprovalReviewDisplaySink } from '../../tools/permissions/approval-review-display'
import { SettingsApprovalHost, installSettingsApprovalHost } from '../../config/settings-approval-host'

import { HBS_PERMISSION_REQUEST_HOOK_COMPLETED_CHANNEL } from '@shared/permissions/permissionRequestHookEvents'
import type { RespondHbsToolApprovalResult } from '@shared/permissions/toolApprovals'
import { loadConfig, updateConfig, registerRuntimeConfigurationListener } from '../../config/config-store'
import { registerProviderCredentialOwnerListener } from '../../providers/auth/provider-auth-store'
import { createHbsModelApprovalReviewer } from '../../tools/permissions/approval-reviewer'
import type { HbsCommandApprovalRequester } from '../../tools/permissions/command-approval-request'
import {
  installHbsExecPolicyPersistence,
} from '../../tools/permissions/exec-policy'
import {
  installHbsPermissionRequestHookCompletedSink,
  installHbsPermissionRequestHookConfig,
} from '../../tools/permissions/permission-request-hook-runtime'
import { HbsToolApprovalCoordinator, type HbsToolApprovalCoordinatorOptions } from '../../tools/permissions/tool-approval-coordinator'
import { HumanToolApprovalHost, installHumanToolApprovalHost } from '../../tools/permissions/human-tool-approval-host'
import { HbsMcpStrictAutoReviewHost, installHbsMcpStrictAutoReviewHost } from '../../tools/mcp/mcp-strict-auto-review'
import { installHbsMcpToolApprovalPersistence } from '../../tools/mcp/mcp-tool-approval-memory'
import { isHostPinnedAppUrl, type HostPinnedAppLocation } from '../../host/host-pinned-app-location'
import {
  createProviderOwnedGuardianCompletionOwner,
} from './provider-owned-guardian-completion'
import { installApprovalReviewPreparation } from '../../tools/permissions/approval-review-preparation'
import { registerMainSessionRuntimeAuthorityRevoker } from '../../persistence/session-runtime-authority-lifecycle'
import { invalidateApprovalReviewerOwners } from '../../tools/permissions/approval-review-turn-binding'
import { createGrokBuildPermissionDialog } from './grok-build-permission-dialog'

type ChatPermissionApprovalHost = Readonly<{
  cancelSession(sessionId: string): void
  cancelAll(): void
  respond(payload: unknown): RespondHbsToolApprovalResult
}>

type ChatCommandApprovalHost = ChatPermissionApprovalHost & Readonly<{
  request: HbsCommandApprovalRequester
}>

type ChatPermissionRuntimeHosts = Readonly<{
  reviewer?: Readonly<{ cancelSession(sessionId: string): void; cancelAll(): void; close(): void }>
  command: ChatCommandApprovalHost
  mcp: ChatPermissionApprovalHost
  settings?: ChatPermissionApprovalHost
  appActions?: ChatPermissionApprovalHost
}>

type ChatShutdownCleanupRunner = (label: string, cleanup: () => void) => void

export function createChatPermissionHostController(hosts: ChatPermissionRuntimeHosts) {
  return Object.freeze({
    requestCommandApproval: hosts.command.request,
    cancelSession(sessionId: string): void {
      hosts.reviewer?.cancelSession(sessionId)
      hosts.command.cancelSession(sessionId)
      hosts.mcp.cancelSession(sessionId)
      hosts.settings?.cancelSession(sessionId)
      hosts.appActions?.cancelSession(sessionId)
    },
    cancelAll(): void {
      hosts.reviewer?.cancelAll()
      hosts.command.cancelAll()
      hosts.mcp.cancelAll()
      hosts.settings?.cancelAll()
      hosts.appActions?.cancelAll()
    },
    respond(payload: unknown): RespondHbsToolApprovalResult {
      const commandResponse = hosts.command.respond(payload)
      if (commandResponse.ok) return commandResponse
      const settingsResponse = hosts.settings?.respond(payload)
      if (settingsResponse?.ok) return settingsResponse
      const appResponse = hosts.appActions?.respond(payload)
      return appResponse?.ok ? appResponse : hosts.mcp.respond(payload)
    },
    runShutdownCleanup(run: ChatShutdownCleanupRunner): void {
      if (hosts.reviewer) run('approval reviewer resources', () => hosts.reviewer!.close())
      run('tool approval cancellation', () => hosts.command.cancelAll())
      run('MCP approval cancellation', () => hosts.mcp.cancelAll())
      if (hosts.settings) run('settings approval cancellation', () => hosts.settings!.cancelAll())
      if (hosts.appActions) run('app action approval cancellation', () => hosts.appActions!.cancelAll())
    },
  })
}

type CreateChatPermissionRuntimeControllerOptions = Readonly<{
  getMainWindow: () => BrowserWindow | null
  getHostPinnedAppLocation: () => HostPinnedAppLocation | null
  interruptReviewerTurn: NonNullable<HbsToolApprovalCoordinatorOptions['interruptReviewerTurn']>
}>

export function createChatPermissionRuntimeController(
  options: CreateChatPermissionRuntimeControllerOptions,
) {
  const isWindowTrusted = (window: BrowserWindow): boolean => {
    const webContents = window.webContents
    const pinnedAppLocation = options.getHostPinnedAppLocation()
    return options.getMainWindow() === window
      && !window.isDestroyed()
      && !webContents.isDestroyed()
      && isHostPinnedAppUrl(webContents.getURL(), pinnedAppLocation)
      && isHostPinnedAppUrl(webContents.mainFrame.url, pinnedAppLocation)
  }
  const requestGrokBuildToolPermission = createGrokBuildPermissionDialog({
    getMainWindow: options.getMainWindow,
    isWindowTrusted,
    getLocale: () => {
      const preference = loadConfig(['localePreference']).localePreference
      return isAppLocale(preference)
        ? preference : detectAppLocale(app.getPreferredSystemLanguages?.() ?? app.getLocale())
    },
  })

  const sampling = createProviderOwnedGuardianCompletionOwner()
  const detachPreparation = installApprovalReviewPreparation(sampling.prewarm)
  const detachRevocation = registerMainSessionRuntimeAuthorityRevoker(event => sampling.cancelSession(event.sessionId))
  const detachConfiguration = registerRuntimeConfigurationListener(change => {
    invalidateApprovalReviewerOwners(change.providers)
    if (change.providers) change.providers.forEach(provider => sampling.cancelProvider(provider))
    else sampling.cancelAll()
  })
  const detachCredentials = registerProviderCredentialOwnerListener(provider => {
    invalidateApprovalReviewerOwners([provider])
    sampling.cancelProvider(provider)
  })
  const modelApprovalReviewer = createHbsModelApprovalReviewer({
    complete: async (input) => await sampling.complete({
      kind: 'approval-reviewer',
      request: input,
    }),
  })
  installApprovalReviewDisplaySink(event => {
    const window = options.getMainWindow()
    if (window && isWindowTrusted(window) && !window.webContents.isDestroyed()) window.webContents.send(APPROVAL_REVIEW_CHANGED_CHANNEL, event)
  })

  const command = new HbsToolApprovalCoordinator({
    getMainWindow: options.getMainWindow,
    isWindowTrusted,
    reviewer: modelApprovalReviewer,
    interruptReviewerTurn: options.interruptReviewerTurn,
  })
  const settings = new SettingsApprovalHost({ getMainWindow: options.getMainWindow, isWindowTrusted, reviewer: modelApprovalReviewer })
  const appActions = new HumanToolApprovalHost({ getMainWindow: options.getMainWindow, isWindowTrusted })
  installHumanToolApprovalHost(appActions)
  installSettingsApprovalHost(settings)
  const mcp = new HbsMcpStrictAutoReviewHost({
    reviewer: modelApprovalReviewer,
    getMainWindow: options.getMainWindow,
    isWindowTrusted,
  })
  installHbsMcpStrictAutoReviewHost(mcp)

  installHbsMcpToolApprovalPersistence({
    load: () => loadConfig().mcpToolApprovals ?? {},
    save: (value) => { updateConfig({ mcpToolApprovals: value }) },
  })
  installHbsExecPolicyPersistence({
    load: () => loadConfig().execPolicyAllowPrefixes ?? [],
    save: (value) => { updateConfig({ execPolicyAllowPrefixes: value }) },
    loadHostExecutables: () => loadConfig().execPolicyHostExecutables ?? {},
  })
  installHbsPermissionRequestHookConfig(
    () => loadConfig().permissionRequestHooks ?? [],
  )
  installHbsPermissionRequestHookCompletedSink((event) => {
    const window = options.getMainWindow()
    if (!window || !isWindowTrusted(window) || window.webContents.isDestroyed()) return
    window.webContents.send(HBS_PERMISSION_REQUEST_HOOK_COMPLETED_CHANNEL, event)
  })

  const controller = createChatPermissionHostController({ command, mcp, settings, appActions, reviewer: {
    cancelSession: sampling.cancelSession,
    cancelAll: sampling.cancelAll,
    close: () => { detachPreparation(); detachRevocation(); detachConfiguration(); detachCredentials(); sampling.close() },
  } })
  return Object.freeze({ ...controller, requestGrokBuildToolPermission })
}
