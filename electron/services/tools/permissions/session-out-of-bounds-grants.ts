// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import { HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS } from '@shared/permissions/permissionProfiles'
import * as sessionRuntimeAuthorityLifecycle from '../../persistence/session-runtime-authority-lifecycle'
import type { MainSessionRuntimeAuthorityRevocationReason } from '../../persistence/session-runtime-authority-lifecycle'
import { normalizeHostCanonicalAbsolutePath } from '../../sandbox/permission-profile'
import { resolveProjectMemoryStoragePath } from '../../workspace/project-memory-storage'
import { matchLeasedGenUiDraftDirectory } from './gen-ui-draft-lease'
import { matchLeasedPluginAuthoringDirectory } from './plugin-authoring-lease'
import type { HbsTurnPermissionState } from './turn-permission-state'

interface ApprovedDesktopWindowGrant {
  readonly exeName: string | null
  readonly className: string | null
  readonly elevated: boolean
}

interface SessionOutOfBoundsGrantRecord {
  readonly webFetchDomains: Set<string>
  readonly browserOrigins: Set<string>
  readonly readDirectories: Set<string>
  readonly writeDirectories: Set<string>
  readonly desktopWindows: Map<string, ApprovedDesktopWindowGrant>
}

const SESSION_RESET_REASONS = new Set<MainSessionRuntimeAuthorityRevocationReason>([
  'context_reset',
  'messages_cleared',
  'session_deleted',
  'sessions_deleted',
  'session_trashed',
  'provisional_session_aborted',
  'chat_session_cleared',
  'session_history_dev_reset',
])

const sessionGrants = new Map<string, SessionOutOfBoundsGrantRecord>()
let revokerRegistered = false

function ensureRevokerRegistered(): void {
  if (revokerRegistered) return
  revokerRegistered = true
  try {
    if (typeof sessionRuntimeAuthorityLifecycle.registerMainSessionRuntimeAuthorityRevoker === 'function') {
      sessionRuntimeAuthorityLifecycle.registerMainSessionRuntimeAuthorityRevoker((revocation) => {
        if (SESSION_RESET_REASONS.has(revocation.reason)) {
          sessionGrants.delete(revocation.sessionId)
        }
      })
    }
  } catch {
    // Partial unit-test mocks may omit revoker registration.
  }
}

function normalizeSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed && trimmed.length <= 512 && !/[\0\r\n]/u.test(trimmed) ? trimmed : null
}

let rootSessionResolver: ((sessionId: string) => string | undefined) | undefined

export function installSessionGrantRootResolver(
  resolver: ((sessionId: string) => string | undefined) | undefined,
): void {
  rootSessionResolver = resolver
}

export function resolveGrantSessionId(value: unknown): string | null {
  const normalized = normalizeSessionId(value)
  if (!normalized) return null
  try {
    const rootSessionId = rootSessionResolver?.(normalized)
    if (rootSessionId) {
      return normalizeSessionId(rootSessionId) ?? normalized
    }
  } catch {
    // Fall back to the direct session ID when task storage is uninitialized in isolated tests.
  }
  return normalized
}

function canonicalizeDesktopWindowId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 256 || /[\0\r\n\s]/u.test(trimmed)) return null
  const body = trimmed.replace(/^hwnd:/iu, '').trim()
  if (/^0x[0-9a-f]+$/iu.test(body) || /^[0-9]+$/u.test(body)) {
    try {
      const parsed = BigInt(body)
      if (parsed > 0n) return `hwnd:0x${parsed.toString(16)}`
    } catch {
      // Fall through to lowercase string normalization.
    }
  }
  return trimmed.toLowerCase()
}

function normalizeWindowIdentityField(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().toLowerCase()
  return trimmed ? trimmed : null
}

function comparisonPath(value: string, platform: NodeJS.Platform = process.platform): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const normalized = pathApi.normalize(value)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function pathIsSameOrInside(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const normalizedRoot = comparisonPath(root, platform)
  const normalizedCandidate = comparisonPath(candidate, platform)
  if (normalizedRoot === normalizedCandidate) return true
  const relative = pathApi.relative(normalizedRoot, normalizedCandidate)
  return Boolean(relative)
    && relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative)
}

function ensureSessionRecord(sessionId: string): SessionOutOfBoundsGrantRecord {
  ensureRevokerRegistered()
  let record = sessionGrants.get(sessionId)
  if (!record) {
    record = {
      webFetchDomains: new Set<string>(),
      browserOrigins: new Set<string>(),
      readDirectories: new Set<string>(),
      writeDirectories: new Set<string>(),
      desktopWindows: new Map<string, ApprovedDesktopWindowGrant>(),
    }
    sessionGrants.set(sessionId, record)
  }
  return record
}

export function extractWebFetchDomain(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || /[\0\r\n]/u.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const hostname = parsed.hostname.trim().toLowerCase().replace(/\.+$/u, '')
    return hostname ? hostname : null
  } catch {
    return null
  }
}

export function extractBrowserOrigin(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || /[\0\r\n]/u.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const origin = parsed.origin.trim().toLowerCase()
    return origin && origin !== 'null' ? origin : null
  } catch {
    return null
  }
}

export function rememberSessionWebFetchDomain(sessionIdInput: unknown, domainInput: unknown): boolean {
  const sessionId = resolveGrantSessionId(sessionIdInput)
  if (!sessionId || typeof domainInput !== 'string') return false
  const domain = domainInput.trim().toLowerCase().replace(/\.+$/u, '')
  if (!domain || /[\0\r\n\s/]/u.test(domain)) return false
  ensureSessionRecord(sessionId).webFetchDomains.add(domain)
  return true
}

export function isSessionWebFetchDomainApproved(sessionIdInput: unknown, domainInput: unknown): boolean {
  const sessionId = resolveGrantSessionId(sessionIdInput)
  if (!sessionId || typeof domainInput !== 'string') return false
  const domain = domainInput.trim().toLowerCase().replace(/\.+$/u, '')
  if (!domain) return false
  return sessionGrants.get(sessionId)?.webFetchDomains.has(domain) === true
}

export function rememberSessionBrowserOrigin(sessionIdInput: unknown, originInput: unknown): boolean {
  const sessionId = resolveGrantSessionId(sessionIdInput)
  const origin = extractBrowserOrigin(originInput)
  if (!sessionId || !origin) return false
  ensureSessionRecord(sessionId).browserOrigins.add(origin)
  return true
}

export function isSessionBrowserOriginApproved(sessionIdInput: unknown, originInput: unknown): boolean {
  const sessionId = resolveGrantSessionId(sessionIdInput)
  const origin = extractBrowserOrigin(originInput)
  if (!sessionId || !origin) return false
  return sessionGrants.get(sessionId)?.browserOrigins.has(origin) === true
}

export function rememberSessionDesktopWindow(input: Readonly<{
  sessionId: unknown
  windowId: unknown
  exeName?: string | null
  className?: string | null
  elevated?: boolean
  allowElevated?: boolean
}>): boolean {
  if (input.elevated === true && !input.allowElevated) return false
  const sessionId = resolveGrantSessionId(input.sessionId)
  const windowId = canonicalizeDesktopWindowId(input.windowId)
  const exeName = normalizeWindowIdentityField(input.exeName)
  const className = normalizeWindowIdentityField(input.className)
  if (!sessionId || !windowId || (!exeName && !className && !windowId.startsWith('monitor:'))) return false
  ensureSessionRecord(sessionId).desktopWindows.set(windowId, Object.freeze({
    exeName,
    className,
    elevated: input.elevated === true,
  }))
  return true
}

export function isSessionDesktopWindowApproved(input: Readonly<{
  sessionId: unknown
  windowId: unknown
  exeName?: string | null
  className?: string | null
  elevated?: boolean
  allowElevated?: boolean
}>): boolean {
  if (input.elevated === true && !input.allowElevated) return false
  const sessionId = resolveGrantSessionId(input.sessionId)
  const windowId = canonicalizeDesktopWindowId(input.windowId)
  if (!sessionId || !windowId) return false
  const grant = sessionGrants.get(sessionId)?.desktopWindows.get(windowId)
  if (!grant) return false
  if ((input.elevated === true) && !grant.elevated) return false
  const exeName = normalizeWindowIdentityField(input.exeName)
  const className = normalizeWindowIdentityField(input.className)
  if (!exeName && !className && !windowId.startsWith('monitor:')) return false
  return grant.exeName === exeName && grant.className === className
}

export function rememberSessionExternalDirectory(input: Readonly<{
  sessionId: unknown
  directoryPath: unknown
  access: 'read' | 'write'
  platform?: NodeJS.Platform
}>): boolean {
  const sessionId = resolveGrantSessionId(input.sessionId)
  if (!sessionId || typeof input.directoryPath !== 'string') return false
  const platform = input.platform ?? process.platform
  const canonicalDir = normalizeHostCanonicalAbsolutePath(input.directoryPath, platform)
  if (!canonicalDir) return false
  const record = ensureSessionRecord(sessionId)
  if (input.access === 'write') {
    record.writeDirectories.add(canonicalDir)
  } else {
    record.readDirectories.add(canonicalDir)
  }
  return true
}

export function isSessionExternalPathApproved(input: Readonly<{
  sessionId: unknown
  canonicalPath: string
  operation: 'read' | 'write'
  platform?: NodeJS.Platform
}>): boolean {
  const sessionId = resolveGrantSessionId(input.sessionId)
  if (!sessionId) return false
  const platform = input.platform ?? process.platform
  const canonicalTarget = normalizeHostCanonicalAbsolutePath(input.canonicalPath, platform)
  if (!canonicalTarget) return false
  const record = sessionGrants.get(sessionId)
  if (!record) return false
  for (const writeDir of record.writeDirectories) {
    if (pathIsSameOrInside(writeDir, canonicalTarget, platform)) return true
  }
  if (input.operation === 'read') {
    for (const readDir of record.readDirectories) {
      if (pathIsSameOrInside(readDir, canonicalTarget, platform)) return true
    }
  }
  return false
}

export function resolveExternalApprovalDirectory(
  canonicalTarget: string,
  targetKind: 'file' | 'directory' | 'auto',
): string {
  if (targetKind === 'directory') return canonicalTarget
  if (targetKind === 'auto') {
    try {
      if (fs.statSync(canonicalTarget, { throwIfNoEntry: false })?.isDirectory()) {
        return canonicalTarget
      }
    } catch {
      // Fall back to the parent directory when target inspection is unavailable.
    }
  }
  return path.dirname(canonicalTarget)
}

/**
 * Checks whether a structured read target stays within the active turn's
 * workspace/temporary/leased baseline (or an already-granted session directory)
 * without relying on the broad `:root = read` OS toolchain rule.
 */
export function isTargetWithinTurnReadBaseline(
  permissionState: Readonly<HbsTurnPermissionState>,
  canonicalPath: string,
): boolean {
  if (
    permissionState.approvalPolicy === 'never'
    && (
      permissionState.sandboxMode === 'danger-full-access'
      || permissionState.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
    )
  ) return true
  if (permissionState.reviewerParentStateDigest !== undefined) return true
  const platform = permissionState.platform
  const normalizedTarget = normalizeHostCanonicalAbsolutePath(canonicalPath, platform)
  if (!normalizedTarget) return false

  for (const workspaceRoot of permissionState.workspaceRoots) {
    if (pathIsSameOrInside(workspaceRoot, normalizedTarget, platform)) return true
  }
  for (const tempRoot of permissionState.temporaryWriteRoots) {
    if (pathIsSameOrInside(tempRoot, normalizedTarget, platform)) return true
  }
  for (const grant of permissionState.readGrantIdentitySnapshots) {
    if (grant.kind === 'directory') {
      if (pathIsSameOrInside(grant.readRoot, normalizedTarget, platform)) return true
    } else if (comparisonPath(grant.readRoot, platform) === comparisonPath(normalizedTarget, platform)) {
      return true
    }
  }

  const ownMemoryPath = resolveProjectMemoryStoragePath(permissionState.workspaceRoot)
  if (ownMemoryPath && comparisonPath(ownMemoryPath, platform) === comparisonPath(normalizedTarget, platform)) {
    return true
  }

  if (matchLeasedPluginAuthoringDirectory({
    sessionId: permissionState.sessionId,
    canonicalPath: normalizedTarget,
  })) {
    return true
  }
  if (matchLeasedGenUiDraftDirectory({
    sessionId: permissionState.sessionId,
    canonicalPath: normalizedTarget,
  })) {
    return true
  }

  return isSessionExternalPathApproved({
    sessionId: permissionState.sessionId,
    canonicalPath: normalizedTarget,
    operation: 'read',
    platform,
  })
}

export function clearSessionOutOfBoundsGrants(sessionId?: string): void {
  if (sessionId !== undefined) {
    sessionGrants.delete(sessionId)
    return
  }
  sessionGrants.clear()
}
