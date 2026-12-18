// SPDX-License-Identifier: MPL-2.0
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { secretaryEffectiveApprovalMode } from '../../secretary/secretary-runtime'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { createHash } from 'node:crypto'

import {
  HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  HBS_BUILT_IN_PERMISSION_PROFILE_IDS,
  HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
  HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
  normalizeHbsCustomPermissionProfileId,
  normalizeHbsNewSessionPermissionModeId,
  type HbsApprovalReviewer,
  type HbsBuiltInPermissionProfileId,
  type HbsDefaultPermissionProfileSelection,
  type HbsNewSessionPermissionModeId,
  type HbsPermissionProfileId,
  type HbsPermissionProfileKind,
  type HbsSessionPermissionProfileChangeFailureCode,
  type HbsSessionPermissionProfileSelection,
  type HbsUserSelectablePermissionProfileId,
} from '@shared/permissions/permissionProfiles'
import { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import { AgentTaskStore, readAgentTaskSessionRelation } from '../../persistence/database/agent-task-store'
import { getDb } from '../../persistence/database/app-database'
import { prepareHarnessSessionMetadataWriteInDatabase } from '../../persistence/database/harness-session-transcript-owner'
import {
  digestMainHbsWorkspaceBinding,
  isIssuedMainHbsWorkspaceBinding,
} from './main-workspace-binding'
import {
  consumeHbsProfileSelectionConfirmation,
  issueHbsProfileSelectionIntent,
  type HbsProfileSelectionIntent,
} from './profile-selection-confirmation'
import {
  HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
  describeHbsTrustedPermissionProfile,
  isIssuedHbsTrustedPermissionProfileCatalogSnapshot,
  type HbsTrustedPermissionProfileCatalogSnapshot,
} from './trusted-permission-profile-catalog'
import { getHbsTrustedPermissionProfileCatalogHostState } from './trusted-permission-profile-catalog-host'

const LEGACY_CONFIRMED_SELECTION_AUTHORITY = 'main-native-dialog-v1' as const
const CONFIRMED_SELECTION_AUTHORITY = 'main-native-dialog-v2' as const
const SHA256 = /^sha256:[a-f0-9]{64}$/
const BUILT_IN_PROFILE_IDS = new Set<HbsBuiltInPermissionProfileId>(
  HBS_BUILT_IN_PERMISSION_PROFILE_IDS,
)

interface StoredSessionPermissionProfileSelectionV1 {
  readonly schemaVersion: 1
  readonly profileId: HbsBuiltInPermissionProfileId
  readonly revision: number
  readonly selectedAt: string
}

interface StoredSessionPermissionProfileSelectionV2 {
  readonly schemaVersion: 2
  readonly profileId: HbsBuiltInPermissionProfileId
  readonly revision: number
  readonly selectedAt: string
  readonly authority: typeof LEGACY_CONFIRMED_SELECTION_AUTHORITY
}

interface StoredSessionPermissionProfileSelectionV3 {
  readonly schemaVersion: 3
  readonly profileId: HbsPermissionProfileId
  readonly profileKind: HbsPermissionProfileKind
  readonly revision: number
  readonly selectedAt: string
  readonly authority: typeof CONFIRMED_SELECTION_AUTHORITY
  readonly profileDigest: `sha256:${string}`
  readonly compilerVersion: string
  readonly workspaceBindingDigest?: `sha256:${string}`
}

interface StoredSessionPermissionProfileSelectionV4 {
  readonly schemaVersion: 4
  readonly profileId: HbsPermissionProfileId
  readonly profileKind: HbsPermissionProfileKind
  readonly approvalReviewer: HbsApprovalReviewer
  readonly revision: number
  readonly selectedAt: string
  readonly authority: typeof CONFIRMED_SELECTION_AUTHORITY
  readonly profileDigest: `sha256:${string}`
  readonly compilerVersion: string
  readonly workspaceBindingDigest?: `sha256:${string}`
}

interface StoredSessionPermissionProfileSelectionV5 {
  readonly schemaVersion: 5
  readonly profileId: HbsPermissionProfileId
  readonly profileKind: HbsPermissionProfileKind
  readonly approvalPolicy: 'untrusted' | 'on-request' | 'never'
  readonly approvalReviewer: HbsApprovalReviewer
  readonly revision: number
  readonly selectedAt: string
  readonly authority: typeof CONFIRMED_SELECTION_AUTHORITY
  readonly profileDigest: `sha256:${string}`
  readonly compilerVersion: string
  readonly workspaceBindingDigest?: `sha256:${string}`
}

interface StoredSessionPermissionProfileSelectionV6 {
  readonly schemaVersion: 6
  readonly profileId: HbsPermissionProfileId
  readonly profileKind: HbsPermissionProfileKind
  readonly approvalPolicy: 'untrusted' | 'on-request' | 'never'
  readonly approvalReviewer: HbsApprovalReviewer
  readonly profileSelectionSource: 'implicit-default' | 'explicit'
  readonly revision: number
  readonly selectedAt: string
  readonly authority: typeof CONFIRMED_SELECTION_AUTHORITY
  readonly profileDigest: `sha256:${string}`
  readonly compilerVersion: string
  readonly workspaceBindingDigest?: `sha256:${string}`
}

type StoredSessionPermissionProfileSelection =
  | StoredSessionPermissionProfileSelectionV1
  | StoredSessionPermissionProfileSelectionV2
  | StoredSessionPermissionProfileSelectionV3
  | StoredSessionPermissionProfileSelectionV4
  | StoredSessionPermissionProfileSelectionV5
  | StoredSessionPermissionProfileSelectionV6

export function projectConfirmedWorkspaceReviewerModeFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): 'request' | 'approve_for_me' | undefined {
  if (!metadata) return undefined
  const stored = decodeStoredSelection(
    metadata[HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY],
  )
  return (stored?.schemaVersion === 4 || stored?.schemaVersion === 5 || stored?.schemaVersion === 6)
    && stored.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE
    && stored.profileKind === 'built-in'
    && ((stored.schemaVersion !== 5 && stored.schemaVersion !== 6)
      || stored.approvalPolicy === 'on-request')
    ? stored.approvalReviewer === 'reviewer' ? 'approve_for_me' : 'request'
    : undefined
}

export type SessionPermissionProfileSelection = HbsSessionPermissionProfileSelection

export interface SessionPermissionProfileCatalogContext {
  readonly catalogSnapshot?: unknown
  readonly workspaceBinding?: unknown
  readonly defaultModeId?: unknown
  readonly defaultProfileId?: unknown
  readonly defaultApprovalPolicy?: unknown
  readonly defaultApprovalReviewer?: unknown
}

export type SessionPermissionProfileSelectionResolution =
  | Readonly<{
      status: 'ready'
      selection: Readonly<SessionPermissionProfileSelection>
    }>
  | Readonly<{
      status: 'unavailable'
      reasonCode:
        | 'hbs_permission_session_id_invalid'
        | 'hbs_permission_session_profile_invalid'
        | 'hbs_permission_profile_catalog_unavailable'
    }>

type DefaultPermissionProfileSelectionResolution =
  | Readonly<{
      status: 'ready'
      selection: Readonly<HbsDefaultPermissionProfileSelection>
    }>
  | Extract<SessionPermissionProfileSelectionResolution, { status: 'unavailable' }>

export type SessionPermissionProfileChangePreparation =
  | Readonly<{
      status: 'unchanged'
      selection: Readonly<SessionPermissionProfileSelection>
    }>
  | Readonly<{
      status: 'prepared'
      intent: Readonly<HbsProfileSelectionIntent>
      selection: Readonly<SessionPermissionProfileSelection>
    }>
  | Readonly<{
      status: 'unavailable'
      reasonCode: HbsSessionPermissionProfileChangeFailureCode
    }>

export type SessionPermissionProfileCommitResult =
  | Readonly<{
      status: 'updated'
      selection: Readonly<SessionPermissionProfileSelection>
    }>
  | Readonly<{
      status: 'unavailable'
      reasonCode: HbsSessionPermissionProfileChangeFailureCode
    }>

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  return keys.length === sortedExpected.length
    && keys.every((key, index) => key === sortedExpected[index])
}

function isBuiltInProfileId(value: unknown): value is HbsBuiltInPermissionProfileId {
  return typeof value === 'string'
    && BUILT_IN_PROFILE_IDS.has(value as HbsBuiltInPermissionProfileId)
}

function normalizeProfileId(value: unknown): HbsPermissionProfileId | undefined {
  return isBuiltInProfileId(value)
    ? value
    : normalizeHbsCustomPermissionProfileId(value) ?? undefined
}

function isApprovalReviewer(value: unknown): value is HbsApprovalReviewer {
  return value === 'user' || value === 'reviewer'
}

function effectiveStoredApprovalReviewer(
  stored: Readonly<StoredSessionPermissionProfileSelection> | undefined,
  profileId: HbsPermissionProfileId,
  approvalPolicy: 'untrusted' | 'on-request' | 'never',
  seededModeId: unknown,
  configuredDefault: unknown,
  legacyDefaultModeId: unknown,
): HbsApprovalReviewer {
  if (stored) {
    return stored.schemaVersion === 4 || stored.schemaVersion === 5 || stored.schemaVersion === 6
      ? stored.approvalReviewer
      : 'user'
  }
  // Creation seeds and legacy safe-mode preferences only choose between the
  // `:workspace` request/reviewer modes; an unstored Full Access default uses
  // its configured reviewer instead of producing an unmapped hybrid mode.
  if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS && approvalPolicy === 'never') {
    return isApprovalReviewer(configuredDefault) ? configuredDefault : 'user'
  }
  // A Main-owned creation seed freezes the review route for that Session. The
  // global legacy mode is only a compatibility default and must not override
  // the independently configured stable approvals_reviewer value.
  if (seededModeId !== undefined) {
    return normalizeHbsNewSessionPermissionModeId(seededModeId) === 'approve_for_me'
      ? 'reviewer'
      : 'user'
  }
  if (isApprovalReviewer(configuredDefault)) return configuredDefault
  if (legacyDefaultModeId !== undefined) {
    return normalizeHbsNewSessionPermissionModeId(legacyDefaultModeId) === 'approve_for_me'
      ? 'reviewer'
      : 'user'
  }
  return 'user'
}

function effectiveStoredApprovalPolicy(
  stored: Readonly<StoredSessionPermissionProfileSelection> | undefined,
  configuredDefault: unknown,
): 'untrusted' | 'on-request' | 'never' | undefined {
  if (stored?.schemaVersion === 5 || stored?.schemaVersion === 6) return stored.approvalPolicy
  if (!stored && (
    configuredDefault === 'untrusted'
    || configuredDefault === 'on-request'
    || configuredDefault === 'never'
  )) return configuredDefault
  if (!stored) return undefined
  return stored.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
    ? 'never'
    : 'on-request'
}

function sessionDefaultModeId(
  metadata: Record<string, unknown>,
): HbsNewSessionPermissionModeId | undefined {
  const seed = metadata[HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY]
  if (!isRecord(seed)
    || seed.schemaVersion !== 1
    || !hasExactKeys(seed, ['schemaVersion', 'modeId'])) return undefined
  return normalizeHbsNewSessionPermissionModeId(seed.modeId)
}

function permissionModeId(
  profileId: HbsPermissionProfileId,
  approvalPolicy: 'untrusted' | 'on-request' | 'never',
  reviewer: HbsApprovalReviewer,
) {
  if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
    && approvalPolicy === 'never') return 'full_access' as const
  if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE
    && (approvalPolicy === 'on-request' || approvalPolicy === 'untrusted')) {
    return reviewer === 'reviewer' ? 'approve_for_me' as const : 'request' as const
  }
  return undefined
}

function sameGranularApprovalPolicy(
  left: HbsSessionPermissionProfileSelection['granularApprovalPolicy'],
  right: HbsSessionPermissionProfileSelection['granularApprovalPolicy'],
): boolean {
  if (!left || !right) return left === right
  return left.granular.sandbox_approval === right.granular.sandbox_approval
    && left.granular.rules === right.granular.rules
    && left.granular.skill_approval === right.granular.skill_approval
    && left.granular.request_permissions === right.granular.request_permissions
    && left.granular.mcp_elicitations === right.granular.mcp_elicitations
}

function normalizeSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && normalized.length <= 256 && !normalized.includes('\0')
    ? normalized
    : undefined
}

function isDigest(value: unknown): value is `sha256:${string}` {
  return typeof value === 'string' && SHA256.test(value)
}

function isValidStoredBase(value: Record<string, unknown>): boolean {
  return normalizeProfileId(value.profileId) !== undefined
    && Number.isSafeInteger(value.revision)
    && Number(value.revision) >= 1
    && typeof value.selectedAt === 'string'
    && Number.isFinite(Date.parse(value.selectedAt))
}

function decodeStoredSelection(value: unknown): StoredSessionPermissionProfileSelection | null {
  if (!isRecord(value) || !isValidStoredBase(value)) return null
  if (
    value.schemaVersion === 1
    && isBuiltInProfileId(value.profileId)
    && hasExactKeys(value, ['schemaVersion', 'profileId', 'revision', 'selectedAt'])
  ) {
    return Object.freeze({
      schemaVersion: 1,
      profileId: value.profileId,
      revision: Number(value.revision),
      selectedAt: value.selectedAt as string,
    })
  }
  if (
    value.schemaVersion === 2
    && isBuiltInProfileId(value.profileId)
    && value.authority === LEGACY_CONFIRMED_SELECTION_AUTHORITY
    && hasExactKeys(value, [
      'schemaVersion',
      'profileId',
      'revision',
      'selectedAt',
      'authority',
    ])
  ) {
    return Object.freeze({
      schemaVersion: 2,
      profileId: value.profileId,
      revision: Number(value.revision),
      selectedAt: value.selectedAt as string,
      authority: LEGACY_CONFIRMED_SELECTION_AUTHORITY,
    })
  }
  const profileId = normalizeProfileId(value.profileId)
  const profileKind: HbsPermissionProfileKind = isBuiltInProfileId(profileId)
    ? 'built-in'
    : 'custom'
  const expectsWorkspaceDigest = profileKind === 'custom'
  const schemaVersion = value.schemaVersion
  const approvalReviewer = schemaVersion === 4 || schemaVersion === 5 || schemaVersion === 6
    ? value.approvalReviewer
    : 'user'
  const approvalPolicy = schemaVersion === 5 || schemaVersion === 6
    ? value.approvalPolicy
    : undefined
  const profileSelectionSource = schemaVersion === 6 ? value.profileSelectionSource : undefined
  if (
    (schemaVersion !== 3 && schemaVersion !== 4 && schemaVersion !== 5 && schemaVersion !== 6)
    || !profileId
    || value.profileKind !== profileKind
    || value.authority !== CONFIRMED_SELECTION_AUTHORITY
    || !isApprovalReviewer(approvalReviewer)
    || (approvalPolicy !== undefined
      && approvalPolicy !== 'untrusted'
      && approvalPolicy !== 'on-request'
      && approvalPolicy !== 'never')
    || (schemaVersion === 6
      && profileSelectionSource !== 'implicit-default'
      && profileSelectionSource !== 'explicit')
    || !isDigest(value.profileDigest)
    || typeof value.compilerVersion !== 'string'
    || !value.compilerVersion
    || value.compilerVersion.length > 256
    || (expectsWorkspaceDigest ? !isDigest(value.workspaceBindingDigest) : value.workspaceBindingDigest !== undefined)
    || !hasExactKeys(value, [
      'schemaVersion',
      'profileId',
      'profileKind',
      ...(schemaVersion === 4 || schemaVersion === 5 || schemaVersion === 6
        ? ['approvalReviewer']
        : []),
      ...(schemaVersion === 5 || schemaVersion === 6 ? ['approvalPolicy'] : []),
      ...(schemaVersion === 6 ? ['profileSelectionSource'] : []),
      'revision',
      'selectedAt',
      'authority',
      'profileDigest',
      'compilerVersion',
      ...(expectsWorkspaceDigest ? ['workspaceBindingDigest'] : []),
    ])
  ) return null
  const base = {
    profileId,
    profileKind,
    revision: Number(value.revision),
    selectedAt: value.selectedAt as string,
    authority: CONFIRMED_SELECTION_AUTHORITY,
    profileDigest: value.profileDigest,
    compilerVersion: value.compilerVersion,
    ...(expectsWorkspaceDigest
      ? { workspaceBindingDigest: value.workspaceBindingDigest as `sha256:${string}` }
      : {}),
  }
  return schemaVersion === 6
    ? Object.freeze({
        schemaVersion: 6,
        approvalPolicy: approvalPolicy!,
        approvalReviewer,
        profileSelectionSource: profileSelectionSource as 'implicit-default' | 'explicit',
        ...base,
      })
    : schemaVersion === 5
    ? Object.freeze({ schemaVersion: 5, approvalPolicy: approvalPolicy!, approvalReviewer, ...base })
    : schemaVersion === 4
    ? Object.freeze({ schemaVersion: 4, approvalReviewer, ...base })
    : Object.freeze({ schemaVersion: 3, ...base })
}

function unavailable(
  reasonCode: Extract<SessionPermissionProfileSelectionResolution, { status: 'unavailable' }>['reasonCode'],
): SessionPermissionProfileSelectionResolution {
  return Object.freeze({ status: 'unavailable', reasonCode })
}

function resolveCatalogSnapshot(
  context: Readonly<SessionPermissionProfileCatalogContext> | undefined,
): Readonly<HbsTrustedPermissionProfileCatalogSnapshot> | undefined {
  const host = context?.catalogSnapshot === undefined
    ? getHbsTrustedPermissionProfileCatalogHostState()
    : undefined
  const snapshot = context?.catalogSnapshot
    ?? (host?.status === 'ready' ? host.snapshot : undefined)
  return isIssuedHbsTrustedPermissionProfileCatalogSnapshot(snapshot) ? snapshot : undefined
}

function currentWorkspaceBindingDigest(
  context: Readonly<SessionPermissionProfileCatalogContext> | undefined,
): `sha256:${string}` | undefined {
  const binding = context?.workspaceBinding
  if (!isIssuedMainHbsWorkspaceBinding(binding)) return undefined
  return digestMainHbsWorkspaceBinding(binding)
}

interface ProfileSelectionProjectionInput {
  readonly sessionId?: string
  readonly stored?: Readonly<StoredSessionPermissionProfileSelection>
  readonly seededModeId?: unknown
  readonly context?: Readonly<SessionPermissionProfileCatalogContext>
}

function projectSelection(
  input: ProfileSelectionProjectionInput & { readonly sessionId: string },
): SessionPermissionProfileSelectionResolution
function projectSelection(input: ProfileSelectionProjectionInput): DefaultPermissionProfileSelectionResolution
function projectSelection(input: ProfileSelectionProjectionInput): DefaultPermissionProfileSelectionResolution {
  const snapshot = resolveCatalogSnapshot(input.context)
  if (!snapshot) return unavailable('hbs_permission_profile_catalog_unavailable')
  const stored = input.stored
  const configuredDefaultProfileId = normalizeProfileId(input.context?.defaultProfileId)
  const configuredCatalogDefaultProfileId = snapshot.source.kind === 'security-root-json'
    ? normalizeProfileId(snapshot.defaultProfileId)
    : undefined
  const requestedProfileId = stored?.profileId ?? configuredDefaultProfileId ?? configuredCatalogDefaultProfileId ?? HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY
  const profileId = requestedProfileId
  const defaultApprovalPolicy = profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
    ? 'never' as const
    : 'on-request' as const
  const approvalPolicyDecision = { policy: effectiveStoredApprovalPolicy(stored, input.context?.defaultApprovalPolicy) ?? defaultApprovalPolicy }
  const granularApprovalPolicy = typeof approvalPolicyDecision.policy === 'object'
    ? approvalPolicyDecision.policy
    : undefined
  const approvalPolicy = typeof approvalPolicyDecision.policy === 'string'
    ? approvalPolicyDecision.policy
    : defaultApprovalPolicy
  const approvalReviewerDecision = { reviewer: effectiveStoredApprovalReviewer(stored, profileId, approvalPolicy, input.seededModeId, input.context?.defaultApprovalReviewer, input.context?.defaultModeId) }
  const approvalReviewer = approvalReviewerDecision.reviewer
  const modeId = granularApprovalPolicy
    ? undefined
    : permissionModeId(profileId, approvalPolicy, approvalReviewer)
  const descriptor = describeHbsTrustedPermissionProfile(snapshot, profileId)
  if (!stored && !descriptor) return unavailable('hbs_permission_profile_catalog_unavailable')
  if (!descriptor) return unavailable('hbs_permission_profile_catalog_unavailable')
  // A trusted catalog/settings update is itself the configuration action.
  // Project the current definition directly instead of adding a second
  // reconfirmation gate that Codex stable does not have.
  const profileKind = descriptor.kind
  const profileDigest = descriptor.profileDigest
  const compilerVersion = descriptor.compilerVersion
  const workspaceBindingDigest = profileKind === 'custom'
    ? currentWorkspaceBindingDigest(input.context)
    : undefined
  return Object.freeze({
    status: 'ready',
    selection: Object.freeze({
      schemaVersion: 1,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      profileId,
      approvalPolicy,
      ...(granularApprovalPolicy ? { granularApprovalPolicy } : {}),
      approvalReviewer,
      ...(modeId ? { modeId } : {}),
      profileKind,
      profileDigest,
      compilerVersion,
      ...(workspaceBindingDigest ? { workspaceBindingDigest } : {}),
      executionStatus: 'ready',
      revision: stored?.revision ?? 0,
      ...(stored?.selectedAt ? { selectedAt: stored.selectedAt } : {}),
      source: stored ? 'session-metadata' : 'default',
      profileSelectionSource: stored?.schemaVersion === 6
        ? stored.profileSelectionSource
        : stored || configuredDefaultProfileId || configuredCatalogDefaultProfileId
        ? 'explicit'
        : 'implicit-default',
    }),
  })
}

function resolveSelectionFromMetadata(
  sessionId: string,
  metadata: Record<string, unknown>,
  context?: Readonly<SessionPermissionProfileCatalogContext>,
  ownerSessionId = sessionId,
): SessionPermissionProfileSelectionResolution {
  if (hasExtensionAgentProfile(metadata)) return projectSelection({ sessionId, context: { ...context, defaultProfileId: HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY, defaultApprovalPolicy: 'on-request', defaultApprovalReviewer: 'user' } })
  if (hasSecretaryProfile(metadata)) {
    const mode = secretaryEffectiveApprovalMode(ownerSessionId)
    return projectSelection({ sessionId, context: {
      ...context, defaultProfileId: mode === 'strict' ? HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE : HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
      defaultApprovalPolicy: mode === 'autonomous' ? 'never' : 'on-request',
      defaultApprovalReviewer: mode === 'approve_for_me' ? 'reviewer' : 'user',
    } })
  }
  const storedValue = metadata[HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]
  if (storedValue === undefined) {
    const seededModeId = sessionDefaultModeId(metadata)
    return projectSelection({
      sessionId,
      ...(seededModeId === undefined ? {} : { seededModeId }),
      context,
    })
  }
  const stored = decodeStoredSelection(storedValue)
  return stored
    ? projectSelection({ sessionId, stored, context })
    : unavailable('hbs_permission_session_profile_invalid')
}

function parseMetadataJson(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined || raw === '') return {}
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function selectionDigest(metadata: Record<string, unknown>): `sha256:${string}` {
  const raw = metadata[HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]
  const stored = raw === undefined ? null : decodeStoredSelection(raw)
  const canonical = stored ?? Object.freeze({
    schemaVersion: 0,
    profileId: HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
    revision: 0,
  })
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')}`
}

/** Uses the same defaults as session creation without looking up or persisting a session. */
export function resolveDefaultPermissionProfileSelection(
  context?: Readonly<SessionPermissionProfileCatalogContext>,
): DefaultPermissionProfileSelectionResolution {
  return projectSelection({
    context,
    // Match createMainOwnedSession's creation seed, including its absent-config default.
    seededModeId: context?.defaultModeId ?? 'request',
  })
}

export function resolveSessionPermissionProfileSelection(
  sessionIdInput: unknown,
  context?: Readonly<SessionPermissionProfileCatalogContext>,
): SessionPermissionProfileSelectionResolution {
  const sessionId = normalizeSessionId(sessionIdInput)
  if (!sessionId) return unavailable('hbs_permission_session_id_invalid')
  const database = getDb()
  // Delegation follows the current parent selection. Child workspace bindings
  // are still independently issued and projected for this session identity.
  let ownerSessionId = sessionId
  const ancestors = new Set<string>()
  const delegatedModes: Array<'request' | 'approve_for_me'> = []
  while (true) {
    if (ancestors.has(ownerSessionId)) return unavailable('hbs_permission_session_profile_invalid')
    ancestors.add(ownerSessionId)
    const delegation = readAgentTaskSessionRelation(database, ownerSessionId)
    if (!delegation) break
    const mode = new AgentTaskStore(() => database).findChild(ownerSessionId)?.settings.subagent?.permissionMode
    if (mode) delegatedModes.unshift(mode)
    ownerSessionId = delegation.parentSessionId
  }
  const row = database.prepare(
    'SELECT metadata AS metadataJson FROM sessions WHERE id = ?',
  ).get(ownerSessionId) as { metadataJson?: string | null } | undefined
  if (!row && ownerSessionId !== sessionId) return unavailable('hbs_permission_session_profile_invalid')
  // A first message can be admitted before ensureChatSession inserts its row.
  if (!row) return projectSelection({ sessionId, context })
  const metadata = parseMetadataJson(row.metadataJson)
  let resolved = metadata
    ? resolveSelectionFromMetadata(sessionId, metadata, context, ownerSessionId)
    : unavailable('hbs_permission_session_profile_invalid')
  for (const requested of delegatedModes) {
    if (resolved.status !== 'ready') break
    const inherited = resolved.selection
    // Full Access propagates intact to all delegated subagents without silently downgrading or prompting.
    if (
      inherited.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
      && inherited.approvalPolicy === 'never'
    ) {
      resolved = {
        status: 'ready',
        selection: {
          ...inherited,
          approvalReviewer: 'user',
          modeId: 'full_access',
        },
      }
      continue
    }
    const profileId = inherited.profileId
    const snapshot = resolveCatalogSnapshot(context)
    const descriptor = snapshot && describeHbsTrustedPermissionProfile(snapshot, profileId)
    if (!descriptor) return unavailable('hbs_permission_profile_catalog_unavailable')
    const approvalReviewer = requested === 'request' || inherited.approvalReviewer === 'user' ? 'user' : 'reviewer'
    const approvalPolicy = inherited.approvalPolicy === 'never' ? 'on-request' : inherited.approvalPolicy ?? 'on-request'
    resolved = { status: 'ready', selection: { ...inherited, profileId, profileKind: descriptor.kind,
      profileDigest: descriptor.profileDigest, compilerVersion: descriptor.compilerVersion,
      approvalPolicy, approvalReviewer, modeId: permissionModeId(profileId, approvalPolicy, approvalReviewer) } }
  }
  return resolved
}

function changeUnavailable(
  reasonCode: HbsSessionPermissionProfileChangeFailureCode,
): SessionPermissionProfileChangePreparation {
  return Object.freeze({ status: 'unavailable', reasonCode })
}

export function prepareSessionPermissionProfileChange(input: Readonly<{
  sessionId: unknown
  profileId: unknown
  approvalPolicy?: unknown
  approvalReviewer?: unknown
  expectedRevision: unknown
  expectedCatalogDigest?: unknown
  expectedProfileDigest?: unknown
  expectedWorkspaceBindingDigest?: unknown
  catalogSnapshot?: unknown
  workspaceBinding?: unknown
  defaultModeId?: unknown
  defaultProfileId?: unknown
  defaultApprovalPolicy?: unknown
  defaultApprovalReviewer?: unknown
}>): SessionPermissionProfileChangePreparation {
  const sessionId = normalizeSessionId(input.sessionId)
  if (!sessionId) return changeUnavailable('hbs_permission_session_id_invalid')
  if (!Number.isSafeInteger(input.expectedRevision) || Number(input.expectedRevision) < 0) {
    return changeUnavailable('hbs_permission_profile_expected_revision_invalid')
  }
  const snapshot = resolveCatalogSnapshot({ catalogSnapshot: input.catalogSnapshot })
  if (!snapshot) return changeUnavailable('hbs_permission_profile_catalog_unavailable')
  if (!isDigest(input.expectedCatalogDigest)
    || input.expectedCatalogDigest !== snapshot.catalogDigest) {
    return changeUnavailable('hbs_permission_profile_definition_changed')
  }
  const descriptor = describeHbsTrustedPermissionProfile(snapshot, input.profileId)
  if (!descriptor?.selectable) {
    return changeUnavailable('hbs_permission_profile_not_user_selectable')
  }
  const targetApprovalReviewer = input.approvalReviewer ?? 'user'
  if (!isApprovalReviewer(targetApprovalReviewer)) {
    return changeUnavailable('hbs_permission_profile_not_user_selectable')
  }
  const effectiveTargetApprovalReviewer = targetApprovalReviewer
  const requestedApprovalPolicy = input.approvalPolicy === undefined
    ? descriptor.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
      ? 'never'
      : 'on-request'
    : input.approvalPolicy
  if (
    requestedApprovalPolicy !== 'untrusted'
    && requestedApprovalPolicy !== 'on-request'
    && requestedApprovalPolicy !== 'never'
  ) return changeUnavailable('hbs_permission_profile_not_user_selectable')
  const targetApprovalPolicy = requestedApprovalPolicy
  if (!isDigest(input.expectedProfileDigest)
    || input.expectedProfileDigest !== descriptor.profileDigest) {
    return changeUnavailable('hbs_permission_profile_definition_changed')
  }
  const workspaceBindingDigest = descriptor.kind === 'custom'
    ? currentWorkspaceBindingDigest({ workspaceBinding: input.workspaceBinding })
    : undefined
  if (descriptor.kind === 'custom' && (
    !workspaceBindingDigest
    || input.expectedWorkspaceBindingDigest !== workspaceBindingDigest
  )) return changeUnavailable('hbs_permission_profile_workspace_changed')

  const row = getDb().prepare(`
    SELECT sessions.metadata AS metadataJson,
           session_security_instances.instance_id AS sessionInstanceId
    FROM sessions
    LEFT JOIN session_security_instances
      ON session_security_instances.session_id = sessions.id
    WHERE sessions.id = ?
  `).get(sessionId) as {
    metadataJson?: string | null
    sessionInstanceId?: string | null
  } | undefined
  if (!row) return changeUnavailable('hbs_permission_session_not_found')
  if (typeof row.sessionInstanceId !== 'string' || !row.sessionInstanceId) {
    return changeUnavailable('hbs_permission_session_instance_changed')
  }
  const metadata = parseMetadataJson(row.metadataJson)
  if (!metadata) return changeUnavailable('hbs_permission_session_profile_invalid')
  const context = Object.freeze({
    catalogSnapshot: snapshot,
    ...(input.workspaceBinding === undefined ? {} : { workspaceBinding: input.workspaceBinding }),
    ...(input.defaultModeId === undefined ? {} : { defaultModeId: input.defaultModeId }),
    ...(input.defaultProfileId === undefined ? {} : { defaultProfileId: input.defaultProfileId }),
    ...(input.defaultApprovalPolicy === undefined
      ? {}
      : { defaultApprovalPolicy: input.defaultApprovalPolicy }),
    ...(input.defaultApprovalReviewer === undefined
      ? {}
      : { defaultApprovalReviewer: input.defaultApprovalReviewer }),
  })
  const resolution = resolveSelectionFromMetadata(sessionId, metadata, context)
  if (resolution.status !== 'ready') return resolution
  if (resolution.selection.revision >= Number.MAX_SAFE_INTEGER) {
    return changeUnavailable('hbs_permission_session_profile_invalid')
  }
  if (resolution.selection.revision !== input.expectedRevision) {
    return changeUnavailable('hbs_permission_profile_revision_conflict')
  }
  if (
    resolution.selection.executionStatus === 'ready'
    && resolution.selection.profileId === descriptor.profileId
    && resolution.selection.approvalPolicy === targetApprovalPolicy
    && sameGranularApprovalPolicy(
      resolution.selection.granularApprovalPolicy,
      undefined,
    )
    && resolution.selection.approvalReviewer === effectiveTargetApprovalReviewer
    && resolution.selection.profileDigest === descriptor.profileDigest
    && resolution.selection.compilerVersion === descriptor.compilerVersion
    && resolution.selection.workspaceBindingDigest === workspaceBindingDigest
  ) {
    return Object.freeze({ status: 'unchanged', selection: resolution.selection })
  }
  return Object.freeze({
    status: 'prepared',
    selection: resolution.selection,
    intent: issueHbsProfileSelectionIntent({
      sessionId,
      sessionInstanceId: row.sessionInstanceId,
      currentProfileId: resolution.selection.profileId,
      currentApprovalPolicy: resolution.selection.approvalPolicy,
      currentApprovalReviewer: resolution.selection.approvalReviewer,
      expectedRevision: resolution.selection.revision,
      expectedSelectionDigest: selectionDigest(metadata),
      targetProfileId: descriptor.profileId as HbsUserSelectablePermissionProfileId,
      targetApprovalPolicy,
      targetApprovalReviewer: effectiveTargetApprovalReviewer,
      targetProfileKind: descriptor.kind,
      expectedCatalogDigest: snapshot.catalogDigest,
      targetProfileDigest: descriptor.profileDigest,
      targetCompilerVersion: descriptor.compilerVersion,
      ...(workspaceBindingDigest ? { targetWorkspaceBindingDigest: workspaceBindingDigest } : {}),
    }),
  })
}

export function commitConfirmedSessionPermissionProfileChange(
  confirmationInput: unknown,
  context?: Readonly<SessionPermissionProfileCatalogContext>,
): SessionPermissionProfileCommitResult {
  const confirmation = consumeHbsProfileSelectionConfirmation(confirmationInput)
  if (!confirmation) {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_confirmation_aborted',
    })
  }
  const snapshot = resolveCatalogSnapshot(context)
  if (!snapshot || snapshot.catalogDigest !== confirmation.intent.expectedCatalogDigest) {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_definition_changed',
    })
  }
  const target = describeHbsTrustedPermissionProfile(snapshot, confirmation.intent.targetProfileId)
  if (
    !target
    || !target.selectable
    || target.kind !== confirmation.intent.targetProfileKind
    || target.profileDigest !== confirmation.intent.targetProfileDigest
    || target.compilerVersion !== confirmation.intent.targetCompilerVersion
  ) {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_definition_changed',
    })
  }
  const workspaceBindingDigest = target.kind === 'custom'
    ? currentWorkspaceBindingDigest(context)
    : undefined
  if (workspaceBindingDigest !== confirmation.intent.targetWorkspaceBindingDigest) {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_workspace_changed',
    })
  }

  try {
    const database = getDb()
    const commit = database.transaction((): SessionPermissionProfileCommitResult => {
      const { intent } = confirmation
      const row = database.prepare(`
        SELECT sessions.metadata AS metadataJson,
               session_security_instances.instance_id AS sessionInstanceId
        FROM sessions
        LEFT JOIN session_security_instances
          ON session_security_instances.session_id = sessions.id
        WHERE sessions.id = ?
      `).get(intent.sessionId) as {
        metadataJson?: string | null
        sessionInstanceId?: string | null
      } | undefined
      if (!row) {
        return Object.freeze({
          status: 'unavailable',
          reasonCode: 'hbs_permission_session_not_found',
        })
      }
      if (row.sessionInstanceId !== intent.sessionInstanceId) {
        return Object.freeze({
          status: 'unavailable',
          reasonCode: 'hbs_permission_session_instance_changed',
        })
      }
      const metadata = parseMetadataJson(row.metadataJson)
      if (!metadata) {
        return Object.freeze({
          status: 'unavailable',
          reasonCode: 'hbs_permission_session_profile_invalid',
        })
      }
      const current = resolveSelectionFromMetadata(intent.sessionId, metadata, {
        catalogSnapshot: snapshot,
        ...(context?.workspaceBinding === undefined
          ? {}
          : { workspaceBinding: context.workspaceBinding }),
        ...(context?.defaultModeId === undefined
          ? {}
          : { defaultModeId: context.defaultModeId }),
        ...(context?.defaultProfileId === undefined
          ? {}
          : { defaultProfileId: context.defaultProfileId }),
        ...(context?.defaultApprovalPolicy === undefined
          ? {}
          : { defaultApprovalPolicy: context.defaultApprovalPolicy }),
        ...(context?.defaultApprovalReviewer === undefined
          ? {}
          : { defaultApprovalReviewer: context.defaultApprovalReviewer }),
      })
      if (current.status !== 'ready') return current
      if (current.selection.revision >= Number.MAX_SAFE_INTEGER) {
        return Object.freeze({
          status: 'unavailable',
          reasonCode: 'hbs_permission_session_profile_invalid',
        })
      }
      if (
        current.selection.revision !== intent.expectedRevision
        || current.selection.profileId !== intent.currentProfileId
        || current.selection.approvalPolicy !== intent.currentApprovalPolicy
        || current.selection.approvalReviewer !== intent.currentApprovalReviewer
        || selectionDigest(metadata) !== intent.expectedSelectionDigest
      ) {
        return Object.freeze({
          status: 'unavailable',
          reasonCode: 'hbs_permission_profile_revision_conflict',
        })
      }

      const selectedAt = confirmation.confirmedAt
      const stored: StoredSessionPermissionProfileSelectionV6 = Object.freeze({
        schemaVersion: 6,
        profileId: target.profileId,
        profileKind: target.kind,
        approvalPolicy: intent.targetApprovalPolicy,
        approvalReviewer: intent.targetApprovalReviewer,
        profileSelectionSource: target.profileId === current.selection.profileId
          ? current.selection.profileSelectionSource ?? 'explicit'
          : 'explicit',
        revision: intent.expectedRevision + 1,
        selectedAt,
        authority: CONFIRMED_SELECTION_AUTHORITY,
        profileDigest: target.profileDigest,
        compilerVersion: target.compilerVersion,
        ...(workspaceBindingDigest ? { workspaceBindingDigest } : {}),
      })
      const nextMetadata = {
        ...metadata,
        [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: stored,
      }
      const preparedMetadata = prepareHarnessSessionMetadataWriteInDatabase(
        database,
        intent.sessionId,
        nextMetadata,
      )
      const update = database.prepare(`
        UPDATE sessions
        SET metadata = ?, updated_at = ?
        WHERE id = ?
          AND metadata IS ?
          AND EXISTS (
            SELECT 1 FROM session_security_instances
            WHERE session_id = sessions.id AND instance_id = ?
          )
      `).run(
        preparedMetadata.metadataJson,
        Date.parse(selectedAt),
        intent.sessionId,
        preparedMetadata.expectedRawMetadata,
        intent.sessionInstanceId,
      )
      if (update.changes !== 1) {
        return Object.freeze({
          status: 'unavailable',
          reasonCode: 'hbs_permission_session_instance_changed',
        })
      }
      const projected = projectSelection({
        sessionId: intent.sessionId,
        stored,
        context: {
          catalogSnapshot: snapshot,
          ...(context?.workspaceBinding === undefined
            ? {}
            : { workspaceBinding: context.workspaceBinding }),
          ...(context?.defaultModeId === undefined
            ? {}
            : { defaultModeId: context.defaultModeId }),
          ...(context?.defaultProfileId === undefined
            ? {}
            : { defaultProfileId: context.defaultProfileId }),
          ...(context?.defaultApprovalPolicy === undefined
            ? {}
            : { defaultApprovalPolicy: context.defaultApprovalPolicy }),
          ...(context?.defaultApprovalReviewer === undefined
            ? {}
            : { defaultApprovalReviewer: context.defaultApprovalReviewer }),
        },
      })
      return projected.status === 'ready'
        ? Object.freeze({ status: 'updated', selection: projected.selection })
        : projected
    })
    const result = commit.immediate()
    if (result.status === 'updated') void currentAgentTaskService()?.revokeSession(confirmation.intent.sessionId)
      .catch(error => console.warn('[AgentTask] Parent permission change retirement failed:', error))
    return result
  } catch {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_persistence_failed',
    })
  }
}

export const HBS_SESSION_PERMISSION_PROFILE_COMPILER_VERSION =
  HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION
