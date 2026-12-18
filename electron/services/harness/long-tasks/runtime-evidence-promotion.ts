// SPDX-License-Identifier: MPL-2.0
import { broadcastRendererSessionIndexUpdate } from '../../persistence/session-index-broadcast'
import {
  type WorkflowRunLedger,
  type WorkflowRunLedgerMutation,
} from '@shared/workflows/workflowRunLedger'
import type { WorkflowRun, WorkflowStepStatus } from '@shared/workflows/workflowContracts'
import {
  mutateRuntimeWorkflowRunLedger,
} from './runtime-workflow-run-ledger-store'
import { isMainPlanEvidenceWorkflowRun } from './runtime-workflow-run-authority'
import {
  summarizeRuntimeVerificationPolicy,
  type RuntimeQualityGateCheck,
  type RuntimeVerificationPolicy,
} from '@shared/runtime/governance/runtimeQualityGate'
import {
  type RuntimeTodoItem,
  type RuntimeTodoList,
} from '@shared/runtime/runtimeTodos'

export type RuntimeEvidencePromotionStatus = 'passed' | 'failed' | 'blocked' | 'completed'

export interface RuntimeWorkflowEvidencePromotion {
  mutation: WorkflowRunLedgerMutation
  runId: string
}

function normalizeText(value: string | null | undefined) {
  return (value ?? '').replace(/\s+/g, ' ').trim()
}

function truncate(value: string, max = 160) {
  const normalized = normalizeText(value)
  return normalized.length > max ? `${normalized.slice(0, max - 3)}...` : normalized
}

function qualityCheckLabel(check: RuntimeQualityGateCheck) {
  return truncate(check.command ?? check.title, 140)
}

function qualityCheckToWorkflowCheck(check: RuntimeQualityGateCheck) {
  return `${check.status}: ${qualityCheckLabel(check)}`
}

export function isRuntimeQualityGateTerminal(policy: RuntimeVerificationPolicy | null | undefined) {
  return policy?.status === 'passed' || policy?.status === 'failed' || policy?.status === 'blocked'
}

function selectWorkflowRun(input: {
  ledger: WorkflowRunLedger
  sessionId: string
  planId?: string | null
  workflowRunId?: string | null
}): WorkflowRun | null {
  const explicit = normalizeText(input.workflowRunId)
  if (explicit) {
    return input.ledger.runs.find((run) => (
      run.runId === explicit && isMainPlanEvidenceWorkflowRun(run)
    )) ?? null
  }

  const candidates = input.ledger.runs
    .filter((run) => run.sessionId === input.sessionId)
    .filter(isMainPlanEvidenceWorkflowRun)
    .filter((run) => !input.planId || run.planId === input.planId)
  const fallback = input.planId
    ? input.ledger.runs.filter((run) => (
        run.sessionId === input.sessionId && isMainPlanEvidenceWorkflowRun(run)
      ))
    : []
  const ranked = (candidates.length ? candidates : fallback)
    .filter((run) => run.status !== 'completed' && run.status !== 'failed' && run.status !== 'cancelled')
    .sort((left, right) => right.startedAtMs - left.startedAtMs)
  return ranked[0] ?? null
}

export function createRuntimeQualityGateWorkflowEvidence(input: {
  policy: RuntimeVerificationPolicy | null | undefined
  ledger: WorkflowRunLedger
  sessionId: string
  planId?: string | null
  workflowRunId?: string | null
  nowMs?: number
}): RuntimeWorkflowEvidencePromotion | null {
  const { policy } = input
  if (!policy || policy.checks.length === 0) {
    return null
  }
  const run = selectWorkflowRun(input)
  if (!run) {
    return null
  }

  let stepStatus: WorkflowStepStatus | undefined
  if (policy.status === 'passed') {
    stepStatus = 'success'
  } else if (policy.status === 'failed' || policy.status === 'blocked') {
    stepStatus = 'failed'
  }
  const nowMs = input.nowMs ?? Date.now()
  return {
    runId: run.runId,
    mutation: {
      runId: run.runId,
      metadata: {
        lastRuntimeQualityGateId: policy.policyId,
        lastRuntimeQualityGateStatus: policy.status,
      },
      step: {
        stepIndex: run.currentStepIndex,
        ...(stepStatus ? { status: stepStatus } : {}),
        ...(stepStatus ? { completedAtMs: nowMs } : {}),
        checks: policy.checks.map(qualityCheckToWorkflowCheck),
        ...(policy.status === 'failed' || policy.status === 'blocked'
          ? { errorSummary: summarizeRuntimeVerificationPolicy(policy)?.nextCheckTitle ?? 'Runtime QualityGate did not pass.' }
          : {}),
      },
    },
  }
}

function isTodoTerminal(item: RuntimeTodoItem) {
  return item.status === 'completed' || item.status === 'failed' || item.status === 'blocked' || item.status === 'skipped'
}

function todoStatusToPromotionStatus(item: RuntimeTodoItem): RuntimeEvidencePromotionStatus {
  if (item.status === 'completed' || item.status === 'skipped') return 'completed'
  if (item.status === 'blocked') return 'blocked'
  return 'failed'
}

function latestTerminalTodo(list: RuntimeTodoList) {
  return [...list.items]
    .filter(isTodoTerminal)
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0]
}

function todoToWorkflowCheck(item: RuntimeTodoItem) {
  return `${item.status}: todo ${truncate(item.title, 120)}`
}

export function createRuntimeTodoWorkflowEvidence(input: {
  list: RuntimeTodoList | null | undefined
  ledger: WorkflowRunLedger
  sessionId: string
  planId?: string | null
  workflowRunId?: string | null
  nowMs?: number
}): RuntimeWorkflowEvidencePromotion | null {
  if (!input.list) {
    return null
  }
  const item = latestTerminalTodo(input.list)
  if (!item) {
    return null
  }
  const run = selectWorkflowRun({
    ledger: input.ledger,
    sessionId: input.sessionId,
    planId: input.planId,
    workflowRunId: normalizeText(item.workflowRunId) || input.workflowRunId,
  })
  if (!run) {
    return null
  }
  const status = todoStatusToPromotionStatus(item)
  const stepStatus: WorkflowStepStatus | undefined = status === 'failed' || status === 'blocked' ? 'failed' : undefined
  return {
    runId: run.runId,
    mutation: {
      runId: run.runId,
      metadata: {
        lastRuntimeTodoListId: input.list.listId,
        lastRuntimeTodoStatus: item.status,
      },
      step: {
        stepIndex: run.currentStepIndex,
        ...(stepStatus ? { status: stepStatus, completedAtMs: input.nowMs ?? Date.now() } : {}),
        checks: [todoToWorkflowCheck(item)],
        ...(stepStatus ? { errorSummary: `RuntimeTodo ${item.status}: ${truncate(item.title, 120)}` } : {}),
      },
    },
  }
}

function readSessionId(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function promoteWorkflowEvidence(input: {
  sessionId: string
  build: (ledger: WorkflowRunLedger) => { mutation: WorkflowRunLedgerMutation } | null
}) {
  const result = mutateRuntimeWorkflowRunLedger({
    sessionId: input.sessionId,
    mutation: (ledger) => input.build(ledger)?.mutation ?? null,
  })
  if (!result?.changed) return false
  broadcastRendererSessionIndexUpdate({
    source: 'RuntimeEvidencePromotion',
    reason: 'runtime_evidence_workflow_binding',
    changedSessionIds: [input.sessionId],
  })
  return true
}

export function promoteRuntimeQualityGateEvidence(input: {
  sessionId?: unknown
  policy: RuntimeVerificationPolicy | null
}) {
  const sessionId = readSessionId(input.sessionId)
  if (!sessionId || !input.policy) {
    return null
  }

  try {
    const workflowChanged = promoteWorkflowEvidence({
      sessionId,
      build: (ledger) => createRuntimeQualityGateWorkflowEvidence({
        policy: input.policy,
        ledger,
        sessionId,
      }),
    })

    return {
      ok: true,
      workflowChanged,
    }
  } catch (error) {
    console.warn('[RuntimeEvidencePromotion] QualityGate promotion failed:', error)
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export function promoteRuntimeTodoEvidence(input: {
  sessionId?: unknown
  todoList: RuntimeTodoList | null
}) {
  const sessionId = readSessionId(input.sessionId)
  if (!sessionId || !input.todoList) {
    return null
  }

  try {
    const workflowChanged = promoteWorkflowEvidence({
      sessionId,
      build: (ledger) => createRuntimeTodoWorkflowEvidence({
        list: input.todoList,
        ledger,
        sessionId,
      }),
    })

    return {
      ok: true,
      workflowChanged,
    }
  } catch (error) {
    console.warn('[RuntimeEvidencePromotion] RuntimeTodo promotion failed:', error)
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
