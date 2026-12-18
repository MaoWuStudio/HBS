// SPDX-License-Identifier: MPL-2.0
function normalizePart(value: string | null | undefined) {
  return (value ?? '').trim().replace(/\\/g, '/').toLowerCase()
}

function fnv1aHex(input: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function buildStableId(prefix: string, parts: Array<string | null | undefined>) {
  const normalized = parts.map(normalizePart).join('\n')
  return `${prefix}_${fnv1aHex(normalized)}`
}

export function buildWorkspaceResourceId(input: {
  projectPath?: string | null
  relativePath: string
  absolutePath?: string | null
  origin: string
}) {
  return buildStableId('res', [
    input.origin,
    input.projectPath,
    input.relativePath,
    input.absolutePath,
  ])
}

export function buildDerivedArtifactId(input: {
  resourceId: string
  kind: string
  locator?: string | null
}) {
  return buildStableId('art', [
    input.resourceId,
    input.kind,
    input.locator,
  ])
}

export function buildResourceUsageId(input: {
  resourceId: string
  ownerType: string
  ownerId: string
  usageKind: string
  blockId?: string | null
}) {
  return buildStableId('usage', [
    input.resourceId,
    input.ownerType,
    input.ownerId,
    input.usageKind,
    input.blockId,
  ])
}

export function buildExtractionJobId(input: {
  resourceId: string
  jobKind: string
  requestedBy: string
  timestamp?: string | null
}) {
  return buildStableId('job', [
    input.resourceId,
    input.jobKind,
    input.requestedBy,
    input.timestamp ?? new Date().toISOString(),
    Math.random().toString(36).slice(2, 10),
  ])
}
