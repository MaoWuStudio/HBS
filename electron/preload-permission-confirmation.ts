// SPDX-License-Identifier: MPL-2.0
import { contextBridge, ipcRenderer } from 'electron'

import {
  HBS_PERMISSION_CONFIRMATION_BRIDGE_NAME,
  HBS_PERMISSION_CONFIRMATION_READ_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_READY_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL,
  type HbsPermissionConfirmationBridge,
  type HbsPermissionConfirmationReadResult,
  type HbsPermissionConfirmationResponse,
} from '@shared/permissions/permissionConfirmation'

/**
 * 授权窗口专用 preload：只读取、报告界面状态和回答本次提示。
 * 不暴露应用的任何其它能力，回答由 Main 按窗口身份与编号校验。
 */
const bridge: HbsPermissionConfirmationBridge = {
  readPrompt: (): Promise<HbsPermissionConfirmationReadResult> =>
    ipcRenderer.invoke(HBS_PERMISSION_CONFIRMATION_READ_CHANNEL),
  reportReady: (requestId: string): Promise<void> =>
    ipcRenderer.invoke(HBS_PERMISSION_CONFIRMATION_READY_CHANNEL, requestId),
  reportUnavailable: (): Promise<void> =>
    ipcRenderer.invoke(HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL),
  respond: (response: Readonly<HbsPermissionConfirmationResponse>): Promise<void> =>
    ipcRenderer.invoke(HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL, response),
}

contextBridge.exposeInMainWorld(HBS_PERMISSION_CONFIRMATION_BRIDGE_NAME, bridge)
