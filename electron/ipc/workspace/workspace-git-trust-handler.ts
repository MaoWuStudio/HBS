// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../../services/host/platform-composition'
import { app, dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { createTranslator, detectAppLocale } from '@shared/i18n/core'
import { WORKSPACE_GIT_TRUST_CHANNELS } from '@shared/workspace/workspaceGitTrust'
import { loadLocalePreference } from '../../services/config/config-store'
import { WorkspaceGitUserTrustService } from '../../services/workspace/git/workspace-git-user-trust-service'

function workspaceIdFrom(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('workspace_git_trust_request_invalid')
  const record = input as Record<string, unknown>
  if (Object.keys(record).some(key => key !== 'workspaceId') || typeof record.workspaceId !== 'string'
    || !record.workspaceId.trim() || /[\u0000-\u001f\u007f]/u.test(record.workspaceId)) {
    throw new Error('workspace_git_trust_request_invalid')
  }
  return record.workspaceId
}

const { absoluteKey: comparablePath } = workspacePlatform

export function registerWorkspaceGitTrustHandlers(host: {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown): unknown
  resolveWorkspace(input: { workspaceId: string }): { id: string; path: string }
  windowGetter(): BrowserWindow | null
  assertCurrent(event: IpcMainInvokeEvent): void
}) {
  const service = new WorkspaceGitUserTrustService()
  host.handle(WORKSPACE_GIT_TRUST_CHANNELS.read, async (event, input) => {
    const workspaceId = workspaceIdFrom(input)
    const workspace = host.resolveWorkspace({ workspaceId })
    const state = await service.inspect(workspace.path)
    host.assertCurrent(event)
    if (comparablePath(host.resolveWorkspace({ workspaceId }).path) !== comparablePath(workspace.path)) {
      throw new Error('workspace_git_trust_workspace_changed')
    }
    return state
  })
  host.handle(WORKSPACE_GIT_TRUST_CHANNELS.prepare, async (event, input) => {
    const workspaceId = workspaceIdFrom(input)
    const workspace = host.resolveWorkspace({ workspaceId })
    const window = host.windowGetter()
    if (!window || window.isDestroyed()) throw new Error('workspace_git_trust_window_unavailable')
    const assertCurrent = () => {
      host.assertCurrent(event)
      if (host.windowGetter() !== window || window.isDestroyed()) throw new Error('workspace_git_trust_window_unavailable')
      const current = host.resolveWorkspace({ workspaceId })
      if (current.id !== workspace.id || comparablePath(current.path) !== comparablePath(workspace.path)) {
        throw new Error('workspace_git_trust_workspace_changed')
      }
    }
    return service.prepare(workspace.path, async state => {
      assertCurrent()
      const preference = loadLocalePreference()
      const locale = preference === 'system'
        ? detectAppLocale(app.getPreferredSystemLanguages?.() ?? app.getLocale())
        : preference
      const t = createTranslator(locale)
      const result = await dialog.showMessageBox(window, {
        type: 'warning',
        title: t('gitTrust.confirmTitle'),
        message: state.trustPath,
        detail: t('gitTrust.confirmBody'),
        buttons: [t('gitTrust.cancel'), t('gitTrust.confirm')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      if (result.response !== 1) return false
      assertCurrent()
      return true
    }, assertCurrent)
  })
}
