// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCommandEventSnapshot } from '@/store'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import type { ResourceUsageSnapshot, WorkspaceResourceIndexSnapshot } from '@shared/workspace/workspaceResources'
import type {
  WorkspaceBatchProcessResult,
  WorkspaceDocumentStructureResult,
  WorkspaceMediaCompatibilityResult,
  WorkspaceMediaDiagnostics,
  WorkspaceMediaTranscodeResult,
  WorkspaceKeyframeExtractionResult,
  WorkspaceTextExtractionResult,
} from '@shared/workspace/workspaceFiles'
import { getBuiltinToolCatalogEntry } from '@shared/tools/canonicalToolRegistry'
import { formatToolDisplayName } from '@shared/tools/toolUserPresentation'

export interface SessionObjectAction {
  kind: 'open_file' | 'open_diff' | 'open_runtime'
  label: string
  path?: string
  startLine?: number
  endLine?: number
}

export type CapabilityLayer = 'active' | 'available'
export type CapabilityState = 'active' | 'catalog' | 'blocked'
export type ToolResultPayloadCache = WeakMap<ToolCall, Record<string, unknown> | null>

interface BaseSessionObject {
  id: string
  timestamp: number
  title: string
  summary: string
  tags: string[]
  path?: string
  startLine?: number
  endLine?: number
  primaryAction?: SessionObjectAction
}

export interface ResultSessionObject extends BaseSessionObject {
  kind: 'result'
  sourceMessageId?: string
  toolCallId: string
  toolName: string
  status: 'completed' | 'failed'
  sourceLabel: string
  detail: string
  executionProvenance?: ToolCall['executionProvenance']
  providerName?: string
  capabilityLayer?: CapabilityLayer
  capabilityState?: CapabilityState
  capabilitySummary?: string
  capabilityNextStep?: string
}

export interface RuntimeSessionObject extends BaseSessionObject {
  kind: 'runtime'
  eventId: string
  command: string
  ok: boolean
  txnRef?: string
  errorCode?: string
  transportScope: RuntimeCommandEventSnapshot['transportScope']
}

export type SessionObject =
  | ResultSessionObject
  | RuntimeSessionObject

function isRuntimeHostToolName(toolName: string) {
  const catalogEntry = getBuiltinToolCatalogEntry(toolName)
  return catalogEntry?.domain === 'runtime' || catalogEntry?.domain === 'document'
}

function safeParseObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null
  if (typeof raw === 'object') {
    return raw as Record<string, unknown>
  }
  if (typeof raw !== 'string') {
    return null
  }
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function normalizeInlineText(value: unknown) {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim() || undefined
    : undefined
}

function truncateInlineText(value: string, max: number) {
  return value.length > max ? `${value.slice(0, Math.max(max - 3, 1))}...` : value
}

function getStructuredPayloadRecord(payload: Record<string, unknown> | null) {
  if (payload?.data && typeof payload.data === 'object') {
    return payload.data as Record<string, unknown>
  }
  return payload
}

function extractResourceIndexSnapshot(payload: Record<string, unknown> | null): WorkspaceResourceIndexSnapshot | null {
  const candidate = getStructuredPayloadRecord(payload)
  if (!candidate) {
    return null
  }

  if (
    !candidate.resource
    || typeof candidate.resource !== 'object'
    || !Array.isArray(candidate.derivedArtifacts)
    || !Array.isArray(candidate.extractionJobs)
    || !Array.isArray(candidate.usages)
  ) {
    return null
  }

  const resource = candidate.resource as Record<string, unknown>
  if (
    typeof resource.resourceId !== 'string'
    || (typeof resource.relativePath !== 'string' && typeof resource.absolutePath !== 'string')
  ) {
    return null
  }

  return candidate as unknown as WorkspaceResourceIndexSnapshot
}

function extractMediaDiagnostics(payload: Record<string, unknown> | null): WorkspaceMediaDiagnostics | null {
  const candidate = getStructuredPayloadRecord(payload)
  if (!candidate) {
    return null
  }

  if (
    typeof candidate.source !== 'string'
    || typeof candidate.ffprobeAvailable !== 'boolean'
    || typeof candidate.ffmpegAvailable !== 'boolean'
  ) {
    return null
  }

  return candidate as unknown as WorkspaceMediaDiagnostics
}

function extractMediaTranscodeResult(payload: Record<string, unknown> | null): WorkspaceMediaTranscodeResult | null {
  const candidate = getStructuredPayloadRecord(payload)
  if (!candidate || typeof candidate.ok !== 'boolean') {
    return null
  }

  if (
    typeof candidate.outputRelativePath === 'string'
    || typeof candidate.outputAbsolutePath === 'string'
    || typeof candidate.formatLabel === 'string'
    || typeof candidate.message === 'string'
  ) {
    return candidate as unknown as WorkspaceMediaTranscodeResult
  }

  return null
}

function extractMediaCompatibilityWorkflowResult(payload: Record<string, unknown> | null): WorkspaceMediaCompatibilityResult | null {
  const candidate = getStructuredPayloadRecord(payload)
  if (
    !candidate
    || typeof candidate.ok !== 'boolean'
    || typeof candidate.sourcePath !== 'string'
    || typeof candidate.supportLevel !== 'string'
    || typeof candidate.formatLabel !== 'string'
    || typeof candidate.recommendedAction !== 'string'
    || typeof candidate.shouldCreateCompatibleCopy !== 'boolean'
    || typeof candidate.actionTaken !== 'string'
    || typeof candidate.reason !== 'string'
  ) {
    return null
  }

  if (
    candidate.supportLevel !== 'native'
    && candidate.supportLevel !== 'caution'
    && candidate.supportLevel !== 'system'
  ) {
    return null
  }

  if (
    candidate.recommendedAction !== 'keep-original'
    && candidate.recommendedAction !== 'create-compatible-copy'
    && candidate.recommendedAction !== 'open-in-system'
  ) {
    return null
  }

  if (candidate.actionTaken !== 'none' && candidate.actionTaken !== 'created-compatible-copy') {
    return null
  }

  return candidate as unknown as WorkspaceMediaCompatibilityResult
}

function extractTextExtractionResult(payload: Record<string, unknown> | null): WorkspaceTextExtractionResult | null {
  const candidate = getStructuredPayloadRecord(payload)
  if (
    !candidate
    || typeof candidate.ok !== 'boolean'
    || typeof candidate.kind !== 'string'
    || typeof candidate.sourcePath !== 'string'
    || typeof candidate.toolAvailable !== 'boolean'
  ) {
    return null
  }

  if (candidate.kind !== 'transcript' && candidate.kind !== 'ocr') {
    return null
  }

  return candidate as unknown as WorkspaceTextExtractionResult
}

function extractKeyframeExtractionResult(payload: Record<string, unknown> | null): WorkspaceKeyframeExtractionResult | null {
  const candidate = getStructuredPayloadRecord(payload)
  if (
    !candidate
    || typeof candidate.ok !== 'boolean'
    || typeof candidate.sourcePath !== 'string'
    || typeof candidate.toolAvailable !== 'boolean'
    || typeof candidate.mode !== 'string'
  ) {
    return null
  }

  if (candidate.mode !== 'scene' && candidate.mode !== 'interval') {
    return null
  }

  if (
    typeof candidate.outputRelativePath === 'string'
    || typeof candidate.outputAbsolutePath === 'string'
    || typeof candidate.frameCount === 'number'
    || Array.isArray(candidate.frames)
  ) {
    return candidate as unknown as WorkspaceKeyframeExtractionResult
  }

  return null
}

function extractDocumentStructureResult(payload: Record<string, unknown> | null): WorkspaceDocumentStructureResult | null {
  const candidate = getStructuredPayloadRecord(payload)
  if (
    !candidate
    || typeof candidate.ok !== 'boolean'
    || typeof candidate.sourcePath !== 'string'
    || typeof candidate.toolAvailable !== 'boolean'
  ) {
    return null
  }

  if (
    typeof candidate.outputRelativePath === 'string'
    || typeof candidate.outputAbsolutePath === 'string'
    || typeof candidate.structuredOutputRelativePath === 'string'
    || typeof candidate.structuredOutputAbsolutePath === 'string'
    || typeof candidate.pageCount === 'number'
    || typeof candidate.slideCount === 'number'
  ) {
    return candidate as unknown as WorkspaceDocumentStructureResult
  }

  return null
}

function extractBatchProcessResult(payload: Record<string, unknown> | null): WorkspaceBatchProcessResult | null {
  const candidate = getStructuredPayloadRecord(payload)
  if (
    !candidate
    || typeof candidate.ok !== 'boolean'
    || typeof candidate.operation !== 'string'
    || typeof candidate.total !== 'number'
    || typeof candidate.succeeded !== 'number'
    || typeof candidate.failed !== 'number'
    || typeof candidate.skipped !== 'number'
    || !Array.isArray(candidate.items)
  ) {
    return null
  }

  return candidate as unknown as WorkspaceBatchProcessResult
}

function formatDurationSeconds(value?: number | null) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined
  }

  if (value >= 60) {
    const minutes = Math.floor(value / 60)
    const seconds = Math.round(value % 60)
    return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`
  }

  return `${Math.round(value * 10) / 10} 秒`
}

function formatResolutionLabel(input?: { width?: number | null; height?: number | null } | null) {
  if (
    typeof input?.width !== 'number'
    || !Number.isFinite(input.width)
    || typeof input?.height !== 'number'
    || !Number.isFinite(input.height)
  ) {
    return undefined
  }

  return `${input.width}×${input.height}`
}

function buildMediaProbeSummary(toolCall: ToolCall, diagnostics: WorkspaceMediaDiagnostics) {
  const codecParts = [
    normalizeInlineText(diagnostics.video?.codecLabel),
    normalizeInlineText(diagnostics.audio?.codecLabel),
  ].filter((value): value is string => Boolean(value))
  const resolution = formatResolutionLabel(diagnostics.video)

  if (codecParts.length > 0) {
    const suffix = resolution ? `${codecParts.join(' / ')} · ${resolution}` : codecParts.join(' / ')
    return truncateInlineText(`媒体探测 · ${suffix}`, 72)
  }

  const containerDetail = normalizeInlineText(diagnostics.containerDetail)
  if (containerDetail) {
    return truncateInlineText(`媒体探测 · ${containerDetail}`, 72)
  }

  const error = normalizeInlineText(diagnostics.error)
  if (error) {
    return truncateInlineText(`媒体探测 · ${error}`, 72)
  }

  return buildResultSummary(toolCall)
}

function buildMediaProbeDetail(toolCall: ToolCall, diagnostics: WorkspaceMediaDiagnostics) {
  const details: string[] = []
  const containerDetail = normalizeInlineText(diagnostics.containerDetail)
  const videoCodec = normalizeInlineText(diagnostics.video?.codecLabel)
  const audioCodec = normalizeInlineText(diagnostics.audio?.codecLabel)
  const resolution = formatResolutionLabel(diagnostics.video)
  const duration = formatDurationSeconds(diagnostics.durationSeconds)

  if (containerDetail) {
    details.push(`容器 ${containerDetail}`)
  }
  if (videoCodec) {
    details.push(`视频 ${videoCodec}`)
  }
  if (audioCodec) {
    details.push(`音频 ${audioCodec}`)
  }
  if (resolution) {
    details.push(`分辨率 ${resolution}`)
  }
  if (duration) {
    details.push(`时长 ${duration}`)
  }
  details.push(`来源 ${diagnostics.source}`)

  if (diagnostics.ffprobeAvailable === false) {
    details.push('ffprobe 不可用')
  }
  if (diagnostics.ffmpegAvailable === false) {
    details.push('ffmpeg 不可用')
  }

  const error = normalizeInlineText(diagnostics.error)
  if (error) {
    details.push(`错误 ${error}`)
  }

  if (details.length === 0) {
    return buildResultDetail(toolCall)
  }

  return truncateInlineText(details.join(' · '), 240)
}

function buildCompatibleCopySummary(result: WorkspaceMediaTranscodeResult) {
  const formatLabel = normalizeInlineText(result.formatLabel)
  const message = normalizeInlineText(result.message)
  if (result.ok) {
    return truncateInlineText(`兼容副本 · ${formatLabel ?? message ?? '已生成'}`, 72)
  }
  return truncateInlineText(`兼容副本失败 · ${message ?? formatLabel ?? '未生成'}`, 72)
}

function buildCompatibleCopyDetail(toolCall: ToolCall, result: WorkspaceMediaTranscodeResult) {
  const details: string[] = []
  const outputPath = normalizeInlineText(result.outputRelativePath) ?? normalizeInlineText(result.outputAbsolutePath)
  const formatLabel = normalizeInlineText(result.formatLabel)
  const message = normalizeInlineText(result.message)

  if (outputPath) {
    details.push(`输出 ${outputPath}`)
  }
  if (formatLabel) {
    details.push(`格式 ${formatLabel}`)
  }
  if (message) {
    details.push(message)
  }

  if (details.length === 0) {
    return buildResultDetail(toolCall)
  }

  return truncateInlineText(details.join(' · '), 240)
}

function buildMediaCompatibilityWorkflowSummary(toolCall: ToolCall, result: WorkspaceMediaCompatibilityResult) {
  if (result.actionTaken === 'created-compatible-copy' && result.compatibleCopy?.ok) {
    return truncateInlineText(`兼容检查 · 已生成 ${result.compatibleCopy.formatLabel ?? result.formatLabel}`, 72)
  }
  if (result.compatibleCopy?.ok === false) {
    return truncateInlineText(`兼容检查失败 · ${result.compatibleCopy.message ?? result.formatLabel}`, 72)
  }
  if (result.recommendedAction === 'create-compatible-copy') {
    return truncateInlineText(`兼容检查 · 建议生成 ${result.transcodePlan?.label ?? result.formatLabel}`, 72)
  }
  if (result.recommendedAction === 'open-in-system') {
    return truncateInlineText(`兼容检查 · 建议系统打开 ${result.formatLabel}`, 72)
  }
  return truncateInlineText(`兼容检查 · 保持原文件 ${result.formatLabel}`, 72)
}

function buildMediaCompatibilityWorkflowDetail(result: WorkspaceMediaCompatibilityResult) {
  const details: string[] = [
    `文件 ${result.sourcePath}`,
    `支持级别 ${result.supportLevel}`,
    `建议 ${result.recommendedAction}`,
    result.reason,
  ]

  if (result.transcodePlan?.label) {
    details.push(`目标 ${result.transcodePlan.label}`)
  }

  if (result.compatibleCopy?.outputRelativePath) {
    details.push(`输出 ${result.compatibleCopy.outputRelativePath}`)
  } else if (result.compatibleCopy?.outputAbsolutePath) {
    details.push(`输出 ${result.compatibleCopy.outputAbsolutePath}`)
  }

  if (result.compatibleCopy?.message) {
    details.push(result.compatibleCopy.message)
  }

  return truncateInlineText(details.join(' · '), 240)
}

function buildTextExtractionSummary(result: WorkspaceTextExtractionResult) {
  const kindLabel = result.kind === 'transcript' ? '转录' : 'OCR'
  const producer = normalizeInlineText(result.producer)
  const excerpt = normalizeInlineText(result.excerpt)
  const message = normalizeInlineText(result.message)

  if (result.ok) {
    return truncateInlineText(`${kindLabel}提取 · ${excerpt ?? producer ?? '已生成文本结果'}`, 72)
  }

  return truncateInlineText(`${kindLabel}提取失败 · ${message ?? producer ?? '未生成结果'}`, 72)
}

function buildTextExtractionDetail(result: WorkspaceTextExtractionResult) {
  const details: string[] = [
    `文件 ${result.sourcePath}`,
  ]

  if (result.outputRelativePath) {
    details.push(`输出 ${result.outputRelativePath}`)
  } else if (result.outputAbsolutePath) {
    details.push(`输出 ${result.outputAbsolutePath}`)
  }

  if (result.searchablePdfRelativePath) {
    details.push(`可搜索 PDF ${result.searchablePdfRelativePath}`)
  } else if (result.searchablePdfAbsolutePath) {
    details.push(`可搜索 PDF ${result.searchablePdfAbsolutePath}`)
  }

  if (result.producer) {
    details.push(`工具 ${result.producer}`)
  }

  if (typeof result.charCount === 'number' && Number.isFinite(result.charCount)) {
    details.push(`字符数 ${result.charCount}`)
  }

  const excerpt = normalizeInlineText(result.excerpt)
  if (excerpt) {
    details.push(`摘要 ${excerpt}`)
  }

  const message = normalizeInlineText(result.message)
  if (message) {
    details.push(message)
  }

  return truncateInlineText(details.join(' · '), 240)
}

function buildKeyframeExtractionSummary(result: WorkspaceKeyframeExtractionResult) {
  const frameCount = typeof result.frameCount === 'number' ? `${result.frameCount} frames` : 'frames generated'
  const mode = normalizeInlineText(result.mode)
  const message = normalizeInlineText(result.message)

  if (result.ok) {
    return truncateInlineText(`Keyframes · ${frameCount}${mode ? ` · ${mode}` : ''}`, 72)
  }

  return truncateInlineText(`Keyframes failed · ${message ?? mode ?? 'no output'}`, 72)
}

function buildKeyframeExtractionDetail(result: WorkspaceKeyframeExtractionResult) {
  const details: string[] = [`Source ${result.sourcePath}`]

  if (result.outputRelativePath) {
    details.push(`Manifest ${result.outputRelativePath}`)
  } else if (result.outputAbsolutePath) {
    details.push(`Manifest ${result.outputAbsolutePath}`)
  }
  if (typeof result.frameCount === 'number') {
    details.push(`${result.frameCount} frames`)
  }
  if (result.mode) {
    details.push(`Mode ${result.mode}`)
  }
  if (result.message) {
    details.push(result.message)
  }

  return truncateInlineText(details.join(' · '), 240)
}

function buildDocumentStructureSummary(result: WorkspaceDocumentStructureResult) {
  const sectionCount = typeof result.sectionCount === 'number' ? `${result.sectionCount} sections` : undefined
  const pageCount = typeof result.pageCount === 'number' ? `${result.pageCount} pages` : undefined
  const slideCount = typeof result.slideCount === 'number' ? `${result.slideCount} slides` : undefined
  const excerpt = normalizeInlineText(result.excerpt)
  const message = normalizeInlineText(result.message)
  const summaryBits = [slideCount, pageCount, sectionCount, excerpt].filter((value): value is string => Boolean(value))

  if (result.ok) {
    return truncateInlineText(`Doc structure · ${summaryBits[0] ?? 'converted'}${summaryBits[1] ? ` · ${summaryBits[1]}` : ''}${summaryBits[2] ? ` · ${summaryBits[2]}` : ''}${summaryBits[3] ? ` · ${summaryBits[3]}` : ''}`, 72)
  }

  return truncateInlineText(`Doc structure failed · ${message ?? excerpt ?? 'no output'}`, 72)
}

function buildDocumentStructureDetail(result: WorkspaceDocumentStructureResult) {
  const details: string[] = [`Source ${result.sourcePath}`]

  if (result.outputRelativePath) {
    details.push(`Markdown ${result.outputRelativePath}`)
  } else if (result.outputAbsolutePath) {
    details.push(`Markdown ${result.outputAbsolutePath}`)
  }
  if (result.structuredOutputRelativePath) {
    details.push(`JSON ${result.structuredOutputRelativePath}`)
  } else if (result.structuredOutputAbsolutePath) {
    details.push(`JSON ${result.structuredOutputAbsolutePath}`)
  }
  if (typeof result.slideCount === 'number') {
    details.push(`${result.slideCount} slides`)
  }
  if (typeof result.pageCount === 'number') {
    details.push(`${result.pageCount} pages`)
  }
  if (typeof result.sectionCount === 'number') {
    details.push(`${result.sectionCount} sections`)
  }
  if (result.producer) {
    details.push(`Tool ${result.producer}`)
  }
  if (result.excerpt) {
    details.push(`Excerpt ${result.excerpt}`)
  }
  if (result.message) {
    details.push(result.message)
  }

  return truncateInlineText(details.join(' · '), 240)
}

function buildBatchProcessSummary(result: WorkspaceBatchProcessResult) {
  const parts = [
    `Batch ${result.operation}`,
    `${result.succeeded}/${result.total} ok`,
  ]
  if (result.failed > 0) {
    parts.push(`${result.failed} failed`)
  }
  if (result.skipped > 0) {
    parts.push(`${result.skipped} skipped`)
  }
  return truncateInlineText(parts.join(' · '), 72)
}

function buildBatchProcessDetail(result: WorkspaceBatchProcessResult) {
  const details: string[] = [
    `Operation ${result.operation}`,
    `${result.total} total`,
    `${result.succeeded} succeeded`,
    `${result.failed} failed`,
  ]
  if (result.skipped > 0) {
    details.push(`${result.skipped} skipped`)
  }

  const firstOutput = result.items.find((item) => item.ok && item.outputRelativePath)
  if (firstOutput?.outputRelativePath) {
    details.push(`First output ${firstOutput.outputRelativePath}`)
  }

  return truncateInlineText(details.join(' · '), 240)
}

function pickPrimaryResourceUsage(usages: ResourceUsageSnapshot[]) {
  return usages.find((usage) => Boolean(normalizeInlineText(usage.ownerTitle) || normalizeInlineText(usage.blockSummary)))
    ?? usages[0]
}

function formatResourceUsageSummary(usage?: ResourceUsageSnapshot | null) {
  if (!usage) {
    return undefined
  }

  const ownerTitle = normalizeInlineText(usage.ownerTitle)
  const blockSummary = normalizeInlineText(usage.blockSummary)
  if (ownerTitle && blockSummary) {
    return `${ownerTitle} / ${blockSummary}`
  }
  if (ownerTitle) {
    return ownerTitle
  }
  if (blockSummary) {
    return blockSummary
  }

  const ownerId = normalizeInlineText(usage.ownerId)
  const blockId = normalizeInlineText(usage.blockId)
  if (ownerId && blockId && usage.ownerType === 'plan-block') {
    return `${ownerId} / ${blockId}`
  }
  return ownerId
}

function buildStructuredResultSummary(
  toolCall: ToolCall,
  payload: Record<string, unknown> | null,
) {
  const resourceSnapshot = extractResourceIndexSnapshot(payload)
  if (!resourceSnapshot) {
    const compatibilityWorkflow = extractMediaCompatibilityWorkflowResult(payload)
    if (compatibilityWorkflow) {
      return buildMediaCompatibilityWorkflowSummary(toolCall, compatibilityWorkflow)
    }

    const textExtraction = extractTextExtractionResult(payload)
    if (textExtraction) {
      return buildTextExtractionSummary(textExtraction)
    }

    const keyframeExtraction = extractKeyframeExtractionResult(payload)
    if (keyframeExtraction) {
      return buildKeyframeExtractionSummary(keyframeExtraction)
    }

    const documentStructure = extractDocumentStructureResult(payload)
    if (documentStructure) {
      return buildDocumentStructureSummary(documentStructure)
    }

    const batchProcess = extractBatchProcessResult(payload)
    if (batchProcess) {
      return buildBatchProcessSummary(batchProcess)
    }

    const diagnostics = extractMediaDiagnostics(payload)
    if (diagnostics) {
      return buildMediaProbeSummary(toolCall, diagnostics)
    }

    const transcodeResult = extractMediaTranscodeResult(payload)
    if (transcodeResult) {
      return buildCompatibleCopySummary(transcodeResult)
    }

    return buildResultSummary(toolCall)
  }

  const usageSummary = formatResourceUsageSummary(pickPrimaryResourceUsage(resourceSnapshot.usages))
  if (usageSummary) {
    return truncateInlineText(`资源索引 · ${usageSummary}`, 72)
  }

  const relativePath = normalizeInlineText(resourceSnapshot.resource.relativePath)
  if (relativePath) {
    return truncateInlineText(`资源索引 · ${relativePath}`, 72)
  }

  return '资源索引已更新'
}

function buildStructuredResultDetail(
  toolCall: ToolCall,
  payload: Record<string, unknown> | null,
) {
  const resourceSnapshot = extractResourceIndexSnapshot(payload)
  if (!resourceSnapshot) {
    const compatibilityWorkflow = extractMediaCompatibilityWorkflowResult(payload)
    if (compatibilityWorkflow) {
      return buildMediaCompatibilityWorkflowDetail(compatibilityWorkflow)
    }

    const textExtraction = extractTextExtractionResult(payload)
    if (textExtraction) {
      return buildTextExtractionDetail(textExtraction)
    }

    const keyframeExtraction = extractKeyframeExtractionResult(payload)
    if (keyframeExtraction) {
      return buildKeyframeExtractionDetail(keyframeExtraction)
    }

    const documentStructure = extractDocumentStructureResult(payload)
    if (documentStructure) {
      return buildDocumentStructureDetail(documentStructure)
    }

    const batchProcess = extractBatchProcessResult(payload)
    if (batchProcess) {
      return buildBatchProcessDetail(batchProcess)
    }

    const diagnostics = extractMediaDiagnostics(payload)
    if (diagnostics) {
      return buildMediaProbeDetail(toolCall, diagnostics)
    }

    const transcodeResult = extractMediaTranscodeResult(payload)
    if (transcodeResult) {
      return buildCompatibleCopyDetail(toolCall, transcodeResult)
    }

    return buildResultDetail(toolCall)
  }

  const details: string[] = []
  const relativePath = normalizeInlineText(resourceSnapshot.resource.relativePath)
  const usageSummary = formatResourceUsageSummary(pickPrimaryResourceUsage(resourceSnapshot.usages))

  if (relativePath) {
    details.push(`文件 ${relativePath}`)
  }
  if (usageSummary) {
    details.push(`引用 ${usageSummary}`)
  }
  if (resourceSnapshot.usages.length > 1) {
    details.push(`${resourceSnapshot.usages.length} 个引用`)
  }
  if (resourceSnapshot.derivedArtifacts.length > 0) {
    details.push(`${resourceSnapshot.derivedArtifacts.length} 个派生物`)
  }
  if (resourceSnapshot.extractionJobs.length > 0) {
    details.push(`${resourceSnapshot.extractionJobs.length} 个任务`)
  }

  if (details.length === 0) {
    return '资源索引没有返回更多结果内容。'
  }

  return truncateInlineText(details.join(' · '), 240)
}

function buildResultSummary(toolCall: ToolCall) {
  if (toolCall.status === 'failed') {
    const firstLine = (toolCall.result ?? '').split('\n')[0]?.trim()
    return firstLine || '工具执行失败'
  }

  const result = toolCall.result?.trim() ?? ''
  if (!result) {
    return '工具已完成'
  }

  const firstLine = result.split('\n')[0]?.trim() ?? ''
  if (firstLine.length > 72) {
    return `${firstLine.slice(0, 69)}...`
  }
  return firstLine || '工具已完成'
}

function buildResultDetail(toolCall: ToolCall) {
  const result = toolCall.result?.trim()
  if (!result) {
    return toolCall.status === 'failed' ? '没有返回错误详情。' : '没有返回更多结果内容。'
  }

  return result.length > 240 ? `${result.slice(0, 237)}...` : result
}

function buildSourceLabel(message: ChatMessage) {
  const labels = [
    message.agentName?.trim(),
    message.modelLabel?.trim(),
    message.providerLabel?.trim(),
    message.modelId?.trim(),
  ].filter((value): value is string => Boolean(value))

  if (labels.length === 0) {
    return 'assistant'
  }

  return [...new Set(labels)].slice(0, 2).join(' · ')
}

export function formatCapabilityLayer(layer: CapabilityLayer) {
  if (layer === 'active') {
    return 'Layer 1 Active'
  }
  return 'Layer 2 Available'
}

export function formatCapabilityState(state: CapabilityState) {
  if (state === 'active') {
    return '已激活'
  }
  if (state === 'blocked') {
    return '策略阻断'
  }
  return '目录可见'
}

export interface CapabilityFailureGuidance {
  capabilityLayer: CapabilityLayer
  capabilityState: CapabilityState
  summary: string
  nextStep: string
}

function looksLikeCapabilityFailure(result: string) {
  const normalized = result.trim().toLowerCase()
  if (!normalized) {
    return false
  }

  return [
    'unknown tool',
    'unsupported tool',
    'tool not found',
    'no such tool',
    'not enabled',
    'not available',
    'not allowed',
    'disallowed',
    'allowed tools',
    'not in allowed tools',
    'tool unavailable',
  ].some((pattern) => normalized.includes(pattern))
}

export function deriveCapabilityFailureGuidance(input: {
  toolName: string
  status: ToolCall['status']
  result?: string
}): CapabilityFailureGuidance | null {
  if (input.status !== 'failed') {
    return null
  }

  const result = input.result?.trim() ?? ''
  if (!looksLikeCapabilityFailure(result)) {
    return null
  }

  const normalizedResult = result.toLowerCase()
  if (normalizedResult.includes('not allowed') || normalizedResult.includes('disallowed')) {
    return {
      capabilityLayer: 'available',
      capabilityState: 'blocked',
      summary: `${formatToolDisplayName(input.toolName)} 被运行策略阻止`,
      nextStep: '请调整目标，或改用当前策略允许的工具继续',
    }
  }

  return {
    capabilityLayer: 'available',
    capabilityState: 'catalog',
    summary: `${formatToolDisplayName(input.toolName)} 当前未进入会话工具面`,
    nextStep: '请为会话选择包含该工具的执行 Profile，或改用当前可用工具继续',
  }
}

function resolveToolResultPayload(
  toolCall: ToolCall,
  cache?: ToolResultPayloadCache,
) {
  if (cache?.has(toolCall)) {
    return cache.get(toolCall) ?? null
  }
  const payload = safeParseObject(toolCall.result)
  cache?.set(toolCall, payload)
  return payload
}

function buildResultTags(
  toolCall: ToolCall,
  payload: Record<string, unknown> | null,
) {
  const tags: string[] = []
  const resourceSnapshot = extractResourceIndexSnapshot(payload)
  const diagnostics = extractMediaDiagnostics(payload)
  const transcodeResult = extractMediaTranscodeResult(payload)
  const compatibilityWorkflow = extractMediaCompatibilityWorkflowResult(payload)
  const textExtraction = extractTextExtractionResult(payload)
  const keyframeExtraction = extractKeyframeExtractionResult(payload)
  const documentStructure = extractDocumentStructureResult(payload)
  const batchProcess = extractBatchProcessResult(payload)
  const providerName = toolCall.executionProvenance === 'provider_observed'
    ? normalizeInlineText(toolCall.providerName)?.slice(0, 128)
    : undefined

  if (toolCall.executionProvenance === 'provider_observed') {
    tags.push('provider_observed')
    if (providerName) {
      tags.push(`provider:${providerName}`)
    }
  }

  if (isRuntimeHostToolName(toolCall.name)) {
    tags.push('runtime')
  }
  if (toolCall.status === 'failed') {
    tags.push('error')
  }
  if (toolCall.name.includes('edit') || toolCall.name.includes('write') || toolCall.name.includes('commit')) {
    tags.push('write')
  }
  if (toolCall.name.includes('read') || toolCall.name.includes('index') || toolCall.name.includes('nav')) {
    tags.push('read')
  }
  if (resourceSnapshot) {
    tags.push('resource')
    if (resourceSnapshot.resource.kind) {
      tags.push(resourceSnapshot.resource.kind)
    }
  }
  if (diagnostics) {
    tags.push('media')
    if (diagnostics.video) {
      tags.push('video')
    }
    if (diagnostics.audio) {
      tags.push('audio')
    }
  }
  if (transcodeResult) {
    tags.push('media')
    tags.push('transcode')
  }
  if (compatibilityWorkflow) {
    tags.push('media')
    tags.push('compatibility')
    if (compatibilityWorkflow.actionTaken === 'created-compatible-copy') {
      tags.push('transcode')
    }
  }
  if (textExtraction) {
    if (textExtraction.kind === 'transcript') {
      tags.push('media')
    }
    tags.push(textExtraction.kind === 'transcript' ? 'transcript' : 'ocr')
  }
  if (keyframeExtraction) {
    tags.push('media')
    tags.push('video')
    tags.push('keyframes')
  }
  if (documentStructure) {
    tags.push('document-structure')
    if (typeof documentStructure.slideCount === 'number') {
      tags.push('presentation')
    }
    if (typeof documentStructure.pageCount === 'number') {
      tags.push('pdf')
    }
  }
  if (batchProcess) {
    tags.push('batch')
    tags.push(batchProcess.operation)
  }

  return [...new Set(tags)]
}

function normalizeProviderObservedToolCall(toolCall: ToolCall): {
  executionProvenance?: ToolCall['executionProvenance']
  providerName?: string
} {
  if (toolCall.executionProvenance !== 'provider_observed') {
    return {}
  }
  const providerName = normalizeInlineText(toolCall.providerName)?.slice(0, 128)
  return {
    executionProvenance: 'provider_observed',
    ...(providerName ? { providerName } : {}),
  }
}

function buildResultSessionObjectId(messageId: string, toolCall: ToolCall): string {
  if (toolCall.executionProvenance !== 'provider_observed') {
    return `${messageId}:${toolCall.id}`
  }
  const providerName = normalizeInlineText(toolCall.providerName)?.slice(0, 128) ?? 'unknown'
  return [
    messageId,
    'provider_observed',
    encodeURIComponent(providerName),
    encodeURIComponent(toolCall.id),
  ].join(':')
}

function isWriteLikeTool(toolName: string) {
  return (
    toolName.includes('edit') ||
    toolName.includes('write') ||
    toolName.includes('replace') ||
    toolName.includes('append')
  )
}

function isWriteLikeCommand(command: string) {
  return (
    command.includes('edit') ||
    command.includes('write') ||
    command.includes('replace') ||
    command.includes('append') ||
    command.includes('commit')
  )
}

function extractLineRange(payload: Record<string, unknown> | null) {
  const data = payload?.data && typeof payload.data === 'object'
    ? payload.data as Record<string, unknown>
    : null

  return {
    startLine: typeof data?.start_line === 'number' ? data.start_line : undefined,
    endLine: typeof data?.end_line === 'number' ? data.end_line : undefined,
  }
}

function extractResultPath(toolCall: ToolCall, payload: Record<string, unknown> | null) {
  const args = toolCall.arguments ?? {}
  const data = payload?.data && typeof payload.data === 'object'
    ? payload.data as Record<string, unknown>
    : null
  const resourceSnapshot = extractResourceIndexSnapshot(payload)
  const resource = resourceSnapshot?.resource
  const transcodeResult = extractMediaTranscodeResult(payload)
  const compatibilityWorkflow = extractMediaCompatibilityWorkflowResult(payload)
  const textExtraction = extractTextExtractionResult(payload)
  const keyframeExtraction = extractKeyframeExtractionResult(payload)
  const documentStructure = extractDocumentStructureResult(payload)
  const batchProcess = extractBatchProcessResult(payload)
  const firstBatchOutput = batchProcess?.items.find((item) => item.ok && item.outputRelativePath)?.outputRelativePath

  const candidates = [
    data?.path,
    keyframeExtraction?.outputRelativePath,
    keyframeExtraction?.outputAbsolutePath,
    documentStructure?.outputRelativePath,
    documentStructure?.outputAbsolutePath,
    documentStructure?.structuredOutputRelativePath,
    documentStructure?.structuredOutputAbsolutePath,
    firstBatchOutput,
    textExtraction?.outputRelativePath,
    textExtraction?.outputAbsolutePath,
    textExtraction?.searchablePdfRelativePath,
    textExtraction?.searchablePdfAbsolutePath,
    textExtraction?.sourcePath,
    compatibilityWorkflow?.compatibleCopy?.outputRelativePath,
    compatibilityWorkflow?.compatibleCopy?.outputAbsolutePath,
    compatibilityWorkflow?.sourcePath,
    transcodeResult?.outputRelativePath,
    transcodeResult?.outputAbsolutePath,
    resource?.relativePath,
    resource?.absolutePath,
    args.path,
    args.filePath,
    args.file_path,
    args.relativePath,
    args.relative_path,
  ]

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }

  return undefined
}

function buildResultPrimaryAction(
  toolCall: ToolCall,
  payload: Record<string, unknown> | null,
): SessionObjectAction | undefined {
  const path = extractResultPath(toolCall, payload)
  const lineRange = extractLineRange(payload)

  if (path) {
    if (toolCall.status === 'completed' && isWriteLikeTool(toolCall.name)) {
      return {
        kind: 'open_diff',
        label: '查看差异',
        path,
      }
    }

    return {
      kind: 'open_file',
      label: typeof lineRange.startLine === 'number' ? '打开定位' : '打开文件',
      path,
      ...(typeof lineRange.startLine === 'number' ? { startLine: lineRange.startLine } : {}),
      ...(typeof lineRange.endLine === 'number' ? { endLine: lineRange.endLine } : {}),
    }
  }

  if (isRuntimeHostToolName(toolCall.name)) {
    return {
      kind: 'open_runtime',
      label: '查看 Runtime',
    }
  }

  return undefined
}

function buildRuntimeSummary(event: RuntimeCommandEventSnapshot) {
  return [
    event.ok ? 'ok' : `error:${event.errorCode ?? 'unknown'}`,
    event.path ? event.path : null,
    typeof event.startLine === 'number'
      ? `L${event.startLine}${typeof event.endLine === 'number' && event.endLine !== event.startLine ? `-${event.endLine}` : ''}`
      : null,
    event.txnRef ? event.txnRef : null,
  ].filter((part): part is string => Boolean(part)).join(' · ')
}

function buildRuntimePrimaryAction(event: RuntimeCommandEventSnapshot): SessionObjectAction {
  if (event.path && isWriteLikeCommand(event.command)) {
    return {
      kind: 'open_diff',
      label: '查看差异',
      path: event.path,
    }
  }

  if (event.path) {
    return {
      kind: 'open_file',
      label: typeof event.startLine === 'number' ? '打开定位' : '打开文件',
      path: event.path,
      ...(typeof event.startLine === 'number' ? { startLine: event.startLine } : {}),
      ...(typeof event.endLine === 'number' ? { endLine: event.endLine } : {}),
    }
  }

  return {
    kind: 'open_runtime',
    label: '查看 Runtime',
  }
}

function isBackgroundRunCommandSummary(output: unknown) {
  const summary = safeParseObject(output)
  if (!summary || summary.toolName !== 'run_command') {
    return false
  }
  return summary.backgrounded === true
    || summary.taskStatus === 'backgrounded'
    || summary.status === 'backgrounded'
}

function extractRuntimeCapabilityPath(output: unknown): string | undefined {
  const payload = safeParseObject(output)
  const data = safeParseObject(payload?.data)
  const path = normalizeInlineText(data?.path) ?? normalizeInlineText(payload?.path)
  return path
}

function parseRuntimeCapabilityExecutionMeta(message: ChatMessage): {
  capabilityId?: string
  capabilityName: string
  capabilityKind?: string
  status?: string
  ok: boolean
  durationMs?: number
  error?: string
  output?: unknown
} | null {
  if (message.role !== 'system') {
    return null
  }

  const meta = safeParseObject(message.meta?.runtimeCapabilityExecution)
  const capabilityName = normalizeInlineText(meta?.capabilityName)
  if (!capabilityName || typeof meta?.ok !== 'boolean') {
    return null
  }

  return {
    capabilityId: normalizeInlineText(meta.capabilityId),
    capabilityName,
    capabilityKind: normalizeInlineText(meta.capabilityKind),
    status: normalizeInlineText(meta.status),
    ok: meta.ok,
    durationMs: typeof meta.durationMs === 'number' && Number.isFinite(meta.durationMs)
      ? meta.durationMs
      : undefined,
    error: normalizeInlineText(meta.error),
    output: meta.outputSummary ?? meta.output,
  }
}

function buildRuntimeCapabilitySummary(meta: NonNullable<ReturnType<typeof parseRuntimeCapabilityExecutionMeta>>) {
  return [
    meta.ok ? 'ok' : `error:${meta.status ?? 'unknown'}`,
    typeof meta.durationMs === 'number' ? `${meta.durationMs}ms` : null,
    meta.error,
  ].filter((part): part is string => Boolean(part)).join(' · ')
}

export function deriveRuntimeCapabilitySessionObjects(
  messages: ChatMessage[],
  limit = 8,
): RuntimeSessionObject[] {
  const runtimeObjects: RuntimeSessionObject[] = []

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    const meta = parseRuntimeCapabilityExecutionMeta(message)
    if (!meta) {
      continue
    }

    const path = extractRuntimeCapabilityPath(meta.output)
    const event: RuntimeCommandEventSnapshot = {
      id: message.id,
      recordedAt: message.timestamp,
      command: meta.capabilityName,
      ok: meta.ok,
      transportScope: 'main_process_shared',
      ...(path ? { path } : {}),
      ...(!meta.ok ? { errorCode: meta.status ?? 'failed' } : {}),
    }

    runtimeObjects.push({
      id: message.id,
      eventId: message.id,
      kind: 'runtime',
      command: meta.capabilityName,
      title: meta.capabilityName,
      timestamp: message.timestamp,
      summary: buildRuntimeCapabilitySummary(meta),
      tags: [
        'capability',
        meta.capabilityKind ?? 'runtime',
        meta.ok ? 'ok' : 'error',
      ],
      path,
      errorCode: meta.ok ? undefined : meta.status,
      ok: meta.ok,
      transportScope: 'main_process_shared',
      primaryAction: isBackgroundRunCommandSummary(meta.output) ? undefined : buildRuntimePrimaryAction(event),
    })

    if (runtimeObjects.length >= limit) {
      break
    }
  }

  return runtimeObjects
}

export function deriveResultSessionObjects(
  messages: ChatMessage[],
  limit = 6,
  toolResultPayloadCache?: ToolResultPayloadCache,
): ResultSessionObject[] {
  const results: ResultSessionObject[] = []

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'assistant' || !Array.isArray(message.toolCalls) || message.toolCalls.length === 0) {
      continue
    }

    for (let toolIndex = message.toolCalls.length - 1; toolIndex >= 0; toolIndex -= 1) {
      const toolCall = message.toolCalls[toolIndex]
      if (toolCall.status !== 'completed' && toolCall.status !== 'failed') {
        continue
      }

      const payload = resolveToolResultPayload(toolCall, toolResultPayloadCache)
      const primaryAction = buildResultPrimaryAction(toolCall, payload)
      const providerObservation = normalizeProviderObservedToolCall(toolCall)
      const capabilityGuidance = providerObservation.executionProvenance
        ? null
        : deriveCapabilityFailureGuidance({
            toolName: toolCall.name,
            status: toolCall.status,
            result: toolCall.result,
          })
      results.push({
        id: buildResultSessionObjectId(message.id, toolCall),
        kind: 'result',
        sourceMessageId: message.id,
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        title: formatToolDisplayName(toolCall.name),
        status: toolCall.status,
        timestamp: message.timestamp,
        sourceLabel: buildSourceLabel(message),
        summary: buildStructuredResultSummary(toolCall, payload),
        detail: buildStructuredResultDetail(toolCall, payload),
        path: primaryAction?.path,
        startLine: primaryAction?.startLine,
        endLine: primaryAction?.endLine,
        primaryAction,
        tags: buildResultTags(toolCall, payload),
        ...providerObservation,
        ...(capabilityGuidance
          ? {
              capabilityLayer: capabilityGuidance.capabilityLayer,
              capabilityState: capabilityGuidance.capabilityState,
              capabilitySummary: capabilityGuidance.summary,
              capabilityNextStep: capabilityGuidance.nextStep,
            }
          : {}),
      })

      if (results.length >= limit) {
        return results
      }
    }
  }

  return results
}

export function deriveRuntimeSessionObjects(
  commandEvents: RuntimeCommandEventSnapshot[],
  limit = 8,
): RuntimeSessionObject[] {
  return [...commandEvents]
    .sort((left, right) => right.recordedAt - left.recordedAt)
    .slice(0, limit)
    .map((event) => ({
      id: event.id,
      eventId: event.id,
      kind: 'runtime' as const,
      command: event.command,
      title: event.command,
      timestamp: event.recordedAt,
      summary: buildRuntimeSummary(event),
      tags: [
        event.transportScope === 'cli_stdio_isolated' ? 'isolated' : 'shared',
        event.ok ? 'ok' : 'error',
      ],
      path: event.path,
      startLine: event.startLine,
      endLine: event.endLine,
      txnRef: event.txnRef,
      errorCode: event.errorCode,
      ok: event.ok,
      transportScope: event.transportScope,
      primaryAction: buildRuntimePrimaryAction(event),
    }))
}

export function deriveSessionObjects(input: {
  messages: ChatMessage[]
  commandEvents: RuntimeCommandEventSnapshot[]
  toolResultPayloadCache?: ToolResultPayloadCache
  limits?: {
    results?: number
    runtime?: number
  }
}): SessionObject[] {
  const results = deriveResultSessionObjects(
    input.messages,
    input.limits?.results ?? 8,
    input.toolResultPayloadCache,
  )
  const runtimeLimit = input.limits?.runtime ?? 8
  const runtime = [
    ...deriveRuntimeSessionObjects(input.commandEvents, runtimeLimit),
    ...deriveRuntimeCapabilitySessionObjects(input.messages, runtimeLimit),
  ]
    .sort((left, right) => right.timestamp - left.timestamp)
    .slice(0, runtimeLimit)

  return [
    ...results,
    ...runtime,
  ].sort((left, right) => right.timestamp - left.timestamp)
}
