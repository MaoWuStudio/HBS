// SPDX-License-Identifier: MPL-2.0
import type { RuntimeRecoveryPolicy } from '../runtime/recoveryPolicy'

export type WorkflowRunStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type WorkflowStepStatus =
  | 'idle'
  | 'running'
  | 'success'
  | 'failed'
  | 'skipped'

export interface WorkflowSandboxPolicy {
  allowedTools: string[]
}

export interface WorkflowOutputPolicy {
  defaultOutputDirectory?: string
  registerWithDocuments?: boolean
  artifactNaming?: string
}

export interface WorkflowStepDefinition {
  id: string
  label: string
  goal: string
  skillRefs?: string[]
  toolHints?: string[]
  canAutoRun?: boolean
  checkpoint?: boolean
  verify?: string[]
  onFailure?: 'stop' | 'retry' | 'ask-user' | 'fallback' | 'rollback'
}

export interface WorkflowProfile {
  id: string
  name: string
  version: string
  description: string
  category: string
  source: 'official' | 'project' | 'community' | 'user'
  lifecycle: 'draft' | 'candidate' | 'active' | 'deprecated' | 'archived'
  activationHints?: string[]
  workSceneRefs?: string[]
  skillRefs?: string[]
  requiredCapabilities?: string[]
  steps: WorkflowStepDefinition[]
  sandbox?: WorkflowSandboxPolicy
  outputPolicy?: WorkflowOutputPolicy
  successCriteria?: string[]
}

export interface WorkflowRun {
  runId: string
  workflowId: string
  workflowVersion: string
  sessionId: string
  planId?: string
  status: WorkflowRunStatus
  currentStepIndex: number
  startedAtMs: number
  completedAtMs?: number
  metadata: Record<string, unknown>
  sandbox?: WorkflowSandboxPolicy
  artifactIds: string[]
  lastCheckpointId?: string
  recoveryPolicyId?: string
  recoveryPolicy?: RuntimeRecoveryPolicy
}

export interface WorkflowStepRun {
  stepId: string
  runId: string
  stepIndex: number
  name: string
  status: WorkflowStepStatus
  startedAtMs?: number
  completedAtMs?: number
  checkpointId?: string
  inputRefs: string[]
  outputArtifacts: string[]
  checks: string[]
  errorSummary?: string
  recoveryPolicyId?: string
  recoveryPolicy?: RuntimeRecoveryPolicy
}
