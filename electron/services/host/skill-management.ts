// SPDX-License-Identifier: MPL-2.0
import { PluginManagementService, installPluginManagementService } from '../extensions/plugin-management'
import { bindMarketplaceServers } from '../extensions/marketplace-bindings'
import { app, type BrowserWindow } from 'electron'
import path from 'node:path'
import { SETTINGS_CHANGED_CHANNEL, type SettingsChangedEvent } from '@shared/settings/settingsOperations'
import { formatExtensionLocalePreference } from '@shared/i18n/core'
import { SkillManagementService, installSkillManagementService } from '../assets/skill-management'
import { saveLocalePreference, loadConfig } from '../config/config-store'
import { readDiscoveryPreferences } from '@shared/extensions/pluginDiscovery'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { createHostLanguagePackBatchTranslator } from '../extensions/language-pack-translation-model'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { readHostAssetInventory } from '../assets/host-asset-inventory'
import { notifyExtensionInventoryChanged } from '../extensions/extension-inventory-notification'
import { isHostPinnedAppUrl, type HostPinnedAppLocation } from './host-pinned-app-location'
import { currentServiceConfigurationService } from '../config/service-configuration'

/** Model requests reach this owner through the existing session approval binding. */
export function registerSkillManagementService(
  getWindow: () => BrowserWindow | null,
  location: HostPinnedAppLocation | null,
  onLocalePreferenceChanged?: (preference: string) => void,
) {
  const release = installSkillManagementService(new SkillManagementService({
    manager: getExtensionManager, stagingRoot: path.join(resolveAppStorageBaseDir(), 'package-preparation', 'skills'),
    inventory: context => readHostAssetInventory({ kinds: ['skill'], workspacePath: context.workspacePath, ...(context.sessionId ? { sessionId: context.sessionId } : {}) }),
    changed: () => notifyExtensionInventoryChanged(getWindow, location),
  }))
  const releasePlugins = installPluginManagementService(new PluginManagementService({
    manager: getExtensionManager, stagingRoot: path.join(resolveAppStorageBaseDir(), 'package-preparation', 'plugins'),
    changed: () => notifyExtensionInventoryChanged(getWindow, location),
    connectionAvailability: (entry, context) => currentServiceConfigurationService()?.pluginConnectionAvailability(entry, context),
    listConnections: async context => {
      const service = currentServiceConfigurationService()
      if (!service) return []
      return service.connections(context)
    },
    configureService: async (request, context) => {
      const service = currentServiceConfigurationService()
      if (!service) return { status: 'failed', message: 'service_configuration_owner_unavailable' }
      return service.execute(request, context)
    },
    bindMarketplaceServers,
    discoveryRules: () => readDiscoveryPreferences(loadConfig(['pluginDiscovery']).pluginDiscovery).rules,
    createLanguagePackTranslator: context => createHostLanguagePackBatchTranslator(context.sessionId),
    activateLanguagePack: (extensionId, locale) => {
      const preference = formatExtensionLocalePreference(extensionId, locale)
      const saved = saveLocalePreference(preference)
      const win = getWindow()
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location)) {
        win.webContents.send(SETTINGS_CHANGED_CHANNEL, {
          keys: ['localePreference'],
          values: { localePreference: saved },
        } satisfies SettingsChangedEvent)
      }
      onLocalePreferenceChanged?.(saved)
    },
  }))
  app.once('will-quit', () => { release(); releasePlugins() })
}
