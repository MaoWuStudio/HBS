// SPDX-License-Identifier: MPL-2.0
import type { ComputerUseToolName } from './computerUseTools'

export const COMPUTER_USE_GET_STATE_CHANNEL = 'computer-use:get-state' as const
export const COMPUTER_USE_PREVIEW_CHANNEL = 'computer-use:preview' as const
export const COMPUTER_USE_CONTROL_CHANNEL = 'computer-use:control' as const
export const COMPUTER_USE_STATE_CHANGED_CHANNEL = 'computer-use:state-changed' as const

export interface DesktopControllerIdentity {
  readonly sessionId: string
  readonly rootSessionId: string
  readonly turnId: string
  readonly callId: string
  readonly taskId?: string
  readonly executionId?: string
  readonly actor: 'main-agent' | 'agent-task'
  readonly label: string
}

export type ComputerUseActionKind =
  | 'observation'
  | 'window_management'
  | 'interaction'
  | 'high_risk'

export interface ComputerUseTargetWindowObservation {
  readonly visibleMonitorId?: string
  readonly pid?: number
  readonly isHostWorkbench?: boolean
  /** A system-selected surface can contain HBS even when no PID is available. */
  readonly sharedDesktop?: boolean
  readonly windowId: string
  readonly title: string
  readonly exeName: string | null
  readonly className: string | null
  readonly elevated: boolean
}

export interface ComputerUseTargetElementObservation {
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly automationId?: string
  readonly value?: string
}

export interface ComputerUseActionEvidence {
  readonly source: 'computer-use-owner-observation'
  readonly toolName: ComputerUseToolName
  readonly action: string
  readonly kind: ComputerUseActionKind
  readonly riskReason: string | null
  readonly targetWindow: ComputerUseTargetWindowObservation | null
  readonly targetElement?: ComputerUseTargetElementObservation | null
}

export interface ComputerUseActionApprovalFailure {
  readonly approvalStatus: 'denied' | 'cancelled' | 'unavailable' | 'timed_out'
  readonly reasonCode: string
  readonly message: string
  readonly executed: false
  readonly targetStarted: false
  readonly retryable: boolean
  readonly reviewerFailure?: unknown
}

export type ComputerUseLeaseStatus = 'idle' | 'running' | 'paused'

export interface ComputerUseStatusSnapshot {
  readonly targetScope?: 'window' | 'desktop'
  readonly queuedControllers?: readonly { readonly rootSessionId: string; readonly label: string }[]
  readonly cameras?: readonly { sessionId: string; names: string[]; active?: string }[]
  readonly callId?: string
  /** Transient owner-bound preview. Never serialize the observed pixels into state. */
  readonly previewId?: string
  readonly revision: number
  readonly supported: boolean
  readonly pluginReady: boolean
  readonly elevated?: boolean
  readonly elevationPersistent?: boolean
  readonly elevationInstalled?: boolean
  readonly elevationSupported?: boolean
  readonly status: ComputerUseLeaseStatus
  readonly sessionId: string | null
  readonly rootSessionId: string | null
  readonly turnId: string | null
  readonly controllerLabel: string | null
  readonly targetWindowId: string | null
  readonly targetWindowTitle: string | null
  readonly activeToolName: ComputerUseToolName | null
  readonly activeStepTitle: string | null
  readonly waitingForInput?: boolean
  readonly scrolling?: boolean
  readonly waitingForScene?: boolean
  readonly stepCount: number
  readonly updatedAt: number
  readonly lastError: string | null
}

export type ComputerUseControlAction =
  | 'pause'
  | 'resume'
  | 'stop'
  | 'revoke-camera'
  | 'request-elevation'
  | 'revoke-elevation'

export interface ComputerUseControlRequest {
  readonly action: ComputerUseControlAction
  readonly sessionId?: string | null
}

export interface ComputerUseControlResult {
  readonly snapshot: ComputerUseStatusSnapshot
  readonly requiresContinuationTurn: boolean
}

export function createIdleComputerUseStatusSnapshot(input?: {
  supported?: boolean
  pluginReady?: boolean
  elevated?: boolean
  elevationPersistent?: boolean
  elevationInstalled?: boolean
  elevationSupported?: boolean
  revision?: number
  updatedAt?: number
}): ComputerUseStatusSnapshot {
  return Object.freeze({
    revision: input?.revision ?? 0,
    supported: input?.supported ?? false,
    pluginReady: input?.pluginReady ?? false,
    elevated: input?.elevated ?? false,
    elevationPersistent: input?.elevationPersistent ?? false,
    elevationInstalled: input?.elevationInstalled ?? false,
    elevationSupported: input?.elevationSupported ?? false,
    status: 'idle' as const,
    sessionId: null,
    rootSessionId: null,
    turnId: null,
    controllerLabel: null,
    targetWindowId: null,
    targetWindowTitle: null,
    activeToolName: null,
    activeStepTitle: null,
    stepCount: 0,
    updatedAt: input?.updatedAt ?? 0,
    lastError: null,
  })
}
