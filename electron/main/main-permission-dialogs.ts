// SPDX-License-Identifier: MPL-2.0
import { dialog } from 'electron'

import type { ResolvedThemePreset } from '@shared/app/productBootstrap'
import type {
  HbsPermissionConfirmationBullet,
  HbsPermissionConfirmationPrompt,
} from '@shared/permissions/permissionConfirmation'
import type { createTranslator } from '@shared/i18n/core'
import type { AppLocale } from '@shared/i18n/localeContract'
import type { HbsPermissionConfirmationWindowHost } from './main-permission-confirmation-window'
import type {
  HbsPermissionProfileConfirmationOutcome,
  HbsPermissionProfileConfirmationPrompt,
  HbsWorkspaceRootSelectionConfirmationPrompt,
  ConfirmHbsPermissionProfileChange,
  ConfirmHbsWorkspaceRootSelectionChange,
} from '../ipc/runtime/permission-handler'

export interface MainHbsPermissionDialogs {
  readonly confirmPermissionProfileChange: ConfirmHbsPermissionProfileChange
  readonly confirmWorkspaceRootSelectionChange: ConfirmHbsWorkspaceRootSelectionChange
}

const DECLINED: HbsPermissionProfileConfirmationOutcome = Object.freeze({
  confirmed: false,
  rememberFullAccess: false,
})

/** Owns the Host confirmation copy and button-to-decision projection. */
export function createMainHbsPermissionDialogs(options: Readonly<{
  getTranslator: () => ReturnType<typeof createTranslator>
  getLocale?: () => AppLocale
  /** Main 管理的授权窗口；缺席或建窗失败时退回原生确认，不因 UI 故障放行。 */
  confirmationWindow?: HbsPermissionConfirmationWindowHost
  getTheme?: () => ResolvedThemePreset
}>): MainHbsPermissionDialogs {
  const confirmPermissionProfileChange = async (
    prompt: Readonly<HbsPermissionProfileConfirmationPrompt>,
  ): Promise<HbsPermissionProfileConfirmationOutcome> => {
    const t = options.getTranslator()
    const fullAccess = prompt.targetProfileId === ':danger-full-access'
    const reviewerMode = prompt.targetApprovalReviewer === 'reviewer'
    const customProfile = prompt.targetProfileKind === 'custom'
    const customDetail = customProfile
      ? `\n\nProfile: ${prompt.targetProfileId}${prompt.targetDescription ? `\nDescription: ${JSON.stringify(prompt.targetDescription)}` : ''}${prompt.targetScopeSummary ? `\n\n${prompt.targetScopeSummary}` : ''}`
      : ''
    const title = t(fullAccess
      ? 'permissions.confirm.fullAccessTitle'
      : reviewerMode
        ? 'permissions.confirm.approveForMeTitle'
        : 'permissions.confirm.workspaceTitle')
    const message = t(fullAccess
      ? 'permissions.confirm.fullAccessMessage'
      : reviewerMode
        ? 'permissions.confirm.approveForMeMessage'
        : 'permissions.confirm.workspaceMessage')
    const detail = `${t(fullAccess
      ? 'permissions.confirm.fullAccessDetail'
      : reviewerMode
        ? 'permissions.confirm.approveForMeDetail'
        : 'permissions.confirm.workspaceDetail')}${customDetail}`
    const confirmLabel = t(fullAccess
      ? 'permissions.confirm.enableFullAccess'
      : reviewerMode
        ? 'permissions.confirm.enableApproveForMe'
        : 'permissions.confirm.enableWorkspace')
    const cancelLabel = t('permissions.confirm.cancel')
    // 免确认授权只对内建的完全访问档位开放：自定义档位的正文每次都不同，跳过等于藏起变化。
    const offersRemember = fullAccess && !customProfile

    if (options.confirmationWindow) {
      const bullets: readonly HbsPermissionConfirmationBullet[] = fullAccess
        ? Object.freeze([
            { icon: 'files', title: t('permissions.confirm.fullAccessFilesTitle'), description: t('permissions.confirm.fullAccessFilesDetail') },
            { icon: 'terminal', title: t('permissions.confirm.fullAccessCommandsTitle'), description: t('permissions.confirm.fullAccessCommandsDetail') },
            { icon: 'network', title: t('permissions.confirm.fullAccessNetworkTitle'), description: t('permissions.confirm.fullAccessNetworkDetail') },
          ] as const)
        : Object.freeze([])
      const locale = options.getLocale?.()
      const projection: Omit<HbsPermissionConfirmationPrompt, 'requestId'> = {
        tone: fullAccess ? 'danger' : 'question',
        title,
        message,
        detail,
        bullets,
        confirmLabel,
        cancelLabel,
        theme: options.getTheme?.() ?? 'light',
        ...(locale ? { locale } : {}),
        windowTitle: t('electronUi.permissionConfirmWindowTitle', { appName: t('common.appName') }),
        ...(offersRemember
          ? {
              remember: Object.freeze({
                label: t('permissions.confirm.rememberFullAccess'),
                detail: t('permissions.confirm.rememberFullAccessDetail'),
              }),
            }
          : {}),
      }
      const outcome = await options.confirmationWindow.prompt(prompt.parentWindow, projection)
      if (outcome) {
        return Object.freeze({
          confirmed: outcome.confirmed,
          rememberFullAccess: outcome.confirmed && offersRemember && outcome.rememberFullAccess,
        })
      }
    }

    if (prompt.parentWindow.isDestroyed()) return DECLINED
    const result = await dialog.showMessageBox(prompt.parentWindow, {
      type: fullAccess ? 'warning' : 'question',
      title,
      message,
      detail,
      buttons: [cancelLabel, confirmLabel],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      ...(offersRemember
        ? {
            checkboxLabel: t('permissions.confirm.rememberFullAccess'),
            checkboxChecked: false,
          }
        : {}),
    })
    if (result.response !== 1) return DECLINED
    return Object.freeze({
      confirmed: true,
      rememberFullAccess: offersRemember && result.checkboxChecked === true,
    })
  }

  const confirmWorkspaceRootSelectionChange = async (
    prompt: Readonly<HbsWorkspaceRootSelectionConfirmationPrompt>,
  ): Promise<boolean> => {
    const t = options.getTranslator()
    const detail = prompt.roots.map((root, index) => (
      `${index + 1}. ${root.workspaceId}\n${root.canonicalPath}`
    )).join('\n\n')
    const result = await dialog.showMessageBox(prompt.parentWindow, {
      type: 'warning',
      title: t('electronUi.confirmWorkspaceRootsTitle'),
      message: t(
        prompt.roots.length === 1
          ? 'electronUi.confirmWorkspaceRootsMessageSingle'
          : 'electronUi.confirmWorkspaceRootsMessagePlural',
        { count: prompt.roots.length },
      ),
      detail,
      buttons: [t('permissions.confirm.cancel'), t('electronUi.confirmWorkspaceRootsConfirm')],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    return result.response === 1
  }

  return Object.freeze({
    confirmPermissionProfileChange,
    confirmWorkspaceRootSelectionChange,
  })
}
