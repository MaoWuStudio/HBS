// SPDX-License-Identifier: MPL-2.0
import type {
  TrashListPayload,
  TrashListResultPayload,
  TrashMutationResultPayload,
} from '@shared/chat/workbenchProtocol'

export interface PlanTrashPort {
  listPlanTrashItems(input?: TrashListPayload): TrashListResultPayload
  restorePlanTrashItem(itemId: string): TrashMutationResultPayload
  deletePlanTrashItemPermanently(itemId: string): TrashMutationResultPayload
}

let installedPort: PlanTrashPort | null = null

export function installPlanTrashPort(port: PlanTrashPort): () => void {
  if (installedPort) {
    throw new Error('Plan trash port is already installed')
  }
  const previousPort = installedPort
  installedPort = port
  return () => {
    if (installedPort === port) installedPort = previousPort
  }
}

export function getPlanTrashPort(): PlanTrashPort {
  if (!installedPort) {
    throw new Error('Plan trash port has not been installed')
  }
  return installedPort
}
