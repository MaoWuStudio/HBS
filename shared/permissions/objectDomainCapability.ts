// SPDX-License-Identifier: MPL-2.0
import type { WorkArtifactRef } from '../workspace/workContext'

export type ObjectDomainCapabilityDomain =
  | 'plan'
  | 'documents'
  | 'workflow-run'

export type ObjectDomainMountLifecycle =
  | 'send'
  | 'run'
  | 'step'
  | 'manual'

export type ObjectDomainMountScopeKind =
  | 'full'
  | 'subtree'
  | 'single-object'
  | 'parallel-related'
  | 'review'

export type ObjectDomainWriteBackAction =
  | 'status'
  | 'checkpoint'
  | 'annotation'
  | 'refs'
  | 'doc_patch'
  | 'task_block'
  | 'runtime_todo'

export interface ObjectDomainCapabilityScope {
  workspaceId?: string
  projectId?: string
  sessionId?: string
  agentId?: string
  objectId?: string
  rootObjectId?: string
  rootBlockId?: string
  rootStepId?: string
  baseRevisionId?: string
  scopeKind: ObjectDomainMountScopeKind
}

export interface ObjectDomainCapabilityMount<TSnapshot = unknown> {
  mountId: string
  domain: ObjectDomainCapabilityDomain
  intent: string
  scope: ObjectDomainCapabilityScope
  instructionSetRef?: string
  toolNames: string[]
  allowedWriteBacks: ObjectDomainWriteBackAction[]
  sourceRefs?: WorkArtifactRef[]
  lifecycle: ObjectDomainMountLifecycle
  createdAt: string
  expiresAt?: string
  snapshot: TSnapshot
}
