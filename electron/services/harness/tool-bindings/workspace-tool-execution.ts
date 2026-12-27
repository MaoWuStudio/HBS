// SPDX-License-Identifier: MPL-2.0
import { livePerception } from '../../voice/live-perception-coordinator'
import { notifyBrowserUserWait } from '../../browser/browser-workbench-service'
import { notifyComputerUseUserWait } from '../../computer-use/computer-use-service'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { revalidateHostMcpServerToolBinding } from '../mcp/mcp-host-asset-registry'
import { isAppResourcePath } from '@shared/links/appResources'
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { executeAppResourceTool } from '../../app-resources/app-resource-tool'
import { currentFileBatchService } from '../../tools/workspace-files/file-batch-service'
import { currentSettingsApprovalHost } from '../../config/settings-approval-host'
import { assertObjectJsonSchema, validateToolArguments, isJsonObject, type JsonValue } from '@hongbaoshu/harness-core'
import { normalizeExecCommandInput } from '@shared/commands/unifiedExecToolContract'
import { TODO_WRITE_TOOL_NAME } from '@shared/runtime/runtimeTodoContracts'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'
import { classifyGoogleMultimodalFileMimeType } from '@shared/providers/googleMultimodalFiles'
import { discardUnpublishedChatStoredFile, retainChatStoredBytes } from '../../persistence/chat-stored-file'
import { readSessionAttachments, readSessionFileAttachment } from '../../persistence/database/session-file-attachments'
import { createChatAttachmentReadAddress, parseChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { EXTRACT_KEYFRAMES_TOOL_NAME } from '@shared/tools/extractKeyframes'
import { nativeMediaReader } from '@shared/tools/mediaRead'
import { mediaReadOptions, projectHbsHarnessMediaRead, projectRemoteMediaRead } from './media-read-tool'
import { locateRecordingChanges, projectHbsHarnessExtractKeyframes } from './extract-keyframes'
import { CLARIFICATION_TOOL_NAME } from '@shared/tools/clarification'
import { evaluateAgentLifecycleHooks } from '../hooks/agent-hook-runtime'
import { bindRuntimeCapabilityExecutionToHost } from '../runtime-control/runtime-capability-host-binding'
import {
  createMainHostRuntimeCapabilityExecutionTransaction,
  type MainHostRuntimeCapabilityExecutionSuccess,
  type MainHostRuntimeCapabilityTransactionRejection,
} from '../runtime-control/main-host-runtime-capability-execution-transaction'
import type { HbsHarnessToolExecutionPort, HbsHarnessToolHostOutcome } from './tool-resolver'
import {
  type AdmittedRuntimeTool,
  type WorkspaceRuntimeToolSnapshot,
  currentAuthorityFailure,
} from './workspace-tool-admission'
import {
  cancelledOutcome,
  failedOutcome,
  postExecutionUnknownOutcome,
  isRecord,
  projectRuntimeExecutionOutcome,
  projectRuntimeExecutionMedia,
  recordRuntimeExecution,
} from './workspace-tool-outcomes'
import { executeClarificationRuntimeTool, executeRuntimeTodoTool } from './workspace-tool-interactions'

function linkAbortSignals(
  signals: readonly (AbortSignal | undefined)[],
): Readonly<{ signal: AbortSignal; dispose: () => void }> {
  const unique = [...new Set(signals.filter((signal): signal is AbortSignal => Boolean(signal)))]
  if (unique.length === 1) return Object.freeze({ signal: unique[0]!, dispose: () => {} })
  const controller = new AbortController()
  const listeners = unique.map(signal => ({ signal, abort: () => controller.abort(signal.reason) }))
  for (const { signal, abort } of listeners) {
    if (signal.aborted) {
      abort()
      break
    }
    signal.addEventListener('abort', abort, { once: true })
  }
  return Object.freeze({
    signal: controller.signal,
    dispose: () => {
      for (const { signal, abort } of listeners) signal.removeEventListener('abort', abort)
    },
  })
}

function isDurableFileMutation(tool: Readonly<AdmittedRuntimeTool>): boolean {
  return tool.capability.name === 'file_write' || tool.capability.name === 'file_edit'
}

function transactionRejectionOutcome(
  rejection: Readonly<MainHostRuntimeCapabilityTransactionRejection>,
): HbsHarnessToolHostOutcome {
  const reasonCode = `hbs_workspace_runtime_tool_${rejection.reason}`
  switch (rejection.reason) {
    case 'dispatch_closed':
      return cancelledOutcome(reasonCode)
    case 'result_snapshot_invalid':
    case 'result_schema_invalid':
    case 'durable_execution_in_doubt':
    case 'durable_result_replay_unavailable':
    case 'durable_result_replay_invalid':
    case 'durable_result_settlement_failed':
      return postExecutionUnknownOutcome(reasonCode)
    default:
      return failedOutcome(reasonCode)
  }
}

function isEffectfulTool(tool: Readonly<AdmittedRuntimeTool>, args: Readonly<Record<string, unknown>>): boolean {
  if (tool.capability.kind !== 'builtin.tool') return false
  if (tool.capability.name === 'browser') return typeof args.action !== 'string'
    || !['tabs', 'downloads', 'snapshot', 'screenshot', 'wait', 'find_text', 'dropdown_options'].includes(args.action)
  if (tool.capability.name === 'act') return !!args.batch || !['annotate', 'clear_annotations'].includes(String(args.action))
  if (tool.capability.name === 'live_watch') return args.action !== 'status'
  if (tool.capability.name === 'window_manage') return typeof args.op !== 'string' || !['list', 'list_monitors'].includes(args.op)
  return isDurableFileMutation(tool)
    || tool.capability.name === 'generate_audio' || tool.capability.name === 'generate_3d'
    || tool.capability.name === 'generate_video'
    || tool.capability.name === 'generate_image'
    || tool.capability.name === 'run_command'
    || tool.capability.name === 'task_output'
    || tool.capability.name === TODO_WRITE_TOOL_NAME
}

async function executeWorkspaceRuntimeToolBody(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  request: Parameters<HbsHarnessToolExecutionPort['execute']>[0],
): Promise<HbsHarnessToolHostOutcome> {
  const tool = snapshot.toolsByCapabilityId.get(request.capabilityId)
  if (!tool || tool.registration.definition.name !== request.toolName) {
    return failedOutcome('hbs_workspace_runtime_tool_binding_invalid')
  }
  if (tool.capability.kind === 'builtin.tool' && ['file_read', 'media_read', 'extract_keyframes', 'view_image', 'list_files', 'glob_files', 'search_files', 'web_fetch', 'file_write', 'file_edit', 'file_move', 'file_delete'].includes(tool.capability.name)) request.reportTargetState?.('not_started')
  const linked = linkAbortSignals([request.signal, snapshot.dispatchSignal])
  let completedExecution: MainHostRuntimeCapabilityExecutionSuccess | null = null
  let unpublishedMedia: ReturnType<typeof readChatStoredFile> = null
  try {
    const authorityFailure = currentAuthorityFailure(snapshot, linked.signal)
    if (authorityFailure) return cancelledOutcome(authorityFailure)
    if (tool.mcpBinding && !revalidateHostMcpServerToolBinding(tool.mcpBinding)) {
      return failedOutcome('mcp_runtime_identity_conflict')
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === CLARIFICATION_TOOL_NAME) {
      return await executeClarificationRuntimeTool(snapshot, tool, request, linked.signal)
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === TODO_WRITE_TOOL_NAME) {
      return await executeRuntimeTodoTool(snapshot, tool, request, linked.signal)
    }
    if (tool.capability.kind === 'builtin.tool') {
      const name = tool.capability.name, args = request.arguments
      if (name === 'media_read' && snapshot.providerMediaReadRoute) {
        const remote = projectRemoteMediaRead(args, snapshot.providerMediaReadRoute, snapshot.youtubeDisabled)
        if (remote) return remote
      }
      if (name === EXTRACT_KEYFRAMES_TOOL_NAME && isChatAttachmentReadAddress(args.path)) {
        const entries = readSessionAttachments(snapshot.sessionId)
        const id = parseChatAttachmentReadAddress(args.path).attachmentId
        const entry = id === undefined ? undefined : entries.find(candidate => candidate.attachmentId === id)
        if (entry?.kind !== 'file') {
          return {
            status: 'failed', retryable: false, reasonCode: 'extract_keyframes_failed',
            content: [{ type: 'text', text: 'Select an available video attachment in this session.' }],
          }
        }
        const file = entry.file
        const storedFile = file.storedFile ?? await retainChatStoredBytes(Buffer.from(file.content, 'base64'), linked.signal)
        try {
          request.releaseReadLock?.()
        const projected = await projectHbsHarnessExtractKeyframes({
            args, path: createChatAttachmentReadAddress(file.attachmentId), name: file.name, storedFile,
            providerImageMediaTypes: snapshot.providerImageMediaTypes ? [...snapshot.providerImageMediaTypes] : undefined,
            signal: linked.signal,
          })
          const failure = currentAuthorityFailure(snapshot, linked.signal)
          if (failure) return cancelledOutcome(failure)
          if (!readSessionAttachments(snapshot.sessionId).some(candidate =>
            candidate.kind === 'file' && candidate.attachmentId === file.attachmentId
            && candidate.file.content === file.content && candidate.file.storedFile?.id === file.storedFile?.id)) {
            return {
              status: 'failed', retryable: false, reasonCode: 'extract_keyframes_failed',
              content: [{ type: 'text', text: 'Attachment history changed while reading. Read the current attachment list again.' }],
            }
          }
          return projected
        } catch (error) {
          return linked.signal.aborted ? cancelledOutcome('hbs_workspace_runtime_tool_cancelled') : {
            status: 'failed', retryable: false, reasonCode: 'extract_keyframes_failed',
            content: [{ type: 'text', text: error instanceof Error ? error.message : 'Keyframe extraction failed.' }],
          }
        } finally {
          if (!file.storedFile) await discardUnpublishedChatStoredFile(storedFile)
        }
      }
      const viewsSessionAttachment = name === 'view_image' && isChatAttachmentReadAddress(args.path)
      if (isAppResourcePath(args.path) && !viewsSessionAttachment) {
        if (name !== 'file_read' && name !== 'glob_files' && name !== 'search_files') return failedOutcome('app_resource_read_only')
        try {
          const result = await executeAppResourceTool({ tool: name, args, permissionState: snapshot.permissionState, signal: linked.signal,
            assertCurrent: () => { const failure = currentAuthorityFailure(snapshot, linked.signal); if (failure) throw new Error(failure) } })
          return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(result) }], displayJson: JSON.stringify(result), programData: JSON.parse(JSON.stringify(result)) as JsonValue }
        } catch (error) {
          return { status: linked.signal.aborted ? 'cancelled' : 'failed', retryable: false, reasonCode: 'app_resource_read_failed', content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
        }
      }
      if (['file_write', 'file_edit', 'file_move', 'file_delete', 'file_rename'].includes(name)
          && (isAppResourcePath(args.destination_path) || Array.isArray(args.paths) && args.paths.some(isAppResourcePath)
            || Array.isArray(args.items) && args.items.some((item) => isRecord(item) && (isAppResourcePath(item.path) || isAppResourcePath(item.destination_path))))) return failedOutcome('app_resource_read_only')
    }
    if (tool.capability.kind === 'builtin.tool' && (tool.capability.name === 'file_move' || tool.capability.name === 'file_delete')) {
      const service = currentFileBatchService(), approval = currentSettingsApprovalHost(), name = tool.capability.name
      if (!service || !approval) return failedOutcome('file_batch_owner_unavailable')
      const assertCurrent = () => { const failure = currentAuthorityFailure(snapshot, linked.signal); if (failure) throw new Error(failure) }
      let observedTargetStart = false
      const result = await service.execute(name, request.arguments, { context: snapshot.executionContext, permissionState: snapshot.permissionState, invocationId: request.invocationId, signal: linked.signal, assertCurrent,
        onTargetStart: () => { observedTargetStart = true; request.reportTargetState?.('started') },
        approve: async (items) => {
          const reviewed = await approval.requestFileOperations({ tool: name, items, permissionState: snapshot.permissionState, providerToolCallIdentity: request.invocationId, signal: linked.signal, model: snapshot.model, waitForUser: request.waitForUser })
          if (reviewed.approved) return { approved: true }
          return { approved: false, status: reviewed.status === 'timed_out' ? 'unavailable' : reviewed.status, message: reviewed.message }
        },
      })
      // A retained unknown intent alone cannot prove a previous target started.
      const targetStarted = observedTargetStart || result.items.some(item => item.state === 'completed' || item.state === 'restored')
        ? true : result.items.some(item => item.state === 'unknown') ? undefined : false
      const fields = { content: [{ type: 'text' as const, text: JSON.stringify(result) }], displayJson: JSON.stringify(result), programData: JSON.parse(JSON.stringify(result)) as JsonValue, ...(targetStarted === undefined ? {} : { executed: targetStarted, targetStarted }) }
      if (result.items.some((item) => item.state === 'unknown')) return { status: 'post_execution_unknown', ...fields, reasonCode: 'file_batch_effect_unknown' }
      return result.status === 'completed' || result.status === 'undone' ? { status: 'completed', ...fields }
        : { status: result.status === 'cancelled' ? 'cancelled' : 'failed', ...fields, reasonCode: 'file_batch_incomplete', retryable: false }
    }
    let runtimeArguments: Readonly<Record<string, unknown>> = request.arguments
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === 'run_command') {
      const normalized = normalizeExecCommandInput(request.arguments)
      if (normalized.status === 'rejected') {
        return failedOutcome(normalized.reasonCode)
      }
      runtimeArguments = normalized.input as unknown as Readonly<Record<string, unknown>>
    }
    const durableFileMutation = isDurableFileMutation(tool)

    const transaction = createMainHostRuntimeCapabilityExecutionTransaction({
      capabilityEntries: snapshot.capabilities,
      sessionId: snapshot.sessionId,
      turnPermissionState: snapshot.permissionState,
      executionContext: snapshot.executionContext,
      workspacePath: snapshot.workspacePath,
      ...(snapshot.model ? { model: snapshot.model } : {}),
      ...(snapshot.apiProvider && { apiProvider: snapshot.apiProvider }),
      imageFeedback: !!snapshot.providerImageMediaTypes?.size,
      ...(snapshot.reasoningEffort ? { reasoningEffort: snapshot.reasoningEffort } : {}),
      // A detached recording must still observe turn cancellation after this call settles.
      executionSignal: tool.capability.name === 'browser' && request.arguments.action === 'record_start' && snapshot.dispatchSignal
        ? AbortSignal.any([request.signal, snapshot.dispatchSignal]) : linked.signal,
      waitForUser: request.waitForUser,
      onFileMutationTargetStart: () => request.reportTargetState?.('started'),
      onSearchProgress: progress => request.reportProgress?.({ ...progress }),
      onImageGenerationProgress: progress => request.reportProgress?.({ ...progress }),
      ...((tool.capability.name === 'generate_video' || tool.capability.name === 'generate_audio' || tool.capability.name === 'generate_3d' || tool.capability.name === 'generate_image') && { videoInvocation: { callId: request.callId, turnId: request.turnId, modelTurn: request.modelTurn } }),
      onVideoGenerationProgress: progress => request.reportProgress?.({ ...progress }),
      isExecutionOpen: () => currentAuthorityFailure(snapshot, linked.signal) === null,
      activeMediaSidecars: new Set(),
      ...(tool.mcpBinding ? { mcpBinding: tool.mcpBinding } : {}),
      ...(snapshot.requestCommandApproval
        ? { requestCommandApproval: snapshot.requestCommandApproval }
        : {}),
      ...(snapshot.resolveDurableExecutionObserver
        ? { resolveDurableExecutionObserver: snapshot.resolveDurableExecutionObserver }
        : {}),
      // File mutations additionally use Main's durable effect/result observer.
      // Every accepted result is also appended to the Runtime audit ledger below.
    })
    const admission = transaction.admit({
      capabilityId: request.capabilityId,
      args: runtimeArguments,
      stableInvocationIdentity: request.invocationId,
    })
    if (admission.kind === 'rejected') return transactionRejectionOutcome(admission)
    const transactionExecution = await admission.execute()
    if (transactionExecution.kind === 'rejected') {
      return transactionRejectionOutcome(transactionExecution)
    }
    completedExecution = transactionExecution
    if (tool.capability.kind === 'builtin.tool' && (tool.capability.name === 'media_read' || tool.capability.name === EXTRACT_KEYFRAMES_TOOL_NAME) && transactionExecution.result.ok) {
      const output = transactionExecution.result.output
      if (isRecord(output) && isRecord(output.data)) unpublishedMedia = readChatStoredFile(output.data.hbsMultimodalStoredFile)
    }
    if (durableFileMutation && !transactionExecution.durableResultBinding) {
      return postExecutionUnknownOutcome('hbs_workspace_runtime_tool_result_not_durable')
    }
    if (!transactionExecution.durableResultBinding && !isEffectfulTool(tool, request.arguments)) {
      const settledAuthorityFailure = currentAuthorityFailure(snapshot, linked.signal)
      if (settledAuthorityFailure) return cancelledOutcome(settledAuthorityFailure)
    }
    const execution = bindRuntimeCapabilityExecutionToHost({
      request: admission.request,
      result: transactionExecution.result,
      hostEntries: snapshot.capabilities,
      currentSessionId: snapshot.sessionId,
    })
    if (!execution) {
      return postExecutionUnknownOutcome('hbs_workspace_runtime_tool_result_invalid')
    }
    recordRuntimeExecution(snapshot, execution)
    if (
      !transactionExecution.durableResultBinding
      && isEffectfulTool(tool, request.arguments)
      && currentAuthorityFailure(snapshot, linked.signal)
    ) {
      return postExecutionUnknownOutcome(
        'hbs_workspace_runtime_tool_authority_changed_after_effect',
      )
    }

    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === 'media_read' && execution.result.ok) {
      const output = execution.result.output
      const data = isRecord(output) && isRecord(output.data) ? output.data : undefined
      if (!unpublishedMedia || !snapshot.providerMediaReadRoute || typeof data?.name !== 'string' || typeof data.path !== 'string') {
        return failedOutcome('media_read_source_invalid')
      }
      try {
        if (request.arguments.review) request.releaseReadLock?.()
        const projected = await projectHbsHarnessMediaRead({
          path: data.path, name: data.name, args: request.arguments,
          signal: linked.signal, route: snapshot.providerMediaReadRoute, storedFile: unpublishedMedia,
          sessionId: snapshot.sessionId, assertCurrent() {
            const reason = currentAuthorityFailure(snapshot, linked.signal)
            if (reason) throw new Error(reason)
          },
        })
        const failure = currentAuthorityFailure(snapshot, linked.signal)
        if (failure) return cancelledOutcome(failure)
        if (projected.content.some(part => part.type === 'file')) unpublishedMedia = null
        return projected
      } catch (error) {
        return linked.signal.aborted ? cancelledOutcome('hbs_workspace_runtime_tool_cancelled') : {
          status: 'failed', retryable: false, reasonCode: 'media_read_failed',
          content: [{ type: 'text', text: error instanceof Error ? error.message : 'Media read failed.' }],
        }
      }
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === EXTRACT_KEYFRAMES_TOOL_NAME && execution.result.ok) {
      const output = execution.result.output
      const data = isRecord(output) && isRecord(output.data) ? output.data : undefined
      if (!unpublishedMedia || typeof data?.name !== 'string' || typeof data.path !== 'string') {
        return failedOutcome('extract_keyframes_source_invalid')
      }
      try {
        const projected = await projectHbsHarnessExtractKeyframes({
          path: data.path, name: data.name, args: request.arguments, signal: linked.signal,
          storedFile: unpublishedMedia,
          providerImageMediaTypes: snapshot.providerImageMediaTypes ? [...snapshot.providerImageMediaTypes] : undefined,
        })
        const failure = currentAuthorityFailure(snapshot, linked.signal)
        if (failure) return cancelledOutcome(failure)
        return projected
      } catch (error) {
        return linked.signal.aborted ? cancelledOutcome('hbs_workspace_runtime_tool_cancelled') : {
          status: 'failed', retryable: false, reasonCode: 'extract_keyframes_failed',
          content: [{ type: 'text', text: error instanceof Error ? error.message : 'Keyframe extraction failed.' }],
        }
      }
    }
    const outcome = projectRuntimeExecutionMedia(tool, transactionExecution,
      projectRuntimeExecutionOutcome(tool, request, execution), snapshot.providerImageMediaTypes, nativeMediaReader(snapshot.providerMediaReadRoute))
    if (outcome.status === 'completed' && isJsonObject(outcome.programData)
      && isChatAttachmentReadAddress(outcome.programData.attachmentUri)
      && typeof outcome.programData.mimeType === 'string' && outcome.programData.mimeType.startsWith('video/')) {
      const readers = mediaReadOptions(snapshot.providerMediaReadRoute,
        snapshot.capabilities.some(entry => entry.name === EXTRACT_KEYFRAMES_TOOL_NAME), outcome.programData.hasAudio !== false)
      const hints: Record<string, JsonValue> = {}
      if (readers.extract_keyframes && tool.capability.kind === 'builtin.tool'
        && typeof outcome.programData.sha256 === 'string') {
        const uri = outcome.programData.attachmentUri
        try {
          const recording = () => readSessionFileAttachment(snapshot.sessionId, uri).storedFile
          const file = recording()
          if (file?.mediaDelivery === 'video' && file.sha256 === outcome.programData.sha256) {
            const { pairs, frameCount, limited } = await locateRecordingChanges(file, linked.signal)
            if (recording()?.id !== file.id) throw new Error('recording_changed')
            hints.candidateFramePairsSec = pairs
            hints.frameCount = frameCount
            if (limited) hints.candidateListLimited = true
            if (readers.review || readers.media_read) {
              hints.reviewRange = 'Candidates are visual hints only. For a local question use start_sec and exclusive end_sec around the change. Omit both for continuous context or full coverage.'
            }
          }
        } catch {
          // A local indexing failure must not discard a successful recording.
          hints.candidateFramePairsSec = 'unavailable'
        }
        const failure = currentAuthorityFailure(snapshot, linked.signal)
        if (failure) return cancelledOutcome(failure)
      }
      return { ...outcome, programData: { ...outcome.programData, readers, ...hints },
        content: [...outcome.content, { type: 'text', text: JSON.stringify({ readers, pathFrom: 'attachmentUri', ...hints }) }] }
    }
    return outcome
  } catch {
    if (isEffectfulTool(tool, request.arguments)) {
      return postExecutionUnknownOutcome('hbs_workspace_runtime_tool_execution_failed')
    }
    return linked.signal.aborted
      ? cancelledOutcome('hbs_workspace_runtime_tool_cancelled')
      : failedOutcome('hbs_workspace_runtime_tool_execution_failed')
  } finally {
    if (completedExecution?.kind === 'executed') {
      completedExecution.disposeMediaSidecar()
    }
    linked.dispose()
    if (unpublishedMedia) await discardUnpublishedChatStoredFile(unpublishedMedia)
  }
}

export async function executeWorkspaceRuntimeTool(snapshot: Readonly<WorkspaceRuntimeToolSnapshot>, request: Parameters<HbsHarnessToolExecutionPort['execute']>[0]): Promise<HbsHarnessToolHostOutcome> {
  const tool = snapshot.toolsByCapabilityId.get(request.capabilityId)
  if (!tool || tool.registration.definition.name !== request.toolName) return failedOutcome('hbs_workspace_runtime_tool_binding_invalid')
  const linked = linkAbortSignals([request.signal, snapshot.dispatchSignal])
  try {
    const authorityFailure = currentAuthorityFailure(snapshot, linked.signal)
    if (authorityFailure) return cancelledOutcome(authorityFailure)
    const facts = { cwd: snapshot.workspacePath, sessionId: snapshot.sessionId, turnId: snapshot.turnId,
      invocationId: request.invocationId, toolName: tool.capability.name, signal: linked.signal }
    const before = await evaluateAgentLifecycleHooks({ ...facts, event: 'before-tool', details: request.arguments, payload: { model: snapshot.model } })
    if (linked.signal.aborted) return cancelledOutcome('hbs_workspace_runtime_tool_cancelled')
    if (before.blocked) return { status: 'failed', retryable: false, reasonCode: 'agent_hook_blocked', content: [{ type: 'text', text: before.reason ?? 'agent_hook_blocked' }] }
    const wrappedWaitForUser: typeof request.waitForUser = request.waitForUser
      ? async (wait) => {
        notifyComputerUseUserWait(snapshot.sessionId, true)
        notifyBrowserUserWait(snapshot.sessionId, true)
        try {
          return await request.waitForUser!(wait)
        } finally {
          notifyBrowserUserWait(snapshot.sessionId, false)
          notifyComputerUseUserWait(snapshot.sessionId, false)
        }
      }
      : undefined
    let effective = wrappedWaitForUser ? { ...request, waitForUser: wrappedWaitForUser } : request
    if (before.updatedInput) {
      const updated = before.updatedInput
      if (!isJsonObject(updated)) return failedOutcome('agent_hook_input_invalid')
      const schema = tool.registration.definition.inputSchema
      if (tool.registration.schemaValidation !== 'host') assertObjectJsonSchema(schema)
      const validation = tool.registration.schemaValidation === 'host'
        ? await tool.registration.validate!(updated)
        : validateToolArguments(schema as Parameters<typeof validateToolArguments>[0], updated)
      if (!validation.valid) return { status: 'failed', retryable: false, reasonCode: 'agent_hook_input_invalid', content: [{ type: 'text', text: JSON.stringify(validation.issues) }] }
      effective = { ...effective, arguments: updated }
    }
    if (tool.capability.kind === 'builtin.tool' && nativeMediaReader(snapshot.providerMediaReadRoute) !== 'google') {
      if (tool.capability.name === 'media_read' && !snapshot.providerMediaReadRoute) return failedOutcome('media_read_unavailable')
      if (tool.capability.name === 'file_read' && effective.arguments.format === 'media') {
        const category = classifyGoogleMultimodalFileMimeType(undefined,
          typeof effective.arguments.path === 'string' ? effective.arguments.path : undefined)?.category
        if (category === 'audio' || category === 'video') {
          const readers = mediaReadOptions(snapshot.providerMediaReadRoute, category === 'video'
            && snapshot.capabilities.some(entry => entry.name === EXTRACT_KEYFRAMES_TOOL_NAME), true, category === 'video')
          return { ...failedOutcome('media_read_unavailable'), content: [{ type: 'text', text:
            'Available readers for this path: ' + JSON.stringify(readers) }] }
        }
      }
    }
    if (
      tool.capability.kind === 'builtin.tool'
      && tool.capability.name === 'file_read'
      && effective.arguments.format === 'media'
      && snapshot.providerMultimodalFileSupport !== true
    ) {
      return {
        status: 'failed',
        retryable: false,
        reasonCode: 'hbs_workspace_runtime_multimodal_file_route_unsupported',
        content: [{
          type: 'text',
          text: 'This model route does not accept native document slicing (format="media").',
        }],
      }
    }
    // Fresh admission and permissions see the validated effective input.
    const toolName = tool.capability.name
    const reportProgress = isComputerUseToolName(toolName) ? undefined : livePerception.bindExecutionProgress(snapshot.sessionId)
    const stepTitle = typeof effective.arguments.title === 'string' ? effective.arguments.title.trim() : ''
    if (stepTitle) reportProgress?.({ kind: 'step', toolName, stepTitle })
    let result = await executeWorkspaceRuntimeToolBody(snapshot, effective)
    if (before.updatedInput && result.guidesDelivered) result = { ...result, guidesDelivered: false }
    if (result.status === 'failed') {
      reportProgress?.({ kind: 'step', toolName, stepTitle, result: result.reasonCode ?? '失败' })
    }
    try {
      await evaluateAgentLifecycleHooks({ ...facts, event: 'PostToolUse', details: effective.arguments,
        payload: { model: snapshot.model, tool_input: effective.arguments, tool_response: result.programData ?? result.content, status: result.status } })
    } catch (error) {
      console.warn('[AgentHooks] PostToolUse hook failed after tool execution:', error)
    }
    return result
  } finally { linked.dispose() }
}
