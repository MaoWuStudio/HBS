// SPDX-License-Identifier: MPL-2.0
import type {
  HbsClarificationView,
  HbsConnectionStatus,
  HbsConversationSendInput,
  HbsConversationSendReceipt,
  HbsFrontendClient,
} from '@hongbaoshu/frontend-api/experimental'
import type { LegacyApprovalHostPort } from './legacyApprovalController'
import type { LegacyMessageState } from './legacyConversationProjection'
import type { LegacyModelsProjection } from './legacyModelProjection'

export interface LegacyWorkspaceState {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly branch: string
  /** Adapter input may outlive this public contract's known workspace kinds. */
  readonly kind?: unknown
  readonly workspaceAvailability?: 'available' | 'offline'
  readonly workspaceUnavailableReason?: 'workspace_path_unavailable'
  readonly isGitRepo?: boolean
  readonly changedFiles?: number
  readonly stagedFiles?: number
  readonly ahead?: number
  readonly behind?: number
}

export interface LegacyFrontendState {
  readonly connectionStatus: HbsConnectionStatus
  readonly reconnectAttempt: number
  readonly currentSessionId: string | null
  readonly sessions: readonly LegacySessionState[]
  readonly conversation: LegacyConversationState
  readonly conversationHistory?: LegacyConversationHistoryState
  readonly clarification?: HbsClarificationView | null
  readonly models?: LegacyModelsProjection
  readonly currentWorkspace: LegacyWorkspaceState | null
  readonly workspaces: readonly LegacyWorkspaceState[]
}

export interface LegacySessionState {
  readonly id: string
  readonly title: string
  readonly createdAt: number | null
  readonly lastActivityAt: number | null
  readonly messageCount: number
  readonly archived: boolean
}

export interface LegacyConversationState {
  /** Immutable source identity for adapters that project public DTOs on demand. */
  readonly itemsIdentity?: object
  readonly sessionId: string | null
  /** Preserves array identity while the public message contents are unchanged. */
  readonly items: readonly LegacyMessageState[]
  readonly activity: 'idle' | 'in_progress'
}

export interface LegacyConversationHistoryState {
  readonly sessionId: string | null
  readonly hasEarlier: boolean
  readonly loadingEarlier: boolean
}

export interface LegacyFrontendStateSource {
  getState(): LegacyFrontendState
  subscribe(listener: () => void): () => void
}

export interface LegacyConnectionControl {
  reconnect(): void
}

export interface LegacyFrontendHostPort {
  minimize?: () => Promise<void>
  maximize?: () => Promise<void>
  close?: () => Promise<void>
  isMaximized?: () => Promise<boolean>
  onMaximizedChange?: (listener: (maximized: boolean) => void) => () => void
  onWorkbenchBridgeStatus?: (
    listener: (status: string) => void,
  ) => () => void
  restartWorkbenchBridge?: () => Promise<void>
  selectAndRegisterWorkspace?: () => Promise<unknown>
  stopChat?: (sessionId: string) => Promise<Readonly<{ ok: boolean }>>
  onHbsToolApprovalRequested?: LegacyApprovalHostPort['onHbsToolApprovalRequested']
  onHbsToolApprovalResolved?: LegacyApprovalHostPort['onHbsToolApprovalResolved']
  respondHbsToolApproval?: LegacyApprovalHostPort['respondHbsToolApproval']
}

export interface LegacyWorkspaceControl {
  pickAndRegister?(): Promise<LegacyWorkspaceState | null>
  resolveAvailable(workspace: LegacyWorkspaceState): Promise<LegacyWorkspaceState | null>
  activate(input: Readonly<{
    workspace: LegacyWorkspaceState
  }>): Promise<Readonly<{
    committed: boolean
    workspace: LegacyWorkspaceState | null
  }>>
}

export interface LegacySessionControl {
  beginDraft(): Promise<'started' | 'superseded' | 'unavailable'>
  activate(input: Readonly<{
    sessionId: string
  }>): Promise<'activated' | 'superseded' | 'unavailable'>
}

export type LegacyConversationSendOutcome =
  | Readonly<{
      status: 'admitted'
      receipt: HbsConversationSendReceipt
    }>
  | Readonly<{
      status: 'not_ready' | 'not_found' | 'cancelled' | 'unavailable'
      message: string
      retryable?: boolean
    }>

export interface LegacyConversationControl {
  send(input: HbsConversationSendInput): Promise<LegacyConversationSendOutcome>
  stop(input: Readonly<{
    sessionId: string
  }>): Promise<'stopped' | 'not_active' | 'unavailable'>
}

export type LegacyConversationHistoryLoadOutcome =
  | 'loaded'
  | 'exhausted'
  | 'already_loading'
  | 'busy'
  | 'superseded'
  | 'unavailable'

export interface LegacyConversationHistoryControl {
  loadEarlier(input: Readonly<{
    sessionId: string
  }>): Promise<LegacyConversationHistoryLoadOutcome>
}

export interface LegacyModelControl {
  select(input: Readonly<{
    modelId: string
  }>): Promise<'selected' | 'superseded' | 'unavailable'>
}

export interface LegacyHbsFrontendRuntime {
  readonly client: HbsFrontendClient
  attach(): () => void
}
