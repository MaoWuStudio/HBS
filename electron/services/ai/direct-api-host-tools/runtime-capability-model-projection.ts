// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityRevisionRefContext } from '@shared/runtime/capabilities/runtimeCapabilityHarnessAdapter'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import {
  createRuntimeLifecycleAfterToolResultDecision,
} from '@shared/runtime/lifecycle/runtimeLifecycleSpine'
import { projectProviderVisibleToolMetadata } from '@shared/providers/providerToolExposurePolicy'

import {
  mapRuntimeCapabilityExecutionToHarnessToolResult,
} from '../../harness/runtime-control/runtime-capability-harness-adapter'
import {
  runtimeCapabilityQualityGateForLifecycle,
  runtimeCapabilityReadbackForLifecycle,
} from '../../providers/direct-api/runtime-tool-loop/runtime-capability-lifecycle-bindings'
import { buildToolCallDisplayJson, type ToolCallDisplayData } from '@shared/runtime/readback/toolCallDisplay'
import { isArtifactDeliveringToolName } from '@shared/chat/chatArtifactDelivery'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import { resolveProjectMemoryStoragePath } from '../../workspace/project-memory-storage'
import {
  runtimeCapabilityResultForModel,
  runtimeCapabilityProgramDataForModel,
  runtimeCapabilityTerminalReason,
  runtimeCapabilityToolFailureDecision,
} from '../../providers/direct-api/runtime-tool-loop/runtime-capability-model-result-projection'
import { isRecord } from './provider-json'

export interface RuntimeCapabilityExecutionModelProjectionInput {
  readonly execution: Readonly<{
    request: RuntimeCapabilityExecutionRequest
    result: RuntimeCapabilityExecutionResult
  }>
  readonly toolCallId: string
  readonly revisionRef: RuntimeCapabilityRevisionRefContext | null
  readonly runtimeCapability: RuntimeCapabilityEntry
}

function projectMemoryPresentation({ execution }: RuntimeCapabilityExecutionModelProjectionInput): Pick<ToolCallDisplayData, 'projectMemory'> | undefined {
  const { request, result } = execution
  const tool = request.capability.name
  if (request.capability.kind !== 'builtin.tool' || !['file_read', 'file_write', 'file_edit', 'file_delete'].includes(tool)
    || result.dispatch?.handler !== 'main-owned-workspace-filesystem-authority'
    || !request.workspacePath || !result.dispatch.workspacePath || !result.ok || result.status !== 'completed'
    || !result.output || typeof result.output !== 'object' || !('toolName' in result.output) || result.output.toolName !== tool
    || !('data' in result.output) || !result.output.data || typeof result.output.data !== 'object') return undefined
  const data = result.output.data
  if (tool === 'file_read' && 'missing' in data && data.missing === true) return undefined
  const comparable = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
  const resolvedCandidatePath = 'path' in data && typeof data.path === 'string'
    ? comparable(path.resolve(request.workspacePath, data.path))
    : undefined
  const relocatedStoragePath = resolveProjectMemoryStoragePath(request.workspacePath)
  const matchesProjectMemoryPath = Boolean(resolvedCandidatePath) && (
    resolvedCandidatePath === comparable(path.join(request.workspacePath, PROJECT_MEMORY_RELATIVE_PATH))
    || (relocatedStoragePath !== undefined && resolvedCandidatePath === comparable(relocatedStoragePath))
  )
  if (comparable(request.workspacePath) !== comparable(result.dispatch.workspacePath) || !matchesProjectMemoryPath) return undefined
  if ((tool === 'file_write' || tool === 'file_edit') && (!('verified' in data) || data.verified !== true)) return undefined
  if (tool === 'file_delete' && (!('deleted' in data) || data.deleted !== true)) return undefined
  return { projectMemory: { workspacePath: request.workspacePath, relativePath: PROJECT_MEMORY_RELATIVE_PATH,
    operation: tool === 'file_read' ? 'read' : tool === 'file_delete' ? 'delete' : 'created' in data && data.created === true ? 'create' : 'update',
    ...('sourceVersion' in data && typeof data.sourceVersion === 'string' ? { sourceVersion: data.sourceVersion } : {}),
  } }
}

function compactRuntimeCapabilityResult(result: ReturnType<typeof runtimeCapabilityResultForModel>) {
  if (!('schemaVersion' in result)) return result
  const {
    schemaVersion: _schemaVersion, source: _source, toolResult, runtimeTrace: _runtimeTrace,
    postToolLifecycle, sourceStatus, executed, retryable, userActionRequired, reason, nextAction,
    ...payload
  } = result
  const cleanedPayload = Object.fromEntries(
    Object.entries(payload).filter(([, value]) => value !== undefined),
  ) as typeof payload
  const data = 'data' in result && isRecord(result.data) ? result.data : undefined
  const dataStatus = typeof data?.status === 'string' ? data.status : undefined
  const hasOutcomeDetails = result.status !== 'completed' || executed === false || retryable === true || userActionRequired === true
    || reason?.kind !== undefined || (dataStatus !== undefined && dataStatus !== 'ok' && dataStatus !== 'completed' && dataStatus !== 'running' && dataStatus !== 'backgrounded')
  if (!hasOutcomeDetails && cleanedPayload.toolName !== undefined && cleanedPayload.toolName === cleanedPayload.capabilityName) {
    delete cleanedPayload.toolName
  }
  return {
    ...cleanedPayload,
    ...(hasOutcomeDetails ? { sourceStatus, executed, retryable, userActionRequired, reason, nextAction,
      ...(toolResult?.issueExplanation !== undefined ? { issueExplanation: toolResult.issueExplanation } : {}) } : {}),
    ...(postToolLifecycle?.readback || postToolLifecycle?.qualityGate ? { postToolLifecycle } : {}),
  }
}

/**
 * Produces the bounded, Provider-visible model projection for one settled Host
 * capability execution. This primitive owns no loop counters, recovery maps,
 * receipts, or transcript state; callers may layer those concerns afterwards.
 */
export function projectRuntimeCapabilityExecutionForModel(
  input: Readonly<RuntimeCapabilityExecutionModelProjectionInput>,
) {
  const harnessResult = mapRuntimeCapabilityExecutionToHarnessToolResult({
    request: input.execution.request,
    result: input.execution.result,
    toolCallId: input.toolCallId,
    revisionRef: input.revisionRef,
  })
  const afterToolResult = createRuntimeLifecycleAfterToolResultDecision({
    source: 'direct-api-runtime-capability-after-tool-result',
    toolResult: {
      kind: 'runtime-capability',
      result: input.execution.result,
      source: 'direct-api-native',
      harnessResult,
    },
    readback: runtimeCapabilityReadbackForLifecycle(input.execution.result),
    qualityGate: runtimeCapabilityQualityGateForLifecycle(input.execution.result),
  })
  const toolFailureDecision = runtimeCapabilityToolFailureDecision(afterToolResult)
  const rawResultForModel = runtimeCapabilityResultForModel(
    input.execution.result,
    harnessResult,
    afterToolResult,
    toolFailureDecision,
  )
  const resultForGuard = input.runtimeCapability.name === 'runtime.get_status'
    || input.runtimeCapability.name === 'runtime.list_domains'
    ? projectProviderVisibleToolMetadata(rawResultForModel) as typeof rawResultForModel
    : rawResultForModel
  const visible = compactRuntimeCapabilityResult(resultForGuard)
  const programData = runtimeCapabilityProgramDataForModel(input.execution.result.capabilityName, visible)
  // Match the script's field paths only when the existing projection selected
  // this exact inner object and the outer receipt already carries every fact.
  // Keep artifact receipts intact for the delivery card and later reads.
  const wrapper = 'data' in visible && isRecord(visible.data) ? visible.data : undefined
  const resultForModel = visible.ok && 'status' in visible && visible.status === 'completed'
    && 'capabilityName' in visible && wrapper?.ok === true
    && !isArtifactDeliveringToolName(visible.capabilityName) && wrapper.toolName === visible.capabilityName
    && programData !== undefined && wrapper.data === programData
    && Object.keys(wrapper).every(key => key === 'ok' || key === 'toolName' || key === 'data')
    ? { ...visible, data: programData } : visible

  return {
    harnessResult,
    afterToolResult,
    // Legacy loop signatures use the detailed receipt regardless of model projection.
    resultForGuard,
    resultForModel,
    programData,
    // 原始输出这里还没被模型白名单洗过，展示数据只能在这一步取。
    displayJson: buildToolCallDisplayJson(input.execution.result.output, projectMemoryPresentation(input)),
    terminalReason: runtimeCapabilityTerminalReason(
      input.execution.result,
      toolFailureDecision,
    ),
  }
}
