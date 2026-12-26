// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { resolveHbsWorkspaceMetadataReadOnlySubpaths } from '../../sandbox/command-sandbox-policy'
import { hasWritableTmpdir, resolveSandboxMode, addRuntimeSecurityCarveouts, type HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { resolveDefaultPermissionProfileSelection } from '../../tools/permissions/session-permission-profile-state'
import { getHbsTrustedPermissionProfileCatalogHostState } from '../../tools/permissions/trusted-permission-profile-catalog-host'
import { resolveHbsTrustedPermissionProfileForWorkspace } from '../../tools/permissions/trusted-permission-profile-catalog'
import { resolveRuntimeCommandTargetTemporaryEnvironment } from '../../tools/runtime-command/runtime-command-broker-environment'
import { resolveScopedPermissionDefaults } from '../../config/scoped-permission-defaults'
import type { AppConfig } from '../../config/config-store'

/** Project the saved choice for a registered workspace, without issuing turn authority. */
export function previewPermissionPrompt(workspacePath: string, config: AppConfig): string | undefined {
  const catalog = getHbsTrustedPermissionProfileCatalogHostState()
  if (catalog.status !== 'ready') return
  const workspace = config.workspaces?.find(item => path.relative(item.path, workspacePath) === '')
  const defaults = resolveScopedPermissionDefaults(config, workspace?.id)
  const choice = resolveDefaultPermissionProfileSelection({ catalogSnapshot: catalog.snapshot,
    defaultModeId: defaults.newSessionPermissionMode, defaultProfileId: defaults.newSessionPermissionProfileId,
    defaultApprovalPolicy: defaults.newSessionApprovalPolicy, defaultApprovalReviewer: defaults.newSessionApprovalReviewer })
  if (choice.status !== 'ready') return
  const { selection } = choice
  const selected = resolveHbsTrustedPermissionProfileForWorkspace(catalog.snapshot, { profileId: selection.profileId,
    policyCwd: workspacePath, selectionSource: selection.profileSelectionSource })
  if (selected.status !== 'ready') return
  const { permissionProfile, workspaceRoots } = selected.profile
  const temporaryWriteRoots = hasWritableTmpdir(permissionProfile) ? resolveRuntimeCommandTargetTemporaryEnvironment(process.env).roots : []
  const sandboxMode = resolveSandboxMode({ permissionProfile, workspaceRoots, temporaryWriteRoots })
  if (!sandboxMode) return
  const profile = sandboxMode === 'workspace-write' ? addRuntimeSecurityCarveouts(permissionProfile, {
    readOnlyPaths: workspaceRoots.flatMap(root => resolveHbsWorkspaceMetadataReadOnlySubpaths(root)),
  }) : permissionProfile
  if (!profile) return
  return projectChatDispatchPermissionPrompt({ sandboxMode, permissionProfile: profile, workspaceRoots, temporaryWriteRoots,
    approvalPolicy: selection.approvalPolicy ?? 'on-request', granularApprovalPolicy: selection.granularApprovalPolicy,
    reviewer: selection.approvalReviewer ?? 'user' })
}

const BOUND_WORKTREE_ROOT_PLACEHOLDER = ':bound_worktree_root'
const BOUND_WORKTREE_GITDIR_PLACEHOLDER = ':bound_worktree_gitdir'

function normalizePathForComparison(rawPath: string): string {
  const resolved = path.resolve(rawPath).replace(/[\\/]+$/u, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function createWorktreePathMasker(isolatedWorktreeRoot: string): (rawPath: string) => string {
  const normalizedRoot = path.resolve(isolatedWorktreeRoot).replace(/[\\/]+$/u, '')
  const normalizedRootKey = normalizePathForComparison(normalizedRoot)
  const maskIfUnderRoot = (candidate: string): string | null => {
    const candidateClean = path.resolve(candidate).replace(/[\\/]+$/u, '')
    const candidateKey = normalizePathForComparison(candidateClean)
    if (candidateKey === normalizedRootKey) return BOUND_WORKTREE_ROOT_PLACEHOLDER
    if (candidateKey.startsWith(`${normalizedRootKey}${path.sep}`)) {
      return `${BOUND_WORKTREE_ROOT_PLACEHOLDER}${candidateClean.slice(normalizedRoot.length)}`
    }
    return null
  }
  const externalGitDirKeys = new Set<string>()
  try {
    for (const subpath of resolveHbsWorkspaceMetadataReadOnlySubpaths(normalizedRoot)) {
      if (maskIfUnderRoot(subpath) === null) {
        externalGitDirKeys.add(normalizePathForComparison(subpath))
      }
    }
  } catch {
    // Keep prompt projection pure when metadata probing is unavailable.
  }
  return (rawPath: string): string => {
    const rootRelative = maskIfUnderRoot(rawPath)
    if (rootRelative !== null) return rootRelative
    if (externalGitDirKeys.has(normalizePathForComparison(rawPath))) {
      return BOUND_WORKTREE_GITDIR_PLACEHOLDER
    }
    return rawPath
  }
}

function projectPermissionProfileForWorktree(
  permissionProfile: Readonly<HbsTurnPermissionState['permissionProfile']>,
  maskPath: (rawPath: string) => string,
): Readonly<HbsTurnPermissionState['permissionProfile']> {
  if (permissionProfile.type !== 'managed' || permissionProfile.file_system.type !== 'restricted') {
    return permissionProfile
  }
  const normalizedEntries = permissionProfile.file_system.entries.map((entry) => (
    entry.path.type === 'path'
      ? { ...entry, path: { ...entry.path, path: maskPath(entry.path.path) } }
      : entry
  ))
  const isSymbolicReadCarveout = (entry: (typeof normalizedEntries)[number]) => (
    entry.access === 'read'
    && entry.missing_path_behavior === 'skip'
    && entry.path.type === 'path'
    && (
      entry.path.path === BOUND_WORKTREE_GITDIR_PLACEHOLDER
      || entry.path.path === BOUND_WORKTREE_ROOT_PLACEHOLDER
      || entry.path.path.startsWith(`${BOUND_WORKTREE_ROOT_PLACEHOLDER}${path.sep}`)
    )
  )
  let runStart = -1
  for (let index = 0; index <= normalizedEntries.length; index += 1) {
    const inRun = index < normalizedEntries.length && isSymbolicReadCarveout(normalizedEntries[index]!)
    if (inRun && runStart === -1) {
      runStart = index
    } else if (!inRun && runStart !== -1) {
      if (index - runStart > 1) {
        const sorted = normalizedEntries.slice(runStart, index).sort((left, right) => {
          const leftPath = left.path.type === 'path' ? left.path.path : ''
          const rightPath = right.path.type === 'path' ? right.path.path : ''
          return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0
        })
        normalizedEntries.splice(runStart, sorted.length, ...sorted)
      }
      runStart = -1
    }
  }
  return {
    ...permissionProfile,
    file_system: {
      ...permissionProfile.file_system,
      entries: normalizedEntries,
    },
  }
}

/** Describes the admitted Host state; this text never grants execution authority. */
export function projectChatDispatchPermissionPrompt(
  state?: Pick<HbsTurnPermissionState,
    'approvalPolicy' | 'granularApprovalPolicy' | 'reviewer' | 'sandboxMode' | 'permissionProfile' | 'workspaceRoots' | 'temporaryWriteRoots'>
    & Partial<Pick<HbsTurnPermissionState, 'environment'>>,
  options?: Readonly<{ isolatedWorktreeRoot?: string }>,
): string | undefined {
  if (!state) return undefined
  const isolatedWorktreeRoot = options?.isolatedWorktreeRoot?.trim() || undefined
  const maskWorktreePath = isolatedWorktreeRoot
    ? createWorktreePathMasker(isolatedWorktreeRoot)
    : undefined
  const projectedPermissionProfile = maskWorktreePath
    ? projectPermissionProfileForWorktree(state.permissionProfile, maskWorktreePath)
    : state.permissionProfile
  const projectedWorkspaceRoots = maskWorktreePath
    ? state.workspaceRoots.map(maskWorktreePath)
    : state.workspaceRoots
  const fullAccess = projectedPermissionProfile.type === 'disabled'
  return [
    '<permissions_instructions>',
    'These are the Host permissions admitted for this turn. They supersede older permission descriptions in the conversation. An approval applies only to its exact requested action.',
    `Sandbox mode: ${state.sandboxMode}.`,
    fullAccess
      ? 'Full Access is already enabled: commands can use the Host account’s filesystem and network access without requesting extra permissions. This does not confer operating-system administrator privileges.'
      : 'Commands run within the following filesystem and network profile. Use the ordinary command path for operations already permitted by this profile.',
    `Permission profile (runtime data): ${JSON.stringify(projectedPermissionProfile)}`,
    `Workspace roots (runtime data): ${JSON.stringify(projectedWorkspaceRoots)}`,
    ...(maskWorktreePath
      ? ['The concrete path for :bound_worktree_root is supplied in the subagent runtime identity context; Host enforces that exact isolated worktree directory.']
      : []),
    `Temporary write roots (runtime data): ${JSON.stringify(state.temporaryWriteRoots)}`,
    `Approval policy: ${state.approvalPolicy}.`,
    state.approvalPolicy === 'never'
      ? 'Do not request extra permissions: omit sandbox_permissions. Execute already-authorized commands directly; if the current permissions reject an operation, report the actual restriction without bypassing it.'
      : state.approvalPolicy === 'on-request'
        ? 'Use default permissions first. Request an override only when this exact operation needs authority outside the admitted profile; a request is not a grant.'
        : 'The Host evaluates commands under its untrusted approval policy. Do not attach explicit sandbox override arguments; submit the ordinary command and follow the Host decision.',
    ...(state.granularApprovalPolicy ? [`Approval categories (runtime data): ${JSON.stringify({
      sandbox_approval: state.granularApprovalPolicy.granular.sandbox_approval,
      rules: state.granularApprovalPolicy.granular.rules,
    })}. Disabled categories cannot be requested.`] : []),
    `Approval reviewer: ${state.reviewer === 'reviewer' ? 'automatic reviewer' : 'user'}.`,
    ...(state.environment?.config.selectedCapabilityRoots.length
      ? ['Legacy Environment capability-root discovery has been retired. Saved roots are retained as data; use explicitly installed HBS plugins and Skills to restore the desired tools.'] : []),
    ...(state.environment?.config.credentialBroker?.enabled
      ? ['The saved server credential-broker setting is retired and inactive. This turn uses local HBS execution and the selected Provider credentials.'] : []),
    'A rejected permission argument is not evidence that the command tool or network is unavailable. Distinguish invalid requests from an actual user/reviewer denial and from an execution failure.',
    '</permissions_instructions>',
  ].join('\n')
}
