// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import {
  createRuntimeRecoveryPolicy,
  parseRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import {
  LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
  officialLongDocumentSplitWorkflow,
} from '@shared/workflows/officialLongDocumentWorkflow'
import {
  executeRuntimeWorkflowRun,
  type ExecuteRuntimeWorkflowRunOptions,
  type RuntimeWorkflowRunExecutionResult,
  type RuntimeWorkflowStepExecutionContext,
  type RuntimeWorkflowStepHandlerResult,
} from './runtime-workflow-run-executor'

export interface LongDocumentChapterRange {
  readonly id: string
  readonly title: string
  readonly startLine: number
  readonly endLine: number
  readonly outputPath: string
  readonly kind?: 'chapter' | 'extra'
}

export interface LongDocumentSplitExecutionPlan {
  readonly sourceFilePath: string
  readonly outputDirectory: string
  readonly chapters: readonly Readonly<LongDocumentChapterRange>[]
  readonly sourceFingerprint?: string
  readonly workTitle?: string
  readonly registerWithDocuments: boolean
  readonly overwriteExistingOutputs: boolean
  readonly documentRoot?: string
  readonly documentRootLabel?: string
  readonly documentDomain?: string
}

export type ExecuteOfficialLongDocumentWorkflowRunOptions = Omit<
  ExecuteRuntimeWorkflowRunOptions,
  'workflow' | 'stepHandler'
>

const LONG_DOCUMENT_READ_WINDOW_LINES = 400

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readPositiveInteger(value: unknown): number | undefined {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string'
      ? Number(value.trim())
      : Number.NaN
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : undefined
}

function normalizePathSegment(value: string): string {
  return value.replace(/\\/gu, '/').replace(/^\/+/, '').replace(/\/+$/gu, '')
}

function joinWorkspacePath(...parts: readonly (string | undefined)[]): string {
  return parts
    .map((part) => (part ? normalizePathSegment(part) : ''))
    .filter(Boolean)
    .join('/')
}

function safeFileStem(value: string, fallback: string): string {
  const normalized = value
    .trim()
    .replace(/\.[^.]+$/u, '')
    .replace(/[\\/:*?"<>|#{}[\]^`]+/gu, '-')
    .replace(/\s+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '')
  return normalized || fallback
}

function pickMetadataRecord(
  metadata: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const nested = isRecord(metadata.longDocumentSplit)
    ? metadata.longDocumentSplit
    : isRecord(metadata.longDocument)
      ? metadata.longDocument
      : {}
  return {
    ...metadata,
    ...nested,
  }
}

function longDocumentMetadata(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
  update: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const current = isRecord(context.run.metadata.longDocumentSplit)
    ? context.run.metadata.longDocumentSplit
    : {}
  return {
    longDocumentSplit: {
      ...current,
      ...update,
    },
  }
}

function readRawChapters(metadata: Readonly<Record<string, unknown>>): unknown[] {
  const candidates = [
    metadata.chapters,
    metadata.chapterRanges,
    metadata.boundaryMap,
    metadata.chapterMap,
  ]
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate
  }
  return []
}

function normalizeChapterRange(
  raw: unknown,
  index: number,
  outputDirectory: string,
): LongDocumentChapterRange | null {
  if (!isRecord(raw)) return null
  const startLine = readPositiveInteger(raw.startLine) ?? readPositiveInteger(raw.start_line)
  const endLine = readPositiveInteger(raw.endLine) ?? readPositiveInteger(raw.end_line)
  if (!startLine || !endLine || endLine < startLine) return null
  const label = readString(raw.title) ?? readString(raw.name) ?? `Chapter ${index + 1}`
  const id = readString(raw.id) ?? `chapter-${String(index + 1).padStart(2, '0')}`
  const outputFileName = readString(raw.outputFileName)
    ?? readString(raw.output_file_name)
    ?? `${String(index + 1).padStart(2, '0')}-${safeFileStem(label, id)}.md`
  const outputPath = readString(raw.outputPath)
    ?? readString(raw.output_path)
    ?? joinWorkspacePath(outputDirectory, outputFileName)
  return Object.freeze({
    id,
    title: label,
    startLine,
    endLine,
    outputPath: normalizePathSegment(outputPath),
    kind: raw.kind === 'extra' ? 'extra' : 'chapter',
  })
}

function createRecoveryPolicy(input: Readonly<{
  code: string
  title: string
  summary: string
  action: string
  modelInstruction: string
  retryable?: boolean
  details?: Readonly<Record<string, unknown>>
}>): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: input.code,
    kind: 'tool_precondition_failed',
    scope: 'runtime',
    severity: 'blocked',
    retryable: input.retryable ?? true,
    action: input.action,
    title: input.title,
    summary: input.summary,
    modelInstruction: input.modelInstruction,
    details: {
      workflowId: LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
      ...input.details,
    },
  })
}

export function readLongDocumentSplitExecutionPlan(
  metadata: Readonly<Record<string, unknown>>,
): Readonly<{
  plan?: Readonly<LongDocumentSplitExecutionPlan>
  recoveryPolicy?: RuntimeRecoveryPolicy
}> {
  const normalized = pickMetadataRecord(metadata)
  const sourceFilePath = readString(normalized.sourceFilePath)
    ?? readString(normalized.source_file_path)
    ?? readString(normalized.sourcePath)
    ?? readString(normalized.source_path)
  const outputDirectory = readString(normalized.outputDirectory)
    ?? readString(normalized.output_directory)
    ?? readString(normalized.outputDir)
    ?? readString(normalized.output_dir)
  if (!sourceFilePath || !outputDirectory) {
    return Object.freeze({
      recoveryPolicy: createRecoveryPolicy({
        code: 'long_document_split_metadata_required',
        title: 'Long-document workflow metadata is incomplete',
        summary: 'The long-document split workflow requires sourceFilePath and outputDirectory in WorkflowRun metadata.',
        action: 'collect_long_document_source_and_output',
        modelInstruction: 'Ask the user for the source file path and output directory, then start a new WorkflowRun with complete execution metadata. Resume cannot change execution metadata.',
        details: {
          hasSourceFilePath: Boolean(sourceFilePath),
          hasOutputDirectory: Boolean(outputDirectory),
        },
      }),
    })
  }
  const rawChapters = readRawChapters(normalized)
  const chapters = rawChapters
    .map((item, index) => normalizeChapterRange(item, index, outputDirectory))
    .filter((item): item is LongDocumentChapterRange => Boolean(item))
  if (chapters.length === 0 || chapters.length !== rawChapters.length) {
    return Object.freeze({
      recoveryPolicy: createRecoveryPolicy({
        code: 'long_document_split_chapter_map_required',
        title: 'Chapter boundary map is required',
        summary: 'The workflow needs a verified chapter boundary map with title, startLine, and endLine for every output chapter.',
        action: 'scan_and_confirm_chapter_boundaries',
        modelInstruction: 'Use glob_files for filename discovery, then bounded file_read/search_files to build and confirm chapterRanges. Start a new WorkflowRun with the verified map; resume cannot add it.',
        details: {
          chapterCandidateCount: rawChapters.length,
        },
      }),
    })
  }
  const nonMonotonic = chapters.some((chapter, index) => (
    index > 0 && chapter.startLine <= chapters[index - 1]!.endLine
  ))
  if (nonMonotonic) {
    return Object.freeze({
      recoveryPolicy: createRecoveryPolicy({
        code: 'long_document_split_chapter_map_conflict',
        title: 'Chapter boundary map is not monotonic',
        summary: 'Chapter line ranges must be ordered and non-overlapping before the workflow can write outputs.',
        action: 'fix_chapter_boundary_map',
        modelInstruction: 'Correct the chapterRanges so each chapter starts after the previous chapter ends, then start a new WorkflowRun. Resume cannot replace the persisted map.',
        details: { chapters },
      }),
    })
  }
  const sourceFingerprint = readString(normalized.sourceFingerprint)
    ?? readString(normalized.source_fingerprint)
  return Object.freeze({
    plan: Object.freeze({
      sourceFilePath: normalizePathSegment(sourceFilePath),
      outputDirectory: normalizePathSegment(outputDirectory),
      chapters: Object.freeze(chapters),
      ...(sourceFingerprint ? { sourceFingerprint } : {}),
      workTitle: readString(normalized.workTitle) ?? readString(normalized.title),
      registerWithDocuments: normalized.registerWithDocuments !== false
        && normalized.register_outputs_with_documents !== false,
      overwriteExistingOutputs: normalized.overwriteExistingOutputs === true
        || normalized.overwrite_existing_outputs === true,
      documentRoot: readString(normalized.documentRoot) ?? readString(normalized.document_root),
      documentRootLabel: readString(normalized.documentRootLabel)
        ?? readString(normalized.document_root_label),
      documentDomain: readString(normalized.documentDomain)
        ?? readString(normalized.document_domain),
    }),
  })
}

function checkpointId(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
  suffix?: string,
): string {
  return [
    'workflow-checkpoint',
    context.run.runId,
    context.step.id,
    suffix,
  ].filter(Boolean).join(':')
}

function outputPaths(plan: Readonly<LongDocumentSplitExecutionPlan>): string[] {
  return plan.chapters.map((chapter) => chapter.outputPath)
}

function isCompleted(result: Readonly<RuntimeCapabilityExecutionResult>): boolean {
  return result.ok && result.status === 'completed'
}

function resultRecoveryPolicy(
  result: Readonly<RuntimeCapabilityExecutionResult>,
): RuntimeRecoveryPolicy | undefined {
  return parseRuntimeRecoveryPolicy(result.recoveryPolicy) ?? undefined
}

function failedToolPolicy(
  toolName: string,
  result: Readonly<RuntimeCapabilityExecutionResult>,
): RuntimeRecoveryPolicy {
  return resultRecoveryPolicy(result) ?? createRecoveryPolicy({
    code: 'long_document_split_tool_failed',
    title: 'Long-document workflow tool failed',
    summary: `${toolName} failed while running the long-document split workflow: ${result.error ?? result.status}`,
    action: 'inspect_tool_failure_and_retry_step',
    modelInstruction: 'Inspect the failed tool output and retry only the current WorkflowRun step after preserving prior artifacts.',
    details: {
      toolName,
      status: result.status,
      error: result.error,
    },
  })
}

function readResultData(
  result: Readonly<RuntimeCapabilityExecutionResult>,
): Record<string, unknown> | null {
  const output = isRecord(result.output) ? result.output : null
  return isRecord(output?.data) ? output.data : null
}

function sourceFingerprintFromRead(
  result: Readonly<RuntimeCapabilityExecutionResult>,
): string | undefined {
  const data = readResultData(result)
  const fingerprint = readString(data?.contentFingerprint)
  return fingerprint && /^sha256:[0-9a-f]{64}$/u.test(fingerprint)
    ? fingerprint
    : undefined
}

class LongDocumentWorkflowStepError extends Error {
  readonly recoveryPolicy: RuntimeRecoveryPolicy

  constructor(recoveryPolicy: RuntimeRecoveryPolicy) {
    super(recoveryPolicy.summary)
    this.name = 'LongDocumentWorkflowStepError'
    this.recoveryPolicy = recoveryPolicy
  }
}

async function dispatchRequiredTool(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): Promise<RuntimeCapabilityExecutionResult> {
  const result = await context.dispatchTool({ toolName, args })
  if (!isCompleted(result)) {
    throw new LongDocumentWorkflowStepError(failedToolPolicy(toolName, result))
  }
  return result
}

async function readSourceFingerprint(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
  plan: Readonly<LongDocumentSplitExecutionPlan>,
): Promise<string> {
  const result = await dispatchRequiredTool(context, 'file_read', {
    path: plan.sourceFilePath,
    offset: 1,
    limit: 1,
    includeFingerprint: true,
  })
  const fingerprint = sourceFingerprintFromRead(result)
  if (fingerprint) return fingerprint
  throw new LongDocumentWorkflowStepError(createRecoveryPolicy({
    code: 'long_document_split_source_fingerprint_unavailable',
    title: 'Source content fingerprint is unavailable',
    summary: 'file_read did not return the required SHA-256 content fingerprint for the long-document source.',
    action: 'restore_file_read_content_fingerprint_support',
    modelInstruction: 'Do not continue from this checkpoint. Restore a file_read implementation that returns contentFingerprint when includeFingerprint is true, then retry.',
    retryable: false,
    details: { sourceFilePath: plan.sourceFilePath },
  }))
}

async function assertSourceFingerprintFresh(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
  plan: Readonly<LongDocumentSplitExecutionPlan>,
): Promise<string | undefined> {
  if (!plan.sourceFingerprint) {
    throw new LongDocumentWorkflowStepError(createRecoveryPolicy({
      code: 'long_document_split_source_fingerprint_required',
      title: 'Source checkpoint fingerprint is required',
      summary: 'The WorkflowRun cannot resume after source discovery without a SHA-256 source fingerprint.',
      action: 'restart_from_source_discovery',
      modelInstruction: 'Restart the WorkflowRun from locate-source so Main can capture a strong source content fingerprint before scanning or writing.',
      retryable: false,
      details: { sourceFilePath: plan.sourceFilePath },
    }))
  }
  const currentFingerprint = await readSourceFingerprint(context, plan)
  if (currentFingerprint !== plan.sourceFingerprint) {
    throw new LongDocumentWorkflowStepError(createRecoveryPolicy({
      code: 'long_document_split_source_stale',
      title: 'Long-document source changed after checkpoint',
      summary: 'The source file fingerprint no longer matches the WorkflowRun checkpoint metadata.',
      action: 'rescan_chapter_boundaries_before_resume',
      modelInstruction: 'Do not resume writing from the previous chapter map. Re-scan the source file boundaries or ask the user to confirm the changed source before continuing.',
      details: {
        sourceFilePath: plan.sourceFilePath,
        expectedFingerprint: plan.sourceFingerprint,
        currentFingerprint,
      },
    }))
  }
  return currentFingerprint
}

function invalidReadWindowPolicy(input: Readonly<{
  sourceFilePath: string
  offset: number
  limit: number
  reason: string
}>): RuntimeRecoveryPolicy {
  return createRecoveryPolicy({
    code: 'long_document_split_read_window_invalid',
    title: 'Source line window is incomplete',
    summary: `file_read returned an invalid source window at lines ${input.offset}-${input.offset + input.limit - 1}: ${input.reason}`,
    action: 'rescan_chapter_boundaries_before_write',
    modelInstruction: 'Do not write this chapter. Re-scan the source boundaries and retry only after file_read returns the exact requested numbered line window.',
    details: input,
  })
}

async function readSourceWindow(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
  plan: Readonly<LongDocumentSplitExecutionPlan>,
  offset: number,
  limit: number,
): Promise<readonly string[]> {
  const result = await dispatchRequiredTool(context, 'file_read', {
    path: plan.sourceFilePath,
    offset,
    limit,
    includeFingerprint: true,
  })
  const windowFingerprint = sourceFingerprintFromRead(result)
  if (!windowFingerprint) {
    throw new LongDocumentWorkflowStepError(createRecoveryPolicy({
      code: 'long_document_split_source_fingerprint_unavailable',
      title: 'Source content fingerprint is unavailable',
      summary: 'A source window read did not return the required SHA-256 content fingerprint.',
      action: 'restore_file_read_content_fingerprint_support',
      modelInstruction: 'Do not use this source window. Restore file_read window fingerprint support, then retry the current step.',
      retryable: false,
      details: { sourceFilePath: plan.sourceFilePath, offset, limit },
    }))
  }
  if (!plan.sourceFingerprint || windowFingerprint !== plan.sourceFingerprint) {
    throw new LongDocumentWorkflowStepError(createRecoveryPolicy({
      code: 'long_document_split_source_stale',
      title: 'Long-document source changed during windowed read',
      summary: `The source fingerprint changed while reading lines ${offset}-${offset + limit - 1}.`,
      action: 'rescan_chapter_boundaries_before_resume',
      modelInstruction: 'Discard this window and do not write it. Re-scan chapter boundaries against the current source before resuming.',
      details: {
        sourceFilePath: plan.sourceFilePath,
        expectedFingerprint: plan.sourceFingerprint,
        currentFingerprint: windowFingerprint,
        offset,
        limit,
      },
    }))
  }
  const data = readResultData(result)
  const lines = data?.lines
  if (!Array.isArray(lines) || lines.length !== limit) {
    throw new LongDocumentWorkflowStepError(invalidReadWindowPolicy({
      sourceFilePath: plan.sourceFilePath,
      offset,
      limit,
      reason: `expected ${limit} lines, received ${Array.isArray(lines) ? lines.length : 'no line array'}`,
    }))
  }
  if (data?.startLine !== offset || data?.endLine !== offset + limit - 1) {
    throw new LongDocumentWorkflowStepError(invalidReadWindowPolicy({
      sourceFilePath: plan.sourceFilePath,
      offset,
      limit,
      reason: `reported range ${String(data?.startLine)}-${String(data?.endLine)}`,
    }))
  }
  return Object.freeze(lines.map((line, index) => {
    const prefix = `${offset + index}: `
    if (typeof line !== 'string' || !line.startsWith(prefix)) {
      throw new LongDocumentWorkflowStepError(invalidReadWindowPolicy({
        sourceFilePath: plan.sourceFilePath,
        offset,
        limit,
        reason: `line ${offset + index} is not canonically numbered`,
      }))
    }
    return line.slice(prefix.length)
  }))
}

async function readChapterContent(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
  plan: Readonly<LongDocumentSplitExecutionPlan>,
  chapter: Readonly<LongDocumentChapterRange>,
): Promise<string> {
  const lines: string[] = []
  let offset = chapter.startLine
  while (offset <= chapter.endLine) {
    const limit = Math.min(
      LONG_DOCUMENT_READ_WINDOW_LINES,
      chapter.endLine - offset + 1,
    )
    lines.push(...await readSourceWindow(context, plan, offset, limit))
    offset += limit
  }
  return lines.join('\n')
}

async function verifyWrittenChapter(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
  chapter: Readonly<LongDocumentChapterRange>,
  expectedContent: string,
): Promise<void> {
  const result = await dispatchRequiredTool(context, 'file_read', {
    path: chapter.outputPath,
  })
  const actualContent = readResultData(result)?.content
  if (typeof actualContent === 'string' && actualContent === expectedContent) return
  throw new LongDocumentWorkflowStepError(createRecoveryPolicy({
    code: 'long_document_split_output_verification_failed',
    title: 'Written chapter failed readback verification',
    summary: `The committed chapter ${chapter.outputPath} does not exactly match source lines ${chapter.startLine}-${chapter.endLine}.`,
    action: 'inspect_and_retry_chapter_write',
    modelInstruction: 'Do not mark this chapter complete. Inspect the file_write result and retry the chapter only after full file_read content matches the source window exactly.',
    details: {
      chapterId: chapter.id,
      outputPath: chapter.outputPath,
      startLine: chapter.startLine,
      endLine: chapter.endLine,
      expectedLength: expectedContent.length,
      actualLength: typeof actualContent === 'string' ? actualContent.length : null,
    },
  }))
}

async function readExistingChapterContent(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
  chapter: Readonly<LongDocumentChapterRange>,
): Promise<string | null> {
  const result = await dispatchRequiredTool(context, 'file_read', {
    path: chapter.outputPath,
    allowMissing: true,
  })
  const data = readResultData(result)
  if (data?.missing === true) return null
  if (typeof data?.content === 'string') return data.content
  throw new LongDocumentWorkflowStepError(createRecoveryPolicy({
    code: 'long_document_split_output_observation_invalid',
    title: 'Existing chapter could not be observed safely',
    summary: `file_read returned neither content nor a missing result for ${chapter.outputPath}.`,
    action: 'inspect_output_before_retry',
    modelInstruction: 'Do not overwrite this output. Inspect the existing chapter through Main file_read, then retry only after its identity and content are known.',
    details: { chapterId: chapter.id, outputPath: chapter.outputPath },
  }))
}

function outputConflictPolicy(
  chapter: Readonly<LongDocumentChapterRange>,
): RuntimeRecoveryPolicy {
  return createRecoveryPolicy({
    code: 'long_document_split_output_conflict',
    title: 'Existing chapter differs from the planned output',
    summary: `${chapter.outputPath} already exists with different content.`,
    action: 'confirm_existing_output_overwrite',
    modelInstruction: 'Do not overwrite the existing chapter automatically. Ask the user to preserve or replace it, then start a new WorkflowRun with overwriteExistingOutputs enabled only after explicit confirmation. Resume cannot change this choice.',
    retryable: false,
    details: {
      chapterId: chapter.id,
      outputPath: chapter.outputPath,
      startLine: chapter.startLine,
      endLine: chapter.endLine,
    },
  })
}

function failureResult(
  recoveryPolicy: RuntimeRecoveryPolicy,
): RuntimeWorkflowStepHandlerResult {
  return {
    status: 'failed',
    errorSummary: recoveryPolicy.summary,
    recoveryPolicy,
  }
}

export async function officialLongDocumentSplitStepHandler(
  context: Readonly<RuntimeWorkflowStepExecutionContext>,
): Promise<RuntimeWorkflowStepHandlerResult> {
  const { plan, recoveryPolicy } = readLongDocumentSplitExecutionPlan(context.run.metadata)
  if (!plan) return failureResult(recoveryPolicy!)

  try {
    if (context.step.id !== 'locate-source') {
      await assertSourceFingerprintFresh(context, plan)
    }

    if (context.step.id === 'locate-source') {
      await dispatchRequiredTool(context, 'list_files', {
        path: '.',
        recursive: false,
        maxEntries: 200,
      })
      const sourceFingerprint = plan.sourceFingerprint
        ? await assertSourceFingerprintFresh(context, plan)
        : await readSourceFingerprint(context, plan)
      return {
        status: 'success',
        checkpointId: checkpointId(context),
        inputRefs: [plan.sourceFilePath, plan.outputDirectory],
        checks: [
          `source=${plan.sourceFilePath}`,
          `outputDirectory=${plan.outputDirectory}`,
          'output directory is declared outside internal runtime state',
        ],
        metadata: longDocumentMetadata(context, {
          sourceFilePath: plan.sourceFilePath,
          outputDirectory: plan.outputDirectory,
          chapterCount: plan.chapters.length,
          ...(sourceFingerprint ? { sourceFingerprint } : {}),
        }),
      }
    }

    if (context.step.id === 'scan-boundaries') {
      const sampleChapters = plan.chapters.slice(0, 3)
      for (const chapter of sampleChapters) {
        await readSourceWindow(
          context,
          plan,
          chapter.startLine,
          Math.min(40, chapter.endLine - chapter.startLine + 1),
        )
      }
      return {
        status: 'success',
        checkpointId: checkpointId(context),
        inputRefs: [
          plan.sourceFilePath,
          ...sampleChapters.map((chapter) => (
            `${plan.sourceFilePath}:${chapter.startLine}-${chapter.endLine}`
          )),
        ],
        checks: [
          `chapter ranges verified=${plan.chapters.length}`,
          'chapter ranges are monotonic and non-overlapping',
          'sample windows were read before write',
        ],
        metadata: longDocumentMetadata(context, {
          chapterRanges: plan.chapters,
        }),
      }
    }

    if (context.step.id === 'draft-plan') {
      return {
        status: 'success',
        checkpointId: checkpointId(context),
        inputRefs: [plan.sourceFilePath],
        checks: [
          `planned outputs=${plan.chapters.length}`,
          `outputDirectory=${plan.outputDirectory}`,
        ],
        metadata: longDocumentMetadata(context, {
          plannedOutputArtifacts: outputPaths(plan),
        }),
      }
    }

    if (context.step.id === 'write-chapters') {
      const artifacts: string[] = []
      let reusedArtifactCount = 0
      for (const chapter of plan.chapters) {
        const content = await readChapterContent(context, plan, chapter)
        const existingContent = await readExistingChapterContent(context, chapter)
        if (existingContent === content) {
          reusedArtifactCount += 1
        } else {
          if (existingContent !== null && !plan.overwriteExistingOutputs) {
            throw new LongDocumentWorkflowStepError(outputConflictPolicy(chapter))
          }
          await dispatchRequiredTool(context, 'file_write', {
            path: chapter.outputPath,
            content,
          })
        }
        await verifyWrittenChapter(context, chapter, content)
        artifacts.push(chapter.outputPath)
      }
      return {
        status: 'success',
        checkpointId: checkpointId(context, 'written'),
        inputRefs: plan.chapters.map((chapter) => (
          `${plan.sourceFilePath}:${chapter.startLine}-${chapter.endLine}`
        )),
        outputArtifacts: artifacts,
        checks: [
          `chapter files written=${artifacts.length}`,
          `unchanged chapter files reused=${reusedArtifactCount}`,
          'chapter contents were assembled from exact canonical source line windows',
          'each committed chapter passed full-content readback verification',
        ],
        metadata: longDocumentMetadata(context, {
          outputArtifacts: artifacts,
        }),
      }
    }

    if (context.step.id === 'validate-outputs') {
      for (const chapter of plan.chapters) {
        const expectedContent = await readChapterContent(context, plan, chapter)
        await verifyWrittenChapter(context, chapter, expectedContent)
      }
      return {
        status: 'success',
        checkpointId: checkpointId(context, 'validated'),
        inputRefs: outputPaths(plan),
        outputArtifacts: outputPaths(plan),
        checks: [
          `validated files=${plan.chapters.length}`,
          'each output file exactly matches its declared source line range',
        ],
      }
    }

    if (context.step.id === 'register-documents') {
      if (!plan.registerWithDocuments) {
        return {
          status: 'skipped',
          checkpointId: checkpointId(context, 'registration-skipped'),
          outputArtifacts: outputPaths(plan),
          checks: ['Documents registration disabled by WorkflowRun metadata'],
        }
      }
      await dispatchRequiredTool(context, 'document.register_output', {
        path: plan.outputDirectory,
        ...(plan.documentRoot ? { documentRoot: plan.documentRoot } : {}),
        ...(plan.documentRootLabel ? { documentRootLabel: plan.documentRootLabel } : {}),
        ...(plan.documentDomain ? { documentDomain: plan.documentDomain } : {}),
      })
      return {
        status: 'success',
        checkpointId: checkpointId(context, 'registered'),
        inputRefs: [plan.outputDirectory],
        outputArtifacts: outputPaths(plan),
        checks: [
          `registered output directory=${plan.outputDirectory}`,
          `registered files=${plan.chapters.length}`,
        ],
        metadata: longDocumentMetadata(context, {
          documentsRegistered: true,
          registeredOutputDirectory: plan.outputDirectory,
        }),
      }
    }

    if (context.step.id === 'summarize-result') {
      return {
        status: 'success',
        checkpointId: checkpointId(context, 'summary'),
        outputArtifacts: outputPaths(plan),
        checks: [
          `source=${plan.sourceFilePath}`,
          `outputDirectory=${plan.outputDirectory}`,
          `chapterCount=${plan.chapters.length}`,
          `documentsRegistered=${plan.registerWithDocuments}`,
        ],
      }
    }

    return {
      status: 'skipped',
      checkpointId: checkpointId(context, 'unknown-step'),
      checks: [`No official handler branch for step ${context.step.id}`],
    }
  } catch (error) {
    if (error instanceof LongDocumentWorkflowStepError) {
      return failureResult(error.recoveryPolicy)
    }
    const fallbackPolicy = createRecoveryPolicy({
      code: 'long_document_split_step_failed',
      title: 'Long-document workflow step failed',
      summary: error instanceof Error ? error.message : `Step ${context.step.id} failed.`,
      action: 'inspect_long_document_step_and_retry',
      modelInstruction: 'Preserve completed chapter files, inspect the failed step evidence, then retry from the last checkpoint.',
    })
    return failureResult(fallbackPolicy)
  }
}

export async function executeOfficialLongDocumentWorkflowRun(
  options: Readonly<ExecuteOfficialLongDocumentWorkflowRunOptions>,
): Promise<RuntimeWorkflowRunExecutionResult> {
  return await executeRuntimeWorkflowRun({
    ...options,
    workflow: officialLongDocumentSplitWorkflow,
    stepHandler: officialLongDocumentSplitStepHandler,
  })
}
