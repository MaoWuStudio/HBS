// SPDX-License-Identifier: MPL-2.0
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'
import type { RuntimeCapabilityChainItem } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { resolveCanonicalToolWireName } from '@shared/tools/canonicalToolRegistry'
import { localizeTool } from '@shared/tools/toolUserPresentation'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { DELIVER_ARTIFACT_TOOL_NAME } from '@shared/chat/chatArtifactDelivery'
import { PUBLISH_UI_TOOL_NAME } from '@shared/chat/chatUiArtifactDelivery'
import {
  GENERATE_IMAGE_TOOL_NAME,
  TRANSCRIBE_MEDIA_TOOL_NAME,
} from '@shared/contracts/modalityRouting'
import { readMcpDiagnosticState } from '@shared/extensions/mcp'
import { describeMcpFailure } from './mcpFailurePresentation'
import { classifyCommandForDisplay } from '@shared/commands/classifyCommandForDisplay'
import { appResourceLabel } from '@/features/chat/message-list/appResourcePresentation'

/**
 * Low-noise 工具短行 formatter（display-only）。
 *
 * 把 runtime capability chain 的每个 item 投影成一行工具动作短文案，
 * 并支持把连续的 read/search/list/run/MCP 聚合成 "已运行 N 条命令 · 已使用 Codegraph" 这类汇总行。
 *
 * 安全约束：只读取 outputSummary 中已被上游收窄过的安全字段（相对路径、计数、effect 等），
 * 绝不展示 candidateRef / evidence / targetHash / 绝对 workspacePath / raw 内容 / recoveryId。
 * 绝对路径在此再做一次防御性拦截。
 */

type Translator = (key: TranslationKey, params?: TranslationParams) => string

export type RuntimeShortLineKind =
  | 'read'
  | 'glob'
  | 'search'
  | 'list'
  | 'command'
  | 'verify'
  | 'edit'
  | 'create'
  | 'move'
  | 'rename'
  | 'delete'
  | 'web'
  | 'mcp'
  | 'clarify'
  | 'delivery'
  | 'runtime'

export type RuntimeCapabilityItemState = 'running' | 'completed' | 'failed' | 'blocked' | 'backgrounded'

export type RuntimeShortLineSummary = {
  /** 折叠态主短行文案 */
  label: string
  /** 主短行右侧的低噪音元信息（失败数 / 耗时），可为空字符串 */
  meta: string
  /** 主短行图标类别 */
  iconKind: RuntimeShortLineKind
  /** 是否为多项聚合（用于决定要不要显示展开后的子项列表） */
  aggregated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readCount(value: unknown): number | undefined {
  return Array.isArray(value) ? value.length : readNumber(value)
}

function isLikelyAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
}

/** 防御性：只允许相对路径作为短行展示目标。 */
function safeTarget(value: unknown): string | undefined {
  const text = readString(value)
  if (!text || isLikelyAbsolutePath(text)) {
    return undefined
  }
  return text
}

function basename(value: string): string {
  return value.split(/[/\\]/).filter(Boolean).pop() ?? value
}

function compact(value: string, max = 72): string {
  const single = value.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

function getOutputSummary(item: RuntimeCapabilityChainItem): Record<string, unknown> {
  return isRecord(item.outputSummary) ? item.outputSummary : {}
}

function getReasonCode(item: RuntimeCapabilityChainItem, summary: Record<string, unknown>): string | undefined {
  return readString(summary.reasonCode) ?? readString(item.diagnostic?.code)
}

function isTargetForbiddenReason(reasonCode: string | undefined): boolean {
  if (!reasonCode) return false
  return reasonCode === 'file_destructive_target_forbidden'
    || reasonCode.endsWith('_target_forbidden')
    || reasonCode.includes('high_risk_blocked')
    || reasonCode.includes('destructive_blocked')
}

function isInteractiveInputBlockedReason(reasonCode: string | undefined): boolean {
  return reasonCode === 'runtime_command_interactive_input_blocked'
    || reasonCode === 'runtime_command_interactive_stall'
}

function isTimedOutReason(reasonCode: string | undefined, summary: Record<string, unknown>): boolean {
  const status = readString(summary.taskStatus) ?? readString(summary.status)
  return status === 'timed_out'
    || status === 'timeout'
    || reasonCode === 'runtime_command_timeout'
    || reasonCode === 'runtime_command_timed_out'
}

function isMcpItem(item: RuntimeCapabilityChainItem): boolean {
  return (item.capabilityKind?.startsWith('mcp') ?? false) || item.capabilityId.startsWith('mcp:')
}

/** 工具标识：优先 Provider wire name，内部 capabilityName 仅用于兼容回放。 */
function getToolId(item: RuntimeCapabilityChainItem): string {
  return resolveBuiltinToolLogicalName(resolveCanonicalToolWireName(
    item.dispatch?.toolName || item.capabilityName || '',
  )).toLowerCase()
}

function getDisplayToolName(item: RuntimeCapabilityChainItem): string {
  return resolveCanonicalToolWireName(
    item.dispatch?.toolName || item.capabilityName || '',
  )
}

function isWebSearchItem(item: RuntimeCapabilityChainItem): boolean {
  return getToolId(item) === 'web_search'
}

const WEB_FETCH_PROXY_REQUIRED_REASON_CODES = new Set([
  'web_fetch_proxy_required',
])

const WEB_FETCH_NETWORK_FAILURE_REASON_CODES = new Set([
  'web_fetch_dns_lookup_failed',
  'web_fetch_tls_failed',
  'web_fetch_connection_failed',
  'web_fetch_network_failed',
  'web_fetch_proxy_failed',
])

function getDisplayReasonCode(item: RuntimeCapabilityChainItem, summary: Record<string, unknown>): string | undefined {
  const modelVisibleResult = isRecord(item.modelVisibleResult)
    ? item.modelVisibleResult as unknown as Record<string, unknown>
    : undefined
  return getReasonCode(item, summary) ?? readString(modelVisibleResult?.reasonCode)
}

function getWebFailureLabelKey(
  item: RuntimeCapabilityChainItem,
  reasonCode: string | undefined,
): TranslationKey {
  if (isWebSearchItem(item)) return 'messageList.toolActivity.failedWebSearch'
  if (reasonCode && WEB_FETCH_PROXY_REQUIRED_REASON_CODES.has(reasonCode)) {
    return 'messageList.toolActivity.proxyRequiredWebFetch'
  }
  if (reasonCode && WEB_FETCH_NETWORK_FAILURE_REASON_CODES.has(reasonCode)) {
    return 'messageList.toolActivity.networkFailedWebFetch'
  }
  return 'messageList.toolActivity.failedWebFetch'
}

export function prettifyServerName(serverId: string): string {
  const cleaned = serverId.replace(/[-_]+/g, ' ').trim()
  if (!cleaned) return serverId
  return cleaned.replace(/\b\w/g, (char) => char.toUpperCase())
}

export function getRuntimeShortLineKind(item: RuntimeCapabilityChainItem): RuntimeShortLineKind {
  if (isMcpItem(item)) {
    return 'mcp'
  }
  const id = getToolId(item)
  if (id === DELIVER_ARTIFACT_TOOL_NAME || id === PUBLISH_UI_TOOL_NAME || id === GENERATE_IMAGE_TOOL_NAME) return 'delivery'
  if (id === 'ask_user_question') return 'clarify'
  if (id === 'run_verification_command') return 'verify'
  if (id === 'web_fetch' || id === 'web_search') return 'web'
  if (id === 'run_command' || id === 'run_read_only_command') {
    const summary = getOutputSummary(item)
    return classifyCommandForDisplay(summary.command, readString(summary.shell)).kind
  }
  if (id === 'read' || id === 'file_read') return 'read'
  if (id === 'glob' || id === 'glob_files') return 'glob'
  if (id === 'list_files') return 'list'
  if (id === 'grep' || id === 'search_files' || id.includes('search') || id.includes('grep')) return 'search'
  if (id === 'move' || id === 'file_move') return 'move'
  if (id === 'file_rename') return 'rename'
  if (id === 'delete' || id === 'file_delete') return 'delete'
  if (id === 'edit' || id === 'file_edit') return 'edit'
  if (id === 'write' || id === 'file_write') {
    const summary = getOutputSummary(item)
    const effect = readString(summary.effect)
    return effect === 'created' ? 'create' : 'edit'
  }
  return 'runtime'
}

function isBackgrounded(summary: Record<string, unknown>): boolean {
  const status = readString(summary.taskStatus) ?? readString(summary.status)
  return summary.backgrounded === true && (status === 'backgrounded' || status === 'running' || !status)
}

export function getRuntimeCapabilityItemState(item: RuntimeCapabilityChainItem): RuntimeCapabilityItemState {
  const summary = getOutputSummary(item)
  if (isBackgrounded(summary)) {
    return 'backgrounded'
  }
  const taskStatus = readString(summary.taskStatus) ?? readString(summary.status)
  if (taskStatus === 'blocked') return 'blocked'
  if (taskStatus === 'running' || taskStatus === 'backgrounded') return 'running'
  if (item.status === 'running' || item.status === 'pending') return 'running'
  if (item.status === 'failed' || item.status === 'blocked') {
    return item.status === 'blocked' ? 'blocked' : 'failed'
  }
  if (taskStatus === 'failed') return 'failed'
  if (taskStatus === 'completed') return 'completed'
  if (item.ok || item.status === 'completed') return 'completed'
  return 'failed'
}

function readTarget(item: RuntimeCapabilityChainItem): string | undefined {
  const summary = getOutputSummary(item)
  return safeTarget(summary.workspaceFile) ?? safeTarget(summary.path)
}

function readWebTarget(summary: Record<string, unknown>): string | undefined {
  const candidate = readString(summary.title) ?? readString(summary.finalUrl) ?? readString(summary.url)
  if (!candidate) return undefined
  try {
    const url = new URL(candidate)
    return url.hostname || compact(candidate, 48)
  } catch {
    return compact(candidate, 48)
  }
}

function isWindowedFileRead(summary: Record<string, unknown>): boolean {
  return summary.windowed === true
    || summary.hasMore === true
    || summary.truncated === true
    || readNumber(summary.nextOffset) !== undefined
}

/**
 * 单个 item 的具体短行文案（状态感知）。展开后的子项行、以及只有一项时的主短行都用它。
 */
export function describeRuntimeCapabilityShortLine(
  item: RuntimeCapabilityChainItem,
  t: Translator,
): { kind: RuntimeShortLineKind; label: string; state: RuntimeCapabilityItemState } {
  const kind = getRuntimeShortLineKind(item)
  const state = getRuntimeCapabilityItemState(item)
  const summary = getOutputSummary(item)
  const running = state === 'running'
  const displayToolName = getDisplayToolName(item)
  const mcpDiagnostic = readMcpDiagnosticState(summary.mcpDiagnostic)
  if (state === 'failed' && mcpDiagnostic) return { kind, state, label: describeMcpFailure(mcpDiagnostic, t) }

  // 通用过渡/拦截态：不分工具类别，直接给诚实状态文案。
  if (state === 'backgrounded') {
    return { kind, label: t('messageList.toolActivity.runtimeBackgrounded'), state }
  }
  if (state === 'blocked' && kind !== 'verify' && kind !== 'web') {
    if (kind === 'command') {
      return { kind, label: t('messageList.toolActivity.runtimeBlocked'), state }
    }
    const reasonCode = getReasonCode(item, summary)
    if (isTargetForbiddenReason(reasonCode)) {
      return { kind, label: t('messageList.toolActivity.runtimeCommandTargetForbidden'), state }
    }
    if (isInteractiveInputBlockedReason(reasonCode)) {
      return { kind, label: t('messageList.toolActivity.runtimeInteractiveInputBlocked'), state }
    }
    return { kind, label: t('messageList.toolActivity.runtimeBlocked'), state }
  }

  if (kind === 'delivery') {
    if (getToolId(item) === GENERATE_IMAGE_TOOL_NAME) {
      return {
        kind,
        state,
        label: t(
          state === 'failed'
            ? 'messageList.toolActivity.failedImageGeneration'
            : running
              ? 'messageList.toolActivity.runningImageGeneration'
              : 'messageList.toolActivity.completedImageGeneration',
        ),
      }
    }
    return { kind, state, label: t(state === 'failed' ? 'messageList.toolActivity.failedDelivery' : running ? 'messageList.toolActivity.runningDelivery' : 'messageList.toolActivity.completedDelivery') }
  }


  if (getToolId(item) === 'view_image') {
    const imageTarget = readTarget(item)
    const compactTarget = imageTarget ? basename(imageTarget) : undefined
    return {
      kind,
      state,
      label: state === 'failed'
        ? t('messageList.toolActivity.failedViewImage', { target: compactTarget ?? displayToolName })
        : running
          ? compactTarget
            ? t('messageList.toolActivity.runningViewImageTarget', { target: compactTarget })
            : t('messageList.toolActivity.runningViewImage')
          : t('messageList.toolActivity.completedViewImageOne'),
    }
  }

  if (getToolId(item) === TRANSCRIBE_MEDIA_TOOL_NAME) {
    return {
      kind,
      state,
      label: t(
        state === 'failed'
          ? 'messageList.toolActivity.failedTranscribeMedia'
          : running
            ? 'messageList.toolActivity.runningTranscribeMedia'
            : 'messageList.toolActivity.completedTranscribeMedia',
      ),
    }
  }

  const fallbackLabel = () => {
    const action = localizeTool(getToolId(item), t).label
    if (action === getToolId(item)) {
      return state === 'failed' ? t('messageList.toolActivity.failedGeneric', { name: displayToolName }) : displayToolName
    }
    return t(running ? 'messageList.action.genericRunning' : state === 'failed' ? 'messageList.action.genericFailed'
      : 'messageList.action.genericCompleted', { action })
  }
  if (!isMcpItem(item) && Object.keys(summary).length === 0 && kind !== 'search') return { kind, label: fallbackLabel(), state }

  const fileTarget = readTarget(item)
  const source = safeTarget(summary.sourceFile)
  const destination = safeTarget(summary.destinationFile)

  // 失败态：用按类别的失败动词（读取失败 / 命令失败 / 编辑失败…），不把失败显示成成功。
  // move/rename/delete/verify 在下方 switch 里有各自的失败文案。
  if (state === 'failed' && !['move', 'rename', 'delete', 'verify'].includes(kind)) {
    const reasonCode = getDisplayReasonCode(item, summary)
    if (kind === 'command' && isTimedOutReason(reasonCode, summary)) {
      return { kind, state, label: t('messageList.toolActivity.runtimeTimedOut') }
    }
    const command = readString(summary.command)
    switch (kind) {
      case 'read':
      case 'list':
        return { kind, state, label: t('messageList.toolActivity.failedRead', { target: fileTarget ? basename(fileTarget) : displayToolName }) }
      case 'search':
        return { kind, state, label: t('messageList.toolActivity.failedSearch', { target: displayToolName }) }
      case 'command':
        return { kind, state, label: command ? t('messageList.toolActivity.failedCommand', { target: compact(command) }) : t('messageList.toolActivity.failedGeneric', { name: displayToolName }) }
      case 'web':
        return {
          kind,
          state,
          label: t(
            getWebFailureLabelKey(item, reasonCode),
            { target: readWebTarget(summary) ?? displayToolName },
          ),
        }
      case 'create':
      case 'edit':
        return { kind, state, label: t('messageList.toolActivity.failedEdit', { target: fileTarget ?? displayToolName }) }
      default:
        return { kind, state, label: t('messageList.toolActivity.failedGeneric', { name: displayToolName }) }
    }
  }

  let label: string
  if (summary.kind === 'app-resource' && ['read', 'list', 'search'].includes(String(summary.action))) {
    const resource = appResourceLabel(summary.path, summary.action as 'read' | 'list' | 'search', !running, t, summary, summary.pattern)
    if (resource) return { kind, state, label: resource }
  }
  if (['run_command', 'run_read_only_command'].includes(getToolId(item))) {
    const classification = classifyCommandForDisplay(summary.command, readString(summary.shell))
    if (classification.kind !== 'command') {
      const target = compact(classification.target ?? readString(summary.command) ?? displayToolName)
      return { kind, state, label: t(classification.kind === 'search'
        ? running ? 'messageList.toolActivity.runningSearch' : 'messageList.toolActivity.completedSearch'
        : classification.kind === 'list' ? running ? 'messageList.toolActivity.runningList' : 'messageList.toolActivity.completedList'
          : running ? 'messageList.toolActivity.runningRead' : 'messageList.toolActivity.completedRead', { target }) }
    }
  }

  switch (kind) {
    case 'glob': {
      const count = readNumber(summary.matchCount) ?? readCount(summary.matches)
      const truncated = summary.truncated === true || summary.limited === true
      if (running) {
        label = t('messageList.toolActivity.runningGlob')
      } else if (count === 0) {
        label = t('messageList.toolActivity.completedGlobEmpty')
      } else if (typeof count === 'number') {
        label = t(
          truncated
            ? 'messageList.toolActivity.completedGlobTruncated'
            : 'messageList.toolActivity.completedGlobCount',
          { count },
        )
      } else {
        label = t('messageList.toolActivity.completedSearchCode')
      }
      break
    }
    case 'read':
      if (running) {
        label = fileTarget
          ? t('messageList.toolActivity.runningRead', { target: basename(fileTarget) })
          : t('messageList.toolActivity.runningRead', { target: '' })
      } else if (fileTarget) {
        label = t(
          isWindowedFileRead(summary)
            ? 'messageList.toolActivity.completedReadPartial'
            : 'messageList.toolActivity.completedRead',
          { target: basename(fileTarget) },
        )
      } else {
        label = t('messageList.toolActivity.completedReadMany', { count: 1 })
      }
      break
    case 'list':
      if (running) {
        label = t('messageList.toolActivity.runningList', { target: fileTarget ?? '' })
      } else {
        const count = readNumber(summary.entries)
        label = typeof count === 'number'
          ? t('messageList.toolActivity.completedListCount', { count })
          : fileTarget ? t('messageList.toolActivity.completedList', { target: fileTarget }) : t('messageList.toolActivity.completedReadMany', { count: 1 })
      }
      break
    case 'search':
      if (running) {
        label = t('messageList.toolActivity.runningSearchCode')
      } else {
        const count = readNumber(summary.matchCount) ?? readCount(summary.matches)
        label = count === 0
          ? t('messageList.toolActivity.completedSearchEmpty')
          : typeof count === 'number'
            ? t('messageList.toolActivity.completedSearchCount', { count })
            : t('messageList.toolActivity.completedSearchCode')
      }
      break
    case 'command': {
      const command = readString(summary.command)
      if (running) {
        label = command
          ? t('messageList.toolActivity.runningCommand', { target: compact(command) })
          : t('messageList.toolActivity.runningCommandGeneric')
      } else {
        label = command
          ? t('messageList.toolActivity.completedCommand', { target: compact(command) })
          : t('messageList.toolActivity.completedCommandGeneric')
      }
      break
    }
    case 'verify': {
      const template = readString(summary.templateId) ?? displayToolName
      if (running) label = t('messageList.toolActivity.runningVerify', { template })
      else if (state === 'blocked') label = t('messageList.toolActivity.blockedVerify', { template })
      else if (state === 'failed') label = t('messageList.toolActivity.failedVerify', { template })
      else label = t('messageList.toolActivity.completedVerify', { template })
      break
    }
    case 'web': {
      const webSearch = isWebSearchItem(item)
      const target = readWebTarget(summary) ?? displayToolName
      const statusCode = readNumber(summary.statusCode)
      const bytes = readNumber(summary.bytes)
      const meta = [
        statusCode ? String(statusCode) : undefined,
        bytes !== undefined ? `${Math.max(1, Math.round(bytes / 1024))} KB` : undefined,
      ].filter(Boolean).join(' · ')
      if (running) label = t(webSearch ? 'messageList.toolActivity.runningWebSearch' : 'messageList.toolActivity.runningWebFetch', { target })
      else if (state === 'blocked') label = t(webSearch ? 'messageList.toolActivity.blockedWebSearch' : 'messageList.toolActivity.blockedWebFetch', { target })
      else if (state === 'failed') label = t(getWebFailureLabelKey(item, getDisplayReasonCode(item, summary)), { target })
      else label = meta
        ? t(webSearch ? 'messageList.toolActivity.completedWebSearchMeta' : 'messageList.toolActivity.completedWebFetchMeta', { target, meta })
        : t(webSearch ? 'messageList.toolActivity.completedWebSearch' : 'messageList.toolActivity.completedWebFetch', { target })
      break
    }
    case 'create':
      label = running
        ? t('messageList.toolActivity.runningCreate', { target: fileTarget ?? '' })
        : t('messageList.toolActivity.completedCreate', { target: fileTarget ?? displayToolName })
      break
    case 'edit': {
      const replaced = readNumber(summary.replaced)
      if (running) {
        label = t('messageList.toolActivity.runningEdit', { target: fileTarget ?? '' })
      } else if (replaced && replaced > 0 && fileTarget) {
        label = t('messageList.toolActivity.completedEditReplaced', { target: fileTarget, count: replaced })
      } else {
        label = t('messageList.toolActivity.completedEdit', { target: fileTarget ?? displayToolName })
      }
      break
    }
    case 'move':
      if (state === 'failed') label = t('messageList.toolActivity.failedMove', { source: source ?? displayToolName })
      else if (running) label = t('messageList.toolActivity.runningMove', { source: source ?? '', destination: destination ?? '' })
      else label = t('messageList.toolActivity.completedMove', { source: source ?? '', destination: destination ?? '' })
      break
    case 'rename':
      if (state === 'failed') label = t('messageList.toolActivity.failedRename', { source: source ?? displayToolName })
      else if (running) label = t('messageList.toolActivity.runningRename', { source: source ?? '', destination: destination ?? '' })
      else label = t('messageList.toolActivity.completedRename', { source: source ?? '', destination: destination ?? '' })
      break
    case 'delete':
      if (state === 'failed') label = t('messageList.toolActivity.failedDelete', { target: fileTarget ?? displayToolName })
      else if (running) label = t('messageList.toolActivity.runningDelete', { target: fileTarget ?? '' })
      else label = t('messageList.toolActivity.completedDelete', { target: fileTarget ?? displayToolName })
      break
    case 'clarify': {
      const clarStatus = readString(summary.clarificationStatus) ?? 'submitted'
      const answered = readNumber(summary.clarificationAnsweredCount) ?? 0
      const questions = readNumber(summary.clarificationQuestionCount) ?? 1
      if (running) {
        label = t('messageList.toolActivity.runningClarification')
      } else if (clarStatus === 'skipped') {
        label = t('messageList.toolActivity.skippedClarification')
      } else if (clarStatus === 'dismissed' || clarStatus === 'unavailable') {
        label = t('messageList.toolActivity.unansweredClarification')
      } else {
        label = (answered || questions) > 1
          ? t('messageList.toolActivity.completedClarificationMany', { count: answered || questions })
          : t('messageList.toolActivity.completedClarification')
      }
      break
    }
    case 'mcp': {
      const server = prettifyServerName(item.dispatch?.serverId ?? '')
      const tool = readString(item.dispatch?.toolName) ?? displayToolName
      label = server ? `${server} ${tool}` : tool
      if (running) label = t('messageList.toolActivity.runningMcp', { server: label })
      break
    }
    default:
      label = fallbackLabel()
      break
  }

  return { kind, label, state }
}

/**
 * 把多个 item 聚合成折叠态主短行。
 * - 全部成功的单项：直接显示该项具体文案（"已重命名 a → b"）。
 * - 多项：按类别聚合（"已运行 2 条命令 · 已编辑 1 个文件 · 已使用 Codegraph"）。
 */
export function summarizeRuntimeCapabilityShortLine(
  items: RuntimeCapabilityChainItem[],
  t: Translator,
  options: { isComplete?: boolean } = {},
): RuntimeShortLineSummary {
  const failedCount = items.filter((item) => getRuntimeCapabilityItemState(item) === 'failed').length
  // 耗时不进折叠态短行：完成后只留状态留痕，不显示数字。
  const meta = failedCount > 0 ? t('messageList.toolGroup.failedBadge', { count: failedCount }) : ''

  // 运行中：优先显示最后一个运行中的项的具体进行态文案。
  const runningItem = [...items].reverse().find((item) => getRuntimeCapabilityItemState(item) === 'running')
  if (runningItem) {
    const described = describeRuntimeCapabilityShortLine(runningItem, t)
    return { label: described.label, meta, iconKind: described.kind, aggregated: items.length > 1 }
  }

  const blockedOrFailedItem = [...items].reverse().find((item) => {
    const state = getRuntimeCapabilityItemState(item)
    return state === 'blocked' || state === 'failed' || state === 'backgrounded'
  })
  if (blockedOrFailedItem) {
    const described = describeRuntimeCapabilityShortLine(blockedOrFailedItem, t)
    return { label: described.label, meta, iconKind: described.kind, aggregated: items.length > 1 }
  }

  if (items.length === 1) {
    const described = describeRuntimeCapabilityShortLine(items[0], t)
    return { label: described.label, meta, iconKind: described.kind, aggregated: false }
  }

  // 多项聚合：按类别归并。
  const kinds = items.map((item) => ({ item, kind: getRuntimeShortLineKind(item) }))
  const commandCount = kinds.filter((entry) => entry.kind === 'command' || entry.kind === 'verify').length
  const readCount = kinds.filter((entry) => entry.kind === 'read' || entry.kind === 'list').length
  const searchCount = kinds.filter((entry) => entry.kind === 'search' || entry.kind === 'glob').length
  const webCount = kinds.filter((entry) => entry.kind === 'web').length
  const clarifyCount = kinds.filter((entry) => entry.kind === 'clarify').length
  const deliveryCount = kinds.filter((entry) => entry.kind === 'delivery').length
  const fileCount = kinds.filter((entry) => ['edit', 'create', 'move', 'rename', 'delete'].includes(entry.kind)).length
  const mcpServers = new Set(
    kinds
      .filter((entry) => entry.kind === 'mcp')
      .map((entry) => prettifyServerName(entry.item.dispatch?.serverId ?? '')),
  )

  const parts: Array<{ kind: RuntimeShortLineKind; label: string }> = []
  if (commandCount > 0) parts.push({ kind: 'command', label: t('messageList.toolActivity.completedCommandMany', { count: commandCount }) })
  if (fileCount > 0) parts.push({ kind: 'edit', label: t('messageList.toolActivity.fileChangedMany', { count: fileCount }) })
  if (readCount > 0) parts.push({ kind: 'read', label: t('messageList.toolActivity.completedReadMany', { count: readCount }) })
  if (searchCount > 0) parts.push({ kind: 'search', label: t('messageList.toolActivity.completedSearchCode') })
  if (webCount > 0) parts.push({ kind: 'web', label: t('messageList.toolActivity.completedWebFetchMany', { count: webCount }) })
  if (clarifyCount > 0) parts.push({ kind: 'clarify', label: t('messageList.toolActivity.clarificationRounds', { count: clarifyCount }) })
  if (deliveryCount > 0) parts.push({ kind: 'delivery', label: t('messageList.toolActivity.completedDeliveryMany', { count: deliveryCount }) })
  if (mcpServers.size === 1) {
    parts.push({ kind: 'mcp', label: t('messageList.toolActivity.completedMcp', { server: [...mcpServers][0] }) })
  } else if (mcpServers.size > 1) {
    const mcpCount = kinds.filter((entry) => entry.kind === 'mcp').length
    parts.push({ kind: 'mcp', label: t('messageList.toolActivity.completedMcpMany', { count: mcpCount }) })
  }

  if (parts.length === 0) {
    return {
      label: t('messageList.toolActivity.completedRuntimeMany', { count: items.length }),
      meta,
      iconKind: 'runtime',
      aggregated: true,
    }
  }

  return {
    label: parts.map((part) => part.label).join(' · '),
    meta,
    iconKind: parts[0].kind,
    aggregated: true,
  }
}
