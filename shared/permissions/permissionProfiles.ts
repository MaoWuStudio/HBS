// SPDX-License-Identifier: MPL-2.0
export const HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY = ':read-only' as const
export const HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE = ':workspace' as const
export const HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS = ':danger-full-access' as const
export const HBS_PERMISSION_PROFILE_GET_CHANNEL = 'permissions:session-profile:get' as const
export const HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL = 'permissions:default-profile:get' as const
export const HBS_PERMISSION_PROFILE_DEFAULT_SET_CHANNEL = 'permissions:default-profile:set' as const
export const HBS_PERMISSION_PROFILE_DEFAULT_CHANGED_CHANNEL = 'permissions:default-profile:changed' as const
export const HBS_PERMISSION_PROFILE_CHANGE_CHANNEL = 'permissions:session-profile:request-change' as const
export const HBS_WORKSPACE_ROOT_SELECTION_CHANGE_CHANNEL =
  'permissions:session-workspace-roots:request-change' as const
// Persisted keys keep their original spelling so existing session choices remain authoritative.
export const HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY = 'codexPermissionProfileV1' as const
export const HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY =
  'codexPermissionModeSeedV1' as const
export const HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY =
  'codexEnvironmentAttachmentsV1' as const

declare const hbsCustomPermissionProfileIdBrand: unique symbol

export type HbsCustomPermissionProfileId = string & {
  readonly [hbsCustomPermissionProfileIdBrand]: true
}

export type HbsBuiltInPermissionProfileId =
  | typeof HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY
  | typeof HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE
  | typeof HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS

export type HbsPermissionProfileId =
  | HbsBuiltInPermissionProfileId
  | HbsCustomPermissionProfileId

export type HbsPermissionProfileKind = 'built-in' | 'custom'

/**
 * Who reviews an on-request approval. This is deliberately orthogonal to the
 * permission profile: changing the reviewer never changes sandbox or network
 * scope.
 */
export type HbsApprovalReviewer = 'user' | 'reviewer'
export type HbsApprovalPolicy = 'untrusted' | 'on-request' | 'never'

export type HbsPermissionModeId =
  | 'request'
  | 'approve_for_me'
  | 'full_access'

export type HbsNewSessionPermissionModeId = HbsPermissionModeId

export function normalizeHbsNewSessionPermissionModeId(
  value: unknown,
): HbsNewSessionPermissionModeId {
  if (value === 'full_access') return 'full_access'
  if (value === 'approve_for_me') return 'approve_for_me'
  return 'request'
}

export interface HbsPermissionModeDefinition {
  readonly modeId: HbsPermissionModeId
  readonly profileId:
    | typeof HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE
    | typeof HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
  readonly approvalPolicy: HbsApprovalPolicy
  readonly reviewer: HbsApprovalReviewer
}

export const HBS_PERMISSION_MODE_DEFINITIONS: Readonly<
  Record<HbsPermissionModeId, Readonly<HbsPermissionModeDefinition>>
> = Object.freeze({
  request: Object.freeze({
    modeId: 'request',
    profileId: HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
    approvalPolicy: 'on-request',
    reviewer: 'user',
  }),
  approve_for_me: Object.freeze({
    modeId: 'approve_for_me',
    profileId: HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
    approvalPolicy: 'on-request',
    reviewer: 'reviewer',
  }),
  full_access: Object.freeze({
    modeId: 'full_access',
    profileId: HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
    approvalPolicy: 'never',
    reviewer: 'user',
  }),
})

export function resolveHbsPermissionModeDefinition(
  value: unknown,
): Readonly<HbsPermissionModeDefinition> | null {
  return value === 'request'
    || value === 'approve_for_me'
    || value === 'full_access'
    ? HBS_PERMISSION_MODE_DEFINITIONS[value]
    : null
}

export type HbsUserSelectablePermissionProfileId =
  | typeof HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE
  | typeof HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
  | HbsCustomPermissionProfileId

export const HBS_BUILT_IN_PERMISSION_PROFILE_IDS: readonly HbsBuiltInPermissionProfileId[] =
  Object.freeze([
    HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
    HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
    HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  ])

export const HBS_USER_SELECTABLE_PERMISSION_PROFILE_IDS: readonly HbsUserSelectablePermissionProfileId[] =
  Object.freeze([
    HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
    HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  ])

export function normalizeHbsCustomPermissionProfileId(
  value: unknown,
): HbsCustomPermissionProfileId | null {
  if (typeof value !== 'string') return null
  // Fixed Codex reserves only the `:` prefix for built-ins. User-defined TOML
  // table names otherwise retain their exact spelling (for example
  // `team_profile` and `dev.v1`).
  return value.length > 0 && !value.includes('\0') && !value.startsWith(':')
    ? value as HbsCustomPermissionProfileId
    : null
}

export interface HbsPermissionProfileSummary {
  readonly profileId: HbsPermissionProfileId
  readonly kind: HbsPermissionProfileKind
  readonly description?: string
  readonly profileDigest: `sha256:${string}`
  readonly compilerVersion: string
  readonly selectable: boolean
  readonly diagnostics: readonly string[]
}

export interface HbsSessionPermissionProfileSelection {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly profileId: HbsPermissionProfileId
  /** Approval policy is independent of the selected PermissionProfile in Codex stable. */
  readonly approvalPolicy?: HbsApprovalPolicy
  /** Fine-grained stable approval flows; the scalar policy remains an on-request envelope. */
  readonly granularApprovalPolicy?: Readonly<import('./granularApprovalPolicy').HbsGranularApprovalPolicy>
  /** Omitted only by legacy/test projections; Main readback always supplies it. */
  readonly approvalReviewer?: HbsApprovalReviewer
  /** Omitted only by legacy/test projections; Main readback always supplies it. */
  readonly modeId?: HbsPermissionModeId
  /** Main readback provenance; execution never treats this projection as authority. */
  readonly profileKind?: HbsPermissionProfileKind
  readonly profileDigest?: `sha256:${string}`
  readonly compilerVersion?: string
  readonly workspaceBindingDigest?: `sha256:${string}`
  readonly executionStatus?: 'ready'
  readonly revision: number
  readonly selectedAt?: string
  readonly source: 'default' | 'session-metadata'
  /** Whether the active profile came from config's implicit default or an explicit profile choice. */
  readonly profileSelectionSource?: 'implicit-default' | 'explicit'
}

export type HbsSessionPermissionProfileReadFailureCode =
  | 'hbs_permission_session_id_invalid'
  | 'hbs_permission_session_not_found'
  | 'hbs_permission_session_profile_invalid'
  | 'hbs_permission_profile_catalog_unavailable'

export type HbsSessionPermissionProfileReadResult =
  | Readonly<{
      ok: true
      selection: Readonly<HbsSessionPermissionProfileSelection>
      catalogDigest: `sha256:${string}`
      catalogGeneration: number
      profiles: readonly Readonly<HbsPermissionProfileSummary>[]
      workspaceBindingDigest?: `sha256:${string}`
    }>
  | Readonly<{
      ok: false
      reasonCode: HbsSessionPermissionProfileReadFailureCode
    }>

/** Read-only projection of the next session's defaults; never a session selection or grant. */
export type HbsDefaultPermissionProfileSelection = Omit<
  HbsSessionPermissionProfileSelection,
  'sessionId'
>

export type HbsDefaultPermissionProfileReadResult =
  | Readonly<Omit<Extract<HbsSessionPermissionProfileReadResult, { ok: true }>, 'selection'> & {
      selection: Readonly<HbsDefaultPermissionProfileSelection>
      defaultsDigest?: `sha256:${string}`
      workspacePath?: string
      overridden?: boolean
    }>
  | Readonly<{
      ok: false
      reasonCode:
        | HbsSessionPermissionProfileReadFailureCode
        | 'hbs_workspace_binding_selector_invalid'
        | 'hbs_workspace_binding_not_registered'
        | 'hbs_workspace_binding_session_mismatch'
        | 'hbs_workspace_binding_identity_unavailable'
        | 'hbs_workspace_binding_ambiguous'
    }>

export type HbsSessionPermissionProfileChangeFailureCode =
  | HbsSessionPermissionProfileReadFailureCode
  | 'hbs_permission_profile_expected_revision_invalid'
  | 'hbs_permission_profile_revision_conflict'
  | 'hbs_permission_profile_not_user_selectable'
  | 'hbs_permission_session_instance_changed'
  | 'hbs_permission_profile_confirmation_in_progress'
  | 'hbs_permission_profile_confirmation_cancelled'
  | 'hbs_permission_profile_confirmation_aborted'
  | 'hbs_permission_profile_confirmation_unavailable'
  | 'hbs_permission_profile_persistence_failed'
  | 'hbs_permission_profile_catalog_unavailable'
  | 'hbs_permission_profile_definition_changed'
  | 'hbs_permission_profile_workspace_changed'
  | 'hbs_permission_profile_backend_unsupported'

export type HbsSessionPermissionProfileChangeResult =
  | Readonly<{
      ok: true
      outcome: 'unchanged' | 'updated'
      selection: Readonly<HbsSessionPermissionProfileSelection>
      effectiveFrom: 'next-admitted-turn'
      currentTurnUnchanged: true
    }>
  | Readonly<{
      /** The current session committed, but its safe new-session default did not. */
      ok: true
      outcome: 'updated_default_persistence_failed'
      warningCode: 'hbs_permission_new_session_default_persistence_failed'
      selection: Readonly<HbsSessionPermissionProfileSelection>
      effectiveFrom: 'next-admitted-turn'
      currentTurnUnchanged: true
    }>
  | Readonly<{
      ok: false
      reasonCode: HbsSessionPermissionProfileChangeFailureCode
    }>

export interface GetHbsSessionPermissionProfileInput {
  readonly sessionId: string
}

export interface GetHbsDefaultPermissionProfileInput {
  /** Main workspace registry ID; never a filesystem grant. */
  readonly workspaceId?: string
}

export interface SetHbsDefaultPermissionProfileInput extends GetHbsDefaultPermissionProfileInput {
  /** null removes this workspace's override and resumes global inheritance. */
  readonly modeId: HbsPermissionModeId | null
  readonly expectedDefaultsDigest: `sha256:${string}`
  readonly expectedCatalogDigest: `sha256:${string}`
  readonly expectedProfileDigest?: `sha256:${string}`
  readonly expectedWorkspacePath?: string
}
export type SetHbsDefaultPermissionProfileResult = HbsDefaultPermissionProfileReadResult | Readonly<{ ok: false; reasonCode: HbsSessionPermissionProfileChangeFailureCode | 'hbs_permission_defaults_changed' }>

export interface RequestHbsSessionPermissionProfileChangeInput {
  readonly sessionId: string
  readonly profileId: HbsUserSelectablePermissionProfileId
  readonly approvalPolicy?: HbsApprovalPolicy
  readonly approvalReviewer: HbsApprovalReviewer
  readonly expectedRevision: number
  readonly expectedCatalogDigest: `sha256:${string}`
  readonly expectedProfileDigest: `sha256:${string}`
  readonly expectedWorkspaceBindingDigest?: `sha256:${string}`
}

export interface RequestHbsSessionWorkspaceRootSelectionChangeInput {
  readonly sessionId: string
  /** Main workspace registry IDs. These are selectors, never filesystem grants. */
  readonly workspaceRootIds: readonly string[]
}

export type HbsSessionWorkspaceRootSelectionChangeResult =
  | Readonly<{
      ok: true
      workspaceBindingDigest: `sha256:${string}`
      workspaceRootCount: number
      effectiveFrom: 'next-admitted-turn'
      currentTurnUnchanged: true
    }>
  | Readonly<{
      ok: false
      reasonCode:
        | 'hbs_permission_session_not_found'
        | 'hbs_workspace_binding_selector_invalid'
        | 'hbs_workspace_binding_not_registered'
        | 'hbs_workspace_binding_session_mismatch'
        | 'hbs_workspace_binding_identity_unavailable'
        | 'hbs_workspace_binding_ambiguous'
        | 'hbs_workspace_root_selection_confirmation_in_progress'
        | 'hbs_workspace_root_selection_confirmation_cancelled'
        | 'hbs_workspace_root_selection_confirmation_aborted'
        | 'hbs_workspace_root_selection_confirmation_unavailable'
        | 'hbs_workspace_root_selection_changed'
    }>
