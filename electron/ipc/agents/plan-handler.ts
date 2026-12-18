// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type {
  PlanCreatePayload,
  PlanImportMediaPayload,
  PlanManagePayload,
  PlanStepEditPayload,
  PlanStepMovePayload,
} from '@shared/chat/workbenchProtocol'
import {
  createPlanTool,
  importPlanMediaTool,
  listPlanChangeExplainTool,
  listPlanTool,
  listPlanRevisionTool,
  managePlanTool,
  movePlanStepTool,
  respondPlanApprovalTool,
  updatePlanStepTool,
} from '../../services/harness/plans/plan-tool-handler'
import { loadPlanProjectPath } from '../../services/config/config-store'
import {
  getPlanMutationAuthorityPort,
  runWithPlanProjectAuthority,
} from '../../services/workspace/plans/plan-mutation-authority-port'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { issueMainWorkspaceToolExecutionContext, releaseMainWorkspaceToolExecutionContext } from '../../services/sandbox/execution-context/tool-execution-context'
import { captureHostReadablePathIdentity } from '../../services/sandbox/filesystem/host-authorized-file-mutation'
import { MainPathSelectorTokenStore } from '../runtime/main-path-selector-token-store'
import {
  applyScopedPlanPatchRecord,
  describePlanStorage,
  readPlanMetadataForAuthority,
  resolvePlanMediaPreviewUrl,
} from '../../services/workspace/plans/plan-store-operations'
import type { PlanApplyPatchActor, PlanApplyPatchOperation } from '@shared/plans/planApplyPatch'
import type { PlanChangeExplainQuery } from '@shared/plans/planChangeExplain'
import type { PlanMountSnapshot } from '@shared/plans/planMountSnapshot'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../runtime/host-pinned-app-trust'

export interface PlanHandlerDependencies {
  readonly loadConfiguredProjectPath?: () => string | null
}

function logSlowPlanIpc(channel: string, startedAt: number, extra?: Record<string, unknown>) {
  const durationMs = Date.now() - startedAt
  if (durationMs < 500) return
  console.warn('[PlanIPC] slow call', { channel, durationMs, ...(extra ?? {}) })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function requirePlainRecord(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error('plan_request_invalid')
  return value
}

function normalizeRequiredPlanId(value: unknown): string {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized) throw new Error('plan_request_invalid')
  return normalized
}

function authorizePlanCreatePayload(
  rawPayload: unknown,
  configuredProjectPath: string | null,
): PlanCreatePayload {
  const record = requirePlainRecord(rawPayload)
  const safePayload = {
    ...record,
  } as unknown as PlanCreatePayload & { executionContext?: unknown }
  delete safePayload.executionContext
  const requestedProjectPath = typeof record.projectPath === 'string'
    ? record.projectPath
    : (record.projectPath === null || record.projectPath === undefined ? configuredProjectPath : (() => { throw new Error('plan_request_invalid') })())
  if (!requestedProjectPath) {
    return safePayload
  }
  return {
    ...safePayload,
    projectPath: requestedProjectPath,
  }
}

function authorizePlanListParams(rawParams?: unknown): {
  scope?: 'global' | 'session' | null
  sessionId?: string
  planId?: string
  projectPath?: string | null
} | undefined {
  if (rawParams === undefined || rawParams === null) return undefined
  const record = requirePlainRecord(rawParams)
  const scope = record.scope === 'global' || record.scope === 'session' || record.scope === null || record.scope === undefined
    ? (record.scope as 'global' | 'session' | null | undefined)
    : (() => { throw new Error('plan_request_invalid') })()
  if (record.sessionId !== undefined && typeof record.sessionId !== 'string') throw new Error('plan_request_invalid')
  if (record.planId !== undefined && typeof record.planId !== 'string') throw new Error('plan_request_invalid')
  if (record.projectPath !== undefined && record.projectPath !== null && typeof record.projectPath !== 'string') {
    throw new Error('plan_request_invalid')
  }
  return {
    ...(scope !== undefined ? { scope } : {}),
    ...(typeof record.sessionId === 'string' ? { sessionId: record.sessionId } : {}),
    ...(typeof record.planId === 'string' ? { planId: record.planId } : {}),
    ...(record.projectPath !== undefined ? { projectPath: record.projectPath as string | null } : {}),
  }
}

function withIssuedPlanProjectAuthority<T>(
  projectPath: string | null | undefined,
  sessionId: string | null | undefined,
  work: (executionContext?: ToolExecutionContext) => T,
): T {
  const normalizedProjectPath = typeof projectPath === 'string' ? projectPath.trim() : ''
  if (!normalizedProjectPath) return work()
  const authorityPort = getPlanMutationAuthorityPort()
  const context = authorityPort.resolveHostWorkspaceWriteContext({
    folderPath: normalizedProjectPath,
    sessionId,
  })
  if (!context?.workspaceRoot) throw new Error('plan_project_workspace_binding_unavailable')
  const release = () => authorityPort.releaseHostWorkspaceWriteContext(context)
  try {
    const result = runWithPlanProjectAuthority({
      context,
      projectPath: context.workspaceRoot,
    }, () => work(context))
    if (result instanceof Promise) return result.finally(release) as T
    release()
    return result
  } catch (error) {
    release()
    throw error
  }
}

function withPlanAuthority<T>(planId: unknown, work: (planId: string) => T): T {
  const normalizedPlanId = normalizeRequiredPlanId(planId)
  const metadata = readPlanMetadataForAuthority(normalizedPlanId)
  if (!metadata) throw new Error('Plan not found')
  return withIssuedPlanProjectAuthority(
    metadata.projectPath,
    metadata.sessionId,
    () => work(normalizedPlanId),
  )
}

function authorizePlanImportMediaPayload(payload: unknown): PlanImportMediaPayload {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('plan_request_invalid')
  }
  const prototype = Object.getPrototypeOf(payload)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('plan_request_invalid')
  }
  const record = payload as Record<string, unknown>
  if (Object.keys(record).some((key) => !['planId', 'fileName', 'mimeType', 'data'].includes(key))) {
    throw new Error('plan_request_invalid')
  }
  const planId = normalizeRequiredPlanId(record.planId)
  const fileName = typeof record.fileName === 'string' ? record.fileName.trim() : ''
  const mimeType = typeof record.mimeType === 'string' ? record.mimeType.trim() : ''
  if (fileName.length > 512 || mimeType.length > 256) throw new Error('plan_request_invalid')
  const data = record.data
  if (!(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)) {
    throw new Error('plan_media_bytes_required')
  }
  return Object.freeze({
    planId,
    ...(fileName ? { fileName } : {}),
    ...(mimeType ? { mimeType } : {}),
    data,
  })
}

export function registerPlanHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
  dependencies: PlanHandlerDependencies = {},
) {
  const selectedPaths = new MainPathSelectorTokenStore()
  const handle = <Args extends unknown[], Result>(
    channel: string,
    listener: (...args: Args) => Result,
  ) => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: Args) => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      return listener(...args)
    })
  }

  handle('plan:list', (params?: unknown) => {
    const startedAt = Date.now()
    const authorizedParams = authorizePlanListParams(params)
    const result = withIssuedPlanProjectAuthority(
      authorizedParams?.projectPath,
      authorizedParams?.sessionId,
      (executionContext) => listPlanTool(executionContext?.workspaceRoot
        ? { ...authorizedParams, projectPath: executionContext.workspaceRoot }
        : authorizedParams),
    )
    logSlowPlanIpc('plan:list', startedAt, {
      planCount: result.plans?.length ?? 0,
      focusPlanId: result.focus?.metadata?.id,
    })
    return result
  })

  handle('plan:create', (payload: unknown) => {
    const authorizedPayload = authorizePlanCreatePayload(
      payload,
      (dependencies.loadConfiguredProjectPath ?? loadPlanProjectPath)(),
    )
    return withIssuedPlanProjectAuthority(
      authorizedPayload.projectPath,
      authorizedPayload.sessionId,
      (executionContext) => createPlanTool({
        ...authorizedPayload,
        ...(executionContext
          ? { projectPath: executionContext.workspaceRoot }
          : {}),
      }),
    )
  })

  handle('plan:import-media', (payload: unknown) => {
    const authorized = authorizePlanImportMediaPayload(payload)
    return withPlanAuthority(authorized.planId, () => importPlanMediaTool(authorized))
  })
  // The pinned preload supplies sourcePath only from Electron's native File handle.
  handle('plan:import-selected-media', (payload: unknown) => {
    const record = requirePlainRecord(payload)
    if (Object.keys(record).some(key => !['planId', 'sourcePath', 'mimeType'].includes(key))
      || typeof record.sourcePath !== 'string' || typeof record.mimeType !== 'string') throw new Error('plan_request_invalid')
    const sourcePath = record.sourcePath, mimeType = record.mimeType
    return withPlanAuthority(record.planId, async (planId) => {
      const selector = { purpose: 'external-import-source' as const, ownerId: `plan-import:${planId}` }
      const { token } = selectedPaths.issue({ ...selector, absolutePath: sourcePath })
      const lease = selectedPaths.consume({ ...selector, token })
      try {
        if (lease.kind !== 'file') throw new Error('plan_media_regular_file_required')
        const context = issueMainWorkspaceToolExecutionContext({
          workspaceId: selector.ownerId, rootPath: lease.rootPath, accessMode: 'read-only',
          revalidateRegistration: lease.isCurrent, actor: 'user', persistence: 'candidate',
        })
        try {
          const target = getPlanMutationAuthorityPort().resolvePathWithinToolExecutionContext(context, lease.absolutePath, 'read')
          const identity = captureHostReadablePathIdentity({ context, target, allowedKinds: ['file'] })
          return await importPlanMediaTool({ planId, fileName: lease.name, mimeType }, { context, target, identity })
        } finally {
          releaseMainWorkspaceToolExecutionContext(context)
        }
      } finally {
        lease.release()
      }
    })
  })
  handle('plan:resolve-media-preview', (payload: unknown) => {
    const record = requirePlainRecord(payload)
    if (Object.keys(record).some((key) => !['planId', 'relativePath'].includes(key))) {
      throw new Error('plan_request_invalid')
    }
    const planId = normalizeRequiredPlanId(record.planId)
    const relativePath = typeof record.relativePath === 'string' ? record.relativePath.trim() : ''
    if (!relativePath || relativePath.length > 4_096) throw new Error('plan_request_invalid')
    return withPlanAuthority(planId, () => resolvePlanMediaPreviewUrl(planId, relativePath))
  })
  handle('plan:revisions', (payload: unknown) => {
    const record = requirePlainRecord(payload)
    if (record.limit !== undefined && (typeof record.limit !== 'number' || !Number.isFinite(record.limit))) {
      throw new Error('plan_request_invalid')
    }
    const limit = typeof record.limit === 'number' ? record.limit : undefined
    return withPlanAuthority(
      record.planId,
      (planId) => listPlanRevisionTool(planId, limit),
    )
  })
  handle('plan:change-explain', (payload: unknown) => {
    const record = requirePlainRecord(payload)
    const planId = normalizeRequiredPlanId(record.planId)
    const startedAt = Date.now()
    const result = withPlanAuthority(
      planId,
      () => listPlanChangeExplainTool(planId, record as PlanChangeExplainQuery),
    )
    logSlowPlanIpc('plan:change-explain', startedAt, {
      planId,
      entryCount: result.entries?.length ?? 0,
    })
    return result
  })
  handle('plan:storage-debug', (payload?: unknown) => {
    if (payload === undefined || payload === null) return describePlanStorage()
    const record = requirePlainRecord(payload)
    if (record.planId !== undefined && typeof record.planId !== 'string') {
      throw new Error('plan_request_invalid')
    }
    return record.planId
      ? withPlanAuthority(record.planId, (planId) => describePlanStorage(planId))
      : describePlanStorage()
  })
  handle('plan:manage', (payload: unknown) => {
    const record = requirePlainRecord(payload)
    if (typeof record.action !== 'string') throw new Error('plan_request_invalid')
    const startedAt = Date.now()
    const typedPayload = record as unknown as PlanManagePayload
    const result = withPlanAuthority(record.planId, () => managePlanTool(typedPayload))
    logSlowPlanIpc('plan:manage', startedAt, { planId: record.planId, action: record.action })
    return result
  })
  handle('plan:apply-patch', (payload: unknown) => {
    const record = requirePlainRecord(payload)
    if (!Array.isArray(record.operations) || !isPlainRecord(record.snapshot)) {
      throw new Error('plan_request_invalid')
    }
    return withPlanAuthority(record.planId, () => applyScopedPlanPatchRecord(record as {
      planId: string
      snapshot: PlanMountSnapshot
      operations: PlanApplyPatchOperation[]
      actor?: PlanApplyPatchActor
      authorId?: string
      authorName?: string
      authorRole?: string
    }))
  })
  handle('plan:step-edit', (payload: unknown) => {
    const record = requirePlainRecord(payload)
    return withPlanAuthority(
      record.planId,
      () => updatePlanStepTool(record as unknown as PlanStepEditPayload),
    )
  })
  handle('plan:step-move', (payload: unknown) => {
    const record = requirePlainRecord(payload)
    return withPlanAuthority(
      record.planId,
      () => movePlanStepTool(record as unknown as PlanStepMovePayload),
    )
  })
  handle('plan:approval-response', (payload: unknown) => {
    const record = requirePlainRecord(payload)
    if (typeof record.approved !== 'boolean') throw new Error('plan_request_invalid')
    if (record.feedback !== undefined && typeof record.feedback !== 'string') throw new Error('plan_request_invalid')
    return withPlanAuthority(record.planId, () => respondPlanApprovalTool({
      planId: String(record.planId),
      approved: record.approved as boolean,
      ...(typeof record.feedback === 'string' ? { feedback: record.feedback } : {}),
    }))
  })
}
