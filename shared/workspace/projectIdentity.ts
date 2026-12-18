// SPDX-License-Identifier: MPL-2.0
export interface ProjectIdentity {
  projectId: string
  projectKey: string
  projectPath: string
  defaultName: string
}

export interface RoomObjectPaths {
  room: string
  transcript: string
  minutes: string
  worklog: string
  artifacts: string
}

export function normalizeProjectPathKey(path: string | null | undefined): string | null {
  if (typeof path !== 'string') {
    return null
  }

  const normalized = path.trim().replace(/\//g, '\\').replace(/\\+$/, '')
  if (!normalized) {
    return null
  }
  if (/^[a-z]:\\/i.test(normalized)) {
    return normalized.toLowerCase()
  }
  return normalized
}

export function getProjectPathLeaf(path: string | null | undefined): string {
  if (!path) {
    return ''
  }

  const normalized = path.replace(/[\\/]+$/, '')
  const parts = normalized.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? normalized
}

function stablePathHash(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

export function createProjectIdFromPath(path: string | null | undefined): string | null {
  const projectKey = normalizeProjectPathKey(path)
  return projectKey ? `proj_${stablePathHash(projectKey)}` : null
}

export function deriveProjectIdentityFromPath(path: string | null | undefined): ProjectIdentity | null {
  const projectKey = normalizeProjectPathKey(path)
  if (!projectKey || typeof path !== 'string' || !path.trim()) {
    return null
  }

  return {
    projectId: `proj_${stablePathHash(projectKey)}`,
    projectKey,
    projectPath: path.trim(),
    defaultName: getProjectPathLeaf(path),
  }
}

function getMetadataString(metadata: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = metadata?.[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function resolveProjectIdentityFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): ProjectIdentity | null {
  const providerRuntimeState = metadata?.providerRuntimeStateV1
  const providerRuntimeWorkspacePath =
    providerRuntimeState && typeof providerRuntimeState === 'object'
      ? getMetadataString(providerRuntimeState as Record<string, unknown>, 'workspacePath')
      : null
  const projectPath =
    getMetadataString(metadata, 'preferredProjectPath')
    ?? getMetadataString(metadata, 'projectPath')
    ?? getMetadataString(metadata, 'preferredWorkspacePath')
    ?? providerRuntimeWorkspacePath

  const identity = deriveProjectIdentityFromPath(projectPath)
  if (!identity) {
    return null
  }

  const preferredProjectId = getMetadataString(metadata, 'preferredProjectId')
    ?? getMetadataString(metadata, 'projectId')
  return preferredProjectId
    ? { ...identity, projectId: preferredProjectId }
    : identity
}

export function buildProjectObjectPath(input: {
  projectId?: string | null
  projectPath?: string | null
  segments?: string[]
}): string {
  const projectId = input.projectId ?? createProjectIdFromPath(input.projectPath) ?? 'unscoped'
  const segments = input.segments ?? []
  return ['projects', projectId, ...segments.map((segment) => segment.trim()).filter(Boolean)].join('/')
}

export function buildRoomObjectPath(input: {
  projectId?: string | null
  projectPath?: string | null
  roomId: string
  section?: 'transcript' | 'minutes' | 'worklog' | 'artifacts'
}): string {
  return buildProjectObjectPath({
    projectId: input.projectId,
    projectPath: input.projectPath,
    segments: ['rooms', input.roomId, ...(input.section ? [input.section] : [])],
  })
}

export function buildRoomObjectPaths(input: {
  projectId?: string | null
  projectPath?: string | null
  roomId: string
}): RoomObjectPaths {
  return {
    room: buildRoomObjectPath(input),
    transcript: buildRoomObjectPath({ ...input, section: 'transcript' }),
    minutes: buildRoomObjectPath({ ...input, section: 'minutes' }),
    worklog: buildRoomObjectPath({ ...input, section: 'worklog' }),
    artifacts: buildRoomObjectPath({ ...input, section: 'artifacts' }),
  }
}
