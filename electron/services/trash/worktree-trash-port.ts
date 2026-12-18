// SPDX-License-Identifier: MPL-2.0
import type { TrashListPayload, TrashListResultPayload, TrashMutationResultPayload } from '@shared/chat/workbenchProtocol'

export interface WorktreeTrashPort {
  list(input?: TrashListPayload): TrashListResultPayload
  restore(snapshotId: string): Promise<TrashMutationResultPayload>
  delete(snapshotId: string): Promise<TrashMutationResultPayload>
}
let installed: WorktreeTrashPort | null = null
export function installWorktreeTrashPort(port: WorktreeTrashPort): void { installed = port }
export function getWorktreeTrashPort(): WorktreeTrashPort | null { return installed }
