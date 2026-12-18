// SPDX-License-Identifier: MPL-2.0
import type { Workspace } from '@/store'

type UnknownRecord = Readonly<Record<string, unknown>>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readRequiredText(record: UnknownRecord, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`workspace_registration_${key}_invalid`)
  }
  return value.trim()
}

function readOptionalText(record: UnknownRecord, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`workspace_registration_${key}_invalid`)
  }
  return value.trim()
}

function readOptionalNullableText(
  record: UnknownRecord,
  key: string,
): string | null | undefined {
  const value = record[key]
  if (value === undefined || value === null) return value
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`workspace_registration_${key}_invalid`)
  }
  return value.trim()
}

function readOptionalBoolean(record: UnknownRecord, key: string): boolean | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new TypeError(`workspace_registration_${key}_invalid`)
  }
  return value
}

function readOptionalCount(record: UnknownRecord, key: string): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`workspace_registration_${key}_invalid`)
  }
  return value
}

/** Decodes the existing preload result without exposing that loose Host shape publicly. */
export function decodeLegacyWorkspaceRegistrationSelection(value: unknown): Workspace | null {
  if (value === null) return null
  if (!isRecord(value)) {
    throw new TypeError('workspace_registration_result_invalid')
  }

  const kind = value.kind
  if (kind !== undefined && kind !== 'main' && kind !== 'worktree') {
    throw new TypeError('workspace_registration_kind_invalid')
  }

  const basePath = readOptionalText(value, 'basePath')
  const baseWorkspaceId = readOptionalNullableText(value, 'baseWorkspaceId')
  const sessionId = readOptionalNullableText(value, 'sessionId')
  const rawBranch = value.branch
  if (typeof rawBranch !== 'string') throw new TypeError('workspace_registration_branch_invalid')
  const gitStatusError = readOptionalText(value, 'gitStatusError')
  const isGitRepo = readOptionalBoolean(value, 'isGitRepo')
  const hasChanges = readOptionalBoolean(value, 'hasChanges')
  const changedFiles = readOptionalCount(value, 'changedFiles')
  const stagedFiles = readOptionalCount(value, 'stagedFiles')
  const ahead = readOptionalCount(value, 'ahead')
  const behind = readOptionalCount(value, 'behind')

  return Object.freeze({
    id: readRequiredText(value, 'id'),
    name: readRequiredText(value, 'name'),
    path: readRequiredText(value, 'path'),
    branch: rawBranch.trim(),
    ...(kind ? { kind } : {}),
    ...(basePath !== undefined ? { basePath } : {}),
    ...(baseWorkspaceId !== undefined ? { baseWorkspaceId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    workspaceAvailability: 'available',
    ...(gitStatusError !== undefined ? { gitStatusError } : {}),
    ...(isGitRepo !== undefined ? { isGitRepo } : {}),
    ...(hasChanges !== undefined ? { hasChanges } : {}),
    ...(changedFiles !== undefined ? { changedFiles } : {}),
    ...(stagedFiles !== undefined ? { stagedFiles } : {}),
    ...(ahead !== undefined ? { ahead } : {}),
    ...(behind !== undefined ? { behind } : {}),
  })
}
