// SPDX-License-Identifier: MPL-2.0
import type {
  WorkflowProfile,
  WorkflowStepDefinition,
} from './workflowContracts'

export const LONG_DOCUMENT_STRUCTURE_SKILL_ID = 'official.long-document-structure-method'
export const LONG_DOCUMENT_SPLIT_WORKFLOW_ID = 'official.long-document-split'

export const LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS = Object.freeze([
  'list_files',
  'glob_files',
  'search_files',
  'file_read',
  'file_write',
  'document.register_output',
] as const)

export interface OfficialLongDocumentChapterRangeInput {
  readonly id?: string
  readonly title: string
  readonly startLine: number
  readonly endLine: number
  readonly outputPath?: string
  readonly kind?: 'chapter' | 'extra'
}

export interface OfficialLongDocumentExecutionMetadata {
  readonly sourceFilePath: string
  readonly outputDirectory: string
  readonly chapterRanges: readonly Readonly<OfficialLongDocumentChapterRangeInput>[]
  readonly workTitle?: string
  readonly registerWithDocuments?: boolean
  readonly overwriteExistingOutputs?: boolean
}

const EXECUTION_METADATA_KEYS = new Set([
  'sourceFilePath',
  'outputDirectory',
  'chapterRanges',
  'workTitle',
  'registerWithDocuments',
  'overwriteExistingOutputs',
])
const CHAPTER_RANGE_KEYS = new Set([
  'id',
  'title',
  'startLine',
  'endLine',
  'outputPath',
  'kind',
])
const MAX_EXECUTION_PATH_LENGTH = 16 * 1024
const MAX_EXECUTION_LABEL_LENGTH = 4 * 1024
const PROTECTED_OUTPUT_DIRECTORIES = new Set(['.git', '.agents', '.codex', '.hongbaoshu'])

function readPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  return value as Record<string, unknown>
}

function readBoundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized
    && normalized.length <= maxLength
    && !/[\u0000-\u001f\u007f]/u.test(normalized)
    ? normalized
    : null
}

function readNonEmptyArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  return value
}

function normalizeWorkspaceRelativePath(value: unknown, protectOutputRoot = false): string | null {
  const raw = readBoundedText(value, MAX_EXECUTION_PATH_LENGTH)
  if (!raw || /^[a-zA-Z]:[\\/]/u.test(raw) || /^[\\/]/u.test(raw)) return null
  const segments = raw.replace(/\\/gu, '/').split('/').filter(Boolean)
  if (
    segments.length === 0
    || segments.some((segment) => segment === '.' || segment === '..')
    || (protectOutputRoot && PROTECTED_OUTPUT_DIRECTORIES.has(segments[0]!.toLowerCase()))
  ) return null
  return segments.join('/')
}

function isPathInsideDirectory(path: string, directory: string): boolean {
  const normalizedPath = path.toLowerCase()
  const normalizedDirectory = directory.toLowerCase()
  return normalizedPath === normalizedDirectory || normalizedPath.startsWith(`${normalizedDirectory}/`)
}

export function parseOfficialLongDocumentExecutionMetadata(
  value: unknown,
): Readonly<OfficialLongDocumentExecutionMetadata> | null {
  const record = readPlainRecord(value)
  if (!record || Object.keys(record).some((key) => !EXECUTION_METADATA_KEYS.has(key))) return null
  const sourceFilePath = normalizeWorkspaceRelativePath(record.sourceFilePath)
  const outputDirectory = normalizeWorkspaceRelativePath(record.outputDirectory, true)
  if (!sourceFilePath || !outputDirectory) return null
  const rawChapterRanges = readNonEmptyArray(record.chapterRanges)
  if (!rawChapterRanges) return null

  const ids = new Set<string>()
  const outputPaths = new Set<string>()
  let previousEndLine = 0
  const chapterRanges: OfficialLongDocumentChapterRangeInput[] = []
  for (const rawChapter of rawChapterRanges) {
    const chapter = readPlainRecord(rawChapter)
    if (!chapter || Object.keys(chapter).some((key) => !CHAPTER_RANGE_KEYS.has(key))) return null
    const title = readBoundedText(chapter.title, MAX_EXECUTION_LABEL_LENGTH)
    const id = chapter.id === undefined
      ? undefined
      : readBoundedText(chapter.id, MAX_EXECUTION_LABEL_LENGTH)
    const startLine = chapter.startLine
    const endLine = chapter.endLine
    const outputPath = chapter.outputPath === undefined
      ? undefined
      : normalizeWorkspaceRelativePath(chapter.outputPath, true)
    const normalizedId = typeof id === 'string' ? id : undefined
    const normalizedOutputPath = typeof outputPath === 'string' ? outputPath : undefined
    if (
      !title
      || (chapter.id !== undefined && !id)
      || !Number.isSafeInteger(startLine)
      || !Number.isSafeInteger(endLine)
      || (startLine as number) <= previousEndLine
      || (endLine as number) < (startLine as number)
      || (chapter.outputPath !== undefined
        && (!normalizedOutputPath
          || !isPathInsideDirectory(normalizedOutputPath, outputDirectory)))
      || (chapter.kind !== undefined && chapter.kind !== 'chapter' && chapter.kind !== 'extra')
      || (normalizedId !== undefined && ids.has(normalizedId))
      || (normalizedOutputPath !== undefined
        && outputPaths.has(normalizedOutputPath.toLowerCase()))
    ) return null
    if (normalizedId !== undefined) ids.add(normalizedId)
    if (normalizedOutputPath !== undefined) outputPaths.add(normalizedOutputPath.toLowerCase())
    previousEndLine = endLine as number
    chapterRanges.push(Object.freeze({
      ...(normalizedId === undefined ? {} : { id: normalizedId }),
      title,
      startLine: startLine as number,
      endLine: endLine as number,
      ...(normalizedOutputPath === undefined ? {} : { outputPath: normalizedOutputPath }),
      ...(chapter.kind === undefined ? {} : { kind: chapter.kind }),
    }))
  }

  const workTitle = record.workTitle === undefined
    ? undefined
    : readBoundedText(record.workTitle, MAX_EXECUTION_LABEL_LENGTH)
  if (
    (record.workTitle !== undefined && !workTitle)
    || (record.registerWithDocuments !== undefined
      && typeof record.registerWithDocuments !== 'boolean')
    || (record.overwriteExistingOutputs !== undefined
      && typeof record.overwriteExistingOutputs !== 'boolean')
  ) return null
  const normalizedWorkTitle = typeof workTitle === 'string' ? workTitle : undefined
  return Object.freeze({
    sourceFilePath,
    outputDirectory,
    chapterRanges: Object.freeze(chapterRanges),
    ...(normalizedWorkTitle === undefined ? {} : { workTitle: normalizedWorkTitle }),
    ...(record.registerWithDocuments === undefined
      ? {}
      : { registerWithDocuments: record.registerWithDocuments }),
    overwriteExistingOutputs: record.overwriteExistingOutputs === true,
  })
}

function freezeStrings(values: string[]): string[] {
  return Object.freeze([...values]) as string[]
}

function freezeWorkflowStep(step: WorkflowStepDefinition): WorkflowStepDefinition {
  return Object.freeze({
    ...step,
    ...(step.skillRefs ? { skillRefs: freezeStrings(step.skillRefs) } : {}),
    ...(step.toolHints ? { toolHints: freezeStrings(step.toolHints) } : {}),
    ...(step.verify ? { verify: freezeStrings(step.verify) } : {}),
  })
}

/**
 * The process-neutral, official profile shared by Main and Renderer.
 * Product-only Skill bodies and view templates intentionally stay outside this
 * contract; execution hosts look the profile up by id instead of accepting it
 * from an IPC caller.
 */
export const officialLongDocumentSplitWorkflow: WorkflowProfile = Object.freeze({
  id: LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
  name: '长文档章节拆分',
  version: '0.1.0',
  description: '将长文本源文件按章节拆分为 Markdown 文件，校验格式后注册到 Documents。',
  category: 'documents',
  source: 'official',
  lifecycle: 'active',
  activationHints: freezeStrings(['长文档拆分', '小说源文件整理', '章节边界识别', '注册到 Documents']),
  workSceneRefs: freezeStrings(['documents', 'long-document']),
  skillRefs: freezeStrings([LONG_DOCUMENT_STRUCTURE_SKILL_ID]),
  requiredCapabilities: freezeStrings([...LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS]),
  sandbox: Object.freeze({
    allowedTools: freezeStrings([...LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS]),
  }),
  outputPolicy: Object.freeze({
    defaultOutputDirectory: 'exports/novel-split/<WORK_TITLE>/',
    registerWithDocuments: true,
    artifactNaming: 'ch_01.md, ch_02.md ...; extra_01.md for extras',
  }),
  successCriteria: freezeStrings([
    '使用窗口读取确认章节边界，不一次性读取超大源文件。',
    '输出 Markdown 文件保留自然段落、中文全角缩进、空行和换行。',
    '用户可见章节文件不写入 .hongbaoshu 内部目录。',
    '输出目录注册到 Documents，并提供抽查证据。',
  ]),
  steps: Object.freeze([
    freezeWorkflowStep({
      id: 'locate-source',
      label: '定位源文件',
      goal: '确认源文件路径、输出标题和输出目录。',
      toolHints: ['glob_files', 'list_files', 'search_files'],
      canAutoRun: true,
      checkpoint: true,
      verify: ['source file exists', 'output directory is outside .hongbaoshu'],
      onFailure: 'ask-user',
    }),
    freezeWorkflowStep({
      id: 'scan-boundaries',
      label: '扫描章节边界',
      goal: '通过窗口读取和搜索建立章节边界 map。',
      skillRefs: [LONG_DOCUMENT_STRUCTURE_SKILL_ID],
      toolHints: ['file_read', 'glob_files', 'search_files'],
      canAutoRun: true,
      checkpoint: true,
      verify: ['chapter order is monotonic', 'extras are classified separately'],
      onFailure: 'retry',
    }),
    freezeWorkflowStep({
      id: 'draft-plan',
      label: '生成执行 Plan',
      goal: '把本次拆分范围、输出规则和验收标准写入 Plan 草案。',
      skillRefs: [LONG_DOCUMENT_STRUCTURE_SKILL_ID],
      canAutoRun: true,
      checkpoint: true,
      verify: ['plan captures source path', 'plan captures output directory'],
      onFailure: 'ask-user',
    }),
    freezeWorkflowStep({
      id: 'write-chapters',
      label: '写出章节文件',
      goal: '按边界 map 逐章写出 Markdown 文件。',
      skillRefs: [LONG_DOCUMENT_STRUCTURE_SKILL_ID],
      toolHints: ['file_read', 'file_write'],
      canAutoRun: true,
      checkpoint: true,
      verify: ['chapter files exist', 'temporary writes are committed after validation'],
      onFailure: 'retry',
    }),
    freezeWorkflowStep({
      id: 'validate-outputs',
      label: '校验章节输出',
      goal: '抽查章节文件、格式和数量，记录证据。',
      skillRefs: [LONG_DOCUMENT_STRUCTURE_SKILL_ID],
      toolHints: ['file_read'],
      canAutoRun: true,
      checkpoint: true,
      verify: ['chapter count matches boundary map', 'paragraph formatting is preserved'],
      onFailure: 'ask-user',
    }),
    freezeWorkflowStep({
      id: 'register-documents',
      label: '注册到 Documents',
      goal: '将输出目录注册为 Documents 可见资产。',
      toolHints: ['document.register_output'],
      canAutoRun: true,
      checkpoint: true,
      verify: ['Documents registration succeeds'],
      onFailure: 'retry',
    }),
    freezeWorkflowStep({
      id: 'summarize-result',
      label: '汇报结果与恢复证据',
      goal: '汇报文件数、输出目录、注册状态、抽查证据和失败恢复信息。',
      skillRefs: [LONG_DOCUMENT_STRUCTURE_SKILL_ID],
      canAutoRun: true,
      checkpoint: true,
      verify: ['final answer includes output path, count, registration status, spot checks'],
      onFailure: 'stop',
    }),
  ]) as WorkflowStepDefinition[],
})
