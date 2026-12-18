// SPDX-License-Identifier: MPL-2.0
import { ipcMain } from 'electron'
import type { BrowserWindow } from 'electron'
import {
  getRuntimeContextAuditExecutionHistoryStore,
} from '../../services/harness/runtime-events/runtime-context-audit-execution-store'
import type {
  RuntimeContextAuditExecutionHistoryScope,
  RuntimeContextAuditExecutionRecord,
} from '@shared/runtime/runtimeContextAudit'
import {
  getRuntimeContextAuditExecutionHistorySqliteBridgeProducerForScope,
} from '@shared/runtime/runtimeContextAuditProducers'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from './host-pinned-app-trust'
import { registerRuntimeContextOriginalHandler } from './runtime-context-original-handler'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function readExecutionHistoryScope(value: unknown): RuntimeContextAuditExecutionHistoryScope {
  if (!isPlainObject(value) || typeof value.kind !== 'string') {
    throw new Error('runtime_context_audit_scope_invalid')
  }
  return value as unknown as RuntimeContextAuditExecutionHistoryScope
}

function readOptionalLimit(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('runtime_context_audit_limit_invalid')
  }
  return value
}

export function registerRuntimeContextAuditHandlers(
  windowGetter?: () => BrowserWindow | null,
  hostPinnedAppLocation?: HostPinnedAppLocation,
) {
  registerRuntimeContextOriginalHandler(windowGetter, hostPinnedAppLocation)
  ipcMain.handle('runtime-context-audit:execution-history:list', (event, rawPayload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!isPlainObject(rawPayload)) {
      throw new Error('runtime_context_audit_payload_invalid')
    }
    const scope = readExecutionHistoryScope(rawPayload.scope)
    const limit = readOptionalLimit(rawPayload.limit)
    return getRuntimeContextAuditExecutionHistoryStore().list({
      scope,
      limit,
    })
  })

  ipcMain.handle('runtime-context-audit:execution-history:append', (event, rawPayload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!isPlainObject(rawPayload) || !isPlainObject(rawPayload.record)) {
      throw new Error('runtime_context_audit_payload_invalid')
    }
    const scope = readExecutionHistoryScope(rawPayload.scope)
    const limit = readOptionalLimit(rawPayload.limit)
    const rawNow = rawPayload.now
    if (
      rawNow !== undefined
      && rawNow !== null
      && !(rawNow instanceof Date)
      && typeof rawNow !== 'number'
      && typeof rawNow !== 'string'
    ) {
      throw new Error('runtime_context_audit_now_invalid')
    }
    const producer = getRuntimeContextAuditExecutionHistorySqliteBridgeProducerForScope(scope.kind)
    return getRuntimeContextAuditExecutionHistoryStore().append({
      scope,
      record: rawPayload.record as unknown as RuntimeContextAuditExecutionRecord,
      producerId: producer?.id,
      limit,
      now: rawNow ?? undefined,
    })
  })
}
