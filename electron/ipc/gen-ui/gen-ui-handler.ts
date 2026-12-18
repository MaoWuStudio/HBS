// SPDX-License-Identifier: MPL-2.0
import { runtimeChannels } from '@shared/gen-ui/runtimePreview'
import { acceptRuntimeReply, setRuntimeRenderer } from '../../services/gen-ui/runtime-requests'
import { ipcMain, protocol, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron'
import {
  GEN_UI_CHANNELS,
  GEN_UI_RESOURCE_SCHEME,
  type GenUiOpenDocumentResult,
  type GenUiReadStateRequest,
  type GenUiStateSnapshot,
  type GenUiWriteStateRequest,
  type McpAppInitialToolFeed,
} from '@shared/chat/chatUiArtifactDelivery'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import {
  handleGenUiProtocolRequest,
  installGenUiFrameNavigationGuard,
  openGenUiDocument,
} from '../../services/gen-ui/gen-ui-protocol'
import { readGenUiState, writeGenUiState } from '../../services/gen-ui/gen-ui-state-store'
import {
  callMcpAppServerTool,
  listMcpAppServerResources,
  openMcpAppExternalLink,
  readMcpAppInitialFeed,
  readMcpAppServerResource,
} from '../../services/gen-ui/mcp-app-bridge'

export type GenUiIpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

function toErrorResult(error: unknown): GenUiIpcResult<never> {
  const message = error instanceof Error ? error.message : String(error)
  return {
    ok: false,
    error: {
      code: message.split(':')[0] || 'gen_ui_operation_failed',
      message,
    },
  }
}

export function registerGenUiHandlers(
  windowGetter: () => BrowserWindow | null,
  location: HostPinnedAppLocation,
): void {
  const guardedContents = new WeakSet<WebContents>()
  const ensureGuard = () => {
    const contents = windowGetter()?.webContents
    if (contents && !contents.isDestroyed() && !guardedContents.has(contents)) {
      guardedContents.add(contents)
      installGenUiFrameNavigationGuard(contents)
    }
  }

  const register = <T>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, raw: unknown) => T | Promise<T>,
  ) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, raw: unknown): Promise<GenUiIpcResult<T>> => {
      try {
        assertHostPinnedMainFrame(event, windowGetter, location)
        ensureGuard()
        return { ok: true, value: await handler(event, raw) }
      } catch (error) {
        return toErrorResult(error)
      }
    })
  }

  register(runtimeChannels.ready, (event, raw) => { setRuntimeRenderer(event.sender, raw); return null })
  register(runtimeChannels.reply, (event, raw) => { acceptRuntimeReply(event.sender, raw); return null })

  register<GenUiOpenDocumentResult>(GEN_UI_CHANNELS.openDocument, (_event, raw) => openGenUiDocument(raw))

  register<GenUiStateSnapshot>(GEN_UI_CHANNELS.readState, (_event, raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('gen_ui_read_state_invalid')
    }
    return readGenUiState(raw as GenUiReadStateRequest)
  })

  register<GenUiStateSnapshot>(GEN_UI_CHANNELS.writeState, (_event, raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('gen_ui_write_state_invalid')
    }
    return writeGenUiState(raw as GenUiWriteStateRequest)
  })

  register<McpAppInitialToolFeed | null>(GEN_UI_CHANNELS.mcpReadInitialFeed, (_event, raw) => readMcpAppInitialFeed(raw))
  register<Record<string, unknown>>(GEN_UI_CHANNELS.mcpCallTool, (_event, raw) => callMcpAppServerTool(raw, windowGetter))
  register<Record<string, unknown>>(GEN_UI_CHANNELS.mcpReadResource, (_event, raw) => readMcpAppServerResource(raw, windowGetter))
  register<Record<string, unknown>>(GEN_UI_CHANNELS.mcpListResources, (_event, raw) => listMcpAppServerResources(raw, windowGetter))
  register<Record<string, never>>(GEN_UI_CHANNELS.mcpOpenLink, (_event, raw) => openMcpAppExternalLink(raw, windowGetter))

  protocol.handle(GEN_UI_RESOURCE_SCHEME, (request) => handleGenUiProtocolRequest(request))
}
