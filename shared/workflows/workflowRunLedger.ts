// SPDX-License-Identifier: MPL-2.0
import {
  parseRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '../runtime/recoveryPolicy'
import type {
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStepRun,
  WorkflowStepStatus,
} from './workflowContracts'

export const WORKFLOW_RUN_LEDGER_METADATA_KEY = 'runtimeWorkflowRunLedger'
export const WORKFLOW_RUN_LEDGER_SCHEMA_VERSION = 1

export interface WorkflowRunLedgerRecord {
  run: WorkflowRun
  steps: WorkflowStepRun[]
}
export interface WorkflowRunLedger {
  schemaVersion: typeof WORKFLOW_RUN_LEDGER_SCHEMA_VERSION
  updatedAtMs: number
  runs: WorkflowRun[]
  stepsByRunId: Record<string, WorkflowStepRun[]>
}

export interface WorkflowRunLedgerStepUpdate {
  stepId?: string | null
  stepIndex?: number | null
  status?: WorkflowStepStatus
  startedAtMs?: number
  completedAtMs?: number
  checkpointId?: string | null
  inputRefs?: string[]
  outputArtifacts?: string[]
  checks?: string[]
  errorSummary?: string | null
  recoveryPolicyId?: string | null
  recoveryPolicy?: RuntimeRecoveryPolicy | null
}

export interface WorkflowRunLedgerMutation {
  runId: string
  status?: WorkflowRunStatus
  currentStepIndex?: number
  completedAtMs?: number
  checkpointId?: string | null
  artifactIds?: string[]
  metadata?: Record<string, unknown>
  recoveryPolicyId?: string | null
  recoveryPolicy?: RuntimeRecoveryPolicy | null
  step?: WorkflowRunLedgerStepUpdate
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : []
}

function uniqueStrings(values: Array<string | null | undefined>) {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function mergeStringArrays(current: string[], next?: string[]) {
  return uniqueStrings([...(current ?? []), ...(next ?? [])])
}

function normalizeOptionalRecoveryPolicy(value: unknown) {
  return parseRuntimeRecoveryPolicy(value) ?? undefined
}

function createEmptyLedger(nowMs = Date.now()): WorkflowRunLedger {
  return {
    schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
    updatedAtMs: nowMs,
    runs: [],
    stepsByRunId: {},
  }
}

function normalizeWorkflowRun(value: unknown): WorkflowRun | null {
  if (!isRecord(value)) return null
  const runId = readString(value.runId)
  const workflowId = readString(value.workflowId)
  const workflowVersion = readString(value.workflowVersion)
  const sessionId = readString(value.sessionId)
  const status = readString(value.status) as WorkflowRun['status'] | null
  const startedAtMs = readNumber(value.startedAtMs)
  const currentStepIndex = readNumber(value.currentStepIndex)
  if (!runId || !workflowId || !workflowVersion || !sessionId || !status || startedAtMs === null || currentStepIndex === null) {
    return null
  }
  return {
    runId,
    workflowId,
    workflowVersion,
    sessionId,
    ...(readString(value.planId) ? { planId: readString(value.planId)! } : {}),
    status,
    currentStepIndex,
    startedAtMs,
    ...(readNumber(value.completedAtMs) !== null ? { completedAtMs: readNumber(value.completedAtMs)! } : {}),
    metadata: isRecord(value.metadata) ? value.metadata : {},
    ...(isRecord(value.sandbox) ? { sandbox: { allowedTools: normalizeStringArray(value.sandbox.allowedTools) } } : {}),
    artifactIds: normalizeStringArray(value.artifactIds),
    ...(readString(value.lastCheckpointId) ? { lastCheckpointId: readString(value.lastCheckpointId)! } : {}),
    ...(readString(value.recoveryPolicyId) ? { recoveryPolicyId: readString(value.recoveryPolicyId)! } : {}),
    ...(normalizeOptionalRecoveryPolicy(value.recoveryPolicy) ? { recoveryPolicy: normalizeOptionalRecoveryPolicy(value.recoveryPolicy)! } : {}),
  }
}

function normalizeWorkflowStepRun(value: unknown): WorkflowStepRun | null {
  if (!isRecord(value)) return null
  const stepId = readString(value.stepId)
  const runId = readString(value.runId)
  const name = readString(value.name)
  const status = readString(value.status) as WorkflowStepRun['status'] | null
  const stepIndex = readNumber(value.stepIndex)
  if (!stepId || !runId || !name || !status || stepIndex === null) {
    return null
  }
  return {
    stepId,
    runId,
    stepIndex,
    name,
    status,
    ...(readNumber(value.startedAtMs) !== null ? { startedAtMs: readNumber(value.startedAtMs)! } : {}),
    ...(readNumber(value.completedAtMs) !== null ? { completedAtMs: readNumber(value.completedAtMs)! } : {}),
    ...(readString(value.checkpointId) ? { checkpointId: readString(value.checkpointId)! } : {}),
    inputRefs: normalizeStringArray(value.inputRefs),
    outputArtifacts: normalizeStringArray(value.outputArtifacts),
    checks: normalizeStringArray(value.checks),
    ...(readString(value.errorSummary) ? { errorSummary: readString(value.errorSummary)! } : {}),
    ...(readString(value.recoveryPolicyId) ? { recoveryPolicyId: readString(value.recoveryPolicyId)! } : {}),
    ...(normalizeOptionalRecoveryPolicy(value.recoveryPolicy) ? { recoveryPolicy: normalizeOptionalRecoveryPolicy(value.recoveryPolicy)! } : {}),
  }
}

function normalizeWorkflowRunLedger(value: unknown, nowMs = Date.now()): WorkflowRunLedger {
  if (!isRecord(value) || value.schemaVersion !== WORKFLOW_RUN_LEDGER_SCHEMA_VERSION) {
    return createEmptyLedger(nowMs)
  }
  const runs = Array.isArray(value.runs)
    ? value.runs.map(normalizeWorkflowRun).filter((run): run is WorkflowRun => Boolean(run))
    : []
  runs.sort((left, right) => left.startedAtMs - right.startedAtMs)
  const runIds = new Set(runs.map((run) => run.runId))
  const rawSteps = isRecord(value.stepsByRunId) ? value.stepsByRunId : {}
  const stepsByRunId: Record<string, WorkflowStepRun[]> = {}
  for (const [runId, rawValue] of Object.entries(rawSteps)) {
    if (!runIds.has(runId)) {
      continue
    }
    const steps = Array.isArray(rawValue)
      ? rawValue.map(normalizeWorkflowStepRun).filter((step): step is WorkflowStepRun => Boolean(step))
      : []
    if (steps.length > 0) {
      stepsByRunId[runId] = steps
    }
  }
  return {
    schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
    updatedAtMs: readNumber(value.updatedAtMs) ?? nowMs,
    runs,
    stepsByRunId,
  }
}

export function createWorkflowRunLedgerRecord(params: {
  workflowId: string
  workflowVersion: string
  sessionId: string
  planId?: string | null
  stepLabels: string[]
  sandboxTools?: string[]
  metadata?: Record<string, unknown>
  nowMs?: number
}): WorkflowRunLedgerRecord {
  const startedAtMs = params.nowMs ?? Date.now()
  const runIdSeed = params.planId?.trim() || params.workflowId
  const runId = `workflow-run-${runIdSeed}-${startedAtMs}`
  const run: WorkflowRun = {
    runId,
    workflowId: params.workflowId,
    workflowVersion: params.workflowVersion,
    sessionId: params.sessionId,
    ...(params.planId?.trim() ? { planId: params.planId.trim() } : {}),
    status: 'pending',
    currentStepIndex: 0,
    startedAtMs,
    metadata: params.metadata ?? {},
    ...(params.sandboxTools?.length ? { sandbox: { allowedTools: [...params.sandboxTools] } } : {}),
    artifactIds: [],
  }
  const steps: WorkflowStepRun[] = params.stepLabels.map((label, index) => ({
    stepId: `${runId}:step-${index + 1}`,
    runId,
    stepIndex: index,
    name: label,
    status: 'idle',
    inputRefs: [],
    outputArtifacts: [],
    checks: [],
  }))

  return { run, steps }
}

export function normalizeWorkflowRunLedgerSnapshot(value: unknown, nowMs = Date.now()): WorkflowRunLedger {
  return normalizeWorkflowRunLedger(value, nowMs)
}

export function upsertWorkflowRunLedgerRecord(
  ledger: WorkflowRunLedger,
  record: WorkflowRunLedgerRecord,
  nowMs = Date.now(),
): WorkflowRunLedger {
  const runs = ledger.runs.filter((run) => run.runId !== record.run.runId)
  return normalizeWorkflowRunLedger({
    schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
    updatedAtMs: nowMs,
    runs: [...runs, record.run],
    stepsByRunId: {
      ...ledger.stepsByRunId,
      [record.run.runId]: record.steps,
    },
  }, nowMs)
}
function updateWorkflowStepRun(
  step: WorkflowStepRun,
  update: WorkflowRunLedgerStepUpdate,
): WorkflowStepRun {
  const recoveryPolicy = update.recoveryPolicy ? parseRuntimeRecoveryPolicy(update.recoveryPolicy) : undefined
  return {
    ...step,
    ...(update.status ? { status: update.status } : {}),
    ...(typeof update.startedAtMs === 'number' && Number.isFinite(update.startedAtMs) ? { startedAtMs: update.startedAtMs } : {}),
    ...(typeof update.completedAtMs === 'number' && Number.isFinite(update.completedAtMs) ? { completedAtMs: update.completedAtMs } : {}),
    ...(readString(update.checkpointId) ? { checkpointId: readString(update.checkpointId)! } : {}),
    inputRefs: mergeStringArrays(step.inputRefs, update.inputRefs),
    outputArtifacts: mergeStringArrays(step.outputArtifacts, update.outputArtifacts),
    checks: mergeStringArrays(step.checks, update.checks),
    ...(readString(update.errorSummary) ? { errorSummary: readString(update.errorSummary)! } : {}),
    ...(readString(update.recoveryPolicyId) || recoveryPolicy ? { recoveryPolicyId: readString(update.recoveryPolicyId) ?? recoveryPolicy!.code } : {}),
    ...(recoveryPolicy ? { recoveryPolicy } : {}),
  }
}

function inferRunStatusFromStep(
  steps: WorkflowStepRun[],
  step: WorkflowStepRun | null,
  explicitStatus?: WorkflowRunStatus,
): WorkflowRunStatus | undefined {
  if (explicitStatus) return explicitStatus
  if (!step) return undefined
  if (step.status === 'running') return 'running'
  if (step.status === 'failed') return 'failed'
  if (steps.length > 0 && steps.every((item) => item.status === 'success' || item.status === 'skipped')) {
    return 'completed'
  }
  return undefined
}

export function updateWorkflowRunLedger(
  ledger: WorkflowRunLedger,
  mutation: WorkflowRunLedgerMutation,
  nowMs = Date.now(),
): WorkflowRunLedger {
  const runId = mutation.runId.trim()
  if (!runId) {
    return normalizeWorkflowRunLedger(ledger, nowMs)
  }
  const run = ledger.runs.find((item) => item.runId === runId)
  if (!run) {
    return normalizeWorkflowRunLedger(ledger, nowMs)
  }

  const steps = [...(ledger.stepsByRunId[runId] ?? [])]
  let updatedStep: WorkflowStepRun | null = null
  if (mutation.step) {
    const stepId = readString(mutation.step.stepId)
    const stepIndex = typeof mutation.step.stepIndex === 'number' && Number.isFinite(mutation.step.stepIndex)
      ? mutation.step.stepIndex
      : null
    const targetIndex = steps.findIndex((step) => (
      (stepId && step.stepId === stepId)
      || (stepIndex !== null && step.stepIndex === stepIndex)
    ))
    if (targetIndex >= 0) {
      updatedStep = updateWorkflowStepRun(steps[targetIndex], mutation.step)
      steps[targetIndex] = updatedStep
    }
  }

  const stepOutputArtifacts = updatedStep?.outputArtifacts ?? []
  const recoveryPolicy = mutation.recoveryPolicy ? parseRuntimeRecoveryPolicy(mutation.recoveryPolicy) : undefined
  const inferredStatus = inferRunStatusFromStep(steps, updatedStep, mutation.status)
  const currentStepIndex = typeof mutation.currentStepIndex === 'number' && Number.isFinite(mutation.currentStepIndex)
    ? Math.max(0, Math.trunc(mutation.currentStepIndex))
    : updatedStep
      ? updatedStep.stepIndex
      : run.currentStepIndex
  const nextStatus = inferredStatus ?? run.status
  const shouldComplete = nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'cancelled'
  const completedAtMs = typeof mutation.completedAtMs === 'number' && Number.isFinite(mutation.completedAtMs)
    ? mutation.completedAtMs
    : shouldComplete && !run.completedAtMs
      ? nowMs
      : run.completedAtMs

  const nextRun: WorkflowRun = {
    ...run,
    status: nextStatus,
    currentStepIndex,
    ...(completedAtMs ? { completedAtMs } : {}),
    metadata: {
      ...run.metadata,
      ...(mutation.metadata ?? {}),
    },
    artifactIds: mergeStringArrays(run.artifactIds, [...(mutation.artifactIds ?? []), ...stepOutputArtifacts]),
    ...(readString(mutation.checkpointId) || updatedStep?.checkpointId
      ? { lastCheckpointId: readString(mutation.checkpointId) ?? updatedStep!.checkpointId }
      : {}),
    ...(readString(mutation.recoveryPolicyId) || recoveryPolicy || updatedStep?.recoveryPolicyId
      ? { recoveryPolicyId: readString(mutation.recoveryPolicyId) ?? recoveryPolicy?.code ?? updatedStep!.recoveryPolicyId }
      : {}),
    ...(recoveryPolicy ? { recoveryPolicy } : updatedStep?.recoveryPolicy ? { recoveryPolicy: updatedStep.recoveryPolicy } : {}),
  }

  return normalizeWorkflowRunLedger({
    schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
    updatedAtMs: nowMs,
    runs: [...ledger.runs.filter((item) => item.runId !== runId), nextRun],
    stepsByRunId: {
      ...ledger.stepsByRunId,
      [runId]: steps,
    },
  }, nowMs)
}
