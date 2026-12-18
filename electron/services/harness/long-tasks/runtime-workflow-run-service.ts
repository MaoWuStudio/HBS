// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import {
  createRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import {
  LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
  officialLongDocumentSplitWorkflow,
  parseOfficialLongDocumentExecutionMetadata,
} from '@shared/workflows/officialLongDocumentWorkflow'
import type {
  RuntimeWorkflowRunCommand,
  RuntimeWorkflowRunCommandResult,
  RuntimeWorkflowRunExecutionSuccessResult,
  RuntimeWorkflowRunJsonObject,
  RuntimeWorkflowRunRejectedResult,
} from '@shared/workflows/runtimeWorkflowRunProtocol'
import {
  RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
} from '@shared/workflows/runtimeWorkflowRunProtocol'
import type {
  WorkflowProfile,
  WorkflowRun,
  WorkflowStepRun,
} from '@shared/workflows/workflowContracts'
import {
  createWorkflowRunLedgerRecord,
  normalizeWorkflowRunLedgerSnapshot,
  type WorkflowRunLedger,
  type WorkflowRunLedgerMutation,
  type WorkflowRunLedgerRecord,
} from '@shared/workflows/workflowRunLedger'

import {
  officialLongDocumentSplitStepHandler,
} from './official-long-document-workflow-runner'
import {
  createMainPlanEvidenceWorkflowRunAuthority,
  createMainRegisteredWorkflowRunAuthority,
  isMainRegisteredWorkflowRun,
  taintLegacyWorkflowRunRecord,
} from './runtime-workflow-run-authority'
import {
  executeRuntimeWorkflowRun,
  type RuntimeWorkflowRunExecutionResult,
  type RuntimeWorkflowRunLedgerRecord,
  type RuntimeWorkflowRunStorePort,
  type RuntimeWorkflowStepExecutionContext,
  type RuntimeWorkflowStepHandlerResult,
} from './runtime-workflow-run-executor'

type Awaitable<T> = T | Promise<T>

export interface RuntimeWorkflowRunServiceStorePort {
  readSession(sessionId: string): Awaitable<WorkflowRunLedger>
  upsertRecord(
    sessionId: string,
    record: Readonly<RuntimeWorkflowRunLedgerRecord>,
    nowMs: number,
  ): Awaitable<void>
  mutate(
    sessionId: string,
    mutation: Readonly<WorkflowRunLedgerMutation>,
    nowMs: number,
  ): Awaitable<void>
  importLegacyRecordsOnce(
    sessionId: string,
    records: readonly Readonly<WorkflowRunLedgerRecord>[],
    nowMs: number,
  ): Awaitable<Readonly<{
    importedRunCount: number
    skippedRunCount: number
  }>>
}

export interface RuntimeWorkflowRunRegistration {
  readonly profile: Readonly<WorkflowProfile>
  readonly stepHandler: (
    context: Readonly<RuntimeWorkflowStepExecutionContext>,
  ) => Awaitable<Readonly<RuntimeWorkflowStepHandlerResult>>
}

export interface RuntimeWorkflowRunServiceDependencies {
  readonly store: Readonly<RuntimeWorkflowRunServiceStorePort>
  readonly sessionExists: (sessionId: string) => boolean
  readonly resolveCapabilities: (
    sessionId: string,
    workspacePath: string,
  ) => Awaitable<readonly Readonly<RuntimeCapabilityEntry>[] | null>
  readonly dispatchCapability: (
    request: Readonly<RuntimeCapabilityExecutionRequest>,
  ) => Promise<RuntimeCapabilityExecutionResult>
  readonly normalizeWorkspacePath?: (workspacePath: string) => string
  readonly registrations?: readonly Readonly<RuntimeWorkflowRunRegistration>[]
  readonly now?: () => number
}

class RuntimeWorkflowRunServiceError extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, message: string, retryable = false) {
    super(message)
    this.name = 'RuntimeWorkflowRunServiceError'
    this.code = code
    this.retryable = retryable
  }
}

const DEFAULT_REGISTRATIONS: readonly Readonly<RuntimeWorkflowRunRegistration>[] = Object.freeze([
  Object.freeze({
    profile: officialLongDocumentSplitWorkflow,
    stepHandler: officialLongDocumentSplitStepHandler,
  }),
])

function recoverySummary(policy: Readonly<RuntimeRecoveryPolicy> | undefined) {
  return policy
    ? Object.freeze({
        code: policy.code,
        summary: policy.summary,
        retryable: policy.retryable,
      })
    : undefined
}

function rejected(
  command: RuntimeWorkflowRunCommand,
  error: unknown,
): Readonly<RuntimeWorkflowRunRejectedResult> {
  const normalized = error instanceof RuntimeWorkflowRunServiceError
    ? error
    : new RuntimeWorkflowRunServiceError(
        'runtime_workflow_run_internal_error',
        error instanceof Error ? error.message : 'WorkflowRun command failed.',
        true,
      )
  return Object.freeze({
    schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
    requestId: command.requestId,
    command: command.command,
    ok: false,
    errorCode: normalized.code,
    errorMessage: normalized.message,
    retryable: normalized.retryable,
  })
}

function executionSuccess(
  command: Exclude<RuntimeWorkflowRunCommand, { readonly command: 'import_legacy' }>,
  result: Readonly<RuntimeWorkflowRunExecutionResult>,
): Readonly<RuntimeWorkflowRunExecutionSuccessResult> {
  return Object.freeze({
    schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
    requestId: command.requestId,
    command: command.command,
    ok: true,
    runId: result.runId,
    status: result.status,
    completedStepCount: result.completedStepCount,
    ...(result.failedStepIndex === undefined
      ? {}
      : { failedStepIndex: result.failedStepIndex }),
    ...(result.recoveryPolicy
      ? { recovery: recoverySummary(result.recoveryPolicy)! }
      : {}),
  })
}

function recordFromLedger(
  ledger: Readonly<WorkflowRunLedger>,
  runId: string,
): Readonly<RuntimeWorkflowRunLedgerRecord> | null {
  const run = ledger.runs.find((candidate) => candidate.runId === runId)
  if (!run) return null
  return Object.freeze({
    run,
    steps: Object.freeze([...(ledger.stepsByRunId[runId] ?? [])]),
  })
}

function recordedProjectPath(run: Readonly<WorkflowRun>): string | null {
  const value = run.metadata.projectPath
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function sameStrings(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function assertRegisteredResumeRecord(
  record: Readonly<RuntimeWorkflowRunLedgerRecord>,
  registration: Readonly<RuntimeWorkflowRunRegistration>,
) {
  const { run, steps } = record
  if (!isMainRegisteredWorkflowRun(run, registration.profile)) {
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_resume_authority_invalid',
      'Only a Main-created registered WorkflowRun can be resumed.',
    )
  }
  if (run.status !== 'failed') {
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_resume_status_invalid',
      'Only a failed Main-owned WorkflowRun can be resumed.',
    )
  }
  const expectedTools = registration.profile.sandbox?.allowedTools ?? []
  const recordedTools = run.sandbox?.allowedTools ?? []
  const topologyMatches = steps.length === registration.profile.steps.length
    && steps.every((step, index) => (
      step.runId === run.runId
      && step.stepIndex === index
      && step.stepId === `${run.runId}:step-${index + 1}`
      && step.name === registration.profile.steps[index]?.label
    ))
    && run.currentStepIndex >= 0
    && run.currentStepIndex < steps.length
  if (!topologyMatches || !sameStrings(recordedTools, expectedTools)) {
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_resume_topology_invalid',
      'The persisted WorkflowRun no longer matches its Main registration.',
    )
  }
  if (!recordedProjectPath(run)) {
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_resume_workspace_missing',
      'The Main-owned WorkflowRun has no recorded workspace binding.',
    )
  }
}

function resetStepForResume(step: Readonly<WorkflowStepRun>): WorkflowStepRun {
  const {
    startedAtMs: _startedAtMs,
    completedAtMs: _completedAtMs,
    errorSummary: _errorSummary,
    recoveryPolicyId: _recoveryPolicyId,
    recoveryPolicy: _recoveryPolicy,
    ...rest
  } = step
  return {
    ...rest,
    inputRefs: [...rest.inputRefs],
    outputArtifacts: [...rest.outputArtifacts],
    checks: [...rest.checks],
    status: 'idle',
  }
}

function resolveResumeTarget(input: {
  registration: Readonly<RuntimeWorkflowRunRegistration>
  run: Readonly<WorkflowRun>
  steps: readonly Readonly<WorkflowStepRun>[]
  requestedStepIndex?: number
}) {
  const requestedStep = input.requestedStepIndex === undefined
    ? input.steps.find((step) => step.status === 'failed')
      ?? input.steps.find((step) => step.stepIndex === input.run.currentStepIndex)
    : input.steps.find((step) => step.stepIndex === input.requestedStepIndex)
  if (!requestedStep) {
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_resume_step_missing',
      'The requested WorkflowRun step does not exist.',
    )
  }
  if (requestedStep.status !== 'failed') {
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_resume_step_not_failed',
      'Only a failed WorkflowRun step can be resumed.',
    )
  }
  const policy = requestedStep.recoveryPolicy ?? input.run.recoveryPolicy
  if (policy?.kind === 'checkpoint_conflict') {
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_resume_checkpoint_conflict',
      policy.ui.nextStep ?? policy.ui.summary ?? policy.summary,
    )
  }
  if (policy?.retryable === false) {
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_resume_not_retryable',
      policy.ui.summary ?? policy.summary,
    )
  }
  const mustRescan = policy?.code === 'long_document_split_source_stale'
    || policy?.action === 'rescan_chapter_boundaries_before_resume'
  if (mustRescan) {
    const scanStepIndex = input.registration.profile.steps.findIndex(
      (step) => step.id === 'scan-boundaries',
    )
    if (scanStepIndex >= 0) return scanStepIndex
  }
  return requestedStep.stepIndex
}

function createResumeRecord(input: {
  record: Readonly<RuntimeWorkflowRunLedgerRecord>
  targetStepIndex: number
  requestedStepIndex: number
  nowMs: number
}): WorkflowRunLedgerRecord {
  const requestedStep = input.record.steps.find(
    (step) => step.stepIndex === input.requestedStepIndex,
  )
  const previousPolicy = requestedStep?.recoveryPolicy ?? input.record.run.recoveryPolicy
  const previousSummary = requestedStep?.errorSummary
    ?? previousPolicy?.ui.summary
    ?? previousPolicy?.summary
    ?? input.record.run.recoveryPolicyId
  const {
    completedAtMs: _completedAtMs,
    recoveryPolicyId: _recoveryPolicyId,
    recoveryPolicy: _recoveryPolicy,
    ...runWithoutTerminalState
  } = input.record.run
  return {
    run: {
      ...runWithoutTerminalState,
      status: 'pending',
      currentStepIndex: input.targetStepIndex,
      artifactIds: [...runWithoutTerminalState.artifactIds],
      ...(runWithoutTerminalState.sandbox
        ? { sandbox: { allowedTools: [...runWithoutTerminalState.sandbox.allowedTools] } }
        : {}),
      metadata: {
        ...runWithoutTerminalState.metadata,
        workflowResume: {
          requestedAtMs: input.nowMs,
          source: 'main-runtime-workflow-run-service',
          fromStepIndex: input.requestedStepIndex,
          targetStepIndex: input.targetStepIndex,
          previousStatus: input.record.run.status,
          ...(previousPolicy?.code ? { previousRecoveryPolicyId: previousPolicy.code } : {}),
          ...(previousSummary ? { previousRecoverySummary: previousSummary } : {}),
        },
      },
    },
    steps: input.record.steps.map((step) => (
      step.stepIndex >= input.targetStepIndex ? resetStepForResume(step) : { ...step }
    )),
  }
}

function staleRunRecoveryPolicy(runId: string) {
  return createRuntimeRecoveryPolicy({
    code: 'runtime_workflow_run_host_interrupted',
    kind: 'tool_precondition_failed',
    scope: 'runtime',
    severity: 'error',
    retryable: true,
    action: 'resume_workflow_from_last_failed_step',
    title: 'WorkflowRun host execution was interrupted',
    summary: 'The Main host no longer owns the execution lease for this running WorkflowRun.',
    modelInstruction: 'Inspect the persisted WorkflowRun evidence and resume only from the failed step after confirming the workspace state.',
    details: { runId },
  })
}

function unexpectedExecutionPolicy(runId: string, error: unknown) {
  return createRuntimeRecoveryPolicy({
    code: 'runtime_workflow_run_executor_failed',
    kind: 'tool_precondition_failed',
    scope: 'runtime',
    severity: 'error',
    retryable: true,
    action: 'inspect_workflow_executor_and_retry_step',
    title: 'WorkflowRun executor failed',
    summary: error instanceof Error ? error.message : 'The WorkflowRun executor failed unexpectedly.',
    modelInstruction: 'Preserve completed artifacts, inspect the failed step evidence, and retry only from the persisted safe point.',
    details: { runId },
  })
}

function cloneMetadata(
  metadata: Readonly<RuntimeWorkflowRunJsonObject> | undefined,
): Record<string, unknown> {
  return metadata ? { ...metadata } : {}
}

function uniqueRequiredCapabilities(profile: Readonly<WorkflowProfile>) {
  return [...new Set(
    (profile.sandbox?.allowedTools ?? profile.requiredCapabilities ?? [])
      .map((name) => name.trim())
      .filter(Boolean),
  )]
}

function selectCapabilities(
  profile: Readonly<WorkflowProfile>,
  entries: readonly Readonly<RuntimeCapabilityEntry>[] | null,
) {
  const required = uniqueRequiredCapabilities(profile)
  if (required.length === 0) return []
  if (!entries) {
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_capability_registry_unavailable',
      'The Main capability registry is unavailable for this WorkflowRun.',
      true,
    )
  }
  const selected: RuntimeCapabilityEntry[] = []
  for (const name of required) {
    const matches = entries.filter((entry) => entry.name === name)
    if (matches.length !== 1) {
      throw new RuntimeWorkflowRunServiceError(
        'runtime_workflow_run_capability_identity_ambiguous',
        `The Main capability registry did not resolve exactly one ${name} capability.`,
        true,
      )
    }
    const capability = matches[0]!
    if (
      !capability.enabled
      || !capability.mounted
      || !capability.audit.executable
      || capability.audit.state !== 'ready'
    ) {
      throw new RuntimeWorkflowRunServiceError(
        'runtime_workflow_run_capability_not_executable',
        `The Main capability ${name} is not executable for this WorkflowRun.`,
        true,
      )
    }
    selected.push(capability)
  }
  return selected
}

export function createRuntimeWorkflowRunService(
  dependencies: Readonly<RuntimeWorkflowRunServiceDependencies>,
) {
  const now = dependencies.now ?? (() => Date.now())
  const normalizeWorkspacePath = dependencies.normalizeWorkspacePath ?? ((value: string) => value.trim())
  const registrations = new Map(
    (dependencies.registrations ?? DEFAULT_REGISTRATIONS)
      .map((registration) => [registration.profile.id, registration] as const),
  )
  const activeRunIds = new Set<string>()
  const activeWorkflowKeys = new Set<string>()
  let lastAllocatedNowMs = 0

  const workflowKey = (sessionId: string, workflowId: string) => `${sessionId}\u0000${workflowId}`

  function acquireExecutionLease(sessionId: string, workflowId: string, runId: string) {
    const key = workflowKey(sessionId, workflowId)
    if (activeRunIds.has(runId) || activeWorkflowKeys.has(key)) {
      throw new RuntimeWorkflowRunServiceError(
        'runtime_workflow_run_already_active',
        'The Main host already owns an active lease for this WorkflowRun.',
        true,
      )
    }
    activeRunIds.add(runId)
    activeWorkflowKeys.add(key)
    let released = false
    return () => {
      if (released) return
      released = true
      activeRunIds.delete(runId)
      activeWorkflowKeys.delete(key)
    }
  }

  async function readRecord(sessionId: string, runId: string) {
    return recordFromLedger(await dependencies.store.readSession(sessionId), runId)
  }

  function executorStore(sessionId: string): RuntimeWorkflowRunStorePort {
    return Object.freeze({
      read: async (runId: string) => await readRecord(sessionId, runId),
      upsert: async (
        record: Readonly<RuntimeWorkflowRunLedgerRecord>,
        nowMs: number,
      ) => {
        if (record.run.sessionId !== sessionId) {
          throw new RuntimeWorkflowRunServiceError(
            'runtime_workflow_run_session_mismatch',
            'WorkflowRun record session does not match its Main store partition.',
          )
        }
        await dependencies.store.upsertRecord(sessionId, record, nowMs)
      },
      mutate: async (
        mutation: Readonly<WorkflowRunLedgerMutation>,
        nowMs: number,
      ) => {
        await dependencies.store.mutate(sessionId, mutation, nowMs)
      },
    })
  }

  function requireSession(sessionId: string) {
    if (!dependencies.sessionExists(sessionId)) {
      throw new RuntimeWorkflowRunServiceError(
        'runtime_workflow_run_session_not_found',
        'The Main host could not find the WorkflowRun session.',
      )
    }
  }

  function requireRegistration(workflowId: string) {
    const registration = registrations.get(workflowId)
    if (!registration) {
      throw new RuntimeWorkflowRunServiceError(
        'runtime_workflow_run_not_registered',
        'The requested WorkflowRun has no Main-owned registered executor.',
      )
    }
    return registration
  }

  async function allocateRecord(input: {
    workflowId: string
    workflowVersion: string
    sessionId: string
    planId?: string
    stepLabels: string[]
    sandboxTools?: string[]
    metadata?: Record<string, unknown>
  }) {
    const ledger = await dependencies.store.readSession(input.sessionId)
    const firstNowMs = Math.max(now(), lastAllocatedNowMs + 1)
    for (let offset = 0; offset < 100; offset += 1) {
      const record = createWorkflowRunLedgerRecord({
        ...input,
        nowMs: firstNowMs + offset,
      })
      if (!ledger.runs.some((run) => run.runId === record.run.runId)) {
        lastAllocatedNowMs = firstNowMs + offset
        return record
      }
    }
    throw new RuntimeWorkflowRunServiceError(
      'runtime_workflow_run_identity_exhausted',
      'The Main host could not allocate a unique WorkflowRun identity.',
      true,
    )
  }

  async function markUnexpectedFailure(
    sessionId: string,
    runId: string,
    error: unknown,
  ): Promise<RuntimeWorkflowRunExecutionResult> {
    const record = await readRecord(sessionId, runId)
    const policy = unexpectedExecutionPolicy(runId, error)
    const completedAtMs = now()
    if (record) {
      const step = record.steps.find((item) => item.stepIndex === record.run.currentStepIndex)
      await dependencies.store.mutate(sessionId, {
        runId,
        status: 'failed',
        currentStepIndex: record.run.currentStepIndex,
        completedAtMs,
        recoveryPolicy: policy,
        ...(step
          ? {
              step: {
                stepIndex: step.stepIndex,
                status: 'failed',
                completedAtMs,
                errorSummary: policy.summary,
                recoveryPolicy: policy,
              },
            }
          : {}),
      }, completedAtMs)
    }
    return {
      status: 'failed',
      runId,
      completedStepCount: record?.steps.filter(
        (step) => step.status === 'success' || step.status === 'skipped',
      ).length ?? 0,
      ...(record ? { failedStepIndex: record.run.currentStepIndex } : {}),
      recoveryPolicy: policy,
    }
  }

  async function executeRegisteredWithLease(input: {
    command: Exclude<RuntimeWorkflowRunCommand, { readonly command: 'import_legacy' } | { readonly command: 'create_plan_record' }>
    registration: Readonly<RuntimeWorkflowRunRegistration>
    record: Readonly<RuntimeWorkflowRunLedgerRecord>
    workspacePath: string
    capabilities: readonly Readonly<RuntimeCapabilityEntry>[]
    startStepIndex?: number
  }) {
    const { command, registration, record } = input
    const runId = record.run.runId
    try {
      return await executeRuntimeWorkflowRun({
        workflow: registration.profile,
        record,
        store: executorStore(command.sessionId),
        sessionAllowedTools: registration.profile.sandbox?.allowedTools,
        registeredTools: input.capabilities.map((capability) => capability.name),
        workspacePath: input.workspacePath,
        ...(input.startStepIndex === undefined ? {} : { startStepIndex: input.startStepIndex }),
        capabilities: input.capabilities,
        capabilityDispatchPort: Object.freeze({
          dispatch: dependencies.dispatchCapability,
        }),
        stepHandler: registration.stepHandler,
        now,
      })
    } catch (error) {
      return await markUnexpectedFailure(command.sessionId, runId, error)
    }
  }

  async function executeRegistered(
    input: Omit<Parameters<typeof executeRegisteredWithLease>[0], 'capabilities'>,
  ) {
    const releaseLease = acquireExecutionLease(
      input.command.sessionId,
      input.registration.profile.id,
      input.record.run.runId,
    )
    try {
      const capabilities = selectCapabilities(
        input.registration.profile,
        await dependencies.resolveCapabilities(input.command.sessionId, input.workspacePath),
      )
      return await executeRegisteredWithLease({ ...input, capabilities })
    } finally {
      releaseLease()
    }
  }

  async function createPlanRecord(
    command: Extract<RuntimeWorkflowRunCommand, { readonly command: 'create_plan_record' }>,
  ) {
    requireSession(command.sessionId)
    const authorityNowMs = now()
    const record = await allocateRecord({
      workflowId: command.workflowId,
      workflowVersion: command.workflowVersion,
      sessionId: command.sessionId,
      ...(command.planId ? { planId: command.planId } : {}),
      stepLabels: [...command.stepLabels],
      metadata: {
        ...cloneMetadata(command.metadata),
        ...createMainPlanEvidenceWorkflowRunAuthority(authorityNowMs),
      },
    })
    await dependencies.store.upsertRecord(command.sessionId, record, now())
    return executionSuccess(command, {
      status: 'pending',
      runId: record.run.runId,
      completedStepCount: 0,
    })
  }

  async function startRegistered(
    command: Extract<RuntimeWorkflowRunCommand, { readonly command: 'start_registered' }>,
  ) {
    requireSession(command.sessionId)
    const registration = requireRegistration(command.workflowId)
    const executionMetadata = command.workflowId === LONG_DOCUMENT_SPLIT_WORKFLOW_ID
      ? parseOfficialLongDocumentExecutionMetadata(command.executionMetadata)
      : command.executionMetadata === undefined
        ? undefined
        : null
    if (executionMetadata === null) {
      throw new RuntimeWorkflowRunServiceError(
        'runtime_workflow_run_execution_metadata_invalid',
        'The registered WorkflowRun execution metadata is missing or invalid.',
      )
    }
    const rendererMetadata = cloneMetadata(command.metadata)
    delete rendererMetadata.longDocumentSplit
    delete rendererMetadata.longDocument
    const authorityNowMs = now()
    const record = await allocateRecord({
      workflowId: registration.profile.id,
      workflowVersion: registration.profile.version,
      sessionId: command.sessionId,
      stepLabels: registration.profile.steps.map((step) => step.label),
      sandboxTools: [...(registration.profile.sandbox?.allowedTools ?? [])],
      metadata: {
        ...rendererMetadata,
        workflowName: registration.profile.name,
        source: registration.profile.source,
        projectPath: command.workspacePath,
        outputPolicy: registration.profile.outputPolicy ?? {},
        ...(executionMetadata ? { longDocumentSplit: executionMetadata } : {}),
        ...createMainRegisteredWorkflowRunAuthority(registration.profile, authorityNowMs),
      },
    })
    const result = await executeRegistered({
      command,
      registration,
      record,
      workspacePath: command.workspacePath,
    })
    return executionSuccess(command, result)
  }

  async function resume(
    command: Extract<RuntimeWorkflowRunCommand, { readonly command: 'resume' }>,
  ) {
    requireSession(command.sessionId)
    const initialRecord = await readRecord(command.sessionId, command.runId)
    if (!initialRecord || initialRecord.run.sessionId !== command.sessionId) {
      throw new RuntimeWorkflowRunServiceError(
        'runtime_workflow_run_not_found',
        'The requested WorkflowRun was not found in the Main session ledger.',
      )
    }
    const registration = requireRegistration(initialRecord.run.workflowId)
    const releaseLease = acquireExecutionLease(
      command.sessionId,
      registration.profile.id,
      command.runId,
    )
    try {
      const existing = await readRecord(command.sessionId, command.runId)
      if (!existing || existing.run.sessionId !== command.sessionId) {
        throw new RuntimeWorkflowRunServiceError(
          'runtime_workflow_run_not_found',
          'The requested WorkflowRun was not found in the Main session ledger.',
        )
      }
      const canonicalRegistration = requireRegistration(existing.run.workflowId)
      if (canonicalRegistration.profile.id !== registration.profile.id) {
        throw new RuntimeWorkflowRunServiceError(
          'runtime_workflow_run_registration_changed',
          'The canonical WorkflowRun registration changed before the resume lease was acquired.',
          true,
        )
      }
      assertRegisteredResumeRecord(existing, canonicalRegistration)
      const recordedPath = recordedProjectPath(existing.run)
      if (
        recordedPath
        && normalizeWorkspacePath(recordedPath) !== normalizeWorkspacePath(command.workspacePath)
      ) {
        throw new RuntimeWorkflowRunServiceError(
          'runtime_workflow_run_workspace_mismatch',
          'The requested workspace does not match the Main-owned WorkflowRun record.',
        )
      }
      const requestedStepIndex = command.requestedStepIndex
        ?? existing.steps.find((step) => step.status === 'failed')?.stepIndex
        ?? existing.run.currentStepIndex
      const targetStepIndex = resolveResumeTarget({
        registration: canonicalRegistration,
        run: existing.run,
        steps: existing.steps,
        requestedStepIndex,
      })
      const record = createResumeRecord({
        record: existing,
        targetStepIndex,
        requestedStepIndex,
        nowMs: now(),
      })
      const capabilities = selectCapabilities(
        canonicalRegistration.profile,
        await dependencies.resolveCapabilities(command.sessionId, recordedPath ?? command.workspacePath),
      )
      await dependencies.store.upsertRecord(command.sessionId, record, now())
      const result = await executeRegisteredWithLease({
        command,
        registration: canonicalRegistration,
        record,
        workspacePath: recordedPath ?? command.workspacePath,
        capabilities,
        startStepIndex: targetStepIndex,
      })
      return executionSuccess(command, result)
    } finally {
      releaseLease()
    }
  }

  async function importLegacy(
    command: Extract<RuntimeWorkflowRunCommand, { readonly command: 'import_legacy' }>,
  ) {
    requireSession(command.sessionId)
    const legacy = normalizeWorkflowRunLedgerSnapshot(command.ledgerSnapshot)
    if (legacy.runs.length === 0) {
      throw new RuntimeWorkflowRunServiceError(
        'runtime_workflow_run_legacy_import_empty',
        'An empty legacy WorkflowRun snapshot cannot consume the one-time import.',
      )
    }
    const importedAtMs = now()
    const records = legacy.runs
      .filter((run) => run.sessionId === command.sessionId)
      .map((run) => taintLegacyWorkflowRunRecord({
        run,
        steps: legacy.stepsByRunId[run.runId] ?? [],
      }, 'renderer_local_storage', importedAtMs))
    const invalidSessionRunCount = legacy.runs.length - records.length
    const result = await dependencies.store.importLegacyRecordsOnce(
      command.sessionId,
      records,
      importedAtMs,
    )
    return Object.freeze({
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      requestId: command.requestId,
      command: command.command,
      ok: true as const,
      importedRunCount: result.importedRunCount,
      skippedRunCount: result.skippedRunCount + invalidSessionRunCount,
    })
  }

  async function recoverInterruptedRuns(sessionId: string) {
    const ledger = await dependencies.store.readSession(sessionId)
    for (const run of ledger.runs) {
      if (run.status !== 'running' || activeRunIds.has(run.runId)) continue
      const policy = staleRunRecoveryPolicy(run.runId)
      const completedAtMs = now()
      const step = ledger.stepsByRunId[run.runId]?.find(
        (item) => item.stepIndex === run.currentStepIndex,
      )
      await dependencies.store.mutate(sessionId, {
        runId: run.runId,
        status: 'failed',
        currentStepIndex: run.currentStepIndex,
        completedAtMs,
        recoveryPolicy: policy,
        ...(step
          ? {
              step: {
                stepIndex: step.stepIndex,
                status: 'failed',
                completedAtMs,
                errorSummary: policy.summary,
                recoveryPolicy: policy,
              },
            }
          : {}),
      }, completedAtMs)
    }
    return await dependencies.store.readSession(sessionId)
  }

  return Object.freeze({
    readLedger: async (sessionId: string) => {
      if (!dependencies.sessionExists(sessionId)) {
        return normalizeWorkflowRunLedgerSnapshot({})
      }
      return await recoverInterruptedRuns(sessionId)
    },
    execute: async (
      command: Readonly<RuntimeWorkflowRunCommand>,
    ): Promise<Readonly<RuntimeWorkflowRunCommandResult>> => {
      try {
        if (command.command === 'create_plan_record') return await createPlanRecord(command)
        if (command.command === 'start_registered') return await startRegistered(command)
        if (command.command === 'resume') return await resume(command)
        return await importLegacy(command)
      } catch (error) {
        return rejected(command, error)
      }
    },
  })
}

export type RuntimeWorkflowRunService = ReturnType<typeof createRuntimeWorkflowRunService>
