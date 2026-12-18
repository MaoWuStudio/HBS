// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import { createRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import {
  LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS,
  LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
  officialLongDocumentSplitWorkflow,
} from '@shared/workflows/officialLongDocumentWorkflow'
import {
  RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
  type RuntimeWorkflowRunCommand,
} from '@shared/workflows/runtimeWorkflowRunProtocol'
import type { WorkflowProfile } from '@shared/workflows/workflowContracts'
import {
  createWorkflowRunLedgerRecord,
  normalizeWorkflowRunLedgerSnapshot,
  updateWorkflowRunLedger,
  upsertWorkflowRunLedgerRecord,
  type WorkflowRunLedger,
  type WorkflowRunLedgerMutation,
  type WorkflowRunLedgerRecord,
} from '@shared/workflows/workflowRunLedger'

import {
  executeOfficialLongDocumentWorkflowRun,
  readLongDocumentSplitExecutionPlan,
} from './official-long-document-workflow-runner'
import { createMainRegisteredWorkflowRunAuthority } from './runtime-workflow-run-authority'
import type {
  RuntimeWorkflowRunLedgerRecord,
  RuntimeWorkflowRunStorePort,
  RuntimeWorkflowStepExecutionContext,
  RuntimeWorkflowStepHandlerResult,
} from './runtime-workflow-run-executor'
import {
  createRuntimeWorkflowRunService,
  type RuntimeWorkflowRunRegistration,
  type RuntimeWorkflowRunServiceStorePort,
} from './runtime-workflow-run-service'

const SOURCE_FINGERPRINT = `sha256:${'a'.repeat(64)}`
const SOURCE_LINES = Object.freeze(Array.from(
  { length: 40 },
  (_, index) => `source line ${index + 1}`,
))

function capability(name: string): RuntimeCapabilityEntry {
  return {
    id: `capability:${name}`,
    kind: 'builtin.tool',
    name,
    sourceRef: {
      kind: 'builtin',
      id: `source:${name}`,
      name,
      source: 'builtin',
    },
    enabled: true,
    mounted: true,
    risk: name === 'file_write' ? 'high' : 'low',
    trust: 'builtin',
    workspaceScoped: true,
    labels: [],
    audit: {
      inspectable: true,
      executable: true,
      state: 'ready',
      reason: 'test capability',
      warnings: [],
    },
  }
}

function completedResult(
  request: Readonly<RuntimeCapabilityExecutionRequest>,
  data?: Readonly<Record<string, unknown>>,
): RuntimeCapabilityExecutionResult {
  return {
    ok: true,
    status: 'completed',
    capabilityId: request.capability.id,
    capabilityName: request.capability.name,
    startedAt: '2026-08-29T00:00:00.000Z',
    completedAt: '2026-08-29T00:00:00.001Z',
    durationMs: 1,
    ...(data ? { output: { data } } : {}),
    auditEvents: [],
  }
}

function tickingClock(start = 100) {
  let value = start
  return () => {
    value += 1
    return value
  }
}

function createRealFileProtocolDispatch(options: Readonly<{
  sourceFingerprint?: string
  corruptWrites?: boolean
  existingOutputs?: Readonly<Record<string, string>>
  sourcePath?: string
  sourceContent?: string
  wrapOutputEnvelope?: boolean
}> = {}) {
  const sourceFingerprint = options.sourceFingerprint ?? SOURCE_FINGERPRINT
  const sourcePath = options.sourcePath ?? 'novel.txt'
  const files = new Map<string, string>([
    [sourcePath, options.sourceContent ?? SOURCE_LINES.join('\n')],
    ...Object.entries(options.existingOutputs ?? {}),
  ])
  const requests: RuntimeCapabilityExecutionRequest[] = []
  const dispatch = vi.fn(async (request: Readonly<RuntimeCapabilityExecutionRequest>) => {
    requests.push(request)
    const args = request.args ?? {}
    const requestedPath = typeof args.path === 'string' ? args.path : ''
    let data: Record<string, unknown> = {}
    if (request.capability.name === 'file_read') {
      const content = files.get(requestedPath)
      if (content === undefined && args.allowMissing === true) {
        data = { path: requestedPath, missing: true }
      } else if (content === undefined) {
        throw new Error(`test file not found: ${requestedPath}`)
      } else if (typeof args.offset === 'number' || typeof args.limit === 'number') {
        const offset = typeof args.offset === 'number' ? args.offset : 1
        const limit = typeof args.limit === 'number' ? args.limit : 400
        const allLines = content.split('\n')
        const rawLines = allLines.slice(offset - 1, offset - 1 + limit)
        const endLine = rawLines.length > 0 ? offset + rawLines.length - 1 : offset - 1
        data = {
          path: requestedPath,
          lines: rawLines.map((line, index) => `${offset + index}: ${line}`),
          content: rawLines.map((line, index) => `${offset + index}: ${line}`).join('\n'),
          totalLines: allLines.length,
          startLine: offset,
          endLine,
          hasMore: endLine < allLines.length,
          sizeBytes: Buffer.byteLength(content),
          mtimeMs: 200,
          ...(args.includeFingerprint === true ? { contentFingerprint: sourceFingerprint } : {}),
        }
      } else {
        data = {
          path: requestedPath,
          content,
          sizeBytes: Buffer.byteLength(content),
          mtimeMs: 200,
          truncated: false,
        }
      }
    } else if (request.capability.name === 'file_write') {
      if (typeof args.content !== 'string') throw new Error('file_write content missing')
      files.set(requestedPath, options.corruptWrites ? `${args.content}\ncorrupted` : args.content)
      data = {
        path: requestedPath,
        byteLength: Buffer.byteLength(args.content),
      }
    }
    if (options.wrapOutputEnvelope) {
      return {
        ok: true,
        status: 'completed' as const,
        capabilityId: request.capability.id,
        capabilityName: request.capability.name,
        startedAt: '2026-08-29T00:00:00.000Z',
        completedAt: '2026-08-29T00:00:00.001Z',
        durationMs: 1,
        output: { ok: true, toolName: request.capability.name, data },
        auditEvents: [],
      }
    }
    return completedResult(request, data)
  })
  return { dispatch, files, requests }
}

describe('Main official long-document WorkflowRun runner', () => {
  function createRunStore() {
    let ledger = normalizeWorkflowRunLedgerSnapshot({}, 1)
    const read = (runId: string): WorkflowRunLedgerRecord | null => {
      const run = ledger.runs.find((candidate) => candidate.runId === runId)
      return run ? { run, steps: ledger.stepsByRunId[runId] ?? [] } : null
    }
    const port: RuntimeWorkflowRunStorePort = {
      read,
      upsert: (record, nowMs) => {
        ledger = upsertWorkflowRunLedgerRecord(
          ledger,
          { run: { ...record.run }, steps: record.steps.map((step) => ({ ...step })) },
          nowMs,
        )
      },
      mutate: (mutation, nowMs) => {
        ledger = updateWorkflowRunLedger(ledger, mutation, nowMs)
      },
    }
    return { port, read }
  }

  function recordWithMetadata(metadata: Record<string, unknown>): WorkflowRunLedgerRecord {
    return createWorkflowRunLedgerRecord({
      workflowId: officialLongDocumentSplitWorkflow.id,
      workflowVersion: officialLongDocumentSplitWorkflow.version,
      sessionId: 'session-long-document',
      stepLabels: officialLongDocumentSplitWorkflow.steps.map((step) => step.label),
      sandboxTools: [...LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS],
      metadata,
      nowMs: 10,
    })
  }

  function executionMetadata(sourceFingerprint?: string): Record<string, unknown> {
    return {
      sourceFilePath: 'novel.txt',
      outputDirectory: 'exports/novel',
      ...(sourceFingerprint ? { sourceFingerprint } : {}),
      chapters: [
        { id: 'chapter-1', title: '第一章', startLine: 1, endLine: 20, outputPath: 'exports/novel/01.md' },
        { id: 'chapter-2', title: '第二章', startLine: 21, endLine: 40, outputPath: 'exports/novel/02.md' },
      ],
      registerWithDocuments: true,
    }
  }

  it('normalizes legacy metadata aliases and rejects overlapping chapter ranges', () => {
    const normalized = readLongDocumentSplitExecutionPlan({
      source_file_path: 'books\\novel.txt',
      output_dir: 'exports\\novel',
      chapterMap: [
        { name: '第一章', start_line: '1', end_line: '20' },
        { name: '第二章', start_line: 21, end_line: 40, kind: 'extra' },
      ],
      register_outputs_with_documents: false,
    })

    expect(normalized.plan).toMatchObject({
      sourceFilePath: 'books/novel.txt',
      outputDirectory: 'exports/novel',
      registerWithDocuments: false,
      chapters: [
        { title: '第一章', startLine: 1, endLine: 20 },
        { title: '第二章', startLine: 21, endLine: 40, kind: 'extra' },
      ],
    })
    expect(readLongDocumentSplitExecutionPlan({
      sourceFilePath: 'novel.txt',
      outputDirectory: 'exports',
      chapters: [
        { title: 'A', startLine: 1, endLine: 20 },
        { title: 'B', startLine: 20, endLine: 30 },
      ],
    }).recoveryPolicy).toMatchObject({
      code: 'long_document_split_chapter_map_conflict',
    })
  })

  it('runs the shared official profile to completion through Main ports only', async () => {
    const seed = recordWithMetadata(executionMetadata())
    const store = createRunStore()
    const protocol = createRealFileProtocolDispatch()

    const result = await executeOfficialLongDocumentWorkflowRun({
      record: seed,
      store: store.port,
      capabilities: LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS.map(capability),
      capabilityDispatchPort: { dispatch: protocol.dispatch },
      workspacePath: 'D:/workspace',
      now: tickingClock(),
    })

    expect(result).toEqual({
      status: 'completed',
      runId: seed.run.runId,
      completedStepCount: officialLongDocumentSplitWorkflow.steps.length,
    })
    expect(store.read(seed.run.runId)?.run).toMatchObject({
      status: 'completed',
      artifactIds: ['exports/novel/01.md', 'exports/novel/02.md'],
      metadata: {
        longDocumentSplit: {
          sourceFingerprint: SOURCE_FINGERPRINT,
          chapterRanges: expect.any(Array),
          plannedOutputArtifacts: ['exports/novel/01.md', 'exports/novel/02.md'],
          outputArtifacts: ['exports/novel/01.md', 'exports/novel/02.md'],
          documentsRegistered: true,
        },
      },
    })
    expect(protocol.files.get('exports/novel/01.md')).toBe(SOURCE_LINES.slice(0, 20).join('\n'))
    expect(protocol.files.get('exports/novel/02.md')).toBe(SOURCE_LINES.slice(20, 40).join('\n'))
    expect(protocol.requests.length).toBeGreaterThan(0)
    for (const request of protocol.requests) {
      expect(LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS).toContain(request.capability.name)
      expect(request.sessionId).toBe('session-long-document')
      expect(request.workspacePath).toBe('D:/workspace')
      if (request.capability.name === 'file_read') {
        expect(request.args).not.toHaveProperty('startLine')
        expect(request.args).not.toHaveProperty('maxLines')
        if (request.args?.path === 'novel.txt') expect(request.args.includeFingerprint).toBe(true)
      }
    }
    const writes = protocol.requests.filter((request) => request.capability.name === 'file_write')
    expect(writes.map((request) => request.args)).toEqual([
      { path: 'exports/novel/01.md', content: SOURCE_LINES.slice(0, 20).join('\n') },
      { path: 'exports/novel/02.md', content: SOURCE_LINES.slice(20, 40).join('\n') },
    ])
    expect(protocol.requests.map((request) => request.capability.name)).not.toContain('run_command')
  })

  it('fails closed on a stale source fingerprint before writing any chapter', async () => {
    const seed = recordWithMetadata(executionMetadata(`sha256:${'b'.repeat(64)}`))
    const store = createRunStore()
    const protocol = createRealFileProtocolDispatch()

    const result = await executeOfficialLongDocumentWorkflowRun({
      record: seed,
      store: store.port,
      startStepIndex: 1,
      capabilities: LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS.map(capability),
      capabilityDispatchPort: { dispatch: protocol.dispatch },
      now: tickingClock(),
    })

    expect(result).toMatchObject({
      status: 'failed',
      failedStepIndex: 1,
      completedStepCount: 0,
      recoveryPolicy: { code: 'long_document_split_source_stale' },
    })
    expect(protocol.dispatch).toHaveBeenCalledTimes(1)
    expect(protocol.dispatch.mock.calls[0]?.[0].capability.name).toBe('file_read')
    expect(protocol.dispatch.mock.calls[0]?.[0].args).toEqual({
      path: 'novel.txt',
      offset: 1,
      limit: 1,
      includeFingerprint: true,
    })
    expect(store.read(seed.run.runId)?.run).toMatchObject({
      status: 'failed',
      currentStepIndex: 1,
      recoveryPolicy: { code: 'long_document_split_source_stale' },
    })
  })

  it('fails the write step when full-content readback differs from the requested write', async () => {
    const seed = recordWithMetadata(executionMetadata())
    const store = createRunStore()
    const protocol = createRealFileProtocolDispatch({ corruptWrites: true })

    const result = await executeOfficialLongDocumentWorkflowRun({
      record: seed,
      store: store.port,
      capabilities: LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS.map(capability),
      capabilityDispatchPort: { dispatch: protocol.dispatch },
      workspacePath: 'D:/workspace',
      now: tickingClock(),
    })

    expect(result).toMatchObject({
      status: 'failed',
      failedStepIndex: officialLongDocumentSplitWorkflow.steps.findIndex((step) => step.id === 'write-chapters'),
      recoveryPolicy: { code: 'long_document_split_output_verification_failed' },
    })
    expect(protocol.requests.filter((request) => request.capability.name === 'file_write')).toHaveLength(1)
    expect(protocol.requests.map((request) => request.capability.name)).not.toContain('document.register_output')
  })

  it('reuses identical chapters after restart and writes only missing outputs', async () => {
    const firstChapter = SOURCE_LINES.slice(0, 20).join('\n')
    const seed = recordWithMetadata(executionMetadata(SOURCE_FINGERPRINT))
    const store = createRunStore()
    const protocol = createRealFileProtocolDispatch({
      existingOutputs: { 'exports/novel/01.md': firstChapter },
    })
    const writeStepIndex = officialLongDocumentSplitWorkflow.steps.findIndex((step) => step.id === 'write-chapters')

    const result = await executeOfficialLongDocumentWorkflowRun({
      record: seed,
      store: store.port,
      startStepIndex: writeStepIndex,
      capabilities: LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS.map(capability),
      capabilityDispatchPort: { dispatch: protocol.dispatch },
      workspacePath: 'D:/workspace',
      now: tickingClock(),
    })

    expect(result.status).toBe('completed')
    expect(protocol.requests.filter((request) => request.capability.name === 'file_write').map((request) => request.args?.path))
      .toEqual(['exports/novel/02.md'])
    expect(protocol.files.get('exports/novel/01.md')).toBe(firstChapter)
  })

  it('fails closed when an existing chapter differs and overwrite was not confirmed', async () => {
    const seed = recordWithMetadata(executionMetadata(SOURCE_FINGERPRINT))
    const store = createRunStore()
    const protocol = createRealFileProtocolDispatch({
      existingOutputs: { 'exports/novel/01.md': 'user-owned content' },
    })
    const writeStepIndex = officialLongDocumentSplitWorkflow.steps.findIndex((step) => step.id === 'write-chapters')

    const result = await executeOfficialLongDocumentWorkflowRun({
      record: seed,
      store: store.port,
      startStepIndex: writeStepIndex,
      capabilities: LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS.map(capability),
      capabilityDispatchPort: { dispatch: protocol.dispatch },
      workspacePath: 'D:/workspace',
      now: tickingClock(),
    })

    expect(result).toMatchObject({
      status: 'failed',
      failedStepIndex: writeStepIndex,
      recoveryPolicy: { code: 'long_document_split_output_conflict', retryable: false },
    })
    expect(protocol.requests.some((request) => request.capability.name === 'file_write')).toBe(false)
  })

  it('overwrites a conflicting chapter only when the new run recorded explicit confirmation', async () => {
    const seed = recordWithMetadata({
      ...executionMetadata(SOURCE_FINGERPRINT),
      overwriteExistingOutputs: true,
    })
    const store = createRunStore()
    const protocol = createRealFileProtocolDispatch({
      existingOutputs: { 'exports/novel/01.md': 'user-confirmed replacement target' },
    })
    const writeStepIndex = officialLongDocumentSplitWorkflow.steps.findIndex((step) => step.id === 'write-chapters')

    const result = await executeOfficialLongDocumentWorkflowRun({
      record: seed,
      store: store.port,
      startStepIndex: writeStepIndex,
      capabilities: LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS.map(capability),
      capabilityDispatchPort: { dispatch: protocol.dispatch },
      workspacePath: 'D:/workspace',
      now: tickingClock(),
    })

    expect(result.status).toBe('completed')
    expect(protocol.requests.filter((request) => request.capability.name === 'file_write').map((request) => request.args?.path))
      .toContain('exports/novel/01.md')
    expect(protocol.files.get('exports/novel/01.md')).toBe(SOURCE_LINES.slice(0, 20).join('\n'))
  })
})

describe('Main-owned RuntimeWorkflowRunService', () => {
  const PROFILE: WorkflowProfile = {
    id: 'workflow.test',
    name: 'Test workflow',
    version: '1.0.0',
    description: 'Main-owned test workflow.',
    category: 'test',
    source: 'official',
    lifecycle: 'active',
    steps: [
      { id: 'first', label: 'First', goal: 'First step.' },
      { id: 'second', label: 'Second', goal: 'Second step.' },
    ],
    sandbox: { allowedTools: [] },
  }

  function createServiceMemoryStore(initial?: WorkflowRunLedger) {
    let ledger = initial ?? normalizeWorkflowRunLedgerSnapshot({}, 1)
    let legacyImportCompleted = false
    const port: RuntimeWorkflowRunServiceStorePort = {
      readSession: () => ledger,
      upsertRecord: (_sessionId, record, nowMs) => {
        ledger = upsertWorkflowRunLedgerRecord(ledger, {
          run: {
            ...record.run,
            metadata: { ...record.run.metadata },
            artifactIds: [...record.run.artifactIds],
            ...(record.run.sandbox
              ? { sandbox: { allowedTools: [...record.run.sandbox.allowedTools] } }
              : {}),
          },
          steps: record.steps.map((step) => ({
            ...step,
            inputRefs: [...step.inputRefs],
            outputArtifacts: [...step.outputArtifacts],
            checks: [...step.checks],
          })),
        }, nowMs)
      },
      mutate: (_sessionId, mutation, nowMs) => {
        ledger = updateWorkflowRunLedger(ledger, mutation, nowMs)
      },
      importLegacyRecordsOnce: (_sessionId, records, nowMs) => {
        if (legacyImportCompleted) return { importedRunCount: 0, skippedRunCount: records.length }
        legacyImportCompleted = true
        const runIds = new Set(ledger.runs.map((run) => run.runId))
        let importedRunCount = 0
        let skippedRunCount = 0
        for (const record of records) {
          if (runIds.has(record.run.runId)) {
            skippedRunCount += 1
            continue
          }
          ledger = upsertWorkflowRunLedgerRecord(ledger, record, nowMs)
          runIds.add(record.run.runId)
          importedRunCount += 1
        }
        return { importedRunCount, skippedRunCount }
      },
    }
    return {
      port,
      read: () => ledger,
      seed: (record: Readonly<RuntimeWorkflowRunLedgerRecord>, nowMs = 1) => {
        port.upsertRecord('session-1', record, nowMs)
      },
      mutate: (mutation: WorkflowRunLedgerMutation, nowMs = 2) => {
        port.mutate('session-1', mutation, nowMs)
      },
    }
  }

  function createRegisteredRecord(input: {
    profile?: WorkflowProfile
    metadata?: Record<string, unknown>
    nowMs?: number
  }) {
    const profile = input.profile ?? PROFILE
    const nowMs = input.nowMs ?? 100
    return createWorkflowRunLedgerRecord({
      workflowId: profile.id,
      workflowVersion: profile.version,
      sessionId: 'session-1',
      stepLabels: profile.steps.map((step) => step.label),
      sandboxTools: [...(profile.sandbox?.allowedTools ?? [])],
      metadata: {
        ...input.metadata,
        ...createMainRegisteredWorkflowRunAuthority(profile, nowMs),
      },
      nowMs,
    })
  }

  function command<T extends RuntimeWorkflowRunCommand>(value: Omit<T, 'schemaVersion'>): T {
    return { schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION, ...value } as T
  }

  function retryablePolicy() {
    return createRuntimeRecoveryPolicy({
      code: 'retry_step',
      kind: 'tool_precondition_failed',
      scope: 'runtime',
      severity: 'error',
      retryable: true,
      action: 'retry',
      title: 'Retry',
      summary: 'Retry this step.',
      modelInstruction: 'Retry the failed step.',
    })
  }

  function createFixture(input: {
    profile?: WorkflowProfile
    store?: ReturnType<typeof createServiceMemoryStore>
    stepHandler?: (
      context: Readonly<RuntimeWorkflowStepExecutionContext>,
    ) => Promise<Readonly<RuntimeWorkflowStepHandlerResult>> | Readonly<RuntimeWorkflowStepHandlerResult>
    capabilities?: readonly RuntimeCapabilityEntry[] | null
    dispatchCapability?: (
      request: Readonly<RuntimeCapabilityExecutionRequest>,
    ) => Promise<RuntimeCapabilityExecutionResult>
  } = {}) {
    const store = input.store ?? createServiceMemoryStore()
    const profile = input.profile ?? PROFILE
    let clock = 10_000
    const registration: RuntimeWorkflowRunRegistration = {
      profile,
      stepHandler: input.stepHandler ?? (() => ({ status: 'success' })),
    }
    const dispatchCapability = input.dispatchCapability ?? vi.fn(async () => ({
      ok: true,
      status: 'completed',
      startedAt: '2026-08-29T00:00:00.000Z',
      completedAt: '2026-08-29T00:00:00.001Z',
      durationMs: 1,
    } as RuntimeCapabilityExecutionResult))
    const service = createRuntimeWorkflowRunService({
      store: store.port,
      sessionExists: (sessionId) => sessionId === 'session-1',
      resolveCapabilities: () => input.capabilities === undefined ? [] : input.capabilities,
      dispatchCapability,
      normalizeWorkspacePath: (value) => value.replace(/\\/gu, '/').toLowerCase(),
      registrations: [registration],
      now: () => clock++,
    })
    return { service, store, dispatchCapability }
  }

  function startCommand(requestId = 'request-start') {
    return command<Extract<RuntimeWorkflowRunCommand, { command: 'start_registered' }>>({
      command: 'start_registered',
      requestId,
      sessionId: 'session-1',
      workflowId: PROFILE.id,
      workspacePath: 'D:\\Workspace',
      metadata: { sourceFilePath: 'input.txt' },
    })
  }

  it('creates Plan ledger evidence without accepting Renderer execution state', async () => {
    const { service, store } = createFixture()
    const result = await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'create_plan_record' }>>({
      command: 'create_plan_record',
      requestId: 'request-plan',
      sessionId: 'session-1',
      workflowId: 'workflow.plan-only',
      workflowVersion: '0.2.0',
      planId: 'plan-1',
      stepLabels: ['Inspect', 'Write'],
      metadata: { source: 'user' },
    }))

    expect(result).toMatchObject({ ok: true, command: 'create_plan_record', status: 'pending' })
    expect(store.read().runs).toEqual([
      expect.objectContaining({ workflowId: 'workflow.plan-only', sessionId: 'session-1', status: 'pending' }),
    ])
  })

  it('executes a registered workflow and persists its canonical terminal record', async () => {
    const secondStepRuns: Readonly<RuntimeWorkflowRunLedgerRecord>[] = []
    const { service, store } = createFixture({
      stepHandler: (context) => {
        if (context.stepIndex === 0) return { status: 'success', metadata: { firstStepEvidence: 'persisted' } }
        secondStepRuns.push({ run: context.run, steps: [context.stepRun] })
        return { status: 'success' }
      },
    })

    const result = await service.execute(startCommand())

    expect(result).toMatchObject({ ok: true, status: 'completed', completedStepCount: 2 })
    expect(store.read().runs[0]).toMatchObject({
      status: 'completed',
      metadata: { firstStepEvidence: 'persisted', projectPath: 'D:\\Workspace' },
    })
    expect(secondStepRuns[0]?.run.metadata).toMatchObject({ firstStepEvidence: 'persisted' })
  })

  it('carries typed product execution input through Main into the official runner', async () => {
    const store = createServiceMemoryStore()
    const sourceLines = ['第一章', '正文 A', '第二章', '正文 B']
    const protocol = createRealFileProtocolDispatch({
      sourcePath: 'books/novel.txt',
      sourceContent: sourceLines.join('\n'),
      wrapOutputEnvelope: true,
    })
    let clock = 20_000
    const service = createRuntimeWorkflowRunService({
      store: store.port,
      sessionExists: (sessionId) => sessionId === 'session-1',
      resolveCapabilities: () => LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS.map((name) => createBuiltinCapability(name)),
      dispatchCapability: protocol.dispatch,
      now: () => clock++,
    })

    const result = await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'start_registered' }>>({
      command: 'start_registered',
      requestId: 'request-official-product-start',
      sessionId: 'session-1',
      workflowId: LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
      workspacePath: 'D:\\Workspace',
      metadata: {
        requiredRuntimeMetadata: ['this Renderer hint must not be execution state'],
        longDocumentSplit: { sourceFilePath: '../forged.txt' },
      },
      executionMetadata: {
        sourceFilePath: 'books/novel.txt',
        outputDirectory: 'exports/novel',
        chapterRanges: [
          { title: '第一章', startLine: 1, endLine: 2 },
          { title: '第二章', startLine: 3, endLine: 4 },
        ],
        registerWithDocuments: true,
      },
    }))

    expect(result).toMatchObject({
      ok: true,
      status: 'completed',
      completedStepCount: officialLongDocumentSplitWorkflow.steps.length,
    })
    expect(store.read().runs[0]).toMatchObject({
      status: 'completed',
      metadata: {
        longDocumentSplit: {
          sourceFilePath: 'books/novel.txt',
          outputDirectory: 'exports/novel',
          sourceFingerprint: SOURCE_FINGERPRINT,
          documentsRegistered: true,
        },
      },
    })
    expect(protocol.files.get('exports/novel/01-第一章.md')).toBe(sourceLines.slice(0, 2).join('\n'))
    expect(protocol.files.get('exports/novel/02-第二章.md')).toBe(sourceLines.slice(2, 4).join('\n'))
    expect(protocol.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      capability: expect.objectContaining({ name: 'document.register_output' }),
    }))
  })

  it('holds one Main active lease per session and registered workflow', async () => {
    let release!: () => void
    const entered = new Promise<void>((resolve) => { release = resolve })
    let markEntered!: () => void
    const started = new Promise<void>((resolve) => { markEntered = resolve })
    const { service } = createFixture({
      profile: { ...PROFILE, steps: [PROFILE.steps[0]!] },
      stepHandler: async () => {
        markEntered()
        await entered
        return { status: 'success' }
      },
    })

    const first = service.execute(startCommand('request-first'))
    await started
    const duplicate = await service.execute(startCommand('request-duplicate'))
    release()
    await first

    expect(duplicate).toMatchObject({ ok: false, errorCode: 'runtime_workflow_run_already_active' })
  })

  it('resumes only a canonical failed step and ignores stale Renderer state', async () => {
    const store = createServiceMemoryStore()
    const seed = createRegisteredRecord({ metadata: { projectPath: 'D:\\Workspace', canonical: 'kept' }, nowMs: 100 })
    store.seed(seed, 100)
    store.mutate({
      runId: seed.run.runId,
      status: 'failed',
      currentStepIndex: 1,
      step: { stepIndex: 1, status: 'failed', recoveryPolicy: retryablePolicy() },
    }, 101)
    const { service } = createFixture({ store })

    const result = await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'resume' }>>({
      command: 'resume',
      requestId: 'request-resume',
      sessionId: 'session-1',
      runId: seed.run.runId,
      workspacePath: 'd:/workspace',
      requestedStepIndex: 1,
    }))

    expect(result).toMatchObject({ ok: true, status: 'completed', completedStepCount: 1 })
    expect(store.read().runs[0]?.metadata).toMatchObject({ canonical: 'kept' })
  })

  it('acquires the Main resume lease before resetting canonical failure state', async () => {
    const store = createServiceMemoryStore()
    const seed = createRegisteredRecord({ metadata: { projectPath: 'D:\\Workspace' }, nowMs: 100 })
    store.seed(seed, 100)
    store.mutate({
      runId: seed.run.runId,
      status: 'failed',
      currentStepIndex: 1,
      step: { stepIndex: 1, status: 'failed', recoveryPolicy: retryablePolicy() },
    }, 101)

    const originalUpsert = store.port.upsertRecord
    let releaseFirstUpsert!: () => void
    const firstUpsertGate = new Promise<void>((resolve) => { releaseFirstUpsert = resolve })
    let markFirstUpsertEntered!: () => void
    const firstUpsertEntered = new Promise<void>((resolve) => { markFirstUpsertEntered = resolve })
    let resumeUpsertCount = 0
    store.port.upsertRecord = async (sessionId, record, nowMs) => {
      resumeUpsertCount += 1
      markFirstUpsertEntered()
      await firstUpsertGate
      await originalUpsert(sessionId, record, nowMs)
    }
    const { service } = createFixture({ store })
    const resumeCommand = (requestId: string) => command<Extract<RuntimeWorkflowRunCommand, { command: 'resume' }>>({
      command: 'resume',
      requestId,
      sessionId: 'session-1',
      runId: seed.run.runId,
      workspacePath: 'D:\\Workspace',
      requestedStepIndex: 1,
    })

    const first = service.execute(resumeCommand('request-resume-first'))
    await firstUpsertEntered
    const duplicate = await service.execute(resumeCommand('request-resume-duplicate'))
    releaseFirstUpsert()
    const completed = await first

    expect(duplicate).toMatchObject({ ok: false, errorCode: 'runtime_workflow_run_already_active' })
    expect(completed).toMatchObject({ ok: true, status: 'completed' })
    expect(resumeUpsertCount).toBe(1)
  })

  it('rejects resume when the canonical run is not failed', async () => {
    const store = createServiceMemoryStore()
    const seed = createRegisteredRecord({ metadata: { projectPath: 'D:\\Workspace' }, nowMs: 100 })
    store.seed(seed, 100)
    const { service } = createFixture({ store })

    const result = await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'resume' }>>({
      command: 'resume',
      requestId: 'request-resume-invalid',
      sessionId: 'session-1',
      runId: seed.run.runId,
      workspacePath: 'D:\\Workspace',
      requestedStepIndex: 0,
    }))

    expect(result).toMatchObject({ ok: false, errorCode: 'runtime_workflow_run_resume_status_invalid' })
  })

  it('keeps canonical failure state when Main capabilities cannot be resolved for resume', async () => {
    const profile: WorkflowProfile = {
      ...PROFILE,
      steps: [{ ...PROFILE.steps[0]!, toolHints: ['file_read'] }],
      sandbox: { allowedTools: ['file_read'] },
    }
    const store = createServiceMemoryStore()
    const seed = createRegisteredRecord({ profile, metadata: { projectPath: 'D:\\Workspace' }, nowMs: 100 })
    store.seed(seed, 100)
    store.mutate({
      runId: seed.run.runId,
      status: 'failed',
      currentStepIndex: 0,
      step: { stepIndex: 0, status: 'failed', errorSummary: 'Previous failure.' },
    }, 101)
    const { service } = createFixture({ profile, store, capabilities: null })

    const result = await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'resume' }>>({
      command: 'resume',
      requestId: 'request-resume-no-capabilities',
      sessionId: 'session-1',
      runId: seed.run.runId,
      workspacePath: 'D:\\Workspace',
      requestedStepIndex: 0,
    }))

    expect(result).toMatchObject({ ok: false, errorCode: 'runtime_workflow_run_capability_registry_unavailable' })
    expect(store.read().runs[0]).toMatchObject({ status: 'failed', currentStepIndex: 0 })
    expect(store.read().stepsByRunId[seed.run.runId]?.[0]).toMatchObject({
      status: 'failed',
      errorSummary: 'Previous failure.',
    })
  })

  it('rejects a failed record whose persisted step topology no longer matches registration', async () => {
    const store = createServiceMemoryStore()
    const seed = createRegisteredRecord({ metadata: { projectPath: 'D:\\Workspace' }, nowMs: 100 })
    store.seed({
      run: seed.run,
      steps: seed.steps.map((step, index) => (index === 1 ? { ...step, name: 'Renderer-forged step' } : step)),
    }, 100)
    store.mutate({
      runId: seed.run.runId,
      status: 'failed',
      currentStepIndex: 1,
      step: { stepIndex: 1, status: 'failed', errorSummary: 'Previous failure.' },
    }, 101)
    const { service } = createFixture({ store })

    const result = await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'resume' }>>({
      command: 'resume',
      requestId: 'request-resume-forged-topology',
      sessionId: 'session-1',
      runId: seed.run.runId,
      workspacePath: 'D:\\Workspace',
      requestedStepIndex: 1,
    }))

    expect(result).toMatchObject({ ok: false, errorCode: 'runtime_workflow_run_resume_topology_invalid' })
  })

  it('resolves capability identity in Main before dispatch', async () => {
    const profile: WorkflowProfile = {
      ...PROFILE,
      steps: [{ ...PROFILE.steps[0]!, toolHints: ['file_read'] }],
      sandbox: { allowedTools: ['file_read'] },
    }
    const readCap = {
      ...capability('file_read'),
      id: 'builtin:profile-tools:file_read',
      sourceRef: { kind: 'builtin', id: 'profile-tools', name: 'Profile tools', source: 'builtin' },
      inputSchema: { schema: '{}' },
    } as RuntimeCapabilityEntry
    const dispatchCapability = vi.fn(async () => ({
      ok: true,
      status: 'completed',
      startedAt: '2026-08-29T00:00:00.000Z',
      completedAt: '2026-08-29T00:00:00.001Z',
      durationMs: 1,
    } as RuntimeCapabilityExecutionResult))
    const { service } = createFixture({
      profile,
      capabilities: [readCap],
      dispatchCapability,
      stepHandler: async (context) => {
        await context.dispatchTool({ toolName: 'file_read', args: { path: 'input.txt' } })
        return { status: 'success' }
      },
    })

    await service.execute(startCommand())

    expect(dispatchCapability).toHaveBeenCalledWith(expect.objectContaining({
      capability: expect.objectContaining({ id: readCap.id, name: readCap.name }),
      sessionId: 'session-1',
    }))
  })

  it('imports only missing legacy runs and never overwrites canonical records', async () => {
    const store = createServiceMemoryStore()
    const existing = createWorkflowRunLedgerRecord({
      workflowId: 'workflow.existing',
      workflowVersion: '1',
      sessionId: 'session-1',
      stepLabels: ['Existing'],
      metadata: { authority: 'main' },
      nowMs: 100,
    })
    const missing = createWorkflowRunLedgerRecord({
      workflowId: 'workflow.missing',
      workflowVersion: '1',
      sessionId: 'session-1',
      stepLabels: ['Missing'],
      metadata: { imported: true },
      nowMs: 200,
    })
    store.seed(existing, 100)
    const legacy = upsertWorkflowRunLedgerRecord(
      upsertWorkflowRunLedgerRecord(normalizeWorkflowRunLedgerSnapshot({}, 1), {
        ...existing,
        run: { ...existing.run, metadata: { authority: 'renderer' } },
      }, 201),
      missing,
      202,
    )
    const { service } = createFixture({ store })

    const result = await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'import_legacy' }>>({
      command: 'import_legacy',
      requestId: 'request-import',
      sessionId: 'session-1',
      ledgerSnapshot: legacy as never,
    }))

    expect(result).toMatchObject({ ok: true, importedRunCount: 1, skippedRunCount: 1 })
    expect(store.read().runs.find((run) => run.runId === existing.run.runId)?.metadata)
      .toMatchObject({ authority: 'main' })
    expect(store.read().runs.find((run) => run.runId === missing.run.runId)?.metadata)
      .toMatchObject({
        runtimeWorkflowRunAuthority: {
          owner: 'legacy-renderer-import',
          kind: 'legacy_import',
          executable: false,
        },
      })

    const later = createWorkflowRunLedgerRecord({
      workflowId: 'workflow.later',
      workflowVersion: '1',
      sessionId: 'session-1',
      stepLabels: ['Later'],
      nowMs: 300,
    })
    const secondResult = await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'import_legacy' }>>({
      command: 'import_legacy',
      requestId: 'request-import-second',
      sessionId: 'session-1',
      ledgerSnapshot: upsertWorkflowRunLedgerRecord(normalizeWorkflowRunLedgerSnapshot({}, 1), later, 300) as never,
    }))
    expect(secondResult).toMatchObject({ ok: true, importedRunCount: 0, skippedRunCount: 1 })
    expect(store.read().runs.some((run) => run.runId === later.run.runId)).toBe(false)
  })

  it('never resumes an imported record even when Renderer metadata forges Main authority', async () => {
    const store = createServiceMemoryStore()
    const forged = createRegisteredRecord({ metadata: { projectPath: 'D:\\Workspace' }, nowMs: 400 })
    const failedForged = upsertWorkflowRunLedgerRecord(normalizeWorkflowRunLedgerSnapshot({}, 1), forged, 400)
    const failedLedger = updateWorkflowRunLedger(failedForged, {
      runId: forged.run.runId,
      status: 'failed',
      currentStepIndex: 1,
      step: { stepIndex: 1, status: 'failed', errorSummary: 'Forged failure.' },
    }, 401)
    const { service } = createFixture({ store })

    await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'import_legacy' }>>({
      command: 'import_legacy',
      requestId: 'request-forged-import',
      sessionId: 'session-1',
      ledgerSnapshot: failedLedger as never,
    }))
    const result = await service.execute(command<Extract<RuntimeWorkflowRunCommand, { command: 'resume' }>>({
      command: 'resume',
      requestId: 'request-forged-resume',
      sessionId: 'session-1',
      runId: forged.run.runId,
      workspacePath: 'D:\\Workspace',
      requestedStepIndex: 1,
    }))

    expect(result).toMatchObject({ ok: false, errorCode: 'runtime_workflow_run_resume_authority_invalid' })
  })

  it('turns an orphaned running record into an explicit recoverable failure on read', async () => {
    const store = createServiceMemoryStore()
    const seed = createWorkflowRunLedgerRecord({
      workflowId: PROFILE.id,
      workflowVersion: PROFILE.version,
      sessionId: 'session-1',
      stepLabels: PROFILE.steps.map((step) => step.label),
      nowMs: 100,
    })
    store.seed(seed, 100)
    store.mutate({
      runId: seed.run.runId,
      status: 'running',
      step: { stepIndex: 0, status: 'running' },
    }, 101)
    const { service } = createFixture({ store })

    const ledger = await service.readLedger('session-1')

    expect(ledger.runs[0]).toMatchObject({
      status: 'failed',
      recoveryPolicy: { code: 'runtime_workflow_run_host_interrupted', retryable: true },
    })
    expect(ledger.stepsByRunId[seed.run.runId]?.[0]).toMatchObject({ status: 'failed' })
  })
})
