// SPDX-License-Identifier: MPL-2.0
export const DESTRUCTIVE_ACTION_CANDIDATE_SCHEMA_VERSION = '2026-06-09.destructive-action-candidate.v1'
export const DESTRUCTIVE_ACTION_COVERAGE_SCHEMA_VERSION = '2026-06-09.destructive-action-coverage.v1'

export type DestructiveActionRisk = 'safe' | 'side-effect' | 'destructive' | 'critical'

export type DestructiveActionKind =
  | 'safe-read'
  | 'file-write'
  | 'file-edit'
  | 'file-delete'
  | 'file-move'
  | 'filesystem-cleanup'

export type DestructiveActionTargetKind = 'file' | 'directory' | 'filesystem' | 'unknown'

export interface DestructiveActionCandidateTarget {
  kind: DestructiveActionTargetKind
  path?: string
  targetRef?: string
}

export interface DestructiveActionCandidateDestination extends DestructiveActionCandidateTarget {
  parentPath?: string
  parentExists?: boolean
  exists?: boolean
  caseOnlyDifference?: boolean
}

export interface DestructiveActionCandidateEvidence {
  source: 'tool-result' | 'host-scan' | 'user-provided' | 'model-proposed'
  summary: string
  sizeBytes?: number
  mtimeMs?: number
  contentHash?: string
  observedAt?: string
}

export type DestructiveActionCandidateStatus = 'proposed' | 'confirmed' | 'consumed' | 'expired' | 'invalidated'

export interface DestructiveActionCandidate {
  schemaVersion: typeof DESTRUCTIVE_ACTION_CANDIDATE_SCHEMA_VERSION
  candidateRef: string
  actionKind: DestructiveActionKind
  target: DestructiveActionCandidateTarget
  destination?: DestructiveActionCandidateDestination
  includedTargets?: DestructiveActionCandidateTarget[]
  evidence: DestructiveActionCandidateEvidence[]
  risk: DestructiveActionRisk
  reversibility: 'reversible' | 'partially-reversible' | 'irreversible' | 'unknown'
  excludedTargets?: DestructiveActionCandidateTarget[]
  expiresAt?: string
  status?: DestructiveActionCandidateStatus
  userVisibleSummary: string
}

export interface DestructiveActionClassificationInput {
  toolName: string
  args?: Record<string, unknown> | null
}

export interface DestructiveActionClassification {
  toolName: string
  risk: DestructiveActionRisk
  actionKind: DestructiveActionKind
  targetKind: DestructiveActionTargetKind
  requiresDryRunCandidate: boolean
  candidateRecommended: boolean
  reasons: string[]
  targetPath?: string
  dangerousRoot?: boolean
  hasWildcardExpansion?: boolean
}

export type DestructiveActionCoverageProducerKind = 'filesystem-exact' | 'filesystem-glob' | 'filesystem-move'
export type DestructiveActionCoverageProducerStatus = 'not-needed' | 'available' | 'unsupported' | 'forbidden'
export type DestructiveActionCoverageState =
  | 'safe-read'
  | 'ordinary-side-effect'
  | 'candidate-required'
  | 'external-candidate-required'
  | 'forbidden'

export interface DestructiveActionCoverageReport {
  schemaVersion: typeof DESTRUCTIVE_ACTION_COVERAGE_SCHEMA_VERSION
  toolName: string
  risk: DestructiveActionRisk
  actionKind: DestructiveActionKind
  targetKind: DestructiveActionTargetKind
  requiresDryRunCandidate: boolean
  candidateRecommended: boolean
  reasons: string[]
  target: {
    pathPresent?: boolean
    pathHash?: string
    dangerousRoot?: boolean
    wildcardExpansion?: boolean
  }
  execution: {
    state: DestructiveActionCoverageState
    directExecutionAllowed: boolean
    trustedCandidateRequired: boolean
    forbidden: boolean
    trustedCandidateSource: 'not-required' | 'host-produced-or-host-provided' | 'host-provided-only' | 'none'
  }
  producer: {
    status: DestructiveActionCoverageProducerStatus
    producerToolName?: 'create_destructive_action_candidate'
    producerKind?: DestructiveActionCoverageProducerKind
    reasonCode: string
  }
  nextAllowedActions: string[]
}

const FILE_READ_TOOL_NAMES = new Set([
  'file_read',
  'list_files',
  'search_files',
])

const FILE_WRITE_TARGET_KEYS = [
  'path',
  'filePath',
  'file_path',
  'targetPath',
  'target_path',
  'outputPath',
  'output_path',
]

const FILE_SOURCE_DELETE_KEYS = [
  'deleteSourceAfterCopy',
  'delete_source_after_copy',
  'removeSource',
  'remove_source',
]

const FILE_MOVE_SOURCE_KEYS = [
  'path',
  'sourcePath',
  'source_path',
  'fromPath',
  'from_path',
]

const FILE_MOVE_DESTINATION_KEYS = [
  'destinationPath',
  'destination_path',
  'destPath',
  'dest_path',
  'toPath',
  'to_path',
  'newPath',
  'new_path',
]

const FILE_RENAME_NAME_KEYS = [
  'newName',
  'new_name',
  'name',
]

const FILE_DELETE_TARGET_KEYS = [
  'path',
  'filePath',
  'file_path',
  'targetPath',
  'target_path',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readStringArg(args: Record<string, unknown> | null | undefined, keys: readonly string[]) {
  if (!args) return undefined
  for (const key of keys) {
    const value = normalizeString(args[key])
    if (value) return value
  }
  return undefined
}

function readBooleanArg(args: Record<string, unknown> | null | undefined, keys: readonly string[]) {
  if (!args) return false
  return keys.some((key) => args[key] === true)
}

function normalizePathForPolicy(value: string) {
  return value.trim().replace(/\\/g, '/').replace(/\/+/g, '/')
}

export function hasFilesystemWildcard(value: string | undefined): boolean {
  if (!value) return false
  return /[*?\[\]{}]/.test(value)
}

export function isDangerousFilesystemRoot(value: string | undefined): boolean {
  if (!value) return false
  const normalized = normalizePathForPolicy(value).replace(/\/$/, '')
  const lower = normalized.toLowerCase()
  if (!lower || lower === '/' || lower === '~') return true
  if (/^[a-z]:$/i.test(lower)) return true
  if (lower === '$home' || lower === '%userprofile%' || lower === '$env:userprofile') return true
  if (/^[a-z]:\/windows$/i.test(lower)) return true
  if (/^[a-z]:\/program files(?: \(x86\))?$/i.test(lower)) return true
  if (/^[a-z]:\/users$/i.test(lower)) return true
  if (/^[a-z]:\/users\/[^/]+$/i.test(lower)) return true
  return false
}

function baseClassification(
  input: DestructiveActionClassificationInput,
  overrides: Omit<DestructiveActionClassification, 'toolName'>,
): DestructiveActionClassification {
  return {
    toolName: input.toolName,
    ...overrides,
  }
}

function hashCoverageValue(value: unknown) {
  const text = `destructive-action-coverage:${JSON.stringify(value)}`
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, '0')}`
}

export function isForbiddenDestructiveActionClassification(
  classification: Pick<DestructiveActionClassification,
    'toolName' | 'actionKind' | 'dangerousRoot' | 'hasWildcardExpansion' | 'reasons'>,
) {
  if (classification.toolName === 'file_write' || classification.toolName === 'file_edit') {
    return classification.dangerousRoot === true
      || classification.hasWildcardExpansion === true
      || classification.reasons.includes('source_deletion_after_copy')
  }
  return false
}

/**
 * The built-in Host producer that can mint a trusted dry-run candidate for this
 * classification, or `null` when the product has none.
 *
 * Exported because a candidate gate is only legitimate when a producer exists.
 * Demanding a candidate the product cannot produce is not a safety control: it
 * is an unsatisfiable precondition that strands the model with guidance it has
 * no way to act on.
 */
export function resolveBuiltInProducerKind(
  classification: DestructiveActionClassification,
): DestructiveActionCoverageProducerKind | null {
  if (classification.toolName === 'file_write' || classification.toolName === 'file_edit') {
    if (!classification.targetPath || isForbiddenDestructiveActionClassification(classification)) {
      return null
    }
    return hasFilesystemWildcard(classification.targetPath) ? 'filesystem-glob' : 'filesystem-exact'
  }
  if (classification.toolName === 'file_move') {
    if (
      !classification.targetPath
      || classification.dangerousRoot
      || classification.hasWildcardExpansion
      || classification.reasons.includes('destination_target_required')
    ) {
      return null
    }
    return 'filesystem-move'
  }
  if (classification.toolName === 'file_rename') {
    if (
      !classification.targetPath
      || classification.dangerousRoot
      || classification.hasWildcardExpansion
      || classification.reasons.includes('rename_name_required')
      || classification.reasons.includes('invalid_rename_name')
    ) {
      return null
    }
    return 'filesystem-move'
  }
  if (classification.toolName === 'file_delete') {
    if (
      !classification.targetPath
      || classification.dangerousRoot
      || classification.hasWildcardExpansion
    ) {
      return null
    }
    return 'filesystem-exact'
  }
  return null
}

function coverageNextAllowedActions(input: {
  classification: DestructiveActionClassification
  state: DestructiveActionCoverageState
  producerKind: DestructiveActionCoverageProducerKind | null
}) {
  const { classification, state, producerKind } = input
  if (state === 'safe-read') {
    return ['Proceed with the read-only tool if it answers the task.']
  }
  if (state === 'ordinary-side-effect') {
    return [
      'Proceed only with an exact trusted target binding.',
      'Use read/list/search tools first when the target or effect is uncertain.',
      'Consider create_destructive_action_candidate for a host-observed dry-run record before irreversible follow-up actions.',
    ]
  }
  if (state === 'forbidden') {
    return [
      'Do not execute this action.',
      'Narrow the request to a non-system workspace target and gather facts with read/list/search tools.',
      'Ask the user for a safer exact target when the intent is still broad or ambiguous.',
    ]
  }
  if (producerKind === 'filesystem-exact' || producerKind === 'filesystem-glob') {
    return [
      'Call create_destructive_action_candidate with the exact workspace path or supported simple glob before the destructive action.',
      'Do not create a trusted candidate object inside tool args; only host-produced candidateRef values are trusted.',
      'Regenerate the candidate if the target changes before execution.',
    ]
  }
  if (producerKind === 'filesystem-move') {
    return [
      'Call create_destructive_action_candidate with the exact source and destination workspace paths before the destructive move.',
      'Do not create a trusted candidate object inside tool args; only host-produced candidateRef values are trusted.',
      'Regenerate the candidate if either the source or destination changes before execution.',
    ]
  }
  return [
    'No built-in host producer currently supports this destructive action.',
    'Do not invent a candidate in tool args.',
    classification.risk === 'critical'
      ? 'Ask the user or host to choose a safer supported workflow before attempting execution.'
      : 'Use read/list/status tools to collect facts, then ask the user or host for a trusted candidate if execution is still necessary.',
  ]
}

export function describeDestructiveActionCoverage(
  input: DestructiveActionClassificationInput,
): DestructiveActionCoverageReport {
  const classification = classifyDestructiveAction(input)
  const forbidden = isForbiddenDestructiveActionClassification(classification)
  const producerKind = resolveBuiltInProducerKind(classification)
  const target = {
    ...(classification.targetPath
      ? {
          pathPresent: true,
          pathHash: hashCoverageValue(classification.targetPath),
        }
      : {}),
    ...(classification.dangerousRoot ? { dangerousRoot: true } : {}),
    ...(classification.hasWildcardExpansion ? { wildcardExpansion: true } : {}),
  }
  const state: DestructiveActionCoverageState = classification.risk === 'safe'
    ? 'safe-read'
    : forbidden
      ? 'forbidden'
      : classification.requiresDryRunCandidate
        ? producerKind
          ? 'candidate-required'
          : 'external-candidate-required'
        : 'ordinary-side-effect'
  const producerStatus: DestructiveActionCoverageProducerStatus = classification.risk === 'safe'
    ? 'not-needed'
    : forbidden
      ? 'forbidden'
      : producerKind
        ? 'available'
        : classification.requiresDryRunCandidate
          ? 'unsupported'
          : 'not-needed'

  return {
    schemaVersion: DESTRUCTIVE_ACTION_COVERAGE_SCHEMA_VERSION,
    toolName: classification.toolName,
    risk: classification.risk,
    actionKind: classification.actionKind,
    targetKind: classification.targetKind,
    requiresDryRunCandidate: classification.requiresDryRunCandidate,
    candidateRecommended: classification.candidateRecommended,
    reasons: classification.reasons,
    target,
    execution: {
      state,
      directExecutionAllowed: state === 'safe-read' || state === 'ordinary-side-effect',
      trustedCandidateRequired: state === 'candidate-required' || state === 'external-candidate-required',
      forbidden,
      trustedCandidateSource: state === 'candidate-required'
        ? 'host-produced-or-host-provided'
        : state === 'external-candidate-required'
          ? 'host-provided-only'
          : forbidden
            ? 'none'
            : 'not-required',
    },
    producer: {
      status: producerStatus,
      ...(producerKind
        ? {
            producerToolName: 'create_destructive_action_candidate' as const,
            producerKind,
          }
        : {}),
      reasonCode: producerStatus === 'available'
        ? 'producer_available'
        : producerStatus === 'unsupported'
          ? 'producer_unsupported'
          : producerStatus === 'forbidden'
            ? 'action_forbidden'
            : 'producer_not_needed',
    },
    nextAllowedActions: coverageNextAllowedActions({
      classification,
      state,
      producerKind,
    }),
  }
}

export function classifyDestructiveAction(
  input: DestructiveActionClassificationInput,
): DestructiveActionClassification {
  const toolName = input.toolName.trim()
  const args = isRecord(input.args) ? input.args : {}

  if (FILE_READ_TOOL_NAMES.has(toolName)) {
    return baseClassification(input, {
      risk: 'safe',
      actionKind: 'safe-read',
      targetKind: 'file',
      requiresDryRunCandidate: false,
      candidateRecommended: false,
      reasons: ['read_only_file_tool'],
    })
  }

  if (toolName === 'file_write' || toolName === 'file_edit') {
    return classifyFileMutation(input, args)
  }

  if (toolName === 'file_move') {
    return classifyFileMove(input, args)
  }

  if (toolName === 'file_rename') {
    return classifyFileRename(input, args)
  }

  if (toolName === 'file_delete') {
    return classifyFileDelete(input, args)
  }

  return baseClassification(input, {
    risk: 'safe',
    actionKind: 'safe-read',
    targetKind: 'unknown',
    requiresDryRunCandidate: false,
    candidateRecommended: false,
    reasons: ['unregistered_tool_no_destructive_policy'],
  })
}

function classifyFileMutation(
  input: DestructiveActionClassificationInput,
  args: Record<string, unknown>,
): DestructiveActionClassification {
  const targetPath = readStringArg(args, FILE_WRITE_TARGET_KEYS)
  const dangerousRoot = isDangerousFilesystemRoot(targetPath)
  const hasWildcardExpansion = hasFilesystemWildcard(targetPath)
  const deletesSource = input.toolName === 'file_write' && readBooleanArg(args, FILE_SOURCE_DELETE_KEYS)
  const reasons = [
    input.toolName === 'file_edit' ? 'file_edit_side_effect' : 'file_write_side_effect',
  ]
  if (dangerousRoot) reasons.push('dangerous_filesystem_root')
  if (hasWildcardExpansion) reasons.push('wildcard_target_expansion')
  if (deletesSource) reasons.push('source_deletion_after_copy')

  const requiresDryRunCandidate = dangerousRoot || hasWildcardExpansion || deletesSource
  return baseClassification(input, {
    risk: requiresDryRunCandidate
      ? dangerousRoot
        ? 'critical'
        : 'destructive'
      : 'side-effect',
    actionKind: deletesSource
      ? 'file-delete'
      : input.toolName === 'file_edit'
        ? 'file-edit'
        : 'file-write',
    targetKind: targetPath && hasWildcardExpansion ? 'filesystem' : 'file',
    requiresDryRunCandidate,
    candidateRecommended: true,
    reasons,
    ...(targetPath ? { targetPath } : {}),
    ...(dangerousRoot ? { dangerousRoot } : {}),
    ...(hasWildcardExpansion ? { hasWildcardExpansion } : {}),
  })
}

function classifyFileMove(
  input: DestructiveActionClassificationInput,
  args: Record<string, unknown>,
): DestructiveActionClassification {
  const targetPath = readStringArg(args, FILE_MOVE_SOURCE_KEYS)
  const destinationPath = readStringArg(args, FILE_MOVE_DESTINATION_KEYS)
  const dangerousRoot = isDangerousFilesystemRoot(targetPath) || isDangerousFilesystemRoot(destinationPath)
  const hasWildcardExpansion = hasFilesystemWildcard(targetPath) || hasFilesystemWildcard(destinationPath)
  const reasons = ['file_move_destructive']
  if (!targetPath) reasons.push('source_target_required')
  if (!destinationPath) reasons.push('destination_target_required')
  if (dangerousRoot) reasons.push('dangerous_filesystem_root')
  if (hasWildcardExpansion) reasons.push('wildcard_target_expansion')

  return baseClassification(input, {
    risk: dangerousRoot ? 'critical' : 'destructive',
    actionKind: 'file-move',
    targetKind: hasWildcardExpansion ? 'filesystem' : 'file',
    requiresDryRunCandidate: true,
    candidateRecommended: true,
    reasons,
    ...(targetPath ? { targetPath } : {}),
    ...(dangerousRoot ? { dangerousRoot } : {}),
    ...(hasWildcardExpansion ? { hasWildcardExpansion: true } : {}),
  })
}

function isSafeRenameLeafName(value: string | undefined): boolean {
  if (!value) return false
  if (value === '.' || value === '..') return false
  if (value.includes('/') || value.includes('\\')) return false
  if (/^[A-Za-z]:/.test(value)) return false
  if (hasFilesystemWildcard(value)) return false
  const lowerValue = value.toLocaleLowerCase()
  if (lowerValue === '.git' || lowerValue === '.hongbaoshu') return false
  return true
}

function classifyFileRename(
  input: DestructiveActionClassificationInput,
  args: Record<string, unknown>,
): DestructiveActionClassification {
  const targetPath = readStringArg(args, FILE_MOVE_SOURCE_KEYS)
  const newName = readStringArg(args, FILE_RENAME_NAME_KEYS)
  const dangerousRoot = isDangerousFilesystemRoot(targetPath)
  const hasWildcardExpansion = hasFilesystemWildcard(targetPath) || hasFilesystemWildcard(newName)
  const reasons = ['file_rename_destructive']
  if (!targetPath) reasons.push('source_target_required')
  if (!newName) reasons.push('rename_name_required')
  if (newName && !isSafeRenameLeafName(newName)) reasons.push('invalid_rename_name')
  if (dangerousRoot) reasons.push('dangerous_filesystem_root')
  if (hasWildcardExpansion) reasons.push('wildcard_target_expansion')

  return baseClassification(input, {
    risk: dangerousRoot ? 'critical' : 'destructive',
    actionKind: 'file-move',
    targetKind: hasWildcardExpansion ? 'filesystem' : 'file',
    requiresDryRunCandidate: true,
    candidateRecommended: true,
    reasons,
    ...(targetPath ? { targetPath } : {}),
    ...(dangerousRoot ? { dangerousRoot } : {}),
    ...(hasWildcardExpansion ? { hasWildcardExpansion: true } : {}),
  })
}

function classifyFileDelete(
  input: DestructiveActionClassificationInput,
  args: Record<string, unknown>,
): DestructiveActionClassification {
  const targetPath = readStringArg(args, FILE_DELETE_TARGET_KEYS)
  const dangerousRoot = isDangerousFilesystemRoot(targetPath)
  const hasWildcardExpansion = hasFilesystemWildcard(targetPath)
  const reasons = ['file_delete_destructive']
  if (!targetPath) reasons.push('target_required')
  if (dangerousRoot) reasons.push('dangerous_filesystem_root')
  if (hasWildcardExpansion) reasons.push('wildcard_target_expansion')

  return baseClassification(input, {
    risk: dangerousRoot ? 'critical' : 'destructive',
    actionKind: 'file-delete',
    targetKind: hasWildcardExpansion ? 'filesystem' : 'file',
    requiresDryRunCandidate: true,
    candidateRecommended: true,
    reasons,
    ...(targetPath ? { targetPath } : {}),
    ...(dangerousRoot ? { dangerousRoot } : {}),
    ...(hasWildcardExpansion ? { hasWildcardExpansion: true } : {}),
  })
}

export function createDestructiveActionCandidate(input: Omit<DestructiveActionCandidate, 'schemaVersion'>): DestructiveActionCandidate {
  return {
    schemaVersion: DESTRUCTIVE_ACTION_CANDIDATE_SCHEMA_VERSION,
    ...input,
  }
}

export function getDestructiveActionCandidateStatus(
  candidate: Pick<DestructiveActionCandidate, 'status'>,
): DestructiveActionCandidateStatus {
  return candidate.status ?? 'proposed'
}

export function isDestructiveActionCandidateExpired(
  candidate: Pick<DestructiveActionCandidate, 'expiresAt'>,
  nowMs = Date.now(),
): boolean {
  if (!candidate.expiresAt) return false
  const expiresAtMs = Date.parse(candidate.expiresAt)
  return Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs
}

export function isDestructiveActionCandidate(value: unknown): value is DestructiveActionCandidate {
  if (!isRecord(value)) return false
  return value.schemaVersion === DESTRUCTIVE_ACTION_CANDIDATE_SCHEMA_VERSION
    && typeof value.candidateRef === 'string'
    && typeof value.actionKind === 'string'
    && isRecord(value.target)
    && Array.isArray(value.evidence)
    && typeof value.risk === 'string'
    && typeof value.reversibility === 'string'
    && typeof value.userVisibleSummary === 'string'
}
