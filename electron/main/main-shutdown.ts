// SPDX-License-Identifier: MPL-2.0
import { dialog, type BrowserWindow } from 'electron'
import { APP_SHUTDOWN_CHANNELS, type AppShutdownAction, type AppShutdownSnapshot } from '@shared/app/appShutdown'
import type { createTranslator } from '@shared/i18n/core'
import { CHAT_COMPOSER_DRAFT_FLUSH_CANCELLED_CHANNEL } from '@shared/chat/chatComposerDraft'
import { isHostPinnedAppUrl, type HostPinnedAppLocation } from '../services/host/host-pinned-app-location'
import { registerAppShutdownHandlers } from '../ipc/system/app-update-handler'
import { AppShutdownCoordinator } from '../services/config/app-shutdown-coordinator'
import { readAppShutdownActivity } from '../services/config/app-shutdown-activity'
import type { AppUpdateService } from '../services/config/app-update-service'

export function createMainShutdown(options: {
  window: () => BrowserWindow | null
  translator: () => ReturnType<typeof createTranslator>
  location: HostPinnedAppLocation
  updater: () => AppUpdateService | undefined
  saveDrafts: () => Promise<void>
  startQuit: (installOnExit: boolean) => void
}) {
  let ready = false
  let unresponsive = false
  let nativeOpen = false
  const pinnedWindow = () => {
    const win = options.window()
    return win && !win.isDestroyed() && !win.webContents.isDestroyed() &&
      isHostPinnedAppUrl(win.webContents.getURL(), options.location) ? win : null
  }
  function send(channel: string, state?: AppShutdownSnapshot) {
    try {
      pinnedWindow()?.webContents.send(channel, state)
    } catch (error) {
      ready = false
      console.warn('[Shutdown] Renderer unavailable:', error)
    }
  }
  const coordinator = new AppShutdownCoordinator({
    activity: readAppShutdownActivity,
    downloadedVersion() {
      const state = options.updater()?.getState()
      return state?.status === 'downloaded' ? state.availableVersion ?? '' : null
    },
    recheckUpdate: async intent => options.updater()?.recheckForInstall(intent) ?? false,
    updateError: reason => options.translator()(`settings.update.${reason}`),
    saveDrafts: options.saveDrafts,
    resumeEditing() {
      send(CHAT_COMPOSER_DRAFT_FLUSH_CANCELLED_CHANNEL)
    },
    changed(state) {
      if (ready) send(APP_SHUTDOWN_CHANNELS.changed, state)
      if (state.phase === 'confirm' || state.phase === 'failed') present(state)
    },
    commit(intent, installOnExit) {
      if (intent === 'update') return options.updater()?.restartAndInstall().status === 'installing'
      options.startQuit(installOnExit)
      return true
    },
  })
  const unregister = registerAppShutdownHandlers(options.window, options.location, coordinator, () => { ready = true })

  function present(state: AppShutdownSnapshot) {
    const win = pinnedWindow()
    if (win && ready && !unresponsive) {
      if (win.isMinimized()) win.restore()
      if (!win.isVisible()) win.show()
      return
    }
    if (!nativeOpen) void fallback(state)
  }

  // Minimal/failed renderers cannot display the workbench dialog. Use the same
  // revision-bound actions, including the existing emergency exit on draft failure.
  async function fallback(state: AppShutdownSnapshot) {
    nativeOpen = true
    const t = options.translator()
    const update = state.intent === 'update'
    const checking = state.phase === 'checking'
    const version = options.updater()?.getState().availableVersion
    const actions: [string, AppShutdownAction][] = [[t('settings.update.cancel'), 'cancel']]
    if (checking) {
      if (!update) actions.push([t('settings.update.quitWithoutUpdate'), 'now'])
    } else if (state.phase === 'failed') {
      if (!update || state.updateReady) actions.push([t(state.draftFailed ? 'settings.update.retrySave' : 'settings.update.retry'), 'retry'])
      if (!update && state.draftFailed) actions.push([t('settings.update.discard'), 'discard'])
    } else {
      if (state.taskCount) actions.push([t(update ? 'settings.update.later' : 'settings.update.quitLater'), 'after-tasks'])
      actions.push([t(update ? 'settings.update.now' : 'settings.update.quitNow'), 'now'])
    }
    let action: AppShutdownAction = 'cancel'
    try {
      const result = await dialog.showMessageBox({
        type: 'warning', message: state.error || t(checking ? 'settings.update.checkingDesc' : update ? 'settings.update.confirm' : 'settings.update.quit'),
        detail: [
          state.taskCount ? t(update ? 'settings.update.interrupt' : 'settings.update.interruptQuit', { count: state.taskCount }) : '',
          state.phase === 'confirm' && state.updateReady && version ? t('settings.update.readyTitle', { version }) : '',
          state.phase === 'confirm' && state.updateReady && !update ? t('settings.update.installOnQuit') : '',
        ].join(' ').trim(),
        buttons: actions.map(([label]) => label), defaultId: 0, cancelId: 0, noLink: true,
      })
      action = actions[result.response]?.[1] ?? 'cancel'
    } catch (error) {
      console.error('[Shutdown] Native confirmation unavailable:', error)
    } finally {
      nativeOpen = false
    }
    const next = coordinator.action(action, state.revision)
    if (!nativeOpen && next.phase === 'confirm' && next.revision !== state.revision) present(next)
  }

  return {
    request(intent: AppShutdownSnapshot['intent']) {
      const old = coordinator.getState()
      const state = coordinator.request(intent)
      if (state === old && (state.phase === 'confirm' || state.phase === 'failed' || state.phase === 'checking')) present(state)
    },
    resetRenderer() { ready = false; unresponsive = false },
    setUnresponsive(value: boolean) {
      unresponsive = value
      const state = coordinator.getState()
      if (value && (state.phase === 'confirm' || state.phase === 'failed')) present(state)
    },
    dispose() { unregister(); coordinator.dispose() },
  }
}
