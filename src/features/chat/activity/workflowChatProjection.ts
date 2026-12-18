// SPDX-License-Identifier: MPL-2.0
import {
  LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS,
  LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
  officialLongDocumentSplitWorkflow,
} from '@/features/documents/officialLongDocumentWorkflow'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'

export type WorkflowChatStatus = 'matched' | 'running' | 'completed' | 'failed' | 'blocked'

export interface WorkflowChatStatusItem {
  id: string
  workflowId: string
  workflowName: string
  status: WorkflowChatStatus
  summary?: string
  stepLabel?: string
  runId?: string
  recoveryPolicyId?: string
  timestamp?: number
}

export interface OfficialLongDocumentWorkflowIntent {
  workflowId: typeof LONG_DOCUMENT_SPLIT_WORKFLOW_ID
  workflowName: string
  confidence: 'medium' | 'high'
  matchedSignals: string[]
  allowedTools: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeText(value: string) {
  return value
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function hasAny(text: string, patterns: RegExp[]) {
  return patterns.some((pattern) => pattern.test(text))
}

const LONG_DOCUMENT_PATTERNS = [
  /长文档/u,
  /长文本/u,
  /小说/u,
  /书稿/u,
  /文稿/u,
  /章节/u,
  /chapter(s)?\b/i,
  /novel\b/i,
  /manuscript\b/i,
  /book\b/i,
  /\.(txt|md|markdown|docx?)\b/i,
]

const SPLIT_WORKFLOW_PATTERNS = [
  /拆分/u,
  /拆章/u,
  /分章/u,
  /切分/u,
  /分割/u,
  /按章/u,
  /整理.*章节/u,
  /导出.*章节/u,
  /\bsplit\b/i,
  /\bchunk\b/i,
  /\bchapterize\b/i,
]

const OUTPUT_REGISTRATION_PATTERNS = [
  /documents?/i,
  /注册/u,
  /导出/u,
  /输出/u,
  /markdown/i,
  /\.md\b/i,
]

export function detectOfficialLongDocumentWorkflowIntent(input: {
  content: string
  attachmentNames?: string[]
}): OfficialLongDocumentWorkflowIntent | null {
  const text = normalizeText([input.content, ...(input.attachmentNames ?? [])].join(' '))
  if (!text) return null

  const matchedSignals: string[] = []
  const hasLongDocument = hasAny(text, LONG_DOCUMENT_PATTERNS)
  const hasSplit = hasAny(text, SPLIT_WORKFLOW_PATTERNS)
  const hasOutputRegistration = hasAny(text, OUTPUT_REGISTRATION_PATTERNS)
  if (hasLongDocument) matchedSignals.push('long-document')
  if (hasSplit) matchedSignals.push('split')
  if (hasOutputRegistration) matchedSignals.push('output-registration')

  if (!hasLongDocument || !hasSplit) {
    return null
  }

  return {
    workflowId: LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
    workflowName: officialLongDocumentSplitWorkflow.name,
    confidence: hasOutputRegistration ? 'high' : 'medium',
    matchedSignals,
    allowedTools: [...LONG_DOCUMENT_SPLIT_ALLOWED_TOOLS],
  }
}

export function buildOfficialLongDocumentWorkflowSystemPrompt(intent: OfficialLongDocumentWorkflowIntent) {
  const canonicalRead = getCanonicalToolRegistryEntry('file_read')?.wireName ?? 'read'
  const canonicalGlob = getCanonicalToolRegistryEntry('glob_files')?.wireName ?? 'glob'
  const canonicalGrep = getCanonicalToolRegistryEntry('search_files')?.wireName ?? 'grep'
  const canonicalWrite = getCanonicalToolRegistryEntry('file_write')?.wireName ?? 'write'
  const modelVisibleAllowedTools = [...new Set(intent.allowedTools.flatMap((logicalName) => {
    const projectedLogicalName = logicalName === 'list_files' ? 'glob_files' : logicalName
    const entry = getCanonicalToolRegistryEntry(projectedLogicalName)
    return entry?.exposure === 'model-visible' ? [entry.wireName] : []
  }))]
  return [
    '[HongBaoShu matched workflow]',
    `workflow_id=${intent.workflowId}`,
    `workflow_name=${intent.workflowName}`,
    `confidence=${intent.confidence}`,
    `allowed_tools=${modelVisibleAllowedTools.join(', ')}`,
    '',
    'Treat this turn as the official long-document split workflow.',
    'Use only the matched workflow tools when tool calls are needed. Do not call shell, git, run_command, browser, or unrelated workspace tools for this workflow.',
    `First establish sourceFilePath, outputDirectory, and a verified chapterRanges map. If any are missing, ask a concise question or use ${canonicalGlob}/${canonicalGrep}/${canonicalRead} to locate and verify them.`,
    `Never guess chapter boundaries. Use bounded ${canonicalRead} windows and preserve paragraph breaks, indentation, blank lines, and order.`,
    `When writing chapters, read each verified bounded source range first, then use ${canonicalWrite} with path and full content for each chapter. Validate temporary files and commit final files; Host/UI registers the output directory with Documents when requested.`,
    'Keep the user-facing Chat update low-noise. Put run ids, checkpoints, fingerprints, byte counts, and recovery-policy details in Runtime evidence surfaces.',
  ].join('\n')
}

export function createWorkflowMatchedStatusItem(
  intent: OfficialLongDocumentWorkflowIntent,
  nowMs = Date.now(),
): WorkflowChatStatusItem {
  return {
    id: `workflow-status-${intent.workflowId}-${nowMs}`,
    workflowId: intent.workflowId,
    workflowName: intent.workflowName,
    status: 'matched',
    summary: '已命中官方长文档拆分流程',
    stepLabel: '准备执行',
    timestamp: nowMs,
  }
}

export function createWorkflowStatusMessage(
  sessionId: string,
  item: WorkflowChatStatusItem,
  nowMs = Date.now(),
): ChatMessage {
  return {
    id: `${item.id}-message`,
    role: 'system',
    content: '',
    timestamp: nowMs,
    isComplete: true,
    meta: {
      workflowStatusChain: {
        sessionId,
        items: [item],
      },
    },
  }
}

export function getWorkflowChatStatusItems(message: ChatMessage): WorkflowChatStatusItem[] {
  const chain = isRecord(message.meta?.workflowStatusChain) ? message.meta.workflowStatusChain : null
  const rawItems = Array.isArray(chain?.items) ? chain.items : []
  return rawItems
    .filter(isRecord)
    .map((item): WorkflowChatStatusItem | null => {
      const id = readString(item.id)
      const workflowId = readString(item.workflowId)
      const workflowName = readString(item.workflowName)
      const status = readString(item.status) as WorkflowChatStatus | undefined
      if (!id || !workflowId || !workflowName || !status) {
        return null
      }
      if (!['matched', 'running', 'completed', 'failed', 'blocked'].includes(status)) {
        return null
      }
      return {
        id,
        workflowId,
        workflowName,
        status,
        ...(readString(item.summary) ? { summary: readString(item.summary)! } : {}),
        ...(readString(item.stepLabel) ? { stepLabel: readString(item.stepLabel)! } : {}),
        ...(readString(item.runId) ? { runId: readString(item.runId)! } : {}),
        ...(readString(item.recoveryPolicyId) ? { recoveryPolicyId: readString(item.recoveryPolicyId)! } : {}),
        ...(readNumber(item.timestamp) !== undefined ? { timestamp: readNumber(item.timestamp)! } : {}),
      }
    })
    .filter((item): item is WorkflowChatStatusItem => Boolean(item))
}
