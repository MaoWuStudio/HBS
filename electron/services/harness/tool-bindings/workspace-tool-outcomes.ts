// SPDX-License-Identifier: MPL-2.0
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { mergeToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import { isDeepStrictEqual } from 'node:util'
import {
  isJsonObject,
  cloneFrozenJsonValue,
  serializeJson,
  type HarnessContentPart,
  type HarnessFileSlice,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import { projectHbsCommandApprovalReviewerFailure } from '@shared/commands/commandApprovalFailure'
import type { RuntimePromptImageMediaType } from '@shared/runtime/context/runtimePromptImage'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'
import { createHbsStoredFileContentUrl } from '@shared/providers/googleMultimodalFiles'
import type { MediaReadRoute } from '@shared/tools/mediaRead'
import { safeJsonStringify } from '../../ai/direct-api-host-tools/provider-json'
import { projectRuntimeCapabilityExecutionForModel } from '../../ai/direct-api-host-tools/runtime-capability-model-projection'
import type {
  MainHostRuntimeCapabilityExecutionSuccess,
} from '../runtime-control/main-host-runtime-capability-execution-transaction'
import {
  projectRuntimeImagePart,
  takeProviderImageSidecarRuntimePromptImage,
  type ProviderImageSidecar,
} from '../../providers/assets/provider-image-sidecar'
import { projectProviderPromptImage } from '../../providers/assets/provider-prompt-image'
import type { HbsHarnessToolExecutionPort, HbsHarnessToolHostOutcome } from './tool-resolver'
import type { AdmittedRuntimeTool, WorkspaceRuntimeToolSnapshot } from './workspace-tool-admission'

const REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/u

export function isToolReasonCode(value: unknown): value is string {
  return typeof value === 'string' && REASON_CODE_PATTERN.test(value)
}

function fixedOutcomeContent(reasonCode: string): HbsHarnessToolHostOutcome['content'] {
  return Object.freeze([Object.freeze({
    type: 'text' as const,
    text: safeJsonStringify({
      status: 'unavailable',
      reasonCode,
      safeSummary: 'The Host workspace tool boundary could not complete this call.',
      guidance: 'Do not bypass the Host boundary. Continue without this result.',
    }),
  })])
}

export function cancelledOutcome(reasonCode: string): HbsHarnessToolHostOutcome {
  return Object.freeze({
    status: 'cancelled' as const,
    content: fixedOutcomeContent(reasonCode),
    reasonCode,
  })
}

export function failedOutcome(reasonCode: string): HbsHarnessToolHostOutcome {
  return Object.freeze({
    status: 'failed' as const,
    content: fixedOutcomeContent(reasonCode),
    reasonCode,
    retryable: false,
  })
}

export function postExecutionUnknownOutcome(reasonCode: string): HbsHarnessToolHostOutcome {
  return Object.freeze({
    status: 'post_execution_unknown' as const,
    content: fixedOutcomeContent(reasonCode),
    reasonCode,
  })
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isMcpContentEquivalentToStructuredContent(
  rawContent: unknown,
  structuredContent: unknown,
): boolean {
  if (structuredContent === undefined || !Array.isArray(rawContent) || rawContent.length !== 1) {
    return false
  }
  const onlyBlock = rawContent[0]
  if (!isRecord(onlyBlock) || onlyBlock.type !== 'text' || typeof onlyBlock.text !== 'string') {
    return false
  }
  const trimmed = onlyBlock.text.trim()
  if (!trimmed) return false
  try {
    if (onlyBlock.text === JSON.stringify(structuredContent) || trimmed === JSON.stringify(structuredContent)) {
      return true
    }
  } catch {
    return false
  }
  const firstChar = trimmed[0]
  if (firstChar !== '{' && firstChar !== '[' && firstChar !== '"' && firstChar !== '-' && !(firstChar && firstChar >= '0' && firstChar <= '9') && trimmed !== 'true' && trimmed !== 'false' && trimmed !== 'null') {
    return false
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isDeepStrictEqual(parsed, structuredContent)
  } catch {
    return false
  }
}

function readSafeReasonCode(
  result: Readonly<RuntimeCapabilityExecutionResult>,
): string | undefined {
  const output = isRecord(result.output) ? result.output : undefined
  const data = output && isRecord(output.data) ? output.data : undefined
  const candidates = [
    result.recoveryPolicy?.code,
    result.runtimeDecision?.reasonCode,
    output?.reasonCode,
    data?.reasonCode,
  ]
  return candidates.find(isToolReasonCode)
}

export function projectRuntimeExecutionOutcome(
  tool: Readonly<AdmittedRuntimeTool>,
  request: Parameters<HbsHarnessToolExecutionPort['execute']>[0],
  execution: Readonly<{
    request: RuntimeCapabilityExecutionRequest
    result: RuntimeCapabilityExecutionResult
  }>,
): HbsHarnessToolHostOutcome {
  let projection: ReturnType<typeof projectRuntimeCapabilityExecutionForModel>
  try {
    projection = projectRuntimeCapabilityExecutionForModel({
      execution,
      toolCallId: request.invocationId,
      revisionRef: null,
      runtimeCapability: tool.capability,
    })
  } catch {
    return postExecutionUnknownOutcome('hbs_workspace_runtime_tool_projection_failed')
  }
  const outputData = isRecord(execution.result.output) && isRecord(execution.result.output.data) ? execution.result.output.data : undefined
  const mcpCall = tool.capability.kind === 'mcp.tool'
    && execution.result.dispatch?.handler === 'host-mcp-tool-call'
    && outputData?.serverId === execution.result.dispatch.serverId
    && typeof outputData?.toolName === 'string' && typeof outputData.ok === 'boolean'
    && Array.isArray(outputData.errors) ? outputData : undefined
  const mcpResult = mcpCall && isRecord(mcpCall.result) ? mcpCall.result : undefined
  let targetStarted: boolean | undefined
  if (tool.capability.kind === 'mcp.tool') for (let index = execution.result.auditEvents.length - 1; index >= 0; index -= 1) {
    const observed = execution.result.auditEvents[index].data?.targetStarted
    if (typeof observed === 'boolean') { targetStarted = observed; break }
  }
  const hostBrowserResult = tool.capability.kind === 'builtin.tool' && tool.capability.name === 'browser'
    && execution.result.dispatch?.handler === 'host-browser-tool'
  const hostComputerUseResult = tool.capability.kind === 'builtin.tool' && isComputerUseToolName(tool.capability.name)
    && execution.result.dispatch?.handler === 'host-computer-use-tool'
  const reasonCode = readSafeReasonCode(execution.result)
  const hostComputerUseSideEffectUnknown = hostComputerUseResult
    && !execution.result.ok
    && (
      outputData?.sideEffectUnknown === true
      || reasonCode === 'computer_use_cancelled_in_flight'
    )
  if ((hostBrowserResult || (hostComputerUseResult && !hostComputerUseSideEffectUnknown)) && typeof outputData?.targetStarted === 'boolean') {
    targetStarted = outputData.targetStarted
  }
  const targetFacts = targetStarted === undefined ? {} : { executed: targetStarted, targetStarted }
  const hostMcpFailure = tool.capability.kind === 'mcp.tool' && !mcpCall && !execution.result.ok
  const reviewerFailure = hostMcpFailure ? projectHbsCommandApprovalReviewerFailure(outputData?.reviewerFailure) : undefined
  const retryable = hostComputerUseSideEffectUnknown
    ? false
    : (hostMcpFailure || (hostBrowserResult || hostComputerUseResult) && !execution.result.ok) && typeof outputData?.retryable === 'boolean'
        ? outputData.retryable
        : projection.harnessResult.retryable
  const deduplicateStructuredContent = mcpCall !== undefined
    && isMcpContentEquivalentToStructuredContent(mcpCall.content, mcpResult?.structuredContent)
  const modelJson = serializeJson(
    // MCP isError content is an actionable tool result too. The generic Host
    // failure projection intentionally omits arbitrary output, so keep the
    // normalized protocol fields here (never the response's app-only _meta).
    (mcpCall ? {
      ok: mcpCall.ok, status: mcpCall.status, ...targetFacts,
      content: deduplicateStructuredContent
        ? undefined
        : Array.isArray(mcpCall.content)
          ? mcpCall.content.map(projectMcpContentForModel)
          : undefined,
      structuredContent: mcpResult?.structuredContent, isError: mcpCall.isError,
      errors: mcpCall.errors, diagnostic: mcpCall.diagnostic,
      warnings: mcpCall.warnings, reissued: mcpCall.reissued,
      ...(execution.result.recoveryPolicy ? { retryable, guidance: execution.result.recoveryPolicy.modelInstruction } : {}),
      ...(mcpCall.reasonCode ? { reasonCode: mcpCall.reasonCode } : {}),
    } : hostMcpFailure ? {
      ok: false, status: execution.result.status, ...targetFacts, reasonCode,
      message: typeof outputData?.message === 'string' ? outputData.message : execution.result.error,
      retryable,
      ...(typeof outputData?.approvalStatus === 'string' ? { approvalStatus: outputData.approvalStatus } : {}),
      ...(reviewerFailure ? { reviewerFailure } : {}),
    } : projection.resultForModel) as JsonValue)
  const content = Object.freeze([Object.freeze({ type: 'text' as const, text: modelJson })])
  // 展示数据取自模型投影之前的原始输出，与 content 并排送出去。
  const displayJson = tool.registration.displayJson ? mergeToolCallDisplayJson(projection.displayJson, tool.registration.displayJson) : projection.displayJson
  const displayFields = {
    ...targetFacts,
    ...(mcpCall
      ? (mcpResult?.structuredContent === undefined ? {} : { programData: cloneFrozenJsonValue(mcpResult.structuredContent as JsonValue) })
      : projection.programData === undefined ? {} : { programData: cloneFrozenJsonValue(projection.programData as JsonValue) }),
    ...(displayJson ? { displayJson } : {}),
    ...(mcpResult ? { mcpResultJson: serializeJson(mcpResult as JsonValue) } : {}),
  }
  if (mcpCall) {
    const diagnostic = isRecord(mcpCall.diagnostic) ? mcpCall.diagnostic : undefined
    if (diagnostic?.completion === 'unknown' && execution.result.recoveryPolicy?.code !== 'browser_observation_failed') {
      return Object.freeze({ status: 'post_execution_unknown', content, ...displayFields, reasonCode: 'mcp_completion_unknown' })
    }
    if (diagnostic?.kind === 'cancelled') {
      return Object.freeze({ status: 'cancelled', content, ...displayFields, reasonCode: 'mcp_cancelled' })
    }
  }
  if (reasonCode === 'image_generation_outcome_unknown' || outputData?.reasonCode === 'image_generation_outcome_unknown') {
    return Object.freeze({ status: 'post_execution_unknown', content, ...displayFields, reasonCode: 'image_generation_outcome_unknown' })
  }
  const successfulBackgroundCommandHandoff = tool.capability.kind === 'builtin.tool' && tool.capability.name === 'run_command'
    && execution.result.ok
    && execution.result.status === 'completed'
    && projection.harnessResult.status === 'partial'
    && isRecord(execution.result.output)
    && execution.result.output.toolName === 'run_command'
    && isRecord(execution.result.output.data)
    && execution.result.output.data.status === 'backgrounded'
    && Number.isSafeInteger(execution.result.output.data.session_id)
    && Number(execution.result.output.data.session_id) > 0
  if (
    execution.result.ok
    && execution.result.status === 'completed'
    && (
      projection.harnessResult.status === 'success'
      || successfulBackgroundCommandHandoff
    )
  ) {
    return Object.freeze({
      status: 'completed' as const,
      content,
      ...displayFields,
      ...(hostComputerUseResult && tool.capability.name === 'act' && request.arguments.finish_annotation === true
        && outputData?.status === 'ok' && (
          request.arguments.action === 'clear_annotations' && outputData.action === 'clear_annotations'
          || request.arguments.action === 'annotate' && outputData.delivery === 'delivered_verified'
            && outputData.completed_steps === outputData.total_steps
            && outputData.completed_steps === (Array.isArray(request.arguments.annotations) ? request.arguments.annotations.length : 1)
        ) && { guidesDelivered: true }),
      ...(reasonCode ? { reasonCode } : {}),
    })
  }
  if (hostComputerUseSideEffectUnknown) {
    return Object.freeze({
      status: 'post_execution_unknown' as const,
      content,
      ...displayFields,
      reasonCode: reasonCode ?? 'computer_use_side_effect_unknown',
    })
  }
  if (projection.harnessResult.status === 'interrupted') {
    return Object.freeze({
      status: 'cancelled' as const,
      content,
      ...displayFields,
      reasonCode: reasonCode ?? 'hbs_workspace_runtime_tool_interrupted',
    })
  }
  return Object.freeze({
    status: 'failed' as const,
    content,
    ...displayFields,
    reasonCode: reasonCode ?? 'hbs_workspace_runtime_tool_failed',
    retryable,
  })
}

function projectMcpContentForModel(block: unknown): unknown {
  if (!isRecord(block)) return undefined
  if (block.type === 'text') return { type: block.type, text: block.text }
  if (block.type === 'image' || block.type === 'audio') return { type: block.type, mimeType: block.mimeType, binaryContent: 'retained in the Host tool result; media projection follows separately' }
  if (block.type === 'resource' && isRecord(block.resource)) return { type: block.type, resource: {
    uri: block.resource.uri, mimeType: block.resource.mimeType, text: block.resource.text,
    ...(typeof block.resource.blob === 'string' ? { binaryContent: 'retained in the Host tool result' } : {}),
  } }
  if (block.type === 'resource_link') return { type: block.type, uri: block.uri, name: block.name, title: block.title, description: block.description, mimeType: block.mimeType, size: block.size }
  return undefined
}

export function projectRuntimeExecutionMedia(
  tool: Readonly<AdmittedRuntimeTool>,
  execution: Readonly<MainHostRuntimeCapabilityExecutionSuccess>,
  outcome: Readonly<HbsHarnessToolHostOutcome>,
  providerImageMediaTypes: ReadonlySet<RuntimePromptImageMediaType> | undefined,
  providerMediaReadRoute: MediaReadRoute | undefined,
): HbsHarnessToolHostOutcome {
  const sidecar: ProviderImageSidecar | null = execution.takeMediaSidecar()
  try {
    if (tool.capability.kind === 'mcp.tool') {
      if (sidecar) return failedOutcome('hbs_workspace_runtime_tool_unexpected_media_sidecar')
      const output = execution.result.output
      const call = isRecord(output) && isRecord(output.data) ? output.data : null
      const blocks = call && Array.isArray(call.content) ? call.content.filter(isRecord) : []
      const content = [...outcome.content]
      for (const [index, block] of blocks.entries()) {
        if (block.type !== 'image') continue
        try {
          const image = projectProviderPromptImage({
            content: block.data,
            mimeType: block.mimeType,
            detail: isRecord(block._meta) ? block._meta.detail : undefined,
          })
          if (!providerImageMediaTypes?.has(image.mediaType)) {
            content.push({ type: 'text', text: `The MCP tool completed and returned ${image.mediaType}; this model route does not accept that image type. The original is retained in the Host tool result.` })
          } else content.push(projectRuntimeImagePart(image))
        } catch (error) {
          content.push({ type: 'text', text: `MCP image output at content[${index}] could not be projected: ${error instanceof Error ? error.message : 'invalid image'}. The operation is not replayed; its original result is retained by Host.` })
        }
      }
      if (blocks.some(block => block.type === 'audio')) content.push({ type: 'text', text: 'This tool-result bridge does not project MCP audio into model input. The original audio is retained in the Host tool result.' })
      return { ...outcome, content: Object.freeze(content) }
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === 'generate_image') {
      if (outcome.status !== 'completed' || !sidecar || !providerImageMediaTypes?.has(sidecar.mediaType)) {
        return outcome
      }
      const image = takeProviderImageSidecarRuntimePromptImage(sidecar)
      if (!image) return outcome
      return Object.freeze({
        ...outcome,
        content: Object.freeze([
          ...outcome.content,
          projectRuntimeImagePart(image),
        ]),
      })
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === 'file_read' && !sidecar) {
      if (
        outcome.status === 'completed'
        && isRecord(execution.result.output)
        && isRecord(execution.result.output.data)
        && execution.result.output.data.format === 'media'
        && execution.result.output.data.hbsMultimodalStoredFile !== undefined
      ) {
        const storedFile = readChatStoredFile(execution.result.output.data.hbsMultimodalStoredFile)
        if (!storedFile || typeof execution.result.output.data.mediaType !== 'string') {
          return failedOutcome('hbs_workspace_runtime_file_read_media_invalid')
        }
        const { hbsMultimodalStoredFile: _internal, ...publicData } = execution.result.output.data
        if (publicData.category === 'video' || publicData.category === 'audio') {
          if (providerMediaReadRoute !== 'google') return failedOutcome('media_read_unavailable')
          publicData.transfer = 'whole_original_for_native_analysis'
        }
        const detail = publicData.detail === 'auto'
          || publicData.detail === 'low'
          || publicData.detail === 'high'
          || publicData.detail === 'original'
          ? publicData.detail
          : undefined
        const slice = isJsonObject(publicData.slice)
          ? (cloneFrozenJsonValue(publicData.slice) as unknown as HarnessFileSlice)
          : undefined
        const filePart: HarnessContentPart = Object.freeze({
          type: 'file' as const,
          source: Object.freeze({
            type: 'url' as const,
            url: createHbsStoredFileContentUrl(storedFile),
            mediaType: execution.result.output.data.mediaType,
            byteLength: storedFile.byteLength,
            sha256: storedFile.sha256,
          }),
          ...(typeof publicData.name === 'string' && publicData.name ? { name: publicData.name } : {}),
          ...(detail ? { detail } : {}),
          ...(slice ? { slice } : {}),
        })
        const sanitizedModelText = serializeJson({
          ok: true,
          toolName: 'file_read',
          data: publicData,
        } as unknown as JsonValue)
        return Object.freeze({
          ...outcome,
          content: Object.freeze([
            Object.freeze({ type: 'text' as const, text: sanitizedModelText }),
            filePart,
          ]),
          programData: cloneFrozenJsonValue(publicData as unknown as JsonValue),
        })
      }
      return outcome
    }
    const isDesktopObservationTool = tool.capability.kind === 'builtin.tool' && (isComputerUseToolName(tool.capability.name) || tool.capability.name === 'live_watch')
    if (tool.capability.kind !== 'builtin.tool' || (tool.capability.name !== 'view_image' && tool.capability.name !== 'browser' && tool.capability.name !== 'file_read' && !isDesktopObservationTool)) {
      return sidecar
        ? failedOutcome('hbs_workspace_runtime_tool_unexpected_media_sidecar')
        : outcome
    }
    if (outcome.status !== 'completed') {
      return sidecar
        ? failedOutcome('hbs_workspace_runtime_view_image_unexpected_media_sidecar')
        : outcome
    }
    if (!sidecar) {
      if (tool.capability.name === 'browser' || isDesktopObservationTool) return outcome
      return failedOutcome('hbs_workspace_runtime_view_image_media_unavailable')
    }
    if (!providerImageMediaTypes?.has(sidecar.mediaType)) {
      if (isDesktopObservationTool) {
        return Object.freeze({
          ...outcome,
          content: Object.freeze([
            ...outcome.content,
            Object.freeze({
              type: 'text' as const,
              text: `The desktop tool completed and captured ${sidecar.mediaType}; this model route does not accept that image type. Structured observation text is retained above.`,
            }),
          ]),
        })
      }
      return failedOutcome('hbs_workspace_runtime_view_image_media_type_unsupported')
    }
    const image = takeProviderImageSidecarRuntimePromptImage(sidecar)
    if (!image) {
      return failedOutcome('hbs_workspace_runtime_view_image_media_invalid')
    }
    return Object.freeze({
      ...outcome,
      ...(isDesktopObservationTool ? { toolSizedImageIndex: outcome.content.length } : {}),
      content: Object.freeze([
        ...outcome.content,
        projectRuntimeImagePart(image),
      ]),
    })
  } finally {
    sidecar?.dispose()
  }
}

export function recordRuntimeExecution(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  execution: Readonly<{
    request: RuntimeCapabilityExecutionRequest
    result: RuntimeCapabilityExecutionResult
  }>,
): void {
  try {
    const recorded = snapshot.recordRuntimeCapabilityExecution(execution)
    if (
      recorded.append.state !== 'accepted'
      && recorded.append.state !== 'duplicate'
      && recorded.append.state !== 'not_applicable'
    ) {
      console.warn(
        `[HbsWorkspaceRuntimeTools] Auxiliary runtime_events recording returned ${recorded.append.state} for ${execution.request.capability.name}; preserving completed tool result.`,
      )
    }
  } catch (error) {
    console.warn(
      `[HbsWorkspaceRuntimeTools] Auxiliary runtime_events recording failed for ${execution.request.capability.name}; preserving completed tool result:`,
      error,
    )
  }
}
