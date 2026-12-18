// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { getRuntimeEventLedgerStore } from '../../services/harness/runtime-events/runtime-event-ledger-store'
import type {
  RuntimeEventLedgerDenialListInput,
  RuntimeEventLedgerListInput,
  RuntimeEventLedgerSyncInput,
  RuntimeStorageLineageListInput,
} from '@shared/runtime/runtimeEventLedger'
import type {
  RuntimePublicNpmjsReleaseGovernanceActionInput,
  RuntimePublicNpmjsRevocationOperationActionInput,
  RuntimeRecoveryCardActionInput,
} from '@shared/runtime/runtimeGovernanceActions'
import {
  readRuntimeGovernancePanel,
} from '../../services/harness/runtime-events/runtime-governance-panel'
import type {
  RuntimeGovernancePanelRequest,
} from '@shared/runtime/governance/runtimeGovernancePanelProjection'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from './host-pinned-app-trust'

function readErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function readOptionalObjectPayload<T extends object>(rawPayload: unknown): Partial<T> {
  if (rawPayload === undefined || rawPayload === null) return {}
  if (!isPlainObject(rawPayload)) {
    throw new Error('runtime_event_ledger_payload_invalid')
  }
  return rawPayload as Partial<T>
}

export function registerRuntimeEventLedgerHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
) {
  ipcMain.handle('runtime-event-ledger:list', (event, rawPayload?: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    try {
      const payload = readOptionalObjectPayload<RuntimeEventLedgerListInput>(rawPayload)
      return {
        ok: true,
        ...getRuntimeEventLedgerStore().list(payload as RuntimeEventLedgerListInput),
      }
    } catch (error) {
      return {
        ok: false,
        error: readErrorMessage(error),
        events: [],
        skipped: [],
      }
    }
  })

  ipcMain.handle('runtime-event-ledger:sync-session', (event, rawPayload?: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    try {
      const payload = readOptionalObjectPayload<RuntimeEventLedgerSyncInput>(rawPayload)
      return {
        ok: true,
        ...getRuntimeEventLedgerStore().syncSession({
          sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : '',
          limit: typeof payload.limit === 'number' ? payload.limit : undefined,
          ingestedAt: payload.ingestedAt,
        }),
      }
    } catch (error) {
      return {
        ok: false,
        error: readErrorMessage(error),
        events: [],
        accepted: [],
        denied: [],
        duplicates: [],
        skipped: [],
        draftCount: 0,
      }
    }
  })

  ipcMain.handle('runtime-event-ledger:denials:list', (event, rawPayload?: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    try {
      const payload = readOptionalObjectPayload<RuntimeEventLedgerDenialListInput>(rawPayload)
      return {
        ok: true,
        ...getRuntimeEventLedgerStore().listDenials(payload as RuntimeEventLedgerDenialListInput),
      }
    } catch (error) {
      return {
        ok: false,
        error: readErrorMessage(error),
        denials: [],
        total: 0,
      }
    }
  })

  ipcMain.handle('runtime-event-ledger:storage-lineage:list', (event, rawPayload?: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    try {
      const payload = readOptionalObjectPayload<RuntimeStorageLineageListInput>(rawPayload)
      return {
        ok: true,
        ...getRuntimeEventLedgerStore().listStorageLineage(payload as RuntimeStorageLineageListInput),
      }
    } catch (error) {
      return {
        ok: false,
        error: readErrorMessage(error),
        records: [],
        total: 0,
        sourceEventScanned: 0,
        sourceEventTotal: 0,
        sourceEventLimit: 0,
        sourceEventCapped: false,
        skipped: [],
      }
    }
  })

  ipcMain.handle('runtime-governance-panel:get', (event, rawPayload?: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    try {
      const payload = readOptionalObjectPayload<RuntimeGovernancePanelRequest>(rawPayload)
      return readRuntimeGovernancePanel(payload as RuntimeGovernancePanelRequest)
    } catch (error) {
      const safeRaw = isPlainObject(rawPayload) ? rawPayload : {}
      const fallback = readRuntimeGovernancePanel({
        sessionId: null,
        workspacePath: typeof safeRaw.workspacePath === 'string' ? safeRaw.workspacePath : undefined,
        limit: typeof safeRaw.limit === 'number' ? safeRaw.limit : undefined,
      })
      return {
        ok: false,
        error: readErrorMessage(error),
        projection: fallback.projection,
      }
    }
  })

  ipcMain.handle('runtime-event-ledger:recovery-card:action', (event, rawPayload?: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    try {
      const payload = readOptionalObjectPayload<RuntimeRecoveryCardActionInput>(rawPayload)
      return getRuntimeEventLedgerStore().requestRecoveryCardAction(payload as RuntimeRecoveryCardActionInput)
    } catch (error) {
      return {
        ok: false,
        schemaVersion: '2026-06-05.runtime-recovery-card-action.v0',
        source: 'runtime-recovery-card-action',
        status: 'blocked',
        reasonCode: 'runtime_event_write_denied',
        accepted: [],
        duplicates: [],
        denied: [],
        executed: false,
        mainTreeMutated: false,
        error: readErrorMessage(error),
      }
    }
  })

  ipcMain.handle(
    'runtime-event-ledger:public-npmjs-release-governance:action',
    (event, rawPayload?: unknown) => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      try {
        const payload = readOptionalObjectPayload<RuntimePublicNpmjsReleaseGovernanceActionInput>(rawPayload)
        return getRuntimeEventLedgerStore().requestPublicNpmjsReleaseGovernanceAction(
          payload as RuntimePublicNpmjsReleaseGovernanceActionInput,
        )
      } catch (error) {
        return {
          ok: false,
          schemaVersion: '2026-06-07.runtime-public-npmjs-release-governance-action.v0',
          source: 'runtime-public-npmjs-release-governance-action',
          status: 'blocked',
          reasonCode: 'runtime_event_write_denied',
          accepted: [],
          duplicates: [],
          denied: [],
          executed: false,
          mainTreeMutated: false,
          releasePublished: false,
          npmFamilyUnlocked: false,
          error: readErrorMessage(error),
        }
      }
    },
  )

  ipcMain.handle(
    'runtime-event-ledger:public-npmjs-revocation-operation:action',
    (event, rawPayload?: unknown) => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      try {
        const payload = readOptionalObjectPayload<RuntimePublicNpmjsRevocationOperationActionInput>(rawPayload)
        return getRuntimeEventLedgerStore().requestPublicNpmjsRevocationOperationAction(
          payload as RuntimePublicNpmjsRevocationOperationActionInput,
        )
      } catch (error) {
        return {
          ok: false,
          schemaVersion: '2026-06-07.runtime-public-npmjs-revocation-operation-action.v0',
          source: 'runtime-public-npmjs-revocation-operation-action',
          status: 'blocked',
          reasonCode: 'runtime_event_write_denied',
          accepted: [],
          duplicates: [],
          denied: [],
          executed: false,
          mainTreeMutated: false,
          releasePublished: false,
          npmFamilyUnlocked: false,
          error: readErrorMessage(error),
        }
      }
    },
  )
}
