// SPDX-License-Identifier: MPL-2.0
import { mcpActivityIdentity } from '../activity/mcpActivityIdentity'
import { prettifyServerName } from '@/features/runtime/runtimeCapabilityShortLine'
import { createChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { parseToolResultRecord, readCompletedToolData } from '../activity/toolResultReadback'
import { getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { isPlanToolCall } from '@/features/chat/activity/chatRenderParts'
import type { ToolCall as ToolCallType } from '@shared/chat/workbenchMessageProtocol'
import { createTranslator, type TranslationKey, type TranslationParams } from '@shared/i18n/core'
import { isRuntimeTodoUpdateToolName } from '@shared/runtime/runtimeTodos'
import { TODO_WRITE_TOOL_NAME } from '@shared/runtime/runtimeTodoContracts'
import { DELIVER_ARTIFACT_TOOL_NAME, readChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import { PUBLISH_UI_TOOL_NAME, readChatUiArtifactDeliveryResult } from '@shared/chat/chatUiArtifactDelivery'
import {
  GENERATE_IMAGE_TOOL_NAME,
  TRANSCRIBE_MEDIA_TOOL_NAME,
} from '@shared/contracts/modalityRouting'
import { readMcpDiagnosticState, MCP_UNKNOWN_COMPLETION_MESSAGE } from '@shared/extensions/mcp'
import { describeMcpFailure } from '@/features/runtime/mcpFailurePresentation'
import { UPDATE_SETTINGS_TOOL_NAME, readSettingsOperationResult } from '@shared/settings/settingsOperations'
import { settingsOperationTitle } from '@/features/configuration/settingsChangePresentation'
import { appResourceLabel } from './appResourcePresentation'
import { fileBatchTitle, isFileBatchTool, readFileBatchSummary } from './fileBatchPresentation'
import { classifyCommandForDisplay } from '@shared/commands/classifyCommandForDisplay'
import { formatToolDisplayName, localizeTool } from '@shared/tools/toolUserPresentation'
import { readToolCallDisplayData, readToolCallDisplayProgress } from '@shared/runtime/readback/toolCallDisplay'

export type Translator = (key: TranslationKey, params?: TranslationParams) => string
export type QuietActivityState = 'done' | 'running' | 'error'
export type ToolActivityKind = 'edit' | 'command' | 'read' | 'image' | 'video' | 'media' | 'model3d' | 'search' | 'plan' | 'todo' | 'delivery' | 'runtime' | 'skill' | 'mcp' | 'goal' | 'schedule' | 'settings' | 'delete' | 'voice' | 'clarify' | 'compaction' | 'agent'

export type ToolActivityDescriptor = {
  kind: ToolActivityKind
  mediaKind?: 'video' | 'clip' | 'audio'
  mcp?: NonNullable<ReturnType<typeof mcpActivityIdentity>>
  parentLabel?: string
  target?: string
  compactTarget?: string
  targets?: string[]
  concreteTarget?: boolean
  /** 适合在短行里另起一段等宽显示的目标（命令、检索式）；已按显示上限截断。 */
  monoTarget?: string
  runningLabel: string
  completedLabel: string
  failedLabel: string
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export { parseToolResultRecord }

const RECORDING_ATTACHMENT_ID_PATTERN = /(?:^|[/\\]|hongbaoshu:\/\/attachment\/)(recording-[a-f0-9]{32}(?:-mp4)?)(?:\.[a-z0-9]+)?$/iu
const AUDIO_FILE_EXTENSION_PATTERN = /\.(?:mp3|wav|m4a|ogg|aac|flac|opus|wma)$/iu

export function extractRecordingAttachmentId(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined
  return RECORDING_ATTACHMENT_ID_PATTERN.exec(rawPath.trim())?.[1]
}

export function isRecordingActionCall(call: ToolCallType): boolean {
  const inner = unwrapCatalogInvocationCall(call) ?? call
  const tool = resolveBuiltinToolLogicalName(inner.name)
  if (tool !== 'browser' && tool !== 'inspect_visual') return false
  const action = inner.arguments?.action ?? readCompletedToolData(inner)?.data?.action
  return action === 'record_start' || action === 'record_checkpoint' || action === 'record_stop' || action === 'record_clip'
}

export function browserRecordingReceipt(call: ToolCallType) {
  if (call.status !== 'completed') return
  const inner = unwrapCatalogInvocationCall(call) ?? call
  const tool = resolveBuiltinToolLogicalName(inner.name)
  if (tool !== 'browser' && tool !== 'inspect_visual') return
  const data = readCompletedToolData(inner)?.data
  if (!data || data.status !== 'completed') return
  const action = inner.arguments?.action ?? data.action
  if (action !== 'record_stop' && action !== 'record_clip' && action !== 'record_checkpoint') return
  const { attachmentId, attachmentUri, name, sha256, durationMs, width, height, hasAudio, audioCapture } = data
  if (typeof attachmentId !== 'string' || !/^recording-[a-f0-9]{32}(?:-mp4)?$/u.test(attachmentId)
    || attachmentUri !== createChatAttachmentReadAddress(attachmentId)
    || typeof name !== 'string' || typeof sha256 !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(sha256)
    || typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0
    || typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0
    || typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0
    || typeof hasAudio !== 'boolean') return
  return { attachmentId, attachmentUri, name, sha256, durationMs, width, height, hasAudio, audioCapture,
    source: tool === 'browser' ? 'tab' : data.source === 'camera' ? 'camera' : 'window' }
}

export function isRunningToolCall(toolCall: ToolCallType): boolean {
  return toolCall.status === 'running' || toolCall.status === 'pending'
}

const SLOW_SEARCH_PROGRESS_DELAY_MS = 1_500

/** Projection only. The desktop host rechecks the original message, job, user identity and output target. */
export function model3dRecoveryPending(call: ToolCallType): boolean {
  if (call.name !== 'generate_3d' || call.status !== 'failed') return false
  if (readToolCallDisplayData(call.displayJson)?.model3dRecoveryPending) return true
  const code = 'model3d_recovery_pending'
  if (call.result === code) return true
  const record = parseToolResultRecord(call)
  const reason = (value: unknown) => !!value && typeof value === 'object' &&
    (('reasonCode' in value && value.reasonCode === code) || ('code' in value && value.code === code))
  if (reason(record) || reason(record?.error) || reason(record?.data) || record?.error === code) return true
  return [record?.data, record?.output].some(item => !!item && typeof item === 'object' && 'data' in item && reason(item.data))
}

export function runningGenerationTitle(call: ToolCallType, t: Translator): string {
  if (call.name === 'generate_audio' || resolveBuiltinToolLogicalName(call.name) === 'generate_audio') {
    const current = readToolCallDisplayProgress(call.displayJson)
    if (current?.kind === 'audio_generation' && current.phase === 'receiving') return t('messageList.toolActivity.receivingAudio')
    if (current?.kind === 'audio_generation' && current.phase === 'saving') return t('messageList.toolActivity.savingAudio')
    return t('messageList.toolActivity.runningAudioGeneration')
  }
  const model = call.name === 'generate_3d' || resolveBuiltinToolLogicalName(call.name) === 'generate_3d'
  const preparing = model ? 'messageList.toolActivity.preparingModel3d' : 'messageList.toolActivity.preparingVideo'
  if (call.status === 'pending') return t(preparing)
  const progress = readToolCallDisplayProgress(call.displayJson)
  if (progress?.kind === (model ? 'model3d_generation' : 'video_generation')) {
    switch (progress.phase) {
      case 'preparing': return t(preparing)
      case 'queued': return t(model ? 'messageList.toolActivity.queuedModel3d' : 'messageList.toolActivity.queuedVideo')
      case 'receiving': return t(model ? 'messageList.toolActivity.receivingModel3d' : 'messageList.toolActivity.receivingVideo')
      case 'saving': return t(model ? 'messageList.toolActivity.savingModel3d' : 'messageList.toolActivity.savingVideo')
    }
  }
  return t(model ? 'messageList.toolActivity.runningModel3dGeneration' : 'messageList.toolActivity.runningVideoGeneration')
}

export function describeToolProgress(
  toolCall: ToolCallType,
  t: Translator,
  mode: 'detail' | 'compact' = 'detail',
): string | undefined {
  const progress = isRunningToolCall(toolCall) ? readToolCallDisplayProgress(toolCall.displayJson) : undefined
  if (!progress) return undefined
  if (progress.kind === 'audio_generation' || progress.kind === 'video_generation' || progress.kind === 'model3d_generation') {
    const name = resolveBuiltinToolLogicalName(toolCall.name)
    if (name === 'generate_audio' && progress.kind !== 'audio_generation'
      || name === 'generate_3d' && progress.kind !== 'model3d_generation'
      || name === 'generate_video' && progress.kind !== 'video_generation') return undefined
    return progress.percent !== undefined ? `${progress.percent}%` : undefined
  }
  if (progress.kind === 'codex_mcp') {
    return toolCall.executionProvenance === 'provider_observed' && toolCall.providerName === 'codex_cli'
      ? progress.message
      : undefined
  }
  if (progress.kind === 'image_generation') {
    if (progress.phase === 'saving') {
      return t('prototype.chat.imageGenSaving')
    }
    if (progress.phase === 'partial_image') {
      return progress.partialImageIndex !== undefined && progress.totalPartialImages !== undefined
        ? t('prototype.chat.imageGenRefiningStep', {
            current: Math.min(progress.totalPartialImages, progress.partialImageIndex + 1),
            total: progress.totalPartialImages,
          })
        : t('prototype.chat.imageGenRefiningDetails')
    }
    return t('prototype.chat.imageGenGeneratingDraft')
  }
  if (progress.kind !== 'file_search') return undefined
  if (mode === 'compact') {
    if (progress.elapsedMs < SLOW_SEARCH_PROGRESS_DELAY_MS) return undefined
    return progress.matchCount > 0
      ? t('messageList.searchProgress.compactMatches', { files: progress.scannedFiles, matches: progress.matchCount })
      : t('messageList.searchProgress.compact', { files: progress.scannedFiles })
  }
  return t('messageList.searchProgress.detail', {
    phase: t(`messageList.searchProgress.${progress.phase}`), files: progress.scannedFiles,
    mib: (progress.readBytes / 1_048_576).toFixed(1), matches: progress.matchCount,
  })
}

function localizeActivityTool(name: string, t: Translator) {
  return localizeTool(getCanonicalToolRegistryEntryByWireName(name)?.logicalName ?? name, t)
}

const defaultToolTranslator = createTranslator('zh-CN')

export function describeToolCallTitle(toolName: string, state: QuietActivityState, t: Translator = defaultToolTranslator): string {
  const name = isRuntimeTodoUpdateToolName(toolName) ? TODO_WRITE_TOOL_NAME : toolName
  const label = localizeActivityTool(name, t).label
  if (label === name) return formatToolDisplayName(name)
  if (state === 'done') return label
  return t(state === 'running' ? 'messageList.action.genericRunning' : 'messageList.action.genericFailed', { action: label })
}

const STREAMING_TOOL_ARG_SCAN_LIMIT = 2_048
const STREAMING_STRING_ARG_PATTERN = /"(file_path|filePath|target_file|targetFile|path|file|filename|command|cmd|pattern|query|regex|url|title|label|aspectRatio|size|outputPath|background|prompt|id|scope|resource|server_id|tool_name|action|notebook_path|notebookPath|target|ref|kind|name|status|objective|skill|installationId|arguments_json)"\s*:\s*("(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")/gu

/**
 * Extracts completed string fields from an in-flight JSON argument prefix so long
 * streaming file edits/writes can name their target before the closing brace arrives.
 */
export function extractStreamingToolArguments(
  argumentsJson: string | undefined,
): Record<string, unknown> | undefined {
  if (typeof argumentsJson !== 'string' || argumentsJson.length < 6) {
    return undefined
  }
  const head = argumentsJson.length > STREAMING_TOOL_ARG_SCAN_LIMIT
    ? argumentsJson.slice(0, STREAMING_TOOL_ARG_SCAN_LIMIT)
    : argumentsJson
  let extracted: Record<string, unknown> | undefined
  for (const match of head.matchAll(STREAMING_STRING_ARG_PATTERN)) {
    const key = match[1]
    const rawJsonLiteral = match[2]
    if (!key || !rawJsonLiteral || extracted?.[key] !== undefined) continue
    try {
      const parsed: unknown = JSON.parse(rawJsonLiteral)
      if (typeof parsed === 'string' && parsed.trim()) {
        extracted ??= {}
        extracted[key] = parsed
      }
    } catch {
      // Ignore malformed fragments.
    }
  }
  return extracted
}

function readToolArgString(args: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return undefined
}

const streamingArgumentsByCall = new WeakMap<ToolCallType, { raw?: string; fields?: Record<string, unknown> }>()
export function readStreamingToolArguments(call: ToolCallType) {
  const cached = streamingArgumentsByCall.get(call)
  if (cached && cached.raw === call.argumentsJson) return cached.fields
  const fields = extractStreamingToolArguments(call.argumentsJson)
  streamingArgumentsByCall.set(call, { raw: call.argumentsJson, fields })
  return fields
}

export function unwrapCatalogInvocationCall(call: ToolCallType): ToolCallType | null {
  if (call.name !== 'access_tool_catalog' && resolveBuiltinToolLogicalName(call.name) !== 'access_tool_catalog') {
    return null
  }
  const hasExplicitArgs = Boolean(call.arguments && Object.keys(call.arguments).length > 0)
  const prefix = call.status === 'pending' ? call.argumentsJson?.slice(0, STREAMING_TOOL_ARG_SCAN_LIMIT) : undefined
  const objectStart = prefix?.match(/"arguments"\s*:\s*(?=\{)/u)
  // Never take the nested tool's "name" field for the catalog target while streaming.
  const streamingArgs = call.status === 'pending' && !hasExplicitArgs
    ? objectStart ? extractStreamingToolArguments(prefix?.slice(0, objectStart.index)) : readStreamingToolArguments(call)
    : undefined
  const args = hasExplicitArgs ? call.arguments! : (streamingArgs ?? {})
  const targetName = readToolArgString(args, ['name'])
  if (!targetName || targetName === 'access_tool_catalog' || resolveBuiltinToolLogicalName(targetName) === 'access_tool_catalog') {
    return null
  }
  const direct = args.arguments
  if (direct !== undefined) {
    if (!isRecord(direct) || args.arguments_json !== undefined) return null
    return { ...call, name: targetName, arguments: direct, argumentsJson: JSON.stringify(direct) }
  }
  if (prefix && objectStart && args.arguments_json === undefined) {
    const nested = prefix.slice(objectStart.index! + objectStart[0].length)
    return { ...call, name: targetName, arguments: extractStreamingToolArguments(nested) ?? {}, argumentsJson: nested }
  }
  const rawArgsJson = typeof args.arguments_json === 'string' ? args.arguments_json : undefined
  const hasStreamingInvoke = rawArgsJson === undefined
    && call.status === 'pending'
    && typeof call.argumentsJson === 'string'
    && /"arguments_json"\s*:/u.test(call.argumentsJson)
  if (rawArgsJson === undefined && !hasStreamingInvoke) {
    return null
  }
  let innerArgs: Record<string, unknown> = {}
  let innerArgsJson = rawArgsJson
  if (rawArgsJson !== undefined) {
    try {
      const parsed: unknown = JSON.parse(rawArgsJson)
      innerArgs = isRecord(parsed) ? parsed : (extractStreamingToolArguments(rawArgsJson) ?? {})
    } catch {
      innerArgs = extractStreamingToolArguments(rawArgsJson) ?? {}
    }
  } else if (hasStreamingInvoke && typeof call.argumentsJson === 'string') {
    const match = call.argumentsJson.match(/"arguments_json"\s*:\s*"((?:[^"\\]|\\.)*)/u)
    if (match?.[1]) {
      try {
        innerArgsJson = JSON.parse(`"${match[1]}"`) as string
      } catch {
        innerArgsJson = match[1].replace(/\\"/gu, '"').replace(/\\\\/gu, '\\')
      }
      innerArgs = extractStreamingToolArguments(innerArgsJson) ?? {}
    }
  }
  return {
    ...call,
    name: targetName,
    arguments: innerArgs,
    ...(innerArgsJson !== undefined ? { argumentsJson: innerArgsJson } : {}),
  }
}

function readPatchFileTargets(args: Record<string, unknown>): string[] {
  const patch = readToolArgString(args, ['patch', 'diff', 'input'])
  if (!patch) {
    return []
  }

  const targets = new Set<string>()
  for (const line of patch.split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (?:Add|Update|Delete) File:\s+(.+)$/)
    if (match?.[1]?.trim()) {
      targets.add(match[1].trim())
    }
  }
  return [...targets]
}

function getPathBasename(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() ?? path
}

function normalizeActivityTarget(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** 短行里目标的显示上限：超过就截断，聚合短行才不会被一条多行脚本撑破。 */
const ACTIVITY_TARGET_MAX_CHARS = 72

/** 按码点截断，避免把代理对 emoji 劈成半个字符。 */
function truncateActivityTarget(value: string, maxLength: number): string {
  const points = Array.from(value)
  return points.length > maxLength ? `${points.slice(0, maxLength - 1).join('')}…` : value
}

function compactActivityTarget(value: string, maxLength = 88): string {
  return truncateActivityTarget(normalizeActivityTarget(value), maxLength)
}

export function concreteActivityTarget(value: string): string {
  return normalizeActivityTarget(value)
}

function mcpFailureLabel(call: ToolCallType, t: Translator): string | undefined {
  if (call.status !== 'failed' || !call.result) return undefined
  if (call.result.includes(MCP_UNKNOWN_COMPLETION_MESSAGE) || call.result.includes('MCP call completion is unknown; inspect the current state')) return t('messageList.mcp.completionUnknown')
  const record = parseToolResultRecord(call)
  const envelope = record?.output ?? record?.payload ?? record
  if (!isRecord(envelope)) return undefined
  const data = isRecord(envelope.data) ? envelope.data : envelope
  const diagnostic = readMcpDiagnosticState(data.diagnostic ?? (isRecord(data.data) ? data.data.diagnostic : undefined))
  return diagnostic ? describeMcpFailure(diagnostic, t) : undefined
}

type ActionName<K = TranslationKey> = K extends `messageList.action.${infer Name}.running` ? Name : never

function actionDescriptor(kind: ToolActivityKind, action: ActionName, t: Translator, target?: string): ToolActivityDescriptor {
  const short = target ? compactActivityTarget(target, 64) : ''
  const label = (state: 'running' | 'done' | 'failed') => {
    const verb = t(`messageList.action.${action}.${state}`)
    if (!short) return verb
    return state === 'failed' ? t('messageList.action.failureTarget', { action: verb, target: short }) : `${verb} ${short}`
  }
  return { kind, target, compactTarget: short || undefined, concreteTarget: Boolean(target),
    runningLabel: label('running'), completedLabel: label('done'), failedLabel: label('failed') }
}

const SKILL_ACTIONS: Readonly<Record<string, ActionName | undefined>> = {
  install: 'installSkill', update: 'updateSkill', enable: 'enableSkill', disable: 'disableSkill',
  uninstall: 'removeSkill', verify: 'verifySkill', list: 'listSkills', clear_data: 'clearSkill',
}
const SCHEDULE_ACTIONS: Readonly<Record<string, ActionName | undefined>> = {
  create: 'createSchedule', list: 'listSchedule', update: 'updateSchedule', resume: 'resumeSchedule',
  pause: 'pauseSchedule', delete: 'deleteSchedule',
}
const NAMED_ACTIONS = {
  get_goal: ['goal', 'getGoal'], create_goal: ['goal', 'createGoal'], update_goal: ['goal', 'updateGoal'],
  configure_service: ['settings', 'service'], configure_provider: ['settings', 'provider'], configure_agent: ['settings', 'agentSettings'],
  manage_local_models: ['settings', 'ollama'], manage_plugins: ['settings', 'plugins'],
  run_code: ['runtime', 'toolScript'], read_program_result: ['read', 'toolResult'], wait_for_tools: ['runtime', 'waitTools'],
  new_context: ['compaction', 'compact'], get_context_remaining: ['runtime', 'usage'],
  followup_agent_task: ['agent', 'followup'], wait_for_activity: ['agent', 'waitActivity'], read_task_result: ['agent', 'taskResult'],
  transfer_task_service: ['agent', 'transfer'], control_task_worktree: ['agent', 'worktree'],
} as const satisfies Record<string, readonly [ToolActivityKind, ActionName]>

function describeMediaInspect(
  mediaKind: 'video' | 'clip' | 'audio',
  rawPath: string | undefined,
  t: Translator,
): ToolActivityDescriptor {
  const recordingId = extractRecordingAttachmentId(rawPath)
  const displayTarget = rawPath && !recordingId ? getPathBasename(rawPath) : undefined
  const short = displayTarget ? compactActivityTarget(displayTarget, 56) : undefined
  const runningKey = mediaKind === 'audio'
    ? 'messageList.toolActivity.runningMediaAudio'
    : mediaKind === 'clip'
      ? 'messageList.toolActivity.runningMediaClip'
      : 'messageList.toolActivity.runningMediaVideo'
  const completedKey = mediaKind === 'audio'
    ? 'messageList.toolActivity.completedMediaAudio'
    : mediaKind === 'clip'
      ? 'messageList.toolActivity.completedMediaClip'
      : 'messageList.toolActivity.completedMediaVideo'
  const parentKey = mediaKind === 'audio'
    ? 'messageList.toolActivity.completedMediaAudioOne'
    : mediaKind === 'clip'
      ? 'messageList.toolActivity.completedMediaClipOne'
      : 'messageList.toolActivity.completedMediaVideoOne'
  const withTarget = (label: string) => short ? `${label} · ${short}` : label
  return {
    kind: 'media',
    mediaKind,
    ...(short ? { target: displayTarget, compactTarget: short, concreteTarget: true } : {}),
    runningLabel: withTarget(t(runningKey)),
    completedLabel: withTarget(t(completedKey)),
    parentLabel: t(parentKey),
    failedLabel: withTarget(t('messageList.toolActivity.failedMedia')),
  }
}

function formatReadableSkillTarget(call: ToolCallType, id: string | undefined, resource: string | undefined, t: Translator): string | undefined {
  const completedName = readString(readCompletedToolData(call)?.data?.name)
  let base: string | undefined
  if (id?.startsWith('extension:hbs.computer-use:')) {
    base = t('messageList.skillNames.computerUse')
  } else if (id?.startsWith('extension:hbs.browser-control:')) {
    base = t('messageList.skillNames.browserControl')
  } else if (completedName) {
    base = completedName
  } else if (id?.startsWith('extension:')) {
    base = id.split(':').filter(Boolean).pop() ?? id
  } else {
    base = id
  }
  return base && resource ? `${base} · ${getPathBasename(resource)}` : base
}

function describeNamedTool(call: ToolCallType, t: Translator): ToolActivityDescriptor | undefined {
  const name = resolveBuiltinToolLogicalName(call.name)
  const args = call.arguments ?? {}
  const arg = (...keys: string[]) => readToolArgString(args, keys)
  switch (name) {
    case 'skills_read': {
      const id = arg('id'), resource = arg('resource')
      return actionDescriptor('skill', 'readSkill', t, formatReadableSkillTarget(call, id, resource, t))
    }
    case 'skills_list': return actionDescriptor('skill', arg('query') ? 'findSkill' : 'listSkills', t, arg('query'))
    case 'manage_skills': {
      const action = args.action === 'set_enabled' && typeof args.enabled === 'boolean' ? args.enabled ? 'enable' : 'disable' : arg('action')
      return actionDescriptor('skill', action && Object.hasOwn(SKILL_ACTIONS, action) ? SKILL_ACTIONS[action]! : 'manageSkill', t, arg('skill', 'id', 'name', 'installationId'))
    }
    case 'manage_plugins': {
      const queries = Array.isArray(args.queries)
        ? args.queries.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).join(' / ')
        : ''
      const target = arg('catalogId', 'query', 'shelf', 'slug', 'installationId') ?? (queries || undefined)
      return actionDescriptor('settings', 'plugins', t, target)
    }
    case 'schedule': case 'schedule_list': case 'schedule_create': case 'schedule_update': {
      const action = arg('action') ?? name.slice('schedule_'.length)
      return actionDescriptor('schedule', Object.hasOwn(SCHEDULE_ACTIONS, action) ? SCHEDULE_ACTIONS[action]! : 'manageSchedule', t, arg('title', 'id'))
    }
    case 'run_code': {
      const intentTitle = arg('title')
      if (intentTitle) {
        const short = compactActivityTarget(intentTitle, 64)
        return {
          kind: 'runtime',
          target: short,
          compactTarget: short,
          concreteTarget: true,
          runningLabel: t('messageList.action.toolScriptIntent.running', { target: short }),
          completedLabel: t('messageList.action.toolScriptIntent.done', { target: short }),
          failedLabel: t('messageList.action.toolScriptIntent.failed', { target: short }),
        }
      }
      return actionDescriptor('runtime', 'toolScript', t)
    }
    case 'media_read':
    case 'extract_keyframes': {
      const path = arg('path', 'file_path', 'filePath', 'uri', 'attachmentUri')
      const requestedTrack = arg('track', 'modality', 'format')?.toLowerCase()
      const requestedTracks = Array.isArray(args.tracks)
        ? args.tracks.filter((item): item is string => typeof item === 'string').map(item => item.toLowerCase())
        : undefined
      const isAudioOnly = name === 'media_read' && (
        requestedTrack === 'audio'
        || (requestedTracks && requestedTracks.length > 0 && requestedTracks.every(track => track === 'audio'))
        || (path !== undefined && AUDIO_FILE_EXTENSION_PATTERN.test(path))
      )
      const mediaKind = isAudioOnly ? 'audio' : name === 'extract_keyframes' ? 'clip' : 'video'
      return describeMediaInspect(mediaKind, path, t)
    }
    case 'probe_media': case 'extract_ocr_text': case 'convert_document_structure':
    case 'batch_process_resources': case 'create_compatible_copy': case 'ensure_media_compatible': {
      const action = localizeActivityTool(name, t).label, path = arg('path', 'file_path')
      const target = path && getPathBasename(path)
      const withTarget = (label: string) => target ? `${label} · ${target}` : label
      return { kind: 'runtime', target, concreteTarget: Boolean(target),
        runningLabel: withTarget(t('messageList.action.genericRunning', { action })),
        completedLabel: withTarget(t('messageList.action.genericCompleted', { action })),
        failedLabel: withTarget(t('messageList.action.genericFailed', { action })) }
    }
    case 'apply_patch':
      if (!readPatchFileTargets(args).length && !arg('path', 'file_path')) return actionDescriptor('edit', 'patch', t)
      break
    case 'edit_notebook': {
      const path = arg('notebook_path', 'notebookPath', 'path')
      return actionDescriptor('edit', 'notebook', t, path && getPathBasename(path))
    }
    case 'list_task_activity': {
      const kinds = ['profiles', 'agents', 'workflows', 'commands', 'inbox', 'worktrees'] as const
      return actionDescriptor('agent', kinds.find(kind => kind === args.kind) ?? 'activity', t)
    }
  }
  if (Object.hasOwn(NAMED_ACTIONS, name)) {
    const [kind, action] = NAMED_ACTIONS[name as keyof typeof NAMED_ACTIONS]
    const goal = kind === 'goal' ? readCompletedToolData(call)?.data.goal : undefined
    const goalFields = isRecord(goal) ? goal : {}
    const target = kind === 'goal' ? [arg('title', 'objective') ?? readToolArgString(goalFields, ['title', 'objective']),
      arg('status') ?? readString(goalFields.status)].filter(Boolean).join(' · ')
      : kind === 'agent' || kind === 'settings' ? arg('name', 'target', 'ref', 'resource_ref', 'id') : undefined
    return actionDescriptor(kind, action, t, target)
  }
}

export function describeToolActivity(toolCall: ToolCallType, t: Translator): ToolActivityDescriptor {
  if (toolCall.status !== 'failed') {
    const unwrapped = unwrapCatalogInvocationCall(toolCall)
    if (unwrapped) return describeToolActivity(unwrapped, t)
  }
  const name = toolCall.name
  const displayName = localizeActivityTool(name, t).label
  const lowerName = name.toLowerCase()
  const args = toolCall.arguments ?? {}
  const mcp = mcpActivityIdentity(toolCall)
  if (mcp) {
    const target = `${mcp.serverName} · ${mcp.toolName}`
    return { kind: 'mcp', mcp, target, concreteTarget: true, runningLabel: t('messageList.toolActivity.runningMcp', { server: target }),
      completedLabel: target, parentLabel: t('messageList.toolActivity.completedMcp', { server: target }),
      failedLabel: mcpFailureLabel(toolCall, t) ?? t('messageList.action.failedMcp', { target }) }
  }
  if (name === 'access_mcp_service' || /^mcp_[0-9a-f]{32}$/u.test(name)) {
    const target = prettifyServerName(readToolArgString(args, ['server_id']) ?? '')
    if (args.action === 'list') return actionDescriptor('mcp', 'mcpList', t, target)
    if (target) return { kind: 'mcp', target, concreteTarget: true,
      runningLabel: t('messageList.toolActivity.runningMcp', { server: target }), completedLabel: t('messageList.toolActivity.completedMcp', { server: target }),
      failedLabel: mcpFailureLabel(toolCall, t) ?? t('messageList.action.failedMcp', { target }) }
    const action = localizeActivityTool('access_mcp_service', t).label
    return { kind: 'mcp', runningLabel: t('messageList.action.genericRunning', { action }),
      completedLabel: t('messageList.action.genericCompleted', { action }), failedLabel: mcpFailureLabel(toolCall, t) ?? t('messageList.action.genericFailed', { action }) }
  }
  if (name === 'ask_user_question') {
    const data = readCompletedToolData(toolCall)?.data
    const count = Number(data?.answeredCount ?? (isRecord(data?.answers) ? Object.keys(data.answers).length : data?.questionCount))
    const unanswered = t('messageList.toolActivity.unansweredClarification')
    const completed = data?.status === 'skipped' ? t('messageList.toolActivity.skippedClarification')
      : data?.status === 'dismissed' || data?.status === 'unavailable' ? unanswered
      : count > 1 ? t('messageList.toolActivity.completedClarificationMany', { count }) : t('messageList.toolActivity.completedClarification')
    return { kind: 'clarify', runningLabel: t('messageList.toolActivity.runningClarification'), completedLabel: completed, failedLabel: unanswered }
  }
  if (isFileBatchTool(name)) {
    const result = readFileBatchSummary(parseToolResultRecord(toolCall))
    return {
      kind: resolveBuiltinToolLogicalName(name) === 'file_move' ? 'edit' : 'delete',
      runningLabel: t('files.batch.running'),
      completedLabel: result ? fileBatchTitle(result, t) : displayName,
      failedLabel: result ? fileBatchTitle(result, t) : t('files.batch.failed'),
    }
  }
  const resourceAction = /^(?:file_)?read$/u.test(name) ? 'read' : /^(?:glob|glob_files)$/u.test(name) ? 'list' : /^(?:grep|search_files)$/u.test(name) ? 'search' : undefined
  if (resourceAction === 'read' && typeof args.path === 'string' && extractRecordingAttachmentId(args.path)) {
    const requestedTrack = readToolArgString(args, ['track', 'modality', 'format'])?.toLowerCase()
    return describeMediaInspect(requestedTrack === 'audio' ? 'audio' : 'video', args.path, t)
  }
  const resourceLabel = resourceAction ? appResourceLabel(args.path, resourceAction, true, t, parseToolResultRecord(toolCall), args.pattern) : null
  if (resourceLabel && resourceAction) return { kind: resourceAction === 'read' ? 'read' : 'search', runningLabel: appResourceLabel(args.path, resourceAction, false, t)!, completedLabel: resourceLabel, failedLabel: t('resources.failed') }
  if (resolveBuiltinToolLogicalName(name) === UPDATE_SETTINGS_TOOL_NAME) {
    const result = readSettingsOperationResult(parseToolResultRecord(toolCall))
    return { kind: 'settings', runningLabel: t(Array.isArray(args.changes) && args.changes.length ? 'settings.change.running' : 'settings.change.reading'),
      completedLabel: result ? settingsOperationTitle(result, t) : t('settings.change.unchanged'), failedLabel: t('settings.change.failed') }
  }
  if (name === DELIVER_ARTIFACT_TOOL_NAME || resolveBuiltinToolLogicalName(name) === 'deliver_artifact') {
    const settledArtifact = readChatArtifactDeliveryResult(parseToolResultRecord(toolCall))?.artifact
    const explicitName = settledArtifact?.name ?? readToolArgString(args, ['name', 'title'])
    const rawPath = settledArtifact?.path ?? readToolArgString(args, ['path', 'file_path', 'filePath'])
    const pathLabel = rawPath
      ? (/^https?:\/\//iu.test(rawPath)
        ? (() => { try { return new URL(rawPath).hostname || rawPath } catch { return rawPath } })()
        : getPathBasename(rawPath))
      : undefined
    const completedTarget = explicitName ?? pathLabel
    const shortCompleted = completedTarget ? compactActivityTarget(completedTarget, 56) : undefined
    const shortExplicit = explicitName ? compactActivityTarget(explicitName, 56) : undefined
    const shortFailed = shortExplicit ?? (toolCall.status === 'failed' && pathLabel ? compactActivityTarget(pathLabel, 56) : undefined)
    return {
      kind: 'delivery',
      ...(completedTarget
        ? {
            target: completedTarget,
            compactTarget: shortCompleted,
            concreteTarget: Boolean(explicitName),
          }
        : {}),
      runningLabel: shortExplicit
        ? `${t('messageList.toolActivity.runningDelivery')} · ${shortExplicit}`
        : t('messageList.toolActivity.runningDelivery'),
      completedLabel: shortCompleted
        ? `${t('messageList.toolActivity.completedDelivery')} · ${shortCompleted}`
        : t('messageList.toolActivity.completedDelivery'),
      parentLabel: t('messageList.toolActivity.completedDelivery'),
      failedLabel: shortFailed
        ? `${t('messageList.toolActivity.failedDelivery')} · ${shortFailed}`
        : t('messageList.toolActivity.failedDelivery'),
    }
  }
  if (name === PUBLISH_UI_TOOL_NAME) {
    const uiTitle = readChatUiArtifactDeliveryResult(parseToolResultRecord(toolCall))?.title ?? readToolArgString(args, ['title'])
    const shortUi = uiTitle ? compactActivityTarget(uiTitle, 56) : undefined
    return {
      kind: 'delivery',
      ...(uiTitle
        ? {
            target: uiTitle,
            compactTarget: shortUi,
            concreteTarget: true,
          }
        : {}),
      runningLabel: shortUi
        ? `${t('messageList.toolActivity.runningDelivery')} · ${shortUi}`
        : t('messageList.toolActivity.runningDelivery'),
      completedLabel: shortUi
        ? `${t('messageList.toolActivity.completedDelivery')} · ${shortUi}`
        : t('messageList.toolActivity.completedDelivery'),
      parentLabel: t('messageList.toolActivity.completedDelivery'),
      failedLabel: shortUi
        ? `${t('messageList.toolActivity.failedDelivery')} · ${shortUi}`
        : t('messageList.toolActivity.failedDelivery'),
    }
  }
  if (name === 'generate_audio' || resolveBuiltinToolLogicalName(name) === 'generate_audio') {
    return {
      kind: 'media', target: displayName, runningLabel: runningGenerationTitle(toolCall, t),
      completedLabel: t('messageList.toolActivity.completedAudioGeneration'),
      failedLabel: t('messageList.toolActivity.failedAudioGeneration'),
    }
  }
  if (name === 'generate_3d' || resolveBuiltinToolLogicalName(name) === 'generate_3d') {
    return {
      kind: 'model3d',
      target: displayName,
      runningLabel: runningGenerationTitle(toolCall, t),
      completedLabel: t('messageList.toolActivity.completedModel3dGeneration'),
      failedLabel: t(model3dRecoveryPending(toolCall) ? 'messageList.toolActivity.model3dDownloadPending' : 'messageList.toolActivity.failedModel3dGeneration'),
    }
  }
  if (name === 'generate_video' || resolveBuiltinToolLogicalName(name) === 'generate_video') {
    return {
      kind: 'video',
      target: displayName,
      runningLabel: runningGenerationTitle(toolCall, t),
      completedLabel: t('messageList.toolActivity.completedVideoGeneration'),
      failedLabel: t('messageList.toolActivity.failedVideoGeneration'),
    }
  }
  if (name === GENERATE_IMAGE_TOOL_NAME || resolveBuiltinToolLogicalName(name) === 'generate_image') {
    const settledArtifact = readChatArtifactDeliveryResult(parseToolResultRecord(toolCall))?.artifact
    const explicitTitle = settledArtifact?.name ?? readToolArgString(args, ['title'])
    const outputPath = readToolArgString(args, ['outputPath', 'path'])
    const promptFallback = toolCall.status === 'failed' ? readToolArgString(args, ['prompt']) : undefined
    const rawTarget = explicitTitle ?? (outputPath ? getPathBasename(outputPath) : undefined) ?? promptFallback
    const shortTarget = rawTarget
      ? compactActivityTarget(rawTarget, promptFallback && !explicitTitle && !outputPath ? 36 : 56)
      : undefined
    return {
      kind: 'image',
      ...(rawTarget
        ? {
            target: rawTarget,
            compactTarget: shortTarget,
            concreteTarget: Boolean(explicitTitle || outputPath),
          }
        : {}),
      runningLabel: shortTarget
        ? `${t('messageList.toolActivity.runningImageGeneration')} · ${shortTarget}`
        : t('messageList.toolActivity.runningImageGeneration'),
      completedLabel: shortTarget
        ? `${t('messageList.toolActivity.completedImageGeneration')} · ${shortTarget}`
        : t('messageList.toolActivity.completedImageGeneration'),
      parentLabel: t('messageList.toolActivity.completedImageGeneration'),
      failedLabel: shortTarget
        ? `${t('messageList.toolActivity.failedImageGeneration')} · ${shortTarget}`
        : t('messageList.toolActivity.failedImageGeneration'),
    }
  }
  if (resolveBuiltinToolLogicalName(name) === 'view_image' || lowerName === 'view_image') {
    const imageTarget = readToolArgString(args, ['path', 'file_path', 'filePath'])
    const compactTarget = imageTarget ? getPathBasename(imageTarget) : undefined
    return {
      kind: 'image',
      ...(imageTarget
        ? {
            target: concreteActivityTarget(imageTarget),
            compactTarget,
            concreteTarget: true,
          }
        : {}),
      runningLabel: compactTarget
        ? t('messageList.toolActivity.runningViewImageTarget', { target: compactTarget })
        : t('messageList.toolActivity.runningViewImage'),
      completedLabel: t('messageList.toolActivity.completedViewImageOne'),
      failedLabel: t('messageList.toolActivity.failedViewImage', {
        target: compactTarget ?? displayName,
      }),
    }
  }
  if (name === TRANSCRIBE_MEDIA_TOOL_NAME) {
    const mediaTarget = readToolArgString(args, ['path', 'file_path', 'filePath'])
    const compactTarget = mediaTarget ? getPathBasename(mediaTarget) : undefined
    return {
      kind: 'voice',
      ...(mediaTarget ? { target: mediaTarget, compactTarget, concreteTarget: true } : {}),
      runningLabel: compactTarget
        ? `${t('messageList.toolActivity.runningTranscribeMedia')} · ${compactTarget}`
        : t('messageList.toolActivity.runningTranscribeMedia'),
      completedLabel: compactTarget
        ? `${t('messageList.toolActivity.completedTranscribeMedia')} · ${compactTarget}`
        : t('messageList.toolActivity.completedTranscribeMedia'),
      failedLabel: t('messageList.toolActivity.failedTranscribeMedia'),
    }
  }
  if (isRuntimeTodoUpdateToolName(name)) {
    // 待办有自己的图形展示，别让它因为名字含 write 掉进兜底桶、聚合成「已完成 N 次工具调用」。
    return {
      kind: 'todo',
      runningLabel: describeToolCallTitle(name, 'running', t),
      completedLabel: t('messageList.toolActivity.completedTodo'),
      failedLabel: t('messageList.toolActivity.failedTodo'),
    }
  }
  const semantic = describeNamedTool(toolCall, t)
  if (semantic) return semantic
  const command = readToolArgString(args, ['command', 'cmd'])
  const filePath = readToolArgString(args, ['file_path', 'filePath', 'target_file', 'targetFile', 'path', 'file', 'filename'])
  const patchFileTargets = filePath ? [] : readPatchFileTargets(args)
  const editTargets = filePath ? [filePath] : patchFileTargets
  const pattern = readToolArgString(args, ['pattern', 'query', 'regex'])
  const logicalName = resolveBuiltinToolLogicalName(name)
  if (logicalName === 'lsp') {
    const operation = readToolArgString(args, ['operation'])
    const rawTarget = [operation, pattern ?? (filePath ? getPathBasename(filePath) : undefined)].filter(Boolean).join(' · ')
    const localizedLabel = localizeActivityTool(name, t).label
    const target = rawTarget ? compactActivityTarget(rawTarget, 64) : displayName
    return {
      kind: 'search',
      target,
      compactTarget: target,
      concreteTarget: Boolean(rawTarget),
      runningLabel: rawTarget ? `${localizedLabel} · ${target}` : localizedLabel,
      completedLabel: rawTarget ? `${localizedLabel} · ${target}` : localizedLabel,
      failedLabel: t('messageList.toolActivity.failedSearch', { target }),
    }
  }
  if (
    (logicalName === 'task_output' || lowerName === 'control_command' || lowerName === 'write_stdin')
    && !command
    && (args.session_id !== undefined || args.task_id !== undefined || args.terminate !== undefined || args.kill !== undefined || typeof args.chars === 'string')
  ) {
    const rawSession = args.session_id ?? args.task_id
    const session = typeof rawSession === 'number' && Number.isSafeInteger(rawSession)
      ? String(rawSession)
      : typeof rawSession === 'string' && rawSession.trim()
        ? rawSession.trim()
        : '?'
    const terminate = args.terminate === true || args.kill === true
    const hasInput = typeof args.chars === 'string' && args.chars.length > 0
    return {
      kind: 'command',
      target: `#${session}`,
      compactTarget: `#${session}`,
      concreteTarget: session !== '?',
      runningLabel: t(
        terminate
          ? 'prototype.chat.runningControlStop'
          : hasInput
            ? 'prototype.chat.runningControlInput'
            : 'prototype.chat.runningControlPoll',
        { session },
      ),
      completedLabel: t(
        terminate
          ? 'prototype.chat.completedControlStop'
          : hasInput
            ? 'prototype.chat.completedControlInput'
            : 'prototype.chat.completedControlPoll',
        { session },
      ),
      failedLabel: t('prototype.chat.failedControlCommand', { session }),
    }
  }
  const isCommandTool = logicalName !== 'run_code' && (
    Boolean(command)
    || /(^|[_-])(bash|exec|run|shell|command)([_-]|$)/.test(lowerName)
  )
  const isEditTool = editTargets.length > 0
    && (lowerName.includes('write') || lowerName.includes('edit') || lowerName.includes('patch') || lowerName.includes('create'))
  const isSearchTool = Boolean(pattern)
    || lowerName.includes('search')
    || lowerName.includes('grep')
    || lowerName.includes('find')
    || lowerName.includes('glob')
  const isReadTool = Boolean(filePath)
    || lowerName.includes('read')
    || /(^|[_-])cat([_-]|$)/u.test(lowerName)
    || lowerName.includes('view')
    || lowerName.includes('list')

  if (isCommandTool) {
    if (!command) return { kind: 'command', runningLabel: describeToolCallTitle(name, 'running', t),
      completedLabel: describeToolCallTitle(name, 'done', t), failedLabel: describeToolCallTitle(name, 'error', t) }
    const classification = classifyCommandForDisplay(command, readToolArgString(args, ['shell']))
    if (classification.kind !== 'command') {
      const target = compactActivityTarget(classification.target ?? command ?? displayName)
      return { kind: classification.kind === 'search' ? 'search' : 'read', target, compactTarget: target, concreteTarget: true,
        runningLabel: t(classification.target === 'git status' ? 'messageList.toolActivity.runningCommand' : classification.kind === 'search' ? 'messageList.toolActivity.runningSearch' : classification.kind === 'list' ? 'messageList.toolActivity.runningList' : 'messageList.toolActivity.runningRead', { target }),
        completedLabel: t(classification.kind === 'search' ? 'messageList.toolActivity.completedSearch' : classification.kind === 'list' ? 'messageList.toolActivity.completedList' : 'messageList.toolActivity.completedRead', { target }),
        failedLabel: t('messageList.toolActivity.failedCommand', { target }),
      }
    }
    // 命令原来不设上限，一条多行脚本会整条挤进聚合短行；标签一律用截断后的那份。
    const fullTarget = concreteActivityTarget(command ?? displayName)
    const target = truncateActivityTarget(fullTarget, ACTIVITY_TARGET_MAX_CHARS)
    return {
      kind: 'command',
      target: fullTarget,
      compactTarget: target,
      monoTarget: target,
      concreteTarget: true,
      runningLabel: t('messageList.toolActivity.runningCommand', { target }),
      completedLabel: t('messageList.toolActivity.completedCommand', { target }),
      failedLabel: t('messageList.toolActivity.failedCommand', { target }),
    }
  }

  if (isEditTool) {
    const targetCount = editTargets.length
    const firstTarget = editTargets[0] ?? name
    const target = targetCount === 1
      ? concreteActivityTarget(firstTarget)
      : t('messageList.toolActivity.editFileCount', { count: targetCount })
    const compactTarget = targetCount === 1 ? target : undefined
    return {
      kind: 'edit',
      target,
      compactTarget,
      targets: editTargets,
      concreteTarget: true,
      runningLabel: targetCount === 1
        ? t('messageList.toolActivity.runningEdit', { target })
        : t('messageList.toolActivity.runningEditMany', { count: targetCount }),
      completedLabel: targetCount === 1
        ? t('messageList.toolActivity.completedEdit', { target })
        : t('messageList.toolActivity.completedEditMany', { count: targetCount }),
      failedLabel: targetCount === 1
        ? t('messageList.toolActivity.failedEdit', { target })
        : t('messageList.toolActivity.failedEditMany', { count: targetCount }),
    }
  }

  if (isSearchTool) {
    const target = compactActivityTarget(pattern ?? displayName, 64)
    const hasExplicitTarget = Boolean(pattern)
    return {
      kind: 'search',
      target,
      compactTarget: target,
      ...(hasExplicitTarget ? { monoTarget: target } : {}),
      concreteTarget: hasExplicitTarget,
      runningLabel: hasExplicitTarget ? t('messageList.toolActivity.runningSearch', { target }) : describeToolCallTitle(name, 'running', t),
      completedLabel: hasExplicitTarget ? t('messageList.toolActivity.completedSearch', { target }) : describeToolCallTitle(name, 'done', t),
      failedLabel: t('messageList.toolActivity.failedSearch', { target }),
    }
  }

  if (isReadTool) {
    if (filePath && extractRecordingAttachmentId(filePath)) {
      const requestedTrack = readToolArgString(args, ['track', 'modality', 'format'])?.toLowerCase()
      return describeMediaInspect(requestedTrack === 'audio' ? 'audio' : 'video', filePath, t)
    }
    const target = filePath ? compactActivityTarget(filePath) : describeToolCallTitle(name, 'done', t)
    const compactTarget = filePath ? getPathBasename(filePath) : target
    return {
      kind: 'read',
      target,
      compactTarget,
      concreteTarget: Boolean(filePath),
      runningLabel: filePath ? t('messageList.toolActivity.runningRead', { target }) : describeToolCallTitle(name, 'running', t),
      completedLabel: filePath ? t('messageList.toolActivity.completedRead', { target: compactTarget }) : describeToolCallTitle(name, 'done', t),
      failedLabel: t('messageList.toolActivity.failedRead', { target: compactTarget }),
    }
  }

  if (isPlanToolCall(toolCall)) {
    return {
      kind: 'plan',
      runningLabel: describeToolCallTitle(name, 'running', t),
      completedLabel: describeToolCallTitle(name, 'done', t),
      failedLabel: t('messageList.toolActivity.failedPlan'),
    }
  }

  return {
    kind: 'runtime',
    runningLabel: describeToolCallTitle(name, 'running', t),
    completedLabel: describeToolCallTitle(name, 'done', t),
    failedLabel: t('messageList.toolActivity.failedGeneric', { name: displayName }),
  }
}

export function summarizeToolCallNames(toolCalls: ToolCallType[]) {
  const counts = new Map<string, number>()
  for (const toolCall of toolCalls) {
    const name = formatToolDisplayName(toolCall.name)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 3)
    .map(([name, count]) => count > 1 ? `${name} x${count}` : name)
    .join(' / ')
}

/** 从工具参数中提取摘要信息 */
export function getToolSummary(name: string, args: Record<string, unknown>, t: Translator): string {
  const n = name.toLowerCase()

  if (n === GENERATE_IMAGE_TOOL_NAME) {
    const prompt = typeof args.prompt === 'string' ? args.prompt.replace(/\s+/g, ' ').trim() : ''
    if (!prompt) return ''
    return prompt.length > 50 ? prompt.slice(0, 47) + '...' : prompt
  }

  // 文件操作 — 显示文件路径
  const filePath = args.file_path ?? args.path ?? args.file ?? args.filename
  if (typeof filePath === 'string' && filePath) {
    const short = filePath.split(/[/\\]/).pop() ?? filePath
    if (n.includes('edit') || n.includes('patch')) {
      const oldStr = args.old_string as string | undefined
      return oldStr ? `${short} (${t('messageList.replaceChars', { count: oldStr.length })})` : short
    }
    if (n.includes('write')) return `→ ${short}`
    return short
  }

  // Bash/命令 — 显示命令摘要
  const cmd = args.command ?? args.cmd
  if (typeof cmd === 'string' && cmd) {
    const firstLine = cmd.split('\n')[0]
    return firstLine.length > 60 ? firstLine.slice(0, 57) + '...' : firstLine
  }

  // 搜索 — 显示搜索模式
  const pattern = args.pattern ?? args.query ?? args.regex
  if (typeof pattern === 'string' && pattern) return `"${pattern}"`

  // 通用: 显示第一个字符串参数
  for (const [, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0) {
      return v.length > 50 ? v.slice(0, 47) + '...' : v
    }
  }
  return ''
}

/** MCP 调用在响应中断后被按协议重发的次数；模型所见结果把调用包在 data.data 里，原始输出只包一层。 */
export function readMcpReissueCount(result: string | undefined): number {
  if (!result?.includes('"reissued"')) return 0
  try {
    const record: unknown = JSON.parse(result)
    if (!isRecord(record)) return 0
    const envelope = isRecord(record.output) ? record.output : isRecord(record.payload) ? record.payload : record
    const data = isRecord(envelope.data) ? envelope.data : envelope
    const call = isRecord(data.data) ? data.data : data
    return Number.isSafeInteger(call.reissued) && (call.reissued as number) > 0 ? call.reissued as number : 0
  } catch { return 0 }
}

/** 从工具结果中提取摘要 — 折叠状态下显示关键信息 */
export function getResultSummary(name: string, result: string | undefined, status: string, t: Translator): string {
  if (!result || status === 'running') return ''
  if (status === 'failed') {
    try {
      const record: unknown = JSON.parse(result)
      if (isRecord(record)) {
        const envelope = isRecord(record.output) ? record.output : isRecord(record.payload) ? record.payload : record
        const data = isRecord(envelope.data) ? envelope.data : envelope
        const failure = readMcpDiagnosticState(data.diagnostic)
        if (failure) return describeMcpFailure(failure, t)
      }
    } catch { /* Existing plain-text tool results use the fallback below. */ }
    if (result.includes(MCP_UNKNOWN_COMPLETION_MESSAGE) || result.includes('MCP call completion is unknown; inspect the current state')) return t('messageList.mcp.completionUnknown')
    // 提取第一行错误信息
    const newline = result.indexOf('\n')
    const firstLine = newline < 0 ? result : result.slice(0, newline)
    return firstLine.length > 40 ? firstLine.slice(0, 37) + '...' : firstLine
  }

  const n = name.toLowerCase()
  let lineCount = 1
  let nonEmptyLineCount = 0
  let lineHasContent = false
  for (let index = 0; index < result.length; index += 1) {
    const char = result[index]!
    if (char === '\n') {
      lineCount += 1
      if (lineHasContent) nonEmptyLineCount += 1
      lineHasContent = false
    } else if (!/\s/u.test(char)) {
      lineHasContent = true
    }
  }
  if (lineHasContent) nonEmptyLineCount += 1

  // Bash — 显示行数
  if (n !== 'run_tool_script' && n !== 'run_code' && (n.includes('bash') || n.includes('exec') || n.includes('run') || n.includes('shell'))) {
    if (lineCount <= 1 && result.trim().length === 0) return t('messageList.noOutput')
    return t('messageList.lines', { count: lineCount })
  }

  if (resolveBuiltinToolLogicalName(name) === 'view_image' || n === 'view_image') {
    try {
      const parsed: unknown = JSON.parse(result)
      if (isRecord(parsed)) {
        const inner = isRecord(parsed.data) ? (isRecord(parsed.data.data) ? parsed.data.data : parsed.data) : parsed
        if (typeof inner.width === 'number' && typeof inner.height === 'number' && inner.width > 0 && inner.height > 0) {
          return `${inner.width} × ${inner.height}`
        }
      }
    } catch { /* Fall back to default summary below. */ }
    return ''
  }

  // 文件读取 — 显示行数
  if (n.includes('read') || /(^|[_-])cat([_-]|$)/u.test(n) || n.includes('view')) {
    return t('messageList.lines', { count: lineCount })
  }

  // 搜索 — 显示匹配数
  if (n.includes('search') || n.includes('grep') || n.includes('find') || n.includes('glob')) {
    return t('messageList.matches', { count: nonEmptyLineCount })
  }

  // 写入/编辑 — 简单状态
  if (n.includes('write') || n.includes('edit') || n.includes('patch')) {
    return t('messageList.applied')
  }

  // 通用
  if (lineCount > 1) return t('messageList.lines', { count: lineCount })
  return result.length > 30 ? result.slice(0, 27) + '...' : result
}

const TOOL_ARGUMENTS_PREVIEW_MAX_CHARS = 2_000
const TOOL_ARGUMENTS_PREVIEW_MAX_COLLECTION_ITEMS = 100
const TOOL_ARGUMENTS_PREVIEW_TRUNCATED = '[preview truncated]'

/** Builds a bounded display-only clone before JSON serialization. */
export function formatToolArgumentsPreview(
  value: Record<string, unknown>,
  maxChars = TOOL_ARGUMENTS_PREVIEW_MAX_CHARS,
): string {
  const normalizedMaxChars = Number.isFinite(maxChars)
    ? Math.max(1, Math.floor(maxChars))
    : TOOL_ARGUMENTS_PREVIEW_MAX_CHARS
  const budget = { remaining: normalizedMaxChars }
  const ancestors = new WeakSet<object>()

  const project = (candidate: unknown): unknown => {
    if (budget.remaining <= 0) return TOOL_ARGUMENTS_PREVIEW_TRUNCATED
    if (typeof candidate === 'string') {
      const retainedLength = Math.min(candidate.length, budget.remaining)
      budget.remaining -= retainedLength
      return retainedLength < candidate.length
        ? `${candidate.slice(0, Math.max(0, retainedLength - 1))}…`
        : candidate
    }
    if (candidate === null || typeof candidate === 'boolean' || typeof candidate === 'number') {
      budget.remaining -= String(candidate).length
      return candidate
    }
    if (typeof candidate !== 'object') return String(candidate)
    if (ancestors.has(candidate)) return '[circular]'
    ancestors.add(candidate)
    try {
      if (Array.isArray(candidate)) {
        const output: unknown[] = []
        const limit = Math.min(candidate.length, TOOL_ARGUMENTS_PREVIEW_MAX_COLLECTION_ITEMS)
        for (let index = 0; index < limit && budget.remaining > 0; index += 1) {
          output.push(project(candidate[index]))
        }
        if (output.length < candidate.length) output.push(TOOL_ARGUMENTS_PREVIEW_TRUNCATED)
        return output
      }
      const output: Record<string, unknown> = {}
      let count = 0
      for (const key in candidate as Record<string, unknown>) {
        if (!Object.prototype.hasOwnProperty.call(candidate, key)) continue
        if (count >= TOOL_ARGUMENTS_PREVIEW_MAX_COLLECTION_ITEMS || budget.remaining <= 0) {
          output[TOOL_ARGUMENTS_PREVIEW_TRUNCATED] = true
          break
        }
        const previewKey = key.length > 128 ? `${key.slice(0, 127)}…` : key
        budget.remaining -= previewKey.length
        output[previewKey] = project((candidate as Record<string, unknown>)[key])
        count += 1
      }
      return output
    } finally {
      ancestors.delete(candidate)
    }
  }

  const serialized = JSON.stringify(project(value), null, 2)
  return serialized.length > normalizedMaxChars
    ? `${serialized.slice(0, Math.max(0, normalizedMaxChars - 4))}\n...`
    : serialized
}
