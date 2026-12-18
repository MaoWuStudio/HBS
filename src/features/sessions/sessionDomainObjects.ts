// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCommandEventSnapshot } from '@/store'
import type { ChatAttachment, ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import type {
  SessionObjectAction,
  ToolResultPayloadCache,
} from '@/features/sessions/sessionObjects'
import {
  deriveResultSessionObjects,
  deriveRuntimeSessionObjects,
  deriveSessionObjects,
} from '@/features/sessions/sessionObjects'
import { deriveSessionObjectState } from '@/features/sessions/sessionObjectState'

export type TaskCardStatus = 'pending' | 'in_progress' | 'completed' | 'failed'
export type SessionEvidenceKind = 'attachment' | 'tool_result' | 'runtime_event' | 'diff_excerpt' | 'file_snapshot'
export type TaskLifecycleStage = 'created' | 'executing' | 'completed' | 'failed'

export interface TaskLifecycleState {
  createdAt: number
  currentStage: TaskLifecycleStage
  enteredAt: number
  stages: TaskLifecycleStage[]
  hasActiveExecution: boolean
}

export interface SessionEvidence {
  id: string
  kind: SessionEvidenceKind
  title: string
  summary: string
  timestamp: number
  path?: string
  startLine?: number
  endLine?: number
  excerpt?: string
  sourceObjectId?: string
  messageId?: string
  toolCallId?: string
  eventId?: string
  attachmentName?: string
  executionProvenance?: ToolCall['executionProvenance']
  providerName?: string
  linkedObjectIds: string[]
  contextNodeIds: string[]
  taskIds: string[]
}

export interface ContextNode {
  id: string
  path: string
  label: string
  latestTimestamp: number
  startLine?: number
  endLine?: number
  linkedObjectIds: string[]
  evidenceIds: string[]
  taskIds: string[]
}

export interface TaskCard {
  id: string
  key: string
  title: string
  summary: string
  status: TaskCardStatus
  lifecycle: TaskLifecycleState
  latestTimestamp: number
  path?: string
  txnRef?: string
  startLine?: number
  endLine?: number
  primaryAction?: SessionObjectAction
  linkedObjectIds: string[]
  contextNodeIds: string[]
  evidenceIds: string[]
  resultIds: string[]
  runtimeIds: string[]
}

export interface SessionDomainObjects {
  tasks: TaskCard[]
  contextNodes: ContextNode[]
  evidence: SessionEvidence[]
}

export interface SessionDomainObjectIndex {
  taskById: Map<string, TaskCard>
  contextNodeById: Map<string, ContextNode>
  contextNodeByPath: Map<string, ContextNode>
  evidenceById: Map<string, SessionEvidence>
  objectToTaskIds: Map<string, string[]>
  objectToEvidence: Map<string, SessionEvidence[]>
  resultToEvidence: Map<string, SessionEvidence[]>
  runtimeToEvidence: Map<string, SessionEvidence[]>
}

export interface SessionDomainObjectGraphSnapshot {
  version: 1
  recordedAt: number
  preferredAnchor: {
    path: string | null
    txnRef?: string
    sourceMessageId?: string
    sourceToolCallId?: string
    taskId?: string
  } | null
  tasks: Array<{
    id: string
    title: string
    status: TaskCardStatus
    path?: string
    txnRef?: string
    sourceMessageId?: string
    sourceToolCallId?: string
    contextNodeIds: string[]
    evidenceIds: string[]
    resultIds: string[]
    runtimeIds: string[]
  }>
  contextNodes: Array<{
    id: string
    path: string
    label: string
    startLine?: number
    endLine?: number
    taskIds: string[]
    evidenceIds: string[]
    linkedObjectIds: string[]
  }>
  evidence: Array<{
    id: string
    kind: SessionEvidenceKind
    title: string
    summary: string
    path?: string
    startLine?: number
    endLine?: number
    sourceObjectId?: string
    messageId?: string
    toolCallId?: string
    executionProvenance?: ToolCall['executionProvenance']
    providerName?: string
    taskIds: string[]
    contextNodeIds: string[]
    linkedObjectIds: string[]
  }>
  relations: {
    objectToTaskIds: Record<string, string[]>
    objectToEvidenceIds: Record<string, string[]>
  }
}

export const SESSION_DOMAIN_OBJECT_GRAPH_KEY = 'sessionDomainObjectGraphV1'

function summarizeAttachment(attachment: ChatAttachment): string {
  const kind = attachment.type === 'image' ? '图片附件' : '文件附件'
  const mime = attachment.mimeType?.trim()
  return mime ? `${kind} · ${mime}` : kind
}

function summarizeResultDetail(detail: string): string {
  const trimmed = detail.trim()
  if (!trimmed) {
    return '工具结果'
  }
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed
}

function summarizeExcerpt(excerpt?: string, fallback = '片段') {
  const trimmed = excerpt?.trim()
  if (!trimmed) {
    return fallback
  }
  const firstLine = trimmed.split('\n')[0]?.trim() ?? ''
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine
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

function pickPathCandidate(source?: Record<string, unknown> | null) {
  if (!source) return undefined

  return [
    source.path,
    source.filePath,
    source.file_path,
    source.relativePath,
    source.relative_path,
  ].find((value): value is string => typeof value === 'string' && value.trim().length > 0)
}

function resolveToolResultPayload(toolCall: ToolCall, cache: ToolResultPayloadCache) {
  if (cache.has(toolCall)) {
    return cache.get(toolCall) ?? null
  }
  const payload = safeParseObject(toolCall.result)
  cache.set(toolCall, payload)
  return payload
}

function extractToolCallPath(toolCall: ToolCall, cache: ToolResultPayloadCache) {
  const payload = resolveToolResultPayload(toolCall, cache)
  const data = payload?.data && typeof payload.data === 'object'
    ? payload.data as Record<string, unknown>
    : null

  return pickPathCandidate(data) ?? pickPathCandidate(toolCall.arguments as Record<string, unknown>)
}

function extractToolCallRange(toolCall: ToolCall, cache: ToolResultPayloadCache) {
  const payload = resolveToolResultPayload(toolCall, cache)
  const data = payload?.data && typeof payload.data === 'object'
    ? payload.data as Record<string, unknown>
    : null

  return {
    startLine: typeof data?.start_line === 'number' ? data.start_line : undefined,
    endLine: typeof data?.end_line === 'number' ? data.end_line : undefined,
    excerpt: typeof data?.excerpt === 'string' ? data.excerpt : undefined,
  }
}

interface ToolLifecycleTimestamps {
  earliest: number
  active: number
  completed: number
  failed: number
}

const EMPTY_TOOL_LIFECYCLE_TIMESTAMPS: ToolLifecycleTimestamps = Object.freeze({
  earliest: Number.POSITIVE_INFINITY,
  active: 0,
  completed: 0,
  failed: 0,
})

function indexToolLifecycleTimestamps(
  messages: readonly ChatMessage[],
  toolResultPayloadCache: ToolResultPayloadCache,
) {
  const timestampsByPath = new Map<string, ToolLifecycleTimestamps>()

  for (const message of messages) {
    for (const toolCall of message.toolCalls ?? []) {
      if (isProviderObservedToolCall(toolCall)) {
        continue
      }
      const path = extractToolCallPath(toolCall, toolResultPayloadCache)
      if (!path) {
        continue
      }
      const current = timestampsByPath.get(path) ?? EMPTY_TOOL_LIFECYCLE_TIMESTAMPS
      timestampsByPath.set(path, {
        earliest: Math.min(current.earliest, message.timestamp),
        active: toolCall.status === 'pending' || toolCall.status === 'running'
          ? Math.max(current.active, message.timestamp)
          : current.active,
        completed: toolCall.status === 'completed'
          ? Math.max(current.completed, message.timestamp)
          : current.completed,
        failed: toolCall.status === 'failed'
          ? Math.max(current.failed, message.timestamp)
          : current.failed,
      })
    }
  }

  return timestampsByPath
}

function isWriteLikeToolName(toolName: string) {
  return (
    toolName.includes('edit')
    || toolName.includes('write')
    || toolName.includes('replace')
    || toolName.includes('append')
    || toolName.includes('commit')
  )
}

function isProviderObservedToolCall(toolCall: ToolCall) {
  return toolCall.executionProvenance === 'provider_observed'
}

function isProviderObservedResult(
  result: ReturnType<typeof deriveResultSessionObjects>[number],
) {
  return result.executionProvenance === 'provider_observed'
}

function deriveTaskLifecycle(input: {
  key: string
  group: ReturnType<typeof deriveSessionObjectState>['groups'][number]
  matchingToolTimestamps: ToolLifecycleTimestamps
  runtimeEvents: ReturnType<typeof deriveRuntimeSessionObjects>
}): TaskLifecycleState {
  const matchingToolTimestamps = input.matchingToolTimestamps
  const createdAt = Math.min(
    input.group.objects.reduce((min, object) => Math.min(min, object.timestamp), input.group.latestTimestamp),
    matchingToolTimestamps.earliest,
  )
  const markers: Array<{ stage: TaskLifecycleStage; timestamp: number }> = [{
    stage: 'created',
    timestamp: Number.isFinite(createdAt) ? createdAt : input.group.latestTimestamp,
  }]

  const runtimeExecutionTimestamp = input.runtimeEvents
    .filter((event) => input.group.txnRef ? event.txnRef === input.group.txnRef : event.path === input.group.path)
    .reduce((latest, event) => Math.max(latest, event.timestamp), 0)
  const executionTimestamp = Math.max(matchingToolTimestamps.active, runtimeExecutionTimestamp)
  if (executionTimestamp > 0) {
    markers.push({
      stage: 'executing',
      timestamp: executionTimestamp,
    })
  }

  const completionTimestamp = Math.max(
    input.group.objects
    .filter((object) => object.kind === 'result'
      && object.executionProvenance !== 'provider_observed'
      && object.status === 'completed')
    .reduce((latest, object) => Math.max(latest, object.timestamp), 0),
    matchingToolTimestamps.completed,
  )
  if (completionTimestamp > 0) {
    markers.push({
      stage: 'completed',
      timestamp: completionTimestamp,
    })
  }

  const failureTimestamp = Math.max(
    input.group.objects
    .filter((object) => (
      object.kind === 'result'
      && object.executionProvenance !== 'provider_observed'
      && object.status === 'failed'
    ) || (object.kind === 'runtime' && !object.ok))
    .reduce((latest, object) => Math.max(latest, object.timestamp), 0),
    matchingToolTimestamps.failed,
  )
  if (failureTimestamp > 0) {
    markers.push({
      stage: 'failed',
      timestamp: failureTimestamp,
    })
  }

  const hasActiveExecution = executionTimestamp > 0 && executionTimestamp >= Math.max(completionTimestamp, failureTimestamp)
  let currentStage: TaskLifecycleStage = 'created'
  let enteredAt = markers[0]!.timestamp

  if (failureTimestamp > 0 && failureTimestamp >= Math.max(completionTimestamp, executionTimestamp)) {
    currentStage = 'failed'
    enteredAt = failureTimestamp
  } else if (completionTimestamp > 0 && completionTimestamp >= executionTimestamp) {
    currentStage = 'completed'
    enteredAt = completionTimestamp
  } else if (hasActiveExecution) {
    currentStage = 'executing'
    enteredAt = executionTimestamp
  }

  return {
    createdAt: markers[0]!.timestamp,
    currentStage,
    enteredAt,
    stages: [...new Set(markers.sort((left, right) => left.timestamp - right.timestamp).map((item) => item.stage))],
    hasActiveExecution,
  }
}

function deriveTaskCardStatus(lifecycle: TaskLifecycleState): TaskCardStatus {
  if (lifecycle.currentStage === 'created') {
    return 'pending'
  }
  if (lifecycle.currentStage === 'failed') {
    return 'failed'
  }
  if (lifecycle.currentStage === 'executing') {
    return 'in_progress'
  }
  return 'completed'
}

function mergeLineRange(target: { startLine?: number; endLine?: number }, next: { startLine?: number; endLine?: number }) {
  if (typeof next.startLine !== 'number') {
    return
  }

  target.startLine = typeof target.startLine === 'number'
    ? Math.min(target.startLine, next.startLine)
    : next.startLine

  const nextEnd = typeof next.endLine === 'number' ? next.endLine : next.startLine
  target.endLine = typeof target.endLine === 'number'
    ? Math.max(target.endLine, nextEnd)
    : nextEnd
}

export function deriveSessionDomainObjects(input: {
  messages: ChatMessage[]
  commandEvents: RuntimeCommandEventSnapshot[]
  toolResultPayloadCache?: ToolResultPayloadCache
}): SessionDomainObjects {
  const toolResultPayloadCache = input.toolResultPayloadCache ?? new WeakMap()
  const hostFactMessages = input.messages.map((message) => {
    if (!message.toolCalls?.some(isProviderObservedToolCall)) {
      return message
    }
    return {
      ...message,
      toolCalls: message.toolCalls.filter((toolCall) => !isProviderObservedToolCall(toolCall)),
    }
  })
  const sessionObjects = deriveSessionObjects({
    messages: hostFactMessages,
    commandEvents: input.commandEvents,
    toolResultPayloadCache,
    limits: {
      results: 20,
      runtime: 20,
    },
  })
  const sessionObjectState = deriveSessionObjectState(sessionObjects)
  const resultObjects = deriveResultSessionObjects(input.messages, 20, toolResultPayloadCache)
  const runtimeObjects = deriveRuntimeSessionObjects(input.commandEvents, 20)
  const toolLifecycleTimestamps = indexToolLifecycleTimestamps(
    input.messages,
    toolResultPayloadCache,
  )
  const evidence: SessionEvidence[] = []

  input.messages.forEach((message) => {
    message.attachments?.forEach((attachment, index) => {
      evidence.push({
        id: `attachment:${message.id}:${index}`,
        kind: 'attachment',
        title: attachment.name,
        summary: summarizeAttachment(attachment),
        timestamp: message.timestamp,
        messageId: message.id,
        attachmentName: attachment.name,
        linkedObjectIds: [],
        contextNodeIds: [],
        taskIds: [],
      })
    })
  })

  resultObjects.forEach((result) => {
    const sourceMessageId = result.sourceMessageId ?? result.id.split(':')[0] ?? undefined
    const sourceToolCallId = result.toolCallId
    const sourceMessage = sourceMessageId
      ? input.messages.find((message) => message.id === sourceMessageId)
      : undefined
    const sourceToolCall = sourceMessage?.toolCalls?.find((toolCall) => toolCall.id === sourceToolCallId)
    const range = sourceToolCall
      ? extractToolCallRange(sourceToolCall, toolResultPayloadCache)
      : { startLine: result.startLine, endLine: result.endLine, excerpt: undefined }

    evidence.push({
      id: `evidence:result:${result.id}`,
      kind: 'tool_result',
      title: result.toolName,
      summary: summarizeResultDetail(result.detail),
      timestamp: result.timestamp,
      path: result.path,
      ...(typeof range.startLine === 'number' ? { startLine: range.startLine } : {}),
      ...(typeof range.endLine === 'number' ? { endLine: range.endLine } : {}),
      ...(range.excerpt ? { excerpt: range.excerpt } : {}),
      sourceObjectId: result.id,
      toolCallId: result.toolCallId,
      ...(result.executionProvenance ? { executionProvenance: result.executionProvenance } : {}),
      ...(result.providerName ? { providerName: result.providerName } : {}),
      linkedObjectIds: [result.id],
      contextNodeIds: [],
      taskIds: [],
    })

    if (result.path && !isProviderObservedResult(result)) {
      evidence.push({
        id: `evidence:file_snapshot:${result.id}`,
        kind: 'file_snapshot',
        title: result.path,
        summary: [
          '文件快照',
          typeof range.startLine === 'number'
            ? `L${range.startLine}${typeof range.endLine === 'number' && range.endLine !== range.startLine ? `-${range.endLine}` : ''}`
            : null,
          summarizeExcerpt(range.excerpt, '来自工具结果'),
        ].filter((part): part is string => Boolean(part)).join(' · '),
        timestamp: result.timestamp,
        path: result.path,
        ...(typeof range.startLine === 'number' ? { startLine: range.startLine } : {}),
        ...(typeof range.endLine === 'number' ? { endLine: range.endLine } : {}),
        ...(range.excerpt ? { excerpt: range.excerpt } : {}),
        sourceObjectId: result.id,
        toolCallId: result.toolCallId,
        linkedObjectIds: [result.id],
        contextNodeIds: [],
        taskIds: [],
      })
    }

    if (result.path && !isProviderObservedResult(result) && isWriteLikeToolName(result.toolName)) {
      evidence.push({
        id: `evidence:diff_excerpt:${result.id}`,
        kind: 'diff_excerpt',
        title: result.toolName,
        summary: [
          result.path,
          summarizeExcerpt(range.excerpt, summarizeResultDetail(result.detail)),
        ].filter((part): part is string => Boolean(part)).join(' · '),
        timestamp: result.timestamp,
        path: result.path,
        ...(typeof range.startLine === 'number' ? { startLine: range.startLine } : {}),
        ...(typeof range.endLine === 'number' ? { endLine: range.endLine } : {}),
        ...(range.excerpt ? { excerpt: range.excerpt } : {}),
        sourceObjectId: result.id,
        toolCallId: result.toolCallId,
        linkedObjectIds: [result.id],
        contextNodeIds: [],
        taskIds: [],
      })
    }
  })

  runtimeObjects.forEach((runtime) => {
    evidence.push({
      id: `evidence:runtime:${runtime.id}`,
      kind: 'runtime_event',
      title: runtime.command,
      summary: runtime.summary,
      timestamp: runtime.timestamp,
      path: runtime.path,
      sourceObjectId: runtime.id,
      eventId: runtime.eventId,
      linkedObjectIds: [runtime.id],
      contextNodeIds: [],
      taskIds: [],
    })
  })

  const evidenceByPath = new Map<string, number[]>()
  const evidenceByObject = new Map<string, number[]>()
  const runtimeIdsByTransaction = new Map<string, string[]>()
  evidence.forEach((item, index) => {
    if (item.path) appendIndex(evidenceByPath, item.path, index)
    if (item.sourceObjectId) appendIndex(evidenceByObject, item.sourceObjectId, index)
  })
  for (const runtime of runtimeObjects) {
    if (runtime.txnRef) appendIndex(runtimeIdsByTransaction, runtime.txnRef, runtime.id)
  }
  function groupEvidenceIds(path: string | undefined, objectIds: string[], txnRef?: string) {
    const indexes = new Set(path ? evidenceByPath.get(path) : [])
    for (const id of [...objectIds, ...(txnRef ? runtimeIdsByTransaction.get(txnRef) ?? [] : [])]) {
      for (const index of evidenceByObject.get(id) ?? []) indexes.add(index)
    }
    return [...indexes].sort((a, b) => a - b).map(index => evidence[index]!.id)
  }

  const contextNodes = sessionObjectState.groups
    .filter((group) => !!group.path)
    .map<ContextNode>((group) => {
      const lineRange: { startLine?: number; endLine?: number } = {}
      group.objects.forEach((object) => {
        mergeLineRange(lineRange, {
          startLine: object.startLine,
          endLine: object.endLine,
        })
      })

      const linkedObjectIds = group.objects.map((object) => object.id)
      const evidenceIds = groupEvidenceIds(group.path, linkedObjectIds)

      return {
        id: `context:${group.path}`,
        path: group.path!,
        label: group.path!,
        latestTimestamp: group.latestTimestamp,
        linkedObjectIds,
        evidenceIds,
        taskIds: [],
        ...(typeof lineRange.startLine === 'number' ? { startLine: lineRange.startLine } : {}),
        ...(typeof lineRange.endLine === 'number' ? { endLine: lineRange.endLine } : {}),
      }
    })

  const contextIdsByPath = new Map<string, string[]>()
  for (const node of contextNodes) appendIndex(contextIdsByPath, node.path, node.id)
  const tasks = sessionObjectState.groups.map<TaskCard>((group) => {
    const linkedObjectIds = group.objects.map((object) => object.id)
    const matchingContextNodeIds = group.path ? contextIdsByPath.get(group.path) ?? [] : []
    const evidenceIds = groupEvidenceIds(group.path, linkedObjectIds, group.txnRef)

    const firstObjectWithRange = group.objects.find((object) => typeof object.startLine === 'number')
    const lifecycle = deriveTaskLifecycle({
      key: group.key,
      group,
      matchingToolTimestamps: group.path
        ? toolLifecycleTimestamps.get(group.path) ?? EMPTY_TOOL_LIFECYCLE_TIMESTAMPS
        : EMPTY_TOOL_LIFECYCLE_TIMESTAMPS,
      runtimeEvents: runtimeObjects,
    })
    return {
      id: `task:${group.key}`,
      key: group.key,
      title: group.latestTitle,
      summary: group.latestSummary,
      status: deriveTaskCardStatus(lifecycle),
      lifecycle,
      latestTimestamp: group.latestTimestamp,
      path: group.path,
      txnRef: group.txnRef,
      ...(typeof firstObjectWithRange?.startLine === 'number' ? { startLine: firstObjectWithRange.startLine } : {}),
      ...(typeof firstObjectWithRange?.endLine === 'number' ? { endLine: firstObjectWithRange.endLine } : {}),
      primaryAction: group.latestAction,
      linkedObjectIds,
      contextNodeIds: matchingContextNodeIds,
      evidenceIds,
      resultIds: group.objects.filter((object) => object.kind === 'result').map((object) => object.id),
      runtimeIds: group.objects.filter((object) => object.kind === 'runtime').map((object) => object.id),
    }
  })

  const taskIdsByPath = new Map<string, string[]>()
  const taskIdsByObjectId = new Map<string, string[]>()

  tasks.forEach((task) => {
    if (task.path) {
      appendIndex(taskIdsByPath, task.path, task.id)
    }
    task.linkedObjectIds.forEach((objectId) => {
      appendIndex(taskIdsByObjectId, objectId, task.id)
    })
  })

  contextNodes.forEach((contextNode) => {
    contextNode.taskIds = taskIdsByPath.get(contextNode.path) ?? []
  })

  const contextsByObject = new Map<string, string[]>()
  for (const node of contextNodes) for (const id of node.linkedObjectIds) appendIndex(contextsByObject, id, node.id)
  const enrichedEvidence = evidence.map<SessionEvidence>((item) => {
    const relatedTaskIds = new Set<string>()
    const relatedContextNodeIds = new Set<string>()

    if (item.path) {
      ;(taskIdsByPath.get(item.path) ?? []).forEach((taskId) => relatedTaskIds.add(taskId))
      const matchingContext = contextIdsByPath.get(item.path)?.[0]
      if (matchingContext) {
        relatedContextNodeIds.add(matchingContext)
      }
    }

    item.linkedObjectIds.forEach((objectId) => {
      ;(taskIdsByObjectId.get(objectId) ?? []).forEach((taskId) => relatedTaskIds.add(taskId))
      for (const id of contextsByObject.get(objectId) ?? []) relatedContextNodeIds.add(id)
    })

    return {
      ...item,
      contextNodeIds: [...relatedContextNodeIds],
      taskIds: [...relatedTaskIds],
    }
  })

  return {
    tasks,
    contextNodes,
    evidence: enrichedEvidence.sort((left, right) => right.timestamp - left.timestamp),
  }
}

function appendIndex<T>(index: Map<string, T[]>, key: string, value: T) {
  const group = index.get(key)
  if (group) group.push(value)
  else index.set(key, [value])
}

export function indexSessionDomainObjects(domain: SessionDomainObjects): SessionDomainObjectIndex {
  const taskById = new Map(domain.tasks.map((task) => [task.id, task]))
  const contextNodeById = new Map(domain.contextNodes.map((node) => [node.id, node]))
  const contextNodeByPath = new Map(domain.contextNodes.map((node) => [node.path, node]))
  const evidenceById = new Map(domain.evidence.map((item) => [item.id, item]))
  const objectToTaskIds = new Map<string, string[]>()
  const objectToEvidence = new Map<string, SessionEvidence[]>()
  const resultToEvidence = new Map<string, SessionEvidence[]>()
  const runtimeToEvidence = new Map<string, SessionEvidence[]>()

  domain.tasks.forEach((task) => {
    task.linkedObjectIds.forEach((objectId) => {
      appendIndex(objectToTaskIds, objectId, task.id)
    })
  })

  domain.evidence.forEach((item) => {
    item.linkedObjectIds.forEach((objectId) => {
      appendIndex(objectToEvidence, objectId, item)
    })

    if (item.kind === 'tool_result' && item.sourceObjectId) {
      appendIndex(resultToEvidence, item.sourceObjectId, item)
    }

    if (item.kind === 'runtime_event' && item.sourceObjectId) {
      appendIndex(runtimeToEvidence, item.sourceObjectId, item)
    }
  })

  return {
    taskById,
    contextNodeById,
    contextNodeByPath,
    evidenceById,
    objectToTaskIds,
    objectToEvidence,
    resultToEvidence,
    runtimeToEvidence,
  }
}

function mapToRecord<T>(input: Map<string, T[]>, mapper?: (value: T) => string): Record<string, string[]> {
  return [...input.entries()].reduce<Record<string, string[]>>((acc, [key, values]) => {
    acc[key] = mapper ? values.map(mapper) : values as string[]
    return acc
  }, {})
}

function deriveTaskSourceAnchor(task: TaskCard) {
  const sourceObjectId = task.resultIds[0] ?? task.linkedObjectIds.find((item) => item.includes(':'))
  if (!sourceObjectId) {
    return {
      sourceMessageId: undefined,
      sourceToolCallId: undefined,
    }
  }

  return {
    sourceMessageId: sourceObjectId.split(':')[0] ?? undefined,
    sourceToolCallId: sourceObjectId.split(':')[1] ?? undefined,
  }
}

export function toSessionDomainObjectGraphSnapshot(
  domain: SessionDomainObjects,
  index: SessionDomainObjectIndex,
  limit = 8,
): SessionDomainObjectGraphSnapshot {
  const limitedTasks = domain.tasks.slice(0, limit)
  const limitedContextNodes = domain.contextNodes
    .filter((node) => limitedTasks.some((task) => task.contextNodeIds.includes(node.id) || task.path === node.path))
    .slice(0, limit)
  const limitedEvidence = domain.evidence
    .filter((item) => limitedTasks.some((task) => task.evidenceIds.includes(item.id) || task.linkedObjectIds.some((objectId) => item.linkedObjectIds.includes(objectId))))
    .slice(0, limit * 2)

  const preferredTask = limitedTasks.find((task) => task.path || task.txnRef) ?? limitedTasks[0]
  const preferredAnchor = preferredTask
    ? {
        path: preferredTask.path ?? null,
        ...(preferredTask.txnRef ? { txnRef: preferredTask.txnRef } : {}),
        ...(deriveTaskSourceAnchor(preferredTask).sourceMessageId ? { sourceMessageId: deriveTaskSourceAnchor(preferredTask).sourceMessageId } : {}),
        ...(deriveTaskSourceAnchor(preferredTask).sourceToolCallId ? { sourceToolCallId: deriveTaskSourceAnchor(preferredTask).sourceToolCallId } : {}),
        taskId: preferredTask.id,
      }
    : null

  const relevantObjectIds = new Set<string>([
    ...limitedTasks.flatMap((task) => task.linkedObjectIds),
    ...limitedEvidence.flatMap((item) => item.linkedObjectIds),
    ...limitedContextNodes.flatMap((node) => node.linkedObjectIds),
  ])

  return {
    version: 1,
    recordedAt: Date.now(),
    preferredAnchor,
    tasks: limitedTasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      ...(task.path ? { path: task.path } : {}),
      ...(task.txnRef ? { txnRef: task.txnRef } : {}),
      ...deriveTaskSourceAnchor(task),
      contextNodeIds: task.contextNodeIds,
      evidenceIds: task.evidenceIds,
      resultIds: task.resultIds,
      runtimeIds: task.runtimeIds,
    })),
    contextNodes: limitedContextNodes.map((node) => ({
      id: node.id,
      path: node.path,
      label: node.label,
      ...(typeof node.startLine === 'number' ? { startLine: node.startLine } : {}),
      ...(typeof node.endLine === 'number' ? { endLine: node.endLine } : {}),
      taskIds: node.taskIds,
      evidenceIds: node.evidenceIds,
      linkedObjectIds: node.linkedObjectIds,
    })),
    evidence: limitedEvidence.map((item) => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      summary: item.summary,
      ...(item.path ? { path: item.path } : {}),
      ...(typeof item.startLine === 'number' ? { startLine: item.startLine } : {}),
      ...(typeof item.endLine === 'number' ? { endLine: item.endLine } : {}),
      ...(item.sourceObjectId ? { sourceObjectId: item.sourceObjectId } : {}),
      ...(item.messageId ? { messageId: item.messageId } : {}),
      ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
      ...(item.executionProvenance ? { executionProvenance: item.executionProvenance } : {}),
      ...(item.providerName ? { providerName: item.providerName } : {}),
      taskIds: item.taskIds,
      contextNodeIds: item.contextNodeIds,
      linkedObjectIds: item.linkedObjectIds,
    })),
    relations: {
      objectToTaskIds: Object.fromEntries(
        [...index.objectToTaskIds.entries()]
          .filter(([key]) => relevantObjectIds.has(key))
          .map(([key, values]) => [key, values]),
      ),
      objectToEvidenceIds: Object.fromEntries(
        [...index.objectToEvidence.entries()]
          .filter(([key]) => relevantObjectIds.has(key))
          .map(([key, values]) => [key, values.map((item) => item.id)]),
      ),
    },
  }
}

export function parseSessionDomainObjectGraphSnapshot(raw: unknown): SessionDomainObjectGraphSnapshot | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const candidate = raw as Partial<SessionDomainObjectGraphSnapshot>
  if (
    candidate.version !== 1
    || !Array.isArray(candidate.tasks)
    || !Array.isArray(candidate.contextNodes)
    || !Array.isArray(candidate.evidence)
    || !candidate.relations
    || typeof candidate.relations !== 'object'
  ) {
    return null
  }

  return {
    version: 1,
    recordedAt: typeof candidate.recordedAt === 'number' ? candidate.recordedAt : 0,
    preferredAnchor: candidate.preferredAnchor ?? null,
    tasks: candidate.tasks,
    contextNodes: candidate.contextNodes,
    evidence: candidate.evidence,
    relations: candidate.relations,
  }
}
