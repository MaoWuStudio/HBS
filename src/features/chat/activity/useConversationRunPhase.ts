// SPDX-License-Identifier: MPL-2.0
import { useMemo } from 'react'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import type { AgentTaskExecution } from '@shared/agents/agentTasks'
import type { TranslationKey } from '@shared/i18n/core'
import { DELIVER_ARTIFACT_TOOL_NAME } from '@shared/chat/chatArtifactDelivery'
import { PUBLISH_UI_TOOL_NAME } from '@shared/chat/chatUiArtifactDelivery'
import {
  GENERATE_IMAGE_TOOL_NAME,
  TRANSCRIBE_MEDIA_TOOL_NAME,
} from '@shared/contracts/modalityRouting'
import { classifyCommandForDisplay } from '@shared/commands/classifyCommandForDisplay'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { normalizeProviderRecoveryState } from '@shared/providers/providerRecovery'
import { getRuntimeCapabilityChainItems, type RuntimeCapabilityChainItem } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { readToolCallDisplayProgress, readToolCallProjectMemory } from '@shared/runtime/readback/toolCallDisplay'
import { isRuntimeTodoUpdateToolName } from '@shared/runtime/runtimeTodos'
import { UPDATE_SETTINGS_TOOL_NAME } from '@shared/settings/settingsOperations'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { resolveCanonicalToolWireName } from '@shared/tools/canonicalToolRegistry'
import { localizeTool } from '@shared/tools/toolUserPresentation'
import { isAgentTaskTool } from '@/features/agent/agentTaskPresentation'
import { isStageWorkflowTool } from '@/features/agent/stageWorkflowPresentation'
import { useBrowserPageState, browserPageViews } from '@/features/browser/browserPageState'
import { isBrowserTool } from '@/features/browser/browserToolPresentation'
import { useSessionConversationInterruptions } from '@/frontend-runtime/SessionConversationRuntime'
import { useChatTurnControl } from '@/features/chat/turn-control/useChatTurnControl'
import { useApprovalReviewLookup } from '@/features/chat/message-list/ApprovalReviewContext'
import { appResourceLabel } from '@/features/chat/message-list/appResourcePresentation'
import { isFileBatchTool } from '@/features/chat/message-list/fileBatchPresentation'
import {
  describeToolCallTitle,
  describeToolProgress,
  runningGenerationTitle,
  readStreamingToolArguments,
  isRecord,
  isRunningToolCall,
  readString,
  unwrapCatalogInvocationCall,
  type Translator,
} from '@/features/chat/message-list/toolCallPresentation'
import { getRuntimeCapabilityItemState, getRuntimeShortLineKind } from '@/features/runtime/runtimeCapabilityShortLine'
import { isPlanToolCall } from './chatRenderParts'
import { mcpActivityIdentity } from './mcpActivityIdentity'
import { describeProviderActivity, providerActivityIsRunning, readMessageProviderActivities } from './providerActivityPresentation'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const SKILL_ACTION_STATUS_KEYS: Readonly<Record<string, TranslationKey>> = {
  install: 'messageList.action.installSkill.running',
  update: 'messageList.action.updateSkill.running',
  enable: 'messageList.action.enableSkill.running',
  disable: 'messageList.action.disableSkill.running',
  uninstall: 'messageList.action.removeSkill.running',
  verify: 'messageList.action.verifySkill.running',
  list: 'messageList.action.listSkills.running',
  clear_data: 'messageList.action.clearSkill.running',
}

const SCHEDULE_ACTION_STATUS_KEYS: Readonly<Record<string, TranslationKey>> = {
  create: 'messageList.action.createSchedule.running',
  list: 'messageList.action.listSchedule.running',
  update: 'messageList.action.updateSchedule.running',
  resume: 'messageList.action.resumeSchedule.running',
  pause: 'messageList.action.pauseSchedule.running',
  delete: 'messageList.action.deleteSchedule.running',
}

const NAMED_TOOL_STATUS_KEYS: Readonly<Record<string, TranslationKey>> = {
  get_goal: 'messageList.action.getGoal.running',
  create_goal: 'messageList.action.createGoal.running',
  update_goal: 'messageList.action.updateGoal.running',
  configure_service: 'messageList.action.service.running',
  configure_provider: 'messageList.action.provider.running',
  configure_agent: 'messageList.action.agentSettings.running',
  manage_local_models: 'messageList.action.ollama.running',
  manage_plugins: 'messageList.action.plugins.running',
  run_code: 'messageList.action.toolScript.running',
  read_program_result: 'messageList.action.toolResult.running',
  wait_for_tools: 'messageList.action.waitTools.running',
  new_context: 'messageList.action.compact.running',
  get_context_remaining: 'messageList.action.usage.running',
  edit_notebook: 'messageList.action.notebook.running',
  followup_agent_task: 'messageList.action.followup.running',
  followup_agent: 'messageList.action.followup.running',
  wait_for_activity: 'messageList.action.waitActivity.running',
  read_task_result: 'messageList.action.taskResult.running',
  transfer_task_service: 'messageList.action.transfer.running',
  control_task_worktree: 'messageList.action.worktree.running',
}

const TASK_ACTIVITY_KIND_KEYS: Readonly<Record<string, TranslationKey>> = {
  profiles: 'messageList.action.profiles.running',
  agents: 'messageList.action.agents.running',
  workflows: 'messageList.action.workflows.running',
  commands: 'messageList.action.commands.running',
  inbox: 'messageList.action.inbox.running',
  worktrees: 'messageList.action.worktrees.running',
}

function lookupStatusKey(
  table: Readonly<Record<string, TranslationKey>>,
  key: string | undefined,
  fallback: TranslationKey,
): TranslationKey {
  return key && Object.hasOwn(table, key) ? table[key]! : fallback
}

function readArgString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = readString(args[key])
    if (value) return value
  }
  return undefined
}

function normalizeLogicalToolName(rawName: string): string {
  if (rawName === 'write_stdin') return 'task_output'
  if (rawName === 'delete') return 'file_delete'
  if (rawName === 'read_file') return 'file_read'
  return resolveBuiltinToolLogicalName(rawName)
}

function withSearchProgress(base: string, call: ToolCall, t: Translator): string {
  const progress = readToolCallDisplayProgress(call.displayJson)
  if (progress?.kind !== 'file_search') return base
  const detail = describeToolProgress(call, t, 'compact')
  return detail ? `${base} · ${detail}` : base
}

/** 尾行只按活动类型与状态追踪进展，不重复上方活动流的具体对象与参数明细。 */
function describeLiveToolStatus(rawCall: ToolCall, t: Translator): string {
  const call = unwrapCatalogInvocationCall(rawCall) ?? rawCall
  const hasExplicitArgs = Boolean(call.arguments && Object.keys(call.arguments).length > 0)
  const streamingArgs = call.status === 'pending' && !hasExplicitArgs
    ? readStreamingToolArguments(call)
    : undefined
  const args = hasExplicitArgs ? call.arguments! : (streamingArgs ?? {})
  const pending = call.status === 'pending'

  const memory = readToolCallProjectMemory(call.displayJson)
  if (memory) {
    return t(memory.operation === 'read'
      ? 'projectMemory.activity.reading'
      : memory.operation === 'delete'
        ? 'projectMemory.activity.deleting'
        : 'projectMemory.activity.updating')
  }

  const rawName = call.name
  const lowerName = rawName.toLowerCase()
  const logicalName = normalizeLogicalToolName(rawName)

  if (logicalName === 'generate_audio' || logicalName === 'generate_video' || logicalName === 'generate_3d') return runningGenerationTitle(call, t)
  if (rawName === GENERATE_IMAGE_TOOL_NAME) {
    if (pending) return t('prototype.chat.imageGenComposingPrompt')
    const progress = readToolCallDisplayProgress(call.displayJson)
    if (progress?.kind === 'image_generation') {
      return describeToolProgress(call, t, 'compact') ?? t('messageList.toolActivity.runningImageGeneration')
    }
    return t('messageList.toolActivity.runningImageGeneration')
  }

  if (isStageWorkflowTool(rawName)) {
    if (logicalName === 'start_workflow') return t('prototype.workflow.starting')
    if (logicalName === 'wait_workflow' || logicalName === 'get_workflow' || logicalName === 'inspect_workflows') {
      return t('messageList.action.workflows.running')
    }
    return t('messageList.liveStatus.controlWorkflow')
  }

  if (isAgentTaskTool(rawName)) {
    if (logicalName === 'list_task_activity') {
      const kind = readArgString(args, 'kind')
      return t(lookupStatusKey(TASK_ACTIVITY_KIND_KEYS, kind, 'messageList.action.activity.running'))
    }
    if (Object.hasOwn(NAMED_TOOL_STATUS_KEYS, logicalName)) {
      return t(NAMED_TOOL_STATUS_KEYS[logicalName]!)
    }
    if (logicalName === 'spawn_agent') return t('messageList.liveStatus.spawnAgent')
    if (logicalName === 'interrupt_agent') return t('messageList.liveStatus.interruptAgent')
    if (logicalName === 'send_agent_message') return t('messageList.liveStatus.messageAgent')
    return t('messageList.action.agents.running')
  }

  if (isComputerUseToolName(logicalName)) {
    return t('messageList.liveStatus.computerUse')
  }

  if (isBrowserTool(rawName, call.displayJson)) {
    return t(rawName === 'present_browser' ? 'messageList.liveStatus.presentBrowser' : 'prototype.workbenchData.browserActing')
  }

  if (rawName === 'web_fetch' || (Boolean(readArgString(args, 'url')) && /fetch/i.test(rawName))) {
    return t('messageList.liveStatus.webFetch')
  }
  if (rawName === 'web_search') {
    return t('messageList.liveStatus.webSearch')
  }

  if (mcpActivityIdentity(call) || rawName === 'access_mcp_service' || /^mcp_[0-9a-f]{32}$/u.test(rawName)) {
    if (rawName === 'access_mcp_service' && args.action === 'list') {
      return t('messageList.action.mcpList.running')
    }
    return t('messageList.liveStatus.mcpCall')
  }

  if (rawName === 'ask_user_question') return t('messageList.toolActivity.runningClarification')
  if (isFileBatchTool(rawName)) {
    if (logicalName === 'file_delete') return t('messageList.liveStatus.deleteFile')
    if (logicalName === 'file_move') return t('messageList.liveStatus.moveFile')
    return t('files.batch.running')
  }
  if (logicalName === UPDATE_SETTINGS_TOOL_NAME) {
    return t(Array.isArray(args.changes) && args.changes.length ? 'settings.change.running' : 'settings.change.reading')
  }
  if (rawName === DELIVER_ARTIFACT_TOOL_NAME || rawName === PUBLISH_UI_TOOL_NAME) {
    return t('messageList.toolActivity.runningDelivery')
  }
  if (logicalName === 'view_image' || lowerName === 'view_image') return t('messageList.toolActivity.runningViewImage')
  if (rawName === TRANSCRIBE_MEDIA_TOOL_NAME) return t('messageList.toolActivity.runningTranscribeMedia')
  if (isRuntimeTodoUpdateToolName(rawName)) return t('prototype.chat.preparingTodo')

  if (logicalName === 'skills_read') {
    return t(pending ? 'messageList.action.preparingSkill' : 'messageList.action.readSkill.running')
  }
  if (logicalName === 'skills_list') {
    return t(readArgString(args, 'query') ? 'messageList.action.findSkill.running' : 'messageList.action.listSkills.running')
  }
  if (logicalName === 'manage_skills') {
    const action = args.action === 'set_enabled' && typeof args.enabled === 'boolean'
      ? (args.enabled ? 'enable' : 'disable')
      : readArgString(args, 'action')
    return t(lookupStatusKey(SKILL_ACTION_STATUS_KEYS, action, 'messageList.action.manageSkill.running'))
  }
  if (logicalName === 'schedule' || logicalName === 'schedule_list' || logicalName === 'schedule_create' || logicalName === 'schedule_update') {
    const action = readArgString(args, 'action') ?? logicalName.slice('schedule_'.length)
    return t(lookupStatusKey(SCHEDULE_ACTION_STATUS_KEYS, action, 'messageList.action.manageSchedule.running'))
  }
  if (logicalName === 'apply_patch') {
    return t(pending ? 'messageList.action.preparingPatch' : 'messageList.action.patch.running')
  }
  if (Object.hasOwn(NAMED_TOOL_STATUS_KEYS, logicalName)) {
    return t(NAMED_TOOL_STATUS_KEYS[logicalName]!)
  }

  const resourceAction = logicalName === 'file_read' ? 'read' : logicalName === 'glob_files' ? 'list' : logicalName === 'search_files' ? 'search' : undefined
  if (resourceAction) {
    const resource = appResourceLabel(args.path, resourceAction, false, t)
    if (resource) return resourceAction === 'search' ? withSearchProgress(resource, call, t) : resource
  }

  if (logicalName === 'lsp') return t('messageList.liveStatus.queryLsp')
  if (logicalName === 'task_output' && !readArgString(args, 'command', 'cmd')) {
    if (args.terminate === true || args.kill === true) return t('messageList.liveStatus.controlCommandStop')
    if (typeof args.chars === 'string' && args.chars.length > 0) return t('messageList.liveStatus.controlCommandInput')
    return t('messageList.liveStatus.controlCommandPoll')
  }

  if (logicalName === 'file_edit') return t(pending ? 'prototype.chat.preparingFileEdit' : 'messageList.liveStatus.editFile')
  if (logicalName === 'file_write') return t(pending ? 'prototype.chat.preparingFileWrite' : 'messageList.liveStatus.writeFile')
  if (logicalName === 'file_read') return t(pending ? 'prototype.chat.preparingFileRead' : 'messageList.liveStatus.readFile')
  if (logicalName === 'glob_files') return t('messageList.toolActivity.runningGlob')
  if (logicalName === 'list_files') return t('messageList.liveStatus.listFiles')
  if (logicalName === 'search_files') return withSearchProgress(t('messageList.liveStatus.searchContent'), call, t)

  if (
    logicalName === 'run_command'
    || logicalName === 'run_read_only_command'
    || (logicalName !== 'run_code' && /(^|[_-])(bash|exec|run|shell|command)([_-]|$)/u.test(lowerName))
  ) {
    const command = readArgString(args, 'command', 'cmd')
    if (command) {
      const classification = classifyCommandForDisplay(command, readArgString(args, 'shell'))
      if (classification.kind === 'search') return t('messageList.liveStatus.searchContent')
      if (classification.kind === 'list') return t('messageList.liveStatus.listFiles')
      if (classification.kind === 'read' && !classification.target?.startsWith('git ')) return t('messageList.liveStatus.readFile')
    }
    return t('messageList.toolActivity.runningCommandGeneric')
  }

  if (isPlanToolCall(call)) return t('messageList.liveStatus.plan')

  if (lowerName.includes('write')) return t(pending ? 'prototype.chat.preparingFileWrite' : 'messageList.liveStatus.writeFile')
  if (lowerName.includes('edit') || lowerName.includes('patch') || lowerName.includes('create')) {
    return t(pending ? 'prototype.chat.preparingFileEdit' : 'messageList.liveStatus.editFile')
  }
  if (lowerName.includes('glob')) return t('messageList.toolActivity.runningGlob')
  if (lowerName.includes('search') || lowerName.includes('grep') || lowerName.includes('find')) {
    return withSearchProgress(t('messageList.liveStatus.searchContent'), call, t)
  }
  if (lowerName.includes('list')) return t('messageList.liveStatus.listFiles')
  if (lowerName.includes('read') || /(^|[_-])cat([_-]|$)/u.test(lowerName) || lowerName.includes('view')) {
    return t(pending ? 'prototype.chat.preparingFileRead' : 'messageList.liveStatus.readFile')
  }

  if (localizeTool(rawName, t).label !== rawName) {
    return describeToolCallTitle(rawName, 'running', t)
  }
  return t(pending ? 'prototype.chat.generatingToolArgs' : 'prototype.chat.activityTools')
}

function describeLiveRuntimeCapabilityStatus(item: RuntimeCapabilityChainItem, t: Translator): string {
  const kind = getRuntimeShortLineKind(item)
  const state = getRuntimeCapabilityItemState(item)
  if (state === 'backgrounded') return t('messageList.toolActivity.runtimeBackgrounded')
  if (state === 'blocked') return t('messageList.toolActivity.runtimeBlocked')

  const toolId = normalizeLogicalToolName(resolveCanonicalToolWireName(
    item.dispatch?.toolName || item.capabilityName || '',
  )).toLowerCase()
  const summary = isRecord(item.outputSummary) ? item.outputSummary : {}

  if (toolId === GENERATE_IMAGE_TOOL_NAME) return t('messageList.toolActivity.runningImageGeneration')
  if (toolId === 'generate_video') return t('messageList.toolActivity.runningVideoGeneration')
  if (toolId === 'generate_audio') return t('messageList.toolActivity.runningAudioGeneration')
  if (toolId === 'generate_3d') return t('messageList.toolActivity.runningModel3dGeneration')
  if (toolId === DELIVER_ARTIFACT_TOOL_NAME || toolId === PUBLISH_UI_TOOL_NAME) return t('messageList.toolActivity.runningDelivery')
  if (toolId === 'view_image') return t('messageList.toolActivity.runningViewImage')
  if (toolId === TRANSCRIBE_MEDIA_TOOL_NAME) return t('messageList.toolActivity.runningTranscribeMedia')
  if (toolId === 'skills_read') return t('messageList.action.readSkill.running')
  if (toolId === 'skills_list') return t('messageList.action.listSkills.running')
  if (toolId === 'manage_skills') return t('messageList.action.manageSkill.running')
  if (Object.hasOwn(NAMED_TOOL_STATUS_KEYS, toolId)) return t(NAMED_TOOL_STATUS_KEYS[toolId]!)

  if (summary.kind === 'app-resource' && ['read', 'list', 'search'].includes(String(summary.action))) {
    const resource = appResourceLabel(summary.path, summary.action as 'read' | 'list' | 'search', false, t)
    if (resource) return resource
  }

  if (['run_command', 'run_read_only_command'].includes(toolId)) {
    const classification = classifyCommandForDisplay(summary.command, readString(summary.shell))
    if (classification.kind === 'search') return t('messageList.liveStatus.searchContent')
    if (classification.kind === 'list') return t('messageList.liveStatus.listFiles')
    if (classification.kind === 'read' && !classification.target?.startsWith('git ')) return t('messageList.liveStatus.readFile')
    return t('messageList.toolActivity.runningCommandGeneric')
  }

  switch (kind) {
    case 'mcp': return t('messageList.liveStatus.mcpCall')
    case 'web': return t(toolId === 'web_search' ? 'messageList.liveStatus.webSearch' : 'messageList.liveStatus.webFetch')
    case 'verify': return t('messageList.liveStatus.verify')
    case 'command': return t('messageList.toolActivity.runningCommandGeneric')
    case 'read': return t('messageList.liveStatus.readFile')
    case 'list': return t('messageList.liveStatus.listFiles')
    case 'glob': return t('messageList.toolActivity.runningGlob')
    case 'search': return t('messageList.liveStatus.searchContent')
    case 'create': return t('messageList.liveStatus.createFile')
    case 'edit': return t('messageList.liveStatus.editFile')
    case 'move': return t('messageList.liveStatus.moveFile')
    case 'rename': return t('messageList.liveStatus.renameFile')
    case 'delete': return t('messageList.liveStatus.deleteFile')
    case 'clarify': return t('messageList.toolActivity.runningClarification')
    case 'delivery': return t('messageList.toolActivity.runningDelivery')
    default:
      return localizeTool(toolId, t).label !== toolId
        ? describeToolCallTitle(toolId, 'running', t)
        : t('prototype.chat.activityTools')
  }
}

function currentTurnEvidence(messages: readonly ChatMessage[], t: Translator, waitingIds: readonly string[] | undefined) {
  let latest: ChatMessage | undefined, action: string | undefined, hasResults = false
  const activeCalls: ToolCall[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i]!
    if (row.role === 'user') break
    if (row.role !== 'assistant') continue
    latest ??= row
    const calls = row.toolCalls ?? []
    const live = calls.filter(call => call.status === 'running' || row.isComplete !== true && isRunningToolCall(call))
    activeCalls.push(...live)
    const call = live.at(-1) ?? calls.find(entry => waitingIds?.includes(entry.id))
    const providers = readMessageProviderActivities(row)
    const provider = providers.filter(providerActivityIsRunning).at(-1)
    const chain = getRuntimeCapabilityChainItems(row)
    const runtime = chain.filter(item => getRuntimeCapabilityItemState(item) === 'running').at(-1)
    if (!action) {
      const overlapping = (call && provider) || (runtime && (call || provider))
      const tail = overlapping && row.segments?.slice().reverse().find(segment =>
        segment.type === 'tool' && segment.toolCallId === call?.id
        || segment.type === 'provider_activity' && segment.activityId === provider?.id
        || segment.type === 'runtime-capability' && segment.itemId === runtime?.id)
      if (tail?.type === 'provider_activity' && provider) action = describeProviderActivity(provider, t)
      else if (tail?.type === 'runtime-capability' && runtime) action = describeLiveRuntimeCapabilityStatus(runtime, t)
      else if (call) action = describeLiveToolStatus(call, t)
      else if (provider) action = describeProviderActivity(provider, t)
      else if (runtime) action = describeLiveRuntimeCapabilityStatus(runtime, t)
    }
    hasResults ||= calls.some(entry => !isRunningToolCall(entry)) || providers.some(entry => !providerActivityIsRunning(entry))
      || chain.some(item => getRuntimeCapabilityItemState(item) !== 'running')
  }
  return { latest, action, hasResults, activeCalls }
}

export function useConversationRunPhase(options: {
  sessionId: string | null; messages: readonly ChatMessage[]; running: boolean; now: number
  compacting?: boolean; retryLabel?: string; execution?: AgentTaskExecution
}) {
  const { sessionId, messages, running, now, execution } = options
  const { t } = useI18n(), uiText = usePrototypeText()
  const { snapshot } = useChatTurnControl(sessionId, running)
  const interruptions = useSessionConversationInterruptions(sessionId)
  const approval = interruptions.approvals.current, question = interruptions.clarifications.current
  const waitingIds = snapshot?.sessionId === sessionId ? snapshot?.waitingForTools : undefined
  const { latest, action, activeCalls, hasResults } = useMemo(() => currentTurnEvidence(messages, t, waitingIds), [messages, t, waitingIds])
  const reviewFor = useApprovalReviewLookup()
  const browser = useBrowserPageState(Boolean(sessionId && running))
  const paused = browserPageViews(browser).find(page => page.available && page.control && page.control.owner?.sessionId === sessionId
    && ['human', 'paused', 'pausing'].includes(page.control.phase))?.control?.phase
  const waiting = execution?.status === 'waiting' ? execution.waitReason : undefined
  const live = latest?.isComplete === false ? latest : undefined
  const stats = live?.meta?.providerStats
  const compacting = Boolean(options.compacting || running && stats && typeof stats === 'object'
    && 'source' in stats && stats.source === 'hbs-context-compaction' && 'status' in stats && stats.status === 'running')
  const rawRecovery = running && !compacting ? normalizeProviderRecoveryState(live?.meta?.providerRecovery) : null
  const pendingRecovery = rawRecovery && (rawRecovery.attempt > 1 || (rawRecovery.status !== 'sent' && rawRecovery.status !== 'connected'))
    ? rawRecovery
    : null
  let recovery: typeof pendingRecovery = null
  const questionBlocks = question && (!question.async || Boolean(waitingIds?.length))
  let label: string
  if (approval || waiting === 'approval') label = t(approval?.phase === 'applying' ? 'prototype.chat.activityApplyingApproval' : 'prototype.chat.activityAwaitingApproval')
  else if (question || waiting === 'question') label = question && !questionBlocks ? uiText('继续工作 · 有问题待你回答') : t('prototype.chat.activityAwaitingInput')
  else if (paused) label = t(paused === 'human' ? 'messageList.action.browserHuman' : 'messageList.action.browserPaused')
  else if (activeCalls.some(call => reviewFor(call)?.state === 'judging')) label = t('messageList.action.judging')
  else if (compacting) label = t('prototype.chat.compactingLive')
  else if (pendingRecovery) {
    recovery = pendingRecovery
    const { status, attempt } = recovery
    if (status === 'sent') label = t('prototype.chat.activityRetrySent', { attempt })
    else if (status === 'connected') label = t('prototype.chat.activityRetryConnected', { attempt })
    else if (status === 'retrying') label = t('prototype.chat.activityRetrying', { attempt })
    else if (recovery.code === 'network_unreachable') label = t('prototype.chat.networkUnreachable')
    else {
      const seconds = Math.max(0, Math.ceil(((recovery.retryAt ?? now) - now) / 1000))
      label = t(seconds ? 'prototype.chat.activityRetryCountdown' : 'prototype.chat.activityRetryWaiting', { seconds, attempt })
      if (/^(?:429|provider_rate_limited|provider_(?:rate_limit(?:ed)?|rpm|tpm|throughput|concurrency|burst)_http_429)$/u.test(recovery.code ?? '')) {
        label = `${t('prototype.chat.retryRateLimited')} · ${label}`
      }
    }
  } else if (options.retryLabel) label = options.retryLabel
  else if (action) label = action
  else if (waitingIds?.length) label = t('messageList.action.waitTools.running')
  else if (live?.meta?.providerSafetyBuffering === true) label = t('prototype.chat.safetyBuffering')
  else if (running && typeof live?.meta?.providerThinkingTitle === 'string' && live.meta.providerThinkingTitle) label = live.meta.providerThinkingTitle
  else if (waiting) label = t(`prototype.agentTask.wait.${waiting}`)
  else if (execution?.status === 'queued') label = t('prototype.agentTask.queuedLive')
  else {
    const tail = live?.segments?.at(-1)
    if (tail?.type === 'thinking' || !tail && live?.thinking && !live.content) label = t('prototype.chat.thinkingLive')
    else if (tail?.type === 'text' || !tail && live?.content) label = t('prototype.chat.activityResponding')
    else if (hasResults) label = t('messageList.action.analyzing')
    else if (!latest) label = t('messageList.action.preparing')
    else if (live) label = t('messageList.action.awaitingModel')
    else label = t('prototype.chat.activityWorking')
  }
  return { label, compacting, recovery, interrupted: Boolean(approval || question),
    still: Boolean(approval && approval.phase !== 'applying' || questionBlocks || paused || waiting || recovery?.status === 'waiting') }
}
