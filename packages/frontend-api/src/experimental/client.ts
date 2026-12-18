// SPDX-License-Identifier: Apache-2.0
/**
 * Candidate public contract between HBS Runtime and the React frontend
 * selected for a build.
 *
 * This surface is intentionally small while the default HBS frontend and an
 * independent consumer validate each domain. Internal Store, IPC, preload and
 * Provider shapes must not leak through these types.
 */

export type HbsConnectionStatus = 'connected' | 'disconnected' | 'connecting'

export type HbsHostBridgeStatus =
  | 'unknown'
  | 'starting'
  | 'ready'
  | 'not_found'
  | 'error'

export interface HbsConnectionView {
  readonly status: HbsConnectionStatus
  readonly reconnectAttempt: number
  readonly hostStatus: HbsHostBridgeStatus
  readonly canRestartHost: boolean
}

export type HbsFrontendErrorCode =
  | 'invalid_input'
  | 'not_ready'
  | 'not_found'
  | 'cancelled'
  | 'unavailable'
  | 'unknown'

export interface HbsFrontendError {
  readonly code: HbsFrontendErrorCode
  readonly message: string
  readonly retryable: boolean
}

export type HbsFrontendResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: HbsFrontendError }>

export interface HbsWorkspaceView {
  readonly id: string
  readonly name: string
  readonly path: string
  /** Unknown future workspace kinds are projected as `other` in contract v1. */
  readonly kind: 'main' | 'worktree' | 'other'
  readonly availability: 'available' | 'unavailable'
  readonly unavailableReason?: 'path_unavailable' | 'unknown'
  readonly git?: Readonly<{
    readonly branch?: string
    readonly changedFiles?: number
    readonly stagedFiles?: number
    readonly ahead?: number
    readonly behind?: number
  }>
}

export type HbsWorkspaceRegistrationOutcome =
  | Readonly<{
      readonly status: 'cancelled'
    }>
  | Readonly<{
      readonly status: 'registered'
      readonly workspace: HbsWorkspaceView
    }>

export interface HbsWorkspacesView {
  readonly activeWorkspaceId: string | null
  readonly items: readonly HbsWorkspaceView[]
}

export interface HbsSessionView {
  /** Opaque identifier. Frontends must not parse meaning from it. */
  readonly id: string
  /** User-facing and not guaranteed to be unique. */
  readonly title: string
  /** Finite positive Unix epoch milliseconds, or null when unavailable. */
  readonly createdAt: number | null
  /** Finite positive Unix epoch milliseconds, or null when unavailable. */
  readonly lastActivityAt: number | null
  readonly messageCount: number
  readonly archived: boolean
}

export interface HbsSessionsView {
  readonly activeSessionId: string | null
  /** Array order is not part of the compatibility contract. */
  readonly items: readonly HbsSessionView[]
}

export interface HbsProviderActivityView {
  readonly id: string
  readonly tool: string
  readonly provider: string
  readonly protocol: string
  readonly status: 'running' | 'waiting_for_continuation' | 'completed' | 'failed' | 'incomplete' | 'cancelled'
  readonly declared: boolean
  readonly action?: string
  readonly query?: string
  readonly sources?: readonly Readonly<{ url: string; title: string }>[]
}

export interface HbsMessageView {
  /** Opaque identifier. Frontends must not parse ordering or ownership from it. */
  readonly id: string
  readonly role: 'user' | 'assistant' | 'system'
  /**
   * Untrusted Markdown/plain-text fallback. It may be empty and is not a
   * lossless representation of attachments, tools or structured message UI.
   */
  readonly text: string
  /** Finite positive Unix epoch milliseconds, or null when unavailable. */
  readonly createdAt: number | null
  readonly status: 'in_progress' | 'settled'
  /** Settled messages can have an incomplete outcome; settled is a lifecycle state. */
  readonly outcome?: Readonly<{ status: 'incomplete'; reason: string; message?: string; retryable: boolean }>
  /** Public remote execution observations; never Host tool calls or opaque provider state. */
  readonly providerActivities?: readonly HbsProviderActivityView[]
  /** Display-only untrusted text; never parse it as a stable error code. */
  readonly error?: Readonly<{
    readonly message: string
  }>
}

export interface HbsConversationView {
  readonly sessionId: string | null
  /**
   * Current materialized message window in display order. Render this array
   * as-is; timestamps and IDs are not ordering keys.
   */
  readonly items: readonly HbsMessageView[]
  readonly activity: 'idle' | 'in_progress'
}

export interface HbsConversationHistoryView {
  /** Public active conversation whose materialized window this state describes. */
  readonly sessionId: string | null
  /** True when HBS can materialize an earlier page for the active conversation. */
  readonly hasEarlier: boolean
  /** True while HBS is reading and merging an earlier authoritative page. */
  readonly loadingEarlier: boolean
}

export type HbsConversationSendTarget =
  | Readonly<{
      kind: 'session'
      sessionId: string
    }>
  | Readonly<{
      kind: 'new'
    }>

export interface HbsConversationSendInput {
  readonly target: HbsConversationSendTarget
  readonly text: string
}

export interface HbsConversationSendReceipt {
  /** Opaque identity of the session that admitted the user message. */
  readonly sessionId: string
  /** Opaque identity of the durably admitted user message. */
  readonly messageId: string
}

/**
 * How HBS reaches a model source: a user-configured API key, a subscription
 * account sign-in, or an endpoint on this machine. It is a presentation
 * category, not a Provider route, credential or endpoint.
 */
export type HbsModelSourceKind = 'api' | 'subscription' | 'local'

export interface HbsModelSourceView {
  /** Opaque grouping identity. Compare it for equality; never parse it. */
  readonly id: string
  /** Untrusted display text. */
  readonly name: string
  /**
   * Absent when HBS cannot classify the source, including kinds introduced
   * after this contract version. Treat absence as unknown.
   */
  readonly kind?: HbsModelSourceKind
}

export interface HbsModelView {
  readonly favorite?: boolean
  /** Opaque selection handle. It is not a Provider model identifier. */
  readonly id: string
  /** Untrusted primary display text. */
  readonly name: string
  /** Optional untrusted secondary display/search text. */
  readonly description?: string
  readonly source: HbsModelSourceView
}

export interface HbsModelsView {
  /** Null when the internal selection is not present in the public catalog. */
  readonly selectedModelId: string | null
  /** Current selectable Chat models. Array order is display order only. */
  readonly items: readonly HbsModelView[]
}

export interface HbsAppWindowView {
  /** False until the Host reports a maximized window. */
  readonly isMaximized: boolean
  /** Whether this frontend is running with the HBS desktop window controls. */
  readonly controlsAvailable: boolean
}

export interface HbsReadable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface HbsConnectionResource extends HbsReadable<HbsConnectionView> {
  /** Best-effort intent. Implementations must not throw synchronously. */
  reconnect(): void
  restartHost(): Promise<HbsFrontendResult<void>>
}

export interface HbsClarificationOptionView {
  /** Opaque within the containing question. */
  readonly id: string
  readonly label: string
  readonly description?: string
}

export interface HbsClarificationQuestionView {
  /** Opaque within the containing clarification. */
  readonly id: string
  readonly title: string
  readonly prompt: string
  readonly selection: 'single' | 'multiple'
  readonly options: readonly HbsClarificationOptionView[]
  /** Present only when the user may provide an additional free-text answer. */
  readonly customAnswer?: true
}

export interface HbsClarificationView {
  readonly async?: boolean
  /** Opaque request identity. Return it unchanged to submit/skip. */
  readonly id: string
  /** Opaque session identity used only for equality and navigation. */
  readonly sessionId: string
  readonly questions: readonly HbsClarificationQuestionView[]
}

export interface HbsClarificationsView {
  readonly pending?: readonly HbsClarificationView[]
  /** The oldest unresolved clarification for the active public session. */
  readonly current: HbsClarificationView | null
}

export interface HbsClarificationAnswerInput {
  readonly questionId: string
  readonly optionIds: readonly string[]
  readonly customText?: string
}

/**
 * Optional contract-v1 capability for structured, non-authorizing questions.
 * It is intentionally separate from permission and tool approvals.
 */
export interface HbsClarificationsCapabilityV1 extends HbsReadable<HbsClarificationsView> {
  submit(input: Readonly<{
    clarificationId: string
    answers: readonly HbsClarificationAnswerInput[]
  }>): Promise<HbsFrontendResult<void>>
  skip(input: Readonly<{
    clarificationId: string
  }>): Promise<HbsFrontendResult<void>>
}

export type HbsApprovalPhase = 'awaiting' | 'applying'

/**
 * A bounded presentation hint, not an authorization or internal request kind.
 * Future approval kinds that do not fit these hints are projected as `other`.
 */
export type HbsApprovalAppearanceHint =
  | 'command'
  | 'permissions'
  | 'external_tool'
  | 'network'
  | 'other'

export type HbsApprovalTextFormat = 'text' | 'code'

export interface HbsApprovalSubjectView {
  readonly label: string
  /** Untrusted display text. Never execute or parse it as authority. */
  readonly text: string
  readonly format: HbsApprovalTextFormat
}

export interface HbsApprovalDetailView {
  /** Opaque within the containing approval and suitable only as a render key. */
  readonly id: string
  readonly label: string
  /** Untrusted display text. It is not a reusable command, path or identifier. */
  readonly text: string
  readonly format: HbsApprovalTextFormat
}

export interface HbsApprovalChecklistItemView {
  /** Opaque within the containing approval. */
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly selectedByDefault: boolean
}

export interface HbsApprovalChecklistView {
  readonly minimumSelected: number
  readonly maximumSelected: number
  readonly items: readonly HbsApprovalChecklistItemView[]
}

export interface HbsApprovalChoiceView {
  /** Opaque within the containing approval. Return it unchanged to choose. */
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly tone: 'primary' | 'neutral' | 'danger'
  readonly selection: 'none' | 'optional' | 'required'
}

/**
 * Core-owned presentation of one authority-changing decision. Choice and
 * checklist identities deliberately replace internal request/decision values.
 */
export interface HbsApprovalView {
  /** Opaque request identity. Return it unchanged to choose. */
  readonly id: string
  /** Opaque public session identity used only for equality and navigation. */
  readonly sessionId: string
  readonly phase: HbsApprovalPhase
  readonly appearanceHint: HbsApprovalAppearanceHint
  readonly title: string
  readonly description: string
  readonly subject: HbsApprovalSubjectView
  readonly details: readonly HbsApprovalDetailView[]
  readonly warnings: readonly string[]
  readonly checklist?: HbsApprovalChecklistView
  readonly choices: readonly HbsApprovalChoiceView[]
}

export interface HbsApprovalsView {
  /** The oldest unresolved approval for the active public session. */
  readonly current: HbsApprovalView | null
}

/**
 * Optional contract-v1 capability for authority-changing decisions. Success
 * means the Host accepted the offered choice, not that the tool later ran.
 */
export interface HbsApprovalsCapabilityV1 extends HbsReadable<HbsApprovalsView> {
  choose(input: Readonly<{
    approvalId: string
    choiceId: string
    selectedItemIds?: readonly string[]
  }>): Promise<HbsFrontendResult<void>>
}

/**
 * Optional contract-v1 capability for extending the current materialized
 * conversation window toward earlier messages. HBS owns page size, cursors,
 * durable revisions, ordering and de-duplication.
 */
export interface HbsConversationHistoryCapabilityV1
  extends HbsReadable<HbsConversationHistoryView> {
  /**
   * Loads the next earlier page for the explicitly named active conversation.
   * Success resolves only after both conversation and history snapshots publish
   * the settled result. Calling when no earlier page remains is idempotent.
   */
  loadEarlier(input: Readonly<{
    sessionId: string
  }>): Promise<HbsFrontendResult<void>>
}

/**
 * Optional contract-v1 capability for adding one workspace through the
 * HBS/Host-owned system directory picker. The frontend cannot provide a path.
 */
export interface HbsWorkspaceRegistrationCapabilityV1 {
  /**
   * Opens the system directory picker and, when confirmed, registers the
   * selected directory with HBS. Registration does not activate the workspace.
   * Before a `registered` outcome resolves, the returned workspace is already
   * present in the required `workspaces` resource snapshot.
   */
  pickAndRegister(): Promise<HbsFrontendResult<HbsWorkspaceRegistrationOutcome>>
}

/**
 * Optional resources may be added here without changing the required client
 * shape. Presence means the runtime implements that exact capability version;
 * temporary availability remains part of the resource snapshot/results.
 */
export interface HbsFrontendCapabilitiesV1 {
  readonly documentsV1?: import('./documents.js').HbsDocumentsCapabilityV1
  readonly contextPolicyV1?: import('./contextPolicy.js').HbsContextPolicyCapabilityV1
  readonly clarificationsV1?: HbsClarificationsCapabilityV1
  readonly approvalsV1?: HbsApprovalsCapabilityV1
  readonly conversationHistoryV1?: HbsConversationHistoryCapabilityV1
  readonly workspaceRegistrationV1?: HbsWorkspaceRegistrationCapabilityV1
}

export interface HbsWorkspaceResource extends HbsReadable<HbsWorkspacesView> {
  /**
   * Activates a registered workspace for the current workbench and active chat
   * session. Browser-only workspace selection is not part of this candidate
   * contract yet.
   */
  activate(input: Readonly<{
    workspaceId: string
  }>): Promise<HbsFrontendResult<HbsWorkspaceView>>
}

export interface HbsSessionResource extends HbsReadable<HbsSessionsView> {
  /**
   * Clears the active public session without creating a session or performing
   * frontend routing. It does not stop work owned by the previously active
   * session.
   */
  beginDraft(): Promise<HbsFrontendResult<void>>

  /**
   * Selects a public session, including an archived one. Success means the
   * target is still public and active when this operation finishes. Routing
   * and other frontend effects remain the caller's responsibility.
   */
  activate(input: Readonly<{
    sessionId: string
  }>): Promise<HbsFrontendResult<HbsSessionView>>
}

export interface HbsConversationResource extends HbsReadable<HbsConversationView> {
  /**
   * Admits one user message to an explicitly named session or to a new session.
   * Success identifies the admitted message and does not await an assistant
   * response. Failure means admission was not confirmed; a new target may
   * remain as a reachable empty conversation and is safe to reuse.
   */
  send(
    input: Readonly<HbsConversationSendInput>,
  ): Promise<HbsFrontendResult<HbsConversationSendReceipt>>

  /**
   * Reaches the idempotent stopped state for one explicitly named active
   * session. It never means stop-all and does not promise a particular
   * terminal message shape.
   */
  stop(input: Readonly<{
    sessionId: string
  }>): Promise<HbsFrontendResult<void>>
}

export interface HbsModelResource extends HbsReadable<HbsModelsView> {
  /** Selects one opaque handle from the current public model catalog. */
  select(input: Readonly<{
    modelId: string
  }>): Promise<HbsFrontendResult<HbsModelView>>
}

export interface HbsAppWindowResource extends HbsReadable<HbsAppWindowView> {
  minimize(): Promise<HbsFrontendResult<void>>
  /** Toggles between maximized and restored, matching the HBS desktop window. */
  toggleMaximized(): Promise<HbsFrontendResult<void>>
  /**
   * Dispatches the Host-owned close behavior; it is not necessarily a process
   * quit. This is intentionally fire-and-forget because a quit destroys the
   * calling Renderer before an acknowledgement can reliably settle.
   */
  requestClose(): void
}

export interface HbsFrontendClient {
  /** Version of the required client shape, independent from package semver. */
  readonly contractVersion: 1
  /** Additive, independently versioned resources. Never a generic invoke bag. */
  readonly capabilities: HbsFrontendCapabilitiesV1
  readonly appWindow: HbsAppWindowResource
  readonly connection: HbsConnectionResource
  readonly workspaces: HbsWorkspaceResource
  readonly sessions: HbsSessionResource
  readonly conversation: HbsConversationResource
  readonly models: HbsModelResource
}
