// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'

import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from '@shared/commands/runtimeCommandLimits'
import type {
  ManualRuntimeCapabilityExecutionSelector,
  RuntimeCapabilityAuditEvent,
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { isManualRuntimeWorkspaceCapabilityName } from '@shared/runtime/manualRuntimeCapabilitySurface'
import { resolveSessionRuntimeAssembly } from '../../services/harness/agents/agent-runtime-assembly'
import { sanitizeRuntimeCapabilityArgs } from '../../services/harness/runtime-control/runtime-capability-request-boundary'
import { normalizeFilesystemPathForComparison } from '../../services/sandbox/filesystem/filesystem-path-normalization'
import { releaseMainWorkspaceToolExecutionContext } from '../../services/sandbox/execution-context/tool-execution-context'
import { resolveMainHbsWorkspaceBinding } from '../../services/tools/permissions/main-workspace-binding'
import { getWorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import { registerExistingDocumentOutput } from '../../services/workspace/documents/document-output-bridge'
import type { WorkspaceRegistryService } from '../../services/workspace/registry/workspace-registry-service'
import {
  executeMainOwnedManualWorkspaceCapability,
} from '../../services/tools/workspace-files/main-owned-workspace-capability-executor'
import {
  consumeManualWorkbenchWorkspaceCapabilityGrant,
  issueManualWorkbenchWorkspaceCapabilityGrant,
} from '../../services/tools/workspace-files/manual-workbench-workspace-capability-grant'
import {
  issueMainOwnedWorkspaceContext,
} from '../../services/workspace/files/workspace-filesystem-authority-composition'

const SELECTOR_KEYS = new Set([
  'capabilityId',
  'args',
  'sessionId',
  'workspacePath',
  'timeoutMs',
])

const MANUAL_MUTATING_TOOL_NAMES = new Set([
  'file_write',
  'file_edit',
  'file_move',
  'file_delete',
  'document.register_output',
])

const DOCUMENT_REGISTER_CAPABILITY = createBuiltinCapability('document.register_output')

export interface ManualRuntimeCapabilityExecutionDependencies {
  readonly loadWorkspaces: () => ReturnType<WorkspaceRegistryService['loadWorkspaces']>
  readonly sessionExists: (sessionId: string) => boolean
  readonly resolveCapabilityEntries?: (
    sessionId: string,
    canonicalWorkspacePath: string,
  ) => readonly RuntimeCapabilityEntry[] | null
}

function normalizeIdentity(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized
    && normalized.length <= maxLength
    && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : null
}

function parseSelector(payload: unknown): ManualRuntimeCapabilityExecutionSelector {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('manual_runtime_selector_invalid')
  }
  const record = payload as Record<string, unknown>
  if (Reflect.ownKeys(record).some((key) => typeof key !== 'string' || !SELECTOR_KEYS.has(key))) {
    throw new Error('manual_runtime_selector_authority_field_rejected')
  }
  const capabilityId = normalizeIdentity(record.capabilityId, 1_024)
  const sessionId = normalizeIdentity(record.sessionId, 512)
  const workspacePath = normalizeIdentity(record.workspacePath, 32_767)
  if (!capabilityId || !sessionId || !workspacePath) {
    throw new Error('manual_runtime_selector_invalid')
  }
  const timeoutMs = record.timeoutMs === undefined
    ? undefined
    : typeof record.timeoutMs === 'number'
      && Number.isSafeInteger(record.timeoutMs)
      && record.timeoutMs >= 100
      && record.timeoutMs <= RUNTIME_COMMAND_MAX_TIMEOUT_MS
      ? record.timeoutMs
      : null
  if (timeoutMs === null) throw new Error('manual_runtime_timeout_invalid')
  return Object.freeze({
    capabilityId,
    args: sanitizeRuntimeCapabilityArgs(record.args),
    sessionId,
    workspacePath,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
}

function auditEvent(
  capabilityId: string,
  capabilityName: string,
  phase: RuntimeCapabilityAuditEvent['phase'],
  severity: RuntimeCapabilityAuditEvent['severity'],
  timestamp: string,
  reason: string,
): RuntimeCapabilityAuditEvent {
  return {
    id: `manual-capability-${randomUUID()}`,
    capabilityId,
    capabilityName,
    phase,
    severity,
    timestamp,
    reason,
  }
}

function failureResult(input: Readonly<{
  capabilityId?: string
  capabilityName?: string
  startedAt?: string
  reasonCode: string
  status?: 'blocked' | 'failed' | 'unsupported'
}>): RuntimeCapabilityExecutionResult {
  const startedAt = input.startedAt ?? new Date().toISOString()
  const completedAt = new Date().toISOString()
  const capabilityId = input.capabilityId ?? 'unknown'
  const capabilityName = input.capabilityName ?? capabilityId
  return {
    ok: false,
    status: input.status ?? 'blocked',
    capabilityId,
    capabilityName,
    startedAt,
    completedAt,
    durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
    error: input.reasonCode,
    output: {
      ok: false,
      toolName: capabilityName,
      data: { status: 'unavailable', reasonCode: input.reasonCode },
    },
    dispatch: {
      target: 'unsupported',
      handler: input.reasonCode,
      command: capabilityName,
    },
    auditEvents: [
      auditEvent(capabilityId, capabilityName, 'gate.blocked', 'warn', completedAt, input.reasonCode),
    ],
  }
}

function resolveHostCapability(
  selector: ManualRuntimeCapabilityExecutionSelector,
  canonicalWorkspacePath: string,
  dependencies: ManualRuntimeCapabilityExecutionDependencies,
): RuntimeCapabilityEntry | null {
  if (selector.capabilityId === DOCUMENT_REGISTER_CAPABILITY.id) {
    return DOCUMENT_REGISTER_CAPABILITY
  }
  const entries = dependencies.resolveCapabilityEntries
    ? dependencies.resolveCapabilityEntries(selector.sessionId, canonicalWorkspacePath)
    : resolveSessionRuntimeAssembly(selector.sessionId, {
        workspacePath: canonicalWorkspacePath,
      })?.capabilityEntries ?? null
  const candidates = (entries ?? []).filter((entry) => entry.id === selector.capabilityId)
  if (candidates.length !== 1) return null
  const entry = candidates[0]
  if (
    entry.kind !== 'builtin.tool'
    || entry.sourceRef.kind !== 'builtin'
    || entry.sourceRef.id !== 'profile-tools'
    || entry.sourceRef.source !== 'builtin'
  ) return null
  const canonical = createBuiltinCapability(entry.name)
  if (
    canonical.id !== entry.id
    || canonical.name !== entry.name
    || canonical.kind !== entry.kind
    || canonical.actionKind !== entry.actionKind
    || canonical.sourceRef.kind !== entry.sourceRef.kind
    || canonical.sourceRef.id !== entry.sourceRef.id
    || canonical.sourceRef.source !== entry.sourceRef.source
  ) return null
  return entry.enabled
    && entry.mounted
    && entry.audit.executable
    && entry.audit.state === 'ready'
    ? canonical
    : entry
}

async function executeDocumentRegistration(
  request: RuntimeCapabilityExecutionRequest,
  context: ReturnType<typeof issueMainOwnedWorkspaceContext>,
  grant: ReturnType<typeof issueManualWorkbenchWorkspaceCapabilityGrant>,
) {
  if (!grant || !context.workspaceRoot) throw new Error('manual_workbench_grant_unavailable')
  if (!consumeManualWorkbenchWorkspaceCapabilityGrant({
    grant,
    executionContext: context,
    capabilityId: request.capability.id,
    args: request.args ?? {},
  })) throw new Error('manual_workbench_grant_invalid_or_replayed')
  const args = request.args ?? {}
  const requestedPath = typeof args.path === 'string' ? args.path.trim() : ''
  if (!requestedPath) throw new Error('document_register_output_path_required')
  const authority = getWorkspaceFilesystemAuthorityPort()
  const target = authority.resolvePathWithinToolExecutionContext(context, requestedPath, 'read')
  const expectedIdentity = authority.captureHostReadablePathIdentity({
    context,
    target,
    allowedKinds: ['file', 'directory'],
  })
  const result = registerExistingDocumentOutput({
    workspaceRoot: context.workspaceRoot,
    targetPath: target.relativePath,
    options: {
      ...(typeof args.documentRoot === 'string' ? { documentRoot: args.documentRoot } : {}),
      ...(typeof args.documentRootLabel === 'string' ? { documentRootLabel: args.documentRootLabel } : {}),
      ...(typeof args.documentDomain === 'string' ? { documentDomain: args.documentDomain } : {}),
    },
    authority: {
      context,
      target,
      expectedIdentity,
      filesystemAuthority: authority,
    },
  })
  if (!result.registered) throw new Error(result.reason ?? 'document_register_output_failed')
  return Object.freeze({ ok: true, toolName: 'document.register_output', data: result })
}

export async function executeManualRuntimeCapabilitySelector(
  payload: unknown,
  dependencies: ManualRuntimeCapabilityExecutionDependencies,
): Promise<RuntimeCapabilityExecutionResult> {
  const startedAt = new Date().toISOString()
  let selector: ManualRuntimeCapabilityExecutionSelector
  try {
    selector = parseSelector(payload)
  } catch (error) {
    return failureResult({
      reasonCode: error instanceof Error ? error.message : 'manual_runtime_selector_invalid',
      startedAt,
    })
  }
  if (!dependencies.sessionExists(selector.sessionId)) {
    return failureResult({
      capabilityId: selector.capabilityId,
      reasonCode: 'manual_runtime_session_not_found',
      startedAt,
    })
  }
  const bindingResolution = resolveMainHbsWorkspaceBinding({
    sessionId: selector.sessionId,
    selectors: [selector.workspacePath],
    registeredWorkspaces: dependencies.loadWorkspaces(),
  })
  if (bindingResolution.status !== 'ready') {
    return failureResult({
      capabilityId: selector.capabilityId,
      reasonCode: bindingResolution.reasonCode,
      startedAt,
    })
  }
  const binding = bindingResolution.binding
  if (
    normalizeFilesystemPathForComparison(binding.canonicalPath)
      !== normalizeFilesystemPathForComparison(selector.workspacePath!)
  ) {
    return failureResult({
      capabilityId: selector.capabilityId,
      reasonCode: 'manual_runtime_workspace_selector_changed',
      startedAt,
    })
  }
  const capability = resolveHostCapability(
    selector,
    binding.canonicalPath,
    dependencies,
  )
  if (!capability) {
    return failureResult({
      capabilityId: selector.capabilityId,
      reasonCode: 'manual_runtime_capability_not_registered',
      status: 'unsupported',
      startedAt,
    })
  }
  if (!capability.enabled || !capability.mounted || !capability.audit.executable || capability.audit.state !== 'ready') {
    return failureResult({
      capabilityId: capability.id,
      capabilityName: capability.name,
      reasonCode: 'manual_runtime_capability_not_executable',
      startedAt,
    })
  }
  if (!dependencies.sessionExists(selector.sessionId)) {
    return failureResult({
      capabilityId: capability.id,
      capabilityName: capability.name,
      reasonCode: 'manual_runtime_session_changed',
      startedAt,
    })
  }
  if (capability.name === 'run_command') {
    return failureResult({
      capabilityId: capability.id,
      capabilityName: capability.name,
      reasonCode: 'manual_runtime_command_turn_authority_required',
      startedAt,
    })
  }
  if (
    capability.name !== 'document.register_output'
    && !isManualRuntimeWorkspaceCapabilityName(capability.name)
  ) {
    return failureResult({
      capabilityId: capability.id,
      capabilityName: capability.name,
      reasonCode: capability.kind === 'mcp.tool'
        ? 'manual_runtime_mcp_owner_unavailable'
        : 'manual_runtime_capability_owner_unavailable',
      status: 'unsupported',
      startedAt,
    })
  }

  const request: RuntimeCapabilityExecutionRequest = {
    capability,
    args: selector.args ?? {},
    sessionId: selector.sessionId,
    workspacePath: binding.canonicalPath,
    ...(selector.timeoutMs !== undefined ? { timeoutMs: selector.timeoutMs } : {}),
  }
  let context: ReturnType<typeof issueMainOwnedWorkspaceContext> | null = null
  const controller = new AbortController()
  const timer = selector.timeoutMs
    ? setTimeout(() => controller.abort(), selector.timeoutMs)
    : null
  try {
    context = issueMainOwnedWorkspaceContext(
      { loadWorkspaces: dependencies.loadWorkspaces },
      {
        workspaceId: binding.workspaceId,
        folderPath: binding.canonicalPath,
        accessMode: MANUAL_MUTATING_TOOL_NAMES.has(capability.name)
          ? 'workspace-write'
          : 'read-only',
        sessionId: selector.sessionId,
        actor: 'user',
        persistence: 'runtime',
      },
    )
    if (!dependencies.sessionExists(selector.sessionId)) {
      throw new Error('manual_runtime_session_changed')
    }
    const grant = issueManualWorkbenchWorkspaceCapabilityGrant({
      executionContext: context,
      capabilityId: capability.id,
      args: request.args ?? {},
    })
    if (!grant) throw new Error('manual_workbench_grant_unavailable')
    const output = capability.name === 'document.register_output'
      ? await executeDocumentRegistration(request, context, grant)
      : await executeMainOwnedManualWorkspaceCapability(request, {
          executionContext: context,
          manualGrant: grant,
          filesystemAuthority: getWorkspaceFilesystemAuthorityPort(),
          signal: controller.signal,
        })
    const completedAt = new Date().toISOString()
    return {
      ok: true,
      status: 'completed',
      capabilityId: capability.id,
      capabilityName: capability.name,
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
      output,
      dispatch: {
        target: 'runtime-host',
        handler: capability.name === 'document.register_output'
          ? 'main-owned-document-output-bridge'
          : 'main-owned-manual-workspace-filesystem-authority',
        command: capability.name,
        workspacePath: binding.canonicalPath,
      },
      auditEvents: [
        auditEvent(capability.id, capability.name, 'requested', 'info', startedAt, 'Manual workbench capability requested.'),
        auditEvent(capability.id, capability.name, 'tool.completed', 'info', completedAt, 'Manual workbench capability completed.'),
      ],
    }
  } catch (error) {
    return failureResult({
      capabilityId: capability.id,
      capabilityName: capability.name,
      reasonCode: error instanceof Error ? error.message : 'manual_runtime_execution_failed',
      status: controller.signal.aborted ? 'failed' : 'blocked',
      startedAt,
    })
  } finally {
    if (timer) clearTimeout(timer)
    if (context) releaseMainWorkspaceToolExecutionContext(context)
  }
}
