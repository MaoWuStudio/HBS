// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'
import type { RendererChatResponseRouting } from '@shared/chat/chatTurnCommand'
import { providerToolCallIdentityKey } from '@shared/providers/providerToolCallReference'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { withToolCallProgress } from '@shared/runtime/readback/toolCallDisplay'
import type { ChatChunk } from '../../ai/types'
import { extensionAgentStream } from '../../extensions/extension-agent-runtime'
import type { SessionRuntimeAssemblyResult } from '../../harness/agents/agent-runtime-assembly'
import { bindRuntimeCapabilityExecutionToHost } from '../../harness/runtime-control/runtime-capability-host-binding'
import { secretaryStream } from '../../secretary/secretary-im'
import type { createChatProviderProjectionControllers } from '../providers/chat-provider-response-projection-controller'
import { projectProviderToolResultBridgePayload } from '../providers/provider-tool-result-bridge-payload'
import {
  appendAdmittedChatTurnProviderActivity,
  appendAdmittedChatTurnText,
  appendAdmittedChatTurnThinking,
  appendAdmittedChatTurnToolCall,
  claimRuntimeCapabilityDiagnosticOrderAnchor,
  projectSamplingAttempt,
  resolveRuntimeCapabilityDiagnosticAttachmentTarget,
  settleAdmittedChatTurnToolCall,
  updateAdmittedChatTurnToolDisplay,
  type AdmittedChatTurnProjection,
} from './chat-active-turn-projection'
import { emitProtocolMessage, emitRuntimeCapabilityExecutionChunk, type DispatchChatParams } from './chat-dispatch-support'

type ProgressChunk = Exclude<ChatChunk, { type: 'metadata' | 'done' | 'error' }>

/** Keep provider attempts, the live transcript and the visible stream in step.
 * The caller owns terminal settlement and any evidence binding changed by steering.
 */
export function createChatStreamProjection(input: Readonly<{
  win: BrowserWindow | null
  params: Pick<DispatchChatParams, 'sessionId' | 'requestId' | 'emitResponses' | 'continuation'>
  responseRoutingMeta: RendererChatResponseRouting
  controllers: ReturnType<typeof createChatProviderProjectionControllers>
  admittedTurnProjection?: AdmittedChatTurnProjection
  capabilityEntries: readonly RuntimeCapabilityEntry[]
  promptSnapshot: SessionRuntimeAssemblyResult['promptAssemblySnapshot']
  extensionAgent: boolean
  secretaryMessageId?: string
  response: { text: string; toolCallObserved: boolean }
  appendEvidence(text: string): void
}>) {
  const { win, params, responseRoutingMeta, admittedTurnProjection, capabilityEntries, promptSnapshot,
    extensionAgent, secretaryMessageId, response } = input
  const { providerThinkingProjectionDiagnostic, providerToolReferenceScope, responseProjectionCoalescer } = input.controllers
  const streamIM = secretaryMessageId
    ? (update: { delta?: string; reset?: string; tool?: string }) => secretaryStream(params.sessionId, secretaryMessageId, update)
    : undefined
  const imTools = streamIM ? new Map<string, string>() : undefined
  let samplingStartText = ''
  streamIM?.({ reset: response.text })

  return (chunk: ProgressChunk): void => {
    switch (chunk.type) {
      case 'attempt_started':
      case 'attempt_reset': {
        const resetting = chunk.type === 'attempt_reset'
        responseProjectionCoalescer?.resetHop(resetting)
        if (admittedTurnProjection) projectSamplingAttempt(admittedTurnProjection, chunk)
        if (resetting) response.text = admittedTurnProjection?.responseText ?? samplingStartText
        else samplingStartText = response.text
        if (resetting) streamIM?.({ reset: response.text })
        if (win && params.emitResponses !== false) {
          emitProtocolMessage(win, { ...chunk, sessionId: params.sessionId, ...responseRoutingMeta })
        }
        break
      }
      case 'text': {
        response.text += chunk.content
        if (extensionAgent) extensionAgentStream(params.sessionId, params.requestId, { delta: chunk.content })
        streamIM?.({ delta: chunk.content, tool: imTools && [...imTools.values()].at(-1) })
        appendAdmittedChatTurnText(admittedTurnProjection, response.text, chunk.content)
        if (chunk.content) {
          input.appendEvidence(chunk.content)
          responseProjectionCoalescer?.enqueue('text', chunk.content)
        }
        break
      }

      case 'thinking':
        if (chunk.content) {
          appendAdmittedChatTurnThinking(admittedTurnProjection, chunk.content)
          providerThinkingProjectionDiagnostic.observe(chunk.content, Boolean(responseProjectionCoalescer))
          if (responseProjectionCoalescer) {
            responseProjectionCoalescer.enqueue('thinking', chunk.content)
          }
        }
        break

      case 'runtime_capability_execution': {
        // A runtime-capability result also means the Provider turn crossed
        // a multi-sampling tool boundary. Its final usage can only be a
        // lower bound for the canonical transcript, just like a native
        // tool_call/tool_result loop.
        response.toolCallObserved = true
        responseProjectionCoalescer?.resetHop()
        const referenceProjection = providerToolReferenceScope.projectOptionalReference(
          chunk.providerToolCallRef,
          Object.prototype.hasOwnProperty.call(chunk, 'providerToolCallRef'),
        )
        if (!referenceProjection.accepted) break
        const hostBoundExecution = bindRuntimeCapabilityExecutionToHost({
          request: chunk.request,
          result: chunk.result,
          hostEntries: capabilityEntries,
          currentSessionId: params.sessionId,
        })
        if (!hostBoundExecution) {
          break
        }
        emitRuntimeCapabilityExecutionChunk(
          params.emitResponses !== false ? win : null,
          hostBoundExecution.request,
          hostBoundExecution.result,
          referenceProjection,
          capabilityEntries,
          params.sessionId,
          resolveRuntimeCapabilityDiagnosticAttachmentTarget(admittedTurnProjection, params.continuation?.messageId),
          promptSnapshot ? { ...promptSnapshot, filteredPromptModuleIds: [] } : undefined,
          params.continuation ? undefined : claimRuntimeCapabilityDiagnosticOrderAnchor(admittedTurnProjection),
        )
        break
      }

      case 'provider_activity': {
        response.toolCallObserved = true
        responseProjectionCoalescer?.resetHop()
        appendAdmittedChatTurnProviderActivity(admittedTurnProjection, chunk.providerActivity)
        if (win && params.emitResponses !== false) {
          emitProtocolMessage(win, {
            type: 'provider_activity', providerActivity: chunk.providerActivity,
            sessionId: params.sessionId, ...responseRoutingMeta,
          })
        }
        break
      }

      case 'tool_call_delta': {
        const referenceProjection = providerToolReferenceScope.projectOptionalReference(
          chunk.providerToolCallRef,
          Object.prototype.hasOwnProperty.call(chunk, 'providerToolCallRef'),
        )
        if (!referenceProjection.accepted) break
        if (win && params.emitResponses !== false && responseProjectionCoalescer) {
          const identity = JSON.stringify([providerToolCallIdentityKey(chunk.callId, referenceProjection.providerToolCallRef), chunk.toolName])
          // Display metadata can change independently even on adjacent fragments.
          if (chunk.displayJson) responseProjectionCoalescer.flushToolArguments()
          const routing = { ...responseRoutingMeta }
          responseProjectionCoalescer.enqueueToolArguments(identity, chunk.argumentsDelta, argumentsDelta => emitProtocolMessage(win, {
            type: 'tool_call_delta',
            callId: chunk.callId,
            ...(chunk.toolName ? { toolName: chunk.toolName } : {}),
            argumentsDelta,
            ...(chunk.displayJson ? { displayJson: chunk.displayJson } : {}),
            ...(referenceProjection.providerToolCallRef
              ? { providerToolCallRef: referenceProjection.providerToolCallRef }
              : {}),
            sessionId: params.sessionId,
            ...routing,
          }))
          if (chunk.displayJson) responseProjectionCoalescer.flushToolArguments()
        }
        break
      }

      case 'tool_call': {
        response.toolCallObserved = true
        responseProjectionCoalescer?.resetHop()
        const referenceProjection = providerToolReferenceScope.projectChunk(chunk)
        if (!referenceProjection.accepted) break
        imTools?.set(chunk.callId, chunk.toolName)
        if (extensionAgent) extensionAgentStream(params.sessionId, params.requestId, { toolName: chunk.toolName })
        streamIM?.({ tool: chunk.toolName })
        const fields = {
          ...(chunk.parentCallId === undefined ? {} : { parentCallId: chunk.parentCallId }),
          arguments: chunk.arguments,
          ...(chunk.displayJson ? { displayJson: chunk.displayJson } : {}),
          ...(typeof chunk.argumentsJson === 'string' ? { argumentsJson: chunk.argumentsJson } : {}),
          ...(referenceProjection.providerToolCallRef ? { providerToolCallRef: referenceProjection.providerToolCallRef } : {}),
          ...(chunk.executionProvenance ? { executionProvenance: chunk.executionProvenance } : {}),
          ...(chunk.providerName ? { providerName: chunk.providerName } : {}),
        }
        appendAdmittedChatTurnToolCall(admittedTurnProjection, {
          id: chunk.callId, name: chunk.toolName, ...fields, status: 'running',
        })
        if (win && params.emitResponses !== false) {
          emitProtocolMessage(win, {
            type: 'tool_call', callId: chunk.callId, toolName: chunk.toolName, ...fields,
            sessionId: params.sessionId, ...responseRoutingMeta,
          })
        }
        break
      }

      case 'tool_progress': {
        const referenceProjection = providerToolReferenceScope.projectOptionalReference(chunk.providerToolCallRef,
          Object.prototype.hasOwnProperty.call(chunk, 'providerToolCallRef'))
        if (!referenceProjection.accepted) break
        updateAdmittedChatTurnToolDisplay(admittedTurnProjection, chunk.callId, referenceProjection.providerToolCallRef,
          display => withToolCallProgress(display, chunk.progress))
        if (win && params.emitResponses !== false) emitProtocolMessage(win, {
          type: 'tool_progress', callId: chunk.callId, progress: chunk.progress,
          ...(referenceProjection.providerToolCallRef ? { providerToolCallRef: referenceProjection.providerToolCallRef } : {}),
          sessionId: params.sessionId, ...responseRoutingMeta,
        })
        break
      }

      case 'tool_result': {
        responseProjectionCoalescer?.resetHop()
        const referenceProjection = providerToolReferenceScope.projectChunk(chunk)
        if (!referenceProjection.accepted) break
        if (imTools?.delete(chunk.callId)) streamIM?.({ tool: [...imTools.values()].at(-1) ?? '' })
        settleAdmittedChatTurnToolCall(admittedTurnProjection, chunk.callId, referenceProjection.providerToolCallRef, {
          status: chunk.success ? 'completed' : 'failed',
          result: typeof chunk.resultJson === 'string'
            ? chunk.resultJson
            : typeof chunk.result === 'string'
              ? chunk.result
              : chunk.result === undefined
                ? chunk.error
                : JSON.stringify(chunk.result),
          ...(chunk.displayJson ? { displayJson: chunk.displayJson } : {}),
          ...(chunk.executionProvenance
            ? { executionProvenance: chunk.executionProvenance }
            : {}),
          ...(chunk.providerName ? { providerName: chunk.providerName } : {}),
        })
        if (win && params.emitResponses !== false) {
          emitProtocolMessage(win, {
            type: 'tool_result',
            ...projectProviderToolResultBridgePayload({
              ...chunk,
              ...(referenceProjection.providerToolCallRef
                ? { providerToolCallRef: referenceProjection.providerToolCallRef }
                : {}),
            }),
            sessionId: params.sessionId,
            ...responseRoutingMeta,
          })
        }
        break
      }
    }
  }
}
