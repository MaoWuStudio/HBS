// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import {
  createRuntimeRecoveryPolicy,
  parseRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type {
  WorkflowProfile,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStepDefinition,
  WorkflowStepRun,
  WorkflowStepStatus,
} from '@shared/workflows/workflowContracts'
import type {
  WorkflowRunLedgerMutation,
  WorkflowRunLedgerStepUpdate,
} from '@shared/workflows/workflowRunLedger'

type Awaitable<T> = T | Promise<T>

export type RuntimeWorkflowRunExecutionResultStatus = WorkflowRunStatus

export type RuntimeWorkflowStepHandlerStatus =
  | 'success'
  | 'failed'
  | 'skipped'
  | 'paused'
  | 'waiting_approval'
  | 'cancelled'

export interface RuntimeWorkflowStepHandlerResult {
  readonly status?: RuntimeWorkflowStepHandlerStatus
  readonly checkpointId?: string
  readonly inputRefs?: readonly string[]
  readonly outputArtifacts?: readonly string[]
  readonly checks?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly errorSummary?: string
  readonly recoveryPolicy?: RuntimeRecoveryPolicy
}

export interface RuntimeWorkflowRunToolDispatchInput {
  readonly toolName: string
  readonly args?: Readonly<Record<string, unknown>>
}

export interface RuntimeWorkflowStepExecutionContext {
  readonly workflow: Readonly<WorkflowProfile>
  readonly run: Readonly<WorkflowRun>
  readonly step: Readonly<WorkflowStepDefinition>
  readonly stepRun: Readonly<WorkflowStepRun>
  readonly stepIndex: number
  readonly allowedTools: readonly string[]
  readonly stepToolHints: readonly string[]
  readonly workspacePath?: string | null
  assertToolAllowed(toolName: string): void
  dispatchTool(
    input: Readonly<RuntimeWorkflowRunToolDispatchInput>,
  ): Promise<RuntimeCapabilityExecutionResult>
}

export interface RuntimeWorkflowRunExecutionResult {
  readonly status: RuntimeWorkflowRunExecutionResultStatus
  readonly runId: string
  readonly completedStepCount: number
  readonly failedStepIndex?: number
  readonly recoveryPolicy?: RuntimeRecoveryPolicy
}

export interface RuntimeWorkflowRunLedgerRecord {
  readonly run: Readonly<WorkflowRun>
  readonly steps: readonly Readonly<WorkflowStepRun>[]
}

/**
 * Main-owned durable authority for one WorkflowRun ledger record.
 *
 * Implementations may bind a session-scoped SQLite ledger internally. The
 * executor addresses only the run identity and never reaches Renderer storage.
 */
export interface RuntimeWorkflowRunStorePort {
  read(runId: string): Awaitable<Readonly<RuntimeWorkflowRunLedgerRecord> | null>
  upsert(record: Readonly<RuntimeWorkflowRunLedgerRecord>, nowMs: number): Awaitable<void>
  mutate(mutation: Readonly<WorkflowRunLedgerMutation>, nowMs: number): Awaitable<void>
}

export interface RuntimeWorkflowCapabilityDispatchPort {
  dispatch(
    request: Readonly<RuntimeCapabilityExecutionRequest>,
  ): Promise<RuntimeCapabilityExecutionResult>
}

export interface ExecuteRuntimeWorkflowRunOptions {
  readonly workflow: Readonly<WorkflowProfile>
  readonly record: Readonly<RuntimeWorkflowRunLedgerRecord>
  readonly store: Readonly<RuntimeWorkflowRunStorePort>
  readonly sessionAllowedTools?: readonly string[] | null
  readonly registeredTools?: readonly string[] | null
  readonly workspacePath?: string | null
  readonly startStepIndex?: number
  readonly now?: () => number
  readonly stepHandler?: (
    context: Readonly<RuntimeWorkflowStepExecutionContext>,
  ) => Awaitable<Readonly<RuntimeWorkflowStepHandlerResult>>
  readonly capabilities?: readonly Readonly<RuntimeCapabilityEntry>[]
  readonly capabilityDispatchPort?: Readonly<RuntimeWorkflowCapabilityDispatchPort>
}

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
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

function resolveAllowedTools(input: Readonly<{
  workflowAllowedTools?: readonly string[] | null
  sessionAllowedTools?: readonly string[] | null
  registeredTools?: readonly string[] | null
}>): string[] {
  const workflowTools = uniqueStrings(input.workflowAllowedTools ?? [])
  if (workflowTools.length === 0) return []
  const sessionTools = Array.isArray(input.sessionAllowedTools)
    ? new Set(uniqueStrings(input.sessionAllowedTools))
    : null
  const registeredTools = Array.isArray(input.registeredTools)
    ? new Set(uniqueStrings(input.registeredTools))
    : null
  return workflowTools.filter((toolName) => (
    (!sessionTools || sessionTools.has(toolName))
    && (!registeredTools || registeredTools.has(toolName))
  ))
}

function normalizeStepHandlerStatus(value: unknown): RuntimeWorkflowStepHandlerStatus {
  return value === 'failed'
    || value === 'skipped'
    || value === 'paused'
    || value === 'waiting_approval'
    || value === 'cancelled'
    ? value
    : 'success'
}

function stepStatusFromHandlerStatus(
  status: RuntimeWorkflowStepHandlerStatus,
): WorkflowStepStatus {
  if (status === 'failed') return 'failed'
  if (status === 'skipped') return 'skipped'
  if (status === 'paused' || status === 'waiting_approval') return 'running'
  if (status === 'cancelled') return 'failed'
  return 'success'
}

function runStatusFromHandlerStatus(
  status: RuntimeWorkflowStepHandlerStatus,
  isFinalStep: boolean,
): WorkflowRunStatus {
  if (status === 'failed') return 'failed'
  if (status === 'paused') return 'paused'
  if (status === 'waiting_approval') return 'waiting_approval'
  if (status === 'cancelled') return 'cancelled'
  if (isFinalStep && (status === 'success' || status === 'skipped')) return 'completed'
  return 'running'
}

function createWorkflowToolNotAllowedPolicy(input: Readonly<{
  workflowId: string
  stepId: string
  toolName: string
  allowedTools: readonly string[]
}>): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'workflow_tool_not_allowed',
    kind: 'tool_precondition_failed',
    scope: 'tool',
    severity: 'blocked',
    retryable: false,
    action: 'update_workflow_sandbox_or_step_handler',
    title: 'Workflow tool is outside the sandbox',
    summary: `Workflow step ${input.stepId} attempted to use ${input.toolName}, but the run sandbox does not allow it.`,
    modelInstruction: 'Do not call tools outside the WorkflowRun sandbox. Ask for a workflow/sandbox update or choose an allowed tool.',
    details: {
      workflowId: input.workflowId,
      stepId: input.stepId,
      toolName: input.toolName,
      allowedTools: [...input.allowedTools],
    },
  })
}

function createWorkflowStepFailedPolicy(input: Readonly<{
  workflowId: string
  stepId: string
  message: string
}>): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'workflow_step_failed',
    kind: 'tool_precondition_failed',
    scope: 'runtime',
    severity: 'error',
    retryable: true,
    action: 'retry_workflow_step_after_fix',
    title: 'Workflow step failed',
    summary: input.message,
    modelInstruction: 'Inspect the failed WorkflowRun step, preserve already completed artifacts, then retry from the latest safe checkpoint or ask the user for missing input.',
    details: {
      workflowId: input.workflowId,
      stepId: input.stepId,
    },
  })
}

function createMissingCapabilityPolicy(input: Readonly<{
  workflowId: string
  stepId: string
  toolName: string
}>): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'workflow_capability_unavailable',
    kind: 'tool_precondition_failed',
    scope: 'tool',
    severity: 'blocked',
    retryable: true,
    action: 'mount_required_tool_or_update_workflow',
    title: 'Workflow capability is unavailable',
    summary: `Workflow step ${input.stepId} needs ${input.toolName}, but that capability is not mounted for this run.`,
    modelInstruction: 'Do not continue the WorkflowRun until the required tool is mounted or the workflow step is updated.',
    details: {
      workflowId: input.workflowId,
      stepId: input.stepId,
      toolName: input.toolName,
    },
  })
}

function createMissingStepHandlerPolicy(input: Readonly<{
  workflowId: string
  stepId: string
}>): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'workflow_step_handler_missing',
    kind: 'tool_precondition_failed',
    scope: 'runtime',
    severity: 'blocked',
    retryable: true,
    action: 'attach_workflow_step_handler',
    title: 'Workflow step handler is missing',
    summary: `Workflow step ${input.stepId} cannot run because no step handler is attached.`,
    modelInstruction: 'Do not mark the WorkflowRun complete. Attach a concrete step handler or ask the user to run this workflow through a supported execution surface.',
    details: {
      workflowId: input.workflowId,
      stepId: input.stepId,
    },
  })
}

class RuntimeWorkflowRunExecutorError extends Error {
  readonly recoveryPolicy: RuntimeRecoveryPolicy

  constructor(recoveryPolicy: RuntimeRecoveryPolicy) {
    super(recoveryPolicy.summary)
    this.name = 'RuntimeWorkflowRunExecutorError'
    this.recoveryPolicy = recoveryPolicy
  }
}

function createDispatchTool(input: Readonly<{
  workflow: Readonly<WorkflowProfile>
  run: Readonly<WorkflowRun>
  step: Readonly<WorkflowStepDefinition>
  allowedTools: readonly string[]
  capabilities: readonly Readonly<RuntimeCapabilityEntry>[]
  capabilityDispatchPort?: Readonly<RuntimeWorkflowCapabilityDispatchPort>
  workspacePath?: string | null
}>) {
  const capabilitiesByName = new Map(
    input.capabilities.map((capability) => [capability.name, capability]),
  )
  const assertToolAllowed = (rawToolName: string) => {
    const toolName = rawToolName.trim()
    if (!toolName || !input.allowedTools.includes(toolName)) {
      throw new RuntimeWorkflowRunExecutorError(createWorkflowToolNotAllowedPolicy({
        workflowId: input.workflow.id,
        stepId: input.step.id,
        toolName,
        allowedTools: input.allowedTools,
      }))
    }
  }
  const dispatchTool = async (
    request: Readonly<RuntimeWorkflowRunToolDispatchInput>,
  ): Promise<RuntimeCapabilityExecutionResult> => {
    const toolName = request.toolName.trim()
    assertToolAllowed(toolName)
    const capability = capabilitiesByName.get(toolName)
    if (!capability || !input.capabilityDispatchPort) {
      throw new RuntimeWorkflowRunExecutorError(createMissingCapabilityPolicy({
        workflowId: input.workflow.id,
        stepId: input.step.id,
        toolName,
      }))
    }
    return await input.capabilityDispatchPort.dispatch({
      capability,
      args: { ...(request.args ?? {}) },
      sessionId: input.run.sessionId,
      workspacePath: input.workspacePath ?? null,
    })
  }
  return Object.freeze({ assertToolAllowed, dispatchTool })
}

function readStepRun(
  record: Readonly<RuntimeWorkflowRunLedgerRecord>,
  stepIndex: number,
): Readonly<WorkflowStepRun> | null {
  return record.steps.find((step) => step.stepIndex === stepIndex) ?? null
}

async function requireStoredRecord(
  store: Readonly<RuntimeWorkflowRunStorePort>,
  runId: string,
): Promise<Readonly<RuntimeWorkflowRunLedgerRecord>> {
  const record = await store.read(runId)
  if (!record) {
    throw new Error(`Main WorkflowRun store lost record ${runId}.`)
  }
  return record
}

async function persistStepMutation(input: Readonly<{
  store: Readonly<RuntimeWorkflowRunStorePort>
  runId: string
  nowMs: number
  stepIndex: number
  runStatus?: WorkflowRunStatus
  step: Readonly<WorkflowRunLedgerStepUpdate>
  metadata?: Readonly<Record<string, unknown>>
}>): Promise<void> {
  await input.store.mutate({
    runId: input.runId,
    status: input.runStatus,
    currentStepIndex: input.stepIndex,
    ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
    step: {
      stepIndex: input.stepIndex,
      ...input.step,
      ...(input.step.inputRefs ? { inputRefs: [...input.step.inputRefs] } : {}),
      ...(input.step.outputArtifacts
        ? { outputArtifacts: [...input.step.outputArtifacts] }
        : {}),
      ...(input.step.checks ? { checks: [...input.step.checks] } : {}),
    },
  }, input.nowMs)
}

export async function executeRuntimeWorkflowRun(
  options: Readonly<ExecuteRuntimeWorkflowRunOptions>,
): Promise<RuntimeWorkflowRunExecutionResult> {
  const now = options.now ?? (() => Date.now())
  const runId = options.record.run.runId
  let currentRecord = await options.store.read(runId)
  if (!currentRecord) {
    await options.store.upsert(options.record, now())
    currentRecord = await requireStoredRecord(options.store, runId)
  }
  const capabilities = [...(options.capabilities ?? [])]
  const allowedTools = resolveAllowedTools({
    workflowAllowedTools: options.workflow.sandbox?.allowedTools
      ?? options.workflow.requiredCapabilities
      ?? [],
    sessionAllowedTools: options.sessionAllowedTools,
    registeredTools: options.registeredTools
      ?? (options.capabilities
        ? capabilities.map((capability) => capability.name)
        : undefined),
  })
  const requestedStartStepIndex = options.startStepIndex
    ?? currentRecord.run.currentStepIndex
    ?? 0
  const startStepIndex = Math.max(0, Math.trunc(requestedStartStepIndex))
  const startedAtMs = now()
  await options.store.mutate({
    runId,
    status: 'running',
    currentStepIndex: startStepIndex,
    metadata: {
      workflowExecutor: {
        startedAtMs,
        allowedTools,
      },
    },
  }, startedAtMs)
  currentRecord = await requireStoredRecord(options.store, runId)

  let completedStepCount = 0
  for (let stepIndex = startStepIndex; stepIndex < options.workflow.steps.length; stepIndex += 1) {
    const definition = options.workflow.steps[stepIndex]
    if (!definition || definition.label === undefined) continue
    const stepRun = readStepRun(currentRecord, stepIndex)
    if (!stepRun) continue
    const stepToolHints = uniqueStrings(definition.toolHints ?? [])
    const disallowedHint = stepToolHints.find((toolName) => !allowedTools.includes(toolName))
    if (disallowedHint) {
      const policy = createWorkflowToolNotAllowedPolicy({
        workflowId: options.workflow.id,
        stepId: definition.id,
        toolName: disallowedHint,
        allowedTools,
      })
      const completedAtMs = now()
      await persistStepMutation({
        store: options.store,
        runId,
        nowMs: completedAtMs,
        stepIndex,
        runStatus: 'failed',
        step: {
          status: 'failed',
          completedAtMs,
          errorSummary: policy.summary,
          recoveryPolicy: policy,
        },
      })
      return {
        status: 'failed',
        runId,
        completedStepCount,
        failedStepIndex: stepIndex,
        recoveryPolicy: policy,
      }
    }

    const stepStartedAtMs = now()
    await persistStepMutation({
      store: options.store,
      runId,
      nowMs: stepStartedAtMs,
      stepIndex,
      runStatus: 'running',
      step: {
        status: 'running',
        startedAtMs: stepStartedAtMs,
        inputRefs: stepToolHints,
        checks: definition.verify,
      },
    })
    currentRecord = await requireStoredRecord(options.store, runId)

    if (!options.stepHandler) {
      const policy = createMissingStepHandlerPolicy({
        workflowId: options.workflow.id,
        stepId: definition.id,
      })
      const completedAtMs = now()
      await persistStepMutation({
        store: options.store,
        runId,
        nowMs: completedAtMs,
        stepIndex,
        runStatus: 'failed',
        step: {
          status: 'failed',
          completedAtMs,
          errorSummary: policy.summary,
          recoveryPolicy: policy,
        },
      })
      return {
        status: 'failed',
        runId,
        completedStepCount,
        failedStepIndex: stepIndex,
        recoveryPolicy: policy,
      }
    }

    const currentStepRun = readStepRun(currentRecord, stepIndex) ?? stepRun
    const dispatch = createDispatchTool({
      workflow: options.workflow,
      run: currentRecord.run,
      step: definition,
      allowedTools,
      capabilities,
      capabilityDispatchPort: options.capabilityDispatchPort,
      workspacePath: options.workspacePath,
    })
    let handlerResult: Readonly<RuntimeWorkflowStepHandlerResult>
    try {
      handlerResult = await options.stepHandler({
        workflow: options.workflow,
        run: currentRecord.run,
        step: definition,
        stepRun: currentStepRun,
        stepIndex,
        allowedTools,
        stepToolHints,
        workspacePath: options.workspacePath,
        ...dispatch,
      })
    } catch (error) {
      const policy = error instanceof RuntimeWorkflowRunExecutorError
        ? error.recoveryPolicy
        : createWorkflowStepFailedPolicy({
            workflowId: options.workflow.id,
            stepId: definition.id,
            message: error instanceof Error
              ? error.message
              : 'Workflow step handler failed.',
          })
      const completedAtMs = now()
      await persistStepMutation({
        store: options.store,
        runId,
        nowMs: completedAtMs,
        stepIndex,
        runStatus: 'failed',
        step: {
          status: 'failed',
          completedAtMs,
          errorSummary: policy.summary,
          recoveryPolicy: policy,
        },
      })
      return {
        status: 'failed',
        runId,
        completedStepCount,
        failedStepIndex: stepIndex,
        recoveryPolicy: policy,
      }
    }

    const status = normalizeStepHandlerStatus(handlerResult.status)
    const recoveryPolicy = parseRuntimeRecoveryPolicy(handlerResult.recoveryPolicy) ?? undefined
    const isFinalStep = stepIndex === options.workflow.steps.length - 1
    const runStatus = runStatusFromHandlerStatus(status, isFinalStep)
    const completedAtMs = now()
    await persistStepMutation({
      store: options.store,
      runId,
      nowMs: completedAtMs,
      stepIndex,
      runStatus,
      metadata: handlerResult.metadata,
      step: {
        status: stepStatusFromHandlerStatus(status),
        completedAtMs,
        checkpointId: handlerResult.checkpointId,
        inputRefs: handlerResult.inputRefs ? [...handlerResult.inputRefs] : undefined,
        outputArtifacts: handlerResult.outputArtifacts
          ? [...handlerResult.outputArtifacts]
          : undefined,
        checks: handlerResult.checks ? [...handlerResult.checks] : undefined,
        errorSummary: handlerResult.errorSummary,
        recoveryPolicy,
      },
    })
    currentRecord = await requireStoredRecord(options.store, runId)

    if (status === 'success' || status === 'skipped') completedStepCount += 1
    if (status === 'failed') {
      return {
        status: 'failed',
        runId,
        completedStepCount,
        failedStepIndex: stepIndex,
        recoveryPolicy,
      }
    }
    if (status === 'paused' || status === 'waiting_approval' || status === 'cancelled') {
      return {
        status: status === 'cancelled' ? 'cancelled' : status,
        runId,
        completedStepCount,
        ...(status === 'cancelled' ? { failedStepIndex: stepIndex } : {}),
        ...(recoveryPolicy ? { recoveryPolicy } : {}),
      }
    }
  }

  return {
    status: 'completed',
    runId,
    completedStepCount,
  }
}
