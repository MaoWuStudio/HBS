// SPDX-License-Identifier: Apache-2.0
import type { HbsPluginJson } from './plugin.js'
export interface HbsPluginServiceEvent {
  readonly server: string
  readonly topic: string
  readonly revision?: number
  readonly payload: HbsPluginJson
}
export interface HbsPluginMediaReceipt {
  readonly mediaId: string
  readonly fileName: string
  readonly mimeType: string
  readonly byteLength: number
  readonly url: string
}
