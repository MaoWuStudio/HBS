// SPDX-License-Identifier: MPL-2.0
import type {
  PlanMountSnapshot,
  PlanMountWriteBackAction,
  PlanMountWriteBackGuardResult,
} from './planMountSnapshot'
import type { RuntimeRecoveryPolicy } from '../runtime/recoveryPolicy'
import type {
  PlanAnnotation,
  PlanStepDto,
} from './planProtocol'
import type { PlanUpdatePayload } from '../chat/workbenchProtocol'
import type { VerificationRef, WorkArtifactRef } from '../workspace/workContext'

export type PlanApplyPatchActor = 'user' | 'agent' | 'system'

export type PlanApplyPatchOperation =
  | PlanApplyPatchUpdateStepStatusOperation
  | PlanApplyPatchAppendCheckpointOperation
  | PlanApplyPatchAddAnnotationOperation
  | PlanApplyPatchBindRefsOperation
  | PlanApplyPatchMarkBlockAsTaskOperation
  | PlanApplyPatchBindBlockToStepOperation
  | PlanApplyPatchMarkBlockAsTargetOperation
  | PlanApplyPatchMarkBlockAsContextOperation
  | PlanApplyPatchMarkBlockAsVerificationOperation
  | PlanApplyPatchAppendCheckpointBlockOperation

interface PlanApplyPatchOperationBase {
  id?: string
  sourceRefs?: WorkArtifactRef[]
}

export interface PlanApplyPatchUpdateStepStatusOperation extends PlanApplyPatchOperationBase {
  type: 'update_step_status'
  stepId: string
  status: PlanStepDto['status']
}

export interface PlanApplyPatchAppendCheckpointOperation extends PlanApplyPatchOperationBase {
  type: 'append_checkpoint'
  stepId: string
  summary: string
  priority?: PlanAnnotation['priority']
  targetRefs?: WorkArtifactRef[]
}

export interface PlanApplyPatchAddAnnotationOperation extends PlanApplyPatchOperationBase {
  type: 'add_annotation'
  stepId: string
  content: string
  priority?: PlanAnnotation['priority']
  targetRefs?: WorkArtifactRef[]
  parentAnnotationId?: string | null
}

export interface PlanApplyPatchBindRefsOperation extends PlanApplyPatchOperationBase {
  type: 'bind_refs'
  stepId: string
  mode?: 'append' | 'replace'
  targetRefs?: WorkArtifactRef[]
  contextRefs?: WorkArtifactRef[]
  verificationRefs?: VerificationRef[]
}

export interface PlanApplyPatchMarkBlockAsTaskOperation extends PlanApplyPatchOperationBase {
  type: 'mark_block_as_task'
  blockId: string
  stepId?: string
  title: string
  targetRefs?: WorkArtifactRef[]
  contextRefs?: WorkArtifactRef[]
  verificationRefs?: VerificationRef[]
}

export interface PlanApplyPatchBindBlockToStepOperation extends PlanApplyPatchOperationBase {
  type: 'bind_block_to_step'
  blockId: string
  stepId: string
  title?: string
}

export interface PlanApplyPatchMarkBlockAsTargetOperation extends PlanApplyPatchOperationBase {
  type: 'mark_block_as_target'
  blockId: string
  stepId: string
  label?: string
}

export interface PlanApplyPatchMarkBlockAsContextOperation extends PlanApplyPatchOperationBase {
  type: 'mark_block_as_context'
  blockId: string
  stepId: string
  label?: string
}

export interface PlanApplyPatchMarkBlockAsVerificationOperation extends PlanApplyPatchOperationBase {
  type: 'mark_block_as_verification'
  blockId: string
  stepId: string
  label?: string
  status?: VerificationRef['status']
}

export interface PlanApplyPatchAppendCheckpointBlockOperation extends PlanApplyPatchOperationBase {
  type: 'append_checkpoint_block'
  blockId: string
  stepId: string
  summary?: string
  priority?: PlanAnnotation['priority']
}

export interface PlanApplyPatchInput {
  plan: PlanUpdatePayload
  snapshot: PlanMountSnapshot
  operations: PlanApplyPatchOperation[]
  actor?: PlanApplyPatchActor
  authorId?: string
  authorName?: string
  authorRole?: string
  now?: string | Date
}

export interface PlanApplyPatchAppliedOperation {
  id: string
  type: PlanApplyPatchOperation['type']
  action: PlanMountWriteBackAction
  stepId?: string
  blockId?: string
  summary: string
}

export type PlanApplyPatchErrorCode =
  | 'empty_operations'
  | 'invalid_operation'
  | 'missing_revision_guard'
  | 'guard_rejected'
  | 'step_not_found'
  | 'block_not_found'

export type PlanApplyPatchResult =
  | {
      ok: true
      plan: PlanUpdatePayload
      appliedOperations: PlanApplyPatchAppliedOperation[]
    }
  | {
      ok: false
      code: PlanApplyPatchErrorCode
      message: string
      operationIndex?: number
      operationType?: PlanApplyPatchOperation['type']
      guard?: Exclude<PlanMountWriteBackGuardResult, { ok: true }>
      recoveryPolicy?: RuntimeRecoveryPolicy
    }
