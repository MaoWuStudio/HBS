// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '../../chat/workbenchMessageProtocol'
import { readMcpDiagnosticState } from '../../extensions/mcp'
import { projectWebSourceUrl } from '../readback/webSourceUrl'
import type {
  RuntimeCapabilityAuditEvent,
} from '../runtimeCapabilityExecution'
import {
  parseRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '../recoveryPolicy'
import {
  isRuntimeEventDraft,
  type RuntimeEventDraft,
} from '../runtimeEventEnvelope'
import type { RuntimeCapabilityExecutionBridgePayload } from './runtimeCapabilityExecutionBridgePayload'
import {
  projectReadbackDiffLinesForDisplay,
  redactSensitiveReadbackText,
} from '../readback/runtimeReadbackRedaction'
import type { WorkspaceTextDiffLine } from '../../workspace/workspaceTextDiff'
import {
  parseCommandExecutionSemanticPair,
  parseCommandExecutionSandboxDisplayLabels,
  type CommandExecutionSandboxDisplayLabels,
} from '../../commands/commandExecutionStatusProjection'
import type {
  CommandExecutionSemanticReasonCode,
  CommandExecutionSemanticStatus,
} from '../../commands/commandExecutionSemantics'
import { projectWindowsCommandSandboxSetupDiagnostics } from '../../commands/windowsCommandSandboxDiagnostics'
import {
  projectHbsCommandApprovalEvidence,
  type HbsCommandApprovalEvidence,
} from '../../permissions/commandApprovalEvidence'
import {
  RUNTIME_TRACE_SCHEMA_VERSION,
  type RuntimeExposedTool,
  type RuntimeTraceDecision,
  type RuntimeTraceEvent,
  type RuntimeTraceEventKind,
  type RuntimeTraceRef,
  type RuntimeTraceSeverity,
  type RuntimeTraceSnapshot,
} from '../runtimeTrace'

const runtimeTraceSnapshotsCache = new WeakMap<ChatMessage[], RuntimeTraceSnapshot[]>()
type RuntimeCapabilityTraceTimestamp = RuntimeCapabilityExecutionBridgePayload['timestamp']

export interface RuntimeCapabilityExecutionTracePayload {
  sessionId?: RuntimeCapabilityExecutionBridgePayload['sessionId']
  capability_id: RuntimeCapabilityExecutionBridgePayload['capability_id']
  capability_name: RuntimeCapabilityExecutionBridgePayload['capability_name']
  capability_kind?: RuntimeCapabilityExecutionBridgePayload['capability_kind'] | string
  status: RuntimeCapabilityExecutionBridgePayload['status'] | string
  ok: RuntimeCapabilityExecutionBridgePayload['ok']
  duration_ms?: RuntimeCapabilityExecutionBridgePayload['duration_ms']
  error?: RuntimeCapabilityExecutionBridgePayload['error']
  audit_events?: RuntimeCapabilityExecutionBridgePayload['audit_events']
  output?: RuntimeCapabilityExecutionBridgePayload['output']
  recoveryPolicy?: RuntimeRecoveryPolicy
  recovery_policy?: RuntimeCapabilityExecutionBridgePayload['recovery_policy']
  runtime_event_draft?: RuntimeCapabilityExecutionBridgePayload['runtime_event_draft']
  approval_evidence?: RuntimeCapabilityExecutionBridgePayload['approval_evidence']
  timestamp?: RuntimeCapabilityTraceTimestamp
  risk?: RuntimeCapabilityExecutionBridgePayload['risk']
  source_ref?: RuntimeCapabilityExecutionBridgePayload['source_ref']
  dispatch?: RuntimeCapabilityExecutionBridgePayload['dispatch']
  arg_keys?: RuntimeCapabilityExecutionBridgePayload['arg_keys']
  display_input?: RuntimeCapabilityExecutionBridgePayload['display_input']
  input_refs?: RuntimeTraceRef[]
  provider_tool_call_ref?: RuntimeCapabilityExecutionBridgePayload['provider_tool_call_ref']
}

export interface RuntimeCapabilityFailureDiagnostic {
  code: string
  title: string
  detail?: string
  suggestion?: string
  severity: 'warning' | 'error'
}

export interface RuntimeCommandTaskTraceSummary {
  toolName: 'run_command'
  ok?: boolean
  taskId?: string
  taskStatus?: string
  status?: string
  reasonCode?: string
  windowsErrorCode?: number
  setupIssueCodes?: readonly string[]
  backgrounded?: boolean
  durationMs?: number
  outputBytes?: number
  outputLines?: number
  exitCode?: number | null
  signal?: string | null
  foregroundTimeoutMs?: number
  timeoutMs?: number
  stallWatchdogMs?: number
  maxOutputBytes?: number
  message?: string
  targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
  targetProcessFinalStateKnown?: boolean
  semanticStatus?: CommandExecutionSemanticStatus
  semanticReasonCode?: CommandExecutionSemanticReasonCode
  sandboxDisplayLabels?: CommandExecutionSandboxDisplayLabels
  approvalEvidence?: Readonly<HbsCommandApprovalEvidence>
}

function safeIdPart(value: string) {
  return value.replace(/[^a-zA-Z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '') || 'capability'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function toIsoTimestamp(value?: RuntimeCapabilityTraceTimestamp) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString()
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString()
    }
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString()
  }
  return new Date().toISOString()
}

function readFirstString(values: unknown[]) {
  return values.find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim()
}

function readString(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function readBoundedDisplayString(value: unknown, maxChars = 4_000): string | undefined {
  const text = readString(value)
  if (!text) return undefined
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
}

function readSafeWebFetchUrl(value: unknown): string | undefined {
  return projectWebSourceUrl(readString(value))
}

function readFiniteNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readBoolean(value: unknown) {
  return typeof value === 'boolean' ? value : undefined
}

function readStringEnum<T extends readonly string[]>(value: unknown, allowed: T): T[number] | undefined {
  if (typeof value !== 'string') return undefined
  return allowed.includes(value) ? value as T[number] : undefined
}

function readNullableString(value: unknown) {
  return typeof value === 'string' ? value : value === null ? null : undefined
}

function readSafeReasonCode(value: unknown) {
  return typeof value === 'string' && /^[a-z0-9_:-]{1,96}$/i.test(value) ? value : undefined
}

function readOutputStatus(output: unknown) {
  return isRecord(output) && typeof output.status === 'string' && output.status.trim()
    ? output.status.trim()
    : undefined
}

function readOutputError(output: unknown) {
  if (!isRecord(output)) {
    return undefined
  }
  const directError = typeof output.error === 'string' ? output.error : undefined
  const errors = Array.isArray(output.errors) ? output.errors : []
  const firstError = readFirstString(errors)
  if (firstError) return firstError
  if (directError?.trim()) return directError.trim()
  if (typeof output.stderr === 'string' && output.stderr.trim()) return output.stderr.trim().slice(-800)
  return undefined
}

function normalizedFailureText(payload: RuntimeCapabilityExecutionTracePayload) {
  return [
    payload.status,
    payload.error,
    readOutputStatus(payload.output),
    readOutputError(payload.output),
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0).join('\n').toLowerCase()
}

function readPayloadRecoveryPolicy(payload: RuntimeCapabilityExecutionTracePayload): RuntimeRecoveryPolicy | null {
  return parseRuntimeRecoveryPolicy(payload.recoveryPolicy)
    ?? parseRuntimeRecoveryPolicy(payload.recovery_policy)
    ?? null
}

export function describeRuntimeCapabilityFailure(
  payload: RuntimeCapabilityExecutionTracePayload,
): RuntimeCapabilityFailureDiagnostic | undefined {
  if (payload.ok && payload.status === 'completed') {
    return undefined
  }

  const recoveryPolicy = readPayloadRecoveryPolicy(payload)
  if (recoveryPolicy) {
    return {
      code: recoveryPolicy.code,
      title: recoveryPolicy.ui.title,
      detail: recoveryPolicy.ui.summary,
      suggestion: recoveryPolicy.ui.nextStep ?? recoveryPolicy.modelInstruction,
      severity: recoveryPolicy.severity === 'info' || recoveryPolicy.severity === 'warning'
        ? 'warning'
        : 'error',
    }
  }

  const outputStatus = readOutputStatus(payload.output)
  const detail = payload.error?.trim() || readOutputError(payload.output)
  const text = normalizedFailureText(payload)

  if (outputStatus === 'timeout' || /\btimeout\b|timed out|超时/.test(text)) {
    return {
      code: 'mcp_timeout',
      title: 'MCP 工具调用超时',
      detail: detail ?? 'MCP server 没有在本次超时预算内返回工具结果。',
      suggestion: '可以缩小工具参数范围、检查 server 日志，或重启该 MCP server 后再试。',
      severity: 'error',
    }
  }

  if (outputStatus === 'startup_failed' || /spawn|start|启动失败|not found|enoent/.test(text)) {
    return {
      code: 'mcp_startup_failed',
      title: 'MCP server 启动失败',
      detail: detail ?? 'Runtime 没能启动 MCP server 进程。',
      suggestion: '检查 server.json 的 command、args、cwd 和本机依赖是否可用。',
      severity: 'error',
    }
  }

  if (outputStatus === 'initialize_failed' || /initialize|initializ|初始化/.test(text)) {
    return {
      code: 'mcp_initialize_failed',
      title: 'MCP server 初始化失败',
      detail: detail ?? 'server 进程启动了，但没有按 MCP 协议完成 initialize。',
      suggestion: '查看 stderr/stdout 日志，确认该进程是 stdio MCP server，且启动参数正确。',
      severity: 'error',
    }
  }

  if (/method not found|-32601/.test(text)) {
    return {
      code: 'mcp_method_not_found',
      title: 'MCP 方法不支持',
      detail: detail ?? '该 server 没有实现 Runtime 请求的方法。',
      suggestion: '如果是 resources/list 或 prompts/list 警告通常可忽略；工具调用失败时请确认 tools/list 中确有该工具。',
      severity: 'warning',
    }
  }

  if (/outside the current workspace|allowed directories|permission denied|access denied|越权|权限/.test(text)) {
    return {
      code: 'path_denied',
      title: '路径或访问范围被拒绝',
      detail: detail ?? '工具请求的路径不在当前允许范围内。',
      suggestion: '改用工作区内路径，或在 MCP server 配置中明确加入需要访问的目录。',
      severity: 'warning',
    }
  }

  if (outputStatus === 'tool_call_failed' || payload.status === 'failed') {
    return {
      code: 'tool_call_failed',
      title: payload.capability_kind === 'mcp.tool' ? 'MCP 工具执行失败' : 'Runtime 能力执行失败',
      detail: detail ?? '工具返回失败状态。',
      suggestion: '检查工具参数、server 日志和 Runtime trace；模型应基于失败结果继续说明，而不是声称成功。',
      severity: 'error',
    }
  }

  if (outputStatus === 'not_configured') {
    return {
      code: 'not_configured',
      title: 'MCP server 配置不完整',
      detail: detail ?? 'server 缺少可执行命令或必要配置。',
      suggestion: '补齐 transport、command、args 等配置后再运行。',
      severity: 'warning',
    }
  }

  if (outputStatus === 'unsupported' || payload.status === 'unsupported') {
    return {
      code: 'unsupported',
      title: '当前 Runtime 不支持该能力',
      detail: detail ?? '该能力没有可用 dispatcher。',
      suggestion: '确认能力是否已挂载并被当前 Runtime dispatcher 支持。',
      severity: 'warning',
    }
  }

  if (!payload.ok) {
    return {
      code: 'runtime_failed',
      title: 'Runtime 调用失败',
      detail: detail ?? `能力返回状态：${payload.status}`,
      suggestion: '查看 Runtime trace 中的 audit 事件和 server 日志定位原因。',
      severity: 'error',
    }
  }

  return undefined
}

export function summarizeRuntimeCapabilityOutput(output: unknown) {
  if (!isRecord(output)) {
    return undefined
  }
  const commandSummary = summarizeRuntimeCommandOutput(output)
  if (commandSummary) {
    return commandSummary
  }
  const nestedMcp = isRecord(output.data) ? output.data : undefined
  const mcpData = nestedMcp && typeof nestedMcp.serverId === 'string' && readMcpDiagnosticState(nestedMcp.diagnostic) ? nestedMcp : output
  if (typeof mcpData.serverId === 'string') {
    const content = Array.isArray(mcpData.content) ? mcpData.content : []
    const errors = Array.isArray(mcpData.errors) ? mcpData.errors : []
    const diagnostic = readMcpDiagnosticState(mcpData.diagnostic)
    return {
      ...(typeof mcpData.ok === 'boolean' ? { ok: mcpData.ok } : {}),
      ...(typeof mcpData.toolName === 'string' ? { toolName: mcpData.toolName } : {}),
      serverId: mcpData.serverId,
      ...(typeof mcpData.status === 'string' ? { status: mcpData.status } : {}),
      ...(typeof mcpData.isError === 'boolean' ? { isError: mcpData.isError } : {}),
      ...(diagnostic ? { mcpDiagnostic: diagnostic } : {}),
      contentItems: content.length,
      ...(errors.length > 0 ? {
        errors: errors.length,
        firstError: readFirstString(errors),
      } : {}),
    }
  }
  const data = isRecord(output.data) ? output.data : null
  const toolName = typeof output.toolName === 'string' ? output.toolName : undefined
  const ok = typeof output.ok === 'boolean' ? output.ok : undefined
  // 互动澄清：只透出状态 + 计数（零自由文本泄露），供时序工具链短行展示。
  if (toolName === 'ask_user_question' && data) {
    return {
      ...(typeof ok === 'boolean' ? { ok } : {}),
      toolName,
      ...(typeof data.status === 'string' ? { clarificationStatus: data.status } : {}),
      ...(typeof data.questionCount === 'number' ? { clarificationQuestionCount: data.questionCount } : {}),
      ...(typeof data.answeredCount === 'number' ? { clarificationAnsweredCount: data.answeredCount } : {}),
    }
  }
  const rawPath = typeof data?.path === 'string'
    ? data.path
    : typeof output.path === 'string'
      ? output.path
      : undefined
  const path = safeRelativeDisplayPath(rawPath)
  const matches = Array.isArray(data?.matches) ? data.matches.length : undefined
  const entries = Array.isArray(data?.entries) ? data.entries.length : undefined
  const contentLength = typeof data?.content === 'string' ? data.content.length : undefined
  return {
    ...(typeof ok === 'boolean' ? { ok } : {}),
    ...(toolName ? { toolName } : {}),
    ...(path ? { path } : {}),
    ...(typeof matches === 'number' ? { matches } : {}),
    ...(typeof entries === 'number' ? { entries } : {}),
    ...(typeof contentLength === 'number' ? { contentLength } : {}),
    ...readWorkspaceDisplayFields(data, toolName),
  }
}

/**
 * 判断字符串是否像绝对路径（盘符 / UNC / 以 / 开头）。
 * 短行展示层只允许出现工作区相对路径，绝对路径一律拦截，避免泄露 absolute workspacePath。
 */
function isLikelyAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
}

function safeRelativeDisplayPath(value: unknown): string | undefined {
  const text = readString(value)
  return text && !isLikelyAbsolutePath(text) ? text : undefined
}

/**
 * 从 file_write/file_edit/file_move/file_rename/file_delete 的安全 readback 摘要里
 * 提取「可在聊天短行展示」的字段：operation/effect、相对路径、替换次数、回收站可恢复标记、
 * 验证模板 id、以及只读命令的命令字符串。全部为相对路径/低风险字段，不含 candidate/evidence/recoveryId。
 */
function readWorkspaceDisplayFields(
  data: Record<string, unknown> | null,
  toolName: string | undefined,
): Record<string, unknown> {
  if (!data) {
    return {}
  }
  const out: Record<string, unknown> = {}
  const summary = [data.renameSummary, data.moveSummary, data.deleteSummary, data.writeSummary]
    .find(isRecord) as Record<string, unknown> | undefined

  const operation = readString(summary?.operation) ?? readString(data.operation)
  if (operation) out.operation = operation
  const effect = readString(summary?.effect)
  if (effect) out.effect = effect

  const sourceFile = safeRelativeDisplayPath(summary?.sourceFile) ?? safeRelativeDisplayPath(data.sourcePath)
  if (sourceFile) out.sourceFile = sourceFile
  const destinationFile = safeRelativeDisplayPath(summary?.destinationFile) ?? safeRelativeDisplayPath(data.destinationPath)
  if (destinationFile) out.destinationFile = destinationFile
  const workspaceFile = safeRelativeDisplayPath(summary?.workspaceFile)
  if (workspaceFile) out.workspaceFile = workspaceFile

  const change = isRecord(summary?.change) ? summary.change : null
  const replaced = readFiniteNumber(change?.replaced)
  if (replaced !== undefined) out.replaced = replaced
  const matchCount = readFiniteNumber(change?.matchCount)
  if (matchCount !== undefined) out.matchCount = matchCount

  const readback = isRecord(summary?.readback) ? summary.readback : null
  const recoveryAvailable = readBoolean(readback?.recoveryAvailable)
  if (recoveryAvailable !== undefined) out.recoveryAvailable = recoveryAvailable

  const templateId = readString(data.templateId)
  if (templateId) out.templateId = templateId
  const status = readSafeReasonCode(data.status)
  if (status) out.status = status
  const reasonCode = readSafeReasonCode(data.reasonCode)
  if (reasonCode) out.reasonCode = reasonCode
  const commandExecution = isRecord(data.commandExecution) ? data.commandExecution : null
  const semanticPair = parseCommandExecutionSemanticPair(commandExecution)
  if (semanticPair) Object.assign(out, semanticPair)
  const sandboxDisplayLabels = parseCommandExecutionSandboxDisplayLabels(
    commandExecution?.sandboxDisplayLabels,
  )
  if (sandboxDisplayLabels) out.sandboxDisplayLabels = sandboxDisplayLabels

  // 只读命令的命令字符串是安全可展示的（已通过只读策略白名单）；run_command 等受管命令绝不透出。
  if (toolName === 'run_read_only_command') {
    const command = readString(data.command)
    if (command) out.command = command
  }
  if (toolName === 'run_read_only_command' || toolName === 'run_verification_command') {
    const stdoutPreview = readBoundedDisplayString(data.stdoutPreview)
    const stderrPreview = readBoundedDisplayString(data.stderrPreview)
    const outputTailPreview = readBoundedDisplayString(data.outputTailPreview)
    if (stdoutPreview) out.stdoutPreview = stdoutPreview
    if (stderrPreview) out.stderrPreview = stderrPreview
    if (outputTailPreview) out.outputTailPreview = outputTailPreview
  }
  if (toolName === 'web_fetch') {
    const finalUrl = readSafeWebFetchUrl(data.finalUrl)
    const url = readSafeWebFetchUrl(data.url)
    const title = readString(data.title)
    const statusCode = readFiniteNumber(data.statusCode)
    const bytes = readFiniteNumber(data.bytes)
    const truncated = readBoolean(data.truncated)
    const diagnostics = isRecord(data.diagnostics) ? data.diagnostics : null
    const proxyDiscoveryStatus = readStringEnum(
      diagnostics?.proxyDiscoveryStatus,
      ['proxy', 'direct', 'unknown', 'failed', 'not_run'] as const,
    )
    if (finalUrl) out.finalUrl = finalUrl
    else if (url) out.url = url
    if (title) out.title = title
    if (statusCode !== undefined) out.statusCode = statusCode
    if (bytes !== undefined) out.bytes = bytes
    if (truncated !== undefined) out.truncated = truncated
    if (proxyDiscoveryStatus) out.proxyDiscoveryStatus = proxyDiscoveryStatus
  }
  if (toolName === 'web_search') {
    const provider = isRecord(data.provider) ? data.provider : null
    const providerId = readString(provider?.providerId)
    const resultCount = readFiniteNumber(data.resultCount)
    if (providerId) out.providerId = providerId
    if (resultCount !== undefined) out.resultCount = resultCount
    if (Array.isArray(data.results)) {
      out.results = data.results.map((entry) => {
        const result = isRecord(entry) ? entry : {}
        const safeResult: Record<string, unknown> = {}
        const title = readString(result.title)
        const url = readSafeWebFetchUrl(result.url)
        const sourceId = readString(result.sourceId)
        const snippet = readString(result.snippet)
        const providerRank = readFiniteNumber(result.providerRank)
        if (title) safeResult.title = title
        if (url) safeResult.url = url
        if (sourceId) safeResult.sourceId = sourceId
        if (snippet) safeResult.snippet = snippet
        if (providerRank !== undefined) safeResult.providerRank = providerRank
        return safeResult
      }).filter((entry) => Object.keys(entry).length > 0)
    }
  }
  return out
}

/**
 * 冻结的文件内容 / diff——只供「聊天展示投影」（chain item / 系统消息 outputSummary），
 * 在用户展开时由前端渲染，用于忠实回放那次调用。
 *
 * 刻意不进 summarizeRuntimeCapabilityOutput：那个函数同时喂给 runtimeTraceSnapshot（持久化的 trace 留痕），
 * trace 快照必须保持不含 raw 文件内容。模型上下文也不经此路径（模型读文件时本就已拿到内容）。
 */
export function extractFrozenDisplayFields(output: unknown): Record<string, unknown> {
  if (!isRecord(output)) {
    return {}
  }
  const data = isRecord(output.data) ? output.data : null
  const toolName = readString(output.toolName)
  if (!data) {
    return {}
  }
  const out: Record<string, unknown> = {}
  const writeSummary = isRecord(data.writeSummary) ? data.writeSummary : null
  const displayPath = readString(data.path) ?? readString(writeSummary?.workspaceFile)
  const content = readString(data.content)
  if (content) {
    const capped = content.length > RUNTIME_DETAIL_CONTENT_CAP ? content.slice(0, RUNTIME_DETAIL_CONTENT_CAP) : content
    const redaction = redactSensitiveReadbackText(capped, { path: displayPath })
    out.content = redaction.text
    if (redaction.redacted) {
      out.contentRedacted = true
    }
  }
  const editDiff = sanitizeFrozenEditDiff(data.editDiff, displayPath)
  if (editDiff) {
    out.editDiff = editDiff
  }
  const readback = isRecord(writeSummary?.readback) ? writeSummary.readback : null
  const readbackStatus = readSafeReasonCode(readback?.status)
  if (readbackStatus) {
    out.readbackStatus = readbackStatus
  }
  if (toolName === 'list_files' && Array.isArray(data.entries)) {
    const entries = data.entries
      .map((entry) => safeRelativeDisplayPath(entry))
      .filter((entry): entry is string => Boolean(entry))
      .slice(0, RUNTIME_DETAIL_LIST_ENTRY_CAP)
    out.listEntries = entries
    if (data.entries.length > entries.length || readBoolean(data.limited) === true) {
      out.listEntriesTruncated = true
    }
  }
  if (toolName === 'run_command') {
    for (const key of ['stdoutPreview', 'stderrPreview', 'outputTailPreview'] as const) {
      const value = readBoundedDisplayString(data[key], RUNTIME_DETAIL_CONTENT_CAP)
      if (!value) continue
      const redaction = redactSensitiveReadbackText(value, { path: displayPath })
      out[key] = redaction.text
      if (redaction.redacted) out[`${key}Redacted`] = true
    }
    for (const key of [
      'previewTruncated',
      'stdoutPreviewTruncated',
      'stderrPreviewTruncated',
      'outputTailPreviewTruncated',
      'localEvidenceTruncated',
      'outputTruncated',
    ] as const) {
      const value = readBoolean(data[key])
      if (value !== undefined) out[key] = value
    }
  }
  return out
}

const RUNTIME_DETAIL_CONTENT_CAP = 16000
const RUNTIME_DETAIL_DIFF_LINE_CAP = 500
const RUNTIME_DETAIL_LIST_ENTRY_CAP = 80

/**
 * 校验并裁剪冻结 diff，只保留安全的行级结构，随后投影成变更 hunk：
 * 远离变更的 context 折叠掉（不整文件铺开），保留行按敏感规则脱敏。
 */
function sanitizeFrozenEditDiff(value: unknown, displayPath: string | undefined): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  if (value.tooLarge === true) {
    return { tooLarge: true }
  }
  if (!Array.isArray(value.lines)) {
    return undefined
  }
  const lines = value.lines
    .filter(isRecord)
    .slice(0, RUNTIME_DETAIL_DIFF_LINE_CAP)
    .map((line) => {
      const type = readString(line.type)
      const out: WorkspaceTextDiffLine = {
        id: readString(line.id) ?? '',
        type: type === 'add' || type === 'remove' ? type : 'context',
        content: typeof line.content === 'string' ? line.content : '',
      }
      const oldLineNumber = readFiniteNumber(line.oldLineNumber)
      if (oldLineNumber !== undefined) out.oldLineNumber = oldLineNumber
      const newLineNumber = readFiniteNumber(line.newLineNumber)
      if (newLineNumber !== undefined) out.newLineNumber = newLineNumber
      return out
    })
  const projected = projectReadbackDiffLinesForDisplay(lines, { path: displayPath })
  return {
    lines: projected.lines,
    additions: readFiniteNumber(value.additions) ?? 0,
    deletions: readFiniteNumber(value.deletions) ?? 0,
    truncated: readBoolean(value.truncated) === true || value.lines.length > RUNTIME_DETAIL_DIFF_LINE_CAP,
    ...(projected.redacted || value.redacted === true ? { redacted: true } : {}),
  }
}

function summarizeRuntimeCommandOutput(output: Record<string, unknown>): RuntimeCommandTaskTraceSummary | undefined {
  if (output.toolName !== 'run_command') {
    return undefined
  }
  const data = isRecord(output.data) ? output.data : output
  const taskStatus = readString(data.status)
  const backgrounded = readBoolean(data.backgrounded) ?? taskStatus === 'backgrounded'
  const taskId = readString(data.taskId)
  const reasonCode = readSafeReasonCode(data.reasonCode)
  const setupDiagnostics = projectWindowsCommandSandboxSetupDiagnostics(data)
  const targetProcessSpawnState = data.targetProcessSpawnState === 'not_started'
    || data.targetProcessSpawnState === 'started'
    || data.targetProcessSpawnState === 'unknown'
    ? data.targetProcessSpawnState
    : undefined
  const targetProcessFinalStateKnown = readBoolean(data.targetProcessFinalStateKnown)
  const approvalEvidence = projectHbsCommandApprovalEvidence(data.approvalEvidence)
  const commandExecution = isRecord(data.commandExecution) ? data.commandExecution : null
  const semanticPair = parseCommandExecutionSemanticPair(commandExecution)
  const sandboxDisplayLabels = parseCommandExecutionSandboxDisplayLabels(
    commandExecution?.sandboxDisplayLabels,
  )
  if (!taskId && !taskStatus && backgrounded !== true) {
    return undefined
  }

  return {
    ...(typeof output.ok === 'boolean' ? { ok: output.ok } : {}),
    toolName: 'run_command',
    ...(taskId ? { taskId } : {}),
    ...(taskStatus ? { taskStatus, status: taskStatus } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...(setupDiagnostics ?? {}),
    ...(typeof backgrounded === 'boolean' ? { backgrounded } : {}),
    ...(readFiniteNumber(data.durationMs) !== undefined ? { durationMs: readFiniteNumber(data.durationMs) } : {}),
    ...(readFiniteNumber(data.outputBytes) !== undefined ? { outputBytes: readFiniteNumber(data.outputBytes) } : {}),
    ...(readFiniteNumber(data.outputLines) !== undefined ? { outputLines: readFiniteNumber(data.outputLines) } : {}),
    ...(data.exitCode === null || typeof data.exitCode === 'number' ? { exitCode: data.exitCode as number | null } : {}),
    ...(readNullableString(data.signal) !== undefined ? { signal: readNullableString(data.signal) } : {}),
    ...(readFiniteNumber(data.foregroundTimeoutMs) !== undefined ? { foregroundTimeoutMs: readFiniteNumber(data.foregroundTimeoutMs) } : {}),
    ...(readFiniteNumber(data.timeoutMs) !== undefined ? { timeoutMs: readFiniteNumber(data.timeoutMs) } : {}),
    ...(readFiniteNumber(data.stallWatchdogMs) !== undefined ? { stallWatchdogMs: readFiniteNumber(data.stallWatchdogMs) } : {}),
    ...(readFiniteNumber(data.maxOutputBytes) !== undefined ? { maxOutputBytes: readFiniteNumber(data.maxOutputBytes) } : {}),
    ...(!setupDiagnostics && readString(data.message) ? { message: readString(data.message) } : {}),
    ...(targetProcessSpawnState ? { targetProcessSpawnState } : {}),
    ...(targetProcessFinalStateKnown !== undefined ? { targetProcessFinalStateKnown } : {}),
    ...(semanticPair ?? {}),
    ...(sandboxDisplayLabels ? { sandboxDisplayLabels } : {}),
    ...(approvalEvidence ? { approvalEvidence } : {}),
  }
}

export function readRuntimeCommandTaskTraceSummary(value: unknown): RuntimeCommandTaskTraceSummary | null {
  const summary = isRecord(value) && value.toolName === 'run_command' && isRecord(value.data)
    ? summarizeRuntimeCommandOutput(value)
    : value
  if (!isRecord(summary)) {
    return null
  }
  const toolName = readString(summary.toolName)
  const taskId = readString(summary.taskId)
  const taskStatus = readString(summary.taskStatus) ?? readString(summary.status)
  const reasonCode = readSafeReasonCode(summary.reasonCode)
  const setupDiagnostics = projectWindowsCommandSandboxSetupDiagnostics(summary)
  const ok = readBoolean(summary.ok)
  const backgrounded = readBoolean(summary.backgrounded) ?? taskStatus === 'backgrounded'
  const targetProcessSpawnState = summary.targetProcessSpawnState === 'not_started'
    || summary.targetProcessSpawnState === 'started'
    || summary.targetProcessSpawnState === 'unknown'
    ? summary.targetProcessSpawnState
    : undefined
  const targetProcessFinalStateKnown = readBoolean(summary.targetProcessFinalStateKnown)
  const approvalEvidence = projectHbsCommandApprovalEvidence(summary.approvalEvidence)
  const semanticPair = parseCommandExecutionSemanticPair(summary)
  const sandboxDisplayLabels = parseCommandExecutionSandboxDisplayLabels(summary.sandboxDisplayLabels)
  if (toolName !== 'run_command' && !taskId && backgrounded !== true) {
    return null
  }
  return {
    toolName: 'run_command',
    ...(ok !== undefined ? { ok } : {}),
    ...(taskId ? { taskId } : {}),
    ...(taskStatus ? { taskStatus, status: taskStatus } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...(setupDiagnostics ?? {}),
    ...(typeof backgrounded === 'boolean' ? { backgrounded } : {}),
    ...(readFiniteNumber(summary.durationMs) !== undefined ? { durationMs: readFiniteNumber(summary.durationMs) } : {}),
    ...(readFiniteNumber(summary.outputBytes) !== undefined ? { outputBytes: readFiniteNumber(summary.outputBytes) } : {}),
    ...(readFiniteNumber(summary.outputLines) !== undefined ? { outputLines: readFiniteNumber(summary.outputLines) } : {}),
    ...(summary.exitCode === null || typeof summary.exitCode === 'number' ? { exitCode: summary.exitCode as number | null } : {}),
    ...(readNullableString(summary.signal) !== undefined ? { signal: readNullableString(summary.signal) } : {}),
    ...(readFiniteNumber(summary.foregroundTimeoutMs) !== undefined ? { foregroundTimeoutMs: readFiniteNumber(summary.foregroundTimeoutMs) } : {}),
    ...(readFiniteNumber(summary.timeoutMs) !== undefined ? { timeoutMs: readFiniteNumber(summary.timeoutMs) } : {}),
    ...(readFiniteNumber(summary.stallWatchdogMs) !== undefined ? { stallWatchdogMs: readFiniteNumber(summary.stallWatchdogMs) } : {}),
    ...(readFiniteNumber(summary.maxOutputBytes) !== undefined ? { maxOutputBytes: readFiniteNumber(summary.maxOutputBytes) } : {}),
    ...(!setupDiagnostics && readString(summary.message) ? { message: readString(summary.message) } : {}),
    ...(targetProcessSpawnState ? { targetProcessSpawnState } : {}),
    ...(targetProcessFinalStateKnown !== undefined ? { targetProcessFinalStateKnown } : {}),
    ...(semanticPair ?? {}),
    ...(sandboxDisplayLabels ? { sandboxDisplayLabels } : {}),
    ...(approvalEvidence ? { approvalEvidence } : {}),
  }
}

function auditPhaseToTraceKind(phase: RuntimeCapabilityAuditEvent['phase']): RuntimeTraceEventKind {
  if (phase === 'gate.blocked') return 'tool.call_blocked'
  if (phase === 'tool.completed' || phase === 'tool.failed') return 'tool.call_completed'
  return 'tool.call_requested'
}

function auditPhaseToDecision(
  phase: RuntimeCapabilityAuditEvent['phase'],
  ok: boolean,
): RuntimeTraceDecision {
  if (phase === 'gate.blocked') return 'blocked'
  if (phase === 'tool.completed') return ok ? 'applied' : 'failed'
  if (phase === 'tool.failed') return 'failed'
  return 'selected'
}

function auditSeverityToTraceSeverity(severity: RuntimeCapabilityAuditEvent['severity']): RuntimeTraceSeverity {
  return severity
}

function buildCapabilityTool(payload: RuntimeCapabilityExecutionTracePayload): RuntimeExposedTool {
  const blocked = !payload.ok && payload.status === 'blocked'
  return {
    id: payload.capability_id,
    label: payload.capability_name,
    owner: payload.capability_kind === 'mcp.tool' ? 'hongbaoshu-runtime' : 'hongbaoshu-runtime',
    source: payload.capability_kind === 'mcp.tool' ? 'mcp-server' : 'workbench-registry',
    state: blocked ? 'blocked' : 'available',
    reason: payload.error ?? (payload.ok ? 'Capability execution completed.' : String(payload.status)),
  }
}

function buildTraceEvent(
  payload: RuntimeCapabilityExecutionTracePayload,
  audit: RuntimeCapabilityAuditEvent,
  index: number,
): RuntimeTraceEvent {
  const output = audit.phase === 'tool.completed' || audit.phase === 'tool.failed'
    ? summarizeRuntimeCapabilityOutput(payload.output)
    : undefined
  const diagnostic = describeRuntimeCapabilityFailure(payload)
  return {
    id: audit.id || `runtime-trace-event-${index}`,
    kind: auditPhaseToTraceKind(audit.phase),
    phase: audit.phase.startsWith('tool.') ? 'tool' : 'capability',
    timestamp: audit.timestamp,
    severity: auditSeverityToTraceSeverity(audit.severity),
    decision: auditPhaseToDecision(audit.phase, payload.ok),
    reason: audit.reason,
    inputRefs: [
      {
        kind: 'capability',
        id: payload.capability_id,
        label: payload.capability_name,
      },
      ...(payload.input_refs ?? []),
    ],
    ...(audit.phase === 'tool.completed' || audit.phase === 'tool.failed'
      ? {
          outputRefs: [{
            kind: 'tool',
            id: payload.capability_id,
            label: payload.capability_name,
          }],
        }
      : {}),
    metrics: {
      ...(typeof payload.duration_ms === 'number' ? { durationMs: payload.duration_ms } : {}),
    },
    data: {
      auditPhase: audit.phase,
      capabilityKind: payload.capability_kind,
      risk: payload.risk,
      sourceRef: payload.source_ref,
      dispatch: payload.dispatch,
      recoveryPolicy: readPayloadRecoveryPolicy(payload) ?? undefined,
      runtimeEventDraft: isRuntimeEventDraft(payload.runtime_event_draft) ? payload.runtime_event_draft : undefined,
      argKeys: payload.arg_keys,
      ...(output ? { output } : {}),
      ...(diagnostic ? { diagnostic } : {}),
      ...(audit.data ? { audit: audit.data } : {}),
    },
  }
}

function fallbackAuditEvents(payload: RuntimeCapabilityExecutionTracePayload): RuntimeCapabilityAuditEvent[] {
  const timestamp = toIsoTimestamp(payload.timestamp)
  return [{
    id: `runtime-trace-event-${safeIdPart(payload.capability_id)}-${payload.timestamp ?? Date.now()}`,
    capabilityId: payload.capability_id,
    capabilityName: payload.capability_name,
    phase: payload.ok ? 'tool.completed' : 'tool.failed',
    timestamp,
    severity: payload.ok ? 'info' : 'error',
    reason: payload.error ?? String(payload.status),
  }]
}

export function createRuntimeCapabilityTraceSnapshot(
  payload: RuntimeCapabilityExecutionTracePayload,
): RuntimeTraceSnapshot {
  const auditEvents = Array.isArray(payload.audit_events) && payload.audit_events.length > 0
    ? payload.audit_events
    : fallbackAuditEvents(payload)
  const createdAt = auditEvents[0]?.timestamp ?? toIsoTimestamp(payload.timestamp)
  const completedAt = auditEvents[auditEvents.length - 1]?.timestamp ?? createdAt
  const traceId = `runtime-trace:${safeIdPart(payload.capability_id)}:${payload.timestamp ?? Date.now()}`
  const exposedTool = buildCapabilityTool(payload)
  const diagnostic = describeRuntimeCapabilityFailure(payload)

  return {
    schemaVersion: RUNTIME_TRACE_SCHEMA_VERSION,
    traceId,
    target: 'capability-execution',
    requestId: traceId,
    sessionId: payload.sessionId,
    createdAt,
    completedAt,
    capabilities: {
      allowedTools: payload.ok || payload.status !== 'blocked' ? [exposedTool] : [],
      disabledTools: payload.status === 'blocked' ? [exposedTool] : [],
      opaqueCapabilities: [],
      modelProtocolCapabilities: [],
      warnings: payload.error ? [payload.error] : [],
    },
    events: [
      ...auditEvents.map((event, index) => buildTraceEvent(payload, event, index)),
      {
        id: `${traceId}:finalized`,
        kind: payload.ok ? 'runtime.finalized' : 'runtime.failed',
        phase: 'finalize',
        timestamp: completedAt,
        severity: payload.ok ? 'info' : 'error',
        decision: payload.ok ? 'applied' : 'failed',
        reason: payload.error ?? `Capability execution ${payload.status}.`,
        metrics: {
          ...(typeof payload.duration_ms === 'number' ? { durationMs: payload.duration_ms } : {}),
        },
        data: {
          capabilityId: payload.capability_id,
          capabilityName: payload.capability_name,
          status: payload.status,
          ok: payload.ok,
          dispatch: payload.dispatch,
          recoveryPolicy: readPayloadRecoveryPolicy(payload) ?? undefined,
          runtimeEventDraft: isRuntimeEventDraft(payload.runtime_event_draft) ? payload.runtime_event_draft : undefined,
          ...(diagnostic ? { diagnostic } : {}),
        },
      },
    ],
  }
}

export function readRuntimeTraceSnapshotFromMessage(message: ChatMessage): RuntimeTraceSnapshot | null {
  if (message.role !== 'system') {
    return null
  }

  const candidate = message.meta?.runtimeTraceSnapshot
  if (!isRecord(candidate)) {
    return null
  }
  if (candidate.schemaVersion !== RUNTIME_TRACE_SCHEMA_VERSION || typeof candidate.traceId !== 'string') {
    return null
  }
  if (!Array.isArray(candidate.events)) {
    return null
  }
  return candidate as unknown as RuntimeTraceSnapshot
}

export function extractRuntimeTraceSnapshots(messages: ChatMessage[]): RuntimeTraceSnapshot[] {
  const cached = runtimeTraceSnapshotsCache.get(messages)
  if (cached) {
    return cached
  }
  const snapshots = messages
    .map(readRuntimeTraceSnapshotFromMessage)
    .filter((item): item is RuntimeTraceSnapshot => item !== null)
    .sort((left, right) => Date.parse(right.completedAt ?? right.createdAt) - Date.parse(left.completedAt ?? left.createdAt))
  runtimeTraceSnapshotsCache.set(messages, snapshots)
  return snapshots
}
