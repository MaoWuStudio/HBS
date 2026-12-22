// SPDX-License-Identifier: Apache-2.0
import type { HbsConnectionCapability } from './connections.js'
import type { HbsRunVerification } from './automations.js'
import type { HbsEditableDraft, HbsProposalEdits, HbsProposalBatchItem } from './actionProposals.js'
import type { HbsPluginJson } from './plugin.js'

export type HbsAssistantApprovalMode = 'autonomous' | 'approve_for_me' | 'strict'

export interface HbsAssistantSpecialist {
  approvalMode?: HbsAssistantApprovalMode
  id: string
  name: string
  description: string
  systemPrompt?: string
  enabledSkills?: readonly string[]
  defaultWorkspacePath?: string | null
  voice?: string
  model?: string
  promptPath?: string
  allowedTools?: readonly string[]
  mcpServers?: readonly string[]
  preferredThinkingTier?: 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  icon?: string
  customized?: boolean
}
export type HbsAssistantRoleConfig = Pick<HbsAssistantSpecialist, 'approvalMode' | 'model' | 'preferredThinkingTier' | 'voice' | 'defaultWorkspacePath' | 'allowedTools' | 'enabledSkills' | 'mcpServers'>
export interface HbsAssistantRoutineTemplate {
  id: string
  title: string
  description?: string
  prompt: string
  suggestedTiming?: { kind: 'once' | 'interval' | 'daily'; time?: string; weekdays?: readonly number[]; everyMs?: number }
  specialistId?: string
  watchMode?: boolean
  callOnTrigger?: boolean
}
export interface HbsAssistantProvider {
  id: string
  name: string
  description?: string
  settingsAppId?: string
}
export interface HbsAssistantCard {
  id: string
  title: string
  description?: string
  pillLabel?: string
  action: { type: 'open-app' | 'open-popover'; appId: string; width?: number; height?: number }
}
export interface HbsAssistantExtensions {
  /** Static suggestions only. A contribution receives no messages, state or callbacks. */
  predictionDirections?: readonly { id: string; title: string; directionHint: string; count?: number }[]
  stickers?: readonly { id: string; name: string; path: string }[]
  specialists?: readonly HbsAssistantSpecialist[]
  routineTemplates?: readonly HbsAssistantRoutineTemplate[]
  telephonyProviders?: readonly (HbsAssistantProvider & { mcpServer?: string })[]
  cards?: readonly HbsAssistantCard[]
}
export interface HbsAssistantProfile {
  proactiveResearch?: import('./automations.js').HbsProactiveResearch
  sleepNoticeSeen?: boolean
  onboardingDismissed?: boolean
  dreamPrompt?: string
  conductPrompt?: string
  approvalMode?: HbsAssistantApprovalMode
  ringback?: 'classic' | 'gentle' | 'mute' | 'custom'
  ringtone?: 'chime' | 'classic' | 'mute' | 'custom'
  nickname: string
  avatar: string
  salutation: string
  style: string
  voice: string
  /** Empty uses the same voice as calls. */
  ttsVoice?: string
  executionTarget: 'local' | 'cloud'
  replyHabit?: 'assistant' | 'lively' | 'custom'
  customReplyHabitPrompt?: string
  voiceTaskHabit?: 'multitask' | 'focused'
  voiceReplyMode?: 'off' | 'smart' | 'always'
  defaultWorkspacePath?: string | null
  mcpServers?: string[]
  allowedTools?: string[]
  enabledSkills?: string[]
  defaultModel?: string
  defaultThinkingTier?: HbsAssistantSpecialist['preferredThinkingTier']
  diagnosticsEnabled?: boolean
  activityIdleMinutes: number | null
  activityDefaultMinutes: number
  recentActivityCount: number
  recentMessageCount: number
  historyTokenBudget: number
  autoDreamEnabled: boolean
}
export interface HbsAssistantPendingDecision {
  id: string
  sessionId: string
  contactSessionId: string
  contactName: string
  kind: 'approval' | 'question'
  at: number
}

export interface HbsAssistantThread {
  pendingDecisionCount?: number
  id: string
  sessionId: string
  kind: 'chief' | 'specialist' | 'topic'
  name: string
  avatar: string
  config?: HbsAssistantRoleConfig
  manualUnread?:boolean
  pinned?: boolean
  statusLabel?: string
  signature?: string
  lastMessagePreview: string
  updatedAt: number
  unreadCount: number
  activity?: string
  busy: boolean
}
export type HbsAssistantAttachment =
  | { type: 'image' | 'file'; name: string; mimeType?: string; content: string; leaseId?: undefined }
  | { type: 'image' | 'file'; name?: string; mimeType?: string; leaseId: string; content?: undefined }

export interface HbsAssistantWebSource {
  id: string
  url: string
  title: string
  domain: string
  snippet?: string
  favicon?: string
  openable: boolean
}
export interface HbsAssistantWebCitationSpan {
  startOffset: number
  endOffset: number
  sourceIds: readonly string[]
}
export type HbsAssistantFileReference = { candidate: string } & (
  | { resolved: false }
  | { resolved: true; displayName: string; displayPath: string; mimeType: string; byteLength: number; kind: 'image' | 'video' | 'audio' | 'file'; revision: string }
)
export interface HbsAssistantUiArtifactSummary {
  artifactId: string
  revision: number
  title: string
  summaryText: string
  preferredLayout: 'inline' | 'wide'
  bridgeProtocol?: 'hbs-gen-ui' | 'mcp-apps'
  /** Present when projected from a delegated cross-session report (secretary-report:*). */
  sourceSessionId?: string
  /** True when the report source is an active, non-archived engineering conversation. */
  canJumpToCodingSession?: boolean
}
export interface HbsAssistantResolvedUiArtifact {
  ownerSessionId: string
  ownerMessageId: string
  canJumpToCodingSession: boolean
  artifact: {
    artifactId: string
    revision: number
    bundleDigest: string
    entry: string
    title: string
    summaryText: string
    preferredLayout: 'inline' | 'wide'
    draftSlug?: string
    bridgeProtocol?: 'hbs-gen-ui' | 'mcp-apps'
    mcpApp?: {
      serverId: string
      serverName: string
      toolName: string
      resourceUri: string
      prefersBorder?: boolean
      heightHint?: number
      minFrameHeight?: number
      permissions?: readonly ('camera' | 'microphone' | 'geolocation' | 'clipboard-write')[]
    }
  }
}
export interface HbsAssistantMessage {
  followUp?: { eventId: string; label: string }
  proactiveMeta?: {matterKey:string;sourceId:string;sourceLabel:string;whyYouSeeThis:string;evidence:string[]}
  sources?: readonly HbsAssistantWebSource[]
  citations?: readonly HbsAssistantWebCitationSpan[]
  delegations?: { sessionId: string; specialistId: string; name: string; status: 'running' | 'completed' | 'failed' }[]
  uiArtifacts?: HbsAssistantUiArtifactSummary[]
  senderId?: string
  senderName?: string
  senderAvatar?: string
  mentions?: string[]
  replyHabit?: HbsAssistantProfile['replyHabit']
  id: string
  role: 'user' | 'assistant'
  text: string
  at: number
  attachments?: (Pick<HbsAssistantAttachment, 'type' | 'mimeType'> & { name: string } & { content?: string; size?: number; artifactId?: string; kind?: 'image' | 'video' | 'audio' | 'file'; durationSec?: number; markers?: readonly { timeSec: number; label: string }[]; hasPoster?: boolean })[]
  quote?: { id: string; text: string }
  reactions?: { symbol: string; actor: string }[]
  sticker?: { id: string; name: string }
  voice?: { transcript: string; durationMs: number; played: boolean }
  handoffs?: { sessionId: string; title: string; workspace: string | null }[]
  proposals?: HbsAssistantWorkProposal[]
  tools?: string[]
  call?: { id: string; start: number; endedAt?: number; endedBy?: 'user' | 'assistant' | 'system'; summary?: string; durationMs?: number; missed?: boolean; outcome?: 'completed' | 'cancelled' | 'busy' | 'declined' | 'missed' | 'failed'; direction?: 'incoming' | 'outgoing'  }
}
export type HbsAssistantWorkDecisionMode = 'confirm' | 'autonomous'
export type HbsAssistantEmailDecisionMode = 'read_only' | 'confirm' | 'autonomous'
export type HbsAssistantEmailPreset = 'gmail' | 'outlook' | 'qq' | '163' | 'feishu' | 'exmail_qq' | 'custom'
export interface HbsAssistantGithubAccountPublic {
  enabled: boolean
  hasToken: boolean
  tokenHint: string | null
  apiBaseUrl: string
  accountLogin: string | null
  repos: readonly string[]
  pollIntervalSec: number
  decisionMode: HbsAssistantWorkDecisionMode
  instructions: string
  lastCheckedAt: number | null
  lastError: string | null
}
export interface HbsAssistantEmailAccountPublic {
  id: string
  label: string
  connectionId?:string
  grantedScopes?:string[]
  capabilities?:HbsConnectionCapability[]
  authType: 'oauth2' | 'password'
  enabled: boolean
  hasPassword: boolean
  preset: HbsAssistantEmailPreset
  emailAddress: string
  displayName: string
  username: string
  imapHost: string
  imapPort: number
  imapTls: boolean
  smtpHost: string
  smtpPort: number
  smtpTls: boolean
  pollIntervalSec: number
  decisionMode: HbsAssistantEmailDecisionMode
  allowDirectSend?: boolean
  instructions: string
  idleConnected: boolean
  lastCheckedAt: number | null
  lastError: string | null
}
export type HbsAssistantWorkAccountRequest =
  | { action:'get' | 'save_github' | 'save_email' | 'delete_email' | 'test_github' | 'test_email' | 'sync'; [key:string]:unknown }
  | { action:'resolve_email_provider'; emailAddress:string }
  | { action:'probe_github_cli' }
  | { action:'connect_github_cli'; confirmed:true }
  | { action:'save_github_oauth_client'; clientId:string; clientSecret?:string }
  | { action:'list_github_repos'; page?:number; query?:string }
  | { action:'start_github_oauth'; flow?:'device'|'loopback'; openIn?:'external'|'builtin' }
  | { action:'poll_github_oauth'; deviceFlowId:string }
  | { action:'save_email_oauth_client'; provider:'google'|'microsoft'; clientId:string; clientSecret?:string; tenant?:'common'|'consumers' }
  | { action:'probe_cli'; provider:'github'|'google' }
  | { action:'connect_cli'; provider:'github'|'google'; confirmed:true; accountId?:string }
  | { action:'upgrade_scopes'; provider:'google'|'microsoft'; capabilities: readonly HbsConnectionCapability[]; openIn?:'external'|'builtin'; accountId?:string }
  | { action:'start_email_oauth'; capabilities?: readonly HbsConnectionCapability[]; provider:'google'|'microsoft'; openIn?:'external'|'builtin'; accountId?:string }
  | { action:'cancel_email_oauth'; provider?:'google'|'microsoft'; accountId?:string }
export interface HbsAssistantOAuthClientStatus { configured:boolean; clientIdHint?:string; source:'builtin'|'custom'|'none' }
export type HbsAssistantOAuthResult =
  | { ok:true; flowId:string }
  | { ok:true; login:string }
  | { ok:true; oauthClients:HbsAssistantWorkAccountsSnapshot['oauthClients'] }
  | { deviceFlowId:string; verificationUri:string; userCode:string; intervalSeconds:number }
  | { status:'pending'; intervalSeconds:number }
  | { status:'connected'; ok:true; login:string }
export interface HbsAssistantWorkAccountsSnapshot {
  oauthClients: Record<'google'|'microsoft'|'github', HbsAssistantOAuthClientStatus>
  github: HbsAssistantGithubAccountPublic
  email: HbsAssistantEmailAccountPublic
  emails: readonly HbsAssistantEmailAccountPublic[]
  pendingProposalCount: number
}
export interface HbsAssistantWorkProposal {
  editableDraft?: HbsEditableDraft
  batchItems?: readonly HbsProposalBatchItem[]
  selectedItemIds?: readonly string[]
  requiresScopeUpgrade?: boolean
  id: string
  channel: 'github' | 'email' | `extension:${string}`
  kind: 'email_compose' | 'pr_review' | 'email_triage' | 'extension_action'
  actionLabel?: string
  status: 'pending' | 'confirmed' | 'executed' | 'dismissed' | 'failed'
  decisionMode: HbsAssistantEmailDecisionMode
  title: string
  summary: string
  recommendedAction: 'confirm' | 'merge' | 'approve' | 'close' | 'comment' | 'reply' | 'archive' | 'mark_read'
  outcomeText?: string
  createdAt: number
  resolvedAt?: number
  github?: {
    repo: string
    pullNumber: number
    headSha?: string
    htmlUrl?: string
    mergeMethod?: 'merge' | 'squash' | 'rebase'
    commentBody?: string
  }
  email?: {
    accountId?: string
    accountLabel?: string
    accountEmail?: string
    uid: number | string
    from: string
    replyTo: string
    subject: string
    draftBody?: string
  }
}
export type HbsAssistantExtensionDecision = { editableDraft?: HbsEditableDraft; selectedItemIds?: readonly string[]; type: 'extension-action-resolved'; proposalId: string; decision: 'confirm' | 'dismiss'; payload: HbsPluginJson }
export type HbsAssistantHubEvent = HbsAssistantExtensionDecision | { changed: true } | {
  type: 'stream'
  sessionId: string
  messageId: string
  revision: number
  delta?: string
  reset?: string
  tool?: string
  at: number
} | { type: 'history'; sessionId: string; error?: string } | {
  type: 'ui-artifact-draft'
  sessionId: string
  messageId?: string
  artifactId: string
  revision: number
  title: string
  mode: 'attach_quote' | 'fill_prompt'
  summaryText?: string
  promptText?: string
  label?: string
}
export interface HbsAssistantHistory {
  sessionId: string
  messages: HbsAssistantMessage[]
  revision: number
  hasEarlier: boolean
  before: string | null
}
export interface HbsAssistantBrowserSite {
  companionTabAvailable?: boolean
  id:string; name:string; url:string; loginUrl:string; domain:string; hasSessionCookies:boolean; custom?:boolean
}
export interface HbsAssistantEmailProvider {
  domain:string; imapHost:string;imapPort:number;imapTls:boolean;smtpHost:string;smtpPort:number;smtpTls:boolean
  recommendedAuth:'oauth2'|'app_password'; settingsUrl:string; instructions?:string
}
export interface HbsAssistantLifecycleSessionItem {
  sessionId: string
  title: string
  contactName: string
  contactKind: 'chief' | 'specialist' | 'topic'
  contactSlot: string
  state: 'archived' | 'trashed'
  updatedAt: number
  archivedAt: number | null
  trashedAt: number | null
  messageCount: number
  lastPreview: string
  canRestoreContact: boolean
}
/** Bundled assistant only. Model IDs are opaque choices from the assistant catalogue. */
export type HbsAssistantConversationModelRequest = (
  | { kind: 'default' | 'chief' }
  | { kind: 'specialist' | 'topic'; id: string }
) & {
  change?: { task: 'prediction' | 'compaction'; previous: string; selection: string }
}

export interface HbsAssistantConversationModels {
  ok: true
  rows: Record<'prediction' | 'compaction', {
    /** parent, session, inherit (default auxiliary), or a catalogue ID. */
    selection: string
    effective: string
    parent: string
    localOnly: boolean
  }>
  auxiliary: string
  localModels: readonly string[]
  previews?: readonly { sessionId: string; prediction: string; compaction: string }[]
}

export type HbsAssistantHubRequest =
  | { method: 'conversationModels'; input: HbsAssistantConversationModelRequest }
  | { method: 'followUp'; input: import('./assistantFollowUp.js').HbsFollowUpAction }
  | { method: 'discovery'; input: import('./assistantDiscovery.js').HbsDiscoveryAction }
  | { method: 'intentSuggestions' | 'acknowledgeSleepNotice' }
  | { method: 'dryRunIntent'; input: import('./automations.js').HbsIntentSample }
  | { method: 'routine'; input: { action: 'dry_run';authority?:import('./automations.js').HbsTaskAuthority } & import('./automations.js').HbsIntentSample }
  | { method: 'proactiveFeedback'; input: { action: 'mute_matter' | 'unmute_matter' | 'stop_source' | 'list_muted'; matterKey?: string; sourceId?: string; label?: string } }
  | {method:'browserCompanion';input:import('./browserCompanion.js').HbsBrowserCompanionRequest}
  | {method:'browserSites';input:{action:'list'}|{action:'inspect_import_sources';sourceId?:string}|{action:'open_login'|'clear_site'|'remove_custom';id:string}|{action:'add_custom';url:string;name?:string} }
  | { method: 'listLifecycleSessions'; input?: { filter?: 'all' | 'archived' | 'trashed'; contactKind?: HbsAssistantLifecycleSessionItem['contactKind']; query?: string } }
  | { method: 'restoreLifecycleSession' | 'deleteLifecycleSession'; input: { sessionId: string; cancelMatters?: boolean } }
  | { method: 'emptyLifecycleTrash' }
  | { method: 'restoreContributedSpecialist'; input: { id: string } }
  | { method: 'chapters'; input?: { sessionId?: string } }
  | { method: 'enqueueExtensionEvent'; input: { target?: string; eventKey: string; title: string; payload: HbsPluginJson; wake?: boolean } }
  | { method: 'proposeExtensionAction'; input: { title: string; summary: string; actionLabel: string; payload: HbsPluginJson } }
  | { method: 'searchHistory'; input: { sessionId: string; query?: string; category?: 'all'|'media'|'files'|'stickers'|'voice_calls'|'links'; dateFrom?: number; dateTo?: number; limit?: number; cursor?: string } }
  | { method: 'socialMessage'; input: { sessionId:string; id:string; action:'reaction'|'hide'|'saveSticker'; symbol?:string; index?:number; name?:string } }
  | { method: 'contactAction'; input: { sessionId:string; action:'pin'|'unread'|'remove'|'presence'; enabled?:boolean; statusLabel?:string; signature?:string } }
  | { method: 'deleteSticker'; input:{id:string} }
  | { method: 'setSkill'; input: {id:string;enabled:boolean} }
  | { method: 'callContact'; input: {sessionId?:string} }
  | { method: 'sendSticker'; input: { sessionId: string; id: string; requestId: string } }
  | { method: 'importSticker'; input: { name: string; data: string } }
  | { method: 'media' | 'played' | 'callDetails' | 'readCallLine'; input: { sessionId: string; id: string; index?: number; sticker?: boolean; historyOf?:string; durationMs?: number } }
  | { method: 'resolveFileReferences'; input: { sessionId: string; historyOf?: string; messageId: string; candidates: readonly string[] } }
  | { method: 'actOnFileReference'; input: { sessionId: string; historyOf?: string; messageId: string; candidate: string; revision?: string; action: 'preview' | 'reveal'; startLine?: number; endLine?: number } }
  | { method: 'resolveUiArtifact'; input: { sessionId: string; historyOf?: string; messageId: string; artifactId: string; revision: number } }
  | { method: 'resolveHandoff'; input: { sessionId: string; target: string } }
  | { method: 'listThreads' }
  | { method: 'readMessages'; input: { sessionId: string; before?: string } }
  | { method: 'stopGeneration' | 'markRead'; input: { sessionId: string } }
  | { method: 'sendMessage'; input: { sessionId: string; requestId: string; text: string; predicted?: boolean; quoteId?:string; attachments?: HbsAssistantAttachment[] } }
  | { method: 'generateAvatar'; input: { prompt: string } }
  | { method: 'deleteSpecialist'; input: { id: string } }
  | { method: 'saveTopicConfig'; input: { sessionId: string } & HbsAssistantRoleConfig }
  | { method: 'updateContact'; input: { sessionId: string; name: string; avatar: string } }
  | { method: 'setDevice'; input: { device: 'browser' | 'desktop' | 'tray' | 'diagnostics' | 'autostart'; enabled: boolean } }
  | { method: 'newTopic'; input?: { name: string } }
  | { method: 'skillShortcuts'; input: { sessionId: string } }
  | { method: 'capabilityChoices' | 'settings' | 'snapshot'; input?: {sessionId?: string} }
  | { method: 'activate' | 'newChapter' | 'dream' | 'enableTray' }
  | { method: 'updateProfile'; input: Partial<HbsAssistantProfile> }
  /** Bundled management UI only. Request and run ids are locators, never authority. */
  | { method: 'context'; input: { sessionId: string } & (
      | { action: 'preview' | 'background' | 'activities' }
      | { action: 'activity'; activityId: string }
      | { action: 'checkpoint'; checkpointId: string }
      | { action: 'tool' | 'turn'; messageId: string }
      | { action: 'requests'; messageId?: string; runId?: string; activityId?: string }
      | { action: 'request'; requestId: string; runId?: string }
    ) }
  | { method: 'learning'; input: import('./dream.js').HbsAssistantLearningRequest }
  | { method: 'memory'; input: import('./memory.js').HbsAssistantMemoryRequest }
  | { method: 'saveMemory'; input: { id: string; topic: string; text: string; expectedVersion?: 0; source?: { sessionId:string; messageId:string } } }
  | { method: 'removeActivity' | 'openChapter' | 'openSpecialist' | 'resetSpecialist'; input: { id: string } }
  | { method: 'saveSpecialist'; input: Omit<HbsAssistantSpecialist, 'id' | 'preferredThinkingTier'> & { id?: string; avatarPrompt?: string; preferredThinkingTier?: HbsAssistantSpecialist['preferredThinkingTier'] | null } }
  | { method: 'openBrowser'; input: { sessionId: string; url?: string; target?: 'prefer-builtin' | 'external' } }
  | { method: 'listActivities'; input?: {limit?:number;beforeAt?:number;beforeId?:string} }
  | { method: 'clearActivities'; input:{mode:'read'|'all'} }
  | { method: 'routine'; input: { action:'runs';id:string;limit?:number;runId?:string } }
  | { method: 'routine'; input: { action: 'clear_sign_in'; id: string; runNow?: boolean } }
  | { method: 'routine'; input: { action: 'list' | 'create' | 'preflight' | 'update' | 'pause' | 'resume' | 'stop' | 'delete' | 'clear_history' | 'run' | 'run_all'; plan?:HbsRoutinePlan; end_at?:string; max_runs?:number; include_start?:boolean; include_end?:boolean; authority?:import('./automations.js').HbsTaskAuthority; [key: string]: unknown } }
  | { method: 'workAccount'; input: HbsAssistantWorkAccountRequest }
  | { method: 'resolveWorkProposal'; input: HbsProposalEdits & { id: string; action: 'confirm' | 'merge' | 'approve' | 'close' | 'comment' | 'reply' | 'archive' | 'mark_read' | 'dismiss'; commentBody?: string; draftBody?: string; mergeMethod?: 'merge' | 'squash' | 'rebase' } }

export interface HbsAssistantHubRoutineSignIn {
  url?: string
  reason: string
  at: number
}
export type HbsGithubActivity = 'pulls' | 'issues' | 'comments' | 'reviews' | 'inline'
export interface HbsRoutinePlan {
  kind:'reminder' | 'agent' | 'github'
  /** Source whose successful observation is required before accepting an agent's result. */
  observation?: 'web' | 'files' | 'screen' | 'history' | 'github' | 'email' | 'calendar' | 'drive'
  startNotice?:string
  finalReport?:boolean
  offline?:'catch_up' | 'skip'
  notify?:'changes' | 'summary'
  github?:{
    connection:'github' | 'public'
    repos:string[]
    visibility:'public' | 'authorized'
    events:HbsGithubActivity[]
    externalOnly:boolean
    exclude:string[]
  }
}
export interface HbsRoutineCoverage {
  repo:string
  event:HbsGithubActivity
  status:'verified_changed' | 'verified_unchanged' | 'partial' | 'unavailable' | 'failed'
  from:number
  through:number
  checkedAt:number
  requests:number
  reason?:string
  retryAt?:number
  failure?:'rate_limit' | 'access' | 'visibility' | 'read'
  changes:{ id:string; at:number; author:string; url:string; membership:'external' | 'unknown' | 'internal' }[]
}
export interface HbsRoutinePreflight {
  /** Local capability check only. Remote access is verified during execution. */
  ready:boolean
  connection?:'github' | 'public'
  retryAt?:number
  tools:string[]
  excluded:{name:string;reason:string}[]
  problems:string[]
}
export interface HbsAssistantRoutineRun extends HbsRunVerification {
  coverage?:HbsRoutineCoverage[]
  trial?:boolean
  through?:number
  scopeVersion?:number
  observations?:{callId:string;tool:string;repo?:string|null;reason?:string|null}[]
  runSession?:string
  planVersion?:number
  missed?:number
  final?:boolean
  id: string
  routineId: string
  scheduledAt: number
  finishedAt: number
  outcome: 'changed' | 'partial' | 'skipped' | 'cancelled' | 'unavailable' | 'reported' | 'unchanged' | 'sign_in_required' | 'missed_call_downgraded' | 'failed' | 'triggered' | 'report_pending'
  summary: string
}
export interface HbsAssistantHubRoutine {
  plan?:HbsRoutinePlan
  planVersion?:number
  stopped?:boolean
  preflight?:HbsRoutinePreflight
  sourceSession?:string
  pendingRuns?:number
  verifiedThrough?:{repo:string;event:HbsGithubActivity;through:number}[]
  authority?: import('./automations.js').HbsTaskAuthority
  lastOutcome?: HbsAssistantRoutineRun['outcome']
  id: string
  title: string
  prompt: string
  status: 'active' | 'paused' | 'delivered'
  revision: number
  nextRunAt: number
  checkedAt: number | null
  baselineObservation: string | null
  watchMode: boolean
  callOnTrigger: boolean
  urgent: boolean
  specialistId?: string | null
  timing?: {
    kind: 'once' | 'daily' | 'interval'
    at: number
    everyMs?: number
    endAt?:number
    maxRuns?:number
    includeStart?:boolean
    includeEnd?:boolean
    daily?: { time: string; timeZone: string; weekdays?: readonly number[] }
  }
  signInRequired?: HbsAssistantHubRoutineSignIn | null
  lastError?: string
}
export interface HbsAssistantHubSnapshot {
  proactiveResearch: import('./automations.js').HbsProactiveResearch
  sleepNoticePending: boolean
  defaultDreamPrompt: string
  dreamPrompt: string
  defaultConductPrompt: string
  conductPrompt: string
  autostart: boolean
  activitiesTotal: number
  pendingDecisions?: readonly HbsAssistantPendingDecision[]
  defaultModel?: string
  dream?: { lastAt: number; rounds: number; running: boolean; history: { at: number; added: number; updated: number; removed: number; error?: string }[] }
  shortcuts?: readonly { name: string; command: string }[]
  skills?: readonly { id: string; name: string; scope: string; description: string; category: 'office' | 'writing' | 'custom' }[]
  toolGroups?: { name:string; description?:string; tools:{id:string;name:string;description:string}[] }[]
  workspaces: readonly { id: string; name: string; path: string; isBuiltinDefault?: boolean }[]
  resolvedDefaultWorkspacePath: string
  chiefTools?: string[]
  tools?: readonly string[]
  mcpServers?: readonly { id: string; name: string }[]
  stickers?: readonly { id: string; name: string; tags?: string; caption?: string; animated?: boolean }[]
  appDefaultModel?: string
  models: readonly { id: string; modelId: string; name: string; channel: string; provider: string; supportedTiers: readonly string[] }[]
  voices: readonly { id: string; name: string }[]
  profile: HbsAssistantProfile
  chapters: readonly { id: string; title: string; updatedAt: number }[]
  memory: readonly import('./memory.js').HbsMemoryItem[]
  specialists: readonly HbsAssistantSpecialist[]
  routines: readonly HbsAssistantHubRoutine[]
  workAccounts?: HbsAssistantWorkAccountsSnapshot
  activities: readonly (HbsRunVerification & { id: string; runId?:string; routineId?:string; kind: string; title: string; text: string; at: number; unread: boolean })[]
  contributions: readonly (HbsAssistantExtensions & { installationId: string; packageId: string })[]
  browserSessionIds?: readonly string[]
  device: string
  browser: boolean
  desktop: boolean
  tray: boolean
  lastActive: number | null
}
export interface HbsAssistantHistorySearchPage {
  results: (HbsAssistantMessage & { sessionId: string })[]
  cursor: string | null
}
export type HbsAssistantHubResponse = import('./browserCompanion.js').HbsBrowserCompanionState | import('./automations.js').HbsIntentPreview | {items:import('./automations.js').HbsIntentSuggestion[]} | {items:{matterKey:string;label:string;sourceId:string}[]} | import('./browser.js').HbsBrowserMethods['inspectImportSources']['output'] | {items:HbsAssistantBrowserSite[]} | HbsAssistantEmailProvider | {available:boolean;loggedIn:boolean;login?:string;host?:string}
  | HbsAssistantConversationModels | import('./assistantFollowUp.js').HbsFollowUpSnapshot | import('./assistantDiscovery.js').HbsDiscoverySnapshot
  | HbsAssistantOAuthResult | {items:string[];nextPage:number|null}
  | { items: HbsAssistantHubSnapshot['activities']; next:{beforeAt:number;beforeId:string}|null } | { items:HbsAssistantRoutineRun[] } | { items: HbsAssistantLifecycleSessionItem[] } | readonly HbsAssistantFileReference[] | HbsAssistantFileReference | HbsAssistantResolvedUiArtifact | HbsAssistantHistorySearchPage | {id:string;author?:string} | HbsAssistantHubSnapshot | HbsAssistantWorkAccountsSnapshot | HbsAssistantWorkProposal | HbsAssistantHubRoutine | HbsAssistantHubRoutine[] | { ok: true; count: number; routines: HbsAssistantHubRoutine[] } | { ok: true; [key: string]: unknown } | { tabId: string; url: string | null } | { deleted: true; id: string }
  | { sessionId: string; voice?: string } | { started: boolean } | string | {id:string;name:string} | { transcript:{role:'user'|'assistant';text:string}[]; audio?:{url:string} | {mimeType:string;bytes:Uint8Array} | null } | {url:string;name:string;mimeType:string;byteLength?:number;startLine?:number;endLine?:number;posterUrl?:string;storedFile?:{id:string;byteLength:number;sha256:string}} | {external:string} | Pick<HbsAssistantHubSnapshot,'skills'|'tools'|'mcpServers'|'toolGroups'|'workspaces'|'resolvedDefaultWorkspacePath'> | Pick<HbsAssistantHubSnapshot,'profile'|'autostart'|'browser'|'desktop'|'tray'|'dreamPrompt'|'defaultDreamPrompt'|'conductPrompt'|'defaultConductPrompt'|'chiefTools'|'toolGroups'|'models'|'voices'|'workspaces'|'resolvedDefaultWorkspacePath'> | HbsAssistantHubSnapshot['chapters'] | HbsAssistantThread[] | HbsAssistantHistory | { avatar: string } | { requestId: string } | null
