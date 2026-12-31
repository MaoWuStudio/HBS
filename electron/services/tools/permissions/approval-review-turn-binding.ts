// SPDX-License-Identifier: MPL-2.0
import type { ApprovalReviewImage, ApprovalReviewMessageRow } from '../../persistence/database/approval-review-images'
import { allowsKeylessProviderAccess } from '@shared/providers/providerSourceKind'
import { oauthOwner } from '@shared/providers/providerOAuth'
import { projectPromptCacheSettings, promptCacheIdentity } from '../../config/provider-prompt-cache'
import { resolveModelProtocolOverride } from '@shared/providers/openaiProtocol'
import { createHash } from 'node:crypto'
import { isAuthorizedDelegatedAgentMessageMetadata, resolveAgentTaskWork, type AgentTaskWork } from '../../harness/agents/agent-task-authority'

import type { DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import type { ProviderConfig } from '../../ai/types'
import { resolveMainProviderDynamicCredentialOwner } from '../../providers/auth/provider-credential-owner'
import { APPROVAL_REVIEW_RECENT_ENTRIES } from './approval-review-evidence-projection'
import { getApprovalReviewMessageRows, getMessagesByIds } from '../../persistence/database/app-database'
import {
  appendHbsApprovalReviewAssistantEvidence,
  appendHbsApprovalReviewReasoningEvidence,
  appendHbsApprovalReviewToolCallEvidence,
  appendHbsApprovalReviewToolResultEvidence,
  captureHbsApprovalReviewEvidenceLedgerSnapshot,
  readActiveApprovalReviewLedgerIdentity,
  issueHbsApprovalReviewEvidenceLedgerBoundary,
  revalidateHbsApprovalReviewEvidenceLedgerSnapshot,
  revokeHbsApprovalReviewEvidenceLedgerBoundary,
  sealHbsApprovalReviewEvidenceLedgerBoundary,
  type HbsApprovalReviewEvidenceLedgerBoundary,
} from './approval-review-evidence-ledger'

const approvalReviewTurnBindingBrand: unique symbol = Symbol('hbs-approval-review-turn-binding')
const approvalReviewEvidenceBrand: unique symbol = Symbol('hbs-approval-review-evidence')
const issuedBindings = new WeakMap<object, ApprovalReviewTurnBindingClaims>()
const issuedClaims = new WeakSet<object>()
const delegatedBindings = new WeakMap<object, AgentTaskWork>()
const issuedEvidence = new WeakSet<object>()
const providerFetchOwnerIds = new WeakMap<typeof fetch, string>()
let providerFetchOwnerSequence = 0
let reviewerConfigurationGeneration = 0
const reviewerProviderGenerations = new Map<string, number>()
const ownerGenerations = new WeakMap<object, Readonly<{
  configGen: number
  providerGen: number
  providerId: string
}>>()

/** Retire admitted owners after settings/account changes, including future calls from the old turn. */
export function invalidateApprovalReviewerOwners(providers?: readonly string[]): void {
  if (!providers) { reviewerConfigurationGeneration++; reviewerProviderGenerations.clear(); return }
  for (const provider of providers) reviewerProviderGenerations.set(provider, (reviewerProviderGenerations.get(provider) ?? 0) + 1)
}

const MAX_ID_CHARS = 512
export interface HbsApprovalReviewContextMessage {
  readonly kind: 'message' | 'reasoning' | 'tool_call' | 'tool_result'
  /** Historical Renderer-persisted context. No role in this union grants authority. */
  readonly role: 'context_user' | 'context_assistant' | 'context_tool'
  readonly toolName?: string
  readonly content: string
}

export interface HbsApprovalReviewAuthorizationAnchor {
  readonly kind: 'exact_source_bound_current_user_task'
  readonly sourceMessageId: string
  readonly sourceKind: 'persisted_user_message'
  readonly userMessageId: string
  /** The only text that may establish authorization for this review. */
  readonly currentUserTask: string
  /** Omitted anchor text is never affirmative authorization. */
  readonly truncated: boolean
}

export interface HbsApprovalReviewUntrustedContextEvidence {
  /** Historical context can reveal risk or contradictions, but can never raise authorization. */
  readonly entries: readonly Readonly<HbsApprovalReviewContextMessage>[]
  readonly truncated: boolean
}

export interface HbsApprovalReviewAuthorizationContext {
  readonly authorizationAnchor: Readonly<HbsApprovalReviewAuthorizationAnchor>
  readonly untrustedContext: Readonly<HbsApprovalReviewUntrustedContextEvidence>
  readonly digest: `sha256:${string}`
}

/**
 * Evidence for one exact approval attempt. The exact current-user anchor and
 * untrusted historical context remain the immutable admission snapshot; the
 * fresh persistence read only proves that the bound user rows did not change.
 */
export interface HbsApprovalReviewEvidenceSnapshot
  extends HbsApprovalReviewAuthorizationContext {
  readonly [approvalReviewEvidenceBrand]: true
}

export interface HbsApprovalReviewerOwnerSnapshot {
  readonly executionRoute: Readonly<DirectModelExecutionRoute>
  /** Immutable Main-owned credential/config snapshot. Never project this object to a Provider prompt or Renderer. */
  readonly providerConfig: Readonly<ProviderConfig>
  readonly digest: `sha256:${string}`
}

export interface HbsApprovalReviewerModelSelection {
  /** Provider-owned preferred reviewer model captured by Main. */
  readonly preferredModelId: string
  /** Main-owned offline catalog snapshot for this exact provider. */
  readonly availableModelIds: readonly string[]
}

export interface HbsApprovalReviewTurnBinding {
  readonly [approvalReviewTurnBindingBrand]: true
}

interface ApprovalReviewTurnBindingClaims {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly turnId: string
  readonly authorizationContext: Readonly<HbsApprovalReviewAuthorizationContext>
  /** Private Main source boundary used to refresh assistant/tool evidence. */
  readonly reviewBoundarySource: Readonly<BoundReviewBoundarySource>
  /** Opaque Main-only append ledger for evidence produced after admission. */
  readonly evidenceLedgerBoundary: Readonly<HbsApprovalReviewEvidenceLedgerBoundary>
  readonly evidenceLedgerIdentityDigest: `sha256:${string}`
  readonly reviewerOwner: Readonly<HbsApprovalReviewerOwnerSnapshot>
  readonly digest: `sha256:${string}`
}

export type ResolvedHbsApprovalReviewTurnBinding = Readonly<ApprovalReviewTurnBindingClaims>

type ReviewBoundarySource = Readonly<{
  kind: 'persisted_user_message'
  messageId: string
  expectedContent: string
}>

interface BoundUserContextRow {
  readonly images?: readonly Readonly<ApprovalReviewImage>[]
  readonly messageId: string
  readonly timestamp: number
  readonly content: string
  readonly contentDigest: `sha256:${string}`
}

type BoundReviewBoundarySource = Readonly<{
  kind: 'persisted_user_message'
  messageId: string
  expectedContent: string
  expectedTimestamp: number
  authorizationAnchorUserMessageId: string
  authorizationAnchorUserTimestamp: number
  authorizationAnchorUserContentDigest: `sha256:${string}`
  /** Exact historical user rows frozen for TOCTOU only; they never grant authority. */
  boundUserContextRows: readonly Readonly<BoundUserContextRow>[]
}>

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
}

function boundedId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized
    && normalized.length <= MAX_ID_CHARS
    && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : null
}

function hasCredentialSecret(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function providerFetchOwnerId(providerFetch: typeof fetch | undefined): string | null {
  if (!providerFetch) return null
  const existing = providerFetchOwnerIds.get(providerFetch)
  if (existing) return existing
  providerFetchOwnerSequence += 1
  const issued = `provider-fetch-owner:${providerFetchOwnerSequence}`
  providerFetchOwnerIds.set(providerFetch, issued)
  return issued
}

function parsePersistedToolCalls(value: string | undefined): readonly Readonly<{
  name: string
  argumentsText: string
  result?: string
}>[] {
  if (!value) return Object.freeze([])
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return Object.freeze([])
  }
  if (!Array.isArray(parsed)) return Object.freeze([])
  return Object.freeze(parsed.flatMap((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return []
    const record = candidate as Record<string, unknown>
    if (typeof record.name !== 'string' || !record.name.trim() || record.name.length > MAX_ID_CHARS) {
      return []
    }
    let argumentsText: string
    if (typeof record.argumentsJson === 'string') {
      // A Renderer-persisted blank streaming placeholder is not evidence and
      // must not consume the bounded tool window. Exact non-empty JSON such as
      // `{}` remains a legitimate argument payload.
      if (!record.argumentsJson.trim()) return []
      argumentsText = record.argumentsJson
    } else {
      try {
        argumentsText = JSON.stringify(record.arguments ?? {})
      } catch {
        argumentsText = '[unavailable]'
      }
    }
    return [Object.freeze({
      name: record.name.trim(),
      argumentsText,
      ...(typeof record.result === 'string' ? { result: record.result } : {}),
    })]
  }))
}

/** Retain originals once. Prompt selection belongs to the sampling boundary. */
function compactUntrustedContext(
  rows: readonly Readonly<ApprovalReviewMessageRow>[],
  authorizationAnchorUserMessageId: string,
): Readonly<HbsApprovalReviewUntrustedContextEvidence> {
  const entries: Readonly<HbsApprovalReviewContextMessage>[] = []
  let recent = 0
  for (const row of [...rows].reverse()) {
    const rowEntries: Readonly<HbsApprovalReviewContextMessage>[] = []
    if (row.id !== authorizationAnchorUserMessageId && (row.role === 'user' || row.role === 'assistant') && row.content.trim()) {
      rowEntries.push(Object.freeze({ kind: 'message', role: row.role === 'user' ? 'context_user' : 'context_assistant', content: row.content }))
    }
    // Preserve cold raw evidence without parsing the entire historical prefix
    // during turn admission. Persistence uses data properties, never accessors.
    const descriptor = Object.getOwnPropertyDescriptor(row, 'toolCalls')
    const rawCalls: unknown = descriptor && 'value' in descriptor ? descriptor.value : undefined
    if (typeof rawCalls === 'string' && rawCalls.trim()) {
      if (recent >= APPROVAL_REVIEW_RECENT_ENTRIES) rowEntries.push(Object.freeze({ kind: 'tool_result', role: 'context_tool', toolName: 'persisted_tool_calls', content: rawCalls }))
      else for (const call of parsePersistedToolCalls(rawCalls)) {
        rowEntries.push(Object.freeze({ kind: 'tool_call', role: 'context_tool', toolName: call.name, content: JSON.stringify({ name: call.name, arguments: call.argumentsText }) }))
        if (call.result?.trim()) rowEntries.push(Object.freeze({ kind: 'tool_result', role: 'context_tool', toolName: call.name, content: call.result }))
      }
    }
    recent += rowEntries.filter(entry => entry.role !== 'context_user').length
    entries.push(...rowEntries.reverse())
  }
  return Object.freeze({ entries: Object.freeze(entries.reverse()), truncated: false })
}

function compactUntrustedEntries(
  entries: readonly Readonly<HbsApprovalReviewContextMessage>[],
  initiallyTruncated = false,
): Readonly<HbsApprovalReviewUntrustedContextEvidence> {
  return Object.freeze({ entries: Object.freeze([...entries]), truncated: initiallyTruncated })
}

function freezeProviderConfig(input: Readonly<ProviderConfig>): Readonly<ProviderConfig> | null {
  const provider = boundedId(input.provider)
  if (!provider) return null
  const oauthCredentials = input.oauthCredentials
    ? Object.freeze({ ...input.oauthCredentials })
    : undefined
  const providerToolResultBudget = input.providerToolResultBudget
    ? Object.freeze({ ...input.providerToolResultBudget })
    : undefined
  const cache = projectPromptCacheSettings(provider, input, oauthCredentials ? 'oauth' : 'api_key')
  return Object.freeze({
    provider,
    ...(input.keyless && allowsKeylessProviderAccess(provider, undefined, input.baseUrl) ? { keyless: true as const } : {}),
    ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
    ...(input.authToken !== undefined ? { authToken: input.authToken } : {}),
    ...(oauthCredentials ? { oauthCredentials } : {}),
    // Deliberately omit onOauthCredentialsUpdated: approval review may not mutate
    // session/config state and must remain on the admitted credential snapshot.
    ...(input.credentialIdentity !== undefined
      ? { credentialIdentity: input.credentialIdentity }
      : {}),
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(input.requestMode !== undefined ? { requestMode: input.requestMode } : {}),
    ...(input.openaiProtocol !== undefined ? { openaiProtocol: input.openaiProtocol } : {}),
    ...(input.modelProtocols ? { modelProtocols: Object.freeze({ ...input.modelProtocols }) } : {}),
    ...(input.protocolAdapterId ? { protocolAdapterId: input.protocolAdapterId } : {}),
    ...cache,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    ...(providerToolResultBudget ? { providerToolResultBudget } : {}),
    ...(input.contextWindowTokens !== undefined
      ? { contextWindowTokens: input.contextWindowTokens }
      : {}),
    ...(input.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: input.streamIdleTimeoutMs }
      : {}),
    ...(input.store !== undefined
      ? { store: input.store }
      : {}),
    ...(input.finalOutputJsonSchemaCapabilityOverride === undefined ? {} : {
      finalOutputJsonSchemaCapabilityOverride: input.finalOutputJsonSchemaCapabilityOverride,
    }),
    ...(input.visionCapabilityOverride === undefined ? {} : { visionCapabilityOverride: input.visionCapabilityOverride }),
    ...(input.visionMediaTypesOverride === undefined ? {} : { visionMediaTypesOverride: Object.freeze([...input.visionMediaTypesOverride]) }),
    // Main-only exact owner reference. It is never serialized into the prompt;
    // its WeakMap identity participates in the owner digest below.
    ...(input.providerFetch ? { providerFetch: input.providerFetch } : {}),
  })
}

function ownerSnapshot(
  route: Readonly<DirectModelExecutionRoute>,
  rawConfig: Readonly<ProviderConfig>,
  reviewerModelSelection?: Readonly<HbsApprovalReviewerModelSelection>,
): Readonly<HbsApprovalReviewerOwnerSnapshot> | null {
  const mainProviderConfig = freezeProviderConfig(rawConfig)
  const providerId = boundedId(route.providerId)
  const modelId = route.modelId === undefined ? undefined : boundedId(route.modelId)
  if (
    !mainProviderConfig
    || !providerId
    || route.kind !== 'direct_model'
    || route.backendType !== 'native_agent'
    || route.authOwner !== 'host'
    || mainProviderConfig.provider !== providerId
    || (route.modelId !== undefined && !modelId)
    || (modelId !== undefined && mainProviderConfig.model !== modelId)
    || (!mainProviderConfig.apiKey
      && !mainProviderConfig.authToken
      && !mainProviderConfig.oauthCredentials
      && !mainProviderConfig.providerFetch
      && !mainProviderConfig.keyless)
  ) return null
  const preferredReviewerModelId = boundedId(reviewerModelSelection?.preferredModelId)
  // An explicit reviewer choice remains authoritative even when discovery is
  // incomplete. The same Provider/account handles any real model error.
  const reviewerModelId = preferredReviewerModelId ?? modelId
  const executionRoute = Object.freeze({
    kind: 'direct_model' as const,
    backendType: 'native_agent' as const,
    providerId,
    ...(reviewerModelId ? { modelId: reviewerModelId } : {}),
    authOwner: 'host' as const,
  })
  const providerConfig = Object.freeze({
    ...mainProviderConfig,
    ...(reviewerModelId ? { model: reviewerModelId } : {}),
  })
  if (oauthOwner(providerConfig.provider) === 'xai' && providerConfig.providerFetch) {
    const oauthCredentialId = boundedId(providerConfig.oauthCredentials?.credentialId)
    const dynamicCredentialOwner = resolveMainProviderDynamicCredentialOwner(
      providerConfig.providerFetch,
    )
    if (
      !oauthCredentialId
      || providerConfig.credentialIdentity !== `oauth:${oauthCredentialId}`
      || dynamicCredentialOwner?.providerId !== 'xai'
      || dynamicCredentialOwner.credentialId !== oauthCredentialId
    ) return null
  }
  if (providerConfig.provider === 'openai-codex') {
    const oauthCredentials = providerConfig.oauthCredentials
    const oauthCredentialId = boundedId(oauthCredentials?.credentialId)
    if (
      oauthCredentials?.provider !== 'openai-codex'
      || !oauthCredentialId
      || !hasCredentialSecret(oauthCredentials.access)
      || !hasCredentialSecret(oauthCredentials.refresh)
      || !Number.isFinite(oauthCredentials.expires)
      || providerConfig.credentialIdentity !== `oauth:${oauthCredentialId}`
      || (providerConfig.authToken !== undefined
        && providerConfig.authToken !== oauthCredentials.access)
      || providerConfig.providerFetch !== undefined
    ) return null
  }
  const credentialFingerprint = sha256(JSON.stringify({
    ...(providerConfig.keyless ? { keyless: true } : {}),
    apiKey: providerConfig.apiKey ?? null,
    authToken: providerConfig.authToken ?? null,
    oauthCredentialId: providerConfig.oauthCredentials?.credentialId ?? null,
    oauthAccess: providerConfig.oauthCredentials?.access ?? null,
    oauthRefresh: providerConfig.oauthCredentials?.refresh ?? null,
    providerFetchOwnerId: providerFetchOwnerId(providerConfig.providerFetch),
  }))
  const providerGen = reviewerProviderGenerations.get(providerId) ?? 0
  const digest = sha256(JSON.stringify({
    configurationGeneration: [reviewerConfigurationGeneration, providerGen],
    executionRoute,
    provider: providerConfig.provider,
    baseUrl: providerConfig.baseUrl ?? null,
    model: providerConfig.model ?? null,
    requestMode: providerConfig.requestMode ?? 'streaming',
    openaiProtocol: providerConfig.openaiProtocol ?? 'auto',
    ...(() => {
      const override = resolveModelProtocolOverride(providerConfig.modelProtocols, providerConfig.model, providerId)
      return override ? { modelProtocolOverride: override } : {}
    })(),
    ...(providerConfig.protocolAdapterId ? { protocolAdapterId: providerConfig.protocolAdapterId } : {}),
    ...promptCacheIdentity(providerConfig),
    credentialIdentity: providerConfig.credentialIdentity ?? null,
    credentialFingerprint,
    capabilities: {
      finalOutputJsonSchema: providerConfig.finalOutputJsonSchemaCapabilityOverride,
      vision: providerConfig.visionCapabilityOverride,
      visionMediaTypes: providerConfig.visionMediaTypesOverride,
    },
  }))
  const snapshot = Object.freeze({ executionRoute, providerConfig, digest })
  ownerGenerations.set(snapshot, Object.freeze({
    configGen: reviewerConfigurationGeneration,
    providerGen,
    providerId,
  }))
  return snapshot
}

function isReviewerOwnerCurrent(owner: Readonly<HbsApprovalReviewerOwnerSnapshot>): boolean {
  const gens = ownerGenerations.get(owner)
  if (!gens) return ownerSnapshot(owner.executionRoute, owner.providerConfig)?.digest === owner.digest
  if (
    gens.configGen !== reviewerConfigurationGeneration
    || gens.providerGen !== (reviewerProviderGenerations.get(gens.providerId) ?? 0)
  ) {
    return false
  }
  if (oauthOwner(owner.providerConfig.provider) === 'xai' && owner.providerConfig.providerFetch) {
    const oauthCredentialId = boundedId(owner.providerConfig.oauthCredentials?.credentialId)
    const dynamicCredentialOwner = resolveMainProviderDynamicCredentialOwner(owner.providerConfig.providerFetch)
    if (
      !oauthCredentialId
      || owner.providerConfig.credentialIdentity !== `oauth:${oauthCredentialId}`
      || dynamicCredentialOwner?.providerId !== 'xai'
      || dynamicCredentialOwner.credentialId !== oauthCredentialId
    ) return false
  }
  return true
}

function contextFromMessages(
  rows: readonly Readonly<ApprovalReviewMessageRow>[],
  source: ReviewBoundarySource | BoundReviewBoundarySource,
): Readonly<HbsApprovalReviewAuthorizationContext> | null {
  const sourceMessageId = boundedId(source.messageId)
  if (!sourceMessageId) return null
  const matchingIndexes = rows.flatMap((row, index) => (
    row.id === sourceMessageId ? [index] : []
  ))
  if (matchingIndexes.length !== 1) return null
  const sourceIndex = matchingIndexes[0]
  const sourceRow = rows[sourceIndex]
  if (
    sourceRow.sessionId !== rows[0]?.sessionId
    || !Number.isSafeInteger(sourceRow.timestamp)
    || sourceRow.timestamp < 0
    || ('expectedTimestamp' in source && sourceRow.timestamp !== source.expectedTimestamp)
  ) return null
  if (sourceRow.role !== 'user' || sourceRow.content !== source.expectedContent) return null

  const evidenceRows = rows.slice(0, sourceIndex + 1)
  const currentUserRow = [...rows.slice(0, sourceIndex + 1)]
    .reverse()
    .find((row) => row.role === 'user')
  const authorizationAnchorUserMessageId = boundedId(currentUserRow?.id)
  if (!currentUserRow || !authorizationAnchorUserMessageId) return null
  if (
    'authorizationAnchorUserMessageId' in source
    && (
      currentUserRow.id !== source.authorizationAnchorUserMessageId
      || currentUserRow.timestamp !== source.authorizationAnchorUserTimestamp
      || sha256(currentUserRow.content) !== source.authorizationAnchorUserContentDigest
    )
  ) return null
  const compact = compactUntrustedContext(evidenceRows, authorizationAnchorUserMessageId)
  const semantic = {
    authorizationAnchor: Object.freeze({
      kind: 'exact_source_bound_current_user_task' as const,
      sourceMessageId,
      sourceKind: source.kind,
      userMessageId: authorizationAnchorUserMessageId,
      currentUserTask: currentUserRow.content,
      truncated: false,
    }),
    untrustedContext: Object.freeze({
      entries: compact.entries,
      truncated: compact.truncated,
    }),
  } as const
  return Object.freeze({
    ...semantic,
    digest: sha256(JSON.stringify(semantic)),
  })
}

function freezeUserContextRows(
  rows: readonly Readonly<ApprovalReviewMessageRow>[],
): readonly Readonly<BoundUserContextRow>[] | null {
  const seenIds = new Set<string>()
  const evidence: Readonly<BoundUserContextRow>[] = []
  for (const row of rows) {
    if (row.role !== 'user') continue
    const messageId = boundedId(row.id)
    if (
      !messageId
      || seenIds.has(messageId)
      || !Number.isSafeInteger(row.timestamp)
      || row.timestamp < 0
    ) return null
    seenIds.add(messageId)
    evidence.push(Object.freeze({
      ...(row.reviewImages?.length ? { images: Object.freeze(row.reviewImages.map(image => Object.freeze({ ...image }))) } : {}),
      messageId,
      timestamp: row.timestamp,
      content: row.content,
      contentDigest: sha256(row.content),
    }))
  }
  return evidence.length ? Object.freeze(evidence) : null
}

function sameUserContextRows(
  rows: readonly Readonly<ApprovalReviewMessageRow>[],
  expected: readonly Readonly<BoundUserContextRow>[],
): boolean {
  const actualRows = rows.filter((row) => row.role === 'user')
  if (actualRows.length !== expected.length) return false
  return actualRows.every((row, index) => {
    const admitted = expected[index]
    return JSON.stringify(row.reviewImages ?? []) === JSON.stringify(admitted.images ?? [])
      && row.id === admitted.messageId
      && row.timestamp === admitted.timestamp
      && row.content === admitted.content
      && sha256(row.content) === admitted.contentDigest
  })
}

function isPersistedDelegatedAgentMessageRow(
  row: Readonly<ApprovalReviewMessageRow>,
  work: AgentTaskWork | undefined,
  childSessionId: string,
): boolean {
  if (!work || row.role !== 'user' || typeof row.metadata !== 'string' || !row.id.startsWith('agent-message:')) {
    return false
  }
  try {
    const parsed = JSON.parse(row.metadata) as Record<string, unknown>
    const envelope = parsed?.harnessCoreMessageV1
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return false
    return isAuthorizedDelegatedAgentMessageMetadata(
      (envelope as Record<string, unknown>).metadata,
      work,
      childSessionId,
      row.id,
    )
  } catch {
    return false
  }
}

function reviewBoundarySourceMatchesRows(
  rows: readonly Readonly<ApprovalReviewMessageRow>[],
  source: Readonly<BoundReviewBoundarySource>,
  delegatedWork?: AgentTaskWork,
): boolean {
  const matches = rows.filter((row) => row.id === source.messageId)
  if (matches.length !== 1) return false
  const sourceRow = matches[0]
  if (sourceRow.timestamp !== source.expectedTimestamp) return false
  if (sourceRow.role !== 'user' || sourceRow.content !== source.expectedContent) return false
  if (!delegatedWork) return sameUserContextRows(rows, source.boundUserContextRows)
  const sourceIndex = rows.indexOf(sourceRow)
  const filtered = rows.filter((row, index) => (
    index <= sourceIndex || !isPersistedDelegatedAgentMessageRow(row, delegatedWork, sourceRow.sessionId)
  ))
  return sameUserContextRows(filtered, source.boundUserContextRows)
}

function bindReviewBoundarySource(
  rows: readonly Readonly<ApprovalReviewMessageRow>[],
  source: ReviewBoundarySource,
): Readonly<BoundReviewBoundarySource> | null {
  const messageId = boundedId(source.messageId)
  if (!messageId) return null
  const matches = rows.filter((row) => row.id === messageId)
  if (matches.length !== 1) return null
  const row = matches[0]
  if (!Number.isSafeInteger(row.timestamp) || row.timestamp < 0) return null
  const sourceIndex = rows.indexOf(row)
  if (row.role !== 'user' || row.content !== source.expectedContent) return null
  // Admission of an older source after another user Turn would let that old
  // Turn inherit a permission mode selected for a different request.
  if (rows.slice(sourceIndex + 1).some((candidate) => candidate.role === 'user')) return null
  const boundUserContextRows = freezeUserContextRows(
    rows.slice(0, sourceIndex + 1),
  )
  const authorizationAnchorUser = row
  if (
    !boundUserContextRows
    || !authorizationAnchorUser
    || !boundedId(authorizationAnchorUser.id)
    || !Number.isSafeInteger(authorizationAnchorUser.timestamp)
    || authorizationAnchorUser.timestamp < 0
  ) return null
  return Object.freeze({
    kind: source.kind,
    messageId,
    expectedContent: source.expectedContent,
    expectedTimestamp: row.timestamp,
    authorizationAnchorUserMessageId: authorizationAnchorUser.id,
    authorizationAnchorUserTimestamp: authorizationAnchorUser.timestamp,
    authorizationAnchorUserContentDigest: sha256(authorizationAnchorUser.content),
    boundUserContextRows,
  })
}

/** A delegated prompt is model-authored context, never a new user authorization. */
function delegatedAuthorizationContext(work: AgentTaskWork, sessionId: string): Readonly<HbsApprovalReviewAuthorizationContext> | null {
  try {
    const { authorization } = resolveAgentTaskWork(work, sessionId)
    const rows = getApprovalReviewMessageRows(authorization.sessionId)
    if (rows.some(row => row.sessionId !== authorization.sessionId)) return null
    const user = rows.find(row => row.id === authorization.messageId)
    if (!user || user.timestamp !== authorization.timestamp) return null
    return contextFromMessages(rows, { kind: 'persisted_user_message', messageId: authorization.messageId, expectedContent: authorization.content })
  } catch { return null }
}

function isDelegatedWorkBindingCurrent(
  work: AgentTaskWork,
  sessionId: string,
  anchor: Readonly<HbsApprovalReviewAuthorizationAnchor>,
): boolean {
  try {
    const { authorization } = resolveAgentTaskWork(work, sessionId)
    return authorization.messageId === anchor.userMessageId
      && authorization.content === anchor.currentUserTask
  } catch {
    return false
  }
}

/**
 * Captures a reviewer binding from the persistence snapshot and already-
 * resolved Main dispatch owner. Persistence is not a live authorization owner:
 * the exact current-user anchor and historical user context are frozen here and
 * must remain exact on every refresh. Historical rows never grant authority.
 */
export function captureHbsApprovalReviewTurnBinding(input: Readonly<{
  sessionId: unknown
  turnId: unknown
  source: ReviewBoundarySource
  executionRoute: Readonly<DirectModelExecutionRoute>
  providerConfig: Readonly<ProviderConfig>
  reviewerModelSelection?: Readonly<HbsApprovalReviewerModelSelection>
  delegatedWork?: AgentTaskWork
}>): Readonly<HbsApprovalReviewTurnBinding> | null {
  const sessionId = boundedId(input.sessionId)
  const turnId = boundedId(input.turnId)
  const messageId = boundedId(input.source.messageId)
  if (!sessionId || !turnId || !messageId || !ownerSnapshot(input.executionRoute, input.providerConfig, input.reviewerModelSelection)) return null
  let rows: readonly Readonly<ApprovalReviewMessageRow>[]
  try {
    // Before admission the proposed user id may not be durable yet. An exact
    // point read rejects that case without assembling unrelated evidence.
    const [anchor] = getMessagesByIds(sessionId, [messageId], { imageRead: 'text' })
    if (!anchor || anchor.role !== 'user' || anchor.content !== input.source.expectedContent
      || !Number.isSafeInteger(anchor.timestamp) || anchor.timestamp < 0) return null
    rows = getApprovalReviewMessageRows(sessionId)
  } catch {
    return null
  }
  if (!rows.length || rows.some((row) => row.sessionId !== sessionId)) return null
  return issueHbsApprovalReviewTurnBindingFromMainSnapshot({
    sessionId,
    turnId,
    messages: rows,
    source: input.source,
    executionRoute: input.executionRoute,
    providerConfig: input.providerConfig,
    reviewerModelSelection: input.reviewerModelSelection,
    delegatedWork: input.delegatedWork,
  })
}

/** Main-process/test seam. Production chat admission uses the DB-backed capture above. */
export function issueHbsApprovalReviewTurnBindingFromMainSnapshot(input: Readonly<{
  sessionId: unknown
  turnId: unknown
  messages: readonly Readonly<ApprovalReviewMessageRow>[]
  source: ReviewBoundarySource
  executionRoute: Readonly<DirectModelExecutionRoute>
  providerConfig: Readonly<ProviderConfig>
  reviewerModelSelection?: Readonly<HbsApprovalReviewerModelSelection>
  delegatedWork?: AgentTaskWork
}>): Readonly<HbsApprovalReviewTurnBinding> | null {
  const sessionId = boundedId(input.sessionId)
  const turnId = boundedId(input.turnId)
  if (
    !sessionId
    || !turnId
    || !input.messages.length
    || input.messages.some((row) => row.sessionId !== sessionId)
  ) return null
  const reviewBoundarySource = bindReviewBoundarySource(input.messages, input.source)
  const authorizationContext = input.delegatedWork
    ? delegatedAuthorizationContext(input.delegatedWork, sessionId)
    : reviewBoundarySource
    ? contextFromMessages(input.messages, reviewBoundarySource)
    : null
  const reviewerOwner = ownerSnapshot(
    input.executionRoute,
    input.providerConfig,
    input.reviewerModelSelection,
  )
  if (!authorizationContext || !reviewerOwner || !reviewBoundarySource) return null
  const evidenceLedgerBoundary = issueHbsApprovalReviewEvidenceLedgerBoundary({
    sessionId,
    turnId,
    sourceMessageId: reviewBoundarySource.messageId,
    sourceContent: reviewBoundarySource.expectedContent,
  })
  const evidenceLedgerIdentityDigest = readActiveApprovalReviewLedgerIdentity(evidenceLedgerBoundary)
  if (!evidenceLedgerBoundary || !evidenceLedgerIdentityDigest) return null
  const semantic = Object.freeze({
    schemaVersion: 1 as const,
    sessionId,
    turnId,
    authorizationContext,
    reviewBoundarySource,
    evidenceLedgerBoundary,
    evidenceLedgerIdentityDigest,
    reviewerOwner,
  })
  const claims: ApprovalReviewTurnBindingClaims = Object.freeze({
    ...semantic,
    digest: sha256(JSON.stringify({
      schemaVersion: semantic.schemaVersion,
      sessionId,
      turnId,
      authorizationContextDigest: authorizationContext.digest,
      reviewBoundarySource,
      evidenceLedgerIdentityDigest,
      reviewerOwnerDigest: reviewerOwner.digest,
    })),
  })
  const token = Object.freeze(Object.create(null)) as HbsApprovalReviewTurnBinding
  issuedBindings.set(token, claims)
  issuedClaims.add(claims)
  if (input.delegatedWork) delegatedBindings.set(claims, input.delegatedWork)
  return token
}

function issueEvidenceFromRows(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  rows: readonly Readonly<ApprovalReviewMessageRow>[],
): Readonly<HbsApprovalReviewEvidenceSnapshot> | null {
  if (
    !revalidateHbsApprovalReviewTurnBinding(binding, {
      sessionId: binding.sessionId,
      turnId: binding.turnId,
      digest: binding.digest,
    })
    || !rows.length
    || rows.some((row) => row.sessionId !== binding.sessionId)
  ) return null
  const delegatedWork = delegatedBindings.get(binding)
  if (!reviewBoundarySourceMatchesRows(rows, binding.reviewBoundarySource, delegatedWork)) return null
  if (
    delegatedWork
    && delegatedAuthorizationContext(delegatedWork, binding.sessionId)?.digest !== binding.authorizationContext.digest
  ) return null
  const ledgerSnapshot = captureHbsApprovalReviewEvidenceLedgerSnapshot(
    binding.evidenceLedgerBoundary,
  )
  if (
    !ledgerSnapshot
    || ledgerSnapshot.identityDigest !== binding.evidenceLedgerIdentityDigest
    || ledgerSnapshot.sessionId !== binding.sessionId
    || ledgerSnapshot.turnId !== binding.turnId
    || ledgerSnapshot.sourceMessageId !== binding.reviewBoundarySource.messageId
    || ledgerSnapshot.sourceContentDigest !== sha256(binding.reviewBoundarySource.expectedContent)
  ) return null
  // Renderer-writable assistant/tool rows are intentionally ignored. Only
  // evidence appended through the opaque Main ledger is admitted here, and it
  // remains untrusted risk context rather than authorization.
  const mainEntries: readonly Readonly<HbsApprovalReviewContextMessage>[] = ledgerSnapshot.entries
    .map((entry) => Object.freeze({
      kind: entry.kind,
      role: entry.role,
      ...(entry.toolName ? { toolName: entry.toolName } : {}),
      content: entry.content,
    }))
  const compact = compactUntrustedEntries([
    ...binding.authorizationContext.untrustedContext.entries,
    ...binding.reviewBoundarySource.boundUserContextRows.flatMap(row => row.images?.length ? [Object.freeze({
      kind: 'message' as const, role: 'context_user' as const,
      content: 'Images attached to the bound user message ' + JSON.stringify({ messageId: row.messageId,
        images: row.images.map(({ path, name }) => ({ path, name })) }) + '. Inspect with view_image when needed.',
    })] : []),
    ...mainEntries,
  ], binding.authorizationContext.untrustedContext.truncated || ledgerSnapshot.truncated)
  const semantic = {
    authorizationAnchor: binding.authorizationContext.authorizationAnchor,
    untrustedContext: Object.freeze({
      entries: compact.entries,
      truncated: compact.truncated,
    }),
  } as const
  const context = Object.freeze({
    ...semantic,
    digest: sha256(JSON.stringify(semantic)),
  })
  const evidence = Object.freeze({
    [approvalReviewEvidenceBrand]: true as const,
    ...context,
  })
  issuedEvidence.add(evidence)
  return evidence
}

/** Re-reads persistence to prove the exact admitted user boundary is unchanged. */
export function captureHbsApprovalReviewEvidence(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
): Readonly<HbsApprovalReviewEvidenceSnapshot> | null {
  let rows: readonly Readonly<ApprovalReviewMessageRow>[]
  try {
    rows = getApprovalReviewMessageRows(binding.sessionId)
  } catch {
    return null
  }
  return issueEvidenceFromRows(binding, rows)
}

/** Main-process/test seam for deterministic persistence snapshots. */
export function issueHbsApprovalReviewEvidenceFromMainSnapshot(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  rows: readonly Readonly<ApprovalReviewMessageRow>[],
): Readonly<HbsApprovalReviewEvidenceSnapshot> | null {
  return issueEvidenceFromRows(binding, rows)
}

export function isIssuedHbsApprovalReviewEvidence(
  value: unknown,
): value is Readonly<HbsApprovalReviewEvidenceSnapshot> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedEvidence.has(value as object)
}

/** Final TOCTOU check before converting a review decision into a Grant. */
export function revalidateHbsApprovalReviewEvidence(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  evidence: unknown,
): boolean {
  if (!isIssuedHbsApprovalReviewEvidence(evidence)) return false
  const ledgerSnapshot = captureHbsApprovalReviewEvidenceLedgerSnapshot(
    binding.evidenceLedgerBoundary,
  )
  if (!ledgerSnapshot) return false
  const refreshed = captureHbsApprovalReviewEvidence(binding)
  return refreshed?.digest === evidence.digest
    && revalidateHbsApprovalReviewEvidenceLedgerSnapshot(
      binding.evidenceLedgerBoundary,
      ledgerSnapshot,
    )
}

export function revalidateHbsApprovalReviewEvidenceFromMainSnapshot(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  evidence: unknown,
  rows: readonly Readonly<ApprovalReviewMessageRow>[],
): boolean {
  if (!isIssuedHbsApprovalReviewEvidence(evidence)) return false
  const ledgerSnapshot = captureHbsApprovalReviewEvidenceLedgerSnapshot(
    binding.evidenceLedgerBoundary,
  )
  if (!ledgerSnapshot) return false
  const refreshed = issueEvidenceFromRows(binding, rows)
  return refreshed?.digest === evidence.digest
    && revalidateHbsApprovalReviewEvidenceLedgerSnapshot(
      binding.evidenceLedgerBoundary,
      ledgerSnapshot,
    )
}

function activeResolvedBinding(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
): boolean {
  return revalidateHbsApprovalReviewTurnBinding(binding, {
    sessionId: binding.sessionId,
    turnId: binding.turnId,
    digest: binding.digest,
  })
}

export function appendHbsApprovalReviewMainAssistantEvidence(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  content: unknown,
): boolean {
  return activeResolvedBinding(binding)
    && appendHbsApprovalReviewAssistantEvidence(binding.evidenceLedgerBoundary, content)
}

export function appendHbsApprovalReviewMainReasoningEvidence(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  content: unknown,
): boolean {
  return activeResolvedBinding(binding)
    && appendHbsApprovalReviewReasoningEvidence(binding.evidenceLedgerBoundary, content)
}

export function appendHbsApprovalReviewMainToolCallEvidence(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  input: Readonly<{ callId: unknown; toolName: unknown; argumentsJson: unknown }>,
): boolean {
  return activeResolvedBinding(binding)
    && appendHbsApprovalReviewToolCallEvidence(binding.evidenceLedgerBoundary, input)
}

export function appendHbsApprovalReviewMainToolResultEvidence(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  input: Readonly<{ callId: unknown; toolName: unknown; resultJson: unknown }>,
): boolean {
  return activeResolvedBinding(binding)
    && appendHbsApprovalReviewToolResultEvidence(binding.evidenceLedgerBoundary, input)
}

export function sealHbsApprovalReviewMainEvidence(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
): boolean {
  return sealHbsApprovalReviewEvidenceLedgerBoundary(binding.evidenceLedgerBoundary)
}

export function revokeHbsApprovalReviewMainEvidence(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
): boolean {
  return revokeHbsApprovalReviewEvidenceLedgerBoundary(binding.evidenceLedgerBoundary)
}

export function resolveHbsApprovalReviewTurnBinding(
  value: unknown,
  expected: Readonly<{ sessionId: string; turnId: string; digest?: string }>,
): Readonly<ResolvedHbsApprovalReviewTurnBinding> | null {
  if (!value || typeof value !== 'object') return null
  const claims = issuedBindings.get(value)
  if (
    !claims
    || claims.sessionId !== expected.sessionId
    || claims.turnId !== expected.turnId
    || (expected.digest !== undefined && claims.digest !== expected.digest)
  ) return null
  return claims
}

export function revalidateHbsApprovalReviewTurnBinding(
  value: unknown,
  expected: Readonly<{ sessionId: string; turnId: string; digest?: string }>,
): value is Readonly<ResolvedHbsApprovalReviewTurnBinding> {
  if (!value || typeof value !== 'object') return false
  const claims = value as ResolvedHbsApprovalReviewTurnBinding
  return issuedClaims.has(claims)
    && (!delegatedBindings.has(claims)
      || isDelegatedWorkBindingCurrent(
        delegatedBindings.get(claims)!,
        expected.sessionId,
        claims.authorizationContext.authorizationAnchor,
      ))
    && claims.sessionId === expected.sessionId
    && claims.turnId === expected.turnId
    && (expected.digest === undefined || claims.digest === expected.digest)
    // Issuance owns and deeply freezes this context. The private issuedClaims
    // identity already authenticates it; rehashing its full retained history
    // here makes every filesystem observation cost proportional to chat length.
    && Object.isFrozen(claims.reviewBoundarySource)
    && Object.isFrozen(claims.reviewBoundarySource.boundUserContextRows)
    && claims.reviewBoundarySource.boundUserContextRows.every((entry) => Object.isFrozen(entry))
    && readActiveApprovalReviewLedgerIdentity(claims.evidenceLedgerBoundary) === claims.evidenceLedgerIdentityDigest
    && isReviewerOwnerCurrent(claims.reviewerOwner)
}
