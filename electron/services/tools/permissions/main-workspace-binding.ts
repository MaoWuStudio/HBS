// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { isTransientWorkspacePath } from '@shared/workspace/workspacePathGuards'

const workspaceBindingBrand: unique symbol = Symbol('hbs-main-workspace-binding')
const issuedWorkspaceBindings = new WeakSet<object>()

interface RegisteredWorkspaceCandidate {
  readonly id: string
  readonly path: string
  readonly sessionId?: string | null
}

export interface HbsMainWorkspaceBinding {
  readonly [workspaceBindingBrand]: true
  readonly schemaVersion: 2
  /** Ordered Main-registered runtime workspace roots. The first root owns cwd. */
  readonly roots: readonly Readonly<HbsMainWorkspaceRootBinding>[]
  /** Compatibility projection of roots[0] for single-root consumers. */
  readonly workspaceId: string
  readonly sessionId: string
  readonly registeredPath: string
  readonly canonicalPath: string
}

export interface HbsMainWorkspaceRootBinding {
  readonly workspaceId: string
  readonly registeredPath: string
  readonly canonicalPath: string
}

export type HbsMainWorkspaceBindingResolution =
  | Readonly<{
      status: 'ready'
      binding: Readonly<HbsMainWorkspaceBinding>
    }>
  | Readonly<{
      status: 'unavailable'
      reasonCode:
        | 'hbs_workspace_binding_selector_invalid'
        | 'hbs_workspace_binding_not_registered'
        | 'hbs_workspace_binding_session_mismatch'
        | 'hbs_workspace_binding_identity_unavailable'
        | 'hbs_workspace_binding_ambiguous'
    }>

interface MainWorkspaceBindingDependencies {
  readonly realpath?: (value: string) => string
}

function unavailable(
  reasonCode: Extract<HbsMainWorkspaceBindingResolution, { status: 'unavailable' }>['reasonCode'],
): HbsMainWorkspaceBindingResolution {
  return Object.freeze({ status: 'unavailable', reasonCode })
}

function normalizeIdentity(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && normalized.length <= maxLength && !normalized.includes('\0')
    ? normalized
    : undefined
}

function readRegisteredWorkspace(value: unknown): RegisteredWorkspaceCandidate | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  const id = normalizeIdentity(candidate.id, 512)
  const workspacePath = normalizeIdentity(candidate.path, 8_192)
  if (!id || !workspacePath || isTransientWorkspacePath(workspacePath)) return undefined
  const sessionId = candidate.sessionId === null || candidate.sessionId === undefined
    ? candidate.sessionId
    : normalizeIdentity(candidate.sessionId, 512)
  if (candidate.sessionId !== null && candidate.sessionId !== undefined && !sessionId) {
    return undefined
  }
  return Object.freeze({ id, path: workspacePath, sessionId })
}

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const normalize = (value: string) => {
    const normalized = pathApi.normalize(value)
    return platform === 'win32' ? normalized.toLowerCase() : normalized
  }
  return normalize(left) === normalize(right)
}

function resolveCurrentWorkspacePath(
  registeredPath: string,
  realpath: (value: string) => string,
  pathApi: typeof path.win32 | typeof path.posix,
): string {
  try {
    const currentPath = pathApi.normalize(realpath(registeredPath))
    return pathApi.isAbsolute(currentPath) ? currentPath : registeredPath
  } catch {
    // Codex stable keeps cwd as an absolute path value and leaves missing-path
    // handling to process startup. A failed realpath is not a permission
    // decision and must not make an ordinary workspace unavailable.
    return registeredPath
  }
}

function issueWorkspaceBinding(
  sessionId: string,
  roots: readonly Readonly<HbsMainWorkspaceRootBinding>[],
): Readonly<HbsMainWorkspaceBinding> {
  const frozenRoots = Object.freeze(roots.map((root) => Object.freeze({ ...root })))
  const primary = frozenRoots[0]!
  const binding: HbsMainWorkspaceBinding = Object.freeze({
    [workspaceBindingBrand]: true as const,
    schemaVersion: 2,
    roots: frozenRoots,
    workspaceId: primary.workspaceId,
    sessionId,
    registeredPath: primary.registeredPath,
    canonicalPath: primary.canonicalPath,
  })
  issuedWorkspaceBindings.add(binding)
  return binding
}

/**
 * Rebinds untrusted Renderer/session path selectors to an exact Main-owned
 * workspace registry entry. The issued binding records the registry's current
 * path projection; it is not a filesystem-identity pin, permission, or grant.
 */
export function resolveMainHbsWorkspaceBinding(
  input: Readonly<{
    sessionId: unknown
    selectors: readonly unknown[]
    /** Main catalog/registry tokens. When present, every token is required in this exact order. */
    rootSelectorTokens?: readonly unknown[]
    registeredWorkspaces: readonly unknown[]
    platform?: NodeJS.Platform
  }>,
  dependencies: MainWorkspaceBindingDependencies = {},
): HbsMainWorkspaceBindingResolution {
  const sessionId = normalizeIdentity(input.sessionId, 512)
  if (!sessionId) return unavailable('hbs_workspace_binding_selector_invalid')
  const platform = input.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const realpath = dependencies.realpath ?? fs.realpathSync.native
  const registry = input.registeredWorkspaces
    .map(readRegisteredWorkspace)
    .filter((workspace): workspace is RegisteredWorkspaceCandidate => Boolean(workspace))

  if (input.rootSelectorTokens !== undefined) {
    const tokens = input.rootSelectorTokens.map((token) => normalizeIdentity(token, 512))
    if (tokens.length === 0 || tokens.some((token) => !token)) {
      return unavailable('hbs_workspace_binding_selector_invalid')
    }
    const normalizedTokens = tokens as string[]
    const roots: HbsMainWorkspaceRootBinding[] = []
    for (const token of normalizedTokens) {
      const candidates = registry.filter((workspace) => workspace.id === token)
      if (candidates.length > 1) return unavailable('hbs_workspace_binding_ambiguous')
      const workspace = candidates[0]
      if (!workspace || !pathApi.isAbsolute(workspace.path)) {
        return unavailable('hbs_workspace_binding_not_registered')
      }
      if (workspace.sessionId && workspace.sessionId !== sessionId) {
        return unavailable('hbs_workspace_binding_session_mismatch')
      }
      const registeredPath = pathApi.normalize(workspace.path)
      const canonicalPath = resolveCurrentWorkspacePath(registeredPath, realpath, pathApi)
      if (roots.some((root) => samePath(root.registeredPath, registeredPath, platform))) continue
      roots.push({
        workspaceId: workspace.id,
        registeredPath,
        canonicalPath,
      })
    }
    return Object.freeze({ status: 'ready', binding: issueWorkspaceBinding(sessionId, roots) })
  }
  const currentSelectors = new Set<string>()
  for (const selector of input.selectors) {
    const normalized = normalizeIdentity(selector, 8_192)
    if (!normalized || !pathApi.isAbsolute(normalized) || isTransientWorkspacePath(normalized)) {
      continue
    }
    const currentPath = resolveCurrentWorkspacePath(pathApi.normalize(normalized), realpath, pathApi)
    currentSelectors.add(platform === 'win32' ? currentPath.toLowerCase() : currentPath)
  }
  if (currentSelectors.size === 0) {
    return unavailable('hbs_workspace_binding_selector_invalid')
  }

  const matches: HbsMainWorkspaceRootBinding[] = []
  let observedSessionMismatch = false
  for (const workspace of registry) {
    if (!pathApi.isAbsolute(workspace.path)) continue
    const registeredPath = pathApi.normalize(workspace.path)
    const canonicalPath = resolveCurrentWorkspacePath(registeredPath, realpath, pathApi)
    const selectorKey = platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath
    if (!currentSelectors.has(selectorKey)) continue
    if (workspace.sessionId && workspace.sessionId !== sessionId) {
      observedSessionMismatch = true
      continue
    }
    matches.push({
      workspaceId: workspace.id,
      registeredPath,
      canonicalPath,
    })
  }
  if (matches.length > 1) return unavailable('hbs_workspace_binding_ambiguous')
  if (matches.length === 1) {
    return Object.freeze({ status: 'ready', binding: issueWorkspaceBinding(sessionId, matches) })
  }
  if (observedSessionMismatch) {
    return unavailable('hbs_workspace_binding_session_mismatch')
  }
  return unavailable('hbs_workspace_binding_not_registered')
}

export function isIssuedMainHbsWorkspaceBinding(
  value: unknown,
): value is Readonly<HbsMainWorkspaceBinding> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedWorkspaceBindings.has(value as object)
}

export function mainHbsWorkspaceBindingRoots(
  binding: unknown,
): readonly Readonly<HbsMainWorkspaceRootBinding>[] {
  return isIssuedMainHbsWorkspaceBinding(binding) ? binding.roots : Object.freeze([])
}

export function revalidateMainHbsWorkspaceBinding(
  binding: unknown,
  platform: NodeJS.Platform = process.platform,
): binding is Readonly<HbsMainWorkspaceBinding> {
  if (!isIssuedMainHbsWorkspaceBinding(binding)) return false
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (binding.schemaVersion !== 2 || binding.roots.length === 0
    || binding.workspaceId !== binding.roots[0]?.workspaceId
    || binding.registeredPath !== binding.roots[0]?.registeredPath
    || binding.canonicalPath !== binding.roots[0]?.canonicalPath) return false
  for (const [index, root] of binding.roots.entries()) {
    if (!root.workspaceId
      || !pathApi.isAbsolute(root.registeredPath)
      || !pathApi.isAbsolute(root.canonicalPath)) return false
    if (binding.roots.slice(0, index).some((candidate) => (
      samePath(candidate.registeredPath, root.registeredPath, platform)
    ))) return false
  }
  // Main issuance and immutable logical fields are the authority here. Stable
  // does not turn later inode/reparse/realpath drift into a permission denial.
  return true
}

export function digestMainHbsWorkspaceBinding(
  binding: unknown,
): `sha256:${string}` | undefined {
  if (!isIssuedMainHbsWorkspaceBinding(binding)) return undefined
  const canonical = JSON.stringify({
    schemaVersion: binding.schemaVersion,
    sessionId: binding.sessionId,
    roots: binding.roots.map((root) => ({
      workspaceId: root.workspaceId,
      registeredPath: root.registeredPath,
      canonicalPath: root.canonicalPath,
    })),
  })
  return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`
}
