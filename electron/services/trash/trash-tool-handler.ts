// SPDX-License-Identifier: MPL-2.0
import type {
  SessionTrashPayload,
  TrashListPayload,
  TrashPermanentDeletePayload,
  TrashRestorePayload,
  TrashTemporarySessionsDeletePayload,
} from '@shared/chat/workbenchProtocol'
import {
  deleteTrashItemPermanently,
  deleteTemporarySessionsPermanently,
  listTrashItems,
  moveSessionToTrash,
  restoreTrashItem,
  restoreTrashItemWithCoreRecovery,
} from './trash-service'

export function listTrashTool(payload?: TrashListPayload) {
  return listTrashItems(payload)
}

export function trashSessionTool(payload: SessionTrashPayload) {
  return moveSessionToTrash(payload)
}

export function restoreTrashTool(payload: TrashRestorePayload) {
  return restoreTrashItem(payload)
}

export function restoreTrashToolWithCoreRecovery(payload: TrashRestorePayload) {
  return restoreTrashItemWithCoreRecovery(payload)
}

export function deleteTrashPermanentTool(payload: TrashPermanentDeletePayload) {
  return deleteTrashItemPermanently(payload)
}

export function deleteTemporarySessionsPermanentTool(
  payload: TrashTemporarySessionsDeletePayload | undefined,
) {
  return deleteTemporarySessionsPermanently(payload)
}
