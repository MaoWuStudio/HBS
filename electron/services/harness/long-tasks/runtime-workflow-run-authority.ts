// SPDX-License-Identifier: MPL-2.0
import type { WorkflowProfile, WorkflowRun } from '@shared/workflows/workflowContracts'
import type { WorkflowRunLedger, WorkflowRunLedgerRecord } from '@shared/workflows/workflowRunLedger'

export const RUNTIME_WORKFLOW_RUN_AUTHORITY_METADATA_KEY = 'runtimeWorkflowRunAuthority'

const RUNTIME_WORKFLOW_RUN_AUTHORITY_SCHEMA_VERSION = 1
const MAIN_RUNTIME_WORKFLOW_RUN_OWNER = 'main-runtime-workflow-run-service'
const LEGACY_RUNTIME_WORKFLOW_RUN_OWNER = 'legacy-renderer-import'

export type RuntimeWorkflowRunAuthorityKind =
  | 'registered_execution'
  | 'plan_evidence'
  | 'legacy_import'

export interface RuntimeWorkflowRunAuthority {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_AUTHORITY_SCHEMA_VERSION
  readonly owner: typeof MAIN_RUNTIME_WORKFLOW_RUN_OWNER | typeof LEGACY_RUNTIME_WORKFLOW_RUN_OWNER
  readonly kind: RuntimeWorkflowRunAuthorityKind
  readonly executable: boolean
  readonly workflowId?: string
  readonly workflowVersion?: string
  readonly source?: 'renderer_local_storage' | 'renderer_sqlite_ledger' | 'session_metadata'
  readonly recordedAtMs: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeRecordedAt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

function authorityMetadata(authority: Readonly<RuntimeWorkflowRunAuthority>) {
  return Object.freeze({
    [RUNTIME_WORKFLOW_RUN_AUTHORITY_METADATA_KEY]: authority,
  })
}

export function createMainRegisteredWorkflowRunAuthority(
  profile: Readonly<WorkflowProfile>,
  recordedAtMs: number,
) {
  return authorityMetadata(Object.freeze({
    schemaVersion: RUNTIME_WORKFLOW_RUN_AUTHORITY_SCHEMA_VERSION,
    owner: MAIN_RUNTIME_WORKFLOW_RUN_OWNER,
    kind: 'registered_execution',
    executable: true,
    workflowId: profile.id,
    workflowVersion: profile.version,
    recordedAtMs: normalizeRecordedAt(recordedAtMs),
  }))
}

export function createMainPlanEvidenceWorkflowRunAuthority(recordedAtMs: number) {
  return authorityMetadata(Object.freeze({
    schemaVersion: RUNTIME_WORKFLOW_RUN_AUTHORITY_SCHEMA_VERSION,
    owner: MAIN_RUNTIME_WORKFLOW_RUN_OWNER,
    kind: 'plan_evidence',
    executable: false,
    recordedAtMs: normalizeRecordedAt(recordedAtMs),
  }))
}

export function createLegacyWorkflowRunAuthority(
  source: 'renderer_local_storage' | 'renderer_sqlite_ledger' | 'session_metadata',
  recordedAtMs: number,
) {
  return authorityMetadata(Object.freeze({
    schemaVersion: RUNTIME_WORKFLOW_RUN_AUTHORITY_SCHEMA_VERSION,
    owner: LEGACY_RUNTIME_WORKFLOW_RUN_OWNER,
    kind: 'legacy_import',
    executable: false,
    source,
    recordedAtMs: normalizeRecordedAt(recordedAtMs),
  }))
}

export function readRuntimeWorkflowRunAuthority(
  run: Readonly<WorkflowRun>,
): Readonly<RuntimeWorkflowRunAuthority> | null {
  const value = run.metadata[RUNTIME_WORKFLOW_RUN_AUTHORITY_METADATA_KEY]
  if (!isRecord(value)) return null
  if (
    value.schemaVersion !== RUNTIME_WORKFLOW_RUN_AUTHORITY_SCHEMA_VERSION
    || (value.owner !== MAIN_RUNTIME_WORKFLOW_RUN_OWNER && value.owner !== LEGACY_RUNTIME_WORKFLOW_RUN_OWNER)
    || (value.kind !== 'registered_execution' && value.kind !== 'plan_evidence' && value.kind !== 'legacy_import')
    || typeof value.executable !== 'boolean'
    || typeof value.recordedAtMs !== 'number'
    || !Number.isFinite(value.recordedAtMs)
  ) return null
  return value as unknown as RuntimeWorkflowRunAuthority
}

export function isMainPlanEvidenceWorkflowRun(run: Readonly<WorkflowRun>): boolean {
  const authority = readRuntimeWorkflowRunAuthority(run)
  return authority?.owner === MAIN_RUNTIME_WORKFLOW_RUN_OWNER
    && authority.kind === 'plan_evidence'
    && authority.executable === false
}

export function isMainRegisteredWorkflowRun(
  run: Readonly<WorkflowRun>,
  profile: Readonly<WorkflowProfile>,
): boolean {
  const authority = readRuntimeWorkflowRunAuthority(run)
  return authority?.owner === MAIN_RUNTIME_WORKFLOW_RUN_OWNER
    && authority.kind === 'registered_execution'
    && authority.executable === true
    && authority.workflowId === profile.id
    && authority.workflowVersion === profile.version
    && run.workflowId === profile.id
    && run.workflowVersion === profile.version
}

export function taintLegacyWorkflowRunRecord(
  record: Readonly<WorkflowRunLedgerRecord>,
  source: 'renderer_local_storage' | 'renderer_sqlite_ledger' | 'session_metadata',
  recordedAtMs: number,
): WorkflowRunLedgerRecord {
  return {
    run: {
      ...record.run,
      metadata: {
        ...record.run.metadata,
        ...createLegacyWorkflowRunAuthority(source, recordedAtMs),
      },
      artifactIds: [...record.run.artifactIds],
      ...(record.run.sandbox
        ? { sandbox: { allowedTools: [...record.run.sandbox.allowedTools] } }
        : {}),
      ...(record.run.recoveryPolicy
        ? { recoveryPolicy: structuredClone(record.run.recoveryPolicy) }
        : {}),
    },
    steps: record.steps.map((step) => ({
      ...step,
      inputRefs: [...step.inputRefs],
      outputArtifacts: [...step.outputArtifacts],
      checks: [...step.checks],
      ...(step.recoveryPolicy
        ? { recoveryPolicy: structuredClone(step.recoveryPolicy) }
        : {}),
    })),
  }
}

export function taintLegacyWorkflowRunLedger(
  ledger: Readonly<WorkflowRunLedger>,
  source: 'renderer_local_storage' | 'renderer_sqlite_ledger' | 'session_metadata',
  recordedAtMs: number,
): WorkflowRunLedger {
  const records = ledger.runs.map((run) => taintLegacyWorkflowRunRecord({
    run,
    steps: ledger.stepsByRunId[run.runId] ?? [],
  }, source, recordedAtMs))
  return {
    schemaVersion: ledger.schemaVersion,
    updatedAtMs: ledger.updatedAtMs,
    runs: records.map((record) => record.run),
    stepsByRunId: Object.fromEntries(
      records.map((record) => [record.run.runId, record.steps]),
    ),
  }
}
