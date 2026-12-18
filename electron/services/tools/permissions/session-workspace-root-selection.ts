// SPDX-License-Identifier: MPL-2.0
import {
  digestMainHbsWorkspaceBinding,
  isIssuedMainHbsWorkspaceBinding,
  resolveMainHbsWorkspaceBinding,
  revalidateMainHbsWorkspaceBinding,
  type HbsMainWorkspaceBinding,
  type HbsMainWorkspaceBindingResolution,
} from './main-workspace-binding'
import { parseWorkspaceCollectionsSnapshot } from '@shared/workspace/workspaceCollections'
import { isMainSessionExecutionDirectory, resolveMainSessionExecutionDirectory } from './session-execution-directory'

const selectionIntentBrand: unique symbol = Symbol('hbs-workspace-root-selection-intent')
const selectionConfirmationBrand: unique symbol = Symbol('hbs-workspace-root-selection-confirmation')
const issuedIntents = new WeakSet<object>()
const issuedConfirmations = new WeakSet<object>()
const confirmedSessionBindings = new Map<string, Readonly<HbsMainWorkspaceBinding>>()
const provisionedSessionWorktreeBindings = new Map<string, Readonly<HbsMainWorkspaceBinding>>()
const provisionedWorktreeConfigurationWorkspaceIds = new Map<string, string>()

function registryStillContainsWorkspaceId(
  registeredWorkspaces: readonly unknown[],
  workspaceId: unknown,
): boolean {
  const normalizedWorkspaceId = typeof workspaceId === 'string' ? workspaceId.trim() : ''
  if (!normalizedWorkspaceId) return false
  return registeredWorkspaces.some((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
    const candidateId = (candidate as Record<string, unknown>).id
    return typeof candidateId === 'string' && candidateId.trim() === normalizedWorkspaceId
  })
}

export interface HbsWorkspaceRootSelectionIntent {
  readonly [selectionIntentBrand]: true
  readonly sessionId: string
  readonly rootSelectorTokens: readonly string[]
  readonly binding: Readonly<HbsMainWorkspaceBinding>
  readonly bindingDigest: `sha256:${string}`
}

export interface HbsWorkspaceRootSelectionConfirmation {
  readonly [selectionConfirmationBrand]: true
  readonly intent: Readonly<HbsWorkspaceRootSelectionIntent>
}

export type HbsWorkspaceRootSelectionPreparation =
  | Readonly<{
      status: 'ready'
      intent: Readonly<HbsWorkspaceRootSelectionIntent>
    }>
  | Extract<HbsMainWorkspaceBindingResolution, { status: 'unavailable' }>

export function prepareMainHbsSessionWorkspaceRootSelection(input: Readonly<{
  sessionId: unknown
  rootSelectorTokens: readonly unknown[]
  registeredWorkspaces: readonly unknown[]
}>): HbsWorkspaceRootSelectionPreparation {
  const resolution = resolveMainHbsWorkspaceBinding({
    sessionId: input.sessionId,
    selectors: Object.freeze([]),
    rootSelectorTokens: input.rootSelectorTokens,
    registeredWorkspaces: input.registeredWorkspaces,
  })
  if (resolution.status !== 'ready') return resolution
  const bindingDigest = digestMainHbsWorkspaceBinding(resolution.binding)
  if (!bindingDigest) {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'hbs_workspace_binding_identity_unavailable',
    })
  }
  const intent = Object.freeze({
    [selectionIntentBrand]: true as const,
    sessionId: resolution.binding.sessionId,
    rootSelectorTokens: Object.freeze(resolution.binding.roots.map((root) => root.workspaceId)),
    binding: resolution.binding,
    bindingDigest,
  })
  issuedIntents.add(intent)
  return Object.freeze({ status: 'ready', intent })
}

/** Issued only after the Host-pinned handler has completed its user confirmation. */
export function issueMainHbsSessionWorkspaceRootSelectionConfirmation(
  intent: unknown,
): Readonly<HbsWorkspaceRootSelectionConfirmation> | undefined {
  if (!intent || typeof intent !== 'object' || !issuedIntents.has(intent as object)) return undefined
  const typed = intent as Readonly<HbsWorkspaceRootSelectionIntent>
  if (!isIssuedMainHbsWorkspaceBinding(typed.binding)
    || !revalidateMainHbsWorkspaceBinding(typed.binding)
    || typed.binding.sessionId !== typed.sessionId
    || digestMainHbsWorkspaceBinding(typed.binding) !== typed.bindingDigest) return undefined
  const confirmation = Object.freeze({
    [selectionConfirmationBrand]: true as const,
    intent: typed,
  })
  issuedConfirmations.add(confirmation)
  return confirmation
}

export function commitConfirmedMainHbsSessionWorkspaceRootSelection(
  confirmation: unknown,
): Readonly<HbsMainWorkspaceBinding> | undefined {
  if (!confirmation
    || typeof confirmation !== 'object'
    || !issuedConfirmations.has(confirmation as object)) return undefined
  issuedConfirmations.delete(confirmation as object)
  const typed = confirmation as Readonly<HbsWorkspaceRootSelectionConfirmation>
  const { intent } = typed
  if (!issuedIntents.has(intent as object)) return undefined
  issuedIntents.delete(intent as object)
  if (!revalidateMainHbsWorkspaceBinding(intent.binding)
    || digestMainHbsWorkspaceBinding(intent.binding) !== intent.bindingDigest) return undefined
  provisionedSessionWorktreeBindings.delete(intent.sessionId)
  provisionedWorktreeConfigurationWorkspaceIds.delete(intent.sessionId)
  confirmedSessionBindings.set(intent.sessionId, intent.binding)
  return intent.binding
}

/**
 * Binds a worktree created by Main to its exact session without exposing its
 * filesystem path as Renderer-authored chat authority.
 */
export function bindMainProvisionedSessionWorktree(input: Readonly<{
  sessionId: unknown
  workspace: unknown
}>): Readonly<HbsMainWorkspaceBinding> | undefined {
  try {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    if (!sessionId || !input.workspace || typeof input.workspace !== 'object') return undefined
    const workspace = input.workspace as Record<string, unknown>
    if (workspace.kind !== 'worktree' || workspace.sessionId !== sessionId) return undefined
    const resolution = resolveMainHbsWorkspaceBinding({
      sessionId,
      selectors: Object.freeze([]),
      rootSelectorTokens: Object.freeze([workspace.id]),
      registeredWorkspaces: Object.freeze([workspace]),
    })
    if (resolution.status !== 'ready') return undefined
    provisionedWorktreeConfigurationWorkspaceIds.set(sessionId, typeof workspace.baseWorkspaceId === 'string' && workspace.baseWorkspaceId ? workspace.baseWorkspaceId : resolution.binding.workspaceId)
    const existing = provisionedSessionWorktreeBindings.get(sessionId)
    if (existing
      && revalidateMainHbsWorkspaceBinding(existing)
      && digestMainHbsWorkspaceBinding(existing)
        === digestMainHbsWorkspaceBinding(resolution.binding)) return existing
    confirmedSessionBindings.delete(sessionId)
    provisionedSessionWorktreeBindings.set(sessionId, resolution.binding)
    return resolution.binding
  } catch {
    return undefined
  }
}

export function clearMainHbsSessionWorkspaceRootSelection(sessionId: unknown): void {
  if (typeof sessionId !== 'string') return
  const normalizedSessionId = sessionId.trim()
  confirmedSessionBindings.delete(normalizedSessionId)
  provisionedSessionWorktreeBindings.delete(normalizedSessionId)
  provisionedWorktreeConfigurationWorkspaceIds.delete(normalizedSessionId)
}

export function clearAllMainHbsSessionWorkspaceRootSelections(): void {
  confirmedSessionBindings.clear()
  provisionedSessionWorktreeBindings.clear()
  provisionedWorktreeConfigurationWorkspaceIds.clear()
}

export function isCurrentMainProvisionedSessionWorktreeBinding(input: Readonly<{
  sessionId: unknown
  binding: unknown
}>): boolean {
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  return Boolean(sessionId)
    && provisionedSessionWorktreeBindings.get(sessionId) === input.binding
    && revalidateMainHbsWorkspaceBinding(input.binding)
    && input.binding.sessionId === sessionId
}

/**
 * Returns only the private worktree binding that Main previously provisioned
 * for this exact session. Renderer-authored paths and workspace objects never
 * enter this lookup.
 */
export function resolveCurrentMainProvisionedSessionWorktreeBinding(
  sessionId: unknown,
): Readonly<HbsMainWorkspaceBinding> | undefined {
  const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!normalizedSessionId) return undefined
  const binding = provisionedSessionWorktreeBindings.get(normalizedSessionId)
  if (!binding) return undefined
  if (!isCurrentMainProvisionedSessionWorktreeBinding({
    sessionId: normalizedSessionId,
    binding,
  })) {
    provisionedSessionWorktreeBindings.delete(normalizedSessionId)
    provisionedWorktreeConfigurationWorkspaceIds.delete(normalizedSessionId)
    return undefined
  }
  return binding
}

/** Uses the Main project identity for configuration while filesystem grants stay bound to its worktree. */
export function resolveMainWorkspaceConfigurationId(binding: Readonly<HbsMainWorkspaceBinding> | undefined): string | undefined {
  if (!binding) return undefined
  if (isMainSessionExecutionDirectory(binding)) return undefined
  return resolveCurrentMainProvisionedSessionWorktreeBinding(binding.sessionId) === binding
    ? provisionedWorktreeConfigurationWorkspaceIds.get(binding.sessionId) ?? binding.workspaceId
    : binding.workspaceId
}

/**
 * Returns a private confirmed multi-root binding when present. Otherwise Main
 * may issue a collection's ordered registered roots or a single-root
 * compatibility binding. Caller metadata only selects Main configuration.
 */
export function resolveMainHbsSessionWorkspaceBinding(input: Readonly<{
  sessionId: unknown
  allowSessionDirectory?: boolean
  preferProvisionedSessionWorktree?: boolean
  workspaceCollectionId?: unknown
  workspaceCollections?: unknown
  legacyRootSelectorToken?: unknown
  legacyPathSelectors: readonly unknown[]
  registeredWorkspaces: readonly unknown[]
}>): Readonly<HbsMainWorkspaceBinding> | undefined {
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  if (!sessionId) return undefined
  if (input.preferProvisionedSessionWorktree === true) {
    const provisioned = provisionedSessionWorktreeBindings.get(sessionId)
    if (provisioned) {
      if (isCurrentMainProvisionedSessionWorktreeBinding({
        sessionId,
        binding: provisioned,
      })) return provisioned
      provisionedSessionWorktreeBindings.delete(sessionId)
      provisionedWorktreeConfigurationWorkspaceIds.delete(sessionId)
    }
  }
  const selected = confirmedSessionBindings.get(sessionId)
  if (selected) {
    const current = resolveMainHbsWorkspaceBinding({
      sessionId,
      selectors: Object.freeze([]),
      rootSelectorTokens: selected.roots.map((root) => root.workspaceId),
      registeredWorkspaces: input.registeredWorkspaces,
    })
    if (revalidateMainHbsWorkspaceBinding(selected)
      && selected.sessionId === sessionId
      && current.status === 'ready') {
      if (digestMainHbsWorkspaceBinding(current.binding)
        === digestMainHbsWorkspaceBinding(selected)) return selected
      // The selection is a Main-owned ordered list of registry tokens, not an
      // inode/reparse snapshot. Refresh its path projection from the current
      // registry instead of making the Session unavailable on ordinary drift.
      confirmedSessionBindings.set(sessionId, current.binding)
      return current.binding
    }
    confirmedSessionBindings.delete(sessionId)
    return undefined
  }
  // Older desktop builds stored their empty renderer placeholder as a workspace ID.
  const emptyDesktopPlaceholder = (
    input.legacyRootSelectorToken === 'default'
    && !registryStillContainsWorkspaceId(input.registeredWorkspaces, 'default')
  ) || input.legacyRootSelectorToken === ''
  if (input.allowSessionDirectory && input.workspaceCollectionId == null
    && (input.legacyRootSelectorToken == null || emptyDesktopPlaceholder)
    && input.legacyPathSelectors.every(value => value == null || value === '')) {
    return resolveMainSessionExecutionDirectory(sessionId)
  }
  if (input.workspaceCollectionId !== undefined && input.workspaceCollectionId !== null) {
    const id = typeof input.workspaceCollectionId === 'string' ? input.workspaceCollectionId.trim() : ''
    if (!id) return undefined
    const collections = parseWorkspaceCollectionsSnapshot(input.workspaceCollections).collections.filter((collection) => collection.id === id)
    if (collections.length !== 1) return undefined
    const resolution = resolveMainHbsWorkspaceBinding({
      sessionId,
      selectors: Object.freeze([]),
      rootSelectorTokens: collections[0]!.workspaceIds,
      registeredWorkspaces: input.registeredWorkspaces,
    })
    return resolution.status === 'ready' ? resolution.binding : undefined
  }
  const rootSelectorTokens = input.legacyRootSelectorToken === undefined
    ? undefined
    : Object.freeze([input.legacyRootSelectorToken])
  const resolution = resolveMainHbsWorkspaceBinding({
    sessionId,
    ...(rootSelectorTokens ? { rootSelectorTokens } : {}),
    selectors: input.legacyPathSelectors,
    registeredWorkspaces: input.registeredWorkspaces,
  })
  if (resolution.status === 'ready') return resolution.binding

  // A persisted legacy workspace ID can become stale when the user removes and
  // later re-registers the same directory. Only that exact "ID is no longer in
  // Main's registry" case may fall back to the legacy path selectors. Other
  // token failures (ambiguity, invalid input, or a cross-session workspace)
  // remain fail-closed, and the path resolver still requires one exact current
  // Main-registry match before it can issue a binding.
  if (!rootSelectorTokens
    || resolution.reasonCode !== 'hbs_workspace_binding_not_registered'
    || registryStillContainsWorkspaceId(
      input.registeredWorkspaces,
      input.legacyRootSelectorToken,
    )) return undefined
  const pathResolution = resolveMainHbsWorkspaceBinding({
    sessionId,
    selectors: input.legacyPathSelectors,
    registeredWorkspaces: input.registeredWorkspaces,
  })
  return pathResolution.status === 'ready' ? pathResolution.binding : undefined
}
