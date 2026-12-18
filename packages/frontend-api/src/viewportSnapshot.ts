// SPDX-License-Identifier: Apache-2.0
import type { HbsPluginJson } from './plugin.js'
import type { HbsPluginMediaReceipt } from './pluginService.js'
export interface HbsViewportSnapshotRequest {
  readonly appId?: string
  readonly viewRef?: string
  readonly context?: Readonly<Record<string, HbsPluginJson>>
  readonly width: number
  readonly height: number
  readonly deviceScaleFactor?: number
  readonly timeoutMs?: number
}
export type HbsViewportSnapshotResult = HbsPluginMediaReceipt & Readonly<{ width: number; height: number }>
