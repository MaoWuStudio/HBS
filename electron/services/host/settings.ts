// SPDX-License-Identifier: MPL-2.0
import { app, type BrowserWindow } from 'electron'
import { SETTINGS_CHANGED_CHANNEL } from '@shared/settings/settingsOperations'
import { USER_PROFILE_CHANGED_CHANNEL } from '@shared/agents/userProfile'
import { INSTRUCTION_PREDICTION_CHANNELS } from '@shared/agents/instructionPrediction'
import type { ProductBootstrapState } from '@shared/app/productBootstrap'
import { AppSettingsService, installAppSettingsService } from '../config/app-settings-service'
import { SettingsRendererBridge } from '../config/settings-renderer-bridge'
import { SettingsDatabaseUnit } from '../config/settings-database-unit'
import { SettingsChangeStore } from '../persistence/database/settings-change-store'
import { getDb } from '../persistence/database/app-database'
import { loadProductBootstrap } from '../config/config-store'
import { loadUserProfile } from '../config/user-profile'
import { getInstructionPredictionState } from '../prediction/instruction-prediction-service'
import { currentChatTurnControlService } from '../harness/sessions/chat-turn-control-service'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { BUILTIN_THEME_CONTRIBUTIONS, BUILTIN_THEME_EXTENSION_ID } from '@shared/settings/builtinThemes'
import { isHostPinnedAppUrl, type HostPinnedAppLocation } from './host-pinned-app-location'

export function installHostSettings(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation | null, applyProductBootstrap: (snapshot: ProductBootstrapState) => void) {
  const trusted = (window: BrowserWindow) => window === getWindow() && !window.isDestroyed() && !window.webContents.isDestroyed()
    && isHostPinnedAppUrl(window.webContents.getURL(), location) && isHostPinnedAppUrl(window.webContents.mainFrame.url, location)
  const renderer = new SettingsRendererBridge(getWindow, trusted)
  const service = new AppSettingsService({
    store: new SettingsChangeStore(getDb), database: new SettingsDatabaseUnit(getDb), renderer,
    themeChoices: async () => [
      ...BUILTIN_THEME_CONTRIBUTIONS.map((theme) => ({ extensionId: BUILTIN_THEME_EXTENSION_ID, themeId: theme.id, label: theme.label })),
      ...(await getExtensionManager().list()).extensions.filter((extension) => extension.enabled)
        .flatMap((extension) => extension.contributes.themes.map((theme) => ({ extensionId: extension.id, themeId: theme.id, label: `${extension.name} · ${theme.label}` }))),
    ],
    apply: async (event) => {
      const errors: unknown[] = []
      if (event.keys.includes('conversation.runningSendMode')) {
        try { currentChatTurnControlService()?.preferencesChanged() } catch (error) { errors.push(error) }
      }
      // Headless installs Host owners only. Desktop still requires a pinned renderer.
      if (location === null) {
        if (errors.length) throw new AggregateError(errors, 'settings_saved_application_failed')
        return
      }
      const window = getWindow()
      if (!window || !trusted(window)) throw new Error('settings_saved_renderer_unavailable')
      let prediction: Awaited<ReturnType<typeof getInstructionPredictionState>> | undefined
      if (event.keys.some((key) => key.startsWith('instructionPrediction.'))) {
        try { prediction = await getInstructionPredictionState() } catch (error) { errors.push(error) }
        if (window !== getWindow() || !trusted(window)) throw new Error('settings_saved_renderer_unavailable')
      }
      if (event.keys.some((key) => key.startsWith('appearance.') && (key === 'appearance.themePreset' || key === 'appearance.fontScale' || key === 'appearance.extensionTheme' || key.startsWith('appearance.colors.')) || key.startsWith('windowBehavior.'))) {
        try { applyProductBootstrap(loadProductBootstrap()) } catch (error) { errors.push(error) }
      }
      if (event.keys.some((key) => key.startsWith('userProfile.'))) {
        try { window.webContents.send(USER_PROFILE_CHANGED_CHANNEL, loadUserProfile()) } catch (error) { errors.push(error) }
      }
      if (prediction) {
        try { window.webContents.send(INSTRUCTION_PREDICTION_CHANNELS.changed, prediction) } catch (error) { errors.push(error) }
      }
      try { window.webContents.send(SETTINGS_CHANGED_CHANNEL, event) } catch (error) { errors.push(error) }
      if (errors.length) throw new AggregateError(errors, 'settings_saved_application_failed')
    },
  })
  const release = installAppSettingsService(service)
  app.once('will-quit', release)
  return { service, renderer, trusted }
}
