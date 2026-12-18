// SPDX-License-Identifier: MPL-2.0
import type { SkillDraftProfile } from '@/features/selection-ai/skillAssetContract'
import {
  LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS,
  LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
  LONG_DOCUMENT_STRUCTURE_SKILL_ID,
  officialLongDocumentSplitWorkflow,
  parseOfficialLongDocumentExecutionMetadata,
  type OfficialLongDocumentExecutionMetadata,
} from '@shared/workflows/officialLongDocumentWorkflow'

export {
  LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS,
  LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
  LONG_DOCUMENT_STRUCTURE_SKILL_ID,
  officialLongDocumentSplitWorkflow,
} from '@shared/workflows/officialLongDocumentWorkflow'

export interface OfficialLongDocumentExecutionDraft {
  readonly sourceFilePath: string
  readonly outputDirectory: string
  readonly chapterRangesJson: string
  readonly workTitle: string
  readonly registerWithDocuments: boolean
  readonly overwriteExistingOutputs: boolean
}

export function createOfficialLongDocumentExecutionDraft(): OfficialLongDocumentExecutionDraft {
  return {
    sourceFilePath: '',
    outputDirectory: 'exports/novel-split',
    chapterRangesJson: JSON.stringify([
      { title: '第一章', startLine: 1, endLine: 100 },
    ], null, 2),
    workTitle: '',
    registerWithDocuments: true,
    overwriteExistingOutputs: false,
  }
}

export function buildOfficialLongDocumentExecutionMetadata(
  draft: Readonly<OfficialLongDocumentExecutionDraft>,
): Readonly<OfficialLongDocumentExecutionMetadata> {
  let chapterRanges: unknown
  try {
    chapterRanges = JSON.parse(draft.chapterRangesJson) as unknown
  } catch {
    throw new TypeError('章节边界必须是有效的 JSON 数组。')
  }
  const metadata = parseOfficialLongDocumentExecutionMetadata({
    sourceFilePath: draft.sourceFilePath,
    outputDirectory: draft.outputDirectory,
    chapterRanges,
    ...(draft.workTitle.trim() ? { workTitle: draft.workTitle } : {}),
    registerWithDocuments: draft.registerWithDocuments,
    overwriteExistingOutputs: draft.overwriteExistingOutputs,
  })
  if (!metadata) {
    throw new TypeError(
      '请检查工作区相对路径与章节边界：行号必须严格递增，输出不能位于内部目录。',
    )
  }
  return metadata
}

export const LONG_DOCUMENT_STRUCTURE_SKILL_BODY = [
  '# 长文档结构维护方法',
  '',
  '按窗口读取确认章节边界，避免一次性注入全文。执行时优先保护源文档顺序、自然段落、中文全角缩进、空行和换行。',
  '',
  '## 方法',
  '',
  '1. 先定位源文件并确认输出目录，不把用户可见章节输出写入 .hongbaoshu 内部目录。',
  '2. 使用窗口读取或搜索确认章节标题、番外、外传和边界，不凭空补章。',
  '3. 写出章节时先按窗口读取已验证的源范围，再按章节提供完整内容；章节超过单次写入上限时拆分为独立输出文件。',
  '4. 每个章节写出后进行局部抽查，记录章节序号、源边界和输出 artifact。',
  '5. 完成后注册输出目录到 Documents，并汇报文件数、目录、注册状态和抽查证据。',
  '',
  '## 禁忌',
  '',
  '- 不运行无关 shell / git 命令。',
  '- 不读取无关目录。',
  '- 不把索引或摘要冒充章节正文。',
  '- 不在写入或注册失败后声称任务成功。',
  '',
  '## 检查清单',
  '',
  '- 章节边界与源文件顺序一致。',
  '- 输出文件保留自然段落、缩进、空行和换行。',
  '- 正文章节与番外命名规则清晰。',
  '- 输出目录已注册到 Documents。',
].join('\n')

export const officialLongDocumentStructureSkill: SkillDraftProfile = {
  id: LONG_DOCUMENT_STRUCTURE_SKILL_ID,
  name: '长文档结构维护方法',
  description: '用于长文档章节边界识别、分章写出、格式保留和输出注册的官方方法论 Skill。',
  source: '官方',
  input: '源文件路径、当前工作区、用户指定输出标题或目录、章节边界线索',
  output: '章节边界、输出文件、格式校验证据、Documents 注册状态',
  tools: [...LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS],
  dependencies: [
    { id: 'list_files', label: 'list_files', kind: 'tool' },
    { id: 'glob_files', label: 'glob_files', kind: 'tool' },
    { id: 'search_files', label: 'search_files', kind: 'tool' },
    { id: 'file_read', label: 'file_read', kind: 'tool' },
    { id: 'file_write', label: 'file_write', kind: 'tool' },
    { id: 'document.register_output', label: 'document.register_output', kind: 'tool' },
  ],
  scene: '长文档 / Documents',
  enabled: true,
  sourceKind: 'builtin',
  entry: `builtin://workflow-skills/${LONG_DOCUMENT_STRUCTURE_SKILL_ID}/SKILL.md`,
  body: LONG_DOCUMENT_STRUCTURE_SKILL_BODY,
}

export const officialLongDocumentWorkflowTemplate = {
  id: officialLongDocumentSplitWorkflow.id,
  name: '长文档章节拆分与输出注册',
  version: officialLongDocumentSplitWorkflow.version,
  source: '官方',
  steps: officialLongDocumentSplitWorkflow.steps.map((step) => step.label),
  skillIds: [LONG_DOCUMENT_STRUCTURE_SKILL_ID],
  runs: 0,
  lastRun: '尚未运行',
  enabled: true,
  sourceKind: 'builtin' as const,
  sandboxTools: [...LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS],
  successCriteria: officialLongDocumentSplitWorkflow.successCriteria,
  outputPolicy: officialLongDocumentSplitWorkflow.outputPolicy,
}
