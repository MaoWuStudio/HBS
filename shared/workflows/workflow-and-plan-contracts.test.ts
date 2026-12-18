// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import type { PlanUpdatePayload } from '../chat/workbenchProtocol'
import {
  createPlanMountSnapshot,
  getPlanMountRevisionId,
  guardPlanMountWriteBack,
  isPlanMountSnapshotStale,
} from '../plans/planMountSnapshot'
import {
  LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS,
  LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
  LONG_DOCUMENT_STRUCTURE_SKILL_ID,
  officialLongDocumentSplitWorkflow,
  parseOfficialLongDocumentExecutionMetadata,
} from './officialLongDocumentWorkflow'
import {
  RUNTIME_WORKFLOW_RUN_COMMAND_NAMES,
  RUNTIME_WORKFLOW_RUN_LIMITS,
  RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
  parseRuntimeWorkflowRunCommand,
  parseRuntimeWorkflowRunCommandResult,
  parseRuntimeWorkflowRunLedgerReadRequest,
  parseRuntimeWorkflowRunLedgerUpdateEvent,
} from './runtimeWorkflowRunProtocol'
import { parseStageWorkflowRequest, parseStageWorkflowToolInput, stageWorkflowLayers } from './stageWorkflows'
import {
  WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
  createWorkflowRunLedgerRecord,
  normalizeWorkflowRunLedgerSnapshot,
  updateWorkflowRunLedger,
  upsertWorkflowRunLedgerRecord,
} from './workflowRunLedger'

describe('official long-document WorkflowProfile', () => {
  it('owns one immutable, process-neutral official profile', () => {
    expect(officialLongDocumentSplitWorkflow).toMatchObject({
      id: LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
      source: 'official',
      lifecycle: 'active',
      skillRefs: [LONG_DOCUMENT_STRUCTURE_SKILL_ID],
    })
    expect(Object.isFrozen(officialLongDocumentSplitWorkflow)).toBe(true)
    expect(Object.isFrozen(officialLongDocumentSplitWorkflow.steps)).toBe(true)
    expect(officialLongDocumentSplitWorkflow.steps.every(Object.isFrozen)).toBe(true)
  })

  it('keeps required capabilities, sandbox tools, and step hints within one allowlist', () => {
    const allowedTools = new Set(LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS)
    expect(allowedTools.size).toBe(LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS.length)
    expect(officialLongDocumentSplitWorkflow.requiredCapabilities).toEqual(
      LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS,
    )
    expect(officialLongDocumentSplitWorkflow.sandbox?.allowedTools).toEqual(
      LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS,
    )
    for (const step of officialLongDocumentSplitWorkflow.steps) {
      expect(step.toolHints?.every((toolName) => allowedTools.has(
        toolName as (typeof LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS)[number],
      )) ?? true, step.id).toBe(true)
    }
  })

  it('admits only monotonic workspace-scoped execution metadata', () => {
    expect(parseOfficialLongDocumentExecutionMetadata({
      sourceFilePath: 'books\\novel.txt',
      outputDirectory: 'exports\\novel',
      chapterRanges: [
        { id: 'chapter-1', title: '第一章', startLine: 1, endLine: 20 },
        { id: 'chapter-2', title: '第二章', startLine: 21, endLine: 40 },
      ],
      registerWithDocuments: true,
      overwriteExistingOutputs: false,
    })).toEqual({
      sourceFilePath: 'books/novel.txt',
      outputDirectory: 'exports/novel',
      chapterRanges: [
        { id: 'chapter-1', title: '第一章', startLine: 1, endLine: 20 },
        { id: 'chapter-2', title: '第二章', startLine: 21, endLine: 40 },
      ],
      registerWithDocuments: true,
      overwriteExistingOutputs: false,
    })
    expect(parseOfficialLongDocumentExecutionMetadata({
      sourceFilePath: 'books/novel.txt',
      outputDirectory: '.hongbaoshu/exports',
      chapterRanges: [{ title: '第一章', startLine: 1, endLine: 20 }],
    })).toBeNull()
    expect(parseOfficialLongDocumentExecutionMetadata({
      sourceFilePath: 'books/novel.txt',
      outputDirectory: 'exports/novel',
      chapterRanges: [
        { title: '第一章', startLine: 1, endLine: 20 },
        { title: '重叠章节', startLine: 20, endLine: 30 },
      ],
    })).toBeNull()
    expect(parseOfficialLongDocumentExecutionMetadata({
      sourceFilePath: 'books/novel.txt',
      outputDirectory: 'exports/novel',
      chapterRanges: [{
        title: '越界输出',
        startLine: 1,
        endLine: 20,
        outputPath: 'exports/elsewhere/chapter.md',
      }],
    })).toBeNull()

    const sixHundredChapters = Array.from({ length: 600 }, (_, index) => ({
      id: `ch-${index + 1}`,
      title: `第 ${index + 1} 章`,
      startLine: index * 100 + 1,
      endLine: (index + 1) * 100,
    }))
    const parsedMany = parseOfficialLongDocumentExecutionMetadata({
      sourceFilePath: 'books/long-novel.txt',
      outputDirectory: 'exports/long-novel',
      chapterRanges: sixHundredChapters,
    })
    expect(parsedMany?.chapterRanges).toHaveLength(600)
  })
})

describe('runtime WorkflowRun protocol', () => {
  const common = {
    schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
    requestId: 'request-1',
    sessionId: 'session-1',
  }

  const longDocumentExecutionMetadata = {
    sourceFilePath: 'books/novel.txt',
    outputDirectory: 'exports/novel',
    chapterRanges: [
      { title: '第一章', startLine: 1, endLine: 20 },
      { title: '第二章', startLine: 21, endLine: 40 },
    ],
  }

  function createLegacySnapshot(sessionId = common.sessionId) {
    const runId = 'workflow-run-1'
    return {
      schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
      updatedAtMs: 100,
      runs: [{
        runId,
        workflowId: 'workflow-1',
        workflowVersion: '1.0.0',
        sessionId,
        status: 'failed',
        currentStepIndex: 0,
        startedAtMs: 90,
        metadata: { source: 'legacy-local-storage' },
        artifactIds: [],
      }],
      stepsByRunId: {
        [runId]: [{
          stepId: `${runId}:step-1`,
          runId,
          stepIndex: 0,
          name: 'Prepare',
          status: 'failed',
          inputRefs: [],
          outputArtifacts: [],
          checks: [],
        }],
      },
    }
  }

  describe('runtime WorkflowRun command protocol', () => {
    it('admits the bounded commands without accepting Renderer authority fields', () => {
      const create = parseRuntimeWorkflowRunCommand({
        ...common,
        command: RUNTIME_WORKFLOW_RUN_COMMAND_NAMES.createPlanRecord,
        workflowId: ' workflow.plan ',
        workflowVersion: ' 1.0.0 ',
        planId: ' plan-1 ',
        stepLabels: [' Prepare ', 'Verify'],
        metadata: { sourceFilePath: 'book.txt', nested: { count: 1 } },
      })
      const start = parseRuntimeWorkflowRunCommand({
        ...common,
        command: RUNTIME_WORKFLOW_RUN_COMMAND_NAMES.startRegistered,
        workflowId: 'official.long-document-split',
        workspacePath: ' D:\\workspace ',
        metadata: { sourceFilePath: 'book.txt' },
        executionMetadata: longDocumentExecutionMetadata,
      })
      const resume = parseRuntimeWorkflowRunCommand({
        ...common,
        command: RUNTIME_WORKFLOW_RUN_COMMAND_NAMES.resume,
        runId: 'workflow-run-1',
        workspacePath: 'D:\\workspace',
        requestedStepIndex: 2,
      })

      expect(create).toMatchObject({
        command: 'create_plan_record',
        workflowId: 'workflow.plan',
        workflowVersion: '1.0.0',
        planId: 'plan-1',
        stepLabels: ['Prepare', 'Verify'],
      })
      expect(start).toMatchObject({
        command: 'start_registered',
        workspacePath: 'D:\\workspace',
      })
      expect(resume).toMatchObject({ command: 'resume', requestedStepIndex: 2 })
      expect(Object.isFrozen(create)).toBe(true)
      expect(Object.isFrozen(create && 'stepLabels' in create ? create.stepLabels : null)).toBe(true)
      expect(Object.isFrozen(create && 'metadata' in create ? create.metadata : null)).toBe(true)
      expect(Object.isFrozen(
        create && 'metadata' in create && create.metadata
          ? create.metadata.nested
          : null,
      )).toBe(true)

      for (const [key, value] of [
        ['ledger', createLegacySnapshot()],
        ['status', 'running'],
        ['capability', 'file_write'],
        ['capabilities', ['file_write']],
        ['profile', { id: 'forged' }],
        ['sandboxTools', ['file_write']],
        ['record', { run: {} }],
        ['stepHandler', 'renderer-owned'],
      ] as const) {
        expect(parseRuntimeWorkflowRunCommand({
          ...common,
          command: 'start_registered',
          workflowId: 'official.long-document-split',
          workspacePath: 'D:\\workspace',
          executionMetadata: longDocumentExecutionMetadata,
          [key]: value,
        }), key).toBeNull()
      }
    })

    it('fails closed for command-specific fields, bad bounds, and non-data arrays', () => {
      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'start_registered',
        workflowId: 'official.long-document-split',
        workspacePath: 'D:\\workspace',
        executionMetadata: longDocumentExecutionMetadata,
        stepLabels: ['forged'],
      })).toBeNull()
      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'resume',
        runId: 'run-1',
        workspacePath: 'D:\\workspace',
        requestedStepIndex: RUNTIME_WORKFLOW_RUN_LIMITS.stepCount,
      })).toBeNull()
      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'create_plan_record',
        workflowId: 'workflow.plan',
        workflowVersion: '1.0.0',
        stepLabels: [],
      })).toBeNull()

      const sparse = new Array(2)
      sparse[0] = 'Prepare'
      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'create_plan_record',
        workflowId: 'workflow.plan',
        workflowVersion: '1.0.0',
        stepLabels: sparse,
      })).toBeNull()
      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'unknown',
      })).toBeNull()
    })

    it('deep-clones JSON metadata and rejects accessors, cycles, custom prototypes, and excess depth', () => {
      const accessor = {}
      Object.defineProperty(accessor, 'secret', {
        enumerable: true,
        get: () => 'value',
      })
      const cyclic: Record<string, unknown> = {}
      cyclic.self = cyclic
      const customPrototype = Object.create({ inherited: true }) as Record<string, unknown>
      customPrototype.value = 1
      let tooDeep: Record<string, unknown> = {}
      const root = tooDeep
      for (let index = 0; index <= RUNTIME_WORKFLOW_RUN_LIMITS.jsonDepth; index += 1) {
        tooDeep.next = {}
        tooDeep = tooDeep.next as Record<string, unknown>
      }

      for (const metadata of [accessor, cyclic, customPrototype, { value: Number.NaN }, root]) {
        expect(parseRuntimeWorkflowRunCommand({
          ...common,
          command: 'start_registered',
          workflowId: 'official.long-document-split',
          workspacePath: 'D:\\workspace',
          executionMetadata: longDocumentExecutionMetadata,
          metadata,
        })).toBeNull()
      }

      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'start_registered',
        workflowId: 'official.long-document-split',
        workspacePath: 'D:\\workspace',
      })).toBeNull()
      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'start_registered',
        workflowId: 'official.long-document-split',
        workspacePath: 'D:\\workspace',
        executionMetadata: {
          ...longDocumentExecutionMetadata,
          chapterRanges: [
            { title: '逃逸输出', startLine: 1, endLine: 20, outputPath: '../outside.md' },
          ],
        },
      })).toBeNull()
    })

    it('admits only a bounded v1 legacy snapshot belonging to the command session', () => {
      const parsed = parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'import_legacy',
        ledgerSnapshot: createLegacySnapshot(),
      })
      expect(parsed).toMatchObject({
        command: 'import_legacy',
        ledgerSnapshot: {
          schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
          runs: [{ sessionId: common.sessionId }],
        },
      })
      expect(Object.isFrozen(parsed)).toBe(true)
      expect(Object.isFrozen(
        parsed && parsed.command === 'import_legacy' ? parsed.ledgerSnapshot : null,
      )).toBe(true)

      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'import_legacy',
        ledgerSnapshot: createLegacySnapshot('another-session'),
      })).toBeNull()
      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'import_legacy',
        ledgerSnapshot: { ...createLegacySnapshot(), schemaVersion: 2 },
      })).toBeNull()
      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'import_legacy',
        ledgerSnapshot: {
          schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
          updatedAtMs: 1,
          runs: [],
          stepsByRunId: {},
        },
      })).toBeNull()

      const snapshot = createLegacySnapshot()
      const stepsByRunId = snapshot.stepsByRunId as Record<string, unknown[]>
      stepsByRunId['unknown-run'] = []
      expect(parseRuntimeWorkflowRunCommand({
        ...common,
        command: 'import_legacy',
        ledgerSnapshot: snapshot,
      })).toBeNull()
    })
  })

  describe('runtime WorkflowRun result and event protocol', () => {
    it('parses bounded execution, import, and rejection results', () => {
      const execution = parseRuntimeWorkflowRunCommandResult({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-1',
        command: 'resume',
        ok: true,
        runId: 'run-1',
        status: 'failed',
        completedStepCount: 2,
        failedStepIndex: 2,
        recovery: { code: 'retry-step', summary: 'Retry the failed step.', retryable: true },
      })
      const imported = parseRuntimeWorkflowRunCommandResult({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-2',
        command: 'import_legacy',
        ok: true,
        importedRunCount: 1,
        skippedRunCount: 1,
      })
      const rejected = parseRuntimeWorkflowRunCommandResult({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-3',
        command: 'start_registered',
        ok: false,
        errorCode: 'workflow_not_registered',
        errorMessage: 'Workflow is not registered.',
        retryable: false,
      })

      expect(execution).toMatchObject({ ok: true, status: 'failed', failedStepIndex: 2 })
      expect(imported).toEqual({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-2',
        command: 'import_legacy',
        ok: true,
        importedRunCount: 1,
        skippedRunCount: 1,
      })
      expect(rejected).toMatchObject({ ok: false, errorCode: 'workflow_not_registered' })
      expect(Object.isFrozen(execution)).toBe(true)
      expect(Object.isFrozen(execution && execution.ok && execution.command !== 'import_legacy'
        ? execution.recovery
        : null)).toBe(true)
    })

    it('does not let import results return ledger data or incoherent execution evidence', () => {
      expect(parseRuntimeWorkflowRunCommandResult({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-1',
        command: 'import_legacy',
        ok: true,
        importedRunCount: 1,
        skippedRunCount: 0,
        ledger: createLegacySnapshot(),
      })).toBeNull()
      expect(parseRuntimeWorkflowRunCommandResult({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-1',
        command: 'resume',
        ok: true,
        runId: 'run-1',
        status: 'completed',
        completedStepCount: 2,
        failedStepIndex: 1,
      })).toBeNull()
    })

    it('strictly parses ledger read requests and update events', () => {
      expect(parseRuntimeWorkflowRunLedgerReadRequest({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        sessionId: ' session-1 ',
      })).toEqual({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        sessionId: 'session-1',
      })
      expect(parseRuntimeWorkflowRunLedgerUpdateEvent({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        event: 'ledger_updated',
        sessionId: 'session-1',
        updatedAtMs: 123,
        runId: 'run-1',
      })).toEqual({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        event: 'ledger_updated',
        sessionId: 'session-1',
        updatedAtMs: 123,
        runId: 'run-1',
      })
      expect(parseRuntimeWorkflowRunLedgerUpdateEvent({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        event: 'ledger_updated',
        sessionId: 'session-1',
        updatedAtMs: 123,
        runId: undefined,
      })).toEqual({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        event: 'ledger_updated',
        sessionId: 'session-1',
        updatedAtMs: 123,
      })
      expect(parseRuntimeWorkflowRunLedgerUpdateEvent({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        event: 'ledger_updated',
        sessionId: 'session-1',
        updatedAtMs: 123,
        ledger: createLegacySnapshot(),
      })).toBeNull()
    })

    it('omits undefined optional fields and supports 512-byte IDs and Win32 extended UTF-8 paths', () => {
      const longSessionId = 's'.repeat(512)
      const longPath = `\\\\?\\D:\\${'北'.repeat(30_000)}`
      const create = parseRuntimeWorkflowRunCommand({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'r'.repeat(512),
        sessionId: longSessionId,
        command: RUNTIME_WORKFLOW_RUN_COMMAND_NAMES.createPlanRecord,
        workflowId: 'workflow.plan',
        workflowVersion: '1.0.0',
        planId: undefined,
        stepLabels: ['Prepare'],
        metadata: { kept: 'yes', omitted: undefined, nested: { value: 1, empty: undefined } } as never,
      })
      expect(create).toMatchObject({
        sessionId: longSessionId,
        metadata: { kept: 'yes', nested: { value: 1 } },
      })
      expect(create && 'planId' in create).toBe(false)
      expect(create && 'metadata' in create && create.metadata && 'omitted' in create.metadata).toBe(false)

      const startGeneric = parseRuntimeWorkflowRunCommand({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-generic',
        sessionId: longSessionId,
        command: RUNTIME_WORKFLOW_RUN_COMMAND_NAMES.startRegistered,
        workflowId: 'custom.workflow',
        workspacePath: longPath,
        metadata: undefined,
        executionMetadata: undefined,
      })
      expect(startGeneric).toEqual({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-generic',
        sessionId: longSessionId,
        command: 'start_registered',
        workflowId: 'custom.workflow',
        workspacePath: longPath,
      })

      const resume = parseRuntimeWorkflowRunCommand({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-resume',
        sessionId: longSessionId,
        command: RUNTIME_WORKFLOW_RUN_COMMAND_NAMES.resume,
        runId: 'run-1',
        workspacePath: longPath,
        requestedStepIndex: undefined,
      })
      expect(resume && 'requestedStepIndex' in resume).toBe(false)

      const completed = parseRuntimeWorkflowRunCommandResult({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-result',
        command: 'resume',
        ok: true,
        runId: 'run-1',
        status: 'completed',
        completedStepCount: 3,
        failedStepIndex: undefined,
        recovery: undefined,
      })
      expect(completed).toEqual({
        schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
        requestId: 'request-result',
        command: 'resume',
        ok: true,
        runId: 'run-1',
        status: 'completed',
        completedStepCount: 3,
      })
    })
  })
})

describe('stage workflow wire boundary', () => {
  it('keeps declaration order within layers regardless of when the last dependency is visited', () => {
    const node = (id: string, dependsOn: string[] = []) => ({ id, title: id, prompt: id, dependsOn })
    const definition = { title: 'joins', nodes: [node('b2', ['b']), node('a2', ['a']), node('a'), node('b'), node('end', ['a2', 'b2', 'b'])] }
    expect(stageWorkflowLayers(definition)).toEqual([['a', 'b'], ['b2', 'a2'], ['end']])
  })

  it('preserves explicit dependencies, profiles and concurrency without treating labels as barriers', () => {
    const input = parseStageWorkflowToolInput('start_workflow', {
      title: 'Review',
      max_concurrency: 2,
      nodes: [
        { id: 'a', title: 'A', prompt: 'Inspect A', depends_on: [], stage: 'One', profile_id: 'reviewer' },
        { id: 'b', title: 'B', prompt: 'Inspect B', depends_on: [], stage: 'Another' },
        { id: 'join', title: 'Join', prompt: 'Report', depends_on: ['a', 'b'] },
      ],
    })
    expect(stageWorkflowLayers(input.definition!)).toEqual([['a', 'b'], ['join']])
    expect(input.definition?.maxConcurrency).toBe(2)
    expect(input.definition?.nodes[0].profileId).toBe('reviewer')
  })

  it('rejects unsupported authority fields and malformed dependencies before dispatch', () => {
    expect(parseStageWorkflowRequest({ type: 'resume', sessionId: 'root', workflowId: 'w', requestId: 'r', permission: 'full' })).toBeNull()
    expect(() => parseStageWorkflowToolInput('start_workflow', { title: 'Review', nodes: [{ id: 'a', title: 'A', prompt: 'A', depends_on: ['missing'] }] })).toThrow()
    expect(() => parseStageWorkflowToolInput('control_workflow', { workflow_id: 'w', action: 'pause', timeout_ms: 1 })).toThrow()
    expect(() => parseStageWorkflowToolInput('wait_workflow', { workflow_id: 'w', timeout_ms: -1 })).toThrow()
    expect(parseStageWorkflowToolInput('wait_workflow', { workflow_id: 'w', timeout_ms: 0 })).toEqual({ workflowId: 'w', timeoutMs: 0 })
    expect(parseStageWorkflowToolInput('wait_workflow', {})).toEqual({})
    expect(parseStageWorkflowToolInput('control_workflow', { workflow_id: 'w', action: 'resume' })).toEqual({ workflowId: 'w', action: 'resume' })
  })
})

describe('workflow run ledger', () => {
  it('normalizes malformed snapshots to an empty versioned ledger', () => {
    expect(normalizeWorkflowRunLedgerSnapshot({ schemaVersion: 99 }, 123)).toEqual({
      schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
      updatedAtMs: 123,
      runs: [],
      stepsByRunId: {},
    })
  })

  it('creates, upserts, and completes a run through id and index mutations', () => {
    const record = createWorkflowRunLedgerRecord({
      workflowId: 'workflow-1',
      workflowVersion: '1.0.0',
      sessionId: 'session-1',
      stepLabels: ['Prepare', 'Verify'],
      nowMs: 100,
    })
    const initial = upsertWorkflowRunLedgerRecord(
      normalizeWorkflowRunLedgerSnapshot({}, 90),
      record,
      100,
    )
    const firstDone = updateWorkflowRunLedger(initial, {
      runId: record.run.runId,
      step: {
        stepId: record.steps[0].stepId,
        status: 'success',
        inputRefs: [' input ', 'input'],
        outputArtifacts: ['artifact-1'],
      },
    }, 110)
    const completed = updateWorkflowRunLedger(firstDone, {
      runId: record.run.runId,
      step: { stepIndex: 1, status: 'skipped' },
    }, 120)

    expect(firstDone.stepsByRunId[record.run.runId][0]).toMatchObject({
      status: 'success',
      inputRefs: ['input'],
      outputArtifacts: ['artifact-1'],
    })
    expect(firstDone.runs[0].artifactIds).toEqual(['artifact-1'])
    expect(completed.runs[0]).toMatchObject({ status: 'completed', completedAtMs: 120 })
  })

  it('retains earlier workflow runs and their steps when a session grows past 120 runs', () => {
    const records = Array.from({ length: 121 }, (_, index) => createWorkflowRunLedgerRecord({
      workflowId: `workflow-${index}`,
      workflowVersion: '1.0.0',
      sessionId: 'session-1',
      stepLabels: ['Run'],
      nowMs: index,
    }))
    const ledger = normalizeWorkflowRunLedgerSnapshot({
      schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
      updatedAtMs: 121,
      runs: records.map((record) => record.run),
      stepsByRunId: Object.fromEntries(records.map(record => [record.run.runId, record.steps])),
    })

    expect(ledger.runs).toHaveLength(121)
    expect(ledger.runs[0].startedAtMs).toBe(0)
    expect(ledger.stepsByRunId[records[0].run.runId]).toEqual(records[0].steps)
    expect(ledger.runs.at(-1)?.startedAtMs).toBe(120)
  })
})

describe('plan mount snapshot', () => {
  function createPlan(updatedAt = '2026-08-01T00:00:00.000Z'): PlanUpdatePayload {
    return {
      metadata: {
        id: 'plan-1',
        title: 'Repository reorganization',
        createdAt: '2026-07-31T00:00:00.000Z',
        updatedAt,
        scope: 'session',
        status: 'active',
        source: 'user_created',
      },
      steps: [
        { id: 'root', index: 0, title: 'Root', status: 'in_progress' },
        { id: 'child', index: 0, parentStepId: 'root', title: 'Child', status: 'pending' },
        { id: 'done', index: 1, title: 'Done', status: 'completed', notes: 'Verified' },
      ],
      document: {
        format: 'blocknote',
        updatedAt,
        blocks: [{ id: 'block-1', type: 'paragraph', content: [{ type: 'text', text: 'Plan block' }] }],
      },
    }
  }

  it('creates stable revision, numbering, detail, and checkpoint projections', () => {
    const plan = createPlan()
    const snapshot = createPlanMountSnapshot({
      plan,
      scopeKind: 'full-plan',
      frozenAt: '2026-08-01T01:00:00.000Z',
    })

    expect(snapshot).not.toBeNull()
    expect(snapshot?.revisionId).toBe('plan-1@2026-08-01T00:00:00.000Z')
    expect(getPlanMountRevisionId(plan)).toBe(snapshot?.revisionId)
    expect(snapshot?.visibleSteps.map((step) => [step.id, step.path, step.retention])).toEqual([
      ['root', '1', 'detail'],
      ['child', '1.1', 'detail'],
      ['done', '2', 'checkpoint'],
    ])
    expect(snapshot?.visibleBlocks.map((block) => block.id)).toContain('block-1')
    expect(snapshot?.recentCheckpoints).toMatchObject([{ stepId: 'done', summary: 'Verified' }])
  })

  it('rejects plan and revision drift before checking write authority', () => {
    const plan = createPlan()
    const snapshot = createPlanMountSnapshot({ plan, scopeKind: 'full-plan' })!
    const changedPlan = createPlan('2026-08-01T00:05:00.000Z')

    expect(guardPlanMountWriteBack(snapshot, {
      planId: 'different-plan',
      plan,
      action: 'status',
      stepId: 'root',
    })).toMatchObject({ ok: false, code: 'plan_mismatch' })
    expect(isPlanMountSnapshotStale({ snapshot, plan: changedPlan })).toBe(true)
    expect(guardPlanMountWriteBack(snapshot, {
      planId: 'plan-1',
      plan: changedPlan,
      action: 'status',
      stepId: 'root',
    })).toMatchObject({ ok: false, code: 'stale_revision' })
  })

  it('enforces allowed actions and visible writable scope', () => {
    const plan = createPlan()
    const restricted = createPlanMountSnapshot({
      plan,
      rootStepId: 'root',
      scopeKind: 'single-step',
      allowedWriteBacks: ['status', 'doc_patch'],
    })!

    expect(guardPlanMountWriteBack(restricted, {
      planId: 'plan-1',
      plan,
      action: 'annotation',
      stepId: 'root',
    })).toMatchObject({ ok: false, code: 'action_not_allowed' })
    expect(guardPlanMountWriteBack(restricted, {
      planId: 'plan-1',
      plan,
      action: 'status',
      stepId: 'child',
    })).toMatchObject({ ok: false, code: 'step_out_of_scope' })
    expect(guardPlanMountWriteBack(restricted, {
      planId: 'plan-1',
      plan,
      action: 'doc_patch',
      blockId: 'missing-block',
    })).toMatchObject({ ok: false, code: 'block_out_of_scope' })
  })

  it('keeps the parallel-related scope focused on the active subtree', () => {
    const snapshot = createPlanMountSnapshot({
      plan: createPlan(),
      rootStepId: 'root',
      scopeKind: 'parallel-related',
    })!

    expect(snapshot.scopeKind).toBe('parallel-related')
    expect(snapshot.visibleSteps.map((step) => step.id)).toEqual(['root', 'child'])
    expect(snapshot.allowedWriteBacks).toEqual(['annotation', 'refs', 'checkpoint', 'runtime_todo'])
  })

  it('does not allow status changes on checkpoint-only steps', () => {
    const plan = createPlan()
    const snapshot = createPlanMountSnapshot({ plan, scopeKind: 'full-plan' })!

    expect(guardPlanMountWriteBack(snapshot, {
      planId: 'plan-1',
      plan,
      action: 'status',
      stepId: 'done',
    })).toMatchObject({ ok: false, code: 'step_not_writable' })
  })
})
