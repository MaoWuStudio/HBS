// SPDX-License-Identifier: MPL-2.0
import { getSessionMetadata } from '../../persistence/database/app-database'
import { getRuntimeEventLedgerStore } from './runtime-event-ledger-store'
import { readRuntimeTodoList } from '../long-tasks/runtime-todo-store'
import { readRuntimeVerificationPolicy } from '../long-tasks/runtime-quality-gate-store'
import {
  buildRuntimeCommandSurface,
  readRuntimeCommandSurfaceCapabilitiesFromMetadata,
} from '@shared/tools/runtimeCommandSurface'
import {
  buildRuntimeGovernancePanelProjection,
  createEmptyRuntimeGovernancePanelProjection,
} from './runtime-governance-panel-projection'
import type {
  RuntimeGovernancePanelRequest,
  RuntimeGovernancePanelResult,
} from '@shared/runtime/governance/runtimeGovernancePanelProjection'

const RUNTIME_GOVERNANCE_PANEL_EVENT_LIMIT = 200
const RUNTIME_GOVERNANCE_PANEL_READBACK_LIMIT = 48

export function readRuntimeGovernancePanel(
  request: RuntimeGovernancePanelRequest = {},
): RuntimeGovernancePanelResult {
  const sessionId = normalizeString(request.sessionId)
  const workspacePath = normalizeString(request.workspacePath)
  const limit = normalizeLimit(request.limit)
  if (!sessionId) {
    return {
      ok: false,
      error: 'runtime_governance_panel_requires_session',
      projection: createEmptyRuntimeGovernancePanelProjection({
        workspacePath,
      }),
    }
  }

  const metadata = getSessionMetadata(sessionId) ?? {}
  const capabilities = readRuntimeCommandSurfaceCapabilitiesFromMetadata(metadata.agentCapabilityRegistry)
  const commandSurface = buildRuntimeCommandSurface({
    capabilities,
    scope: {
      sessionId,
      ...(workspacePath ? { workspacePath } : {}),
    },
    limit: 200,
  })
  const runtimeLedger = getRuntimeEventLedgerStore()
  const runtimeEvents = runtimeLedger.list({
    sessionId,
    limit: RUNTIME_GOVERNANCE_PANEL_EVENT_LIMIT,
  })
  const denials = runtimeLedger.listDenials({
    sessionId,
    limit: RUNTIME_GOVERNANCE_PANEL_READBACK_LIMIT,
  })
  const storageLineage = runtimeLedger.listStorageLineage({
    sessionId,
    limit: RUNTIME_GOVERNANCE_PANEL_READBACK_LIMIT,
  })
  return {
    ok: true,
    projection: buildRuntimeGovernancePanelProjection({
      sessionId,
      workspacePath,
      capabilities,
      commandSurface,
      denials: denials.denials,
      denialTotal: denials.total,
      runtimeEvents: runtimeEvents.events,
      runtimeEventSkippedCount: runtimeEvents.skipped.length,
      storageLineage,
      todoList: readRuntimeTodoList(sessionId),
      qualityGate: readRuntimeVerificationPolicy(sessionId),
      limit,
    }),
  }
}

function normalizeString(value: unknown): string | null {
  return typeof value === 'string' && value.trim()
    ? value.trim()
    : null
}

function normalizeLimit(value: unknown): number {
  return Math.max(1, Math.min(40, typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : 12))
}
