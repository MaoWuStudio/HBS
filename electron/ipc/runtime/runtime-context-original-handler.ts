// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { RUNTIME_CONTEXT_ORIGINAL_CHANNEL, type RuntimeContextOriginalRequest } from '@shared/runtime/runtimeContextOriginal'
import { readRuntimeContextOriginal } from '../../services/harness/context/runtime-context-original'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from './host-pinned-app-trust'

export function registerRuntimeContextOriginalHandler(windowGetter?: () => BrowserWindow | null, location?: HostPinnedAppLocation) {
  ipcMain.handle(RUNTIME_CONTEXT_ORIGINAL_CHANNEL, (event, raw: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('runtime_context_original_request_invalid')
    const input = raw as Record<string, unknown>
    const keys = input.kind === 'tool-definition' ? ['sessionId', 'kind', 'name', 'offset', 'expectedRevision'] : input.kind === 'tool-result' ? ['sessionId', 'kind', 'messageId', 'toolCallId', 'offset', 'expectedRevision'] : input.kind === 'project-memory' ? ['sessionId', 'kind', 'turnId', 'offset', 'expectedRevision'] : []
    if (!keys.length || Object.keys(input).some((key) => !keys.includes(key))) throw new Error('runtime_context_original_request_invalid')
    for (const key of input.kind === 'tool-definition' ? ['sessionId', 'name'] : input.kind === 'project-memory' ? ['sessionId', 'turnId'] : ['sessionId', 'messageId', 'toolCallId']) if (typeof input[key] !== 'string' || !input[key]) throw new Error('runtime_context_original_request_invalid')
    if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || Number(input.offset) < 0) || input.expectedRevision !== undefined && typeof input.expectedRevision !== 'string') throw new Error('runtime_context_original_request_invalid')
    return readRuntimeContextOriginal(input as RuntimeContextOriginalRequest)
  })
}
