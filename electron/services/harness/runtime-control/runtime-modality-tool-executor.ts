// SPDX-License-Identifier: MPL-2.0
import type { ChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import { randomUUID } from 'node:crypto'

import {
  GENERATE_IMAGE_TOOL_NAME,
  TRANSCRIBE_MEDIA_TOOL_NAME,
} from '@shared/contracts/modalityRouting'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import {
  createRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { mediaPurpose, modelAccessPlan } from '../../providers/catalog/agent-model-access'
import { storedAuxiliarySettings } from '../../config/stored-capability-routes'
import { loadConfig } from '../../config/config-store'
import { getSessionById } from '../../persistence/database/app-database'
import { inheritSessionSpeechToTextExecution, scopedVoiceConfig } from '../../persistence/session-modality-preferences'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import { generationSettingsSnapshot } from '../../config/modality-settings'
import { scopedGenerationConfig, sessionVideoArguments } from '../../persistence/session-generation'
import { sessionModalityChannel } from '@shared/runtime/sessionExecutionRoute'
import { isCurrentMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { generateAudioArtifact } from '../../tools/audio-generation/runtime-audio-generation-service'
import { generateModel3dArtifact } from '../../tools/model3d-generation/runtime-model3d-generation-service'
import { validateModel3dArgs } from '@shared/tools/model3dGeneration'
import { generateVideoArtifact, VideoGenerationError } from '../../tools/video-generation/runtime-video-generation-service'
import { createImageTransfer } from '../../tools/image-generation/image-transfer'
import { runRuntimeImageGeneration } from '../../tools/image-generation/runtime-image-generation-service'
import { runRuntimeTranscribeMedia } from '../../tools/voice/runtime-transcribe-media-service'
import { consumeHbsBaselineToolExecutionGrant } from '../../tools/permissions/baseline-tool-execution-grant'
import { approveBuiltinToolIfRequired } from '../../tools/permissions/builtin-tool-approval'
import { revalidateHbsTurnPermissionStateFilesystem } from '../../tools/permissions/turn-permission-state'
import { getWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import type { RuntimeCapabilityExecutionOptions } from './runtime-capability-executor'

function mediaResult(result: ChatArtifactDeliveryResult & { readonly mimeType?: string | undefined }, fileOnly: boolean) {
  if (!fileOnly) return result
  const { path, name, kind, byteLength, mimeType = result.mimeType, revision, durationSec } = result.artifact
  return { status: 'completed', delivery: 'file_only', path, name, kind, byteLength, mimeType, revision, durationSec,
    ...('stepId' in result && { stepId: result.stepId }),
    ...('files' in result && { files: result.files }),
    ...('partial' in result && { partial: result.partial }),
    ...('expected' in result && { expected: result.expected }),
    ...('reasonCode' in result && { reasonCode: result.reasonCode }),
    ...('message' in result && { message: result.message }),
    ...(result.artifact.generation && { generation: result.artifact.generation }) }
}

function buildModalityToolRecoveryPolicy(input: {
  toolName: string
  status: RuntimeCapabilityExecutionResult['status']
  reasonCode: string
  message?: string | undefined
  retryable?: boolean | undefined
}): RuntimeRecoveryPolicy {
  const retryable = input.status === 'blocked' ? false : (input.retryable ?? false)
  const summary = input.message ?? `${input.toolName} failed (${input.reasonCode}).`
  const modelInstruction = retryable
    ? `${summary} Retry only after correcting the arguments or waiting for transient upstream availability.`
    : `${summary} Do not retry this tool call unchanged.`

  return createRuntimeRecoveryPolicy({
    code: input.reasonCode,
    kind: 'tool_precondition_failed',
    scope: 'tool',
    severity: input.status === 'blocked' ? 'blocked' : retryable ? 'warning' : 'error',
    retryable,
    action: retryable ? 'retry_turn' : 'stop',
    title: input.status === 'blocked' ? `${input.toolName} blocked` : `${input.toolName} failed`,
    summary,
    modelInstruction,
  })
}

/**
 * Executes Host-managed image, video, 3D and transcription tools
 * bound to the active HBS turn authority and workspace filesystem authority.
 */
export async function executeHostModalityTool(
  request: RuntimeCapabilityExecutionRequest,
  options: RuntimeCapabilityExecutionOptions,
): Promise<RuntimeCapabilityExecutionResult> {
  const startedAt = new Date().toISOString()
  const settle = (
    status: RuntimeCapabilityExecutionResult['status'],
    data: unknown,
    reasonCode?: string,
    errorMessage?: string,
    retryable?: boolean,
  ): RuntimeCapabilityExecutionResult => {
    const completedAt = new Date().toISOString()
    const ok = status === 'completed'
    const resolvedReasonCode = reasonCode ?? 'host_modality_tool_failed'
    const recoveryPolicy = ok
      ? undefined
      : buildModalityToolRecoveryPolicy({
          toolName: request.capability.name,
          status,
          reasonCode: resolvedReasonCode,
          message: errorMessage,
          retryable,
        })
    return {
      ok,
      status,
      capabilityId: request.capability.id,
      capabilityName: request.capability.name,
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
      output: { ok, toolName: request.capability.name, data },
      ...(ok ? {} : { error: errorMessage ?? resolvedReasonCode }),
      ...(recoveryPolicy ? { recoveryPolicy } : {}),
      dispatch: {
        target: 'runtime-host',
        handler: 'host-modality-tool',
        command: request.capability.name,
        ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
      },
      auditEvents: [
        {
          id: `modality-tool-${randomUUID()}`,
          capabilityId: request.capability.id,
          capabilityName: request.capability.name,
          phase: ok ? 'tool.completed' : status === 'blocked' ? 'gate.blocked' : 'tool.failed',
          timestamp: completedAt,
          severity: ok ? 'info' : 'warn',
          ...(reasonCode === undefined ? {} : { reason: reasonCode }),
        },
      ],
    }
  }

  const reject = (reasonCode: string, message?: string) =>
    settle('blocked', { status: 'blocked', reasonCode, ...(message ? { message } : {}) }, reasonCode, message)

  const name = request.capability.name
  if (
    name !== GENERATE_IMAGE_TOOL_NAME
    && name !== 'generate_audio'
    && name !== 'generate_3d'
    && name !== 'generate_video'
    && name !== TRANSCRIBE_MEDIA_TOOL_NAME
  ) {
    return reject('host_modality_tool_not_registered')
  }

  const canonical = createBuiltinCapability(name)
  const permissionState = options.permissionState
  const executionContext = options.executionContext
  if (
    !permissionState
    || !executionContext
    || !options.baselineGrant
    || !options.providerToolCallIdentity
    || request.capability.id !== canonical.id
    || request.capability.kind !== 'builtin.tool'
    || request.capability.enabled !== true
    || request.capability.mounted !== true
    || request.capability.audit.executable !== true
    || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
    || !isCurrentMainWorkspaceToolExecutionContext(executionContext)
    || executionContext.sessionId !== request.sessionId
    || permissionState.sessionId !== request.sessionId
    || executionContext.workspaceId !== permissionState.workspaceId
    || !consumeHbsBaselineToolExecutionGrant({
      grant: options.baselineGrant,
      permissionState,
      providerToolCallIdentity: options.providerToolCallIdentity,
      capabilityId: request.capability.id,
      args: request.args,
    })
  ) {
    return reject('host_modality_tool_authority_unavailable')
  }

  if (options.signal?.aborted) {
    return reject('host_modality_tool_cancelled')
  }

  if (name === 'generate_3d') {
    try { validateModel3dArgs(request.args ?? {}) }
    catch (error) { return reject('invalid_model3d_request', error instanceof Error ? error.message : undefined) }
  }
  try {
    await approveBuiltinToolIfRequired(request, {
      permissionState,
      providerToolCallIdentity: options.providerToolCallIdentity,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.waitForUser ? { waitForUser: options.waitForUser } : {}),
    })
  } catch (error) {
    return reject(error instanceof Error ? error.message : 'builtin_tool_approval_unavailable')
  }

  if (!revalidateHbsTurnPermissionStateFilesystem(permissionState)) {
    return reject('host_modality_tool_authority_unavailable')
  }

  const recovering = name === GENERATE_IMAGE_TOOL_NAME && request.args?.recoverStep !== undefined
  if (recovering && (typeof request.args?.recoverStep !== 'string'
    || Object.keys(request.args).some(k => k !== 'recoverStep' && k !== 'delivery'))) return reject('image_recovery_invalid')
  const selector = request.args?.modelRef === undefined ? undefined : await import('../../providers/catalog/agent-model-query')
  if (options.signal?.aborted || !isCurrentMainWorkspaceToolExecutionContext(executionContext)) return reject('host_modality_tool_authority_unavailable')
  const session = request.sessionId ? getSessionById(request.sessionId) : null
  const sessionMetadata = session?.metadata && typeof session.metadata === 'object' && !Array.isArray(session.metadata)
    ? (session.metadata as Record<string, unknown>)
    : undefined
  const globalConfig = loadConfig()
  const profile = resolveSessionAgentProfile(sessionMetadata, globalConfig.agentProfiles ?? [])
  const activeChatProvider = sessionModalityChannel(sessionMetadata, request.apiProvider, profile?.apiProvider)
  const configSnapshot = name === TRANSCRIBE_MEDIA_TOOL_NAME ? scopedVoiceConfig(globalConfig, sessionMetadata) : scopedGenerationConfig(globalConfig, sessionMetadata, profile)
  const generationContext = { settings: generationSettingsSnapshot(globalConfig), profile, metadata: sessionMetadata }
  const filesystemAuthority = getWorkspaceFilesystemAuthorityPort()
  let args: Record<string, unknown> | undefined
  try {
    args = selector ? request.sessionId && session ? selector.resolveAgentModelReference(request.sessionId, name,
      request.args ?? {}, globalConfig, sessionMetadata ?? {}, activeChatProvider) : undefined : request.args ?? {}
    const purpose = args && mediaPurpose(name, args)
    if (!recovering && args && purpose && globalConfig.auxiliaryRouting) {
      const policy = modelAccessPlan(storedAuxiliarySettings(globalConfig.auxiliaryRouting), sessionMetadata ?? {}, purpose)
      if (policy.reason === 'disabled') return reject('model_operation_disabled')
      if (!selector && policy.localOnly) {
        const { localMediaArguments } = await import('../../providers/catalog/agent-model-query')
        args = localMediaArguments(purpose, args, globalConfig, sessionMetadata ?? {}, activeChatProvider)
        if (!args) return reject('local_only')
      }
    }
  } catch { return reject('model_selection_unavailable') }
  if (!args) return reject('model_reference_unavailable',
    'The model reference is unavailable or conflicts with this operation. Recheck @models and omit model, channelId and provider when using modelRef.')
  if (name !== TRANSCRIBE_MEDIA_TOOL_NAME && args.delivery !== undefined
    && args.delivery !== 'auto' && args.delivery !== 'file_only') return reject('invalid_media_delivery')

  try {
    const transfer = () => createImageTransfer(globalConfig, sessionMetadata ?? {}, { permissionState,
      signal: options.signal, waitForUser: options.waitForUser,
      current: () => isCurrentMainWorkspaceToolExecutionContext(executionContext)
        && (!selector || !!request.sessionId && !!selector.resolveAgentModelReference(request.sessionId, name,
          request.args ?? {}, loadConfig(), getSessionById(request.sessionId)?.metadata ?? {}, activeChatProvider)),
    })
    if (name === 'generate_video' || name === 'generate_audio' || name === 'generate_3d') {
      const generate = name === 'generate_audio' ? generateAudioArtifact : name === 'generate_3d' ? generateModel3dArtifact : generateVideoArtifact
      const selected = name === 'generate_audio' ? configSnapshot.audioGenerationSettings : name === 'generate_3d' ? configSnapshot.model3dGenerationSettings : configSnapshot.videoGenerationSettings
      if (selected?.execution === 'off') return reject(name + '_disabled')
      if (name === 'generate_video') args = sessionVideoArguments(configSnapshot, activeChatProvider, args)
      const delivery = await generate(
        args, request.sessionId, executionContext, filesystemAuthority, options.signal ?? new AbortController().signal,
        permissionState.sandboxMode === 'read-only',
        { generationContext, imageTransfer: transfer, invocation: options.videoInvocation, progress: options.onVideoGenerationProgress, onTargetStart: options.onFileMutationTargetStart,
          ...(selected && { generationSettings: selected }) },
      )
      return settle('completed', { status: 'completed', ...mediaResult(delivery, args.delivery === 'file_only') })
    }
    if (name === GENERATE_IMAGE_TOOL_NAME) {
      const images = transfer()
      if (args.recoverStep === 'pending') return settle('completed', {
        status: 'completed', steps: images.journal.pending(),
        message: '仅列出此会话待处理的步骤。staged 可本地交付，partial 仅有部分产物，accepted、partial_output 和 unknown 须先核实，不可自动重发。',
      })
      const outcome = await runRuntimeImageGeneration({
        tracking: { transfer: images, invocation: options.videoInvocation ?? {
          callId: options.providerToolCallIdentity, turnId: permissionState.turnId, modelTurn: 1,
        } },
        chatModel: request.model,
        args,
        sessionId: request.sessionId,
        generationContext,
        sessionPreference: configSnapshot.imageGenerationSettings?.execution,
        activeChatProvider,
        executionContext,
        filesystemAuthority,
        readOnlySandbox: permissionState.sandboxMode === 'read-only',
        configSnapshot,
        signal: options.signal,
        onImageGenerationProgress: options.onImageGenerationProgress,
        onProviderMediaReady: options.onProviderMediaReady,
        onFileMutationTargetStart: options.onFileMutationTargetStart,
      })
      if (options.signal?.aborted && outcome.status !== 'completed' && outcome.reasonCode !== 'image_generation_outcome_unknown'
        && outcome.reasonCode !== 'image_delivery_pending') {
        return reject('host_modality_tool_cancelled')
      }
      if (outcome.status === 'completed') {
        return settle('completed', mediaResult(outcome.data, args.delivery === 'file_only'))
      }
      return settle(
        outcome.status,
        outcome.data,
        outcome.reasonCode,
        outcome.message,
        outcome.status === 'failed' && outcome.reasonCode !== 'image_generation_outcome_unknown' && outcome.reasonCode !== 'image_delivery_pending',
      )
    }

    const outcome = await runRuntimeTranscribeMedia({
      args,
      sessionId: request.sessionId,
      sessionPreference: inheritSessionSpeechToTextExecution(
        sessionMetadata, configSnapshot.agentProfiles ?? [], configSnapshot.voiceSettings?.speechToText?.execution,
      ),
      activeChatProvider,
      executionContext,
      filesystemAuthority,
      readOnlySandbox: permissionState.sandboxMode === 'read-only',
      configSnapshot,
      signal: options.signal,
      onFileMutationTargetStart: options.onFileMutationTargetStart,
    })
    if (options.signal?.aborted) {
      return reject('host_modality_tool_cancelled')
    }
    if (outcome.status === 'completed') {
      return settle('completed', outcome.data)
    }
    return settle(outcome.status, outcome.data, outcome.reasonCode, outcome.message, outcome.retryable)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('image_transfer_')) return reject(error.message, '素材未发送，请核对权限、来源与接收方。')
    if ((name === 'generate_video' || name === 'generate_audio' || name === 'generate_3d') && !options.signal?.aborted && error instanceof VideoGenerationError) {
      return settle('failed', { status: 'failed', reasonCode: error.code, message: error.message }, error.code, error.message, false)
    }
    const reasonCode = options.signal?.aborted ? 'host_modality_tool_cancelled' : 'host_modality_tool_failed'
    return settle('failed', { status: 'failed', reasonCode }, reasonCode)
  }
}
