// SPDX-License-Identifier: MPL-2.0
import type { PlanChangeExplainQuery } from '@shared/plans/planChangeExplain'
import { getPlanMountRevisionId } from '@shared/plans/planMountSnapshot'
import type {
  PlanCreatePayload,
  PlanImportMediaPayload,
  PlanManagePayload,
  PlanStepEditPayload,
  PlanStepMovePayload,
  PlanUpdatePayload,
} from '@shared/chat/workbenchProtocol'
import {
  createPlanRecord,
  editPlanStep,
  importPlanMedia,
  listPlanChangeExplain,
  listPlans,
  listPlanRevisions,
  managePlanRecord,
  movePlanStepRecord,
  respondPlanApproval,
} from '../../workspace/plans/plan-store-operations'

type PlanToolRevisionPayload = PlanUpdatePayload & {
  revisionId: string
  id?: string
  title?: string
}

function withPlanToolRevision(plan: PlanUpdatePayload): PlanToolRevisionPayload {
  return {
    ...plan,
    id: plan.metadata?.id,
    title: plan.metadata?.title,
    revisionId: getPlanMountRevisionId(plan),
  }
}

function withUpdateRevision<T extends { update: PlanUpdatePayload }>(result: T): T & {
  revisionId: string
  update: PlanToolRevisionPayload
} {
  const update = withPlanToolRevision(result.update)
  return {
    ...result,
    update,
    revisionId: update.revisionId,
  }
}

function withMaybeUpdateRevision<T extends { update?: PlanUpdatePayload | null }>(result: T): T & {
  revisionId?: string
  update?: PlanToolRevisionPayload | null
} {
  if (!result.update) {
    return result as T & {
      revisionId?: string
      update?: PlanToolRevisionPayload | null
    }
  }
  const update = withPlanToolRevision(result.update)
  return {
    ...result,
    update,
    revisionId: update.revisionId,
  }
}

export function listPlanTool(input?: {
  scope?: 'global' | 'session' | null
  sessionId?: string
  planId?: string
  projectPath?: string | null
}) {
  const result = listPlans(input)
  return {
    ...result,
    focus: result.focus ? withPlanToolRevision(result.focus) : result.focus,
  }
}

export function listPlanRevisionTool(planId: string, limit?: number) {
  return listPlanRevisions(planId, limit)
}

export function listPlanChangeExplainTool(planId: string, query: PlanChangeExplainQuery = {}) {
  return listPlanChangeExplain(planId, query)
}

export function createPlanTool(payload: PlanCreatePayload) {
  return withUpdateRevision(createPlanRecord(payload))
}

export function managePlanTool(payload: PlanManagePayload) {
  return withMaybeUpdateRevision(managePlanRecord(payload))
}

export function importPlanMediaTool(payload: PlanImportMediaPayload, selectedFile?: Parameters<typeof importPlanMedia>[1]) {
  return selectedFile ? importPlanMedia(payload, selectedFile) : importPlanMedia(payload)
}

export function updatePlanStepTool(payload: PlanStepEditPayload) {
  return withUpdateRevision(editPlanStep(payload))
}

export function movePlanStepTool(payload: PlanStepMovePayload) {
  return movePlanStepRecord(payload)
}

export function respondPlanApprovalTool(payload: {
  planId: string
  approved: boolean
  feedback?: string
}) {
  return respondPlanApproval(payload)
}
