// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { HEADLESS_BROWSER_MCP_ID } from '@shared/browser/headlessBrowser'
import { getHeadlessBrowserSetup, saveHeadlessBrowserSetup } from '../../services/browser/headless-browser-mcp'
import { closeMcpServerSessionConnections } from '../../services/tools/mcp/mcp-session-connections'
import { invalidateAllSessionRuntimeAssetInventories } from '../../services/harness/agents/agent-runtime-assembly'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

export function registerHeadlessBrowserHandlers(windowGetter: () => BrowserWindow | null, location: HostPinnedAppLocation): void {
  ipcMain.handle('browser-headless:get-setup', event => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    return getHeadlessBrowserSetup()
  })
  ipcMain.handle('browser-headless:save-setup', async (event, input: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    const result = await saveHeadlessBrowserSetup(input)
    invalidateAllSessionRuntimeAssetInventories()
    return result
  })
  ipcMain.handle('browser-headless:close-sessions', async event => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    await closeMcpServerSessionConnections(HEADLESS_BROWSER_MCP_ID)
  })
}
