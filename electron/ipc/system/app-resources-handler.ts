// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import {
  EXTERNAL_FILE_OPEN_ACK_CHANNEL,
  EXTERNAL_FILE_OPEN_CONSUME_CHANNEL,
  MANUAL_CATALOG_CHANNEL,
  MANUAL_READ_CHANNEL,
  PRODUCT_LINK_ACK_CHANNEL,
  PRODUCT_LINK_CONSUME_CHANNEL,
  PRODUCT_LINK_OPEN_CHANNEL,
} from '@shared/links/appResources'
import { parseHongbaoshuAddress } from '@shared/links/hongbaoshuAddress'
import type { ExternalFileOpenHost } from '../../services/app-resources/external-file-open-host'
import { installHostAppResourceService } from '../../services/app-resources/host-app-resources'
import { getExtensionManager } from '../../services/extensions/extension-manager-instance'
import type { ProductLinkHost } from '../../services/app-resources/product-link-host'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

export function registerAppResourcesHandlers(
  getWindow: () => BrowserWindow | null,
  location: HostPinnedAppLocation,
  links: ProductLinkHost,
  externalFiles?: ExternalFileOpenHost,
): void {
  const { manual } = installHostAppResourceService()
  ipcMain.handle(MANUAL_CATALOG_CHANNEL, async (event, rawLocale?: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const locale = typeof rawLocale === 'string' && rawLocale.trim() ? rawLocale.trim() : undefined
    let extensionArticles: Awaited<ReturnType<ReturnType<typeof getExtensionManager>['listEnabledExtensionManualDocs']>> = []
    try {
      extensionArticles = await getExtensionManager().listEnabledExtensionManualDocs(locale)
    } catch {
      extensionArticles = []
    }
    return manual.listCatalog({ locale, extensionArticles })
  })
  ipcMain.handle(MANUAL_READ_CHANNEL, async (event, raw: unknown, rawLocale?: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const address = parseHongbaoshuAddress(raw)
    if (address?.kind !== 'help') throw new Error('manual_address_invalid')
    const locale = typeof rawLocale === 'string' && rawLocale.trim() ? rawLocale.trim() : undefined
    const extMatch = /^extensions\/([^/]+)\/([^/]+)\.md$/u.exec(address.path)
    if (extMatch) {
      return getExtensionManager().readExtensionManualDoc(extMatch[1]!, extMatch[2]!, locale)
    }
    return manual.read(address.path)
  })
  ipcMain.handle(PRODUCT_LINK_OPEN_CHANNEL, (event, raw: unknown) => { assertHostPinnedMainFrame(event, getWindow, location); return links.accept(raw) })
  ipcMain.handle(PRODUCT_LINK_CONSUME_CHANNEL, (event) => { assertHostPinnedMainFrame(event, getWindow, location); return links.consume() })
  ipcMain.handle(PRODUCT_LINK_ACK_CHANNEL, (event, id: unknown) => { assertHostPinnedMainFrame(event, getWindow, location); links.acknowledge(id) })
  ipcMain.handle(EXTERNAL_FILE_OPEN_CONSUME_CHANNEL, (event) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return externalFiles ? externalFiles.consume() : []
  })
  ipcMain.handle(EXTERNAL_FILE_OPEN_ACK_CHANNEL, (event, id: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    externalFiles?.acknowledge(id)
  })
}
