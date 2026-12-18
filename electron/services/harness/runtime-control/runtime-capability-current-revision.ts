// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import {
  normalizeRuntimeCapabilityRevisionRefInput,
  resolveRuntimeCapabilityGuardRevisionContext,
} from './runtime-capability-harness-adapter'
import type {
  RuntimeCapabilityRevisionRefContext,
  RuntimeCapabilityRevisionRefInput,
} from '@shared/runtime/capabilities/runtimeCapabilityHarnessAdapter'
import { isRuntimePlanMutationCapabilityName } from '@shared/runtime/runtimePlanMutationCapabilities'
import { isRuntimeWorkspaceFileStaleGatedCapabilityName } from '@shared/runtime/runtimeWorkspaceFileMutationCapabilities'

export type RuntimeCapabilityCurrentRevisionHost = 'explicit' | 'plan' | 'workspace_file'

export type RuntimeCapabilityCurrentRevisionNeedsObservationReason =
  | 'missing_plan_id'
  | 'plan_not_found'
  | 'current_revision_resolver_missing'
  | 'workspace_path_missing'
  | 'snapshot_unavailable'
  | 'snapshot_limit_exceeded'
  | 'workspace_file_revision_resolver_missing'
  | 'missing_path'
  | 'path_not_found'
  | 'path_not_file'
  | 'path_not_allowed'

export type RuntimeCapabilityWorkspaceFileRevisionSource = 'path'

export type RuntimeCapabilityWorkspaceFileRevisionResolverResult =
  | {
      state: 'resolved'
      source: RuntimeCapabilityWorkspaceFileRevisionSource
      path: string
      currentRevision: string
    }
  | {
      state: 'needs_observation'
      reason: RuntimeCapabilityCurrentRevisionNeedsObservationReason
      source?: RuntimeCapabilityWorkspaceFileRevisionSource
      path?: string
      currentRevision?: string
    }

export type RuntimeCapabilityCurrentRevisionResolution =
  | {
      state: 'not_applicable'
      reason: 'unsupported_capability'
    }
  | {
      state: 'resolved'
      host: RuntimeCapabilityCurrentRevisionHost
      expectedRevisionContext?: RuntimeCapabilityRevisionRefContext
      currentRevisionContext: RuntimeCapabilityRevisionRefContext
    }
  | {
      state: 'needs_observation'
      host: Exclude<RuntimeCapabilityCurrentRevisionHost, 'explicit'>
      reason: RuntimeCapabilityCurrentRevisionNeedsObservationReason
      expectedRevisionContext?: RuntimeCapabilityRevisionRefContext
      currentRevisionContext: RuntimeCapabilityRevisionRefContext
    }

export interface RuntimeCapabilityCurrentRevisionResolvers {
  readPlanCurrentRevision?: (planId: string) => string | null | undefined
  readWorkspaceFileRevision?: (input: {
    capabilityName: string
    args: Record<string, unknown>
    sessionId?: string
    workspacePath?: string | null
  }) => RuntimeCapabilityWorkspaceFileRevisionResolverResult
}

export function resolveRuntimeCapabilityCurrentRevisionContext(
  request: RuntimeCapabilityExecutionRequest,
  options: {
    currentRevisionRef?: RuntimeCapabilityRevisionRefInput
    resolvers?: RuntimeCapabilityCurrentRevisionResolvers
  } = {},
): RuntimeCapabilityCurrentRevisionResolution {
  if (isPlanCurrentRevisionCapability(request)) {
    return resolvePlanCurrentRevisionContext(request, options.resolvers)
  }

  if (isWorkspaceFileCurrentRevisionCapability(request)) {
    return resolveWorkspaceFileCurrentRevisionContext(request, options.resolvers)
  }

  const explicit = normalizeRuntimeCapabilityRevisionRefInput(options.currentRevisionRef)
  if (explicit.revisionRef) {
    return {
      state: 'resolved',
      host: 'explicit',
      currentRevisionContext: explicit,
    }
  }

  return {
    state: 'not_applicable',
    reason: 'unsupported_capability',
  }
}

export function isPlanCurrentRevisionCapability(request: RuntimeCapabilityExecutionRequest): boolean {
  return isRuntimePlanMutationCapabilityName(request.capability.name)
}

export function isWorkspaceFileCurrentRevisionCapability(request: RuntimeCapabilityExecutionRequest): boolean {
  return isRuntimeWorkspaceFileStaleGatedCapabilityName(request.capability.name)
}

function resolvePlanCurrentRevisionContext(
  request: RuntimeCapabilityExecutionRequest,
  resolvers: RuntimeCapabilityCurrentRevisionResolvers | undefined,
): RuntimeCapabilityCurrentRevisionResolution {
  const planId = normalizeString(request.args?.planId)
  if (!planId) {
    return createPlanNeedsObservationResolution('missing_plan_id')
  }
  if (!resolvers?.readPlanCurrentRevision) {
    return createPlanNeedsObservationResolution('current_revision_resolver_missing')
  }
  const currentRevision = normalizeString(resolvers.readPlanCurrentRevision(planId))
  if (!currentRevision) {
    return createPlanNeedsObservationResolution('plan_not_found')
  }
  const expectedRevision = resolveRuntimeCapabilityGuardRevisionContext(request)
  const sourceKey = planCurrentRevisionSourceKey(expectedRevision)
  return {
    state: 'resolved',
    host: 'plan',
    currentRevisionContext: {
      revisionRef: `${sourceKey}:${currentRevision}`,
      quality: 'strong',
      source: `plan-current:${sourceKey}`,
      explicit: false,
    },
  }
}

function resolveWorkspaceFileCurrentRevisionContext(
  request: RuntimeCapabilityExecutionRequest,
  resolvers: RuntimeCapabilityCurrentRevisionResolvers | undefined,
): RuntimeCapabilityCurrentRevisionResolution {
  if (!request.workspacePath) {
    return createWorkspaceFileNeedsObservationResolution('workspace_path_missing')
  }
  if (!resolvers?.readWorkspaceFileRevision) {
    return createWorkspaceFileNeedsObservationResolution('workspace_file_revision_resolver_missing')
  }
  const resolution = resolvers.readWorkspaceFileRevision({
    capabilityName: request.capability.name,
    args: request.args ?? {},
    sessionId: request.sessionId,
    workspacePath: request.workspacePath,
  })
  if (resolution.state === 'needs_observation') {
    return createWorkspaceFileNeedsObservationResolution(
      resolution.reason,
      request,
      resolution.path,
      resolution.source,
      resolution.currentRevision,
    )
  }
  return {
    state: 'resolved',
    host: 'workspace_file',
    currentRevisionContext: createWorkspaceFileRevisionContext({
      path: resolution.path,
      revision: resolution.currentRevision,
      expectedRevisionContext: resolveRuntimeCapabilityGuardRevisionContext(request),
      kind: 'current',
    }),
  }
}

function planCurrentRevisionSourceKey(expectedRevision: RuntimeCapabilityRevisionRefContext): string {
  if (
    expectedRevision.quality === 'strong'
    && (
      expectedRevision.source === 'expectedRevisionId'
      || expectedRevision.source === 'baseRevisionId'
      || expectedRevision.source === 'revisionId'
    )
  ) {
    return expectedRevision.source
  }
  return 'expectedRevisionId'
}

function createPlanNeedsObservationResolution(
  reason: Extract<RuntimeCapabilityCurrentRevisionResolution, { state: 'needs_observation' }>['reason'],
): Extract<RuntimeCapabilityCurrentRevisionResolution, { state: 'needs_observation' }> {
  return {
    state: 'needs_observation',
    host: 'plan',
    reason,
    currentRevisionContext: {
      revisionRef: null,
      quality: 'none',
      source: `plan-current:${reason}`,
      explicit: false,
    },
  }
}

function createWorkspaceFileNeedsObservationResolution(
  reason: RuntimeCapabilityCurrentRevisionNeedsObservationReason,
  request?: RuntimeCapabilityExecutionRequest,
  path?: string,
  source?: RuntimeCapabilityWorkspaceFileRevisionSource,
  currentRevision?: string,
): Extract<RuntimeCapabilityCurrentRevisionResolution, { state: 'needs_observation' }> {
  return {
    state: 'needs_observation',
    host: 'workspace_file',
    reason,
    currentRevisionContext: currentRevision && path && source
      ? createWorkspaceFileRevisionContext({
        path,
        revision: currentRevision,
        expectedRevisionContext: request
          ? resolveRuntimeCapabilityGuardRevisionContext(request)
          : createEmptyExpectedRevisionContext(),
        kind: 'current',
      })
      : {
          revisionRef: null,
          quality: 'none',
          source: `workspace-file-current:${reason}`,
          explicit: false,
        },
  }
}

function createWorkspaceFileRevisionContext(input: {
  path: string
  revision: string
  expectedRevisionContext: RuntimeCapabilityRevisionRefContext
  kind: 'current'
}): RuntimeCapabilityRevisionRefContext {
  return {
    revisionRef: createWorkspaceFileRevisionRef({
      path: input.path,
      revision: input.revision,
      expectedRevisionContext: input.expectedRevisionContext,
    }),
    quality: 'strong',
    source: `workspace-file-${input.kind}:${workspaceFileCurrentRevisionSourceKey(input.expectedRevisionContext)}`,
    explicit: false,
  }
}

function createWorkspaceFileRevisionRef(input: {
  path: string
  revision: string
  expectedRevisionContext: RuntimeCapabilityRevisionRefContext
}): string {
  const sourceKey = workspaceFileCurrentRevisionSourceKey(input.expectedRevisionContext)
  const normalizedPath = normalizeDocumentRevisionPath(input.path)
  const namespacedPrefix = `${sourceKey}:workspace-file:${normalizedPath}:`
  const expectedRevisionRef = input.expectedRevisionContext.revisionRef
  if (
    expectedRevisionRef
    && expectedRevisionRef.toLowerCase().startsWith(namespacedPrefix.toLowerCase())
  ) {
    return `${expectedRevisionRef.slice(0, namespacedPrefix.length)}${input.revision}`
  }
  if (sourceKey !== 'workspace-file') {
    return `${sourceKey}:${input.revision}`
  }
  return `workspace-file:${normalizedPath}:${input.revision}`
}

function workspaceFileCurrentRevisionSourceKey(
  expectedRevision: RuntimeCapabilityRevisionRefContext,
): string {
  if (
    expectedRevision.quality === 'strong'
    && (
      expectedRevision.source === 'expectedRevisionId'
      || expectedRevision.source === 'baseRevisionId'
      || expectedRevision.source === 'revisionId'
      || expectedRevision.source === 'objectRevision'
      || expectedRevision.source === 'fingerprint'
      || expectedRevision.source === 'sourceHash'
      || expectedRevision.source === 'source_hash'
    )
  ) {
    return expectedRevision.source
  }
  return 'workspace-file'
}

function createEmptyExpectedRevisionContext(): RuntimeCapabilityRevisionRefContext {
  return {
    revisionRef: null,
    quality: 'none',
    source: 'none',
    explicit: false,
  }
}

function normalizeDocumentRevisionPath(path: string): string {
  return path.trim().replace(/\\/g, '/')
}

function normalizeString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}
