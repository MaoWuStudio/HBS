// SPDX-License-Identifier: MPL-2.0
import type { ChatArtifactDeliveryResult } from './chatArtifactDelivery'

export const VIDEO_RECEIPTS = { retryModel3d: 'session:retry-model3d-download', read: 'session:video-receipts', changed: 'session:video-receipts:changed' } as const

/** Only for the original desktop transcript. No provider state or credentials cross IPC. */
export interface RecoveredVideoReceipt {
  readonly messageIds: string[]
  readonly callId: string
  readonly delivery: ChatArtifactDeliveryResult
}
