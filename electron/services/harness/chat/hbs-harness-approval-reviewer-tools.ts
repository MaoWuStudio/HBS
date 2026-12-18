// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessContentPart,
  HarnessToolDefinition,
  HarnessToolResolver,
} from '@hongbaoshu/harness-core'
import {
  createDecodedProviderImageSidecar,
  ProviderImageValidationError,
  projectRuntimeImagePart, takeProviderImageSidecarRuntimePromptImage,
  type ProviderImageSidecar,
} from '../../providers/assets/provider-image-sidecar'
import {
  isRuntimePromptImageMediaType,
  type RuntimePromptImageMediaType,
} from '@shared/runtime/context/runtimePromptImage'
import { projectProviderDataForModel } from '../../providers/protocol/provider-data-projection'
import {
  buildApprovalReviewerReadOnlyToolDefinitions,
} from '../../tools/permissions/approval-reviewer-read-only-tool-definitions'
import {
  isIssuedApprovalReviewerReadOnlyEnvironment,
  type ApprovalReviewerReadOnlyEnvironment,
  type ApprovalReviewerReadOnlyToolName,
} from '../../tools/permissions/approval-reviewer-read-only-environment'
import {
  createHbsHarnessToolResolver,
  type HbsHarnessToolExecutionPort,
  type HbsHarnessToolExecutionRequest,
  type HbsHarnessToolHostOutcome,
  type HbsHarnessToolRegistration,
} from './hbs-harness-tool-resolver'

export interface CreateHbsHarnessApprovalReviewerToolResolverInput {
  readonly sessionId: string
  readonly turnId: string
  readonly allowedTools: readonly string[]
  readonly providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  readonly environment: Readonly<ApprovalReviewerReadOnlyEnvironment>
}

const REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/u

function safeReasonCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && REASON_CODE_PATTERN.test(value)
    ? value
    : fallback
}

function optionalMessage(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value.trim()
    : undefined
}

function textContent(value: unknown): readonly HarnessContentPart[] {
  const serialized = JSON.stringify(value)
  return Object.freeze([Object.freeze({
    type: 'text' as const,
    text: serialized,
  })])
}

function completedContent(
  toolName: string,
  providerData: unknown,
): readonly HarnessContentPart[] {
  const data = projectProviderDataForModel(providerData)
  return textContent({
    ok: true,
    status: 'completed',
    toolName,
    ...(data === undefined ? {} : { data }),
  })
}

function failedOutcome(
  toolName: string,
  reasonCode: string,
  message?: string,
): HbsHarnessToolHostOutcome {
  return Object.freeze({
    status: 'failed' as const,
    retryable: false,
    reasonCode,
    content: textContent({
      ok: false,
      status: 'unavailable',
      toolName,
      sourceStatus: reasonCode,
      reasonCode,
      guidance: 'The Host tool is unavailable; do not retry it unchanged.',
      ...(message ? { message } : {}),
    }),
  })
}

function cancelledOutcome(toolName: string): HbsHarnessToolHostOutcome {
  const reasonCode = 'approval_reviewer_tool_cancelled'
  return Object.freeze({
    status: 'cancelled' as const,
    reasonCode,
    content: textContent({
      ok: false,
      status: 'cancelled',
      toolName,
      sourceStatus: reasonCode,
      reasonCode,
      guidance: 'Do not claim that the cancelled Host action completed.',
    }),
  })
}

function clearImageBytes(value: unknown): void {
  if (!Buffer.isBuffer(value)) return
  try {
    value.fill(0)
  } catch {
    // The image is already invalid or detached; do not surface its contents.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

async function projectCompletedImage(
  toolName: string,
  execution: Awaited<ReturnType<ApprovalReviewerReadOnlyEnvironment['execute']>>,
  providerImageMediaTypes: ReadonlySet<RuntimePromptImageMediaType>,
  signal: AbortSignal,
): Promise<HbsHarnessToolHostOutcome> {
  const imageBytes = execution.imageBytes
  if (!Buffer.isBuffer(imageBytes) || imageBytes.byteLength === 0) {
    clearImageBytes(imageBytes)
    return failedOutcome(
      toolName,
      'approval_reviewer_view_image_invalid_media',
      'approval_reviewer_view_image_invalid_media',
    )
  }
  let sidecar: ProviderImageSidecar
  try {
    sidecar = await createDecodedProviderImageSidecar(imageBytes)
  } catch (error) {
    clearImageBytes(imageBytes)
    if (signal.aborted) return cancelledOutcome(toolName)
    if (!(error instanceof ProviderImageValidationError)) throw error
    return failedOutcome(
      toolName,
      'approval_reviewer_view_image_invalid_media',
      'approval_reviewer_view_image_invalid_media',
    )
  }
  try {
    if (signal.aborted) return cancelledOutcome(toolName)
    const image = takeProviderImageSidecarRuntimePromptImage(sidecar)
    if (!image) {
      return failedOutcome(
        toolName,
        'approval_reviewer_view_image_invalid_media',
        'approval_reviewer_view_image_invalid_media',
      )
    }
    if (!providerImageMediaTypes.has(image.mediaType)) {
      return failedOutcome(
        toolName,
        'approval_reviewer_view_image_media_type_unsupported',
        'approval_reviewer_view_image_media_type_unsupported',
      )
    }
    const providerData = {
      ...(isRecord(execution.result.providerData) ? execution.result.providerData : {}),
      mediaType: image.mediaType,
      width: image.width,
      height: image.height,
    }
    return Object.freeze({
      status: 'completed' as const,
      content: Object.freeze([
        ...completedContent(toolName, providerData),
        projectRuntimeImagePart(image),
      ]),
    })
  } finally {
    sidecar.dispose()
  }
}

function createExecutionPort(
  environment: Readonly<ApprovalReviewerReadOnlyEnvironment>,
  providerImageMediaTypes: ReadonlySet<RuntimePromptImageMediaType>,
): HbsHarnessToolExecutionPort {
  return Object.freeze({
    async execute(request: Readonly<HbsHarnessToolExecutionRequest>) {
      const toolName = request.toolName as ApprovalReviewerReadOnlyToolName
      if (request.signal.aborted) return cancelledOutcome(toolName)
      try {
        const execution = await environment.execute({
          toolName,
          callId: request.callId,
          args: request.arguments,
          signal: request.signal,
        })
        if (request.signal.aborted) {
          clearImageBytes(execution.imageBytes)
          return cancelledOutcome(toolName)
        }
        if (execution.result.status !== 'completed') {
          clearImageBytes(execution.imageBytes)
          const reasonCode = safeReasonCode(
            execution.result.reasonCode,
            'approval_reviewer_tool_unavailable',
          )
          return failedOutcome(toolName, reasonCode, optionalMessage(execution.result.message))
        }
        if (toolName === 'view_image') {
          return await projectCompletedImage(toolName, execution, providerImageMediaTypes, request.signal)
        }
        if (execution.imageBytes !== undefined) {
          clearImageBytes(execution.imageBytes)
          return failedOutcome(toolName, 'approval_reviewer_tool_invalid_media')
        }
        return Object.freeze({
          status: 'completed' as const,
          content: completedContent(toolName, execution.result.providerData),
        })
      } catch {
        return request.signal.aborted
          ? cancelledOutcome(toolName)
          : failedOutcome(toolName, 'approval_reviewer_tool_execution_failed')
      }
    },
  })
}

export function createHbsHarnessApprovalReviewerToolResolver(
  input: Readonly<CreateHbsHarnessApprovalReviewerToolResolverInput>,
): HarnessToolResolver {
  if (!input || typeof input !== 'object') {
    throw new TypeError('HBS approval-reviewer tool resolver input must be an object.')
  }
  if (!isIssuedApprovalReviewerReadOnlyEnvironment(input.environment)) {
    throw new TypeError('An issued approval-reviewer read-only environment is required.')
  }
  if (!Array.isArray(input.allowedTools)) {
    throw new TypeError('Approval-reviewer allowedTools must be an array.')
  }
  const viewImageAllowed = input.allowedTools.includes('view_image')
  if (
    viewImageAllowed
    && (
      !Array.isArray(input.providerImageMediaTypes)
      || input.providerImageMediaTypes.length === 0
      || input.providerImageMediaTypes.some((mediaType) => (
        !isRuntimePromptImageMediaType(mediaType)
      ))
    )
  ) {
    throw new TypeError('Approval-reviewer view_image requires an exact Provider media subset.')
  }
  const providerImageMediaTypes = new Set(input.providerImageMediaTypes ?? [])
  const definitions = buildApprovalReviewerReadOnlyToolDefinitions({
    allowedTools: input.allowedTools,
    environment: input.environment,
  })
  const registrations = definitions.map((definition): HbsHarnessToolRegistration => Object.freeze({
    capabilityId: `approval-reviewer.read-only:${definition.name}`,
    definition: Object.freeze({
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema as unknown as HarnessToolDefinition['inputSchema'],
    }),
    concurrency: 'serial' as const,
  }))
  return createHbsHarnessToolResolver({
    sessionId: input.sessionId,
    turnId: input.turnId,
    registrations,
    executionPort: createExecutionPort(input.environment, providerImageMediaTypes),
  })
}
