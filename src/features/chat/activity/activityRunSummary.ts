// SPDX-License-Identifier: MPL-2.0
import { DELIVER_ARTIFACT_TOOL_NAME } from '@shared/chat/chatArtifactDelivery'
import { PUBLISH_UI_TOOL_NAME } from '@shared/chat/chatUiArtifactDelivery'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import type { RuntimeCapabilityChainItem } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import type { ActivityTimelineItem } from '@/features/chat/activity/chatRenderParts'
import { browserRecordingReceipt, describeToolActivity, describeToolProgress, extractStreamingToolArguments, isRecordingActionCall, readStreamingToolArguments, isRunningToolCall, type ToolActivityKind, type Translator } from '@/features/chat/message-list/toolCallPresentation'
import {
  describeRuntimeCapabilityShortLine,
  getRuntimeCapabilityItemState, getRuntimeShortLineKind,
  summarizeRuntimeCapabilityShortLine,
} from '@/features/runtime/runtimeCapabilityShortLine'
import { buildRuntimeTodoToolPreview } from './runtimeTodoActivityPreview'
import { describeProviderActivity, providerActivityHasError, providerActivityIsRunning } from './providerActivityPresentation'
import { isToolResultRecord, readCompletedToolData } from './toolResultReadback'
import { isAsyncTaskActivityTool, isAgentTaskTool, agentTaskForCall, agentTaskStatusKey, describeAgentTaskCalls } from '@/features/agent/agentTaskPresentation'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import type { TranslationKey } from '@shared/i18n/core'
import type { StageWorkflow } from '@shared/workflows/stageWorkflows'
import { isStageWorkflowTool, stageWorkflowForCall, isStageWorkflowWorking, isStageWorkflowActive } from '@/features/agent/stageWorkflowPresentation'
import { isAgentExecutionActive, type AgentTask } from '@shared/agents/agentTasks'
import { browserToolAction, isBrowserTool } from '@/features/browser/browserToolPresentation'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import type { mcpActivityIdentity } from './mcpActivityIdentity'
import { localizeTool } from '@shared/tools/toolUserPresentation'
import { readToolCallDisplayData, readToolCallProjectMemory } from '@shared/runtime/readback/toolCallDisplay'
import { coalesceCommandPollTimelineItems } from './activityDisplayGrouping'

export type ActivityRunKind = 'thinking' | 'web' | 'browser' | 'computer-use' | 'compaction' | 'agent' | 'workflow' | 'project-memory' | ToolActivityKind

/** 一段连续活动（思考 + 工具调用）折叠成一行时的文案与状态。 */
export type ActivityRunSummary = {
  progress?: string
  title: string
  /** 与标题并排、等宽显示的目标；只在镜像当前那一步命令时给。 */
  mono?: string
  state: 'running' | 'done' | 'error'
  hasThinking: boolean
  kind: ActivityRunKind
}

export type ActivityStepDescriptor = {
  call: ToolCall
  kind: ActivityRunKind
  mediaKind?: 'video' | 'clip' | 'audio'
  target: string
  /** 目标是一个能点名的具体对象（某个文件、某条命令），而不是工具名兜底。 */
  concrete: boolean
  running: string
  completed: string
  failed: string
  settlementLabel?: string
  /** 命令这类目标改成等宽的一段单独显示，标题里不再重复它。 */
  mono?: string
  mcp?: NonNullable<ReturnType<typeof mcpActivityIdentity>>
  parentLabel?: string
  runningTitle?: string
  completedTitle?: string
}

/** 聚合短行最多三段：两段语义 + 一段溢出。异常与来源不占这个预算。 */
const MAX_SUMMARY_SEGMENTS = 3

type SummarySegment = { label: string; count: number; nativeStatusIncluded?: boolean; workflowStatusIncluded?: boolean }

function summaryParts(segments: readonly SummarySegment[], t: Translator) {
  const shown = segments.length > MAX_SUMMARY_SEGMENTS ? segments.slice(0, MAX_SUMMARY_SEGMENTS - 1) : segments
  const parts = shown.map(segment => segment.label)
  const hiddenCount = segments.slice(shown.length).reduce((total, segment) => total + segment.count, 0)
  if (hiddenCount > 0) parts.push(t('messageList.toolActivity.activityMore', { count: hiddenCount }))
  return { parts, shown }
}

function readArgument(call: ToolCall, key: string): string {
  const value = call.arguments?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

function viewImageTargetSignature(step: ActivityStepDescriptor): string {
  const path = (readArgument(step.call, 'path') || step.target).replace(/\\/gu, '/')
  const crop = step.call.arguments?.crop
  const region = isToolResultRecord(crop) ? [crop.unit, crop.x, crop.y, crop.width, crop.height] : null
  return JSON.stringify([path, region])
}

export function describeCompletedViewImages(steps: readonly ActivityStepDescriptor[], t: Translator): string {
  const knownTargets = new Set<string>()
  let unknownCount = 0
  for (const step of steps) {
    if (step.concrete) knownTargets.add(viewImageTargetSignature(step))
    else unknownCount += 1
  }
  const count = knownTargets.size + unknownCount
  return count === 1
    ? t('messageList.toolActivity.completedViewImageOne')
    : t('messageList.toolActivity.completedViewImageMany', { count })
}

function compact(value: string, maxLength = 64): string {
  const singleLine = value.replace(/\s+/g, ' ').trim()
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength - 1)}…` : singleLine
}

/**
 * 提取 OpenAI / Gemini / Claude 思维短链摘要中的最新阶段小标题（如 `**核对路由配置**` 或 `### 核对路由配置`）。
 * 无结构化标题的普通原文思维链返回 `undefined`，避免把口语化推理碎片塞进折叠短行。
 */
export function extractThinkingSummaryHeadline(content: string): string | undefined {
  if (!content || !content.trim()) return undefined
  let inFence = false
  let latest: string | undefined
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (/^(?:```|~~~)/u.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence || !line) continue
    const headingMatch =
      /^(?:[-*+]\s+)?\*\*([^*\n]{2,80}?)\*\*(?:\s*$|(?:\s*[:：—–-]\s*|\s+)\S)/u.exec(line)
      ?? /^#{1,4}\s+([^\n]{2,80}?)\s*$/u.exec(line)
    const rawHeadline = headingMatch?.[1]
      ?.replace(/`([^`]+)`/gu, '$1')
      .replace(/\s+/gu, ' ')
      .replace(/[\s:：.。…—–-]+$/u, '')
      .trim()
    if (rawHeadline && rawHeadline.length >= 2) {
      latest = compact(rawHeadline, 42)
    }
  }
  return latest
}

function formatThinkingHeadlineLabel(base: string, headline: string | undefined): string {
  if (!headline) return base
  return `${base.replace(/[\s….。]+$/u, '')} · ${headline}`
}

function readUrlHost(value: string): string {
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'file:') {
      const base = decodeURIComponent(parsed.pathname).split('/').filter(Boolean).pop()
      return base ? compact(base, 48) : compact(value, 48)
    }
    return parsed.hostname || compact(value, 48)
  } catch {
    return compact(value, 48)
  }
}

export function describePendingToolTitle(
  step: ActivityStepDescriptor,
  t: Translator,
): { title: string; mono?: string; hasSpecificTitle: boolean } {
  const call = step.call
  if (step.kind === 'video' || step.kind === 'model3d' || step.kind === 'media') return { title: step.running, hasSpecificTitle: true }
  if (call.name === GENERATE_IMAGE_TOOL_NAME || resolveBuiltinToolLogicalName(call.name) === 'generate_image') {
    return { title: t('prototype.chat.imageGenComposingPrompt'), hasSpecificTitle: true }
  }
  const hasExplicitArgs = Boolean(call.arguments && Object.keys(call.arguments).length > 0)
  const streamingArgs = !hasExplicitArgs ? readStreamingToolArguments(call) : undefined
  const hasAnyArgs = hasExplicitArgs || Boolean(streamingArgs && Object.keys(streamingArgs).length > 0)
  if ((hasAnyArgs || step.mcp) && step.concrete) {
    return {
      title: step.runningTitle ?? step.running,
      ...(step.runningTitle ? { mono: step.mono } : {}),
      hasSpecificTitle: true,
    }
  }
  if (call.name === 'skills_read') return { title: t('messageList.action.preparingSkill'), hasSpecificTitle: true }
  if (call.name === 'apply_patch') return { title: t('messageList.action.preparingPatch'), hasSpecificTitle: true }
  if (['skill', 'mcp', 'goal', 'schedule', 'settings', 'agent', 'clarify', 'compaction', 'voice'].includes(step.kind)
    || ['run_code', 'read_program_result', 'wait_for_tools', 'get_context_remaining', 'edit_notebook'].includes(resolveBuiltinToolLogicalName(call.name))) {
    return { title: step.running, hasSpecificTitle: true }
  }
  if (typeof call.argumentsJson === 'string' && call.argumentsJson.trim().length > 1) {
    const logical = resolveBuiltinToolLogicalName(call.name)
    if (logical === 'file_edit') return { title: t('prototype.chat.preparingFileEdit'), hasSpecificTitle: true }
    if (logical === 'file_write') return { title: t('prototype.chat.preparingFileWrite'), hasSpecificTitle: true }
    if (logical === 'file_read') return { title: t('prototype.chat.preparingFileRead'), hasSpecificTitle: true }
    if (logical === 'view_image') return { title: t('messageList.toolActivity.runningViewImage'), hasSpecificTitle: true }
    if (step.kind === 'todo') return { title: t('prototype.chat.preparingTodo'), hasSpecificTitle: true }
    if (call.name === DELIVER_ARTIFACT_TOOL_NAME || call.name === PUBLISH_UI_TOOL_NAME) {
      return { title: t('messageList.toolActivity.runningDelivery'), hasSpecificTitle: true }
    }
  }
  return { title: t('prototype.chat.generatingToolArgs'), hasSpecificTitle: false }
}

/**
 * 网页工具由 Host 执行，`describeToolActivity` 只认识文件/命令类参数，这里补上网页读取与网页搜索的文案。
 * 父行聚合与展开后的子行都走这一个描述，父子才不会一个说「更新待办」、另一个说「todo_write · 已应用」。
 */
function buildActivityStep(call: ToolCall, t: Translator, tasks: readonly AgentTask[], workflows: readonly StageWorkflow[]): ActivityStepDescriptor {
  const hasExplicitArgs = Boolean(call.arguments && Object.keys(call.arguments).length > 0)
  const streamingArgs = call.status === 'pending' && !hasExplicitArgs
    ? readStreamingToolArguments(call)
    : undefined
  const effectiveCall = streamingArgs ? { ...call, arguments: streamingArgs } : call
  const memory = readToolCallProjectMemory(call.displayJson)
  if (memory) {
    return { call, kind: 'project-memory', target: memory.relativePath, concrete: true,
      running: t(memory.operation === 'read' ? 'projectMemory.activity.reading' : memory.operation === 'delete' ? 'projectMemory.activity.deleting' : 'projectMemory.activity.updating'),
      completed: t(`projectMemory.activity.${memory.operation}`),
      failed: t(memory.operation === 'read' ? 'projectMemory.activity.failedRead' : memory.operation === 'delete' ? 'projectMemory.activity.failedDelete' : 'projectMemory.activity.failedUpdate'),
    }
  }
  if (isStageWorkflowTool(call.name)) {
    const workflow = stageWorkflowForCall(call, workflows)
    const target = compact(workflow?.definition.title ?? (readArgument(effectiveCall, 'title') || localizeTool(call.name, t).label))
    const label = workflow ? `${target} · ${t(`prototype.workflow.status.${workflow.status}`)}` : t(`prototype.workflow.tool.${resolveBuiltinToolLogicalName(call.name)}` as TranslationKey)
    return { call, kind: 'workflow', target, concrete: Boolean(workflow || readArgument(effectiveCall, 'title')), running: label, completed: label,
      failed: t('prototype.workflow.toolFailed', { target }) }
  }
  if (isAgentTaskTool(call.name) && !isAsyncTaskActivityTool(call.name)) {
    const task = agentTaskForCall(call, tasks)
    const target = compact(task?.title ?? (readArgument(effectiveCall, 'title') || localizeTool(call.name, t).label))
    const label = task ? `${target} · ${t(agentTaskStatusKey(task))}` : t(`prototype.agentTask.tool.${resolveBuiltinToolLogicalName(call.name)}` as TranslationKey)
    return { call, kind: 'agent', target, concrete: Boolean(task || readArgument(effectiveCall, 'title')), running: label, completed: label,
      failed: t('prototype.agentTask.toolFailed', { target }) }
  }
  const logicalName = resolveBuiltinToolLogicalName(call.name)
  const recording = browserRecordingReceipt(call)
  if (recording) {
    const mediaKind = recording.hasAudio ? 'video' : 'clip'
    return {
      call,
      kind: 'media',
      mediaKind,
      target: recording.name,
      concrete: true,
      running: t('messageList.toolActivity.runningRecordClip'),
      completed: t(recording.hasAudio ? 'messageList.toolActivity.completedMediaVideo' : 'messageList.toolActivity.completedMediaClip'),
      parentLabel: t(recording.hasAudio ? 'messageList.toolActivity.completedMediaVideoOne' : 'messageList.toolActivity.completedMediaClipOne'),
      failed: t('messageList.toolActivity.failedMedia'),
    }
  }
  if (isRecordingActionCall(effectiveCall)) {
    return {
      call,
      kind: 'media',
      mediaKind: 'clip',
      target: localizeTool(call.name, t).label,
      concrete: false,
      running: t('messageList.toolActivity.runningRecordClip'),
      completed: t('messageList.toolActivity.completedMediaClip'),
      parentLabel: t('messageList.toolActivity.completedMediaClipOne'),
      failed: t('messageList.toolActivity.failedMedia'),
    }
  }
  if (isComputerUseToolName(logicalName)) {
    const rawTarget = readArgument(effectiveCall, 'title')
      || readArgument(effectiveCall, 'app')
      || readArgument(effectiveCall, 'op')
      || readArgument(effectiveCall, 'action')
      || readArgument(effectiveCall, 'window_id')
      || localizeTool(call.name, t).label
    const target = compact(rawTarget)
    return {
      call,
      kind: 'computer-use',
      target,
      concrete: Boolean(readArgument(effectiveCall, 'title') || readArgument(effectiveCall, 'app') || readArgument(effectiveCall, 'window_id')),
      running: t('messageList.toolActivity.runningComputerUse', { target }),
      completed: t('messageList.toolActivity.completedComputerUse', { target }),
      failed: t('messageList.toolActivity.failedComputerUse', { target }),
    }
  }
  const nestedMcpArgs = effectiveCall.name === 'access_mcp_service' && effectiveCall.arguments?.action === 'call'
    ? (isToolResultRecord(effectiveCall.arguments.arguments)
      ? effectiveCall.arguments.arguments
      : typeof effectiveCall.arguments.arguments_json === 'string'
        ? extractStreamingToolArguments(effectiveCall.arguments.arguments_json)
        : undefined)
    : undefined
  const browserArgsCall = nestedMcpArgs ? { ...effectiveCall, arguments: nestedMcpArgs } : effectiveCall
  const url = readArgument(browserArgsCall, 'url')
  if (isBrowserTool(call.name, call.displayJson)) {
    const rawBrowserAction = effectiveCall.name === 'access_mcp_service'
      ? (readArgument(browserArgsCall, 'action') || browserToolAction(effectiveCall).replace(/^.*browser_/, '') || readArgument(effectiveCall, 'tool_name').replace(/^.*browser_/, ''))
      : (readArgument(effectiveCall, 'action') || browserToolAction(effectiveCall).replace(/^.*browser_/, ''))
    const target = compact(readArgument(browserArgsCall, 'label') || (url ? readUrlHost(url) : rawBrowserAction || call.name))
    const data = readCompletedToolData(call)?.data
    return { call, kind: 'browser', target, concrete: Boolean(url || readArgument(browserArgsCall, 'label')), running: t(call.name === 'present_browser' ? 'messageList.toolActivity.runningBrowserPresentation' : 'messageList.toolActivity.runningBrowser', { target }),
      completed: call.name === 'present_browser' ? t(data?.reason === 'displayed' ? 'messageList.toolActivity.browserDisplayed' : data?.reason === 'target_unavailable' ? 'messageList.toolActivity.browserClosed' : 'messageList.toolActivity.browserReferenced') : t('messageList.toolActivity.completedBrowser', { target }),
      failed: t('messageList.toolActivity.failedBrowser', { target }) }
  }
  if (call.name === 'web_fetch' || (url && /fetch/i.test(call.name))) {
    const target = url ? readUrlHost(url) : ''
    return {
      call,
      kind: 'web',
      target,
      concrete: call.status !== 'pending' || Boolean(url),
      running: t('messageList.toolActivity.runningWebFetch', { target }).trimEnd(),
      completed: t('messageList.toolActivity.completedWebFetch', { target }).trimEnd(),
      failed: target ? t('messageList.toolActivity.failedWebFetch', { target }) : t('messageList.action.genericFailed', { action: localizeTool(call.name, t).label }),
    }
  }
  if (call.name === 'web_search') {
    const rawQuery = readArgument(effectiveCall, 'query')
    const target = compact(rawQuery)
    const data = readCompletedToolData(call)?.data
    const provider = isToolResultRecord(data?.provider) ? data.provider : undefined
    const providerId = typeof provider?.providerId === 'string' ? provider.providerId : typeof data?.providerId === 'string' ? data.providerId : undefined
    const providerLabel = providerId === 'brave' ? 'Brave' : typeof provider?.displayName === 'string' ? provider.displayName : providerId
    return {
      call,
      kind: 'search',
      target,
      concrete: call.status !== 'pending' || Boolean(rawQuery),
      running: t('messageList.toolActivity.runningWebSearch', { target }).trimEnd(),
      completed: `${t('messageList.toolActivity.completedWebSearch', { target }).trimEnd()}${providerLabel ? ` · ${providerLabel}` : ''}`,
      failed: target ? t('messageList.toolActivity.failedWebSearch', { target }) : t('messageList.action.genericFailed', { action: localizeTool(call.name, t).label }),
    }
  }
  const activity = describeToolActivity(effectiveCall, t)
  const inferredKind: ActivityRunKind = activity.kind === 'runtime' && (logicalName === 'file_edit' || logicalName === 'file_write')
    ? 'edit'
    : activity.kind
  // 待办的父行片段带上进度（W14.2）：收着的时候光看那一句「已更新待办」看不出做到哪了。
  // 清单解析不出行（还在生成参数 / 这次是清空）就退回不带数的那句，不报 0/0。
  const todoRows = activity.kind === 'todo' ? buildRuntimeTodoToolPreview(effectiveCall, undefined)?.rows ?? [] : []
  const completedLabel = todoRows.length > 0
    ? t('messageList.toolActivity.completedTodoCount', { completed: todoRows.filter((row) => row.status === 'completed').length, total: todoRows.length })
    : activity.completedLabel
  return {
    call,
    kind: inferredKind,
    ...(activity.mediaKind ? { mediaKind: activity.mediaKind } : {}),
    mcp: activity.mcp,
    parentLabel: activity.parentLabel,
    target: activity.compactTarget ?? activity.target ?? call.name,
    concrete: Boolean(activity.concreteTarget),
    running: activity.runningLabel,
    completed: completedLabel,
    failed: activity.failedLabel,
    ...(activity.kind === 'command' && activity.monoTarget
      ? {
        mono: activity.monoTarget,
        runningTitle: t('messageList.toolActivity.runningCommandOnly'),
        completedTitle: t('messageList.toolActivity.completedCommandOnly'),
      }
      : {}),
  }
}

const SETTLEMENT_LABEL_KEYS = {
  indeterminate: 'messageList.toolActivity.resultUnknown',
  approval_denied: 'messageList.toolActivity.approvalDenied',
  cancelled: 'messageList.toolActivity.cancelled',
  cancelled_before_execution: 'messageList.toolActivity.cancelledBeforeExecution',
  not_started: 'messageList.toolActivity.notStarted',
} as const

export function describeActivityStep(call: ToolCall, t: Translator, tasks: readonly AgentTask[] = [], workflows: readonly StageWorkflow[] = []): ActivityStepDescriptor {
  const step = buildActivityStep(call, t, tasks, workflows)
  const settlement = call.status === 'failed' ? readToolCallDisplayData(call.displayJson)?.settlement : undefined
  if (!settlement) return step
  if (step.kind === 'model3d' && settlement === 'cancelled') {
    const stopped = t('messageList.toolActivity.model3dStopped')
    return { ...step, settlementLabel: stopped, failed: stopped }
  }
  const settlementLabel = t(SETTLEMENT_LABEL_KEYS[settlement])
  return { ...step, settlementLabel, failed: step.mono ? settlementLabel : `${step.target} · ${settlementLabel}` }
}

function describeManySteps(kind: ActivityRunKind, steps: ActivityStepDescriptor[], t: Translator): string {
  const count = steps.length
  switch (kind) {
    case 'skill': {
      const ids = steps.map(({ call }) => call.name === 'skills_read' && readArgument(call, 'id') && JSON.stringify([readArgument(call, 'scope'), readArgument(call, 'id')]))
      return ids.every(Boolean) ? t('messageList.action.readSkills', { count: new Set(ids).size }) : t('messageList.action.skillActions', { count })
    }
    case 'mcp': {
      const servers = steps.map(step => step.mcp ?? { serverId: readArgument(step.call, 'server_id'), serverName: step.target })
      const first = servers[0]
      return first?.serverId && servers.every(server => server.serverId === first.serverId)
        ? t('messageList.toolActivity.completedMcp', { server: first.serverName }) : t('messageList.action.externalTools', { count })
    }
    case 'goal': return t('messageList.action.goalUpdates', { count })
    case 'schedule': return t('messageList.action.scheduleActions', { count })
    case 'settings': return t('messageList.action.settingsUpdates', { count })
    case 'voice': return t('messageList.action.voiceActions', { count })
    case 'delete': return t('messageList.action.deleteActions', { count })
    case 'clarify': return t('messageList.toolActivity.clarificationRounds', { count })
    case 'compaction': return t('messageList.compactionCompleteMany', { count })
    case 'project-memory': return [...new Set(steps.map(step => step.call.status === 'failed' ? step.failed : step.completed))].join(' · ')
    case 'workflow': return t('prototype.workflow.activitiesMany', { count })
    case 'agent': return t('prototype.agentTask.activitiesMany', { count })
    case 'web': return t('messageList.toolActivity.completedWebFetchMany', { count })
    case 'browser': return t('messageList.toolActivity.completedBrowserMany', { count })
    case 'computer-use': return t('messageList.toolActivity.completedComputerUseMany', { count })
    case 'search': return t('messageList.toolActivity.completedSearchMany', { count })
    // 每一次读取都点得出具体文件时才敢报文件数；否则只报动作次数，不猜影响了几个文件。
    case 'read': return steps.every((step) => step.concrete)
      ? t('messageList.toolActivity.completedReadFiles', { count: new Set(steps.map((step) => step.target)).size })
      : t('messageList.toolActivity.completedReadMany', { count })
    case 'video': return t('messageList.toolActivity.completedVideoGenerationMany', { count })
    case 'media': {
      const kinds = new Set(steps.map(step => step.mediaKind ?? 'video'))
      if (kinds.size === 1) {
        const only = [...kinds][0]
        if (only === 'audio') return t('messageList.toolActivity.completedMediaAudioMany', { count })
        if (only === 'clip') return t('messageList.toolActivity.completedMediaClipMany', { count })
        return t('messageList.toolActivity.completedMediaVideoMany', { count })
      }
      return t('messageList.toolActivity.completedMediaMixedMany', { count })
    }
    case 'model3d': return t('messageList.toolActivity.completedModel3dGenerationMany', { count })
    case 'image': return steps.every(step => step.call.name === GENERATE_IMAGE_TOOL_NAME || resolveBuiltinToolLogicalName(step.call.name) === 'generate_image')
      ? t('messageList.toolActivity.completedImageGenerationMany', { count })
      : steps.some(step => step.call.name === GENERATE_IMAGE_TOOL_NAME || resolveBuiltinToolLogicalName(step.call.name) === 'generate_image')
        ? t('messageList.action.imageActions', { count })
        : describeCompletedViewImages(steps, t)
    case 'edit': return steps.every(step => step.concrete)
      ? t('messageList.toolActivity.completedEditMany', { count: new Set(steps.map(step => step.target)).size })
      : t('messageList.action.editActions', { count })
    case 'command': return t('messageList.toolActivity.completedCommandMany', { count })
    case 'plan': return t('messageList.toolActivity.completedPlanMany', { count })
    case 'todo': return t('messageList.toolActivity.completedTodoMany', { count })
    case 'delivery': return t('messageList.toolActivity.completedDeliveryMany', { count })
    default: return t('messageList.toolActivity.completedRuntimeMany', { count })
  }
}

const PRIORITY: readonly (readonly ActivityRunKind[])[] = [
  ['workflow'], ['agent'], ['edit', 'delete'], ['delivery'], ['image', 'video', 'media', 'model3d', 'voice'], ['browser', 'computer-use'],
  ['mcp'], ['command'], ['skill'], ['goal', 'schedule', 'clarify', 'todo', 'plan'], ['project-memory'],
  ['web'], ['search'], ['read'], ['compaction'], ['settings'], ['runtime'], ['thinking'],
]

export function runtimeActivityKind(item: RuntimeCapabilityChainItem): ActivityRunKind {
  const kind = getRuntimeShortLineKind(item)
  if (kind === 'glob' || kind === 'list') return 'search'
  if (kind === 'verify') return 'command'
  if (kind === 'create' || kind === 'move' || kind === 'rename') return 'edit'
  if (item.capabilityName === GENERATE_IMAGE_TOOL_NAME || item.capabilityName === 'view_image') return 'image'
  if (item.capabilityName === 'generate_video') return 'video'
  if (item.capabilityName === 'generate_3d') return 'model3d'
  if (item.capabilityName === 'transcribe_media') return 'voice'
  return kind
}

function collectSteps(items: readonly ActivityTimelineItem[], t: Translator, tasks: readonly AgentTask[] = [], workflows: readonly StageWorkflow[] = []) {
  const steps: ActivityStepDescriptor[] = []
  const runtime: RuntimeCapabilityChainItem[] = []
  let kind: ActivityRunKind = 'runtime', priority = PRIORITY.length
  let running: { kind: ActivityRunKind; step?: ActivityStepDescriptor; label?: string } | undefined
  const parentsWithChildren = new Set<string>()
  for (const item of items) {
    if (item.type !== 'tool-call' && item.type !== 'tool-group' && item.type !== 'plan-tool-chain') continue
    for (const call of item.type === 'tool-call' ? [item.toolCall] : item.toolCalls) {
      if (call.parentCallId) parentsWithChildren.add(call.parentCallId)
    }
  }
  const observe = (candidate: ActivityRunKind) => {
    const rank = PRIORITY.findIndex(group => group.includes(candidate))
    if (rank < priority) { kind = candidate; priority = rank }
  }
  for (const item of items) {
    if (item.type === 'runtime-capability-chain') {
      for (const entry of item.items) {
        runtime.push(entry)
        const kind = runtimeActivityKind(entry)
        observe(kind)
        if (getRuntimeCapabilityItemState(entry) === 'running') running = { kind, label: describeRuntimeCapabilityShortLine(entry, t).label }
      }
    } else if (item.type === 'provider_activity') {
      const kind = item.activity.action === 'open_page' || item.activity.action === 'find_in_page' ? 'web' : 'search'
      observe(kind)
      if (providerActivityIsRunning(item.activity)) running = { kind, label: describeProviderActivity(item.activity, t) }
    } else if (item.type === 'thinking' || item.type === 'context-compaction') {
      observe(item.type === 'thinking' ? 'thinking' : 'compaction')
    } else {
      for (const call of item.type === 'tool-call' ? [item.toolCall] : item.toolCalls) {
        if (!isRunningToolCall(call) && call.status === 'completed'
          && resolveBuiltinToolLogicalName(call.name) === 'run_code'
          && parentsWithChildren.has(call.id)) {
          continue
        }
        const step = describeActivityStep(call, t, tasks, workflows)
        steps.push(step)
        observe(step.kind)
        if (isRunningToolCall(call)) running = { kind: step.kind, step }
      }
    }
  }
  return { steps, runtime, kind: kind as ActivityRunKind, running }
}

/**
 * 折叠态短行：进行中显示当前那一步的进行态文案；完成后按「已思考 · 已搜索网页 X · 已读取 2 个网页」聚合。
 * `streaming` 表示这段活动位于仍在生成的回复末尾，此时结尾的思考显示为「正在思考…」。
 */
export function describeActivityRun(
  rawItems: readonly ActivityTimelineItem[],
  t: Translator,
  options: { streaming?: boolean; expanded?: boolean; agentTasks?: readonly AgentTask[]; workflows?: readonly StageWorkflow[] } = {},
): ActivityRunSummary {
  const items = coalesceCommandPollTimelineItems(rawItems)
  const hasThinking = items.some((item) => item.type === 'thinking')
  let thinkingHeadline: string | undefined
  for (const item of items) {
    if (item.type !== 'thinking') continue
    const candidate = extractThinkingSummaryHeadline(item.content)
    if (candidate) thinkingHeadline = candidate
  }
  const collected = collectSteps(items, t, options.agentTasks, options.workflows)
  const { kind } = collected
  const streamingThought = options.streaming && items.at(-1)?.type === 'thinking'
  // 展开后的导轨已列出运行步骤。父行汇总已落定的活动，同时继续显示运行态。
  const aggregateRunning = options.expanded && (streamingThought || Boolean(collected.running))
    && (items.length > 1 || collected.steps.length > 1 || collected.runtime.length > 1)
  const running = aggregateRunning ? undefined : collected.running
  const steps = aggregateRunning ? collected.steps.filter(step => !isRunningToolCall(step.call)) : collected.steps
  const runtime = aggregateRunning ? collected.runtime.filter(entry => getRuntimeCapabilityItemState(entry) !== 'running') : collected.runtime
  const agentSteps = steps.filter(step => step.kind === 'agent')
  const native = describeAgentTaskCalls(agentSteps.filter(step => !isAsyncTaskActivityTool(step.call.name)
    || step.call.name === 'followup_agent_task').map(step => step.call), options.agentTasks ?? [], t)
  const referencedWorkflows = new Map(steps.filter(step => step.kind === 'workflow').flatMap(step => {
    const workflow = stageWorkflowForCall(step.call, options.workflows ?? [])
    return workflow ? [[workflow.id, workflow] as const] : []
  }))
  const workflowStates = new Map<StageWorkflow['status'], number>()
  let nodeFailures = 0
  for (const workflow of referencedWorkflows.values()) {
    nodeFailures += workflow.nodes.filter(node => node.status === 'failed').length
    if (workflow.status !== 'running' && workflow.status !== 'completed') workflowStates.set(workflow.status, (workflowStates.get(workflow.status) ?? 0) + 1)
  }
  const finish = (summary: ActivityRunSummary, nativeStatusIncluded = false, workflowStatusIncluded = false): ActivityRunSummary => ({
    ...summary, title: [summary.title, ...(nativeStatusIncluded ? [] : native.attention),
      ...(workflowStatusIncluded ? [] : [...workflowStates].map(([status, count]) => t('prototype.workflow.statusCount', { count, status: t(`prototype.workflow.status.${status}`) }))),
      ...(nodeFailures ? [t('prototype.workflow.nodeFailures', { count: nodeFailures })] : [])].join(' · '),
    state: aggregateRunning || summary.state === 'running' ? 'running' : native.failed || nodeFailures || workflowStates.has('failed') ? 'error' : summary.state,
  })
  const providerActivities = items.flatMap((item) => item.type === 'provider_activity' && !(aggregateRunning && providerActivityIsRunning(item.activity)) ? [item.activity] : [])
  const compactionCount = items.filter((item) => item.type === 'context-compaction').length
  if (streamingThought && !aggregateRunning) {
    return finish({
      title: formatThinkingHeadlineLabel(t('prototype.chat.thinkingLive'), thinkingHeadline),
      state: 'running',
      hasThinking,
      kind: 'thinking',
    })
  }
  if (running?.label) return finish({ title: running.label, state: 'running', hasThinking, kind: running.kind })
  const runningStep = running?.step
  if (runningStep) {
    const kind = runningStep.kind
    if (runningStep.call.name === 'view_image') {
      const runningImages = steps.filter((step) => step.call.name === 'view_image' && isRunningToolCall(step.call))
      if (runningImages.length > 1) {
        return finish({
          title: t('messageList.toolActivity.runningViewImageMany', { count: runningImages.length }),
          state: 'running',
          hasThinking,
          kind,
        })
      }
    }
    if (kind === 'video' || kind === 'model3d') {
      const count = steps.filter(step => step.kind === kind && isRunningToolCall(step.call)).length
      if (count > 1) return finish({
        title: t(kind === 'video' ? 'messageList.toolActivity.runningVideoGenerationMany' : 'messageList.toolActivity.runningModel3dGenerationMany', { count }),
        state: 'running', hasThinking, kind,
      })
    }
    if (runningStep.call.name === GENERATE_IMAGE_TOOL_NAME || resolveBuiltinToolLogicalName(runningStep.call.name) === 'generate_image') {
      const runningGenerations = steps.filter(
        (step) => (step.call.name === GENERATE_IMAGE_TOOL_NAME || resolveBuiltinToolLogicalName(step.call.name) === 'generate_image') && isRunningToolCall(step.call),
      )
      if (runningGenerations.length > 1) {
        return finish({
          title: t('messageList.toolActivity.runningImageGenerationMany', { count: runningGenerations.length }),
          state: 'running',
          hasThinking,
          kind,
        })
      }
    }
    if (runningStep.call.status === 'pending') {
      const pending = describePendingToolTitle(runningStep, t)
      return finish({
        title: pending.title,
        ...(pending.mono ? { mono: pending.mono } : {}),
        state: 'running',
        hasThinking,
        kind,
      })
    }
    const progress = describeToolProgress(runningStep.call, t, 'compact')
    return finish({
      title: runningStep.runningTitle ?? runningStep.running,
      ...(progress ? { progress } : {}),
      ...(runningStep.runningTitle ? { mono: runningStep.mono } : {}),
      state: 'running',
      hasThinking,
      kind,
    }, false, runningStep.kind === 'workflow' && referencedWorkflows.size === 1)
  }
  const activeWorkflows = new Map([...referencedWorkflows].filter(([, workflow]) => isStageWorkflowActive(workflow)))
  if (!aggregateRunning && activeWorkflows.size) {
    const workflow = [...activeWorkflows.values()][0]!
    return finish({ title: activeWorkflows.size === 1 ? `${compact(workflow.definition.title)} · ${t(`prototype.workflow.status.${workflow.status}`)}`
      : t('prototype.workflow.activitiesMany', { count: activeWorkflows.size }), state: [...activeWorkflows.values()].some(isStageWorkflowWorking) ? 'running' : 'done', hasThinking, kind: 'workflow' }, false, referencedWorkflows.size === 1)
  }
  if (!aggregateRunning && native.tasks.some(task => task.executions.some(execution => isAgentExecutionActive(execution.status)))) {
    const single = native.tasks.length === 1, task = native.tasks[0]!
    return finish({ title: single ? `${compact(task.title)} · ${t(agentTaskStatusKey(task))}`
      : summaryParts([...native.segments, ...native.status], t).parts.join(' · '),
      state: native.working ? 'running' : 'done', hasThinking, kind: native.working ? 'agent' : kind }, single)
  }

  const segments: SummarySegment[] = []
  // 纯思考始终保留摘要；混合工具段在模型输出了结构化思维短链小标题时也在收起态透出该标题。
  const pureThinking = hasThinking && steps.length === 0 && runtime.length === 0 && providerActivities.length === 0 && compactionCount === 0
  if (pureThinking) {
    const baseLabel = t(streamingThought ? 'prototype.chat.thinkingLive' : 'prototype.chat.thought')
    segments.push({
      label: options.expanded ? baseLabel : formatThinkingHeadlineLabel(baseLabel, thinkingHeadline),
      count: 1,
    })
  } else if (hasThinking && thinkingHeadline && !options.expanded) {
    segments.push({
      label: formatThinkingHeadlineLabel(t('prototype.chat.thought'), thinkingHeadline),
      count: 1,
    })
  }
  const byKind = new Map<ActivityRunKind, ActivityStepDescriptor[]>()
  for (const step of steps) {
    const group = byKind.get(step.kind)
    if (group) group.push(step)
    else byKind.set(step.kind, [step])
  }
  for (const [stepKind, group] of byKind) {
    if (stepKind === 'agent' && group.length > 1 && native.segments.length && group.every(step => !isAsyncTaskActivityTool(step.call.name) || step.call.name === 'followup_agent_task')) { segments.push(...native.segments); continue }
    const completed = group.filter(step => step.call.status !== 'failed')
    const label = completed.length > 1 ? describeManySteps(stepKind, completed, t)
      : completed[0]?.parentLabel ?? completed[0]?.completed ?? group[0]!.failed
    segments.push({
      label,
      count: group.length,
      nativeStatusIncluded: stepKind === 'agent' && group.length === 1 && group[0].call.status !== 'failed' && native.tasks.length === 1,
      workflowStatusIncluded: stepKind === 'workflow' && group.length === 1 && group[0].call.status !== 'failed' && referencedWorkflows.size === 1,
    })
  }
  if (compactionCount > 0) {
    segments.push({
      label: compactionCount === 1 ? t('messageList.compactionComplete') : t('messageList.compactionCompleteMany', { count: compactionCount }),
      count: compactionCount,
    })
  }
  if (runtime.length > 0) segments.push({ label: summarizeRuntimeCapabilityShortLine(runtime, t).label, count: runtime.length })
  const byProviderLabel = new Map<string, number>()
  for (const activity of providerActivities) {
    const label = describeProviderActivity(activity, t)
    byProviderLabel.set(label, (byProviderLabel.get(label) ?? 0) + 1)
  }
  for (const [label, count] of byProviderLabel) segments.push({ label, count })
  if (aggregateRunning && segments.length === 0) segments.push({ label: t('prototype.chat.activityTools'), count: 1 })

  // 装不下就砍到两段，末位换成「另 N 项活动」——N 数的是被砍掉那些片段里的活动条数，不是片段数。
  const summarized = summaryParts(segments, t), parts = summarized.parts

  const settlements = new Set(steps.flatMap(step => step.settlementLabel ? [step.settlementLabel] : []))
  const failedCount = steps.filter(step => step.call.status === 'failed' && !step.settlementLabel).length
    + runtime.filter((item) => getRuntimeCapabilityItemState(item) === 'failed').length
    + providerActivities.filter(providerActivityHasError).length
  // 异常不占三段预算：摘要可以省，仍需用户处理的状态不能因此消失。
  if (failedCount > 0 && steps.length + runtime.length > 1) {
    parts.push(t('messageList.toolGroup.failedBadge', { count: failedCount }))
  }
  for (const label of settlements) if (!parts.some(part => part.includes(label))) parts.push(label)
  return finish({ title: parts.join(' · '), state: failedCount > 0 || settlements.size > 0 ? 'error' : 'done', hasThinking, kind },
    summarized.shown.some(segment => segment.nativeStatusIncluded), summarized.shown.some(segment => segment.workflowStatusIncluded))
}
